/**
 * Prove runtime microcompaction stays off unless enabled, clears the oldest
 * compactable tool result groups while keeping the newest five groups, skips
 * errors/media/non-compactable tools, and respects the minimum-savings gate.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MICROCOMPACT_CLEARED_TEXT,
  MICROCOMPACT_ENABLED_BY_DEFAULT,
  MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS,
  MICROCOMPACT_MIN_TOKEN_SAVINGS,
  microcompact,
} from '../../src/context/microcompaction.ts'

const estimate = (text: string) => Math.ceil(text.length / 4)

function entries(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    kind: 'tool-result' as const,
    toolCallId: `call-${index}`,
    toolName: 'Read',
    text: `result ${index} ${'x'.repeat(400)}`,
  }))
}

test('microcompaction is off by default and uses upstream cleared marker', () => {
  assert.equal(MICROCOMPACT_ENABLED_BY_DEFAULT, false)
  assert.equal(MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS, 5)
  assert.equal(MICROCOMPACT_MIN_TOKEN_SAVINGS, 256)
  assert.equal(MICROCOMPACT_CLEARED_TEXT, '[Old tool result content cleared]')
  const result = microcompact(entries(10), { thresholdTokens: 1, estimateTokens: estimate })
  assert.equal(result.applied, false)
  assert.equal(result.clearedMessageCount, 0)
  assert.deepEqual(result.entries, entries(10))
})

test('above the threshold the oldest results are cleared and the newest five kept', () => {
  const input = entries(10)
  const result = microcompact(input, {
    enabled: true,
    thresholdTokens: 1,
    estimateTokens: estimate,
  })
  assert.equal(result.applied, true)
  assert.equal(result.clearedMessageCount, 5)
  assert.equal(result.entries[0]?.text, MICROCOMPACT_CLEARED_TEXT)
  assert.deepEqual(result.clearedToolCallIds, ['call-0', 'call-1', 'call-2', 'call-3', 'call-4'])
  assert.equal(result.entries[5], input[5])
  assert.equal(result.entries[9], input[9])
  assert.ok(result.tokensSaved > 0)
})

test('below the threshold nothing changes', () => {
  const input = entries(3)
  const result = microcompact(input, {
    enabled: true,
    thresholdTokens: 10_000,
    estimateTokens: estimate,
  })
  assert.equal(result.applied, false)
  assert.deepEqual(result.entries, input)
})

test('the minimum-savings gate keeps the original entries', () => {
  const input = entries(10)
  const result = microcompact(input, {
    enabled: true,
    thresholdTokens: 1,
    minTokenSavings: 1_000_000,
    estimateTokens: estimate,
  })
  assert.equal(result.applied, false)
  assert.deepEqual(result.entries, input)
})

test('non-compactable, error, media, and unallowed tool results are never cleared', () => {
  const input = [
    { kind: 'tool-result' as const, toolCallId: 'pinned', toolName: 'Read', text: `pinned ${'x'.repeat(400)}`, compactable: false },
    { kind: 'tool-result' as const, toolCallId: 'err', toolName: 'Bash', text: `err ${'x'.repeat(400)}`, isError: true },
    { kind: 'tool-result' as const, toolCallId: 'img', toolName: 'Read', text: `img ${'x'.repeat(400)}`, hasMedia: true },
    { kind: 'tool-result' as const, toolCallId: 'mcp', toolName: 'mcp__custom__tool', text: `mcp ${'x'.repeat(400)}` },
    ...entries(6),
  ]
  const result = microcompact(input, {
    enabled: true,
    thresholdTokens: 1,
    keepRecentToolResults: 5,
    minTokenSavings: 0,
    estimateTokens: estimate,
  })
  assert.equal(result.entries[0], input[0])
  assert.equal(result.entries[1], input[1])
  assert.equal(result.entries[2], input[2])
  assert.equal(result.entries[3], input[3])
  assert.deepEqual(result.clearedToolCallIds, ['call-0'])
  assert.equal(result.clearedMessageCount, 1)
})

test('parallel tool results sharing a groupId are counted and cleared as one group', () => {
  const input = [
    { kind: 'tool-result' as const, toolCallId: 'g1a', toolName: 'Read', groupId: 1, text: 'a'.repeat(600) },
    { kind: 'tool-result' as const, toolCallId: 'g1b', toolName: 'Read', groupId: 1, text: 'b'.repeat(600) },
    { kind: 'tool-result' as const, toolCallId: 'g2', toolName: 'Read', groupId: 2, text: 'c'.repeat(600) },
    { kind: 'tool-result' as const, toolCallId: 'g3', toolName: 'Read', groupId: 3, text: 'd'.repeat(600) },
  ]
  const result = microcompact(input, {
    enabled: true,
    thresholdTokens: 1,
    keepRecentToolResults: 2,
    minTokenSavings: 0,
    estimateTokens: estimate,
  })
  assert.equal(result.applied, true)
  assert.deepEqual(result.clearedToolCallIds, ['g1a', 'g1b'])
  assert.equal(result.entries[0]?.text, MICROCOMPACT_CLEARED_TEXT)
  assert.equal(result.entries[1]?.text, MICROCOMPACT_CLEARED_TEXT)
  assert.equal(result.entries[2], input[2])
  assert.equal(result.entries[3], input[3])
})

test('the default savings gate ignores a clear that frees too little', () => {
  const input = entries(6)
  // One cleared 400-character result saves about 100 tokens, under the 256 default.
  const result = microcompact(input, {
    enabled: true,
    thresholdTokens: 1,
    keepRecentToolResults: 5,
    estimateTokens: estimate,
  })
  assert.equal(result.applied, false)
  assert.deepEqual(result.entries, input)
})
