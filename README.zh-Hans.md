# @spectershell/dsh-harness-zcode

[![CI](https://github.com/SpecterShell/dsh-harness-zcode/actions/workflows/ci.yml/badge.svg)](https://github.com/SpecterShell/dsh-harness-zcode/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@spectershell/dsh-harness-zcode)](https://www.npmjs.com/package/@spectershell/dsh-harness-zcode)

[English](README.md)

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的四套 ZCode Agent 预设，共享 ZCode 的文件工具、提示词、工作区记忆与上下文压缩规则。[GitHub 仓库](https://github.com/SpecterShell/dsh-harness-zcode)

## 安装

```sh
dsh plugin --profile web add @spectershell/dsh-harness-zcode
```

该命令从 [npm](https://www.npmjs.com/package/@spectershell/dsh-harness-zcode) 安装已发布的包。安装后重启 DSH，新建会话时即可选择四套 ZCode 预设。要求 DSH `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.3 <0.5.0-0` 和 Node.js 24.9 及以上版本。

## 功能

### 预设

| 预设 | 说明 |
| --- | --- |
| **ZCode mode** (`zcode`) | ZCode 工具集与不冲突的 profile 工具并用。<ul><li>隐藏与 ZCode 功能重叠的内置工具：`read`、`write`、`edit`、`apply_patch`、`glob`、`grep`、`bash`、`pwsh`。</li><li>保留其余宿主工具及后续安装的第三方插件工具。</li><li>包含 `skill` 加载器、子 Agent 与消息工具。</li></ul> |
| **ZCode strict mode** (`zcode-strict`) | 仅开放 ZCode 工具集、技能加载与子 Agent 委派工具。<ul><li>提供 `Read`、`Write`、`Edit`、`Bash`；将 `searchMode` 设为 `tools` 时增加 `Glob` 和 `Grep`。</li><li>包含 `skill`、子 Agent 与消息工具。</li><li>隐藏 profile 中其他插件注册的无关工具。</li></ul> |
| **ZCode PTC** (`zcode-ptc`) | 通过 `run_code` 调用 ZCode 工具。<ul><li>模型只直接调用 `run_code`，在程序内调用启用的 ZCode 工具和子 Agent 工具（`subagent`、`subagent_fork`）。</li><li>设置 `completePersona: false`，让 PTC 传输说明与 ZCode 提示词一起渲染，同时隐藏 DSH 自开发运行时上下文。</li></ul> |
| **ZCode Creator** (`zcode-creator`) | 在严格模式基础上加入 DSH 插件开发工具。<ul><li>新增 `cordis_inspect_list` 和 `cordis_inspect_query` 用于运行时检查。</li><li>宿主提供 profile 上下文时启用 `plugin_manager` 和 `plugin_market`。</li><li>保留 DSH 自开发运行时上下文（`suppressHarnessContext: false`）。</li></ul> |

四套预设均会加载用户级与项目级 `AGENTS.md`。

### 工具

默认通过 `Bash` 完成搜索；将 `searchMode` 改为 `tools` 后启用独立的 `Glob` 和 `Grep`。点击工具名查看参数与示例。

| 工具 | 用途 |
| --- | --- |
| [`Read`](docs/tools.zh-Hans.md#read) | 读取文件并输出从 1 开始的行号，支持 `offset`/`limit` 切片，并在模型支持视觉时读取符合大小限制的图片。 |
| [`Write`](docs/tools.zh-Hans.md#write) | 新建文件，或在完整 `Read` 之后覆盖已有文件。 |
| [`Edit`](docs/tools.zh-Hans.md#edit) | 在完整 `Read` 之后执行精确文本替换；默认要求唯一匹配，设 `replace_all` 可替换全部匹配项。 |
| [`Bash`](docs/tools.zh-Hans.md#bash) | 执行 Shell 命令（POSIX 用 bash，Windows 用 PowerShell），跨调用保持当前工作目录。 |
| [`Glob`](docs/tools.zh-Hans.md#glob) | 按 glob 模式查找文件并按修改时间排序。 |
| [`Grep`](docs/tools.zh-Hans.md#grep) | 基于 ripgrep（`rg`）做正则内容搜索，支持 glob 过滤、上下文行与多行模式。 |

### 技能

ZCode mode、ZCode strict mode 与 ZCode Creator 均提供 DSH 的 `skill` 工具，供 Agent 按需加载当前 profile 中的技能说明。

### 角色设定

- [角色提示词](src/context/index.ts#L54)：遵守当前权限模式，在用户拒绝工具调用后调整方案。
- [行为规范](src/context/index.ts#L68)：遵循项目代码风格，如实汇报失败或跳过的检查。

### 指令文件

个人指令放在 `~/.zcode/AGENTS.md`，项目指令放在 `AGENTS.md`。预设先读取个人指令，再从当前工作目录向上查找仓库根目录以内最近的项目指令文件，见 [指令查找实现](src/context/instructions.ts)。

### 上下文压缩

上下文用量达到默认阈值（90%）后，完全压缩会总结对话历史并重新读取最多五个最近操作且仍有权限读取的文件；也可使用 `/compact` 提前触发。微压缩默认关闭，启用后可在下一次主模型请求中缩短较早的工具结果，同时保留最近五个符合条件的工具结果组。详见 [docs/compression.zh-Hans.md](docs/compression.zh-Hans.md)。

### 工作区记忆

工作区记忆默认开启。预设会从工作区根目录下的 `.zcode/memory/MEMORY.md` 注入索引，并在符合条件的交互轮次结束后把持久项目事实写入同目录的 `FACTS.md`。详见 [docs/memory.zh-Hans.md](docs/memory.zh-Hans.md)。

## 设置

在「插件」页面打开 `@spectershell/dsh-harness-zcode` 可修改搜索、记忆与压缩设置，保存后立即生效，无需重启。详见 [配置说明](docs/configuration.zh-Hans.md)。

## 文档

- [配置](docs/configuration.zh-Hans.md)
- [工具](docs/tools.zh-Hans.md)
- [压缩](docs/compression.zh-Hans.md)
- [工作区记忆](docs/memory.zh-Hans.md)
- [基准测试](docs/benchmark.zh-Hans.md)
- [更新日志](CHANGELOG.md)

## 开发

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
```

## 许可证

[Apache License 2.0](LICENSE)。上游归属说明见 [NOTICE](NOTICE)。
