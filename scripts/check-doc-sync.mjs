#!/usr/bin/env node
/**
 * Verify documentation stays in sync with authoritative CI upstream pins:
 * The pinned zai-org/ZCode commit SHA in .github/workflows/ci.yml must match
 * NOTICE header and all zai-org/ZCode blob/tree links in docs/tools*.md.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

const ci = await readFile(join(root, '.github/workflows/ci.yml'), 'utf8')
const shaMatch = /repository:\s*zai-org\/ZCode\r?\n\s*ref:\s*([0-9a-f]{40})/u.exec(ci)
assert.ok(shaMatch, 'Could not find pinned zai-org/ZCode ref in .github/workflows/ci.yml')
const pinnedSha = shaMatch[1].toLowerCase()
const shortSha = pinnedSha.slice(0, 8)

const notice = await readFile(join(root, 'NOTICE'), 'utf8')
const noticeTop = notice.split(/\r?\n\r?\n/u)[0] ?? ''
assert.ok(noticeTop.includes(pinnedSha), `NOTICE header does not reference exact pinned ZCode commit ${pinnedSha}`)

for (const doc of ['docs/tools.md', 'docs/tools.zh-Hans.md']) {
  const text = await readFile(join(root, doc), 'utf8')
  const links = [...text.matchAll(/github\.com\/zai-org\/ZCode\/(?:blob|tree)\/([0-9a-f]{40})/gi)]
  assert.ok(links.length >= 1, `${doc} must reference at least one pinned zai-org/ZCode commit URL`)
  for (const m of links) {
    assert.equal(m[1].toLowerCase(), pinnedSha, `${doc} links to ZCode SHA ${m[1]} instead of CI pin ${pinnedSha}`)
  }
}

console.log(`Doc sync OK: ZCode pin ${shortSha} matched across CI, NOTICE, and tool docs.`)
