import { sourceBoundBasePath } from '@dsh-chamber/dsh-chamber-wire'
import { instanceBasePath } from './transport-source.ts'

/** Migrate the official Workspace navigation preference from its old per-id key. This
 * value is only a last-open view. Retirement discards an unclaimed legacy preference. */
export function migrateLegacySourceSelection(sourceId: string, fingerprint?: string): void {
  if (sourceId === 'local' || typeof window === 'undefined' || !window.dshChamber?.desktopSsh) return
  try {
    const base = instanceBasePath(sourceId)
    const legacyKey = 'dsh.sessions.current.' + base
    const storage = window.localStorage
    const stored = storage.getItem(legacyKey)
    if (stored === null) return
    if (fingerprint !== undefined) {
      const key = 'dsh.sessions.current.' + sourceBoundBasePath(base, fingerprint)
      if (storage.getItem(key) === null) storage.setItem(key, stored)
    }
    storage.removeItem(legacyKey)
  } catch {
    // Workspace navigation also treats unavailable or full storage as optional.
  }
}
