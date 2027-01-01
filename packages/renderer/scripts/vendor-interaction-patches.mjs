/* Exact pinned edits for session opening, scrolling and transcript publication.
 * The owning registry retains the admission reasons for edit groups in existing files.
 *
 * The staged-window replace bodies are NOT authored here: they live as regions in
 * patches/assembly-staged.inject.txt and are assembled by patches/assembly-staged.generator.mjs
 * (the previous ~250-line hand-written expect/replace table was deleted).
 */
import { COMPOSER_PATCHES, MODEL_FEEDBACK_EDITS, NEXT_DRAFT_EDITS } from './vendor-composer-patches.mjs'
export { STAGED_HISTORY_EDITS } from './patches/assembly-staged.generator.mjs'
import { ASSEMBLER_PREFIX_EDIT, CHAT_VIEW_WINDOW_EDITS, TRANSCRIPT_PATCHES } from './vendor-transcript-patches.mjs'

export const COMPOSER_OPENING_EDITS = Object.freeze([
  Object.freeze({
    // a4 absorbed the per-measurement value-change guards upstream; the chamber
    // edit keeps only the single-layout read (all three boxes before any write).
    expect: `    let width: number | undefined
    // Each measurement is written only when its own value changes: the observer
    // reports both boxes whenever either moves, and repeating a value would
    // restyle every inheritor of it for nothing.
    let seatHeight: number | undefined
    let viewportHeight: number | undefined
    seatObserver.current = new ResizeObserver(() => {
      if (seat.offsetHeight !== seatHeight) {
        seatHeight = seat.offsetHeight
        scroller.style.setProperty('--dsh-composer-height', \`\${seatHeight}px\`)
      }
      if (scroller.clientHeight !== viewportHeight) {
        viewportHeight = scroller.clientHeight
        scroller.style.setProperty('--dsh-conversation-viewport-height', \`\${viewportHeight}px\`)
      }
      // The body is an ancestor of the whole transcript: write its property only when the width changes,
      // not on every report of the composer's height.
      if (scroller.clientWidth === width) return
      width = scroller.clientWidth
      content.style.setProperty('--dsh-conversation-viewport-width', \`\${width}px\`)
    })`,
    replace: `    let composerHeight: number | undefined
    let viewportHeight: number | undefined
    let viewportWidth: number | undefined
    seatObserver.current = new ResizeObserver(() => {
      // chamber patch: read one layout before updating any of the inherited properties
      // (the per-measurement change guards are upstream a4's own; only the read order is ours).
      const nextComposerHeight = seat.offsetHeight
      const nextHeight = scroller.clientHeight
      const nextWidth = scroller.clientWidth
      if (composerHeight !== nextComposerHeight) {
        composerHeight = nextComposerHeight
        scroller.style.setProperty('--dsh-composer-height', \`\${composerHeight}px\`)
      }
      if (viewportHeight !== nextHeight) {
        viewportHeight = nextHeight
        scroller.style.setProperty('--dsh-conversation-viewport-height', \`\${viewportHeight}px\`)
      }
      if (viewportWidth !== nextWidth) {
        viewportWidth = nextWidth
        content.style.setProperty('--dsh-conversation-viewport-width', \`\${viewportWidth}px\`)
      }
    })`,
  }),
  Object.freeze({
    expect: `function NoConversationWidthControls() {`,
    replace: `const warmHistoryReadyByDefault = (): boolean => true
const subscribeToNoWarmHistory = (): (() => void) => () => {}

function NoConversationWidthControls() {`,
  }),
  Object.freeze({
    expect: `  const [body, setBody] = useState<HTMLDivElement | null>(null)`,
    replace: `  // Capture only the initial state of this occurrence. A cold session that
  // finishes loading in place keeps its normal history publication path.
  const warmHistory = useMemo(() =>
    props.variant === 'main' && phase === 'active' && sessionId !== undefined
      && session?.openState === 'open' && session.blank === false
      ? props.chamberStageWarmHistory?.(sessionId)
      : undefined, [sessionId, Views])
  const warmHistoryReady = useSyncExternalStore(
    warmHistory?.subscribe ?? subscribeToNoWarmHistory,
    warmHistory?.getSnapshot ?? warmHistoryReadyByDefault,
    warmHistoryReadyByDefault,
  )
  useLayoutEffect(() => warmHistory?.start(), [warmHistory])
  const [body, setBody] = useState<HTMLDivElement | null>(null)`,
  }),
])

export const TRAJECTORY_LIFETIME_EDITS = Object.freeze([
  Object.freeze({
    expect: '  private readonly targetSources = new Map<string, ObservableSnapshot<unknown>>()',
    replace:
      '  private readonly targetSources = new Map<string, ObservableSnapshot<unknown>>()\n  private trajectorySubscribers = 0',
  }),
  Object.freeze({
    expect:
      '          const unsubscribe = this.snapshot.subscribe(listener)\n          this.activate(target)\n          return unsubscribe',
    replace:
      "          const unsubscribe = this.snapshot.subscribe(listener)\n          try {\n            this.activate(target)\n          } catch (error) {\n            unsubscribe()\n            throw error\n          }\n          if (target !== 'trajectory') return unsubscribe\n          this.trajectorySubscribers += 1\n          let released = false\n          return () => {\n            if (released) return\n            released = true\n            unsubscribe()\n            this.trajectorySubscribers -= 1\n            // chamber patch: a closed trajectory seat no longer builds full history on each flush.\n            if (this.trajectorySubscribers === 0) this.assembler.releaseTrajectoryView()\n          }",
  }),
])

export const STREAM_PUBLICATION_EDITS = Object.freeze([
  Object.freeze({
    expect: '  private frame: number | undefined',
    replace: `  private frame: number | undefined
  private lastFlushAt: number | undefined
  private lastArrivalAt: number | undefined
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private flushDueAt = 0
  private liveAttempt: string | undefined
  private rapidArrivals = 0`,
  }),
  Object.freeze({
    expect: `        let publication: ConversationPublication = 'none'
        for (const event of window.change.entries) {
          const next = this.assembler.append(event)
          if (next === 'immediate' || publication === 'none') publication = next
        }
        this.publish(publication)`,
    replace: `        let publication: ConversationPublication = 'none'
        let liveAttempt: string | undefined
        for (const event of window.change.entries) {
          const next = this.assembler.append(event)
          if (next === 'animation-frame' && event.type === 'transient') liveAttempt = event.event.data.attemptId
          if (next === 'immediate' || publication === 'none') publication = next
        }
        this.publish(publication, liveAttempt)`,
  }),
  Object.freeze({
    expect: `  private publish(publication: ConversationPublication): void {
    if (publication === 'none') return
    if (publication === 'animation-frame' && typeof requestAnimationFrame === 'function') {
      if (this.frame !== undefined) return
      // Cross three paint opportunities before publishing high-frequency stream updates.
      this.frame = requestAnimationFrame(() => {
        this.frame = requestAnimationFrame(() => {
          this.frame = requestAnimationFrame(() => {
            this.frame = undefined
            this.flush()
          })
        })
      })
      return`,
    replace: `  private publish(publication: ConversationPublication, liveAttempt?: string): void {
    if (publication === 'none') return
    if (publication === 'animation-frame' && typeof requestAnimationFrame === 'function') {
      this.scheduleLivePublication(liveAttempt)
      return`,
  }),
  Object.freeze({
    expect:
      '  /** Publish an assembler result, including a complete rebuild that the assembler finished before it reported a failure. */',
    replace: `  private scheduleLivePublication(liveAttempt: string | undefined): void {
    // Only actual live deltas teach the scheduler their arrival cadence.
    if (liveAttempt === undefined) {
      if (this.frame === undefined) {
        this.clearPublicationTimer()
        this.schedulePublicationFrame(3)
      }
      return
    }
    if (this.liveAttempt !== undefined && this.liveAttempt !== liveAttempt) this.cancelFrame()
    this.liveAttempt = liveAttempt
    const now = performance.now()
    this.rapidArrivals = this.lastArrivalAt !== undefined && now - this.lastArrivalAt <= 44
      ? Math.min(this.rapidArrivals + 1, 2)
      : 0
    this.lastArrivalAt = now
    if (this.frame !== undefined) return
    if (this.flushTimer !== undefined) {
      if (now < this.flushDueAt) return
      this.clearPublicationTimer()
      this.schedulePublicationFrame(1)
      return
    }
    if (this.rapidArrivals < 2 || this.lastFlushAt === undefined) {
      // Keep the upstream paint cadence for the first fragment and sparse streams.
      this.schedulePublicationFrame(3)
      return
    }

    this.flushDueAt = this.lastFlushAt + 80
    if (now >= this.flushDueAt) {
      this.schedulePublicationFrame(1)
      return
    }
    // Let an arrival at the boundary advance the batch. The fallback also
    // publishes the final fragment when the stream pauses without settling.
    const timer = setTimeout(() => {
      if (this.flushTimer !== timer) return
      this.flushTimer = undefined
      this.schedulePublicationFrame(1)
    }, Math.ceil(this.flushDueAt + 12 - now))
    this.flushTimer = timer
  }

  private schedulePublicationFrame(remaining: number): void {
    const frame = requestAnimationFrame(() => {
      if (this.frame !== frame) return
      this.frame = undefined
      if (remaining > 1) this.schedulePublicationFrame(remaining - 1)
      else this.flush()
    })
    this.frame = frame
  }

  private clearPublicationTimer(): void {
    if (this.flushTimer !== undefined) clearTimeout(this.flushTimer)
    this.flushTimer = undefined
  }

  /** Publish an assembler result, including a complete rebuild that the assembler finished before it reported a failure. */`,
  }),
  Object.freeze({
    expect: `  private cancelFrame(): void {
    if (this.frame !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.frame)
    }
    this.frame = undefined
  }`,
    replace: `  private cancelFrame(): void {
    if (this.frame !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.frame)
    }
    this.clearPublicationTimer()
    this.frame = undefined
    this.lastFlushAt = undefined
    this.lastArrivalAt = undefined
    this.liveAttempt = undefined
    this.rapidArrivals = 0
  }`,
  }),
  Object.freeze({
    expect: `  private flush(): void {
    this.publishing(() => this.assembler.flush())
  }`,
    replace: `  private flush(): void {
    this.lastFlushAt = performance.now()
    this.publishing(() => this.assembler.flush())
  }`,
  }),
])

export const BOTTOM_LANDING_EDITS = Object.freeze([
  Object.freeze({
    expect: `  scrollToBottom(follow: ScrollFollow, behavior: 'instant' | 'smooth' = 'instant'): ViewportLanding | null {
    const metrics = this.metrics()`,
    replace: `  scrollToBottom(follow: ScrollFollow, behavior: 'instant' | 'smooth' = 'instant', measured?: ViewportMetrics): ViewportLanding | null {
    const metrics = measured ?? this.metrics()`,
  }),
  Object.freeze({
    expect:
      "  reclaimBelow(): void {\n    const elements = this.elements\n    if (elements === null || elements.spacer === null) return\n    const current = this.spacerHeight()\n    if (current === 0 || this.motion.foldActive()) return\n    const scroll = this.readScroll()\n    // Trimming the range before sampling could misclassify a reader's move as a layout clamp.\n    if (scroll === null || scroll.movedByReader) return\n    const floorWithoutSpacer = scroll.metrics.floor - current\n    this.setSpacer(Math.min(current, Math.max(0, scroll.metrics.top - floorWithoutSpacer)))\n  }",
    replace:
      "  reclaimBelow(measured?: ViewportMetrics): boolean {\n    const elements = this.elements\n    if (elements === null || elements.spacer === null) return false\n    const current = this.spacerHeight()\n    if (current === 0 || this.motion.foldActive()) return false\n    const scroll = measured === undefined ? this.readScroll() : {\n      metrics: measured,\n      movedByReader: Math.abs(measured.top - Math.min(this.observation.top, measured.floor)) > 0.5,\n    }\n    // Trimming the range before sampling could misclassify a reader's move as a layout clamp.\n    if (scroll === null || scroll.movedByReader) return false\n    const floorWithoutSpacer = scroll.metrics.floor - current\n    const next = Math.min(current, Math.max(0, scroll.metrics.top - floorWithoutSpacer))\n    if (Math.ceil(next) === current) return false\n    this.setSpacer(next)\n    return true\n  }",
  }),
  Object.freeze({
    expect:
      '    this.observation = { top: metrics.top, landing: null }\n    this.reclaimBelow()\n    const landing: ViewportLanding = {\n      metrics: follow.toBottom(this.elements.scroller, scrollMetrics(this.elements.scroller), behavior),',
    replace:
      '    this.observation = { top: metrics.top, landing: null }\n    // chamber patch: only a spacer write invalidates the just-read scroll metrics.\n    const landingMetrics = this.reclaimBelow(metrics) ? scrollMetrics(this.elements.scroller) : metrics\n    const landing: ViewportLanding = {\n      metrics: follow.toBottom(this.elements.scroller, landingMetrics, behavior),',
  }),
])

