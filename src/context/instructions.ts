/** Renders workspace and user instruction announcements. */

import type { InstructionSource } from "./types.ts";

export const INSTRUCTION_BUDGET_BYTES = 100 * 1024;
export const DEFAULT_INSTRUCTION_CANDIDATES = ["AGENTS.md"] as const;

/**
 * Introduces the discovered files in their supplied order with scope and source path.
 * @param sources - Instruction files for the initial announcement.
 */
export function renderInstructionAnnouncement(sources: readonly InstructionSource[]): string {
  const preamble =
    "Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.";
  return [
    preamble,
    ...sources.map(
      (source) =>
        `Contents of ${source.path} (${source.scope === "user" ? "user's private global instructions for all projects" : "project instructions, checked into the codebase"}):\n\n${source.text.trim()}`,
    ),
  ].join("\n\n");
}
