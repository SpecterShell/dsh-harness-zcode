/**
 * ZCode-compatible file, shell, and search tools.
 *
 * Enforces the Agent's sandbox policy, integrates file observations with DSH's
 * write/edit authorization, records file touches with upstream precedence, and
 * mirrors upstream ZCode v4.2.0 tool semantics within DSH host boundaries.
 */
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-working-directory";
import { defineTool, type ToolDefinition, ToolArgsError, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import { FsError, type FsTarget, type FsVersion, type FsWriteIntent } from "@deepseek-ai/dsh-fs";
import { randomUUID } from "node:crypto";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import {
  computeHunkDiffs,
  editPresentationMeta,
  globPresentationMeta,
  grepPresentationMeta,
  readPresentationMeta,
  writePresentationMeta,
} from "./presentation.ts";
import { ZCodeFileTouches } from "./touches.ts";
import type { ZCodeObservationPolicy } from "../observation.ts";

export * from "./presentation.ts";
export * from "./touches.ts";

export const name = "zcode-tools";
export const inject = ["tools", "fs", "workingDirectory", "shell", "sandboxPolicy"];
export const zcodeFileTouches = new ZCodeFileTouches();
const zcodeReadDefinitions = new WeakSet<object>();

export function isZCodeReadDefinition(value: unknown): boolean {
  return typeof value === "object" && value !== null && zcodeReadDefinitions.has(value);
}

export const READ_LIMIT = 2_000;
export const READ_MAX_BYTES = 256 * 1024;
export const READ_MAX_SCAN_BYTES = 4 * 1024 * 1024;
export const READ_MAX_OUTPUT_BYTES = 256 * 1024;
export const MAX_GREP_MODEL_BYTES = 20_000;
const READ_CHUNK_BYTES = 64 * 1024;
const LINE_TRUNCATED_SUFFIX = "… [line truncated]";
const SEARCH_LIMIT = 250;
const OUTPUT_MAX_BYTES = 30_000;
const CWD_MARKER = "__ZCODE_CWD__";
const SPILL_TAIL_BYTES = 4096;

const EDIT_FRESHNESS_SUFFIX = " (file state is current in your context — no need to Read it back)";
const EMPTY_FILE_REMINDER = "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>";

/** Upstream ZCode `handlers/read.ts` description (omitting unsupported video/PDF lines as DSH exemptions). */
export const READ_PROVIDER_DESCRIPTION = [
  "Reads a file from the local filesystem.",
  "",
  "- `file_path` must be an absolute path.",
  `- Reads up to ${READ_LIMIT} lines by default.`,
  "- When you already know which part of the file you need, only read that part. This can be important for larger files.",
  "- Results are returned using cat -n format, with line numbers starting at 1",
  "- Reads images (PNG, JPG, …) and presents them visually.",
  "- Reading a directory, a missing file, or an empty file returns an error or system reminder rather than content.",
  "- Do NOT re-read a file you just edited to verify — Edit/Write would have errored if the change failed, and the harness tracks file state for you.",
].join("\n");

/** Verbatim upstream ZCode `handlers/edit.ts` description. */
export const EDIT_PROVIDER_DESCRIPTION = [
  "Performs exact string replacement in a file.",
  "",
  "- You must Read the file in this conversation before editing, or the call will fail.",
  "- `old_string` must match the file exactly, including indentation, and be unique — the edit fails otherwise. Strip the Read line prefix (line number + tab) before matching.",
  "- `replace_all: true` replaces every occurrence instead.",
].join("\n");

/** Verbatim upstream ZCode `handlers/write.ts` description. */
export const WRITE_PROVIDER_DESCRIPTION = [
  "Writes a file to the local filesystem, overwriting if one exists.",
  "",
  "When to use: creating a new file, or fully replacing one you've already Read. Overwriting an existing file you haven't Read will fail. For partial changes, use Edit instead.",
].join("\n");

/** Verbatim upstream ZCode `handlers/grep.ts` description. */
export const GREP_TOOL_DESCRIPTION = `Content search built on ripgrep. Prefer this over \`grep\`/\`rg\` via Bash — results integrate with the permission UI and file links.

- Full regex syntax (e.g. "log.*Error", "function\\s+\\w+"). Ripgrep, not grep — escape literal braces (\`interface\\{\\}\`).
- Filter with \`glob\` (e.g. "**/*.tsx") or \`type\` (e.g. "js", "py", "rust").
- \`output_mode\`: "content" (matching lines), "files_with_matches" (paths only, default), or "count".
- \`multiline: true\` for patterns that span lines.`;

/** Upstream ZCode `handlers/bash-prompt.ts` description (omitting unsupported `run_in_background`/`adb` lines). */
export function createBashProviderDescription(embeddedSearchEnabled: boolean): string {
  const avoidCommands = embeddedSearchEnabled
    ? "`cat`, `head`, `tail`, `sed`, `awk`, or `echo`"
    : "`find`, `grep`, `cat`, `head`, `tail`, `sed`, `awk`, or `echo`";

  return [
    "Executes a bash command and returns its output.",
    "",
    "- `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; the shell is initialized from the user's profile.",
    `- IMPORTANT: Avoid using this tool to run ${avoidCommands} commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.`,
    "- Command output is displayed to you, not reliably to the user.",
    "- `timeout` is in milliseconds: default 120000, max 600000 for a foreground command.",
    "",
    "# Git",
    "- Interactive flags (`-i`, e.g. `git rebase -i`, `git add -i`) are not supported in this environment.",
    "- Use the `gh` CLI for GitHub operations (PRs, issues, API).",
    "- GitHub notifies the owner of any `@name` written in a PR, issue, or comment. Write a bare `@name` only for a real login you mean to notify. Put roles, placeholders, and code (`@human`, `@reviewer`, `@types/node`) in backticks or drop the `@`, even when copied from project files.",
    "- Commit or push only when the user asks. If on the default branch, branch first.",
  ].join("\n");
}

const IMAGE_EXTENSIONS: Readonly<Record<string, string | undefined>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const JPEG_SIGNATURE = [255, 216, 255];

type SearchMode = "bash" | "tools";

interface ZCodeSettings {
  tools(): { searchMode: SearchMode };
}

interface SandboxExecutionPolicy {
  mode: "read-only" | "workspace-write" | "danger-full-access";
  workspaceRoot: string;
  additionalWritableRoots?: readonly string[];
  sessionId?: any;
}

interface SandboxPolicyService {
  resolve(request: { session: any }): SandboxExecutionPolicy;
}

interface AttachmentRef {
  attachmentId: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  bytes: number;
  width: number;
  height: number;
  name?: string;
  originalDimensions?: { width: number; height: number };
}

interface AttachmentStore {
  readonly imageLimits: {
    readonly maxImageBytes: number;
    readonly maxMessageImageBytes: number;
    readonly maxImageDimension?: number;
    readonly maxImagePixels?: number;
    readonly mediaTypes: readonly string[];
  };
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<AttachmentRef>;
}

interface ShellOutput {
  text: string;
  truncated: boolean;
  spillPath?: string;
}

interface ShellRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: ShellOutput;
  stderr: ShellOutput;
  sandbox?: { denied: boolean };
}

interface ShellService {
  readonly program?: { readonly dialect: "bash" | "pwsh"; readonly executable: string };
  resolve(request: {
    command: string;
    workdir: string;
    timeoutMs: number;
    onExpiry: "kill";
    stdoutMaxBytes: number;
    signal: AbortSignal;
    sandboxPolicy: SandboxExecutionPolicy;
  }): unknown;
  execute(spec: unknown): Promise<{ result(): Promise<ShellRunResult> }>;
}

/**
 * Splits file text into logical lines without creating an artificial trailing
 * blank line when the file ends with `\n` or `\r\n`.
 */
export function splitTextLines(text: string): string[] {
  if (text.length === 0) return [];
  const trimmedTrailing = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  return trimmedTrailing.split(/\r?\n/u);
}

/**
 * Upstream ZCode `formatBashTimeoutDuration`: sub-minute formats as whole
 * seconds (`0s`, `0.0s` for `(0, 1ms)`, `Math.floor(ms / 1000)s`); >= 1 minute
 * rounds seconds and carries into `Xm Ys`, `Xh Ym Zs`, or `Xd Yh Zm`.
 */
export function formatBashTimeoutDuration(ms: number): string {
  const MS_PER_SECOND = 1000;
  const MS_PER_MINUTE = 60 * MS_PER_SECOND;
  const MS_PER_HOUR = 60 * MS_PER_MINUTE;
  const MS_PER_DAY = 24 * MS_PER_HOUR;
  if (ms < MS_PER_MINUTE) {
    if (ms === 0) return "0s";
    if (ms < 1) return `${(ms / MS_PER_SECOND).toFixed(1)}s`;
    return `${Math.floor(ms / MS_PER_SECOND)}s`;
  }
  let days = Math.floor(ms / MS_PER_DAY);
  let hours = Math.floor((ms % MS_PER_DAY) / MS_PER_HOUR);
  let minutes = Math.floor((ms % MS_PER_HOUR) / MS_PER_MINUTE);
  let seconds = Math.round((ms % MS_PER_MINUTE) / MS_PER_SECOND);
  if (seconds === 60) {
    seconds = 0;
    minutes += 1;
  }
  if (minutes === 60) {
    minutes = 0;
    hours += 1;
  }
  if (hours === 24) {
    hours = 0;
    days += 1;
  }
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

/**
 * Resolves and reads one regular file through the host filesystem.
 */
export async function readZCodeFileSnapshot(
  ctx: Pick<Context, "fs">,
  requestedPath: string,
  workingDirectory: string,
  signal: AbortSignal,
): Promise<{
  target: FsTarget;
  canonicalPath: string;
  text: string;
  lines: string[];
  version?: any;
}> {
  const file = await ctx.fs.resolve(requestedPath, { cwd: workingDirectory, signal });
  const info = await ctx.fs.stat(file, signal);
  if (info === undefined) throw new Error(`File not found: ${requestedPath}`);
  if (info.type !== "file") throw new Error(`Not a regular file: ${requestedPath}`);
  if (info.size !== undefined && info.size > READ_MAX_BYTES) {
    throw new Error(`File exceeds Read limit of ${READ_MAX_BYTES} bytes`);
  }
  const text = await ctx.fs.readText(file, signal);
  return {
    target: file,
    canonicalPath: ctx.fs.processPath(file),
    text,
    lines: splitTextLines(text),
    version: info.version,
  };
}

function settings(ctx: Context): ZCodeSettings | undefined {
  return ctx.get("zcodeSettings" as never) as ZCodeSettings | undefined;
}

function observationPolicy(ctx: Context): ZCodeObservationPolicy | undefined {
  return ctx.get("zcodeObservationPolicy" as never) as ZCodeObservationPolicy | undefined;
}

function observe(
  ctx: Context,
  target: FsTarget,
  observation: { kind: "absent" } | { kind: "present"; version: any },
  actor: object,
): void {
  ctx.emit("fs/observed", target, observation, actor);
  observationPolicy(ctx)?.observe(target, observation, actor);
}

async function zcodeWriteIntent(ctx: Context, target: FsTarget, actor: object): Promise<FsWriteIntent> {
  const fallback = () => ({ kind: "createIfAbsent" } as const);
  return await observationPolicy(ctx)?.writeIntent(target, actor, fallback) ?? fallback();
}

async function zcodeEditIntent(
  ctx: Context,
  target: FsTarget,
  actor: object,
): Promise<{ version: FsVersion }> {
  const fallback = (): { version: FsVersion } => {
    throw new FsError(
      `edit requires reading "${target.displayPath}" first; no observation policy authorized this mutation`,
      "FS_NOT_OBSERVED",
    );
  };
  return await observationPolicy(ctx)?.editIntent(target, actor, fallback) ?? fallback();
}

function searchMode(ctx: Context): SearchMode {
  return settings(ctx)?.tools().searchMode ?? "bash";
}

function requireAgent(exec: { agent?: unknown }): any {
  if (exec.agent === undefined) throw new ToolContextUnavailableError("ZCode tools require an Agent");
  return exec.agent;
}

function sandboxPolicy(ctx: Context, exec: { agent?: unknown }): SandboxExecutionPolicy {
  const agent = requireAgent(exec);
  const service = ctx.get("sandboxPolicy" as never) as SandboxPolicyService | undefined;
  if (service === undefined) throw new ToolContextUnavailableError("ZCode tools require sandbox policy enforcement");
  return service.resolve({ session: agent.session });
}

function shellService(ctx: Context): ShellService {
  const service = ctx.get("shell" as never) as ShellService | undefined;
  if (service === undefined) throw new ToolContextUnavailableError("ZCode command tools require the sandboxed shell service");
  return service;
}

async function cwd(ctx: Context, exec: { agent?: unknown; signal: AbortSignal }): Promise<string> {
  const agent = requireAgent(exec);
  return ctx.workingDirectory.ensure(agent, exec.signal);
}

async function target(
  ctx: Context,
  exec: { agent?: unknown; signal: AbortSignal },
  requestedPath: string,
): Promise<{ target: FsTarget; canonicalPath: string; requestedCwd: string }> {
  if (requestedPath.trim().length === 0) throw new ToolArgsError(["path must be non-empty"]);
  const requestedCwd = await cwd(ctx, exec);
  const resolved = await ctx.fs.resolve(requestedPath, { cwd: requestedCwd, signal: exec.signal });
  return { target: resolved, canonicalPath: ctx.fs.processPath(resolved), requestedCwd };
}

function truncateBytes(
  text: string,
  maxBytes = OUTPUT_MAX_BYTES,
  forceTruncated = false,
): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (!forceTruncated && bytes <= maxBytes) return { text, truncated: false };
  if (text.length === 0) return { text: "… output truncated", truncated: true };
  const suffix = "\n… output truncated";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= budget) return { text: text + suffix, truncated: true };
  let end = budget;
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) end -= 1;
  return { text: raw.subarray(0, end).toString("utf8") + suffix, truncated: true };
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) end -= 1;
  return raw.subarray(0, end).toString("utf8");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Quotes a single PowerShell literal argument, doubling ASCII single quotes and
 * Unicode curly single quotes (U+2018–U+201B) which PowerShell parses as string
 * delimiters.
 */
