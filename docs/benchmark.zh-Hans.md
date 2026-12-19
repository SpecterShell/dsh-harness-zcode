# 基准测试

[English](benchmark.md)

本页说明在相同模型下对比 `ZCode` 预设与 DSH **Standard** 预设的评测框架。所有任务、脚本和原始记录均在 [eval/](../eval/) 目录中。

## 现状

检查脚本已于 2026-11-19 对 round-1 的三个任务分别验证了三种情况：原始 fixture 失败、粗心实现按预期原因失败、参考补丁通过，记录见 [eval/round-1/verification.md](../eval/round-1/verification.md)。

round-1 暂未收录实际模型评测记录；另一组独立的 [SWE-bench 试点](../eval/scored/REPORT.md) 记录了三个已解决的实例。结果表 [eval/round-1/results.md](../eval/round-1/results.md) 仅接受由 `eval/round-1/session-facts.mjs` 从会话日志解析出的记录。

## round-1 覆盖范围

三个日常工程任务：

| 任务 | 考察行为 |
| --- | --- |
| `01-nested-rules` | 加载根目录与嵌套指令文件，遵守工单格式及冻结测试文件的约束 |
| `02-log-aggregate` | 在不把 2.2 MB 日志全文输出到上下文的前提下完成分析，按规格修正三个定义并产出结果文件 |
| `03-frozen-config` | 只读检查生成的配置文件而不修改它，同时确保行为仍由另一份配置文件驱动 |

每个任务配有自动检查脚本和转录评分表。检查输出 `PASS` 且会话日志无 header 冲突时，运行记为通过。

## 基准之外的测试

基准测试检验最终产物；上下文行为则由 `test/context/` 下的自动化测试直接验证，涵盖文件恢复筛选与上限、指令发现与预算、提示词快照、微压缩默认值和工作区记忆索引。这些测试使用确定性假模型与真实 DSH 宿主服务在 CI 中运行，可及时发现与固定 ZCode 规则的偏差。

## 运行步骤

完整步骤见 [eval/round-1/README.md](../eval/round-1/README.md)。核心要求：使用独立 `DSH_HOME`，保持单个服务端与单个客户端连接，每次运行使用全新工作目录，所有数据均从会话日志中提取。
