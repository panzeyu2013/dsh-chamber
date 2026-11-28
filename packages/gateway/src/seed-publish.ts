/**
 * The seed-cache publish order (design 17 §10.2): a PUT must land the artifacts before
 * the manifest (the commit mark), so an interrupted publish leaves a readable OLD
 * manifest and never a new manifest paired with missing bytes. Pure and behaviorally
 * testable — the writer in plugins.ts only iterates this order.
 */

import { HOST_PACKAGE_SEED_FILES, type HostPackageSeedFile } from '@dsh-chamber/control-plane'

/** The declared publish order: artifacts first, the manifest commit mark LAST. */
export const SEED_PUBLISH_ORDER: readonly HostPackageSeedFile[] = [...HOST_PACKAGE_SEED_FILES].sort(
  (a, b) => Number(a === 'package.json') - Number(b === 'package.json'),
)

/** Order a target list by SEED_PUBLISH_ORDER (artifacts first, manifest last). */
export function publishOrder<T extends { readonly relative: HostPackageSeedFile }>(targets: readonly T[]): T[] {
  return [...targets].sort((a, b) => SEED_PUBLISH_ORDER.indexOf(a.relative) - SEED_PUBLISH_ORDER.indexOf(b.relative))
}
