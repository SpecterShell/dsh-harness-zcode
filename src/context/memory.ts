/** Locates workspace memory and bounds the index included in a model request. */

import { open } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { Lexer } from "marked";

import type { MemoryIndexRead } from "./types.ts";

export const MEMORY_INDEX_FILE = "MEMORY.md";
export const MEMORY_INDEX_BUDGET_BYTES = 64 * 1024;
export const MEMORY_INDEX_LINE_LIMIT = 200;
export const MEMORY_INDEX_CHARACTER_LIMIT = 25_000;
const OMITTED_LINE_PREVIEW_MAX_CHARS = 80;
const OMITTED_LINE_PREVIEW_ELLIPSIS = "…";

export interface MemoryResolverFs {
  resolve(path: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<unknown>;
  contains(parent: unknown, child: unknown): boolean;
}

export interface BoundedReadFs {
  readByteRange?(
    target: unknown,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  readText(target: unknown, signal?: AbortSignal): Promise<string>;
}

export interface ProjectMemoryLocation {
  readonly workspaceRoot: string;
  readonly memoryRoot: string;
  readonly workspaceTarget: unknown;
  readonly memoryRootTarget: unknown;
  readonly indexPath: string;
  readonly indexTarget: unknown;
  /**
   * Checks each resolved file against the workspace boundary, including files reached through links.
   * @param name - File to resolve under the memory directory.
   * @param fileSignal - Cancellation override for this lookup.
   */
  resolveFile(name: string, signal?: AbortSignal): Promise<{ path: string; target: unknown }>;
}

/**
 * Resolves the memory directory and index through the host filesystem so containment accounts for links.
 * @param fs - Filesystem that resolves and compares sandbox targets.
 * @param workspaceRoot - Sandbox workspace shared by sessions started in different subdirectories.
 * @param configuredRoot - Workspace-relative memory directory.
 * @param signal - Cancellation for path resolution.
 */
export async function resolveProjectMemory(
  fs: MemoryResolverFs,
  workspaceRoot: string,
  configuredRoot: string,
  signal?: AbortSignal,
): Promise<ProjectMemoryLocation> {
  if (!configuredRoot.trim() || isAbsolute(configuredRoot)) {
    throw new Error("Memory root must be a non-empty project-relative path");
  }
  const root = resolve(workspaceRoot);
  const memoryRoot = resolve(root, configuredRoot);
  const options = signal ? { signal } : undefined;
  const workspaceTarget = await fs.resolve(root, options);
  const memoryRootTarget = await fs.resolve(memoryRoot, options);
  if (!fs.contains(workspaceTarget, memoryRootTarget)) {
    throw new Error("Memory files must remain inside the project working directory (sandbox workspace root)");
  }
  const resolveFile = async (
    name: string,
    fileSignal: AbortSignal | undefined = signal,
  ): Promise<{ path: string; target: unknown }> => {
    const path = resolve(memoryRoot, name);
    const target = await fs.resolve(path, fileSignal ? { signal: fileSignal } : undefined);
    if (!fs.contains(workspaceTarget, target)) {
      throw new Error("Memory files must remain inside the project working directory (sandbox workspace root)");
    }
    return { path, target };
  };
  const index = await resolveFile(MEMORY_INDEX_FILE);
  return {
    workspaceRoot: root,
    memoryRoot,
    workspaceTarget,
    memoryRootTarget,
    indexPath: index.path,
    indexTarget: index.target,
    resolveFile,
  };
}

/**
 * Reads a bounded UTF-8 prefix from a host filesystem target using `readByteRange` when available,
 * falling back to `readText` only on minimal test doubles without `readByteRange`.
 */
export async function readBoundedHostText(
  fs: BoundedReadFs,
  target: unknown,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean; totalBytes?: number }> {
  const cap = Math.max(0, Math.floor(maxBytes));
  if (typeof fs.readByteRange === "function") {
    const raw = await fs.readByteRange(target, { offset: 0, length: cap + 1 }, signal);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (buf.length <= cap) {
      return { text: buf.toString("utf8"), truncated: false, totalBytes: buf.length };
    }
    const text = decodeUtf8Prefix(buf, cap);
    return { text, truncated: true };
  }
  const full = await fs.readText(target, signal);
  const bytes = Buffer.from(full, "utf8");
  if (bytes.length <= cap) {
    return { text: full, truncated: false, totalBytes: bytes.length };
  }
  const text = decodeUtf8Prefix(bytes, cap);
  return { text, truncated: true, totalBytes: bytes.length };
}

/**
 * Deterministic `MEMORY.md` formatting pipeline matching upstream ZCode `memory/index-content.ts`:
 * 1. Strip UTF-8 BOM and normalize `\r\n` -> `\n`.
 * 2. Line-based closed YAML frontmatter stripping (`/^---[ \t]*$/`).
 * 3. Fence-aware top-level HTML comment stripping.
 * 4. Enforce 200-line cap, 25,000-character cap, and `budgetBytes` UTF-8 byte cap
 *    as a hard cap on the final rendered output inclusive of the warning footer.
 */
export function formatProjectMemoryIndexContent(
  content: string,
  options: {
    readonly budgetBytes?: number;
    readonly maxLines?: number;
    readonly maxChars?: number;
    readonly inputTruncated?: boolean;
  } = {},
): MemoryIndexRead {
  const budgetBytes = Math.max(0, Math.floor(options.budgetBytes ?? MEMORY_INDEX_BUDGET_BYTES));
  const lineLimit = Math.max(1, Math.floor(options.maxLines ?? MEMORY_INDEX_LINE_LIMIT));
  const charLimit = Math.max(0, Math.floor(options.maxChars ?? MEMORY_INDEX_CHARACTER_LIMIT));
  const inputTruncated = options.inputTruncated === true;
  const normalized = content.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n");
  const withoutFrontmatter = stripLeadingFrontmatter(normalized, inputTruncated);
  const withoutComments = stripTopLevelHtmlComments(withoutFrontmatter);
  const trimmed = stripSurroundingBlankLines(withoutComments);
  if (!trimmed) return { text: "", truncated: inputTruncated };
  if (budgetBytes === 0 || charLimit === 0) return { text: "", truncated: true };

  const lines = trimmed.split("\n");
  const lineCount = lines.length;
  const characterCount = trimmed.length;
  const byteCount = Buffer.byteLength(trimmed, "utf8");

  const lineTruncated = lineCount > lineLimit;
  const characterTruncated = characterCount > charLimit;
  const byteTruncated = byteCount > budgetBytes;
  if (!lineTruncated && !characterTruncated && !byteTruncated && !inputTruncated) {
    return { text: trimmed, truncated: false };
  }

  const buildWarning = (body: string): string => {
    const sizeDescription = (() => {
      if (inputTruncated) {
        return `larger than the read cap (inspected ${lineCount} lines, ${formatBytes(byteCount)})`;
      }
      if (lineTruncated && !characterTruncated && !byteTruncated) {
        return `${lineCount} lines (limit: ${lineLimit})`;
      }
      if (!lineTruncated && characterTruncated && !byteTruncated) {
        if (byteCount === characterCount) {
          return `${formatBytes(characterCount)} (limit: ${formatBytes(charLimit)}) — index entries are too long`;
        }
        return `${characterCount} chars (${formatBytes(byteCount)} UTF-8 bytes; limit: ${charLimit} chars) — index entries are too long`;
      }
      if (!lineTruncated && byteTruncated && !characterTruncated) {
        return `${formatBytes(byteCount)} UTF-8 bytes (limit: ${formatBytes(budgetBytes)}) — index entries are too long`;
      }
      if (!lineTruncated && characterTruncated && byteTruncated) {
        if (byteCount === characterCount) {
          const bindingLimit = Math.min(charLimit, budgetBytes);
          return `${formatBytes(byteCount)} (limit: ${formatBytes(bindingLimit)}) — index entries are too long`;
        }
        return `${characterCount} chars / ${formatBytes(byteCount)} UTF-8 bytes (limits: ${charLimit} chars, ${formatBytes(budgetBytes)}) — index entries are too long`;
      }
      if (byteTruncated && byteCount > characterCount) {
        return `${lineCount} lines, ${characterCount} chars / ${formatBytes(byteCount)} UTF-8 bytes (limits: ${lineLimit} lines, ${charLimit} chars, ${formatBytes(budgetBytes)})`;
      }
      if (byteTruncated && !characterTruncated) {
        return `${lineCount} lines and ${formatBytes(byteCount)} UTF-8 bytes (limits: ${lineLimit} lines, ${formatBytes(budgetBytes)})`;
      }
      if (byteCount > characterCount) {
        return `${lineCount} lines and ${characterCount} chars (${formatBytes(byteCount)} UTF-8 bytes; limits: ${lineLimit} lines, ${charLimit} chars)`;
      }
      return `${lineCount} lines and ${formatBytes(characterCount)}`;
    })();

    const retainedLines =
      body.length > 0 && (body.length === trimmed.length || trimmed[body.length] === "\n")
        ? body.split("\n").length
        : 0;
    const omittedLine =
      body.length < trimmed.length
        ? trimmed.slice(body.length + (trimmed[body.length] === "\n" ? 1 : 0)).split("\n", 1)[0]!.trim()
        : "";
    const preview = previewOmittedLine(omittedLine);
    const omittedDescription =
      inputTruncated && body.length === trimmed.length
        ? `content beyond the read byte cap was cut off`
        : retainedLines === 0
          ? `everything after the first ${body.length} characters of line 1 was cut off`
          : `${lineCount - retainedLines} of ${lineCount} lines were cut off, starting at line ${retainedLines + 1}${preview ? ` ("${preview}")` : ""}`;

    return `> WARNING: MEMORY.md is ${sizeDescription}. Only part of it was loaded: ${omittedDescription}. Keep index entries to one line under ~200 chars; move detail into topic files.`;
  };

  // Reserve footer space across ALL three limits (lines, characters, and UTF-8 bytes)
  // so final rendered output including `\n\n${footer}` strictly obeys all three caps.
  const maxBodyLines = Math.max(0, lineLimit - 2);
  let body = lineCount > maxBodyLines ? lines.slice(0, maxBodyLines).join("\n") : trimmed;
  for (let pass = 0; pass < 4; pass += 1) {
    const footer = buildWarning(body);
    const footerSepAndText = `\n\n${footer}`;
    const footerChars = footerSepAndText.length;
    const footerBytes = Buffer.byteLength(footerSepAndText, "utf8");
    if (footerBytes > budgetBytes || footerChars > charLimit) {
      const combined = body ? `${body}${footerSepAndText}` : footer;
      const charBounded = dropTrailingHighSurrogate(combined.slice(0, charLimit));
      return { text: truncateUtf8String(charBounded, budgetBytes), truncated: true };
    }
    const maxBodyChars = charLimit - footerChars;
    const maxBodyBytes = budgetBytes - footerBytes;
    const bodyLines = body.length > 0 ? body.split("\n") : [];
    let nextBody = bodyLines.length > maxBodyLines ? bodyLines.slice(0, maxBodyLines).join("\n") : body;
    if (nextBody.length > maxBodyChars) {
      const finalNewline = nextBody.lastIndexOf("\n", maxBodyChars);
      nextBody = dropTrailingHighSurrogate(
        nextBody.slice(0, finalNewline > 0 ? finalNewline : maxBodyChars),
      );
    }
    if (Buffer.byteLength(nextBody, "utf8") > maxBodyBytes) {
      nextBody = sliceToByteBudget(nextBody, maxBodyBytes);
    }
    if (nextBody === body) {
      const rendered = body.length > 0 ? `${body}${footerSepAndText}` : footer;
      return { text: rendered, truncated: true };
    }
    body = nextBody;
  }

  const finalFooter = buildWarning(body);
  const finalCombined = body.length > 0 ? `${body}\n\n${finalFooter}` : finalFooter;
  const charCapped = dropTrailingHighSurrogate(finalCombined.slice(0, charLimit));
  return {
    text: Buffer.byteLength(charCapped, "utf8") <= budgetBytes
      ? charCapped
      : truncateUtf8String(charCapped, budgetBytes),
    truncated: true,
  };
}

/**
 * Reads a bounded prefix of MEMORY.md from a local directory path without allocating
 * the whole file. A missing index produces an empty result.
 * @param input - Memory directory and optional byte budget.
 */
export async function readMemoryIndex(input: {
  readonly root: string;
  readonly budgetBytes?: number;
}): Promise<MemoryIndexRead> {
  const budget = input.budgetBytes ?? MEMORY_INDEX_BUDGET_BYTES;
  const inputByteCap = Math.max(budget * 2, 64 * 1024);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(join(input.root, MEMORY_INDEX_FILE), "r");
    const buf = Buffer.allocUnsafe(inputByteCap + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const inputTruncated = offset > inputByteCap;
    const rawText = inputTruncated
      ? decodeUtf8Prefix(buf.subarray(0, offset), inputByteCap)
      : buf.subarray(0, offset).toString("utf8");
    return formatProjectMemoryIndexContent(rawText, {
      budgetBytes: budget,
      inputTruncated,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { text: "", truncated: false };
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * Limits extraction to interactive turns.
 * @param input - Execution mode and origin of the extraction request.
 */
export function shouldExtractMemory(input: {
  readonly mode: "interactive" | "headless";
  readonly source: "turn" | "prompt" | "target";
}): boolean {
  return input.mode === "interactive" && input.source === "turn";
}

/**
 * Neutralizes reserved harness framing delimiters (`<system-reminder>`, `</system-reminder>`,
 * `<!-- zcode:...`) and escapes embedded line breaks in displayed filesystem paths so
 * repository-controlled directory names cannot forge prompt headings or reminder tags.
 */
export function sanitizeDisplayedPath(value: string): string {
  return value
    .replace(/\r/gu, "\\r")
    .replace(/\n/gu, "\\n")
    .replace(/<(\/?system-reminder\b)/giu, "&lt;$1")
    .replace(/<!--(\s*zcode:)/giu, "&lt;!--$1");
}

/**
 * Formats a nonblank index as a system reminder, preserving meaningful Markdown indentation.
 * @param root - Memory directory displayed to the model.
 * @param index - Bounded index contents and truncation status.
 */
export function renderMemoryIndex(root: string, index: MemoryIndexRead): string {
  const body = stripSurroundingBlankLines(index.text);
  if (!body) return "";
  const safeRoot = sanitizeDisplayedPath(root);
  return [
    `<system-reminder>`,
    `Project memory index for ${safeRoot}:`,
    "",
    body,
    `</system-reminder>`,
  ].join("\n");
}

/**
 * Formats and renders a project memory index so the ENTIRE rendered
 * `<system-reminder>...</system-reminder>` section strictly obeys `budgetBytes`,
 * `MEMORY_INDEX_LINE_LIMIT` (200 lines), and `MEMORY_INDEX_CHARACTER_LIMIT` (25,000 chars).
 */
export function renderBoundedMemoryIndex(
  root: string,
  rawContent: string,
  options: { readonly budgetBytes?: number; readonly inputTruncated?: boolean } = {},
): string {
  const totalBudgetBytes = Math.max(0, Math.floor(options.budgetBytes ?? MEMORY_INDEX_BUDGET_BYTES));
  const safeRoot = sanitizeDisplayedPath(root);
  const framingShell = [
    `<system-reminder>`,
    `Project memory index for ${safeRoot}:`,
    "",
    "",
    `</system-reminder>`,
  ].join("\n");
  // Derive framing line count dynamically from `framingShell` so sanitized display paths
  // always strictly obey MEMORY_INDEX_LINE_LIMIT (200).
  const framingLines = framingShell.split("\n").length - 1;
  const framingChars = framingShell.length;
  const framingBytes = Buffer.byteLength(framingShell, "utf8");
  const bodyBudgetBytes = totalBudgetBytes - framingBytes;
  const bodyMaxChars = MEMORY_INDEX_CHARACTER_LIMIT - framingChars;
  const bodyMaxLines = MEMORY_INDEX_LINE_LIMIT - framingLines;
  if (bodyBudgetBytes <= 0 || bodyMaxChars <= 0 || bodyMaxLines <= 0) {
    return "";
  }
  const formatted = formatProjectMemoryIndexContent(rawContent, {
    budgetBytes: bodyBudgetBytes,
    maxChars: bodyMaxChars,
    maxLines: bodyMaxLines,
    inputTruncated: options.inputTruncated === true,
  });
  return renderMemoryIndex(safeRoot, formatted);
}

/**
 * Removes leading and trailing blank lines without stripping meaningful leading
 * indentation on the first Markdown line.
 */
function stripSurroundingBlankLines(value: string): string {
  const lines = value.split("\n");
  let start = 0;
  while (start < lines.length && lines[start]!.trim().length === 0) start += 1;
  let end = lines.length - 1;
  while (end >= start && lines[end]!.trim().length === 0) end -= 1;
  return start > end ? "" : lines.slice(start, end + 1).join("\n");
}

/**
 * Strips leading closed YAML frontmatter line-by-line.
 * Only triggers when line 0 matches `/^---[ \t]*$/` and a subsequent complete line
 * matches `/^---[ \t]*$/`. When `inputTruncated` is true, an unterminated final line
 * is NOT accepted as a closing delimiter because trailing junk may have been cut off.
 */
function stripLeadingFrontmatter(content: string, inputTruncated = false): string {
  const lines = content.split("\n");
  if (lines.length < 2 || !/^---[ \t]*$/u.test(lines[0]!)) return content;
  const maxClosingIndex = inputTruncated && !content.endsWith("\n") ? lines.length - 1 : lines.length;
  for (let i = 1; i < maxClosingIndex; i += 1) {
    if (/^---[ \t]*$/u.test(lines[i]!)) {
      return lines.slice(i + 1).join("\n");
    }
  }
  return content;
}

function stripClosedHtmlComments(raw: string): string {
  let out = "";
  let cursor = 0;
  while (cursor < raw.length) {
    const start = raw.indexOf("<!--", cursor);
    if (start < 0) {
      out += raw.slice(cursor);
      break;
    }
    const end = raw.indexOf("-->", start + 4);
    if (end < 0) {
      out += raw.slice(cursor);
      break;
    }
    out += raw.slice(cursor, start);
    cursor = end + 3;
  }
  return out;
}

/**
 * Strips top-level Markdown HTML comments using upstream ZCode's exact `marked`
 * `Lexer({ gfm: false })` tokenization so comments inside lists, blockquotes,
 * paragraphs, and code blocks remain provider-visible.
 */
function stripTopLevelHtmlComments(content: string): string {
  if (!content.includes("<!--")) return content;
  let result = "";
  for (const token of new Lexer({ gfm: false }).lex(content)) {
    if (token.type === "html") {
      const trimmedToken = token.raw.trimStart();
      if (trimmedToken.startsWith("<!--") && trimmedToken.includes("-->")) {
        const withoutComments = stripClosedHtmlComments(token.raw);
        if (withoutComments.trim().length > 0) result += withoutComments;
        continue;
      }
    }
    result += token.raw;
  }
  return result;
}

function sliceToByteBudget(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const raw = truncateUtf8String(text, maxBytes);
  const lastNl = raw.lastIndexOf("\n");
  if (lastNl > 0) return raw.slice(0, lastNl);
  return raw;
}

function truncateUtf8String(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  return decodeUtf8Prefix(bytes, maxBytes);
}

/**
 * Trims an incomplete trailing UTF-8 sequence at the byte limit.
 * @param bytes - Raw index contents.
 * @param maxBytes - Maximum prefix length in bytes.
 */
function decodeUtf8Prefix(bytes: Buffer, maxBytes: number): string {
  if (bytes.length <= maxBytes) return bytes.toString("utf8");
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

function dropTrailingHighSurrogate(value: string): string {
  if (value.length === 0) return value;
  const code = value.charCodeAt(value.length - 1);
  return code >= 0xd800 && code <= 0xdbff ? value.slice(0, -1) : value;
}

function previewOmittedLine(line: string): string {
  if (line.length <= OMITTED_LINE_PREVIEW_MAX_CHARS) return line;
  const prefix = dropTrailingHighSurrogate(line.slice(0, OMITTED_LINE_PREVIEW_MAX_CHARS - 1));
  const wordBoundary = prefix.search(/\s\S*$/u);
  const words = wordBoundary < 0 ? "" : prefix.slice(0, wordBoundary).trimEnd();
  return `${words.length > OMITTED_LINE_PREVIEW_MAX_CHARS / 2 ? words : prefix.trimEnd()}${OMITTED_LINE_PREVIEW_ELLIPSIS}`;
}

function formatBytes(value: number): string {
  const kilobytes = value / 1024;
  if (kilobytes < 1) return `${value} bytes`;
  if (kilobytes < 1024) return `${kilobytes.toFixed(1).replace(/\.0$/u, "")}KB`;
  const megabytes = kilobytes / 1024;
  if (megabytes < 1024) return `${megabytes.toFixed(1).replace(/\.0$/u, "")}MB`;
  return `${(megabytes / 1024).toFixed(1).replace(/\.0$/u, "")}GB`;
}
