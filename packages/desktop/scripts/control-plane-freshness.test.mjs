/**
 * Packaged control-plane freshness + self-containment (design 21 §6.11; R6
 * phase 2 must-fix).
 *
 * `dist/control-plane/index.js` is what the PACKAGED app loads (`main.ts` →
 * `control-plane-module.ts` dual path) and what `build:sidecar` copies into
 * the Swift assembly, while the desktop suite exercises
 * `packages/control-plane/src` through the workspace path, so a stale bundle
 * is invisible to every test yet silently ships the previous judgement.
 *
 * Each run builds the real packaged entry in a temporary directory. The
 * assembly guard verifies the separate production artifact when it is used.
 *   - the bundle carries the CURRENT protected-set READ-face copy (markers
 *     below; the esbuild bundle preserves the operator-facing strings); the
 *     user plugin write-face verifier is retired (C layering), so the markers
 *     pin the derivation/resolution facts only;
 *   - the bundle is SELF-CONTAINED: every import/export specifier is a `node:`
 *     builtin. A bare workspace specifier (`@dsh-chamber/dsh-chamber-wire`,
 *     whose source ships as .ts under node_modules) or a relative hop resolves
 *     in the repo tree but not in the packaged asar / sidecar assembly — Node
 *     refuses type stripping under node_modules
 *     (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING). The scanner is the build
 *     script's own exported ruler, so the test and the builder cannot drift.
 *
 * The markers below are the operator-facing copy, which the bundle preserves
 * verbatim; rewording the copy means moving the marker with it (the same
 * lockstep discipline the corresponding row mirror uses).
 */

import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildControlPlane, nonBuiltinSpecifiers, residualBundleInputs, runtimeImportSpecifiers } from './build-control-plane.mjs'
import { inspectControlPlane } from './pack-input-guards.mjs'
import { loadEsbuild } from '../../../scripts/lib/esbuild.mjs'
import { stripComments } from '../../../scripts/dev/test-support/source-text.ts'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')
let fixtureDesktop
let distFile

before(async () => {
  fixtureDesktop = mkdtempSync(join(tmpdir(), 'dsh-compiled-control-plane-'))
  const outDir = join(fixtureDesktop, 'dist', 'control-plane')
  distFile = join(outDir, 'index.js')
  await buildControlPlane({ outDir })
})
after(() => { if (fixtureDesktop !== undefined) rmSync(fixtureDesktop, { recursive: true, force: true }) })

/** Verbatim constant of control-plane/src/login-shell-env.ts (the desktop login-shell read). */
const LOGIN_SHELL_MARKER = 'DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS'

const MARKERS = [
  // §6.11.1 second trust criterion: a fact source whose name and version
  // parsers disagree about the same keys is refused, instead of silently
  // degrading every later comparison to the generation arm.
  'the name and version parsers disagree about the same keys',
  // §6.11.1 the resolver's loud failure when no trustworthy family facts exist
  // (never a silent "no protection").
  'no trustworthy runtime family facts',
  // §6.11 core-anchor judge (runtime-family leaf, re-used by the read face):
  // a closure missing the core anchors is not F.
  'runtime family closure is missing the core anchor',
  // deriveProtectedSet fail-closed guard: an all-empty fact set is never
  // answered as "nothing is protected".
  'protected set derived empty (installation/seed/family facts all empty)',
  // design 26 page channel (third-round finding): a bundle predating the whole
  // feature still satisfied the four protected-set markers above, so the packaged
  // app silently served a control plane with no /api/page-channel route while its
  // web half (desktop/dist/web) already carried the client. Pin the route, the
  // gateway-only family and the permanent-mismatch code: every one of them is a
  // verbatim string constant of the bundled sources. Measured discrimination: the
  // route and family markers are absent from the stale sidecar copy that passed
  // before, so either one reddens this test; the code marker is a contract pin.
  '/api/page-channel',
  'sessionFacts',
  'capability_not_found',
  // design 02 §3.1 sibling (rc.2): the desktop login-shell read is a verbatim
  // string constant of the bundled control plane, unique to the new module — a
  // stale dist predating it would boot without the login-shell merge and only
  // fail at runtime (Electron fatal dialog / sidecar exit 70).
  LOGIN_SHELL_MARKER,
]

