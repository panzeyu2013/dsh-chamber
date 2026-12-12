/** Runtime-validated faces for the desktop open-in capability projection. */

/** One launchable app as reported by the main-process bridge. */
export interface OpenInApp {
  id: string
  /** Stable presentation family. Unknown families use a neutral app treatment. */
  displayKind: string
  /** True when the app can open a remote source reached over SSH. Target
   * kind (`dsh` / `gateway`) is orthogonal to that transport capability. */
  remoteCapable: boolean
  /** True when the app is installed/available right now. */
  available: boolean
  remoteOnly?: true
}

/** Both pools present entries in order. An unknown snapshot differs from a known empty one. */
export function sameOpenInApps(left: readonly OpenInApp[] | null, right: readonly OpenInApp[] | null): boolean {
  if (left === right) return true
  if (left === null || right === null || left.length !== right.length) return false
  return left.every((entry, index) => {
    const other = right[index]
    return (
      other !== undefined &&
      entry.id === other.id &&
      entry.displayKind === other.displayKind &&
      entry.available === other.available &&
      entry.remoteCapable === other.remoteCapable &&
      entry.remoteOnly === other.remoteOnly
    )
  })
}

export interface OpenInSource {
  /** Chamber view id (`local` | `dsh-<id>` | `gateway-<id>` | legacy `ssh-<id>`). */
  sourceId: string
  /** Main-process instance id (`local` | raw registry id). */
  instanceId: string
  local: boolean
  /** Exact per-entry transport; HTTP sources cannot use vscode-remote. */
  transport: 'local' | 'ssh' | 'http'
}

export type OpenInResult = { ok: true } | { ok: false; error: string }

export interface OpenInLaunchRequest {
  appId: string
  instanceId: string
  path: string
  sourceFingerprint: string
}

const CAPABILITY_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
// Mirrors desktop transport-provider.ts INSTANCE_ID_PATTERN and renderer
// transport-source.ts RAW_INSTANCE_ID_PATTERN; browser packages cannot import
// the desktop/cp authorities, so keep the bytes equal.
const INSTANCE_ID = /^(?!local$)[A-Za-z0-9_-]{1,64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Stable text for an IPC rejection — the hostile-value projection is the
 *  sidebar’s shared `describeThrown` (single source): error formatting is itself
 *  an exception boundary, so hostile values never become a new unhandled rejection. */
export { describeThrown as describeOpenInError } from '@dsh-chamber/dsh-chamber-client-core'

/**
 * Validate the untyped IPC projection one entry at a time: invalid entries are
 * discarded without erasing valid siblings. Duplicate ids keep the first valid
 * entry; a non-array envelope is an unknown state and returns null.
 */
export function parseOpenInApps(value: unknown): OpenInApp[] | null {
  let length: number
  try {
    if (!Array.isArray(value)) return null
    length = value.length
  } catch {
    return null
  }
  const parsed: OpenInApp[] = []
  const seen = new Set<string>()
  for (let index = 0; index < length; index += 1) {
    let entry: unknown
    try {
      entry = value[index]
    } catch {
      // A hostile array slot is one malformed entry, not a reason to erase valid siblings.
      continue
    }
    if (!isRecord(entry)) continue
    let id: unknown
    let displayKind: unknown
    let remoteCapable: unknown
    let available: unknown
    let remoteOnly: unknown
    try {
      ;({ id, displayKind, remoteCapable, available, remoteOnly } = entry)
    } catch {
      // Keep the validator's per-entry fail-closed promise even for hostile getters.
      continue
    }
    if (typeof id !== 'string' || !CAPABILITY_TOKEN.test(id) || seen.has(id)) continue
    if (typeof displayKind !== 'string' || !CAPABILITY_TOKEN.test(displayKind)) continue
    if (typeof remoteCapable !== 'boolean' || typeof available !== 'boolean') continue
    if (remoteOnly !== undefined && (remoteOnly !== true || !remoteCapable)) continue
    seen.add(id)
    parsed.push({ id, displayKind, remoteCapable, available, ...(remoteOnly === true ? { remoteOnly } : {}) })
  }
  return parsed
}

/** Validate the untrusted async IPC result before the UI reads its error field. */
export function parseOpenInResult(value: unknown): OpenInResult | null {
  if (!isRecord(value)) return null
  try {
    if (value.ok === true) return { ok: true }
    if (value.ok === false && typeof value.error === 'string' && value.error !== '') {
      return { ok: false, error: value.error }
    }
  } catch {
    return null
  }
  return null
}

/** Strict chamber view-id + transport parser. `ssh-local` must NOT become the
 *  privileged local instance after the renderer strips the view prefix. */
export function parseOpenInSource(value: unknown, transport: unknown): OpenInSource | null {
  if (value === 'local') {
    return transport === 'local' ? { sourceId: 'local', instanceId: 'local', local: true, transport: 'local' } : null
  }
  if (typeof value !== 'string' || (transport !== 'ssh' && transport !== 'http')) return null
  const prefix = ['dsh-', 'gateway-', 'ssh-'].find(candidate => value.startsWith(candidate))
  if (prefix === undefined) return null
  const instanceId = value.slice(prefix.length)
  if (!INSTANCE_ID.test(instanceId)) return null
  return { sourceId: value, instanceId, local: false, transport }
}

/** Validate the immutable boot-bound source proof before a button is registered:
 *  this check pins the proof format and rejects renderer-derived identities. */
export function parseOpenInSourceFingerprint(source: OpenInSource, value: unknown): string | null {
  if (source.local) return value === 'local' ? 'local' : null
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null
}

/** Preserve the fingerprint captured by THIS boot: an old header button must keep
 *  sending its old proof so main can reject it instead of retargeting. */
export function buildOpenInLaunchRequest(
  appId: string,
  source: OpenInSource,
  path: string,
  sourceFingerprint: string,
): OpenInLaunchRequest {
  return { appId, instanceId: source.instanceId, path, sourceFingerprint }
}
