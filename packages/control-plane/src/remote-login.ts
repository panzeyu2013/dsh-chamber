/**
 * One ephemeral loopback listener per remote login. Its port is the routing key:
 * neither the browser nor the current selection can name a callback destination.
 * PKCE, state, account RPCs and credentials belong exclusively to the dsh host.
 */
import { randomUUID } from 'node:crypto'
import { request as httpRequest, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { isRemoteSourceProof } from '@dsh-chamber/dsh-chamber-wire'
import type { ApiRequest, ApiResponse } from './api.ts'
import { createLimitedServer } from './http-limits.ts'
import { parseInstanceId, type InstanceProxy } from './instance-proxy.ts'
import { GATEWAY_LOGIN_PATH, OAUTH_CALLBACK_PATH, remoteCallbackQuery } from './oauth-callback.ts'
import { loopbackRequestOrigin } from './loopback.ts'
import { attachSpkiPinVerifier } from './spki-pin.ts'

export const REMOTE_LOGIN_PATH = '/api/remote-login'
const MAX_LOGINS = 4
const LOGIN_TIMEOUT_MS = 600_000 // upstream default attemptTimeoutMs
// The Host account callback handler answers 400 to an invalid state only when
// the request Host matches the attempt's callbackOrigin. This probe carries no
// credentials and never consumes an authorization code. The fixed fake pair
// passes the gateway's form validation so the same origin check runs there.
const OWNERSHIP_PROBE_QUERY = 'code=chamber-ownership-probe&state=chamber-ownership-probe'
type Target = NonNullable<ReturnType<InstanceProxy['resolveTargetFor']>>
type Registry = Pick<InstanceProxy, 'resolveTargetFor' | 'onTransportRevoked'>

interface Login {
  nonce: string
  close(): void
  verify(): Promise<boolean>
}

/** No browser cookies, redirect following, response bodies, URL logging or generic retries. */
function send(
  target: Target,
  signal: AbortSignal,
  callback?: { authority: string; body: string },
  timeoutMs = callback === undefined ? 5_000 : 60_000,
): Promise<number> {
  const gateway = target.connectionId?.startsWith('gateway:') === true
  const upstream = new URL(target.baseUrl)
  const pin = target.tls?.spkiPin
  const probe = callback === undefined
  const headers: Record<string, string> = { ...target.headers, host: target.authority ?? upstream.host }
  if (gateway) {
    upstream.pathname = GATEWAY_LOGIN_PATH
    if (callback) {
      headers['x-chamber-callback-port'] = callback.authority.split(':')[1]!
      headers['content-type'] = 'application/x-www-form-urlencoded'
      headers['content-length'] = String(Buffer.byteLength(callback.body))
    }
  } else if (callback) {
    headers.host = callback.authority
    upstream.pathname = OAUTH_CALLBACK_PATH
    upstream.search = callback.body
  }
  return new Promise((resolve, reject) => {
    const request = upstream.protocol === 'https:' ? httpsRequest : httpRequest
    const req = request(
      upstream,
      {
        method: probe ? 'HEAD' : gateway ? 'POST' : 'GET',
        agent: false,
        // Direct dsh needs the callback Host for OAuth, but TLS still belongs
        // to the registered HTTPS endpoint, including SNI and name checks.
        ...(!gateway && upstream.protocol === 'https:' && !isIP(upstream.hostname.replace(/^\[|\]$/gu, ''))
          ? { servername: upstream.hostname }
          : {}),
        headers,
        ...(target.socketPath ? { socketPath: target.socketPath } : {}),
        ...(pin ? { rejectUnauthorized: false } : {}),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      },
      response => {
        let status = response.statusCode ?? 502
        if (probe && response.headers['x-chamber-remote-login'] !== '1') status = 501
        if (
          status === 302 &&
          !/^https:\/\/platform\.deepseek\.com\/dsh\/authorized(?:[?#]|$)/u.test(response.headers.location ?? '')
        )
          status = 502
        resolve(status)
        response.destroy()
      },
    )
    req.once('error', reject)
    const dispatch = () => {
      req.end(gateway ? callback?.body : undefined)
    }
    if (pin) attachSpkiPinVerifier(req, pin, dispatch)
    else dispatch()
  })
}

function page(res: ServerResponse, status: number): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  })
  res.end(
    status === 200
      ? '远程登录成功，可关闭此页面。\nSigned in on the remote host. You can close this tab.'
      : '远程登录未完成，请返回应用重试。\nRemote sign-in did not complete. Return to the app to retry.',
  )
}

