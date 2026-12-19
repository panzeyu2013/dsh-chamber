/**
 * Shared private-file read wrappers: every gateway state leaf is read through the
 * control-plane no-follow/inode discipline. ENOENT is the only "not there" outcome;
 * every other failure is rethrown loud, never flattened into a default.
 *
 * Mode options come from control-plane `ownerPrivateReadOptions`: POSIX enforces
 * (and optionally tightens) the owner mode, while Windows mode bits are synthetic
 * (ACL-owned) and the required-mode check is omitted there.
 */
import {
  readPrivateFileNoFollow,
  type PrivateFileIdentity,
  type PrivateFileReadOptions,
} from '@dsh-chamber/control-plane'

export interface PrivateFileReadEntry {
  value: string
  mtimeMs: number
  identity: PrivateFileIdentity
}

/** Read one private file; ENOENT → null (absent), everything else rethrown. */
export function readPrivateEntryOrNull(file: string, options: PrivateFileReadOptions): PrivateFileReadEntry | null {
  try {
    return readPrivateFileNoFollow(file, options)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Text projection of {@link readPrivateEntryOrNull} (the common case). */
export function readPrivateTextOrNull(file: string, options: PrivateFileReadOptions): string | null {
  return readPrivateEntryOrNull(file, options)?.value ?? null
}
