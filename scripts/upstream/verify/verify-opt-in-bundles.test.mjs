/**
 * Negative controls for the D2 opt-in ledger gate (verify-opt-in-bundles.mjs).
 *
 * Every rule must REJECT its own bad shape: a gate that only passes the real ledger
 * proves nothing (a deleted rule would stay green). The fixtures are synthetic — the
 * gate's production wiring is exercised by `verify:opt-in-bundles` in check:static.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DISPOSITIONS, checkRepository, judge, judgePackagedBundles, parseBundlePolicy, parseOfficialBundles, scanRepositoryBundles, scanVendorBundles, verifyInstalledBundles,
} from './verify-opt-in-bundles.mjs'

const BUNDLES_TS = `/** fixture bundles: @scope/base @scope/web @scope/acp @scope/optional-one @scope/opt-hidden @scope/hidden @scope/connector @scope/ghost */
/** doc mention with markdown [links](../../x.md) and the prefix @scope/base-extra before every declaration */
export const PROFILE_TEMPLATES: Record<string, ProfileTemplate> = {
  acp: {
    bundles: ['@scope/base', '@scope/acp'],
  },
  web: {
    bundles: ['@scope/base', '@scope/web'],
  },
  'sdk-preset': {
    bundles: ['@scope/base', '@scope/sdk', '@scope/sdk-preset'],
  },
  'sdk-minimal': {
    bundles: ['@scope/base'],
  },
}

/** another docblock with [brackets] */
export const OPTIONAL_BUNDLES: readonly string[] = [
  '@scope/optional-one',
  '@scope/opt-hidden',
]

/** retired set */
export const RETIRED_BUNDLES: ReadonlySet<string> = new Set([
  '@scope/retired',
])