function pwshQuote(value: string): string {
  return `'${value.replace(/['\u2018-\u201B]/gu, "$&$&")}'`;
}

function isPwshShell(shell: ShellService): boolean {
  return shell.program?.dialect === "pwsh";
}

function shellCommand(argv: readonly string[], pwsh = false): string {
  if (pwsh) {
    const [program, ...rest] = argv;
    const quotedProgram = pwshQuote(program ?? "");
    const quotedArgs = rest.map(pwshQuote).join(" ");
    const invoke = quotedArgs.length > 0 ? `& $__zcode_cmd.Source ${quotedArgs}` : "& $__zcode_cmd.Source";
    // Fail loudly (exit 127) if the application cannot be resolved rather than
    // silently returning an empty result, and propagate native exit codes.
    return `$__zcode_cmd = Get-Command ${quotedProgram} -CommandType Application -TotalCount 1 -ErrorAction SilentlyContinue; if (-not $__zcode_cmd) { Write-Error ('Command not found: ' + ${quotedProgram}); exit 127 }; $global:LASTEXITCODE = 2; ${invoke}; if ($null -eq $global:LASTEXITCODE) { exit 2 }; exit $global:LASTEXITCODE`;
  }
  return argv.map(shellQuote).join(" ");
}

/** Exact byte-offset provenance for a CWD marker found in a command spill file. */
export interface SpillMarkerProvenance {
  /** Exact UTF-8 byte offset of `\n${cwdMarker}` in the complete spill stream. */
  readonly markerByteOffset: number;
  /**
   * Optional raw spill prefix bytes `[0, markerByteOffset)` used to establish exact
   * byte identity when captured stdout contains U+FFFD (preventing lossy replacement
   * decoding from colliding with `markerByteOffset`).
   */
  readonly rawPrefixBytes?: Uint8Array | undefined;
}

