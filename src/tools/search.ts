/**
 * ZCode `Glob` and `Grep` search tools (backed by ripgrep) with structured
 * `rg --json` record parsing, pagination, and bounded card serialization.
 */
import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { globPresentationMeta, grepPresentationMeta } from "./presentation.ts";
import type { ZCodeFileTouches } from "./touches.ts";
import {
  type ShellOutput,
  cwd,
  displayPath,
  executeShell,
  isPwshShell,
  noteTouch,
  searchMode,
  shellCommand,
  shellService,
  sliceUtf8Bytes,
  splitTextLines,
  strictPathDecoder,
  truncateBytes,
} from "./shared.ts";

export const MAX_GREP_MODEL_BYTES = 20_000;
const SEARCH_LIMIT = 250;
const MAX_GREP_RECORD_RENDER_BYTES = MAX_GREP_MODEL_BYTES + 4096;
const MAX_GREP_CARD_BYTES = 128 * 1024;

/** Verbatim upstream ZCode `handlers/grep.ts` description. */
export const GREP_TOOL_DESCRIPTION = `Content search built on ripgrep. Prefer this over \`grep\`/\`rg\` via Bash — results integrate with the permission UI and file links.

- Full regex syntax (e.g. "log.*Error", "function\\s+\\w+"). Ripgrep, not grep — escape literal braces (\`interface\\{\\}\`).
- Filter with \`glob\` (e.g. "**/*.tsx") or \`type\` (e.g. "js", "py", "rust").
- \`output_mode\`: "content" (matching lines), "files_with_matches" (paths only, default), or "count".
- \`multiline: true\` for patterns that span lines.`;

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
 * consume the serialized card budget of later paginated pages.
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
        // invalid UTF-8 sequences never shift submatch byte offsets.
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
            const targetRec = targetRecordFor(canonical, shown, subStartLine, subEndLine);
            targetRec.hasMatch = true;
            for (let idx = 0; idx < effectiveLines.length; idx += 1) {
              const lineNo = subStartLine + idx;
              const lineVal = effectiveLines[idx]!;
              appendBoundedRendered(targetRec, formatLine(shown, lineNo, ":", lineVal));
              pushRawCardMatch(targetRec, lineNo, lineVal);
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
      const targetRec = targetRecordFor(canonical, shown, earliestLine, endLineNumber);
      targetRec.hasMatch = true;
      confirmedAfterLimit = Math.max(confirmedAfterLimit, endLineNumber + afterWindow);
      for (const ctxLine of keptPending) {
        appendBoundedRendered(targetRec, ctxLine.rendered);
      }
      const effectiveLines = physicalLines.length > 0 ? physicalLines : [""];
      for (let idx = 0; idx < effectiveLines.length; idx += 1) {
        const lineNo = startLineNumber + idx;
        const lineVal = effectiveLines[idx]!;
        appendBoundedRendered(targetRec, formatLine(shown, lineNo, ":", lineVal));
        pushRawCardMatch(targetRec, lineNo, lineVal);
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

export function registerSearchTools(ctx: Context, touches: ZCodeFileTouches): void {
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
      const validateContextArg = (argName: string, val: number | undefined): number | undefined => {
        if (val === undefined) return undefined;
        if (!Number.isSafeInteger(val) || val < 0) {
          throw new Error(`Grep parameter "${argName}" must be a non-negative safe integer`);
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
        // the page actually overflows (never discarding a fitting full page).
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
