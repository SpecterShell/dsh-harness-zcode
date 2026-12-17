/** Builds a one-request projection of older tool results while preserving session history. */

export const MICROCOMPACT_ENABLED_BY_DEFAULT = false;
export const MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS = 5;
export const MICROCOMPACT_MIN_TOKEN_SAVINGS = 256;
export const MICROCOMPACT_CLEARED_TEXT = "[Old tool result content cleared]";
export const DEFAULT_MICROCOMPACT_COMPACTABLE_TOOLS = [
  "Read",
  "Bash",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "Edit",
  "Write",
  "ApplyPatch",
] as const;

const COMPACTABLE_TOOL_SET = new Set<string>(DEFAULT_MICROCOMPACT_COMPACTABLE_TOOLS);

export interface MicrocompactEntry {
  readonly kind: "tool-result" | "message";
  readonly text: string;
  readonly compactable?: boolean;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  readonly hasMedia?: boolean;
  /** Groups parallel tool results emitted under the same assistant turn. */
  readonly groupId?: number;
}

export interface MicrocompactResult {
  readonly entries: readonly MicrocompactEntry[];
  readonly applied: boolean;
  readonly clearedMessageCount: number;
  readonly clearedToolCallIds: readonly string[];
  readonly preTokens: number;
  readonly postTokens: number;
  readonly tokensSaved: number;
}

/**
 * Replaces older eligible tool results only if estimated savings meet the configured floor.
 * Groups parallel tool results belonging to the same assistant turn and keeps the newest
 * `keepRecentToolResults` groups intact.
 *
 * @param entries - Conversation entries in chronological order.
 * @param options - Enable flag, token thresholds, estimator and number of recent eligible groups to preserve.
 */
