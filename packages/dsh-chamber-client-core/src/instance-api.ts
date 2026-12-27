/**
 * Per-instance unary wire client (self-hosted: the dsh connection client ships
 * no API client class). A plain same-origin fetch posts the generic-RPC
 * envelope `{type:'client-request', rpcId, method, payload}` (`{args:{...}}`,
 * slash endpoints like `session/list`) to `/api/i/<id>/api/<endpoint>` and
 * parses the `server-response` `{ok, value | error}` — the exact wire upstream
 * `ClientConnectionRpc.call('/api', endpoint, {args}, signal)` produces.
 * Lives in shared/ so the renderer App and the sidebar plugin consume one copy;
 * types are local rows mirroring the api-session-controller /
 * api-workspace-controller `@Remote` faces.
 */
import { DirectoryBrowseError, type RemoteFailure } from './directory-browse-error.ts'
import { basenameOf, isHiddenSessionOrigin, sessionDisplayTitle, workingDirectoryOf } from './session-display.ts'
import {
  decodeSessionCreateValue,
  decodeWorkspaceCreateValue,
  decodeWorkspaceDeleteValue,
} from './instance-mutation-values.ts'
import { callAndThrow, type UnaryResult } from './instance-unary-result.ts'
import { isRecord, mintRpcId } from './wire-common.ts'
import {
  classifyDispatchedFailure,
  InstanceDomainMissingError,
  MutationOutcomeUnknownError,
  NotForwardedError,
  ResponseLostError,
} from './instance-call-errors.ts'
import { InstanceUnavailableError } from './wire-error.ts'
import { assertSingletonModule } from './singleton.ts'
import {
  acquireHttpBudget,
  HttpBudgetUnscheduledError,
  httpBudgetLaneFor,
  httpBudgetLeaseFor,
  MAX_LONG_UNARY_LEASE_MS,
} from './http-budget.ts'
import { readNotFoundBody } from './instance-not-found-body.ts'
// The archiveCleanup host domain's wire contract is SINGLE-SOURCED in the
// neutral @dsh-chamber/dsh-chamber-wire package, which the in-host seed gateway
// imports too; both bundles inline it (zero dependencies). The seed package's
// wire-lockstep test pins the host method signature and this call site.
import {
  ARCHIVE_CLEANUP_PURGE_METHOD,
  archiveCleanupEndpoint,
  archiveCleanupPurgeArgs,
  mutationCallBudgetMs,
  sourceBoundBasePath,
} from '@dsh-chamber/dsh-chamber-wire'
export { basenameOf } from './session-display.ts'
export { callAndThrow, type UnaryResult } from './instance-unary-result.ts'
export {
  purgeArchivedSessions,
  type ArchiveCleanupPurgeItemError,
  type ArchiveCleanupPurgeResult,
} from './instance-archive-cleanup.ts'
export {
  cancelSession,
  fetchSessionRunningLineage,
  isSessionNotAttached,
  sessionPurgeClosure,
  stopSessionsForPurge,
  upwardChainComplete,
  type SessionRunningLineage,
  type StopSessionsResult,
} from './instance-session-stop.ts'
export { InstanceRpcError } from './instance-rpc-error.ts'
export { NotForwardedError } from './instance-call-errors.ts'
// Archive confirmation exposes the refusal classifier and activity types.
// The individual decoders stay package-internal.
export { sessionArchiveRefusal } from './instance-mutation-values.ts'
export type { SessionArchiveActivity, SessionArchiveActivityItem } from './instance-mutation-values.ts'

import type { SessionRow, WorkspaceRow } from './instance-snapshot-rows.ts'
export type { SessionRow, WorkspaceRow } from './instance-snapshot-rows.ts'

/** Combined snapshot the sidebar aggregation renders. */
export interface InstanceSnapshot {
  workspaces: WorkspaceRow[]
  sessions: SessionRow[]
  archivedSessionIds: string[]
  /**
   * Whether `archivedSessionIds` is AUTHORITATIVE (true = the mounted
   * workspace-follow baseline projected the registry archive set — an empty set
   * is then a true "nothing archived" fact). The unary fallback has NO
   * archive-set wire source, so it marks false; consumers must never claim "no
   * archived sessions" from an unknown set. Absent = unknown.
   */
  archiveSetKnown?: boolean
  /** 置顶集（宿主 registry 级 rowState，最新置顶在前）。与 `archiveSetKnown` 同规矩：
   *  `pinSetKnown === true` 才可断言——空集才是「真无置顶」；未知的实际来路是单列表 unary
   *  回退（挂载壳快照总带该字段），缺省 / false 一律按未知处理：无标记、动作按 pin 出。 */
  pinnedSessionIds?: readonly string[]
  pinSetKnown?: boolean
}

