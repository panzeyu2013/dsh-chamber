/**
 * dsh wire protocol layer. The desktop control-plane uses only the unary client, the
 * unified host-identity probe (chain single-sourced in the wire host-identity leaf;
 * envelope helpers in rpc-envelope.ts) and the
 * generation-scoped abort semantics; the gateway proxies the same unary wire. The
 * interaction/session-runtime domain stays outside this client (a removed domain never
 * flows back): the answerable surface is the `$events/result` Remote over /api/remote.mux.
 *
 * Invariants: rpcId is minted by this client and must echo back (mismatch = protocol
 * violation); business errors ride the 200 body's result.error branch while non-2xx
 * statuses express only carrier failures. Every unary call carries a 30s timeout merged
 * with the caller's AbortSignal and the generation signal (`timeoutMs: null` opts out),
 * converges on the rpcId pending table (settle-once), and reads its body under a per-call
 * byte cap. Probe semantics are decoupled from session-data growth: the identity probe
 * walks the fixed-size boolean arms (current then previous generation) and only falls
 * back to the session-data-bearing legacy probe when EVERY identity arm answers 404.
 */

// The wire envelope is single-sourced in rpc-envelope.ts: envelope construction and
// server-response validation are shared with the desktop probes; only the fetch-carrier
// orchestration (pending table / settle-once / signal composition) stays here.
import { buildClientRequest, HOST_IDENTITY_ARMS, mintRpcId, parseServerResponse } from './rpc-envelope.ts'
import { authCookieFor } from './browser-auth-cookie.ts'

export {
  HOST_IDENTITY_METHOD,
  HOST_IDENTITY_METHODS,
  HOST_IDENTITY_ARMS,
  HOST_PROBE_MAX_RESPONSE_BYTES,
  LEGACY_HOST_IDENTITY_METHOD,
  LEGACY_HOST_PROBE_METHOD,
  buildHostIdentityProbePayload,
  buildLegacyHostProbePayload,
} from './rpc-envelope.ts'
export { mintRpcId } from './rpc-envelope.ts'

/**
 * The narrow unary response form: the server-response envelope's {rpcId, result} pair.
 * `result.ok` selects the value/error branch; business failures also throw RpcBusinessError.
 */
export interface UnaryResponse {
  rpcId: string
  result: {
    ok: boolean
    value?: unknown
    error?: { code: string; message: string; details?: unknown }
  }
}

/** Options for one unary call. */
export interface UnaryOptions {
  /** Caller cancellation signal. */
  signal?: AbortSignal
  /** Override the default 30s policy; null = caller-signal-only (no timer). */
  timeoutMs?: number | null
  /** The connection generation's AbortSignal — its death settles with connection_offline. */
  generationSignal?: AbortSignal
  /** Per-call response-body cap in bytes (default MAX_UNARY_RESPONSE_BYTES). The identity
   *  probe passes HOST_PROBE_MAX_RESPONSE_BYTES so an oversized answer cannot be mistaken
   *  for the fixed-size boolean. */
  maxResponseBytes?: number
}

/** Default unary transport health deadline (matches the ref client's 30_000). */
export const DEFAULT_TIMEOUT_MS = 30_000

/** Maximum accepted JSON envelope for one unary host response. */
export const MAX_UNARY_RESPONSE_BYTES = 1024 * 1024

class BoundedResponseError extends Error {
  readonly kind: 'too-large' | 'invalid-json'

  constructor(kind: 'too-large' | 'invalid-json') {
    super(kind)
    this.kind = kind
  }
}

/** Read one fetch response without allowing a damaged host to grow memory without bound.
 *  Content-Length is only a fast rejection; the streamed byte count is authoritative when
 *  the header is absent or dishonest. The cap is per-call. */
async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const declared = response.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    try {
      await response.body?.cancel()
    } catch {
      /* best-effort carrier cleanup */
    }
    throw new BoundedResponseError('too-large')
  }
  if (response.body === null) throw new BoundedResponseError('invalid-json')

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          /* best-effort carrier cleanup */
        }
        throw new BoundedResponseError('too-large')
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof BoundedResponseError) throw error
    throw new BoundedResponseError('invalid-json')
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new BoundedResponseError('invalid-json')
  }
}

/** One pending-table entry (settle-once row for a unary call). */
interface PendingEntry {
  rpcId: string
  method: string
  controller: AbortController
  timeoutMs: number | null
  settled: boolean
  createdAt: number
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  _cleanup?: () => void
}

