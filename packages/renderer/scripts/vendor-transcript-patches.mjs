/** Ordered-history seams. The pinned sources stay read-only. */

const LOCATION_PREFIX_EDITS = [
  {
    expect: '  private currentStep: number | undefined',
    replace: `  private currentStep: number | undefined
  private indexedHead = Infinity
  private prefixRebuildSafe = false`,
  },
  {
    expect: `  rebuild(entries: readonly SessionEventLikeEntry[]): ReadonlySet<number> {
    const previousCoordinates = this.coordinates`,
    replace: `  rebuild(
    entries: readonly SessionEventLikeEntry[],
    complete?: () => readonly SessionEventLikeEntry[],
  ): ReadonlySet<number> {
    if (complete !== undefined) {
      if (!this.prefixRebuildSafe || (entries.at(-1)?.event.seq ?? -Infinity) >= this.indexedHead) {
        return this.rebuild(complete())
      }
      if (entries.length === 0) return new Set()
    }
    const previousCoordinates = this.coordinates`,
  },
  {
    expect: `    const previousTurns = this.timeline.turns
    const nextTurns = new Map<number, TurnLocation>()`,
    replace: `    const previousTurns = this.timeline.turns
    // An independently closed prefix cannot change the suffix's inherited
    // Turn/Step coordinates. A shared Turn or a cut inside a Turn can.
    if (complete !== undefined && (currentTurn !== undefined || currentStep !== undefined
      || [...turns.keys()].some(turn => previousTurns.has(turn)))) return this.rebuild(complete())
    const nextTurns = new Map<number, TurnLocation>()`,
  },
  {
    expect: `    const nextOrder = orderedDrafts.map(draft => draft.turn)
    const turnOrder =`,
    replace: `    this.indexedHead = entries[0]?.event.seq ?? Infinity
    this.prefixRebuildSafe = true
    if (complete !== undefined) {
      const prefixTurns = [...nextTurns.keys()]
      for (const [turn, location] of previousTurns) nextTurns.set(turn, location)
      if (prefixTurns.length > 0) {
        this.timeline = { turnOrder: [...prefixTurns, ...this.timeline.turnOrder], turns: nextTurns }
        for (const turn of prefixTurns) {
          const location = nextTurns.get(turn)!
          this.stepsByTurn.set(turn, new Map(location.steps.map(step => [step.step, step])))
          this.changedTurns.add(turn)
        }
      }
      for (const [seq, coordinate] of coordinates) {
        this.coordinates.set(seq, coordinate)
        if (coordinate.turn !== undefined) this.indexTurnSeq(coordinate.turn, seq)
        coordinate.location = this.resolve(seq)
      }
      return new Set(coordinates.keys())
    }
    const nextOrder = orderedDrafts.map(draft => draft.turn)
    const turnOrder =`,
  },
  ...[
    '  appendBoundary(event: SessionEvent): ReadonlySet<number> {',
    '  appendNonBoundary(event: SessionEventLike): void {',
    '  removeAssistantTransients(events: readonly AssistantLiveChunkEvent[]): void {',
    "    event: SessionEvent<'assistant/message'> | SessionEvent<'assistant/attempt'>,\n  ): void {",
  ].map(expect => ({
    expect,
    replace: expect + '\n    this.prefixRebuildSafe = false',
  })),
]

export const ASSEMBLER_PREFIX_EDIT = {
  expect: '    const changedLocations = this.locationIndex.rebuild(this.sortedInputs())',
  replace: '    const changedLocations = this.locationIndex.rebuild(fresh, () => this.sortedInputs())',
}

