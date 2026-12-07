/**
 * apply-phase.ts tests (design 18 §3.3/§3.4) — the activation transaction at
 * the ApplyDeps seam, driven through the canonical RunPhaseFixture
 * (test/support/run-phase-fixture.ts + test/support/fake-adapter.ts). There is no second
 * hand-rolled deps mock: `fixture.makeApplyDeps()` is the single ApplyDeps
 * implementation shared with apply-now.test.ts (the end-to-end startup-entry
 * layer), and per-test probe scripts inject the candidate/rollback-verification
 * outcomes explicitly.
 *
 * Covered here: validateTarget rejection, the lazy expected-set seam (full
 * and partial seed plus the stale-expectation negative control), probe-failure
 * rollback ordering, failed-stop preservation, builtin-fallback probe naming,
 * rollback target selection, restore-incomplete, prepared-replay idempotence,
 * nextIntent preservation, manual-rollback journaling and rollback-probe
 * routing. The activation-sequence, delayed-verdict and snapshot-failure
 * variants live in apply-now.test.ts (fixture.makeApplyDeps() + applyPending).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyPendingVersion } from '../../src/apply-phase.ts'
import { HOST_IDENTITY_PROBE_ROLE, activationProbeNamesForDomains, REQUIRED_ACTIVATION_PROBES, type ProbeResult } from '../../src/activation-gate.ts'
import { HOST_IDENTITY_METHOD } from '@dsh-chamber/dsh-chamber-wire/host-identity'
import { journalBuilder } from '../support/store-fixtures.ts'
import { RunPhaseFixture, type RunPhaseEvent } from '../support/run-phase-fixture.ts'

const pass = (): ProbeResult[] => REQUIRED_ACTIVATION_PROBES.map(name => name === HOST_IDENTITY_PROBE_ROLE
  ? { name: HOST_IDENTITY_METHOD, role: HOST_IDENTITY_PROBE_ROLE, ok: true }
  : { name, ok: true })
const fail = (): ProbeResult[] =>
  pass().map(probe => (probe.role ?? probe.name) === HOST_IDENTITY_PROBE_ROLE ? { ...probe, ok: false } : probe)

type ProbeScriptEntry = ProbeResult[] | 'pass' | 'fail'

/** Script probe outcomes per call: 1st/2nd = candidate observe + delayed
 * verdict, 3rd = rollback verification. The last entry repeats forever. */
function scriptProbes(fixture: RunPhaseFixture, script: ProbeScriptEntry[]): void {
  let call = 0
  fixture.setProbe(async () => {
    const entry = script[Math.min(call, script.length - 1)]
    call += 1
    return entry === 'pass' ? pass() : entry === 'fail' ? fail() : entry
  })
}

/** applyPendingVersion over the canonical apply-phase fixture fields; callers
 *  override only the field their case varies. */
function apply(
  fixture: RunPhaseFixture,
  overrides: Partial<Parameters<typeof applyPendingVersion>[0]> = {},
): ReturnType<typeof applyPendingVersion> {
  return applyPendingVersion({
    pendingVersion: '0.2.0',
    builtinVersion: '0.1.1-rc.2',
    compatibilityFloor: fixture.compatibilityFloor,
    sourceVersion: '0.1.1-rc.2',
    knownGoodVersion: null,
    deps: fixture.makeApplyDeps(),
    ...overrides,
  })
}

function switchVersions(fixture: RunPhaseFixture): Array<string | null> {
  return fixture.events
    .filter((e): e is Extract<RunPhaseEvent, { kind: 'switch' }> => e.kind === 'switch')
    .map(e => e.version)
}

const durableJournal = journalBuilder({
  targetVersion: '0.2.0',
  sourceVersion: '0.1.0',
  knownGoodVersion: '0.1.0',
  preSwapSnapshotName: '0.1.0-pre',
})

test('validateTarget rejection is a loud target-invalid failure — no snapshot, no switch', async () => {
  const fixture = new RunPhaseFixture({ pointer: '0.1.1-rc.2' })
  const deps = fixture.makeApplyDeps()
  deps.validateTarget = () => ({ ok: false, error: 'tree rejected by the host gate' })
  const outcome = await applyPendingVersion({
    pendingVersion: '0.2.0', builtinVersion: '0.1.1-rc.2', compatibilityFloor: fixture.compatibilityFloor,
    sourceVersion: '0.1.1-rc.2', knownGoodVersion: null,
    deps,
  })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.failureKind, 'target-invalid')
  assert.equal(outcome.retainPending, true)
  assert.equal(outcome.retryAction, 'apply')
  assert.match(outcome.error ?? '', /待应用运行时树无效/)
  assert.equal(fixture.snapshotCalls, 0)
  assert.equal(fixture.switchCalls, 0)
})

