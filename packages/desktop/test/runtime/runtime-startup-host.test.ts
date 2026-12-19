/**
 * M02/M07 T10: the desktop runtime start path refuses a below-floor selection
 * before any spawn, and the env asymmetry: an unreadable DSH_CHAMBER_DSH_PATH
 * version warns and keeps the developer flow (the gateway side fails closed —
 * covered by packages/gateway/test/runtime/runtime-floor.test.ts T10b).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { runtimeBootstrapFacts } from '../../runtime-workspace.ts'
import {
  RuntimeOperationFence,
  detectRuntimeMetadataHealth,
  activationJournalPath,
  readActivationJournalState,
  readOverrideState,
  writeActivationJournal,
  snapshotDshHome,
  type RuntimeProbeCall,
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
  startLocalOptions: () => Array<{ fromRuntime?: boolean } | undefined>
  host: ReturnType<typeof createRuntimeStartupHost>
}

/** The minimum host surface: writer fence, lazy plane and a temp userData root.
 *  The probe engine runs for real against the fake port, so the env case observes
 *  an honest post-floor failure (connection refused), never a silent pass. */
function harness(userData: string, options: {
  envOverrideActive?: boolean
  bootstrap?: ReturnType<typeof runtimeBootstrapFacts>
  localProcessAlive?: boolean
  builtinDshWorkspace?: string | null
  writersQuiescent?: boolean | (() => boolean)
  runtimeManagementSupported?: boolean
  runStorePruneIfNeeded?: () => Promise<void>
  fence?: RuntimeOperationFence
  stopLocal?: () => Promise<void>
  runtimeProbeCall?: RuntimeProbeCall
  refreshLocalExposure?: () => void
  detectMetadataHealth?: typeof detectRuntimeMetadataHealth
  writeActivationIntent?: typeof writeActivationIntent
  writeOverride?: typeof writeOverride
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
  const startLocalOptions: Array<{ fromRuntime?: boolean } | undefined> = []
  const plane: RuntimeStartupHostPlane = {
    connectionState: () => 'stopped',
    localWritersQuiescent: () =>
      typeof options.writersQuiescent === 'function'
        ? options.writersQuiescent()
        : options.writersQuiescent !== false,
    localProcessAlive: () => options.localProcessAlive === true,
    localDshPort: () => 17510,
    seededProbeDomains: () => [],
    startLocal: async options => { startCalls += 1; startLocalOptions.push(options) },
    stopLocal: options.stopLocal ?? (async () => {}),
    refreshLocalExposure: options.refreshLocalExposure ?? (() => {}),
  }
  const host = createRuntimeStartupHost({
    logTag: 'runtime-startup-host-test',
    isQuitting: () => false,
    settings: { registryOrigin: 'https://registry.npmjs.org' },
    plane,
    state,
    writerFence: options.fence ?? new RuntimeOperationFence(),
    runtimeBaseDir: userData,
    localDshHome: join(userData, 'dsh-home'),
    builtinDshWorkspace: options.builtinDshWorkspace ?? null,
    shellVersion: SHELL_VERSION,
    ...(options.bootstrap ?? { bundledVersion: BUILTIN_VERSION, runtimeBootstrapFailure: null }),
    envOverrideActive: options.envOverrideActive === true,
    runtimeManagementSupported: options.runtimeManagementSupported ?? true,
    detectMetadataHealth: options.detectMetadataHealth,
    writeActivationIntent: options.writeActivationIntent,
    writeOverride: options.writeOverride,
    pnpmEntry: '/nonexistent/pnpm',
    runtimeNodeExecutor: () => ({ file: process.execPath, args: [], env: {} }),
    runStorePruneIfNeeded: options.runStorePruneIfNeeded ?? (async () => {}),
    runtimeProbeCall: options.runtimeProbeCall,
  })
  return { run: host.runRuntimeStartup, state, startCalls: () => startCalls, startLocalOptions: () => startLocalOptions, host }
}

test('read-only runtime startup probes the bundled host without creating a writable runtime store', async t => {
  const root = mkdtempSync(join(tmpdir(), 'chamber-readonly-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  let prunes = 0
  for (const pass of [true, false]) {
    const h = harness(root, {
      runtimeManagementSupported: false,
      builtinDshWorkspace: builtin,
      runStorePruneIfNeeded: async () => { prunes++ },
      runtimeProbeCall: async (_base, method) => {
        if (method === 'commands/execute') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
        return { result: { value: method === 'settings/describe' ? { namespaces: [], hasDocument: pass } : true } }
      },
    })
    try {
      assert.equal(existsSync(join(root, 'dsh-runtime')), false, 'constructing the startup host creates no runtime metadata')
      await h.host.refreshRuntimeEvidence()
      await h.run()
      assert.equal(h.startCalls(), 1)
      assert.equal(h.host.canExposeLocal(), pass, h.state.startBlockedReason)
      assert.equal(h.host.runtimeInstance.getState().managementSupported, false)
      assert.equal(existsSync(join(root, 'dsh-runtime')), false)
      assert.equal(prunes, 0)
      assert.deepEqual(h.startLocalOptions(), [{ fromRuntime: true }], 'internal runtime starts bypass the public ensure path')
    } finally {
      h.host.dispose()
    }
  }
})

test('A6/A8: read-only runtime management preserves corrupt failure evidence; managed mode quarantines it', async t => {
  for (const readOnly of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'dsh-a8-failure-ledger-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const failures = join(root, 'dsh-runtime', 'failures')
    mkdirSync(failures, { recursive: true })
    const record = join(failures, '1.0.0.json')
    writeFileSync(record, '{ broken')
    const h = harness(root, { runtimeManagementSupported: !readOnly })
    try {
      await h.host.refreshRuntimeEvidence()
      if (readOnly) {
        assert.equal(readFileSync(record, 'utf8'), '{ broken', 'read-only management leaves the bytes in place')
        assert.equal(existsSync(record + '.corrupt'), false, 'read-only management never quarantines evidence')
      } else {
        assert.equal(existsSync(record), false, 'managed mode moves corrupt evidence aside')
        assert.equal(readFileSync(record + '.corrupt', 'utf8'), '{ broken', 'quarantine preserves the original bytes')
      }
    } finally {
      h.host.dispose()
    }
  }
})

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


test('restart exhaustion releases only its own gate for a safe builtin selection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-exhausted-builtin-'))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  const h = harness(root, { builtinDshWorkspace: builtin })
  try {
    h.host.setRuntimeGate(false)
    await h.host.runRestartExhaustedRollback()
    assert.deepEqual(h.host.canStartLocal(), { ok: true })
    h.host.setRuntimeGate(true, 'earlier failure')
    await h.host.runRestartExhaustedRollback()
    assert.deepEqual(h.host.canStartLocal(), {
      ok: false,
      reason: 'earlier failure',
      cause: 'runtime-gate',
      retryable: false,
    })
  } finally { h.host.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('restart exhaustion preserves a writer-quiescence failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-exhausted-writer-'))
  const h = harness(root, { writersQuiescent: false })
  try {
    await h.host.runRestartExhaustedRollback()
    const gate = h.host.canStartLocal()
    assert.equal(gate.ok, false)
    if (!gate.ok) assert.match(gate.reason, /writer ownership/)
  } finally { h.host.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('public startLocal starts one builtin instance after restart exhaustion', async () => {
  const { createControlPlane } = await import('../../../control-plane/src/index.ts')
  const root = mkdtempSync(join(tmpdir(), 'dsh-exhausted-public-'))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  const h = harness(root, { builtinDshWorkspace: builtin })
  let spawns = 0
  const plane = createControlPlane({
    port: 0, stateDir: join(root, 'plane'),
    logger: { log() {}, warn() {}, error() {} },
    getDshWorkspacePath: () => builtin,
    canStartLocal: h.host.canStartLocal,
    localConnectionDeps: {
      spawnDsh: async () => {
        spawns += 1
        return { child: { on() {}, exitCode: null }, port: 17510, stop: async () => {} }
      },
      probeHostIdentity: async () => true,
    },
  })
  try {
    await plane.start()
    h.host.runtimeInstance.setLifecycle({ runtimeBlocked: false, runtimeBlockedReason: null })
    mkdirSync(join(root, 'dsh-runtime'), { recursive: true })
    writeFileSync(activationJournalPath(root), '{broken')
    await h.host.runRestartExhaustedRollback()
    await assert.rejects(plane.startLocal(), /journal is corrupt/)
    assert.equal(spawns, 0)
    rmSync(activationJournalPath(root))
    h.host.setRuntimeGate(false)
    h.host.runtimeInstance.setLifecycle({ runtimeBlocked: false, runtimeBlockedReason: null })
    await h.host.runRestartExhaustedRollback()
    await plane.startLocal()
    await plane.startLocal()
    assert.equal(spawns, 1)
  } finally {
    h.host.dispose()
    await plane.stop()
    rmSync(root, { recursive: true, force: true })
  }
})


test('restart exhaustion refuses a corrupt activation journal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-exhausted-corrupt-'))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  mkdirSync(join(root, 'dsh-runtime'), { recursive: true })
  writeFileSync(activationJournalPath(root), '{broken')
  const h = harness(root, { builtinDshWorkspace: builtin })
  try {
    h.host.runtimeInstance.setLifecycle({ runtimeBlocked: false, runtimeBlockedReason: null })
    await h.host.runRestartExhaustedRollback()
    const gate = h.host.canStartLocal()
    assert.equal(gate.ok, false)
    if (!gate.ok) assert.match(gate.reason, /journal is corrupt/)
  } finally { h.host.dispose(); rmSync(root, { recursive: true, force: true }) }
})


