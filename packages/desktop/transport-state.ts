import type { InstanceState } from './transport-instance-state.ts'
import { INITIAL_LINK_HEALTH } from './transport-health.ts'
import type { TransportLogEntry } from './transport-provider.ts'

import { TransportLog } from './transport-log.ts'

export function createInstanceState(ringBufferLimit?: number): InstanceState {
  return {
    phase: 'idle',
    localPort: null,
    socketPath: null,
    child: null,
    authFailed: false,
    hostKeyFailed: false,
    hostKey: null,
    retryAttempt: 0,
    requiresUserAction: false,
    userActionKind: null,
    hostArm: null,
    serviceActive: null,
    logSummary: '',
    reconnectTimer: null,
    logs: new TransportLog(ringBufferLimit),
    tunnelEpoch: 0,
    readyProbeTimer: null,
    lastVerifyAt: 0,
    probeAbort: null,
    lastLinkEventAt: 0,
    portBindFailed: false,
    portBindRetries: 0,
    link: { ...INITIAL_LINK_HEALTH },
    linkEpoch: 0,
    downGraceTimer: null,
    downGraceDeadlineAt: 0,
  }
}
export function appendLogInternal(
  state: Pick<InstanceState, 'logs'>,
  level: TransportLogEntry['level'],
  message: string,
): void {
  state.logs.append(level, message)
}
export function clearReconnect(state: InstanceState): void {
  if (state.reconnectTimer !== null) {
    clearTimeout(state.reconnectTimer)
    state.reconnectTimer = null
  }
}
