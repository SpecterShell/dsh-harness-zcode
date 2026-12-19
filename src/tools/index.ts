/**
 * ZCode-compatible file, shell, and search tools.
 *
 * Enforces the Agent's sandbox policy, integrates file observations with DSH's
 * write/edit authorization, records file touches with upstream precedence, and
 * mirrors upstream ZCode v4.2.0 tool semantics within DSH host boundaries.
 */
import type { Context } from "@deepseek-ai/cordis";
import { createBashTool } from "./bash.ts";
import { createReadTool } from "./read.ts";
import { registerSearchTools } from "./search.ts";
import { zcodeFileTouches } from "./shared.ts";
import { createEditTool, createWriteTool } from "./write-edit.ts";

export * from "./presentation.ts";
export * from "./touches.ts";
export {
  isZCodeReadDefinition,
  readZCodeFileSnapshot,
  splitTextLines,
  zcodeFileTouches,
} from "./shared.ts";
export {
  READ_LIMIT,
  READ_MAX_BYTES,
  READ_MAX_OUTPUT_BYTES,
  READ_MAX_SCAN_BYTES,
  READ_PROVIDER_DESCRIPTION,
} from "./read.ts";
export {
  EDIT_PROVIDER_DESCRIPTION,
  WRITE_PROVIDER_DESCRIPTION,
} from "./write-edit.ts";
export {
  type SpillMarkerProvenance,
  createBashProviderDescription,
  formatBashRenderText,
  formatBashTimeoutDuration,
  stripTrailingCwdMarker,
} from "./bash.ts";
export {
  GREP_TOOL_DESCRIPTION,
  MAX_GREP_MODEL_BYTES,
  countNewlinesMonotonic,
  parseRgJsonContent,
  renderGrepContentPage,
} from "./search.ts";

export const name = "zcode-tools";
export const inject = ["tools", "fs", "workingDirectory", "shell", "sandboxPolicy"];

export function apply(ctx: Context): void {
  const touches = zcodeFileTouches;
  ctx.tools.register(createReadTool(ctx, touches));
  ctx.tools.register(createWriteTool(ctx, touches));
  ctx.tools.register(createEditTool(ctx, touches));
  ctx.tools.register(createBashTool(ctx));
  registerSearchTools(ctx, touches);
}
