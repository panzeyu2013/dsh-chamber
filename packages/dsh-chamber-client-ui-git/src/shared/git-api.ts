/** Client for the chamber host Git Remote over the shared per-instance carrier. */
import {
  getInstanceClient, InstanceDomainMissingError, type UnaryResult,
} from '@dsh-chamber/dsh-chamber-client-core'
import type {
  BranchCandidatesResult, CreateWorktreeResult, EnterWorktreeInput, EnterWorktreeResult, GitWorktreeSnapshot, PreviewCreateInput,
  PreviewCreateResult, RemoveWorktreeResult,
} from './types.ts'
import { errorMessage, isRecord } from '@dsh-chamber/dsh-chamber-client-core'
import { HttpBudgetUnscheduledError } from '@dsh-chamber/dsh-chamber-client-core/http-budget'
import { normalizeGitSnapshot } from './snapshot.ts'
// The client leg of the three-layer git timeout ladder; the control-plane lockstep test imports the same module as the client's REAL budget.
import { RPC_TIMEOUT_MS } from './timeout-budget.ts'
import { NOT_DISPATCHED_CODE } from './not-dispatched.ts'

export class GitWorktreeRpcError extends Error {
  readonly code: string
  readonly details: unknown
  readonly retryable: boolean | undefined

  constructor(code: string, message: string, details?: unknown, retryable?: boolean) {
    super(`${code}: ${message}`)
    this.name = 'GitWorktreeRpcError'
    this.code = code
    this.details = details
    this.retryable = retryable
  }
}

/**
 * True when the browser cannot know whether the host committed the request.
 * Typert business errors are definitive; transport/timeout/invalid-response
 * failures keep the operation id for an idempotent retry. A missing host package
 * (404) is DEFINITIVE: replaying cannot help and must not mint recovery entries.
 */
export function isAmbiguousGitRpcFailure(error: unknown): boolean {
  if (!(error instanceof GitWorktreeRpcError)) return true
  return error.code === 'http-error'
    || error.code === 'invalid-envelope'
    || error.code === 'rpc-failed'
    || error.code === 'invalid-domain-result'
    || error.code === 'invalid-domain-value'
    || error.retryable === true
}

/**
 * Preflight/deterministic rejections that can NEVER have committed a mutation:
 * surfacing them as ambiguous recovery would replay the same failure forever and
 * lock the whole source — they become a plain actionError instead.
 *
 * LOCKSTEP POINT: must stay disjoint from the host's `RETRYABLE_CODES`
 * (`packages/dsh-chamber-seed-git-worktree/src/core.ts`) except for
 * {@link DETERMINISTIC_HOST_RETRYABLE_OVERRIDES}, and cover every code the host
 * refuses WITHOUT an explicit `retryable` flag. A code that carries an explicit
 * `retryable: false` is proven pre-mutation per OPERATION: the saga wraps it
 * WITHOUT a recovery entry (so a pending replay is cleared), and it must not be
 * added here because the same code (`git-command-failed`) also surfaces from
 * post-mutation ambiguity. The cross-package lockstep test fails on any other
 * divergence.
 */
export const DETERMINISTIC_GIT_REJECTION_CODES: ReadonlySet<string> = new Set([
  'invalid-input',
  'unsafe-path',
  'expected-mismatch',
  'workspace/not-found',
  'worktree-not-found',
  'main-worktree',
  'worktree-locked',
  'worktree-dirty',
  'worktree-submodules',
  'nested-worktree',
  'nested-workspace',
  'workspace-registered',
  'workspace-path-unavailable',
  'path-unavailable',
  'running-agent',
  'worktree-invalid',
  'branch-exists',
  'branch-not-found',
  // checkout create / enter pre-mutation refusals (design 08):
  'source-not-main-checkout',
  'not-a-repo',
  'worktree-not-listed',
  'outside-writable-root',
  'execution-host-selected',
  'ignore-unavailable',
])

/**
 * Host-RETRYABLE codes this client deliberately classifies as deterministic: both
 * come from the host's filesystem probe (`existingPath`), so replaying re-runs
 * the same failing probe and a recovery entry would replay forever and wedge the
 * source. The host keeps them retryable because the same code can surface from a
 * post-mutation reconcile; an explicit host `retryable: false` remains the proof
 * that clears a pending recovery.
 *
 * LOCKSTEP POINT: the lockstep test asserts this set is EXACTLY the overlap
 * between {@link DETERMINISTIC_GIT_REJECTION_CODES} and the host's `RETRYABLE_CODES`.
 */
