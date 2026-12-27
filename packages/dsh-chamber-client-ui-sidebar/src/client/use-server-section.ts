import { useEffect, useId, useRef, useState } from 'react'
import { SESSION_SEARCH_RESULT_LIMIT } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  chamberBridge,
  type ChamberServerAggregate,
  type ChamberServerWorkspace,
} from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  deriveLocalSearchMatches,
  mergeSearchResults,
  sanitizeSearchQuery,
} from '@dsh-chamber/dsh-chamber-client-core/derive'
import { type SearchRow } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { collapseSearch, getSourceSearch } from '@dsh-chamber/dsh-chamber-client-core/search-state'
import { createPrewarmIntent, type PrewarmIntent } from '@dsh-chamber/dsh-chamber-client-core/prewarm-intent'
import { hiddenByMainWorkspaceFold } from '@dsh-chamber/dsh-chamber-client-core/workspace-git-flags'
import { usePaintedSourceSearch, useSidebarPainted } from './sidebar-painted.ts'
import { resolveWorkspaceDrop } from '@dsh-chamber/dsh-chamber-client-core/workspace-drag-order'
import {
  checkoutFamilyMainOf,
  checkoutPathOf,
  isCheckoutRow,
  isRealWorkspaceRow,
  workspaceFlagOf,
} from './checkout-row.ts'
import { useSidebarSection, workspaceDropEnv } from './sidebar-context.ts'
import { useServerSectionReveal } from './use-server-section-reveal.ts'
import { useServerSectionOrder } from './server-section-order.ts'
import { useServerSectionAttention } from './server-section-attention.ts'
import { useBlankRowEntrance } from './rows/blank-row-entrance.ts'
import { useHoverMotionGate } from './use-hover-motion-gate.ts'
import { projectionToLocalSearchSnapshot } from './server-section-model.ts'

/** Subscribe once per source. Row projection and rendering consume one coherent
 * section snapshot, including the disclosure state and search/focus controls. */
