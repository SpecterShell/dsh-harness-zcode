# Changelog

## 0.3.0 (2026-12-27)

- Added support for DeepSeek Harness `0.3.x` and `0.4.x` (`engines.dsh: >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.3 <0.5.0-0`, `@deepseek-ai/cordis` `^4.1.0 || >=4.2.2-alpha.1 <5.0.0-0`), with host contract tests and packed consumer verification on Linux and Windows CI against DSH `0.3.0-rc.5`, `0.4.0-alpha.3`, and `0.4.0-rc.1`.
- **Breaking change:** All four presets now load the subagent control, spawn, and fork tools directly (`@deepseek-ai/dsh-tool-subagent-control`, `@deepseek-ai/dsh-tool-subagent`, `@deepseek-ai/dsh-tool-subagent-fork`). The `workflow` tool and `delegation` configuration group have been removed, including on DSH `0.3.x`. Update any custom patches that target `delegation`.
- Decoupled the browser bundle (`lib/client.js`) from `@deepseek-ai/dsh-client-ui-primitives` with self-owned, prefix-scoped settings controls and tool views (`DisclosureRow`, `TerminalBlock`, `DiffBlock`, `ReadBlock`, `SearchBlock`, `Switch`, `SegmentedControl`, inline outline icons) using DSH theme tokens (`--dsw-alias-*`), so `lib/client.js` requires only `react`.
- Aligned `Bash` (including PowerShell quoting for Unicode single quotes and exit-code parity on Windows), `Read`, `Write`, `Edit`, `Glob`, `Grep`, context assembly, compaction, and workspace memory with upstream ZCode and DSH 0.3.x / 0.4.x host contracts (`ctx.tools.names().restrictable`, `ctx.fs.readByteRange()`, `ctx.fs.stat().version`, `ctx.sandboxPolicy`), and added contract and doc-sync guards.
- Fixed `extraction.ts` / `context` so workspace memory preserves the host sandbox boundary, fixed snapshot clearing and null-model guards, and split `src/tools/index.ts` into focused modules (`shared.ts`, `read.ts`, `write-edit.ts`, `bash.ts`, `search.ts`).

## 0.2.0 (2026-11-19)

- `Bash` shows terminal output and an exit badge for failed commands. `Read` shows numbered lines. `Write` and `Edit` show the changes applied to disk. `Glob` and `Grep` show matching paths and search results.
- All four ZCode presets now allow an edit or overwrite after a complete read of the current file. An overwrite of an existing file still requires a current observation.
- New sessions save prompt snapshots in a format DSH can replay when the web client reloads. Sessions saved by 0.1.0 with the older snapshot event may still fail to open.

## 0.1.0 (2026-11-19)

First release of the ZCode presets for DeepSeek Harness.

- Four presets: ZCode mode, ZCode strict mode, ZCode PTC and ZCode Creator.
- Read, Write, Edit and Bash tools, with optional standalone Glob and Grep.
- Context assembly from stable and dynamic sections, with instruction file injection and re-read on session start and compaction.
- Compaction with a bounded restore of recently used files, and optional microcompaction off by default.
- Workspace memory under `.zcode/memory` with an injected `MEMORY.md` index, on by default and gated in headless mode.
