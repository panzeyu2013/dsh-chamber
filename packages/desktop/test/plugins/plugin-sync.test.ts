/**
 * Remote plugin sync orchestration (design 13) unit tests — part 1:
 * localPluginList classification (bundle/client/plain/materialize/unsyncable +
 * path-traversal defense, registry-driven chamber projection) and
 * the spec/dependency classifiers.
 * Remote-read, renderer-projection and seed fail-closed assertions also live in
 * this file; the shared fixtures are plugin-sync-fixtures.ts.
 */

import { test } from 'node:test'
import { createSshHostPackages } from '../../host-ssh-packages.ts'
import { NotificationSourceIncarnations } from '../../notifications.ts'
import type { TransportManager } from '../../transport-manager.ts'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { classifyDependencyValue, classifyLocalDependency, CLIENT_GRAPH_PACKAGE_NAME, computeCordisPatchUpdate, GIT_WORKTREE_PACKAGE_NAME, localPluginList, MATERIALIZED_VALUE_MASK, parseRemoteManifest, PLUGIN_SPEC_PATTERN, PLUGIN_NAME_PATTERN, CHAMBER_HOST_PACKAGES, redactLocalPluginManifest, redactRemotePluginManifest, remotePluginList, seedRemoteChamberHostPackages, shouldPreferPinnedRuntimeLockfile } from '../../plugin-sync.ts'
import { hasXWildcard, HOST_GIT_WORKTREE_INSERT, HOST_GRAPH_INSERT, HOST_OPEN_IN_INSERT, isMaterializedValue, parsePluginManifest } from '../../control-plane-module.ts'
import { hasXWildcard as wireHasXWildcard } from '../../../dsh-chamber-wire/src/plugin-manifest.ts'
import type { ChamberHostPackageSeed, ExecFn } from '../../plugin-sync.ts'
import { chamberPackageOf, chamberFacts, chamberProjection, chamberStateOf } from '../support/chamber-projection.ts'
import { chamberFact, err, expectedChamberFacts, ok, okBytes, SEED_SPEC, tempDir } from './plugin-sync-fixtures.ts'

// Insert ids live in the authoritative seed registry (control-plane-module).
const CLIENT_GRAPH_INSERT_ID = HOST_GRAPH_INSERT.id
const GIT_WORKTREE_INSERT_ID = HOST_GIT_WORKTREE_INSERT.id

function writeLocalProfile(root: string, dependencies: Record<string, string>, bundles: string[]): string {
  const profileDir = join(root, 'profiles', 'web')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies,
    dsh: { profile: { bundles } },
  }, undefined, 2))
  return profileDir
}

function writeDepManifest(profileDir: string, name: string, dsh?: unknown): void {
  const dir = join(profileDir, 'node_modules', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, ...(dsh !== undefined ? { dsh } : {}) }))
}

// ============================================================================
// dependency-value classification / packageNameFromSpec
// ============================================================================

test('classifyDependencyValue rejects semver x-wildcards (ranges), exact versions stay sync', () => {
  for (const value of ['1.x', '1.2.x', 'x', '^1.x', '~1.2.x']) {
    assert.equal(classifyDependencyValue(value).kind, 'unsyncable', `value ${value} is an x-wildcard range`)
  }
  // Exact / locked versions still sync.
  assert.deepEqual(classifyDependencyValue('^1.2.3'), { kind: 'sync' })
})
test('PLUGIN_SPEC_PATTERN / PLUGIN_NAME_PATTERN reject shell metacharacters and file specs', () => {
  for (const bad of ['foo; rm -rf /', 'foo | bar', 'foo@>1.0.0', 'foo@1.0.0 || foo@2.0.0', 'file:/tmp/x.tgz', 'foo@*', '$(whoami)']) {
    assert.equal(PLUGIN_SPEC_PATTERN.test(bad), false, `should reject ${bad}`)
  }
  assert.equal(PLUGIN_NAME_PATTERN.test('../../etc/passwd'), false)
  assert.equal(PLUGIN_NAME_PATTERN.test('@scope/pkg'), true)
  assert.equal(PLUGIN_NAME_PATTERN.test('pkg'), true)
})
test('classifyDependencyValue: ordinary version VALUES are syncable, never unsyncable', () => {
  // Dependency values are synced as `<name>@<value>` — a bare `^1.0.0` must
  // be judged by the version grammar, not the full name@spec grammar (the
  // latter mislabels these as unsyncable → a wrong badge in the local list
  // tab).
  for (const value of ['^1.0.0', '~2.0.0', '1.2.3', 'v1.0.0', '1.0.0-beta.1', 'latest', 'next', '^0.0.1-alpha.2']) {
    assert.deepEqual(classifyDependencyValue(value), { kind: 'sync' }, `value ${value} is syncable`)
  }
  // Materialize specs keep their kind — now judged by the SHARED wire ruler
  // `isMaterializedValue` (design 21 decision 18), not a desktop-local regex:
  // file:/link:, relative (./ ../, including bare . / .. and backslash forms),
  // absolute (/ \ C:\) and home-relative (~ ~/x ~\x) are all machine-local
  // paths.
  const PATH_VALUES = [
    'file:../pkg', 'FILE:/x', 'link:./pkg',
    './pkg', '../pkg', '.', '..', '.\\pkg', '..\\pkg',
    '/abs/pkg', '\\abs\\pkg', '~/pkg', '~', '~\\pkg',
    'C:\\pkg', 'c:/pkg', '\\\\srv\\share',
  ]
  for (const value of PATH_VALUES) {
    assert.deepEqual(classifyDependencyValue(value), { kind: 'materialize' }, `value ${value} is a materialize path`)
  }
  // The classifier IS the shared ruler: every corpus value (and the values that
  // must NOT be paths) classifies identically on both.
  for (const value of [...PATH_VALUES, '^1.2.3', '~1.2.0', '~1.2.x', '.foo', 'latest', 'workspace:*', 'https://example.com/pkg.tgz']) {
    assert.equal(
      classifyDependencyValue(value).kind === 'materialize',
      isMaterializedValue(value),
      `value ${value} agrees with the wire ruler`,
    )
  }
  // Ruler exclusions stay pinned: a bare dot-name is not a path and a tilde
  // RANGE is a registry value, never a home path.
  assert.equal(isMaterializedValue('.foo'), false)
  assert.equal(classifyDependencyValue('.foo').kind, 'unsyncable')
  assert.deepEqual(classifyDependencyValue('~1.2.0'), { kind: 'sync' })
  // Genuinely unsyncable values stay unsyncable with a reason.
  for (const value of ['workspace:*', 'npm:alias@^1.0.0', 'git+https://example.com/x.git', '>=1.0.0 <2.0.0', '1.0.0 || 2.0.0', '*']) {
    const cls = classifyDependencyValue(value)
    assert.equal(cls.kind, 'unsyncable', `value ${value} is unsyncable`)
    assert.ok(cls.kind === 'unsyncable' && cls.reason.length > 0, `value ${value} carries a reason`)
  }
})

