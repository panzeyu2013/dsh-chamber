import { useMemo } from 'react'
import type {
  ChamberServerAggregate,
  ChamberServerWorkspace,
} from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { orderUngroupedSessions } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { FLAT_ACCOUNT_KEY, flatAccountKey } from '@dsh-chamber/dsh-chamber-client-core/flat-account'
import {
  partitionPinnedSessions,
  resolvePinnedOrder,
  savedPinOrder,
} from '@dsh-chamber/dsh-chamber-client-core/pin-partition'
import type { ChamberSidebarViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import { checkoutFamilyMainOf } from './checkout-row.ts'
import { orderWorkspaceRows } from './sidebar-context.ts'

type Sessions = ChamberServerWorkspace['sessions']

/** One ordering model for both the rows and their animation/window inputs. */
export function useServerSectionOrder(
  { id, workspaces, pinSetKnown, pinnedSessionIds }: ChamberServerAggregate,
  viewPrefs: ChamberSidebarViewPrefs,
  workspaceOverride: readonly string[] | undefined,
  sessionOverrides: Readonly<Record<string, string[]>>,
  flat: boolean,
) {
  const orderBy = viewPrefs.orderBy?.[id] ?? 'manual'
  const flatKey = flatAccountKey(id)
  const flatOrder = orderBy === 'updated' ? viewPrefs.updatedOrder?.[flatKey] : viewPrefs.flatOrder?.[id]
  const ungroupedOrder = viewPrefs.ungroupedOrder[id]
  const { checkoutOrder, pinnedOrder, updatedOrder } = viewPrefs
  return useMemo(() => {
    const real = workspaces.filter(workspace => workspace.ungrouped !== true)
    const ungrouped = workspaces.find(workspace => workspace.ungrouped === true)
    const orderedWorkspaces = orderWorkspaceRows(id, real, workspaceOverride, checkoutOrder)
    if (ungrouped !== undefined) orderedWorkspaces.push(ungrouped)
    const hostPins = pinSetKnown === true ? pinnedSessionIds : undefined
    const pinnedIds = hostPins === undefined ? undefined : new Set(hostPins)
    const sourcePins = pinnedOrder?.[id]
    const baselinePinOrder =
      hostPins === undefined || (orderBy === 'updated' && sourcePins === undefined)
        ? undefined
        : resolvePinnedOrder(hostPins, sourcePins)
    const partition = (sessions: Sessions, placementKey: string): Sessions => {
      const saved = savedPinOrder(pinnedOrder, id, placementKey)
      const pinOrder =
        hostPins === undefined || saved === sourcePins ? baselinePinOrder : resolvePinnedOrder(hostPins, saved)
      return partitionPinnedSessions(sessions, { pinnedIds, pinOrder })
    }
    const flatMembers = flat ? orderedWorkspaces.flatMap(workspace => workspace.sessions) : []
    const flatSessions = flat
      ? partition(flatOrder === undefined ? flatMembers : orderUngroupedSessions(flatMembers, flatOrder), flatKey)
      : []
    const flatWorkspace: ChamberServerWorkspace = { id: FLAT_ACCOUNT_KEY, title: '', sessions: flatSessions }
    // Checkout rows share the main workspace's order and keep their own pin partition.
    const orderedSessions = new Map<string, Sessions>()
    const sessionsOf = (workspace: ChamberServerWorkspace): Sessions => {
      if (flat) return flatSessions
      const cached = orderedSessions.get(workspace.id)
      if (cached !== undefined) return cached
      const account = id + '/' + (checkoutFamilyMainOf(workspace) ?? workspace.id)
      const stored =
        orderBy === 'updated'
          ? updatedOrder?.[account]
          : workspace.ungrouped === true
            ? ungroupedOrder
            : sessionOverrides[account]
      const wire = workspace.sessions
      const ordered = partition(
        stored === undefined ? wire : orderUngroupedSessions(wire, stored),
        id + '/' + workspace.id,
      )
      orderedSessions.set(workspace.id, ordered)
      return ordered
    }
    return { orderedWorkspaces, orderBy, sessionsOf, flatWorkspace, flatSessions }
  }, [
    id,
    workspaces,
    workspaceOverride,
    checkoutOrder,
    pinSetKnown,
    pinnedSessionIds,
    pinnedOrder,
    updatedOrder,
    orderBy,
    flat,
    flatKey,
    flatOrder,
    ungroupedOrder,
    sessionOverrides,
  ])
}
