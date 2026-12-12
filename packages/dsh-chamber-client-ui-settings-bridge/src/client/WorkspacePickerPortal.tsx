import { useId, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ANCHOR_STYLE } from './bridge-primitives.ts'
import { WORKSPACE_PICKER_FACTORY, type WorkspacePickerSeat } from './workspace-picker-seat.ts'

/** Place the official occurrence in the calling dialog, preserving its anchor and focus scope. */
export function WorkspacePickerTarget({ seat, input }: { seat: WorkspacePickerSeat; input: object }) {
  const target = useRef<HTMLDivElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    if (target.current) return seat.mount({ id, target: target.current, input })
  }, [seat, id, input])
  return <div ref={target} style={ANCHOR_STYLE} />
}

/** Only this child subscribes so updating a picker cannot re-render the panel that called it. */
export function WorkspacePickerHost({
  seat,
  render,
}: {
  seat: WorkspacePickerSeat
  render: (name: typeof WORKSPACE_PICKER_FACTORY, input: object) => ReactNode
}) {
  const occurrences = useSyncExternalStore(seat.subscribe, seat.snapshot)
  return (
    <>{occurrences.map(({ id, target, input }) => createPortal(render(WORKSPACE_PICKER_FACTORY, input), target, id))}</>
  )
}