/** Parsed complete wrapper-emitted cwd record with exact JS string slice bounds. */
interface ParsedWrapperCwdRecord {
  readonly cwd: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * Parses a complete NUL-terminated wrapper-emitted cwd record starting at `fullIndex`
 * (`\n${cwdMarker}<cwd>\0`). Both POSIX (`bash`) and PowerShell (`pwsh`) emit a single
 * wrapper-owned `\n` before `${cwdMarker}` and terminate the cwd payload with `\0`, so
 * command-owned trailing `\r` as well as embedded newlines, CR, and Unicode whitespace in
 * paths survive verbatim. When `nulTerminated` is `false` (PowerShell `Write-Output`),
 * also consumes the single trailing `\r?\n` emitted by `Write-Output` after `\0`.
 */
function parseWrapperCwdRecord(
  stdout: string,
  fullIndex: number,
  fullTokenLength: number,
  nulTerminated = false,
): ParsedWrapperCwdRecord | undefined {
  const afterStart = fullIndex + fullTokenLength;
  const afterMarker = stdout.slice(afterStart);
  const startOffset = fullIndex;
  const nulIdx = afterMarker.indexOf("\0");
  if (nulIdx < 0) return undefined;
  const cwd = afterMarker.slice(0, nulIdx);
  if (cwd.length === 0) return undefined;
  let endOffset = afterStart + nulIdx + 1;
  if (!nulTerminated) {
    if (stdout[endOffset] === "\r" && stdout[endOffset + 1] === "\n") {
      endOffset += 2;
    } else if (stdout[endOffset] === "\n") {
      endOffset += 1;
    }
  }
  return { cwd, startOffset, endOffset };
}

async function readSpillMarkerInfo(
  ctx: Context,
  spillPath: string,
  cwdMarker: string,
  signal: AbortSignal,
  _nulTerminated = false,
  capturedStdout?: string,
): Promise<{ nextCwd?: string; provenance?: SpillMarkerProvenance }> {
  const spill = await ctx.fs.resolve(spillPath, { signal });
  const fsAny = ctx.fs as unknown as {
    stat?: (target: unknown, signal?: AbortSignal) => Promise<{ size?: number } | undefined>;
    readByteRange?: (target: unknown, range: { offset: number; length: number }, signal?: AbortSignal) => Promise<Uint8Array>;
    readBytes?: (target: unknown, signal?: AbortSignal) => Promise<Uint8Array>;
    readText: (target: unknown, signal?: AbortSignal) => Promise<string>;
  };

  let tailBuf: Buffer;
  let tailOffset = 0;
  if (typeof fsAny.stat === "function" && typeof fsAny.readByteRange === "function") {
    const info = await fsAny.stat(spill, signal);
    if (info?.size !== undefined) {
      const length = Math.min(info.size, SPILL_TAIL_BYTES);
      tailOffset = Math.max(0, info.size - length);
      const bytes = await fsAny.readByteRange(spill, { offset: tailOffset, length }, signal);
      tailBuf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } else {
      tailBuf = Buffer.from(await ctx.fs.readText(spill, signal), "utf8");
    }
  } else if (typeof fsAny.readBytes === "function") {
    const bytes = await fsAny.readBytes(spill, signal);
    tailBuf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } else {
    tailBuf = Buffer.from(await ctx.fs.readText(spill, signal), "utf8");
  }
  signal.throwIfAborted();

  const fullTokenBuf = Buffer.from(`\n${cwdMarker}`, "utf8");
  const relIdx = tailBuf.lastIndexOf(fullTokenBuf);
  if (relIdx < 0) return {};

  // Require a complete NUL-terminated marker record with a non-empty cwd payload before
  // returning spill provenance, and decode ONLY the cwd payload bytes with fatal UTF-8
  // decoding so embedded newlines, CR, and trailing whitespace survive verbatim.
  const payloadStart = relIdx + fullTokenBuf.length;
  const nulIdx = tailBuf.indexOf(0x00, payloadStart);
  if (nulIdx < 0) return {};
  const payloadBytes = tailBuf.subarray(payloadStart, nulIdx);
  if (payloadBytes.length === 0) return {};

  const markerByteOffset = tailOffset + relIdx;
  let rawPrefixBytes: Uint8Array | undefined;
  if (capturedStdout?.includes("\uFFFD")) {
    if (tailOffset === 0) {
      rawPrefixBytes = tailBuf.subarray(0, relIdx);
    } else if (
      typeof fsAny.readByteRange === "function" &&
      markerByteOffset <= Buffer.byteLength(capturedStdout, "utf8")
    ) {
      // Optional raw-prefix verification: never discard an already-recovered valid spill cwd
      // if this secondary read fails with a non-abort I/O error.
      try {
        rawPrefixBytes = await fsAny.readByteRange(spill, { offset: 0, length: markerByteOffset }, signal);
      } catch {
        signal.throwIfAborted();
      }
      signal.throwIfAborted();
    }
  }
  const provenance: SpillMarkerProvenance = {
    markerByteOffset,
    ...(rawPrefixBytes !== undefined ? { rawPrefixBytes } : {}),
  };

  try {
    const nextCwd = strictPathDecoder.decode(payloadBytes);
    return nextCwd.length > 0 ? { nextCwd, provenance } : {};
  } catch {
    return { provenance };
  }
}

function matchesSpillProvenancePrefix(
  prefixText: string,
  prefixUtf8: Buffer,
  provenance: SpillMarkerProvenance,
): boolean {
  if (!Number.isInteger(provenance.markerByteOffset) || provenance.markerByteOffset < 0) {
    return false;
  }
  if (prefixUtf8.length !== provenance.markerByteOffset) return false;
  if (!prefixText.includes("\uFFFD")) return true;
  if (!provenance.rawPrefixBytes) return false;
  return prefixUtf8.equals(provenance.rawPrefixBytes);
}

/**
 * Strips a complete per-call `\n<cwdMarker><cwd><terminator>` record from captured stdout,
 * preserving any legitimate trailing output following the complete record.
 *
 * A bare full token (`\n<cwdMarker>`), a partial prefix (down to the 1-byte leading `\n`),
 * or a partial cwd payload lacking its record terminator is NEVER stripped unless validated
 * spill provenance confirms the exact UTF-8 byte offset (`markerByteOffset`) — and exact raw
 * prefix identity whenever the prefix contains U+FFFD.
 */
export function stripTrailingCwdMarker(
  stdout: string,
  cwdMarker: string,
  provenance?: SpillMarkerProvenance,
  nulTerminated = false,
): string {
  const fullToken = `\n${cwdMarker}`;
  const fullIndex = stdout.lastIndexOf(fullToken);
  if (fullIndex >= 0) {
    const parsed = parseWrapperCwdRecord(stdout, fullIndex, fullToken.length, nulTerminated);
    if (parsed !== undefined) {
      return stdout.slice(0, parsed.startOffset) + stdout.slice(parsed.endOffset);
    }
    if (provenance !== undefined) {
      const prefixText = stdout.slice(0, fullIndex);
      const prefixUtf8 = Buffer.from(prefixText, "utf8");
      if (matchesSpillProvenancePrefix(prefixText, prefixUtf8, provenance)) {
        return prefixText;
      }
    }
    return stdout;
  }
  if (provenance !== undefined && Number.isInteger(provenance.markerByteOffset) && provenance.markerByteOffset >= 0) {
    const stdoutBuf = Buffer.from(stdout, "utf8");
    const fullTokenBuf = Buffer.from(fullToken, "utf8");
    const lastNlByte = stdoutBuf.lastIndexOf(0x0a);
    if (lastNlByte >= 0 && lastNlByte === provenance.markerByteOffset) {
      const tailBuf = stdoutBuf.subarray(lastNlByte);
      if (
        tailBuf.length >= 1 &&
        tailBuf.length < fullTokenBuf.length &&
        fullTokenBuf.subarray(0, tailBuf.length).equals(tailBuf)
      ) {
        const prefixBuf = stdoutBuf.subarray(0, lastNlByte);
        const prefixText = prefixBuf.toString("utf8");
        if (matchesSpillProvenancePrefix(prefixText, prefixBuf, provenance)) {
          return prefixText;
        }
      }
    }
  }
  return stdout;
}

function completeOutputLines(output: ShellOutput): string[] {
  let raw = output.text;
  if (output.truncated && raw.length > 0 && !raw.endsWith("\n")) {
    const lastNewline = raw.lastIndexOf("\n");
    raw = lastNewline < 0 ? "" : raw.slice(0, lastNewline + 1);
  }
  return raw.split(/\r?\n/u).filter(Boolean);
}

/**
 * Splits NUL-terminated ripgrep records (`--null`), preserving embedded newlines in
 * POSIX filenames while dropping any trailing incomplete record on capture truncation.
 */
function completeNulRecords(output: ShellOutput): string[] {
  let raw = output.text;
  if (raw.length === 0) return [];
  if (output.truncated && !raw.endsWith("\0")) {
    const lastNul = raw.lastIndexOf("\0");
    raw = lastNul < 0 ? "" : raw.slice(0, lastNul + 1);
  }
  if (raw.length === 0) return [];
  const parts = raw.split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts.filter((entry) => entry.length > 0);
}

/**
 * Parses `rg --count --with-filename --null` records (`<path>\0<digits>\r?\n`)
 * without splitting POSIX filenames that contain embedded newlines.
 */
function parseNulCountRecords(output: ShellOutput): Array<{ path: string; count: string }> {
  let raw = output.text;
  if (output.truncated && raw.length > 0 && !raw.endsWith("\n")) {
    const lastNewline = raw.lastIndexOf("\n");
    raw = lastNewline < 0 ? "" : raw.slice(0, lastNewline + 1);
  }
  const records: Array<{ path: string; count: string }> = [];
  let pos = 0;
  while (pos < raw.length) {
    const nulIdx = raw.indexOf("\0", pos);
    if (nulIdx < 0) break;
    const path = raw.slice(pos, nulIdx);
    const nlIdx = raw.indexOf("\n", nulIdx + 1);
    const endIdx = nlIdx >= 0 ? nlIdx : raw.length;
    const countRaw = raw.slice(nulIdx + 1, endIdx).replace(/\r$/u, "");
    if (/^[0-9]+$/u.test(countRaw) && path.length > 0) {
      records.push({ path, count: countRaw });
    }
    pos = nlIdx >= 0 ? nlIdx + 1 : raw.length;
  }
  return records;
}

const MAX_GREP_RECORD_RENDER_BYTES = MAX_GREP_MODEL_BYTES + 4096;
const MAX_GREP_CARD_BYTES = 128 * 1024;

interface RgJsonText {
  text?: string;
  bytes?: string;
}

interface RgJsonSubmatch {
  match: RgJsonText;
  start: number;
  end: number;
}

interface RgJsonEvent {
  type?: string;
  data?: {
    path?: RgJsonText;
    lines?: RgJsonText;
    line_number?: number | null;
    submatches?: RgJsonSubmatch[];
  };
}

interface GrepContextEntry {
  readonly lineNumber: number;
  readonly rendered: string;
}

interface OnlyMatchContextMeta {
  readonly startLine: number;
  readonly endLine: number;
  readonly matchLines: ReadonlyArray<{ readonly lineNumber: number; readonly rendered: string }>;
  readonly fileContext: ReadonlyArray<GrepContextEntry>;
}

interface ParsedGrepRecord {
  canonical: string;
  shown: string;
  lastLineNumber: number;
  hasMatch: boolean;
  renderedLines: string[];
  renderedBytes: number;
  renderedTruncated: boolean;
  cardMatches: Array<{ lineNumber: number; line: string }>;
  onlyMatchMeta?: OnlyMatchContextMeta;
}

const strictPathDecoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

function decodeRgText(field: RgJsonText | undefined): string {
  if (!field) return "";
  if (typeof field.text === "string") return field.text;
  if (typeof field.bytes === "string") return Buffer.from(field.bytes, "base64").toString("utf8");
  return "";
}

/**
 * Decodes a ripgrep JSON `data.path` field strictly as UTF-8 so distinct non-UTF-8
 * POSIX filenames cannot silently collide under lossy U+FFFD replacement.
 */
function decodeRgPath(field: RgJsonText | undefined): string {
  if (!field) return "";
  if (typeof field.text === "string") return field.text;
  if (typeof field.bytes === "string") {
    try {
      return strictPathDecoder.decode(Buffer.from(field.bytes, "base64"));
    } catch {
      throw new Error("Grep encountered a filename that cannot be represented as UTF-8");
    }
  }
  return "";
}

function appendBoundedRendered(record: ParsedGrepRecord, line: string): void {
  if (record.renderedTruncated) return;
  const lineBytes = (record.renderedLines.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
  if (record.renderedBytes + lineBytes > MAX_GREP_RECORD_RENDER_BYTES) {
    // Keep one partial boundary line if needed so final truncateBytes() cuts cleanly
    // at MAX_GREP_MODEL_BYTES without storing 200k excess lines in memory.
    if (record.renderedBytes < MAX_GREP_MODEL_BYTES) {
      record.renderedLines.push(sliceUtf8Bytes(line, MAX_GREP_MODEL_BYTES - record.renderedBytes + 64));
      record.renderedBytes = MAX_GREP_RECORD_RENDER_BYTES;
    }
    record.renderedTruncated = true;
    return;
  }
  record.renderedLines.push(line);
  record.renderedBytes += lineBytes;
}

/**
 * Computes line offsets for ordered byte-start positions in linear O(N) time
 * using a monotonic cursor over the raw byte sequence (never rescanning earlier bytes).
 */
export function countNewlinesMonotonic(
  buf: Uint8Array,
  starts: readonly number[],
): { readonly lineOffsets: number[]; readonly scannedBytes: number } {
  const lineOffsets: number[] = [];
  let scanPos = 0;
  let lineOffset = 0;
  let scannedBytes = 0;
  for (let i = 0; i < starts.length; i += 1) {
    const prefixEnd = Math.min(Math.max(0, starts[i]!), buf.length);
    if (prefixEnd < scanPos) {
      scanPos = 0;
      lineOffset = 0;
    }
    while (scanPos < prefixEnd) {
      if (buf[scanPos] === 0x0a) lineOffset += 1;
      scanPos += 1;
      scannedBytes += 1;
    }
    lineOffsets.push(lineOffset);
  }
  return { lineOffsets, scannedBytes };
}

/**
 * Stores a match entry on a parsed record, bounding only an individual pathological
 * line to `MAX_GREP_CARD_BYTES` so memory stays bounded while earlier pages NEVER
 * consume the serialized card budget of later paginated pages (P2-07).
 */
function pushRawCardMatch(record: ParsedGrepRecord, lineNumber: number, line: string): void {
  const rawBytes = Buffer.byteLength(line, "utf8");
  const stored = rawBytes > MAX_GREP_CARD_BYTES ? `${sliceUtf8Bytes(line, MAX_GREP_CARD_BYTES - 3)}…` : line;
  record.cardMatches.push({ lineNumber, line: stored });
}

function lowerBoundContext(entries: readonly GrepContextEntry[], targetLine: number): { index: number; steps: number } {
  let lo = 0;
  let hi = entries.length;
  let steps = 0;
  while (lo < hi) {
    steps += 1;
    const mid = (lo + hi) >>> 1;
    if (entries[mid]!.lineNumber < targetLine) lo = mid + 1;
    else hi = mid;
  }
  return { index: lo, steps };
}

/**
 * Clips a single card match text via binary search over valid UTF-16 scalar boundaries
 * so `JSON.stringify({ lineNumber, line })` is guaranteed `<= maxSerializedBytes` even
 * under heavy JSON escaping (quotes, backslashes, control chars, multibyte UTF-8).
 */
function clipCardMatchForJsonBudget(
  lineNumber: number,
  line: string,
  maxSerializedBytes: number,
): { lineNumber: number; line: string; bytes: number } | undefined {
  const fullBytes = Buffer.byteLength(JSON.stringify({ lineNumber, line }), "utf8");
  if (fullBytes <= maxSerializedBytes) {
    return { lineNumber, line, bytes: fullBytes };
  }
  const minBytes = Buffer.byteLength(JSON.stringify({ lineNumber, line: "…" }), "utf8");
  if (minBytes > maxSerializedBytes) return undefined;

  let lo = 0;
  let hi = line.length;
  let best = "…";
  let bestBytes = minBytes;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    let end = mid;
    // Never split a UTF-16 surrogate pair; adjust only the candidate slice endpoint
    // while advancing `lo`/`hi` using the unmodified `mid` so progress is guaranteed.
    if (end > 0 && end < line.length) {
      const code = line.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    const candidate = `${line.slice(0, end)}…`;
    const bytes = Buffer.byteLength(JSON.stringify({ lineNumber, line: candidate }), "utf8");
    if (bytes <= maxSerializedBytes) {
      best = candidate;
      bestBytes = bytes;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { lineNumber, line: best, bytes: bestBytes };
}

/**
 * Renders a paginated slice of `ParsedGrepRecord`s:
 * - Combines overlapping/adjacent `-o` + context hunks across selected submatches so
 *   shared context lines appear once and `--` appears only between disjoint hunks.
 * - Traverses ONLY actual captured context entries via binary search (`O(log C + K)`),
 *   never iterating over sparse requested line ranges (`-A 1000000`).
 * - Enforces exact `MAX_GREP_CARD_BYTES` (128 KiB) serialized JSON budget strictly on
 *   the selected page so earlier pages cannot starve later pages.
 */
export function renderGrepContentPage(
  pageRecords: readonly ParsedGrepRecord[],
  options: {
    readonly hasContext: boolean;
    readonly beforeContext: number;
    readonly afterContext: number;
    readonly stdoutTruncated: boolean;
  },
): {
  readonly content: string;
  readonly truncated: boolean;
  readonly cardFiles: Array<{ path: string; matches: Array<{ lineNumber: number; line: string }> }>;
  readonly contextLookupOps: number;
} {
  const beforeWindow = Math.max(0, options.beforeContext);
  const afterWindow = Math.max(0, options.afterContext);
  const renderedLines: string[] = [];
  let renderedBytes = 0;
  let renderBudgetHit = false;
  let contextLookupOps = 0;

  const pushRenderedLine = (line: string): void => {
    if (renderBudgetHit) return;
    const addBytes = (renderedLines.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf8");
    if (renderedBytes + addBytes > MAX_GREP_RECORD_RENDER_BYTES) {
      if (renderedBytes < MAX_GREP_MODEL_BYTES) {
        renderedLines.push(sliceUtf8Bytes(line, MAX_GREP_MODEL_BYTES - renderedBytes + 64));
      }
      renderBudgetHit = true;
      return;
    }
    renderedLines.push(line);
    renderedBytes += addBytes;
  };

  let hunkIndex = 0;
  for (let i = 0; i < pageRecords.length; ) {
    const first = pageRecords[i]!;
    if (first.onlyMatchMeta !== undefined) {
      // Merge consecutive selected `-o` records from the same file whose effective context
      // intervals `[startLine - before, endLine + after]` overlap or touch.
      const group: ParsedGrepRecord[] = [first];
      let groupStartLine = first.onlyMatchMeta.startLine;
      let groupEndLine = first.onlyMatchMeta.endLine;
      let j = i + 1;
      while (j < pageRecords.length) {
        const next = pageRecords[j]!;
        const nextMeta = next.onlyMatchMeta;
        if (nextMeta === undefined || next.canonical !== first.canonical) break;
        const prevCtxEnd = groupEndLine + afterWindow;
        const nextCtxStart = Math.max(1, nextMeta.startLine - beforeWindow);
        if (nextCtxStart > prevCtxEnd + 1) break;
        group.push(next);
        if (nextMeta.startLine < groupStartLine) groupStartLine = nextMeta.startLine;
        if (nextMeta.endLine > groupEndLine) groupEndLine = nextMeta.endLine;
        j += 1;
      }

      if (options.hasContext && hunkIndex > 0) {
        pushRenderedLine("--");
      }
      hunkIndex += 1;

      // Collect actual captured context entries falling inside ANY selected record's context
      // window within this merged hunk using binary search on the sorted sparse array.
      const fileContext = first.onlyMatchMeta.fileContext;
      const ctxMin = Math.max(1, groupStartLine - beforeWindow);
      const ctxMax = groupEndLine + afterWindow;
      const lb = lowerBoundContext(fileContext, ctxMin);
      contextLookupOps += lb.steps + 1;

      const hunkMatchLines: Array<{ lineNumber: number; rendered: string }> = [];
      const matchedLineNumbers = new Set<number>();
      for (const rec of group) {
        for (const ml of rec.onlyMatchMeta!.matchLines) {
          hunkMatchLines.push(ml);
          matchedLineNumbers.add(ml.lineNumber);
        }
      }

      // Merge-walk ascending context lines and match lines so every context line in the
      // merged hunk renders at most once, interleaved in exact line-number order.
      let cIdx = lb.index;
      let mIdx = 0;
      while (!renderBudgetHit && (cIdx < fileContext.length || mIdx < hunkMatchLines.length)) {
        const ctxEntry = cIdx < fileContext.length ? fileContext[cIdx]! : undefined;
        const validCtx = ctxEntry !== undefined && ctxEntry.lineNumber <= ctxMax ? ctxEntry : undefined;
        const matchEntry = mIdx < hunkMatchLines.length ? hunkMatchLines[mIdx]! : undefined;
        if (validCtx === undefined && matchEntry === undefined) break;

        if (validCtx !== undefined && (matchEntry === undefined || validCtx.lineNumber < matchEntry.lineNumber)) {
          contextLookupOps += 1;
          if (!matchedLineNumbers.has(validCtx.lineNumber)) {
            pushRenderedLine(validCtx.rendered);
          }
          cIdx += 1;
        } else if (matchEntry !== undefined) {
          pushRenderedLine(matchEntry.rendered);
          mIdx += 1;
        } else {
          break;
        }
      }

      i = j;
      continue;
    }

    if (options.hasContext && hunkIndex > 0) {
      pushRenderedLine("--");
    }
    hunkIndex += 1;
    if (!renderBudgetHit) {
      for (let lineIdx = 0; lineIdx < first.renderedLines.length; lineIdx += 1) {
        pushRenderedLine(first.renderedLines[lineIdx]!);
        if (renderBudgetHit) break;
      }
      if (first.renderedTruncated) renderBudgetHit = true;
    }
    i += 1;
  }

  // Exact post-pagination serialized JSON card budget (`<= MAX_GREP_CARD_BYTES`, 0 slack).
  const cardFilesMap = new Map<string, { path: string; matches: Array<{ lineNumber: number; line: string }> }>();
  const cardFiles: Array<{ path: string; matches: Array<{ lineNumber: number; line: string }> }> = [];
  let serializedCardBytes = 2; // "[]"
  let cardBudgetExhausted = false;

  for (let i = 0; i < pageRecords.length && !cardBudgetExhausted; i += 1) {
    const record = pageRecords[i]!;
    if (record.cardMatches.length === 0) continue;
    let file = cardFilesMap.get(record.shown);
    let pendingNewFileOverhead = 0;
    if (file === undefined) {
      const shellBytes = Buffer.byteLength(JSON.stringify({ path: record.shown, matches: [] }), "utf8");
      pendingNewFileOverhead = (cardFiles.length > 0 ? 1 : 0) + shellBytes;
    }

    for (let j = 0; j < record.cardMatches.length; j += 1) {
      const m = record.cardMatches[j]!;
      const commaBytes = file === undefined ? 0 : file.matches.length > 0 ? 1 : 0;
      const fileOverhead = file === undefined ? pendingNewFileOverhead : 0;
      const availForMatch = MAX_GREP_CARD_BYTES - serializedCardBytes - fileOverhead - commaBytes;
      if (availForMatch <= 0) {
        cardBudgetExhausted = true;
        break;
      }
      const clipped = clipCardMatchForJsonBudget(m.lineNumber, m.line, availForMatch);
      if (clipped === undefined) {
        cardBudgetExhausted = true;
        break;
      }
      if (file === undefined) {
        file = { path: record.shown, matches: [] };
        cardFilesMap.set(record.shown, file);
        cardFiles.push(file);
        serializedCardBytes += pendingNewFileOverhead;
        pendingNewFileOverhead = 0;
      }
      file.matches.push({ lineNumber: clipped.lineNumber, line: clipped.line });
      serializedCardBytes += commaBytes + clipped.bytes;
    }
  }

  const rawContent = renderedLines.join("\n");
  const capped = truncateBytes(rawContent, MAX_GREP_MODEL_BYTES, options.stdoutTruncated || renderBudgetHit);
  return {
    content: capped.text,
    truncated: capped.truncated,
    cardFiles,
    contextLookupOps,
  };
}

/**
 * Parses `rg --json` output into logical records in O(N) time without unbounded
 * array spreads or quadratic submatch scanning.
 *
 * - Multiline matches and contiguous context hunks stay indivisible across pages.
 * - `-o` (`--only-matching`) filters zero-length matches, preserves raw ripgrep
 *   bytes (`data.lines.bytes`) for byte-offset calculation, scans newlines in
 *   linear time via `countNewlinesMonotonic()`, and keeps individual submatches
 *   as pagination units with sparse sorted per-file context references for
 *   deduplicated page-level hunk rendering.
 */
export function parseRgJsonContent(
  output: ShellOutput,
  workdir: string,
  options: {
    readonly showLineNumbers: boolean;
    readonly onlyMatching: boolean;
    readonly groupContext: boolean;
    readonly beforeContext?: number;
    readonly afterContext?: number;
  },
): { records: ParsedGrepRecord[]; totalMatches: number } {
  const lines = completeOutputLines(output);
  const records: ParsedGrepRecord[] = [];
  let totalMatches = 0;
  let currentGroup: ParsedGrepRecord | undefined;
  let confirmedAfterLimit = 0;
  const hasExplicitContextWindow =
    options.beforeContext !== undefined || options.afterContext !== undefined;
  const beforeWindow = Math.max(
    0,
    options.beforeContext ?? (options.groupContext && !hasExplicitContextWindow ? Number.MAX_SAFE_INTEGER : 0),
  );
  const afterWindow = Math.max(
    0,
    options.afterContext ?? (options.groupContext && !hasExplicitContextWindow ? Number.MAX_SAFE_INTEGER : 0),
  );
  let pendingContext: Array<{ canonical: string; lineNumber: number; rendered: string }> = [];

  const formatLine = (shown: string, lineNumber: number, sepChar: ":" | "-", text: string): string =>
    options.showLineNumbers ? `${shown}${sepChar}${lineNumber}${sepChar}${text}` : `${shown}${sepChar}${text}`;

  const createRecord = (canonical: string, shown: string, endLineNumber: number): ParsedGrepRecord => ({
    canonical,
    shown,
    lastLineNumber: endLineNumber,
    hasMatch: false,
    renderedLines: [],
    renderedBytes: 0,
    renderedTruncated: false,
    cardMatches: [],
  });

  const targetRecordFor = (canonical: string, shown: string, startLineNumber: number, endLineNumber: number): ParsedGrepRecord => {
    if (
      options.groupContext &&
      currentGroup !== undefined &&
      currentGroup.canonical === canonical &&
      startLineNumber <= currentGroup.lastLineNumber + 1
    ) {
      currentGroup.lastLineNumber = Math.max(currentGroup.lastLineNumber, endLineNumber);
      return currentGroup;
    }
    const rec = createRecord(canonical, shown, endLineNumber);
    records.push(rec);
    currentGroup = options.groupContext ? rec : undefined;
    confirmedAfterLimit = 0;
    return rec;
  };

  // When `-o` is combined with context flags, record actual captured context lines in a
  // sparse sorted list per file and attach lightweight references to each submatch record.
  // Overlapping context deduplication and bounded interval traversal occur AFTER pagination.
  const onlyMatchWithContext = options.onlyMatching && options.groupContext;
  let fileContextMap = new Map<number, string>();
  let pendingOnlyMatches: Array<{
    canonical: string;
    shown: string;
    subStartLine: number;
    subEndLine: number;
    effectiveLines: string[];
  }> = [];

  const flushOnlyMatchFile = () => {
    if (pendingOnlyMatches.length === 0) {
      fileContextMap = new Map();
      return;
    }
    const sortedContext: GrepContextEntry[] = [...fileContextMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([lineNumber, rendered]) => ({ lineNumber, rendered }));
    for (const item of pendingOnlyMatches) {
      const rec = createRecord(item.canonical, item.shown, item.subEndLine);
      rec.hasMatch = true;
      const matchLines: Array<{ lineNumber: number; rendered: string }> = [];
      for (let idx = 0; idx < item.effectiveLines.length; idx += 1) {
        const lineNo = item.subStartLine + idx;
        const lineVal = item.effectiveLines[idx]!;
        const rendered = formatLine(item.shown, lineNo, ":", lineVal);
        matchLines.push({ lineNumber: lineNo, rendered });
        appendBoundedRendered(rec, rendered);
        pushRawCardMatch(rec, lineNo, lineVal);
      }
      rec.onlyMatchMeta = {
        startLine: item.subStartLine,
        endLine: item.subEndLine,
        matchLines,
        fileContext: sortedContext,
      };
      records.push(rec);
    }
    pendingOnlyMatches = [];
    fileContextMap = new Map();
  };

  for (const rawLine of lines) {
    let event: RgJsonEvent;
    try {
      event = JSON.parse(rawLine) as RgJsonEvent;
    } catch {
      continue;
    }
    if (event.type === "begin" || event.type === "end") {
      if (onlyMatchWithContext) flushOnlyMatchFile();
      currentGroup = undefined;
      confirmedAfterLimit = 0;
      pendingContext = [];
      continue;
    }
    if (event.type !== "match" && event.type !== "context") continue;
    const data = event.data;
    if (!data) continue;

    const rawPath = decodeRgPath(data.path);
    if (!rawPath) continue;
    const canonical = isAbsolute(rawPath) ? rawPath : resolve(workdir, rawPath);
    const shown = displayPath(canonical, workdir);
    const startLineNumber = typeof data.line_number === "number" && data.line_number >= 1 ? data.line_number : 1;
    const rawBlockText = decodeRgText(data.lines);
    const physicalLines = splitTextLines(rawBlockText);
    const endLineNumber = startLineNumber + Math.max(1, physicalLines.length) - 1;

    if (event.type === "match") {
      if (options.onlyMatching && Array.isArray(data.submatches)) {
        // Preserve original ripgrep bytes (`data.lines.bytes`) when present so
        // invalid UTF-8 sequences never shift submatch byte offsets (P2-11).
        const rawBuf =
          typeof data.lines?.bytes === "string"
            ? Buffer.from(data.lines.bytes, "base64")
            : Buffer.from(rawBlockText, "utf8");
        const nonEmptySubs: Array<{ subText: string; start: number }> = [];
        for (const sub of data.submatches) {
          const subText = decodeRgText(sub.match);
          // Match `rg --only-matching` semantics: suppress zero-length empty matches.
          if (subText.length === 0) continue;
          nonEmptySubs.push({ subText, start: sub.start });
        }
        const { lineOffsets } = countNewlinesMonotonic(
          rawBuf,
          nonEmptySubs.map((s) => s.start),
        );

        for (let sIdx = 0; sIdx < nonEmptySubs.length; sIdx += 1) {
          const { subText } = nonEmptySubs[sIdx]!;
          totalMatches += 1;
          const subLines = splitTextLines(subText);
          const effectiveLines = subLines.length > 0 ? subLines : [subText];
          const subStartLine = startLineNumber + lineOffsets[sIdx]!;
          const subEndLine = subStartLine + effectiveLines.length - 1;

          if (onlyMatchWithContext) {
            pendingOnlyMatches.push({
              canonical,
              shown,
              subStartLine,
              subEndLine,
              effectiveLines,
            });
          } else {
            const target = targetRecordFor(canonical, shown, subStartLine, subEndLine);
            target.hasMatch = true;
            for (let idx = 0; idx < effectiveLines.length; idx += 1) {
              const lineNo = subStartLine + idx;
              const lineVal = effectiveLines[idx]!;
              appendBoundedRendered(target, formatLine(shown, lineNo, ":", lineVal));
              pushRawCardMatch(target, lineNo, lineVal);
            }
          }
        }
        continue;
      }

      totalMatches += 1;
      const keptPending =
        beforeWindow > 0
          ? pendingContext.filter(
              (ctxLine) =>
                ctxLine.canonical === canonical &&
                ctxLine.lineNumber >= startLineNumber - beforeWindow &&
                ctxLine.lineNumber < startLineNumber,
            )
          : [];
      pendingContext = [];
      const earliestLine = keptPending.length > 0 ? keptPending[0]!.lineNumber : startLineNumber;
      const target = targetRecordFor(canonical, shown, earliestLine, endLineNumber);
      target.hasMatch = true;
      confirmedAfterLimit = Math.max(confirmedAfterLimit, endLineNumber + afterWindow);
      for (const ctxLine of keptPending) {
        appendBoundedRendered(target, ctxLine.rendered);
      }
      const effectiveLines = physicalLines.length > 0 ? physicalLines : [""];
      for (let idx = 0; idx < effectiveLines.length; idx += 1) {
        const lineNo = startLineNumber + idx;
        const lineVal = effectiveLines[idx]!;
        appendBoundedRendered(target, formatLine(shown, lineNo, ":", lineVal));
        pushRawCardMatch(target, lineNo, lineVal);
      }
      continue;
    }

    const effectiveLines = physicalLines.length > 0 ? physicalLines : [""];
    if (onlyMatchWithContext) {
      for (let idx = 0; idx < effectiveLines.length; idx += 1) {
        const lineNo = startLineNumber + idx;
        fileContextMap.set(lineNo, formatLine(shown, lineNo, "-", effectiveLines[idx]!));
      }
      continue;
    }
    if (pendingContext.length > 0 && pendingContext[0]!.canonical !== canonical) {
      pendingContext = [];
    }
    for (let idx = 0; idx < effectiveLines.length; idx += 1) {
      const lineNo = startLineNumber + idx;
      const rendered = formatLine(shown, lineNo, "-", effectiveLines[idx]!);
      if (
        options.groupContext &&
        currentGroup !== undefined &&
        currentGroup.canonical === canonical &&
        currentGroup.hasMatch &&
        lineNo <= confirmedAfterLimit &&
        lineNo <= currentGroup.lastLineNumber + 1
      ) {
        currentGroup.lastLineNumber = Math.max(currentGroup.lastLineNumber, lineNo);
        appendBoundedRendered(currentGroup, rendered);
      } else {
        pendingContext.push({ canonical, lineNumber: lineNo, rendered });
      }
    }
  }
  if (onlyMatchWithContext) flushOnlyMatchFile();

  // Retain only records that actually received at least one complete match event so
  // leading context preceding a capture-truncated match never surfaces as an orphaned hunk.
  return { records: records.filter((rec) => rec.hasMatch), totalMatches };
}

async function executeShell(
  ctx: Context,
  exec: { agent?: unknown; signal: AbortSignal },
  request: { command: string; workdir: string; timeoutMs: number; stdoutMaxBytes: number },
): Promise<ShellRunResult> {
  const shell = shellService(ctx);
  const spec = shell.resolve({
    ...request,
    onExpiry: "kill",
    signal: exec.signal,
    sandboxPolicy: sandboxPolicy(ctx, exec),
  });
  return (await shell.execute(spec)).result();
}

function displayPath(path: string, workdir: string): string {
  const rel = relative(workdir, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : path;
}

function noteTouch(
  touches: ZCodeFileTouches,
  exec: { agent?: unknown },
  path: string,
  requestedPath: string,
  sourceTool: "read" | "write" | "edit" | "glob" | "grep",
  requestedCwd?: string,
): void {
  if (exec.agent !== undefined) {
    touches.record(exec.agent as any, {
      path,
      requestedPath,
      sourceTool,
      ...(requestedCwd === undefined ? {} : { requestedCwd }),
    });
  }
}

function matchesBytes(data: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (data.byteLength < offset + expected.length) return false;
  return expected.every((byte, index) => data[offset + index] === byte);
}

function matchesAscii(data: Uint8Array, offset: number, value: string): boolean {
  if (data.byteLength < offset + value.length) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (data[offset + index] !== value.charCodeAt(index)) return false;
  }
  return true;
}

function sniffImageMediaType(data: Uint8Array): string | undefined {
  if (matchesBytes(data, 0, PNG_SIGNATURE)) return "image/png";
  if (matchesBytes(data, 0, JPEG_SIGNATURE)) return "image/jpeg";
  if (matchesAscii(data, 0, "GIF87a") || matchesAscii(data, 0, "GIF89a")) return "image/gif";
  if (matchesAscii(data, 0, "RIFF") && matchesAscii(data, 8, "WEBP")) return "image/webp";
  return undefined;
}

async function assertImageCapableRoute(
  ctx: Context,
  exec: { agent?: any; signal: AbortSignal },
): Promise<void> {
  const llm = ctx.get("llm" as never) as
    | { resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ inputModalities?: readonly string[] } | undefined> }
    | undefined;
  const routed = exec.agent?.session?.requestHeader?.()?.config;
  const provider = routed?.provider ?? exec.agent?.options?.provider;
  const model = routed?.model ?? exec.agent?.options?.model;
  if (!llm || typeof llm.resolveModelInfo !== "function" || !provider || !model) {
    throw new Error("Read cannot view images: the current model route could not be resolved");
  }
  const info = await llm.resolveModelInfo(provider, model, exec.signal);
  exec.signal.throwIfAborted();
  if (!info?.inputModalities || !info.inputModalities.includes("image")) {
    throw new Error("Read cannot view images because the current model does not support image inputs");
  }
}

/**
 * Bounded chunked reader for large files (`> READ_MAX_BYTES`) when `limit` is provided.
 *
 * Enforces `READ_MAX_SCAN_BYTES` (4 MiB) and hard `READ_MAX_OUTPUT_BYTES` (256 KiB)
 * inclusive of line-number prefixes and `… [line truncated]` notices. Never emits
 * `fs/observed present`.
 */
async function readLargeFileRange(
  ctx: Context,
  file: FsTarget,
  canonicalPath: string,
  fileSize: number,
  startZeroBased: number,
  limit: number,
  signal: AbortSignal,
): Promise<{
  type: "text";
  filePath: string;
  content: string;
  numLines: number;
  startLine: number;
  totalLines: number | null;
  truncated: boolean;
}> {
  const fsAny = ctx.fs as unknown as {
    readByteRange?: (
      target: FsTarget,
      range: { offset: number; length: number },
      signal?: AbortSignal,
    ) => Promise<Uint8Array>;
  };
  if (typeof fsAny.readByteRange !== "function") {
    throw new Error(`File exceeds Read limit of ${READ_MAX_BYTES} bytes`);
  }

  const startLine = startZeroBased + 1;
  const decoder = new StringDecoder("utf8");
  const outputLines: string[] = [];
  let outputBytes = 0;
  let scannedBytes = 0;
  let currentLineIdx = 0;
  let pending = "";
  let reachedEof = false;
  let truncated = false;
  let budgetExhausted = false;
  let limitReached = false;
  let bomChecked = false;
  let sawBytesInCurrentLine = false;

  const suffixBytes = Buffer.byteLength(LINE_TRUNCATED_SUFFIX, "utf8");

  const appendFormattedLine = (
    lineNumber: number,
    rawLine: string,
    forceTruncated = false,
    stripTrailingCr = false,
  ): boolean => {
    const cleanLine = stripTrailingCr && rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const prefix = `${lineNumber}\t`;
    const sepBytes = outputLines.length > 0 ? 1 : 0; // "\n"
    const fullRendered = forceTruncated ? `${prefix}${cleanLine}${LINE_TRUNCATED_SUFFIX}` : `${prefix}${cleanLine}`;
    const fullBytes = Buffer.byteLength(fullRendered, "utf8");
    const remaining = READ_MAX_OUTPUT_BYTES - outputBytes - sepBytes;

    if (fullBytes <= remaining) {
      outputLines.push(fullRendered);
      outputBytes += sepBytes + fullBytes;
      if (forceTruncated) {
        truncated = true;
        budgetExhausted = true;
      }
      return !forceTruncated;
    }

    const prefixBytes = Buffer.byteLength(prefix, "utf8");
    const bodyBudget = remaining - prefixBytes - suffixBytes;
    if (bodyBudget >= 0) {
      const sliced = sliceUtf8Bytes(cleanLine, bodyBudget);
      const rendered = `${prefix}${sliced}${LINE_TRUNCATED_SUFFIX}`;
      outputLines.push(rendered);
      outputBytes += sepBytes + Buffer.byteLength(rendered, "utf8");
      truncated = true;
      budgetExhausted = true;
      return false;
    }

    // No room for another line inside hard output budget.
    truncated = true;
    budgetExhausted = true;
    return false;
  };

  while (scannedBytes < fileSize && scannedBytes < READ_MAX_SCAN_BYTES && !budgetExhausted && !limitReached) {
    signal.throwIfAborted();
    const chunkLen = Math.min(READ_CHUNK_BYTES, fileSize - scannedBytes, READ_MAX_SCAN_BYTES - scannedBytes);
    const bytes = await fsAny.readByteRange(file, { offset: scannedBytes, length: chunkLen }, signal);
    signal.throwIfAborted();
    if (bytes.length === 0) {
      reachedEof = true;
      break;
    }
    scannedBytes += bytes.length;
    if (scannedBytes >= fileSize) reachedEof = true;

    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Track whether any raw bytes belong to the current line (even if buffered as an
    // incomplete UTF-8 sequence inside StringDecoder) for scan-exhaustion detection.
    const lastLfInBuf = buf.lastIndexOf(0x0a);
    const hasTrailingRawBytesAfterLf = lastLfInBuf < buf.length - 1;
    let decoded = decoder.write(buf);
    if (!bomChecked && decoded.length > 0) {
      bomChecked = true;
      if (decoded.startsWith("\uFEFF")) decoded = decoded.slice(1);
    }
    pending += decoded;

    let nlIdx = pending.indexOf("\n");
    while (nlIdx >= 0) {
      const line = pending.slice(0, nlIdx);
      pending = pending.slice(nlIdx + 1);
      sawBytesInCurrentLine = false;
      if (currentLineIdx >= startZeroBased) {
        const lineNo = currentLineIdx + 1;
        const fit = appendFormattedLine(lineNo, line, false, true);
        currentLineIdx += 1;
        if (!fit) {
          break;
        }
        if (outputLines.length >= limit) {
          limitReached = true;
          break;
        }
      } else {
        currentLineIdx += 1;
      }
      nlIdx = pending.indexOf("\n");
    }
    if (!budgetExhausted && !limitReached && (pending.length > 0 || hasTrailingRawBytesAfterLf)) {
      sawBytesInCurrentLine = true;
    }

    // Enforce remaining output byte budget dynamically on EVERY requested line once
    // `pending` actually exceeds the untruncated budget. Defer truncation when a
    // provisional trailing `\r` might be the first half of a CRLF split across chunks (P2-02).
    if (!budgetExhausted && !limitReached && currentLineIdx >= startZeroBased && pending.length > 0) {
      const lineNo = currentLineIdx + 1;
      const sepBytes = outputLines.length > 0 ? 1 : 0;
      const prefixBytes = Buffer.byteLength(`${lineNo}\t`, "utf8");
      const remaining = READ_MAX_OUTPUT_BYTES - outputBytes - sepBytes;
      const maxUntruncatedBody = remaining - prefixBytes;
      const checkPending = pending.endsWith("\r") ? pending.slice(0, -1) : pending;
      if (Buffer.byteLength(checkPending, "utf8") > maxUntruncatedBody) {
        appendFormattedLine(lineNo, pending, true, false);
        break;
      }
    }
  }

  if (reachedEof && !budgetExhausted) {
    let flushed = decoder.end();
    if (!bomChecked && flushed.length > 0) {
      bomChecked = true;
      if (flushed.startsWith("\uFEFF")) flushed = flushed.slice(1);
    }
    pending += flushed;
    if (!limitReached && pending.length > 0) {
      if (currentLineIdx >= startZeroBased && outputLines.length < limit) {
        appendFormattedLine(currentLineIdx + 1, pending, false, false);
        currentLineIdx += 1;
        pending = "";
      } else if (currentLineIdx < startZeroBased) {
        currentLineIdx += 1;
        pending = "";
      }
    }
  }

  if (!budgetExhausted && !limitReached && !reachedEof) {
    // Hit READ_MAX_SCAN_BYTES before EOF.
    // Treat zero consumed bytes from the first requested line as an unreached offset (P2-03).
    if (
      currentLineIdx < startZeroBased ||
      (outputLines.length === 0 && pending.length === 0 && !sawBytesInCurrentLine)
    ) {
      throw new Error(
        `File exceeds Read scan limit of ${READ_MAX_SCAN_BYTES} bytes before reaching line ${startLine}`,
      );
    }
    if (outputLines.length === 0 && (pending.length > 0 || sawBytesInCurrentLine)) {
      // Scan budget exhausted inside the first requested line (including inside an
      // incomplete multi-byte UTF-8 lead byte): return 1 truncated line without U+FFFD.
      appendFormattedLine(currentLineIdx + 1, pending, true, false);
    }
    truncated = true;
  }

  if (reachedEof && currentLineIdx <= startZeroBased && outputLines.length === 0) {
    const totalLines = currentLineIdx;
    return {
      type: "text",
      filePath: canonicalPath,
      content: `<system-reminder>Warning: the file exists but is shorter than the provided offset (${startLine}). The file has ${totalLines} lines.</system-reminder>`,
      numLines: 0,
      startLine,
      totalLines,
      truncated: false,
    };
  }

  // Exact EOF with no unread bytes and no budget truncation is NOT truncated;
  // when EOF has not been established, report `totalLines: null` instead of a
  // misleading partial count.
  const exactEof = reachedEof && pending.length === 0 && !budgetExhausted;
  if (!exactEof) truncated = true;

  return {
    type: "text",
    filePath: canonicalPath,
    content: outputLines.join("\n"),
    numLines: outputLines.length,
    startLine,
    totalLines: exactEof ? currentLineIdx : null,
    truncated,
  };
}

function formatImageReadOutput(displayPathText: string, image: AttachmentRef): string {
  let scaled = "";
  if (image.originalDimensions !== undefined) {
    const x = (image.originalDimensions.width / image.width).toFixed(2);
    const y = (image.originalDimensions.height / image.height).toFixed(2);
    const advice = x === y ? `multiply coordinates by ${x}` : `multiply x coordinates by ${x} and y coordinates by ${y}`;
    scaled = ` (downscaled from ${image.originalDimensions.width}x${image.originalDimensions.height} px; ${advice} to locate features in the original file)`;
  }
  return `<path>${displayPathText}</path>\n<type>image</type>\n<content>\n${image.mediaType} image, ${image.width}x${image.height} px, ${image.bytes} bytes${scaled}\n</content>`;
}

type ReadToolValue =
  | {
      type: "text";
      filePath: string;
      content: string;
      numLines: number;
      startLine: number;
      totalLines: number | null;
      truncated?: boolean;
    }
  | {
      type: "image";
      filePath: string;
      image: AttachmentRef;
    };

type ReadRenderedBlocks = ReturnType<ToolDefinition["output"]["render"]>;

function renderReadOutput(value: ReadToolValue): ReadRenderedBlocks {
  if (value.type === "image") {
    return [
      { type: "text", text: formatImageReadOutput(value.filePath, value.image) },
      // Single documented boundary: AttachmentRef matches host ImageAttachmentRef
      // (whose attachmentId is branded inside @deepseek-ai/dsh-llm).
      { type: "image", attachment: { ...value.image } } as unknown as ReadRenderedBlocks[number],
    ];
  }
  return [{ type: "text", text: value.content }];
}

export function apply(ctx: Context): void {
  const touches = zcodeFileTouches;

  const readDefinition = defineTool({
    name: "Read",
    description: READ_PROVIDER_DESCRIPTION,
    parameters: {
      file_path: { type: "string", required: true, description: "The absolute path to the file to read" },
      offset: { type: "number", description: "The line number to start reading from. Only provide if the file is too large to read at once" },
      limit: { type: "number", description: "The number of lines to read. Only provide if the file is too large to read at once." },
    },
    output: {
      schema: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: {
              type: { type: "string", required: true, const: "text" },
              filePath: { type: "string", required: true },
              content: { type: "string", required: true },
              numLines: { type: "integer", required: true },
              startLine: { type: "integer", required: true },
              totalLines: { required: true, oneOf: [{ type: "integer" }, { type: "null" }] },
              truncated: { type: "boolean" },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              type: { type: "string", required: true, const: "image" },
              filePath: { type: "string", required: true },
              image: {
                type: "object",
                required: true,
                additionalProperties: false,
                properties: {
                  attachmentId: { type: "string", required: true },
                  mediaType: { type: "string", required: true, enum: ["image/png", "image/jpeg", "image/webp", "image/gif"] },
                  bytes: { type: "integer", required: true },
                  width: { type: "integer", required: true },
                  height: { type: "integer", required: true },
                  name: { type: "string" },
                  originalDimensions: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      width: { type: "integer", required: true },
                      height: { type: "integer", required: true },
                    },
                  },
                },
              },
            },
          },
        ],
      },
      render: (_args, value) => renderReadOutput(value),
      presentationMeta: (_args, value) => readPresentationMeta(value),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec): Promise<ReadToolValue> {
      if (args.file_path.trim().length === 0) throw new ToolArgsError(["path must be non-empty"]);
      if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) {
        throw new ToolArgsError(["offset must be a non-negative integer"]);
      }
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1)) {
        throw new ToolArgsError(["limit must be a positive integer"]);
      }
      const requestedCwd = await cwd(ctx, exec);
      const file = await ctx.fs.resolve(args.file_path, { cwd: requestedCwd, signal: exec.signal });
      const info = await ctx.fs.stat(file, exec.signal);
      exec.signal.throwIfAborted();
      if (info === undefined) {
        observe(ctx, file, { kind: "absent" }, exec);
        throw new Error(`File not found: ${args.file_path}`);
      }
      if (info.type !== "file") {
        throw new Error(`Not a regular file: ${args.file_path}`);
      }
      const canonicalPath = ctx.fs.processPath(file);

