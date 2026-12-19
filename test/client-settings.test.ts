import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { loadClientModule } from './fixtures/client-module.ts'

interface VNode {
  type: unknown
  props: Record<string, unknown>
}

function element(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode {
  return {
    type,
    props: {
      ...(props ?? {}),
      ...(children.length === 0
        ? {}
        : { children: children.length === 1 ? children[0] : children }),
    },
  }
}

function expand(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object' || node === null || !('type' in node) || !('props' in node)) return node
  const current = node as VNode
  if (typeof current.type === 'function') {
    return expand((current.type as (props: Record<string, unknown>) => unknown)(current.props))
  }
  return {
    ...current,
    props: {
      ...current.props,
      ...('children' in current.props ? { children: expand(current.props.children) } : {}),
    },
  }
}

function nodes(root: unknown): VNode[] {
  const found: VNode[] = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    if (typeof node !== 'object' || node === null || !('type' in node) || !('props' in node)) return
    const current = node as VNode
    found.push(current)
    visit(current.props.children)
  }
  visit(root)
  return found
}

async function loadClientSettings() {
  const requestedNamespaces: string[] = []
  const mutations: unknown[] = []
  let cardFactory: ((props: unknown) => unknown) | undefined

  const base = {
    searchMode: 'bash',
    surfaceAllow: '',
    headless: false,
    memoryEnabled: false,
    memoryExtractionEnabled: true,
    compactionEnabled: true,
    microcompactionEnabled: false,
    compactionThreshold: 0.8,
    microcompactionThreshold: 0.5,
    memoryMaxBytes: 32768,
    workspaceMemoryRoot: '.zcode/memory',
  }
  const user: Record<string, unknown> = {
    searchMode: 'tools',
    memoryEnabled: true,
  }
  const snapshot = {
    status: 'ready' as const,
    value: { ...base, ...user, surfaceAllow: 'working_directory' },
    base,
    user,
    writable: true,
    revision: 3,
  }

  const react = {
    createElement: element,
    useState: (initial: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}],
    useEffect: () => {},
    useMemo: (factory: () => unknown) => factory(),
    useCallback: (fn: unknown) => fn,
    useRef: (initial: unknown) => ({ current: initial }),
    useSyncExternalStore: (
      _subscribe: (listener: () => void) => () => void,
      getSnapshot: () => unknown,
    ) => getSnapshot(),
  }

  const bundleSource = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(bundleSource, /dsh-client-ui-primitives/, 'lib/client.js must not reference internal DSH UI primitives')

  const require = (name: string): unknown => {
    if (name === 'react') return react
    throw new Error(`unexpected client dependency: ${name}`)
  }
  const loaded = await loadClientModule(require)

  const mount = loaded.mountSettingsCard
  assert.equal(typeof mount, 'function')
  ;(mount as (ctx: unknown, translate: (key: string) => string) => void)({
    effect: (setup: () => unknown) => setup(),
    configForms: {
      get: (namespace: string) => {
        requestedNamespaces.push(namespace)
        return {
          getSnapshot: () => snapshot,
          subscribe: () => () => {},
          mutate: async (ops: unknown, revision?: number) => {
            mutations.push({ ops, revision })
            return true
          },
        }
      },
      whileServed: (namespaces: readonly string[], register: (served: ReadonlySet<string>) => unknown) => {
        assert.deepEqual(namespaces, [
          '@spectershell/dsh-harness-zcode',
          'include:@spectershell/dsh-harness-zcode',
        ])
        register(new Set(['include:@spectershell/dsh-harness-zcode']))
        return () => {}
      },
    },
    slots: {
      inject: (_key: string, callback: () => unknown) => {
        callback()
        return () => {}
      },
      register: (_options: unknown, factory: (props: unknown) => unknown) => {
        cardFactory = factory
        return () => {}
      },
    },
  }, key => key)

  assert.deepEqual(requestedNamespaces, ['include:@spectershell/dsh-harness-zcode'])
  assert.ok(cardFactory)
  return { render: () => nodes(expand(cardFactory!({}))), mutations }
}

