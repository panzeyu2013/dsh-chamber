/** Timers never transfer to a replacement transport, even when the registry
 * reuses the same state object. Physical checks go through recovery admission. */
import {
  type TransportInstanceSpec,
  type TransportProvider,
  type TransportStatusProjection,
} from './transport-provider.ts'
import { type LinkPolicy } from './transport-health.ts'
import type { createLinkHealth } from './transport-link-health.ts'
import type { InstanceState } from './transport-instance-state.ts'
import { type VerifyReason } from './transport-ready-probes.ts'
import type { RecoveryAdmission } from './transport-recovery-admission.ts'

export interface LinkScheduleDeps {
  admission: RecoveryAdmission
  states: Map<string, InstanceState>
  instances: Map<string, TransportInstanceSpec>
  linkPolicy: LinkPolicy
  linkHealth: Pick<ReturnType<typeof createLinkHealth>, 'clearDownGrace' | 'probeBudgetFor'>
  isDisposed: () => boolean
  isCurrentState: (id: string, state: InstanceState) => boolean
  scheduleReconnect: (id: string, state: InstanceState, reason: string) => void
  resolveProvider: (entry: { kind?: unknown; transport?: unknown }) => TransportProvider
  doRandom: () => number
  verifyProbe?: TransportProvider['verifyUp']
  readyVerifyIntervalMs: number
  /** True when the caller pinned the cadence explicitly (determinism seam). */
  explicitReadyVerifyInterval: boolean
  /** Manager's status projection (a function declaration, hoisted). */
  status: (id: string) => TransportStatusProjection | null
}

type WakeTarget = { state: InstanceState; epoch: number }
const WAKE_STAGGER_MS = 120

