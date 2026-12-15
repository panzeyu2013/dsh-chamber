/**
 * 启动/致命失败面的纯决策（上游 apps/desktop/src/fatal-recovery.ts 与 Swift
 * RecoveryDialog 的等价物）：恢复框按钮布局与响应映射（退出 / 重启 / 安全模式
 * 重启，以及对齐 Swift 的「备份并禁用本地 Web profile 插件后重启」「获取/定位
 * 诊断报告」）、detail 的报告状态/建议/截断格式化、安全模式 env
 * （DSH_CHAMBER_SAFE_MODE）读取，以及「只备份 chamber 自持文件」的计划与执行。
 *
 * 本模块零 electron import：main.ts 只做「弹框 → 既有退出清理链 → 离线 profile
 * 恢复 → relaunch」的接线，决策与备份语义在此直测。disablePlugins 的实际离线
 * 恢复走 local-profile-recovery.ts（与 Swift sidecar 同一实现），本模块只规划
 * 动作与文案。
 *
 * 按键纪律（本模块既有安全项取舍；不是 S-43——S-43 是退出确认框的 Esc 语义；上游 fatal-recovery 的 defaultId=1/cancelId=0 不跟随）：
 * **默认项与 Esc 都落安全项**——致命启动失败时安全项 = 安全模式重启，已在运行
 * 或地址占用/锁冲突时安全项 = 重启；绝不让 Esc/未知响应误退出（上游 Esc = 退出）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 安全模式 env 名（Electron / Swift / 控制面 / 渲染端共用同一字面量）。 */
export const SAFE_MODE_ENV = 'DSH_CHAMBER_SAFE_MODE'

/**
 * 安全模式是否生效（只认 '1'，与其他 DSH_CHAMBER_* 开关同款显式契约）。
 * @param env - 进程环境（或测试注入的等价映射）。
 * @returns true = 本次启动按安全模式运行。
 */
export function isSafeModeEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[SAFE_MODE_ENV] === '1'
}

/** 恢复动作：退出 / 普通重启 / 安全模式重启 / 备份并禁用本地插件后重启 / 获取诊断报告。 */
export type StartupRecoveryAction = 'exit' | 'restart' | 'safe-mode-restart' | 'disable-plugins' | 'diagnostic-report'

/** 直接改变进程去向的恢复动作（诊断报告只是回执/定位面）。 */
export type StartupRelaunchAction = 'exit' | 'restart' | 'safe-mode-restart'

/** 启动失败的种类：致命启动失败 vs 已有实例占住（锁冲突）。 */
export type StartupFailureKind = 'startup' | 'already-running'

/** 诊断报告状态（对齐 Swift RecoveryReportReceipt.State）。 */
export type StartupRecoveryReportState =
  | { readonly kind: 'pending' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'ready'; readonly path: string }

/** 恢复框按钮文案（由调用方从 shell-locale 字典注入，保持本地化单源）。 */
export interface StartupRecoveryCopy {
  readonly exit: string
  readonly restart: string
  readonly safeModeRestart: string
  readonly disablePlugins: string
  readonly diagnosticReport: string
  readonly reportPending: string
  readonly reportUnavailable: string
  readonly reportLocation: string
  readonly addressInUse: string
  readonly reinstallAdvice: string
  readonly detailTruncated: string
}

/** 恢复框动作规划的可选条件（全部缺省 = 既有三选/两选行为，安全默认不变）。 */
export interface StartupRecoveryOptions {
  /** 是否允许重启（Swift canRestart）；默认 true。 */
  readonly canRestart?: boolean
  /** 本地 Web profile 离线恢复是否可用（Swift canDisablePlugins）；默认 false。 */
  readonly canDisablePlugins?: boolean
  /** 诊断报告状态；默认 unavailable（不提供按钮）。 */
  readonly report?: StartupRecoveryReportState
  /** 地址占用（Swift incident.addressInUse）：与锁冲突同属受限项。 */
  readonly addressInUse?: boolean
}

/** 恢复框的按钮布局：labels/actions 同序，defaultId/cancelId 都指安全项。 */
export interface StartupRecoveryPlan {
  readonly buttons: readonly string[]
  readonly actions: readonly StartupRecoveryAction[]
  readonly defaultId: number
  readonly cancelId: number
}

