import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const root = new URL('../', import.meta.url)

function flattenLocale(obj: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>()
  assert.ok(obj !== null && typeof obj === 'object' && !Array.isArray(obj), `Expected object at ${prefix || '<root>'}`)
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [childKey, childValue] of flattenLocale(value, path)) {
        out.set(childKey, childValue)
      }
    } else {
      assert.equal(typeof value, 'string', `Locale value at ${path} must be a string`)
      assert.ok((value as string).trim().length > 0, `Locale value at ${path} must be non-empty`)
      out.set(path, value as string)
    }
  }
  return out
}

function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1] as string))].sort()
}

await test('package manifest declares DSH 0.3.x / 0.4.x engines.dsh and omits legacy dsh.engines', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8')) as {
    engines?: { dsh?: string }
    dsh?: { engines?: unknown }
  }
  assert.equal(manifest.dsh?.engines, undefined, 'legacy dsh.engines must not be declared')
  assert.equal(manifest.engines?.dsh, '>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.3 <0.5.0-0')
})

await test('locale/en.json and locale/zh.json maintain recursive key, type, and placeholder parity', async () => {
  const en = flattenLocale(JSON.parse(await readFile(new URL('locale/en.json', root), 'utf8')))
  const zh = flattenLocale(JSON.parse(await readFile(new URL('locale/zh.json', root), 'utf8')))

  const enKeys = [...en.keys()].sort()
  const zhKeys = [...zh.keys()].sort()
  assert.deepEqual(zhKeys, enKeys, 'locale/zh.json keys must exactly match locale/en.json')

  for (const key of enKeys) {
    assert.deepEqual(
      placeholders(zh.get(key) as string),
      placeholders(en.get(key) as string),
      `Placeholder mismatch for locale key ${key}`,
    )
  }
})

await test('built lib/client.js registers the package ModuleLoader id', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8')) as { name: string }
  const source = await readFile(new URL('lib/client.js', root), 'utf8')
  let registeredId: string | undefined
  vm.runInNewContext(source, {
    window: {
      __ModuleLoader__: {
        load(entry: { id: string }) {
          registeredId = entry.id
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  })
  assert.equal(registeredId, manifest.name, 'ModuleLoader id must match package.json name')
})
