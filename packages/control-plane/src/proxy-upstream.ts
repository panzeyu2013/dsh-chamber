import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import type { Logger } from './types.ts'
import { attachSpkiPinVerifier } from './spki-pin.ts'
import type { ProxyForwardDeps, ProxyRequest, ProxyForwardCounters, ProxyAgentPair } from './proxy-forward-contract.ts'

export function createProxyAgentPair(): ProxyAgentPair {
  // Sized to one owner's HTTP + WS concurrency (64 + 64); idle reuse is capped
  // separately so a burst of finished requests cannot pin the whole budget.
  const http = new HttpAgent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, keepAliveMsecs: 15_000 })
  const https = new HttpsAgent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 32, keepAliveMsecs: 15_000 })
  return {
    http,
    https,
    destroy(): void {
      http.destroy()
      https.destroy()
    },
  }
}

/** The request options selecting the right pool (or a fresh connection). */
function upstreamAgentOption(
  deps: Pick<ProxyForwardDeps, 'agents' | 'httpRequest'>,
  target: URL,
  pinned: boolean,
): { agent: HttpAgent | HttpsAgent | false; rejectUnauthorized?: false } {
  if (pinned) return { rejectUnauthorized: false, agent: false }
  const pool = deps.agents
  if (pool === undefined) return { agent: false }
  return { agent: target.protocol === 'https:' ? pool.https : pool.http }
}

/** Browser headers are filtered per protocol. Both paths bind Host and any
 * supplied Origin to the same authority and only then add owner credentials. */
export function requestHeaders(
  req: ProxyRequest,
  target: URL,
  authority: string | undefined,
  extraHeaders: Record<string, string> | undefined,
  accept: (name: string) => boolean,
) {
  const effectiveHost = authority ?? target.host
  const headers: Record<string, string> = { host: effectiveHost }
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase()
    if (!accept(lower) || value === undefined) continue
    if (lower === 'origin') {
      headers[name] = `${target.protocol}//${effectiveHost}`
      continue
    }
    headers[name] = Array.isArray(value) ? value.join(', ') : value
  }
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      const lower = name.toLowerCase()
      if (lower !== 'authorization' && lower !== 'cookie') continue
      headers[lower] = value
    }
  }

  return headers
}

interface RequestOptions {
  method: string
  headers: Record<string, string>
  signal: AbortSignal
  socketPath?: string
  tls?: { spkiPin?: string }
}

/** Both ordinary and upgrade requests go through the same pinned dispatch.
 * Call dispatch only after the caller's error and cancellation handlers exist. */
export function openUpstream(
  target: URL,
  deps: Pick<ProxyForwardDeps, 'agents' | 'httpRequest'>,
  { method, headers, signal, socketPath, tls }: RequestOptions,
) {
  const request = deps.httpRequest ?? (target.protocol === 'https:' ? httpsRequest : httpRequest)
  // A pinned gateway target opens a FRESH https connection with the pin as its
  // trust anchor (rejectUnauthorized: false — the internal-CA case; the pin alone
  // decides trust). http targets never pin (registerTransport refuses http+pin).
  const tlsSpkiPin = target.protocol === 'https:' ? tls?.spkiPin : undefined

  const upstream = request(target, {
    method,
    headers,
    signal,
    ...(socketPath === undefined ? {} : { socketPath }),
    ...upstreamAgentOption(deps, target, tlsSpkiPin !== undefined),
  })
  function dispatch(send: () => void) {
    let sent = false
    const run = () => {
      if (sent || signal.aborted || upstream.destroyed) return
      sent = true
      try {
        send()
      } catch (error) {
        // secureConnect runs outside the request setup stack.
        upstream.destroy(error instanceof Error ? error : new Error(String(error)))
      }
    }
    if (tlsSpkiPin === undefined) run()
    else attachSpkiPinVerifier(upstream, tlsSpkiPin, run)
  }
  return { upstream, dispatch }
}

/** Header and handshake deadline. Body progress owns a separate idle clock. */
export function armUpstreamTimeout(
  deps: Pick<ProxyForwardDeps, 'id' | 'logPrefix' | 'upstreamTimeoutMs'>,
  counters: ProxyForwardCounters,
  logger: Logger,
  onTimeout: () => void,
): NodeJS.Timeout {
  const { id, logPrefix, upstreamTimeoutMs } = deps
  return setTimeout(() => {
    counters.failures += 1
    logger.log(`${logPrefix}: upstream ${id} request timed out (${upstreamTimeoutMs}ms)`)
    onTimeout()
  }, upstreamTimeoutMs)
}
