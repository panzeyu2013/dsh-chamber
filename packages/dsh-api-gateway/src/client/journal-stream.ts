/** Cursor, page, and live-tail coordination over a reconnecting Remote stream. */

import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { RemoteStreamCarrierError, UNREF_SCHEDULER, type RemoteStreamCarrierFailure } from './stream-client.ts'
import {
  decideStreamStallAction,
  DEFAULT_STREAM_STALL_TIMING,
  streamStallProbeDelayMs,
  type StreamStallClock,
  type StreamStallTiming,
} from './stream-stall-policy.ts'
import type {
  RemoteStream,
  RemoteStreamItem,
  RemoteStreamOptions,
} from './remote-stream.ts'
import { LADDER_TABLES, withDeadline } from '@dsh-chamber/dsh-stream-state'

function protocolViolation(message: string): RemoteError<'gateway/internal'> {
  return new RemoteError('gateway/internal', message, {})
}

/** Probe intervals measure elapsed time, never wall-clock adjustments. */
function elapsedClock(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

/** Transport-neutral opening snapshot, durable entry, or cursorless notification. */
export type RemoteJournalFrame<Entry, Cursor, Page, Notification = never> =
  | { readonly type: 'opened'; readonly cursor: Cursor; readonly page: Page }
  | { readonly type: 'entry'; readonly entry: Entry }
  | ([Notification] extends [never]
    ? never
    : { readonly type: 'notification'; readonly notification: Notification })

/** One journal-window update or cursorless domain notification. */
export type RemoteJournalChange<Page, Entry, Notification = never> =
  | {
    readonly type: 'replace'
    readonly page: Page
    readonly entries: readonly Entry[]
    readonly hasMore: boolean
  }
  | {
    readonly type: 'prepend'
    readonly page: Page
    readonly entries: readonly Entry[]
    readonly hasMore: boolean
  }
  | { readonly type: 'append'; readonly entry: Entry }
  | ([Notification] extends [never]
    ? never
    : { readonly type: 'notification'; readonly notification: Notification })

type JournalStreamItem<Page, Entry, Cursor, Notification> = RemoteStreamItem<
  RemoteJournalFrame<Entry, Cursor, Page, Notification>
>

// Both opening history and gap repair have to drain the live tail to observe a
// generation change. Bound retained frames even if the page never answers.
const MAX_PENDING_TAIL = 4_096

/** Private to the gateway client. A Host error cannot supply this identity. */
export const SESSION_EVENTS_RESPONSE_LOST = Symbol('session events response lost')

type JournalRead<Page, Item> =
  | { readonly type: 'read-limit'; readonly error: unknown }
  | { readonly type: 'page'; readonly page: Page }
  | { readonly type: 'page-error'; readonly error: unknown }
  | { readonly type: 'superseded'; readonly item: Item }

interface JournalOpening<Page, Cursor> {
  readonly page: Page
  readonly cursor: Cursor
  readonly signal: AbortSignal
  readonly generation: number
}

/** Gateway capability used to create one reconnecting Remote stream. */
export interface RemoteStreamFactory {
  /** Optional per-boot demand policy. The address is opaque to the gateway. */
  $waitForJournalProbe?(address: unknown, signal: AbortSignal): Promise<void> | undefined
  /** Create one independently cancellable logical stream. */
  $stream<Item>(options: RemoteStreamOptions<Item>): RemoteStream<Item>
}

/** Domain publication and cursor operations for one addressed journal stream. */
export interface RemoteJournalStreamOptions<Page, Entry, Cursor, Notification = never> {
  readonly name: string
  readonly probeAddress?: unknown
  /** Cursor representing a journal with no entries. */
  readonly emptyCursor: Cursor
  readonly entries: (page: Page) => readonly Entry[]
  readonly hasMore: (page: Page) => boolean
  readonly first: (entry: Entry) => Cursor
  /** Inclusive final cursor, which must not precede the first. */
  readonly last: (entry: Entry) => Cursor
  readonly compare: (left: Cursor, right: Cursor) => number
  /** Test whether the right cursor immediately follows the left cursor. */
  readonly follows: (left: Cursor, right: Cursor) => boolean
  /** Apply one complete journal-window change or cursorless notification. */
  readonly publish: (change: RemoteJournalChange<Page, Entry, Notification>) => void
  /** Compare domain progress in a fresh passive opening at the applied durable cursor. */
  readonly isProbeAhead?: (page: Page) => boolean
  /** Observe a retryable carrier loss before reconnection. */
  readonly carrierFailed?: (error: RemoteStreamCarrierFailure) => void
  /** chamber patch: silence-watchdog timing override. */
  readonly stall?: Partial<StreamStallTiming>
  /**
   * chamber patch (design 14 §D4): total deadline for ONE `open()` across every
   * physical generation it retries. The carrier's per-episode opening deadline bounds
   * a single attempt only; a host that never answers would otherwise leave the
   * logical open pending forever and the vendor Session latched at `loading`.
   * Expiry rejects with a RemoteError, so the domain face reaches its own `error`
   * state. Defaults to the page's own failing bound
   * ({@link LADDER_TABLES.streamHealth.loadingFailedMs}), keeping both faces in one
   * window.
   */
  readonly openDeadlineMs?: number
  /** Publish a terminal stream, page, or protocol failure after opening. */
  readonly failed: (error: unknown) => void
}

/**
 * Owns snapshot-first opening, ordered live delivery, pagination, and repair. The
 * domain retains its published window during reconnection; a replacement is published
 * only after the opening page reaches the generation's cursor. Notifications never
 * change a cursor and wait behind an in-flight gap repair.
 */
export abstract class RemoteJournalStream<
  Page, Entry, Cursor, PageRequest = void, Notification = never,
> {
  private readonly stream: RemoteStream<RemoteJournalFrame<Entry, Cursor, Page, Notification>>
  private initialRequest!: PageRequest
  private firstRequest: PageRequest | undefined
  private reconnectRequest: PageRequest | undefined
  private compactReconnectSignal: AbortSignal | undefined
  private resumeCursor: Cursor | undefined
  private hasResumeCursor = false
  private generation = 0
  private firstCursor: Cursor | undefined
  private lastCursor: Cursor | undefined
  private appliedSignal: AbortSignal | undefined
  /** Fence a passive probe against progress published while it was in flight. */
  private publicationRevision = 0
  /** Invalidate page reads that started against a replaced or prepended window. */
  private windowRevision = 0
  private started = false
  private opened = false
  private disposed = false
  private done: Promise<void> | undefined
  private closing: Promise<void> | undefined
  private pendingNext: Promise<IteratorResult<JournalStreamItem<Page, Entry, Cursor, Notification>>> | undefined
  /** Tail items received while an opening's history was filling, newest first for replay. */
  private replay: JournalStreamItem<Page, Entry, Cursor, Notification>[] = []
  private retryingReconnectPage = false
  private repairingGap = false
  private retryingGap: { through: Cursor } | undefined
  // chamber patch: silence-watchdog state; `lastProgressAt` advances on every
  // published item, so a producing stream never reaches the probe window.
  private readonly stallTiming: StreamStallTiming
  private readonly waitForProbe?: (signal: AbortSignal) => Promise<void> | undefined
  private stallTimer: ReturnType<typeof setTimeout> | undefined
  private stallWakeAt: number | undefined
  private lastProgressAt: number
  private lastProbeAt: number | undefined
  private lastRestartAt: number | undefined
  private probing = false
  /** Consecutive probes that found no Host advance (widens the probe cadence). */
  private quietProbes = 0
  /** Total deadline for one logical open's first frame (see options). */
  private readonly openDeadlineMs: number

  /** @param remote - Gateway factory for the reconnecting physical-generation stream. */
  protected constructor(
    remote: RemoteStreamFactory,
    private readonly options: RemoteJournalStreamOptions<Page, Entry, Cursor, Notification>,
  ) {
    this.openDeadlineMs = options.openDeadlineMs ?? LADDER_TABLES.streamHealth.loadingFailedMs
    this.stallTiming = { ...DEFAULT_STREAM_STALL_TIMING, ...options.stall }
    if (options.probeAddress !== undefined && remote.$waitForJournalProbe) {
      this.waitForProbe = signal => remote.$waitForJournalProbe?.(options.probeAddress, signal)
    }
    this.lastProgressAt = elapsedClock()
    this.stream = remote.$stream<RemoteJournalFrame<Entry, Cursor, Page, Notification>>({
      name: options.name,
      open: signal => {
        const reconnectRequest = this.opened ? this.reconnectRequest : undefined
        this.compactReconnectSignal = reconnectRequest === undefined ? undefined : signal
        return this.follow(this.firstRequest ?? reconnectRequest ?? this.initialRequest, signal)
      },
      ended: accepted => accepted
        ? new RemoteStreamCarrierError(`${options.name} ended without a terminal result`)
        : protocolViolation(
          `${this.hasResumeCursor ? 'resumed ' : ''}${options.name} ended before its opening cursor`,
        ),
      ...(options.carrierFailed === undefined
        ? {}
        : { carrierFailed: options.carrierFailed }),
    })
  }

  /** Open a journal generation or read its progress without activating it. */
  protected abstract follow(
    request: PageRequest,
    signal: AbortSignal,
    passive?: true,
  ): AsyncIterable<RemoteJournalFrame<Entry, Cursor, Page, Notification>>

  /** Read one journal page through the addressed domain source; its tail equals
   *  `through` unless the request selects older entries. */
  protected abstract readPage(request: PageRequest, through: Cursor, signal: AbortSignal): Promise<Page>

  /** Read durable history ending immediately before an opening's first entry.
   * Domains without an exact predecessor read keep ordinary opening semantics. */
  protected readReconnectPage(_initial: PageRequest, _before: Cursor, _retainFrom: Cursor, _signal: AbortSignal): Promise<Page> | undefined {
    return undefined
  }

  /** Derive an unbounded-tail request from the initial page request. */
  protected abstract repairRequest(initial: PageRequest): PageRequest

  /** Narrow a sibling follow that only checks for progress. Without a domain
   * override, retain the request shape used to open the journal. */
  protected stallProbeRequest(initial: PageRequest): PageRequest { return initial }

  /** Cancellation lifetime shared by follow and page calls. */
  get signal(): AbortSignal {
    return this.stream.signal
  }

  /** Establish follow with optional compact requests for initial and resumed openings.
   * Resumed openings use the normal request once paging or repair widens the window,
   * or if the compact opening would discard published history. */
  async open(request: PageRequest, firstRequest?: PageRequest, reconnectRequest?: PageRequest): Promise<void> {
    if (this.started) throw new Error(`${this.options.name} already opened`)
    this.started = true
    this.initialRequest = request
    this.firstRequest = firstRequest
    this.reconnectRequest = reconnectRequest
    const iterator = this.stream[Symbol.asyncIterator]()
    const firstFrame = this.takeNext(iterator)
    try {
      // chamber patch (design 14 §D4): the carrier's opening deadline bounds ONE
      // physical attempt, while the logical open retries generations. Without this
      // total bound a host that never answers leaves this promise pending and the
      // vendor Session latched at 'loading' with no retry lever. Expiry rejects with
      // a RemoteError, so the domain face reaches its own 'error' state; the bound is
      // the page's failing bound, so both faces flip in the same window.
      const bounded = await withDeadline<IteratorResult<JournalStreamItem<Page, Entry, Cursor, Notification>> | 'expired'>(firstFrame, {
        ms: this.openDeadlineMs,
        onExpire: () => 'expired' as const,
        scheduler: UNREF_SCHEDULER,
      })
      if (bounded.settled === 'deadline') {
        throw protocolViolation(
          `${this.options.name} delivered no opening item within ${String(this.openDeadlineMs)}ms`,
        )
      }
      const first = bounded.value as IteratorResult<JournalStreamItem<Page, Entry, Cursor, Notification>>
      if (first.done) throw protocolViolation(`${this.options.name} ended before its opening cursor`)
      const opening = this.opening(first.value, false)
      const entries = this.openingEntries(opening.page, opening.cursor)
      this.replaceFromOpening(opening, entries, this.options.hasMore(opening.page))
      this.opened = true
      this.startStallWatchdog()
      this.done = this.consume(iterator)
    } catch (error) {
      await this.stream.dispose()
      // The losing read settles with the disposed generation; its rejection must
      // never surface as an unhandled rejection.
      void firstFrame.catch(() => undefined)
      throw error
    }
  }

  /** Read and prepend one older page after a successful open. */
  async prepend(request: PageRequest): Promise<void> {
    if (!this.opened || this.disposed) throw new Error(`${this.options.name} is not open`)
    this.reconnectRequest = undefined
    const revision = this.windowRevision
    const readAbort = new AbortController()
    const signal = AbortSignal.any([this.stream.signal, readAbort.signal])
    const reading = this.readPage(request, this.currentCursor(), signal)
    // AbortSignal.timeout alone is not a deadline: a transport that ignores it
    // leaves the awaited promise pending forever. Race the read itself, then
    // discard any late result through the window/lifetime fences below.
    const bounded = await withDeadline(reading, {
      ms: this.stallTiming.readDeadlineMs,
      onExpire: () => {
        readAbort.abort(new Error(`${this.options.name} history read deadline`))
        return undefined as Page
      },
      scheduler: UNREF_SCHEDULER,
    })
    if (bounded.settled === 'deadline') {
      throw protocolViolation(`${this.options.name} history read exceeded ${String(this.stallTiming.readDeadlineMs)}ms`)
    }
    const page = bounded.value as Page
    this.stream.signal.throwIfAborted()
    if (revision !== this.windowRevision) return
    const entries = this.options.entries(page)
    this.assertPage(entries)
    const before = this.firstCursor
    const accepted = before === undefined
      ? [...entries]
      : entries.filter(entry => this.options.compare(this.options.first(entry), before) < 0)
    const tail = accepted.at(-1)
    if (tail !== undefined && before !== undefined
      && !this.options.follows(this.options.last(tail), before)) {
      this.publish({ type: 'prepend', page, entries: [], hasMore: false })
      throw protocolViolation(`${this.options.name} history page is discontinuous`)
    }
    const first = accepted[0]
    if (first !== undefined) this.firstCursor = this.options.first(first)
    this.windowRevision++
    this.publish({
      type: 'prepend',
      page,
      entries: accepted,
      hasMore: this.options.hasMore(page),
    })
  }

  /**
   * Record that the domain no longer publishes entries before `cursor`, so a later page may return them again.
   * @param cursor - first cursor of an entry the open, published window still holds.
   */
  protected releaseBefore(cursor: Cursor): void {
    this.firstCursor = cursor
  }

  /** Replace the active physical generation while retaining the published window. */
  restart(): void {
    this.stream.restart()
  }

  /** Permanently stop follow, page requests, and the background consumer. */
  dispose(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.disposed = true
    this.stopStallWatchdog()
    const done = this.done
    const closing = (async () => {
      await this.stream.dispose()
      await done
    })()
    this.closing = closing
    return closing
  }

  /** Publish one change and restart the watchdog's silence window, including on
   * cursorless notifications and completed pagination. */
  private publish(change: RemoteJournalChange<Page, Entry, Notification>): void {
    if (this.disposed) return
    const wasQuiet = this.quietProbes > 0
    this.lastProgressAt = elapsedClock()
    this.quietProbes = 0
    this.publicationRevision++
    this.options.publish(change)
    // Progress normally moves the deadline later. Only leaving quiet backoff
    // can move it earlier, so streaming chunks do not churn the timer.
    if (wasQuiet && this.opened) this.startStallWatchdog()
  }

  private stallClock(): StreamStallClock {
    return {
      now: elapsedClock(),
      lastProgressAt: this.lastProgressAt,
      lastProbeAt: this.lastProbeAt,
      lastRestartAt: this.lastRestartAt,
      probing: this.probing,
      quietProbes: this.quietProbes,
    }
  }

  /** Arm one wake at the next eligible probe time once the opening is published. */
  private startStallWatchdog(): void {
    if (this.disposed || this.repairingGap || this.appliedSignal?.aborted !== false) return
    const clock = this.stallClock()
    const delay = streamStallProbeDelayMs(clock, this.stallTiming)
    if (delay === undefined) return
    const wakeAt = clock.now + delay
    if (this.stallWakeAt !== undefined && this.stallWakeAt <= wakeAt) return
    this.stopStallWatchdog()
    this.stallWakeAt = wakeAt
    const timer = setTimeout(() => {
      this.stallTimer = undefined
      this.stallWakeAt = undefined
      void this.checkStall().finally(() => this.startStallWatchdog())
    }, Math.max(1, Math.ceil(delay)))
    // Do not hold a host process open for the watchdog.
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.stallTimer = timer
  }

  private stopStallWatchdog(): void {
    clearTimeout(this.stallTimer)
    this.stallTimer = undefined
    this.stallWakeAt = undefined
  }

  /**
   * Restart only when a passive opening proves the Host advanced while the same
   * local generation and publication stayed silent.
   */
  private async checkStall(): Promise<void> {
    const appliedSignal = this.appliedSignal
    if (this.disposed || this.repairingGap || appliedSignal?.aborted !== false) return
    const publication = this.publicationRevision
    const clock = this.stallClock()
    const action = decideStreamStallAction(clock, this.stallTiming)
    if (action !== 'probe') return
    this.probing = true
    const stale = (): boolean => this.disposed || this.repairingGap || appliedSignal.aborted
      || appliedSignal !== this.appliedSignal || publication !== this.publicationRevision
    let advanced = false
    try {
      // Waiting for demand owns no deadline, lease or sibling stream. The live
      // generation keeps publishing and its abort also retires the wait.
      try {
        const demand = this.waitForProbe?.(appliedSignal)
        if (demand) await demand
      } catch { /* an unavailable policy must not disable progress detection */ }
      if (stale()) return
      this.lastProbeAt = elapsedClock()
      advanced = await this.probeHostAdvance(appliedSignal)
    } catch {
      // Diagnostic only: a probe failure never escapes, and counts as "no advance"
      // (a broken probe path must not keep a sibling follow in flight forever).
    } finally {
      this.probing = false
    }
    if (stale()) return
    if (advanced) {
      this.lastRestartAt = elapsedClock()
      this.lastProgressAt = elapsedClock()
      this.quietProbes = 0
      this.stream.restart()
      return
    }
    this.quietProbes += 1
  }

  /** Open a sibling follow to compare the durable cursor and then domain progress. */
  private async probeHostAdvance(appliedSignal: AbortSignal): Promise<boolean> {
    const deadline = new AbortController()
    const signal = AbortSignal.any([appliedSignal, deadline.signal])
    const iterator = this.follow(this.stallProbeRequest(this.initialRequest), signal, true)[Symbol.asyncIterator]()
    try {
      // The deadline is the shared primitive: one handle, always cleared, so a probe
      // that answers in time leaves no timer; expiry aborts the sibling follow (the mux
      // sends its cancel frame) and reports "no advance" instead of escaping.
      const raced = await withDeadline<IteratorResult<RemoteJournalFrame<Entry, Cursor, Page, Notification>>>(iterator.next(), {
        ms: this.stallTiming.probeTimeoutMs,
        onExpire: () => {
          deadline.abort(new Error('journal stall probe deadline'))
          return { done: true as const, value: undefined as never }
        },
        scheduler: UNREF_SCHEDULER,
      })
      if (raced.settled === 'deadline' || raced.value === undefined) return false
      const next = raced.value
      // A sibling follow yields RemoteJournalFrame directly, not the RemoteStreamItem wrapper.
      if (next.done || next.value.type !== 'opened') return false
      const applied = this.lastCursor
      if (applied === undefined) return false
      const compared = this.options.compare(next.value.cursor, applied)
      if (compared > 0) return true
      // A cursor BEHIND the applied one is a replacement generation opening earlier:
      // restarting on it trips the resumed-generation guard and kills the journal.
      // Domain progress is comparable only at the same durable cursor.
      if (compared < 0) return false
      return this.options.isProbeAhead?.(next.value.page) ?? false
    } finally {
      deadline.abort(new Error('journal stall probe finished'))
      // Bounded teardown: a follow whose return() ignores the aborted signal must not
      // leave probing=true forever; the abort above already released the host-side follow.
      const closing = Promise.resolve(iterator.return?.(undefined)).then(
        () => undefined,
        () => undefined,
      )
      // Same primitive for the bound: it clears its own unref'd timer.
      await withDeadline(closing, {
        ms: this.stallTiming.probeTimeoutMs,
        onExpire: () => undefined,
        scheduler: UNREF_SCHEDULER,
      })
    }
  }

  private async consume(
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
  ): Promise<void> {
    try {
      while (true) {
        const next = await this.takeNext(iterator)
        if (next.done) return
        const item = next.value
        if (item.signal.aborted) continue
        if (item.generation !== this.generation) {
          await this.resumeGeneration(item, iterator)
          continue
        }
        if (item.value.type === 'opened') {
          throw protocolViolation(`${this.options.name} emitted more than one opening cursor`)
        }
        if (item.value.type === 'notification') {
          this.publishNotification(item.value.notification)
          continue
        }
        await this.acceptEntry(item.value.entry, item, iterator)
      }
    } catch (error) {
      if (this.disposed) return
      this.stopStallWatchdog()
      void this.stream.dispose()
      this.options.failed(error)
    }
  }

  private async resumeGeneration(
    initial: JournalStreamItem<Page, Entry, Cursor, Notification>,
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
  ): Promise<void> {
    let item: JournalStreamItem<Page, Entry, Cursor, Notification> | undefined = initial
    while (item !== undefined) {
      if (item.signal.aborted) return
      const opening = this.opening(item, true)
      const entries = this.openingEntries(opening.page, opening.cursor)
      const first = entries[0]
      const hasMore = this.options.hasMore(opening.page)
      const omitsHistory = first !== undefined && this.firstCursor !== undefined
        && this.options.compare(this.options.first(first), this.firstCursor) > 0
      if (item.signal === this.compactReconnectSignal && (this.reconnectRequest === undefined || omitsHistory)) {
        // The normal budget gets the first chance to cover the published history.
        this.reconnectRequest = undefined
        this.stream.restart()
        return
      }
      if (!omitsHistory) {
        this.replaceFromOpening(opening, entries, hasMore)
        return
      }
      item = await this.restoreOpeningHistory(opening, entries, this.options.first(first), hasMore, iterator)
    }
  }

  private async restoreOpeningHistory(
    opening: JournalOpening<Page, Cursor>,
    tail: readonly Entry[],
    before: Cursor,
    hasMore: boolean,
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
  ): Promise<JournalStreamItem<Page, Entry, Cursor, Notification> | undefined> {
    const deadline = elapsedClock() + this.stallTiming.readDeadlineMs
    const pages: (readonly Entry[])[] = []
    const queued: JournalStreamItem<Page, Entry, Cursor, Notification>[] = []
    while (this.firstCursor !== undefined && this.options.compare(before, this.firstCursor) > 0) {
      const retainFrom = this.firstCursor
      const read = await this.readBoundedPage(
        signal => this.readReconnectPage(this.initialRequest, before, retainFrom, signal),
        deadline, opening.generation, opening.signal, iterator, MAX_PENDING_TAIL - queued.length,
        item => { queued.push(item) },
      )
      if (read === undefined) break
      if (read.type === 'superseded') return read.item
      if (opening.signal.aborted) return
      if (read.type !== 'page') {
        this.retryReconnectPage(read.error)
        return
      }
      const page = read.page
      const entries = this.options.entries(page)
      this.assertPage(entries)
      const first = entries[0]
      const last = entries.at(-1)
      if (first === undefined || last === undefined || !this.options.follows(this.options.last(last), before)) {
        throw protocolViolation(`${this.options.name} reconnect history page is discontinuous`)
      }
      pages.push(entries)
      before = this.options.first(first)
      hasMore = this.options.hasMore(page)
    }
    // A foreground prepend may have widened the target during the read, and a
    // background release may have moved it forward. Trim only whole ranges.
    const first = this.firstCursor
    const prefix = pages.reverse().flat().filter(entry => {
      if (first !== undefined && this.options.compare(this.options.last(entry), first) >= 0) return true
      hasMore = true
      return false
    })
    // Commit against the same window we just checked, before another prepend can
    // move its start. A timed-out or superseded read never publishes its result.
    if (opening.signal.aborted) return
    this.replay = queued.reverse()
    this.replaceFromOpening(opening, [...prefix, ...tail], hasMore)
  }

  /** Give a failed unary read a fresh opening before failing the published journal. */
  private retryReconnectPage(error: unknown): void {
    if (this.retryingReconnectPage || this.retryingGap !== undefined) throw error
    this.retryingReconnectPage = true
    this.stream.restart()
  }

  private opening(
    item: RemoteStreamItem<RemoteJournalFrame<Entry, Cursor, Page, Notification>>,
    resumed: boolean,
  ): JournalOpening<Page, Cursor> {
    if (item.value.type !== 'opened') {
      throw protocolViolation(`${resumed ? 'resumed ' : ''}${this.options.name} emitted an entry before its opening cursor`)
    }
    const cursor = item.value.cursor
    if (resumed && this.lastCursor !== undefined
      && this.options.compare(cursor, this.lastCursor) < 0) {
      throw protocolViolation(
        `${this.options.name} resumed at a cursor behind the last applied entry`,
      )
    }
    this.generation = item.generation
    item.accept()
    return { cursor, page: item.value.page, signal: item.signal, generation: item.generation }
  }

  private openingEntries(page: Page, cursor: Cursor): readonly Entry[] {
    this.assertPageThrough(page, cursor)
    const entries = [...this.options.entries(page)]
    this.assertPage(entries)
    return entries
  }

  /** Publish the opening metadata with the fully reconciled contiguous window. */
  private replaceFromOpening(
    { page, cursor, signal }: JournalOpening<Page, Cursor>, entries: readonly Entry[], hasMore: boolean,
  ): void {
    this.firstRequest = undefined
    this.retryingReconnectPage = false
    const first = entries[0]
    this.firstCursor = first === undefined ? undefined : this.options.first(first)
    this.lastCursor = cursor
    this.appliedSignal = signal
    this.setResumeCursor(cursor)
    this.windowRevision++
    this.publish({
      type: 'replace',
      page,
      entries,
      hasMore,
    })
    if (this.opened) this.startStallWatchdog()
  }

  private async acceptEntry(
    entry: Entry,
    item: JournalStreamItem<Page, Entry, Cursor, Notification>,
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
  ): Promise<void> {
    const { first, last: cursor } = this.entryRange(entry)
    const last = this.lastCursor as Cursor
    if (this.options.compare(cursor, last) <= 0) return
    if (this.options.compare(first, last) <= 0) {
      throw protocolViolation(`${this.options.name} emitted a partially overlapping entry`)
    }
    if (!this.options.follows(last, first)) {
      // An in-flight gap read already checks Host progress. A second passive
      // probe could cancel a legitimate slow reply before its own deadline.
      this.reconnectRequest = undefined
      this.repairingGap = true
      this.stopStallWatchdog()
      try {
        const next = await this.replaceThrough(entry, cursor, item, iterator)
        if (next !== undefined) await this.resumeGeneration(next, iterator)
      } finally {
        this.repairingGap = false
        this.startStallWatchdog()
      }
      return
    }
    if (this.firstCursor === undefined) this.firstCursor = first
    this.lastCursor = cursor
    this.setResumeCursor(cursor)
    this.publish({ type: 'append', entry })
  }

  private async replaceThrough(
    entry: Entry,
    through: Cursor,
    item: JournalStreamItem<Page, Entry, Cursor, Notification>,
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
  ): Promise<JournalStreamItem<Page, Entry, Cursor, Notification> | undefined> {
    const deadline = elapsedClock() + this.stallTiming.readDeadlineMs
    const queued = [entry]
    const notifications: Notification[] = []
    for (let attempt = 0; attempt < 2; attempt++) {
      const request = this.repairRequest(this.initialRequest)
      const read = await this.readBoundedPage(
        signal => this.readPage(request, through, signal),
        deadline, item.generation, item.signal, iterator, MAX_PENDING_TAIL - queued.length - notifications.length,
        ({ value }) => {
          if (value.type === 'notification') notifications.push(value.notification)
          else if (value.type === 'entry') queued.push(value.entry)
        },
      )
      if (read === undefined) throw protocolViolation(`${this.options.name} missing gap read`)
      if (read.type === 'superseded') return read.item
      if (item.signal.aborted) return
      if (read.type !== 'page') {
        if (read.type === 'page-error' && remoteErrorOf(read.error)?.cause !== SESSION_EVENTS_RESPONSE_LOST) throw read.error
        // One fresh opening per unresolved gap. An opening at the old cursor
        // must not replenish the retry and loop on the same missing sequence.
        if (this.retryingGap !== undefined) throw read.error
        this.retryingGap = { through }
        this.stream.restart()
        return
      }
      const page = read.page
      this.assertPageThrough(page, through)
      const entries = this.mergeReplacement(page, queued)
      through = this.maxCursor(through, queued)
      if (entries === undefined || this.options.compare(this.tailCursor(entries), through) < 0) continue
      const first = entries[0]
      this.firstCursor = first === undefined ? undefined : this.options.first(first)
      this.lastCursor = this.tailCursor(entries)
      this.setResumeCursor(this.lastCursor)
      this.windowRevision++
      this.publish({ type: 'replace', page, entries, hasMore: this.options.hasMore(page) })
      // A publication callback can synchronously move to another generation.
      for (const notification of notifications) {
        if (item.signal.aborted) break
        this.publishNotification(notification)
      }
      return
    }
    throw protocolViolation(`${this.options.name} page did not reach its opening cursor`)
  }

  /** Race only the page, never the shared iterator. A hung page cannot hold
   * the journal or its timer past a deadline, overflow, disposal or restart. */
  private async readBoundedPage(
    read: (signal: AbortSignal) => Promise<Page> | undefined,
    deadline: number,
    generation: number,
    signal: AbortSignal,
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
    capacity: number,
    onTail: (item: JournalStreamItem<Page, Entry, Cursor, Notification>) => void,
  ): Promise<JournalRead<Page, JournalStreamItem<Page, Entry, Cursor, Notification>> | undefined> {
    const remaining = deadline - elapsedClock()
    const timeout = () => protocolViolation(`${this.options.name} history read exceeded ${String(this.stallTiming.readDeadlineMs)}ms`)
    if (remaining <= 0) return { type: 'read-limit', error: timeout() }
    const readAbort = new AbortController()
    const readSignal = AbortSignal.any([signal, readAbort.signal])
    const reading = read(readSignal)
    if (reading === undefined) return
    const aborted = Promise.withResolvers<never>()
    const onAbort = (): void => { aborted.reject(readSignal.reason) }
    readSignal.addEventListener('abort', onAbort, { once: true })
    if (readSignal.aborted) onAbort()
    let expired = false
    const bounded = withDeadline(Promise.race([reading, aborted.promise]), {
      ms: remaining,
      scheduler: UNREF_SCHEDULER,
      onExpire: () => { expired = true; throw timeout() },
    }).then(result => result.value as Page)
    try {
      const result = await this.readWhileFollowing(bounded, generation, signal, iterator, capacity, onTail)
      if (result.type === 'page-error' && expired) return { type: 'read-limit', error: result.error }
      return result
    } finally {
      // A stubborn read might ignore the abort, including after a tail overflow.
      readAbort.abort()
      readSignal.removeEventListener('abort', onAbort)
    }
  }

  private async readWhileFollowing(
    reading: Promise<Page>,
    generation: number,
    signal: AbortSignal,
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
    capacity: number,
    onTail: (item: JournalStreamItem<Page, Entry, Cursor, Notification>) => void,
  ): Promise<JournalRead<Page, JournalStreamItem<Page, Entry, Cursor, Notification>>> {
    const page = reading.then(
      value => ({ type: 'page' as const, value }),
      (error: unknown) => ({ type: 'page-error' as const, error }),
    )
    while (true) {
      const pending = this.nextResult(iterator)
      const next = pending.then(
        value => ({ type: 'next' as const, value }),
        (error: unknown) => ({ type: 'next-error' as const, error }),
      )
      const result = await Promise.race([page, next])
      if (result.type === 'page' || result.type === 'page-error') {
        this.stream.signal.throwIfAborted()
        if (signal.aborted) return this.awaitReplacementGeneration(generation, iterator, pending)
        return result.type === 'page' ? { type: 'page', page: result.value } : result
      }
      this.releaseNext()
      if (result.type === 'next-error') throw result.error
      if (result.value.done) {
        signal.throwIfAborted()
        throw protocolViolation(`${this.options.name} ended while reading its replacement page`)
      }
      const item = result.value.value
      if (item.generation !== generation) return { type: 'superseded', item }
      if (item.value.type === 'opened') {
        throw protocolViolation(`${this.options.name} emitted more than one opening cursor`)
      }
      if (capacity-- <= 0) {
        return { type: 'read-limit', error: protocolViolation(`${this.options.name} pending history tail exceeded ${String(MAX_PENDING_TAIL)} frames`) }
      }
      onTail(item)
    }
  }

  private async awaitReplacementGeneration(
    generation: number,
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
    initial: Promise<IteratorResult<JournalStreamItem<Page, Entry, Cursor, Notification>>>,
  ): Promise<{ readonly type: 'superseded'; readonly item: JournalStreamItem<Page, Entry, Cursor, Notification> }> {
    let pending = initial
    while (true) {
      let next: IteratorResult<JournalStreamItem<Page, Entry, Cursor, Notification>>
      try {
        next = await pending
      } finally {
        this.releaseNext()
      }
      if (next.done) {
        this.stream.signal.throwIfAborted()
        throw protocolViolation(`${this.options.name} ended while replacing an aborted page generation`)
      }
      const item = next.value
      if (item.generation !== generation) return { type: 'superseded', item }
      if (item.value.type === 'opened') {
        throw protocolViolation(`${this.options.name} emitted more than one opening cursor`)
      }
      pending = this.nextResult(iterator)
    }
  }

  private mergeReplacement(page: Page, queued: readonly Entry[]): Entry[] | undefined {
    const entries = [...this.options.entries(page)]
    this.assertPage(entries)
    for (const entry of queued) this.entryRange(entry)
    const sorted = [...queued].sort((left, right) => (
      this.options.compare(this.options.first(left), this.options.first(right))
    ))
    let tail = this.tailCursor(entries)
    for (const entry of sorted) {
      const first = this.options.first(entry)
      const last = this.options.last(entry)
      if (this.options.compare(last, tail) <= 0) continue
      if (this.options.compare(first, tail) <= 0) {
        throw protocolViolation(`${this.options.name} replacement contains a partially overlapping entry`)
      }
      if (!this.options.follows(tail, first)) return undefined
      entries.push(entry)
      tail = last
    }
    return entries
  }

  private maxCursor(cursor: Cursor, entries: readonly Entry[]): Cursor {
    let result = cursor
    for (const entry of entries) {
      const candidate = this.options.last(entry)
      if (this.options.compare(candidate, result) > 0) result = candidate
    }
    return result
  }

  private nextResult(
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
  ): Promise<IteratorResult<JournalStreamItem<Page, Entry, Cursor, Notification>>> {
    const replayed = this.replay.at(-1)
    if (replayed !== undefined) return Promise.resolve({ done: false, value: replayed })
    this.pendingNext ??= iterator.next()
    return this.pendingNext
  }

  private async takeNext(
    iterator: AsyncIterator<JournalStreamItem<Page, Entry, Cursor, Notification>>,
  ): Promise<IteratorResult<JournalStreamItem<Page, Entry, Cursor, Notification>>> {
    const pending = this.nextResult(iterator)
    try {
      return await pending
    } finally {
      this.releaseNext()
    }
  }

  private releaseNext(): void {
    if (this.replay.pop() !== undefined) return
    this.pendingNext = undefined
  }

  private publishNotification(notification: Notification): void {
    this.publish({
      type: 'notification',
      notification,
    } as RemoteJournalChange<Page, Entry, Notification>)
  }

  private setResumeCursor(cursor: Cursor): void {
    if (this.retryingGap !== undefined && this.options.compare(cursor, this.retryingGap.through) >= 0) this.retryingGap = undefined
    this.resumeCursor = cursor
    this.hasResumeCursor = true
  }

  private currentCursor(): Cursor {
    return this.resumeCursor as Cursor
  }

  private tailCursor(entries: readonly Entry[]): Cursor {
    const tail = entries.at(-1)
    return tail === undefined ? this.options.emptyCursor : this.options.last(tail)
  }

  private assertPage(entries: readonly Entry[]): void {
    const iterator = entries[Symbol.iterator]()
    const first = iterator.next()
    if (first.done) return
    let previousRange = this.entryRange(first.value)
    for (const entry of iterator) {
      const range = this.entryRange(entry)
      if (!this.options.follows(previousRange.last, range.first)) {
        throw protocolViolation(`${this.options.name} page contains discontinuous entries`)
      }
      previousRange = range
    }
  }

  private entryRange(entry: Entry): { readonly first: Cursor; readonly last: Cursor } {
    const first = this.options.first(entry)
    const last = this.options.last(entry)
    if (this.options.compare(first, last) > 0) {
      throw protocolViolation(`${this.options.name} entry has an inverted cursor range`)
    }
    return { first, last }
  }

  private assertPageThrough(page: Page, through: Cursor): void {
    const tail = this.tailCursor(this.options.entries(page))
    if (this.options.compare(tail, through) !== 0) {
      throw protocolViolation(`${this.options.name} page did not end at its requested cursor`)
    }
  }
}