test('user rollback rereads the journal under the shared fence and merges duplicate exhaustion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-exhausted-user-'))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  makeValidTree(root, '0.3.0')
  mkdirSync(join(root, 'dsh-runtime', 'snapshots', '0.2.0-1700000000000'), { recursive: true })
  writeOverride(root, { shellVersion: SHELL_VERSION, chosenVersion: '0.3.0', resolvedVersion: '0.3.0', pending: null, swapAttempted: false })
  writeCurrentPointer(root, '0.3.0')
  const fence = new RuntimeOperationFence()
  const held = fence.tryAcquire('test:writer')!
  let releaseStop!: () => void
  let reachedStop!: () => void
  const atStop = new Promise<void>(resolve => { reachedStop = resolve })
  const waitStop = new Promise<void>(resolve => { releaseStop = resolve })
  const h = harness(root, { builtinDshWorkspace: builtin, fence, stopLocal: async () => { reachedStop(); await waitStop } })
  const nextIntent = { targetVersion: '0.4.0', targetIsBuiltin: false, manualRollback: false, intentKind: 'version-switch' as const }
  try {
    h.host.runtimeInstance.setLifecycle({ runtimeBlocked: false, runtimeBlockedReason: null })
    const first = h.host.runRestartExhaustedRollback()
    assert.ok(first)
    assert.equal(h.host.runRestartExhaustedRollback(), null, 'duplicate event joins the existing transaction slot')
    assert.equal(h.host.canStartLocal().ok, false)
    writeActivationJournal(root, {
      schemaVersion: 1, phase: 'applied-monitoring', targetVersion: '0.3.0', targetIsBuiltin: false,
      manualRollback: false, intentKind: 'version-switch', sourceVersion: BUILTIN_VERSION, sourceIsBuiltin: true,
      sourceWasKnownGood: true, knownGoodVersion: null, preSwapSnapshotName: '0.2.0-1700000000000',
      manualDataSnapshotName: null, preRollbackStashName: null, rollbackTarget: null, nextIntent,
      startedAt: '2026-08-23T09:00:00.000Z', updatedAt: '2026-08-23T09:01:00.000Z',
    })
    held.release()
    const outcome = await Promise.race([atStop.then(() => 'stop'), first.then(value => JSON.stringify(value))])
    assert.equal(outcome, 'stop')
    const journal = readActivationJournalState(root)
    assert.equal(journal.kind, 'valid')
    if (journal.kind === 'valid') {
      assert.equal(journal.journal.phase, 'rollback-needed')
      assert.deepEqual(journal.journal.nextIntent, nextIntent)
    }
    assert.equal(h.host.canStartLocal().ok, false)
    releaseStop()
    await first
    const after = readActivationJournalState(root)
    assert.equal(after.kind, 'valid')
    if (after.kind === 'valid') assert.deepEqual(after.journal.nextIntent, nextIntent)
  } finally {
    held.release(); releaseStop(); h.host.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('exit aborts an exhausted rollback waiting for the writer fence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-exhausted-cancel-'))
  const fence = new RuntimeOperationFence()
  const held = fence.tryAcquire('test:writer')!
  const h = harness(root, { fence })
  try {
    const operation = h.host.runRestartExhaustedRollback()
    assert.ok(operation)
    h.host.dispose()
    await operation
    assert.equal(readActivationJournalState(root).kind, 'missing')
    assert.equal(h.host.canStartLocal().ok, false)
  } finally {
    held.release()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a valid but mismatched monitoring journal keeps the user runtime blocked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-exhausted-mismatch-'))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  makeValidTree(root, '0.3.0')
  writeOverride(root, { shellVersion: SHELL_VERSION, chosenVersion: '0.3.0', resolvedVersion: '0.3.0', pending: null, swapAttempted: false })
  writeCurrentPointer(root, '0.3.0')
  writeActivationJournal(root, {
    schemaVersion: 1, phase: 'applied-monitoring', targetVersion: '0.4.0', targetIsBuiltin: false,
    manualRollback: false, intentKind: 'version-switch', sourceVersion: BUILTIN_VERSION, sourceIsBuiltin: true,
    sourceWasKnownGood: true, knownGoodVersion: null, preSwapSnapshotName: '0.2.0-1700000000000',
    manualDataSnapshotName: null, preRollbackStashName: null, rollbackTarget: null, nextIntent: null,
    startedAt: '2026-08-23T09:00:00.000Z', updatedAt: '2026-08-23T09:01:00.000Z',
  })
  const h = harness(root, { builtinDshWorkspace: builtin })
  try {
    h.host.runtimeInstance.setLifecycle({ runtimeBlocked: false, runtimeBlockedReason: null })
    await h.host.runRestartExhaustedRollback()
    const admission = h.host.canStartLocal()
    assert.equal(admission.ok, false)
    if (!admission.ok) assert.match(admission.reason, /journal-target-mismatch/)
    assert.equal(h.startCalls(), 0)
  } finally { h.host.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('exposure reads the latest notified runtime state without a filesystem projection per request', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-exposure-cache-'))
  const h = harness(root)
  try {
    const original = h.host.runtimeInstance.getState.bind(h.host.runtimeInstance)
    let projections = 0
    h.host.runtimeInstance.getState = () => { projections += 1; return original() }
    for (let i = 0; i < 100; i += 1) assert.equal(h.host.canExposeLocal(), true)
    assert.equal(projections, 0)
    h.host.setRuntimeGate(true, 'blocked')
    assert.equal(h.host.canExposeLocal(), false)
    h.host.setRuntimeGate(false)
    assert.equal(h.host.canExposeLocal(), true)
    assert.ok(projections > 0, 'controller changes still publish authoritative state')
  } finally { h.host.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test('runtime exposure publishes when the last startup block clears', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-exposure-publish-'))
  const published: boolean[] = []
  const h = harness(root, {
    refreshLocalExposure: () => { published.push(h.host.canExposeLocal()) },
  })
  try {
    h.host.setRuntimeGate(true, 'first block')
    assert.equal(published.at(-1), false)
    h.host.setRuntimeGate(false)
    assert.equal(published.at(-1), true, 'clearing the single startup gate opens exposure')

    const readyPublications = published.length
    h.host.runtimeInstance.setLifecycle({ error: 'runtime diagnostic changed' })
    assert.equal(published.length, readyPublications, 'unrelated runtime changes leave exposure alone')

    h.host.setRuntimeGate(true, 'blocked')
    assert.equal(published.at(-1), false, 'existing health subscribers must also see the closed gate')

    h.host.setRuntimeGate(false)
    assert.equal(published.at(-1), true)
  } finally { h.host.dispose(); rmSync(root, { recursive: true, force: true }) }
})


test('successful user rollback keeps a prior block and preserves the deferred intent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-rollback-success-'))
  const builtin = join(root, 'builtin')
  const home = join(root, 'dsh-home')
  mkdirSync(builtin)
  mkdirSync(home)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  writeFileSync(join(home, 'settings.yaml'), 'before: true\n')
  const snapshot = await snapshotDshHome(root, home, BUILTIN_VERSION)
  makeValidTree(root, '0.3.0')
  writeOverride(root, { shellVersion: SHELL_VERSION, chosenVersion: '0.3.0', resolvedVersion: '0.3.0', pending: '0.4.0', swapAttempted: false })
  writeCurrentPointer(root, '0.3.0')
  const nextIntent = { targetVersion: '0.4.0', targetIsBuiltin: false, manualRollback: false, intentKind: 'version-switch' as const }
  writeActivationJournal(root, {
    schemaVersion: 1, phase: 'applied-monitoring', targetVersion: '0.3.0', targetIsBuiltin: false,
    manualRollback: false, intentKind: 'version-switch', sourceVersion: BUILTIN_VERSION, sourceIsBuiltin: true,
    sourceWasKnownGood: true, knownGoodVersion: null, preSwapSnapshotName: basename(snapshot),
    manualDataSnapshotName: null, preRollbackStashName: null, rollbackTarget: null, nextIntent,
    startedAt: '2026-08-23T09:00:00.000Z', updatedAt: '2026-08-23T09:01:00.000Z',
  })
  const runtimeProbeCall: RuntimeProbeCall = async (_base, method) => {
    if (method === 'commands/execute') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    return { result: { value: method === 'settings/describe' ? { namespaces: [], hasDocument: true } : true } }
  }
  const h = harness(root, { builtinDshWorkspace: builtin, runtimeProbeCall })
  const exposures: boolean[] = []
  const unsubscribe = h.host.runtimeInstance.onChanged(() => { exposures.push(h.host.canExposeLocal()) })
  try {
    h.host.setRuntimeGate(true, 'earlier independent block')
    const result = await h.host.runRestartExhaustedRollback()
    assert.equal(result?.applyOutcome?.status, 'rolled-back', JSON.stringify(result))
    assert.ok(exposures.length > 0)
    assert.ok(exposures.every(value => !value), 'no emitted state may expose the host')
    assert.deepEqual(h.host.canStartLocal(), {
      ok: false,
      reason: 'earlier independent block',
      cause: 'runtime-gate',
      retryable: false,
    })
    const journal = readActivationJournalState(root)
    assert.equal(journal.kind, 'valid')
    if (journal.kind === 'valid') assert.equal(journal.journal.targetVersion, nextIntent.targetVersion)
  } finally {
    unsubscribe(); h.host.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

test('successful rollback does not overwrite a newer independent block', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-rollback-success-'))
  const builtin = join(root, 'builtin')
  const home = join(root, 'dsh-home')
  mkdirSync(builtin)
  mkdirSync(home)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  writeFileSync(join(home, 'settings.yaml'), 'before: true\n')
  const snapshot = await snapshotDshHome(root, home, BUILTIN_VERSION)
  makeValidTree(root, '0.3.0')
  writeOverride(root, { shellVersion: SHELL_VERSION, chosenVersion: '0.3.0', resolvedVersion: '0.3.0', pending: '0.4.0', swapAttempted: false })
  writeCurrentPointer(root, '0.3.0')
  const nextIntent = { targetVersion: '0.4.0', targetIsBuiltin: false, manualRollback: false, intentKind: 'version-switch' as const }
  writeActivationJournal(root, {
    schemaVersion: 1, phase: 'applied-monitoring', targetVersion: '0.3.0', targetIsBuiltin: false,
    manualRollback: false, intentKind: 'version-switch', sourceVersion: BUILTIN_VERSION, sourceIsBuiltin: true,
    sourceWasKnownGood: true, knownGoodVersion: null, preSwapSnapshotName: basename(snapshot),
    manualDataSnapshotName: null, preRollbackStashName: null, rollbackTarget: null, nextIntent,
    startedAt: '2026-08-23T09:00:00.000Z', updatedAt: '2026-08-23T09:01:00.000Z',
  })
  const runtimeProbeCall: RuntimeProbeCall = async (_base, method) => {
    if (method === 'commands/execute') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    return { result: { value: method === 'settings/describe' ? { namespaces: [], hasDocument: true } : true } }
  }
  const h = harness(root, { builtinDshWorkspace: builtin, runtimeProbeCall })
  const exposures: boolean[] = []
  let newerSet = false
  const unsubscribe = h.host.runtimeInstance.onChanged(state => {
    exposures.push(h.host.canExposeLocal())
    if (!newerSet && state.phase === 'applying') { newerSet = true; h.host.setRuntimeGate(true, 'newer independent block') }
  })
  try {
    h.host.setRuntimeGate(true, 'earlier independent block')
    const result = await h.host.runRestartExhaustedRollback()
    assert.equal(result?.applyOutcome?.status, 'rolled-back', JSON.stringify(result))
    assert.ok(exposures.length > 0)
    assert.ok(exposures.every(value => !value), 'no emitted state may expose the host')
    assert.deepEqual(h.host.canStartLocal(), {
      ok: false,
      reason: 'newer independent block',
      cause: 'runtime-gate',
      retryable: false,
    })
    const journal = readActivationJournalState(root)
    assert.equal(journal.kind, 'valid')
    if (journal.kind === 'valid') assert.equal(journal.journal.targetVersion, nextIntent.targetVersion)
  } finally {
    unsubscribe(); h.host.dispose(); rmSync(root, { recursive: true, force: true })
  }
})

test('G-01: a writer-quiescence block reopens through applying and clears after recovery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-reentry-writer-'))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  let quiescent = false
  const runtimeProbeCall: RuntimeProbeCall = async (_base, method) => {
    if (method === 'commands/execute') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    return { result: { value: method === 'settings/describe' ? { namespaces: [], hasDocument: true } : true } }
  }
  const h = harness(root, {
    builtinDshWorkspace: builtin,
    writersQuiescent: () => quiescent,
    runtimeProbeCall,
  })
  try {
    await h.host.refreshRuntimeEvidence()
    await h.run()
    assert.equal(h.startCalls(), 0, 'an unproven writer blocks before any spawn')
    assert.equal(h.host.runtimeInstance.getState().phase, 'failed')
    assert.equal(h.host.runtimeInstance.getState().runtimeBlocked, true)
    const blocked = h.host.canStartLocal()
    assert.equal(blocked.ok, false)
    if (!blocked.ok) {
      assert.equal(blocked.cause, 'writer-quiescence')
      assert.equal(blocked.retryable, true)
    }
    assert.equal(h.host.canExposeLocal(), false)

    quiescent = true
    await h.host.startupGate.ensureStartupReady()
    assert.equal(h.startCalls(), 1, 'the writer-fenced retry spawns exactly once')
    assert.equal(h.host.runtimeInstance.getState().phase, 'idle', 'failed reopened through applying to idle')
    assert.equal(h.host.runtimeInstance.getState().runtimeBlocked, false)
    assert.equal(h.host.canStartLocal().ok, true)
    assert.equal(h.host.canExposeLocal(), true)
    assert.equal(h.state.startBlockedReason, '', 'no stale blocked reason remains')
  } finally {
    h.host.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('G-02: shell-version mismatch writes the invalidation transaction inside the startup transaction', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-shell-invalidation-'))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  const runtimeProbeCall: RuntimeProbeCall = async (_base, method) => {
    if (method === 'commands/execute') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    return { result: { value: method === 'settings/describe' ? { namespaces: [], hasDocument: true } : true } }
  }
  try {
    makeValidTree(root, '0.3.0')
    writeOverride(root, {
      shellVersion: '0.1.0', // stale shell version → shell-invalidation fallback
      chosenVersion: '0.3.0',
      resolvedVersion: '0.3.0',
      pending: null,
      swapAttempted: false,
    })
    writeCurrentPointer(root, '0.3.0')
    const h = harness(root, { builtinDshWorkspace: builtin, runtimeProbeCall })
    const applyingTargets: Array<string | null | undefined> = []
    const unsubscribe = h.host.runtimeInstance.onChanged(state => {
      if (state.phase === 'applying') applyingTargets.push(state.targetVersion)
    })
    try {
      await h.host.refreshRuntimeEvidence()
      const result = await h.run()
      assert.ok(result !== null)
      const override = readOverrideState(root)
      assert.equal(override.kind, 'valid')
      if (override.kind === 'valid') {
        assert.notEqual(override.record.invalidatedAt ?? null, null, 'the transaction persisted override invalidation')
      }
      assert.equal(result.applyOutcome?.status, 'applied')
      assert.ok(applyingTargets.includes(BUILTIN_VERSION), 'intentBefore is visible after writing: the applying projection targets the builtin shell-invalidation intent')
      assert.ok(['rollback', 'idle'].includes(h.host.runtimeInstance.getState().phase), 'shell-invalidation fallback is projected through the legal applying edge')
      // Let the scheduled background snapshot maintenance release the shared writer fence.
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(
        h.host.canStartLocal().ok,
        true,
        JSON.stringify({ gate: h.host.canStartLocal(), state: h.host.runtimeInstance.getState(), hostState: h.state }),
      )
    } finally {
      unsubscribe()
      h.host.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('G-07: startup blocks classify writer vs probe/metadata causes and retryability', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-block-cause-'))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  const h = harness(root, { builtinDshWorkspace: builtin, writersQuiescent: false })
  try {
    await h.run()
    assert.deepEqual(h.host.startupGate.projection().blocked, true)
    assert.equal(h.host.startupGate.projection().cause, 'writer-quiescence')
    assert.equal(h.host.startupGate.projection().retryable, true)
  } finally {
    h.host.dispose()
  }
  const root2 = mkdtempSync(join(tmpdir(), 'dsh-block-cause-meta-'))
  try {
    mkdirSync(join(root2, 'dsh-runtime'), { recursive: true })
    writeFileSync(activationJournalPath(root2), '{broken')
    const h2 = harness(root2)
    try {
      await h2.run()
      assert.equal(h2.host.startupGate.projection().blocked, true)
      assert.equal(h2.host.startupGate.projection().cause, 'metadata')
      assert.equal(h2.host.startupGate.projection().retryable, false)
      assert.equal(h2.host.canStartLocal().ok, false)
      const gate = h2.host.canStartLocal()
      if (!gate.ok) assert.equal(gate.cause, 'metadata')
    } finally {
      h2.host.dispose()
    }
  } finally {
    rmSync(root2, { recursive: true, force: true })
  }
  rmSync(root, { recursive: true, force: true })
})
test('G-02: a transient metadata probe error blocks retryably and recovers on the next startup attempt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-g02-probe-recover-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  let probes = 0
  const realHealth = detectRuntimeMetadataHealth
  const runtimeProbeCall: RuntimeProbeCall = async (_base, method) => {
    if (method === 'commands/execute') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    return { result: { value: method === 'settings/describe' ? { namespaces: [], hasDocument: true } : true } }
  }
  const h = harness(root, {
    builtinDshWorkspace: builtin,
    runtimeProbeCall,
    detectMetadataHealth: (...args) => {
      probes += 1
      if (probes === 1) throw Object.assign(new Error('transient EIO'), { code: 'EIO' })
      return realHealth(...args)
    },
  })
  try {
    await h.run()
    const blocked = h.host.startupGate.projection()
    assert.equal(blocked.blocked, true)
    assert.equal(blocked.cause, 'runtime-gate', 'a transient metadata probe error must be auto-retryable, not a metadata dead end')
    assert.equal(blocked.retryable, true)
    assert.equal(h.startCalls(), 0)
    await h.host.startupGate.ensureStartupReady()
    assert.equal(h.host.startupGate.projection().blocked, false, 'the retry clears the gate')
    assert.equal(h.startCalls(), 1)
  } finally {
    h.host.dispose()
  }
})

test('G-02: a failed shell-invalidation write retries and invalidates the override exactly once', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-g02-write-retry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  const runtimeProbeCall: RuntimeProbeCall = async (_base, method) => {
    if (method === 'commands/execute') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    return { result: { value: method === 'settings/describe' ? { namespaces: [], hasDocument: true } : true } }
  }
  makeValidTree(root, '0.3.0')
  writeOverride(root, { shellVersion: '0.1.0', chosenVersion: '0.3.0', resolvedVersion: '0.3.0', pending: null, swapAttempted: false })
  writeCurrentPointer(root, '0.3.0')
  let intentWrites = 0
  let overrideWrites = 0
  const h = harness(root, {
    builtinDshWorkspace: builtin,
    runtimeProbeCall,
    writeActivationIntent: (base, input) => {
      intentWrites += 1
      if (intentWrites === 1) throw new Error('transient write failure')
      return writeActivationIntent(base, input)
    },
    writeOverride: (base, record) => {
      overrideWrites += 1
      writeOverride(base, record)
    },
  })
  try {
    await h.run()
    const blocked = h.host.startupGate.projection()
    assert.equal(blocked.blocked, true)
    assert.equal(blocked.cause, 'runtime-gate')
    assert.equal(blocked.retryable, true)
    assert.equal(intentWrites, 1)
    assert.equal(overrideWrites, 0, 'the invalidation override is not written before the intent succeeds')
    await h.host.startupGate.ensureStartupReady()
    assert.equal(h.host.startupGate.projection().blocked, false)
    assert.equal(intentWrites, 2)
    assert.ok(overrideWrites >= 1, 'the retried transaction persists its override invalidation')
    const override = readOverrideState(root)
    assert.equal(override.kind, 'valid')
    if (override.kind === 'valid') assert.notEqual(override.record.invalidatedAt ?? null, null)
  } finally {
    h.host.dispose()
  }
})

test('G-02: an already-invalidated override writes only the intent and never repeats the invalidation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-g02-invalidated-once-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const builtin = join(root, 'builtin')
  mkdirSync(builtin)
  writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  const runtimeProbeCall: RuntimeProbeCall = async (_base, method) => {
    if (method === 'commands/execute') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    return { result: { value: method === 'settings/describe' ? { namespaces: [], hasDocument: true } : true } }
  }
  makeValidTree(root, '0.3.0')
  writeOverride(root, {
    shellVersion: '0.1.0', chosenVersion: '0.3.0', resolvedVersion: '0.3.0', pending: null, swapAttempted: false,
    invalidatedAt: '2026-12-19T00:00:00.000Z',
  })
  writeCurrentPointer(root, '0.3.0')
  const overrideRecords: Array<{ invalidatedAt?: string | null }> = []
  const h = harness(root, {
    builtinDshWorkspace: builtin,
    runtimeProbeCall,
    writeOverride: (base, record) => { overrideRecords.push(record); writeOverride(base, record) },
  })
  try {
    await h.run()
    assert.ok(overrideRecords.every(record => record.invalidatedAt === '2026-12-19T00:00:00.000Z'), 'non-null invalidatedAt is preserved; the shell-invalidation branch never re-invalidates')
    const finalOverride = readOverrideState(root)
    assert.equal(finalOverride.kind, 'valid')
    if (finalOverride.kind === 'valid') assert.equal(finalOverride.record.invalidatedAt, '2026-12-19T00:00:00.000Z')
  } finally {
    h.host.dispose()
  }
})

