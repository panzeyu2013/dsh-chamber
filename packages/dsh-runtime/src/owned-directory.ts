/**
 * Junction-safe removal for application-owned directories.
 *
 * Mirrors upstream apps/desktop/src/owned-directory.ts: the root and every nested
 * entry are lstat'ed, links (symlinks/junctions/reparse points) are unlinked as the
 * link itself and never visited, and non-directory roots are rejected. Missing roots
 * are ignored. Callers that may contain read-only entries run makeOwnedTreeWritable
 * first, matching the runtime installer's existing read-only handling.
 */
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Remove an owned directory and its contents, unlinking root and nested links.
 * Missing roots are ignored; existing roots must be directories or links.
 * @param path - owned directory or link to remove; link targets are preserved.
 */
export function removeOwnedDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat === undefined) return
  if (stat.isSymbolicLink()) {
    unlinkSync(path)
    return
  }
  if (!stat.isDirectory()) throw new Error(`owned directory path is not a directory: ${path}`)
  // Recursive rm can follow nested Windows junctions/reparse points into installed resources.
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) removeOwnedDirectory(child)
    else unlinkSync(child)
  }
  rmdirSync(path)
}
