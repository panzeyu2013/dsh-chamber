/**
 * M02/M07 T13: gateway compatibility floor (design 18 §3.4) — the floor is the
 * shipped package.json#dshAnchorVersion. Covered here: the normal-boot gate before
 * the first startLocal (old override pointer / old builtin anchor / unreadable
 * selection), select refusal before no-op/install, and the fail-closed env override.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createGateway } from '../../src/index.ts'
import { createGatewayRuntimeManager } from '../../src/runtime-manager.ts'
import {
  readActivationJournalState,
  readOverrideState,
  snapshotDshHome,
  writeActivationJournal,
  writeCurrentPointer,
} from '@dsh-chamber/dsh-runtime'
import {
  config,
  fakePlane,
  makeValidTree,
  answerProbe,
  probeResultsFor,
  readOverrideRow,
  runtimeManager,
  silentLogger,
  writeDshHome,
  writeOverrideRow,
} from '../support/runtime-routes-harness.ts'

const proxyStub = { async handleHttp() {}, async handleUpgrade() {}, closeAllStreams() {} }

/** Boot one gateway over a logging plane: the real runtime manager drives the
 *  state dir, so the composition boundary proves whether startLocal was reached. */
async function bootGateway(
  cfg: ReturnType<typeof config>,
  order: string[],
): Promise<{ errors: string[]; stop: () => Promise<void> }> {
  const errors: string[] = []
  const state = { connectionState: 'stopped' }
  const plane = fakePlane({
    startLocal: async () => { order.push('local:start'); state.connectionState = 'ready' },
    stopLocal: async () => { order.push('local:stop'); state.connectionState = 'stopped' },
  })
  const gateway = createGateway({
    config: cfg,
    logger: { ...silentLogger, error: (line: string) => errors.push(line) },
    deps: {
      createPlane: (() => plane) as never,
      createProxy: (() => proxyStub) as never,
    },
  })
  await gateway.start()
  return { errors, stop: async () => { await gateway.stop() } }
}

