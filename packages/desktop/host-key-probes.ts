import type { HostKeyTarget } from './known-hosts.ts'
import type { HostKeyProjection } from './transport-provider.ts'

/** The trust IPC accepts only a probe recorded within this window. */
export const HOST_KEY_PROBE_TTL_MS = 5 * 60_000

/** Host-key trust state for one target (non-secret projection). */
export type HostKeyState = 'unknown' | 'known' | 'changed' | 'unavailable'

/** Outcome of one self-proof probe — everything needed to render + trust (non-secret). */
export interface HostKeyProbeOutcome {
  state: HostKeyState
  type: string | null
  blob: string | null
  /** SHA256:… fingerprint(s) of the key the host presented (empty when unavailable). */
  fingerprints: string[]
  /** Trusted fingerprints already on file for this target (changed state). */
  previousFingerprints: string[]
  changed: boolean
  probedAt: number
  /** Non-secret failure detail (unavailable state only). */
  reason?: string
}

// Connection ids can refer to the same app file and host:port. The last probe
// STARTED owns that endpoint's trust decision, even for identical timestamps.
// Each completion fills only its own slot. A superseded slot is unreachable.
interface ProbeSlot {
  outcome: HostKeyProbeOutcome | null
}
const probeRegistry = new Map<string, Map<string, ProbeSlot>>()

function probeKeyFor(target: HostKeyTarget): string {
  return target.host + '\u0000' + String(target.sshPort ?? 22)
}

export function beginHostKeyProbe(file: string, target: HostKeyTarget): ProbeSlot {
  let byTarget = probeRegistry.get(file)
  if (!byTarget) {
    byTarget = new Map()
    probeRegistry.set(file, byTarget)
  }
  const slot = { outcome: null }
  byTarget.set(probeKeyFor(target), slot)
  return slot
}

export function recordHostKeyProbe(file: string, target: HostKeyTarget, outcome: HostKeyProbeOutcome): void {
  beginHostKeyProbe(file, target).outcome = outcome
}

export function observedHostKey(file: string, target: HostKeyTarget): HostKeyProbeOutcome | null {
  return probeRegistry.get(file)?.get(probeKeyFor(target))?.outcome ?? null
}

/** The most recent probe within TTL, or null (expired/absent). */
export function lastHostKeyProbe(
  knownHostsFile: string,
  target: HostKeyTarget,
  now: number = Date.now(),
): HostKeyProbeOutcome | null {
  const outcome = observedHostKey(knownHostsFile, target)
  if (outcome === null) return null
  const age = now - outcome.probedAt
  return age >= 0 && age <= HOST_KEY_PROBE_TTL_MS ? outcome : null
}

/** Project a probe outcome onto the non-secret status field. */
export function toHostKeyProjection(outcome: HostKeyProbeOutcome): HostKeyProjection {
  return {
    state: outcome.state,
    fingerprints: [...outcome.fingerprints],
    ...(outcome.changed ? { changed: true } : {}),
    // previousFingerprints is a CHANGED-state field (see HostKeyProjection): projecting it for a
    // known key rendered「原指纹」and「主机指纹」with the SAME value, which reads like a rotation
    // when nothing rotated.
    ...(outcome.changed && outcome.previousFingerprints.length > 0
      ? { previousFingerprints: [...outcome.previousFingerprints] }
      : {}),
  }
}