/**
 * 计划恢复框按钮（动作顺序对齐 Swift RecoveryDialog.actions）：
 * - `startup`：退出 / 重启 /（可禁用插件且非受限时）备份并禁用第三方插件 /
 *   （报告可用时）获取诊断报告 /（非受限时）安全模式重启；
 * - `already-running`（锁冲突）或地址占用：受限 → 不提供禁用插件与安全模式重启；
 *   诊断报告仍按可用性提供（Swift 同款）。
 * 默认与取消（Esc）恒指安全项：安全模式重启 > 重启 > 退出（绝不误退出）。
 * @param copy - 本地化按钮/报告文案。
 * @param kind - 失败种类。
 * @param options - 重启/禁用插件能力、报告状态与地址占用事实。
 * @returns 按钮布局与响应映射。
 */
export function planStartupRecovery(
  copy: StartupRecoveryCopy,
  kind: StartupFailureKind,
  options: StartupRecoveryOptions = {},
): StartupRecoveryPlan {
  const canRestart = options.canRestart ?? true
  const report = options.report ?? { kind: 'unavailable' }
  const limited = kind === 'already-running' || options.addressInUse === true
  const actions: StartupRecoveryAction[] = ['exit']
  if (canRestart) actions.push('restart')
  if (canRestart && (options.canDisablePlugins ?? false) && !limited) actions.push('disable-plugins')
  if (report.kind !== 'unavailable') actions.push('diagnostic-report')
  if (canRestart && !limited) actions.push('safe-mode-restart')
  const labels: Record<StartupRecoveryAction, string> = {
    exit: copy.exit,
    restart: copy.restart,
    'safe-mode-restart': copy.safeModeRestart,
    'disable-plugins': copy.disablePlugins,
    'diagnostic-report': copy.diagnosticReport,
  }
  const safeIndex = actions.includes('safe-mode-restart')
    ? actions.indexOf('safe-mode-restart')
    : actions.includes('restart')
      ? actions.indexOf('restart')
      : 0
  return {
    buttons: actions.map(action => labels[action]),
    actions,
    defaultId: safeIndex,
    cancelId: safeIndex,
  }
}

/**
 * 把对话框响应映射为动作；越界/未知响应（含对话框被系统取消）落安全项。
 * @param plan - {@link planStartupRecovery} 的结果。
 * @param response - Electron showMessageBoxSync 的按钮下标。
 * @returns 要执行的恢复动作。
 */
export function resolveStartupRecoveryAction(plan: StartupRecoveryPlan, response: number): StartupRecoveryAction {
  return plan.actions[response] ?? plan.actions[plan.cancelId] ?? 'exit'
}

/**
 * 地址占用判定（Swift FatalRecoveryIncident.addressInUse / 上游 fatal-recovery 同款
 * 字面量）：`listen EADDRINUSE`。
 * @param message - 失败正文。
 * @returns true = 端口地址占用。
 */
export function isAddressInUseError(message: string): boolean {
  return /\blisten EADDRINUSE\b/u.test(message)
}

/**
 * 诊断报告在恢复框 detail 中的状态行（Swift RecoveryDialog.detail 的 status 半边）。
 * 路径过长按 Swift 同款截成 `…` + 末 399 字符；绝不编造不存在的路径。
 * @param copy - 本地化文案。
 * @param report - 报告状态。
 * @returns 可直接拼进 detail 的一行状态。
 */
export function formatStartupRecoveryReportStatus(
  copy: StartupRecoveryCopy,
  report: StartupRecoveryReportState,
): string {
  if (report.kind === 'pending') return copy.reportPending
  if (report.kind === 'unavailable') return copy.reportUnavailable
  const shown = report.path.length > 400 ? '…' + report.path.slice(-399) : report.path
  return copy.reportLocation.replace(/%@/gu, shown)
}