export type InstanceAggregateState = 'ok' | 'error' | 'not-connected'

/** Per-instance sidebar data (state 'not-connected' = instance not reachable/ready). */
export interface InstanceAggregate extends InstanceSnapshot {
  state: InstanceAggregateState
  error: string | null
}

export function emptyAggregate(state: InstanceAggregateState, error: string | null = null): InstanceAggregate {
  return {
    state,
    workspaces: [],
    sessions: [],
    archivedSessionIds: [],
    archiveSetKnown: false,
    pinnedSessionIds: [],
    pinSetKnown: false,
    error,
  }
}

/**
 * The control plane answers non-ready instances with an explicit
 * `instance_unavailable` 503 (proxy honesty). The class lives in
 * `wire-error.ts` so the typed instance client and the plugin-inventory reader
 * throw ONE identity; re-exported here for the existing import sites.
 */
export { InstanceUnavailableError }

/** True when a wire failure is the proxy's explicit not-ready 503. */
export function isInstanceUnavailable(err: unknown): err is InstanceUnavailableError {
  return err instanceof InstanceUnavailableError
}

export { InstanceDomainMissingError, MutationOutcomeUnknownError, ResponseLostError } from './instance-call-errors.ts'

/** Default timeout for bounded unary calls; the single home of the 30s bound. */
const INSTANCE_UNARY_TIMEOUT_MS = 30_000
const DEFAULT_TIMEOUT_MS = INSTANCE_UNARY_TIMEOUT_MS

/**
 * The NON-IDEMPOTENT mutations this client owns. ONE table drives both the call
 * budget and the after-body classification (the previous build had two sets with
 * OPPOSITE defaults: the budget set defaulted to "read" while the classification
 * set defaulted to "mutation", so a read endpoint such as `gitWorktree/snapshot`
 * was reported as "mutation outcome unknown — do not retry").
 *
 * Classification is OPT-IN, not exclusion-based: an endpoint absent here is a
 * READ by default (retrying is safe, so a lost response is not an unknown
 * mutation). Out-of-table mutating calls declare `options.mutation: true`
 * (the git host's write methods); idempotent destructive calls (archiveCleanup
 * purge) deliberately stay out and keep their own "may still be running" text.
 */
/** Answer codes that prove the proxy/host refused the request BEFORE forwarding
 *  it (or that the instance has no transport at all): a mutation carrying one of
 *  these cannot have applied, so it must stay a deterministic failure. */
const PROVEN_NOT_FORWARDED_CODES: ReadonlySet<string> = new Set([
  'instance_unavailable',
  'instance_not_found',
  'instance_replaced',
  'resource_exhausted',
  'body_too_large',
  'request_timeout',
  'capability_not_found',
  'gateway_capability_not_found',
])

const MUTATION_ENDPOINTS = new Set([
  'session/create',
  'session/fork',
  'session/rename',
  'session/cancel',
  'workspace/create',
  'workspace/rename',
  'workspace/delete',
  'workspace/insertBefore',
  'workspace/insertSessionBefore',
  'workspace/archiveSession',
  'workspace/unarchiveSession',
  'workspace/pinSession',
  'workspace/unpinSession',
  'directoryPicker/createDirectory',
])

/**
 * Purge call budget: deleting many archived subtrees can far exceed the 30s
 * unary default. The host keeps running when the client gives up (timeout ≠
 * failure), so a timed-out purge is re-verified by a later purge — repeated
 * execution is safe (idempotent per session).
 */
const PURGE_CALL_TIMEOUT_MS = 5 * 60_000

/** Per-call overrides for `call` (all optional: existing callers keep the 30s default). */
export interface CallOptions {
  /** Bounded budget per leg (queue + fetch, each ≤ timeoutMs; defaults to DEFAULT_TIMEOUT_MS). */
  timeoutMs?: number
  /** Map a 404 whose body is NOT `instance_not_found` to a domain-missing error. */
  notFoundAsDomainMissing?: boolean
  /**
   * Whether this call is a NON-IDEMPOTENT mutation. Defaults to the built-in
   * `MUTATION_ENDPOINTS` table; a caller outside that table (the git host's
   * write methods) must opt in, so its lost answer becomes
   * `MutationOutcomeUnknownError` instead of a plain transport failure.
   */
  mutation?: boolean
  /** Fired once the page budget grants the slot (proves the request was dispatched). */
  onDispatched?: (queuedMs: number) => void
}

