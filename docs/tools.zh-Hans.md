# 工具

[English](tools.md)

本预设挂载 `Read`、`Write`、`Edit` 和 `Bash`；当 `searchMode` 设为 `tools` 时，还会注册 `Glob` 和 `Grep`。默认 `searchMode: "bash"` 下隐藏 `Glob` 和 `Grep`，由 `Bash` 完成搜索，对应 ZCode 的内嵌搜索分支。

下列输出块均为执行器实际返回给模型的文本，示例工作区路径统一为 `/tmp/workspace`。

## Read

读取本地文件系统中的文件。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file_path` | string | 是 | 文件的绝对路径。 |
| `offset` | number | 否 | 从 1 开始的起始行号。 |
| `limit` | number | 否 | 读取的行数。 |

默认最多读取 2,000 行，输出从 1 开始的 `cat -n` 风格行号。超过 256 KiB 的文件在指定 `limit` 时支持切片读取，受 4 MiB 扫描上限与 256 KiB 渲染输出上限约束。当宿主附件服务与模型视觉能力可用时，`Read` 也支持读取符合大小限制的 PNG、JPEG、WebP 和 GIF 图片。

### 示例

#### 偏移与行数

`offset: 2` 且 `limit: 1` 时，`Read` 返回第 2 行（`beta`）。省略 `offset` 或传入 `0`、`1` 均从第 1 行起读，负数和小数会被拒绝。

> **迁移说明：** `Read` 使用从 1 开始的行号。此前传入正数零基偏移量的调用方需要加 `1`，才能继续从同一行起读。

文件内容 (`demo/hello.txt`)

```text
alpha
beta
gamma
```

输入

```json
{
  "file_path": "/tmp/workspace/demo/hello.txt",
  "offset": 2,
  "limit": 1
}
```

输出

```text
2	beta
```

#### 文件缺失

读取不存在的路径会返回 `File not found` 并附带请求路径。

输入

```json
{
  "file_path": "/tmp/workspace/demo/absent.txt"
}
```

输出

```text
Error: File not found: /tmp/workspace/demo/absent.txt
```

### 特殊情况

- 空文件返回 `<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>`，越过文件末尾的偏移返回 `<system-reminder>` 警告，末尾换行不额外生成编号空行。
- UTF-8 BOM 会由 DSH `readText` 在返回模型前剥离。
- 部分读取、截断读取和大文件切片读取都不会授予受保护 `Edit` 或 `Write` 所需的完整读取记录。

### 权限与沙箱

| | DSH 原生 | 上游 ZCode | 本预设 |
| --- | --- | --- | --- |
| 沙箱执行 | 会话访问模式，提权经审批提示 | 含 allow/ask/deny 规则和 plan 模式策略的权限服务 | 遵循会话的沙箱策略，自身不暴露额外提权参数 |
| 缺少策略提供方 | 不适用 | 不适用 | 工具行保持未注册，避免在无保护状态下放开执行 |

### 文件读取跟踪

| | DSH 原生 | 上游 ZCode | 本预设 |
| --- | --- | --- | --- |
| 用于压缩恢复的逐文件状态 | 无 | 每个文件一条记录；`Read`/`Write`/`Edit` 覆盖，`Bash`/recall 仅在无记录时补写 | 通过 `ZCodeFileTouches` 按规范路径记录。`Read`、`Write`、`Edit` 覆盖记录，`Glob` 与 `Grep` 不会降级已有记录。仅 `Read`、`Write`、`Edit` 参与压缩恢复 |

### 文件编码

以下字节级对照对应的上游与宿主版本见[证据范围](#证据范围)。

| 情况 | 上游 ZCode | DSH | 本预设 | 结论 |
| --- | --- | --- | --- | --- |
| 读取含 UTF-8 BOM 的文件 | `readTextFile` 保留 BOM 作为首字符（`efbbbf616c706861`） | `readText` 剥离 BOM（`616c706861`） | 输出无 BOM 的编号行（`1\talpha`） | 继承 DSH `readText` 的 BOM 剥离行为 |
| 读取 UTF-16LE 文件 | 解码文本并记录编码 | 作为二进制拒绝 | 作为二进制拒绝 | 无法为受保护 `Edit`/`Write` 建立观察记录 |

## Write

新建文件，或在完整 `Read` 之后覆盖已有文件。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file_path` | string | 是 | 要写入文件的绝对路径。 |
| `content` | string | 是 | 写入文件的完整内容。 |