export function createRemoteLoginRelay(registry: Registry, timeoutMs = LOGIN_TIMEOUT_MS) {
  const active = new Map<string, Login>()
  // An expired browser tab can outlive cancellation. Do not assign the same
  // port to another source within the original attempt's lifetime.
  const reservedUntil = new Map<number, number>()
  registry.onTransportRevoked(connectionId => active.get(connectionId)?.close())

  async function handle(req: ApiRequest, res: ApiResponse, port: number | null): Promise<void> {
    res.setHeader('cache-control', 'no-store')
    const reply = (status: number, payload?: object) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(payload && JSON.stringify(payload))
    }
    // Packaged Swift loads localhost for ATS. Windows and dev use the IPv4 literal.
    const origin = loopbackRequestOrigin(req.headers.host)
    if (
      port === null ||
      req.method !== 'POST' ||
      req.url !== REMOTE_LOGIN_PATH ||
      origin === undefined ||
      !origin.endsWith(`:${port}`) ||
      req.headers.origin !== origin ||
      req.headers['transfer-encoding'] !== undefined ||
      Number(req.headers['content-length'] ?? 0) !== 0
    )
      return reply(403)
    const id = req.headers['x-chamber-instance']
    const proof = req.headers['x-chamber-source']
    const action = req.headers['x-chamber-login']
    if (typeof id !== 'string' || id === 'local' || parseInstanceId(id) === null || !isRemoteSourceProof(proof))
      return reply(400)
    const target = registry.resolveTargetFor(id)
    if (!target?.connectionId || target.sourceFingerprint !== proof) return reply(409)
    const { connectionId } = target
    const current = active.get(connectionId)
    if (action !== 'begin') {
      if (!current) return reply(409)
      if (action === current.nonce) {
        current.close()
        return reply(204)
      }
      if (action === `verify:${current.nonce}`) {
        try {
          return reply(200, { owned: await current.verify() })
        } catch {
          return reply(502)
        }
      }
      return reply(409)
    }
    if (current || active.size >= MAX_LOGINS || target.health !== 'healthy') return reply(409)
    if (target.transport !== 'ssh' && !(target.transport === 'http' && new URL(target.baseUrl).protocol === 'https:'))
      return reply(426)
    const gateway = parseInstanceId(id) === 'gateway'
    if (gateway && !target.headers?.cookie && !target.headers?.authorization) return reply(403)

    // Reserve synchronously, including the gateway capability probe and bind window.
    const abort = new AbortController()
    let authority = ''
    let forwarding: ServerResponse | undefined
    const server = createLimitedServer((browser, response) => {
      const raw = browser.url ?? ''
      const prefix = OAUTH_CALLBACK_PATH + '?'
      if (
        !authority ||
        abort.signal.aborted ||
        forwarding ||
        browser.method !== 'GET' ||
        browser.headers.host !== authority ||
        !raw.startsWith(prefix)
      )
        return page(response, 400)
      const body = remoteCallbackQuery(raw.slice(prefix.length))
      if (body === null) return page(response, 400)
      // Re-read for password-session renewal. Replacement (including same-id) revokes synchronously.
      const live = registry.resolveTargetFor(id)
      if (live?.sourceFingerprint !== proof || live.connectionId !== connectionId || live.health !== 'healthy') {
        page(response, 410)
        close()
        return
      }
      forwarding = response
      void send(live, abort.signal, { authority, body })
        .catch(() => 502)
        .then(status => {
          if (abort.signal.aborted) return
          // A mismatched state must not consume another browser's valid attempt.
          if (status === 400) forwarding = undefined
          page(response, status === 302 ? 200 : status === 400 ? 400 : 502)
          if (forwarding) close()
        })
    })
    server.maxConnections = 8
    server.maxRequestsPerSocket = 1
    server.setTimeout(65_000)
    function close() {
      if (abort.signal.aborted) return
      if (forwarding && !forwarding.headersSent && !forwarding.destroyed) page(forwarding, 502)
      abort.abort()
      clearTimeout(timer)
      active.delete(connectionId)
      server.close()
      server.closeAllConnections()
    }
    async function verifyOwnership(instanceId: string, sourceProof: string): Promise<boolean> {
      if (abort.signal.aborted || forwarding !== undefined) return false
      const live = registry.resolveTargetFor(instanceId)
      if (
        live === null ||
        live.sourceFingerprint !== sourceProof ||
        live.connectionId !== connectionId ||
        live.health !== 'healthy'
      ) {
        close()
        return false
      }
      const status = await send(live, abort.signal, { authority, body: OWNERSHIP_PROBE_QUERY }, 5_000)
      return status === 400
    }
    const timer = setTimeout(close, timeoutMs)
    timer.unref()
    const nonce = randomUUID()
    active.set(connectionId, { nonce, close, verify: () => verifyOwnership(id, proof) })
    res.once('close', () => {
      if (!res.writableEnded) close()
    })
    try {
      if (gateway && (await send(target, abort.signal)) !== 204) {
        close()
        return reply(501)
      }
      if (abort.signal.aborted) return reply(409)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.once('close', () => reject(new Error('login closed')))
        server.listen({ port: 0, host: '127.0.0.1', signal: abort.signal }, resolve)
      })
      const address = server.address()
      if (abort.signal.aborted || !address || typeof address === 'string') throw new Error('login closed')
      const now = Date.now()
      for (const [key, expiry] of reservedUntil) if (expiry <= now) reservedUntil.delete(key)
      if (reservedUntil.has(address.port)) {
        close()
        return reply(409)
      }
      reservedUntil.set(address.port, now + timeoutMs)
      authority = `127.0.0.1:${address.port}`
      reply(200, { origin: `http://${authority}`, nonce })
    } catch {
      close()
      reply(503)
    }
  }
  return {
    handle,
    closeAll() {
      for (const login of active.values()) login.close()
    },
  }
}
