/**
 * Wire/domain/type surface of the git worktree core.
 */

export type MaybePromise<T> = T | Promise<T>

export interface WorkspaceFact {
  readonly workspaceId: string
  readonly path: string
  /** Protected during removal, never used for discovery or checkout ownership. */
  readonly additionalPaths?: readonly string[]
  readonly sessionIds: readonly string[]
}

export interface AgentFact {
  readonly sessionId: string
  readonly status: 'idle' | 'running'
  /** The session's EFFECTIVE directory: the alpha.2 `workingDirectory` projection when
   *  the host registry carries it, otherwise the immutable header cwd. The archived-aware
   *  running guard compares it against a worktree path, so a session that changed
   *  directory still blocks removal of the worktree it moved into. */
  readonly cwd?: string
  /** The recorded parent session (`session.header.parentSession`). Loaded for EVERY
   *  agent (any status): the deletion guard follows delegation edges from archived
   *  ancestors through idle intermediates to running descendants. */
  readonly parentSessionId?: string
  /** Coarse durable child origin (`session.header.origin`). `'subagent'` marks a
   *  DELEGATION child; ABSENT means the `parentSessionId` edge is FORK lineage. Only
   *  subagent-origin edges are lineage for the archived-aware running guard - a fork edge
   *  TERMINATES the walk (an independent session must never be treated as inert). */
  readonly origin?: 'subagent'
}

export interface WorktreeStateSource {
  listWorkspaces(): MaybePromise<readonly WorkspaceFact[]>
  listAgents(): MaybePromise<readonly AgentFact[]>
  /** The authoritative archived-session set (`workspaceRegistry.archivedSessionIds`).
   *  A missing/invalid surface must THROW - never read as an empty set, which would
   *  silently turn every archived session back into a blocking one. */
  listArchivedSessionIds(): MaybePromise<readonly string[]>
}

export interface GitCommandRequest {
  readonly cwd: string
  readonly args: readonly string[]
  readonly timeoutMs: number
  readonly maxOutputBytes: number
  /** Command-scoped environment additions (the filters reset step's `GIT_CONFIG_*`
   *  overrides). Applied after the runner's fixed Git policy environment, so an
   *  override can never redirect the operation away from the validated cwd. */
  readonly env?: Readonly<Record<string, string>>
}

export interface GitCommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type GitRunner = (request: GitCommandRequest) => Promise<GitCommandResult>

export interface GitChildProcess {
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown }
  readonly stderr: { on(event: 'data', listener: (chunk: Buffer) => void): unknown }
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'close', listener: (code: number | null) => void): unknown
  kill(signal: NodeJS.Signals): boolean
}

export type GitSpawner = (
  command: string,
  args: string[],
  options: {
    readonly cwd: string
    readonly shell: false
    readonly stdio: readonly ['ignore', 'pipe', 'pipe']
    readonly windowsHide: true
    readonly env: NodeJS.ProcessEnv
  },
) => GitChildProcess

export interface WorktreeFileSystem {
  realpath(path: string): Promise<string>
  lstat(path: string): Promise<{ isDirectory(): boolean }>
  readDirectory(path: string): AsyncIterable<{ name: string; isDirectory(): boolean; isFile(): boolean }>
  /** Recursive directory creation (the in-repo worktree pool). */
  mkdir(path: string): Promise<void>
  /** True when `path` exists as a file or directory (git-dir state probes). */
  exists(path: string): Promise<boolean>
  /** Read a small UTF-8 file (the worktree `.git` pointer). Rejects when absent/unreadable. */
  readFile(path: string): Promise<string>
  /** CREATE-ONLY UTF-8 write (the pool self-ignore file): an existing file is never
   *  overwritten and rejects with `EEXIST`, which the caller treats as "already there".
   *  Optional for injected test/filesystem adapters; a missing capability fails closed
   *  at pool creation with `ignore-unavailable`. */
  writeFile?(path: string, content: string): Promise<void>
}

export interface GitWorktreeCoreOptions {
  readonly source: WorktreeStateSource
  readonly git?: GitRunner
  readonly fs?: WorktreeFileSystem
  readonly now?: () => number
  readonly token?: () => string
  /** Test seam; production retains the fixed MAX_OPERATIONS policy. */
  readonly operationCapacity?: number
  /** Test seam for the non-cancelling snapshot response deadline. */
  readonly snapshotWallTimeoutMs?: number
}

export type CreateBranch =
  | { readonly kind: 'existing'; readonly name: string }
  | { readonly kind: 'new'; readonly name: string }