/** Browser origin with a non-browser fallback. */
function resolveOrigin(): string {
  const location = (globalThis as { location?: { origin?: string } }).location
  return location?.origin !== undefined && location.origin !== 'null' ? location.origin : 'http://dsh.internal'
}

/**
 * HTTP carrier with the per-instance proxy prefix injected before every api
 * path; `call(endpoint, payload, signal)` posts the wire envelope to
 * `/api/i/<id>/api/<endpoint>`.
 */
class InstanceApiClient {
  readonly sourceId: string
  readonly basePath: string

  readonly fingerprint?: string
  private readonly lifetime = new AbortController()
  readonly signal = this.lifetime.signal

  retire(): void {
    this.lifetime.abort(new DOMException('the selected source was retired', 'AbortError'))
  }

  constructor(sourceId: string, fingerprint?: string) {
    this.sourceId = sourceId
    this.fingerprint = fingerprint
    const basePath = `/api/i/${sourceId}`
    this.basePath = fingerprint === undefined ? basePath : sourceBoundBasePath(basePath, fingerprint)
  }

  /** One new-face unary Remote call (slash endpoint, `{args}` payload, flat result). */
  private async call<T = unknown>(
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
    options: CallOptions = {},
  ): Promise<UnaryResult<T>> {
    if (this.signal.aborted) throw new NotForwardedError('the selected source was retired before dispatch')
    const active = signal ? AbortSignal.any([this.lifetime.signal, signal]) : this.lifetime.signal
    const url = new URL(`${this.basePath}/api/${endpoint}`, resolveOrigin())
    const rpcId = mintRpcId()
    const requestBody = JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload })
    const bodyBytes = new TextEncoder().encode(requestBody).length
    // ONE derivation shared with the proxy (wire/net-budget.ts): the call budget is
    // the proxy's worst case (upload flush budget + header window) plus a cushion,
    // so the proxy's classified after-body answer always wins the race. Reads keep
    // the 30s responsiveness bound.
    const mutation = options.mutation ?? MUTATION_ENDPOINTS.has(endpoint)
    const defaultTimeoutMs = mutation ? mutationCallBudgetMs(bodyBytes) : DEFAULT_TIMEOUT_MS
    const timeoutMs =
      Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
        ? (options.timeoutMs as number)
        : defaultTimeoutMs
    const budget = await acquireHttpBudget({
      sourceId: this.sourceId,
      kind: 'unary',
      lane: httpBudgetLaneFor(this.sourceId),
      // Mutation timeouts are size-derived (up to ~60 min at the body cap): the lease must
      // not be shorter than the caller's own deadline or the watchdog reaps a live slot.
      leaseMs: mutation ? httpBudgetLeaseFor(timeoutMs, MAX_LONG_UNARY_LEASE_MS) : httpBudgetLeaseFor(timeoutMs),
      queueDeadlineAt: Date.now() + Math.min(timeoutMs, 10_000),
      label: 'instance:' + endpoint,
      signal: active,
    })
    if (budget.kind === 'unscheduled') {
      if (this.signal.aborted) throw new NotForwardedError('the selected source was retired before dispatch')
      if (budget.reason === 'aborted') throw new DOMException('aborted', 'AbortError')
      throw new HttpBudgetUnscheduledError(budget.reason, budget.queuedMs)
    }
    try {
      if (active.aborted) throw new NotForwardedError('the request was cancelled before dispatch')
      options.onDispatched?.(budget.queuedMs)
      const requestSignal = AbortSignal.any([AbortSignal.timeout(timeoutMs), active])
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: requestBody,
        signal: requestSignal,
      })
      if (!response.ok) {
        // ONE bounded body read decides every non-ok answer (the body can only be
        // consumed once). The classification is blacklist-shaped on purpose: a
        // mutation whose answer is neither a clean RPC envelope nor a PROVEN
        // pre-forward rejection may have applied, and no browser-specific fetch
        // wording can be trusted to tell the difference.
        const failurePayload = await readNotFoundBody(response)
        const failureCode = typeof failurePayload?.code === 'string' ? failurePayload.code : null
        if (response.status === 409 && failureCode === 'instance_replaced') this.retire()
        if (response.status === 503 && failureCode === 'instance_unavailable') {
          const state = typeof failurePayload?.details?.state === 'string' ? failurePayload.details.state : undefined
          throw new InstanceUnavailableError(failurePayload?.error ?? 'the instance is not ready', state)
        }
        // A 404 that is NOT the control plane's own unknown-instance answer means a
        // chamber host domain is not mounted (missing/old host package) — a distinct
        // error class so the UI can project the honest recovery message.
        if (
          response.status === 404 &&
          options.notFoundAsDomainMissing === true &&
          failureCode !== 'instance_not_found'
        ) {
          // The message names the METHOD: a 404 on one domain must never claim
          // another is missing.
          throw new InstanceDomainMissingError(
            `该实例未挂载 chamber 宿主域 ${endpoint}：宿主包同步/seed 后需重启 dsh 生效`,
          )
        }
        if (failurePayload?.details?.phase === 'after-body') {
          // The body reached the host but its answer was lost. ONLY a non-idempotent
          // mutation is an "unknown outcome" the caller must not retry; for every
          // other endpoint retrying is safe, so the class only reports the loss.
          if (mutation) throw new MutationOutcomeUnknownError(endpoint)
          throw new ResponseLostError(endpoint, failurePayload.details)
        }
        // These codes are produced by the proxy/host BEFORE forwarding (or by the
        // RPC layer refusing the payload): the request provably never reached the
        // host, so a mutation must stay a deterministic failure.
        if (failureCode !== null && PROVEN_NOT_FORWARDED_CODES.has(failureCode)) {
          throw new NotForwardedError(`transport failure for ${endpoint}: HTTP ${response.status} (${failureCode})`)
        }
        throw mutation
          ? new MutationOutcomeUnknownError(endpoint)
          : new Error(`transport failure for ${endpoint}: HTTP ${response.status}`)
      }
      const envelope = (await response.json()) as {
        type?: unknown
        rpcId?: unknown
        result?: { ok?: unknown; value?: unknown; error?: { code?: string; message?: string; details?: unknown } }
      } | null
      this.lifetime.signal.throwIfAborted()
      if (envelope?.type !== 'server-response' || envelope.rpcId !== rpcId) {
        throw new Error(`rpcId mismatch for ${endpoint}: sent ${rpcId}, got ${String(envelope?.rpcId)}`)
      }
      const result = envelope.result
      if (result?.ok === true) return { ok: true, value: result.value as T }
      return {
        ok: false,
        error: {
          code: result?.error?.code ?? 'internal',
          message: result?.error?.message ?? '实例返回未知错误',
          details: result?.error?.details ?? {},
        },
      }
    } catch (error) {
      throw classifyDispatchedFailure(error, endpoint, mutation, signal)
    } finally {
      budget.slot.release()
    }
  }

  /**
   * One generic unary Remote call whose payload IS the wire argument map.
   *
   * Page-level escape hatch for a consumer that owns a domain but not a
   * per-entry Context (the open-in catalog describes the machine, not the
   * source on screen): it supplies the base path, the per-instance proxy's
   * browser-auth handling, the timeout and the error vocabulary every accessor
   * below gets. `options` takes a longer `timeoutMs` for a slow mutation domain
   * and `notFoundAsDomainMissing` when a 404 may mean the host domain is absent.
   * @returns the flat `{ok,value}|{ok,error}` envelope; transport failures throw.
   */
  async callUnary(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    options: CallOptions = {},
  ): Promise<UnaryResult<unknown>> {
    return this.call(endpoint, { args }, signal, options)
  }

  /**
   * session-controller unary Remotes (`@Remote` names). Every call wraps the
   * request in the wire `{args:{...}}` envelope, and the args key must be the
   * @Remote METHOD PARAMETER name (session-controller calls it `request`); a
   * bare `{args: payload}` is rejected with arguments-invalid.
   */
  readonly session = {
    list: (payload: unknown, signal?: AbortSignal, options?: CallOptions): Promise<UnaryResult<any>> =>
      this.call('session/list', { args: { _request: payload } }, signal, options),
    search: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('session/search', { args: { request: payload } }, signal),
    create: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('session/create', { args: { request: payload } }, signal),
    fork: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('session/fork', { args: { request: payload } }, signal),
    rename: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('session/rename', { args: { request: payload } }, signal),
    /** Official stop wire: aborts the session's running turn
     *  (`agent.cancel({kind:'user'}, {keepInbox:true})`; a no-op on idle). */
    cancel: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('session/cancel', { args: { request: payload } }, signal),
  }

  /** workspace-controller unary Remotes (`workspace/list` does not exist upstream — the face is the `workspace/follow` stream). */
  readonly workspace = {
    create: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('workspace/create', { args: { request: payload } }, signal),
    rename: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('workspace/rename', { args: { request: payload } }, signal),
    delete: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('workspace/delete', { args: { request: payload } }, signal),
    insertBefore: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('workspace/insertBefore', { args: { request: payload } }, signal),
    insertSessionBefore: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('workspace/insertSessionBefore', { args: { request: payload } }, signal),
    archiveSession: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('workspace/archiveSession', { args: { request: payload } }, signal),
    unarchiveSession: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('workspace/unarchiveSession', { args: { request: payload } }, signal),
    pinSession: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('workspace/pinSession', { args: { request: payload } }, signal),
    unpinSession: (payload: unknown, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('workspace/unpinSession', { args: { request: payload } }, signal),
  }

  /** directoryPicker unary Remotes — POSITIONAL-argument face. */
  readonly directoryPicker = {
    list: (path: string | undefined, signal?: AbortSignal): Promise<UnaryResult<any>> =>
      this.call('directoryPicker/list', { args: path === undefined ? {} : { path } }, signal),
    createDirectory: (path: string, name: string): Promise<UnaryResult<any>> =>
      this.call('directoryPicker/createDirectory', { args: { path, name } }),
  }

  /**
   * archiveCleanup unary Remotes (chamber host domain). The endpoint string and
   * the purge argument keys/order come from the host domain's SINGLE-SOURCED
   * wire descriptor (`wire.ts`, imported above). `purge` takes the explicit
   * `sessionIds` deletion subset and `protectSessionIds` — ids a client may be
   * DISPLAYING, which the host must never cut; a matching subtree is skipped
   * whole and reported in `skippedProtected`. Protection is authoritative over
   * `force`, which additionally deletes merely LOADED subtrees (a RUNNING member
   * is still refused). The call carries the domain-missing 404 opt-in and rides
   * the long call budget (rerun is idempotent).
   */
  readonly archiveCleanup = {
    purge: (
      sessionIds: readonly string[],
      force: boolean,
      protectSessionIds: readonly string[],
    ): Promise<UnaryResult<any>> =>
      this.call(
        archiveCleanupEndpoint(ARCHIVE_CLEANUP_PURGE_METHOD),
        { args: archiveCleanupPurgeArgs({ sessionIds, force, protectSessionIds }) },
        undefined,
        {
          timeoutMs: PURGE_CALL_TIMEOUT_MS,
          notFoundAsDomainMissing: true,
        },
      ),
  }
}