test('T13a: a current pointer below the shipped anchor floor blocks boot — startLocal is never called', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gw-floor-pointer-'))
  try {
    // A valid, active override selection at a below-floor version: the normal boot
    // path (no pending) would otherwise pass the shared core straight through.
    makeValidTree(stateDir, '0.1.0')
    writeCurrentPointer(stateDir, '0.1.0')
    writeOverrideRow(stateDir, { chosenVersion: '0.1.0', pending: null })
    const order: string[] = []
    const boot = await bootGateway(config(stateDir), order)
    try {
      assert.ok(!order.includes('local:start'), 'a below-floor live selection must never be spawned')
      assert.ok(boot.errors.some(line => /runtime-below-floor/.test(line) && /below the gateway compatibility floor/.test(line)), boot.errors.join(' | '))
    } finally {
      await boot.stop()
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('T13b: an old builtin anchor (--no-dsh-upgrade shape) blocks boot at the shipped floor', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gw-floor-anchor-'))
  const oldAnchor = mkdtempSync(join(tmpdir(), 'gw-floor-old-anchor-'))
  try {
    // The anchor declares 0.2.0 while this gateway ships dshAnchorVersion 0.2.3-alpha.4.
    writeFileSync(join(oldAnchor, 'package.json'), JSON.stringify({
      name: 'old-gateway-anchor', dependencies: { '@deepseek-ai/dsh': '0.2.0' },
    }))
    mkdirSync(join(oldAnchor, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
    writeFileSync(join(oldAnchor, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh', version: '0.2.0',
    }))
    const cfg = config(stateDir)
    cfg.plane.dshWorkspacePath = oldAnchor
    const order: string[] = []
    const boot = await bootGateway(cfg, order)
    try {
      assert.ok(!order.includes('local:start'), 'an old anchor must not be booted under this gateway')
      assert.ok(boot.errors.some(line => /runtime-below-floor/.test(line) && /0\.2\.0/.test(line)), boot.errors.join(' | '))
    } finally {
      await boot.stop()
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
    rmSync(oldAnchor, { recursive: true, force: true })
  }
})

test('T13c: an unreadable live selection blocks boot (fail closed, no startLocal)', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gw-floor-unreadable-'))
  try {
    // An active override names a pointer whose tree is no longer valid.
    writeCurrentPointer(stateDir, '1.0.0')
    writeOverrideRow(stateDir, { chosenVersion: '1.0.0', pending: null })
    const order: string[] = []
    const boot = await bootGateway(config(stateDir), order)
    try {
      assert.ok(!order.includes('local:start'))
      assert.ok(boot.errors.some(line => /runtime-below-floor/.test(line) && /selection is unreadable/.test(line)), boot.errors.join(' | '))
    } finally {
      await boot.stop()
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('T13d: select refuses a below-floor version before no-op/install and writes no override or pending', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gw-floor-select-'))
  try {
    const manager = runtimeManager(stateDir, fakePlane())
    try {
      await assert.rejects(manager.select('0.1.0'), /below the gateway compatibility floor/)
      assert.match((await manager.status()).operationError ?? '', /below the gateway compatibility floor/)
      assert.equal(readOverrideState(stateDir).kind, 'missing', 'the refused select must not write an override')
      assert.equal(readActivationJournalState(stateDir).kind, 'missing', 'the refused select must not arm a pending/intent')
      // An at-or-above-floor selection still works through the same entry.
      makeValidTree(stateDir, '1.0.0')
      assert.deepEqual(await manager.select('1.0.0'), { accepted: true, version: '1.0.0' })
      assert.equal(readOverrideRow(stateDir)?.chosenVersion, '1.0.0')
    } finally {
      await manager.dispose()
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('T10b: gateway env override with an unreadable dsh version fails closed before startLocal', async () => {
  const previous = process.env.DSH_GATEWAY_DSH_PATH
  const stateDir = mkdtempSync(join(tmpdir(), 'gw-floor-env-'))
  const envDir = mkdtempSync(join(tmpdir(), 'gw-floor-env-tree-'))
  let startLocalCalls = 0
  try {
    process.env.DSH_GATEWAY_DSH_PATH = envDir
    const manager = createGatewayRuntimeManager({
      config: config(stateDir),
      plane: fakePlane({ startLocal: async () => { startLocalCalls += 1 } }),
      logger: silentLogger,
    })
    try {
      assert.deepEqual(await manager.startupTransaction(), { blockedReason: 'env-probe-failed' })
      assert.equal(startLocalCalls, 0, 'an env tree without a readable version never spawns')
      assert.match((await manager.status()).operationError ?? '', /env runtime below the compatibility floor/)
    } finally {
      await manager.dispose()
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_GATEWAY_DSH_PATH
    else process.env.DSH_GATEWAY_DSH_PATH = previous
    rmSync(stateDir, { recursive: true, force: true })
    rmSync(envDir, { recursive: true, force: true })
  }
})

test('T13e: an old builtin anchor plus a persisted rollback journal refuses the F4 builtin spawn', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gw-floor-f4-'))
  const oldAnchor = mkdtempSync(join(tmpdir(), 'gw-floor-f4-anchor-'))
  try {
    // --no-dsh-upgrade shape: the deployment anchor says 0.2.0 while this gateway ships
    // dshAnchorVersion 0.2.3-alpha.4, so the builtin tree is BELOW the shipped floor.
    writeFileSync(join(oldAnchor, 'package.json'), JSON.stringify({
      name: 'old-gateway-anchor', dependencies: { '@deepseek-ai/dsh': '0.2.0' },
    }))
    mkdirSync(join(oldAnchor, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
    writeFileSync(join(oldAnchor, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh', version: '0.2.0',
    }))
    // An interrupted F4: restore-complete journal, durable pre-swap snapshot, old tree valid
    // but below the floor. The post-P2-2 F4 block must refuse the builtin anchor BEFORE any
    // stop/switch/probe/spawn, and keep the snapshot for recovery.
    makeValidTree(stateDir, '0.1.0')
    writeCurrentPointer(stateDir, '0.1.0')
    writeOverrideRow(stateDir, { chosenVersion: '0.1.0', resolvedVersion: '0.1.0', pending: null })
    const dshHome = writeDshHome(stateDir, '{"source":"v1"}')
    const snapshotPath = await snapshotDshHome(stateDir, dshHome, '0.1.0')
    writeActivationJournal(stateDir, {
      schemaVersion: 1,
      phase: 'restore-complete',
      targetVersion: '2.0.0',
      targetIsBuiltin: false,
      manualRollback: false,
      intentKind: 'version-switch',
      sourceVersion: '0.1.0',
      sourceIsBuiltin: false,
      sourceWasKnownGood: true,
      knownGoodVersion: '0.1.0',
      preSwapSnapshotName: basename(snapshotPath),
      manualDataSnapshotName: null,
      preRollbackStashName: null,
      rollbackTarget: '0.1.0',
      nextIntent: null,
      startedAt: '2026-08-23T00:00:00.000Z',
      updatedAt: '2026-08-23T00:00:00.000Z',
    })
    const cfg = config(stateDir)
    cfg.plane.dshWorkspacePath = oldAnchor
    const order: string[] = []
    const boot = await bootGateway(cfg, order)
    try {
      assert.ok(!order.includes('local:start'), 'the below-floor F4 builtin anchor is never spawned')
      assert.ok(boot.errors.some(line => /runtime-below-floor/.test(line)), boot.errors.join(' | '))
      assert.equal(existsSync(snapshotPath), true, 'the pre-swap snapshot survives the floor refusal')
    } finally {
      await boot.stop()
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
    rmSync(oldAnchor, { recursive: true, force: true })
  }
})

test('T13f: metadata recovery refuses an old builtin anchor below the shipped floor', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gw-floor-recover-'))
  const oldAnchor = mkdtempSync(join(tmpdir(), 'gw-floor-recover-anchor-'))
  try {
    writeFileSync(join(oldAnchor, 'package.json'), JSON.stringify({
      name: 'old-gateway-anchor', dependencies: { '@deepseek-ai/dsh': '0.2.0' },
    }))
    mkdirSync(join(oldAnchor, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
    writeFileSync(join(oldAnchor, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh', version: '0.2.0',
    }))
    const cfg = config(stateDir)
    cfg.plane.dshWorkspacePath = oldAnchor
    // A FATAL metadata block is the recovery route's own precondition; it must still
    // refuse before probeBuiltin/startLocal when the builtin anchor is below the floor.
    mkdirSync(join(stateDir, 'dsh-runtime'), { recursive: true })
    writeFileSync(join(stateDir, 'dsh-runtime', 'activation-journal.json'), '{corrupt', { mode: 0o600 })
    writeDshHome(stateDir, '{"source":"preserved"}')
    const order: string[] = []
    const plane = fakePlane({
      stopLocal: async () => { order.push('stop') },
      startLocal: async () => { order.push('start') },
    })
    plane._state.connectionState = 'ready'
    const manager = createGatewayRuntimeManager({
      config: cfg,
      plane,
      logger: silentLogger,
      probeCandidate: async () => probeResultsFor(stateDir).map(name => answerProbe(name, true)),
    })
    try {
      await assert.rejects(
        manager.recoverMetadata(),
        /below the gateway compatibility floor|metadata recovery builtin anchor below the gateway compatibility floor/,
      )
      assert.equal(order.includes('start'), false, 'a below-floor old anchor is never spawned by metadata recovery')
    } finally {
      await manager.dispose()
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
    rmSync(oldAnchor, { recursive: true, force: true })
  }
})