export interface PreviewCreateInput {
  readonly sourceWorkspaceId: string
  readonly basename: string
  readonly branch: CreateBranch
  /** Optional start point for a NEW branch: created from this local branch's head
   *  instead of the main checkout HEAD. Ignored for existing branches. */
  readonly startRef?: string
}

export interface PreviewCreateResult {
  readonly previewToken: string
  readonly expiresAt: number
  readonly repoId: string
  readonly commonDir: string
  readonly mainPath: string
  readonly targetPath: string
  readonly branch: string
  readonly baseHead: string
}

/** On-demand local-branch candidates for the create dialog (design 08 §2.1/§4.1). */
export interface BranchesInput {
  readonly sourceWorkspaceId: string
}

export interface BranchesResult {
  /** Echo of the request capability anchor; the client asserts it (request correlation). */
  readonly sourceWorkspaceId: string
  /** Host-minted opaque repository identity the candidates belong to. */
  readonly repoId: string
  /** Local branch names (`git show-ref --heads`), capped at MAX_BRANCH_CANDIDATES. */
  readonly branches: readonly string[]
  /** Branches currently checked out by SOME worktree of this repository. Advisory: the
   *  authoritative refusal stays `previewCreate`'s `branch-checked-out`. */
  readonly checkedOutBranches: readonly string[]
  /** True when `branches` or `checkedOutBranches` was capped at MAX_BRANCH_CANDIDATES. */
  readonly truncated: boolean
}

export interface CreateInput {
  readonly previewToken: string
  readonly operationId: string
}

export interface CreateResult {
  readonly operationId: string
  readonly created: true
  readonly replayed: boolean
  readonly repoId: string
  readonly worktreeId: string
  readonly commonDir: string
  readonly path: string
  readonly branch: string
  readonly head: string
  /** True only when a NEW branch was created by an `add` this process observed exit zero. */
  readonly branchCreated: boolean
}

export interface EnterInput {
  readonly sessionId: string
  /** The client's canonical checkout-path claim; the host canonicalizes it again and
   *  checks it against the authoritative Git topology. */
  readonly path: string
}

export interface EnterResult {
  readonly sessionId: string
  /** Host-canonical checkout path; the client must compare it with its request. */
  readonly path: string
}

/**
 * Validated enter facts handed from the pure core to the host gateway (design 08
 * §4.2 + the alpha.1 worktree-record interop). NOT a wire type: the gateway
 * commits the working directory and then writes the official
 * `plugin:worktree/entered` record with these fields, so the upstream
 * `exit_worktree` can return the Session to the checkout it came from.
 */
export interface EnterTargetFacts {
  /** Host-canonical entered checkout path. */
  readonly path: string
  /**
   * The checkout the Session entered FROM: its IMMUTABLE header root, canonicalized.
   * This is the value upstream calls `repositoryRoot` (the directory a later
   * `exit_worktree` returns to), and it is deliberately the header root rather than
   * the repository's main checkout: a pool checkout registered as a dsh workspace is
   * itself a legitimate session root, and a session started there must exit back to
   * that workspace, not to a checkout it never worked in.
   *
   * DELIBERATE DEVIATION from upstream's own enter record: alpha.2's `enterCheckout`
   * records `git rev-parse --show-toplevel` of the directory it entered from, while
   * chamber records this immutable header root. The two differ when the header root is
   * a subdirectory of a checkout, or on a nested enter (A→B records the header root, not
   * A). Accepted because the field is only `exit_worktree`'s destination directory —
   * matching uses the record's `path` (the longest entered path containing the cwd), so
   * exit availability and the session-log fold are unaffected; returning to the session's
   * own root is also the chamber-consistent "entered from". Recorded as an accepted
   * deviation for the design 08 §4.2 registration.
   */
  readonly repositoryRoot: string
  /** The entered checkout's branch from the authoritative Git topology; absent for a
   *  detached HEAD (the upstream record schema makes it optional). */
  readonly branch?: string
}

export interface RemoveInput {
  readonly operationId: string
  /** Optional: an UNREGISTERED worktree (no dsh workspace) is removed with this
   *  absent - git-first removal then returns `next: 'none'`. */
  readonly workspaceId?: string
  /** Required when `workspaceId` is absent (unregistered removal): the exact worktree
   *  path, which workspace-based discovery cannot derive. */
  readonly path?: string
  readonly expected: {
    readonly repoId: string
    readonly worktreeId: string
    readonly branch: string | null
    readonly head: string
  }
  /** Optional local branch to delete AFTER the worktree removal: best-effort - a failure
   *  is reported on the result and never rolls back the (already gone) worktree. */
  readonly deleteBranch?: string
  /** Explicit user authorization to DISCARD uncommitted state (dirty/untracked files):
   *  a dirty worktree is removed with `git worktree remove --force` instead of being
   *  rejected. Branch, commits and HEAD are never touched; other guards are unchanged. */
  readonly discardChanges?: boolean
}