test('parseRemoteManifest delegates to the wire parse algorithm, keeping the desktop fault wording', () => {
  const text = JSON.stringify({
    dependencies: { a: '^1.0.0', bad: 7, 'file-dep': 'file:../x' },
    dsh: { profile: { bundles: ['a', 7] } },
  })
  const wire = parsePluginManifest(text)
  assert.ok(wire.ok)
  assert.deepEqual(parseRemoteManifest(text), { dependencies: wire.dependencies, bundles: wire.bundles })
  assert.deepEqual(parseRemoteManifest(text).dependencies, { a: '^1.0.0', 'file-dep': 'file:../x' },
    'non-string dependency values are dropped, raw values are kept')
  assert.deepEqual(parseRemoteManifest(text).bundles, ['a'], 'non-string bundle members are dropped')
  // invalid-json keeps the JSON error detail in the desktop's message.
  const wireInvalid = parsePluginManifest('{ nope')
  assert.ok(!wireInvalid.ok && wireInvalid.fault === 'invalid-json')
  const invalid = parseRemoteManifest('{ nope')
  assert.equal(invalid.error, `failed to parse remote package.json: ${wireInvalid.detail}`)
  // not-an-object keeps the exact desktop copy for every primitive/array shape.
  for (const notObject of ['null', '[]', '"x"', '42', 'true']) {
    assert.deepEqual(parseRemoteManifest(notObject), {
      dependencies: {},
      bundles: [],
      error: 'remote package.json is not a JSON object',
    }, notObject)
  }
})

// ============================================================================
// localPluginList
// ============================================================================

test('classifyLocalDependency: bundle / client / plain', () => {
  assert.equal(classifyLocalDependency({ dsh: { bundle: { patch: './cordis.patch.yml' } } }), 'bundle')
  assert.equal(classifyLocalDependency({ dsh: { client: { inject: [], platform: 'web' } } }), 'client')
  assert.equal(classifyLocalDependency({}), 'plain')
  assert.equal(classifyLocalDependency(null), 'plain')
})
test('hasXWildcard: the desktop facade resolves the wire single source', () => {
  // The private desktop copy was deleted; identity proves the facade is a
  // pass-through of the wire single source, not a second implementation.
  assert.equal(hasXWildcard, wireHasXWildcard, 'the desktop facade must not carry a private hasXWildcard')
  for (const value of ['x', '1.x', '1.2.x', '^1.x', '~2.x', 'v1.x', '1.2.3', 'latest', 'lexical', '~1.2.0', '.foo', '']) {
    assert.equal(hasXWildcard(value), wireHasXWildcard(value), value)
  }
})
test('localPluginList: classifies bundle/client/plain/materialize/unsyncable', () => {
  const root = tempDir()
  const profileDir = writeLocalProfile(root, {
    'bundle-pkg': '^1.0.0',
    'client-pkg': '1.2.3',
    'plain-pkg': '~2.0.0',
    'local-path-pkg': 'file:../local-pkg',
    'workspace-pkg': 'workspace:*',
  }, ['bundle-pkg'])
  writeDepManifest(profileDir, 'bundle-pkg', { bundle: { patch: './cordis.patch.yml' } })
  writeDepManifest(profileDir, 'client-pkg', { client: { inject: [], platform: 'web' } })
  writeDepManifest(profileDir, 'plain-pkg', {})
  const manifest = localPluginList(root)
  assert.deepEqual(manifest.bundles, ['bundle-pkg'])
  assert.deepEqual(manifest.clientLines, ['client-pkg'])
  assert.ok('bundle-pkg' in manifest.dependencies)
  assert.ok('plain-pkg' in manifest.dependencies)
  assert.equal(manifest.dependencies['local-path-pkg'], 'file:../local-pkg')
  // materialize is NOT unsyncable (syncable via pack+transfer); workspace is;
  // ordinary version-range values are NEVER flagged unsyncable (the value
  // grammar, not the full name@spec grammar, judges `^1.0.0`/`~2.0.0`).
  const unsyncNames = manifest.unsyncable.map(entry => entry.name)
  assert.ok(!unsyncNames.includes('local-path-pkg'))
  assert.ok(!unsyncNames.includes('bundle-pkg'), 'a ^1.0.0 value is syncable, not unsyncable')
  assert.ok(!unsyncNames.includes('client-pkg'))
  assert.ok(!unsyncNames.includes('plain-pkg'), 'a ~2.0.0 value is syncable, not unsyncable')
  assert.ok(unsyncNames.includes('workspace-pkg'))
  const workspaceEntry = manifest.unsyncable.find(entry => entry.name === 'workspace-pkg')
  assert.ok(workspaceEntry !== undefined)
  assert.match(workspaceEntry.reason, /workspace/)
})
test('localPluginList: rows are the dependency table itself — role/protected classification', () => {
  const root = tempDir()
  const profileDir = writeLocalProfile(root, {
    'third-party-pkg': '^1.0.0',
    'materialized-pkg': 'file:/tmp/x',
    '@deepseek-ai/dsh-base': '0.1.5-rc.2',
  }, ['third-party-pkg'])
  writeDepManifest(profileDir, 'third-party-pkg', { bundle: { patch: './p.js' } })
  const rows = new Map(localPluginList(root, {
    familyNames: ['@deepseek-ai/dsh', '@deepseek-ai/dsh-session'], familySource: 'runtime',
  }).rows.map(row => [row.name, row]))
  assert.deepEqual([...rows.keys()].sort(), ['@deepseek-ai/dsh-base', 'materialized-pkg', 'third-party-pkg'].sort(),
    'rows come from the dependency table only (the baseline never creates rows)')
  assert.equal(rows.get('third-party-pkg')?.role, 'layer')
  assert.equal(rows.get('materialized-pkg')?.role, 'materialized')
  assert.equal(rows.get('third-party-pkg')?.protected, false)
  assert.equal(rows.get('@deepseek-ai/dsh-base')?.protected, true, 'a self-declared baseline row stays read-only')
})
test('localPluginList: unsafe dependency name is refused (path traversal defense)', () => {
  const root = tempDir()
  writeLocalProfile(root, { '../../etc/passwd': '^1.0.0' }, [])
  const manifest = localPluginList(root)
  assert.deepEqual(manifest.clientLines, [])
  const entry = manifest.unsyncable.find(item => item.name === '../../etc/passwd')
  assert.ok(entry !== undefined)
  assert.match(entry.reason, /safe registry name/)
})
test('localPluginList: throws on a missing profile manifest', () => {
  assert.throws(() => localPluginList(tempDir()), /cannot read local profile manifest/)
})
test('localPluginList: the chamber projection is REGISTRY-DRIVEN — one row per control-plane host package (never a hardcoded pair)', () => {
  // The projection maps the control-plane registry 1:1 — a new registry row
  // appears here (and in the page) with no code change. A hardcoded pair would
  // make every other seeded package invisible to the plugin-management page.
  const home = join(tempDir(), 'home')
  writeLocalProfile(home, {}, [])
  const manifest = localPluginList(home)
  assert.ok(manifest.chamber.ok)
  if (manifest.chamber.ok) {
    assert.deepEqual(
      manifest.chamber.packages.map(pkg => ({ insertId: pkg.insertId, name: pkg.name, probe: pkg.probe })),
      CHAMBER_HOST_PACKAGES.map(descriptor => ({
        insertId: descriptor.insert.id,
        name: descriptor.insert.name,
        probe: descriptor.probe.method,
      })),
      'the projection must mirror the registry exactly (order included)',
    )
    assert.equal(manifest.chamber.packages.length, CHAMBER_HOST_PACKAGES.length)
  }
})
test('localPluginList: chamber host-graph state — installed + patched', () => {
  // Nest the dsh home under a base dir so the `--patch` overlay (which lives
  // BESIDE the home: dirname(home)/dsh-chamber-graph.patch.yml) stays inside
  // the temp sandbox.
  const base = tempDir()
  const home = join(base, 'home')
  writeLocalProfile(home, {}, [])
  const moduleADir = join(home, 'profiles', 'node_modules', CLIENT_GRAPH_PACKAGE_NAME)
  mkdirSync(join(moduleADir, 'dist'), { recursive: true })
  writeFileSync(join(moduleADir, 'package.json'), '{"name":"@dsh-chamber/dsh-chamber-seed-client-graph"}')
  writeFileSync(join(moduleADir, 'dist', 'index.js'), 'export const graph = 1\n')
  writeFileSync(join(base, 'dsh-chamber-graph.patch.yml'), "- insert:\n    - id: client-graph\n      name: '@dsh-chamber/dsh-chamber-seed-client-graph'\n")
  const manifest = localPluginList(home)
  assert.deepEqual(chamberFacts(manifest.chamber), expectedChamberFacts({
    [CLIENT_GRAPH_PACKAGE_NAME]: chamberFact({ installed: true, patched: true }),
  }))
})
test('localPluginList: chamber host-graph state — absent = not injected (honest, never "done")', () => {
  const home = join(tempDir(), 'home')
  writeLocalProfile(home, {}, [])
  const manifest = localPluginList(home)
  assert.deepEqual(chamberFacts(manifest.chamber), expectedChamberFacts())
})
test('localPluginList: chamber host-graph state — package.json alone is a half-injected module A (installed:false)', () => {
  // The LOCAL `installed` uses the same TWO-file definition as the remote
  // probe and the seed writer (SEED_FILES / HOST_GRAPH_SEED_FILES): a
  // package.json without dist/index.js must report 未注入, never "done".
  const base = tempDir()
  const home = join(base, 'home')
  writeLocalProfile(home, {}, [])
  const moduleADir = join(home, 'profiles', 'node_modules', CLIENT_GRAPH_PACKAGE_NAME)
  mkdirSync(moduleADir, { recursive: true })
  writeFileSync(join(moduleADir, 'package.json'), '{"name":"@dsh-chamber/dsh-chamber-seed-client-graph"}')
  writeFileSync(join(base, 'dsh-chamber-graph.patch.yml'), "- insert:\n    - id: client-graph\n      name: '@dsh-chamber/dsh-chamber-seed-client-graph'\n")
  const manifest = localPluginList(home)
  assert.deepEqual(chamberFacts(manifest.chamber), expectedChamberFacts({
    [CLIENT_GRAPH_PACKAGE_NAME]: chamberFact({ patched: true }),
  }))
})
test('localPluginList: chamber host-graph version is read from the seeded module A manifest', () => {
  const base = tempDir()
  const home = join(base, 'home')
  writeLocalProfile(home, {}, [])
  const moduleADir = join(home, 'profiles', 'node_modules', CLIENT_GRAPH_PACKAGE_NAME)
  mkdirSync(join(moduleADir, 'dist'), { recursive: true })
  writeFileSync(join(moduleADir, 'package.json'), '{"name":"@dsh-chamber/dsh-chamber-seed-client-graph","version":"0.1.2"}')
  writeFileSync(join(moduleADir, 'dist', 'index.js'), 'export const graph = 1\n')
  writeFileSync(join(base, 'dsh-chamber-graph.patch.yml'), '- insert:\n    - id: client-graph\n')
  const manifest = localPluginList(home)
  assert.ok(manifest.chamber.ok)
  if (manifest.chamber.ok) {
    assert.equal(chamberPackageOf(manifest.chamber, CLIENT_GRAPH_PACKAGE_NAME).version, '0.1.2', 'the seeded package version is projected')
    assert.equal(chamberPackageOf(manifest.chamber, CLIENT_GRAPH_PACKAGE_NAME).live, null, 'local side has no separate liveness probe')
  }
})
test('localPluginList: git-worktree patched is CONTENT-aware — a stale overlay without the git row is not "patched"', () => {
  // The overlay regenerates per spawn with only the rows whose built
  // artifacts exist; a stale overlay can carry only the client-graph row
  // even after the git package files were seeded. The LOCAL gitWorktree
  // state must reflect that (files present + row absent = half-injected,
  // never 已注入).
  const base = tempDir()
  const home = join(base, 'home')
  writeLocalProfile(home, {}, [])
  // Both packages' files present at the module-fallback level (outside pnpm's profile tree).
  for (const name of [CLIENT_GRAPH_PACKAGE_NAME, GIT_WORKTREE_PACKAGE_NAME]) {
    const pkgDir = join(home, 'profiles', 'node_modules', name)
    mkdirSync(join(pkgDir, 'dist'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), `{"name":"${name}"}`)
    writeFileSync(join(pkgDir, 'dist', 'index.js'), 'export const x = 1\n')
  }
  // Stale overlay: only the client-graph row.
  writeFileSync(join(base, 'dsh-chamber-graph.patch.yml'), "- insert:\n    - id: client-graph\n      name: '@dsh-chamber/dsh-chamber-seed-client-graph'\n")
  const stale = localPluginList(home)
  assert.ok(stale.chamber.ok)
  if (stale.chamber.ok) {
    assert.deepEqual(chamberStateOf(stale.chamber, GIT_WORKTREE_PACKAGE_NAME), { installed: true, patched: false, version: null, live: null })
  }
  // Regenerated overlay with BOTH rows → patched.
  writeFileSync(join(base, 'dsh-chamber-graph.patch.yml'), "- insert:\n    - id: client-graph\n      name: '@dsh-chamber/dsh-chamber-seed-client-graph'\n    - id: git-worktree\n      name: '@dsh-chamber/dsh-chamber-seed-git-worktree'\n")
  const fresh = localPluginList(home)
  assert.ok(fresh.chamber.ok)
  if (fresh.chamber.ok) {
    assert.deepEqual(chamberStateOf(fresh.chamber, GIT_WORKTREE_PACKAGE_NAME), { installed: true, patched: true, version: null, live: null })
  }
  // Absent overlay → not patched.
  writeFileSync(join(base, 'dsh-chamber-graph.patch.yml'), '')
  const none = localPluginList(home)
  assert.ok(none.chamber.ok)
  if (none.chamber.ok) {
    assert.equal(chamberPackageOf(none.chamber, GIT_WORKTREE_PACKAGE_NAME).patched, false)
  }
})

