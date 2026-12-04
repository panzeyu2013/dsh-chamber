/**
 * A workspace's session rows. Each memoized row receives scalar roster fields
 * and subscribes to its own runtime cell and selected state.
 */
import { Fragment, memo, useCallback, useEffect, useId, useRef, useState, type HTMLAttributes } from 'react'
import clsx from 'clsx'
import {
  IconArchiveOutlineRegular, IconPinFillRegular, IconPinOutlineRegular, IconUnarchiveOutlineRegular, MarqueeText,
  StateDot, Tooltip, isBehindModal, useHoverMarquee, useRowDragPreview, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuAction } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { ChamberServerAggregate, ChamberServerWorkspace } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { relativeTimeBucket } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { getSessionSelection, subscribeSessionSelection, subscribeSessionSelectionTarget } from '@dsh-chamber/dsh-chamber-client-core/open-intent'
import { openErrorKey } from '@dsh-chamber/dsh-chamber-client-core/open-outcome'
import { clearPendingClick, consumePendingSessionRowClick, noteSessionRowClick } from '@dsh-chamber/dsh-chamber-client-core/pending-click'
import { acknowledgeSearchReveal } from '@dsh-chamber/dsh-chamber-client-core/search-reveal'
import { HOVER_GATE_ATTR } from './hover-motion-gate.ts'
import { RowHoverCard } from './RowHoverCard.tsx'
import { readingReadyOf } from './reading-seat.ts'
import { usePaintedExternalStore, useSidebarRowFacts } from './sidebar-painted.ts'
import { findConnectedSidebarSource, sidebarRowMenu } from './sidebar-row-menu.ts'
import { sessionHoverStatuses } from './session-hover-status.ts'
import { ROW_CARD_OPEN_DELAY_MS, dragOverState, findProjectedRow, rowHalf } from './server-section-model.ts'
import { sessionRowPresentation } from './server-section-session-state.tsx'
import { useSidebarGhostTick, useSidebarRow, useSidebarSection } from './sidebar-context.ts'
import { ghostSlotKey } from './ghost-expiry.ts'
import cc from './sidebar-chamber.module.css'

export interface ServerSectionSessionRowsProps {
  server: ChamberServerAggregate
  workspace: ChamberServerWorkspace
  sessions: readonly ChamberServerWorkspace['sessions'][number][]
  currentId: string | undefined
  sessionMarker: (sessionId: string) => 'before' | 'after' | null
  activeSessionDrag: boolean
  isGhostSession: (session: ChamberServerWorkspace['sessions'][number]) => boolean
  /** P1-3: the own/painted shell's pending search reveal target. */
  revealSessionId?: string
  /** True only for keyboard/AT activation of the search result. */
  revealFocus?: boolean
  /** 本组是否 flat 伪账号（显式传入，见 SessionRowProps.flat）。 */
  flat: boolean
  /** 提交账号：会话所属的**源 workspace** id（checkout 行内即 familyMainId）。 */
  dragAccountKey: string
  /** 放置身份：本行的 id（marker 与跨行 no-op 门按它判定，一个账号可有两行）。 */
  dragPlacementId: string
  /** 本行是派生 checkout 行时带上它的 canonical path（跨行 drop 一律 no-op）。 */
  dragCheckoutPath?: string
}

type SidebarSession = ChamberServerWorkspace['sessions'][number]

interface SessionRowProps extends SidebarSession {
  sourceId: string
  sourceFingerprint: string
  sourceStale: boolean
  current: boolean
  ghost: boolean
  marker: 'before' | 'after' | null
  activeSessionDrag: boolean
  sessionDragError: string | undefined
  sessionActionError: string | undefined
  /** The SOURCE workspace account the sessions belong to (wire commit target). */
  accountKey: string
  /** The rendered row's identity (placement): the drop marker and the cross-row
   *  no-op gate compare THIS, because one account can render as two rows.
   *  (A source row and its derived checkout row both hold sessions of the same
   *  workspace; the checkout row holds only the placed subset.) */
  placementId: string
  /** Present only inside a derived checkout row: canonical path, the
   *  no-cross-row-drop identity. */
  checkoutPath?: string
  synthetic: boolean
  ungrouped: boolean
  /** 单列表伪账号标记：由调用侧显式传入（不得从 accountKey 反推——真实工作区 id
   *  恰好等于 FLAT_ACCOUNT_KEY 时会被误判为 flat）。 */
  flat: boolean
  reveal: boolean
  revealFocus: boolean
}

