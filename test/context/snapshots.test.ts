/**
 * Prove prompt composition and the per-session snapshot: a complete persona
 * replaces every assembled section, sections keep a stable order, the
 * snapshot survives later input changes, and a fork inherits the parent copy.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionId, checkSessionLog } from '@deepseek-ai/dsh-session'
import { Session, appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { native, mountSessions } from '../fixtures/native-host.ts'
import { assembleSections, snapshotOf, snapshotSections } from '../../src/context/prompt.ts'
import {
  clearPromptSnapshot,
  copyPromptSnapshot,
  getPromptSnapshot,
  persistPromptSnapshot,
  PROMPT_SNAPSHOT_EVENT,
  replayPromptSnapshot,
} from '../../src/context/snapshots.ts'
import type { PromptSection } from '../../src/context/types.ts'

let nextSession = 0

function section(name: string, order: number, text: string): PromptSection {
  return { name, text, order, cacheHint: 'stable' }
}

const { Context } = await native('cordis')
const { ArraySessionData } = await native('dsh-session-data')
const sharedHost = new Context()
await mountSessions(sharedHost)

/** An independent host session that accepts plugin records without store lifecycle setup. */
function fakeSession(events: readonly unknown[] = []) {
  nextSession += 1
  const sid = SessionId(`snapshot-test-${nextSession}`)
  const hasEvents = events.length > 0
  const data = new ArraySessionData(
    checkSessionLog(sid, undefined, hasEvents ? (events as any) : undefined, undefined, 'snapshot'),
    sharedHost.sessionData,
  )
  return Session.fromData(data, { mode: hasEvents ? 'restore' : 'create' })
}

test('a complete persona replaces every assembled section', () => {
  const sections = assembleSections({
    persona: { name: 'persona', text: 'zcode', cacheHint: 'stable', complete: true },
    skills: [section('skills', 300, 'skills')],
    runtimeFacts: [section('facts', 400, 'facts')],
  })
  assert.deepEqual(
    sections.map((item) => item.name),
    ['persona'],
  )
})

test('an incomplete persona keeps the other sections in order', () => {
  const sections = assembleSections({
    persona: { name: 'persona', text: 'zcode', cacheHint: 'stable', complete: false },
    projectInstructions: [section('instructions', 200, 'rules')],
    toolSections: [section('tools', 500, 'tools')],
  })
  assert.deepEqual(
    sections.map((item) => item.name),
    ['persona', 'instructions', 'tools'],
  )
})

test('the fingerprint is stable for identical sections and changes with content', () => {
  const first = snapshotOf([section('persona', 100, 'a')], { provider: 'p', model: 'm' })
  const same = snapshotOf([section('persona', 100, 'a')], { provider: 'p', model: 'm' })
  const changed = snapshotOf([section('persona', 100, 'b')], { provider: 'p', model: 'm' })
  assert.equal(first.snapshotFingerprint, same.snapshotFingerprint)
  assert.notEqual(first.snapshotFingerprint, changed.snapshotFingerprint)
  assert.equal(first.model?.model, 'm')
})

test('a persisted snapshot wins over current sections and is immutable', () => {
  const scope = fakeSession()
  const stored = persistPromptSnapshot(scope, snapshotOf([section('persona', 100, 'old')]))
  assert.deepEqual(getPromptSnapshot(scope), stored)

  const second = persistPromptSnapshot(scope, snapshotOf([section('persona', 100, 'new')]))
  assert.deepEqual(second, stored, 'a second persist for the same model keeps the first snapshot')

  const current = [section('persona', 100, 'new')]
  assert.deepEqual(
    snapshotSections(current, stored).map((item) => item.text),
    ['old'],
  )
  assert.equal(Object.isFrozen(stored.sections[0]), true)
})

test('a snapshot survives a session reload by replaying the recorded event', () => {
  const original = fakeSession()
  const stored = persistPromptSnapshot(original, snapshotOf([section('persona', 100, 'kept')]))

  // A reloaded session has the same event log and a fresh object identity.
  const reloaded = { snapshotEvents: () => original.snapshotEvents() }
  assert.deepEqual(getPromptSnapshot(reloaded), stored)
  assert.equal(replayPromptSnapshot(reloaded)?.snapshotFingerprint, stored.snapshotFingerprint)
})

test('snapshot persistence uses an ignorable namespaced plugin record', () => {
  const session = fakeSession()
  persistPromptSnapshot(session, snapshotOf([section('persona', 100, 'kept')]))
  const event = session.ownEvents()[0] as unknown as { type?: string; ignorable?: boolean }
  assert.equal(event?.type, PROMPT_SNAPSHOT_EVENT)
  assert.equal(event?.ignorable, true)
})

