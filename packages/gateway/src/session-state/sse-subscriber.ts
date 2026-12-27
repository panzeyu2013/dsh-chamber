import type { ApiResponse, SessionStateDelta, SessionStateSnapshot } from '@dsh-chamber/control-plane'

export const MAX_SSE_PENDING_FRAMES = 32
const KEEPALIVE = ': keepalive\n\n'

export function deltaFrame(delta: SessionStateDelta): string {
  return 'id: ' + delta.cursor + '\nevent: delta\ndata: ' + JSON.stringify(delta) + '\n\n'
}

export interface Subscriber {
  enqueue(cursor: number, frame: string): void
  flush(): void
  ping(): void
  close(): void
}

/** One response owns its write budget, resume cursor and drain lifecycle. */
export function createSubscriber(res: ApiResponse, detach: (subscriber: Subscriber) => void) {
  let tornDown = false
  let writing = false
  let overflow = false
  let backpressured = false
  let cursor = -1
  let buffered: Array<{ cursor: number; frame: string }> | null = []
  const pendingFrames: string[] = []
  const full = () => pendingFrames.length + (buffered?.length ?? 0) >= MAX_SSE_PENDING_FRAMES
  const close = (): void => {
    if (tornDown) return
    tornDown = true
    detach(subscriber)
    pendingFrames.length = 0
    buffered = null
    res.removeListener('drain', onDrain)
    res.removeListener('close', close)
    res.removeListener('finish', close)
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
    if (overflow) return close()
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
      close()
    } finally {
      writing = false
    }
  }
  function writeFrame(frame: string): void {
    if (full()) return close()
    pendingFrames.push(frame)
    flush()
  }

  // A store commit can already be in a snapshot or replay while its
  // delivery is still queued behind another listener. Compare against
  // the last ACCEPTED cursor, including frames waiting for drain.
  function enqueue(id: number, frame: string): void {
    if (tornDown || id <= cursor) return
    if (full()) overflow = true
    else if (buffered === null) {
      cursor = id
      pendingFrames.push(frame)
    } else buffered.push({ cursor: id, frame })
  }

  function start(
    lastEventId: number | null,
    replay: readonly SessionStateDelta[] | null,
    snapshot: () => SessionStateSnapshot,
  ): void {
    if (lastEventId === null || replay === null) {
      const body = snapshot()
      cursor = body.cursor
      writeFrame('id: ' + cursor + '\nevent: snapshot\ndata: ' + JSON.stringify(body) + '\n\n')
    } else {
      // Empty replay must still send headers and establish the resume cursor.
      cursor = replay.at(-1)?.cursor ?? lastEventId
      if (replay.length === 0) writeFrame(KEEPALIVE)
      for (const delta of replay) {
        if (tornDown) return
        writeFrame(deltaFrame(delta))
      }
    }
    // Route both buffered and live frames through the same cursor check.
    const backlog = buffered
    buffered = null
    if (backlog) for (const delta of backlog) enqueue(delta.cursor, delta.frame)
    flush()
  }

  const subscriber = {
    enqueue,
    flush,
    start,
    close,
    ping() {
      if (buffered === null && !tornDown && !backpressured && !writing) writeFrame(KEEPALIVE)
    },
  }
  res.once('close', close)
  res.once('finish', close)
  return subscriber
}