export const ON_DEMAND_BUNDLES: readonly string[] = ['@scope/on-demand']
export const CONNECTOR_BUNDLES: readonly string[] = ['@scope/connector']
`

const OFFICIAL = parseOfficialBundles(BUNDLES_TS)

const POLICY_TS = `
/** docblock mentions HIDDEN_BUNDLES in [prose] before the declaration */
export const HIDDEN_BUNDLES: ReadonlySet<string> = new Set([
  '@scope/opt-hidden',
  '@scope/web',
  '@scope/connector',
])
`

const POLICY = parseBundlePolicy(POLICY_TS)

const VENDOR = [
  { package: '@scope/base', path: 'packages/base/package.json', listedByDefault: undefined, platforms: undefined },
  { package: '@scope/web', path: 'packages/web/package.json', listedByDefault: undefined, platforms: undefined },
  { package: '@scope/acp', path: 'packages/acp/package.json', listedByDefault: undefined, platforms: undefined },
  { package: '@scope/optional-one', path: 'packages/optional-one/package.json', listedByDefault: undefined, platforms: undefined },
  { package: '@scope/opt-hidden', path: 'packages/opt-hidden/package.json', listedByDefault: undefined, platforms: undefined },
  { package: '@scope/hidden', path: 'packages/hidden/package.json', listedByDefault: false, platforms: undefined },
  { package: '@scope/connector', path: 'packages/connector/package.json', listedByDefault: undefined, platforms: undefined },
]

test('the Swift app retains carried bundles and their manifest visibility', () => {
  const bundles = [
    { package: '@scope/base', disposition: 'default-enabled', scope: 'shipped-closure' },
    { package: '@scope/acp', disposition: 'not-applicable', scope: 'shipped-closure' },
    { package: '@scope/hidden', disposition: 'hidden-by-default', scope: 'shipped-closure' },
    { package: '@scope/connector', disposition: 'not-carried', scope: 'remote-owned' },
    { package: '@scope/optional-one', disposition: 'upstream-unreleased', scope: 'shipped-closure' },
  ]
  const installed = VENDOR.filter(({ package: name }) =>
    ['@scope/base', '@scope/acp', '@scope/hidden'].includes(name))
  assert.deepEqual(judgePackagedBundles({ bundles }, VENDOR, installed), [])

  const broken = [
    { package: '@scope/base', platforms: ['acp'] },
    { package: '@scope/hidden', listedByDefault: true },
    { package: '@scope/hidden', listedByDefault: true },
    { package: '@scope/connector' },
    { package: '@scope/optional-one' },
    { package: '@scope/new' },
  ]
  const rules = judgePackagedBundles({ bundles }, VENDOR, broken).map(violation => violation.rule)
  assert.deepEqual(rules.sort(), [
    'app-bundle-closure', 'app-bundle-closure', 'app-bundle-closure',
    'app-bundle-visibility', 'app-bundle-visibility', 'app-duplicate-bundle', 'app-unclassified-bundle',
  ])
})

const FILES = {
  'vendor/harness-checkout/packages/util/official-bundles/src/bundles.ts': BUNDLES_TS,
  'vendor/harness-checkout/packages/base/package.json': '{}',
}

const HIDDEN = ['hidden-by-default', 'hidden-from-plugin-page', 'not-carried', 'upstream-unreleased', 'not-applicable']
const entry = (pkg, disposition, extra = {}) => ({
  package: pkg,
  disposition,
  scope: disposition === 'not-carried' ? 'remote-owned' : 'shipped-closure',
  listedIn: HIDDEN.includes(disposition) ? [] : ['local', 'gateway'],
  reason: 'fixture',
  evidence: { path: 'vendor/harness-checkout/packages/util/official-bundles/src/bundles.ts', line: 1 },
  ...extra,
})

const LEDGER = {
  bundles: [
    entry('@scope/base', 'default-enabled'),
    entry('@scope/web', 'default-enabled'),
    entry('@scope/acp', 'not-applicable'),
    entry('@scope/optional-one', 'opt-in-visible'),
    entry('@scope/opt-hidden', 'hidden-from-plugin-page'),
    entry('@scope/hidden', 'hidden-by-default'),
    entry('@scope/connector', 'not-carried'),
  ],
}

const judgeWith = (overrides = {}) => judge({
  ledger: LEDGER,
  official: OFFICIAL,
  vendorBundles: VENDOR,
  cliDeps: new Set(),
  rowDisablesText: '',
  officialPolicy: POLICY,
  readFile: (path) => FILES[path] ?? FILES[path.replace(/^\/repo\//, '')] ?? 'one\ntwo\nthree\n',
  exists: (path) => Object.keys(FILES).some((key) => path.endsWith(key)) || path.includes('package.json'),
  evidenceRoot: '/repo',
  ...overrides,
})

test('the clean fixture passes (and the dispositions are the declared set)', () => {
  assert.deepEqual(judgeWith(), [])
  assert.ok(DISPOSITIONS.includes('opt-in-visible'))
})

test('hidden-by-default cannot also be named by HIDDEN_BUNDLES (use hidden-from-plugin-page)', () => {
  const violations = judgeWith({ officialPolicy: { hidden: new Set(['@scope/opt-hidden', '@scope/hidden']) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'
    && violation.message.includes('HIDDEN_BUNDLES names it')), violations.map((violation) => violation.message).join('; '))
})

test('set equality rejects a vendor bundle missing from the ledger', () => {
  const violations = judgeWith({ vendorBundles: [...VENDOR, { package: '@scope/new', path: 'packages/new/package.json', listedByDefault: undefined, platforms: undefined }] })
  assert.equal(violations.length, 1)
  assert.equal(violations[0].rule, 'set-equality')
})

test('set equality rejects a ledger package that is not a vendor bundle', () => {
  const violations = judgeWith({ ledger: { bundles: [...LEDGER.bundles, entry('@scope/ghost', 'opt-in-visible')] } })
  assert.ok(violations.some((violation) => violation.rule === 'set-equality'))
})

test('default-enabled must be a web template member', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/acp' ? entry('@scope/acp', 'default-enabled') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'))
})

test('hidden-by-default demands listedByDefault=false (or a platform restriction)', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/connector' ? entry('@scope/connector', 'hidden-by-default') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'))
})

test('a duplicate ledger entry is a ledger-shape failure', () => {
  const violations = judgeWith({ ledger: { bundles: [...LEDGER.bundles, entry('@scope/base', 'default-enabled')] } })
  assert.ok(violations.some((violation) => violation.rule === 'ledger-shape'))
})

test('not-applicable is rejected for a bundle outside every profile template', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/connector' ? entry('@scope/connector', 'not-applicable') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'))
})

test('opt-in-visible is rejected for a manifest that hides itself', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/hidden' ? entry('@scope/hidden', 'opt-in-visible') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'))
})

test('default-off also rejects a non-web package recorded as default-enabled', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/acp' ? entry('@scope/acp', 'default-enabled') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'default-off'))
})

test('a visible disposition with an empty listedIn is a visibility-shape failure', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/optional-one' ? entry('@scope/optional-one', 'opt-in-visible', { listedIn: [] }) : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'visibility-shape'))
})

test('row-disabled must be named by bundle-row-disables.ts', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/acp' ? entry('@scope/acp', 'row-disabled') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'))
  const proven = judgeWith({
    ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/acp' ? entry('@scope/acp', 'row-disabled') : item) },
    rowDisablesText: "export const X = { bundle: '@scope/acp', id: 'row' }",
  })
  assert.deepEqual(proven, [])
})

test('unsupported-swift needs the Swift reason and the electron-textures requirement', () => {
  const bad = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/optional-one' ? entry('@scope/optional-one', 'unsupported-swift') : item) } })
  assert.ok(bad.some((violation) => violation.rule === 'disposition'))
  const good = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/optional-one' ? entry('@scope/optional-one', 'unsupported-swift', { reason: 'Swift shell has no textures', requires: ['electron-textures'] }) : item) } })
  assert.deepEqual(good, [])
})

test('not-carried must stay out of the installation dependencies', () => {
  const violations = judgeWith({ cliDeps: new Set(['@scope/connector']) })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'))
})

test('upstream-unreleased must not be named by any official list', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/optional-one' ? entry('@scope/optional-one', 'upstream-unreleased') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'))
})

test('a declared defaultEnabled field is forbidden (it is derived)', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/base' ? { ...item, defaultEnabled: true } : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'no-manifest-patch'))
})

test('evidence anchors must exist and be inside the file', () => {
  const missing = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/base' ? entry('@scope/base', 'default-enabled', { evidence: { path: 'vendor/harness-checkout/packages/nope.json', line: 1 } }) : item) } })
  assert.ok(missing.some((violation) => violation.rule === 'evidence'))
  const outside = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/base' ? entry('@scope/base', 'default-enabled', { evidence: { path: 'vendor/harness-checkout/packages/base/package.json', line: 99 } }) : item) } })
  assert.ok(outside.some((violation) => violation.rule === 'evidence'))
  const wrongLine = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/base' ? entry('@scope/base', 'default-enabled', { evidence: { path: 'vendor/harness-checkout/packages/util/official-bundles/src/bundles.ts', line: 2 } }) : item) } })
  assert.ok(wrongLine.some((violation) => violation.rule === 'evidence'), 'an evidence line must name the bundle package')
})

test('default-off: the derived set is exactly the shipped web template', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/web' ? entry('@scope/web', 'opt-in-visible') : item) } })
  // The rule itself must fire — accepting any other rule (disposition) would let a deleted
  // default-off check stay green (mutation-tested).
  assert.ok(violations.some((violation) => violation.rule === 'default-off'))
})

test('visibility shape: scope mirrors not-carried and listedIn stays in the host domain', () => {
  const swap = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/connector' ? entry('@scope/connector', 'not-carried', { scope: 'shipped-closure' }) : item) } })
  assert.ok(swap.some((violation) => violation.rule === 'visibility-shape'))
  const badHost = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/optional-one' ? entry('@scope/optional-one', 'opt-in-visible', { listedIn: ['web'] }) : item) } })
  assert.ok(badHost.some((violation) => violation.rule === 'visibility-shape'))
  const hiddenButListed = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/hidden' ? entry('@scope/hidden', 'hidden-by-default', { listedIn: ['local'] }) : item) } })
  assert.ok(hiddenButListed.some((violation) => violation.rule === 'visibility-shape'))
})

test('opt-in-visible is rejected for a package no official opt-in list names', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/acp' ? entry('@scope/acp', 'opt-in-visible') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'))
})

test('not-applicable is rejected for a shipped web template member', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/web' ? entry('@scope/web', 'not-applicable') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition'))
})

test('parseOfficialBundles skips doc-comment brackets, type brackets and quoted keys', () => {
  assert.deepEqual(OFFICIAL.templates.web, ['@scope/base', '@scope/web'])
  assert.deepEqual(OFFICIAL.templates['sdk-preset'], ['@scope/base', '@scope/sdk', '@scope/sdk-preset'])
  assert.deepEqual(OFFICIAL.templates['sdk-minimal'], ['@scope/base'])
  assert.deepEqual(OFFICIAL.lists.OPTIONAL_BUNDLES, ['@scope/optional-one', '@scope/opt-hidden'])
  assert.deepEqual(OFFICIAL.lists.RETIRED_BUNDLES, ['@scope/retired'])
  assert.deepEqual(OFFICIAL.lists.ON_DEMAND_BUNDLES, ['@scope/on-demand'])
})

test('profile template discovery stays within each entry and ignores unrelated bundle lists', () => {
  const { templates } = parseOfficialBundles(`
