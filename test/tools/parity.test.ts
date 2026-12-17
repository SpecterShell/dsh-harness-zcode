/**
 * Phase 6 tool parity regression tests:
 * - Large-file Read (4 MiB scan cap, first-line scan exhaustion, 256 KiB hard rendered output cap
 *   inclusive of line prefixes and truncation notices, UTF-8 boundary & EOF, CRLF, abort,
 *   no fs/observed on partial reads, empty-file and past-EOF warnings)
 * - Bounded image Read (real PNG attachment block + fs/observed, invalid bytes, missing attachments,
 *   non-vision model rejection)
 * - Bash (updated finalCwd, clean exit 0, Exit code N, formatBashTimeoutDuration & timeout rendering,
 *   abort rendering)
 * - Grep (-A/-B/-C/context precedence, -n: false, -o, type, multiline, 20 KB UTF-8 cap, stderr error)
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { toolHost } from '../fixtures/tool-host.ts'
import { native, mount } from '../fixtures/native-host.ts'
import {
  MAX_GREP_MODEL_BYTES,
  READ_MAX_OUTPUT_BYTES,
  READ_MAX_SCAN_BYTES,
  countNewlinesMonotonic,
  formatBashRenderText,
  formatBashTimeoutDuration,
  parseRgJsonContent,
  renderGrepContentPage,
} from '../../src/tools/index.ts'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
)

await test('Read returns upstream <system-reminder> warnings for empty files and past-EOF offsets', async (t) => {
  const { call, workspace } = await toolHost(t)
  const empty = join(workspace, 'empty.txt')
  await writeFile(empty, '')
  const emptyRes = await call('Read', { file_path: empty })
  assert.equal(emptyRes.content, '<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>')
  assert.equal(emptyRes.numLines, 0)

  const short = join(workspace, 'short.txt')
  await writeFile(short, 'line1\nline2\n')
  const pastEof = await call('Read', { file_path: short, offset: 5 })
  assert.equal(
    pastEof.content,
    '<system-reminder>Warning: the file exists but is shorter than the provided offset (5). The file has 2 lines.</system-reminder>',
  )
  assert.equal(pastEof.numLines, 0)
  assert.equal(pastEof.totalLines, 2)
})

await test('Read handles large files (>256 KiB) with bounded scan, hard rendered output cap, UTF-8/CRLF, abort, and no present observation', async (t) => {
  const { host, call, workspace, agent } = await toolHost(t)
  const observedPresent: unknown[] = []
  host.on('fs/observed', (_target: unknown, obs: { kind: string }) => {
    if (obs.kind === 'present') observedPresent.push(obs)
  })

  // 1) Multi-line CRLF large file (> 256 KiB): bounded slice works, reports totalLines: null (EOF not reached),
  //    and emits NO present observation.
  const largeLines = join(workspace, 'large-lines.txt')
  const linesContent = Array.from({ length: 4_000 }, (_, i) => `row-${String(i + 1).padStart(4, '0')}-${'a'.repeat(70)}`).join('\r\n') + '\r\n'
  await writeFile(largeLines, linesContent, 'utf8')
  const slice = await call('Read', { file_path: largeLines, offset: 100, limit: 3 })
  assert.equal(slice.startLine, 100)
  assert.equal(slice.numLines, 3)
  assert.equal(slice.totalLines, null, 'partial large-file read reports totalLines: null instead of partial line count')
  assert.equal(slice.truncated, true)
  assert.ok(slice.content.startsWith('100\trow-0100-'))
  assert.ok(!slice.content.includes('\r'), 'CRLF normalized cleanly')
  assert.equal(observedPresent.length, 0, 'partial large-file read must never emit fs/observed present')

  // 1b) Exact-EOF large-file read (`offset` + `limit` ending right at EOF) reports exact totalLines and truncated: false.
  const exactEof = await call('Read', { file_path: largeLines, offset: 3_998, limit: 3 })
  assert.equal(exactEof.numLines, 3)
  assert.equal(exactEof.totalLines, 4_000, 'exact-EOF read establishes exact totalLines')
  assert.equal(exactEof.truncated, false, 'exact-EOF read must report truncated: false')

  // 1c) P2-01: Final line fitting within remaining output budget (without space for truncation suffix) is kept, not dropped.
  const tightFinal = join(workspace, 'tight-final.txt')
  await writeFile(
    tightFinal,
    `${'x'.repeat(100)}\n${'a'.repeat(READ_MAX_OUTPUT_BYTES - 10)}\nxyz`,
    'utf8',
  )
  const tightRes = await call('Read', { file_path: tightFinal, offset: 2, limit: 2 })
  assert.equal(tightRes.numLines, 2, 'P2-01: fitting final line must not be dropped when truncation suffix would not fit')
  assert.equal(tightRes.truncated, false)
  assert.equal(tightRes.totalLines, 3)
  assert.ok(tightRes.content.endsWith('\n3\txyz'))

  // 1d) P2-03: Large (> 256 KiB) UTF-8 BOM-prefixed file strips exactly one leading U+FEFF on line 1.
  const bomLarge = join(workspace, 'bom-large.txt')
  await writeFile(bomLarge, `\uFEFFfirst-bom-line\n${'b'.repeat(270 * 1024)}\n`, 'utf8')
  const bomRes = await call('Read', { file_path: bomLarge, offset: 1, limit: 1 })
  assert.equal(bomRes.content, '1\tfirst-bom-line', 'P2-03: large-file Read must strip leading UTF-8 BOM')
  assert.ok(!bomRes.content.includes('\uFEFF'))

  // 1e) Round 3 P2-02: Fitting CRLF line whose `\r` and `\n` cross a 64 KiB chunk boundary must NOT truncate!
  const splitCrlf = join(workspace, 'split-crlf.txt')
  await writeFile(splitCrlf, `\n${'a'.repeat(READ_MAX_OUTPUT_BYTES - 2)}\r\n`, 'utf8')
  const splitCrlfRes = await call('Read', { file_path: splitCrlf, offset: 2, limit: 1 })
  assert.equal(splitCrlfRes.numLines, 1)
  assert.equal(splitCrlfRes.truncated, false, 'Round 3 P2-02: CRLF split across 64 KiB boundary must not prematurely truncate fitting line')
  assert.equal(splitCrlfRes.totalLines, 2)
  assert.equal(splitCrlfRes.content, `2\t${'a'.repeat(READ_MAX_OUTPUT_BYTES - 2)}`)

  // 2) Single gigantic line (> 300 KiB) truncates within hard READ_MAX_OUTPUT_BYTES inclusive of prefix & notice.
  const giantLine = join(workspace, 'giant-line.txt')
  await writeFile(giantLine, '你'.repeat(120_000) + '\nsecond\n', 'utf8')
  const giantRes = await call('Read', { file_path: giantLine, offset: 1, limit: 5 })
  assert.equal(giantRes.numLines, 1)
  assert.equal(giantRes.truncated, true)
  assert.equal(giantRes.totalLines, null)
  assert.ok(giantRes.content.endsWith('… [line truncated]'))
  assert.ok(Buffer.byteLength(giantRes.content, 'utf8') <= READ_MAX_OUTPUT_BYTES)
  assert.ok(!giantRes.content.includes('\uFFFD'), 'UTF-8 truncation stays on character boundary')

  // 2b) P2-01: Nearly-full first line followed by a multi-MB second line stops immediately once remaining
  //     output budget is consumed instead of scanning up to 4 MiB.
  const secondOversized = join(workspace, 'second-oversized.txt')
  const line1 = 'a'.repeat(READ_MAX_OUTPUT_BYTES - 1024)
  const line2 = 'b'.repeat(2 * 1024 * 1024)
  await writeFile(secondOversized, `${line1}\n${line2}\n`, 'utf8')
  let bytesReadForSecondOversized = 0
  const origReadRange = host.fs.readByteRange.bind(host.fs)
  host.fs.readByteRange = async (target: unknown, range: { offset: number; length: number }, signal?: AbortSignal) => {
    const chunk = await origReadRange(target, range, signal)
    bytesReadForSecondOversized += chunk.byteLength
    return chunk
  }
  try {
    const res2 = await call('Read', { file_path: secondOversized, offset: 1, limit: 5 })
    assert.equal(res2.truncated, true)
    assert.equal(res2.totalLines, null)
    assert.ok(Buffer.byteLength(res2.content, 'utf8') <= READ_MAX_OUTPUT_BYTES)
    assert.ok(
      bytesReadForSecondOversized <= 512 * 1024,
      `expected bounded read <= 512 KiB on oversized second line, actually read ${bytesReadForSecondOversized} bytes`,
    )
  } finally {
    host.fs.readByteRange = origReadRange
  }

  // 3) Offset beyond READ_MAX_SCAN_BYTES (4 MiB) fails explicitly.
  const overScan = join(workspace, 'overscan.txt')
  await writeFile(overScan, `${'x'.repeat(100)}\n`.repeat(45_000), 'utf8') // ~4.5 MiB
  await assert.rejects(
    call('Read', { file_path: overScan, offset: 44_000, limit: 5 }),
    new RegExp(`Read scan limit of ${READ_MAX_SCAN_BYTES} bytes before reaching line 44000`),
  )

  // 3b) First-requested-line scan exhaustion: starts inside line 2 right near 4 MiB scan cap.
  const firstLineExhaust = join(workspace, 'first-line-exhaust.txt')
  const prefixUnderScan = `${'x'.repeat(99)}\n`.repeat(41_900) // ~4.19 MB (just under 4 MiB = 4,194,304)
  await writeFile(firstLineExhaust, prefixUnderScan + 'y'.repeat(100_000), 'utf8')
  const exhausted = await call('Read', { file_path: firstLineExhaust, offset: 41_901, limit: 5 })
  assert.equal(exhausted.numLines, 1)
  assert.equal(exhausted.truncated, true)
  assert.equal(exhausted.totalLines, null)
  assert.ok(exhausted.content.endsWith('… [line truncated]'))
  assert.ok(Buffer.byteLength(exhausted.content, 'utf8') <= READ_MAX_OUTPUT_BYTES)

  // 3c) P2-02: Scan exhaustion inside the first byte of a multi-byte UTF-8 character on the first requested line
  //     still emits 1 numbered truncated line without flushing an incomplete byte sequence as U+FFFD.
  const utf8LeadExhaust = join(workspace, 'utf8-lead-exhaust.txt')
  await writeFile(utf8LeadExhaust, `${'a'.repeat(READ_MAX_SCAN_BYTES - 2)}\n你abc`, 'utf8')
  const leadRes = await call('Read', { file_path: utf8LeadExhaust, offset: 2, limit: 1 })
  assert.equal(leadRes.numLines, 1, 'P2-02: scan exhaustion inside first UTF-8 lead byte must still emit 1 truncated line')
  assert.equal(leadRes.truncated, true)
  assert.equal(leadRes.totalLines, null)
  assert.equal(leadRes.content, '2\t… [line truncated]')
  assert.ok(!leadRes.content.includes('\uFFFD'))

  // 3d) Round 3 P2-03: Scan exhaustion ending immediately after previous line's `\n` (0 bytes consumed from requested line)
  //     throws explicit scan-limit error instead of returning silent empty content.
  const exactBoundaryExhaust = join(workspace, 'exact-boundary-exhaust.txt')
  await writeFile(exactBoundaryExhaust, `${'a'.repeat(READ_MAX_SCAN_BYTES - 1)}\nrequested content`, 'utf8')
  await assert.rejects(
    call('Read', { file_path: exactBoundaryExhaust, offset: 2, limit: 1 }),
    new RegExp(`Read scan limit of ${READ_MAX_SCAN_BYTES} bytes before reaching line 2`),
  )

  // 4) Trailing incomplete UTF-8 byte sequence at EOF flushes U+FFFD deterministically.
  const brokenUtf8 = join(workspace, 'broken-utf8.txt')
  const pad = Buffer.alloc(260 * 1024, 0x61) // > 256 KiB of 'a'
  await writeFile(brokenUtf8, Buffer.concat([Buffer.from('first\n'), pad, Buffer.from('\nlast'), Buffer.from([0xe4, 0xbd])]))
  const brokenRes = await call('Read', { file_path: brokenUtf8, offset: 3, limit: 2 })
  assert.ok(brokenRes.content.includes('3\tlast\uFFFD'))

  // 5) Round 3 P2-07: Mid-chunk abort during large-file Read aborts AFTER the 16-byte image sniff AND
  //    the first 64 KiB chunk complete, ensuring zero subsequent chunks are requested and no present observation fires.
  const midAc = new AbortController()
  const attemptedRanges: Array<{ offset: number; length: number }> = []
  let completed64kChunks = 0
  let sniffCompleted = false
  const obsCountBeforeAbort = observedPresent.length
  const origRangeForAbort = host.fs.readByteRange.bind(host.fs)
  host.fs.readByteRange = async (target: unknown, range: { offset: number; length: number }, signal?: AbortSignal) => {
    attemptedRanges.push({ ...range })
    const chunk = await origRangeForAbort(target, range, signal)
    if (range.offset === 0 && range.length === 16) {
      sniffCompleted = true
    } else if (range.length === 64 * 1024) {
      completed64kChunks += 1
      if (completed64kChunks === 1) midAc.abort(new Error('mid-chunk read cancelled'))
    }
    return chunk
  }
  try {
    const tool = host.tools.get('Read', agent)
    await assert.rejects(
      tool.execute({ file_path: largeLines, offset: 3_500, limit: 5 }, {
        callId: 'mid-abort-read',
        name: 'Read',
        arguments: {},
        signal: midAc.signal,
        agent,
      }),
      /mid-chunk read cancelled/,
    )
    assert.equal(sniffCompleted, true, 'P2-07: header sniff completed before chunked read started')
    assert.equal(completed64kChunks, 1, 'P2-07: first 64 KiB chunk completed before abort')
    assert.equal(
      attemptedRanges.filter(r => r.length === 64 * 1024).length,
      1,
      'P2-07: zero second 64 KiB chunks were attempted after mid-chunk abort',
    )
    assert.equal(observedPresent.length, obsCountBeforeAbort, 'P2-07: aborted large-file read emits no fs/observed present')
  } finally {
    host.fs.readByteRange = origRangeForAbort
  }

  // Round 6 R6-P2-02 & Round 7 R7-P3-01: Ordinary text Read cancelled immediately after `readText()`
  // AND missing-file Read cancelled immediately after `stat()` MUST reject with the exact abort
  // reason, emit NO present/absent observation, record NO restore-eligible touch, and leave the
  // existing file unauthorized for guarded `Edit`!
  const abortTextFile = join(workspace, 'abort-after-text.txt')
  await writeFile(abortTextFile, 'hello before abort\n', 'utf8')
  const { zcodeFileTouches: touchesForAbort } = await import('../../src/tools/index.ts')
  const obsCountBeforeTextAbort = observedPresent.length
  const origReadText = host.fs.readText.bind(host.fs)
  const textAbortCtrl = new AbortController()
  const textAbortReason = new Error('post-readtext-abort-exact')
  let interceptedTextAbort = false
  host.fs.readText = async (target: unknown, sig?: AbortSignal) => {
    const content = await origReadText(target, sig)
    if (!interceptedTextAbort && String((target as { displayPath?: string })?.displayPath ?? '').endsWith('abort-after-text.txt')) {
      interceptedTextAbort = true
      textAbortCtrl.abort(textAbortReason)
    }
    return content
  }
  try {
    const readToolForAbort = host.tools.get('Read', agent)
    await assert.rejects(
      readToolForAbort.execute(
        { file_path: abortTextFile },
        { callId: 'read-text-abort', name: 'Read', arguments: { file_path: abortTextFile }, signal: textAbortCtrl.signal, agent },
      ),
      (err: unknown) => err === textAbortReason,
      'Round 6 R6-P2-02: ordinary text Read rejects with exact abort reason identity',
    )
    assert.equal(interceptedTextAbort, true)
    assert.equal(observedPresent.length, obsCountBeforeTextAbort, 'Round 6 R6-P2-02: cancelled text Read emits no fs/observed present')
    const touchesAfterTextAbort = [...touchesForAbort.touches(agent as never).values()]
    assert.equal(
      touchesAfterTextAbort.some((entry) => entry.path.endsWith('abort-after-text.txt')),
      false,
      'Round 6 R6-P2-02: cancelled text Read records no restore-eligible touch',
    )
    // Guarded Edit on the previously unobserved file MUST still be refused (distinct from filename)!
    await assert.rejects(
      call('Edit', { file_path: abortTextFile, old_string: 'hello', new_string: 'world' }),
      /edit requires reading/i,
      'Round 7 R7-P3-01: cancelled text Read must not authorize guarded Edit',
    )
  } finally {
    host.fs.readText = origReadText
  }

  // Missing-file post-`stat()` cancellation boundary (Round 7 R7-P3-01)
  const missingAbortFile = join(workspace, 'missing-abort-after-stat.txt')
  let observedAbsentForMissing = false
  const offAbsentObs = host.on('fs/observed', (target: { displayPath?: string }, obs: { kind: string }) => {
    if (obs.kind === 'absent' && String(target?.displayPath ?? '').endsWith('missing-abort-after-stat.txt')) {
      observedAbsentForMissing = true
    }
  })
  const origStatForAbort = host.fs.stat.bind(host.fs)
  const statAbortCtrl = new AbortController()
  const statAbortReason = new Error('post-stat-absent-abort-exact')
  let interceptedStatAbort = false
  host.fs.stat = async (target: unknown, sig?: AbortSignal) => {
    const info = await origStatForAbort(target, sig)
    if (!interceptedStatAbort && String((target as { displayPath?: string })?.displayPath ?? '').endsWith('missing-abort-after-stat.txt')) {
      interceptedStatAbort = true
      statAbortCtrl.abort(statAbortReason)
    }
    return info
  }
  try {
    const readToolForStat = host.tools.get('Read', agent)
    await assert.rejects(
      readToolForStat.execute(
        { file_path: missingAbortFile },
        { callId: 'read-stat-abort', name: 'Read', arguments: { file_path: missingAbortFile }, signal: statAbortCtrl.signal, agent },
      ),
      (err: unknown) => err === statAbortReason,
      'Round 7 R7-P3-01: missing-file Read cancelled after stat() rejects with exact abort reason',
    )
    assert.equal(interceptedStatAbort, true)
    assert.equal(observedAbsentForMissing, false, 'Round 7 R7-P3-01: cancelled missing-file Read emits no absent observation')
    const touchesAfterStatAbort = [...touchesForAbort.touches(agent as never).values()]
    assert.equal(
      touchesAfterStatAbort.some((entry) => entry.path.endsWith('missing-abort-after-stat.txt')),
      false,
      'Round 8 R8-P3-01: cancelled missing-file Read records no matching touch',
    )
  } finally {
    host.fs.stat = origStatForAbort
    offAbsentObs()
  }
})

await test('Read handles bounded image files and enforces attachments + vision capability gates', async (t) => {
  const { host, call, workspace, agent } = await toolHost(t)
  const imgPath = join(workspace, 'pixel.png')
  await writeFile(imgPath, ONE_PIXEL_PNG)

  // Without attachments service, image Read fails explicitly — INCLUDING magic-sniffed `.bin` & extensionless PNGs.
  const binPng = join(workspace, 'snapshot.bin')
  const noExtPng = join(workspace, 'pixel_no_ext')
  await writeFile(binPng, ONE_PIXEL_PNG)
  await writeFile(noExtPng, ONE_PIXEL_PNG)
  await assert.rejects(
    call('Read', { file_path: imgPath }),
    /attachments service is unavailable/,
  )
  await assert.rejects(
    call('Read', { file_path: binPng }),
    /attachments service is unavailable/,
    'PNG with unrecognized .bin extension must be sniffed and NEVER fall through to text reading',
  )
  await assert.rejects(
    call('Read', { file_path: noExtPng }),
    /attachments service is unavailable/,
  )

  // Round 9 R9-P2-03 (case 1): Cancellation immediately after `readByteRange` header sniffing
  // with NO attachments service mounted MUST reject with exact abort reason (NOT attachments-unavailable),
  // emitting zero observations and zero touches!
  const { zcodeFileTouches: touchesForImageTests } = await import('../../src/tools/index.ts')
  {
    const sniffAbortPng = join(workspace, 'abort-after-sniff-no-att')
    await writeFile(sniffAbortPng, ONE_PIXEL_PNG)
    const sniffCtrl = new AbortController()
    const sniffReason = new Error('post-header-sniff-abort-exact')
    let interceptedSniff = false
    let readBytesAfterSniffAbort = 0
    let observedSniffAbort = false
    const offObsSniff = host.on('fs/observed', (target: { displayPath?: string }, obs: { kind: string }) => {
      if (obs.kind === 'present' && String(target?.displayPath ?? '').endsWith('abort-after-sniff-no-att')) {
        observedSniffAbort = true
      }
    })
    const origRangeForSniff = host.fs.readByteRange.bind(host.fs)
    const origReadBytesForSniff = host.fs.readBytes.bind(host.fs)
    host.fs.readByteRange = async (target: unknown, range: { offset: number; length: number }, sig?: AbortSignal) => {
      const data = await origRangeForSniff(target, range, sig)
      if (!interceptedSniff && String((target as { displayPath?: string })?.displayPath ?? '').endsWith('abort-after-sniff-no-att')) {
        interceptedSniff = true
        sniffCtrl.abort(sniffReason)
      }
      return data
    }
    host.fs.readBytes = async (target: unknown, sig?: AbortSignal) => {
      readBytesAfterSniffAbort += 1
      return origReadBytesForSniff(target, sig)
    }
    try {
      const readToolPreAtt = host.tools.get('Read', agent)
      await assert.rejects(
        readToolPreAtt.execute(
          { file_path: sniffAbortPng },
          { callId: 'img-sniff-abort', name: 'Read', arguments: { file_path: sniffAbortPng }, signal: sniffCtrl.signal, agent },
        ),
        (err: unknown) => err === sniffReason,
        'Round 9 R9-P2-03: post-sniff abort rejects with exact abort reason rather than attachments unavailable',
      )
      assert.equal(interceptedSniff, true)
      assert.equal(readBytesAfterSniffAbort, 0, 'Round 9 R9-P2-03: post-sniff abort performs zero full readBytes calls')
      assert.equal(observedSniffAbort, false)
      assert.equal(
        [...touchesForImageTests.touches(agent as never).values()].some((e) => e.path.endsWith('abort-after-sniff-no-att')),
        false,
      )
    } finally {
      host.fs.readByteRange = origRangeForSniff
      host.fs.readBytes = origReadBytesForSniff
      offObsSniff()
    }
  }

  // Mount real LocalAttachmentStore (with tight 2 KiB cap) and non-vision model: rejected.
  const { LocalAttachmentStore } = await native('dsh-attachment-local')
  await mount(host, LocalAttachmentStore, { dshHome: join(workspace, '.dsh-home'), maxImageBytes: 2048 })
  let modalities: string[] = ['text']
  host.provide('llm', {
    resolveModelInfo: async () => ({ inputModalities: modalities }),
  })
  agent.options = { provider: 'fake', model: 'fake' }
  await assert.rejects(
    call('Read', { file_path: imgPath }),
    /does not support image inputs/,
  )

  // Vision-capable model: succeeds for .png, .bin, and extensionless PNGs, and emits fs/observed present.
  modalities = ['text', 'image']
  let sawPresent = false
  host.on('fs/observed', (_target: unknown, obs: { kind: string }) => {
    if (obs.kind === 'present') sawPresent = true
  })
  const ok = await call('Read', { file_path: imgPath })
  assert.equal(ok.type, 'image')
  assert.equal(typeof ok.image.attachmentId, 'string')
  assert.equal(ok.image.width, 1)
  assert.equal(ok.image.height, 1)
  assert.equal(sawPresent, true)

  const okBin = await call('Read', { file_path: binPng })
  assert.equal(okBin.type, 'image')
  assert.equal(okBin.image.width, 1)

  const okNoExt = await call('Read', { file_path: noExtPng })
  assert.equal(okNoExt.type, 'image')
  assert.equal(okNoExt.image.width, 1)

  const readTool = host.tools.get('Read', agent)
  const rendered = readTool.output.render({ file_path: imgPath }, ok)
  assert.equal(rendered.length, 2)
  assert.equal(rendered[1].type, 'image')
  assert.equal(rendered[1].attachment.attachmentId, ok.image.attachmentId)

  // Round 9 R9-P2-03 (case 2): Cancellation immediately after `llm.resolveModelInfo()` resolves
  // a non-vision route MUST reject with exact abort reason (NOT non-vision error), with zero
  // `readBytes` / `saveImage` calls, zero observations, and zero touches!
  {
    const metaAbortPng = join(workspace, 'abort-after-modelinfo.png')
    await writeFile(metaAbortPng, ONE_PIXEL_PNG)
    const metaCtrl = new AbortController()
    const metaReason = new Error('post-modelinfo-abort-exact')
    let readBytesAfterMetaAbort = 0
    let saveCallsAfterMetaAbort = 0
    let observedAfterMetaAbort = false
    const offObsMeta = host.on('fs/observed', (target: { displayPath?: string }, obs: { kind: string }) => {
      if (obs.kind === 'present' && String(target?.displayPath ?? '').endsWith('abort-after-modelinfo.png')) {
        observedAfterMetaAbort = true
      }
    })
    const origResolveModelInfo = host.llm.resolveModelInfo
    const origReadBytesMeta = host.fs.readBytes.bind(host.fs)
    const origSaveMeta = host.attachments.saveImage.bind(host.attachments)
    host.llm.resolveModelInfo = async () => {
      metaCtrl.abort(metaReason)
      return { inputModalities: ['text'] }
    }
    host.fs.readBytes = async (...args: unknown[]) => {
      readBytesAfterMetaAbort += 1
      return origReadBytesMeta(...args)
    }
    host.attachments.saveImage = async (...args: unknown[]) => {
      saveCallsAfterMetaAbort += 1
      return origSaveMeta(...args)
    }
    try {
      const readToolMeta = host.tools.get('Read', agent)
      await assert.rejects(
        readToolMeta.execute(
          { file_path: metaAbortPng },
          { callId: 'img-meta-abort', name: 'Read', arguments: { file_path: metaAbortPng }, signal: metaCtrl.signal, agent },
        ),
        (err: unknown) => err === metaReason,
        'Round 9 R9-P2-03: post-resolveModelInfo abort rejects with exact abort reason rather than non-vision error',
      )
      assert.equal(readBytesAfterMetaAbort, 0)
      assert.equal(saveCallsAfterMetaAbort, 0)
      assert.equal(observedAfterMetaAbort, false)
      assert.equal(
        [...touchesForImageTests.touches(agent as never).values()].some((e) => e.path.endsWith('abort-after-modelinfo.png')),
        false,
      )
    } finally {
      host.llm.resolveModelInfo = origResolveModelInfo
      host.fs.readBytes = origReadBytesMeta
      host.attachments.saveImage = origSaveMeta
      offObsMeta()
    }
  }

  // Oversized encoded image input (> min(maxImageBytes, maxMessageImageBytes)) MUST invoke
  // `ctx.fs.readBytes(file, exec.signal, byteCap)` with the EXACT execution signal and minimum
  // byte cap under BOTH limit orderings (per-image smaller AND per-message smaller), reject BEFORE
  // `attachments.saveImage()`, and record zero matching observations or touches (Round 8/9 R8-P2-03)!
  const oversizedPng = join(workspace, 'oversized.png')
  await writeFile(oversizedPng, Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(1500, 0)]))
  const origHostGet = host.get.bind(host)
  const origAttachments = host.attachments
  const origReadBytesOversized = host.fs.readBytes.bind(host.fs)
  const origSaveForOversized = host.attachments.saveImage.bind(host.attachments)
  for (const [label, limits] of [
    ['per-image-smaller', { maxImageBytes: 1024, maxMessageImageBytes: 2048 }],
    ['per-message-smaller', { maxImageBytes: 2048, maxMessageImageBytes: 1024 }],
  ] as const) {
    const reads: Array<{ signal: AbortSignal | undefined; cap: number | undefined }> = []
    let saveCallsOnOversized = 0
    let observedOversized = false
    const offObsOver = host.on('fs/observed', (target: { displayPath?: string }, obs: { kind: string }) => {
      if (obs.kind === 'present' && String(target?.displayPath ?? '').endsWith('oversized.png')) {
        observedOversized = true
      }
    })
    const wrappedAttachments = {
      imageLimits: {
        ...origAttachments.imageLimits,
        maxImageBytes: limits.maxImageBytes,
        maxMessageImageBytes: limits.maxMessageImageBytes,
      },
      saveImage: async (...args: unknown[]) => {
        saveCallsOnOversized += 1
        return origSaveForOversized(...args)
      },
    }
    host.get = (name: string) => (name === 'attachments' ? wrappedAttachments : origHostGet(name))
    host.fs.readBytes = async (target: unknown, sig?: AbortSignal, cap?: number) => {
      reads.push({ signal: sig, cap })
      return origReadBytesOversized(target, sig, cap)
    }
    const overCtrl = new AbortController()
    try {
      await assert.rejects(
        readTool.execute(
          { file_path: oversizedPng },
          { callId: `img-oversized-${label}`, name: 'Read', arguments: { file_path: oversizedPng }, signal: overCtrl.signal, agent },
        ),
      )
      assert.equal(reads.length, 1, `R8-P2-03 (${label}): readBytes invoked exactly once`)
      assert.equal(reads[0]?.signal, overCtrl.signal, `R8-P2-03 (${label}): exact execution signal forwarded`)
      assert.equal(reads[0]?.cap, 1024, `R8-P2-03 (${label}): exact minimum byteCap (1024) forwarded`)
      assert.equal(saveCallsOnOversized, 0, `R8-P2-03 (${label}): saveImage never called`)
      assert.equal(observedOversized, false, `R8-P2-03 (${label}): no matching present observation`)
      assert.equal(
        [...touchesForImageTests.touches(agent as never).values()].some((e) => e.path.endsWith('oversized.png')),
        false,
        `R8-P2-03 (${label}): no matching restore-eligible touch`,
      )
    } finally {
      host.fs.readBytes = origReadBytesOversized
      host.get = origHostGet
      offObsOver()
    }
  }

  // Round 8 R8-P2-02: Cancellation immediately after `ctx.fs.readBytes()` resolves MUST reject
  // with exact abort reason and NEVER invoke `attachments.saveImage()`, emit present observation,
  // or record a restore-eligible touch!
  const abortAfterBytesImg = join(workspace, 'abort-after-readbytes.png')
  await writeFile(abortAfterBytesImg, ONE_PIXEL_PNG)
  let saveCallsAfterBytesAbort = 0
  let observedAfterBytesAbort = false
  const offObsBytes = host.on('fs/observed', (target: { displayPath?: string }, obs: { kind: string }) => {
    if (obs.kind === 'present' && String(target?.displayPath ?? '').endsWith('abort-after-readbytes.png')) {
      observedAfterBytesAbort = true
    }
  })
  const origReadBytes = host.fs.readBytes.bind(host.fs)
  const origSaveForBytesAbort = host.attachments.saveImage.bind(host.attachments)
  const bytesAbortCtrl = new AbortController()
  const bytesAbortReason = new Error('post-readbytes-image-abort-exact')
  let interceptedReadBytes = false
  host.fs.readBytes = async (target: unknown, sig?: AbortSignal, cap?: number) => {
    const data = await origReadBytes(target, sig, cap)
    if (!interceptedReadBytes && String((target as { displayPath?: string })?.displayPath ?? '').endsWith('abort-after-readbytes.png')) {
      interceptedReadBytes = true
      bytesAbortCtrl.abort(bytesAbortReason)
    }
    return data
  }
  host.attachments.saveImage = async (...args: unknown[]) => {
    saveCallsAfterBytesAbort += 1
    return origSaveForBytesAbort(...args)
  }
  try {
    await assert.rejects(
      readTool.execute(
        { file_path: abortAfterBytesImg },
        { callId: 'img-readbytes-abort', name: 'Read', arguments: { file_path: abortAfterBytesImg }, signal: bytesAbortCtrl.signal, agent },
      ),
      (err: unknown) => err === bytesAbortReason,
      'Round 8 R8-P2-02: image Read cancelled after readBytes rejects with exact abort reason',
    )
    assert.equal(interceptedReadBytes, true)
    assert.equal(saveCallsAfterBytesAbort, 0, 'Round 8 R8-P2-02: saveImage must never be called after post-readBytes abort')
    assert.equal(observedAfterBytesAbort, false, 'Round 8 R8-P2-02: no present observation emitted')
    const { zcodeFileTouches: touchesForBytes } = await import('../../src/tools/index.ts')
    assert.equal(
      [...touchesForBytes.touches(agent as never).values()].some((entry) => entry.path.endsWith('abort-after-readbytes.png')),
      false,
      'Round 8 R8-P2-02: no restore-eligible touch recorded',
    )
  } finally {
    host.fs.readBytes = origReadBytes
    host.attachments.saveImage = origSaveForBytesAbort
    offObsBytes()
  }

  // Invalid PNG bytes fail cleanly.
  const corrupt = join(workspace, 'corrupt.png')
  await writeFile(corrupt, 'not-a-png')
  await assert.rejects(call('Read', { file_path: corrupt }))

  // Round 4 P2-09: Aborting during a pending `attachments.saveImage()` call MUST reject with
  // the abort reason and publish NEITHER a present `fs/observed` event NOR a restore-eligible touch.
  const abortImg = join(workspace, 'abort-save.png')
  await writeFile(abortImg, ONE_PIXEL_PNG)
  const origSaveImage = host.attachments.saveImage.bind(host.attachments)
  let saveStartedResolve!: () => void
  const saveStarted = new Promise<void>((resolve) => { saveStartedResolve = resolve })
  let releaseSave!: () => void
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve })
  host.attachments.saveImage = async (...args: unknown[]) => {
    saveStartedResolve()
    await saveGate
    return origSaveImage(...args)
  }
  let observedAbortImg = false
  const offObs = host.on('fs/observed', (target: { displayPath?: string }, obs: { kind: string }) => {
    if (obs.kind === 'present' && String(target?.displayPath ?? '').endsWith('abort-save.png')) {
      observedAbortImg = true
    }
  })
  const abortCtrl = new AbortController()
  const abortReason = new Error('image-save-cancelled')
  try {
    const pendingRead = readTool.execute(
      { file_path: abortImg },
      { callId: 'img-abort', name: 'Read', arguments: { file_path: abortImg }, signal: abortCtrl.signal, agent },
    )
    await saveStarted
    abortCtrl.abort(abortReason)
    releaseSave()
    await assert.rejects(pendingRead, (err: unknown) => err === abortReason)
    assert.equal(observedAbortImg, false, 'Round 4 P2-09: cancelled image Read must not publish present fs/observed')
    const { zcodeFileTouches } = await import('../../src/tools/index.ts')
    const touchesAfter = [...zcodeFileTouches.touches(agent as never).values()]
    assert.ok(
      !touchesAfter.some((entry) => entry.path.endsWith('abort-save.png')),
      'Round 4 P2-09: cancelled image Read must not record a restore-eligible touch',
    )
  } finally {
    offObs()
    host.attachments.saveImage = origSaveImage
  }
})

await test('Bash formats exit-0 cleanly, non-zero with Exit code N, timeout durations, and aborts per upstream ZCode', () => {
  assert.equal(formatBashTimeoutDuration(0), '0s')
  assert.equal(formatBashTimeoutDuration(0.5), '0.0s')
  assert.equal(formatBashTimeoutDuration(1_500), '1s')
  assert.equal(formatBashTimeoutDuration(60_000), '1m 0s')
  assert.equal(formatBashTimeoutDuration(125_400), '2m 5s')
  assert.equal(formatBashTimeoutDuration(3_661_000), '1h 1m 1s')

  assert.equal(
    formatBashRenderText({ stdout: '\nhello\n', stderr: '', status: 'completed', exitCode: 0 }),
    'hello',
  )
  assert.equal(
    formatBashRenderText({ stdout: 'out', stderr: 'err', status: 'failed', exitCode: 2 }),
    'Exit code 2\nout\nerr',
  )
  assert.equal(
    formatBashRenderText({ stdout: '', stderr: '', status: 'cancelled', timedOut: true, timeoutMs: 120_000 }),
    'Command timed out after 2m 0s',
  )
  assert.equal(
    formatBashRenderText({ stdout: 'partial', stderr: '', status: 'cancelled', aborted: true, interrupted: true }),
    'partial\n<error>Command was aborted before completion</error>',
  )
})

await test('Grep supports -A/-B/-C/context precedence, -n:false, -o, type, multiline, 20 KB UTF-8 cap, and stderr errors', async (t) => {
  const { call, workspace } = await toolHost(t, { searchMode: 'tools' })
  await mkdir(join(workspace, 'src'), { recursive: true })
  await writeFile(join(workspace, 'src/sample.ts'), 'line1\nfoo_one\nbar_two\nline4\nline5\n', 'utf8')
  await writeFile(join(workspace, 'src/sample.py'), 'foo_one\n', 'utf8')

  // -A / -B override context / -C; context overrides -C
  const ctxPrecedence = await call('Grep', {
    pattern: 'foo_one',
    path: join(workspace, 'src/sample.ts'),
    output_mode: 'content',
    context: 1,
    '-C': 3,
  })
  assert.match(ctxPrecedence.content, /1-line1/)
  assert.match(ctxPrecedence.content, /2:foo_one/)
  assert.match(ctxPrecedence.content, /3-bar_two/)
  assert.doesNotMatch(ctxPrecedence.content, /4-line4/, 'context must take precedence over -C')
  assert.equal(ctxPrecedence.numMatches, 1, 'numMatches counts actual matches, excluding context lines')

  const ctxRes = await call('Grep', {
    pattern: 'foo_one',
    path: join(workspace, 'src/sample.ts'),
    output_mode: 'content',
    '-C': 2,
    '-B': 1,
    '-A': 1,
  })
  assert.match(ctxRes.content, /1-line1/)
  assert.match(ctxRes.content, /2:foo_one/)
  assert.match(ctxRes.content, /3-bar_two/)
  assert.doesNotMatch(ctxRes.content, /4-line4/)
  assert.equal(ctxRes.numMatches, 1)

  // -n: false omits line numbers
  const noLineNo = await call('Grep', {
    pattern: 'foo_one',
    path: join(workspace, 'src/sample.ts'),
    output_mode: 'content',
    '-n': false,
  })
  assert.ok(!noLineNo.content.includes(':2:'), `line number should be omitted: ${noLineNo.content}`)
  assert.ok(noLineNo.content.includes('foo_one'))

  // -o prints only matching text
  const onlyMatch = await call('Grep', {
    pattern: 'foo_[a-z]+',
    path: join(workspace, 'src/sample.ts'),
    output_mode: 'content',
    '-o': true,
  })
  assert.match(onlyMatch.content, /:2:foo_one$/)

  // type filters by ripgrep file type
  const pyOnly = await call('Grep', {
    pattern: 'foo_one',
    path: join(workspace, 'src'),
    type: 'py',
  })
  assert.deepEqual(pyOnly.filenames, ['src/sample.py'])

  // P2-05: multiline pagination keeps multiline matches intact (never split across pages),
  // counts actual matches accurately, and marks offset > 0 as truncated even at the end.
  const multiFile = join(workspace, 'src/multi.txt')
  await writeFile(multiFile, 'hdr\nALPHA_1\nBETA_1\nsep\nALPHA_2\nBETA_2\nend\n', 'utf8')
  const multiPage1 = await call('Grep', {
    pattern: 'ALPHA_[0-9]\\nBETA_[0-9]',
    path: multiFile,
    output_mode: 'content',
    multiline: true,
    head_limit: 1,
    offset: 0,
  })
  assert.equal(multiPage1.numMatches, 2, 'counts 2 logical multiline matches (not 4 lines)')
  assert.equal(multiPage1.truncated, true)
  assert.match(multiPage1.content, /2:ALPHA_1\n.*3:BETA_1/)
  assert.doesNotMatch(multiPage1.content, /ALPHA_2/)

  const multiPage2 = await call('Grep', {
    pattern: 'ALPHA_[0-9]\\nBETA_[0-9]',
    path: multiFile,
    output_mode: 'content',
    multiline: true,
    head_limit: 1,
    offset: 1,
  })
  assert.equal(multiPage2.numMatches, 2)
  assert.equal(multiPage2.truncated, true, 'offset > 0 must set truncated: true even when reaching the end')
  assert.match(multiPage2.content, /5:ALPHA_2\n.*6:BETA_2/)
  assert.doesNotMatch(multiPage2.content, /ALPHA_1/)

  // P2-04: files_with_matches exceeding 20 KB preserves whole filenames intact and puts notice only in render.
  const manyDir = join(workspace, 'src/many')
  await mkdir(manyDir, { recursive: true })
  const createdFiles = new Set<string>()
  await Promise.all(
    Array.from({ length: 240 }, (_, i) => {
      const name = `file-${String(i).padStart(3, '0')}-${'segment_'.repeat(11)}.txt`
      createdFiles.add(`src/many/${name}`)
      return writeFile(join(manyDir, name), 'MATCH_MANY\n', 'utf8')
    }),
  )
  const cappedFiles = await call('Grep', {
    pattern: 'MATCH_MANY',
    path: manyDir,
    output_mode: 'files_with_matches',
    head_limit: 0,
  })
  assert.equal(cappedFiles.truncated, true)
  assert.equal(cappedFiles.numFiles, cappedFiles.filenames.length, 'numFiles must equal kept filenames length')
  assert.ok(cappedFiles.filenames.length > 0 && cappedFiles.filenames.length < 240)
  for (const name of cappedFiles.filenames) {
    assert.ok(createdFiles.has(name), `every returned filename must be an intact real path, got: ${name}`)
    assert.ok(!name.includes('… output truncated'), 'truncation notice must never appear inside filenames[]')
  }
  assert.ok(Buffer.byteLength(cappedFiles.filenames.join('\n'), 'utf8') <= MAX_GREP_MODEL_BYTES)

  // 20 KB UTF-8 byte cap in content mode sets truncated: true and stays <= MAX_GREP_MODEL_BYTES
  const huge = join(workspace, 'src/huge.txt')
  await writeFile(huge, Array.from({ length: 120 }, (_, i) => `HIT_${i}_${'你'.repeat(80)}`).join('\n'), 'utf8')
  const capped = await call('Grep', {
    pattern: 'HIT_',
    path: huge,
    output_mode: 'content',
    head_limit: 0,
  })
  assert.equal(capped.truncated, true)
  assert.ok(Buffer.byteLength(capped.content, 'utf8') <= MAX_GREP_MODEL_BYTES)
  assert.ok(capped.content.endsWith('\n… output truncated'))
  assert.ok(!capped.content.includes('\uFFFD'))

  // Unsupported rg type propagates stderr error explicitly
  await assert.rejects(
    call('Grep', { pattern: 'foo', path: join(workspace, 'src'), type: 'definitely_not_a_real_rg_type_xyz' }),
    /unrecognized file type|definitely_not_a_real_rg_type_xyz/i,
  )
})

await test('Grep Round 2 regressions: 200k-line multiline no RangeError, linear -o, 3 MiB spill non-empty notice, -o zero-width & pagination, POSIX newline filenames', { timeout: 60_000 }, async (t) => {
  const { host, call, workspace, agent } = await toolHost(t, { searchMode: 'tools' })
  await mkdir(join(workspace, 'r2'), { recursive: true })

  // P1-01: Single multiline match spanning 200,000 short lines must NOT throw RangeError and must stay <= 20 KB.
  const hugeMulti = join(workspace, 'r2', 'multiline-200k.txt')
  await writeFile(hugeMulti, `START\n${'x\n'.repeat(200_000)}END\n`, 'utf8')
  const hugeMultiRes = await call('Grep', {
    pattern: 'START[\\s\\S]*END',
    path: hugeMulti,
    output_mode: 'content',
    multiline: true,
    head_limit: 0,
  })
  assert.equal(hugeMultiRes.truncated, true)
  assert.ok(Buffer.byteLength(hugeMultiRes.content, 'utf8') <= MAX_GREP_MODEL_BYTES)
  assert.ok(hugeMultiRes.content.includes('START'))

  // P1-02: Long unmatched prefix followed by thousands of same-line `-o` matches runs in linear time.
  const linearOnly = join(workspace, 'r2', 'linear-only.txt')
  await writeFile(linearOnly, `${'z'.repeat(100_000)}${'ab'.repeat(5_000)}\n`, 'utf8')
  const t0 = Date.now()
  const linearRes = await call('Grep', {
    pattern: 'ab',
    path: linearOnly,
    output_mode: 'content',
    '-o': true,
    head_limit: 0,
  })
  assert.ok(Date.now() - t0 < 10_000, 'P1-02: -o submatch line-offset computation must be linear time')
  assert.equal(linearRes.numMatches, 5_000)
  assert.ok(Buffer.byteLength(linearRes.content, 'utf8') <= MAX_GREP_MODEL_BYTES)

  // P1-03: Real-ripgrep matching 3 MiB single line exceeding shell capture limit must return explicit truncation notice (never empty).
  const spillLine = join(workspace, 'r2', 'spill-3mb.txt')
  await writeFile(spillLine, `NEEDLE${'q'.repeat(3 * 1024 * 1024)}\n`, 'utf8')
  const spillRes = await call('Grep', {
    pattern: 'NEEDLE',
    path: spillLine,
    output_mode: 'content',
    head_limit: 0,
  })
  assert.equal(spillRes.truncated, true, 'P1-03: 3 MiB spilled capture sets truncated: true')
  assert.equal(spillRes.content, '… output truncated', 'P1-03: spilled capture with 0 surviving records emits explicit truncation notice')
  const grepTool = host.tools.get('Grep', agent)
  const spillRendered = grepTool.output.render({ pattern: 'NEEDLE', output_mode: 'content' }, spillRes)
  assert.equal(spillRendered[0].text, '… output truncated', 'P1-03: rendered model block is non-empty truncation notice')

  // P1-04 / Round 3 P1-02: Zero-width `-o` matches are suppressed; multiple `-o` matches on one line
  // paginate 1 match per page BOTH without context AND with context (`context: 1`, `-B`/`-A`, `-n: false`).
  const onlyLine = join(workspace, 'r2', 'only-multi.txt')
  await writeFile(onlyLine, 'before\nfoo1 bar foo2 baz foo3\nafter\n', 'utf8')
  const zeroWidth = await call('Grep', {
    pattern: '^',
    path: onlyLine,
    output_mode: 'content',
    '-o': true,
    context: 1,
  })
  assert.equal(zeroWidth.numMatches, 0, 'P1-04: zero-length -o matches (even with context) must be suppressed')
  assert.equal(zeroWidth.content, '')

  const onlyPage1 = await call('Grep', {
    pattern: 'foo[0-9]',
    path: onlyLine,
    output_mode: 'content',
    '-o': true,
    head_limit: 1,
    offset: 0,
  })
  assert.equal(onlyPage1.numMatches, 3)
  assert.equal(onlyPage1.truncated, true)
  assert.match(onlyPage1.content, /:2:foo1$/)
  assert.doesNotMatch(onlyPage1.content, /foo2/)

  const onlyPage2 = await call('Grep', {
    pattern: 'foo[0-9]',
    path: onlyLine,
    output_mode: 'content',
    '-o': true,
    head_limit: 1,
    offset: 1,
  })
  assert.equal(onlyPage2.numMatches, 3)
  assert.equal(onlyPage2.truncated, true)
  assert.match(onlyPage2.content, /:2:foo2$/)
  assert.doesNotMatch(onlyPage2.content, /foo1|foo3/)

  // Round 3 P1-02: `-o` + `context: 1` + `head_limit: 1` paginates per individual submatch with context attached!
  const onlyCtxPage1 = await call('Grep', {
    pattern: 'foo[0-9]',
    path: onlyLine,
    output_mode: 'content',
    '-o': true,
    context: 1,
    head_limit: 1,
    offset: 0,
  })
  assert.equal(onlyCtxPage1.numMatches, 3)
  assert.equal(onlyCtxPage1.truncated, true)
  assert.match(onlyCtxPage1.content, /1-before\n.*2:foo1\n.*3-after/)
  assert.doesNotMatch(onlyCtxPage1.content, /foo2|foo3/)

  const onlyCtxPage2 = await call('Grep', {
    pattern: 'foo[0-9]',
    path: onlyLine,
    output_mode: 'content',
    '-o': true,
    context: 1,
    head_limit: 1,
    offset: 1,
  })
  assert.equal(onlyCtxPage2.numMatches, 3)
  assert.match(onlyCtxPage2.content, /1-before\n.*2:foo2\n.*3-after/)
  assert.doesNotMatch(onlyCtxPage2.content, /foo1|foo3/)

  const onlyNoNumBefore = await call('Grep', {
    pattern: 'foo1',
    path: onlyLine,
    output_mode: 'content',
    '-o': true,
    '-n': false,
    '-B': 1,
    '-A': 0,
  })
  assert.match(onlyNoNumBefore.content, /-before\n.*:foo1$/)
  assert.doesNotMatch(onlyNoNumBefore.content, /:2:|after/)

  // Round 4 P1-01 / Round 5 P2-04: Selecting multiple `-o` matches with overlapping context MUST
  // deduplicate shared context lines, preserve exact fragment ordering, handle consecutive matching
  // lines, emit `--` ONLY between genuinely disjoint hunks, and keep shared 4 KB context within 20 KB!
  const onlyCtxAll3 = await call('Grep', {
    pattern: 'foo[0-9]',
    path: onlyLine,
    output_mode: 'content',
    '-o': true,
    context: 1,
    head_limit: 3,
  })
  assert.equal(onlyCtxAll3.numMatches, 3)
  assert.equal(onlyCtxAll3.truncated, false)
  assert.equal(
    onlyCtxAll3.content,
    [
      'r2/only-multi.txt-1-before',
      'r2/only-multi.txt:2:foo1',
      'r2/only-multi.txt:2:foo2',
      'r2/only-multi.txt:2:foo3',
      'r2/only-multi.txt-3-after',
    ].join('\n'),
    'Round 5 P2-04: exact ordered same-line -o fragments with deduplicated shared context',
  )

  const adjCtxFile = join(workspace, 'r2', 'only-adj-ctx.txt')
  await writeFile(adjCtxFile, 'ctx0\nmatchA\nmidctx\nmatchB\nctx4\n', 'utf8')
  const adjRes = await call('Grep', {
    pattern: 'match[AB]',
    path: adjCtxFile,
    output_mode: 'content',
    '-o': true,
    context: 1,
    head_limit: 2,
  })
  assert.equal(
    adjRes.content,
    [
      'r2/only-adj-ctx.txt-1-ctx0',
      'r2/only-adj-ctx.txt:2:matchA',
      'r2/only-adj-ctx.txt-3-midctx',
      'r2/only-adj-ctx.txt:4:matchB',
      'r2/only-adj-ctx.txt-5-ctx4',
    ].join('\n'),
  )

  // Genuinely consecutive matching lines (`before / matchA / matchB / after`) + disjoint hunks!
  const consecFile = join(workspace, 'r2', 'only-consec.txt')
  await writeFile(consecFile, 'before\nmatchA\nmatchB\nafter\ngap1\ngap2\ngap3\nfarBefore\nmatchC\nfarAfter\n', 'utf8')
  const consecRes = await call('Grep', {
    pattern: 'match[ABC]',
    path: consecFile,
    output_mode: 'content',
    '-o': true,
    context: 1,
    head_limit: 3,
  })
  assert.equal(
    consecRes.content,
    [
      'r2/only-consec.txt-1-before',
      'r2/only-consec.txt:2:matchA',
      'r2/only-consec.txt:3:matchB',
      'r2/only-consec.txt-4-after',
      '--',
      'r2/only-consec.txt-8-farBefore',
      'r2/only-consec.txt:9:matchC',
      'r2/only-consec.txt-10-farAfter',
    ].join('\n'),
    'Round 5 P2-04: consecutive matching lines share one hunk and disjoint hunk gets exactly one --',
  )

  // Large shared context (~4 KB before + ~4 KB after): 3 matches fit comfortably in ~8 KB when deduplicated.
  const bigSharedCtxFile = join(workspace, 'r2', 'only-big-shared.txt')
  const bigBefore = 'B'.repeat(4000)
  const bigAfter = 'A'.repeat(4000)
  await writeFile(bigSharedCtxFile, `${bigBefore}\nfoo1 foo2 foo3\n${bigAfter}\n`, 'utf8')
  const bigSharedRes = await call('Grep', {
    pattern: 'foo[0-9]',
    path: bigSharedCtxFile,
    output_mode: 'content',
    '-o': true,
    context: 1,
    head_limit: 3,
  })
  assert.equal(bigSharedRes.truncated, false, 'Round 4 P1-01: deduplicated shared 4 KB context fits without truncation')
  assert.equal(
    bigSharedRes.content,
    [
      `r2/only-big-shared.txt-1-${bigBefore}`,
      'r2/only-big-shared.txt:2:foo1',
      'r2/only-big-shared.txt:2:foo2',
      'r2/only-big-shared.txt:2:foo3',
      `r2/only-big-shared.txt-3-${bigAfter}`,
    ].join('\n'),
  )

  // Round 4 P1-02 / Round 5 P2-01: Sparse large context window (`-A 1_000_000`) over 5,000 matches with 0
  // captured context lines performs O(1) lookup ops; invalid context args are rejected ONLY in content mode
  // and ignored in `files_with_matches` and `count` modes!
  const sparseMatchEvent = JSON.stringify({
    type: 'match',
    data: {
      path: { text: 'sparse.txt' },
      lines: { text: `${'ab'.repeat(5_000)}\n` },
      line_number: 1,
      submatches: Array.from({ length: 5_000 }, (_, i) => ({ match: { text: 'ab' }, start: i * 2, end: i * 2 + 2 })),
    },
  })
  const tSparse = Date.now()
  const parsedSparse = parseRgJsonContent(
    { text: `${sparseMatchEvent}\n`, truncated: false },
    workspace,
    { showLineNumbers: true, onlyMatching: true, groupContext: true, beforeContext: 0, afterContext: 1_000_000 },
  )
  const renderedSparse = renderGrepContentPage(parsedSparse.records, {
    hasContext: true,
    beforeContext: 0,
    afterContext: 1_000_000,
    stdoutTruncated: false,
  })
  assert.ok(Date.now() - tSparse < 2_000, 'Round 4 P1-02: sparse -A 1_000_000 over 5,000 matches must not stall')
  assert.ok(renderedSparse.contextLookupOps <= 10, `Round 4 P1-02: expected O(1) sparse lookup ops, got ${renderedSparse.contextLookupOps}`)
  await assert.rejects(
    call('Grep', { pattern: 'foo', path: onlyLine, output_mode: 'content', '-A': -1 }),
    /non-negative safe integer/i,
  )
  await assert.rejects(
    call('Grep', { pattern: 'foo', path: onlyLine, output_mode: 'content', '-B': 1.5 }),
    /non-negative safe integer/i,
  )
  await assert.rejects(
    call('Grep', { pattern: 'foo', path: onlyLine, output_mode: 'content', context: Number.MAX_SAFE_INTEGER + 1 }),
    /non-negative safe integer/i,
  )
  // Round 5 P2-01 / Round 6 R6-P3-01: Context args MUST be ignored in `count` and `files_with_matches`
  // modes across negative, fractional, and unsafe-integer values, matching baseline results identically!
  const baselineCount = await call('Grep', { pattern: 'foo', path: onlyLine, output_mode: 'count' })
  const baselineFiles = await call('Grep', { pattern: 'foo', path: onlyLine, output_mode: 'files_with_matches' })
  for (const invalidVal of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const cRes = await call('Grep', { pattern: 'foo', path: onlyLine, output_mode: 'count', '-A': invalidVal, '-B': invalidVal, '-C': invalidVal, context: invalidVal })
    assert.equal(cRes.numMatches, baselineCount.numMatches, `count mode ignores invalid context=${invalidVal}`)
    assert.equal(cRes.content, baselineCount.content)
    const fRes = await call('Grep', { pattern: 'foo', path: onlyLine, output_mode: 'files_with_matches', '-A': invalidVal, '-B': invalidVal, '-C': invalidVal, context: invalidVal })
    assert.equal(fRes.numFiles, baselineFiles.numFiles, `files_with_matches mode ignores invalid context=${invalidVal}`)
    assert.deepEqual(fRes.filenames, baselineFiles.filenames)
  }

  // Round 3 P1-01: Platform-independent count-mode `numMatches` aggregates total matches across all files (even when paginated)!
  const countDir = join(workspace, 'r2', 'counts')
  await mkdir(countDir, { recursive: true })
  await writeFile(join(countDir, 'a.txt'), 'COUNT_HIT\nCOUNT_HIT\n', 'utf8')
  await writeFile(join(countDir, 'b.txt'), 'COUNT_HIT\nCOUNT_HIT\nCOUNT_HIT\n', 'utf8')
  const countAll = await call('Grep', { pattern: 'COUNT_HIT', path: countDir, output_mode: 'count' })
  assert.equal(countAll.numFiles, 2)
  assert.equal(countAll.numMatches, 5, 'Round 3 P1-01: count mode numMatches sums actual counts across all files')
  const countPaginated = await call('Grep', { pattern: 'COUNT_HIT', path: countDir, output_mode: 'count', head_limit: 1 })
  assert.equal(countPaginated.numFiles, 1)
  assert.equal(countPaginated.numMatches, 5, 'Round 3 P1-01: count mode numMatches reports pre-page sum even with head_limit: 1')
  assert.equal(countPaginated.truncated, true)

  // Round 5 P1-01 & P2-03 / Round 6 R6-P2-03 & R6-P2-04: Independent per-character-class
  // serialized card-budget proofs with prefix + maximality + well-formedness + presentationMeta
  // verification, an independently deadline-enforced child-process termination proof for
  // `'🚀'.repeat(32_768)`, AND exact 5-file aggregate budget verification!
  const cardTestDir = join(workspace, 'r2', 'card-budget')
  await mkdir(cardTestDir, { recursive: true })
  const asciiCardFile = join(cardTestDir, 'ascii.txt')
  const escapedCardFile = join(cardTestDir, 'escaped.txt')
  const utf8CardFile = join(cardTestDir, 'utf8.txt')
  const rocketCardFile = join(workspace, 'a')
  const asciiRaw = `BIGCARD_ASCII_${'k'.repeat(200_000)}`
  const escapedRaw = `BIGCARD_ESC_${'"\\'.repeat(80_000)}`
  const utf8Raw = `BIGCARD_UTF8_${'中'.repeat(60_000)}`
  await writeFile(asciiCardFile, `${asciiRaw}\n`, 'utf8')
  await writeFile(escapedCardFile, `${escapedRaw}\n`, 'utf8')
  await writeFile(utf8CardFile, `${utf8Raw}\n`, 'utf8')
  await writeFile(rocketCardFile, `${'🚀'.repeat(32_768)}\n`, 'utf8')

  for (const [label, targetFile, pattern, prefix, originalLine] of [
    ['ASCII', asciiCardFile, 'BIGCARD_ASCII_', 'BIGCARD_ASCII_', asciiRaw],
    ['JSON quotes+backslashes', escapedCardFile, 'BIGCARD_ESC_', 'BIGCARD_ESC_', escapedRaw],
    ['3-byte UTF-8', utf8CardFile, 'BIGCARD_UTF8_', 'BIGCARD_UTF8_', utf8Raw],
  ] as const) {
    const res = await call('Grep', { pattern, path: targetFile, output_mode: 'content' })
    assert.ok(Buffer.byteLength(res.content, 'utf8') <= MAX_GREP_MODEL_BYTES)
    assert.equal(res.cardFiles.length, 1, `Round 6 R6-P2-03 (${label}): cardFiles must be non-empty`)
    const retainedLine = res.cardFiles[0].matches[0].line as string
    assert.ok(retainedLine.startsWith(prefix), `Round 6 R6-P2-03 (${label}): must retain original prefix ${prefix}`)
    assert.ok(retainedLine.endsWith('…'), `Round 6 R6-P2-03 (${label}): clipped line ends with ellipsis`)
    assert.equal(retainedLine.isWellFormed(), true, `Round 6 R6-P2-03 (${label}): well-formed UTF-16`)
    assert.ok(!retainedLine.includes('\uFFFD'), `Round 6 R6-P2-03 (${label}): no replacement chars`)
    const retainedPrefix = retainedLine.slice(0, -1)
    assert.ok(originalLine.startsWith(retainedPrefix), `Round 6 R6-P2-03 (${label}): retained text is an exact prefix of original line`)
    const bytes = Buffer.byteLength(JSON.stringify(res.cardFiles), 'utf8')
    assert.ok(bytes <= 128 * 1024, `Round 6 R6-P2-03 (${label}): serialized cardFiles must be <= 131072B, got ${bytes}`)
    // Maximality proof: adding the very next complete code point from originalLine would exceed 128 KiB!
    const nextCp = originalLine.codePointAt(retainedPrefix.length)
    assert.ok(nextCp !== undefined)
    const nextChar = String.fromCodePoint(nextCp)
    const extendedCard = [{ path: res.cardFiles[0].path, matches: [{ lineNumber: 1, line: `${retainedPrefix}${nextChar}…` }] }]
    assert.ok(
      Buffer.byteLength(JSON.stringify(extendedCard), 'utf8') > 128 * 1024,
      `Round 6 R6-P2-03 (${label}): clipping must be maximal (1 more char would exceed 128 KiB)`,
    )
    const meta = grepTool.output.presentationMeta({ pattern, output_mode: 'content' }, res)
    assert.equal(meta?.shape, 'matches', `Round 6 R6-P2-03 (${label}): presentationMeta shape`)
    assert.ok(Buffer.byteLength(JSON.stringify(meta), 'utf8') <= 64 * 1024)
    assert.equal(meta.truncated, true, `Round 6 R6-P2-03 (${label}): 128 KiB match exceeds 64 KiB presentation budget -> truncated`)
    assert.equal(meta.total, 1, `Round 6 R6-P2-03 (${label}): total reports 1 match truthfully`)
  }

  // Round 5 P1-01 & Round 6 R6-P2-04: Independently deadline-enforced child-process termination
  // proof for `'🚀'.repeat(32_768)` (parent kills child with SIGKILL if synchronous loop stalls!)
  {
    const { spawn } = await import('node:child_process')
    const { pathToFileURL } = await import('node:url')
    const toolsUrl = pathToFileURL(join(process.cwd(), 'src', 'tools', 'index.ts')).href
    const childCode = [
      `import { parseRgJsonContent, renderGrepContentPage } from ${JSON.stringify(toolsUrl)};`,
      `const rocket = '🚀'.repeat(32_768);`,
      `const line = JSON.stringify({ type: 'match', data: { path: { text: 'a' }, lines: { text: rocket + '\\n' }, line_number: 1, submatches: [{ match: { text: '🚀' }, start: 0, end: 4 }] } });`,
      `const parsed = parseRgJsonContent({ text: line + '\\n', truncated: false }, ${JSON.stringify(workspace)}, { showLineNumbers: true, onlyMatching: false, groupContext: false, beforeContext: 0, afterContext: 0 });`,
      `const rendered = renderGrepContentPage(parsed.records, { hasContext: false, beforeContext: 0, afterContext: 0, stdoutTruncated: false });`,
      `const retained = rendered.cardFiles[0]?.matches[0]?.line ?? '';`,
      `process.stdout.write(JSON.stringify({ bytes: Buffer.byteLength(JSON.stringify(rendered.cardFiles), 'utf8'), isWellFormed: retained.isWellFormed(), hasReplacement: retained.includes('\\uFFFD'), exactMatch: retained === '🚀'.repeat(32_754) + '…' }));`,
    ].join('\n')
    const childOut = await new Promise<string>((resolveChild, rejectChild) => {
      const child = spawn(process.execPath, ['--import', './test/fixtures/register-native-peers.ts', '--input-type=module', '-e', childCode], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (c) => { out += String(c) })
      child.stderr.on('data', (c) => { err += String(c) })
      const deadlineTimer = setTimeout(() => {
        child.kill('SIGKILL')
        rejectChild(new Error('Round 6 R6-P2-04: child exceeded independent 10s deadline (infinite loop regression!)'))
      }, 10_000)
      child.on('error', (e) => { clearTimeout(deadlineTimer); rejectChild(e) })
      child.on('close', (code) => {
        clearTimeout(deadlineTimer)
        if (code !== 0) rejectChild(new Error(`child exited ${code}: ${err}`))
        else resolveChild(out)
      })
    })
    const childSummary = JSON.parse(childOut) as { bytes: number; isWellFormed: boolean; hasReplacement: boolean; exactMatch: boolean }
    assert.equal(childSummary.bytes, 128 * 1024, 'Round 6 R6-P2-04: child process verifies exact 131,072-byte rocket card')
    assert.equal(childSummary.exactMatch, true, 'Round 6 R6-P2-04: child process verifies exact 32,754 rockets + ellipsis')
    assert.equal(childSummary.isWellFormed, true)
    assert.equal(childSummary.hasReplacement, false)
  }

  // Also keep full registered-tool end-to-end rocket verification!
  const rocketRes = await call('Grep', { pattern: '^🚀', path: rocketCardFile, output_mode: 'content' })
  const rocketBytes = Buffer.byteLength(JSON.stringify(rocketRes.cardFiles), 'utf8')
  assert.equal(rocketBytes, 128 * 1024, 'Round 5 P1-01: serialized rocket cardFiles hits exact 131,072-byte cap')
  const retainedRocket = rocketRes.cardFiles[0]?.matches[0]?.line as string
  assert.equal(retainedRocket, `${'🚀'.repeat(32_754)}…`, 'Round 5 P1-01: retains exact 32,754 rockets + ellipsis without splitting surrogate pair')
  assert.equal(retainedRocket.isWellFormed(), true, 'Round 5 P1-01: no unpaired UTF-16 surrogates')
  assert.ok(!retainedRocket.includes('\uFFFD'))
  const rocketMeta = grepTool.output.presentationMeta({ pattern: '^🚀', output_mode: 'content' }, rocketRes)
  assert.ok(rocketMeta !== undefined && Buffer.byteLength(JSON.stringify(rocketMeta), 'utf8') <= 64 * 1024)

  // Multi-file aggregate budget (Round 6 R6-P2-03): 5 files of 32,010B ASCII each cross 128 KiB
  // together -> MUST retain all 5 files (4 complete + 1 clipped), hit EXACTLY 131,072 serialized bytes,
  // and produce bounded presentation metadata!
  const multiCardDir = join(workspace, 'r2', 'card-multi')
  await mkdir(multiCardDir, { recursive: true })
  const multiFullLine = `MULTICARD_${'m'.repeat(32_000)}`
  for (let i = 0; i < 5; i += 1) {
    await writeFile(join(multiCardDir, `m${i}.txt`), `${multiFullLine}\n`, 'utf8')
  }
  const multiCardRes = await call('Grep', { pattern: 'MULTICARD_', path: multiCardDir, output_mode: 'content' })
  assert.equal(multiCardRes.cardFiles.length, 5, 'Round 6 R6-P2-03: 5th file must be clipped into remaining budget, not dropped')
  assert.equal(Buffer.byteLength(JSON.stringify(multiCardRes.cardFiles), 'utf8'), 128 * 1024, 'Round 6 R6-P2-03: 5-file ASCII aggregate hits exact 131,072B cap')
  const completeMulti = multiCardRes.cardFiles.filter((f: any) => f.matches[0]?.line === multiFullLine)
  const clippedMulti = multiCardRes.cardFiles.filter((f: any) => f.matches[0]?.line !== multiFullLine && f.matches[0]?.line.startsWith('MULTICARD_') && f.matches[0]?.line.endsWith('…'))
  assert.equal(completeMulti.length, 4, 'Round 6 R6-P2-03: exactly 4 complete files')
  assert.equal(clippedMulti.length, 1, 'Round 6 R6-P2-03: exactly 1 clipped 5th file')
  const multiMeta = grepTool.output.presentationMeta({ pattern: 'MULTICARD_', output_mode: 'content' }, multiCardRes)
  assert.equal(multiMeta?.shape, 'matches')
  assert.ok(Buffer.byteLength(JSON.stringify(multiMeta), 'utf8') <= 64 * 1024)
  assert.equal(multiMeta.truncated, true)
  assert.equal(multiMeta.total, 5)
  assert.ok(multiMeta.files.length >= 1 && multiMeta.files[0].matches[0].line.startsWith('MULTICARD_'), 'Round 6 R6-P2-03: presentationMeta preserves meaningful 32 KiB file prefix inside 64 KiB cap')

  // P2-07: Two-line file where line 1 is > 200 KiB and line 2 is `HIT_visible`; selecting page 2
  // (`offset: 1, head_limit: 1`) MUST still populate `cardFiles` and presentationMeta for `HIT_visible`!
  const pagedCardFile = join(workspace, 'r2', 'paged-card.txt')
  await writeFile(pagedCardFile, `HIT_${'x'.repeat(200_000)}\nHIT_visible\n`, 'utf8')
  const page2Card = await call('Grep', {
    pattern: 'HIT_',
    path: pagedCardFile,
    output_mode: 'content',
    offset: 1,
    head_limit: 1,
  })
  assert.equal(page2Card.cardFiles.length, 1, 'Round 4 P2-07: earlier page must not starve page 2 cardFiles')
  assert.equal(page2Card.cardFiles[0]?.matches[0]?.line, 'HIT_visible')
  const page2Meta = grepTool.output.presentationMeta({ pattern: 'HIT_', output_mode: 'content', offset: 1, head_limit: 1 }, page2Card)
  assert.equal(page2Meta?.shape, 'matches')
  assert.equal(page2Meta?.files?.[0]?.matches?.[0]?.line, 'HIT_visible')

  // Fitting real-filesystem `files_with_matches` page near the 20 KB byte limit (exact provisional-budget
  // boundary is proven deterministically by controlled fixture (e) below).
  const nearCapDir = join(workspace, 'r2', 'near-cap')
  await mkdir(nearCapDir, { recursive: true })
  await Promise.all(
    Array.from({ length: 199 }, (_, i) =>
      writeFile(join(nearCapDir, `f-${String(i).padStart(3, '0')}-${'x'.repeat(77)}.txt`), 'FIT_NEAR_CAP\n', 'utf8'),
    ),
  )
  await writeFile(join(nearCapDir, `z-last-${'y'.repeat(61)}.txt`), 'FIT_NEAR_CAP\n', 'utf8')
  const fitPage = await call('Grep', { pattern: 'FIT_NEAR_CAP', path: nearCapDir, output_mode: 'files_with_matches', head_limit: 0 })
  assert.equal(fitPage.numFiles, 200, 'fitting 200-file page near 20 KB must not drop trailing files')
  assert.equal(fitPage.truncated, false)
  assert.ok(Buffer.byteLength(fitPage.filenames.join('\n'), 'utf8') <= MAX_GREP_MODEL_BYTES)

  // Round 3 P2-09: Deterministic linear-time complexity proof for `countNewlinesMonotonic`.
  const monoBuf = Buffer.from(`${'z'.repeat(100_000)}\n${'ab'.repeat(5_000)}`, 'utf8')
  const orderedStarts = Array.from({ length: 5_000 }, (_, i) => 100_001 + i * 2)
  const monoRes = countNewlinesMonotonic(monoBuf, orderedStarts)
  assert.equal(monoRes.lineOffsets.length, 5_000)
  assert.equal(monoRes.lineOffsets[0], 1)
  assert.ok(monoRes.scannedBytes <= monoBuf.length, `Round 3 P2-09: scannedBytes (${monoRes.scannedBytes}) must be <= buffer length (${monoBuf.length})`)

  // Round 3 P2-11: Raw ripgrep `data.lines.bytes` preserves exact byte offsets even with invalid UTF-8 before newline!
  const invalidUtf8LineJson = JSON.stringify({
    type: 'match',
    data: {
      path: { text: 'bad-utf8.bin' },
      lines: { bytes: Buffer.from([0xff, 0x0a, 0x61]).toString('base64') },
      line_number: 1,
      submatches: [{ match: { text: 'a' }, start: 2, end: 3 }],
    },
  })
  const parsedRawBytes = parseRgJsonContent(
    { text: `${invalidUtf8LineJson}\n`, truncated: false },
    workspace,
    { showLineNumbers: true, onlyMatching: true, groupContext: false },
  )
  assert.equal(parsedRawBytes.totalMatches, 1)
  assert.equal(parsedRawBytes.records[0]?.renderedLines[0], 'bad-utf8.bin:2:a', 'Round 3 P2-11: byte offset 2 after 0xFF 0x0A resolves to line 2')
  assert.equal(parsedRawBytes.records[0]?.cardMatches[0]?.lineNumber, 2)

  // Round 3 P2-10: Controlled shell spill rendering for `count` and `files_with_matches` modes
  // (0 surviving complete records, complete + incomplete trailing record, and near-20KB truncated capture).
  {
    const { Context } = await native('cordis')
    const { ToolsService } = await native('dsh-tools')
    const executor = await native('dsh-tool-registry-native')
    const { SystemPrompt } = await native('dsh-system-prompt')
    const { SessionProjectionRegistry } = await native('dsh-session-projection')
    const { LocalFileSystem } = await native('dsh-fs-local')
    const { WorkingDirectoryService } = await native('dsh-working-directory')
    const { SandboxPolicyService } = await native('dsh-sandbox-policy')
    const { LocalSandboxProvider } = await native('dsh-sandbox-local')
    const { mountSessions, createSession } = await import('../fixtures/native-host.ts')
    const toolsMod = await import('../../src/tools/index.ts')

    const mockHost = new Context() as any
    t.after(() => mockHost.fiber.dispose())
    await mountSessions(mockHost)
    await mount(mockHost, SessionProjectionRegistry)
    await mount(mockHost, SystemPrompt, { includeHarnessIdentity: false })
    await mount(mockHost, LocalFileSystem, { cwd: workspace })
    await mount(mockHost, WorkingDirectoryService, { defaultDirectory: workspace })
    await mount(mockHost, SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
    await mount(mockHost, LocalSandboxProvider)
    await mount(mockHost, ToolsService)
    await mount(mockHost, executor)
    mockHost.provide('zcodeSettings', { tools: () => ({ searchMode: 'tools' }) })
    let mockStdout = { text: '', truncated: true }
    mockHost.provide('shell', {
      program: { dialect: 'bash', executable: '/bin/bash' },
      resolve: (req: unknown) => req,
      execute: async () => ({
        result: async () => ({ exitCode: 0, timedOut: false, aborted: false, stdout: mockStdout, stderr: { text: '', truncated: false } }),
      }),
    })
    await mount(mockHost, toolsMod)
    const ms = await createSession(mockHost, undefined, { meta: { cwd: workspace } })
    ms.append('working-directory/change', { cwd: workspace })
    const ma = { id: ms.id, session: ms, options: {}, ctx: { fiber: { assertActive() {} } } }
    const gTool = mockHost.tools.get('Grep', ma)
    const runGrep = async (a: Record<string, unknown>) => {
      const val = await gTool.execute(a, { callId: 'spill-test', name: 'Grep', arguments: a, signal: new AbortController().signal, agent: ma })
      const text = gTool.output.render(a, val)[0].text as string
      return { val, text }
    }

    // (a) Count mode: 0 surviving complete records on truncated capture -> explicit truncation notice.
    mockStdout = { text: 'incomplete/path\x0099', truncated: true }
    const countZero = await runGrep({ pattern: 'x', output_mode: 'count' })
    assert.equal(countZero.val.truncated, true)
    assert.equal(countZero.text, '… output truncated')

    // (b) Count mode: 1 complete record + trailing incomplete record -> drops incomplete, appends notice.
    mockStdout = { text: 'ok.txt\x003\nincomplete/cut\x009', truncated: true }
    const countPartial = await runGrep({ pattern: 'x', output_mode: 'count' })
    assert.equal(countPartial.val.truncated, true)
    assert.equal(countPartial.val.numMatches, 3)
    assert.equal(countPartial.text, 'ok.txt:3\n… output truncated')

    // (c) files_with_matches mode: 0 surviving complete records on truncated capture -> explicit truncation notice.
    mockStdout = { text: 'incomplete/no-nul', truncated: true }
    const filesZero = await runGrep({ pattern: 'x', output_mode: 'files_with_matches' })
    assert.equal(filesZero.val.truncated, true)
    assert.equal(filesZero.text, '… output truncated')

    // (d) files_with_matches mode: small complete + incomplete tail proves incomplete record filtering
    // independently of the 20 KB model byte cap (Round 4 P2-06).
    mockStdout = { text: 'ok.txt\0incomplete/tail', truncated: true }
    const filesSmallPartial = await runGrep({ pattern: 'x', output_mode: 'files_with_matches' })
    assert.deepEqual(filesSmallPartial.val.filenames, ['ok.txt'])
    assert.equal(filesSmallPartial.val.truncated, true)
    assert.equal(filesSmallPartial.text, 'ok.txt\n… output truncated')

    // (e) files_with_matches mode: deterministic boundary regression (Round 4 P2-04) where the
    // penultimate prefix is EXACTLY 19,984 bytes (> 19,979 old provisional budget!) and adding final
    // filename `x` yields 19,986 bytes (<= 20,000) -> every filename survives with `truncated: false`!
    // 200 entries of 99 bytes + 199 newlines = 19,999; 199 entries of 99 bytes + 198 newlines = 19,899;
    // plus one 84-byte entry + 1 newline = 19,984 bytes penultimate prefix; plus `\nx` = 19,986 bytes!
    const exactBoundaryNames = [
      ...Array.from({ length: 199 }, (_, i) => `p-${String(i).padStart(3, '0')}-${'a'.repeat(93)}`),
      `q-${'b'.repeat(82)}`,
      'x',
    ]
    assert.equal(Buffer.byteLength(exactBoundaryNames.slice(0, -1).join('\n'), 'utf8'), 19_984)
    assert.equal(Buffer.byteLength(exactBoundaryNames.join('\n'), 'utf8'), 19_986)
    mockStdout = { text: `${exactBoundaryNames.join('\0')}\0`, truncated: false }
    const filesExactFit = await runGrep({ pattern: 'x', output_mode: 'files_with_matches', head_limit: 0 })
    assert.equal(filesExactFit.val.truncated, false, 'Round 4 P2-04: 19,986-byte fitting page must not prematurely truncate')
    assert.deepEqual(filesExactFit.val.filenames, exactBoundaryNames)
    assert.equal(Buffer.byteLength(filesExactFit.text, 'utf8'), 19_986)

    // (f) count mode: near-20 KB multibyte cut boundary (Round 5 P2-08):
    // Available content before `\n… output truncated` (21B) is 19,979B.
    // Construct 199 records of 100B rendered (`r-NNN-<91 'a'>:2` = 99B + `\n` = 100B -> 19,900B total),
    // followed by record 200 whose 3-byte char `中` starts at exact byte 19,978 (`cut-<74 'b'>中end:2`,
    // leaving 1 byte of capacity inside `中`), plus a trailing incomplete record!
    const prefixCountRecs = Array.from({ length: 199 }, (_, i) => `r-${String(i).padStart(3, '0')}-${'a'.repeat(91)}\x002`)
    const boundaryRecRaw = `cut-${'b'.repeat(74)}中end\x002`
    const expectedPrefixRendered = Array.from({ length: 199 }, (_, i) => `r-${String(i).padStart(3, '0')}-${'a'.repeat(91)}:2`).join('\n')
    assert.equal(Buffer.byteLength(`${expectedPrefixRendered}\ncut-${'b'.repeat(74)}`, 'utf8'), 19_978)
    mockStdout = { text: `${[...prefixCountRecs, boundaryRecRaw].join('\n')}\nincomplete/cut\x009`, truncated: true }
    const countNearCap = await runGrep({ pattern: 'x', output_mode: 'count', head_limit: 0 })
    assert.equal(countNearCap.val.truncated, true)
    assert.equal(countNearCap.val.numFiles, 200, 'Round 5 P2-08: exact surviving file count')
    assert.equal(countNearCap.val.numMatches, 400, 'Round 5 P2-08: summed count excludes trailing incomplete record')
    assert.equal(
      countNearCap.text,
      `${expectedPrefixRendered}\ncut-${'b'.repeat(74)}\n… output truncated`,
      'Round 5 P2-08: multibyte character at byte 19,978 is backed off cleanly without U+FFFD or losing earlier records',
    )
    assert.ok(Buffer.byteLength(countNearCap.text, 'utf8') <= MAX_GREP_MODEL_BYTES)

    // (g) files_with_matches mode: near-20KB complete records + trailing incomplete -> rendered text <= MAX_GREP_MODEL_BYTES, no incomplete path.
    const bigFiles = Array.from({ length: 220 }, (_, i) => `dir/file-${String(i).padStart(3, '0')}-${'a'.repeat(80)}.ts`).join('\0')
    mockStdout = { text: `${bigFiles}\0incomplete/tail-without-nul`, truncated: true }
    const filesBig = await runGrep({ pattern: 'x', output_mode: 'files_with_matches', head_limit: 0 })
    assert.equal(filesBig.val.truncated, true)
    assert.ok(!filesBig.text.includes('incomplete/tail-without-nul'))
    assert.ok(filesBig.text.endsWith('\n… output truncated'))
    assert.ok(Buffer.byteLength(filesBig.text, 'utf8') <= MAX_GREP_MODEL_BYTES)

    // (h) Round 5 P2-09: Truncated JSON capture containing a leading context event whose match event was
    // cut off MUST NOT emit an orphaned context hunk or count a matching file!
    const orphanCtxOnly = [
      JSON.stringify({ type: 'begin', data: { path: { text: 'orphan.txt' } } }),
      JSON.stringify({ type: 'context', data: { path: { text: 'orphan.txt' }, lines: { text: 'before\n' }, line_number: 1 } }),
      '{"type":"match","data":{"path":{"text":"orphan.txt"},"lines":{"text":"truncated-mid-json',
    ].join('\n')
    mockStdout = { text: orphanCtxOnly, truncated: true }
    const orphanRes = await runGrep({ pattern: 'x', output_mode: 'content', context: 1 })
    assert.equal(orphanRes.val.numMatches, 0, 'Round 5 P2-09: zero surviving matches')
    assert.equal(orphanRes.val.numFiles, 0, 'Round 5 P2-09: orphaned context must not count as a matched file')
    assert.deepEqual(orphanRes.val.cardFiles, [])
    assert.equal(orphanRes.val.content, '… output truncated')

    // Earlier completed match hunk MUST survive when a later hunk loses its match to capture truncation!
    const validThenOrphan = [
      JSON.stringify({ type: 'begin', data: { path: { text: 'good.txt' } } }),
      JSON.stringify({ type: 'context', data: { path: { text: 'good.txt' }, lines: { text: 'good-before\n' }, line_number: 1 } }),
      JSON.stringify({ type: 'match', data: { path: { text: 'good.txt' }, lines: { text: 'good-match\n' }, line_number: 2, submatches: [{ match: { text: 'good' }, start: 0, end: 4 }] } }),
      JSON.stringify({ type: 'end', data: { path: { text: 'good.txt' } } }),
      JSON.stringify({ type: 'begin', data: { path: { text: 'cut.txt' } } }),
      JSON.stringify({ type: 'context', data: { path: { text: 'cut.txt' }, lines: { text: 'cut-before\n' }, line_number: 1 } }),
      '{"type":"match","data":{"path":{"text":"cut.txt"},"lines":{"text":"cut-mid-json',
    ].join('\n')
    mockStdout = { text: validThenOrphan, truncated: true }
    const validThenOrphanRes = await runGrep({ pattern: 'good', output_mode: 'content', context: 1 })
    assert.equal(validThenOrphanRes.val.numMatches, 1)
    assert.equal(validThenOrphanRes.val.numFiles, 1)
    assert.ok(validThenOrphanRes.val.content.includes('good.txt-1-good-before'))
    assert.ok(validThenOrphanRes.val.content.includes('good.txt:2:good-match'))
    assert.ok(!validThenOrphanRes.val.content.includes('cut-before'), 'Round 5 P2-09: orphaned trailing hunk is suppressed')

    // (i) Round 6 R6-P2-01: Same-file complete match -> following context -> truncated later match:
    //     - With `-B: 1, -A: 0`: line 2 belongs ONLY to the truncated line-3 match -> MUST be suppressed!
    //     - With `-B: 1, -A: 1`: line 2 is independently authorized by line 1's `-A: 1` -> MUST survive!
    const sameFileTruncated = [
      JSON.stringify({ type: 'begin', data: { path: { text: 'example.txt' } } }),
      JSON.stringify({ type: 'match', data: { path: { text: 'example.txt' }, lines: { text: 'HIT\n' }, line_number: 1, submatches: [{ match: { text: 'HIT' }, start: 0, end: 3 }] } }),
      JSON.stringify({ type: 'context', data: { path: { text: 'example.txt' }, lines: { text: 'unrelated-before-next-match\n' }, line_number: 2 } }),
      '{"type":"match","data":{"path":{"text":"example.txt"},"lines":{"text":"HIT_cut_mid_json',
    ].join('\n')
    mockStdout = { text: sameFileTruncated, truncated: true }
    const sameFileB1A0 = await runGrep({ pattern: 'HIT', output_mode: 'content', '-B': 1, '-A': 0 })
    assert.equal(sameFileB1A0.val.numMatches, 1)
    assert.equal(sameFileB1A0.val.numFiles, 1)
    assert.equal(sameFileB1A0.val.content, 'example.txt:1:HIT\n… output truncated', 'Round 6 R6-P2-01: -B:1 -A:0 suppresses context belonging solely to truncated later match')
    assert.deepEqual(sameFileB1A0.val.cardFiles, [{ path: 'example.txt', matches: [{ lineNumber: 1, line: 'HIT' }] }])

    mockStdout = { text: sameFileTruncated, truncated: true }
    const sameFileB1A1 = await runGrep({ pattern: 'HIT', output_mode: 'content', '-B': 1, '-A': 1 })
    assert.equal(sameFileB1A1.val.numMatches, 1)
    assert.equal(sameFileB1A1.val.numFiles, 1)
    assert.equal(sameFileB1A1.val.content, 'example.txt:1:HIT\nexample.txt-2-unrelated-before-next-match\n… output truncated', 'Round 6 R6-P2-01: -B:1 -A:1 preserves trailing context authorized by line 1 match')
    assert.deepEqual(sameFileB1A1.val.cardFiles, [{ path: 'example.txt', matches: [{ lineNumber: 1, line: 'HIT' }] }])

    // (j) Round 7 R7-P2-01: Distinct non-UTF-8 POSIX filenames (`Yf8=` = 61 FF, `Yf4=` = 61 FE)
    //     MUST NOT silently collapse under lossy U+FFFD decoding — reject explicitly with zero
    //     misleading canonical touches, while a valid UTF-8 filename containing literal U+FFFD
    //     continues to succeed cleanly!
    const touchesBeforeNonUtf8 = toolsMod.zcodeFileTouches.touches(ma as never).size
    const nonUtf8PathsJson = [
      JSON.stringify({ type: 'match', data: { path: { bytes: 'Yf8=' }, lines: { text: 'HIT\n' }, line_number: 1, submatches: [{ match: { text: 'HIT' }, start: 0, end: 3 }] } }),
      JSON.stringify({ type: 'match', data: { path: { bytes: 'Yf4=' }, lines: { text: 'HIT\n' }, line_number: 1, submatches: [{ match: { text: 'HIT' }, start: 0, end: 3 }] } }),
    ].join('\n')
    mockStdout = { text: `${nonUtf8PathsJson}\n`, truncated: false }
    await assert.rejects(
      runGrep({ pattern: 'HIT', output_mode: 'content' }),
      /filename that cannot be represented as UTF-8/u,
      'Round 7 R7-P2-01: non-UTF-8 ripgrep path bytes reject explicitly instead of collapsing distinct files',
    )
    assert.equal(
      toolsMod.zcodeFileTouches.touches(ma as never).size,
      touchesBeforeNonUtf8,
      'Round 7 R7-P2-01: rejected non-UTF-8 paths record zero misleading touches',
    )
    // Valid UTF-8 filename with literal U+FFFD (EF BF BD) remains distinct and succeeds cleanly!
    const validLiteralReplacementJson = JSON.stringify({
      type: 'match',
      data: {
        path: { bytes: Buffer.from('a\uFFFD.txt', 'utf8').toString('base64') },
        lines: { text: 'HIT\n' },
        line_number: 1,
        submatches: [{ match: { text: 'HIT' }, start: 0, end: 3 }],
      },
    })
    mockStdout = { text: `${validLiteralReplacementJson}\n`, truncated: false }
    const validLiteralRes = await runGrep({ pattern: 'HIT', output_mode: 'content' })
    assert.equal(validLiteralRes.val.numFiles, 1)
    assert.equal(validLiteralRes.val.numMatches, 1)
    assert.equal(validLiteralRes.val.content, 'a\uFFFD.txt:1:HIT')
  }

  // P2-07: POSIX filenames containing embedded newlines stay intact in Glob, Grep files_with_matches, and Grep count.
  if (process.platform !== 'win32') {
    const nlDir = join(workspace, 'r2', 'nl')
    await mkdir(nlDir, { recursive: true })
    const nlFile = join(nlDir, 'line1\nline2.txt')
    await writeFile(nlFile, 'NL_NEEDLE\nNL_NEEDLE\n', 'utf8')

    const globNl = await call('Glob', { pattern: '*.txt', path: nlDir })
    assert.deepEqual(globNl.filenames, ['r2/nl/line1\nline2.txt'])

    const filesNl = await call('Grep', { pattern: 'NL_NEEDLE', path: nlDir, output_mode: 'files_with_matches' })
    assert.deepEqual(filesNl.filenames, ['r2/nl/line1\nline2.txt'])

    const countNl = await call('Grep', { pattern: 'NL_NEEDLE', path: nlDir, output_mode: 'count' })
    assert.equal(countNl.numFiles, 1)
    assert.equal(countNl.numMatches, 2)
    assert.equal(countNl.content, 'r2/nl/line1\nline2.txt:2')
  }
})
