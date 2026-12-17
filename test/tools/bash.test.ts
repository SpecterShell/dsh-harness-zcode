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

await test('stripTrailingCwdMarker uses exact spill byte-offset provenance and rejects repeated-context and zero-overlap false positives', async () => {
  const { stripTrailingCwdMarker } = await import('../../src/tools/index.ts')
  const marker = '__ZCODE_CWD__12345678-1234-1234-1234-123456789abc:'
  assert.equal(stripTrailingCwdMarker(`hello\n${marker}/work/sub\0\n`, marker), 'hello')

  // Exact byte-offset provenance with trailing CR and multibyte UTF-8 prefix strips ONLY the
  // wrapper-owned `\n` + split marker, preserving user-owned `\r` verbatim!
  const crlfPrefix = '你好hello\r'
  const crlfOffset = Buffer.byteLength(crlfPrefix, 'utf8') // byte offset of '\n'
  assert.equal(
    stripTrailingCwdMarker(`${crlfPrefix}\n${marker.slice(0, 20)}`, marker, { markerByteOffset: crlfOffset }),
    '你好hello\r',
  )
  const lfOffset = Buffer.byteLength('hello', 'utf8')
  assert.equal(
    stripTrailingCwdMarker('hello\n__ZCO', marker, { markerByteOffset: lfOffset }),
    'hello',
  )

  // Repeated log lines sharing an identical 32+ char suffix before a legitimate `\n__ZCODE_CWD__`
  // must NOT be stripped when the genuine marker sits at a later byte offset in the spill.
  const repeatedLine = '2026-12-17 INFO repeated-log-entry-0123456789abcdef'
  const fakeStdout = `${repeatedLine}\n__ZCODE_CWD__`
  const laterMarkerOffset = Buffer.byteLength(`${fakeStdout}\n${repeatedLine}`, 'utf8')
  assert.equal(
    stripTrailingCwdMarker(fakeStdout, marker, { markerByteOffset: laterMarkerOffset }),
    fakeStdout,
    'repeated-context output ending in __ZCODE_CWD__ must be preserved when byte offset differs',
  )

  // Zero-overlap case (`\n__ZCODE_CWD__` at byte 0 while genuine marker is later) must NOT be stripped.
  assert.equal(
    stripTrailingCwdMarker('\n__ZCODE_CWD__', marker, { markerByteOffset: 4096 }),
    '\n__ZCODE_CWD__',
    'zero-overlap leading __ZCODE_CWD__ must be preserved when marker is at a later offset',
  )
  // Conversely, when the genuine marker IS at byte 0 (command produced no stdout before marker), it IS stripped.
  assert.equal(
    stripTrailingCwdMarker('\n__ZCODE_CWD__', marker, { markerByteOffset: 0 }),
    '',
  )

  // Without spill provenance, legitimate output ending in `\n__ZCODE_CWD__` is preserved untouched.
  assert.equal(stripTrailingCwdMarker('hello\n__ZCODE_CWD__', marker), 'hello\n__ZCODE_CWD__')
  assert.equal(stripTrailingCwdMarker('hello\n', marker), 'hello\n')
  const userLogs = 'Log header\n__ZCODE_CWD__example\nImportant diagnostic'
  assert.equal(stripTrailingCwdMarker(userLogs, marker), userLogs)

  // Round 3 P2-04: Bare full UUID token, UUID + partial path without terminator, and empty cwd payload
  // MUST NOT be stripped without validated exact-offset spill provenance!
  assert.equal(stripTrailingCwdMarker(`payload\n${marker}`, marker), `payload\n${marker}`)
  assert.equal(stripTrailingCwdMarker(`payload\n${marker}/partial`, marker), `payload\n${marker}/partial`)
  assert.equal(stripTrailingCwdMarker(`payload\n${marker}\n`, marker), `payload\n${marker}\n`)
  assert.equal(stripTrailingCwdMarker(`payload\n${marker}\0`, marker, undefined, true), `payload\n${marker}\0`)
  // With validated exact-offset provenance (matching byte offset of `\n`), partial head-truncated full token
  // AND even a 1-byte leading `\n` boundary ARE stripped (Round 4 P2-02):
  const exactOff = Buffer.byteLength('payload', 'utf8')
  assert.equal(stripTrailingCwdMarker(`payload\n${marker}/partial`, marker, { markerByteOffset: exactOff }), 'payload')
  assert.equal(stripTrailingCwdMarker('payload\n', marker, { markerByteOffset: exactOff }, true), 'payload')
  assert.equal(stripTrailingCwdMarker('payload\r\n', marker, { markerByteOffset: exactOff + 1 }, false), 'payload\r')
  assert.equal(stripTrailingCwdMarker('payload\n', marker, undefined, true), 'payload\n')
  // With mismatched provenance offset, partial full token is preserved untouched:
  assert.equal(stripTrailingCwdMarker(`payload\n${marker}/partial`, marker, { markerByteOffset: exactOff + 100 }), `payload\n${marker}/partial`)
  // Round 4 P2-08 & Round 10/12: Complete NUL-terminated marker records preserve trailing
  // diagnostic text AND any user-owned trailing CR/CRLF for BOTH bash and pwsh dialects.
  assert.equal(
    stripTrailingCwdMarker(`payload\n${marker}/work\0late diagnostic`, marker, undefined, true),
    'payloadlate diagnostic',
  )
  assert.equal(
    stripTrailingCwdMarker(`payload\n${marker}C:\\work\0\r\nlate diagnostic`, marker, undefined, false),
    'payloadlate diagnostic',
  )
  for (const userOut of ['progress', 'progress\r', 'progress\r\r', 'progress\r\n']) {
    assert.equal(
      stripTrailingCwdMarker(`${userOut}\n${marker}C:\\work\0\r\n`, marker, undefined, false),
      userOut,
      `pwsh marker stripping preserves exact user stdout: ${JSON.stringify(userOut)}`,
    )
    const userOff = Buffer.byteLength(userOut, 'utf8')
    assert.equal(
      stripTrailingCwdMarker(`${userOut}\n${marker.slice(0, 14)}`, marker, { markerByteOffset: userOff }, false),
      userOut,
      `pwsh spill-proven partial marker stripping preserves exact user stdout: ${JSON.stringify(userOut)}`,
    )
  }
  assert.equal(
    stripTrailingCwdMarker(`payload\n${marker}/work/line1\nline2\r\0\nlate`, marker, undefined, false),
    'payloadlate',
    'Round 10 R10-P2-01: NUL-terminated pwsh record strips embedded LF/CR path cleanly',
  )
  assert.equal(
    stripTrailingCwdMarker(`payload\r\n${marker}C:\\work\r\n`, marker, undefined, false),
    `payload\r\n${marker}C:\\work\r\n`,
    'Round 10 R10-P2-01: bare CRLF without NUL does not terminate pwsh marker record',
  )
  // Round 9 R9-P2-02: Replacement-decoded U+FFFD prefix MUST NOT trigger partial-marker stripping
  // unless exact raw prefix bytes match, while ordinary multibyte UTF-8 and verified literal U+FFFD work!
  assert.equal(
    stripTrailingCwdMarker('\uFFFD\n', marker, { markerByteOffset: 3 }, true),
    '\uFFFD\n',
    'Round 9 R9-P2-02: unverified U+FFFD prefix must not strip legitimate trailing newline',
  )
  assert.equal(
    stripTrailingCwdMarker('\uFFFD\n', marker, { markerByteOffset: 3, rawPrefixBytes: Buffer.from([0xff, 0x0a, 0x78]) }, true),
    '\uFFFD\n',
    'Round 9 R9-P2-02: mismatched raw bytes behind U+FFFD preserve legitimate newline verbatim',
  )
  assert.equal(
    stripTrailingCwdMarker('\uFFFD\n', marker, { markerByteOffset: 3, rawPrefixBytes: Buffer.from('\uFFFD', 'utf8') }, true),
    '\uFFFD',
    'Round 9 R9-P2-02: verified genuine literal U+FFFD strips partial marker while keeping literal U+FFFD intact',
  )
  const mbPrefix = '你好🚀'
  assert.equal(
    stripTrailingCwdMarker(`${mbPrefix}\n${marker.slice(0, 12)}`, marker, { markerByteOffset: Buffer.byteLength(mbPrefix, 'utf8') }, true),
    mbPrefix,
    'Round 9 R9-P2-02: ordinary multibyte UTF-8 prefix still strips partial marker cleanly',
  )
})

