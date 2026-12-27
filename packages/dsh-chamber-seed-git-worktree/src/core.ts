/**
 * Conservative Git worktree lifecycle core.
 *
 * TRUST BOUNDARY: callers arrive over the instance's host wire as untrusted JSON and
 * never provide a Git command. This module validates the small business vocabulary,
 * derives every argv array itself, invokes Git with shell: false, and caps time and
 * output. The allowlist exposes no network verb, disables credential prompts/lazy fetch
 * and disables hooks. Repository-configured clean/smudge/process filters are DISABLED on
 * the create checkout (forge-parity two-step: enumerate + GIT_CONFIG_* reset with LFS
 * smudging skipped) and may still run on status/remove; that repo config and its
 * subprocesses stay inside the dsh OS user's trusted boundary.
 * This is a host plugin, never a desktop/SSH command relay.
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'

import {
  MAX_BRANCH_CANDIDATES,
  MAX_OPERATIONS,
  MAX_PATH_LENGTH,
  MUTATION_OUTPUT_CAP,
  MUTATION_TIMEOUT_MS,
  OPERATION_TTL_MS,
  PROOF_DEADLINE_MS,
  READ_OUTPUT_CAP,
  READ_TIMEOUT_MS,
  SNAPSHOT_DEADLINE_MS,
  SNAPSHOT_STATUS_TIMEOUT_MS,
} from './core-constants.ts'
import { GitWorktreeError, SUBMODULE_REFUSAL_MESSAGE } from './core-errors.ts'
import {
  assertSafeGitArgv,
  fail,
  nodeFileSystem,
  objectFingerprint,
  opaqueId,
  parseBranchesInput,
  parseRemoveInput,
  safeErrorMessage,
  sameMembership,
} from './core-validation.ts'
import { createLocalGitRunner } from './core-git-runner.ts'
import { createWorktreeCreateOps } from './core-ops-create.ts'
import { createWorktreeSnapshots } from './core-snapshot.ts'
import { readWorktreeSource, requireWorkspace, type SourceSnapshot } from './core-source.ts'
import { assertNoRunningAtPath, assertRemovalAllowed, containsPath, isRegisteredPath } from './core-occupancy.ts'
import { KeyedMutex } from './core-internals.ts'
import { assertNoNestedCheckout } from './core-nested-checkout.ts'
import type {
  CreateOperationRecord,
  PreviewRecord,
  RawWorktree,
  RemoveIntent,
  RemoveOperationRecord,
  WorktreeTopology,
} from './core-internals.ts'
import { isNotARepositoryError, parseWorktreePorcelain, worktreeGitDir } from './core-parse.ts'
import type {
  BranchesInput,
  BranchesResult,
  CreateInput,
  CreateResult,
  EnterTargetFacts,
  GitCommandResult,
  GitRunner,
  GitWorktreeCoreOptions,
  PreviewCreateInput,
  PreviewCreateResult,
  RemoveInput,
  RemoveResult,
  SnapshotResult,
  WorktreeFileSystem,
  WorktreeStateSource,
} from './core-types.ts'

// Public surface re-exported verbatim.
export {
  MAX_BRANCH_CANDIDATES,
  MAX_OPERATIONS,
  MAX_REPOSITORIES,
  MAX_TOTAL_SESSION_MEMBERSHIPS,
  MAX_TOTAL_WORKTREES,
  MAX_WORKSPACES,
  MAX_WORKTREES_PER_REPOSITORY,
  OPERATION_TTL_MS,
  PREVIEW_TTL_MS,
  SNAPSHOT_DEADLINE_MS,
  SNAPSHOT_WALL_TIMEOUT_MS,
} from './core-constants.ts'
export { GitWorktreeError, RETRYABLE_CODES, domainResult } from './core-errors.ts'
export { assertSafeGitArgv } from './core-validation.ts'
export { createLocalGitRunner } from './core-git-runner.ts'
export { parseBranchLine } from './core-parse.ts'
export type {
  AgentFact,
  BranchesInput,
  BranchesResult,
  CreateBranch,
  CreateInput,
  CreateResult,
  EnterInput,
  EnterResult,
  EnterTargetFacts,
  GitAttentionReason,
  GitChildProcess,
  GitCommandRequest,
  GitCommandResult,
  GitRunner,
  GitSpawner,
  GitWorktreeCoreOptions,
  GitWorktreeDomainError,
  GitWorktreeDomainResult,
  GitWorktreeState,
  PreviewCreateInput,
  PreviewCreateResult,
  RemoveInput,
  RemoveResult,
  SnapshotRepository,
  SnapshotResult,
  SnapshotWorktree,
  WorkspaceFact,
  WorktreeFileSystem,
  WorktreeStateSource,
} from './core-types.ts'

/**
 * Pre-mutation failures whose replay would run the SAME deterministic refusal again.
 * When no mutation was attempted AND fresh Git facts still list the bound worktree,
 * `remove()` serializes these with an explicit `retryable: false`. Without the flag the
 * code keeps its host-retryable default and the client mints — or preserves — a
 * git-remove recovery that replays the identical refusal forever (design 08 §6.2's
 * bounded pre-mutation exception; the reported `git rev-parse ... must be run in a work
 * tree` wedge was exactly this path). The fresh-topology check is the safety proof; the
 * volatile operation record is only a precondition (host restart/TTL/capacity).
 *
 * `running-agent-cwd-unavailable` is the same shape one layer up: the running-session
 * guard cannot resolve a blocking agent's cwd, which no retry can change while that
 * session keeps running — a proven "nothing was removed" lets the client clear the
 * dead-end recovery and surface a closable error instead.
 *
 * `git-timeout` / `git-spawn-failed` are DELIBERATELY absent: they can be transient, so
 * a replay may genuinely converge. `state-source-*` stays retryable too: a source read
 * failure cannot prove the operation's state (design 08 §6.4).
 */
const PROVEN_PRE_MUTATION_CODES: ReadonlySet<string> = new Set([
  'git-command-failed',
  'git-protocol-error',
  'git-output-limit',
  'running-agent-cwd-unavailable',
])

/**
 * The `agent-not-ready` refusal (retryable): a just-created session may not be published
 * by the agent registry yet, so the client re-tries `enter` after open. Kept here (the
 * lockstep-scanned core source) so the client's classification table and this host code
 * vocabulary are reviewed side by side.
 */
export function agentNotReady(sessionId: string): GitWorktreeError {
  return new GitWorktreeError('agent-not-ready', `session '${sessionId}' is not loaded yet`, { retryable: true })
}

/** Host-independent lifecycle implementation; tests inject both Git and state. */
export class GitWorktreeCore {
  private readonly source: WorktreeStateSource
  private readonly git: GitRunner
  private readonly fs: WorktreeFileSystem
  private readonly now: () => number
  private readonly nextToken: () => string
  private readonly operationCapacity: number
  private readonly mutex = new KeyedMutex()
  private readonly previews = new Map<string, PreviewRecord>()
  private readonly createOperations = new Map<string, CreateOperationRecord>()
  private readonly createOps: ReturnType<typeof createWorktreeCreateOps>
  private readonly removeOperations = new Map<string, RemoveOperationRecord>()
  private readonly snapshots: ReturnType<typeof createWorktreeSnapshots>

  constructor(options: GitWorktreeCoreOptions) {
    this.source = options.source
    this.git = options.git ?? createLocalGitRunner()
    this.fs = options.fs ?? nodeFileSystem
    this.now = options.now ?? Date.now
    this.nextToken = options.token ?? randomUUID
    this.operationCapacity = options.operationCapacity ?? MAX_OPERATIONS
    if (
      !Number.isSafeInteger(this.operationCapacity) ||
      this.operationCapacity < 1 ||
      this.operationCapacity > MAX_OPERATIONS
    ) {
      fail('invalid-core-option', `operationCapacity must be between 1 and ${MAX_OPERATIONS}`)
    }
    this.snapshots = createWorktreeSnapshots(
      {
        source: this.source,
        fs: this.fs,
        now: this.now,
        existingPath: this.existingPath,
        discover: this.discover.bind(this),
        listWorktrees: (cwd, deadline) => this.listWorktreesWith(args => this.snapshotCommand(cwd, args, deadline)),
        listBranches: this.listBranches.bind(this),
        status: async (cwd, deadline) =>
          (
            await this.snapshotGitChecked(
              cwd,
              ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=normal'],
              deadline,
              SNAPSHOT_STATUS_TIMEOUT_MS,
            )
          ).stdout,
      },
      options.snapshotWallTimeoutMs,
    )
    this.createOps = createWorktreeCreateOps({
      createOperations: this.createOperations,
      mutex: this.mutex,
      nextToken: this.nextToken,
      now: this.now,
      operationCapacity: this.operationCapacity,
      previews: this.previews,
      assertBranchFormat: this.assertBranchFormat.bind(this),
      assertCreatableSource: this.assertCreatableSource.bind(this),
      assertPathAbsent: this.assertPathAbsent.bind(this),
      assertSourceShape: this.assertSourceShape.bind(this),
      completeCheckout: this.completeCheckout.bind(this),
      discover: this.discover.bind(this),
      ensureWorktreeRoot: this.ensureWorktreeRoot.bind(this),
      existingPath: this.existingPath,
      gitChecked: this.gitChecked.bind(this),
      localBranchHead: this.localBranchHead.bind(this),
      pruneCaches: this.pruneCaches.bind(this),
      readWorkspace: async id => requireWorkspace(await readWorktreeSource(this.source), id),
      topology: this.topology.bind(this),
      worktreeRootFor: this.worktreeRootFor.bind(this),
    })
  }