const successfulProbe: RuntimeProbeCall = async (_base, method) => {
  if (method === 'commands/execute') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
  return { result: { value: method === 'settings/describe' ? { namespaces: [], hasDocument: true } : true } }
}

test('an explicit dev workspace works without a prepared builtin, preserving packaged and exact floors', async t => {
  const root = mkdtempSync(join(tmpdir(), 'chamber-dev-floor-'))
  const previous = process.env.DSH_CHAMBER_DSH_PATH
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_CHAMBER_DSH_PATH
    else process.env.DSH_CHAMBER_DSH_PATH = previous
    rmSync(root, { recursive: true, force: true })
  })
  const builtin = join(root, 'builtin')
  const env = join(root, 'env')
  for (const dir of [builtin, env]) mkdirSync(dir)
  writeFileSync(join(env, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
  process.env.DSH_CHAMBER_DSH_PATH = env
  for (const declared of [null, 'workspace:*', 42, '0.3.0']) {
    if (declared !== null) {
      writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': declared } }))
    }
    const validFloor = declared === '0.3.0'
    const bootstrap = runtimeBootstrapFacts(builtin, true, false)
    assert.equal(bootstrap.bundledVersion, validFloor ? declared : null)
    assert.equal(bootstrap.runtimeBootstrapFailure, null)
    assert.equal(runtimeBootstrapFacts(builtin, true, true).runtimeBootstrapFailure === null, validFloor)
    assert.equal(runtimeBootstrapFacts(builtin, false, false).runtimeBootstrapFailure === null, validFloor)
    for (const runtimeManagementSupported of [false, true]) {
      const h = harness(root, {
        builtinDshWorkspace: builtin, envOverrideActive: true, runtimeManagementSupported,
        bootstrap, runtimeProbeCall: successfulProbe,
      })
      try {
        await h.run()
        assert.equal(h.startCalls(), validFloor ? 0 : 1, 'a known higher floor still refuses this env tree')
        assert.equal(h.host.canExposeLocal(), !validFloor, h.state.startBlockedReason)
      } finally { h.host.dispose() }
    }
  }
})