test('packaged dist/control-plane carries the CURRENT protected-set read-face facts', () => {
  assert.equal(inspectControlPlane({ desktopDir: fixtureDesktop }).status, 'fresh')
  const source = readFileSync(distFile, 'utf8')
  for (const marker of MARKERS) {
    assert.ok(source.includes(marker),
      `the compiled control plane is missing marker ${JSON.stringify(marker)}`)
  }
  // The shared wire read algorithm is INLINED, not resolved at runtime
  // (design 21 §6.2/decision 18): the mask constant must be in the bundle.
  assert.ok(
    source.includes('"file:<hidden>"') || source.includes("'file:<hidden>'"),
    'dist/control-plane must inline the shared wire PLUGIN_MATERIALIZED_VALUE_MASK',
  )
})

test('packaged dist/control-plane is self-contained: only node: builtins are imported', async () => {
  const source = readFileSync(distFile, 'utf8')
  const specifiers = runtimeImportSpecifiers(source)
  // Sanity floor: the bundle imports node builtins (http/fs/path/...). A parser
  // regression that finds zero specifiers must not read as a clean bundle.
  assert.ok(specifiers.length >= 5, `expected the bundle to import node builtins, found ${JSON.stringify(specifiers)}`)
  assert.deepEqual(
    nonBuiltinSpecifiers(specifiers),
    [],
    'a packaged control-plane may only import node: builtins — bare workspace specifiers and relative hops are unresolvable in the asar/sidecar tree',
  )
  // Authoritative check (same ruler as the builder): re-bundle the emitted
  // entry with esbuild and require that it resolves to itself alone. A
  // surviving bare/relative import becomes a second metafile input; this is
  // parser-based, so multi-line imports or string content cannot fool it.
  const esbuild = await loadEsbuild()
  const inputs = await residualBundleInputs(esbuild, distFile, packageDir)
  assert.deepEqual(
    inputs.map(input => realpathSync(resolve(packageDir, input))),
    [realpathSync(distFile)],
    're-bundling the packaged entry must resolve to the entry itself alone (no workspace/relative import survives)',
  )
})

test('packaged dist/control-plane exports the wire runtime symbols the Electron main process consumes', async () => {
  const mod = await import(pathToFileURL(distFile).href)
  const required = [
    'buildHostIdentityProbePayload',
    'buildLegacyHostProbePayload',
    'HOST_IDENTITY_ARMS',
    'HOST_IDENTITY_COMPATIBLE_ARMS',
    'HOST_IDENTITY_FIXED_ARMS',
    'HOST_IDENTITY_METHOD',
    'HOST_IDENTITY_METHODS',
    'HOST_IDENTITY_PROBE_ROLE',
    'HOST_LEGACY_PROBE_MAX_RESPONSE_BYTES',
    'HOST_PROBE_MAX_RESPONSE_BYTES',
    'hostIdentityArm',
    'hostIdentityArmForMethod',
    'hostIdentityArmMethod',
    'hostIdentityArmValue',
    'isCompatibleHostIdentityArm',
    'isFixedSizeHostIdentityMethod',
    'isHostIdentityMethod',
    'isLegacyHostProbeValue',
    'LEGACY_HOST_IDENTITY_METHOD',
    'LEGACY_HOST_PROBE_METHOD',
    'isLocalShutdownComplete',
    'isLocalTaskFacts',
    'isLocalTaskLockAction',
    'isLocalTaskRequest',
    'LOCAL_HOST_SHUTDOWN_TIMEOUT_MS',
    'LOCAL_TASK_DRAIN_TIMEOUT_MS',
    'LOCAL_TASK_LOCK_LEASE_MS',
    'LOCAL_TASK_PROTECTION',
  ]
  for (const name of required) assert.ok(name in mod, `dist/control-plane is missing ${name}`)
  assert.equal(mod.HOST_IDENTITY_PROBE_ROLE, 'hostIdentity')
  assert.equal(mod.LOCAL_TASK_PROTECTION, 'dsh-chamber:local-task-protection')
  assert.equal(mod.isCompatibleHostIdentityArm('current'), true)
  assert.equal(mod.isCompatibleHostIdentityArm('previous'), false)
  assert.equal(mod.isLocalTaskLockAction('lock'), true)
  assert.equal(mod.isLocalTaskFacts({ activeTasks: false, scheduledTasks: false }), true)
})

