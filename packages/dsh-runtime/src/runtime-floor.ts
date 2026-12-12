/**
 * Managed-runtime compatibility floor (design 18 §3.4/§3.5). Pure: no IO, no electron.
 * The floor is OWNER-supplied (desktop: the packaged builtin version derived from the
 * committed runtime lock; gateway: its shipped dshAnchorVersion) — this module never
 * contains a version literal.
 */
import { compareSemverAsc, isSafeVersion } from './version-safety.ts'

export type RuntimeFloorVerdict = { ok: true } | { ok: false; reason: string }

/** True when `version` is at or above `floor`; equal passes (the floor is inclusive). */
export function runtimeMeetsCompatibilityFloor(version: string | null, floor: string | null): RuntimeFloorVerdict {
  if (floor === null) return { ok: true }
  if (!isSafeVersion(floor))
    return { ok: false, reason: `compatibility floor ${JSON.stringify(floor)} is not exact semver` }
  if (version === null || !isSafeVersion(version))
    return { ok: false, reason: `runtime version ${JSON.stringify(version)} is not exact semver` }
  if (compareSemverAsc(version, floor) < 0) {
    return { ok: false, reason: `${version} is below the compatibility floor ${floor}` }
  }
  return { ok: true }
}

/**
 * The ONE refusal rendering shared by every floor seam (design 18 §3.4): the verdict
 * reason is the only version/floor sentence; callers pass a context label and their
 * own action suffix. A seam can never re-derive a second sentence that drifts.
 */
export function formatRuntimeFloorRefusal(
  subject: string,
  failure: Extract<RuntimeFloorVerdict, { ok: false }>,
): string {
  return `${subject}: ${failure.reason}`
}

/** Throwing form for spawn seams that must fail loudly. */
export function assertRuntimeMeetsCompatibilityFloor(version: string | null, floor: string | null): void {
  const verdict = runtimeMeetsCompatibilityFloor(version, floor)
  if (!verdict.ok)
    throw new Error(
      formatRuntimeFloorRefusal(`dsh runtime ${version ?? '(unknown)'} cannot run with this chamber build`, verdict),
    )
}
