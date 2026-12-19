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
  getHeldStateRootLease,
  readPrivateFileNoFollow,
  releaseHeldStateRootLease,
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
export type RecoveryFailure =
  | 'runtime-unavailable'
  | 'profile-busy'
  | 'writers-unproven'
  | 'profile-unsafe'
  | 'write-failed'
export type RecoveryResult =
  | { ok: true; backup: string | null }
  | { ok: false; reason: RecoveryFailure; backup: string | null }

/** 调用方的写者身份（租约诊断 flavor；Electron main 用 desktop，Swift sidecar 用 sidecar）。 */
export type LocalProfileRecoveryFlavor = 'desktop' | 'sidecar'

/** {@link isManagedProfileDirectory} 的最小 Stats 形状（测试可注入假件）。 */
export interface ManagedProfileDirectoryStat {
  isDirectory(): boolean
  isSymbolicLink(): boolean
  readonly uid: number
  readonly mode: number
}

/**
 * 受管 Web profile 目录的私有性检查：任何平台都必须是真实目录且不是符号链接；
 * POSIX 还要求属主为当前用户且 group/other 不可写（mode & 0o022 == 0）。
 * Windows 无 POSIX uid/mode 语义（uid 恒 0、process.getuid 不存在），只保留目录/
 * 符号链接检查；私有 ACL 由启动期 applyWindowsStartupAclTightening 另行收紧。
 * @param stat - 目标目录的 lstat 结果。
 * @param platform - 平台（默认 process.platform；测试注入）。
 * @returns true = 可安全视为受管目录。
 */
export function isManagedProfileDirectory(
  stat: ManagedProfileDirectoryStat,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false
  if (platform === 'win32') return true
  return stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0
}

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
    if (!isManagedProfileDirectory(stat)) {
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

/** Explicit offline action. The Swift caller holds the application lock until this worker exits;
 *  Electron stops its control plane/host, releases both leases and calls this in-process. */
export async function recoverLocalProfile(
  userDataDir: string,
  builtinWorkspace: string | null,
  removePatch = removePrivateFileNoFollow,
  options: {
    readonly flavor?: LocalProfileRecoveryFlavor
    /** Override the flavor-default writer proof (sidecar=true, desktop=false). */
    readonly writerProven?: boolean
    /** Same-suspect explicit re-proof callback; required when writerProven is false. */
    readonly reproveWriterQuiescence?: () => Promise<boolean>
  } = {},
): Promise<RecoveryResult> {
  const failure = (reason: RecoveryFailure, backup: string | null = null): RecoveryResult => ({
    ok: false,
    reason,
    backup,
  })
  const stateRoot = stateRootDir(userDataDir)
  const flavor = options.flavor ?? 'sidecar'
  const writerProven = options.writerProven ?? flavor === 'sidecar'
  let hostLease, stateLease
  let backup: string | null = null
  try {
    // ① read-only query of the same-process held state-root lease before any lease work.
    const heldBefore = getHeldStateRootLease(stateRoot)
    // ② host-root lease (diagnostic ownership label per flavor).
    try {
      hostLease = acquireHostRootLease(userDataDir, flavor)
    } catch {
      return failure('profile-busy')
    }
    // ③ An unproven desktop cleanup must reprove the SAME suspect explicitly; an empty
    // reaper scan is not proof. Keep any held state lease and leave the profile untouched.
    if (!writerProven) {
      let proven = false
      try {
        proven = (await options.reproveWriterQuiescence?.()) === true
      } catch {
        proven = false
      }
      if (!proven) return failure('writers-unproven')
    }
    // ④ A same-process held lease is released/re-acquired only after an independent reaper
    // verdict and only when this process owns it; an adopted/foreign lease is profile-busy.
    if (heldBefore !== null) {
      let reapedHeld
      try {
        reapedHeld = await runReaper({ stateDir: stateRoot })
      } catch {
        return failure('writers-unproven')
      }
      if (reapedHeld.kept !== 0 || reapedHeld.errors.length !== 0) return failure('writers-unproven')
      if (heldBefore.ownership !== 'owned') return failure('profile-busy')
      try {
        if (!releaseHeldStateRootLease(stateRoot)) return failure('profile-busy')
        stateLease = acquireStateRootLease(stateRoot, { scope: 'state-root', flavor })
      } catch {
        return failure('profile-busy')
      }
    } else {
      // ⑤ No held lease: the original acquire → reaper → recover order.
      try {
        stateLease = acquireStateRootLease(stateRoot, { scope: 'state-root', flavor })
      } catch {
        return failure('profile-busy')
      }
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