const CHAT_PREFIX_EDITS = [
  {
    expect: `  rebuild(order: readonly string[], store: ChatNodeStore): readonly number[] {
    const turns = new Map<number, string[]>()
    const steps = new Map<string, string[]>()
    const positions = new Map<string, GroupNodePosition>()
    const changedTurns = new Set<number>()
    for (const [index, key] of order.entries()) {`,
    replace: `  rebuild(order: readonly string[], store: ChatNodeStore, prefixLength?: number): readonly number[] {
    const turns = new Map<number, string[]>()
    const steps = new Map<string, string[]>()
    const positions = prefixLength === undefined ? new Map<string, GroupNodePosition>() : this.positions
    const changedTurns = new Set<number>()
    // In a disjoint prefix only the new keys and the former head acquire
    // new neighbours. The former head keeps its Turn/Step membership.
    const count = prefixLength === undefined ? order.length : Math.min(order.length, prefixLength + 1)
    for (let index = 0; index < count; index++) {
      const key = order[index]!`,
  },
  {
    expect:
      '      if (coordinates.turn === undefined) continue\n      const turnKeys = turns.get(coordinates.turn) ?? []',
    replace:
      '      if (coordinates.turn === undefined || index === prefixLength) continue\n      const turnKeys = turns.get(coordinates.turn) ?? []',
  },
  {
    expect: '    for (const [key, position] of this.positions) {\n      if (!positions.has(key)',
    replace: `    if (prefixLength !== undefined) {
      for (const [turn, keys] of turns) this.turns.set(turn, keys)
      for (const [step, keys] of steps) this.steps.set(step, keys)
      return [...changedTurns]
    }
    for (const [key, position] of this.positions) {
      if (!positions.has(key)`,
  },
  {
    expect: `    nodes: ChatNodeStore,
  ): void {
    const next: TurnNavigationItem[] = []`,
    replace: `    nodes: ChatNodeStore,
    changed?: ReadonlySet<number>,
  ): void {
    const next: TurnNavigationItem[] = []`,
  },
  {
    expect: `    for (const turn of timeline.turnOrder) {
      const derived = turnNavigationItem(turn, locations, nodes)`,
    replace: `    for (const turn of timeline.turnOrder) {
      const derived = changed === undefined || changed.has(turn) ? turnNavigationItem(turn, locations, nodes) : this.byTurn.get(turn)`,
  },
  {
    expect: '  private order: readonly string[] = EMPTY_KEYS',
    replace: '  private order: readonly string[] = EMPTY_KEYS\n  private earliestAnchor = Infinity',
  },
  {
    expect: '    this.order = orderedVisibleChatNodes(nodes).map(node => node.key)',
    replace: '    this.order = this.visibleOrder(nodes)',
  },
  {
    expect: `    this.store.upsert(upserts)
    let changedTurnOrders: readonly number[] = EMPTY_TURNS
    if (structural) {
      const next = orderedVisibleChatNodes(this.store.values()).map(node => node.key)
      this.order = sameReferences(this.order, next) ? this.order : next
      changedTurnOrders = this.locations.rebuild(this.order, this.store)
    }`,
    replace: `    const prefix = structural && this.order.length > 0 && changes.every(({ previous, current }) => {
      if (previous !== undefined || current.anchorSeq >= this.earliestAnchor) return false
      const turn = locationCoordinates(current.location).turn
      if (turn !== undefined && this.locations.getTurn(turn).length > 0) return false
      return current.kind !== 'turn-process'
        || this.locations.getTurn((current as ChatNode<'turn-process'>).data.turn).length === 0
    })
    this.store.upsert(upserts)
    let changedTurnOrders: readonly number[] = EMPTY_TURNS
    if (prefix) {
      const before = this.earliestAnchor
      const keys = this.visibleOrder(upserts)
      this.earliestAnchor = Math.min(before, this.earliestAnchor)
      if (keys.length > 0) {
        this.order = [...keys, ...this.order]
        changedTurnOrders = this.locations.rebuild(this.order, this.store, keys.length)
      }
    } else if (structural) {
      const next = this.visibleOrder(this.store.values())
      this.order = sameReferences(this.order, next) ? this.order : next
      changedTurnOrders = this.locations.rebuild(this.order, this.store)
    }`,
  },
  {
    expect: `    if (structural || input.timeline !== this.timeline) {
      this.navigation.rebuild(input.timeline, this.locations, this.store)`,
    replace: `    if (structural || input.timeline !== this.timeline) {
      const changed = prefix && input.changedTurns !== undefined
        ? new Set([...input.changedTurns, ...changedTurnOrders]) : undefined
      this.navigation.rebuild(input.timeline, this.locations, this.store, changed)`,
  },
  {
    expect: '  groupInput(): ConversationGroupInput<ChatConversationViewNode> {',
    replace: `  private visibleOrder(nodes: readonly ChatConversationViewNode[]): readonly string[] {
    this.earliestAnchor = Infinity
    return orderedVisibleChatNodes(nodes).map(node => {
      this.earliestAnchor = Math.min(this.earliestAnchor, node.anchorSeq)
      return node.key
    })
  }

  groupInput(): ConversationGroupInput<ChatConversationViewNode> {`,
  },
]

