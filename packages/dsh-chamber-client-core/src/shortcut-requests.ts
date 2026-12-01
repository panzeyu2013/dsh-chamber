/**
 * Page-level shortcut request bus (P1-4).
 *
 * N instance contexts each own a ShortcutsService: a web keydown is consumed by
 * whichever service sees it first, and a native gesture is dispatched to every
 * mounted service. The command therefore cannot be observed from "the painted
 * shell's own store": a hidden shell may be the one that ran `session.search` /
 * `workspace.add`. Shortcut bridges translate any shell's command-store edge into
 * one request here; every SidebarRoot subscribes, and only the shell whose id is
 * the current painted source acts on it.
 *
 * Deliberately no queue: a request with no subscriber is dropped. Queueing would
 * replay a boot-time key on the first shell that later becomes painted.
 */
import { assertSingletonModule } from './singleton.ts'

assertSingletonModule('shortcut-requests')

export type ShortcutRequestKind = 'search' | 'add'

export interface ShortcutRequest {
  readonly kind: ShortcutRequestKind
}

export type ShortcutRequestListener = (request: ShortcutRequest) => void

/** Duplicate native dispatches from N services arrive within one gesture; this window
 *  collapses them into one UI action. A repeated user gesture inside 120ms is rare and
 *  is intentionally collapsed too. */
export const SHORTCUT_COALESCE_MS = 120

/** Last request stamp used by a consumer to collapse native N-service duplicates. */
export interface ShortcutRequestStamp {
  readonly kind: ShortcutRequestKind | ''
  readonly at: number
}

/**
 * Whether a consumer should act on a request kind at `now`.
 * @param stamp - last handled kind/time; empty kind means none.
 * @param kind - incoming request kind.
 * @param now - monotonic clock reading.
 * @returns false only for the same kind inside the coalesce window.
 */
export function shouldHandleShortcut(
  stamp: ShortcutRequestStamp,
  kind: ShortcutRequestKind,
  now: number,
): boolean {
  return stamp.kind !== kind || now < stamp.at || now - stamp.at >= SHORTCUT_COALESCE_MS
}

const listeners = new Set<ShortcutRequestListener>()

/** Publish one request to every current subscriber; listener failures stay isolated. */
export function publishShortcutRequest(kind: ShortcutRequestKind): void {
  const request: ShortcutRequest = { kind }
  for (const listener of [...listeners]) {
    try {
      listener(request)
    } catch (error) {
      console.error('[chamber] shortcut request listener failed:', error)
    }
  }
}

/** Subscribe to page-level shortcut requests; returns the unsubscribe. */
export function subscribeShortcutRequests(listener: ShortcutRequestListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
