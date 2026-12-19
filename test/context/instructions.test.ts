/**
 * Prove ZCode instruction announcement formatting and bounded `ctx.fs`-backed reads.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_INSTRUCTION_CANDIDATES,
  INSTRUCTION_BUDGET_BYTES,
  renderInstructionAnnouncement,
} from '../../src/context/instructions.ts'
import { readBoundedHostText } from '../../src/context/memory.ts'

test('defaults match the pinned upstream values', () => {
  assert.deepEqual([...DEFAULT_INSTRUCTION_CANDIDATES], ['AGENTS.md'])
  assert.equal(INSTRUCTION_BUDGET_BYTES, 100 * 1024)
})

test('readBoundedHostText cuts on a UTF-8 character boundary and reports truncation', async () => {
  const payload = Buffer.from(`${'a'.repeat(10)}中${'b'.repeat(10)}`, 'utf8')
  const fs = {
    async readByteRange(_target: unknown, range: { offset: number; length: number }) {
      return payload.subarray(range.offset, range.offset + range.length)
    },
    async readText() {
      throw new Error('readText should not be called when readByteRange exists')
    },
  }
  const bounded = await readBoundedHostText(fs, { id: 'doc' }, 12)
  assert.equal(bounded.text, 'a'.repeat(10))
  assert.equal(bounded.truncated, true)
  assert.equal(Buffer.byteLength(bounded.text, 'utf8'), 10)
})

test('the announcement names both scopes and keeps the override warning', () => {
  const text = renderInstructionAnnouncement([
    {
      path: '/home/user/.zcode/AGENTS.md',
      scope: 'user',
      text: 'user rule',
      bytesRead: 9,
      sizeBytes: 9,
      truncated: false,
    },
    {
      path: '/repo/AGENTS.md',
      scope: 'workspace',
      text: 'workspace rule',
      bytesRead: 14,
      sizeBytes: 14,
      truncated: false,
    },
  ])
  assert.match(text, /OVERRIDE/)
  assert.match(text, /user's private global instructions/)
  assert.match(text, /project instructions, checked into the codebase/)
  assert.ok(text.indexOf('user rule') < text.indexOf('workspace rule'))
})