/** Seed one chamber host package's two files into the module-fallback level the
 *  control-plane seed writer targets (<dshHome>/profiles/node_modules, outside pnpm's
 *  profile tree). */
function seedChamberPackage(home: string, name: string): void {
  const pkgDir = join(home, 'profiles', 'node_modules', name)
  mkdirSync(join(pkgDir, 'dist'), { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name }))
  writeFileSync(join(pkgDir, 'dist', 'index.js'), 'export const x = 1\n')
}

/** The canonical client-graph insert row (overlay file and profile patch alike). */
const CLIENT_GRAPH_ROW = "- insert:\n    - id: client-graph\n      name: '@dsh-chamber/dsh-chamber-seed-client-graph'\n"

test('localPluginList: chamber patched covers the four mount-source combinations', () => {
  // Mount sources: the profile's own cordis.patch.yml (user layer) and the
  // `--patch` overlay the control plane passes at spawn. The overlay file
  // exists exactly when that spawn passes it — the control plane CLEARS a
  // leftover file when it resolves no overlay (no built artifact, or every row
  // already user-owned in the profile patch), so a stale file can never claim
  // a row the tree does not carry.
  const scenarios = [
    { label: 'profile patch only', profilePatch: true, overlay: false, patched: true },
    { label: 'overlay only (this spawn passes --patch)', profilePatch: false, overlay: true, patched: true },
    { label: 'no overlay passed (the leftover file is cleared by the control plane)', profilePatch: false, overlay: false, patched: false },
    { label: 'both sources carry the row', profilePatch: true, overlay: true, patched: true },
  ] as const
  for (const scenario of scenarios) {
    const base = tempDir()
    const home = join(base, 'home')
    const profileDir = writeLocalProfile(home, {}, [])
    seedChamberPackage(home, CLIENT_GRAPH_PACKAGE_NAME)
    if (scenario.profilePatch) writeFileSync(join(profileDir, 'cordis.patch.yml'), CLIENT_GRAPH_ROW)
    if (scenario.overlay) writeFileSync(join(base, 'dsh-chamber-graph.patch.yml'), CLIENT_GRAPH_ROW)
    assert.equal(
      chamberStateOf(localPluginList(home).chamber, CLIENT_GRAPH_PACKAGE_NAME).patched,
      scenario.patched,
      scenario.label,
    )
  }
})

