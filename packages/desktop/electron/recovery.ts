/**
 * Electron 恢复/诊断面的无 electron 纯叶子（node:test 可直测）：
 * - crash-*.log 最新报告定位与受控 reveal 目标判定（只列目录/lstat，绝不读文件内容）；
 * - 本地 profile 恢复失败原因 → shell-locale 文案映射（对齐 Swift
 *   LocalProfileRecovery.Failure.message，含备份位置回执）。
 * main.ts 只做 shell.showItemInFolder / dialog / recoverLocalProfile 的接线。
 */
import { lstatSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { ShellStrings } from '../shell-locale.ts'

/** <userData> 下的日志目录名（fatal-report.log / crash-*.log / 本地插件操作历史）。 */
export const RECOVERY_LOGS_DIRECTORY = 'logs'

/** 只认 crash-report.ts 生成的报告文件名（与 crashReportFileName / prune 同源形状）。 */
const CRASH_REPORT_NAME = /^crash-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(?:host|web-boot|renderer|main)\.log$/u

/** 某个 userData 根下的日志目录（受控的本地路径，不接受调用方传入任意目录）。 */
export function logsDirectory(userDataDir: string): string {
  return join(userDataDir, RECOVERY_LOGS_DIRECTORY)
}

/** 是否 crash-*.log 的合法文件名。 */
export function isCrashReportFileName(name: string): boolean {
  return CRASH_REPORT_NAME.test(name)
}

/**
 * 目录内按文件名（时间可排序）最新的 crash-*.log；不存在/不可读/只有符号链接时
 * 返回 null（绝不编造路径）。
 * @param logsDir - 日志目录。
 * @returns 最新报告的绝对/传入路径。
 */
export function latestCrashReportPath(logsDir: string): string | null {
  let names: string[]
  try {
    names = readdirSync(logsDir)
  } catch {
    return null
  }
  const reports = names.filter(isCrashReportFileName).sort().reverse()
  for (const name of reports) {
    const candidate = join(logsDir, name)
    try {
      const stat = lstatSync(candidate)
      if (!stat.isSymbolicLink() && stat.isFile()) return candidate
    } catch {
      // 与 prune/清理竞态：换下一个候选。
    }
  }
  return null
}

/**
 * 受控的诊断报告定位：显式路径仅在「位于 logsDir 直属 + crash-*.log 文件名 + 真实
 * 常规文件」时采用；否则回落到目录内最新报告；无报告 = null。
 * @param logsDir - 日志目录。
 * @param explicit - 进程内记录的报告路径（可空）。
 * @returns 可 reveal 的报告路径或 null。
 */
export function controlledRecoveryReportPath(logsDir: string, explicit: string | null): string | null {
  if (explicit !== null) {
    const root = resolve(logsDir)
    const candidate = resolve(explicit)
    if (dirname(candidate) === root && isCrashReportFileName(candidate.slice(root.length + 1))) {
      try {
        const stat = lstatSync(candidate)
        if (!stat.isSymbolicLink() && stat.isFile()) return candidate
      } catch {
        // 报告已被清理：回落到目录内最新（若仍存在）。
      }
    }
  }
  return latestCrashReportPath(logsDir)
}

/** 本地 profile 恢复失败原因对应的 shell-locale 键（对齐 Swift Failure.message）。 */
export type ProfileRecoveryFailureCopyKey =
  | 'recoveryProfileBusy'
  | 'recoveryWritersUnproven'
  | 'recoveryProfileUnsafe'
  | 'recoveryRuntimeUnavailable'
  | 'recoveryRestartFailed'
  | 'recoveryResumeFailed'
  | 'recoveryWaitForUpdate'
  | 'recoveryProfileFailed'

/** 恢复失败原因 → 文案键；未知/写失败落通用 profileFailed（Swift default 同款）。 */
export function profileRecoveryFailureCopyKey(reason: string): ProfileRecoveryFailureCopyKey {
  switch (reason) {
    case 'profile-busy': return 'recoveryProfileBusy'
    case 'writers-unproven': return 'recoveryWritersUnproven'
    case 'profile-unsafe': return 'recoveryProfileUnsafe'
    case 'runtime-unavailable': return 'recoveryRuntimeUnavailable'
    case 'restart-failed': return 'recoveryRestartFailed'
    case 'resume-failed': return 'recoveryResumeFailed'
    case 'update-pending': return 'recoveryWaitForUpdate'
    default: return 'recoveryProfileFailed'
  }
}

/** 失败详情：原因文案 + （有备份时）备份位置回执（Swift recoveryErrorText 同款）。 */
export function profileRecoveryFailureMessage(
  reason: string,
  copy: Pick<ShellStrings, ProfileRecoveryFailureCopyKey | 'recoveryBackup'>,
  backup: string | null,
): string {
  const message = copy[profileRecoveryFailureCopyKey(reason)]
  return backup === null ? message : `${message}\n\n${copy.recoveryBackup.replace(/%@/gu, backup)}`
}
