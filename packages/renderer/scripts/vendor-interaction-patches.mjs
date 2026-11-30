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
    reason: "SECOND ADMITTED CLASS (open-time cost): ADMITTED (2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite). The Swift trace observed fresh remote follow snapshots up to 9565223 UTF-16 code units and 184–257 ms between receipt and first transcript. Bound the first browser follow to 240 messages, keeping the existing 50-message/two-turn preference, journal cursor and ordinary history paging. A single very large turn/tool result can still dominate.",
    noRetireForm: "The vendor may expose byte-aware initial history or an entry-scoped first-page policy. Verify equivalent continuity and remove the cap when such a seam is available.",
    edits: Object.freeze([
      Object.freeze({
        expect: "      await events.open(HISTORY_PAGE_OPTIONS)",
        replace: "      // chamber patch: make the initial transport window smaller than a history seek.\n      await events.open({ ...HISTORY_PAGE_OPTIONS, maxMessages: 240 })",
      }),
    ]),
  }),
])