const FULL_SEED_DOMAINS = ['clientGraph/graph', 'gitWorktree/previewCreate', 'archiveCleanup/probe', 'openInApp/probe'] as const
const PARTIAL_SEED_DOMAINS = ['clientGraph/graph', 'archiveCleanup/probe'] as const

/**
 * The verdict's expected name set must be resolved AFTER the
 * probe attempt, because the probe is the landing site of the candidate spawn
 * and the desktop host publishes its seeded chamber domains from inside that
 * spawn (cp.seededProbeDomains is written by the spawn thunk only). Capturing
 * the value while the ApplyDeps object is built freezes the cold-start empty
 * table, so the freshly seeded run (the full 8-name set) never passes the exact-set check
 * and a healthy activation rolls back. These tests drive the real ordering:
 * `probeExpectedNames` is a lazy reader of the host's domain table.
 */
test('P0: rollback verification probes also resolve the expectation after each run', async () => {
  const fixture = new RunPhaseFixture({ pointer: '0.1.1-rc.2' })
  const deps = fixture.makeApplyDeps()
  let seededDomains: readonly string[] = []
  const expectedSnapshots: string[][] = []
  let calls = 0
  deps.probe = async () => {
    calls += 1
    seededDomains = [...PARTIAL_SEED_DOMAINS]
    // Candidate observe (1) → confirm-fail (2); the third attempt is the
    // rollback verification and must pass.
    return activationProbeNamesForDomains(seededDomains).map(name => name === HOST_IDENTITY_PROBE_ROLE
      ? { name: HOST_IDENTITY_METHOD, role: HOST_IDENTITY_PROBE_ROLE, ok: calls >= 3 }
      : { name, ok: calls >= 3 })
  }
  deps.probeExpectedNames = () => {
    const names = activationProbeNamesForDomains(seededDomains)
    expectedSnapshots.push([...names])
    return names
  }
  const outcome = await apply(fixture, { deps, knownGoodVersion: '0.1.1-rc.2' })
  // Without the lazy seam the stale 4-name expectation makes the rollback
  // verification fail too, escalating to the builtin-terminal outcome.
  assert.equal(outcome.status, 'rolled-back')
  assert.equal(outcome.runtimeBlocked, false)
  assert.equal(expectedSnapshots.length, 3)
  for (const snapshot of expectedSnapshots) {
    assert.deepEqual(snapshot, [...activationProbeNamesForDomains(PARTIAL_SEED_DOMAINS)])
  }
})

test('P0 control: the stale pre-spawn (empty-table) expectation rolls the same healthy run back', async () => {
  // The cold-start table ([]) frozen into the verdict while the spawned candidate
  // answers the full seeded set: the defect the lazy seam removes, kept as the
  // negative control.
  const fixture = new RunPhaseFixture({ pointer: '0.1.1-rc.2' })
  const deps = fixture.makeApplyDeps()
  deps.probe = async () => activationProbeNamesForDomains(FULL_SEED_DOMAINS).map(name => name === HOST_IDENTITY_PROBE_ROLE
    ? { name: HOST_IDENTITY_METHOD, role: HOST_IDENTITY_PROBE_ROLE, ok: true }
    : { name, ok: true })
  deps.probeExpectedNames = () => activationProbeNamesForDomains([])
  const outcome = await apply(fixture, { deps, knownGoodVersion: '0.1.1-rc.2' })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.runtimeBlocked, true)
  assert.equal(outcome.failureKind, 'terminal')
  assert.equal(fixture.switchCalls > 0, true)
})