export interface RemoveResult {
  readonly operationId: string
  readonly removed: true
  readonly replayed: boolean
  /** Absent when the removed worktree was UNREGISTERED. */
  readonly workspaceId?: string
  readonly repoId: string
  readonly worktreeId: string
  readonly commonDir: string
  readonly path: string
  readonly branch: string | null
  readonly head: string
  /** Fresh membership captured immediately before Git-first removal. */
  readonly sessionIds: readonly string[]
  /** The caller may now delete only this durable workspace registration.
   *  'none' when the removed worktree was UNREGISTERED (no workspace). */
  readonly next: 'delete-workspace' | 'none'
  /** The host never deletes a branch on its own: `branchPreserved` means "preserved
   *  unless the caller explicitly requested deletion", whose outcome the flags report. */
  readonly branchPreserved: true
  /** Set when `deleteBranch` was requested and deleted successfully. */
  readonly branchDeleted?: boolean
  /** Set when `deleteBranch` was requested but failed - the worktree removal still stands. */
  readonly branchDeleteFailed?: boolean
  /** Why the optional branch deletion failed (safe, bounded text). */
  readonly branchDeleteError?: string
}

export interface SnapshotError {
  readonly code: string
  readonly operation: 'discover' | 'list' | 'status' | 'associate'
  readonly message: string
  readonly path?: string
  readonly workspaceId?: string
}

export type GitWorktreeState = 'ready' | 'missing' | 'invalid' | 'not-a-repo'

export type GitAttentionReason = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect'

export interface SnapshotWorktree {
  readonly worktreeId: string
  readonly path: string
  readonly head: string
  readonly branch: string | null
  readonly isMain: boolean
  readonly dirty: boolean | null
  readonly locked: boolean
  /** Path/repository health: ready | missing | invalid | not-a-repo. */
  readonly status: GitWorktreeState
  /** Git HEAD classification: branch | detached | unborn. */
  readonly headState: 'branch' | 'detached' | 'unborn'
  /** Local-ref upstream facts from the status branch header (`## b...u [ahead
   *  N, behind M]`); null/0 when there is no upstream or the status failed. */
  readonly upstream: string | null
  readonly ahead: number
  readonly behind: number
  /** In-progress Git operations detected in the worktree git dir (best-effort). */
  readonly attention: readonly GitAttentionReason[]
  readonly workspaceId: string | null
  readonly sessionIds: readonly string[]
  /** ALL running associated sessions (display fact). */
  readonly runningSessionIds: readonly string[]
  /** The running sessions that actually BLOCK a removal - runningSessionIds minus the
   *  INERT ones (archived, or under an archived ancestor). */
  readonly blockingRunningSessionIds: readonly string[]
}

export interface SnapshotRepository {
  readonly repoId: string
  readonly commonDir: string
  readonly mainPath: string
  readonly worktrees: readonly SnapshotWorktree[]
  /** Local branch names (`git show-ref --heads`) for the create dialog; empty on failure. */
  readonly branches: readonly string[]
}

export interface SnapshotResult {
  readonly repos: readonly SnapshotRepository[]
  readonly errors: readonly SnapshotError[]
  readonly sourceError?: {
    readonly code:
      | 'state-source-unavailable'
      | 'state-source-capacity'
      | 'git-unavailable'
      | 'snapshot-capacity'
      | 'snapshot-deadline'
    readonly message: string
  }
}

export interface GitWorktreeDomainError {
  readonly code: string
  readonly message: string
  readonly retryable?: boolean
  readonly details?: Readonly<Record<string, unknown>>
}

/** Explicit business carrier: the dsh gateway does not preserve thrown error fields. */
export type GitWorktreeDomainResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: GitWorktreeDomainError }

/** Stable action error code; Typert transports the Error message to clients.
 *  INVARIANT: an explicit `retryable: false` is a host-proven PRE-MUTATION refusal (the
 *  only emitters prove the target still exists first). Never throw it from a path that
 *  may have mutated: the client clears its pending "uncertain outcome" recovery on it.
 *  An explicit true, or an absent flag with a code in RETRYABLE_CODES, means
 *  "outcome unverified - same-operation replay is the safe route". */