await test('P2-04/P2-05/P2-06: Bash rejects incomplete spill provenance, preserves POSIX trailing-space cwd, and strips complete marker on timeout/abort without mutating cwd', async (t) => {
  const { writeFile } = await import('node:fs/promises')
  const { native, mount, mountSessions, createSession, temporary } = await import('../fixtures/native-host.ts')
  const tools = await import('../../src/tools/index.ts')

  // P2-05 / Round 4 P2-03: POSIX sibling directories differing by trailing space, embedded newline,
  // or terminal CR preserve exact directory names across Bash calls (including spilled stdout).
  if (!isWin) {
    const { call, workspace } = await toolHost(t)
    await mkdir(join(workspace, 'example'), { recursive: true })
    await mkdir(join(workspace, 'example '), { recursive: true })
    await mkdir(join(workspace, 'example\nsuffix'), { recursive: true })
    await mkdir(join(workspace, 'example\r'), { recursive: true })
    const moved = await call('Bash', { command: "cd 'example ' && printf '%s' \"$PWD\"" })
    assert.equal(moved.status, 'completed')
    assert.equal(moved.stdout, join(workspace, 'example '))
    const stayed = await call('Bash', { command: 'printf "%s" "$PWD"' })
    assert.equal(stayed.stdout, join(workspace, 'example '), 'P2-05: trailing space in POSIX directory name must be preserved')

    const movedNl = await call('Bash', { command: "cd $'../example\\nsuffix' && printf '%s' \"$PWD\"" })
    assert.equal(movedNl.status, 'completed')
    assert.equal(movedNl.stdout, join(workspace, 'example\nsuffix'))
    const stayedNl = await call('Bash', { command: 'printf "%s" "$PWD"' })
    assert.equal(stayedNl.stdout, join(workspace, 'example\nsuffix'), 'Round 3 P2-05: embedded newline in POSIX directory name must be preserved')

    // Round 4 P2-03 / Round 5 P2-07: terminal CR directory (`example\r`) both inline and spilled.
    // First return to `workspace` in a separate call so the spilled call genuinely transitions cwd!
    const movedCr = await call('Bash', { command: "cd $'../example\\r' && printf '%s' \"$PWD\"" })
    assert.equal(movedCr.status, 'completed')
    assert.equal(movedCr.stdout, join(workspace, 'example\r'))
    assert.equal(movedCr.cwd, join(workspace, 'example\r'))
    const stayedCr = await call('Bash', { command: 'printf "%s" "$PWD"' })
    assert.equal(stayedCr.stdout, join(workspace, 'example\r'), 'Round 4 P2-03: terminal CR in POSIX directory name must be preserved')
    const backHome = await call('Bash', { command: 'cd .. && printf "%s" "$PWD"' })
    assert.equal(backHome.cwd, workspace)
    const spilledCr = await call('Bash', { command: "cd $'example\\r' && head -c 35000 /dev/zero | tr '\\0' 'x'" })
    assert.equal(spilledCr.status, 'completed')
    assert.equal(spilledCr.stdoutTruncated, true, 'Round 5 P2-07: spilled call must genuinely truncate stdout')
    assert.equal(spilledCr.cwd, join(workspace, 'example\r'), 'Round 5 P2-07: spilled stdout transitions cwd to terminal CR POSIX dir')
    const afterSpillCr = await call('Bash', { command: 'printf "%s" "$PWD"' })
    assert.equal(afterSpillCr.stdout, join(workspace, 'example\r'), 'Round 5 P2-07: subsequent Bash call runs inside recovered terminal CR dir')

    // Round 10 R10-P2-02: Mutating or unsetting `$PWD` inside a Bash command MUST NOT spoof
    // persisted cwd (inline OR spilled); EXIT trap validates `$PWD -ef .` and falls back to `builtin pwd -P`!
    const realSub = join(workspace, 'real-pwd-sub')
    const spoofDir = join(workspace, 'spoof-pwd-dir')
    await mkdir(realSub, { recursive: true })
    await mkdir(spoofDir, { recursive: true })
    await call('Bash', { command: `cd '${workspace}'` })
    const spoofedInline = await call('Bash', { command: `cd '${realSub}' && PWD='${spoofDir}' && printf 'ok'` })
    assert.equal(spoofedInline.status, 'completed')
    assert.equal(spoofedInline.cwd, realSub, 'Round 10 R10-P2-02: mutated $PWD must not spoof inline cwd')
    const checkAfterSpoofInline = await call('Bash', { command: 'pwd -P' })
    assert.equal(checkAfterSpoofInline.stdout.trim(), realSub)

    await call('Bash', { command: `cd '${workspace}'` })
    const spoofedSpill = await call('Bash', {
      command: `cd '${realSub}' && PWD='${spoofDir}' && head -c 35000 /dev/zero | tr '\\0' 'p'`,
    })
    assert.equal(spoofedSpill.status, 'completed')
    assert.equal(spoofedSpill.stdoutTruncated, true)
    assert.equal(spoofedSpill.cwd, realSub, 'Round 10 R10-P2-02: mutated $PWD must not spoof spilled cwd')
    const checkAfterSpoofSpill = await call('Bash', { command: 'pwd -P' })
    assert.equal(checkAfterSpoofSpill.stdout.trim(), realSub)

    // Round 11 R11-P2-01: When `$PWD` is unset AND `builtin pwd -P` fails (`enable -n pwd`),
    // the fallback MUST NOT emit a fabricated `"x"` sentinel pathname (inline OR spilled),
    // even when a sibling directory literally named `x` exists!
    const siblingX = join(workspace, 'x')
    await mkdir(siblingX, { recursive: true })
    await call('Bash', { command: `cd '${workspace}'` })
    const failedPwdInline = await call('Bash', { command: "unset PWD; enable -n pwd; printf 'ok-inline'" })
    assert.equal(failedPwdInline.status, 'completed')
    assert.equal(failedPwdInline.exitCode, 0)
    assert.equal(failedPwdInline.stdout, 'ok-inline')
    assert.equal(failedPwdInline.stderr, '', 'failed internal cwd discovery must not pollute user stderr')
    assert.equal(failedPwdInline.cwd, workspace, 'Round 11 R11-P2-01: failed pwd fallback preserves last confirmed cwd inline')
    const afterFailedPwdInline = await call('Bash', { command: 'pwd -P' })
    assert.equal(afterFailedPwdInline.stdout.trim(), workspace)

    const failedPwdSpill = await call('Bash', {
      command: "unset PWD; enable -n pwd; head -c 35000 /dev/zero | tr '\\0' 'q'",
    })
    assert.equal(failedPwdSpill.status, 'completed')
    assert.equal(failedPwdSpill.exitCode, 0)
    assert.equal(failedPwdSpill.stdoutTruncated, true)
    assert.equal(failedPwdSpill.cwd, workspace, 'Round 11 R11-P2-01: failed pwd fallback preserves last confirmed cwd when spilled')
    const afterFailedPwdSpill = await call('Bash', { command: 'pwd -P' })
    assert.equal(afterFailedPwdSpill.stdout.trim(), workspace)
  }

  // Round 4 P1-03 / Round 5 P2-05: Failed Bash commands (exitCode !== 0) MUST NOT persist `cd` changes
  // (both inline and spilled), verifying both structured cwd AND actual subsequent shell output!
  {
    const { call, workspace } = await toolHost(t)
    const subDir = join(workspace, 'fail-sub')
    await mkdir(subDir, { recursive: true })
    const failCmd = isWin ? 'Set-Location fail-sub; Write-Output before-fail; exit 1' : 'cd fail-sub && echo before-fail && exit 1'
    const failed = await call('Bash', { command: failCmd })
    assert.equal(failed.status, 'failed')
    assert.equal(failed.exitCode, 1)
    assert.equal(failed.cwd, workspace, 'Round 4 P1-03: failed command must not report changed cwd')
    assert.doesNotMatch(failed.stdout, /__ZCODE_CWD__/u, 'Round 4 P1-03: marker is stripped even on failed command')
    assert.match(failed.stdout, /before-fail/)
    const pwdCmd = isWin ? '(Get-Location).Path' : 'pwd'
    const nextAfterFail = await call('Bash', { command: pwdCmd })
    assert.equal(nextAfterFail.cwd, workspace, 'Round 4 P1-03: subsequent call remains in original cwd after failed cd')
    assert.equal(nextAfterFail.stdout.trim(), workspace, 'Round 5 P2-05: actual shell pwd output confirms original workspace')

    // Spilled-output failing command variant
    const spillFailCmd = isWin
      ? "Set-Location fail-sub; Write-Output ('s' * 35000); exit 2"
      : "cd fail-sub && head -c 35000 /dev/zero | tr '\\0' 's' && exit 2"
    const spillFailed = await call('Bash', { command: spillFailCmd })
    assert.equal(spillFailed.status, 'failed')
    assert.equal(spillFailed.exitCode, 2)
    assert.equal(spillFailed.stdoutTruncated, true, 'Round 5 P2-05: spilled failure actually exercises stdout truncation')
    assert.equal(spillFailed.cwd, workspace, 'Round 4 P1-03: spilled failed command must not persist cwd')
    assert.doesNotMatch(spillFailed.stdout, /__ZCODE_CWD__/u)
    const nextAfterSpillFail = await call('Bash', { command: pwdCmd })
    assert.equal(nextAfterSpillFail.cwd, workspace)
    assert.equal(nextAfterSpillFail.stdout.trim(), workspace, 'Round 5 P2-05: actual shell pwd confirms spilled failure did not mutate cwd')
  }

  // P2-04 & P2-06: Exercise Bash tool against mocked shell outcomes for incomplete spill records
  // and interrupted (timeout/abort) executions containing a complete per-call marker.
  const { Context } = await native('cordis')
  const { ToolsService } = await native('dsh-tools')
  const { SystemPrompt } = await native('dsh-system-prompt')
  const { SessionProjectionRegistry } = await native('dsh-session-projection')
  const { LocalFileSystem } = await native('dsh-fs-local')
  const { WorkingDirectoryService } = await native('dsh-working-directory')
  const { SandboxPolicyService } = await native('dsh-sandbox-policy')
  const { LocalSandboxProvider } = await native('dsh-sandbox-local')

  const workspace = await temporary(t)
  const host = new Context() as any
  t.after(() => host.fiber.dispose())
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await mount(host, SystemPrompt, { includeHarnessIdentity: false })
  await mount(host, LocalFileSystem, { cwd: workspace })
  await mount(host, WorkingDirectoryService, { defaultDirectory: workspace })
  await mount(host, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  await mount(host, LocalSandboxProvider)
  await mount(host, ToolsService)
  await mount(host, await native('dsh-tool-registry-native'))

  let nextOutcome: (command: string) => Promise<Record<string, unknown>> = async () => ({})
  host.provide('shell', {
    program: { dialect: 'bash', executable: '/bin/bash' },
    resolve: (req: unknown) => req,
    execute: async (spec: { command: string }) => ({
      result: () => nextOutcome(spec.command),
    }),
  })
  await mount(host, tools)

  const session = await createSession(host, undefined, { meta: { cwd: workspace } })
  session.append('working-directory/change', { cwd: workspace })
  const agent = { id: session.id, session, options: {}, ctx: { fiber: { assertActive() {} } } }
  const bashTool = host.tools.get('Bash', agent)
  const runBash = () =>
    bashTool.execute({ command: 'echo test' }, {
      callId: 'bash-r2',
      name: 'Bash',
      arguments: { command: 'echo test' },
      signal: new AbortController().signal,
      agent,
    })

  const extractMarkerFromCommand = (command: string): string => {
    const m = /(__ZCODE_CWD__[0-9a-f-]+:)/u.exec(command)
    assert.ok(m, 'Bash wrapper includes per-call cwd marker')
    return m[1]!
  }

  // P2-04: Empty spill, incomplete spill (missing cwd/terminator), unreadable spill, AND bare full UUID token
  // in stdout MUST NOT grant provenance or strip unvalidated marker suffixes.
  const emptySpill = join(workspace, 'empty.spill')
  await writeFile(emptySpill, '', 'utf8')
  const incompleteSpill = join(workspace, 'incomplete.spill')
  const missingSpill = join(workspace, 'does-not-exist.spill')

  for (const [label, setupSpill, useFullToken] of [
    ['empty spill', async () => emptySpill, false],
    ['incomplete marker spill', async (marker: string) => {
      await writeFile(incompleteSpill, `payload\n${marker}`, 'utf8')
      return incompleteSpill
    }, false],
    ['bare full UUID token with incomplete spill', async (marker: string) => {
      await writeFile(incompleteSpill, `payload\n${marker}/partial-no-nul`, 'utf8')
      return incompleteSpill
    }, true],
    ['unreadable missing spill', async () => missingSpill, false],
  ] as const) {
    let expectedOut = 'payload\n__ZCODE_CWD__'
    nextOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      const spillPath = await setupSpill(marker)
      const rawOut = useFullToken ? `payload\n${marker}/partial-no-nul` : 'payload\n__ZCODE_CWD__'
      expectedOut = rawOut
      return {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: { text: rawOut, truncated: true, spillPath },
        stderr: { text: '', truncated: false },
      }
    }
    const res = await runBash()
    assert.equal(
      res.stdout,
      `${expectedOut}\n… output truncated`,
      `P2-04 (${label}): invalid spill must not authorize marker stripping`,
    )
    assert.equal(await host.workingDirectory.ensure(agent), workspace)
  }

  // P2-06: Timeout and cancellation containing a complete NUL-terminated per-call marker MUST strip
  // the marker from stdout while refusing to persist the cwd change.
  const otherDir = join(workspace, 'should-not-persist')
  await mkdir(otherDir, { recursive: true })
  for (const mode of ['timeout', 'abort'] as const) {
    nextOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      return {
        exitCode: null,
        timedOut: mode === 'timeout',
        aborted: mode === 'abort',
        stdout: { text: `partial output\n${marker}${otherDir}\0`, truncated: false },
        stderr: { text: '', truncated: false },
      }
    }
    const res = await runBash()
    assert.equal(res.status, 'cancelled')
    assert.equal(res.interrupted, true)
    assert.equal(res.stdout, 'partial output', `P2-06 (${mode}): complete per-call marker must be stripped unconditionally`)
    assert.equal(await host.workingDirectory.ensure(agent), workspace, `P2-06 (${mode}): interrupted call must not persist cwd`)
  }

  // Both `bash` (NUL-terminated) and `pwsh` (NUL + CRLF-terminated) emit a single wrapper-owned `\n` before the marker!
  for (const dialect of ['bash', 'pwsh'] as const) {
    const isPwshDialect = dialect === 'pwsh'
    const nl = '\n'
    const term = isPwshDialect ? '\0\r\n' : '\0'

    const dHost = new Context() as any
    t.after(() => dHost.fiber.dispose())
    await mountSessions(dHost)
    await mount(dHost, SessionProjectionRegistry)
    await mount(dHost, SystemPrompt, { includeHarnessIdentity: false })
    await mount(dHost, LocalFileSystem, { cwd: workspace })
    await mount(dHost, WorkingDirectoryService, { defaultDirectory: workspace })
    await mount(dHost, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
    await mount(dHost, LocalSandboxProvider)
    await mount(dHost, ToolsService)
    await mount(dHost, await native('dsh-tool-registry-native'))

    let dOutcome: (command: string) => Promise<Record<string, unknown>> = async () => ({})
    dHost.provide('shell', {
      program: { dialect, executable: isPwshDialect ? 'pwsh' : '/bin/bash' },
      resolve: (req: unknown) => req,
      execute: async (spec: { command: string }) => ({
        result: () => dOutcome(spec.command),
      }),
    })
    await mount(dHost, tools)

    const dSession = await createSession(dHost, undefined, { meta: { cwd: workspace } })
    dSession.append('working-directory/change', { cwd: workspace })
    const dAgent = { id: dSession.id, session: dSession, options: {}, ctx: { fiber: { assertActive() {} } } }
    const dBash = dHost.tools.get('Bash', dAgent)
    const runD = () =>
      dBash.execute({ command: 'echo test' }, {
        callId: `bash-${dialect}`,
        name: 'Bash',
        arguments: { command: 'echo test' },
        signal: new AbortController().signal,
        agent: dAgent,
      })

    const destA = join(workspace, `dest-a-${dialect}`)
    const destB = join(workspace, `dest-b-${dialect}`)
    await mkdir(destA, { recursive: true })
    await mkdir(destB, { recursive: true })
    const spillFile = join(workspace, `valid-${dialect}.spill`)

    // (1) Exit 0 with valid spill + partial randomized UUID prefix (`marker.slice(0, 20)`)
    //     -> strips partial randomized marker AND persists destA (Round 6 R6-P3-02)!
    dOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      await writeFile(spillFile, `ok-uuid${nl}${marker}${destA}${term}`, 'utf8')
      return {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: { text: `ok-uuid${nl}${marker.slice(0, 20)}`, truncated: true, spillPath: spillFile },
        stderr: { text: '', truncated: false },
      }
    }
    const rPartialUuid = await runD()
    assert.equal(rPartialUuid.stdout, 'ok-uuid\n… output truncated', `(${dialect}) partial UUID stripped with valid spill`)
    assert.equal(rPartialUuid.cwd, destA)
    assert.equal(await dHost.workingDirectory.ensure(dAgent), destA)

    // (2) Exit 0 with valid spill + partial cwd payload -> strips marker AND persists destB!
    dOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      await writeFile(spillFile, `ok-cwd${nl}${marker}${destB}${term}`, 'utf8')
      return {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: { text: `ok-cwd${nl}${marker}${destB.slice(0, 4)}`, truncated: true, spillPath: spillFile },
        stderr: { text: '', truncated: false },
      }
    }
    const rPartialCwd = await runD()
    assert.equal(rPartialCwd.stdout, 'ok-cwd\n… output truncated', `(${dialect}) partial cwd payload stripped with valid spill`)
    assert.equal(rPartialCwd.cwd, destB)
    assert.equal(await dHost.workingDirectory.ensure(dAgent), destB)

    // (3) Empty cwd payload in spill -> rejected (stdout preserved, cwd unchanged at destB)!
    dOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      await writeFile(spillFile, `empty-cwd${nl}${marker}${term}`, 'utf8')
      return {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: { text: `empty-cwd${nl}__ZCODE_CWD__`, truncated: true, spillPath: spillFile },
        stderr: { text: '', truncated: false },
      }
    }
    const rEmptyCwd = await runD()
    assert.equal(rEmptyCwd.stdout, `empty-cwd${nl}__ZCODE_CWD__\n… output truncated`, `(${dialect}) empty cwd spill rejected`)
    assert.equal(await dHost.workingDirectory.ensure(dAgent), destB)

    // (3b) Round 6 R6-P3-02 & Round 7 R7-P3-02: Missing spill file AND unterminated spill record
    //      across BOTH dialects preserve complete stdout (including randomized UUID suffix) verbatim
    //      and leave cwd unchanged at destB!
    let missingPrefix = ''
    dOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      missingPrefix = marker.slice(0, 20)
      return {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: { text: `missing-spill${nl}${missingPrefix}`, truncated: true, spillPath: join(workspace, `does-not-exist-${dialect}.spill`) },
        stderr: { text: '', truncated: false },
      }
    }
    const rMissingSpill = await runD()
    assert.equal(rMissingSpill.stdout, `missing-spill${nl}${missingPrefix}\n… output truncated`, `(${dialect}) missing spill preserves exact captured stdout including randomized UUID prefix`)
    assert.equal(rMissingSpill.cwd, destB, `(${dialect}) missing spill retains previous returned cwd`)
    assert.equal(await dHost.workingDirectory.ensure(dAgent), destB)

    let untermPrefix = ''
    dOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      untermPrefix = marker.slice(0, 20)
      await writeFile(spillFile, `unterm-spill${nl}${marker}${destA}`, 'utf8')
      return {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: { text: `unterm-spill${nl}${untermPrefix}`, truncated: true, spillPath: spillFile },
        stderr: { text: '', truncated: false },
      }
    }
    const rUntermSpill = await runD()
    assert.equal(rUntermSpill.stdout, `unterm-spill${nl}${untermPrefix}\n… output truncated`, `(${dialect}) unterminated spill preserves exact captured stdout including randomized UUID prefix`)
    assert.equal(rUntermSpill.cwd, destB, `(${dialect}) unterminated spill retains previous returned cwd`)
    assert.equal(await dHost.workingDirectory.ensure(dAgent), destB)

    // (3c) Round 8 R8-P2-01: Raw spill containing invalid UTF-8 POSIX cwd bytes (`61 FF`) MUST NOT
    //      collapse onto a lossy U+FFFD directory (`61 EF BF BD`): `workingDirectory.set()` is NOT
    //      called and previous cwd stays unchanged, while a valid literal U+FFFD directory succeeds!
    if (!isPwshDialect) {
      const literalReplacementDir = join(workspace, 'a\uFFFD')
      await mkdir(literalReplacementDir, { recursive: true })
      const setCallsInvalid: string[] = []
      const origSetInvalid = dHost.workingDirectory.set.bind(dHost.workingDirectory)
      dHost.workingDirectory.set = async (ag: unknown, p: string, sig?: AbortSignal) => {
        setCallsInvalid.push(p)
        return origSetInvalid(ag, p, sig)
      }
      try {
        dOutcome = async (command) => {
          const marker = extractMarkerFromCommand(command)
          const rawPrefix = Buffer.from(`bad-utf8-cwd\n${marker}`, 'utf8')
          const invalidPathBytes = Buffer.concat([Buffer.from(`${workspace}/a`, 'utf8'), Buffer.from([0xff])])
          const rawSpill = Buffer.concat([rawPrefix, invalidPathBytes, Buffer.from([0x00])])
          await writeFile(spillFile, rawSpill)
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            stdout: { text: `bad-utf8-cwd\n${marker.slice(0, 20)}`, truncated: true, spillPath: spillFile },
            stderr: { text: '', truncated: false },
          }
        }
        const rInvalidUtf8Cwd = await runD()
        assert.equal(rInvalidUtf8Cwd.stdout, 'bad-utf8-cwd\n… output truncated', 'Round 8 R8-P2-01: validated marker stripped cleanly even when cwd bytes are non-UTF-8')
        assert.deepEqual(setCallsInvalid, [], 'Round 8 R8-P2-01: workingDirectory.set must NEVER receive lossy U+FFFD path')
        assert.equal(rInvalidUtf8Cwd.cwd, destB, 'Round 8 R8-P2-01: structured cwd remains previous confirmed directory')
        assert.equal(await dHost.workingDirectory.ensure(dAgent), destB)

        // Valid UTF-8 cwd containing literal U+FFFD (EF BF BD) remains distinguishable and persists!
        dOutcome = async (command) => {
          const marker = extractMarkerFromCommand(command)
          const rawSpill = Buffer.concat([
            Buffer.from(`valid-fffd-cwd\n${marker}${literalReplacementDir}`, 'utf8'),
            Buffer.from([0x00]),
            Buffer.from([0xff, 0xfe]), // unrelated invalid bytes in trailing diagnostics must not break valid cwd!
          ])
          await writeFile(spillFile, rawSpill)
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            stdout: { text: `valid-fffd-cwd\n${marker.slice(0, 20)}`, truncated: true, spillPath: spillFile },
            stderr: { text: '', truncated: false },
          }
        }
        const rValidLiteralFffd = await runD()
        assert.equal(rValidLiteralFffd.cwd, literalReplacementDir, 'Round 8 R8-P2-01: valid literal U+FFFD directory persists cleanly')
        assert.equal(await dHost.workingDirectory.ensure(dAgent), literalReplacementDir)

        // Round 9 R9-P2-02: Controlled Bash spill where raw byte 0xFF (1 byte) was lossily decoded
        // as U+FFFD (3 UTF-8 bytes) so `"\uFFFD\n"` collides with raw marker byte offset 3!
        // The legitimate newline MUST survive unchanged while the valid spill cwd IS still recovered!
        dOutcome = async (command) => {
          const marker = extractMarkerFromCommand(command)
          const rawSpill = Buffer.concat([
            Buffer.from([0xff, 0x0a, 0x78, 0x0a]),
            Buffer.from(`${marker}${destA}`, 'utf8'),
            Buffer.from([0x00]),
          ])
          await writeFile(spillFile, rawSpill)
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            stdout: { text: '\uFFFD\n', truncated: true, spillPath: spillFile },
            stderr: { text: '', truncated: false },
          }
        }
        const rLossyCollision = await runD()
        assert.equal(
          rLossyCollision.stdout,
          '\uFFFD\n\n… output truncated',
          'Round 9 R9-P2-02: lossy U+FFFD stdout must not strip legitimate user newline',
        )
        assert.equal(rLossyCollision.cwd, destA, 'Round 9 R9-P2-02: valid spill cwd is still recovered')
        assert.equal(await dHost.workingDirectory.ensure(dAgent), destA)

        // Genuine literal U+FFFD output in raw spill (`EF BF BD 0A ...`) strips partial marker cleanly!
        dOutcome = async (command) => {
          const marker = extractMarkerFromCommand(command)
          const rawSpill = Buffer.concat([
            Buffer.from(`\uFFFD\n${marker}${destB}`, 'utf8'),
            Buffer.from([0x00]),
          ])
          await writeFile(spillFile, rawSpill)
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            stdout: { text: `\uFFFD\n${marker.slice(0, 12)}`, truncated: true, spillPath: spillFile },
            stderr: { text: '', truncated: false },
          }
        }
        const rTrueLiteralFffdOut = await runD()
        assert.equal(rTrueLiteralFffdOut.stdout, '\uFFFD\n… output truncated', 'Round 9 R9-P2-02: genuine literal U+FFFD strips partial marker while keeping literal U+FFFD')
        assert.equal(rTrueLiteralFffdOut.cwd, destB)
        assert.equal(await dHost.workingDirectory.ensure(dAgent), destB)

        // Round 10 R10-P2-03: Controlled >4 KiB U+FFFD spill cases:
        // (1) Matching >4 KiB literal U+FFFD raw prefix verifies and strips partial marker + recovers cwd.
        const largeLiteralPrefix = '\uFFFD'.repeat(2_000) // 6,000 UTF-8 bytes > 4 KiB
        dOutcome = async (command) => {
          const marker = extractMarkerFromCommand(command)
          const rawSpill = Buffer.concat([
            Buffer.from(`${largeLiteralPrefix}\n${marker}${destA}`, 'utf8'),
            Buffer.from([0x00]),
          ])
          await writeFile(spillFile, rawSpill)
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            stdout: { text: `${largeLiteralPrefix}\n${marker.slice(0, 12)}`, truncated: true, spillPath: spillFile },
            stderr: { text: '', truncated: false },
          }
        }
        const rLargeMatched = await runD()
        assert.equal(rLargeMatched.stdout, `${largeLiteralPrefix}\n… output truncated`, 'Round 10 R10-P2-03: >4 KiB genuine U+FFFD prefix strips partial marker')
        assert.equal(rLargeMatched.cwd, destA)
        assert.equal(await dHost.workingDirectory.ensure(dAgent), destA)

        // (2) Non-abort I/O error on secondary raw-prefix read preserves exact partial marker AND still recovers valid spill cwd!
        const origReadByteRange = dHost.fs.readByteRange.bind(dHost.fs)
        let rangeCalls = 0
        let injectedPrefixIoFail = false
        let expectedIoFailMarkerPrefix = ''
        dHost.fs.readByteRange = async (target: unknown, opts: { offset: number; length: number }, sig?: AbortSignal) => {
          rangeCalls += 1
          if (rangeCalls === 2 && opts.offset === 0) {
            injectedPrefixIoFail = true
            throw new Error('transient-secondary-prefix-read-io-error')
          }
          return origReadByteRange(target, opts, sig)
        }
        try {
          dOutcome = async (command) => {
            const marker = extractMarkerFromCommand(command)
            expectedIoFailMarkerPrefix = marker.slice(0, 12)
            const rawSpill = Buffer.concat([
              Buffer.from(`${largeLiteralPrefix}\n${marker}${destB}`, 'utf8'),
              Buffer.from([0x00]),
            ])
            await writeFile(spillFile, rawSpill)
            return {
              exitCode: 0,
              timedOut: false,
              aborted: false,
              stdout: { text: `${largeLiteralPrefix}\n${expectedIoFailMarkerPrefix}`, truncated: true, spillPath: spillFile },
              stderr: { text: '', truncated: false },
            }
          }
          const rPrefixIoFail = await runD()
          assert.equal(injectedPrefixIoFail, true, 'Round 10 R10-P2-03: secondary range read I/O failure was triggered')
          assert.equal(rPrefixIoFail.cwd, destB, 'Round 10 R10-P2-03: secondary prefix read I/O error must NOT discard already-recovered valid spill cwd')
          assert.equal(await dHost.workingDirectory.ensure(dAgent), destB)
          assert.equal(
            rPrefixIoFail.stdout,
            `${largeLiteralPrefix}\n${expectedIoFailMarkerPrefix}\n… output truncated`,
            'Round 11 R10-P2-03 residual: unverified partial marker is preserved verbatim on secondary read I/O error',
          )
        } finally {
          dHost.fs.readByteRange = origReadByteRange
        }

        // (3) Caller cancellation during secondary raw-prefix read (BOTH rejected AND fulfilled) and
        //     after fulfilled bounded tail read MUST propagate exact abort reason with ZERO cwd persistence!
        for (const cancelBoundary of ['prefix-reject', 'prefix-fulfill', 'tail-fulfill'] as const) {
          const abortCtrl = new AbortController()
          const abortReason = new Error(`spill-read-aborted-${cancelBoundary}`)
          let abortRangeCalls = 0
          setCallsInvalid.length = 0
          dHost.fs.readByteRange = async (target: unknown, opts: { offset: number; length: number }, sig?: AbortSignal) => {
            abortRangeCalls += 1
            if (cancelBoundary === 'tail-fulfill' && abortRangeCalls === 1) {
              const bytes = await origReadByteRange(target, opts, sig)
              abortCtrl.abort(abortReason)
              return bytes
            }
            if (cancelBoundary === 'prefix-reject' && abortRangeCalls === 2 && opts.offset === 0) {
              abortCtrl.abort(abortReason)
              throw abortReason
            }
            if (cancelBoundary === 'prefix-fulfill' && abortRangeCalls === 2 && opts.offset === 0) {
              const bytes = await origReadByteRange(target, opts, sig)
              abortCtrl.abort(abortReason)
              return bytes
            }
            return origReadByteRange(target, opts, sig)
          }
          try {
            dOutcome = async (command) => {
              const marker = extractMarkerFromCommand(command)
              const rawSpill = Buffer.concat([
                Buffer.from(`${largeLiteralPrefix}\n${marker}${destA}`, 'utf8'),
                Buffer.from([0x00]),
              ])
              await writeFile(spillFile, rawSpill)
              return {
                exitCode: 0,
                timedOut: false,
                aborted: false,
                stdout: { text: `${largeLiteralPrefix}\n${marker.slice(0, 12)}`, truncated: true, spillPath: spillFile },
                stderr: { text: '', truncated: false },
              }
            }
            await assert.rejects(
              dBash.execute({ command: 'echo test' }, {
                callId: `bash-${cancelBoundary}`,
                name: 'Bash',
                arguments: { command: 'echo test' },
                signal: abortCtrl.signal,
                agent: dAgent,
              }),
              (err: unknown) => err === abortReason,
              `Round 11 R11-P2-02 (${cancelBoundary}): cancellation propagates exact abort error`,
            )
            assert.deepEqual(setCallsInvalid, [], `Round 11 R11-P2-02 (${cancelBoundary}): zero workingDirectory.set calls after abort`)
            if (cancelBoundary === 'tail-fulfill') {
              assert.equal(abortRangeCalls, 1, 'Round 11 R11-P2-02 (tail-fulfill): aborts before secondary prefix read')
            }
          } finally {
            dHost.fs.readByteRange = origReadByteRange
          }
        }
      } finally {
        dHost.workingDirectory.set = origSetInvalid
      }
    }

    // (3d) Round 9 R9-P2-01: PowerShell inline AND spilled cwd recovery MUST preserve valid
    //      trailing Unicode whitespace (U+00A0 non-breaking space) without `.trim()` collapsing
    //      `example\u00A0` onto sibling `example`!
    if (isPwshDialect) {
      const plainDir = join(workspace, 'example')
      const nbspDir = join(workspace, 'example\u00A0')
      await mkdir(plainDir, { recursive: true })
      await mkdir(nbspDir, { recursive: true })
      const setCallsPwsh: string[] = []
      const origSetPwsh = dHost.workingDirectory.set.bind(dHost.workingDirectory)
      dHost.workingDirectory.set = async (ag: unknown, p: string, sig?: AbortSignal) => {
        setCallsPwsh.push(p)
        return origSetPwsh(ag, p, sig)
      }
      try {
        // Inline PowerShell record targeting `example\u00A0`
        dOutcome = async (command) => {
          const marker = extractMarkerFromCommand(command)
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            stdout: { text: `inline-nbsp${nl}${marker}${nbspDir}${term}`, truncated: false },
            stderr: { text: '', truncated: false },
          }
        }
        const rInlineNbsp = await runD()
        assert.equal(rInlineNbsp.cwd, nbspDir, 'Round 9 R9-P2-01: inline pwsh preserves trailing U+00A0')
        assert.equal(await dHost.workingDirectory.ensure(dAgent), nbspDir)
        assert.equal(setCallsPwsh.at(-1), nbspDir)

        // Reset to `plainDir` first so spilled call genuinely transitions back to `nbspDir`!
        await origSetPwsh(dAgent, plainDir)
        setCallsPwsh.length = 0

        // Spilled PowerShell record targeting `example\u00A0`
        dOutcome = async (command) => {
          const marker = extractMarkerFromCommand(command)
          await writeFile(spillFile, `spilled-nbsp${nl}${marker}${nbspDir}${term}`, 'utf8')
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            stdout: { text: `spilled-nbsp${nl}${marker.slice(0, 16)}`, truncated: true, spillPath: spillFile },
            stderr: { text: '', truncated: false },
          }
        }
        const rSpilledNbsp = await runD()
        assert.equal(rSpilledNbsp.stdout, 'spilled-nbsp\n… output truncated')
        assert.equal(rSpilledNbsp.cwd, nbspDir, 'Round 9 R9-P2-01: spilled pwsh preserves trailing U+00A0 without .trim()')
        assert.equal(await dHost.workingDirectory.ensure(dAgent), nbspDir)
        assert.equal(setCallsPwsh.at(-1), nbspDir, 'Round 9 R9-P2-01: workingDirectory.set receives untrimmed U+00A0 pathname')

        // Round 10 R10-P2-01 & Round 11 residual: NUL-terminated PowerShell records preserve POSIX
        // paths containing embedded LF (`\n`) and trailing CR (`\r`) across BOTH inline and spilled
        // modes. On POSIX, create real sibling directories and verify real host workingDirectory
        // persistence end-to-end; on Windows (where LF/CR are illegal in NTFS names), verify parser
        // + generated wrapper framing cleanly.
        const plainPosixDir = join(workspace, 'pwsh-posix')
        const posixLfPath = join(workspace, 'pwsh-posix\nline')
        const posixCrPath = join(workspace, 'pwsh-posix\r')
        await mkdir(plainPosixDir, { recursive: true })
        if (!isWin) {
          await mkdir(posixLfPath, { recursive: true })
          await mkdir(posixCrPath, { recursive: true })
        } else {
          dHost.workingDirectory.set = async (_ag: unknown, p: string) => {
            setCallsPwsh.push(p)
            return p
          }
        }
        for (const [label, targetDir] of [['lf', posixLfPath], ['cr', posixCrPath]] as const) {
          if (!isWin) await origSetPwsh(dAgent, plainPosixDir)
          setCallsPwsh.length = 0
          dOutcome = async (command) => {
            assert.match(command, /\+ "`0"\)/u, 'PowerShell wrapper must emit NUL-terminated cwd record')
            const marker = extractMarkerFromCommand(command)
            return {
              exitCode: 0,
              timedOut: false,
              aborted: false,
              stdout: { text: `pwsh-inline-${label}${nl}${marker}${targetDir}\0\n`, truncated: false },
              stderr: { text: '', truncated: false },
            }
          }
          const rInlineSpecial = await runD()
          assert.equal(rInlineSpecial.stdout, `pwsh-inline-${label}`)
          assert.equal(rInlineSpecial.cwd, targetDir, `Round 11 R10-P2-01: inline pwsh preserves ${label} path`)
          assert.equal(setCallsPwsh.at(-1), targetDir)
          if (!isWin) {
            assert.equal(await dHost.workingDirectory.ensure(dAgent), targetDir, `Round 11 R10-P2-01: real host persists inline pwsh ${label} path`)
          }

          if (!isWin) await origSetPwsh(dAgent, plainPosixDir)
          setCallsPwsh.length = 0
          dOutcome = async (command) => {
            assert.match(command, /\+ "`0"\)/u, 'PowerShell wrapper must emit NUL-terminated cwd record')
            const marker = extractMarkerFromCommand(command)
            await writeFile(spillFile, `pwsh-spill-${label}${nl}${marker}${targetDir}\0\n`, 'utf8')
            return {
              exitCode: 0,
              timedOut: false,
              aborted: false,
              stdout: { text: `pwsh-spill-${label}${nl}${marker.slice(0, 16)}`, truncated: true, spillPath: spillFile },
              stderr: { text: '', truncated: false },
            }
          }
          const rSpillSpecial = await runD()
          assert.equal(rSpillSpecial.stdout, `pwsh-spill-${label}\n… output truncated`)
          assert.equal(rSpillSpecial.cwd, targetDir, `Round 11 R10-P2-01: spilled pwsh preserves ${label} path`)
          assert.equal(setCallsPwsh.at(-1), targetDir)
          if (!isWin) {
            assert.equal(await dHost.workingDirectory.ensure(dAgent), targetDir, `Round 11 R10-P2-01: real host persists spilled pwsh ${label} path`)
          }
        }

        // Restore destB for subsequent assertions in the shared loop.
        await origSetPwsh(dAgent, destB)
      } finally {
        dHost.workingDirectory.set = origSetPwsh
      }
    }

    // (4) Timeout with valid spill + 1-byte LF prefix -> strips prefix cleanly WITHOUT mutating cwd!
    dOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      await writeFile(spillFile, `timed-payload${nl}${marker}${destA}${term}`, 'utf8')
      return {
        exitCode: null,
        timedOut: true,
        aborted: false,
        stdout: { text: `timed-payload${nl}`, truncated: true, spillPath: spillFile },
        stderr: { text: '', truncated: false },
      }
    }
    const rTimed = await runD()
    assert.equal(rTimed.status, 'cancelled')
    assert.equal(rTimed.stdout, 'timed-payload\n… output truncated', `(${dialect}) timed-out valid spill strips 1-byte LF prefix`)
    assert.equal(await dHost.workingDirectory.ensure(dAgent), destB, `(${dialect}) timed-out spill never mutates cwd`)

    // (5) Complete inline AND spilled records followed by trailing diagnostic text preserve trailing text!
    dOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      return {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: { text: `before${nl}${marker}${destA}${term}trailing-diag`, truncated: false },
        stderr: { text: '', truncated: false },
      }
    }
    const rInlineDiag = await runD()
    assert.equal(rInlineDiag.stdout, 'beforetrailing-diag', `(${dialect}) inline trailing diagnostic survives`)
    assert.equal(rInlineDiag.cwd, destA)

    dOutcome = async (command) => {
      const marker = extractMarkerFromCommand(command)
      await writeFile(spillFile, `spilled${nl}${marker}${destB}${term}trailing-spill-diag`, 'utf8')
      return {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: { text: `spilled${nl}${marker}${destB}${term}trailing-spill-diag`, truncated: true, spillPath: spillFile },
        stderr: { text: '', truncated: false },
      }
    }
    const rSpillDiag = await runD()
    assert.equal(rSpillDiag.stdout, 'spilledtrailing-spill-diag\n… output truncated', `(${dialect}) spilled trailing diagnostic survives`)
    assert.equal(rSpillDiag.cwd, destB)

    // (6) Round 5 P2-02: Rejected `workingDirectory.set()` on a valid spill propagates cleanly
    //     (consistent with inline path) instead of being swallowed into the spill-recovery catch!
    const origSet = dHost.workingDirectory.set.bind(dHost.workingDirectory)
    dHost.workingDirectory.set = async () => { throw new Error('simulated-cwd-set-failure') }
    try {
      dOutcome = async (command) => {
        const marker = extractMarkerFromCommand(command)
        await writeFile(spillFile, `set-fail${nl}${marker}${destA}${term}`, 'utf8')
        return {
          exitCode: 0,
          timedOut: false,
          aborted: false,
          stdout: { text: `set-fail${nl}__ZCODE_CWD__`, truncated: true, spillPath: spillFile },
          stderr: { text: '', truncated: false },
        }
      }
      await assert.rejects(runD(), /simulated-cwd-set-failure/, `(${dialect}) Round 5 P2-02: workingDirectory.set failure is not swallowed by spill recovery`)
    } finally {
      dHost.workingDirectory.set = origSet
    }

    // (6b) Successful shell outcome followed by already-aborted signal rejects with exact abort
    //      reason BEFORE calling `workingDirectory.set()` (both inline and truncated)!
    for (const truncatedMode of [false, true] as const) {
      const postShellCtrl = new AbortController()
      const postShellReason = new Error(`post-shell-abort-${dialect}-${truncatedMode}`)
      let postShellSetCalls = 0
      const origPostShellSet = dHost.workingDirectory.set.bind(dHost.workingDirectory)
      dHost.workingDirectory.set = async (...args: unknown[]) => {
        postShellSetCalls += 1
        return origPostShellSet(...args)
      }
      try {
        dOutcome = async (command) => {
          const marker = extractMarkerFromCommand(command)
          if (truncatedMode) await writeFile(spillFile, `ok${nl}${marker}${destA}${term}`, 'utf8')
          postShellCtrl.abort(postShellReason)
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            stdout: truncatedMode
              ? { text: `ok${nl}${marker.slice(0, 12)}`, truncated: true, spillPath: spillFile }
              : { text: `ok${nl}${marker}${destA}${term}`, truncated: false },
            stderr: { text: '', truncated: false },
          }
        }
        await assert.rejects(
          dBash.execute({ command: 'echo test' }, {
            callId: `bash-post-shell-abort-${dialect}-${truncatedMode}`,
            name: 'Bash',
            arguments: { command: 'echo test' },
            signal: postShellCtrl.signal,
            agent: dAgent,
          }),
          (err: unknown) => err === postShellReason,
        )
        assert.equal(postShellSetCalls, 0)
      } finally {
        dHost.workingDirectory.set = origPostShellSet
      }
    }

    // (7) Round 5 P2-05: Delegated subordinate sessions (persisted `header.delegationDepth > 0`
    //     OR runtime `options.subagentDepth > 0`, matching @deepseek-ai/dsh-subagent `delegationDepthOf`)
    //     strip the wrapper cwd marker on exit 0 WITHOUT persisting cwd via `workingDirectory.set()`!
    for (const variant of ['header', 'runtime'] as const) {
      const subSession = await createSession(dHost, undefined, { meta: { cwd: workspace } })
      if (variant === 'header') {
        Object.defineProperty(subSession, 'header', {
          value: { ...subSession.header, delegationDepth: 1 },
          configurable: true,
        })
      }
      const subAgent = {
        id: subSession.id,
        session: subSession,
        options: variant === 'runtime' ? { subagentDepth: 1 } : {},
        ctx: { fiber: { assertActive() {} } },
      }
      let subSetCalled = false
      const origSubSet = dHost.workingDirectory.set.bind(dHost.workingDirectory)
      dHost.workingDirectory.set = async (...args: unknown[]) => {
        subSetCalled = true
        return origSubSet(...args)
      }
      try {
        dOutcome = async (command) => {
          const marker = extractMarkerFromCommand(command)
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            stdout: { text: `sub-ok${nl}${marker}${destA}${term}`, truncated: false },
            stderr: { text: '', truncated: false },
          }
        }
        const subRes = await dBash.execute({ command: 'cd dest' }, {
          callId: `bash-sub-${dialect}-${variant}`,
          name: 'Bash',
          arguments: { command: 'cd dest' },
          signal: new AbortController().signal,
          agent: subAgent,
        })
        assert.equal(subRes.status, 'completed')
        assert.equal(subRes.stdout, 'sub-ok', `(${dialect}/${variant}) subagent strips wrapper cwd marker`)
        assert.equal(subRes.cwd, workspace, `(${dialect}/${variant}) subagent keeps original cwd`)
        assert.equal(subSetCalled, false, `(${dialect}/${variant}) subagent must not call workingDirectory.set()`)
        assert.equal(await dHost.workingDirectory.ensure(subAgent), workspace)
      } finally {
        dHost.workingDirectory.set = origSubSet
      }
    }
  }
})
