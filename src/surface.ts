/**
 * Preset-scope tool visibility policy for ZCode compositions.
 * @module
 */
import type { SurfaceContext, ToolsServiceLike } from './types.js'

/**
 * Read inherited restrictable host tool names from DSH 0.3.0-rc.2's
 * `ToolsService`. Encapsulated here because `names()` is marked `private` in
 * DSH 0.3.0-rc.2's declarations and has no public equivalent yet.
 */
function restrictableHostToolNames(tools: ToolsServiceLike): ReadonlySet<string> {
  if (typeof tools.names !== 'function') {
    throw new Error('zcode-surface: host ctx.tools.names() is unavailable in this DSH version')
  }
  const result = tools.names()
  if (!(result?.restrictable instanceof Set)) {
    throw new Error('zcode-surface: host ctx.tools.names().restrictable returned an unexpected shape')
  }
  return result.restrictable
}

/** Cordis plugin name used in diagnostics and composition rows. */
export const name = 'zcode-surface'

/** Tool registry dependency required before the mask can be installed. */
export const inject = ['tools']

/** Static allow or deny policy supplied by an individual preset row. */
export interface SurfaceConfig {
  allow?: string[]
  deny?: string[]
}

/**
 * Keep the Agent tool surface synchronized with preset and live user policy.
 *
 * In allow mode, every restrictable inherited tool is hidden unless explicitly
 * allowed. In deny mode, only listed names are hidden. `run_code` is always
 * preserved, and the live settings allow list wins over either policy.
 * Reinstalling an identical mask is skipped to avoid recursive tool changes.
 * @param ctx - Preset-scope tool registry, settings service, and event source.
 * @param config - Static allow or deny list from the preset composition.
 */
export function apply(ctx: SurfaceContext, config: SurfaceConfig = {}): void {
  const configured = config.allow ?? []
  if (!Array.isArray(configured) || configured.some(name => typeof name !== 'string')) {
    throw new TypeError('zcode-surface: allow must be an array of tool names')
  }
  const denyOnly = config.deny
  if (denyOnly !== undefined && (!Array.isArray(denyOnly) || denyOnly.some(name => typeof name !== 'string'))) {
    throw new TypeError('zcode-surface: deny must be an array of tool names')
  }
  if (denyOnly?.includes('run_code')) {
    ctx.logger?.warn('zcode-surface: ignoring reserved PTC tool "run_code" in deny list because DSH forbids restricting it')
  }
  const configuredDeny = denyOnly === undefined
    ? undefined
    : [...new Set(denyOnly.filter(name => name !== 'run_code'))]

  let masked: string[] = []
  let dispose: (() => void) | undefined
  let syncing = false

  /** Recompute and atomically replace the active restriction when it changes. */
  const sync = (): void => {
    if (syncing) return
    const allowed = new Set([...configured, ...(ctx.get('zcodeSettings')?.surfaceAllow() ?? [])])
    let deny: string[]
    if (configuredDeny !== undefined) {
      // DSH 0.3.x restrict({ deny }) accepts unoffered names directly.
      deny = configuredDeny.filter(name => !allowed.has(name)).sort()
    } else {
      const known = restrictableHostToolNames(ctx.tools)
      deny = [...known]
        .filter(name => name !== 'run_code' && !allowed.has(name))
        .sort()
    }
    if (deny.length === masked.length && deny.every((name, index) => name === masked[index])) return
    syncing = true
    try {
      const previous = dispose
      const next = deny.length === 0 ? undefined : ctx.tools.restrict({ deny })
      dispose = next
      masked = deny
      previous?.()
    } finally {
      syncing = false
    }
  }

  if (configuredDeny === undefined) {
    ctx.on('tools/change', sync)
  }
  ctx.on('settings/document-updated', sync)
  sync()
}
