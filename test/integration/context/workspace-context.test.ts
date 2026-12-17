/**
 * Regression proofs for the two workspace-context fixes:
 *
 * 1. A resumed pre-step injects the workspace context recorded in the
 *    persisted `zcode/prompt-snapshot`, not freshly recomputed text.
 * 2. The memory read stays rooted at `sandboxPolicy.workspaceRoot` after the
 *    mutable working directory changes, and a configured root that escapes the
 *    workspace is rejected instead of read.
 */
import assert from 'node:assert/strict'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { native, mount, mountSessions, createSession, temporary } from '../../fixtures/native-host.ts'
import type { HostValue } from '../../fixtures/native-host.ts'
import { createFakeModel } from '../../fixtures/fake-model.ts'
import * as context from '../../../src/context/index.ts'

const { Context } = await native('cordis')
const { LlmRuntime } = await native('dsh-llm')
const { TokenMeter } = await native('dsh-token-meter')
const { SystemPrompt } = await native('dsh-system-prompt')
const { LocalFileSystem } = await native('dsh-fs-local')
const { WorkingDirectoryService } = await native('dsh-working-directory')
const { SessionProjectionRegistry } = await native('dsh-session-projection')
const sandbox = await native('dsh-sandbox-policy')
const SandboxPolicyService = sandbox.default ?? sandbox.SandboxPolicyService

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
  const { model } = createFakeModel()
  host.llm.registerAdapter(['fake'], model)
  await mount(host, context, {})
  if (settings) host.provide('zcodeSettings', { context: () => settings })

  const workspace = await temporary(t)
  const outside = await temporary(t)
  const session = await createSession(host, undefined, { meta: { cwd: workspace } })
  session.append('request/header', {
    header: { config: { provider: 'fake', model: 'fake' } },
    reason: 'initial',
  })
  session.append('working-directory/change', { cwd: workspace })
  const agent = {
    session,
    options: { provider: 'fake', model: 'fake' },
    ctx: { fiber: { assertActive() {} } },
  }
  return { host, session, agent, workspace, outside }
}

/** Run the real pre-step waterfall and return the injected reminder text. */
async function preStep(
  host: HostValue,
  agent: HostValue,
  modelSelection?: { provider: string; model: string },
): Promise<string> {
  const decision = await host.waterfall(
    'agent/pre-step',
    { agent, signal: new AbortController().signal, ...(modelSelection ? { modelSelection } : {}) },
    async () => ({ kind: 'enter', messages: [] }),
  )
  return (decision.messages ?? [])
    .map((message: HostValue) =>
      (message.content ?? [])
        .filter((block: HostValue) => block.type === 'text')
        .map((block: HostValue) => block.text)
        .join('\n'),
    )
    .join('\n')
}

test('pre-step reuses persisted snapshot when files are unchanged and invalidates on edits', async (t) => {
  const { host, session, agent, workspace } = await setup(t)
  await writeFile(join(workspace, 'AGENTS.md'), 'rule one: keep the changelog\n', 'utf8')

  const first = await preStep(host, agent)
  assert.match(first, /rule one/, 'the first pre-step did not inject the instruction')
  const snapshotRecords = session
    .snapshotEvents()
    .filter((event: HostValue) => event.type === context.PROMPT_SNAPSHOT_EVENT)
  assert.equal(snapshotRecords.length, 1, 'the first pre-step persisted no prompt snapshot record')
  assert.equal(snapshotRecords[0].ignorable, true, 'the prompt snapshot record is not replay-safe')

  // Unchanged files on disk reuse the cached snapshot without writing another record.
  const unchanged = await preStep(host, agent)
  assert.match(unchanged, /rule one/)
  const afterUnchanged = session
    .snapshotEvents()
    .filter((event: HostValue) => event.type === context.PROMPT_SNAPSHOT_EVENT)
  assert.equal(afterUnchanged.length, 1, 'unchanged files reuse the persisted prompt snapshot')

  // Same-size edit on disk invalidates the discovery-backed snapshot via stat.version.
  await new Promise(resolve => setTimeout(resolve, 25))
  await writeFile(join(workspace, 'AGENTS.md'), 'rule two: keep the changelog\n', 'utf8')
  const refreshed = await preStep(host, agent)

  assert.match(refreshed, /rule two/, 'an edited instruction file invalidates the snapshot')
  assert.doesNotMatch(refreshed, /rule one/, 'stale instruction content must not persist after edit')
})