test('a host session can replay the namespaced snapshot record', () => {
  const original = fakeSession()
  const stored = persistPromptSnapshot(original, snapshotOf([section('persona', 100, 'kept')]))
  const replayed = fakeSession(original.snapshotEvents())
  assert.deepEqual(replayPromptSnapshot(replayed), stored)
})

test('legacy snapshot events remain readable when already available', () => {
  const stored = snapshotOf([section('persona', 100, 'legacy')])
  const legacy = {
    snapshotEvents: () => [{ type: 'zcode/prompt-snapshot', data: { snapshot: stored } }],
  }
  assert.equal(replayPromptSnapshot(legacy), stored)
})

test('a different model replaces the snapshot', () => {
  const scope = fakeSession()
  const first = persistPromptSnapshot(
    scope,
    snapshotOf([section('persona', 100, 'old')], { provider: 'p', model: 'm1' }),
  )
  const second = persistPromptSnapshot(
    scope,
    snapshotOf([section('persona', 100, 'new')], { provider: 'p', model: 'm2' }),
  )
  assert.notEqual(second.snapshotFingerprint, first.snapshotFingerprint)
  assert.equal(getPromptSnapshot(scope)?.model?.model, 'm2')
})

test('a successful compaction clears the snapshot and a fork copies it', () => {
  const parent = fakeSession()
  const child = fakeSession()
  const stored = persistPromptSnapshot(parent, snapshotOf([section('persona', 100, 'parent')]))
  copyPromptSnapshot(parent, child)
  assert.deepEqual(getPromptSnapshot(child), stored)

  clearPromptSnapshot(parent)
  assert.equal(getPromptSnapshot(parent), undefined)
  assert.deepEqual(getPromptSnapshot(child), stored, 'the child keeps its own copy')
  assert.equal(getPromptSnapshot({ snapshotEvents: () => parent.snapshotEvents() }), undefined)
})

test('clearing a snapshot via session immediately invalidates agent reads', () => {
  const session = fakeSession()
  const agent = { session }
  const stored = persistPromptSnapshot(agent, snapshotOf([section('persona', 100, 'live')]))
  assert.deepEqual(getPromptSnapshot(agent), stored)
  assert.deepEqual(getPromptSnapshot(session), stored)

  assert.equal(clearPromptSnapshot(session), true)
  assert.equal(getPromptSnapshot(session), undefined)
  assert.equal(getPromptSnapshot(agent), undefined, 'agent must not read stale snapshot after session clear')
})

test('malformed snapshot records with model: null are ignored instead of throwing', () => {
  const corrupted = {
    snapshotEvents: () => [
      {
        type: PROMPT_SNAPSHOT_EVENT,
        data: { snapshot: { snapshotFingerprint: 'bad', sections: [], model: null } },
      },
    ],
  }
  assert.doesNotThrow(() => replayPromptSnapshot(corrupted))
  assert.equal(replayPromptSnapshot(corrupted), undefined)
})

test('incremental seq cache avoids full event replay when session seq is unchanged', () => {
  const session = fakeSession()
  let fullScans = 0
  const originalSnapshotEvents = session.snapshotEvents.bind(session)
  session.snapshotEvents = ((...args: Parameters<typeof originalSnapshotEvents>) => {
    fullScans += 1
    return originalSnapshotEvents(...args)
  }) as typeof session.snapshotEvents

  const snapA = snapshotOf([section('persona', 100, 'a')], { provider: 'p', model: 'm1' })
  persistPromptSnapshot(session, snapA)
  const scansAfterPersist = fullScans
  assert.deepEqual(getPromptSnapshot(session), snapA)
  assert.deepEqual(getPromptSnapshot(session), snapA)
  assert.equal(fullScans, scansAfterPersist, 'repeated reads at the same seq must not re-scan snapshotEvents')

  const snapB = snapshotOf([section('persona', 100, 'b')], { provider: 'p', model: 'm2' })
  appendPluginRecord(session, PROMPT_SNAPSHOT_EVENT, { snapshot: snapB })
  assert.deepEqual(getPromptSnapshot(session), snapB)
  assert.equal(fullScans, scansAfterPersist, 'incremental scan reads only newly appended events via eventAt')

  // Direct replayPromptSnapshot also uses the seq cache without scanning twice.
  const fresh = fakeSession()
  persistPromptSnapshot(fresh, snapA)
  let replayScans = 0
  const reloadTarget = {
    get seq() { return fresh.seq },
    eventAt: (index: number) => fresh.eventAt(index as any),
    snapshotEvents: () => {
      replayScans += 1
      return fresh.snapshotEvents()
    },
  }
  assert.deepEqual(replayPromptSnapshot(reloadTarget), snapA)
  assert.equal(replayScans, 1, 'initial replayPromptSnapshot scans snapshotEvents once, not twice')
  assert.deepEqual(replayPromptSnapshot(reloadTarget), snapA)
  assert.equal(replayScans, 1, 'cached replayPromptSnapshot avoids rescanning snapshotEvents')
})
