/**
 * Gateway seed-cache for desktop-synced chamber host packages: they are not
 * shipped in the gateway, so a desktop uploads copies through the
 * authenticated `PUT /chamber/plugins`; the gateway caches them under
 * `<stateDir>/chamber-plugins/<name>/`, and every spawn re-seeds from this
 * cache. The cache holds the LAST-SYNCED desktop's copies: a fresh gateway
 * hosts a plain dsh whose activation probe derives from the ACTUAL cache
 * contents (empty cache = reduced base set, not a hostDomains flag).
 * Security: whitelisted registry-derived names only; package.json must parse
 * with a matching `name`; atomic 0600 no-follow writes under 0700 stateDir.
 * The gateway ships no packaged client plugin; only desktop-synced host packages.
 */

import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CHAMBER_HOST_PACKAGES,
  assertHostSeedInsertNaming,
  atomicWritePrivateFileNoFollow,
  ensurePrivateDirectoryNoFollow,
  ownerPrivateReadOptions,
} from '@dsh-chamber/control-plane'
import type { Logger } from '@dsh-chamber/control-plane'
import { HOST_DOMAIN_PROBE_NAMES } from '@dsh-chamber/dsh-runtime'
import { readPrivateTextOrNull } from './private-read.ts'
import { publishOrder } from './seed-publish.ts'
import {
  invalidInput,
  unsyncableMessage,
  validateUpload,
  MANIFEST_SEED_FILE,
  SYNCED_FILE_MAX_BYTES,
  SYNCED_PACKAGE_MAX_BYTES,
  SYNCED_PLUGIN_FILES,
  type SyncedPluginFiles,
} from './plugin-upload.ts'
export {
  SYNCED_PACKAGE_MAX_BYTES,
  SYNCED_ARTIFACT_MAX_BYTES,
  SYNCED_VERSION_MAX_CHARS,
  SYNCED_PLUGIN_FILES,
  SYNCED_FILE_MAX_BYTES,
  type SyncedPluginFiles,
} from './plugin-upload.ts'

/** Cache root under the gateway stateDir. */
export const SYNCED_PLUGIN_DIR = 'chamber-plugins'

/** The syncable chamber host packages — DERIVED from the control-plane's
 *  authoritative registry, never a hand-maintained parallel list. */
export const SYNCABLE_HOST_PACKAGES = CHAMBER_HOST_PACKAGES.map(descriptor => descriptor.insert)

// Fail-fast naming pin: this list gates the PUT route, the cache slug and the probe derivation.
assertHostSeedInsertNaming(SYNCABLE_HOST_PACKAGES)

/** The activation-probe domain each syncable host package backs (derived from the seeded set). */
const HOST_PACKAGE_PROBE_DOMAINS: Readonly<Record<string, string>> = Object.fromEntries(
  CHAMBER_HOST_PACKAGES.map(descriptor => [descriptor.insert.name, descriptor.probe.method]),
)

// Fail-fast drift pin: the map's domain VALUES must equal the dsh-runtime
// authoritative set (HOST_DOMAIN_PROBE_NAMES), or a mounted domain would pass unprobed.
const mappedProbeDomains = new Set<string>(Object.values(HOST_PACKAGE_PROBE_DOMAINS))
if (
  mappedProbeDomains.size !== HOST_DOMAIN_PROBE_NAMES.length ||
  HOST_DOMAIN_PROBE_NAMES.some(domain => !mappedProbeDomains.has(domain))
) {
  throw new Error(
    'HOST_PACKAGE_PROBE_DOMAINS drifted from dsh-runtime HOST_DOMAIN_PROBE_NAMES ' +
      '(add/remove the domain on BOTH sides: the gateway seed map and the shared activation-probe set)',
  )
}

export interface ChamberPlugins {
  /** Non-secret cached projection: name + version per synced host package. */
  list(): Array<{ name: string; version: string | null }>
  /** Validate + atomically cache one upload; throws on invalid input (route 400) or
   *  persistence failure (500); artifacts publish before the manifest (the commit mark). */
  put(name: string, files: SyncedPluginFiles): Promise<{ changed: boolean }>
}

function slugFor(name: string): string | null {
  const entry = SYNCABLE_HOST_PACKAGES.find(candidate => candidate.name === name)
  return entry === null || entry === undefined ? null : name.slice('@dsh-chamber/'.length)
}

