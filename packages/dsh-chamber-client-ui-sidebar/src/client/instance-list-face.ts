/**
 * Guarded read of the per-instance list faces the sidebar's runtime-facts producer
 * projects from (`ctx.sessions.list` / `ctx.workspaces.list`). A bare cast over a
 * ctx whose service proxy throws for an uncarried member, or whose observables are
 * absent (a fork, or a future upstream rev that moves the store), would kill the
 * effect on the first snapshot read or half-register a producer that could never
 * report — so a missing face is WARNED and the registration SKIPPED: an inert seam
 * must never be silent.
 */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusFace } from './session-status-face.ts'

/** The ctx services whose `.list` observable the producer reads. */
export type InstanceListServiceName = 'sessions' | 'workspaces'

/** Resolve one list face, or warn and return undefined. `readService` is a thunk
 *  because the cordis ctx proxy throws for a member it does not carry. */
export function resolveInstanceListFace<T>(
  instanceId: string,
  serviceName: InstanceListServiceName,
  readService: () => unknown,
): ObservableSnapshot<T> | undefined {
  let list: unknown
  try {
    list = (readService() as { list?: unknown } | undefined)?.list
  } catch (error) {
    warnSkipped(instanceId, serviceName, error instanceof Error ? error.message : String(error))
    return undefined
  }
  const face = list as { getSnapshot?: unknown; subscribe?: unknown } | undefined
  if (typeof face?.getSnapshot !== 'function' || typeof face.subscribe !== 'function') {
    warnSkipped(instanceId, serviceName, 'the service carries no list observable')
    return undefined
  }
  return list as ObservableSnapshot<T>
}

/**
 * sessions.list publishes immutable snapshots synchronously. Its own status
 * observer can publish once per changed running bit *inside* that dispatch.
 * While a new list is awaiting our listener, those are intermediate views of
 * one commit. Let the list listener read the settled pair exactly once.
 *
 * Advance the cursor before calling out: reentrant status changes and standalone
 * events (including two edges in one turn) must be delivered synchronously.
 * If the list listener runs first, later status events simply take that path.
 */
export function subscribeSessionProjection(
  list: ObservableSnapshot<SessionListState>,
  status: Pick<SessionStatusFace, 'subscribe'>,
  onList: () => void,
  onStatus: () => void,
): () => void {
  let delivered = list.getSnapshot()
  const stopList = list.subscribe(() => {
    delivered = list.getSnapshot()
    onList()
  })
  const stopStatus = status.subscribe(() => {
    if (list.getSnapshot() === delivered) onStatus()
  })
  return () => {
    stopStatus()
    stopList()
  }
}

/**
 * The upstream list also publishes client-only reference counts. Return the new
 * main-view selection when these are the only changed fields, or false when the
 * catalog and runtime rows need to be projected again.
 */
export function currentAfterRetentionUpdate(
  previous: SessionListState,
  next: SessionListState,
): string | undefined | false {
  if (
    previous.phase !== next.phase ||
    previous.ids !== next.ids ||
    previous.projectionsBySession !== next.projectionsBySession
  )
    return false
  const ids = Object.keys(next.byId)
  if (ids.length !== Object.keys(previous.byId).length) return false
  let current: string | undefined
  for (const id of ids) {
    const before = previous.byId[id]
    const after = next.byId[id]
    if (before === undefined || after === undefined) return false
    if (before !== after) {
      const fields = Object.keys(after) as (keyof typeof after)[]
      if (
        fields.length !== Object.keys(before).length ||
        fields.some(
          field => !Object.hasOwn(before, field) || (field !== 'retainedBy' && !Object.is(before[field], after[field])),
        )
      )
        return false
    }
    // Match projectRuntimeFacts when main-view references briefly overlap.
    if (current === undefined && (after.retainedBy?.mainView ?? 0) > 0) current = id
  }
  return current
}

/** One loud line: the producer registration is skipped, and why. */
function warnSkipped(instanceId: string, serviceName: InstanceListServiceName, reason: string): void {
  console.warn(
    `[chamber] sidebar runtime-facts producer for ${instanceId} found no ${serviceName}.list observable ` +
      `(${reason}) — the producer registration is SKIPPED: this instance reports no session/workspace snapshots`,
  )
}
