# 记忆

[English](memory.md)

本预设跨会话保存工作区持久记忆，默认开启。本页说明存储位置、加载机制、提取落盘、默认值与限制。

## 存储

记忆文件放在工作区相对根目录下（默认 `.zcode/memory`，可通过 `workspaceMemoryRoot` 修改），包含两个文件：

- `MEMORY.md`：注入上下文的索引文件。
- `FACTS.md`：提取写入的持久事实，每条占一个 Markdown 列表项，由 `MEMORY.md` 链接引用。

提取与注入统一以会话沙箱策略的 `workspaceRoot` 为基准。配置路径必须非空且位于工作区根之内，并校验符号链接防止越界。会话中途切换 Shell 工作目录时，记忆根目录保持不变。

## 加载

每次请求前，预设通过轻量的 `stat` `(path, size, version)` 指纹检查指令与记忆文件，磁盘变更会立即令缓存快照失效。`MEMORY.md` 存在时，预设通过 `ctx.fs.readByteRange` 读取有界前缀，剥离 UTF-8 BOM、闭合 YAML frontmatter（`---`）以及顶层 HTML 注释（保留代码块围栏内的注释），并将注入内容限制在 200 行、25,000 字符以及 `memoryMaxBytes` UTF-8 字节（默认 `32768`，含警告页脚）以内。`MEMORY.md` 不存在时跳过注入。

## 持久化

符合条件的交互轮次结束后触发提取。引擎直接从只追加的会话事件日志（`session.eventAt(seq)`）读取未处理轮次，避免压缩遮挡先前提取失败的轮次；恢复的会话从宿主 `session/end-seed` 标记之后初始化游标；去重提示仅发送至多 16 KiB 已有事实节选，写入时始终与磁盘完整的 `FACTS.md` 合并，并保持 `MEMORY.md` 指向 `FACTS.md`。所有写入与父目录创建均通过宿主 `ctx.fs.writeText` 受会话沙箱策略约束。游标在每批次成功落盘、已完成区间无合格轮次，或工作区/记忆根目录变化建立新下界时推进，避免将旧工作区历史写入新目录。

遇到以下情形时该轮跳过提取：`headless` 开启、有效用户文本不足 3 个词、该轮已直接修改记忆目录，或该轮执行失败。

## 默认值

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `memoryEnabled` | 开 | 向模型上下文注入工作区记忆。 |
| `memoryExtractionEnabled` | 开 | 从符合条件的交互轮次提取持久事实。 |
| `memoryMaxBytes` | `32768` | 注入索引的最大 UTF-8 字节预算。 |
| `workspaceMemoryRoot` | `.zcode/memory` | 记忆文件的工作区相对根目录。 |

`memoryExtractionEnabled` 与 `memoryEnabled` 互相独立，关闭提取后会话仍可读取已有记忆。

## 限制

上游 ZCode 将 `MEMORY.md` 限制为 200 行与 25,000 字符，要求至少三个有效用户词，并跳过直接写入记忆的轮次。本预设沿用这些规则，并叠加 `memoryMaxBytes` 字节上限与宿主沙箱写入管线。[上游索引限制](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/memory/index-content.ts) · [提取规则](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/memory/extraction.ts)

- 记忆按工作区隔离，一个工作区记录的事实不会跨工作区共享。
- 超出 `memoryMaxBytes`、200 行或 25,000 字符的部分会被截断并附带警告页脚。
- 提取仅对符合条件的交互轮次运行，文本不足、失败或直接编辑过记忆的轮次都会跳过。
- 记忆文件保存在本地磁盘，提取提示和注入内容都会发往当前配置的模型路由；涉密仓库请选用经批准的模型路由。
- 记忆始终相对于工作区根解析，子目录中历史遗留的 `.zcode/memory` 保持不动，如需合并或清理请人工处理。