// ============================================================================
// part 1b — remote read face, renderer boundaries and the seed fail-closed
// matrix (security / boundary / fail-closed assertions).
// ============================================================================

test('remotePluginList: ENOENT is an absent profile; any other ssh failure is loud', async () => {
  const enoent: ExecFn = async () => err('cat: /home/u/.dsh/profiles/web/package.json: No such file or directory')
  const absent = await remotePluginList(enoent, SEED_SPEC)
  assert.equal(absent.ok, true)
  if (absent.ok) {
    assert.equal(absent.manifest.profileExists, false)
    assert.deepEqual(chamberFacts(absent.manifest.chamber), expectedChamberFacts())
  }
  const sshDown: ExecFn = async () => err('the ssh exec could not reach the host (exit 255)')
  assert.deepEqual(await remotePluginList(sshDown, SEED_SPEC), {
    ok: false, error: 'the ssh exec could not reach the host (exit 255)',
  })
})

test('remotePluginList: a chamber probe ssh failure is loud on both probe files, never a silent "not injected"', async () => {
  const probeFails = (face: 'package.json' | 'dist/index.js'): ExecFn => async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const path = payload.argv?.[0] ?? ''
      if (path.endsWith('/profiles/web/package.json')) return ok('{}')
      if (path.endsWith('/cordis.patch.yml')) return ok('# comment' + String.fromCharCode(10) + '[]')
      if (face === 'package.json' && path.includes(CLIENT_GRAPH_PACKAGE_NAME + '/package.json')) {
        return err('the ssh exec could not reach the host (exit 255)')
      }
      if (face === 'dist/index.js' && path.includes(CLIENT_GRAPH_PACKAGE_NAME + '/package.json')) {
        return ok('{"name":"@dsh-chamber/dsh-chamber-seed-client-graph"}')
      }
      if (face === 'dist/index.js' && path.includes(CLIENT_GRAPH_PACKAGE_NAME + '/dist/index.js')) {
        return err('the ssh exec could not reach the host (exit 255)')
      }
      if (path.includes(GIT_WORKTREE_PACKAGE_NAME + '/dist/index.js')) return ok('export const git = 1')
      if (path.includes(GIT_WORKTREE_PACKAGE_NAME + '/package.json')) return ok('{"name":"@dsh-chamber/dsh-chamber-seed-git-worktree"}')
    }
    return err('unexpected cat ' + String(payload?.argv?.[0]))
  }
  for (const face of ['package.json', 'dist/index.js'] as const) {
    const result = await remotePluginList(probeFails(face), SEED_SPEC)
    assert.ok(result.ok)
    if (result.ok) {
      assert.equal(result.manifest.chamber.ok, false, face)
      if (result.manifest.chamber.ok === false) assert.match(result.manifest.chamber.error, /dsh-chamber-seed-client-graph probe failed/)
    }
  }
})

test('remotePluginList: a redacted .ssh-home ENOENT is a probe miss, never a loud probe error', async () => {
  const exec: ExecFn = async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const path = payload.argv?.[0] ?? ''
      if (path.endsWith('/profiles/web/package.json')) {
        return err('run command failed (exit 1): cat: [ssh material redacted]: No such file or directory')
      }
      if (path.endsWith('/cordis.patch.yml') || path.includes('@dsh-chamber/dsh-chamber-seed-')) {
        return err('run command failed (exit 1): [ssh material redacted]: No such file or directory')
      }
    }
    return err('unexpected cat ' + String(payload?.argv?.[0]))
  }
  const result = await remotePluginList(exec, { id: 's1', remoteDshHome: '/root/.ssh-custom' })
  assert.ok(result.ok, 'a redacted ENOENT is a probe miss, not a loud probe failure')
  if (result.ok) {
    assert.equal(result.manifest.profileExists, false)
    assert.deepEqual(chamberFacts(result.manifest.chamber), expectedChamberFacts())
  }
  // The zh_CN-locale variant of the same marker (coreutils locale in the wild).
  const zh = await remotePluginList(async () => err('run command failed (exit 1): [ssh material redacted]: 没有那个文件或目录'), { id: 's1', remoteDshHome: '/root/.ssh-custom' })
  assert.ok(zh.ok, 'a redacted zh_CN ENOENT is a probe miss too')
})

test('remotePluginList: protected means name in P — the read face never lies about removability (design 21 §6.11.5)', async () => {
  const exec: ExecFn = async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const path = payload.argv?.[0] ?? ''
      if (path.endsWith('/profiles/web/package.json')) {
        return ok(JSON.stringify({
          dependencies: { 'third-party-pkg': '^1.0.0', '@deepseek-ai/dsh-experimental-x': '0.1.5-rc.2', '@deepseek-ai/dsh-session': '^0.1.5-rc.2' },
          dsh: { profile: { bundles: ['third-party-pkg'] } },
        }))
      }
      return err('run command failed (exit 1): cat: ' + path + ': No such file or directory')
    }
    return err('unexpected ' + action)
  }
  const result = await remotePluginList(exec, SEED_SPEC)
  assert.ok(result.ok)
  if (!result.ok) return
  const byName = new Map(result.manifest.rows.map(row => [row.name, row]))
  assert.equal(byName.get('third-party-pkg')?.protected, false)
  assert.equal(byName.get('@deepseek-ai/dsh-experimental-x')?.protected, false, 'the read face never lies about removability')
})




