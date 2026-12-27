/** Gateway auto-sync and manual requests use the same target-fenced upload.
 * Build immutable paths once. The sync leg reads the current artifacts on demand. */
import path from 'node:path'
import type { ActiveRegistrationRegistry } from './active-registration.ts'
import { createGatewaySyncLeg } from './gateway-plugin-sync.ts'
import { createReadyEdgeRetryScheduler } from './ready-edge-retry.ts'
import type { TransportManager } from './transport-manager.ts'
import type { ChamberHostPackageSeed } from './plugin-sync.ts'

interface Options {
  sm: Pick<TransportManager, 'getInstance' | 'getAttemptFacts' | 'readyUrl'>
  registrations: ActiveRegistrationRegistry
  seeds: readonly ChamberHostPackageSeed[]
  logTag: string
  isQuitting: () => boolean
}
export function createGatewayHostPackages({ sm, registrations, seeds, logTag, isQuitting }: Options) {
  const sources = seeds.map(({ packageName: name, sourceDir }) => ({
    name,
    packageJsonPath: path.join(sourceDir, 'package.json'),
    distIndexPath: path.join(sourceDir, 'dist', 'index.js'),
  }))
  const syncGatewayChamberPluginsFor = createGatewaySyncLeg({
    getInstance: id => sm.getInstance(id),
    registrations,
    attemptFactsFor: id => sm.getAttemptFacts(id),
    packageSources: () => sources,
    logger: { warn: message => console.warn(message), log: message => console.log(message) },
  })
  // G-11.3: the automatic ready-edge sync goes through the bounded retry scheduler
  // (first attempt + up to 3 retries at 1s/5s/15s). The manual IPC keeps the bare leg
  // contract above; the scheduler observes the leg's real result in the outer wrapper.
  const readyTargetFingerprint = (id: string, tunnelEpoch: number): string => `${tunnelEpoch}:${sm.readyUrl(id) ?? ''}`
  const readyEdgeRetry = createReadyEdgeRetryScheduler({
    sync: async (id, expected) => {
      const attempt = sm.getAttemptFacts(id)
      if (attempt === null) return null
      const targetFingerprint = readyTargetFingerprint(id, attempt.tunnelEpoch)
      if (targetFingerprint !== expected) return null
      const result = await syncGatewayChamberPluginsFor(id)
      if (result === null) return null
      return {
        ok: result.failed !== true,
        targetFingerprint,
        ...(result.error === undefined ? {} : { error: result.error }),
      }
    },
    isQuitting,
    log: (level, message) => {
      if (level === 'warn') console.warn(`${logTag} ${message}`)
      else if (level === 'error') console.error(`${logTag} ${message}`)
      else console.log(`${logTag} ${message}`)
    },
  })
  const scheduleGatewayPluginSyncFor = (id: string): void => {
    const attempt = sm.getAttemptFacts(id)
    if (attempt === null) return
    readyEdgeRetry.trigger(id, readyTargetFingerprint(id, attempt.tunnelEpoch))
  }

  return { syncGatewayChamberPluginsFor, scheduleGatewayPluginSyncFor, readyEdgeRetry }
}