  snapshot(): Promise<SnapshotResult> {
    return this.snapshots.snapshot()
  }

  /** Create-path facade: the body lives in core-ops-create.ts. */
  async previewCreate(untrusted: PreviewCreateInput): Promise<PreviewCreateResult> {
    return await this.createOps.previewCreate(untrusted)
  }

  /** Create-path facade: the body lives in core-ops-create.ts. */
  async create(untrusted: CreateInput): Promise<CreateResult> {
    return await this.createOps.create(untrusted)
  }

  /**
   * On-demand local-branch candidates for the create-worktree dialog (design 08 §2.1/§4.1).
   *
   * Deliberately NOT a snapshot consumer: `snapshot().branches` rides the 30s discovery
   * cache and the page's poll wave, so a branch created out of band (forge composer, agent
   * `enter_worktree`, a terminal) can stay invisible for one wave. The picker needs the
   * value at the moment it opens, so this read reruns the source gates and Git directly:
   * registered workspace -> repository shape -> authoritative main checkout (the exact
   * `previewCreate` preflight) and then `git show-ref --heads`.
   *
   * It reads/writes NEITHER discovery cache and takes NO common-dir mutex: the answer is
   * advisory (a concurrent mutation may be observed mid-flight), and `previewCreate`/
   * `create` stay the authoritative validation inside the lock. Every read failure is
   * LOUD (`git-command-failed`/`git-protocol-error`) - a silent empty list would be
   * indistinguishable from "only main".
   */
  async branches(untrusted: BranchesInput): Promise<BranchesResult> {
    const input = parseBranchesInput(untrusted)
    const state = await readWorktreeSource(this.source)
    const workspace = requireWorkspace(state, input.sourceWorkspaceId)
    const canonicalSource = await this.assertSourceShape(workspace.path)
    const topology = await this.topology(workspace.path)
    await this.assertCreatableSource(canonicalSource, topology)
    const branches = await this.readBranchNames(topology.mainPath)
    const checkedOut = new Set<string>()
    for (const worktree of topology.worktrees) {
      if (worktree.branch !== null) checkedOut.add(worktree.branch)
    }
    const boundedBranches = branches.slice(0, MAX_BRANCH_CANDIDATES)
    const checkedOutBranches = [...checkedOut].sort()
    const boundedCheckedOut = checkedOutBranches.slice(0, MAX_BRANCH_CANDIDATES)
    return {
      sourceWorkspaceId: input.sourceWorkspaceId,
      repoId: opaqueId('repo', topology.commonDir),
      branches: boundedBranches,
      checkedOutBranches: boundedCheckedOut,
      // BOTH arrays are part of the bounded wire payload (the advisory set is bounded by the
      // repository's worktree count in practice, and shares the same hard cap).
      truncated: branches.length > boundedBranches.length || checkedOutBranches.length > boundedCheckedOut.length,
    }
  }

  /**
   * Enter-target validation (the thin `enter` contract, design 08 §4.2): the claimed
   * checkout path must exist, be an exact root listed by the repository's authoritative
   * Git topology, and sit under the session's IMMUTABLE header root (its sandbox root).
   *
   * Deliberately NO common-dir check: a pool checkout registered as a dsh workspace is a
   * legitimate enter target, and a worktree's common dir may sit at the repository root
   * (outside that narrow source root) while the checkout itself is inside it. The Git
   * facts plus the containment check are the whole gate.
   *
   * The working-directory SERVICE is not touched here (the host gateway owns it), so the
   * validation stays testable without a Cordis context.
   *
   * Returns the validated checkout PLUS the two facts the gateway needs to write the
   * official `plugin:worktree/entered` record (alpha.1 worktree projection): the
   * canonical entered path and the canonical session root it entered from
   * (`repositoryRoot` — the directory `exit_worktree` returns to). The branch comes
   * from the same authoritative topology listing, so a detached checkout records no
   * branch (the upstream schema makes it optional).
   * @param headerCwd - the Session's IMMUTABLE header root (its source checkout).
   * @param requestedPath - the claimed checkout path (untrusted).
   * @returns the entered checkout, the root it entered from, and its branch when known.
   */
  async enterTarget(headerCwd: string, requestedPath: string): Promise<EnterTargetFacts> {
    let root: string
    try {
      root = await this.existingPath(headerCwd)
    } catch (error) {
      if (error instanceof GitWorktreeError && (error.code === 'path-unavailable' || error.code === 'unsafe-path')) {
        throw new GitWorktreeError('not-a-repo', `session root '${headerCwd}' is not an existing directory`, {
          retryable: false,
        })
      }
      throw error
    }
    let topology: WorktreeTopology
    try {
      topology = await this.topology(root)
    } catch (error) {
      if (isNotARepositoryError(error)) {
        throw new GitWorktreeError('not-a-repo', `session root '${root}' is not a Git repository`, { retryable: false })
      }
      throw error
    }

    let target: string
    try {
      target = await this.existingPath(requestedPath)
    } catch (error) {
      if (error instanceof GitWorktreeError && (error.code === 'path-unavailable' || error.code === 'unsafe-path')) {
        throw new GitWorktreeError('worktree-not-listed', `'${requestedPath}' is not an existing checkout`, {
          retryable: false,
        })
      }
      throw error
    }
    const listed = topology.worktrees.find(worktree => worktree.path === target && worktree.missing !== true)
    if (listed === undefined) {
      throw new GitWorktreeError(
        'worktree-not-listed',
        `'${target}' is not a worktree root of '${topology.mainPath}'`,
        { retryable: false },
      )
    }
    if (!containsPath(root, target)) {
      throw new GitWorktreeError('outside-writable-root', `'${target}' is outside the session root '${root}'`, {
        retryable: false,
      })
    }
    return {
      path: target,
      // The checkout the Session entered FROM is its immutable header root (see the
      // EnterTargetFacts docstring): exit_worktree must return there, not to the
      // repository's main checkout, when the source workspace is itself a linked checkout.
      // DELIBERATE DEVIATION from upstream's git-toplevel value — only the exit destination
      // differs (exit matches by the record's `path`), see the EnterTargetFacts docstring.
      repositoryRoot: root,
      ...(listed.branch === null ? {} : { branch: listed.branch }),
    }
  }