test('the memory read stays rooted at the policy workspace root after a cwd change', async (t) => {
  const { host, agent, workspace, outside } = await setup(t)
  await writeFile(join(workspace, 'AGENTS.md'), 'rule one\n', 'utf8')
  await mkdir(join(workspace, '.zcode/memory'), { recursive: true })
  await mkdir(join(outside, '.zcode/memory'), { recursive: true })
  await writeFile(join(workspace, '.zcode/memory/MEMORY.md'), 'rooted memory body\n', 'utf8')
  await writeFile(join(outside, '.zcode/memory/MEMORY.md'), 'outside memory body\n', 'utf8')

  // Pin the host policy workspace root to `workspace` while mutable cwd moves outside.
  const origResolve = host.sandboxPolicy.resolve.bind(host.sandboxPolicy)
  host.sandboxPolicy.resolve = (req: HostValue) => ({ ...origResolve(req), workspaceRoot: workspace })

  // A Bash cd moves the mutable working directory outside the workspace.
  agent.session.append('working-directory/change', { cwd: outside })
  const text = await preStep(host, agent)

  assert.match(text, /rooted memory body/, 'the memory index was not read from the workspace root')
  assert.doesNotMatch(text, /outside memory body/, 'the memory index followed the mutable cwd')
})

test('a configured memory root that escapes the workspace is never read', async (t) => {
  const { host, agent, workspace, outside } = await setup(t, {
    headless: false,
    memoryEnabled: true,
    memoryExtractionEnabled: true,
    compactionEnabled: true,
    microcompactionEnabled: false,
    compactionThreshold: 0.9,
    microcompactionThreshold: 0.7,
    memoryMaxBytes: 32 * 1024,
    workspaceMemoryRoot: '../outside/.zcode/memory',
  })
  await writeFile(join(workspace, 'AGENTS.md'), 'rule one\n', 'utf8')
  await mkdir(join(outside, '.zcode/memory'), { recursive: true })
  await writeFile(join(outside, '.zcode/memory/MEMORY.md'), 'escaped memory body\n', 'utf8')

  // Rejecting the root may surface as a thrown error or as a skipped read.
  // Either is acceptable; reading the escaped file is not.
  let text = ''
  let rejection: unknown
  try {
    text = await preStep(host, agent)
  } catch (error) {
    rejection = error
  }
  assert.doesNotMatch(text, /escaped memory body/, 'an escaping memory root was read')
  if (rejection !== undefined) {
    assert.match(String(rejection), /inside the project working directory/)
  }
})

test('first pre-step after a model switch uses payload.modelSelection and workspace/memory changes invalidate snapshot', async (t) => {
  const settingsState = {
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
  const { host, agent, workspace } = await setup(t, settingsState)
  await writeFile(join(workspace, 'AGENTS.md'), 'version-one\n', 'utf8')
  await mkdir(join(workspace, '.zcode/memory'), { recursive: true })
  await writeFile(join(workspace, '.zcode/memory/MEMORY.md'), 'memory-one\n', 'utf8')

  const first = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(first, /version-one/)
  assert.match(first, /memory-one/)

  // Switch model via payload.modelSelection while historical request/header still names fake/fake.
  await writeFile(join(workspace, 'AGENTS.md'), 'version-two\n', 'utf8')
  const switched = await preStep(host, agent, { provider: 'fake', model: 'fake-v2' })
  assert.match(switched, /version-two/, 'first step after model switch must not reuse stale model snapshot')

  // Toggling memoryEnabled off for the same model must invalidate cached memory text.
  settingsState.memoryEnabled = false
  const noMemory = await preStep(host, agent, { provider: 'fake', model: 'fake-v2' })
  assert.match(noMemory, /version-two/)
  assert.doesNotMatch(noMemory, /memory-one/, 'disabling memory must invalidate cached workspace snapshot')

  // Once the reminder is already in the visible session messages, pre-step does not duplicate it.
  const { createUserMessage } = await native('dsh-llm')
  agent.session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: noMemory }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
  const deduped = await preStep(host, agent, { provider: 'fake', model: 'fake-v2' })
  assert.equal(deduped, '', 'already-visible workspace reminder must not be duplicated on every step')

  // Switching memory root A -> B -> A must re-inject A even though A appeared earlier in history.
  settingsState.memoryEnabled = true
  await mkdir(join(workspace, '.zcode/memory-b'), { recursive: true })
  await writeFile(join(workspace, '.zcode/memory-b/MEMORY.md'), 'memory-beta\n', 'utf8')
  const memA = await preStep(host, agent, { provider: 'fake', model: 'fake-v2' })
  assert.match(memA, /memory-one/)
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: memA }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  settingsState.workspaceMemoryRoot = '.zcode/memory-b'
  const memB = await preStep(host, agent, { provider: 'fake', model: 'fake-v2' })
  assert.match(memB, /memory-beta/)
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: memB }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  settingsState.workspaceMemoryRoot = '.zcode/memory'
  const memAAgain = await preStep(host, agent, { provider: 'fake', model: 'fake-v2' })
  assert.match(memAAgain, /memory-one/, 'A -> B -> A switch must re-inject A as the latest active context')
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: memAAgain }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  // An unrelated <system-reminder> mentioning MEMORY.md must not be treated as a workspace reminder.
  agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '<system-reminder>\nThe file MEMORY.md was modified externally.\n</system-reminder>' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const stillDeduped = await preStep(host, agent, { provider: 'fake', model: 'fake-v2' })
  assert.equal(stillDeduped, '', 'unrelated system-reminder must not trigger duplicate workspace injection')
})

