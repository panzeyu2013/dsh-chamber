/**
 * The shared navigation is a physical child managed by another React root.
 * Track the painted column itself. An ancestor :hover selector would make
 * Blink check every row's hover descendants when crossing the column edge.
 */
export function bindSidebarColumn(column: HTMLElement, onFocus: (event: FocusEvent) => void): () => void {
  const mark = (inside: boolean) => column.toggleAttribute('data-chamber-sidebar-pointed', inside)
  const enter = () => mark(true)
  const leave = () => mark(false)

  // The pointer can already be over the revealed source without moving.
  mark(column.matches(':hover'))
  column.addEventListener('pointerenter', enter)
  column.addEventListener('pointerleave', leave)
  column.addEventListener('focusin', onFocus)
  return () => {
    column.removeEventListener('pointerenter', enter)
    column.removeEventListener('pointerleave', leave)
    column.removeEventListener('focusin', onFocus)
    leave()
  }
}
