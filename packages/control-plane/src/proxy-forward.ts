/**
 * Shared reverse-proxy forwarding core.
 *
 * Shared by instance-proxy.ts and gateway-proxy.ts so both reuse the exact
 * Host/Origin rewrite, header stripping, error semantics, rate limiting,
 * WebSocket splice and heartbeat — no fork, no drift. The two proxies differ
 * only in target resolution, which the caller passes as a fully-resolved URL:
 * instance-proxy resolves `/api/i/<id>/*` and strips the prefix; gateway-proxy
 * resolves every path to `http://127.0.0.1:<localDshPort>` verbatim. Wire
 * behavior is identical; only log lines are parameterized (deps.logPrefix,
 * deps.id).
 */

import { NET_BUDGET } from '@dsh-chamber/dsh-chamber-wire'
import type { Logger } from './types.ts'
import { prepareRequestBody } from './proxy-request-body.ts'
import { createUpload, type Upload } from './proxy-upload.ts'
import { createResponseFlow } from './proxy-response-flow.ts'

import { openUpstream, armUpstreamTimeout, requestHeaders } from './proxy-upstream.ts'
import type { ProxyForwardDeps, ProxyRequest, ProxyResponse, ProxyForwardCounters } from './proxy-forward-contract.ts'
export type {
  ProxyForwardDeps,
  ProxyRequest,
  ProxyResponse,
  ProxyForwardCounters,
  ProxyLiveStream,
  ProxyAgentPair,
  ProxyWsClosedEvent,
  HttpRequestFactory,
} from './proxy-forward-contract.ts'
export { createProxyAgentPair } from './proxy-upstream.ts'
export {
  forwardUpgrade,
  rejectUpgrade,
  createPendingUpgradeTracker,
  WS_RESPONSE_HEADER_WHITELIST,
  WS_STREAM_PATHS,
  WS_PING_INTERVAL_MS,
  WS_PING_MISSES_BEFORE_TEARDOWN,
  type ProxySocket,
  type PendingUpgradeTracker,
} from './proxy-upgrade.ts'

export {
  MAX_REQUEST_BODY_BYTES,
  STREAM_REQUEST_BODY_THRESHOLD_BYTES,
  MAX_BUFFERED_REQUEST_BYTES,
  getProcessBufferedRequestBytes,
  CLIENT_BODY_IDLE_TIMEOUT_MS,
  readBody,
} from './proxy-request-body.ts'

// SPKI certificate pinning: single source in spki-pin.ts — the desktop identity
// probe and this proxy core both import it, so the two owners cannot drift.
// Re-exported here for existing importers.

export {
  attachSpkiPinVerifier,
  spkiPinOfPeerCertificate,
  SPKI_PIN_MISMATCH_CODE,
  SPKI_PIN_PATTERN,
} from './spki-pin.ts'

/** Response body cap for non-SSE responses (same upstream 300MiB/200MiB alignment). */
export const MAX_RESPONSE_BODY_BYTES = 300 * 1024 * 1024

/** HTML-document injection budget: an upstream text/html response is buffered
 * for the owner's injector only when it is at most this large. Single source of
 * the 64 KiB budget (the gateway's html-inject.ts consumes this export). */
export const MAX_HTML_INJECTION_BYTES = 64 * 1024

/** Owner-wide ceilings: one proxy owner (an instance proxy, or the gateway's
 * single-target proxy) never exceeds these totals. The per-connection fair
 * shares below bound ONE connectionId inside an owner, so a saturated remote
 * instance cannot starve the others (P2-4 concurrency isolation). */
export const MAX_CONCURRENT_HTTP_REQUESTS = 64
export const MAX_CONCURRENT_WS_STREAMS = 64
export const MAX_PENDING_WS_HANDSHAKES = 16
/** Fair share of the owner-wide HTTP ceiling for one connectionId. Local (the
 * unregistered instance) is a connection like any other for this budget. */
export const MAX_CONCURRENT_HTTP_REQUESTS_PER_CONNECTION = 16
/** Fair share of the owner-wide live-WebSocket ceiling for one connectionId.
 * Pending handshakes are counted TOGETHER with live streams here, so a burst
 * of conversions cannot overshoot the connection's live share. */
