/**
 * Internal record/topology types and the per-common-dir mutex.
 */
import type { CreateBranch, CreateResult, PreviewCreateResult, RemoveResult } from './core-types.ts'

export interface RawWorktree {
  path: string
  head: string
  branch: string | null
  locked: boolean
  prunable: boolean
  bare: boolean
  /** TRUE when a mutation-path topology listing could not canonicalize the recorded
   *  path: the directory no longer exists and only its admin record survives. Such rows
   *  carry the raw recorded path - no filesystem probe may touch them, and only the
   *  missing-record removal path can clean them. */
  missing?: boolean
}

export interface WorktreeTopology {
  readonly commonDir: string
  readonly mainPath: string
  readonly worktrees: readonly RawWorktree[]
}

export interface PreviewRecord extends PreviewCreateResult {
  readonly branchMode: CreateBranch['kind']
  /** The chosen start point for a NEW branch (undefined = main checkout HEAD). */
  readonly startRef?: string
  readonly sourceWorkspaceId: string
  readonly basename: string
  readonly createdAt: number
}

export interface CreateOperationRecord {
  readonly previewToken: string
  readonly preview: PreviewRecord
  state: 'ready' | 'creating' | 'uncertain' | 'created'
  updatedAt: number
  attemptedCreate: boolean
  /** Provenance boundary: only an observed zero exit of the ADD step may report a
   *  newly created branch on a reconciled replay. */
  gitAccepted: boolean
  /** True once the second (reset) step populated the `--no-checkout` worktree; a
   *  reconciled replay completes an interrupted checkout exactly once. */
  checkoutCompleted: boolean
  createPromise?: Promise<CreateResult>
  createResult?: CreateResult
}

export interface RemoveIntent {
  /** Absent for an UNREGISTERED worktree removal (next: 'none'). */
  readonly workspaceId?: string
  /** Exact normalized registry path captured before the first mutation. */
  readonly workspacePath?: string
  readonly repoId: string
  readonly worktreeId: string
  readonly commonDir: string
  readonly mainPath: string
  readonly path: string
  readonly branch: string | null
  readonly head: string
  readonly sessionIds: readonly string[]

  /** Optional local branch to delete after removal (design 08 §5.3). */
  readonly deleteBranch?: string
  /** User-authorized discard of uncommitted state: dirty worktrees are removed with
   *  `--force`; branch/commits/HEAD are never touched. Carried so replay keeps the same semantics. */
  readonly discardChanges?: boolean
  branchDeleted?: boolean
  branchDeleteFailed?: boolean
  branchDeleteError?: string
}

export interface RemoveOperationRecord {
  readonly fingerprint: string
  state: 'ready' | 'removing' | 'uncertain' | 'removed'
  updatedAt: number
  attemptedRemove: boolean
  /** Optional branch delete was attempted once (design 08 §5.3). */
  branchDeleteAttempted: boolean
  intent?: RemoveIntent
  promise?: Promise<RemoveResult>
  result?: RemoveResult
}

export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>()

  async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolvePromise => {
      release = resolvePromise
    })
    const tail = previous.then(() => current)
    this.tails.set(key, tail)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }
}
