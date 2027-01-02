/**
 * Unit tests for the single gate entry and the gate helpers it runs.
 *
 * The runner's failure modes are quiet ones: an unknown mode that exits 0, a
 * mode whose steps vanished during a rename, or a `--list` call that executes
 * something anyway. Each is pinned here. The same file also pins the pure
 * layers of the helpers the darwin/CI legs invoke — the Swift test runner
 * (G1/G2/G23), the compiled-sidecar smoke (G4) and the shim payload-shape gate
 * (G22) — because those helpers must fail loudly on their own without a runner.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MODES, TEST_ARTIFACT_GROUPS, checkSchedule, directManifestInvocation, directNodeInvocation, directTscInvocation, lockfileGateFailure, packageManifestDirs,
  pnpmInvocation, requestedJobs, requestedMode, resolvePackageTestPlan, rootScripts, roundRobinSchedule,
  runMode, stepInvocation, totalJobs,
} from './run-checks.mjs'
import { CI_PACKAGE_SHARD_COUNT, DEFAULT_TEST_JOBS, MANIFEST_DUMP_PREFIX } from '../../lib/test-manifest.mjs'
import { ARTIFACTS, ensureArtifacts, formatMissingArtifacts, missingArtifacts } from '../../dev/bootstrap/ensure-artifacts.mjs'
import { deriveModes, loadGateRegistry } from '../registry/gate-registry.mjs'
import { judgeSwiftTestReport, parseSwiftTestReport, swiftTestArgs, swiftTestEnvironment } from './run-swift-tests.mjs'
import { smokeDecision } from '../checks/compiled-sidecar-smoke.mjs'
import {
  DEFAULT_SIDECAR_DIR,
  payloadNodePath,
  resolveNodeBinary,
  resolveSidecarDir,
} from '../../lib/sidecar-assembly.mjs'
import {
  DESKTOP_CARRIER_FUNCTIONS,
  EXPECTED_SURFACE,
  FACTORY_TO_NAMESPACE,
  assertShimReinjectionNoop,
  assertSurfaceCounts,
  comparePayloadShapes,
  compareRuntimePayloads,
  describeRuntimePayload,
  injectShimToken,
  loadSwiftOnlyAdditions,
  parseMemberCall,
  parsePayloadShape,
  payloadShapeMatches,
  runShimFailureBranch,
} from '../checks/verify-shim-payload-shape.mjs'
import {
  BRIDGE_NAMESPACE_KEYS,
  BRIDGE_SCALAR_KEYS,
  DEFAULT_DESKTOP_DIST,
  artifactDecision,
  assertFrozenDesktopCarrier,
  assertFrozenPreloadSurface,
  bootCompiledControlPlane,
  inspectPreloadSurface,
  resolveDesktopDist,
  runElectronArtifactSmoke,
} from '../checks/verify-electron-artifacts.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
test('architecture gates stay registered on every surface', () => {
  // The loader validates the invariant (architecture may never be local-only); this
  // pins the triad itself so a rename or a tier change cannot quietly drop a gate
  // out of the architecture family while every other surface stays green.
  const registry = loadGateRegistry()
  for (const id of ['arch.import-cycles', 'arch.file-budgets', 'arch.package-boundaries']) {
    const entry = registry.gates.find(candidate => candidate.id === id)
    assert.ok(entry !== undefined, id + ' must exist in the gate registry')
    assert.equal(entry.tier, 'architecture', id + ' must stay in the architecture tier')
    assert.deepEqual(entry.surfaces, { local: true, ci: true, release: true }, id + ' must run on every surface')
  }
  for (const step of ['verify:import-cycles', 'verify:file-budgets', 'verify:package-boundaries']) {
    assert.ok(MODES.static.includes(step), step + ' must stay in the local static set')
  }
})
test('every mode resolves to at least one step', () => {
  for (const [mode, steps] of Object.entries(MODES)) {
    assert.ok(steps.length > 0, `${mode} must list at least one step`)
  }
})
test('no mode lists the same step twice', () => {
  for (const [mode, steps] of Object.entries(MODES)) {
    assert.equal(new Set(steps).size, steps.length, `${mode} repeats a step`)
  }
})
test('mode names are recognised and unknown names are rejected', () => {
  assert.equal(requestedMode(['tests']), 'tests')
  assert.equal(requestedMode(['--list', 'static']), 'static')
  assert.equal(requestedMode(['nonsense']), undefined)
  assert.equal(requestedMode(['--list']), undefined)
})
test('--jobs consumes its value: the mode is still recognised and the override is validated', () => {
  assert.equal(requestedMode(['--jobs', '8', 'tests']), 'tests')
  assert.equal(requestedMode(['tests', '--jobs', '8']), 'tests')
  assert.deepEqual(requestedJobs(['tests']), {})
  assert.deepEqual(requestedJobs(['tests', '--jobs', '8']), { jobs: 8 })
  assert.deepEqual(requestedJobs(['--jobs=2']), { jobs: 2 })
  assert.match(requestedJobs(['--jobs', '0']).error, /positive integer/)
  assert.match(requestedJobs(['--jobs', 'nope']).error, /positive integer/)
  assert.match(requestedJobs(['tests', '--jobs']).error, /needs a concurrency value/)
})
test('static/typecheck steps are command entries on the gate pool with a bounded child env', async () => {
  const seen = []
  const run = await runMode('typecheck', {
    log: () => {},
    jobs: 3,
    ensureArtifacts: () => ({ ok: true, missing: [], built: false }),
    runner: (entry) => {
      seen.push(entry)
      return { promise: Promise.resolve({ status: 0, signal: null, stdout: '', stderr: '' }), kill() {} }
    },
  })
  assert.deepEqual(run.failed, [])
  assert.equal(run.ran, MODES.typecheck.length)
  assert.equal(seen.length, MODES.typecheck.length)
  for (const entry of seen) {
    assert.equal(entry.env.DSH_TEST_JOBS, '1', 'a gate that fans out must not multiply the pool')
    assert.equal(entry.rawStatus, true)
    assert.equal(entry.group, '')
    assert.equal(typeof entry.command, 'string')
    assert.ok(Array.isArray(entry.args))
  }
  const clientWebEntry = seen.find(entry => entry.file === 'typecheck:client-web')
  assert.equal(clientWebEntry.command, process.execPath, 'a plain node step runs without a pnpm startup')
  assert.ok(clientWebEntry.env.PATH.includes('node_modules'), 'the direct route keeps node_modules/.bin on PATH')
  const typecheckEntry = seen.find(entry => entry.file === 'typecheck')
  assert.equal(typecheckEntry.command, process.execPath, 'the root gate runs without a pnpm startup')
  assert.deepEqual(typecheckEntry.args, ['scripts/dev/typecheck/typecheck-sdk-copy.mjs', 'root'],
    'the root program goes through its vendor-filtering wrapper (a raw tsc step would reintroduce the vendor diagnostics)')
  assert.equal(typecheckEntry.cwd, REPO_ROOT, 'root-relative projects need the repository root as cwd')
})
test('directNodeInvocation resolves plain node root scripts and refuses flags/others', () => {
  const facts = {
    scripts: {
      'verify:x': 'node scripts/gates/x.mjs',
      'test:scripts': 'node scripts/gates/runners/run-script-tests.mjs --group gates',
      'verify:flag': 'node --experimental-strip-types scripts/y.mjs',
      'verify:chain': 'node scripts/generate.mjs && node scripts/verify.mjs',
      'verify:quoted': 'node scripts/y.mjs --file "with space.json"',
      typecheck: 'tsc -p packages/x/tsconfig.json --noEmit',
      'verify:y': 'pnpm run verify:i18n',
    },
  }
  assert.deepEqual(directNodeInvocation('verify:x', facts),
    { command: process.execPath, args: ['scripts/gates/x.mjs'], cwd: REPO_ROOT })
  assert.deepEqual(directNodeInvocation('test:scripts', facts),
    { command: process.execPath, args: ['scripts/gates/runners/run-script-tests.mjs', '--group', 'gates'], cwd: REPO_ROOT })
  assert.equal(directNodeInvocation('verify:flag', facts), null, 'a node flag is not a script path')
  assert.equal(directNodeInvocation('verify:chain', facts), null, 'both stages of a chain must run through the shell')
  assert.equal(directNodeInvocation('verify:quoted', facts), null, 'quoted arguments must retain their boundaries')
  assert.deepEqual(directNodeInvocation('typecheck:vendor'),
    { command: process.execPath, args: ['packages/renderer/scripts/verify-vendor-types.mjs'], cwd: REPO_ROOT })
  assert.equal(directNodeInvocation('typecheck', facts), null)
  assert.equal(directNodeInvocation('verify:y', facts), null)
  assert.equal(directNodeInvocation('unknown', facts), null)
})
test('directTscInvocation maps tsc steps to the pinned local compiler and refuses others', () => {
  const facts = {
    scripts: {
      typecheck: 'tsc -p packages/x/tsconfig.json --noEmit',
      'verify:chain': 'tsc -p tsconfig.json && node scripts/verify.mjs',
      'verify:x': 'node scripts/gates/x.mjs',
      'verify:y': 'pnpm run verify:i18n',
    },
    binPath: fileURLToPath(import.meta.url),
  }
  assert.deepEqual(directTscInvocation('typecheck', facts), {
    command: process.execPath,
    args: [fileURLToPath(import.meta.url), '-p', 'packages/x/tsconfig.json', '--noEmit'],
    cwd: REPO_ROOT,
  })
  assert.equal(directTscInvocation('verify:x', facts), null)
  assert.equal(directTscInvocation('verify:chain', facts), null)
  assert.equal(directTscInvocation('verify:y', facts), null)
  assert.equal(directTscInvocation('typecheck', { ...facts, binPath: resolve(REPO_ROOT, 'missing', 'tsc') }), null,
    'a missing compiler falls back to the declared pnpm step')
})
test('lockstep: every package test step resolves to the shared manifest, never a silent chain', () => {
  const scripts = rootScripts()
  const packageSteps = MODES.tests.filter(step =>
    typeof scripts[step] === 'string' && /^pnpm --filter \S+ run test$/u.test(scripts[step]))
  assert.ok(packageSteps.length >= 20, 'the tests mode must cover the workspace packages (got ' + packageSteps.length + ')')
  assert.equal(packageSteps.length, packageManifestDirs().size,
    'every package with a test script must have exactly one tests-mode step')
  for (const step of packageSteps) {
    const direct = directManifestInvocation(step)
    assert.notEqual(direct, null, step + ' must resolve to the shared manifest; a new && chain needs an explicit allowlist here')
    assert.ok(existsSync(resolve(direct.cwd, 'scripts', 'test.mjs')), step + ' must point at a real manifest file')
  }
})
test('roundRobinSchedule interleaves steps and stays a permutation', () => {
  const entries = [
    { label: 'a' }, { label: 'a' }, { label: 'a' },
    { label: 'b' }, { label: 'b' },
    { label: 'c' },
  ]
  const schedule = roundRobinSchedule(entries)
  assert.deepEqual(schedule, [0, 3, 5, 1, 4, 2])
  assert.equal(new Set(schedule).size, entries.length)
  assert.deepEqual(roundRobinSchedule([]), [])
})
test('directManifestInvocation resolves exact manifest scripts and refuses anything else', () => {
  const facts = {
    packages: new Map([
      ['@x/manifest', { dir: '/packages/manifest', test: 'node ./scripts/test.mjs' }],
      ['@x/ensure', { dir: '/packages/ensure', test: 'node ../../scripts/dev/bootstrap/ensure-artifacts.mjs && node ./scripts/test.mjs' }],
      ['@x/chain', { dir: '/packages/chain', test: 'node a.test.ts && node b.test.ts' }],
    ]),
    scripts: {
      'test:manifest': 'pnpm --filter @x/manifest run test',
      'test:ensure': 'pnpm --filter @x/ensure run test',
      'test:chain': 'pnpm --filter @x/chain run test',
      'test:missing': 'pnpm --filter @x/missing run test',
    },
  }
  assert.deepEqual(directManifestInvocation('test:manifest', facts),
    { command: process.execPath, args: ['scripts/test.mjs'], cwd: '/packages/manifest' })
  assert.deepEqual(directManifestInvocation('test:ensure', facts),
    { command: process.execPath, args: ['scripts/test.mjs'], cwd: '/packages/ensure' })
  assert.equal(directManifestInvocation('test:chain', facts), null, 'an && chain has no single manifest')
  assert.equal(directManifestInvocation('test:missing', facts), null)
  assert.equal(directManifestInvocation('verify:i18n', facts), null)
  assert.equal(directManifestInvocation('unknown', facts), null)
})
test('the shipped map covers every package and no step is left on a chain', () => {
  assert.ok(packageManifestDirs().size >= 20, 'the package map must cover the chamber packages')
  assert.notEqual(directManifestInvocation('test:runtime'), null, 'runtime is a direct manifest')
  assert.notEqual(directManifestInvocation('test:client-web'), null, 'the last && chain is now a shared manifest')
  assert.notEqual(directManifestInvocation('test:host-open-in'), null, 'the seed fork is a direct manifest')
})
test('tests mode drives one global pool over every resolved package manifest', async () => {
  const logged = []
  // At low concurrency the package pool finishes before native checks. Derive
  // the package steps from the shipped scripts to keep the test platform-neutral.
  const scripts = rootScripts()
  const packageSteps = MODES.tests.filter(step =>
    typeof scripts[step] === 'string' && /^pnpm --filter \S+ run test$/u.test(scripts[step]))
  const run = await runMode('tests', {
    log: line => logged.push(line),
    jobs: 2,
    ensureArtifacts: () => ({ ok: true, missing: [], built: false }),
    launchStep: async step => ({
      status: 0, signal: null, stderr: '',
      stdout: '__DSH_TEST_MANIFEST_DUMP__' + JSON.stringify({
        label: step, packageRoot: '/pkg', guard: 'executed', timeoutMs: null,
        requireNoSkips: false, zeroTestAllowlist: [],
        entries: [{ group: 'g', file: step + '.test.ts', nodeArgs: [] }],
      }),
    }),
    runner: entry => ({
      promise: Promise.resolve(entry.file === 'test:runtime.test.ts'
        ? { status: 1, signal: null, stdout: 'ℹ tests 1\nℹ pass 0\nℹ fail 1\n', stderr: '' }
        : { status: 0, signal: null, stdout: 'ℹ tests 1\nℹ pass 1\n', stderr: '' }),
      kill() {},
    }),
    writeStdout: () => {},
    writeStderr: () => {},
  })
  assert.deepEqual(run.failed, ['test:runtime'], 'the failing file is reported by its owning step')
  assert.equal(run.ran, packageSteps.length, 'the serial freshness step must not run after a failure')
  assert.ok(logged.some(line => line.includes(`${packageSteps.length} package step(s) resolved`)))
})
test('a manifest child inherits --jobs and the repository bin path', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'run-checks-env-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = resolve(REPO_ROOT, 'node_modules', '.bin')
  writeFileSync(join(dir, 'env.test.mjs'), `
    import { test } from 'node:test'
    import { delimiter } from 'node:path'
    import assert from 'node:assert/strict'
    test('child environment', () => {
      assert.equal(process.env.DSH_TEST_JOBS, '3')
      assert.equal(process.env.PATH.split(delimiter)[0], ${JSON.stringify(bin)})
      assert.equal(process.env.NODE_TEST_CONTEXT, undefined)
      assert.equal(process.env.NODE_TEST_WORKER_ID, undefined)
    })
  `)
  const success = { status: 0, signal: null, stdout: '', stderr: '' }
  const output = []
  const result = await runMode('tests', {
    platform: 'linux', jobs: 3, fresh: true, log: () => {},
    ensureArtifacts: () => ({ ok: true, missing: [], built: false }),
    launchStep: async step => step !== 'test:desktop' ? success : {
      ...success,
      stdout: '__DSH_TEST_MANIFEST_DUMP__' + JSON.stringify({
        label: step, packageRoot: dir, guard: 'executed', timeoutMs: null,
        requireNoSkips: false, zeroTestAllowlist: [],
        entries: [{ group: 'env', file: 'env.test.mjs', nodeArgs: [] }],
      }),
    },
    spawn: () => success,
    writeStdout: text => output.push(text),
    writeStderr: text => output.push(text),
  })
  assert.deepEqual(result.failed, [], output.join(''))
  assert.match(output.join(''), /child environment/)
})

test('sharded tests omit the ordered renderer build while unsharded tests and full keep it', async () => {
  const success = { status: 0, signal: null, stdout: '', stderr: '' }
  const scripts = rootScripts()
  const packageSteps = MODES.tests.filter(step =>
    typeof scripts[step] === 'string' && /^pnpm --filter \S+ run test$/u.test(scripts[step]))
  const run = async (mode, extra = {}) => {
    const spawnCalls = []
    const logged = []
    const result = await runMode(mode, {
      platform: 'linux',
      jobs: 2,
      fresh: true,
      log: line => logged.push(line),
      ensureArtifacts: () => ({ ok: true, missing: [], built: false }),
      launchStep: async step => ({
        status: 0, signal: null, stderr: '',
        stdout: '__DSH_TEST_MANIFEST_DUMP__' + JSON.stringify({
          label: step, packageRoot: '/pkg', guard: 'executed', timeoutMs: null,
          requireNoSkips: false, zeroTestAllowlist: [],
          entries: [{ group: 'g', file: step + '.test.ts', nodeArgs: [] }],
        }),
      }),
      runner: entry => {
        if (entry.packageRoot === '/pkg') {
          assert.ok(entry.env === undefined, 'per-file overrides prevent remote-state result reuse')
        }
        return { promise: Promise.resolve({ ...success, stdout: 'ℹ tests 1\nℹ pass 1\n' }), kill() {} }
      },
      spawn: (_command, args) => { spawnCalls.push(args.join(' ')); return success },
      writeStdout: () => {},
      writeStderr: () => {},
      ...extra,
    })
    return { result, spawnCalls, logged }
  }
  const unsharded = await run('tests')
  assert.deepEqual(unsharded.result.failed, [])
  assert.ok(unsharded.spawnCalls.some(args => args.includes('build:renderer')),
    'unsharded tests still run the renderer build')
  const sharded = await run('tests', { shard: { index: 1, total: 4 } })
  assert.deepEqual(sharded.result.failed, [])
  assert.equal(sharded.spawnCalls.some(args => args.includes('build:renderer')), false,
    'sharded tests leave the renderer build to CI test-linux-build')
  assert.ok(unsharded.spawnCalls.some(args => args.includes('verify-artifact-freshness.mjs')),
    'unsharded tests run the built-artifact freshness gate after the renderer build')
  assert.equal(sharded.spawnCalls.some(args => args.includes('verify-artifact-freshness.mjs')), false,
    'sharded tests leave the freshness gate to CI test-linux-build too')
  assert.ok(sharded.logged.some(line => line.includes('sharded run omits') && line.includes('build:renderer')),
    'the sharded plan names the omitted build')
  assert.ok(sharded.logged.some(line => line.includes('sharded run omits') && line.includes('verify-artifact-freshness')),
    'the sharded plan names the omitted freshness gate')
  assert.equal(sharded.result.ran, packageSteps.length, 'the sharded summary counts only the steps it ran')
  const full = await run('full')
  assert.deepEqual(full.result.failed, [])
  assert.ok(full.spawnCalls.some(args => args.includes('build:renderer')), 'full keeps the renderer build')
  const listLines = []
  const listed = await runMode('tests', {
    list: true,
    shard: { index: 1, total: 4 },
    log: line => listLines.push(line),
  })
  assert.equal(listed.ran, 0)
  assert.ok(listLines.some(line => line.includes('sharded run omits') && line.includes('build:renderer')),
    'sharded --list marks the omitted renderer build')
})
test('every shard reports a failed package plan even when its own files passed', async () => {
  const broken = 'test:renderer-shell'
  for (let index = 1; index <= CI_PACKAGE_SHARD_COUNT; index++) {
    const { failed } = await runMode('tests', {
      jobs: 1, shard: { index, total: CI_PACKAGE_SHARD_COUNT },
      log() {}, writeStdout() {}, writeStderr() {},
      ensureArtifacts: () => ({ ok: true }),
      launchStep: async step => step === broken ? { status: 1, stdout: '', stderr: 'invalid manifest' } : {
        status: 0,
        stdout: MANIFEST_DUMP_PREFIX + JSON.stringify({ packageRoot: REPO_ROOT, entries: [{ file: step + '.test.ts' }] }),
      },
      runner: () => ({
        promise: Promise.resolve({ status: 0, stdout: 'ℹ tests 1\nℹ pass 1\n', stderr: '' }), kill() {},
      }),
    })
    assert.deepEqual(failed, [broken], 'shard ' + index)
  }
})
test('lockfile invariant: tests/full fail when the run rewrites pnpm-lock.yaml', () => {
  assert.equal(lockfileGateFailure(null, 'x'), null, 'an unwatched mode never fails')
  assert.equal(lockfileGateFailure('a', 'a'), null, 'an unchanged digest passes')
  assert.equal(lockfileGateFailure('a', 'b'), 'pnpm-lock.yaml', 'a rewritten lockfile is a failure')
})

test('tests mode reports a rewritten lockfile alongside the step failures', async () => {
  const snapshots = ['before', 'after']
  let index = 0
  const scripts = rootScripts()
  const packageSteps = MODES.tests.filter(step =>
    typeof scripts[step] === 'string' && /^pnpm --filter \S+ run test$/u.test(scripts[step]))
  const run = await runMode('tests', {
    log: () => {},
    jobs: 2,
    ensureArtifacts: () => ({ ok: true, missing: [], built: false }),
    lockfileSnapshot: () => snapshots[Math.min(index++, 1)],
    // Serial build/test steps would spawn for real otherwise; stub them as successes
    // so this test observes only the lockfile invariant.
    spawn: () => ({ status: 0, signal: null }),
    launchStep: async step => ({
      status: 0, signal: null, stderr: '',
      stdout: '__DSH_TEST_MANIFEST_DUMP__' + JSON.stringify({
        label: step, packageRoot: '/pkg', guard: 'executed', timeoutMs: null,
        requireNoSkips: false, zeroTestAllowlist: [],
        entries: [{ group: 'g', file: step + '.test.ts', nodeArgs: [] }],
      }),
    }),
    runner: () => ({ promise: Promise.resolve({ status: 0, signal: null, stdout: 'ℹ tests 1\nℹ pass 1\n', stderr: '' }), kill() {} }),
    writeStdout: () => {},
    writeStderr: () => {},
  })
  assert.deepEqual(run.failed, ['pnpm-lock.yaml'])
  assert.equal(run.ran, MODES.tests.length, 'no step failed early, so the whole mode ran before the lockfile verdict')
})

test('totalJobs: --jobs wins, then DSH_TEST_JOBS, then the bounded default', () => {
  assert.equal(totalJobs(9), 9)
  assert.equal(totalJobs(undefined, { DSH_TEST_JOBS: '6' }), 6)
  const fallback = totalJobs(undefined, {})
  assert.equal(fallback, Math.min(DEFAULT_TEST_JOBS, availableParallelism()))
  assert.equal(totalJobs(7, { DSH_TEST_JOBS: 'bogus' }), 7, 'an explicit --jobs wins over the environment')
  assert.throws(() => totalJobs(undefined, { DSH_TEST_JOBS: 'bogus' }), /DSH_TEST_JOBS/,
    'a bogus env value must fail loudly instead of silently changing the pool width')
})
test('whole gates interleave with package files and every entry runs once', () => {
  const files = [{ label: 'A' }, { label: 'A' }, { label: 'B' }, { label: 'B' }]
  assert.deepEqual(checkSchedule(3, files), [0, 3, 5, 4, 1, 6, 2])
  assert.deepEqual(checkSchedule(3, []), [0, 1, 2])
  assert.deepEqual(checkSchedule(1, [files[0], files[1], { ...files[2], startEarly: true }]), [0, 3, 1, 2])
  assert.deepEqual(checkSchedule(3, files, 2), [2, 3, 5, 4, 0, 6, 1])
})
test('native preparation overlaps package checks and a failing XCTest blocks renderer verification', { timeout: 5_000 }, async t => {
  const calls = []
  const success = { status: 0, stdout: '', stderr: '' }
  let finishPreparation
  const prepared = new Promise(resolve => { finishPreparation = resolve })
  const binDir = mkdtempSync(join(tmpdir(), 'chamber-xctest-plan-'))
  t.after(() => rmSync(binDir, { recursive: true, force: true }))
  mkdirSync(join(binDir, 'DSHChamberTests.xctest'))
  let beginPackageChecks
  const packageChecks = new Promise(resolve => { beginPackageChecks = resolve })
  const profile = { phases: [] }
  const run = runMode('tests', {
    platform: 'darwin',
    jobs: 6,
    profile,
    log: () => {},
    ensureArtifacts: () => ({ ok: true }),
    spawn: (command, args, { env }) => {
      calls.push({ command, args, jobs: env.DSH_TEST_JOBS })
      if (args.at(-1) === 'list') return prepared
      if (args.at(-1) === '--show-bin-path') return { ...success, stdout: binDir + '\n' }
      return args[0] === 'xctest' ? { ...success, status: 1 } : success
    },
    launchStep: async () => {
      beginPackageChecks()
      return success
    },
  })
  await packageChecks
  const discovery = calls.find(call => call.command === 'swift' && call.args.at(-1) === 'list')
  assert.deepEqual(discovery?.args.slice(-3), ['--jobs', '3', 'list'])
  assert.equal(discovery.jobs, '3')
  assert.equal(calls.some(call => call.args[0] === 'xctest'), false)
  finishPreparation({ ...success, stdout: 'DSHChamberTests.AppUpdaterTests/testCase\n' })
  assert.deepEqual((await run).failed, ['test:swift'])
  assert.equal(calls.filter(call => call.args[0] === 'xctest').length, 1)
  assert.equal(calls.filter(call => call.args.at(-1) === 'list').length, 1)
  assert.equal(calls.some(call => call.args.includes('build:renderer')), false)
  assert.equal(profile.jobs, 6)
  assert.ok(profile.phases.some(phase => phase.name === 'swift-discovery'))
  assert.ok(profile.phases.some(phase => phase.name === 'file-pool'))
})

test('a failed gate suppresses XCTest dispatch after an in-flight discovery', { timeout: 5_000 }, async () => {
  const success = { status: 0, stdout: '', stderr: '' }
  const firstGate = MODES.full[0]
  const { promise: prepared, resolve: finishDiscovery } = Promise.withResolvers()
  const { promise: gateFailed, resolve: noteFailure } = Promise.withResolvers()
  const swiftCalls = []
  const run = runMode('full', {
    platform: 'darwin',
    jobs: 6,
    log(message) {
      if (message.startsWith('run-checks: ' + firstGate + ' failed')) noteFailure()
    },
    writeStderr() {},
    ensureArtifacts: () => ({ ok: true }),
    launchStep: async () => success,
    runner: entry => ({
      promise: Promise.resolve(entry.file === firstGate ? { ...success, status: 1 } : success),
      kill() {},
    }),
    spawn(command, args) {
      if (command === 'swift') {
        swiftCalls.push(args.at(-1))
        if (args.at(-1) === 'list') return prepared
      }
      return success
    },
  })
  await gateFailed
  finishDiscovery({ ...success, stdout: 'DSHChamberTests.AppUpdaterTests/testCase\n' })
  assert.deepEqual((await run).failed, [firstGate])
  assert.deepEqual(swiftCalls, ['list'])
})

test('the local renderer build is reused only when verified; macOS release packaging and the removed Darwin lock stay outside tests mode', async t => {
  const ci = process.env.CI
  t.after(() => {
    if (ci === undefined) delete process.env.CI
    else process.env.CI = ci
  })
  for (const { fresh, status, isCI, shouldBuild } of [
    { status: 'fresh', shouldBuild: false },
    { status: 'stale', shouldBuild: true },
    { status: 'missing', shouldBuild: true },
    { status: 'fresh', fresh: true, shouldBuild: true },
    { status: 'fresh', isCI: true, shouldBuild: true },
  ]) {
    if (isCI) process.env.CI = 'true'
    else delete process.env.CI
    const calls = []
    const success = { status: 0, stdout: '', stderr: '' }
    const result = await runMode('tests', {
      platform: 'darwin', jobs: 1, fresh, log() {},
      ensureArtifacts: () => ({ ok: true }),
      inspectRenderer: () => ({ status }),
      launchStep: async () => success,
      spawn: (_command, args) => { calls.push(args.join(' ')); return success },
    })
    assert.deepEqual(result.failed, [])
    const rendererIndex = calls.findIndex(args => args.includes('run build:renderer'))
    assert.equal(rendererIndex >= 0, shouldBuild)
    assert.ok(calls.every(args => !/build:sidecar|build:swift-app|test:macos\b|--require-assembly|chamber-lock/u.test(args)))
  }
})
test('resolvePackageTestPlan: a dump expands to entries; a chain step stays one ordered pre-run section', async () => {
  const dump = {
    label: 'test:manifest', packageRoot: '/pkg', leg: null, guard: 'executed', timeoutMs: null,
    requireNoSkips: false, zeroTestAllowlist: [], entries: [{ group: 'g', file: 'a.test.ts', nodeArgs: [] }],
  }
  const launch = async step => step === 'test:manifest' ? {
    status: 0, signal: null, stderr: '',
    stdout: 'noise\n__DSH_TEST_MANIFEST_DUMP__' + JSON.stringify(dump) + '\n',
  } : { status: 0, signal: null, stderr: '', stdout: 'chain transcript' }
  const plan = await resolvePackageTestPlan(['test:manifest', 'test:chain'], { launch, concurrency: 2 })
  assert.equal(plan.resolved, 2)
  assert.deepEqual(plan.skipped, [], 'a clean resolve skips nothing')
  assert.equal(plan.entries.length, 2)
  assert.deepEqual(plan.entries[0], {
    group: 'g', file: 'a.test.ts', nodeArgs: [],
    label: 'test:manifest', packageRoot: '/pkg', guard: 'executed',
    timeoutMs: undefined, zeroTestAllowlist: [], requireNoSkips: false,
  })
  assert.equal(plan.entries[1].rawStatus, true)
  assert.equal(plan.entries[1].preResult.stdout, 'chain transcript')
  assert.equal(plan.entries[1].label, 'test:chain')
})
test('resolvePackageTestPlan: an entry-level guard survives the dump→plan hop', async () => {
  // The desktop manifest marks its root+sshd acceptance 'registered' because
  // it can only run on a privileged Linux leg; the plan builder must preserve the
  // per-entry guard instead of writing the package default over every entry (that
  // re-tightened the file on CI).
  const dump = {
    label: 'test:desktop', packageRoot: '/pkg', leg: null, guard: 'executed', timeoutMs: null,
    requireNoSkips: false, zeroTestAllowlist: [],
    entries: [
      { group: 'forward', file: 'plain.test.ts', nodeArgs: [] },
      { group: 'forward', file: 'gated.test.ts', nodeArgs: [], guard: 'registered' },
    ],
  }
  const launch = async () => ({
    status: 0, signal: null, stderr: '',
    stdout: '__DSH_TEST_MANIFEST_DUMP__' + JSON.stringify(dump) + '\n',
  })
  const plan = await resolvePackageTestPlan(['test:desktop'], { launch, concurrency: 1 })
  assert.equal(plan.entries[0].guard, 'executed', 'a plain entry keeps the package default')
  assert.equal(plan.entries[1].guard, 'registered',
    'the plan must not clobber an entry-level override with the package default')
})

test('resolvePackageTestPlan: a manifest step whose dump is missing fails loudly instead of skipping its files', async () => {
  const launch = async step => ({
    status: 0, signal: null, stderr: '', stdout: '',
    ...(step === 'test:manifest' ? { requireDump: true } : {}),
  })
  const plan = await resolvePackageTestPlan(['test:manifest', 'test:chain'], { launch, concurrency: 1 })
  assert.equal(plan.resolved, 1, 'a missing dump stops the phase unless --continue')
  assert.deepEqual(plan.skipped, ['test:chain'])
  assert.equal(plan.entries.length, 1)
  const failed = plan.entries[0]
  assert.equal(failed.file, 'test:manifest')
  assert.equal(failed.rawStatus, true)
  assert.equal(failed.preResult.status, 1, 'a missing dump is a failed section, never a green pre-run')
  assert.match(failed.preResult.stderr, /manifest dump missing/)
  const continued = await resolvePackageTestPlan(['test:manifest'], { launch, concurrency: 1, keepGoing: true })
  assert.equal(continued.entries[0].preResult.status, 1)
})
test('resolvePackageTestPlan: a non-zero step stops the resolve phase unless --continue', async () => {
  const steps = ['test:a', 'test:b', 'test:c']
  const failFirst = async step => ({ status: step === 'test:a' ? 1 : 0, signal: null, stderr: '', stdout: '' })
  const stopped = await resolvePackageTestPlan(steps, { launch: failFirst, concurrency: 1 })
  assert.equal(stopped.resolved, 1, 'serial resolve stops at the first failure')
  assert.deepEqual(stopped.skipped, ['test:b', 'test:c'], 'the plan must name the steps a resolve failure skipped')
  const continued = await resolvePackageTestPlan(steps, { launch: failFirst, concurrency: 1, keepGoing: true })
  assert.equal(continued.resolved, 3)
  assert.deepEqual(continued.skipped, [])
  assert.equal(continued.entries.filter(entry => entry.rawStatus === true).length, 3)
})

test('resolvePackageTestPlan: a printed marker cannot hide a failed child or an empty plan', async () => {
  const dump = entries => '__DSH_TEST_MANIFEST_DUMP__' + JSON.stringify({ entries, packageRoot: '/pkg' })
  const steps = ['test:manifest', 'test:chain']
  const chain = { status: 0, stdout: 'chain transcript' }
  for (const failure of [
    { status: 7, stdout: dump([{ file: 'a.test.ts' }]), requireDump: true },
    { status: 0, error: new Error('capture failed'), stdout: dump([{ file: 'a.test.ts' }]) },
    { status: 0, stdout: dump([]) },
  ]) {
    const launch = async step => step === 'test:manifest' ? failure : chain
    const stopped = await resolvePackageTestPlan(steps, { launch, concurrency: 1 })
    assert.deepEqual(stopped.skipped, ['test:chain'])
    assert.deepEqual(stopped.entries.map(entry => entry.file), ['test:manifest'])
    const continued = await resolvePackageTestPlan(steps, { launch, concurrency: 1, keepGoing: true })
    assert.deepEqual(continued.entries.map(entry => entry.file), steps)
    assert.ok(continued.entries[0].preResult.status !== 0 || continued.entries[0].preResult.error != null)
    assert.equal(continued.entries[1].preResult, chain)
  }
})
test('an unknown mode reports a failure instead of a silent pass', async () => {
  const { failed, ran } = await runMode('nope', { log: () => {} })
  assert.deepEqual(failed, ['mode nope has no steps'])
  assert.equal(ran, 0)
})
test('listing a mode runs nothing', async () => {
  const lines = []
  const { failed, ran } = await runMode('static', { list: true, log: line => lines.push(line) })
  assert.deepEqual(failed, [])
  assert.equal(ran, 0)
  assert.equal(lines.length, MODES.static.length + 1)
})
test('the pnpm invocation always names an executable', () => {
  const invocation = pnpmInvocation()
  assert.ok(invocation.command.length > 0)
  assert.ok(Array.isArray(invocation.prefix))
})
test('stepInvocation resolves script names and explicit command entries without a shell', () => {
  const pnpm = { command: 'pnpm', prefix: [] }
  assert.deepEqual(stepInvocation('verify:i18n', pnpm),
    { command: 'pnpm', args: ['run', 'verify:i18n'], display: 'pnpm run verify:i18n' })
  assert.deepEqual(stepInvocation('node scripts/gates/checks/compiled-sidecar-smoke.mjs', pnpm),
    { command: process.execPath, args: ['scripts/gates/checks/compiled-sidecar-smoke.mjs'],
      display: 'node scripts/gates/checks/compiled-sidecar-smoke.mjs' })
  const viaPnpm = stepInvocation('pnpm run build:sidecar --skip-node', { command: '/usr/bin/node', prefix: ['/pnpm.cjs'] })
  assert.equal(viaPnpm.command, '/usr/bin/node')
  assert.deepEqual(viaPnpm.args, ['/pnpm.cjs', 'run', 'build:sidecar', '--skip-node'])
})
test('ordinary verification keeps release assembly out; the Electron compiled-artifact smoke is a registered gate', () => {
  const registry = loadGateRegistry()
  for (const platform of ['darwin', 'linux']) {
    const modes = deriveModes(registry, { platform })
    for (const [mode, steps] of Object.entries(modes)) {
      assert.doesNotMatch(steps.join('\n'),
        /test:macos\b|build:sidecar|build:swift-app|test:sidecar:compiled|--require-assembly|build:preload/u,
        `${platform} ${mode} must keep release packaging out of daily verification`)
    }
  }
  const staticSteps = deriveModes(registry, { platform: 'linux' }).static
  assert.ok(staticSteps.includes('node scripts/gates/checks/verify-electron-artifacts.mjs'),
    'Windows Electron (design 23) restores the compiled-artifact smoke as a static gate; it loudly SKIPs when compiled artifacts are absent')
})
// A5: the root tsc program is part of the typecheck mode, so
// a local check:typecheck cannot stay green while root tsc regresses. It must be
// the FIRST step (ci.yml runs it before the per-package client faces).
test('A5: the root typecheck program is the first step of the typecheck mode', () => {
  assert.equal(MODES.typecheck[0], 'typecheck')
  assert.ok(MODES.full.includes('typecheck'), 'check:full must carry the root program too')
})
test('the full mode is the union of the narrower modes', () => {
  const union = new Set([...MODES.static, ...MODES.typecheck, ...MODES.tests])
  for (const step of union) assert.ok(MODES.full.includes(step), `full is missing ${step}`)
})
// Swift test runner (run-swift-tests.mjs; G1/G2/G23)
test('tests and full cover XCTest and the directory lock on Darwin', () => {
  const registry = loadGateRegistry()
  for (const platform of ['darwin', 'linux']) {
    const modes = deriveModes(registry, { platform })
    for (const step of ['test:swift']) {
      assert.equal(modes.tests.includes(step), platform === 'darwin')
      assert.equal(modes.full.includes(step), platform === 'darwin')
    }
    assert.equal(modes.tests.includes('test:macos-lock'), false)
    assert.equal(modes.full.includes('test:macos-lock'), false)
  }
})
test('swiftTestArgs pins the shipped release configuration (G23)', () => {
  const args = swiftTestArgs()
  assert.deepEqual(args.slice(0, 2), ['test', '--package-path'])
  assert.equal(args[2], 'macos')
  assert.ok(args.includes('-c'), 'swift test must name a configuration')
  assert.equal(args[args.indexOf('-c') + 1], 'release', 'G23: the shipped release configuration must be the tested one')
  assert.ok(args.includes('--disable-keychain'),
    '测试入口不得让 SwiftPM 搜登录钥匙串（GUI 会话会弹 macOS ACL 授权框）')
})
test('swiftTestEnvironment defaults DSH_CHAMBER_SHELL_NODE_BIN without overwriting an explicit value', () => {
  assert.equal(swiftTestEnvironment({}, '/usr/bin/node').DSH_CHAMBER_SHELL_NODE_BIN, '/usr/bin/node')
  assert.equal(swiftTestEnvironment({ DSH_CHAMBER_SHELL_NODE_BIN: '' }, '/usr/bin/node').DSH_CHAMBER_SHELL_NODE_BIN, '/usr/bin/node')
  assert.equal(swiftTestEnvironment({ DSH_CHAMBER_SHELL_NODE_BIN: '/opt/node' }, '/usr/bin/node').DSH_CHAMBER_SHELL_NODE_BIN, '/opt/node')
})
test('parseSwiftTestReport takes the last XCTest summary and counts every skipped case', () => {
  const output = [
    "Test Case '-[DSHChamberTests.X testSkipped]' skipped (0.001 seconds).",
    '\t Executed 5 tests, with 0 failures (0 unexpected) in 1.0 (1.0) seconds',
    '\t Executed 7 tests, with 1 failures (0 unexpected) in 2.0 (2.0) seconds',
  ].join('\n')
  assert.deepEqual(parseSwiftTestReport(output), { executed: 7, failures: 1, skipped: 1 })
  assert.deepEqual(parseSwiftTestReport('no XCTest summary here'), { executed: null, failures: null, skipped: 0 })
  // The swift-testing footer is not an XCTest summary: an empty swift-testing
  // run must not let a vanished XCTest corpus pass.
  assert.deepEqual(
    parseSwiftTestReport('◇ Test run started.\n✔ Test run with 0 tests in 0 suites passed'),
    { executed: null, failures: null, skipped: 0 },
  )
})
test('judgeSwiftTestReport fails on no summary, zero tests, failures and any XCTSkip (G2)', () => {
  assert.equal(judgeSwiftTestReport({ executed: null, failures: null, skipped: 0 }).ok, false)
  assert.equal(judgeSwiftTestReport({ executed: 0, failures: 0, skipped: 0 }).ok, false)
  assert.equal(judgeSwiftTestReport({ executed: 3, failures: 1, skipped: 0 }).ok, false)
  const skipVerdict = judgeSwiftTestReport({ executed: 3, failures: 0, skipped: 1 })
  assert.equal(skipVerdict.ok, false)
  assert.match(skipVerdict.reason, /XCTSkip/)
  assert.deepEqual(judgeSwiftTestReport({ executed: 182, failures: 0, skipped: 0 }), { ok: true })
})
// Compiled sidecar smoke (compiled-sidecar-smoke.mjs; G4)
test('smokeDecision: disabled is a skip, enabled with a missing artifact is a failure', () => {
  const base = {
    enabled: true,
    entryPath: '/assembly/sidecar.js',
    entryExists: true,
    controlPlanePath: '/assembly/dist/control-plane/index.js',
    controlPlaneExists: true,
  }
  assert.deepEqual(smokeDecision(base), { action: 'run' })
  const skipped = smokeDecision({ ...base, enabled: false })
  assert.equal(skipped.action, 'skip')
  assert.match(skipped.reason, /DSH_CHAMBER_SIDECAR_COMPILED/)
  assert.equal(smokeDecision({ ...base, entryExists: false }).action, 'fail')
  assert.equal(smokeDecision({ ...base, controlPlaneExists: false }).action, 'fail')
})
test('resolveSidecarDir honors the environment override; resolveNodeBinary prefers the payload node', () => {
  assert.equal(resolveSidecarDir({}, '/repo'), DEFAULT_SIDECAR_DIR)
  assert.equal(resolveSidecarDir({ DSH_CHAMBER_SIDECAR_DIR: '/tmp/assembly' }, '/repo'), '/tmp/assembly')
  assert.equal(
    resolveSidecarDir({ DSH_CHAMBER_SIDECAR_DIR: 'rel/assembly' }, '/repo'),
    resolve('/repo', 'rel/assembly'),
  )
  assert.equal(resolveNodeBinary('/nonexistent-assembly-dir', '/usr/bin/node'), '/usr/bin/node')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-smoke-node-'))
  try {
    // 单 Node 裁决：装配内唯一 Node = primary-runtime payload 的 node（不是顶层 helper）。
    const payloadNode = payloadNodePath(dir)
    mkdirSync(dirname(payloadNode), { recursive: true })
    writeFileSync(payloadNode, '#!/bin/sh\n')
    assert.equal(resolveNodeBinary(dir, '/usr/bin/node'), payloadNode)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
// Shim payload shape (verify-shim-payload-shape.mjs; G22)
test('parsePayloadShape: absent/null, direct expression and exact object key sets', () => {
  assert.deepEqual(parsePayloadShape(')'), { kind: 'none' })
  assert.deepEqual(parsePayloadShape(', null)'), { kind: 'none' })
  assert.deepEqual(parsePayloadShape(', instances)'), { kind: 'direct', expression: 'instances' })
  assert.deepEqual(parsePayloadShape(', { id })'), { kind: 'keys', keys: ['id'] })
  assert.deepEqual(parsePayloadShape(', { patch })'), { kind: 'keys', keys: ['patch'] })
  assert.deepEqual(
    parsePayloadShape(', { previousId: previousId, input: input, credentials: credentials })'),
    { kind: 'keys', keys: ['credentials', 'input', 'previousId'] },
  )
  assert.deepEqual(
    parsePayloadShape(', { id: id, add: input.add, remove: input.remove, deferRestart: input.deferRestart })'),
    { kind: 'keys', keys: ['add', 'deferRestart', 'id', 'remove'] },
  )
})
test('parseMemberCall distinguishes invoke from push on both surfaces', () => {
  const preloadInvoke = parseMemberCall("    set: patch => ipcRenderer.invoke('dsh-chamber:settings-set', { patch }),", 'preload')
  assert.equal(preloadInvoke.channel, 'dsh-chamber:settings-set')
  assert.equal(preloadInvoke.kind, 'invoke')
  assert.deepEqual(parsePayloadShape(preloadInvoke.after), { kind: 'keys', keys: ['patch'] })
  const preloadPush = parseMemberCall("    onChanged: callback => { ipcRenderer.on('dsh-chamber:settings-changed', listener) },", 'preload')
  assert.equal(preloadPush.kind, 'push')
  const shimPush = parseMemberCall(
    '    onChanged: function (callback) { return subscribe(PUSH_EVENTS.SETTINGS_CHANGED, makePassthroughListener(callback)) }',
    'shim',
    { SETTINGS_CHANGED: 'dsh-chamber:settings-changed' },
  )
  assert.equal(shimPush.channel, 'dsh-chamber:settings-changed')
  assert.equal(shimPush.kind, 'push')
})
test('comparePayloadShapes catches an invoke payload-key drift', () => {
  const factories = Object.keys(FACTORY_TO_NAMESPACE)
  // 夹具必须带 dshDesktop 载体函数：载体函数不计入命名空间映射，但缺失会被
  // 「carrier functions lost」fail-closed 检查拒绝（本测试锁 payload 漂移）。
  const preloadText = [...factories, ...DESKTOP_CARRIER_FUNCTIONS]
    .map(factory => `function ${factory}(): SomeSurface {\n  return {\n    ping: () => ipcRenderer.invoke('ch:ping', { id }),\n  };\n}`)
    .join('\n')
  const shimBlock = payload => 'var PUSH_EVENTS = {\n  }\n' + Object.values(FACTORY_TO_NAMESPACE)
    .map(namespace => `  var ${namespace} = {\n    ping: function (id) { return invoke('ch:ping', ${payload}) },\n  }`)
    .join('\n')
  const manifest = { invoke: [{ channel: 'ch:ping' }], push: [], counts: { invoke: 1, push: 0, total: 1 } }
  const matching = comparePayloadShapes({ preloadText, shimText: shimBlock('{ id: id }'), manifest })
  assert.deepEqual(matching.mismatches, [])
  assert.equal(matching.checked, factories.length)
  const drifted = comparePayloadShapes({ preloadText, shimText: shimBlock('{ other: id }'), manifest })
  assert.equal(drifted.mismatches.length, factories.length)
  assert.match(drifted.mismatches[0], /payload shape keys:\{id\} \(preload\) != keys:\{other\} \(shim\)/)
})
test('the shipped preload/shim surfaces agree on every payload shape and stay manifest-locked', () => {
  const verdict = comparePayloadShapes({
    preloadText: readFileSync(join(REPO_ROOT, 'packages/desktop/electron/preload.cts'), 'utf8'),
    shimText: readFileSync(
      join(REPO_ROOT, 'macos/Sources/DSHChamber/Resources/bridge-shim.js'),
      'utf8',
    ),
    manifest: JSON.parse(readFileSync(join(REPO_ROOT, 'packages/desktop/bridge-manifest.json'), 'utf8')),
    // The whitelist now holds the remaining Swift-only channels (browser and
    // sessionTodoMenu are two-sided); the gate main passes the committed
    // whitelist, so the shipped comparison must too.
    swiftOnly: loadSwiftOnlyAdditions(),
  })
  assert.deepEqual(verdict.mismatches, [])
  assert.deepEqual(verdict.missingFromManifest, [])
  assert.deepEqual(verdict.unexposedManifestChannels, [])
  // G34: the exact totals are pinned, not a `>= 60` floor — a member removed
  // from BOTH sides (the case per-member comparison cannot see) must fail here.
  assert.deepEqual(
    { namespaces: verdict.namespaces, members: verdict.checked, perNamespace: verdict.perNamespace },
    {
      namespaces: EXPECTED_SURFACE.namespaces,
      members: EXPECTED_SURFACE.members,
      perNamespace: EXPECTED_SURFACE.perNamespace,
    },
    'the shipped surfaces must expose exactly the pinned namespace/member totals',
  )
  assert.equal(EXPECTED_SURFACE.members,
    Object.values(EXPECTED_SURFACE.perNamespace).reduce((sum, count) => sum + count, 0),
    'the total pin must equal the per-namespace pin sum')
})
test('G34: a silently removed member fails the surface-total pin, not only a mismatch', () => {
  const base = {
    namespaces: EXPECTED_SURFACE.namespaces,
    members: EXPECTED_SURFACE.members,
    invoke: EXPECTED_SURFACE.invoke,
    push: EXPECTED_SURFACE.push,
    perNamespace: { ...EXPECTED_SURFACE.perNamespace },
  }
  assert.deepEqual(assertSurfaceCounts(base), base)
  // An emptied namespace: the per-member comparison sees two matching (empty)
  // blocks; only the count pin notices the rows are gone.
  const expects = (label, got, want) => new RegExp(`G34.*${label} ${got} != ${want}`)
  const emptied = { ...base, members: base.members - EXPECTED_SURFACE.perNamespace.runtime,
    perNamespace: { ...base.perNamespace, runtime: 0 } }
  assert.throws(() => assertSurfaceCounts(emptied),
    expects('runtime members', 0, EXPECTED_SURFACE.perNamespace.runtime))
  assert.throws(() => assertSurfaceCounts({ ...base, members: base.members - 1 }),
    expects('members', EXPECTED_SURFACE.members - 1, EXPECTED_SURFACE.members))
  assert.throws(() => assertSurfaceCounts({ ...base, invoke: base.invoke - 1 }),
    expects('invoke members', EXPECTED_SURFACE.invoke - 1, EXPECTED_SURFACE.invoke))
  assert.throws(() => assertSurfaceCounts({ ...base, push: base.push - 1 }),
    expects('push members', EXPECTED_SURFACE.push - 1, EXPECTED_SURFACE.push))
  assert.throws(() => assertSurfaceCounts({ ...base, namespaces: base.namespaces - 1 }),
    expects('namespaces', EXPECTED_SURFACE.namespaces - 1, EXPECTED_SURFACE.namespaces))
  assert.throws(() => assertSurfaceCounts({ ...base, perNamespace: { ...base.perNamespace, nope: 1 } }),
    /G34.*unexpected namespace nope/)
  // The runtime arm may omit the invoke/push split only when it did not observe it.
  assert.doesNotThrow(() => assertSurfaceCounts({ namespaces: base.namespaces, members: base.members }))
})
// Shim runtime arm (verify-shim-payload-shape.mjs; G22 residual)
const SHIM_SOURCE = readFileSync(join(REPO_ROOT, 'macos/Sources/DSHChamber/Resources/bridge-shim.js'), 'utf8')
const PRELOAD_SOURCE = readFileSync(join(REPO_ROOT, 'packages/desktop/electron/preload.cts'), 'utf8')
test('injectShimToken replaces the placeholder and rejects a malformed token', () => {
  const token = 'a1'.repeat(16)
  const injected = injectShimToken(SHIM_SOURCE, token)
  assert.equal(injected.includes('__DSH_CHAMBER_NATIVE_TOKEN__'), false)
  assert.ok(injected.includes(token))
  assert.throws(() => injectShimToken(SHIM_SOURCE, 'short'), /32 lowercase hex/)
  assert.throws(() => injectShimToken(SHIM_SOURCE, 'A'.repeat(32)), /32 lowercase hex/)
})
test('runtime payload shape predicates are key-exact, not truthy', () => {
  assert.equal(payloadShapeMatches({ kind: 'none' }, null), true)
  assert.equal(payloadShapeMatches({ kind: 'none' }, undefined), true)
  assert.equal(payloadShapeMatches({ kind: 'none' }, {}), false)
  assert.equal(payloadShapeMatches({ kind: 'direct', expression: 'instances' }, ['a']), true)
  assert.equal(payloadShapeMatches({ kind: 'direct', expression: 'instances' }, null), false)
  assert.equal(payloadShapeMatches({ kind: 'keys', keys: ['id'] }, { id: 'x' }), true)
  assert.equal(payloadShapeMatches({ kind: 'keys', keys: ['id'] }, { id: 'x', extra: 1 }), false)
  assert.equal(payloadShapeMatches({ kind: 'keys', keys: ['id'] }, { instanceId: 'x' }), false)
  assert.equal(describeRuntimePayload(undefined), 'no-payload')
  assert.equal(describeRuntimePayload({ b: 1, a: 2 }), 'keys:{a, b}')
  assert.equal(describeRuntimePayload(['x']), 'direct:array(1)')
})
test('the real shim executes in node:vm and every member posts the preload payload keys (G22)', async () => {
  const verdict = await compareRuntimePayloads({ preloadText: PRELOAD_SOURCE, shimText: SHIM_SOURCE, swiftOnly: loadSwiftOnlyAdditions() })
  assert.deepEqual(verdict.mismatches, [])
  // G34: the executed surface is pinned to the same totals as the static arm,
  // including the invoke/push split and the per-namespace rows.
  assert.deepEqual(
    {
      namespaces: verdict.namespaces,
      members: verdict.checked,
      invoke: verdict.invoked,
      push: verdict.subscribed,
      perNamespace: verdict.perNamespace,
    },
    {
      namespaces: EXPECTED_SURFACE.namespaces,
      members: EXPECTED_SURFACE.members,
      invoke: EXPECTED_SURFACE.invoke,
      push: EXPECTED_SURFACE.push,
      perNamespace: EXPECTED_SURFACE.perNamespace,
    },
  )
})
test('the runtime arm catches a payload-key drift and a channel drift the static gate would too (G22)', async () => {
  const payloadDrift = SHIM_SOURCE.replace(
    "invoke('desktop_ssh_delete_connection', { id: id })",
    "invoke('desktop_ssh_delete_connection', { instanceId: id })",
  )
  assert.notEqual(payloadDrift, SHIM_SOURCE, 'the drift fixture must really change the shim')
  const payloadVerdict = await compareRuntimePayloads({ preloadText: PRELOAD_SOURCE, shimText: payloadDrift })
  assert.ok(payloadVerdict.mismatches.some((entry) => entry.includes('desktopSsh.delete_connection') && entry.includes('instanceId')),
    'a key-exact drift must fail the runtime arm: ' + JSON.stringify(payloadVerdict.mismatches))

  const channelDrift = SHIM_SOURCE.replace("invoke('desktop_ssh_instances_get'", "invoke('desktop_ssh_instances_get_drifted'")
  assert.notEqual(channelDrift, SHIM_SOURCE)
  const channelVerdict = await compareRuntimePayloads({ preloadText: PRELOAD_SOURCE, shimText: channelDrift })
  assert.ok(channelVerdict.mismatches.some((entry) => entry.includes('desktopSsh.instances_get')),
    'a channel drift must fail the runtime arm')
})
test('the total-failure branch still exposes the surface with null scalars after 11 rejections (G22/T-12)', async () => {
  // Include the Swift-only whitelist because degraded hydration must expose it too.
  const failure = await runShimFailureBranch({ shimText: SHIM_SOURCE, swiftOnly: loadSwiftOnlyAdditions() })
  assert.equal(failure.attempts, 11, '1 + INFO_MAX_ATTEMPTS rejections must have been observed')
  assert.deepEqual(failure.scalars, { controlPlaneUrl: null, dshVersion: null, version: null, platform: null })
  assert.equal(failure.namespaces.length, EXPECTED_SURFACE.namespaces)
  assert.ok(failure.warnings.some((warning) => /info failed after 10 attempts/.test(warning)), 'the degradation must be loud')
})
test('re-injecting the installed shim is a no-op (P-19 marker) (G22)', async () => {
  const reinjection = await assertShimReinjectionNoop({ shimText: SHIM_SOURCE })
  assert.equal(reinjection.marker, true)
  assert.equal(reinjection.extraEnvelopes, 0)
  assert.equal(reinjection.sameResolve, true)
  assert.equal(reinjection.sameSurface, true)
  assert.deepEqual(reinjection.conflicts, [])
})
// Electron compiled-artifact smoke (verify-electron-artifacts.mjs; G4 residual)
test('electron artifact decision: both absent is a loud skip, a partial build is a failure', () => {
  const both = {
    controlPlaneEntry: '/dist/control-plane/index.js',
    controlPlaneExists: true,
    preloadEntry: '/dist/preload.cjs',
    preloadExists: true,
  }
  assert.deepEqual(artifactDecision(both), { action: 'run' })
  const skipped = artifactDecision({ ...both, controlPlaneExists: false, preloadExists: false })
  assert.equal(skipped.action, 'skip')
  assert.match(skipped.reason, /compiled Electron artifacts absent/)
  assert.match(skipped.reason, /build:desktop/)
  // One artifact present = a build-order bug: run and fail, never skip.
  const partialPlane = artifactDecision({ ...both, preloadExists: false })
  assert.equal(partialPlane.action, 'fail')
  assert.match(partialPlane.reason, /partial compiled Electron build/)
  assert.match(partialPlane.reason, /preload\.cjs/)
  assert.equal(artifactDecision({ ...both, controlPlaneExists: false }).action, 'fail')
})
test('runElectronArtifactSmoke returns skip for an empty dist and fail for a partial one (never a silent pass)', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'dsh-electron-empty-'))
  const partial = mkdtempSync(join(tmpdir(), 'dsh-electron-partial-'))
  try {
    const skipped = await runElectronArtifactSmoke({ desktopDist: empty, log: () => {} })
    assert.equal(skipped.action, 'skip')
    const required = await runElectronArtifactSmoke({ desktopDist: empty, log: () => {}, required: true })
    assert.equal(required.action, 'fail', 'the dedicated CI smoke requires both outputs')
    assert.match(required.reason, /compiled Electron artifacts absent/)
    writeFileSync(join(partial, 'preload.cjs'), '"use strict";\n')
    const failed = await runElectronArtifactSmoke({ desktopDist: partial, log: () => {} })
    assert.equal(failed.action, 'fail', 'a partial build must never fall through to a run')
    assert.match(failed.reason, /partial compiled Electron build/)
    assert.match(failed.reason, /control-plane\/index\.js/)
  } finally {
    rmSync(empty, { recursive: true, force: true })
    rmSync(partial, { recursive: true, force: true })
  }
})
test('bootCompiledControlPlane shuts down cleanly via stdin EOF (Windows-safe, no SIGTERM signal dependency)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-electron-boot-'))
  try {
    const entry = join(dir, 'index.js')
    writeFileSync(entry, [
      "import { createServer } from 'node:http'",
      'export function createControlPlane() {',
      '  let server = null',
      '  return {',
      '    port: 0,',
      '    async start() {',
      "      server = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true })) })",
      "      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))",
      '      this.port = server.address().port',
      '    },',
      '    async stop() { await new Promise((resolve) => server.close(() => resolve())) },',
      '  }',
      '}',
    ].join('\n'))
    const boot = await bootCompiledControlPlane({ nodeBinary: process.execPath, entry, stateDir: dir, timeoutMs: 15_000 })
    assert.equal(typeof boot.port, 'number')
    assert.ok(boot.port > 0)
    assert.deepEqual(boot.health, { ok: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('resolveDesktopDist honors the override, default points at packages/desktop/dist', () => {
  assert.equal(resolveDesktopDist({}, '/repo'), DEFAULT_DESKTOP_DIST)
  assert.equal(resolveDesktopDist({ DSH_CHAMBER_DESKTOP_DIST: '/tmp/dist' }, '/repo'), '/tmp/dist')
  assert.equal(resolveDesktopDist({ DSH_CHAMBER_DESKTOP_DIST: 'rel/dist' }, '/repo'), resolve('/repo', 'rel/dist'))
})
/** A synthetic compiled-preload fixture with the frozen surface shape. */
function preloadFixture({
  dropNamespace = null, badMember = false, scalar = 'value',
  carrierProtocol = 1, carrierDropKey = null, carrierBadMember = false,
} = {}) {
  const namespaces = BRIDGE_NAMESPACE_KEYS.filter((namespace) => namespace !== dropNamespace)
  // The dshDesktop carrier the F7 negative controls tamper with. The member
  // shape mirrors preload.cts exposeDesktopCarrier() (updates 3 / keyboard 2 /
  // shortcuts 4 functions).
  const carrierEntries = {
    protocolVersion: String(carrierProtocol),
    updates: carrierBadMember
      ? '{ status: 42, open: () => 0, subscribe: () => () => {} }'
      : '{ status: () => 0, open: () => 0, subscribe: () => () => {} }',
    keyboard: '{ subscribe: () => () => {}, closeWindow: () => 0 }',
    shortcuts: '{ get: () => 0, edit: () => 0, recording: () => 0, subscribe: () => () => {} }',
  }
  delete carrierEntries[carrierDropKey]
  const lines = [
    "const { contextBridge, ipcRenderer } = require('electron')",
    'contextBridge.exposeInMainWorld("dshChamber", {',
    ...BRIDGE_SCALAR_KEYS.map((key) => '  ' + key + ': "' + scalar + '",'),
    ...namespaces.map((namespace) => badMember
      ? '  ' + namespace + ': { member: 42 },'
      : '  ' + namespace + ': { member: () => ipcRenderer.invoke("ch:' + namespace + '") },'),
    '})',
    'contextBridge.exposeInMainWorld("dshDesktop", {',
    ...Object.entries(carrierEntries).map(([key, value]) => '  ' + key + ': ' + value + ','),
    '})',
  ]
  return lines.join('\n')
}
test('compiled preload vm harness parses CJS, stubs electron and captures the exposed surface', async () => {
  const harness = await inspectPreloadSurface(preloadFixture(), { info: {} })
  assert.ok(harness.exposed.dshChamber !== undefined, 'the vm run must reach exposeInMainWorld')
  assert.deepEqual(
    Object.keys(harness.exposed.dshChamber).sort(),
    [...BRIDGE_SCALAR_KEYS, ...BRIDGE_NAMESPACE_KEYS].sort(),
  )
  // The stubbed ipcRenderer is what proves the bridge routes through Electron's
  // IPC seam rather than reading anything from the page.
  harness.exposed.dshChamber.desktopSsh.member()
  assert.deepEqual(harness.invokes, [{ channel: 'ch:desktopSsh', payload: undefined }])
})
test('frozen preload surface assertion fails closed on a missing namespace, a non-function member and a scalar drift', async () => {
  const good = await inspectPreloadSurface(preloadFixture(), { info: {} })
  assert.deepEqual(assertFrozenPreloadSurface(good.exposed.dshChamber), {
    namespaces: BRIDGE_NAMESPACE_KEYS.length,
    members: BRIDGE_NAMESPACE_KEYS.length,
  })
  const missing = await inspectPreloadSurface(preloadFixture({ dropNamespace: 'badge' }), { info: {} })
  assert.throws(() => assertFrozenPreloadSurface(missing.exposed.dshChamber), /surface drifted/)
  const badMember = await inspectPreloadSurface(preloadFixture({ badMember: true }), { info: {} })
  assert.throws(
    () => assertFrozenPreloadSurface(badMember.exposed.dshChamber),
    /is not a function/,
    'a namespace member that is not a function must be caught by the assertion',
  )
  const scalarDrift = await inspectPreloadSurface(preloadFixture({ scalar: 'stub' }), { info: {} })
  assert.throws(
    () => assertFrozenPreloadSurface(scalarDrift.exposed.dshChamber, { expectedScalars: { controlPlaneUrl: 'http://127.0.0.1:1' } }),
    /scalar controlPlaneUrl/,
  )
  assert.throws(() => assertFrozenPreloadSurface(null), /exposed no dshChamber/)
})
test('the dshDesktop carrier assertion fails closed on absence/protocol/member drift (F7)', async () => {
  // The gate asserts presence + protocolVersion === 1 + function members only.
  // The frozen 4-key set is owned by desktop-carrier-surface.test.ts and the
  // artifact bytes by verify-artifact-freshness — no third source-text lock.
  const good = await inspectPreloadSurface(preloadFixture(), { info: {} })
  assert.deepEqual(assertFrozenDesktopCarrier(good.exposed.dshDesktop), { namespaces: 3, members: 9 })
  // Negative control: a compiled preload that never exposed the carrier must
  // fail, not pass silently.
  assert.throws(() => assertFrozenDesktopCarrier(undefined), /exposed no dshDesktop/)
  assert.throws(() => assertFrozenDesktopCarrier(null), /exposed no dshDesktop/)
  const noVersion = await inspectPreloadSurface(preloadFixture({ carrierDropKey: 'protocolVersion' }), { info: {} })
  assert.throws(() => assertFrozenDesktopCarrier(noVersion.exposed.dshDesktop), /no protocolVersion key/)
  const protocolDrift = await inspectPreloadSurface(preloadFixture({ carrierProtocol: 2 }), { info: {} })
  assert.throws(
    () => assertFrozenDesktopCarrier(protocolDrift.exposed.dshDesktop),
    /protocolVersion = 2, expected 1/,
  )
  const badCarrierMember = await inspectPreloadSurface(preloadFixture({ carrierBadMember: true }), { info: {} })
  assert.throws(
    () => assertFrozenDesktopCarrier(badCarrierMember.exposed.dshDesktop),
    /dshDesktop\.updates\.status is not a function/,
  )
})
test('the REAL compiled Electron artifacts execute when present (loud skip otherwise) (G4)', async (t) => {
  const controlPlaneEntry = join(DEFAULT_DESKTOP_DIST, 'control-plane', 'index.js')
  const preloadEntry = join(DEFAULT_DESKTOP_DIST, 'preload.cjs')
  if (!existsSync(controlPlaneEntry) && !existsSync(preloadEntry)) {
    // The script unit-test job has no build. Dedicated CI smoke jobs require both.
    return t.skip('requires build:preload and build:control-plane under ' + DEFAULT_DESKTOP_DIST)
  }
  const verdict = await runElectronArtifactSmoke({ desktopDist: DEFAULT_DESKTOP_DIST })
  assert.equal(verdict.action, 'run')
  assert.ok(verdict.port > 0)
  // G34 产物臂：`>= 60` 下限会让陈旧的 dist 在本机一路绿，故仍按精确钉子比对；红时先跑 `pnpm --filter @dsh-chamber/desktop run build:preload` 刷新编译产物。
  // 预载可见面 = 钉子全集减去「只存在于 Swift shim 的命名空间」（bridge-swift-only-additions.json，
  // 政策 = 白名单、design 28 v3 §3）。`browser` 已在 preload + main 两侧注册（Windows Electron 腿），
  // 不再是白名单命名空间；仍只存在于 Swift 侧的命名空间按同一份白名单派生扣除，
  // 不另写死魔数——真实成员增删仍会让本断言变红。
  const preloadNamespaces = new Set(BRIDGE_NAMESPACE_KEYS)
  const swiftOnlyOnlyMembers = loadSwiftOnlyAdditions()
    .filter(entry => !preloadNamespaces.has(entry.namespace))
    .length
  assert.equal(verdict.members, EXPECTED_SURFACE.members - swiftOnlyOnlyMembers,
    'the COMPILED preload must equal the preload-visible member total（陈旧 dist 先跑 '
    + 'pnpm --filter @dsh-chamber/desktop run build:preload）')
  // F7 产物臂：dshDesktop 载体也必须真的在编译产物里（protocolVersion 1 +
  // updates 3 / keyboard 2 / shortcuts 4 / textures 1 / fileActions 3 /
  // fileDrag 4 个成员，由 preload.cts 单源声明）。
  assert.equal(verdict.carrierMembers, 17,
    'the COMPILED preload must expose the 17 dshDesktop carrier members')
})

