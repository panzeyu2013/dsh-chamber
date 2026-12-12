import { IconEllipsisOutlineRegular, isBehindModal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ContextMenuTarget } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { useSidebarRow } from './sidebar-context.ts'
import cc from './sidebar-chamber.module.css'

/** The shared row owns its trigger. The painted source still owns the popup. */
export function SidebarRowMenuButton({
  target,
  label,
  opener,
  expanded,
}: {
  target: ContextMenuTarget
  label: string
  opener: string
  expanded: boolean
}) {
  const { toggleRowMenu } = useSidebarRow()
  return (
    <button
      type="button"
      className={cc.rowMenuButton}
      data-context-menu-trigger=""
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={expanded}
      onPointerDown={event => {
        event.stopPropagation()
      }}
      onClick={event => {
        event.stopPropagation()
        const button = event.currentTarget
        if (isBehindModal(button)) return
        button.focus({ preventScroll: true })
        const rect = button.getBoundingClientRect()
        toggleRowMenu(target, { x: rect.left, y: rect.bottom }, opener)
      }}
    >
      <IconEllipsisOutlineRegular size={14} />
    </button>
  )
}
