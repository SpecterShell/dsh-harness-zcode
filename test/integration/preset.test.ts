/**
 * Prove the shipped ZCode preset rows through the real patch loader, preset
 * registry, scoped tool registry, native PTC executor and the installed host
 * implementations of every row.
 */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { mount, mountSessions, createSession, registerAgent, localShellExecutor, native, temporary } from '../fixtures/native-host.ts'
import type { HostValue } from '../fixtures/native-host.ts'

const { Context } = await native('cordis')
const { Loader, Group } = await native('cordis-plugin-loader')
const { applyEntryPatches } = await native('cordis-plugin-include')
const { loadOverlayPatches } = await native('dsh-app-boot')
const { SystemPrompt, renderPrompt } = await native('dsh-system-prompt')
const { ToolsService } = await native('dsh-tools')
const { ToolStep } = await native('dsh-tools/pipeline')
const executor = await native('dsh-tool-registry-native')
const { SessionProjectionRegistry } = await native('dsh-session-projection')
const { LocalFileSystem } = await native('dsh-fs-local')
const { LocalSubprocessRuntime } = await native('dsh-subprocess-local')
const { WorkingDirectoryService } = await native('dsh-working-directory')
const { TokenMeter } = await native('dsh-token-meter')
const { SandboxPolicyService } = await native('dsh-sandbox-policy')
const LocalShellExecutor = await localShellExecutor()
const LocalSandboxProvider = (await native('dsh-sandbox-local')).default
const { AgentRegistry } = await native('dsh-agent')
const AgentPreset = await native('dsh-agent-preset')
const { AgentPresetRegistry } = await native('dsh-agent-preset-registry')
const { createScope, scopeOf } = await native('dsh-scope')
const { CommandRuntime } = await native('dsh-commands')
const timeContext = await native('dsh-time-context')
const commandCompact = await native('dsh-command-compact')
const SkillRegistry = (await native('dsh-skill')).default
const skillFilesystem = await native('dsh-skill-filesystem')
const toolSkill = await native('dsh-tool-skill')
const toolCordis = await native('dsh-tool-cordis')
const pluginManagerTools = await native('dsh-plugin-manager/tools')
const pluginMarketTools = await native('dsh-plugin-market/tools')
const { SubagentRuntime } = await native('dsh-subagent')
const subagentSpawn = await native('dsh-subagent-spawn-in-process')
const subagentFork = await native('dsh-subagent-fork-in-process')
const toolSubagentControl = await native('dsh-tool-subagent-control')
const toolSubagent = await native('dsh-tool-subagent')
const NodePtcRuntime = (await native('dsh-ptc-runtime-node')).default
const toolRegistryPtc = await native('dsh-tool-registry-ptc')

const hostRow = await import('../../src/host.ts')
const contextRow = await import('../../src/context/index.ts')
const toolsRow = await import('../../src/tools/index.ts')
const surfaceRow = await import('../../src/surface.ts')
const observationRow = await import('../../src/observation.ts')

const ZCODE_TOOLS = ['Bash', 'Edit', 'Read', 'Write']
const SEARCH_TOOLS = ['Glob', 'Grep']
const SKILL_TOOLS = ['skill']
const DELEGATION_TOOLS = [
  'list_agents',
  'list_subagent_models',
  'send_message',
  'subagent',
  'subagent_fork',
  'wait_agent',
]
const INSPECT_TOOLS = ['cordis_inspect']

interface PresetRow {
  id?: string
  name: string
  group?: boolean
  config: HostValue
  [key: string]: unknown
}

function builtinRows(rows: PresetRow[], bindings: Map<string, string>): PresetRow[] {
  return rows.map(row => {
    if (row.group === true) {
      return { ...row, name: 'cordis:group', config: builtinRows(row.config as PresetRow[], bindings) }
    }
    const builtin = bindings.get(row.name)
    assert.ok(builtin, `no real module is bound for preset row "${row.name}"`)
    return { ...row, name: `cordis:${builtin}` }
  })
}

function flattenedPlugins(rows: HostValue[]): HostValue[] {
  return rows.flatMap(row => row.group === true
    ? [row, ...flattenedPlugins(row.config as HostValue[])]
    : [row])
}

function hostTool(name: string) {
  return {
    name,
    description: `Inherited fixture tool ${name}.`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    execute: async () => name,
  }
}

