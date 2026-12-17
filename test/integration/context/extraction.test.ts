/**
 * Mounted proof for interactive memory extraction.
 *
 * Contract, from pinned ZCode plus the review on 2026-11-19: a successful
 * interactive turn writes durable entries to `FACTS.md` first, then makes sure
 * `MEMORY.md` carries the stable pointer. A headless run, a disabled setting or
 * a failed turn writes nothing, and a facts write that fails must not leave a
 * pointer behind.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { native, mount, mountSessions, createSession, temporary } from '../../fixtures/native-host.ts'
import type { HostValue } from '../../fixtures/native-host.ts'
import { createFakeModel } from '../../fixtures/fake-model.ts'
import * as context from '../../../src/context/index.ts'

const { Context } = await native('cordis')
const {
  LlmRuntime,
  createAssistantMessage,
  createUserMessage,
} = await native('dsh-llm')
const { TokenMeter } = await native('dsh-token-meter')
const { SystemPrompt } = await native('dsh-system-prompt')
const { LocalFileSystem } = await native('dsh-fs-local')
const { WorkingDirectoryService } = await native('dsh-working-directory')
const { SessionProjectionRegistry } = await native('dsh-session-projection')
const sandbox = await native('dsh-sandbox-policy')

const SandboxPolicyService = sandbox.default ?? sandbox.SandboxPolicyService
const setSandboxMode = sandbox.setSandboxMode

async function setup(t: TestContext, settings?: HostValue) {
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, LlmRuntime)
  await mount(host, TokenMeter)
  await mount(host, SystemPrompt)
  await mount(host, LocalFileSystem)
  await mount(host, WorkingDirectoryService)
  await mount(host, SandboxPolicyService)
  // Extraction keeps bulleted lines, so the scripted model answers with one.
  const { model } = createFakeModel({ reply: '- Deploys go through staging.' })
  host.llm.registerAdapter(['fake'], model)
  await mount(host, context, {})
  if (settings) host.provide('zcodeSettings', { context: () => settings })

  const workspace = await temporary(t)
  await mkdir(join(workspace, '.zcode/memory'), { recursive: true })
  // The session cwd is the workspace root the sandbox policy reports, so the
  // memory files land in the temp workspace and not in the process cwd.
  const session = await createSession(host, undefined, { meta: { cwd: workspace } })
  session.append('request/header', {
    header: { config: { provider: 'fake', model: 'fake' }, cwd: workspace },
    reason: 'initial',
  })
  session.append('working-directory/change', { cwd: workspace })
  setSandboxMode(session, 'workspace-write')
  session.append('turn/start', { turn: 1 })
  session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: 'remember that deploys go through staging' }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
  session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        source: { provider: 'fake', model: 'fake' },
        content: [{ type: 'text', text: 'Noted: deploys go through staging.' }],
      }),
    },
    { surfaceOp: 'append' },
  )
  session.append('turn/end', { turn: 1 })
  return { host, session, workspace, model }
}

function agentFor(session: HostValue) {
  return {
    session,
    options: { provider: 'fake', model: 'fake' },
    ctx: { fiber: { assertActive() {} } },
    runMaintenance: async <T>(task: (signal: AbortSignal) => Promise<T>) =>
      task(new AbortController().signal),
  }
}

async function fire(host: HostValue, event: string, payload: unknown) {
  if (typeof host.parallel === 'function') return host.parallel(event, payload)
  return host.emit(event, payload)
}

async function runTurn(host: HostValue, agent: HostValue) {
  const signal = new AbortController().signal
  await fire(host, 'agent/created', { agent, signal })
  await fire(host, 'agent/turn-stopping', { agent, turn: 1, signal })
}

test('an interactive turn writes FACTS.md and then the MEMORY.md pointer', async (t) => {
  const { host, session, workspace } = await setup(t)
  await runTurn(host, agentFor(session))

  const facts = await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8')
  const index = await readFile(join(workspace, '.zcode/memory/MEMORY.md'), 'utf8')
  assert.match(facts, /staging/, 'FACTS.md carries no extracted line')
  assert.match(index, /FACTS\.md/, 'MEMORY.md carries no pointer to FACTS.md')
})

test('a failed turn writes nothing', async (t) => {
  const { host, session, workspace } = await setup(t)
  const agent = agentFor(session)
  const signal = new AbortController().signal
  await fire(host, 'agent/created', { agent, signal })
  await fire(host, 'agent/error', { agent, turn: 1 })
  await fire(host, 'agent/turn-stopping', { agent, turn: 1, signal })

  await assert.rejects(readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8'))
})

test('a headless run writes nothing', async (t) => {
  const { host, session, workspace } = await setup(t, {
    headless: true,
    memoryEnabled: true,
    memoryExtractionEnabled: true,
    compactionEnabled: true,
    microcompactionEnabled: false,
    compactionThreshold: 0.9,
    microcompactionThreshold: 0.7,
    memoryMaxBytes: 32 * 1024,
    workspaceMemoryRoot: '.zcode/memory',
  })
  await runTurn(host, agentFor(session))

  await assert.rejects(readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8'))
})

test('a failed facts write leaves no pointer behind', async (t) => {
  const { host, session, workspace } = await setup(t)
  // Put a directory where FACTS.md belongs so the facts write cannot happen.
  await mkdir(join(workspace, '.zcode/memory/FACTS.md'), { recursive: true })

  await runTurn(host, agentFor(session))

  // The turn must not fail, and no pointer may exist without facts.
  await assert.rejects(readFile(join(workspace, '.zcode/memory/MEMORY.md'), 'utf8'))
})

test('extraction preserves host sandbox policy workspaceRoot and skips writes in read-only mode', async (t) => {
  const { host, session, workspace } = await setup(t)
  const outside = await temporary(t)
  // Simulate a read-only policy: extraction must return no-op without creating directories or writing.
  setSandboxMode(session, 'read-only')
  await runTurn(host, agentFor(session))
  await assert.rejects(readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8'))

  // When host policy pins a workspaceRoot that differs from session.header.cwd,
  // extraction must target and pass the host policy's workspaceRoot untouched.
  const pinnedHost = new Context() as HostValue
  t.after(() => pinnedHost.fiber.dispose())
  await mountSessions(pinnedHost)
  await mount(pinnedHost, SessionProjectionRegistry)
  await mount(pinnedHost, LlmRuntime)
  await mount(pinnedHost, TokenMeter)
  await mount(pinnedHost, SystemPrompt)
  await mount(pinnedHost, LocalFileSystem)
  await mount(pinnedHost, WorkingDirectoryService)
  const pinnedPolicy = { mode: 'workspace-write' as const, workspaceRoot: workspace }
  pinnedHost.provide('sandboxPolicy', { resolve: () => pinnedPolicy })
  const seenPolicies: unknown[] = []
  const origWriteText = pinnedHost.fs.writeText.bind(pinnedHost.fs)
  pinnedHost.fs.writeText = async (...args: unknown[]) => {
    seenPolicies.push(args[4])
    return origWriteText(...args)
  }
  const { model } = createFakeModel({ reply: '- Policy root wins.' })
  pinnedHost.llm.registerAdapter(['fake'], model)
  await mount(pinnedHost, context, {})

  const otherSession = await createSession(pinnedHost, undefined, { meta: { cwd: outside } })
  otherSession.append('request/header', {
    header: { config: { provider: 'fake', model: 'fake' }, cwd: outside },
    reason: 'initial',
  })
  otherSession.append('turn/start', { turn: 1 })
  otherSession.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: 'remember policy root' }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
  otherSession.append('turn/end', { turn: 1 })

  await runTurn(pinnedHost, agentFor(otherSession))
  assert.ok(seenPolicies.length > 0)
  assert.ok(seenPolicies.every(policy => policy === pinnedPolicy), 'extraction must pass the host policy verbatim')
  assert.match(await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8'), /Policy root wins/)
  await assert.rejects(readFile(join(outside, '.zcode/memory/FACTS.md'), 'utf8'))
})

test('concurrent extractions retry on version conflict without losing facts, and a missing index repairs on a later turn', async (t) => {
  const workspace = await temporary(t)
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, LlmRuntime)
  await mount(host, TokenMeter)
  await mount(host, SystemPrompt)
  await mount(host, LocalFileSystem)
  await mount(host, WorkingDirectoryService)
  await mount(host, SandboxPolicyService)

  const { model } = createFakeModel({
    script: [
      { text: '- Fact from session A.' },
      { text: '- Fact from session B.' },
      { text: 'Nothing to save.' },
    ],
  })
  host.llm.registerAdapter(['fake'], model)
  await mount(host, context, {})

  const makeSession = async (text: string) => {
    const s = await createSession(host, undefined, { meta: { cwd: workspace } })
    s.append('request/header', { header: { config: { provider: 'fake', model: 'fake' }, cwd: workspace }, reason: 'initial' })
    s.append('working-directory/change', { cwd: workspace })
    setSandboxMode(s, 'workspace-write')
    s.append('turn/start', { turn: 1 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('turn/end', { turn: 1 })
    return s
  }
  const sessionA = await makeSession('remember project fact A')
  const sessionB = await makeSession('remember project fact B')

  // Run both extractions concurrently: optimistic write intent + retry must keep both facts.
  await Promise.all([runTurn(host, agentFor(sessionA)), runTurn(host, agentFor(sessionB))])
  const factsText = await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8')
  assert.match(factsText, /Fact from session A/, 'session A fact must not be overwritten')
  assert.match(factsText, /Fact from session B/, 'session B fact must not be overwritten')

  // Simulate a prior MEMORY.md write failure by clearing MEMORY.md while FACTS.md remains.
  await writeFile(join(workspace, '.zcode/memory/MEMORY.md'), '', 'utf8')
  const sessionC = await makeSession('confirm no new facts here')
  await runTurn(host, agentFor(sessionC))
  const repairedIndex = await readFile(join(workspace, '.zcode/memory/MEMORY.md'), 'utf8')
  assert.match(repairedIndex, /FACTS\.md/, 'missing index entry must be repaired even when no new facts are extracted')

  // Even if a host fs/write-intent hook supplies a newer version than the read basis,
  // extraction detects the mismatch, re-reads, and preserves concurrent facts.
  let injectedNewerOnce = false
  host.on('fs/write-intent', async (fileTarget: unknown, _actor: unknown, next: () => unknown) => {
    if (!injectedNewerOnce && String(host.fs.processPath(fileTarget)).endsWith('FACTS.md')) {
      injectedNewerOnce = true
      await writeFile(join(workspace, '.zcode/memory/FACTS.md'), `${factsText}- Concurrent external fact.\n`, 'utf8')
      const latest = await host.fs.stat(fileTarget)
      return { kind: 'replaceIfVersion', version: latest.version }
    }
    return next()
  })
  const { model: modelD } = createFakeModel({ reply: '- Fact from session D.' })
  host.llm.registerAdapter(['fake-d'], modelD)
  const sessionD = await createSession(host, undefined, { meta: { cwd: workspace } })
  sessionD.append('request/header', { header: { config: { provider: 'fake-d', model: 'fake' }, cwd: workspace }, reason: 'initial' })
  sessionD.append('working-directory/change', { cwd: workspace })
  setSandboxMode(sessionD, 'workspace-write')
  sessionD.append('turn/start', { turn: 1 })
  sessionD.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'remember project fact D' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  sessionD.append('turn/end', { turn: 1 })
  await runTurn(host, { ...agentFor(sessionD), options: { provider: 'fake-d', model: 'fake' } })
  const finalFacts = await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8')
  assert.match(finalFacts, /Concurrent external fact/, 'newer host write-intent must not overwrite concurrent fact')
  assert.match(finalFacts, /Fact from session D/, 'session D fact must be merged with concurrent fact')
})
