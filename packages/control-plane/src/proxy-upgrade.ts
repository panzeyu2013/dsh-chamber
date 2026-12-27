import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { Logger } from './types.ts'
import { startWsHeartbeat } from './ws-heartbeat.ts'
import { ControlFrameScanner, encodeCloseFrame, PongScanner, secWebSocketAccept } from './ws-frames.ts'
import { armUpstreamTimeout, openUpstream, requestHeaders } from './proxy-upstream.ts'
import type { ProxyRequest, ProxyForwardCounters, ProxyForwardDeps, ProxyLiveStream } from './proxy-forward-contract.ts'
/**
 * WebSocket heartbeat: ping cadence for the spliced mux downstream. The host
 * mux pings every socket and terminates after two missed pongs (~6s, see
 * ws-heartbeat.ts), but this proxy-side BROWSER-leg ping remains necessary for
 * OS sleep/wake: the host heartbeat cannot guard the browser leg across sleep,
 * where a half-open leg may fire no 'error'/'close' and the splice would hold
 * forever. After WS_PING_MISSES_BEFORE_TEARDOWN pong-less cycles the splice is
 * torn down so the browser's WebSocket closes and the renderer pump reconnects.
 * Values follow the canonical `ws` README example (30s, one unanswered cycle =
 * dead: the pong round-trip is loopback, so no answer is real death, not noise).
 *
 * The UPSTREAM (host) leg deliberately has no application heartbeat: SSH
 * keepalive, socket 'error'/'close', the host's own send-failure close and — for
 * direct-http targets only — OS-level TCP keepalive (tcpKeepAliveMs) cover it.
 */
export const WS_PING_INTERVAL_MS = 30_000

/** Consecutive ping cycles without a browser pong before the splice is torn down. */
export const WS_PING_MISSES_BEFORE_TEARDOWN = 1

/** WS stream path forwarded to the instance: the Typert Remote stream mux; the set admits exactly /api/remote.mux. */
export const WS_STREAM_PATHS = new Set(['/api/remote.mux'])

/** Only headers required to complete a WebSocket 101 may cross downstream. */
export const WS_RESPONSE_HEADER_WHITELIST = new Set([
  'upgrade',
  'connection',
  'sec-websocket-accept',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
])

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  404: 'Not Found',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
}

/** The upgrade socket surface (net.Socket). */
export interface ProxySocket {
  write(data: unknown, cb?: () => void): unknown
  end(data?: unknown): unknown
  destroy(): unknown
  pipe(destination: unknown): unknown
  on(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
}

interface UpgradeLease {
  readonly signal: AbortSignal
  release(): void
}
/** Owner-side registry for downstream sockets whose upstream WebSocket handshake
 * has not reached a terminal verdict: the HTTP server stops tracking a socket once
 * `upgrade` fires, and liveStreams only receives it after the 101, so without
 * this middle state stop() has a gap where neither owner can revoke it. */
export interface PendingUpgradeTracker {
  readonly size: number
  /** Outstanding handshakes for exactly one owner (undefined = the
   *  unregistered local instance). Computed from the live set, so closeAll()
   *  deletions are reflected immediately and no parallel counter can drift. */
  countForOwner(ownerId: string | undefined): number
  /** Acquire one handshake lease. The returned release is idempotent. */