test('redactLocalPluginManifest / redactRemotePluginManifest: local paths are masked on every channel, registry values untouched', () => {
  const local = redactLocalPluginManifest({
    dependencies: { 'file-dep': 'file:/Users/x/pkg', 'link-dep': 'link:../pkg', 'registry-dep': '^1.2.3', 'url-dep': 'https://example.com/pkg.tgz' },
    bundles: ['file-dep'],
    rows: [{ name: 'file-dep', spec: 'file:/Users/x/pkg', version: null, role: 'materialized', protected: false }],
    clientLines: ['link-dep'], unsyncable: [],
    chamber: chamberProjection({ [CLIENT_GRAPH_PACKAGE_NAME]: { installed: true, patched: true, version: '1.0.0' } }),
  } as never)
  assert.equal(local.dependencies['file-dep'], MATERIALIZED_VALUE_MASK)
  assert.equal(local.dependencies['link-dep'], MATERIALIZED_VALUE_MASK)
  assert.equal(local.dependencies['registry-dep'], '^1.2.3')
  assert.equal(local.dependencies['url-dep'], 'https://example.com/pkg.tgz')
  assert.equal(local.rows.find(row => row.name === 'file-dep')?.spec, MATERIALIZED_VALUE_MASK, 'rows[].spec is a second channel for the same value')
  assert.equal(classifyDependencyValue(MATERIALIZED_VALUE_MASK).kind, 'materialize', 'the mask keeps the client isPathSpec parity')
  // The ssh face judges with the SAME shared ruler (design 21 decision 18):
  // every machine-local path form is masked, not just file:.
  const remoteDependencies: Record<string, string> = {
    'file-dep': 'file:/root/x.tgz', 'uppercase-file': 'FILE:/root/x', 'link-dep': 'link:/root/x',
    'relative-dep': './pkg', 'parent-dep': '../pkg', 'dot-dep': '..', 'backslash-dep': '..\\pkg',
    'absolute-dep': '/srv/x', 'win-dep': 'C:\\Users\\x', 'tilde-dep': '~/pkg', 'bare-tilde': '~',
    'registry-dep': '^1.2.3', 'range-dep': '~1.2.0', 'dot-name': '.foo',
  }
  const remote = {
    dependencies: remoteDependencies,
    profileExists: true,
    chamber: chamberProjection({ [CLIENT_GRAPH_PACKAGE_NAME]: { installed: true, patched: true } }),
  } as never
  const remoteMasked = redactRemotePluginManifest(remote)
  for (const value of [
    'file:/root/x.tgz', 'FILE:/root/x', 'link:/root/x', './pkg', '../pkg', '..', '..\\pkg',
    '/srv/x', 'C:\\Users\\x', '~/pkg', '~',
  ]) {
    const name = Object.entries(remoteDependencies).find(([, spec]) => spec === value)?.[0]
    assert.ok(name !== undefined, `corpus value ${value} is present`)
    assert.equal(remoteMasked.dependencies[name], MATERIALIZED_VALUE_MASK, `${value} must be masked on the ssh face`)
  }
  assert.equal(remoteMasked.dependencies['registry-dep'], '^1.2.3')
  assert.equal(remoteMasked.dependencies['range-dep'], '~1.2.0', 'a tilde RANGE is a registry value, not a home path')
  assert.equal(remoteMasked.dependencies['dot-name'], '.foo', 'a bare dot-name is not a machine-local path')
  // Masking == the shared ruler, on both faces.
  for (const [name, spec] of Object.entries(remoteDependencies)) {
    assert.equal(
      remoteMasked.dependencies[name] === MATERIALIZED_VALUE_MASK,
      isMaterializedValue(spec),
      `${name} masking agrees with isMaterializedValue(${spec})`,
    )
  }
  assert.equal(classifyDependencyValue(remoteMasked.dependencies['file-dep']).kind, 'materialize')
  const remoteError = redactRemotePluginManifest({
    dependencies: { broken: 'file:/srv/x' }, profileExists: true,
    error: 'failed to parse remote package.json: boom', chamber: { ok: false, error: 'probe failed' },
  } as never)
  assert.equal(remoteError.dependencies.broken, MATERIALIZED_VALUE_MASK)
  assert.equal(remoteError.error, 'failed to parse remote package.json: boom', 'only the dependencies projection is masked')
  assert.equal(remoteError.chamber.ok, false)
})

test('shouldPreferPinnedRuntimeLockfile: only an active runtime equal to the built-in line may use the pin', () => {
  assert.equal(shouldPreferPinnedRuntimeLockfile('0.1.5-rc.2', '0.1.5-rc.2'), true)
  assert.equal(shouldPreferPinnedRuntimeLockfile('0.1.5-rc.3', '0.1.5-rc.2'), false, 'another runtime line uses its own lockfile')
  assert.equal(shouldPreferPinnedRuntimeLockfile(null, '0.1.5-rc.2'), false, 'an unreadable active generation must not guess')
  assert.equal(shouldPreferPinnedRuntimeLockfile('0.1.5-rc.2', null), false, 'an unreadable pinned generation must not guess')
  assert.equal(shouldPreferPinnedRuntimeLockfile(null, null), false)
})

const GRAPH_INSERTS = [{ insertId: CLIENT_GRAPH_INSERT_ID, packageName: CLIENT_GRAPH_PACKAGE_NAME }]

test('seed: a non-list patch or an uninitialized profile fails loud, never a rewrite', () => {
  const mapping = computeCordisPatchUpdate('system-prompt:\n  persona: hi\n', GRAPH_INSERTS)
  assert.ok('error' in mapping)
  if ('error' in mapping) assert.match(mapping.error, /not a top-level YAML array/)
  const missing = computeCordisPatchUpdate(null, GRAPH_INSERTS)
  assert.ok('error' in missing)
  if ('error' in missing) assert.match(missing.error, /not initialized/)
})

test('seed: crossed / duplicate / mismatched chamber loader rows fail loud before a boot-breaking append', () => {
  const gitInserts = [{ insertId: GIT_WORKTREE_INSERT_ID, packageName: GIT_WORKTREE_PACKAGE_NAME }]
  const cases = [
    "- insert:\n    - id: client-graph\n      name: '@dsh-chamber/dsh-chamber-seed-git-worktree'\n    - id: git-worktree\n      name: '@dsh-chamber/dsh-chamber-seed-client-graph'\n",
    "- insert:\n    - id: git-worktree\n      name: '@example/not-chamber'\n",
    "- insert:\n    - id: user-git-row\n      name: '@dsh-chamber/dsh-chamber-seed-git-worktree'\n",
    "- insert:\n    - id: git-worktree\n      name: '@dsh-chamber/dsh-chamber-seed-git-worktree'\n    - id: git-worktree\n      name: '@dsh-chamber/dsh-chamber-seed-git-worktree'\n",
    "- insert:\n    - id: git-worktree\n      name: '@example/not-chamber'\n    - name: '@dsh-chamber/dsh-chamber-seed-git-worktree'\n      id: another-git-service\n",
    "- insert:\n    - id: git-worktree\n      name: '@example/not-chamber'\n      config:\n        name: '@dsh-chamber/dsh-chamber-seed-git-worktree'\n",
    "- insert: [{ id: git-worktree, name: '@example/not-chamber' }, { id: other, name: '@dsh-chamber/dsh-chamber-seed-git-worktree' }]\n",
  ]
  for (const content of cases) {
    const update = computeCordisPatchUpdate(content, gitInserts)
    assert.ok('error' in update, content)
    if ('error' in update) assert.match(update.error, /already bound|already mounted|duplicate chamber loader identity/)
  }
})

function seedExec(overrides: {
  patch?: string | null
  failWrite?: (path: string) => string | null
  failSeedCat?: (path: string) => string | null
} = {}) {
  const calls: string[] = []
  const written: Array<{ path: string; bytes: Buffer }> = []
  const exec: ExecFn = async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const path = payload.argv?.[0]
      calls.push('cat:' + String(path))
      if (path !== undefined && path.startsWith('~/.dsh/profiles/node_modules/@dsh-chamber/')) {
        const failure = overrides.failSeedCat?.(path)
        if (failure !== undefined && failure !== null) return err(failure)
        return err('run command failed (exit 1): cat: ' + path + ': No such file or directory')
      }
      if (path === '~/.dsh/profiles/web/cordis.patch.yml') {
        if (overrides.patch === null) return err('run command failed (exit 1): cat: ' + path + ': No such file or directory')
        return ok(overrides.patch)
      }
      return err('run command failed (exit 1): cat: no such file')
    }
    if (action === 'run' && payload?.op === 'write-file') {
      const path = payload.path ?? '?'
      calls.push('write:' + path)
      const failure = overrides.failWrite?.(path)
      if (failure !== undefined && failure !== null) return err(failure)
      written.push({ path, bytes: Buffer.from(payload.contentBase64 ?? '', 'base64') })
      return okBytes(Buffer.from(payload.contentBase64 ?? '', 'base64'))
    }
    calls.push('other:' + action)
    return ok()
  }
  return { exec, calls, written }
}

/** A module A source dir; pkgJson: null omits package.json (the preflight-negative shape). */
function moduleASource(pkgJson: string | null = '{"name":"x"}', distJs: string | null = 'export const graph = 1'): string {
  const dir = join(tempDir(), 'module-a')
  mkdirSync(join(dir, 'dist'), { recursive: true })
  if (pkgJson !== null) writeFileSync(join(dir, 'package.json'), pkgJson)
  if (distJs !== null) writeFileSync(join(dir, 'dist', 'index.js'), distJs)
  return dir
}

const singleGraphSeed = (sourceDir: string): ChamberHostPackageSeed[] =>
  [{ insertId: CLIENT_GRAPH_INSERT_ID, packageName: CLIENT_GRAPH_PACKAGE_NAME, sourceDir, label: 'host-graph' }]

