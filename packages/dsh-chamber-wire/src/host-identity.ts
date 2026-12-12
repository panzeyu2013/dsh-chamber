/**
 * Host-identity wire single source (design 02 §3.2, design 18 §3.4): the ordered chain of
 * zero-argument identity arms every chamber probe walks, with their generations, payloads,
 * response caps and accept predicates. Zero runtime dependencies and no node/electron
 * imports, so control-plane, dsh-runtime, the desktop sidecar and the gateway all consume
 * the same table instead of hand-copying method names or order.
 *
 * The order is the wire contract: current `desktopFiles/canOpen` (DesktopFiles capability),
 * previous `session/canOpenWorkspacePath` (SessionController identity), then the legacy
 * `session/list` probe (its response grows with session data; readiness must not use it —
 * the desktop verifyUp leg treats a positive legacy answer as signature evidence only).
 * An HTTP 404 marks ONE arm absent; a 200 whose envelope/value is malformed is terminal.
 */

/** The ordered identity arms. `legacy` is the session-data probe (signature evidence only). */
export type HostIdentityArmRole = 'current' | 'previous' | 'legacy'

/**
 * The two fixed-size identity arms (never the session-data probe), and the single source for a
 * projected host-generation diagnostic (`hostArm` on a transport status/verify result):
 * 'previous' = the remote answered the previous-generation identity and must be upgraded first;
 * a ready host carries no arm. 'current' stays a valid diagnostic value but today's probe never
 * projects it (a ready edge clears the fact instead).
 */
export type HostIdentityFixedArmRole = Exclude<HostIdentityArmRole, 'legacy'>

/** The upstream generation each arm belongs to (symbolic: no version literal in source). */
export type HostIdentityGeneration = 'desktopFiles' | 'sessionController' | 'sessionList'

/** The role the activation gate requires for the host-identity probe row. */
export const HOST_IDENTITY_PROBE_ROLE = 'hostIdentity' as const
export type HostIdentityProbeRole = typeof HOST_IDENTITY_PROBE_ROLE

/** Body cap of a fixed-size identity arm (64 KiB; the boolean/number answer is tiny). */
export const HOST_PROBE_MAX_RESPONSE_BYTES = 64 * 1024

/** Body cap of the legacy session-data probe (1 MiB; its response grows with sessions). */
export const HOST_LEGACY_PROBE_MAX_RESPONSE_BYTES = 1024 * 1024

/** One arm of the ordered host-identity chain. */
export interface HostIdentityArm {
  /** Stable role: the ONLY key consumers switch on. */
  readonly role: HostIdentityArmRole
  /** Wire method name (`desktopFiles/canOpen`, `session/canOpenWorkspacePath`, `session/list`). */
  readonly method: string
  /** The upstream dsh generation that introduced the arm (diagnostic). */
  readonly generation: HostIdentityGeneration
  /** True for the two fixed-size boolean arms; false for the legacy session-data probe. */
  readonly fixedSize: boolean
  /** The exact zero-arg client-request payload. */
  readonly payload: () => unknown
  /** Per-call response-body cap. */
  readonly maxResponseBytes: number
  /** Accept predicate for an ok:true value. */
  readonly accept: (value: unknown) => boolean
}

/** Client-request payload of a zero-arg identity Remote (empty typed `args`). */
export function buildHostIdentityProbePayload(): { args: Record<string, never> } {
  return { args: {} }
}

/** Client-request payload of the legacy session/list probe (empty `_request` marker). */
export function buildLegacyHostProbePayload(): { args: { _request: Record<string, never> } } {
  return { args: { _request: {} } }
}

/**
 * The canonical legacy session/list answer shape: a PLAIN RECORD carrying an `items` array.
 * Any other ok:true value is a damaged legacy host and fails closed; shared so every
 * legacy-arm consumer applies the same predicate.
 */
export function isLegacyHostProbeValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Array.isArray((value as { items?: unknown }).items)
}

function isBooleanValue(value: unknown): boolean {
  return typeof value === 'boolean'
}

