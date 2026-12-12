/**
 * openInstanceSession polling/deadline/supersede tests (05 §4 session-open
 * path). Shared harness: test/support/shell-harness.ts.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AppWebEntry, __testPublishSessionList, __testSessionListSubscriberCount } from '../../test-fixtures/dsh-client-web.mjs'
import {
  __testEventLog, __testOpenedSessions, __testPresentedSession, __testQueueRunGate,
  __testReleasedSessions, __testResetEventLog, __testRetainCalls,
  __testSetChamberPrefetchError, __testSetNavigationAvailable, __testSetNavigationReadError, __testSetReflectAvailable,
  __testSetSessionsAvailable,
  __testSetSessionsListed, __testSetSessionsOpenError, __testSetSessionsReadError,
  __testSetSessionsSnapshotError,
  bootInstanceShell, disposeAllShells, disposeInstanceShell, hostileThrownValue,
  openInstanceSession, shellModule, shellTestScope,
  testSourceFingerprint,
} from '../support/shell-harness.ts'

test('opening a session wakes at the matching list publication before the poll and unsubscribes', async (t) => {
  const instanceId = 'ssh-test-dispatch-list-publish'
  shellTestScope(t, {}, instanceId)
  await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  __testSetSessionsListed(false)
  const opening = openInstanceSession(instanceId, 'newly-listed')
  await Promise.resolve()
  assert.equal(__testSessionListSubscriberCount(), 1)
  __testPublishSessionList()
  await Promise.resolve()
  assert.deepEqual(__testOpenedSessions(), [])

  __testSetSessionsListed(true)
  __testPublishSessionList()
  await opening
  assert.deepEqual(__testOpenedSessions(), [{ label: 'entry-1', sessionId: 'newly-listed' }])
  assert.equal(__testSessionListSubscriberCount(), 0)
})

test('a mounted open reaches its owner after the click stack without a frame or timer', async (t) => {
  const instanceId = 'ssh-test-dispatch-without-frame'
  shellTestScope(t, {}, instanceId)
  await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  const stale = openInstanceSession(instanceId, 'stale')
  const latest = openInstanceSession(instanceId, 'latest')
  assert.deepEqual(__testOpenedSessions(), [])
  await Promise.resolve()
  assert.deepEqual(__testOpenedSessions(), [{ label: 'entry-1', sessionId: 'latest' }])
  await Promise.all([stale, latest])
})

test('cold create reads ahead only once and uses the graph for the same source owner', async (t) => {
  const instanceId = 'ssh-test-dispatch-prepared-graph'
  const basePath = `/api/i/${instanceId}`
  const requests: string[] = []
  shellTestScope(t, { onFetch: url => requests.push(url) }, instanceId)
  const fingerprint = testSourceFingerprint(instanceId)
  shellModule.prepareSessionCreateGraph(instanceId, fingerprint, () => true)
  shellModule.prepareSessionCreateGraph(instanceId, fingerprint, () => true)
  assert.equal((await bootInstanceShell(instanceId, basePath, {} as HTMLElement, () => {})).booted, true)
  assert.deepEqual(requests, [basePath + '/api/clientGraph/graph'])
})

test('cold boot fetches its graph again when a prepared source owner is retired', async (t) => {
  const instanceId = 'ssh-test-dispatch-retired-graph'
  const basePath = `/api/i/${instanceId}`
  let requests = 0
  let recordFirstRequest!: () => void
  const firstRequest = new Promise<void>(resolve => { recordFirstRequest = resolve })
  shellTestScope(t, {
    onFetch: () => { requests += 1; recordFirstRequest() },
  }, instanceId)
  let owned = true
  shellModule.prepareSessionCreateGraph(instanceId, testSourceFingerprint(instanceId), () => owned)
  await firstRequest
  owned = false
  assert.equal((await bootInstanceShell(instanceId, basePath, {} as HTMLElement, () => {})).booted, true)
  assert.equal(requests, 2)
})

test('openInstanceSession: dispose immediately cancels an active list poll and it can never open later', async (t) => {
  const instanceId = 'ssh-test-dispatch-dispose-11'
  shellTestScope(t, { silentConsole: false }, instanceId)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  __testSetSessionsListed(false)
  const opening = openInstanceSession(instanceId, 'appears-after-dispose')
  const rejected = assert.rejects(opening, /shell disposed/)

  await Promise.resolve()
  disposeInstanceShell(instanceId)
  await rejected
  assert.equal(__testSessionListSubscriberCount(), 0)
  __testSetSessionsListed(true)
  t.mock.timers.tick(4_000)
  await Promise.resolve()
  assert.deepEqual(__testOpenedSessions(), [])
})

test('openInstanceSession: same-id replacement cancels the old holder poll while the new holder still opens', async (t) => {
  const instanceId = 'ssh-test-dispatch-replacement-12'
  shellTestScope(t, { silentConsole: false }, instanceId)
  const gen1State = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(gen1State.booted, true)
  __testSetSessionsListed(false)
  const oldOpening = openInstanceSession(instanceId, 'old-holder-session')
  const oldRejected = assert.rejects(oldOpening, /shell replaced by a newer generation/)

  const gen2State = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(gen2State.booted, true)
  await oldRejected

  __testSetSessionsListed(true)
  await openInstanceSession(instanceId, 'new-holder-session')
  t.mock.timers.tick(4_000)
  await Promise.resolve()
  assert.deepEqual(__testOpenedSessions(), [
    { label: 'entry-2', sessionId: 'new-holder-session' },
  ])
})

test('openInstanceSession: hostile delayed list/open throws reject instead of stranding the poll', async (t) => {
  const instanceId = 'ssh-test-dispatch-hostile-error'
  shellTestScope(t, { silentConsole: false }, instanceId)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)

  // First attempt schedules the 400ms poll. The external snapshot then throws
  // from the timer callback with a value that cannot itself be inspected.
  __testSetSessionsListed(false)
  const snapshotOpening = openInstanceSession(instanceId, 'snapshot-hostile')
  const snapshotRejected = assert.rejects(snapshotOpening, /unknown error/)
  await Promise.resolve()
  __testSetSessionsSnapshotError(hostileThrownValue())
  t.mock.timers.tick(400)
  await snapshotRejected

  // Exercise the independent irreversible open boundary on a later timer
  // attempt; it must reject and clean up the holder-owned cancel handle too.
  __testSetSessionsSnapshotError(undefined)
  __testSetSessionsListed(false)
  const openOpening = openInstanceSession(instanceId, 'open-hostile')
  const openRejected = assert.rejects(openOpening, /unknown error/)
  await Promise.resolve()
  __testSetSessionsListed(true)
  __testSetSessionsOpenError(hostileThrownValue())
  t.mock.timers.tick(400)
  await openRejected
  assert.deepEqual(__testOpenedSessions(), [])
})

test('disposeAllShells: active holder pollers reject and cannot reach sessions.open later', async (t) => {
  const instanceId = 'ssh-test-dispatch-dispose-all-13'
  shellTestScope(t, { silentConsole: false })
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  __testSetSessionsListed(false)
  const opening = openInstanceSession(instanceId, 'appears-after-dispose-all')
  const rejected = assert.rejects(opening, /all shells disposed/)

  disposeAllShells()
  await rejected
  __testSetSessionsListed(true)
  t.mock.timers.tick(4_000)
  await Promise.resolve()
  assert.deepEqual(__testOpenedSessions(), [])
})

test('openInstanceSession: a late boot flush keeps the original 68s total deadline', async (t) => {
  const instanceId = 'ssh-test-queued-total-deadline-14'
  shellTestScope(t, {}, instanceId)
  __testSetSessionsListed(false)
  const runGate = __testQueueRunGate('late-boot')
  let boot: ReturnType<typeof bootInstanceShell> | undefined
  let opening: Promise<void> | undefined
  try {
    opening = openInstanceSession(instanceId, 'never-listed-before-total-deadline')
    let settled = false
    void opening.then(() => { settled = true }, () => { settled = true })
    const rejected = assert.rejects(opening, /等待超时/)

    boot = bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
    await runGate.started
    t.mock.timers.tick(67_900)
    runGate.release()
    const state = await boot
    assert.equal(state.booted, true)
    await Promise.resolve()
    assert.equal(settled, false)

    // Only 100ms remains from the enqueue-time 68s budget. flush must not
    // grant a new 8s window (nor even one full 400ms retry interval).
    t.mock.timers.tick(99)
    await Promise.resolve()
    assert.equal(settled, false)
    t.mock.timers.tick(1)
    await rejected
    assert.equal(settled, true)
    assert.deepEqual(__testOpenedSessions(), [])
  } finally {
    runGate.release()
    if (boot !== undefined) await boot
    if (opening !== undefined) await Promise.allSettled([opening])
  }
})

test('openInstanceSession: a direct dispatch whose sessions service registers after the first attempt still opens', async (t) => {
  const instanceId = 'ssh-test-service-late-direct'
  shellTestScope(t, { silentConsole: false }, instanceId)
  __testSetSessionsAvailable(false)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  // The holder exists but the runtime sessions service is not registered
  // yet (boot settle waits only on root fibers). The open must stay pending
  // and poll, never fail on the first attempt.
  const opening = openInstanceSession(instanceId, 'late-service-session')
  let settled = false
  void opening.then(() => { settled = true }, () => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false)

  __testSetSessionsAvailable(true)
  t.mock.timers.tick(400)
  await opening
  assert.deepEqual(__testOpenedSessions(), [
    { label: 'entry-1', sessionId: 'late-service-session' },
  ])
})

test('openInstanceSession: a queued open flushed before the sessions service registers polls instead of failing instantly', async (t) => {
  const instanceId = 'ssh-test-service-late-flush'
  shellTestScope(t, {}, instanceId)
  __testSetSessionsAvailable(false)
  let boot: ReturnType<typeof bootInstanceShell> | undefined
  let opening: Promise<void> | undefined
  try {
    // Cold-shell click: the open is queued while the boot is still gated, so
    // the flush (right after entries.set) is the first dispatch attempt.
    const runGate = __testQueueRunGate('slow-boot')
    opening = openInstanceSession(instanceId, 'flushed-before-service')
    let settled = false
    void opening.then(() => { settled = true }, () => { settled = true })
    boot = bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
    await runGate.started
    runGate.release()
    const state = await boot
    assert.equal(state.booted, true)
    await Promise.resolve()
    assert.equal(settled, false)

    __testSetSessionsAvailable(true)
    t.mock.timers.tick(400)
    await opening
    assert.equal(settled, true)
    assert.deepEqual(__testOpenedSessions(), [
      { label: 'slow-boot', sessionId: 'flushed-before-service' },
    ])
  } finally {
    if (boot !== undefined) await Promise.allSettled([boot])
    if (opening !== undefined) await Promise.allSettled([opening])
  }
})

test('cold repeats share one open and A→B→A dispatches only the latest request', async (t) => {
  const source = 'ssh-test-queued-repeat'
  shellTestScope(t, {}, source)
  const initial = openInstanceSession(source, 'a')
  assert.equal(openInstanceSession(source, 'a'), initial)
  const middle = openInstanceSession(source, 'b')
  const latest = openInstanceSession(source, 'a')
  assert.notEqual(latest, initial)
  assert.equal(openInstanceSession(source, 'a'), latest)

  const state = await bootInstanceShell(source, `/api/i/${source}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  await Promise.all([initial, middle, latest])
  assert.deepEqual(__testOpenedSessions(), [{ label: 'entry-1', sessionId: 'a' }])
})

test('openInstanceSession: a sessions service that never registers fails loud at the deadline with the boot-readiness report', async (t) => {
  const instanceId = 'ssh-test-service-never-ready'
  shellTestScope(t, {}, instanceId)
  __testSetSessionsAvailable(false)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  const opening = openInstanceSession(instanceId, 'never-ready-session')
  const rejected = assert.rejects(opening, /boot 未完全就绪/)
  let settled = false
  void opening.then(() => { settled = true }, () => { settled = true })
  await Promise.resolve()
  // The rejection must not be synchronous: `settled` would otherwise already be
  // true with the same terminal message.
  assert.equal(settled, false)

  // Still polling halfway through the 8s budget — the failure must land on
  // the dispatch's own deadline, not on the first attempt.
  t.mock.timers.tick(4_000)
  await Promise.resolve()
  assert.equal(settled, false)
  t.mock.timers.tick(4_001)
  await rejected
  assert.equal(settled, true)
  assert.deepEqual(__testOpenedSessions(), [])
})

test('openInstanceSession: disposing while the sessions service is still absent cancels the wait and nothing opens later', async (t) => {
  const instanceId = 'ssh-test-service-dispose-wait'
  shellTestScope(t, { silentConsole: false }, instanceId)
  __testSetSessionsAvailable(false)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  const opening = openInstanceSession(instanceId, 'disposed-while-waiting')
  const rejected = assert.rejects(opening, /shell disposed/)

  disposeInstanceShell(instanceId)
  await rejected
  // The cancelled poller must not survive the holder: even a service that
  // arrives later must never reach sessions.open for the disposed shell.
  __testSetSessionsAvailable(true)
  t.mock.timers.tick(4_000)
  await Promise.resolve()
  assert.deepEqual(__testOpenedSessions(), [])
})

test('openInstanceSession: a throwing runtimeCtx read fails loud instantly (distinct from the transient undefined arm)', async (t) => {
  const instanceId = 'ssh-test-service-read-hostile'
  shellTestScope(t, {}, instanceId)
  __testSetSessionsReadError(hostileThrownValue())
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  // A throwing read is terminal on the first attempt (never-throw
  // descriptor); only an UNDEFINED read is the transient poll state.
  const opening = openInstanceSession(instanceId, 'read-hostile-session')
  const rejected = assert.rejects(opening, /unknown error/)
  await Promise.resolve()
  await rejected
  t.mock.timers.tick(4_000)
  await Promise.resolve()
  assert.deepEqual(__testOpenedSessions(), [])
})

test('openInstanceSession: a service that arrives after the first attempt but never lists the session reports 等待超时 at the deadline', async (t) => {
  const instanceId = 'ssh-test-service-late-never-listed'
  shellTestScope(t, {}, instanceId)
  __testSetSessionsAvailable(false)
  __testSetSessionsListed(false)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  const opening = openInstanceSession(instanceId, 'late-service-never-listed')
  const rejected = assert.rejects(opening, /等待超时/)

  // Attempt 1 saw no service; from attempt 2 on the service exists (so the
  // boot-readiness report must NOT fire) but the session never surfaces.
  __testSetSessionsAvailable(true)
  t.mock.timers.tick(8_001)
  await rejected
  assert.deepEqual(__testOpenedSessions(), [])
})

// ── The chamber prefetch must fire before the
// extra-row channel is consulted, and its failure is swallowed by the shell
// gate (the loud path is run()'s create-side import; a boot with no extra
// rows never even reaches the gate's await). The fixture returns the
// module-system face (manifest + prefetch) so these paths are exercised for
// real.
test('C3 gate: chamber prefetch fires after the module system install and before the boot settles', async (t) => {
  const instanceId = 'local'
  shellTestScope(t, { timers: false, silentConsole: false }, instanceId)
  __testResetEventLog()
  const state = await bootInstanceShell(instanceId, '/api/i/local', {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  const log = __testEventLog()
  assert.ok(log.includes('ensure'), `module system installed first (log: ${log.join(',')})`)
  const prefetchAt = log.indexOf('prefetch:@dsh-chamber/app')
  assert.ok(prefetchAt !== -1, `chamber prefetch fired (log: ${log.join(',')})`)
  assert.ok(prefetchAt > log.indexOf('ensure'), 'prefetch strictly after the module-system install')
})

test('C3 gate: a chamber prefetch rejection is swallowed — the boot still settles (loud owned by create-side import)', async (t) => {
  const instanceId = 'local'
  shellTestScope(t, { timers: false }, instanceId)
  __testResetEventLog()
  __testSetChamberPrefetchError(new Error('chamber bundle load failed'))
  const state = await bootInstanceShell(instanceId, '/api/i/local', {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  assert.ok(__testEventLog().includes('prefetch:@dsh-chamber/app'))
})

test('openInstanceSession: a request superseded by a newer one on the same source resolves quietly and never opens', async (t) => {
  // Per-source open requests are a last-intent-wins stream (design 05 §2.2
  // revision), and the queued (cold-boot) path is where they can
  // actually race: both clicks land in the pending queue, the settle flush then
  // walks them in FIFO order. The boot-ctx early-open arm has already opened the
  // LATEST intent during boot, so dispatching the abandoned older request would
  // visibly flip the shell back (Y→X→Y). The dispatcher must drop it: resolve
  // quietly (it is not a failure — the row error surface belongs to the newest
  // request) and never call sessions.open for it.
  const instanceId = 'ssh-test-superseded-open'
  shellTestScope(t, { silentConsole: false }, instanceId)
  // Two clicks on a source that is still booting: both are queued.
  const stale = openInstanceSession(instanceId, 'session-X')
  const fresh = openInstanceSession(instanceId, 'session-Y')
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  await Promise.all([stale, fresh])
  // The flush dispatches the queue in order; X must be skipped and Y opened.
  // The extra tick proves no stray poller re-opens the abandoned session later.
  t.mock.timers.tick(1_000)
  assert.deepEqual(
    __testOpenedSessions(),
    [{ label: 'entry-1', sessionId: 'session-Y' }],
    'the superseded request must resolve without ever touching the runtime',
  )

  // A repeat of the CURRENT session stays openable (idempotent re-open): the
  // supersession check compares against the last request, not against an
  // "already opened once" marker.
  await openInstanceSession(instanceId, 'session-Y')
  assert.deepEqual(__testOpenedSessions(), [
    { label: 'entry-1', sessionId: 'session-Y' },
    { label: 'entry-1', sessionId: 'session-Y' },
  ])

  // With no newer request in play, a pre-boot queued open still dispatches:
  // the check must never swallow the FIRST request of a source.
  const third = openInstanceSession(instanceId, 'session-Z')
  await third
  assert.deepEqual(__testOpenedSessions().at(-1), { label: 'entry-1', sessionId: 'session-Z' })
})

test('openInstanceSession: the supersede record is PER SOURCE — an open on another source never swallows this one', async (t) => {
  // The supersede rule is "last intent wins WITHIN one
  // source" (design 05 §2.2 revision). A single page-wide "last requested
  // session" would make two different servers interfere: clicking a session on B
  // while A's cold-boot open is still queued would drop A's request silently at
  // its flush (no error, no row report — the user's click just does nothing).
  // Both requests are queued BEFORE either source boots, so the flush order is
  // the only thing the dispatcher sees and the cross-source mistake is visible.
  const sourceA = 'ssh-test-supersede-per-source-a'
  const sourceB = 'ssh-test-supersede-per-source-b'
  shellTestScope(t, { silentConsole: false })
  const openA = openInstanceSession(sourceA, 'session-AX')
  const openB = openInstanceSession(sourceB, 'session-BY')
  const stateA = await bootInstanceShell(sourceA, `/api/i/${sourceA}`, {} as HTMLElement, () => {})
  const stateB = await bootInstanceShell(sourceB, `/api/i/${sourceB}`, {} as HTMLElement, () => {})
  assert.equal(stateA.booted, true)
  assert.equal(stateB.booted, true)
  await Promise.all([openA, openB])
  t.mock.timers.tick(1_000)
  assert.deepEqual(
    __testOpenedSessions(),
    [
      { label: 'entry-1', sessionId: 'session-AX' },
      { label: 'entry-2', sessionId: 'session-BY' },
    ],
    'each source must open its OWN requested session; a shared record would drop A as "superseded" by B',
  )
})

test('a page navigation aborts a warm source poll before a newer source opens', async (t) => {
  const slow = 'ssh-test-aborted-warm-open'
  const fast = 'ssh-test-latest-warm-open'
  shellTestScope(t, { silentConsole: false })
  await bootInstanceShell(slow, `/api/i/${slow}`, {} as HTMLElement, () => {})
  const stale = new AbortController()
  __testSetSessionsListed(false)
  const staleOpen = openInstanceSession(slow, 'not-yet-listed', stale.signal)
  await Promise.resolve()
  assert.equal(__testSessionListSubscriberCount(), 1)
  stale.abort()
  await staleOpen
  assert.equal(__testSessionListSubscriberCount(), 0)
  __testSetSessionsListed(true)
  __testPublishSessionList()
  const latest = openInstanceSession(fast, 'session-latest')
  await bootInstanceShell(fast, `/api/i/${fast}`, {} as HTMLElement, () => {})
  await latest
  t.mock.timers.tick(8_500)
  assert.deepEqual(__testOpenedSessions(), [{ label: 'entry-2', sessionId: 'session-latest' }])
})

test('openInstanceSession: the request record is dropped for a same-id re-add — the new incarnation is never judged superseded', async (t) => {
  // This is the invariant disposeInstanceShell's own
  // comment states ("a same-id re-add is a new generation, and its first open
  // must not be judged as superseded by the previous incarnation's last
  // request").
  //
  // The record is asserted DIRECTLY (`__testLastRequestedSession`), because the
  // behavior alone cannot see it: every dispatch follows the write of its own
  // request, so the re-added source's first open overwrites the leftover record
  // before the supersede check can compare it. A behavioral-only test would pass
  // with the retirement deleted — a lock that proves nothing. The user-visible
  // half (the re-added source's first open still reaches the runtime) is asserted
  // too.
  const instanceId = 'ssh-test-supersede-readd'
  shellTestScope(t, { silentConsole: false }, instanceId)
  const first = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(first.booted, true)
  await openInstanceSession(instanceId, 'session-X')
  assert.equal(
    shellModule.__testLastRequestedSession(instanceId),
    'session-X',
    'a live shell records the session it was asked to open',
  )
  assert.deepEqual(__testOpenedSessions(), [{ label: 'entry-1', sessionId: 'session-X' }])

  // The source leaves the registry and comes back under the SAME id.
  disposeInstanceShell(instanceId)
  assert.equal(
    shellModule.__testLastRequestedSession(instanceId),
    undefined,
    'the record retires with the source — the new incarnation must not inherit the old request',
  )
  const second = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(second.booted, true)
  await openInstanceSession(instanceId, 'session-Y')
  assert.deepEqual(
    __testOpenedSessions(),
    [
      { label: 'entry-1', sessionId: 'session-X' },
      { label: 'entry-2', sessionId: 'session-Y' },
    ],
    'the re-added source’s first open must reach the runtime, never be judged against the previous incarnation',
  )
})

test('openInstanceSession: a click presents through the official view owner and retains the session (no silent no-op)', async (t) => {
  // This locks the current pin: ISessions.open does not exist, so a dispatch still
  // calling it would throw (the fixture face has no `open`) or silently do nothing. The fixture mirrors the vendor composition —
  // uiWorkspace.openSession retains the target with source 'mainView' and
  // releases the reference it replaced — so this is the click-really-opens lock,
  // not a source-text proxy.
  const instanceId = 'ssh-test-present-retain'
  shellTestScope(t, { silentConsole: false }, instanceId)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)

  await openInstanceSession(instanceId, 'session-A')
  assert.deepEqual(__testRetainCalls(), [
    { label: 'entry-1', sessionId: 'session-A', source: 'mainView' },
  ], 'the click must retain the requested session as the official main view')
  assert.equal(__testPresentedSession('entry-1'), 'session-A')
  assert.deepEqual(__testReleasedSessions(), [], 'the first presentation replaces no reference')

  // A switch retains the new target FIRST and then releases the replaced
  // reference (vendor replaceMain order), so presentation never loses every
  // main-view reference even for one tick.
  await openInstanceSession(instanceId, 'session-B')
  assert.deepEqual(__testRetainCalls().slice(1), [
    { label: 'entry-1', sessionId: 'session-B', source: 'mainView' },
  ])
  assert.deepEqual(__testReleasedSessions(), [{ label: 'entry-1', sessionId: 'session-A' }],
    'the replaced reference must be released, or the old session stays the UI main binding')
  assert.equal(__testPresentedSession('entry-1'), 'session-B')

  // Instance destruction drops the presented reference with the ctx.
  disposeInstanceShell(instanceId)
  await Promise.resolve()
  assert.deepEqual(__testReleasedSessions(), [
    { label: 'entry-1', sessionId: 'session-A' },
    { label: 'entry-1', sessionId: 'session-B' },
  ], 'shell disposal must release the last presented reference')
})

test('openInstanceSession: a view owner that registers late still opens on the same poll', async (t) => {
  const instanceId = 'ssh-test-view-late'
  shellTestScope(t, { silentConsole: false }, instanceId)
  __testSetNavigationAvailable(false)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  // The sessions face is live but the ui-workspace row has not activated: the
  // dispatch must stay pending (transient), never fail on the first attempt.
  const opening = openInstanceSession(instanceId, 'view-late-session')
  let settled = false
  void opening.then(() => { settled = true }, () => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false)

  __testSetNavigationAvailable(true)
  t.mock.timers.tick(400)
  await opening
  assert.deepEqual(__testOpenedSessions(), [
    { label: 'entry-1', sessionId: 'view-late-session' },
  ])
})

test('openInstanceSession: a view owner that never registers fails loud with its own readiness report', async (t) => {
  const instanceId = 'ssh-test-view-never'
  shellTestScope(t, {}, instanceId)
  __testSetNavigationAvailable(false)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  const opening = openInstanceSession(instanceId, 'view-never-session')
  const rejected = assert.rejects(opening, /实例会话导航服务不可用/)
  t.mock.timers.tick(8_001)
  await rejected
  assert.deepEqual(__testOpenedSessions(), [])
})

test('fixture reflect contract: only get(name, false) answers an absent service, and the direct property is a throwing alarm', () => {
  // The production branch under test is shell.ts's reflect-only read. This pins
  // the fixture half of that lock: the direct `uiWorkspace` property must stay
  // hostile (a reinstated fallback in shell.ts explodes instead of silently
  // passing), a typo'd service name must throw on the strict default (so the
  // shell's explicit `false` argument is load-bearing), and the non-throwing
  // form must answer undefined for the absent service (the transient arm).
  const entry = new AppWebEntry({} as HTMLElement, {})
  const ctx = entry.runtimeCtx as unknown as {
    uiWorkspace?: unknown
    reflect: { get(name: string, strict?: boolean): unknown }
  }
  assert.throws(() => ctx.uiWorkspace, /must not be read directly/,
    'a direct uiWorkspace read must stay impossible: shell.ts reads the service through reflect only')
  assert.notEqual(ctx.reflect.get('uiWorkspace', false), undefined, 'the live fixture answers the view owner through reflect')
  assert.throws(() => ctx.reflect.get('uiWorksapce'), /is not registered/,
    'the strict form throws like the real cordis proxy — a typo cannot be read as the service')
  assert.equal(ctx.reflect.get('uiWorksapce', false), undefined,
    'the non-throwing form answers undefined, which is the transient poll state')
})

test('openInstanceSession: a throwing reflect lookup fails loud instantly (the proxy arm, distinct from an absent service)', async (t) => {
  const instanceId = 'ssh-test-view-reflect-hostile'
  shellTestScope(t, {}, instanceId)
  // The view owner is registered, but the LOOKUP itself throws (hostile proxy).
  // Unlike the absent-service arm this is terminal on the first attempt: the
  // dispatch must reject instead of polling until its deadline.
  __testSetNavigationReadError(hostileThrownValue())
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  const opening = openInstanceSession(instanceId, 'reflect-hostile-session')
  const rejected = assert.rejects(opening, /unknown error/)
  await Promise.resolve()
  await rejected
  t.mock.timers.tick(4_000)
  await Promise.resolve()
  assert.deepEqual(__testOpenedSessions(), [])
})

test('openInstanceSession: a ctx with no reflect face polls transiently — it never direct-reads the throwing property', async (t) => {
  // The direct-property fallback the reflect-only read removed was reachable
  // ONLY for a ctx without a reflect layer, which is why the fixture now models
  // that host: the fixed read treats it as an absent service (transient, deadline
  // report), while a reintroduced direct fallback would hit the fixture's
  // throwing uiWorkspace getter and reject on the first attempt instead.
  const instanceId = 'ssh-test-view-noreflect'
  shellTestScope(t, {}, instanceId)
  __testSetReflectAvailable(false)
  const state = await bootInstanceShell(instanceId, `/api/i/${instanceId}`, {} as HTMLElement, () => {})
  assert.equal(state.booted, true)
  const opening = openInstanceSession(instanceId, 'no-reflect-session')
  const rejected = assert.rejects(opening, /实例会话导航服务不可用/)
  let settled = false
  void opening.then(() => { settled = true }, () => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false, 'no reflect face is the transient poll state, not an instantly thrown direct read')
  t.mock.timers.tick(8_001)
  await rejected
  assert.equal(settled, true)
  assert.deepEqual(__testOpenedSessions(), [])
})
