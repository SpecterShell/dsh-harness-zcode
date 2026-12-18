/**
 * ZCode `Read` tool: bounded text reads, chunked large-file slices, and
 * vision-gated image attachments.
 */
import type { Context } from "@deepseek-ai/cordis";
import { defineTool, type ToolDefinition, ToolArgsError } from "@deepseek-ai/dsh-tools";
import type { FsTarget } from "@deepseek-ai/dsh-fs";
import { basename, extname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { readPresentationMeta } from "./presentation.ts";
import type { ZCodeFileTouches } from "./touches.ts";
import {
  type AttachmentRef,
  type AttachmentStore,
  READ_MAX_BYTES,
  cwd,
  markZCodeReadDefinition,
  noteTouch,
  observe,
  sliceUtf8Bytes,
  splitTextLines,
} from "./shared.ts";

export { READ_MAX_BYTES };
export const READ_LIMIT = 2_000;
export const READ_MAX_SCAN_BYTES = 4 * 1024 * 1024;
export const READ_MAX_OUTPUT_BYTES = 256 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const LINE_TRUNCATED_SUFFIX = "… [line truncated]";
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

const IMAGE_EXTENSIONS: Readonly<Record<string, string | undefined>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const JPEG_SIGNATURE = [255, 216, 255];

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
    // provisional trailing `\r` might be the first half of a CRLF split across chunks.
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
    // Treat zero consumed bytes from the first requested line as an unreached offset.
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

export function createReadTool(ctx: Context, touches: ZCodeFileTouches): ToolDefinition {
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
  markZCodeReadDefinition(readDefinition);
  return readDefinition;
}