test('seedRemoteChamberHostPackages: preflight / read / write failures all stop before the patch write', async () => {
  const preflight = seedExec({ patch: '[]\n' })
  const brokenResult = await seedRemoteChamberHostPackages(preflight.exec, SEED_SPEC, singleGraphSeed(moduleASource(null)))
  assert.equal(brokenResult.ok, false)
  if (!brokenResult.ok) assert.match(brokenResult.error, /package\.json missing/)
  assert.deepEqual(preflight.calls, [], 'a broken source is refused before any remote call')
  const readFails = seedExec({
    patch: '[]\n',
    failSeedCat: path => (path.endsWith('/package.json') ? 'the ssh exec could not reach the host (exit 255)' : null),
  })
  const readResult = await seedRemoteChamberHostPackages(readFails.exec, SEED_SPEC, singleGraphSeed(moduleASource()))
  assert.equal(readResult.ok, false)
  if (!readResult.ok) assert.match(readResult.error, /host-graph seed read package\.json failed/)
  assert.equal(readFails.written.length, 0, 'no write is attempted after a non-ENOENT read-back failure')
  const writeFails = seedExec({
    patch: '[]\n',
    failWrite: path => (path.includes('dist/index.js') ? 'write-file target not allowed' : null),
  })
  const writeResult = await seedRemoteChamberHostPackages(writeFails.exec, SEED_SPEC, singleGraphSeed(moduleASource()))
  assert.equal(writeResult.ok, false)
  if (!writeResult.ok) assert.match(writeResult.error, /write-file failed for dist\/index\.js/)
  assert.ok(!writeFails.written.some(entry => entry.path === '~/.dsh/profiles/web/cordis.patch.yml'), 'no patch without the package files')
})

test('M02 T11: a proven previous-generation host arm is refused before any remote call', async () => {
  // Defense-in-depth behind the connection gate: the manual seed IPC could still run
  // against a terminal old host. The git-worktree dist imports a package that only
  // exists in the current generation, so a previous arm must write nothing at all.
  const previous = seedExec({ patch: '[]\n' })
  const refused = await seedRemoteChamberHostPackages(previous.exec, SEED_SPEC, singleGraphSeed(moduleASource()), { hostArm: 'previous' })
  assert.equal(refused.ok, false)
  if (!refused.ok) assert.match(refused.error, /上一代宿主代次/)
  assert.deepEqual(previous.calls, [], 'no cat and no write-file before the refusal')
  assert.equal(previous.written.length, 0)
  // current passes; null/unknown is not proven previous and must not fail closed.
  const current = seedExec({ patch: '[]\n' })
  const allowed = await seedRemoteChamberHostPackages(current.exec, SEED_SPEC, singleGraphSeed(moduleASource()), { hostArm: 'current' })
  assert.equal(allowed.ok, true)
  assert.ok(current.calls.length > 0, 'a current host still seeds normally')
})

test('remotePluginList: parses dependencies/bundles and projects the registry rows (open-in is localOnly)', async () => {
  const exec: ExecFn = async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const path = payload.argv?.[0] ?? ''
      if (path.endsWith('/profiles/web/package.json')) {
        return ok(JSON.stringify({ dependencies: { foo: '^1.0.0' }, dsh: { profile: { bundles: ['foo'] } } }))
      }
      if (path.includes(HOST_OPEN_IN_INSERT.name)) {
        return err('run command failed (exit 1): cat: ' + path + ': No such file or directory')
      }
      if (path.includes(CLIENT_GRAPH_PACKAGE_NAME + '/dist/index.js')) return ok('export const graph = 1')
      if (path.includes(CLIENT_GRAPH_PACKAGE_NAME + '/package.json')) return ok('{"name":"' + CLIENT_GRAPH_PACKAGE_NAME + '"}')
      if (path.includes(GIT_WORKTREE_PACKAGE_NAME + '/dist/index.js')) return ok('export const git = 1')
      if (path.includes(GIT_WORKTREE_PACKAGE_NAME + '/package.json')) return ok('{"name":"' + GIT_WORKTREE_PACKAGE_NAME + '"}')
      if (path.endsWith('/cordis.patch.yml')) {
        return ok('- insert:\n    - id: client-graph\n      name: \'' + CLIENT_GRAPH_PACKAGE_NAME + '\'\n    - id: git-worktree\n      name: \'' + GIT_WORKTREE_PACKAGE_NAME + '\'\n')
      }
    }
    return err('unexpected cat ' + String(payload?.argv?.[0]))
  }
  const result = await remotePluginList(exec, SEED_SPEC)
  assert.ok(result.ok)
  if (!result.ok) return
  assert.deepEqual(result.manifest.dependencies, { foo: '^1.0.0' })
  assert.equal(result.manifest.profileExists, true)
  assert.deepEqual(result.manifest.rows.map(row => row.name + ':' + row.role + ':' + row.protected), ['foo:layer:false'])
  assert.deepEqual(chamberFacts(result.manifest.chamber), expectedChamberFacts({
    [CLIENT_GRAPH_PACKAGE_NAME]: chamberFact({ installed: true, patched: true }),
    [GIT_WORKTREE_PACKAGE_NAME]: chamberFact({ installed: true, patched: true }),
  }))
  assert.equal(chamberPackageOf(result.manifest.chamber, HOST_OPEN_IN_INSERT.name).localOnly, true,
    'open-in is projected for the local shape but never travels')
})

/** A remote read face with the two-file client-graph seed. `patch` selects the
 *  loader rows present; `distMissing` makes package.json present without dist. */
function remoteFace(distMissing: boolean, patch: 'single' | 'none' | 'dual' = 'single'): ExecFn {
  const versioned = '{"name":"' + CLIENT_GRAPH_PACKAGE_NAME + '","version":"0.1.2"}'
  return async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const path = payload.argv?.[0] ?? ''
      if (path.endsWith('/profiles/web/package.json')) return ok('{}')
      if (path.includes(GIT_WORKTREE_PACKAGE_NAME + '/dist/index.js')) return ok('export const git = 1')
      if (path.includes(GIT_WORKTREE_PACKAGE_NAME + '/package.json')) return ok('{"name":"' + GIT_WORKTREE_PACKAGE_NAME + '"}')
      if (path.includes(CLIENT_GRAPH_PACKAGE_NAME + '/package.json')) return ok(versioned)
      if (path.includes(CLIENT_GRAPH_PACKAGE_NAME + '/dist/index.js')) {
        return distMissing
          ? err('run command failed (exit 1): cat: ' + path + ': No such file or directory')
          : ok('export const graph = 1')
      }
      if (path.endsWith('/cordis.patch.yml')) {
        if (patch === 'none') return ok('# comment\n[]\n')
        const row = '- insert:\n    - id: client-graph\n      name: \'' + CLIENT_GRAPH_PACKAGE_NAME + '\'\n'
        return ok(patch === 'dual'
          ? row + '    - id: git-worktree\n      name: \'' + GIT_WORKTREE_PACKAGE_NAME + '\'\n'
          : row)
      }
    }
    return err('unexpected cat ' + String(payload?.argv?.[0]))
  }
}

