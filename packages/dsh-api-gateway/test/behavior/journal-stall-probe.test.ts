/**
 * Behavioural coverage for the journal silence watchdog and its sibling probe
 * (design 14 §D4).
 *
 * WHY THIS FILE EXISTS. The gateway fork's other suites are pure-policy truth
 * tables plus source-text locks, and a lock can stay green while the arm itself
 * is broken. This suite imports the
 * REAL `RemoteJournalStream` and drives it with a fake logical stream and a fake
 * sibling follow, so the arm's actual behaviour — advance ⇒ replace the
 * generation, no advance ⇒ leave the subscription alone, dispose ⇒ stop — is
 * executed. Vendor leaves are stubbed by test/support/register-vendor-stubs.mjs.
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { RemoteJournalStream } from '../../src/client/journal-stream.ts'
import { RemoteStream, type RemoteStreamOptions } from '../../src/client/remote-stream.ts'
import { DEFAULT_STREAM_STALL_TIMING } from '../../src/client/stream-stall-policy.ts'

interface PageRequest { readonly maxMessages: number }
interface OpenedFrame { readonly type: 'opened'; readonly cursor: number; readonly page: unknown }

/** One logical stream: yields the frames the test wants, then stays open forever. */
function fakeLogicalStream(frames: unknown[]) {
  const controller = new AbortController()
  const calls = { restarts: 0, disposed: 0 }
  const iterator = (async function* () {
    for (const frame of frames) {
      yield { generation: 1, value: frame, signal: controller.signal, accept: (): void => {} }
    }
    await new Promise<void>((resolve) => {
      controller.signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  })()
  return {
    calls,
    get signal(): AbortSignal { return controller.signal },
    restart(): void { calls.restarts += 1 },
    async dispose(): Promise<void> {
      calls.disposed += 1
      controller.abort(new Error('disposed'))
    },
    [Symbol.asyncIterator]: () => iterator,
  }
}

/** Concrete journal whose sibling follow yields scripted opening cursors. */
class ScriptedJournal extends RemoteJournalStream<unknown, { readonly seq: number }, number, PageRequest> {
  readonly #cursors: number[]
  readonly #fail: boolean
  probeCount = 0
  readonly requests: unknown[] = []
  readonly passiveFollows: (true | undefined)[] = []
  published: string[] = []

  constructor(remote: unknown, options: unknown, cursors: number[], fail = false) {
    super(remote as never, options as never)
    this.#cursors = cursors
    this.#fail = fail
  }

  async *follow(request: unknown, signal: AbortSignal, passive?: true): AsyncIterable<OpenedFrame> {
    this.requests.push(request)
    this.passiveFollows.push(passive)
    this.probeCount += 1
    // A broken probe path (a transport that rejects the sibling follow, a vendor
    // shape drift) must widen the cadence exactly like a clean "no advance".
    if (this.#fail) throw new Error('probe path broken')
    const cursor = this.#cursors.shift() ?? -1
    yield { type: 'opened', cursor, page: { entries: [{ seq: cursor }] } }
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  }

  async readPage(): Promise<unknown> {
    throw new Error('readPage is not used by these scenarios')
  }

  repairRequest(request: PageRequest): PageRequest { return request }
}

/**
 * A journal whose live generation carries notification frames (the
 * SessionAssistantStreamFrame shape: a top-level revision). The sibling follow only
 * serves probes, exactly like ScriptedJournal.
 */
interface TestNotification { readonly revision: number }

class NotificationJournal extends RemoteJournalStream<unknown, { readonly seq: number }, number, PageRequest, TestNotification> {
  probeCount = 0

  constructor(remote: unknown, options: unknown) {
    super(remote as never, options as never)
  }

  async *follow(_request: unknown, signal: AbortSignal): AsyncIterable<OpenedFrame> {
    this.probeCount += 1
    yield { type: 'opened', cursor: -1, page: { entries: [] } }
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  }

  async readPage(): Promise<unknown> {
    throw new Error('readPage is not used by these scenarios')
  }

  repairRequest(request: PageRequest): PageRequest { return request }
}

/** A sibling follow whose return() never settles (a transport ignoring the abort). */
class StubbornJournal extends ScriptedJournal {
  override follow(): AsyncIterable<OpenedFrame> {
    this.probeCount += 1
    const frame: OpenedFrame = { type: 'opened', cursor: 7, page: { entries: [{ seq: 7 }] } }
    return {
      [Symbol.asyncIterator](): AsyncIterator<OpenedFrame> {
        return {
          next: async () => ({ done: false, value: frame }),
          return: () => new Promise<IteratorResult<OpenedFrame>>(() => {}),
        }
      },
    }
  }
}

const TIMING = {
  probeAfterMs: 2,
  probeIntervalMs: 2,
  probeTimeoutMs: 100,
  restartCooldownMs: 2,
  readDeadlineMs: 50,
}

function journalOptions(published: string[], openDeadlineMs?: number) {
  return {
    name: 'test journal',
    emptyCursor: -1,
    entries: (page: { entries: unknown[] }) => page.entries,
    hasMore: () => false,
    first: (entry: { seq: number }) => entry.seq,
    last: (entry: { seq: number }) => entry.seq,
    compare: (left: number, right: number) => left - right,
    follows: (left: number, right: number) => right === left + 1,
    publish: (change: { type: string }) => { published.push(change.type) },
    failed: (error: unknown) => { throw error },
    stall: TIMING,
    ...(openDeadlineMs === undefined ? {} : { openDeadlineMs }),
  }
}

function journal(cursors: number[], failProbes = false, stubborn = false) {
  const stream = fakeLogicalStream([{ type: 'opened', cursor: 5, page: { entries: [{ seq: 5 }] } }])
  const published: string[] = []
  const JournalClass = stubborn ? StubbornJournal : ScriptedJournal
  const journalStream = new JournalClass(
    { $stream: () => stream },
    journalOptions(published),
    cursors,
    failProbes,
  )
  journalStream.published = published
  return { journalStream, stream, published }
}

/** One logical stream whose opening frame never arrives, with a prompt dispose. */
function silentLogicalStream() {
  const controller = new AbortController()
  const calls = { disposed: 0 }
  const iterator = (async function* () {
    await new Promise<void>((resolve) => {
      controller.signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  })()
  return {
    calls,
    get signal(): AbortSignal { return controller.signal },
    restart(): void {},
    async dispose(): Promise<void> {
      calls.disposed += 1
      controller.abort(new Error('disposed'))
    },
    [Symbol.asyncIterator]: () => iterator,
  }
}

/** One logical stream: its opening frame, then a timed notification train, then silence. */
function notifyingLogicalStream(notificationCount: number, intervalMs: number) {
  const controller = new AbortController()
  const calls = { restarts: 0, disposed: 0 }
  const iterator = (async function* () {
    yield {
      generation: 1,
      value: { type: 'opened', cursor: 5, page: { entries: [{ seq: 5 }] } },
      signal: controller.signal,
      accept: (): void => {},
    }
    for (let index = 0; index < notificationCount; index++) {
      await sleep(intervalMs)
      if (controller.signal.aborted) return
      yield {
        generation: 1,
        value: { type: 'notification', notification: { revision: 10 + index } },
        signal: controller.signal,
        accept: (): void => {},
      }
    }
    await new Promise<void>((resolve) => {
      controller.signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  })()
  return {
    calls,
    get signal(): AbortSignal { return controller.signal },
    restart(): void { calls.restarts += 1 },
    async dispose(): Promise<void> {
      calls.disposed += 1
      controller.abort(new Error('disposed'))
    },
    [Symbol.asyncIterator]: () => iterator,
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Poll a predicate with a deadline: the watchdog cadence is real-time, so wait for
 * the condition instead of trusting a fixed sleep on a loaded machine. */
async function pollUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(2)
  }
  return predicate()
}

test('opening publishes the window and arms the watchdog', async () => {
  const { journalStream, published } = journal([])
  await journalStream.open({ maxMessages: 10 })
  assert.deepEqual(published, ['replace'])
  assert.ok(await pollUntil(() => journalStream.probeCount >= 1, 1_000), 'a silent opened journal must start probing the Host')
  await journalStream.dispose()
})

test('the watchdog wakes only when a probe is due, and live progress can shorten quiet backoff', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000 })
  const clock = t.mock.method(performance, 'now', () => Date.now())
  const stream = fakeLogicalStream([{ type: 'opened', cursor: 5, page: { entries: [{ seq: 5 }] } }])
  class PagingJournal extends ScriptedJournal {
    override async readPage(): Promise<unknown> { return { entries: [{ seq: 4 }] } }
  }
  const journalStream = new PagingJournal(
    { $stream: () => stream },
    { ...journalOptions([]), stall: DEFAULT_STREAM_STALL_TIMING },
    [5, 5, 5],
  )
  const settle = () => new Promise<void>(resolve => { setImmediate(resolve) })
  try {
    await journalStream.open({ maxMessages: 10 })
    const opened = clock.mock.callCount()
    t.mock.timers.tick(44_999)
    assert.equal(clock.mock.callCount(), opened, 'idle between opening and the first probe has no polling wakes')
    t.mock.timers.tick(1)
    await settle()
    assert.equal(journalStream.probeCount, 1)

    const quiet = clock.mock.callCount()
    t.mock.timers.tick(89_999)
    assert.equal(clock.mock.callCount(), quiet, 'quiet backoff has no intermediate wakes')
    t.mock.timers.tick(1)
    await settle()
    assert.equal(journalStream.probeCount, 2)

    t.mock.timers.tick(10_000)
    await journalStream.prepend({ maxMessages: 1 })
    t.mock.timers.tick(44_999)
    assert.equal(journalStream.probeCount, 2, 'the new silence window must elapse')
    t.mock.timers.tick(1)
    await settle()
    assert.equal(journalStream.probeCount, 3, 'fresh progress re-arms earlier than the quiet deadline')
    assert.equal(stream.calls.restarts, 0)
  } finally {
    await journalStream.dispose()
  }
  const disposed = clock.mock.callCount()
  t.mock.timers.tick(180_000)
  assert.equal(clock.mock.callCount(), disposed, 'disposal cancels the pending wake')
})

function probeDemand(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  t.mock.method(performance, 'now', () => Date.now())
  const waiting: { target: unknown; signal: AbortSignal; release: () => void }[] = []
  const waitForProbe = (target: unknown, signal: AbortSignal) => new Promise<void>(resolve => {
    waiting.push({ target, signal, release: resolve })
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms)
    await new Promise<void>(resolve => { setImmediate(resolve) })
  }
  return { waiting, waitForProbe, advance }
}

test('a parked watchdog has no request deadline, rechecks progress and spaces probes from actual admission', async t => {
  const { waiting, waitForProbe, advance } = probeDemand(t)
  const stream = fakeLogicalStream([{ type: 'opened', cursor: 5, page: { entries: [{ seq: 5 }] } }])
  const address = { kind: 'session', sessionId: 's' }
  const factory = { $stream: () => stream, $waitForJournalProbe: waitForProbe }
  class PagingJournal extends ScriptedJournal {
    override async readPage(): Promise<unknown> { return { entries: [{ seq: 4 }] } }
  }
  const options = { ...journalOptions([]), probeAddress: address, stall: DEFAULT_STREAM_STALL_TIMING }
  const journalStream = new PagingJournal(factory, options, [5])
  try {
    await journalStream.open({ maxMessages: 10 })
    await advance(45_000)
    assert.equal(waiting[0]?.target, address)
    await advance(180_000)
    assert.equal(waiting.length, 1)
    assert.equal(journalStream.probeCount, 0)
    await journalStream.prepend({ maxMessages: 1 })
    waiting[0]!.release()
    await advance(0)
    assert.equal(journalStream.probeCount, 0, 'fresh progress invalidates parked work')
    await advance(45_000)
    await advance(180_000)
    waiting[1]!.release()
    await advance(0)
    assert.equal(journalStream.probeCount, 1)
    await advance(89_999)
    assert.equal(waiting.length, 2)
    await advance(1)
    assert.equal(waiting.length, 3)
  } finally {
    await journalStream.dispose()
  }
  await advance(180_000)
  assert.equal(waiting[2]?.signal.aborted, true)
  assert.equal(journalStream.probeCount, 1)
  assert.equal(stream.calls.restarts, 0)
})

test('promotion racing restart or disposal never probes the retired physical generation', async t => {
  const { waiting, waitForProbe, advance } = probeDemand(t)
  const connection = { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } }
  const factory = {
    $stream: <Item>(options: RemoteStreamOptions<Item>) => new RemoteStream(connection, options),
    $waitForJournalProbe: waitForProbe,
  }
  const options = { ...journalOptions([]), probeAddress: 's', stall: DEFAULT_STREAM_STALL_TIMING }
  const journalStream = new ScriptedJournal(factory, options, [5, 5, 5])
  t.after(() => journalStream.dispose())
  await journalStream.open({ maxMessages: 10 })
  await advance(45_000)
  waiting[0]!.release()
  journalStream.restart()
  await advance(0)
  assert.equal(waiting[0]?.signal.aborted, true)
  assert.deepEqual(journalStream.passiveFollows, [undefined, undefined])
  await advance(44_999)
  assert.equal(waiting.length, 1)
  await advance(1)
  waiting[1]!.release()
  await advance(0)
  assert.deepEqual(journalStream.passiveFollows, [undefined, undefined, true])
  await advance(90_000)
  waiting[2]!.release()
  await journalStream.dispose()
  await advance(180_000)
  assert.equal(waiting[2]?.signal.aborted, true)
  assert.equal(waiting.length, 3)
  assert.deepEqual(journalStream.passiveFollows, [undefined, undefined, true])
})

test('the watchdog uses the domain probe request after a compact opening', async () => {
  class CompactProbeJournal extends ScriptedJournal {
    protected override stallProbeRequest(): PageRequest { return { maxMessages: 1 } }
  }
  const stream = fakeLogicalStream([{ type: 'opened', cursor: 5, page: { entries: [{ seq: 5 }] } }])
  const journalStream = new CompactProbeJournal({ $stream: () => stream }, journalOptions([]), [5])
  await journalStream.open({ maxMessages: 50 }, { maxMessages: 18 })
  assert.ok(await pollUntil(() => journalStream.probeCount >= 1, 1_000))
  assert.deepEqual(journalStream.requests[0], { maxMessages: 1 })
  assert.equal(journalStream.passiveFollows[0], true)
  assert.equal(stream.calls.restarts, 0)
  await journalStream.dispose()
})

test('a physical reopen uses the normal request after the compact page has published', async () => {
  const stream = fakeLogicalStream([{ type: 'opened', cursor: 5, page: { entries: [{ seq: 5 }] } }])
  const transport: { follow?: (signal: AbortSignal) => AsyncIterable<OpenedFrame> } = {}
  const journalStream = new ScriptedJournal({
    $stream(options: { open: NonNullable<typeof transport.follow> }) {
      transport.follow = options.open
      return stream
    },
  }, { ...journalOptions([]), stall: { ...TIMING, probeAfterMs: 1_000 } }, [5, 5])
  const { follow } = transport
  assert.ok(follow)
  const opening = journalStream.open({ maxMessages: 240 }, { maxMessages: 18 })
  try {
    for await (const frame of follow(stream.signal)) {
      assert.equal(frame.cursor, 5)
      break
    }
    await opening
    for await (const frame of follow(stream.signal)) {
      assert.equal(frame.cursor, 5)
      break
    }
    assert.deepEqual(journalStream.requests, [{ maxMessages: 18 }, { maxMessages: 240 }])
    assert.deepEqual(journalStream.passiveFollows, [undefined, undefined])
  } finally {
    await journalStream.dispose()
  }
})

test('a logical open with no opening frame fails at its total deadline and disposes', async () => {
  // The carrier's per-episode opening deadline bounds ONE physical attempt; the
  // logical open retries generations. Without a total bound this promise stayed
  // pending forever and the vendor Session stayed latched at 'loading'.
  const stream = silentLogicalStream()
  const published: string[] = []
  const journalStream = new ScriptedJournal(
    { $stream: () => stream },
    journalOptions(published, 40),
    [],
    false,
  )
  await assert.rejects(
    journalStream.open({ maxMessages: 10 }),
    /delivered no opening item within 40ms/,
    'the stuck open must reject with the domain failure, not await forever',
  )
  assert.ok(stream.calls.disposed >= 1, 'the stuck logical stream must be disposed, not left in flight')
  assert.deepEqual(published, [], 'no opening window may be published for a frame that never arrived')
  await assert.rejects(journalStream.open({ maxMessages: 10 }), /already opened/,
    'a stuck open is not retried in place: recovery is a new stream/resync')
})

test('a probe that finds no Host advance never restarts the generation', async () => {
  const { journalStream, stream } = journal([5, 5, 5])
  await journalStream.open({ maxMessages: 10 })
  assert.ok(await pollUntil(() => journalStream.probeCount >= 2, 1_000), 'the watchdog must keep probing while the stream is silent')
  assert.equal(stream.calls.restarts, 0, 'legal silence must never churn the subscription')
  await journalStream.dispose()
})

test('a notification-only flow is never probed as silent (progress, not replace/append, is delivery)', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  t.mock.method(performance, 'now', () => Date.now())
  const timing = {
    probeAfterMs: 30,
    probeIntervalMs: 30,
    probeTimeoutMs: 100,
    restartCooldownMs: 30,
    readDeadlineMs: 50,
  }
  const notificationCount = 10
  const interval = 7
  const stream = notifyingLogicalStream(notificationCount, interval)
  const published: string[] = []
  const journalStream = new NotificationJournal(
    { $stream: () => stream },
    { ...journalOptions(published), stall: timing },
  )
  const settle = () => new Promise<void>(resolve => { setImmediate(resolve) })
  try {
    await journalStream.open({ maxMessages: 10 })
    await settle()
    for (let delivered = 1; delivered <= notificationCount; delivered += 1) {
      t.mock.timers.tick(interval)
      await settle()
      assert.equal(published.filter(type => type === 'notification').length, delivered)
      assert.equal(journalStream.probeCount, 0, 'a producing notification stream must not probe the Host')
    }

    t.mock.timers.tick(timing.probeAfterMs - 1)
    await settle()
    assert.equal(journalStream.probeCount, 0, 'the silence window starts at the last notification')
    t.mock.timers.tick(1)
    await settle()
    assert.equal(journalStream.probeCount, 1, 'silence after the notification train must reach the probe window')
    assert.equal(stream.calls.restarts, 0, 'a no-advance probe never churns the generation')
  } finally {
    await journalStream.dispose()
  }
})

test('an advanced Host cursor replaces the generation (regression: frame unwrapping)', async () => {
  const { journalStream, stream } = journal([7])
  await journalStream.open({ maxMessages: 10 })
  assert.ok(await pollUntil(() => stream.calls.restarts >= 1, 1_000), 'a proven advance must replace the physical generation')
  assert.equal(stream.calls.restarts, 1, 'the arm replaces the generation exactly once')
  await journalStream.dispose()
})

test('a broken probe path widens the cadence instead of probing every tick', async () => {
  const { journalStream, stream } = journal([], true)
  await journalStream.open({ maxMessages: 10 })
  assert.ok(await pollUntil(() => journalStream.probeCount >= 2, 1_000), 'the watchdog must keep probing')
  const seen = journalStream.probeCount
  await sleep(120)
  const grown = journalStream.probeCount
  assert.ok(grown >= seen, 'the watchdog must not stop after a failed probe')
  // probeIntervalMs is 2 ms here: a path that forgets to widen after a throw would
  // attempt ~60 probes in this window; the widened path (doubling per no-advance)
  // attempts a handful. Jitter can only make the count LOWER, never higher.
  assert.ok(grown - seen <= 6, 'a failed probe must widen the cadence (saw ' + String(grown - seen) + ' probes)')
  assert.equal(stream.calls.restarts, 0, 'a failed probe is never evidence of an advance')
  await journalStream.dispose()
})

test('a sibling follow whose return never settles does not disable the arm', async () => {
  // The probe aborts the follow before tearing it down, and the teardown itself is
  // bounded: an iterator that ignores both must not leave probing=true forever
  // (that would silently switch this stream's silent-journal arm off).
  const { journalStream, stream } = journal([], false, true)
  await journalStream.open({ maxMessages: 10 })
  assert.ok(await pollUntil(() => journalStream.probeCount >= 2, 2_500), 'the watchdog must keep probing')
  assert.ok(stream.calls.restarts >= 1, 'the first probe found an advance and must have restarted')
  await journalStream.dispose()
})

test('a probe cursor BEHIND the applied one never restarts', async () => {
  // The Host must ADVANCE; a stale/regressed cursor (a replaced generation that
  // has not caught up) would otherwise be restarted into a protocol violation.
  const { journalStream, stream } = journal([3, 3])
  await journalStream.open({ maxMessages: 10 })
  assert.ok(await pollUntil(() => journalStream.probeCount >= 2, 1_000), 'the probe must have run')
  assert.equal(stream.calls.restarts, 0, 'only an advance may replace the generation')
  await journalStream.dispose()
})

test('dispose stops the watchdog and releases the logical stream', async () => {
  const { journalStream, stream } = journal([5])
  await journalStream.open({ maxMessages: 10 })
  assert.ok(await pollUntil(() => journalStream.probeCount >= 1, 1_000))
  await journalStream.dispose()
  const probed = journalStream.probeCount
  await sleep(20)
  assert.equal(journalStream.probeCount, probed, 'a disposed journal must not keep probing')
  assert.ok(stream.calls.disposed >= 1)
})

test('a settled probe leaves no deadline timer armed', async () => {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const armed = new Set<unknown>()
  const cleared = new Set<unknown>()
  // The probe's deadline and its teardown bound are the only timers armed with
  // probeTimeoutMs; tracking that window alone keeps the suite's own 2 ms sleeps
  // (and any runner timer) out of the count. A timer that FIRES removes itself, but
  // a probe that answers inside its window must never let its timer fire: a leaked
  // deadline is still in `armed` when this asserts.
  ;(globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((run: () => void, ms?: number) => {
    let handle: ReturnType<typeof setTimeout>
    handle = originalSetTimeout(() => { armed.delete(handle); run() }, ms)
    if (ms === TIMING.probeTimeoutMs) armed.add(handle)
    return handle
  }) as unknown as typeof setTimeout
  ;(globalThis as { clearTimeout: typeof clearTimeout }).clearTimeout = ((handle: unknown) => {
    if (armed.has(handle)) cleared.add(handle)
    originalClearTimeout(handle as ReturnType<typeof setTimeout>)
  }) as typeof clearTimeout
  try {
    const { journalStream } = journal([7])
    await journalStream.open({ maxMessages: 10 })
    assert.ok(await pollUntil(() => journalStream.probeCount >= 1, 1_000), 'the probe must have run')
    await sleep(10)
    assert.ok(armed.size >= 1, 'the shared deadline must have been armed')
    assert.equal(cleared.size, armed.size, 'every deadline timer must be cleared once the probe settles')
    await journalStream.dispose()
  } finally {
    ;(globalThis as { setTimeout: typeof setTimeout }).setTimeout = originalSetTimeout
    ;(globalThis as { clearTimeout: typeof clearTimeout }).clearTimeout = originalClearTimeout
  }
})
