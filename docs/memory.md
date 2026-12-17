# Memory

[简体中文](memory.zh-Hans.md)

The preset keeps durable project memory across sessions. It is on by default. This page covers how memory is stored, loaded and persisted, the defaults, and the limits.

## Storage

Memory lives under a workspace-relative root, `.zcode/memory` by default, configurable through `workspaceMemoryRoot`. Two files matter:

- `MEMORY.md` is the index. It is what gets injected into context.
- `FACTS.md` holds the durable facts the extraction writes, one Markdown bullet per fact. The index carries a pointer to it.

Extraction and injection resolve the same memory root from the sandbox policy's workspace root for the session, not from the current working directory. The root must be a non-blank, workspace-relative path, and the resolver enforces that the memory files stay inside the workspace root, including through symlink escapes. A session that changes its working directory keeps one memory root.

## Loading

On each request the preset checks discovered instruction and memory files via lightweight `stat` `(path, size, version)` fingerprints so edits on disk invalidate cached snapshots immediately. When `MEMORY.md` exists, the preset reads a bounded prefix via `ctx.fs.readByteRange`, strips any UTF-8 BOM, closed YAML frontmatter (`---`), and top-level HTML comments (leaving comments inside fenced code blocks intact), and caps the injected output at 200 lines, 25,000 characters, and `memoryMaxBytes` UTF-8 bytes (32768 by default) inclusive of the warning footer. If the index file does not exist, nothing is injected.

## Persistence

Extraction runs after an eligible interactive turn ends. It reads unprocessed turns directly from the append-only session event log (`session.eventAt(seq)`) so intermediate compaction does not hide an earlier turn whose extraction failed, initializes restored sessions right after the host `session/end-seed` marker, sends a bounded 16 KiB excerpt of existing facts for deduplication while merging new facts into the complete on-disk `FACTS.md`, and makes sure `MEMORY.md` points at the facts file. All writes and parent directory creation go exclusively through host `ctx.fs.writeText` under the session's sandbox policy. The transactional cursor advances per committed extraction batch, when a completed interval has no eligible turns or only safely excluded disabled/failed turns, or when a destination change establishes a new lower boundary so historical prose from a prior workspace or memory directory is never redirected into a different destination.

Extraction is skipped per turn when `headless` is on, when the turn has fewer than 3 words of eligible user prose, when the turn already succeeded in writing or editing inside the memory root, or when the turn failed. It does not run on every turn.

## Defaults

| Setting | Default | Effect |
| --- | --- | --- |
| `memoryEnabled` | On | Enables memory context. |
| `memoryExtractionEnabled` | On | Extracts durable memory from interactive sessions. |
| `memoryMaxBytes` | 32768 | Maximum UTF-8 byte budget for the injected index. |
| `workspaceMemoryRoot` | `.zcode/memory` | Workspace-relative root for memory files. |

`memoryExtractionEnabled` controls extraction independently of `memoryEnabled`. Sessions can still read existing memory with extraction turned off.

## Limitations

Upstream ZCode caps `MEMORY.md` at 200 lines and 25,000 characters, requires at least three words of eligible user prose, and skips turns that already wrote memory directly. This preset applies the same line, character, and turn rules alongside the `memoryMaxBytes` UTF-8 cap and host sandbox write pipeline. [Upstream index limits](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/memory/index-content.ts) · [Extraction rules](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/memory/extraction.ts)

- Memory is per workspace. Facts recorded in one workspace are not visible in another.
- The injected index is bounded. When it exceeds `memoryMaxBytes`, the excess is not injected.
- Extraction is not run on every turn. Turns without eligible user prose, failed turns, and turns that wrote memory directly are skipped.
- Local storage does not mean local inference. Extraction and the injected notes reach the configured model. Confidential project material requires an explicit approved model route.
- Sessions started in a subdirectory used to derive the memory root from the working directory, which could leave nested `.zcode/memory` directories under the workspace. The preset no longer creates these and does not discover, copy, move, merge or delete any that already exist. Migrating or consolidating them is a manual, operator-reviewed action.
