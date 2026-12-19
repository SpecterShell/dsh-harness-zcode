# 配置

[English](configuration.md)

在 DSH 的「插件」页面打开 `@spectershell/dsh-harness-zcode` 即可调整以下设置。保存后，同一 profile 下的 ZCode 会话会在下一次读取、步骤或工具同步时直接采用新值，无需重启。

## 设置

| 字段 | 默认值 | 作用 |
| --- | --- | --- |
| `searchMode` | `bash` | `bash` 隐藏 `Glob` 和 `Grep`，经由 Shell 搜索（对应 ZCode 内嵌搜索分支）；`tools` 将 `Glob` 和 `Grep` 注册为独立工具。 |
| `surfaceAllow` | 空 | 用逗号或空格分隔的额外放行工具名，在 ZCode 预设中保持可见。 |
| `headless` | 关 | 关闭交互展示上下文并暂停记忆提取，同时保留已保存的 `memoryExtractionEnabled` 值不变。 |
| `memoryEnabled` | 开 | 从 `MEMORY.md` 注入工作区记忆上下文。 |
| `memoryExtractionEnabled` | 开 | 在符合条件的交互轮次结束后将持久事实提取到 `FACTS.md`。 |
| `compactionEnabled` | 开 | 在达到 `compactionThreshold` 时启用自动完全压缩。 |
| `microcompactionEnabled` | 关 | 在用量达到 `microcompactionThreshold` 时允许按单次请求清理较早的工具结果。 |
| `compactionThreshold` | `0.9` | 触发完全压缩的上下文窗口占用比例，范围 `0.5` 到 `1`。 |
| `microcompactionThreshold` | `0.7` | 允许微压缩运行的上下文窗口占用比例，范围 `0.25` 到 `1`。 |
| `memoryMaxBytes` | `32768` | 注入工作区记忆的最大 UTF-8 字节预算，范围 `1024` 到 `1048576`。 |
| `workspaceMemoryRoot` | `.zcode/memory` | 存放 `MEMORY.md` 与 `FACTS.md` 的工作区相对目录。 |