assertSingletonModule('instance-api')
const clients = new Map<string, InstanceApiClient>()

/** Bind once per logical source. Dial retries and credential refreshes preserve the same client. */
export function bindInstanceClient(instanceId: string, fingerprint: string): void {
  const current = clients.get(instanceId)
  if (instanceId === 'local' || (current?.fingerprint === fingerprint && !current.signal.aborted)) return
  // Publish first. Abort listeners can synchronously look up or rebind the source.
  clients.set(instanceId, new InstanceApiClient(instanceId, fingerprint))
  current?.retire()
}

export function getInstanceClient(instanceId: string, expectedFingerprint?: string): InstanceApiClient {
  let client = clients.get(instanceId)
  if (client === undefined) {
    if (instanceId !== 'local' && (globalThis as { dshChamber?: { desktopSsh?: unknown } }).dshChamber?.desktopSsh) {
      throw new InstanceUnavailableError('the selected source has no current identity')
    }
    client = new InstanceApiClient(instanceId)
    clients.set(instanceId, client)
  }
  if (
    expectedFingerprint !== undefined &&
    client.fingerprint !== undefined &&
    expectedFingerprint !== client.fingerprint
  ) {
    throw new NotForwardedError('the selected source was replaced')
  }
  client.signal.throwIfAborted()
  return client
}