### 示例

#### 创建

写入新路径会创建 `created.txt` 并写入给定内容。

输入

```json
{
  "file_path": "/tmp/workspace/demo/created.txt",
  "content": "first\nsecond\n"
}
```

输出

```text
File created successfully at: /tmp/workspace/demo/created.txt (file state is current in your context — no need to Read it back)
```

#### 覆盖已存在文件

完整 `Read` 之后，`Write` 替换文件全部内容。

文件内容 (`demo/created.txt`)

```text
first
second
```

输入

```json
{
  "file_path": "/tmp/workspace/demo/created.txt",
  "content": "first\nSECOND\n"
}
```

输出

```text
The file /tmp/workspace/demo/created.txt has been updated successfully. (file state is current in your context — no need to Read it back)
```

### 文件编码

| 情况 | 上游 ZCode | DSH | 本预设 | 结论 |
| --- | --- | --- | --- | --- |
| Write 覆盖上的 UTF-8 BOM | 丢失（写入器均不合成 BOM） | 丢失 | 丢失 | 三者一致 |
| 新文件的 UTF-8 BOM | 无 BOM | 无 BOM | 无 BOM | 一致 |
| 已有 UTF-16LE 文件 | 检测 UTF-16LE 并以无 BOM UTF-16LE 重写 | 授权后 `writeText` 写 UTF-8 | `Read` 拒绝为二进制，受保护 `Write` 随之拒绝且原字节不变 | 在宿主转换前安全拒绝 |
| 在 CRLF 文件上写 LF 内容 | 按原文件 CRLF 风格写回（`6f6e650d0a...`） | 原样写 LF（`6f6e650a...`） | 与 DSH 一致 | 继承 DSH 行为 |

- 覆盖已有文件前必须先完成一次完整 `Read`；新建文件无需预先读取。
- 被沙箱拒绝的 `Edit` 或 `Write` 不会改动原文件的 BOM 和 CRLF 字节。

## Edit

