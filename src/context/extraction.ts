/**
 * Durable project-memory extraction from completed agent turns.
 *
 * Reads unprocessed turns directly from the append-only session log using a
 * per-session transactional cursor (so intermediate compaction cannot hide a
 * failed-extraction turn, and restored sessions start at their loaded `seq`).
 * Evaluates direct-memory-write and minimum-user-word skip rules per turn,
 * bounds the deduplication prompt context while preserving complete on-disk
 * `FACTS.md`, and writes exclusively through host `ctx.fs.writeText`.
 */

import { resolve } from "node:path";
import type { ZcodeContextSettings, ZcodeSettingsService } from "../config.ts";
import { resolveProjectMemory } from "./memory.ts";

export const MEMORY_EXTRACTION_MAX_MESSAGES = 12;
export const MEMORY_EXTRACTION_MAX_TOKENS = 512;
export const MEMORY_EXTRACTION_MAX_ENTRIES = 10;
export const MEMORY_EXTRACTION_MAX_ENTRY_CHARS = 200;
export const MINIMUM_USER_WORDS = 3;
export const EXISTING_FACTS_PROMPT_MAX_BYTES = 16 * 1024;
export const MEMORY_EXTRACTION_FACTS_FILE = "FACTS.md";
export const MEMORY_EXTRACTION_INDEX_ENTRY =
  "- [Extracted project memory](FACTS.md) — durable facts learned from prior interactive sessions";

const EXTRACTION_PROMPT = [
  "Extract durable project-memory facts from the conversation above.",
  "Return only new one-line Markdown bullets.",
  "Keep only stable user preferences, project decisions, constraints, and facts useful in later sessions.",
  "Do not repeat a fact already present in the supplied facts file.",
  "Do not include explanations, headings, code fences, or memory-file contents.",
  "If nothing is worth saving, return exactly: Nothing to save.",
].join("\n");

interface SessionEventLike {
  readonly seq?: number;
  readonly type?: string;
  readonly data?: Record<string, unknown>;
}

interface SessionLike {
  readonly id: string;
  readonly seq?: number;
  readonly header?: { readonly cwd?: string };
  eventAt?(seq: number): SessionEventLike | undefined;
  requestHeader(): { config: { provider: string; model: string } } | undefined;
  deriveMessages(): unknown[];
}

interface AgentLike {
  readonly session: SessionLike;
  readonly options: { provider?: string; model?: string };
}

interface SandboxExecutionPolicy {
  readonly mode: "read-only" | "workspace-write" | "danger-full-access";
  readonly workspaceRoot: string;
  readonly additionalWritableRoots?: readonly string[];
  readonly sessionId?: any;
}

