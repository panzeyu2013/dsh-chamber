import { channel } from 'node:diagnostics_channel'
import { performance } from 'node:perf_hooks'

export type TransportStartAction = 'ssh-host-key' | 'ssh-tunnel' | 'gateway-connect'

export interface TransportStartEvent {
  id: string
  action: TransportStartAction
  startedAt: number
}

export interface TransportStartClock {
  now(): number
  schedule(delayMs: number, fire: () => void): () => void
}

const nativeClock: TransportStartClock = {
  now: () => performance.now(),
  schedule(delayMs, fire) {
    const timer = setTimeout(fire, Math.ceil(delayMs))
    timer.unref()
    return () => clearTimeout(timer)
  },
}

const startEvents = channel('dsh-chamber.transport.start')
const START_INTERVAL_MS = 120
const HANDSHAKE_LIMIT = 2
const BACKGROUND_AGING_MS = 5_000

interface ReadyStart {
  id: string
  action: TransportStartAction
  isCurrent: () => boolean
  start: (markStarted: () => void) => Promise<void>
  urgent: boolean
  joinable: boolean
  queuedAt: number
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

/** Admit locally prepared work immediately before its external I/O. The
 * callback starts that I/O synchronously and owns a slot until it settles. */
export class TransportConnectionAdmission {
  private readonly clock: TransportStartClock
  private readonly onStart?: (event: TransportStartEvent) => void
  private readonly waiting = new Map<string, ReadyStart>()
  private readonly active = new Map<string, ReadyStart>()
  private nextStartAt = -Infinity
  private cancelTimer?: () => void
  private draining = false
  private disposed = false
  private focus: string | null = null

  constructor(options: { clock?: TransportStartClock; onStart?: (event: TransportStartEvent) => void } = {}) {
    this.clock = options.clock ?? nativeClock
    this.onStart = options.onStart
  }

  get preferred(): string | null {
    return this.focus
  }

  prefer(id: string | null): void {
    this.focus = id
    this.drain()
  }

  promote(id: string): void {
    for (const job of this.waiting.values()) if (job.id === id) job.urgent = true
    this.drain()
  }

  cancel(id: string, action?: TransportStartAction): void {
    const active = this.active.get(id)
    if (active && (action === undefined || active.action === action)) active.joinable = false
    for (const [key, job] of this.waiting) {
      if (job.id !== id || (action !== undefined && job.action !== action)) continue
      this.waiting.delete(key)
      job.resolve()
    }
    this.drain()
  }

  dispose(): void {
    this.disposed = true
    this.cancelTimer?.()
    this.cancelTimer = undefined
    for (const job of this.waiting.values()) job.resolve()
    this.waiting.clear()
  }

  run(
    id: string,
    action: TransportStartAction,
    isCurrent: () => boolean,
    start: (markStarted: () => void) => Promise<void>,
    urgent = false,
  ): Promise<void> {
    if (this.disposed || !isCurrent()) return Promise.resolve()
    const active = this.active.get(id)
    if (active?.action === action && active.joinable && active.isCurrent()) return active.promise
    const key = id + '\0' + action
    const previous = this.waiting.get(key)
    if (previous?.isCurrent()) {
      previous.urgent ||= urgent
      this.drain()
      return previous.promise
    }
    if (previous) {
      this.waiting.delete(key)
      previous.resolve()
    }
    let resolve!: () => void
    let reject!: (error: unknown) => void
    const promise = new Promise<void>((ok, fail) => {
      resolve = ok
      reject = fail
    })
    this.waiting.set(key, {
      id,
      action,
      isCurrent,
      start,
      urgent,
      joinable: true,
      queuedAt: this.clock.now(),
      promise,
      resolve,
      reject,
    })
    this.drain()
    return promise
  }

  private next(now: number): [string, ReadyStart] | undefined {
    const reserve =
      this.focus !== null &&
      !this.active.has(this.focus) &&
      this.active.size === HANDSHAKE_LIMIT - 1 &&
      ![...this.active.values()].some(job => job.urgent)
    let best: [string, ReadyStart] | undefined
    let bestRank = Infinity
    for (const entry of this.waiting) {
      const job = entry[1]
      if (this.active.has(job.id) || (reserve && job.id !== this.focus && !job.urgent)) continue
      const rank = job.id === this.focus ? 0 : job.urgent || now - job.queuedAt >= BACKGROUND_AGING_MS ? 1 : 2
      if (rank < bestRank) {
        best = entry
        bestRank = rank
      }
    }
    return best
  }

  private drain(): void {
    if (this.draining) return
    this.draining = true
    try {
      this.dispatchReady()
    } finally {
      this.draining = false
    }
  }

  private dispatchReady(): void {
    while (!this.disposed && this.active.size < HANDSHAKE_LIMIT) {
      const now = this.clock.now()
      const next = this.next(now)
      if (!next) {
        this.cancelTimer?.()
        this.cancelTimer = undefined
        return
      }
      const [key, job] = next
      if (!job.isCurrent()) {
        this.waiting.delete(key)
        job.resolve()
        continue
      }
      if (now < this.nextStartAt) {
        this.cancelTimer ??= this.clock.schedule(this.nextStartAt - now, () => {
          this.cancelTimer = undefined
          this.drain()
        })
        return
      }
      this.waiting.delete(key)
      this.cancelTimer?.()
      this.cancelTimer = undefined
      this.active.set(job.id, job)
      void this.execute(job)
    }
  }

  private async execute(job: ReadyStart): Promise<void> {
    let startedAt: number | undefined
    let synchronous = true
    try {
      let work: Promise<void>
      try {
        work = job.start(() => {
          if (!synchronous || startedAt !== undefined) throw new Error('expected one synchronous transport start')
          startedAt = this.clock.now()
        })
      } finally {
        synchronous = false
        if (startedAt !== undefined) {
          // Some providers perform synchronous setup inside their external start.
          // The returning edge conservatively bounds the actual I/O within it.
          this.nextStartAt = this.clock.now() + START_INTERVAL_MS
          const event = { id: job.id, action: job.action, startedAt }
          if (startEvents.hasSubscribers) startEvents.publish(event)
          try {
            this.onStart?.(event)
          } catch {
            /* Diagnostics do not own a handshake slot. */
          }
        } else this.active.delete(job.id) // local preparation ended without an external action
      }
      await work
      job.resolve()
    } catch (error) {
      job.reject(error)
    } finally {
      if (this.active.get(job.id) === job) this.active.delete(job.id)
      this.drain()
    }
  }
}
