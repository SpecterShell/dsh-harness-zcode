/**
 * Real-host semantic compatibility proofs against installed
 * `@deepseek-ai/dsh` (0.3.x and 0.4.x) covering every host contract relied upon
 * by `dsh-harness-zcode`.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import {
  native,
  nativeDependency,
  hostVersion,
  mount,
  mountSessions,
  createSession,
  registerAgent,
  localShellExecutor,
  temporary,
} from '../fixtures/native-host.ts'
import type { HostValue } from '../fixtures/native-host.ts'
import * as zcodeTools from '../../src/tools/index.ts'

const semverMod = (await nativeDependency('semver')).default as {
  satisfies(version: string, range: string, options?: { includePrerelease?: boolean }): boolean
}
const EXPECTED_DSH_RANGE = '>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.3 <0.5.0-0'
const EXPECTED_CORDIS_RANGE = '^4.1.0 || >=4.2.2-alpha.1 <5.0.0-0'

// Module-scope host precondition: verify installed host is a supported DSH 0.3.x or 0.4.x
// release (and exact pinned version when EXPECTED_DSH_VERSION is set, as in CI).
function assertSupportedDshHost(version: string, expected = process.env.EXPECTED_DSH_VERSION): void {
  assert.equal(
    semverMod.satisfies(version, EXPECTED_DSH_RANGE),
    true,
    `Semantic compatibility proofs require DSH matching ${EXPECTED_DSH_RANGE}, found ${version}`,
  )
  if (expected) {
    assert.equal(version, expected, `Semantic compatibility proofs require pinned DSH ${expected}, found ${version}`)
  }
}
assertSupportedDshHost(hostVersion)

const { Context } = await native('cordis')
const { ToolsService } = await native('dsh-tools')
const { SystemPrompt } = await native('dsh-system-prompt')
const { SessionProjectionRegistry } = await native('dsh-session-projection')
const { LlmRuntime, LlmAdapter, createUserMessage, createAssistantMessage, ToolCallId } = await native('dsh-llm')
const { LocalFileSystem } = await native('dsh-fs-local')
const { SandboxedFileSystem } = await native('dsh-fs-sandbox')
const { LocalSandboxProvider } = await native('dsh-sandbox-local')
const { WorkingDirectoryService } = await native('dsh-working-directory')
const { LocalAttachmentStore } = await native('dsh-attachment-local')
const { TokenMeter } = await native('dsh-token-meter')
const { AgentRegistry } = await native('dsh-agent')
const AgentLoop = (await native('dsh-agent-loop')).default
const executor = await native('dsh-tool-registry-native')
const { SessionStore } = await native('dsh-session-store')
const { PersistedSessionDataService } = await native('dsh-session-data-persisted')
const jsonlPersistence = await native('dsh-session-persistence-jsonl')
const { createScope, scopeOf } = await native('dsh-scope')
const { compactCheckpointSource, CompactionId } = await native('dsh-compaction')
const shellModule = await native('dsh-shell')
const ShellExecutor = shellModule.default ?? shellModule
const LocalShellExecutor = await localShellExecutor()
const sandbox = await native('dsh-sandbox-policy')
const SandboxPolicyService = sandbox.default ?? sandbox.SandboxPolicyService

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
)

function dummyTool(name: string) {
  return {
    name,
    description: `Proof tool ${name}`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    execute: async () => name,
  }
}

await test('ctx.tools.names().restrictable reports restrictable names and restrict({ deny }) filters them', async t => {
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, SystemPrompt, { includeHarnessIdentity: false })
  await mount(host, ToolsService)

  host.tools.register(dummyTool('alpha'))
  host.tools.register(dummyTool('beta'))
  host.tools.register(dummyTool('gamma'))

  const names = host.tools.names()
  assert.ok(names.restrictable instanceof Set)
  assert.ok(names.restrictable.has('alpha'))
  assert.ok(names.restrictable.has('beta'))
  assert.ok(names.restrictable.has('gamma'))

  let scopedCtx: HostValue
  await mount(host, {
    name: 'proof-restrict-scope',
    inject: ['tools'],
    async apply(ctx: HostValue) {
      const scope = createScope(ctx, { id: 'scope-a' })
      await scope.ctx.fiber.await()
      scopedCtx = scope.ctx
    },
  })
  const release = scopedCtx.tools.restrict({ deny: ['beta'] })
  t.after(() => release())

  const visible = [...host.tools.visible(scopeOf(scopedCtx)).values()].map((tool: HostValue) => tool.name).sort()
  assert.deepEqual(visible, ['alpha', 'gamma'])
})

await test('ctx.llm.resolveModelInfo resolves window fields, unavailable metadata, provider errors, and cancellation', async t => {
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mount(host, LlmRuntime)

  let abortedInsideAdapter = false
  class InfoAdapter extends (LlmAdapter as new () => HostValue) {
    providerInfo() { return { id: 'proof', name: 'Proof' } }
    async resolveModel(provider: string, model: string, signal?: AbortSignal) {
      if (model === 'missing') return undefined
      if (model === 'no-context') return { provider, id: model, name: model, inputModalities: ['text'] }
      if (model === 'boom') throw new Error('provider metadata boom')
      if (model === 'slow') {
        await new Promise<void>((_, reject) => {
          const onAbort = () => {
            abortedInsideAdapter = true
            reject(signal?.reason ?? new Error('aborted'))
          }
          if (signal?.aborted) onAbort()
          else signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      return {
        provider,
        id: model,
        name: model,
        context: { contextWindow: 128_000 },
        inputModalities: ['text', 'image'],
      }
    }
    async *stream() {
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  host.llm.registerAdapter(['proof'], new InfoAdapter())

  const ok = await host.llm.resolveModelInfo('proof', 'known')
  assert.equal(ok?.context?.contextWindow, 128_000)
  assert.deepEqual(ok?.inputModalities, ['text', 'image'])

  // Registered adapter returning undefined fails normalization cleanly.
  await assert.rejects(host.llm.resolveModelInfo('proof', 'missing'))

  // Registered adapter returning metadata without context preserves undefined contextWindow.
  const noContext = await host.llm.resolveModelInfo('proof', 'no-context')
  assert.equal(noContext?.context?.contextWindow, undefined)
  assert.deepEqual(noContext?.inputModalities, ['text'])

  await assert.rejects(host.llm.resolveModelInfo('unregistered-provider', 'missing'))
  await assert.rejects(host.llm.resolveModelInfo('proof', 'boom'), /provider metadata boom/)

  const controller = new AbortController()
  const pending = host.llm.resolveModelInfo('proof', 'slow', controller.signal)
  controller.abort(new Error('cancelled'))
  await assert.rejects(pending)
  assert.equal(abortedInsideAdapter, true)
})

await test('ctx.fs.readByteRange reads exact byte ranges, handles partial UTF-8 and EOF without emitting fs/observed', async t => {
  const root = await temporary(t)
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mount(host, LocalFileSystem, { cwd: root })

  const observed: unknown[] = []
  host.on('fs/observed', (event: unknown) => observed.push(event))

  const file = join(root, 'utf8.txt')
  await writeFile(file, 'A你B', 'utf8')
  const target = await host.fs.resolve(file)

  const head = await host.fs.readByteRange(target, { offset: 0, length: 2 })
  assert.deepEqual(Buffer.from(head), Buffer.from([0x41, 0xe4]))

  const tail = await host.fs.readByteRange(target, { offset: 2, length: 100 })
  assert.deepEqual(Buffer.from(tail), Buffer.from([0xbd, 0xa0, 0x42]))

  const eof = await host.fs.readByteRange(target, { offset: 50, length: 10 })
  assert.equal(eof.length, 0)
  assert.equal(observed.length, 0, 'readByteRange must not mutate fs/observed')
})

await test('ctx.fs.stat().version stays stable on unchanged files and changes on same-size overwrite and replacement', async t => {
  const root = await temporary(t)
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mount(host, LocalFileSystem, { cwd: root })

  const file = join(root, 'versioned.txt')
  await writeFile(file, 'aaaa', 'utf8')
  const target = await host.fs.resolve(file)
  const s1 = await host.fs.stat(target)
  const s2 = await host.fs.stat(target)
  assert.equal(typeof s1.version, 'string')
  assert.equal(s1.version, s2.version)

  await new Promise(resolve => setTimeout(resolve, 25))
  await writeFile(file, 'bbbb', 'utf8')
  const s3 = await host.fs.stat(target)
  assert.notEqual(s3.version, s1.version, 'in-place same-size overwrite changes stat.version')

  const replacement = join(root, 'replacement.txt')
  await writeFile(replacement, 'cccc', 'utf8')
  await new Promise(resolve => setTimeout(resolve, 25))
  await rename(replacement, file)
  const s4 = await host.fs.stat(target)
  assert.notEqual(s4.version, s3.version, 'file replacement at same path changes stat.version')
})

await test('ctx.fs.writeText enforces independent sandbox policies and never creates unauthorized parent directories', async t => {
  const root = await temporary(t)
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, SystemPrompt, { includeHarnessIdentity: false })
  await mount(host, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  await mount(host, LocalSandboxProvider)
  await mount(host, SandboxedFileSystem, { cwd: workspace })

  // Case 1: Inside workspace + workspace-write -> allowed, parent dir created.
  const allowed = join(workspace, 'nested', 'dir', 'ok.txt')
  await host.fs.writeText(
    await host.fs.resolve(allowed),
    'hello',
    { kind: 'createIfAbsent' },
    new AbortController().signal,
    { mode: 'workspace-write', workspaceRoot: workspace },
  )
  assert.equal(await readFile(allowed, 'utf8'), 'hello')

  // Case 2: Inside workspace + read-only -> denied with exact FS_SANDBOX_DENIED, parent dir NOT created.
  const readOnlyDir = join(workspace, 'ro-alpha-dir')
  await assert.rejects(
    host.fs.writeText(
      await host.fs.resolve(join(readOnlyDir, 'blocked.txt')),
      'blocked',
      { kind: 'createIfAbsent' },
      new AbortController().signal,
      { mode: 'read-only', workspaceRoot: workspace },
    ),
    { name: 'FsError', code: 'FS_SANDBOX_DENIED' },
  )
  assert.equal(existsSync(readOnlyDir), false, 'read-only denial inside workspace must not create parent directory')

  // Case 3: Outside workspace (and outside os.tmpdir, which DSH workspace-write allows) -> exact FS_SANDBOX_DENIED, parent dir NOT created.
  const outsideDir = join(homedir(), `.dsh-zcode-proof-ext-${randomUUID()}`)
  await assert.rejects(
    host.fs.writeText(
      await host.fs.resolve(join(outsideDir, 'escape.txt')),
      'blocked',
      { kind: 'createIfAbsent' },
      new AbortController().signal,
      { mode: 'workspace-write', workspaceRoot: workspace },
    ),
    { name: 'FsError', code: 'FS_SANDBOX_DENIED' },
  )
  assert.equal(existsSync(outsideDir), false, 'outside-workspace denial under workspace-write must not create parent directory')
})

await test('ctx.attachments.saveImage enforces byte/format limits and Read produces a model-visible image block or rejects non-vision routes', async t => {
  const workspace = await temporary(t)
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, SystemPrompt, { includeHarnessIdentity: false })
  await mount(host, LlmRuntime)
  await mount(host, LocalFileSystem, { cwd: workspace })
  await mount(host, WorkingDirectoryService, { defaultDirectory: workspace })
  await mount(host, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  await mount(host, ShellExecutor)
  await mount(host, LocalShellExecutor, { cwd: workspace, graceMs: 100 })
  await mount(host, ToolsService)
  await mount(host, executor)
  await mount(host, LocalAttachmentStore, { dshHome: join(workspace, 'dsh-home'), maxImageBytes: 1024 })
  await mount(host, zcodeTools)

  assert.equal(host.attachments.imageLimits.maxImageBytes, 1024)

  // 1. Attachment store rejects invalid image bytes.
  await assert.rejects(
    host.attachments.saveImage({ data: Buffer.from('not-a-png'), mediaType: 'image/png', name: 'bad.png' }),
  )

  // 2. Attachment store rejects oversized image bytes (> maxImageBytes).
  const oversized = Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(2048, 0)])
  await assert.rejects(
    host.attachments.saveImage({ data: oversized, mediaType: 'image/png', name: 'huge.png' }),
  )

  // 3. Valid image succeeds and returns metadata.
  const saved = await host.attachments.saveImage({ data: ONE_PIXEL_PNG, mediaType: 'image/png', name: 'pixel.png' })
  assert.ok(typeof saved.attachmentId === 'string' && saved.attachmentId.length > 0)
  assert.equal(saved.width, 1)
  assert.equal(saved.height, 1)

  // 4. Real Read tool produces a model-visible image block on vision route,
  //    and rejects BEFORE saveImage on a non-vision route.
  let visionEnabled = true
  class VisionAdapter extends (LlmAdapter as new () => HostValue) {
    providerInfo() { return { id: 'vision-test', name: 'VisionTest' } }
    async resolveModel(provider: string, model: string) {
      return {
        provider,
        id: model,
        name: model,
        context: { contextWindow: 32_000 },
        inputModalities: visionEnabled ? ['text', 'image'] : ['text'],
      }
    }
    async *stream() {
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  host.llm.registerAdapter(['vision-test'], new VisionAdapter())

  const pngPath = join(workspace, 'sample.png')
  await writeFile(pngPath, ONE_PIXEL_PNG)
  const session = await createSession(host, undefined, { meta: { cwd: workspace } })
  session.append('request/header', { header: { config: { provider: 'vision-test', model: 'm1' }, cwd: workspace }, reason: 'initial' })
  session.append('working-directory/change', { cwd: workspace })
  const agent = { id: session.id, session, options: { provider: 'vision-test', model: 'm1' }, ctx: { fiber: { assertActive() {} } } }

  const execBatch = await host.tools.execute({
    calls: [{ id: 'img-1', name: 'Read', arguments: { file_path: pngPath } }],
    signal: new AbortController().signal,
    agent,
  })
  const execOutcome = execBatch.results[0]
  assert.equal(execOutcome.result.isError, false, 'Read executes cleanly through host.tools.execute')
  assert.ok(
    execOutcome.result.content.some((block: HostValue) => block.type === 'image'),
    'host.tools.execute transports a model-visible image block for Read',
  )

  visionEnabled = false
  let saveCalls = 0
  const origSave = host.attachments.saveImage.bind(host.attachments)
  host.attachments.saveImage = async (...args: unknown[]) => {
    saveCalls += 1
    return origSave(...args)
  }
  const deniedBatch = await host.tools.execute({
    calls: [{ id: 'img-2', name: 'Read', arguments: { file_path: pngPath } }],
    signal: new AbortController().signal,
    agent,
  })
  const deniedOutcome = deniedBatch.results[0]
  assert.equal(deniedOutcome.result.isError, true, 'non-vision route errors through host.tools.execute')
  assert.match(
    deniedOutcome.result.content.map((b: HostValue) => b.text ?? '').join('\n'),
    /does not support image inputs/i,
  )
  assert.equal(saveCalls, 0, 'non-vision route rejects before calling saveImage')
})

await test('real AgentLoop emits agent/request with same signal as primary llm/stream, interleaves auxiliary purpose streams, handles retries, preserves session identity across steps, and cancels cleanly', async t => {
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  const workspace = await temporary(t)
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, SystemPrompt, { includeHarnessIdentity: false })
  await mount(host, ToolsService)
  await mount(host, executor)
  await mount(host, TokenMeter)
  await mount(host, LlmRuntime)
  await mount(host, LocalFileSystem, { cwd: workspace })
  await mount(host, WorkingDirectoryService, { defaultDirectory: workspace })
  await mount(host, AgentRegistry)
  await mount(host, AgentLoop)

  host.tools.register(dummyTool('ping'))

  const trace: Array<{ kind: 'request' | 'stream'; purpose?: string | undefined; signal?: AbortSignal | undefined; step?: number }> = []
  const sessionRefs: unknown[] = []
  let auxFiredInsideRequest = false
  let activeCancelResolve: (() => void) | undefined
  const activeCancelEntered = new Promise<void>(resolve => { activeCancelResolve = resolve })
  let activeCancelSignalAborted = false
  let activeCancelAdapterSignal: AbortSignal | undefined
  let attemptsAfterCancelStart = 0

  host.on('agent/request', async (payload: HostValue, next: () => Promise<unknown>) => {
    trace.push({ kind: 'request', step: payload.step, signal: payload.signal })
    sessionRefs.push(payload.agent?.session)
    // Interleave an auxiliary compaction stream INSIDE agent/request before primary llm/stream.
    if (!auxFiredInsideRequest) {
      auxFiredInsideRequest = true
      for await (const _chunk of host.llm.stream({
        provider: 'loop-test',
        model: 'm1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }],
        purpose: 'compaction',
        sessionId: payload.agent.session.id,
      })) { /* drain */ }
    }
    return next()
  })
  host.on('llm/stream', (options: HostValue, next: (o: HostValue) => AsyncIterable<HostValue>) => {
    trace.push({ kind: 'stream', purpose: options.purpose, signal: options.signal })
    return next(options)
  })

  let primaryAttempt = 0
  let cancelMode = false
  class LoopAdapter extends (LlmAdapter as new () => HostValue) {
    providerInfo() { return { id: 'loop-test', name: 'LoopTest' } }
    providerRetryPolicy() {
      return {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: ['RATE_LIMIT'],
        backoff: { initialDelayMs: 1, maxDelayMs: 5 },
      }
    }
    async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model, context: { contextWindow: 64_000 } }
    }
    async *stream(req: HostValue) {
      if (req.purpose === 'compaction') {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'aux summary' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'aux summary' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (cancelMode) {
        attemptsAfterCancelStart += 1
        activeCancelAdapterSignal = req.signal
        activeCancelResolve?.()
        await new Promise<void>((_, reject) => {
          const onAbort = () => {
            activeCancelSignalAborted = true
            reject(req.signal?.reason ?? new Error('aborted'))
          }
          if (req.signal?.aborted) onAbort()
          else req.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      primaryAttempt += 1
      if (primaryAttempt === 1) {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: 'RATE_LIMIT', message: 'transient 429' },
          },
        }
        return
      }
      if (primaryAttempt === 2) {
        const id = ToolCallId('call-1')
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: 'ping', argumentsDelta: '{}' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'ping', arguments: '{}' } }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Done after ping.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done after ping.' } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  host.llm.registerAdapter(['loop-test'], new LoopAdapter())

  const isDsh04 = semverMod.satisfies(hostVersion, '>=0.4.0-alpha.3 <0.5.0-0')
  const retryEvent = isDsh04 ? 'agent/request-finish' : 'agent/request-error'
  const requestErrorEvents: Array<{ code?: string; message?: string; decision: 'retry' | 'passthrough' }> = []
  host.on(retryEvent, async (payload: HostValue, next: () => Promise<unknown>) => {
    if (isDsh04 && payload?.reason?.kind !== 'error') return next()
    const failure = isDsh04 ? payload?.reason?.failure : (payload?.failure ?? payload?.error)
    const code = failure?.code
    const message = failure?.message
    if (code === 'RATE_LIMIT' && requestErrorEvents.filter(e => e.decision === 'retry').length === 0) {
      requestErrorEvents.push({ code, message, decision: 'retry' })
      return { kind: 'retry' }
    }
    requestErrorEvents.push({ code, message, decision: 'passthrough' })
    return next()
  })

  const handle = await host.agents.create({
    sessionId: `loop-proof-${randomUUID()}`,
    agentOptions: { provider: 'loop-test', model: 'm1' },
    meta: { cwd: workspace },
  })
  const agent = handle.agent ?? handle
  const initialSession = agent.session

  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Run ping tool' }], source: { kind: 'user' } }))
  await agent.whenIdle()

  // Verify exact ordered trace: request[0] -> auxiliary compaction stream -> primary stream[0] (matching request[0].signal).
  assert.equal(trace[0]?.kind, 'request')
  assert.equal(trace[1]?.kind, 'stream')
  assert.equal(trace[1]?.purpose, 'compaction', 'auxiliary stream interleaved between agent/request and primary llm/stream')
  assert.equal(trace[2]?.kind, 'stream')
  assert.equal(trace[2]?.purpose, undefined)
  assert.equal(trace[2]?.signal, trace[0]?.signal, 'primary stream immediately following agent/request carries exact same AbortSignal')

  const requests = trace.filter(entry => entry.kind === 'request')
  assert.ok(requests.length >= 2, `expected multi-step AgentLoop, got ${requests.length} steps`)
  assert.ok(primaryAttempt >= 3, `expected retry + 2 steps (>=3 primary attempts), got ${primaryAttempt}`)
  assert.deepEqual(
    requestErrorEvents,
    [{ code: 'RATE_LIMIT', message: 'transient 429', decision: 'retry' }],
    `${retryEvent} must receive exact RATE_LIMIT classification and issue one retry decision`,
  )
  const assertStrictTraceCorrelation = (entries: typeof trace) => {
    let currentReq: (typeof trace)[number] | undefined
    let primariesInCurrent = 0
    for (const entry of entries) {
      if (entry.kind === 'request') {
        if (currentReq !== undefined) {
          assert.ok(primariesInCurrent >= 1, 'previous agent/request must have at least one matching primary stream before next request')
        }
        assert.ok(entry.signal instanceof AbortSignal, 'every agent/request must carry a defined AbortSignal')
        currentReq = entry
        primariesInCurrent = 0
        continue
      }
      if (entry.purpose !== undefined) continue
      assert.ok(currentReq !== undefined, 'every primary llm/stream must belong to an active agent/request interval')
      assert.ok(entry.signal instanceof AbortSignal, 'every primary llm/stream must carry a defined AbortSignal')
      assert.equal(entry.signal, currentReq.signal, 'primary llm/stream signal must match its enclosing agent/request signal')
      primariesInCurrent += 1
    }
    if (currentReq !== undefined) {
      assert.ok(primariesInCurrent >= 1, 'final agent/request must have at least one matching primary stream')
    }
  }
  assertStrictTraceCorrelation(trace)
  assert.equal(sessionRefs.length, requests.length, 'every agent/request callback must record agent.session identity')
  for (const ref of sessionRefs) {
    assert.equal(ref, initialSession, 'agent.session identity stays stable across multi-step AgentLoop')
  }

  // Active AgentLoop cancellation: wait until adapter enters active primary stream, then cancel via agent.cancel().
  const traceLenBeforeCancel = trace.length
  cancelMode = true
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Cancel active request' }], source: { kind: 'user' } }))
  await activeCancelEntered
  agent.cancel({ kind: 'user' })
  await agent.whenIdle()
  assert.equal(activeCancelSignalAborted, true, 'active AgentLoop cancellation propagates AbortSignal into live adapter stream')
  assert.equal(attemptsAfterCancelStart, 1, 'cancelled active request must not trigger unintended retries')
  const cancelTrace = trace.slice(traceLenBeforeCancel)
  assertStrictTraceCorrelation(cancelTrace)
  const cancelReqEntry = cancelTrace.find(e => e.kind === 'request')
  assert.ok(cancelReqEntry?.signal instanceof AbortSignal)
  assert.equal(activeCancelAdapterSignal, cancelReqEntry.signal, 'cancelled adapter receives exact agent/request AbortSignal')
  const allRequests = trace.filter(entry => entry.kind === 'request')
  assert.equal(sessionRefs.length, allRequests.length, 'every agent/request including cancellation turn records agent.session identity')
  for (const ref of sessionRefs) {
    assert.equal(ref, initialSession, 'agent.session identity stays stable through cancellation turn')
  }

  // Also verify direct aborted llm.stream yields exact finish.reason.kind === 'aborted'.
  const abortController = new AbortController()
  abortController.abort(new Error('cancel-proof'))
  const chunks: HostValue[] = []
  for await (const chunk of host.llm.stream({
    provider: 'loop-test',
    model: 'm1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'cancel me' }] }],
    signal: abortController.signal,
  })) {
    chunks.push(chunk)
  }
  const finishChunk = chunks.find(c => c.type === 'finish')
  assert.equal(finishChunk?.reason?.kind, 'aborted', 'aborted stream must report exact finish kind "aborted"')
})

