# Tools

[简体中文](tools.zh-Hans.md)

The preset mounts `Read`, `Write`, `Edit`, and `Bash`, plus `Glob` and `Grep` when `searchMode` is `tools`. Under the default `searchMode: "bash"`, `Glob` and `Grep` stay hidden and search runs through `Bash`, matching ZCode's embedded search branch.

Output blocks below show verbatim executor output. Examples use `/tmp/workspace` as the workspace path.

## Read

Reads a file from the local filesystem.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `file_path` | string | yes | Absolute path to the file. |
| `offset` | number | no | 1-based line number to start reading from. |
| `limit` | number | no | Number of lines to read. |

Reads up to 2,000 lines by default with `cat -n` style 1-based line numbers. Files larger than 256 KiB can be read in slices when `limit` is provided, bounded by a 4 MiB scan cap and a 256 KiB rendered output cap. When host attachments and model vision are available, `Read` also loads bounded PNG, JPEG, WebP, and GIF images.

### Examples

#### Offset and limit

With `offset: 2` and `limit: 1`, `Read` returns line 2 (`beta`). Omitting `offset` or passing `0` or `1` starts at line 1; negative or fractional values are rejected.

> **Migration note:** `Read` uses 1-based line numbers. Callers that previously passed a positive 0-based offset must add `1` to keep reading from the same line.

File contents (`demo/hello.txt`)

```text
alpha
beta
gamma
```

Input

```json
{
  "file_path": "/tmp/workspace/demo/hello.txt",
  "offset": 2,
  "limit": 1
}
```

Output

```text
2	beta
```

#### Missing file

Reading a missing path returns `File not found` with the requested path.

Input

```json
{
  "file_path": "/tmp/workspace/demo/absent.txt"
}
```

Output

```text
Error: File not found: /tmp/workspace/demo/absent.txt
```

### Special cases

- Empty files return `<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>`, offsets past EOF return a `<system-reminder>` warning, and trailing newlines add no extra numbered blank line.
- UTF-8 BOMs are stripped by DSH's `readText` before lines reach the model.
- Partial, truncated, and large-file slice reads never mark a file as completely observed for guarded `Edit` or `Write`.

### Permissions and sandbox

| | DSH native | Upstream ZCode | This preset |
| --- | --- | --- | --- |
| Sandbox enforcement | Session access mode with approval prompt for escalation | Permission service with allow/ask/deny rules and plan-mode policy | Consumes session sandbox policy without exposing separate escalation flags |
| Missing enforcement provider | n/a | n/a | Leaves the tool row unregistered to avoid fail-open execution |

### File read tracking

| | DSH native | Upstream ZCode | This preset |
| --- | --- | --- | --- |
| Per-file touch state for compaction restore | None | One record per file; `Read`/`Write`/`Edit` overwrite it, while `Bash`/recall populate only missing entries | One record per canonical path via `ZCodeFileTouches`. `Read`, `Write`, and `Edit` overwrite it; `Glob` and `Grep` never downgrade an existing record. Only `Read`, `Write`, and `Edit` qualify for restore |

### File encoding

