/**
 * Gateway apply projection for the desktop-synced chamber host packages.
 *
 * Provisioning and applying are different facts. The desktop sync leg only fills the
 * seed cache (`<stateDir>/chamber-plugins/<slug>/`) and NEVER restarts the managed dsh,
 * so after a sync the cache can be newer than the copy the RUNNING dsh actually loaded.
 * This module answers the second fact for `GET /chamber/plugins` as ONE snapshot:
 *
 *   - `hostState` is the managed dsh `connectionState` at request time (null = unknown).
 *     It is the ONLY proof that a running dsh loaded a copy: never claim "applied"
 *     without it being ready/degraded. The gateway reports the fact; the renderer owns
 *     the apply-state derivation.
 *   - `items[]` carries each package's cached `version` and `restartPending`: the cache
 *     copy vs the copy a loader would resolve from the managed home (`true` = their disk
 *     states differ — a restart or the next spawn changes what is loaded; `false` =
 *     equal; `null` = undeterminable). Both fields come from ONE cache read; the two
 *     declared files are still not sampled atomically, and PUT publishes dist first, so a
 *     racing PUT can surface the old manifest with the new dist (version old, pending true).
 *
 * Which copy the loader resolves: Node searches `<profile>/node_modules` before the
 * module-fallback `<dshHome>/profiles/node_modules`, so a LEGACY copy shadows the
 * fallback one. The candidate list is single-sourced by the control plane
 * (`seededHostPackageDirs`, the same helper the seeder and the legacy migration use):
 * the FIRST existing candidate decides, and a read failure there is undeterminable —
 * never a fall-through to the next candidate.
 *
 * The comparison is the `dist/index.js` bytes plus the manifest RESOLUTION subset
 * (`type`/`main`/`exports`/`imports`) by deep equality — object key order is not
 * semantics; `version`/`description` are ignored, so a cache re-upload that only
 * bumps metadata is not reported as a pending restart (the separate cache-version
 * drift the renderer derives takes precedence for that case).
 *
 * Reads are bounded and no-follow through the shared private-file primitive. The seeded-
 * copy comparison is REQUIRING 0600 and never tightens on POSIX (ownerPrivateReadOptions;
 * Windows has no POSIX mode semantics, so the ACL is the boundary and no required-mode
 * check applies); it NEVER throws (absent/torn/unsafe copy or safe mode projects `null`).
 * The seed CACHE is read under the listing discipline: a mode drift is tightened 0600
 * then read on POSIX (self-heal, so a restored backup heals), while an unsafe/tampered
 * cache leaf (symlink, unreadable) is thrown — the route does not swallow it, so the read
 * stays fail-loud (500, never a synthesized 200 all-null body). An absent or torn cache
 * (missing declared file) is a normal null projection.
 *
 * One call reads every package's cache/disk state and samples `hostState` LAST within
 * the same request. The hostState pairing is not atomic — a restart edge between the
 * disk reads and the state sample can leave a stale pair — so the renderer treats
 * `hostState` as the only apply proof and resolves a mismatch conservatively.
 *
 * Known limit: a complete legacy copy is compared like any other candidate; an EXISTING but
 * incomplete/unreadable legacy copy projects `null` (the first existing candidate decides, no
 * fall-through) even though the next spawn removes it and re-seeds the fallback; the reader
 * reports only what it can prove.
 */

import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  HOST_PACKAGE_SEED_FILES,
  ownerPrivateReadOptions,
  seededHostPackageDirs,
  type HostPackageSeedFile,
} from '@dsh-chamber/control-plane'
import { SYNCED_FILE_MAX_BYTES, SYNCABLE_HOST_PACKAGES, syncedSourceDir } from './plugins.ts'
import { MANAGED_DSH_HOME_DIR } from './plugins-installed.ts'
import { readPrivateTextOrNull } from './private-read.ts'

/** One package's apply snapshot: the cached version plus the disk comparison. */
export interface ChamberPluginsApplyItem {
  name: string
  version: string | null
  restartPending: boolean | null
}

/** The non-secret apply projection of `GET /chamber/plugins`: the managed dsh state at
 *  request time plus one apply snapshot per syncable host package. */
export interface ChamberPluginsApplyProjection {
  hostState: string | null
  items: ChamberPluginsApplyItem[]
}

/** The route-injected projection: sampled once per `GET /chamber/plugins`. */
export type ChamberPluginsApply = () => ChamberPluginsApplyProjection

export interface ChamberPluginsApplyOptions {
  /** Gateway state root; the managed home is `<stateDir>/dsh-home`. */
  stateDir: string
  /** The managed dsh connection state at request time (null = unknown/not assigned). */
  hostState: () => string | null
  /** The resolved safe-mode fact for THIS spawn. The host resolves it ONCE and passes the
   *  SAME value it gives createControlPlane, so seeding and this projection can never
   *  disagree. Required: there is no second env-resolution path here. */
  safeMode: boolean
}

/** Read one seed file of one copy (bounded, no-follow, REQUIRED 0600 on POSIX — a GET
 *  never tightens a mode; Windows relies on its ACL boundary); null on ANY failure,
 *  including a looser POSIX mode. */
function readCopyFile(dir: string, relative: HostPackageSeedFile): string | null {
  try {
    return readPrivateTextOrNull(join(dir, relative), {
      ...ownerPrivateReadOptions(0o600),
      maxBytes: SYNCED_FILE_MAX_BYTES[relative],
    })
  } catch {
    return null
  }
}