await test('disk-backed JsonlSessionPersistence restores exact event sequence with session/end-seed and agent/disposed reports agent payload', async t => {
  const sessionsRoot = await temporary(t)

  const host1 = new Context() as HostValue
  let sessionId!: string
  let u1!: HostValue
  let checkpointEv!: HostValue
  let originalSeq = 0
  const originalEvents: Array<{ seq: number; type: string; data: unknown }> = []
  try {
    await mount(host1, jsonlPersistence, { root: sessionsRoot })
    await mount(host1, PersistedSessionDataService)
    await mount(host1, SessionStore)
    const { SessionId } = await native('dsh-session')
    const sessionData = await host1.sessionData.create(SessionId(`disk-proof-${randomUUID()}`), { cwd: sessionsRoot })
    const session = host1.sessions.prepare(sessionData, { mode: 'create' })
    host1.sessions.enter(session)
    host1.sessions.announce(session)
    sessionId = session.id

    session.append('turn/start', { turn: 1 })
    u1 = session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'first reply' }] }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1 })

    const beforeCompactionSeq = session.seq
    const beforeCompactionEvents: Array<{ seq: number; type: string; data: unknown }> = []
    for (let seq = 0; seq < beforeCompactionSeq; seq += 1) {
      const ev = session.eventAt(seq)
      assert.ok(ev, `pre-compaction event ${seq} exists`)
      beforeCompactionEvents.push({ seq: ev.seq, type: ev.type, data: structuredClone(ev.data) })
    }

    const compactionId = CompactionId('cmp-disk-proof')
    const shadowedSeqs = [...session.surface.nodes]
    const shadowedRange = { start: shadowedSeqs[0]!, end: shadowedSeqs.at(-1)! }
    session.append('compaction/start', { compactionId, turn: null })
    const summaryEv = session.append('compaction/summary', {
      compactionId,
      turn: null,
      summary: [{ type: 'text', text: 'Summary of turn 1' }],
      rawOutput: [{ type: 'text', text: 'Summary of turn 1' }],
      llmStreamCall: true,
      shadowedRange,
      shadowedSeqs,
      shadowedTokenCount: 10,
      provider: 'p',
      model: 'm',
    })
    checkpointEv = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Summary of turn 1' }],
      source: compactCheckpointSource(compactionId),
    }), {
      surfaceOp: { op: 'replace', startSeq: shadowedRange.start, endSeq: shadowedRange.end },
      sourceEventSeqs: [summaryEv.seq, ...shadowedSeqs],
    })
    session.append('compaction/end', { compactionId, turn: null })
    await sessionData.flush()

    assert.ok(session.seq > beforeCompactionSeq, 'compaction advances session.seq monotonically')
    assert.deepEqual([...session.surface.nodes], [checkpointEv.seq], 'checkpoint replaces shadowed messages on visible surface')
    for (const expected of beforeCompactionEvents) {
      const actual = session.eventAt(expected.seq)
      assert.equal(actual?.seq, expected.seq)
      assert.equal(actual?.type, expected.type)
      assert.deepEqual(actual?.data, expected.data)
    }

    originalSeq = session.seq
    for (let seq = 0; seq < originalSeq; seq += 1) {
      const ev = session.eventAt(seq)
      assert.ok(ev, `event ${seq} exists in append-only log across compaction`)
      originalEvents.push({ seq: ev.seq, type: ev.type, data: structuredClone(ev.data) })
    }
  } finally {
    await host1.fiber.dispose()
  }

  const host2 = new Context() as HostValue
  t.after(() => host2.fiber.dispose())
  await mount(host2, jsonlPersistence, { root: sessionsRoot })
  await mount(host2, PersistedSessionDataService)
  await mount(host2, SessionStore)
  await mount(host2, SessionProjectionRegistry)
  await mount(host2, AgentRegistry)

  const restoredData = await host2.sessionData.open(sessionId, { mode: 'write' })
  const restored = host2.sessions.prepare(restoredData, { mode: 'restore' })
  host2.sessions.enter(restored)
  assert.equal(restored.seq, originalSeq + 1, 'restoration appends exactly one session/end-seed event')
  assert.equal(restored.eventAt(originalSeq)?.type, 'session/end-seed')
  assert.deepEqual([...restored.surface.nodes], [checkpointEv.seq], 'restored surface retains compaction checkpoint')
  for (const expected of originalEvents) {
    const actual = restored.eventAt(expected.seq)
    assert.equal(actual?.seq, expected.seq, `restored event ${expected.seq} seq matches`)
    assert.equal(actual?.type, expected.type, `restored event ${expected.seq} type matches`)
    assert.deepEqual(actual?.data, expected.data, `restored event ${expected.seq} payload matches disk log`)
  }
  assert.equal((restored.eventAt(u1.seq)?.data as HostValue)?.content?.[0]?.text, 'first prompt')

  const disposed: HostValue[] = []
  host2.on('agent/disposed', (payload: HostValue) => disposed.push(payload))
  const agent = { id: restored.id, session: restored }
  const unregister = await registerAgent(host2, agent)
  unregister()
  assert.equal(disposed.length, 1)
  assert.equal(disposed[0].agent, agent)
  assert.equal(disposed[0].agent.session, restored)
})

