/**
 * ZCode `Bash` tool: bash/PowerShell wrapper scripts, NUL-terminated CWD
 * tracking with spill provenance validation, and upstream output formatting.
 */
import type { Context } from "@deepseek-ai/cordis";
import { defineTool, type ToolDefinition, ToolArgsError } from "@deepseek-ai/dsh-tools";
import { randomUUID } from "node:crypto";
import {
  OUTPUT_MAX_BYTES,
  cwd,
  executeShell,
  isPwshShell,
  requireAgent,
  searchMode,
  shellQuote,
  shellService,
  strictPathDecoder,
  truncateBytes,
} from "./shared.ts";

const CWD_MARKER = "__ZCODE_CWD__";
const SPILL_TAIL_BYTES = 4096;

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
  const cwdText = afterMarker.slice(0, nulIdx);
  if (cwdText.length === 0) return undefined;
  let endOffset = afterStart + nulIdx + 1;
  if (!nulTerminated) {
    if (stdout[endOffset] === "\r" && stdout[endOffset + 1] === "\n") {
      endOffset += 2;
    } else if (stdout[endOffset] === "\n") {
      endOffset += 1;
    }
  }
  return { cwd: cwdText, startOffset, endOffset };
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

export function createBashTool(ctx: Context): ToolDefinition {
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
  return bashDefinition;
}
