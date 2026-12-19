/**
 * The gateway runtime manager's authority consumption
 * fails closed on corrupt/unreadable override / current / known-good material.
 * Corrupt or unknown material proves neither absence nor a legal record, so it
 * must never be projected as "no override" / builtin / zero failures — every
 * decision site refuses and every read-only projection carries a reason.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readCurrentPointerState,
  readOverrideState,
  runtimeFailureSummary,
  writeCurrentPointer,
} from '@dsh-chamber/dsh-runtime'
import {
  config,
  fakePlane,
  makeValidTree,
  runtimeManager,
  writeOverrideRow,
} from '../support/runtime-routes-harness.ts'
import { createGatewayRuntimeManager } from '../../src/runtime-manager.ts'

function stateRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function runtimeDir(stateDir: string): string {
  const dir = join(stateDir, 'dsh-runtime')
  mkdirSync(dir, { recursive: true })
  return dir
}

test('corrupt override metadata fails every authority path closed and never rewrites the evidence', async () => {
  const stateDir = stateRoot('gw-rt-corrupt-override-')
  try {
    const dir = runtimeDir(stateDir)
    const file = join(dir, 'override.json')
    const corrupt = '{"shellVersion":'
    writeFileSync(file, corrupt, { mode: 0o600 })
    const plane = fakePlane()
    plane._state.connectionState = 'ready'
    const manager = runtimeManager(stateDir, plane)

    const status = await manager.status()
    assert.match(status.startupBlockedReason ?? '', /override metadata is corrupt/)
    assert.equal(status.hasOverride, true, 'corrupt override is not "no override"')
    assert.equal(status.selectedVersion, null, 'no selection is invented from unreadable bytes')

    const corruptOverride = { code: 'runtime_recovery_required', message: /override metadata is corrupt/ }
    assert.throws(() => manager.resolveWorkspace(), corruptOverride)
    assert.throws(() => manager.activationFacts(), corruptOverride)
    await assert.rejects(manager.select('1.0.0'), corruptOverride)
    await assert.rejects(manager.apply(), corruptOverride)
    await assert.rejects(manager.rollback('1.0.0'), corruptOverride)
    assert.throws(() => manager.applyNowPreflight(), corruptOverride)
    await assert.rejects(manager.retryApply(), corruptOverride)

    const lease = manager.beginProfileWrite()
    assert.equal(lease.ok, false, 'a profile write may not start over unreadable selection metadata')
    if (!lease.ok) {
      assert.equal(lease.code, 'runtime_recovery_required')
      assert.match(lease.error, /override metadata is corrupt/)
    }

    // The corrupt bytes are preserved as quarantine evidence and no fresh
    // override row was fabricated over them.
    assert.equal(existsSync(file), false, 'the corrupt leaf was quarantined, not overwritten')
    const evidence = readdirSync(dir).filter(name => name.startsWith('override.json.corrupt'))
    assert.equal(evidence.length, 1)
    assert.equal(readFileSync(join(dir, evidence[0]), 'utf8'), corrupt)
    assert.equal(readOverrideState(stateDir).kind, 'corrupt', 'the corrupt state stays durable for later boots')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('corrupt current pointer fails resolution and mutation closed without touching the bytes', async () => {
  const stateDir = stateRoot('gw-rt-corrupt-pointer-')
  try {
    const dir = runtimeDir(stateDir)
    makeValidTree(stateDir, '1.0.0')
    writeOverrideRow(stateDir, { chosenVersion: '1.0.0', pending: null })
    const pointerFile = join(dir, 'current')
    const corrupt = '{corrupt'
    writeFileSync(pointerFile, corrupt, { mode: 0o600 })
    const overrideBytes = readFileSync(join(dir, 'override.json'), 'utf8')
    const plane = fakePlane()
    plane._state.connectionState = 'ready'
    const manager = runtimeManager(stateDir, plane)

    const status = await manager.status()
    assert.match(status.startupBlockedReason ?? '', /current pointer is corrupt/)
    assert.equal(status.currentVersion, null)

    const corruptPointer = { code: 'runtime_recovery_required', message: /current pointer is corrupt/ }
    assert.throws(() => manager.resolveWorkspace(), corruptPointer)
    assert.throws(() => manager.activationFacts(), corruptPointer)
    await assert.rejects(manager.select('1.0.0'), corruptPointer)
    await assert.rejects(manager.apply(), corruptPointer)
    await assert.rejects(manager.rollback('1.0.0'), corruptPointer)
    assert.throws(() => manager.applyNowPreflight(), corruptPointer)

    assert.equal(readFileSync(pointerFile, 'utf8'), corrupt, 'the corrupt pointer evidence is untouched')
    assert.equal(
      readFileSync(join(dir, 'override.json'), 'utf8'),
      overrideBytes,
      'no override row is rewritten around a corrupt pointer',
    )
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('an unreadable failure ledger carries failureError instead of a fabricated zero', async () => {
  const stateDir = stateRoot('gw-rt-failures-unknown-')
  try {
    const dir = runtimeDir(stateDir)
    // A file where the failures directory belongs: readdirSync fails with
    // ENOTDIR — an unreadable set, not an empty one (chmod cannot block a root
    // reader, so this is the portable unknown fixture).
    writeFileSync(join(dir, 'failures'), 'not-a-directory', { mode: 0o600 })
    const manager = runtimeManager(stateDir, fakePlane())
    assert.equal(runtimeFailureSummary(stateDir).kind, 'unknown')

    const status = await manager.status()
    assert.equal(status.failure, null)
    assert.ok(status.failureError !== null && status.failureError.length > 0, 'the read failure is projected')
    assert.match(status.failureError ?? '', /ENOTDIR|runtime failures/)
    assert.equal(status.startupBlockedReason, null, 'the selection metadata itself is healthy')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('the POSIX status projection quarantines corrupt failure evidence (readOnly=false) without fabricating a failure', async () => {
  const stateDir = stateRoot('gw-rt-failures-corrupt-')
  try {
    const dir = runtimeDir(stateDir)
    const failuresDir = join(dir, 'failures')
    mkdirSync(failuresDir, { recursive: true })
    const corrupt = '{"version":'
    writeFileSync(join(failuresDir, '1.0.0.json'), corrupt, { mode: 0o600 })
    const manager = runtimeManager(stateDir, fakePlane())

    const status = await manager.status()
    assert.equal(status.failure, null, 'a corrupt record is never projected as a failure')
    assert.equal(
      status.failureError,
      null,
      'the set is still known: the corrupt entry is reported separately by dsh-runtime',
    )
    assert.equal(
      existsSync(join(failuresDir, '1.0.0.json')),
      false,
      'the corrupt record was quarantined under readOnly=false',
    )
    const evidence = readdirSync(failuresDir).filter(name => name.startsWith('1.0.0.json.corrupt'))
    assert.equal(evidence.length, 1)
    assert.equal(readFileSync(join(failuresDir, evidence[0]!), 'utf8'), corrupt)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('the Windows read-only status projection never reads or quarantines failure/override evidence', async () => {
  const stateDir = stateRoot('gw-rt-win-readonly-evidence-')
  try {
    const dir = runtimeDir(stateDir)
    const failuresDir = join(dir, 'failures')
    mkdirSync(failuresDir, { recursive: true })
    const corruptFailure = join(failuresDir, '1.0.0.json')
    const corruptOverride = join(dir, 'override.json')
    writeFileSync(corruptFailure, '{corrupt', { mode: 0o600 })
    writeFileSync(corruptOverride, '{corrupt', { mode: 0o600 })

    const manager = runtimeManager(stateDir, fakePlane(), { platform: 'win32' })
    const status = await manager.status()
    assert.equal(status.platform, 'win32')
    assert.equal(status.failure, null)
    assert.equal(status.failureError, null)
    assert.equal(status.hasOverride, false, 'the Windows projection never derives a selection from unreadable bytes')
    assert.equal(readFileSync(corruptFailure, 'utf8'), '{corrupt', 'the corrupt failure record is preserved')
    assert.equal(readFileSync(corruptOverride, 'utf8'), '{corrupt', 'the corrupt override is preserved')
    assert.equal(
      readdirSync(failuresDir).some(name => name.includes('.corrupt')),
      false,
    )
    assert.equal(
      readdirSync(dir).some(name => name.startsWith('override.json.corrupt')),
      false,
    )
    await manager.dispose()
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('a corrupt store-prune marker is skipped fail-closed, preserved, and logged at boot', async () => {
  const stateDir = stateRoot('gw-rt-prune-corrupt-')
  try {
    const dir = runtimeDir(stateDir)
    const marker = join(dir, 'store-prune-needed.json')
    const corrupt = '{"requestedAt":'
    writeFileSync(marker, corrupt, { mode: 0o600 })
    const warnings: string[] = []
    const manager = createGatewayRuntimeManager({
      config: config(stateDir),
      plane: fakePlane(),
      logger: { log() {}, warn: (message: unknown) => warnings.push(String(message)), error() {} },
    })
    try {
      await manager.pruneStoreIfNeeded()
    } finally {
      await manager.dispose()
    }
    assert.equal(readFileSync(marker, 'utf8'), corrupt, 'the corrupt marker is neither overwritten nor removed')
    assert.equal(
      readdirSync(dir).some(name => name.startsWith('store-prune-needed.json.corrupt')),
      false,
      'the read-state path never quarantines; only markStorePruneNeeded may preserve evidence',
    )
    assert.equal(
      warnings.some(line => line.includes('store prune marker is corrupt')),
      true,
      'the corrupt marker is surfaced instead of silently treated as no request',
    )
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('a corrupt known-good ledger fails activation facts closed instead of reporting an empty trust set', () => {
  const stateDir = stateRoot('gw-rt-known-good-corrupt-')
  try {
    const dir = runtimeDir(stateDir)
    writeFileSync(join(dir, 'known-good.json'), '{corrupt', { mode: 0o600 })
    const manager = runtimeManager(stateDir, fakePlane())
    assert.throws(() => manager.activationFacts(), /known-good metadata is corrupt/)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0

test(
  'unreadable selection metadata (EACCES) is never builtin or no-override',
  {
    skip: runningAsRoot ? 'requires a non-root POSIX host (chmod 000 must block the reader)' : false,
  },
  async () => {
    const stateDir = stateRoot('gw-rt-unknown-')
    try {
      const dir = runtimeDir(stateDir)
      makeValidTree(stateDir, '1.0.0')
      writeOverrideRow(stateDir, { chosenVersion: '1.0.0', pending: null })
      writeCurrentPointer(stateDir, '1.0.0')
      const plane = fakePlane()
      plane._state.connectionState = 'ready'
      const manager = runtimeManager(stateDir, plane)
      chmodSync(dir, 0o000)
      try {
        assert.equal(readCurrentPointerState(stateDir).kind, 'unknown')
        assert.equal(readOverrideState(stateDir).kind, 'unknown')

        const status = await manager.status()
        assert.match(status.startupBlockedReason ?? '', /unreadable/)
        assert.equal(status.source, null, 'unreadable authority never resolves to builtin')
        assert.throws(() => manager.resolveWorkspace(), /unreadable/)
        await assert.rejects(manager.select('1.0.0'), /unreadable/)
        const lease = manager.beginProfileWrite()
        assert.equal(lease.ok, false, 'a profile write is refused while selection metadata is unreadable')
      } finally {
        chmodSync(dir, 0o700)
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  },
)