      // Bounded image reading whenever extension OR leading magic bytes identify a
      // supported image (including extensionless files and unrecognized extensions
      // like `.bin`, ensuring binary images never fall through to text observation).
      const ext = extname(args.file_path).toLowerCase();
      const declaredImageType = IMAGE_EXTENSIONS[ext];
      const attachments = ctx.get("attachments" as never) as AttachmentStore | undefined;
      let sniffedImageType: string | undefined;
      if (declaredImageType === undefined && (info.size === undefined || info.size > 0)) {
        const fsAny = ctx.fs as unknown as {
          readByteRange?: (target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal) => Promise<Uint8Array>;
        };
        if (typeof fsAny.readByteRange === "function") {
          const header = await fsAny.readByteRange(file, { offset: 0, length: 16 }, exec.signal);
          exec.signal.throwIfAborted();
          sniffedImageType = sniffImageMediaType(header);
        }
      }
      const imageMediaType = declaredImageType ?? sniffedImageType;
      if (imageMediaType !== undefined) {
        if (attachments === undefined) {
          throw new Error(`Cannot read image "${args.file_path}": the host attachments service is unavailable`);
        }
        if (!attachments.imageLimits.mediaTypes.includes(imageMediaType)) {
          throw new Error(`Cannot read "${args.file_path}": ${imageMediaType} images are not accepted by this deployment`);
        }
        await assertImageCapableRoute(ctx, exec);
        const byteCap = Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes);
        const data = await ctx.fs.readBytes(file, exec.signal, byteCap);
        exec.signal.throwIfAborted();
        const saved = await attachments.saveImage({
          data,
          mediaType: imageMediaType,
          name: basename(file.displayPath),
        });
        exec.signal.throwIfAborted();
        noteTouch(touches, exec, canonicalPath, args.file_path, "read", requestedCwd);
        observe(ctx, file, { kind: "present", version: info.version }, exec);
        return {
          type: "image" as const,
          filePath: canonicalPath,
          image: {
            attachmentId: saved.attachmentId,
            mediaType: saved.mediaType,
            bytes: saved.bytes,
            width: saved.width,
            height: saved.height,
            ...(saved.name === undefined ? {} : { name: saved.name }),
            ...(saved.originalDimensions === undefined ? {} : { originalDimensions: { ...saved.originalDimensions } }),
          },
        };
      }

      // Upstream 1-based offset (`offset <= 1` starts at line 1 / index 0).
      const startZeroBased = args.offset === undefined || args.offset <= 1 ? 0 : args.offset - 1;
      const startLine = startZeroBased + 1;
      const limit = args.limit ?? READ_LIMIT;

      // Bounded large-file chunked path when file exceeds 256 KiB and explicit `limit` is provided.
      if (info.size !== undefined && info.size > READ_MAX_BYTES) {
        if (args.limit === undefined) {
          throw new Error(`File exceeds Read limit of ${READ_MAX_BYTES} bytes. Provide offset and limit to read a bounded slice.`);
        }
        const ranged = await readLargeFileRange(
          ctx,
          file,
          canonicalPath,
          info.size,
          startZeroBased,
          limit,
          exec.signal,
        );
        exec.signal.throwIfAborted();
        noteTouch(touches, exec, canonicalPath, args.file_path, "read", requestedCwd);
        return ranged;
      }

      const text = await ctx.fs.readText(file, exec.signal);
      exec.signal.throwIfAborted();
      const lines = splitTextLines(text);
      noteTouch(touches, exec, canonicalPath, args.file_path, "read", requestedCwd);

      if (lines.length === 0) {
        if (startZeroBased === 0) {
          observe(ctx, file, { kind: "present", version: info.version }, exec);
        }
        return {
          type: "text" as const,
          filePath: canonicalPath,
          content: EMPTY_FILE_REMINDER,
          numLines: 0,
          startLine,
          totalLines: 0,
        };
      }

      if (startZeroBased >= lines.length) {
        return {
          type: "text" as const,
          filePath: canonicalPath,
          content: `<system-reminder>Warning: the file exists but is shorter than the provided offset (${startLine}). The file has ${lines.length} lines.</system-reminder>`,
          numLines: 0,
          startLine,
          totalLines: lines.length,
        };
      }

      const selected = lines.slice(startZeroBased, startZeroBased + limit);
      const content = selected.map((line, index) => `${startLine + index}\t${line}`).join("\n");
      const truncated = startZeroBased + selected.length < lines.length;
      const complete = startZeroBased === 0 && !truncated;
      if (complete) {
        observe(ctx, file, { kind: "present", version: info.version }, exec);
      }
      return {
        type: "text" as const,
        filePath: canonicalPath,
        content,
        numLines: selected.length,
        startLine,
        totalLines: lines.length,
        ...(truncated ? { truncated: true } : {}),
      };
    },
  });
  zcodeReadDefinitions.add(readDefinition);
  ctx.tools.register(readDefinition);

  ctx.tools.register(defineTool({
    name: "Write",
    description: WRITE_PROVIDER_DESCRIPTION,
    parameters: {
      file_path: { type: "string", required: true, description: "The absolute path to the file to write (must be absolute, not relative)" },
      content: { type: "string", required: true, description: "The content to write to the file" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          type: { type: "string", required: true, enum: ["create", "update"] },
          filePath: { type: "string", required: true },
          content: { type: "string", required: true },
          originalFile: { required: true, oneOf: [{ type: "string" }, { type: "null" }] },
        },
      },
      render: (_args, value) => [{
        type: "text",
        text: value.type === "create"
          ? `File created successfully at: ${value.filePath}${EDIT_FRESHNESS_SUFFIX}`
          : `The file ${value.filePath} has been updated successfully.${EDIT_FRESHNESS_SUFFIX}`,
      }],
      presentationMeta: (_args, value) => writePresentationMeta(value),
    },
    async execute(args, exec) {
      const resolved = await target(ctx, exec, args.file_path);
      const intent = await ctx.waterfall(
        "fs/write-intent",
        resolved.target,
        exec,
        () => zcodeWriteIntent(ctx, resolved.target, exec),
      );
      const outcome = await ctx.fs.writeText(
        resolved.target,
        args.content,
        intent,
        exec.signal,
        sandboxPolicy(ctx, exec),
      );
      noteTouch(touches, exec, resolved.canonicalPath, args.file_path, "write", resolved.requestedCwd);
      observe(ctx, resolved.target, { kind: "present", version: outcome.version }, exec);
      return {
        type: outcome.operation,
        filePath: resolved.canonicalPath,
        content: outcome.after,
        originalFile: outcome.before,
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "Edit",
    description: EDIT_PROVIDER_DESCRIPTION,
    parameters: {
      file_path: { type: "string", required: true, description: "The absolute path to the file to modify" },
      old_string: { type: "string", required: true, description: "The text to replace" },
      new_string: { type: "string", required: true, description: "The replacement text (must be different from old_string)" },
      replace_all: { type: "boolean", description: "Replace all occurrences of old_string (default false)" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          filePath: { type: "string", required: true },
          oldString: { type: "string", required: true },
          newString: { type: "string", required: true },
          originalFile: { type: "string", required: true },
          diffs: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                path: { type: "string", required: true },
                oldText: { required: true, oneOf: [{ type: "string" }, { type: "null" }] },
                newText: { type: "string", required: true },
              },
            },
          },
          replaceAll: { type: "boolean", required: true },
        },
      },
      render: (args, value) => [{
        type: "text",
        text: args.replace_all === true
          ? `The file ${value.filePath} has been updated. All occurrences were successfully replaced.${EDIT_FRESHNESS_SUFFIX}`
          : `The file ${value.filePath} has been updated successfully.${EDIT_FRESHNESS_SUFFIX}`,
      }],
      presentationMeta: (_args, value) => editPresentationMeta(value),
    },
    async execute(args, exec) {
      if (args.old_string.length === 0) throw new ToolArgsError(["old_string must be non-empty"]);
      if (args.old_string === args.new_string) throw new ToolArgsError(["old_string and new_string must differ"]);
      const resolved = await target(ctx, exec, args.file_path);
      const intent = await ctx.waterfall(
        "fs/edit-intent",
        resolved.target,
        exec,
        () => zcodeEditIntent(ctx, resolved.target, exec),
      );
      const outcome = await ctx.fs.editText(
        resolved.target,
        {
          oldString: args.old_string,
          newString: args.new_string,
          replaceAll: args.replace_all ?? false,
        },
        intent,
        exec.signal,
        sandboxPolicy(ctx, exec),
      );
      noteTouch(touches, exec, resolved.canonicalPath, args.file_path, "edit", resolved.requestedCwd);
      observe(ctx, resolved.target, { kind: "present", version: outcome.version }, exec);
      return {
        filePath: resolved.canonicalPath,
        oldString: args.old_string,
        newString: args.new_string,
        originalFile: outcome.before,
        diffs: computeHunkDiffs(resolved.canonicalPath, outcome.before, outcome.after),
        replaceAll: args.replace_all ?? false,
      };
    },
  }));

  const bashDefinition = defineTool({
    name: "Bash",
    description: createBashProviderDescription(searchMode(ctx) === "bash"),
    parameters: {
      command: { type: "string", required: true, description: "The command to execute" },
      timeout: { type: "number", description: "Optional timeout in milliseconds (maximum 600000)" },
      description: { type: "string", description: "Clear, concise description of what this command does" },
    },
    timeoutMs: 600_000,
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          stdout: { type: "string", required: true },
          stderr: { type: "string", required: true },
          status: { type: "string", required: true, enum: ["completed", "failed", "cancelled", "spawn_error"] },
          exitCode: { oneOf: [{ type: "integer" }, { type: "null" }] },
          signal: { oneOf: [{ type: "string" }, { type: "null" }] },
          cwd: { type: "string", required: true },
          interrupted: { type: "boolean", required: true },
          timedOut: { type: "boolean" },
          aborted: { type: "boolean" },
          timeoutMs: { type: "number" },
          stdoutTruncated: { type: "boolean" },
          stderrTruncated: { type: "boolean" },
        },
      },
      render: (_args, value) => [{
        type: "text",
        text: formatBashRenderText(value),
      }],
      presentationMeta: (_args, value) => ({
        cwd: value.cwd,
        status: value.status,
        exitCode: value.exitCode ?? null,
        signal: value.signal ?? null,
        interrupted: value.interrupted,
      }),
    },
    async execute(args, exec) {
      if (args.command.trim().length === 0) throw new ToolArgsError(["command must be non-empty"]);
      const timeout = args.timeout ?? 120_000;
      if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 600_000) {
        throw new ToolArgsError(["timeout must be between 1 and 600000 milliseconds"]);
      }
      const workdir = await cwd(ctx, exec);
      let finalCwd = workdir;
      const pwsh = isPwshShell(shellService(ctx));
      const cwdMarker = `${CWD_MARKER}${randomUUID()}:`;
      const script = pwsh
        ? buildPwshScript(args.command, searchMode(ctx) === "bash", cwdMarker)
        : buildBashScript(args.command, searchMode(ctx) === "bash", cwdMarker);
      const outcome = await executeShell(ctx, exec, {
        command: script,
        workdir,
        timeoutMs: timeout,
        stdoutMaxBytes: OUTPUT_MAX_BYTES,
      });
      let stdout = outcome.stdout.text;
      const stderrResult = truncateBytes(outcome.stderr.text, OUTPUT_MAX_BYTES, outcome.stderr.truncated);
      const agent = requireAgent(exec);
      const headerDepth = (agent.session?.header as { delegationDepth?: unknown } | undefined)?.delegationDepth;
      const runtimeDepth = (agent.options as { subagentDepth?: unknown } | undefined)?.subagentDepth;
      const isMainSession =
        !(typeof headerDepth === "number" && headerDepth > 0) &&
        !(typeof runtimeDepth === "number" && runtimeDepth > 0);
      const canPersistCwd =
        isMainSession &&
        !outcome.aborted &&
        !outcome.timedOut &&
        outcome.exitCode === 0 &&
        outcome.sandbox?.denied !== true;
      if (canPersistCwd) {
        exec.signal.throwIfAborted();
      }
      const nulTerminated = !pwsh;
      const inlineMarker = stdout.lastIndexOf(`\n${cwdMarker}`);

      // Separate output sanitization from cwd persistence:
      // 1) Always strip any validated complete per-call marker record (preserving any trailing
      //    diagnostic output after the record), and attempt bounded spill recovery whenever a
      //    spill exists and the caller signal permits reading (including timed-out commands).
      // 2) Persist working-directory updates ONLY when the command succeeded (`exitCode === 0`,
      //    not aborted, not timed out, and not sandbox-denied), per createBashProviderDescription.
      if (outcome.stdout.truncated) {
        let spillInfo: { nextCwd?: string; provenance?: SpillMarkerProvenance } = {};
        if (outcome.stdout.spillPath !== undefined && !exec.signal.aborted) {
          try {
            spillInfo = await readSpillMarkerInfo(
              ctx,
              outcome.stdout.spillPath,
              cwdMarker,
              exec.signal,
              nulTerminated,
              stdout,
            );
            exec.signal.throwIfAborted();
          } catch {
            exec.signal.throwIfAborted();
            spillInfo = {};
          }
        }
        // Sanitize stdout with validated spill provenance BEFORE attempting cwd persistence
        // so a failing `workingDirectory.set()` can never discard already-validated provenance.
        stdout = stripTrailingCwdMarker(stdout, cwdMarker, spillInfo.provenance, nulTerminated);
        if (canPersistCwd && spillInfo.nextCwd !== undefined) {
          await ctx.workingDirectory.set(requireAgent(exec), spillInfo.nextCwd, exec.signal);
          finalCwd = spillInfo.nextCwd;
        }
      } else if (inlineMarker >= 0) {
        const parsed = parseWrapperCwdRecord(stdout, inlineMarker, cwdMarker.length + 1, nulTerminated);
        if (parsed !== undefined) {
          stdout = stdout.slice(0, parsed.startOffset) + stdout.slice(parsed.endOffset);
          if (canPersistCwd) {
            await ctx.workingDirectory.set(requireAgent(exec), parsed.cwd, exec.signal);
            finalCwd = parsed.cwd;
          }
        }
      }
      const stdoutResult = truncateBytes(stdout, OUTPUT_MAX_BYTES, outcome.stdout.truncated);
      return {
        stdout: stdoutResult.text,
        stderr: stderrResult.text,
        status: outcome.aborted || outcome.timedOut
          ? "cancelled" as const
          : outcome.exitCode === 0 && outcome.sandbox?.denied !== true
            ? "completed" as const
            : "failed" as const,
        exitCode: outcome.aborted || outcome.timedOut ? null : outcome.exitCode,
        signal: outcome.signal,
        cwd: finalCwd,
        interrupted: outcome.aborted || outcome.timedOut,
        ...(outcome.timedOut ? { timedOut: true, timeoutMs: timeout } : {}),
        ...(outcome.aborted ? { aborted: true } : {}),
        ...(outcome.stdout.truncated || stdoutResult.truncated ? { stdoutTruncated: true } : {}),
        ...(outcome.stderr.truncated || stderrResult.truncated ? { stderrTruncated: true } : {}),
      };
    },
  });

  // Reflect live searchMode changes in Bash's description (`avoidCommands`).
  Object.defineProperty(bashDefinition, "description", {
    enumerable: true,
    get: () => createBashProviderDescription(searchMode(ctx) === "bash"),
  });
  ctx.tools.register(bashDefinition);

  registerSearchTools(ctx, touches);
}