/** 恢复框 detail 的格式选项。 */
export interface StartupRecoveryDetailOptions {
  /** 诊断报告状态；默认 unavailable。 */
  readonly report?: StartupRecoveryReportState
  /** 地址占用：正文用地址占用文案、不附重装建议（Swift 同款）。 */
  readonly addressInUse?: boolean
  /** 是否附重装建议；默认 true（Swift 对锁冲突/地址占用不附）。 */
  readonly showReinstallAdvice?: boolean
  /** 恢复操作失败正文（Swift failure：最多 420 字符，前置在错误尾部之前）。 */
  readonly failure?: string | null
  /** 整段 detail 上限，默认 1200 字符。 */
  readonly limit?: number
}

/**
 * 恢复框 detail（对齐 Swift RecoveryDialog.detail）：错误尾部 8 行 + 报告状态行 +
 * 重装建议（受限时不附）+ 可选恢复操作失败前缀；整段受 limit 字符预算约束，
 * 状态行与建议始终保留，错误尾部按预算截断。
 * @param error - 完整错误文案。
 * @param copy - 本地化文案。
 * @param options - 报告状态、地址占用、失败前缀与字符预算。
 * @returns 可直接进对话框 detail 的文本。
 */
export function formatStartupRecoveryDetail(
  error: string,
  copy: StartupRecoveryCopy,
  options: StartupRecoveryDetailOptions = {},
): string {
  const limit = options.limit ?? 1200
  const report = options.report ?? { kind: 'unavailable' }
  const status = formatStartupRecoveryReportStatus(copy, report)
  const addressInUse = options.addressInUse === true
  const advice = addressInUse || options.showReinstallAdvice === false ? '' : `\n\n${copy.reinstallAdvice}`
  const suffix = `\n\n${status}${advice}`
  const failure = options.failure ?? null
  const context = failure === null ? '' : `${failure.slice(0, 420)}\n\n`
  const body = addressInUse ? copy.addressInUse : error
  const lines = body.replace(/\r\n/gu, '\n').split('\n')
  const tail = lines.slice(-8).join('\n')
  const notice = `${copy.detailTruncated}\n`
  const available = limit - suffix.length - context.length
  if (lines.length <= 8 && tail.length <= available) return `${context}${tail}${suffix}`
  const keep = Math.max(0, available - notice.length)
  const shortened = keep === 0 ? '' : tail.slice(-keep)
  return `${context}${notice}${shortened}${suffix}`
}

/** 一个 chamber 自持备份目标：id 用于日志，relativePath 相对 <userData>。 */
export interface ChamberBackupTarget {
  readonly id: string
  readonly relativePath: string
}

/**
 * 允许备份的 chamber 自持文件白名单——**只**列 <userData> 下 chamber 自己写的
 * 状态。dsh profile（<userData>/state/dsh-home/profiles/web/**）的插件配置、
 * 凭据绑定文件与 runtime 树一律不在表内：前者是 dsh/profile 写面（C 分层冲突，
 * 备份也不改写它），后两者属秘密与可重建大对象，复制只会制造新的泄露面。
 * @returns 目标清单（顺序 = 备份顺序）。
 */
export function chamberBackupTargets(): readonly ChamberBackupTarget[] {
  return [
    { id: 'chamber-settings', relativePath: 'chamber-settings.json' },
    { id: 'host-graph-patch', relativePath: join('state', 'dsh-chamber-graph.patch.yml') },
  ]
}

/**
 * 本次恢复备份的落点：<userData>/recovery-backup/<stamp>/<relativePath>。
 * 时间戳作目录名使重复进入安全模式不覆盖上一轮快照；同一 stamp 内重复执行
 * 由内容比对收敛为 identical（幂等）。
 * @param userDataDir - 用户数据根。
 * @param stamp - 调用方给定的时间戳（测试注入；生产用 ISO 串）。
 * @returns 备份根目录。
 */
export function recoveryBackupDir(userDataDir: string, stamp: string): string {
  return join(userDataDir, 'recovery-backup', stamp)
}

/** 备份 IO 注入面（生产用 node:fs 实现；用例注入内存假件）。 */
export interface ChamberBackupIo {
  /** 读源文件；不存在返回 null（绝不因读取失败而中断恢复）。 */
  readSource(path: string): Buffer | null
  /** 读既有备份；不存在返回 null。 */
  readBackup(path: string): Buffer | null
  /** 写备份（含建父目录）；失败抛。 */
  writeBackup(path: string, content: Buffer): void
}

