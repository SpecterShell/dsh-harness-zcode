/** Stores prompt snapshots in session events with a process-local cache for live scopes. */

import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import { appendPluginRecord, pluginRecordOf } from "@deepseek-ai/dsh-session-store";

import type { PromptSnapshot } from "./types.ts";

export const PROMPT_SNAPSHOT_EVENT =
  "plugin:spectershell/dsh-harness-zcode/prompt-snapshot";
const LEGACY_PROMPT_SNAPSHOT_EVENT = "zcode/prompt-snapshot";

interface PromptSnapshotRecord {
  readonly snapshot?: PromptSnapshot;
  readonly cleared?: boolean;
}

declare module "@deepseek-ai/dsh-session" {
  interface PluginRecordMap {
    "plugin:spectershell/dsh-harness-zcode/prompt-snapshot": PromptSnapshotRecord;
  }
}

interface SnapshotEvent {
  readonly type?: string;
  readonly data?: unknown;
}

interface SnapshotSession {
  readonly seq?: number;
  eventAt?(seq: number): SnapshotEvent | undefined;
  ownEvents?(): Iterable<SnapshotEvent>;
  snapshotEvents?(): Iterable<SnapshotEvent>;
}

interface SnapshotCacheEntry {
  seq: number;
  hasEvent: boolean;
  snapshot: PromptSnapshot | undefined;
  incremental: boolean;
}

/**
 * Per-session cache keyed strictly by `sessionOf(scope)` so clearing via either
 * the session or an agent immediately invalidates every handle sharing it.
 */
const cache = new WeakMap<object, SnapshotCacheEntry>();

function applyRecord(
  current: { hasEvent: boolean; snapshot: PromptSnapshot | undefined },
  event: SnapshotEvent | undefined,
): void {
  if (!event) return;
  const data = promptSnapshotRecordOf(event);
  if (!data) return;
  current.hasEvent = true;
  if (data.cleared) current.snapshot = undefined;
  else if (data.snapshot) current.snapshot = data.snapshot;
}

function scanSnapshotState(session: object & SnapshotSession): { hasEvent: boolean; snapshot: PromptSnapshot | undefined } {
  const hasSeq = typeof session.seq === "number" && typeof session.eventAt === "function";
  const existing = cache.get(session);
  if (hasSeq && existing?.incremental) {
    if (session.seq === existing.seq) {
      return { hasEvent: existing.hasEvent, snapshot: existing.snapshot };
    }
    if (session.seq > existing.seq) {
      const next = { hasEvent: existing.hasEvent, snapshot: existing.snapshot };
      for (let index = existing.seq; index < session.seq; index += 1) {
        applyRecord(next, session.eventAt!(index));
      }
      existing.seq = session.seq;
      existing.hasEvent = next.hasEvent;
      existing.snapshot = next.snapshot;
      return next;
    }
  }

  const events = session.snapshotEvents?.() ?? session.ownEvents?.();
  if (!events) {
    return existing ? { hasEvent: existing.hasEvent, snapshot: existing.snapshot } : { hasEvent: false, snapshot: undefined };
  }
  const state = { hasEvent: false, snapshot: undefined as PromptSnapshot | undefined };
  for (const event of events) {
    applyRecord(state, event);
  }
  if (hasSeq) {
    cache.set(session, {
      seq: session.seq!,
      hasEvent: state.hasEvent,
      snapshot: state.snapshot,
      incremental: true,
    });
  }
  return state;
}

/**
 * Checks replayed events (incrementally cached by session seq) before consulting
 * the in-memory fallback for eventless test sessions. An explicit clear event
 * never falls back to stale memory.
 * @param scope - Session or agent carrying a session.
 */
export function getPromptSnapshot(scope: object): PromptSnapshot | undefined {
  const session = sessionOf(scope);
  const state = scanSnapshotState(session);
  if (state.hasEvent) return state.snapshot;
  const cached = cache.get(session);
  return cached?.snapshot;
}

/**
 * Reuses the recorded snapshot for the same provider and model, even if live sections changed.
 * @param scope - Session or agent receiving the snapshot.
 * @param snapshot - Newly assembled prompt and model identity.
 */
