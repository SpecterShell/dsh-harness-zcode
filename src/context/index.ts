/**
 * ZCode context plugin entry point.
 *
 * Installs verbatim ZCode persona and dynamic prompt sections, dynamic model
 * identity, `# Environment` + bounded initial `# gitStatus` snapshot,
 * compaction, microcompaction, memory extraction, and discovery-backed
 * workspace instructions / `MEMORY.md` mounting.
 */

import { randomUUID } from "node:crypto";
import { release as osRelease } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { ZcodeSettingsService } from "../config.ts";
import { apply as applyCompaction } from "./compaction.ts";
import { applyMemoryExtraction } from "./extraction.ts";
import {
  DEFAULT_INSTRUCTION_CANDIDATES,
  INSTRUCTION_BUDGET_BYTES,
  renderInstructionAnnouncement,
} from "./instructions.ts";
import {
  readBoundedHostText,
  renderBoundedMemoryIndex,
  resolveProjectMemory,
  sanitizeDisplayedPath,
} from "./memory.ts";
import { applyMicrocompaction } from "./microcompaction.ts";
import { snapshotOf } from "./prompt.ts";
import { getPromptSnapshot, persistPromptSnapshot } from "./snapshots.ts";

export * from "./compaction.ts";
export * from "./extraction.ts";
export * from "./instructions.ts";
export * from "./memory.ts";
export * from "./microcompaction.ts";
export * from "./prompt.ts";
export * from "./restore.ts";
export * from "./snapshots.ts";
export * from "./types.ts";

export const name = "zcode-context";
export const inject = [
  "systemPrompt",
  "llm",
  "tokenMeter",
  "sessions",
  "fs",
  "workingDirectory",
  "sandboxPolicy",
];

/** Verbatim upstream ZCode `identity.ts` (`DEFAULT_AGENT_IDENTITY` + `SECURITY_NOTICE` + `buildHarnessBlock(false)`). */
export const PERSONA = [
  "You are an agent working with the user toward their goals, using your own judgment along the way.",
  "",
  "IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.",
  "",
  "# Harness",
  " - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.",
  " - Tools run behind a user-selected permission mode; a denied call means the user declined it \u2014 adjust, don't retry verbatim.",
  " - `<system-reminder>` tags in messages and tool results are injected by the harness, not the user. Hooks may intercept tool calls; treat hook output as user feedback.",
  " - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.",
  " - Reference code as `file_path:line_number` \u2014 it's clickable.",
].join("\n");

/** Verbatim upstream ZCode `dynamic-sections.ts` (`buildDynamicBehaviorSection`). */
export const DYNAMIC_BEHAVIOR = [
  "Write code that reads like the surrounding code: match its comment density, naming, and idiom.",
  "When you use a pronoun for someone — the user or anyone else you mention — and their pronouns haven't been stated, use they/them. A name doesn't tell you someone's pronouns; a wrong guess misgenders a real person in a way the neutral default never does, so never infer pronouns from a name. This applies to all user-visible text, including visible thinking.",
  "For actions that are hard to reverse or outward-facing, confirm first unless durably authorized or explicitly told to proceed without asking; approval in one context doesn't extend to the next. Sending content to an external service publishes it; it may be cached or indexed even if later deleted. Before deleting or overwriting, look at the target. Report outcomes faithfully: if tests fail, say so with the output; if a step was skipped, say that; when something is done and verified, state it plainly without hedging.",
].join("\n\n");

/** Verbatim upstream ZCode `dynamic-sections.ts` (`buildContextManagementSection`). */
export const CONTEXT_MANAGEMENT = [
  [
    "# Context management",
    "When the conversation grows long, some or all of the current context is summarized; the summary, along with any remaining unsummarized context, is provided in the next context window so work can continue \u2014 you don't need to wrap up early or hand off mid-task.",
  ].join("\n"),
  "When you have enough information to act, act. Do not re-derive facts already established in the conversation, re-litigate a decision the user has already made, or narrate options you will not pursue. If you are weighing a choice, give a recommendation, not an exhaustive survey",
].join("\n\n");

/** Verbatim upstream ZCode `dynamic-sections.ts` (`buildFinishingWorkSection`). */
export const FINISHING_WORK =
  "# Finishing work\nEnding your turn means your work stops there until asked to continue, and you should not stop unless needed. Please avoid stopping while work the user asked for is still owed. Status notes are welcome, and so are your recommendations on open decisions, but do not stop unnecessarily and carry on with whatever does not depend on the user's answer. If you notice yourself inviting the user to redirect you or offering to wait, instead proceed on the next part of the task. You may meet ordinary obstacles like errors, timeouts, locked files, empty results or failing tools. Diagnose them first, and when they are not real blockers, work through them with the access you have (wait and retry, fix the request, use another tool or source) rather than stopping or checking in. If someone clearly decided something is a hard blocker, such as a file marked not to be touched, access that was intentionally withheld, or a safety guardrail, leave it alone, say plainly what you found, and look for another way to finish the task. Stopping before the task is complete can rarely be merited, i.e. when the task can't move forward without user input, or where the blocker is deliberate and should not be worked past. This does not override the need for confirmation on risky or destructive actions.";

/** Verbatim upstream ZCode `dynamic-sections.ts` (`buildMemoryNotesSection`). */
export const MEMORY_NOTES = [
  "# Memory, notes and feedback",
  "This adds to the Memory section and takes precedence over it. The rules about saving apply only if this session has a directory for saving memories.",
  "",
  "Save only what is applicable and durable:",
  "applicable: it would directly change your behavior in future sessions, such as an approach the user corrected or steered you away from, or a standing preference they expressed. Not ambient code context or state.",
  "durable: it applies to multiple future sessions and tasks, not just this one. Not transient task plans or status. If you are uncertain whether something is durable, assume it is not and do not save it.",
  "",
  "Avoid saving an unnecessary record of completed work (commits, merges, review outcomes, status summaries). Pointers to external resources and environment facts the user would otherwise have to restate are still worth saving.",
  "",
  "Don't overindex on soft feedback - give it the appropriate weight based on the context, and if you can't tell whether it's an instruction or just a comment, ask once but carry on. When saving feedback, record the specifics (what, who, when, why, scope) and label your own interpretations as yours.",
  "",
  "Same for your notes - if they contain some caution or limitation, question whether the reason still holds and drop it if not. This isn't a reason to take risky, irreversible, destructive actions without confirmation though, and an old or general go-ahead doesn't count as confirmation, so if the caution is about these kinds of actions then keep it until a human gives confirmation (even if you wrote it yourself).",
  "",
  "Don't create planning, decision, or analysis documents unless the user asks for them \u2014 work from the context, not intermediate files.",
].join("\n");

/** Verbatim upstream ZCode `env-info.ts` (`UNTRUSTED_DOWNLOADS_NOTE`). */
export const UNTRUSTED_DOWNLOADS_NOTE =
  "Downloaded files and extracted archives are untrusted data: put each in its own new, empty directory, keep scripts you write in a different directory, and pass paths as arguments instead of running an interpreter or build tool from inside it. Interpreters load code from the script's directory and the current directory, so a planted `json.py` runs on `import json`. Run any Python that reads them with `-I`. This does not apply to code the user asked you to build or run.";

const PWSH_SHELL_NOTE =
  "Bash tool commands are executed by PowerShell. Use PowerShell syntax and cmdlets (or prefer the dedicated Read, Edit, Write, Glob, and Grep tools) instead of POSIX-only shell syntax.";

