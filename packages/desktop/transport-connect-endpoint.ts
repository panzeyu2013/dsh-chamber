import type { HostKeyGuard } from './host-key.ts'
import type { TransportInstanceSpec, TransportProbeEndpoint, TransportProvider } from './transport-provider.ts'

export type EndpointPreparationStage = 'socket' | 'port' | 'argv' | 'target'
export interface PreparedConnectEndpoint {
  args: readonly string[] | null
  localPort: number | null
  socketPath: string | null
  probeTarget: TransportProbeEndpoint
}

/** All local endpoint preparation precedes admission. No remote I/O or
 * authentication takes place here. Recheck ownership after port allocation. */
export async function prepareConnectEndpoint(
  spec: TransportInstanceSpec,
  provider: TransportProvider,
  hostKey: HostKeyGuard | undefined,
  allocate: () => Promise<number>,
  valid: () => boolean,
  failed: (stage: EndpointPreparationStage, error: unknown) => void,
): Promise<PreparedConnectEndpoint | null> {
  let stage: EndpointPreparationStage = 'socket'
  try {
    if (provider.buildStartArgs) {
      const socketPath = provider.transportSocketPath?.(spec) ?? null
      if (!valid()) return null
      stage = 'port'
      const localPort = socketPath === null ? await allocate() : null
      if (!valid()) return null
      stage = 'argv'
      const args = provider.buildStartArgs(spec, localPort, hostKey?.knownHostsArgs(), socketPath)
      if (args !== null) {
        const probeTarget =
          socketPath === null
            ? { host: '127.0.0.1', port: localPort! }
            : { host: '127.0.0.1', port: spec.remotePort, socketPath }
        return { args, localPort, socketPath, probeTarget }
      }
    }
    stage = 'target'
    return {
      args: null,
      localPort: null,
      socketPath: null,
      probeTarget: provider.probeTarget?.(spec) ?? { host: spec.host, port: spec.remotePort },
    }
  } catch (error) {
    if (valid()) failed(stage, error)
    return null
  }
}
