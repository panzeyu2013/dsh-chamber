/**
 * Cross-cutting state for one sidebar shell's per-source sections: SidebarRoot
 * owns every store/effect/commit below and provides ONE context value per
 * render; ServerSection / workspace groups / session rows read what they need
 * through useSidebarSection(). Nothing here is a store — the shell re-renders
 * and rebuilds the value.
 */
import { createContext, useContext, useRef, type Dispatch, type MutableRefObject, type ReactNode, type SetStateAction } from 'react'
import type { ChamberServerAggregate, ChamberServerWorkspace } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { sourceAccentColor, type ArchivedFilter, type SessionGroupBy, type SessionOrderBy } from '@dsh-chamber/dsh-chamber-client-core/derive'
import type { WorkspaceDropEnv } from '@dsh-chamber/dsh-chamber-client-core/workspace-drag-order'
import { getWorkspaceGitFlag, hiddenByMainWorkspaceFold } from '@dsh-chamber/dsh-chamber-client-core/workspace-git-flags'
import type { ChamberSidebarViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import { insertCheckoutRows, isCheckoutRow, isRealWorkspaceRow } from './checkout-row.ts'
import type {
  PanelSelectorHook, ShortcutsHook, SidebarPanelMetadata, SidebarRootComponentProps, SidebarWorkspaceGitContext,
} from './contract/slots.ts'
import type { SourceNoticeKind } from './sidebar-notices-model.ts'
import type { SourceNotices } from './sidebar-root-notices.ts'
import type { PanelMoreControls } from './sidebar-root-chrome.tsx'

export interface RenameTarget {
  sourceId: string
  sourceFingerprint: string
  kind: 'workspace'
  id: string
  value: string
}

export interface SessionDragState {
  /** Source the drag started in — cross-source drops are structurally impossible. */
  sourceId: string
  /** The row the drag started in (placement identity). Two rows can hold sessions
   *  of the SAME account (a source row and its derived checkout row), so the
   *  drop marker and the commit gate on this, never on the account alone. */
  placementId: string
  /** Present only when the drag started inside a derived checkout row. The
   *  placement is a rendering of the source membership: a drop can reorder
   *  inside this row, and a cross-row drop is a no-op (moving between rows
   *  would be a workingDirectory change, not a membership one). */
  checkoutPath?: string
  /** The SOURCE workspace account the sessions belong to (`familyMainId` for a
   *  checkout row, the row's own id otherwise) — the only legal wire target. */
  accountKey: string
  /** 合成 ungrouped 桶标记：提交时按 id + flag 解析账目，避免真实工作区
   *  的 wire id 恰好等于 UNGROUPED_WORKSPACE_ID 时劫持桶拖拽的锚点。 */
  ungrouped: boolean
  /** 单列表伪账号标记（同 ungrouped 的守卫理由）：真实工作区 id 恰好等于
   *  FLAT_ACCOUNT_KEY 时不得被 flat 分支劫持。 */
  flat: boolean
  /** Keep the drop in the pin partition occupied when the drag started. */
  pinned: boolean
  sessionId: string
  over: { id: string; half: 'before' | 'after' } | null
}

export interface WorkspaceDragState {
  sourceId: string
  workspaceId: string
  over: { id: string; half: 'before' | 'after' } | null
}

/**
 * A drag of one DERIVED checkout row. Checkout rows are not host workspaces, so
 * they never ride the family drag resolver: the drop only reorders the family's
 * checkout sub-order (persisted in view-prefs `checkoutOrder`), is blocked
 * outside its own family, and writes no wire. The main row's drag still moves
 * the whole family (checkout rows ride the family block).
 */
export interface CheckoutDragState {
  sourceId: string
  /** The derived row id (`__checkout__:<canonicalPath>`). */
  rowId: string
  /** Canonical checkout path — the persisted order value. */
  path: string
  /** The family main workspace id: a drag may never leave this family. */
  mainId: string
  over: { id: string; half: 'before' | 'after' } | null
}

export interface ServerDragState {
  sourceId: string
  over: { id: string; half: 'before' | 'after' } | null
}

export type DropOver = { id: string; half: 'before' | 'after' }

/** Per-element accent CSS var for the active source/session left inset: the
 *  remote source's hue, omitted for the local source (default-ink fallback). */
export function sourceAccentStyle(server: ChamberServerAggregate): { '--chamber-source-accent': string } | undefined {
  const color = sourceAccentColor(server.id)
  return color === undefined ? undefined : { '--chamber-source-accent': color }
}

/**
 * 拖拽覆盖表 → 实际顺序的**唯一**规则，渲染序与 drop 环境序共用（两处不同序会把拖拽锚点算到
 * 旧行上）。覆盖表只描述拖拽那一刻存在的行；不在表里的 id 是其后新建的行，而宿主把新建的
 * workspace 插在序列头部（PREPEND）⇒ 按原序**前置**（否则新建/回声行先落表尾，位置意图的首帧
 * 锚点判定失败，要等下一提交才滑回锚点）。override 不存在时返回原序的副本。
 */
export function orderWithOverride<T>(
  items: readonly T[],
  override: readonly string[] | undefined,
  idOf: (item: T) => string,
): T[] {
  if (override === undefined) return [...items]
  const known = new Set(override)
  const placed = new Set<string>()
  const ordered: T[] = []
  for (const item of items) {
    const id = idOf(item)
    if (known.has(id)) continue
    ordered.push(item)
    placed.add(id)
  }
  for (const id of override) {
    if (placed.has(id)) continue
    const item = items.find(candidate => idOf(candidate) === id)
    if (item === undefined) continue
    ordered.push(item)
    placed.add(id)
  }
  // Duplicate-id fallback only: ids are unique in practice, so every item was
  // already emitted by one of the two loops above.
  for (const item of items) if (!placed.has(idOf(item))) ordered.push(item)
  return ordered
}

/**
 * One source's rendered workspace order, shared by the section render, the flat
 * account and the session-drag anchor math. Real rows follow the transient drag
 * override (`orderWithOverride`: an id it does not know is PREPENDED, mirroring
 * the host's create); the derived checkout rows are then re-anchored to their
 * family's main row — they are display-only members of the family block and
 * must never float above it when an override is in flight. The checkout
 * sub-order (`checkoutOrder`) applies inside each family.
 */
export function orderWorkspaceRows(
  sourceId: string,
  rows: readonly ChamberServerWorkspace[],
  override: readonly string[] | undefined,
  storedCheckoutOrder: Readonly<Record<string, string[]>> | undefined,
): ChamberServerWorkspace[] {
  const realRows = rows.filter(row => isRealWorkspaceRow(row))
  const checkoutRows = rows.filter(row => isCheckoutRow(row))
  return insertCheckoutRows(
    sourceId,
    orderWithOverride(realRows, override, row => row.id),
    checkoutRows,
    storedCheckoutOrder,
  )
}

/**
 * Resolver env for one source's workspace drag: display order comes from
 * `orderWithOverride` (the transient drag override describes the rows that
 * existed when the drag started; rows created meanwhile keep their original
 * order ahead of it, mirroring the host's PREPEND — a workspace that appeared
 * mid-drag stays a valid target), plus git-flag lookup and repo-group-fold
 * visibility. One rule set for the marker render, the onDragOver gate, the
 * drop handler and the commit — no drift between them.
 */
export function workspaceDropEnv(
  sourceId: string,
  realWorkspaceIds: readonly string[],
  override: readonly string[] | undefined,
  folded: Readonly<Record<string, boolean>>,
): WorkspaceDropEnv {
  const realSet = new Set(realWorkspaceIds)
  const order = orderWithOverride(realWorkspaceIds, override, id => id)
  return {
    order,
    flag: id => getWorkspaceGitFlag(sourceId, id),
    hidden: id => {
      const flag = getWorkspaceGitFlag(sourceId, id)
      const mainId = flag?.mainWorkspaceId
      if (mainId === undefined) return false
      return hiddenByMainWorkspaceFold(flag, folded[`${sourceId}/${mainId}`] === true, realSet.has(mainId))
    },
  }
}

export interface SidebarSectionContextValue {
  wide: boolean
  t: SidebarRootComponentProps['t']
  /** The instance id this ctx's shell belongs to (active-view highlight gate). */
  chamberInstanceId: string | undefined
  /** The page shortcut catalog bound as a selector hook (`hooks.shortcuts`): every
   *  row-level affordance selects its own command row for the tooltip keycap and
   *  `aria-keyshortcuts`, exactly as upstream threads `useShortcuts` down. */
  useShortcuts: ShortcutsHook
  /** Whether the official `session.search` command is actually routed to this shell's
   *  chamber search (bridge ready). False hides the keycap/aria only; the button works. */
  shortcutSearchWired: boolean
  /** Whether the official `workspace.add` command is routed to this shell's directory
   *  dialog (bridge ready + addRequested ack available). */
  shortcutAddWired: boolean
  /** The chamber Git plugin's per-workspace seat (slot inject). */
  renderWorkspaceGit: (
    key: 'sidebar.workspace.git',
    owner: { wide: boolean },
    opts: { hookContext: SidebarWorkspaceGitContext },
  ) => ReactNode
  /** Render a session-row seat through the owning source's slot binding. */
  renderSessionSeat: (
    key: 'sidebar.session.row.leading' | 'sidebar.session.row.trailing' | 'sidebar.session.row.hover',
    owner: { sessionId: string },
  ) => ReactNode
  /** Source-scoped panel entries of THIS ctx (design 05 §2): an entry belongs to
   *  the source whose ctx registered it, so the wide column renders it as a
   *  compact action in that source's own header (`PanelHeaderEntry`) and the
   *  collapsed rail keeps the upstream global glyph row (`PanelRow`). Only THIS
   *  ctx's registrations appear here — a foreign source's sidebar reads its own
   *  ledger instead. */
  panels: readonly SidebarPanelMetadata[]
  /** Select the panel addressed by an entry, through the owning ctx's `ctx.layout`. */
  selectPanel: (id: SidebarPanelMetadata['id']) => void
  /** Panel-selection selector hook: a row/entry subscribes only to its own active state. */
  usePanelInfo: PanelSelectorHook
  renderFactorySlot: SidebarRootComponentProps['renderFactorySlot']
  panelMore: PanelMoreControls | undefined

  viewPrefs: ChamberSidebarViewPrefs
  toggleWorkspaceFold: (serverId: string, workspaceId: string) => void
  toggleSourceFold: (serverId: string) => void
  setOrderBy: (server: ChamberServerAggregate, mode: SessionOrderBy) => void
  /** 视图选项另外两轴（per-source，design 06 §3.4）：分组与归档筛选。 */
  setGroupBy: (server: ChamberServerAggregate, mode: SessionGroupBy) => void
  setArchivedFilter: (server: ChamberServerAggregate, filter: ArchivedFilter) => void
  /** Transient optimistic drag overrides (render over the projection). */
  sessionOrderOverride: Readonly<Record<string, string[]>>
  workspaceOrderOverride: Readonly<Record<string, string[]>>

  sessionDrag: SessionDragState | null
  setSessionDrag: Dispatch<SetStateAction<SessionDragState | null>>
  workspaceDrag: WorkspaceDragState | null
  setWorkspaceDrag: Dispatch<SetStateAction<WorkspaceDragState | null>>
  checkoutDrag: CheckoutDragState | null
  setCheckoutDrag: Dispatch<SetStateAction<CheckoutDragState | null>>
  serverDrag: ServerDragState | null
  setServerDrag: Dispatch<SetStateAction<ServerDragState | null>>
  commitSessionDrag: (server: ChamberServerAggregate, drag: SessionDragState, over: DropOver) => void
  commitWorkspaceDrag: (server: ChamberServerAggregate, drag: WorkspaceDragState, over: DropOver) => void
  commitCheckoutDrag: (server: ChamberServerAggregate, drag: CheckoutDragState, over: DropOver) => void
  commitServerDrag: (drag: ServerDragState, over: DropOver) => void
  /** Drag-end trailing-click suppression + drag-initiation guards (shared refs). */
  suppressClickRef: MutableRefObject<boolean>
  dragPressOnButtonRef: MutableRefObject<boolean>
  sessionDropCommitted: MutableRefObject<boolean>
  workspaceDropCommitted: MutableRefObject<boolean>
  checkoutDropCommitted: MutableRefObject<boolean>
  serverDropCommitted: MutableRefObject<boolean>
  /** GHOST 槽的到期时刻表（sourceId:sessionId → deadline，稳定 ref）。到期版本走独立的
   *  {@link SidebarGhostTickContext}：tick 不进这份 ctxValue，否则每次到期都会换掉整份值，
   *  让每个消费主 ctx 的行组件（SessionRow）一起重渲染。 */
  ghostExpiry: MutableRefObject<Map<string, number>>
  armBlankGhostForClick: () => void

  rowErrors: Readonly<Record<string, string>>
  useContextMenu: SidebarRootComponentProps['useContextMenu']
  rowMenuOpener: string | null
  workspaceT: SidebarRootComponentProps['workspaceT']
  onRenameSession: (source: ChamberServerAggregate, sessionId: string, currentTitle: string) => void
  sortMenuOpen: string | null
  setSortMenuOpen: Dispatch<SetStateAction<string | null>>
  renaming: RenameTarget | null
  setRenaming: Dispatch<SetStateAction<RenameTarget | null>>
  /** Commit the active inline rename (wire call via the shell's runAction). */
  commitRename: () => void
  /** Server-row archive-manager entry: opens the dialog that views/restores the
   *  source's archived sessions and purges per row / multi-select (no delete-all). */
  onOpenArchiveManager: (server: ChamberServerAggregate) => void
  /** Source-header add-workspace entry (opens the directory browser). This is
   *  the shell's GUARDED opener, not the raw setter — it refuses while another
   *  chamber dialog layer is up, so the section cannot stack a second Modal by
   *  calling it; closing stays the shell's own business (`browseClose`). */
  openWorkspaceBrowser: (sourceId: string) => void

  openSession: (serverId: string, sessionId: string) => void
  onNewSession: (sourceId: string, workspaceId: string) => void
  onArchiveSession: (server: ChamberServerAggregate, sessionId: string, displayTitle: string) => void
  /** `currentlyPinned` 是点击那一刻行的置顶事实（true = 该退出 unpin），不是目标方向。 */
  onPinSession: (server: ChamberServerAggregate, sessionId: string, currentlyPinned: boolean) => void
  /**
   * alpha.1 reading mark (row menu mark read/unread): `unread` is the DESIRED state
   * (`true` = mark unread). Transport = page-level unary `sessionStatus/mark` for the
   * row's own source (a row rendered by a foreign shell still writes its own source);
   * gated by that source's reading seat.
   */
  onMarkSessionRead: (server: ChamberServerAggregate, sessionId: string, unread: boolean) => void
  onForkSession: (server: ChamberServerAggregate, session: { id: string; title: string }) => void
  /** 归档行的「恢复」出口（design 06 §3.4）。 */
  onUnarchiveSession: (server: ChamberServerAggregate, sessionId: string) => void
  /** 来源级普通警示（点击归档行不可打开）：per-shell 瞬态，按 sourceId 键控（design 06 §3.4）。 */
  notices: SourceNotices
  showNotice: (sourceId: string, kind?: SourceNoticeKind) => void
  onDeleteWorkspace: (server: ChamberServerAggregate, workspaceId: string, title: string) => void
}

/** @internal — provided by SidebarRoot; sections consume via useSidebarSection. */
export const SidebarSectionContext = createContext<SidebarSectionContextValue | undefined>(undefined)

// Layout preferences and account-order bookkeeping do not reach mounted
// session rows through context. Changes to their visible props still reconcile.
const rowContextKeys = [
  't', 'onRenameSession', 'sessionDrag', 'workspaceDrag', 'serverDrag', 'setSessionDrag',
  'commitSessionDrag', 'suppressClickRef', 'sessionDropCommitted', 'armBlankGhostForClick', 'openSession',
  'onForkSession', 'onArchiveSession', 'onUnarchiveSession', 'onPinSession', 'showNotice', 'useContextMenu',
  'rowMenuOpener', 'workspaceT', 'renderFactorySlot', 'renderSessionSeat', 'chamberInstanceId', 'onMarkSessionRead',
] as const satisfies readonly (keyof SidebarSectionContextValue)[]
type SidebarRowContextValue = Pick<SidebarSectionContextValue, typeof rowContextKeys[number]>

export const SidebarRowContext = createContext<SidebarRowContextValue | undefined>(undefined)

export function useSidebarRowContextValue(section: SidebarSectionContextValue): SidebarRowContextValue {
  const ref = useRef<SidebarRowContextValue | undefined>(undefined)
  const previous = ref.current
  if (previous !== undefined && rowContextKeys.every(key => previous[key] === section[key])) return previous
  const next = Object.fromEntries(rowContextKeys.map(key => [key, section[key]])) as SidebarRowContextValue
  ref.current = next
  return next
}

export function useSidebarRow(): SidebarRowContextValue {
  const value = useContext(SidebarRowContext)
  if (value === undefined) throw new Error('useSidebarRow outside SidebarRowContext')
  return value
}

/**
 * GHOST 到期版本（纯版本号，独立 context）。为什么不放进主 ctxValue：到期 tick 换新
 * ctxValue 会让每一个消费主 ctx 的行组件重渲染；独立通道让重渲染止于会话行表
 * （ServerSectionRows 订阅），行本身靠 memo 命中。值只在到期时变化（一次切换至多一次）。
 */
export const SidebarGhostTickContext = createContext(0)

/** 订阅 ghost 到期版本（只有会话行表需要；值本身只是版本号）。 */
export function useSidebarGhostTick(): number {
  return useContext(SidebarGhostTickContext)
}

/** Read the shell-provided cross-cutting state (throw = misuse outside the tree). */
export function useSidebarSection(): SidebarSectionContextValue {
  const value = useContext(SidebarSectionContext)
  if (value === undefined) {
    throw new Error('useSidebarSection outside SidebarSectionContext')
  }
  return value
}
