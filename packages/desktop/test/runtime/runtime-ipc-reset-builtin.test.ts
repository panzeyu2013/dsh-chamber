/**
 * G-11.1 reset-builtin restore-state precheck through the registered IPC handler:
 * half/incomplete/corrupt mapping, read-only marker inspection, and the applying-queue bypass.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readActivationJournalState, writeActivationJournal } from '@dsh-chamber/dsh-runtime'
import { IPC_CHANNELS } from '../../ipc-events.ts'
import { registerRuntimeHandlersC } from '../../shell-ipc-runtime.ts'

const BUNDLED = '0.2.0'

function makeFixture(root: string, stateOverrides: Record<string, unknown> = {}, busy = false) {
  const localDshHome = join(root, 'state', 'dsh-home')
  const calls = {
    blocked: [] as Array<{ reason: string; patch?: Record<string, unknown>; meta?: { cause?: string; retryable?: boolean } }>,
    startup: 0,
    recover: 0,
    begin: 0,
    end: 0,
  }
  const handlers = new Map<string, (args: unknown) => Promise<unknown>>()
  const state = {
    phase: 'idle',
    source: 'user',
    hasOverride: true,
    managementSupported: true,
    runtimeBlocked: false,
    canRetryRestore: false,
    canRetryApply: false,
    restoreOutcome: 'none',
    ...stateOverrides,
  }
  const ctx = {
    deps: {
      ipc: { handle(channel: string, handler: (args: unknown) => Promise<unknown>) { handlers.set(channel, handler) } },
      ctx: {
        authoritativeMetadataRecoveryStatus: () => null,
        bundledRuntimeVersion: BUNDLED,
        localDshHome,
        publishBlockedStartup: async (reason: string, patch?: Record<string, unknown>, meta?: { cause?: string; retryable?: boolean }) => {
          calls.blocked.push({ reason, ...(patch === undefined ? {} : { patch }), ...(meta === undefined ? {} : { meta }) })
        },
        readApplyNowGateInput: () => ({ ok: false }),
        runRuntimeStartup: async () => { calls.startup += 1 },
        runUserMetadataRecovery: async () => { calls.recover += 1; return null },
        runtimeActionAllowed: () => true,
        runtimeBaseDir: root,
        runtimeController: { getState: () => state },
        runtimeOperationBusy: () => busy,
        runtimeOperationSlot: {
          begin: () => { calls.begin += 1 },
          end: () => { calls.end += 1 },
          inFlight: () => (busy ? Promise.resolve(null) : null),
        },
        runtimeWriterFence: { busy: false, tryAcquire: () => ({ release: () => {} }) },
        selectedJournalIntent: () => null,
        stopLocalDsh: async () => {},
      },
    },
    confirmRuntimeMutation: async () => true,
    quittingLeaf: () => false,
  }
  registerRuntimeHandlersC(ctx as unknown as Parameters<typeof registerRuntimeHandlersC>[0])
  const handler = handlers.get(IPC_CHANNELS.RUNTIME_RESET_BUILTIN)
  assert.ok(handler !== undefined, 'reset-builtin handler registered')
  return { handler, calls, state, localDshHome }
}

function markerPath(root: string): string {
  return join(root, 'dsh-runtime', 'restore-in-progress')
}

function legacyMarker(root: string, snapshotPath: string): void {
  mkdirSync(join(root, 'dsh-runtime'), { recursive: true })
  writeFileSync(markerPath(root), JSON.stringify({ snapshotPath, startedAt: 0 }), 'utf8')
}

function validJournal(root: string): void {
  writeActivationJournal(root, {
    schemaVersion: 1,
    phase: 'applied-monitoring',
    targetVersion: '0.3.0',
    targetIsBuiltin: false,
    manualRollback: false,
    intentKind: 'version-switch',
    sourceVersion: BUNDLED,
    sourceIsBuiltin: true,
    sourceWasKnownGood: true,
    knownGoodVersion: null,
    preSwapSnapshotName: '0.2.0-1700000000000',
    manualDataSnapshotName: null,
    preRollbackStashName: null,
    rollbackTarget: null,
    nextIntent: null,
    startedAt: '2026-08-23T09:00:00.000Z',
    updatedAt: '2026-08-23T09:01:00.000Z',
  })
}

test('reset-builtin: legacy marker with a published snapshot maps to half + retryable metadata block without writing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-reset-half-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const snapshot = join(root, 'dsh-runtime', 'snapshots', '1.0.0-123')
  mkdirSync(snapshot, { recursive: true })
  legacyMarker(root, snapshot)
  const before = readFileSync(markerPath(root), 'utf8')
  const f = makeFixture(root, { restoreOutcome: 'incomplete' })
  const result = await f.handler(undefined)
  assert.ok(result !== null)
  assert.equal(f.calls.blocked.length, 1)
  assert.deepEqual(f.calls.blocked[0]!.patch, { restoreOutcome: 'half', canRetryRestore: true, canRecoverMetadata: false })
  assert.deepEqual(f.calls.blocked[0]!.meta, { cause: 'metadata', retryable: true })
  assert.match(f.calls.blocked[0]!.reason, /重试恢复/u)
  assert.equal(f.calls.startup, 0, 'a blocked reset never starts the runtime')
  assert.equal(readFileSync(markerPath(root), 'utf8'), before, 'read-only inspection never rewrites the marker')
})

test('reset-builtin: legacy marker whose snapshot is not published maps to permanent incomplete', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-reset-incomplete-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  legacyMarker(root, join(root, 'dsh-runtime', 'snapshots', 'missing'))
  const f = makeFixture(root)
  await f.handler(undefined)
  assert.equal(f.calls.blocked.length, 1)
  assert.deepEqual(f.calls.blocked[0]!.patch, { restoreOutcome: 'incomplete', canRetryRestore: false, canRecoverMetadata: false })
  assert.deepEqual(f.calls.blocked[0]!.meta, { cause: 'metadata', retryable: false })
  assert.equal(f.calls.startup, 0)
})

test('reset-builtin: corrupt marker clears a stale restoreOutcome to none and preserves detail', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-reset-corrupt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'dsh-runtime'), { recursive: true })
  writeFileSync(markerPath(root), '{ not json', 'utf8')
  const f = makeFixture(root, { restoreOutcome: 'incomplete' })
  await f.handler(undefined)
  assert.equal(f.calls.blocked.length, 1)
  assert.deepEqual(f.calls.blocked[0]!.patch, { restoreOutcome: 'none', canRetryRestore: false, canRecoverMetadata: false })
  assert.deepEqual(f.calls.blocked[0]!.meta, { cause: 'metadata', retryable: false })
  assert.match(f.calls.blocked[0]!.reason, /restore marker parse invalid/u)
  assert.equal(f.calls.startup, 0)
})

test('reset-builtin: applying queue bypasses the restore precheck and queues the intent', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-reset-applying-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'dsh-runtime'), { recursive: true })
  writeFileSync(markerPath(root), '{ not json', 'utf8')
  validJournal(root)
  const f = makeFixture(root, { phase: 'applying' }, true)
  await f.handler(undefined)
  assert.equal(f.calls.blocked.length, 0, 'applying queue must not hit the restore-state block')
  assert.equal(f.calls.startup, 1, 'the queued reset runs startup after the in-flight applying settles')
  const journal = readActivationJournalState(root)
  assert.equal(journal.kind, 'valid')
  if (journal.kind === 'valid') {
    assert.equal(journal.journal.nextIntent?.intentKind, 'reset-builtin')
    assert.equal(journal.journal.nextIntent?.targetVersion, BUNDLED)
  }
})

test('reset-builtin: a failed activation-intent persistence blocks retryably and never starts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-reset-intent-fail-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'dsh-runtime', 'activation-journal.json'), { recursive: true })
  const f = makeFixture(root)
  await f.handler(undefined)
  assert.equal(f.calls.blocked.length, 1)
  assert.match(f.calls.blocked[0]!.reason, /无法持久化恢复内建事务/u)
  assert.deepEqual(f.calls.blocked[0]!.meta, { cause: 'runtime-gate', retryable: true })
  assert.equal(f.calls.startup, 0, 'a failed intent write must not start the runtime')
})

test('reset-builtin: no marker runs the normal confirm + intent + startup path', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-reset-none-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'dsh-runtime'), { recursive: true })
  const f = makeFixture(root)
  await f.handler(undefined)
  assert.equal(f.calls.blocked.length, 0)
  assert.equal(f.calls.startup, 1)
})
