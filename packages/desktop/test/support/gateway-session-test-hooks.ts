/**
 * Shared test fixtures for the gateway-session surface of the two provider
 * suites (test/transport/ssh-provider-endpoint-auth.test.ts — gateway reached through the ssh tunnel —
 * and test/gateway/gateway-provider.test.ts — direct http). Bare helper
 * file, not a test: the desktop test script enumerates suites explicitly.
 * Packaging: lives under test/support/, so the root
 * `*.ts` collection glob never picks it up — no build.files negate needed.
 */
import { GATEWAY_RUNTIME_IDENTITY } from '../../gateway-provider.ts'
import type { GatewaySessionProviderHooks } from '../../gateway-provider.ts'

export const GATEWAY_RUNTIME_STATUS = { kind: GATEWAY_RUNTIME_IDENTITY, connectionState: 'stopped' }

/** Complete a partial gateway-session hooks object with a per-test closure
 *  session state (generation / cached cookie / invalidation). */
export function completeGatewaySessionHooks(partial: GatewaySessionProviderHooks): GatewaySessionProviderHooks {
  if (partial.ensureSession === undefined) throw new TypeError('test session hooks require ensureSession')
  let generation = 0
  let cached: string | null = null
  return {
    ensureSession: async (origin, password) => {
      const result = await partial.ensureSession!(origin, password)
      if (result.ok) cached = result.cookie
      return result
    },
    generation: partial.generation ?? (() => generation),
    setRegistrationAuthProof: partial.setRegistrationAuthProof ?? (() => {}),
    cachedCookie: origin => partial.cachedCookie?.(origin) ?? cached,
    invalidate: origin => {
      generation += 1
      cached = null
      partial.invalidate?.(origin)
    },
  }
}
