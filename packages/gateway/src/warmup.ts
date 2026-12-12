/**
 * Login-phase background pre-warm: the ONE pre-auth route that may touch the
 * managed dsh. The login page prefetches one REAL /plugins/... bundle URL per
 * discovered row so the post-login boot comes from the URL-keyed HTTP cache;
 * the capability therefore travels as a short-lived cookie, never in the URL.
 *
 * Discipline: a domain-separated HMAC capability cookie (not path-bound); the
 * shape allowlist of the two real bundle forms (other /plugins/** stays
 * authenticated); a per-client rate bucket; bounded concurrency/buffered bytes;
 * a kill switch; fail closed; upstream sees only the spawn-minted host cookie,
 * never user credentials.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { isServiceableLocalState } from '@dsh-chamber/control-plane'

/** The warm-up capability cookie name. */
export const WARMUP_COOKIE_NAME = 'dsh_gateway_warmup'

/** Cookie lifetime / Max-Age (seconds). Short by design: a stolen grant can only re-fetch public assets. */
export const WARMUP_COOKIE_TTL_SECONDS = 120

/** Cookie Path: the whole gateway origin; the route's shape allowlist is the actual boundary. */
export const WARMUP_COOKIE_PATH = '/'

/** Only this path prefix may ever be proxied pre-auth. */
export const WARMUP_ALLOWED_PATH_PREFIX = '/plugins/'

