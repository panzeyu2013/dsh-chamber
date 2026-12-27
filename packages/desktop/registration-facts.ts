import type { TransportInstanceSpec } from './transport-provider.ts'

/** Every change to these dial or authorization fields requires re-registration. */
export interface RegistrationTarget {
  readonly url: string
  /** The transport mechanism ('ssh' | 'http'); undefined = not reported. */
  readonly transport?: string | undefined
  /** Sanitized auth headers stay in main-process memory and are excluded from public views. */
  readonly headers?: Record<string, string> | undefined
  readonly spkiPin?: string | undefined
  readonly authority?: string | undefined
  /** POSIX ssh tunnel UDS listener; undefined = TCP. Part of the identity: a
   *  shape switch (TCP ↔ UDS) must re-register instead of keeping a forward
   *  table that dials the wrong listener. */
  readonly socketPath?: string | undefined
}

/** Matches PlaneHandle.setInstanceTransportHealth. */
export type RegistrationHealth = 'healthy' | 'suspect' | 'down'

/** Dial coordinates, source proof and authorization for a single transport incarnation. */
export interface RegistrationFacts extends RegistrationTarget {
  readonly sourceFingerprint?: string
  readonly transport: 'ssh' | 'http'
}

/** Manager-side live facts for one raw instance id (read-only). */
export interface LiveRegistrationState {
  readonly spec: TransportInstanceSpec
  /** Manager state identity distinguishes delete/re-add even if numeric generations repeat. */
  readonly incarnation: object
  /** Tunnel incarnation number (transport-manager tunnelEpoch). */
  readonly transportGen: number
  /** The shell-core proxy transport mapping of spec.transport. */
  readonly transport: 'ssh' | 'http'
  /** Ready dial/health facts; null while the transport is not ready. */
  readonly ready: {
    readonly url: string
    readonly socketPath: string | null
    readonly health: RegistrationHealth
  } | null
}

/** The manager read surface the production live-facts adapter needs (structural:
 *  the transport manager satisfies it; tests inject a plain object). */
export interface RegistrationManagerReader {
  status(id: string): { phase: string; link?: { state: RegistrationHealth } } | null
  getInstance(id: string): TransportInstanceSpec | undefined
  readyUrl(id: string): string | null
  readySocketPath(id: string): string | null
  getAttemptFacts(id: string): { state: object; tunnelEpoch: number } | null
}

/** Production live-facts reader over the manager's documented reads (pure adapter,
 *  no state). `proxyTransport` is the ONE shell-core mapping, injected so this leaf
 *  stays independent of the shell assembly (no import edge into shell-core). */
export function createRegistrationLiveFacts(
  sm: RegistrationManagerReader,
  proxyTransport: (transport: TransportInstanceSpec['transport']) => 'ssh' | 'http',
): (id: string) => LiveRegistrationState | null {
  return id => {
    const spec = sm.getInstance(id)
    const attempt = sm.getAttemptFacts(id)
    if (spec === undefined || attempt === null) return null
    const status = sm.status(id)
    const url = status?.phase === 'ready' ? sm.readyUrl(id) : null
    return {
      spec,
      incarnation: attempt.state,
      transportGen: attempt.tunnelEpoch,
      transport: proxyTransport(spec.transport),
      ready:
        url === null ? null : { url, socketPath: sm.readySocketPath(id), health: status?.link?.state ?? 'healthy' },
    }
  }
}