/** 单个目标的结果状态。 */
export type ChamberBackupStatus = 'copied' | 'identical' | 'absent' | 'failed'

/** 单个目标的结果（备份腿永远不 throw，失败逐条记账）。 */
export interface ChamberBackupOutcome {
  readonly id: string
  readonly source: string
  readonly destination: string
  readonly status: ChamberBackupStatus
  readonly error?: string
}

/** {@link backupChamberOwnedState} 的输入。 */
export interface ChamberBackupInput {
  readonly userDataDir: string
  readonly backupDir: string
  readonly io: ChamberBackupIo
  /** 覆盖白名单（测试用；生产省略 = {@link chamberBackupTargets}）。 */
  readonly targets?: readonly ChamberBackupTarget[]
}

/**
 * 备份 chamber 自持文件：源缺失 = absent（无事可做，不是错误）、备份已存在且
 * 逐字节相同 = identical（幂等，第二次进入安全模式零写）、否则复制 = copied；
 * 任何单个目标的读写失败记 failed 并继续下一个——恢复动作绝不因备份而中断。
 * @param input - 目录、IO 与（可选）目标覆盖。
 * @returns 逐目标结果（顺序 = 目标顺序）。
 */
export function backupChamberOwnedState(input: ChamberBackupInput): readonly ChamberBackupOutcome[] {
  const targets = input.targets ?? chamberBackupTargets()
  const outcomes: ChamberBackupOutcome[] = []
  for (const target of targets) {
    const source = join(input.userDataDir, target.relativePath)
    const destination = join(input.backupDir, target.relativePath)
    let content: Buffer | null
    try {
      content = input.io.readSource(source)
    } catch (error) {
      outcomes.push({ ...target, source, destination, status: 'failed', error: describeBackupError(error) })
      continue
    }
    if (content === null) {
      outcomes.push({ id: target.id, source, destination, status: 'absent' })
      continue
    }
    let existing: Buffer | null
    try {
      existing = input.io.readBackup(destination)
    } catch (error) {
      outcomes.push({ id: target.id, source, destination, status: 'failed', error: describeBackupError(error) })
      continue
    }
    if (existing !== null && existing.equals(content)) {
      outcomes.push({ id: target.id, source, destination, status: 'identical' })
      continue
    }
    try {
      input.io.writeBackup(destination, content)
      outcomes.push({ id: target.id, source, destination, status: 'copied' })
    } catch (error) {
      outcomes.push({ id: target.id, source, destination, status: 'failed', error: describeBackupError(error) })
    }
  }
  return outcomes
}

/** node:fs 实盘 IO：读缺失/不可读一律 null，写失败上抛（由调用方记 failed）。 */
export function createDiskBackupIo(): ChamberBackupIo {
  return {
    readSource(path) {
      try {
        return readFileSync(path)
      } catch {
        return null
      }
    },
    readBackup(path) {
      try {
        return readFileSync(path)
      } catch {
        return null
      }
    },
    writeBackup(path, content) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, content, { mode: 0o600 })
    },
  }
}

/** {@link backupChamberStateForRecovery} 的输入。 */
export interface ChamberRecoveryBackupInput {
  readonly userDataDir: string
  readonly stamp: string
  /** 测试注入；生产省略 = {@link createDiskBackupIo}。 */
  readonly io?: ChamberBackupIo
}

/**
 * 安全模式重启前的备份编排：<userData>/recovery-backup/<stamp>/…。
 * @param input - userData 根、时间戳与（可选）IO。
 * @returns 逐目标结果，交给调用方 loud 记录。
 */
export function backupChamberStateForRecovery(input: ChamberRecoveryBackupInput): readonly ChamberBackupOutcome[] {
  return backupChamberOwnedState({
    userDataDir: input.userDataDir,
    backupDir: recoveryBackupDir(input.userDataDir, input.stamp),
    io: input.io ?? createDiskBackupIo(),
  })
}

/** 错误文案归一（备份腿自己的失败面，不 import main.ts 的 sanitize 面）。 */
function describeBackupError(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}