  acquire(socket: ProxySocket, ownerId?: string): UpgradeLease
  /** Revoke before destroy. TCP close can arrive after a late upstream 101. */
  closeAll(ownerId?: string): void
}

export function createPendingUpgradeTracker(): PendingUpgradeTracker {
  const entries = new Set<{ socket: ProxySocket; ownerId?: string; lifetime: AbortController }>()
  return {
    get size(): number {
      return entries.size
    },
    countForOwner(ownerId: string | undefined): number {
      let count = 0
      for (const entry of entries) {
        if (entry.ownerId === ownerId) count += 1
      }
      return count
    },

    acquire(socket, ownerId) {
      const lifetime = new AbortController()
      const entry = { socket, ownerId, lifetime }
      entries.add(entry)
      return {
        signal: lifetime.signal,
        release() {
          entries.delete(entry)
        },
      }
    },
    closeAll(ownerId) {
      for (const entry of [...entries]) {
        if (ownerId !== undefined && ownerId !== entry.ownerId) continue
        entries.delete(entry)
        entry.lifetime.abort()
        try {
          entry.socket.destroy()
        } catch {
          /* already closed */
        }
      }
    },
  }
}

/** Write a JSON error on an upgrade socket (rejections are explicit).
 *  details is additive, exactly like writeError's, so a quota refusal can
 *  name WHICH pool bound (kind) and whether the per-connection fair share or the
 *  owner-wide ceiling refused it (scope). */
export function rejectUpgrade(
  socket: ProxySocket,
  status: number,
  code: string,
  message: string,
  logger: Logger,
  details?: Record<string, unknown>,
): void {
  const body = JSON.stringify(details === undefined ? { error: message, code } : { error: message, code, details })
  const head = `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nCache-Control: no-store\r\n\r\n`
  try {
    // The client may have already gone: an 'error' on this socket must be
    // consumed, never an uncaught exception.
    socket.on('error', () => {})
    socket.write(head + body)
    socket.end()
  } catch (writeError) {
    logger.warn(`proxy-forward: failed to write upgrade rejection ${status}: ${String(writeError)}`)
  }
}

const upgradeHeaders = new Set([
  'upgrade',
  'connection',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
  'origin',
])
/** Forward a WS upgrade to a fully-resolved target (the /api/remote.mux stream
 * mux). `tls` carries the optional gateway SPKI pin: when set and the target is
 * https, a mismatch surfaces as an upstream 'error' → 502 upstream_failed.
 * `socketPath` is the POSIX ssh tunnel's UDS listener (the handshake dials the
 * socket while the Host header keeps its authority semantics). */
export async function forwardUpgrade(
  req: ProxyRequest,
  socket: ProxySocket,
  head: Buffer,
  target: URL,
  lease: UpgradeLease,
  logger: Logger,
  counters: ProxyForwardCounters,
  deps: ProxyForwardDeps,
  extraHeaders?: Record<string, string>,
  tls?: { spkiPin?: string },
  authority?: string,
  socketPath?: string,
): Promise<void> {
  if (lease.signal.aborted) return
  const headers = requestHeaders(req, target, authority, extraHeaders, name => upgradeHeaders.has(name))
  const controller = new AbortController()
  const upgradeStartedAt = Date.now()
  // Node detaches its socket error listener on upgrade. Install ours before
  // creating the upstream, even if request construction throws synchronously.
  socket.on('error', () => {})

  const { upstream, dispatch } = openUpstream(target, deps, {
    method: 'GET',
    headers,
    signal: controller.signal,
    tls,
    socketPath,
  })
  let pending = true
  const finishHandshake = (): boolean => {
    if (!pending) return false
    pending = false
    clearTimeout(upgradeTimeout)
    socket.removeListener('end', onClientClose)
    socket.removeListener('close', onClientClose)

    lease.signal.removeEventListener('abort', onRevoke)
    lease.release()
    return true
  }

  const onRevoke = () => {
    if (finishHandshake()) controller.abort()
  }
  const onClientClose = (): void => {
    if (!finishHandshake()) return
    controller.abort()
    socket.destroy()
    // Revocation also closes this socket. Neither cause is upstream evidence.
    try {
      logger.log(
        `${deps.logPrefix}: WebSocket upgrade ${deps.id} abandoned (downstream close before upstream handshake, ${String(Date.now() - upgradeStartedAt)}ms)`,
      )
    } catch {
      /* logging must never break teardown */
    }
  }
  const upgradeTimeout = armUpstreamTimeout(deps, counters, logger, () => {
    if (!finishHandshake()) return
    controller.abort()
    deps.onUpstreamFailure?.()
    rejectUpgrade(socket, 504, 'upstream_timeout', 'upstream WebSocket upgrade timed out', logger)
  })
  // An upgraded HTTP server socket allows half-open TCP. A peer FIN during a
  // stalled handshake emits 'end' without 'close' until we close our own leg.
  socket.on('end', onClientClose)
  socket.on('close', onClientClose)

  lease.signal.addEventListener('abort', onRevoke, { once: true })
  upstream.on('error', upstreamError => {
    if (!finishHandshake()) return
    counters.failures += 1
    deps.onUpstreamFailure?.()
    logger.log(`${deps.logPrefix}: upstream ${deps.id} upgrade failed: ${String(upstreamError)}`)
    // An upstream connect refusal is upstream_failed (502) — the same code the HTTP
    // path uses; 503 stays reserved for "no tunnel / not ready".
    rejectUpgrade(socket, 502, 'upstream_failed', 'upstream WebSocket unavailable', logger)
  })
  // A non-101 upstream reply (unknown WS path, unmounted plugin, old dsh, …): the
  // upgrade request must never be left with an unread, unlistened stream — a late
  // RST would be an unhandled socket 'error'. Drain-and-destroy the reply and
  // reject the client upgrade explicitly.
  upstream.on('response', (upstreamRes: IncomingMessage) => {
    const current = finishHandshake()
    upstreamRes.on('error', () => {})
    upstreamRes.destroy()
    if (!current) return
    counters.failures += 1
    const status = upstreamRes.statusCode ?? 0
    logger.log(`${deps.logPrefix}: upstream ${deps.id} upgrade answered non-101 (${String(status)}); rejecting`)
    // A browser WebSocket never exposes the HTTP status of a failed upgrade.
    // For auth rejections, complete the local handshake and close with a
    // machine-readable close code so the client can say "re-login" instead of
    // treating a 401 as an endless network retry.
    if (status === 401 || status === 403) {
      const key = req.headers['sec-websocket-key']
      if (typeof key === 'string' && key.length > 0) {
        const accept = secWebSocketAccept(key)
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        )
        socket.write(
          encodeCloseFrame(status === 401 ? 4401 : 4403, status === 401 ? 'authentication required' : 'forbidden'),
        )
        socket.end()
        return
      }
    }
    rejectUpgrade(socket, 502, 'upstream_failed', 'upstream WebSocket answered non-101', logger)
  })
  upstream.on('upgrade', (upstreamRes: IncomingMessage, upstreamSocket: Duplex, upstreamHead: Buffer) => {
    // The listener runs from the socket parser's event stack: an exception here
    // would be an uncaughtException in the Electron main/sidecar process and
    // would latch the stream in liveStreams. Bound the whole body (plan §4.6).
    let tearDown: (cause: string) => void = () => {}
    try {
      if (!finishHandshake()) {
        upstreamSocket.on('error', () => {})
        upstreamSocket.destroy()
        return
      }
      counters.activeStreams += 1
      const stream: ProxyLiveStream = {
        close: () => tearDown('owner revoked'),
        ...(deps.streamOwner === undefined ? {} : { ownerId: deps.streamOwner }),
      }
      deps.liveStreams.add(stream)
      let tornDown = false
      const openedAt = Date.now()
      // Downlink-only WebSocket with no heartbeat from either side: a silently dead
      // (half-open) BROWSER leg after OS sleep/wake fires no 'error'/'close', so
      // without this the splice would hold forever while the pump stays blind. The
      // heartbeat pings the browser; missed pongs tear the splice down. Declared
      // before tearDown (which stops it) and started once the splice is wired.
      let heartbeat: { stop(): void } | null = null
      // One bounded line per stream records which leg ended the splice and how long
      // it lived. Cause strings are stable and greppable: "upstream close" = the dsh
      // host / tunnel dropped the socket, "browser close" = the page's socket went
      // away, "heartbeat lost" = this proxy's browser-leg watchdog.
      const downstreamScanner = new PongScanner()
      const upstreamScanner = new ControlFrameScanner()
      let upstreamClose: number | undefined
      tearDown = (cause: string) => {
        if (tornDown) return
        tornDown = true
        // Retire before calling observers, which can start another upgrade.
        counters.activeStreams = Math.max(0, counters.activeStreams - 1)
        deps.liveStreams.delete(stream)
        heartbeat?.stop()
        const lifetimeMs = Date.now() - openedAt
        const downstreamClose = downstreamScanner.close
        try {
          logger.log(`${deps.logPrefix}: WebSocket stream ${deps.id} closed (${cause}, ${String(lifetimeMs)}ms)`)
          if (downstreamClose !== undefined || upstreamClose !== undefined) {
            logger.log(
              `${deps.logPrefix}: WebSocket stream ${deps.id} close codes (down=${String(downstreamClose)}, up=${String(upstreamClose)})`,
            )
          }
        } catch {
          /* logging must never break teardown */
        }
        try {
          deps.onWsClosed?.({ cause, lifetimeMs, downstreamCode: downstreamClose, upstreamCode: upstreamClose })
        } catch {
          /* an observer must never latch the stream */
        }
        try {
          upstreamSocket.destroy()
        } catch {
          /* already gone */
        }
        try {
          socket.destroy()
        } catch {
          /* already gone */
        }
      }
      // Error/close listeners on BOTH ends, attached before any write: on app exit one
      // pipe can push into a socket that already got the peer's FIN, and node's
      // writeAfterFIN EPIPE would be uncaught without a listener. Either end failing
      // closes both exactly once.
      socket.on('error', () => {
        tearDown('browser error')
      })
      upstreamSocket.on('error', () => {
        tearDown('upstream error')
      })
      socket.on('close', () => {
        tearDown('browser close')
      })
      upstreamSocket.on('close', () => {
        tearDown('upstream close')
      })
      const wireHeaders: string[] = [`HTTP/1.1 ${upstreamRes.statusCode ?? 101} Switching Protocols`]
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (!WS_RESPONSE_HEADER_WHITELIST.has(name.toLowerCase())) continue
        if (value === undefined) continue
        const values = Array.isArray(value) ? value : [value]
        for (const entry of values) wireHeaders.push(`${name}: ${entry}`)
      }
      socket.write(wireHeaders.join('\r\n') + '\r\n\r\n')
      if (upstreamHead.length > 0) {
        const hit = upstreamScanner.push(upstreamHead)
        if (hit.close !== undefined) upstreamClose = hit.close
        socket.write(upstreamHead)
      }
      // Client head bytes (RFC 6455 pipelining) flow upstream only after it accepted the upgrade.
      if (head.length > 0) {
        downstreamScanner.push(head)
        upstreamSocket.write(head)
      }
      // OS-level TCP keepalive for the upstream leg of a direct-http target, armed
      // before the splice. Only opted-in owners hit this: ssh tunnels already have ssh
      // keepalive, so local/ssh splices keep the no-heartbeat design; a direct
      // http(s) leg would otherwise freeze silently on a half-open connection.
      if (deps.tcpKeepAliveMs !== undefined) {
        // setKeepAlive is the net.Socket surface (the upgrade socket is typed Duplex).
        ;(upstreamSocket as Socket).setKeepAlive(true, deps.tcpKeepAliveMs)
      }
      // Socket splice: downstream ↔ upstream; either closing tears both. The extra
      // data listener only observes the WS downlink for the busy window (it never
      // consumes: the pipe's own listener does the writing).
      upstreamSocket.on('data', (chunk: Buffer) => {
        const hit = upstreamScanner.push(chunk)
        if (hit.close !== undefined) upstreamClose = hit.close
        deps.onResponseProgress?.(chunk.length)
      })
      upstreamSocket.pipe(socket as never)
      socket.pipe(upstreamSocket as never)
      // Start the liveness heartbeat after the splice is wired; downstream-only (the
      // upstream leg's liveness belongs to SSH keepalive / socket events).
      heartbeat = startWsHeartbeat({
        downstream: socket,
        scanner: downstreamScanner,
        canPing: () =>
          upstreamScanner.atFrameBoundary && upstreamClose === undefined && downstreamScanner.close === undefined,
        intervalMs: deps.wsPingIntervalMs,
        missesBeforeTeardown: deps.wsPingMissesBeforeTeardown,
        onDead: () => {
          // Paren-free cause: every line keeps the parseable shape
          // `closed (<cause>, <ms>ms)`; "heartbeat lost" stays the greppable keyword.
          tearDown(`heartbeat lost after ${String(deps.wsPingMissesBeforeTeardown)} unanswered ping(s)`)
        },
      })
    } catch (error) {
      try {
        logger.warn(`${deps.logPrefix}: upgrade splice setup failed: ${String(error)}`)
      } catch {
        /* logging must never escape */
      }
      tearDown('upgrade handler error')
      try {
        upstreamSocket.destroy()
      } catch {
        /* already gone */
      }
      try {
        socket.destroy()
      } catch {
        /* already gone */
      }
    }
  })

  if (lease.signal.aborted) onRevoke()
  else dispatch(() => upstream.end())
}
