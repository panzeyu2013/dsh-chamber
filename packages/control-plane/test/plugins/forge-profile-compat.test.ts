import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { forgeProfileCompatibilityArgs } from '../../src/forge-profile-compat.ts'

const worktree = { id: 'worktree', name: '@deepseek-ai/dsh-experimental-worktree' }
const tool = { id: 'tool-worktree', name: '@deepseek-ai/dsh-experimental-tool-worktree' }
const standalone = { packageName: tool.name, patches: [{ insert: [worktree, tool] }] }
const forge = {
  packageName: '@deepseek-ai/dsh-experimental-forge-bundle',
  patches: [{ insert: [worktree, tool, { id: 'forge-panel', name: '@deepseek-ai/dsh-experimental-client-ui-forge' }] }],
}

const anchor = 'const patches = options.userLayer !== false && existsSync(patchPath)'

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

test('managed profile composition reuses the row pair in either order and preserves unrelated configuration', () => {
  const custom = { ...standalone, patches: [{ insert: [{ ...worktree, config: { retainOnArchive: true } }, tool] }] }
  const duplicateId = { ...forge, patches: [...forge.patches, { insert: [worktree] }] }
  const otherBundle = { ...standalone, packageName: 'custom' }
  const profiles = [[standalone, forge], [forge, standalone], [standalone], [forge],
    [custom, forge], [standalone, duplicateId], [otherBundle, forge]]

  const output = withAppBoot(
    'export function load(layers, options = { userLayer: false }) {\n' +
    '  const patchPath = "fixture";\n' +
    '  ' + anchor + ' ? [] : [{ id: "worktree", config: { retainOnArchive: true } }];\n' +
    '  return { layers, patches };\n}\n',
    moduleUrl => execFileSync(process.execPath, [
      ...forgeProfileCompatibilityArgs, '--input-type=module', '--eval',
      'import { load } from ' + JSON.stringify(moduleUrl) + ';' +
      'console.log(JSON.stringify(' + JSON.stringify(profiles) + '.map(layers => load(layers))));',
    ], { encoding: 'utf8' }),
  )
  const reused = { ...standalone, patches: [] }
  assert.deepEqual(JSON.parse(output), [[reused, forge], [forge, reused], ...profiles.slice(2)].map(layers => ({
    layers, patches: [{ id: 'worktree', config: { retainOnArchive: true } }],
  })))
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