test('remotePluginList: the two-file definition and the live three-state projection (version read, never guessed)', async () => {
  for (const [live, expected] of [[true, true], [false, false], [null, null]] as const) {
    const result = await remotePluginList(remoteFace(false), SEED_SPEC, { liveProbe: async () => live })
    assert.ok(result.ok)
    if (!result.ok) continue
    const graph = chamberPackageOf(result.manifest.chamber, CLIENT_GRAPH_PACKAGE_NAME)
    assert.equal(graph.live, expected, 'live ' + String(live) + ' is projected honestly, never guessed')
    assert.equal(graph.version, '0.1.2', 'the seeded module A version is read from package.json')
  }
  const half = await remotePluginList(remoteFace(true), SEED_SPEC, { liveProbe: async () => true })
  assert.ok(half.ok)
  if (half.ok) {
    const graph = chamberPackageOf(half.manifest.chamber, CLIENT_GRAPH_PACKAGE_NAME)
    assert.equal(graph.installed, false, 'package.json without dist/index.js is NOT installed (two-file definition)')
    assert.equal(graph.patched, true, 'the loader row is still reported as patched')
  }
})

test('remotePluginList: the loader insert and each row live state are judged independently', async () => {
  const noInsert = await remotePluginList(remoteFace(false, 'none'), SEED_SPEC, {
    liveProbe: async () => { throw new Error('must not run: an unpatched row cannot be live') },
  })
  assert.ok(noInsert.ok)
  if (noInsert.ok) {
    const graph = chamberPackageOf(noInsert.manifest.chamber, CLIENT_GRAPH_PACKAGE_NAME)
    assert.equal(graph.installed, true)
    assert.equal(graph.patched, false, 'files without the loader insert are a half-injected state')
  }
  const split = await remotePluginList(remoteFace(false, 'dual'), SEED_SPEC, {
    liveProbe: async descriptor => descriptor.insert.name !== GIT_WORKTREE_PACKAGE_NAME,
  })
  assert.ok(split.ok)
  if (split.ok) {
    assert.equal(chamberPackageOf(split.manifest.chamber, CLIENT_GRAPH_PACKAGE_NAME).live, true)
    assert.equal(chamberPackageOf(split.manifest.chamber, GIT_WORKTREE_PACKAGE_NAME).live, false,
      'the git row live-probes separately from the graph row')
  }
})


test('seed replaces only the empty list, including when comments follow it', () => {
  for (const text of ['# header\n[]\n# footer\n', '# header\n[] # footer\n']) {
    const update = computeCordisPatchUpdate(text, GRAPH_INSERTS)
    assert.ok(!('error' in update) && update.write)
    assert.match(update.content, /# header/)
    assert.match(update.content, /# footer/)
    assert.doesNotMatch(update.content, /^\s*\[\]/m)
    assert.deepEqual(computeCordisPatchUpdate(update.content, GRAPH_INSERTS), { write: false })
  }
})

// cordis.patch.yml seed merge: template rewrite / dedup / append-without-clobber.
test('seed: the init template is rewritten, an existing row deduped, and a pre-rename row refused loud', () => {
  const inserts = [{ insertId: CLIENT_GRAPH_INSERT_ID, packageName: CLIENT_GRAPH_PACKAGE_NAME }]
  const rewritten = computeCordisPatchUpdate('# Your patch layer\n[]\n', inserts)
  assert.ok(!('error' in rewritten) && rewritten.write, 'the empty template is rewritten')
  if (!('error' in rewritten) && rewritten.write) {
    assert.ok(rewritten.content.includes('Your patch layer'), 'template comments are preserved')
    assert.ok(rewritten.content.includes("name: '" + CLIENT_GRAPH_PACKAGE_NAME + "'"))
    assert.deepEqual(computeCordisPatchUpdate(rewritten.content, inserts), { write: false }, 'a second pass is a no-op')
  }
  // The pre-rename package name is gone with the fold: the same loader id
  // bound to the old name is an id-bound conflict, refused loud (the old
  // profile must be re-seeded explicitly, never guessed at).
  const legacy = "- insert:\n    - id: client-graph\n      name: '@dsh-chamber/dsh-host-client-graph'\n"
  const refused = computeCordisPatchUpdate(legacy, inserts)
  assert.ok('error' in refused, 'the pre-rename row is refused, never silently rewritten')
  if ('error' in refused) assert.match(refused.error, /already bound to a different package/)
  const appended = computeCordisPatchUpdate('- id: system-prompt\n  config:\n    persona: hi\n', inserts)
  assert.ok(!('error' in appended) && appended.write)
  if (!('error' in appended) && appended.write) {
    assert.ok(appended.content.startsWith('- id: system-prompt'), 'the user block is never clobbered')
  }
})

test('seedRemoteChamberHostPackages: file pairs land before one merged patch and byte-identical seeds are skipped', async () => {
  const root = tempDir()
  const sourceDir = join(root, 'graph')
  mkdirSync(join(sourceDir, 'dist'), { recursive: true })
  const distBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe])
  const pkgJson = '{"name":"x"}'
  writeFileSync(join(sourceDir, 'package.json'), pkgJson)
  writeFileSync(join(sourceDir, 'dist', 'index.js'), distBytes)
  const seeds = [{ insertId: CLIENT_GRAPH_INSERT_ID, packageName: CLIENT_GRAPH_PACKAGE_NAME, sourceDir, label: 'host-graph' }]
  const remote = new Map<string, Buffer>()
  const written: Array<{ path: string; bytes: Buffer }> = []
  const exec: ExecFn = async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const path = payload.argv?.[0] ?? ''
      const existing = remote.get(path)
      if (existing !== undefined) return okBytes(existing)
      if (path.endsWith('/cordis.patch.yml')) return ok('[]\n')
      return err('run command failed (exit 1): cat: ' + path + ': No such file or directory')
    }
    if (action === 'run' && payload?.op === 'write-file') {
      const path = payload.path ?? '?'
      written.push({ path, bytes: Buffer.from(payload.contentBase64 ?? '', 'base64') })
      remote.set(path, written.at(-1)!.bytes)
      return ok()
    }
    return ok()
  }
  await seedRemoteChamberHostPackages(exec, SEED_SPEC, seeds)
  assert.equal(written.length, 3, 'package.json + dist/index.js + one merged patch')
  assert.equal(written.at(-1)!.path, '~/.dsh/profiles/web/cordis.patch.yml', 'the patch is committed after every package file')
  assert.ok(written.some(entry => entry.path.endsWith('/dist/index.js') && entry.bytes.equals(distBytes)), 'the raw bytes are preserved (byte-domain write)')
  const absent = await seedRemoteChamberHostPackages(exec, SEED_SPEC, [{ ...seeds[0]!, sourceDir: join(root, 'does-not-exist') }])
  assert.deepEqual(absent, { ok: true, wrote: false, patched: false, packages: [] }, 'an absent module A ships no files, no loader row and no patch')
  written.length = 0
  const second = await seedRemoteChamberHostPackages(exec, SEED_SPEC, seeds)
  if (!second.ok) return
  assert.equal(second.wrote, false, 'byte-identical seed files and a settled patch are skipped')
  assert.deepEqual(written, [])
})

test('seedRemoteChamberHostPackages batches an unchanged seed read into ONE cat (patch probe + batch)', async () => {
  const root = tempDir()
  const sourceDir = join(root, 'graph')
  mkdirSync(join(sourceDir, 'dist'), { recursive: true })
  const pkgBytes = Buffer.from('{"name":"x"}')
  const distBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe])
  writeFileSync(join(sourceDir, 'package.json'), pkgBytes)
  writeFileSync(join(sourceDir, 'dist', 'index.js'), distBytes)
  const seeds = [{ insertId: CLIENT_GRAPH_INSERT_ID, packageName: CLIENT_GRAPH_PACKAGE_NAME, sourceDir, label: 'host-graph' }]
  const base = '~/.dsh/profiles/node_modules/' + CLIENT_GRAPH_PACKAGE_NAME
  const remote = new Map<string, Buffer>([
    [base + '/package.json', pkgBytes],
    [base + '/dist/index.js', distBytes],
  ])
  let batchCalls = 0
  let singleCalls = 0
  const exec: ExecFn = async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const argv = payload.argv ?? []
      if (argv.length > 1) {
        batchCalls += 1
        const parts = argv.map(path => remote.get(path))
        if (parts.some(part => part === undefined)) return err('run command failed (exit 1): cat: no such file')
        return okBytes(Buffer.concat(parts as Buffer[]))
      }
      singleCalls += 1
      const path = argv[0] ?? ''
      if (path.endsWith('/cordis.patch.yml')) return ok('[]')
      const existing = remote.get(path)
      return existing !== undefined ? okBytes(existing) : err('run command failed (exit 1): cat: no such file')
    }
    return ok()
  }
  const result = await seedRemoteChamberHostPackages(exec, SEED_SPEC, seeds)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.wrote, false, 'byte-identical package files are skipped')
  assert.equal(batchCalls, 1, 'one batched cat for the whole seed set')
  assert.equal(singleCalls, 1, 'only the cordis.patch.yml probe stays single')
})