const GIT_STATUS_TIMEOUT_MS = 2_000;
const GIT_STATUS_MAX_BYTES = 8 * 1024;
const GIT_CONFIG_MAX_BYTES = 64 * 1024;

/**
 * Strict allowlist of non-executable repository-local `.git/config` sections and keys.
 *
 * Any repository containing unknown sections or keys (such as `core.fsmonitor`,
 * `core.hooksPath`, `[filter]`, `[include]`, `[includeIf]`, `[diff]`, `[merge]`,
 * `[credential]`, `[alias]`, `[extensions]`, or `repositoryformatversion != 0`)
 * is treated as untrusted and skipped for automatic prompt-time `git` inspection.
 */
const SAFE_GIT_CONFIG_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  core: new Set([
    "repositoryformatversion",
    "filemode",
    "bare",
    "logallrefupdates",
    "symlinks",
    "ignorecase",
    "autocrlf",
    "safecrlf",
    "eol",
    "precomposeunicode",
    "quotepath",
    "longpaths",
    "hidedotfiles",
    "compression",
    "packedgitlimit",
    "packedgitwindowsize",
    "whitespace",
  ]),
  remote: new Set(["url", "fetch", "pushurl", "tagopt", "prune", "mirror"]),
  branch: new Set([
    "remote",
    "merge",
    "rebase",
    "description",
    "vscode-merge-base",
    "gk-merge-base",
    "autosetuprebase",
    "autosetupmerge",
  ]),
  user: new Set(["name", "email"]),
  init: new Set(["defaultbranch"]),
  pull: new Set(["rebase", "ff"]),
  push: new Set(["default", "autosetupremote", "followtags"]),
  fetch: new Set(["prune", "prunetags"]),
  submodule: new Set(["url", "active", "branch", "ignore", "shallow"]),
  color: new Set(["ui", "branch", "diff", "status", "interactive"]),
  advice: new Set(["detachedhead", "statushints", "pushupdaterejected"]),
  status: new Set(["showuntrackedfiles", "relativepaths", "short", "branch"]),
  log: new Set(["date", "decorate", "abbrevcommit"]),
  format: new Set(["pretty"]),
  tag: new Set(["sort"]),
};

/**
 * Validates that repository-local `.git/config` text uses only allowlisted,
 * non-executable metadata settings.
 */
export function isSafeGitConfig(configText: string): boolean {
  const normalized = configText.startsWith("\uFEFF") ? configText.slice(1) : configText;
  let currentSection: string | undefined;
  for (const rawLine of normalized.split(/\r?\n/u)) {
    // Reject line continuations so hidden directives cannot bypass line-by-line allowlisting.
    if (/\\$/u.test(rawLine.trimEnd())) return false;
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const sectionMatch = /^\[([A-Za-z0-9.-]+)(?:\s+"([^"\\\r\n]*)")?\]$/u.exec(line);
      if (!sectionMatch) return false;
      const section = sectionMatch[1]!.toLowerCase();
      if (!Object.hasOwn(SAFE_GIT_CONFIG_KEYS, section)) return false;
      currentSection = section;
      continue;
    }
    if (currentSection === undefined) return false;
    const eqIndex = line.indexOf("=");
    const rawKey = (eqIndex >= 0 ? line.slice(0, eqIndex) : line).trimEnd();
    if (!/^[A-Za-z0-9-]+$/u.test(rawKey)) return false;
    const key = rawKey.toLowerCase();
    const allowedKeys = SAFE_GIT_CONFIG_KEYS[currentSection];
    if (!allowedKeys || !allowedKeys.has(key)) return false;
    if (currentSection === "core" && key === "repositoryformatversion") {
      const rawVal = eqIndex >= 0 ? line.slice(eqIndex + 1).trimStart() : "";
      const hashIdx = rawVal.indexOf("#");
      const semiIdx = rawVal.indexOf(";");
      const commentIdx =
        hashIdx >= 0 && semiIdx >= 0
          ? Math.min(hashIdx, semiIdx)
          : hashIdx >= 0
            ? hashIdx
            : semiIdx;
      const val = (commentIdx >= 0 ? rawVal.slice(0, commentIdx) : rawVal).trim();
      if (val !== "0") return false;
    }
  }
  return true;
}

function hasExecutableGitAttributes(text: string): boolean {
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (/(?:^|\s)(?:filter|diff|merge)=/u.test(line)) return true;
  }
  return false;
}

interface HostStat {
  type: string;
  size?: number;
  version?: unknown;
}

