// Exercise the published modules on private staged copies. The release
// packaging suite runs after bundle:dsh and needs no registry or MCP service.
import assert from 'node:assert/strict'
import { cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { adaptPackagedPlugins } from './packaged-plugin-startup.mjs'
import { adaptPackagedProfileStartup } from './packaged-profile-startup.mjs'
import { passReader } from './profile-startup-inputs.mjs'

const vendor = join(import.meta.dirname, '../vendor/dsh/node_modules')
const plugins = ['dsh-client-modules', 'dsh-plugin-manager', 'dsh-tool-web', 'dsh-mcp-client']

function stage(t, packages) {
  const root = mkdtempSync(join(tmpdir(), 'chamber-plugin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = name => join(root, 'node_modules', '@deepseek-ai', name)
  const entry = name => join(dir(name), 'lib', 'index.js')
  for (const name of packages) {
    const original = join(vendor, '@deepseek-ai', name)
    mkdirSync(join(dir(name), 'lib'), { recursive: true })
    cpSync(join(original, 'package.json'), join(dir(name), 'package.json'))
    cpSync(join(original, 'lib/index.js'), entry(name))
    // Keep Node's package resolution without copying the entire installation.
    symlinkSync(vendor, join(dir(name), 'node_modules'), 'dir')
  }
  return { root, dir, entry, load: name => import(pathToFileURL(entry(name)).href) }
}

test('a compatibility pass reuses only successful reads and never persists an error or a prior generation', () => {
  let attempts = 0
  const read = path => {
    if (++attempts === 1) throw new Error('unreadable')
    return { path, attempts }
  }
  const once = passReader(read)
  assert.throws(() => once('a'), /unreadable/)
  assert.equal(once('a'), once('a'))
  assert.equal(once('b').attempts, 3)
  assert.equal(passReader(read)('a').attempts, 4)
})

test('a new preflight sees modified requirements even with warm package metadata', async t => {
  const { root, load, dir } = stage(t, ['dsh-app-boot', 'dsh-hmr'])
  assert.ok(adaptPackagedProfileStartup(root))
  const { PluginPackages, prepareProfileEntries } = await load('dsh-app-boot')
  const packages = Object.create(PluginPackages.prototype)
  packages.packages = new Map()
  packages.interception = { packageDir: () => root }
  const ctx = { get: key => key === 'pluginPackages' ? packages : { dir: root } }
  const check = () => prepareProfileEntries(ctx, [{ name: 'sample' }, { name: 'sample' }], pathToFileURL(root).href)
  const update = dsh => writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'sample', version: '1.0.0', engines: { dsh } }))
  update('*')
  assert.ok(check().every(row => !row.disabled))
  update('>=99.0.0')
  assert.ok(check().every(row => row.disabled))
  const file = join(dir('dsh-app-boot'), 'package.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), version: '99.1.0' }))
  assert.ok(check().every(row => !row.disabled))
})

test('packaged web profile defaults to Agent, keeps computer use opt-out and restricts Chat', async t => {
  const { root, load } = stage(t, ['dsh-app-boot', 'dsh-hmr'])
  assert.ok(adaptPackagedProfileStartup(root))
  const { loadProfileDirectory, composeEntries } = await load('dsh-app-boot')
  const { Config, CuaConfig } = await import(pathToFileURL(join(vendor, '@deepseek-ai/dsh-cua/lib/index.js')).href)
  const profile = join(root, 'clean', 'web')
  mkdirSync(profile, { recursive: true })
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dsh: { profile: { bundles } },
  }))
  const loaded = loadProfileDirectory('dsh', profile, join(vendor, '@deepseek-ai/dsh/package.json'))
  const rows = composeEntries([...loaded.layers.map(layer => layer.patches), loaded.patches])
  const cua = rows.find(row => row.id === 'ui-cua')
  assert.equal(Config(cua.config ?? {}).enabled.get(), true)
  assert.equal(Config({ enabled: false }).enabled.get(), false)
  const defaults = CuaConfig({})
  assert.equal(defaults.offerSkill, true)
  assert.equal(defaults.requireSystemInputApproval, true)
  assert.equal(defaults.approvalTimeoutMs, 30_000)
  assert.equal(rows.find(row => row.id === 'agent-preset-registry').config.default, 'ptc')
  assert.equal(rows.find(row => row.id === 'preset-standard').config.availability, 'legacy')
  assert.equal(rows.find(row => row.id === 'preset-minimal').config.availability, 'hidden')
  const presets = new Map(rows.filter(row => row.name === '@deepseek-ai/dsh-agent-preset')
    .map(row => [row.config.id, row.config.plugins]))
  assert.equal(presets.has('cordis'), false)
  assert.ok(presets.get('ptc').some(row => row.name === '@deepseek-ai/dsh-tool-registry-ptc' && !row.disabled))
  for (const [id, expected] of Object.entries({ ptc: 'cua', standard: 'cua_run_code', chat: null, minimal: null })) {
    const tools = presets.get(id).filter(row => row.name === '@deepseek-ai/dsh-tool-cua' && !row.disabled)
    assert.deepEqual(tools.map(row => row.config.exposedTool), expected === null ? [] : [expected], id)
  }
  assert.equal(rows.find(row => row.id === 'deepseek-account-notifications').name, '@deepseek-ai/dsh-deepseek-account-notifications')
  const chat = presets.get('chat')
  assert.deepEqual(chat.find(row => row.id === 'tool-registry-native').config.allow, ['web_search', 'web_fetch'])
  assert.equal(chat.find(row => row.id === 'optional-working-directory-context').config.required, false)
  assert.equal(chat.find(row => row.id === 'persona').config.includeRuntimeContext, false)
})