test('client settings use self-owned switches, compact search choices, and override resets', async () => {
  const { render, mutations } = await loadClientSettings()
  const all = render()

  const switches = all.filter(node => node.type === 'button' && node.props.role === 'switch')
  assert.deepEqual(
    switches.map(node => node.props['aria-label']),
    [
      'settings.headless',
      'settings.memoryEnabled',
      'settings.memoryExtractionEnabled',
      'settings.compactionEnabled',
      'settings.microcompactionEnabled',
    ],
  )
  assert.deepEqual(switches.map(node => node.props['aria-checked']), [false, true, true, true, false])

  ;(switches[0]!.props.onClick as () => void)()
  ;(switches[1]!.props.onClick as () => void)()

  const tablist = all.find(node => node.props.role === 'tablist')
  assert.ok(tablist)
  const tabs = all.filter(node => node.type === 'button' && node.props.role === 'tab')
  assert.deepEqual(tabs.map(tab => tab.props.children), ['settings.searchBash', 'settings.searchTools'])
  assert.deepEqual(tabs.map(tab => tab.props['aria-selected']), [false, true])
  ;(tabs[0]!.props.onClick as () => void)()

  const resetButtons = all.filter(node =>
    node.type === 'button'
    && typeof node.props.className === 'string'
    && node.props.className.includes('settings-reset'))
  assert.deepEqual(
    resetButtons.map(node => node.props['aria-label']),
    [
      'settings.reset: settings.searchMode',
      'settings.reset: settings.memoryEnabled',
    ],
  )
  for (const button of resetButtons) (button.props.onClick as () => void)()

  const afterEdits = render()
  const saveButton = afterEdits.find(node =>
    node.type === 'button'
    && node.props.className === 'dsh-harness-zcode-ui-save')
  assert.ok(saveButton)
  assert.equal(saveButton.props.disabled, false, 'staged edits enable Save')
  ;(saveButton.props.onClick as () => void)()
  await Promise.resolve()
  assert.equal(mutations.length, 1, 'Save submits staged set/unset ops to configForms')
  assert.deepEqual(mutations[0], {
    ops: [
      { op: 'set', path: ['headless'], value: true },
      { op: 'unset', path: ['memoryEnabled'] },
      { op: 'unset', path: ['searchMode'] },
    ],
    revision: 3,
  })

  const memoryHead = all.find(node =>
    node.type === 'div'
    && node.props.className === 'dsh-harness-zcode-settings-head'
    && JSON.stringify(node.props.children).includes('settings.memoryEnabled'))
  assert.ok(memoryHead)
  const memoryChildren = (memoryHead.props.children as unknown[]).filter(Boolean) as VNode[]
  assert.equal(memoryChildren[0]!.props.children, 'settings.memoryEnabled')
  assert.equal(memoryChildren.at(-2)!.type, 'button', 'the reset is immediately left of the switch')
  assert.equal(memoryChildren.at(-1)!.props.role, 'switch')

  assert.ok(all.some(node =>
    node.type === 'p'
    && node.props.children === 'settings.searchModeHint'))
})

test('search mode descriptions and reset labels are localized', async () => {
  const read = async (name: string): Promise<Record<string, string>> =>
    JSON.parse(await readFile(new URL(`../locale/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>
  const [en, zh] = await Promise.all([read('en'), read('zh')])

  for (const locale of [en, zh]) {
    assert.ok(locale['settings.searchModeHint'])
    assert.ok(locale['settings.searchBash'])
    assert.ok(locale['settings.searchTools'])
    assert.ok(locale['settings.reset'])
  }
  assert.notEqual(en['settings.searchModeHint'], zh['settings.searchModeHint'])
})
