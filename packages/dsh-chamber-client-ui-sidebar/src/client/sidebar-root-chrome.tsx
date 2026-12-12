/** Sidebar shell chrome: the two panel-axis entry forms (the wide source
 *  header's compact action and the collapsed rail's upstream row), the region
 *  error boundary and the source-dot accent helper — presentational pieces that
 *  own no shell state. */

import { Component, useCallback, useId, useState, type CSSProperties, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  IconEllipsisOutlineRegular,
  IconPinFillRegular,
  Menu,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PanelSelectorHook, SidebarPanelMetadata, SidebarRootComponentProps } from './contract/slots.ts'
import { sourceAccentColor } from '@dsh-chamber/dsh-chamber-client-core/derive'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { FIXED_PANEL_ID } from './panel-pins.ts'
import css from './SidebarRoot.module.css'
import cc from './sidebar-chamber.module.css'

/** Selector hook over the registered panels (inject hooks compartment). */
export type PanelsHook = <Selected>(selector: (panels: readonly SidebarPanelMetadata[]) => Selected) => Selected

/**
 * Remote sources carry the derived accent (34% saturation, 61% lightness, matching
 * the workspace icon accents); the local source keeps the default dot. The color
 * survives only on the rail dots, the active-source left inset and the fold-toggle
 * glyph. ONE palette definition: shared/derive.ts sourceAccentColor.
 */
export function sourceDotStyle(server: ChamberServerAggregate): CSSProperties | undefined {
  const color = sourceAccentColor(server.id)
  return color === undefined ? undefined : { backgroundColor: color }
}

/**
 * Region-scoped error boundary around the chamber list: an unexpected render error
 * (e.g. an interaction state meeting a malformed projection) must never take the
 * whole shell down. A layout or source change lets a failed region retry.
 */
type ListBoundaryProps = { children: ReactNode; owner: string; wide: boolean }
type ListBoundaryState = Pick<ListBoundaryProps, 'owner' | 'wide'> & { error: Error | null }

export class ChamberListBoundary extends Component<ListBoundaryProps, ListBoundaryState> {
  state: ListBoundaryState = { error: null, owner: this.props.owner, wide: this.props.wide }

  static getDerivedStateFromProps(
    { owner, wide }: ListBoundaryProps,
    state: ListBoundaryState,
  ): ListBoundaryState | null {
    return owner === state.owner && wide === state.wide ? null : { error: null, owner, wide }
  }

  static getDerivedStateFromError(error: Error): Pick<ListBoundaryState, 'error'> {
    return { error }
  }

  render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div className={cc.boundaryError} role="alert">
          {String(this.state.error.message || this.state.error)}
        </div>
      )
    }
    return this.props.children
  }
}

/** One panel row for the collapsed rail axis (the wide column renders the compact
 *  `PanelHeaderEntry` instead): it subscribes only to its own selection state, so
 *  a panel switch re-renders the affected rows instead of the whole column. This is
 *  the upstream row's RAIL form only — the upstream wide half (16px glyph, title
 *  span, `disabled` tooltip) can never render here since the wide entry moved into
 *  the source header, so the wide half is not carried here. */
export function PanelRow({
  id,
  label,
  usePanelInfo,
  selectPanel,
  renderFactorySlot,
}: {
  id: SidebarPanelMetadata['id']
  label: string
  usePanelInfo: PanelSelectorHook
  selectPanel: (id: SidebarPanelMetadata['id']) => void
  renderFactorySlot: SidebarRootComponentProps['renderFactorySlot']
}) {
  const active = usePanelInfo(info => info.activePanelId === id)
  const trailing = useId()
  return (
    <Tooltip label={label} delayMs={500}>
      <button
        type="button"
        className={clsx(css.panelRow, active && css.panelActive)}
        aria-label={label}
        aria-describedby={trailing}
        aria-current={active ? 'page' : undefined}
        onClick={() => {
          selectPanel(id)
        }}
      >
        <span className={css.panelGlyph} aria-hidden="true">
          {renderFactorySlot('sidebar.panel.icon', { id, size: 18, active })}
        </span>
        <span id={trailing} className={css.panelBadge}>
          {renderFactorySlot('sidebar.panel.trailing', { id, wide: false, active })}
        </span>
      </button>
    </Tooltip>
  )
}

/**
 * One panel entry as a source-header action (design 05 §2 / design 06 §4.7):
 * the WIDE column renders each `sidebar.panellist` registration as a compact
 * action in the header of the source that owns it, left of the view options.
 * It rides the header's `.sourceActions` cluster, so it is `display:none` at
 * rest and appears with its neighbours on hover or keyboard focus — the same
 * reveal discipline as the view-options button. The glyph still comes from the
 * list contract's owner props and the click forwards to the injected
 * `selectPanel`, exactly like the rail row (`PanelRow`); only the box differs
 * (the 20px `.actionIcon` instead of the upstream 36px row). The header's
 * suppress-click / pending-click gate wraps the forwarding at the CALL SITE
 * (ServerSectionHeader), not inside this component.
 */
