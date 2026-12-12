/**
 * Fake-host identity generations for the desktop transport suites.
 *
 * The ordered chain lives in the zero-dependency wire leaf; a suite names the generation
 * its fake node:http host models instead of re-hardcoding "the" identity URL. Earlier arms
 * answer 404 so the production chain must fall through.
 */
import { hostIdentityArm, hostIdentityArmValue, type HostIdentityArmRole } from '@dsh-chamber/dsh-chamber-wire/host-identity'

export type HostIdentityGeneration = HostIdentityArmRole

/** The one identity arm a generation registers (all earlier arms answer 404). */
export function identityMethodFor(generation: HostIdentityGeneration): string {
  return hostIdentityArm(generation).method
}

/** The request URL path of a generation's one identity arm (`/api/<method>`). */
export function identityPathFor(generation: HostIdentityGeneration): string {
  return `/api/${identityMethodFor(generation)}`
}

/** True when a request URL names the generation's identity arm. */
export function isIdentityRequest(url: string | undefined, generation: HostIdentityGeneration): boolean {
  return url === identityPathFor(generation)
}

/** The valid server-response body a fake host answers the generation's arm with. */
export function identityAnswerBody(
  generation: HostIdentityGeneration,
  rpcId: string,
  options: { value?: boolean; sessionValue?: unknown } = {},
): string {
  return JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: hostIdentityArmValue(generation, options) } })
}
