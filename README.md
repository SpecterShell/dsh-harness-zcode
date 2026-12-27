# @spectershell/dsh-harness-zcode

[![CI](https://github.com/SpecterShell/dsh-harness-zcode/actions/workflows/ci.yml/badge.svg)](https://github.com/SpecterShell/dsh-harness-zcode/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@spectershell/dsh-harness-zcode)](https://www.npmjs.com/package/@spectershell/dsh-harness-zcode)

[简体中文](README.zh-Hans.md)

Four ZCode agent presets for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), sharing ZCode's file tools, prompts, workspace memory, and compaction rules. [GitHub repository](https://github.com/SpecterShell/dsh-harness-zcode)

## Installation

```sh
dsh plugin --profile web add @spectershell/dsh-harness-zcode
```

Installs the published package from [npm](https://www.npmjs.com/package/@spectershell/dsh-harness-zcode). Restart DSH after installation so new sessions offer all four ZCode presets. Requires DSH `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.3 <0.5.0-0` and Node.js 24.9 or later.

## Features

### Presets

| Preset | Description |
| --- | --- |
| **ZCode mode** (`zcode`) | Combines the ZCode tool set with non-overlapping profile tools. <ul><li>Hides built-in tools duplicated by ZCode (`read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `bash`, `pwsh`).</li><li>Keeps all other host and third-party plugin tools visible.</li><li>Includes `skill`, subagents, and messaging.</li></ul> |
| **ZCode strict mode** (`zcode-strict`) | Exposes only the ZCode tool set, skills, and subagent delegation. <ul><li>Provides `Read`, `Write`, `Edit`, and `Bash`, plus `Glob` and `Grep` when `searchMode` is `tools`.</li><li>Includes `skill`, subagents, and messaging.</li><li>Hides all other profile plugin tools.</li></ul> |
| **ZCode PTC** (`zcode-ptc`) | Routes the ZCode tools through `run_code`. <ul><li>`run_code` is the only direct tool call; ZCode tools and subagent helpers (`subagent`, `subagent_fork`) run inside each program.</li><li>Sets `completePersona: false` so PTC transport instructions render alongside the ZCode prompt, keeping DSH self-development contexts hidden.</li></ul> |
| **ZCode Creator** (`zcode-creator`) | Extends strict mode with DSH plugin-authoring tools. <ul><li>Adds `cordis_inspect_list` and `cordis_inspect_query` for runtime inspection.</li><li>Adds `plugin_manager` and `plugin_market` when the host supplies a profile context.</li><li>Keeps DSH self-development runtime contexts visible (`suppressHarnessContext: false`).</li></ul> |

User and project `AGENTS.md` files apply in all four presets.

### Tools

By default, the agent searches through `Bash`. Set `searchMode` to `tools` to register standalone `Glob` and `Grep`. Each tool links to its parameters and examples.

| Tool | What it does |
| --- | --- |
| [`Read`](docs/tools.md#read) | Reads a file with 1-based line numbers, optional `offset`/`limit` slicing, and bounded image support for vision models. |
| [`Write`](docs/tools.md#write) | Creates a new file or overwrites an existing one after a full `Read`. |
| [`Edit`](docs/tools.md#edit) | Replaces exact text in a file after a full `Read`. Requires a unique match unless `replace_all` is set. |
| [`Bash`](docs/tools.md#bash) | Runs a shell command (bash on POSIX, PowerShell on Windows) while persisting the working directory across calls. |
| [`Glob`](docs/tools.md#glob) | Lists files matching a glob pattern, sorted by modification time. |
| [`Grep`](docs/tools.md#grep) | Searches file contents with ripgrep (`rg`), supporting regex, glob filters, context lines, and multiline mode. |

### Skills

ZCode mode, ZCode strict mode, and ZCode Creator include DSH's `skill` loader so the agent can load skills installed in the current profile.

### Persona

- [Persona prompt](src/context/index.ts#L54): Follows active permission settings and adapts when a user declines a tool call.
- [Working instructions](src/context/index.ts#L68): Matches project code style and reports failed or skipped checks accurately.

### Instructions

Put personal instructions in `~/.zcode/AGENTS.md` and project instructions in `AGENTS.md`. The preset loads the user file first, then walks upward from the working directory to find the nearest project file inside the repository root. See [instruction discovery](src/context/instructions.ts).

### Compaction

At the default 90% context-window threshold, full compaction summarizes conversation history and rereads up to five recently touched files the agent still has permission to read. Run `/compact` to trigger compaction early. Optional microcompaction (off by default) clears older tool results for the next primary model request while keeping the five newest eligible groups intact. See [docs/compression.md](docs/compression.md).

### Workspace memory

Workspace memory is on by default. The preset injects `.zcode/memory/MEMORY.md` relative to the workspace root, and after eligible interactive turns extracts durable project facts into `FACTS.md` beside the index. See [docs/memory.md](docs/memory.md).

## Settings

Open `@spectershell/dsh-harness-zcode` on the Plugins page to change search, memory, and compaction settings. Saved edits take effect live without restarting DSH. See [docs/configuration.md](docs/configuration.md).

## Documentation

- [Configuration](docs/configuration.md)
- [Tools](docs/tools.md)
- [Compression](docs/compression.md)
- [Workspace memory](docs/memory.md)
- [Benchmark](docs/benchmark.md)
- [Changelog](CHANGELOG.md)

## Development

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
```

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for upstream attribution.
