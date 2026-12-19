/**
 * private-file-rename.ts —— control-plane 内的 Windows-safe rename 有界重试（A10）。
 *
 * 与 dsh-runtime/rename-retry.ts 同一语义但不跨包 import（包边界自持副本）：win32 上
 * 目录/文件被 Defender、索引器、资源管理器等持有时 rename 会瞬时 EPERM/EBUSY/EACCES，
 * 短时重试（100/250/500/1000ms）后如实抛原始错误；非 win32 直通 renameSync。
 */

import { renameSync } from 'node:fs'

const WINDOWS_RENAME_RETRY_DELAYS_MS: readonly number[] = [100, 250, 500, 1000]

function isTransientWindowsRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

function boundedSyncDelay(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Injectable seams (platform/rename/clock) for platform-neutral tests. */
export interface PrivateFileRenameDeps {
  renameSyncFn?: (from: string, to: string) => void
  sleepSync?: (ms: number) => void
  isWindows?: boolean
}

/** Sync rename with bounded Windows retry; off win32 this is exactly renameSync. */
export function renamePrivateFileWithWindowsRetrySync(
  from: string,
  to: string,
  deps: PrivateFileRenameDeps = {},
): void {
  const rename = deps.renameSyncFn ?? renameSync
  const isWindows = deps.isWindows ?? process.platform === 'win32'
  if (!isWindows) {
    rename(from, to)
    return
  }
  const sleep = deps.sleepSync ?? boundedSyncDelay
  let lastError: unknown
  for (let attempt = 0; attempt <= WINDOWS_RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      rename(from, to)
      return
    } catch (error) {
      lastError = error
      if (!isTransientWindowsRenameError(error)) throw error
      if (attempt < WINDOWS_RENAME_RETRY_DELAYS_MS.length) sleep(WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]!)
    }
  }
  throw lastError
}
