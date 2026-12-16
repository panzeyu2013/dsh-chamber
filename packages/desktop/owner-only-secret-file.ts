/**
 * Read an existing desktop credential mirror without following symlinks and
 * tighten it to owner-only 0600 BEFORE any secret bytes enter memory: a looser
 * pre-existing file is tightened, never read loose. Shared by both credential
 * stores (ssh passwords and gateway secrets) so neither silently loses the
 * no-symlink / regular-file / single-link / inode-race discipline. The
 * mechanism is single-sourced in control-plane private-file.ts, reached
 * through the desktop dual-path facade: the read pins the real parent
 * directory, refuses a symlink / multi-link / non-regular leaf, then fchmods
 * the pinned inode. A missing file surfaces as the native ENOENT so callers
 * can tell absence from unsafe evidence; anything unsafe throws a plain Error.
 *
 * Windows has no POSIX mode bit: the leaf's explicit user-only ACL is tightened
 * (and verified) BEFORE the read, fail-closed, on top of the startup directory
 * tightening (host-assembly runs that before the credential stores open). A
 * missing leaf stays native ENOENT; an unsafe leaf (symlink / multi-link /
 * non-regular) is not touched and is rejected by the shared read primitive.
 */

import { lstatSync, type Stats } from 'node:fs'
import { readPrivateFileNoFollow } from './control-plane-module.ts'
import { tightenWindowsAcl } from './win-acl.ts'

/** Injectable seams for the Windows pre-read ACL tightening (tests only). */
export interface OwnerOnlySecretFileDeps {
  platform?: NodeJS.Platform
  tightenWindowsAcl?: typeof tightenWindowsAcl
  lstat?: (path: string) => Stats
}

export function readOwnerOnlySecretFile(file: string, deps: OwnerOnlySecretFileDeps = {}): string {
  if ((deps.platform ?? process.platform) === 'win32') {
    tightenWindowsSecretLeafBeforeRead(file, deps)
    // The verified DACL is authoritative. Do not request POSIX mode changes
    // through a read-only Windows handle (libuv reports a synthetic 0666).
    return readPrivateFileNoFollow(file).value
  }
  return readPrivateFileNoFollow(file, { tightenMode: 0o600 }).value
}

/** Tighten one regular single-link secret leaf's ACL before its bytes are read. */
function tightenWindowsSecretLeafBeforeRead(file: string, deps: OwnerOnlySecretFileDeps): void {
  const stat = inspectLeafAfterStat(file, deps)
  if (stat === null) return
  // Unsafe leaves are never tightened (that would touch a symlink target); the shared
  // read primitive rejects them with its established message before reading bytes.
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) return
  const tighten = deps.tightenWindowsAcl ?? tightenWindowsAcl
  const result = tighten(file, 'file')
  if (!result.ok) throw new Error(`owner-only secret file ACL could not be tightened: ${result.error}`)
}

/** lstat the leaf; null only for ENOENT (native absence stays the read primitive's job). */
function inspectLeafAfterStat(file: string, deps: OwnerOnlySecretFileDeps): Stats | null {
  const lstat = deps.lstat ?? lstatSync
  try {
    return lstat(file) as Stats
  } catch (error) {
    // Absence stays the shared read primitive's native ENOENT (callers distinguish it).
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