export const DETERMINISTIC_HOST_RETRYABLE_OVERRIDES: ReadonlySet<string> = new Set([
  'path-unavailable',
  'workspace-path-unavailable',
])

/** True for a host code the browser refuses to replay. */
export function isDeterministicGitRejection(error: unknown): boolean {
  if (!(error instanceof GitWorktreeRpcError)) return false
  // Client-minted: the page never dispatched the request, so nothing committed.
  if (error.code === NOT_DISPATCHED_CODE) return true
  return DETERMINISTIC_GIT_REJECTION_CODES.has(error.code)
}

/** The ONE retryable enter refusal: the agent may not be loaded the instant
 *  `session.create` answers (design 08, P0-1). The host marks it
 *  `retryable: true`, so it must stay OUT of the deterministic set. */
export function isAgentNotReady(error: unknown): boolean {
  return error instanceof GitWorktreeRpcError && error.code === 'agent-not-ready'
}

/**
 * The host does not serve the `gitWorktree` domain at all (404). For the on-demand branch
 * query this is ALSO the old-host signal: the create dialog only exists once this source has
 * a snapshot, so the domain is demonstrably mounted and a 404 on `branches` means the METHOD
 * is absent (an older seed package). The dialog then falls back to `snapshot.branches`
 * instead of claiming the plugin is missing (design 08 §6.3).
 */
export function isGitHostNotLoaded(error: unknown): boolean {
  return error instanceof GitWorktreeRpcError && error.code === 'git-host-not-loaded'
}

/**
 * The old-host inference the create dialog applies (design 08 §6.3): a missing METHOD on an
 * otherwise mounted domain answers the same 404 as a missing domain, so the degradation is
 * valid only when the source's own snapshot proves the domain is mounted. Everywhere else a
 * 404 stays the honest domain-missing failure (restart guidance, no retry).
 */
export function isOldHostFallback(error: unknown, snapshotPresent: boolean): boolean {
  return snapshotPresent && isGitHostNotLoaded(error)
}

export interface CreateWorktreeInput {
  previewToken: string
  operationId: string
}

export interface RemoveWorktreeInput {
  operationId: string
  /** Absent for an UNREGISTERED worktree removal (path required instead). */
  workspaceId?: string
  /** Required when workspaceId is absent: the exact worktree path. */
  path?: string
  expected: { repoId: string; worktreeId: string; branch: string | null; head: string }
  /** Optional local branch to delete after the worktree removal (design 08 §5.3). */
  deleteBranch?: string
  /** Explicit user authorization to DISCARD the worktree's uncommitted state:
   *  the host then removes a dirty worktree with `git worktree remove --force`. */
  discardChanges?: boolean
}

const REPO_ID = /^repo_[0-9a-f]{64}$/u
const WORKTREE_ID = /^worktree_[0-9a-f]{64}$/u
const OBJECT_ID = /^[0-9a-f]{40,64}$/u

function invalidValue(method: string, reason: string, details?: unknown): never {
  throw new GitWorktreeRpcError(
    'invalid-domain-value',
    `gitWorktree/${method} returned an invalid value: ${reason}`,
    details,
  )
}

function stringField(value: Record<string, any>, field: string, method: string): string {
  const result = value[field]
  if (typeof result !== 'string' || result === '') invalidValue(method, `${field} must be a non-empty string`)
  return result
}

function booleanField(value: Record<string, any>, field: string, method: string): boolean {
  const result = value[field]
  if (typeof result !== 'boolean') invalidValue(method, `${field} must be a boolean`)
  return result
}

function repoIdField(value: Record<string, any>, method: string): string {
  const result = stringField(value, 'repoId', method)
  if (!REPO_ID.test(result)) invalidValue(method, 'repoId is not a host opaque id')
  return result
}

function worktreeIdField(value: Record<string, any>, method: string): string {
  const result = stringField(value, 'worktreeId', method)
  if (!WORKTREE_ID.test(result)) invalidValue(method, 'worktreeId is not a host opaque id')
  return result
}

function oidField(value: Record<string, any>, field: string, method: string): string {
  const result = stringField(value, field, method)
  if (!OBJECT_ID.test(result)) invalidValue(method, `${field} is not a Git object id`)
  return result
}

function assertEqual(method: string, field: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) invalidValue(method, `${field} does not match the request context`, { field, expected, actual })
}

