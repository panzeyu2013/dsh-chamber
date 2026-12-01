/* Exact pinned edits for session opening, scrolling and transcript publication.
 * The owning registry retains the admission reasons for edit groups in existing files.
 */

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

export const STAGED_HISTORY_EDITS = Object.freeze([
  Object.freeze({
    expect: `  private folded = false`,
    replace: `  private folded = false
  /** chamber patch: staged window fill state (open-time fold cost). */
  private staged: { readonly chunks: readonly (readonly SessionEventWindow['entries'][number][])[]; index: number } | null = null
  private stagedHasMore = false
  private stagedTimer: ReturnType<typeof setTimeout> | undefined
  private stagedFrame: number | undefined`,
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
    const plan = this.stagedEnabled() ? this.stagedPlan(loaded.entries) : null
    if (plan === null) {
      this.foldFullWindow()
      return
    }
    try {
      this.publishing(() => {
        this.assembler.rebuildRegistry(plan.tail, true)
        this.revision = loaded.revision
        this.folded = true
        return this.assembler.flush()
      })
    } catch (error) {
      this.recoverFullWindow(error)
    }
    this.startStaged(plan.chunks, loaded.hasMore)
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
  /** chamber patch: tail fold plus backward step-aligned chunks; null when staging does not apply. */
  private stagedPlan(entries: readonly SessionEventWindow['entries'][number][]): { tail: readonly SessionEventWindow['entries'][number][], chunks: readonly (readonly SessionEventWindow['entries'][number][])[] } | null {
    const groups: { start: number, end: number, chars: number }[] = []
    for (let index = 0; index < entries.length; index++) {
      if (entries[index]?.event.type !== 'step/start') continue
      const previous = groups[groups.length - 1]
      if (previous !== undefined) previous.end = index
      groups.push({ start: index, end: entries.length, chars: 0 })
    }
    if (groups.length < 4) return null
    for (const group of groups) {
      let chars = 0
      for (let index = group.start; index < group.end; index++) chars += this.stagedEntryChars(entries[index]!)
      group.chars = chars
    }
    let tailGroups = 0
    let tailChars = 0
    for (let index = groups.length - 1; index >= 0; index--) {
      const group = groups[index]!
      if (tailGroups >= 2 && tailChars >= 16000) break
      tailGroups += 1
      tailChars += group.chars
    }
    if (tailGroups >= groups.length) return null
    const tailStart = groups[groups.length - tailGroups]!.start
    const chunks: readonly (readonly SessionEventWindow['entries'][number][])[] = []
    let end = tailStart
    let chars = 0
    for (let index = tailStart - 1; index >= 0; index--) {
      if (entries[index]?.event.type === 'step/start' && chars >= 20000) {
        chunks.push(entries.slice(index, end))
        end = index
        chars = 0
      }
      chars += this.stagedEntryChars(entries[index]!)
    }
    if (end > 0) chunks.push(entries.slice(0, end))
    if (chunks.length === 0) return null
    return { tail: entries.slice(tailStart), chunks }
  }
  /** chamber patch: publish staged chunks one task at a time, newest first. */
  private startStaged(chunks: readonly (readonly SessionEventWindow['entries'][number][])[], hasMore: boolean): void {
    this.staged = { chunks, index: 0 }
    this.stagedHasMore = hasMore
    this.scheduleStagedStep()
  }
  private scheduleStagedStep(): void {
    const batch = this.staged
    if (this.stagedTimer !== undefined || batch === null) return
    const run = (): void => {
      if (this.staged !== batch) return
      this.cancelStagedSchedule()
      this.stepStaged()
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
    const chunk = staged.chunks[staged.index]
    if (chunk === undefined) {
      this.staged = null
      return
    }
    const last = staged.index === staged.chunks.length - 1
    this.staged = { chunks: staged.chunks, index: staged.index + 1 }
    try {
      this.publish(this.assembler.prepend(chunk, last ? this.stagedHasMore : true))
    } catch (error) {
      this.recoverFullWindow(error)
    }
    this.scheduleStagedStep()
  }
  private cancelStagedSchedule(): void {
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
])

export const BOTTOM_LANDING_EDITS = Object.freeze([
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
    expect: "export class ChatReading {\n  private sampleTimer: number | null = null",
    replace: "export class ChatReading {\n  private readerScrollStart: number | null = null\n  private sampleTimer: number | null = null",
  }),
  Object.freeze({
    expect: "    this.viewport.interruptFollow(this.follow)\n  }\n\n  /** Restore the Session's semantic position",
    replace: "    this.viewport.interruptFollow(this.follow)\n  }\n\n  /** Give input ownership before the browser delivers its first scroll event. */\n  beginReaderScroll(beforeUpwardWheel?: number): void {\n    this.interruptFollow()\n    if (!this.state.initialized || this.readerScrollStart !== null) return\n    const scroll = this.viewport.readScroll()\n    if (scroll === null) return\n    this.readerScrollStart = Math.max(scroll.metrics.top, beforeUpwardWheel ?? scroll.metrics.top)\n    this.sampleTimer ??= window.setTimeout(this.flushSample, SCROLL_SAMPLE_INTERVAL_MS)\n  }\n\n  get readerPrependNeedsAnchor(): boolean {\n    return this.state.initialized && (!this.followingTail || this.readerScrollStart !== null)\n  }\n\n  /** Shift the current gesture's origin by the history insertion, then retain the reader's anchor. */\n  acceptReaderPrepend(landing: ViewportLanding, previousTop: number): void {\n    if (this.readerScrollStart !== null) this.readerScrollStart += landing.metrics.top - previousTop\n    if (!this.followingTail && landing.position !== null) this.store.save(landing.position)\n  }\n\n  /** Restore the Session's semantic position",
  }),
  Object.freeze({
    expect: "    if (this.follow.animating) return\n    if ((!scroll.movedByReader",
    replace: "    if (this.follow.animating || (this.readerScrollStart !== null && this.followingTail)) return\n    if ((!scroll.movedByReader",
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

export const VIEWPORT_READING_EDITS = Object.freeze([
  Object.freeze({
    expect: "  intent?: () => void",
    replace: "  intent?: (beforeUpwardWheel?: number) => void",
  }),
  Object.freeze({
    expect: "    this.events?.intent?.()\n    if (this.paging === null) return",
    replace: "    // WebKit can update the scroll offset before delivering a wheel event to JS.\n    const beforeUpwardWheel = event.type === 'wheel' && (event as WheelEvent).deltaY < 0\n      ? this.observation.top : undefined\n    this.events?.intent?.(beforeUpwardWheel)\n    if (this.paging === null) return",
  }),
  Object.freeze({
    expect: "  /** Clear an unapplied one-shot correction when its page was not consumed. */",
    replace: "  /** Capture the visible anchor for a prepend not already owned by navigation or fold motion. */\n  captureReaderPrepend(): (() => { landing: ViewportLanding; previousTop: number } | null) | null {\n    if (this.historyPrepend !== null || this.preserving || this.motion.active()) return null\n    const position = this.capturePosition()\n    if (position === null) return null\n    const row = this.anchor(position.anchorKey)\n    if (row === null) return null\n    const paging = this.measurePaging(row, position)\n    if (paging === null) return null\n    return () => {\n      const current = this.resolvePaging(paging)\n      const landing = current === null ? null : this.applyPaging(current)\n      return landing === null ? null : { landing, previousTop: position.scrollTop }\n    }\n  }\n\n  /** Clear an unapplied one-shot correction when its page was not consumed. */",
  }),
])

export const CHAT_VIEW_PREPEND_EDITS = Object.freeze([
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

export const SESSION_INTERACTION_PATCHES = Object.freeze([
  Object.freeze({
    idSuffixes: Object.freeze(["dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts", "packages/client/ui-chat/src/client/chat/use-chat-scroll.ts"]),
    vendorFile: "dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts",
    reason: "THIRD ADMITTED CLASS (behavioral defect): a staged commit can write the floor before an opening reader gesture is sampled. It also prepends older turns without the navigation anchor, so keeping the numeric offset alone moves the visible reading position. Capture the visible anchor before the head changes and restore it during the same DOM commit.",
    noRetireForm: "Retire with the paired ChatReading and prepend commit edits when upstream keeps reader ownership from input dispatch and retains the visible anchor across staged inserts.",
    edits: Object.freeze([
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
        replace: "      intent: (beforeUpwardWheel) => {\n        cancelPendingFollow()\n        if (content.current.opened) reading.beginReaderScroll(beforeUpwardWheel)\n      },",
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
    reason: 'ADMISSION PENDING (passive one-message probe). The Chamber journal watchdog reads only the opening cursor and assistant revision. Reusing the normal history window made two quiet sessions receive six full opening snapshots (2,578,938 UTF-16 code units) while the Swift window was hidden for 328 seconds. In a paired Swift WKWebView test, one-message probes kept cursor 435 and assistant revision 0 while reducing a snapshot from 429,815 to 24,485 code units. Use a passive one-message follow so a progress check cannot promote a prepared agent. Full follow, pagination and recovery retain their own requests. A large final message or assistant stream still contributes to the probe.',
    noRetireForm: 'Retire this override with the journal probe hook when the upstream peer exposes equivalent cursor and assistant revision evidence through a bounded read.',
    edits: Object.freeze([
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
        replace: "  /** chamber patch: an idle probe needs the cursor and assistant revision. */\n  protected override stallProbeRequest(): ClientSessionPageRequest {\n    return { maxMessages: 1 }\n  }\n\n  /** @inheritdoc */\n  protected override repairRequest(",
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
    reason: "SECOND ADMITTED CLASS (open-time cost): ADMITTED (2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite) applies to the 240-message cap. ADMISSION PENDING applies to the smaller first SSH or HTTP page. In a same-machine Swift WKWebView test with 380 ms nominal RTT and 384 Kibit/s downstream, three cold SSH session opens went from 1.93–2.12 s to 1.03–1.19 s before the first body, with snapshots going from about 540,435 to 167,461 UTF-16 code units. The two-turn preference, explicit older pages, normal reopen limit and journal cursor still apply. A single oversized message or tool result still costs its full bytes.",
    noRetireForm: "Retire once the vendor offers byte-aware first history or a bounded first-page policy that preserves ordinary reopens and explicit older reads.",
    edits: Object.freeze([
      Object.freeze({
        expect: "const HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 } }",
        replace: "const HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 } }\n"
          + "const chamberOpenHistory = { ...HISTORY_PAGE_OPTIONS, maxMessages: 240 }\n"
          + "const chamberFirstRemoteHistory = { maxMessages: 18, turnWindow: { minMessages: 14, minTurns: 2 } }\n"
          + "// The remotes belong to the manager, so pruning a Session object does not lose this memory.\n"
          + "const chamberOpenedRemoteSessions = new WeakMap<SessionRemotes, Set<SessionId>>()",
      }),
      Object.freeze({
        expect: "      await events.open(HISTORY_PAGE_OPTIONS)\n      if (generation !== this.openGeneration || this.events !== events) return",
        replace: "      const transport = (this.actx as { readonly chamberTransport?: unknown } | undefined)?.chamberTransport\n"
          + "      const remote = transport === 'ssh' || transport === 'http'\n"
          + "      let opened = chamberOpenedRemoteSessions.get(this.remote)\n"
          + "      if (remote && opened === undefined) {\n"
          + "        opened = new Set()\n"
          + "        chamberOpenedRemoteSessions.set(this.remote, opened)\n"
          + "      }\n"
          + "      const firstRemote = remote && generation === 0 && !opened?.has(this.sessionId)\n"
          + "      await events.open(chamberOpenHistory, firstRemote ? chamberFirstRemoteHistory : undefined)\n"
          + "      if (generation !== this.openGeneration || this.events !== events) return\n"
          + "      opened?.add(this.sessionId)",
      }),
    ]),
  }),
])
