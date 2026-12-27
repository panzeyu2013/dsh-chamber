/**
 * G-11.3 ready-edge gateway sync bounded retry scheduler tests (platform-neutral).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createReadyEdgeRetryScheduler,
  type ReadyEdgeSyncObservation,
} from '../../ready-edge-retry.ts'

interface TimerHandle { delayMs: number; callback: () => void; cleared: boolean }

async function flush() {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

function fixture(sync: (id: string) => Promise<ReadyEdgeSyncObservation | null>) {
  const timers: TimerHandle[] = []
  let quitting = false
  const scheduler = createReadyEdgeRetryScheduler({
    sync,
    isQuitting: () => quitting,
    setTimer: (callback, delayMs) => {
      const handle = { delayMs, callback, cleared: false }
      timers.push(handle)
      return handle
    },
    clearTimer: handle => { (handle as TimerHandle).cleared = true },
  })
  return { scheduler, timers, setQuitting: (value: boolean) => { quitting = value } }
}

test('ready-edge retry: first attempt succeeds without any timer', async () => {
  let calls = 0
  const f = fixture(async () => { calls += 1; return { ok: true, targetFingerprint: 'fp' } })
  f.scheduler.trigger('gw', 'fp')
  await flush()
  assert.equal(calls, 1)
  assert.equal(f.timers.length, 0)
  assert.equal(f.scheduler.pendingCount(), 0)
})

test('ready-edge retry: three bounded retries at 1s/5s/15s then exhausted, manual entry remains', async () => {
  let calls = 0
  const f = fixture(async () => { calls += 1; return { ok: false, targetFingerprint: 'fp', error: 'net' } })
  f.scheduler.trigger('gw', 'fp')
  await flush()
  assert.equal(calls, 1)
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000])
  for (const index of [0, 1]) {
    f.timers[index]!.callback()
    await flush()
  }
  assert.deepEqual(f.timers.map(timer => timer.delayMs), [1_000, 5_000, 15_000])
  f.timers[2]!.callback()
  await flush()
  assert.equal(calls, 4, 'first attempt + three retries')
  assert.equal(f.timers.length, 3, 'no retry after exhaustion')
  assert.equal(f.scheduler.pendingCount(), 0)
})

test('ready-edge retry: success on a retry cancels the schedule', async () => {
  let calls = 0
  const f = fixture(async () => {
    calls += 1
    return { ok: calls >= 2, targetFingerprint: 'fp' }
  })
  f.scheduler.trigger('gw', 'fp')
  await flush()
  f.timers[0]!.callback()
  await flush()
  assert.equal(calls, 2)
  assert.equal(f.timers.length, 1)
  assert.equal(f.scheduler.pendingCount(), 0)
})

test('ready-edge retry: single-flight merges duplicate triggers and fingerprint change supersedes', async () => {
  let release!: (value: ReadyEdgeSyncObservation) => void
  let calls = 0
  const f = fixture(() => {
    calls += 1
    return new Promise(resolve => { release = resolve })
  })
  f.scheduler.trigger('gw', 'fp1')
  f.scheduler.trigger('gw', 'fp1')
  await flush()
  assert.equal(calls, 1, 'same target/fingerprint joins the in-flight attempt')
  release({ ok: false, targetFingerprint: 'fp1' })
  await flush()
  assert.equal(f.timers.length, 1)
  // A reseed/target move with a new fingerprint supersedes the old timer and starts fresh.
  f.scheduler.trigger('gw', 'fp2')
  await flush()
  assert.equal(f.timers[0]!.cleared, true)
  assert.equal(calls, 2)
  release({ ok: true, targetFingerprint: 'fp2' })
  await flush()
  assert.equal(f.scheduler.pendingCount(), 0)
})

test('ready-edge retry: target-fingerprint drift drops stale retries; removal/quit cancels timers', async () => {
  let calls = 0
  let response: ReadyEdgeSyncObservation = { ok: false, targetFingerprint: 'moved', error: 'stale target' }
  const f = fixture(async () => { calls += 1; return response })
  f.scheduler.trigger('gw', 'fp')
  await flush()
  assert.equal(calls, 1)
  assert.equal(f.timers.length, 0, 'an observation for another fingerprint is never retried')

  response = { ok: false, targetFingerprint: 'fp', error: 'net' }
  f.scheduler.trigger('gw2', 'fp')
  await flush()
  assert.equal(f.timers.length, 1)
  f.scheduler.cancel('gw2')
  assert.equal(f.timers[0]!.cleared, true)
  f.timers[0]!.callback()
  await flush()
  assert.equal(calls, 2, 'a cancelled target timer never re-syncs')

  f.scheduler.trigger('gw3', 'fp')
  await flush()
  assert.equal(f.timers.length, 2)
  f.setQuitting(true)
  f.timers[1]!.callback()
  await flush()
  assert.equal(calls, 3, 'quitting suppresses scheduled retries')
  f.scheduler.dispose()
})

test('queued gateway sync cannot cross replacement, cancellation or exit before dispatch', async () => {
  const started: string[] = []
  const scheduler = createReadyEdgeRetryScheduler({
    isQuitting: () => false,
    sync: async (id, fingerprint) => {
      started.push(id + '/' + fingerprint)
      return { ok: true, targetFingerprint: fingerprint }
    },
  })
  scheduler.trigger('a', 'old')
  scheduler.trigger('b', 'removed')
  scheduler.trigger('c', 'live')
  scheduler.cancel('b')
  scheduler.trigger('a', 'new')
  await flush()
  assert.deepEqual(started, ['c/live', 'a/new'])
  scheduler.trigger('a', 'closing')
  scheduler.dispose()
  await flush()
  assert.equal(started.length, 2)
  assert.equal(scheduler.pendingCount(), 0)
})