await test('the patch declares the four exact ZCode preset identities and compositions', () => {
  const patchPath = fileURLToPath(new URL('../../cordis.patch.yml', import.meta.url))
  const patched = applyEntryPatches([], loadOverlayPatches('zcode-test', patchPath))
  const rows = Array.isArray(patched) ? patched : patched.data
  assert.equal(rows[0]?.id, '@spectershell/dsh-harness-zcode')
  assert.equal(rows[0]?.name, '@spectershell/dsh-harness-zcode')

  const expected = [
    ['preset-zcode-strict', 'zcode-strict', 'ZCode strict mode', 6],
    ['preset-zcode', 'zcode', 'ZCode mode', 5],
    ['preset-zcode-ptc', 'zcode-ptc', 'ZCode PTC', 7],
    ['preset-zcode-creator', 'zcode-creator', 'ZCode Creator', 8],
  ] as const
  for (const [rowId, id, name, order] of expected) {
    const row = rows.find((candidate: HostValue) => candidate.id === rowId)
    assert.ok(row, `${rowId} is present`)
    assert.equal(row.name, '@deepseek-ai/dsh-agent-preset')
    assert.equal(row.config.id, id)
    assert.equal(row.config.name, name)
    assert.equal(row.config.order, order)
    const context = row.config.plugins.find((plugin: HostValue) => plugin.id === 'context')
    assert.ok(context?.group, `${id} has an isolated context group`)
    assert.ok(context.config.some((plugin: HostValue) => plugin.name === '@spectershell/dsh-harness-zcode/context'))
    assert.ok(context.config.some((plugin: HostValue) => plugin.name === '@deepseek-ai/dsh-command-compact'))
    const files = row.config.plugins.find((plugin: HostValue) => plugin.id === 'zcode-files')
    assert.deepEqual(files?.isolate, { zcodeObservationPolicy: true }, `${id} isolates its private policy service`)
    const plugins = flattenedPlugins(row.config.plugins)
    const policyRows = plugins.filter(
      (plugin: HostValue) => plugin.name === '@spectershell/dsh-harness-zcode/observation',
    )
    assert.equal(policyRows.length, 1, `${id} mounts one observation policy`)
    assert.equal(
      plugins.some((plugin: HostValue) => plugin.name === '@deepseek-ai/dsh-fs-observation-policy'),
      false,
      `${id} does not install the native event policy on the host bus`,
    )
    assert.ok(
      plugins.indexOf(policyRows[0]) < plugins.findIndex(
        (plugin: HostValue) => plugin.name === '@spectershell/dsh-harness-zcode/tools',
      ),
      `${id} mounts the observation policy before its filesystem tools`,
    )
    assert.ok(plugins.some((plugin: HostValue) => plugin.name === '@spectershell/dsh-harness-zcode/tools'))
    assert.ok(row.config.plugins.some((plugin: HostValue) => plugin.name === '@spectershell/dsh-harness-zcode/surface'))
  }

  const strict = rows.find((row: HostValue) => row.id === 'preset-zcode-strict')
  const extended = rows.find((row: HostValue) => row.id === 'preset-zcode')
  const ptc = rows.find((row: HostValue) => row.id === 'preset-zcode-ptc')
  const creator = rows.find((row: HostValue) => row.id === 'preset-zcode-creator')
  assert.deepEqual(strict.config.plugins.find((row: HostValue) => row.id === 'surface').config, {
    allow: ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write', 'skill'],
  })
  assert.deepEqual(extended.config.plugins.find((row: HostValue) => row.id === 'surface').config.deny, [
    'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh',
  ])
  assert.ok(ptc.config.plugins.some((row: HostValue) => row.id === 'tool-registry-ptc'))
  const strictContext = strict.config.plugins.find((row: HostValue) => row.id === 'context')
  const ptcContext = ptc.config.plugins.find((row: HostValue) => row.id === 'context')
  const creatorContext = creator.config.plugins.find((row: HostValue) => row.id === 'context')
  assert.deepEqual(
    ptcContext.config.find((row: HostValue) => row.id === 'zcode-context').config,
    { completePersona: false, suppressHarnessContext: true },
    'zcode-ptc sets completePersona: false and suppressHarnessContext: true explicitly',
  )
  assert.deepEqual(
    creatorContext.config.find((row: HostValue) => row.id === 'zcode-context').config,
    { suppressHarnessContext: false },
    'zcode-creator sets suppressHarnessContext: false on its own context group',
  )
  assert.equal(
    strictContext.config.find((row: HostValue) => row.id === 'zcode-context').config,
    undefined,
    'creator context config does not mutate the shared zcode-context anchor',
  )
  assert.ok(creator.config.plugins.some((row: HostValue) => row.id === 'tool-cordis'))
  assert.ok(creator.config.plugins.some((row: HostValue) => row.id === 'tool-plugin-manager'))
  assert.ok(creator.config.plugins.some((row: HostValue) => row.id === 'tool-plugin-market'))
  assert.deepEqual(creator.config.plugins.find((row: HostValue) => row.id === 'surface').config.allow, [
    'Bash',
    'Edit',
    'Glob',
    'Grep',
    'Read',
    'Write',
    'cordis_inspect',
    'plugin_manager',
    'plugin_market',
    'skill',
  ])

  // Verify realistic existing-profile overlay and host `applyEntryPatches` override semantics:
  // 1) Overlaying cordis.patch.yml onto an existing profile preserves existing presets and user plugins.
  // 2) Patching an existing preset's entry-level property (e.g. `disabled`) preserves nested config/isolation.
  // 3) Patching a nested group entry directly by id (the host-supported way in `cordis-plugin-include`
  //    to override a nested plugin config without replacing the parent group's `config` array) updates
  //    only that target entry while preserving sibling plugins and isolation settings.
  const existingProfile: PresetRow[] = [
    {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: { id: 'standard', name: 'Standard', order: 1, plugins: [{ id: 'std-tools', name: '@deepseek-ai/dsh-tools' }] },
    },
    {
      id: 'user-custom-plugin',
      name: 'custom-user-plugin',
      config: { flag: true },
    },
    {
      id: 'user-group',
      name: 'cordis:group',
      group: true,
      isolate: { customSvc: true },
      config: [
        { id: 'user-child-a', name: 'example:a', config: { keep: 1 } },
        { id: 'user-child-b', name: 'example:b', config: { keep: 2 } },
      ],
    },
  ]
  const overlaid = applyEntryPatches(existingProfile, [
    ...loadOverlayPatches('zcode-test', patchPath),
    { id: 'preset-zcode-creator', disabled: true },
    { id: 'user-child-a', config: { keep: 99 } },
  ])
  const overlaidRows = Array.isArray(overlaid) ? overlaid : overlaid.data
  assert.deepEqual(
    overlaidRows.find((row: HostValue) => row.id === 'preset-standard'),
    existingProfile[0],
    'overlaying cordis.patch.yml onto an existing profile preserves existing presets untouched',
  )
  assert.deepEqual(
    overlaidRows.find((row: HostValue) => row.id === 'user-custom-plugin'),
    existingProfile[1],
    'overlaying cordis.patch.yml onto an existing profile preserves unrelated user plugins',
  )
  const patchedGroup = overlaidRows.find((row: HostValue) => row.id === 'user-group')
  assert.deepEqual(patchedGroup?.isolate, { customSvc: true }, 'patching nested group child preserves parent group isolation')
  assert.deepEqual(patchedGroup?.config[0]?.config, { keep: 99 }, 'nested child id patch updates target child config')
  assert.deepEqual(patchedGroup?.config[1]?.config, { keep: 2 }, 'nested child id patch preserves sibling child config')
  const overriddenCreator = overlaidRows.find((row: HostValue) => row.id === 'preset-zcode-creator')
  assert.equal(overriddenCreator?.disabled, true, 'partial entry override applies disabled flag')
  assert.equal(overriddenCreator?.config.id, 'zcode-creator', 'partial entry override preserves preset config')
  const overriddenCreatorContext = overriddenCreator?.config.plugins.find((p: HostValue) => p.id === 'context')
  assert.deepEqual(
    overriddenCreatorContext?.isolate,
    { compaction: true, microcompaction: true },
    'partial entry override preserves nested context group isolation',
  )
  assert.deepEqual(
    overriddenCreatorContext?.config.find((p: HostValue) => p.id === 'zcode-context')?.config,
    { suppressHarnessContext: false },
    'partial entry override preserves nested zcode-context settings',
  )
  assert.deepEqual(
    overriddenCreator?.config.plugins.find((p: HostValue) => p.id === 'zcode-files')?.isolate,
    { zcodeObservationPolicy: true },
    'partial entry override preserves nested zcode-files isolation',
  )
  // Also establish host `applyEntryPatches` contract explicitly: replacing `config` on a non-group
  // preset entry replaces `config` wholesale (DSH does not deep-merge non-group `config`), so
  // profile-level preset customization must supply the full preset config or patch entry-level keys.
  const wholesaleCheck = applyEntryPatches(overlaidRows, [
    { id: 'preset-zcode-creator', config: { description: 'Only description' } },
  ])
  const wholesaleRows = Array.isArray(wholesaleCheck) ? wholesaleCheck : wholesaleCheck.data
  assert.deepEqual(
    wholesaleRows.find((row: HostValue) => row.id === 'preset-zcode-creator')?.config,
    { description: 'Only description' },
    'cordis-plugin-include replaces non-group config wholesale rather than deep-merging',
  )

  // Supported full-config customization of an existing resolved ZCode creator preset
  // preserves its complete composition (`description`/`order` updated, both compaction isolation keys,
  // `suppressHarnessContext: false`, `command-compact`, `zcodeObservationPolicy`, creator tools).
  const baseCreator = overlaidRows.find((row: HostValue) => row.id === 'preset-zcode-creator')
  assert.ok(baseCreator, 'base creator entry exists')
  const customizedProfile = applyEntryPatches(overlaidRows, [
    {
      id: 'preset-zcode-creator',
      disabled: false,
      config: {
        ...baseCreator.config,
        description: 'Custom ZCode Creator Description',
        order: 99,
      },
    },
  ])
  const customizedRows = Array.isArray(customizedProfile) ? customizedProfile : customizedProfile.data
  const customizedCreator = customizedRows.find((row: HostValue) => row.id === 'preset-zcode-creator')
  assert.equal(customizedCreator?.disabled, false)
  assert.equal(customizedCreator?.config.description, 'Custom ZCode Creator Description')
  assert.equal(customizedCreator?.config.order, 99)
  const customCtx = customizedCreator?.config.plugins.find((p: HostValue) => p.id === 'context')
  assert.deepEqual(customCtx?.isolate, { compaction: true, microcompaction: true })
  assert.deepEqual(customCtx?.config.find((p: HostValue) => p.id === 'zcode-context')?.config, {
    suppressHarnessContext: false,
  })
  assert.ok(customCtx?.config.some((p: HostValue) => p.id === 'command-compact'), 'customized creator retains command-compact')
  assert.deepEqual(customizedCreator?.config.plugins.find((p: HostValue) => p.id === 'zcode-files')?.isolate, {
    zcodeObservationPolicy: true,
  })
  assert.ok(customizedCreator?.config.plugins.some((p: HostValue) => p.id === 'tool-cordis'))
  assert.ok(customizedCreator?.config.plugins.some((p: HostValue) => p.id === 'tool-plugin-manager'))
  assert.ok(customizedCreator?.config.plugins.some((p: HostValue) => p.id === 'tool-plugin-market'))
})