const SessionRow = memo(function SessionRow({
  sourceId, sourceFingerprint, sourceStale, current, ghost, marker, activeSessionDrag,
  sessionDragError, sessionActionError, accountKey, placementId, checkoutPath, synthetic, ungrouped,
  flat, reveal, revealFocus, ...session
}: SessionRowProps) {
  const {
    t,
    onRenameSession,
    sessionDrag,
    workspaceDrag,
    serverDrag,
    setSessionDrag,
    commitSessionDrag,
    suppressClickRef,
    sessionDropCommitted,
    armBlankGhostForClick,
    openSession,
    onForkSession,
    onArchiveSession,
    onUnarchiveSession,
    onPinSession,
    showNotice,
    useContextMenu,
    rowMenuOpener,
    workspaceT,
    renderFactorySlot,
    renderSessionSeat,
    chamberInstanceId,
    onMarkSessionRead,
  } = useSidebarRow()
  // A committed current row is masked by any open. Other rows only follow their own target.
  const subscribeSelection = useCallback((listener: () => void) => current
    ? subscribeSessionSelection(listener)
    : subscribeSessionSelectionTarget({ sourceId, sourceFingerprint, sessionId: session.id }, listener),
  [current, sourceId, sourceFingerprint, session.id])
  const selected = usePaintedExternalStore(subscribeSelection, () => {
    const target = getSessionSelection()
    if (target === undefined) return current
    return !ghost && sourceId === target.sourceId && sourceFingerprint === target.sourceFingerprint
      && session.id === target.sessionId
  })
  const rowRef = useRef<HTMLDivElement | null>(null)
  const menuOpener = useId()
  const menuOpenRow = rowMenuOpener === menuOpener
  const [keyboardFocus, setKeyboardFocus] = useState(false)
  const { getTriggerProps } = useContextMenu()
  // The click that activates a macOS window can be omitted. Require the first
  // press to have reached this title before accepting a native double-click.
  const renameArmed = useRef(false)
  const disarmRename = useRef(() => { renameArmed.current = false }).current
  useEffect(() => () => window.removeEventListener('blur', disarmRename), [disarmRename])
  const titleRef = useRef<HTMLSpanElement | null>(null)
  const marquee = useHoverMarquee(titleRef, { hold: menuOpenRow })
  const dragPreview = useRowDragPreview(cc.rowDragPreview)
  // Search reveal: scroll the target row, focus it only for keyboard/AT
  // activation, then acknowledge. Ghost rows cannot be a search target; ack
  // defensively so a stale reveal never pins the window.
  useEffect(() => {
    if (!reveal) return
    const row = rowRef.current
    if (row === null) return
    if (ghost) {
      acknowledgeSearchReveal(sourceId, session.id)
      return
    }
    row.scrollIntoView({ block: 'nearest' })
    if (revealFocus) row.focus({ preventScroll: true })
    acknowledgeSearchReveal(sourceId, session.id)
  }, [reveal, revealFocus, ghost, sourceId, session.id])
  // 上游 SessionId 菜单项的动作：复制完整会话 id，成功/失败各一条瞬态提示（design 06 §3.4）。
  const copySessionId = async (sourceId: string, sessionId: string): Promise<void> => {
    const copied = await writeClipboard(sessionId)
    showNotice(sourceId, copied ? 'sessionIdCopied' : 'sessionIdCopyFailed')
  }
  const facts = useSidebarRowFacts(sourceId, sourceFingerprint, session.id)
  const status = sessionRowPresentation(facts, session, sourceStale, t)
  const liveSource = () => findConnectedSidebarSource(sourceId, sourceFingerprint)
  /** 悬停卡片的本地化相对时间（"刚刚"/"5分钟前"），在卡片打开时采样。 */
  const hoverTimeLabel = (updatedAt: number, now: number): string => {
    const { unit, n } = relativeTimeBucket(updatedAt, now)
    return unit === 'now' ? t('time.now') : t('time.ago', { t: t(`time.${unit}`, { n }) })
  }

  const canRename = !ghost && session.blank !== true
  const requestRename = (target: SidebarSession): void => {
    clearPendingClick()
    disarmRename()
    const source = liveSource()
    if (source !== undefined) onRenameSession(source, target.id, target.title)
  }
  const rowMenu = ghost || session.blank === true ? undefined : sidebarRowMenu(menuOpener, { id: sourceId, sourceFingerprint }, menuServer => {
    const menuSession = findProjectedRow(menuServer, session.id)?.session
    if (menuSession === undefined || menuSession.blank === true) return []
    const archived = menuSession.archived === true
    const pinned = menuSession.pinned === true
    // Reading marks follow the merged bit even when the resting row shows activity instead.
    const unread = menuServer.runtime?.sessions[menuSession.id]?.completed === true
    const readingReady = readingReadyOf(menuServer.id)
    const run = (action: () => void | Promise<void>) => () => {
      if (!suppressClickRef.current) return action()
    }
    const actions: MenuAction[] = []
    if (!archived) actions.push({
      id: 'pin',
      label: t(pinned ? 'menu.unpinSession' : 'menu.pinSession'),
      icon: { key: pinned ? 'workspace.unpin' : 'workspace.pin' },
      run: run(() => { onPinSession(menuServer, menuSession.id, pinned) }),
    })
    actions.push({
      id: 'rename', label: t('action.rename'), commandId: 'session.rename',
      icon: { key: 'workspace.rename' }, run: run(() => { requestRename(menuSession) }),
    })
    if (!archived) actions.push({
      id: 'mark', label: t(unread ? 'menu.markRead' : 'menu.markUnread'),
      commandId: 'session.toggleRead', disabled: !readingReady,
      icon: { key: unread ? 'workspace.markRead' : 'workspace.markUnread' },
      run: run(() => { onMarkSessionRead(menuServer, menuSession.id, !unread) }),
    })
    actions.push(
      {
        id: 'fork', label: t('menu.fork'), commandId: 'session.fork',
        icon: { key: 'workspace.fork' }, run: run(() => { onForkSession(menuServer, menuSession) }),
      },
      {
        id: 'copy', label: t('menu.sessionId'), icon: { key: 'workspace.copy' }, separatorBefore: true,
        run: run(() => copySessionId(menuServer.id, menuSession.id)),
      },
      {
        id: 'archive', label: t(archived ? 'menu.unarchiveSession' : 'menu.archiveSession'),
        ...archived ? {} : { commandId: 'session.archive' },
        icon: { key: archived ? 'workspace.unarchive' : 'workspace.archive' },
        separatorBefore: true, afterContent: true,
        run: run(() => {
          if (archived) onUnarchiveSession(menuServer, menuSession.id)
          else onArchiveSession(menuServer, menuSession.id, menuSession.displayTitle)
        }),
      },
    )
    return actions
  })
  const activate = (): void => {
    if (session.archived === true) {
      showNotice(sourceId)
      return
    }
    armBlankGhostForClick()
    openSession(sourceId, session.id)
  }
  const sessionKey = `${sourceId}/session/${session.id}`
  const sessionTitleText = session.displayTitle
  const sessionRow = (
    <div
      ref={rowRef}
      id={menuOpener}
      className={clsx(
        cc.sessionRow,
        ghost && cc.sessionGhost,
        selected && cc.sessionActive,
        menuOpenRow && cc.sessionMenuOpen,
        session.archived === true && cc.sessionArchived,
        marker === 'before' && cc.dropBefore,
        marker === 'after' && cc.dropAfter,
      )}
      role="treeitem"
      aria-selected={selected}
      {...getTriggerProps(rowMenu, {
        tabIndex: ghost ? -1 : 0,
        onContextMenu(event) {
          clearPendingClick()
          disarmRename()
          if (suppressClickRef.current || isBehindModal(event.currentTarget)) event.preventDefault()
        },
        onKeyDown(event) {
          const menuKey = event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')
          if (menuKey) {
            clearPendingClick()
            disarmRename()
          }
          if (suppressClickRef.current || isBehindModal(event.currentTarget)) {
            if (menuKey) event.preventDefault()
            return
          }
          if (ghost || event.defaultPrevented || event.target !== event.currentTarget
            || (event.key !== 'Enter' && event.key !== ' ')
            || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
          event.preventDefault()
          clearPendingClick()
          activate()
        },
      }, menuOpener)}
      onFocus={(event) => {
        if (event.target instanceof Element && event.target.matches(':focus-visible')) setKeyboardFocus(true)
      }}
      onBlur={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setKeyboardFocus(false)
      }}
      // 归档行不可打开（上游 aria-description 同键）：点击就地提示，不进入打开流程。
      aria-description={session.archived === true ? t('toast.archivedNotOpenable') : undefined}
      data-session-id={session.id}
      data-chamber-row={sessionKey}
      // Vendor motion contract (AnimatedRows): the key is the row's identity in
      // DOM order, shared with the parent's rowKeys walk.
      data-row-key={`session:${session.id}`}
      data-chamber-ghost={ghost ? '' : undefined}
      // 合成的 cwd 派生分组仅用于显示：其中的会话行既不能拖也不能放
      // （wire 提交会在宿主上以 workspace/not-found 失败）。
      // 归档行是一个不可拖的落点（上游 draggable 同样排除 archived）；blank（暂存新会话）行
      // 同样不可拖（上游 Rows.tsx: draggable = ... && !row.blank）。
      draggable={!ghost && !synthetic && session.archived !== true && session.blank !== true}
      onDragStart={ghost || synthetic || session.archived === true || session.blank === true
        ? undefined
        : (event) => {
          // Upstream Rows.tsx drag contract (alpha.1): the row id also rides the shared
          // `application/x-dsh-session` type that covered drop targets read (ui-subagent's
          // `SessionDropZone` overlay opens the Session's chat in the right Sidebar). Chamber's
          // own reorder keeps text/plain and is reorderable, so effectAllowed matches upstream's
          // reorder arm ('copyMove'); a claimed copy drop is what the local commit respects.
          event.dataTransfer.effectAllowed = 'copyMove'
          event.dataTransfer.setData('text/plain', session.id)
          event.dataTransfer.setData('application/x-dsh-session', session.id)
          suppressClickRef.current = true
          sessionDropCommitted.current = false
          setSessionDrag({
            sourceId: sourceId,
            accountKey,
            placementId,
            ...(checkoutPath === undefined ? {} : { checkoutPath }),
            ungrouped,
            flat,
            pinned: session.pinned === true,
            sessionId: session.id,
            over: null,
          })
          dragPreview.start(event)
        }}
      onDragEnd={event => {
        dragPreview.clear()
        const source = event.dataTransfer.dropEffect === 'move' ? liveSource() : undefined
        if (source !== undefined && sessionDrag !== null && sessionDrag.over !== null) {
          commitSessionDrag(source, sessionDrag, sessionDrag.over)
        } else {
          setSessionDrag(null)
        }
        sessionDropCommitted.current = false
        window.setTimeout(() => { suppressClickRef.current = false }, 0)
      }}
      onDragOver={!activeSessionDrag
        ? undefined
        : (event) => {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
          if (sessionDrag === null || sessionDrag.pinned !== (session.pinned === true)) {
            event.dataTransfer.dropEffect = 'none'
            setSessionDrag(current => (current === null || current.over === null
              ? current
              : { ...current, over: null }))
            return
          }
          // blank 落点半边归一（上游：落在 blank 占位行上的 drop 一律当 after，marker 在下方）。
          const half = session.blank === true ? 'after' : rowHalf(event)
          setSessionDrag(current => dragOverState(current, session.id, half))
        }}
      onDrop={!activeSessionDrag
        ? undefined
        : (event) => {
          event.preventDefault()
          if (sessionDrag === null) return
          if (sessionDrag.pinned !== (session.pinned === true)) {
            event.dataTransfer.dropEffect = 'none'
            setSessionDrag(null)
            return
          }
          const half = session.blank === true ? 'after' : rowHalf(event)
          const source = liveSource()
          if (source === undefined) setSessionDrag(null)
          else commitSessionDrag(source, sessionDrag, { id: session.id, half })
        }}
      onClick={(event) => {
        if (event.button !== 0 || event.defaultPrevented || suppressClickRef.current || ghost || menuOpenRow || isBehindModal(event.currentTarget)
          || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return
        const titleClick = canRename && event.detail > 0 && titleRef.current?.contains(event.target)
        if (titleClick && sourceId === chamberInstanceId
          && consumePendingSessionRowClick(sourceId, session.id)) {
          requestRename(session)
          return
        }
        // The first click on another instance swaps the visible shell. Keep a
        // title-only fallback for pairs whose second click hits the new DOM.
        if (titleClick && session.archived !== true && sourceId !== chamberInstanceId) {
          if (event.detail === 1) noteSessionRowClick(sourceId, session.id)
          // A slow switch still delivers dblclick to this title. Let it open
          // the dialog without restarting the navigation from the first click.
          else if (event.detail === 2 && renameArmed.current) return
        } else {
          clearPendingClick()
        }
        activate()
      }}
      onPointerEnter={(event) => {
        // 行位移把本行搬到静止指针下时浏览器会合成 pointerenter（hover-motion-gate.ts 头注
        // 的实测），门控行不 arm 跑马灯——否则用户没指向它，标题却自己开始爬行。
        if (event.currentTarget.hasAttribute(HOVER_GATE_ATTR)) return
        marquee.onPointerEnter(event)
      }}
      onPointerLeave={marquee.onPointerLeave}
    >
      {/* 座席转移（补丁 13）：座席只在**本实例**（当前页面 ctx 的拥有者）的行上求值——
          occupant（官方 ui-schedule 的 schedule-mark / 卡片任务列表）读的是本实例 Host 的
          catalog，把外来源 sessionId 交给它只会查空，故外来源行不求值（不传 fallback、没有
          自有标记：pin 的 SessionProjectionMap 已无 schedule 键，标记事实来自 Host catalog）。
          位置与上游 Rows.tsx 的 `.slot` 同址——**标题之前**（状态位与它互斥的上游语义里两者
          共用一个 slot；本仓的状态槽在行尾，故这里只放座席）。
          上游同址守卫照搬（Rows.tsx: `!row.archived && !row.blank`）：本仓行数据带稀疏 archived
          标记（归档筛选落地后），两半都照搬——归档行与空白占位行的行首座席都不求值
          （上游「归档/空白行槽留空」同语义）。 */}
      {session.archived !== true && session.blank !== true && sourceId === chamberInstanceId
        && renderSessionSeat('sidebar.session.row.leading', { sessionId: session.id })}
      <MarqueeText
        ref={titleRef}
        className={cc.sessionTitle}
        onMouseDown={(event) => {
          if (!canRename || event.button !== 0 || event.detail !== 1) return
          renameArmed.current = true
          window.addEventListener('blur', disarmRename, { once: true })
        }}
        onDoubleClick={canRename ? (event) => {
          event.stopPropagation()
          if (renameArmed.current && !suppressClickRef.current && !isBehindModal(event.currentTarget)) requestRename(session)
        } : undefined}
      >
        {session.blank === true ? t('session.new') : sessionTitleText}
      </MarqueeText>
      {session.archived !== true && session.blank !== true && sourceId === chamberInstanceId
        && renderSessionSeat('sidebar.session.row.trailing', { sessionId: session.id })}
      {/* 空白（新建）行是临时占位：kebab（含 fork/归档）作用于不存在的内容，整簇隐藏。 */}
      {rowMenu !== undefined && (
      <span
        className={clsx(cc.rowActions, (menuOpenRow || keyboardFocus) && cc.rowActionsVisible)}
        onClickCapture={(event) => {
          clearPendingClick()
          disarmRename()
          if (!suppressClickRef.current && !isBehindModal(event.currentTarget)) return
          event.preventDefault()
          event.stopPropagation()
        }}
        onClick={(event) => { event.stopPropagation() }}
      >
        {renderFactorySlot('contextMenu.button', {
          target: rowMenu,
          label: t('action.menu.session', { name: sessionTitleText }),
          size: 'row',
          opener: menuOpener,
        })}
        {/* 独立归档钮：上游 `session-actions/ArchiveSession.tsx` 的
            `ArchiveSessionRowButton`（注册进 `sidebar.workspaces.session.row.action`，
            order 100）——同一动作簇里 kebab 之后的第二个成员。归档行上该钮翻转为
            「恢复」（上游同文件 unarchive 半边：tooltip `actions.unarchive`、unarchive
            字形；无障碍名按本仓行级政策仍参数化行名——有意分歧，design 06 §7）。
            本仓不渲染官方座席，故按该文件逐字移植按钮形态（类名换成本仓 `.actionIcon`）。 */}
        <Tooltip label={t(session.archived === true ? 'actions.unarchive' : 'actions.archive')} side="bottom" align="end" delayMs={500}>
          <button
            type="button"
            className={cc.actionIcon}
            aria-label={t(session.archived === true ? 'action.unarchive.aria' : 'action.archive.aria', { name: session.displayTitle })}
            onClick={() => {
              // 本仓约定（上游该钮的 markup 无此门）：拖拽尾随 click 入口即生效，
              // 动作类控件必须自查——否则拖拽子项结束的一击会直接发起归档。
              if (suppressClickRef.current) return
              const source = liveSource()
              if (source === undefined) return
              if (session.archived === true) {
                onUnarchiveSession(source, session.id)
                return
              }
              onArchiveSession(source, session.id, session.displayTitle)
            }}
          >
            {session.archived === true ? <IconUnarchiveOutlineRegular size={14} /> : <IconArchiveOutlineRegular size={14} />}
          </button>
        </Tooltip>
        {/* 独立置顶钮：上游 `session-actions/PinSession.tsx` 的 `PinSessionRowButton`（注册进
            `sidebar.workspaces.session.row.action`，order 200 = 归档之后的最右成员）——
            tooltip 用 `actions.pin/unpin`、无障碍名照上游用行菜单同款 `menu.pinSession/
            unpinSession`（本仓的行名参数化只用在归档钮上，见上），字形 14。本仓不渲染官方
            座席，故按该文件逐字移植按钮形态（类名换 `.actionIcon`）。置顶集未知
            （`pinSetKnown !== true`）时行不宣称任何置顶事实：无标记，钮按 pin 方向出——
            宿主 pin 幂等，重复 pin 无害，反向才有假断言。 */}
        {/* 归档行不给 pin 入口（上游 PinSession 的 archived 早退）。 */}
        {session.archived !== true && (
        <Tooltip label={t(session.pinned === true ? 'actions.unpin' : 'actions.pin')} side="bottom" align="end" delayMs={500}>
          <button
            type="button"
            className={cc.actionIcon}
            aria-label={t(session.pinned === true ? 'menu.unpinSession' : 'menu.pinSession')}
            onClick={() => {
              // 与归档钮同一条本仓约定：拖拽尾随 click 入口即生效。
              if (suppressClickRef.current) return
              const source = liveSource()
              if (source !== undefined) onPinSession(source, session.id, session.pinned === true)
            }}
          >
            {session.pinned === true ? <IconPinFillRegular size={14} /> : <IconPinOutlineRegular size={14} />}
          </button>
        </Tooltip>
        )}
      </span>
      )}
      {/* 尾部状态槽：行右缘的圆环/圆点。hover 时行动作簇换入、本槽换出
          （真正的替换，无占位）；role 条件式，空槽不得注册 live region。 */}
      <span
        className={clsx(cc.sessionStateSlot, status.pending !== undefined && cc.sessionStateSlotPending)}
        // 状态与出处的机器可读镜像（不参与渲染）。
        data-chamber-session-state={status.marker.state}
        // alpha.1 失败完成：与红点/文案同一判定（呈现档，不新增 state 取值——state 联合由
        // client-core 拥有；失败成功替换 completed 的呈现，故 attributes 上是 completed + failed）。
        data-chamber-session-failed={status.failed ? '' : undefined}
        // 该行事实的观察时刻（host 域 ms；缺席 = 无观察者事实）。
        data-chamber-fact-at={facts?.factAt}
        data-chamber-state-source={status.marker.source}
        // goal 呈现门生效标记（v5 §4 可选属性）：相位 active 即出现
        // ——含 activation unknown；压制中 state 绝不报 completed。
        data-chamber-goal-active={status.marker.goalActive ? '' : undefined}
        title={status.label}
        aria-label={status.label}
        role={session.archived !== true && status.dot !== null ? 'status' : undefined}
      >
        {/* 归档行的状态槽留空（上游同规则：灰行自身承载归档语义，活状态只在悬停卡）。 */}
        {session.archived === true ? null : status.dot}
      </span>
      {/* 静息置顶标记：上游 `PinnedIndicator`（`row.pinned && !row.archived`，非交互
          `role="img"` span，无障碍名与 title 都是 `row.pinned`，14px 实心针）。上游把它
          放在 time 单元之后、与悬停动作簇共用行右缘同一格并在 hover 时一起隐藏；本仓的行
          右缘单元是状态槽，标记落在状态槽之后，并按同一条 hover 规则与状态槽同隐——CSS 里
          `.sessionRow:hover .pinSlot` 与状态槽选择器成对出现。 */}
      {session.pinned === true && (
        <span className={cc.pinSlot} role="img" aria-label={t('row.pinned')} title={t('row.pinned')}>
          <IconPinFillRegular size={14} />
        </span>
      )}
    </div>
  )
  return (
    <Fragment>
      <RowHoverCard
          anchor={sessionRow}
          content={(now: number) => (
            <div className={cc.hoverContent}>
              <div className={cc.hoverTitle}>{session.blank === true ? t('session.new') : sessionTitleText}</div>
              {session.blank !== true && session.updatedAt !== undefined && session.updatedAt > 0 && (
                <div className={cc.hoverTime}>{hoverTimeLabel(session.updatedAt, now)}</div>
              )}
              {/* 座席转移（补丁 13）：上游把座席放在状态行**之前**（状态行保持尾行，Rows.tsx:442）；
                  只对本实例的行求值（外来源行没有本实例 occupant 的事实面）。 */}
              {sourceId === chamberInstanceId && renderSessionSeat('sidebar.session.row.hover', { sessionId: session.id })}
              {sessionHoverStatuses(facts, session, sourceStale, workspaceT).map(status => (
                <div className={cc.hoverStatus} key={status.label}>
                  <StateDot state={status.state} />
                  <span>{status.label}</span>
                </div>
              ))}
              {session.archived === true && (
                <div className={clsx(cc.hoverStatus, cc.hoverArchived)}>
                  <IconArchiveOutlineRegular size={14} />
                  <span>{workspaceT('row.archived')}</span>
                </div>
              )}
            </div>
          )}
          openDelayMs={ROW_CARD_OPEN_DELAY_MS}
          disabled={menuOpenRow || sessionDrag !== null || workspaceDrag !== null || serverDrag !== null}
          copyText={session.blank === true ? undefined : sessionTitleText}
          copyLabel={t('action.copy')}
          copiedLabel={t('hover.copied')}
      />
      {sessionDragError !== undefined && (
        <div className={clsx(cc.rowError, cc.sessionNested)} role="alert">{sessionDragError}</div>
      )}
      {sessionActionError !== undefined && (
        <div className={clsx(cc.rowError, cc.sessionNested)} role="alert">{sessionActionError}</div>
      )}
    </Fragment>
  )
})

export function ServerSectionSessionRows({
  server, workspace, sessions, currentId, sessionMarker, activeSessionDrag, isGhostSession, flat,
  dragAccountKey, dragPlacementId, dragCheckoutPath, revealSessionId, revealFocus,
}: ServerSectionSessionRowsProps) {
  const { rowErrors, ghostExpiry } = useSidebarSection()
  // 订阅 ghost 到期版本（独立 context）：到期只重算本行表，不会换主 ctxValue、不会重渲行组件。
  useSidebarGhostTick()
  const ghostSlot = (sessionId: string): string => ghostSlotKey(server.id, sessionId)
  // 空账本不查表：绝大多数渲染没有任何行失败（提到 map 外：一次，而不是每行一次）。
  const hasRowErrors = Object.keys(rowErrors).length > 0
  return (
    <>
      {sessions.map((session) => {
        const sessionDragError = hasRowErrors ? rowErrors[`${server.id}/session-drag/${session.id}`] : undefined
        const sessionActionError = !hasRowErrors ? undefined
          : rowErrors[`${server.id}/session/${session.id}/archive`]
            ?? rowErrors[`${server.id}/session/${session.id}/unarchive`]
            ?? rowErrors[`${server.id}/session/${session.id}/pin`]
            ?? rowErrors[`${server.id}/session/${session.id}/fork`]
            // 打开失败落在同一槽位（低优先级——同一行的
            // archive/pin/fork 失败优先，且每行只显示这一条），key 与写入方共享。
            ?? rowErrors[openErrorKey(server.id, session.id)]
        // 空白行在不再 current 后仍被投影 = GHOST：App 按
        // BLANK_GHOST_GRACE_MS 保留它，使列表在双击窗口内不位移。
        // 本地过期在渲染侧兜底：宽限过后即使 App 还没重派生也丢弃该
        // 不可见占位（下次发布起从投影消失；两种情况都不显示陈旧行）。
        const ghost = isGhostSession(session)
        const ghostLive = ghost && (ghostExpiry.current.get(ghostSlot(session.id)) ?? 0) > Date.now()
        if (ghost && !ghostLive) return null
        return (
          <SessionRow
            key={session.id}
            {...session}
            sourceId={server.id}
            sourceFingerprint={server.sourceFingerprint}
            sourceStale={server.runtime?.stale === true}
            current={session.id === currentId}
            ghost={ghost}
            marker={sessionMarker(session.id)}
            activeSessionDrag={activeSessionDrag}
            sessionDragError={sessionDragError}
            sessionActionError={sessionActionError}
            accountKey={dragAccountKey}
            placementId={dragPlacementId}
            {...(dragCheckoutPath === undefined ? {} : { checkoutPath: dragCheckoutPath })}
            synthetic={workspace.synthetic === true}
            ungrouped={workspace.ungrouped === true}
            flat={flat}
            reveal={revealSessionId === session.id}
            revealFocus={revealSessionId === session.id && revealFocus === true}
          />
        )
      })}
    </>
  )
}

/** Keep the preview lifetime tied to the mounted workspace header. */
export function WorkspaceDragRow({ onDragStart, onDragEnd, ...props }: HTMLAttributes<HTMLDivElement>) {
  const preview = useRowDragPreview(cc.rowDragPreview)
  return <div {...props}
    onDragStart={onDragStart === undefined ? undefined : event => {
      onDragStart(event)
      if (props.draggable && !event.defaultPrevented) preview.start(event)
    }}
    onDragEnd={onDragEnd === undefined ? undefined : event => {
      preview.clear()
      onDragEnd(event)
    }}
  />
}