/** Read one SEED-CACHE file: absent (ENOENT) = a normal null (not synced yet); a POSIX
 *  mode drift is tightened 0600 then read (the cache-listing hygiene, so a restored
 *  backup heals); any other failure propagates = the read fails loud (500), never a
 *  silent null. */
function readCacheFile(dir: string, relative: HostPackageSeedFile): string | null {
  return readPrivateTextOrNull(join(dir, relative), {
    ...ownerPrivateReadOptions(0o600, { tighten: true }),
    maxBytes: SYNCED_FILE_MAX_BYTES[relative],
  })
}

/** Read every declared file of the cache copy; null when the cache is absent/torn (ENOENT). */
function readCacheCopy(dir: string): Record<HostPackageSeedFile, string> | null {
  const files = {} as Record<HostPackageSeedFile, string>
  for (const relative of HOST_PACKAGE_SEED_FILES) {
    const text = readCacheFile(dir, relative)
    if (text === null) return null
    files[relative] = text
  }
  return files
}

/** Read every declared seed file of one copy; null when any is absent/unreadable/torn. */
function readCopy(dir: string): Record<HostPackageSeedFile, string> | null {
  const files = {} as Record<HostPackageSeedFile, string>
  for (const relative of HOST_PACKAGE_SEED_FILES) {
    const text = readCopyFile(dir, relative)
    if (text === null) return null
    files[relative] = text
  }
  return files
}

/** A manifest must be a JSON object to carry a resolution subset; anything else is
 *  unreadable evidence for this comparison. */
function parseManifestObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/** The manifest fields the loader resolves/executes by. version/description (and every
 *  other field) are metadata, not load semantics, so they never make a restart pending. */
function resolutionSubset(manifest: Record<string, unknown>): unknown[] {
  return [manifest['type'] ?? null, manifest['main'] ?? null, manifest['exports'] ?? null, manifest['imports'] ?? null]
}

/** true = the copies differ in what the loader resolves/executes; false = equal;
 *  null = either copy is torn (missing declared file or unparseable manifest). */
function copiesDiffer(
  cache: Record<HostPackageSeedFile, string>,
  seed: Record<HostPackageSeedFile, string>,
): boolean | null {
  for (const relative of HOST_PACKAGE_SEED_FILES) {
    if (relative === 'package.json') {
      const cacheManifest = parseManifestObject(cache[relative])
      const seedManifest = parseManifestObject(seed[relative])
      if (cacheManifest === null || seedManifest === null) return null
      if (!isDeepStrictEqual(resolutionSubset(cacheManifest), resolutionSubset(seedManifest))) return true
    } else if (cache[relative] !== seed[relative]) {
      return true
    }
  }
  return false
}

/** Does this resolution candidate exist at all? null = cannot decide, and a cannot-decide
 *  answer must NOT fall through to the next candidate (only a definitive absence may). */
function existsNoFollow(path: string): boolean | null {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    return null
  }
}

/** One package's snapshot: version always (safe mode does not hide the cache fact),
 *  restartPending only when the disk comparison is provable. A cache leaf that fails to
 *  read throws (the read fails loud); the seeded-copy comparison degrades to null. */
function seedSnapshot(
  stateDir: string,
  dshHome: string,
  packageName: string,
  safeMode: boolean,
): { version: string | null; restartPending: boolean | null } {
  const cache = readCacheCopy(syncedSourceDir(stateDir, packageName))
  if (cache === null) return { version: null, restartPending: null }
  const manifest = parseManifestObject(cache['package.json'])
  const version =
    manifest !== null && typeof manifest['version'] === 'string' && manifest['version'] !== ''
      ? manifest['version']
      : null
  if (safeMode) return { version, restartPending: null }
  const { legacy, fallback } = seededHostPackageDirs(dshHome, packageName)
  let seedDir: string | null = null
  for (const candidate of [legacy, fallback]) {
    const exists = existsNoFollow(candidate)
    if (exists === null) return { version, restartPending: null }
    if (exists) {
      seedDir = candidate
      break
    }
  }
  // Cache present + no seeded copy yet: the next spawn seeds and loads the cache, so a
  // restart/next start WOULD change what is loaded.
  if (seedDir === null) return { version, restartPending: true }
  const seed = readCopy(seedDir)
  if (seed === null) return { version, restartPending: null }
  return { version, restartPending: copiesDiffer(cache, seed) }
}

/**
 * Build the apply projection for the syncable chamber host packages (derived from the
 * control-plane registry via the gateway seed cache module). One call reads the managed
 * home for every package and samples `hostState` live for that call.
 */
export function createChamberPluginsApply(options: ChamberPluginsApplyOptions): ChamberPluginsApply {
  const dshHome = join(options.stateDir, MANAGED_DSH_HOME_DIR)
  return () => {
    const items: ChamberPluginsApplyItem[] = []
    // Safe mode skips seeding for this process, so a seeded copy proves nothing about
    // this boot: every pending fact is undeterminable. The host passes the SAME resolved
    // boolean it gives createControlPlane; the cache version is still reported.
    for (const descriptor of SYNCABLE_HOST_PACKAGES) {
      items.push({
        name: descriptor.name,
        ...seedSnapshot(options.stateDir, dshHome, descriptor.name, options.safeMode),
      })
    }
    // Sample the connection state LAST, still within this one request (the caller samples
    // once per call). The disk facts and the state are read non-atomically; a restart edge
    // in between can stale the pair, which the renderer resolves conservatively.
    let hostState: string | null = null
    try {
      hostState = options.hostState()
    } catch {
      hostState = null
    }
    return { hostState, items }
  }
}
