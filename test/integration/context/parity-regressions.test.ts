/**
 * Phase 3 & Phase 5 regression suite covering:
 * - Touch precedence (Read/Write/Edit over Glob/Grep)
 * - Targeted microcompaction (auxiliary stream isolation, signal mismatch, multi-block text, error/media skips)
 * - Compaction (3-failure breaker + cooldown/growth half-open probe recovery, manual override, model switch,
 *   multiple/missing/malformed `<summary>` blocks, literal `$&`/`$$` safety, full-context no-shrink guard)
 * - Extraction (log-backed per-turn survival across compaction + skipped turns, restored `session/end-seed` cursor,
 *   canonical containment vs prefix, `<3` word skip, bounded 16 KiB prompt preserving full on-disk `FACTS.md`,
 *   host `SandboxedFileSystem.writeText` parent dir creation and denial without `node:fs` `mkdir`)
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { native, mount, mountSessions, createSession, temporary } from '../../fixtures/native-host.ts'
import type { HostValue } from '../../fixtures/native-host.ts'
import { createFakeModel } from '../../fixtures/fake-model.ts'
import * as context from '../../../src/context/index.ts'
import { apply as applyCompaction } from '../../../src/context/compaction.ts'
import {
  extractTurnMemory,
  tailLinesWithinBytes,
} from '../../../src/context/extraction.ts'
import { ZCodeFileTouches } from '../../../src/tools/touches.ts'
import * as zcodeTools from '../../../src/tools/index.ts'
import { zcodeFileTouches } from '../../../src/tools/index.ts'

const { Context } = await native('cordis')
const {
  LlmRuntime,
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} = await native('dsh-llm')
const { TokenMeter } = await native('dsh-token-meter')
const { SystemPrompt } = await native('dsh-system-prompt')
const { LocalFileSystem } = await native('dsh-fs-local')
const { SandboxedFileSystem } = await native('dsh-fs-sandbox')
const { LocalSandboxProvider } = await native('dsh-sandbox-local')
const { WorkingDirectoryService } = await native('dsh-working-directory')
const { SessionProjectionRegistry } = await native('dsh-session-projection')
const { Session } = await native('dsh-session-store')
const { SessionId, checkSessionLog } = await native('dsh-session')
const { ArraySessionData } = await native('dsh-session-data')
const { compactCheckpointSource, CompactionId } = await native('dsh-compaction')
const sandbox = await native('dsh-sandbox-policy')
const SandboxPolicyService = sandbox.default ?? sandbox.SandboxPolicyService

test('touch precedence: Read/Write/Edit overwrite, while Glob/Grep never downgrade them', () => {
  const touches = new ZCodeFileTouches()
  const agent = { id: 'a1' } as any
  touches.record(agent, { path: '/repo/a.ts', requestedPath: 'a.ts', sourceTool: 'glob' })
  assert.equal(touches.touches(agent).get('/repo/a.ts')?.sourceTool, 'glob')

  // Read upgrades glob -> read
  touches.record(agent, { path: '/repo/a.ts', requestedPath: 'a.ts', sourceTool: 'read' })
  const afterRead = touches.touches(agent).get('/repo/a.ts')
  assert.equal(afterRead?.sourceTool, 'read')

  // Later Glob/Grep must NOT downgrade read
  touches.record(agent, { path: '/repo/a.ts', requestedPath: 'a.ts', sourceTool: 'grep' })
  touches.record(agent, { path: '/repo/a.ts', requestedPath: 'a.ts', sourceTool: 'glob' })
  assert.equal(touches.touches(agent).get('/repo/a.ts')?.sourceTool, 'read')
  assert.equal(touches.touches(agent).get('/repo/a.ts')?.touchedAt, afterRead?.touchedAt)

  // Edit upgrades read -> edit
  touches.record(agent, { path: '/repo/a.ts', requestedPath: 'a.ts', sourceTool: 'edit' })
  assert.equal(touches.touches(agent).get('/repo/a.ts')?.sourceTool, 'edit')
})

test('compaction prompt summary helpers match upstream ZCode compact/prompt.ts verbatim', () => {
  const multi = context.selectCompactSummaryText({
    text: 'fallback',
    textBlocks: [
      { text: '<analysis>a</analysis><summary>first</summary>' },
      { text: '<summary>second $& $$ $\' literal</summary>' },
      { text: 'trailing chatter without tag' },
    ],
  })
  assert.equal(multi, "<summary>second $& $$ $' literal</summary>")
  assert.equal(context.hasCompactSummaryBlock(multi), true)
  const formatted = context.formatCompactSummary(multi)
  assert.equal(formatted, "Summary:\nsecond $& $$ $' literal")
  assert.match(context.buildCompactSummaryMessage(formatted), /This session is being continued/)

  assert.equal(context.hasCompactSummaryBlock('<analysis>just analysis</analysis>'), false)
  assert.equal(context.hasCompactSummaryBlock('Let me read the file first.'), false)
  assert.equal(context.hasCompactSummaryBlock('  <summary>\nunclosed line-start'), true)
  assert.equal(context.formatCompactSummary('  <summary>\nunclosed line-start'), '<summary>\nunclosed line-start')

  // Strip ONLY the first leading <analysis> block; preserve literal <analysis> tags inside <summary>.
  const literalAnalysis = '<analysis>planning</analysis>\n<summary>Preserve the literal tag <analysis>example</analysis>.</summary>'
  assert.equal(context.hasCompactSummaryBlock(literalAnalysis), true)
  assert.equal(context.formatCompactSummary(literalAnalysis), 'Summary:\nPreserve the literal tag <analysis>example</analysis>.')
})

test('compaction 3-failure breaker opens, recovers via cooldown or 16384-token growth, and manual/route-change resets', async (t) => {
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  const workspace = await temporary(t)
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, LlmRuntime)
  await mount(host, TokenMeter)
  await mount(host, SystemPrompt)
  await mount(host, LocalFileSystem, { cwd: workspace })
  await mount(host, WorkingDirectoryService, { defaultDirectory: workspace })
  await mount(host, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })

  let clock = 1_000_000
  const { model, requests } = createFakeModel({ contextWindow: 100 })
  host.llm.registerAdapter(['fake'], model)

  // Mount compaction directly with deterministic clock
  applyCompaction(host, {
    now: () => clock,
    settings: () => ({ enabled: true, threshold: 0.5 }),
  } as any)

  const session = await createSession(host, undefined, { meta: { cwd: workspace } })
  session.append('request/header', { header: { config: { provider: 'fake', model: 'fake' }, cwd: workspace }, reason: 'initial' })
  session.append('working-directory/change', { cwd: workspace })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'bulk '.repeat(500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  const agent = {
    session,
    options: { provider: 'fake', model: 'fake' },
    ctx: { fiber: { assertActive() {} } },
    runMaintenance: async <T>(task: (signal: AbortSignal) => Promise<T>) => task(new AbortController().signal),
  }
  const compaction = host.compaction

  // 3 consecutive malformed-summary failures open the breaker.
  model.summary = 'not a summary block'
  model.queue.push({ text: 'bad 1' }, { text: 'bad 2' }, { text: 'bad 3' })
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal))
  }
  assert.equal(requests.length, 3)

  // 4th automatic call while breaker is open returns null without calling LLM.
  const blocked = await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal)
  assert.equal(blocked, null)
  assert.equal(requests.length, 3, 'breaker suppresses 4th attempt before cooldown/growth')

  // Advance clock by 5 minutes: half-open probe fires and succeeds, resetting breaker.
  clock += context.AUTOCOMPACT_BREAKER_COOLDOWN_MS
  model.queue.push({ text: '<analysis>ok</analysis>\n<summary>Recovered summary.</summary>' })
  const recovered = await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal)
  assert.ok(recovered !== null, 'half-open probe recovers after cooldown')
  assert.equal(requests.length, 4)

  // Trip breaker again with 3 failures, then verify 16,384-token growth triggers half-open probe.
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'more '.repeat(500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  model.queue.push({ text: 'bad a' }, { text: 'bad b' }, { text: 'bad c' })
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal))
  }
  assert.equal(await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal), null)

  // Add >16,384 tokens (~66KB+) so growth probe triggers without advancing clock.
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'grow '.repeat(18_000) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  model.queue.push({ text: '<analysis>grew</analysis>\n<summary>Growth probe summary.</summary>' })
  const growthRecovered = await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal)
  assert.ok(growthRecovered !== null, 'half-open probe triggers after >= 16384 token growth')

  // Manual compactNow bypasses open breaker, and resets breaker ONLY on a successful non-null commit (P1-01).
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'extra '.repeat(500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  model.queue.push({ text: 'bad x' }, { text: 'bad y' }, { text: 'bad z' })
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal))
  }
  // P1-01 (failed manual): must NOT reset open breaker.
  model.queue.push({ text: 'bad manual' })
  await assert.rejects(compaction.compactNow(agent, new AbortController().signal))
  const reqsAfterFailedManual = requests.length
  assert.equal(await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal), null, 'P1-01: failed manual compactNow must keep breaker open')
  assert.equal(requests.length, reqsAfterFailedManual)

  // P1-01 (aborted manual): must NOT reset open breaker.
  const preAborted = new AbortController()
  preAborted.abort(new Error('manual aborted'))
  await assert.rejects(compaction.compactNow(agent, preAborted.signal))
  assert.equal(await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal), null, 'P1-01: aborted manual compactNow must keep breaker open')
  assert.equal(requests.length, reqsAfterFailedManual)

  // P1-01 (no-op manual returning null): must NOT reset open breaker.
  const noopSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  noopSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' }, cwd: workspace }, reason: 'initial' })
  noopSession.append('working-directory/change', { cwd: workspace })
  const noopUser = noopSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'noop '.repeat(500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const noopAgent = {
    session: noopSession,
    options: { provider: 'fake', model: 'fake' },
    ctx: { fiber: { assertActive() {} } },
    runMaintenance: async <T>(task: (signal: AbortSignal) => Promise<T>) => task(new AbortController().signal),
  }
  model.queue.push({ text: 'bad n1' }, { text: 'bad n2' }, { text: 'bad n3' })
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(compaction.compactIfNeeded(noopAgent, 'pressure', new AbortController().signal))
  }
  // Replace surface with only a system/message so compactNow() has no compactable range (returns null).
  noopSession.append('system/message', { message: { id: 'sys-only', role: 'system', content: [{ type: 'text', text: 'sys' }] } }, {
    surfaceOp: { op: 'replace', startSeq: noopUser.seq, endSeq: noopUser.seq },
    sourceEventSeqs: [noopUser.seq],
  })
  assert.equal(await compaction.compactNow(noopAgent, new AbortController().signal), null, 'no-op manual compactNow returns null')
  noopSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'after-noop '.repeat(500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const reqsBeforeNoopCheck = requests.length
  assert.equal(await compaction.compactIfNeeded(noopAgent, 'pressure', new AbortController().signal), null, 'P1-01: no-op manual compactNow must keep breaker open')
  assert.equal(requests.length, reqsBeforeNoopCheck)

  // Successful manual compactNow DOES bypass and reset the open breaker, committing cleanly.
  model.queue.push({ text: '<analysis>manual override</analysis>\n<summary>Manual override summary.</summary>' })
  const seqBeforeManual = session.seq
  const manual = await compaction.compactNow(agent, new AbortController().signal)
  assert.ok(manual !== null, 'manual compactNow bypasses breaker and resets on success')
  assert.match(manual.summary[0]?.text ?? '', /Manual override summary\./)
  assert.doesNotMatch(manual.summary[0]?.text ?? '', /<analysis>/)
  const manualSurfaceText = JSON.stringify(session.deriveMessages())
  assert.ok(manualSurfaceText.includes('Manual override summary.'), 'committed surface contains formatted summary')
  let committedCheckpointText = ''
  for (let s = seqBeforeManual; s < session.seq; s += 1) {
    const ev = session.eventAt(s)
    if (ev?.type === 'context/compaction' || ev?.type === 'compaction/checkpoint' || ev?.type === 'user/message') {
      committedCheckpointText += JSON.stringify(ev.data)
    }
  }
  assert.ok(committedCheckpointText.includes('Manual override summary.'), 'committed session event contains summary')

  // P1-02 / Round 3 P1-01: Active pre-step `modelSelection` (B) overrides historical `requestHeader()` (A)
  // during that pre-step ONLY, and does NOT leak to subsequent requests with newer request/header routes!
  const resolvedRoutes: Array<{ provider: string; model: string }> = []
  const origResolveInfo = host.llm.resolveModelInfo.bind(host.llm)
  host.llm.resolveModelInfo = async (provider: string, modelName: string, sig?: AbortSignal) => {
    resolvedRoutes.push({ provider, model: modelName })
    return origResolveInfo(provider, modelName, sig)
  }
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'prestep-switch '.repeat(500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  model.queue.push({ text: 'bad p1' }, { text: 'bad p2' }, { text: 'bad p3' })
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal))
  }
  assert.equal(await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal), null)
  // Equal window (100) on switched-b so ONLY the route change clears the open breaker!
  model.queue.push({ text: '<analysis>switched</analysis>\n<summary>Summarized via modelSelection B.</summary>' })
  await host.waterfall(
    'agent/pre-step',
    { agent, signal: new AbortController().signal, modelSelection: { provider: 'fake', model: 'switched-b' } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(resolvedRoutes.at(-1)?.model, 'switched-b', 'P1-01: pre-step resolves switched-b metadata')
  assert.equal(requests.at(-1).model, 'switched-b', 'P1-01: pre-step compaction uses active modelSelection B while requestHeader still reports A')
  assert.equal(session.requestHeader()?.config?.model, 'fake', 'historical request/header still reports A')

  // Immediately after pre-step completes, switching request/header to `route-c` with EQUAL window (100)
  // MUST resolve and target `route-c` (proving `switched-b` did NOT leak past its pre-step lifecycle!).
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'after-prestep '.repeat(500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('request/header', { header: { config: { provider: 'fake', model: 'route-c' }, cwd: workspace }, reason: 'model-switch' })
  agent.options = { provider: 'fake', model: 'route-c' }
  model.queue.push({ text: '<analysis>route-c</analysis>\n<summary>Summarized via route-c.</summary>' })
  const afterPreStepRes = await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal)
  assert.ok(afterPreStepRes !== null)
  assert.equal(resolvedRoutes.at(-1)?.model, 'route-c', 'P1-01: post-pre-step compaction must not reuse expired pre-step modelSelection')
  assert.equal(requests.at(-1).model, 'route-c', 'P1-01: post-pre-step compaction targets newer recorded route-c')
  host.llm.resolveModelInfo = origResolveInfo

  // Trip breaker again on route-c (window 100) and verify route/model change resets immediately
  // with EQUAL context window (100) AND across A -> B (below threshold) -> A (P1-07).
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'switch '.repeat(500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  model.queue.push({ text: 'bad m1' }, { text: 'bad m2' }, { text: 'bad m3' })
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal))
  }
  assert.equal(await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal), null)

  // P2-09: Failed half-open probe after cooldown refreshes the cooldown timer.
  clock += context.AUTOCOMPACT_BREAKER_COOLDOWN_MS
  model.queue.push({ text: '<analysis>missing summary block</analysis>' })
  const seqBeforeEmpty = session.seq
  const surfaceBeforeEmpty = session.deriveMessages()
  await assert.rejects(compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal))
  assert.equal(session.seq, seqBeforeEmpty, 'failed summary probe must leave session.seq unchanged')
  assert.deepEqual(session.deriveMessages(), surfaceBeforeEmpty, 'failed summary probe must leave surface unchanged')
  const reqsAfterFailedProbe = requests.length
  assert.equal(await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal), null, 'failed probe refreshes cooldown')
  assert.equal(requests.length, reqsAfterFailedProbe)

  // P1-07: Switch to larger-window model big-b (below threshold -> returns null), then switch back to exact route-c @ 100 before cooldown.
  model.contextWindow = 1_000_000
  session.append('request/header', { header: { config: { provider: 'fake', model: 'big-b' }, cwd: workspace }, reason: 'model-switch' })
  agent.options = { provider: 'fake', model: 'big-b' }
  assert.equal(await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal), null, 'B is below threshold')

  model.contextWindow = 100
  session.append('request/header', { header: { config: { provider: 'fake', model: 'route-c' }, cwd: workspace }, reason: 'model-switch' })
  agent.options = { provider: 'fake', model: 'route-c' }
  model.queue.push({ text: '<analysis>back-to-c</analysis>\n<summary>Reset after A->B->A.</summary>' })
  const backToA = await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal)
  assert.ok(backToA !== null, 'P1-07: A -> B (below threshold) -> A must clear A open breaker')
  assert.equal(requests.at(-1).model, 'route-c')

  // P1-08: Automatic compaction (pressure AND context-overflow) declines when restored-file cost makes
  // host-estimated replacement tokens >= shadowed tokens.
  const hugeRestored = join(workspace, 'restored-cost.ts')
  await writeFile(hugeRestored, 'export const payload = "' + 'z'.repeat(12_000) + '";\n', 'utf8')
  zcodeFileTouches.record(agent as any, {
    path: hugeRestored,
    requestedPath: 'restored-cost.ts',
    sourceTool: 'read',
  })
  const seqBeforeNoShrink = session.seq
  const surfaceBeforeNoShrink = session.deriveMessages()
  model.queue.push(
    { text: '<summary>Short summary but huge restored file.</summary>' },
    { text: '<summary>Short summary on overflow with huge restored file.</summary>' },
  )
  const declinedPressure = await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal)
  assert.equal(declinedPressure, null, 'P1-08: pressure compaction declines when summary + restored files >= shadowed')
  assert.equal(session.seq, seqBeforeNoShrink)
  assert.deepEqual(session.deriveMessages(), surfaceBeforeNoShrink)

  // Clear declined guard via window change, then verify context-overflow ALSO enforces no-shrink.
  model.contextWindow = 120
  const declinedOverflow = await compaction.compactIfNeeded(agent, 'context-overflow', new AbortController().signal)
  assert.equal(declinedOverflow, null, 'P1-08: context-overflow compaction declines when summary + restored files >= shadowed')
  assert.equal(session.seq, seqBeforeNoShrink)
  await unlink(hugeRestored)

  // P2-09: Provider-side aborted finish (without caller signal aborted) does NOT count toward breaker failures.
  const origStream = model.stream.bind(model)
  let abortMode = true
  model.stream = async function* (req: HostValue) {
    if (abortMode) {
      yield { type: 'finish', reason: { kind: 'aborted' } }
      return
    }
    yield* origStream(req)
  }
  model.contextWindow = 100
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'abort-check '.repeat(300) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal))
  }
  abortMode = false
  model.queue.push({ text: '<summary>Succeeded immediately after 4 provider aborts.</summary>' })
  const afterAborts = await compaction.compactIfNeeded(agent, 'pressure', new AbortController().signal)
  assert.ok(afterAborts !== null, 'P2-09: provider-side aborts must not trip the circuit breaker')
})

test('microcompaction preserves changed messages, ignores auxiliary streams, discards mismatched signals, clears multi-block text, skips error/media', async (t) => {
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  const workspace = await temporary(t)
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, LlmRuntime)
  await mount(host, TokenMeter)
  await mount(host, SystemPrompt)
  await mount(host, LocalFileSystem, { cwd: workspace })
  await mount(host, WorkingDirectoryService, { defaultDirectory: workspace })
  await mount(host, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  const { model, requests } = createFakeModel()
  host.llm.registerAdapter(['fake'], model)
  await mount(host, context, {})
  host.provide('zcodeSettings', {
    context: () => ({
      headless: false,
      memoryEnabled: true,
      memoryExtractionEnabled: true,
      compactionEnabled: true,
      microcompactionEnabled: true,
      compactionThreshold: 0.9,
      microcompactionThreshold: 0.5,
      memoryMaxBytes: 32 * 1024,
      workspaceMemoryRoot: '.zcode/memory',
    }),
  })

  const session = await createSession(host, undefined, { meta: { cwd: workspace } })
  session.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  // Append 7 compactable tool results (first has multi-block text), plus 1 error and 1 image result.
  for (let i = 0; i < 7; i += 1) {
    session.append('tool/result', {
      turn: 1,
      step: i + 1,
      message: createToolResultMessage({
        callId: ToolCallId(`c-${i}`),
        content: i === 0
          ? [{ type: 'text', text: `block1 ${'a'.repeat(500)}` }, { type: 'text', text: `block2 ${'b'.repeat(500)}` }]
          : [{ type: 'text', text: `res-${i} ${'x'.repeat(500)}` }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
  }
  session.append('tool/result', {
    turn: 1,
    step: 8,
    message: createToolResultMessage({
      callId: ToolCallId('err-call'),
      content: [{ type: 'text', text: `err ${'e'.repeat(600)}` }],
      isError: true,
    }),
  }, { surfaceOp: 'append' })
  // Append an actual image tool result (P2-13) and verify it is never cleared.
  session.append('tool/result', {
    turn: 1,
    step: 9,
    message: createToolResultMessage({
      callId: ToolCallId('img-call'),
      content: [
        { type: 'text', text: `img-meta ${'m'.repeat(600)}` },
        { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 68, width: 1, height: 1 } },
      ],
      isError: false,
    }),
  }, { surfaceOp: 'append' })

  const agent = { session, options: { provider: 'fake', model: 'fake' } }
  const primarySignal = new AbortController().signal
  const staged = host.microcompaction.compactIfNeeded(agent, {
    estimatedTokens: 900,
    contextWindow: 1000,
    signal: primarySignal,
  })
  assert.equal(staged.applied, true)
  assert.equal(staged.cleared, 2) // 7 compactable - keep 5 = 2 cleared (c-0, c-1)

  const drain = async (opts: HostValue) => {
    for await (const _chunk of host.llm.stream(opts)) { /* drain */ }
  }

  // Auxiliary stream (purpose set) MUST NOT consume or invalidate pending microcompaction.
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    purpose: 'memory-extraction',
    signal: new AbortController().signal,
  })
  const auxText = JSON.stringify(requests.at(-1).messages)
  assert.ok(auxText.includes('block1'), 'auxiliary stream receives untouched messages')

  // Primary stream with SAME signal and an extra freshly-injected reminder preserves the reminder
  // while collapsing c-0's two text blocks into one cleared text block!
  const outgoing = [
    ...session.deriveMessages(),
    createUserMessage({ content: [{ type: 'text', text: 'FRESH_LATE_REMINDER' }], source: { kind: 'user' } }),
  ]
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: outgoing,
    sessionId: session.id,
    maxTokens: 16,
    signal: primarySignal,
  })
  const sent = requests.at(-1).messages as HostValue[]
  assert.ok(JSON.stringify(sent).includes('FRESH_LATE_REMINDER'), 'targeted replacement preserves unrelated newer messages')
  const c0 = sent.find((m: HostValue) => m.toolCallId === 'c-0')
  assert.deepEqual(c0.content, [{ type: 'text', text: context.MICROCOMPACT_CLEARED_TEXT }], 'multi-block text collapses to single cleared block')
  const errMsg = sent.find((m: HostValue) => m.toolCallId === 'err-call')
  assert.ok(errMsg.content[0].text.startsWith('err '), 'error tool result is never cleared')
  const imgMsg = sent.find((m: HostValue) => m.toolCallId === 'img-call')
  assert.ok(imgMsg.content.some((b: HostValue) => b.type === 'image'), 'image tool result is never cleared')
  assert.ok(imgMsg.content[0].text.startsWith('img-meta '), 'text beside image block is never cleared')

  // P1-06: Real agent/request hook with signal A followed by different agent/request with signal B
  // MUST discard A's pending projection instead of rebinding it to B.
  const sigA = new AbortController().signal
  const sigB = new AbortController().signal
  host.microcompaction.compactIfNeeded(agent, { estimatedTokens: 900, contextWindow: 1000, signal: sigA })
  await host.waterfall('agent/request', { agent, turn: 2, step: 1, signal: sigB }, async () => undefined)
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    signal: sigB,
  })
  assert.ok(
    !JSON.stringify(requests.at(-1).messages).includes(context.MICROCOMPACT_CLEARED_TEXT),
    'P1-06: second agent/request with different signal B must discard signal A pending microcompaction, never rebind it',
  )

  // P2-01: Two consecutive primary requests with distinct signals where second staging passes NO explicit signal.
  // Because primary llm/stream clears `activeSignals` for the consumed request, the second staging MUST NOT
  // bind to the first request's signal and MUST apply to the second request's signal.
  const sig1 = new AbortController().signal
  const sig2 = new AbortController().signal
  await host.waterfall('agent/request', { agent, turn: 3, step: 1, signal: sig1 }, async () => undefined)
  host.microcompaction.compactIfNeeded(agent, { estimatedTokens: 900, contextWindow: 1000, signal: sig1 })
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    signal: sig1,
  })
  // Second staging with NO explicit signal between requests:
  host.microcompaction.compactIfNeeded(agent, { estimatedTokens: 900, contextWindow: 1000 })
  await host.waterfall('agent/request', { agent, turn: 3, step: 2, signal: sig2 }, async () => undefined)
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    signal: sig2,
  })
  assert.ok(
    JSON.stringify(requests.at(-1).messages).includes(context.MICROCOMPACT_CLEARED_TEXT),
    'P2-01: second un-signaled staging after consumed primary request must apply to sig2 instead of binding to stale sig1',
  )

  // P2-01: Actual AbortController.abort() cleanup discards pending projection before any stream runs.
  let observedAfterAbort: unknown[] | undefined
  host.on('llm/stream', (options: HostValue, next: (o: HostValue) => AsyncIterable<HostValue>) => {
    observedAfterAbort = options.messages
    return next(options)
  })
  const abortAc = new AbortController()
  host.microcompaction.compactIfNeeded(agent, { estimatedTokens: 900, contextWindow: 1000, signal: abortAc.signal })
  abortAc.abort(new Error('cancelled-before-stream'))
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    signal: abortAc.signal,
  })
  assert.ok(observedAfterAbort !== undefined)
  assert.ok(
    !JSON.stringify(observedAfterAbort).includes(context.MICROCOMPACT_CLEARED_TEXT),
    'P2-01: AbortController.abort() cleans up staged microcompaction immediately',
  )

  // Round 4 P2-10: Pre-aborted signal MUST report `{ applied: false, cleared: 0, tokensSaved: 0 }`,
  // leave zero pending projection, and allow the following un-aborted request to stage normally!
  const preAborted = new AbortController()
  preAborted.abort(new Error('already-aborted'))
  const preAbortedRes = host.microcompaction.compactIfNeeded(agent, {
    estimatedTokens: 900,
    contextWindow: 1000,
    signal: preAborted.signal,
  })
  assert.deepEqual(
    preAbortedRes,
    { applied: false, cleared: 0, tokensSaved: 0 },
    'Round 4 P2-10: pre-aborted microcompaction must report zero savings and not stage',
  )
  const freshSig = new AbortController().signal
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    signal: freshSig,
  })
  assert.ok(
    !JSON.stringify(requests.at(-1).messages).includes(context.MICROCOMPACT_CLEARED_TEXT),
    'Round 4 P2-10: pre-aborted call left no pending replacement',
  )
  const afterPreAbortRes = host.microcompaction.compactIfNeeded(agent, {
    estimatedTokens: 900,
    contextWindow: 1000,
    signal: freshSig,
  })
  assert.equal(afterPreAbortRes.applied, true, 'Round 4 P2-10: subsequent un-aborted call stages cleanly')
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    signal: freshSig,
  })
  assert.ok(JSON.stringify(requests.at(-1).messages).includes(context.MICROCOMPACT_CLEARED_TEXT))

  // Round 5 P2-08 / Round 6 P2-03: Captured `agent/request` signal that is pre-aborted OR aborts
  // before an UNSIGNALED `compactIfNeeded()` call MUST report zero savings AND leave zero pending
  // projection — verified by dispatching a fresh primary stream WITHOUT restaging first!
  const reqPreAborted = new AbortController()
  reqPreAborted.abort(new Error('pre-aborted-req'))
  await host.waterfall('agent/request', { agent, turn: 4, step: 1, signal: reqPreAborted.signal }, async () => undefined)
  const unsignaledPreAborted = host.microcompaction.compactIfNeeded(agent, { estimatedTokens: 900, contextWindow: 1000 })
  assert.deepEqual(unsignaledPreAborted, { applied: false, cleared: 0, tokensSaved: 0 }, 'Round 5 P2-08: pre-aborted captured agent/request signal rejects unsignaled staging')
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    signal: new AbortController().signal,
  })
  const afterPreAbortedStream = JSON.stringify(requests.at(-1).messages)
  assert.ok(!afterPreAbortedStream.includes(context.MICROCOMPACT_CLEARED_TEXT), 'Round 6 P2-03: pre-aborted unsignaled attempt left zero pending projection')
  assert.ok(afterPreAbortedStream.includes('block1') && afterPreAbortedStream.includes('block2'), 'Round 6 P2-03: both original text blocks remain verbatim')

  const reqAbortMid = new AbortController()
  await host.waterfall('agent/request', { agent, turn: 4, step: 2, signal: reqAbortMid.signal }, async () => undefined)
  reqAbortMid.abort(new Error('aborted-before-staging'))
  const unsignaledMidAborted = host.microcompaction.compactIfNeeded(agent, { estimatedTokens: 900, contextWindow: 1000 })
  assert.deepEqual(unsignaledMidAborted, { applied: false, cleared: 0, tokensSaved: 0 }, 'Round 5 P2-08: captured agent/request signal aborted before staging rejects unsignaled staging')
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    signal: new AbortController().signal,
  })
  const afterMidAbortedStream = JSON.stringify(requests.at(-1).messages)
  assert.ok(!afterMidAbortedStream.includes(context.MICROCOMPACT_CLEARED_TEXT), 'Round 6 P2-03: mid-aborted unsignaled attempt left zero pending projection')
  assert.ok(afterMidAbortedStream.includes('block1') && afterMidAbortedStream.includes('block2'), 'Round 6 P2-03: both original text blocks remain verbatim after mid-abort')

  // Independent next request replaces the aborted signal cleanly and stages normally.
  const nextCleanSig = new AbortController().signal
  await host.waterfall('agent/request', { agent, turn: 4, step: 3, signal: nextCleanSig }, async () => undefined)
  const unsignaledClean = host.microcompaction.compactIfNeeded(agent, { estimatedTokens: 900, contextWindow: 1000 })
  assert.equal(unsignaledClean.applied, true)
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: session.deriveMessages(),
    sessionId: session.id,
    maxTokens: 16,
    signal: nextCleanSig,
  })
  assert.ok(JSON.stringify(requests.at(-1).messages).includes(context.MICROCOMPACT_CLEARED_TEXT))

  // P2-02 / Round 3 P2-01: Parallel tool results from one assistant message stay in the same group
  // even with an intervening reminder. Use 2,000-char results (~500 tokens each > 256-token savings gate!)
  // so a broken adjacency-based grouper would clear par-a at 5 genuine groups and deterministically FAIL.
  const parSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  parSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  parSession.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      source: { provider: 'fake', model: 'fake' },
      content: [
        { type: 'tool-call', id: ToolCallId('par-a'), name: 'Read', arguments: '{}' },
        { type: 'tool-call', id: ToolCallId('par-b'), name: 'Read', arguments: '{}' },
      ],
    }),
  }, { surfaceOp: 'append' })
  parSession.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId: ToolCallId('par-a'), content: [{ type: 'text', text: `par-a ${'p'.repeat(2_000)}` }], isError: false }),
  }, { surfaceOp: 'append' })
  parSession.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '<system-reminder>intervening reminder between parallel results</system-reminder>' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  parSession.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId: ToolCallId('par-b'), content: [{ type: 'text', text: `par-b ${'q'.repeat(2_000)}` }], isError: false }),
  }, { surfaceOp: 'append' })
  // Add 4 more single-tool groups (total = 5 genuine groups -> keep-recent-5 must clear 0!).
  for (let g = 0; g < 4; g += 1) {
    const cid = ToolCallId(`seq-${g}`)
    parSession.append('assistant/message', {
      turn: 1,
      step: g + 2,
      stream: [],
      message: createAssistantMessage({
        source: { provider: 'fake', model: 'fake' },
        content: [{ type: 'tool-call', id: cid, name: 'Read', arguments: '{}' }],
      }),
    }, { surfaceOp: 'append' })
    parSession.append('tool/result', {
      turn: 1,
      step: g + 2,
      message: createToolResultMessage({ callId: cid, content: [{ type: 'text', text: `seq-${g} ${'r'.repeat(2_000)}` }], isError: false }),
    }, { surfaceOp: 'append' })
  }
  const parAgent = { session: parSession, options: { provider: 'fake', model: 'fake' } }
  const parRes5 = host.microcompaction.compactIfNeeded(
    parAgent,
    { estimatedTokens: 900, contextWindow: 1000, signal: new AbortController().signal },
  )
  assert.equal(parRes5.applied, false, 'P2-01: 5 genuine groups (with >256-token parallel results) must clear 0')
  assert.equal(parRes5.cleared, 0)

  // Now add a 6th genuine group -> BOTH par-a and par-b from the oldest parallel group must clear together,
  // while the intervening reminder stays verbatim in the outgoing primary request!
  const cid6 = ToolCallId('seq-6th')
  parSession.append('assistant/message', {
    turn: 1,
    step: 6,
    stream: [],
    message: createAssistantMessage({
      source: { provider: 'fake', model: 'fake' },
      content: [{ type: 'tool-call', id: cid6, name: 'Read', arguments: '{}' }],
    }),
  }, { surfaceOp: 'append' })
  parSession.append('tool/result', {
    turn: 1,
    step: 6,
    message: createToolResultMessage({ callId: cid6, content: [{ type: 'text', text: `seq-6th ${'s'.repeat(2_000)}` }], isError: false }),
  }, { surfaceOp: 'append' })
  const parSig6 = new AbortController().signal
  const parRes6 = host.microcompaction.compactIfNeeded(
    parAgent,
    { estimatedTokens: 900, contextWindow: 1000, signal: parSig6 },
  )
  assert.equal(parRes6.applied, true, 'P2-01: 6 genuine groups clears the oldest parallel group')
  assert.equal(parRes6.cleared, 2, 'P2-01: both par-a and par-b clear together as one group')
  await drain({
    provider: 'fake',
    model: 'fake',
    messages: parSession.deriveMessages(),
    sessionId: parSession.id,
    maxTokens: 16,
    signal: parSig6,
  })
  const sentPar6 = requests.at(-1).messages as HostValue[]
  assert.deepEqual(sentPar6.find((m: HostValue) => m.toolCallId === 'par-a')?.content, [{ type: 'text', text: context.MICROCOMPACT_CLEARED_TEXT }])
  assert.deepEqual(sentPar6.find((m: HostValue) => m.toolCallId === 'par-b')?.content, [{ type: 'text', text: context.MICROCOMPACT_CLEARED_TEXT }])
  assert.ok(JSON.stringify(sentPar6).includes('intervening reminder between parallel results'), 'intervening reminder survives intact')
})