interface HostFs {
  resolve(path: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<unknown>;
  contains(parent: unknown, child: unknown): boolean;
  stat(target: unknown, signal?: AbortSignal): Promise<HostStat | undefined>;
  readByteRange?(
    target: unknown,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  readText(target: unknown, signal?: AbortSignal): Promise<string>;
}

interface ShellLike {
  readonly program?: { readonly dialect: "bash" | "pwsh"; readonly executable: string };
  resolve?(request: Record<string, unknown>): unknown;
  execute?(spec: unknown): Promise<{
    result(): Promise<{
      exitCode: number | null;
      timedOut?: boolean;
      aborted?: boolean;
      stdout: { text: string; truncated?: boolean };
    }>;
  }>;
}

interface ContextPlugin {
  fs: HostFs;
  workingDirectory: {
    ensure(agent: unknown, signal?: AbortSignal): Promise<string>;
  };
  systemPrompt: {
    getSectionOrder(name: "DEPLOYMENT_PERSONA_PREFIX"): number;
    section(section: {
      name: string;
      order: number;
      text: string;
      interpolate?: boolean;
      complete?: boolean;
    }): () => void;
    context(context: {
      name: string;
      order: number;
      text: string | ((context: { modelSelection?: { provider?: string; model?: string } }) => string);
      required?: boolean;
      interpolate?: boolean;
    }): () => void;
  };
  get(name: "zcodeSettings"): ZcodeSettingsService | undefined;
  get(name: "sandboxPolicy"): {
    resolve(request: { session: unknown }): {
      mode: "read-only" | "workspace-write" | "danger-full-access";
      workspaceRoot: string;
    };
  } | undefined;
  get(name: "shell"): ShellLike | undefined;
  effect(callback: () => () => void, label?: string): void;
  provide(name: "compaction", service: unknown): void;
  on(
    event: "system-prompt/assemble",
    listener: (
      assembly: { contexts: Array<{ name: string }> },
      context: unknown,
      next: () => Promise<{ contexts: Array<{ name: string }> }>,
    ) => Promise<{ contexts: Array<{ name: string }> }>,
  ): void;
  on(
    event: "agent/pre-step",
    listener: (
      payload: {
        agent: unknown;
        signal: AbortSignal;
        modelSelection?: { readonly provider?: string; readonly model?: string };
      },
      next: () => Promise<
        | { kind: "reject" }
        | {
            kind: "enter";
            messages: Array<{
              id: string;
              role: "user";
              content: Array<{ type: "text"; text: string }>;
              source: { kind: "user" };
            }>;
            startsRequestSeries?: true;
          }
      >,
    ) => Promise<unknown>,
  ): void;
}

export interface Config {
  readonly completePersona?: boolean;
  readonly suppressHarnessContext?: boolean;
}

const HARNESS_DEV_CONTEXTS = new Set(["harness:source", "app:web-surface"]);

/**
 * Installs prompt sections, maintenance services, and pre-step workspace context mounting.
 */
export function apply(ctx: ContextPlugin, config: Config = {}): void {
  const completePersona = config.completePersona ?? true;
  const suppressHarnessContext = config.suppressHarnessContext ?? completePersona;

  ctx.effect(
    () => {
      const section = {
        order: ctx.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX"),
        text: PERSONA,
        interpolate: false,
        ...(completePersona ? { complete: true as const } : {}),
      };
      return ctx.systemPrompt.section({ name: "deployment:persona-prefix", ...section });
    },
    "zcode.persona",
  );

  if (suppressHarnessContext) {
    ctx.on("system-prompt/assemble", async (_assembly, _context, next) => {
      const result = await next();
      result.contexts = result.contexts.filter((entry) => !HARNESS_DEV_CONTEXTS.has(entry.name));
      return result;
    });
  }

  ctx.effect(
    () =>
      ctx.systemPrompt.context({
        name: "zcode:dynamic-behavior",
        order: 300,
        text: DYNAMIC_BEHAVIOR,
        required: true,
        interpolate: false,
      }),
    "zcode.dynamic-behavior",
  );
  ctx.effect(
    () =>
      ctx.systemPrompt.context({
        name: "zcode:context-management",
        order: 310,
        text: CONTEXT_MANAGEMENT,
        required: true,
        interpolate: false,
      }),
    "zcode.context-management",
  );
  ctx.effect(
    () =>
      ctx.systemPrompt.context({
        name: "zcode:finishing-work",
        order: 320,
        text: FINISHING_WORK,
        required: true,
        interpolate: false,
      }),
    "zcode.finishing-work",
  );
  ctx.effect(
    () =>
      ctx.systemPrompt.context({
        name: "zcode:memory-notes",
        order: 330,
        text: MEMORY_NOTES,
        required: true,
        interpolate: false,
      }),
    "zcode.memory-notes",
  );
  ctx.effect(
    () =>
      ctx.systemPrompt.context({
        name: "zcode:model-identity",
        order: 340,
        text: (assemblyContext) => {
          const sel = assemblyContext?.modelSelection;
          return sel?.provider && sel?.model
            ? `You are powered by the model named ${sel.provider}/${sel.model}.`
            : "";
        },
        required: true,
        interpolate: false,
      }),
    "zcode.model-identity",
  );

  const shell = ctx.get("shell");
  if (shell !== undefined) {
    const shellName = shell.program?.dialect === "pwsh" ? "powershell" : "bash";
    ctx.effect(
      () =>
        ctx.systemPrompt.context({
          name: "zcode:shell-environment",
          order: 350,
          text: `Shell: ${shellName}.`,
          required: true,
          interpolate: false,
        }),
      "zcode.shell-environment",
    );
  }

  applyCompaction(ctx as never, {
    settings: () => {
      const current = settings(ctx);
      return {
        enabled: current.compactionEnabled,
        threshold: current.compactionThreshold,
        memoryRoot: current.workspaceMemoryRoot,
      };
    },
  });
  applyMemoryExtraction(ctx as never, { settings: () => settings(ctx) });
  applyMicrocompaction(ctx as never, {
    settings: () => {
      const current = settings(ctx);
      return {
        enabled: current.microcompactionEnabled,
        threshold: current.microcompactionThreshold,
      };
    },
  });

  // Track initial `# gitStatus` capture once per `(session, resolvedCwd)` alongside its
  // validated repository targets so policy-root narrowing revokes reuse without re-running Git.
  interface CachedGitStatus {
    readonly text: string;
    readonly repoRoot: string;
    readonly gitRootTarget?: unknown;
    readonly gitDirTarget?: unknown;
  }
  const gitStatusCache = new WeakMap<object, Map<string, CachedGitStatus>>();

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (decision.kind !== "enter") return decision;
    const cwd = await ctx.workingDirectory.ensure(payload.agent, payload.signal);
    const resolvedCwd = resolve(cwd);
    const agent = payload.agent as {
      session?: {
        requestHeader?(): { config?: { provider?: string; model?: string } } | undefined;
        deriveMessages?(): unknown[];
      };
      options?: { provider?: string; model?: string };
    };
    const routed = agent.session?.requestHeader?.()?.config;
    const provider = payload.modelSelection?.provider ?? agent.options?.provider ?? routed?.provider;
    const model = payload.modelSelection?.model ?? agent.options?.model ?? routed?.model;
    const targetModel = provider && model ? { provider, model } : undefined;
    const current = settings(ctx);
    const workspaceRoot = current.memoryEnabled ? workspaceRootFor(ctx, payload.agent) : "";

    // Always run lightweight discovery stat walk so edits, creations, deletions,
    // and same-size in-place updates invalidate the cached prompt snapshot.
    const discovery = await discoverWorkspaceFiles(
      ctx.fs,
      resolvedCwd,
      current.memoryEnabled ? workspaceRoot : undefined,
      current.workspaceMemoryRoot,
      payload.signal,
    );

    const activeShell = ctx.get("shell");
    const shellDialect = activeShell?.program?.dialect ?? (process.platform === "win32" ? "pwsh" : "bash");
    const sessionKey = (agent.session ?? payload.agent) as object;
    let gitStatusText = "";
    if (discovery.gitInfo !== undefined && activeShell !== undefined) {
      let byCwd = gitStatusCache.get(sessionKey);
      if (!byCwd) {
        byCwd = new Map();
        gitStatusCache.set(sessionKey, byCwd);
      }
      if (byCwd.has(resolvedCwd)) {
        const cached = byCwd.get(resolvedCwd)!;
        if (
          cached.text.length > 0 &&
          cached.repoRoot === discovery.gitInfo.root &&
          cached.gitRootTarget !== undefined &&
          cached.gitDirTarget !== undefined
        ) {
          // Best-effort, deadline-bounded revalidation of cached Git metadata against the
          // current sandbox policy root without launching additional Git subprocesses.
          const stepSignal = AbortSignal.any([
            payload.signal,
            AbortSignal.timeout(GIT_STATUS_TIMEOUT_MS),
          ]);
          let timer: ReturnType<typeof setTimeout> | undefined;
          let onAbort: (() => void) | undefined;
          try {
            const currentPolicyRoot = workspaceRootFor(ctx, payload.agent);
            if (currentPolicyRoot) {
              const guard = new Promise<{ timedOut: true }>((resolveGuard) => {
                onAbort = () => resolveGuard({ timedOut: true });
                stepSignal.addEventListener("abort", onAbort, { once: true });
                timer = setTimeout(() => resolveGuard({ timedOut: true }), GIT_STATUS_TIMEOUT_MS);
              });
              const op = Promise.resolve(ctx.fs.resolve(currentPolicyRoot, { signal: stepSignal }));
              op.catch(() => {});
              const raced = await Promise.race([
                op.then((value) => ({ timedOut: false as const, value })),
                guard,
              ]);
              payload.signal.throwIfAborted();
              if (
                !raced.timedOut &&
                ctx.fs.contains(raced.value, cached.gitRootTarget) &&
                ctx.fs.contains(raced.value, cached.gitDirTarget)
              ) {
                gitStatusText = cached.text;
              }
            }
          } catch {
            payload.signal.throwIfAborted();
          } finally {
            if (timer !== undefined) clearTimeout(timer);
            if (onAbort !== undefined) stepSignal.removeEventListener("abort", onAbort);
          }
        }
      } else {
        const captured = await captureInitialGitStatus(
          ctx,
          activeShell,
          payload.agent,
          resolvedCwd,
          discovery.gitInfo,
          payload.signal,
        );
        byCwd.set(resolvedCwd, captured);
        gitStatusText = captured.text;
      }
    }

    const contextKey = JSON.stringify({
      cwd: resolvedCwd,
      isGitRepository: discovery.isGitRepository,
      shellDialect,
      workspaceRoot,
      memoryEnabled: current.memoryEnabled,
      workspaceMemoryRoot: current.memoryEnabled ? current.workspaceMemoryRoot : "",
      memoryMaxBytes: current.memoryEnabled ? current.memoryMaxBytes : 0,
      files: discovery.fingerprint,
      hasGitStatus: gitStatusText.length > 0,
    });

    const existing = getPromptSnapshot(payload.agent as object);
    let snapshot =
      discovery.cacheable &&
      existing &&
      existing.model?.provider === targetModel?.provider &&
      existing.model?.model === targetModel?.model &&
      existing.contextKey === contextKey
        ? existing
        : undefined;

    if (snapshot === undefined) {
      const envText = buildEnvironmentBlock({
        cwd: resolvedCwd,
        isGitRepository: discovery.isGitRepository,
        shellDialect,
      });
      const instructionText = await readDiscoveredInstructions(
        ctx.fs,
        discovery.instructions,
        payload.signal,
      );
      const memoryText =
        current.memoryEnabled && discovery.memoryIndex
          ? await readDiscoveredMemory(
              ctx.fs,
              discovery.memoryIndex,
              current.memoryMaxBytes,
              payload.signal,
            )
          : "";
      const text = [envText, gitStatusText, instructionText, memoryText]
        .filter(Boolean)
        .join("\n\n");
      const hasUserInstructions = discovery.instructions.some((item) => item.scope === "user");
      const hasWorkspaceInstructions = discovery.instructions.some((item) => item.scope === "workspace");
      const sourceFlags = formatWorkspaceSourceTag(
        hasUserInstructions,
        hasWorkspaceInstructions,
        memoryText.length > 0,
      );
      snapshot = persistPromptSnapshot(
        payload.agent as object,
        snapshotOf(
          [
            { name: "zcode:persona", text: PERSONA, order: 100, cacheHint: "stable" },
            { name: "zcode:dynamic-behavior", text: DYNAMIC_BEHAVIOR, order: 300, cacheHint: "dynamic" },
            { name: "zcode:context-management", text: CONTEXT_MANAGEMENT, order: 310, cacheHint: "dynamic" },
            { name: "zcode:finishing-work", text: FINISHING_WORK, order: 320, cacheHint: "dynamic" },
            { name: "zcode:memory-notes", text: MEMORY_NOTES, order: 330, cacheHint: "dynamic" },
            ...(text
              ? [
                  { name: "zcode:workspace-context", text, order: 400, cacheHint: "dynamic" as const },
                  { name: "zcode:workspace-sources", text: sourceFlags, order: 401, cacheHint: "dynamic" as const },
                ]
              : []),
          ],
          targetModel,
          contextKey,
        ),
      );
    }

    const persistedText = snapshot.sections.find(
      (section) => section.name === "zcode:workspace-context",
    )?.text ?? "";
    const persistedSources = parseWorkspaceSourceTag(
      snapshot.sections.find((section) => section.name === "zcode:workspace-sources")?.text,
      persistedText,
    );
    const lastVisible = lastVisibleWorkspaceReminder(agent.session?.deriveMessages?.());
    if (!persistedText) {
      if (lastVisible === undefined || lastVisible === WORKSPACE_CONTEXT_REVOKED) {
        return decision;
      }
      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            id: randomUUID(),
            role: "user",
            content: [{ type: "text", text: WORKSPACE_CONTEXT_REVOKED }],
            source: { kind: "user" },
          },
        ],
      };
    }

    const lastParsed = lastVisible !== undefined ? parseWorkspaceReminder(lastVisible) : undefined;
    const removedUserInstructions =
      (lastParsed?.hasUserInstructions ?? false) && !persistedSources.hasUserInstructions;
    const removedWorkspaceInstructions =
      (lastParsed?.hasWorkspaceInstructions ?? false) && !persistedSources.hasWorkspaceInstructions;
    const removedMemory = (lastParsed?.hasMemory ?? false) && !persistedSources.hasMemory;
    const removedAny = removedUserInstructions || removedWorkspaceInstructions || removedMemory;
    const revocationLine = formatWorkspaceRevocationNotice(
      removedUserInstructions,
      removedWorkspaceInstructions,
      removedMemory,
    );
    const reminderText = buildWorkspaceReminder(persistedText, persistedSources, revocationLine);

    if (
      !removedAny &&
      (lastVisible === reminderText ||
        (lastParsed !== undefined && lastParsed.coreBody === persistedText))
    ) {
      return decision;
    }

    return {
      ...decision,
      messages: [
        ...decision.messages,
        {
          id: randomUUID(),
          role: "user",
          content: [{ type: "text", text: reminderText }],
          source: { kind: "user" },
        },
      ],
    };
  });
}

