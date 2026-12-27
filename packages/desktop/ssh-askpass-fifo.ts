import { closeSync, constants as fsConstants, openSync, writeSync } from 'node:fs'
/** A running FIFO writer: one per ssh child, stopped by the auth lease at child exit. */
export interface AskpassFifoWriter {
  stop(): void
}

const FIFO_WRITER_INITIAL_DELAY_MS = 25
const FIFO_WRITER_MAX_DELAY_MS = 1000

/**
 * Answer askpass invocations for one live ssh child without ever writing the password to disk.
 * The FIFO is opened O_WRONLY|O_NONBLOCK: ENXIO simply means ssh has not run the helper yet, so
 * the writer retries with backoff (unref'd timer). Once a reader appears the payload is written
 * and the writer keeps polling for a later prompt (ssh may retry authentication). The lease stops
 * it at child exit; the payload is bounded by MAX_SSH_PASSWORD_CHARS and handled with a
 * partial-write loop so a non-blocking pipe can never truncate a long password.
 */
export function startAskpassFifoWriter(fifo: string, password: string): AskpassFifoWriter {
  const payload = Buffer.from(`${password}\n`, 'utf8')
  let stopped = false
  let fd: number | null = null
  let offset = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let delay = FIFO_WRITER_INITIAL_DELAY_MS
  const closeFd = (): void => {
    if (fd === null) return
    try {
      closeSync(fd)
    } catch {
      /* best effort */
    }
    fd = null
  }
  const schedule = (): void => {
    if (stopped) return
    timer = setTimeout(attempt, delay)
    timer.unref?.()
  }
  const attempt = (): void => {
    timer = null
    if (stopped) return
    try {
      if (fd === null) {
        fd = openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK)
        offset = 0
      }
      while (offset < payload.length) {
        const written = writeSync(fd, payload, offset, payload.length - offset)
        if (written <= 0) throw Object.assign(new Error('askpass FIFO write returned no progress'), { code: 'EAGAIN' })
        offset += written
      }
      closeFd()
      offset = 0
      delay = FIFO_WRITER_INITIAL_DELAY_MS
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (fd !== null && (code === 'EAGAIN' || code === 'EINTR')) {
        // The reader is alive but the pipe is momentarily full: keep the fd and finish next tick.
        delay = FIFO_WRITER_INITIAL_DELAY_MS
      } else {
        // ENXIO (no askpass reader yet) / EPIPE (reader exited before reading) / ENOENT:
        // start over for the next reader. The lease, not an individual attempt, owns the lifetime.
        closeFd()
        offset = 0
        delay = Math.min(delay * 2, FIFO_WRITER_MAX_DELAY_MS)
      }
    }
    schedule()
  }
  schedule()
  return {
    stop() {
      stopped = true
      payload.fill(0)
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      closeFd()
    },
  }
}