export const MAX_CONCURRENT_WS_STREAMS_PER_CONNECTION = 16
/** Handshakes in flight (no 101/no terminal verdict yet) for one connectionId. */
export const MAX_PENDING_WS_HANDSHAKES_PER_CONNECTION = 4
/**
 * Ordinary (non-long-RPC) global HTTP admission keeps at least this many slots
 * free for the LOCAL instance. Registered remote transports are admitted only
 * while activeHttpRequests < MAX_CONCURRENT_HTTP_REQUESTS - this reserve, so a
 * remote burst can never take the last slot the local UI needs.
 */
export const LOCAL_HTTP_RESERVED_SLOTS = 1
/**
 * Long-RPC pool size. LONG_RPC_PATHS may stay silent for up to
 * LONG_RPC_UPSTREAM_TIMEOUT_MS (30min), so letting them consume ordinary HTTP
 * slots would let a few long-running commands starve every unary RPC on the
 * same instance. They therefore count against this SEPARATE owner-wide pool.
 */
export const MAX_CONCURRENT_LONG_RPC_REQUESTS = 8
/**
 * Fair share of the long-RPC pool for ONE remote connectionId. The pool stays
 * owner-wide, but one instance must not take the whole window: a single remote
 * instance running its long commands would otherwise make every OTHER instance's
 * long command 503 while ordinary HTTP stays untouched. The LOCAL instance is
 * exempt (full pool): it is the interactive seat the reserve exists for.
 */
export const MAX_CONCURRENT_LONG_RPC_REQUESTS_PER_CONNECTION = 4

/**
 * Upstream timeout: how long an upstream may take to answer headers, and — for
 * non-SSE responses — how long its body may idle before the proxy gives up with
 * an explicit 504 (upstream_timeout). SSE streams and upgraded WebSockets are
 * long-lived by nature: the timeout only covers reaching the response/101. Kept
 * strictly above the chamber Git host's 30s mutation budget so the host result
 * wins instead of a proxy-side 504 after the mutation commits.
 */
/**
 * Ordinary upstream header window. It comes from the WIRE budget table
 * (`NET_BUDGET.upstreamHeaderWindowMs`) because the page client's mutation budget is
 * derived from that same table: a second literal here would let the two owners drift
 * (the historical failure was client 50s vs proxy 60s + 45s).
 */
export const UPSTREAM_TIMEOUT_MS = NET_BUDGET.upstreamHeaderWindowMs

/**
 * Long-RPC upstream paths, matched EXACTLY against the RESOLVED target pathname
 * (the /api/i/<id> prefix is stripped first; root-mounted owners keep the path
 * verbatim). Upstream unary RPCs are always `POST /api/<service>/<method>`, so
 * exact matching keeps a future POST sub-resource from being silently exempted.
 *
 * These endpoints may stay silent far beyond the ordinary window: host business
 * has no upstream duration cap and progress arrives out-of-band (session-log
 * events over the WS mux), so the HTTP response is only a completion echo and
 * cutting it would cancel legitimate work. Members: /api/commands/execute and
 * /api/archiveCleanup/purge (unbounded fs deletions); the git worktree domain is
 * deliberately NOT here (hard 30s host cap).
 */
export const LONG_RPC_PATHS: readonly string[] = ['/api/commands/execute', '/api/archiveCleanup/purge']

/**
 * Long-RPC insurance fuse — deliberately generous, NOT an SLA or business
 * deadline: exempted paths keep a bound so a wedged-but-alive handler cannot
 * occupy a request slot forever, while real end conditions stay liveness-driven
 * (client teardown aborts upstream; a dead host surfaces as an upstream
 * failure). Set an order of magnitude above the only measured crossing; the
 * longRpcRequests/longRpcTimeouts counters make trips observable.
 */
export const LONG_RPC_UPSTREAM_TIMEOUT_MS = 30 * 60_000

/** Set on the downstream response once every accepted request byte left the
 *  upstream writable queue. Revocation uses it to answer after-body instead of
 *  destroying the response with a bare network error. */
export const UPSTREAM_BODY_FINISHED = Symbol('dsh.upstreamBodyFinished')

/** Response headers converged through to the browser. */
export const RESPONSE_HEADER_WHITELIST = new Set([
  'content-type',
  'content-encoding',
  'content-language',
  'content-range',
  'content-disposition',
  'accept-ranges',
  'cache-control',
  'etag',
  'expires',
  'last-modified',
  'location',
  'vary',
  'retry-after',
  'x-next-cursor',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
])