export function microcompact(
  entries: readonly MicrocompactEntry[],
  options: {
    readonly enabled?: boolean;
    readonly thresholdTokens: number;
    readonly keepRecentToolResults?: number;
    readonly minTokenSavings?: number;
    readonly estimateTokens?: (text: string) => number;
    readonly compactableToolNames?: ReadonlySet<string> | readonly string[];
  },
): MicrocompactResult {
  const estimate = options.estimateTokens ?? ((text: string) => Math.ceil(text.length / 4));
  const preTokens = entries.reduce((sum, entry) => sum + estimate(entry.text), 0);
  const disabled = options.enabled !== true || preTokens < options.thresholdTokens;
  if (disabled) return unchanged(entries, preTokens);

  const allowedTools = options.compactableToolNames
    ? options.compactableToolNames instanceof Set
      ? options.compactableToolNames
      : new Set(options.compactableToolNames)
    : COMPACTABLE_TOOL_SET;

  // Group eligible tool results by `groupId` (assistant call ownership) even when
  // ordinary messages or reminders intervene between results of the same call group.
  const groups: Array<Array<{ index: number; entry: MicrocompactEntry }>> = [];
  const groupsById = new Map<number, Array<{ index: number; entry: MicrocompactEntry }>>();

  entries.forEach((entry, index) => {
    if (entry.kind !== "tool-result") return;
    if (entry.compactable === false) return;
    if (entry.isError === true) return;
    if (entry.hasMedia === true) return;
    if (entry.text === MICROCOMPACT_CLEARED_TEXT) return;
    if (entry.toolName !== undefined && !allowedTools.has(entry.toolName)) return;

    if (entry.groupId !== undefined) {
      let group = groupsById.get(entry.groupId);
      if (!group) {
        group = [];
        groupsById.set(entry.groupId, group);
        groups.push(group);
      }
      group.push({ index, entry });
    } else {
      groups.push([{ index, entry }]);
    }
  });

  const keep = Math.max(1, options.keepRecentToolResults ?? MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS);
  const clearGroupCount = Math.max(0, groups.length - keep);
  if (clearGroupCount === 0) return unchanged(entries, preTokens);

  const toClear = groups.slice(0, clearGroupCount).flat();
  const clearIndexes = new Set(toClear.map((item) => item.index));
  const clearedToolCallIds = toClear
    .map((item) => item.entry.toolCallId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  const projected = entries.map((entry, index) =>
    clearIndexes.has(index)
      ? { ...entry, text: MICROCOMPACT_CLEARED_TEXT }
      : entry,
  );
  const postTokens = projected.reduce((sum, entry) => sum + estimate(entry.text), 0);
  const tokensSaved = preTokens - postTokens;
  if (tokensSaved < (options.minTokenSavings ?? MICROCOMPACT_MIN_TOKEN_SAVINGS)) {
    return unchanged(entries, preTokens);
  }
  return {
    entries: projected,
    applied: clearIndexes.size > 0,
    clearedMessageCount: clearIndexes.size,
    clearedToolCallIds,
    preTokens,
    postTokens,
    tokensSaved,
  };
}

interface RuntimeAgent {
  readonly session: {
    readonly id: string;
    readonly seq?: number;
    deriveMessages(): unknown[];
    eventAt?(seq: number): { type?: string; data?: Record<string, unknown> } | undefined;
  };
}

interface RuntimeContext {
  root?: Pick<RuntimeContext, "on">;
  provide(name: "microcompaction", service: unknown): void;
  on(
    event: "llm/stream",
    listener: (
      options: Record<string, unknown> & {
        sessionId?: string;
        messages?: unknown[];
        purpose?: string;
        signal?: AbortSignal;
      },
      next: () => AsyncIterable<Record<string, unknown>>,
    ) => AsyncIterable<Record<string, unknown>>,
  ): void;
  on(
    event: "agent/request",
    listener: (
      payload: { agent?: RuntimeAgent; signal?: AbortSignal },
      next: () => Promise<unknown>,
    ) => Promise<unknown>,
  ): void;
  on(
    event: "agent/turn-stopping" | "agent/error" | "agent/disposed",
    listener: (payload: { agent?: RuntimeAgent }) => void,
  ): void;
}

export interface RuntimeMicrocompactionSettings {
  readonly enabled: boolean;
  readonly threshold: number;
}

interface PendingMicrocompaction {
  readonly clearedToolCallIds: ReadonlySet<string>;
  readonly replacementText: string;
  signal?: AbortSignal;
  abortListener?: () => void;
}

/**
 * Registers host-triggered microcompaction and applies targeted tool-result replacements
 * strictly to the next primary (`purpose === undefined`) stream for that session.
 *
 * Auxiliary streams (`purpose !== undefined`, e.g. compaction / memory-extraction) pass
 * through without consuming or invalidating pending state. Outgoing messages not in
 * `clearedToolCallIds` (system prompts, reminders, restored files, newer messages) are
 * always preserved verbatim.
 *
 * @param ctx - Service registry and stream/lifecycle hook provider.
 * @param config - Supplies current enablement and context-window threshold on each call.
 */
export function applyMicrocompaction(
  ctx: RuntimeContext,
  config: { settings: () => RuntimeMicrocompactionSettings },
): void {
  const pending = new Map<string, PendingMicrocompaction>();
  const activeSignals = new Map<string, AbortSignal>();

  const clearActiveSignal = (sessionId: string | undefined): void => {
    if (!sessionId) return;
    activeSignals.delete(sessionId);
  };

  const trackActiveSignal = (sessionId: string, signal: AbortSignal): void => {
    // Retain the captured signal even if it is already aborted or later aborts, until
    // the request's primary stream consumes it, a newer request replaces it, or the
    // agent disposes — so unsignaled `compactIfNeeded()` calls never lose cancellation state.
    activeSignals.set(sessionId, signal);
  };

  const clearPending = (sessionId: string | undefined): void => {
    if (!sessionId) return;
    const entry = pending.get(sessionId);
    if (!entry) return;
    if (entry.signal && entry.abortListener) {
      entry.signal.removeEventListener("abort", entry.abortListener);
    }
    pending.delete(sessionId);
  };

  const bindSignal = (sessionId: string, signal: AbortSignal | undefined): void => {
    if (!signal) return;
    const entry = pending.get(sessionId);
    if (!entry) return;
    if (signal.aborted) {
      clearPending(sessionId);
      return;
    }
    if (entry.signal === signal) return;
    // Never rebind an entry already bound to a different request signal:
    // a new request signal means the prior staged projection is stale and must be discarded.
    if (entry.signal !== undefined) {
      clearPending(sessionId);
      return;
    }
    const listener = () => clearPending(sessionId);
    entry.signal = signal;
    entry.abortListener = listener;
    signal.addEventListener("abort", listener, { once: true });
  };

  const service = {
    /**
     * Stages targeted tool-call ID replacements if context pressure and estimated savings both qualify.
     * @param agent - Session that will issue the projected request.
     * @param input - Estimated context size in tokens and optional window size / signal.
     */
    compactIfNeeded(
      agent: RuntimeAgent,
      input: { estimatedTokens: number; contextWindow?: number; signal?: AbortSignal },
    ) {
      const settings = config.settings();
      const contextWindow = input.contextWindow ?? requestContextWindow(agent);
      if (
        !settings.enabled ||
        !contextWindow ||
        input.estimatedTokens < contextWindow * settings.threshold
      ) {
        return { applied: false, cleared: 0, tokensSaved: 0 };
      }
      const messages = agent.session.deriveMessages();
      const entries = buildEntriesFromMessages(messages);
      const result = microcompact(entries, {
        enabled: true,
        thresholdTokens: 0,
      });
      if (!result.applied || result.clearedToolCallIds.length === 0) {
        return { applied: false, cleared: 0, tokensSaved: 0 };
      }
      const signalToBind = input.signal ?? activeSignals.get(agent.session.id);
      if (signalToBind?.aborted) {
        clearPending(agent.session.id);
        return { applied: false, cleared: 0, tokensSaved: 0 };
      }
      clearPending(agent.session.id);
      pending.set(agent.session.id, {
        clearedToolCallIds: new Set(result.clearedToolCallIds),
        replacementText: MICROCOMPACT_CLEARED_TEXT,
      });
      if (signalToBind) bindSignal(agent.session.id, signalToBind);
      return {
        applied: true,
        cleared: result.clearedMessageCount,
        tokensSaved: result.tokensSaved,
      };
    },
  };
  ctx.provide("microcompaction", service);

  // Bind primary request AbortSignal when available; if an entry was already bound
  // to a different request signal, discard the stale projection instead of rebinding.
  ctx.on("agent/request", (payload, next) => {
    const sessionId = payload.agent?.session?.id;
    if (sessionId && payload.signal) {
      trackActiveSignal(sessionId, payload.signal);
      bindSignal(sessionId, payload.signal);
    }
    return next();
  });

  // Clear unused pending state and active request signals on turn end, error, or agent disposal.
  for (const event of ["agent/turn-stopping", "agent/error", "agent/disposed"] as const) {
    ctx.on(event, (payload) => {
      clearActiveSignal(payload.agent?.session?.id);
      clearPending(payload.agent?.session?.id);
    });
  }

  ctx.on("llm/stream", (options, next) => {
    // Auxiliary streams (compaction, memory extraction, titles) must neither consume
    // nor invalidate the primary turn's staged microcompaction.
    if (options.purpose !== undefined) return next();
    const sessionId = options.sessionId;
    if (!sessionId) return next();
    const staged = pending.get(sessionId);
    if (!staged) {
      // Primary request started without a staged projection: expire any previous
      // active request signal once this primary stream finishes so a later staging
      // call without an explicit signal cannot bind to a finished request's signal.
      if (activeSignals.get(sessionId) === options.signal) {
        clearActiveSignal(sessionId);
      }
      return next();
    }

    // If a bound signal does not match this primary stream, discard stale state and pass through.
    if (staged.signal !== undefined && options.signal !== staged.signal) {
      clearPending(sessionId);
      if (activeSignals.get(sessionId) === staged.signal) {
        clearActiveSignal(sessionId);
      }
      return next();
    }

    clearPending(sessionId);
    if (activeSignals.get(sessionId) === options.signal) {
      clearActiveSignal(sessionId);
    }
    if (!Array.isArray(options.messages) || options.messages.length === 0) {
      return next();
    }

    const projectedMessages = applyTargetedReplacements(
      options.messages,
      staged.clearedToolCallIds,
      staged.replacementText,
    );

    return (async function* () {
      const original = options.messages;
      options.messages = projectedMessages;
      try {
        yield* next();
      } finally {
        if (original) options.messages = original;
        else delete options.messages;
      }
    })();
  });
}

/**
 * Converts derived DSH session messages into grouped `MicrocompactEntry` records.
 * Resolves tool names from prior assistant `tool-call` blocks by call ID and groups
 * parallel tool results belonging to the same assistant turn.
 */
function buildEntriesFromMessages(messages: readonly unknown[]): MicrocompactEntry[] {
  const callIdToToolName = new Map<string, string>();
  const callIdToGroupId = new Map<string, number>();
  let groupSeq = 0;

  return messages.map((raw) => {
    const message = raw as {
      role?: string;
      callId?: string;
      toolCallId?: string;
      toolName?: string;
      isError?: boolean;
      content?: Array<{ type?: string; text?: string; id?: string; name?: string }>;
    };

    if (message.role === "assistant") {
      const toolCalls = Array.isArray(message.content)
        ? message.content.filter((b) => b?.type === "tool-call")
        : [];
      if (toolCalls.length > 0) {
        groupSeq += 1;
        const assistantGroupId = groupSeq;
        for (const call of toolCalls) {
          if (typeof call.id === "string") {
            callIdToGroupId.set(call.id, assistantGroupId);
            if (typeof call.name === "string") {
              callIdToToolName.set(call.id, call.name);
            }
          }
        }
      }
      return {
        kind: "message",
        text: extractText(message.content),
        compactable: false,
      };
    }

    if (message.role === "tool") {
      const callId = message.callId ?? message.toolCallId;
      const toolName = message.toolName ?? (callId ? callIdToToolName.get(callId) : undefined);
      const groupId = callId ? callIdToGroupId.get(callId) : undefined;
      const hasMedia = hasMediaBlocks(message.content);
      const isError = message.isError === true;
      const text = extractText(message.content);
      return {
        kind: "tool-result",
        text,
        compactable:
          typeof callId === "string" &&
          callId.length > 0 &&
          !isError &&
          !hasMedia &&
          (toolName === undefined || COMPACTABLE_TOOL_SET.has(toolName)),
        ...(callId ? { toolCallId: callId } : {}),
        ...(toolName ? { toolName } : {}),
        isError,
        hasMedia,
        ...(groupId !== undefined ? { groupId } : {}),
      };
    }

    return {
      kind: "message",
      text: extractText(message.content),
      compactable: false,
    };
  });
}

/**
 * Transforms only `role === "tool"` messages in the outgoing request whose call ID is in
 * `clearedToolCallIds` and that are still non-error and non-media. All other messages stay
 * verbatim (preserving reminders, system prompt updates, restored files, and newer messages).
 */
function applyTargetedReplacements(
  messages: readonly unknown[],
  clearedToolCallIds: ReadonlySet<string>,
  replacementText: string,
): unknown[] {
  return messages.map((raw) => {
    const message = raw as Record<string, unknown> & {
      role?: string;
      callId?: string;
      toolCallId?: string;
      isError?: boolean;
      content?: Array<Record<string, unknown> & { type?: string }>;
    };
    if (message?.role !== "tool") return raw;
    const callId = message.callId ?? message.toolCallId;
    if (typeof callId !== "string" || !clearedToolCallIds.has(callId)) return raw;
    if (message.isError === true || hasMediaBlocks(message.content)) return raw;
    return replaceAllTextBlocks(message, replacementText);
  });
}

/**
 * Replaces all text blocks in a cleared tool result with a single cleared text block,
 * preserving any non-text blocks if present.
 */
function replaceAllTextBlocks(
  message: Record<string, unknown> & {
    content?: Array<Record<string, unknown> & { type?: string }>;
  },
  text: string,
): Record<string, unknown> {
  const blocks = message.content ?? [];
  let emitted = false;
  const nextContent: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (!emitted) {
        emitted = true;
        nextContent.push({ ...block, text });
      }
      continue;
    }
    nextContent.push(block);
  }
  if (!emitted) nextContent.push({ type: "text", text });
  return { ...message, content: nextContent };
}