  async remove(untrusted: RemoveInput): Promise<RemoveResult> {
    const input = parseRemoveInput(untrusted)
    const fingerprint = objectFingerprint(input)
    this.pruneCaches()
    const existing = this.removeOperations.get(input.operationId)
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 'operationId is bound to another removal')
      if (existing.state === 'removing') {
        const result = await existing.promise!
        return { ...result, replayed: true }
      }
      if (existing.state === 'removed') return await this.verifyRemovedReplay(existing)
    }

    if (existing === undefined) {
      this.evictOldestRemoveOperationIfFull()
      if (this.removeOperations.size >= this.operationCapacity) {
        fail('operation-capacity', 'too many retained worktree operations')
      }
    }
    const record: RemoveOperationRecord = existing ?? {
      fingerprint,
      state: 'ready',
      updatedAt: this.now(),
      attemptedRemove: false,
      branchDeleteAttempted: false,
    }
    this.removeOperations.set(input.operationId, record)
    record.state = 'removing'
    record.updatedAt = this.now()
    // Classify ONCE on the recorded promise: every waiter of the same operation id
    // (including concurrent replays that arrive while state === 'removing') must see
    // the same wire classification. The record itself stays 'removing' until the
    // classification — including its fresh-topology proof — has finished, so a third
    // caller cannot start a second mutation while the proof is in flight.
    const promise = this.performRemove(input, record, existing !== undefined).then(
      result => {
        record.state = 'removed'
        record.updatedAt = this.now()
        record.result = result
        record.promise = undefined
        return result
      },
      async (error: unknown) => {
        let classified: unknown = error
        try {
          classified = await this.classifyRemoveFailure(error, record, input)
        } catch {
          // The proof failing must never replace the operation's own error.
        }
        // A host-proven pre-mutation refusal (explicit retryable: false) leaves NO
        // uncertainty: label it 'ready'; every other failure after the attempt stays
        // 'uncertain'.
        const proven = classified instanceof GitWorktreeError && classified.retryable === false
        record.state = record.attemptedRemove && !proven ? 'uncertain' : 'ready'
        record.updatedAt = this.now()
        record.promise = undefined
        throw classified
      },
    )
    record.promise = promise
    return await promise
  }

  /** Reclassify an un-attempted pre-mutation failure only when FRESH Git facts still
   *  list the bound worktree with the same identity. The operation record is volatile
   *  (host restart, 24h TTL, capacity eviction), so `attemptedRemove === false` is a
   *  precondition, never the proof: after a restart a fresh record must still pass the
   *  topology check before the client may clear a pending git-remove recovery. Any
   *  unproven case keeps the original retryable classification (the conservative
   *  outcome).
   *
   *  `attemptBranchDelete` is not covered by `attemptedRemove`, but it swallows every
   *  failure and runs only after a worktree mutation was attempted; no escaping error
   *  can therefore follow a branch mutation.
   */
  private async classifyRemoveFailure(
    error: unknown,
    operation: RemoveOperationRecord,
    input: RemoveInput,
  ): Promise<unknown> {
    if (
      operation.attemptedRemove ||
      !(error instanceof GitWorktreeError) ||
      error.retryable !== undefined ||
      !PROVEN_PRE_MUTATION_CODES.has(error.code)
    ) {
      return error
    }
    if (!(await this.targetStillListed(operation, input))) return error
    return new GitWorktreeError(error.code, error.message, {
      retryable: false,
      ...(error.details === undefined ? {} : { details: error.details }),
    })
  }

  /** Fresh-topology proof with two discovery sources, nearest first:
   *
   *  1. the failure's own path. `rev-parse --git-common-dir` still answers inside a Git
   *     directory or a bare repository, where `--show-toplevel` is exactly what dies —
   *     so this covers the reported wedge even when the repository has no second
   *     registered workspace;
   *  2. any other registered workspace of the same repository (a broken one is skipped).
   *
   *  Both require the `expected.worktreeId` row still listed, present and identical
   *  (branch/HEAD). Absence or a `missing` row proves nothing — a committed removal can
   *  leave the directory behind (design 08 §5.3) — so the caller keeps the original
   *  retryable classification. The proof runs on `PROOF_DEADLINE_MS`: an unbounded walk
   *  could push the remove RPC past the proxy's idle window, and the resulting
   *  `http-error` would re-mint the recovery the proof just cleared.
   */
  private async targetStillListed(operation: RemoveOperationRecord, input: RemoveInput): Promise<boolean> {
    const deadline = this.now() + PROOF_DEADLINE_MS
    let state: SourceSnapshot
    try {
      state = await readWorktreeSource(this.source)
    } catch (error) {
      if (!(error instanceof GitWorktreeError)) throw error
      return false
    }
    for (const candidate of this.proofCandidates(operation, input, state)) {
      const direct = await this.stillListedAt(candidate, input.expected, deadline)
      if (direct !== undefined) return direct
    }
    const walked = new Set<string>()
    for (const workspace of state.workspaces) {
      if (this.now() >= deadline) return false
      let topology: WorktreeTopology
      try {
        topology = await this.topology(workspace.path)
      } catch (error) {
        if (!(error instanceof GitWorktreeError)) throw error
        continue
      }
      if (walked.has(topology.commonDir)) continue
      walked.add(topology.commonDir)
      if (opaqueId('repo', topology.commonDir) !== input.expected.repoId) continue
      return this.stillListedIn(topology.commonDir, topology.worktrees, input.expected)
    }
    return false
  }

  /** Paths the proof may probe directly, nearest first: the recorded intent, an
   *  unregistered target path, then the registered workspace's own path. */
  private proofCandidates(operation: RemoveOperationRecord, input: RemoveInput, state: SourceSnapshot): string[] {
    const candidates: string[] = []
    if (operation.intent !== undefined) candidates.push(operation.intent.path)
    if (input.path !== undefined) candidates.push(input.path)
    if (input.workspaceId !== undefined) {
      const workspace = state.workspaces.find(candidate => candidate.workspaceId === input.workspaceId)
      if (workspace !== undefined) candidates.push(workspace.path)
    }
    return [...new Set(candidates)]
  }

  /** One direct probe. `undefined` = inconclusive (path or probe unavailable, another
   *  repository) and lets the caller try the next source; `true`/`false` are conclusive
   *  for the expected repository. */
  private async stillListedAt(
    path: string,
    expected: RemoveInput['expected'],
    deadline: number,
  ): Promise<boolean | undefined> {
    if (this.now() >= deadline) return undefined
    let commonDir: string
    try {
      const canonical = await this.existingPath(path)
      const result = await this.gitCommand(canonical, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      if (result.exitCode !== 0) return undefined
      commonDir = await this.existingPath(this.singleLine(result.stdout, 'Git common directory'))
    } catch (error) {
      if (!(error instanceof GitWorktreeError)) throw error
      return undefined
    }
    if (opaqueId('repo', commonDir) !== expected.repoId) return undefined
    let rows: RawWorktree[]
    try {
      rows = await this.listWorktreesWith(async args => this.gitCommand(commonDir, args, false))
    } catch (error) {
      if (!(error instanceof GitWorktreeError)) throw error
      return undefined
    }
    const resolved: RawWorktree[] = []
    for (const entry of rows) {
      try {
        resolved.push({ ...entry, path: await this.existingPath(entry.path), missing: false })
      } catch (error) {
        if (!(error instanceof GitWorktreeError)) throw error
        resolved.push({ ...entry, path: resolve(entry.path), missing: true })
      }
    }
    return this.stillListedIn(commonDir, resolved, expected)
  }

  /** The shared "still listed and unchanged" predicate: the expected worktree row must
   *  be listed, present and carry the expected branch/HEAD. */
  private stillListedIn(
    commonDir: string,
    worktrees: readonly RawWorktree[],
    expected: RemoveInput['expected'],
  ): boolean {
    const target = worktrees.find(worktree => opaqueId('worktree', commonDir, worktree.path) === expected.worktreeId)
    return (
      target !== undefined &&
      target.missing !== true &&
      target.branch === expected.branch &&
      target.head === expected.head
    )
  }

  /** A terminal result is a receipt, not a substitute for current Git facts. */
  private async verifyRemovedReplay(record: RemoveOperationRecord): Promise<RemoveResult> {
    const intent = record.intent
    const result = record.result
    if (intent === undefined || result === undefined) {
      throw new Error('removed operation is missing its terminal receipt')
    }
    return await this.mutex.run(intent.commonDir, async () => {
      const topology = await this.topology(intent.mainPath)
      if (
        topology.commonDir !== intent.commonDir ||
        topology.mainPath !== intent.mainPath ||
        opaqueId('repo', topology.commonDir) !== intent.repoId
      ) {
        fail('operation-conflict', 'removed operation repository changed before terminal replay')
      }
      if (topology.worktrees.some(worktree => worktree.path === intent.path)) {
        fail('operation-conflict', 'removed worktree path reappeared before terminal replay')
      }

      const state = await readWorktreeSource(this.source)
      await this.assertRemovedWorkspaceReceipt(intent, state)
      return { ...result, replayed: true }
    })
  }

  private async assertRemovedWorkspaceReceipt(intent: RemoveIntent, state: SourceSnapshot): Promise<void> {
    const workspace = state.workspaces.find(candidate => candidate.workspaceId === intent.workspaceId)
    if (workspace === undefined) return
    if (workspace.path !== intent.workspacePath || !sameMembership(workspace.sessionIds, intent.sessionIds)) {
      fail('operation-conflict', 'workspace receipt changed after Git-first removal')
    }
    await assertNoRunningAtPath(this.existingPath, state, intent.path, workspace)
  }

  private async performRemove(
    input: RemoveInput,
    operation: RemoveOperationRecord,
    replayed: boolean,
  ): Promise<RemoveResult> {
    if (operation.intent !== undefined) {
      return await this.mutex.run(operation.intent.commonDir, async () => {
        return await this.reconcileBoundRemove(input, operation, operation.intent!, true)
      })
    }

    // UNREGISTERED removal: discover from the explicit path, keep git-level guards, return next: 'none'.
    if (input.workspaceId === undefined) {
      const unregisteredPath = input.path
      if (unregisteredPath === undefined) fail('invalid-input', 'input.path is required for an unregistered removal')
      try {
        const canonicalPath = await this.existingPath(unregisteredPath)
        const discovered = await this.discover(canonicalPath)
        return await this.mutex.run(discovered.commonDir, async () => {
          const currentPath = await this.existingPath(unregisteredPath)
          await assertRemovalAllowed(this.existingPath, await readWorktreeSource(this.source), currentPath)
          const topology = await this.topology(currentPath)
          if (topology.commonDir !== discovered.commonDir) fail('expected-mismatch', 'worktree changed repositories')
          const repoId = opaqueId('repo', topology.commonDir)
          if (repoId !== input.expected.repoId) fail('expected-mismatch', 'repository identity changed')
          const target = topology.worktrees.find(worktree => worktree.path === currentPath)
          if (target === undefined) fail('worktree-not-found', 'path is not an exact worktree root')
          const worktreeId = opaqueId('worktree', topology.commonDir, target.path)
          if (worktreeId !== input.expected.worktreeId) fail('expected-mismatch', 'worktree identity changed')
          this.assertRemovableTarget(
            target === topology.worktrees[0],
            target.locked,
            target.branch,
            target.head,
            input.expected,
          )
          if (target.missing === true) {
            // The row resolved MISSING between preflight and this read: fail path-unavailable
            // inside the mutex so the outer catch routes to the leftover-record cleanup.
            fail('path-unavailable', `cannot resolve '${target.path}': the worktree directory is gone`)
          }
          this.assertNoNestedWorktree(topology, target)
          if ((await this.isDirty(target.path)) && input.discardChanges !== true) {
            fail('worktree-dirty', 'dirty worktrees cannot be removed')
          }
          const intent: RemoveIntent = {
            repoId,
            worktreeId,
            commonDir: topology.commonDir,
            mainPath: topology.mainPath,
            path: target.path,
            branch: target.branch,
            head: target.head,
            sessionIds: [],
            deleteBranch: input.deleteBranch,
            discardChanges: input.discardChanges,
          }
          operation.intent = intent
          return await this.commitBoundRemove(input.operationId, operation, intent, replayed)
        })
      } catch (error) {
        // A gone directory (externally deleted) degrades to clearing the leftover admin
        // record; any path-unavailable in the live flow routes there, guards re-run.
        if (!(error instanceof GitWorktreeError) || error.code !== 'path-unavailable') throw error
        return await this.removeMissingUnregistered(input, operation, replayed)
      }
    }

    // Registered branch: workspaceId is present (narrowed for the checks).
    const registeredWorkspaceId = input.workspaceId
    const initialState = await readWorktreeSource(this.source)
    const initialWorkspace = requireWorkspace(initialState, registeredWorkspaceId)
    const discovered = await this.discover(initialWorkspace.path)
    return await this.mutex.run(discovered.commonDir, async () => {
      let state = await readWorktreeSource(this.source)
      let workspace = requireWorkspace(state, registeredWorkspaceId)
      const workspacePath = await this.existingPath(workspace.path)
      await assertRemovalAllowed(this.existingPath, state, workspacePath, workspace)

      const topology = await this.topology(workspace.path)
      if (topology.commonDir !== discovered.commonDir) fail('expected-mismatch', 'workspace changed repositories')
      const repoId = opaqueId('repo', topology.commonDir)
      if (repoId !== input.expected.repoId) fail('expected-mismatch', 'repository identity changed')
      const target = topology.worktrees.find(worktree => worktree.path === workspacePath)
      if (target === undefined) fail('worktree-not-found', 'workspace is not an exact worktree root')
      const worktreeId = opaqueId('worktree', topology.commonDir, target.path)
      if (worktreeId !== input.expected.worktreeId) fail('expected-mismatch', 'worktree identity changed')
      this.assertRemovableTarget(
        target === topology.worktrees[0],
        target.locked,
        target.branch,
        target.head,
        input.expected,
      )
      this.assertNoNestedWorktree(topology, target)
      if ((await this.isDirty(target.path)) && input.discardChanges !== true) {
        fail('worktree-dirty', 'dirty worktrees cannot be removed')
      }

      // Git-first protocol: capture final membership, reject running agents, return identity for workspace.delete.
      state = await readWorktreeSource(this.source)
      workspace = requireWorkspace(state, registeredWorkspaceId)
      if ((await this.existingPath(workspace.path)) !== workspacePath) {
        fail('expected-mismatch', 'workspace path changed during removal')
      }
      await assertRemovalAllowed(this.existingPath, state, workspacePath, workspace)
      const sessionIds = [...workspace.sessionIds]

      const intent: RemoveIntent = {
        workspaceId: input.workspaceId,
        workspacePath: workspace.path,
        repoId,
        worktreeId,
        commonDir: topology.commonDir,
        mainPath: topology.mainPath,
        path: target.path,
        branch: target.branch,
        head: target.head,
        sessionIds,
        deleteBranch: input.deleteBranch,
        discardChanges: input.discardChanges,
      }
      operation.intent = intent
      return await this.commitBoundRemove(input.operationId, operation, intent, replayed)
    })
  }

  /** UNREGISTERED removal of a leftover record whose directory is GONE: the removal clears
   *  the surviving admin record with a plain `git worktree remove`. The repository cannot be
   *  discovered from the absent path, so it is located from registered workspaces, and every
   *  surviving guard applies before anything is mutated.
   *
   *  Single main/locked/branch/head precondition shared by every removal entry. */
  private assertRemovableTarget(
    isMain: boolean,
    locked: boolean,
    branch: string | null,
    head: string,
    expected: { readonly branch: string | null; readonly head: string },
  ): void {
    if (isMain) fail('main-worktree', 'the main checkout cannot be removed')
    if (locked) fail('worktree-locked', 'locked worktrees cannot be removed')
    if (branch !== expected.branch) fail('expected-mismatch', 'worktree branch changed')
    if (head !== expected.head) fail('expected-mismatch', 'worktree HEAD changed')
  }

  /** Pure re-comparison of one resolved topology row against the bound removal intent: no
   *  I/O, no state read. Each call site keeps its own fail(code, message) mapping, so wire
   *  codes stay byte-identical; precedence: repo, worktree id, branch, head, main, locked. */
  private boundTargetDiff(
    topology: WorktreeTopology,
    target: RawWorktree,
    intent: RemoveIntent,
  ): 'repo' | 'main' | 'locked' | 'worktree-id' | 'branch' | 'head' | null {
    if (opaqueId('repo', topology.commonDir) !== intent.repoId) return 'repo'
    if (opaqueId('worktree', topology.commonDir, target.path) !== intent.worktreeId) return 'worktree-id'
    if (target.branch !== intent.branch) return 'branch'
    if (target.head !== intent.head) return 'head'
    if (target === topology.worktrees[0]) return 'main'
    if (target.locked) return 'locked'
    return null
  }

  private async removeMissingUnregistered(
    input: RemoveInput,
    operation: RemoveOperationRecord,
    replayed: boolean,
  ): Promise<RemoveResult> {
    const targetPath = input.path!
    const located = await this.locateMissingRecord(input.expected.repoId, targetPath)
    const worktreeId = opaqueId('worktree', located.commonDir, located.row.path)
    if (worktreeId !== input.expected.worktreeId) fail('expected-mismatch', 'worktree identity changed')
    this.assertRemovableTarget(located.isMain, located.row.locked, located.row.branch, located.row.head, input.expected)
    const intent: RemoveIntent = {
      repoId: located.repoId,
      worktreeId,
      commonDir: located.commonDir,
      mainPath: located.mainPath,
      path: targetPath,
      branch: located.row.branch,
      head: located.row.head,
      sessionIds: [],
      deleteBranch: input.deleteBranch,
      discardChanges: input.discardChanges,
    }
    operation.intent = intent
    return await this.mutex.run(located.commonDir, async () => {
      return await this.commitMissingRecordRemove(input.operationId, operation, intent, replayed)
    })
  }

  /** Locate the repository whose `git worktree list` still carries the stale record for
   *  `targetPath`: the path is gone, so discovery walks the source's registered workspaces
   *  (a vanished workspace is skipped). Fails expected-mismatch on a wrong repository. */
  private async locateMissingRecord(
    expectedRepoId: string,
    targetPath: string,
  ): Promise<{ commonDir: string; mainPath: string; repoId: string; row: RawWorktree; isMain: boolean }> {
    const state = await readWorktreeSource(this.source)
    const walked = new Set<string>()
    let sawPathOnWrongRepository = false
    for (const workspace of state.workspaces) {
      let canonicalPath: string
      try {
        canonicalPath = await this.existingPath(workspace.path)
      } catch (error) {
        if (!(error instanceof GitWorktreeError) || error.code !== 'path-unavailable') throw error
        continue
      }
      let discovered: { commonDir: string; topLevel: string }
      // Deletion always discovers live repositories. The poll cache is display-only.
      try {
        discovered = await this.discover(canonicalPath)
      } catch (error) {
        if (error instanceof GitWorktreeError) continue
        throw error
      }
      if (walked.has(discovered.commonDir)) continue
      walked.add(discovered.commonDir)
      const rows = await this.listWorktreesWith(async args => this.gitCommand(discovered.topLevel, args, false))
      if (rows.length === 0) continue
      const row = rows.find(candidate => resolve(candidate.path) === targetPath)
      if (row === undefined) continue
      const repoId = opaqueId('repo', discovered.commonDir)
      if (repoId !== expectedRepoId) {
        sawPathOnWrongRepository = true
        continue
      }
      // The main checkout is listed first; canonicalize it for a stable commit cwd.
      const mainPath = await this.existingPath(resolve(rows[0]!.path))
      return {
        commonDir: discovered.commonDir,
        mainPath,
        repoId,
        row: { ...row, path: resolve(row.path) },
        isMain: resolve(rows[0]!.path) === resolve(row.path),
      }
    }
    if (sawPathOnWrongRepository) {
      fail('expected-mismatch', 'repository identity changed')
    }
    fail('worktree-not-found', `no repository in the source lists a missing worktree at '${targetPath}'`)
  }

  /** Best-effort optional branch deletion after a removal, once per operation, on every
   *  terminal path so a committed removal still reports the branch outcome honestly. */
  private async attemptBranchDelete(
    operation: RemoveOperationRecord,
    intent: RemoveIntent,
    mainPath: string,
  ): Promise<void> {
    if (intent.deleteBranch === undefined || operation.branchDeleteAttempted) return
    operation.branchDeleteAttempted = true
    try {
      await this.assertBranchFormat(mainPath, intent.deleteBranch)
      await this.gitChecked(mainPath, ['branch', '-D', intent.deleteBranch], true)
      intent.branchDeleted = true
    } catch (error) {
      intent.branchDeleteFailed = true
      intent.branchDeleteError = safeErrorMessage(error)
    }
  }

  /** Reconcile a removal whose Git subprocess may have committed before failure. */
  private async reconcileBoundRemove(
    input: RemoveInput,
    operation: RemoveOperationRecord,
    intent: RemoveIntent,
    replayed: boolean,
  ): Promise<RemoveResult> {
    const topology = await this.topology(intent.mainPath)
    if (topology.commonDir !== intent.commonDir || topology.mainPath !== intent.mainPath) {
      fail('operation-conflict', 'bound removal repository identity changed')
    }
    const target = topology.worktrees.find(worktree => worktree.path === intent.path)
    if (target === undefined) {
      // Git-first success may precede the response and postcondition read; re-read the registry.
      const state = await readWorktreeSource(this.source)
      await this.assertRemovedWorkspaceReceipt(intent, state)
      await this.attemptBranchDelete(operation, intent, topology.mainPath)
      return this.removeResult(input.operationId, intent, true)
    }

    // One shared pure comparison; this replay keeps its own code/message map.
    const boundDiff = this.boundTargetDiff(topology, target, intent)
    if (boundDiff === 'main') fail('operation-conflict', 'bound linked worktree became the main checkout')
    if (boundDiff === 'locked') fail('worktree-locked', 'locked worktrees cannot be removed')
    if (boundDiff !== null) fail('operation-conflict', 'bound removal target changed while its outcome was uncertain')
    this.assertNoNestedWorktree(topology, target)

    if (input.workspaceId === undefined) {
      // The shared commit path rechecks adoption and running sessions even on a retry.
      let canonicalPath: string | null = null
      try {
        canonicalPath = await this.existingPath(intent.path)
      } catch (error) {
        if (!(error instanceof GitWorktreeError) || error.code !== 'path-unavailable') throw error
      }
      if (canonicalPath === null) {
        // The directory is STILL gone: replay the record-only cleanup under this held mutex.
        operation.intent = intent
        return await this.commitMissingRecordRemove(input.operationId, operation, intent, replayed)
      }
      if (canonicalPath !== intent.path) fail('operation-conflict', 'worktree path changed during removal recovery')
      operation.intent = intent
      return await this.commitBoundRemove(input.operationId, operation, intent, replayed)
    }

    // Registered replay, target row MISSING (directory gone since the attempt): no content to
    // protect and no probe may touch it. Skipping the probe lets this replay converge like the
    // first preflight - the replay fails path-unavailable and the orphan flows take over.
    if (target.missing !== true && (await this.isDirty(target.path)) && intent.discardChanges !== true) {
      fail('worktree-dirty', 'dirty worktrees cannot be removed')
    }

    const state = await readWorktreeSource(this.source)
    const workspace = requireWorkspace(state, input.workspaceId)
    const workspacePath = await this.existingPath(workspace.path)
    if (workspacePath !== intent.path) fail('operation-conflict', 'workspace path changed during removal recovery')
    await assertRemovalAllowed(this.existingPath, state, workspacePath, workspace)
    const refreshed: RemoveIntent = {
      ...intent,
      workspacePath: workspace.path,
      sessionIds: [...workspace.sessionIds],
    }
    operation.intent = refreshed
    return await this.commitBoundRemove(input.operationId, operation, refreshed, replayed)
  }

  /** Commit the record-only cleanup of a directory-less worktree: the stale admin record in
   *  `git worktree list` is cleared with a plain remove. All guards are re-verified inside the
   *  held common-dir mutex; no dirty/submodule probe is possible on a gone directory. */
  private async commitMissingRecordRemove(
    operationIdValue: string,
    operation: RemoveOperationRecord,
    intent: RemoveIntent,
    replayed: boolean,
  ): Promise<RemoveResult> {
    // Registry/ghost-workspace re-check FIRST: it narrows the reappearance window to the final
    // topology read; the mutation below only cleans a row verified missing at that read.
    const state = await readWorktreeSource(this.source)
    if (isRegisteredPath(state, intent.path)) {
      fail('workspace-registered', 'the missing worktree path is still registered as a workspace')
    }
    const finalTopology = await this.topology(intent.mainPath)
    if (finalTopology.commonDir !== intent.commonDir || finalTopology.mainPath !== intent.mainPath) {
      fail('operation-conflict', 'removal repository changed immediately before mutation')
    }
    // A ghost workspace at the RAW path owns the record; containment is moot (directory gone).
    const finalTarget = finalTopology.worktrees.find(worktree => worktree.path === intent.path)
    if (finalTarget === undefined) {
      // An external prune/remove already converged the record - receipt semantics, goal achieved.
      await this.attemptBranchDelete(operation, intent, finalTopology.mainPath)
      return this.removeResult(operationIdValue, intent, replayed)
    }
    if (finalTarget.missing !== true) {
      // The directory REAPPEARED: the record is a live worktree again, so refuse
      // deterministically (never delete a restored tree) and refresh/retry the ordinary removal.
      fail('worktree-invalid', 'the missing worktree directory reappeared; refresh and retry')
    }
    const boundDiff = this.boundTargetDiff(finalTopology, finalTarget, intent)
    if (boundDiff !== null) {
      fail('operation-conflict', 'missing worktree record changed immediately before removal')
    }
    await this.assertPathAbsent(intent.path)
    operation.attemptedRemove = true
    try {
      await this.gitChecked(finalTopology.mainPath, ['worktree', 'remove', '--', intent.path], true)
    } catch (error) {
      // git refused the record-only cleanup. When the SAME record is still listed and still
      // missing, provably nothing was removed: reclassify as a deterministic refusal.
      if (!(error instanceof GitWorktreeError) || error.code !== 'git-command-failed') throw error
      const reconciled = await this.topology(finalTopology.mainPath).catch(() => undefined)
      const target = reconciled?.worktrees.find(candidate => candidate.path === intent.path)
      const unchangedAndStillMissing =
        reconciled !== undefined &&
        reconciled.commonDir === intent.commonDir &&
        reconciled.mainPath === intent.mainPath &&
        target !== undefined &&
        target.branch === intent.branch &&
        target.head === intent.head &&
        target.missing === true
      if (!unchangedAndStillMissing) throw error
      // A lock that raced in refuses PRE-mutation: a terminal error (dismiss, retry after
      // unlock) beats an uncertain-retry wedge.
      throw new GitWorktreeError(error.code, error.message, { retryable: false })
    }
    const after = await this.topology(finalTopology.mainPath)
    if (after.commonDir !== intent.commonDir || after.worktrees.some(worktree => worktree.path === intent.path)) {
      fail('postcondition-failed', 'Git still reports the removed worktree or repository identity changed')
    }
    await this.attemptBranchDelete(operation, intent, finalTopology.mainPath)
    return this.removeResult(operationIdValue, intent, replayed)
  }

  private async commitBoundRemove(
    operationIdValue: string,
    operation: RemoveOperationRecord,
    intent: RemoveIntent,
    replayed: boolean,
  ): Promise<RemoveResult> {
    // An unregistered checkout may have been adopted since inspection or a timed-out attempt.
    if (intent.workspaceId === undefined)
      await assertRemovalAllowed(this.existingPath, await readWorktreeSource(this.source), intent.path)
    // Close the TOCTOU window: identity and cleanliness checked again immediately before mutation.
    const finalTopology = await this.topology(intent.mainPath)
    if (finalTopology.commonDir !== intent.commonDir || finalTopology.mainPath !== intent.mainPath) {
      fail('operation-conflict', 'removal repository changed immediately before mutation')
    }
    const finalTarget = finalTopology.worktrees.find(worktree => worktree.path === intent.path)
    if (finalTarget === undefined) {
      // An external actor may have removed the target; convergence is safe only if the
      // workspace receipt gained no membership or liveness in that window.
      const state = await readWorktreeSource(this.source)
      await this.assertRemovedWorkspaceReceipt(intent, state)
      await this.attemptBranchDelete(operation, intent, finalTopology.mainPath)
      return this.removeResult(operationIdValue, intent, true)
    }
    const boundDiff = this.boundTargetDiff(finalTopology, finalTarget, intent)
    if (boundDiff !== null) {
      fail('operation-conflict', 'removal target changed immediately before mutation')
    }
    this.assertNoNestedWorktree(finalTopology, finalTarget)
    // The final re-read may resolve the row MISSING: it has no content to protect or probe, and
    // the plain remove below only clears the leftover admin record.
    if (finalTarget.missing !== true && (await this.isDirty(finalTarget.path)) && intent.discardChanges !== true) {
      fail('worktree-dirty', 'worktree became dirty immediately before removal')
    }
    // Git refuses a plain remove on a worktree with submodule checkouts (its own pre-mutation
    // guard; only --force bypasses it). Mirror it as a typed DETERMINISTIC refusal - best-effort,
    // since an unreadable `.git` reads as "no submodules" and git's refusal is reclassified below.
    if (
      intent.discardChanges !== true &&
      finalTarget.missing !== true &&
      (await this.worktreeHasSubmodules(finalTarget.path))
    ) {
      throw new GitWorktreeError('worktree-submodules', SUBMODULE_REFUSAL_MESSAGE, { retryable: false })
    }
    if (finalTarget.missing === true) await this.assertPathAbsent(intent.path)
    else await assertNoNestedCheckout(this.fs, finalTarget.path)
    operation.attemptedRemove = true
    // `--force` is used ONLY under explicit user authorization (input.discardChanges); it
    // discards working-tree files but never touches branch/commits/HEAD (re-cloneable gitlink).
    const removeArgs =
      intent.discardChanges === true
        ? ['worktree', 'remove', '--force', '--', intent.path]
        : ['worktree', 'remove', '--', intent.path]
    try {
      await this.gitChecked(finalTopology.mainPath, removeArgs, true)
    } catch (error) {
      // A remove failure can be a PRE-mutation refusal or a post-mutation partial failure. Only
      // git-command-failed exits are candidates; timeouts/spawns keep their semantics. When the
      // same target is still listed, still present and still clean, git provably removed nothing:
      // surface a DETERMINISTIC error (retryable: false) instead of wedging an endless replay.
      if (!(error instanceof GitWorktreeError) || error.code !== 'git-command-failed') throw error
      const reconciled = await this.topology(finalTopology.mainPath).catch(() => undefined)
      const target = reconciled?.worktrees.find(candidate => candidate.path === intent.path)
      const targetStillThere =
        reconciled !== undefined &&
        reconciled.commonDir === intent.commonDir &&
        reconciled.mainPath === intent.mainPath &&
        target !== undefined &&
        target.branch === intent.branch &&
        target.head === intent.head &&
        (await this.fs.exists(intent.path).catch(() => false))
      const stillClean = targetStillThere && !(await this.isDirty(intent.path).catch(() => true))
      if (!stillClean) throw error
      // git's own die text identifies the submodule refusal when the preflight missed it; upgrade
      // to the typed code so the client offers the discard authorization. The same deterministic
      // reclassification covers a raced-in lock: both refuse pre-mutation, so replay cannot converge;
      // the terminal error lets the user dismiss, unlock and start fresh (deliberately not retryable).
      if (/submodule/i.test(error.message)) {
        throw new GitWorktreeError('worktree-submodules', SUBMODULE_REFUSAL_MESSAGE, { retryable: false })
      }
      throw new GitWorktreeError(error.code, error.message, { retryable: false })
    }
    const after = await this.topology(finalTopology.mainPath)
    if (after.commonDir !== intent.commonDir || after.worktrees.some(worktree => worktree.path === intent.path)) {
      fail('postcondition-failed', 'Git still reports the removed worktree or repository identity changed')
    }
    // Optional branch deletion: best-effort, once per operation; a failure is reported honestly.
    await this.attemptBranchDelete(operation, intent, finalTopology.mainPath)
    return this.removeResult(operationIdValue, intent, replayed)
  }

  private removeResult(operationIdValue: string, intent: RemoveIntent, replayed: boolean): RemoveResult {
    return {
      operationId: operationIdValue,
      removed: true,
      replayed,
      ...(intent.workspaceId === undefined ? {} : { workspaceId: intent.workspaceId }),
      repoId: intent.repoId,
      worktreeId: intent.worktreeId,
      commonDir: intent.commonDir,
      path: intent.path,
      branch: intent.branch,
      head: intent.head,
      sessionIds: [...intent.sessionIds],
      next: intent.workspaceId === undefined ? 'none' : 'delete-workspace',
      branchPreserved: true,
      ...(intent.branchDeleted === true ? { branchDeleted: true } : {}),
      ...(intent.branchDeleteFailed === true ? { branchDeleteFailed: true } : {}),
      ...(intent.branchDeleteError === undefined ? {} : { branchDeleteError: intent.branchDeleteError }),
    }
  }

  /** The in-repo pool: every checkout lives at `<main>/.agents/worktrees/<name>`, inside the
   *  source checkout and shared byte-for-byte with the forge worktree service. */
  private worktreeRootFor(mainPath: string): string {
    return join(mainPath, '.agents', 'worktrees')
  }

  /** Ensure the pool exists and SELF-IGNORES before `git worktree add`.
   *
   *  Writes `<pool>/.gitignore` with `*\n` only when it does not exist yet (a create-only
   *  write; an existing file is never modified - the repository's own .gitignore is never
   *  touched). A pool that cannot be created or marked unavailable-for-tracking fails
   *  closed with `ignore-unavailable`: a checkout inside the working tree that shows up
   *  as untracked would contaminate every later commit. */
  private async ensureWorktreeRoot(root: string): Promise<void> {
    try {
      await this.fs.mkdir(root)
    } catch (error) {
      throw new GitWorktreeError(
        'ignore-unavailable',
        `cannot create the worktree pool '${root}': ${safeErrorMessage(error)}`,
        { retryable: false },
      )
    }
    if (this.fs.writeFile === undefined) {
      throw new GitWorktreeError(
        'ignore-unavailable',
        `the filesystem adapter cannot write the pool self-ignore under '${root}'`,
        { retryable: false },
      )
    }
    try {
      await this.fs.writeFile(join(root, '.gitignore'), '*\n')
    } catch (error) {
      if (this.isAlreadyExists(error)) return
      throw new GitWorktreeError(
        'ignore-unavailable',
        `cannot write the pool self-ignore '${join(root, '.gitignore')}': ${safeErrorMessage(error)}`,
        { retryable: false },
      )
    }
  }

  /**
   * Shape preflight that must run BEFORE `topology()` (design 08 §2.3, both call sites).
   *
   * A submodule's checkout is NOT what `git worktree list` reports: Git prints the
   * submodule's own git dir (`<super>/.git/modules/<name>`), so the topology walk would
   * fail with a misleading (and retryable) `git-protocol-error` before the containment
   * gate could answer deterministically. The discriminator is free: a submodule's
   * per-checkout `--git-dir` IS its `--git-common-dir`, while a linked worktree has a
   * per-worktree git dir under the shared common dir.
   *
   *  - `topLevel !== canonicalSource` (a subdirectory source) is refused immediately;
   *  - a submodule (or any source whose only git dir escapes the source root) is refused
   *    with `outside-writable-root`: its admin files would live outside the sandbox root
   *    and `workspace-write` could not commit.
   *
   * @returns the canonical source path every containment comparison must use.
   */
  private async assertSourceShape(workspacePath: string): Promise<string> {
    const canonicalSource = await this.existingPath(workspacePath)
    const [topLevelResult, commonResult, gitDirResult] = await Promise.all([
      this.gitChecked(canonicalSource, ['rev-parse', '--show-toplevel']),
      this.gitChecked(canonicalSource, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      this.gitChecked(canonicalSource, ['rev-parse', '--path-format=absolute', '--git-dir']),
    ])
    const topLevel = await this.existingPath(this.singleLine(topLevelResult.stdout, 'worktree root'))
    const commonDir = await this.existingPath(this.singleLine(commonResult.stdout, 'Git common directory'))
    const rawGitDir = this.singleLine(gitDirResult.stdout, 'Git directory')
    let gitDir: string
    try {
      gitDir = await this.existingPath(rawGitDir)
    } catch {
      // Reported-but-unresolvable git dir: compare the normalized claim (the equality
      // test below is the discriminator, not a filesystem capability).
      gitDir = resolve(rawGitDir)
    }
    if (topLevel !== canonicalSource) {
      throw new GitWorktreeError(
        'source-not-main-checkout',
        `'${canonicalSource}' is inside the repository rooted at '${topLevel}', not its main checkout`,
        { retryable: false },
      )
    }
    if (gitDir === commonDir && !containsPath(canonicalSource, commonDir)) {
      throw new GitWorktreeError(
        'outside-writable-root',
        `the Git directory '${commonDir}' of '${canonicalSource}' is outside the source checkout`,
        { retryable: false },
      )
    }
    return canonicalSource
  }

  /**
   * The topology-based half of the create/preview source gate: the canonical source must
   * be the repository's MAIN checkout (`existingPath(workspace.path) === topology.mainPath`),
   * otherwise a linked-worktree source is refused with `source-not-main-checkout`; the Git
   * directory must be contained by the source (anything that escaped the shape preflight).
   */
  private async assertCreatableSource(canonicalSource: string, topology: WorktreeTopology): Promise<void> {
    if (canonicalSource !== topology.mainPath) {
      throw new GitWorktreeError(
        'source-not-main-checkout',
        `'${canonicalSource}' is not the repository's main checkout '${topology.mainPath}'`,
        { retryable: false },
      )
    }
    if (!containsPath(canonicalSource, topology.commonDir)) {
      throw new GitWorktreeError(
        'outside-writable-root',
        `Git directory '${topology.commonDir}' is outside the source checkout '${canonicalSource}'`,
        { retryable: false },
      )
    }
  }

  /** Populate the fresh `--no-checkout` worktree with every configured filter driver
   *  disabled (forge parity, design 08 §2.3): enumerate `filter.*` from the target's own
   *  config, then `reset --hard` with command-scoped `GIT_CONFIG_*` overrides
   *  (clean/smudge/process empty, required=false) plus `GIT_LFS_SKIP_SMUDGE=1` from the
   *  runner's policy environment. */
  private async completeCheckout(targetPath: string): Promise<void> {
    const drivers = await this.listFilterDrivers(targetPath)
    // `HEAD` (never a pinned object id): for an EXISTING branch the reset must populate the
    // checkout without ever moving that branch's ref - a pinned older id would rewind it if
    // the branch advanced between the pre-add verification and this step.
    await this.gitChecked(
      targetPath,
      ['reset', '--hard', '--no-recurse-submodules', 'HEAD'],
      true,
      filterConfigOverrides(drivers),
    )
  }

  /** Read-only `filter.*` key enumeration. Git exits 1 when no key matches, which is the
   *  ordinary no-filters case, not a failure. */
  private async listFilterDrivers(path: string): Promise<ReadonlySet<string>> {
    const result = await this.gitCommand(path, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'])
    if (result.exitCode === 1) return new Set()
    if (result.exitCode !== 0) this.gitExitError(result, 'config')
    const drivers = new Set<string>()
    for (const key of result.stdout.split('\0')) {
      if (!key.startsWith('filter.')) continue
      const separator = key.lastIndexOf('.')
      const attribute = key.slice(separator + 1)
      if (separator <= 'filter.'.length) continue
      if (attribute !== 'clean' && attribute !== 'smudge' && attribute !== 'process' && attribute !== 'required')
        continue
      const driver = key.slice('filter.'.length, separator)
      // Environment key names are derived from the repository's own config; a driver name
      // outside the portable identifier shape is skipped rather than handed to the runner.
      if (!/^[A-Za-z0-9_.-]{1,256}$/u.test(driver)) continue
      drivers.add(driver)
    }
    return drivers
  }

  private isAlreadyExists(error: unknown): boolean {
    return (
      typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'EEXIST'
    )
  }

  /** Refuse removing a LIVE checkout that contains another live worktree. Git's plain
   *  `worktree remove` deletes the nested checkout directory with the parent even when the
   *  parent's own status is clean (the pool `.gitignore` hides the nested tree), so the
   *  nested worktree's uncommitted files would vanish silently. A vanished row's admin
   *  record cannot contain a live tree; the record-only cleanup path deliberately skips
   *  this guard (the directory is already gone). */
  private assertNoNestedWorktree(topology: WorktreeTopology, target: RawWorktree): void {
    if (target.missing === true) return
    const nested = topology.worktrees
      .filter(worktree => worktree.path !== target.path && worktree.missing !== true)
      .filter(worktree => containsPath(target.path, worktree.path))
      .map(worktree => worktree.path)
    if (nested.length === 0) return
    throw new GitWorktreeError(
      'nested-worktree',
      `worktree contains nested worktree(s): ${nested.slice(0, 3).join(', ')}`,
      { retryable: false },
    )
  }

  private readonly existingPath = async (path: string): Promise<string> => {
    if (path.length === 0 || path.length > MAX_PATH_LENGTH || /[\0\r\n]/u.test(path) || !isAbsolute(path)) {
      fail('unsafe-path', 'filesystem path must be a bounded absolute path')
    }
    let canonical: string
    try {
      canonical = await this.fs.realpath(path)
    } catch (error) {
      fail('path-unavailable', `cannot resolve '${path}': ${safeErrorMessage(error)}`)
    }
    if (
      canonical.length === 0 ||
      canonical.length > MAX_PATH_LENGTH ||
      /[\0\r\n]/u.test(canonical) ||
      !isAbsolute(canonical)
    ) {
      fail('unsafe-path', 'realpath returned an invalid or overlong absolute path')
    }
    return resolve(canonical)
  }

  private async assertPathAbsent(path: string): Promise<void> {
    try {
      await this.fs.lstat(path)
    } catch (error) {
      if (this.isNotFound(error)) return
      fail('path-check-failed', `cannot inspect target path: ${safeErrorMessage(error)}`)
    }
    fail('target-exists', `target path '${path}' already exists`)
  }

  private isNotFound(error: unknown): boolean {
    return (
      typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT'
    )
  }

  private async discover(cwd: string, deadline?: number): Promise<{ commonDir: string; topLevel: string }> {
    // The snapshot hands in a canonical directory. Mutations always resolve afresh.
    const canonicalCwd = deadline === undefined ? await this.existingPath(cwd) : cwd
    const read = (args: string[]) =>
      deadline === undefined
        ? this.gitChecked(canonicalCwd, args)
        : this.snapshotGitChecked(canonicalCwd, args, deadline)
    const [topLevelResult, commonResult] = await Promise.all([
      read(['rev-parse', '--show-toplevel']),
      read(['rev-parse', '--path-format=absolute', '--git-common-dir']),
    ])
    const topLevel = await this.existingPath(this.singleLine(topLevelResult.stdout, 'worktree root', MAX_PATH_LENGTH))
    const commonDir = await this.existingPath(
      this.singleLine(commonResult.stdout, 'Git common directory', MAX_PATH_LENGTH),
    )
    return { commonDir, topLevel }
  }

  private async topology(cwd: string): Promise<WorktreeTopology> {
    const discovered = await this.discover(cwd)
    const parsed = await this.listWorktreesWith(async args => this.gitCommand(discovered.topLevel, args, false))
    const worktrees: RawWorktree[] = []
    const paths = new Set<string>()
    for (const entry of parsed) {
      let path: string
      let missing: boolean
      try {
        path = await this.existingPath(entry.path)
        missing = false
      } catch (error) {
        // A listed worktree whose directory no longer exists must not fail every mutation on
        // the repository: keep the RAW record path and mark the row missing; no probe touches it.
        if (!(error instanceof GitWorktreeError) || error.code !== 'path-unavailable') throw error
        path = resolve(entry.path)
        missing = true
      }
      if (paths.has(path)) fail('git-protocol-error', `Git returned duplicate worktree path '${path}'`)
      paths.add(path)
      worktrees.push({ ...entry, path, missing })
    }
    if (worktrees[0]!.bare) fail('bare-repository', 'bare repositories cannot own this lifecycle')
    if (!paths.has(discovered.topLevel))
      fail('git-protocol-error', 'Git omitted the current worktree from its topology')
    return { commonDir: discovered.commonDir, mainPath: worktrees[0]!.path, worktrees }
  }

  private singleLine(output: string, label: string, maxLength = 4_096): string {
    const value = output.replace(/\r?\n$/u, '')
    if (value.length === 0 || value.length > maxLength || /[\r\n\0]/u.test(value)) {
      fail('git-protocol-error', `Git returned an invalid or overlong ${label}`)
    }
    return value
  }

  private async assertBranchFormat(cwd: string, branch: string): Promise<void> {
    const result = await this.gitCommand(cwd, ['check-ref-format', '--branch', branch])
    if (result.exitCode !== 0) fail('invalid-branch', `Git rejected local branch '${branch}'`)
  }

  /** Local branch head, or null when the branch does not exist. Git versions disagree on the
   *  missing-ref exit code, so ANY non-zero exit means "absent" for this fixed invocation. */
  private async localBranchHead(cwd: string, branch: string): Promise<string | null> {
    const result = await this.gitCommand(cwd, ['show-ref', '--hash', '--verify', `refs/heads/${branch}`])
    if (result.exitCode !== 0) return null
    const head = this.singleLine(result.stdout, 'local branch head').toLowerCase()
    if (!/^[0-9a-f]{40,64}$/u.test(head)) fail('git-protocol-error', 'Git returned an invalid local branch head')
    return head
  }

  private async isDirty(path: string): Promise<boolean> {
    const result = await this.gitChecked(path, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'])
    return result.stdout.length > 0
  }

  /** Does this worktree's admin git dir host a `modules` directory (submodule gitdirs)?
   *  Best-effort: an unreadable `.git` pointer reads as false. */
  private async worktreeHasSubmodules(path: string): Promise<boolean> {
    const gitDir = await worktreeGitDir(path, this.fs)
    if (gitDir === null) return false
    try {
      return await this.fs.exists(join(gitDir, 'modules'))
    } catch {
      return false
    }
  }

  private async gitChecked(
    cwd: string,
    args: readonly string[],
    mutation = false,
    env?: Readonly<Record<string, string>>,
  ): Promise<GitCommandResult> {
    try {
      const result = await this.gitCommand(cwd, args, mutation, READ_TIMEOUT_MS, env)
      if (result.exitCode !== 0) this.gitExitError(result, args[0] ?? 'unknown')
      return result
    } finally {
      // Non-zero exits and timeouts can follow partial writes. Only an
      // attempted Git mutation invalidates the read-only discovery cache.
      if (mutation) this.snapshots.invalidate()
    }
  }

  private async snapshotCommand(
    cwd: string,
    args: readonly string[],
    deadline: number,
    perCommandLimit = READ_TIMEOUT_MS,
  ): Promise<GitCommandResult> {
    const remaining = deadline - this.now()
    if (remaining <= 0) {
      fail('snapshot-deadline', `snapshot exceeded its ${SNAPSHOT_DEADLINE_MS}ms Git probe budget`)
    }
    return this.gitCommand(cwd, args, false, Math.max(1, Math.min(perCommandLimit, remaining)))
  }

  private async snapshotGitChecked(
    cwd: string,
    args: readonly string[],
    deadline: number,
    perCommandLimit = READ_TIMEOUT_MS,
  ): Promise<GitCommandResult> {
    const result = await this.snapshotCommand(cwd, args, deadline, perCommandLimit)
    if (result.exitCode !== 0) this.gitExitError(result, args[0] ?? 'unknown')
    return result
  }

  /**
   * Read `git worktree list --porcelain`, preferring `-z` (Git 2.47+) and falling back to
   * newline delimited when the running Git predates it (it rejects `-z` with exit 129).
   */
  private async listWorktreesWith(run: (args: readonly string[]) => Promise<GitCommandResult>): Promise<RawWorktree[]> {
    const withZ = await run(['worktree', 'list', '--porcelain', '-z'])
    if (withZ.exitCode === 129) {
      const withoutZ = await run(['worktree', 'list', '--porcelain'])
      if (withoutZ.exitCode !== 0) this.gitExitError(withoutZ, 'worktree')
      return parseWorktreePorcelain(withoutZ.stdout, '\n')
    }
    if (withZ.exitCode !== 0) this.gitExitError(withZ, 'worktree')
    return parseWorktreePorcelain(withZ.stdout, '\0')
  }

  /**
   * Strict local-branch read for the on-demand picker query (design 08 §2.1): unlike
   * `listBranches` (the snapshot's best-effort read, which degrades to `[]`), every failure
   * here is explicit. `show-ref --heads` answers an unborn repository with exit 1 and empty
   * output (some Git versions exit 0 with no refs): an empty list is then the FACT, not a
   * failure; any other non-zero exit or a malformed line is surfaced loudly.
   */
  private async readBranchNames(cwd: string): Promise<string[]> {
    const result = await this.gitCommand(cwd, ['show-ref', '--heads'], false, READ_TIMEOUT_MS)
    if (result.exitCode === 0 && result.stdout === '') return []
    if (result.exitCode === 1 && result.stdout === '') return []
    if (result.exitCode !== 0) this.gitExitError(result, 'show-ref')
    const branches: string[] = []
    for (const line of result.stdout.split('\n')) {
      if (line === '') continue
      const match = /^[0-9a-fA-F]{40,64}\s+refs\/heads\/(.+)$/u.exec(line)
      if (match === null || match[1] === '') {
        fail('git-protocol-error', 'git show-ref returned an unexpected local-branch line')
      }
      branches.push(match[1]!)
    }
    return branches
  }

  /** Local branch names for the existing-branch picker; any failure yields an empty list and
   *  must never fail or stall the snapshot. */
  private async listBranches(cwd: string, deadline: number): Promise<string[]> {
    if (this.now() >= deadline) return []
    let result: GitCommandResult
    try {
      result = await this.snapshotCommand(cwd, ['show-ref', '--heads'], deadline)
    } catch {
      return []
    }
    if (result.exitCode !== 0) return []
    const branches: string[] = []
    for (const line of result.stdout.split('\n')) {
      const match = /^[0-9a-fA-F]{40,64}\s+refs\/heads\/(.+)$/u.exec(line)
      if (match !== null && match[1] !== '' && !match[1]!.startsWith('-')) branches.push(match[1]!)
    }
    return branches
  }

  private async gitCommand(
    cwd: string,
    args: readonly string[],
    mutation = false,
    readTimeoutMs = READ_TIMEOUT_MS,
    env?: Readonly<Record<string, string>>,
  ): Promise<GitCommandResult> {
    if (!isAbsolute(cwd)) fail('unsafe-git-cwd', 'Git cwd must be absolute')
    assertSafeGitArgv(args)
    const maxOutputBytes = mutation ? MUTATION_OUTPUT_CAP : READ_OUTPUT_CAP
    const result = await this.git({
      cwd,
      args: [...args],
      timeoutMs: mutation ? MUTATION_TIMEOUT_MS : readTimeoutMs,
      maxOutputBytes,
      ...(env === undefined ? {} : { env: { ...env } }),
    })
    if (!Number.isInteger(result.exitCode) || typeof result.stdout !== 'string' || typeof result.stderr !== 'string') {
      fail('git-runner-invalid', 'Git runner returned an invalid result')
    }
    if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > maxOutputBytes) {
      fail('git-output-limit', 'Git runner exceeded the bounded response limit')
    }
    return result
  }

  private gitExitError(result: GitCommandResult, operation: string): never {
    const detail = result.stderr.trim() || result.stdout.trim()
    fail(
      'git-command-failed',
      `Git ${operation} failed with exit ${result.exitCode}${detail ? `: ${safeErrorMessage(detail)}` : ''}`,
    )
  }

  private evictOldestRemoveOperationIfFull(): void {
    if (this.removeOperations.size < this.operationCapacity) return
    let oldest: { id: string; updatedAt: number } | undefined
    for (const [id, record] of this.removeOperations) {
      // A bound intent or attempted removal is a safety tombstone until TTL; only ready failures are forgotten.
      if (
        record.state !== 'ready' ||
        record.attemptedRemove ||
        record.intent !== undefined ||
        record.result !== undefined
      )
        continue
      if (oldest === undefined || record.updatedAt < oldest.updatedAt) {
        oldest = { id, updatedAt: record.updatedAt }
      }
    }
    if (oldest !== undefined) this.removeOperations.delete(oldest.id)
  }

  private pruneCaches(): void {
    const now = this.now()
    for (const [token, preview] of this.previews) {
      if (preview.expiresAt <= now) this.previews.delete(token)
    }
    const terminalCutoff = now - OPERATION_TTL_MS
    for (const [id, record] of this.createOperations) {
      if (record.state !== 'creating' && record.updatedAt <= terminalCutoff) {
        this.createOperations.delete(id)
      }
    }
    for (const [id, record] of this.removeOperations) {
      if (record.state !== 'removing' && record.updatedAt <= terminalCutoff) {
        this.removeOperations.delete(id)
      }
    }
  }
}

/** The four per-driver keys the forge worktree service neutralizes on its reset step. */
const FILTER_ATTRIBUTES = ['clean', 'smudge', 'process', 'required'] as const

/**
 * Command-scoped `GIT_CONFIG_*` overrides that disable every configured filter driver:
 * clean/smudge/process become the empty command (no filter runs) and `required=false`
 * stops Git from failing when a driver is missing. Mirrors the forge worktree service
 * (design 08 §2.3); the accepted LFS/clean-smudge degradation (pointer files) is
 * documented for release, with a manual `git lfs pull` as the recovery.
 */
function filterConfigOverrides(drivers: ReadonlySet<string>): Readonly<Record<string, string>> {
  const overrides: Record<string, string> = { GIT_CONFIG_COUNT: String(drivers.size * FILTER_ATTRIBUTES.length) }
  let index = 0
  for (const driver of drivers) {
    for (const attribute of FILTER_ATTRIBUTES) {
      overrides[`GIT_CONFIG_KEY_${index}`] = `filter.${driver}.${attribute}`
      overrides[`GIT_CONFIG_VALUE_${index}`] = attribute === 'required' ? 'false' : ''
      index += 1
    }
  }
  return overrides
}
