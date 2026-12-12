/**
 * Fake-host identity generations for the probe suites.
 *
 * The ordered chain lives in the zero-dependency wire leaf; tests name the generation
 * their fake host models and read the one method that answers. Earlier arms deliberately
 * 404 so the production chain must fall through. `answerIdentity` is the one answer-shape
 * source for every fake host; a test never re-hardcodes "the" identity method or value.
 */
import {
  hostIdentityArm,
  hostIdentityArmValue,
  type HostIdentityArmRole,
} from '@dsh-chamber/dsh-chamber-wire/host-identity'
import { jsonResponse } from './utils.ts'

export type HostIdentityGeneration = HostIdentityArmRole

/** The one identity arm a generation registers (all earlier arms answer 404). */
export function identityMethodFor(generation: HostIdentityGeneration): string {
  return hostIdentityArm(generation).method
}

export interface IdentityRouteEntry {
  body: { rpcId: string; method: string }
}

/**
 * The one fake-host answer for a generation. `shape: 'damaged'` yields a non-canonical
 * 200 value (the terminal / no-descend negative case); `options` controls true/false and
 * the legacy items value.
 */
export function answerIdentity(
  entry: IdentityRouteEntry,
  generation: HostIdentityGeneration,
  shape: 'ok' | 'damaged' = 'ok',
  options: { value?: boolean; sessionValue?: unknown } = {},
): { method: string; response: Response } {
  const method = identityMethodFor(generation)
  const value = shape === 'ok' ? hostIdentityArmValue(generation, options) : { damaged: true }
  return { method, response: jsonResponse({ type: 'server-response', rpcId: entry.body.rpcId, result: { ok: true, value } }) }
}

/** A `routeHost()` handler map where exactly the generation's arm answers. */
export function generationRoutes(
  generation: HostIdentityGeneration,
  options: { value?: boolean; sessionValue?: unknown; shape?: 'ok' | 'damaged'; onAnswer?: (method: string) => void } = {},
): Record<string, (entry: IdentityRouteEntry) => Promise<Response>> {
  const method = identityMethodFor(generation)
  return {
    [method]: async (entry) => {
      options.onAnswer?.(method)
      return answerIdentity(entry, generation, options.shape ?? 'ok', options).response
    },
  }
}