function stringArrayField(value: Record<string, any>, field: string, method: string): string[] {
  const result = value[field]
  if (!Array.isArray(result) || !result.every(item => typeof item === 'string' && item !== '')) {
    invalidValue(method, `${field} must be an array of non-empty strings`)
  }
  if (new Set(result).size !== result.length) invalidValue(method, `${field} contains duplicate identities`)
  return [...result]
}

export function decodeSnapshotValue(value: unknown): GitWorktreeSnapshot {
  try {
    return normalizeGitSnapshot(value)
  } catch (error) {
    invalidValue('snapshot', errorMessage(error))
  }
}

/** Decode the on-demand branch candidates: shape, request echo and the optional
 *  snapshot-repository identity the dialog asked about (a repo swap under the workspace
 *  must fail closed instead of serving candidates for another repository). */
export function decodeBranchesValue(
  value: unknown,
  input: { sourceWorkspaceId: string },
  expectedRepoId?: string,
): BranchCandidatesResult {
  const method = 'branches'
  if (!isRecord(value)) invalidValue(method, 'result must be an object')
  const result: BranchCandidatesResult = {
    sourceWorkspaceId: stringField(value, 'sourceWorkspaceId', method),
    repoId: repoIdField(value, method),
    branches: stringArrayField(value, 'branches', method),
    checkedOutBranches: stringArrayField(value, 'checkedOutBranches', method),
    truncated: booleanField(value, 'truncated', method),
  }
  assertEqual(method, 'sourceWorkspaceId', result.sourceWorkspaceId, input.sourceWorkspaceId)
  if (expectedRepoId !== undefined) assertEqual(method, 'repoId', result.repoId, expectedRepoId)
  // A ref name can never carry control characters (git itself refuses them): reject instead of
  // rendering an impossible candidate.
  for (const name of [...result.branches, ...result.checkedOutBranches]) {
    if (/[\u0000-\u001f\u007f]/u.test(name)) invalidValue(method, 'a branch name carries control characters')
  }
  return result
}

export function decodePreviewCreateValue(
  value: unknown,
  input: PreviewCreateInput,
): PreviewCreateResult {
  const method = 'previewCreate'
  if (!isRecord(value)) invalidValue(method, 'result must be an object')
  const expiresAt = value.expiresAt
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    invalidValue(method, 'expiresAt must be a finite number')
  }
  const result: PreviewCreateResult = {
    previewToken: stringField(value, 'previewToken', method),
    expiresAt,
    repoId: repoIdField(value, method),
    commonDir: stringField(value, 'commonDir', method),
    mainPath: stringField(value, 'mainPath', method),
    targetPath: stringField(value, 'targetPath', method),
    branch: stringField(value, 'branch', method),
    baseHead: oidField(value, 'baseHead', method),
  }
  assertEqual(method, 'branch', result.branch, input.branch.name)
  return result
}

/** Decode and correlate every durable create fact before the refresh publishes
 *  the checkout row (the create never registers a workspace). */
export function decodeCreateValue(
  value: unknown,
  input: CreateWorktreeInput,
  preview: PreviewCreateResult,
): CreateWorktreeResult {
  const method = 'create'
  if (!isRecord(value)) invalidValue(method, 'result must be an object')
  const result: CreateWorktreeResult = {
    operationId: stringField(value, 'operationId', method),
    created: value.created === true ? true : invalidValue(method, 'created must be true'),
    replayed: booleanField(value, 'replayed', method),
    repoId: repoIdField(value, method),
    worktreeId: worktreeIdField(value, method),
    commonDir: stringField(value, 'commonDir', method),
    path: stringField(value, 'path', method),
    branch: stringField(value, 'branch', method),
    head: oidField(value, 'head', method),
    branchCreated: booleanField(value, 'branchCreated', method),
  }
  assertEqual(method, 'operationId', result.operationId, input.operationId)
  assertEqual(method, 'repoId', result.repoId, preview.repoId)
  assertEqual(method, 'commonDir', result.commonDir, preview.commonDir)
  assertEqual(method, 'path', result.path, preview.targetPath)
  assertEqual(method, 'branch', result.branch, preview.branch)
  assertEqual(method, 'head', result.head, preview.baseHead)
  return result
}

