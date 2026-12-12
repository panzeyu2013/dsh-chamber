import type { InstanceState } from './transport-instance-state.ts'
import type { RecoveryAdmission } from './transport-recovery-admission.ts'

export type VerifyReason = 'periodic' | 'user' | 'resume' | 'online' | 'failure' | 'foreground'
const strong = (reason: VerifyReason) => reason === 'online' || reason === 'resume'
const recent = (at: number | undefined, now: number, window: number) =>
  at !== undefined && now >= at && now - at < window

interface ProbeFlight {
  reason: VerifyReason
  started: boolean
  publish: boolean
  follow: boolean
  promise: Promise<void>
}

interface ProbeRecord {
  epoch: number
  strongAt?: number
  foregroundAt?: number
  provedAt?: number
  flight?: ProbeFlight
}

/** One queued/active verification per incarnation. Explicit path changes can follow
 * a physical check that began on the old path; duplicate reports share that check. */
export class ReadyProbeRequests {
  private readonly records = new WeakMap<InstanceState, ProbeRecord>()

  private record(state: InstanceState): ProbeRecord {
    const record = this.records.get(state)
    if (record?.epoch === state.tunnelEpoch) return record
    const next = { epoch: state.tunnelEpoch }
    this.records.set(state, next)
    return next
  }

  proved(state: InstanceState, at: number): void {
    this.record(state).provedAt = at
  }
  invalidateProof(state: InstanceState): void {
    delete this.record(state).provedAt
  }

  request(
    id: string,
    state: InstanceState,
    reason: VerifyReason,
    quiet: number,
    pool: RecoveryAdmission,
    verify: (reason: VerifyReason, publish: () => boolean) => Promise<void>,
    reuse: (at: number) => void,
  ): Promise<void> {
    const record = this.record(state)
    const flight = record.flight
    const now = Date.now()
    if (strong(reason)) {
      if (recent(record.strongAt, now, 1000)) return flight?.promise ?? Promise.resolve()
      record.strongAt = now
    } else if (reason === 'foreground') {
      if (!flight && state.link.health === 'healthy' && recent(record.provedAt, now, quiet)) {
        reuse(record.provedAt!)
        return Promise.resolve()
      }
      if (!flight && recent(record.foregroundAt, now, quiet)) return Promise.resolve()
      record.foregroundAt = now
    }
    if (flight) {
      if (strong(reason)) {
        if (flight.started) flight.follow = true
        else flight.reason = reason
      }
      if (reason === 'foreground' || reason === 'user' || strong(reason)) flight.publish = true
      if (!flight.started && (reason === 'user' || reason === 'foreground')) pool.promote(id)
      return flight.promise
    }
    const next: ProbeFlight = {
      reason,
      started: false,
      follow: false,
      publish: strong(reason) || reason === 'foreground' || reason === 'user',
      promise: Promise.resolve(),
    }
    record.flight = next
    next.promise = pool
      .run(
        id,
        async () => {
          if (record.epoch !== state.tunnelEpoch || state.phase !== 'ready') return
          next.started = true
          await verify(next.reason, () => next.publish)
          if (next.follow && record.epoch === state.tunnelEpoch && state.phase === 'ready') {
            await verify('resume', () => true)
          }
        },
        reason === 'foreground' || reason === 'user',
      )
      .finally(() => {
        if (record.flight === next) delete record.flight
      })
    return next.promise
  }
}
