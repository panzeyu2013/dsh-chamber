import {
  SESSION_STATE_PATH,
  SESSION_STATE_STREAM_PATH,
  type ApiRequest,
  type ApiResponse,
  type SessionStateDelta,
  type SessionStateSnapshot,
} from '@dsh-chamber/control-plane'
import { jsonResponse } from '../http-utils.ts'
import type { ChamberSessionState, ChamberSessionStateDeps } from '../session-state-types.ts'

export const MAX_SSE_STREAMS = 32
export const MAX_SSE_PENDING_FRAMES = 32
export const SSE_KEEPALIVE_MS = 20_000
const KEEPALIVE = ': keepalive\n\n'

interface Subscriber {
  enqueue(cursor: number, frame: string): void
  flush(): void
  ping(): void
}

function deltaFrame(delta: SessionStateDelta): string {
  return 'id: ' + delta.cursor + '\nevent: delta\ndata: ' + JSON.stringify(delta) + '\n\n'
}

export function createChamberSessionState(deps: ChamberSessionStateDeps): ChamberSessionState {
  const maxStreams = deps.maxStreams ?? MAX_SSE_STREAMS
  const keepaliveMs = deps.keepaliveMs ?? SSE_KEEPALIVE_MS
  const activeStreams = new Map<() => void, Subscriber>()
  let keepalive: ReturnType<typeof setInterval> | null = null
  let release: (() => void) | null = null

  // Encode each live delta once. A slow stream retains references in its own bounded queue.
  function attach(close: () => void, subscriber: Subscriber): void {
    activeStreams.set(close, subscriber)
    if (activeStreams.size > 1) return
    release = deps.store.subscribe(delta => {
      const frame = deltaFrame(delta)
      // write() can re-enter the store. Queue for everyone before any write or close.
      const streams = [...activeStreams.values()]
      for (const stream of streams) stream.enqueue(delta.cursor, frame)
      for (const stream of streams) stream.flush()
    })
    keepalive = setInterval(() => {
      for (const stream of activeStreams.values()) stream.ping()
    }, keepaliveMs)
    keepalive.unref?.()
  }

  function detach(close: () => void): void {
    if (!activeStreams.delete(close) || activeStreams.size > 0) return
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

  function snapshot(): SessionStateSnapshot {
    const observer = deps.observer.status()
    const base = deps.store.snapshotFor(observer.mode, deps.observer.hostInfo())
    const storeStatus = deps.store.status()
    return {
      ...base,
      diagnostics: {
        eventsReceived: observer.eventsReceived,
        lastEventAt: observer.lastEventAt ?? 0,
        // Only the store counts both poll and mux baselines.
        baselines: storeStatus.baselines,
        reconnects: observer.reconnects,
        followReads: observer.followReads,
        followFailures: observer.followFailures,
        heldWaterfalls: observer.heldWaterfalls,
        mode: observer.mode,
        degraded: observer.degraded,
        turnEnds: storeStatus.turnEnds,
        dropped: storeStatus.dropped,
        cursor: storeStatus.cursor,
      },
    }
  }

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
    let tornDown = false
    let writing = false
    let overflow = false
    let backpressured = false
    let live = false
    const buffered: Array<{ cursor: number; frame: string }> = []
    const pendingFrames: string[] = []
    const full = () => pendingFrames.length + buffered.length >= MAX_SSE_PENDING_FRAMES
    const teardown = (): void => {
      if (tornDown) return
      tornDown = true
      detach(teardown)
      pendingFrames.length = 0
      buffered.length = 0
      res.removeListener('drain', onDrain)
      res.removeListener('close', teardown)
      res.removeListener('finish', teardown)
      try {
        if (!res.writableEnded) res.end()
      } catch {
        /* already gone */
      }
    }
    function onDrain(): void {
      backpressured = false
      flush()
    }
    function flush(): void {
      if (overflow) return teardown()
      if (tornDown || writing || backpressured) return
      writing = true
      try {
        while (pendingFrames.length > 0) {
          // Node accepts the current frame even on false. Only drain can resume.
          if (!res.write(pendingFrames.shift()!) && !tornDown) {
            backpressured = true
            res.once('drain', onDrain)
            break
          }
        }
      } catch {
        teardown()
      } finally {
        writing = false
      }
    }
    function writeFrame(frame: string): void {
      if (full()) return teardown()
      pendingFrames.push(frame)
      flush()
    }
    // Subscribe before snapshot/replay. Synchronous writes can re-enter the store.
    res.once('close', teardown)
    res.once('finish', teardown)
    try {
      attach(teardown, {
        enqueue(cursor, frame) {
          if (full()) overflow = true
          else if (live) pendingFrames.push(frame)
          else buffered.push({ cursor, frame })
        },
        flush,
        ping() {
          if (live && !backpressured && !writing) writeFrame(KEEPALIVE)
        },
      })
      const replay = lastEventId === null ? null : deps.store.replayFrom(lastEventId)
      let deliveredCursor = lastEventId ?? -1
      if (replay === null) {
        const body = snapshot()
        writeFrame('id: ' + body.cursor + '\nevent: snapshot\ndata: ' + JSON.stringify(body) + '\n\n')
        deliveredCursor = body.cursor
      } else {
        // At the current cursor Node would otherwise withhold headers until the next heartbeat.
        if (replay.length === 0) writeFrame(KEEPALIVE)
        for (const delta of replay) {
          if (tornDown) return true
          writeFrame(deltaFrame(delta))
          deliveredCursor = delta.cursor
        }
      }
      for (const delta of buffered) {
        if (delta.cursor <= deliveredCursor) continue
        pendingFrames.push(delta.frame)
        deliveredCursor = delta.cursor
      }
      buffered.length = 0
      live = true
      flush()
    } catch (error) {
      teardown()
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
      for (const teardown of [...activeStreams.keys()]) teardown()
    },
  }
}