test('probe fail → rolled-back, restore called, switch back to source (known-good)', async () => {
  const fixture = new RunPhaseFixture({ pointer: '0.1.1-rc.2' })
  scriptProbes(fixture, ['fail', 'fail', 'pass'])
  const outcome = await apply(fixture, { knownGoodVersion: '0.1.1-rc.2' })
  assert.equal(outcome.status, 'rolled-back')
  assert.equal(fixture.restoreCalls, 1)
  // The rollback restores the resolved pre-swap snapshot of the SOURCE tree
  // (snapshot(sourceVersion) → preSwapSnapshotName → resolved path).
  const restore = fixture.events.find(e => e.kind === 'restore')
  assert.equal(restore?.snapshot, '/snap/0.1.1-rc.2-pre-swap')
  assert.deepEqual(switchVersions(fixture), ['0.2.0', '0.1.1-rc.2']) // pending then rollback to source
})

test('probe failure stops the host before pointer/data rollback', async () => {
  const fixture = new RunPhaseFixture({ pointer: null })
  scriptProbes(fixture, ['fail', 'fail', 'pass'])
  await apply(fixture, { builtinVersion: '0.1.0', sourceVersion: '0.1.0', sourceIsBuiltin: true })
  assert.deepEqual(fixture.events.map(e => e.kind), ['snapshot', 'switch', 'probe', 'probe', 'stop', 'switch', 'restore', 'probe'])
  assert.deepEqual(switchVersions(fixture), ['0.2.0', null])
})

test('failed host stop preserves pointer and snapshot data', async () => {
  const fixture = new RunPhaseFixture({ stopHostThrows: true, pointer: '0.1.0' })
  scriptProbes(fixture, ['fail', 'fail'])
  const outcome = await apply(fixture, { sourceVersion: '0.1.0', knownGoodVersion: '0.1.0' })
  assert.equal(outcome.status, 'failed')
  assert.equal(fixture.switchCalls, 1)
  assert.equal(fixture.restoreCalls, 0)
  assert.match(outcome.error ?? '', /未触碰数据/)
})

test('rollback target probe failure falls to builtin once and ends loud', async () => {
  const fixture = new RunPhaseFixture({ pointer: '0.2.0' })
  fixture.setProbe(async () => fail())
  const outcome = await apply(fixture, { pendingVersion: '0.3.0', sourceVersion: '0.2.0', sourceWasKnownGood: true, knownGoodVersion: '0.2.0' })
  assert.equal(outcome.status, 'failed')
  assert.deepEqual(switchVersions(fixture), ['0.3.0', '0.2.0', null])
  assert.match(outcome.error ?? '', /内建运行时探针均失败/)
  // The verdict names the failing probe: "probe failed" with no name is an
  // invisible failure.
  assert.match(outcome.error ?? '', /内建：desktopFiles\/canOpen/)
  assert.equal(outcome.retainPending, true)
  assert.equal(outcome.retryAction, 'apply')
  assert.equal(outcome.runtimeBlocked, true)
})

test('a resumed builtin fallback that fails again names the failing probe', async () => {
  // resumed mid-rollback with no trusted target: the fallback probe IS the
  // builtin tree, so a second failure is terminal and must still name the probe
  const journal = durableJournal('rollback-needed', { rollbackTarget: null })
  const fixture = new RunPhaseFixture({ pointer: '0.2.0', journal: { kind: 'valid', journal } })
  fixture.setProbe(async () => fail())
  const outcome = await apply(fixture, { pendingVersion: journal.targetVersion, sourceVersion: '0.2.0', sourceWasKnownGood: true, knownGoodVersion: '0.2.0', journal })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.failureKind, 'terminal')
  assert.match(outcome.error ?? '', /内建回退运行时探针失败/)
  assert.match(outcome.error ?? '', /desktopFiles\/canOpen/)
})

test('rollback target falls to known-good when source not trusted', async () => {
  const fixture = new RunPhaseFixture({ pointer: '0.2.0' })
  scriptProbes(fixture, ['fail', 'fail', 'pass'])
  const outcome = await apply(fixture, { pendingVersion: '0.3.0', sourceVersion: '0.2.0', knownGoodVersion: '0.1.1-rc.2' })
  assert.equal(outcome.status, 'rolled-back')
  assert.deepEqual(switchVersions(fixture), ['0.3.0', '0.1.1-rc.2']) // source not trusted → known-good
})

test('restore incomplete → rolled-back with loud error', async () => {
  const fixture = new RunPhaseFixture({ restoreOutcome: 'incomplete', pointer: '0.1.1-rc.2' })
  scriptProbes(fixture, ['fail', 'fail'])
  const outcome = await apply(fixture, { knownGoodVersion: '0.1.1-rc.2' })
  assert.equal(outcome.status, 'rolled-back')
  assert.match(outcome.error ?? '', /数据恢复未完成/)
  assert.equal(outcome.retainPending, true)
  assert.equal(outcome.retryAction, 'restore')
  assert.equal(outcome.runtimeBlocked, true)
})