test('the Electron main runtime closure never resolves the TS-only wire package', () => {
  const seen = new Set()
  const wireHits = []
  const bareSpecifiers = new Set()
  function resolveRelative(from, specifier) {
    const base = resolve(dirname(from), specifier)
    for (const candidate of [base, `${base}.ts`, `${base}.cts`, `${base}.mts`, `${base}.mjs`, join(base, 'index.ts')]) {
      try {
        readFileSync(candidate)
        if (!candidate.endsWith('/')) return candidate
      } catch { /* try next */ }
    }
    return null
  }
  function runtimeSpecifiers(file) {
    const code = stripComments(readFileSync(file, 'utf8'))
    const specs = []
    let match
    const staticRe = /(?:^|\n)[ \t]*(import|export)\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
    while ((match = staticRe.exec(code)) !== null) {
      if (/^type\s/.test(match[2].trim())) continue
      if (match[1] === 'import' && /\brequire\s*\(/.test(match[2])) continue
      specs.push(match[3])
    }
    const sideEffectRe = /(?:^|\n)[ \t]*import\s+['"]([^'"]+)['"]/g
    while ((match = sideEffectRe.exec(code)) !== null) specs.push(match[1])
    const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
    while ((match = dynamicRe.exec(code)) !== null) specs.push(match[1])
    return specs
  }
  function visit(file) {
    if (seen.has(file)) return
    seen.add(file)
    for (const specifier of runtimeSpecifiers(file)) {
      if (specifier.startsWith('@dsh-chamber/dsh-chamber-wire')) {
        wireHits.push(`${file} -> ${specifier}`)
        continue
      }
      if (specifier.startsWith('node:') || specifier === 'electron') continue
      if (!specifier.startsWith('.')) {
        bareSpecifiers.add(specifier)
        continue
      }
      const target = resolveRelative(file, specifier)
      if (target !== null && target.startsWith(packageDir) && !target.includes(`${packageDir}/test/`)) visit(target)
    }
  }
  visit(join(packageDir, 'electron', 'main.ts'))
  assert.ok(seen.size > 50, `main closure scan visited only ${seen.size} files`)
  assert.deepEqual(wireHits, [], 'main.ts must not runtime-import the TS-only wire package in dev or packaged mode')
  // Every bare runtime package the main closure reaches must be either packaged
  // as a production dependency (electron-updater, materialized dsh-runtime) or
  // the compiled control-plane entry's dev-branch workspace specifier.
  assert.deepEqual(
    [...bareSpecifiers].sort(),
    ['@dsh-chamber/control-plane', '@dsh-chamber/dsh-runtime', 'electron-updater'],
    'main closure gained a bare package dependency: declare it for packaging and verify it in verify-windows-pack',
  )
  assert.equal(seen.has(join(packageDir, 'local-recovery-diagnostics.ts')), false,
    'main must use wire-free top-level leaves; local-recovery-diagnostics is the sidecar compatibility re-export')
  // electron-builder's files globs must ship every desktop file the main closure
  // reaches (top-level *.ts, electron/**/*.ts, built dist/**/*).
  for (const file of seen) {
    const rel = relative(packageDir, file).split(sep).join('/')
    assert.match(rel, /^(?:electron\/.+\.(?:ts|cts)|[^/]+\.(?:ts|cts|mjs)|dist\/.+\.js)$/u,
      `main-reachable file is outside electron-builder files globs: ${rel}`)
  }
  const wiringSource = readFileSync(join(packageDir, 'electron', 'shared-texture', 'wiring.ts'), 'utf8')
  assert.match(wiringSource, /import \{ installedDiagnosticHostArgs \} from '\.\.\/\.\.\/installed-diagnostic-host-args\.ts'/)
  const leafSource = readFileSync(join(packageDir, 'installed-diagnostic-host-args.ts'), 'utf8')
  assert.doesNotMatch(stripComments(leafSource), /@dsh-chamber\/dsh-chamber-wire/)
})

test('the main-safe local recovery observer closure is wire-free and packaging-safe', () => {
  const observerFile = join(packageDir, 'local-recovery-observer.ts')
  const seen = new Set()
  const forbidden = []
  const bareSpecifiers = new Set()
  function resolveRelativeFile(from, specifier) {
    const base = resolve(dirname(from), specifier)
    for (const candidate of [base, `${base}.ts`, `${base}.cts`, `${base}.mts`, `${base}.mjs`, join(base, 'index.ts')]) {
      try {
        readFileSync(candidate)
        if (!candidate.endsWith('/')) return candidate
      } catch { /* try next */ }
    }
    return null
  }
  function runtimeSpecifiersOf(file) {
    const code = stripComments(readFileSync(file, 'utf8'))
    const specs = []
    let match
    const staticRe = /(?:^|\n)[ \t]*(import|export)\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
    while ((match = staticRe.exec(code)) !== null) {
      if (/^type\s/.test(match[2].trim())) continue
      if (match[1] === 'import' && /\brequire\s*\(/.test(match[2])) continue
      specs.push(match[3])
    }
    const sideEffectRe = /(?:^|\n)[ \t]*import\s+['"]([^'"]+)['"]/g
    while ((match = sideEffectRe.exec(code)) !== null) specs.push(match[1])
    const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
    while ((match = dynamicRe.exec(code)) !== null) specs.push(match[1])
    return specs
  }
  function visit(file) {
    if (seen.has(file)) return
    seen.add(file)
    for (const specifier of runtimeSpecifiersOf(file)) {
      if (specifier.startsWith('node:')) continue
      if (!specifier.startsWith('.')) {
        bareSpecifiers.add(specifier)
        continue
      }
      const target = resolveRelativeFile(file, specifier)
      if (target === null) {
        forbidden.push(`${file} -> ${specifier} (unresolved)`)
        continue
      }
      if (target.endsWith('/control-plane-module.ts') || target.endsWith('/local-recovery-diagnostics.ts')) {
        forbidden.push(`${file} -> ${specifier}`)
        continue
      }
      if (!target.startsWith(packageDir) || target.includes(`${packageDir}/test/`)) {
        forbidden.push(`${file} -> ${specifier} (outside desktop runtime)`)
        continue
      }
      visit(target)
    }
  }
  visit(observerFile)
  assert.ok(seen.has(join(packageDir, 'recovery-evidence.ts')), 'observer must share the recovery-evidence leaf')
  assert.deepEqual([...bareSpecifiers].sort(), [],
    'local-recovery-observer closure must not gain a bare dependency (wire, control-plane, electron, ...)')
  assert.deepEqual(forbidden, [],
    'local-recovery-observer closure must stay wire-free and must not reach control-plane-module or the legacy sidecar entry')
  for (const file of seen) {
    const rel = relative(packageDir, file).split(sep).join('/')
    assert.match(rel, /^(?:electron\/.+\.(?:ts|cts)|[^/]+\.(?:ts|cts|mjs))$/u,
      `main-safe observer file is outside electron-builder files globs: ${rel}`)
    const source = stripComments(readFileSync(file, 'utf8'))
    assert.doesNotMatch(source, /@dsh-chamber\/dsh-chamber-wire/u,
      `${rel} must not even type-import the TS-only wire package`)
    assert.doesNotMatch(source, /control-plane-module/u, `${rel} must stay independent of control-plane-module`)
  }
  const legacySource = stripComments(readFileSync(join(packageDir, 'local-recovery-diagnostics.ts'), 'utf8'))
  assert.match(legacySource, /export \* from '\.\/local-recovery-observer\.ts'/,
    'legacy sidecar entry must only re-export the main-safe observer')
  assert.doesNotMatch(legacySource, /@dsh-chamber\/dsh-chamber-wire|control-plane-module/u,
    'legacy sidecar entry must not carry a second implementation or wire/control-plane dependency')
})

test('a failure after esbuild writes a candidate preserves the published control plane and manifest', async t => {
  const desktopDir = mkdtempSync(join(tmpdir(), 'dsh-control-plane-rollback-'))
  t.after(() => rmSync(desktopDir, { recursive: true, force: true }))
  const outDir = join(desktopDir, 'dist', 'control-plane')
  mkdirSync(outDir, { recursive: true })
  const originals = { 'index.js': 'previous JS', '.build-manifest.json': 'previous manifest' }
  for (const [file, text] of Object.entries(originals)) writeFileSync(join(outDir, file), text)
  const esbuild = await loadEsbuild()
  await assert.rejects(buildControlPlane({
    outDir,
    loadBundler: async () => ({
      build(options) {
        if (options.write === false) throw new Error('injected verification failure')
        return esbuild.build(options)
      },
    }),
  }), /injected verification failure/)
  for (const [file, text] of Object.entries(originals)) assert.equal(readFileSync(join(outDir, file), 'utf8'), text)
  assert.deepEqual(readdirSync(dirname(outDir)), ['control-plane'])
})