在已观察文件中执行精确字符串替换。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file_path` | string | 是 | 要修改文件的绝对路径。 |
| `old_string` | string | 是 | 要替换的精确文本。 |
| `new_string` | string | 是 | 替换后的文本。 |
| `replace_all` | boolean | 否 | 替换所有匹配项，默认 `false`。 |

`old_string` 必须非空且不同于 `new_string`。默认要求精确匹配一次；设为 `replace_all: true` 时替换全部匹配项。编辑已有文件前必须先有一次完整 `Read`（部分、截断或超大文件读取均不授权编辑）。

### 示例

#### 唯一替换

完整 `Read` 之后，`Edit` 将唯一匹配的 `beta` 替换为 `BETA`。

文件内容 (`demo/hello.txt`)

```text
alpha
beta
gamma
```

输入

```json
{
  "file_path": "/tmp/workspace/demo/hello.txt",
  "old_string": "beta",
  "new_string": "BETA"
}
```

输出

```text
The file /tmp/workspace/demo/hello.txt has been updated successfully. (file state is current in your context — no need to Read it back)
```

#### 全部替换

设置 `replace_all: true` 一次将两处 `same` 替换为 `twice`。

文件内容 (`demo/repeat.txt`)

```text
same
same
```

输入

```json
{
  "file_path": "/tmp/workspace/demo/repeat.txt",
  "old_string": "same",
  "new_string": "twice",
  "replace_all": true
}
```

输出

```text
The file /tmp/workspace/demo/repeat.txt has been updated. All occurrences were successfully replaced. (file state is current in your context — no need to Read it back)
```

#### 歧义匹配被拒绝

`same` 出现两次且未传 `replace_all` 时，`Edit` 返回错误并保持文件不变。

文件内容 (`demo/ambiguous.txt`)

```text
same
same
```

输入

```json
{
  "file_path": "/tmp/workspace/demo/ambiguous.txt",
  "old_string": "same",
  "new_string": "once"
}
```

输出

```text
Error: old_string matched 2 times in "/tmp/workspace/demo/ambiguous.txt"; provide a more specific old_string or set replace_all to true
```

#### 未经预先读取的编辑被拒绝

编辑尚未读取过的文件会返回错误，要求先执行 `Read`。

文件内容 (`demo/unread.txt`)

```text
body
```

输入

```json
{
  "file_path": "/tmp/workspace/demo/unread.txt",
  "old_string": "body",
  "new_string": "other"
}
```

输出

```text
Error: edit requires reading "/tmp/workspace/demo/unread.txt" first
```

#### 外部改动后过期被拒绝

若文件自上次 `Read` 后被其他进程修改，`Edit` 会以过期为由拒绝写入。

文件内容 (`demo/stale.txt`)

```text
before
external
```

输入

```json
{
  "file_path": "/tmp/workspace/demo/stale.txt",
  "old_string": "before",
  "new_string": "after"
}
```

输出

```text
Error: cannot edit "/tmp/workspace/demo/stale.txt": file changed since it was read
```

### 文件编码

| 情况 | 上游 ZCode | DSH | 本预设 | 结论 |
| --- | --- | --- | --- | --- |
| 统一 LF/CRLF、混合行尾、参数含 CRLF、`replace_all`、无尾随换行 | 重新应用检测到的行尾风格 | 相同 | 相同 | 逐字节一致 |
| 行尾检测范围 | 全文件统计 CRLF 与 LF（`tool/handlers/edit.ts:648-662`） | 采样前 4,096 字节（`dsh-fs-local` `readForEdit`） | 继承 DSH 采样 | 仅在首 4,096 字节与全文件多数风格相反时出现差异 |
| Edit 上的 UTF-8 BOM | 保留 BOM（`efbbbf`） | 丢弃 BOM | 丢弃 BOM | 继承自 `dsh-fs-local` |
| UTF-16LE | 完整读写并保留 BOM | 作为二进制拒绝 | 作为二进制拒绝 | 不支持 UTF-16LE `Edit` |

- 编辑已有文件必须先有完整 `Read`；未挂载观察行时以 `FS_NOT_OBSERVED` 安全拒绝。
- 外部修改后的 `Edit` 会以过期失败，原文件不变。
- 被沙箱拒绝的 `Edit` 或 `Write` 不会改动原文件的 BOM 和 CRLF 字节。

### 证据范围

上游字节级编码对照基于 `zai-org/ZCode` 的 `fec975905a2abd4c07e35c40d51fa097a2258ec9` 提交（按处理顺序调用 `NodeFileSystemAdapter` 与编辑匹配/规范化逻辑）和 Node.js 24 本地文件系统下 DSH 0.2.2-rc.3 的 `dsh-fs-local`。本预设在 DSH 0.3.0-rc.2 上的授权与写入集成测试位于 `test/tools/editing.test.ts` 与 `test/tools/editing-entry.test.ts`（对应实现位于 `src/tools/read.ts` 与 `src/tools/write-edit.ts`）。行尾检测、BOM 处理与 UTF-16 二进制拒绝均委托给 `dsh-fs-local`。

## Bash

执行 Shell 命令（POSIX 用 bash，Windows 用 PowerShell），跨调用保留工作目录。每次调用都在新 Shell 中执行，不继承前一次的变量与函数。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `command` | string | 是 | 要执行的命令。 |
| `timeout` | number | 否 | 超时毫秒数，范围 1 到 600,000，默认 120,000。 |
| `description` | string | 否 | 简短描述命令用途。 |

工作目录通过退出时输出的 `__ZCODE_CWD__` 标记记录，并在下一次调用前恢复。Windows 下 PowerShell 转义安全处理 Unicode 单引号，并使 `$LASTEXITCODE` / `$?` 退出码语义与 Bash 保持一致。`searchMode: "bash"` 时前导脚本定义 `find()` 和 `grep()`（已安装 `rg` 时优先使用）。stdout 上限 30,000 字节，结构化元数据返回 `cwd`、`status`（`completed`、`failed`、`cancelled` 或 `spawn_error`）、`exitCode`、`signal` 与 `interrupted`。

### 示例

#### 简单命令

输出 `hello` 并以退出码 0 结束。

输入

```json
{
  "command": "printf \"hello\\n\""
}
```

输出

```text
hello
```

#### 工作目录跨调用保留

`cd demo` 成功后，下一次 `Bash` 调用执行 `pwd` 会打印 `/tmp/workspace/demo`。

输入

```json
{
  "command": "cd demo && pwd"
}
```

输出

```text
/tmp/workspace/demo
```

第二次调用：

```json
{
  "command": "pwd"
}
```

输出

```text
/tmp/workspace/demo
```

#### 搜索前导

在 Bash 搜索模式下，`grep` 输出匹配行，`find` 列出 `demo` 下的 TypeScript 文件路径。

文件内容 (`demo/nested/find-me.ts`)

```text
export const needle = 1
```

文件内容 (`demo/nested/other.ts`)

```text
nothing here
```

输入

```json
{
  "command": "grep -n needle demo/nested/find-me.ts; find demo -name \"*.ts\" | head -2"
}
```

输出

```text
1:export const needle = 1
demo/nested/other.ts
demo/nested/find-me.ts
```

#### 非零退出与 stderr

以退出码 3 结束的命令会在合并输出前加上 `Exit code 3`。

输入

```json
{
  "command": "printf \"out\\n\"; printf \"err\\n\" >&2; exit 3"
}
```

输出

```text
Exit code 3
out
err
```

#### 超时

100 ms 超时会终止运行 5 秒的命令并报告 `Command timed out after 0s`。

输入

```json
{ "command": "sleep 5", "timeout": 100 }
```

输出

```text
Command timed out after 0s
```

### 特殊情况

- 退出码 0 时直接返回干净的 stdout 与 stderr，不加退出脚注；非零退出前置 `Exit code N`，超时前置 `Command timed out after <duration>`，中止返回 `<error>Command was aborted before completion</error>`。
- 当 stdout 超限溢出时，只有在溢出文件中校验到完整标记的精确 UTF-8 字节偏移，才会剥离末尾残余标记，避免误删用户输出。

### 工作目录与 Shell 状态

| | DSH 原生 | 上游 ZCode | 本预设 |
| --- | --- | --- | --- |
| 跨 Bash 调用的工作目录 | 每次新建 Shell | 保留 cwd；变量与函数重置 | 通过退出时打印的 `__ZCODE_CWD__` 标记跨调用恢复 cwd |

## Glob

按 glob 模式匹配文件，`searchMode` 为 `tools` 时注册。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `pattern` | string | 是 | 用于匹配文件路径的 glob 模式。 |
| `path` | string | 否 | 搜索目录，默认当前工作目录。 |

最多返回 100 条匹配路径，按修改时间排序。

### 示例

#### 模式匹配

模式 `**/*.ts` 返回 `demo` 下两个 TypeScript 文件的相对路径。

文件内容 (`demo/nested/find-me.ts`)

```text
export const needle = 1
```

文件内容 (`demo/nested/other.ts`)

```text
nothing here
```

输入

```json
{
  "pattern": "**/*.ts",
  "path": "/tmp/workspace/demo"
}
```

输出

```text
nested/find-me.ts
nested/other.ts
```

### 特殊情况

- 结果上限为 100 条，按修改时间排序（同一时间戳的文件顺序可能并列）。

### 搜索面

上游 ZCode 在开启内嵌搜索且 Bash 可用时隐藏 `Glob` 和 `Grep`。[工具注册](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/runtime/methods/embedded-search-branch.ts) · [Shell 方言](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/embedded-search/shell.ts)

| | DSH 原生 | 上游 ZCode | 本预设 |
| --- | --- | --- | --- |
| Glob 与 Grep 可见性 | 优先使用独立 read/glob/grep | Bash 搜索可用时内嵌搜索分支隐藏 `Glob`/`Grep` | `searchMode: "bash"`（默认）隐藏；`searchMode: "tools"` 注册 |
| 搜索后端 | 系统工具 | 优先捆绑的 `bfs`/`ugrep` 加 `rg` 和系统回退 | 系统 `find` 与 `rg`/`grep`，不捆绑二进制文件 |

## Grep

用正则表达式搜索文件内容，`searchMode` 为 `tools` 时注册。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `pattern` | string | 是 | 正则表达式模式。 |
| `path` | string | 否 | 搜索的文件或目录，默认当前工作目录。 |
| `glob` | string | 否 | 用于过滤文件的 glob 模式。 |
| `output_mode` | string | 否 | `content`、`files_with_matches` 或 `count`，默认 `files_with_matches`。 |
| `-i` | boolean | 否 | 忽略大小写。 |
| `-A` | number | 否 | `content` 模式下匹配后的上下文行数。 |
| `-B` | number | 否 | `content` 模式下匹配前的上下文行数。 |
| `-C` | number | 否 | `content` 模式下匹配前后的上下文行数。 |
| `context` | number | 否 | `-C` 的别名（优先于 `-C`；`-A`/`-B` 覆盖各自一侧）。 |
| `-n` | boolean | 否 | `content` 模式下显示行号，默认 `true`。 |
| `-o` | boolean | 否 | `content` 模式下仅输出匹配子串。 |
| `type` | string | 否 | ripgrep 文件类型过滤（如 `ts`、`py`、`rust`）。 |
| `multiline` | boolean | 否 | 开启跨行点号匹配（`-U --multiline-dotall`）。 |
| `head_limit` | number | 否 | 默认 250，传 `0` 表示不限制条数。 |
| `offset` | number | 否 | 在应用 `head_limit` 前跳过的条数。 |

底层基于 ripgrep（`rg`）。返回模型的输出上限为 20,000 个 UTF-8 字节（`\n… output truncated`），非法参数、启动失败或无效正则都会显式传回错误。

### 示例

#### 内容匹配

在 `content` 模式下搜索 `needle`，返回文件路径、行号与匹配行。

文件内容 (`demo/nested/find-me.ts`)

```text
export const needle = 1
```

输入

```json
{
  "pattern": "needle",
  "path": "/tmp/workspace/demo",
  "output_mode": "content"
}
```

输出

```text
/tmp/workspace/demo/nested/find-me.ts:1:export const needle = 1
```

#### Glob 过滤

指定 `glob: "*.ts"` 后，`Grep` 返回相对于搜索目录 `path`（`/tmp/workspace/demo`）的匹配 TypeScript 文件路径。

文件内容 (`demo/nested/find-me.ts`)

```text
export const needle = 1
```

输入

```json
{
  "pattern": "needle",
  "path": "/tmp/workspace/demo",
  "glob": "*.ts"
}
```

输出

```text
nested/find-me.ts
```

### 特殊情况

- 路径风格由 `output_mode` 决定：`content` 模式返回绝对路径，`files_with_matches` 与 `count` 返回相对于 `path`（省略 `path` 时为当前工作目录）的路径。