for (const mode of ['read-only', 'managed', 'env'] as const) {
  test(mode + ' startup replaces a half restore after the marker is successfully resumed', async t => {
    const root = mkdtempSync(join(tmpdir(), 'chamber-resume-'))
    const previous = process.env.DSH_CHAMBER_DSH_PATH
    t.after(() => {
      if (previous === undefined) delete process.env.DSH_CHAMBER_DSH_PATH
      else process.env.DSH_CHAMBER_DSH_PATH = previous
      rmSync(root, { recursive: true, force: true })
    })
    const dshHome = join(root, 'dsh-home')
    const stagingPath = join(root, '.dsh-home.restore-test')
    const snapshotPath = join(root, 'dsh-runtime', 'snapshots', '1.0.0-123')
    const builtin = join(root, 'builtin')
    for (const dir of [dshHome, stagingPath, snapshotPath, builtin]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(builtin, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh': BUILTIN_VERSION } }))
    if (mode === 'env') process.env.DSH_CHAMBER_DSH_PATH = builtin
    else delete process.env.DSH_CHAMBER_DSH_PATH
    const marker = join(root, 'dsh-runtime', 'restore-in-progress')
    writeFileSync(marker, JSON.stringify({
      schemaVersion: 1, phase: 'publishing', snapshotPath, dshHome, stagingPath,
      backupPath: dshHome + '.old', hadDshHome: false, startedAt: 1, updatedAt: 1,
    }))
    const h = harness(root, {
      builtinDshWorkspace: builtin, envOverrideActive: mode === 'env',
      runtimeManagementSupported: mode !== 'read-only', runtimeProbeCall: successfulProbe,
    })
    try {
      await h.run()
      assert.equal(h.host.runtimeInstance.getState().restoreOutcome, 'half')
      assert.equal(h.host.runtimeInstance.getState().canRetryRestore, true)
      assert.equal(h.startCalls(), 0)
      renameSync(dshHome, dshHome + '.conflict')
      await h.run()
      const state = h.host.runtimeInstance.getState()
      assert.equal(existsSync(marker), false)
      assert.equal(state.phase, 'idle', h.state.startBlockedReason)
      assert.equal(state.restoreOutcome, 'complete')
      assert.equal(state.canRetryRestore, false)
      assert.equal(state.runtimeBlocked, false)
      assert.equal(h.startCalls(), 1)
    } finally { h.host.dispose() }
  })
}