/**
 * Formats the upstream ZCode `# Environment` block (`env-info.ts`).
 */
export function buildEnvironmentBlock(input: {
  readonly cwd: string;
  readonly isGitRepository: boolean;
  readonly shellDialect: "bash" | "pwsh";
  readonly platform?: string;
  readonly osVersion?: string;
}): string {
  const shellDisplay = input.shellDialect === "pwsh" ? "powershell" : "bash";
  const shellLine =
    input.shellDialect === "pwsh"
      ? ` - Shell: ${shellDisplay} (${PWSH_SHELL_NOTE})`
      : ` - Shell: ${shellDisplay}`;
  return [
    "# Environment",
    "You have been invoked in the following environment: ",
    ` - Primary working directory: ${sanitizeDisplayedPath(input.cwd)}`,
    ` - Is a git repository: ${input.isGitRepository}`,
    ` - Platform: ${input.platform ?? process.platform}`,
    shellLine,
    ` - OS Version: ${input.osVersion ?? osRelease()}`,
    ` - ${UNTRUSTED_DOWNLOADS_NOTE}`,
  ].join("\n");
}

const GIT_STATUS_PREFACE = "As you answer the user's questions, you can use the following context:";
const GIT_STATUS_DISCLAIMER =
  "ZCode attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.";

function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Neutralizes reserved harness framing delimiters (`<system-reminder>`, `</system-reminder>`,
 * and `<!-- zcode:... -->`) in repository-controlled Git strings so untrusted branch names,
 * filenames, or commit subjects cannot impersonate or break outer reminder boundaries while
 * leaving ordinary Git text byte-for-byte unchanged.
 */
function sanitizeUntrustedGitText(text: string): string {
  return text
    .replace(/<(\/?system-reminder\b)/giu, "&lt;$1")
    .replace(/<!--(\s*zcode:)/giu, "&lt;!--$1");
}

/**
 * Formats bounded git snapshot text using upstream ZCode's workspace-metadata framing.
 *
 * Reserves framing and concluding disclaimer bytes before truncating untrusted
 * repository status/commit output so the disclaimer is never dropped.
 * Omitting `statusLines` or `recentCommits` (`undefined`) omits that section rather
 * than fabricating a `(clean)` or empty state when the underlying command failed.
 */
