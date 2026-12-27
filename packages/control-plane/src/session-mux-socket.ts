import { REMOTE_STREAM_MUX_PATH } from '@dsh-chamber/dsh-chamber-wire/mux-frame'

/** Socket readiness, mirroring ws readyState in stream terms. */
export type MuxSocketReadyState = 'connecting' | 'open' | 'closed'

/**
 * The socket seam: production uses {@link openRemoteMuxSocket}, tests inject a fake with
 * this exact surface. `onOpen` is part of the contract because `ws` throws when `send`
 * runs while CONNECTING.
 */
export interface MuxSocket {
  readonly readyState: MuxSocketReadyState
  send(text: string): void
  close(code?: number, reason?: string): void
  onOpen(listener: () => void): () => void
  onMessage(listener: (text: string) => void): () => void
  onClose(listener: (info: { code: number; reason: string }) => void): () => void
  onError(listener: (error: Error) => void): () => void
}

/** Options of one real socket open. The cookie is fetched per connection by the caller and never cached here. */
export interface MuxSocketOpenOptions {
  cookie: string | undefined
  signal: AbortSignal
  /** Close the socket when it has not opened in time. */
  handshakeTimeoutMs?: number
}

/** Minimal structural view of a ws socket (avoids depending on ws types here). */
interface WebSocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  on(event: 'open', listener: () => void): void
  on(event: 'message', listener: (data: unknown) => void): void
  on(event: 'close', listener: (code: number, reason: unknown) => void): void
  on(event: 'error', listener: (error: unknown) => void): void
}

/** ws URL for one host base URL. */
export function muxUrlFor(baseUrl: string): string {
  const url = new URL(REMOTE_STREAM_MUX_PATH, baseUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

/**
 * Open the host's /api/remote.mux socket with the real `ws` implementation (lazy import:
 * this module stays loadable without node_modules). The caller owns the cookie and passes
 * one per connection — never cached across spawns.
 */
export function openRemoteMuxSocket(baseUrl: string, options: MuxSocketOpenOptions): MuxSocket {
  const { cookie, signal, handshakeTimeoutMs } = options
  const openListeners = new Set<() => void>()
  const messageListeners = new Set<(text: string) => void>()
  const closeListeners = new Set<(info: { code: number; reason: string }) => void>()
  const errorListeners = new Set<(error: Error) => void>()
  let state: MuxSocketReadyState = 'connecting'
  let ws: WebSocketLike | null = null
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null

  const clearHandshakeTimer = () => {
    if (handshakeTimer !== null) clearTimeout(handshakeTimer)
    handshakeTimer = null
  }
  const emitClose = (code: number, reason: string) => {
    if (state === 'closed') return
    state = 'closed'
    signal.removeEventListener('abort', onAbort)
    clearHandshakeTimer()
    for (const listener of [...closeListeners]) listener({ code, reason })
  }
  const emitError = (error: Error) => {
    for (const listener of [...errorListeners]) listener(error)
  }
  const onAbort = () => {
    try {
      ws?.close(1001, 'caller-aborted')
    } catch {
      /* best-effort */
    }
    emitClose(1001, 'caller-aborted')
  }
  if (signal.aborted) queueMicrotask(onAbort)
  else signal.addEventListener('abort', onAbort, { once: true })

  void import('ws')
    .then(wsModule => {
      if (state === 'closed') return
      const namespace = wsModule as { default?: unknown; WebSocket?: unknown }
      const Ctor = (namespace.default ?? namespace.WebSocket) as
        | (new (url: string, opts: Record<string, unknown>) => WebSocketLike)
        | undefined
      if (Ctor === undefined) {
        emitError(new Error('session-mux: ws module exposes no WebSocket constructor'))
        emitClose(1011, 'ws-unavailable')
        return
      }
      ws = new Ctor(muxUrlFor(baseUrl), cookie === undefined ? {} : { headers: { cookie } })
      ws.on('open', () => {
        if (state !== 'connecting') return
        state = 'open'
        clearHandshakeTimer()
        for (const listener of [...openListeners]) listener()
      })
      ws.on('message', (data: unknown) => {
        const text = typeof data === 'string' ? data : String(data)
        for (const listener of [...messageListeners]) listener(text)
      })
      ws.on('close', (code: unknown, reason: unknown) => {
        emitClose(typeof code === 'number' ? code : 1006, typeof reason === 'string' ? reason : String(reason ?? ''))
      })
      ws.on('error', (error: unknown) => {
        emitError(error instanceof Error ? error : new Error(String(error)))
      })
      if (typeof handshakeTimeoutMs === 'number' && handshakeTimeoutMs > 0) {
        handshakeTimer = setTimeout(() => {
          try {
            ws?.close()
          } catch {
            /* best-effort */
          }
          emitClose(4408, 'handshake-timeout')
        }, handshakeTimeoutMs)
        handshakeTimer.unref?.()
      }
    })
    .catch((error: unknown) => {
      emitError(error instanceof Error ? error : new Error(String(error)))
      emitClose(1011, 'ws-unavailable')
    })

  return {
    get readyState(): MuxSocketReadyState {
      return state
    },
    send(text: string): void {
      if (ws !== null) ws.send(text)
    },
    close(code?: number, reason?: string): void {
      try {
        ws?.close(code, reason)
      } catch {
        /* best-effort */
      }
      emitClose(code ?? 1000, reason ?? '')
    },
    onOpen(listener: () => void): () => void {
      openListeners.add(listener)
      if (state === 'open') queueMicrotask(listener)
      return () => {
        openListeners.delete(listener)
      }
    },
    onMessage(listener: (text: string) => void): () => void {
      messageListeners.add(listener)
      return () => {
        messageListeners.delete(listener)
      }
    },
    onClose(listener: (info: { code: number; reason: string }) => void): () => void {
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },
    onError(listener: (error: Error) => void): () => void {
      errorListeners.add(listener)
      return () => {
        errorListeners.delete(listener)
      }
    },
  }
}
