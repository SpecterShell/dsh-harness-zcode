/**
 * Shared types, filesystem/sandbox helpers, and shell quoting primitives for
 * ZCode tools.
 */
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-working-directory";
import { ToolArgsError, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import { FsError, type FsTarget, type FsVersion, type FsWriteIntent } from "@deepseek-ai/dsh-fs";
import { isAbsolute, relative, sep } from "node:path";
import { ZCodeFileTouches } from "./touches.ts";
import type { ZCodeObservationPolicy } from "../observation.ts";

export const zcodeFileTouches = new ZCodeFileTouches();
const zcodeReadDefinitions = new WeakSet<object>();

export function markZCodeReadDefinition(value: object): void {
  zcodeReadDefinitions.add(value);
}

export function isZCodeReadDefinition(value: unknown): boolean {
  return typeof value === "object" && value !== null && zcodeReadDefinitions.has(value);
}

export const READ_MAX_BYTES = 256 * 1024;
export const OUTPUT_MAX_BYTES = 30_000;

export const strictPathDecoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

export type SearchMode = "bash" | "tools";

export interface ZCodeSettings {
  tools(): { searchMode: SearchMode };
}

export interface SandboxExecutionPolicy {
  mode: "read-only" | "workspace-write" | "danger-full-access";
  workspaceRoot: string;
  additionalWritableRoots?: readonly string[];
  sessionId?: any;
}

export interface SandboxPolicyService {
  resolve(request: { session: any }): SandboxExecutionPolicy;
}

export interface AttachmentRef {
  attachmentId: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  bytes: number;
  width: number;
  height: number;
  name?: string;
  originalDimensions?: { width: number; height: number };
}

export interface AttachmentStore {
  readonly imageLimits: {
    readonly maxImageBytes: number;
    readonly maxMessageImageBytes: number;
    readonly maxImageDimension?: number;
    readonly maxImagePixels?: number;
    readonly mediaTypes: readonly string[];
  };
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<AttachmentRef>;
}

export interface ShellOutput {
  text: string;
  truncated: boolean;
  spillPath?: string;
}

export interface ShellRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: ShellOutput;
  stderr: ShellOutput;
  sandbox?: { denied: boolean };
}

export interface ShellService {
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

export function settings(ctx: Context): ZCodeSettings | undefined {
  return ctx.get("zcodeSettings" as never) as ZCodeSettings | undefined;
}

export function observationPolicy(ctx: Context): ZCodeObservationPolicy | undefined {
  return ctx.get("zcodeObservationPolicy" as never) as ZCodeObservationPolicy | undefined;
}

export function observe(
  ctx: Context,
  target: FsTarget,
  observation: { kind: "absent" } | { kind: "present"; version: any },
  actor: object,
): void {
  ctx.emit("fs/observed", target, observation, actor);
  observationPolicy(ctx)?.observe(target, observation, actor);
}

export async function zcodeWriteIntent(ctx: Context, target: FsTarget, actor: object): Promise<FsWriteIntent> {
  const fallback = () => ({ kind: "createIfAbsent" } as const);
  return await observationPolicy(ctx)?.writeIntent(target, actor, fallback) ?? fallback();
}

export async function zcodeEditIntent(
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

export function searchMode(ctx: Context): SearchMode {
  return settings(ctx)?.tools().searchMode ?? "bash";
}

export function requireAgent(exec: { agent?: unknown }): any {
  if (exec.agent === undefined) throw new ToolContextUnavailableError("ZCode tools require an Agent");
  return exec.agent;
}

export function sandboxPolicy(ctx: Context, exec: { agent?: unknown }): SandboxExecutionPolicy {
  const agent = requireAgent(exec);
  const service = ctx.get("sandboxPolicy" as never) as SandboxPolicyService | undefined;
  if (service === undefined) throw new ToolContextUnavailableError("ZCode tools require sandbox policy enforcement");
  return service.resolve({ session: agent.session });
}

export function shellService(ctx: Context): ShellService {
  const service = ctx.get("shell" as never) as ShellService | undefined;
  if (service === undefined) throw new ToolContextUnavailableError("ZCode command tools require the sandboxed shell service");
  return service;
}

export async function cwd(ctx: Context, exec: { agent?: unknown; signal: AbortSignal }): Promise<string> {
  const agent = requireAgent(exec);
  return ctx.workingDirectory.ensure(agent, exec.signal);
}

export async function target(
  ctx: Context,
  exec: { agent?: unknown; signal: AbortSignal },
  requestedPath: string,
): Promise<{ target: FsTarget; canonicalPath: string; requestedCwd: string }> {
  if (requestedPath.trim().length === 0) throw new ToolArgsError(["path must be non-empty"]);
  const requestedCwd = await cwd(ctx, exec);
  const resolved = await ctx.fs.resolve(requestedPath, { cwd: requestedCwd, signal: exec.signal });
  return { target: resolved, canonicalPath: ctx.fs.processPath(resolved), requestedCwd };
}

export function truncateBytes(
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

export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) end -= 1;
  return raw.subarray(0, end).toString("utf8");
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Quotes a single PowerShell literal argument, doubling ASCII single quotes and
 * Unicode curly single quotes (U+2018–U+201B) which PowerShell parses as string
 * delimiters.
 */
export function pwshQuote(value: string): string {
  return `'${value.replace(/['\u2018-\u201B]/gu, "$&$&")}'`;
}

export function isPwshShell(shell: ShellService): boolean {
  return shell.program?.dialect === "pwsh";
}

export function shellCommand(argv: readonly string[], pwsh = false): string {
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

export async function executeShell(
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

export function displayPath(path: string, workdir: string): string {
  const rel = relative(workdir, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : path;
}

export function noteTouch(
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
