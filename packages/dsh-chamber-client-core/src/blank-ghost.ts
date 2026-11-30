/**
 * Blank "new session" ghost grace, shared by the sidebar (arms it on the
 * transition click) and the App projection (keeps the row in `sessionVisible`).
 * Source-scoped because cloned instances can carry the SAME session UUID;
 * entries expire after `BLANK_GHOST_GRACE_MS` and are swept on arm/read.
 */
import { assertSingletonModule } from './singleton.ts'

assertSingletonModule('blank-ghost')

/** Covers the 350 ms double-click window plus the time to reproject the rows. */
export const BLANK_GHOST_GRACE_MS = 450

const ghosts = new Map<string, Map<string, number>>()

export function armBlankGhost(sourceId: string, sessionId: string, now = Date.now()): void {
  for (const [id, sessions] of ghosts) {
    for (const [session, expiry] of sessions) {
      if (expiry <= now) sessions.delete(session)
    }
    if (sessions.size === 0) ghosts.delete(id)
  }
  const sessions = ghosts.get(sourceId) ?? new Map<string, number>()
  sessions.set(sessionId, now + BLANK_GHOST_GRACE_MS)
  ghosts.set(sourceId, sessions)
}

/** An armed ghost can change a source's projected membership without a snapshot update. */
export function hasLiveBlankGhost(sourceId: string, now: number): boolean {
  const sessions = ghosts.get(sourceId)
  if (sessions === undefined) return false
  for (const expiry of sessions.values()) {
    if (expiry > now) return true
  }
  return false
}

export function isLiveBlankGhost(sourceId: string, sessionId: string, now: number): boolean {
  const sessions = ghosts.get(sourceId)
  const expiry = sessions?.get(sessionId)
  if (expiry === undefined) return false
  if (expiry > now) return true
  sessions?.delete(sessionId)
  if (sessions?.size === 0) ghosts.delete(sourceId)
  return false
}

/** Test-only: clear the grace ledger shared by tests in one process. */
export function __resetBlankGhostsForTests(): void {
  ghosts.clear()
}
