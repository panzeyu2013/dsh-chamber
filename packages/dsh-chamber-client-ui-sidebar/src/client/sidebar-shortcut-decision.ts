/**
 * Pure page-level shortcut gate: which instance/source may act on a published
 * request, and whether the duplicate-native-dispatch coalesce stamp suppresses it.
 * Kept separate from the React consumer so the N-ctx gate is unit-testable.
 */
import {
  shouldHandleShortcut,
  type ShortcutRequestKind,
  type ShortcutRequestStamp,
} from '@dsh-chamber/dsh-chamber-client-core/shortcut-requests'

export interface PageShortcutDecision {
  readonly kind: ShortcutRequestKind
  readonly paintedSource: string | undefined
  readonly instanceId: string | undefined
  readonly searchWired: boolean
  readonly addWired: boolean
  readonly connected: boolean
  readonly aggregateError: boolean
  readonly searchExpanded: boolean
  readonly stamp: ShortcutRequestStamp
  readonly now: number
}

/** Only the painted shell with the matching wired kind and a live source may act;
 *  a duplicate native edge inside the coalesce window is dropped. */
export function decidePageShortcut(input: PageShortcutDecision): ShortcutRequestKind | null {
  if (input.instanceId === undefined || input.paintedSource !== input.instanceId) return null
  if (input.kind === 'search' && !input.searchWired) return null
  if (input.kind === 'add' && !input.addWired) return null
  if (!input.connected) return null
  // A broken aggregate keeps the surface closed unless a search capsule is already
  // open; in that case both the search and add icons are rendered by the header.
  if (input.aggregateError && !input.searchExpanded) return null
  if (!shouldHandleShortcut(input.stamp, input.kind, input.now)) return null
  return input.kind
}