export const READER_SCROLL_EDITS = Object.freeze([
  Object.freeze({
    expect: "import type { ChatViewport, ViewportLanding, ViewportScroll } from './use-chat-viewport.ts'",
    replace:
      "import type { ChatViewport, ViewportLanding, ViewportReaderIntent, ViewportScroll } from './use-chat-viewport.ts'",
  }),
  Object.freeze({
    expect: 'const SCROLL_SAMPLE_INTERVAL_MS = 500',
    replace: 'const SCROLL_SAMPLE_INTERVAL_MS = 500\nconst READER_INTENT_MS = 50',
  }),
  Object.freeze({
    expect: `  restore(): void {
    const saved = this.store.read()
    if (saved === null) { this.followTail(); return }
    const landing = this.viewport.restore(saved)
    if (landing === null) return
    this.cancelPending()
    const following = this.follow.nearBottom(landing.metrics)
    this.commit(landing, following, following ? this.viewport.latestTurn : this.state.activeTurn, following)
    if (!this.state.followingTail && landing.position === null) {
      const position = this.viewport.capturePosition()
      if (position !== null) this.store.save(position)
    }
    this.refreshActiveTurn()`,
    replace: `  /** Read the opening intent once, before any placeholder or partial window can change it. */
  beginOpeningRestore(): void {
    if (this.openingPosition !== undefined) return
    this.openingPosition = this.store.read()
    this.viewport.setOpeningMarkdown(this.openingPosition === null ? { direction: 'tail' }
      : { anchorKey: this.openingPosition.anchorKey, direction: 'row' })
  }

  cancelOpeningRestore(): void {
    if (this.openingPosition === undefined) return
    this.openingPosition = undefined
    this.viewport.setOpeningMarkdown(null)
  }

  resetForSession(): void {
    this.cancelOpeningRestore()
    this.cancelPending()
    this.interruptFollow()
  }

  /** Called from a size delivery or a paint task, with the current scroll range. */
  restore(historyStaged: boolean): boolean {
    const saved = this.openingPosition
    if (saved === undefined) return false
    const metrics = this.viewport.readScroll()?.metrics
    if (metrics === undefined || metrics.height === 0) return false
    if (saved === null) {
      this.cancelOpeningRestore()
      this.followTail('instant', metrics)
      return true
    }
    const landing = this.viewport.restore(saved, historyStaged, metrics)
    if (landing === null) return false
    this.cancelOpeningRestore()
    this.cancelPending()
    // An explicit saved reading position owns the view even at the current floor.
    this.commit(landing, false, this.state.activeTurn)
    this.refreshActiveTurn()
    return true`,
  }),
  Object.freeze({
    expect: 'export class ChatReading {\n  private sampleTimer: number | null = null',
    replace: `type SettleReaderIntent = (moved: boolean, direction?: -1 | 1) => void

export class ChatReading {
  private readerIntent: {
    top: number
    direction: ViewportReaderIntent['direction']
    confirmed: boolean
    settle: SettleReaderIntent
  } | null = null
  private tailFollow: { mayClamp: boolean; cancel: () => void } | undefined
  private openingPosition: ChatScrollPosition | null | undefined
  private sampleTimer: number | null = null`,
  }),
  Object.freeze({
    expect: '  dispose(): void {\n    this.cancelPending()',
    replace: '  dispose(): void {\n    this.cancelOpeningRestore()\n    this.cancelPending()',
  }),
  Object.freeze({
    expect: `  followTail(behavior: 'instant' | 'smooth' = 'instant'): void {
    const landing = this.viewport.scrollToBottom(this.follow, behavior)`,
    replace: `  followTail(behavior: 'instant' | 'smooth' = 'instant', measured?: ViewportScroll['metrics']): void {
    this.tailFollow?.cancel()
    const landing = this.viewport.scrollToBottom(this.follow, behavior, measured)`,
  }),
  Object.freeze({
    expect: "  /**\n   * Follow the tail on the active fold's animation clock.",
    replace: `  /** Land after layout. Commits removing tail content can temporarily clamp the offset. */
  scheduleTailFollow(mayClamp = false): void {
    // Ordinary growth already lands in the viewport's size delivery. Only a
    // clamp or a new turn can need a landing when the final height is unchanged.
    if (!mayClamp && this.viewport.hasSizeObserver && this.state.activeTurn === this.viewport.latestTurn) return
    if (this.tailFollow !== undefined) {
      this.tailFollow.mayClamp ||= mayClamp
      return
    }
    if (typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function') {
      this.followTail()
      return
    }
    let task: number | undefined
    const frame = requestAnimationFrame(() => {
      task = window.setTimeout(() => {
        if (this.tailFollow !== pending || this.readerIntent !== null) return
        this.tailFollow = undefined
        if (!this.pending && this.followingTail && !this.viewport.motion.foldActive()) this.followTail()
      }, 0)
    })
    const pending = {
      mayClamp,
      cancel: () => {
        cancelAnimationFrame(frame)
        if (task !== undefined) window.clearTimeout(task)
        if (this.tailFollow === pending) this.tailFollow = undefined
      },
    }
    this.tailFollow = pending
  }

  /**
   * Follow the tail on the active fold's animation clock.`,
  }),
  Object.freeze({
    expect: '  private cancelPending(): void {',
    replace: '  private cancelPending(): void {\n    this.tailFollow?.cancel()',
  }),
  Object.freeze({
    expect: `      this.followTail()
      this.sampled?.({ position: null, movedByReader: scroll.movedByReader, followingTail: true })`,
    replace: `      this.followTail('instant', scroll.metrics)
      this.sampled?.({ position: null, movedByReader: scroll.movedByReader, followingTail: true })`,
  }),
  Object.freeze({
    expect: `      if (this.follow.settle(scroll.metrics)) {
        this.followTail()`,
    replace: `      if (this.follow.settle(scroll.metrics) || this.tailFollow?.mayClamp === true) {
        this.followTail('instant', scroll.metrics)`,
  }),
  Object.freeze({
    expect: `  onResize(): void {
    if (this.pending) return
    if (this.state.followingTail) this.followTail()`,
    replace: `  onResize(measured?: ViewportScroll['metrics']): void {
    if (this.pending) return
    if (this.state.followingTail) this.followTail('instant', measured)`,
  }),
  Object.freeze({
    expect: "    this.viewport.interruptFollow(this.follow)\n  }\n\n  /** Restore the Session's semantic position",
    replace: `    this.viewport.interruptFollow(this.follow)
  }

  get readerIntentPending(): boolean { return this.readerIntent !== null }

  /** Reserve the outer viewport briefly while native input can still move it. */
  beginReaderScroll(intent: ViewportReaderIntent, settle: SettleReaderIntent): void {
    if (this.readerIntent !== null) return
    this.interruptFollow()
    const scroll = this.viewport.readScroll()
    if (scroll === null) return
    const current = scroll.metrics.top
    const previous = intent.previousTop ?? current
    const top = intent.direction < 0 ? Math.max(previous, current)
      : intent.direction > 0 ? Math.min(previous, current) : previous
    const pending = { top, direction: intent.direction, confirmed: false, settle }
    this.readerIntent = pending
    if (this.sampleTimer !== null) window.clearTimeout(this.sampleTimer)
    this.sampleTimer = window.setTimeout(() => {
      if (this.readerIntent === pending) this.flushSample()
    }, READER_INTENT_MS)
    this.confirmReaderIntent(scroll)
  }

  private confirmReaderIntent(scroll: ViewportScroll): boolean {
    const intent = this.readerIntent
    if (intent === null) return false
    if (intent.confirmed) return true
    const { floor, top } = scroll.metrics
    const clamp = (value: number): number => Math.max(0, Math.min(floor, value))
    const delta = clamp(top) - clamp(intent.top)
    const moved = intent.direction === 0 ? Math.abs(delta) > 0.5 : delta * intent.direction > 0.5
    if (!moved) return false
    intent.confirmed = true
    this.tailFollow?.cancel()
    intent.settle(true, delta < 0 ? -1 : 1)
    return true
  }

  get readerPrependNeedsAnchor(): boolean {
    return this.readerIntent !== null || (this.openingPosition === undefined && this.state.initialized && !this.followingTail)
  }

  /** Shift the gesture origin by a history insertion before comparing actual reader movement. */
  acceptReaderPrepend(landing: ViewportLanding, previousTop: number): void {
    if (this.readerIntent !== null) this.readerIntent.top += landing.metrics.top - previousTop
    if (!this.followingTail && this.state.initialized && landing.position !== null) this.store.save(landing.position)
  }

  /** Restore the Session's semantic position`,
  }),
  Object.freeze({
    expect: '    if (this.follow.animating) return\n    if ((!scroll.movedByReader',
    replace: `    if (this.readerIntent !== null) {
      if (this.confirmReaderIntent(scroll) && Math.abs(scroll.metrics.top - scroll.metrics.floor) < 1) {
        this.flushSample(false, scroll)
      }
      return
    }
    if (this.follow.animating) return
    // A tail removal can clamp before it is measured. Confirmed input cancels that pending landing.
    if (this.followingTail && this.tailFollow?.mayClamp === true) return
    if ((!scroll.movedByReader`,
  }),
  Object.freeze({
    expect: '    this.flushSample()\n  }\n\n  /** Reconcile a layout change',
    replace:
      '    if (outer || this.readerIntent === null) this.flushSample(true)\n  }\n\n  /** Reconcile a layout change',
  }),
  Object.freeze({
    expect: '    this.sampleTimer = null\n    this.probeFrame = null',
    replace: '    this.sampleTimer = null\n    this.probeFrame = null\n    this.readerIntent = null',
  }),
  Object.freeze({
    expect:
      '  private readonly flushSample = (): void => {\n    if (!this.pending) return\n    this.cancelPending()\n    const scroll = this.viewport.readScroll()\n    if (scroll === null) return\n    const followingTail = this.follow.sample(scroll.metrics, scroll.movedByReader)',
    replace: `  private readonly flushSample = (fromScrollEnd = false, measured?: ViewportScroll): void => {
    if (!this.pending) return
    const scroll = measured ?? this.viewport.readScroll()
    if (scroll === null) { this.cancelPending(); return }
    const intent = this.readerIntent
    const confirmed = this.confirmReaderIntent(scroll)
    if (intent !== null && !confirmed) {
      // A previous landing can end before the current gesture actually moves.
      if (fromScrollEnd) return
      this.sampleTimer = null
      this.readerIntent = null
      const initialized = this.state.initialized
      intent.settle(false)
      if (initialized && !this.viewport.motion.foldActive()) this.onResize()
      return
    }
    this.cancelPending()
    const movedByReader = scroll.movedByReader || confirmed
    const sampledFollow = this.follow.sample(scroll.metrics, movedByReader)
    const followingTail = confirmed || (movedByReader && !this.followingTail)
      ? Math.abs(scroll.metrics.top - scroll.metrics.floor) < 1
      : sampledFollow`,
  }),
  Object.freeze({
    expect: '    this.sampled?.({ position, movedByReader: scroll.movedByReader, followingTail })',
    replace: '    this.sampled?.({ position, movedByReader, followingTail })',
  }),
])

export const SCROLL_DELIVERY_EDITS = Object.freeze([
  Object.freeze({
    expect: '  private elements: ViewportElements | null = null',
    replace: `  private elements: ViewportElements | null = null
  private transcriptMaterializer: ((key: string) => boolean) | undefined

  readonly bindTranscriptMaterializer = (materialize: (key: string) => boolean): (() => void) => {
    this.transcriptMaterializer = materialize
    return () => {
      if (this.transcriptMaterializer === materialize) this.transcriptMaterializer = undefined
    }
  }

  requestTranscriptAnchor(key: string): boolean {
    return this.transcriptMaterializer?.(key) === true
  }

  requestTranscriptTurn(turn: number): boolean {
    const item = this.turns.find(candidate => candidate.turn === turn)
    return item !== undefined && this.requestTranscriptAnchor(item.anchorKey)
  }

  scrollToTranscriptMatch(key: string, opening: WeakSet<Element>, afterPaint: boolean): ViewportLanding | null {
    const elements = this.elements
    if (elements === null || this.requestTranscriptAnchor(key)) return null
    const escaped = CSS.escape(key)
    const row = elements.list.querySelector<HTMLElement>('[data-chat-anchor-key="' + escaped
      + '"], [data-chat-node-key="' + escaped + '"]')
    if (row === null) return null
    const folds: Element[] = []
    for (let element: Element | null = row; element !== null && element !== elements.list; element = element.parentElement) {
      if (element.getAttribute('hidden') === 'until-found') folds.push(element)
    }
    if (folds.length > 0) {
      const header = folds.at(-1)?.parentElement?.closest<HTMLElement>('[data-chat-anchor-key]')
      if (!afterPaint && header != null) this.align(header, 62, null)
      if (afterPaint) {
        for (const fold of folds.reverse()) {
          if (opening.has(fold)) continue
          opening.add(fold)
          fold.dispatchEvent(new Event('beforematch'))
        }
      }
      return null
    }
    this.revealProcessMember(row, true)
    return this.align(row, 62, null)
  }

  private revealProcessMember(row: HTMLElement, alignStart = false): void {
    const body = row.closest<HTMLElement>('[data-step-process-body]')
    if (body === null || body.scrollHeight <= body.clientHeight) return
    const top = body.getBoundingClientRect().top
    const bounds = row.getBoundingClientRect()
    if (alignStart || bounds.bottom <= top || bounds.top >= top + body.clientHeight) {
      body.scrollTop += bounds.top - top
    }
  }`,
  }),
  Object.freeze({
    expect: '  resize: () => void',
    replace: '  resize: (measured?: ViewportMetrics) => void',
  }),
  Object.freeze({
    expect: `        if (entries.some(entry => entry.target === elements.scroller)) this.historyHeight = elements.scroller.clientHeight
        this.settledContent = elements.scroller.scrollHeight - this.spacerHeight()
        this.keepAboveClosing()
        this.reclaimBelow()
        this.invalidate()
        this.pruneHistoryScrolling()
        this.events?.resize()`,
    replace: `        const { scroller } = elements
        const spacer = this.spacerHeight()
        const scrollHeight = scroller.scrollHeight
        // A pending close or fold room can change geometry below. Only
        // pass the clean measurement through for ordinary tail growth.
        const following = this.closing === null && spacer === 0 && this.paging === null
          && this.reader?.follow.active === true && !this.reader.pending()
        const height = following || entries.some(entry => entry.target === scroller) ? scroller.clientHeight : undefined
        if (height !== undefined) this.historyHeight = height
        const measured = following && height !== undefined
          ? { top: scroller.scrollTop, height, floor: Math.max(0, scrollHeight - height) }
          : undefined
        this.settledContent = scrollHeight - spacer
        this.keepAboveClosing()
        this.reclaimBelow()
        this.invalidate()
        this.pruneHistoryScrolling()
        this.events?.resize(measured)`,
  }),
  Object.freeze({
    expect: '  /** Disconnect DOM resources and clear observations for the detached view. */',
    replace: `  get hasSizeObserver(): boolean { return this.observer !== null }

  /** Disconnect DOM resources and clear observations for the detached view. */`,
  }),
  Object.freeze({
    expect: "import { scrollMetrics, ScrollFollow, type ViewportMetrics } from './use-scroll-follow.ts'",
    replace:
      "import { scrollMetrics, ScrollFollow, type ViewportMetrics } from './use-scroll-follow.ts'\nimport { setMarkdownOpening, setMarkdownTurn, type MarkdownOpening } from '@dsh-chamber/renderer/settled-markdown'",
  }),
  Object.freeze({
    expect: '  /**\n   * Restore a semantic anchor with a raw-position fallback.',
    replace: `  setOpeningMarkdown(opening: MarkdownOpening | null): void {
    if (this.elements !== null) setMarkdownOpening(this.elements.column, opening)
  }

  setNavigationMarkdown(turn: number | null): void {
    if (this.elements !== null) setMarkdownTurn(this.elements.column, turn)
  }

  private markdownPending(row: HTMLElement): boolean {
    return row.querySelector('[data-chamber-markdown-preparing]:not([hidden]):not([hidden] *)') !== null
  }

  /**
   * Restore a semantic anchor with a raw-position fallback.`,
  }),
  Object.freeze({
    expect: `  restore(position: ChatScrollPosition): ViewportLanding | null {
    const row = this.anchor(position.anchorKey)
    if (row !== null) return this.align(row, position.anchorTop, null)
    const metrics = this.metrics()
    return metrics === null ? null : this.write(position.scrollTop, metrics, null)`,
    replace: `  restore(position: ChatScrollPosition, historyStaged: boolean, metrics: ViewportMetrics): ViewportLanding | null {
    const elements = this.elements
    if (elements === null) return null
    const row = this.anchor(position.anchorKey)
    if (row === null) {
      if (historyStaged || this.requestTranscriptAnchor(position.anchorKey)) return null
      const landing = this.write(position.scrollTop, metrics, null)
      if (landing === null) return null
      const actual = this.capturePosition()
      const placed = actual === null ? null : this.anchor(actual.anchorKey)
      return { ...landing, position: placed === null || this.markdownPending(placed) ? null : actual }
    }
    if (this.markdownPending(row)) {
      this.setOpeningMarkdown({ anchorKey: position.anchorKey, direction: 'row' })
      return null
    }
    this.revealProcessMember(row)
    const top = row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top
    const target = metrics.top + top - position.anchorTop
    const landing = this.write(target, metrics, null, { key: row.dataset.chatAnchorKey, top })
    if (landing === null || Math.abs(landing.metrics.top - target) <= 0.5) return landing
    // A temporary range can clamp an existing row. Only content on the constrained side can help.
    const after = target > landing.metrics.top
    const relation = after ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING
    const pending = elements.column.querySelectorAll('[data-chamber-markdown-preparing]:not([hidden]):not([hidden] *)')
    if (historyStaged || Array.from(pending).some(block => (row.compareDocumentPosition(block) & relation) !== 0)) {
      this.setOpeningMarkdown({ anchor: row, direction: after ? 'after' : 'before' })
      return null
    }
    return landing`,
  }),
  Object.freeze({
    expect: '  detach(): void {\n    this.historyPrepend = null',
    replace: '  detach(): void {\n    this.setOpeningMarkdown(null)\n    this.historyPrepend = null',
  }),
  Object.freeze({
    expect:
      '  /** Discards a closing measurement that no size observation consumed by the end of its frame. */\n' +
      '  private closingFrame: number | null = null',
    replace:
      '  /** Discards a closing measurement that no size observation consumed by the end of its frame. */\n' +
      '  private closingFrame: number | null = null\n' +
      '  /** Coalesced scroll delivery waiting for the next frame (chamber patch; see onScroll). */\n' +
      '  private scrollFrame: number | null = null',
  }),
  Object.freeze({
    expect: '    this.observer?.disconnect()\n' + '    this.observer = null\n' + '    this.elements = null',
    replace:
      '    this.observer?.disconnect()\n' +
      '    this.observer = null\n' +
      '    // chamber patch: a coalesced scroll delivery must not run after detach.\n' +
      "    if (this.scrollFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.scrollFrame)\n" +
      '    this.scrollFrame = null\n' +
      '    this.elements = null',
  }),
  Object.freeze({
    expect:
      '  private readonly onScroll = (event: Event): void => {\n' +
      '    if (this.elements === null || event.target !== this.elements.scroller) return\n' +
      '    if (this.observation.landing !== null && this.elements.scroller.scrollTop === this.observation.top) return\n' +
      '    this.invalidate()\n' +
      '    if (this.paging !== null) {\n' +
      '      this.events?.resize()\n' +
      '      return\n' +
      '    }\n' +
      '    const scroll = this.readScroll()\n' +
      '    if (scroll !== null) this.events?.scroll(scroll)\n' +
      '  }',
    replace:
      '  private readonly onScroll = (event: Event): void => {\n' +
      '    if (this.elements === null || event.target !== this.elements.scroller) return\n' +
      '    // chamber patch: a scroll event can arrive while the transcript layout is dirty\n' +
      '    // (streaming content mutated in the same frame), so the synchronous geometry read\n' +
      '    // below forces Document::updateLayout once PER EVENT. Coalesce delivery to one read\n' +
      '    // per frame; follow policy is unchanged because the read then happens on the frame\n' +
      '    // the paint already needs, and onScrollEnd flushes the pending delivery first.\n' +
      "    if (typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function') {\n" +
      '      this.flushScroll()\n' +
      '      return\n' +
      '    }\n' +
      '    if (this.scrollFrame === null) {\n' +
      '      this.scrollFrame = requestAnimationFrame(() => {\n' +
      '        this.scrollFrame = null\n' +
      '        this.flushScroll()\n' +
      '      })\n' +
      '    }\n' +
      '  }\n' +
      '\n' +
      "  /** Deliver the frame's coalesced scroll from one geometry read (chamber patch). */\n" +
      '  private flushScroll(): void {\n' +
      '    if (this.elements === null) return\n' +
      '    if (this.observation.landing !== null && this.elements.scroller.scrollTop === this.observation.top) return\n' +
      '    this.invalidate()\n' +
      '    if (this.paging !== null) {\n' +
      '      this.events?.resize()\n' +
      '      return\n' +
      '    }\n' +
      '    const scroll = this.readScroll()\n' +
      '    if (scroll !== null) this.events?.scroll(scroll)\n' +
      '  }',
  }),
  Object.freeze({
    expect: '    if (event.target === this.elements?.scroller) {\n' + '      this.events?.scrollEnd(true)',
    replace:
      '    if (event.target === this.elements?.scroller) {\n' +
      "      // chamber patch: deliver the frame's coalesced scroll before scrollend, so the\n" +
      '      // settle sees the scroll-then-scrollend order the unbatched handler had.\n' +
      '      if (this.scrollFrame !== null) {\n' +
      "        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.scrollFrame)\n" +
      '        this.scrollFrame = null\n' +
      '        this.flushScroll()\n' +
      '      }\n' +
      '      this.events?.scrollEnd(true)',
  }),
])