/** The two REAL bundle shapes this route may serve pre-auth: the combination request and a single-row client bundle. */
const WARMUP_COMBO_PATH_RE = /^\/plugins\/\?\?[^?#]*$/
const WARMUP_SINGLE_ROW_PATH_RE = /^\/plugins\/[^/]+\/client\.(?:js|css)$/

/** How long one SUCCESSFUL discovery result is reused (ms). */
export const WARMUP_DISCOVERY_CACHE_TTL_MS = 60_000

/** How long a FAILED discovery is remembered (ms). Short on purpose: a recovered
 *  dsh gets its links on a later render, while failures cannot re-probe per request. */
export const WARMUP_DISCOVERY_FAILURE_TTL_MS = 10_000

/** Hard ceiling on one index discovery read (ms); the page awaits it, so it is the page's worst-case added latency. */
export const WARMUP_DISCOVERY_TIMEOUT_MS = 500

/** Cap on one upstream bundle response (bytes): fits the ~4.35 MiB gzip combo and an identity retry, bounded against a bad upstream. */
export const MAX_WARMUP_RESPONSE_BYTES = 32 * 1024 * 1024

/** Aggregate budget: max in-flight warm-up upstream fetches. The browser opens
 *  ~6 per host, so 8 admits a real page while a replay burst is refused (503). */
export const MAX_WARMUP_CONCURRENT_FETCHES = 8

/** Aggregate budget: total bytes buffered across ALL in-flight warm-up fetches;
 *  over budget answers 503 warmup_capacity. Released on every settle. */
export const MAX_WARMUP_TOTAL_BUFFERED_BYTES = 64 * 1024 * 1024

/** Cap on discovered bundle URLs per login page, sized from the REAL roster (the
 *  index carries 59 distinct quoted /plugins/?? URLs, including manifest url fields). */
export const MAX_WARMUP_BUNDLE_URLS = 64

/** Cap on one index document parsed for bundle URLs (characters). */
export const MAX_WARMUP_INDEX_CHARS = 4 * 1024 * 1024

/** Cap on one warm-up route target / token subject (chars): far beyond real combo URLs and below Node's request-line budget. */
export const MAX_WARMUP_TARGET_CHARS = 8 * 1024

/** Cap on a presented cookie value before parsing; far above anything legitimately minted. */
export const MAX_WARMUP_COOKIE_CHARS = 256

/** Cap on the discovery cache entries (one per dsh port; bounded anyway). */
export const MAX_WARMUP_DISCOVERY_KEYS = 8

/** Per-client token bucket: the burst must exceed one page's own need (up to
 *  MAX_WARMUP_BUNDLE_URLS) or the page throttles itself; the sustained rate stays low. */
export const WARMUP_RATE_LIMIT_CAPACITY = 128
export const WARMUP_RATE_LIMIT_REFILL_PER_SECOND = 5
/** Cap on simultaneously tracked client buckets (the oldest is dropped at the cap). */
export const MAX_WARMUP_RATE_LIMIT_KEYS = 1024

/** Upstream request timeout (ms). */
export const WARMUP_UPSTREAM_TIMEOUT_MS = 30_000

/** Capacity-refusal code for the bounded aggregate budget. */
export const WARMUP_CAPACITY_CODE = 'warmup_capacity'

/** The only response headers that cross back to the pre-auth caller. */
export const WARMUP_PASSED_RESPONSE_HEADERS = [
  'content-type',
  'content-encoding',
  'cache-control',
  'vary',
  'content-length',
] as const

/** Domain label for the capability cookie grant: the signing key is derived from
 * the store's jwt secret through this label, so a grant and a session JWT can
 * never satisfy each other's verifier. */
const WARMUP_COOKIE_DOMAIN_LABEL = 'dsh-gateway/warmup-cookie/v1'

/** The cookie payload subject marker: a token blindly replayed as a cookie (or
 * the reverse) fails here before any cryptographic check could matter. */
const WARMUP_COOKIE_SUBJECT = 'warmup'

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

/** Derive one warm-up signing key for a domain label. */
function signingKey(secret: string, label: string): Buffer {
  return createHmac('sha256', secret).update(label, 'utf8').digest()
}

/** Mint base64url(payload) + '.' + base64url(mac) under one derived key. */
function mintWarmupPayload(key: Buffer, payload: string): string {
  const mac = createHmac('sha256', key).update(payload, 'utf8').digest()
  return Buffer.from(payload, 'utf8').toString('base64url') + '.' + mac.toString('base64url')
}

/** Verify one presented value under one derived key and return its payload or
 * null: strict structure (one dot, canonical base64url), constant-time MAC
 * compare, then expiry (exp inclusive). */
function openWarmupPayload(key: Buffer, token: string, nowSeconds: number, maxChars: number): string | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > maxChars) return null
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.') || dot === token.length - 1) return null
  const payloadPart = token.slice(0, dot)
  const macPart = token.slice(dot + 1)
  if (!BASE64URL_RE.test(payloadPart) || !BASE64URL_RE.test(macPart)) return null
  const payloadBytes = Buffer.from(payloadPart, 'base64url')
  const macBytes = Buffer.from(macPart, 'base64url')
  // Reject non-canonical encodings: Buffer.from is lenient about trailing bits.
  if (payloadBytes.toString('base64url') !== payloadPart) return null
  if (macBytes.toString('base64url') !== macPart) return null
  const payload = payloadBytes.toString('utf8')
  const sep = payload.indexOf('|')
  if (sep <= 0 || sep === payload.length - 1) return null
  const expRaw = payload.slice(0, sep)
  if (!/^\d{1,15}$/.test(expRaw)) return null
  const exp = Number(expRaw)
  if (!Number.isSafeInteger(exp)) return null
  const expected = createHmac('sha256', key).update(payload, 'utf8').digest()
  if (macBytes.length !== expected.length || !timingSafeEqual(macBytes, expected)) return null
  if (Math.floor(nowSeconds) > exp) return null
  return payload
}

/**
 * Mint the warm-up cookie value: HMAC over 'exp|warmup|<client address>' under
 * the distinct domain label. The payload carries NO path — one grant covers
 * every prefetched URL — so the path allowlist is the route's. A client
 * address, when given, binds the grant to the address that rendered the page.
 */
export function createWarmupCookie(secret: string, nowSeconds: number, clientAddress?: string): string {
  const exp = Math.floor(nowSeconds) + WARMUP_COOKIE_TTL_SECONDS
  const payload = exp + '|' + WARMUP_COOKIE_SUBJECT + '|' + (clientAddress ?? '')
  return mintWarmupPayload(signingKey(secret, WARMUP_COOKIE_DOMAIN_LABEL), payload)
}

/**
 * Verify one presented capability cookie. Structure, MAC, expiry and subject
 * come from the shared core; a grant bound to a client address only verifies
 * for that same non-empty address (an unbound grant verifies from anywhere).
 */
