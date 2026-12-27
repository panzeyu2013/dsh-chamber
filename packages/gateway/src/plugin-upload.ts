import { HOST_PACKAGE_SEED_FILES } from '@dsh-chamber/control-plane'
import type { HostPackageSeedFile } from '@dsh-chamber/control-plane'
export const SYNCED_PACKAGE_MAX_BYTES = 64 * 1024
export const SYNCED_ARTIFACT_MAX_BYTES = 4 * 1024 * 1024
export const SYNCED_VERSION_MAX_CHARS = 128

/** The upload/cache file set — DERIVED from the control-plane seed tuple (`HOST_PACKAGE_SEED_FILES`). */
export const SYNCED_PLUGIN_FILES: readonly HostPackageSeedFile[] = HOST_PACKAGE_SEED_FILES

/** Wire shape of one upload, keyed by package-relative seed path (a new tuple member without a carrier fails to compile). */
export type SyncedPluginFiles = { [K in HostPackageSeedFile]: string }

/** Per-file cache size bound: a new declared file with no bound here is a compile error. */
export const SYNCED_FILE_MAX_BYTES: Record<HostPackageSeedFile, number> = {
  'package.json': SYNCED_PACKAGE_MAX_BYTES,
  'dist/index.js': SYNCED_ARTIFACT_MAX_BYTES,
}

/** The declared member carrying the manifest (name/version anchor); dropping package.json is a compile error. */
export const MANIFEST_SEED_FILE: HostPackageSeedFile = 'package.json'

/** Validation failure (route 400); persistence failures map to 500. `keep` hands
 * the route's sanitizer the caller's vocabulary so a scoped name is not redacted. */
export function invalidInput(
  message: string,
  keep: readonly string[] = [],
): Error & { code: 'invalid_input'; keep?: readonly string[] } {
  const error = new Error(message) as Error & { code: 'invalid_input'; keep?: readonly string[] }
  error.code = 'invalid_input'
  if (keep.length > 0) error.keep = keep
  return error
}

/** Shared unsyncable-package refusal message (echoed back sanitized, so an older gateway says why). */
export function unsyncableMessage(name: string): string {
  return `unsyncable package ${JSON.stringify(name)} (this gateway release cannot cache it — it may predate the package; update the gateway to match the connecting desktop)`
}

export function validateUpload(name: string, files: SyncedPluginFiles) {
  // Presence + size validation over the SHARED seed file set: a missing member is refused, not dropped.
  const declared: Array<{ relative: HostPackageSeedFile; text: string }> = []
  for (const relative of SYNCED_PLUGIN_FILES) {
    const text = files[relative]
    if (typeof text !== 'string') {
      throw invalidInput(`plugin upload must carry ${SYNCED_PLUGIN_FILES.join(' and ')}`)
    }
    declared.push({ relative, text })
  }
  for (const { relative, text } of declared) {
    if (Buffer.byteLength(text) > SYNCED_FILE_MAX_BYTES[relative]) {
      throw invalidInput(
        relative === MANIFEST_SEED_FILE
          ? 'plugin package.json exceeds the size bound'
          : `plugin ${relative} exceeds the size bound`,
      )
    }
  }
  const manifestText = declared.find(item => item.relative === MANIFEST_SEED_FILE)!.text
  let manifest: { name?: unknown; version?: unknown }
  try {
    manifest = JSON.parse(manifestText) as { name?: unknown; version?: unknown }
  } catch {
    throw invalidInput('plugin package.json is not valid JSON')
  }
  if (manifest === null || typeof manifest !== 'object' || manifest.name !== name) {
    throw invalidInput('plugin package.json name does not match the requested package')
  }
  if (
    typeof manifest.version !== 'string' ||
    manifest.version.length === 0 ||
    manifest.version.length > SYNCED_VERSION_MAX_CHARS
  ) {
    throw invalidInput('plugin package.json version is missing or oversized')
  }
  return { declared, version: manifest.version }
}