await test('the real registry mounts all scopes and enforces their inherited-tool contracts', { timeout: 60_000 }, async t => {
  const host = new Context()
  t.after(() => host.fiber.dispose())
  const root = await temporary(t)
  const readable = join(root, 'ptc-visible.txt')
  await writeFile(readable, 'visible through nested ZCode Read\n')
  const loaderFiber = host.plugin(Loader, { baseUrl: import.meta.url })
  await loaderFiber.await()
  const loader = host.loader
  loader.enableLogs = false
  loader.builtins.prompt = SystemPrompt
  loader.builtins.tools = ToolsService
  loader.builtins.executor = executor
  loader.builtins.group = Group

  const bindings = new Map([
    ['@spectershell/dsh-harness-zcode/context', 'zcode-context'],
    ['@spectershell/dsh-harness-zcode/tools', 'zcode-tools'],
    ['@spectershell/dsh-harness-zcode/surface', 'zcode-surface'],
    ['@spectershell/dsh-harness-zcode/observation', 'zcode-observation-policy'],
    ['@deepseek-ai/dsh-time-context', 'time-context'],
    ['@deepseek-ai/dsh-skill-filesystem', 'skill-filesystem'],
    ['@deepseek-ai/dsh-tool-skill', 'tool-skill'],
    ['@deepseek-ai/dsh-tool-subagent-control', 'tool-subagent-control'],
    ['@deepseek-ai/dsh-tool-subagent', 'tool-subagent'],
    ['@deepseek-ai/dsh-command-compact', 'command-compact'],
    ['@deepseek-ai/dsh-tool-registry-ptc', 'tool-registry-ptc'],
    ['@deepseek-ai/dsh-tool-cordis', 'tool-cordis'],
    ['@deepseek-ai/dsh-plugin-manager/tools', 'plugin-manager-tools'],
    ['@deepseek-ai/dsh-plugin-market/tools', 'plugin-market-tools'],
  ])
  const modules = new Map([
    ['agent-preset', AgentPreset],
    ['zcode-context', contextRow],
    ['zcode-tools', toolsRow],
    ['zcode-surface', surfaceRow],
    ['zcode-observation-policy', observationRow],
    ['time-context', timeContext],
    ['skill-filesystem', skillFilesystem],
    ['tool-skill', toolSkill],
    ['tool-subagent-control', toolSubagentControl],
    ['tool-subagent', toolSubagent],
    ['command-compact', commandCompact],
    ['tool-registry-ptc', toolRegistryPtc],
    ['tool-cordis', toolCordis],
    ['plugin-manager-tools', pluginManagerTools],
    ['plugin-market-tools', pluginMarketTools],
  ])
  for (const [name, module] of modules) loader.builtins[name] = module
  await mountSessions(host)
  await mount(host, SessionProjectionRegistry)
  await loader.create({ name: 'cordis:prompt', config: { includeHarnessIdentity: false } })
  await loader.create({ name: 'cordis:tools' })
  await loader.create({ name: 'cordis:executor' })

  await mount(host, AgentRegistry)
  await mount(host, LocalFileSystem, { cwd: root })
  await mount(host, WorkingDirectoryService, { defaultDirectory: root })
  await mount(host, LocalSubprocessRuntime)
  await mount(host, LocalShellExecutor, { cwd: root, graceMs: 100 })
  await mount(host, TokenMeter)
  await mount(host, SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: root })
  await mount(host, LocalSandboxProvider)
  await mount(host, CommandRuntime)
  await mount(host, SkillRegistry)
  await mount(host, SubagentRuntime)
  await mount(host, subagentSpawn, { providerName: 'spawn' })
  await mount(host, subagentFork, { providerName: 'fork' })
  await mount(host, NodePtcRuntime)
  await mount(host, {
    name: 'preset-test-llm',
    apply(ctx: HostValue) {
      ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['text'] }) })
    },
  })
  await mount(host, {
    name: 'preset-test-cordis-inspect',
    apply(ctx: HostValue) {
      ctx.provide('cordisInspect', { list: () => [], query: async () => ({ ok: true }) })
    },
  })
  const settingsFiber = await mount(host, hostRow) as HostValue
  await mount(host, AgentPresetRegistry, { default: 'zcode' })
  const presets = host.agentPresets

  const patchPath = fileURLToPath(new URL('../../cordis.patch.yml', import.meta.url))
  const patched = applyEntryPatches([], loadOverlayPatches('zcode-test', patchPath))
  const rows = Array.isArray(patched) ? patched : patched.data
  for (const row of rows.filter((candidate: HostValue) => String(candidate.id).startsWith('preset-zcode'))) {
    await loader.create({
      id: row.id,
      name: 'cordis:agent-preset',
      config: { ...row.config, plugins: builtinRows(row.config.plugins, bindings) },
    })
  }
  await loader.await()

  const expected = [
    ['zcode', 'ZCode mode', 5],
    ['zcode-strict', 'ZCode strict mode', 6],
    ['zcode-ptc', 'ZCode PTC', 7],
    ['zcode-creator', 'ZCode Creator', 8],
  ]
  for (const [id] of expected) assert.deepEqual(await presets.resolve(id), { id })
  assert.deepEqual(
    (await presets.list())
      .filter((entry: HostValue) => String(entry.id).startsWith('zcode'))
      .map((entry: HostValue) => [entry.id, entry.name, entry.order, entry.broken]),
    expected.map(([id, name, order]) => [id, name, order, undefined]),
  )

  const ptcRow = rows.find((row: HostValue) => row.id === 'preset-zcode-ptc')
  const deniedPtcTools: string[] = ptcRow.config.plugins.find((row: HostValue) => row.id === 'surface').config.deny
  assert.equal(deniedPtcTools.length, 8, 'preset-zcode-ptc declares all 8 denied overlapping host tools')
  for (const name of ['working_directory', 'web_search', 'mcp__demo__search', 'skill', ...deniedPtcTools]) {
    host.tools.register(hostTool(name))
  }

  async function createAgent(id: string) {
    const session = await createSession(host, id, { meta: { cwd: root } })
    const agent: HostValue = { id: session.id, session, ctx: undefined, options: {} }
    await mount(host, {
      name: `fixture-${id}`,
      inject: ['tools', 'systemPrompt'],
      async apply(ctx: HostValue) {
        const scope = createScope(ctx, agent)
        await scope.ctx.fiber.await()
        agent.ctx = scope.ctx
      },
    })
    const remove = await registerAgent(host, agent)
    t.after(() => remove())
    return agent
  }

  async function visible(agent: HostValue): Promise<string[]> {
    const prompt = await host.systemPrompt.assemble({
      scope: scopeOf(agent.ctx),
      agent,
    })
    return prompt.tools.map((tool: HostValue) => tool.name).sort()
  }

  async function call(agent: HostValue, name: string, args: Record<string, unknown>) {
    const definition = host.tools.get(name, scopeOf(agent.ctx))
    assert.ok(definition, `${name} is registered in the selected preset scope`)
    return await definition.execute(args, {
      callId: `preset-${agent.id}-${name}`,
      name,
      arguments: args,
      signal: new AbortController().signal,
      agent,
    })
  }

  const strict = await createAgent('zcode-strict-agent')
  const removeHostWorkflow = host.tools.register(hostTool('workflow'))
  assert.ok(host.tools.get('workflow'), 'positive control: host workflow tool exists before preset isolation')
  await presets.mount(strict.ctx, 'zcode-strict')
  assert.equal(host.tools.get('workflow', scopeOf(strict.ctx)), undefined, 'zcode-strict hides host-registered workflow tool')
  removeHostWorkflow()
  assert.equal(host.tools.get('workflow'), undefined)
  assert.equal(host.commands.find(strict, 'compact')?.name, 'compact')
  const compact = await host.commands.execute(strict, '/compact', [], new AbortController().signal)
  assert.equal(typeof compact?.commandId, 'string')
  assert.deepEqual(compact?.result, {
    kind: 'success',
    text: 'No compactable history yet.',
  })
  assert.deepEqual(
    await visible(strict),
    [...ZCODE_TOOLS, ...SKILL_TOOLS, ...DELEGATION_TOOLS].sort(),
    'strict exposes only ZCode, skill and delegation tools',
  )
  assert.equal(host.tools.get('web_search', scopeOf(strict.ctx)), undefined)

  const extended = await createAgent('zcode-agent')
  await presets.mount(extended.ctx, 'zcode')
  assert.deepEqual(
    await visible(extended),
    [...ZCODE_TOOLS, ...SKILL_TOOLS, ...DELEGATION_TOOLS, 'mcp__demo__search', 'web_search', 'working_directory'].sort(),
    'zcode keeps inherited tools that do not overlap with its own surface',
  )
  assert.equal(host.tools.get('read', scopeOf(extended.ctx)), undefined)
  assert.equal(host.tools.get('bash', scopeOf(extended.ctx)), undefined)

  const editTarget = join(root, 'zcode-edit.txt')
  await writeFile(editTarget, 'alpha\nbeta\n')
  await call(extended, 'Read', { file_path: editTarget })
  await call(extended, 'Edit', { file_path: editTarget, old_string: 'beta', new_string: 'BETA' })
  assert.equal(await readFile(editTarget, 'utf8'), 'alpha\nBETA\n')

  const writeTarget = join(root, 'zcode-write.txt')
  await writeFile(writeTarget, 'old\n')
  await call(extended, 'Read', { file_path: writeTarget })
  await call(extended, 'Write', { file_path: writeTarget, content: 'new\n' })
  assert.equal(await readFile(writeTarget, 'utf8'), 'new\n')

  const plain = await createAgent('plain-agent')
  const rootTarget = await host.fs.resolve(writeTarget)
  const rootFallback = { kind: 'root-fallback' }
  const rootIntent = await plain.ctx.waterfall(
    'fs/write-intent',
    rootTarget,
    { agent: plain },
    () => rootFallback,
  )
  assert.equal(
    rootIntent,
    rootFallback,
    'the preset-scoped policy does not change filesystem intent outside a ZCode composition',
  )

  const removeHarnessCtx = host.systemPrompt.context({ name: 'harness:source', order: 200, text: 'DSH checkout', interpolate: false })
  const removeWebCtx = host.systemPrompt.context({ name: 'app:web-surface', order: 210, text: 'DSH web', interpolate: false })
  t.after(() => { removeHarnessCtx(); removeWebCtx() })

  const creator = await createAgent('zcode-creator-agent')
  await presets.mount(creator.ctx, 'zcode-creator')
  const creatorPrompt = await host.systemPrompt.assemble({ scope: scopeOf(creator.ctx), agent: creator })
  const creatorContextNames = creatorPrompt.contexts.map((entry: HostValue) => entry.name)
  assert.ok(creatorContextNames.includes('harness:source'), 'zcode-creator preserves harness:source')
  assert.ok(creatorContextNames.includes('app:web-surface'), 'zcode-creator preserves app:web-surface')
  assert.deepEqual(
    await visible(creator),
    [
      ...ZCODE_TOOLS,
      ...SKILL_TOOLS,
      ...DELEGATION_TOOLS,
      ...INSPECT_TOOLS,
    ].sort(),
    'creator adds real Cordis inspection tools to the strict surface',
  )

  const ptc = await createAgent('zcode-ptc-agent')
  await presets.mount(ptc.ctx, 'zcode-ptc')
  assert.deepEqual(await visible(ptc), ['run_code'], 'PTC exposes one direct program transport')
  const ptcStep = ToolStep.capture(host.tools, ptc)
  const ptcPrompt = await host.systemPrompt.assemble({
    scope: scopeOf(ptc.ctx),
    agent: ptc,
    toolStep: ptcStep,
  })
  const ptcContextNames = ptcPrompt.contexts.map((entry: HostValue) => entry.name)
  assert.ok(!ptcContextNames.includes('harness:source'), 'zcode-ptc suppresses harness:source')
  assert.ok(!ptcContextNames.includes('app:web-surface'), 'zcode-ptc suppresses app:web-surface')
  const ptcPromptText = renderPrompt(ptcPrompt)
  const expectedPtcSdkTools = [
    ...ZCODE_TOOLS,
    ...DELEGATION_TOOLS,
    'mcp__demo__search',
    'skill',
    'web_search',
    'working_directory',
  ].sort()
  const toolArgsMapMatch = /interface ToolArgsMap \{([\s\S]*?)\n\}/u.exec(ptcPromptText)
  if (toolArgsMapMatch) {
    const toolArgsMapBody = toolArgsMapMatch[1]!
    const declaredSdkTools = [...toolArgsMapBody.matchAll(/^ {2}([A-Za-z0-9_]+):/gmu)].map(m => m[1]!).sort()
    assert.deepEqual(
      declaredSdkTools,
      expectedPtcSdkTools,
      'PTC ToolArgsMap must match the exact approved ZCode PTC capability matrix',
    )
    for (const allowedName of ZCODE_TOOLS) {
      assert.match(
        toolArgsMapBody,
        new RegExp(`^\\s+${allowedName}:\\s*\\{`, 'mu'),
        `PTC ToolArgsMap declares permitted ZCode tool ${allowedName}`,
      )
    }
    for (const deniedName of deniedPtcTools) {
      assert.doesNotMatch(
        toolArgsMapBody,
        new RegExp(`^\\s+${deniedName}:\\s*`, 'mu'),
        `PTC ToolArgsMap omits denied host tool ${deniedName}`,
      )
    }
  } else {
    const bindingPattern = /^tools\.([A-Za-z0-9_]+):\s*\(args:(?!\s*never\b)\s*\S/gmu
    assert.deepEqual([...('tools.bad: (args: never) => Promise<void>').matchAll(bindingPattern)], [], 'PTC SDK regex must reject args: never')
    assert.deepEqual([...('tools.bad: (args:never) => Promise<void>').matchAll(bindingPattern)], [], 'PTC SDK regex must reject args:never')
    const headings = [...ptcPromptText.matchAll(/^Available `run_code` tool `([^`]+)`:$/gmu)].map(m => m[1]!).sort()
    const bindings = [...ptcPromptText.matchAll(bindingPattern)].map(m => m[1]!).sort()
    assert.ok(headings.length > 0 && bindings.length > 0, 'PTC prompt must declare SDK bindings (ToolArgsMap or tools.<name> signatures)')
    assert.deepEqual(headings, bindings, 'PTC prompt headings and tools.<name> signatures must match')
    assert.deepEqual(
      bindings,
      expectedPtcSdkTools,
      'PTC SDK bindings must match the exact approved ZCode PTC capability matrix',
    )
    for (const allowedName of ZCODE_TOOLS) {
      assert.match(
        ptcPromptText,
        new RegExp(`^tools\\.${allowedName}:\\s*\\(args:\\s*\\{`, 'mu'),
        `PTC SDK declares object-shaped args for permitted ZCode tool ${allowedName}`,
      )
    }
    for (const deniedName of deniedPtcTools) {
      assert.doesNotMatch(
        ptcPromptText,
        new RegExp(`^Available \`run_code\` tool \`${deniedName}\`:$`, 'mu'),
        `PTC SDK omits heading for denied host tool ${deniedName}`,
      )
      assert.doesNotMatch(
        ptcPromptText,
        new RegExp(`^\\s*tools\\.${deniedName}:`, 'mu'),
        `PTC SDK omits signature for denied host tool ${deniedName}`,
      )
    }
  }
  const result = await host.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'ptc-read-proof',
      name: 'run_code',
      arguments: JSON.stringify({
        description: 'Read fixture through ZCode tool and verify every denied host tool is absent at runtime',
        code: `const result = await tools.Read({ file_path: ${JSON.stringify(readable)} });\nconst deniedNames = ${JSON.stringify(deniedPtcTools)};\nconst presentDenied = deniedNames.filter((name) => typeof tools[name] !== 'undefined');\nconsole.log(JSON.stringify({ text: result.content, presentDenied }));`,
      }),
    }],
    agent: ptc,
    toolStep: ptcStep,
    signal: new AbortController().signal,
  })
  const ptcOutputText = result.results[0].result.content
    .filter((block: HostValue) => block.type === 'text')
    .map((block: HostValue) => block.text)
    .join('')
  const ptcPayload = JSON.parse(ptcOutputText)
  assert.match(ptcPayload.text, /visible through nested ZCode Read/u)
  assert.deepEqual(ptcPayload.presentDenied, [], 'every denied overlapping host tool must be absent from PTC runtime tools')

  await settingsFiber.update({ searchMode: 'tools', surfaceAllow: 'web_search' })
  host.emit('settings/document-updated', '@spectershell/dsh-harness-zcode', 1)
  assert.deepEqual(
    await visible(strict),
    [...ZCODE_TOOLS, ...SEARCH_TOOLS, ...SKILL_TOOLS, ...DELEGATION_TOOLS, 'web_search'].sort(),
    'live backend settings alter conditional ZCode tools and the inherited allow list',
  )

  host.tools.register(hostTool('late_non_overlap'))
  assert.ok((await visible(extended)).includes('late_non_overlap'), 'extended scopes accept late non-overlapping tools')
  assert.ok(!(await visible(strict)).includes('late_non_overlap'), 'strict scopes mask late inherited tools')

  // Mount a real customized ZCode creator entry (updated description/order, full composition
  // preserved) via applyEntryPatches into the live AgentPreset registry and verify its visible tools & prompt!
  const baseCreatorRow = rows.find((row: HostValue) => row.id === 'preset-zcode-creator')
  const patchedCustom = applyEntryPatches(rows, [
    {
      id: 'preset-zcode-creator',
      config: { ...baseCreatorRow.config, id: 'zcode-creator-custom', description: 'Customized Live Creator', order: 99 },
    },
  ])
  const patchedCustomRows = Array.isArray(patchedCustom) ? patchedCustom : patchedCustom.data
  const customCreatorRow = patchedCustomRows.find((row: HostValue) => row.id === 'preset-zcode-creator')
  await loader.create({
    id: 'preset-zcode-creator-custom',
    name: 'cordis:agent-preset',
    config: { ...customCreatorRow.config, plugins: builtinRows(customCreatorRow.config.plugins, bindings) },
  })
  await loader.await()
  const customCreatorEntry = (await presets.list()).find((entry: HostValue) => entry.id === 'zcode-creator-custom')
  assert.equal(customCreatorEntry?.description, 'Customized Live Creator')
  assert.equal(customCreatorEntry?.order, 99)
  const customCreatorAgent = await createAgent('zcode-creator-custom-agent')
  await presets.mount(customCreatorAgent.ctx, 'zcode-creator-custom')
  assert.deepEqual(
    await visible(customCreatorAgent),
    [...ZCODE_TOOLS, ...SEARCH_TOOLS, ...SKILL_TOOLS, ...DELEGATION_TOOLS, ...INSPECT_TOOLS, 'web_search'].sort(),
    'mounted customized creator retains exact expected visible tool set',
  )
  const customCreatorPrompt = await host.systemPrompt.assemble({ scope: scopeOf(customCreatorAgent.ctx), agent: customCreatorAgent })
  assert.ok(customCreatorPrompt.contexts.some((c: HostValue) => c.name === 'harness:source'), 'mounted customized creator preserves harness:source')
})