/** Drop the cached unary client when its registry source is removed. */
export function releaseInstanceClient(instanceId: string): void {
  const client = clients.get(instanceId)
  clients.delete(instanceId)
  client?.retire()
}

const directoryFailure = (error: RemoteFailure) => new DirectoryBrowseError(error)

/** One directory row of a listing (DirectoryEntry shape, dsh-host-directory-picker/types). */
export interface DirectoryEntryRow {
  name: string
  path: string
  hidden: boolean
}

/** directoryPicker.list response value (DirectoryListing shape, dsh-host-directory-picker/types). */
export interface DirectoryListingRow {
  path: string
  home: string
  crumbs: DirectoryEntryRow[]
  entries: DirectoryEntryRow[]
  truncated: boolean
}

/**
 * directoryPicker.list wrapper: the in-app browse dialog's listing leg. The
 * face takes the path POSITIONALLY (`list(path, signal)` → `{args:{path}}`);
 * business failures become DirectoryBrowseError, surfaced verbatim by the
 * dialog.
 */
export async function listHostDirectory(
  client: InstanceApiClient,
  path: string | undefined,
  signal?: AbortSignal,
): Promise<DirectoryListingRow> {
  const { value } = await callAndThrow<DirectoryListingRow>(
    () => client.directoryPicker.list(path, signal),
    directoryFailure,
  )
  return value
}

