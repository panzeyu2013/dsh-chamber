/** One authority for persisted source proofs and live source incarnations. */
import { NotificationSourceIncarnations, NotificationSourceProofs } from './notifications.ts'
import { notificationSourceProofsFilePath, notificationSourceProofsSeam } from './notification-source-proof-store.ts'
import type { TransportInstanceSpec } from './transport-provider.ts'

export const notificationSourceProofs = new NotificationSourceProofs()
export const notificationSourceIncarnations = new NotificationSourceIncarnations()

export function resolveNotificationSources<T extends TransportInstanceSpec>(
  instances: readonly T[],
  options?: { retainMissing?: boolean },
) {
  return notificationSourceProofs.replaceRemoteInstances(instances, options)
}

export function synchronizeNotificationSources(
  instances: readonly (TransportInstanceSpec & { sourceFingerprint: string })[],
  options?: { retainMissing?: boolean },
): string[] {
  return notificationSourceIncarnations.replaceRemoteSources(
    instances.map(instance => ({
      sourceId: `${instance.kind}-${instance.id}`,
      fingerprint: instance.sourceFingerprint,
    })),
    options,
  )
}

export function initializeNotificationSourceRegistry(
  sm: {
    loadFailure(): string | null
    registryIncomplete(): boolean
    listInstances(): readonly TransportInstanceSpec[]
  },
  userData: string,
): void {
  notificationSourceProofs.attach(notificationSourceProofsSeam(notificationSourceProofsFilePath(userData)))
  const unhealthy = sm.loadFailure() !== null || sm.registryIncomplete()
  const options = { retainMissing: unhealthy }
  synchronizeNotificationSources(resolveNotificationSources(sm.listInstances(), options), options)
  if (!unhealthy) notificationSourceProofs.persist()
}

export function persistNotificationSourceProofs(): void {
  notificationSourceProofs.persist()
}