/** Read one cache file (0600 no-follow on POSIX / ACL boundary on Windows, bounded); null when absent. */
function readCacheFile(path: string, maxBytes: number): string | null {
  return readPrivateTextOrNull(path, { ...ownerPrivateReadOptions(0o600, { tighten: true }), maxBytes })
}

export function createChamberPlugins(stateDir: string, logger: Logger): ChamberPlugins {
  const cacheRoot = join(stateDir, SYNCED_PLUGIN_DIR)

  function packageDir(name: string): string | null {
    const slug = slugFor(name)
    return slug === null ? null : join(cacheRoot, slug)
  }

  function cachedVersion(name: string): string | null {
    const dir = packageDir(name)
    if (dir === null) return null
    const manifest = readCacheFile(join(dir, MANIFEST_SEED_FILE), SYNCED_PACKAGE_MAX_BYTES)
    if (manifest === null) return null
    try {
      const parsed = JSON.parse(manifest) as { version?: unknown }
      return typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : null
    } catch {
      return null
    }
  }

  return {
    list() {
      return SYNCABLE_HOST_PACKAGES.map(entry => ({ name: entry.name, version: cachedVersion(entry.name) }))
    },

    async put(name, files) {
      const dir = packageDir(name)
      if (dir === null) throw invalidInput(unsyncableMessage(name), [name])
      const { declared, version } = validateUpload(name, files)
      // Atomic 0600 publication under the 0700 cache root (no-follow; the pnpm profile tree is never touched).
      mkdirSync(cacheRoot, { recursive: true, mode: 0o700 })
      ensurePrivateDirectoryNoFollow(cacheRoot, 0o700, { existingMode: 'preserve' })
      ensurePrivateDirectoryNoFollow(dir, 0o700, { existingMode: 'preserve' })
      for (const { relative } of declared) {
        const parent = dirname(join(dir, relative))
        if (parent !== dir) {
          ensurePrivateDirectoryNoFollow(parent, 0o700, { existingMode: 'preserve' })
        }
      }
      const targets = declared.map(entry => ({
        relative: entry.relative,
        text: entry.text,
        target: join(dir, entry.relative),
        current: readCacheFile(join(dir, entry.relative), SYNCED_FILE_MAX_BYTES[entry.relative]),
      }))
      const changed = targets.some(entry => entry.current !== entry.text)
      if (!changed) return { changed }
      for (const entry of publishOrder(targets)) {
        atomicWritePrivateFileNoFollow(entry.target, entry.text, { mode: 0o600 })
      }
      logger.log(`chamber-plugins: synced ${name} v${version}`)
      return { changed }
    },
  }
}

/** Chamber host domains whose synced package is present in the seed cache
 *  ("present" = every declared seed file, so a future third file cannot count as
 *  synced while the seeder calls the dir an incomplete residue). Per-package
 *  presence for partial syncs; empty = a plain dsh (reduced probe set); full = all
 *  chamber domains. Fail-loud drift check: a syncable package with no domain in
 *  HOST_PACKAGE_PROBE_DOMAINS throws instead of passing activation unprobed. */
export function syncedHostDomainProbeNames(
  stateDir: string,
  packages: readonly { id: string; name: string }[] = SYNCABLE_HOST_PACKAGES,
): readonly string[] {
  const cacheRoot = join(stateDir, SYNCED_PLUGIN_DIR)
  const names: string[] = []
  for (const entry of packages) {
    const domain = HOST_PACKAGE_PROBE_DOMAINS[entry.name]
    if (domain === undefined) {
      throw new Error(
        `syncable host package ${JSON.stringify(entry.name)} has no activation probe domain (HOST_PACKAGE_PROBE_DOMAINS drift — add its domain or remove the package)`,
      )
    }
    const dir = join(cacheRoot, entry.name.slice('@dsh-chamber/'.length))
    if (SYNCED_PLUGIN_FILES.every(relative => existsSync(join(dir, relative)))) names.push(domain)
  }
  return names
}

/** Source dir for a synced host package (may not exist yet). */
export function syncedSourceDir(stateDir: string, name: string): string {
  const slug = slugFor(name) ?? 'unknown'
  return join(stateDir, SYNCED_PLUGIN_DIR, slug)
}