test('phase writes preserve a concurrently queued reset-builtin intent', async () => {
  const active = durableJournal('prepared')
  const queued = {
    targetVersion: '0.1.1-rc.2', targetIsBuiltin: true, manualRollback: false, intentKind: 'reset-builtin' as const,
  }
  const fixture = new RunPhaseFixture({
    pointer: '0.2.0',
    journal: { kind: 'valid', journal: { ...active, nextIntent: queued } },
  })
  fixture.setProbe(async () => pass())
  const outcome = await apply(fixture, { sourceVersion: '0.1.0', sourceWasKnownGood: true, knownGoodVersion: '0.1.0', journal: active })
  assert.equal(outcome.status, 'applied')
  assert.deepEqual(fixture.journalWrites.at(-1)?.nextIntent, queued)
})

test('manual rollback journals target snapshot and stash before switching, then restores target data', async () => {
  const fixture = new RunPhaseFixture({
    pointer: '0.2.0',
    probeResults: pass(),
    manualRollbackPaths: { snapshotPath: '/snap/0.1.0-historical', stashPath: '/stash/0.1.0-current' },
  })
  const outcome = await apply(fixture, { pendingVersion: '0.1.0', sourceVersion: '0.2.0', sourceWasKnownGood: true, knownGoodVersion: '0.2.0', manualRollback: true })
  assert.equal(outcome.status, 'applied')
  assert.deepEqual(fixture.events.slice(0, 3).map(e => e.kind), ['snapshot', 'prepare-manual', 'switch'])
  assert.deepEqual(fixture.journalWrites.slice(0, 3).map(j => j.phase), ['prepared', 'switched', 'manual-restoring'])
  // Interleaving is load-bearing: the prepared journal is durable before the
  // pointer moves, and the manual-restoring phase is journaled before the
  // target data restore begins.
  const preparedAt = fixture.journalWrites.findIndex(j => j.phase === 'prepared')
  const switchAt = fixture.events.findIndex(e => e.kind === 'switch')
  const manualRestoringAt = fixture.journalWrites.findIndex(j => j.phase === 'manual-restoring')
  const restoreAt = fixture.events.findIndex(e => e.kind === 'restore')
  assert.ok(preparedAt !== -1 && preparedAt < switchAt, 'prepared journal precedes the pointer switch')
  assert.ok(manualRestoringAt !== -1 && manualRestoringAt < restoreAt, 'manual-restoring journal precedes the data restore')
  const restore = fixture.events.find(e => e.kind === 'restore')
  assert.equal(restore?.snapshot, '/snap/0.1.0-historical')
  const last = fixture.journalWrites.at(-1)
  assert.equal(last?.manualDataSnapshotName, '0.1.0-historical')
  assert.equal(last?.preRollbackStashName, '0.1.0-current')
})

/** Probe calls in order as [version, isBuiltin]. */
function probed(fixture: RunPhaseFixture): Array<[string, boolean]> {
  return fixture.events
    .filter((e): e is Extract<RunPhaseEvent, { kind: 'probe' }> => e.kind === 'probe')
    .map(e => [e.version, e.isBuiltin])
}

const floorJournal = journalBuilder({
  targetVersion: '0.1.0',
  sourceVersion: '0.2.0',
  knownGoodVersion: '0.2.0',
  preSwapSnapshotName: '0.2.0-pre-swap',
})

test('M02 T7: a pending target below the compatibility floor never snapshots or switches the pointer', async () => {
  const fixture = new RunPhaseFixture({ pointer: '0.2.0', compatibilityFloor: '0.2.0' })
  const outcome = await apply(fixture, { pendingVersion: '0.1.0', builtinVersion: '0.2.0', sourceVersion: '0.2.0' })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.failureKind, 'target-invalid')
  assert.equal(outcome.retainPending, true)
  assert.equal(outcome.runtimeBlocked, false)
  assert.equal(outcome.retryAction, 'apply')
  assert.match(outcome.error ?? '', /低于兼容下限/)
  assert.equal(fixture.snapshotCalls, 0)
  assert.equal(fixture.switchCalls, 0)
  assert.equal(fixture.journalWrites.length, 0)
})

