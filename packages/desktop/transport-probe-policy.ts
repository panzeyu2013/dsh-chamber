import type { LinkPolicy } from './transport-health.ts'
import type { TransportInstanceSpec, TransportProbeEndpoint, TransportProvider } from './transport-provider.ts'
import { describeError as describeTransportError } from './describe-error.ts'
import type { InstanceState } from './transport-instance-state.ts'
export function readyProbeEndpoint(
  spec: TransportInstanceSpec,
  providerForSpec: TransportProvider,
  state: InstanceState,
): TransportProbeEndpoint | null {
  if (providerForSpec.buildStartArgs !== undefined) {
    // Tunnel mode: the probe rides the live tunnel listener — a UDS socket when
    // this attempt has one, else the loopback TCP port. host/port keep naming
    // the REMOTE loopback destination for the HTTP request semantics.
    if (state.socketPath !== null) {
      return { host: '127.0.0.1', port: spec.remotePort, socketPath: state.socketPath }
    }
    return state.localPort === null ? null : { host: '127.0.0.1', port: state.localPort }
  }
  try {
    return providerForSpec.probeTarget?.(spec) ?? { host: spec.host, port: spec.remotePort }
  } catch {
    // A throwing probeTarget has no probeable endpoint — skip the probe.
    return null
  }
}

export function createProbeBudget(linkPolicy: LinkPolicy, warn: (message: string) => void) {
  return function probeBudgetFor(spec: TransportInstanceSpec, providerForSpec: TransportProvider): number {
    try {
      const declared =
        typeof providerForSpec.verifyUpBudgetMs === 'function'
          ? providerForSpec.verifyUpBudgetMs(spec)
          : providerForSpec.verifyUpBudgetMs
      return typeof declared === 'number' && Number.isFinite(declared) && declared > 0
        ? declared
        : linkPolicy.probeTimeoutMs
    } catch (error) {
      // A provider-declared budget is an optimization, never a reason to skip the
      // grace: a throwing declaration falls back to the table value.
      warn(
        `transport-manager: verifyUpBudgetMs threw for ${spec.id}; using the table fallback: ${describeTransportError(error)}`,
      )
      return linkPolicy.probeTimeoutMs
    }
  }
}
