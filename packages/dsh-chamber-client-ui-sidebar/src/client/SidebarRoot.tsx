/**
 * Chamber sidebar shell: column geometry owned by the shell; the region renders every
 * source's sessions in ONE grouped list (source header → workspace groups → session rows)
 * instead of the official `sidebar.workspaces` occupant. Remote sources carry a per-element
 * `--chamber-source-accent` (source-id hue hash); the local source omits it.
 * Invariants: row click = switch shell + open (`requestOpenSession`), source-header click
 * = activate without opening; the current-session highlight is channel-based (per-ctx
 * runtime producer merged by the App) and single-selection — only the source owning the
 * visible ctx renders it; fold state + ungrouped order live in ONE shared live store
 * (cross-ctx live sync); drag commits go through the wire with an optimistic override that
 * self-heals on the next pull; search is a debounced per-source unary content search (one
 * 30s-aborted job per query); the pinned 待办区 is a pure projection over the SAME merged facts. */
import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  BrandWordmark, FishLogo, IconNewChatOutlineMedium, IconNewChatOutlineRegular, IconPanelLeftOutlineRegular,
  ShortcutKeys, Tooltip, focusWithoutRing, isBehindModal, isDarwinDesktop, useModalLayer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ShortcutsHook, SidebarRootComponentProps, SidebarWorkspaceGitContext } from './contract/slots.ts'
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { getInstanceClient, searchSessions } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { setSearchFetcher } from '@dsh-chamber/dsh-chamber-client-core/search-state'
import { SessionTodoArea } from './SessionTodoArea.tsx'
import { ServerSection } from './ServerSection.tsx'
import { sourceHeaderActivatable, sourceHeaderTitle } from './server-section-model.ts'
import {
  SidebarGhostTickContext, SidebarRowContext, SidebarSectionContext, sourceAccentStyle,
  useSidebarRowContextValue, type SidebarSectionContextValue,
} from './sidebar-context.ts'
import { SidebarPaintedContext } from './sidebar-painted.ts'
import { ChamberListBoundary, PanelMoreMenu, PanelRow, sourceDotStyle, type PanelsHook } from './sidebar-root-chrome.tsx'
import { visiblePanelEntries } from './panel-source.ts'
import { useSidebarCollapse } from './sidebar-root-collapse.ts'
import { useSidebarProjection } from './sidebar-root-projection.ts'
import { useSidebarActions } from './sidebar-root-actions.ts'
import { useSidebarNotices } from './sidebar-root-notices.ts'
import { useSidebarDrags } from './sidebar-root-drag.ts'
import { useSidebarGhost } from './sidebar-root-ghost.ts'
import { useSidebarClickGuard } from './sidebar-root-click-guard.ts'
import { useSidebarOpenOutcomes } from './sidebar-root-open-outcomes.ts'
import { useSidebarMenus } from './sidebar-root-menus.ts'
import { useSidebarSessionActions } from './sidebar-root-sessions.ts'
import { SidebarRootDialogs, useSidebarDialogs } from './sidebar-root-dialogs.tsx'
import type { ShortcutBridgeReady } from './shortcut-bridge.ts'
import { useSidebarShortcutRequests } from './use-sidebar-shortcut-requests.ts'
import css from './SidebarRoot.module.css'
import cc from './sidebar-chamber.module.css'

// 在模块作用域把共享 search controller 的 wire fetch 接一次（controller 保持纯的、
// 可用 plain node 测试的状态机；instance-api 的 unary client 仅限浏览器/vite）。
setSearchFetcher((sourceId, query, signal) => searchSessions(getInstanceClient(sourceId), query, signal))

/**
 * Stable handler identities for the ONE context value. The shell recreates every
 * handler each render, so a plain `useMemo` over them can never hit and every
 * memo(ServerSection/SessionRow) is defeated. This returns ONE object (created
 * once) whose properties are cached closures that forward to the LATEST
 * implementation (the ref is refreshed every render) — identity is stable and no
 * stale closure is ever read. Only actions belong here: state stays in ctxValue.
 * The key set is frozen from the FIRST render's literal, so every action must be
 * listed in that literal (a key added later would silently vanish from ctxValue).
 */