export function persistPromptSnapshot(scope: object, snapshot: PromptSnapshot): PromptSnapshot {
  const session = sessionOf(scope);
  const existing = getPromptSnapshot(session);
  if (
    existing &&
    existing.model?.provider === snapshot.model?.provider &&
    existing.model?.model === snapshot.model?.model &&
    (snapshot.contextKey === undefined || existing.contextKey === snapshot.contextKey)
  ) {
    return existing;
  }
  appendPluginRecord(session as unknown as Session, PROMPT_SNAPSHOT_EVENT, { snapshot });
  const hasSeq = typeof session.seq === "number" && typeof session.eventAt === "function";
  cache.set(session, {
    seq: hasSeq ? session.seq! : 0,
    hasEvent: true,
    snapshot,
    incremental: hasSeq,
  });
  return snapshot;
}

/**
 * Records a clear event when supported and invalidates the session cache.
 * @param scope - Session or agent whose snapshot should be cleared.
 */
export function clearPromptSnapshot(scope: object): boolean {
  const session = sessionOf(scope);
  const existed = getPromptSnapshot(session) !== undefined;
  appendPluginRecord(session as unknown as Session, PROMPT_SNAPSHOT_EVENT, { cleared: true });
  const hasSeq = typeof session.seq === "number" && typeof session.eventAt === "function";
  cache.set(session, {
    seq: hasSeq ? session.seq! : 0,
    hasEvent: true,
    snapshot: undefined,
    incremental: hasSeq,
  });
  return existed;
}

/**
 * Carries a parent snapshot into a child using the usual persistence rules.
 * @param parent - Source session or agent.
 * @param child - Destination session or agent.
 */
export function copyPromptSnapshot(parent: object, child: object): PromptSnapshot | undefined {
  const snapshot = getPromptSnapshot(parent);
  if (snapshot) persistPromptSnapshot(child, snapshot);
  return snapshot;
}

/**
 * Reconstructs the latest snapshot in event order, honoring clear events.
 * @param session - Event source, optionally providing an inherited snapshot stream.
 */
export function replayPromptSnapshot(session: object): PromptSnapshot | undefined {
  const source = sessionOf(session);
  if (!source.snapshotEvents && !source.ownEvents && typeof source.eventAt !== "function") {
    return undefined;
  }
  return scanSnapshotState(source).snapshot;
}

function promptSnapshotRecordOf(event: SnapshotEvent): PromptSnapshotRecord | undefined {
  const data =
    event.type === LEGACY_PROMPT_SNAPSHOT_EVENT
      ? event.data
      : pluginRecordOf(event as SessionEvent)?.type === PROMPT_SNAPSHOT_EVENT
        ? event.data
        : undefined;
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as PromptSnapshotRecord;
  if (record.cleared === true) return { cleared: true };
  return isPromptSnapshot(record.snapshot) ? { snapshot: record.snapshot } : undefined;
}

function isPromptSnapshot(value: unknown): value is PromptSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const snapshot = value as Partial<PromptSnapshot>;
  if (typeof snapshot.snapshotFingerprint !== "string" || !Array.isArray(snapshot.sections)) {
    return false;
  }
  if (
    snapshot.contextKey !== undefined &&
    typeof snapshot.contextKey !== "string"
  ) {
    return false;
  }
  const model = snapshot.model;
  if (
    model !== undefined &&
    (model === null ||
      typeof model !== "object" ||
      Array.isArray(model) ||
      typeof model.provider !== "string" ||
      typeof model.model !== "string")
  ) {
    return false;
  }
  return snapshot.sections.every(
    (section) =>
      section !== null &&
      typeof section === "object" &&
      typeof section.name === "string" &&
      typeof section.text === "string" &&
      typeof section.order === "number" &&
      (section.cacheHint === "stable" || section.cacheHint === "dynamic") &&
      (section.complete === undefined || typeof section.complete === "boolean"),
  );
}

function sessionOf(scope: object): object & SnapshotSession {
  return ((scope as { session?: object }).session ?? scope) as object & SnapshotSession;
}
