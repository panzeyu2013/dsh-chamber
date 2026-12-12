/** Connect the sidebar's native drag lifetime to projection and order writes. */

import { useLayoutEffect, useRef, useState, type Dispatch, type DragEvent, type SetStateAction } from 'react'
import { clearPendingClick } from '@dsh-chamber/dsh-chamber-client-core/pending-click'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  nextServerOrder,
  orderServersForDisplay,
  reconciledSessionOrder,
} from '@dsh-chamber/dsh-chamber-client-core/derive'
import { checkoutOrderKey } from '@dsh-chamber/dsh-chamber-client-core/checkout-placement'
import {
  getInstanceClient,
  insertSessionBefore,
  insertWorkspaceBefore,
} from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { resolvePinnedOrder, savedPinOrder } from '@dsh-chamber/dsh-chamber-client-core/pin-partition'
import { flatAccountKey } from '@dsh-chamber/dsh-chamber-client-core/flat-account'
import {
  flushScheduledActivityWrites,
  getViewPrefs,
  updateViewPrefs,
  type ChamberSidebarViewPrefs,
} from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import { resolveWorkspaceDrop } from '@dsh-chamber/dsh-chamber-client-core/workspace-drag-order'
import { orderWorkspaceRows, workspaceDropEnv } from './sidebar-context.ts'
import {
  createSidebarDrag,
  type CheckoutDrag,
  type DropOver,
  type ServerDrag,
  type SessionDrag,
  type SidebarDrag,
  type SidebarDragPreview,
  type SidebarDrags,
  type SidebarDragSnapshot,
  type WorkspaceDrag,
} from './sidebar-drag.ts'
import { findConnectedSidebarSource } from './sidebar-row-menu.ts'
import {
  checkoutFamilyMainOf,
  checkoutPathOf,
  isCheckoutRow,
  isRealWorkspaceRow,
  sessionFullOrder,
} from './checkout-row.ts'
import type { RunAction } from './sidebar-root-actions.ts'

function sourceHasDrag(servers: readonly ChamberServerAggregate[], drag: SidebarDrag): boolean {
  const source = servers.find(
    server => server.id === drag.sourceId && server.sourceFingerprint === drag.sourceFingerprint,
  )
  if (source?.connected !== true) return false
  switch (drag.kind) {
    case 'session':
      return source.workspaces.some(workspace =>
        workspace.sessions.some(
          session => session.id === drag.sessionId && session.archived !== true && session.blank !== true,
        ),
      )
    case 'workspace':
      return source.workspaces.some(workspace => workspace.id === drag.workspaceId)
    case 'checkout':
      return source.workspaces.some(workspace => workspace.id === drag.rowId)
    case 'server':
      return true
  }
}

/** Persist the new order only for the rendered placement targeted by the drop. */
export function movePinnedSessionInPlacement(
  prefs: ChamberSidebarViewPrefs,
  server: Pick<ChamberServerAggregate, 'id' | 'pinnedSessionIds'>,
  drag: Pick<SessionDrag, 'flat' | 'placementId' | 'accountKey' | 'sessionId'>,
  over: NonNullable<SessionDrag['over']>,
  memberIds: readonly string[],
): ChamberSidebarViewPrefs {
  const placementKey = drag.flat ? flatAccountKey(server.id) : `${server.id}/${drag.placementId}`
  const accountKey = drag.flat ? placementKey : `${server.id}/${drag.accountKey}`
  const members = new Set(memberIds)
  const hostOrder = (server.pinnedSessionIds ?? []).filter(id => members.has(id))
  const saved = savedPinOrder(prefs.pinnedOrder, server.id, placementKey)
  const pins = new Set(hostOrder)
  const order =
    prefs.orderBy?.[server.id] === 'updated' && saved === undefined
      ? reconciledSessionOrder(prefs.updatedOrder?.[accountKey] ?? [], memberIds).filter(id => pins.has(id))
      : resolvePinnedOrder(hostOrder, saved)
  const next = nextServerOrder(order, drag.sessionId, over)
  return next === null ? prefs : { ...prefs, pinnedOrder: { ...prefs.pinnedOrder, [placementKey]: next } }
}

