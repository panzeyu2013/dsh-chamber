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
import { DirectoryBrowseError } from './directory-browse-error.ts'
import { basenameOf, isHiddenSessionOrigin, sessionDisplayTitle, workingDirectoryOf } from './session-display.ts'
import {
  decodeSessionCreateValue, decodeWorkspaceCreateValue, decodeWorkspaceDeleteValue,
} from './instance-mutation-values.ts'
import { InstanceRpcError } from './instance-rpc-error.ts'
import { pollUntil, sleepMs } from './poll.ts'
import { isRecord, mintRpcId } from './wire-common.ts'
import { InstanceUnavailableError } from './wire-error.ts'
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
} from '@dsh-chamber/dsh-chamber-wire'
export { basenameOf } from './session-display.ts'
export { InstanceRpcError } from './instance-rpc-error.ts'
// The archive-confirm phase's public surface: the refusal classifier and the
// activity types (the sidebar's confirmation maps them to rows). The individual
// decoders stay package-internal.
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
  return { state, workspaces: [], sessions: [], archivedSessionIds: [], archiveSetKnown: false, pinnedSessionIds: [], pinSetKnown: false, error }
}

/**
 * New generic-RPC unary result (`ConnectionRpcResult`): the `server-response`
 * result slot decoded flat — `{ok:true, value}` or `{ok:false,
 * error:{code,message,details}}`. Transport failures THROW instead.
 */
export type UnaryResult<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details: unknown } }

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

/**
 * The host answered HTTP 404 for a method that should exist once the chamber
 * host domain is mounted: the domain is absent or the runtime tree predates it.
 * NOT raised for the control plane's own unknown-instance 404
 * (`instance_not_found` body code). Lets the UI project the honest
 * "seed/sync then restart dsh" message instead of a generic transport failure.
 */
export class InstanceDomainMissingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InstanceDomainMissingError'
  }
}

/** The proxy timed out AFTER the request body was sent: the host may have applied
 *  a mutation even though no response arrived. Callers must not auto-retry. */
export class MutationOutcomeUnknownError extends Error {
  readonly code = 'mutation_outcome_unknown'
  /** Never auto-retry a mutation whose body may already have been applied. */
  readonly retryable = false
  constructor(endpoint: string) {
    super(`mutation outcome unknown for ${endpoint}: request body was sent but no response arrived`)
    this.name = 'MutationOutcomeUnknownError'
  }
}

/**
 * The request body reached the host but its answer was lost, and the endpoint is
 * NOT a non-idempotent mutation: retrying is safe, so callers keep their own
 * recovery wording (the archive purge reports "may still be running").
 */
export class ResponseLostError extends Error {
  readonly code = 'response_lost'
  readonly details: Record<string, unknown>
  constructor(endpoint: string, details: Record<string, unknown> = {}) {
    super(`the response to ${endpoint} was lost after the request body reached the host`)
    this.name = 'ResponseLostError'
    this.details = details
  }
}

/**
 * A transport failure that provably happened BEFORE the host saw the request
 * (proxy budget/exhaustion/refusal codes). A mutation carrying one cannot have
 * applied, so it must never be promoted to "outcome unknown".
 */
class NotForwardedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NotForwardedError'
  }
}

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
  private readonly sourceId: string
  private readonly basePath: string

  constructor(sourceId: string, basePath: string) {
    this.sourceId = sourceId
    this.basePath = basePath
  }

  /** One new-face unary Remote call (slash endpoint, `{args}` payload, flat result). */
  private async call<T = unknown>(
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
    options: CallOptions = {},
  ): Promise<UnaryResult<T>> {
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
    const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
      ? options.timeoutMs as number
      : defaultTimeoutMs
    const budget = await acquireHttpBudget({
      sourceId: this.sourceId,
      kind: 'unary',
      lane: httpBudgetLaneFor(this.sourceId),
      // Mutation timeouts are size-derived (up to ~60 min at the body cap): the lease must
      // not be shorter than the caller's own deadline or the watchdog reaps a live slot.
      leaseMs: mutation
        ? httpBudgetLeaseFor(timeoutMs, MAX_LONG_UNARY_LEASE_MS)
        : httpBudgetLeaseFor(timeoutMs),
      queueDeadlineAt: Date.now() + Math.min(timeoutMs, 10_000),
      label: 'instance:' + endpoint,
      signal,
    })
    if (budget.kind === 'unscheduled') {
      if (budget.reason === 'aborted') throw new DOMException('aborted', 'AbortError')
      throw new HttpBudgetUnscheduledError(budget.reason, budget.queuedMs)
    }
    try {
      options.onDispatched?.(budget.queuedMs)
      const requestSignal = signal === undefined
        ? AbortSignal.timeout(timeoutMs)
        : AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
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
        if (response.status === 503 && failureCode === 'instance_unavailable') {
          const state = typeof failurePayload?.details?.state === 'string' ? failurePayload.details.state : undefined
          throw new InstanceUnavailableError(failurePayload?.error ?? 'the instance is not ready', state)
        }
        // A 404 that is NOT the control plane's own unknown-instance answer means a
        // chamber host domain is not mounted (missing/old host package) — a distinct
        // error class so the UI can project the honest recovery message.
        if (response.status === 404 && options.notFoundAsDomainMissing === true
          && failureCode !== 'instance_not_found') {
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
      const envelope = await response.json() as {
        type?: unknown
        rpcId?: unknown
        result?: { ok?: unknown; value?: unknown; error?: { code?: string; message?: string; details?: unknown } }
      } | null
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

const clients = new Map<string, InstanceApiClient>()

export function getInstanceClient(instanceId: string): InstanceApiClient {
  let client = clients.get(instanceId)
  if (client === undefined) {
    client = new InstanceApiClient(instanceId, `/api/i/${instanceId}`)
    clients.set(instanceId, client)
  }
  return client
}

/** Drop the cached unary client when its registry source is removed. */
export function releaseInstanceClient(instanceId: string): void {
  clients.delete(instanceId)
}

/**
 * Fold a wire result into a thrown Error. The unary face resolves `{ok,error}`
 * directly (transport failures throw separately), so a resolved non-ok result
 * always carries the business failure vocabulary.
 */
function resultError(result: UnaryResult): Error | null {
  if (result.ok === true) return null
  const error = result.error
  // 码/文案是字符串契约：String(['session/not-found']) 会伪造 domain 词汇，把取消失败读成幂等成功。
  return new InstanceRpcError(
    typeof error.code === 'string' && error.code !== '' ? error.code : 'unknown',
    typeof error.message === 'string' && error.message !== '' ? error.message : '未知错误',
    error.details,
  )
}

/**
 * Wrap a wire failure with an honest prefix: not-ready 503s vs transport loss.
 * AbortError/TimeoutError pass through untouched — superseding a scan or a
 * wire-side timeout is not an unreachability fact.
 */
function wrapWireError(err: unknown): Error {
  if (err instanceof InstanceUnavailableError) {
    // Keep the class identity (isInstanceUnavailable) and the additive phase
    // state — the message gets the honest not-ready prefix.
    return new InstanceUnavailableError(`实例未就绪：${err.message}`, err.state)
  }
  if (err instanceof InstanceDomainMissingError) {
    // Keep the class identity: the message already carries the honest recovery
    // text.
    return err
  }
  // Budget refusals carry provenance: never hide them behind the unreachable prefix.
  if (err instanceof HttpBudgetUnscheduledError) return err
  if (err instanceof MutationOutcomeUnknownError) return err
  if (err instanceof ResponseLostError) return err
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return err
  }
  return new Error(`实例不可达：${err instanceof Error ? err.message : String(err)}`)
}

/**
 * A no-response transport outcome (timeout / abort / undici fetch failure): the
 * host may have completed the work anyway, so the caller must never treat it as
 * a deterministic failure (purge keeps running past a client timeout).
 */
/**
 * Fetch failures carry a per-runtime wording: undici "fetch failed"/"terminated",
 * Chromium "Failed to fetch", WebKit "Load failed", Firefox "NetworkError…".
 * ONE vocabulary: the purge path sees the SAME message after wrapWireError prefixes
 * it with 实例不可达：, so a second copy here would silently drop a runtime.
 */
const NO_RESPONSE_MESSAGE_PATTERN = /fetch failed|failed to fetch|load failed|networkerror|network request failed|terminated/i

function isNoResponseError(error: unknown): boolean {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return true
  if (error instanceof ResponseLostError) return true
  return error instanceof Error && error.name === 'TypeError'
    && NO_RESPONSE_MESSAGE_PATTERN.test(error.message)
}

/**
 * Classify a failure raised AFTER the page budget granted its slot.
 *
 * BLACKLIST-shaped on purpose: for a non-idempotent mutation, any failure we did
 * not positively classify is "outcome unknown". Browser fetch errors have no
 * stable vocabulary (Chromium "Failed to fetch", WebKit "Load failed", undici
 * "terminated"/"fetch failed"), so a message match would silently misclassify a
 * real mutation on whichever runtime the reviewer did not test. A deliberate
 * caller abort stays an abort, and the decided classes pass through untouched.
 */
function classifyDispatchedFailure(error: unknown, endpoint: string, mutation: boolean, signal: AbortSignal | undefined): unknown {
  if (!mutation || signal?.aborted === true) return error
  if (error instanceof MutationOutcomeUnknownError || error instanceof ResponseLostError
    || error instanceof InstanceUnavailableError || error instanceof InstanceDomainMissingError
    || error instanceof NotForwardedError) {
    return error
  }
  return new MutationOutcomeUnknownError(endpoint)
}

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
  let result: UnaryResult<DirectoryListingRow>
  try {
    result = await client.directoryPicker.list(path, signal)
  } catch (err) {
    throw wrapWireError(err)
  }
  if (result.ok !== true) throw new DirectoryBrowseError(result.error)
  return result.value
}

/**
 * directoryPicker.createDirectory wrapper: one child directory under an existing
 * parent (single-segment name validation is the Host's). Returns the created
 * directory's absolute path; a missing path is a loud error (the dialog must
 * never navigate to an empty target).
 */
export async function createHostDirectory(client: InstanceApiClient, path: string, name: string): Promise<string> {
  let result: UnaryResult<string>
  try {
    result = await client.directoryPicker.createDirectory(path, name)
  } catch (err) {
    throw wrapWireError(err)
  }
  if (result.ok !== true) throw new DirectoryBrowseError(result.error)
  const created = typeof result.value === 'string' ? result.value : ''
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
export async function fetchInstanceSnapshot(client: InstanceApiClient, signal?: AbortSignal, options?: CallOptions): Promise<InstanceSnapshot> {
  let sessionResult: UnaryResult<{ items?: readonly unknown[] }>
  try {
    sessionResult = await client.session.list({}, signal, options)
  } catch (err) {
    throw wrapWireError(err)
  }
  const ssError = resultError(sessionResult)
  if (ssError !== null) throw ssError

  const summaries = ((sessionResult.ok ? sessionResult.value?.items : undefined) ?? []) as any[]
  const sessions: SessionRow[] = summaries.flatMap((summary: any) => {
    // 非字符串 id 的行不是会话行：String() 伪造的假 id 会被导航与归档清理（按 id 行动）当真，丢弃。
    if (isHiddenSessionOrigin(summary?.origin) || typeof summary?.sessionId !== 'string' || summary.sessionId === '') return []
    const row: SessionRow = {
      sessionId: summary.sessionId,
      running: summary.running === true,
      blank: summary.blank === true,
    }
    if (typeof summary.updatedAt === 'number') row.updatedAt = summary.updatedAt
    const title = titleOf(summary)
    if (title !== undefined) row.title = title
    if (typeof summary.cwd === 'string' && summary.cwd !== '') row.cwd = summary.cwd
    // Effective working directory (alpha.2 projection): the SAME sparse rule as
    // the mounted-store producer — placement reads `workingDirectory ?? cwd`.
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
  return { workspaces, sessions, archivedSessionIds: [], archiveSetKnown: false, pinnedSessionIds: [], pinSetKnown: false }
}

/** Read the host's exact directory projection after a named Session claim. */
export async function readSessionWorkingDirectory(client: InstanceApiClient, sessionId: string): Promise<string | undefined> {
  const result = await callAndThrow(() => client.callUnary('session/projections', { request: { sessionId } }))
  const value: unknown = result.ok ? result.value : undefined
  if (!isRecord(value) || value.kind !== 'sequenced' || !isRecord(value.values)) return undefined
  return workingDirectoryOf(value.values)
}

/** Run one unary call and throw the decoded refusal (also the funnel used by session-mutations). */
export async function callAndThrow(call: () => Promise<UnaryResult<any>>): Promise<UnaryResult<any>> {
  let result: UnaryResult<any>
  try {
    result = await call()
  } catch (err) {
    throw wrapWireError(err)
  }
  const error = resultError(result)
  if (error !== null) throw error
  return result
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
  let result: UnaryResult<{ items?: readonly unknown[]; hasMore?: unknown }>
  try {
    result = await client.session.search({ query }, signal)
  } catch (err) {
    throw wrapWireError(err)
  }
  const error = resultError(result)
  if (error !== null) throw error
  const value = result.ok ? result.value : undefined
  const items = (value?.items ?? []) as any[]
  return {
    items: items.flatMap((item: any) => (typeof item?.sessionId === 'string' && item.sessionId !== ''
      ? [{ sessionId: item.sessionId, snippet: typeof item.snippet === 'string' ? item.snippet : '' }] : [])),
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
  return decodeSessionCreateValue(result.ok ? result.value : undefined, typeof identity === 'string' ? identity : undefined)
}

/**
 * session/fork，返回子会话 id（atSeq 省略 = 以源最后完成的回合为 cut）。wire
 * payload 仅收 `{ sessionId, atSeq? }`；chamber 在调用方自行做标题递增
 * （fork-titles.ts 的 increasedForkTitle(title,taken)，逐字移植官方实现）。
 */
export async function forkSession(client: InstanceApiClient, sessionId: string): Promise<string> {
  const result = await callAndThrow(() => client.session.fork({ sessionId }))
  const childId = result.ok ? (result.value as { sessionId?: unknown } | undefined)?.sessionId : undefined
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
  await callAndThrow(() => client.workspace.archiveSession({
    sessionId,
    ...(options.stopActivity === true ? { stopActivity: true } : {}),
  }))
}

/**
 * Stop one session's running turn through the OFFICIAL `session/cancel` wire
 * (`{sessionId}` → `{accepted:true}`; host side `agent.cancel({kind:'user'},
 * {keepInbox:true})`). Safe on an idle agent (no-op) and idempotent; a session
 * that is not attached answers `session/not-found` (callers treating "already
 * not running" as success swallow it themselves).
 */
export async function cancelSession(client: InstanceApiClient, sessionId: string): Promise<void> {
  await callAndThrow(() => client.session.cancel({ sessionId }))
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

/** True when an error is the official "session is not attached" refusal —
 *  i.e. nothing is running there, so a cancel is a no-op success. */
export function isSessionNotAttached(error: unknown): boolean {
  return error instanceof InstanceRpcError && error.code === 'session/not-found'
}

/** One per-item failure of an archiveCleanup/purge run. */
export interface ArchiveCleanupPurgeItemError {
  readonly sessionId: string
  readonly code: string
  readonly message: string
}

/** archiveCleanup/purge result (ok:true with errors[] = partial failure — the
 *  UI must surface it, never treat it as a clean success). */
export interface ArchiveCleanupPurgeResult {
  readonly deletedSessions: number
  readonly deletedSubagents: number
  readonly skippedRunning: number
  /** Roots skipped because a member is loaded (idle) — never deleted by this
   *  run. */
  readonly skippedLoaded: number
  /** Roots deleted DESPITE a loaded member because this run authorized force. */
  readonly forcedLoaded: number
  /** Roots skipped WHOLE because their subtree closure contains a session this
   *  client may be displaying (the run's `protectSessionIds`). Protection
   *  outranks force. */
  readonly skippedProtected: number
  readonly errors: readonly ArchiveCleanupPurgeItemError[]
  /** True when item errors were truncated at the host cap (1000). */
  readonly truncated: boolean
  /** Archived-set members removed by the host's registry-global ORPHAN SWEEP
   *  this run: record-less ids with no content (membership-only removal, never
   *  counted in deletedSessions). Absent on older hosts / when zero. */
  readonly clearedOrphanMembers?: number
  /** Roots whose CONTENT this run deleted but whose archived membership the
   *  host KEPT because the session is still resident in the instance process:
   *  the archived set is the only thing hiding it, and clearing the membership
   *  would make a just-deleted session reappear as an ordinary row. They stay
   *  hidden until that instance's dsh restarts (a later purge's orphan sweep
   *  then converges the content-free member); the manager labels them for the
   *  user. Absent on older hosts / when zero. */
  readonly residentRetainedRoots?: readonly string[]
}

/**
 * The purge result's count contract — the single table of which counts every
 * host emits and which are absent BY CONTRACT when zero.
 *
 * REQUIRED counts are unconditionally present on every successful purge answer;
 * a missing one is contract drift (a rename or a foreign host) and must fail
 * loud, never decode to 0 (a fabricated zero turns "deleted nothing" into "said
 * nothing"). OPTIONAL counts are absent when zero or when the host predates the
 * field; absence is the documented zero answer, but a PRESENT malformed value
 * is drift and fails loud.
 */
const REQUIRED_PURGE_COUNTS = [
  'deletedSessions',
  'deletedSubagents',
  'skippedRunning',
  'skippedLoaded',
  'forcedLoaded',
  'skippedProtected',
] as const
const OPTIONAL_PURGE_COUNTS = ['clearedOrphanMembers'] as const

type RequiredPurgeCount = (typeof REQUIRED_PURGE_COUNTS)[number]
type OptionalPurgeCount = (typeof OPTIONAL_PURGE_COUNTS)[number]

/** One purge count out of the decoded value: a non-negative finite number;
 *  absence is legal exactly when `required` is false. */
function purgeCount(value: unknown, key: string, required: boolean): number | undefined {
  const field = (value as Record<string, unknown> | null | undefined)?.[key]
  if (field === undefined) {
    if (!required) return undefined
    throw new Error(`归档清理域返回了畸形结果：purge 结果缺少必需的 ${key} 计数（宿主契约漂移）`)
  }
  if (typeof field !== 'number' || !Number.isFinite(field) || field < 0) {
    throw new Error(`归档清理域返回了畸形结果：purge 结果的 ${key} 不是非负有限数`)
  }
  return field
}

function requiredPurgeCount(value: unknown, key: RequiredPurgeCount): number {
  return purgeCount(value, key, true) as number
}

function optionalPurgeCount(value: unknown, key: OptionalPurgeCount): number | undefined {
  return purgeCount(value, key, false)
}

/** `truncated`: absent/false = a complete list, true = the host capped it.
 *  A present non-boolean is drift, never "false". */
function purgeTruncatedFlag(value: unknown): boolean {
  const field = (value as Record<string, unknown> | null | undefined)?.truncated
  if (field === undefined) return false
  if (typeof field !== 'boolean') {
    throw new Error('归档清理域返回了畸形结果：purge 结果的 truncated 不是布尔值')
  }
  return field
}

/**
 * OPTIONAL id-list field of the purge result (currently only
 * `residentRetainedRoots`). Tolerant like the per-item error decode: a missing
 * key, non-array, or non-string entry can never become a fabricated id (this
 * list only drives row LABELS; the counts stay authoritative). Duplicates
 * collapse, and an empty list is reported as absent.
 */
function optionalIdList(value: unknown, key: string): readonly string[] | undefined {
  const field = (value as Record<string, unknown> | null | undefined)?.[key]
  if (!Array.isArray(field)) return undefined
  const ids = [...new Set(field.filter((id): id is string => typeof id === 'string' && id !== ''))]
  return ids.length > 0 ? ids : undefined
}

/**
 * No-response classification after callAndThrow: raw TimeoutError/AbortError/
 * fetch TypeErrors pass through wrapWireError, while other network failures
 * arrive wrapped as `实例不可达：<fetch message>` — both are no-response
 * outcomes, never deterministic failures.
 */
function looksNoResponse(error: unknown): boolean {
  // A classified after-body loss on a NON-mutation endpoint (archiveCleanup/purge
  // is idempotent): the run may still be going, exactly like a client timeout.
  if (error instanceof ResponseLostError) return true
  if (isNoResponseError(error)) return true
  if (error instanceof Error && error.message.startsWith('实例不可达：')) {
    // A proxy/gateway 504 upstream_timeout means the host MAY still be running
    // the purge — same honest wording as a client-side timeout. The browser/undici
    // wordings ride the SAME vocabulary as isNoResponseError: they arrive wrapped,
    // so the TypeError arm above can never see them.
    return NO_RESPONSE_MESSAGE_PATTERN.test(error.message) || /HTTP 504/i.test(error.message)
  }
  return false
}

/**
 * Decode the TWO-level archiveCleanup wire: the generic RPC layer answers ok at
 * the transport level, and the host domain carrier rides NESTED inside
 * `result.value` (`{ok:true,value}|{ok:false,error}`). A nested ok:false is a
 * DETERMINISTIC business failure and must surface, never silently decode into
 * empty counts; the thrown message keeps the `${code}: ${message}` shape so UI
 * classifiers are unchanged.
 *
 * FAIL-CLOSED SHAPE CONTRACT: the nested carrier must be an object with a
 * boolean `ok`, and a nested `ok:true` must carry an OBJECT `value` — any other
 * shape is malformed and THROWS loud (zh), never decoding into zero counts.
 */
function decodeDomainResult<T>(result: UnaryResult<any>): { ok: true; value: T } {
  // callAndThrow already refused ok:false; read the value through the ok:true
  // branch explicitly.
  const rpcValue = (result as { ok: true; value?: unknown }).value
  const carrier = (rpcValue ?? null) as Record<string, unknown> | null
  if (carrier === null || typeof carrier !== 'object' || Array.isArray(carrier)) {
    throw new Error('归档清理域返回了畸形结果：域结果载体缺失或不是对象')
  }
  if (typeof carrier.ok !== 'boolean') {
    throw new Error('归档清理域返回了畸形结果：ok 不是布尔值')
  }
  if (carrier.ok === false) {
    const error = (carrier.error ?? null) as Record<string, unknown> | null
    const code = typeof error?.code === 'string' ? error.code : 'unknown'
    const message = typeof error?.message === 'string' ? error.message : '未知错误'
    throw new Error(`${code}: ${message}`)
  }
  const domainValue = carrier.value
  if (domainValue === null || typeof domainValue !== 'object' || Array.isArray(domainValue)) {
    throw new Error('归档清理域返回了畸形结果：ok:true 但 value 不是对象')
  }
  return { ok: true, value: domainValue as T }
}

/**
 * archiveCleanup/purge wrapper: long-budget destructive run over an EXPLICIT
 * archived-session selection. `sessionIds` is required — the manager has no
 * whole-set path. `protectSessionIds` carries the ids this client may be
 * DISPLAYING: the host skips any tree whose closure contains one, which is what
 * makes deletion safe without a "prove my current session" refusal. `force` is
 * ALWAYS sent — an archived session may still be loaded and must stay deletable
 * after the cancel pass; a RUNNING member is refused either way.
 *
 * A client timeout does NOT cancel the host run ("may still be running; retry
 * later", idempotent per session); only a resolved ok:false is deterministic.
 */
export async function purgeArchivedSessions(
  client: InstanceApiClient,
  sessionIds: readonly string[],
  protectSessionIds: readonly string[] = [],
): Promise<ArchiveCleanupPurgeResult> {
  let result: UnaryResult<any>
  try {
    result = await callAndThrow(() => client.archiveCleanup.purge(sessionIds, true, protectSessionIds))
  } catch (error) {
    if (looksNoResponse(error)) {
      throw new Error('清理超时或网络中断——清理可能仍在进行，请稍后重试（重复执行是安全的）。')
    }
    throw error
  }
  const { value } = decodeDomainResult<Record<string, unknown> | undefined>(result)
  const rawErrors = (value as Record<string, unknown> | null | undefined)?.errors
  const errors: ArchiveCleanupPurgeItemError[] = Array.isArray(rawErrors)
    ? rawErrors.flatMap((item: unknown) => {
      const record = item as Record<string, unknown> | null
      if (record === null || typeof record !== 'object') return []
      const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
      const code = typeof record.code === 'string' ? record.code : ''
      // A missing code is a host contract violation — never fabricate one.
      if (code === '') return []
      const message = typeof record.message === 'string' ? record.message : '未知错误'
      return [{ sessionId, code, message }]
    })
    : []
  const clearedOrphanMembers = optionalPurgeCount(value, 'clearedOrphanMembers')
  const residentRetainedRoots = optionalIdList(value, 'residentRetainedRoots')
  return {
    deletedSessions: requiredPurgeCount(value, 'deletedSessions'),
    deletedSubagents: requiredPurgeCount(value, 'deletedSubagents'),
    skippedRunning: requiredPurgeCount(value, 'skippedRunning'),
    skippedLoaded: requiredPurgeCount(value, 'skippedLoaded'),
    forcedLoaded: requiredPurgeCount(value, 'forcedLoaded'),
    skippedProtected: requiredPurgeCount(value, 'skippedProtected'),
    truncated: purgeTruncatedFlag(value),
    ...(clearedOrphanMembers === undefined || clearedOrphanMembers === 0 ? {} : { clearedOrphanMembers }),
    ...(residentRetainedRoots === undefined ? {} : { residentRetainedRoots }),
    errors,
  }
}

/**
 * One `session/list` read projected onto the facts a pre-purge stop pass needs:
 * the running bits AND the SUBAGENT-origin parent edges of the same rows.
 * `parents` is child → parent; a row without a non-empty `parentSessionId`
 * contributes no edge.
 *
 * WHY: the host skips an archived TREE whose any member runs, and subagent rows
 * are never listed by the manager — a running descendant would be invisible and
 * permanently undeletable with roots-only cancels. SUBAGENT EDGES ONLY: a fork
 * row carries no origin (a side fork carries 'side') and the purge tree never
 * contains a fork descendant, so cancelling one would abort a live unrelated
 * session (a parent is never guessed).
 */
export interface SessionRunningLineage {
  /** Running session ids (subagent-origin rows included). */
  readonly running: ReadonlySet<string>
  /** child → parent edges from SUBAGENT-ORIGIN rows only (fork rows carry no
   *  edge; the purge tree never contains a fork descendant). A missing/empty
   *  parent link contributes NO entry — row presence is tracked in `subagentIds`. */
  readonly parents: ReadonlyMap<string, string>
  /** EVERY session id present in this read. The vendor list skips cold records
   *  without a cwd, so a row can be absent even though the session exists —
   *  callers must tell "no edge" from "no row". */
  readonly listed: ReadonlySet<string>
  /** Ids whose row is SUBAGENT-origin, whether or not its parent link is
   *  usable. */
  readonly subagentIds: ReadonlySet<string>
}

/**
 * Running session ids + subagent lineage from the OFFICIAL session list.
 * Subagent-origin rows are INCLUDED (a running descendant makes its archived
 * tree undeletable); fork rows count in `running` but never in `parents`.
 */
export async function fetchSessionRunningLineage(client: InstanceApiClient): Promise<SessionRunningLineage> {
  let result: UnaryResult<{ items?: readonly unknown[] }>
  try {
    result = await client.session.list({})
  } catch (error) {
    throw wrapWireError(error)
  }
  const failure = resultError(result)
  if (failure !== null) throw failure
  const items = ((result.ok ? result.value?.items : undefined) ?? []) as readonly any[]
  const running = new Set<string>()
  const parents = new Map<string, string>()
  const listed = new Set<string>()
  const subagentIds = new Set<string>()
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
    if (sessionId === '') continue
    listed.add(sessionId)
    if (item.running === true) running.add(sessionId)
    // Delegation children only; an absent/unknown origin never contributes an edge.
    if (item.origin !== 'subagent') continue
    subagentIds.add(sessionId)
    const parent = typeof item.parentSessionId === 'string' ? item.parentSessionId : ''
    // A self-referencing row is malformed, not a lineage fact — never an edge.
    if (parent !== '' && parent !== sessionId) parents.set(sessionId, parent)
  }
  return { running, parents, listed, subagentIds }
}

/**
 * TRUE when the upward subagent chain from `sessionId` is fully resolvable over
 * the SAME read: every link has a row, and the chain ends at a row that is not
 * subagent-origin (top-level or a fork edge).
 *
 * An unresolvable link is UNKNOWN, never guessed: the vendor skips cwd-less cold
 * records, so a partial list would silently drop an ancestor's edge and
 * mis-scope the CANCEL pass while the HOST decides the deletion tree. Callers
 * then cancel nothing and let the host protect the viewed id.
 */
export function upwardChainComplete(sessionId: string, lineage: SessionRunningLineage): boolean {
  const seen = new Set<string>()
  let current: string | undefined = sessionId
  while (current !== undefined) {
    // A malformed cycle cannot be resolved to a top-level row: unknown.
    if (seen.has(current)) return false
    seen.add(current)
    // Row absent from this read (cold cwd-less record / transient gap): its
    // origin is unknowable, so the chain is incomplete.
    if (!lineage.listed.has(current)) return false
    // Not a delegation child (top-level or fork edge): the chain ends here.
    if (!lineage.subagentIds.has(current)) return true
    const parent: string | undefined = lineage.parents.get(current)
    // A subagent row without a usable parent link is an incomplete chain.
    if (parent === undefined) return false
    current = parent
  }
  return true
}

/** Outcome of the pre-purge stop pass. */
export interface StopSessionsResult {
  /** Ids whose running turn was aborted by this pass (closure members). */
  readonly cancelled: readonly string[]
  /** Closure ids still reported running after the settle wait. */
  readonly stillRunning: readonly string[]
  /** Per-id cancel failures (other than "not attached" = already not running). */
  readonly failures: readonly { readonly sessionId: string; readonly message: string }[]
  /** TRUE when the initial `session/list` read failed: the stop pass was
   *  SKIPPED (caught, never thrown). ADVISORY ONLY — the run still proceeds
   *  (the host's per-tree running guard is the safety net). */
  readonly unavailable: boolean
  /** Requested roots kept OUT OF THE CANCEL PASS because an excluded id (the
   *  session being viewed) appears in their closure. ADVISORY: the caller still
   *  sends them to the purge — the HOST is the protection authority and skips
   *  such a tree whole. */
  readonly refusedRoots: readonly string[]
  /** The lineage read this pass used, or null when the read failed (callers
   *  verify the viewed session's upward chain before trusting the closure). */
  readonly lineage: SessionRunningLineage | null
}

/**
 * parent → children index over the lineage's SUBAGENT-origin edges. Built once
 * per pass and shared by every closure walk: rescanning the parent map per
 * dequeued id would be O(V·E) per root.
 */
function sessionChildrenIndex(
  lineage: SessionRunningLineage | null,
): ReadonlyMap<string, readonly string[]> {
  const index = new Map<string, string[]>()
  for (const [child, parent] of lineage?.parents ?? new Map<string, string>()) {
    const bucket = index.get(parent)
    if (bucket === undefined) index.set(parent, [child])
    else bucket.push(child)
  }
  return index
}

/**
 * The ONE subagent-closure walk (roots-first BFS over the children index).
 * `visit` returning true stops the whole walk early (how the membership probe
 * avoids materializing a closure); `seen` terminates malformed cycles.
 */
function walkSubagentClosure(
  roots: readonly string[],
  childrenOf: ReadonlyMap<string, readonly string[]>,
  visit: (sessionId: string) => boolean | void,
): void {
  const seen = new Set<string>()
  const queue = [...roots]
  while (queue.length > 0) {
    const id = queue.shift() as string
    if (seen.has(id)) continue
    seen.add(id)
    if (visit(id) === true) return
    for (const child of childrenOf.get(id) ?? []) {
      if (!seen.has(child)) queue.push(child)
    }
  }
}

/**
 * Roots plus every transitive SUBAGENT-origin descendant (BFS over the
 * child → parent edges). Roots keep caller order, descendants edge order, so
 * the cancel order is deterministic. THE one closure definition.
 */
export function sessionPurgeClosure(
  roots: readonly string[],
  lineage: SessionRunningLineage | null,
  childrenOf: ReadonlyMap<string, readonly string[]> = sessionChildrenIndex(lineage),
): string[] {
  const closure: string[] = []
  walkSubagentClosure(roots, childrenOf, (id) => { closure.push(id) })
  return closure
}

/** Does any root's subagent closure contain an id from `ids`? Early-exit form
 *  of `sessionPurgeClosure` — the pass asks this per requested root. */
function closureContainsAny(
  roots: readonly string[],
  childrenOf: ReadonlyMap<string, readonly string[]>,
  ids: ReadonlySet<string>,
): boolean {
  let hit = false
  walkSubagentClosure(roots, childrenOf, (id) => {
    if (!ids.has(id)) return
    hit = true
    return true
  })
  return hit
}

/**
 * Bounded-concurrency async map whose results keep INPUT order, so per-member
 * accounting (and the user-visible note) is deterministic regardless of RPC
 * interleaving.
 */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await run(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Stop the selected archived sessions' running turns before a purge, using the
 * official `session/cancel` wire ("已归档的对话应该终止"): the host's force purge
 * may then delete merely LOADED content, while a RUNNING member is still refused
 * host-side (a best-effort accelerator, never the safety boundary).
 *
 * CLOSURE: the host skips an archived tree whose ANY member runs, and a running
 * subagent descendant has no manager row — so every closure member (roots plus
 * transitive subagent descendants) is asked to cancel and the pass waits until
 * none is running. Without lineage facts the closure degrades to the roots; a
 * parent is never guessed. A failed initial read must NOT abort the delete
 * (`unavailable: true`, caller continues with the force purge plus an honest
 * note).
 *
 * SCOPE: a MAINTENANCE phase (compaction/schedule) reports `idle` yet still
 * appends to the log, so cancelling every closure member is the only client-side
 * way to abort it; only observed-running members count as `cancelled`, while
 * failures surface for observed-running AND listed members (no row = cold,
 * not-found = documented no-op). `exclude` ids are never cancelled, and a root
 * whose closure contains one is reported in `refusedRoots` (advisory — the HOST
 * is the protection authority).
 *
 * ORDERING: the fan-out is fully awaited, so EVERY cancel RPC has RESOLVED
 * before the return; a member still running after the bounded settle wait is
 * reported in `stillRunning` (the HOST then refuses its tree — fail-closed).
 */
/** Cancel fan-out width: bounded so a large tree cannot open hundreds of
 *  parallel RPCs, wide enough that a remote source pays ~N/4 round trips. */
const CANCEL_CONCURRENCY = 4

export async function stopSessionsForPurge(
  client: InstanceApiClient,
  sessionIds: readonly string[],
  deps: {
    readonly fetchRunning?: (client: InstanceApiClient) => Promise<SessionRunningLineage>
    readonly cancel?: (client: InstanceApiClient, sessionId: string) => Promise<void>
    readonly delay?: (ms: number) => Promise<void>
    readonly attempts?: number
    readonly intervalMs?: number
    /** Ids that must never be cancelled; a requested root whose closure
     *  contains one is kept OUT OF THE CANCEL PASS (see `refusedRoots`). */
    readonly exclude?: readonly string[]
    /** Fail-closed CANCEL gate: when true and an excluded id is present, cancel
     *  NOTHING unless every excluded id's upward subagent chain resolves fully
     *  over the same read — a partial lineage cannot prove which roots contain
     *  the viewed session, and cancelling a tree the host will protect would
     *  abort a live turn for nothing. Gates the CANCELS only, never the purge. */
    readonly requireCompleteExcludeChain?: boolean
  } = {},
): Promise<StopSessionsResult> {
  const fetchRunning = deps.fetchRunning ?? fetchSessionRunningLineage
  const cancel = deps.cancel ?? cancelSession
  const delay = deps.delay ?? sleepMs
  const attempts = deps.attempts ?? 10
  const intervalMs = deps.intervalMs ?? 300
  const cancelled: string[] = []
  const failures: { sessionId: string; message: string }[] = []
  const excluded = new Set(deps.exclude ?? [])

  let snapshot: SessionRunningLineage
  try {
    snapshot = await fetchRunning(client)
  } catch {
    // CAUGHT, never thrown: the caller must REFUSE the force path and report
    // honestly.
    return {
      cancelled: [],
      stillRunning: [],
      failures: [],
      unavailable: true,
      refusedRoots: [],
      lineage: null,
    }
  }
  if (deps.requireCompleteExcludeChain === true && excluded.size > 0) {
    for (const id of excluded) {
      if (!upwardChainComplete(id, snapshot)) {
        return {
          cancelled: [],
          stillRunning: [],
          failures: [],
          unavailable: false,
          refusedRoots: [],
          lineage: snapshot,
        }
      }
    }
  }
  const childrenOf = sessionChildrenIndex(snapshot)
  const roots = [...new Set(sessionIds)]
  const refusedRoots = excluded.size === 0
    ? []
    : roots.filter(root => closureContainsAny([root], childrenOf, excluded))
  const kept = roots.filter(root => !refusedRoots.includes(root))
  let running = snapshot.running
  const observedRunning = snapshot.running
  const wanted = sessionPurgeClosure(kept, snapshot, childrenOf).filter(id => !excluded.has(id))
  // Bounded fan-out, input-ordered accounting: a big archived tree otherwise
  // pays N sequential round trips before the purge can start.
  const outcomes = await mapBounded(wanted, CANCEL_CONCURRENCY, async (sessionId) => {
    try {
      await cancel(client, sessionId)
      return { sessionId, error: null as unknown }
    } catch (error) {
      return { sessionId, error }
    }
  })
  for (const { sessionId, error } of outcomes) {
    if (error === null) {
      // Only an observed-running member is a real "stopped a turn" fact.
      if (observedRunning.has(sessionId)) cancelled.push(sessionId)
      continue
    }
    // Not attached = nothing was running there (idempotent success).
    if (isSessionNotAttached(error)) continue
    // Actionable failure: the member was observed running, or it is LISTED (a
    // maintenance phase reports `idle` while still appending). Cold = no-op.
    if (observedRunning.has(sessionId) || snapshot.listed.has(sessionId)) {
      failures.push({ sessionId, message: error instanceof Error ? error.message : String(error) })
    }
  }
  if (cancelled.length > 0) {
    const settled = await pollUntil<ReadonlySet<string>>({
      attempts,
      intervalMs,
      waitFirst: true,
      sleep: delay,
      probe: async () => (await fetchRunning(client)).running,
      // A failed probe ends the settle wait: report the observed set, never a
      // fabricated one.
      onProbeError: () => ({ kind: 'stop' }),
      // The last allowed round returns what it observed, so `stillRunning`
      // stays fresh.
      classify: (next, info) => wanted.every(id => !next.has(id)) || info.last
        ? { kind: 'done', value: next }
        : { kind: 'retry' },
    })
    if (settled !== undefined) running = settled
  }
  return {
    cancelled,
    stillRunning: wanted.filter(id => running.has(id)),
    failures,
    unavailable: false,
    refusedRoots,
    lineage: snapshot,
  }
}

export interface CreateWorkspaceResult {
  workspaceId: string
  path: string
  /** False means the host reused the workspace already registered at `path`. */
  created: boolean
}

export async function createWorkspace(client: InstanceApiClient, path: string): Promise<CreateWorkspaceResult> {
  const result = await callAndThrow(() => client.workspace.create({ path }))
  return decodeWorkspaceCreateValue(result.ok ? result.value : undefined)
}

export async function renameWorkspace(client: InstanceApiClient, workspaceId: string, title: string): Promise<void> {
  await callAndThrow(() => client.workspace.rename({ workspaceId, title }))
}

export async function deleteWorkspace(client: InstanceApiClient, workspaceId: string): Promise<void> {
  const result = await callAndThrow(() => client.workspace.delete({ workspaceId }))
  decodeWorkspaceDeleteValue(result.ok ? result.value : undefined)
}
