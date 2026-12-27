/** Shared forwarding surfaces. The control plane and gateway provide the
 * same ports to the HTTP, upload, flow-control and WebSocket implementations. */
import type { Agent as HttpAgent } from 'node:http'
import type { Agent as HttpsAgent } from 'node:https'

/**
 * One owner's keep-alive pool for non-pinned upstreams. The pinned HTTPS path
 * must stay agent:false until a per-socket pin gate is proven.
 *
 * The pool is PER OWNER on purpose: a single process-wide agent kept the pooled
 * sockets of every replaced tunnel alive forever (each reconnect binds a new
 * loopback port, so the old pool entries can never be reused) and could hand a
 * half-open socket to the next incarnation. An instance proxy owns one per
 * connection and destroys it exactly where that connection's in-flight traffic
 * is revoked; the gateway owns one for its lifetime.
 */
export interface ProxyAgentPair {
  readonly http: HttpAgent
  readonly https: HttpsAgent
  /** Destroy every socket of this pool (free and in flight). */
  destroy(): void
}

/** One established WS splice. `ownerId` is set by the multi-transport instance
 * proxy so revoking a transport also revokes streams authenticated with it. */
export interface ProxyLiveStream {
  close(): void
  ownerId?: string
}

/** The minimal request surface the proxy reads (node:http + test doubles). */
export interface ProxyRequest {
  url?: string
  method?: string
  headers: Record<string, string | string[] | undefined>
  on(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
  [Symbol.asyncIterator](): AsyncIterableIterator<Buffer>
  /** STREAMING body surface (a node IncomingMessage has all of it). Only the
   *  streaming path reads these: `pipe` is how a streamable request is detected,
   *  `pause`/`resume` keep the client leg silent until the upstream peer is
   *  proven (SPKI pin), `destroy` releases a client that is still uploading
   *  after the classified error answer, `unpipe` ends the splice on teardown. */
  pause?(): unknown
  resume?(): unknown
  destroy?(error?: Error): unknown
  unpipe?(destination?: unknown): unknown
  /** Readable.pipe returns its DESTINATION, which is what chains here. */
  pipe?<T>(destination: T, options?: { end?: boolean }): T
}

/** The minimal response surface the proxy writes. */
export interface ProxyResponse {
  writeHead(statusCode: number, headers?: Record<string, string | number | string[] | undefined>): unknown
  end(payload?: unknown): unknown
  write(chunk: unknown): boolean
  on(event: string, listener: (...args: any[]) => void): unknown
  once(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
  setHeader(name: string, value: unknown): unknown
  destroy(): unknown
  headersSent: boolean
  /** The per-request CORS headers set by the api layer (spread into every response). */
  _corsHeaders?: Record<string, string>
}

/** The injectable outbound request factory (defaults to node:http request). */
export type HttpRequestFactory = typeof import('node:http').request

/** Shared numeric gauges mutated by the forward functions and read by the owner. */
export interface ProxyForwardCounters {
  requests: number
  failures: number
  activeStreams: number
  /** Bytes currently reserved against the process-wide request-body budget. */
  bufferedRequestBytes: number
  /** Requests that took the long-RPC window (liveness probe for the exemption list). */
  longRpcRequests: number
  /** Long-RPC requests that hit the insurance fuse (explicit 504 + abort). */
  longRpcTimeouts: number
}

/** Config + shared state the forward functions need (all resolved by the owner). */
export interface ProxyForwardDeps {
  /** Log label: the /api/i/<id> id, or a fixed gateway label. */
  id: string
  /** Log-line prefix (instance-proxy vs gateway-proxy). */
  logPrefix: string
  httpRequest?: HttpRequestFactory
  /** Upstream timeout in ms (default UPSTREAM_TIMEOUT_MS). */
  upstreamTimeoutMs: number
  /** Optional SSE downlink idle window; 0/undefined = off (long-lived events may
   *  legitimately stay silent). When set, a silent SSE body is torn down and
   *  reported to the failure-driven probe. */
  sseIdleTimeoutMs?: number
  /** Request-body transfer idle budget (default UPLOAD_IDLE_TIMEOUT_MS). */
  uploadIdleTimeoutMs?: number
  /** Minimum throughput used to derive the total upload budget (default 128KiB/s). */
  uploadMinBytesPerSec?: number
  /** Hard cap on the total upload budget (default 30min). */
  uploadMaxBudgetMs?: number
  /** Upstream idle window for long-RPC paths. */
  longRpcUpstreamTimeoutMs?: number
  /** Long-RPC paths selecting the exemption (default LONG_RPC_PATHS; `[]` disables it). */
  longRpcPaths?: readonly string[]
  clientBodyIdleTimeoutMs: number
  wsPingIntervalMs: number
  wsPingMissesBeforeTeardown: number
  /**
   * Optional OS-level TCP keepalive for the UPSTREAM leg of a spliced
   * WebSocket, armed before the splice. Only a direct-http target enables it:
   * ssh-tunneled targets have ssh keepalive and local legs are loopback, but a
   * direct http(s) target would otherwise freeze silently on an idle half-open
   * connection (NAT/proxy GC) with no 'error'/'close'. instance-proxy passes it
   * for any NON-loopback resolved target; `undefined` keeps the no-heartbeat
   * design untouched.
   */
  readonly tcpKeepAliveMs?: number
  /**
   * Keep-alive pool for non-pinned upstreams (see `createProxyAgentPair`).
   * `undefined` keeps the old one-shot behavior (a fresh TCP connection per
   * request) — a caller that wants reuse must own the pool's lifetime.
   */
  readonly agents?: ProxyAgentPair
  /** Cancel when the HTTP request's transport registration is withdrawn. */
  readonly transportSignal?: AbortSignal
  /**
   * Upload presence: +1 when dispatch starts, -1 when response headers arrive
   * or the request ends. Long RPCs release it at the end of the local write.
   * The instance proxy turns it into the "our own bulk upload owns the tunnel"
   * fact: a probe timeout inside that window is congestion, not link death
   * (design 27 §3.2).
   */
  readonly onBodyTransfer?: (delta: 1 | -1, bytes: number) => void
  /**
   * Stream a request body to the upstream when the client DECLARES a
   * Content-Length above `streamThresholdBytes` (plan P1-1, design 27 §3.4
   * "streaming"). Default false, so every owner that has not opted in keeps the
   * P0-1 buffered path byte for byte; `instance-proxy` enables it in production
   * (with the `DSH_CHAMBER_PROXY_STREAM_BODY=0` opt-out) and the gateway's
   * single-target proxy does not.
   */
  readonly streamRequestBody?: boolean
  /** Declared length above which the body streams instead of buffering
   *  (default STREAM_REQUEST_BODY_THRESHOLD_BYTES = 8MiB). Test seam only. */
  readonly streamThresholdBytes?: number
  /** Whole-transfer budget override for the streaming path (test seam; default
   *  proxyInboundBudgetMs(declared)). */
  readonly streamBudgetMs?: number
  /**
   * A TRANSPORT-level upstream failure: a socket error, a timeout without an
   * answer, a WebSocket handshake that never completed, or a response body that
   * stopped flowing after the headers. Every one of them is fresh evidence that
   * the link may be half-open, so the owner can force one identity re-probe
   * instead of waiting for the next 60s heartbeat (design 27 §3.2).
   * Never called for a COMPLETED HTTP answer (any status) and never for a client
   * abort: those say something about the request, not about the link.
   */
  readonly onUpstreamFailure?: () => void
  /**
   * Bytes of a RESPONSE body that reached the client (HTTP chunk or WS downstream
   * frame). The owner keeps the link "busy" while our own downlink is flowing: a
   * 20MB download saturates the tunnel exactly like a bulk upload, and a probe
   * timeout in that window is queueing, not death (design 27 §6.16).
   */
  readonly onResponseProgress?: (bytes: number) => void
  maxBufferedRequestBytes: number
  /**
   * Browser-visible prefix for an attached instance: same-origin upstream
   * redirects are rewritten through it so `Location: /login` cannot escape
   * `/api/i/<id>`. `''` is valid for the root-mounted gateway (strip the target
   * origin, keep the path verbatim); `undefined` (no rewriting) is the
   * passthrough default for owners without a mounted prefix.
   */
  responseBasePath?: string
  /**
   * Optional HTML-document trust injector: when set, an unencoded `text/html`
   * response no larger than MAX_HTML_INJECTION_BYTES is buffered whole and
   * rewritten through this seam — the gateway uses it to declare the proxied
   * official frontend host-owned. Return the replacement document, or null to
   * forward untouched; `undefined` keeps the plain byte-for-byte passthrough.
   */
  readonly injectHtmlDocument?: (html: string) => string | null
  /**
   * Optional upstream-response header seam: called exactly once per upstream
   * HTTP response (SSE included), after the whitelist and Location rewrite
   * assembled the browser-facing map and before writeHead. It lets an owner add
   * representation metadata the upstream omitted (the gateway gives
   * content-addressed `/assets/<name>-<hash>.<ext>` responses an immutable
   * Cache-Control). Contract: `pathname` is the RESOLVED target pathname,
   * `headers` the mutable whitelisted map — mutate in place, return ignored.
   * Framing stays the proxy's and is ENFORCED: the map is re-filtered against
   * RESPONSE_HEADER_WHITELIST after the callback (so content-length and
   * transfer-encoding never reach the wire) and content-length is re-derived
   * from the upstream declaration; a throwing callback is fail-soft (logged).
   */
  readonly onUpstreamResponseHeaders?: (
    pathname: string,
    status: number,
    headers: Record<string, string | string[]>,
  ) => void
  /**
   * Live spliced WS streams (downstream + upstream legs), shared so stop() can
   * force-close them: an upgraded socket leaves the HTTP server's tracking, so a
   * lingering half-open downlink would hang server.close() forever.
   */
  liveStreams: Set<ProxyLiveStream>
  /** Optional transport registry key owning this request/stream. */
  streamOwner?: string
  /**
   * One spliced WS stream ended. Carries the RFC 6455 close codes observed on
   * each leg (absent when that leg never sent a complete close frame) so owners
   * can attribute a churn without parsing log text.
   */
  readonly onWsClosed?: (event: ProxyWsClosedEvent) => void
}

export interface ProxyWsClosedEvent {
  readonly cause: string
  readonly lifetimeMs: number
  readonly downstreamCode?: number
  readonly upstreamCode?: number
}
