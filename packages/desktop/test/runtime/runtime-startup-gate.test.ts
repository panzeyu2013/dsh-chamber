/**
 * G-01/G-04/G-06/G-07 LocalStartupGate pure unit tests (fake timers; platform-neutral).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LocalStartupGate,
  isAutoRetryableBlock,
  type LocalStartupGateDeps,
  type StartupGateProjection,
} from '../../runtime-startup-gate.ts'

function fixture(overrides: Partial<LocalStartupGateDeps> = {}) {
  const timers: Array<{ delayMs: number; callback: () => void; cleared: boolean }> = []
  const projections: StartupGateProjection[] = []
  let startupCalls = 0
  let reproveCalls = 0
  let quitting = false
  const runStartup = overrides.runStartup ?? (async () => {})
  const reproveLocalWriters = overrides.reproveLocalWriters
  const deps: LocalStartupGateDeps = {
    ...overrides,
    runStartup: async () => { startupCalls += 1; return runStartup() },
    reproveLocalWriters: async () => { reproveCalls += 1; return reproveLocalWriters?.() },
    isQuitting: () => quitting,
    onProjection: projection => projections.push(projection),
    setTimer: (callback, delayMs) => {
      const handle = { delayMs, callback, cleared: false }
      timers.push(handle)
      return handle
    },
    clearTimer: handle => { (handle as { cleared: boolean }).cleared = true },
  }
  const gate = new LocalStartupGate(deps, { blocked: true, reason: 'initial block' })
  return { gate, timers, projections, get startupCalls() { return startupCalls }, get reproveCalls() { return reproveCalls }, setQuitting: (value: boolean) => { quitting = value } }
}

test('gate projection: block/set/clear maintain structured cause/retryable and bump revision', () => {
  const f = fixture()
  assert.deepEqual(f.gate.projection(), { blocked: true, reason: 'initial block', cause: 'runtime-gate', retryable: false, revision: 0 })
  const writer = f.gate.block('writer unproven', { cause: 'writer-quiescence', retryable: true })
  assert.equal(writer.blocked, true)
  assert.equal(writer.cause, 'writer-quiescence')
  assert.equal(writer.retryable, true)
  assert.equal(writer.revision, 1)
  const cleared = f.gate.clear()
  assert.deepEqual(cleared, { blocked: false, reason: '', cause: 'runtime-gate', retryable: false, revision: 2 })
  const setAgain = f.gate.set(true, 'probe failed', { cause: 'runtime-gate', retryable: true })
  assert.equal(setAgain.revision, 3)
  f.gate.set(false)
  assert.equal(f.gate.revision, 4)
  assert.equal(f.projections.length, 4)
})

test('auto retry predicate: only retryable writer-quiescence/runtime-gate', () => {
  assert.equal(isAutoRetryableBlock({ cause: 'writer-quiescence', retryable: true }), true)
  assert.equal(isAutoRetryableBlock({ cause: 'runtime-gate', retryable: true }), true)
  assert.equal(isAutoRetryableBlock({ cause: 'metadata', retryable: true }), false)
  assert.equal(isAutoRetryableBlock({ cause: 'local-busy', retryable: true }), false)
  assert.equal(isAutoRetryableBlock({ cause: 'runtime-gate', retryable: false }), false)
})

test('ensureStartupReady: single-flight reprove + runStartup, resolves when opened, rejects structured when still blocked', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let attempts = 0
  const f = fixture({
    runStartup: async () => {
      attempts += 1
      await pending
      if (attempts === 1) gate.clear()
    },
  })
  const gate = f.gate
  gate.clear() // ensure open resolves immediately
  assert.equal(await gate.ensureStartupReady(), undefined)
  assert.equal(f.startupCalls, 0)
  gate.block('writer unproven', { cause: 'writer-quiescence', retryable: true })
  const first = gate.ensureStartupReady()
  const joined = gate.ensureStartupReady()
  assert.equal(first, joined, 'concurrent ensure joins the single flight')
  release()
  await first
  assert.equal(attempts, 1)
  assert.equal(f.reproveCalls, 1)
  assert.equal(gate.blocked, false)

  // A blocked attempt that stays blocked rejects with the structured gate error.
  gate.block('still blocked', { cause: 'runtime-gate', retryable: true })
  await assert.rejects(gate.ensureStartupReady(), error => {
    assert.equal((error as { code?: string }).code, 'startup_gate_blocked')
    assert.equal((error as { blockCause?: string }).blockCause, 'runtime-gate')
    assert.equal((error as { retryable?: boolean }).retryable, true)
    return true
  })
})

test('bounded auto retry: 1s/5s/15s, max 3 retries, then stops; metadata/exhausted never schedule', async () => {
  let failStartup = true
  let gate!: LocalStartupGate
  const f = fixture({
    runStartup: async () => {
      if (failStartup) gate.block('probe failed', { cause: 'runtime-gate', retryable: true })
      else gate.clear()
    },
  })
  gate = f.gate
  gate.block('probe failed', { cause: 'runtime-gate', retryable: true })
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000])
  // timer 1 → attempt 1 fails → schedules 5s
  f.timers[0]!.callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000, 5_000])
  f.timers[1]!.callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000, 5_000, 15_000])
  f.timers[2]!.callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.timers.length, 3, 'no fourth retry after 3 bounded retries')
  assert.equal(f.startupCalls, 3)

  gate.block('metadata block', { cause: 'metadata', retryable: true })
  assert.equal(f.timers.length, 3, 'metadata is retry-capability only, never auto-retried')
})

test('writer quiescence recovery cancels the timer and retries immediately', async () => {
  let fail = true
  let gate!: LocalStartupGate
  const f = fixture({
    runStartup: async () => {
      if (fail) gate.block('writer unproven', { cause: 'writer-quiescence', retryable: true })
      else gate.clear()
    },
  })
  gate = f.gate
  gate.block('writer unproven', { cause: 'writer-quiescence', retryable: true })
  assert.equal(f.timers.length, 1)
  fail = false
  gate.onWriterQuiescenceChange(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.timers[0]!.cleared, true, 'the pending timer is cancelled when the condition recovers early')
  assert.equal(f.startupCalls, 1)
  assert.equal(gate.blocked, false)
})

test('pending rollback: unique queue, one replay when idle, deferred while startup flight or quitting', async () => {
  let rollbackCalls = 0
  let releaseRollback!: () => void
  const f = fixture({
    runRollback: () => {
      rollbackCalls += 1
      return new Promise<void>(resolve => { releaseRollback = resolve })
    },
  })
  f.gate.queueRollback()
  f.gate.queueRollback()
  assert.equal(f.gate.rollbackPending(), true)
  f.gate.drainPendingRollback()
  assert.equal(rollbackCalls, 1, 'duplicate queue entries collapse into one replay')
  assert.equal(f.gate.rollbackPending(), false)
  f.gate.queueRollback()
  f.gate.drainPendingRollback()
  assert.equal(rollbackCalls, 1, 'rollback in flight blocks a second replay')
  releaseRollback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.gate.rollbackPending(), false, 'the pending request replays automatically once the in-flight rollback settles')
  assert.equal(rollbackCalls, 2, 'the pending request replays once the in-flight rollback settles')
  releaseRollback()
  f.gate.dispose()
  f.gate.queueRollback()
  f.gate.drainPendingRollback()
  assert.equal(rollbackCalls, 2, 'disposed gate never replays')
})

test('pending rollback survives a busy host operation and replays on the idle edge', async () => {
  let busy = true
  let rollbackCalls = 0
  const f = fixture({
    runRollback: () => {
      if (busy) return null
      rollbackCalls += 1
      return Promise.resolve()
    },
  })
  f.gate.queueRollback()
  f.gate.onWriterQuiescenceChange(true)
  assert.equal(rollbackCalls, 0)
  assert.equal(f.gate.rollbackPending(), true, 'busy return null must not consume the unique pending rollback')
  busy = false
  f.gate.noteHostOperationIdle()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rollbackCalls, 1)
  assert.equal(f.gate.rollbackPending(), false)
})

test('ensureStartupReady rejects when quitting/disposed and does not start', async () => {
  const f = fixture()
  f.setQuitting(true)
  await assert.rejects(f.gate.ensureStartupReady(), error => (error as { code?: string }).code === 'startup_gate_blocked')
  assert.equal(f.startupCalls, 0)
  f.setQuitting(false)
  f.gate.dispose()
  await assert.rejects(f.gate.ensureStartupReady(), error => (error as { code?: string }).code === 'startup_gate_blocked')
  assert.equal(f.startupCalls, 0)
})
test('markInProgress keeps the bounded retry budget across a production-shaped attempt', async () => {
  let gate!: LocalStartupGate
  const f = fixture({
    runStartup: async () => {
      gate.markInProgress('checking runtime metadata')
      gate.block('intermediate metadata projection', { cause: 'metadata', retryable: false })
      gate.block('transient probe failure', { cause: 'runtime-gate', retryable: true })
    },
  })
  gate = f.gate
  gate.block('transient probe failure', { cause: 'runtime-gate', retryable: true })
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000])
  f.timers[0]!.callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000, 5_000])
  f.timers[1]!.callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000, 5_000, 15_000])
  f.timers[2]!.callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.timers.length, 3, 'progress marking must not reset the retry budget into a 1s loop')
  assert.equal(f.startupCalls, 3)
})

test('a final non-auto block resets the budget for the next auto-retry episode', async () => {
  let gate!: LocalStartupGate
  let calls = 0
  const f = fixture({
    runStartup: async () => {
      calls += 1
      gate.markInProgress('checking runtime metadata')
      gate.block('terminal metadata projection', { cause: 'metadata', retryable: true })
    },
  })
  gate = f.gate
  gate.block('transient failure', { cause: 'runtime-gate', retryable: true })
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000])
  f.timers[0]!.callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 1)
  assert.equal(f.timers.length, 1, 'a final non-auto projection schedules no further retry')
  assert.deepEqual(gate.projection().cause, 'metadata')
  gate.block('new episode', { cause: 'runtime-gate', retryable: true })
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000, 1_000], 'the next episode starts from 1s')
})

test('an auto-to-auto cause change cancels the old pending timer and restarts at 1s', async () => {
  let gate!: LocalStartupGate
  const f = fixture({
    runStartup: async () => {
      gate.block('still blocked', { cause: 'writer-quiescence', retryable: true })
    },
  })
  gate = f.gate
  gate.block('writer blocked', { cause: 'writer-quiescence', retryable: true })
  f.timers[0]!.callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000, 5_000])
  assert.equal(f.timers[1]!.cleared, false)
  gate.block('runtime gate blocked', { cause: 'runtime-gate', retryable: true })
  assert.equal(f.timers[1]!.cleared, true, 'the old 5s timer is cancelled when the episode changes')
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000, 5_000, 1_000])
})

test('pending rollback waits for an in-flight startup and for quitting', async () => {
  let release!: () => void
  let rollbackCalls = 0
  const f = fixture({
    runStartup: async () => { await new Promise<void>(resolve => { release = resolve }) },
    runRollback: () => { rollbackCalls += 1; return Promise.resolve() },
  })
  f.gate.block('blocked', { cause: 'runtime-gate', retryable: false })
  const flight = f.gate.ensureStartupReady()
  await new Promise(resolve => setImmediate(resolve))
  f.gate.queueRollback()
  f.gate.drainPendingRollback()
  assert.equal(rollbackCalls, 0, 'a startup flight defers the pending rollback')
  release()
  await assert.rejects(flight)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rollbackCalls, 1, 'the startup finally replays the pending rollback once')
  assert.equal(f.gate.rollbackPending(), false)

  let quitRollbackCalls = 0
  const q = fixture({ runRollback: () => { quitRollbackCalls += 1; return Promise.resolve() } })
  q.gate.queueRollback()
  q.setQuitting(true)
  q.gate.drainPendingRollback()
  assert.equal(quitRollbackCalls, 0, 'quitting defers replay')
  q.setQuitting(false)
  q.gate.drainPendingRollback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(quitRollbackCalls, 1)
})

test('rollback pending arriving during an in-flight rollback replays after it settles; writer-deferred waits for the writer edge', async () => {
  let calls = 0
  let releaseFirst!: () => void
  const f = fixture({
    runRollback: () => {
      calls += 1
      if (calls === 1) return new Promise<void>(resolve => { releaseFirst = resolve })
      return Promise.resolve()
    },
  })
  f.gate.queueRollback()
  f.gate.drainPendingRollback()
  assert.equal(calls, 1)
  f.gate.queueRollback()
  assert.equal(f.gate.rollbackPending(), true)
  releaseFirst()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 2, 'a new pending replays when the in-flight rollback settles')
  assert.equal(f.gate.rollbackPending(), false)

  let deferredCalls = 0
  const d = fixture({
    runRollback: () => { deferredCalls += 1; return Promise.resolve() },
  })
  d.gate.queueRollback(true)
  d.gate.drainPendingRollback()
  assert.equal(deferredCalls, 0, 'writer-deferred requeue is not replayed by an ordinary drain')
  assert.equal(d.gate.rollbackPending(), true)
  d.gate.onWriterQuiescenceChange(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(deferredCalls, 1, 'the writer edge releases the deferred rollback')
  assert.equal(d.gate.rollbackPending(), false)
})
