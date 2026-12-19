/**
 * Prove the built client bundle registers the six uppercase ZCode tool views,
 * requires only `react` (no internal DSH UI packages), and renders self-owned
 * cards from result metadata with explicit fallbacks for older logs.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClientModule } from './fixtures/client-module.ts'
import type { ClientModule } from './fixtures/client-module.ts'

interface VNode {
  type: unknown
  props: Record<string, any>
}

const TOOLS = ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write']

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

function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  if (typeof node === 'object' && node !== null && 'props' in node) {
    return textContent((node as VNode).props.children)
  }
  return ''
}

/** Load the built bundle allowing ONLY `react` as an external module. */
async function load() {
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
  const loaded = await loadClientModule(name => {
    if (name === 'react') return react
    throw new Error(`unexpected client dependency: ${name}`)
  })
  return { loaded }
}

/** Run the real entry with just enough client services to observe registration. */
function mount(loaded: ClientModule) {
  const injections: string[] = []
  const registrations: Array<{ options: Record<string, any>; factory: unknown }> = []
  const slots = {
    inject(key: string, callback: () => unknown) {
      injections.push(key)
      const result = callback()
      if (result !== null && typeof result === 'object' && Symbol.iterator in result) {
        for (const _dispose of result as Iterable<() => void>) { /* drain the registration generator */ }
      }
      return () => {}
    },
    register(options: Record<string, any>, factory: unknown) {
      registrations.push({ options, factory })
      return () => {}
    },
  }
  loaded.apply({
    effect(setup: () => unknown) {
      const dispose = setup()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: {
      register: () => () => {},
      bind: (_namespace: string) => (key: string) => key,
    },
    slots,
    configForms: {
      get: () => ({}),
      whileServed: () => () => {},
    },
  })
  return { injections, registrations }
}

/** Render one completed call as the slot row would. */
function render(loaded: ClientModule, toolName: string, args: unknown, block: Record<string, unknown>): VNode[] {
  const view = loaded.ZCodeToolview as (props: Record<string, unknown>) => unknown
  return nodes(expand(view({
    phase: 'result',
    toolName,
    block: {
      ...block,
      call: { argsRaw: JSON.stringify(args) },
    },
    useDisclosure: () => ({ expanded: true, toggle: () => {} }),
    openFile: () => {},
    t: (key: string, values?: Record<string, unknown>) =>
      values === undefined ? key : `${key}:${JSON.stringify(values)}`,
  })))
}

/** The row state the client exposes on its outer element. */
function stateOf(all: VNode[]): unknown {
  return all.find(node => typeof node.props['data-tool'] === 'string')?.props['data-state']
}

await test('the built bundle registers exactly the six uppercase toolview keys', async () => {
  const { loaded } = await load()
  const { injections, registrations } = mount(loaded)

  assert.ok(injections.includes('tool.call.toolview'))
  assert.deepEqual(registrations.map(entry => entry.options.key).sort(), TOOLS)
  for (const entry of registrations) {
    assert.equal(entry.options.name, 'tool.call.toolview')
    assert.equal(entry.options.locale, 'conversation')
    assert.equal(entry.factory, loaded.ZCodeToolview, `${entry.options.key} renders the ZCode row`)
  }
})

await test('Read, Glob and Grep display self-owned cards and fall back to raw text', async () => {
  const { loaded } = await load()

  const readMeta = {
    path: '/repo/notes.txt',
    offset: 3,
    lines: [{ number: 3, text: 'gamma' }, { number: 4, text: 'delta' }],
    totalLines: 9,
  }
  const read = render(loaded, 'Read', { file_path: '/repo/notes.txt' }, {
    content: [{ type: 'text', text: '3\tgamma\n4\tdelta' }],
    isError: false,
    meta: readMeta,
  })
  assert.equal(stateOf(read), 'ok')
  const readCard = read.find(node => node.props['data-read'] === '')
  assert.ok(readCard, 'a valid read meta renders ReadBlock')
  assert.ok(textContent(readCard).includes('/repo/notes.txt'))
  assert.ok(textContent(readCard).includes('gamma'))
  assert.ok(textContent(readCard).includes('delta'))
  assert.equal(read.some(node => node.type === 'pre'), false)

  const readFallback = render(loaded, 'Read', { file_path: '/repo/notes.txt' }, {
    content: [{ type: 'text', text: '1\talpha' }],
    isError: false,
    meta: {},
  })
  assert.equal(readFallback.some(node => node.props['data-read'] === ''), false)
  assert.equal(readFallback.find(node => node.type === 'pre')?.props.children, '1\talpha')

  const glob = render(loaded, 'Glob', { pattern: '*.ts' }, {
    content: [{ type: 'text', text: 'a.ts\nb.ts' }],
    isError: false,
    meta: { shape: 'paths', paths: ['a.ts', 'b.ts'], truncated: false, total: 2 },
  })
  const globCard = glob.find(node => node.props['data-search'] === 'paths')
  assert.ok(globCard, 'a paths meta renders SearchBlock')
  assert.ok(textContent(globCard).includes('a.ts'))
  assert.ok(textContent(globCard).includes('b.ts'))

  const grepMeta = {
    shape: 'matches',
    files: [{ path: 'a.ts', matches: [{ lineNumber: 2, line: 'needle' }] }],
    truncated: true,
    total: 3,
  }
  const grep = render(loaded, 'Grep', { pattern: 'needle' }, {
    content: [{ type: 'text', text: 'a.ts:2:needle' }],
    isError: false,
    meta: grepMeta,
  })
  const grepCard = grep.find(node => node.props['data-search'] === 'matches')
  assert.ok(grepCard, 'a matches meta renders SearchBlock')
  assert.ok(textContent(grepCard).includes('a.ts'))
  assert.ok(textContent(grepCard).includes('2: needle'))
  assert.equal(grep.some(node => node.type === 'pre'), false, 'valid search metadata does not repeat raw text')

  const globFallback = render(loaded, 'Glob', { pattern: '*.ts' }, {
    content: [{ type: 'text', text: 'a.ts\nb.ts' }],
    isError: false,
    meta: {},
  })
  assert.equal(globFallback.some(node => node.props['data-search'] !== undefined), false)
  assert.equal(globFallback.find(node => node.type === 'pre')?.props.children, 'a.ts\nb.ts')
})

await test('Bash states and legacy failures use one verbatim fallback without metadata', async () => {
  const { loaded } = await load()

  const legacy = render(loaded, 'Bash', { command: 'boom' }, {
    content: [{ type: 'text', text: 'out\nerr\n[exit code: 3]' }],
    isError: false,
  })
  assert.equal(stateOf(legacy), 'error')
  assert.equal(legacy.some(node => node.props['data-terminal'] === ''), false)
  assert.deepEqual(
    legacy.filter(node => node.type === 'pre').map(node => node.props.children),
    ['out\nerr\n[exit code: 3]'],
    'the historical result appears once, verbatim',
  )
  assert.equal(
    legacy.find(node => node.props.className === 'dsh-zcode-tool-badge')?.props.children,
    'terminal.exitCode:{"code":3}',
  )

  const cancelled = render(loaded, 'Bash', { command: 'sleep 5' }, {
    content: [{ type: 'text', text: '\n__ZCODE_CWD__/repo\n\n[exit code: signal]' }],
    isError: false,
    meta: {
      cwd: '/repo',
      status: 'cancelled',
      exitCode: null,
      signal: 'SIGTERM',
      interrupted: true,
    },
  })
  assert.equal(stateOf(cancelled), 'stopped')
  const cancelledTerminal = cancelled.find(node => node.props['data-terminal'] === '')
  assert.ok(cancelledTerminal)
  assert.ok(textContent(cancelledTerminal).includes('repo'))
  assert.ok(textContent(cancelledTerminal).includes('terminal.signal:{"signal":"SIGTERM"}'))
  assert.ok(textContent(cancelledTerminal).includes('terminal.noOutput'), 'the leaked cwd marker and exit trailer are stripped')
  assert.equal(cancelled.some(node => node.type === 'pre'), false)
})

await test('mutation cards render self-owned DiffBlock and real diff totals', async () => {
  const { loaded } = await load()
  const write = render(loaded, 'Write', { file_path: '/repo/a.ts', content: 'b\n' }, {
    content: [{ type: 'text', text: 'The file /repo/a.ts has been updated successfully.' }],
    isError: false,
    meta: {
      operation: 'update',
      path: '/repo/a.ts',
      diffs: [{ path: '/repo/a.ts', oldText: 'a\n', newText: 'b\n' }],
    },
  })
  assert.equal(stateOf(write), 'ok')
  const diffCard = write.find(node => node.props['data-diff'] === '')
  assert.ok(diffCard, 'a valid diff meta renders DiffBlock')
  assert.ok(textContent(diffCard).includes('/repo/a.ts'))
  assert.equal(write.find(node => node.props.className === 'dsh-zcode-tool-added')?.props.children, '+1')
  assert.equal(write.find(node => node.props.className === 'dsh-zcode-tool-removed')?.props.children, '-1')
})