/**
 * rpcId → PendingCall table, settle-once only. Node's single thread makes every access
 * serial; the only race guard needed is the `settled` flag — the first settle path wins
 * and cleans up the remaining listeners, later paths are no-ops.
 */
const pendingTable = {
  table: new Map<string, PendingEntry>(),
  settled: 0,

  register(entry: PendingEntry) {
    this.table.set(entry.rpcId, entry)
  },

  /** Settle exactly once. Returns false when already settled / unknown. */
  settle(rpcId: string, outcome: unknown) {
    const entry = this.table.get(rpcId)
    if (entry === undefined || entry.settled) return false
    entry.settled = true
    entry._cleanup?.()
    this.table.delete(rpcId)
    this.settled += 1
    if (outcome instanceof Error) entry.reject(outcome)
    else entry.resolve(outcome)
    return true
  },

  size() {
    return this.table.size
  },
}

/** Diagnostic counters for the pending table (settle-once observable in tests). */
export function pendingStats() {
  return { size: pendingTable.size(), settled: pendingTable.settled }
}

/** A business-level RPC failure: the result.error branch of a server-response. */
export class RpcBusinessError extends Error {
  code: string
  details: Record<string, unknown>

  constructor(error: unknown) {
    const branch: Record<string, any> =
      typeof error === 'object' && error !== null ? (error as Record<string, any>) : {}
    super(`dsh rpc error ${branch.code ?? 'unknown'}: ${branch.message ?? ''}`)
    this.name = 'RpcBusinessError'
    this.code = branch.code ?? 'unknown'
    this.message = branch.message ?? ''
    this.details = branch.details ?? {}
  }
}

/**
 * A carrier-level failure. `code` is the control plane's own transport error namespace
 * (never a dsh RpcErrorCode): connection_offline / request_timeout / aborted /
 * protocol_violation / response_too_large / transport_http_<status> / transport_error
 */
export class RpcTransportError extends Error {
  code: string
  status: number
  /** Partial byte count attached by download helpers (diagnostics only). */
  bytes?: number

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'RpcTransportError'
    this.status = status
    this.code = code ?? (status > 0 ? `transport_http_${status}` : 'transport_error')
  }
}

/** Normalize the per-call timeout policy: undefined → default, null → none. */
function normalizeTimeout(timeoutMs: number | null | undefined): number | null {
  return timeoutMs === null ? null : (timeoutMs ?? DEFAULT_TIMEOUT_MS)
}

/** Inputs to composeSignals (normalized timeout policy). */
interface ComposeSignalsInput {
  signal?: AbortSignal
  generationSignal?: AbortSignal
  timeoutMs: number | null
  controller: AbortController
}

/**
 * Combine the entry controller, caller signal, generation signal and timeout policy
 * into the fetch AbortSignal, and report which component fired first so the transport
 * error code is accurate. The timeout aborts the entry controller and is cleared on
 * settle (no leak).
 */