export function useServerSection(server: ChamberServerAggregate) {
  const sidebar = useSidebarSection()
  const {
    wide,
    chamberInstanceId,
    useShortcuts,
    viewPrefs,
    sessionOrderOverride,
    workspaceOrderOverride,
    sessionDrag,
    workspaceDrag,
    checkoutDrag,
    serverDrag,
    rowErrors,
    useContextMenu,
    renaming,
  } = sidebar
  const { getTriggerProps } = useContextMenu()
  const menuPrefix = useId()
  const newSessionShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  // 归档筛选三态（per-source 视图选项）：搜索腿、only 空态与行集都由它决定。
  // **降级出处门**：归档集未知（archiveSetKnown !== true）时按 default 渲染、存储值保留
  // （菜单侧同样把选中呈现为 default 并禁用整轴，两边同一条规则，design 06 §3.4）。
  const archivedFilter =
    server.archiveSetKnown === true ? (viewPrefs.archivedFilter?.[server.id] ?? 'default') : 'default'
  // 分组轴（per-source）：'workspace'（默认）| 'workspace-tree' | 'flat'。
  const groupByMode = viewPrefs.groupBy?.[server.id] ?? 'workspace'
  const flatGroupBy = groupByMode === 'flat'
  // Tree parents/depths and the page-level search reveal live in one hook so
  // the file-budgeted section does not grow; the reveal is gated on painted +
  // owning source and expands folds without touching the shell's actions.
  const { treeDepths, revealSessionId, revealFocus } = useServerSectionReveal(
    server,
    groupByMode,
    chamberInstanceId,
    viewPrefs,
  )

  const painted = useSidebarPainted()
  const search = usePaintedSourceSearch(server.id, state => state)
  const searchRoot = useRef<HTMLDivElement | null>(null)
  const searchInput = useRef<HTMLInputElement | null>(null)
  /** 展开搜索时聚焦输入框；必须在胶囊挂载后（见下方 effect）。 */
  const focusSearchOnMount = useRef(false)
  // 搜索胶囊因断连卸载时的焦点落点（见下方 focus-restore）。
  const foldToggleRef = useRef<HTMLButtonElement | null>(null)
  const prevSearchCapsuleMounted = useRef(false)
  /** 上次渲染时焦点是否在胶囊内——卸载后 activeElement 会回落，必须提前记。 */
  const capsuleHeldFocus = useRef(false)
  // alpha.3 #6062：每工作区的注意力窗口水位（只升不降，上游 raiseWatermarks 的等价物）。
  const sessionAttentionFloorRef = useRef<Record<string, number>>({})
  const searchButton = useRef<HTMLButtonElement | null>(null)

  /**
   * 行位移门控（design 06 §7）：动画器在创建行位移动效后通知一次，门控被搬到静止指针
   * 下的行。选中或 facts 更新无需读行 DOM。真实 pointermove/pointerdown 即解除。
   */
  const sectionRef = useRef<HTMLElement | null>(null)
  const gateRowMotion = useHoverMotionGate(sectionRef)
  const currentId = server.id === chamberInstanceId ? server.runtime?.current : undefined
  const motionReady =
    painted &&
    server.aggregateReady === true &&
    workspaceDrag === null &&
    sessionDrag === null &&
    checkoutDrag === null &&
    serverDrag === null
  const enteringKey = useBlankRowEntrance(server, currentId, motionReady, sectionRef, gateRowMotion)
  /**
   * 键盘焦点揭示态（design 08 §3.2）：键盘揭示**只能**落在 JS 驱动的
   * `.rowActionsVisible` 类上——与 kebab 展开同一个类、同一条揭示路径，簇里的按钮才
   * 真的可聚焦。CSS `:has(:focus-visible)` 那条路已被本仓删除：Blink 的 Tab 导航看不到
   * 由 `:has()` 失效触发的 display 变化（受控对照：同页里 `:focus-within` 驱动的簇 Tab
   * 能进、`:has(:focus-visible)` 驱动的簇被跳过，强制出帧也一样），规则在也只会"看得见、
   * 进不去"。只认 `:focus-visible`：指针点中折叠钮留下的是"聚焦但不可见"的焦点，不该
   * 常驻揭示（当年否掉 `:focus-within` 的理由）。
   */
  const [keyboardFocusKey, setKeyboardFocusKey] = useState<string | null>(null)

  /**
   * 行内重命名表单的 input 带 autoFocus（文本输入聚焦即匹配 `:focus-visible`，本行的
   * `onFocus` 因此会把键置为本行），而四条结束路径（提交 / Escape / 取消 / 保存）都在焦点
   * 仍在行内时卸载表单：Chromium 不发 blur、React 也不为被移除的 target 合成 onBlur，悬留
   * 的键会让该行的操作簇常驻。重命名一结束就清（design 08 §3.2）。
   */
  const inlineRenameActive = renaming?.sourceId === server.id && renaming.sourceFingerprint === server.sourceFingerprint
  const prevInlineRenameActive = useRef(false)
  useEffect(() => {
    if (prevInlineRenameActive.current && !inlineRenameActive) setKeyboardFocusKey(null)
    prevInlineRenameActive.current = inlineRenameActive
  }, [inlineRenameActive])

  /**
   * 意图预热：**本来源头部** hover 的 120ms dwell 机器，一台机器一个来源，
   * 首次指针进入才创建（非 hover 路径零成本）。`onIntent` 只经 chamberBridge
   * 发一条单向请求——队列/预算/抑制纪律全在 App 消费端，这一侧只回答指针
   * 是否真的停留。
   */
  const prewarmIntentRef = useRef<PrewarmIntent | null>(null)
  const prewarmIntent = (): PrewarmIntent => {
    if (prewarmIntentRef.current === null) {
      prewarmIntentRef.current = createPrewarmIntent({
        onIntent: () => {
          chamberBridge.requestIntentPrewarm(server.id)
        },
      })
    }
    return prewarmIntentRef.current
  }
  // StrictMode（dev）会 setup→cleanup→setup：dispose 后必须把 ref 置空，否则
  // 第二次挂载会复用一台永久 inert 的机器，hover 意图静默失效。
  useEffect(
    () => () => {
      prewarmIntentRef.current?.dispose()
      prewarmIntentRef.current = null
    },
    [],
  )

  // 会话行渲染窗口的"已展开"标记：每工作区一个本地浏览态布尔（不持久化、不跨 ctx 同步）。
  const [sessionDisclosure, setSessionDisclosure] = useState<{ expanded: Record<string, boolean>; revision: number }>({
    expanded: {},
    revision: 0,
  })

  const dismissEmptySearch = painted && wide && search?.expanded === true && search.query === ''
  useEffect(() => {
    if (!dismissEmptySearch) return
    const onClick = (event: MouseEvent): void => {
      if (!(event.target instanceof Node)) return
      if (searchRoot.current?.contains(event.target) || searchButton.current?.contains(event.target)) return
      if (getSourceSearch(server.id)?.query === '') collapseSearch(server.id)
    }
    document.addEventListener('click', onClick)
    return () => {
      document.removeEventListener('click', onClick)
    }
  }, [dismissEmptySearch, server.id])

  // The query is sanitized by construction; the loading fallback covers expand-without-query.
  const query = sanitizeSearchQuery(search?.query ?? '')
  // 胶囊卸载（托管 dsh 停机）会让焦点掉到 body（键盘用户迷路）：把焦点
  // 交还给折叠按钮——该头部唯一恒在的键盘入口。
  const searchCapsuleMounted =
    server.connected && viewPrefs.sourceFolded?.[server.id] !== true && search?.expanded === true
  // 展开后聚焦输入框：挂载前 ref 为空，必须等这一轮提交后再聚焦。flag 在提交后的
  // effect 里消费——渲染期消费会在被丢弃的并发渲染里把 flag 花掉（微任务还可能早于
  // 提交），胶囊展开却不聚焦。
  useEffect(() => {
    if (!searchCapsuleMounted || !focusSearchOnMount.current) return
    focusSearchOnMount.current = false
    searchInput.current?.focus()
  }, [searchCapsuleMounted])
  useEffect(() => {
    // 仅当焦点确实落在胶囊里才回交给折叠按钮：任何断连都不该把用户从
    // 别处抢回头部。判定必须在卸载之后（activeElement 已回落到 body），
    // 用卸载前记录的"胶囊是否持有焦点"。断连会在同一批清掉搜索状态，
    // 判定条件必须是"连接事实"而不是 expanded——折叠路径不会误抢。
    // wasMounted 必须在更新 prev 之前取：胶囊挂载的那次提交里自动聚焦会让
    // onFocusCapture 记下 held=true，旧写法在同一次提交里又把记录清掉，导致断连
    // 卸载时焦点掉到 body。只在"挂载 → 卸载"的转换上清记录。
    const wasMounted = prevSearchCapsuleMounted.current
    prevSearchCapsuleMounted.current = searchCapsuleMounted
    if (wasMounted && !searchCapsuleMounted && capsuleHeldFocus.current && server.connected !== true) {
      foldToggleRef.current?.focus()
    }
    if (wasMounted && !searchCapsuleMounted) capsuleHeldFocus.current = false
  }, [searchCapsuleMounted, server.connected])
  const currentRemote =
    search !== undefined && search.query === query
      ? search
      : { query, status: 'loading' as const, items: [] as SearchRow[], hasMore: false }
  // Render-side merge: the aggregate's LOCAL metadata matches
  // (title/workspace-label substring over the visible projection)
  // plus the remote content-search page. 远程腿按可见集过滤——投影已
  // 过滤 subagent 与 blank-non-current；归档行按 archivedFilter 进出投影，
  // 因此 show/only 下归档命中同样进入可见集（搜索跟随筛选，上游同规则）；
  // 空集（断连/未就绪）时 mergeSearchResults 降级为不过滤。
  // 空 query 短路在调用点：结果树只由 query !== '' 渲染，整投影快照
  // （projectionToLocalSearchSnapshot）与可见集都只在这条分支里构建。
  let merged: { items: SearchRow[]; hasMore: boolean } | undefined
  if (query !== '') {
    const visibleIds = new Set<string>()
    for (const workspace of server.workspaces) {
      for (const session of workspace.sessions) visibleIds.add(session.id)
    }
    merged = mergeSearchResults(
      deriveLocalSearchMatches(projectionToLocalSearchSnapshot(server), query, archivedFilter),
      currentRemote,
      SESSION_SEARCH_RESULT_LIMIT,
      visibleIds,
      server.aggregateReady === true,
    )
  }
  // Server-level fold hides the ENTIRE workspace list; per-workspace
  // folds are untouched (see toggleSourceFold), so expand restores them.
  const sourceFolded = viewPrefs.sourceFolded?.[server.id] === true
  // This server's open-failure rows from the outcome channel. Both
  // key ends are anchored literals (`${server.id}/session/` … '/open'),
  // so the slice recovers any embedded session id verbatim; the
  // rename/archive/fork family shares the prefix but ends in its own
  // suffix, and no other key family ends in '/open'.
  const serverOpenFailures: { sessionId: string; message: string }[] = []
  // 空错误账本直接留下空数组：绝大多数渲染没有任何行失败，不扫描全表。
  const hasRowErrors = Object.keys(rowErrors).length > 0
  if (hasRowErrors) {
    const openErrorPrefix = `${server.id}/session/`
    for (const [key, message] of Object.entries(rowErrors)) {
      if (!key.startsWith(openErrorPrefix) || !key.endsWith('/open')) continue
      serverOpenFailures.push({
        sessionId: key.slice(openErrorPrefix.length, key.length - '/open'.length),
        message,
      })
    }
  }
  const { orderedWorkspaces, orderBy, sessionsOf, flatWorkspace, flatSessions } = useServerSectionOrder(
    server,
    viewPrefs,
    workspaceOrderOverride[server.id],
    sessionOrderOverride,
    flatGroupBy,
  )
  // Folding a git MAIN workspace folds the WHOLE repository group: derived
  // (worktree) rows — those whose git flag carries mainWorkspaceId — hide
  // while the main is folded and return on expand; worktrees of an
  // unregistered main stay visible. Once the main's registration vanishes
  // (external deletion) the stale fold pref must not lock derived rows
  // hidden with no expand control. Rows carry no destructive in-flight
  // state (git saga surfaces at source level, rowErrors restore on expand).
  const visibleOrderedWorkspaces = (() => {
    const liveWorkspaceIds = new Set(server.workspaces.map(row => row.id))
    return orderedWorkspaces.filter(workspace => {
      if (workspace.ungrouped === true || workspace.synthetic === true) return true
      // 派生 checkout 行的 git flag 由行自身合成（flags store 不发布合成行），
      // 主行折叠据此一并隐藏同族 checkout 行（design 08 §3.2-§3.3「折叠」）。
      const flag = workspaceFlagOf(server.id, workspace)
      const mainId = flag?.mainWorkspaceId
      if (mainId === undefined) return true
      const foldedMain = viewPrefs.folded[`${server.id}/${mainId}`] === true
      const mainPresent = liveWorkspaceIds.has(mainId)
      return !hiddenByMainWorkspaceFold(flag, foldedMain, mainPresent)
    })
  })()
  // The first insertion boundary of the list draws a top indicator while
  // the marker on the first real group is suppressed. The boundary is the
  // first VISIBLE row of the DISPLAY order (override- and fold-aware);
  // synthetic cwd-derived groups are never drop targets.
  // 拖拽环境只为**本来源正在拖工作区**时构建（Set + 序数组 + 两个闭包 + 线性
  // hidden() 扫描否则每渲染白付）；消费方都已在 workspaceDrag 门内。
  const workspaceDragLive = workspaceDrag !== null && workspaceDrag.sourceId === server.id
  const dropEnv = workspaceDragLive
    ? workspaceDropEnv(
        server.id,
        server.workspaces
          // 派生 checkout 行不是宿主 workspace：它不参与族 resolver 的
          // 成员集合（自己的子序由 commitCheckoutDrag 落 view-prefs）。
          .filter(workspace => isRealWorkspaceRow(workspace))
          .map(workspace => workspace.id),
        workspaceOrderOverride[server.id],
        viewPrefs.folded,
      )
    : undefined
  const firstDropRow = dropEnv?.order.find(id => !dropEnv.hidden(id))
  const workspaceDropAtListStart =
    firstDropRow !== undefined &&
    workspaceDrag !== null &&
    workspaceDrag.sourceId === server.id &&
    workspaceDrag.over !== null &&
    workspaceDrag.over.id === firstDropRow &&
    workspaceDrag.over.half === 'before'
  // shared/workspace-drag-order.ts is the single authority every surface
  // asks (marker, onDragOver gate, top indicator, commit): blocked
  // positions — a drop splitting a contiguous repo family — never render
  // a marker and never become the target.
  const workspaceDropBlocked = (targetId: string, half: 'before' | 'after'): boolean => {
    if (dropEnv === undefined || workspaceDrag === null || workspaceDrag.sourceId !== server.id) return false
    const verdict = resolveWorkspaceDrop(dropEnv, workspaceDrag.workspaceId, { id: targetId, half })
    return verdict.kind === 'blocked'
  }
  const workspaceDragMarker = (workspace: ChamberServerWorkspace): 'before' | 'after' | null => {
    if (
      workspace.ungrouped === true ||
      workspace.synthetic === true ||
      workspaceDrag === null ||
      workspaceDrag.sourceId !== server.id ||
      workspaceDrag.over === null
    )
      return null
    // Derived checkout rows never take a family-drop marker: they are not
    // members of the host order the resolver permutes.
    if (isCheckoutRow(workspace)) return null
    if (workspaceDrag.over.id !== workspace.id) return null
    if (workspaceDropAtListStart && workspace.id === firstDropRow) return null
    if (workspaceDropBlocked(workspace.id, workspaceDrag.over.half)) return null
    return workspaceDrag.over.half
  }
  // Derived checkout-row drag: the drop may only land INSIDE the same family's
  // checkout sub-order. Every other target (other families/repos, real rows, the
  // main row) is blocked before a marker is drawn — no resolver, no wire order.
  const checkoutDragLive = checkoutDrag !== null && checkoutDrag.sourceId === server.id
  const checkoutDropHere = (workspace: ChamberServerWorkspace): boolean =>
    isCheckoutRow(workspace) &&
    checkoutFamilyMainOf(workspace) === checkoutDrag?.mainId &&
    checkoutPathOf(workspace) !== checkoutDrag?.path
  const checkoutDragMarker = (workspace: ChamberServerWorkspace): 'before' | 'after' | null => {
    if (!checkoutDragLive || checkoutDrag.over === null) return null
    if (checkoutDrag.over.id !== workspace.id) return null
    if (!checkoutDropHere(workspace)) return null
    return checkoutDrag.over.half
  }
  const browseWorkspaces = flatGroupBy ? [flatWorkspace] : visibleOrderedWorkspaces
  // Removal of a focused row need not fire blur. Check only the focused key,
  // using the same display filters as the workspace headers below.
  const focusMissing =
    keyboardFocusKey !== null &&
    (!server.connected ||
      sourceFolded ||
      merged !== undefined ||
      server.aggregateError !== undefined ||
      flatGroupBy ||
      !visibleOrderedWorkspaces.some(row => `${server.id}/${row.id}` === keyboardFocusKey))
  useEffect(() => {
    if (focusMissing) setKeyboardFocusKey(null)
  }, [focusMissing])
  const windowAttention = useServerSectionAttention(
    server,
    browseWorkspaces,
    sessionsOf,
    currentId,
    server.connected && !sourceFolded && query === '' && server.aggregateError === undefined,
  )
  // 空态种子键与空态门同一条表达式（flat 下工作区可能都在、可见行却为零）。
  const rowKeys: string[] = (flatGroupBy ? flatSessions.length === 0 : server.workspaces.length === 0) ? ['empty'] : []
  const blankKeys: string[] = []
  const addWorkspaceError = rowErrors[`${server.id}/add-workspace`]

  return {
    server,
    sidebar,
    getTriggerProps,
    menuPrefix,
    newSessionShortcut,
    archivedFilter,
    groupByMode,
    flatGroupBy,
    treeDepths,
    revealSessionId,
    revealFocus,
    search,
    searchRoot,
    searchInput,
    focusSearchOnMount,
    foldToggleRef,
    capsuleHeldFocus,
    sessionAttentionFloorRef,
    searchButton,
    sectionRef,
    gateRowMotion,
    currentId,
    motionReady,
    enteringKey,
    keyboardFocusKey,
    setKeyboardFocusKey,
    inlineRenameActive,
    prewarmIntent,
    sessionDisclosure,
    setSessionDisclosure,
    query,
    currentRemote,
    merged,
    sourceFolded,
    serverOpenFailures,
    hasRowErrors,
    orderBy,
    sessionsOf,
    flatSessions,
    firstDropRow,
    workspaceDropAtListStart,
    workspaceDropBlocked,
    workspaceDragMarker,
    checkoutDragLive,
    checkoutDropHere,
    checkoutDragMarker,
    browseWorkspaces,
    windowAttention,
    rowKeys,
    blankKeys,
    addWorkspaceError,
  }
}
export type SectionState = ReturnType<typeof useServerSection>