/**
 * directoryPicker.createDirectory wrapper: one child directory under an existing
 * parent (single-segment name validation is the Host's). Returns the created
 * directory's absolute path; a missing path is a loud error (the dialog must
 * never navigate to an empty target).
 */
export async function createHostDirectory(client: InstanceApiClient, path: string, name: string): Promise<string> {
  const { value } = await callAndThrow<string>(
    () => client.directoryPicker.createDirectory(path, name),
    directoryFailure,
  )
  const created = typeof value === 'string' ? value : ''
  if (created === '') {
    // Chamber-local synthetic code (no upstream wire code exists for "host
    // returned no created path").
    throw new DirectoryBrowseError({
      code: 'directory-create-failed',
      message: '宿主未返回新建目录路径',
      details: {},
    })
  }
  return created
}

function titleOf(summary: any): string | undefined {
  const title = summary?.projections?.values?.title
  return typeof title === 'string' && title !== '' ? title : undefined
}

/**
 * session/list unary pull (the bounded fallback for unmounted sources).
 *
 * The unary `workspace.list` does not exist upstream, so the fallback derives
 * workspace groups from each session's `cwd`: one synthetic workspace row per
 * canonical cwd, titled by basename — the same semantics as the official
 * ui-workspace search leg, and a strict subset of the authoritative mounted-ctx
 * store path.
 *
 * KNOWN DEGRADATION: `archivedSessionIds` has NO unary wire source (the archive
 * set exists only on the workspace follow baseline), so the fallback returns an
 * empty set marked `archiveSetKnown: false` and archived sessions resurface.
 * Consumers must never read that as "nothing archived" (the manager shows a
 * degraded branch with no destructive action), and the mounted path must never
 * be replaced by this fallback once it has pushed.
 */