export function createLinkSchedule(
  deps: LinkScheduleDeps,
  requestVerify: (id: string, state: InstanceState, source: VerifyReason) => Promise<void>,
) {
  const {
    states,
    instances,
    linkPolicy,
    isDisposed,
    isCurrentState,
    scheduleReconnect,
    resolveProvider,
    doRandom,
    verifyProbe,
    readyVerifyIntervalMs,
    explicitReadyVerifyInterval,
    status,
    admission,
  } = deps
  const { clearDownGrace, probeBudgetFor } = deps.linkHealth
  /** Keep phase ready (and in-flight work alive) for a bounded grace after down.
   *  EVERY down edge restarts the window (a link that recovered to `suspect` and
   *  fell back to down got its first window cut short otherwise). New requests and
   *  new subscriptions fail fast via the projection; the transport reconnect only
   *  takes ownership when the window expires. An in-flight probe may extend the
   *  timer, but never past `downGraceDeadlineAt`. */
  function armDownGrace(id: string, state: InstanceState, reason: string): void {
    clearDownGrace(state)
    const spec = instances.get(id)
    const budgetMs = spec === undefined ? linkPolicy.probeTimeoutMs : probeBudgetFor(spec, resolveProvider(spec))
    state.downGraceDeadlineAt = Date.now() + linkPolicy.downGraceMs + budgetMs

    const epoch = state.tunnelEpoch
    let timer = setTimeout(expire, linkPolicy.downGraceMs)
    timer.unref?.()
    state.downGraceTimer = timer
    function expire(): void {
      if (state.downGraceTimer !== timer || state.tunnelEpoch !== epoch) return
      state.downGraceTimer = null
      if (!isCurrentState(id, state) || state.phase !== 'ready' || state.link.health !== 'down') return
      const remaining = state.downGraceDeadlineAt - Date.now()
      if (state.probeAbort !== null && remaining > 0) {
        timer = setTimeout(expire, Math.min(1_000, remaining))
        timer.unref?.()
        state.downGraceTimer = timer
        return
      }
      scheduleReconnect(id, state, `link remained down after grace: ${reason}`)
    }
  }

  /**
   * Stable vs watch-window heartbeat. Right after a ready edge or a health
   * transition, a relay/NAT is most likely to have dropped state, so the link is
   * sampled every 10s for two minutes; once it has been quiet-and-healthy for
   * longer, the 30s heartbeat is enough. 30s (not 60s) is deliberate: with zero
   * traffic the heartbeat is the ONLY half-open detector (design 27 §6.19).
   */
  function heartbeatCadence(state: InstanceState): number {
    const sinceEvent = Date.now() - state.lastLinkEventAt
    const inWatch = sinceEvent >= 0 && sinceEvent < linkPolicy.watchWindowMs
    // An EXPLICIT readyVerifyIntervalMs pins one cadence (the determinism seam the
    // transport tests drive): the two-tier window is a production default only, so a
    // test that says "probe every 40ms" is never overridden by the watch tier.
    if (!inWatch || explicitReadyVerifyInterval) return readyVerifyIntervalMs
    return linkPolicy.watchProbeIntervalMs
  }

  function armReadyVerify(id: string, state: InstanceState, delayMs?: number): void {
    if (isDisposed() || !isCurrentState(id, state) || state.phase !== 'ready') return
    if (state.readyProbeTimer !== null) return
    const spec = instances.get(id)
    if (spec === undefined) return
    const providerForSpec = resolveProvider(spec)
    // Only targets with a REAL identity verifier get a heartbeat.
    if (verifyProbe === undefined && providerForSpec.verifyUp === undefined) return
    // The healthy cadence arrives either implicit (undefined) or as the reducer's
    // stable value; both keep the jitter. Failure-driven cadences never get it.
    const healthyCadence = delayMs === undefined || delayMs === linkPolicy.healthyProbeIntervalMs
    const effectiveDelay =
      delayMs ?? (state.link.health === 'healthy' ? heartbeatCadence(state) : linkPolicy.suspectProbeIntervalMs)
    // Jitter belongs to the HEALTHY heartbeat only (spread N instances across the
    // minute). The failure-driven cadences are already the anti-storm mechanism;
    // jittering a 2s/10s re-probe would only blur the table's values.
    const jitter =
      healthyCadence && effectiveDelay >= 10_000 ? Math.floor((doRandom() - 0.5) * effectiveDelay * 0.2) : 0
    const timer = setTimeout(
      () => {
        if (state.readyProbeTimer !== timer) return
        state.readyProbeTimer = null
        void requestVerify(id, state, 'periodic')
      },
      Math.max(1, effectiveDelay + jitter),
    )
    timer.unref?.()
    state.readyProbeTimer = timer
  }

  /** A completed physical probe owns the next sampling interval. Reusing a
   * recent proof never comes through this path and cannot defer a heartbeat. */
  function rescheduleVerify(id: string, state: InstanceState, delayMs?: number): void {
    if (state.readyProbeTimer !== null) clearTimeout(state.readyProbeTimer)
    state.readyProbeTimer = null
    armReadyVerify(id, state, delayMs)
  }

  const delayed = new Map<string, ReturnType<typeof setTimeout>>()
  let online = new Map<string, WakeTarget>()
  let batch: ReturnType<typeof setTimeout> | undefined

  function forget(id: string) {
    online.delete(id)
    clearTimeout(delayed.get(id))
    delayed.delete(id)
  }

  function scheduleWave(targets: Map<string, WakeTarget>, source: 'resume' | 'online') {
    let slot = 0
    for (const id of admission.ordered(targets.keys())) {
      const target = targets.get(id)!
      const { state, epoch } = target
      const current = () =>
        !isDisposed() && isCurrentState(id, state) && state.phase === 'ready' && state.tunnelEpoch === epoch
      if (!current()) continue
      const delay = slot++ * WAKE_STAGGER_MS
      if (delay === 0) {
        forget(id)
        void requestVerify(id, state, source)
      } else if (!delayed.has(id)) {
        const timer = setTimeout(() => {
          if (delayed.get(id) !== timer) return
          delayed.delete(id)
          if (current()) void requestVerify(id, state, source)
        }, delay)
        timer.unref?.()
        delayed.set(id, timer)
      }
    }
  }

  function flushOnlineWave() {
    const targets = online
    online = new Map()
    batch = undefined
    scheduleWave(targets, 'online')
  }

  /** Public on-demand ready-state re-verification (desktop_ssh_reverify): one
   *  immediate identity probe for the instance the user is about to act on, so a
   *  dead session/endpoint flips within one round-trip. No-op unless ready. */
  function reverify(id: string, reason: 'user' | 'resume' | 'online' = 'user'): TransportStatusProjection | null {
    const state = states.get(id)

    if (isDisposed() || state?.phase !== 'ready') return status(id)
    if (reason === 'online') {
      online.set(id, { state, epoch: state.tunnelEpoch })
      if (batch === undefined) {
        batch = setTimeout(flushOnlineWave, 0)
        batch.unref?.()
      }
    } else void requestVerify(id, state, reason)
    return status(id)
  }

  function reverifyAll() {
    const targets = new Map<string, WakeTarget>()
    for (const id of instances.keys()) {
      const state = states.get(id)
      if (state?.phase === 'ready') targets.set(id, { state, epoch: state.tunnelEpoch })
    }
    scheduleWave(targets, 'resume')
  }

  function dispose() {
    clearTimeout(batch)
    batch = undefined
    online.clear()
    for (const timer of delayed.values()) clearTimeout(timer)
    delayed.clear()
  }
  return { armDownGrace, armReadyVerify, rescheduleVerify, forget, reverify, reverifyAll, dispose }
}
