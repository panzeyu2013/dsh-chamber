import { jitteredBackoffMs } from './transport-retry-timing.ts'
import type { InstanceState } from './transport-instance-state.ts'

export type RecoveryHint = 'foreground' | 'wake' | 'peer'
const ATTENTION_QUIET_MS = 10_000
const NETWORK_QUIET_MS = 1_000
export const INTERACTIVE_WINDOW_MS = 20_000
export const INTERACTIVE_RETRY_MAX_MS = 2_000

interface Demand {
  foregroundAt?: number
  networkAt?: number
  peerObserved?: boolean
  interactiveUntil?: number
  retryAfterEpoch?: number
}

/** Signals may advance the owner's existing retry clock. None grant reachability.
 * One independent network edge can overtake a failed pre-network attention probe. */
export class TransportRecoveryDemand {
  private readonly byState = new WeakMap<InstanceState, Demand>()

  private readonly random: () => number

  constructor(random: () => number) {
    this.random = random
  }

  clear(state: InstanceState | undefined): void {
    if (state) this.byState.delete(state)
  }

  advance(state: InstanceState, hint: RecoveryHint, focused: boolean, now = Date.now()): boolean {
    if (state.phase === 'idle' || state.requiresUserAction || (state.phase === 'ready' && hint !== 'foreground'))
      return false
    const demand = this.byState.get(state) ?? {}
    this.byState.set(state, demand)
    const recent = (at: number | undefined, period: number) => at !== undefined && now >= at && now - at < period
    if (hint === 'foreground') {
      if (recent(demand.foregroundAt, ATTENTION_QUIET_MS)) return false
      demand.foregroundAt = now
      if (focused) demand.interactiveUntil = now + INTERACTIVE_WINDOW_MS
      if (state.phase === 'ready') return false
    } else if (hint === 'wake') {
      if (recent(demand.networkAt, NETWORK_QUIET_MS)) return false
      demand.networkAt = now
    } else {
      if (!focused || demand.peerObserved) return false
      demand.peerObserved = true
    }
    if (state.phase !== 'connecting') return true
    // The active attempt may already have attempted SSH before the path changed.
    // Only that attempt may spend the follow-up, and only after a transient failure.
    if (focused && hint !== 'foreground') demand.retryAfterEpoch = state.tunnelEpoch
    return false
  }

  /** One timer per transport. If attention is withdrawn while a shorter timer
   * is parked, restore the original deadline without starting a background dial. */
  arm(state: InstanceState, delay: number, run: () => void, focused: () => boolean): number {
    const demand = this.byState.get(state)
    const now = Date.now()
    const deadline = now + delay
    const isFocused = () => focused() && !!demand && this.byState.get(state) === demand
    const interactive = () => isFocused() && Date.now() < (demand?.interactiveUntil ?? 0)
    const followUp = isFocused() && demand?.retryAfterEpoch === state.tunnelEpoch
    if (demand) delete demand.retryAfterEpoch
    const effective = followUp
      ? 0
      : interactive() && delay > INTERACTIVE_RETRY_MAX_MS
        ? jitteredBackoffMs(INTERACTIVE_RETRY_MAX_MS, this.random)
        : delay
    const schedule = (after: number, callback: () => void) => {
      state.reconnectTimer = setTimeout(callback, after)
      state.reconnectTimer.unref?.()
    }
    const fire = () => {
      state.reconnectTimer = null
      run()
    }
    schedule(effective, () => {
      if (effective < delay && !(followUp ? isFocused() : interactive()) && deadline > Date.now()) {
        schedule(deadline - Date.now(), fire)
      } else fire()
    })
    return effective
  }
}
