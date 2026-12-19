# Memory

[简体中文](memory.zh-Hans.md)

The preset maintains durable workspace memory across sessions and enables it by default. This page describes storage layout, loading, extraction, defaults, and limits.

## Storage

Memory lives under a workspace-relative root (`.zcode/memory` by default, configurable via `workspaceMemoryRoot`). Two files are managed there:

- `MEMORY.md` holds the index injected into context.
- `FACTS.md` holds durable facts written by extraction, one Markdown bullet per fact, linked from `MEMORY.md`.

Both extraction and injection anchor the memory root to the session sandbox policy's `workspaceRoot`. The configured path must be non-blank and relative to the workspace root, and symlink resolution blocks escapes outside that root. Changing the shell working directory mid-session keeps the same memory root.

## Loading

Before each request, the preset checks discovered instruction and memory files using lightweight `stat` `(path, size, version)` fingerprints so on-disk edits invalidate cached snapshots immediately. When `MEMORY.md` exists, it reads a bounded prefix via `ctx.fs.readByteRange`, strips any UTF-8 BOM, closed YAML frontmatter (`---`), and top-level HTML comments (leaving fenced code blocks intact), and caps injected text at 200 lines, 25,000 characters, and `memoryMaxBytes` UTF-8 bytes (default `32768`, inclusive of the warning footer). When `MEMORY.md` is absent, nothing is injected.

## Persistence

Extraction runs after eligible interactive turns complete. It reads unprocessed turns directly from the append-only session event log (`session.eventAt(seq)`) so earlier compaction never hides a turn whose extraction previously failed, initializes restored sessions right after the host `session/end-seed` marker, sends at most a 16 KiB excerpt of existing facts for deduplication while merging new facts into the complete on-disk `FACTS.md`, and keeps `MEMORY.md` pointing to `FACTS.md`. All writes and directory creation go through host `ctx.fs.writeText` under the session sandbox policy. The cursor advances per committed batch, across completed intervals with no eligible turns, and when a workspace or memory root change sets a new lower bound so history from an earlier workspace is never written into a different directory.

A turn skips extraction when `headless` is enabled, when the turn has fewer than 3 words of eligible user prose, when the turn already wrote or edited inside the memory root directly, or when the turn failed.

## Defaults

| Setting | Default | Effect |
| --- | --- | --- |
| `memoryEnabled` | On | Injects workspace memory into context. |
| `memoryExtractionEnabled` | On | Extracts durable facts from eligible interactive turns. |
| `memoryMaxBytes` | `32768` | Maximum UTF-8 byte budget for the injected index. |
| `workspaceMemoryRoot` | `.zcode/memory` | Workspace-relative directory for memory files. |

`memoryExtractionEnabled` is independent of `memoryEnabled`: turning extraction off still lets sessions read existing memory.

## Limitations

Upstream ZCode caps `MEMORY.md` at 200 lines and 25,000 characters, requires at least three words of eligible user prose, and skips turns that wrote memory directly. This preset enforces those same rules alongside `memoryMaxBytes` and DSH's sandboxed write path. [Upstream index limits](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/memory/index-content.ts) · [Extraction rules](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/memory/extraction.ts)

- Memory is scoped per workspace; facts stored in one workspace stay isolated from others.
- Content beyond `memoryMaxBytes`, 200 lines, or 25,000 characters is truncated with a warning footer.
- Extraction runs only on eligible interactive turns; turns without enough user prose, failed turns, and turns that edited memory directly are skipped.
- Memory files stay on local disk, and both extraction prompts and injected notes are sent to the configured model route. Use an approved model route for confidential repositories.
- Memory always resolves from the workspace root. Any pre-existing nested `.zcode/memory` directories inside subdirectories are left untouched; consolidate or remove them manually if needed.