function composeSignals({ signal, generationSignal, timeoutMs, controller }: ComposeSignalsInput): {
  signal: AbortSignal
  fired: () => string | null
  cleanup: () => void
} {
  const components: AbortSignal[] = [controller.signal]
  const cleanups: Array<() => void> = []
  let fired: string | null = null
  const track = (candidate: AbortSignal | undefined, code: string) => {
    if (candidate === undefined) return
    components.push(candidate)
    if (candidate.aborted) {
      fired = fired ?? code
      return
    }
    const onAbort = () => {
      fired = fired ?? code
    }
    candidate.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => candidate.removeEventListener('abort', onAbort))
  }
  track(signal, 'aborted')
  track(generationSignal, 'connection_offline')
  let timeoutTimer: NodeJS.Timeout | null = null
  if (timeoutMs !== null) {
    timeoutTimer = setTimeout(() => {
      fired = fired ?? 'request_timeout'
      controller.abort()
    }, timeoutMs)
    cleanups.push(() => clearTimeout(timeoutTimer ?? undefined))
  }
  return {
    signal: components.length === 1 ? components[0] : AbortSignal.any(components),
    fired: () => fired,
    cleanup: () => {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

/**
 * One unary call: register on the pending table, POST the client-request envelope,
 * validate the echo, settle the entry.
 * @param baseUrl - origin of the dsh host.
 * @param method - the wire path segment (POST /api/<method>); slash-separated endpoints
 *   only (dot paths 404).
 * @param payload - the business payload (schema-validated host-side).
 * @param options - signal / timeoutMs / generationSignal / maxResponseBytes.
 * @returns {rpcId, result}; throws RpcBusinessError when result.ok is false and
 *   RpcTransportError for carrier failures.
 */
export async function call(
  baseUrl: string,
  method: string,
  payload: unknown,
  { signal, timeoutMs, generationSignal, maxResponseBytes }: UnaryOptions = {},
): Promise<UnaryResponse> {
  const maxBytes = maxResponseBytes === undefined ? MAX_UNARY_RESPONSE_BYTES : maxResponseBytes
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RpcTransportError(
      `dsh unary ${method}: maxResponseBytes must be a positive safe integer`,
      0,
      'protocol_violation',
    )
  }
  const rpcId = mintRpcId()
  const timeout = normalizeTimeout(timeoutMs)
  if (signal?.aborted) {
    throw new RpcTransportError(`dsh unary ${method}: caller cancelled`, 0, 'aborted')
  }
  if (generationSignal?.aborted) {
    throw new RpcTransportError(`dsh unary ${method}: connection is offline`, 0, 'connection_offline')
  }
  const controller = new AbortController()
  const composed = composeSignals({ signal, generationSignal, timeoutMs: timeout, controller })
  const entry: PendingEntry = {
    rpcId,
    method,
    controller,
    timeoutMs: timeout,
    settled: false,
    createdAt: Date.now(),
    resolve: () => {},
    reject: () => {},
    _cleanup: composed.cleanup,
  }
  pendingTable.register(entry)

  const fail = (message: string, status: number, code?: string) => {
    const transportError = new RpcTransportError(message, status, code)
    pendingTable.settle(rpcId, transportError)
    return transportError
  }

  let response: Response
  try {
    const authCookie = authCookieFor(baseUrl)
    response = await fetch(new URL(`/api/${method}`, baseUrl), {
      method: 'POST',
      headers:
        authCookie === undefined
          ? { 'content-type': 'application/json' }
          : { 'content-type': 'application/json', cookie: authCookie },
      // The envelope is single-sourced in rpc-envelope.ts; JSON.stringify preserves key order.
      body: JSON.stringify(buildClientRequest(rpcId, method, payload)),
      signal: composed.signal,
    })
  } catch (error) {
    throw fail(`dsh unary ${method} failed: ${String(error)}`, 0, composed.fired() ?? 'transport_error')
  }
  if (!response.ok) {
    throw fail(`dsh unary ${method}: HTTP ${response.status}`, response.status)
  }
  let envelope: any
  try {
    envelope = await readBoundedJson(response, maxBytes)
  } catch (error) {
    const cancellation = composed.fired()
    if (cancellation !== null) {
      throw fail(`dsh unary ${method}: request cancelled while reading response`, 0, cancellation)
    }
    if (error instanceof BoundedResponseError && error.kind === 'too-large') {
      throw fail(`dsh unary ${method}: response body exceeds ${maxBytes} bytes`, response.status, 'response_too_large')
    }
    throw fail(
      `dsh unary ${method}: response body is not JSON: ${String(error)}`,
      response.status,
      'protocol_violation',
    )
  }
  // Cancellation owns the lifecycle: never accept or cache a response after its
  // connection generation has already died, even if buffering finished at the same edge.
  const cancellation = composed.fired()
  if (cancellation !== null) {
    throw fail(`dsh unary ${method}: request cancelled before response settled`, 0, cancellation)
  }
  // Validation is single-sourced in rpc-envelope.ts; the unary client additionally requires result.ok to be a boolean.
  const parsed = parseServerResponse(envelope, rpcId)
  if (parsed.kind === 'no-envelope') {
    throw fail(`dsh unary ${method}: missing or mismatched server-response`, response.status, 'protocol_violation')
  }
  if (parsed.kind === 'malformed-result' || typeof parsed.envelope.result.ok !== 'boolean') {
    throw fail(`dsh unary ${method}: malformed result slot`, response.status, 'protocol_violation')
  }
  const result = parsed.envelope.result as UnaryResponse['result']
  if (result.ok) {
    pendingTable.settle(rpcId, { rpcId, result })
    return { rpcId, result }
  }
  const errorBranch =
    typeof result.error === 'object' && result.error !== null
      ? result.error
      : { code: 'unknown_rpc_code', message: 'malformed error branch', details: {} }
  // Business errors ride the resolve path; the surface-facing throw happens only after the entry settled.
  pendingTable.settle(rpcId, { rpcId, result })
  throw new RpcBusinessError(errorBranch)
}

/** Options for probeHostIdentity. */
interface ProbeHostIdentityOptions {
  signal?: AbortSignal
  generationSignal?: AbortSignal
  /** Per-call unary timeout (default 30s policy). */
  timeoutMs?: number | null
  /** Warning sink for the legacy fallback (required — the fallback must never be silent). */
  logger: { warn(line: string): void }
}

/** Narrow the transport-error surface to the 404 signal that means ONE identity arm is
 *  absent; the chain then tries the next arm. Every other failure — 401 auth gate, 5xx,
 *  timeout, malformed body — fails loud, never silently downgrades to another arm. */
function isHostIdentityNotFound(error: unknown): boolean {
  return error instanceof RpcTransportError && error.status === 404
}

/** Per-baseUrl throttle for the legacy-fallback warning: the diagnostic is a property
 *  of the HOST, so re-announcing it on every readiness retry or health cycle would only
 *  spam the log. The marker is added when a legacy fallback succeeds and REMOVED when
 *  the identity method later answers — "once per consecutive legacy episode per baseUrl". */
const legacyFallbackWarnedBaseUrls = new Set<string>()

/**
 * The unified host-identity probe (chain single-sourced in the wire host-identity leaf): verify
 * the host answers the dsh identity wire without reading session data.
 *
 * The ordered arms, payloads, caps and accept predicates come from the zero-dependency
 * `@dsh-chamber/dsh-chamber-wire/host-identity` leaf: current `desktopFiles/canOpen`, then
 * previous-generation `session/canOpenWorkspacePath`, then the legacy `session/list` probe.
 * An arm passes when the response echoes the rpcId with result.ok === true and the arm's
 * canonical value (false is equally healthy); an HTTP 404 only marks that ONE arm absent.
 * A 200 with a malformed envelope/value is terminal. The caller is warned only when the
 * legacy fallback SUCCEEDS, once per consecutive episode; the warning names the absent
 * identity arms and the growing legacy response, never a runtime generation.
 *
 * @returns true when the host answered the identity handshake (either method) — the
 * boolean answer is deliberately not surfaced so no caller mistakes false for failure.
 * @throws RpcBusinessError for result.error; RpcTransportError for carrier failures.
 */
export async function probeHostIdentity(
  baseUrl: string,
  { signal, generationSignal, timeoutMs, logger }: ProbeHostIdentityOptions,
): Promise<boolean> {
  // Walk the leaf-owned arm table in order. A 404 is evidence about ONE arm only, so the
  // loop continues; any other carrier/business failure and any malformed 200 is terminal.
  for (const arm of HOST_IDENTITY_ARMS) {
    try {
      const { result } = await call(baseUrl, arm.method, arm.payload(), {
        signal,
        generationSignal,
        timeoutMs,
        maxResponseBytes: arm.maxResponseBytes,
      })
      if (!arm.accept(result.value)) {
        throw new RpcTransportError(`dsh ${arm.method}: malformed value slot`, 0, 'protocol_violation')
      }
      if (arm.role === 'legacy') {
        // Warn only after a successful legacy answer; a fixed-size arm closes the episode.
        if (!legacyFallbackWarnedBaseUrls.has(baseUrl)) {
          legacyFallbackWarnedBaseUrls.add(baseUrl)
          const fixedMethods = HOST_IDENTITY_ARMS.filter(candidate => candidate.role !== 'legacy').map(
            candidate => candidate.method,
          )
          logger.warn(
            `dsh host identity probe: the fixed-size identity methods (${fixedMethods.join(', ')}) are absent (HTTP 404); ` +
              `the legacy ${arm.method} probe answered — its response grows with session data (1 MiB cap). ` +
              '(reported once per legacy episode — re-armed when an identity method answers again)',
          )
        }
      } else {
        legacyFallbackWarnedBaseUrls.delete(baseUrl)
      }
      return true
    } catch (error) {
      if (isHostIdentityNotFound(error)) continue
      throw error
    }
  }
  // Every arm answered 404: no identity method is registered. Fail loud with the chain names.
  throw new RpcTransportError(
    `dsh host identity probe: no identity method is registered (HTTP 404): ${HOST_IDENTITY_ARMS.map(arm => arm.method).join(', ')}`,
    404,
    'protocol_violation',
  )
}
