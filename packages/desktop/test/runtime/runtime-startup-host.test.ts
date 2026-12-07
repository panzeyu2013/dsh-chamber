/**
 * M02/M07 T10: the desktop runtime start path refuses a below-floor selection
 * before any spawn, and the env asymmetry: an unreadable DSH_CHAMBER_DSH_PATH
 * version warns and keeps the developer flow (the gateway side fails closed —
 * covered by packages/gateway/test/runtime/runtime-floor.test.ts T10b).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RuntimeOperationFence,
  writeActivationIntent,
  writeCurrentPointer,
  writeOverride,
} from '@dsh-chamber/dsh-runtime'
import {
  createRuntimeStartupHost,
  type RuntimeStartupHostPlane,
  type RuntimeStartupHostState,
} from '../../runtime-startup-host.ts'

// The resolver compares the override's recorded shellVersion against this package's
// real version, so the fixture derives it instead of pinning a literal that goes stale
// on every release bump.
const SHELL_VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version
const BUILTIN_VERSION = '0.2.0'

interface Harness {
  run: () => Promise<Awaited<ReturnType<ReturnType<typeof createRuntimeStartupHost>['runRuntimeStartup']>>>
  state: RuntimeStartupHostState
  startCalls: () => number
}

/** The minimum host surface: writer fence, lazy plane and a temp userData root.
 *  The probe engine runs for real against the fake port, so the env case observes
 *  an honest post-floor failure (connection refused), never a silent pass. */
function harness(userData: string, options: {
  envOverrideActive?: boolean
  localProcessAlive?: boolean
  builtinDshWorkspace?: string | null
} = {}): Harness {
  const state: RuntimeStartupHostState = {
    startBlocked: false,
    startBlockedReason: '',
    internalStart: false,
    transactionWorkspace: null,
    operation: null,
    operationAbort: null,
  }
  let startCalls = 0
  const plane: RuntimeStartupHostPlane = {
    connectionState: () => 'stopped',
    localWritersQuiescent: () => true,
    localProcessAlive: () => options.localProcessAlive === true,
    localDshPort: () => 17510,
    seededProbeDomains: () => [],
    startLocal: async () => { startCalls += 1 },
    stopLocal: async () => {},
    refreshLocalExposure: () => {},
  }
  const host = createRuntimeStartupHost({
    logTag: 'runtime-startup-host-test',
    rendererPush: () => false,
    windowAlive: () => false,
    isQuitting: () => false,
    settings: { registryOrigin: 'https://registry.npmjs.org' },
    plane,
    state,
    writerFence: new RuntimeOperationFence(),
    runtimeBaseDir: userData,
    localDshHome: join(userData, 'dsh-home'),
    builtinDshWorkspace: options.builtinDshWorkspace ?? null,
    shellVersion: SHELL_VERSION,
    bundledVersion: BUILTIN_VERSION,
    envOverrideActive: options.envOverrideActive === true,
    runtimeManagementSupported: true,
    runtimeBootstrapFailure: null,
    bootstrapMetadataCorrupt: false,
    pnpmEntry: '/nonexistent/pnpm',
    runtimeNodeExecutor: () => ({ file: process.execPath, args: [], env: {} }),
    runStorePruneIfNeeded: async () => {},
  })
  return { run: host.runRuntimeStartup, state, startCalls: () => startCalls }
}

test('M02 T10: a pending target below the builtin floor is refused before any spawn', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'dsh-host-floor-'))
  const previousEnv = process.env.DSH_CHAMBER_DSH_PATH
  delete process.env.DSH_CHAMBER_DSH_PATH
  try {
    writeOverride(userData, {
      shellVersion: SHELL_VERSION,
      chosenVersion: '0.1.0',
      resolvedVersion: '0.1.0',
      pending: '0.1.0',
      swapAttempted: false,
    })
    writeActivationIntent(userData, {
      targetVersion: '0.1.0', targetIsBuiltin: false, manualRollback: false, intentKind: 'version-switch',
    })
    // The live process is healthy: the resume probe of the OLD authoritative tree
    // is not needed, so any startLocal would be the candidate spawn we must prevent.
    const host = harness(userData, { localProcessAlive: true })
    const result = await host.run()
    assert.ok(result !== null)
    assert.equal(result.applyOutcome?.status, 'failed')
    assert.equal(result.applyOutcome?.failureKind, 'target-invalid')
    assert.match(result.applyOutcome?.error ?? '', /低于兼容下限/)
    assert.equal(host.startCalls(), 0, 'the below-floor pending target never reaches spawn')
    assert.equal(host.state.transactionWorkspace, null)
  } finally {
    if (previousEnv === undefined) delete process.env.DSH_CHAMBER_DSH_PATH
    else process.env.DSH_CHAMBER_DSH_PATH = previousEnv
    rmSync(userData, { recursive: true, force: true })
  }
})

test('M02 T10a: an unreadable DSH_CHAMBER_DSH_PATH version warns but keeps the developer flow', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'dsh-host-env-'))
  const envTree = mkdtempSync(join(tmpdir(), 'dsh-host-env-tree-'))
  const previousEnv = process.env.DSH_CHAMBER_DSH_PATH
  const warnings: string[] = []
  const previousWarn = console.warn
  try {
    process.env.DSH_CHAMBER_DSH_PATH = envTree
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    const host = harness(userData, { envOverrideActive: true })
    await host.run()
    assert.equal(host.startCalls(), 1, 'the unreadable env tree is still spawned (desktop warn-pass asymmetry)')
    assert.ok(
      warnings.some(line => /compatibility floor not enforced/.test(line)),
      'the bypass is loud, never silent: ' + warnings.join(' | '),
    )
    // The floor did not block: the post-spawn probe failure is the blocked arm.
    assert.equal(host.state.startBlocked, true)
    assert.match(host.state.startBlockedReason, /env runtime compatibility probes failed/)
  } finally {
    console.warn = previousWarn
    if (previousEnv === undefined) delete process.env.DSH_CHAMBER_DSH_PATH
    else process.env.DSH_CHAMBER_DSH_PATH = previousEnv
    rmSync(userData, { recursive: true, force: true })
    rmSync(envTree, { recursive: true, force: true })
  }
})

