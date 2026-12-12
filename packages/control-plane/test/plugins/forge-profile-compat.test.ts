import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { forgeProfileCompatibilityArgs, forgeProfileInsertionOffset } from '../../src/forge-profile-compat.ts'

const worktree = { id: 'worktree', name: '@deepseek-ai/dsh-experimental-worktree' }
const tool = { id: 'tool-worktree', name: '@deepseek-ai/dsh-experimental-tool-worktree' }
const standalone = { packageName: tool.name, patches: [{ insert: [worktree, tool] }] }
const forge = {
  packageName: '@deepseek-ai/dsh-experimental-forge-bundle',
  patches: [{ insert: [worktree, tool, { id: 'forge-panel', name: '@deepseek-ai/dsh-experimental-client-ui-forge' }] }],
}

function withAppBoot<T>(body: string, run: (moduleUrl: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'chamber-forge-profile-'))
  const module = join(dir, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')
  try {
    mkdirSync(dirname(module), { recursive: true })
    writeFileSync(join(dir, 'node_modules/@deepseek-ai/dsh-app-boot/package.json'), '{"type":"module"}')
    writeFileSync(module, body)
    return run(pathToFileURL(module).href)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runProfileFixture(profiles: readonly unknown[][]) {
  const result = withAppBoot(
    `import { existsSync } from 'node:fs'
import { join } from 'node:path'
const PROFILE_PATCH_FILENAME = 'fixture'
export function loadProfileDirectory(dir, incoming, options = { userLayer: false }) {
  const layers = []
  layers.push(...incoming)
  const patchPath = join(dir, PROFILE_PATCH_FILENAME)
  const patches = options.userLayer !== false && existsSync(patchPath) ? [] : [{ id: "worktree", config: { retainOnArchive: true } }]
  return { layers, patches }
}`,
    moduleUrl => spawnSync(process.execPath, [
      ...forgeProfileCompatibilityArgs, '--input-type=module', '--eval',
      'import { loadProfileDirectory } from ' + JSON.stringify(moduleUrl) + ';' +
      'console.log(JSON.stringify(' + JSON.stringify(profiles) + '.map(layers => loadProfileDirectory(".", layers))));',
    ], { encoding: 'utf8' }),
  )
  assert.equal(result.status, 0, result.stderr)
  return { profiles: JSON.parse(result.stdout), warnings: result.stderr.trim().split('\n').filter(Boolean) }
}

test('managed profile composition reuses the row pair in either order and preserves unrelated configuration', () => {
  const custom = { ...standalone, patches: [{ insert: [{ ...worktree, config: { retainOnArchive: true } }, tool] }] }
  const duplicateId = { ...forge, patches: [...forge.patches, { insert: [worktree] }] }
  const group = { id: 'group', group: true, config: [worktree] }
  const nestedDuplicate = { ...forge, patches: [...forge.patches, { insert: [group] }] }
  const otherBundle = { ...standalone, packageName: 'custom' }
  const profiles = [[standalone, forge], [forge, standalone], [standalone], [forge],
    [otherBundle, forge], [custom, forge], [standalone, duplicateId], [standalone, nestedDuplicate],
    [standalone, standalone, forge]]

  const result = runProfileFixture(profiles)
  const reused = { ...standalone, patches: [] }
  assert.deepEqual(result.profiles, [[reused, forge], [forge, reused], ...profiles.slice(2)].map(layers => ({
    layers, patches: [{ id: 'worktree', config: { retainOnArchive: true } }],
  })))
  assert.equal(result.warnings.length, 4)
  for (const warning of result.warnings) assert.match(warning, /Forge and standalone Worktree bundle rows changed.*read-only/u)
})

test('an unrecognized host artifact stays loadable and reports the compatibility anchor drift', () => {
  const result = withAppBoot('export const value = "unmodified";', moduleUrl => spawnSync(process.execPath, [
    ...forgeProfileCompatibilityArgs, '--input-type=module', '--eval',
    'import { value } from ' + JSON.stringify(moduleUrl) + '; console.log(value);',
  ], { encoding: 'utf8' }))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'unmodified')
  assert.match(result.stderr, /Forge worktree bundle compatibility anchor changed/u)
})

test('the pinned app-boot source and both official bundle patches match the managed compatibility hook', t => {
  const vendor = fileURLToPath(new URL('../../../../vendor/harness-checkout/', import.meta.url))
  if (!existsSync(join(vendor, 'pnpm-workspace.yaml'))) {
    t.skip('pinned vendor checkout is not materialized')
    return
  }
  const appBoot = readFileSync(join(vendor, 'packages/boot/app-boot/src/profile.ts'), 'utf8')
  assert.ok(forgeProfileInsertionOffset(appBoot) >= 0, 'the pinned app-boot source must support the preload insertion')
  // Use Include's installed YAML dependency. These pinned patches use the plain core schema.
  const { parse } = createRequire(join(vendor, 'vendor/include/package.json'))('yaml') as {
    parse(source: string): unknown[]
  }
  const [standaloneLayer, forgeLayer] = ['tool-worktree', 'forge-bundle'].map(bundle => {
    const directory = join(vendor, 'packages/experimental', bundle)
    const { name, dsh } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
      name: string
      dsh: { bundle: { patch: string | string[] } }
    }
    const patches = [dsh.bundle.patch].flat().flatMap(file => parse(readFileSync(join(directory, file), 'utf8')))
    return { packageName: name, patches }
  })
  assert.ok(standaloneLayer && forgeLayer)
  const result = runProfileFixture([[standaloneLayer, forgeLayer], [forgeLayer, standaloneLayer]])
  const reused = { ...standaloneLayer, patches: [] }
  assert.deepEqual(result.profiles.map((profile: { layers: unknown[] }) => profile.layers),
    [[reused, forgeLayer], [forgeLayer, reused]])
  assert.deepEqual(result.warnings, [])
})