function useStableHandlers<T extends object>(handlers: T): T {
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers
  return useMemo(() => {
    const stable: Record<string, unknown> = {}
    for (const key of Object.keys(handlersRef.current)) {
      stable[key] = (...args: unknown[]) =>
        (handlersRef.current as Record<string, (...inner: unknown[]) => unknown>)[key]!(...args)
    }
    return stable as T
  }, [])
}

/** Stable fallback snapshots for `useSyncExternalStore`: a fresh object here would
 *  make React re-render forever while the bridge is absent. */
const NO_SHORTCUT_READY: ShortcutBridgeReady = { search: false, add: false }
const NO_SHORTCUT_SUBSCRIBE = (): (() => void) => () => {}

export function SidebarRoot({
  collapsed,
  width,
  drawer = false,
  startSession,
  useRemoteAccess,
  useContextMenu,
  beginSessionNavigation,
  toggleSidebar,
  selectPanel,
  setPinned,
  closeRowMenu,
  usePanels,
  useEntryPins,
  useEntryActions,
  useRowMenuOpener,
  usePanelInfo,
  useShortcuts,
  shortcutBridge,
  chamberInstanceId,
  directoryBrowserT,
  workspaceT,
  t,
  renderSlot,
  renderFactorySlot,
}: SidebarRootComponentProps) {
  const subscribeShortcutReady = useCallback(
    (listener: () => void) => shortcutBridge?.subscribe(listener) ?? (() => {}),
    [shortcutBridge],
  )
  const readShortcutReady = useCallback(
    () => shortcutBridge?.getSnapshot() ?? NO_SHORTCUT_READY,
    [shortcutBridge],
  )
  const shortcutReady = useSyncExternalStore(
    shortcutBridge === undefined ? NO_SHORTCUT_SUBSCRIBE : subscribeShortcutReady,
    readShortcutReady,
    readShortcutReady,
  )
  const shortcutSearchWired = shortcutReady.search
  const shortcutAddWired = shortcutReady.add
  // 面板投影：本 ctx 的注册（默认空），宽态供 owning source 的 server 头动作簇
  // （ServerSectionHeader 的 PanelHeaderEntry）、rail 态供下方的全局面板轴；
  // selector hook 把行重渲染限制在自身选中态。
  const panelEntries = (usePanels as PanelsHook)(snapshot => snapshot)
  const unpinned = useEntryPins((ids: readonly string[]) => ids)
  const hasMore = useEntryActions((available: boolean) => available)
  const panels = useMemo(() => visiblePanelEntries(panelEntries, unpinned, hasMore), [panelEntries, unpinned, hasMore])
  // 页面级面板轴由每个 ServerSectionHeader 按来源订阅（不在本壳统一订阅：那会让后台壳的
  // 挂载/面板注册换掉整份 ctxValue，使 memo(ServerSection)/memo(SessionRow) 白算）。
  // 本包的 typecheck program 经 loose ambient seam 解析 slots 渲染共享：seam 的 renderSlot 是
  // 3 参，但内联 opts（{entryKey?, only?, fallback?}）不含 RenderOpts 的 hookContext，故下面两个
  // cast 是类型层提升、绝不改变运行时（运行时签名是 (key, owner, opts)，按 key 分发）。面板入口渲染
  // 的 {only} 已在 seam 的 opts 内，无需 cast——宽 seam 类型直接透传。
  const renderWorkspaceGit = renderSlot as (
    key: 'sidebar.workspace.git',
    owner: { wide: boolean },
    opts: { hookContext: SidebarWorkspaceGitContext },
  ) => ReactNode
  // 同一次 cast 的第二个面：会话行座席（补丁 13 转由本壳声明）。座席只渲染 occupant，
  // 本壳不再传 opts（自有回落标记已随 schedule 投影链退役）。
  const renderSessionSeat = renderSlot as (
    key: 'sidebar.session.row.leading' | 'sidebar.session.row.trailing' | 'sidebar.session.row.hover',
    owner: { sessionId: string },
  ) => ReactNode
  // 跨切面状态由各主题 hook 持有；每个 hook 无条件按固定顺序调用，effect 顺序稳定。
  const {
    servers, viewPrefs, painted, orderedServers, toggleWorkspaceFold, toggleSourceFold, setOrderBy, setGroupBy, setArchivedFilter,
    sessionOrderOverride, setSessionOrderOverride, workspaceOrderOverride, setWorkspaceOrderOverride,
  } = useSidebarProjection(chamberInstanceId)
  const { wide, column, lastWideWidth, pointerInside, setPointerInside, cancelLinger, armLinger } =
    useSidebarCollapse(collapsed, width, painted, drawer)
  const rowMenuOpener = useRowMenuOpener((opener: string | null) => opener)
  useLayoutEffect(() => {
    if (rowMenuOpener === null) return
    const anchor = column.current?.ownerDocument.getElementById(rowMenuOpener)
    if (!painted || collapsed || anchor == null || !column.current?.contains(anchor)) closeRowMenu()
  }, [rowMenuOpener, painted, collapsed, column, servers, viewPrefs, closeRowMenu])
  // 0.2.2-alpha.3 drawer semantics (vendor ui-sidebar): a narrow frame presents the
  // retained sidebar as a modal layer; Escape / outside press closes it, and focus
  // returns to the opener (or the rail toggle) after a drawer collapse.
  const sidebarFocus = useRef<Element | null>(null)
  useModalLayer(column, drawer && !collapsed, toggleSidebar)
  useLayoutEffect(() => {
    if (!collapsed) return
    const controlled = sidebarFocus.current?.getAttribute('aria-controls')?.split(/\s+/u) ?? []
    const ownsMenuFocus = controlled.some(id => document.getElementById(id)?.contains(document.activeElement))
    if (sidebarFocus.current !== document.activeElement && !ownsMenuFocus) return
    const opener = drawer
      ? column.current?.ownerDocument.querySelector<HTMLElement>('[data-sidebar-opener]')
      : column.current?.querySelector<HTMLElement>('[data-sidebar-toggle]')
    if (opener != null && !isBehindModal(opener)) focusWithoutRing(opener, { preventScroll: true })
  }, [drawer, collapsed])
  const { rowErrors, setRowErrors, runAction, runActionWithOutcome } = useSidebarActions(t)
  // 来源级普通警示（点击归档行不可打开，upstream RowActionToast 的 N-ctx 实例化）：
  // per-shell 瞬态。servers 参与：断连来源的警示与其计时器一并清除（TTL 内重连不得弹回）。
  const { notices, showNotice } = useSidebarNotices(servers)
  const {
    sessionDrag, setSessionDrag, workspaceDrag, setWorkspaceDrag,
    checkoutDrag, setCheckoutDrag, serverDrag, setServerDrag,
    commitSessionDrag, commitWorkspaceDrag, commitCheckoutDrag, commitServerDrag,
    sessionDropCommitted, workspaceDropCommitted, checkoutDropCommitted, serverDropCommitted,
    suppressClickRef, dragPressOnButtonRef,
  } = useSidebarDrags({
    servers, viewPrefs, sessionOrderOverride, setSessionOrderOverride,
    workspaceOrderOverride, setWorkspaceOrderOverride, runAction,
  })
  const { ghostExpiry, ghostTick, armBlankGhostForClick } = useSidebarGhost({ servers, chamberInstanceId })
  useSidebarClickGuard()
  const { clearOpenRowError } = useSidebarOpenOutcomes({ setRowErrors })
  const {
    renaming, setRenaming, sortMenuOpen, setSortMenuOpen, commitRename,
  } = useSidebarMenus({ servers, runAction, painted })
  // 对话框状态先于会话动作：归档的两段式确认层归 dialogs 所有（单层规则在
  // 那里执行一次），行级归档入口只在宿主拒绝后代 dialogs.openArchiveConfirm 武装它。
  const dialogs = useSidebarDialogs({ servers, painted, chamberInstanceId, runActionWithOutcome, setRowErrors, beginSessionNavigation })
  const { onOpenArchiveManager, openWorkspaceBrowser, onDeleteWorkspace, openArchiveConfirm, onRenameSession } = dialogs
  const { onForkSession, onNewSession, onArchiveSession, onUnarchiveSession, onPinSession, onMarkSessionRead } =
    useSidebarSessionActions({ runAction, openArchiveConfirm, beginSessionNavigation })

  // Page-level shortcut requests: only this shell when it is the painted source. The
  // bridge publishes from ANY instance's command store (a hidden shell may consume the
  // key); `ready` gates each keycap without disabling the buttons.
  useSidebarShortcutRequests({
    chamberInstanceId,
    searchWired: shortcutSearchWired,
    addWired: shortcutAddWired,
    collapsed,
    toggleSidebar,
    openWorkspaceBrowser,
  })

  const openSession = useCallback((serverId: string, sessionId: string): void => {
    // 新点击立即清掉该行陈旧失败文案（若再次失败，dispatch 结果会重报）。
    clearOpenRowError(serverId, sessionId)
    chamberBridge.requestOpenSession(serverId, sessionId)
  }, [clearOpenRowError])

  // The sidebar's attention strip shares the row's navigation guards.
  const requestTodoOpen = (sourceId: string, sessionId: string): void => {
    if (suppressClickRef.current || (dialogs.sessionRename?.sourceId === sourceId
      && dialogs.sessionRename.sessionId === sessionId)) return
    openSession(sourceId, sessionId)
  }

  // chamber：每个渲染周期一个 context value——各 per-source section 经 provider
  // （sidebar-context.ts）读取跨切面状态/动作，而不是穿三层组件传 ~40 个 prop；
  // store/effect/commit 全归 shell，ServerSection 只消费。
  // **memo 切分（性能修订）**：动作经 useStableHandlers 冻结身份（转发到最新实现），
  // 状态字段逐项进依赖——于是 shell 的无关渲染（hover/pointer/菜单动画等）不再换
  // ctxValue 身份，memo(ServerSection)/memo(SessionRow) 真正生效；状态变化仍精确触发。
  // 状态字段（含四个面板轴字段 panels/selectPanel/usePanelInfo/renderSlot，见
  // sidebar-context.ts 的注释）仍逐项进依赖数组：漏一项会让 section/行读到过期值，
  // 多一项会让 memo 白算。
  const actions = useStableHandlers({
    toggleWorkspaceFold,
    toggleSourceFold,
    setOrderBy,
    setGroupBy,
    setArchivedFilter,
    commitSessionDrag,
    commitWorkspaceDrag,
    commitCheckoutDrag,
    commitServerDrag,
    armBlankGhostForClick,
    onRenameSession,
    commitRename,
    onOpenArchiveManager,
    openWorkspaceBrowser,
    onDeleteWorkspace,
    onNewSession,
    onArchiveSession,
    onPinSession,
    onForkSession,
    onUnarchiveSession,
    onMarkSessionRead,
  })
  const panelMore = useMemo(() => painted && hasMore ? {
    panels: panelEntries, unpinned, usePanelInfo, selectPanel, setPinned, renderSlot,
  } : undefined, [painted, hasMore, panelEntries, unpinned, usePanelInfo, selectPanel, setPinned, renderSlot])
  const ctxValue: SidebarSectionContextValue = useMemo(() => ({
    wide,
    t,
    chamberInstanceId,
    useShortcuts,
    shortcutSearchWired,
    shortcutAddWired,
    renderWorkspaceGit,
    renderSessionSeat,
    panels,
    selectPanel,
    usePanelInfo,
    renderFactorySlot,
    panelMore,
    viewPrefs,
    ...actions,
    sessionOrderOverride,
    workspaceOrderOverride,
    sessionDrag,
    setSessionDrag,
    workspaceDrag,
    setWorkspaceDrag,
    checkoutDrag,
    setCheckoutDrag,
    serverDrag,
    setServerDrag,
    suppressClickRef,
    dragPressOnButtonRef,
    sessionDropCommitted,
    workspaceDropCommitted,
    checkoutDropCommitted,
    serverDropCommitted,
    ghostExpiry,
    // ghost 到期版本不进这份值：它走 SidebarGhostTickContext，只让会话行表重算到期门。
    rowErrors,
    useContextMenu,
    rowMenuOpener,
    workspaceT,
    sortMenuOpen,
    setSortMenuOpen,
    renaming,
    setRenaming,
    openSession,
    notices,
    showNotice,
  }), [
    wide, t, chamberInstanceId, useShortcuts, shortcutSearchWired, shortcutAddWired,
    renderWorkspaceGit, renderSessionSeat, panels, selectPanel,
    usePanelInfo, renderFactorySlot, panelMore, viewPrefs, actions,
    sessionOrderOverride, workspaceOrderOverride,
    sessionDrag, setSessionDrag, workspaceDrag, setWorkspaceDrag,
    checkoutDrag, setCheckoutDrag, serverDrag, setServerDrag,
    suppressClickRef,
    dragPressOnButtonRef, sessionDropCommitted, workspaceDropCommitted, checkoutDropCommitted, serverDropCommitted,
    ghostExpiry, rowErrors, useContextMenu, rowMenuOpener, workspaceT, sortMenuOpen, setSortMenuOpen, renaming, setRenaming,
    openSession, notices, showNotice,
  ])
  const rowContext = useSidebarRowContextValue(ctxValue)

  // macOS 隐藏标题栏（红绿灯浮在侧栏顶，Swift 壳 titlebarAppearsTransparent；上游官方
  // 桌面 titleBarStyle:'hiddenInset' 同形）：该带与红绿灯同一行，展开/折叠两态都把面板
  // 开关停在这一行——上游同一块（ui-sidebar SidebarRoot.tsx 的 darwin 分支）；chamber
  // fork 补齐该带，字标与红绿灯同行（web 无窗控件，同一布局看着正常）。
  // 判定读壳写的 <html data-platform>（Electron preload / Swift bridge-shim 的
  // markDocumentPlatform，documentStart 注入 + DOMContentLoaded 兜底）；侧栏经 client-plugin
  // 图加载后才挂载，此刻标记必已就位，故渲染期直读即可（上游同款读法）。
  const darwinDesktop = isDarwinDesktop()
  // 快捷键目录（hooks.shortcuts）：顶部控件按命令 id 取自己的生效绑定；命令未注册时
  // 行缺席（tooltip 不带键帽、aria-keyshortcuts 不发）。上游 SidebarRoot.tsx 同款取法。
  const toggleShortcut = (useShortcuts as ShortcutsHook)(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const canStartSession = useRemoteAccess('session/create')
  const newShortcut = (useShortcuts as ShortcutsHook)(rows => rows.find(row => row.id === 'session.new'))
  // 品牌洞：mark 回退保持 chamber wordmark，name 洞未注册则不渲染。
  const brandIdentity = (
    <span className={css.brandIdentity} aria-hidden="true">
      <span className={css.brandMark}>
        {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <BrandWordmark /> })}
      </span>
      {/* 无 name 回退：mark 洞已带产品名，未占用的 name 洞渲染空而非重复。 */}
      <span className={css.brandName}>
        {renderSlot('sidebar.brand.name', {}, { fallback: null })}
      </span>
    </span>
  )
  // rail 静息态是鲸鱼标；悬停换成面板图标（展开入口）。
  const toggle = (
    <Tooltip
      label={collapsed ? t('toggle.open') : t('toggle.collapse')}
      shortcutKeys={toggleShortcut?.keys}
      delayMs={500}
      portal={drawer}
    >
      <button
        type="button"
        data-sidebar-toggle
        data-modal-autofocus={drawer || undefined}
        className={clsx(css.iconButton, css.toggle)}
        aria-label={collapsed ? t('toggle.open') : t('toggle.collapse')}
        aria-keyshortcuts={toggleShortcut?.aria}
        onClick={() => { toggleSidebar() }}
      >
        {!wide && (
          <span className={css.railMark} aria-hidden="true">
            {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24} /> })}
          </span>
        )}
        {/* Rail icons render at 18 (figma rail spec); expanded keeps the glyph-native sizes. */}
        <IconPanelLeftOutlineRegular className={css.panelIcon} size={wide ? 16 : 18} />
      </button>
    </Tooltip>
  )

  return (
    <div
      ref={column}
      onFocusCapture={(event) => { sidebarFocus.current = event.target }}
      role={drawer ? 'dialog' : undefined}
      data-shortcut-modal={drawer ? 'sidebar' : undefined}
      aria-modal={drawer && !collapsed ? true : undefined}
      aria-label={drawer ? t('navigation.label') : undefined}
      tabIndex={drawer ? -1 : undefined}
      className={clsx(
        css.root, !wide && css.collapsed,
        collapsed && wide && css.fading, !pointerInside && css.quietBars,
      )}
      style={wide ? { width: collapsed ? lastWideWidth.current : width } : undefined}
      onPointerEnter={() => {
        cancelLinger()
        setPointerInside(true)
      }}
      onPointerLeave={() => { armLinger() }}
    >
      {/* macOS 隐藏标题栏：带内只有面板开关（红绿灯由原生窗画在同一行的左端）。带与
          logo 行都打 data-window-drag：Swift 壳据此把按下的行转成原生窗口拖拽
          （ShellWindowDrag.swift），Electron 腿据此走 ui-web base.css 的 app-region
          规则（与上游 CHROME_ROWS 清单同形）。 */}
      {darwinDesktop && <div className={css.topStrip} data-window-drag>{toggle}</div>}

      <div className={css.logoRow} data-window-drag>
        {/* 展开时 wordmark 兼作 New Session 快捷方式（rail 的展开入口在 toggle 内）。
            darwin 的字标是窗口拖拽面（壳把按下的行转成原生拖拽），故与上游同款退化为
            不可点的 span；其余平台是带键帽提示的按钮。 */}
        {wide && (darwinDesktop || !canStartSession ? (
          <span className={css.brand}>{brandIdentity}</span>
        ) : (
          <button
            type="button"
            className={css.brand}
            aria-label={t('session.new.label')}
            aria-keyshortcuts={newShortcut?.aria}
            onClick={() => { startSession() }}
          >
            {brandIdentity}
          </button>
        ))}
        {/* macOS 已把开关停在顶部带内；其余平台仍停在 logo 行右端。 */}
        {!darwinDesktop && toggle}
      </div>

      {/* Expanded, the button carries its own label plus the hover keycap; the
          tooltip is only on the rail. Upstream ui-sidebar SidebarRoot.tsx同款。
          行内容经 `sidebar.session.action` HOC 层（rc.3 同步）：占用方（如启用的
          deepseek-chat-import）把按钮作为 children 收到并追加自己的控件；无 occupant
          时出口原样渲染 children（renderer 的 display:contents 锚点让按钮仍是行的
          flex 子项，不多一层盒）。只此一处渲染该槽：字标按钮/shell.leading/工作区 + 与
          上游同形不装饰。 */}
      {canStartSession && <div className={css.newSessionRow}>
        {renderSlot('sidebar.session.action', { wide }, {
          children: (
            <Tooltip label={t('session.new.label')} shortcutKeys={newShortcut?.keys} delayMs={500} disabled={wide}>
              <button
                type="button"
                className={css.newSession}
                aria-label={t('session.new.label')}
                aria-keyshortcuts={newShortcut?.aria}
                onClick={() => { startSession() }}
              >
                <span className={css.newSessionLabelMask}>
                  <span className={css.newSessionContent}>
                    {wide ? <IconNewChatOutlineMedium size={14} /> : <IconNewChatOutlineRegular size={18} />}
                    {wide && <span className={css.newSessionLabel}>{t('session.new')}</span>}
                  </span>
                </span>
                {wide && newShortcut !== undefined && newShortcut.keys.length > 0 && (
                  <span className={css.newSessionShortcut} aria-hidden="true">
                    <ShortcutKeys keys={newShortcut.keys} />
                  </span>
                )}
              </button>
            </Tooltip>
          ),
        })}
      </div>}

      {/* 全局面板轴（仅 rail）：宽态的入口进 owning source 的 server 头动作簇
          （ServerSectionHeader 的 PanelHeaderEntry），折叠态没有分组头可言，故保留
          上游字形行——每个条目在任一时刻恰好挂载一次（design 05 §2 / design 06 §4.7）。 */}
      {!wide && (panels.length > 0 || panelMore !== undefined) && (
        <nav className={css.panelList} aria-label={t('panels.label')}>
          {panels.map(panel => (
            <PanelRow
              key={panel.id}
              id={panel.id}
              label={panel.label}
              usePanelInfo={usePanelInfo}
              selectPanel={selectPanel}
              renderFactorySlot={renderFactorySlot}
            />
          ))}
          {panelMore !== undefined && <PanelMoreMenu controls={panelMore} compact={false} t={t} />}
        </nav>
      )}

      {/* 浏览区在两态都填满控件与 foot 之间的列。chamber patch：多来源会话列表替代官方
          `sidebar.workspaces`；列表包在 region boundary 内——意外渲染错误不得拖垮壳或应用。 */}
      <div className={css.regionArea}>
        <ChamberListBoundary>
        {/* chamber（会话待办区）：滚动区之上的固定 attention 块，仅宽态、仅在有条目时渲染
            （纯投影派生）。在 region boundary 内：派生异常不得拖垮整个壳。 */}
        {wide ? (
          <>
          {/* 页面级 painted 闸覆盖壳内**所有**页面级订阅（待办区与菜单 hook 同样在列，
              design 06 §2.5「同闸覆盖」）：provider 必须包住待办区，不能只包列表。 */}
          <SidebarPaintedContext.Provider value={painted}>
          <SessionTodoArea
            serverOrder={viewPrefs.serverOrder}
            chamberInstanceId={chamberInstanceId ?? ''}
            requestOpen={requestTodoOpen}
            t={t}
          />
        {/* chamber（scroll sync）：滚动容器带 data-chamber-sidebar-scroll、每行带
            data-chamber-row，供 renderer 的 sidebar-scroll-sync 在 N-ctx 切换时锚定/恢复滚动位置。 */}
          <div className={cc.chamberList} data-chamber-sidebar-scroll="">
            <SidebarGhostTickContext.Provider value={ghostTick}>
            <SidebarSectionContext.Provider value={ctxValue}>
            <SidebarRowContext.Provider value={rowContext}>
            {orderedServers.map((server) => (
              <ServerSection key={`${server.id}:${server.sourceFingerprint}`} server={server} />
            ))}

            {servers.every((server) => !server.connected) && (
              <div className={cc.empty}>{t('list.empty')}</div>
            )}
            </SidebarRowContext.Provider>
            </SidebarSectionContext.Provider>
            </SidebarGhostTickContext.Provider>
          </div>
          </SidebarPaintedContext.Provider>
          </>
        ) : (
          /* rail 为每个来源渲染一个有名字、可操作的按钮：彩色来源点与当前来源 accent 环画在
             内层 span；点距 20px（按钮自身 `margin: -4px 0` 把 16px 按钮盒压到 8px 点元素）。
             可操作性镜像宽态来源头：远程可用来源请求切换 N-ctx 视图，当前来源标 aria-current，
             受管停止的来源不可激活（原因进 accessible name——来源头自己的拒绝）。 */
          <div className={cc.railDots}>
            {orderedServers.map((server) => {
              const active = server.id === chamberInstanceId
              const hint = sourceHeaderTitle(server, chamberInstanceId, t)
              const activatable = sourceHeaderActivatable(server, chamberInstanceId)
              const label = hint === undefined ? server.label : `${server.label} · ${hint}`
              return (
                <Tooltip key={server.id} label={label} side="right" delayMs={500}>
                  <button
                    type="button"
                    className={cc.railDotButton}
                    aria-label={label}
                    aria-current={active ? 'true' : undefined}
                    aria-disabled={!active && !activatable ? true : undefined}
                    onClick={() => {
                      if (!activatable) return
                      chamberBridge.requestActivateSource(server.id)
                    }}
                  >
                    <span
                      className={clsx(cc.railDot, active && cc.railDotActive)}
                      style={{ ...sourceDotStyle(server), ...sourceAccentStyle(server) }}
                      // 装饰性：按钮自己的 aria-label 承载来源身份与激活提示。
                      aria-hidden="true"
                    />
                  </button>
                </Tooltip>
              )
            })}
          </div>
        )}
        </ChamberListBoundary>
      </div>

      {/* Footer actions stack above Settings in both sidebar widths. */}
      <div className={css.footArea}>
        <div className={css.footerActions}>
          {renderSlot('sidebar.footer.action', { wide })}
        </div>
        <div className={css.settingsArea}>
          {renderSlot('sidebar.settings', { wide })}
        </div>
      </div>


      {/* 三层 chamber 对话框（添加工作区浏览器 / 归档管理器 / 工作区删除确认）在
          sidebar-root-dialogs.tsx，单层规则与全部接线在那里。 */}
      <SidebarRootDialogs
        dialogs={dialogs}
        servers={servers}
        t={t}
        directoryBrowserT={directoryBrowserT}
        workspaceT={workspaceT}
        onNewSession={onNewSession}
      />

    </div>
  )
}
