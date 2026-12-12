import { join } from 'node:path'
import { READ_TIMEOUT_MS } from './core-constants.ts'
import { GitWorktreeError } from './core-errors.ts'
import { parseWorktreeGitDirPointer } from './core-parse.ts'
import type { WorktreeFileSystem } from './core-types.ts'
import { safeErrorMessage } from './core-validation.ts'

const MAX_SCAN_ENTRIES = 250_000

/** Linked checkouts have a gitdir pointer to a per-worktree Git directory
 *  with a commondir file. A submodule's ordinary gitdir pointer has no commondir. */
async function isLinkedCheckout(fs: WorktreeFileSystem, marker: string, directory: string): Promise<boolean> {
  const gitDir = parseWorktreeGitDirPointer(await fs.readFile(marker), directory)
  if (gitDir === null) return false
  try {
    await fs.lstat(join(gitDir, 'commondir'))
    return true
  } catch (error) {
    if (
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return false
    throw error
  }
}

/** Inspect the tree Git would remove, including ignored directories and linked
 *  checkouts owned by repositories outside the target's Git topology. */
export async function assertNoNestedCheckout(fs: WorktreeFileSystem, root: string): Promise<void> {
  const directories = [root]
  const deadline = performance.now() + READ_TIMEOUT_MS
  let entries = 0
  const checkDeadline = (): void => {
    if (performance.now() >= deadline) throw new Error('directory scan exceeded its time budget')
  }
  try {
    while (directories.length > 0) {
      checkDeadline()
      const directory = directories.pop()!
      for await (const entry of fs.readDirectory(directory)) {
        checkDeadline()
        if (++entries > MAX_SCAN_ENTRIES) throw new Error('directory scan exceeded its entry budget')
        const path = join(directory, entry.name)
        if (entry.name.toLowerCase() !== '.git') {
          if (entry.isDirectory()) directories.push(path)
          continue
        }
        if (directory === root) continue
        if (entry.isDirectory()) {
          directories.push(path)
          continue
        }
        if (!entry.isFile()) throw new Error(`cannot inspect Git marker '${path}'`)
        if (await isLinkedCheckout(fs, path, directory)) {
          throw new GitWorktreeError('nested-worktree', `worktree contains nested worktree(s): ${directory}`, {
            retryable: false,
          })
        }
      }
    }
    checkDeadline()
  } catch (error) {
    if (error instanceof GitWorktreeError) throw error
    throw new GitWorktreeError(
      'path-check-failed',
      `cannot check for nested worktrees under '${root}': ${safeErrorMessage(error)}`,
      { retryable: false },
    )
  }
}