await test('package.json engines.dsh and exact peerDependencies semver-admit installed DSH 0.3.x / 0.4.x host and Cordis', async t => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as {
    engines: { dsh: string }
    peerDependencies: Record<string, string>
  }
  assertSupportedDshHost(hostVersion)
  assert.throws(() => assertSupportedDshHost('0.2.9'), /0\.3\.0-rc\.1/)
  assert.throws(() => assertSupportedDshHost('0.3.0-alpha.1'), /0\.3\.0-rc\.1/)
  assert.throws(() => assertSupportedDshHost('0.4.0-alpha.2'), /0\.4\.0-alpha\.3/)
  assert.throws(() => assertSupportedDshHost('0.5.0-alpha.1'), /0\.5\.0-0/)
  assert.throws(() => assertSupportedDshHost('0.3.0-rc.1', '0.3.0-rc.5'), /0\.3\.0-rc\.5/)
  const semver = semverMod

  const expectedPeers = [
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-fs',
    '@deepseek-ai/dsh-fs-observation-policy',
    '@deepseek-ai/dsh-scope',
    '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-session-store',
    '@deepseek-ai/dsh-subprocess',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-working-directory',
  ].sort()

  assert.deepEqual(Object.keys(manifest.peerDependencies).sort(), expectedPeers)
  assert.equal(manifest.engines.dsh, EXPECTED_DSH_RANGE)
  assert.equal(semver.satisfies(hostVersion, manifest.engines.dsh), true)
  assert.equal(semver.satisfies(hostVersion, manifest.engines.dsh, { includePrerelease: true }), true)

  const cordisRange = manifest.peerDependencies['@deepseek-ai/cordis']
  assert.equal(cordisRange, EXPECTED_CORDIS_RANGE)
  const { provenance } = await import('../fixtures/native-host.ts')
  const peerShortNames = expectedPeers.map(peer => peer.slice('@deepseek-ai/'.length))
  const resolvedPeers = await provenance([...peerShortNames, 'schemastery'])
  const peerVersions = new Map(resolvedPeers.map(entry => [entry.name, entry.version]))
  const hostCordisVersion = String(peerVersions.get('@deepseek-ai/cordis'))
  const hostSchemasteryVersion = String(peerVersions.get('@deepseek-ai/schemastery'))
  const pluginSchemasteryPkg = JSON.parse(readFileSync(realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/schemastery/package.json')), 'utf8')) as { version: string }
  t.diagnostic(`DSH ${hostVersion} (host cordis ${hostCordisVersion}, host schemastery ${hostSchemasteryVersion}, plugin schemastery ${pluginSchemasteryPkg.version})`)

  assert.equal(semver.satisfies(hostCordisVersion, cordisRange), true, `installed @deepseek-ai/cordis@${hostCordisVersion} must satisfy ${cordisRange} under default semver`)
  for (const admitted of ['4.1.0', '4.2.1', '4.2.2-alpha.1', '4.2.2-alpha.4', '4.2.2', '4.3.0']) {
    assert.equal(semver.satisfies(admitted, cordisRange), true, `cordis peer range must admit ${admitted}`)
  }
  for (const rejected of ['4.0.9', '5.0.0-alpha.1', '5.0.0']) {
    assert.equal(semver.satisfies(rejected, cordisRange), false, `cordis peer range must reject ${rejected}`)
  }

  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    assert.equal(range, EXPECTED_DSH_RANGE, `${name} pins exact DSH 0.3/0.4 prerelease-compatible range`)
    const actualPeerVersion = peerVersions.get(name)
    assert.ok(actualPeerVersion, `expected resolved manifest version for ${name}`)
    // Default npm/pnpm semver evaluation (WITHOUT includePrerelease) must admit the resolved peer version.
    assert.equal(semver.satisfies(actualPeerVersion, range), true, `${name}@${actualPeerVersion} must satisfy ${range} under default semver`)
    for (const admitted of ['0.3.0-rc.1', '0.3.0-rc.5', '0.3.5', '0.4.0-alpha.3', '0.4.0-rc.1', '0.4.0', '0.4.1']) {
      assert.equal(semver.satisfies(admitted, range), true, `${name} must admit ${admitted}`)
    }
    for (const rejected of ['0.2.9', '0.3.0-alpha.1', '0.4.0-alpha.2', '0.5.0-alpha.1', '0.5.0']) {
      assert.equal(semver.satisfies(rejected, range), false, `${name} must reject ${rejected}`)
    }
    // Document node-semver prerelease rule vs DSH includePrerelease admission on 0.4.1-alpha.1.
    assert.equal(semver.satisfies('0.4.1-alpha.1', range), false)
    assert.equal(semver.satisfies('0.4.1-alpha.1', range, { includePrerelease: true }), true)
    assert.equal(semver.satisfies('0.5.0-alpha.1', range, { includePrerelease: true }), false)
  }
})
