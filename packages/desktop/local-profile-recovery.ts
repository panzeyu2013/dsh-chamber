import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  acquireStateRootLease,
  atomicWritePrivateFileNoFollow,
  createPrivateFileExclusiveNoFollow,
  ensurePrivateDirectoryNoFollow,
  readPrivateFileNoFollow,
  removePrivateFileNoFollow,
  runReaper,
  syncPrivateDirectoryNoFollow,
} from './control-plane-module.ts'
import { acquireHostRootLease } from './host-root-lease.ts'
import { resolveActiveRuntime } from './runtime-workspace.ts'
import { stateRootDir } from './shell-core.ts'

const MANIFEST_NAME = 'package.json'
const PATCH_NAME = 'cordis.patch.yml'
const BACKUP_DIRECTORY = 'plugin-recovery'
const MANIFEST_LIMIT = 1024 * 1024
const PATCH_LIMIT = 4 * 1024 * 1024

type ProfileLock = <T>(file: string, operation: () => Promise<T>) => Promise<T>
type RecoveryFailure = 'runtime-unavailable' | 'profile-busy' | 'writers-unproven' | 'profile-unsafe' | 'write-failed'
type RecoveryResult =
  | { ok: true; backup: string | null }
  | { ok: false; reason: RecoveryFailure; backup: string | null }

function object(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid profile object')
  return value as Record<string, unknown>
}

async function recoveryPolicy(workspace: string): Promise<{ bundles: readonly string[]; withFileLock: ProfileLock }> {
  // Resolve these libraries from the installation, outside the profile and its dependency tree.
  const resolve = createRequire(join(workspace, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')).resolve
  const [{ PROFILE_TEMPLATES }, { withFileLock }] = await Promise.all([
    import(pathToFileURL(resolve('@deepseek-ai/dsh-official-bundles')).href),
    import(pathToFileURL(resolve('@deepseek-ai/dsh-atomic-write')).href),
  ])
  const bundles: unknown = PROFILE_TEMPLATES?.web?.bundles
  if (
    !Array.isArray(bundles) ||
    bundles.length === 0 ||
    bundles.some(bundle => typeof bundle !== 'string') ||
    typeof withFileLock !== 'function'
  )
    throw new Error('installed Web profile defaults are unavailable')
  return { bundles, withFileLock }
}

function managedProfile(stateRoot: string): string | null {
  let dir = stateRoot
  for (const name of ['dsh-home', 'profiles', 'web']) {
    dir = join(dir, name)
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (stat === undefined) return null
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) {
      throw new Error('unsafe managed profile directory')
    }
  }
  return dir
}

function optionalPrivateFile(file: string, maxBytes: number) {
  try {
    return readPrivateFileNoFollow(file, { maxBytes })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Explicit offline action. The Swift caller holds the application lock until this worker exits. */
export async function recoverLocalProfile(
  userDataDir: string,
  builtinWorkspace: string | null,
  removePatch = removePrivateFileNoFollow,
): Promise<RecoveryResult> {
  const failure = (reason: RecoveryFailure, backup: string | null = null): RecoveryResult => ({
    ok: false,
    reason,
    backup,
  })
  const stateRoot = stateRootDir(userDataDir)
  let hostLease, stateLease
  let backup: string | null = null
  try {
    try {
      hostLease = acquireHostRootLease(userDataDir, 'sidecar')
      stateLease = acquireStateRootLease(stateRoot, { scope: 'state-root', flavor: 'sidecar' })
    } catch {
      return failure('profile-busy')
    }
    // Use the same runtime authority as normal host launch while the root is fenced.
    let policy
    try {
      const { path } = resolveActiveRuntime(userDataDir, builtinWorkspace)
      if (path === null) return failure('runtime-unavailable')
      policy = await recoveryPolicy(path)
    } catch {
      return failure('runtime-unavailable')
    }
    const reaped = await runReaper({ stateDir: stateRoot })
    if (reaped.kept !== 0 || reaped.errors.length !== 0) return failure('writers-unproven')
    const profile = managedProfile(stateRoot)
    if (profile === null) return { ok: true, backup: null }
    const manifestFile = join(profile, MANIFEST_NAME)
    const patchFile = join(profile, PATCH_NAME)
    return await policy.withFileLock(manifestFile, async (): Promise<RecoveryResult> => {
      hostLease!.assertCurrent()
      stateLease!.assertCurrent()
      if (managedProfile(stateRoot) !== profile) return failure('profile-unsafe')

      let manifest, patch, replacement
      try {
        manifest = optionalPrivateFile(manifestFile, MANIFEST_LIMIT)
        patch = optionalPrivateFile(patchFile, PATCH_LIMIT)
        if (manifest !== null) {
          const original = object(JSON.parse(manifest.value))
          const dsh = object(original.dsh)
          const profileConfig = object(dsh.profile)
          if (JSON.stringify(profileConfig.bundles) !== JSON.stringify(policy.bundles)) {
            replacement = { ...original, dsh: { ...dsh, profile: { ...profileConfig, bundles: policy.bundles } } }
          }
        }
        if (patch === null && replacement === undefined) return { ok: true, backup: null }
      } catch {
        return failure('profile-unsafe')
      }

      const backupRoot = join(profile, BACKUP_DIRECTORY)
      ensurePrivateDirectoryNoFollow(backupRoot, 0o700)
      const destination = join(backupRoot, `${Date.now()}-${randomUUID()}`)
      ensurePrivateDirectoryNoFollow(destination, 0o700)
      if (manifest !== null)
        createPrivateFileExclusiveNoFollow(join(destination, MANIFEST_NAME), manifest.value, { mode: 0o600 })
      if (patch !== null)
        createPrivateFileExclusiveNoFollow(join(destination, PATCH_NAME), patch.value, { mode: 0o600 })
      syncPrivateDirectoryNoFollow(backupRoot)
      syncPrivateDirectoryNoFollow(profile)
      backup = destination

      let manifestWritten = false
      try {
        if (replacement !== undefined) {
          atomicWritePrivateFileNoFollow(manifestFile, `${JSON.stringify(replacement, null, 2)}\n`, { mode: 0o600 })
          manifestWritten = true
        }
        if (patch !== null) removePatch(patchFile, patch.identity)
      } catch {
        // A durable backup is already available. Restore the manifest if the patch is still present.
        if (
          manifestWritten &&
          manifest !== null &&
          patch !== null &&
          optionalPrivateFile(patchFile, PATCH_LIMIT)?.value === patch.value
        ) {
          atomicWritePrivateFileNoFollow(manifestFile, manifest.value, { mode: 0o600 })
        }
        return failure('write-failed', backup)
      }
      return { ok: true, backup }
    })
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    return failure(
      code === 'FILE_LOCK_TIMEOUT' ? 'profile-busy' : backup === null ? 'profile-unsafe' : 'write-failed',
      backup,
    )
  } finally {
    try {
      stateLease?.release()
    } finally {
      hostLease?.release()
    }
  }
}
