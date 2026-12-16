/**
 * Prove the Bash row's session model: the working directory carries across
 * calls, and nothing else does.
 *
 * Each call is a fresh `bash --noprofile --norc`, so an exported variable or a
 * shell function must be gone by the next call. The directory survives through
 * the working-directory service, not through a live shell.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { toolHost } from '../fixtures/tool-host.ts'

const isWin = process.platform === 'win32'

await test('the working directory persists while shell variables and functions do not', async t => {
  const { call, workspace } = await toolHost(t)
  await mkdir(join(workspace, 'sub'), { recursive: true })

  const moved = await call('Bash', { command: isWin ? 'Set-Location sub; (Get-Location).ProviderPath' : 'cd sub && pwd' })
  assert.equal(moved.status, 'completed')
  assert.equal(moved.stdout.trim(), join(workspace, 'sub'))

  const stayed = await call('Bash', { command: isWin ? '(Get-Location).ProviderPath' : 'pwd' })
  assert.equal(stayed.stdout.trim(), join(workspace, 'sub'), 'the next call starts where the last one ended')

  await call('Bash', { command: isWin ? "$env:ZCODE_PROBE='carried'" : 'export ZCODE_PROBE=carried' })
  const env = await call('Bash', { command: isWin ? "[Console]::Out.Write($(if ($env:ZCODE_PROBE) { $env:ZCODE_PROBE } else { 'unset' }))" : 'printf "%s" "${ZCODE_PROBE-unset}"' })
  assert.equal(env.stdout, 'unset', 'exports do not survive the call')

  await call('Bash', { command: isWin ? "function zcode_fixture { [Console]::Out.Write('carried') }; zcode_fixture" : 'zcode_fixture() { printf carried; }; zcode_fixture' })
  const fn = await call('Bash', { command: isWin ? "if (Get-Command zcode_fixture -ErrorAction SilentlyContinue) { zcode_fixture } else { [Console]::Out.Write('missing') }" : 'zcode_fixture 2>/dev/null || printf missing' })
  assert.equal(fn.stdout, 'missing', 'shell functions do not survive the call')
})

await test('percent signs survive the shell wrapper', async t => {
  const { call } = await toolHost(t)
  const result = await call('Bash', { command: isWin ? "[Console]::Out.Write(\"100%`n\")" : "printf '100%%\\n'" })
  assert.equal(result.stdout, '100%\n', 'the command reaches the shell unbaked')
})

await test('a truncated capture still recovers the working directory', async t => {
  const { call, workspace } = await toolHost(t)
  await mkdir(join(workspace, 'deep'), { recursive: true })
  const noisy = await call('Bash', {
    command: isWin
      ? "1..4000 | ForEach-Object { [Console]::Out.WriteLine(\"line-$_-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\") }; Set-Location deep"
      : `for i in $(seq 1 4000); do printf 'line-%s-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n' "$i"; done; cd deep`,
  })
  assert.equal(noisy.status, 'completed')
  assert.equal(noisy.stdoutTruncated, true, 'the output exceeded the capture budget')
  const after = await call('Bash', { command: isWin ? '(Get-Location).ProviderPath' : 'pwd' })
  assert.equal(after.stdout.trim(), join(workspace, 'deep'), 'the marker survives a spilled capture')
})

await test('the timeout settles the call as cancelled and kills the command', async t => {
  const { call } = await toolHost(t)
  const started = Date.now()
  const result = await call('Bash', { command: isWin ? 'Start-Sleep -Seconds 5' : 'sleep 5', timeout: 100 })
  assert.equal(result.status, 'cancelled')
  assert.equal(result.interrupted, true)
  assert.ok(Date.now() - started < 4000, 'the command did not run to completion')
})

await test('a non-zero exit is reported with its code and stderr', async t => {
  const { call } = await toolHost(t)
  const failed = await call('Bash', {
    command: isWin
      ? "[Console]::Out.Write('out'); [Console]::Error.Write('err'); exit 3"
      : 'printf out; printf err >&2; exit 3',
  })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.exitCode, 3)
  assert.equal(failed.interrupted, false)
  assert.equal(failed.stdout, 'out')
  assert.equal(failed.stderr, 'err')
})

await test('Bash search mode exposes grep without Glob and Grep tools', async t => {
  const { call, workspace, stepNames } = await toolHost(t, { searchMode: 'bash' })
  const file = join(workspace, 'search.txt')
  await call('Write', { file_path: file, content: 'needle\nhay\n' })
  assert.deepEqual(await stepNames(), ['Bash', 'Edit', 'Read', 'Write'])

  const grep = await call('Bash', { command: 'grep -n needle search.txt' })
  assert.equal(grep.status, 'completed')
  assert.match(grep.stdout, /needle/u)

  if (!isWin) {
    const find = await call('Bash', { command: 'find . -name "search.txt"' })
    assert.match(find.stdout, /search\.txt/u)
  }
})

await test('exit semantics match Bash for native failures, recovered commands, cmdlets and throws', async t => {
  const { call } = await toolHost(t)
  const nodeBin = JSON.stringify(process.execPath)

  const nativeFail = await call('Bash', {
    command: isWin ? `& ${nodeBin} -e "process.exit(7)"` : `${nodeBin} -e "process.exit(7)"`,
  })
  assert.equal(nativeFail.status, 'failed')
  assert.equal(nativeFail.exitCode, 7)

  const recovered = await call('Bash', {
    command: isWin
      ? `& ${nodeBin} -e "process.exit(7)"; Write-Output 'recovered'`
      : `${nodeBin} -e "process.exit(7)"; printf 'recovered\\n'`,
  })
  assert.equal(recovered.status, 'completed')
  assert.equal(recovered.exitCode, 0)
  assert.match(recovered.stdout, /recovered/u)

  if (isWin) {
    const cmdletFail = await call('Bash', { command: 'Get-Item -LiteralPath "C:\\nonexistent-zcode-path-xyz"' })
    assert.equal(cmdletFail.status, 'failed')
    assert.notEqual(cmdletFail.exitCode, 0)

    const thrown = await call('Bash', { command: 'throw "boom"' })
    assert.equal(thrown.status, 'failed')
    assert.notEqual(thrown.exitCode, 0)

    // Embedded grep in bash search mode must report non-zero on no-match (1),
    // invalid regex (2), and missing rg (127), and recover after a succeeding command.
    const noMatch = await call('Bash', { command: 'grep "ZZZ_NO_MATCH_999" (Join-Path $env:WINDIR "win.ini")' })
    assert.equal(noMatch.status, 'failed')
    assert.equal(noMatch.exitCode, 1)

    const badRegex = await call('Bash', { command: 'grep "[unclosed" (Join-Path $env:WINDIR "win.ini")' })
    assert.equal(badRegex.status, 'failed')
    assert.equal(badRegex.exitCode, 2)

    const grepRecovered = await call('Bash', { command: 'grep "ZZZ_NO_MATCH_999" (Join-Path $env:WINDIR "win.ini"); Write-Output "ok"' })
    assert.equal(grepRecovered.status, 'completed')
    assert.equal(grepRecovered.exitCode, 0)

    // Exercise the actual embeddedPwshSearchPrelude() missing-rg path by
    // temporarily removing directories containing rg.exe from PATH.
    const origPath = process.env.PATH ?? ''
    const { existsSync } = await import('node:fs')
    const { join: pathJoin } = await import('node:path')
    const pathWithoutRg = origPath
      .split(';')
      .filter((dir) => dir && !existsSync(pathJoin(dir, 'rg.exe')))
      .join(';')
    process.env.PATH = pathWithoutRg
    try {
      const missingRg = await call('Bash', { command: 'grep foo' })
      assert.equal(missingRg.status, 'failed')
      assert.equal(missingRg.exitCode, 127)
      assert.match(missingRg.stderr, /ripgrep \(rg\) is required/u)
    } finally {
      process.env.PATH = origPath
    }
  }
})

await test('an aborted call settles as cancelled', async t => {
  const { host, agent } = await toolHost(t)
  const tool = host.tools.get('Bash', agent)
  const controller = new AbortController()
  const running = tool.execute({ command: isWin ? 'Start-Sleep -Seconds 30' : 'sleep 30' }, {
    callId: 'cancel-me',
    name: 'Bash',
    arguments: {},
    signal: controller.signal,
    agent,
  })
  await new Promise(resolve => setTimeout(resolve, 150))
  controller.abort()
  const result = await running
  assert.equal(result.interrupted, true)
  assert.equal(result.status, 'cancelled')
})

await test('an empty command is refused before a process starts', async t => {
  const { call } = await toolHost(t)
  await assert.rejects(call('Bash', { command: '   ' }), /command must be non-empty/u)
})

await test('stripTrailingCwdMarker removes split per-call markers while preserving user output', async () => {
  const { stripTrailingCwdMarker } = await import('../../src/tools/index.ts')
  const marker = '__ZCODE_CWD__12345678-1234-1234-1234-123456789abc:'
  assert.equal(stripTrailingCwdMarker(`hello\n${marker}/work/sub\n`, marker), 'hello')
  assert.equal(stripTrailingCwdMarker(`hello\r\n${marker.slice(0, 20)}`, marker), 'hello')
  assert.equal(stripTrailingCwdMarker('hello\n__ZCO', marker), 'hello')
  assert.equal(stripTrailingCwdMarker('hello\n', marker), 'hello\n')
  const userLogs = 'Log header\n__ZCODE_CWD__example\nImportant diagnostic'
  assert.equal(stripTrailingCwdMarker(userLogs, marker), userLogs)
})
