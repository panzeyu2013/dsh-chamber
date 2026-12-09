import { useCallback, useLayoutEffect, useMemo, useState, type RefObject } from 'react'
import { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'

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

export type TranscriptGroupMemory = Map<string, { top: number }>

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
  selection: readonly string[]
  focus?: string | undefined
}

const INITIAL_STATE: TranscriptState = { selection: [] }

/** Keep the real keyed seats near the reader. Space for other seats is represented by merged gaps. */
export function useTranscriptWindow({
  entries, columnRef, listRef, sessionId, presentation, restoreKey, groupIndex, motionActive,
}: TranscriptWindowInput): {
  readonly plan: TranscriptWindowPlan | undefined
  readonly reveal: (key: string) => boolean
  readonly groups: TranscriptGroupMemory
} {
  const [position, setPosition] = useState({ sessionId, state: INITIAL_STATE })
  const state = position.sessionId === sessionId ? position.state : INITIAL_STATE
  const update = useCallback((change: (current: TranscriptState) => TranscriptState) => {
    setPosition(previous => {
      const current = previous.sessionId === sessionId ? previous.state : INITIAL_STATE
      const next = change(current)
      return previous.sessionId === sessionId && next === current ? previous : { sessionId, state: next }
    })
  }, [sessionId])
  const sizes = useMemo(() => new Map<string, number>(), [sessionId, presentation])
  const groups = useMemo<TranscriptGroupMemory>(() => new Map(), [sessionId])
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
    const selected = state.selection.map(indexOf).filter(value => value !== undefined)
    const focus = indexOf(state.focus)
    const retain: RowRange[] = []
    if (selected.length > 0) retain.push({ start: Math.min(...selected), end: Math.max(...selected) + 1 })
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
    if (plan === undefined || index === undefined || plan.ranges.some(({ start, end }) => index >= start && index < end)) return false
    update(current => current.middle === keys[index] ? current : { ...current, middle: keys[index] })
    return true
  }, [indexOf, keys, plan, update])

  useLayoutEffect(() => {
    const column = columnRef.current
    const list = listRef.current
    if (!enabled || column === null || list === null) return
    const page = column.ownerDocument
    const scroller = list.closest<HTMLElement>('[data-conversation-scroll]') ?? list
    const source = column.closest<HTMLElement>('[data-instance]')?.dataset.instance
    const ownsInteraction = (): boolean => source === undefined || source === getPaintedSource()
    let frame: number | undefined
    let measure = true

    const rowKey = (node: Node | null): string | undefined => {
      if (node === null || !column.contains(node)) return undefined
      const element = node instanceof Element ? node : node.parentElement
      // A group is one outer row, including selection within its process body.
      return element?.closest<HTMLElement>('[data-chat-group-key]')?.dataset.chatAnchorKey
        ?? element?.closest<HTMLElement>('[data-chat-anchor-key]')?.dataset.chatAnchorKey
    }
    const retainInteraction = (): void => {
      const active = ownsInteraction()
      const selection = active ? page.getSelection() : null
      const start = rowKey(selection?.anchorNode ?? null)
      const end = rowKey(selection?.focusNode ?? null)
      const selected = selection?.isCollapsed === false && start !== undefined && end !== undefined ? [start, end] : []
      const focus = active ? rowKey(page.activeElement) : undefined
      update(current => current.focus === focus && selected.length === current.selection.length
        && selected.every((key, index) => key === current.selection[index]) ? current : { ...current, selection: selected, focus })
    }
    const sample = (): void => {
      frame = undefined
      const height = scroller.clientHeight
      if (plan === undefined || height === 0 || motionActive()) return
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

    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      measure = true
      schedule()
    })
    if (plan !== undefined) {
      observer?.observe(column)
      observer?.observe(scroller)
      scroller.addEventListener('scroll', schedule, { passive: true })
      schedule()
    }
    page.addEventListener('selectionchange', retainInteraction)
    column.addEventListener('focusin', retainInteraction)
    column.addEventListener('focusout', retainInteraction)
    const unsubscribe = subscribePaintedSource(() => {
      if (!ownsInteraction()) retainInteraction()
    })
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      observer?.disconnect()
      scroller.removeEventListener('scroll', schedule)
      page.removeEventListener('selectionchange', retainInteraction)
      column.removeEventListener('focusin', retainInteraction)
      column.removeEventListener('focusout', retainInteraction)
      unsubscribe()
    }
  }, [columnRef, enabled, geometry, indices, keys, listRef, motionActive, plan, sizes, update])

  return { plan, reveal, groups }
}