/** Formats Bash tool output matching upstream ZCode `bash-model-content.ts`. */
export function formatBashRenderText(value: {
  stdout: string;
  stderr: string;
  status: string;
  exitCode?: number | null;
  signal?: string | null;
  interrupted?: boolean;
  timedOut?: boolean;
  aborted?: boolean;
  timeoutMs?: number;
}): string {
  const stdout = value.stdout.replace(/^(\s*\n)+/u, "").trimEnd();
  const stderr = value.stderr.trim();
  if (value.timedOut === true) {
    const timeoutLine = `Command timed out after ${formatBashTimeoutDuration(value.timeoutMs ?? 120_000)}`;
    return [timeoutLine, stderr, value.stdout.trimEnd()].filter(Boolean).join("\n");
  }
  if (value.aborted === true || (value.interrupted === true && value.status === "cancelled")) {
    return [stdout, stderr, "<error>Command was aborted before completion</error>"]
      .filter(Boolean)
      .join("\n");
  }
  if (value.status === "completed" && value.exitCode === 0) {
    return [stdout, stderr].filter(Boolean).join("\n");
  }
  const code = value.exitCode ?? value.signal ?? 1;
  return [`Exit code ${code}`, value.stdout.trimEnd(), stderr].filter(Boolean).join("\n").trim();
}