export function decodeEnterValue(
  value: unknown,
  input: EnterWorktreeInput,
): EnterWorktreeResult {
  const method = 'enter'
  if (!isRecord(value)) invalidValue(method, 'result must be an object')
  const result: EnterWorktreeResult = {
    sessionId: stringField(value, 'sessionId', method),
    path: stringField(value, 'path', method),
  }
  assertEqual(method, 'sessionId', result.sessionId, input.sessionId)
  assertEqual(method, 'path', result.path, input.path)
  return result
}

export function decodeRemoveValue(
  value: unknown,
  input: RemoveWorktreeInput,
  expectedPath: string,
): RemoveWorktreeResult {
  const method = 'remove'
  if (!isRecord(value)) invalidValue(method, 'result must be an object')
  const branch = value.branch
  if (!(branch === null || (typeof branch === 'string' && branch !== ''))) {
    invalidValue(method, 'branch must be a non-empty string or null')
  }
  const result: RemoveWorktreeResult = {
    operationId: stringField(value, 'operationId', method),
    removed: value.removed === true ? true : invalidValue(method, 'removed must be true'),
    replayed: booleanField(value, 'replayed', method),
    ...(value.workspaceId === undefined ? {} : { workspaceId: stringField(value, 'workspaceId', method) }),
    repoId: repoIdField(value, method),
    worktreeId: worktreeIdField(value, method),
    commonDir: stringField(value, 'commonDir', method),
    path: stringField(value, 'path', method),
    branch,
    head: oidField(value, 'head', method),
    sessionIds: stringArrayField(value, 'sessionIds', method),
    next: value.next === 'delete-workspace' || value.next === 'none'
      ? value.next
      : invalidValue(method, "next must be 'delete-workspace' or 'none'"),
    branchPreserved: value.branchPreserved === true
      ? true
      : invalidValue(method, 'branchPreserved must be true'),
  }
  // Decode invariant: `next` and `workspaceId` must agree — a 'delete-workspace' without an id would call deleteWorkspace(undefined).
  if ((result.next === 'delete-workspace') !== (result.workspaceId !== undefined)) {
    return invalidValue(method, 'next does not agree with workspaceId')
  }
  assertEqual(method, 'operationId', result.operationId, input.operationId)
  assertEqual(method, 'workspaceId', result.workspaceId, input.workspaceId)
  assertEqual(method, 'repoId', result.repoId, input.expected.repoId)
  assertEqual(method, 'worktreeId', result.worktreeId, input.expected.worktreeId)
  assertEqual(method, 'branch', result.branch, input.expected.branch)
  assertEqual(method, 'head', result.head, input.expected.head)
  assertEqual(method, 'path', result.path, expectedPath)
  return result
}

/**
 * One gitWorktree call over the sidebar's per-instance unary carrier — the ONE
 * client-request envelope, rpcId correlation, timeout budget and error
 * classification in this repo (design 08 §7, design 20 §4.2). The carrier owns the
 * URL/base path, proxy auth, the not-ready 503 class and 404 domain-missing
 * discrimination; this module keeps only the git-specific two-layer decode.
 */
/** gitWorktree methods that CHANGE the worktree/repo. The unary carrier only
 *  classifies a lost answer as "outcome unknown" for an opted-in mutation, and
 *  this host domain lives outside its endpoint table; `previewCreate` plans a
 *  creation without applying it, so it stays a read. */
const GIT_MUTATION_METHODS: ReadonlySet<string> = new Set(['create', 'remove', 'enter'])

export type GitSourceClient = ReturnType<typeof getInstanceClient>
type GitSource = string | GitSourceClient