/** Valid runtime tree fixture (the shared dsh-runtime tree contract: exact dsh pin,
 *  platform match and hashed critical files). */
function makeValidTree(userData: string, version: string): void {
  const root = join(userData, 'dsh-runtime', version)
  const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(join(dshDir, 'lib'), { recursive: true })
  writeFileSync(join(dshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }))
  writeFileSync(join(dshDir, 'lib', 'bin.js'), '#!/usr/bin/env node\nconsole.log("hi")\n')
  const criticalFiles: Record<string, string> = {}
  for (const rel of ['node_modules/@deepseek-ai/dsh/package.json', 'node_modules/@deepseek-ai/dsh/lib/bin.js']) {
    criticalFiles[rel] = `sha256-${createHash('sha256').update(readFileSync(join(root, rel))).digest('base64')}`
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'runtime-tree',
    version,
    dependencies: { '@deepseek-ai/dsh': version },
    dsh: { platform: `${process.platform}-${process.arch}`, criticalFiles },
  }))
}

test('M02 T10a2: an env tree declaring a non-exact dsh version (workspace:*) warns and keeps the developer flow', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'dsh-host-env-exact-'))
  const envTree = mkdtempSync(join(tmpdir(), 'dsh-host-env-exact-tree-'))
  const previousEnv = process.env.DSH_CHAMBER_DSH_PATH
  const warnings: string[] = []
  const previousWarn = console.warn
  try {
    // A workspace dev tree declares the dependency as workspace:*: not exact semver, so
    // the floor cannot be evaluated — the env override must warn-pass, never throw.
    writeFileSync(join(envTree, 'package.json'), JSON.stringify({
      name: 'env-dev-tree', dependencies: { '@deepseek-ai/dsh': 'workspace:*' },
    }))
    process.env.DSH_CHAMBER_DSH_PATH = envTree
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    const host = harness(userData, { envOverrideActive: true })
    await host.run()
    assert.equal(host.startCalls(), 1, 'a non-exact env declaration is a warn-pass, never a floor throw')
    assert.ok(
      warnings.some(line => /compatibility floor not enforced/.test(line)),
      'the bypass is loud, never silent: ' + warnings.join(' | '),
    )
    // The floor did not block: the post-spawn probe failure is the blocked arm.
    assert.equal(host.state.startBlocked, true)
    assert.match(host.state.startBlockedReason, /env runtime compatibility probes failed/)
  } finally {
    console.warn = previousWarn
    if (previousEnv === undefined) delete process.env.DSH_CHAMBER_DSH_PATH
    else process.env.DSH_CHAMBER_DSH_PATH = previousEnv
    rmSync(userData, { recursive: true, force: true })
    rmSync(envTree, { recursive: true, force: true })
  }
})

test('M02 T10b2: a managed builtin tree without a readable dsh version is refused before spawn', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'dsh-host-managed-unreadable-'))
  const builtinTree = mkdtempSync(join(tmpdir(), 'dsh-host-managed-unreadable-tree-'))
  const previousEnv = process.env.DSH_CHAMBER_DSH_PATH
  delete process.env.DSH_CHAMBER_DSH_PATH
  try {
    // The managed builtin workspace exists but has no readable package.json version:
    // managed trees fail closed (the env override above is the ONLY warn-pass arm).
    const host = harness(userData, { builtinDshWorkspace: builtinTree })
    const result = await host.run()
    assert.ok(result !== null)
    assert.equal(host.startCalls(), 0, 'a managed tree without a readable exact version must never spawn')
    assert.equal(host.state.startBlocked, true)
    assert.match(host.state.startBlockedReason, /no readable exact dsh version/)
  } finally {
    if (previousEnv === undefined) delete process.env.DSH_CHAMBER_DSH_PATH
    else process.env.DSH_CHAMBER_DSH_PATH = previousEnv
    rmSync(userData, { recursive: true, force: true })
    rmSync(builtinTree, { recursive: true, force: true })
  }
})

test('M02 T10c: a readable managed current tree below the builtin floor is refused at the spawn seam', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'dsh-host-managed-floor-'))
  const previousEnv = process.env.DSH_CHAMBER_DSH_PATH
  delete process.env.DSH_CHAMBER_DSH_PATH
  try {
    // The pointer names a VALID 0.1.0 tree while this shell ships 0.2.0: the spawn seam
    // (not the apply-phase pending gate) must refuse it with zero startLocal calls.
    makeValidTree(userData, '0.1.0')
    writeCurrentPointer(userData, '0.1.0')
    writeOverride(userData, {
      shellVersion: SHELL_VERSION,
      chosenVersion: '0.1.0',
      resolvedVersion: '0.1.0',
      pending: null,
      swapAttempted: false,
    })
    const host = harness(userData)
    const result = await host.run()
    assert.ok(result !== null)
    assert.equal(host.startCalls(), 0, 'the below-floor managed current tree never reaches spawn')
    assert.equal(host.state.startBlocked, true)
    assert.match(host.state.startBlockedReason, /below the compatibility floor 0\.2\.0/)
  } finally {
    if (previousEnv === undefined) delete process.env.DSH_CHAMBER_DSH_PATH
    else process.env.DSH_CHAMBER_DSH_PATH = previousEnv
    rmSync(userData, { recursive: true, force: true })
  }
})
