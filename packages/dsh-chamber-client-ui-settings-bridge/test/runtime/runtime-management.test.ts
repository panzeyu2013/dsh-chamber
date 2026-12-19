/**
 * Design 18 runtime renderer policy tests: full state/action/copy matrix,
 * SemVer 2.0 precedence, local-spawn applying gate, and the page-wide bridge
 * subscription/hydration race.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  deriveRuntimeSource,
  runtimeSectionIntentionallyAbsent,
  runtimeServerProjectionKey,
} from '../../src/client/runtime-source.ts'
import {
  compareSemver,
  formatRuntimeBytes,
  preferredRuntimeVersion,
  projectRuntimeBadge,
  projectRuntimeSnapshot,
  projectRuntimeStatus,
  runtimeAllowedActions,
  runtimeBlocksLocalStart,
  runtimeRestartAllowed,
  runtimeSelectionDirection,
  type RuntimePhase,
  type RuntimeState,
  type RuntimeSurface,
} from '@dsh-chamber/dsh-chamber-client-core/runtime-management'
// Test-only internal: a package-internal deep import keeps it off the public subpath face.
import { RuntimeStateStore } from '../../../dsh-chamber-client-core/src/runtime-management.ts'
import { remoteRuntimeActionGates, type RemoteRuntimeStatus } from '@dsh-chamber/dsh-chamber-client-core'
import { remoteStatus as gatewayStatus } from '../support/runtime-fixtures.ts'

function runtimeState(phase: RuntimePhase, overrides: Partial<RuntimeState> = {}): RuntimeState {
  return {
    active: '1.0.0', bundled: '1.0.0', source: 'bundled', latest: '1.1.0',
    versions: [{ version: '1.1.0', latest: true, cached: false, belowBaseline: false }],
    pending: null, phase, error: null, connectionState: 'ready', ...overrides,
  }
}

test('runtime action matrix covers every design-18 phase and keeps busy/terminal gates strict', () => {
  const expected: Record<RuntimePhase, readonly string[]> = {
    idle: ['check', 'restore-pre-rollback', 'select-version', 'install', 'cleanup-version', 'restart-dsh'],
    checking: [],
    available: ['check', 'select-version', 'install', 'cleanup-version', 'restart-dsh'],
    downloading: [],
    installing: [],
    pending: ['apply-now', 'reset-builtin'],
    applying: ['reset-builtin'],
    applied: ['check', 'select-version', 'install', 'cleanup-version', 'restart-dsh'],
    rollback: ['check', 'restore-pre-rollback', 'select-version', 'install', 'cleanup-version', 'restart-dsh'],
    'snapshot-failed': ['reset-builtin'],
    failed: ['check', 'restore-pre-rollback', 'select-version', 'install', 'cleanup-version', 'restart-dsh'],
    error: ['check', 'select-version', 'install', 'cleanup-version', 'restart-dsh'],
  }
  for (const [phase, actions] of Object.entries(expected) as [RuntimePhase, readonly string[]][]) {
    assert.deepEqual(runtimeAllowedActions(runtimeState(phase)), actions, phase)
  }
})

test('apply-now mirrors the main gates: visible only in pending, hidden for env/read-only/runtime-blocked', () => {
  // The pending phase exposes the immediate apply as the primary action plus
  // the reset escape hatch (design 18 addendum §6.1).
  assert.deepEqual(runtimeAllowedActions(runtimeState('pending', { hasOverride: true, source: 'user' })), ['apply-now', 'reset-builtin'])
  assert.deepEqual(runtimeAllowedActions(runtimeState('pending', { hasOverride: false })), [],
    'apply-now and reset-builtin without a persisted override are main-process no-ops (F5/no-pending) and stay hidden')
  // env source outranks every persisted override: version mutations (including
  // apply-now) are invisible, only the read-only check survives.
  assert.deepEqual(runtimeAllowedActions(runtimeState('pending', { source: 'env' })), [])
  // Unsupported platforms are read-only except the mandatory interrupted
  // restore recovery — apply-now must never appear.
  assert.deepEqual(runtimeAllowedActions(runtimeState('pending', { managementSupported: false })), [])
  // runtimeBlocked isolates the instance: the pending apply-now is hidden
  // while recovery metadata is quarantined (only the escape hatches remain).
  assert.deepEqual(runtimeAllowedActions(runtimeState('pending', { runtimeBlocked: true, hasOverride: true, source: 'user' })), [])
  // Busy/terminal phases never expose apply-now (it lives only in pending).
  assert.equal(runtimeAllowedActions(runtimeState('applying')).includes('apply-now'), false)
  assert.equal(runtimeAllowedActions(runtimeState('idle')).includes('apply-now'), false)
})

test('apply-now mirrors the main connectionState gate: hidden outside ready/degraded, reset-builtin escape kept', () => {
  // The main-side apply-now gate (apply-now-gate.ts) rejects
  // every connectionState outside ready/degraded — a stopped/crashed local dsh
  // would silently no-op. The pending apply-now button must therefore be hidden
  // while the durable-transaction escape hatch (reset-builtin) stays visible.
  assert.deepEqual(runtimeAllowedActions(runtimeState('pending', { hasOverride: true, source: 'user', connectionState: 'stopped' })), ['reset-builtin'],
    'connectionState outside ready/degraded hides apply-now but keeps reset-builtin')
  // degraded is a live connection state (process alive, degraded health): the
  // button stays visible exactly like the main gate.
  assert.deepEqual(runtimeAllowedActions(runtimeState('pending', { hasOverride: true, source: 'user', connectionState: 'degraded' })), ['apply-now', 'reset-builtin'])
  // Absent connectionState (older main without the projection) never gates.
  assert.deepEqual(runtimeAllowedActions(runtimeState('pending', { hasOverride: true, source: 'user', connectionState: undefined })), ['apply-now', 'reset-builtin'])
})

test('per-server source derivation uses target kind × transport, not id prefixes', () => {
  assert.equal(deriveRuntimeSource({ id: 'local', sourceFingerprint: 'local', kind: 'local', transport: 'local' }), 'local')
  assert.equal(deriveRuntimeSource({ id: 'gateway-inst-7', sourceFingerprint: 'proof:inst-7', kind: 'gateway', transport: 'http', rawId: 'inst-7' }), 'gateway')
  assert.equal(deriveRuntimeSource({ id: 'gateway-tunnel', sourceFingerprint: 'proof:tunnel', kind: 'gateway', transport: 'ssh', rawId: 'tunnel' }), 'gateway')
  // Direct dsh targets (ssh or http) have no chamber runtime management
  // surface: no section, intentionally absent (design 18 §3.6).
  for (const transport of ['ssh', 'http'] as const) {
    const direct = { id: `dsh-${transport}`, sourceFingerprint: `proof:${transport}`, kind: 'dsh' as const, transport, rawId: 'direct' }
    assert.equal(deriveRuntimeSource(direct), null)
    assert.equal(runtimeSectionIntentionallyAbsent(direct), true)
  }
  assert.equal(deriveRuntimeSource({ id: 'local', sourceFingerprint: 'local', kind: 'local', transport: 'ssh' }), null)
  assert.equal(runtimeSectionIntentionallyAbsent({ id: 'local', sourceFingerprint: 'local', kind: 'local', transport: 'ssh' }), false)
  assert.equal(deriveRuntimeSource(undefined), null)
})

test('runtime projection identity tracks transport and raw host id; a live version is NOT an identity fact', () => {
  const base = { id: 'dsh-east', sourceFingerprint: 'proof:east:a', kind: 'dsh' as const, transport: 'ssh' as const, rawId: 'east' }
  assert.notEqual(runtimeServerProjectionKey(base), runtimeServerProjectionKey({ ...base, sourceFingerprint: 'proof:east:b' }))
  assert.notEqual(runtimeServerProjectionKey(base), runtimeServerProjectionKey({ ...base, transport: 'http' }))
  assert.notEqual(runtimeServerProjectionKey(base), runtimeServerProjectionKey({ ...base, rawId: 'west' }))
  // The registered section receives {t, instanceSource, chamberInstanceId}
  // only — a dshVersion change must NOT dispose/re-register
  // the section (state cleared, poll restarted) for a fact it never reads.
  assert.equal(runtimeServerProjectionKey(base), runtimeServerProjectionKey({ ...base, dshVersion: '1.2.3' }))
})

test('restart-dsh gate (design 18 §3.6 项 8): allowed in non-busy phases, blocked while applying/busy/blocked', () => {
  assert.equal(runtimeRestartAllowed(runtimeState('idle')), true)
  assert.equal(runtimeRestartAllowed(runtimeState('available')), true)
  assert.equal(runtimeRestartAllowed(runtimeState('failed')), true)
  assert.equal(runtimeRestartAllowed(runtimeState('applying')), false)
  assert.equal(runtimeRestartAllowed(runtimeState('checking')), false)
  assert.equal(runtimeRestartAllowed(runtimeState('downloading')), false)
  assert.equal(runtimeRestartAllowed(runtimeState('installing')), false)
  assert.equal(runtimeRestartAllowed(runtimeState('pending')), false)
  assert.equal(runtimeRestartAllowed(runtimeState('idle', { runtimeBlocked: true })), false)
  assert.equal(runtimeRestartAllowed(null), false)
  // Env source & read-only platforms keep restart (design 18 §3.6 项 8, gateway
  // parity); blocked states still refuse it.
  assert.equal(runtimeRestartAllowed(runtimeState('idle', { source: 'env' })), true)
  assert.equal(runtimeRestartAllowed(runtimeState('idle', { managementSupported: false })), true)
  assert.equal(runtimeRestartAllowed(runtimeState('idle', { source: 'env', runtimeBlocked: true })), false)
})

test('reset-builtin stays visible on error/failed/rollback/applied only when an override exists', () => {
  const withOverride = (phase: RuntimePhase, overrides: Partial<RuntimeState> = {}) =>
    runtimeAllowedActions(runtimeState(phase, { hasOverride: true, source: 'user', ...overrides }))
  assert.deepEqual(withOverride('error'), ['check', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'])
  assert.deepEqual(withOverride('failed'), ['check', 'restore-pre-rollback', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'])
  assert.deepEqual(withOverride('rollback'), ['check', 'restore-pre-rollback', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'])
  assert.deepEqual(withOverride('applied'), ['check', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'])
  // A clean bundled install without any override must not show a no-op reset
  // (main rejects reset-builtin unless hasOverride — the button would be dead).
  assert.deepEqual(runtimeAllowedActions(runtimeState('error', { hasOverride: false })), ['check', 'select-version', 'install', 'cleanup-version', 'restart-dsh'])
  assert.deepEqual(runtimeAllowedActions(runtimeState('failed', { hasOverride: false })), ['check', 'restore-pre-rollback', 'select-version', 'install', 'cleanup-version', 'restart-dsh'])
  assert.deepEqual(runtimeAllowedActions(runtimeState('applied', { hasOverride: false })), ['check', 'select-version', 'install', 'cleanup-version', 'restart-dsh'])
})

test('retry actions require explicit capabilities and never pierce pending/applying gates', () => {
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('snapshot-failed', { canRetryApply: true })),
    ['retry-apply', 'reset-builtin'])
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('failed', { canRetryRestore: true, restoreOutcome: 'incomplete', hasOverride: true, source: 'user' })),
    ['retry-restore', 'check', 'restore-pre-rollback', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'])
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('failed', { canRetryApply: true, hasOverride: true, source: 'user' })),
    ['retry-apply', 'check', 'restore-pre-rollback', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'])
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('applying', { canRetryApply: true, canRetryRestore: true })),
    ['reset-builtin'])
  assert.deepEqual(runtimeAllowedActions(runtimeState('idle', { source: 'env' })), ['check', 'restart-dsh'])
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('failed', { source: 'env', canRetryRestore: true })),
    ['retry-restore', 'check', 'restart-dsh'],
    'env source still exposes the mandatory interrupted-data recovery action; restart is source-independent ')
  assert.equal(
    runtimeAllowedActions(runtimeState('idle', { canRetryRestore: true })).includes('retry-restore'),
    false,
    'a stale capability bit cannot expose restore outside rollback/failed',
  )
})

test('authoritative runtimeBlocked state hides actions main will reject', () => {
  assert.deepEqual(runtimeAllowedActions(runtimeState('failed', {
    runtimeBlocked: true,
    runtimeBlockedReason: 'journal corrupt',
  })), [])
  assert.deepEqual(runtimeAllowedActions(runtimeState('failed', {
    runtimeBlocked: true,
    canRetryRestore: true,
  })), ['retry-restore'])
  assert.deepEqual(runtimeAllowedActions(runtimeState('applying', {
    source: 'user', hasOverride: true, runtimeBlocked: true,
  })), ['reset-builtin'])
})

test('metadata recovery is the sole blocked action and restore retry has priority', () => {
  const corrupt = runtimeState('failed', {
    runtimeBlocked: true,
    metadataHealth: 'selection-corrupt',
    metadataComponents: ['current', 'retained-evidence'],
    canRecoverMetadata: true,
  })
  assert.deepEqual(runtimeAllowedActions(corrupt), ['recover-metadata'])
  assert.deepEqual(runtimeAllowedActions({
    ...corrupt,
    canRetryRestore: true,
    restoreOutcome: 'half',
  }), ['retry-restore'], 'restore-half must finish before metadata archival')
  assert.deepEqual(runtimeAllowedActions({
    ...corrupt,
    canRetryRestore: true,
    restoreOutcome: 'incomplete',
  }), ['retry-restore', 'recover-metadata'], 'permanent incomplete restore keeps retry and adds the terminal metadata recovery escape')
  assert.deepEqual(runtimeAllowedActions({
    ...corrupt,
    canRetryRestore: true,
    restoreOutcome: 'incomplete',
    metadataHealth: 'healthy',
  }), ['retry-restore'], 'incomplete restore without recoverable metadata keeps only the retry action')
  assert.deepEqual(runtimeAllowedActions({
    ...corrupt,
    metadataHealth: 'healthy',
  }), [], 'a forged capability bit cannot manufacture corrupt metadata')
  assert.deepEqual(runtimeAllowedActions({
    ...corrupt,
    source: 'env',
  }), [], 'env-selected runtime never exposes managed metadata mutation')
  assert.deepEqual(runtimeAllowedActions({
    ...corrupt,
    managementSupported: false,
  }), [], 'unsupported platforms remain read-only')
  assert.deepEqual(runtimeAllowedActions({
    ...corrupt,
    metadataHealth: 'recovery-in-progress',
  }), ['recover-metadata'], 'probe failure keeps the durable transaction retryable')
  assert.deepEqual(runtimeAllowedActions({
    ...corrupt,
    metadataHealth: 'recovery-marker-corrupt',
  }), ['recover-metadata'], 'a safely inspectable corrupt marker exposes only explicit second-order recovery')
  assert.equal(runtimeAllowedActions(runtimeState('idle', {
    runtimeBlocked: false,
    metadataHealth: 'recovery-finalized',
    canRecoverMetadata: false,
  })).includes('recover-metadata'), false, 'probe success/finalization removes the recovery action')
})

test('unsupported platform is read-only except for mandatory interrupted restore recovery and the source-independent restart', () => {
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('available', { managementSupported: false })),
    ['restart-dsh'],
    'restart stays available on read-only platforms (gateway parity, design 18 §3.6 项 8)')
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('failed', {
      source: 'env',
      managementSupported: false,
      canRetryApply: true,
      canRetryRestore: true,
      restoreOutcome: 'incomplete',
    })),
    ['retry-restore', 'restart-dsh'])
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('applying', { managementSupported: false })),
    [],
    'busy phases keep hiding restart even on read-only platforms',
  )
})

test('version selection preselects the active version, then bundled, and preserves an explicit choice', () => {
  const versions = [
    { version: '1.0.0', latest: false, cached: true, belowBaseline: false },
    { version: '1.2.0', latest: true, cached: false, belowBaseline: false },
    { version: '0.9.0', latest: false, cached: true, belowBaseline: true },
  ]
  // Active wins over the registry recommendation: the dropdown reflects what is
  // running, never an older dist-tags.latest.
  assert.equal(preferredRuntimeVersion(null, versions, '1.2.0', '1.0.0'), '1.0.0')
  assert.equal(preferredRuntimeVersion(null, versions, '1.2.0', '1.0.0', '0.9.0'), '1.0.0')
  // No active version yet: the bundled version is the safe default over latest.
  assert.equal(preferredRuntimeVersion(null, versions, '1.2.0', null, '0.9.0'), '0.9.0')
  assert.equal(preferredRuntimeVersion(null, versions, '1.2.0', null, null), '1.2.0')
  // Explicit choice preserved; a stale explicit choice falls back to active.
  assert.equal(preferredRuntimeVersion('0.9.0', versions, '1.2.0', '1.0.0', '0.9.0'), '0.9.0')
  assert.equal(preferredRuntimeVersion('gone', versions, '1.2.0', '1.0.0', '0.9.0'), '1.0.0')
  assert.equal(preferredRuntimeVersion(null, versions, null, '1.0.0'), '1.0.0')
  assert.equal(preferredRuntimeVersion(null, versions, null, null), '1.0.0')
})

test('an unknown active runtime is labeled as a forward install, never rollback', () => {
  assert.equal(runtimeSelectionDirection('1.2.0', null), 'upgrade')
  assert.equal(runtimeSelectionDirection('1.2.0', '1.2.0'), 'current')
  assert.equal(runtimeSelectionDirection('1.1.0', '1.2.0'), 'rollback')
})

test('active user override keeps the restore-builtin exit after periodic checks settle', () => {
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('idle', { source: 'user', hasOverride: true })),
    ['check', 'restore-pre-rollback', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'])
  assert.deepEqual(
    runtimeAllowedActions(runtimeState('available', { source: 'user', hasOverride: true })),
    ['check', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'],
  )
})

test('status and snapshot projections distinguish complete, half and incomplete restore outcomes', () => {
  const complete = runtimeState('rollback', { rollbackTarget: '0.9.0', restoreOutcome: 'complete' })
  assert.deepEqual(projectRuntimeStatus(complete), {
    kind: 'rollback-complete', version: '0.9.0', detail: null,
  })

  const half = runtimeState('rollback', { rollbackTarget: '0.9.0', restoreOutcome: 'half', error: 'copy failed' })
  assert.deepEqual(projectRuntimeStatus(half), {
    kind: 'rollback-half', version: '0.9.0', detail: 'copy failed',
  })
  assert.equal(projectRuntimeSnapshot(half).kind, 'restore-half')

  const incomplete = runtimeState('failed', { restoreOutcome: 'incomplete', error: 'snapshot missing' })
  assert.equal(projectRuntimeStatus(incomplete).kind, 'restore-incomplete')
  assert.equal(projectRuntimeSnapshot(incomplete).kind, 'restore-incomplete')

  const snapshotFailed = runtimeState('snapshot-failed', {
    targetVersion: '1.1.0', snapshotError: 'ENOSPC', canRetryApply: true,
  })
  assert.deepEqual(projectRuntimeStatus(snapshotFailed), {
    kind: 'snapshot-failed', version: '1.1.0', detail: 'ENOSPC',
  })
  assert.equal(projectRuntimeSnapshot(snapshotFailed).kind, 'failed')

  const swapAttempted = runtimeState('failed', {
    targetVersion: '1.1.0', swapAttempted: true, error: 'pointer rename denied',
  })
  assert.deepEqual(projectRuntimeStatus(swapAttempted), {
    kind: 'swap-attempted', version: '1.1.0', detail: 'pointer rename denied',
  })
  assert.equal(
    projectRuntimeStatus(runtimeState('checking', { swapAttempted: true })).kind,
    'checking',
    'historical swap state must not mask a later live operation',
  )
})

test('status projection covers all phases without silently calling an unknown phase idle', () => {
  const expected: Record<RuntimePhase, string> = {
    idle: 'idle',
    checking: 'checking',
    available: 'available',
    downloading: 'downloading',
    installing: 'installing',
    pending: 'pending',
    applying: 'applying',
    applied: 'applied',
    rollback: 'rollback',
    'snapshot-failed': 'snapshot-failed',
    failed: 'failed',
    error: 'error',
  }
  for (const [phase, kind] of Object.entries(expected) as [RuntimePhase, string][]) {
    assert.equal(projectRuntimeStatus(runtimeState(phase)).kind, kind, phase)
  }
  assert.equal(
    projectRuntimeStatus(runtimeState('idle', { latest: null })).kind,
    'not-checked',
    'cached versions before a successful registry read do not mean up to date',
  )
})

test('projectRuntimeBadge maps local states onto the unified badge vocabulary without verdict claims', () => {
  assert.equal(projectRuntimeBadge(null), null)
  assert.deepEqual(projectRuntimeBadge(runtimeState('idle')), { label: 'ok', tone: 'ok' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('available')), { label: 'ok', tone: 'ok' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('applied')), { label: 'ok', tone: 'ok' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('checking')), { label: 'checking', tone: 'busy' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('downloading')), { label: 'downloading', tone: 'busy' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('installing')), { label: 'installing', tone: 'busy' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('pending')), { label: 'pending', tone: 'warn' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('applying')), { label: 'applying', tone: 'busy' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('error')), { label: 'error', tone: 'danger' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('failed')), { label: 'failed', tone: 'danger' })
  assert.deepEqual(projectRuntimeBadge(runtimeState('snapshot-failed')), { label: 'snapshot-failed', tone: 'danger' })
  assert.deepEqual(
    projectRuntimeBadge(runtimeState('rollback', { restoreOutcome: 'half' })),
    { label: 'restore-blocked', tone: 'danger' },
    'half restore never renders next to a healthy pill')
  assert.deepEqual(
    projectRuntimeBadge(runtimeState('rollback')),
    { label: 'rolling-back', tone: 'warn' })
  assert.deepEqual(
    projectRuntimeBadge(runtimeState('rollback', { restoreOutcome: 'complete' })),
    { label: 'ok', tone: 'ok' },
    'a terminal complete rollback (data restored) never lingers as a rolling-back warn pill')
  assert.deepEqual(
    projectRuntimeBadge(runtimeState('failed', { swapAttempted: true, error: 'pointer rename denied' })),
    { label: 'swap-attempted', tone: 'danger' })
  assert.deepEqual(
    projectRuntimeBadge(runtimeState('failed', {
      runtimeBlocked: true,
      metadataHealth: 'selection-corrupt',
      metadataComponents: ['current'],
      canRecoverMetadata: true,
    })),
    { label: 'metadata', tone: 'danger' })
  assert.deepEqual(
    projectRuntimeBadge(runtimeState('failed', {
      runtimeBlocked: true,
      canRetryRestore: true,
      restoreOutcome: 'half',
    })),
    { label: 'restore-blocked', tone: 'danger' })
  assert.deepEqual(
    projectRuntimeBadge(runtimeState('idle', { runtimeBlocked: true, metadataHealth: 'healthy' })),
    { label: 'blocked', tone: 'danger' },
    'a blocked projection without a specific reason must never sit next to the ok pill',
  )
})

test('SemVer comparison follows numeric/alphanumeric prerelease rules and ignores build metadata', () => {
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1)
  assert.equal(compareSemver('1.0.0-1', '1.0.0-alpha'), -1, 'numeric prerelease sorts before text')
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1)
  assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.1'), -1)
  assert.equal(compareSemver('1.0.0+build.1', '1.0.0+build.99'), 0)
  assert.equal(compareSemver('999999999999999999999.0.0', '2.0.0'), 1, 'no Number precision loss')
  assert.equal(compareSemver('01.0.0', '1.0.0'), null)
})

test('runtime byte formatter is bounded and uses binary units', () => {
  assert.equal(formatRuntimeBytes(0), '0 B')
  assert.equal(formatRuntimeBytes(1024), '1.0 KiB')
  assert.equal(formatRuntimeBytes(10 * 1024 ** 3), '10 GiB')
  assert.equal(formatRuntimeBytes(-1), '—')
})

test('local start follows the authoritative runtime gate plus unsafe restore phases', () => {
  assert.equal(runtimeBlocksLocalStart(null, false), false, 'web/no-runtime surface stays usable')
  assert.equal(runtimeBlocksLocalStart(null, true), true, 'desktop bridge hydration is fail-closed')
  assert.equal(runtimeBlocksLocalStart(runtimeState('applying'), true), true)
  assert.equal(runtimeBlocksLocalStart(runtimeState('pending'), true), false)
  assert.equal(runtimeBlocksLocalStart(runtimeState('failed'), true), false)
  assert.equal(runtimeBlocksLocalStart(runtimeState('failed', { runtimeBlocked: true }), true), true)
  assert.equal(runtimeBlocksLocalStart(runtimeState('failed', { canRetryRestore: true }), true), true)
  assert.equal(runtimeBlocksLocalStart(runtimeState('rollback', { restoreOutcome: 'half' }), true), true)
})

test('only explicit retryable startup failures allow the host to recheck a local POST', () => {
  for (const cause of ['writer-quiescence', 'runtime-gate']) {
    const retry = { runtimeBlocked: true, runtimeBlockedCause: cause, runtimeBlockedRetryable: true }
    assert.equal(runtimeBlocksLocalStart(runtimeState('failed', retry), true), false)
    for (const phase of ['idle', 'applying', 'checking', 'installing', 'rollback'] as const) {
      assert.equal(runtimeBlocksLocalStart(runtimeState(phase, retry), true), true)
    }
    for (const override of [
      { runtimeBlockedRetryable: false }, { runtimeBlockedRetryable: undefined },
      { runtimeBlockedCause: 'metadata' }, { runtimeBlockedCause: 'local-busy' }, { runtimeBlockedCause: undefined },
      { canRetryRestore: true }, { restoreOutcome: 'half' }, { restoreOutcome: 'incomplete' },
    ] as const) {
      assert.equal(runtimeBlocksLocalStart(runtimeState('failed', { ...retry, ...override }), true), true)
    }
  }
})

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function surfaceHarness(initial: Promise<RuntimeState>, stateOverride?: () => Promise<RuntimeState>) {
  let push: ((state: RuntimeState) => void) | null = null
  let subscriptions = 0
  let unsubscriptions = 0
  const surface: RuntimeSurface = {
    state: stateOverride ?? (() => initial),
    check: async () => runtimeState('idle'),
    install: async () => runtimeState('pending'),
    resetBuiltin: async () => runtimeState('idle'),
    applyNow: async () => runtimeState('applying'),
    retryApply: async () => runtimeState('applying'),
    retryRestore: async () => runtimeState('rollback'),
    recoverMetadata: async () => runtimeState('applying'),
    restorePreRollback: async () => runtimeState('idle'),
    cleanupVersion: async () => runtimeState('idle'),
    clearFailure: async () => runtimeState('idle'),
    restart: async () => runtimeState('idle'),
    onChanged: (callback) => {
      subscriptions += 1
      push = callback
      return () => {
        unsubscriptions += 1
        push = null
      }
    },
  }
  return {
    surface,
    push: (state: RuntimeState) => push?.(state),
    counts: () => ({ subscriptions, unsubscriptions }),
  }
}

test('runtime store subscribes once, push wins a stale hydration query, and last unsubscribe detaches', async () => {
  const initial = deferred<RuntimeState>()
  const harness = surfaceHarness(initial.promise)
  const store = new RuntimeStateStore({ resolveSurface: () => harness.surface })
  let notifications = 0
  const offA = store.subscribe(() => { notifications += 1 })
  const offB = store.subscribe(() => { notifications += 1 })
  assert.deepEqual(harness.counts(), { subscriptions: 1, unsubscriptions: 0 })

  const pushed = runtimeState('applying', { targetVersion: '1.1.0' })
  harness.push(pushed)
  initial.resolve(runtimeState('idle'))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(store.getSnapshot(), pushed, 'late state() result must not overwrite a newer push')
  assert.equal(notifications, 2, 'one push notifies both React subscribers once')

  offA()
  assert.deepEqual(harness.counts(), { subscriptions: 1, unsubscriptions: 0 })
  offB()
  assert.deepEqual(harness.counts(), { subscriptions: 1, unsubscriptions: 1 })
  assert.equal(store.getSnapshot(), null, 'remount cannot render a stale terminal snapshot')
})

test('runtime store ignores hydration that resolves after its subscriber unmounts', async () => {
  const initial = deferred<RuntimeState>()
  const harness = surfaceHarness(initial.promise)
  const store = new RuntimeStateStore({ resolveSurface: () => harness.surface })
  let notifications = 0
  const off = store.subscribe(() => { notifications += 1 })
  off()
  initial.resolve(runtimeState('applied'))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(store.getSnapshot(), null)
  assert.equal(notifications, 0)
  assert.deepEqual(harness.counts(), { subscriptions: 1, unsubscriptions: 1 })
})

test('only a sidecar replacement retires the runtime selection and rechecks the local start gate', async (t) => {
  const reads: Array<(state: RuntimeState) => void> = []
  const harness = surfaceHarness(Promise.resolve(runtimeState('idle')), () => new Promise(resolve => reads.push(resolve)))
  const target = Object.assign(new EventTarget(), { dshChamber: { runtime: harness.surface } })
  ;(globalThis as Record<string, unknown>).window = target
  t.after(() => { delete (globalThis as Record<string, unknown>).window })
  const path = '../../../dsh-chamber-client-core/src/runtime-management.ts'
  const store: typeof import('../../../dsh-chamber-client-core/src/runtime-management.ts') = await import(`${path}?replacement`)
  const ready = () => target.dispatchEvent(new Event('dsh-chamber:sidecar-ready'))
  const snapshots: Array<RuntimePhase | undefined> = []
  const first = store.subscribeRuntimeState(() => snapshots.push(store.getRuntimeState()?.phase))
  const second = store.subscribeRuntimeState(() => {})
  reads[0]!(runtimeState('idle'))
  await Promise.resolve()
  target.dispatchEvent(new Event('focus'))
  target.dispatchEvent(new Event('dsh-chamber:shell-visibility'))
  assert.equal(reads.length, 1)
  ready()
  assert.equal(store.getRuntimeState(), null)
  assert.equal(runtimeBlocksLocalStart(store.getRuntimeState(), true), true)
  assert.equal(reads.length, 2)
  ready()
  assert.equal(reads.length, 3)
  reads[1]!(runtimeState('idle'))
  await Promise.resolve()
  assert.equal(store.getRuntimeState(), null, 'a retired read cannot reopen local start')
  harness.push(runtimeState('applying'))
  reads[2]!(runtimeState('idle'))
  await Promise.resolve()
  assert.equal(store.getRuntimeState()?.phase, 'applying', 'the new push wins over its own hydration')
  assert.deepEqual(snapshots, ['idle', undefined, 'applying'])
  assert.deepEqual(harness.counts(), { subscriptions: 1, unsubscriptions: 0 })
  first()
  second()
  ready()
  assert.equal(reads.length, 3, 'no read without a consumer')
  assert.deepEqual(harness.counts(), { subscriptions: 1, unsubscriptions: 1 })
})

test('runtime store tears down and retries after a transient hydration failure', async () => {
  const scheduled: Array<() => void> = []
  let stateCalls = 0
  const harness = surfaceHarness(Promise.resolve(runtimeState('idle')), () => {
    stateCalls += 1
    return stateCalls === 1
      ? Promise.reject(new Error('transient IPC failure'))
      : Promise.resolve(runtimeState('idle'))
  })
  const store = new RuntimeStateStore({
    resolveSurface: () => harness.surface,
    schedule: (callback) => {
      scheduled.push(callback)
      return 1 as unknown as ReturnType<typeof setTimeout>
    },
    cancel: () => {},
    retryAttempts: 2,
  })
  const off = store.subscribe(() => {})
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(scheduled.length, 1)
  assert.deepEqual(harness.counts(), { subscriptions: 1, unsubscriptions: 1 })

  scheduled.shift()?.()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(store.getSnapshot()?.phase, 'idle')
  assert.deepEqual(harness.counts(), { subscriptions: 2, unsubscriptions: 1 })
  off()
  assert.equal(harness.counts().unsubscriptions, 2)
})

test('sidecar readiness cancels a failed attachment retry and probes the replacement immediately', async () => {
  const harness = surfaceHarness(Promise.resolve(runtimeState('applying')))
  let available = false
  const timers = new Set<() => void>()
  const store = new RuntimeStateStore({
    resolveSurface: () => available ? harness.surface : null,
    schedule: callback => {
      timers.add(callback)
      return callback as unknown as ReturnType<typeof setTimeout>
    },
    cancel: timer => { timers.delete(timer as unknown as () => void) },
  })
  const stop = store.subscribe(() => {})
  assert.equal(timers.size, 1)
  available = true
  store.invalidate()
  assert.equal(timers.size, 0)
  await Promise.resolve()
  assert.equal(store.getSnapshot()?.phase, 'applying')
  assert.deepEqual(harness.counts(), { subscriptions: 1, unsubscriptions: 0 })
  stop()
})

// ── Gateway/local action-gate parity (design 18 §3.6/§9.3) ───────────────────
// The two runtime shapes gate the SAME action vocabulary from different authorities
// (local: the main-process RuntimeState store; gateway: the polled
// /chamber/runtime status). A branch merge is only defensible against one gate
// truth table, so these cases pin the states where the shapes must agree — and
// the recovery-phase differences a merge has to decide first (second case below;
// they are NOT claimed to be equivalent).

/** The seven action families both shapes expose (local action ids ↔ gateway gates). */
interface ActionParity {
  versionMutation: boolean
  restoreBuiltin: boolean
  applyNow: boolean
  retryApply: boolean
  retryRestore: boolean
  recoverMetadata: boolean
  restart: boolean
}