function buildBashScript(command: string, includeSearchPrelude: boolean, cwdMarker: string): string {
  const prelude = includeSearchPrelude ? embeddedSearchPrelude() : "";
  // Terminate POSIX cwd records with NUL (`\0`) so directory names containing embedded
  // newlines, trailing CR, or trailing spaces survive verbatim, and validate mutable `$PWD`
  // against `.` before trusting it (falling back to `builtin pwd -P` with a 1-char sentinel
  // so trailing newlines in real directory names are preserved).
  return `${prelude}
trap '__zcode_s=$?; __zcode_d="\${PWD-}"; if [[ -z "$__zcode_d" || "$__zcode_d" != /* || ! "$__zcode_d" -ef . ]]; then __zcode_d="$(builtin pwd -P 2>/dev/null && printf x)" || exit "$__zcode_s"; __zcode_d="\${__zcode_d%??}"; [[ "$__zcode_d" == /* ]] || exit "$__zcode_s"; fi; printf "\\n${cwdMarker}%s\\0" "$__zcode_d"; exit "$__zcode_s"' EXIT
eval -- ${shellQuote(command)}`;
}

function buildPwshScript(command: string, includeSearchPrelude: boolean, cwdMarker: string): string {
  const prelude = includeSearchPrelude ? embeddedPwshSearchPrelude() : "";
  return `${prelude}
$global:LASTEXITCODE = 0
$__zcode_rc = 0
try {
${command}
  $__zcode_ok = $?
  if (-not $__zcode_ok) {
    $__zcode_rc = if ($global:LASTEXITCODE) { $global:LASTEXITCODE } else { 1 }
  }
} catch {
  $__zcode_rc = if ($global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { $global:LASTEXITCODE } else { 1 }
  Write-Error $_
} finally {
  Write-Output ("\`n${cwdMarker}" + (Get-Location).ProviderPath + "\`0")
}
if ($__zcode_rc -ne 0) { exit $__zcode_rc }`;
}

