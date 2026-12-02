/**
 * One workspace group's session-row list of the chamber sidebar ServerSection
 * subtree: ghost-gated rows, their HoverCards, inline rename swap and the
 * per-row action-error slots. Each row is a module-level `memo` component whose
 * props are per-row VALUES (the stable server/session references plus booleans,
 * the drop marker and the error strings), so re-rendering the group skips every
 * row whose inputs are unchanged. The hover card's relative timestamp is
 * sampled when the card OPENS (RowHoverCard's content function) instead of
 * being passed down as a render-time clock: a `now` prop changes every render
 * and would defeat the memo.
 */
import { Fragment, memo, useEffect, useMemo, useRef, type HTMLAttributes } from 'react'
import clsx from 'clsx'
import {
  IconArchiveOutlineRegular, IconBranchOutlineRegular, IconEditOutlineRegular, IconEllipsisOutlineRegular,
  IconPinFillRegular, IconPinOutlineRegular, IconUnarchiveOutlineRegular, MarqueeText, Menu,
  Tooltip, useHoverMarquee, useRowDragPreview, writeClipboard, type MenuItem,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
// alpha.3 的 copy 字形不在本包 tsc 解析到的 primitives barrel 面里（运行时/bundler 正常），
// 走包已导出的 ./src/* 子路径；上游 SessionId 菜单项正是这一个字形。
import {
  IconCopyOutlineRegular, IconMailReadOutlineRegular, IconMailUnreadOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/src/client/icons/index.tsx'
import type { ChamberServerAggregate, ChamberServerWorkspace } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { relativeTimeBucket } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { openErrorKey } from '@dsh-chamber/dsh-chamber-client-core/open-outcome'
import { clearPendingClick, noteSessionRowClick } from '@dsh-chamber/dsh-chamber-client-core/pending-click'
import { acknowledgeSearchReveal } from '@dsh-chamber/dsh-chamber-client-core/search-reveal'
import { HOVER_GATE_ATTR } from './hover-motion-gate.ts'
import { RowHoverCard } from './RowHoverCard.tsx'
import { ServerSectionRenameForm } from './server-section-controls.tsx'
import { ROW_CARD_OPEN_DELAY_MS, dragOverState, rowHalf } from './server-section-model.ts'
import { useServerSectionSessionState } from './server-section-session-state.tsx'
import { useSidebarGhostTick, useSidebarSection } from './sidebar-context.ts'
import { ghostSlotKey } from './ghost-expiry.ts'
import { SessionTimestamp } from './SessionTimestamp.tsx'
import cc from './sidebar-chamber.module.css'

export interface ServerSectionSessionRowsProps {
  server: ChamberServerAggregate
  readingReady: boolean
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

/**
 * ONE session row, memoized. Every prop is a value (or the stable server /
 * session reference) so a row whose inputs did not change is skipped without
 * re-running its 9-12 state readings, the menu construction and the drag
 * wiring. `now` is deliberately NOT a prop — see the file header.
 */
interface SessionRowProps {
  server: ChamberServerAggregate
  readingReady: boolean
  session: SidebarSession
  current: boolean
  ghost: boolean
  marker: 'before' | 'after' | null
  activeSessionDrag: boolean
  menuOpenRow: boolean
  renamingRow: boolean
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
  server, readingReady, session, current, ghost, marker, activeSessionDrag, menuOpenRow, renamingRow,
  sessionDragError, sessionActionError, accountKey, placementId, checkoutPath, synthetic, ungrouped,
  flat, reveal, revealFocus,
}: SessionRowProps) {
  const {
    t,
    setRenaming,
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
    toggleMenu,
    closeMenu,
    useShortcuts,
    renderSessionSeat,
    chamberInstanceId,
    onMarkSessionRead,
  } = useSidebarSection()
  const rowRef = useRef<HTMLDivElement | null>(null)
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
      acknowledgeSearchReveal(server.id, session.id)
      return
    }
    row.scrollIntoView({ block: 'nearest' })
    if (revealFocus) row.focus({ preventScroll: true })
    acknowledgeSearchReveal(server.id, session.id)
  }, [reveal, revealFocus, ghost, server.id, session.id])
  // The channel's own completion-unread bit decides the DIRECTION (mark read vs unread);
  // facts/derived reminders never enter it (the Host reading record is the only authority).
  const unread = server.runtime?.sessions[session.id]?.completed === true
  // 上游 SessionId 菜单项的动作：复制完整会话 id，成功/失败各一条瞬态提示（design 06 §3.4）。
  const copySessionId = async (sourceId: string, sessionId: string): Promise<void> => {
    const copied = await writeClipboard(sessionId)
    showNotice(sourceId, copied ? 'sessionIdCopied' : 'sessionIdCopyFailed')
  }
  // 菜单键帽来自页面快捷键目录（上游 RenameSessionMenuItem / ForkSessionMenuItem /
  // ArchiveSessionMenuItem 同款选择）：命令未注册时行缺席，键帽与 aria 一并消失。
  const renameShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.rename'))
  const forkShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.fork'))
  const archiveShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.archive'))
  const {
    sessionStateLabel, sessionStatePending, sessionStateMarker, sessionStateFailed, sessionStateDot,
  } = useServerSectionSessionState()
  /** 悬停卡片的本地化相对时间（"刚刚"/"5分钟前"），在卡片打开时采样。 */
  const hoverTimeLabel = (updatedAt: number, now: number): string => {
    const { unit, n } = relativeTimeBucket(updatedAt, now)
    return unit === 'now' ? t('time.now') : t('time.ago', { t: t(`time.${unit}`, { n }) })
  }

  // 行菜单条目（4 对象 + 4 元素 + 4 次 t()）每次渲染重建：按 t 与 session.pinned 记忆化——
  // 两者是文案与字形的全部输入，locale / 置顶态不变时同一数组跨渲染复用。
  const menuItems = useMemo((): MenuItem[] => [
    // 归档行上 pin 两个入口缺席（上游 PinSession 的 `if (archived) return null` 早退）；
    // 归档项在归档行上翻转为「恢复」（上游 ArchiveSession 同一菜单项的两个方向）。
    ...(session.archived === true
      ? []
      : [{
        // 上游 PinSession 的菜单入口（order 100，先于 rename 的 200）：本仓按该文件逐字移植
        // 菜单项形态（无分隔线/快捷键）。图标照上游 markup 传 14；本仓菜单是 compact 档，
        // `.compactList .itemIcon svg` 会把它覆盖成 12px（design 06 §7 的 pin 实测值）。
        id: 'pin',
        label: t(session.pinned === true ? 'menu.unpinSession' : 'menu.pinSession'),
        icon: session.pinned === true ? <IconPinFillRegular size={14} /> : <IconPinOutlineRegular size={14} />,
      }]),
    {
      id: 'rename',
      label: t('action.rename'),
      shortcut: renameShortcut,
      icon: <IconEditOutlineRegular size={14} />,
    },
    // 上游 ui-workspace 的 read-state 菜单项（order 250，位于 rename 之后）：标签按该行当前
    // 未读位翻转，reading 未就绪时禁用；归档行不出现（上游 archived 早退——归档行自身不
    // 呈现提醒，mark 会制造用户无法通过阅读清除的幻影）。动作走页面级 unary（跨源）。
    ...(session.archived === true ? [] : [{
      id: 'mark',
      label: t(unread ? 'menu.markRead' : 'menu.markUnread'),
      disabled: !readingReady,
      icon: unread ? <IconMailReadOutlineRegular size={14} /> : <IconMailUnreadOutlineRegular size={14} />,
    }]),
    {
      id: 'fork',
      label: t('menu.fork'),
      shortcut: forkShortcut,
      icon: <IconBranchOutlineRegular size={14} />,
    },
    {
    // 归档动词的两个出口之一（行菜单项；同文件另有行内悬停钮）：安静会话直接归档（只隐藏行，
    // 不触碰会话日志）；宿主因仍有活跃工作而拒绝时才走两段式——
    // 行菜单武装确认层，确认后带 stopActivity 重发。字形尺寸是对
    // compact 槽位的刻意光学例外：compact 把图标槽缩到 14px，但 20
    // 原生的归档字形保持 16，才与旁边按 14 画的 16 原生字形同视觉
    // 重量（flex 槽容忍 +2px）。
      id: 'archive',
      label: t(session.archived === true ? 'menu.unarchiveSession' : 'menu.archiveSession'),
      // 归档行不带归档快捷键（上游 `shortcut={archived ? undefined : shortcut}`）。
      shortcut: session.archived === true ? undefined : archiveShortcut,
      icon: session.archived === true ? <IconUnarchiveOutlineRegular size={16} /> : <IconArchiveOutlineRegular size={16} />,
    },
    {
      // 上游 SessionId（order 450，排在归档之后）：复制完整会话 id；反馈走来源级瞬态通道。
      id: 'sessionId',
      label: t('menu.sessionId'),
      icon: <IconCopyOutlineRegular size={14} />,
    },
  ], [t, session.pinned, session.archived, unread, readingReady, renameShortcut, forkShortcut, archiveShortcut])
  const sessionKey = `${server.id}/session/${session.id}`
  // 会话行（上提以便 HoverCard 包裹）。单击立即打开、零延迟；
  // 模块级 pending（按 sessionId 记）只判定同一会话在
  // DOUBLE_CLICK_WINDOW_MS 内的第二次点击 → 内联重命名，其余点击记
  // pending 后立即打开。suppressClickRef（拖拽尾随 click）入口即生效，
  // 行外点击取消 pending（document 监听）；行渲染 data-session-id 供壳
  // 做包含判定；标题用官方 displayTitle（绝不渲染"未命名会话"）。
  const sessionTitleText = session.displayTitle
  const sessionRow = (
    <div
      ref={rowRef}
      className={clsx(
        cc.sessionRow,
        ghost && cc.sessionGhost,
        current && cc.sessionActive,
        menuOpenRow && cc.sessionMenuOpen,
        session.archived === true && cc.sessionArchived,
        marker === 'before' && cc.dropBefore,
        marker === 'after' && cc.dropAfter,
      )}
      role="treeitem"
      aria-selected={current}
      tabIndex={-1}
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
            sourceId: server.id,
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
        if (event.dataTransfer.dropEffect === 'move' && sessionDrag !== null && sessionDrag.over !== null) {
          commitSessionDrag(server, sessionDrag, sessionDrag.over)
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
          commitSessionDrag(server, sessionDrag, { id: session.id, half })
        }}
      onClick={() => {
        if (suppressClickRef.current) return
        // ghost 行是不可交互的布局占位（visibility:hidden，点击到不了）；防御性守卫。
        if (ghost) return
        // 归档行占据原槽位但不可打开：就地提示（上游 notifyArchivedNotOpenable），
        // 不 arm pending、不进入打开流程。
        if (session.archived === true) {
          showNotice(server.id)
          return
        }
        // 菜单展开或本行重命名进行中：忽略整次点击（不 arm、不开会话）。
        if (menuOpenRow || renamingRow) return
        // 单击立即打开（零延迟）：pending 只回答"是否同一会话在窗口内的
        // 第二次点击"，那次进入内联重命名；其余记 pending 后立即打开。
        // openSession 幂等，误判的慢第二次点击只重开（no-op），绝不可能误改名。
        if (noteSessionRowClick(server.id, session.id)) {
          // 空白"新建会话"占位行无内容可改名——双击不得进入内联重命名（会把暂存会话改名写到 wire）。
          if (session.blank === true) return
          setRenaming({
            sourceId: server.id,
            kind: 'session',
            id: session.id,
            value: session.title,
          })
          return
        }
        // 打开真实会话会把活动 current 从空白行切走，App 随后重派生——同步先 arm
        // ghost 槽占住布局位，列表在双击窗口内不位移，第二次点击仍落在目标行。
        armBlankGhostForClick()
        openSession(server.id, session.id)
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
      {session.archived !== true && session.blank !== true && server.id === chamberInstanceId
        && renderSessionSeat('sidebar.session.row.leading', { sessionId: session.id })}
      <MarqueeText ref={titleRef} className={cc.sessionTitle}>
        {session.blank === true ? t('session.new') : sessionTitleText}
      </MarqueeText>
      {session.archived !== true && session.blank !== true && server.id === chamberInstanceId
        && renderSessionSeat('sidebar.session.row.trailing', { sessionId: session.id })}
      {/* 空白（新建）行是临时占位：kebab（含 fork/归档）作用于不存在的内容，整簇隐藏。 */}
      {session.blank !== true && (
      <span
        className={clsx(cc.rowActions, menuOpenRow && cc.rowActionsVisible)}
        onClick={(event) => {
          // 不变量（见 pending-click.ts 头）：stopPropagation 必须与 clearPendingClick 成对。
          event.stopPropagation()
          clearPendingClick()
        }}
      >
        <Menu
          // 同上：保留 `closeOnPointerLeave`，用 `compact`。
          compact
          portal
          closeOnPointerLeave
          align="end"
          open={menuOpenRow}
          onClose={() => closeMenu(sessionKey)}
          onSelect={(id: string) => {
            // 与三个行内按钮同一条本仓约定：菜单在 portal 里，"按住 kebab 拖动行、在菜单上松手"
            // 的尾随 click 会被当成一次菜单选择。pin 是首项，最容易被这一击命中；四个动作共用此门。
            if (suppressClickRef.current) return
            closeMenu(sessionKey)
            if (id === 'rename') {
              setRenaming({
                sourceId: server.id,
                kind: 'session',
                id: session.id,
                value: session.title,
              })
            } else if (id === 'fork') {
              onForkSession(server, session)
            } else if (id === 'archive') {
              // 归档行走恢复方向（上游同一菜单项的两个方向）。
              if (session.archived === true) {
                onUnarchiveSession(server, session.id)
              } else {
                // 标题随行传入：拒绝相位（两段式确认）要用它。
                onArchiveSession(server, session.id, session.displayTitle)
              }
            } else if (id === 'pin') {
              onPinSession(server, session.id, session.pinned === true)
            } else if (id === 'mark') {
              // Desired state = NOT the current unread bit (upstream: markSession(id, !unread));
              // a read is clamped to the Host's completedTurn (see session-status-marks.ts).
              onMarkSessionRead(server, session.id, !unread)
            } else if (id === 'sessionId') {
              void copySessionId(server.id, session.id)
            }
          }}
          items={menuItems}
          anchor={(
            <button
              type="button"
              className={cc.actionIcon}
              // 行标题即无障碍名。
              aria-label={t('action.menu.session', { name: sessionTitleText })}
              aria-haspopup="menu"
              aria-expanded={menuOpenRow}
              onClick={(event) => {
                event.stopPropagation()
                if (suppressClickRef.current) return
                clearPendingClick()
                toggleMenu(sessionKey)
              }}
            >
              <IconEllipsisOutlineRegular size={16} />
            </button>
          )}
        />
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
              if (session.archived === true) {
                onUnarchiveSession(server, session.id)
                return
              }
              onArchiveSession(server, session.id, session.displayTitle)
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
              onPinSession(server, session.id, session.pinned === true)
            }}
          >
            {session.pinned === true ? <IconPinFillRegular size={14} /> : <IconPinOutlineRegular size={14} />}
          </button>
        </Tooltip>
        )}
      </span>
      )}
      {session.blank !== true && session.updatedAt !== undefined && session.updatedAt > 0
        && session.updatedAt <= 8.64e15 && <SessionTimestamp updatedAt={session.updatedAt} />}
      {/* 尾部状态槽：行右缘的圆环/圆点。hover 时行动作簇换入、本槽换出
          （真正的替换，无占位）；role 条件式，空槽不得注册 live region。 */}
      <span
        className={clsx(cc.sessionStateSlot, sessionStatePending(server, session) !== undefined && cc.sessionStateSlotPending)}
        // 状态与出处的机器可读镜像（不参与渲染）。
        data-chamber-session-state={sessionStateMarker(server, session).state}
        // alpha.1 失败完成：与红点/文案同一判定（呈现档，不新增 state 取值——state 联合由
        // client-core 拥有；失败成功替换 completed 的呈现，故 attributes 上是 completed + failed）。
        data-chamber-session-failed={sessionStateFailed(server, session) ? '' : undefined}
        // 该行事实的观察时刻（host 域 ms；缺席 = 无观察者事实）。
        data-chamber-fact-at={server.runtime?.sessions[session.id]?.factAt}
        data-chamber-state-source={sessionStateMarker(server, session).source}
        // goal 呈现门生效标记（v5 §4 可选属性）：相位 active 即出现
        // ——含 activation unknown；压制中 state 绝不报 completed。
        data-chamber-goal-active={sessionStateMarker(server, session).goalActive ? '' : undefined}
        title={sessionStateLabel(server, session)}
        aria-label={sessionStateLabel(server, session)}
        role={session.archived !== true && sessionStateDot(server, session) !== null ? 'status' : undefined}
      >
        {/* 归档行的状态槽留空（上游同规则：灰行自身承载归档语义，活状态只在悬停卡）。 */}
        {session.archived === true ? null : sessionStateDot(server, session)}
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
      {renamingRow ? (
        <ServerSectionRenameForm placeholder={session.title} mode="sessionRow" />
      ) : (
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
              {server.id === chamberInstanceId && renderSessionSeat('sidebar.session.row.hover', { sessionId: session.id })}
              {/* 归档行：上游只把 done/idle 状态行滤掉（用**派生静息 kind**判，不能用原始 running 位——
                  父行 running=false 而子代理仍在跑时状态行必须保留），归档行总是最后追加（Rows.tsx:432-454）。 */}
              {sessionStateLabel(server, session) !== undefined
                && !(session.archived === true
                  && sessionStateMarker(server, session).state === 'completed') && (
                <div className={cc.hoverStatus}>
                  <span className={clsx(cc.sessionStateSlot, sessionStatePending(server, session) !== undefined && cc.sessionStateSlotPending)}>
                    {sessionStateDot(server, session)}
                  </span>
                  <span>{sessionStateLabel(server, session)}</span>
                </div>
              )}
              {session.archived === true && (
                <div className={cc.hoverStatus}><span>{t('row.archived')}</span></div>
              )}
            </div>
          )}
          openDelayMs={ROW_CARD_OPEN_DELAY_MS}
          disabled={menuOpenRow || sessionDrag !== null || workspaceDrag !== null || serverDrag !== null}
          copyText={session.blank === true ? undefined : sessionTitleText}
          copyLabel={t('action.copy')}
          copiedLabel={t('hover.copied')}
        />
      )}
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
  server, readingReady, workspace, sessions, currentId, sessionMarker, activeSessionDrag, isGhostSession, flat,
  dragAccountKey, dragPlacementId, dragCheckoutPath, revealSessionId, revealFocus,
}: ServerSectionSessionRowsProps) {
  const { rowErrors, menuOpen, renaming, ghostExpiry } = useSidebarSection()
  // 订阅 ghost 到期版本（独立 context）：到期只重算本行表，不会换主 ctxValue、不会重渲行组件。
  useSidebarGhostTick()
  const ghostSlot = (sessionId: string): string => ghostSlotKey(server.id, sessionId)
  // 空账本不查表：绝大多数渲染没有任何行失败（提到 map 外：一次，而不是每行一次）。
  const hasRowErrors = Object.keys(rowErrors).length > 0
  return (
    <>
      {sessions.map((session) => {
        const sessionKey = `${server.id}/session/${session.id}`
        const sessionDragError = hasRowErrors ? rowErrors[`${server.id}/session-drag/${session.id}`] : undefined
        const sessionActionError = !hasRowErrors ? undefined
          : rowErrors[`${server.id}/session/${session.id}/rename`]
            ?? rowErrors[`${server.id}/session/${session.id}/archive`]
            ?? rowErrors[`${server.id}/session/${session.id}/unarchive`]
            ?? rowErrors[`${server.id}/session/${session.id}/pin`]
            ?? rowErrors[`${server.id}/session/${session.id}/fork`]
            // 打开失败落在同一槽位（低优先级——同一行的
            // rename/archive/pin/fork 失败优先，且每行只显示这一条），key 与写入方共享。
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
            server={server}
            readingReady={readingReady}
            session={session}
            current={session.id === currentId}
            ghost={ghost}
            marker={sessionMarker(session.id)}
            activeSessionDrag={activeSessionDrag}
            menuOpenRow={menuOpen[sessionKey] === true}
            renamingRow={renaming !== null && renaming.sourceId === server.id
              && renaming.kind === 'session' && renaming.id === session.id}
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