export const VIEWPORT_READING_EDITS = Object.freeze([
  Object.freeze({
    expect: "const READING_INTENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown', 'beforematch'] as const",
    replace:
      "const READING_INTENTS = ['wheel', 'touchstart', 'touchmove', 'pointerdown', 'keydown', 'focusin', 'beforematch'] as const",
  }),
  Object.freeze({
    expect: '  /** Discard geometry-dependent landing knowledge while retaining scroll attribution. */',
    replace: `  /** Refresh the pre-paint size delivery even when the viewport size did not change. */
  requestOpeningObservation(): boolean {
    const scroller = this.elements?.scroller
    const observer = this.observer
    if (scroller === undefined || observer === null || this.motion.foldActive()) return false
    observer.unobserve(scroller)
    observer.observe(scroller)
    return true
  }

  /** Discard geometry-dependent landing knowledge while retaining scroll attribution. */`,
  }),
  Object.freeze({
    expect: 'interface ViewportEvents {',
    replace: `export interface ViewportReaderIntent {
  readonly direction: -1 | 0 | 1
  readonly previousTop?: number
  readonly historyInput?: 'movement' | 'edge'
}

interface ViewportEvents {`,
  }),
  Object.freeze({
    expect: '  /** Any reading gesture, before paging ownership is consulted. */\n  intent?: () => void',
    replace:
      '  /** An input that can move the outer scrollport, subject to physical confirmation. */\n  intent?: (event: ViewportReaderIntent) => void',
  }),
  Object.freeze({
    expect: '  private readonly onHistoryTouch = (): void => {',
    replace: `  private readerTouchY: number | undefined
  private pointerFocusTarget: Element | null = null
  private readonly onHistoryTouch = (): void => {`,
  }),
  Object.freeze({
    expect: '    this.historyTouch = false\n',
    replace: '    this.historyTouch = false\n    this.readerTouchY = undefined\n    this.pointerFocusTarget = null\n',
  }),
  Object.freeze({
    expect: "    if (event.type === 'pointerup' || event.type === 'pointercancel') this.historyPointer = false",
    replace: `    if (event.type === 'pointerup' || event.type === 'pointercancel') {
      this.historyPointer = false
      this.pointerFocusTarget = null
    }`,
  }),
  Object.freeze({
    expect: "      this.historyTouch = 'touches' in event && (event as TouchEvent).touches.length > 0",
    replace:
      "      this.historyTouch = 'touches' in event && (event as TouchEvent).touches.length > 0\n      this.readerTouchY = undefined",
  }),
  Object.freeze({
    expect: `  private readonly onIntent = (event: Event): void => {
    if (event.type === 'keydown' || event.type === 'pointerdown') {
      if ((event.target as Partial<Element>).closest?.('[data-composer-seat]') != null) return
      if (event.type === 'keydown' && !SCROLL_KEYS.has((event as KeyboardEvent).key)) return
    }
    this.events?.intent?.()
    if (this.paging === null) return`,
    replace: `  private focusIntent(target: Element): ViewportReaderIntent | null {
    const elements = this.elements
    if (elements === null || target.closest?.('[data-chat-flow]') !== elements.column) return null
    // WebKit can move the native scrollport on either side of focusin.
    const origin = this.observation.top
    const current = elements.scroller.scrollTop
    if (current < origin - 0.5) return { direction: -1, previousTop: origin }
    const row = target.getBoundingClientRect()
    const port = elements.scroller.getBoundingClientRect()
    if (row.top < port.top) return { direction: -1, previousTop: origin }
    if (row.bottom > port.bottom) return { direction: 1 }
    return null
  }

  private readonly onIntent = (event: Event): void => {
    const scroller = this.elements?.scroller
    if (scroller === undefined) return
    const target = event.target as Element | null
    if (target?.closest?.('[data-composer-seat], [role="dialog"], [role="menu"]') != null) return
    let intent: ViewportReaderIntent | null = null
    switch (event.type) {
      case 'wheel': {
        const wheel = event as WheelEvent
        if (wheel.ctrlKey || wheel.shiftKey || wheel.deltaY === 0) return
        intent = { direction: wheel.deltaY < 0 ? -1 : 1, previousTop: this.observation.top }
        break
      }
      case 'touchstart': {
        const { touches } = event as TouchEvent
        this.readerTouchY = touches.length === 1 ? touches[0]?.clientY : undefined
        break
      }
      case 'touchmove': {
        const { touches } = event as TouchEvent
        const y = touches.length === 1 ? touches[0]?.clientY : undefined
        const previous = this.readerTouchY
        this.readerTouchY = y
        if (y === undefined || previous === undefined || y === previous) return
        intent = { direction: y > previous ? -1 : 1, previousTop: this.observation.top }
        break
      }
      case 'pointerdown': {
        const pointer = event as PointerEvent
        this.pointerFocusTarget = target
        if (target === scroller && pointer.pointerType === 'mouse' && pointer.button === 0
          && scroller.offsetWidth > scroller.clientWidth) {
          const left = scroller.getBoundingClientRect().left + scroller.clientLeft
          if (pointer.clientX < left || pointer.clientX >= left + scroller.clientWidth) intent = { direction: 0 }
        }
        break
      }
      case 'keydown': {
        this.pointerFocusTarget = null
        const { key } = event as KeyboardEvent
        if (!SCROLL_KEYS.has(key) || target?.closest?.('input, select, textarea, [contenteditable]:not([contenteditable="false"])')) return
        if (key === ' ' && target?.closest?.('button, summary, [role="button"], [role="menuitem"]')) return
        const up = key === 'ArrowUp' || key === 'PageUp' || key === 'Home' || (key === ' ' && (event as KeyboardEvent).shiftKey)
        intent = { direction: up ? -1 : 1, previousTop: this.observation.top }
        break
      }
      case 'focusin': {
        const pressed = this.pointerFocusTarget
        this.pointerFocusTarget = null
        if (pressed !== null && target?.contains(pressed)) return
        if (target === null || (intent = this.focusIntent(target)) === null) return
        break
      }
      case 'beforematch':
        intent = { direction: 0, previousTop: this.observation.top }
        break
    }
    if (intent !== null) {
      const historyInput = event.type === 'wheel' || event.type === 'touchmove'
        || event.type === 'keydown' || event.type === 'pointerdown'
      // At a clamped head an outer up gesture can ask for history without
      // producing a scroll event. Inner process scrolling still needs a real outer move.
      const edge = historyInput && intent.direction < 0 && this.observation.top <= 0.5
        && target?.closest?.('[data-step-process-body]') == null
      this.events?.intent?.(historyInput ? { ...intent, historyInput: edge ? 'edge' : 'movement' } : intent)
    }
    if (this.paging === null) return`,
  }),
  Object.freeze({
    expect: '  /** Clear an unapplied one-shot correction when its page was not consumed. */',
    replace: `  /** Capture once before the commit; check further changes against the same surviving row. */
  captureReaderPrepend(visibleOnly = false): {
    affects: (changed?: Element) => boolean
    restore: () => { landing: ViewportLanding; previousTop: number } | null
  } | null {
    if (this.historyPrepend !== null || this.preserving || this.motion.active()) return null
    const position = this.capturePosition()
    if (position === null) return null
    const row = this.anchor(position.anchorKey)
    if (row === null) return null
    if (visibleOnly && this.elements !== null) {
      const port = this.elements.scroller.getBoundingClientRect()
      const bounds = row.getBoundingClientRect()
      if (bounds.bottom <= port.top || bounds.top >= port.bottom) return null
    }
    const paging = this.measurePaging(row, position)
    if (paging === null) return null
    return {
      affects: changed => changed === undefined || (changed.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      restore: () => {
        const current = this.resolvePaging(paging)
        const landing = current === null ? null : this.applyPaging(current)
        return landing === null ? null : { landing, previousTop: position.scrollTop }
      },
    }
  }

  /** Clear an unapplied one-shot correction when its page was not consumed. */`,
  }),
])

export const CHAT_VIEW_PREPEND_EDITS = Object.freeze([
  ...CHAT_VIEW_WINDOW_EDITS,
  Object.freeze({
    expect: '  const historyWasPartial = useSession(s => s.historyWasPartial)',
    replace:
      '  const historyWasPartial = useSession(s => s.historyWasPartial)\n' +
      '  const historyStaged = useConversation(snapshot => snapshot.chamberStagedHistory === true)',
  }),
  Object.freeze({
    expect:
      "    isOpen: openState === 'open',\n    order, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, chatScroll,",
    replace:
      "    isOpen: openState === 'open', historyStaged, sessionId,\n    order, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, chatScroll, pendingInputs: visibleInputs,",
  }),
  Object.freeze({
    expect: '  const pendingInputs = inbox.steering',
    replace: `  const pendingInputs = inbox.steering
  // Scroll clamping tracks both sides of RunningStatus, excluding QueueDock.
  const visibleInputs = useMemo(() => admittingInputs.length === 0 ? pendingInputs
    : pendingInputs.length === 0 ? admittingInputs : [...admittingInputs, ...pendingInputs],
  [admittingInputs, pendingInputs])`,
  }),
  Object.freeze({
    expect: '  const lastKey = order.at(-1) ?? null',
    replace:
      '  const lastKey = order.at(-1) ?? null\n  const lastKind = lastKey === null ? undefined : nodeStore.get(lastKey)?.kind',
  }),
  Object.freeze({
    expect: "    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === 'user',",
    replace: "    lastIsUser: lastKind === 'user', lastIsTurnTail: lastKind === 'turn-tail',",
  }),
  Object.freeze({
    expect: "import { useChatScroll } from './use-chat-scroll.ts'",
    replace:
      "import { ChatPrependAnchor, useChatScroll } from './use-chat-scroll.ts'\nimport { MarkdownCommitContext, MarkdownSessionContext } from '@dsh-chamber/renderer/settled-markdown'",
  }),
  Object.freeze({
    expect:
      "            <MarkdownDelegateProvider\n              selectionRef={textInteraction.selectionRef}\n              getTriggerProps={getMarkdownTriggerProps}\n              openFile={requestOpenFile}\n              openExternalLink={openExternalLink}\n              fileImages={fileImages}\n              renderCode={renderCode}\n            >\n              <UserMessageBubble.Group>\n                {renderSlot('conversation.chat.flow', {\n                  entries, admittingInputs, pendingInputs, lastInputTurn, deferCollapse,\n                  cwd, openFile: requestOpenFile, inspectCall, inspectRequest, forkAt, loadImage,\n                }, { hookContext: flowContext })}\n              </UserMessageBubble.Group>\n            </MarkdownDelegateProvider>",
    replace: `            <ChatPrependAnchor sessionId={sessionId} firstSeq={firstSeq} beforePrepend={scroll.beforePrepend}
              windowLayout={chamberTranscript} beforeWindowReflow={scroll.beforeWindowReflow}>
              <MarkdownSessionContext.Provider key={sessionId} value={sessionId}>
                <MarkdownCommitContext.Provider value={scroll.beforeMarkdownCommit}>
                  <MarkdownDelegateProvider
                    selectionRef={textInteraction.selectionRef}
                    getTriggerProps={getMarkdownTriggerProps}
                    openFile={requestOpenFile}
                    openExternalLink={openExternalLink}
                    fileImages={fileImages}
                    renderCode={renderCode}
                  >
                    <UserMessageBubble.Group>
                    {renderSlot('conversation.chat.flow', {
                      entries, admittingInputs, pendingInputs, lastInputTurn, deferCollapse, chamberTranscript, chamberTranscriptGroups,
                      cwd, openFile: requestOpenFile, inspectCall, inspectRequest, forkAt, loadImage,
                    }, { hookContext: flowContext })}
                    </UserMessageBubble.Group>
                  </MarkdownDelegateProvider>
                </MarkdownCommitContext.Provider>
              </MarkdownSessionContext.Provider>
            </ChatPrependAnchor>`,
  }),
])

