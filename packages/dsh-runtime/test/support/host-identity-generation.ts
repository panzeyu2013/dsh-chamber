/**
 * Fake-host identity generations for the activation-probe suites.
 *
 * The ordered chain and its answer values live in the zero-dependency wire leaf; this
 * helper only maps a generation to the one arm that answers. Earlier arms answer 404 so
 * the production chain must fall through. `identityValueFor` is the leaf-owned value source.
 */
import { hostIdentityArm, hostIdentityArmValue, type HostIdentityArmRole } from '@dsh-chamber/dsh-chamber-wire/host-identity'

export type HostIdentityGeneration = HostIdentityArmRole

/** The one identity arm a generation registers (all earlier arms answer 404). */
export function identityMethodFor(generation: HostIdentityGeneration): string {
  return hostIdentityArm(generation).method
}

/** The successful value of a generation's arm (leaf-owned shape). */
export function identityValueFor(
  generation: HostIdentityGeneration,
  options: { value?: boolean; sessionValue?: unknown } = {},
): unknown {
  return hostIdentityArmValue(generation, options)
}
