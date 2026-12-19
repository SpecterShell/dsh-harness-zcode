/**
 * ZCode `Write` and `Edit` tools integrated with DSH observation authorization
 * and sandbox policy enforcement.
 */
import type { Context } from "@deepseek-ai/cordis";
import { defineTool, type ToolDefinition, ToolArgsError } from "@deepseek-ai/dsh-tools";
import {
  computeHunkDiffs,
  editPresentationMeta,
  writePresentationMeta,
} from "./presentation.ts";
import type { ZCodeFileTouches } from "./touches.ts";
import {
  noteTouch,
  observe,
  sandboxPolicy,
  target,
  zcodeEditIntent,
  zcodeWriteIntent,
} from "./shared.ts";

const EDIT_FRESHNESS_SUFFIX = " (file state is current in your context — no need to Read it back)";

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

export function createWriteTool(ctx: Context, touches: ZCodeFileTouches): ToolDefinition {
  return defineTool({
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
  });
}

export function createEditTool(ctx: Context, touches: ZCodeFileTouches): ToolDefinition {
  return defineTool({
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
  });
}