export function verifyWarmupCookie(secret: string, value: string, nowSeconds: number, clientAddress?: string): boolean {
  const payload = openWarmupPayload(
    signingKey(secret, WARMUP_COOKIE_DOMAIN_LABEL),
    value,
    nowSeconds,
    MAX_WARMUP_COOKIE_CHARS,
  )
  if (payload === null) return false
  const parts = payload.split('|')
  if (parts.length !== 3) return false
  if (parts[1] !== WARMUP_COOKIE_SUBJECT) return false
  const bound = parts[2]
  if (bound === '') return true
  return clientAddress !== undefined && clientAddress !== '' && clientAddress === bound
}

/** Build the full Set-Cookie header value for one minted grant. */
export function buildWarmupCookieHeader(value: string, secure: boolean): string {
  return (
    WARMUP_COOKIE_NAME +
    '=' +
    value +
    '; Path=' +
    WARMUP_COOKIE_PATH +
    '; Max-Age=' +
    WARMUP_COOKIE_TTL_SECONDS +
    '; HttpOnly; SameSite=Lax' +
    (secure ? '; Secure' : '')
  )
}

/** Read the warm-up cookie out of one Cookie header; exact name match, an empty
 * value is treated as absent. */
export function readWarmupCookie(cookieHeader: string | undefined): string | undefined {
  if (typeof cookieHeader !== 'string' || cookieHeader === '') return undefined
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== WARMUP_COOKIE_NAME) continue
    const value = part.slice(eq + 1).trim()
    return value === '' ? undefined : value
  }
  return undefined
}

/** A managed dsh port is 1..65535; an out-of-range value must fail closed BEFORE
 * any loopback URL or request is built. */
export function isValidDshPort(port: number | null | undefined): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
}

/**
 * The pre-auth path allowlist: target under /plugins/, none of the rejected
 * byte/segment forms (backslash, '//', ANY percent-encoding, whitespace/control,
 * fragment, dot segment, over-length), ONE of the two real bundle shapes, and an
 * unchanged round-trip through the URL parser.
 */
export function isWarmupPathAllowed(pathAndQuery: string): boolean {
  if (typeof pathAndQuery !== 'string' || pathAndQuery.length === 0 || pathAndQuery.length > MAX_WARMUP_TARGET_CHARS)
    return false
  if (!pathAndQuery.startsWith(WARMUP_ALLOWED_PATH_PREFIX)) return false
  if (pathAndQuery.includes('\\')) return false
  if (pathAndQuery.includes('//')) return false
  if (pathAndQuery.includes('%')) return false
  if (pathAndQuery.includes('#')) return false
  if (/[\u0000-\u0020\u007f]/.test(pathAndQuery)) return false
  const queryAt = pathAndQuery.indexOf('?')
  const path = queryAt === -1 ? pathAndQuery : pathAndQuery.slice(0, queryAt)
  for (const segment of path.split('/')) {
    if (segment === '.' || segment === '..') return false
  }
  // The single-row shape is judged on the PATH only: a `[^/]+` match against
  // the raw target could swallow a '?' and let a caller probe arbitrary
  // one-segment /plugins paths (upstream 404) instead of this gateway's 401.
  // A query is a COMBO-only form; the combination request keeps its query.
  if (WARMUP_COMBO_PATH_RE.test(pathAndQuery)) {
    // combination request: `/plugins/??<rows>` (+ the rev query)
  } else if (queryAt === -1 && WARMUP_SINGLE_ROW_PATH_RE.test(path)) {
    // single-row bundle: path-only, no query
  } else {
    return false
  }
  try {
    const parsed = new URL(pathAndQuery, 'http://warmup.invalid')
    if (parsed.origin !== 'http://warmup.invalid') return false
    if (parsed.hash !== '') return false
    // A string the parser normalizes (dot segments, encoded slashes) is not the
    // target it appears to be: refuse rather than forward a reinterpreted path.
    if (parsed.pathname + parsed.search !== pathAndQuery) return false
    if (!parsed.pathname.startsWith(WARMUP_ALLOWED_PATH_PREFIX)) return false
  } catch {
    return false
  }
  return true
}