test('M02 T8: a persisted rollback target below the floor degrades to the builtin tree without probing the old tree', async () => {
  // source 0.2.0 is known-good and becomes the rollback target, but it is below
  // the floor: the data restore completes first, then the transaction must go
  // straight to the builtin (floor) block — no old-tree probe, no old-tree keep.
  const fixture = new RunPhaseFixture({ pointer: '0.2.0', compatibilityFloor: '0.2.1' })
  scriptProbes(fixture, ['fail', 'fail', 'pass'])
  const outcome = await apply(fixture, {
    pendingVersion: '0.3.0', builtinVersion: '0.2.1', sourceVersion: '0.2.0', knownGoodVersion: '0.2.0',
  })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.failureKind, 'terminal')
  assert.equal(outcome.retryAction, null)
  assert.equal(outcome.runtimeBlocked, false)
  assert.equal(outcome.retainPending, false)
  assert.match(outcome.error ?? '', /回退目标低于兼容下限，已落内建运行时/)
  assert.doesNotMatch(outcome.error ?? '', /可信回退目标探针失败/, 'the floor degradation must not reuse the probe-failure copy')
  assert.deepEqual(switchVersions(fixture), ['0.3.0', '0.2.0', null])
  assert.equal(switchVersions(fixture).filter(version => version === null).length, 1, 'switchPointer(null) exactly once')
  assert.equal(fixture.restoreCalls, 1, 'the pre-swap data restore still ran before the builtin degradation')
  assert.deepEqual(probed(fixture), [
    ['0.3.0', false],
    ['0.3.0', false],
    ['0.2.1', true],
  ])
  assert.equal(probed(fixture).some(([version]) => version === '0.2.0'), false, 'the below-floor rollback tree is never probed')
})

test('M02 T8b: the degraded builtin tree failing its probe is a loud runtimeBlocked dead end', async () => {
  const fixture = new RunPhaseFixture({ pointer: '0.2.0', compatibilityFloor: '0.2.1' })
  scriptProbes(fixture, ['fail', 'fail', 'fail'])
  const outcome = await apply(fixture, {
    pendingVersion: '0.3.0', builtinVersion: '0.2.1', sourceVersion: '0.2.0', knownGoodVersion: '0.2.0',
  })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.failureKind, 'terminal')
  assert.equal(outcome.runtimeBlocked, true)
  assert.equal(outcome.retainPending, true)
  assert.equal(outcome.retryAction, 'apply')
  assert.match(outcome.error ?? '', /内建：desktopFiles\/canOpen/)
  assert.deepEqual(switchVersions(fixture), ['0.3.0', '0.2.0', null])
})

test('P3-7: an invalid rollback tree below the floor still degrades to builtin (floor judged before validateTarget)', async () => {
  // The old tree is BOTH invalid and below the floor: its validity must not preempt the
  // floor degradation, because a floor-refused tree is never probed.
  const journal = floorJournal('restore-complete', { rollbackTarget: '0.1.0' })
  const fixture = new RunPhaseFixture({
    pointer: '0.1.0', journal: { kind: 'valid', journal }, compatibilityFloor: '0.2.0', builtinVersion: '0.2.0',
  })
  const deps = fixture.makeApplyDeps()
  const validations: Array<[string, boolean]> = []
  deps.validateTarget = (version, isBuiltin) => {
    validations.push([version, isBuiltin])
    return version === '0.1.0'
      ? { ok: false as const, error: 'the old tree is missing' }
      : { ok: true as const }
  }
  scriptProbes(fixture, ['pass'])
  const outcome = await apply(fixture, {
    pendingVersion: journal.targetVersion, builtinVersion: '0.2.0', sourceVersion: '0.1.0',
    sourceWasKnownGood: true, knownGoodVersion: '0.1.0', journal, deps,
  })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.failureKind, 'terminal')
  assert.equal(outcome.retryAction, null)
  assert.equal(outcome.runtimeBlocked, false)
  assert.match(outcome.error ?? '', /回退目标低于兼容下限，已落内建运行时/)
  assert.deepEqual(validations, [['0.2.0', true]], 'the floor-refused tree is never validated')
  assert.deepEqual(switchVersions(fixture), [null])
  assert.deepEqual(probed(fixture), [['0.2.0', true]])
})