test('packaged boot preserves the host migration from the optional CUA bundle to the web settings row', async t => {
  const { root, load } = stage(t, ['dsh-app-boot', 'dsh-hmr'])
  assert.ok(adaptPackagedProfileStartup(root))
  const { loadProfileDirectory, composeEntries } = await load('dsh-app-boot')
  const anchor = join(vendor, '@deepseek-ai/dsh/package.json')
  const retired = '@deepseek-ai/dsh-cua-bundle'
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
  for (const { label, selected, override, expected } of [
    { label: 'enabled', selected: true, expected: true },
    { label: 'explicitly-disabled', selected: true, override: { enabled: false, blockPreview: true }, expected: false },
    { label: 'dependency-only', selected: false, expected: undefined },
  ]) {
    const profile = join(root, label, 'web')
    mkdirSync(profile, { recursive: true })
    if (override) writeFileSync(join(profile, 'cordis.patch.yml'), `- id: ui-cua\n  config: ${JSON.stringify(override)}\n`)
    const file = join(profile, 'package.json')
    writeFileSync(file, JSON.stringify({
      name: 'dsh-profile-web', private: true, dependencies: { [retired]: '*' },
      dsh: { profile: { bundles: selected ? [...bundles, retired] : bundles } },
    }))
    const read = () => {
      const loaded = loadProfileDirectory('dsh', profile, anchor)
      assert.deepEqual(loaded.skippedBundles, [])
      const rows = composeEntries([...loaded.layers.map(layer => layer.patches), loaded.patches])
      const cua = rows.filter(row => row.id === 'ui-cua')
      assert.equal(cua.length, 1)
      assert.equal(cua[0].config?.enabled, expected, label)
      if (override) assert.deepEqual(cua[0].config, override)
    }
    read()
    const migrated = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(migrated.dsh.profile.bundles, bundles)
    assert.deepEqual(migrated.dependencies, {})
    read()
  }
})

test('plugin adaptations skip changed entries, hard links and symlinks independently', t => {
  const { root, entry } = stage(t, plugins)
  linkSync(entry('dsh-tool-web'), join(root, 'linked'))
  const client = entry('dsh-mcp-client')
  const target = join(root, 'external')
  cpSync(client, target)
  rmSync(client)
  symlinkSync(target, client)
  writeFileSync(entry('dsh-plugin-manager'), 'new release')
  assert.deepEqual(adaptPackagedPlugins(root), ['dsh-client-modules'])
  assert.deepEqual(adaptPackagedPlugins(root), [])
  assert.equal(readFileSync(entry('dsh-plugin-manager'), 'utf8'), 'new release')
  assert.match(readFileSync(target, 'utf8'), /from "@modelcontextprotocol\/client"/u)
})