export function PanelHeaderEntry({
  id,
  label,
  usePanelInfo,
  renderFactorySlot,
  onSelect,
}: {
  id: SidebarPanelMetadata['id']
  label: string
  usePanelInfo: PanelSelectorHook
  renderFactorySlot: SidebarRootComponentProps['renderFactorySlot']
  onSelect: (id: SidebarPanelMetadata['id']) => void
}) {
  const active = usePanelInfo(info => info.activePanelId === id)
  const trailing = useId()
  return (
    <Tooltip label={label} side="bottom" delayMs={500}>
      <button
        type="button"
        className={clsx(cc.actionIcon, cc.panelHeaderLauncher, active && cc.actionPanelActive)}
        aria-label={label}
        aria-describedby={trailing}
        aria-current={active ? 'page' : undefined}
        onClick={event => {
          event.stopPropagation()
          onSelect(id)
        }}
      >
        <span className={css.panelGlyph} aria-hidden="true">
          {renderFactorySlot('sidebar.panel.icon', { id, size: 14, active })}
        </span>
        <span id={trailing} className={cc.panelHeaderTrailing}>
          {renderFactorySlot('sidebar.panel.trailing', { id, wide: true, active })}
        </span>
      </button>
    </Tooltip>
  )
}

export interface PanelMoreControls {
  panels: readonly SidebarPanelMetadata[]
  unpinned: readonly string[]
  selectPanel: SidebarRootComponentProps['selectPanel']
  setPinned: SidebarRootComponentProps['setPinned']
  renderSlot: SidebarRootComponentProps['renderSlot']
  usePanelInfo: PanelSelectorHook
}

export function PanelMoreMenu({
  controls,
  compact,
  t,
  canOpen,
}: {
  controls: PanelMoreControls
  compact: boolean
  t: SidebarRootComponentProps['t']
  canOpen?: () => boolean
}) {
  const { panels, unpinned, usePanelInfo, selectPanel, setPinned, renderSlot } = controls
  const [open, setOpen] = useState(false)
  const activeId = usePanelInfo(info => info.activePanelId)
  // 与上游 ui-sidebar 的 PanelMoreMenu 同形：Menu 的 document 监听 effect 依赖 onClose
  // 身份，父组件重渲染时不得每次 teardown/re-add。
  const onDismiss = useCallback((): void => {
    setOpen(false)
  }, [])
  const label = t('panels.more')
  const entries = panels
    .filter(({ id }) => id !== FIXED_PANEL_ID)
    .map(({ id, label }) => ({
      id,
      label,
      pinned: !unpinned.includes(id),
      active: activeId === id,
    }))
  const pinned = entries.filter(entry => entry.pinned)
  return (
    <span className={css.panelMore} onClick={event => event.stopPropagation()}>
      <Menu
        open={open}
        onClose={onDismiss}
        portal
        autoFocus
        compact
        align={compact ? 'end' : 'start'}
        listClassName={css.panelMoreMenu}
        submenuBackLabel={t('panels.more')}
        footer={
          pinned.length === 0
            ? undefined
            : [
                {
                  id: 'panel-unpin',
                  label: t('panels.unpin'),
                  icon: <IconPinFillRegular size={14} />,
                  submenu: pinned.map(({ id, label }) => ({ id, label })),
                },
              ]
        }
        onSelect={id => {
          setPinned(id, false)
          onDismiss()
        }}
        anchor={
          <Tooltip label={label} side="bottom" delayMs={500}>
            <button
              type="button"
              className={clsx(compact ? cc.actionIcon : css.panelRow, cc.panelMoreTrigger)}
              aria-label={label}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={() => {
                if (open || canOpen?.() !== false) setOpen(!open)
              }}
            >
              <IconEllipsisOutlineRegular size={compact ? 14 : 18} />
            </button>
          </Tooltip>
        }
      >
        {open &&
          renderSlot('sidebar.panellist.actions', {
            entries,
            onOpen: selectPanel,
            onPinnedChange: setPinned,
            onDismiss,
          })}
      </Menu>
    </span>
  )
}

/**
 * One FOREIGN source's panel entry as a source-header action: the non-active source's own
 * panel-axis registrations (the page-level publication, client-core `panel-axis`) or the
 * pin's default-composition fallback (`remote-panel-axis.ts`). Same box and reveal
 * discipline as {@link PanelHeaderEntry} — it rides the header's `.sourceActions` cluster
 * and the compact 20px `.actionIcon` — but the glyph is supplied by the caller (this
 * shell cannot render another ctx's slot registration through its own binding) and there
 * is NO selected state: this page can never know which panel another source currently has
 * open, so no `active` / `aria-current` is faked (the click means "switch there and
 * select", not "this is selected"). The header's suppress-click / pending-click gate
 * wraps the click at the CALL SITE (ServerSectionHeader), exactly like the owning entry.
 */
export function ForeignPanelHeaderEntry({
  label,
  glyph,
  onSelect,
}: {
  label: string
  glyph: ReactNode
  onSelect: () => void
}) {
  return (
    <Tooltip label={label} side="bottom" delayMs={500}>
      <button
        type="button"
        className={cc.actionIcon}
        aria-label={label}
        onClick={event => {
          event.stopPropagation()
          onSelect()
        }}
      >
        <span className={css.panelGlyph} aria-hidden="true">
          {glyph}
        </span>
      </button>
    </Tooltip>
  )
}