test('P1-10: disabling memory or deleting AGENTS.md emits explicit revocation even while # Environment stays present', async (t) => {
  const settingsState = {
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
  const { host, agent, workspace } = await setup(t, settingsState)
  const { createUserMessage } = await native('dsh-llm')
  const agentsPath = join(workspace, 'AGENTS.md')
  await writeFile(agentsPath, 'active-rule-1\n', 'utf8')
  await mkdir(join(workspace, '.zcode/memory'), { recursive: true })
  await writeFile(join(workspace, '.zcode/memory/MEMORY.md'), 'active-memory-1\n', 'utf8')

  const first = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(first, /active-rule-1/)
  assert.match(first, /active-memory-1/)
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: first }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  // 1) Partial removal: disable memory while AGENTS.md and # Environment remain -> explicit memory revocation!
  settingsState.memoryEnabled = false
  const memoryRemoved = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(memoryRemoved, /# Environment/)
  assert.match(memoryRemoved, /active-rule-1/)
  assert.doesNotMatch(memoryRemoved, /active-memory-1/)
  assert.match(memoryRemoved, /previously provided project memory no longer applies/i)
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: memoryRemoved }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  // Subsequent unchanged step must NOT re-emit a duplicate reminder.
  assert.equal(await preStep(host, agent, { provider: 'fake', model: 'fake' }), '')

  // 2) Delete last AGENTS.md while # Environment stays -> explicit instruction revocation!
  await unlink(agentsPath)
  const instructionsRemoved = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(instructionsRemoved, /# Environment/)
  assert.doesNotMatch(instructionsRemoved, /active-rule-1/)
  assert.match(instructionsRemoved, /previously provided workspace instructions no longer apply/i)
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: instructionsRemoved }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  // Subsequent unchanged step must NOT re-emit a duplicate reminder.
  assert.equal(await preStep(host, agent, { provider: 'fake', model: 'fake' }), '')
})

test('P2-09: legacy pre-upgrade workspace reminder without source tag emits explicit memory revocation when memory is disabled', async (t) => {
  const settingsState = {
    headless: false,
    memoryEnabled: false,
    memoryExtractionEnabled: true,
    compactionEnabled: true,
    microcompactionEnabled: false,
    compactionThreshold: 0.9,
    microcompactionThreshold: 0.7,
    memoryMaxBytes: 32 * 1024,
    workspaceMemoryRoot: '.zcode/memory',
  }
  const { host, agent, workspace } = await setup(t, settingsState)
  const { createUserMessage } = await native('dsh-llm')

  // Simulate a persisted pre-upgrade workspace reminder lacking `<!-- zcode:sources ... -->`
  // that used the previous `Project memory index for <root>:` renderer framing.
  const legacyReminder = [
    '<system-reminder>',
    '<!-- zcode:workspace-context -->',
    `Project memory index for ${join(workspace, '.zcode/memory')}:`,
    '',
    '- legacy remembered fact',
    '</system-reminder>',
  ].join('\n')
  agent.session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: legacyReminder }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )

  const revoked = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(revoked, /# Environment/, 'environment section remains present')
  assert.match(revoked, /previously provided project memory no longer applies/i, 'legacy memory reminder must trigger explicit memory revocation')
  assert.doesNotMatch(revoked, /legacy remembered fact/)
})

