/** In-source drag state machines and their commit helpers: session/workspace/
 *  server drags, native drag acceptance, trailing-click guards, wire commits. */

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { useDragEdgeScroll } from './drag-edge-scroll.ts'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { nextServerOrder, orderServersForDisplay, reconciledSessionOrder } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { checkoutOrderKey } from '@dsh-chamber/dsh-chamber-client-core/checkout-placement'
import { getInstanceClient, insertSessionBefore, insertWorkspaceBefore } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { resolvePinnedOrder, savedPinOrder } from '@dsh-chamber/dsh-chamber-client-core/pin-partition'
import { flatAccountKey } from '@dsh-chamber/dsh-chamber-client-core/flat-account'
import { flushScheduledActivityWrites, getViewPrefs, updateViewPrefs, type ChamberSidebarViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import { resolveWorkspaceDrop } from '@dsh-chamber/dsh-chamber-client-core/workspace-drag-order'
import {
  orderWorkspaceRows, workspaceDropEnv,
  type CheckoutDragState, type ServerDragState, type SessionDragState, type WorkspaceDragState,
} from './sidebar-context.ts'
import {
  checkoutFamilyMainOf, checkoutPathOf, isCheckoutRow, isRealWorkspaceRow, sessionFullOrder,
} from './checkout-row.ts'
import type { RunAction } from './sidebar-root-actions.ts'

/**
 * Accept the native drag at document level while any row drag is active: row
 * hover still owns the insertion marker, and a release outside the list must not
 * render as a rejected drop before dragend commits that marker.
 */
function useNativeDragAcceptance(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const acceptDrag = (event: DragEvent): void => {
      if (event.defaultPrevented) return
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
    }
    const acceptDrop = (event: DragEvent): void => { event.preventDefault() }
    document.addEventListener('dragover', acceptDrag)
    document.addEventListener('drop', acceptDrop)
    return () => {
      document.removeEventListener('dragover', acceptDrag)
      document.removeEventListener('drop', acceptDrop)
    }
  }, [active])
}

/** Persist the new order only for the rendered placement targeted by the drop. */
export function movePinnedSessionInPlacement(
  prefs: ChamberSidebarViewPrefs,
  server: Pick<ChamberServerAggregate, 'id' | 'pinnedSessionIds'>,
  drag: Pick<SessionDragState, 'flat' | 'placementId' | 'accountKey' | 'sessionId'>,
  over: NonNullable<SessionDragState['over']>,
  memberIds: readonly string[],
): ChamberSidebarViewPrefs {
  const placementKey = drag.flat ? flatAccountKey(server.id) : `${server.id}/${drag.placementId}`
  const accountKey = drag.flat ? placementKey : `${server.id}/${drag.accountKey}`
  const members = new Set(memberIds)
  const hostOrder = (server.pinnedSessionIds ?? []).filter(id => members.has(id))
  const saved = savedPinOrder(prefs.pinnedOrder, server.id, placementKey)
  const pins = new Set(hostOrder)
  const order = prefs.orderBy?.[server.id] === 'updated' && saved === undefined
    ? reconciledSessionOrder(prefs.updatedOrder?.[accountKey] ?? [], memberIds).filter(id => pins.has(id))
    : resolvePinnedOrder(hostOrder, saved)
  const next = nextServerOrder(order, drag.sessionId, over)
  return next === null ? prefs : { ...prefs, pinnedOrder: { ...prefs.pinnedOrder, [placementKey]: next } }
}