export async function fetchInstanceSnapshot(
  client: InstanceApiClient,
  signal?: AbortSignal,
  options?: CallOptions,
): Promise<InstanceSnapshot> {
  const { value } = await callAndThrow<{ items?: readonly unknown[] }>(() => client.session.list({}, signal, options))
  const summaries = value?.items ?? []
  const sessions: SessionRow[] = summaries.flatMap((summary: any) => {
    // 非字符串 id 的行不是会话行：String() 伪造的假 id 会被导航与归档清理（按 id 行动）当真，丢弃。
    if (isHiddenSessionOrigin(summary?.origin) || typeof summary?.sessionId !== 'string' || summary.sessionId === '')
      return []
    const row: SessionRow = {
      sessionId: summary.sessionId,
      running: summary.running === true,
      blank: summary.blank === true,
    }
    if (typeof summary.updatedAt === 'number') row.updatedAt = summary.updatedAt
    const title = titleOf(summary)
    if (title !== undefined) row.title = title
    if (typeof summary.cwd === 'string' && summary.cwd !== '') row.cwd = summary.cwd
    if (summary.origin === 'rewind') row.origin = 'rewind'
    // Keep the mounted-store producer's sparse workingDirectory projection.
    const workingDirectory = workingDirectoryOf(summary?.projections?.values)
    if (workingDirectory !== undefined) row.workingDirectory = workingDirectory
    // Official display label: the unary wire has no `displayTitle`, so the
    // ladder is applied here (title → directory name → session id).
    row.displayTitle = sessionDisplayTitle({
      title,
      ...(row.cwd === undefined ? {} : { cwdBasename: basenameOf(row.cwd) }),
      sessionId: row.sessionId,
    })
    if (typeof summary.parentSessionId === 'string') row.parentSessionId = summary.parentSessionId
    // 投影块水印（上游 SessionProjectionHints）：探针保留这两个字段一起带走，
    // 消费方按 kind 决定能不能比较（cached 的 asOfSeq 属缓存记录自己的空间）。
    const hints = summary?.projections
    if (hints?.kind === 'cached' || hints?.kind === 'sequenced') row.projectionKind = hints.kind
    if (typeof hints?.asOfSeq === 'number' && Number.isFinite(hints.asOfSeq)) {
      row.projectionAsOfSeq = hints.asOfSeq
    }
    return [row]
  })
  // cwd-derived workspace groups: visible sessions grouped by canonical cwd,
  // groups ordered by their newest session, titles = cwd basenames. The
  // synthetic id is namespaced (`__cwd__:`) and every row is `synthetic: true`
  // — DISPLAY-ONLY, so the sidebar disables all workspace-scoped mutations.
  const byCwd = new Map<string, { workspaceId: string; sessions: SessionRow[]; newestAt: number }>()
  for (const session of sessions) {
    if (isHiddenSessionOrigin(session.origin) || session.cwd === undefined) continue
    let group = byCwd.get(session.cwd)
    if (group === undefined) {
      group = {
        workspaceId: `__cwd__:${session.cwd}`,
        sessions: [],
        newestAt: 0,
      }
      byCwd.set(session.cwd, group)
    }
    group.sessions.push(session)
    group.newestAt = Math.max(group.newestAt, session.updatedAt ?? 0)
  }
  const workspaces: WorkspaceRow[] = [...byCwd.values()]
    .sort((left, right) => right.newestAt - left.newestAt)
    .map(group => ({
      workspaceId: group.workspaceId,
      path: group.workspaceId.slice('__cwd__:'.length),
      title: basenameOf(group.workspaceId.slice('__cwd__:'.length)),
      sessionIds: group.sessions.map(session => session.sessionId),
      createdAt: '',
      updatedAt: '',
      synthetic: true,
    }))
  return {
    workspaces,
    sessions,
    archivedSessionIds: [],
    archiveSetKnown: false,
    pinnedSessionIds: [],
    pinSetKnown: false,
  }
}

/** Read the host's exact directory projection after a named Session claim. */
export async function readSessionWorkingDirectory(
  client: InstanceApiClient,
  sessionId: string,
): Promise<string | undefined> {
  const result = await callAndThrow(() => client.callUnary('session/projections', { request: { sessionId } }))
  const value: unknown = result.value
  if (!isRecord(value) || value.kind !== 'sequenced' || !isRecord(value.values)) return undefined
  return workingDirectoryOf(value.values)
}

/** One session.search result row (SessionSearchItem wire shape). */
export interface SearchRow {
  sessionId: string
  snippet: string
}

/**
 * session/search wrapper: the signal passes through to the unary call (the UI
 * merges debounce + 30s timeout); transport/errors fold the same way.
 */
export async function searchSessions(
  client: InstanceApiClient,
  query: string,
  signal: AbortSignal,
): Promise<{ items: SearchRow[]; hasMore: boolean }> {
  const { value } = await callAndThrow<{ items?: readonly unknown[]; hasMore?: unknown }>(() =>
    client.session.search({ query }, signal),
  )
  const items = value?.items ?? []
  return {
    items: items.flatMap(item =>
      isRecord(item) && typeof item.sessionId === 'string' && item.sessionId !== ''
        ? [{ sessionId: item.sessionId, snippet: typeof item.snippet === 'string' ? item.snippet : '' }]
        : [],
    ),
    hasMore: value?.hasMore === true,
  }
}

/**
 * workspace.insertSessionBefore wrapper. The anchor key is omitted when
 * undefined — the wire treats omission as append-to-end and null as illegal.
 */
