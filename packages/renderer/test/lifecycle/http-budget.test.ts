/**
 * Page-level same-origin HTTP budget (design 26 §D5 extension / design 14 §D4):
 * bounded dispatch, strict local reserve, dispatch bookkeeping that lets the
 * evidence layer distinguish "never dispatched" from "dispatched and timed out".
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  HTTP_BUDGET_LIMITS,
  MAX_LONG_UNARY_LEASE_MS,
  MAX_UNARY_LEASE_MS,
  HttpBudgetUnscheduledError,
  httpBudgetLeaseFor,
  acquireHttpBudget,
  httpBudgetLaneFor,
  remainingDispatchBudgetMs,
  configureHttpBudgetClockForTests,
  configureHttpBudgetForTests,
  evictHttpBudgetSource,
  readHttpBudgetStats,
  resetHttpBudgetForTests,
  runWithHttpBudget,
  type HttpBudgetAcquire,
} from '@dsh-chamber/dsh-chamber-client-core/http-budget'
import { readEvidenceLog, resetEvidenceLogForTests } from '../../../dsh-chamber-client-core/src/evidence-log.ts'
import { LOCAL_INSTANCE_ID } from '../../src/local-instance.ts'

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function request(sourceId: string, lane: 'local' | 'foreground' | 'background' = 'background', extra: Record<string, unknown> = {}) {
  return { sourceId, kind: 'unary' as const, lane, ...extra }
}

function granted(result: HttpBudgetAcquire) {
  assert.equal(result.kind, 'granted')
  return result as Extract<HttpBudgetAcquire, { kind: 'granted' }>
}

test('the local lane literal is pinned to the renderer source id', () => {
  // Two packages, one literal: if either side renames the local source, the strict
  // reserve silently stops applying (design 26 §D7) — lock the pair.
  assert.equal(LOCAL_INSTANCE_ID, 'local')
  assert.equal(httpBudgetLaneFor(LOCAL_INSTANCE_ID), 'local')
  assert.equal(httpBudgetLaneFor('dsh-abc'), 'foreground')
  assert.equal(httpBudgetLaneFor('gateway-abc'), 'foreground')
  assert.equal(httpBudgetLaneFor('control-plane'), 'foreground')
})

test('the dispatch budget is what the queue left: a 5s baseline stays 5s end to end', () => {
  assert.equal(remainingDispatchBudgetMs(5_000, 0), 5_000)
  assert.equal(remainingDispatchBudgetMs(5_000, 1_200), 3_800)
  assert.equal(remainingDispatchBudgetMs(500, 900), 1, 'an over-spent budget still allows a 1ms attempt')
  assert.equal(remainingDispatchBudgetMs(10, -5), 10, 'a negative queue wait cannot inflate the budget')
})

test('the default budget leaves headroom below the browser pool cap', () => {
  assert.ok(HTTP_BUDGET_LIMITS.totalMax < 6, 'must reserve room for non-scheduled consumers')
  assert.ok(HTTP_BUDGET_LIMITS.localReserve >= 1)
})

test('bounded: a third background request waits until a slot is released', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 2, localReserve: 0, queueMax: 8 })
  try {
    const first = granted(await acquireHttpBudget(request('r1')))
    const second = granted(await acquireHttpBudget(request('r2')))
    let settled = false
    const thirdPromise = acquireHttpBudget(request('r3')).then(result => { settled = true; return result })
    await sleep(10)
    assert.equal(settled, false)
    assert.equal(readHttpBudgetStats().queued, 1)
    assert.equal(readHttpBudgetStats().inflight, 2)
    second.slot.release()
    const third = granted(await thirdPromise)
    assert.equal(readHttpBudgetStats().inflight, 2)
    first.slot.release()
    third.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('local reserve is strict: background cannot borrow it while local is waiting', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 2, localReserve: 1, queueMax: 8 })
  try {
    const background = granted(await acquireHttpBudget(request('remote')))
    // inflight = 1 = totalMax - reserve: the second background must queue.
    let backgroundSettled = false
    const secondBackground = acquireHttpBudget(request('remote')).then(result => { backgroundSettled = true; return result })
    await sleep(10)
    assert.equal(backgroundSettled, false)
    // A local request jumps the queue and gets the reserved slot immediately.
    const local = granted(await acquireHttpBudget(request('local', 'local')))
    assert.equal(readHttpBudgetStats().inflightByLane.local, 1)
    assert.equal(backgroundSettled, false)
    local.slot.release()
    await sleep(10)
    // The reserve is released, but background concurrency is capped at
    // totalMax - localReserve, so the first background still holds its slot.
    assert.equal(backgroundSettled, false)
    background.slot.release()
    const admitted = granted(await secondBackground)
    admitted.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('the default background cap leaves a non-local slot for interaction', async () => {
  resetHttpBudgetForTests()
  try {
    const a = granted(await acquireHttpBudget(request('a')))
    const b = granted(await acquireHttpBudget(request('b')))
    const nextBackground = acquireHttpBudget(request('c'))
    const interaction = granted(await acquireHttpBudget(request('c', 'foreground')))
    const local = granted(await acquireHttpBudget(request('local', 'local')))
    assert.equal(readHttpBudgetStats().queued, 1)
    assert.equal(readHttpBudgetStats().inflightByLane.background, 2)
    a.slot.release()
    granted(await nextBackground).slot.release()
    local.slot.release()
    interaction.slot.release()
    b.slot.release()
  } finally {
    resetHttpBudgetForTests()
  }
})

test('a weak source cannot fill the background unary capacity, and refused items leave no slot behind', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 })
  resetHttpBudgetForTests()
  try {
    const weak = granted(await acquireHttpBudget(request('weak')))
    const deadline = acquireHttpBudget(request('weak', 'background', { queueDeadlineAt: Date.now() + 25 }))
    const controller = new AbortController()
    const aborted = acquireHttpBudget(request('weak', 'background', { signal: controller.signal }))
    const pending = acquireHttpBudget(request('weak'))
    assert.equal(readHttpBudgetStats().queued, 3, 'every additional weak-source read waits')

    const healthy = granted(await acquireHttpBudget(request('healthy')))
    const interaction = granted(await acquireHttpBudget(request('healthy', 'foreground')))
    const local = granted(await acquireHttpBudget(request('local', 'local')))
    assert.deepEqual(readHttpBudgetStats().inflightByLane, { local: 1, foreground: 1, background: 2 })
    assert.equal(healthy.queuedMs, 0)
    assert.equal(interaction.queuedMs, 0)
    assert.equal(local.queuedMs, 0)

    t.mock.timers.tick(25)
    controller.abort()
    assert.deepEqual(await deadline, { kind: 'unscheduled', reason: 'queue-deadline', queuedMs: 25 })
    assert.deepEqual(await aborted, { kind: 'unscheduled', reason: 'aborted', queuedMs: 25 })
    assert.equal(readHttpBudgetStats().queued, 1)
    weak.slot.release()
    granted(await pending).slot.release()
    healthy.slot.release()
    interaction.slot.release()
    local.slot.release()
    assert.equal(readHttpBudgetStats().inflight, 0)
  } finally {
    resetHttpBudgetForTests()
  }
})

test('the remote background unary cap preserves concurrent management REST reads', async () => {
  resetHttpBudgetForTests()
  try {
    const first = granted(await acquireHttpBudget(request('control-plane')))
    const second = acquireHttpBudget(request('control-plane'))
    assert.equal(readHttpBudgetStats().inflightByLane.background, 2)
    granted(await second).slot.release()
    first.slot.release()
  } finally {
    resetHttpBudgetForTests()
  }
})

test('an interaction can pass fresh background work but aged work retains its FIFO slot', async () => {
  const restoreLimits = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0 })
  let clock = 10_000
  const restoreClock = configureHttpBudgetClockForTests(() => clock)
  try {
    const holder = granted(await acquireHttpBudget(request('held')))
    const background = acquireHttpBudget(request('bg'))
    const foreground = acquireHttpBudget(request('fg', 'foreground'))
    holder.slot.release()
    const user = granted(await foreground)
    const next = acquireHttpBudget(request('next', 'foreground'))
    clock = 11_000
    user.slot.release()
    granted(await background).slot.release()
    granted(await next).slot.release()
  } finally {
    restoreClock()
    resetHttpBudgetForTests()
    restoreLimits()
  }
})

test('queue deadline resolves unscheduled with the queue wait, never a fake grant', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 8 })
  try {
    const holder = granted(await acquireHttpBudget(request('remote')))
    const startedAt = Date.now()
    const result = await acquireHttpBudget(request('local', 'local', { queueDeadlineAt: startedAt + 25 }))
    assert.equal(result.kind, 'unscheduled')
    if (result.kind === 'unscheduled') {
      assert.equal(result.reason, 'queue-deadline')
      assert.ok(result.queuedMs >= 15, 'queue wait is reported: ' + String(result.queuedMs))
    }
    assert.equal(readHttpBudgetStats().unscheduled['queue-deadline'], 1)
    holder.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('abort while queued resolves unscheduled, and never dispatches', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 8 })
  try {
    const holder = granted(await acquireHttpBudget(request('remote')))
    const controller = new AbortController()
    const pending = acquireHttpBudget(request('r2', 'background', { signal: controller.signal }))
    await sleep(10)
    controller.abort()
    const result = await pending
    assert.equal(result.kind, 'unscheduled')
    if (result.kind === 'unscheduled') assert.equal(result.reason, 'aborted')
    holder.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('source retirement evicts queued requests only and counts them', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 8 })
  try {
    const holder = granted(await acquireHttpBudget(request('remote')))
    const queuedA = acquireHttpBudget(request('gone'))
    const queuedB = acquireHttpBudget(request('gone'))
    await sleep(10)
    assert.equal(readHttpBudgetStats().queued, 2)
    assert.equal(evictHttpBudgetSource('gone'), 2)
    for (const pending of [queuedA, queuedB]) {
      const result = await pending
      assert.equal(result.kind, 'unscheduled')
      if (result.kind === 'unscheduled') assert.equal(result.reason, 'source-retired')
    }
    assert.equal(readHttpBudgetStats().evicted, 2)
    holder.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('a deep queue does not reject a bounded caller while capacity is free', async () => {
  const restore = configureHttpBudgetForTests({
    totalMax: 4, localReserve: 1, bundleMax: 2, queueMax: 8, perSourceQueueMax: 8,
  })
  try {
    const bundleA = granted(await acquireHttpBudget(request('q', 'background', { kind: 'bundle' })))
    const bundleB = granted(await acquireHttpBudget(request('other', 'background', { kind: 'bundle' })))
    const queued: Promise<HttpBudgetAcquire>[] = []
    for (let index = 0; index < 9; index += 1) {
      queued.push(acquireHttpBudget(request('q', 'background', { kind: 'bundle' })))
    }
    assert.equal(readHttpBudgetStats().queued, 9)
    // Depth exceeds queueMax, but q still has capacity for a foreground unary.
    const bounded = await acquireHttpBudget(request('q', 'foreground', {
      queueDeadlineAt: Date.now() + 5_000,
    }))
    assert.equal(bounded.kind, 'granted', 'capacity-free bounded callers must not be queue-full rejected')
    if (bounded.kind === 'granted') bounded.slot.release()
    bundleA.slot.release()
    bundleB.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('an undeadlined bundle queue never refuses a same-source bounded caller', async () => {
  const restore = configureHttpBudgetForTests({
    totalMax: 1, localReserve: 0, bundleMax: 2, queueMax: 64, perSourceQueueMax: 1,
  })
  resetEvidenceLogForTests()
  try {
    const holder = granted(await acquireHttpBudget(request('other')))
    // The boot-wave shape: many undeadlined bundle rows of ONE source could be
    // refused, so they must not consume the per-source bound of bounded reads.
    const bundles: Promise<HttpBudgetAcquire>[] = []
    for (let index = 0; index < 9; index += 1) {
      bundles.push(acquireHttpBudget({ sourceId: 'boot', kind: 'bundle', lane: 'background' }))
    }
    await sleep(5)
    assert.equal(readHttpBudgetStats().queued, 9)
    const sameSource = await acquireHttpBudget(request('boot', 'foreground', { queueDeadlineAt: Date.now() + 20 }))
    assert.equal(sameSource.kind, 'unscheduled')
    if (sameSource.kind === 'unscheduled') {
      assert.equal(sameSource.reason, 'queue-deadline', 'bundle depth must not team-kill a bounded read')
    }
    // The BOUNDED depth still refuses instantly (the cap keeps protecting the queue).
    const firstBounded = acquireHttpBudget(request('boot', 'foreground', { queueDeadlineAt: Date.now() + 60_000 }))
    void firstBounded
    await sleep(2)
    const secondBounded = await acquireHttpBudget(request('boot', 'foreground', { queueDeadlineAt: Date.now() + 60_000 }))
    assert.equal(secondBounded.kind, 'unscheduled')
    if (secondBounded.kind === 'unscheduled') assert.equal(secondBounded.reason, 'queue-full')
    const refusal = readEvidenceLog().filter(entry =>
      entry.owner === 'http-budget' && entry.detail.reason === 'queue-full')
    assert.equal(refusal.length, 1, 'the refusal is in the ledger')
    assert.equal(refusal[0]?.detail.cap, 'per-source', 'the per-source cap still reports its own name')
    holder.slot.release()
  } finally {
    resetHttpBudgetForTests()
    resetEvidenceLogForTests()
    restore()
  }
})

test('a running local request does not shrink the non-local quota twice', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 4, localReserve: 1 })
  try {
    const local = granted(await acquireHttpBudget(request('local', 'local')))
    const first = granted(await acquireHttpBudget(request('r1')))
    const second = granted(await acquireHttpBudget(request('r2')))
    const third = await acquireHttpBudget(request('r3', 'foreground', {
      queueDeadlineAt: Date.now() + 5_000,
    }))
    assert.equal(third.kind, 'granted', 'non-local in-flight (2) is below totalMax-localReserve (3)')
    if (third.kind === 'granted') third.slot.release()
    local.slot.release()
    first.slot.release()
    second.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('queue-full only refuses callers that opted into a bounded wait; local is never refused', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 })
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 0, perSourceQueueMax: 0 })
  try {
    const holder = granted(await acquireHttpBudget(request('remote')))
    // Undeadlined callers always wait: their producers bound themselves, and a
    // refusal here would become a new failure surface (review M1–M4).
    const queued = acquireHttpBudget(request('r2'))
    const refused = await acquireHttpBudget(request('r2', 'background', { queueDeadlineAt: Date.now() + 60_000 }))
    assert.equal(refused.kind, 'unscheduled')
    if (refused.kind === 'unscheduled') assert.equal(refused.reason, 'queue-full')
    // The local lane is never refused, bounded or not.
    const local = acquireHttpBudget(request('local', 'local', { queueDeadlineAt: Date.now() + 60_000 }))
    let localSettled = false
    void local.then(() => { localSettled = true })
    await Promise.resolve()
    assert.equal(localSettled, false, 'local waits for capacity instead of being refused')
    holder.slot.release()
    // The fresh background entry yields to local when the only slot opens.
    const localAdmitted = granted(await local)
    assert.equal(readHttpBudgetStats().queued, 1)
    localAdmitted.slot.release()
    granted(await queued).slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('an expired bounded wait is never granted', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 8 })
  try {
    const holder = granted(await acquireHttpBudget(request('holder')))
    const pending = acquireHttpBudget(request('r2', 'background', { queueDeadlineAt: Date.now() + 10 }))
    await sleep(25)
    holder.slot.release()
    const result = await pending
    assert.equal(result.kind, 'unscheduled')
    if (result.kind === 'unscheduled') assert.equal(result.reason, 'queue-deadline')
    assert.ok(readHttpBudgetStats().maxQueueWaitMs >= 5, 'queue-deadline feeds the calibration reads')
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('eviction drops queued requests only; an active slot survives', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 8 })
  try {
    const active = granted(await acquireHttpBudget(request('gone')))
    const queued = acquireHttpBudget(request('gone'))
    await sleep(5)
    assert.equal(evictHttpBudgetSource('gone'), 1)
    const dropped = await queued
    assert.equal(dropped.kind, 'unscheduled')
    assert.equal(readHttpBudgetStats().inflight, 1, 'the dispatched slot is not evicted')
    active.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('bundle sub-cap: boot scripts cannot occupy the whole pool', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 3, localReserve: 0, bundleMax: 1, queueMax: 8 })
  try {
    const bundleA = granted(await acquireHttpBudget({ sourceId: 'r1', kind: 'bundle', lane: 'background' }))
    const unary = granted(await acquireHttpBudget(request('r1')))
    let secondBundleSettled = false
    const secondBundle = acquireHttpBudget({ sourceId: 'r1', kind: 'bundle', lane: 'background' })
      .then(result => { secondBundleSettled = true; return result })
    await sleep(10)
    assert.equal(secondBundleSettled, false, 'a second bundle waits behind the bundle sub-cap')
    assert.equal(readHttpBudgetStats().inflightByKind.unary, 1, 'unary still gets a slot')
    bundleA.slot.release()
    const admitted = granted(await secondBundle)
    admitted.slot.release()
    unary.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('runWithHttpBudget releases the slot after the task and surfaces refusals', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 1, perSourceQueueMax: 1 })
  try {
    const value = await runWithHttpBudget(request('wrapped'), async () => 'task-value')
    assert.equal(value, 'task-value')
    assert.equal(readHttpBudgetStats().inflight, 0, 'the slot is released after the task')

    const holder = granted(await acquireHttpBudget(request('holder')))
    const queued = runWithHttpBudget(request('wrapped'), async () => 'late')
    await sleep(5)
    await assert.rejects(
      // Only a bounded wait can be refused; the deadline request hits the cap.
      () => runWithHttpBudget(
        request('wrapped', 'background', { queueDeadlineAt: Date.now() + 60_000 }),
        async () => 'never',
      ),
      (error: unknown) => error instanceof HttpBudgetUnscheduledError,
      'a queue-full refusal is an explicit budget error',
    )
    holder.slot.release()
    assert.equal(await queued, 'late', 'a waiting request runs once a slot frees')
    assert.equal(readHttpBudgetStats().inflight, 0)
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('remoteRuntimeControl: budgeted, self-bounded, and refusal/timeout are data not faults', async () => {
  const { remoteRuntimeControl } = await import('../../../dsh-chamber-client-core/src/gateway-runtime.ts')
  resetHttpBudgetForTests()
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, perSourceQueueMax: 0 })
  let fetches = 0
  try {
    const holder = granted(await acquireHttpBudget(request('other')))
    const busy = await remoteRuntimeControl('gateway-west', 'restart', {
      fetchImpl: (async () => { fetches += 1; return new Response(null, { status: 202 }) }) as unknown as typeof fetch,
    })
    assert.deepEqual(busy, { kind: 'busy' }, 'a page refusal is a data arm: the panel owns the copy')
    assert.equal(fetches, 0, 'a refused control POST never reaches fetch')
    holder.slot.release()
    const accepted = await remoteRuntimeControl('gateway-west', 'start', {
      fetchImpl: (async () => new Response(null, { status: 202 })) as unknown as typeof fetch,
    })
    assert.deepEqual(accepted, { kind: 'response', status: 202, body: null })
    const refused = await remoteRuntimeControl('gateway-west', 'restart', {
      fetchImpl: (async () => new Response(JSON.stringify({ code: 'runtime_busy' }), {
        status: 409, headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch,
    })
    assert.equal(refused.kind, 'response')
    if (refused.kind === 'response') {
      assert.equal(refused.status, 409)
      assert.deepEqual(refused.body, { code: 'runtime_busy' }, 'the refusal body stays readable for the localized projection')
    }
    const timedOut = await remoteRuntimeControl('gateway-west', 'restart', {
      timeoutMs: 10,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const aborted = new Error('aborted')
          aborted.name = 'AbortError'
          reject(aborted)
        })
      })) as unknown as typeof fetch,
    })
    assert.deepEqual(timedOut, { kind: 'timeout' }, 'our own ceiling reports the unknown outcome explicitly')
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('stats sample positive waits only; zero-wait is counted as GRANTS, never as refusals', async () => {
  // A pinned clock keeps every grant a TRUE zero-wait: the wall clock can tick a
  // millisecond between enqueue and grant and turn one into a positive sample.
  const restoreClock = configureHttpBudgetClockForTests(() => 1_000)
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, perSourceQueueMax: 0 })
  try {
    const instant = granted(await acquireHttpBudget(request('a')))
    instant.slot.release()
    const holder = granted(await acquireHttpBudget(request('b')))
    const refused = await acquireHttpBudget(request('b', 'foreground', { queueDeadlineAt: 1_060_000 }))
    assert.equal(refused.kind, 'unscheduled')
    const stats = readHttpBudgetStats()
    // Two grants happened (the instant one and the holder); the refusal is not a grant.
    assert.equal(stats.zeroWaitGrants, 2, 'only zero-wait GRANTS are counted; the instant refusal is not')
    assert.equal(stats.granted, 2, 'the refusal is not a grant')
    assert.equal(stats.queueMsP50, 0, 'a refusal contributes no positive sample')
    holder.slot.release()
  } finally {
    resetHttpBudgetForTests()
    restore()
    restoreClock()
  }
})

test('stats percentiles read the positive queue wait, not the zero-wait grants around it', async () => {
  // Deterministic wait: the pinned clock advances exactly 20 ms between the waiter's
  // enqueue and its grant, so the sample is 20 and every instant grant is a true 0
  // (design 14 §D4 calibration).
  let clock = 500
  const restoreClock = configureHttpBudgetClockForTests(() => clock)
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 8 })
  try {
    const holder = granted(await acquireHttpBudget(request('slow')))
    const waiting = acquireHttpBudget(request('slow', 'foreground', { queueDeadlineAt: clock + 60_000 }))
    clock = 520
    holder.slot.release()
    const queued = granted(await waiting)
    // The granted waiter holds the only slot: leaving it held makes the first instant
    // grant wait out the lease.
    queued.slot.release()
    for (let index = 0; index < 20; index += 1) {
      const slot = granted(await acquireHttpBudget(request('fast')))
      slot.slot.release()
    }
    const stats = readHttpBudgetStats()
    assert.equal(queued.queuedMs, 20, 'the held caller waited the pinned 20 ms')
    assert.equal(stats.queueMsMax, 20, 'the held caller is the largest sample')
    // Had the 20 zero-wait grants joined the sample set, the median would read 0 while
    // the maximum stayed positive — that gap is the dilution this pins.
    assert.equal(stats.queueMsP50, 20, 'the median reads the real wait')
    assert.equal(stats.queueMsP95, 20, 'p95 is not diluted by the instant grants')
    assert.equal(stats.zeroWaitGrants, 21, 'the holder plus the 20 instant grants are all zero-wait')
  } finally {
    resetHttpBudgetForTests()
    restore()
    restoreClock()
  }
})

test('a queue-deadline refusal contributes the wait it actually served', async () => {
  // The deadline timer only decides WHEN to settle; the wait it reports comes from the
  // pinned clock, so advancing the clock 25 ms before the timer fires makes the sample exact.
  let clock = 1_000
  const restoreClock = configureHttpBudgetClockForTests(() => clock)
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 8 })
  try {
    const holder = granted(await acquireHttpBudget(request('slow')))
    const pending = acquireHttpBudget(request('slow', 'foreground', { queueDeadlineAt: clock + 25 }))
    clock = 1_025
    const refused = await pending
    holder.slot.release()
    assert.equal(refused.kind, 'unscheduled')
    assert.equal(refused.kind === 'unscheduled' ? refused.reason : '', 'queue-deadline')
    assert.equal(refused.kind === 'unscheduled' ? refused.queuedMs : -1, 25, 'the refusal reports the wait it served')
    const stats = readHttpBudgetStats()
    assert.equal(stats.granted, 1, 'the refused request is not a grant')
    assert.equal(stats.queueMsP50, 25, 'the dominant refusal path is not blind to the percentiles')
    assert.equal(stats.queueMsMax, 25)
  } finally {
    resetHttpBudgetForTests()
    restore()
    restoreClock()
  }
})

test('evict writes ONE ledger line with the count of dropped requests', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 8 })
  resetEvidenceLogForTests()
  try {
    const holder = granted(await acquireHttpBudget(request('holder')))
    void acquireHttpBudget(request('gone'))
    void acquireHttpBudget(request('gone'))
    await sleep(5)
    assert.equal(evictHttpBudgetSource('gone'), 2)
    const lines = readEvidenceLog().filter(entry => entry.owner === 'http-budget' && entry.verdict === 'superseded')
    assert.equal(lines.length, 1, 'one line per eviction call, not one per request')
    assert.equal(lines[0]?.detail.count, 2)
    holder.slot.release()
  } finally {
    resetHttpBudgetForTests()
    resetEvidenceLogForTests()
    restore()
  }
})

test('remoteRuntimeControl releases the slot even when the caller signal is unusable', async () => {
  const { remoteRuntimeControl } = await import('../../../dsh-chamber-client-core/src/gateway-runtime.ts')
  resetHttpBudgetForTests()
  const restore = configureHttpBudgetForTests({ totalMax: 2, localReserve: 0 })
  let fetches = 0
  try {
    const outcome = await remoteRuntimeControl('gateway-west', 'restart', {
      signal: {} as AbortSignal,
      fetchImpl: (async () => { fetches += 1; return new Response(null, { status: 202 }) }) as unknown as typeof fetch,
    })
    assert.equal(outcome.kind, 'failed', 'a throwing signal composition is a failed arm, not a crash')
    assert.equal(fetches, 0)
    assert.equal(readHttpBudgetStats().inflight, 0, 'the granted slot must not leak on that path')
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('kill switch bypasses the budget without queueing', async () => {
  const globals = globalThis as Record<string, unknown>
  try {
    globals.__DSH_CHAMBER_HTTP_BUDGET_OFF__ = true
    const result = granted(await acquireHttpBudget(request('local', 'local')))
    assert.equal(result.bypass, 'kill-switch')
    assert.equal(readHttpBudgetStats().mode, 'off')
    result.slot.release()
  } finally {
    delete globals.__DSH_CHAMBER_HTTP_BUDGET_OFF__
    resetHttpBudgetForTests()
  }
})

test('a bypassed request is still counted as in flight (honest capacity)', async () => {
  const globals = globalThis as Record<string, unknown>
  const restore = configureHttpBudgetForTests({ totalMax: 4, localReserve: 0 })
  try {
    globals.__DSH_CHAMBER_HTTP_BUDGET_OFF__ = true
    const result = granted(await acquireHttpBudget(request('remote')))
    const off = readHttpBudgetStats()
    assert.equal(off.inflight, 1, 'kill switch must not hide a real connection')
    assert.equal(off.bypass, 1, 'the bypass is counted exactly once')
    result.slot.release()
    assert.equal(readHttpBudgetStats().inflight, 0, 'release still frees the slot')
  } finally {
    delete globals.__DSH_CHAMBER_HTTP_BUDGET_OFF__
    resetHttpBudgetForTests()
    restore()
  }
})

test('a leaked slot is reclaimed by the watchdog lease', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 2, localReserve: 0, watchdogMs: 10, defaultLeaseMs: 15 })
  try {
    granted(await acquireHttpBudget(request('leaky'))) // never released on purpose
    await sleep(80)
    const stats = readHttpBudgetStats()
    assert.ok(stats.leaseExpired >= 1, 'lease expiry counted: ' + String(stats.leaseExpired))
    assert.equal(stats.inflight, 0)
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('a page-level lease is capped: default 5min, mutation path same-sourced with a long ceiling', () => {
  assert.equal(httpBudgetLeaseFor(0), HTTP_BUDGET_LIMITS.defaultLeaseMs)
  assert.equal(httpBudgetLeaseFor(10 * 60_000), MAX_UNARY_LEASE_MS)
  assert.equal(httpBudgetLeaseFor(MAX_UNARY_LEASE_MS), MAX_UNARY_LEASE_MS)
  // The mutation path passes the long ceiling: a 10-min deadline keeps a 10-min lease
  // (a 5-min cap would let the watchdog reap a live slot -> under-counted in-flight load).
  assert.equal(httpBudgetLeaseFor(10 * 60_000, MAX_LONG_UNARY_LEASE_MS), 10 * 60_000 + 5_000)
  assert.equal(httpBudgetLeaseFor(MAX_LONG_UNARY_LEASE_MS, MAX_LONG_UNARY_LEASE_MS), MAX_LONG_UNARY_LEASE_MS)
  assert.equal(httpBudgetLeaseFor(1_000, 1), HTTP_BUDGET_LIMITS.defaultLeaseMs)
})

test('the shipped budget table is pinned (the per-source queue share included)', () => {
  assert.deepEqual({ ...HTTP_BUDGET_LIMITS }, {
    totalMax: 4,
    localReserve: 1,
    bundleMax: 2,
    backgroundMax: 2,
    perSourceBackgroundUnaryMax: 1,
    queueMax: 64,
    perSourceQueueMax: 8,
    watchdogMs: 1_000,
    defaultLeaseMs: 65_000,
  })
})

test('the follow deadline is ONE 2s budget across renderer and control-plane', () => {
  // renderer/source-mux-facts 的完成边沿读尾 deadline 声称对齐 control-plane/session-mux；
  // 两个载体各自持有一份 2s 字面量，单边改动不得悄悄漂移。
  const rendererSrc = readFileSync(new URL('../../src/source-mux-protocol.ts', import.meta.url), 'utf8')
  const proxySrc = readFileSync(new URL('../../../../packages/control-plane/src/session-mux.ts', import.meta.url), 'utf8')
  const pattern = /export const DEFAULT_FOLLOW_TIMEOUT_MS = 2_000/u
  assert.match(rendererSrc, pattern, 'renderer follow deadline stays 2s')
  assert.match(proxySrc, pattern, 'proxy follow deadline stays 2s')
})

test('a stalled remote leaves room for a healthy interaction across unary and bundle dispatch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  const unary = request('dsh-wan', 'foreground')
  const bundle = { sourceId: 'dsh-wan', lane: 'background', kind: 'bundle' } as const
  for (const [first, second, third] of [
    [unary, unary, unary],
    [request('dsh-wan', 'background'), unary, unary],
    [bundle, bundle, unary],
    [unary, unary, bundle],
    [bundle, unary, bundle],
    [unary, bundle, unary],
  ] as const) {
    resetHttpBudgetForTests()
    try {
      const slow = granted(await acquireHttpBudget(first))
      const held = granted(await acquireHttpBudget(second))
      const queued = acquireHttpBudget(third)
      const peerRead = acquireHttpBudget(request('gateway-peer', 'foreground', { queueDeadlineAt: Date.now() + 50 }))
      const local = granted(await acquireHttpBudget(request('local', 'local')))
      t.mock.timers.tick(380)
      const peer = granted(await peerRead)
      assert.equal(peer.queuedMs, 0)
      assert.equal(local.queuedMs, 0)
      assert.equal(readHttpBudgetStats().queued, 1)
      slow.slot.release()
      const next = granted(await queued)
      assert.equal(next.queuedMs, 380)
      for (const item of [next, held, peer, local]) item.slot.release()
      assert.equal(readHttpBudgetStats().inflight, 0)
    } finally {
      resetHttpBudgetForTests()
    }
  }
})

test('a single remote slot can still serve both bundles and unary requests in turn', async () => {
  const restore = configureHttpBudgetForTests({ totalMax: 2, localReserve: 1 })
  try {
    const bundle = granted(await acquireHttpBudget({ sourceId: 'remote', lane: 'background', kind: 'bundle' }))
    const waiting = acquireHttpBudget(request('remote', 'foreground'))
    const local = granted(await acquireHttpBudget(request('local', 'local')))
    assert.equal(readHttpBudgetStats().queued, 1)
    bundle.slot.release()
    granted(await waiting).slot.release()
    local.slot.release()
    assert.equal(readHttpBudgetStats().inflight, 0)
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})