test('P2-08 / Round 5 P2-05: exact complete revocation suffix at EOF of AGENTS.md (no trailing memory) dedupes and detects suffix removal', async (t) => {
  const settingsState = {
    headless: false,
    memoryEnabled: false,
    memoryExtractionEnabled: true,
    compactionEnabled: true,
    microcompactionEnabled: false,
    compactionThreshold: 0.9,
    microcompactionThreshold: 0.7,
    memoryMaxBytes: 32 * 1024,
    workspaceMemoryRoot: '.zcode/memory',
  }
  const { host, agent, workspace } = await setup(t, settingsState)
  const { createUserMessage } = await native('dsh-llm')
  const exactRevocationSuffix = '\n<!-- zcode:workspace-revocation -->\nThe previously provided project memory no longer applies.'
  const baseAgentsBody = 'Documenting exact reminder format:'
  const agentsPath = join(workspace, 'AGENTS.md')
  await writeFile(agentsPath, `${baseAgentsBody}${exactRevocationSuffix}`, 'utf8')

  const first = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(first, /revoked=0 -->/)
  // Confirm the literal revocation notice is genuinely the FINAL text of the assembled core body!
  assert.ok(
    first.endsWith(`${exactRevocationSuffix}\n</system-reminder>`),
    'Round 5 P2-05: literal complete revocation suffix terminates core body with no trailing memory',
  )
  agent.session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text: first }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )

  // Unchanged workspace MUST dedupe cleanly even when AGENTS.md literally ends with the exact revocation suffix!
  const second = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.equal(second, '', 'Round 5 P2-05: literal complete revocation suffix at EOF must not trigger duplicate injection')

  // Removing ONLY the literal suffix from AGENTS.md MUST inject a fresh reminder (proving `revoked=0` did NOT strip it!).
  await writeFile(agentsPath, baseAgentsBody, 'utf8')
  const afterRemoval = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(afterRemoval, /Documenting exact reminder format:/, 'Round 5 P2-05: removing literal suffix produces fresh reminder')
  assert.doesNotMatch(afterRemoval, /<!-- zcode:workspace-revocation -->/)
})