export async function insertSessionBefore(
  client: InstanceApiClient,
  workspaceId: string,
  sessionId: string,
  beforeSessionId?: string,
): Promise<void> {
  const payload: { workspaceId: string; sessionId: string; beforeSessionId?: string } = { workspaceId, sessionId }
  if (beforeSessionId !== undefined) payload.beforeSessionId = beforeSessionId
  await callAndThrow(() => client.workspace.insertSessionBefore(payload))
}

/** workspace.insertBefore wrapper; omitted anchor = append to end. */
export async function insertWorkspaceBefore(
  client: InstanceApiClient,
  workspaceId: string,
  beforeWorkspaceId?: string,
): Promise<void> {
  const payload: { workspaceId: string; beforeWorkspaceId?: string } = { workspaceId }
  if (beforeWorkspaceId !== undefined) payload.beforeWorkspaceId = beforeWorkspaceId
  await callAndThrow(() => client.workspace.insertBefore(payload))
}

/**
 * session.create under a workspace. A preallocated id is strict for sagas.
 * A named reuse candidate lets the host return a new id when it declines reuse.
 */
export async function createSession(
  client: InstanceApiClient,
  workspaceId: string,
  identity?: string | { reuseSessionId: string },
): Promise<string> {
  const sessionId = typeof identity === 'object' ? identity.reuseSessionId : identity
  const payload: { workspaceId: string; sessionId?: string } = { workspaceId }
  if (sessionId !== undefined) payload.sessionId = sessionId
  const result = await callAndThrow(() => client.session.create(payload))
  return decodeSessionCreateValue(result.value, typeof identity === 'string' ? identity : undefined)
}

/**
 * session/fork，返回子会话 id（atSeq 省略 = 以源最后完成的回合为 cut）。wire
 * payload 仅收 `{ sessionId, atSeq? }`；chamber 在调用方自行做标题递增
 * （fork-titles.ts 的 increasedForkTitle(title,taken)，逐字移植官方实现）。
 */
export async function forkSession(client: InstanceApiClient, sessionId: string): Promise<string> {
  const result = await callAndThrow(() => client.session.fork({ sessionId }))
  const childId = (result.value as { sessionId?: unknown } | undefined)?.sessionId
  if (typeof childId !== 'string' || childId === '') {
    throw new Error('instance-session-fork: 实例未返回子会话 id')
  }
  return childId
}

export async function renameSession(client: InstanceApiClient, sessionId: string, title: string): Promise<void> {
  await callAndThrow(() => client.session.rename({ sessionId, title }))
}

/**
 * Archive one session through the OFFICIAL two-phase `workspace/archiveSession`
 * wire: plain first; on a `workspace/session-active` refusal (see
 * {@link sessionArchiveRefusal}) resend with `stopActivity` so the host writes
 * the archive set and has its own providers stop the work. The additive field
 * rides only when true — never an explicit false.
 */
export async function archiveSession(
  client: InstanceApiClient,
  sessionId: string,
  options: { stopActivity?: boolean } = {},
): Promise<void> {
  await callAndThrow(() =>
    client.workspace.archiveSession({
      sessionId,
      ...(options.stopActivity === true ? { stopActivity: true } : {}),
    }),
  )
}

/** workspace/pinSession unary Remote: idempotent, refuses an archived session (host).
 *  No local fact is published — the marker set arrives on the follow push (no echo). */
export async function pinSession(client: InstanceApiClient, sessionId: string): Promise<void> {
  await callAndThrow(() => client.workspace.pinSession({ sessionId }))
}

/** workspace/unpinSession unary Remote: idempotent, no existence check (host). */
export async function unpinSession(client: InstanceApiClient, sessionId: string): Promise<void> {
  await callAndThrow(() => client.workspace.unpinSession({ sessionId }))
}

export interface CreateWorkspaceResult {
  workspaceId: string
  path: string
  /** False means the host reused the workspace already registered at `path`. */
  created: boolean
}

export async function createWorkspace(client: InstanceApiClient, path: string): Promise<CreateWorkspaceResult> {
  const result = await callAndThrow(() => client.workspace.create({ path }))
  return decodeWorkspaceCreateValue(result.value)
}

export async function renameWorkspace(client: InstanceApiClient, workspaceId: string, title: string): Promise<void> {
  await callAndThrow(() => client.workspace.rename({ workspaceId, title }))
}

export async function deleteWorkspace(client: InstanceApiClient, workspaceId: string): Promise<void> {
  const result = await callAndThrow(() => client.workspace.delete({ workspaceId }))
  decodeWorkspaceDeleteValue(result.value)
}
