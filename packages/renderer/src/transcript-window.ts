import { useCallback, useLayoutEffect, useMemo, useState, type RefObject, type UIEventHandler } from 'react'
import { bindPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { frameText, readDocumentLocale } from './locales.ts'

const WINDOW_ROWS = 80
const WINDOW_MARGIN = 16
const LIVE_ROWS = 12
const ESTIMATED_ROW_PX = 72

interface RowRange {
  readonly start: number
  readonly end: number
}

interface RenderRange extends RowRange {
  readonly space: number
}

export interface TranscriptWindowPlan {
  readonly ranges: readonly RenderRange[]
  readonly offsets: Float64Array
}

export interface TranscriptGroupMemory {
  readonly open: Map<string, { top: number }>
  readonly reveal: Map<string, () => boolean>
}

/** Keep disclosure state by group key when its seat leaves the window. */
export function useTranscriptGroupOpen(memory: TranscriptGroupMemory | undefined, groupKey: string) {
  const [open, setOpenState] = useState(() => memory?.open.has(groupKey) === true)
  const setOpen = useCallback((next: boolean) => {
    if (memory !== undefined) {
      if (!next) memory.open.delete(groupKey)
      else if (!memory.open.has(groupKey)) memory.open.set(groupKey, { top: 0 })
    }
    setOpenState(next)
  }, [memory, groupKey])
  return { open, setOpen }
}

/** Keep visible members through the fold motion and release them once it hides the body. */
function useTranscriptGroupMembers(
  rootRef: RefObject<HTMLElement | null>, bodyRef: RefObject<HTMLElement | null>,
  outerHidden: boolean, bodyHidden: boolean,
): boolean {
  const visible = !outerHidden && !bodyHidden
  const [retained, setRetained] = useState(visible)
  if (visible && !retained) setRetained(true)
  useLayoutEffect(() => {
    if (visible || !retained) return
    const roots = [outerHidden ? rootRef.current : null, bodyHidden ? bodyRef.current : null]
      .filter(root => root !== null)
    const release = (): boolean => {
      if (roots.length > 0 && !roots.some(root => root.hasAttribute('hidden'))) return false
      setRetained(false)
      return true
    }
    if (release()) return
    const observer = new MutationObserver(() => { if (release()) observer.disconnect() })
    for (const root of roots) observer.observe(root, { attributes: true, attributeFilter: ['hidden'] })
    return () => { observer.disconnect() }
  }, [rootRef, bodyRef, outerHidden, bodyHidden, visible, retained])
  return visible || retained
}

interface TranscriptGroupBodyInput {
  readonly memory: TranscriptGroupMemory | undefined
  readonly groupKey: string
  readonly rootRef: RefObject<HTMLDivElement | null>
  readonly bodyRef: RefObject<HTMLDivElement | null>
  readonly completed: boolean
  readonly outerHidden: boolean
  readonly bodyHidden: boolean
  readonly scrollable: boolean
  readonly revealOuter: () => void
  readonly revealBody: () => void
  readonly onProcessScroll: UIEventHandler<HTMLDivElement> | undefined
}

/** Restore the open body's position and expose its members to transcript find and restore. */
export function useTranscriptGroupBody({
  memory, groupKey, rootRef, bodyRef, completed, outerHidden, bodyHidden,
  scrollable, revealOuter, revealBody, onProcessScroll,
}: TranscriptGroupBodyInput) {
  const mountMembers = useTranscriptGroupMembers(rootRef, bodyRef, completed && outerHidden, completed && bodyHidden)
  useLayoutEffect(() => {
    const saved = memory?.open.get(groupKey)
    if (scrollable && saved !== undefined && bodyRef.current !== null) bodyRef.current.scrollTop = saved.top
  }, [bodyRef, groupKey, memory, scrollable])
  useLayoutEffect(() => {
    if (memory === undefined) return
    const reveal = (): boolean => {
      if (outerHidden) revealOuter()
      if (bodyHidden) revealBody()
      return outerHidden || bodyHidden
    }
    memory.reveal.set(groupKey, reveal)
    return () => {
      if (memory.reveal.get(groupKey) === reveal) memory.reveal.delete(groupKey)
    }
  }, [bodyHidden, groupKey, memory, outerHidden, revealBody, revealOuter])
  const onScroll = useCallback<UIEventHandler<HTMLDivElement>>(event => {
    onProcessScroll?.(event)
    const saved = memory?.open.get(groupKey)
    if (scrollable && saved !== undefined) saved.top = event.currentTarget.scrollTop
  }, [groupKey, memory, onProcessScroll, scrollable])
  return { mountMembers, onScroll }
}

interface TranscriptEntry {
  readonly kind: 'group' | 'node'
  readonly key: string
  readonly groupPart?: string
}

interface TranscriptWindowInput {
  readonly entries: readonly TranscriptEntry[]
  readonly columnRef: RefObject<HTMLElement | null>
  readonly listRef: RefObject<HTMLElement | null>
  readonly sessionId: string
  readonly presentation: string
  readonly restoreKey: string | undefined
  readonly groupIndex: (key: string) => number | undefined
  readonly motionActive: () => boolean
}

function flowKey(entry: TranscriptEntry): string {
  return entry.kind === 'group' ? `group:${entry.key}`
    : entry.groupPart === undefined || entry.groupPart === 'response' ? entry.key
    : JSON.stringify([entry.key, entry.groupPart])
}

function renderPlan(
  keys: readonly string[], sizes: ReadonlyMap<string, number>, middle: number | undefined,
  retain: readonly RowRange[],
): TranscriptWindowPlan {
  const count = keys.length
  const start = Math.max(0, Math.min(count - WINDOW_ROWS, (middle ?? count) - WINDOW_ROWS / 2))
  const windows = [{ start, end: start + WINDOW_ROWS }, { start: count - LIVE_ROWS, end: count }, ...retain]
  windows.sort((left, right) => left.start - right.start)
  const offsets = new Float64Array(count + 1)
  for (const [index, key] of keys.entries()) offsets[index + 1] = offsets[index]! + (sizes.get(key) ?? ESTIMATED_ROW_PX)
  const ranges: RenderRange[] = []
  let end = 0
  for (const range of windows) {
    const previous = ranges.at(-1)
    if (previous !== undefined && range.start <= previous.end) {
      const nextEnd = Math.max(previous.end, range.end)
      ranges[ranges.length - 1] = { ...previous, end: nextEnd }
      end = nextEnd
    } else {
      ranges.push({ ...range, space: offsets[range.start]! - offsets[end]! })
      end = range.end
    }
  }
  return { ranges, offsets }
}

function gapIndex(plan: TranscriptWindowPlan, from: number, to: number, distance: number): number {
  const target = plan.offsets[from]! + distance
  while (from < to) {
    const index = (from + to) >>> 1
    if (plan.offsets[index + 1]! > target) to = index
    else from = index + 1
  }
  return from
}

function flowChildren(column: HTMLElement): readonly HTMLElement[] {
  const flow = column.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? column
  return Array.from(flow.children) as HTMLElement[]
}

interface TranscriptState {
  middle?: string | undefined
  selection?: readonly [string | undefined, string | undefined] | undefined
  focus?: string | undefined
}

const INITIAL_STATE: TranscriptState = {}

/** Keep the real keyed seats near the reader. Space for other seats is represented by merged gaps. */
export function useTranscriptWindow({
  entries, columnRef, listRef, sessionId, presentation, restoreKey, groupIndex, motionActive,
}: TranscriptWindowInput): {
  readonly plan: TranscriptWindowPlan | undefined
  readonly reveal: (key: string) => boolean
  readonly groups: TranscriptGroupMemory
  readonly copyNotice: string | undefined
} {
  const [position, setPosition] = useState({ sessionId, state: INITIAL_STATE })
  const [copyLimitedSession, setCopyLimitedSession] = useState<string>()
  const state = position.sessionId === sessionId ? position.state : INITIAL_STATE
  const update = useCallback((change: (current: TranscriptState) => TranscriptState) => {
    setPosition(previous => {
      const current = previous.sessionId === sessionId ? previous.state : INITIAL_STATE
      const next = change(current)
      return previous.sessionId === sessionId && next === current ? previous : { sessionId, state: next }
    })
  }, [sessionId])
  const sizes = useMemo(() => new Map<string, number>(), [sessionId, presentation])
  const groups = useMemo<TranscriptGroupMemory>(() => ({ open: new Map(), reveal: new Map() }), [sessionId])
  const geometry = useMemo(() => ({ width: 0 }), [sizes])
  const keys = useMemo(() => entries.map(flowKey), [entries])
  const indices = useMemo(() => {
    const result = new Map<string, number>()
    keys.forEach((key, index) => { result.set(key, index) })
    return result
  }, [keys])
  const indexOf = useCallback((key: string | undefined) => key === undefined ? undefined
    : indices.get(key) ?? groupIndex(key), [indices, groupIndex])
  const enabled = entries.length > WINDOW_ROWS
    && (globalThis as { __dshChamberTranscriptWindow?: boolean }).__dshChamberTranscriptWindow !== false
  const plan = useMemo(() => {
    if (!enabled) return undefined
    const anchor = indexOf(state.selection?.[0])
    const endpoint = indexOf(state.selection?.[1])
    const focus = indexOf(state.focus)
    const retain: RowRange[] = []
    if (anchor !== undefined && endpoint !== undefined) {
      const start = Math.min(anchor, endpoint)
      const end = Math.max(anchor, endpoint) + 1
      if (end - start <= WINDOW_ROWS) retain.push({ start, end })
      else retain.push({ start, end: start + 1 }, { start: end - 1, end })
    } else {
      const selected = anchor ?? endpoint
      if (selected !== undefined) retain.push({ start: selected, end: selected + 1 })
    }
    if (focus !== undefined) retain.push({ start: focus, end: focus + 1 })
    return renderPlan(keys, sizes, indexOf(state.middle ?? restoreKey), retain)
  }, [enabled, keys, sizes, indexOf, restoreKey, state])
  useLayoutEffect(() => {
    const index = indexOf(restoreKey)
    if (enabled && index !== undefined) update(current => current.middle === undefined
      ? { ...current, middle: keys[index] } : current)
  }, [enabled, indexOf, keys, restoreKey, update])
  const reveal = useCallback((key: string): boolean => {
    const index = indexOf(key)
    if (index === undefined) return false
    if (plan !== undefined && !plan.ranges.some(({ start, end }) => index >= start && index < end)) {
      update(current => current.middle === keys[index] ? current : { ...current, middle: keys[index] })
      return true
    }
    const entry = entries[index]
    return entry?.kind === 'group' && key !== keys[index] && groups.reveal.get(entry.key)?.() === true
  }, [entries, groups, indexOf, keys, plan, update])

  // Keep one page-level selection and clipboard listener pair for the on-screen transcript.
  useLayoutEffect(() => {
    setCopyLimitedSession(undefined)
    const column = columnRef.current
    if (!enabled || column === null) return
    const page = column.ownerDocument
    const source = column.closest<HTMLElement>('[data-instance]')?.dataset.instance
    let disposed = false

    const rowKey = (node: Node | null): string | undefined => {
      if (node === null || !column.contains(node)) return undefined
      const element = node instanceof Element ? node : node.parentElement
      // A group is one outer row, including selection within its process body.
      return element?.closest<HTMLElement>('[data-chat-group-key]')?.dataset.chatAnchorKey
        ?? element?.closest<HTMLElement>('[data-chat-anchor-key]')?.dataset.chatAnchorKey
    }
    const retainInteraction = (): void => {
      const selection = page.getSelection()
      const start = rowKey(selection?.anchorNode ?? null)
      const end = rowKey(selection?.focusNode ?? null)
      const selected = selection?.isCollapsed === false && (start !== undefined || end !== undefined)
        ? [start, end] as const : undefined
      const focus = rowKey(page.activeElement)
      update(current => current.focus === focus && selected?.[0] === current.selection?.[0]
        && selected?.[1] === current.selection?.[1] ? current : { ...current, selection: selected, focus })
    }
    const selectionChanged = (): void => {
      setCopyLimitedSession(undefined)
      retainInteraction()
    }
    const guardCopy = (event: ClipboardEvent): void => {
      if (event.defaultPrevented) return
      const target = event.target as Element | null
      if (target?.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])') != null) return
      const selection = page.getSelection()
      if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return
      const range = selection.getRangeAt(0)
      if (!range.intersectsNode(column)) return
      const flow = column.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? column
      const incomplete = Array.from(flow.querySelectorAll(':scope > [data-chamber-transcript-gap]'))
        .some(gap => range.intersectsNode(gap))
      if (incomplete) event.preventDefault()
      setCopyLimitedSession(incomplete ? sessionId : undefined)
    }
    const unbind = bindPaintedSource(source, () => {
      page.addEventListener('selectionchange', selectionChanged)
      page.addEventListener('copy', guardCopy, true)
      column.addEventListener('focusin', retainInteraction)
      column.addEventListener('focusout', retainInteraction)
      retainInteraction()
      return () => {
        page.removeEventListener('selectionchange', selectionChanged)
        page.removeEventListener('copy', guardCopy, true)
        column.removeEventListener('focusin', retainInteraction)
        column.removeEventListener('focusout', retainInteraction)
        if (!disposed) {
          setCopyLimitedSession(undefined)
          update(current => current.focus === undefined && current.selection === undefined
            ? current : { middle: current.middle })
        }
      }
    })
    return () => {
      disposed = true
      unbind()
    }
  }, [columnRef, enabled, sessionId, update])

  useLayoutEffect(() => {
    const column = columnRef.current
    const list = listRef.current
    if (plan === undefined || column === null || list === null) return
    const scroller = list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
    const source = column.closest<HTMLElement>('[data-instance]')?.dataset.instance
    let frame: number | undefined
    let measure = true
    const sample = (): void => {
      frame = undefined
      const height = scroller.clientHeight
      if (height === 0 || motionActive()) return
      const line = scroller.getBoundingClientRect().top + Math.min(64, height / 5)
      if (measure) {
        const width = column.clientWidth
        if (width !== geometry.width) {
          geometry.width = width
          sizes.clear()
        }
      }
      const rows = flowChildren(column)
      let visible: number | undefined
      for (const row of rows) {
        const key = row.dataset.chatAnchorKey
        if (key !== undefined && indices.has(key) && (measure || visible === undefined)) {
          const rect = row.getBoundingClientRect()
          if (measure) {
            const size = Math.max(0, rect.height + (Number.parseFloat(getComputedStyle(row).marginTop) || 0))
            sizes.set(key, size)
          }
          if (visible === undefined && rect.height > 0 && rect.bottom > line) visible = indices.get(key)
        } else if (visible === undefined && row.dataset.chamberTranscriptGap !== undefined && !row.hidden) {
          const rect = row.getBoundingClientRect()
          if (rect.bottom > line) visible = gapIndex(plan, Number(row.dataset.chamberTranscriptGap),
            Number(row.dataset.chamberTranscriptNext), Math.max(0, line - rect.top))
        }
      }
      measure = false
      if (visible === undefined) return
      const index = visible
      const main = plan.ranges.find(range => index >= range.start && index < range.end)
      if (main !== undefined && (main.start === 0 || visible - main.start >= WINDOW_MARGIN)
        && (main.end === keys.length || main.end - visible > WINDOW_MARGIN)) return
      const middle = keys[visible]
      if (middle !== undefined) update(current => current.middle === middle ? current : { ...current, middle })
    }
    const schedule = (): void => { frame ??= requestAnimationFrame(sample) }

    return bindPaintedSource(source, () => {
      measure = true
      const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
        measure = true
        schedule()
      })
      observer?.observe(column)
      observer?.observe(scroller)
      scroller.addEventListener('scroll', schedule, { passive: true })
      schedule()
      return () => {
        if (frame !== undefined) cancelAnimationFrame(frame)
        frame = undefined
        observer?.disconnect()
        scroller.removeEventListener('scroll', schedule)
      }
    })
  }, [columnRef, geometry, indices, keys, listRef, motionActive, plan, sizes, update])

  const copyNotice = enabled && copyLimitedSession === sessionId
    ? frameText(readDocumentLocale(), 'transcriptCopy.partial') : undefined
  return { plan, reveal, groups, copyNotice }
}