/** Hop-by-hop and credential headers never forwarded upstream. */
export const STRIPPED_REQUEST_HEADERS = new Set([
  'connection',
  'content-length',
  'expect',
  'keep-alive',
  'host',
  'cookie',
  'authorization',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  // Never let a browser/client impersonate reverse-proxy routing identity at
  // the attached dsh instance.
  'forwarded',
  'via',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  // NOTE: accept-encoding is NOT in this always-strip set. Only requests that
  // must stay identity lose it — HTML document navigations (S0 injection) and
  // SSE streams; every other request forwards the client's negotiation so the
  // upstream gzip middleware can compress, and content-encoding/vary ride back
  // through RESPONSE_HEADER_WHITELIST.
])

/**
 * Whether one request is an HTML *document navigation* — the only request class
 * whose accept-encoding must stay identity. Only an unencoded upstream
 * `text/html` response can carry the S0 trust injection, and a document load is
 * the only request that must produce one.
 *
 * Semantics follow the gateway's navigation predicate: GET/HEAD + an `Accept`
 * advertising text/html + a path outside the JSON/SSE surfaces (`/api`,
 * `/plugins`, `/auth/…`, `/chamber/<subpath>`; bare `/auth` is not excluded).
 * Duplicated on purpose: this shared control-plane module must not import
 * gateway code. A content-addressed asset path (isHashedStaticAssetPath) is
 * NEVER a navigation: the pinned upstream serves it from disk or 404s it, so no
 * compression setting can cost the injection.
 *
 * `pathname` is the RESOLVED target pathname (upstream taxonomy). Pure and total.
 */
export function isHtmlDocumentNavigation(
  method: string | undefined,
  pathname: string,
  accept: string | string[] | undefined,
): boolean {
  const verb = (method ?? '').toUpperCase()
  if (verb !== 'GET' && verb !== 'HEAD') return false
  const acceptValue = Array.isArray(accept) ? accept.join(',') : (accept ?? '')
  if (!acceptValue.toLowerCase().includes('text/html')) return false
  if (isHashedStaticAssetPath(pathname)) return false
  return (
    pathname !== '/api' &&
    !pathname.startsWith('/api/') &&
    pathname !== '/plugins' &&
    !pathname.startsWith('/plugins/') &&
    !pathname.startsWith('/auth/') &&
    !(pathname.startsWith('/chamber/') && pathname !== '/chamber/')
  )
}

/**
 * Content-addressed static asset path: Vite's `[name]-[hash][extname]` output
 * under `/assets/`, hash = exactly 8 base64url characters, extension exactly
 * `js | css | woff2 | woff | ttf | svg`, at most ONE nested directory
 * (`assets/fonts/`, `assets/langs/`). The EXACT width keeps an ordinary
 * hyphenated name out: `/assets/my-super-long-file.js` has no 8-character tail
 * after a `-`, whereas a `{8,}` class would read `long-file` as a hash because
 * real hashes may contain `-` (`DIPi6g--`). Unhashed root files are deliberately
 * not matched. A build with a different hash width must widen this. Still a
 * heuristic over the path alone; the caller decides status/caching policy.
 */
const HASHED_STATIC_ASSET_PATTERN = /^\/assets\/(?:[^/]+\/)?[^/]+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?|ttf|svg)$/

export function isHashedStaticAssetPath(pathname: string): boolean {
  // A build never emits `%` or a dot-segment, while the upstream DECODES the
  // path before resolving it — so `/assets/..%2f..%2fsec-12345678.js` is
  // hash-SHAPED but can name a different file. Refused once here for all three
  // callers (asset compression, static-serving, the gateway cache stamp).
  if (pathname.includes('%') || pathname.includes('..')) return false
  return HASHED_STATIC_ASSET_PATTERN.test(pathname)
}

/**
 * Whether a request advertises a server-sent-event stream. This is TRANSPORT
 * insurance, not a navigation rule: a conformant EventSource sends
 * `Accept: text/event-stream`, and letting an upstream compress that long-lived,
 * latency-critical stream turns it into a buffered one. The pinned upstream's
 * gzip middleware refuses text/event-stream, but this core also serves
 * remote/older instances whose webserver may lack that filter. A fetch-based
 * stream advertising only a wildcard `Accept` cannot be recognized here and
 * stays with the upstream filter.
 */
export function acceptsEventStream(accept: string | string[] | undefined): boolean {
  const acceptValue = Array.isArray(accept) ? accept.join(',') : (accept ?? '')
  return acceptValue.toLowerCase().includes('text/event-stream')
}

