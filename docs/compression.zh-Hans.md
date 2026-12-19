# 压缩

[English](compression.md)

完全压缩会总结对话，再恢复最近使用的文件。微压缩可单独启用，用于缩短旧的工具结果。

![随会话步骤变化的估计活跃上下文](figures/compression-timeline.zh-Hans.svg)

图中以 20 万 token 的上下文窗口为例。第 12 步和第 22 步开始时，活跃上下文均已达到默认的 90% 阈值。每次完全压缩后，后续对话都从较小的上下文继续。第 9 步展示了可选的微压缩：启用后，若宿主在用量达到 70% 时调用微压缩，且预计能节省至少 256 个 token，下一次模型请求就会使用空心点标出的较小上下文。随后的步骤仍沿实线继续。

## 完全压缩

![完全压缩](figures/compression-full.zh-Hans.svg)

完全压缩运行在 agent 的预步骤调度器上。当估计的 token 数超过配置的阈值时，引擎把对话中可压缩的范围总结为一个检查点，然后恢复至多五个最近使用的文件。

组装后的请求保留系统与开发者指令以及工具 schema。可压缩的角色消息范围变为由模型生成的单个摘要检查点。引擎从磁盘重新读取最近使用的文件，将当前内容附在摘要之后。

恢复在三个方面有界：至多五个文件，每个文件至多 5000 token，总量至多 50000 token。只有被 Read、Write 或 Edit 触碰过的文件符合条件，并按从新到旧选择。plan 文件、指令文件和记忆索引被排除。每个文件被读取之前，引擎通过真实 Read 工具的策略路径对其进行授权，检查请求拼写、cwd 解析后的请求路径和规范路径。未获授权的文件会被跳过，仍占一个名额。超过单文件上限时仅附上引用提示。

图中按顺序读取六个文件 A 到 F，A 最旧，F 最新。摘要之后，恢复最新的五个文件 F、E、D、C、B。最旧的文件 A 不恢复，因为恢复至多保留五个。

完全压缩默认开启。引擎优先通过 `ctx.llm.resolveModelInfo` 解析当前模型的上下文窗口（回退到会话 `request/context`），使用上游 ZCode 的结构化 `<analysis>`/`<summary>` 提示词与摘要格式化规则生成摘要，并对完整的压缩后上下文（摘要与恢复文件）执行不缩小保护。阈值是 `compactionThreshold` 设置，默认为 0.9。如果摘要模型调用失败、在 token 上限处结束或缺少有效的 `<summary>` 块，压缩会干净地失败，并使表面和事件流保持原样。在同一路由和窗口下连续自动失败三次后，按会话维护的熔断器会暂停自动重试，直到经过 5 分钟冷却、token 增长达到 16,384、模型路由或窗口变更，或手动执行 `/compact` 成功（失败、取消或空操作的手动压缩不会重置熔断器）。

## 微压缩

![微压缩](figures/compression-micro.zh-Hans.svg)

微压缩在单个请求投影内清除旧工具结果的文本。它默认关闭，必须通过 `microcompactionEnabled` 启用。

微压缩在调用 `compactIfNeeded` 且估计 token 数达到或高于上下文窗口的 `microcompactionThreshold` 比例（默认 0.7）时运行。它保留普通消息、错误结果、媒体结果、非可压缩工具结果以及最近五个可压缩工具结果组（同一助手轮次的并行工具调用按组计数），在至少节省 256 个估计 token 时，将更早的可压缩工具结果（`Read`、`Bash`、`Grep`、`Glob`、`WebFetch`、`WebSearch`、`Edit`、`Write`、`ApplyPatch`）中的全部文本块替换为 `[Old tool result content cleared]`。

只有下一次主模型请求使用缩短后的工具结果；辅助请求（设置了 `purpose`）直接透传且不会消费或使待处理状态失效，过期或中止的请求信号会干净地丢弃待处理状态。会话记录保留原始消息。

## 设置

本预设按窗口使用比例触发完全压缩，采用上游 ZCode 的结构化 `<analysis>`/`<summary>` 提示词、文件恢复上限以及分组工具名微压缩规则，并配套由本 harness 管理的可恢复三次失败熔断策略（5 分钟冷却、16,384 token 增长阈值、半开探测及手动 `/compact` 成功重置）。[阈值策略](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/policy.ts) · [压缩提示词](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/prompt.ts) · [文件恢复](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/runtime/helpers/compact-post-reminders.ts) · [微压缩](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/microcompact.ts)

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `compactionEnabled` | 开 | 启用完全压缩。 |
| `compactionThreshold` | 0.9 | 触发完全压缩的上下文压力比例。 |
| `microcompactionEnabled` | 关 | 启用微压缩。 |
| `microcompactionThreshold` | 0.7 | 触发微压缩的上下文压力比例。 |
