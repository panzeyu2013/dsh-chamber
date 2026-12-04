import { forgetMapSources } from './ledger.ts'
import { assertSingletonModule } from './singleton.ts'

assertSingletonModule('membership-grace')

/** Give the host's workspace-attach fact time to follow a create or fork. */
export const MEMBERSHIP_GRACE_MS = 3_000

const createdBySource = new Map<string, Map<string, number>>()
// Keep expired fork candidates until they leave the stray set, so a later
// derive cannot re-arm the same fork while its workspace attach is missing.
const forkedBySource = new Map<string, Map<string, number>>()

function sweepCreated(sourceId: string, now: number): void {
  const source = createdBySource.get(sourceId)
  if (source === undefined) return
  for (const [sessionId, expiry] of source) if (expiry <= now) source.delete(sessionId)
  if (source.size === 0) createdBySource.delete(sourceId)
}

export function armMembershipGrace(sourceId: string, sessionId: string, now = Date.now()): void {
  for (const id of createdBySource.keys()) sweepCreated(id, now)
  const source = createdBySource.get(sourceId) ?? new Map<string, number>()
  source.set(sessionId, now + MEMBERSHIP_GRACE_MS)
  createdBySource.set(sourceId, source)
}

export function membershipGraceActive(sourceId: string, sessionId: string, now: number): boolean {
  return (createdBySource.get(sourceId)?.get(sessionId) ?? -Infinity) > now
}

export function forkMembershipGraceActive(sourceId: string, sessionId: string, now: number): boolean {
  const source = forkedBySource.get(sourceId) ?? new Map<string, number>()
  const existing = source.get(sessionId)
  if (existing !== undefined) return now < existing
  source.set(sessionId, now + MEMBERSHIP_GRACE_MS)
  forkedBySource.set(sourceId, source)
  return true
}

export function retainForkMembershipCandidates(sourceId: string, candidates: ReadonlySet<string>): void {
  const source = forkedBySource.get(sourceId)
  if (source === undefined) return
  for (const sessionId of source.keys()) if (!candidates.has(sessionId)) source.delete(sessionId)
  if (source.size === 0) forkedBySource.delete(sourceId)
}

/** A workspace cache input that changes as this source's grace windows open or expire. */
export function workspaceMembershipGraceKey(sourceId: string, now: number): string {
  sweepCreated(sourceId, now)
  const created = createdBySource.get(sourceId)
  const forked = forkedBySource.get(sourceId)
  if (created === undefined && forked === undefined) return ''
  const forkIds: string[] = []
  for (const [sessionId, expiry] of forked ?? []) if (expiry > now) forkIds.push(sessionId)
  return created === undefined && forkIds.length === 0
    ? ''
    : JSON.stringify([[...(created?.keys() ?? [])], forkIds])
}

export function retainMembershipGraceSources(liveSourceIds: ReadonlySet<string>): void {
  forgetMapSources(createdBySource, id => id, liveSourceIds)
  forgetMapSources(forkedBySource, id => id, liveSourceIds)
}

export function __resetMembershipGracesForTests(): void {
  createdBySource.clear()
  forkedBySource.clear()
}