function extractText(content: ReadonlyArray<{ type?: string; text?: string }> | undefined): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text!)
    .join("\n");
}

function hasMediaBlocks(
  content: ReadonlyArray<{ type?: string }> | undefined,
): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      block !== null &&
      typeof block === "object" &&
      (block.type === "image" || block.type === "video" || block.type === "file"),
  );
}

/**
 * Reads the window reported by the most recent request/context event.
 * @param agent - Session whose context window is needed.
 */
function requestContextWindow(agent: RuntimeAgent): number | undefined {
  if (!agent.session.eventAt || agent.session.seq === undefined) return undefined;
  for (let seq = agent.session.seq - 1; seq >= 0; seq -= 1) {
    const event = agent.session.eventAt(seq);
    if (event?.type !== "request/context") continue;
    const value = event.data?.contextWindow;
    return typeof value === "number" ? value : undefined;
  }
  return undefined;
}

/**
 * Reports an unapplied projection with zero savings and the original entries.
 * @param entries - Input conversation in chronological order.
 * @param tokens - Estimated input token count.
 */
function unchanged(
  entries: readonly MicrocompactEntry[],
  tokens: number,
): MicrocompactResult {
  return {
    entries,
    applied: false,
    clearedMessageCount: 0,
    clearedToolCallIds: [],
    preTokens: tokens,
    postTokens: tokens,
    tokensSaved: 0,
  };
}
