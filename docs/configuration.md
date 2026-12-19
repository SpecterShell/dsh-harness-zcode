# Configuration

[简体中文](configuration.zh-Hans.md)

Open `@spectershell/dsh-harness-zcode` on the DSH Plugins page to adjust these settings. ZCode sessions in the same profile pick up saved changes live on the next read, step, or tool sync without restarting DSH.

## Settings

| Field | Default | Effect |
| --- | --- | --- |
| `searchMode` | `bash` | `bash` hides `Glob` and `Grep` and searches through the shell, matching ZCode's embedded search branch. `tools` registers `Glob` and `Grep` as standalone tools. |
| `surfaceAllow` | Empty | Comma- or space-separated inherited tool names to keep visible inside ZCode presets. |
| `headless` | Off | Disables interactive presentation context and turns off memory extraction without overwriting `memoryExtractionEnabled`. |
| `memoryEnabled` | On | Injects workspace memory context from `MEMORY.md`. |
| `memoryExtractionEnabled` | On | Extracts durable facts from eligible interactive turns into `FACTS.md`. |
| `compactionEnabled` | On | Enables automatic full compaction at `compactionThreshold`. |
| `microcompactionEnabled` | Off | Enables request-scoped clearing of older tool results once usage reaches `microcompactionThreshold`. |
| `compactionThreshold` | `0.9` | Context-window usage ratio triggering full compaction, from `0.5` to `1`. |
| `microcompactionThreshold` | `0.7` | Context-window usage ratio required before microcompaction runs, from `0.25` to `1`. |
| `memoryMaxBytes` | `32768` | Maximum UTF-8 byte budget for injected workspace memory, from `1024` to `1048576`. |
| `workspaceMemoryRoot` | `.zcode/memory` | Workspace-relative directory holding `MEMORY.md` and `FACTS.md`. |