/**
 * The ONE decision the accept-encoding strip consumes: which requests must reach
 * the upstream with NO compression negotiation. Two disjoint identity-only
 * classes — everything else forwards the client's negotiation:
 *
 *   1. HTML document navigations (isHtmlDocumentNavigation);
 *   2. SSE requests (acceptsEventStream), independent of path and method.
 *
 * forwardHttp calls only this predicate, so strip site and callers agree.
 */
export function requiresIdentityUpstreamEncoding(
  method: string | undefined,
  pathname: string,
  accept: string | string[] | undefined,
): boolean {
  return isHtmlDocumentNavigation(method, pathname, accept) || acceptsEventStream(accept)
}

/** Rewrite only redirects back to the same trusted upstream origin, prepending
 * the mounted prefix when one exists (`''` strips the target origin). */
export function convergeLocation(
  value: string,
  target: URL,
  responseBasePath: string | undefined,
  authority?: string,
): string {
  if (responseBasePath === undefined) return value
  let resolved: URL
  try {
    resolved = new URL(value, target)
  } catch {
    return value
  }
  // An ssh-tunneled gateway is reached at the tunnel's loopback origin but its
  // upstream request policy (and therefore its absolute redirects) names the
  // REMOTE authority. Both are the same logical target and must be rewritten.
  const sameAuthority = authority !== undefined && resolved.protocol === target.protocol && resolved.host === authority
  if (resolved.origin !== target.origin && !sameAuthority) return value
  return `${responseBasePath}${resolved.pathname}${resolved.search}${resolved.hash}`
}

function mergeVary(headers: Record<string, string | string[]>, corsHeaders: Record<string, string>): void {
  const values = [headers.vary, corsHeaders.vary]
    .flatMap(value => (Array.isArray(value) ? value : value === undefined ? [] : [value]))
    .flatMap(value => value.split(','))
    .map(value => value.trim())
    .filter(Boolean)
  if (values.length === 0) return
  const seen = new Set<string>()
  headers.vary = values
    .filter(value => {
      const key = value.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .join(', ')
  delete corsHeaders.vary
}

/** The shared after-body classification: only a request whose body fully left the
 *  writable queue may have been applied by the host. */
function writeUpstreamFailure(
  res: ProxyResponse,
  status: number,
  code: string,
  baseMessage: string,
  logger: Logger,
  bodyFinished: boolean,
): void {
  writeError(
    res,
    status,
    code,
    bodyFinished ? `${baseMessage} after the request body was sent; the host may have applied it` : baseMessage,
    logger,
    bodyFinished ? { phase: 'after-body' } : undefined,
  )
}

/** Write a JSON error in the unified shape ({error, code}). `details` is additive
 *  and used for the mutation outcome (after-body timeout = MAYBE APPLIED). */
export function writeError(
  res: ProxyResponse,
  status: number,
  code: string,
  message: string,
  logger: Logger,
  details?: Record<string, unknown>,
): void {
  const body = JSON.stringify(details === undefined ? { error: message, code } : { error: message, code, details })
  try {
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      connection: 'close',
      ...(res._corsHeaders ?? {}),
    })
    res.end(body)
  } catch (writeError) {
    logger.warn(`proxy-forward: failed to write error ${status}: ${String(writeError)}`)
  }
}

/**
 * Whether one HTTP request takes the long-RPC window: POST on one of the exact
 * `paths`. Pure decision predicate — forwardHttp consumes it so arm sites and
 * counters share the verdict.
 */
export function matchesLongRpcPath(method: string, pathname: string, paths: readonly string[]): boolean {
  return method.toUpperCase() === 'POST' && paths.includes(pathname)
}

/** Forward an HTTP request to a fully-resolved target (method/body/query kept).
 * `extraHeaders` are the per-transport injected headers (already whitelisted by
 * registerTransport); `tls` carries the optional gateway SPKI pin — when set and
 * the target is https, a mismatch surfaces as an upstream 'error' → 502.
 * `socketPath` (POSIX ssh tunnel) dials the tunnel's UDS listener instead of the
 * URL's host:port; Host/authority, path, headers and the keep-alive pool key are
 * untouched (Node v24 Agent.getName already includes socketPath). */