test('P3-7: a resumed fallback-builtin journal derives the floor degradation from immutable facts', async () => {
  // The stored rollback target was cleared when the journal advanced; the pre-swap facts
  // still prove it was below the floor, so the message must stay the floor copy.
  const journal = journalBuilder({
    targetVersion: '0.3.0', sourceVersion: '0.1.0', knownGoodVersion: '0.1.0',
    preSwapSnapshotName: '0.1.0-pre-swap',
  })('fallback-builtin', { rollbackTarget: null })
  const fixture = new RunPhaseFixture({
    pointer: null, journal: { kind: 'valid', journal }, compatibilityFloor: '0.2.0', builtinVersion: '0.2.0',
  })
  scriptProbes(fixture, ['pass'])
  const outcome = await apply(fixture, {
    pendingVersion: '0.3.0', builtinVersion: '0.2.0', sourceVersion: '0.1.0',
    sourceWasKnownGood: true, knownGoodVersion: '0.1.0', journal,
  })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.failureKind, 'terminal')
  assert.match(outcome.error ?? '', /回退目标低于兼容下限，已落内建运行时/)
  assert.doesNotMatch(outcome.error ?? '', /可信回退目标探针失败/)
  assert.deepEqual(probed(fixture), [['0.2.0', true]])
})

test('M02 T14: a resumed switched journal below the floor is refused before probing; the pointer decides runtimeBlocked', async () => {
  const journal = floorJournal('switched')
  // Already-switched pointer: the old tree is the live selection, so the host is blocked.
  const switched = new RunPhaseFixture({
    pointer: '0.1.0', journal: { kind: 'valid', journal }, compatibilityFloor: '0.2.0', builtinVersion: '0.2.0',
  })
  const blocked = await apply(switched, {
    pendingVersion: '0.1.0', builtinVersion: '0.2.0', sourceVersion: '0.2.0', knownGoodVersion: '0.2.0', journal,
  })
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.failureKind, 'target-invalid')
  assert.equal(blocked.retainPending, true)
  assert.equal(blocked.runtimeBlocked, true)
  assert.equal(blocked.swapAttempted, true)
  assert.match(blocked.error ?? '', /journal 目标 0.1.0 低于兼容下限: 0\.1\.0 is below the compatibility floor 0\.2\.0/)
  assert.equal(switched.events.length, 0, 'no probe/switch/stop side effect before the refusal')

  // Pointer not switched yet: the journal evidence is retained but nothing is blocked.
  const pendingPointer = new RunPhaseFixture({
    pointer: '0.2.0', journal: { kind: 'valid', journal }, compatibilityFloor: '0.2.0', builtinVersion: '0.2.0',
  })
  const retained = await apply(pendingPointer, {
    pendingVersion: '0.1.0', builtinVersion: '0.2.0', sourceVersion: '0.2.0', knownGoodVersion: '0.2.0', journal,
  })
  assert.equal(retained.status, 'failed')
  assert.equal(retained.failureKind, 'target-invalid')
  assert.equal(retained.retainPending, true)
  assert.equal(retained.runtimeBlocked, false)
  assert.equal(retained.swapAttempted, false)
  assert.equal(pendingPointer.events.length, 0)
})

test('M02 T14: a resumed restoring journal whose rollback target is below the floor restores data then degrades to builtin', async () => {
  const journal = journalBuilder({
    targetVersion: '0.3.0', sourceVersion: '0.1.0', knownGoodVersion: '0.1.0', preSwapSnapshotName: '0.1.0-pre-swap',
  })('restoring', { rollbackTarget: '0.1.0' })
  const fixture = new RunPhaseFixture({
    pointer: '0.1.0', journal: { kind: 'valid', journal }, compatibilityFloor: '0.2.0', builtinVersion: '0.2.0',
  })
  scriptProbes(fixture, ['pass'])
  const outcome = await apply(fixture, {
    pendingVersion: '0.3.0', builtinVersion: '0.2.0', sourceVersion: '0.1.0', knownGoodVersion: '0.1.0', journal,
  })
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.failureKind, 'terminal')
  assert.equal(outcome.retryAction, null)
  assert.equal(outcome.runtimeBlocked, false)
  assert.equal(fixture.restoreCalls, 1, 'the resumed data restore completes before the floor degradation')
  assert.deepEqual(switchVersions(fixture), [null])
  assert.deepEqual(probed(fixture), [['0.2.0', true]], 'only the builtin tree is probed')
})