export function buildGitStatusBlock(input: {
  readonly branch?: string;
  readonly statusLines?: readonly string[];
  readonly statusTruncated?: boolean;
  readonly recentCommits?: readonly string[];
  readonly maxBytes?: number;
}): string {
  const maxBytes = input.maxBytes ?? GIT_STATUS_MAX_BYTES;
  const headerLines: string[] = [
    "# gitStatus",
    "This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
  ];
  if (input.branch) {
    headerLines.push("", `Current branch: ${sliceUtf8(sanitizeUntrustedGitText(input.branch), 256)}`);
  }

  const bodySections: string[] = [];
  if (input.statusLines !== undefined) {
    const safeStatusLines = input.statusLines.map(sanitizeUntrustedGitText);
    const statusBody =
      safeStatusLines.length > 0
        ? input.statusTruncated
          ? `${safeStatusLines.join("\n")}\n… (truncated)`
          : safeStatusLines.join("\n")
        : "(clean)";
    bodySections.push(`Status:\n${statusBody}`);
  }
  if (input.recentCommits !== undefined) {
    const safeCommits = input.recentCommits.map(sanitizeUntrustedGitText);
    bodySections.push(`Recent commits:\n${safeCommits.join("\n")}`);
  }

  const prefix = `${GIT_STATUS_PREFACE}\n${headerLines.join("\n")}`;
  const suffix = `\n\n${GIT_STATUS_DISCLAIMER}`;
  const fixedBytes = Buffer.byteLength(prefix, "utf8") + Buffer.byteLength(suffix, "utf8");
  if (fixedBytes > maxBytes) {
    return "";
  }
  if (bodySections.length === 0) {
    return `${prefix}${suffix}`;
  }

  const fullBody = `\n\n${bodySections.join("\n\n")}`;
  if (fixedBytes + Buffer.byteLength(fullBody, "utf8") <= maxBytes) {
    return `${prefix}${fullBody}${suffix}`;
  }

  const notice = "\n… (truncated)";
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  const bodyBudget = Math.max(0, maxBytes - fixedBytes - noticeBytes);
  if (bodyBudget <= 2) {
    return `${prefix}${suffix}`;
  }
  const truncatedBody = sliceUtf8(fullBody, bodyBudget);
  return `${prefix}${truncatedBody}${notice}${suffix}`;
}

