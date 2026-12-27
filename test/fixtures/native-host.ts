/**
 * Native test helpers backed by the installed DeepSeek Harness.
 *
 * Tests must share Cordis, scope and session identities with the host that will
 * load this package, so they mount the host's public entry points from the
 * external installation instead of installing a second dependency graph here.
 * Nothing in this fixture starts a profile, reads user settings, opens a socket
 * or reaches the network.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { TestContext } from 'node:test'
import { installedHostAnchor } from './native-anchor.ts'

export { SUPPORTED_HOST_RANGE } from './native-anchor.ts'

/** A host-owned value (context, session, service, tool). */
export type HostValue = any

/** A host package namespace, typed by the host and not by this package. */
export type NativeModule = Record<string, any>

/** A mounted plugin fiber owned by the calling test context. */
export interface HostFiber {
  await(): Promise<void>
  dispose(): void | Promise<void>
}

/** The Cordis context members these fixtures mount a plugin through. */
export interface MountableContext {
  plugin(plugin: unknown, config?: unknown): HostFiber
}

const anchor = installedHostAnchor()
const require = createRequire(anchor)

/** Installed host version read directly from the resolved `@deepseek-ai/dsh/package.json`. */
export const hostVersion: string = (require(anchor) as { version: string }).version

/**
 * Import one public host entry.
 * @param name - package name without the `@deepseek-ai/` prefix.
 * @returns the package namespace.
 */
export async function native(name: string): Promise<NativeModule> {
  return import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href)
}

/**
 * Import a runtime dependency resolved from the installed DSH host (for example `semver`).
 */
export async function nativeDependency(name: string): Promise<NativeModule> {
  return import(pathToFileURL(require.resolve(name)).href)
}

/** Mount DSH 0.3.x / 0.4.x SessionStore and in-memory PersistedSessionDataService. */
export async function mountSessions(ctx: MountableContext): Promise<void> {
  const { SessionStore } = await native('dsh-session-store')
  const { PersistedSessionDataService } = await native('dsh-session-data-persisted')
  await mount(ctx, SessionStore)
  await mount(ctx, PersistedSessionDataService)
}

/** Create, enter, and announce a live Session in DSH 0.3.x / 0.4.x. */
export async function createSession(
  ctx: HostValue,
  id: string = randomUUID(),
  options?: { meta?: Record<string, unknown> },
): Promise<HostValue> {
  const { SessionId } = await native('dsh-session')
  const data = await ctx.sessionData.create(SessionId(id), options?.meta)
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return session
}

/** Register a synthetic Agent with DSH 0.3.x (`register`) or 0.4.x (`enter` + `announce`). */
export async function registerAgent(
  ctx: HostValue,
  agent: HostValue,
  source: 'startup' | 'resume' | 'clear' | 'compact' = 'startup',
): Promise<() => void> {
  if (typeof ctx.agents.register === 'function') {
    return await ctx.agents.register(agent)
  }
  const remove = ctx.agents.enter(agent)
  try {
    await ctx.agents.announce(agent, source)
  } catch (error) {
    remove()
    throw error
  }
  return remove
}

/** Return the platform-native local shell executor plugin (pwsh on Windows, bash on POSIX). */
export async function localShellExecutor(): Promise<HostValue> {
  if (process.platform === 'win32') return (await native('dsh-pwsh-local')).PwshLocalExecutor
  return (await native('dsh-bash-local')).LocalBashExecutor
}

/** Return the platform-native sandboxed shell executor plugin (pwsh on Windows, bash on POSIX). */
export async function sandboxShellExecutor(): Promise<HostValue> {
  if (process.platform === 'win32') {
    const mod = await native('dsh-pwsh-sandbox')
    return mod.SandboxPwshExecutor ?? mod.PwshSandboxExecutor ?? mod.default
  }
  return (await native('dsh-bash-sandbox')).SandboxBashExecutor
}

/** Capture exact package provenance for a failure report instead of guessing versions. */
export async function provenance(names: string[]): Promise<Array<{ name: string; version: string; manifestPath: string }>> {
  return Promise.all(names.map(async name => {
    const manifestPath = await realpath(require.resolve(`@deepseek-ai/${name}/package.json`))
    const { version } = JSON.parse(await readFile(manifestPath, 'utf8')) as { version: string }
    return { name: `@deepseek-ai/${name}`, version, manifestPath }
  }))
}

/**
 * Mount and await a host plugin. Teardown stays with the root fiber that the
 * calling test disposes.
 * @param ctx - the context to mount on.
 * @param plugin - the plugin value.
 * @param config - optional row config.
 */
export async function mount(ctx: MountableContext, plugin: unknown, config?: unknown): Promise<HostFiber> {
  const fiber = ctx.plugin(plugin, config)
  await fiber.await()
  return fiber
}

/**
 * Own a unique temporary root and check its identity before recursive cleanup.
 * @param t - the calling test, which disposes the directory.
 */
export async function temporary(t: TestContext): Promise<string> {
  const parent = await realpath(tmpdir())
  const path = await mkdtemp(join(parent, 'zcode-proof-'))
  t.after(async () => {
    assert.equal(dirname(path), parent, 'refusing to remove a directory that left the temp root')
    assert.equal(await realpath(path), path, 'refusing to remove a directory that was replaced by a link')
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  return path
}

/**
 * Own an isolated profile root for tests that read or write settings.
 *
 * The returned environment redirects `DSH_HOME` and `HOME` at the temporary
 * root, so a test that spawns a host process cannot see or modify the real
 * profile. Values are returned rather than assigned: the caller decides
 * whether its host reads them.
 * @param t - the calling test, which disposes the directory.
 */
export async function isolatedHome(t: TestContext): Promise<{ root: string; home: string; env: Record<string, string> }> {
  const root = await temporary(t)
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh-home')
  await mkdir(home, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  return { root, home: dshHome, env: { HOME: home, DSH_HOME: dshHome } }
}
