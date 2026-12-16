/**
 * Narrow Cordis service contracts used by the ZCode surface policy.
 * @module
 */
import type { ZcodeSettingsService } from './config.js'

/** Current set of inherited tool names reported by DSH 0.3.x `tools.names()`. */
export interface ToolsNames {
  readonly restrictable: ReadonlySet<string>
  readonly known: ReadonlySet<string>
}

/**
 * Tool registry operations needed to install and dispose a deny mask.
 * Note: `names()` is a TypeScript-private runtime method on DSH 0.3.0-rc.2's
 * `ToolsService` (accessed through a guarded adapter in `surface.ts`).
 */
export interface ToolsServiceLike {
  names?(scope?: unknown): ToolsNames
  restrict(filter: { deny: readonly string[] }): () => void
}

/** Preset-scope context observed by the surface synchronization plugin. */
export interface SurfaceContext {
  tools: ToolsServiceLike
  logger?: { warn(message: string): void }
  get(name: 'zcodeSettings'): ZcodeSettingsService | undefined
  on(event: 'tools/change', listener: () => void): void
  on(event: 'settings/document-updated', listener: () => void): void
}
