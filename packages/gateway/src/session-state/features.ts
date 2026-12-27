/** Immutable capability sets shared by snapshots and mode changes. */
import {
  SESSION_STATE_FEATURES,
  type SessionStateFeature,
  type SessionStateHostState,
  type SessionStateMode,
} from '@dsh-chamber/control-plane'
/** Features unavailable without the live $events subscription (the per-mode descriptor tells the truth). */
const EVENT_ONLY_FEATURES: ReadonlySet<SessionStateFeature> = new Set<SessionStateFeature>([
  'session-state.dsh-events',
  'session-state.pending-graph',
])

const FEATURES_BY_MODE: Record<SessionStateMode, readonly SessionStateFeature[]> = {
  sse: SESSION_STATE_FEATURES,
  off: Object.freeze([]),
  poll: Object.freeze(SESSION_STATE_FEATURES.filter(feature => !EVENT_ONLY_FEATURES.has(feature))),
}
export function featuresForMode(mode: SessionStateMode) {
  return FEATURES_BY_MODE[mode]
}

/** Map the plane connectionState string onto the frozen host-state union. */
export function normalizeHostState(state: string): SessionStateHostState {
  switch (state) {
    case 'ready':
    case 'degraded':
    case 'starting':
    case 'stopped':
    case 'error':
    case 'restart-exhausted':
    case 'quarantined':
      return state
    default:
      return 'unknown'
  }
}