test('client lookup reuses only the matched manifest, including a path-only fallback', async t => {
  const name = 'dsh-client-modules'
  const { root, load } = stage(t, [name])
  assert.deepEqual(adaptPackagedPlugins(root), [name])
  const { ClientModuleRegistry } = await load(name)
  const registry = Object.create(ClientModuleRegistry.prototype)
  const file = join(root, 'package.json')
  cpSync(join(vendor, '@deepseek-ai/dsh-client-locale/package.json'), file)
  const expected = '@deepseek-ai/dsh-client-locale'
  const locate = () => registry.nearestPackage(pathToFileURL(join(root, 'lib/index.js')).href, expected)
  const match = locate()
  registry.locatePkgJson = () => match
  writeFileSync(file, JSON.stringify({ name: expected }))
  assert.equal(registry.resolveMeta(expected, '').meta.manifestPath, file)
  registry.locatePkgJson = locate
  assert.equal(registry.resolveMeta(expected, ''), null, 'later lookups read the new manifest')
  registry.locatePkgJson = () => ({ path: file, packageName: expected })
  assert.equal(registry.resolveMeta(expected, ''), null)
})

test('web plugins stay callable while expensive dependencies load only on demand', async t => {
  const { root, load } = stage(t, plugins)
  assert.deepEqual(adaptPackagedPlugins(root), plugins, 'review the transforms when upgrading dsh')
  const loads = []
  const hooks = registerHooks({
    load(url, context, next) {
      loads.push(url)
      return next(url, context)
    },
  })
  t.after(() => hooks.deregister())
  const { PluginManager } = await load('dsh-plugin-manager')
  const { formatFetchOutput } = await load('dsh-tool-web')
  const { McpClientHost, createMcpToolDefinition } = await load('dsh-mcp-client')
  const host = Object.create(McpClientHost.prototype)
  host.ownerContext = {}
  const base = { transport: 'stdio', command: process.execPath, cwd: root }
  assert.throws(() => host.validate({ ...base, serverName: 'invalid name' }, ['fixture']), /server name/u)
  const server = join(root, 'fixture.cjs')
  writeFileSync(server, `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (id === undefined) return
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })`)
  const config = host.validate({ ...base, args: [server], serverName: 'fixture' }, ['fixture'])
  const tool = createMcpToolDefinition({}, {
    name: 'echo', rawName: 'echo', inputSchema: { type: 'object' },
    call: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  })
  const output = (kind, content) => formatFetchOutput({ url: 'https://example.invalid', statusCode: 200, body: { kind, content } }, 1024)
  assert.match(output('text', 'plain'), /plain/u)
  assert.ok(!loads.some(url => /chamber-mcp-sdk|@modelcontextprotocol|\/execa\/|\/turndown\//u.test(url)))
  const [probe, result] = await Promise.all([host.probe(config, { timeoutMs: 10_000 }), tool.execute({}, {})])
  assert.equal(probe.ok, true, probe.message)
  assert.deepEqual(probe.toolNames, ['echo'])
  assert.equal(probe.closeConfirmed, true)
  assert.equal(result.content[0].text, 'ok')
  assert.equal(loads.filter(url => url.endsWith('/chamber-mcp-sdk.mjs')).length, 1)
  const args = ['-e', 'console.log("https://registry.invalid/")']
  const registry = await PluginManager.prototype.registries.call({
    configuredRegistries: { fallbackRegistries: [] },
    profile: { dir: root, packageManager: { command: process.execPath, args } },
    inspectTimeoutMs: 10_000,
  })
  assert.equal(registry.resolved, 'https://registry.invalid/')
  const html = '<h1>Title</h1><script>hidden</script><del>strike</del>'
  for (let i = 0; i < 2; i++) {
    const text = output('html', html)
    assert.match(text, /# Title/u)
    assert.match(text, /~~strike~~/u)
    assert.doesNotMatch(text, /hidden/u)
  }
})
