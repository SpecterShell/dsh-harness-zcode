# 压缩

[English](compression.md)

长会话通过两种独立机制留在上下文窗口之内：完全压缩负责总结对话并恢复最近操作的文件，微压缩负责按单次请求缩短较早的工具结果。

![随会话步骤变化的估计活跃上下文](figures/compression-timeline.zh-Hans.svg)

图中以 20 万 token 窗口为例。第 12 步和第 22 步开始时，活跃上下文触及默认 90% 阈值，完全压缩后上下文明显下降。第 9 步展示可选的微压缩：启用且用量达到 70% 后，若预计能节省至少 256 个 token，下一次主模型请求使用空心点标出的较小上下文，后续步骤继续沿实线前进。

## 完全压缩

![完全压缩](figures/compression-full.zh-Hans.svg)

完全压缩运行在 Agent 的步骤前钩子中。当估算 token 数超过 `compactionThreshold` 时，引擎把可压缩的对话区间总结为单个检查点，并从磁盘重新读取最多五个最近使用的文件。

重建后的请求保留系统与开发者指令以及工具 Schema。可压缩角色消息区间变为模型生成的单个摘要检查点，后面附上恢复的文件内容。

文件恢复受三项上限约束：最多 5 个文件、单文件最多 5,000 token、总量最多 50,000 token。只有被 `Read`、`Write` 或 `Edit` 读取或修改过的文件符合条件，按从新到旧筛选，同时排除 plan 文件、指令文件和记忆索引。每次读取前都会经由真实 `Read` 工具的策略路径校验授权（同时检查原始拼写、cwd 解析路径与规范路径）。被拒绝的文件仍占一个名额；超出单文件上限的文件改以引用提示附带。

图中按时间顺序读取了 A 到 F 六个文件（A 最旧，F 最新）。摘要后恢复最新的五个文件 F、E、D、C、B，最早的 A 被省略。

完全压缩默认开启，阈值 `compactionThreshold` 为 `0.9`。引擎优先通过 `ctx.llm.resolveModelInfo` 解析模型上下文窗口（回退到会话 `request/context`），用上游 ZCode 的结构化 `<analysis>`/`<summary>` 提示词生成摘要，并校验完整压缩结果（摘要加恢复文件）确实降低了 token 用量。若摘要调用失败、达到输出上限或缺少有效 `<summary>` 块，本次压缩直接退出，保持后续请求上下文与事件流不变。在同一路由和窗口下连续自动失败 3 次后，按会话维护的熔断器会暂停自动重试，直到满足以下任一条件才恢复：冷却满 5 分钟、token 增长达到 16,384、模型路由或窗口变化，或手动执行 `/compact` 成功（失败、取消或无缩减的手动尝试不重置熔断器）。

## 微压缩

![微压缩](figures/compression-micro.zh-Hans.svg)

微压缩在单次模型请求投影中清除旧工具结果文本，默认关闭（`microcompactionEnabled: false`）。

启用且估算用量达到 `microcompactionThreshold`（默认 `0.7`）时，微压缩保留普通消息、错误结果、媒体结果、不可压缩工具结果以及最近五个可压缩工具结果组（同一助手轮次的并行调用归为一组）；在至少节省 256 个估算 token 时，将更早的可压缩工具结果（`Read`、`Bash`、`Grep`、`Glob`、`WebFetch`、`WebSearch`、`Edit`、`Write`、`ApplyPatch`）中的全部文本块替换为 `[Old tool result content cleared]`。

缩短后的结果只作用于下一次主模型请求；带有 `purpose` 的辅助请求直接透传，过期或已中止的请求信号会清理待处理投影。会话日志保留全部原始消息。

## 设置

完全压缩与微压缩沿用上游 ZCode 的结构化 `<analysis>`/`<summary>` 提示词、文件恢复上限及分组工具名规则，并配套可恢复的 3 次失败熔断策略。[阈值策略](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/policy.ts) · [压缩提示词](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/prompt.ts) · [文件恢复](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/runtime/helpers/compact-post-reminders.ts) · [微压缩](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/microcompact.ts)

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `compactionEnabled` | 开 | 启用自动完全压缩。 |
| `compactionThreshold` | `0.9` | 触发完全压缩的上下文窗口占用比例。 |
| `microcompactionEnabled` | 关 | 启用按单次请求生效的微压缩。 |
| `microcompactionThreshold` | `0.7` | 允许微压缩运行的上下文窗口占用比例。 |