async function resolveSafeGitDirectory(
  fs: HostFs,
  gitInfo: GitMarkerInfo,
  workspaceRoot: string,
  signal: AbortSignal,
): Promise<{ gitDirPath: string; gitRootTarget: unknown; gitDirTarget: unknown } | undefined> {
  try {
    // Reject `.git` file / `gitdir:` indirection and non-directory layouts so
    // automatic prompt inspection only runs on a validated in-workspace `.git` directory.
    if (gitInfo.markerType !== "directory") return undefined;

    const workspaceRootTarget = await fs.resolve(workspaceRoot, { signal });
    const gitRootTarget = await fs.resolve(gitInfo.root, { signal });
    if (!fs.contains(workspaceRootTarget, gitRootTarget)) return undefined;

    const gitDirPath = join(gitInfo.root, ".git");
    const gitDirTarget = gitInfo.markerTarget;
    if (!fs.contains(workspaceRootTarget, gitDirTarget)) return undefined;

    // Reject common-directory (`commondir`) and worktree config overlays (`config.worktree`),
    // which could cause Git to read unvalidated config or attributes outside `gitDirPath`.
    for (const forbidden of ["commondir", "config.worktree"]) {
      const target = await fs.resolve(join(gitDirPath, forbidden), { signal });
      if ((await fs.stat(target, signal)) !== undefined) return undefined;
    }

    // Require a readable, bounded `.git/config` containing exclusively allowlisted keys.
    const configPath = join(gitDirPath, "config");
    const configTarget = await fs.resolve(configPath, { signal });
    const configStat = await fs.stat(configTarget, signal);
    if (!configStat || configStat.type !== "file") return undefined;
    const configRead = await readBoundedHostText(fs, configTarget, GIT_CONFIG_MAX_BYTES, signal);
    if (configRead.truncated || !isSafeGitConfig(configRead.text)) return undefined;

    // Reject repository attributes that invoke external filters/diff/merge drivers.
    for (const attrPath of [join(gitInfo.root, ".gitattributes"), join(gitDirPath, "info", "attributes")]) {
      const found = await statRegularFile(fs, attrPath, signal);
      if (found) {
        const attrRead = await readBoundedHostText(fs, found.target, GIT_CONFIG_MAX_BYTES, signal);
        if (attrRead.truncated || hasExecutableGitAttributes(attrRead.text)) return undefined;
      }
    }

    return { gitDirPath, gitRootTarget, gitDirTarget };
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

function quoteForGitShell(value: string, pwsh: boolean): string {
  if (pwsh) return `'${value.replace(/['\u2018-\u201B]/gu, "$&$&")}'`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildIsolatedGitCommand(
  gitDir: string,
  workTree: string,
  subArgs: readonly string[],
  pwsh: boolean,
  platform: NodeJS.Platform = process.platform,
): string {
  // Select the null device from the execution platform (NEVER shell dialect),
  // because PowerShell on POSIX treats `NUL` as an ordinary relative filename
  // inside the untrusted workspace.
  const nullDevice = platform === "win32" ? "NUL" : "/dev/null";
  const baseArgs = [
    "--no-optional-locks",
    `--git-dir=${gitDir}`,
    `--work-tree=${workTree}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=",
    "-c",
    "core.pager=cat",
    "-c",
    "diff.external=",
    "-c",
    "core.attributesFile=",
    "-c",
    "protocol.ext.allow=never",
    ...subArgs,
  ];
  const quotedArgs = baseArgs.map((arg) => quoteForGitShell(arg, pwsh)).join(" ");
  if (pwsh) {
    return [
      "$env:GIT_CONFIG_NOSYSTEM='1'",
      `$env:GIT_CONFIG_GLOBAL=${quoteForGitShell(nullDevice, true)}`,
      "$env:GIT_ATTR_NOSYSTEM='1'",
      "Remove-Item Env:GIT_CONFIG_PARAMETERS,Env:GIT_CONFIG_COUNT,Env:GIT_EXTERNAL_DIFF,Env:GIT_SSH_COMMAND,Env:GIT_ASKPASS,Env:GIT_DIR,Env:GIT_WORK_TREE,Env:GIT_COMMON_DIR,Env:GIT_INDEX_FILE,Env:GIT_OBJECT_DIRECTORY,Env:GIT_ALTERNATE_OBJECT_DIRECTORIES -ErrorAction SilentlyContinue",
      "$env:GIT_PAGER='cat'",
      `$global:LASTEXITCODE = 1; & git ${quotedArgs} 2>$null; if ($null -eq $global:LASTEXITCODE) { exit 1 }; exit $global:LASTEXITCODE`,
    ].join("; ");
  }
  return [
    "unset GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_EXTERNAL_DIFF GIT_SSH_COMMAND GIT_ASKPASS GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES;",
    `GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=${quoteForGitShell(nullDevice, false)} GIT_ATTR_NOSYSTEM=1 GIT_PAGER=cat exec git ${quotedArgs} 2>/dev/null`,
  ].join(" ");
}

async function captureInitialGitStatus(
  ctx: ContextPlugin,
  shell: ShellLike,
  agent: unknown,
  cwd: string,
  gitInfo: GitMarkerInfo,
  signal: AbortSignal,
): Promise<{ text: string; repoRoot: string; gitRootTarget?: unknown; gitDirTarget?: unknown }> {
  const empty = { text: "", repoRoot: gitInfo.root };
  if (typeof shell.resolve !== "function" || typeof shell.execute !== "function") return empty;
  const policyService = ctx.get("sandboxPolicy");
  const session = (agent as { session?: unknown })?.session;
  if (!policyService || !session) return empty;
  const deadline = Date.now() + GIT_STATUS_TIMEOUT_MS;
  const deadlineCtrl = new AbortController();
  const abortOnDeadline = (): void => {
    if (!deadlineCtrl.signal.aborted) {
      deadlineCtrl.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }
  };
  const deadlineTimer = setTimeout(abortOnDeadline, GIT_STATUS_TIMEOUT_MS);
  deadlineTimer.unref?.();
  const budgetSignal = AbortSignal.any([signal, deadlineCtrl.signal]);
  const remainingSignal = (): { remainingMs: number; stepSignal: AbortSignal } | undefined => {
    signal.throwIfAborted();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      abortOnDeadline();
      return undefined;
    }
    return {
      remainingMs,
      stepSignal: budgetSignal,
    };
  };
  const awaitWithinDeadline = async <T>(
    startOperation: () => Promise<T>,
    stepSignal: AbortSignal,
  ): Promise<{ timedOut: true } | { timedOut: false; value: T }> => {
    signal.throwIfAborted();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0 || stepSignal.aborted) {
      abortOnDeadline();
      signal.throwIfAborted();
      return { timedOut: true };
    }
    let onAbort: (() => void) | undefined;
    const guard = new Promise<{ timedOut: true }>((resolveGuard) => {
      onAbort = () => resolveGuard({ timedOut: true });
      if (stepSignal.aborted) {
        resolveGuard({ timedOut: true });
        return;
      }
      stepSignal.addEventListener("abort", onAbort, { once: true });
    });
    let op: Promise<T>;
    try {
      op = Promise.resolve(startOperation());
    } catch (error) {
      op = Promise.reject(error);
    }
    // Always attach a rejection handler to the started operation so an operation that
    // rejects after the deadline guard wins can never surface as an unhandled rejection.
    op.catch(() => {});
    try {
      const raced = await Promise.race([
        op.then((value) => ({ timedOut: false as const, value })),
        guard,
      ]);
      signal.throwIfAborted();
      if (raced.timedOut || stepSignal.aborted || Date.now() >= deadline) {
        return { timedOut: true };
      }
      return raced;
    } finally {
      if (onAbort !== undefined) stepSignal.removeEventListener("abort", onAbort);
    }
  };
  try {
    const policy = policyService.resolve({ session });
    const valBudget = remainingSignal();
    if (!valBudget) return empty;
    const safeGitDirRaced = await awaitWithinDeadline(
      () => resolveSafeGitDirectory(ctx.fs, gitInfo, policy.workspaceRoot, valBudget.stepSignal),
      valBudget.stepSignal,
    );
    if (safeGitDirRaced.timedOut || safeGitDirRaced.value === undefined) return empty;
    const { gitDirPath: safeGitDir, gitRootTarget, gitDirTarget } = safeGitDirRaced.value;

    const pwsh = shell.program?.dialect === "pwsh";
    const readOnlyPolicy = { ...policy, mode: "read-only" as const };

    // Run each bounded read-only Git inspection directly through DSH's subprocess
    // boundary (no shell variable accumulation) so `stdoutMaxBytes` bounds producer
    // output and `exitCode` / `stdout.truncated` are observed natively per command.
    // Resolve ALL specs synchronously BEFORE dispatching any subprocess so a deadline
    // expiry during any `shell.resolve()` dispatches ZERO subprocesses.
    const batchCancel = new AbortController();
    const gitArgSets: ReadonlyArray<readonly string[]> = [
      ["rev-parse", "--abbrev-ref", "HEAD"],
      ["status", "--short", "--ignore-submodules=all"],
      ["log", "-n", "5", "--oneline"],
    ];
    const resolvedSpecs: Array<{ spec: unknown; stepSignal: AbortSignal }> = [];
    for (const subArgs of gitArgSets) {
      const budget = remainingSignal();
      if (!budget || batchCancel.signal.aborted) {
        batchCancel.abort();
        return empty;
      }
      const stepSignal = AbortSignal.any([budget.stepSignal, batchCancel.signal]);
      const spec = shell.resolve!({
        command: buildIsolatedGitCommand(safeGitDir, gitInfo.root, subArgs, pwsh),
        workdir: cwd,
        timeoutMs: budget.remainingMs,
        onExpiry: "kill",
        stdoutMaxBytes: GIT_STATUS_MAX_BYTES,
        signal: stepSignal,
        sandboxPolicy: readOnlyPolicy,
      });
      if (Date.now() >= deadline || stepSignal.aborted) {
        signal.throwIfAborted();
        batchCancel.abort();
        return empty;
      }
      resolvedSpecs.push({ spec, stepSignal });
    }

    const executeResolvedGit = async (spec: unknown, stepSignal: AbortSignal) => {
      if (Date.now() >= deadline || stepSignal.aborted || batchCancel.signal.aborted) {
        signal.throwIfAborted();
        batchCancel.abort();
        return undefined;
      }
      const execRaced = await awaitWithinDeadline(
        async () => {
          if (Date.now() >= deadline || stepSignal.aborted || batchCancel.signal.aborted) {
            signal.throwIfAborted();
            return undefined;
          }
          return (await shell.execute!(spec)).result();
        },
        stepSignal,
      );
      if (execRaced.timedOut || execRaced.value === undefined) {
        batchCancel.abort();
        return undefined;
      }
      const outcome = execRaced.value;
      if (outcome.aborted || outcome.timedOut || stepSignal.aborted || Date.now() >= deadline) {
        signal.throwIfAborted();
        batchCancel.abort();
        return undefined;
      }
      return outcome;
    };

    let branchOut: Awaited<ReturnType<typeof executeResolvedGit>>;
    let statusOut: Awaited<ReturnType<typeof executeResolvedGit>>;
    let logOut: Awaited<ReturnType<typeof executeResolvedGit>>;
    try {
      [branchOut, statusOut, logOut] = await Promise.all([
        executeResolvedGit(resolvedSpecs[0]!.spec, resolvedSpecs[0]!.stepSignal),
        executeResolvedGit(resolvedSpecs[1]!.spec, resolvedSpecs[1]!.stepSignal),
        executeResolvedGit(resolvedSpecs[2]!.spec, resolvedSpecs[2]!.stepSignal),
      ]);
    } finally {
      batchCancel.abort();
    }
    if (branchOut === undefined || statusOut === undefined || logOut === undefined) return empty;
    const branchLine =
      branchOut.exitCode === 0 && branchOut.stdout.truncated !== true
        ? branchOut.stdout.text.replaceAll("\r\n", "\n").trim()
        : "";

    let statusLines: string[] | undefined;
    let statusTruncated = false;
    if (statusOut.exitCode === 0) {
      const parsed = statusOut.stdout.text
        .replaceAll("\r\n", "\n")
        .split("\n")
        .map((line) => line.trimEnd())
        .filter(Boolean);
      // Never synthesize `(clean)` if status capture was truncated with no surviving lines.
      if (statusOut.stdout.truncated === true) {
        if (parsed.length > 0) {
          statusLines = parsed;
          statusTruncated = true;
        }
      } else {
        statusLines = parsed;
      }
    }

    let recentCommits: string[] | undefined;
    if (logOut.exitCode === 0) {
      const parsedCommits = logOut.stdout.text
        .replaceAll("\r\n", "\n")
        .split("\n")
        .map((line) => line.trimEnd())
        .filter(Boolean);
      if (logOut.stdout.truncated !== true || parsedCommits.length > 0) {
        recentCommits = parsedCommits;
      }
    }

    if (!branchLine && statusLines === undefined && recentCommits === undefined) return empty;

    return {
      text: buildGitStatusBlock({
        ...(branchLine ? { branch: branchLine } : {}),
        ...(statusLines !== undefined ? { statusLines } : {}),
        ...(statusTruncated ? { statusTruncated: true } : {}),
        ...(recentCommits !== undefined ? { recentCommits } : {}),
        maxBytes: GIT_STATUS_MAX_BYTES,
      }),
      repoRoot: gitInfo.root,
      gitRootTarget,
      gitDirTarget,
    };
  } catch {
    signal.throwIfAborted();
    return empty;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

interface DiscoveredFile {
  readonly path: string;
  readonly target: unknown;
  readonly scope: "user" | "workspace";
  readonly stat: HostStat;
}

interface DiscoveredMemory {
  readonly memoryRoot: string;
  readonly indexPath: string;
  readonly indexTarget: unknown;
  readonly stat: HostStat;
}

interface GitMarkerInfo {
  readonly root: string;
  readonly markerTarget: unknown;
  readonly markerType: "file" | "directory";
}

interface WorkspaceDiscovery {
  readonly isGitRepository: boolean;
  readonly gitInfo?: GitMarkerInfo;
  readonly instructions: readonly DiscoveredFile[];
  readonly memoryIndex?: DiscoveredMemory;
  readonly fingerprint: ReadonlyArray<{ path: string; size?: number | undefined; version?: unknown }>;
  readonly cacheable: boolean;
}

async function discoverWorkspaceFiles(
  fs: HostFs,
  cwd: string,
  workspaceRoot: string | undefined,
  configuredMemoryRoot: string,
  signal: AbortSignal,
): Promise<WorkspaceDiscovery> {
  const gitInfo = await findGitRoot(fs, cwd, signal);
  const projectRoot = gitInfo?.root ?? cwd;
  const instructions: DiscoveredFile[] = [];
  const fingerprint: Array<{ path: string; size?: number | undefined; version?: unknown }> = [];
  let cacheable = true;

  const home = process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  if (home) {
    const userPath = join(home, ".zcode", DEFAULT_INSTRUCTION_CANDIDATES[0]);
    const userFound = await statRegularFile(fs, userPath, signal);
    if (userFound) {
      instructions.push({ path: userPath, target: userFound.target, scope: "user", stat: userFound.stat });
      fingerprint.push({ path: userPath, size: userFound.stat.size, version: userFound.stat.version });
      if (userFound.stat.version === undefined) cacheable = false;
    }
  }

  const workspaceFound = await findNearestInstructionFile(fs, cwd, projectRoot, signal);
  if (workspaceFound && !instructions.some((item) => item.path === workspaceFound.path)) {
    instructions.push({
      path: workspaceFound.path,
      target: workspaceFound.target,
      scope: "workspace",
      stat: workspaceFound.stat,
    });
    fingerprint.push({
      path: workspaceFound.path,
      size: workspaceFound.stat.size,
      version: workspaceFound.stat.version,
    });
    if (workspaceFound.stat.version === undefined) cacheable = false;
  }

  let memoryIndex: DiscoveredMemory | undefined;
  if (workspaceRoot !== undefined) {
    const memory = await resolveProjectMemory(fs, workspaceRoot, configuredMemoryRoot, signal);
    const info = await fs.stat(memory.indexTarget, signal);
    if (info && info.type === "file") {
      memoryIndex = {
        memoryRoot: memory.memoryRoot,
        indexPath: memory.indexPath,
        indexTarget: memory.indexTarget,
        stat: info,
      };
      fingerprint.push({ path: memory.indexPath, size: info.size, version: info.version });
      if (info.version === undefined) cacheable = false;
    }
  }

  return {
    isGitRepository: gitInfo !== undefined,
    ...(gitInfo ? { gitInfo } : {}),
    instructions,
    ...(memoryIndex ? { memoryIndex } : {}),
    fingerprint,
    cacheable,
  };
}

async function readDiscoveredInstructions(
  fs: HostFs,
  discovered: readonly DiscoveredFile[],
  signal: AbortSignal,
): Promise<string> {
  if (discovered.length === 0) return "";
  const sources = [];
  for (const item of discovered) {
    const read = await readBoundedHostText(fs, item.target, INSTRUCTION_BUDGET_BYTES, signal);
    sources.push({
      path: sanitizeDisplayedPath(item.path),
      scope: item.scope,
      text: read.text,
      bytesRead: Buffer.byteLength(read.text, "utf8"),
      sizeBytes: item.stat.size ?? read.totalBytes ?? Buffer.byteLength(read.text, "utf8"),
      truncated: read.truncated,
    } as const);
  }
  return renderInstructionAnnouncement(sources);
}

async function readDiscoveredMemory(
  fs: HostFs,
  discovered: DiscoveredMemory,
  budgetBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const inputByteCap = Math.max(budgetBytes * 2, 64 * 1024);
  const read = await readBoundedHostText(fs, discovered.indexTarget, inputByteCap, signal);
  return renderBoundedMemoryIndex(discovered.memoryRoot, read.text, {
    budgetBytes,
    inputTruncated: read.truncated,
  });
}

const WORKSPACE_CONTEXT_MARKER = "<!-- zcode:workspace-context -->";
const WORKSPACE_REVOCATION_MARKER = "<!-- zcode:workspace-revocation -->";
const WORKSPACE_CONTEXT_REVOKED =
  `<system-reminder>\n${WORKSPACE_CONTEXT_MARKER}\nThe previously provided workspace instructions and project memory no longer apply.\n</system-reminder>`;

interface WorkspaceSourceFlags {
  readonly hasUserInstructions: boolean;
  readonly hasWorkspaceInstructions: boolean;
  readonly hasMemory: boolean;
  readonly hasRevocation?: boolean | undefined;
}

function formatWorkspaceSourceTag(
  hasUserInstructions: boolean,
  hasWorkspaceInstructions: boolean,
  hasMemory: boolean,
  hasRevocation = false,
): string {
  return `<!-- zcode:sources user=${hasUserInstructions ? 1 : 0} workspace=${hasWorkspaceInstructions ? 1 : 0} memory=${hasMemory ? 1 : 0} revoked=${hasRevocation ? 1 : 0} -->`;
}

function parseWorkspaceSourceTag(
  tagText: string | undefined,
  fallbackBody: string,
): WorkspaceSourceFlags {
  const match =
    /^<!-- zcode:sources user=([01]) workspace=([01]) memory=([01])(?: revoked=([01]))? -->$/u.exec(
      tagText?.trim() ?? "",
    );
  if (match) {
    return {
      hasUserInstructions: match[1] === "1",
      hasWorkspaceInstructions: match[2] === "1",
      hasMemory: match[3] === "1",
      ...(match[4] !== undefined ? { hasRevocation: match[4] === "1" } : {}),
    };
  }
  return {
    hasUserInstructions: fallbackBody.includes("(user's private global instructions for all projects):"),
    hasWorkspaceInstructions: fallbackBody.includes("(project instructions, checked into the codebase):"),
    hasMemory: fallbackBody.includes("Project memory index for ") || fallbackBody.includes("# auto memory\n"),
  };
}

function formatWorkspaceRevocationNotice(
  removedUserInstructions: boolean,
  removedWorkspaceInstructions: boolean,
  removedMemory: boolean,
): string {
  const scopes: string[] = [];
  if (removedUserInstructions) scopes.push("private user instructions");
  if (removedWorkspaceInstructions) scopes.push("workspace instructions");
  if (removedMemory) scopes.push("project memory");
  if (scopes.length === 0) return "";
  if (scopes.length === 1) {
    return `The previously provided ${scopes[0]} no longer ${removedMemory ? "applies" : "apply"}.`;
  }
  if (scopes.length === 2) {
    return `The previously provided ${scopes[0]} and ${scopes[1]} no longer apply.`;
  }
  return `The previously provided ${scopes[0]}, ${scopes[1]}, and ${scopes[2]} no longer apply.`;
}

function buildWorkspaceReminder(
  coreBody: string,
  sources: WorkspaceSourceFlags,
  revocationLine: string,
): string {
  const hasRevocation = revocationLine.length > 0;
  const parts = [
    WORKSPACE_CONTEXT_MARKER,
    formatWorkspaceSourceTag(
      sources.hasUserInstructions,
      sources.hasWorkspaceInstructions,
      sources.hasMemory,
      hasRevocation,
    ),
    coreBody,
  ];
  if (hasRevocation) {
    parts.push(`${WORKSPACE_REVOCATION_MARKER}\n${revocationLine}`);
  }
  return `<system-reminder>\n${parts.join("\n")}\n</system-reminder>`;
}

const KNOWN_REVOCATION_SUFFIXES: readonly string[] = [
  [true, true, true],
  [true, true, false],
  [true, false, true],
  [true, false, false],
  [false, true, true],
  [false, true, false],
  [false, false, true],
].map(
  ([u, w, m]) => `\n${WORKSPACE_REVOCATION_MARKER}\n${formatWorkspaceRevocationNotice(u!, w!, m!)}`,
);

function parseWorkspaceReminder(text: string): {
  readonly coreBody: string;
  readonly hasUserInstructions: boolean;
  readonly hasWorkspaceInstructions: boolean;
  readonly hasMemory: boolean;
} {
  const prefix = `<system-reminder>\n${WORKSPACE_CONTEXT_MARKER}\n`;
  const suffix = "\n</system-reminder>";
  let inner = text.slice(prefix.length, text.length - suffix.length);
  let tagLine: string | undefined;
  if (inner.startsWith("<!-- zcode:sources ")) {
    const nl = inner.indexOf("\n");
    if (nl >= 0) {
      tagLine = inner.slice(0, nl);
      inner = inner.slice(nl + 1);
    } else {
      tagLine = inner;
      inner = "";
    }
  }
  const preliminaryFlags = parseWorkspaceSourceTag(tagLine, inner);
  // Strip a generated revocation suffix ONLY when host metadata confirms a revocation
  // was appended (or on legacy reminders lacking `revoked=`). When `revoked=0`, preserve
  // `inner` verbatim even if AGENTS.md literally ends with the complete revocation notice.
  let coreBody = inner;
  if (preliminaryFlags.hasRevocation !== false) {
    for (const candidate of KNOWN_REVOCATION_SUFFIXES) {
      if (inner.endsWith(candidate)) {
        coreBody = inner.slice(0, inner.length - candidate.length);
        break;
      }
    }
  }
  const flags = parseWorkspaceSourceTag(tagLine, coreBody);
  return {
    coreBody,
    hasUserInstructions: flags.hasUserInstructions,
    hasWorkspaceInstructions: flags.hasWorkspaceInstructions,
    hasMemory: flags.hasMemory,
  };
}

function isWorkspaceReminderText(text: string): boolean {
  return (
    text.startsWith(`<system-reminder>\n${WORKSPACE_CONTEXT_MARKER}\n`) &&
    text.endsWith("\n</system-reminder>")
  );
}

function lastVisibleWorkspaceReminder(messages: readonly unknown[] | undefined): string | undefined {
  if (!messages || messages.length === 0) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as {
      role?: string;
      content?: ReadonlyArray<{ type?: string; text?: string }>;
    };
    if (message?.role !== "user" || !Array.isArray(message.content)) continue;
    for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex -= 1) {
      const block = message.content[blockIndex];
      if (block?.type === "text" && typeof block.text === "string" && isWorkspaceReminderText(block.text)) {
        return block.text;
      }
    }
  }
  return undefined;
}

function settings(ctx: ContextPlugin) {
  return (
    ctx.get("zcodeSettings")?.context() ?? {
      headless: false,
      memoryEnabled: true,
      memoryExtractionEnabled: true,
      compactionEnabled: true,
      microcompactionEnabled: false,
      compactionThreshold: 0.9,
      microcompactionThreshold: 0.7,
      memoryMaxBytes: 32 * 1024,
      workspaceMemoryRoot: ".zcode/memory",
    }
  );
}

function workspaceRootFor(ctx: ContextPlugin, agent: unknown): string {
  const policy = ctx.get("sandboxPolicy");
  const session = (agent as { session?: unknown }).session;
  if (!policy || !session) throw new Error("Project memory requires sandbox policy enforcement");
  return policy.resolve({ session }).workspaceRoot;
}

/**
 * Walks upward looking for a regular `.git` file or directory via `ctx.fs`.
 * Returns the repository root and marker metadata when found, otherwise `undefined`.
 */
async function findGitRoot(fs: HostFs, cwd: string, signal: AbortSignal): Promise<GitMarkerInfo | undefined> {
  let directory = resolve(cwd);
  while (true) {
    const marker = await statGitMarker(fs, join(directory, ".git"), signal);
    if (marker !== undefined) {
      return { root: directory, markerTarget: marker.target, markerType: marker.type };
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

async function statGitMarker(
  fs: HostFs,
  path: string,
  signal: AbortSignal,
): Promise<{ target: unknown; type: "file" | "directory" } | undefined> {
  try {
    const target = await fs.resolve(path, { signal });
    const info = await fs.stat(target, signal);
    if (!info || (info.type !== "directory" && info.type !== "file")) return undefined;
    return { target, type: info.type };
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

async function findNearestInstructionFile(
  fs: HostFs,
  cwd: string,
  projectRoot: string,
  signal: AbortSignal,
): Promise<{ path: string; target: unknown; stat: HostStat } | undefined> {
  let directory = resolve(cwd);
  while (true) {
    const path = join(directory, DEFAULT_INSTRUCTION_CANDIDATES[0]);
    const found = await statRegularFile(fs, path, signal);
    if (found) return { path, ...found };
    if (directory === projectRoot || dirname(directory) === directory) return undefined;
    directory = dirname(directory);
  }
}

async function statRegularFile(
  fs: HostFs,
  path: string,
  signal: AbortSignal,
): Promise<{ target: unknown; stat: HostStat } | undefined> {
  try {
    const target = await fs.resolve(path, { signal });
    const info = await fs.stat(target, signal);
    if (!info || info.type !== "file") return undefined;
    return { target, stat: info };
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}


