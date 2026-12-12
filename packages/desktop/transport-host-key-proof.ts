import { toHostKeyProjection, type HostKeyGuard, type HostKeyProbeOutcome } from './host-key.ts'
import type { InstanceState } from './transport-instance-state.ts'
import type { TransportInstanceSpec } from './transport-provider.ts'
import type { TransportConnectionAdmission } from './transport-connection-admission.ts'

/** Explicit fingerprint requests and automatic checks share one queued or running
 * proof for an incarnation. Its slot is held until the guard finishes its child. */
export class TransportHostKeyProof {
  private readonly requests = new WeakMap<
    InstanceState,
    {
      epoch: number
      abort: AbortController
      promise: Promise<HostKeyProbeOutcome>
    }
  >()

  cancel(state: InstanceState | undefined): void {
    if (state) this.requests.get(state)?.abort.abort()
  }

  request(
    spec: TransportInstanceSpec,
    state: InstanceState,
    guard: HostKeyGuard,
    pool: TransportConnectionAdmission,
    current: () => boolean,
    publish: () => void,
    urgent: boolean,
  ): Promise<HostKeyProbeOutcome> {
    const epoch = state.tunnelEpoch
    const pending = this.requests.get(state)
    if (pending?.epoch === epoch && !pending.abort.signal.aborted) {
      if (urgent) pool.promote(spec.id)
      return pending.promise
    }
    pending?.abort.abort()
    const abort = new AbortController()
    const valid = () => !abort.signal.aborted && state.tunnelEpoch === epoch && current()
    let resolveProof!: (outcome: HostKeyProbeOutcome) => void
    let rejectProof!: (reason: unknown) => void
    const promise = new Promise<HostKeyProbeOutcome>((resolve, reject) => {
      resolveProof = resolve
      rejectProof = reject
    })
    this.requests.set(state, { epoch, abort, promise })
    let result: HostKeyProbeOutcome | undefined
    void pool
      .run(
        spec.id,
        'ssh-host-key',
        valid,
        async markStarted => {
          const outcome = await guard.probe(spec, abort.signal, markStarted)
          if (!valid()) return
          result = outcome
          state.hostKey = toHostKeyProjection(outcome)
          publish()
        },
        urgent,
      )
      .then(() => {
        if (result && valid()) resolveProof(result)
        else rejectProof(new Error('host-key probe cancelled'))
      }, rejectProof)
      .finally(() => {
        if (this.requests.get(state)?.abort === abort) this.requests.delete(state)
      })
    return promise
  }
}