const CHAT_FLOW_WINDOW_EDITS = [
  {
    expect: `import type { ChatFlowSlotProps } from '../contract/slots.ts'`,
    replace: `import type { ChatFlowSlotProps } from '../contract/slots.ts'
import type { TranscriptGroupMemory, TranscriptWindowPlan } from '@dsh-chamber/renderer/transcript-window'

declare module '../contract/slots.ts' {
  interface ChatFlowOwnerProps {
    readonly chamberTranscript?: TranscriptWindowPlan | undefined
    readonly chamberTranscriptGroups?: TranscriptGroupMemory | undefined
  }
}`,
  },
  {
    expect: `  entries, pendingInputs, lastInputTurn, deferCollapse,`,
    replace: `  entries, pendingInputs, lastInputTurn, deferCollapse, chamberTranscript, chamberTranscriptGroups,`,
  },
  {
    expect: `  const rows = entries.map((entry) => {`,
    replace: `  const renderRow = (entry: ChatFlowSlotProps['entries'][number]): ReactElement => {`,
  },
  {
    expect: '          useChatGroup={useChatGroup} useGroupHeaderAction={useGroupHeaderAction} />',
    replace:
      '          useChatGroup={useChatGroup} useGroupHeaderAction={useGroupHeaderAction} chamberMemory={chamberTranscriptGroups} />',
  },
  {
    expect: `  })
  // Transcript echoes open the running Turn`,
    replace: `  }
  const rows = chamberTranscript === undefined ? entries.map(renderRow) : []
  if (chamberTranscript !== undefined) {
    let previousEnd = 0
    for (const { start, end, space } of chamberTranscript.ranges) {
      if (space > 0) {
        // Keep the large spacer before the live tail through a jump to the
        // floor. Replacing it can momentarily clamp WebKit to the old tail.
        const key = end === entries.length ? 'transcript-tail-space' : 'space:' + chatRenderKey(entries[start]!)
        rows.push(<div key={key} aria-hidden="true"
          data-chamber-transcript-gap={previousEnd} data-chamber-transcript-next={start}
          style={{ height: space, flex: 'none', marginTop: 0, overflowAnchor: 'none' }} />)
      }
      for (let index = start; index < end; index++) rows.push(renderRow(entries[index]!))
      previousEnd = end
    }
  }
  // Transcript echoes open the running Turn`,
  },
]