export function useSidebarDrags({ servers, viewPrefs, sessionOrderOverride, setSessionOrderOverride, workspaceOrderOverride, setWorkspaceOrderOverride, runAction }: {
  servers: readonly ChamberServerAggregate[]
  viewPrefs: ChamberSidebarViewPrefs
  sessionOrderOverride: Readonly<Record<string, string[]>>
  setSessionOrderOverride: Dispatch<SetStateAction<Record<string, string[]>>>
  workspaceOrderOverride: Readonly<Record<string, string[]>>
  setWorkspaceOrderOverride: Dispatch<SetStateAction<Record<string, string[]>>>
  runAction: RunAction
}) {
  // In-source drag state: cross-source drops are structurally impossible (every
  // target handler is gated on the drag's sourceId matching the hovered group).
  const [sessionDrag, setSessionDrag] = useState<SessionDragState | null>(null)
  const [workspaceDrag, setWorkspaceDrag] = useState<WorkspaceDragState | null>(null)
  // Derived checkout-row drag state (in-family sub-order only; view-prefs, no wire).
  const [checkoutDrag, setCheckoutDrag] = useState<CheckoutDragState | null>(null)
  // Server-group drag state (display-order preference only; commit writes view-prefs, no wire).
  const [serverDrag, setServerDrag] = useState<ServerDragState | null>(null)
  const sessionDropCommitted = useRef(false)
  const workspaceDropCommitted = useRef(false)
  const checkoutDropCommitted = useRef(false)
  const serverDropCommitted = useRef(false)
  /** Per-source tail of workspace ORDER commits: overlapping family-block moves
   *  must not interleave their per-member wire inserts on the host. */
  const orderCommitTail = useRef(new Map<string, Promise<void>>())
  // A trailing `click` after an aborted drag/drop would open the session the row
  // no longer represents; the flag is set on dragstart, cleared after dragend.
  const suppressClickRef = useRef(false)
  // Whether the CURRENT press started on a header BUTTON: dragstart's `target` is
  // the drag SOURCE (the header), not the pressed element, so the press target is
  // recorded on pointerdown — a gesture begun on a button must never initiate a
  // header drag (a >4px micro-drag on the fold toggle would swallow its click).
  const dragPressOnButtonRef = useRef(false)
  const dragActive = sessionDrag !== null || workspaceDrag !== null
    || checkoutDrag !== null || serverDrag !== null
  useNativeDragAcceptance(dragActive)
  useDragEdgeScroll(dragActive)

  // 看门狗：拖拽期间源从投影消失 / 断连（行卸载、外部归档、来源停机）时，dragend 可能落在
  // 已卸载的源节点上而不达 React 的根代理处理器——拖拽态与 suppressClickRef 会永久悬留，
  // 侧栏所有受保护点击被静音。投影变化即清（含点击抑制的兜底清）。
  useEffect(() => {
    const sourceAlive = (sourceId: string): boolean =>
      servers.some(server => server.id === sourceId && server.connected === true)
    // 实体级：源健康但**被拖的行/工作区**已离开投影（外部归档、推送刷新、行卸载）同样算丢——
    // 否则 dragend 不达 React 时点击抑制会永久卡死（第四轮 medium）。
    const sessionAlive = (drag: SessionDragState): boolean =>
      sourceAlive(drag.sourceId)
      && (servers.find(server => server.id === drag.sourceId)?.workspaces
        .some(workspace => workspace.sessions.some(session => session.id === drag.sessionId)) ?? false)
    const workspaceAlive = (drag: WorkspaceDragState): boolean =>
      sourceAlive(drag.sourceId)
      && (servers.find(server => server.id === drag.sourceId)?.workspaces
        .some(workspace => workspace.id === drag.workspaceId) ?? false)
    // A derived checkout row is re-synthesized every projection: it counts as
    // alive while a row with its id still renders (path identity).
    const checkoutAlive = (drag: CheckoutDragState): boolean =>
      sourceAlive(drag.sourceId)
      && (servers.find(server => server.id === drag.sourceId)?.workspaces
        .some(workspace => workspace.id === drag.rowId) ?? false)
    const lost = (sessionDrag !== null && !sessionAlive(sessionDrag))
      || (workspaceDrag !== null && !workspaceAlive(workspaceDrag))
      || (checkoutDrag !== null && !checkoutAlive(checkoutDrag))
      || (serverDrag !== null && !sourceAlive(serverDrag.sourceId))
    if (!lost) return
    suppressClickRef.current = false
    setSessionDrag(null)
    setWorkspaceDrag(null)
    setCheckoutDrag(null)
    setServerDrag(null)
  }, [servers, sessionDrag, workspaceDrag, checkoutDrag, serverDrag])

  // While a SERVER drag is active, a pointer outside every source section clears
  // the marker — releasing outside cancels instead of committing the last one.
  // Session/workspace drags keep release-outside-commits; a whole-group move's
  // blast radius warrants the stricter rule.
  useEffect(() => {
    if (serverDrag === null) return
    const clearMarkerOutsideSections = (event: DragEvent): void => {
      if (!(event.target instanceof Element)) return
      if (event.target.closest('[data-chamber-section]') !== null) return
      setServerDrag(current => (current === null || current.over === null ? current : { ...current, over: null }))
    }
    document.addEventListener('dragover', clearMarkerOutsideSections)
    return () => document.removeEventListener('dragover', clearMarkerOutsideSections)
  }, [serverDrag === null])

  // Session-row drag commit. The anchor resolves from the CURRENT rendered order
  // (updated = the shared account order, manual = override-first), never the
  // projection. Updated mode persists into the account order (no wire — 「updated
  // 下拖拽只落 account」); manual mode persists the ungrouped bucket via view prefs
  // and real workspaces over the wire with an optimistic override.
  const commitSessionDrag = (
    server: ChamberServerAggregate,
    activeDrag: SessionDragState,
    over: NonNullable<SessionDragState['over']>,
  ): void => {
    if (sessionDropCommitted.current) return
    sessionDropCommitted.current = true
    setSessionDrag(null)
    if (activeDrag.sourceId !== server.id) return
    const allSessions = server.workspaces.flatMap(workspace => workspace.sessions)
    const targetSession = allSessions.find(candidate => candidate.id === over.id)
    const sourceSession = allSessions.find(candidate => candidate.id === activeDrag.sessionId)
    if (sourceSession === undefined || targetSession === undefined
      || sourceSession.archived === true || sourceSession.blank === true
      || (sourceSession.pinned === true) !== activeDrag.pinned
      || (targetSession.pinned === true) !== activeDrag.pinned) return
    // blank 落点半边归一（上游：blank 目标一律 after）。
    const half: 'before' | 'after' = targetSession.blank === true ? 'after' : over.half
    const overTarget = { id: over.id, half }
    // 放置门（派生 checkout 行）：一个账号可以渲染成两行（源行 + 它的 checkout 行），
    // checkout 行只持有**已放置**的子序列。跨行 drop 若按渲染序换算锚点，会把会话
    // 静默追加到源序尾部——那不是一次 membership 重排。只允许同行内重排：
    // 源的放置身份（placementId）必须与目标行的放置身份一致，否则落空且不画 marker。
    const rowOfSession = (sessionId: string): string | undefined => {
      for (const candidate of server.workspaces) {
        if (candidate.sessions.some(session => session.id === sessionId)) return candidate.id
      }
      return undefined
    }
    if (!activeDrag.flat && (rowOfSession(over.id) !== activeDrag.placementId
      || rowOfSession(activeDrag.sessionId) !== activeDrag.placementId)) return
    const flatMemberIds = (checkoutOrder: ChamberSidebarViewPrefs['checkoutOrder']): string[] => {
      // Same composition as ServerSection: displayed family order, then the ungrouped bucket.
      const realWorkspaces = server.workspaces.filter(workspace => workspace.ungrouped !== true)
      const ungroupedWorkspace = server.workspaces.find(workspace => workspace.ungrouped === true)
      const flatWorkspaces = orderWorkspaceRows(server.id, realWorkspaces, workspaceOrderOverride[server.id], checkoutOrder)
      if (ungroupedWorkspace !== undefined) flatWorkspaces.push(ungroupedWorkspace)
      return flatWorkspaces.flatMap(workspace => workspace.sessions.map(session => session.id))
    }
    if (activeDrag.pinned) {
      if (server.pinSetKnown !== true) return
      if (viewPrefs.orderBy?.[server.id] === 'updated') flushScheduledActivityWrites()
      updateViewPrefs(prev => {
        const memberIds = activeDrag.flat ? flatMemberIds(prev.checkoutOrder)
          : server.workspaces.find(workspace => workspace.id === activeDrag.placementId)?.sessions.map(row => row.id) ?? []
        return movePinnedSessionInPlacement(prev, server, activeDrag, overTarget, memberIds)
      })
      return
    }
    // 单列表账号：没有 workspace 行可解析；顺序只落本地账号（manual → flatOrder，
    // updated → flatAccountKey(sourceId) 哨兵账号），不发 wire（上游 flat 账号同规则）。
    if (activeDrag.flat) {
      const orderBy = viewPrefs.orderBy?.[server.id] ?? 'manual'
      const memberIds = flatMemberIds(viewPrefs.checkoutOrder)
      const accountKey = flatAccountKey(server.id)
      if (orderBy === 'updated') flushScheduledActivityWrites()
      const renderedOrder = orderBy === 'updated'
        ? reconciledSessionOrder(getViewPrefs().updatedOrder?.[accountKey] ?? [], memberIds)
        : reconciledSessionOrder(viewPrefs.flatOrder?.[server.id] ?? [], memberIds)
      const nextOrder = nextServerOrder(renderedOrder, activeDrag.sessionId, overTarget)
      if (nextOrder === null) return
      if (orderBy === 'updated') {
        updateViewPrefs(prev => ({ ...prev, updatedOrder: { ...prev.updatedOrder, [accountKey]: nextOrder } }))
      } else {
        updateViewPrefs(prev => ({ ...prev, flatOrder: { ...prev.flatOrder, [server.id]: nextOrder } }))
      }
      return
    }
    // Resolve by id AND the drag's ungrouped flag: a real workspace whose wire id
    // ever equaled UNGROUPED_WORKSPACE_ID must not hijack a bucket drag's anchor.
    const workspace = server.workspaces.find(candidate =>
      candidate.id === activeDrag.accountKey && (candidate.ungrouped === true) === activeDrag.ungrouped)
    if (workspace === undefined) return
    const orderBy = viewPrefs.orderBy?.[server.id] ?? 'manual'
    // 锚点空间 = **源的完整成员序**（derive 的 allSessionIds，放置前）：checkout 行只
    // 渲染已放置子集，按渲染序换算会把会话 append 到源序尾部；源行同一条规则（无 checkout
    // 家族时 allSessionIds 缺席，回落行内成员序 = 原行为）。design 08 §3.2-§3.3「会话拖动细节」。
    const orderBasis = sessionFullOrder(workspace)
    const accountKey = `${server.id}/${workspace.id}`
    // Updated branch reads the LIVE store (not this render's snapshot): a
    // promotion can land between render and drop, and stale anchor math would
    // clobber it. 先终刷防抖窗内 pending 的派生 order 再取锚点——否则窗末 flush
    // 会用 tick 前派生的旧 order 覆盖本次提交（静默回退且不自愈）。
    if (orderBy === 'updated') flushScheduledActivityWrites()
    const renderedOrder = orderBy === 'updated'
      ? reconciledSessionOrder(getViewPrefs().updatedOrder?.[accountKey] ?? [], orderBasis)
      : workspace.ungrouped === true
        ? reconciledSessionOrder(viewPrefs.ungroupedOrder[server.id] ?? [], orderBasis)
        : sessionOrderOverride[accountKey] ?? orderBasis
    // Same pure drop resolver as the server-group drag: null = no-op (vanished rows / already in place).
    const nextOrder = nextServerOrder(renderedOrder, activeDrag.sessionId, overTarget)
    if (nextOrder === null) return
    if (orderBy === 'updated') {
      // Updated mode mutates the account order (shared + persisted, bucket
      // included), no wire commit — the wire order is the manual baseline.
      updateViewPrefs(prev => ({ ...prev, updatedOrder: { ...prev.updatedOrder, [accountKey]: nextOrder } }))
      return
    }
    if (workspace.ungrouped === true) {
      updateViewPrefs(prev => ({ ...prev, ungroupedOrder: { ...prev.ungroupedOrder, [server.id]: nextOrder } }))
      return
    }
    setSessionOrderOverride(prev => ({ ...prev, [accountKey]: nextOrder }))
    const sessionIndex = nextOrder.indexOf(activeDrag.sessionId)
    const anchor = sessionIndex === -1 || sessionIndex + 1 >= nextOrder.length
      ? undefined
      : nextOrder[sessionIndex + 1]
    runAction(`${server.id}/session-drag/${activeDrag.sessionId}`, async () => {
      try {
        await insertSessionBefore(getInstanceClient(server.id), workspace.id, activeDrag.sessionId, anchor)
        chamberBridge.requestRefresh(server.id)
      } catch (error) {
        // A failed commit must not masquerade as committed: drop the override (wire truth shows).
        setSessionOrderOverride(prev => {
          const next = { ...prev }
          delete next[accountKey]
          return next
        })
        throw error
      }
    })
  }

  // Real-workspace drag commit: the drop resolver (shared/workspace-drag-order)
  // is the single authority for the whole drag surface — it returns the next full
  // order, a no-op (vanished pieces / already in place) or blocked (a drop that
  // would split a contiguous repo family). A blocked/no-op verdict leaves the
  // order untouched; a git family's main carries the whole family, one wire call per member.
  const commitWorkspaceDrag = (
    server: ChamberServerAggregate,
    activeDrag: WorkspaceDragState,
    over: NonNullable<WorkspaceDragState['over']>,
  ): void => {
    if (workspaceDropCommitted.current) return
    workspaceDropCommitted.current = true
    setWorkspaceDrag(null)
    // Synthetic cwd-derived groups (`__cwd__:` ids) and derived checkout rows are
    // neither draggable nor a target on the WIRE: a checkout row has no host
    // workspace id (insertWorkspaceBefore would 404), and it reorders through its
    // own family sub-order (commitCheckoutDrag → view-prefs).
    const realWorkspaceIds = server.workspaces
      .filter(isRealWorkspaceRow)
      .map(workspace => workspace.id)
    const env = workspaceDropEnv(server.id, realWorkspaceIds, workspaceOrderOverride[server.id], viewPrefs.folded)
    const verdict = resolveWorkspaceDrop(env, activeDrag.workspaceId, over)
    if (verdict.kind !== 'move') return
    setWorkspaceOrderOverride(prev => ({ ...prev, [server.id]: verdict.order }))
    // The wire anchor is the element the moved block lands BEFORE (undefined =
    // append); anchoring every member on it in block order yields `verdict.order`.
    const movedLast = verdict.moved[verdict.moved.length - 1]!
    const lastIndex = verdict.order.indexOf(movedLast)
    const wireAnchor = lastIndex === -1 || lastIndex + 1 >= verdict.order.length
      ? undefined
      : verdict.order[lastIndex + 1]
    // Order commits serialize PER SOURCE: a family-block move is one wire insert
    // per member, and overlapping commits must not interleave their anchors on
    // the host — that would split the family silently. Each insert anchors by id,
    // so a queued commit still converges to its own verdict order.
    const tail = orderCommitTail.current.get(server.id) ?? Promise.resolve()
    const commit = runAction(`${server.id}/workspace-drag/${activeDrag.workspaceId}`, async () => {
      await tail
      try {
        const client = getInstanceClient(server.id)
        for (const workspaceId of verdict.moved) {
          await insertWorkspaceBefore(client, workspaceId, wireAnchor)
        }
        chamberBridge.requestRefresh(server.id)
      } catch (error) {
        // A failed commit must not masquerade as committed: drop the override,
        // and refresh again to converge a PARTIAL multi-member failure.
        setWorkspaceOrderOverride(prev => {
          const next = { ...prev }
          delete next[server.id]
          return next
        })
        chamberBridge.requestRefresh(server.id)
        throw error
      }
    })
    orderCommitTail.current.set(server.id, commit)
    void commit.finally(() => {
      if (orderCommitTail.current.get(server.id) === commit) orderCommitTail.current.delete(server.id)
    })
  }

  // Derived checkout-row drag commit: a DISPLAY sub-order under its family's main
  // row, persisted in the shared view-prefs (`checkoutOrder`, value = canonical
  // paths; key = `__checkout__:<sourceId>/<canonicalMainPath>`). No wire: the row
  // has no host identity, and the family's real rows keep their own order. A drop
  // outside the row's own family (another family, another repository, a real row)
  // is blocked by construction — the marker is never drawn there and this commit
  // returns untouched.
  const commitCheckoutDrag = (
    server: ChamberServerAggregate,
    activeDrag: CheckoutDragState,
    over: NonNullable<CheckoutDragState['over']>,
  ): void => {
    if (checkoutDropCommitted.current) return
    checkoutDropCommitted.current = true
    setCheckoutDrag(null)
    const target = server.workspaces.find(row => row.id === over.id)
    if (target === undefined || !isCheckoutRow(target)) return
    if (checkoutFamilyMainOf(target) !== activeDrag.mainId) return
    const targetPath = checkoutPathOf(target)
    if (targetPath === undefined) return
    const main = server.workspaces.find(row => row.id === activeDrag.mainId)
    if (main === undefined || main.path === undefined) return
    // 当前显示序 = 存储子序对家族 checkout 行集对账后的序；锚点必须算在**渲染序**上。
    const displayedPaths = server.workspaces.flatMap(row => {
      if (!isCheckoutRow(row) || checkoutFamilyMainOf(row) !== activeDrag.mainId) return []
      const path = checkoutPathOf(row)
      return path === undefined ? [] : [path]
    })
    const key = checkoutOrderKey(server.id, main.path)
    const renderedOrder = reconciledSessionOrder(viewPrefs.checkoutOrder?.[key] ?? [], displayedPaths)
    const nextOrder = nextServerOrder(renderedOrder, activeDrag.path, { id: targetPath, half: over.half })
    if (nextOrder === null) return
    updateViewPrefs(prev => ({
      ...prev,
      checkoutOrder: { ...prev.checkoutOrder, [key]: nextOrder },
    }))
  }

  // Server-group drag commit: a pure DISPLAY preference persisted into the shared
  // `serverOrder` view pref (cross-ctx live sync), NO wire and no N-ctx/registry
  // change (navigation is id-keyed). `null` from `nextServerOrder` = no-op, so
  // the write is skipped. The anchor math runs INSIDE the updateViewPrefs mutator
  // against the FRESHEST stored order — another ctx's commit must not be clobbered.
  const commitServerDrag = (
    activeDrag: ServerDragState,
    over: NonNullable<ServerDragState['over']>,
  ): void => {
    if (serverDropCommitted.current) return
    serverDropCommitted.current = true
    setServerDrag(null)
    updateViewPrefs(prev => {
      const renderedOrder = orderServersForDisplay(servers, prev.serverOrder).map(server => server.id)
      const nextOrder = nextServerOrder(renderedOrder, activeDrag.sourceId, over)
      if (nextOrder === null) return prev
      return { ...prev, serverOrder: nextOrder }
    })
  }
  return {
    sessionDrag, setSessionDrag, workspaceDrag, setWorkspaceDrag,
    checkoutDrag, setCheckoutDrag, serverDrag, setServerDrag,
    commitSessionDrag, commitWorkspaceDrag, commitCheckoutDrag, commitServerDrag,
    sessionDropCommitted, workspaceDropCommitted, checkoutDropCommitted, serverDropCommitted,
    suppressClickRef, dragPressOnButtonRef,
  }
}