interface ExtractionContext {
  root?: Pick<ExtractionContext, "on">;
  fs: {
    resolve(path: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<unknown>;
    contains(parent: unknown, child: unknown): boolean;
    processPath(target: unknown): string;
    stat(target: unknown, signal?: AbortSignal): Promise<{ type: string; version?: unknown } | undefined>;
    readText(target: unknown, signal?: AbortSignal): Promise<string>;
    writeText(
      target: unknown,
      content: string,
      expected: unknown,
      signal: AbortSignal,
      sandboxPolicy: SandboxExecutionPolicy,
    ): Promise<unknown>;
  };
  llm: {
    stream(options: {
      provider: string;
      model: string;
      messages: unknown[];
      maxTokens: number;
      signal: AbortSignal;
      sessionId: string;
      purpose: string;
    }): AsyncIterable<Record<string, unknown>>;
  };
  logger?: { warn(message: string): void };
  get(name: "zcodeSettings" | "sandboxPolicy"): ZcodeSettingsService | {
    resolve(request: { session: SessionLike }): SandboxExecutionPolicy;
  } | undefined;
  waterfall(
    event: "fs/write-intent",
    target: unknown,
    actor: object,
    next: () => undefined,
  ): Promise<unknown>;
  on(
    event: "agent/created",
    listener: (payload: { agent: AgentLike; signal?: AbortSignal }) => Promise<undefined> | undefined,
  ): void;
  on(
    event: "agent/error",
    listener: (payload: { agent: AgentLike; turn: number }) => void,
  ): void;
  on(
    event: "agent/turn-stopping",
    listener: (payload: { agent: AgentLike; turn: number; signal: AbortSignal }) => Promise<void>,
  ): void;
}

export interface MemoryExtractionConfig {
  readonly settings?: () => ZcodeContextSettings;
}

/**
 * Registers cold-restore cursor initialization, failed-turn tracking, and best-effort
 * extraction at turn shutdown.
 */
interface PendingDestination {
  readonly canonicalDestKey?: string | undefined;
  readonly configuredMemoryRoot: string;
  readonly observedWorkspaceRoot?: string | undefined;
  readonly endSeq: number;
  readonly scannedToSeq: number;
}

interface SessionCursorState {
  readonly seq: number;
  readonly cwd?: string | undefined;
  readonly cwdKnown?: boolean | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly destKey?: string | undefined;
  readonly configuredMemoryRoot?: string | undefined;
  readonly pending?: PendingDestination | undefined;
  readonly unseenTurnBlockingFastForward?: boolean | undefined;
}

interface DestinationEvidence {
  readonly canonicalDestKey?: string | undefined;
  readonly configuredMemoryRoot?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

function isCompatibleDestination(
  prior: DestinationEvidence,
  current: DestinationEvidence,
): boolean {
  if (prior.canonicalDestKey !== undefined && current.canonicalDestKey !== undefined) {
    return prior.canonicalDestKey === current.canonicalDestKey;
  }
  if (
    prior.configuredMemoryRoot !== undefined &&
    current.configuredMemoryRoot !== undefined &&
    prior.configuredMemoryRoot !== current.configuredMemoryRoot
  ) {
    return false;
  }
  if (
    prior.workspaceRoot !== undefined &&
    current.workspaceRoot !== undefined &&
    resolve(prior.workspaceRoot) !== resolve(current.workspaceRoot)
  ) {
    return false;
  }
  return true;
}

function latestCwdInRange(
  session: SessionLike,
  fromSeq: number,
  toSeq: number,
): string | undefined {
  if (typeof session.eventAt !== "function") return undefined;
  for (let seq = toSeq - 1; seq >= fromSeq; seq -= 1) {
    const event = session.eventAt(seq);
    if (!event) continue;
    const found = cwdFromEvent(event);
    if (found) return found;
  }
  return undefined;
}

function latestWorkspaceChangeInRange(
  session: SessionLike,
  fromSeq: number,
  toSeq: number,
): string | undefined {
  if (typeof session.eventAt !== "function") return undefined;
  for (let seq = toSeq - 1; seq >= fromSeq; seq -= 1) {
    const event = session.eventAt(seq);
    if (event?.type === "workspace-root/change") {
      const cwd = event.data?.cwd;
      if (typeof cwd === "string" && cwd.length > 0) return cwd;
    }
  }
  return undefined;
}

function findTurnStartSeq(
  session: SessionLike,
  fromSeq: number,
  toSeq: number,
  turnNumber: number | undefined,
): number {
  if (turnNumber === undefined || typeof session.eventAt !== "function") return toSeq;
  for (let seq = toSeq - 1; seq >= fromSeq; seq -= 1) {
    const event = session.eventAt(seq);
    if (event?.type === "turn/start" && event.data?.turn === turnNumber) {
      return seq;
    }
  }
  return toSeq;
}

/**
 * Reconciles `current` destination evidence against any existing pending interval or committed
 * destination on `session`, advancing the transactional cursor floor persistently whenever the
 * destination changed so incompatible historical prose can never be reassigned across retries,
 * policy outages, filesystem resolution errors, or cancellations.
 */
function reconcileDestinationTransition(
  session: SessionLike,
  cursors: WeakMap<SessionLike, SessionCursorState>,
  excludedTurns: Map<number, number> | undefined,
  upperSeq: number,
  stoppingTurn: number | undefined,
  current: DestinationEvidence,
): SessionCursorState | undefined {
  const state = cursors.get(session);
  const cursor = state?.seq ?? 0;
  const existingPending = state?.pending;

  const prior: DestinationEvidence | undefined = existingPending
    ? {
        canonicalDestKey: existingPending.canonicalDestKey,
        configuredMemoryRoot: existingPending.configuredMemoryRoot,
        workspaceRoot: existingPending.observedWorkspaceRoot ?? state?.workspaceRoot,
      }
    : state?.destKey !== undefined ||
        state?.configuredMemoryRoot !== undefined ||
        state?.workspaceRoot !== undefined
      ? {
          canonicalDestKey: state.destKey,
          configuredMemoryRoot: state.configuredMemoryRoot,
          workspaceRoot: state.workspaceRoot,
        }
      : undefined;

  if (prior !== undefined && !isCompatibleDestination(prior, current)) {
    const turnStart = findTurnStartSeq(session, cursor, upperSeq, stoppingTurn);
    const nextFloor =
      existingPending !== undefined && turnStart < existingPending.endSeq
        ? upperSeq
        : turnStart;
    const nextCwd = latestCwdInRange(session, cursor, nextFloor);
    const nextState: SessionCursorState = {
      seq: nextFloor,
      cwd: nextCwd ?? state?.cwd,
      cwdKnown: nextCwd !== undefined || state?.cwdKnown === true || cursor === 0,
      ...(current.workspaceRoot !== undefined ? { workspaceRoot: current.workspaceRoot } : {}),
      ...(current.canonicalDestKey !== undefined ? { destKey: current.canonicalDestKey } : {}),
      ...(current.configuredMemoryRoot !== undefined
        ? { configuredMemoryRoot: current.configuredMemoryRoot }
        : {}),
    };
    cursors.set(session, nextState);
    if (excludedTurns) {
      for (const [turnNo, endBoundary] of excludedTurns) {
        if (endBoundary <= nextFloor) excludedTurns.delete(turnNo);
      }
    }
    return nextState;
  }

  if (
    current.canonicalDestKey !== undefined &&
    (state?.destKey !== current.canonicalDestKey ||
      state?.workspaceRoot !== current.workspaceRoot ||
      state?.configuredMemoryRoot !== current.configuredMemoryRoot)
  ) {
    const nextState: SessionCursorState = {
      seq: cursor,
      cwd: state?.cwd,
      cwdKnown: state?.cwdKnown,
      workspaceRoot: current.workspaceRoot ?? state?.workspaceRoot,
      destKey: current.canonicalDestKey,
      configuredMemoryRoot: current.configuredMemoryRoot ?? state?.configuredMemoryRoot,
      ...(existingPending ? { pending: existingPending } : {}),
      ...(state?.unseenTurnBlockingFastForward ? { unseenTurnBlockingFastForward: true } : {}),
    };
    cursors.set(session, nextState);
    return nextState;
  }
  return state;
}

function tryResolvePolicy(
  ctx: ExtractionContext,
  session: SessionLike,
):
  | { readonly ok: true; readonly policy: SandboxExecutionPolicy }
  | { readonly ok: false; readonly error: unknown } {
  const policyService = ctx.get("sandboxPolicy") as
    | { resolve(request: { session: SessionLike }): SandboxExecutionPolicy }
    | undefined;
  if (!policyService) {
    return { ok: false, error: new Error("Memory extraction requires sandbox policy enforcement") };
  }
  try {
    return { ok: true, policy: policyService.resolve({ session }) };
  } catch (error) {
    return { ok: false, error };
  }
}

export function applyMemoryExtraction(
  ctx: ExtractionContext,
  config: MemoryExtractionConfig = {},
): void {
  // Single per-session transactional cursor matching upstream ZCode's `memory/extraction.ts`:
  // advances only on completed/skipped turns, tracks excluded failed/disabled turns cleanly,
  // and isolates destination changes persistently across retries so prose from an earlier
  // workspace or memory root is never redirected into a different destination.
  const cursors = new WeakMap<SessionLike, SessionCursorState>();
  const excludedTurnsBySession = new WeakMap<SessionLike, Map<number, number>>();
  const events = ctx;

  const hasPendingRetry = (session: SessionLike): boolean => {
    const state = cursors.get(session);
    const pending = state?.pending;
    if (!pending) return false;
    if (state.seq >= pending.endSeq) {
      cursors.set(session, {
        seq: state.seq,
        cwd: state.cwd,
        cwdKnown: state.cwdKnown,
        ...(state.workspaceRoot !== undefined ? { workspaceRoot: state.workspaceRoot } : {}),
        ...(state.destKey !== undefined ? { destKey: state.destKey } : {}),
        ...(state.configuredMemoryRoot !== undefined
          ? { configuredMemoryRoot: state.configuredMemoryRoot }
          : {}),
      });
      return false;
    }
    return true;
  };

  const recordPendingRetry = (
    session: SessionLike,
    boundarySeq: number,
    dest: {
      readonly canonicalDestKey?: string | undefined;
      readonly configuredMemoryRoot: string;
      readonly observedWorkspaceRoot?: string | undefined;
    },
  ): void => {
    const state = cursors.get(session);
    const committedSeq = state?.seq ?? 0;
    if (boundarySeq <= committedSeq) return;
    const prevPending = state?.pending;
    const nextEndSeq = Math.max(prevPending?.endSeq ?? 0, boundarySeq);
    const compatiblePrev =
      prevPending !== undefined &&
      isCompatibleDestination(
        {
          canonicalDestKey: prevPending.canonicalDestKey,
          configuredMemoryRoot: prevPending.configuredMemoryRoot,
          workspaceRoot: prevPending.observedWorkspaceRoot ?? state?.workspaceRoot,
        },
        {
          canonicalDestKey: dest.canonicalDestKey,
          configuredMemoryRoot: dest.configuredMemoryRoot,
          workspaceRoot: dest.observedWorkspaceRoot,
        },
      );
    const nextPending: PendingDestination = {
      canonicalDestKey: dest.canonicalDestKey ?? (compatiblePrev ? prevPending.canonicalDestKey : undefined),
      configuredMemoryRoot: dest.configuredMemoryRoot,
      observedWorkspaceRoot: dest.observedWorkspaceRoot ?? (compatiblePrev ? prevPending.observedWorkspaceRoot : undefined),
      endSeq: nextEndSeq,
      scannedToSeq: Math.max(prevPending?.scannedToSeq ?? 0, boundarySeq),
    };
    cursors.set(session, {
      seq: committedSeq,
      cwd: state?.cwd,
      cwdKnown: state?.cwdKnown,
      workspaceRoot: state?.workspaceRoot ?? dest.observedWorkspaceRoot,
      ...(dest.canonicalDestKey !== undefined
        ? { destKey: dest.canonicalDestKey }
        : state?.destKey !== undefined
          ? { destKey: state.destKey }
          : {}),
      configuredMemoryRoot: state?.configuredMemoryRoot ?? dest.configuredMemoryRoot,
      pending: nextPending,
    });
  };

  const markExcludedTurn = (
    session: SessionLike,
    turn: number,
    canAdvanceCursor = false,
  ): void => {
    const prev = cursors.get(session);
    if (
      canAdvanceCursor &&
      !hasPendingRetry(session) &&
      !prev?.unseenTurnBlockingFastForward &&
      typeof session.seq === "number"
    ) {
      const prevSeq = prev?.seq ?? 0;
      const existingExcluded = excludedTurnsBySession.get(session);
      // Only fast-forward directly when `[prevSeq, session.seq)` contains no unseen other turn
      // start (ignoring a trailing `turn/end` whose `turn/start` was already processed < prevSeq).
      let hasUnseenOtherTurn = false;
      let latestCwd: string | undefined;
      let latestWsRoot: string | undefined;
      if (typeof session.eventAt === "function") {
        for (let seq = session.seq - 1; seq >= prevSeq; seq -= 1) {
          const event = session.eventAt(seq);
          if (!event) continue;
          if (latestCwd === undefined) {
            const found = cwdFromEvent(event);
            if (found) latestCwd = found;
          }
          if (latestWsRoot === undefined && event.type === "workspace-root/change") {
            const rootCwd = event.data?.cwd;
            if (typeof rootCwd === "string" && rootCwd.length > 0) latestWsRoot = rootCwd;
          }
          if (event.type === "turn/start") {
            const tNo = event.data?.turn;
            if (
              typeof tNo === "number" &&
              Number.isInteger(tNo) &&
              tNo !== turn &&
              !existingExcluded?.has(tNo)
            ) {
              hasUnseenOtherTurn = true;
              break;
            }
          }
        }
      }
      if (!hasUnseenOtherTurn) {
        if (prev === undefined || session.seq > prevSeq) {
          const cwdKnown =
            latestCwd !== undefined || prev?.cwdKnown === true || prevSeq === 0;
          cursors.set(session, {
            seq: session.seq,
            cwd: latestCwd ?? prev?.cwd,
            cwdKnown,
            ...(latestWsRoot !== undefined || prev?.workspaceRoot !== undefined
              ? { workspaceRoot: latestWsRoot ?? prev?.workspaceRoot }
              : {}),
            ...(prev?.destKey !== undefined ? { destKey: prev.destKey } : {}),
            ...(prev?.configuredMemoryRoot !== undefined
              ? { configuredMemoryRoot: prev.configuredMemoryRoot }
              : {}),
          });
        }
        if (existingExcluded) {
          existingExcluded.delete(turn);
          for (const [turnNo, endBoundary] of existingExcluded) {
            if (endBoundary <= session.seq) existingExcluded.delete(turnNo);
          }
        }
        return;
      }
      // Remember that an unseen turn sits ahead of `prevSeq` so subsequent excluded turns
      // remain O(1) without rescanning accumulated history until extraction advances the cursor.
      cursors.set(session, {
        seq: prevSeq,
        cwd: prev?.cwd,
        cwdKnown: prev?.cwdKnown,
        ...(prev?.workspaceRoot !== undefined ? { workspaceRoot: prev.workspaceRoot } : {}),
        ...(prev?.destKey !== undefined ? { destKey: prev.destKey } : {}),
        ...(prev?.configuredMemoryRoot !== undefined
          ? { configuredMemoryRoot: prev.configuredMemoryRoot }
          : {}),
        unseenTurnBlockingFastForward: true,
      });
    }
    let turns = excludedTurnsBySession.get(session);
    if (!turns) {
      turns = new Map();
      excludedTurnsBySession.set(session, turns);
    }
    turns.set(turn, typeof session.seq === "number" ? session.seq : 0);
  };

  // Cold restoration initialization: DSH 0.3.x appends a `session/end-seed`
  // marker when restoring a persisted session via `Session.fromData(..., { mode: "restore" })`.
  // When confirmed restored, initialize the cursor to the restored session's current `seq`
  // so historical turns already on disk are not retroactively re-extracted.
  events.on("agent/created", ({ agent }) => {
    if (cursors.has(agent.session)) return undefined;
    const seq = agent.session.seq;
    if (typeof seq === "number" && seq > 0 && typeof agent.session.eventAt === "function") {
      for (let i = seq - 1; i >= 0; i -= 1) {
        if (agent.session.eventAt(i)?.type === "session/end-seed") {
          cursors.set(agent.session, { seq });
          break;
        }
      }
    }
    return undefined;
  });

  events.on("agent/error", ({ agent, turn }) => {
    markExcludedTurn(agent.session, turn, false);
  });

  events.on("agent/turn-stopping", async ({ agent, turn, signal }) => {
    const settings = config.settings?.() ?? settingsFrom(ctx);
    const resolvedPolicy = tryResolvePolicy(ctx, agent.session);
    const policyOk = resolvedPolicy.ok && Boolean(resolvedPolicy.policy.workspaceRoot);

    const excluded = excludedTurnsBySession.get(agent.session);
    if (excluded?.has(turn)) {
      markExcludedTurn(agent.session, turn, policyOk);
      return;
    }

    if (
      settings.headless ||
      !settings.memoryEnabled ||
      !settings.memoryExtractionEnabled
    ) {
      markExcludedTurn(agent.session, turn, policyOk);
      return;
    }

    const attemptSeq = typeof agent.session.seq === "number" ? agent.session.seq : 0;
    if (!resolvedPolicy.ok) {
      if (attemptSeq > 0) {
        const state = cursors.get(agent.session);
        const scanFrom = Math.max(state?.seq ?? 0, state?.pending?.scannedToSeq ?? 0);
        const observedWs =
          latestWorkspaceChangeInRange(agent.session, scanFrom, attemptSeq) ??
          state?.pending?.observedWorkspaceRoot ??
          state?.workspaceRoot;
        const outageDest = {
          configuredMemoryRoot: settings.workspaceMemoryRoot,
          workspaceRoot: observedWs,
        };
        reconcileDestinationTransition(
          agent.session,
          cursors,
          excluded,
          attemptSeq,
          turn,
          outageDest,
        );
        recordPendingRetry(agent.session, attemptSeq, {
          configuredMemoryRoot: settings.workspaceMemoryRoot,
          observedWorkspaceRoot: observedWs,
        });
      }
      signal.throwIfAborted();
      ctx.logger?.warn(
        `memory extraction failed: ${resolvedPolicy.error instanceof Error ? resolvedPolicy.error.message : String(resolvedPolicy.error)}`,
      );
      return;
    }

    // Reconcile known policy workspace + configured memory root BEFORE calling extractTurnMemory
    // so pre-abort or `resolveProjectMemory()` failures can NEVER relabel incompatible pending prose.
    if (attemptSeq > 0) {
      reconcileDestinationTransition(agent.session, cursors, excluded, attemptSeq, turn, {
        configuredMemoryRoot: settings.workspaceMemoryRoot,
        workspaceRoot: resolvedPolicy.policy.workspaceRoot,
      });
    }

    const attemptDest: { canonicalDestKey?: string } = {};
    try {
      await extractTurnMemory(
        ctx,
        agent,
        settings,
        signal,
        cursors,
        excluded,
        turn,
        resolvedPolicy.policy,
        attemptDest,
      );
      const committedSeq = cursors.get(agent.session)?.seq ?? 0;
      if (attemptSeq > 0 && committedSeq < attemptSeq) {
        recordPendingRetry(agent.session, attemptSeq, {
          canonicalDestKey: attemptDest.canonicalDestKey,
          configuredMemoryRoot: settings.workspaceMemoryRoot,
          observedWorkspaceRoot: resolvedPolicy.policy.workspaceRoot,
        });
      } else {
        hasPendingRetry(agent.session);
      }
    } catch (error) {
      // Record unresolved retry boundary BEFORE propagating cancellation so a subsequent
      // disabled/headless turn cannot advance the cursor past aborted eligible work.
      if (attemptSeq > 0) {
        recordPendingRetry(agent.session, attemptSeq, {
          canonicalDestKey: attemptDest.canonicalDestKey,
          configuredMemoryRoot: settings.workspaceMemoryRoot,
          observedWorkspaceRoot: resolvedPolicy.policy.workspaceRoot,
        });
      }
      signal.throwIfAborted();
      // Extraction is maintenance. A model or policy failure must not fail the user turn.
      ctx.logger?.warn(`memory extraction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

/**
 * Extracts and persists durable facts from all eligible completed unprocessed turns in
 * `[cursor, upperSeq)` using a single per-session transactional cursor.
 *
 * Eligible turns (including oversized individual turns > 12 messages) are projected to
 * conversational text before batching so synthetic reminders and tool calls never leak
 * into extraction prompts or displace the opening user request.
 */
export async function extractTurnMemory(
  ctx: ExtractionContext,
  agent: AgentLike,
  settings: ZcodeContextSettings,
  signal: AbortSignal,
  cursors?: WeakMap<SessionLike, SessionCursorState>,
  excludedTurns?: Map<number, number>,
  stoppingTurn?: number,
  preResolvedPolicy?: SandboxExecutionPolicy,
  resolvedDestOut?: { canonicalDestKey?: string },
): Promise<"written" | "no-op"> {
  signal.throwIfAborted();

  // Capture the append-only log boundary BEFORE any asynchronous setup so concurrent
  // turns arriving during memory resolution or model calls cannot slip into this advance.
  const hasLog =
    typeof agent.session.eventAt === "function" && typeof agent.session.seq === "number";
  const upperSeq = hasLog ? agent.session.seq! : undefined;

  let policy: SandboxExecutionPolicy;
  if (preResolvedPolicy) {
    policy = preResolvedPolicy;
  } else {
    const policyService = ctx.get("sandboxPolicy") as
      | { resolve(request: { session: SessionLike }): SandboxExecutionPolicy }
      | undefined;
    if (!policyService) throw new Error("Memory extraction requires sandbox policy enforcement");
    policy = policyService.resolve({ session: agent.session });
  }

  const route = routeOf(agent);

  // Resolve canonical destination identity BEFORE route-less or read-only early returns so
  // pending intervals carry exact destination identity and canonical destination changes
  // (including symlink retargeting) establish a persistent lower cursor boundary.
  const memory = await resolveProjectMemory(
    ctx.fs,
    policy.workspaceRoot,
    settings.workspaceMemoryRoot,
    signal,
  );
  const canonicalPolicyRoot = ctx.fs.processPath(memory.workspaceTarget);
  const canonicalMemoryRoot = ctx.fs.processPath(memory.memoryRootTarget);
  const canonicalDestKey = `${canonicalPolicyRoot}\0${canonicalMemoryRoot}`;
  if (resolvedDestOut) resolvedDestOut.canonicalDestKey = canonicalDestKey;

  const cursorState =
    hasLog && cursors
      ? reconcileDestinationTransition(agent.session, cursors, excludedTurns, upperSeq!, stoppingTurn, {
          canonicalDestKey,
          configuredMemoryRoot: settings.workspaceMemoryRoot,
          workspaceRoot: policy.workspaceRoot,
        })
      : undefined;
  const cursor = cursorState?.seq ?? 0;

  if (!route || policy.mode === "read-only") return "no-op";
  if (hasLog && cursor >= upperSeq!) return "no-op";

  const collected = hasLog
    ? collectTurnsFromLog(
        agent.session,
        cursor,
        upperSeq!,
        policy.workspaceRoot,
        cursorState?.cwd,
        stoppingTurn,
        cursorState?.cwdKnown === true,
        cursorState?.workspaceRoot,
      )
    : {
        turns: collectTurnsFromMessages(agent.session.deriveMessages(), policy.workspaceRoot),
        completedEndSeq: undefined,
        completedEndCwd: undefined,
      };
  const turns = collected.turns;

  const eligibleTurns: ParsedTurn[] = [];
  for (const turn of turns) {
    signal.throwIfAborted();
    if (turn.turnNumber !== undefined && excludedTurns?.has(turn.turnNumber)) {
      if (turn.endSeq !== undefined) excludedTurns.set(turn.turnNumber, turn.endSeq);
      continue;
    }
    if (
      turn.workspaceRoot !== undefined &&
      resolve(turn.workspaceRoot) !== resolve(policy.workspaceRoot)
    ) {
      continue;
    }
    if (await containsDirectMemoryWrite(ctx.fs, memory.memoryRootTarget, turn, signal)) {
      continue;
    }
    if (countUserWords(turn.messages) < MINIMUM_USER_WORDS) {
      continue;
    }
    eligibleTurns.push(turn);
  }

  const advanceCursor = (nextSeq: number, nextCwd?: string): void => {
    signal.throwIfAborted();
    if (hasLog && cursors) {
      cursors.set(agent.session, {
        seq: nextSeq,
        cwd: nextCwd ?? cursorState?.cwd,
        cwdKnown: true,
        workspaceRoot: policy.workspaceRoot,
        destKey: canonicalDestKey,
        configuredMemoryRoot: settings.workspaceMemoryRoot,
      });
    }
    if (excludedTurns) {
      for (const [turnNo, endBoundary] of excludedTurns) {
        if (endBoundary <= nextSeq) excludedTurns.delete(turnNo);
      }
    }
  };

  if (eligibleTurns.length === 0) {
    if (collected.completedEndSeq !== undefined) {
      advanceCursor(collected.completedEndSeq, collected.completedEndCwd);
    }
    return "no-op";
  }

  // Project eligible turns to conversational text and partition into bounded batches
  // so no eligible content is silently truncated while advancing the cursor.
  const batches = batchEligibleTurns(eligibleTurns, MEMORY_EXTRACTION_MAX_MESSAGES);
  const { path: factsPath, target: factsTarget } = await memory.resolveFile(
    MEMORY_EXTRACTION_FACTS_FILE,
    signal,
  );
  const indexPath = memory.indexPath;
  const target = memory.indexTarget;

  let wroteAny = false;
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    signal.throwIfAborted();
    const batch = batches[batchIndex]!;
    const messages = batch.messages;
    const isFinalBatch = batchIndex === batches.length - 1;
    const batchNextSeq = isFinalBatch ? (collected.completedEndSeq ?? batch.endSeq) : batch.endSeq;
    const batchNextCwd = isFinalBatch ? (collected.completedEndCwd ?? batch.endCwd) : batch.endCwd;
    if (!messages.length) {
      if (batchNextSeq !== undefined) advanceCursor(batchNextSeq, batchNextCwd);
      continue;
    }

    const [indexInfo, factsInfo] = await Promise.all([
      ctx.fs.stat(target, signal),
      ctx.fs.stat(factsTarget, signal),
    ]);
    if (indexInfo && indexInfo.type !== "file") throw new Error(`Memory index is not a file: ${indexPath}`);
    if (factsInfo && factsInfo.type !== "file") throw new Error(`Memory facts target is not a file: ${factsPath}`);
    const [existingIndex, existingFacts] = await Promise.all([
      indexInfo ? ctx.fs.readText(target, signal) : "",
      factsInfo ? ctx.fs.readText(factsTarget, signal) : "",
    ]);
    const existingFactsNormalized = normalizeIndex(existingFacts);

    const promptExistingFacts = tailLinesWithinBytes(existingFactsNormalized, EXISTING_FACTS_PROMPT_MAX_BYTES);
    const extracted = await requestEntries(ctx, agent, route, messages, promptExistingFacts, signal);
    const mergedFacts = mergeMemoryFacts(existingFacts, extracted);
    const mergedIndex = ensureMemoryIndexEntry(existingIndex);
    const factsChanged = mergedFacts !== existingFacts;
    const indexChanged = mergedIndex !== existingIndex;
    if (!factsChanged && (!mergedFacts || !indexChanged)) {
      if (batchNextSeq !== undefined) advanceCursor(batchNextSeq, batchNextCwd);
      continue;
    }

    // Rely exclusively on verified DSH 0.3.0-rc.2 host `ctx.fs.writeText`, which creates missing
    // parent directories inside the host's locked, sandboxed write pipeline.
    if (factsChanged) {
      wroteAny = (await writeWithConflictRetry(
        ctx,
        agent,
        policy,
        factsTarget,
        factsInfo,
        existingFacts,
        (latest) => mergeMemoryFacts(latest, extracted),
        signal,
      )) || wroteAny;
    }
    if (indexChanged) {
      wroteAny = (await writeWithConflictRetry(
        ctx,
        agent,
        policy,
        target,
        indexInfo,
        existingIndex,
        (latest) => ensureMemoryIndexEntry(latest),
        signal,
      )) || wroteAny;
    }

    if (batchNextSeq !== undefined) advanceCursor(batchNextSeq, batchNextCwd);
  }

  return wroteAny ? "written" : "no-op";
}

interface WriteTargetRecord {
  readonly path: string;
  readonly cwd: string;
}

interface ParsedTurn {
  readonly turnNumber?: number | undefined;
  readonly endSeq?: number | undefined;
  readonly endCwd?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly messages: unknown[];
  readonly successfulWriteTargets: readonly WriteTargetRecord[];
}

/**
 * Projects raw user/assistant messages to clean conversational text, stripping
 * synthetic `<system-reminder>` blocks, tool calls, and non-text media blocks.
 */
function projectExtractableMessages(messages: readonly unknown[]): unknown[] {
  const projected: unknown[] = [];
  for (const value of messages) {
    const message = value as {
      role?: string;
      content?: ReadonlyArray<{ type?: string; text?: string }>;
      source?: unknown;
    };
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    const content = message.content
      ?.filter((block) =>
        block?.type === "text" &&
        typeof block.text === "string" &&
        !(message.role === "user" && isSystemReminderBlock(block.text)),
      )
      .map((block) => ({ type: "text", text: block.text! }));
    if (content && content.length > 0) {
      projected.push({
        role: message.role,
        content,
        ...(message.role === "assistant" && message.source ? { source: message.source } : {}),
      });
    }
  }
  return projected;
}

function batchEligibleTurns(
  turns: readonly ParsedTurn[],
  maxMessagesPerBatch: number,
): Array<{ messages: unknown[]; endSeq?: number | undefined; endCwd?: string | undefined }> {
  const batches: Array<{ messages: unknown[]; endSeq?: number | undefined; endCwd?: string | undefined }> = [];
  let currentMessages: unknown[] = [];
  let currentEndSeq: number | undefined;
  let currentEndCwd: string | undefined;

  const flushCurrent = () => {
    if (currentMessages.length > 0) {
      batches.push({ messages: currentMessages, endSeq: currentEndSeq, endCwd: currentEndCwd });
      currentMessages = [];
      currentEndSeq = undefined;
      currentEndCwd = undefined;
    }
  };

  for (const turn of turns) {
    const filtered = projectExtractableMessages(turn.messages);
    if (filtered.length === 0) continue;

    // Single oversized turn (> maxMessagesPerBatch): partition into bounded chunks,
    // retaining the genuine opening user request (after stripping synthetic reminders)
    // and advancing `endSeq` ONLY after the final chunk of that turn succeeds.
    if (filtered.length > maxMessagesPerBatch) {
      flushCurrent();
      const firstUser = filtered.find((m) => (m as { role?: string })?.role === "user");
      let offset = 0;
      while (offset < filtered.length) {
        let chunk: unknown[];
        if (offset === 0 || !firstUser || maxMessagesPerBatch <= 1) {
          chunk = filtered.slice(offset, offset + maxMessagesPerBatch);
          offset += chunk.length;
        } else {
          const step = maxMessagesPerBatch - 1;
          const slice = filtered.slice(offset, offset + step);
          chunk = slice.includes(firstUser) ? slice : [firstUser, ...slice];
          offset += slice.length;
        }
        const isLastChunk = offset >= filtered.length;
        batches.push({
          messages: chunk,
          endSeq: isLastChunk ? turn.endSeq : undefined,
          endCwd: isLastChunk ? turn.endCwd : undefined,
        });
      }
      continue;
    }

    if (
      currentMessages.length > 0 &&
      currentMessages.length + filtered.length > maxMessagesPerBatch
    ) {
      flushCurrent();
    }
    currentMessages.push(...filtered);
    currentEndSeq = turn.endSeq;
    currentEndCwd = turn.endCwd;
  }
  flushCurrent();
  return batches;
}

function cwdFromEvent(event: SessionEventLike): string | undefined {
  if (event.type === "workspace-root/change" || event.type === "working-directory/change") {
    const cwd = event.data?.cwd;
    return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
  }
  if (event.type === "request/header") {
    const cwd = (event.data?.header as { cwd?: unknown } | undefined)?.cwd;
    return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
  }
  return undefined;
}

/**
 * Partitions append-only log events in `[startSeq, endSeq)` into individually completed
 * turns (`turn/start(N)` .. matching `turn/end(N)`), preserving each turn's number,
 * exclusive end sequence, and execution-time working directory while ignoring synthetic
 * compaction events, orphaned out-of-turn messages, mismatched end markers, and unfinished
 * trailing turns. Never falls back to anonymous markerless turn extraction on real logs.
 */
function collectTurnsFromLog(
  session: SessionLike,
  startSeq: number,
  endSeq: number,
  workspaceRoot: string,
  cachedCwd?: string,
  stoppingTurn?: number,
  cachedCwdKnown = false,
  cachedWorkspaceRoot?: string,
): { turns: ParsedTurn[]; completedEndSeq?: number | undefined; completedEndCwd?: string | undefined } {
  let activeCwd = cachedCwd ?? workspaceRoot;
  let activeWorkspaceRoot: string | undefined = cachedWorkspaceRoot;
  if (!cachedCwdKnown && cachedCwd === undefined && startSeq > 0) {
    // Only scan backward once when no confirmed cwd is cached alongside the cursor (e.g. cold restore).
    for (let seq = startSeq - 1; seq >= 0; seq -= 1) {
      const prior = session.eventAt?.(seq);
      if (!prior) continue;
      if (activeWorkspaceRoot === undefined && prior.type === "workspace-root/change") {
        const rootCwd = prior.data?.cwd;
        if (typeof rootCwd === "string" && rootCwd.length > 0) activeWorkspaceRoot = rootCwd;
      }
      const cwd = cwdFromEvent(prior);
      if (cwd) {
        activeCwd = cwd;
        break;
      }
    }
  }

  const events: Array<{ seq: number; event: SessionEventLike; cwd: string; workspaceRoot?: string | undefined }> = [];
  for (let seq = startSeq; seq < endSeq; seq += 1) {
    const event = session.eventAt?.(seq);
    if (!event) continue;
    if (event.type === "workspace-root/change") {
      const rootCwd = event.data?.cwd;
      if (typeof rootCwd === "string" && rootCwd.length > 0) activeWorkspaceRoot = rootCwd;
    }
    const cwd = cwdFromEvent(event);
    if (cwd) activeCwd = cwd;
    events.push({ seq, event, cwd: activeCwd, workspaceRoot: activeWorkspaceRoot });
  }
  if (events.length === 0) return { turns: [] };

  const rawTurns: Array<{
    turnNumber?: number | undefined;
    endSeq: number;
    endCwd: string;
    workspaceRoot?: string | undefined;
    items: Array<{ event: SessionEventLike; cwd: string }>;
  }> = [];

  let inTurn = false;
  let currentItems: Array<{ event: SessionEventLike; cwd: string }> = [];
  let currentTurnNumber: number | undefined;
  let currentTurnWorkspaceRoot: string | undefined;
  let lastCompletedSeq: number | undefined;
  let lastCompletedCwd: string | undefined;

  for (const { seq, event, cwd, workspaceRoot: eventWorkspaceRoot } of events) {
    if (
      event.type === "compaction/start" ||
      event.type === "compaction/summary" ||
      event.type === "compaction/end"
    ) {
      continue;
    }
    if (event.type === "turn/start") {
      // Explicit active-turn state: discard any unclosed prior turn or orphaned messages,
      // and require a valid integer turn number on the real-log path.
      const startTurn =
        typeof event.data?.turn === "number" && Number.isInteger(event.data.turn)
          ? event.data.turn
          : undefined;
      if (startTurn !== undefined) {
        inTurn = true;
        currentItems = [];
        currentTurnNumber = startTurn;
        currentTurnWorkspaceRoot = eventWorkspaceRoot;
      } else {
        inTurn = false;
        currentItems = [];
        currentTurnNumber = undefined;
        currentTurnWorkspaceRoot = undefined;
      }
      continue;
    }
    if (event.type === "turn/end") {
      const endTurn =
        typeof event.data?.turn === "number" && Number.isInteger(event.data.turn)
          ? event.data.turn
          : undefined;
      if (inTurn && currentTurnNumber !== undefined && endTurn === currentTurnNumber) {
        if (currentItems.length > 0) {
          rawTurns.push({
            turnNumber: currentTurnNumber,
            endSeq: seq + 1,
            endCwd: cwd,
            workspaceRoot: eventWorkspaceRoot ?? currentTurnWorkspaceRoot,
            items: currentItems,
          });
        }
        lastCompletedSeq = seq + 1;
        lastCompletedCwd = cwd;
        inTurn = false;
        currentItems = [];
        currentTurnNumber = undefined;
        currentTurnWorkspaceRoot = undefined;
      } else if (inTurn) {
        // Contradictory or unnumbered `turn/end`: quarantine/invalidate the active
        // range immediately so the narrow stopping-hook exception cannot accept it.
        inTurn = false;
        currentItems = [];
        currentTurnNumber = undefined;
        currentTurnWorkspaceRoot = undefined;
      }
      continue;
    }
    if (!inTurn) continue;
    if (event.type === "user/message") {
      const sourceKind = (event.data?.source as { kind?: unknown } | undefined)?.kind;
      if (sourceKind === "compact-checkpoint") continue;
    }
    currentItems.push({ event, cwd });
  }

  // Narrow host exception: when `agent/turn-stopping` fires for an explicitly identified
  // `stoppingTurn` immediately before `turn/end` is appended, accept that active turn ONLY
  // if it has not been invalidated by any contradictory end marker.
  if (
    inTurn &&
    typeof currentTurnNumber === "number" &&
    stoppingTurn !== undefined &&
    currentTurnNumber === stoppingTurn &&
    currentItems.length > 0
  ) {
    rawTurns.push({
      turnNumber: currentTurnNumber,
      endSeq,
      endCwd: activeCwd,
      workspaceRoot: activeWorkspaceRoot ?? currentTurnWorkspaceRoot,
      items: currentItems,
    });
    lastCompletedSeq = endSeq;
    lastCompletedCwd = activeCwd;
  }

  return {
    turns: rawTurns
      .map((raw) => parseTurnEvents(raw.items, raw.turnNumber, raw.endSeq, raw.endCwd, raw.workspaceRoot))
      .filter((turn) => turn.messages.length > 0 || turn.successfulWriteTargets.length > 0),
    completedEndSeq: lastCompletedSeq,
    completedEndCwd: lastCompletedCwd,
  };
}

function parseTurnEvents(
  items: readonly { event: SessionEventLike; cwd: string }[],
  turnNumber: number | undefined,
  endSeq: number,
  endCwd: string,
  workspaceRoot?: string,
): ParsedTurn {
  const messages: unknown[] = [];
  const callWritePaths = new Map<string, WriteTargetRecord>();
  const successfulWriteTargets: WriteTargetRecord[] = [];

  for (const { event, cwd } of items) {
    if (event.type === "user/message" && event.data) {
      messages.push(event.data);
      continue;
    }
    if (event.type === "assistant/message") {
      const msg = (event.data?.message ?? event.data) as {
        role?: string;
        content?: ReadonlyArray<{ type?: string; id?: string; name?: string; arguments?: unknown }>;
      } | undefined;
      if (msg) {
        messages.push(msg);
        recordWriteCallsFromBlocks(msg.content, cwd, callWritePaths);
      }
      continue;
    }
    if (event.type === "tool/result") {
      const msg = (event.data?.message ?? event.data) as {
        callId?: string;
        toolCallId?: string;
        isError?: boolean;
      } | undefined;
      if (msg && msg.isError !== true) {
        const callId = msg.callId ?? msg.toolCallId;
        const target = callId ? callWritePaths.get(callId) : undefined;
        if (target) successfulWriteTargets.push(target);
      }
    }
  }

  return { turnNumber, endSeq, endCwd, ...(workspaceRoot !== undefined ? { workspaceRoot } : {}), messages, successfulWriteTargets };
}

/**
 * Fallback turn collector for minimal test doubles without `session.eventAt`/`session.seq`.
 */
function collectTurnsFromMessages(
  rawMessages: readonly unknown[],
  workspaceRoot: string,
): ParsedTurn[] {
  const turns: ParsedTurn[] = [];
  let currentMessages: unknown[] = [];
  let callWritePaths = new Map<string, WriteTargetRecord>();
  let successfulWriteTargets: WriteTargetRecord[] = [];

  const flush = () => {
    if (currentMessages.length > 0 || successfulWriteTargets.length > 0) {
      turns.push({ messages: currentMessages, successfulWriteTargets });
    }
    currentMessages = [];
    callWritePaths = new Map();
    successfulWriteTargets = [];
  };

  for (const raw of rawMessages) {
    const msg = raw as {
      role?: string;
      source?: { kind?: unknown };
      callId?: string;
      toolCallId?: string;
      isError?: boolean;
      content?: ReadonlyArray<{ type?: string; id?: string; name?: string; arguments?: unknown }>;
    };
    if (msg?.role === "user" && msg.source?.kind === "compact-checkpoint") continue;
    if (msg?.role === "user" && currentMessages.length > 0) {
      flush();
    }
    if (msg?.role === "assistant") {
      recordWriteCallsFromBlocks(msg.content, workspaceRoot, callWritePaths);
      currentMessages.push(msg);
    } else if (msg?.role === "tool") {
      if (msg.isError !== true) {
        const callId = msg.callId ?? msg.toolCallId;
        const target = callId ? callWritePaths.get(callId) : undefined;
        if (target) successfulWriteTargets.push(target);
      }
    } else if (msg?.role === "user") {
      currentMessages.push(msg);
    }
  }
  flush();
  return turns;
}

function recordWriteCallsFromBlocks(
  content: ReadonlyArray<{ type?: string; id?: string; name?: string; arguments?: unknown }> | undefined,
  cwd: string,
  callWritePaths: Map<string, WriteTargetRecord>,
): void {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type !== "tool-call") continue;
    if (block.name !== "Write" && block.name !== "Edit") continue;
    if (typeof block.id !== "string") continue;
    const filePath = extractFilePathArg(block.arguments);
    if (filePath) callWritePaths.set(block.id, { path: filePath, cwd });
  }
}

function extractFilePathArg(rawArgs: unknown): string | undefined {
  let args: unknown = rawArgs;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  if (typeof args !== "object" || args === null) return undefined;
  const candidate = (args as { file_path?: unknown }).file_path;
  return typeof candidate === "string" && candidate.trim().length > 0 ? candidate : undefined;
}

/**
 * Checks whether any successful Write/Edit in the turn targeted inside `memoryRootTarget`,
 * resolving relative paths against the call's execution-time working directory via canonical
 * host containment. Non-abort resolution errors propagate to the maintenance boundary so
 * the turn remains retryable instead of being permanently skipped.
 */
async function containsDirectMemoryWrite(
  fs: ExtractionContext["fs"],
  memoryRootTarget: unknown,
  turn: ParsedTurn,
  signal: AbortSignal,
): Promise<boolean> {
  for (const record of turn.successfulWriteTargets) {
    const resolved = await fs.resolve(record.path, { cwd: record.cwd, signal });
    if (fs.contains(memoryRootTarget, resolved)) return true;
  }
  return false;
}

function countUserWords(messages: readonly unknown[]): number {
  let words = 0;
  for (const value of messages) {
    const message = value as {
      role?: string;
      content?: ReadonlyArray<{ type?: string; text?: string }>;
    };
    if (message?.role !== "user" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      if (isSystemReminderBlock(block.text)) continue;
      const trimmed = block.text.trim();
      if (!trimmed) continue;
      words += trimmed.split(/\s+/u).filter(Boolean).length;
    }
  }
  return words;
}

/**
 * Returns the newest complete lines of `content` that fit within `maxBytes` UTF-8 bytes.
 * Used only to bound the deduplication context sent to the extraction prompt; on-disk
 * `FACTS.md` is always merged in full.
 */
export function tailLinesWithinBytes(content: string, maxBytes: number): string {
  if (!content || maxBytes <= 0) return "";
  if (Buffer.byteLength(content, "utf8") <= maxBytes) return content;
  const lines = content.trimEnd().split("\n");
  const kept: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(`${line}\n`, "utf8");
    if (bytes + lineBytes > maxBytes) break;
    kept.push(line);
    bytes += lineBytes;
  }
  if (kept.length === 0) return "";
  kept.reverse();
  return `${kept.join("\n")}\n`;
}

const MAX_WRITE_RETRIES = 4;

function defaultWriteIntent(info: { version?: unknown } | undefined): unknown {
  return info?.version !== undefined
    ? { kind: "replaceIfVersion", version: info.version }
    : { kind: "createIfAbsent" };
}

function isWriteConflict(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === "FS_STALE_VERSION" || code === "FS_NOT_OBSERVED";
}

function intentMatchesBase(
  intent: unknown,
  info: { version?: unknown } | undefined,
): boolean {
  if (intent === undefined) return true;
  if (typeof intent !== "object" || intent === null) return true;
  const typed = intent as { kind?: unknown; version?: unknown };
  if (typed.kind === "createIfAbsent") return info === undefined;
  if (typed.kind === "replaceIfVersion") return info?.version !== undefined && typed.version === info.version;
  return true;
}

async function writeWithConflictRetry(
  ctx: ExtractionContext,
  agent: AgentLike,
  policy: SandboxExecutionPolicy,
  fileTarget: unknown,
  initialInfo: { type: string; version?: unknown } | undefined,
  initialContent: string,
  computeNext: (current: string) => string,
  signal: AbortSignal,
): Promise<boolean> {
  let info = initialInfo;
  let current = initialContent;
  for (let attempt = 0; attempt < MAX_WRITE_RETRIES; attempt += 1) {
    const nextContent = computeNext(current);
    if (nextContent === current) return false;
    const expected = defaultWriteIntent(info);
    const hostIntent = await ctx.waterfall(
      "fs/write-intent",
      fileTarget,
      agent,
      () => expected as undefined,
    );
    if (!intentMatchesBase(hostIntent, info)) {
      if (attempt === MAX_WRITE_RETRIES - 1) {
        throw Object.assign(new Error("Memory file version changed before write"), { code: "FS_STALE_VERSION" });
      }
      signal.throwIfAborted();
      const refreshed = await ctx.fs.stat(fileTarget, signal);
      if (refreshed && refreshed.type !== "file") {
        throw new Error(`Memory target is not a file: ${ctx.fs.processPath(fileTarget)}`);
      }
      info = refreshed;
      current = refreshed ? await ctx.fs.readText(fileTarget, signal) : "";
      continue;
    }
    const intent = hostIntent ?? expected;
    try {
      await ctx.fs.writeText(fileTarget, nextContent, intent, signal, policy);
      return true;
    } catch (error) {
      if (!isWriteConflict(error) || attempt === MAX_WRITE_RETRIES - 1) throw error;
      signal.throwIfAborted();
      const refreshed = await ctx.fs.stat(fileTarget, signal);
      if (refreshed && refreshed.type !== "file") {
        throw new Error(`Memory target is not a file: ${ctx.fs.processPath(fileTarget)}`);
      }
      info = refreshed;
      current = refreshed ? await ctx.fs.readText(fileTarget, signal) : "";
    }
  }
  return false;
}

export function mergeMemoryFacts(existing: string, extracted: string): string {
  const normalizedForDedup = normalizeIndex(existing);
  const seen = new Set(
    normalizedForDedup.split("\n").map(normalizeEntryKey).filter(Boolean),
  );
  const additions: string[] = [];
  for (const line of extracted.split(/\r?\n/u)) {
    const entry = sanitizeEntry(line);
    if (!entry) continue;
    const key = normalizeEntryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    additions.push(entry);
    if (additions.length >= MEMORY_EXTRACTION_MAX_ENTRIES) break;
  }
  if (!additions.length) return existing;
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const prefix =
    existing.length === 0 ? "" : existing.endsWith("\n") ? existing : `${existing}${eol}`;
  return `${prefix}${additions.join(eol)}${eol}`;
}

export function ensureMemoryIndexEntry(existing: string): string {
  const normalizedForDedup = normalizeIndex(existing);
  const key = normalizeEntryKey(MEMORY_EXTRACTION_INDEX_ENTRY);
  if (normalizedForDedup.split("\n").some((line) => normalizeEntryKey(line) === key)) {
    return existing;
  }
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const prefix =
    existing.length === 0 ? "" : existing.endsWith("\n") ? existing : `${existing}${eol}`;
  return `${prefix}${MEMORY_EXTRACTION_INDEX_ENTRY}${eol}`;
}

function settingsFrom(ctx: ExtractionContext): ZcodeContextSettings {
  const service = ctx.get("zcodeSettings") as ZcodeSettingsService | undefined;
  return service?.context() ?? {
    headless: false,
    memoryEnabled: true,
    memoryExtractionEnabled: true,
    compactionEnabled: true,
    microcompactionEnabled: false,
    compactionThreshold: 0.9,
    microcompactionThreshold: 0.7,
    memoryMaxBytes: 32 * 1024,
    workspaceMemoryRoot: ".zcode/memory",
  };
}

function routeOf(agent: AgentLike): { provider: string; model: string } | undefined {
  const logged = agent.session.requestHeader()?.config;
  const provider = logged?.provider ?? agent.options.provider;
  const model = logged?.model ?? agent.options.model;
  return provider && model ? { provider, model } : undefined;
}

function isSystemReminderBlock(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("<system-reminder>") && trimmed.endsWith("</system-reminder>");
}

async function requestEntries(
  ctx: ExtractionContext,
  agent: AgentLike,
  route: { provider: string; model: string },
  messages: unknown[],
  existingFacts: string,
  signal: AbortSignal,
): Promise<string> {
  const text = new Map<number, string>();
  let finish: { kind?: string; failure?: { message?: string } } | undefined;
  const facts = normalizeIndex(existingFacts);
  for await (const chunk of ctx.llm.stream({
    ...route,
    messages: [
      ...messages,
      {
        role: "user",
        content: [{
          type: "text",
          text: `${EXTRACTION_PROMPT}\n\nExisting facts:\n${facts || "(empty)"}`,
        }],
      },
    ],
    maxTokens: MEMORY_EXTRACTION_MAX_TOKENS,
    signal,
    sessionId: agent.session.id,
    purpose: "memory-extraction",
  })) {
    if (chunk.type === "text-delta") {
      const index = Number(chunk.index);
      text.set(index, (text.get(index) ?? "") + String(chunk.text ?? ""));
    } else if (chunk.type === "block-end") {
      const block = chunk.block as { type?: string; text?: string } | undefined;
      if (block?.type === "text") text.set(Number(chunk.index), block.text ?? "");
    } else if (chunk.type === "finish") {
      finish = chunk.reason as typeof finish;
    }
  }
  signal.throwIfAborted();
  if (!finish || finish.kind === "error" || finish.kind === "aborted") {
    throw new Error(finish?.failure?.message ?? "Memory extraction failed");
  }
  return [...text.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, value]) => value)
    .join("\n")
    .trim();
}

function normalizeIndex(value: string): string {
  const trimmed = value.replace(/\r\n/gu, "\n").trimEnd();
  return trimmed ? `${trimmed}\n` : "";
}

function sanitizeEntry(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("- ") || trimmed.length > MEMORY_EXTRACTION_MAX_ENTRY_CHARS) {
    return undefined;
  }
  if (trimmed === "- " || /[\r\n]/u.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeEntryKey(line: string): string {
  return line.trim().replace(/\s+/gu, " ").toLocaleLowerCase();
}