const CHAT_GROUP_WINDOW_EDITS = [
  {
    expect: "import { useDisclosure } from './use-disclosure.ts'",
    replace:
      "import { useTranscriptGroupBody, useTranscriptGroupOpen, type TranscriptGroupMemory } from '@dsh-chamber/renderer/transcript-window'",
  },
  {
    expect:
      "  readonly groupKey: GroupKey\n  readonly useChatGroup: ChatFlowSlotProps['useChatGroup']\n  readonly useGroupHeaderAction:",
    replace:
      "  readonly groupKey: GroupKey\n  readonly chamberMemory?: TranscriptGroupMemory | undefined\n  readonly useChatGroup: ChatFlowSlotProps['useChatGroup']\n  readonly useGroupHeaderAction:",
  },
  {
    expect: 'function ChatGroupSeat({ groupKey, useChatGroup, useGroupHeaderAction, ...props }',
    replace: 'function ChatGroupSeat({ groupKey, useChatGroup, useGroupHeaderAction, chamberMemory, ...props }',
  },
  {
    expect: '  const { expanded: open, setExpanded: setOpen } = useDisclosure()',
    replace: '  const { open, setOpen } = useTranscriptGroupOpen(chamberMemory, groupKey)',
  },
  {
    expect: '  const bodyRef = props.useGroupAction(grouped && !open, reveal)',
    replace: '  const bodyHidden = grouped && !open\n  const bodyRef = props.useGroupAction(bodyHidden, reveal)',
  },
  {
    expect: '  const { edges, events, initialize } = useProcessScroll(bodyRef, contentRef, open, grouped)',
    replace: `  const { edges, events, initialize } = useProcessScroll(bodyRef, contentRef, open, grouped)
  const { mountMembers, onScroll } = useTranscriptGroupBody({
    memory: chamberMemory, groupKey, rootRef, bodyRef, completed: closed === true, outerHidden, bodyHidden,
    scrollable: grouped && open && !outerHidden, revealOuter, revealBody: reveal, onProcessScroll: events.onScroll,
  })`,
  },
  {
    expect: '          <GroupMembers {...props} members={members} />',
    replace: '          {mountMembers && <GroupMembers {...props} members={members} />}',
  },
  {
    expect: '        {...events}>',
    replace: '        {...events} onScroll={onScroll}>',
  },
]

export const CHAT_VIEW_WINDOW_EDITS = [
  {
    expect: `import { useCallback, useEffect, useMemo, useRef, useState } from 'react'`,
    replace: `import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { TranscriptFind } from '@dsh-chamber/renderer/transcript-find'
import { useTranscriptWindow } from '@dsh-chamber/renderer/transcript-window'`,
  },
  {
    expect: `  const groupedEntries = useConversation(snapshot => snapshot.views.grouped('chat')?.entries)`,
    replace: `  const groupedView = useConversation(snapshot => snapshot.views.grouped('chat'))
  const groupedEntries = useConversation(snapshot => snapshot.views.grouped('chat')?.entries)`,
  },
  {
    expect: `  const interactionSurfaceRef = useRef<HTMLDivElement>(null)`,
    replace: `  const groupIndex = useCallback((key: string): number | undefined => {
    if (groupedView === undefined) return undefined
    const index = entries.findIndex(entry => entry.kind === 'group'
      && groupedView.groupSource(entry.key).getSnapshot()?.members.some(member => member.key === key
        || (member.groupPart !== undefined && JSON.stringify([member.key, member.groupPart]) === key)))
    return index < 0 ? undefined : index
  }, [entries, groupedView])
  const restoreKey = scroll.initialized ? undefined : chatScroll.read()?.anchorKey
  const readingPending = restoreKey !== undefined && openState !== 'error'
  const { plan: chamberTranscript, reveal, groups: chamberTranscriptGroups, copyNotice } = useTranscriptWindow({
    entries, columnRef: scroll.columnRef, listRef: scroll.listRef, sessionId, presentation: transcriptView,
    restoreKey, groupIndex,
    motionActive: scroll.transcriptMotionActive,
  })
  useLayoutEffect(() => scroll.bindTranscriptMaterializer(reveal), [scroll.bindTranscriptMaterializer, reveal])
  const previousWindow = useRef(chamberTranscript)
  useLayoutEffect(() => {
    if (chamberTranscript !== undefined || previousWindow.current !== undefined) scroll.transcriptWindowCommitted()
    previousWindow.current = chamberTranscript
  }, [chamberTranscript, scroll.transcriptWindowCommitted])
  const interactionSurfaceRef = useRef<HTMLDivElement>(null)`,
  },
  {
    expect: `        data-conversation-overscroll="none" data-conversation-scroll-anchor={scroll.followingTail ? 'none' : undefined}>`,
    replace: `        data-chamber-reading-pending={readingPending ? '' : undefined}
        data-conversation-overscroll="none" data-conversation-scroll-anchor={scroll.followingTail || readingPending ? 'none' : undefined}>`,
  },
  {
    expect: `    <div className={css.frame}>
      {scroll.initialized && (`,
    replace: `    <div className={css.frame}>
      <TranscriptFind key={sessionId} columnRef={scroll.columnRef} order={order} nodes={nodeStore}
        locate={scroll.locateTranscriptMatch} />
      {copyNotice !== undefined && <div className="chamber-transcript-copy-notice" role="status">{copyNotice}</div>}
      {scroll.initialized && (`,
  },
]