/** Decode the HTML entities an attribute can carry around '&' before the URL is
 * used as a real URL. */
function decodeHtmlAmpersands(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&#38;/g, '&')
    .replace(/&#x26;/gi, '&')
}

/** Attribute-value form of a bundle URL: the match starts at the opening
 *  quote, so the text before it ends with src= / href=. */
const WARMUP_ATTRIBUTE_FORM_TAIL = /(?:src|href)\s*=\s*$/

/** The two real roster shapes, as they appear quoted in the managed index. */
const WARMUP_BUNDLE_URL_RE = /["'](\/plugins\/(?:\?\?[^"'\s<>\\]*|[^/?#"'\s<>\\]+\/client\.(?:js|css)))["']/g

/**
 * Extract the real bundle URLs from the managed index, allowlist-filtered and
 * deduplicated, capped at MAX_WARMUP_BUNDLE_URLS.
 *
 * ORDER IS THE POINT: the URLs the document itself loads (<script src> /
 * <link href>) come FIRST, then the inline boot manifest's quoted urls — a
 * document-order pass can spend the cap on manifest rows and drop the combo.
 */
export function extractWarmupBundleUrls(html: string): string[] {
  if (typeof html !== 'string' || html.length === 0) return []
  const attributeForm: string[] = []
  const manifestForm: string[] = []
  const seen = new Set<string>()
  const pattern = new RegExp(WARMUP_BUNDLE_URL_RE.source, 'g')
  for (const match of html.matchAll(pattern)) {
    const url = decodeHtmlAmpersands(match[1])
    if (!isWarmupPathAllowed(url) || seen.has(url)) continue
    seen.add(url)
    const at = match.index ?? 0
    const before = html.slice(Math.max(0, at - 120), at)
    if (WARMUP_ATTRIBUTE_FORM_TAIL.test(before)) attributeForm.push(url)
    else manifestForm.push(url)
  }
  return [...attributeForm, ...manifestForm].slice(0, MAX_WARMUP_BUNDLE_URLS)
}

/** Bounded per-key token bucket (documented in WARMUP_RATE_LIMIT_*). */
export interface WarmupRateLimiter {
  /** Consume one token for key; false = over budget (caller answers 429). */
  consume(key: string, nowMs: number): boolean
}

export function createWarmupRateLimiter(
  options: {
    capacity?: number
    refillPerSecond?: number
    maxKeys?: number
  } = {},
): WarmupRateLimiter {
  const capacity = options.capacity ?? WARMUP_RATE_LIMIT_CAPACITY
  const refillPerSecond = options.refillPerSecond ?? WARMUP_RATE_LIMIT_REFILL_PER_SECOND
  const maxKeys = options.maxKeys ?? MAX_WARMUP_RATE_LIMIT_KEYS
  const buckets = new Map<string, { tokens: number; updatedAt: number }>()
  return {
    consume(key: string, nowMs: number): boolean {
      let bucket = buckets.get(key)
      if (bucket === undefined) {
        if (buckets.size >= maxKeys) {
          const oldest = buckets.keys().next().value
          if (oldest !== undefined) buckets.delete(oldest)
        }
        bucket = { tokens: capacity, updatedAt: nowMs }
        buckets.set(key, bucket)
      }
      const elapsedSec = Math.max(0, (nowMs - bucket.updatedAt) / 1000)
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSec * refillPerSecond)
      bucket.updatedAt = nowMs
      if (bucket.tokens < 1) return false
      bucket.tokens -= 1
      return true
    },
  }
}

/** Merge the whitelisted upstream Vary with any Vary already on the response:
 * writeHead must never clobber a policy header, so the merge is comma-joined,
 * order-preserving and case-insensitively deduplicated. */
export function mergeVary(existing: unknown, upstream: string | undefined): string | undefined {
  const parts: string[] = []
  const push = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) push(entry)
      return
    }
    const text = typeof value === 'number' ? String(value) : value
    if (typeof text !== 'string') return
    for (const part of text.split(',')) {
      const token = part.trim()
      if (token === '') continue
      if (parts.some(seen => seen.toLowerCase() === token.toLowerCase())) continue
      parts.push(token)
    }
  }
  push(existing)
  push(upstream)
  return parts.length === 0 ? undefined : parts.join(', ')
}