export const LONG_MARKDOWN_EDITS = Object.freeze([
  Object.freeze({
    expect: "import { memo, useMemo, useRef } from 'react'",
    replace:
      "import { memo, useDeferredValue, useLayoutEffect, useMemo, useRef } from 'react'\nimport { MARKDOWN_PLAIN_TEXT, MarkdownCommit, readOrParseSettled, usePreparedMarkdown } from '@dsh-chamber/renderer/settled-markdown'",
  }),
  Object.freeze({
    expect:
      '  omitHtml: boolean,\n  textInteractionSource: boolean,\n): ReactNode[] {\n  const root = parseGfmWithMath(text)',
    replace:
      '  omitHtml: boolean,\n  textInteractionSource: boolean,\n  prepared?: ReturnType<typeof parseGfmWithMath>,\n): ReactNode[] {\n  const root = prepared ?? readOrParseSettled(text, parseGfmWithMath)',
  }),
  Object.freeze({
    expect:
      "  text, streaming = false, labels, fileMentions, pathImages, variant = 'body', omitHtml = false, textInteractionSource = false,",
    replace:
      "  text, streaming = false, labels, fileMentions, pathImages, variant = 'body', omitHtml = false, textInteractionSource = false, prepareSettled = false,",
  }),
  Object.freeze({
    expect: '  textInteractionSource?: boolean\n}) {\n  const streamRef',
    replace: '  textInteractionSource?: boolean\n  prepareSettled?: boolean\n}) {\n  const streamRef',
  }),
  Object.freeze({
    expect: '  const streamLabelsRef = useRef<MarkdownLabels>(labels)',
    replace: `  const streamLabelsRef = useRef<MarkdownLabels>(labels)
  const rootRef = useRef<HTMLDivElement>(null)
  const preparedTree = usePreparedMarkdown(text, prepareSettled && !streaming, rootRef)
  const lastReadable = useRef<{ text: string; children: ReactNode[] } | null>(null)`,
  }),
  Object.freeze({
    expect: '  const children = useMemo(() => {',
    replace: `  const deferredText = useDeferredValue(streaming && text.length >= 4096 ? text : '')
  const displayedText = streaming && deferredText.length >= 4096 && text.startsWith(deferredText)
    ? deferredText
    : text
  const children = useMemo(() => {
    if (preparedTree === MARKDOWN_PLAIN_TEXT) {
      return [<span key="plain-text" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</span>]
    }
    if (preparedTree === null) {
      const previous = lastReadable.current
      return previous !== null && text.startsWith(previous.text) ? previous.children : null
    }`,
  }),
  Object.freeze({
    expect: '      return renderSettled(text, labels, fileMentions, pathImages, omitHtml, textInteractionSource)',
    replace:
      '      return renderSettled(text, labels, fileMentions, pathImages, omitHtml, textInteractionSource, preparedTree)',
  }),
  Object.freeze({
    expect:
      '    return streamRef.current.render(text)\n  }, [text, streaming, labels, fileMentions, pathImages, omitHtml, textInteractionSource])',
    replace: `    return streamRef.current.render(displayedText)
  }, [displayedText, streaming, labels, fileMentions, pathImages, omitHtml, textInteractionSource, preparedTree])
  useLayoutEffect(() => {
    if (preparedTree !== null && children !== null) lastReadable.current = { text: displayedText, children }
  }, [children, displayedText, preparedTree])`,
  }),
  Object.freeze({
    expect: "  return <div className={clsx(css.markdown, variant === 'compact' && css.compact)}",
    replace: `  const content = <div ref={rootRef} className={clsx(css.markdown, variant === 'compact' && css.compact)}
    data-chamber-markdown-pending={children === null ? '' : undefined}
    data-chamber-markdown-preparing={preparedTree === null ? '' : undefined}`,
  }),
  Object.freeze({
    expect: '    onCopy={(event) => { copyKatexAsTex(event.nativeEvent, event.currentTarget) }}>{children}</div>',
    replace: `    onCopy={(event) => { copyKatexAsTex(event.nativeEvent, event.currentTarget) }}>{children}</div>
  return prepareSettled
    ? <MarkdownCommit elementRef={rootRef} readingPending={preparedTree === null}>{content}</MarkdownCommit>
    : content`,
  }),
])

const THEME_PRESENTER_PATCH = Object.freeze({
  idSuffixes: Object.freeze([
    'dsh-client-ui-layout/src/client/theme-presenter.ts',
    'packages/client/ui-layout/src/client/theme-presenter.ts',
  ]),
  vendorFile: 'dsh-client-ui-layout/src/client/theme-presenter.ts',
  reason:
    'ADMITTED (cross-source theme writes, paired Swift WKWebView evidence 2026-12-01). On the same screen and two live SSH sources with dark 16px and light 14px themes, alternating four 16-switch batches removed five font-property writes per switch (32 switches per arm, baseline always six, candidate always one). Theme-color matched all 64 computed colors. Palette and metadata remain synchronous. Alias retention, token removal and stylesheet-installed metadata are covered by vendor regressions.',
  noRetireForm: 'Retire when upstream applies only changed inline document theme properties.',
  edits: Object.freeze([
    Object.freeze({
      expect: `    document.documentElement.style.colorScheme = scheme
    document.documentElement.setAttribute(THEME_SOURCE_ATTRIBUTE,
      snapshot.preference === 'system' ? 'system' : scheme)
    const body = document.body
    if (scheme === 'dark') body.setAttribute(DARK_ATTRIBUTE, '')
    else body.removeAttribute(DARK_ATTRIBUTE)
    for (const [role, name] of Object.entries(FONT_SIZE_VARIABLES)) {
      body.style.setProperty(name, \`\${snapshot.fontSizes[role as FontRole]}px\`)
    }
    for (const [kind, name] of Object.entries(FONT_FAMILY_VARIABLES)) {
      const list = snapshot.fontFamilies[kind as FontRole]
      if (list === '') body.style.removeProperty(name)
      else body.style.setProperty(name, list)
    }
    for (const name of this.appliedTokens) body.style.removeProperty(name)
    this.appliedTokens = []
    for (const [name, value] of Object.entries(snapshot.active.tokens)) {
      body.style.setProperty(name, value)
      this.appliedTokens.push(name)
    }
    this.refreshThemeColor()
  }

  private refreshThemeColor(): void {
    this.themeColorMeta.content = getComputedStyle(document.body).backgroundColor
    if (!this.themeColorMeta.isConnected) document.head.append(this.themeColorMeta)
  }`,
      replace: `    const root = document.documentElement
    const source = snapshot.preference === 'system' ? 'system' : scheme
    if (root.style.colorScheme !== scheme || root.style.getPropertyPriority('color-scheme') !== '') {
      root.style.colorScheme = scheme
    }
    if (root.getAttribute(THEME_SOURCE_ATTRIBUTE) !== source) root.setAttribute(THEME_SOURCE_ATTRIBUTE, source)
    const body = document.body
    body.toggleAttribute(DARK_ATTRIBUTE, scheme === 'dark')

    const variables = new Map<string, string>()
    for (const [role, name] of Object.entries(FONT_SIZE_VARIABLES)) {
      variables.set(name, \`\${snapshot.fontSizes[role as FontRole]}px\`)
    }
    for (const [role, name] of Object.entries(FONT_FAMILY_VARIABLES)) {
      variables.set(name, snapshot.fontFamilies[role as FontRole])
    }
    const tokens = Object.entries(snapshot.active.tokens)
    for (const [name, value] of tokens) variables.set(name, value)
    const style = body.style
    for (const name of this.appliedTokens) {
      if (!variables.has(name)) style.removeProperty(name)
    }
    for (const [name, value] of variables) {
      const current = style.getPropertyValue(name)
      if (value === '') {
        if (current !== '') style.removeProperty(name)
      } else if (current !== value || style.getPropertyPriority(name) !== '') {
        style.setProperty(name, value)
      }
    }
    this.appliedTokens = tokens.map(([name]) => name)
    this.refreshThemeColor()
  }

  private refreshThemeColor(): void {
    const color = getComputedStyle(document.body).backgroundColor
    if (this.themeColorMeta.content !== color) this.themeColorMeta.content = color
    if (!this.themeColorMeta.isConnected) document.head.append(this.themeColorMeta)
  }`,
    }),
  ]),
})

