import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { getSessionSelection, type SessionSelection } from '@dsh-chamber/dsh-chamber-client-core/open-intent'

const BLANK_ROW_GLIDE_MS = 200

const closedSlot: Keyframe = {
  height: '0px',
  paddingTop: '0px',
  paddingBottom: '0px',
  marginTop: '0px',
  marginBottom: '0px',
  opacity: 0,
  clipPath: 'inset(0)',
}
const openSlot: Keyframe = { opacity: 1, clipPath: 'inset(0)' }

let pendingEntrance: SessionSelection | undefined

/** Called after dispatch, when the renderer owns the actual session navigation. */
export function rememberCrossSourceBlankEntrance(
  fromSource: string | undefined,
  sourceId: string,
  sessionId: string,
): void {
  const selection = getSessionSelection()
  if (
    fromSource !== undefined &&
    fromSource !== sourceId &&
    selection?.sourceId === sourceId &&
    selection.sessionId === sessionId
  ) {
    pendingEntrance = selection
  }
}

/** The incoming shell can expand a newly created row without a prior layout. */
export function useBlankRowEntrance(
  server: ChamberServerAggregate,
  currentId: string | undefined,
  ready: boolean,
  section: RefObject<HTMLElement | null>,
  onMotion: () => void,
): string | undefined {
  const entrance = useRef<{ row: HTMLElement; animation: Animation } | undefined>(undefined)
  const target = pendingEntrance
  const key =
    ready &&
    target !== undefined &&
    !target.signal.aborted &&
    target.sourceId === server.id &&
    target.sourceFingerprint === server.sourceFingerprint &&
    target.sessionId === currentId
      ? `session:${target.sessionId}`
      : undefined

  useLayoutEffect(() => {
    const root = section.current
    const previous = entrance.current
    if (previous !== undefined && (!ready || !root?.contains(previous.row))) {
      previous.animation.cancel()
      entrance.current = undefined
    }
    if (!ready || root === null) return
    if (key !== undefined && target !== undefined && target === pendingEntrance && !target.signal.aborted) {
      const row = root.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"][data-chamber-blank]`)
      if (row !== null) {
        pendingEntrance = undefined
        if (typeof row.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          previous?.animation.cancel()
          const animation = row.animate([closedSlot, openSlot], {
            duration: BLANK_ROW_GLIDE_MS,
            easing: 'ease-out',
            fill: 'both',
          })
          entrance.current = { row, animation }
          animation.onfinish = () => {
            animation.cancel()
            if (entrance.current?.animation === animation) entrance.current = undefined
          }
          onMotion()
        }
      }
    }
  })
  useLayoutEffect(() => () => entrance.current?.animation.cancel(), [])
  return key
}