/** Minimal structural request surface the route drives (dispatch adapts the real IncomingMessage). */
export interface WarmupHttpRequest {
  method?: string
  /** RAW origin-form target, forwarded byte-for-byte: never the parsed URL, so a dot segment cannot be normalized first. */
  url?: string
  headers: Record<string, string | string[] | undefined>
  socket?: { remoteAddress?: string } | null
}

export interface WarmupHttpResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown
  end(chunk?: unknown): unknown
  /** Present on the real ServerResponse: used to merge an already-set Vary instead of overwriting it. */
  getHeader?(name: string): unknown
}

/** Route outcome. 'rejected' carries the machine code dispatch audits (never the
 * token/cookie value or URL); 'unclaimed' = not this route's to answer, so the
 * auth gate below owns the verdict. */
export type WarmupHandleOutcome = { kind: 'proxied' } | { kind: 'rejected'; code: string } | { kind: 'unclaimed' }

/** Links() result: the REAL bundle URLs to prefetch plus, when any was discovered, the grant Set-Cookie. */
export interface WarmupLinks {
  urls: string[]
  cookie?: string
}

export interface WarmupLinkOptions {
  /** Boundary-derived client address to bind the grant to (optional). */
  clientAddress?: string
  /** Secure request => Secure cookie attribute. */
  secure?: boolean
}

export interface WarmupDeps {
  /** Kill switch (config.warmup; default ON). */
  enabled: boolean
  /** The managed local dsh port; null = not ready. */
  getLocalDshPort(): number | null
  getLocalState(): string
  /** Activation-aware exposure gate (defaults open). */
  canExposeLocal?: () => boolean
  /** The store's jwt secret (the same source auth.ts reads). */
  getSecret(): string
  logger: { warn(message: string): void }
  /** Spawn-minted browser-auth cookie for one managed loopback port: an internal
   *  host credential, never a user credential and never returned to the client. */
  getAuthCookie?: (port: number) => string | undefined
  /** Discovery seam; defaults to a loopback GET / with the spawn-minted cookie. */
  fetchIndex?: (url: string, signal: AbortSignal, authCookie: string | undefined) => Promise<string>
  /** Clock seam; defaults to Date.now. */
  now?: () => number
  /** Bounded aggregate budget seam; production constants by default. */
  budget?: {
    maxConcurrentFetches?: number
    maxTotalBufferedBytes?: number
  }
}

export interface WarmupController {
  /** The login page's bundle URLs and grant Set-Cookie; empty when the switch is
   *  off, the dsh is not ready or discovery found nothing. Never throws. */
  links(options?: WarmupLinkOptions): Promise<WarmupLinks>
  /** Claim the route: 'proxied', 'rejected' (405/429 — dispatch audits the code)
   *  or 'unclaimed' (switch off, wrong shape, no valid capability cookie). */
  handle(
    req: WarmupHttpRequest,
    res: WarmupHttpResponse,
    url: URL,
    clientAddress?: string,
  ): Promise<WarmupHandleOutcome>
}

/** Default discovery read: loopback index with the spawn-minted cookie; redirects refused, bounded body. */
async function fetchIndexDocument(url: string, signal: AbortSignal, authCookie: string | undefined): Promise<string> {
  const headers: Record<string, string> = { accept: 'text/html' }
  if (authCookie !== undefined && authCookie !== '') headers.cookie = authCookie
  const response = await fetch(url, { method: 'GET', redirect: 'manual', signal, headers })
  if (!response.ok) throw new Error('HTTP ' + response.status)
  if (response.body === null) return ''
  // `response.text()` would read the WHOLE body before the cap is checked;
  // cancel as soon as the cap is crossed, so the cost is one chunk over it.
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done === true) break
      text += decoder.decode(value, { stream: true })
      if (text.length > MAX_WARMUP_INDEX_CHARS) throw new Error('index document too large')
    }
    text += decoder.decode()
  } finally {
    // Releases the socket on every path (over-cap throw included).
    reader.cancel().catch(() => {})
  }
  return text
}