test('P2-03: no-shrink guard isolates real Read restored-file cost on both pressure and context-overflow', async (t) => {
  const { ToolsService } = await native('dsh-tools')
  const executor = await native('dsh-tool-registry-native')
  const { LocalSubprocessRuntime } = await native('dsh-subprocess-local')
  const { localShellExecutor } = await import('../../fixtures/native-host.ts')
  const LocalShellExecutor = await localShellExecutor()

  const workspace = await temporary(t)
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, LlmRuntime)
  await mount(host, TokenMeter)
  await mount(host, SystemPrompt, { includeHarnessIdentity: false })
  await mount(host, LocalFileSystem, { cwd: workspace })
  await mount(host, WorkingDirectoryService, { defaultDirectory: workspace })
  await mount(host, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  await mount(host, LocalSandboxProvider)
  await mount(host, LocalSubprocessRuntime)
  await mount(host, LocalShellExecutor, { cwd: workspace, graceMs: 100 })
  await mount(host, ToolsService)
  await mount(host, executor)
  await mount(host, zcodeTools)

  const { model, requests } = createFakeModel({ contextWindow: 100 })
  host.llm.registerAdapter(['fake'], model)
  applyCompaction(host, { settings: () => ({ enabled: true, threshold: 0.5 }) } as any)

  // Write an authorized file (~10 KiB -> ~2,500 tokens) strictly exceeding the ~600-token original surface,
  // while the summary alone (~60 tokens) is strictly smaller than the original surface!
  const restoreFile = join(workspace, 'authorized-restore.ts')
  await writeFile(restoreFile, `export const data = "${'z'.repeat(10_000)}";\n`, 'utf8')

  const makeControlledAgent = async () => {
    const s = await createSession(host, undefined, { meta: { cwd: workspace } })
    s.append('request/header', { header: { config: { provider: 'fake', model: 'fake' }, cwd: workspace }, reason: 'initial' })
    s.append('working-directory/change', { cwd: workspace })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'word '.repeat(500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    return {
      id: s.id,
      session: s,
      options: { provider: 'fake', model: 'fake' },
      ctx: { fiber: { assertActive() {} } },
    }
  }

  // 1) WITHOUT touched file: summary (~60 tok) < original (~625 tok) -> compaction SUCCEEDS.
  const agentWithout = await makeControlledAgent()
  model.queue.push({ text: '<summary>Tiny summary.</summary>' })
  const reqsBefore1 = requests.length
  const okWithout = await host.compaction.compactIfNeeded(agentWithout, 'pressure', new AbortController().signal)
  assert.equal(requests.length, reqsBefore1 + 1, 'maintenance request issued without file')
  assert.ok(okWithout !== null, 'P2-03: compaction succeeds when summary alone shrinks original surface')

  // 2) WITH real authorized Read of restoreFile: summary + restored (~2,560 tok) >= original (~625 tok) -> DECLINED on BOTH pressure & overflow!
  const agentWith = await makeControlledAgent()
  const readTool = host.tools.get('Read', agentWith)
  assert.ok(readTool, 'real Read tool is mounted')
  await readTool.execute({ file_path: restoreFile }, {
    callId: 'p2-03-read',
    name: 'Read',
    arguments: { file_path: restoreFile },
    signal: new AbortController().signal,
    agent: agentWith,
  })
  const seqBefore = agentWith.session.seq
  const surfaceBefore = agentWith.session.deriveMessages()

  model.queue.push({ text: '<summary>Tiny summary.</summary>' })
  const reqsBefore2 = requests.length
  const declinedPressure = await host.compaction.compactIfNeeded(agentWith, 'pressure', new AbortController().signal)
  assert.equal(requests.length, reqsBefore2 + 1, 'maintenance request issued on pressure with restored file')
  assert.equal(declinedPressure, null, 'P2-03: pressure compaction declines because real Read restored file breaks shrink guard')
  assert.equal(agentWith.session.seq, seqBefore)
  assert.deepEqual(agentWith.session.deriveMessages(), surfaceBefore)

  // Change contextWindow to clear declinedTokens cache and prove context-overflow also issues request and declines.
  model.contextWindow = 120
  model.queue.push({ text: '<summary>Tiny summary.</summary>' })
  const reqsBefore3 = requests.length
  const declinedOverflow = await host.compaction.compactIfNeeded(agentWith, 'context-overflow', new AbortController().signal)
  assert.equal(requests.length, reqsBefore3 + 1, 'maintenance request issued on context-overflow with restored file')
  assert.equal(declinedOverflow, null, 'P2-03: context-overflow compaction declines because real Read restored file breaks shrink guard')
  assert.equal(agentWith.session.seq, seqBefore)

  // Round 3 P2-03 / Round 4 P2-03: Comparable no-shrink fallback when tokenMeter is absent OR partially populated!
  const noMeterHost = new Context() as HostValue
  t.after(() => noMeterHost.fiber.dispose())
  await mountSessions(noMeterHost)
  await mount(noMeterHost, SessionProjectionRegistry)
  await mount(noMeterHost, LlmRuntime)
  await mount(noMeterHost, SystemPrompt, { includeHarnessIdentity: false })
  await mount(noMeterHost, LocalFileSystem, { cwd: workspace })
  await mount(noMeterHost, WorkingDirectoryService, { defaultDirectory: workspace })
  await mount(noMeterHost, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  const { model: noMeterModel, requests: noMeterReqs } = createFakeModel({ contextWindow: 100 })
  noMeterHost.llm.registerAdapter(['fake'], noMeterModel)
  applyCompaction(noMeterHost, { settings: () => ({ enabled: true, threshold: 0.5 }) } as any)
  const nmSession = await createSession(noMeterHost, undefined, { meta: { cwd: workspace } })
  nmSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' }, cwd: workspace }, reason: 'initial' })
  // Near-boundary case (Round 5 P2-03): derive original length from the FULLY WRAPPED replacement
  // (`buildCompactSummaryMessage(formatCompactSummary(response))`) minus 8 bytes so:
  //   - normalized original cost < wrapped replacement cost (must DECLINE)
  //   - serialized JSON.stringify(originalMsg) cost > wrapped replacement cost (old buggy code would have ACCEPTED!)
  const boundaryResponse = '<summary>corrected summary</summary>'
  const wrappedReplacement = context.buildCompactSummaryMessage(context.formatCompactSummary(boundaryResponse))
  const boundaryOriginalText = 'a'.repeat(Buffer.byteLength(wrappedReplacement, 'utf8') - 8)
  const boundaryOriginalMsg = createUserMessage({ content: [{ type: 'text', text: boundaryOriginalText }], source: { kind: 'user' } })
  const est = (text: string) => Math.ceil(Buffer.byteLength(text, 'utf8') / 4) + 4
  assert.ok(est(boundaryOriginalText) < est(wrappedReplacement), 'normalized original cost < replacement cost')
  assert.ok(est(JSON.stringify(boundaryOriginalMsg)) > est(wrappedReplacement), 'serialized JSON envelope cost > replacement cost (proves regression catches old bug)')
  nmSession.append('user/message', boundaryOriginalMsg, { surfaceOp: 'append' })
  const nmAgent = { id: nmSession.id, session: nmSession, options: { provider: 'fake', model: 'fake' }, ctx: { fiber: { assertActive() {} } } }
  const nmSeqBefore = nmSession.seq
  const nmSurfaceBefore = nmSession.deriveMessages()
  noMeterModel.queue.push({ text: boundaryResponse })
  const nmDeclined = await noMeterHost.compaction.compactIfNeeded(nmAgent, 'context-overflow', new AbortController().signal)
  assert.equal(noMeterReqs.length, 1)
  assert.equal(nmDeclined, null, 'Round 5 P2-03: near-boundary wrapped expansion (+8B) must be declined under uniform projection without JSON-envelope skew')
  assert.equal(nmSession.seq, nmSeqBefore)
  assert.deepEqual(nmSession.deriveMessages(), nmSurfaceBefore, 'Round 6 P3-01: declined fallback compaction leaves surface untouched')

  // Genuine shrink control when tokenMeter is absent: long original (2000B) -> concise summary (20B) SUCCEEDS!
  nmSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'x'.repeat(2_000) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  noMeterModel.queue.push({ text: '<summary>concise summary</summary>' })
  const nmShrunk = await noMeterHost.compaction.compactIfNeeded(nmAgent, 'context-overflow', new AbortController().signal)
  assert.ok(nmShrunk !== null, 'Round 4 P2-03: genuine shrink succeeds under uniform fallback pricing')

  // Partially populated tokenMeter (first selected node priced=5, second node unpriced/missing=0):
  // fallback computes comparable pricing across ALL selected nodes so a genuine shrink is NOT falsely declined!
  const partialSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  partialSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' }, cwd: workspace }, reason: 'initial' })
  const pNode1 = partialSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'first '.repeat(200) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  partialSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'second '.repeat(400) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const partialAgent = { id: partialSession.id, session: partialSession, options: { provider: 'fake', model: 'fake' }, ctx: { fiber: { assertActive() {} } } }
  const origMeasure = host.tokenMeter.measure.bind(host.tokenMeter)
  host.tokenMeter.measure = (s: HostValue) => {
    if (s === partialSession) {
      return { totalTokens: 500, nodes: [{ seq: pNode1.seq, heuristicTokens: 5 }] }
    }
    return origMeasure(s)
  }
  try {
    model.queue.push({ text: '<summary>short valid summary</summary>' })
    const partialRes = await host.compaction.compactIfNeeded(partialAgent, 'pressure', new AbortController().signal)
    assert.ok(partialRes !== null, 'Round 4 P2-03: partially populated tokenMeter falls back to uniform pricing so genuine shrink succeeds')
  } finally {
    host.tokenMeter.measure = origMeasure
  }
})

test('extraction survives compaction + later skipped turn, initializes restored cursor, checks canonical containment, bounds prompt, and never uses raw mkdir', async (t) => {
  const workspace = await temporary(t)
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, SystemPrompt)
  await mount(host, LlmRuntime)
  await mount(host, TokenMeter)
  await mount(host, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  await mount(host, LocalSandboxProvider)
  await mount(host, SandboxedFileSystem, { cwd: workspace })
  await mount(host, WorkingDirectoryService, { defaultDirectory: workspace })

  const { model, requests } = createFakeModel({
    script: [
      { text: '- Turn A fact survived compaction.' },
      { text: '- Fact from turn after prefix sibling.' },
      { text: '- Fact with large existing facts.' },
    ],
  })
  host.llm.registerAdapter(['fake'], model)
  await mount(host, context, {})

  const fire = (event: string, payload: unknown) =>
    typeof host.parallel === 'function' ? host.parallel(event, payload) : host.emit(event, payload)

  // 1) Turn A fails extraction -> compaction runs -> Turn B is skipped (<3 words) -> Turn A STILL gets extracted!
  const session = await createSession(host, undefined, { meta: { cwd: workspace } })
  session.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(session, 'workspace-write')
  const agent = { session, options: { provider: 'fake', model: 'fake' } }
  const sig = new AbortController().signal
  await fire('agent/created', { agent, signal: sig })

  session.append('turn/start', { turn: 1 })
  const u1 = session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'always run pnpm typecheck before commit' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1 })

  // Force extraction failure on Turn 1 so cursor does NOT advance.
  model.fail = true
  await fire('agent/turn-stopping', { agent, turn: 1, signal: sig })
  model.fail = false

  // Compact the surface so u1 is no longer in deriveMessages(), only in append-only log!
  session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: 'Compacted summary' }], source: compactCheckpointSource(CompactionId('c-ext')) }),
    { surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u1.seq }, sourceEventSeqs: [u1.seq] },
  )

  // Turn 2 has < 3 words (skipped), yet unprocessed Turn 1 in append-only log MUST still be extracted!
  session.append('turn/start', { turn: 2 })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'ok thanks' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 2 })
  await fire('agent/turn-stopping', { agent, turn: 2, signal: sig })

  const facts1 = await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8')
  assert.match(facts1, /Turn A fact survived compaction/, 'Turn 1 survived compaction and later skipped Turn 2')
  // P2-13: Verify the actual extraction prompt contained Turn 1 text and excluded skipped Turn 2 text!
  const turn1Prompt = JSON.stringify(requests.at(-1).messages)
  assert.ok(turn1Prompt.includes('always run pnpm typecheck before commit'), 'extraction prompt must contain recovered Turn 1')
  assert.ok(!turn1Prompt.includes('ok thanks'), 'extraction prompt must exclude skipped Turn 2')

  // 2) Direct memory write skip uses canonical containment: `.zcode/memory-other/x.md` does NOT skip,
  // while `.zcode/memory/note.md` DOES skip!
  session.append('turn/start', { turn: 3 })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'write a note in sibling folder' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 3,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      source: { provider: 'fake', model: 'fake' },
      content: [{ type: 'tool-call', id: ToolCallId('w-sib'), name: 'Write', arguments: JSON.stringify({ file_path: join(workspace, '.zcode/memory-other/x.md'), content: 'x' }) }],
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/result', {
    turn: 3,
    step: 1,
    message: createToolResultMessage({ callId: ToolCallId('w-sib'), content: [{ type: 'text', text: 'ok' }], isError: false }),
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 3 })
  await fire('agent/turn-stopping', { agent, turn: 3, signal: sig })
  assert.match(await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8'), /prefix sibling/)

  const reqCountBeforeSkip = requests.length
  session.append('turn/start', { turn: 4 })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'save this directly into project memory' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 4,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      source: { provider: 'fake', model: 'fake' },
      content: [{ type: 'tool-call', id: ToolCallId('w-mem'), name: 'Write', arguments: JSON.stringify({ file_path: join(workspace, '.zcode/memory/note.md'), content: 'n' }) }],
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/result', {
    turn: 4,
    step: 1,
    message: createToolResultMessage({ callId: ToolCallId('w-mem'), content: [{ type: 'text', text: 'ok' }], isError: false }),
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 4 })
  await fire('agent/turn-stopping', { agent, turn: 4, signal: sig })
  assert.equal(requests.length, reqCountBeforeSkip, 'direct write inside .zcode/memory skips extraction')

  // 3) Bounded 16 KiB prompt preserves complete on-disk FACTS.md (> 20 KiB).
  const oldLines = Array.from({ length: 400 }, (_, i) => `- Historical fact number ${String(i).padStart(4, '0')} ${'p'.repeat(40)}`).join('\n') + '\n'
  await writeFile(join(workspace, '.zcode/memory/FACTS.md'), oldLines, 'utf8')
  session.append('turn/start', { turn: 5 })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'please record our latest deployment convention' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 5 })
  await fire('agent/turn-stopping', { agent, turn: 5, signal: sig })
  // Round 5 P2-07: Extract the exact existing-facts deduplication section and assert EXACT equality
  // with the 230 newest contiguous 71-byte lines (`0170`..`0399` = 16,330B <= 16,384B < 231*71 = 16,401B),
  // AND assert complete on-disk preservation via `mergedOnDisk.startsWith(oldLines)`!
  const sentUserText = (requests.at(-1).messages as HostValue[])
    .filter((m) => m.role === 'user')
    .flatMap((m) => (m.content ?? []).map((b: HostValue) => b.text ?? ''))
    .join('\n')
  const factsMarkerStart = sentUserText.indexOf('- Historical fact number ')
  assert.ok(factsMarkerStart >= 0, 'Round 5 P2-07: existing facts section must be present in extraction prompt')
  const factsMarkerEnd = sentUserText.indexOf('\n\n', factsMarkerStart)
  const factsSection = sentUserText.slice(factsMarkerStart, factsMarkerEnd > 0 ? factsMarkerEnd : undefined)
  const expectedTailFacts = `${Array.from({ length: 230 }, (_, i) => `- Historical fact number ${String(170 + i).padStart(4, '0')} ${'p'.repeat(40)}`).join('\n')}\n`
  assert.equal(factsSection, expectedTailFacts, 'Round 5 P2-07: prompt existingFacts must match exact 230 newest contiguous lines (0170..0399)')
  assert.equal(Buffer.byteLength(factsSection, 'utf8'), 16_330)
  // Direct unit proof of `tailLinesWithinBytes` with 2-of-3 multibyte lines fitting cleanly.
  const multiTailInput = '- 旧行一\n- 中文事实二🚀\n- 中文事实三🚀\n'
  const line2Bytes = Buffer.byteLength('- 中文事实二🚀\n', 'utf8')
  const line3Bytes = Buffer.byteLength('- 中文事实三🚀\n', 'utf8')
  assert.equal(tailLinesWithinBytes(multiTailInput, line2Bytes + line3Bytes), '- 中文事实二🚀\n- 中文事实三🚀\n', 'Round 5 P2-07: retains 2 of 3 multibyte lines')
  assert.equal(tailLinesWithinBytes(multiTailInput, line3Bytes), '- 中文事实三🚀\n')
  assert.equal(tailLinesWithinBytes(multiTailInput, line3Bytes - 1), '', 'never splits a multibyte line')
  const mergedOnDisk = await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8')
  assert.ok(mergedOnDisk.startsWith(oldLines), 'Round 5 P2-07: complete original on-disk FACTS.md must be preserved byte-for-byte')
  assert.equal((mergedOnDisk.match(/Fact with large existing facts\./gu) ?? []).length, 1, 'new fact is appended exactly once')

  // Round 7 P2-05 & Round 8 P3-02: Existing FACTS.md with CRLF line endings, trailing whitespace,
  // and trailing blank lines MUST be preserved byte-for-byte BOTH in `mergeMemoryFacts()` AND
  // end-to-end through the host filesystem read/write pipeline!
  const nonCanonicalFacts = '- Existing CRLF fact one.  \r\n- Existing CRLF fact two.\t \r\n\r\n'
  const mergedNonCanonical = context.mergeMemoryFacts(nonCanonicalFacts, '- Brand new appended fact.')
  assert.ok(mergedNonCanonical.startsWith(nonCanonicalFacts), 'Round 7 P2-05: CRLF + trailing spaces + trailing blank lines preserved byte-for-byte')
  assert.equal(mergedNonCanonical, `${nonCanonicalFacts}- Brand new appended fact.\r\n`)
  // Duplicate fact against CRLF/whitespace file returns original bytes untouched!
  assert.equal(context.mergeMemoryFacts(nonCanonicalFacts, '- Existing CRLF fact one.'), nonCanonicalFacts)
  await writeFile(join(workspace, '.zcode/memory/FACTS.md'), nonCanonicalFacts, 'utf8')
  session.append('turn/start', { turn: 6 })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'please preserve existing CRLF formatting in project facts' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 6 })
  model.queue.length = 0
  model.queue.push({ text: '- End-to-end CRLF fact.' })
  await fire('agent/turn-stopping', { agent, turn: 6, signal: sig })
  const rereadNonCanonical = await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8')
  assert.equal(
    rereadNonCanonical,
    `${nonCanonicalFacts}- End-to-end CRLF fact.\r\n`,
    'Round 8 P3-02: end-to-end filesystem read/write preserves CRLF, trailing whitespace, and trailing blank lines byte-for-byte',
  )

  // 4) Cold restoration via Session.fromData(..., { mode: 'restore' }) starts cursor after session/end-seed,
  //    suppressing historical turns while still extracting a newly completed post-restore turn!
  const snap = session.snapshotEvents()
  const restoredData = new ArraySessionData(
    checkSessionLog(SessionId('restored-ext'), undefined, JSON.parse(JSON.stringify(snap)), undefined, 'snapshot'),
    host.sessionData,
  )
  const restoredSession = Session.fromData(restoredData, { mode: 'restore' })
  const restoredAgent = { session: restoredSession, options: { provider: 'fake', model: 'fake' } }
  const reqBeforeRestore = requests.length
  await fire('agent/created', { agent: restoredAgent, signal: sig })
  await fire('agent/turn-stopping', { agent: restoredAgent, turn: 1, signal: sig })
  assert.equal(requests.length, reqBeforeRestore, 'restored session must not retroactively re-extract historical turns')
  restoredSession.append('turn/start', { turn: 99 })
  restoredSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'POST_RESTORE_NEW_TURN durable preference note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  restoredSession.append('turn/end', { turn: 99 })
  model.queue.push({ text: '- Post-restore turn fact.' })
  await fire('agent/turn-stopping', { agent: restoredAgent, turn: 99, signal: sig })
  assert.equal(requests.length, reqBeforeRestore + 1, 'restored session extracts newly completed post-restore turn')
  assert.ok(JSON.stringify(requests.at(-1).messages).includes('POST_RESTORE_NEW_TURN'))

  // 5) P2-13: Sandboxed denial actually invokes extraction under read-only policy against an uncreated memory dir
  //    and proves no unauthorized parent directory is created.
  const roWorkspace = await temporary(t)
  const roSession = await createSession(host, undefined, { meta: { cwd: roWorkspace } })
  roSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(roSession, 'read-only')
  const origResolvePolicy = host.sandboxPolicy.resolve.bind(host.sandboxPolicy)
  host.sandboxPolicy.resolve = (req: HostValue) =>
    req.session === roSession
      ? { mode: 'read-only', workspaceRoot: roWorkspace }
      : origResolvePolicy(req)
  const roAgent = { session: roSession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: roAgent, signal: sig })
  roSession.append('turn/start', { turn: 1 })
  roSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'remember to use strict eslint rules everywhere' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  roSession.append('turn/end', { turn: 1 })
  const reqBeforeReadOnly = requests.length
  model.queue.length = 0
  model.queue.push({ text: '- Should never be written under read-only policy.' })
  await fire('agent/turn-stopping', { agent: roAgent, turn: 1, signal: sig })
  assert.equal(requests.length, reqBeforeReadOnly, 'Round 8 P3-05: read-only extraction must issue zero model requests')
  assert.equal(existsSync(join(roWorkspace, '.zcode')), false, 'read-only extraction denial must never create .zcode/memory parent directories')
  model.queue.length = 0
  host.sandboxPolicy.resolve = origResolvePolicy

  // 6) P1-03: Failed agent turn (agent/error) stays excluded on a later successful turn.
  const failTurnSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  failTurnSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(failTurnSession, 'workspace-write')
  const failAgent = { session: failTurnSession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: failAgent, signal: sig })
  failTurnSession.append('turn/start', { turn: 1 })
  failTurnSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'SECRET_FAILED_TURN_A must never enter memory' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  failTurnSession.append('turn/end', { turn: 1 })
  await fire('agent/error', { agent: failAgent, turn: 1 })
  await fire('agent/turn-stopping', { agent: failAgent, turn: 1, signal: sig })

  failTurnSession.append('turn/start', { turn: 2 })
  failTurnSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'VALID_SUCCEEDED_TURN_B should be extracted cleanly' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  failTurnSession.append('turn/end', { turn: 2 })
  model.queue.length = 0
  model.queue.push({ text: '- Fact from valid Turn B only.' })
  await fire('agent/turn-stopping', { agent: failAgent, turn: 2, signal: sig })
  const afterFailPrompt = JSON.stringify(requests.at(-1).messages)
  assert.ok(!afterFailPrompt.includes('SECRET_FAILED_TURN_A'), 'P1-03: failed Turn A must remain excluded on later successful Turn B')
  assert.ok(afterFailPrompt.includes('VALID_SUCCEEDED_TURN_B'), 'Turn B reaches extraction model')
  assert.match(await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8'), /Fact from valid Turn B only\./u)

  // 7) P1-04: >12 eligible messages across multiple turns are partitioned into turn-aligned batches
  //    so the oldest eligible turn ALWAYS reaches the extraction model.
  const batchSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  batchSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(batchSession, 'workspace-write')
  const batchAgent = { session: batchSession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: batchAgent, signal: sig })
  for (let turnNo = 1; turnNo <= 5; turnNo += 1) {
    batchSession.append('turn/start', { turn: turnNo })
    for (let msgIdx = 0; msgIdx < 4; msgIdx += 1) {
      batchSession.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: `BATCH_TURN_${turnNo}_MSG_${msgIdx} durable preference note` }],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )
    }
    batchSession.append('turn/end', { turn: turnNo })
  }
  const reqStartBatch = requests.length
  model.queue.length = 0
  model.queue.push({ text: '- Batch 1 fact.' }, { text: '- Batch 2 fact.' })
  await fire('agent/turn-stopping', { agent: batchAgent, turn: 5, signal: sig })
  const batchPrompts = requests.slice(reqStartBatch).map(r => JSON.stringify(r.messages))
  assert.ok(batchPrompts.length >= 2, `P1-04: expected >=2 batches for 20 messages, got ${batchPrompts.length}`)
  assert.ok(batchPrompts.some(p => p.includes('BATCH_TURN_1_MSG_0')), 'P1-04: oldest Turn 1 must reach the extraction model')
  assert.ok(batchPrompts.some(p => p.includes('BATCH_TURN_5_MSG_3')), 'P1-04: newest Turn 5 must reach the extraction model')

  // 8) P1-05: Relative Write target resolves against execution-time cwd recorded in working-directory/change!
  const relSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  relSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(relSession, 'workspace-write')
  const relAgent = { session: relSession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: relAgent, signal: sig })
  await mkdir(join(workspace, 'subdir'), { recursive: true })
  relSession.append('working-directory/change', { cwd: join(workspace, 'subdir') })
  const reqBeforeRelSkip = requests.length
  relSession.append('turn/start', { turn: 1 })
  relSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'update project memory using relative path from subdir' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  relSession.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      source: { provider: 'fake', model: 'fake' },
      content: [{ type: 'tool-call', id: ToolCallId('rel-mem'), name: 'Write', arguments: JSON.stringify({ file_path: '../.zcode/memory/rel-note.md', content: 'hi' }) }],
    }),
  }, { surfaceOp: 'append' })
  relSession.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId: ToolCallId('rel-mem'), content: [{ type: 'text', text: 'ok' }], isError: false }),
  }, { surfaceOp: 'append' })
  relSession.append('turn/end', { turn: 1 })
  await fire('agent/turn-stopping', { agent: relAgent, turn: 1, signal: sig })
  assert.equal(requests.length, reqBeforeRelSkip, 'P1-05: relative Write to ../.zcode/memory/rel-note.md from subdir must skip extraction')

  // 9) Round 2 P1-03 / Round 3 P1-02: Single oversized turn with an initial synthetic `<system-reminder>`,
  //    a genuine opening user request, assistant tool-call blocks, and 20 messages partitions into bounded
  //    batches AFTER text projection (stripping reminders & tool calls) while retaining the genuine opening user request!
  const oversizedSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  oversizedSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(oversizedSession, 'workspace-write')
  const oversizedAgent = { session: oversizedSession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: oversizedAgent, signal: sig })
  oversizedSession.append('turn/start', { turn: 1 })
  // Leading synthetic reminder MUST be stripped and never chosen as opening user context!
  oversizedSession.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '<system-reminder>\nSYNTHETIC_WORKSPACE_REMINDER_MUST_NOT_LEAK\n</system-reminder>' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  oversizedSession.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'GENUINE_OPENING_USER_REQUEST durable preference note' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  for (let m = 1; m <= 19; m += 1) {
    oversizedSession.append('assistant/message', {
      turn: 1,
      step: m,
      stream: [],
      message: createAssistantMessage({
        source: { provider: 'fake', model: 'fake' },
        content: [
          { type: 'text', text: `OVERSIZED_ASSISTANT_MSG_${m} progress detail` },
          { type: 'tool-call', id: ToolCallId(`tc-${m}`), name: 'Read', arguments: '{"file_path":"a.ts"}' },
        ],
      }),
    }, { surfaceOp: 'append' })
  }
  oversizedSession.append('turn/end', { turn: 1 })
  // Fail batch 2 on first attempt: cursor must remain unadvanced so retry processes full turn cleanly.
  let oversizedCalls = 0
  const origStreamExt = model.stream.bind(model)
  let failSecondBatch = true
  model.stream = async function* (req: HostValue) {
    oversizedCalls += 1
    if (failSecondBatch && oversizedCalls === 2) {
      throw new Error('simulated batch 2 failure')
    }
    yield* origStreamExt(req)
  }
  model.queue.length = 0
  model.queue.push({ text: '- Batch 1 partial fact.' })
  await fire('agent/turn-stopping', { agent: oversizedAgent, turn: 1, signal: sig })
  failSecondBatch = false
  const reqBeforeOversizedRetry = requests.length
  model.queue.length = 0
  model.queue.push({ text: '- Oversized batch 1 fact.' }, { text: '- Oversized batch 2 fact.' })
  await fire('agent/turn-stopping', { agent: oversizedAgent, turn: 1, signal: sig })
  model.stream = origStreamExt
  const oversizedReqs = requests.slice(reqBeforeOversizedRetry)
  const oversizedPrompts = oversizedReqs.map(r => JSON.stringify(r.messages))
  assert.ok(oversizedPrompts.length >= 2, `P1-02: single 20-message turn must partition into >=2 batches, got ${oversizedPrompts.length}`)
  assert.ok(oversizedPrompts.every(p => p.includes('GENUINE_OPENING_USER_REQUEST')), 'P1-02: every batch retains genuine opening user request')
  assert.ok(oversizedPrompts.every(p => !p.includes('SYNTHETIC_WORKSPACE_REMINDER_MUST_NOT_LEAK')), 'P1-02: synthetic system-reminder must never leak into extraction prompts')
  assert.ok(oversizedPrompts.every(p => !p.includes('"type":"tool-call"')), 'P1-02: assistant tool-call blocks must be stripped before extraction')
  assert.ok(oversizedPrompts.some(p => p.includes('OVERSIZED_ASSISTANT_MSG_19')), 'P1-02: final message reaches extraction model')

  // 10) Round 2 P1-04: Disabled -> enabled and headless -> interactive transitions NEVER retroactively ingest
  //     excluded turns while preserving earlier retryable failed turns!
  const toggleSettings = {
    headless: false,
    memoryEnabled: true,
    memoryExtractionEnabled: true,
    compactionEnabled: true,
    microcompactionEnabled: false,
    compactionThreshold: 0.9,
    microcompactionThreshold: 0.7,
    memoryMaxBytes: 32 * 1024,
    workspaceMemoryRoot: '.zcode/memory',
  }
  host.provide('zcodeSettings', { context: () => toggleSettings })
  const toggleSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  toggleSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(toggleSession, 'workspace-write')
  const toggleAgent = { session: toggleSession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: toggleAgent, signal: sig })

  // Turn 1: enabled, fails extraction -> retryable!
  toggleSession.append('turn/start', { turn: 1 })
  toggleSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'RETRYABLE_TURN_1_FACT must survive disabled turn 2' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  toggleSession.append('turn/end', { turn: 1 })
  model.fail = true
  await fire('agent/turn-stopping', { agent: toggleAgent, turn: 1, signal: sig })
  model.fail = false

  // Turn 2: extraction disabled -> must be permanently excluded!
  toggleSettings.memoryExtractionEnabled = false
  toggleSession.append('turn/start', { turn: 2 })
  toggleSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'DISABLED_TURN_2_SECRET must never enter memory' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  toggleSession.append('turn/end', { turn: 2 })
  await fire('agent/turn-stopping', { agent: toggleAgent, turn: 2, signal: sig })

  // Turn 3: re-enabled -> extracts Turn 1 + Turn 3, EXCLUDES Turn 2!
  toggleSettings.memoryExtractionEnabled = true
  toggleSession.append('turn/start', { turn: 3 })
  toggleSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'REENABLED_TURN_3_FACT should be extracted cleanly' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  toggleSession.append('turn/end', { turn: 3 })
  model.queue.push({ text: '- Turn 1 and 3 facts.' })
  await fire('agent/turn-stopping', { agent: toggleAgent, turn: 3, signal: sig })
  const afterTogglePrompt = JSON.stringify(requests.at(-1).messages)
  assert.ok(afterTogglePrompt.includes('RETRYABLE_TURN_1_FACT'), 'P1-04: earlier retryable turn 1 is preserved across disabled turn 2')
  assert.ok(afterTogglePrompt.includes('REENABLED_TURN_3_FACT'), 'P1-04: re-enabled turn 3 is extracted')
  assert.ok(!afterTogglePrompt.includes('DISABLED_TURN_2_SECRET'), 'P1-04: disabled turn 2 is never retroactively ingested')

  // Headless -> interactive transition:
  toggleSettings.headless = true
  toggleSession.append('turn/start', { turn: 4 })
  toggleSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'HEADLESS_TURN_4_SECRET must never enter memory' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  toggleSession.append('turn/end', { turn: 4 })
  await fire('agent/turn-stopping', { agent: toggleAgent, turn: 4, signal: sig })

  toggleSettings.headless = false
  toggleSession.append('turn/start', { turn: 5 })
  toggleSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'INTERACTIVE_TURN_5_FACT should be extracted cleanly' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  toggleSession.append('turn/end', { turn: 5 })
  model.queue.push({ text: '- Interactive turn 5 fact.' })
  await fire('agent/turn-stopping', { agent: toggleAgent, turn: 5, signal: sig })
  const afterHeadlessPrompt = JSON.stringify(requests.at(-1).messages)
  assert.ok(afterHeadlessPrompt.includes('INTERACTIVE_TURN_5_FACT'))
  assert.ok(!afterHeadlessPrompt.includes('HEADLESS_TURN_4_SECRET'), 'P1-04: headless turn 4 is never retroactively ingested')

  // 11) Round 2 P1-05: Transient fs.resolve error during containsDirectMemoryWrite remains retryable (never committed as skip).
  const fsErrSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  fsErrSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(fsErrSession, 'workspace-write')
  const fsErrAgent = { session: fsErrSession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: fsErrAgent, signal: sig })
  fsErrSession.append('turn/start', { turn: 1 })
  fsErrSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'FS_RESOLVE_RETRY_TURN ordinary project write fact' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  fsErrSession.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      source: { provider: 'fake', model: 'fake' },
      content: [{ type: 'tool-call', id: ToolCallId('proj-w'), name: 'Write', arguments: JSON.stringify({ file_path: join(workspace, 'app.ts'), content: 'export {}' }) }],
    }),
  }, { surfaceOp: 'append' })
  fsErrSession.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId: ToolCallId('proj-w'), content: [{ type: 'text', text: 'ok' }], isError: false }),
  }, { surfaceOp: 'append' })
  fsErrSession.append('turn/end', { turn: 1 })

  const origFsResolve = host.fs.resolve.bind(host.fs)
  let failResolveOnce = true
  host.fs.resolve = async (p: string, opts?: unknown) => {
    if (failResolveOnce && String(p).endsWith('app.ts')) {
      failResolveOnce = false
      throw new Error('transient fs.resolve error')
    }
    return origFsResolve(p, opts)
  }
  try {
    await fire('agent/turn-stopping', { agent: fsErrAgent, turn: 1, signal: sig })
    model.queue.push({ text: '- Recovered after fs.resolve error.' })
    const reqBeforeFsRetry = requests.length
    await fire('agent/turn-stopping', { agent: fsErrAgent, turn: 1, signal: sig })
    assert.equal(requests.length, reqBeforeFsRetry + 1, 'P1-05: transient fs.resolve failure must remain retryable')
    assert.ok(JSON.stringify(requests.at(-1).messages).includes('FS_RESOLVE_RETRY_TURN'))
  } finally {
    host.fs.resolve = origFsResolve
  }

  // 12) Round 2 P1-06: Orphaned out-of-turn messages and unfinished trailing turns are ignored and never committed past.
  const boundarySession = await createSession(host, undefined, { meta: { cwd: workspace } })
  boundarySession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(boundarySession, 'workspace-write')
  const boundaryAgent = { session: boundarySession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: boundaryAgent, signal: sig })
  boundarySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'ORPHAN_BEFORE_TURN must never extract' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  boundarySession.append('turn/start', { turn: 1 })
  boundarySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'COMPLETED_TURN_1_ONLY should extract cleanly' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  boundarySession.append('turn/end', { turn: 1 })
  boundarySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'ORPHAN_BETWEEN_TURNS must never extract' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  boundarySession.append('turn/start', { turn: 2 })
  boundarySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'UNFINISHED_TRAILING_TURN_2 waits for completion' }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  model.queue.push({ text: '- Completed turn 1 fact.' })
  await fire('agent/turn-stopping', { agent: boundaryAgent, turn: 1, signal: sig })
  const turn1OnlyPrompt = JSON.stringify(requests.at(-1).messages)
  assert.ok(turn1OnlyPrompt.includes('COMPLETED_TURN_1_ONLY'))
  assert.ok(!turn1OnlyPrompt.includes('ORPHAN_BEFORE_TURN'), 'P1-06: orphaned message before turn/start excluded')
  assert.ok(!turn1OnlyPrompt.includes('ORPHAN_BETWEEN_TURNS'), 'P1-06: orphaned message between turns excluded')
  assert.ok(!turn1OnlyPrompt.includes('UNFINISHED_TRAILING_TURN_2'), 'P1-06: unfinished trailing turn without turn/end excluded')

  // Once Turn 2 finishes, cursor resumes at Turn 2 and extracts it!
  boundarySession.append('turn/end', { turn: 2 })
  model.queue.push({ text: '- Completed turn 2 fact.' })
  await fire('agent/turn-stopping', { agent: boundaryAgent, turn: 2, signal: sig })
  const turn2Prompt = JSON.stringify(requests.at(-1).messages)
  assert.ok(turn2Prompt.includes('UNFINISHED_TRAILING_TURN_2'), 'P1-06: cursor did not advance past unfinished Turn 2')

  // 13) Round 3 P1-03: Real log with orphan-only suffix (zero turn markers) or mismatched turn/end NEVER extracts.
  const orphanOnlySession = await createSession(host, undefined, { meta: { cwd: workspace } })
  orphanOnlySession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  sandbox.setSandboxMode(orphanOnlySession, 'workspace-write')
  const orphanOnlyAgent = { session: orphanOnlySession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: orphanOnlyAgent, signal: sig })
  orphanOnlySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'MARKERLESS_ORPHAN_SUFFIX must never extract on real log' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  const reqBeforeOrphanOnly = requests.length
  await fire('agent/turn-stopping', { agent: orphanOnlyAgent, turn: 1, signal: sig })
  assert.equal(requests.length, reqBeforeOrphanOnly, 'Round 3 P1-03: markerless orphan suffix on real log must not extract')

  // Mismatched turn/end (start=1, end=99) MUST invalidate Turn 1 EVEN WHEN stoppingTurn === 1 (Round 4 P1-01)!
  orphanOnlySession.append('turn/start', { turn: 1 })
  orphanOnlySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'MISMATCHED_END_TURN_1 must be invalidated' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  orphanOnlySession.append('turn/end', { turn: 99 })
  await fire('agent/turn-stopping', { agent: orphanOnlyAgent, turn: 1, signal: sig })
  assert.equal(requests.length, reqBeforeOrphanOnly, 'Round 4 P1-01: start(1)->end(99)->stopping(1) must NOT reach extraction')

  // Missing turn identifiers independently on end OR start MUST NOT extract (Round 5 P2-01)!
  orphanOnlySession.append('turn/start', { turn: 2 })
  orphanOnlySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'UNNUMBERED_END_TURN_2 must be invalidated' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  orphanOnlySession.append('turn/end', {})
  await fire('agent/turn-stopping', { agent: orphanOnlyAgent, turn: 2, signal: sig })
  assert.equal(requests.length, reqBeforeOrphanOnly, 'Round 5 P2-01: start(2)->end(undefined)->stopping(2) must not extract')

  orphanOnlySession.append('turn/start', {})
  orphanOnlySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'UNNUMBERED_START_TURN_2 must never extract' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  orphanOnlySession.append('turn/end', { turn: 2 })
  await fire('agent/turn-stopping', { agent: orphanOnlyAgent, turn: 2, signal: sig })
  assert.equal(requests.length, reqBeforeOrphanOnly, 'Round 5 P2-01: start(undefined)->end(2)->stopping(2) must not extract')

  // A valid completed Turn 3 following malformed ranges extracts cleanly without pulling malformed turns!
  orphanOnlySession.append('turn/start', { turn: 3 })
  orphanOnlySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'VALID_TURN_3_AFTER_MALFORMED durable note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  orphanOnlySession.append('turn/end', { turn: 3 })
  model.queue.push({ text: '- Valid turn 3 fact.' })
  await fire('agent/turn-stopping', { agent: orphanOnlyAgent, turn: 3, signal: sig })
  assert.equal(requests.length, reqBeforeOrphanOnly + 1)
  const validTurn3Prompt = JSON.stringify(requests.at(-1).messages)
  assert.ok(validTurn3Prompt.includes('VALID_TURN_3_AFTER_MALFORMED'))
  assert.ok(!validTurn3Prompt.includes('MISMATCHED_END_TURN_1'))
  assert.ok(!validTurn3Prompt.includes('UNNUMBERED_END_TURN_2'))
  assert.ok(!validTurn3Prompt.includes('UNNUMBERED_START_TURN_2'))

  // 14) Round 4 P3-01: Excluded turn + committed intermediate batch + failing subsequent batch prunes
  //     covered exclusion immediately upon batch 1 commit and resumes retry at batch 2!
  {
    const pruneSession = await createSession(host, undefined, { meta: { cwd: workspace } })
    pruneSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    sandbox.setSandboxMode(pruneSession, 'workspace-write')
    const pruneAgent = { session: pruneSession, options: { provider: 'fake', model: 'fake' } }
    // Turn 1: excluded turn
    pruneSession.append('turn/start', { turn: 1 })
    pruneSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'EXCLUDED_PRUNE_TURN_1 secret note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const t1End = pruneSession.append('turn/end', { turn: 1 })
    // Turns 2..5 (4 msgs each = 16 msgs -> 2 batches: batch 1 commits turns 2..4, batch 2 has turn 5!)
    for (let tNo = 2; tNo <= 5; tNo += 1) {
      pruneSession.append('turn/start', { turn: tNo })
      for (let m = 0; m < 4; m += 1) {
        pruneSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: `PRUNE_TURN_${tNo}_MSG_${m} durable preference note` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      }
      pruneSession.append('turn/end', { turn: tNo })
    }
    const localCursors = new WeakMap()
    const localExcluded = new Map<number, number>([[1, t1End.seq + 1]])
    const origStreamPrune = model.stream.bind(model)
    let pruneBatchCalls = 0
    model.stream = async function* (req: HostValue) {
      pruneBatchCalls += 1
      if (pruneBatchCalls === 2) throw new Error('simulated second batch failure')
      yield* origStreamPrune(req)
    }
    model.queue.push({ text: '- Prune batch 1 fact.' })
    await assert.rejects(
      extractTurnMemory(host, pruneAgent as any, {
        headless: false,
        memoryEnabled: true,
        memoryExtractionEnabled: true,
        compactionEnabled: true,
        microcompactionEnabled: false,
        compactionThreshold: 0.9,
        microcompactionThreshold: 0.7,
        memoryMaxBytes: 32 * 1024,
        workspaceMemoryRoot: '.zcode/memory',
      }, sig, localCursors, localExcluded, 5),
      /simulated second batch failure/,
    )
    model.stream = origStreamPrune
    assert.equal(localExcluded.has(1), false, 'Round 4 P3-01: covered excluded turn 1 is pruned immediately after batch 1 commits')
    const reqBeforePruneRetry = requests.length
    model.queue.push({ text: '- Prune batch 2 retry fact.' })
    await extractTurnMemory(host, pruneAgent as any, {
      headless: false,
      memoryEnabled: true,
      memoryExtractionEnabled: true,
      compactionEnabled: true,
      microcompactionEnabled: false,
      compactionThreshold: 0.9,
      microcompactionThreshold: 0.7,
      memoryMaxBytes: 32 * 1024,
      workspaceMemoryRoot: '.zcode/memory',
    }, sig, localCursors, localExcluded, 5)
    assert.equal(requests.length, reqBeforePruneRetry + 1)
    const retryBatchPrompt = JSON.stringify(requests.at(-1).messages)
    assert.ok(retryBatchPrompt.includes('PRUNE_TURN_5_MSG_0'), 'Round 4 P3-01: retry resumes at failed batch 2 (Turn 5)')
    assert.ok(!retryBatchPrompt.includes('PRUNE_TURN_2_MSG_0'), 'Round 4 P3-01: already-committed batch 1 (Turn 2) is not reprocessed')
    assert.ok(!retryBatchPrompt.includes('EXCLUDED_PRUNE_TURN_1'))
  }

  // 15) Round 4 P1-01: Real AgentLoop lifecycle proof establishing actual rc.2 ordering of
  //     `turn/start`, `agent/turn-stopping`, and `turn/end`, and confirming extraction runs cleanly.
  {
    const { AgentRegistry } = await native('dsh-agent')
    const { AgentLoop } = await native('dsh-agent-loop')
    const { ToolsService } = await native('dsh-tools')
    const executor = await native('dsh-tool-registry-native')
    const loopWorkspace = await temporary(t)
    const loopHost = new Context() as HostValue
    t.after(() => loopHost.fiber.dispose())
    await mountSessions(loopHost)
    await mount(loopHost, SessionProjectionRegistry)
    await mount(loopHost, SystemPrompt)
    await mount(loopHost, ToolsService)
    await mount(loopHost, executor)
    await mount(loopHost, TokenMeter)
    await mount(loopHost, LlmRuntime)
    await mount(loopHost, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: loopWorkspace })
    await mount(loopHost, LocalSandboxProvider)
    await mount(loopHost, SandboxedFileSystem, { cwd: loopWorkspace })
    await mount(loopHost, WorkingDirectoryService, { defaultDirectory: loopWorkspace })
    await mount(loopHost, AgentRegistry)
    await mount(loopHost, AgentLoop)

    const { model: loopModel, requests: loopReqs } = createFakeModel({
      script: [
        { text: 'Primary assistant reply acknowledging the durable preference.' },
        { text: '- Real AgentLoop extracted durable fact.' },
        { text: 'Second turn reply.' },
        { text: '- Second turn extracted fact.' },
      ],
    })
    loopHost.llm.registerAdapter(['fake'], loopModel)
    await mount(loopHost, context, {})

    let sawTurnStartAtStopping: boolean | undefined
    let sawTurnEndAtStopping: boolean | undefined
    loopHost.on('agent/turn-stopping', (payload: HostValue) => {
      if (payload.turn !== 1) return
      const s = payload.agent.session
      let foundStart = false
      let foundEnd = false
      for (let i = 0; i < s.seq; i += 1) {
        const ev = s.eventAt(i)
        if (ev?.type === 'turn/start' && ev.data?.turn === 1) foundStart = true
        if (ev?.type === 'turn/end' && ev.data?.turn === 1) foundEnd = true
      }
      sawTurnStartAtStopping = foundStart
      sawTurnEndAtStopping = foundEnd
    })

    const handle = await loopHost.agents.create({
      sessionId: `ext-loop-proof-${Date.now()}`,
      agentOptions: { provider: 'fake', model: 'fake' },
      meta: { cwd: loopWorkspace },
    })
    const loopAgent = handle.agent ?? handle
    sandbox.setSandboxMode(loopAgent.session, 'workspace-write')
    loopAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'ALWAYS_STRICT_TS_TURN_1 prefer strict typescript checks' }],
      source: { kind: 'user' },
    }))
    await loopAgent.whenIdle()

    // Round 5 P2-01: Assert EXACT rc.2 ordering: `turn/start(1)` exists before `agent/turn-stopping(1)`,
    // `turn/end(1)` is appended AFTER `agent/turn-stopping(1)` (confirming the stoppingTurn exception is required!),
    // and `turn/end(1)` exists after `whenIdle()`.
    assert.equal(sawTurnStartAtStopping, true, 'Round 5 P2-01: turn/start(1) already exists when agent/turn-stopping fires')
    assert.equal(sawTurnEndAtStopping, false, 'Round 5 P2-01: rc.2 AgentLoop fires agent/turn-stopping BEFORE appending turn/end')
    let foundTurn1EndAfterIdle = false
    for (let i = 0; i < loopAgent.session.seq; i += 1) {
      const ev = loopAgent.session.eventAt(i)
      if (ev?.type === 'turn/end' && ev.data?.turn === 1) foundTurn1EndAfterIdle = true
    }
    assert.equal(foundTurn1EndAfterIdle, true, 'Round 5 P2-01: turn/end(1) exists after whenIdle()')
    const turn1ExtReqs = loopReqs.filter((r) => r.purpose === 'memory-extraction')
    assert.equal(turn1ExtReqs.length, 1, 'exactly one extraction request for Turn 1')
    assert.ok(JSON.stringify(turn1ExtReqs[0].messages).includes('ALWAYS_STRICT_TS_TURN_1'))
    const loopFacts = await readFile(join(loopWorkspace, '.zcode/memory/FACTS.md'), 'utf8')
    assert.match(loopFacts, /Real AgentLoop extracted durable fact/, 'real AgentLoop writes extracted fact via host fs')

    // Turn 2 must NOT re-extract Turn 1!
    loopAgent.followup(createUserMessage({
      content: [{ type: 'text', text: 'SECOND_TURN_NOTE always document breaking changes' }],
      source: { kind: 'user' },
    }))
    await loopAgent.whenIdle()
    const turn2ExtReqs = loopReqs.filter((r) => r.purpose === 'memory-extraction')
    assert.equal(turn2ExtReqs.length, 2)
    const turn2ExtPayload = JSON.stringify(turn2ExtReqs[1].messages)
    assert.ok(turn2ExtPayload.includes('SECOND_TURN_NOTE'))
    assert.ok(!turn2ExtPayload.includes('ALWAYS_STRICT_TS_TURN_1'), 'Round 5 P2-01: Turn 2 must not re-extract Turn 1')
  }

  // 16) Round 5 P3-03: Long disabled session advances cursor directly (no unbounded exclusion growth)
  //     and extracts ONLY the first re-enabled turn without rescanning the disabled prefix!
  {
    toggleSettings.memoryExtractionEnabled = false
    const disabledSession = await createSession(host, undefined, { meta: { cwd: workspace } })
    disabledSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    sandbox.setSandboxMode(disabledSession, 'workspace-write')
    const disabledAgent = { session: disabledSession, options: { provider: 'fake', model: 'fake' } }
    await fire('agent/created', { agent: disabledAgent, signal: sig })
    for (let tNo = 1; tNo <= 20; tNo += 1) {
      disabledSession.append('turn/start', { turn: tNo })
      disabledSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: `DISABLED_LONG_${tNo} secret note` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      disabledSession.append('turn/end', { turn: tNo })
      await fire('agent/turn-stopping', { agent: disabledAgent, turn: tNo, signal: sig })
    }
    toggleSettings.memoryExtractionEnabled = true
    const origDisabledEventAt = disabledSession.eventAt.bind(disabledSession)
    let scannedOnEnable = 0
    disabledSession.eventAt = (s: number) => { scannedOnEnable += 1; return origDisabledEventAt(s) }
    disabledSession.append('turn/start', { turn: 21 })
    disabledSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'FIRST_ENABLED_TURN_21 durable preference note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    disabledSession.append('turn/end', { turn: 21 })
    model.queue.push({ text: '- Enabled turn 21 fact.' })
    await fire('agent/turn-stopping', { agent: disabledAgent, turn: 21, signal: sig })
    const enabledPrompt = JSON.stringify(requests.at(-1).messages)
    assert.ok(enabledPrompt.includes('FIRST_ENABLED_TURN_21'))
    assert.ok(!enabledPrompt.includes('DISABLED_LONG_1'))
    assert.ok(scannedOnEnable <= 20, `Round 5 P3-03: enabling after 20 disabled turns should not scan entire history (scanned ${scannedOnEnable})`)
  }

  // 16b) Round 6 P1-02: Aborted eligible Turn A followed by disabled Turn B and enabled Turn C
  //      MUST preserve Turn A (never letting disabled Turn B advance cursor past A), exclude B,
  //      and extract BOTH A and C! Also test cancellation after an intermediate batch commits!
  {
    const abortRetrySession = await createSession(host, undefined, { meta: { cwd: workspace } })
    abortRetrySession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    sandbox.setSandboxMode(abortRetrySession, 'workspace-write')
    const abortRetryAgent = { session: abortRetrySession, options: { provider: 'fake', model: 'fake' } }
    await fire('agent/created', { agent: abortRetryAgent, signal: sig })

    // Turn 1: eligible prose, extraction aborted mid-stream!
    abortRetrySession.append('turn/start', { turn: 1 })
    abortRetrySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'ABORTED_TURN_A_FACT always keep strict lint enabled' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    abortRetrySession.append('turn/end', { turn: 1 })
    const abortTurn1Ctrl = new AbortController()
    const origStream = host.llm.stream.bind(host.llm)
    let abortOnNextStream = true
    host.llm.stream = (opts: HostValue) => {
      if (abortOnNextStream && opts.purpose === 'memory-extraction') {
        abortOnNextStream = false
        return (async function* () {
          abortTurn1Ctrl.abort(new Error('turn-a-ext-cancelled'))
          throw abortTurn1Ctrl.signal.reason
        })()
      }
      return origStream(opts)
    }
    try {
      await assert.rejects(
        fire('agent/turn-stopping', { agent: abortRetryAgent, turn: 1, signal: abortTurn1Ctrl.signal }),
        (err: unknown) =>
          /turn-a-ext-cancelled/.test(String(err)) ||
          (err instanceof AggregateError && err.errors.some((e) => /turn-a-ext-cancelled/.test(String(e)))),
      )
    } finally {
      host.llm.stream = origStream
    }

    // Turn 2: runs with extraction DISABLED — MUST NOT advance cursor past aborted Turn 1!
    toggleSettings.memoryExtractionEnabled = false
    abortRetrySession.append('turn/start', { turn: 2 })
    abortRetrySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'DISABLED_TURN_B_SECRET must never be extracted' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    abortRetrySession.append('turn/end', { turn: 2 })
    await fire('agent/turn-stopping', { agent: abortRetryAgent, turn: 2, signal: sig })

    // Turn 3: extraction re-enabled — MUST include Turn 1 (A) AND Turn 3 (C), and EXCLUDE Turn 2 (B)!
    toggleSettings.memoryExtractionEnabled = true
    abortRetrySession.append('turn/start', { turn: 3 })
    abortRetrySession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'ENABLED_TURN_C_FACT use pnpm workspace filters' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    abortRetrySession.append('turn/end', { turn: 3 })
    model.queue.push({ text: '- Recovered A and C fact.' })
    await fire('agent/turn-stopping', { agent: abortRetryAgent, turn: 3, signal: sig })
    const recoveredPrompt = JSON.stringify(requests.at(-1).messages)
    assert.ok(recoveredPrompt.includes('ABORTED_TURN_A_FACT'), 'Round 6 P1-02: aborted Turn A must be retried after disabled Turn B')
    assert.ok(!recoveredPrompt.includes('DISABLED_TURN_B_SECRET'), 'Round 6 P1-02: disabled Turn B must stay excluded')
    assert.ok(recoveredPrompt.includes('ENABLED_TURN_C_FACT'), 'Round 6 P1-02: enabled Turn C must be included')

    // Intermediate-batch abort: create two multi-message turns exceeding 12 messages total (2 batches),
    // let Batch 1 commit and abort Batch 2, then run a disabled turn and a re-enabled turn ->
    // MUST resume from Batch 2 without re-extracting already-committed Batch 1!
    const batchSession = await createSession(host, undefined, { meta: { cwd: workspace } })
    batchSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    sandbox.setSandboxMode(batchSession, 'workspace-write')
    const batchAgent = { session: batchSession, options: { provider: 'fake', model: 'fake' } }
    await fire('agent/created', { agent: batchAgent, signal: sig })

    // Append Turn 1 (8 user messages) + Turn 2 (8 user messages) before stopping on Turn 2 so
    // extractTurnMemory splits into Batch 1 (Turn 1) and Batch 2 (Turn 2).
    batchSession.append('turn/start', { turn: 1 })
    for (let i = 0; i < 8; i += 1) {
      batchSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: `BATCH1_COMMITTED_${i} durable convention note` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    }
    batchSession.append('turn/end', { turn: 1 })
    batchSession.append('turn/start', { turn: 2 })
    for (let i = 0; i < 8; i += 1) {
      batchSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: `BATCH2_ABORTED_${i} second durable convention` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    }
    batchSession.append('turn/end', { turn: 2 })
    const batchAbortCtrl = new AbortController()
    let batchStreamCalls = 0
    model.queue.length = 0
    model.queue.push({ text: '- Batch 1 committed fact.' })
    host.llm.stream = (opts: HostValue) => {
      if (opts.purpose === 'memory-extraction') {
        batchStreamCalls += 1
        if (batchStreamCalls === 2) {
          return (async function* () {
            batchAbortCtrl.abort(new Error('batch2-cancelled'))
            throw batchAbortCtrl.signal.reason
          })()
        }
      }
      return origStream(opts)
    }
    try {
      await assert.rejects(
        fire('agent/turn-stopping', { agent: batchAgent, turn: 2, signal: batchAbortCtrl.signal }),
        (err: unknown) =>
          /batch2-cancelled/.test(String(err)) ||
          (err instanceof AggregateError && err.errors.some((e) => /batch2-cancelled/.test(String(e)))),
      )
    } finally {
      host.llm.stream = origStream
    }
    assert.equal(batchStreamCalls, 2)
    // Round 7 P2-01: Verify Batch 1's committed fact is ALREADY persisted on disk before cancellation recovery!
    const factsAfterBatch1 = await readFile(join(workspace, '.zcode/memory/FACTS.md'), 'utf8')
    assert.ok(factsAfterBatch1.includes('- Batch 1 committed fact.'), 'Round 7 P2-01: Batch 1 fact persisted before Batch 2 aborted')
    // Disabled Turn 3 must NOT advance cursor past uncommitted Batch 2!
    toggleSettings.memoryExtractionEnabled = false
    batchSession.append('turn/start', { turn: 3 })
    batchSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'BATCH_DISABLED_T3 excluded secret' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    batchSession.append('turn/end', { turn: 3 })
    await fire('agent/turn-stopping', { agent: batchAgent, turn: 3, signal: sig })
    // Re-enabled Turn 4 resumes from Batch 2 with EXACTLY 1 extraction request (never replaying Batch 1)!
    toggleSettings.memoryExtractionEnabled = true
    batchSession.append('turn/start', { turn: 4 })
    batchSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'BATCH_RESUMED_T4 final durable preference' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    batchSession.append('turn/end', { turn: 4 })
    const beforeBatchResume = requests.length
    model.queue.length = 0
    model.queue.push({ text: '- Batch 2 and 4 fact.' })
    await fire('agent/turn-stopping', { agent: batchAgent, turn: 4, signal: sig })
    const resumedBatchReqs = requests
      .slice(beforeBatchResume)
      .filter((r) => r.purpose === 'memory-extraction')
    assert.equal(resumedBatchReqs.length, 1, 'Round 7 P2-01: recovery must emit exactly 1 extraction request without replaying Batch 1')
    const resumedBatchPrompt = JSON.stringify(resumedBatchReqs[0].messages)
    assert.ok(!resumedBatchPrompt.includes('BATCH1_COMMITTED_'), 'Round 7 P2-01: already-committed Batch 1 is NOT re-extracted')
    assert.ok(resumedBatchPrompt.includes('BATCH2_ABORTED_0'), 'Round 6 P1-02: uncommitted aborted Batch 2 IS retried')
    assert.ok(!resumedBatchPrompt.includes('BATCH_DISABLED_T3'), 'Round 6 P1-02: disabled Turn 3 stays excluded')
    assert.ok(resumedBatchPrompt.includes('BATCH_RESUMED_T4'), 'Round 6 P1-02: Turn 4 is included')

    // Round 7 P2-01: Early-no-op retry protection (aborted Turn A -> enabled Turn B with NO model
    // route -> disabled Turn C -> enabled Turn D with route -> Turn A survives and IS extracted!).
    const noRouteSession = await createSession(host, undefined, { meta: { cwd: workspace } })
    sandbox.setSandboxMode(noRouteSession, 'workspace-write')
    const noRouteAgent: HostValue = { session: noRouteSession, options: { provider: 'fake', model: 'fake' } }
    await fire('agent/created', { agent: noRouteAgent, signal: sig })
    noRouteSession.append('turn/start', { turn: 1 })
    noRouteSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'EARLY_NOOP_TURN_A durable preference rule' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    noRouteSession.append('turn/end', { turn: 1 })
    model.queue.length = 0
    model.fail = true
    try {
      await fire('agent/turn-stopping', { agent: noRouteAgent, turn: 1, signal: sig })
    } finally {
      model.fail = false
    }
    // Turn 2: enabled, but NO model route available -> returns "no-op" without advancing cursor!
    noRouteAgent.options = {}
    noRouteSession.append('turn/start', { turn: 2 })
    noRouteSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'EARLY_NOOP_TURN_B without model route' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    noRouteSession.append('turn/end', { turn: 2 })
    await fire('agent/turn-stopping', { agent: noRouteAgent, turn: 2, signal: sig })
    // Turn 3: disabled -> MUST NOT advance cursor past Turn 1!
    toggleSettings.memoryExtractionEnabled = false
    noRouteSession.append('turn/start', { turn: 3 })
    noRouteSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'EARLY_NOOP_TURN_C disabled secret' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    noRouteSession.append('turn/end', { turn: 3 })
    await fire('agent/turn-stopping', { agent: noRouteAgent, turn: 3, signal: sig })
    // Turn 4: re-enabled with valid route -> Turn 1 survives and is extracted while Turn 3 is excluded!
    toggleSettings.memoryExtractionEnabled = true
    noRouteAgent.options = { provider: 'fake', model: 'fake' }
    noRouteSession.append('turn/start', { turn: 4 })
    noRouteSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'EARLY_NOOP_TURN_D recovered durable preference' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    noRouteSession.append('turn/end', { turn: 4 })
    const beforeNoRouteResume = requests.length
    model.queue.length = 0
    model.queue.push({ text: '- Early noop recovery fact.' })
    await fire('agent/turn-stopping', { agent: noRouteAgent, turn: 4, signal: sig })
    const noRouteResumed = requests.slice(beforeNoRouteResume).filter((r) => r.purpose === 'memory-extraction')
    assert.equal(noRouteResumed.length, 1)
    const noRoutePrompt = JSON.stringify(noRouteResumed[0].messages)
    assert.ok(noRoutePrompt.includes('EARLY_NOOP_TURN_A'), 'Round 7 P2-01: unresolved Turn A survives route-less no-op + disabled Turn C')
    assert.ok(noRoutePrompt.includes('EARLY_NOOP_TURN_B'), 'Round 8 P2-01: route-less Turn B also reaches recovery')
    assert.ok(!noRoutePrompt.includes('EARLY_NOOP_TURN_C'), 'Round 7 P2-01: disabled Turn C stays excluded')
    assert.ok(noRoutePrompt.includes('EARLY_NOOP_TURN_D'))

    // Round 8 P2-01: Independent route-less first unresolved turn starting with ZERO prior retry boundary!
    // Turn A (enabled, eligible, NO model route) -> Turn B (disabled) -> Turn C (enabled, valid route).
    const freshNoRouteSession = await createSession(host, undefined, { meta: { cwd: workspace } })
    sandbox.setSandboxMode(freshNoRouteSession, 'workspace-write')
    const freshNoRouteAgent: HostValue = { session: freshNoRouteSession, options: {} }
    await fire('agent/created', { agent: freshNoRouteAgent, signal: sig })
    const beforeFreshNoRoute = requests.length
    // Turn A: enabled, eligible, NO model route (zero prior retry boundary exists)
    freshNoRouteSession.append('turn/start', { turn: 1 })
    freshNoRouteSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'FRESH_NOOP_TURN_A initial route-less durable rule' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    freshNoRouteSession.append('turn/end', { turn: 1 })
    await fire('agent/turn-stopping', { agent: freshNoRouteAgent, turn: 1, signal: sig })
    // Turn B: disabled — MUST NOT advance cursor past route-less Turn A!
    toggleSettings.memoryExtractionEnabled = false
    freshNoRouteSession.append('turn/start', { turn: 2 })
    freshNoRouteSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'FRESH_NOOP_TURN_B disabled secret' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    freshNoRouteSession.append('turn/end', { turn: 2 })
    await fire('agent/turn-stopping', { agent: freshNoRouteAgent, turn: 2, signal: sig })
    assert.equal(
      requests.slice(beforeFreshNoRoute).filter((r) => r.purpose === 'memory-extraction').length,
      0,
      'Round 8 P2-01: zero extraction requests before recovery',
    )
    // Turn C: re-enabled with valid model route -> single extraction request containing A and C, excluding B!
    toggleSettings.memoryExtractionEnabled = true
    freshNoRouteAgent.options = { provider: 'fake', model: 'fake' }
    freshNoRouteSession.append('turn/start', { turn: 3 })
    freshNoRouteSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'FRESH_NOOP_TURN_C recovered durable rule' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    freshNoRouteSession.append('turn/end', { turn: 3 })
    model.queue.length = 0
    model.queue.push({ text: '- Fresh noop A and C fact.' })
    await fire('agent/turn-stopping', { agent: freshNoRouteAgent, turn: 3, signal: sig })
    const freshNoRouteReqs = requests.slice(beforeFreshNoRoute).filter((r) => r.purpose === 'memory-extraction')
    assert.equal(freshNoRouteReqs.length, 1, 'Round 8 P2-01: exactly one extraction request on recovery')
    const freshNoRoutePrompt = JSON.stringify(freshNoRouteReqs[0].messages)
    assert.ok(freshNoRoutePrompt.includes('FRESH_NOOP_TURN_A'), 'Round 8 P2-01: first route-less turn A survives disabled turn B')
    assert.ok(!freshNoRoutePrompt.includes('FRESH_NOOP_TURN_B'), 'Round 8 P2-01: disabled turn B stays excluded')
    assert.ok(freshNoRoutePrompt.includes('FRESH_NOOP_TURN_C'), 'Round 8 P2-01: turn C is included')
  }

  // 16d) Mid-session destination change isolation (workspace switch or `workspaceMemoryRoot` change):
  //      pending/direct-write turns from destination A MUST NEVER leak into destination B,
  //      and switching between symlink/canonical aliases pointing to the SAME canonical memory dir
  //      must NOT replay already-committed turns!
  {
    const wsA = await temporary(t)
    const wsB = await temporary(t)
    const switchSession = await createSession(host, undefined, { meta: { cwd: wsA } })
    switchSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    const switchAgent = { session: switchSession, options: { provider: 'fake', model: 'fake' } }
    let activeWsRoot = wsA
    const origPolicyResolve = host.sandboxPolicy.resolve.bind(host.sandboxPolicy)
    host.sandboxPolicy.resolve = (req: HostValue) => {
      if (req?.session === switchSession) {
        return { mode: 'workspace-write', workspaceRoot: activeWsRoot }
      }
      return origPolicyResolve(req)
    }
    try {
      await fire('agent/created', { agent: switchAgent, signal: sig })

      // Turn 1 in Workspace A fails extraction (remains ahead of cursor).
      switchSession.append('workspace-root/change', { cwd: wsA })
      switchSession.append('turn/start', { turn: 1 })
      switchSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'WORKSPACE_A_ONLY_SECRET_FACT project alpha convention' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      switchSession.append('turn/end', { turn: 1 })
      model.queue.length = 0
      model.fail = true
      try {
        await fire('agent/turn-stopping', { agent: switchAgent, turn: 1, signal: sig })
      } finally {
        model.fail = false
      }

      // Switch to Workspace B -> Turn 1 from A MUST NEVER leak into Workspace B!
      activeWsRoot = wsB
      switchSession.append('workspace-root/change', { cwd: wsB })
      switchSession.append('turn/start', { turn: 2 })
      switchSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'WORKSPACE_B_FACT project beta uses vitest' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      switchSession.append('turn/end', { turn: 2 })
      const beforeWsB = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Project beta uses vitest.' })
      await fire('agent/turn-stopping', { agent: switchAgent, turn: 2, signal: sig })
      const wsBReqs = requests.slice(beforeWsB).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(wsBReqs.length, 1)
      const wsBPrompt = JSON.stringify(wsBReqs[0].messages)
      assert.ok(wsBPrompt.includes('WORKSPACE_B_FACT'))
      assert.ok(!wsBPrompt.includes('WORKSPACE_A_ONLY_SECRET_FACT'), 'Workspace A pending prose must never enter Workspace B extraction')
      const wsBFacts = await readFile(join(wsB, '.zcode/memory/FACTS.md'), 'utf8')
      assert.ok(wsBFacts.includes('- Project beta uses vitest.'))
      assert.ok(!wsBFacts.includes('alpha'))
    } finally {
      host.sandboxPolicy.resolve = origPolicyResolve
    }

    // Same workspace, changing `workspaceMemoryRoot` (`.zcode/memory-a` -> `.zcode/memory-b`):
    const memRootWs = await temporary(t)
    const memRootSession = await createSession(host, undefined, { meta: { cwd: memRootWs } })
    memRootSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    const memRootAgent = { session: memRootSession, options: { provider: 'fake', model: 'fake' } }
    const origPolicyForMemRoot = host.sandboxPolicy.resolve.bind(host.sandboxPolicy)
    host.sandboxPolicy.resolve = (req: HostValue) =>
      req?.session === memRootSession
        ? { mode: 'workspace-write', workspaceRoot: memRootWs }
        : origPolicyForMemRoot(req)
    const savedMemRoot = toggleSettings.workspaceMemoryRoot
    try {
      await fire('agent/created', { agent: memRootAgent, signal: sig })
      toggleSettings.workspaceMemoryRoot = '.zcode/memory-a'
      memRootSession.append('turn/start', { turn: 1 })
      memRootSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'MEM_DEST_A_PENDING_TURN1 secret pending fact for A' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      memRootSession.append('turn/end', { turn: 1 })
      model.fail = true
      try {
        await fire('agent/turn-stopping', { agent: memRootAgent, turn: 1, signal: sig })
      } finally {
        model.fail = false
      }

      toggleSettings.workspaceMemoryRoot = '.zcode/memory-b'
      memRootSession.append('turn/start', { turn: 2 })
      memRootSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'MEM_DEST_B_TURN2 durable rule for dest B only' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      memRootSession.append('turn/end', { turn: 2 })
      const beforeDestB = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Dest B only fact.' })
      await fire('agent/turn-stopping', { agent: memRootAgent, turn: 2, signal: sig })
      const destBReqs = requests.slice(beforeDestB).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(destBReqs.length, 1)
      const destBPrompt = JSON.stringify(destBReqs[0].messages)
      assert.ok(destBPrompt.includes('MEM_DEST_B_TURN2'))
      assert.ok(!destBPrompt.includes('MEM_DEST_A_PENDING_TURN1'), 'dest A pending prose never enters dest B')
      assert.equal(await readFile(join(memRootWs, '.zcode/memory-b/FACTS.md'), 'utf8'), '- Dest B only fact.\n')

      // Two aliases pointing to the SAME canonical memory dir do NOT replay committed turns!
      const aliasWs = await temporary(t)
      const realMemDir = join(aliasWs, '.zcode', 'canonical-mem')
      const aliasMemDir = join(aliasWs, '.zcode', 'alias-mem')
      await mkdir(realMemDir, { recursive: true })
      await symlink(realMemDir, aliasMemDir, process.platform === 'win32' ? 'junction' : 'dir')
      const aliasSession = await createSession(host, undefined, { meta: { cwd: aliasWs } })
      aliasSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
      const aliasAgent = { session: aliasSession, options: { provider: 'fake', model: 'fake' } }
      host.sandboxPolicy.resolve = (req: HostValue) =>
        req?.session === aliasSession
          ? { mode: 'workspace-write', workspaceRoot: aliasWs }
          : origPolicyForMemRoot(req)
      await fire('agent/created', { agent: aliasAgent, signal: sig })
      toggleSettings.workspaceMemoryRoot = '.zcode/alias-mem'
      aliasSession.append('turn/start', { turn: 1 })
      aliasSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'ALIAS_TURN1_VIA_A durable alias fact one' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      aliasSession.append('turn/end', { turn: 1 })
      model.queue.length = 0
      model.queue.push({ text: '- Alias turn 1 fact.' })
      await fire('agent/turn-stopping', { agent: aliasAgent, turn: 1, signal: sig })

      toggleSettings.workspaceMemoryRoot = '.zcode/canonical-mem'
      aliasSession.append('turn/start', { turn: 2 })
      aliasSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'ALIAS_TURN2_VIA_B durable alias fact two' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      aliasSession.append('turn/end', { turn: 2 })
      const beforeAlias2 = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Alias turn 2 fact.' })
      await fire('agent/turn-stopping', { agent: aliasAgent, turn: 2, signal: sig })
      const alias2Reqs = requests.slice(beforeAlias2).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(alias2Reqs.length, 1)
      const alias2Prompt = JSON.stringify(alias2Reqs[0].messages)
      assert.ok(!alias2Prompt.includes('ALIAS_TURN1_VIA_A'), 'canonical alias switch does not replay committed Turn 1')
      assert.ok(alias2Prompt.includes('ALIAS_TURN2_VIA_B'))
    } finally {
      toggleSettings.workspaceMemoryRoot = savedMemRoot
      host.sandboxPolicy.resolve = origPolicyForMemRoot
    }
  }

  // 16e) Transient `sandboxPolicy.resolve()` outage preserves disabled and failed (`agent/error`)
  //      turn exclusions after policy recovery, and keeps eligible turns retryable across disabled turns!
  {
    const polWs = await temporary(t)
    const origPolResolve = host.sandboxPolicy.resolve.bind(host.sandboxPolicy)

    // (a) Disabled turn while policy resolution throws -> policy recovers + extraction enabled -> excluded!
    const disPolSession = await createSession(host, undefined, { meta: { cwd: polWs } })
    disPolSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    const disPolAgent = { session: disPolSession, options: { provider: 'fake', model: 'fake' } }
    let throwPolicy = true
    host.sandboxPolicy.resolve = (req: HostValue) => {
      if (req?.session === disPolSession) {
        if (throwPolicy) throw new Error('transient sandboxPolicy outage')
        return { mode: 'workspace-write', workspaceRoot: polWs }
      }
      return origPolResolve(req)
    }
    try {
      await fire('agent/created', { agent: disPolAgent, signal: sig })
      toggleSettings.memoryExtractionEnabled = false
      disPolSession.append('turn/start', { turn: 1 })
      disPolSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'POLICY_FAIL_DISABLED_TURN1 private disabled secret' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      disPolSession.append('turn/end', { turn: 1 })
      await fire('agent/turn-stopping', { agent: disPolAgent, turn: 1, signal: sig })

      throwPolicy = false
      toggleSettings.memoryExtractionEnabled = true
      disPolSession.append('turn/start', { turn: 2 })
      disPolSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'POLICY_RECOVERED_TURN2 valid durable fact' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      disPolSession.append('turn/end', { turn: 2 })
      const beforeDisPol = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Recovered turn 2 only.' })
      await fire('agent/turn-stopping', { agent: disPolAgent, turn: 2, signal: sig })
      const disPolReqs = requests.slice(beforeDisPol).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(disPolReqs.length, 1)
      const disPolPrompt = JSON.stringify(disPolReqs[0].messages)
      assert.ok(!disPolPrompt.includes('POLICY_FAIL_DISABLED_TURN1'), 'disabled turn during policy outage stays excluded')
      assert.ok(disPolPrompt.includes('POLICY_RECOVERED_TURN2'))
    } finally {
      toggleSettings.memoryExtractionEnabled = true
      host.sandboxPolicy.resolve = origPolResolve
    }

    // (b) Failed turn (`agent/error`) while policy throws -> policy recovers -> excluded!
    const errPolSession = await createSession(host, undefined, { meta: { cwd: polWs } })
    errPolSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    const errPolAgent = { session: errPolSession, options: { provider: 'fake', model: 'fake' } }
    let throwErrPolicy = true
    host.sandboxPolicy.resolve = (req: HostValue) => {
      if (req?.session === errPolSession) {
        if (throwErrPolicy) throw new Error('transient sandboxPolicy outage on error turn')
        return { mode: 'workspace-write', workspaceRoot: polWs }
      }
      return origPolResolve(req)
    }
    try {
      await fire('agent/created', { agent: errPolAgent, signal: sig })
      errPolSession.append('turn/start', { turn: 1 })
      errPolSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'POLICY_FAIL_ERRORED_TURN1 failed turn secret' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      errPolSession.append('turn/end', { turn: 1 })
      await fire('agent/error', { agent: errPolAgent, turn: 1 })
      await fire('agent/turn-stopping', { agent: errPolAgent, turn: 1, signal: sig })

      throwErrPolicy = false
      errPolSession.append('turn/start', { turn: 2 })
      errPolSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'POLICY_ERR_RECOVERED_TURN2 clean durable fact' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      errPolSession.append('turn/end', { turn: 2 })
      const beforeErrPol = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Recovered after errored policy-outage turn.' })
      await fire('agent/turn-stopping', { agent: errPolAgent, turn: 2, signal: sig })
      const errPolReqs = requests.slice(beforeErrPol).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(errPolReqs.length, 1)
      const errPolPrompt = JSON.stringify(errPolReqs[0].messages)
      assert.ok(!errPolPrompt.includes('POLICY_FAIL_ERRORED_TURN1'), 'failed turn during policy outage stays excluded')
      assert.ok(errPolPrompt.includes('POLICY_ERR_RECOVERED_TURN2'))
    } finally {
      host.sandboxPolicy.resolve = origPolResolve
    }

    // (c) Eligible enabled Turn 1 during policy outage -> disabled Turn 2 -> recovered Turn 3:
    const retryPolSession = await createSession(host, undefined, { meta: { cwd: polWs } })
    retryPolSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    const retryPolAgent = { session: retryPolSession, options: { provider: 'fake', model: 'fake' } }
    let throwRetryPolicy = true
    host.sandboxPolicy.resolve = (req: HostValue) => {
      if (req?.session === retryPolSession) {
        if (throwRetryPolicy) throw new Error('transient policy outage on enabled turn')
        return { mode: 'workspace-write', workspaceRoot: polWs }
      }
      return origPolResolve(req)
    }
    try {
      await fire('agent/created', { agent: retryPolAgent, signal: sig })
      retryPolSession.append('turn/start', { turn: 1 })
      retryPolSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'POLICY_OUTAGE_ELIGIBLE_TURN1 must stay retryable' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      retryPolSession.append('turn/end', { turn: 1 })
      await fire('agent/turn-stopping', { agent: retryPolAgent, turn: 1, signal: sig })

      throwRetryPolicy = false
      toggleSettings.memoryExtractionEnabled = false
      retryPolSession.append('turn/start', { turn: 2 })
      retryPolSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'POLICY_OUTAGE_DISABLED_TURN2 excluded secret' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      retryPolSession.append('turn/end', { turn: 2 })
      await fire('agent/turn-stopping', { agent: retryPolAgent, turn: 2, signal: sig })

      toggleSettings.memoryExtractionEnabled = true
      retryPolSession.append('turn/start', { turn: 3 })
      retryPolSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'POLICY_OUTAGE_RECOVERED_TURN3 new durable note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      retryPolSession.append('turn/end', { turn: 3 })
      const beforeRetryPol = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Retried policy-outage turn 1 and 3.' })
      await fire('agent/turn-stopping', { agent: retryPolAgent, turn: 3, signal: sig })
      const retryPolReqs = requests.slice(beforeRetryPol).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(retryPolReqs.length, 1)
      const retryPolPrompt = JSON.stringify(retryPolReqs[0].messages)
      assert.ok(retryPolPrompt.includes('POLICY_OUTAGE_ELIGIBLE_TURN1'), 'eligible turn during policy outage remains retryable')
      assert.ok(!retryPolPrompt.includes('POLICY_OUTAGE_DISABLED_TURN2'), 'disabled Turn 2 stays excluded')
      assert.ok(retryPolPrompt.includes('POLICY_OUTAGE_RECOVERED_TURN3'))
    } finally {
      toggleSettings.memoryExtractionEnabled = true
      host.sandboxPolicy.resolve = origPolResolve
    }
  }

  // 16f) Round 10 R10-P2-04: Established cursor + route-less Turn 2 -> disabled Turn 3 ->
  //      restored route on Turn 4 MUST retry Turn 2 and Turn 4 while excluding Turn 3!
  {
    const estSession = await createSession(host, undefined, { meta: { cwd: workspace } })
    sandbox.setSandboxMode(estSession, 'workspace-write')
    const estAgent: HostValue = { session: estSession, options: { provider: 'fake', model: 'fake' } }
    await fire('agent/created', { agent: estAgent, signal: sig })

    // Turn 1 commits cursor normally.
    estSession.append('turn/start', { turn: 1 })
    estSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R10_ESTABLISHED_TURN1 initial committed rule' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    estSession.append('turn/end', { turn: 1 })
    model.queue.length = 0
    model.queue.push({ text: '- Established turn 1 fact.' })
    await fire('agent/turn-stopping', { agent: estAgent, turn: 1, signal: sig })

    // Turn 2 has NO model route -> returns no-op without advancing cursor.
    estAgent.options = {}
    estSession.append('turn/start', { turn: 2 })
    estSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R10_ESTABLISHED_TURN2 route-less pending durable rule' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    estSession.append('turn/end', { turn: 2 })
    await fire('agent/turn-stopping', { agent: estAgent, turn: 2, signal: sig })

    // Turn 3 is disabled -> MUST NOT advance cursor past Turn 2, AND pending retry state skips
    // backward scanning (`eventAtCallsDuringDisabled === 0`, Round 11 R11-P2-03)!
    toggleSettings.memoryExtractionEnabled = false
    estSession.append('turn/start', { turn: 3 })
    estSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R10_ESTABLISHED_TURN3 disabled private note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    estSession.append('turn/end', { turn: 3 })
    const origEstEventAt = estSession.eventAt.bind(estSession)
    let eventAtCallsDuringDisabled = 0
    estSession.eventAt = (s: number) => {
      eventAtCallsDuringDisabled += 1
      return origEstEventAt(s)
    }
    try {
      await fire('agent/turn-stopping', { agent: estAgent, turn: 3, signal: sig })
      assert.equal(eventAtCallsDuringDisabled, 0, 'Round 11 R11-P2-03: pending retry short-circuits exclusion scan without scanning history')
    } finally {
      estSession.eventAt = origEstEventAt
    }

    // Turn 4 restores route and re-enables extraction -> extracts Turn 2 + Turn 4, excludes Turn 3!
    toggleSettings.memoryExtractionEnabled = true
    estAgent.options = { provider: 'fake', model: 'fake' }
    estSession.append('turn/start', { turn: 4 })
    estSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R10_ESTABLISHED_TURN4 recovered durable rule' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    estSession.append('turn/end', { turn: 4 })
    const beforeEst4 = requests.length
    model.queue.length = 0
    model.queue.push({ text: '- Established turn 2 and 4 facts.' })
    await fire('agent/turn-stopping', { agent: estAgent, turn: 4, signal: sig })
    const est4Reqs = requests.slice(beforeEst4).filter((r) => r.purpose === 'memory-extraction')
    assert.equal(est4Reqs.length, 1)
    const est4Prompt = JSON.stringify(est4Reqs[0].messages)
    assert.ok(!est4Prompt.includes('R10_ESTABLISHED_TURN1'), 'committed Turn 1 is not replayed')
    assert.ok(est4Prompt.includes('R10_ESTABLISHED_TURN2'), 'Round 10 R10-P2-04: route-less Turn 2 after established cursor survives disabled Turn 3')
    assert.ok(!est4Prompt.includes('R10_ESTABLISHED_TURN3'), 'disabled Turn 3 stays excluded')
    assert.ok(est4Prompt.includes('R10_ESTABLISHED_TURN4'))
  }

  // 16g) Round 11 R11-P1-01 & R11-P1-02: Persistent destination boundary across failed attempts,
  //      initial policy outages, initial route-less / read-only attempts, and inverse B route-less recovery!
  {
    const r11Ws = await temporary(t)
    const origPolR11 = host.sandboxPolicy.resolve.bind(host.sandboxPolicy)
    const savedMemRootR11 = toggleSettings.workspaceMemoryRoot
    try {
      // (a) R11-P1-02: A fails on Turn 1 -> switch to B -> B ALSO fails on Turn 2 -> B retries on Turn 3
      //     -> Turn 3 extracts Turn 2 + Turn 3 (NEVER Turn 1!), and Turn 4 does NOT replay Turn 2 or 3!
      const failFailSession = await createSession(host, undefined, { meta: { cwd: r11Ws } })
      failFailSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
      const failFailAgent = { session: failFailSession, options: { provider: 'fake', model: 'fake' } }
      host.sandboxPolicy.resolve = (req: HostValue) =>
        req?.session === failFailSession
          ? { mode: 'workspace-write', workspaceRoot: r11Ws }
          : origPolR11(req)
      await fire('agent/created', { agent: failFailAgent, signal: sig })

      toggleSettings.workspaceMemoryRoot = '.zcode/r11-a'
      failFailSession.append('turn/start', { turn: 1 })
      failFailSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_P1_02_DEST_A_PRIVATE_PROSE alpha secret' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      failFailSession.append('turn/end', { turn: 1 })
      const beforeAFail = requests.length
      model.fail = true
      try {
        await fire('agent/turn-stopping', { agent: failFailAgent, turn: 1, signal: sig })
      } finally {
        model.fail = false
      }
      assert.equal(requests.slice(beforeAFail).filter((r) => r.purpose === 'memory-extraction').length, 1)

      toggleSettings.workspaceMemoryRoot = '.zcode/r11-b'
      failFailSession.append('turn/start', { turn: 2 })
      failFailSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_P1_02_DEST_B_FAILED_TURN2 beta first note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      failFailSession.append('turn/end', { turn: 2 })
      const beforeBFail = requests.length
      model.fail = true
      try {
        await fire('agent/turn-stopping', { agent: failFailAgent, turn: 2, signal: sig })
      } finally {
        model.fail = false
      }
      const bFailReqs = requests.slice(beforeBFail).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(bFailReqs.length, 1)
      assert.ok(JSON.stringify(bFailReqs[0].messages).includes('R11_P1_02_DEST_B_FAILED_TURN2'))
      assert.ok(!JSON.stringify(bFailReqs[0].messages).includes('R11_P1_02_DEST_A_PRIVATE_PROSE'))

      failFailSession.append('turn/start', { turn: 3 })
      failFailSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_P1_02_DEST_B_RETRY_TURN3 beta second note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      failFailSession.append('turn/end', { turn: 3 })
      const beforeBRetry = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Beta turn 2 and 3 facts.' })
      await fire('agent/turn-stopping', { agent: failFailAgent, turn: 3, signal: sig })
      const bRetryReqs = requests.slice(beforeBRetry).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(bRetryReqs.length, 1)
      const bRetryPrompt = JSON.stringify(bRetryReqs[0].messages)
      assert.ok(!bRetryPrompt.includes('R11_P1_02_DEST_A_PRIVATE_PROSE'), 'Round 11 R11-P1-02: failed B attempt must NEVER lose historical A isolation')
      assert.ok(bRetryPrompt.includes('R11_P1_02_DEST_B_FAILED_TURN2'), 'Round 11 R11-P1-02: B retry recovers B Turn 2')
      assert.ok(bRetryPrompt.includes('R11_P1_02_DEST_B_RETRY_TURN3'))

      // Turn 4 in B proves Turn 2 and Turn 3 are NOT replayed:
      failFailSession.append('turn/start', { turn: 4 })
      failFailSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_P1_02_DEST_B_TURN4 follow up note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      failFailSession.append('turn/end', { turn: 4 })
      const beforeB4 = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Beta turn 4 fact.' })
      await fire('agent/turn-stopping', { agent: failFailAgent, turn: 4, signal: sig })
      const b4Reqs = requests.slice(beforeB4).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(b4Reqs.length, 1)
      const b4Prompt = JSON.stringify(b4Reqs[0].messages)
      assert.ok(!b4Prompt.includes('R11_P1_02_DEST_B_FAILED_TURN2'))
      assert.ok(!b4Prompt.includes('R11_P1_02_DEST_B_RETRY_TURN3'))
      assert.ok(b4Prompt.includes('R11_P1_02_DEST_B_TURN4'))

      // (b) R11-P1-01 Counterexample A (same-turn policy outage A -> change to B -> repeat Turn 1 stopping hook)
      //     AND initial route-less / read-only under A -> switch to B: NEVER leak A into B!
      for (const initMode of ['policy-outage-same-turn', 'no-route', 'read-only'] as const) {
        const s = await createSession(host, undefined, { meta: { cwd: r11Ws } })
        if (initMode !== 'no-route') {
          s.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
        }
        const a: HostValue = {
          session: s,
          options: initMode === 'no-route' ? {} : { provider: 'fake', model: 'fake' },
        }
        let outage = initMode === 'policy-outage-same-turn'
        let mode: 'read-only' | 'workspace-write' = initMode === 'read-only' ? 'read-only' : 'workspace-write'
        host.sandboxPolicy.resolve = (req: HostValue) => {
          if (req?.session === s) {
            if (outage) throw new Error('initial policy outage')
            return { mode, workspaceRoot: r11Ws }
          }
          return origPolR11(req)
        }
        await fire('agent/created', { agent: a, signal: sig })
        toggleSettings.workspaceMemoryRoot = `.zcode/r11-init-${initMode}-a`
        s.append('turn/start', { turn: 1 })
        s.append('user/message', createUserMessage({ content: [{ type: 'text', text: `R11_INIT_${initMode}_A_SECRET private alpha fact` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        s.append('turn/end', { turn: 1 })
        await fire('agent/turn-stopping', { agent: a, turn: 1, signal: sig })

        outage = false
        mode = 'workspace-write'
        a.options = { provider: 'fake', model: 'fake' }
        toggleSettings.workspaceMemoryRoot = `.zcode/r11-init-${initMode}-b`
        const beforeSwitch = requests.length
        model.queue.length = 0
        model.queue.push({ text: '- Dest B clean fact.' })
        if (initMode === 'policy-outage-same-turn') {
          await fire('agent/turn-stopping', { agent: a, turn: 1, signal: sig })
          const sameTurnReqs = requests.slice(beforeSwitch).filter((r) => r.purpose === 'memory-extraction')
          assert.equal(sameTurnReqs.length, 0, 'Round 11 R11-P1-01 Counterexample A: same-turn retry under B after A policy outage emits 0 extraction requests')
        } else {
          s.append('turn/start', { turn: 2 })
          s.append('user/message', createUserMessage({ content: [{ type: 'text', text: `R11_INIT_${initMode}_B_TURN2 clean beta fact` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
          s.append('turn/end', { turn: 2 })
          await fire('agent/turn-stopping', { agent: a, turn: 2, signal: sig })
          const bReqs = requests.slice(beforeSwitch).filter((r) => r.purpose === 'memory-extraction')
          assert.equal(bReqs.length, 1)
          const bPrompt = JSON.stringify(bReqs[0].messages)
          assert.ok(!bPrompt.includes(`R11_INIT_${initMode}_A_SECRET`), `Round 11 R11-P1-01 (${initMode}): initial A turn must never leak into B`)
          assert.ok(bPrompt.includes(`R11_INIT_${initMode}_B_TURN2`))
        }
      }

      // (c) R11-P1-01 Counterexample B (inverse): Turn 1 commits under A -> switch to B ->
      //     Turn 2 runs under B with NO model route -> Turn 3 restores route under B ->
      //     BOTH Turn 2 and Turn 3 MUST be extracted into B!
      const invSession = await createSession(host, undefined, { meta: { cwd: r11Ws } })
      const invAgent: HostValue = { session: invSession, options: { provider: 'fake', model: 'fake' } }
      host.sandboxPolicy.resolve = (req: HostValue) =>
        req?.session === invSession
          ? { mode: 'workspace-write', workspaceRoot: r11Ws }
          : origPolR11(req)
      await fire('agent/created', { agent: invAgent, signal: sig })
      toggleSettings.workspaceMemoryRoot = '.zcode/r11-inv-a'
      invSession.append('turn/start', { turn: 1 })
      invSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_INV_A_TURN1 committed alpha fact' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      invSession.append('turn/end', { turn: 1 })
      model.queue.length = 0
      model.queue.push({ text: '- Inv A turn 1.' })
      await fire('agent/turn-stopping', { agent: invAgent, turn: 1, signal: sig })

      toggleSettings.workspaceMemoryRoot = '.zcode/r11-inv-b'
      invAgent.options = {}
      invSession.append('turn/start', { turn: 2 })
      invSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_INV_B_TURN2_NOROUTE eligible beta fact' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      invSession.append('turn/end', { turn: 2 })
      await fire('agent/turn-stopping', { agent: invAgent, turn: 2, signal: sig })

      invAgent.options = { provider: 'fake', model: 'fake' }
      invSession.append('turn/start', { turn: 3 })
      invSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_INV_B_TURN3_RESTORED second beta fact' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      invSession.append('turn/end', { turn: 3 })
      const beforeInv3 = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Inv B turn 2 and 3.' })
      await fire('agent/turn-stopping', { agent: invAgent, turn: 3, signal: sig })
      const inv3Reqs = requests.slice(beforeInv3).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(inv3Reqs.length, 1)
      const inv3Prompt = JSON.stringify(inv3Reqs[0].messages)
      assert.ok(!inv3Prompt.includes('R11_INV_A_TURN1'))
      assert.ok(inv3Prompt.includes('R11_INV_B_TURN2_NOROUTE'), 'Round 11 R11-P1-01 Counterexample B: route-less Turn 2 belonging to B must NOT be dropped on Turn 3')
      assert.ok(inv3Prompt.includes('R11_INV_B_TURN3_RESTORED'))

      // (d) R12-P1-01: A model failure -> B resolveProjectMemory fs failure -> B recovery
      //     MUST NOT relabel A's pending interval to B!
      const fsFailSession = await createSession(host, undefined, { meta: { cwd: r11Ws } })
      fsFailSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
      const fsFailAgent = { session: fsFailSession, options: { provider: 'fake', model: 'fake' } }
      host.sandboxPolicy.resolve = (req: HostValue) =>
        req?.session === fsFailSession
          ? { mode: 'workspace-write', workspaceRoot: r11Ws }
          : origPolR11(req)
      await fire('agent/created', { agent: fsFailAgent, signal: sig })
      toggleSettings.workspaceMemoryRoot = '.zcode/r12-fsfail-a'
      fsFailSession.append('turn/start', { turn: 1 })
      fsFailSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R12_FSFAIL_A_SECRET alpha private note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      fsFailSession.append('turn/end', { turn: 1 })
      model.fail = true
      try {
        await fire('agent/turn-stopping', { agent: fsFailAgent, turn: 1, signal: sig })
      } finally {
        model.fail = false
      }
      toggleSettings.workspaceMemoryRoot = '.zcode/r12-fsfail-b'
      fsFailSession.append('turn/start', { turn: 2 })
      fsFailSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R12_FSFAIL_B_TURN2 beta first note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      fsFailSession.append('turn/end', { turn: 2 })
      const origFsResolveR12 = host.fs.resolve.bind(host.fs)
      host.fs.resolve = async () => { throw new Error('transient fs.resolve error') }
      try {
        await fire('agent/turn-stopping', { agent: fsFailAgent, turn: 2, signal: sig })
      } finally {
        host.fs.resolve = origFsResolveR12
      }
      fsFailSession.append('turn/start', { turn: 3 })
      fsFailSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R12_FSFAIL_B_TURN3 beta second note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      fsFailSession.append('turn/end', { turn: 3 })
      const beforeFsRec = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- Beta fs-recovery facts.' })
      await fire('agent/turn-stopping', { agent: fsFailAgent, turn: 3, signal: sig })
      const fsRecReqs = requests.slice(beforeFsRec).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(fsRecReqs.length, 1)
      const fsRecPrompt = JSON.stringify(fsRecReqs[0].messages)
      assert.ok(!fsRecPrompt.includes('R12_FSFAIL_A_SECRET'), 'Round 12 R12-P1-01: fs failure under B never reassigns A pending history to B')
      assert.ok(fsRecPrompt.includes('R12_FSFAIL_B_TURN2'))
      assert.ok(fsRecPrompt.includes('R12_FSFAIL_B_TURN3'))
    } finally {
      toggleSettings.workspaceMemoryRoot = savedMemRootR11
      host.sandboxPolicy.resolve = origPolR11
    }
  }

  // 16h) Round 11 R11-P2-01, R11-P2-02 & R11-P2-03:
  //      (i) Real rc.2 lifecycle ordering (`turn/start` -> `agent/turn-stopping` -> `turn/end`) across
  //          20 consecutive disabled/failed turns keeps eventAt scans O(1) BOTH during the sequence
  //          AND on recovery (no stuck cursor from trailing `turn/end`)!
  //      (ii) CWD change during an excluded fast-forwarded turn updates cached cursor cwd so a
  //           subsequent relative direct memory write is still skipped (0 extraction requests)!
  //      (iii) Independent unseen-turn guard: Turn 1 appended WITHOUT its stopping hook -> disabled
  //            Turn 2 stopping hook -> enabled Turn 3 recovers Turn 1 + Turn 3 while excluding Turn 2!
  {
    // (i) Real rc.2 ordering (`turn/start` -> `agent/turn-stopping` -> `turn/end`)
    const rc2OrderSession = await createSession(host, undefined, { meta: { cwd: workspace } })
    rc2OrderSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    sandbox.setSandboxMode(rc2OrderSession, 'workspace-write')
    const rc2OrderAgent = { session: rc2OrderSession, options: { provider: 'fake', model: 'fake' } }
    await fire('agent/created', { agent: rc2OrderAgent, signal: sig })
    const origRc2EventAt = rc2OrderSession.eventAt.bind(rc2OrderSession)
    let rc2ScansDuringExcluded = 0
    rc2OrderSession.eventAt = (s: number) => {
      rc2ScansDuringExcluded += 1
      return origRc2EventAt(s)
    }
    try {
      toggleSettings.memoryExtractionEnabled = false
      for (let tNo = 1; tNo <= 20; tNo += 1) {
        rc2OrderSession.append('turn/start', { turn: tNo })
        rc2OrderSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: `RC2_ORDER_DISABLED_${tNo} private text` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        const beforeStopScans = rc2ScansDuringExcluded
        await fire('agent/turn-stopping', { agent: rc2OrderAgent, turn: tNo, signal: sig })
        const perTurnScans = rc2ScansDuringExcluded - beforeStopScans
        assert.ok(perTurnScans <= 10, `Round 11 R11-P2-01: disabled turn ${tNo} under real rc.2 ordering scanned ${perTurnScans} events (must be O(1))`)
        rc2OrderSession.append('turn/end', { turn: tNo })
      }
      toggleSettings.memoryExtractionEnabled = true
      rc2ScansDuringExcluded = 0
      rc2OrderSession.append('turn/start', { turn: 21 })
      rc2OrderSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'RC2_ORDER_RECOVER_21 clean durable rule' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const beforeRc2Recover = requests.length
      model.queue.length = 0
      model.queue.push({ text: '- RC2 order recovery fact.' })
      await fire('agent/turn-stopping', { agent: rc2OrderAgent, turn: 21, signal: sig })
      rc2OrderSession.append('turn/end', { turn: 21 })
      assert.ok(rc2ScansDuringExcluded <= 12, `Round 11 R11-P2-01: recovery scan after 20 rc.2-ordered disabled turns stayed O(1) (${rc2ScansDuringExcluded})`)
      const rc2RecoverReqs = requests.slice(beforeRc2Recover).filter((r) => r.purpose === 'memory-extraction')
      assert.equal(rc2RecoverReqs.length, 1)
      const rc2Prompt = JSON.stringify(rc2RecoverReqs[0].messages)
      assert.ok(rc2Prompt.includes('RC2_ORDER_RECOVER_21'))
      assert.ok(!rc2Prompt.includes('RC2_ORDER_DISABLED_1'))
    } finally {
      toggleSettings.memoryExtractionEnabled = true
      rc2OrderSession.eventAt = origRc2EventAt
    }

    // (ii) R11-P2-02: Excluded fast-forward updates cached cwd from newest working-directory/change!
    const cwdWs = await temporary(t)
    const cwdSub = join(cwdWs, 'sub')
    await mkdir(cwdSub, { recursive: true })
    const cwdSession = await createSession(host, undefined, { meta: { cwd: cwdSub } })
    cwdSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    cwdSession.append('working-directory/change', { cwd: cwdSub })
    const cwdAgent = { session: cwdSession, options: { provider: 'fake', model: 'fake' } }
    const origPolCwd = host.sandboxPolicy.resolve.bind(host.sandboxPolicy)
    host.sandboxPolicy.resolve = (req: HostValue) =>
      req?.session === cwdSession
        ? { mode: 'workspace-write', workspaceRoot: cwdWs }
        : origPolCwd(req)
    try {
      await fire('agent/created', { agent: cwdAgent, signal: sig })
      // Turn 1 commits cursor with cached cwd = cwdSub.
      cwdSession.append('turn/start', { turn: 1 })
      cwdSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_CWD_TURN1 initial subdir rule' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      cwdSession.append('turn/end', { turn: 1 })
      model.queue.length = 0
      model.queue.push({ text: '- Subdir initial fact.' })
      await fire('agent/turn-stopping', { agent: cwdAgent, turn: 1, signal: sig })

      // Turn 2 is disabled and records `working-directory/change` back to `cwdWs`!
      toggleSettings.memoryExtractionEnabled = false
      cwdSession.append('turn/start', { turn: 2 })
      cwdSession.append('working-directory/change', { cwd: cwdWs })
      cwdSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_CWD_DISABLED_TURN2 moved to root' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      cwdSession.append('turn/end', { turn: 2 })
      await fire('agent/turn-stopping', { agent: cwdAgent, turn: 2, signal: sig })

      // Turn 3 re-enables extraction and writes relative `.zcode/memory/note.md` (inside cwdWs/.zcode/memory!).
      toggleSettings.memoryExtractionEnabled = true
      cwdSession.append('turn/start', { turn: 3 })
      cwdSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_CWD_TURN3 direct relative memory write' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      cwdSession.append('assistant/message', {
        turn: 3,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          source: { provider: 'fake', model: 'fake' },
          content: [{ type: 'tool-call', id: ToolCallId('w-rel-mem'), name: 'Write', arguments: JSON.stringify({ file_path: '.zcode/memory/note.md', content: 'note' }) }],
        }),
      }, { surfaceOp: 'append' })
      cwdSession.append('tool/result', {
        turn: 3,
        step: 1,
        message: createToolResultMessage({ callId: ToolCallId('w-rel-mem'), content: [{ type: 'text', text: 'ok' }], isError: false }),
      }, { surfaceOp: 'append' })
      cwdSession.append('turn/end', { turn: 3 })
      const beforeDirectRel = requests.length
      await fire('agent/turn-stopping', { agent: cwdAgent, turn: 3, signal: sig })
      assert.equal(
        requests.slice(beforeDirectRel).filter((r) => r.purpose === 'memory-extraction').length,
        0,
        'Round 11 R11-P2-02: updated cached cwd from excluded turn lets relative direct memory write skip extraction',
      )
    } finally {
      toggleSettings.memoryExtractionEnabled = true
      host.sandboxPolicy.resolve = origPolCwd
    }

    // (iii) R11-P2-03: Independent unseen-turn guard (Turn 1 has NO stopping hook -> disabled Turn 2 -> enabled Turn 3)
    const unseenSession = await createSession(host, undefined, { meta: { cwd: workspace } })
    unseenSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    sandbox.setSandboxMode(unseenSession, 'workspace-write')
    const unseenAgent = { session: unseenSession, options: { provider: 'fake', model: 'fake' } }
    await fire('agent/created', { agent: unseenAgent, signal: sig })
    unseenSession.append('turn/start', { turn: 1 })
    unseenSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_UNSEEN_TURN1 appended without stopping hook' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    unseenSession.append('turn/end', { turn: 1 })
    // Turn 2 is disabled: MUST NOT advance cursor past unseen Turn 1!
    toggleSettings.memoryExtractionEnabled = false
    unseenSession.append('turn/start', { turn: 2 })
    unseenSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_UNSEEN_DISABLED_TURN2 private secret' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    unseenSession.append('turn/end', { turn: 2 })
    await fire('agent/turn-stopping', { agent: unseenAgent, turn: 2, signal: sig })
    // Turn 3 recovers: extracts Turn 1 + Turn 3 while excluding Turn 2!
    toggleSettings.memoryExtractionEnabled = true
    unseenSession.append('turn/start', { turn: 3 })
    unseenSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R11_UNSEEN_RECOVER_TURN3 durable fact' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    unseenSession.append('turn/end', { turn: 3 })
    const beforeUnseen3 = requests.length
    model.queue.length = 0
    model.queue.push({ text: '- Unseen turn 1 and 3 facts.' })
    await fire('agent/turn-stopping', { agent: unseenAgent, turn: 3, signal: sig })
    const unseen3Reqs = requests.slice(beforeUnseen3).filter((r) => r.purpose === 'memory-extraction')
    assert.equal(unseen3Reqs.length, 1)
    const unseen3Prompt = JSON.stringify(unseen3Reqs[0].messages)
    assert.ok(unseen3Prompt.includes('R11_UNSEEN_TURN1'), 'Round 11 R11-P2-03: unseen Turn 1 survives disabled Turn 2')
    assert.ok(!unseen3Prompt.includes('R11_UNSEEN_DISABLED_TURN2'), 'Round 11 R11-P2-03: disabled Turn 2 stays excluded')
    assert.ok(unseen3Prompt.includes('R11_UNSEEN_RECOVER_TURN3'))
  }

  // 16c) Round 6 P3-02 & Round 12 R12-P2-02: Repeated failed-agent turns (`agent/error` ->
  //      `agent/turn-stopping` -> `turn/end` in real rc.2 lifecycle ordering) advance cursor
  //      directly in O(1) BOTH during the failed sequence AND on recovery!
  {
    const failSession = await createSession(host, undefined, { meta: { cwd: workspace } })
    failSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
    sandbox.setSandboxMode(failSession, 'workspace-write')
    const failAgent = { session: failSession, options: { provider: 'fake', model: 'fake' } }
    await fire('agent/created', { agent: failAgent, signal: sig })
    const origFailEventAt = failSession.eventAt.bind(failSession)
    let scannedAfterFails = 0
    failSession.eventAt = (s: number) => { scannedAfterFails += 1; return origFailEventAt(s) }
    for (let tNo = 1; tNo <= 20; tNo += 1) {
      failSession.append('turn/start', { turn: tNo })
      failSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: `FAILED_AGENT_TURN_${tNo} broken turn` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      await fire('agent/error', { agent: failAgent, turn: tNo })
      const beforeStopFail = scannedAfterFails
      await fire('agent/turn-stopping', { agent: failAgent, turn: tNo, signal: sig })
      assert.ok(scannedAfterFails - beforeStopFail <= 10, `Round 12 R12-P2-02: failed turn ${tNo} scanned ${scannedAfterFails - beforeStopFail} events (must be O(1))`)
      failSession.append('turn/end', { turn: tNo })
    }
    scannedAfterFails = 0
    failSession.append('turn/start', { turn: 21 })
    failSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'RECOVERY_TURN_21 clean durable note' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    model.queue.push({ text: '- Recovered turn 21 fact.' })
    await fire('agent/turn-stopping', { agent: failAgent, turn: 21, signal: sig })
    failSession.append('turn/end', { turn: 21 })
    const afterFailsPrompt = JSON.stringify(requests.at(-1).messages)
    assert.ok(afterFailsPrompt.includes('RECOVERY_TURN_21'))
    assert.ok(!afterFailsPrompt.includes('FAILED_AGENT_TURN_1'))
    assert.ok(scannedAfterFails <= 20, `Round 6 P3-02: recovery after 20 failed turns must stay O(1) (scanned ${scannedAfterFails})`)
  }

  // 17) Round 3 P3-02: Caching confirmed cwd alongside transactional cursor prevents quadratic rescanning!
  const longSession = await createSession(host, undefined, { meta: { cwd: workspace } })
  longSession.append('request/header', { header: { config: { provider: 'fake', model: 'fake' } }, reason: 'initial' })
  longSession.append('working-directory/change', { cwd: workspace })
  sandbox.setSandboxMode(longSession, 'workspace-write')
  const longAgent = { session: longSession, options: { provider: 'fake', model: 'fake' } }
  await fire('agent/created', { agent: longAgent, signal: sig })
  const origEventAt = longSession.eventAt.bind(longSession)
  let eventAtCalls = 0
  longSession.eventAt = (seq: number) => {
    eventAtCalls += 1
    return origEventAt(seq)
  }
  for (let tNo = 1; tNo <= 8; tNo += 1) {
    longSession.append('turn/start', { turn: tNo })
    longSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: `LONG_SESSION_TURN_${tNo} durable preference note` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    longSession.append('turn/end', { turn: tNo })
    eventAtCalls = 0
    model.queue.push({ text: `- Long session fact ${tNo}.` })
    await fire('agent/turn-stopping', { agent: longAgent, turn: tNo, signal: sig })
    if (tNo >= 2) {
      assert.ok(eventAtCalls <= 6, `Round 3 P3-02: turn ${tNo} scanned ${eventAtCalls} events (must be O(1) without rescanning committed prefix)`)
    }
  }
})
