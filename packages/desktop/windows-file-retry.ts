/**
 * windows-file-retry.ts —— desktop 的 Windows-safe rename 有界重试（A10）。
 *
 * 与 control-plane/private-file-rename.ts、dsh-runtime/rename-retry.ts 同一语义但不跨包
 * import：win32 上被 Defender/索引器/资源管理器持有会瞬时 EPERM/EBUSY/EACCES，短时重试
 * （100/250/500/1000ms）后如实抛原始错误；非 win32 直通 renameSync。
 */

import { renameSync } from 'node:fs'

const RETRY_DELAYS_MS: readonly number[] = [100, 250, 500, 1000]

function isTransientWindowsRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

function boundedSyncDelay(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Injectable seams (platform/rename/clock) for platform-neutral tests. */
export interface WindowsRenameRetryDeps {
  renameSyncFn?: (from: string, to: string) => void
  sleepSync?: (ms: number) => void
  isWindows?: boolean
}

/** Sync rename with bounded Windows retry; off win32 this is exactly renameSync. */
export function renameWithWindowsRetrySync(from: string, to: string, deps: WindowsRenameRetryDeps = {}): void {
  const rename = deps.renameSyncFn ?? renameSync
  const isWindows = deps.isWindows ?? process.platform === 'win32'
  if (!isWindows) {
    rename(from, to)
    return
  }
  const sleep = deps.sleepSync ?? boundedSyncDelay
  let lastError: unknown
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      rename(from, to)
      return
    } catch (error) {
      lastError = error
      if (!isTransientWindowsRenameError(error)) throw error
      if (attempt < RETRY_DELAYS_MS.length) sleep(RETRY_DELAYS_MS[attempt]!)
    }
  }
  throw lastError
}