// G35: the matrix must stay on the push path. With the gate registry as the single
// source, "registered for the ci job" is the fact that survives a rename; the ci.yml
// text is read too so a hand-removed step cannot hide behind the registry.
test('G35: the fault-injection matrix runs on the push path too, not only from check:static', () => {
  const registry = loadGateRegistry()
  const gate = registry.gates.find(entry => entry.command.includes('remote-state-injection-matrix'))
  assert.ok(gate !== undefined, 'the matrix must stay registered')
  assert.equal(gate.workflow?.ciJob, 'test-linux-checks', 'the matrix must stay on the push path')
  const ci = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.ok(ci.includes('- name: ' + gate.title), 'the generated ci block must carry the matrix step')
})

// ---- untracked build artifacts: ensure-artifacts + the run-checks pre-step.
// The seed/runtime artifacts are untracked, so every check mode must
// either self-bootstrap or fail loudly; a mode that silently skips a gate
// because an artifact is absent must fail these tests.
test('ensure-artifacts: an empty fixture root reports every manifest entry and names the build command', () => {
  const empty = mkdtempSync(join(tmpdir(), 'dsh-ensure-artifacts-'))
  try {
    const missing = missingArtifacts(empty)
    assert.equal(missing.length, ARTIFACTS.length, 'every tracked-removed artifact must be in the checklist')
    const report = formatMissingArtifacts(missing).join('\n')
    assert.match(report, /pnpm run build:artifacts/, 'the aggregate build command is the one-copy-paste fix')
    for (const artifact of ARTIFACTS) assert.ok(report.includes(artifact.id), 'report must name ' + artifact.id)
    // --check semantics (build: false) must report without writing.
    const verdict = ensureArtifacts({ repoRoot: empty, build: false, log: () => {} })
    assert.equal(verdict.ok, false)
    assert.equal(verdict.built, false)
    assert.equal(verdict.missing.length, ARTIFACTS.length)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})
test('run-checks static fails loudly on missing artifacts; tests/typecheck/full self-bootstrap', async () => {
  const refusal = () => ({ ok: false, missing: [{ id: 'x', path: 'x', build: 'y' }], built: false })
  const staticLogs = []
  const staticRun = await runMode('static', {
    log: line => staticLogs.push(line),
    ensureArtifacts: options => {
      assert.equal(options.build, false, 'static is read-only: it must never build')
      return refusal()
    },
  })
  assert.equal(staticRun.ran, 0)
  assert.deepEqual(staticRun.failed, ['ensure-artifacts (1 missing)'])
  assert.ok(staticLogs.some(line => line.includes('pnpm run build:artifacts')),
    'the static failure must name the build command')
  for (const mode of ['typecheck', 'tests', 'full']) {
    let requested
    const run = await runMode(mode, {
      log: () => {},
      ensureArtifacts: options => { requested = options.build; return refusal() },
    })
    assert.equal(requested, true, mode + ' must build what is missing')
    assert.equal(run.ran, 0, mode + ' must not run steps when the artifacts cannot be ensured')
  }
})
test('run-checks --list never runs the artifact pre-step', async () => {
  let called = false
  const lines = []
  await runMode('tests', {
    list: true,
    log: line => lines.push(line),
    ensureArtifacts: () => { called = true; return { ok: false, missing: [], built: false } },
  })
  assert.equal(called, false, 'listing runs nothing, including the pre-step')
  assert.equal(lines.length, MODES.tests.length + 1)
})

test('tests mode builds only the artifact groups its suites consume', async () => {
  let captured
  const run = await runMode('tests', {
    log: () => {},
    ensureArtifacts: options => {
      captured = options
      return { ok: false, missing: [], built: false }
    },
  })
  // dsh-runtime: the runtime suites resolve that bundle by package name.
  // seed-git-worktree: its dist↔peerDeps contract test reads dist/index.js, and the
  // explicit skip inside that test must not be the path the PR CI tests shards take.
  assert.deepEqual(captured?.groups?.map(group => group.name), ['dsh-runtime', 'seed-git-worktree'],
    'tests mode must ensure every artifact a test gate reads, and no packaging-only seed bundle')
  assert.equal(run.ran, 0)
  // PR CI runs sharded tests jobs: the artifact scope must not depend on the shard, or the
  // shard that owns the seed host-api contract test could take its artifact-absent skip.
  await runMode('tests', {
    shard: { index: 3, total: 4 },
    log: () => {},
    ensureArtifacts: options => {
      captured = options
      return { ok: false, missing: [], built: false }
    },
  })
  assert.deepEqual(captured?.groups?.map(group => group.name), ['dsh-runtime', 'seed-git-worktree'],
    'a sharded tests run ensures the same artifact scope as an unsharded one')
})

test('ensure-artifacts: a groups scope drives the verdict, not just the caller', () => {
  // A regression that ignores `groups` inside ensureArtifacts must fail here:
  // a fixture root holding only the selected groups is whole for the tests scope
  // and still missing the packaging-only seed bundles for the default scope.
  const fixture = mkdtempSync(join(tmpdir(), 'dsh-ensure-artifacts-scope-'))
  try {
    for (const group of TEST_ARTIFACT_GROUPS) {
      const artifactFile = join(fixture, group.packageDir, ...group.outputs)
      mkdirSync(dirname(artifactFile), { recursive: true })
      writeFileSync(artifactFile, 'export {}\n')
    }
    const scoped = ensureArtifacts({ repoRoot: fixture, build: false, groups: TEST_ARTIFACT_GROUPS, log: () => {} })
    assert.deepEqual(scoped.missing, [], 'a present selected group is not reported missing')
    assert.equal(scoped.ok, true)
    const full = ensureArtifacts({ repoRoot: fixture, build: false, log: () => {} })
    assert.equal(full.ok, false, 'the default scope still requires every group')
    assert.equal(full.missing.length, ARTIFACTS.length - TEST_ARTIFACT_GROUPS.length)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