function localParity(state: RuntimeState): ActionParity {
  const actions = new Set(runtimeAllowedActions(state))
  return {
    versionMutation: actions.has('select-version'),
    restoreBuiltin: actions.has('reset-builtin'),
    applyNow: actions.has('apply-now'),
    retryApply: actions.has('retry-apply'),
    retryRestore: actions.has('retry-restore'),
    recoverMetadata: actions.has('recover-metadata'),
    restart: actions.has('restart-dsh'),
  }
}

function gatewayParity(status: RemoteRuntimeStatus): ActionParity {
  const gates = remoteRuntimeActionGates(status, false)
  return {
    versionMutation: !gates.mutationDisabled,
    restoreBuiltin: !gates.restoreBuiltinDisabled,
    applyNow: !gates.applyNowDisabled,
    retryApply: !gates.retryApplyDisabled,
    retryRestore: !gates.retryRestoreDisabled,
    recoverMetadata: !gates.recoverMetadataDisabled,
    restart: !gates.restartDisabled,
  }
}

test('action parity: equivalent gateway/local states offer the same action families', () => {
  const cases: Array<[string, RuntimeState, RemoteRuntimeStatus]> = [
    ['idle', runtimeState('idle', { hasOverride: true }), gatewayStatus()],
    ['available', runtimeState('available', { hasOverride: true }), gatewayStatus()],
    ['applied (the gateway folds it into idle)', runtimeState('applied', { hasOverride: true }), gatewayStatus()],
    [
      'pending',
      runtimeState('pending', { source: 'user', hasOverride: true, pending: '1.1.0' }),
      gatewayStatus({ phase: 'pending', pending: '1.1.0' }),
    ],
    ['installing (busy)', runtimeState('installing'), gatewayStatus({ phase: 'installing' })],
    ['env-selected tree', runtimeState('idle', { source: 'env' }), gatewayStatus({ source: 'env' })],
    ['read-only platform', runtimeState('idle', { managementSupported: false }), gatewayStatus({ mutationsAllowed: false })],
    ['restart in flight', runtimeState('checking'), gatewayStatus({ restart: 'running' })],
    [
      'failed operation',
      runtimeState('failed', { error: 'boom', hasOverride: true }),
      gatewayStatus({ operationError: 'boom' }),
    ],
  ]
  for (const [name, localState, remote] of cases) {
    assert.deepEqual(gatewayParity(remote), localParity(localState), 'action families must agree in ' + name)
  }
})