export const PROFILE_TEMPLATES: Record<string, ProfileTemplate> = {
  incomplete: {},
  'cua-mcp': { bundles: ['@scope/cua-mcp'] },
  "another-profile": { bundles: ['@scope/another'] },
}
const extra = {
  other: { bundles: ['@scope/not-a-profile'] },
}
`)
  assert.deepEqual(templates, {
    incomplete: [],
    'cua-mcp': ['@scope/cua-mcp'],
    'another-profile': ['@scope/another'],
  })
})

test('scanVendorBundles keeps private fixtures out and reports listedByDefault', () => {
  const files = {
    '/v/a/package.json': JSON.stringify({ name: '@scope/a', dsh: { bundle: {} } }),
    '/v/b/package.json': JSON.stringify({ name: '@scope/b', private: true, dsh: { bundle: {} } }),
    '/v/c/package.json': JSON.stringify({ name: '@scope/c', dsh: { bundle: { listedByDefault: false } } }),
    '/v/plain/package.json': JSON.stringify({ name: '@scope/plain' }),
  }
  const tree = {
    '/v': [{ name: 'a', isDirectory: () => true }, { name: 'b', isDirectory: () => true }, { name: 'c', isDirectory: () => true }, { name: 'plain', isDirectory: () => true }],
    '/v/a': [{ name: 'package.json', isDirectory: () => false }],
    '/v/b': [{ name: 'package.json', isDirectory: () => false }],
    '/v/c': [{ name: 'package.json', isDirectory: () => false }],
    '/v/plain': [{ name: 'package.json', isDirectory: () => false }],
  }
  const found = scanVendorBundles('/v', (path) => files[path], (dir) => tree[dir] ?? [])
  assert.deepEqual(found.map((bundle) => bundle.package).sort(), ['@scope/a', '@scope/c'])
  assert.equal(found.find((bundle) => bundle.package === '@scope/c').listedByDefault, false)
})

test('scanRepositoryBundles reads public apps/** manifests and keeps private app fixtures out', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'chamber-repo-bundles-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pkg = join(root, 'packages', 'pkg')
  const app = join(root, 'apps', 'public-app')
  const privateApp = join(root, 'apps', 'private-app')
  for (const dir of [pkg, app, privateApp]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@scope/pkg', dsh: { bundle: {} } }))
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: '@scope/public-app', dsh: { bundle: {} } }))
  writeFileSync(join(privateApp, 'package.json'), JSON.stringify({ name: '@scope/private-app', private: true, dsh: { bundle: {} } }))
  const found = scanRepositoryBundles(root)
  assert.deepEqual(found.map((bundle) => bundle.package).sort(), ['@scope/pkg', '@scope/public-app'])
})

test('the installed check uses the first manifest even if it lacks a bundle declaration', t => {
  const root = mkdtempSync(join(tmpdir(), 'chamber-installed-bundles-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scope = join(root, 'node_modules', '@deepseek-ai')
  const cli = join(scope, 'dsh')
  mkdirSync(cli, { recursive: true })
  writeFileSync(join(cli, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }))
  const name = '@deepseek-ai/dsh-web-app'
  const ledger = { bundles: [entry(name, 'default-enabled')] }
  const vendor = [{ package: name }]
  const verify = () => verifyInstalledBundles(ledger, vendor, root)
  const writeBundle = dir => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name, dsh: { bundle: { patch: ['./base.yml', './next.yml'] } },
    }))
    writeFileSync(join(dir, 'base.yml'), '[]\n')
    writeFileSync(join(dir, 'next.yml'), '[]\n')
  }

  const direct = join(scope, 'dsh-web-app')
  writeBundle(direct)
  assert.deepEqual(verify(), [])
  const misplaced = join(scope, 'archive', 'dsh-web-app')
  mkdirSync(join(scope, 'archive'))
  renameSync(direct, misplaced)
  assert.deepEqual(verify().map(({ rule }) => rule), ['app-bundle-closure'])
  renameSync(misplaced, direct)
  rmSync(join(direct, 'next.yml'))
  assert.deepEqual(verify().map(({ rule }) => rule), ['app-bundle-patch'])
  writeFileSync(join(direct, 'next.yml'), '[]\n')

  const shadow = join(cli, 'node_modules', '@deepseek-ai', 'dsh-web-app')
  writeBundle(shadow)
  assert.deepEqual(verify().map(({ rule }) => rule), ['app-duplicate-bundle'])
  writeFileSync(join(shadow, 'package.json'), JSON.stringify({ name }))
  assert.deepEqual(verify().map(({ rule }) => rule), ['app-duplicate-bundle', 'app-bundle-closure'])
  rmSync(join(shadow, 'package.json'))
  assert.deepEqual(verify(), [])
})

test('parseBundlePolicy parses the HIDDEN_BUNDLES set and fails closed without a declaration', () => {
  assert.deepEqual([...POLICY.hidden].sort(), ['@scope/connector', '@scope/opt-hidden', '@scope/web'])
  assert.throws(() => parseBundlePolicy('export const OTHER_BUNDLES = []'), /HIDDEN_BUNDLES/u)
  assert.throws(() => parseBundlePolicy('export const HIDDEN_BUNDLES: ReadonlySet<string> = new Set([])'), /no package names/u)
})

test('hidden-from-plugin-page is accepted for an OPTIONAL bundle the vendor HIDDEN policy names', () => {
  assert.ok(DISPOSITIONS.includes('hidden-from-plugin-page'))
  assert.deepEqual(judgeWith(), [])
})

test('hidden-from-plugin-page is rejected when the vendor HIDDEN policy does not name the package', () => {
  const violations = judgeWith({ officialPolicy: { hidden: new Set(['@scope/web', '@scope/connector']) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition' && violation.message.includes('HIDDEN_BUNDLES does not name it')))
})

test('hidden-from-plugin-page is rejected for a hidden template member (not an opt-in bundle)', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/web' ? entry('@scope/web', 'hidden-from-plugin-page') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition' && violation.message.includes('OPTIONAL/ON_DEMAND')))
})

test('hidden-from-plugin-page is rejected for a hidden connector bundle', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/connector' ? entry('@scope/connector', 'hidden-from-plugin-page') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition' && violation.message.includes('OPTIONAL/ON_DEMAND')))
})

test('opt-in-visible is rejected when the vendor HIDDEN policy keeps the package off the page', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/opt-hidden' ? entry('@scope/opt-hidden', 'opt-in-visible') : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'disposition' && violation.message.includes('HIDDEN_BUNDLES keeps it off the plugin page')))
})

test('hidden-from-plugin-page must not claim a host listing', () => {
  const violations = judgeWith({ ledger: { bundles: LEDGER.bundles.map((item) => item.package === '@scope/opt-hidden' ? entry('@scope/opt-hidden', 'hidden-from-plugin-page', { listedIn: ['local'] }) : item) } })
  assert.ok(violations.some((violation) => violation.rule === 'visibility-shape'))
})

test('the committed ledger proves against the real vendor tree', (t) => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
  if (!existsSync(join(repoRoot, 'vendor/harness-checkout/packages/util/official-bundles/src/plugin-manager.ts'))) {
    t.skip('vendor checkout not materialized')
    return
  }
  assert.deepEqual(checkRepository(repoRoot), [])
})

/** A fixture root that reaches the vendor policy read and stops at the missing file. */
function repositoryRoot(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'chamber-opt-in-root-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts/upstream/registry'), { recursive: true })
  writeFileSync(join(root, 'scripts/upstream/registry/opt-in-bundles.json'), JSON.stringify({ bundles: [] }))
  const official = join(root, 'vendor/harness-checkout/packages/util/official-bundles/src')
  mkdirSync(official, { recursive: true })
  writeFileSync(join(official, 'bundles.ts'), BUNDLES_TS)
  return root
}

test('checkRepository fails closed when the vendor plugin-manager policy is missing', (t) => {
  assert.throws(() => checkRepository(repositoryRoot(t)), /plugin-manager\.ts/u)
})

/**
 * Materialize the CLI gate and its shared entry-guard module inside one fixture root: the
 * copied script imports \`../../lib/cli.mjs\`, so the guard must exist in the fixture too.
 */
function materializeCliGate(root) {
  const script = join(root, 'scripts/upstream/verify/verify-opt-in-bundles.mjs')
  mkdirSync(dirname(script), { recursive: true })
  copyFileSync(fileURLToPath(new URL('./verify-opt-in-bundles.mjs', import.meta.url)), script)
  const lib = join(root, 'scripts/lib/cli.mjs')
  mkdirSync(dirname(lib), { recursive: true })
  copyFileSync(fileURLToPath(new URL('../../lib/cli.mjs', import.meta.url)), lib)
  return script
}

test('the CLI reports unusable inputs as exit 2, not as a ledger violation', (t) => {
  const root = repositoryRoot(t)
  const script = materializeCliGate(root)
  const result = spawnSync(process.execPath, [realpathSync(script)], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /cannot read its inputs/u)
})

test('a symlinked-directory invocation still executes the gate (the imported guard never no-ops)', (t) => {
  const root = repositoryRoot(t)
  const script = materializeCliGate(root)
  const linkDir = join(root, 'linked-verify')
  try {
    symlinkSync(dirname(script), linkDir)
  } catch {
    t.skip('symlinks unavailable on this platform')
    return
  }
  const result = spawnSync(process.execPath, [join(linkDir, 'verify-opt-in-bundles.mjs')], { encoding: 'utf8' })
  assert.equal(result.status, 2, result.stdout + result.stderr)
  assert.match(result.stderr, /cannot read its inputs/u,
    'a symlinked invocation must run the CLI; a bare URL comparison exits 0 with empty streams')
})
