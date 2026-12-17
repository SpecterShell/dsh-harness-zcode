/**
 * Prove the memory index read, deterministic frontmatter/comment/budget formatting,
 * and the extraction gate.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  MEMORY_INDEX_FILE,
  formatProjectMemoryIndexContent,
  readBoundedHostText,
  readMemoryIndex,
  renderBoundedMemoryIndex,
  renderMemoryIndex,
  shouldExtractMemory,
} from '../../src/context/memory.ts'
import { native, mount } from '../fixtures/native-host.ts'
import type { HostValue } from '../fixtures/native-host.ts'

async function memoryRoot(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'zcode-memory-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  return root
}

test('a missing index reads as empty text without an error', async (t) => {
  const root = await memoryRoot(t)
  const index = await readMemoryIndex({ root })
  assert.deepEqual(index, { text: '', truncated: false })
  assert.equal(renderMemoryIndex(root, index), '')
})

test('the index is cut on a UTF-8 character boundary within hard byte budget', async (t) => {
  const root = await memoryRoot(t)
  await writeFile(join(root, MEMORY_INDEX_FILE), `abcdefghij中tail`, 'utf8')
  const index = await readMemoryIndex({ root, budgetBytes: 12 })
  assert.equal(index.text, 'abcdefghij')
  assert.equal(index.truncated, true)
  assert.ok(Buffer.byteLength(index.text, 'utf8') <= 12)
})

test('the rendered index keeps the system-reminder framing', async (t) => {
  const root = await memoryRoot(t)
  await writeFile(join(root, MEMORY_INDEX_FILE), '- note one\n', 'utf8')
  const text = renderMemoryIndex(root, await readMemoryIndex({ root }))
  assert.match(text, /^<system-reminder>/)
  assert.match(text, /note one/)
  assert.match(text, /<\/system-reminder>$/)
})

test('frontmatter stripping handles BOM, CRLF, empty frontmatter, preserves indentation, rejects trailing junk, and keeps unclosed blocks', () => {
  const valid = formatProjectMemoryIndexContent('\uFEFF---\r\ntitle: mem\r\n---\r\n  indented body\r\n')
  assert.equal(valid.text, '  indented body')
  assert.equal(valid.truncated, false)

  // Indented Markdown code block survives through final renderMemoryIndex untouched.
  const indentedCode = formatProjectMemoryIndexContent('\n    const x = 1;\n    return x;\n\n')
  assert.equal(indentedCode.text, '    const x = 1;\n    return x;')
  const rendered = renderMemoryIndex('/repo/.zcode/memory', indentedCode)
  assert.ok(rendered.includes('\n    const x = 1;\n    return x;\n'), 'renderMemoryIndex must preserve leading Markdown indentation')

  const emptyFm = formatProjectMemoryIndexContent('---\n---\n- kept\n')
  assert.equal(emptyFm.text, '- kept')

  const junk = formatProjectMemoryIndexContent('--- foo\nkey: val\n---\n- kept\n')
  assert.ok(junk.text.startsWith('--- foo'), 'delimiter with trailing junk is not treated as frontmatter')

  const unclosed = formatProjectMemoryIndexContent('---\nkey: val\n- kept\n')
  assert.ok(unclosed.text.startsWith('---\nkey: val'), 'unclosed frontmatter is left untouched')

  // P2-06: Truncated input ending exactly at closing `---` with no trailing newline must NOT strip
  // frontmatter (the real line may continue with trailing junk), and all-comment truncated input
  // must preserve `truncated: true`.
  const truncatedFence = formatProjectMemoryIndexContent('---\ntitle: example\n---', { inputTruncated: true })
  assert.ok(truncatedFence.text.startsWith('---\ntitle: example\n---'), 'truncated closing --- without newline is not stripped')
  assert.equal(truncatedFence.truncated, true)

  const truncatedAllComment = formatProjectMemoryIndexContent('<!-- only comment -->', { inputTruncated: true })
  assert.equal(truncatedAllComment.text, '')
  assert.equal(truncatedAllComment.truncated, true)
})

test('top-level HTML comments are stripped while comments inside fenced code blocks and unclosed comments survive', () => {
  const input = [
    '<!-- top-level comment -->',
    '<!-- multi',
    'line comment -->',
    '<!-- first -->',
    '<!-- second',
    'private comment -->',
    '- visible entry',
    '```html',
    '<!-- inside backtick fence -->',
    '```',
    '~~~md',
    '<!-- inside tilde fence -->',
    '~~~',
    '<!-- unclosed trailing comment',
  ].join('\n')
  const formatted = formatProjectMemoryIndexContent(input)
  assert.ok(!formatted.text.includes('top-level comment'))
  assert.ok(!formatted.text.includes('line comment'))
  assert.ok(!formatted.text.includes('first'))
  assert.ok(!formatted.text.includes('private comment'), 'P2-07: consecutive mixed single-line + multiline comment must be stripped')
  assert.ok(formatted.text.includes('- visible entry'))
  assert.ok(formatted.text.includes('<!-- inside backtick fence -->'))
  assert.ok(formatted.text.includes('<!-- inside tilde fence -->'))
  assert.ok(formatted.text.includes('<!-- unclosed trailing comment'))

  // P2-07: Unterminated fenced code block preserves HTML comments inside it.
  const unterminatedFence = formatProjectMemoryIndexContent('```html\n<!-- inside unterminated fence -->\nline\n')
  assert.ok(unterminatedFence.text.includes('<!-- inside unterminated fence -->'))
})

test('enforces 200-line, 25000-char, and hard byte limits inclusive of warning footer', () => {
  const manyLines = Array.from({ length: 205 }, (_, i) => `- item ${i + 1}`).join('\n')
  const lineCapped = formatProjectMemoryIndexContent(manyLines, { budgetBytes: 64 * 1024 })
  assert.equal(lineCapped.truncated, true)
  assert.match(lineCapped.text, /> WARNING: MEMORY\.md is 205 lines \(limit: 200\)/)
  assert.ok(lineCapped.text.split('\n').length <= 200, 'final formatted text must stay <= 200 lines inclusive of warning footer')
  assert.ok(lineCapped.text.length <= 25_000, 'final formatted text must stay <= 25,000 chars inclusive of warning footer')
  assert.ok(Buffer.byteLength(lineCapped.text, 'utf8') <= 64 * 1024)
  const [bodyBeforeWarning = '', warningPart = ''] = lineCapped.text.split('\n\n> WARNING:')
  assert.ok(bodyBeforeWarning.includes('- item 198'))
  assert.ok(!bodyBeforeWarning.includes('- item 199'))
  assert.ok(warningPart.includes('"- item 199"'), 'warning quotes first omitted line preview')

  // Long ASCII input (> 25,000 chars) with generous byte budget must still stay <= 25,000 chars inclusive of footer.
  const longAscii = Array.from({ length: 150 }, (_, i) => `line-${i}-${'a'.repeat(200)}`).join('\n')
  const charCapped = formatProjectMemoryIndexContent(longAscii, { budgetBytes: 128 * 1024 })
  assert.equal(charCapped.truncated, true)
  assert.ok(charCapped.text.length <= 25_000, `expected <= 25000 chars, got ${charCapped.text.length}`)
  assert.ok(charCapped.text.split('\n').length <= 200)
  assert.match(charCapped.text, /> WARNING: MEMORY\.md is/)

  // Budget large enough for footer + partial body: total UTF-8 bytes must not exceed budget.
  const byteCapped = formatProjectMemoryIndexContent(manyLines, { budgetBytes: 400 })
  assert.equal(byteCapped.truncated, true)
  assert.ok(Buffer.byteLength(byteCapped.text, 'utf8') <= 400)
  assert.match(byteCapped.text, /> WARNING: MEMORY\.md is/)

  // Tiny budget smaller than the footer with multibyte Unicode characters: still valid UTF-8 <= budget.
  const tiny = formatProjectMemoryIndexContent('你好世界'.repeat(20), { budgetBytes: 10 })
  assert.equal(tiny.truncated, true)
  assert.ok(Buffer.byteLength(tiny.text, 'utf8') <= 10)
  assert.ok(!tiny.text.includes('\uFFFD'))

  // P2-08: renderBoundedMemoryIndex includes `<system-reminder>` framing within byte, 200-line, and 25,000-char caps.
  const longRoot = `/workspace/${'deep-nested-dir/'.repeat(12)}.zcode/memory`
  const boundedRendered = renderBoundedMemoryIndex(longRoot, manyLines, { budgetBytes: 600 })
  assert.ok(boundedRendered.startsWith('<system-reminder>\nProject memory index for '))
  assert.ok(boundedRendered.endsWith('\n</system-reminder>'))
  assert.ok(Buffer.byteLength(boundedRendered, 'utf8') <= 600, `rendered bytes ${Buffer.byteLength(boundedRendered, 'utf8')} must be <= 600`)
  assert.ok(boundedRendered.split('\n').length <= 200)
  assert.ok(boundedRendered.length <= 25_000)

  const lineBoundedRendered = renderBoundedMemoryIndex(longRoot, manyLines, { budgetBytes: 64 * 1024 })
  assert.ok(lineBoundedRendered.split('\n').length <= 200, `rendered lines ${lineBoundedRendered.split('\n').length} must be <= 200 inclusive of framing`)
  assert.ok(lineBoundedRendered.length <= 25_000)

  // Tiny budget smaller than framing alone returns empty string instead of exceeding budgetBytes.
  assert.equal(renderBoundedMemoryIndex(longRoot, '- hello\n', { budgetBytes: 20 }), '')

  // P2-05: POSIX workspace path containing embedded newlines STILL strictly obeys 200-line, 25,000-char, and byte caps.
  const multilineRoot = '/workspace/dir-line1\ndir-line2\ndir-line3/.zcode/memory'
  const multilineRendered = renderBoundedMemoryIndex(multilineRoot, manyLines, { budgetBytes: 64 * 1024 })
  assert.ok(
    multilineRendered.split('\n').length <= 200,
    `P2-05: multiline path rendered ${multilineRendered.split('\n').length} lines (must be <= 200)`,
  )
  assert.ok(multilineRendered.length <= 25_000)
  assert.ok(Buffer.byteLength(multilineRendered, 'utf8') <= 64 * 1024)
})

test('readBoundedHostText reads only bounded prefix bytes through host LocalFileSystem without allocating full file', async (t) => {
  const { Context } = await native('cordis')
  const { LocalFileSystem } = await native('dsh-fs-local')
  const host = new Context() as HostValue
  t.after(() => host.fiber.dispose())
  const root = await memoryRoot(t)
  await mount(host, LocalFileSystem, { cwd: root })
  const bigPath = join(root, MEMORY_INDEX_FILE)
  await writeFile(bigPath, 'a'.repeat(200_000), 'utf8')
  const target = await host.fs.resolve(bigPath)
  const bounded = await readBoundedHostText(host.fs, target, 1024, new AbortController().signal)
  assert.equal(bounded.truncated, true)
  assert.equal(Buffer.byteLength(bounded.text, 'utf8'), 1024)
})

test('extraction runs only for an interactive turn', () => {
  assert.equal(shouldExtractMemory({ mode: 'interactive', source: 'turn' }), true)
  assert.equal(shouldExtractMemory({ mode: 'interactive', source: 'prompt' }), false)
  assert.equal(shouldExtractMemory({ mode: 'interactive', source: 'target' }), false)
  assert.equal(shouldExtractMemory({ mode: 'headless', source: 'turn' }), false)
  assert.equal(shouldExtractMemory({ mode: 'headless', source: 'prompt' }), false)
  assert.equal(shouldExtractMemory({ mode: 'headless', source: 'target' }), false)
})