export const SESSION_INTERACTION_PATCHES = Object.freeze([
  ...COMPOSER_PATCHES,
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-api-session-controller/src/client/sessions/projection-store.ts',
      'packages/api/session-controller/src/client/sessions/projection-store.ts',
    ]),
    vendorFile: 'dsh-api-session-controller/src/client/sessions/projection-store.ts',
    reason:
      'A generation reset and a real removal both publish absent values. In two delayed reconnects this collapsed the composer by 4px and moved the pinned transcript twice each time. Expose the wait for a complete replacement separately. Values and sequence numbers still clear immediately.',
    noRetireForm: 'Remove when the controller distinguishes a refreshing projection from an absent capability.',
    edits: Object.freeze([
      Object.freeze({
        expect: "import { Notifier } from './notifier.ts'",
        replace: `import { Notifier } from './notifier.ts'
declare module '../contract/session.ts' {
  interface ProjectionsFace {
    chamberProjectionRefresh(): ObservableSnapshot<boolean>
  }
}`,
      }),
      Object.freeze({
        expect: '  seed(baseline: ProjectionsBaseline): void {',
        replace: `  seed(baseline: ProjectionsBaseline): void {
    this.setChamberRefreshing(false)`,
      }),
      Object.freeze({
        expect: 'export class ProjectionValueStore {',
        replace: `export class ProjectionValueStore {
  private chamberRefreshing = false
  private chamberRefreshNotifier?: Notifier

  chamberProjectionRefresh(): ObservableSnapshot<boolean> {
    const notifier = this.chamberRefreshNotifier ??= new Notifier(() => {})
    return {
      getSnapshot: () => this.chamberRefreshing,
      subscribe: listener => notifier.subscribe(listener),
    }
  }

  private setChamberRefreshing(refreshing: boolean): void {
    if (this.chamberRefreshing === refreshing) return
    this.chamberRefreshing = refreshing
    this.chamberRefreshNotifier?.markDirty()
  }
`,
      }),
      Object.freeze({
        expect: '  clear(): void {',
        replace: `  clear(reconnecting = false): void {
    this.setChamberRefreshing(reconnecting)`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-api-session-controller/src/client/sessions/manager.ts',
      'packages/api/session-controller/src/client/sessions/manager.ts',
    ]),
    vendorFile: 'dsh-api-session-controller/src/client/sessions/manager.ts',
    reason:
      'ADMITTED (2026-12-07 owner ruling: rides the release; the existing same-machine Swift WKWebView fixture evidence in this reason is accepted as the admission record; no further A/B run). The live Swift WebContent profile sampled buildListSnapshot and its full lineage rebuild while receiving per-session projection frames. Preserve the catalog order, all projection values and the existing microtask publication. Rebuild only the affected rows when the catalog keeps its structure. In the foreground Swift fixture on the same 120 Hz display and two loopback SSH sources, a 742-row transcript with 480 live chunks and 120 projection frames went from 129 lineage rebuilds to 3.',
    noRetireForm: 'Retire when projection-only changes update affected rows without rebuilding the catalog order.',
    edits: Object.freeze([
      Object.freeze({
        expect: '    for (const store of this.projectionStores.values()) store.clear()',
        replace: '    for (const [id, store] of this.projectionStores) store.clear(this.sessions.has(id))',
      }),
      Object.freeze({
        expect: '  private itemsCache: readonly SessionListEntry[] = []',
        replace: `  private itemsCache: readonly SessionListEntry[] = []
  private listCatalogSource: readonly SessionSummary[] | undefined
  private readonly listPositions = new Map<SessionId, { index: number; summary: SessionSummary }>()
  private readonly projectedListChanges = new Set<SessionId>()`,
      }),
      Object.freeze({
        expect: `        if (projections.values().sessionListMetadata?.blank === false) {
          this.sessions.get(sessionId)?.handleBlank(false)
        }
        this.notifier.markDirty()`,
        replace: `        if (this.projectionStores.get(sessionId) !== projections) return
        if (projections.values().sessionListMetadata?.blank === false) {
          this.sessions.get(sessionId)?.handleBlank(false)
        }
        this.markProjectedListRow(sessionId)`,
      }),
      Object.freeze({
        expect: '      this.projectionStores.set(sessionId, store)',
        replace: '      this.projectionStores.set(sessionId, store)\n      this.projectedListChanges.add(sessionId)',
      }),
      Object.freeze({
        expect: `    const store = this.projectionStore(frame.sessionId)
    const seq = SessionSeq(frame.seq)
    for (const change of frame.changes) store.apply(change.key, change.val, seq)
    this.notifier.markDirty()`,
        replace: `    const previous = this.projectionValues(frame.sessionId)
    const store = this.projectionStore(frame.sessionId)
    const seq = SessionSeq(frame.seq)
    for (const change of frame.changes) store.apply(change.key, change.val, seq)
    if (store.values() !== previous) this.markProjectedListRow(frame.sessionId)`,
      }),
      Object.freeze({
        expect: `  private buildListSnapshot(): SessionListSnapshot {
    const merged: TitledSessionSummary[] = this.summaries.map((summary) => {`,
        replace: `  private markProjectedListRow(sessionId: SessionId): void {
    this.projectedListChanges.add(sessionId)
    this.notifier.markDirty()
  }

  private projectListRow(summary: SessionSummary): TitledSessionSummary {`,
      }),
      Object.freeze({
        expect: `    })
    const fresh = flattenLineage(merged)
    const items = fresh.map((entry) => {`,
        replace: `  }

  private reuseListEntry(entry: SessionListEntry): SessionListEntry {`,
      }),
      Object.freeze({
        expect: `      this.entryCache.set(entry.sessionId, entry)
      return entry
    })
    const itemIds = new Set(items.map(entry => entry.sessionId))
    for (const id of this.entryCache.keys()) {
      if (!itemIds.has(id)) this.entryCache.delete(id)
    }
    const sameOrder = items.length === this.itemsCache.length && items.every((e, i) => e === this.itemsCache[i])
    if (!sameOrder) this.itemsCache = items
    return {`,
        replace: `      this.entryCache.set(entry.sessionId, entry)
      return entry
  }

  private buildListSnapshot(): SessionListSnapshot {
    if (this.listCatalogSource !== this.summaries) {
      this.listCatalogSource = this.summaries
      const summaries = new Map(this.summaries.map(summary => [summary.sessionId, summary]))
      this.listPositions.clear()
      const items = flattenLineage(this.summaries.map(summary => this.projectListRow(summary)))
        .map((entry, index) => {
          this.listPositions.set(entry.sessionId, { index, summary: summaries.get(entry.sessionId)! })
          return this.reuseListEntry(entry)
        })
      for (const id of this.entryCache.keys()) {
        if (!this.listPositions.has(id)) this.entryCache.delete(id)
      }
      if (items.length !== this.itemsCache.length || items.some((entry, i) => entry !== this.itemsCache[i])) {
        this.itemsCache = items
      }
    } else {
      let changed: SessionListEntry[] | undefined
      for (const id of this.projectedListChanges) {
        const position = this.listPositions.get(id)
        if (position === undefined) continue
        const before = this.itemsCache[position.index]!
        const { agentAvailable: _agentAvailable, ...summary } = this.projectListRow(position.summary)
        const after = this.reuseListEntry({ ...summary, depth: before.depth })
        if (after === before) continue
        changed ??= this.itemsCache.slice()
        changed[position.index] = after
      }
      if (changed !== undefined) this.itemsCache = changed
    }
    this.projectedListChanges.clear()
    return {`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-api-session-controller/src/client/sessions/service.ts',
      'packages/api/session-controller/src/client/sessions/service.ts',
    ]),
    vendorFile: 'dsh-api-session-controller/src/client/sessions/service.ts',
    reason:
      'ADMITTED (2026-12-07 owner ruling: rides the release; the existing same-machine Swift WKWebView fixture evidence in this reason is accepted as the admission record; no further A/B run). In the live Swift profile projectList recreated all rows and woke list consumers on unchanged catalog identities. Reuse the two projections owned by the list face: catalog order and rows whose source entry and retention have both stayed the same.',
    noRetireForm:
      'Retire when the upstream list face preserves unchanged row and order identities across projection updates.',
    edits: Object.freeze([
      Object.freeze({
        expect: '  private projectList(): void {\n    const previousById = this.list.getSnapshot().byId',
        replace: `  private readonly listedRows = new WeakMap<SessionListEntry, SessionSummary>()

  private projectList(): void {
    const previous = this.list.getSnapshot()
    const previousById = previous.byId`,
      }),
      Object.freeze({
        expect: `      ids.push(entry.sessionId)
      byId[entry.sessionId] = {`,
        replace: `      ids.push(entry.sessionId)
      const retainedBy = this.retentionSnapshot(entry.sessionId).retainedBy
      const cached = this.listedRows.get(entry)
      if (cached !== undefined && cached.retainedBy === retainedBy) {
        byId[entry.sessionId] = cached
        continue
      }
      const row: SessionSummary = {`,
      }),
      Object.freeze({
        expect: '        retainedBy: this.retentionSnapshot(entry.sessionId).retainedBy,',
        replace: '        retainedBy,',
      }),
      Object.freeze({
        expect: '        ...(entry.origin !== undefined ? { origin: entry.origin } : {}),\n      }\n    }',
        replace: `        ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
      }
      this.listedRows.set(entry, row)
      byId[entry.sessionId] = row
    }`,
      }),
      Object.freeze({
        expect: '    this.list.set({ ids, byId, phase, projectionsBySession })',
        replace: `    const sameOrder = ids.length === previous.ids.length && ids.every((id, i) => id === previous.ids[i])
    this.list.set({ ids: sameOrder ? previous.ids : ids, byId, phase, projectionsBySession })`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-chat/src/client/apply.ts',
      'packages/client/ui-chat/src/client/apply.ts',
    ]),
    vendorFile: 'dsh-client-ui-chat/src/client/apply.ts',
    reason:
      'Keep the official Chat seat in its source layout so a background view can park its body. Its source context still owns the saved reading positions used by the session opener.',
    noRetireForm:
      'Retire the seat wrapper when upstream supports background presentation. Retire the reading-presence seam with the opening-page patch in session.ts.',
    edits: Object.freeze([
      Object.freeze({
        expect: '  const chatScrollPositions = new Map<SessionId, ChatScrollPosition>()',
        replace:
          '  const chatScrollPositions = new Map<SessionId, ChatScrollPosition>()\n' +
          "  ctx.provide('chamberHasSavedReadingPosition', (sessionId: SessionId): boolean => chatScrollPositions.has(sessionId))\n" +
          "  ctx.provide('chamberHasAnySavedReadingPosition', (): boolean => chatScrollPositions.size > 0)",
      }),
      Object.freeze({
        expect: "import { ChatView } from './chat/ChatView.tsx'",
        replace:
          "import { ChatView } from './chat/ChatView.tsx'\n" +
          "import { presentSourceChat } from '@dsh-chamber/dsh-chamber-client-ui-layout/vendor-wiring'",
      }),
      Object.freeze({
        expect: '    }, ChatView)\n    return disposeView',
        replace: '    }, presentSourceChat(ChatView))\n    return disposeView',
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-renderer/src/client/document-viewport.ts',
      'packages/client/ui-renderer/src/client/document-viewport.ts',
    ]),
    vendorFile: 'dsh-client-ui-renderer/src/client/document-viewport.ts',
    reason:
      'ADMITTED (2026-12-01 maintainer ruling: document viewport snapshots). two oversized-session switches sampled 129 ms in documentElement.clientWidth below the upstream external-store getter. All N-ctx mounts in one document read the same dimensions. Share one snapshot and measure on resize or a root content-box change, rather than forcing layout in React renders. A detached or unobserved document still reads on demand.',
    noRetireForm:
      'Retire once the upstream document viewport shares one measured snapshot and subscribed reads do not query live DOM geometry.',
    edits: Object.freeze([
      Object.freeze({
        expect: `/**
 * Read the current dimensions even between subscribers; unchanged dimensions keep the snapshot identity.
 * @param page - Document of this application mount. A detached document has no resize events.
 * @returns Source invalidated by that window's native resize events.
 */
export function documentViewport(page: Document): HostObservable<DocumentViewport> {
  let snapshot: DocumentViewport | undefined
  return {
    getSnapshot() {
      const { clientWidth: width, clientHeight: height } = page.documentElement
      if (snapshot?.width !== width || snapshot.height !== height) snapshot = { width, height }
      return snapshot
    },
    subscribe(listener) {
      const view = page.defaultView
      view?.addEventListener('resize', listener)
      return () => { view?.removeEventListener('resize', listener) }
    },
  }
}`,
        replace: `const documentViewports = new WeakMap<Document, HostObservable<DocumentViewport>>()

/** Share the measured layout viewport while any app root is subscribed. */
export function documentViewport(page: Document): HostObservable<DocumentViewport> {
  const existing = documentViewports.get(page)
  if (existing !== undefined) return existing
  const listeners = new Set<() => void>()
  let snapshot: DocumentViewport | undefined
  let resizeObserver: ResizeObserver | undefined
  const measure = (): DocumentViewport => {
    const { clientWidth: width, clientHeight: height } = page.documentElement
    if (snapshot?.width !== width || snapshot.height !== height) snapshot = { width, height }
    return snapshot
  }
  const update = (): void => {
    const previous = snapshot
    if (measure() !== previous) for (const listener of [...listeners]) listener()
  }
  const viewport: HostObservable<DocumentViewport> = {
    getSnapshot: () => listeners.size === 0 ? measure() : snapshot ?? measure(),
    subscribe(listener) {
      const view = page.defaultView
      if (view === null) return () => {}
      if (listeners.size === 0) {
        measure()
        view.addEventListener('resize', update)
        // A scrollbar can change clientWidth without a window resize.
        if (typeof view.ResizeObserver === 'function') {
          resizeObserver = new view.ResizeObserver(update)
          resizeObserver.observe(page.documentElement)
        }
      }
      const notify = () => { listener() }
      listeners.add(notify)
      return () => {
        if (!listeners.delete(notify) || listeners.size !== 0) return
        view.removeEventListener('resize', update)
        resizeObserver?.disconnect()
        resizeObserver = undefined
      }
    },
  }
  documentViewports.set(page, viewport)
  return viewport
}`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-conversation/src/client/skeleton/ConversationMainPanel.tsx',
      'packages/client/ui-conversation/src/client/skeleton/ConversationMainPanel.tsx',
    ]),
    vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/ConversationMainPanel.tsx',
    reason:
      'THIRD ADMITTED CLASS (behavioral defect): a known nonblank session hid its composer during the entire first journal response, including multi-second waits for an oversized message over SSH. Once the target has its own binding and a nonblank list summary, its resident composer can use the docked position while history loads. Expose that exact loading state to the Chamber reveal gate. Unknown summaries still use the settling layout.',
    noRetireForm:
      'Retire when the upstream main panel exposes an identity-bound docked composer while the history of a known nonblank session is loading.',
    edits: Object.freeze([
      Object.freeze({
        expect: `  const settling = sessionId !== undefined && shellPhase === 'blank' && openState === 'loading' && summaryBlank !== true`,
        replace: `  const loadingKnownSession = sessionId !== undefined && session !== undefined
    && openState === 'loading' && summaryBlank === false
  const settling = sessionId !== undefined && shellPhase === 'blank' && openState === 'loading' && summaryBlank === undefined`,
      }),
      Object.freeze({
        expect: `    <div className={css.root} data-phase={phase}>`,
        replace: `    <div className={css.root} data-phase={phase} data-chamber-history-loading={loadingKnownSession ? '' : undefined}>`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-chat/src/client/chat/use-chat-navigation.ts',
      'packages/client/ui-chat/src/client/chat/use-chat-navigation.ts',
    ]),
    vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-navigation.ts',
    reason:
      'A temporary staged head and repeated layout checks can request older pages without a new reader approach. Accept one automatic request per upward approach. If motion or pointer ownership dismissed a prepared page, a fresh approach can consume that page without sending a request. Manual paging and turn jumps retain their own intent. The explicit jump prioritizes its deferred Markdown until superseded or interrupted by the reader.',
    noRetireForm:
      'Retire when upstream gates automatic page requests by actual reader approach and gives deferred work to the current navigation owner.',
    edits: Object.freeze([
      Object.freeze({
        expect: '  readonly isOpen: boolean\n}',
        replace: '  readonly isOpen: boolean\n  readonly historyStaged?: boolean\n}',
      }),
      Object.freeze({
        expect: '  readonly seq: SessionSeq\n  phase:',
        replace: '  readonly seq: SessionSeq | null\n  phase:',
      }),
      Object.freeze({
        expect: '  private historyRequested = false',
        replace: '  private historyRequested = false\n  private historyApproach = false',
      }),
      Object.freeze({
        expect: '    this.input = input\n    this.historyRequested = false',
        replace: `    this.input = input
    this.historyRequested = false
    if (!input.isOpen || input.historyStaged || !input.hasMore || input.loadingOlder
      || input.historyLoadStatus === 'error') {
      this.historyApproach = false
    }`,
      }),
      Object.freeze({
        expect: '  /** Coalesce event-driven checks; waiting never schedules its own next frame. */',
        replace: `  /** Arm an automatic request or consumption with fresh outer reader input. */
  readerHistoryDirection(direction: -1 | 1): void {
    if (direction > 0) { this.historyApproach = false; return }
    const input = this.input
    if (!input.isOpen || input.historyStaged || !input.hasMore || input.loadingOlder
      || input.historyLoadStatus === 'error' || this.historyIntent !== 'none'
      || this.historyRequested || this.jump !== null) return
    this.historyApproach = true
    this.requestHistoryCheck()
  }

  private claimHistoryApproach(): boolean {
    const approached = this.historyApproach
    this.historyApproach = false
    if (!approached || this.reading.followingTail || !this.viewport.confirmHistoryStart()) return false
    this.setHistoryIntent('auto')
    return true
  }

  /** Coalesce event-driven checks; waiting never schedules its own next frame. */`,
      }),
      Object.freeze({
        expect: `    if (this.historyIntent === 'none' && (this.input.historyLoadStatus !== 'idle'
      || !this.input.hasMore || this.reading.followingTail)) return`,
        replace: `    if (this.historyIntent === 'none'
      && (!this.historyApproach || !this.input.hasMore || this.reading.followingTail)) return`,
      }),
      Object.freeze({
        expect: `    if (input.historyLoadStatus === 'pendingConsumption') {
      if (this.historyIntent === 'none') return`,
        replace: `    if (input.historyLoadStatus === 'pendingConsumption') {
      if (this.historyIntent === 'none' && !this.claimHistoryApproach()) return`,
      }),
      Object.freeze({
        expect: `    if (!input.hasMore || this.historyIntent !== 'manual' && (this.reading.followingTail
      || !this.viewport.confirmHistoryStart())) return
    if (this.historyIntent === 'none') this.setHistoryIntent('auto')`,
        replace: `    if (!input.hasMore) return
    if (this.historyIntent !== 'manual' && !this.claimHistoryApproach()) return`,
      }),
      Object.freeze({
        expect: "  cancel(): void {\n    this.setHistoryIntent('none')",
        replace: "  cancel(): void {\n    this.historyApproach = false\n    this.setHistoryIntent('none')",
      }),
      Object.freeze({
        expect: '    const uncovered = this.input.firstSeq === null || this.input.firstSeq > jump.seq',
        replace: `    // A staged prefix or an unmounted loaded row can still satisfy the jump.
    if (this.input.historyStaged || this.viewport.requestTranscriptTurn(jump.turn)) return
    const uncovered = jump.seq !== null && (this.input.firstSeq === null || this.input.firstSeq > jump.seq)`,
      }),
      Object.freeze({
        expect: '    void this.input.loadThrough(jump.seq).then(settled, settled)',
        replace: '    if (jump.seq !== null) void this.input.loadThrough(jump.seq).then(settled, settled)',
      }),
      Object.freeze({
        expect: "    if (!this.input.isOpen || this.input.historyLoadStatus === 'error') return",
        replace:
          "    if (!this.input.isOpen || this.input.historyLoadStatus === 'error') return\n" +
          "    if (this.historyIntent !== 'manual' && this.input.historyStaged) return",
      }),
      Object.freeze({
        expect: "    if (input.historyLoadStatus === 'error') return",
        replace:
          "    if (input.historyLoadStatus === 'error') return\n" +
          "    if (this.historyIntent !== 'manual' && input.historyStaged) return",
      }),
      Object.freeze({
        expect: '    this.jump = null\n    this.viewport.stopPreserving()',
        replace:
          '    this.jump = null\n    this.viewport.setNavigationMarkdown(null)\n    this.viewport.stopPreserving()',
      }),
      Object.freeze({
        expect: `    if (item.anchor.kind === 'loaded') {
      this.cancel()
      const landing = this.viewport.scrollToTurn(item.turn)
      if (landing === null) return
      this.reading.acceptNavigation(landing)
      if (this.input.loadingOlder) this.viewport.beginPreserving(landing.position)
      return
    }
    this.cancel()`,
        replace: `    this.cancel()
    this.viewport.setNavigationMarkdown(item.turn)
    if (item.anchor.kind === 'loaded') {
      const landing = this.viewport.scrollToTurn(item.turn)
      if (landing === null) {
        if (this.viewport.requestTranscriptAnchor(item.anchor.key)) {
          this.reading.pauseFollowing()
          this.jump = { turn: item.turn, seq: null, phase: 'settled', landing: 'pending', repageHead: null }
          this.onBusyTurn(item.turn)
        } else this.viewport.setNavigationMarkdown(null)
        return
      }
      this.reading.acceptNavigation(landing)
      if (this.input.loadingOlder) this.viewport.beginPreserving(landing.position)
      return
    }`,
      }),
      Object.freeze({
        expect: "    if (sample.movedByReader && this.jump?.landing === 'landed') this.jump.landing = 'interrupted'",
        replace: `    if (sample.movedByReader) {
      this.viewport.setNavigationMarkdown(null)
      if (this.jump?.landing === 'landed') this.jump.landing = 'interrupted'
    }`,
      }),
      Object.freeze({
        expect: '    if (fallback !== null) this.reading.acceptNavigation(fallback)',
        replace: `    if (fallback !== null) {
      this.viewport.setNavigationMarkdown(fallback.turn)
      this.reading.acceptNavigation(fallback)
    }`,
      }),
      Object.freeze({
        expect: '    if (settle) this.cancel()\n    else {',
        replace: `    if (settle) {
      this.cancel()
      this.viewport.setNavigationMarkdown(jump.turn)
    } else {`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts',
      'packages/client/ui-chat/src/client/chat/use-chat-scroll.ts',
    ]),
    vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts',
    reason:
      'THIRD ADMITTED CLASS (behavioral defect): a staged commit can write the floor before an opening reader gesture is sampled. It also prepends older turns without the navigation anchor, so keeping the numeric offset alone moves the visible reading position. Capture the visible anchor before the head changes and restore it during the same DOM commit. ADMITTED (2026-12-01 maintainer ruling: automatic tail scheduling). 178 ms of sampled synchronous layout in two large-message switches came from following the tail in the React layout commit, after the existing metrics reuse. Let the size observer land passive content changes and coalesce a paint task for commits without a size change. In a Swift WKWebView background-resume fixture, eight staged prepends caused about 235 ms of synchronous layout through the fallback. Older staged slices rely on the size observer. A visible input echo removed during a commit can clamp the scroll offset before a same-height replacement reaches the DOM. Swift WKWebView sampled an 80 px gap and released follow even though the final scroll range was unchanged. Treat a removed echo as a tail commit even when the newest input does not change. ADMITTED (warm opening tail landing, paired Swift WKWebView evidence 2026-12-01). Cold opens and remounts share a size-delivery or paint-task landing. Hold the opening generation until the anchor aligns, the relevant content settles, or the reader takes over. Markdown and older-window changes in one React commit share a single pre-mutation capture and compensation. ADMITTED (2026-12-07 owner ruling: rides the release; the paired Swift fixture measurements in this reason are accepted; no further A/B run; streaming tail growth). The live Swift profile sampled repeated followTail geometry reads during assistant output. For observed growth, pass the clean size measurement to the landing and reserve the paint task for a new turn, a potentially clamped replacement or the unobserved viewport. In the paired Swift fixture with 742 flow rows and 480 live chunks, tail landings that needed their own geometry read dropped from 73 to 0. Both runs accepted 12 draft characters and four switching clicks, ending with a zero-pixel bottom gap.',
    noRetireForm:
      'Retire the prepend edits with the paired ChatReading edits when upstream retains reader ownership and the visible anchor across staged inserts. Retire automatic tail scheduling and the echo-removal landing when upstream avoids forcing layout on passive commits and handles transient scroll clamping during echo replacement without preempting reader input.',
    edits: Object.freeze([
      Object.freeze({
        expect: "import type { FlowMotionRows } from './flow-motion.ts'",
        replace:
          "import type { FlowMotionRows } from './flow-motion.ts'\nimport { afterNextPaint } from '@dsh-chamber/renderer/frame-coalescer'",
      }),
      Object.freeze({
        expect: "import type { ChatViewSlotProps } from '../contract/slots.ts'",
        replace: "import type { ChatFlowSlotProps, ChatViewSlotProps } from '../contract/slots.ts'",
      }),
      Object.freeze({
        expect:
          "export interface ChatScrollInput extends ChatNavigationInput {\n  readonly chatScroll: ChatViewSlotProps['chatScroll']",
        replace:
          "export interface ChatScrollInput extends ChatNavigationInput {\n  readonly historyStaged: boolean\n  readonly sessionId: ChatViewSlotProps['sessionId']\n  readonly pendingInputs: ChatFlowSlotProps['pendingInputs']\n  readonly lastIsTurnTail: boolean\n  readonly chatScroll: ChatViewSlotProps['chatScroll']",
      }),
      Object.freeze({
        expect:
          '    isOpen, order, firstSeq, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running,',
        replace:
          '    isOpen, historyStaged, sessionId, order, firstSeq, lastKey, lastIsUser, lastIsTurnTail, steeringId, submissionId, submissionSteers, pendingInputs, running,',
      }),
      Object.freeze({
        expect: '      order, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running, loadedTurns,',
        replace:
          '      sessionId, order, lastKey, lastIsUser, lastIsTurnTail, steeringId, submissionId, submissionSteers, pendingInputs, running, loadedTurns,',
      }),
      Object.freeze({
        expect:
          '    steeringId, submissionId, submissionSteers, running, loadedTurns, chatScroll, deferCompletedTurns, transcriptView,',
        replace:
          '    steeringId, submissionId, submissionSteers, pendingInputs, running, loadedTurns, chatScroll, deferCompletedTurns, transcriptView,',
      }),
      Object.freeze({
        expect: `  const content = useRef<{ input: ChatScrollInput; applied: ChatScrollInput | null; opened: boolean }>({
    input, applied: null, opened: false,
  })`,
        replace: `  const content = useRef<{
    input: ChatScrollInput
    applied: ChatScrollInput | null
    opened: boolean
    cancelOpeningFrame?: () => void
  }>({ input, applied: null, opened: false })`,
      }),
      Object.freeze({
        expect: '  const processContent = useCallback(() => {',
        replace: `  const cancelOpeningFrame = useCallback(() => {
    content.current.cancelOpeningFrame?.()
    delete content.current.cancelOpeningFrame
  }, [])

  const restoreOpening = useCallback(() => {
    cancelOpeningFrame()
    const current = content.current
    if (!current.input.isOpen || current.opened || reading.pending) return
    if (!reading.restore(current.input.historyStaged)) return
    current.opened = true
    navigation.reset()
    navigation.requestHistoryCheck()
  }, [reading, navigation, cancelOpeningFrame])

  const queueOpeningRestore = useCallback(() => {
    const current = content.current
    if (current.cancelOpeningFrame !== undefined) return
    reading.beginOpeningRestore()
    viewport.requestOpeningObservation()
    // Equal-size commits and unobserved scrollports still get one chance after paint.
    current.cancelOpeningFrame = afterNextPaint(restoreOpening, { requireFrame: true })
  }, [reading, viewport, restoreOpening])

  const releaseOpeningRestore = useCallback(() => {
    const current = content.current
    if (current.opened || !current.input.isOpen) return
    cancelOpeningFrame()
    reading.cancelOpeningRestore()
    current.opened = true
    navigation.reset()
    reading.refreshActiveTurn()
  }, [reading, navigation, cancelOpeningFrame])

  const processContent = useCallback(() => {`,
      }),
      Object.freeze({
        expect: `    content.current.applied = current
    if (current.isOpen && !content.current.opened) {
      content.current.opened = true
      navigation.reset()
      reading.restore()
      return
    }`,
        replace: `    content.current.applied = current
    if (previous !== null && (steeringInput || submissionInput)) releaseOpeningRestore()
    if (current.isOpen && !content.current.opened) {
      queueOpeningRestore()
      return
    }`,
      }),
      Object.freeze({
        expect: '  }, [reading, navigation])\n\n  useLayoutEffect(() => {',
        replace: '  }, [reading, navigation, releaseOpeningRestore, queueOpeningRestore])\n\n  useLayoutEffect(() => {',
      }),
      Object.freeze({
        expect:
          '      scroll: (event) => {\n        if (!content.current.opened) return\n        if (!event.movedByReader && viewport.motion.foldActive()) return',
        replace:
          '      scroll: (event) => {\n        if (!reading.readerIntentPending && (!content.current.opened || (!event.movedByReader && viewport.motion.foldActive()))) return',
      }),
      Object.freeze({
        expect: '      scrollEnd: (outer) => {\n        reading.onScrollEnd(outer)',
        replace:
          '      scrollEnd: (outer) => {\n        if (!content.current.opened && !reading.readerIntentPending) return\n        reading.onScrollEnd(outer)',
      }),
      Object.freeze({
        expect: '  }, [viewport, reading, navigation, processContent, cancelPendingFollow])',
        replace:
          '  }, [viewport, reading, navigation, processContent, cancelPendingFollow, releaseOpeningRestore, restoreOpening, cancelOpeningFrame])',
      }),
      Object.freeze({
        expect: '      resize: () => {\n        if (!content.current.opened) return',
        replace: '      resize: (measured) => {\n        if (!content.current.opened) { restoreOpening(); return }',
      }),
      Object.freeze({
        expect:
          '        if (!content.current.input.deferCompletedTurns || !viewport.motion.foldActive()) reading.onResize()',
        replace:
          '        if (!content.current.input.deferCompletedTurns || !viewport.motion.foldActive()) reading.onResize(measured)',
      }),
      Object.freeze({
        expect: '      disconnectViewport()\n      disconnectReading()\n      content.current.opened = false',
        replace:
          '      disconnectViewport()\n      disconnectReading()\n      cancelOpeningFrame()\n      reading.cancelOpeningRestore()\n      content.current.opened = false',
      }),
      Object.freeze({
        expect: '    const previous = content.current.input\n    content.current.input = {',
        replace: `    const previous = content.current.input
    if (previous.sessionId !== sessionId) {
      cancelOpeningFrame()
      reading.resetForSession()
      content.current.opened = false
      content.current.applied = null
      navigation.cancel()
    }
    if (!isOpen && !content.current.opened) {
      cancelOpeningFrame()
      reading.cancelOpeningRestore()
    }
    content.current.input = {`,
      }),
      Object.freeze({
        expect: '    cancelPendingFollow,\n  ])\n\n  const previousView',
        replace: '    cancelPendingFollow, cancelOpeningFrame, navigation,\n  ])\n\n  const previousView',
      }),
      Object.freeze({
        expect: `    firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough,
  }), [firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough])`,
        replace: `    firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, historyStaged, loadOlder, consumeOlder, loadThrough,
  }), [firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, historyStaged, loadOlder, consumeOlder, loadThrough])`,
      }),
      Object.freeze({
        expect: '    viewport, reading, processContent, navigationInput, isOpen, order, lastKey, lastIsUser,',
        replace:
          '    viewport, reading, processContent, navigationInput, isOpen, historyStaged, sessionId, order, lastKey, lastIsUser, lastIsTurnTail,',
      }),
      Object.freeze({
        expect: `  const returnToBottom = useCallback(() => {
    cancelPendingFollow()
    navigation.cancel()
    reading.followTail()
  }, [navigation, reading, cancelPendingFollow])`,
        replace: `  const navigateToTurn = useCallback<ChatNavigation['navigateToTurn']>(item => {
    releaseOpeningRestore()
    navigation.navigateToTurn(item)
  }, [navigation, releaseOpeningRestore])

  const loadEarlier = useCallback(() => {
    releaseOpeningRestore()
    navigation.loadEarlier()
  }, [navigation, releaseOpeningRestore])

  const returnToBottom = useCallback(() => {
    releaseOpeningRestore()
    cancelPendingFollow()
    navigation.cancel()
    reading.followTail()
  }, [navigation, reading, cancelPendingFollow, releaseOpeningRestore])`,
      }),
      Object.freeze({
        expect: '    navigateToTurn: navigation.navigateToTurn,\n    loadEarlier: navigation.loadEarlier,',
        replace: '    navigateToTurn,\n    loadEarlier,',
      }),
      Object.freeze({
        expect: "import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'",
        replace:
          "import { Component, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'",
      }),
      Object.freeze({
        expect: 'interface ChatScrollState extends ChatReadingState {',
        replace: `type RestorePrepend = () => void

interface PrependAnchorProps {
  readonly sessionId: ChatViewSlotProps['sessionId']
  readonly firstSeq: ChatScrollInput['firstSeq']
  readonly beforePrepend: () => RestorePrepend | null
  readonly windowLayout?: object | undefined
  readonly beforeWindowReflow?: () => RestorePrepend | null
  readonly children: ReactNode
}

/** A pre-mutation capture and a post-mutation restore in one React commit. */
export class ChatPrependAnchor extends Component<PrependAnchorProps> {
  override getSnapshotBeforeUpdate(previous: PrependAnchorProps): RestorePrepend | null {
    if (this.props.sessionId !== previous.sessionId) return null
    const next = this.props.firstSeq
    if (next !== null && previous.firstSeq !== null && next < previous.firstSeq) return this.props.beforePrepend()
    return this.props.windowLayout !== previous.windowLayout ? this.props.beforeWindowReflow?.() ?? null : null
  }

  override componentDidUpdate(_previous: PrependAnchorProps, _state: unknown, restore: RestorePrepend | null): void {
    restore?.()
  }

  override render(): ReactNode { return this.props.children }
}

interface ChatScrollState extends ChatReadingState {
  readonly beforePrepend: PrependAnchorProps['beforePrepend']
  readonly beforeWindowReflow: () => RestorePrepend | null
  readonly beforeMarkdownCommit: (element: HTMLElement) => RestorePrepend
  readonly bindTranscriptMaterializer: ReturnType<typeof useChatViewport>['viewport']['bindTranscriptMaterializer']
  readonly transcriptMotionActive: () => boolean
  readonly transcriptWindowCommitted: () => void
  readonly locateTranscriptMatch: (key: string) => () => void`,
      }),
      Object.freeze({
        expect: '      intent: () => { cancelPendingFollow(); reading.interruptFollow() },',
        replace: `      intent: (event) => {
        if (!content.current.input.isOpen && !content.current.opened) return
        if (event.historyInput === 'edge') navigation.readerHistoryDirection(-1)
        reading.beginReaderScroll(event, (moved, direction) => {
          if (moved) {
            if (event.historyInput !== undefined && direction !== undefined) navigation.readerHistoryDirection(direction)
            cancelPendingFollow()
            releaseOpeningRestore()
          } else processContent()
        })
      },`,
      }),
      Object.freeze({
        expect: `    const tipChanged = previous === null || current.isOpen !== previous.isOpen
      || current.firstSeq !== previous.firstSeq || current.lastKey !== previous.lastKey
      || current.order.length !== previous.order.length || current.running !== previous.running
      || current.steeringId !== previous.steeringId || current.submissionId !== previous.submissionId
    if (tipChanged && reading.followingTail) {
      navigation.cancel()
      if (current.deferCompletedTurns && reading.followInputFold(false)) return
      reading.followTail()`,
        replace: `    // The closing footer can hide a still-mounted RunningStatus before running clears.
    let mayClamp = previous !== null && (
      (previous.running && !current.running) || (current.lastIsTurnTail && current.lastKey !== previous.lastKey)
    )
    const previousEchoes = previous?.pendingInputs
    if (!mayClamp && previousEchoes !== undefined && previousEchoes.length > 0 && previousEchoes !== current.pendingInputs) {
      mayClamp = current.pendingInputs.length < previousEchoes.length
      if (!mayClamp) {
        const keyOf = (input: ChatFlowSlotProps['pendingInputs'][number]) => 'requestId' in input ? input.requestId : input.id
        const visibleKeys = new Set(current.pendingInputs.map(keyOf))
        mayClamp = previousEchoes.some(input => !visibleKeys.has(keyOf(input)))
      }
    }
    const tailChanged = mayClamp || previous === null || current.isOpen !== previous.isOpen
      || current.lastKey !== previous.lastKey || current.running !== previous.running
      || current.steeringId !== previous.steeringId || current.submissionId !== previous.submissionId
    const historyChanged = previous !== null
      && (current.firstSeq !== previous.firstSeq || current.order.length !== previous.order.length)
    if ((tailChanged || historyChanged) && reading.followingTail) {
      navigation.cancel()
      if (current.deferCompletedTurns && reading.followInputFold(false)) return
      // A staged prepend changes the head, so the size observer already owns the tail landing.
      const stagedPrepend = !tailChanged && previous !== null && (current.historyStaged || previous.historyStaged)
        && current.firstSeq !== null && previous.firstSeq !== null && current.firstSeq < previous.firstSeq
      if (!stagedPrepend) reading.scheduleTailFollow(mayClamp)`,
      }),
      Object.freeze({
        expect: '  return {\n    listRef, columnRef, ...state, busyTurn, motion: viewport.motion,',
        replace: `  const pendingTranscriptMatch = useRef<((afterPaint: boolean) => void) | null>(null)
  const locateTranscriptMatch = useCallback((key: string): (() => void) => {
    const session = content.current.input.sessionId
    const opening = new WeakSet<Element>()
    let cancel: (() => void) | undefined
    const deadline = performance.now() + 1000
    const clear = (): void => {
      if (pendingTranscriptMatch.current === land) pendingTranscriptMatch.current = null
      cancel?.()
    }
    const land = (afterPaint: boolean): void => {
      if (content.current.input.sessionId !== session || performance.now() >= deadline) { clear(); return }
      if (afterPaint) cancel = undefined
      const landing = viewport.scrollToTranscriptMatch(key, opening, afterPaint)
      if (landing === null) {
        cancel ??= afterNextPaint(() => land(true), { requireFrame: true })
        return
      }
      clear()
      reading.acceptNavigation(landing)
    }
    releaseOpeningRestore()
    cancelPendingFollow()
    navigation.cancel()
    reading.pauseFollowing()
    pendingTranscriptMatch.current = land
    cancel = afterNextPaint(() => land(true), { requireFrame: true })
    return clear
  }, [cancelPendingFollow, navigation, reading, releaseOpeningRestore, viewport])

  const anchorCommit = useRef<{
    snapshot: ReturnType<typeof viewport.captureReaderPrepend>
    affected: boolean
  } | null>(null)
  const beforePrepend = useCallback((changed?: Element, visibleOnly = false): RestorePrepend | null => {
    if (!reading.readerPrependNeedsAnchor) return null
    // React reads every snapshot before mutating, then delivers all commit callbacks.
    const commit = anchorCommit.current ??= { snapshot: viewport.captureReaderPrepend(visibleOnly), affected: false }
    commit.affected ||= commit.snapshot?.affects(changed) === true
    return () => {
      if (anchorCommit.current !== commit) return
      anchorCommit.current = null
      if (!commit.affected) return
      const result = commit.snapshot?.restore()
      if (result != null) reading.acceptReaderPrepend(result.landing, result.previousTop)
    }
  }, [reading, viewport])

  const beforeWindowReflow = useCallback((): RestorePrepend | null => {
    if (content.current.opened && reading.followingTail) {
      const measured = viewport.readScroll()?.metrics
      if (measured !== undefined && Math.abs(measured.floor - measured.top) <= 1) {
        return () => { if (reading.followingTail) reading.followTail() }
      }
    }
    return beforePrepend(undefined, true)
  }, [beforePrepend, reading, viewport])
  const transcriptWindowCommitted = useCallback(() => {
    viewport.invalidate()
    if (!content.current.opened) restoreOpening()
    else {
      navigation.reconcile()
      reading.refreshActiveTurn()
    }
    pendingTranscriptMatch.current?.(false)
  }, [navigation, reading, restoreOpening, viewport])

  const beforeMarkdownCommit = useCallback((element: HTMLElement): RestorePrepend => {
    const restore = beforePrepend(element)
    return () => {
      restore?.()
      if (!content.current.opened) processContent()
    }
  }, [beforePrepend, processContent])

  return {
    listRef, columnRef, ...state, busyTurn, motion: viewport.motion, beforePrepend, beforeWindowReflow, beforeMarkdownCommit,
    bindTranscriptMaterializer: viewport.bindTranscriptMaterializer, transcriptMotionActive: viewport.motion.active, transcriptWindowCommitted,
    locateTranscriptMatch,`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-api-session-controller/src/client/transport.ts',
      'packages/api/session-controller/src/client/transport.ts',
    ]),
    vendorFile: 'dsh-api-session-controller/src/client/transport.ts',
    reason:
      'ADMITTED (2026-12-01 maintainer ruling: passive one-message probe). The Chamber journal watchdog compares the opening cursor with the applied window and uses the assistant revision and attempt identity when the cursor is unchanged. Reusing the normal history window made two quiet sessions receive six full opening snapshots (2,578,938 UTF-16 code units) while the Swift window was hidden for 328 seconds. In a paired Swift WKWebView test, one-message probes kept cursor 435 and assistant revision 0 while reducing a snapshot from 429,815 to 24,485 code units. Use a passive one-message follow so a progress check cannot promote a prepared agent. Full follow, pagination and recovery retain their own requests. A large final message or assistant stream still contributes to the probe. Supply the address to the journal so an idle remote recent view can wait for demand before starting a probe.',
    noRetireForm:
      'Retire the continuity read and probe overrides independently when upstream keeps the published history across reconnects and exposes bounded cursor and assistant-attempt evidence.',
    edits: Object.freeze([
      Object.freeze({
        expect: '    const buffered: BufferedRecords = { records: [], hostHasMore: false }\n    super(remote, {',
        replace: `    const buffered: BufferedRecords = { records: [], hostHasMore: false }
    let appliedAssistant: { revision: number; activeAttemptId: SessionAssistantStreamFrame['attemptId'] | undefined } | undefined
    super(remote, {
      probeAddress: address,`,
      }),
      Object.freeze({
        expect:
          "      publish: (change) => {\n        if (change.type === 'replace') buffered.records = []\n        options.publish(toSessionJournalChange(change))\n      },",
        replace: `      publish: (change) => {
        if (change.type === 'replace') buffered.records = []
        options.publish(toSessionJournalChange(change))
        if (change.type === 'replace') {
          const baseline = change.page.assistantStream
          appliedAssistant = baseline === undefined ? undefined : {
            revision: baseline.revision,
            activeAttemptId: baseline.activeAttempt?.attemptId,
          }
        } else if (change.type === 'notification') {
          const { revision, type, attemptId } = change.notification
          appliedAssistant = { revision, activeAttemptId: type === 'end' ? undefined : attemptId }
        }
      },
      isProbeAhead: ({ assistantStream }) => {
        if (assistantStream === undefined || !Number.isSafeInteger(assistantStream.revision) || assistantStream.revision < 0) return false
        // Reattaching an Agent can reset its revision while the durable cursor stays put.
        // A replacement may already have ended by the time the probe arrives.
        const activeAttemptId = assistantStream.activeAttempt?.attemptId
        if (activeAttemptId !== appliedAssistant?.activeAttemptId) return true
        return appliedAssistant !== undefined && assistantStream.revision > appliedAssistant.revision
      },`,
      }),
      Object.freeze({
        expect:
          '  protected override async * follow(\n    request: ClientSessionPageRequest,\n    signal: AbortSignal,',
        replace:
          '  protected override async * follow(\n    request: ClientSessionPageRequest,\n    signal: AbortSignal,\n    passive = false,',
      }),
      Object.freeze({
        expect: '      address: this.address,\n      activate: true,\n      assistantStream: true,',
        replace: '      address: this.address,\n      activate: !passive,\n      assistantStream: true,',
      }),
      Object.freeze({
        expect: '  /** @inheritdoc */\n  protected override repairRequest(',
        replace: `  /** Read an exact predecessor cut from the Host, without consuming the client paging buffer. */
  protected override readReconnectPage(
    request: ClientSessionPageRequest,
    before: number,
    retainFrom: number,
    signal: AbortSignal,
  ): Promise<SessionJournalPage> {
    const span = before - retainFrom
    return this.readPage({ maxMessages: Math.min(request.maxMessages ?? span, span) }, before - 1, signal)
  }

  /** chamber patch: an idle probe needs the cursor and assistant revision. */
  protected override stallProbeRequest(): ClientSessionPageRequest {
    return { maxMessages: 1 }
  }

  /** @inheritdoc */
  protected override repairRequest(`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-conversation/src/client/conversation/assembler.ts',
      'packages/client/ui-conversation/src/client/conversation/assembler.ts',
    ]),
    vendorFile: 'dsh-client-ui-conversation/src/client/conversation/assembler.ts',
    reason:
      'SECOND ADMITTED CLASS: ADMITTED (2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite). Pair with the trajectory view lifetime edit in assembly.ts. Only trajectory becomes inactive on its last unsubscribe. Cached data is rebuilt by the next normal activation. The upstream comment that activation lasts for the remaining Session lifetime no longer holds for trajectory; the first frame after re-mount can still show the pre-release snapshot once.',
    noRetireForm:
      'The vendor may express target lifetimes through the assembler or binding owner. Follow the paired assembly edit group.',
    edits: Object.freeze([
      ASSEMBLER_PREFIX_EDIT,
      Object.freeze({
        expect:
          '  /**\n   * Read the latest snapshot of a registered target.\n   * @param target - registered view target.\n   * @returns target snapshot, or undefined before registration or activation.\n   */\n  snapshot(target: string): unknown {\n    return this.views.get(target)?.snapshot\n  }',
        replace:
          "  /** chamber patch: trajectory has no live owner after the last view unsubscribes. */\n  releaseTrajectoryView(): void {\n    this.activeTargets.delete('trajectory')\n  }\n\n  /**\n   * Read the latest snapshot of a registered target.\n   * @param target - registered view target.\n   * @returns target snapshot, or undefined before registration or activation.\n   */\n  snapshot(target: string): unknown {\n    return this.views.get(target)?.snapshot\n  }",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-chat/src/client/chat/searchable-hidden.ts',
      'packages/client/ui-chat/src/client/chat/searchable-hidden.ts',
    ]),
    vendorFile: 'dsh-client-ui-chat/src/client/chat/searchable-hidden.ts',
    reason:
      'SECOND ADMITTED CLASS: ADMITTED (2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite). The Swift WebKit trace for long-session navigation sampled 1546 of 2264 JavaScript stacks in this module-private commit and independently found style invalidation under Element::setAttribute. Equal-value attribute writes and absent removes now short-circuit. Preserve hidden=until-found, focus, beforematch and the transition owner.',
    noRetireForm:
      'The upstream fix can be an equivalent DOM write guard or a different ownership of the searchable fold transition. Re-derive against the pinned effect.',
    edits: Object.freeze([
      Object.freeze({
        expect:
          "      if (hidden) element.setAttribute('hidden', 'until-found')\n      else element.removeAttribute('hidden')",
        replace:
          "      // chamber patch: avoid invalidating selector dependencies for an unchanged fold.\n      if (hidden) {\n        if (element.getAttribute('hidden') !== 'until-found') element.setAttribute('hidden', 'until-found')\n      } else if (element.hasAttribute('hidden')) element.removeAttribute('hidden')",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-api-session-controller/src/client/sessions/session.ts',
      'packages/api/session-controller/src/client/sessions/session.ts',
    ]),
    vendorFile: 'dsh-api-session-controller/src/client/sessions/session.ts',
    reason:
      'SECOND ADMITTED CLASS (open-time cost): ADMITTED (2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite) applies to the 240-message cap. ADMITTED (2026-12-01 maintainer ruling: smaller first SSH or HTTP page). With 380 ms RTT and 384 Kibit/s downstream, three cold SSH opens in Swift WKWebView went from 1.93–2.12 s to 1.03–1.19 s before the first body. Recreated Sessions returning to the tail now also use the compact page, so eviction and revisit cannot enlarge the opening window simply because the Session was seen before. In paired Swift WKWebView builds at 1360×846 on two loopback SSH sources, 56 visits grew the same re-opened target from 25 to 85 rendered items on baseline. The candidate kept 25. For six cross-source row switches per build after those visits, the median maximum frame interval went from 246.5 to 113.5 ms with the sidebar layout changes included. The baseline range was 70 ms. A compact journal also reconnects with the same budget while the response covers its published prefix. In a Swift WKWebView fixture hidden for 36 seconds, this kept three resumed journals at 49 entries each with the same cursor, where the ordinary reconnect returned 157. Saved reading, explicit resync, paging and gap repair keep their ordinary budgets. One oversized message or tool result still costs its full bytes.',
    noRetireForm:
      'Retire once the vendor bounds opening and reconnect history for tail views while preserving saved reading, repair and explicit older reads.',
    edits: Object.freeze([
      Object.freeze({
        expect:
          'const HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 } }',
        replace:
          'const HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 } }\n' +
          'const chamberOpenHistory = { ...HISTORY_PAGE_OPTIONS, maxMessages: 240 }\n' +
          'const chamberFirstRemoteHistory = { maxMessages: 18, turnWindow: { minMessages: 14, minTurns: 2 } }',
      }),
      Object.freeze({
        expect:
          '      await events.open(HISTORY_PAGE_OPTIONS)\n      if (generation !== this.openGeneration || this.events !== events) return',
        replace: `      const transport = this.actx?.get('chamberTransport')
      const remote = transport === 'ssh' || transport === 'http'
      const hasSavedReadingPosition = this.actx?.get('chamberHasSavedReadingPosition') as ((sessionId: SessionId) => boolean) | undefined
      // A new Session at the tail uses the same compact budget on reconnect while its window stays compact.
      const compact = generation === 0 && remote && !hasSavedReadingPosition?.(this.sessionId)
      const tail = compact ? chamberFirstRemoteHistory : undefined
      await events.open(chamberOpenHistory, tail, tail)
      if (generation !== this.openGeneration || this.events !== events) return`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-model-selection/src/client/ModelSelect.tsx',
      'packages/client/ui-model-selection/src/client/ModelSelect.tsx',
    ]),
    vendorFile: 'dsh-client-ui-model-selection/src/client/ModelSelect.tsx',
    reason:
      'On a 380 ms RTT link the official picker held focus and stayed open for 383 ms. Project its pending value only in the picker and close on intent. In two delayed reconnects the trigger reverted to loading for over 600 ms each time. Retain the confirmed trigger while waiting, with no menu or selection. Retire when the picker closes locally and preserves its label on reconnect. The composer sizing patch needs the real model label and effort width even in compact mode. Keep one set of label markup (including plugin-provided badges) and take it out of the compact button layout, so a read never needs to expand the controls.',
    noRetireForm: 'Retire with the paired InputBar compact measurement seam.',
    edits: Object.freeze([
      ...MODEL_FEEDBACK_EDITS,
      Object.freeze({
        expect: '        className={clsx(css.trigger, showTeam && css.teamMode)}\n        style={anchorStyle}',
        replace:
          '        className={clsx(css.trigger, showTeam && css.teamMode)}\n        data-chamber-model-trigger=""\n        style={anchorStyle}',
      }),
      Object.freeze({
        expect: '        <span className={css.triggerIcon}>\n          {showTeam',
        replace: '        <span className={css.triggerIcon} data-chamber-model-glyph="">\n          {showTeam',
      }),
      Object.freeze({
        expect: `        <span className={css.triggerLabel}>
          {currentChoice === undefined ? modelLabel : renderModelLabel(currentChoice.group.provider, currentChoice.model, 'trigger', true)}
        </span>
        {showTeam && <span className={css.teamIcon}>{renderSlot('conversation.input.model.teamIcon', { size: 14 })}</span>}
        {effortLabel !== undefined && <span className={css.triggerCaption}>{effortLabel}</span>}`,
        replace: `        <span data-chamber-model-labels="">
          <span className={css.triggerLabel}>
            {triggerChoice === undefined ? modelLabel : renderModelLabel(triggerChoice.provider, triggerChoice.model, 'trigger', true)}
          </span>
          {showTeam && <span className={css.teamIcon}>{renderSlot('conversation.input.model.teamIcon', { size: 14 })}</span>}
          {triggerEffort !== undefined && <span className={css.triggerCaption}>{triggerEffort}</span>}
        </span>`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx',
      'packages/client/ui-conversation/src/client/skeleton/InputBar.tsx',
    ]),
    vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx',
    reason:
      'Permit typing the next plain draft without unlocking the submission machine. Retire with the official next-draft support. N-ctx input activity lifetime: a source switch hides the old composer without unmounting it or firing document visibilitychange. Mount its input activity only while the owning source is painted so the voice plugin releases active capture and invalidates pending permission grants on unmount. Standalone composers retain upstream behavior. A WKWebView cold-history trace on two SSH sources measured a 26 ms control-row read immediately after expanding the live model button inside the observer. Same-Mac paired cold opens over shaped SSH (three per arm, design 09 §3.6) reduced the largest control-row call from 85–99 ms to below 1 ms in the controlled inactive WKWebView and from 28.6–30.1 ms to 0–0.1 ms in Chromium. Read the model label outside compact flex layout and defer the row mutation to a separate animation frame.',
    noRetireForm:
      'Retire the activity group once upstream exposes the composer activity lifetime when a mounted view leaves the visible surface. Retire the sizing group and its paired ModelSelect seam once upstream can measure the expanded demand without expanding the live controls.',
    edits: Object.freeze([
      ...NEXT_DRAFT_EDITS,
      Object.freeze({
        expect: "import { observeControlRow } from './control-row-layout.ts'",
        replace:
          "import { observeControlRow } from '@dsh-chamber/renderer/composer-control-layout'\nimport { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'",
      }),
      Object.freeze({
        expect: '  const rowRef = useRef<HTMLDivElement | null>(null)',
        replace: `  const rowRef = useRef<HTMLDivElement | null>(null)
  const [activityVisible, setActivityVisible] = useState(true)
  useLayoutEffect(function observeComposerSource() {
    const sourceId = rowRef.current?.closest<HTMLElement>('[data-instance]')?.dataset.instance
    if (sourceId === undefined) return
    const sync = () => {
      const paintedSource = getPaintedSource()
      setActivityVisible(paintedSource === undefined || paintedSource === sourceId)
    }
    sync()
    return subscribePaintedSource(sync)
  }, [])`,
      }),
      Object.freeze({
        expect:
          '            {input === undefined || sessionId === undefined ? null : <div className={activity ? css.activityExpanded : css.activity}>',
        replace:
          '            {!activityVisible || input === undefined || sessionId === undefined ? null : <div className={activity ? css.activityExpanded : css.activity}>',
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-shortcuts/src/client/native.ts',
      'packages/client/shortcuts/src/client/native.ts',
    ]),
    vendorFile: 'dsh-client-shortcuts/src/client/native.ts',
    reason:
      'Swift delivers the original WebKit key during capture. Only the active shortcut registry knows whether the event must be consumed.',
    noRetireForm:
      'Retire when upstream native keyboard input supports synchronous consumption of the originating document event.',
    edits: Object.freeze([
      Object.freeze({
        expect: '    reset?.()',
        replace:
          "    const consume = input.kind === 'keyboard' ? (input as { chamberConsumeDocumentKey?: () => void }).chamberConsumeDocumentKey : undefined\n    // Unmatched WebKit keys still bubble to the fixed sequence handler (double Escape).\n    if (consume === undefined) reset?.()",
      }),
      Object.freeze({
        expect: '      registry.dispatch({ ...input, composing: false, defaultPrevented: false }, context, () => {})',
        replace:
          '      registry.dispatch({ ...input, composing: false, defaultPrevented: false }, context, () => {\n        if (consume !== undefined) { reset?.(); consume() }\n      })',
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-shortcuts/src/client/index.ts',
      'packages/client/shortcuts/src/client/index.ts',
    ]),
    vendorFile: 'dsh-client-shortcuts/src/client/index.ts',
    reason:
      'N-ctx keyboard ownership: hidden shells have their own command registries. Bind window and native input only while their source is painted. Switching sources resets native and DOM sequence state.',
    noRetireForm: 'Retire once the upstream shortcut service accepts an active-surface owner for native and DOM input.',
    edits: Object.freeze([
      Object.freeze({
        expect: "import { installNativeKeyboard } from './native.ts'",
        replace:
          "import { installNativeKeyboard } from './native.ts'\nimport { bindPaintedSource, getPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'",
      }),
      Object.freeze({
        expect: '  private readonly registry: ShortcutRegistry',
        replace:
          '  private readonly registry: ShortcutRegistry\n  private readonly chamberSource: string | undefined\n  private chamberSync = 0\n  private static readonly chamberReaders = new Set<ShortcutsService>()',
      }),
      Object.freeze({
        expect:
          '      const off = this.adapter?.subscribe(publish)\n      return () => { this.active = false; off?.(); web?.dispose() }',
        replace: `      // Preferences belong to the window. A settings-only boot needs the last
      // accepted revision even if no new preferences event follows its mount.
      const readers = ShortcutsService.chamberReaders
      if (this.runtime === 'desktop') {
        this.connected = true
        for (const reader of readers) {
          const snapshot = reader.config.getSnapshot()
          if (snapshot.status !== 'loading') publish(snapshot)
        }
        readers.add(this)
      }
      const off = this.adapter?.subscribe(publish)
      return () => { this.active = false; readers.delete(this); off?.(); web?.dispose() }`,
      }),
      Object.freeze({
        expect: '    this.keyboard = keyboard',
        replace:
          '    this.chamberSource = (ctx as { chamberInstanceId?: string }).chamberInstanceId\n    this.keyboard = keyboard',
      }),
      Object.freeze({
        expect:
          "    if (keyboard !== undefined) ctx.effect(() => installNativeKeyboard(window, keyboard, this.registry,\n      () => this.config.getSnapshot(), () => { this.fixedInput({ type: 'reset' }) }), 'shortcuts: native keyboard')\n",
        replace:
          "    if (keyboard !== undefined) ctx.effect(() => bindPaintedSource(this.chamberSource, () => installNativeKeyboard(\n      window, keyboard, this.registry, () => this.config.getSnapshot(),\n      () => { this.fixedInput({ type: 'reset' }) })), 'shortcuts: native keyboard')\n",
      }),
      Object.freeze({
        expect:
          "    this.syncDefinitions()\n    ctx.effect(() => {\n      const off = installKeyboard(window, this.registry, (input) => { this.fixedInput(input) },\n        keyboard !== undefined && (this.platform === 'macos' || this.platform === 'windows'))\n      return () => { off(); this.fixedListeners.clear() }\n    }, 'shortcuts: keyboard')",
        replace:
          "    if (this.runtime !== 'desktop') this.syncDefinitions()\n    ctx.effect((): (() => void) => {\n      const release = bindPaintedSource(this.chamberSource, () => {\n        if (this.runtime === 'desktop') this.syncDefinitions()\n        const off = installKeyboard(window, this.registry, (input) => { this.fixedInput(input) },\n          keyboard !== undefined && (this.platform === 'macos' || this.platform === 'windows'))\n        return () => {\n          off()\n          this.fixedInput({ type: 'reset' })\n          if (this.runtime !== 'desktop') return\n          this.chamberSync++\n          const owner = getPaintedSource()\n          if (owner === undefined || owner === this.chamberSource) void this.adapter?.get([]).catch(() => {})\n        }\n      })\n      return () => { release(); this.fixedListeners.clear() }\n    }, 'shortcuts: painted keyboard owner')",
      }),
      Object.freeze({
        expect: '    if (!this.active) return\n    if (this.adapter === undefined) { this.failRead(); return }',
        replace: `    if (!this.active) return
    if (this.runtime === 'desktop' && this.chamberSource !== undefined && this.chamberSource !== getPaintedSource()) return
    const generation = ++this.chamberSync
    const readers = this.runtime === 'desktop' ? ShortcutsService.chamberReaders : [this]
    const fail = (): void => {
      if (generation !== this.chamberSync || !this.active) return
      for (const reader of readers) reader.failRead()
    }
    if (this.adapter === undefined) { fail(); return }`,
      }),
      Object.freeze({
        expect:
          '      this.connected = true\n      if (this.active && snapshot.sequence >= this.config.getSnapshot().sequence) this.registry.configure(snapshot)\n    }, () => { this.failRead() })',
        replace: `      if (generation !== this.chamberSync || !this.active) return
      this.connected = true
      for (const reader of readers) {
        if (snapshot.sequence >= reader.config.getSnapshot().sequence) reader.registry.configure(snapshot)
      }
    }, fail)`,
      }),
      Object.freeze({
        expect: '    const off = this.registry.register(command)',
        replace:
          "    const source = this.chamberSource\n    const candidate: typeof command = source === undefined || command.id !== 'workspace.openLocal' ? command : {\n      ...command,\n      resolve: context => {\n        if (context.modal !== null && !command.modals.includes(context.modal)) return { status: 'pass' }\n        const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-chamber-open-in-shortcut]'))\n          .find(element => element.dataset.chamberOpenInShortcut === source && !element.disabled\n            && element.closest('[data-instance]')?.getAttribute('data-instance') === source\n            && element.closest('[inert]') === null && element.getClientRects().length > 0)\n        if (button === undefined) return { status: 'pass' }\n        return { status: 'handled', run: () => { button.click() } }\n      },\n    }\n    const off = this.registry.register(candidate)",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx',
      'packages/client/ui-chat/src/client/chat/ReasoningRow.tsx',
    ]),
    vendorFile: 'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx',
    reason:
      'SECOND ADMITTED CLASS (measured shell frame cost) - ADMITTED (2026-11-29 maintainer ruling: the candidate rides the release). Reuse the scan on a verified append while publishing its summary on that render. Rewrites rescan from the beginning, and settled rows use the upstream first line.',
    noRetireForm:
      'Retire once upstream bounds streaming summary work while preserving append, rewrite and settle semantics.',
    edits: Object.freeze([
      Object.freeze({
        expect: "import { memo, useMemo } from 'react'",
        replace: "import { memo, useMemo, useRef } from 'react'",
      }),
      Object.freeze({
        expect:
          "function latestCompletedParagraphFirstLine(text: string): string {\n  let summary = ''\n  let paragraphStart = 0\n  const separator = /\\r?\\n(?:[\\t ]*\\r?\\n)+/g\n  while (true) {\n    const nextParagraph = separator.exec(text)\n    const paragraphEnd = nextParagraph === null ? text.length\n      : nextParagraph.index + nextParagraph[0].indexOf('\\n')\n    const newline = text.indexOf('\\n', paragraphStart)\n    if (newline !== -1 && newline <= paragraphEnd) {\n      const candidate = text.slice(paragraphStart, newline).trim()\n      if (candidate !== '') summary = candidate\n    }\n    if (nextParagraph === null) return summary\n    paragraphStart = nextParagraph.index + nextParagraph[0].length\n  }\n}\n\n",
        replace:
          "interface ReasoningSummary {\n  text: string\n  start: number\n  first: boolean\n  value: string\n}\n\n/** Continue scanning complete lines when the transcript grows by append. */\nfunction scanReasoningSummary(text: string, previous?: ReasoningSummary): ReasoningSummary {\n  const prior = previous !== undefined && text.startsWith(previous.text) ? previous : undefined\n  let start = prior?.start ?? 0\n  let first = prior?.first ?? true\n  let value = prior?.value ?? ''\n  for (let newline = text.indexOf('\\n', prior?.text.length ?? 0);\n    newline !== -1; newline = text.indexOf('\\n', start)) {\n    const line = text.slice(start, newline)\n    if (first) {\n      const candidate = line.trim()\n      if (candidate !== '') value = candidate\n    }\n    // The upstream separator needs two line breaks; a blank first line alone is not a separator.\n    first = start > 0 && /^[\\t ]*\\r?$/.test(line)\n    start = newline + 1\n  }\n  return { text, start, first, value }\n}\n\n",
      }),
      Object.freeze({
        expect: '  const summaryText = running ? latestCompletedParagraphFirstLine(text) : firstLine(text)',
        replace: `  const summaryScan = useRef<ReasoningSummary | undefined>(undefined)
  const summaryText = (() => {
    if (!running) {
      summaryScan.current = undefined
      return firstLine(text)
    }
    const previous = summaryScan.current
    if (previous?.text === text) return previous.value
    const scanned = scanReasoningSummary(text, previous)
    summaryScan.current = scanned
    return scanned.value
  })()`,
      }),
    ]),
  }),
  THEME_PRESENTER_PATCH,
  ...TRANSCRIPT_PATCHES,
])