test('Round 5 P2-09 & P2-10: live host-backed instruction discovery (private-first, nearest wins, git-root stop, memory CRUD) and scope-accurate revocation', async (t) => {
  const outerRoot = await temporary(t)
  const fakeHome = join(outerRoot, 'home')
  const repoRoot = join(outerRoot, 'repo')
  const nestedCwd = join(repoRoot, 'packages', 'app')
  await mkdir(join(fakeHome, '.zcode'), { recursive: true })
  await mkdir(join(repoRoot, '.git'), { recursive: true })
  await mkdir(nestedCwd, { recursive: true })
  await mkdir(join(repoRoot, '.zcode', 'memory'), { recursive: true })

  // Place an instruction file ABOVE the git root (must be excluded!), plus private, repo-root, and nested files.
  await writeFile(join(outerRoot, 'AGENTS.md'), 'ABOVE_GIT_ROOT_EXCLUDED\n', 'utf8')
  const userAgents = join(fakeHome, '.zcode', 'AGENTS.md')
  const rootAgents = join(repoRoot, 'AGENTS.md')
  const nestedAgents = join(nestedCwd, 'AGENTS.md')
  const memIndex = join(repoRoot, '.zcode', 'memory', 'MEMORY.md')
  await writeFile(userAgents, 'PRIVATE_USER_RULE\n', 'utf8')
  await writeFile(rootAgents, 'REPO_ROOT_RULE\n', 'utf8')
  await writeFile(nestedAgents, 'NESTED_OVERRIDE_RULE\n', 'utf8')
  await writeFile(memIndex, 'MEMORY_V1\n', 'utf8')

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = fakeHome
  process.env.USERPROFILE = fakeHome
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUserProfile
  })

  const { createUserMessage } = await native('dsh-llm')
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, LlmRuntime)
  await mount(host, TokenMeter)
  await mount(host, SystemPrompt)
  await mount(host, LocalFileSystem, { cwd: repoRoot })
  await mount(host, WorkingDirectoryService, { defaultDirectory: nestedCwd })
  await mount(host, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: repoRoot })
  const origResolve = host.sandboxPolicy.resolve.bind(host.sandboxPolicy)
  host.sandboxPolicy.resolve = (req: HostValue) => ({ ...origResolve(req), workspaceRoot: repoRoot })
  await mount(host, context, {})

  const session = await createSession(host, undefined, { meta: { cwd: nestedCwd } })
  session.append('working-directory/change', { cwd: nestedCwd })
  const agent = { id: session.id, session, options: { provider: 'fake', model: 'fake' }, ctx: { fiber: { assertActive() {} } } }

  // 1) Private-first ordering, nearest nested workspace file wins, above-git-root excluded!
  const step1 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.ok(step1.indexOf('PRIVATE_USER_RULE') >= 0 && step1.indexOf('NESTED_OVERRIDE_RULE') > step1.indexOf('PRIVATE_USER_RULE'), 'P2-10: private precedes workspace')
  assert.doesNotMatch(step1, /REPO_ROOT_RULE/, 'P2-10: nearest nested AGENTS.md wins over repo root')
  assert.doesNotMatch(step1, /ABOVE_GIT_ROOT_EXCLUDED/, 'P2-10: discovery stops at .git root')
  assert.match(step1, /MEMORY_V1/)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step1 }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  // 2) Delete nested override -> falls back immediately to repo-root AGENTS.md!
  await unlink(nestedAgents)
  const step2 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(step2, /PRIVATE_USER_RULE/)
  assert.match(step2, /REPO_ROOT_RULE/, 'P2-10: deleting nested override falls back to repo-root AGENTS.md')
  assert.doesNotMatch(step2, /NESTED_OVERRIDE_RULE/)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step2 }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  // 3) Same-size memory replacement invalidates snapshot via stat.version!
  await writeFile(memIndex, 'MEMORY_V2\n', 'utf8')
  const step3 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(step3, /MEMORY_V2/, 'P2-10: same-size MEMORY.md replacement invalidates snapshot')
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step3 }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  // 4) Round 5 P2-09: Removing PRIVATE user instructions while workspace instructions remain
  //    MUST revoke "private user instructions" specifically (NOT "workspace instructions"!).
  await unlink(userAgents)
  const step4 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(step4, /The previously provided private user instructions no longer apply\./, 'Round 5 P2-09: private removal names private user instructions')
  assert.doesNotMatch(step4, /previously provided workspace instructions no longer apply/i)
  assert.match(step4, /REPO_ROOT_RULE/)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step4 }], source: { kind: 'user' } }), { surfaceOp: 'append' })

  // 5) Restore private instructions, then remove workspace instructions + memory together!
  await writeFile(userAgents, 'PRIVATE_USER_RULE_2\n', 'utf8')
  const step5 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step5 }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  await unlink(rootAgents)
  await unlink(memIndex)
  const step6 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(step6, /The previously provided workspace instructions and project memory no longer apply\./)
  assert.match(step6, /PRIVATE_USER_RULE_2/)
  // Round 6 P2-04: With ALL in-repository AGENTS.md files removed, explicitly verify discovery
  // stops at `.git` root and NEVER surfaces `ABOVE_GIT_ROOT_EXCLUDED`!
  assert.doesNotMatch(step6, /ABOVE_GIT_ROOT_EXCLUDED/, 'Round 6 P2-04: above-git-root AGENTS.md stays excluded even when no in-repo AGENTS.md exists')
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step6 }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  assert.equal(await preStep(host, agent, { provider: 'fake', model: 'fake' }), '')

  // 6) Round 6 P2-04: After caching the memory-absent state, creating `MEMORY.md` immediately
  //    invalidates the cached snapshot on the next unchanged-model, unchanged-cwd pre-step!
  await writeFile(memIndex, 'MEMORY_CREATED_AFTER_ABSENT\n', 'utf8')
  const step7 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(step7, /MEMORY_CREATED_AFTER_ABSENT/, 'Round 6 P2-04: creating MEMORY.md after cached absence surfaces immediately')
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step7 }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  assert.equal(await preStep(host, agent, { provider: 'fake', model: 'fake' }), '')

  // 7) Round 6 P2-04: Remove private user instructions + project memory together (while workspace absent)!
  await unlink(userAgents)
  await unlink(memIndex)
  const step8 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(step8, /The previously provided private user instructions and project memory no longer apply\./, 'Round 6 P2-04: private + memory revocation wording')
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step8 }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  assert.equal(await preStep(host, agent, { provider: 'fake', model: 'fake' }), '')

  // 8) Round 6 P2-04: Restore BOTH private + workspace instructions (no memory), then remove BOTH together!
  await writeFile(userAgents, 'PRIVATE_BOTH\n', 'utf8')
  await writeFile(rootAgents, 'WORKSPACE_BOTH\n', 'utf8')
  const step9 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(step9, /PRIVATE_BOTH/)
  assert.match(step9, /WORKSPACE_BOTH/)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step9 }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  await unlink(userAgents)
  await unlink(rootAgents)
  const step10 = await preStep(host, agent, { provider: 'fake', model: 'fake' })
  assert.match(step10, /The previously provided private user instructions and workspace instructions no longer apply\./, 'Round 6 P2-04: both instruction scopes revocation wording')
  assert.doesNotMatch(step10, /ABOVE_GIT_ROOT_EXCLUDED/)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: step10 }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  assert.equal(await preStep(host, agent, { provider: 'fake', model: 'fake' }), '')
})