function embeddedSearchPrelude(): string {
  return `
find() {
  command find "$@"
}
grep() {
  if command -v rg >/dev/null 2>&1; then
    command rg "$@"
  else
    command grep "$@"
  fi
}`;
}

function embeddedPwshSearchPrelude(): string {
  return `
$__zcode_rg = Get-Command rg -CommandType Application -TotalCount 1 -ErrorAction SilentlyContinue
if ($__zcode_rg) {
  Set-Alias -Name grep -Value $__zcode_rg.Source -Scope Script
} else {
  function grep {
    $global:LASTEXITCODE = 127
    Write-Error 'ripgrep (rg) is required for grep on Windows' -ErrorAction Stop
  }
}`;
}

function registerSearchTools(ctx: Context, touches: ZCodeFileTouches): void {
  const globDefinition = defineTool({
    name: "Glob",
    description: 'Fast file pattern matching. Supports glob patterns like "**/*.js" or "src/**/*.ts". Returns matching file paths sorted by modification time.',
    parameters: {
      pattern: { type: "string", required: true, description: "The glob pattern to match files against" },
      path: { type: "string", description: "The directory to search in. Omit for the current working directory." },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          durationMs: { type: "number", required: true },
          numFiles: { type: "integer", required: true },
          totalFiles: { type: "integer", required: true },
          filenames: { type: "array", required: true, items: { type: "string" } },
          truncated: { type: "boolean", required: true },
        },
      },
      render: (_args, value) => [{ type: "text", text: value.filenames.length ? value.filenames.join("\n") : "No files found" }],
      presentationMeta: (_args, value) => globPresentationMeta(value),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const started = performance.now();
      const workdir = await cwd(ctx, exec);
      const root = args.path ? resolve(workdir, args.path) : workdir;
      const pwsh = isPwshShell(shellService(ctx));
      const outcome = await executeShell(ctx, exec, {
        command: shellCommand(["rg", "--files", "--null", `--glob=${args.pattern}`, "--sort=modified", "--hidden", "--glob=!**/.git/**", "--", root], pwsh),
        workdir,
        timeoutMs: 120_000,
        stdoutMaxBytes: 2_000_000,
      });
      if (outcome.aborted || outcome.timedOut) throw new Error("Glob search was cancelled");
      if (outcome.exitCode !== 0 && outcome.exitCode !== 1) throw new Error(outcome.stderr.text || `Glob failed with exit code ${outcome.exitCode}`);
      const all = completeNulRecords(outcome.stdout);
      const filenames = all.slice(0, 100).map((path) => displayPath(path, workdir));
      for (const path of all.slice(0, 100)) noteTouch(touches, exec, resolve(path), displayPath(path, workdir), "glob");
      return {
        durationMs: Math.round(performance.now() - started),
        numFiles: filenames.length,
        totalFiles: all.length,
        filenames,
        truncated: outcome.stdout.truncated || all.length > 100,
      };
    },
  });

  const grepDefinition = defineTool({
    name: "Grep",
    description: GREP_TOOL_DESCRIPTION,
    parameters: {
      pattern: { type: "string", required: true, description: "The regular expression pattern to search for in file contents" },
      path: { type: "string", description: "File or directory to search in (rg PATH). Defaults to current working directory." },
      glob: { type: "string", description: 'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}") - maps to rg --glob' },
      output_mode: { type: "string", enum: ["content", "files_with_matches", "count"], description: 'Output mode: "content" shows matching lines (supports -A/-B/-C context, -n line numbers, head_limit), "files_with_matches" shows file paths (supports head_limit), "count" shows match counts (supports head_limit). Defaults to "files_with_matches".' },
      "-B": { type: "number", description: 'Number of lines to show before each match (rg -B). Requires output_mode: "content", ignored otherwise.' },
      "-A": { type: "number", description: 'Number of lines to show after each match (rg -A). Requires output_mode: "content", ignored otherwise.' },
      "-C": { type: "number", description: "Alias for context." },
      context: { type: "number", description: 'Number of lines to show before and after each match (rg -C). Requires output_mode: "content", ignored otherwise.' },
      "-n": { type: "boolean", description: 'Show line numbers in output (rg -n). Requires output_mode: "content", ignored otherwise. Defaults to true.' },
      "-i": { type: "boolean", description: "Case insensitive search (rg -i)" },
      "-o": { type: "boolean", description: 'Print only the matched (non-empty) parts of each matching line, one match per output line (rg -o / --only-matching). Requires output_mode: "content", ignored otherwise. Defaults to false.' },
      type: { type: "string", description: "File type to search (rg --type). Common types: js, py, rust, go, java, etc." },
      head_limit: { type: "number", description: "Defaults to 250; 0 means unlimited." },
      offset: { type: "number", description: "Skip entries before applying head_limit. Defaults to 0." },
      multiline: { type: "boolean", description: "Enable multiline mode where . matches newlines and patterns can span lines (rg -U --multiline-dotall). Default: false." },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: { type: "string", required: true, enum: ["content", "files_with_matches", "count"] },
          durationMs: { type: "number", required: true },
          numFiles: { type: "integer", required: true },
          filenames: { type: "array", required: true, items: { type: "string" } },
          content: { type: "string" },
          cardFiles: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                path: { type: "string", required: true },
                matches: {
                  type: "array",
                  required: true,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      lineNumber: { type: "integer", required: true },
                      line: { type: "string", required: true },
                    },
                  },
                },
              },
            },
          },
          numMatches: { type: "integer" },
          truncated: { type: "boolean", required: true },
        },
      },
      render: (_args, value) => [{
        type: "text",
        text: value.content ?? (
          value.filenames.length > 0
            ? (value.truncated
                ? `${value.filenames.join("\n")}\n… output truncated`
                : value.filenames.join("\n"))
            : (value.truncated ? "… output truncated" : "No matches found")
        ),
      }],
      presentationMeta: (_args, value) => grepPresentationMeta(value),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const started = performance.now();
      const workdir = await cwd(ctx, exec);
      const root = args.path ? resolve(workdir, args.path) : workdir;
      const mode = args.output_mode ?? "files_with_matches";
      const showLineNumbers = args["-n"] ?? true;
      const validateContextArg = (name: string, val: number | undefined): number | undefined => {
        if (val === undefined) return undefined;
        if (!Number.isSafeInteger(val) || val < 0) {
          throw new Error(`Grep parameter "${name}" must be a non-negative safe integer`);
        }
        return val;
      };
      let before: number | undefined;
      let after: number | undefined;
      if (mode === "content") {
        // Context flags apply ONLY in content mode (ignored in `files_with_matches` and `count`).
        const contextVal = validateContextArg("context", args.context);
        const cVal = validateContextArg("-C", args["-C"]);
        const bVal = validateContextArg("-B", args["-B"]);
        const aVal = validateContextArg("-A", args["-A"]);
        const contextLines = contextVal ?? cVal;
        before = bVal ?? contextLines;
        after = aVal ?? contextLines;
      }
      const hasContext = mode === "content" && ((before ?? 0) > 0 || (after ?? 0) > 0);

      const argv: string[] = [];
      if (mode === "files_with_matches") {
        argv.push("--files-with-matches", "--null");
      } else if (mode === "count") {
        argv.push("--count", "--with-filename", "--null");
      } else {
        // Use structured `rg --json` in content mode so multiline matches,
        // context lines, and file boundaries are parsed into logical records
        // before pagination and match counting; also pass `--only-matching` natively.
        argv.push("--json");
        if (args["-o"] === true) argv.push("--only-matching");
        if (typeof before === "number" && Number.isFinite(before) && before > 0) {
          argv.push(`--before-context=${Math.trunc(before)}`);
        }
        if (typeof after === "number" && Number.isFinite(after) && after > 0) {
          argv.push(`--after-context=${Math.trunc(after)}`);
        }
      }
      if (args["-i"]) argv.push("--ignore-case");
      if (args.glob) argv.push(`--glob=${args.glob}`);
      if (args.type) argv.push(`--type=${args.type}`);
      if (args.multiline === true) argv.push("-U", "--multiline-dotall");
      argv.push("--", args.pattern, root);

      const pwsh = isPwshShell(shellService(ctx));
      const outcome = await executeShell(ctx, exec, {
        command: shellCommand(["rg", ...argv], pwsh),
        workdir,
        timeoutMs: 120_000,
        stdoutMaxBytes: 2_000_000,
      });
      if (outcome.aborted || outcome.timedOut) throw new Error("Grep search was cancelled");
      if (outcome.exitCode !== 0 && outcome.exitCode !== 1) {
        throw new Error(outcome.stderr.text.trim() || `Grep failed with exit code ${outcome.exitCode}`);
      }

      const offset = Math.max(0, Math.trunc(args.offset ?? 0));
      const limit = args.head_limit === 0 ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.trunc(args.head_limit ?? SEARCH_LIMIT));

      if (mode === "files_with_matches") {
        const all = completeNulRecords(outcome.stdout);
        const page = all.slice(offset, offset + limit);
        const paginationTruncated = outcome.stdout.truncated || offset > 0 || offset + page.length < all.length;

        // Enforce MAX_GREP_MODEL_BYTES strictly on whole filename boundaries.
        // Reserve truncation-suffix space upfront ONLY if truncation is already known;
        // otherwise accumulate against the full budget and pop trailing entries only if
        // the page actually overflows (never discarding a fitting full page, P2-06).
        const suffixBytes = Buffer.byteLength("\n… output truncated", "utf8");
        const keptFilenames: string[] = [];
        const keptCanonical: string[] = [];
        const keptByteLens: number[] = [];
        let totalBytes = 0;
        let byteCapped = false;
        const limitBudget = paginationTruncated ? MAX_GREP_MODEL_BYTES - suffixBytes : MAX_GREP_MODEL_BYTES;
        for (let i = 0; i < page.length; i += 1) {
          const line = page[i]!;
          const canonical = isAbsolute(line) ? line : resolve(workdir, line);
          const shown = displayPath(canonical, workdir);
          const itemBytes = Buffer.byteLength(shown, "utf8");
          const addBytes = (keptFilenames.length > 0 ? 1 : 0) + itemBytes;
          if (totalBytes + addBytes > limitBudget) {
            byteCapped = true;
            break;
          }
          keptFilenames.push(shown);
          keptCanonical.push(canonical);
          keptByteLens.push(itemBytes);
          totalBytes += addBytes;
        }
        if (byteCapped && !paginationTruncated) {
          while (keptFilenames.length > 0 && totalBytes + suffixBytes > MAX_GREP_MODEL_BYTES) {
            const removedBytes = keptByteLens.pop()!;
            keptFilenames.pop();
            keptCanonical.pop();
            totalBytes -= removedBytes + (keptFilenames.length > 0 ? 1 : 0);
          }
        }
        for (let i = 0; i < keptCanonical.length; i += 1) {
          noteTouch(touches, exec, keptCanonical[i]!, keptFilenames[i]!, "grep");
        }
        return {
          mode,
          durationMs: Math.round(performance.now() - started),
          numFiles: keptFilenames.length,
          filenames: keptFilenames,
          numMatches: all.length,
          truncated: paginationTruncated || byteCapped,
        };
      }

      if (mode === "count") {
        const all = parseNulCountRecords(outcome.stdout);
        const totalMatchCount = all.reduce(
          (sum, rec) => sum + (Number.parseInt(rec.count, 10) || 0),
          0,
        );
        const page = all.slice(offset, offset + limit);
        const paginationTruncated = outcome.stdout.truncated || offset > 0 || offset + page.length < all.length;
        const paths = new Set<string>();
        const renderedLines: string[] = [];
        for (const rec of page) {
          const canonical = isAbsolute(rec.path) ? rec.path : resolve(workdir, rec.path);
          const shown = displayPath(canonical, workdir);
          paths.add(canonical);
          noteTouch(touches, exec, canonical, shown, "grep");
          renderedLines.push(`${shown}:${rec.count}`);
        }
        const rawContent = renderedLines.join("\n");
        const capped = truncateBytes(rawContent, MAX_GREP_MODEL_BYTES, outcome.stdout.truncated);
        return {
          mode,
          durationMs: Math.round(performance.now() - started),
          numFiles: paths.size,
          filenames: [],
          content: capped.text,
          numMatches: totalMatchCount,
          truncated: paginationTruncated || capped.truncated,
        };
      }

      // Content mode: parse `rg --json` into logical result records (grouping
      // multiline matches and contiguous context hunks without splitting them),
      // count actual matches independently of context lines, paginate, then
      // render deduplicated hunks and exact 128 KiB serialized card metadata.
      const parsed = parseRgJsonContent(outcome.stdout, workdir, {
        showLineNumbers,
        onlyMatching: args["-o"] === true,
        groupContext: hasContext,
        beforeContext: before ?? 0,
        afterContext: after ?? 0,
      });
      const pageRecords = parsed.records.slice(offset, offset + limit);
      const paginationTruncated =
        outcome.stdout.truncated || offset > 0 || offset + pageRecords.length < parsed.records.length;

      const paths = new Set<string>();
      for (const record of pageRecords) {
        paths.add(record.canonical);
        noteTouch(touches, exec, record.canonical, record.shown, "grep");
      }

      const rendered = renderGrepContentPage(pageRecords, {
        hasContext,
        beforeContext: before ?? 0,
        afterContext: after ?? 0,
        stdoutTruncated: outcome.stdout.truncated,
      });
      return {
        mode,
        durationMs: Math.round(performance.now() - started),
        numFiles: paths.size,
        filenames: [],
        content: rendered.content,
        cardFiles: rendered.cardFiles,
        numMatches: parsed.totalMatches,
        truncated: paginationTruncated || rendered.truncated,
      };
    },
  });

  let disposeTools: Array<() => void> = [];
  const sync = (): void => {
    const enabled = searchMode(ctx) === "tools";
    if (enabled && disposeTools.length === 0) {
      const disposeGlob = ctx.tools.register(globDefinition);
      try {
        const disposeGrep = ctx.tools.register(grepDefinition);
        disposeTools = [disposeGlob, disposeGrep];
      } catch (error) {
        disposeGlob();
        throw error;
      }
    } else if (!enabled && disposeTools.length > 0) {
      const current = disposeTools;
      disposeTools = [];
      for (const dispose of current) dispose();
    }
  };

  ctx.effect(() => () => {
    const current = disposeTools;
    disposeTools = [];
    for (const dispose of current) dispose();
  }, "zcode: search tools");
  (ctx as { on(event: string, listener: () => void): void }).on("settings/document-updated", sync);
  sync();
}