const currentArm = {
  role: 'current',
  method: 'desktopFiles/canOpen',
  generation: 'desktopFiles',
  fixedSize: true,
  payload: buildHostIdentityProbePayload,
  maxResponseBytes: HOST_PROBE_MAX_RESPONSE_BYTES,
  accept: isBooleanValue,
} as const satisfies HostIdentityArm

const previousArm = {
  role: 'previous',
  method: 'session/canOpenWorkspacePath',
  generation: 'sessionController',
  fixedSize: true,
  payload: buildHostIdentityProbePayload,
  maxResponseBytes: HOST_PROBE_MAX_RESPONSE_BYTES,
  accept: isBooleanValue,
} as const satisfies HostIdentityArm

const legacyArm = {
  role: 'legacy',
  method: 'session/list',
  generation: 'sessionList',
  fixedSize: false,
  payload: buildLegacyHostProbePayload,
  maxResponseBytes: HOST_LEGACY_PROBE_MAX_RESPONSE_BYTES,
  accept: isLegacyHostProbeValue,
} as const satisfies HostIdentityArm

/** The ordered chain every consumer walks (current → previous → legacy). */
export const HOST_IDENTITY_ARMS = [currentArm, previousArm, legacyArm] as const

/** The two fixed-size arms: the only arms that may grant readiness. */
export const HOST_IDENTITY_FIXED_ARMS = [currentArm, previousArm] as const

/** The current identity method (compat constant; prefer hostIdentityArm('current').method). */
export const HOST_IDENTITY_METHOD = currentArm.method

/** The previous-generation identity method (compat constant). */
export const LEGACY_HOST_IDENTITY_METHOD = previousArm.method

/** The legacy session/list probe method (compat constant). */
export const LEGACY_HOST_PROBE_METHOD = legacyArm.method

/** The ordered fixed-size identity method names (current then previous). */
export const HOST_IDENTITY_METHODS = [currentArm.method, previousArm.method] as const

/** Look up one arm by role; the closed role union makes a miss a type error at compile time. */
export function hostIdentityArm(role: HostIdentityArmRole): HostIdentityArm {
  switch (role) {
    case 'current':
      return currentArm
    case 'previous':
      return previousArm
    case 'legacy':
      return legacyArm
  }
}

/** Resolve one arm role to its wire method. */
export function hostIdentityArmMethod(role: HostIdentityArmRole): string {
  return hostIdentityArm(role).method
}

/** Resolve one identity method to its arm; null when the method is not part of the chain. */
export function hostIdentityArmForMethod(method: string): HostIdentityArm | null {
  return HOST_IDENTITY_ARMS.find(arm => arm.method === method) ?? null
}

/** True when a method is one of the ordered identity arms. */
export function isHostIdentityMethod(method: string): boolean {
  return hostIdentityArmForMethod(method) !== null
}

/** True when a method is one of the two fixed-size identity arms (never the legacy probe). */
export function isFixedSizeHostIdentityMethod(method: string): boolean {
  return HOST_IDENTITY_FIXED_ARMS.some(arm => arm.method === method)
}

/**
 * The valid ok:true value of one arm: a boolean for the fixed-size arms (true and false are
 * equally healthy) and the canonical `{items}` record for the legacy session-data probe.
 * Shared by probe/fake-host helpers so a test never invents a generation's answer shape.
 */
export function hostIdentityArmValue(
  role: HostIdentityArmRole,
  options: { value?: boolean; sessionValue?: unknown } = {},
): unknown {
  return hostIdentityArm(role).fixedSize ? (options.value ?? true) : (options.sessionValue ?? { items: [] })
}

/**
 * The identity arms this chamber build can co-run with (design 09 §4). The chain keeps
 * the previous/legacy arms for diagnostics and signature evidence; COMPATIBILITY is a
 * consumer policy: a remote host answering only an older arm is an unsupported
 * cross-generation host and must never become ready.
 */
export const HOST_IDENTITY_COMPATIBLE_ARMS = ['current'] as const

/** True when `role` is a compatible identity arm (the readiness floor). */
export function isCompatibleHostIdentityArm(role: HostIdentityArmRole): boolean {
  return (HOST_IDENTITY_COMPATIBLE_ARMS as readonly HostIdentityArmRole[]).includes(role)
}
