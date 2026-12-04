/* Exact pinned edits for session opening, scrolling and transcript publication.
 * The owning registry retains the admission reasons for edit groups in existing files.
 */

export const COMPOSER_OPENING_EDITS = Object.freeze([
  Object.freeze({
    expect: `    let width: number | undefined
    seatObserver.current = new ResizeObserver(() => {
      scroller.style.setProperty('--dsh-composer-height', \`\${seat.offsetHeight}px\`)
      scroller.style.setProperty(
        '--dsh-conversation-viewport-height',
        \`\${scroller.clientHeight}px\`,
      )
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
      // Read a single layout before updating any of the inherited properties.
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
    expect: "  private readonly targetSources = new Map<string, ObservableSnapshot<unknown>>()",
    replace: "  private readonly targetSources = new Map<string, ObservableSnapshot<unknown>>()\n  private trajectorySubscribers = 0",
  }),
  Object.freeze({
    expect: "          const unsubscribe = this.snapshot.subscribe(listener)\n          this.activate(target)\n          return unsubscribe",
    replace: "          const unsubscribe = this.snapshot.subscribe(listener)\n          try {\n            this.activate(target)\n          } catch (error) {\n            unsubscribe()\n            throw error\n          }\n          if (target !== 'trajectory') return unsubscribe\n          this.trajectorySubscribers += 1\n          let released = false\n          return () => {\n            if (released) return\n            released = true\n            unsubscribe()\n            this.trajectorySubscribers -= 1\n            // chamber patch: a closed trajectory seat no longer builds full history on each flush.\n            if (this.trajectorySubscribers === 0) this.assembler.releaseTrajectoryView()\n          }",
  }),
])

export const STREAM_PUBLICATION_EDITS = Object.freeze([
  Object.freeze({
    expect: '  private frame: number | undefined',
    replace: '  private frame: number | undefined\n'
      + '  /** chamber patch: slice-scheduler timestamps in ms (monotonic clock). */\n'
      + '  private lastFlushAt = 0\n'
      + '  private lastPublishAt = 0',
  }),
  Object.freeze({
    expect: '      if (this.frame !== undefined) return\n'
      + '      // Cross three paint opportunities before publishing high-frequency stream updates.\n'
      + '      this.frame = requestAnimationFrame(() => {\n'
      + '        this.frame = requestAnimationFrame(() => {\n'
      + '          this.frame = requestAnimationFrame(() => {\n'
      + '            this.frame = undefined\n'
      + '            this.flush()\n'
      + '          })\n'
      + '        })\n'
      + '      })\n'
      + '      return',
    replace: '      if (this.frame !== undefined) return\n'
      + '      // chamber patch: quiet streams keep the upstream three-paint wait; saturated\n'
      + '      // streams coalesce into a fixed 80 ms slice, re-checked each frame and\n'
      + '      // flushed on the first frame at/after the boundary (vendor-patches.mjs\n'
      + '      // reason). The immediate publication still bypasses this branch entirely.\n'
      + '      const now = performance.now()\n'
      + '      const saturated = now - this.lastPublishAt < 40\n'
      + '      this.lastPublishAt = now\n'
      + '      if (saturated && now - this.lastFlushAt < 80) {\n'
      + '        this.frame = requestAnimationFrame(() => {\n'
      + '          this.frame = undefined\n'
      + "          this.publish('animation-frame')\n"
      + '        })\n'
      + '        return\n'
      + '      }\n'
      + '      if (saturated) {\n'
      + '        this.frame = requestAnimationFrame(() => {\n'
      + '          this.frame = undefined\n'
      + '          this.flush()\n'
      + '        })\n'
      + '        return\n'
      + '      }\n'
      + '      this.frame = requestAnimationFrame(() => {\n'
      + '        this.frame = requestAnimationFrame(() => {\n'
      + '          this.frame = requestAnimationFrame(() => {\n'
      + '            this.frame = undefined\n'
      + '            this.flush()\n'
      + '          })\n'
      + '        })\n'
      + '      })\n'
      + '      return',
  }),
  Object.freeze({
    // rc.2 refactor: flush() now delegates to publishing()/publishSnapshot()
    // (assistant-turn publication error recovery). The scheduler timestamp
    // stays at the flush ENTRY, not in publishing(): publishing() also serves
    // activate(), and stamping there would reset the slice clock on target
    // activation, a behavior the pre-refactor flush() did not have.
    expect: '  private flush(): void {\n'
      + '    this.publishing(() => this.assembler.flush())\n'
      + '  }',
    replace: '  private flush(): void {\n'
      + '    // chamber patch: the slice scheduler measures from the last flush.\n'
      + '    this.lastFlushAt = performance.now()\n'
      + '    this.publishing(() => this.assembler.flush())\n'
      + '  }',
  }),
])

export const STAGED_HISTORY_EDITS = Object.freeze([
  Object.freeze({
    expect: '    private readonly retained: ObservableSnapshot<boolean>,',
    replace: `    private readonly retained: ObservableSnapshot<boolean>,
    private readonly scheduleHistoryFill?: (run: () => void) => () => void,`,
  }),
  Object.freeze({
    expect: '      this.retainedConversation(owner),',
    replace: `      this.retainedConversation(owner),
      owner.ctx.get('chamberScheduleHistoryFill') as ((run: () => void) => () => void) | undefined,`,
  }),
  Object.freeze({
    expect: 'class BoundConversation implements ConversationBinding {',
    replace: `declare module '../contract/snapshot.ts' {
  interface ConversationSnapshot {
    readonly chamberStagedHistory?: boolean
  }
}

class BoundConversation implements ConversationBinding {`,
  }),
  Object.freeze({
    expect: `    if (changed) this.snapshot.set(this.currentSnapshot())
    this.openTurn.set(this.assembler.openTurn())`,
    replace: `    if (changed || this.snapshot.getSnapshot().chamberStagedHistory !== (this.staged !== null)) {
      this.snapshot.set(this.currentSnapshot())
    }
    this.openTurn.set(this.assembler.openTurn())`,
  }),
  Object.freeze({
    expect: `      activeTargets: this.assembler.activityTargets(),
    }`,
    replace: `      activeTargets: this.assembler.activityTargets(),
      chamberStagedHistory: this.staged !== null,
    }`,
  }),
  Object.freeze({
    expect: `  private folded = false`,
    replace: `  private folded = false
  /** chamber patch: staged window fill state (open-time fold cost). */
  private staged: { entries: SessionEventWindow['entries']; end: number; settled?: SessionEventWindow } | null = null
  private stagedHasMore = false
  private stagedTimer: ReturnType<typeof setTimeout> | undefined
  private cancelHistoryFill: (() => void) | undefined
  private stagedFrame: number | undefined`,
  }),
  Object.freeze({
    expect: `    this.disposeFeed = this.feed.subscribe(() => {
      if (this.following) this.accept(this.feed.getSnapshot())
    })
    this.foldWindow()`,
    replace: `    let hasHistory = this.feed.getSnapshot().entries.length > 0
    this.disposeFeed = this.feed.subscribe(() => {
      if (!this.following) return
      const window = this.feed.getSnapshot()
      const opening = !hasHistory
      hasHistory ||= window.entries.length > 0
      this.accept(window, opening)
    })
    this.foldWindow(true)`,
  }),
  Object.freeze({
    expect: '  private foldWindow(): void {',
    replace: '  private foldWindow(opening: boolean): void {',
  }),
  Object.freeze({
    expect: `  private accept(window: SessionEventWindow): void {
    if (!this.folded) {
      this.foldWindow()`,
    replace: `  private accept(window: SessionEventWindow, opening: boolean): void {
    if (!this.folded) {
      this.foldWindow(opening)`,
  }),
  Object.freeze({
    expect: '      this.replace(window)',
    replace: '      this.replace(window, opening)',
  }),
  Object.freeze({
    expect: `    const window = this.feed.getSnapshot()
    this.folded = false
    this.cancelFrame()
    this.publishing(() => {
      this.assembler.rebuildRegistry(window.entries, window.hasMore)
      this.revision = window.revision
      this.folded = true
      return this.assembler.flush()
    })
  }`,
    replace: `    const loaded = this.feed.getSnapshot()
    this.folded = false
    this.cancelFrame()
    this.cancelStaged()
    // chamber patch: staged window (open-time fold cost). Fold the tail first so
    // the first paint and the composer never wait for the whole window parse; the
    // older steps follow in separate tasks after a paint opportunity. Kill switch:
    // globalThis.__dshChamberStagedWindow = false (sampled per fold and per chunk).
    const plan = opening && this.stagedEnabled() ? this.stagedPlan(loaded.entries) : null
    if (plan === null) {
      this.foldFullWindow()
      return
    }
    this.startStaged(loaded.entries, plan, loaded.hasMore)
    try {
      this.publishing(() => {
        this.assembler.rebuildRegistry(loaded.entries.slice(plan), true)
        this.revision = loaded.revision
        this.folded = true
        return this.assembler.flush()
      })
    } catch (error) {
      this.recoverFullWindow(error)
    }
  }
  /** chamber patch: fold the complete window once (the upstream shape). */
  private foldFullWindow(): void {
    const loaded = this.feed.getSnapshot()
    this.publishing(() => {
      this.assembler.rebuildRegistry(loaded.entries, loaded.hasMore)
      this.revision = loaded.revision
      this.folded = true
      return this.assembler.flush()
    })
  }
  /** chamber patch: a staged cut failed; restore the complete window, then rethrow the original failure. */
  private recoverFullWindow(error: unknown): never {
    this.cancelStaged()
    this.folded = false
    try {
      this.foldFullWindow()
    } catch (fallback) {
      if (error instanceof Error) (error as { cause?: unknown }).cause = fallback
    }
    throw error
  }
  /** chamber patch: staged-window kill switch. */
  private stagedEnabled(): boolean {
    return (globalThis as { __dshChamberStagedWindow?: boolean }).__dshChamberStagedWindow !== false
  }
  /** chamber patch: rendered text characters of one entry (O(parts)). */
  private stagedEntryChars(entry: SessionEventWindow['entries'][number]): number {
    const event: { type?: string, data?: unknown } = entry.event
    const data = event.data
    if (data === null || typeof data !== 'object') return 0
    const record: { message?: unknown, content?: unknown } = data
    const message = record.message
    const content = event.type === 'assistant/message' && message !== null && typeof message === 'object'
      ? (message as { content?: unknown }).content
      : record.content
    if (!Array.isArray(content)) return 0
    let length = 0
    for (const part of content) {
      if (part === null || typeof part !== 'object' || !('text' in part)) continue
      if (typeof part.text === 'string') length += part.text.length
    }
    return length
  }
  /** Find just the initial tail. Older payloads stay untouched until their scheduled fill. */
  private stagedPlan(entries: SessionEventWindow['entries']): number | null {
    let steps = 0
    let chars = 0
    let tail: number | null = null
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!
      if (tail === null) chars += this.stagedEntryChars(entry)
      if (entry.event.type !== 'step/start') continue
      steps += 1
      if (tail !== null && steps >= 4) return tail
      if (tail === null && steps >= 2 && chars >= 16000) tail = index
    }
    return null
  }
  private stagedChunkStart(entries: SessionEventWindow['entries'], end: number): number {
    let chars = 0
    for (let index = end - 1; index >= 0; index--) {
      const entry = entries[index]!
      if (entry.event.type === 'step/start' && chars >= 20000) return index
      chars += this.stagedEntryChars(entry)
    }
    return 0
  }
  /** chamber patch: publish staged chunks one task at a time, newest first. */
  private startStaged(entries: SessionEventWindow['entries'], end: number, hasMore: boolean): void {
    this.staged = { entries, end }
    this.stagedHasMore = hasMore
    this.scheduleStagedStep()
  }
  private scheduleStagedStep(): void {
    const batch = this.staged
    if (this.stagedTimer !== undefined || this.cancelHistoryFill !== undefined || batch === null) return
    const run = (): void => {
      if (this.staged !== batch) return
      this.cancelStagedSchedule()
      this.stepStaged()
    }
    if (this.scheduleHistoryFill !== undefined) {
      this.cancelHistoryFill = this.scheduleHistoryFill(run)
      return
    }
    if (typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function') {
      this.stagedTimer = setTimeout(run, 0)
      return
    }
    // Each older publication leaves room for already queued input and the current paint.
    // WebKit can suspend rAF for a hidden window, so keep bounded progress there.
    this.stagedTimer = setTimeout(run, 80)
    this.stagedFrame = requestAnimationFrame(() => {
      if (this.staged !== batch) return
      this.stagedFrame = undefined
      clearTimeout(this.stagedTimer)
      this.stagedTimer = setTimeout(run, 0)
    })
  }
  private stepStaged(): void {
    const staged = this.staged
    if (staged === null) return
    if (!this.stagedEnabled()) {
      this.cancelStaged()
      this.folded = false
      this.foldFullWindow()
      return
    }
    if (!this.following || !this.folded) {
      this.staged = null
      return
    }
    let { entries, end } = staged
    if (staged.settled !== undefined) {
      // A settlement can remove transient rows from the not-yet-presented prefix.
      // Resume from the newest authoritative window, strictly before our last cut.
      const before = entries[end]!.event.seq
      entries = staged.settled.entries
      let low = 0
      let high = entries.length
      while (low < high) {
        const mid = low + Math.floor((high - low) / 2)
        if (entries[mid]!.event.seq < before) low = mid + 1
        else high = mid
      }
      end = low
    }
    const start = this.stagedChunkStart(entries, end)
    const last = start === 0
    this.staged = last ? null : { entries, end: start }
    try {
      this.publishStagedWindow(this.assembler.prepend(entries.slice(start, end), last ? this.stagedHasMore : true))
    } catch (error) {
      this.recoverFullWindow(error)
    }
    this.scheduleStagedStep()
  }
  private publishStagedWindow(publication: ConversationPublication): void {
    // A slice may contain no visible nodes and still finish the staged window.
    if (publication === 'none') this.publishSnapshot(false)
    else this.publish(publication)
  }
  private cancelStagedSchedule(): void {
    this.cancelHistoryFill?.()
    this.cancelHistoryFill = undefined
    if (this.stagedTimer !== undefined) clearTimeout(this.stagedTimer)
    if (this.stagedFrame !== undefined) cancelAnimationFrame(this.stagedFrame)
    this.stagedTimer = undefined
    this.stagedFrame = undefined
  }
  /** chamber patch: drop in-flight staging (replacement, teardown, competing prepend). */
  private cancelStaged(): void {
    this.cancelStagedSchedule()
    this.staged = null
  }`,
  }),
  // chamber patch: staged-window (open-time fold cost) - staged-replace
  Object.freeze({
    expect: "  private replace(window: SessionEventWindow): void {\n    this.revision = window.revision\n    this.publish(this.assembler.replaceWindow(window.entries, window.hasMore))\n  }",
    replace: `  private replace(window: SessionEventWindow, opening: boolean): void {
    this.cancelStaged()
    this.revision = window.revision
    // Preserve the visible window until its whole authoritative replacement is ready.
    const plan = opening && this.stagedEnabled() ? this.stagedPlan(window.entries) : null
    if (plan === null) {
      this.publishStagedWindow(this.assembler.replaceWindow(window.entries, window.hasMore))
      return
    }
    this.startStaged(window.entries, plan, window.hasMore)
    try {
      const publication = this.assembler.replaceWindow(window.entries.slice(plan), true)
      this.folded = true
      this.publishStagedWindow(publication)
    } catch (error) {
      this.recoverFullWindow(error)
    }
  }`,
  }),
  // chamber patch: staged-window (open-time fold cost) - staged-follow-cancel
  Object.freeze({
    expect: "      this.disposeFeed()\n      this.disposeFeed = () => {}\n      this.folded = false",
    replace: "      this.disposeFeed()\n      this.disposeFeed = () => {}\n      this.cancelStaged()\n      this.folded = false",
  }),
  // chamber patch: staged-window (open-time fold cost) - staged-dispose-cancel
  Object.freeze({
    expect: "  dispose(): void {\n    this.following = false",
    replace: "  dispose(): void {\n    this.cancelStaged()\n    this.following = false",
  }),
  Object.freeze({
    expect: "      case 'settle-assistant':\n        this.publish(this.assembler.settleAssistant(",
    replace: "      case 'settle-assistant':\n        if (this.staged !== null) this.staged.settled = window\n        this.publish(this.assembler.settleAssistant(",
  }),
  // chamber patch: staged-window (open-time fold cost) - staged-accept-prepend
  Object.freeze({
    expect: "      case 'prepend':\n        this.publish(this.assembler.prepend(window.change.entries, window.hasMore))\n        return",
    replace: "      case 'prepend':\n        // chamber patch: a competing older-page arrival invalidates the staged cut.\n        if (this.staged !== null) {\n          this.cancelStaged()\n          this.foldWindow(false)\n          return\n        }\n        this.publish(this.assembler.prepend(window.change.entries, window.hasMore))\n        return",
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
    expect: "  reclaimBelow(): void {\n    const elements = this.elements\n    if (elements === null || elements.spacer === null) return\n    const current = this.spacerHeight()\n    if (current === 0 || this.motion.foldActive()) return\n    const scroll = this.readScroll()\n    // Trimming the range before sampling could misclassify a reader's move as a layout clamp.\n    if (scroll === null || scroll.movedByReader) return\n    const floorWithoutSpacer = scroll.metrics.floor - current\n    this.setSpacer(Math.min(current, Math.max(0, scroll.metrics.top - floorWithoutSpacer)))\n  }",
    replace: "  reclaimBelow(measured?: ViewportMetrics): boolean {\n    const elements = this.elements\n    if (elements === null || elements.spacer === null) return false\n    const current = this.spacerHeight()\n    if (current === 0 || this.motion.foldActive()) return false\n    const scroll = measured === undefined ? this.readScroll() : {\n      metrics: measured,\n      movedByReader: Math.abs(measured.top - Math.min(this.observation.top, measured.floor)) > 0.5,\n    }\n    // Trimming the range before sampling could misclassify a reader's move as a layout clamp.\n    if (scroll === null || scroll.movedByReader) return false\n    const floorWithoutSpacer = scroll.metrics.floor - current\n    const next = Math.min(current, Math.max(0, scroll.metrics.top - floorWithoutSpacer))\n    if (Math.ceil(next) === current) return false\n    this.setSpacer(next)\n    return true\n  }",
  }),
  Object.freeze({
    expect: "    this.observation = { top: metrics.top, landing: null }\n    this.reclaimBelow()\n    const landing: ViewportLanding = {\n      metrics: follow.toBottom(this.elements.scroller, scrollMetrics(this.elements.scroller), behavior),",
    replace: "    this.observation = { top: metrics.top, landing: null }\n    // chamber patch: only a spacer write invalidates the just-read scroll metrics.\n    const landingMetrics = this.reclaimBelow(metrics) ? scrollMetrics(this.elements.scroller) : metrics\n    const landing: ViewportLanding = {\n      metrics: follow.toBottom(this.elements.scroller, landingMetrics, behavior),",
  }),
])

export const READER_SCROLL_EDITS = Object.freeze([
  Object.freeze({
    expect: `  restore(): void {
    const saved = this.store.read()
    if (saved === null) { this.followTail(); return }
    const landing = this.viewport.restore(saved)
    if (landing === null) return`,
    replace: `  restore(historyReadyOnMount = false, historyStaged = false): boolean {
    const saved = this.store.read()
    if (saved === null) {
      // A remounted view with loaded history can land after native layout and before paint.
      // Initialize the rail from its loaded turns without reading layout in the commit.
      if (historyReadyOnMount && this.viewport.requestOpeningObservation()) this.refreshActiveTurn()
      else this.followTail()
      return true
    }
    const landing = this.viewport.restore(saved, !historyStaged)
    if (landing === null) return !historyStaged`,
  }),
  Object.freeze({
    expect: `    this.refreshActiveTurn()
  }

  /**
   * Adopt a known landing without rediscovering its anchor.`,
    replace: `    this.refreshActiveTurn()
    return true
  }

  /**
   * Adopt a known landing without rediscovering its anchor.`,
  }),
  Object.freeze({
    expect: "export class ChatReading {\n  private sampleTimer: number | null = null",
    replace: "export class ChatReading {\n  private readerScrollStart: number | null = null\n  private tailFollow: { mayClamp: boolean; cancel: () => void } | undefined\n  private sampleTimer: number | null = null",
  }),
  Object.freeze({
    expect: '  setStore(store: PositionStore): void { this.store = store }',
    replace: `  setStore(store: PositionStore): void {
    if (store !== this.store) this.tailFollow?.cancel()
    this.store = store
  }`,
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
        this.tailFollow = undefined
        if (!this.pending && this.followingTail && !this.viewport.motion.foldActive()) this.followTail()
      }, 0)
    })
    this.tailFollow = {
      mayClamp,
      cancel: () => {
        cancelAnimationFrame(frame)
        if (task !== undefined) window.clearTimeout(task)
        this.tailFollow = undefined
      },
    }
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
    expect: "    this.viewport.interruptFollow(this.follow)\n  }\n\n  /** Restore the Session's semantic position",
    replace: "    this.viewport.interruptFollow(this.follow)\n  }\n\n  /** Give input ownership before the browser delivers its first scroll event. */\n  beginReaderScroll(beforeUpwardScroll?: number): void {\n    this.tailFollow?.cancel()\n    this.interruptFollow()\n    if (!this.state.initialized || this.readerScrollStart !== null) return\n    const scroll = this.viewport.readScroll()\n    if (scroll === null) return\n    this.readerScrollStart = Math.max(scroll.metrics.top, beforeUpwardScroll ?? scroll.metrics.top)\n    this.sampleTimer ??= window.setTimeout(this.flushSample, SCROLL_SAMPLE_INTERVAL_MS)\n  }\n\n  get readerPrependNeedsAnchor(): boolean {\n    return this.state.initialized && (!this.followingTail || this.readerScrollStart !== null)\n  }\n\n  /** Shift the current gesture's origin by the history insertion, then retain the reader's anchor. */\n  acceptReaderPrepend(landing: ViewportLanding, previousTop: number): void {\n    if (this.readerScrollStart !== null) this.readerScrollStart += landing.metrics.top - previousTop\n    if (!this.followingTail && landing.position !== null) this.store.save(landing.position)\n  }\n\n  /** Restore the Session's semantic position",
  }),
  Object.freeze({
    expect: "    if (this.follow.animating) return\n    if ((!scroll.movedByReader",
    replace: "    if (this.follow.animating) return\n    // A tail removal can clamp before it is measured. Input cancels that pending landing.\n    if (this.followingTail && (this.readerScrollStart !== null || this.tailFollow?.mayClamp === true)) return\n    if ((!scroll.movedByReader",
  }),
  Object.freeze({
    expect: "    this.flushSample()\n  }\n\n  /** Reconcile a layout change",
    replace: "    if (outer || this.readerScrollStart === null) this.flushSample(true)\n  }\n\n  /** Reconcile a layout change",
  }),
  Object.freeze({
    expect: "    this.sampleTimer = null\n    this.probeFrame = null",
    replace: "    this.sampleTimer = null\n    this.probeFrame = null\n    this.readerScrollStart = null",
  }),
  Object.freeze({
    expect: "  private readonly flushSample = (): void => {\n    if (!this.pending) return\n    this.cancelPending()\n    const scroll = this.viewport.readScroll()\n    if (scroll === null) return\n    const followingTail = this.follow.sample(scroll.metrics, scroll.movedByReader)",
    replace: "  private readonly flushSample = (fromScrollEnd = false): void => {\n    if (!this.pending) return\n    const scroll = this.viewport.readScroll()\n    if (scroll === null) { this.cancelPending(); return }\n    const readerMovedUp = this.readerScrollStart !== null\n      && scroll.metrics.top < Math.min(this.readerScrollStart, scroll.metrics.floor) - 0.5\n    // An earlier landing can deliver its scrollend before the new gesture moves.\n    if (fromScrollEnd && this.readerScrollStart !== null && !readerMovedUp) return\n    this.cancelPending()\n    const movedByReader = scroll.movedByReader || readerMovedUp\n    const followingTail = this.follow.sample(scroll.metrics, movedByReader) && !readerMovedUp",
  }),
  Object.freeze({
    expect: "    this.sampled?.({ position, movedByReader: scroll.movedByReader, followingTail })",
    replace: "    this.sampled?.({ position, movedByReader, followingTail })",
  }),
])

export const SCROLL_DELIVERY_EDITS = Object.freeze([
  Object.freeze({
    expect: `  restore(position: ChatScrollPosition): ViewportLanding | null {
    const row = this.anchor(position.anchorKey)
    if (row !== null) return this.align(row, position.anchorTop, null)
    const metrics = this.metrics()`,
    replace: `  restore(position: ChatScrollPosition, allowFallback = true): ViewportLanding | null {
    const row = this.anchor(position.anchorKey)
    if (row !== null) return this.align(row, position.anchorTop, null)
    // Falling back mid-replay can clamp to the temporary tail and clear the saved key.
    if (!allowFallback) return null
    const metrics = this.metrics()`,
  }),
  Object.freeze({
    expect: '  /** Discards a closing measurement that no size observation consumed by the end of its frame. */\n'
      + '  private closingFrame: number | null = null',
    replace: '  /** Discards a closing measurement that no size observation consumed by the end of its frame. */\n'
      + '  private closingFrame: number | null = null\n'
      + '  /** Coalesced scroll delivery waiting for the next frame (chamber patch; see onScroll). */\n'
      + '  private scrollFrame: number | null = null',
  }),
  Object.freeze({
    expect: '    this.observer?.disconnect()\n'
      + '    this.observer = null\n'
      + '    this.elements = null',
    replace: '    this.observer?.disconnect()\n'
      + '    this.observer = null\n'
      + '    // chamber patch: a coalesced scroll delivery must not run after detach.\n'
      + '    if (this.scrollFrame !== null && typeof cancelAnimationFrame === \'function\') cancelAnimationFrame(this.scrollFrame)\n'
      + '    this.scrollFrame = null\n'
      + '    this.elements = null',
  }),
  Object.freeze({
    expect: '  private readonly onScroll = (event: Event): void => {\n'
      + '    if (this.elements === null || event.target !== this.elements.scroller) return\n'
      + '    if (this.observation.landing !== null && this.elements.scroller.scrollTop === this.observation.top) return\n'
      + '    this.invalidate()\n'
      + '    if (this.paging !== null) {\n'
      + '      this.events?.resize()\n'
      + '      return\n'
      + '    }\n'
      + '    const scroll = this.readScroll()\n'
      + '    if (scroll !== null) this.events?.scroll(scroll)\n'
      + '  }',
    replace: '  private readonly onScroll = (event: Event): void => {\n'
      + '    if (this.elements === null || event.target !== this.elements.scroller) return\n'
      + '    // chamber patch: a scroll event can arrive while the transcript layout is dirty\n'
      + '    // (streaming content mutated in the same frame), so the synchronous geometry read\n'
      + '    // below forces Document::updateLayout once PER EVENT. Coalesce delivery to one read\n'
      + '    // per frame; follow policy is unchanged because the read then happens on the frame\n'
      + '    // the paint already needs, and onScrollEnd flushes the pending delivery first.\n'
      + '    if (typeof requestAnimationFrame !== \'function\' || typeof cancelAnimationFrame !== \'function\') {\n'
      + '      this.flushScroll()\n'
      + '      return\n'
      + '    }\n'
      + '    if (this.scrollFrame === null) {\n'
      + '      this.scrollFrame = requestAnimationFrame(() => {\n'
      + '        this.scrollFrame = null\n'
      + '        this.flushScroll()\n'
      + '      })\n'
      + '    }\n'
      + '  }\n'
      + '\n'
      + '  /** Deliver the frame\'s coalesced scroll from one geometry read (chamber patch). */\n'
      + '  private flushScroll(): void {\n'
      + '    if (this.elements === null) return\n'
      + '    if (this.observation.landing !== null && this.elements.scroller.scrollTop === this.observation.top) return\n'
      + '    this.invalidate()\n'
      + '    if (this.paging !== null) {\n'
      + '      this.events?.resize()\n'
      + '      return\n'
      + '    }\n'
      + '    const scroll = this.readScroll()\n'
      + '    if (scroll !== null) this.events?.scroll(scroll)\n'
      + '  }',
  }),
  Object.freeze({
    expect: '    if (event.target === this.elements?.scroller) {\n'
      + '      this.events?.scrollEnd(true)',
    replace: '    if (event.target === this.elements?.scroller) {\n'
      + '      // chamber patch: deliver the frame\'s coalesced scroll before scrollend, so the\n'
      + '      // settle sees the scroll-then-scrollend order the unbatched handler had.\n'
      + '      if (this.scrollFrame !== null) {\n'
      + '        if (typeof cancelAnimationFrame === \'function\') cancelAnimationFrame(this.scrollFrame)\n'
      + '        this.scrollFrame = null\n'
      + '        this.flushScroll()\n'
      + '      }\n'
      + '      this.events?.scrollEnd(true)',
  }),
])

export const VIEWPORT_READING_EDITS = Object.freeze([
  Object.freeze({
    expect: "const READING_INTENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown', 'beforematch'] as const",
    replace: "const READING_INTENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown', 'focusin', 'beforematch'] as const",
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
    expect: "  intent?: () => void",
    replace: "  intent?: (beforeUpwardScroll?: number) => void",
  }),
  Object.freeze({
    expect: "    this.events?.intent?.()\n    if (this.paging === null) return",
    replace: `    let beforeUpwardScroll: number | undefined
    if (event.type === 'focusin') {
      const elements = this.elements
      const target = event.target as Element | null
      if (elements === null || target?.closest?.('[data-chat-flow]') !== elements.column) return
      // Tab can scroll to older content with no wheel or paging key. WebKit can
      // deliver focus before or after moving the scroller.
      beforeUpwardScroll = this.observation.top
      if (elements.scroller.scrollTop >= beforeUpwardScroll - 0.5
        && target.getBoundingClientRect().top >= elements.scroller.getBoundingClientRect().top) return
    } else if (event.type === 'wheel' && (event as WheelEvent).deltaY < 0) {
      // WebKit can also move before dispatching the wheel event.
      beforeUpwardScroll = this.observation.top
    }
    this.events?.intent?.(beforeUpwardScroll)
    if (this.paging === null) return`,
  }),
  Object.freeze({
    expect: "  /** Clear an unapplied one-shot correction when its page was not consumed. */",
    replace: "  /** Capture the visible anchor for a prepend not already owned by navigation or fold motion. */\n  captureReaderPrepend(): (() => { landing: ViewportLanding; previousTop: number } | null) | null {\n    if (this.historyPrepend !== null || this.preserving || this.motion.active()) return null\n    const position = this.capturePosition()\n    if (position === null) return null\n    const row = this.anchor(position.anchorKey)\n    if (row === null) return null\n    const paging = this.measurePaging(row, position)\n    if (paging === null) return null\n    return () => {\n      const current = this.resolvePaging(paging)\n      const landing = current === null ? null : this.applyPaging(current)\n      return landing === null ? null : { landing, previousTop: position.scrollTop }\n    }\n  }\n\n  /** Clear an unapplied one-shot correction when its page was not consumed. */",
  }),
])

export const CHAT_VIEW_PREPEND_EDITS = Object.freeze([
  Object.freeze({
    expect: '  const historyWasPartial = useSession(s => s.historyWasPartial)',
    replace: '  const historyWasPartial = useSession(s => s.historyWasPartial)\n'
      + '  const historyStaged = useConversation(snapshot => snapshot.chamberStagedHistory === true)',
  }),
  Object.freeze({
    expect: "    isOpen: openState === 'open',\n    order, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, chatScroll,",
    replace: "    isOpen: openState === 'open', historyStaged,\n    order, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, chatScroll, pendingInputs,",
  }),
  Object.freeze({
    expect: "  const lastKey = order.at(-1) ?? null",
    replace: "  const lastKey = order.at(-1) ?? null\n  const lastKind = lastKey === null ? undefined : nodeStore.get(lastKey)?.kind",
  }),
  Object.freeze({
    expect: "    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === 'user',",
    replace: "    lastIsUser: lastKind === 'user', lastIsTurnTail: lastKind === 'turn-tail',",
  }),
  Object.freeze({
    expect: "import { useChatScroll } from './use-chat-scroll.ts'",
    replace: "import { ChatPrependAnchor, useChatScroll } from './use-chat-scroll.ts'",
  }),
  Object.freeze({
    expect: "            <MarkdownDelegateProvider\n              getTriggerProps={getMarkdownTriggerProps}\n              openFile={requestOpenFile}\n              openExternalLink={openExternalLink}\n              fileImages={fileImages}\n              renderCode={renderCode}\n            >\n              {renderSlot('conversation.chat.flow', {\n                entries, pendingInputs, lastInputTurn, deferCollapse,\n                cwd, openFile: requestOpenFile, inspectCall, inspectRequest, forkAt, loadImage,\n              }, { hookContext: flowContext })}\n            </MarkdownDelegateProvider>",
    replace: "            <ChatPrependAnchor sessionId={sessionId} firstSeq={firstSeq} beforePrepend={scroll.beforePrepend}>\n              <MarkdownDelegateProvider\n                getTriggerProps={getMarkdownTriggerProps}\n                openFile={requestOpenFile}\n                openExternalLink={openExternalLink}\n                fileImages={fileImages}\n                renderCode={renderCode}\n              >\n                {renderSlot('conversation.chat.flow', {\n                  entries, pendingInputs, lastInputTurn, deferCollapse,\n                  cwd, openFile: requestOpenFile, inspectCall, inspectRequest, forkAt, loadImage,\n                }, { hookContext: flowContext })}\n              </MarkdownDelegateProvider>\n            </ChatPrependAnchor>",
  }),
])

export const LONG_MARKDOWN_EDITS = Object.freeze([
  Object.freeze({
    expect: "import { memo, useMemo, useRef } from 'react'",
    replace: "import { memo, useDeferredValue, useMemo, useRef } from 'react'",
  }),
  Object.freeze({
    expect: "  const children = useMemo(() => {",
    replace: "  const deferredText = useDeferredValue(streaming && text.length >= 4096 ? text : '')\n  const displayedText = streaming && deferredText.length >= 4096 && text.startsWith(deferredText)\n    ? deferredText\n    : text\n  const children = useMemo(() => {",
  }),
  Object.freeze({
    expect: "    return streamRef.current.render(text)\n  }, [text, streaming, labels, fileMentions, pathImages, omitHtml])",
    replace: "    return streamRef.current.render(displayedText)\n  }, [displayedText, streaming, labels, fileMentions, pathImages, omitHtml])",
  }),
])

const THEME_PRESENTER_PATCH = Object.freeze({
  idSuffixes: Object.freeze(['dsh-client-ui-layout/src/client/theme-presenter.ts', 'packages/client/ui-layout/src/client/theme-presenter.ts']),
  vendorFile: 'dsh-client-ui-layout/src/client/theme-presenter.ts',
  reason: 'ADMITTED (cross-source theme writes, paired Swift WKWebView evidence 2026-12-01). On the same screen and two live SSH sources with dark 16px and light 14px themes, alternating four 16-switch batches removed five font-property writes per switch (32 switches per arm, baseline always six, candidate always one). Theme-color matched all 64 computed colors. Palette and metadata remain synchronous. Alias retention, token removal and stylesheet-installed metadata are covered by vendor regressions.',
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
  Object.freeze({
    idSuffixes: Object.freeze(['dsh-client-ui-chat/src/client/apply.ts', 'packages/client/ui-chat/src/client/apply.ts']),
    vendorFile: 'dsh-client-ui-chat/src/client/apply.ts',
    reason: 'The chat plugin owns saved reading positions. Expose only their presence to the session controller in the same source context so an evicted remote session can use a small opening page when returning to the tail.',
    noRetireForm: 'Retire with the remote opening-page patch in session.ts.',
    edits: Object.freeze([
      Object.freeze({
        expect: '  const chatScrollPositions = new Map<SessionId, ChatScrollPosition>()',
        replace: '  const chatScrollPositions = new Map<SessionId, ChatScrollPosition>()\n'
          + "  ctx.provide('chamberHasSavedReadingPosition', (sessionId: SessionId): boolean => chatScrollPositions.has(sessionId))",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze(['dsh-client-ui-renderer/src/client/document-viewport.ts', 'packages/client/ui-renderer/src/client/document-viewport.ts']),
    vendorFile: 'dsh-client-ui-renderer/src/client/document-viewport.ts',
    reason: 'ADMITTED (2026-12-01 maintainer ruling: document viewport snapshots). two oversized-session switches sampled 129 ms in documentElement.clientWidth below the upstream external-store getter. All N-ctx mounts in one document read the same dimensions. Share one snapshot and measure on resize or a root content-box change, rather than forcing layout in React renders. A detached or unobserved document still reads on demand.',
    noRetireForm: 'Retire once the upstream document viewport shares one measured snapshot and subscribed reads do not query live DOM geometry.',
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
    idSuffixes: Object.freeze(['dsh-client-ui-conversation/src/client/skeleton/ConversationMainPanel.tsx', 'packages/client/ui-conversation/src/client/skeleton/ConversationMainPanel.tsx']),
    vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/ConversationMainPanel.tsx',
    reason: 'THIRD ADMITTED CLASS (behavioral defect): a known nonblank session hid its composer during the entire first journal response, including multi-second waits for an oversized message over SSH. Once the target has its own binding and a nonblank list summary, its resident composer can use the docked position while history loads. Expose that exact loading state to the Chamber reveal gate. Unknown summaries still use the settling layout.',
    noRetireForm: 'Retire when the upstream main panel exposes an identity-bound docked composer while the history of a known nonblank session is loading.',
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
    idSuffixes: Object.freeze(['dsh-client-ui-chat/src/client/chat/use-chat-navigation.ts', 'packages/client/ui-chat/src/client/chat/use-chat-navigation.ts']),
    vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-navigation.ts',
    reason: 'THIRD ADMITTED CLASS (behavioral defect): restoring a saved row near the top of a temporary staged window triggered an automatic older-page request. Its arrival replaced that window and shifted the reader back to the tail. Block automatic paging until the local window settles. Explicit history requests still take priority.',
    noRetireForm: 'Retire with staged history once the temporary head cannot start automatic paging.',
    edits: Object.freeze([
      Object.freeze({
        expect: "  readonly isOpen: boolean\n}",
        replace: "  readonly isOpen: boolean\n  readonly historyStaged?: boolean\n}",
      }),
      Object.freeze({
        expect: "    if (!this.input.isOpen || this.input.historyLoadStatus === 'error') return",
        replace: "    if (!this.input.isOpen || this.input.historyLoadStatus === 'error') return\n"
          + "    if (this.historyIntent !== 'manual' && this.input.historyStaged) return",
      }),
      Object.freeze({
        expect: "    if (input.historyLoadStatus === 'error') return",
        replace: "    if (input.historyLoadStatus === 'error') return\n"
          + "    if (this.historyIntent !== 'manual' && input.historyStaged) return",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze(["dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts", "packages/client/ui-chat/src/client/chat/use-chat-scroll.ts"]),
    vendorFile: "dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts",
    reason: "THIRD ADMITTED CLASS (behavioral defect): a staged commit can write the floor before an opening reader gesture is sampled. It also prepends older turns without the navigation anchor, so keeping the numeric offset alone moves the visible reading position. Capture the visible anchor before the head changes and restore it during the same DOM commit. ADMITTED (2026-12-01 maintainer ruling: automatic tail scheduling). 178 ms of sampled synchronous layout in two large-message switches came from following the tail in the React layout commit, after the existing metrics reuse. Let the size observer land passive content changes and coalesce a paint task for commits without a size change. In a Swift WKWebView background-resume fixture, eight staged prepends caused about 235 ms of synchronous layout through the fallback. Older staged slices rely on the size observer. A visible input echo removed during a commit can clamp the scroll offset before a same-height replacement reaches the DOM. Swift WKWebView sampled an 80 px gap and released follow even though the final scroll range was unchanged. Treat a removed echo as a tail commit even when the newest input does not change. ADMITTED (warm opening tail landing, paired Swift WKWebView evidence 2026-12-01). Remember whether this ChatView mounted with loaded history so the paired reader and viewport edits can wait for a fresh size delivery before the first paint of an unanchored remount. See the ChatReading entry for the paired measurements.",
    noRetireForm: "Retire the prepend edits with the paired ChatReading edits when upstream retains reader ownership and the visible anchor across staged inserts. Retire automatic tail scheduling and the echo-removal landing when upstream avoids forcing layout on passive commits and handles transient scroll clamping during echo replacement without preempting reader input.",
    edits: Object.freeze([
      Object.freeze({
        expect: "import type { ChatViewSlotProps } from '../contract/slots.ts'",
        replace: "import type { ChatFlowSlotProps, ChatViewSlotProps } from '../contract/slots.ts'",
      }),
      Object.freeze({
        expect: "export interface ChatScrollInput extends ChatNavigationInput {\n  readonly chatScroll: ChatViewSlotProps['chatScroll']",
        replace: "export interface ChatScrollInput extends ChatNavigationInput {\n  readonly historyStaged: boolean\n  readonly pendingInputs: ChatFlowSlotProps['pendingInputs']\n  readonly lastIsTurnTail: boolean\n  readonly chatScroll: ChatViewSlotProps['chatScroll']",
      }),
      Object.freeze({
        expect: '    isOpen, order, firstSeq, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running,',
        replace: '    isOpen, historyStaged, order, firstSeq, lastKey, lastIsUser, lastIsTurnTail, steeringId, submissionId, submissionSteers, pendingInputs, running,',
      }),
      Object.freeze({
        expect: '      order, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running, loadedTurns,',
        replace: '      order, lastKey, lastIsUser, lastIsTurnTail, steeringId, submissionId, submissionSteers, pendingInputs, running, loadedTurns,',
      }),
      Object.freeze({
        expect: '    steeringId, submissionId, submissionSteers, running, loadedTurns, chatScroll, deferCompletedTurns, transcriptView,',
        replace: '    steeringId, submissionId, submissionSteers, pendingInputs, running, loadedTurns, chatScroll, deferCompletedTurns, transcriptView,',
      }),
      Object.freeze({
        expect: `  const content = useRef<{ input: ChatScrollInput; applied: ChatScrollInput | null; opened: boolean }>({
    input, applied: null, opened: false,
  })`,
        replace: `  const content = useRef<{
    input: ChatScrollInput
    applied: ChatScrollInput | null
    opened: boolean
    readonly historyReadyOnMount: boolean
  }>({ input, applied: null, opened: false, historyReadyOnMount: isOpen })`,
      }),
      Object.freeze({
        expect: '  const processContent = useCallback(() => {',
        replace: `  const releaseOpeningRestore = useCallback(() => {
    const current = content.current
    if (current.opened || !current.input.isOpen) return
    current.opened = true
    navigation.reset()
    reading.refreshActiveTurn()
  }, [reading, navigation])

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
      if (!reading.restore(content.current.historyReadyOnMount, current.historyStaged)) return
      content.current.opened = true
      navigation.reset()
      return
    }`,
      }),
      Object.freeze({
        expect: '  }, [reading, navigation])\n\n  useLayoutEffect(() => {',
        replace: '  }, [reading, navigation, releaseOpeningRestore])\n\n  useLayoutEffect(() => {',
      }),
      Object.freeze({
        expect: '      scrollEnd: (outer) => {\n        reading.onScrollEnd(outer)',
        replace: '      scrollEnd: (outer) => {\n        if (!content.current.opened) return\n        reading.onScrollEnd(outer)',
      }),
      Object.freeze({
        expect: '  }, [viewport, reading, navigation, processContent, cancelPendingFollow])',
        replace: '  }, [viewport, reading, navigation, processContent, cancelPendingFollow, releaseOpeningRestore])',
      }),
      Object.freeze({
        expect: `    firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough,
  }), [firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough])`,
        replace: `    firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, historyStaged, loadOlder, consumeOlder, loadThrough,
  }), [firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, historyStaged, loadOlder, consumeOlder, loadThrough])`,
      }),
      Object.freeze({
        expect: '    viewport, reading, processContent, navigationInput, isOpen, order, lastKey, lastIsUser,',
        replace: '    viewport, reading, processContent, navigationInput, isOpen, historyStaged, order, lastKey, lastIsUser, lastIsTurnTail,',
      }),
      Object.freeze({
        expect: `  const returnToBottom = useCallback(() => {
    cancelPendingFollow()
    navigation.cancel()
    reading.followTail()
  }, [navigation, reading, cancelPendingFollow])`,
        replace: `  const loadEarlier = useCallback(() => {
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
        expect: '    loadEarlier: navigation.loadEarlier,',
        replace: '    loadEarlier,',
      }),
      Object.freeze({
        expect: "import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'",
        replace: "import { Component, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'",
      }),
      Object.freeze({
        expect: "interface ChatScrollState extends ChatReadingState {",
        replace: "type RestorePrepend = () => void\n\ninterface PrependAnchorProps {\n  readonly sessionId: ChatViewSlotProps['sessionId']\n  readonly firstSeq: ChatScrollInput['firstSeq']\n  readonly beforePrepend: () => RestorePrepend | null\n  readonly children: ReactNode\n}\n\n/** A pre-mutation capture and a post-mutation restore in one React commit. */\nexport class ChatPrependAnchor extends Component<PrependAnchorProps> {\n  override getSnapshotBeforeUpdate(previous: PrependAnchorProps): RestorePrepend | null {\n    const next = this.props.firstSeq\n    return this.props.sessionId === previous.sessionId && next !== null && previous.firstSeq !== null && next < previous.firstSeq\n      ? this.props.beforePrepend() : null\n  }\n\n  override componentDidUpdate(_previous: PrependAnchorProps, _state: unknown, restore: RestorePrepend | null): void {\n    restore?.()\n  }\n\n  override render(): ReactNode { return this.props.children }\n}\n\ninterface ChatScrollState extends ChatReadingState {\n  readonly beforePrepend: PrependAnchorProps['beforePrepend']",
      }),
      Object.freeze({
        expect: "      intent: () => { cancelPendingFollow(); reading.interruptFollow() },",
        replace: "      intent: (beforeUpwardScroll) => {\n        cancelPendingFollow()\n        releaseOpeningRestore()\n        if (content.current.opened) reading.beginReaderScroll(beforeUpwardScroll)\n      },",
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
        expect: "  return {\n    listRef, columnRef, ...state, busyTurn, motion: viewport.motion,",
        replace: "  const beforePrepend = useCallback((): RestorePrepend | null => {\n    if (!content.current.opened || !reading.readerPrependNeedsAnchor) return null\n    const restore = viewport.captureReaderPrepend()\n    if (restore === null) return null\n    return () => {\n      const result = restore()\n      if (result !== null) reading.acceptReaderPrepend(result.landing, result.previousTop)\n    }\n  }, [reading, viewport])\n\n  return {\n    listRef, columnRef, ...state, busyTurn, motion: viewport.motion, beforePrepend,",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze(["dsh-api-session-controller/src/client/transport.ts", "packages/api/session-controller/src/client/transport.ts"]),
    vendorFile: "dsh-api-session-controller/src/client/transport.ts",
    reason: 'ADMITTED (2026-12-01 maintainer ruling: passive one-message probe). The Chamber journal watchdog compares the opening cursor with the applied window and uses the assistant revision and attempt identity when the cursor is unchanged. Reusing the normal history window made two quiet sessions receive six full opening snapshots (2,578,938 UTF-16 code units) while the Swift window was hidden for 328 seconds. In a paired Swift WKWebView test, one-message probes kept cursor 435 and assistant revision 0 while reducing a snapshot from 429,815 to 24,485 code units. Use a passive one-message follow so a progress check cannot promote a prepared agent. Full follow, pagination and recovery retain their own requests. A large final message or assistant stream still contributes to the probe.',
    noRetireForm: 'Retire the continuity read and probe overrides independently when upstream keeps the published history across reconnects and exposes bounded cursor and assistant-attempt evidence.',
    edits: Object.freeze([
      Object.freeze({
        expect: "    const buffered: BufferedRecords = { records: [], hostHasMore: false }\n    super(remote, {",
        replace: `    const buffered: BufferedRecords = { records: [], hostHasMore: false }
    let appliedAssistant: { revision: number; activeAttemptId: SessionAssistantStreamFrame['attemptId'] | undefined } | undefined
    super(remote, {`,
      }),
      Object.freeze({
        expect: "      publish: (change) => {\n        if (change.type === 'replace') buffered.records = []\n        options.publish(toSessionJournalChange(change))\n      },",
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
        expect: "  protected override async * follow(\n    request: ClientSessionPageRequest,\n    signal: AbortSignal,",
        replace: "  protected override async * follow(\n    request: ClientSessionPageRequest,\n    signal: AbortSignal,\n    passive = false,",
      }),
      Object.freeze({
        expect: "      address: this.address,\n      activate: true,\n      assistantStream: true,",
        replace: "      address: this.address,\n      activate: !passive,\n      assistantStream: true,",
      }),
      Object.freeze({
        expect: "  /** @inheritdoc */\n  protected override repairRequest(",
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
    idSuffixes: Object.freeze(["dsh-client-ui-conversation/src/client/conversation/assembler.ts", "packages/client/ui-conversation/src/client/conversation/assembler.ts"]),
    vendorFile: "dsh-client-ui-conversation/src/client/conversation/assembler.ts",
    reason: 'SECOND ADMITTED CLASS: ADMITTED (2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite). Pair with the trajectory view lifetime edit in assembly.ts. Only trajectory becomes inactive on its last unsubscribe. Cached data is rebuilt by the next normal activation. The upstream comment that activation lasts for the remaining Session lifetime no longer holds for trajectory; the first frame after re-mount can still show the pre-release snapshot once.',
    noRetireForm: 'The vendor may express target lifetimes through the assembler or binding owner. Follow the paired assembly edit group.',
    edits: Object.freeze([
      Object.freeze({
        expect: "  /**\n   * Read the latest snapshot of a registered target.\n   * @param target - registered view target.\n   * @returns target snapshot, or undefined before registration or activation.\n   */\n  snapshot(target: string): unknown {\n    return this.views.get(target)?.snapshot\n  }",
        replace: "  /** chamber patch: trajectory has no live owner after the last view unsubscribes. */\n  releaseTrajectoryView(): void {\n    this.activeTargets.delete('trajectory')\n  }\n\n  /**\n   * Read the latest snapshot of a registered target.\n   * @param target - registered view target.\n   * @returns target snapshot, or undefined before registration or activation.\n   */\n  snapshot(target: string): unknown {\n    return this.views.get(target)?.snapshot\n  }",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze(["dsh-client-ui-chat/src/client/chat/searchable-hidden.ts", "packages/client/ui-chat/src/client/chat/searchable-hidden.ts"]),
    vendorFile: "dsh-client-ui-chat/src/client/chat/searchable-hidden.ts",
    reason: "SECOND ADMITTED CLASS: ADMITTED (2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite). The Swift WebKit trace for long-session navigation sampled 1546 of 2264 JavaScript stacks in this module-private commit and independently found style invalidation under Element::setAttribute. Equal-value attribute writes and absent removes now short-circuit. Preserve hidden=until-found, focus, beforematch and the transition owner.",
    noRetireForm: "The upstream fix can be an equivalent DOM write guard or a different ownership of the searchable fold transition. Re-derive against the pinned effect.",
    edits: Object.freeze([
      Object.freeze({
        expect: "      if (hidden) element.setAttribute('hidden', 'until-found')\n      else element.removeAttribute('hidden')",
        replace: "      // chamber patch: avoid invalidating selector dependencies for an unchanged fold.\n      if (hidden) {\n        if (element.getAttribute('hidden') !== 'until-found') element.setAttribute('hidden', 'until-found')\n      } else if (element.hasAttribute('hidden')) element.removeAttribute('hidden')",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze(["dsh-api-session-controller/src/client/sessions/session.ts", "packages/api/session-controller/src/client/sessions/session.ts"]),
    vendorFile: "dsh-api-session-controller/src/client/sessions/session.ts",
    reason: "SECOND ADMITTED CLASS (open-time cost): ADMITTED (2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite) applies to the 240-message cap. ADMITTED (2026-12-01 maintainer ruling: smaller first SSH or HTTP page). With 380 ms RTT and 384 Kibit/s downstream, three cold SSH opens in Swift WKWebView went from 1.93–2.12 s to 1.03–1.19 s before the first body. Recreated Sessions returning to the tail now also use the compact page, so eviction and revisit cannot enlarge the opening window simply because the Session was seen before. In paired Swift WKWebView builds at 1360×846 on two loopback SSH sources, 56 visits grew the same re-opened target from 25 to 85 rendered items on baseline. The candidate kept 25. For six cross-source row switches per build after those visits, the median maximum frame interval went from 246.5 to 113.5 ms with the sidebar layout changes included. The baseline range was 70 ms. A compact journal also reconnects with the same budget while the response covers its published prefix. In a Swift WKWebView fixture hidden for 36 seconds, this kept three resumed journals at 49 entries each with the same cursor, where the ordinary reconnect returned 157. Saved reading, explicit resync, paging and gap repair keep their ordinary budgets. One oversized message or tool result still costs its full bytes.",
    noRetireForm: "Retire once the vendor bounds opening and reconnect history for tail views while preserving saved reading, repair and explicit older reads.",
    edits: Object.freeze([
      Object.freeze({
        expect: "const HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 } }",
        replace: "const HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 } }\n"
          + "const chamberOpenHistory = { ...HISTORY_PAGE_OPTIONS, maxMessages: 240 }\n"
          + "const chamberFirstRemoteHistory = { maxMessages: 18, turnWindow: { minMessages: 14, minTurns: 2 } }",
      }),
      Object.freeze({
        expect: "      await events.open(HISTORY_PAGE_OPTIONS)\n      if (generation !== this.openGeneration || this.events !== events) return",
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
    idSuffixes: Object.freeze(['dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx', 'packages/client/ui-conversation/src/client/skeleton/InputBar.tsx']),
    vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx',
    reason: 'N-ctx input activity lifetime: a source switch hides the old composer without unmounting it or firing document visibilitychange. Mount its input activity only while the owning source is painted so the voice plugin releases active capture and invalidates pending permission grants on unmount. Standalone composers retain upstream behavior.',
    noRetireForm: 'Retire once upstream exposes the composer activity lifetime for a mounted view that leaves the visible surface.',
    edits: Object.freeze([
      Object.freeze({
        expect: "import { observeControlRow } from './control-row-layout.ts'",
        replace: "import { observeControlRow } from './control-row-layout.ts'\nimport { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'",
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
        expect: '            {input === undefined || sessionId === undefined ? null : <div className={activity ? css.activityExpanded : css.activity}>',
        replace: '            {!activityVisible || input === undefined || sessionId === undefined ? null : <div className={activity ? css.activityExpanded : css.activity}>',
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze(["dsh-client-shortcuts/src/client/index.ts", "packages/client/shortcuts/src/client/index.ts"]),
    vendorFile: "dsh-client-shortcuts/src/client/index.ts",
    reason: "N-ctx keyboard ownership: hidden shells have their own command registries. Bind window and native input only while their source is painted. Switching sources resets native and DOM sequence state.",
    noRetireForm: "Retire once the upstream shortcut service accepts an active-surface owner for native and DOM input.",
    edits: Object.freeze([
      Object.freeze({
        expect: "import { installNativeKeyboard } from './native.ts'",
        replace: "import { installNativeKeyboard } from './native.ts'\nimport { bindPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'",
      }),
      Object.freeze({
        expect: "  private readonly registry: ShortcutRegistry",
        replace: "  private readonly registry: ShortcutRegistry\n  private readonly chamberSource: string | undefined",
      }),
      Object.freeze({
        expect: "    this.keyboard = keyboard",
        replace: "    this.chamberSource = (ctx as { chamberInstanceId?: string }).chamberInstanceId\n    this.keyboard = keyboard",
      }),
      Object.freeze({
        expect: "    if (keyboard !== undefined) ctx.effect(() => installNativeKeyboard(window, keyboard, this.registry,\n      () => this.config.getSnapshot(), () => { this.fixedInput({ type: 'reset' }) }), 'shortcuts: native keyboard')\n",
        replace: "    if (keyboard !== undefined) ctx.effect(() => bindPaintedSource(this.chamberSource, () => installNativeKeyboard(\n      window, keyboard, this.registry, () => this.config.getSnapshot(),\n      () => { this.fixedInput({ type: 'reset' }) })), 'shortcuts: native keyboard')\n",
      }),
      Object.freeze({
        expect: "    this.syncDefinitions()\n    ctx.effect(() => {\n      const off = installKeyboard(window, this.registry, (input) => { this.fixedInput(input) },\n        keyboard !== undefined && (this.platform === 'macos' || this.platform === 'windows'))\n      return () => { off(); this.fixedListeners.clear() }\n    }, 'shortcuts: keyboard')",
        replace: "    this.syncDefinitions()\n    ctx.effect((): (() => void) => {\n      const release = bindPaintedSource(this.chamberSource, () => {\n        const off = installKeyboard(window, this.registry, (input) => { this.fixedInput(input) },\n          keyboard !== undefined && (this.platform === 'macos' || this.platform === 'windows'))\n        return () => { off(); this.fixedInput({ type: 'reset' }) }\n      })\n      return () => { release(); this.fixedListeners.clear() }\n    }, 'shortcuts: painted keyboard owner')",
      }),
      Object.freeze({
        expect: "    const off = this.registry.register(command)",
        replace: "    const source = this.chamberSource\n    const candidate: typeof command = source === undefined || command.id !== 'workspace.openLocal' ? command : {\n      ...command,\n      resolve: context => {\n        if (context.modal !== null && !command.modals.includes(context.modal)) return { status: 'pass' }\n        const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-chamber-open-in-shortcut]'))\n          .find(element => element.dataset.chamberOpenInShortcut === source && !element.disabled\n            && element.closest('[data-instance]')?.getAttribute('data-instance') === source\n            && element.closest('[inert]') === null && element.getClientRects().length > 0)\n        if (button === undefined) return { status: 'pass' }\n        return { status: 'handled', run: () => { button.click() } }\n      },\n    }\n    const off = this.registry.register(candidate)",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze(["dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx", "packages/client/ui-chat/src/client/chat/ReasoningRow.tsx"]),
    vendorFile: "dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx",
    reason: "SECOND ADMITTED CLASS (measured shell frame cost) - ADMITTED (2026-11-29 maintainer ruling: the candidate rides the release). Reuse the scan on a verified append while publishing its summary on that render. Rewrites rescan from the beginning, and settled rows use the upstream first line.",
    noRetireForm: "Retire once upstream bounds streaming summary work while preserving append, rewrite and settle semantics.",
    edits: Object.freeze([
      Object.freeze({
        expect: "import { memo, useMemo } from 'react'",
        replace: "import { memo, useMemo, useRef } from 'react'",
      }),
      Object.freeze({
        expect: "function latestCompletedParagraphFirstLine(text: string): string {\n  let summary = ''\n  let paragraphStart = 0\n  const separator = /\\r?\\n(?:[\\t ]*\\r?\\n)+/g\n  while (true) {\n    const nextParagraph = separator.exec(text)\n    const paragraphEnd = nextParagraph === null ? text.length\n      : nextParagraph.index + nextParagraph[0].indexOf('\\n')\n    const newline = text.indexOf('\\n', paragraphStart)\n    if (newline !== -1 && newline <= paragraphEnd) {\n      const candidate = text.slice(paragraphStart, newline).trim()\n      if (candidate !== '') summary = candidate\n    }\n    if (nextParagraph === null) return summary\n    paragraphStart = nextParagraph.index + nextParagraph[0].length\n  }\n}\n\n",
        replace: "interface ReasoningSummary {\n  text: string\n  start: number\n  first: boolean\n  value: string\n}\n\n/** Continue scanning complete lines when the transcript grows by append. */\nfunction scanReasoningSummary(text: string, previous?: ReasoningSummary): ReasoningSummary {\n  const prior = previous !== undefined && text.startsWith(previous.text) ? previous : undefined\n  let start = prior?.start ?? 0\n  let first = prior?.first ?? true\n  let value = prior?.value ?? ''\n  for (let newline = text.indexOf('\\n', prior?.text.length ?? 0);\n    newline !== -1; newline = text.indexOf('\\n', start)) {\n    const line = text.slice(start, newline)\n    if (first) {\n      const candidate = line.trim()\n      if (candidate !== '') value = candidate\n    }\n    // The upstream separator needs two line breaks; a blank first line alone is not a separator.\n    first = start > 0 && /^[\\t ]*\\r?$/.test(line)\n    start = newline + 1\n  }\n  return { text, start, first, value }\n}\n\n",
      }),
      Object.freeze({
        expect: "  const summaryText = running ? latestCompletedParagraphFirstLine(text) : firstLine(text)",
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
])
