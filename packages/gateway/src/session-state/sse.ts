import {
  SESSION_STATE_PATH,
  SESSION_STATE_STREAM_PATH,
  type ApiRequest,
  type ApiResponse,
} from '@dsh-chamber/control-plane'
import { diagnosticSnapshot } from './snapshot.ts'
import { jsonResponse } from '../http-utils.ts'
import type { ChamberSessionState, ChamberSessionStateDeps } from '../session-state-types.ts'
import { createSubscriber, deltaFrame, type Subscriber } from './sse-subscriber.ts'

export { MAX_SSE_PENDING_FRAMES } from './sse-subscriber.ts'
export const MAX_SSE_STREAMS = 32
export const SSE_KEEPALIVE_MS = 20_000

export function createChamberSessionState(deps: ChamberSessionStateDeps): ChamberSessionState {
  const maxStreams = deps.maxStreams ?? MAX_SSE_STREAMS
  const keepaliveMs = deps.keepaliveMs ?? SSE_KEEPALIVE_MS
  const activeStreams = new Set<Subscriber>()
  let keepalive: ReturnType<typeof setInterval> | null = null
  let release: (() => void) | null = null

  // Encode each live delta once. A slow stream retains references in its own bounded queue.
  function attach(subscriber: Subscriber): void {
    activeStreams.add(subscriber)
    if (activeStreams.size > 1) return
    release = deps.store.subscribe(delta => {
      const frame = deltaFrame(delta)
      // write() can re-enter the store. Queue for everyone before any write or close.
      const streams = [...activeStreams]
      for (const stream of streams) stream.enqueue(delta.cursor, frame)
      for (const stream of streams) stream.flush()
    })
    keepalive = setInterval(() => {
      for (const stream of activeStreams) stream.ping()
    }, keepaliveMs)
    keepalive.unref?.()
  }

  function detach(subscriber: Subscriber): void {
    if (!activeStreams.delete(subscriber) || activeStreams.size > 0) return
    if (keepalive !== null) clearInterval(keepalive)
    keepalive = null
    const unsubscribe = release
    release = null
    try {
      unsubscribe?.()
    } catch {
      /* subscriber cleanup is isolated */
    }
  }

  const snapshot = () => diagnosticSnapshot(deps)

  function parseLastEventId(req: ApiRequest): number | null {
    const headers = req.headers ?? {}
    const raw = headers['last-event-id'] ?? headers['Last-Event-ID']
    const value = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : undefined
    if (value === undefined) return null
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }

  function openStream(req: ApiRequest, res: ApiResponse): boolean {
    if (activeStreams.size >= maxStreams) {
      return jsonResponse(res, 503, { error: 'resource_exhausted', code: 'resource_exhausted' })
    }
    const lastEventId = parseLastEventId(req)
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      ...res._corsHeaders,
    })
    // Subscribe before reading: even the initial write can publish another delta.
    const stream = createSubscriber(res, detach)
    try {
      attach(stream)
      const replay = lastEventId === null ? null : deps.store.replayFrom(lastEventId)
      stream.start(lastEventId, replay, snapshot)
    } catch (error) {
      stream.close()
      throw error
    }
    return true
  }

  function methodNotAllowed(res: ApiResponse): true {
    return jsonResponse(res, 405, { error: 'method_not_allowed', code: 'method_not_allowed' })
  }

  async function handle(req: ApiRequest, res: ApiResponse, pathname: string): Promise<boolean> {
    if (!deps.enabled) {
      // The desktop distinguishes 404 (no surface) from 503 session_state_disabled (this exact body).
      return jsonResponse(res, 503, { error: 'session_state_disabled', code: 'session_state_disabled' })
    }
    if (pathname === SESSION_STATE_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res)
      return jsonResponse(res, 200, snapshot())
    }
    if (pathname === SESSION_STATE_STREAM_PATH) {
      if (req.method !== 'GET') return methodNotAllowed(res)
      return openStream(req, res)
    }
    return jsonResponse(res, 404, { error: 'not_found', code: 'not_found' })
  }

  return {
    handle,
    closeAllStreams(): void {
      for (const stream of [...activeStreams]) stream.close()
    },
  }
}