function writeJson(
  res: WarmupHttpResponse,
  status: number,
  body: Record<string, string>,
  extra?: Record<string, string>,
): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra })
  res.end(JSON.stringify(body))
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name]
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
}

export function createWarmupController(deps: WarmupDeps): WarmupController {
  /** Clock seam in MILLISECONDS; tokens/TTLs are epoch SECONDS, hence nowSeconds(). */
  const now = deps.now ?? Date.now
  const nowSeconds = (): number => Math.floor(now() / 1000)
  const limiter = createWarmupRateLimiter()
  const maxConcurrentFetches = deps.budget?.maxConcurrentFetches ?? MAX_WARMUP_CONCURRENT_FETCHES
  const maxTotalBufferedBytes = deps.budget?.maxTotalBufferedBytes ?? MAX_WARMUP_TOTAL_BUFFERED_BYTES
  /** per-dsh-port discovery result: urls (empty on failure) + fetch time. */
  const discoveryCache = new Map<number, { urls: string[]; at: number; ok: boolean }>()
  /** In-flight discovery per dsh port: without single-flight, N concurrent
   *  renders issue N
   *  concurrent loopback index fetches against the managed dsh (measured 100
   *  on one socket); concurrent callers share ONE fetch, so the map size bounds it. */
  const discoveryInflight = new Map<number, Promise<string[]>>()
  /** Bounded aggregate budget state (concurrency + buffered bytes). */
  let activeFetches = 0
  let bufferedBytes = 0

  function readyPort(): number | null {
    const port = deps.getLocalDshPort()
    // `degraded` still serves (design 02 §3.5); the prefetch is an optimization,
    // so a failed probe should not discard a still-serving host's warm cache.
    if (!isServiceableLocalState(deps.getLocalState())) return null
    if (!isValidDshPort(port)) return null
    if (!(deps.canExposeLocal?.() ?? true)) return null
    return port
  }

  function authCookieFor(port: number): string | undefined {
    try {
      const cookie = deps.getAuthCookie?.(port)
      return cookie === undefined || cookie === '' ? undefined : cookie
    } catch (error) {
      deps.logger.warn(
        'gateway warmup: browser-auth cookie unavailable (' + (error instanceof Error ? error.name : 'unknown') + ')',
      )
      return undefined
    }
  }

  async function discover(port: number): Promise<string[]> {
    const at = now()
    const cached = discoveryCache.get(port)
    if (cached !== undefined) {
      const ttl = cached.ok ? WARMUP_DISCOVERY_CACHE_TTL_MS : WARMUP_DISCOVERY_FAILURE_TTL_MS
      if (at - cached.at < ttl) return cached.urls
    }
    const inflight = discoveryInflight.get(port)
    if (inflight !== undefined) return inflight
    // Past the aggregate cap: render without links (fail-soft, never a queue).
    if (discoveryInflight.size >= maxConcurrentFetches) return cached?.urls ?? []
    const pending = (async (): Promise<string[]> => {
      let urls: string[] = []
      let ok = true
      try {
        const authCookie = authCookieFor(port)
        const html = await (deps.fetchIndex ?? fetchIndexDocument)(
          'http://127.0.0.1:' + port + '/',
          AbortSignal.timeout(WARMUP_DISCOVERY_TIMEOUT_MS),
          authCookie,
        )
        urls = extractWarmupBundleUrls(html)
      } catch (error) {
        // Fail soft: no warm-up is a performance loss, never an error surface
        // on the login page. The error name only — no response body, no secret.
        const name = error instanceof Error ? error.name : 'unknown'
        deps.logger.warn('gateway warmup: bundle discovery failed on port ' + port + ' (' + name + ')')
        urls = []
        ok = false
      }
      if (discoveryCache.size >= MAX_WARMUP_DISCOVERY_KEYS && !discoveryCache.has(port)) {
        const oldest = discoveryCache.keys().next().value
        if (oldest !== undefined) discoveryCache.delete(oldest)
      }
      discoveryCache.set(port, { urls, at, ok })
      return urls
    })()
    discoveryInflight.set(port, pending)
    try {
      return await pending
    } finally {
      discoveryInflight.delete(port)
    }
  }

  /** Forward one allowlisted bundle request to the managed dsh. Buffered (per
   *  response cap AND global byte budget); headers are written only once the
   *  upstream ended, so a failure can still answer 502; the slot is held whole. */
  function proxyBundle(res: WarmupHttpResponse, req: WarmupHttpRequest, port: number, target: string): Promise<void> {
    return new Promise<void>(resolve => {
      let settled = false
      let held = 0
      activeFetches += 1
      const settle = (): void => {
        if (settled) return
        settled = true
        activeFetches -= 1
        bufferedBytes -= held
        held = 0
        resolve()
      }
      const failUpstream = (): void => {
        if (settled) return
        try {
          writeJson(res, 502, { error: 'upstream_failed', code: 'upstream_failed' })
        } catch (error) {
          deps.logger.warn(
            'gateway warmup: failure response write failed (' + (error instanceof Error ? error.name : 'unknown') + ')',
          )
        }
        settle()
      }
      const failCapacity = (): void => {
        if (settled) return
        try {
          writeJson(res, 503, { error: 'warm-up capacity exhausted', code: WARMUP_CAPACITY_CODE })
        } catch (error) {
          deps.logger.warn(
            'gateway warmup: capacity response write failed (' +
              (error instanceof Error ? error.name : 'unknown') +
              ')',
          )
        }
        settle()
      }
      const headers: Record<string, string> = {}
      const acceptEncoding = headerValue(req.headers, 'accept-encoding')
      if (acceptEncoding !== undefined && acceptEncoding !== '') headers['accept-encoding'] = acceptEncoding
      // The spawn-minted cookie is an INTERNAL host credential (not a user
      // credential): the caller's own Cookie/Authorization never crosses.
      const authCookie = authCookieFor(port)
      if (authCookie !== undefined) headers.cookie = authCookie
      let upstream: ReturnType<typeof httpRequest>
      try {
        upstream = httpRequest(
          {
            host: '127.0.0.1',
            port,
            method: req.method === 'HEAD' ? 'HEAD' : 'GET',
            path: target,
            headers,
          },
          upstreamRes => {
            const chunks: Buffer[] = []
            let total = 0
            upstreamRes.on('data', (chunk: Buffer) => {
              if (settled) return
              total += chunk.length
              if (total > MAX_WARMUP_RESPONSE_BYTES) {
                upstreamRes.destroy()
                failUpstream()
                return
              }
              if (bufferedBytes + chunk.length > maxTotalBufferedBytes) {
                upstreamRes.destroy()
                failCapacity()
                return
              }
              bufferedBytes += chunk.length
              held += chunk.length
              chunks.push(chunk)
            })
            upstreamRes.on('error', failUpstream)
            upstreamRes.on('end', () => {
              if (settled) return
              const out: Record<string, string> = {}
              for (const name of WARMUP_PASSED_RESPONSE_HEADERS) {
                // `unknown`, not the declared union: TS narrows a
                // string|string[]|undefined through Array.isArray to never here.
                const raw: unknown = upstreamRes.headers[name]
                const value = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.join(', ') : undefined
                if (value === undefined) continue
                if (name === 'vary') {
                  const merged = mergeVary(res.getHeader?.('vary'), value)
                  if (merged !== undefined) out.vary = merged
                  continue
                }
                out[name] = value
              }
              try {
                res.writeHead(upstreamRes.statusCode ?? 502, out)
                res.end(Buffer.concat(chunks))
              } catch (error) {
                deps.logger.warn(
                  'gateway warmup: response write failed (' + (error instanceof Error ? error.name : 'unknown') + ')',
                )
              } finally {
                settle()
              }
            })
          },
        )
      } catch (error) {
        deps.logger.warn(
          'gateway warmup: upstream request setup failed (' + (error instanceof Error ? error.name : 'unknown') + ')',
        )
        failUpstream()
        return
      }
      upstream.on('error', failUpstream)
      upstream.setTimeout(WARMUP_UPSTREAM_TIMEOUT_MS, () => {
        upstream.destroy(new Error('warm-up upstream timeout'))
      })
      upstream.end()
    })
  }

  return {
    async links(options: WarmupLinkOptions = {}): Promise<WarmupLinks> {
      if (!deps.enabled) return { urls: [] }
      const port = readyPort()
      if (port === null) return { urls: [] }
      let secret: string
      try {
        secret = deps.getSecret()
      } catch (error) {
        deps.logger.warn(
          'gateway warmup: session secret unavailable (' + (error instanceof Error ? error.name : 'unknown') + ')',
        )
        return { urls: [] }
      }
      try {
        const discovered = await discover(port)
        if (discovered.length === 0) return { urls: [] }
        const grant = createWarmupCookie(secret, nowSeconds(), options.clientAddress)
        return { urls: discovered, cookie: buildWarmupCookieHeader(grant, options.secure === true) }
      } catch (error) {
        // Discovery failures are owned by discover() above; this outer arm is
        // reachable only from the grant mint. It stays as the login-page
        // fail-soft guard: the login page must never fail because of warm-up.
        deps.logger.warn(
          'gateway warmup: link build failed (' + (error instanceof Error ? error.name : 'unknown') + ')',
        )
        return { urls: [] }
      }
    },

    async handle(
      req: WarmupHttpRequest,
      res: WarmupHttpResponse,
      url: URL,
      clientAddress?: string,
    ): Promise<WarmupHandleOutcome> {
      if (!deps.enabled) return { kind: 'unclaimed' }
      // The RAW target when provided: a dot-segment target must not be
      // normalized into the allowlist before it is checked.
      const rawTarget = typeof req.url === 'string' && req.url !== '' ? req.url : url.pathname + url.search
      if (!isWarmupPathAllowed(rawTarget)) return { kind: 'unclaimed' }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET, HEAD' })
        return { kind: 'rejected', code: 'method_not_allowed' }
      }
      // The boundary-derived client address, falling back to the socket peer:
      // the rate bucket and cookie binding must agree with dispatch's decision.
      const requestClient =
        clientAddress !== undefined && clientAddress !== '' ? clientAddress : (req.socket?.remoteAddress ?? '')
      // CAPABILITY FIRST: spending the bucket before checking the cookie would
      // let a caller WITHOUT a grant drain it and 429 a legitimately logged-in
      // NAT client on this pre-auth leg, before the auth gate's verdict or its
      // audit. Absent/stale/tampered/foreign cookie ⇒ unclaimed, so the route
      // may not answer at all.
      const presented = readWarmupCookie(headerValue(req.headers, 'cookie'))
      if (presented === undefined) return { kind: 'unclaimed' }
      let granted = false
      // Only a PRESENTED capability pays for the HMAC (≤256 bytes).
      try {
        granted = verifyWarmupCookie(deps.getSecret(), presented, nowSeconds(), requestClient)
      } catch (error) {
        deps.logger.warn(
          'gateway warmup: cookie verification unavailable (' + (error instanceof Error ? error.name : 'unknown') + ')',
        )
        granted = false
      }
      if (!granted) return { kind: 'unclaimed' }
      // A verified capability still pays the sustained bucket: the abuse bound, not an auth verdict.
      if (!limiter.consume(requestClient, now())) {
        // Documented refusal: 429 warmup_rate_limited.
        writeJson(res, 429, { error: 'too many warm-up requests', code: 'warmup_rate_limited' }, { 'retry-after': '1' })
        return { kind: 'rejected', code: 'warmup_rate_limited' }
      }
      const port = readyPort()
      if (port === null) {
        writeJson(res, 503, { error: 'instance_unavailable', code: 'instance_unavailable' })
        return { kind: 'proxied' }
      }
      if (activeFetches >= maxConcurrentFetches) {
        writeJson(res, 503, { error: 'warm-up capacity exhausted', code: WARMUP_CAPACITY_CODE })
        return { kind: 'proxied' }
      }
      await proxyBundle(res, req, port, rawTarget)
      return { kind: 'proxied' }
    },
  }
}