export const TRANSCRIPT_PATCHES = Object.freeze(
  [
    [
      'ui-conversation',
      'conversation/location-index.ts',
      LOCATION_PREFIX_EDITS,
      'Paired Swift WKWebView replay, three runs per arm with six pages of 250 events each after 2,200 loaded Chat rows. The Location index fell from 4–6 ms per page to 0–1 ms at timer resolution, and indexed 250 events instead of 11,250–12,500. Reuse the suffix index for a disjoint, closed prefix and rebuild across ambiguous boundaries.',
      'Retire with the assembler call when the upstream index can prepend an independently closed location window.',
    ],
    [
      'ui-chat',
      'conversation-nodes/chat-snapshot-builder.ts',
      CHAT_PREFIX_EDITS,
      'In the same Swift WKWebView replay, ChatSnapshotBuilder.apply fell from 4–6 ms per page to 0–2 ms. Insert and index the 50 new nodes, repair the head neighbour, and re-derive only the affected rail items. Shared turns and altered existing nodes continue through the complete builder.',
      'Retire when the upstream Chat builder incrementally orders and indexes a standalone older prefix.',
    ],
    [
      'ui-chat',
      'chat/ChatFlow.tsx',
      CHAT_FLOW_WINDOW_EDITS,
      'In three same-display Swift WKWebView replays per arm with the real ChatView and fixed 50-row pages, six pages after 2,200 loaded rows left 46,676 transcript elements at the floor before the fix and 1,500 with bounded mounting. Page-to-second-frame was 65–88 ms before and 23–25 ms after, with the same keyed reader anchor. A separate replay exercised a loaded Turn jump, saved-position restore, and selection. Find now searches the loaded model and mounts the match window instead of the full transcript.',
      'Retire the Flow and scroll adapters once the upstream Chat owns bounded mounting with semantic jumps, prepends and read-position restoration.',
    ],
    [
      'ui-chat',
      'chat/ChatGroupSeat.tsx',
      CHAT_GROUP_WINDOW_EDITS,
      'The outer window cannot bound the children of a hidden process group. In the paired WKWebView replay, 48 collapsed groups went from 35,280 elements to 720, and 96 groups went from 58,801 to 1,201. Release completed group members after the native fold hides the body. Preserve live seats, inner scroll and the existing disclosure actions for semantic navigation.',
      'Retire when upstream releases hidden completed process members while retaining scroll memory and semantic reveal across the window.',
    ],
  ].map(([pkg, path, edits, reason, noRetireForm]) =>
    Object.freeze({
      idSuffixes: Object.freeze([`dsh-client-${pkg}/src/client/${path}`, `packages/client/${pkg}/src/client/${path}`]),
      vendorFile: `dsh-client-${pkg}/src/client/${path}`,
      edits: Object.freeze(edits),
      reason,
      noRetireForm,
    }),
  ),
)