export function useSidebarDrags({
  enabled,
  servers,
  viewPrefs,
  sessionOrderOverride,
  setSessionOrderOverride,
  workspaceOrderOverride,
  setWorkspaceOrderOverride,
  runAction,
}: {
  enabled: boolean
  servers: readonly ChamberServerAggregate[]
  viewPrefs: ChamberSidebarViewPrefs
  sessionOrderOverride: Readonly<Record<string, string[]>>
  setSessionOrderOverride: Dispatch<SetStateAction<Record<string, string[]>>>
  workspaceOrderOverride: Readonly<Record<string, string[]>>
  setWorkspaceOrderOverride: Dispatch<SetStateAction<Record<string, string[]>>>
  runAction: RunAction
}): SidebarDrags {
  const [drag, setDrag] = useState<SidebarDragSnapshot | null>(null)
  const applyDrop = useRef<(snapshot: SidebarDragSnapshot, over: DropOver) => void>(() => {})
  const [owner] = useState(() => createSidebarDrag(setDrag, (snapshot, over) => applyDrop.current(snapshot, over)))
  // Keep button presses on a draggable header as regular button presses.
  const dragPressOnButtonRef = useRef(false)
  /** Per-source tail of workspace order writes, so family-block moves cannot interleave. */
  const orderCommitTail = useRef(new Map<string, Promise<void>>())

  useLayoutEffect(() => () => owner.cancel(), [owner])
  useLayoutEffect(() => {
    const current = owner.read()
    if (current !== null && (!enabled || !sourceHasDrag(servers, current))) owner.cancel(current.dragId)
  }, [owner, enabled, servers])

  const beginSidebarDrag = (event: DragEvent<HTMLElement>, next: SidebarDrag, preview?: SidebarDragPreview): void => {
    if (event.defaultPrevented || event.target !== event.currentTarget) return
    if (!enabled || !sourceHasDrag(servers, next)) {
      event.preventDefault()
      return
    }
    clearPendingClick()
    const dragId = owner.begin(event.currentTarget, event.dataTransfer, next, preview?.clear)
    if (dragId === undefined) {
      event.preventDefault()
      return
    }
    try {
      preview?.start(event)
    } catch (error) {
      event.preventDefault()
      owner.cancel(dragId)
      throw error
    }
  }

  // Session-row drag commit. The anchor resolves from the CURRENT rendered order
  // (updated = the shared account order, manual = override-first), never the
  // projection. Updated mode persists into the account order (no wire — 「updated
  // 下拖拽只落 account」); manual mode persists the ungrouped bucket via view prefs
  // and real workspaces over the wire with an optimistic override.
  const commitSessionDrag = (
    server: ChamberServerAggregate,
    activeDrag: SessionDrag,
    over: NonNullable<SessionDrag['over']>,
  ): void => {
    if (activeDrag.sourceId !== server.id) return
    const allSessions = server.workspaces.flatMap(workspace => workspace.sessions)
    const targetSession = allSessions.find(candidate => candidate.id === over.id)
    const sourceSession = allSessions.find(candidate => candidate.id === activeDrag.sessionId)
    if (
      sourceSession === undefined ||
      targetSession === undefined ||
      sourceSession.archived === true ||
      sourceSession.blank === true ||
      (sourceSession.pinned === true) !== activeDrag.pinned ||
      (targetSession.pinned === true) !== activeDrag.pinned
    )
      return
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
    if (
      !activeDrag.flat &&
      (rowOfSession(over.id) !== activeDrag.placementId ||
        rowOfSession(activeDrag.sessionId) !== activeDrag.placementId)
    )
      return
    const flatMemberIds = (checkoutOrder: ChamberSidebarViewPrefs['checkoutOrder']): string[] => {
      // Same composition as ServerSection: displayed family order, then the ungrouped bucket.
      const realWorkspaces = server.workspaces.filter(workspace => workspace.ungrouped !== true)
      const ungroupedWorkspace = server.workspaces.find(workspace => workspace.ungrouped === true)
      const flatWorkspaces = orderWorkspaceRows(
        server.id,
        realWorkspaces,
        workspaceOrderOverride[server.id],
        checkoutOrder,
      )
      if (ungroupedWorkspace !== undefined) flatWorkspaces.push(ungroupedWorkspace)
      return flatWorkspaces.flatMap(workspace => workspace.sessions.map(session => session.id))
    }
    if (activeDrag.pinned) {
      if (server.pinSetKnown !== true) return
      if (viewPrefs.orderBy?.[server.id] === 'updated') flushScheduledActivityWrites()
      updateViewPrefs(prev => {
        const memberIds = activeDrag.flat
          ? flatMemberIds(prev.checkoutOrder)
          : (server.workspaces
              .find(workspace => workspace.id === activeDrag.placementId)
              ?.sessions.map(row => row.id) ?? [])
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
      const renderedOrder =
        orderBy === 'updated'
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
    const workspace = server.workspaces.find(
      candidate => candidate.id === activeDrag.accountKey && (candidate.ungrouped === true) === activeDrag.ungrouped,
    )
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
    const renderedOrder =
      orderBy === 'updated'
        ? reconciledSessionOrder(getViewPrefs().updatedOrder?.[accountKey] ?? [], orderBasis)
        : workspace.ungrouped === true
          ? reconciledSessionOrder(viewPrefs.ungroupedOrder[server.id] ?? [], orderBasis)
          : (sessionOrderOverride[accountKey] ?? orderBasis)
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
    const anchor = sessionIndex === -1 || sessionIndex + 1 >= nextOrder.length ? undefined : nextOrder[sessionIndex + 1]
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
    activeDrag: WorkspaceDrag,
    over: NonNullable<WorkspaceDrag['over']>,
  ): void => {
    // Synthetic cwd-derived groups (`__cwd__:` ids) and derived checkout rows are
    // neither draggable nor a target on the WIRE: a checkout row has no host
    // workspace id (insertWorkspaceBefore would 404), and it reorders through its
    // own family sub-order (commitCheckoutDrag → view-prefs).
    const realWorkspaceIds = server.workspaces.filter(isRealWorkspaceRow).map(workspace => workspace.id)
    const env = workspaceDropEnv(server.id, realWorkspaceIds, workspaceOrderOverride[server.id], viewPrefs.folded)
    const verdict = resolveWorkspaceDrop(env, activeDrag.workspaceId, over)
    if (verdict.kind !== 'move') return
    setWorkspaceOrderOverride(prev => ({ ...prev, [server.id]: verdict.order }))
    // The wire anchor is the element the moved block lands BEFORE (undefined =
    // append); anchoring every member on it in block order yields `verdict.order`.
    const movedLast = verdict.moved[verdict.moved.length - 1]!
    const lastIndex = verdict.order.indexOf(movedLast)
    const wireAnchor =
      lastIndex === -1 || lastIndex + 1 >= verdict.order.length ? undefined : verdict.order[lastIndex + 1]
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
    activeDrag: CheckoutDrag,
    over: NonNullable<CheckoutDrag['over']>,
  ): void => {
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
  const commitServerDrag = (activeDrag: ServerDrag, over: NonNullable<ServerDrag['over']>): void => {
    updateViewPrefs(prev => {
      const renderedOrder = orderServersForDisplay(servers, prev.serverOrder).map(server => server.id)
      const nextOrder = nextServerOrder(renderedOrder, activeDrag.sourceId, over)
      if (nextOrder === null) return prev
      return { ...prev, serverOrder: nextOrder }
    })
  }
  useLayoutEffect(() => {
    applyDrop.current = (snapshot, over) => {
      if (!enabled) return
      const source = findConnectedSidebarSource(snapshot.sourceId, snapshot.sourceFingerprint)
      if (source === undefined) return
      switch (snapshot.kind) {
        case 'session':
          commitSessionDrag(source, snapshot, over)
          break
        case 'workspace':
          commitWorkspaceDrag(source, snapshot, over)
          break
        case 'checkout':
          commitCheckoutDrag(source, snapshot, over)
          break
        case 'server':
          commitServerDrag(snapshot, over)
          break
      }
    }
  })

  return {
    sessionDrag: drag?.kind === 'session' ? drag : null,
    workspaceDrag: drag?.kind === 'workspace' ? drag : null,
    checkoutDrag: drag?.kind === 'checkout' ? drag : null,
    serverDrag: drag?.kind === 'server' ? drag : null,
    beginSidebarDrag,
    hoverSidebarDrag: owner.hover,
    dropSidebarDrag: owner.drop,
    dragPressOnButtonRef,
  }
}
