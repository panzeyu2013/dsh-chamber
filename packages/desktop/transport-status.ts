import { randomUUID } from 'node:crypto'
import type { InstanceState } from './transport-instance-state.ts'
import type { TransportInstanceSpec, TransportStatusProjection } from './transport-provider.ts'

/** The registry row and every observation carry the same ephemeral identity.
 * Replacement and process restart both create a new state. Revisions order
 * pull replies and pushes, including fields changed between notifications. */
export function createStatusProjection(registrationEpoch?: (id: string) => number | undefined) {
  const history = new WeakMap<InstanceState, { owner: string; revision: number; contents: string }>()
  return (spec: TransportInstanceSpec, state: InstanceState): TransportStatusProjection => {
    const routeRegistration = registrationEpoch?.(spec.id)
    const projection: TransportStatusProjection = {
      kind: spec.kind,
      transport: spec.transport,
      insecureHttp: spec.insecureHttp,
      phase: state.phase,
      localPort: state.localPort,
      transportSocket: state.socketPath === null ? 'tcp' : 'unix',
      sshPort: spec.sshPort,
      remotePort: spec.remotePort,
      retryAttempt: state.retryAttempt,
      requiresUserAction: state.requiresUserAction,
      userActionKind: state.userActionKind,
      ...(state.hostArm === null ? {} : { hostArm: state.hostArm }),
      ...(state.hostKey === null ? {} : { hostKey: state.hostKey }),
      serviceActive: state.serviceActive,
      remoteDshHome: spec.remoteDshHome,
      logSummary: state.logSummary,
      link: {
        state: state.link.health,
        linkEpoch: state.linkEpoch,
        ...(routeRegistration === undefined ? {} : { registrationEpoch: routeRegistration }),
        ...(state.recoveryVerifiedAt === undefined ? {} : { verifiedAt: state.recoveryVerifiedAt }),
      },
    }
    const contents = JSON.stringify(projection)
    let stamp = history.get(state)
    if (!stamp || stamp.contents !== contents) {
      stamp = { owner: stamp?.owner ?? randomUUID(), revision: (stamp?.revision ?? 0) + 1, contents }
      history.set(state, stamp)
    }
    return { ...projection, order: { owner: stamp.owner, revision: stamp.revision } }
  }
}