Byte-level comparisons below use the pinned upstream and host versions noted under [Evidence limits](#evidence-limits).

| Case | Upstream ZCode | DSH | This preset | Verdict |
| --- | --- | --- | --- | --- |
| Read a UTF-8 BOM file | `readTextFile` keeps BOM as a leading character (`efbbbf616c706861`) | `readText` strips it (`616c706861`) | Renders numbered lines without BOM (`1\talpha`) | Inherits DSH `readText` BOM stripping |
| Read a UTF-16LE file | Decodes text and records encoding | Rejects as binary | Rejects as binary | Cannot observe UTF-16LE files for guarded `Edit`/`Write` |

## Write

Creates a new file or overwrites an existing file after a complete `Read`.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `file_path` | string | yes | Absolute path to write. |
| `content` | string | yes | Full file content to write. |

### Examples

#### Create

Writing to a new path creates `created.txt` with the given lines.

Input

```json
{
  "file_path": "/tmp/workspace/demo/created.txt",
  "content": "first\nsecond\n"
}
```

Output

```text
File created successfully at: /tmp/workspace/demo/created.txt (file state is current in your context — no need to Read it back)
```

#### Overwrite existing

After a full `Read`, `Write` replaces the file contents.

File contents (`demo/created.txt`)

```text
first
second
```

Input

```json
{
  "file_path": "/tmp/workspace/demo/created.txt",
  "content": "first\nSECOND\n"
}
```

Output

```text
The file /tmp/workspace/demo/created.txt has been updated successfully. (file state is current in your context — no need to Read it back)
```

### File encoding

| Case | Upstream ZCode | DSH | This preset | Verdict |
| --- | --- | --- | --- | --- |
| UTF-8 BOM on Write overwrite | Dropped (neither writer synthesizes a BOM) | Dropped | Dropped | Identical across all three |
| UTF-8 BOM on new file | No BOM | No BOM | No BOM | Identical |
| Existing UTF-16LE file | Detects UTF-16LE and rewrites in UTF-16LE without BOM | `writeText` writes UTF-8 when authorized | `Read` rejects as binary, so guarded `Write` fails closed and leaves bytes unchanged | Fails closed before host conversion |
| Write LF payload over CRLF file | Applies file CRLF style (`6f6e650d0a...`) | Writes LF payload (`6f6e650a...`) | Same as DSH | Inherits DSH behavior |

- Overwriting an existing file requires a prior complete `Read`; creating a new file does not.
- A sandbox-denied `Edit` or `Write` leaves existing BOM and CRLF bytes untouched.

## Edit

Performs exact string replacement inside an observed file.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `file_path` | string | yes | Absolute path to modify. |
| `old_string` | string | yes | Exact text to replace. |
| `new_string` | string | yes | Replacement text. |
| `replace_all` | boolean | no | Replace every occurrence. Defaults to `false`. |

`old_string` must be non-empty and distinct from `new_string`. By default, `old_string` must match once; set `replace_all: true` to replace every occurrence. Editing requires a prior complete `Read` (partial, truncated, and oversized reads never grant edit authority).

### Examples

#### Unique replacement

After a full `Read`, `Edit` replaces the unique match `beta` with `BETA`.

File contents (`demo/hello.txt`)

```text
alpha
beta
gamma
```

Input

```json
{
  "file_path": "/tmp/workspace/demo/hello.txt",
  "old_string": "beta",
  "new_string": "BETA"
}
```

Output

```text
The file /tmp/workspace/demo/hello.txt has been updated successfully. (file state is current in your context — no need to Read it back)
```

#### Replace all

With `replace_all: true`, one edit updates both occurrences of `same` to `twice`.

File contents (`demo/repeat.txt`)

```text
same
same
```

Input

```json
{
  "file_path": "/tmp/workspace/demo/repeat.txt",
  "old_string": "same",
  "new_string": "twice",
  "replace_all": true
}
```

Output

```text
The file /tmp/workspace/demo/repeat.txt has been updated. All occurrences were successfully replaced. (file state is current in your context — no need to Read it back)
```

#### Ambiguous match refused

When `same` appears twice and `replace_all` is omitted, `Edit` returns an error and leaves the file untouched.

File contents (`demo/ambiguous.txt`)

```text
same
same
```

Input

```json
{
  "file_path": "/tmp/workspace/demo/ambiguous.txt",
  "old_string": "same",
  "new_string": "once"
}
```

Output

```text
Error: old_string matched 2 times in "/tmp/workspace/demo/ambiguous.txt"; provide a more specific old_string or set replace_all to true
```

#### Edit without a prior read refused

Editing a file before reading it returns an error requesting `Read` first.

File contents (`demo/unread.txt`)

```text
body
```

Input

```json
{
  "file_path": "/tmp/workspace/demo/unread.txt",
  "old_string": "body",
  "new_string": "other"
}
```

Output

```text
Error: edit requires reading "/tmp/workspace/demo/unread.txt" first
```

#### Stale after external change refused

`Edit` refuses changes when another process modified the file since the last `Read`.

File contents (`demo/stale.txt`)

```text
before
external
```

Input

```json
{
  "file_path": "/tmp/workspace/demo/stale.txt",
  "old_string": "before",
  "new_string": "after"
}
```

Output

```text
Error: cannot edit "/tmp/workspace/demo/stale.txt": file changed since it was read
```

### File encoding

| Case | Upstream ZCode | DSH | This preset | Verdict |
| --- | --- | --- | --- | --- |
| Uniform LF/CRLF, mixed EOL, CRLF in `old_string`/`new_string`, `replace_all`, no trailing newline | Re-applies detected line ending | Same | Same | Byte-identical |
| EOL detection scope | Counts CRLF vs LF across full file (`tool/handlers/edit.ts:648-662`) | Samples first 4,096 bytes (`dsh-fs-local` `readForEdit`) | Inherits DSH sampling | Diverges only when first 4,096 bytes and full file have opposite majorities |
| UTF-8 BOM on Edit | Preserves BOM (`efbbbf`) | Drops BOM | Drops BOM | Inherited from `dsh-fs-local` |
| UTF-16LE | Reads, edits, and rewrites with BOM intact | Rejects as binary | Rejects as binary | UTF-16LE `Edit` is unsupported |

- Editing an existing file requires a prior complete `Read`; without the observation row, edits fail closed with `FS_NOT_OBSERVED`.
- Editing after an external modification fails as stale without touching the file.
- A sandbox-denied `Edit` or `Write` leaves existing BOM and CRLF bytes intact.

### Evidence limits

The upstream byte-level encoding table compares `zai-org/ZCode` commit `fec975905a2abd4c07e35c40d51fa097a2258ec9` (`NodeFileSystemAdapter` plus edit matcher/normalizer in handler order) against `dsh-fs-local` from DSH 0.2.2-rc.3 on Node.js 24 on a local filesystem. Separate preset authorization and mutation integration tests run against DSH 0.3.0-rc.2 in `test/tools/editing.test.ts` and `test/tools/editing-entry.test.ts` (covering `src/tools/read.ts` and `src/tools/write-edit.ts`). EOL detection, BOM handling, and UTF-16 binary rejection come from `dsh-fs-local`.

## Bash

Runs a shell command (bash on POSIX, PowerShell on Windows) while persisting the working directory across calls. Each call starts a fresh shell without environment variables or functions from previous calls.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `command` | string | yes | Command to run. |
| `timeout` | number | no | Timeout in milliseconds, from 1 to 600,000. Defaults to 120,000. |
| `description` | string | no | Short description of what the command does. |

The working directory persists via a trailing `__ZCODE_CWD__` marker printed on exit and re-applied on the next call. On Windows, PowerShell quoting handles Unicode single quotes safely and aligns `$LASTEXITCODE` / `$?` exit status semantics with Bash. Under `searchMode: "bash"`, a shell prelude defines `find()` and `grep()` (preferring `rg` when installed). Stdout is capped at 30,000 bytes, and structured metadata reports `cwd`, `status` (`completed`, `failed`, `cancelled`, or `spawn_error`), `exitCode`, `signal`, and `interrupted`.

### Examples

#### Simple command

Prints `hello` and exits with code 0.

Input

```json
{
  "command": "printf \"hello\\n\""
}
```

Output

```text
hello
```

#### Working directory persists across calls

After `cd demo` succeeds, `pwd` in the next `Bash` call prints `/tmp/workspace/demo`.

Input

```json
{
  "command": "cd demo && pwd"
}
```

Output

```text
/tmp/workspace/demo
```

Second input

```json
{
  "command": "pwd"
}
```

Output

```text
/tmp/workspace/demo
```

#### Search prelude

In Bash search mode, `grep` prints matching lines and `find` lists matching TypeScript files under `demo`.

File contents (`demo/nested/find-me.ts`)

```text
export const needle = 1
```

File contents (`demo/nested/other.ts`)

```text
nothing here
```

Input

```json
{
  "command": "grep -n needle demo/nested/find-me.ts; find demo -name \"*.ts\" | head -2"
}
```

Output

```text
1:export const needle = 1
demo/nested/other.ts
demo/nested/find-me.ts
```

#### Non-zero exit with stderr

A command exiting with code 3 prefixes combined output with `Exit code 3`.

Input

```json
{
  "command": "printf \"out\\n\"; printf \"err\\n\" >&2; exit 3"
}
```

Output

```text
Exit code 3
out
err
```

#### Timeout

A 100 ms timeout stops a five-second command and reports `Command timed out after 0s`.

Input

```json
{ "command": "sleep 5", "timeout": 100 }
```

Output

```text
Command timed out after 0s
```

### Special cases

- Exit 0 returns stdout and stderr with no exit footer. Non-zero exit prefixes `Exit code N`, timeout prefixes `Command timed out after <duration>`, and cancellation returns `<error>Command was aborted before completion</error>`.
- When stdout spills past the truncation cap, a trailing partial cwd marker is stripped only when its exact UTF-8 byte offset matches the complete marker in the spill file, preventing false stripping of user output.

### Working directory and shell state

| | DSH native | Upstream ZCode | This preset |
| --- | --- | --- | --- |
| Working directory across Bash calls | Fresh shell per call | Persists cwd; variables and functions reset | Persists cwd via exit-time `__ZCODE_CWD__` marker re-applied on the next call |

## Glob

Lists files matching a glob pattern. Registered when `searchMode` is `tools`.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `pattern` | string | yes | Glob pattern to match file paths. |
| `path` | string | no | Directory to search; defaults to current working directory. |

Returns up to 100 matching paths sorted by modification time.

### Examples

#### Pattern match

The pattern `**/*.ts` returns both TypeScript paths relative to `demo`.

File contents (`demo/nested/find-me.ts`)

```text
export const needle = 1
```

File contents (`demo/nested/other.ts`)

```text
nothing here
```

Input

```json
{
  "pattern": "**/*.ts",
  "path": "/tmp/workspace/demo"
}
```

Output

```text
nested/find-me.ts
nested/other.ts
```

### Special cases

- Results cap at 100 entries ordered by modification time (files with identical timestamps may tie in order).

### Search surface

Upstream ZCode hides `Glob` and `Grep` when embedded search is enabled and Bash is available. [Tool registration](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/runtime/methods/embedded-search-branch.ts) · [Shell dialects](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/embedded-search/shell.ts)

| | DSH native | Upstream ZCode | This preset |
| --- | --- | --- | --- |
| Glob and Grep visibility | Dedicated read/glob/grep preferred | Embedded search branch hides `Glob`/`Grep` when Bash search is available | `searchMode: "bash"` (default) hides them; `searchMode: "tools"` registers them |
| Search backend | System tools | Prefers bundled `bfs`/`ugrep` plus `rg` and system fallback | System `find` and `rg`/`grep` with no bundled binaries |

## Grep

Searches file contents with regular expressions. Registered when `searchMode` is `tools`.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `pattern` | string | yes | Regular expression pattern. |
| `path` | string | no | File or directory to search; defaults to current working directory. |
| `glob` | string | no | Glob pattern to filter files. |
| `output_mode` | string | no | `content`, `files_with_matches`, or `count`. Defaults to `files_with_matches`. |
| `-i` | boolean | no | Case-insensitive search. |
| `-A` | number | no | Trailing context lines in `content` mode. |
| `-B` | number | no | Leading context lines in `content` mode. |
| `-C` | number | no | Context lines before and after matches in `content` mode. |
| `context` | number | no | Alias for `-C` (takes precedence over `-C`; `-A`/`-B` override their own sides). |
| `-n` | boolean | no | Show line numbers in `content` mode. Defaults to `true`. |
| `-o` | boolean | no | Print only matched substrings in `content` mode. |
| `type` | string | no | Ripgrep file type filter (for example `ts`, `py`, `rust`). |
| `multiline` | boolean | no | Enable multiline dotall matching (`-U --multiline-dotall`). |
| `head_limit` | number | no | Defaults to 250; pass `0` for unlimited results. |
| `offset` | number | no | Skip entries before applying `head_limit`. |

Runs on ripgrep (`rg`). Model-facing output caps at 20,000 UTF-8 bytes (`\n… output truncated`), and invalid flags, spawn failures, or bad regexes propagate errors explicitly.

### Examples

#### Content match

Searching for `needle` in `content` mode returns the matching line with file path and line number.

File contents (`demo/nested/find-me.ts`)

```text
export const needle = 1
```

Input

```json
{
  "pattern": "needle",
  "path": "/tmp/workspace/demo",
  "output_mode": "content"
}
```

Output

```text
/tmp/workspace/demo/nested/find-me.ts:1:export const needle = 1
```

#### Glob filter

With `glob: "*.ts"`, `Grep` returns matching TypeScript paths relative to the search `path` (`/tmp/workspace/demo`).

File contents (`demo/nested/find-me.ts`)

```text
export const needle = 1
```

Input

```json
{
  "pattern": "needle",
  "path": "/tmp/workspace/demo",
  "glob": "*.ts"
}
```

Output

```text
nested/find-me.ts
```

### Special cases

- Path style depends on `output_mode`: `content` returns absolute paths, and `files_with_matches` and `count` return paths relative to `path` (or the current working directory when `path` is omitted).