test('action parity: recovery-phase differences stay explicit for the merge decision', () => {
  // applying: the local escape hatch may abort the activation, while the gateway
  // keeps restore-builtin disabled throughout recovery (the server re-blocks an
  // armed reset against durable markers). Only this family differs.
  assert.deepEqual(localParity(runtimeState('applying', { source: 'user', hasOverride: true })), {
    versionMutation: false, restoreBuiltin: true, applyNow: false,
    retryApply: false, retryRestore: false, recoverMetadata: false, restart: false,
  })
  assert.deepEqual(gatewayParity(gatewayStatus({ phase: 'applying' })), {
    versionMutation: false, restoreBuiltin: false, applyNow: false,
    retryApply: false, retryRestore: false, recoverMetadata: false, restart: false,
  })
  // snapshot-failed: both expose the matching retry-apply; only the local shape
  // keeps the reset escape hatch.
  assert.deepEqual(localParity(runtimeState('snapshot-failed', { canRetryApply: true })), {
    versionMutation: false, restoreBuiltin: true, applyNow: false,
    retryApply: true, retryRestore: false, recoverMetadata: false, restart: false,
  })
  assert.deepEqual(gatewayParity(gatewayStatus({ phase: 'snapshot-failed' })), {
    versionMutation: false, restoreBuiltin: false, applyNow: false,
    retryApply: true, retryRestore: false, recoverMetadata: false, restart: false,
  })
  // restore-blocked: the local projection surfaces the mandatory data restore on
  // its 'failed' phase (ordinary failed actions stay alongside it), while the
  // gateway projects recovery as the ONLY mutation — the merge must decide the one
  // policy both authorities can enforce.
  assert.deepEqual(
    localParity(runtimeState('failed', { canRetryRestore: true, restoreOutcome: 'incomplete', hasOverride: true })),
    {
      versionMutation: true, restoreBuiltin: true, applyNow: false,
      retryApply: false, retryRestore: true, recoverMetadata: false, restart: true,
    },
  )
  assert.deepEqual(gatewayParity(gatewayStatus({ phase: 'restore-blocked' })), {
    versionMutation: false, restoreBuiltin: false, applyNow: false,
    retryApply: false, retryRestore: true, recoverMetadata: false, restart: false,
  })
})
