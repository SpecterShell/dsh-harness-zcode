/**
 * Locate and validate the installed DeepSeek Harness used by native tests.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** The host version these proofs are written against. */
export const HOST_VERSION = '0.3.0-rc.4'

/**
 * Find the installed host manifest from `DSH_NATIVE_ANCHOR` or the `dsh` command.
 */
export function installedHostAnchor(): string {
  const anchor = findInstalledHostAnchor()
  assert.ok(
    anchor !== undefined,
    'no installed host found: put `dsh` on PATH or set DSH_NATIVE_ANCHOR to its package.json',
  )
  assert.ok(
    isAbsolute(anchor),
    'DSH_NATIVE_ANCHOR must be an absolute path to the installed @deepseek-ai/dsh/package.json',
  )
  const manifest = JSON.parse(readFileSync(anchor, 'utf8')) as {
    name?: unknown
    version?: unknown
  }
  assert.equal(
    manifest.name,
    '@deepseek-ai/dsh',
    'DSH_NATIVE_ANCHOR must name the @deepseek-ai/dsh manifest',
  )
  assert.match(
    String(manifest.version),
    /^0\.3\./,
    `these proofs are written against host 0.3.x (${HOST_VERSION}); the installed host is ${String(manifest.version)}`,
  )
  return anchor
}

function findInstalledHostAnchor(): string | undefined {
  const explicit = process.env.DSH_NATIVE_ANCHOR
  if (explicit !== undefined && explicit !== '') return explicit
  try {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which'
    const output = execFileSync(locator, ['dsh'], { encoding: 'utf8' }).trim()
    const candidates = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    for (const executable of candidates) {
      try {
        const shim = readFileSync(executable, 'utf8')
        const pnpmAssign = /cmd-shim-target=([^\r\n]+)/.exec(shim)?.[1]?.trim()
        const pnpmPath = pnpmAssign?.replace(/^(['"])(.*)\1$/, '$2')
        if (pnpmPath !== undefined && /[\\/]lib[\\/]bin\.js$/i.test(pnpmPath)) {
          const pnpmRoot = pnpmPath.replace(/[\\/]lib[\\/]bin\.js$/i, '')
          const manifest = resolve(dirname(executable), pnpmRoot, 'package.json')
          const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }
          if (parsed.name === '@deepseek-ai/dsh') return manifest
        }
        const winTarget = /node_modules[\\/]+@deepseek-ai[\\/]+dsh[\\/]+lib[\\/]+bin\.js/.exec(shim)?.[0]
        if (winTarget !== undefined) {
          const manifest = resolve(dirname(executable), dirname(dirname(winTarget)), 'package.json')
          const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }
          if (parsed.name === '@deepseek-ai/dsh') return manifest
        }
      } catch {
        // Not a readable shim; fall through to directory walk.
      }
      try {
        for (let directory = dirname(realpathSync(executable)); ; directory = dirname(directory)) {
          const manifest = join(directory, 'package.json')
          try {
            const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }
            if (parsed.name === '@deepseek-ai/dsh') return manifest
          } catch {
            // Not this directory's manifest; keep walking toward the install root.
          }
          if (dirname(directory) === directory) break
        }
      } catch {
        // Candidate could not be resolved; try the next candidate from PATH.
      }
    }
    return undefined
  } catch {
    return undefined
  }
}