async function callGitRemote(source: GitSource, method: string, input?: unknown, signal?: AbortSignal): Promise<unknown> {
  const endpoint = `gitWorktree/${method}`
  let transport: UnaryResult<unknown>
  try {
    const client = typeof source === 'string' ? getInstanceClient(source) : source
    transport = await client.callUnary(
      endpoint,
      // Typert validates the named argument object exactly: snapshot() has none, mutating methods take `input`.
      input === undefined ? {} : { input },
      signal,
      // The 60s budget must stay ABOVE the proxy's 45s upstream idle window and
      // the host's 30s mutation budget; the opt-in keeps the 404 discrimination.
      { timeoutMs: RPC_TIMEOUT_MS, notFoundAsDomainMissing: true, mutation: GIT_MUTATION_METHODS.has(method) },
    )
  } catch (error) {
    // A request the page never dispatched cannot have committed: deterministic
    // rejection (never mint "may have committed" recovery).
    if (error instanceof HttpBudgetUnscheduledError) {
      throw new GitWorktreeRpcError(
        NOT_DISPATCHED_CODE,
        'the page dispatch queue refused the request before it left the page',
      )
    }
    // The carrier's domain-missing class IS the definitive 404: the gitWorktree
    // Remote is not mounted, so replaying cannot help — never mint a recovery.
    if (error instanceof InstanceDomainMissingError) {
      throw new GitWorktreeRpcError(
        'git-host-not-loaded',
        // The user-facing guide is localized; this raw message is the diagnostic fallback (English).
        'The Git plugin is not loaded in this instance (host package missing or inactive). Restart the desktop for a local instance, or re-send the chamber host package in the connection settings and restart to apply for a remote instance.',
      )
    }
    // Every other carrier outcome (not-ready 503, other non-2xx, envelope or
    // rpcId failure, abort/timeout, network loss) stays ambiguous: a mutation may
    // have committed, so the saga retains its operation id. A 404 carrying the
    // control plane's `instance_not_found` code is an instance-layer transport fact,
    // NOT domain missing — adopting that classification is deliberate.
    throw new GitWorktreeRpcError('http-error', carrierFailureMessage(error))
  }
  if (transport.ok !== true) {
    // RPC-layer refusal (the Remote threw or the gateway rejected the payload):
    // ambiguous, so the recovery keeps its operation id.
    throw new GitWorktreeRpcError('rpc-failed', transport.error.message, transport.error.details)
  }
  // The host catches every known GitWorktreeError and returns a domain result
  // inside the carrier result — only this inner error has stable domain codes.
  const domain = transport.value
  if (typeof domain !== 'object' || domain === null || typeof (domain as { ok?: unknown }).ok !== 'boolean') {
    throw new GitWorktreeRpcError('invalid-domain-result', 'The Git Remote is missing the domain-result envelope')
  }
  const carrier = domain as { ok: boolean; value?: unknown; error?: unknown }
  if (carrier.ok !== true) {
    const error = carrier.error
    if (
      !isRecord(error)
      || typeof error.code !== 'string'
      || error.code === ''
      || typeof error.message !== 'string'
      || error.message === ''
      || (error.retryable !== undefined && typeof error.retryable !== 'boolean')
      || (error.details !== undefined && !isRecord(error.details))
    ) {
      throw new GitWorktreeRpcError('invalid-domain-result', 'The Git Remote domain error has an invalid shape')
    }
    throw new GitWorktreeRpcError(error.code, error.message, error.details, error.retryable)
  }
  return carrier.value
}

/** Stable text for a carrier transport failure (never a non-Error value). */
function carrierFailureMessage(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  try {
    return String(error)
  } catch {
    return 'Git Remote transport failure'
  }
}

export const gitWorktreeApi = {
  async snapshot(sourceId: GitSource): Promise<GitWorktreeSnapshot> {
    return decodeSnapshotValue(await callGitRemote(sourceId, 'snapshot'))
  },
  /** On-demand picker candidates (design 08 §2.1/§4.1): the value at open time, never the
   *  polled snapshot's possibly one-wave-old list. Read-only; abortable by the dialog. */
  async listBranches(
    sourceId: GitSource,
    input: { sourceWorkspaceId: string; expectedRepoId?: string },
    signal?: AbortSignal,
  ): Promise<BranchCandidatesResult> {
    const value = await callGitRemote(
      sourceId,
      'branches',
      { sourceWorkspaceId: input.sourceWorkspaceId },
      signal,
    )
    return decodeBranchesValue(value, input, input.expectedRepoId)
  },
  async previewCreate(sourceId: GitSource, input: PreviewCreateInput): Promise<PreviewCreateResult> {
    return decodePreviewCreateValue(await callGitRemote(sourceId, 'previewCreate', input), input)
  },
  async create(
    sourceId: GitSource,
    input: CreateWorktreeInput,
    preview: PreviewCreateResult,
  ): Promise<CreateWorktreeResult> {
    return decodeCreateValue(await callGitRemote(sourceId, 'create', input), input, preview)
  },
  async remove(sourceId: GitSource, input: RemoveWorktreeInput, expectedPath: string): Promise<RemoveWorktreeResult> {
    return decodeRemoveValue(await callGitRemote(sourceId, 'remove', input), input, expectedPath)
  },
  async enter(sourceId: GitSource, input: EnterWorktreeInput): Promise<EnterWorktreeResult> {
    return decodeEnterValue(await callGitRemote(sourceId, 'enter', input), input)
  },
}