export async function forwardHttp(
  req: ProxyRequest,
  res: ProxyResponse,
  target: URL,
  releaseRequest: () => void,
  logger: Logger,
  counters: ProxyForwardCounters,
  deps: ProxyForwardDeps,
  extraHeaders?: Record<string, string>,
  tls?: { spkiPin?: string },
  authority?: string,
  socketPath?: string,
): Promise<void> {
  const transportSignal = deps.transportSignal
  const method = typeof req.method === 'string' && req.method !== '' ? req.method : 'GET'
  const controller = new AbortController()
  let responseEnded = false

  let headerTimer: NodeJS.Timeout | undefined
  let flow: ReturnType<typeof createResponseFlow> | undefined
  let upload: Upload | undefined
  let transferBytes: number | undefined
  function endBodyTransfer() {
    if (transferBytes === undefined) return
    const bytes = transferBytes
    transferBytes = undefined
    deps.onBodyTransfer?.(-1, bytes)
  }
  function stopBodyWrites() {
    upload?.stop()
    upload = undefined
  }
  function stopBodySource() {
    stopBodyWrites()
    endBodyTransfer()
  }
  /** True once all buffered request bytes left the upstream writable queue. */
  let upstreamBodyFinished = false
  /** True once the upstream answered; a later request-side error must not write 502. */
  let upstreamAnswered = false
  // An early streaming response leaves an incomplete request on the socket.
  let earlyStreamingResponse = false
  const cleanupClientListeners = (): void => {
    req.removeListener('aborted', onClientClose)
    res.removeListener('close', onClientClose)
    transportSignal?.removeEventListener('abort', onClientClose)
  }
  // Cancellation can report errors on both ClientRequest and IncomingMessage.
  // Retire the whole exchange before destroying either leg or running callbacks.
  const retireRequest = (): boolean => {
    if (responseEnded) return false
    responseEnded = true
    cleanupClientListeners()

    clearTimeout(headerTimer)
    flow?.stop()
    stopBodySource()
    releaseRequest()
    return true
  }
  const onClientClose = () => {
    if (retireRequest()) controller.abort()
  }
  // IncomingMessage 'close' also fires after successful parsing.
  req.on('aborted', onClientClose)
  res.on('close', onClientClose)

  // A local or single-target gateway request has no transport signal. Listen
  // before reading so a closed client frees its share of the process budget.
  res.on('error', onClientClose)
  transportSignal?.addEventListener('abort', onClientClose, { once: true })
  if (transportSignal?.aborted) {
    onClientClose()
    return
  }

  const prepared = prepareRequestBody(req, method, counters, deps, controller.signal)
  const body = prepared instanceof Promise ? await prepared : prepared
  if (responseEnded) {
    if ('kind' in body && body.kind === 'buffer') body.release()
    return
  }
  if ('status' in body) {
    retireRequest()
    counters.failures++
    writeError(res, body.status, body.code, body.message, logger)
    return
  }
  const streaming = body.kind === 'stream'
  const requestHasBody = body.kind !== 'none'
  function destroyClientLeg() {
    if (!streaming) return
    try {
      req.destroy?.()
    } catch {
      /* already closed */
    }
  }
  // Compression negotiation: stripping accept-encoding on EVERY request would
  // force the whole proxied surface to identity. Strip only for the two
  // identity-only classes (requiresIdentityUpstreamEncoding): HTML document
  // navigations (so S0 injection can rewrite the reply) and text/event-stream
  // requests (transport insurance). Everything else forwards the client's
  // negotiation to the upstream gzip middleware.
  const identityEncoding = requiresIdentityUpstreamEncoding(method, target.pathname, req.headers.accept)

  const headers = requestHeaders(
    req,
    target,
    authority,
    extraHeaders,
    name => !STRIPPED_REQUEST_HEADERS.has(name) && !(identityEncoding && name === 'accept-encoding'),
  )
  // Buffered: forward the bytes we actually accepted, never an untrusted client
  // declaration. Streaming: forward the DECLARATION itself — that is the framing
  // the upstream must see (and the only length that exists before the bytes do);
  // re-deriving it from received bytes would turn any truncation into a silently
  // shorter, wrongly-framed body.

  if (requestHasBody) headers['content-length'] = String(body.length)
  const timeoutAbort = (): void => {
    if (!retireRequest()) return
    controller.abort()
    // A proxy timeout means no answer arrived: link-level evidence, not a host verdict.
    deps.onUpstreamFailure?.()
    if (!res.headersSent) {
      // After the request body has fully left our writable queue, the host may
      // already have applied a mutation even though its response never arrived.
      writeUpstreamFailure(res, 504, 'upstream_timeout', 'upstream request timed out', logger, upstreamBodyFinished)
    } else res.destroy()
    // Streaming: the destination died mid-body; release a client that is still
    // uploading only AFTER the classified answer is queued.
    destroyClientLeg()
  }
  // The header and non-SSE body idle windows share a budget. Long RPCs use their own.
  const longRpc = matchesLongRpcPath(method, target.pathname, deps.longRpcPaths ?? LONG_RPC_PATHS)
  const longRpcWindowMs = deps.longRpcUpstreamTimeoutMs ?? LONG_RPC_UPSTREAM_TIMEOUT_MS
  const timeoutDeps =
    !longRpc || deps.upstreamTimeoutMs === longRpcWindowMs ? deps : { ...deps, upstreamTimeoutMs: longRpcWindowMs }
  if (longRpc) counters.longRpcRequests += 1
  const upstreamTimeout = longRpc
    ? () => {
        counters.longRpcTimeouts += 1
        timeoutAbort()
      }
    : timeoutAbort

  function armHeadersTimeout() {
    if (responseEnded || upstreamAnswered || headerTimer !== undefined) return
    headerTimer = armUpstreamTimeout(timeoutDeps, counters, logger, upstreamTimeout)
  }

  let outbound: ReturnType<typeof openUpstream>
  try {
    outbound = openUpstream(target, deps, { method, headers, signal: controller.signal, tls, socketPath })
  } catch (error) {
    cleanupClientListeners()

    if (body.kind === 'buffer') body.release()
    throw error
  }

  const { upstream, dispatch } = outbound
  upload = createUpload(body, req, upstream, deps, error => {
    if (!retireRequest()) return
    counters.failures++
    logger.log(deps.logPrefix + ': upstream ' + deps.id + ' ' + (error.detail ?? error.message))
    if (!res.headersSent) writeError(res, error.status, error.code, error.message, logger)
    else res.destroy()
    controller.abort()
    if (error.upstream) deps.onUpstreamFailure?.()
    if (error.destroyClient) destroyClientLeg()
  })
  // 'finish' means all accepted request bytes have left ClientRequest's writable
  // queue; until then the body stays charged against the process budget.
  upstream.once('finish', () => {
    if (responseEnded || upstreamAnswered) return
    // Only a request that actually CARRIED a body can have applied anything: a
    // body-less GET/HEAD ClientRequest fires 'finish' immediately, so gating here
    // keeps read requests from claiming details.phase='after-body'.
    upstreamBodyFinished = requestHasBody
    if (requestHasBody) Object.defineProperty(res, UPSTREAM_BODY_FINISHED, { value: true, configurable: true })
    // SSH can still have these bytes queued. Keep the busy signal through the
    // ordinary header deadline. Long RPCs can stay silent while the host works.
    stopBodyWrites()
    if (longRpc) endBodyTransfer()
    // All buffered request bytes left the writable queue: the upload budget is
    // done, and only now may the upstream header/idle window start.
    armHeadersTimeout()
  })
  upstream.once('close', () => {
    stopBodySource()

    clearTimeout(headerTimer)
  })
  upstream.on('error', upstreamError => {
    // An early HTTP answer owns its body, even if the upload side failed.
    if (upstreamAnswered || !retireRequest()) return
    const abort = (upstreamError as Error & { name?: string }).name === 'AbortError' || controller.signal.aborted
    if (abort) return
    counters.failures += 1
    // No HTTP answer at all: the only signal that can beat the 60s heartbeat.
    deps.onUpstreamFailure?.()
    logger.log(`${deps.logPrefix}: upstream ${deps.id} request failed: ${String(upstreamError)}`)
    if (!res.headersSent) {
      writeUpstreamFailure(res, 502, 'upstream_failed', 'upstream request failed', logger, upstreamBodyFinished)
    } else {
      res.destroy()
    }
    // Streaming: the client leg is still producing bytes for a destination that
    // no longer exists (pin mismatch, reset, connect failure). Release it only
    // after the 502 is queued.
    destroyClientLeg()
  })
  upstream.on('response', upstreamRes => {
    if (responseEnded || upstreamAnswered) {
      upstreamRes.on('error', () => {})
      upstreamRes.destroy()
      return
    }

    clearTimeout(headerTimer)
    upstreamAnswered = true
    endBodyTransfer()
    // An early response (auth/limit middleware, POST-SSE) ends the request body's
    // usefulness. Stop feeding it and release the byte reservation: the upload
    // timers were just cleared, so an SSE response would otherwise leave the
    // source and its full-body reservation alive until the client disconnects.
    if (!upstreamBodyFinished) {
      stopBodySource()
      earlyStreamingResponse = streaming
    }
    const contentType = String(upstreamRes.headers['content-type'] ?? '')
    const isSse = contentType.startsWith('text/event-stream')
    const declaredLength = upstreamRes.headers['content-length']
    const declaredBytes = typeof declaredLength === 'string' ? Number(declaredLength) : NaN
    if (
      !isSse &&
      method.toUpperCase() !== 'HEAD' &&
      Number.isFinite(declaredBytes) &&
      declaredBytes > MAX_RESPONSE_BODY_BYTES
    ) {
      retireRequest()
      upstreamRes.destroy()
      try {
        upstream.destroy()
      } catch {
        /* fake/synthetic request */
      }
      counters.failures += 1
      // The request body may already be fully sent: the host could have applied the
      // mutation before answering an unservable response. Mark it like every other
      // after-body failure, or a client would report "not forwarded" for a call that
      // may have applied.
      writeUpstreamFailure(
        res,
        413,
        'body_too_large',
        'upstream response exceeds the 300MiB cap',
        logger,
        upstreamBodyFinished,
      )
      return
    }
    const headers: Record<string, string | string[]> = {}
    for (const [name, value] of Object.entries(upstreamRes.headers)) {
      const lower = name.toLowerCase()
      if (!RESPONSE_HEADER_WHITELIST.has(lower)) continue
      if (lower === 'location') {
        if (Array.isArray(value)) {
          headers[name] = value.map(entry => convergeLocation(entry, target, deps.responseBasePath, authority))
        } else if (typeof value === 'string') {
          headers[name] = convergeLocation(value, target, deps.responseBasePath, authority)
        }
        continue
      }
      headers[name] = value as string | string[]
    }
    // Response-header seam (see ProxyForwardDeps.onUpstreamResponseHeaders):
    // fail-soft because it runs inside an event listener, and WHITELIST-BOUNDED —
    // the map is re-filtered after the callback, so content-length/transfer-encoding
    // or any other non-representation header changes nothing on the wire. Framing
    // stays the proxy's; `undefined` = zero-change passthrough.
    const responseStatus = upstreamRes.statusCode ?? 502
    if (deps.onUpstreamResponseHeaders !== undefined) {
      try {
        deps.onUpstreamResponseHeaders(target.pathname, responseStatus, headers)
      } catch (seamError) {
        logger.warn(`${deps.logPrefix}: upstream response header seam failed: ${String(seamError)}`)
      }
      // Case-insensitive: the map keeps the upstream's original header casing.
      for (const name of Object.keys(headers)) {
        if (!RESPONSE_HEADER_WHITELIST.has(name.toLowerCase())) delete headers[name]
      }
    }
    if (!isSse && Number.isFinite(declaredBytes)) headers['content-length'] = String(declaredBytes)
    const corsHeaders = { ...(res._corsHeaders ?? {}) }
    mergeVary(headers, corsHeaders)
    const responseHeaders = { ...headers, ...corsHeaders }
    // HTML trust-injection seam: with an injector configured, a small unencoded
    // text/html response is buffered whole so the document can be rewritten.
    // writeHead is deferred for that case — setHeader after writeHead throws
    // ERR_HTTP_HEADERS_SENT — so every other response keeps the immediate
    // passthrough writeHead below. SSE never enters this path.
    const injectHtmlDocument = deps.injectHtmlDocument
    const contentEncoding = upstreamRes.headers['content-encoding']
    const htmlInjectable =
      injectHtmlDocument !== undefined &&
      !isSse &&
      contentType.startsWith('text/html') &&
      (contentEncoding === undefined || String(contentEncoding).toLowerCase() === 'identity') &&
      (!Number.isFinite(declaredBytes) || declaredBytes <= MAX_HTML_INJECTION_BYTES)
    if (!htmlInjectable) res.writeHead(responseStatus, responseHeaders)
    // Headers are out (or held back only for a small htmlInjectable body): a
    // stalled non-SSE body gets the same explicit teardown (destroy after headers).

    const idleMs = isSse ? (deps.sseIdleTimeoutMs ?? 0) : timeoutDeps.upstreamTimeoutMs
    const drainMs = isSse && idleMs > 0 ? idleMs : deps.upstreamTimeoutMs
    flow = createResponseFlow(
      upstreamRes,
      res,
      idleMs,
      drainMs,
      () => {
        if (responseEnded) return
        counters.failures++
        if (!isSse) {
          logger.log(`${deps.logPrefix}: upstream ${deps.id} request timed out (${idleMs}ms)`)
          upstreamTimeout()
          return
        }
        retireRequest()
        logger.log(`${deps.logPrefix}: upstream ${deps.id} SSE idle for ${idleMs}ms`)
        deps.onUpstreamFailure?.()
        upstreamRes.destroy()
        res.destroy()
      },
      () => {
        if (!retireRequest()) return
        controller.abort()
        upstreamRes.destroy()
        res.destroy()
      },
    )
    const responseFlow = flow
    let received = 0
    // Buffered htmlInjectable body ([] = accumulating, null = flushed or never
    // eligible), capped at MAX_HTML_INJECTION_BYTES; exceeding it falls back to
    // the byte-exact streaming passthrough.
    let htmlChunks: Buffer[] | null = htmlInjectable ? [] : null
    let htmlBytes = 0
    let htmlHeadSent = !htmlInjectable
    const sendHtmlHead = (): void => {
      if (htmlHeadSent) return
      htmlHeadSent = true
      res.writeHead(responseStatus, responseHeaders)
    }
    upstreamRes.on('data', (chunk: Buffer) => {
      if (responseEnded) return

      responseFlow.progress()
      received += chunk.length
      // Fresh downlink bytes: the owner's busy window (see onResponseProgress).
      deps.onResponseProgress?.(chunk.length)
      if (!isSse && received > MAX_RESPONSE_BODY_BYTES) {
        // Explicit overflow: abort the upstream stream, never a silent truncation.
        retireRequest()
        upstreamRes.destroy()
        controller.abort()
        counters.failures += 1
        if (!res.headersSent) writeError(res, 413, 'body_too_large', 'upstream response exceeds the 300MiB cap', logger)
        else res.destroy()
        return
      }
      if (htmlChunks !== null) {
        if (htmlBytes + chunk.length <= MAX_HTML_INJECTION_BYTES) {
          htmlChunks.push(chunk)
          htmlBytes += chunk.length
          return
        }
        // Over budget: the document cannot be rewritten. Send the headers with the
        // upstream content-length (every byte below is forwarded unchanged, so the
        // declaration stays truthful) and fall back to the streaming passthrough.
        sendHtmlHead()
        for (const buffered of htmlChunks) responseFlow.write(buffered)
        htmlChunks = null
        htmlBytes = 0
      }

      responseFlow.write(chunk)
    })
    upstreamRes.on('error', () => {
      if (!retireRequest()) return
      if (earlyStreamingResponse) {
        try {
          upstream.destroy()
        } catch {
          /* already gone */
        }
      }
      counters.failures += 1
      // A response that dies MID-BODY (RST after the headers) is the classic
      // half-open signature and arrives on the IncomingMessage, never on the
      // ClientRequest — without this arm, "answered headers then reset" could only
      // be found by the 45s idle window or the 60s heartbeat. A client abort also
      // lands here (our teardown destroys the upstream), so it is excluded.
      if (!controller.signal.aborted) deps.onUpstreamFailure?.()
      res.destroy()
    })
    upstreamRes.on('end', () => {
      if (!retireRequest()) return
      if (earlyStreamingResponse) {
        try {
          upstream.destroy()
        } catch {
          /* already gone */
        }
      }
      if (htmlChunks === null) {
        res.end()
        return
      }
      // The whole small document is buffered: hand it to the injector, then emit
      // final headers + body in one writeHead/end pair so the length matches.
      const buffered = htmlChunks
      htmlChunks = null
      const html = Buffer.concat(buffered, htmlBytes).toString('utf8')
      let injected: string | null = null
      if (injectHtmlDocument !== undefined) {
        try {
          injected = injectHtmlDocument(html)
        } catch (injectError) {
          // Fail-soft: an injector throwing must never break the request (this runs
          // inside an event listener); the original document is forwarded instead.
          logger.warn(`${deps.logPrefix}: html document injection failed: ${String(injectError)}`)
        }
      }
      if (injected !== null) {
        // The declaration is ASCII but the document may not be: use the byte length.
        if (Number.isFinite(declaredBytes)) responseHeaders['content-length'] = String(Buffer.byteLength(injected))
        sendHtmlHead()
        res.end(injected)
        return
      }
      sendHtmlHead()
      for (const bufferedChunk of buffered) res.write(bufferedChunk)
      res.end()
    })
  })

  if (requestHasBody) {
    transferBytes = body.length
    deps.onBodyTransfer?.(1, body.length)
  } else armHeadersTimeout()
  if (responseEnded) return

  dispatch(() => upload?.start())
}