test('seedRemoteChamberHostPackages falls back to per-file probes when the batched length does not split', async () => {
  const root = tempDir()
  const sourceDir = join(root, 'graph')
  mkdirSync(join(sourceDir, 'dist'), { recursive: true })
  writeFileSync(join(sourceDir, 'package.json'), '{"name":"x"}')
  writeFileSync(join(sourceDir, 'dist', 'index.js'), 'export const graph = 1')
  const seeds = [{ insertId: CLIENT_GRAPH_INSERT_ID, packageName: CLIENT_GRAPH_PACKAGE_NAME, sourceDir, label: 'host-graph' }]
  const base = '~/.dsh/profiles/node_modules/' + CLIENT_GRAPH_PACKAGE_NAME
  const remote = new Map<string, Buffer>([
    [base + '/package.json', Buffer.from('{"name":"x"}')],
    // dist is present but truncated: the batch length cannot split, so the
    // per-file probes must decide the write.
    [base + '/dist/index.js', Buffer.from('export const gra')],
  ])
  const written: string[] = []
  const exec: ExecFn = async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const argv = payload.argv ?? []
      if (argv.length > 1) {
        const parts = argv.map(path => remote.get(path))
        if (parts.some(part => part === undefined)) return err('run command failed (exit 1): cat: no such file')
        return okBytes(Buffer.concat(parts as Buffer[]))
      }
      const path = argv[0] ?? ''
      if (path.endsWith('/cordis.patch.yml')) return ok('[]')
      const existing = remote.get(path)
      return existing !== undefined ? okBytes(existing) : err('run command failed (exit 1): cat: no such file')
    }
    if (action === 'run' && payload?.op === 'write-file') {
      written.push(payload.path ?? '?')
      return ok()
    }
    return ok()
  }
  const result = await seedRemoteChamberHostPackages(exec, SEED_SPEC, seeds)
  assert.equal(result.ok, true)
  assert.ok(written.some(path => path.endsWith('/dist/index.js')), 'the changed dist is rewritten after the fallback')
})

test('seed batch falls back per-file when one same-length segment differs', async () => {
  const root = tempDir()
  const sourceDir = join(root, 'graph')
  mkdirSync(join(sourceDir, 'dist'), { recursive: true })
  const pkg = '{"name":"x"}'
  const dist = 'export const graph = 1'
  writeFileSync(join(sourceDir, 'package.json'), pkg)
  writeFileSync(join(sourceDir, 'dist', 'index.js'), dist)
  const seeds = [{ insertId: CLIENT_GRAPH_INSERT_ID, packageName: CLIENT_GRAPH_PACKAGE_NAME, sourceDir, label: 'host-graph' }]
  const base = '~/.dsh/profiles/node_modules/' + CLIENT_GRAPH_PACKAGE_NAME
  const remote = new Map<string, Buffer>([
    [base + '/package.json', Buffer.from(pkg)],
    // Same length as the local dist, different bytes: the total split still
    // matches, so only the all-or-nothing comparison can reject the batch.
    [base + '/dist/index.js', Buffer.from('export const graph = 2')],
  ])
  const written: string[] = []
  const exec: ExecFn = async (_id, action, payload) => {
    if (action === 'run' && payload?.op === 'exec' && payload.command === 'cat') {
      const argv = payload.argv ?? []
      if (argv.length > 1) {
        const parts = argv.map(path => remote.get(path))
        if (parts.some(part => part === undefined)) return err('run command failed (exit 1): cat: no such file')
        return okBytes(Buffer.concat(parts as Buffer[]))
      }
      const path = argv[0] ?? ''
      if (path.endsWith('/cordis.patch.yml')) return ok('[]')
      const existing = remote.get(path)
      return existing !== undefined ? okBytes(existing) : err('run command failed (exit 1): cat: no such file')
    }
    if (action === 'run' && payload?.op === 'write-file') {
      written.push(payload.path ?? '?')
      return ok()
    }
    return ok()
  }
  const result = await seedRemoteChamberHostPackages(exec, SEED_SPEC, seeds)
  assert.equal(result.ok, true)
  assert.ok(written.some(path => path.endsWith('/dist/index.js')), 'the changed same-length dist is rewritten after the fallback')
  assert.equal(written.some(path => path.endsWith('/package.json')), false, 'the unchanged package.json is still skipped')
})

test('SSH inventory drops stale live evidence and rejects a retired source with the same id and fingerprint', async () => {
  const id = 'box'
  const sources = new NotificationSourceIncarnations()
  const roster = [{ sourceId: 'dsh-box', fingerprint: 'proof' }]
  sources.replaceRemoteSources(roster)
  const state = {}
  let tunnelEpoch = 1
  let retire = false
  const { sshPackages } = createSshHostPackages({
    sm: {
      getInstance: () => ({ ...SEED_SPEC, id, kind: 'dsh', transport: 'ssh' }),
      getAttemptFacts: () => ({ state, tunnelEpoch }),
      readyUrl: () => 'http://127.0.0.1:32123',
      readySocketPath: () => null,
      exec: remoteFace(false),
    } as unknown as TransportManager,
    sources, seeds: [], logTag: '[fixture]',
    probe: async () => {
      if (retire) {
        sources.replaceRemoteSources([])
        sources.replaceRemoteSources(roster)
      } else tunnelEpoch++
      return 'live'
    },
  })
  const result = await sshPackages.list(id)
  assert.ok(result.ok)
  assert.equal(tunnelEpoch, 2, 'the probe ran on the old tunnel')
  assert.equal(chamberPackageOf(result.manifest.chamber, CLIENT_GRAPH_PACKAGE_NAME).live, null)
  retire = true
  assert.equal((await sshPackages.list(id)).ok, false)
})

test('SSH upgrade removes only the generated legacy cleanup insert and is idempotent', () => {
  const old = "    - id: archive-cleanup\n      name: '@dsh-chamber/dsh-chamber-seed-archive-cleanup'\n"
  const graph = computeCordisPatchUpdate('[]\n', GRAPH_INSERTS)
  assert.ok('content' in graph)
  const suffix = '- id: other\n  config: {}\n'
  for (const text of [graph.content + old, graph.content + '- insert:\n' + old]) {
    const update = computeCordisPatchUpdate(text + suffix, GRAPH_INSERTS)
    assert.deepEqual(update, {write:true, content:graph.content + suffix})
    assert.deepEqual(computeCordisPatchUpdate(graph.content + suffix, GRAPH_INSERTS), {write:false})
  }
  for (const tail of ['      config: {}\n', '\n      config: {}\n', "    - id: mine\n      name: '@dsh-chamber/mine'\n"]) {
    const custom: string = graph.content + old + tail
    assert.deepEqual(computeCordisPatchUpdate(custom, GRAPH_INSERTS), {write:false})
  }
})