test('the materialized npm app-boot composes both bundles and restores either standalone selection', t => {
  const modules = fileURLToPath(new URL('../../../../packages/desktop/vendor/dsh/node_modules/@deepseek-ai/', import.meta.url))
  const appBoot = join(modules, 'dsh-app-boot/lib/index.js')
  const installation = join(modules, 'dsh/package.json')
  if (!existsSync(installation)) {
    t.skip('npm runtime is absent; bundle:dsh materializes the published app-boot')
    return
  }
  const profiles = [[standalone.packageName, forge.packageName], [forge.packageName, standalone.packageName],
    [standalone.packageName], [forge.packageName]]
  const dir = mkdtempSync(join(tmpdir(), 'chamber-forge-runtime-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  const output = execFileSync(process.execPath, [...forgeProfileCompatibilityArgs, '--input-type=module', '--eval', `
    import { join } from 'node:path'
    import { initProfile, loadProfileDirectory, composeEntries } from ${JSON.stringify(pathToFileURL(appBoot).href)}
    const rows = ${JSON.stringify(profiles)}.map((bundles, index) => {
      const profileDir = join(${JSON.stringify(dir)}, String(index))
      initProfile(profileDir, bundles)
      const profile = loadProfileDirectory('dsh', profileDir, ${JSON.stringify(installation)})
      if (profile.skippedBundles.length > 0) throw new Error(JSON.stringify(profile.skippedBundles))
      return composeEntries(profile.layers.map(layer => layer.patches)).map(row => row.id)
    })
    console.log(JSON.stringify(rows))`], { encoding: 'utf8' })
  const [standaloneFirst, forgeFirst, worktreeOnly, forgeOnly] = JSON.parse(output)
  assert.deepEqual(worktreeOnly, ['worktree', 'tool-worktree'])
  assert.deepEqual(forgeOnly.filter((id: string) => worktreeOnly.includes(id)), worktreeOnly)
  assert.deepEqual(standaloneFirst, forgeOnly)
  assert.deepEqual(forgeFirst, forgeOnly)
})
