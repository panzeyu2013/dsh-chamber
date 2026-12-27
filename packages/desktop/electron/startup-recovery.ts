import { app, shell } from 'electron'
import type { MessageBoxOptions } from 'electron'
import {
  SAFE_MODE_ENV,
  backupChamberStateForRecovery,
  formatStartupRecoveryDetail,
  formatStartupRecoveryReportStatus,
  isAddressInUseError,
  planStartupRecovery,
  resolveStartupRecoveryAction,
} from '../startup-error.ts'
import type { StartupFailureKind, StartupRecoveryCopy, StartupRecoveryReportState } from '../startup-error.ts'
import { recoverLocalProfile } from '../local-profile-recovery.ts'
import { controlledRecoveryReportPath, logsDirectory, profileRecoveryFailureMessage } from './recovery.ts'
import { existsSync } from 'node:fs'
import { describeUnknownError } from '../deep-link.ts'
import type { ShellStrings } from '../shell-locale.ts'
import type { ShellLog } from '../shell-log.ts'
import { decideRecoveryUpdateGuard } from '../quit-update-race.ts'
import { resolveCrashReportContext } from '../crash-report.ts'
import type { CrashReportOrigin, CrashReportPhase } from '../crash-report.ts'
import { prepareRecoveryTaskStop } from './recovery-task-protection.ts'
import type { RecoveryTaskAction, RecoveryTaskPreparation } from './recovery-task-protection.ts'

import type { CrashDiagnostics } from './crash-diagnostics.ts'
import type { QuitCleanupResult } from './quit-cleanup.ts'
import type { QuitCoordinator, QuitTasks } from './quit-coordinator.ts'
import { formatShellCopy, type TaskDialogs } from './task-dialogs.ts'

interface RecoveryDeps {
  diagnostics: Pick<CrashDiagnostics, 'noteFatalReport' | 'latestCrashReportPath'>
  quit: Pick<
    QuitCoordinator,
    | 'requested'
    | 'confirmed'
    | 'sessionEnding'
    | 'recovering'
    | 'installReady'
    | 'beginRecovery'
    | 'endRecovery'
    | 'quitAfterRecovery'
  >
  tasks: QuitTasks
  dialogs: Pick<TaskDialogs, 'confirmProfile' | 'confirmRestart' | 'confirmQuit' | 'confirmUpdateTasks'>
  currentShellCopy(): ShellStrings
  showVisibleMessageBoxSync(options: MessageBoxOptions): number
  builtinDshWorkspace: string | null
  shellLog: Pick<ShellLog, 'append'>
  discardUnusedWindow(): void
  hasPlane(): boolean
  updatePending(): boolean
  runQuitCleanupChain(): Promise<QuitCleanupResult>
  releaseHostRootLease(reason: string): void
}
export function createStartupRecovery({
  diagnostics,
  quit,
  tasks,
  dialogs,
  currentShellCopy,
  showVisibleMessageBoxSync,
  builtinDshWorkspace,
  shellLog,
  discardUnusedWindow,
  hasPlane,
  updatePending,
  runQuitCleanupChain,
  releaseHostRootLease,
}: RecoveryDeps) {
  const { noteFatalReport } = diagnostics
  let startupRecoveryShown = false
  let recoveryRelaunchInProgress = false
  // 本地插件恢复的清理链会把 assembly.dispose() 的 markQuitting 触达 quitRequested；
  // 该标记只用于清理期间区分“正在拆解”与用户退出，避免恢复失败时被误判为已退出而吞掉恢复框。
  let recoveryCleanupInProgress = false
  /** 恢复框本地化文案包（StartupRecoveryCopy 的唯一填充点）。 */
  function startupRecoveryCopy(): StartupRecoveryCopy {
    const copy = currentShellCopy()
    return {
      exit: copy.quitButton,
      restart: copy.restartButton,
      safeModeRestart: copy.safeModeRestartButton,
      disablePlugins: copy.recoveryDisablePlugins,
      diagnosticReport: copy.recoveryGetDiagnosticReport,
      reportPending: copy.recoveryReportPending,
      reportUnavailable: copy.recoveryNoReport,
      reportLocation: copy.recoveryReportLocation,
      addressInUse: copy.recoveryAddressInUse,
      reinstallAdvice: copy.recoveryReinstall,
      detailTruncated: copy.recoveryDetailTruncated,
    }
  }

  /** 诚实信息提示框（诊断报告/日志目录），失败只记日志；对话框不可用时不静默假成功。 */
  function showInfoBox(title: string, detail: string): void {
    try {
      showVisibleMessageBoxSync({
        type: 'info',
        title,
        message: title,
        detail,
        buttons: [currentShellCopy().aboutOk],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
    } catch (error) {
      console.warn('[dsh-chamber] 信息提示框失败：', describeUnknownError(error))
    }
  }

  /** 恢复框「获取诊断报告」：受控定位 crash-*.log 并 shell.showItemInFolder（不读文件内容）。 */
  function showStartupDiagnosticReport(report: StartupRecoveryReportState): void {
    const copy = currentShellCopy()
    const logsDir = logsDirectory(app.getPath('userData'))
    const target = controlledRecoveryReportPath(logsDir, report.kind === 'ready' ? report.path : null)
    if (target === null) {
      showInfoBox(
        copy.recoveryGetDiagnosticReport,
        report.kind === 'unavailable'
          ? copy.recoveryNoReport
          : formatStartupRecoveryReportStatus(startupRecoveryCopy(), report),
      )
      return
    }
    try {
      shell.showItemInFolder(target)
    } catch (error) {
      console.error('[dsh-chamber] 诊断报告定位失败：', describeUnknownError(error))
      showInfoBox(
        copy.recoveryGetDiagnosticReport,
        `${copy.recoveryReportRevealFailed}\n\n${formatStartupRecoveryReportStatus(startupRecoveryCopy(), { kind: 'ready', path: target })}`,
      )
    }
  }

  /** Help → 定位最新诊断报告：本进程记录优先，其次目录内最新；无报告时诚实提示。 */
  function showLatestRecoveryReport(): void {
    if (quit.recovering) return
    const copy = currentShellCopy()
    const logsDir = logsDirectory(app.getPath('userData'))
    const target = controlledRecoveryReportPath(logsDir, diagnostics.latestCrashReportPath)
    if (target === null) {
      showInfoBox(copy.menuShowLatestReport, copy.recoveryNoReport)
      return
    }
    try {
      shell.showItemInFolder(target)
    } catch (error) {
      console.error('[dsh-chamber] 诊断报告定位失败：', describeUnknownError(error))
      showInfoBox(
        copy.menuShowLatestReport,
        `${copy.recoveryReportRevealFailed}\n\n${formatStartupRecoveryReportStatus(startupRecoveryCopy(), { kind: 'ready', path: target })}`,
      )
    }
  }

  /** Help → 打开日志目录（<userData>/logs 受控路径；缺失/打开失败时诚实提示）。 */
  function openRecoveryLogsFolder(): void {
    if (quit.recovering) return
    const copy = currentShellCopy()
    const dir = logsDirectory(app.getPath('userData'))
    if (!existsSync(dir)) {
      showInfoBox(copy.menuOpenLogsFolder, copy.recoveryLogsUnavailable)
      return
    }
    const reportFailure = (reason: string): void => {
      console.error('[dsh-chamber] 打开日志目录失败：', reason)
      showInfoBox(copy.menuOpenLogsFolder, copy.recoveryLogsOpenFailed.replace(/%@/gu, reason))
    }
    void shell.openPath(dir).then(
      error => {
        if (error !== '') reportFailure(error)
      },
      (error: unknown) => {
        reportFailure(describeUnknownError(error))
      },
    )
  }

  /**
   * 呈一次致命启动失败恢复框（上游 fatal-recovery.ts 与 Swift RecoveryDialog 的等价物）。
   * 按钮布局/按键语义全部由 startup-error.ts 的纯函数给定：退出 / 重启 /（可禁用
   * 插件且非锁冲突/地址占用时）备份并禁用第三方插件 /（报告可用时）获取诊断报告 /
   * （非受限时）安全模式重启；默认与 Esc 都落安全项（安全模式重启 > 重启）。
   * 单次呈现门：同一 fatal 经多条腿上报时只弹一次；对话框不可用按退出 fail-closed。
   * @param input - 标题与明细（明细经 formatStartupRecoveryDetail 截断并带报告状态）。
   * @param kind - 'startup'（致命启动失败）或 'already-running'（目录锁冲突）。
   * @param origin - 显式失败来源（决定 crash 报告 source 与 phase；不再由窗口存在与否推断）。
   * @param phaseOverride - 调用点已知的显式 phase（如初始 loadURL 失败固定 startup）。
   * @param backendReady - phase 未显式覆盖时的就绪事实（running/startup）。
   */
  function reportFatalStartupFailure(
    input: { title: string; detail: string },
    kind: StartupFailureKind,
    origin: CrashReportOrigin,
    phaseOverride?: CrashReportPhase,
    backendReady = false,
  ): void {
    // F20: any fatal startup failure before adoption must destroy the hidden precreated
    // shell; reportFatalStartupFailure is the single central gate for those paths.
    discardUnusedWindow()
    console.error(`[dsh-chamber] ${input.title}：${input.detail}`)
    shellLog.append(`[shell] 致命启动失败：${input.title}：${input.detail}`)
    if (startupRecoveryShown) return
    startupRecoveryShown = true
    // 本地报告（§18 行 1）：完整现场落盘，恢复框只给截断文案 + crash-*.log 路径——
    // 用户不必再猜「日志在哪」，也不必把整段 stderr 抄进截图。
    const crashContext = resolveCrashReportContext({ origin, backendReady, phaseOverride })
    const note = noteFatalReport({
      event: kind === 'already-running' ? 'lock-conflict' : 'startup-failure',
      source: crashContext.source,
      phase: crashContext.phase,
      detail: input.detail,
    })
    presentFatalRecoveryDialog(
      input,
      kind,
      note.crashReportPath === undefined ? { kind: 'unavailable' } : { kind: 'ready', path: note.crashReportPath },
      null,
    )
  }

  /**
   * 恢复框呈现循环（对齐 Swift runFatalRecovery）：诊断报告在本轮内定位后重绘；
   * 禁用插件走异步离线恢复，失败/取消后回到同一恢复框并带上失败原因。
   */
  function presentFatalRecoveryDialog(
    input: { title: string; detail: string },
    kind: StartupFailureKind,
    report: StartupRecoveryReportState,
    failure: string | null,
  ): void {
    const addressInUse = isAddressInUseError(input.detail)
    for (;;) {
      const copy = startupRecoveryCopy()
      const plan = planStartupRecovery(copy, kind, {
        canRestart: true,
        canDisablePlugins: true,
        report,
        addressInUse,
      })
      const detail = formatStartupRecoveryDetail(input.detail, copy, {
        report,
        addressInUse,
        showReinstallAdvice: kind !== 'already-running',
        failure,
      })
      let response: number | null = null
      try {
        response = showVisibleMessageBoxSync({
          type: 'error',
          title: input.title,
          message: input.title,
          detail,
          buttons: [...plan.buttons],
          defaultId: plan.defaultId,
          cancelId: plan.cancelId,
          noLink: true,
        })
      } catch (error) {
        console.error('[dsh-chamber] 启动失败恢复框不可用，按退出处理：', describeUnknownError(error))
      }
      if (response === null) {
        failClosedRecoveryExit()
        return
      }
      const action = resolveStartupRecoveryAction(plan, response)
      if (action === 'diagnostic-report') {
        showStartupDiagnosticReport(report)
        continue
      }

      void startRecoveryOperation(action, input, kind, report)
      return
    }
  }

  /** 恢复动作单次执行的结果（finished = 已重启/退出在途；cancelled 回恢复框）。 */
  type RecoveryActionOutcome =
    | { readonly status: 'finished' }
    | { readonly status: 'cancelled' }
    | { readonly status: 'failed'; readonly message: string }

  /** 恢复动作单飞运行器：异步任务保护/清理；失败/取消回到同一恢复框（单次呈现门保持不变）。 */
  async function startRecoveryOperation(
    action: RecoveryTaskAction,
    input: { title: string; detail: string },
    kind: StartupFailureKind,
    report: StartupRecoveryReportState,
  ): Promise<void> {
    if (!quit.beginRecovery()) {
      if (!quit.recovering && !quit.confirmed && !quit.sessionEnding) {
        await Promise.resolve()
        presentFatalRecoveryDialog(input, kind, report, currentShellCopy().recoveryWaitForUpdate)
      }
      return
    }
    shellLog.append(`[shell] 恢复动作开始：${kind}`)
    let outcome: RecoveryActionOutcome
    try {
      outcome = await performRecoveryAction(action)
    } catch (error) {
      console.error('[dsh-chamber] 恢复动作异常：', describeUnknownError(error))
      shellLog.append(`[shell] 恢复动作异常：${describeUnknownError(error)}`)
      outcome = { status: 'failed', message: currentShellCopy().recoveryProfileFailed }
    }
    shellLog.append(
      `[shell] 恢复动作结算：${outcome.status}${outcome.status === 'failed' ? `：${outcome.message}` : ''}`,
    )

    quit.endRecovery(outcome.status === 'finished')
    if (outcome.status === 'finished' || quit.requested || quit.confirmed) return
    presentFatalRecoveryDialog(input, kind, report, outcome.status === 'failed' ? outcome.message : null)
  }

  /**
   * 本地插件恢复主路径（对齐 Swift recoverPluginsAndRestart）：任务保护核对/确认 →
   * 停止本地实例并释放 in-process 控制面/宿主与 host-root/state-root 租约 → 调用
   * recoverLocalProfile 离线重置 Web profile（先落备份）→ 成功后 relaunch；失败时
   * 如实返回原因/备份位置（绝不假成功、不静默退出）。
   */
  async function performLocalProfileRecovery(): Promise<RecoveryActionOutcome> {
    const copy = () => currentShellCopy()
    console.log('[dsh-chamber] 本地插件恢复：任务保护已准备（含定时提醒），执行清理链并离线重置 Web profile')
    recoveryCleanupInProgress = true
    let cleanup: QuitCleanupResult
    try {
      cleanup = await runQuitCleanupChain()
    } finally {
      recoveryCleanupInProgress = false
    }
    releaseHostRootLease('本地插件恢复')
    if (quit.requested || quit.confirmed) return { status: 'finished' }
    let result
    try {
      result = await recoverLocalProfile(app.getPath('userData'), builtinDshWorkspace, undefined, {
        flavor: 'desktop',
        ...cleanup,
      })
    } catch (error) {
      console.error('[dsh-chamber] 本地插件恢复异常：', describeUnknownError(error))
      return { status: 'failed', message: copy().recoveryProfileFailed }
    }
    if (!result.ok) {
      console.warn(`[dsh-chamber] 本地插件恢复未完成：reason=${result.reason}`)
      return { status: 'failed', message: profileRecoveryFailureMessage(result.reason, copy(), result.backup) }
    }
    console.log(`[dsh-chamber] 本地插件恢复完成：backup=${result.backup ?? '无（无需修改）'}`)
    if (quit.requested || quit.confirmed) return { status: 'finished' }
    if (result.backup !== null) {
      const backupCopy = copy()
      try {
        showVisibleMessageBoxSync({
          type: 'info',
          title: backupCopy.recoveryDisablePlugins,
          message: backupCopy.recoveryDisablePlugins,
          detail: formatShellCopy(backupCopy.recoveryBackup, result.backup),
          buttons: [backupCopy.restartButton],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        })
      } catch (error) {
        console.warn('[dsh-chamber] 本地插件恢复备份提示框失败：', describeUnknownError(error))
      }
    }
    if (quit.requested || quit.confirmed) return { status: 'finished' }
    await relaunchForRecovery(false)
    return { status: 'finished' }
  }

  /** Check the current update facts at every boundary where acting on a
   * stale decision could reset the profile or restart into a pending install. */
  async function protectRecoveryAction(
    action: RecoveryTaskAction,
    copy: ShellStrings,
  ): Promise<RecoveryTaskPreparation> {
    let lateUpdate = false
    const blocked = () => action !== 'exit' && updatePending()
    const preparation = await prepareRecoveryTaskStop({
      action,
      copy,
      updatePending: updatePending(),
      updateInstallInFlight: quit.installReady,
      quitRequested: quit.requested,
      quitConfirmed: quit.confirmed,
      confirmingQuit: false,
      superseded: () => quit.confirmed || quit.sessionEnding,
      inspect: async (mode, prepareInstall) => (hasPlane() ? tasks.inspect(mode, prepareInstall) : null),
      confirm: async (reasons, install) => {
        const accepted = await (action === 'disable-plugins'
          ? dialogs.confirmProfile(copy, reasons)
          : action !== 'exit'
            ? dialogs.confirmRestart(copy, reasons)
            : install
              ? dialogs.confirmUpdateTasks(copy)
              : dialogs.confirmQuit(copy, reasons))
        lateUpdate = accepted && blocked()
        return accepted && !lateUpdate
      },
      prepare: async token => {
        if (blocked()) {
          lateUpdate = true
          throw new Error('recovery-wait-for-update')
        }
        await tasks.prepare(token)
        if (action === 'exit') tasks.claimHandoff(token)
      },
      cancel: token => tasks.cancel(token),
      log: (message, error) => console.warn(message, error === undefined ? '' : describeUnknownError(error)),
    })
    return lateUpdate ? { status: 'failed', message: copy.recoveryWaitForUpdate } : preparation
  }
  async function performRecoveryAction(action: RecoveryTaskAction): Promise<RecoveryActionOutcome> {
    const copy = currentShellCopy()
    for (let retry = 0; ; retry++) {
      const preparation = await protectRecoveryAction(action, copy)
      if (preparation.status === 'superseded' || quit.confirmed || quit.sessionEnding) return { status: 'finished' }
      if (preparation.status !== 'ready') return preparation
      const decision = decideRecoveryUpdateGuard({
        action,
        updateDownloadReady: updatePending(),
        updateInstallReady: preparation.updatePending || quit.installReady,
        retryUsed: retry > 0,
      })
      if (decision === 'retry-protection') continue
      if (decision === 'block') {
        if (preparation.token !== null) tasks.cancel(preparation.token)
        return { status: 'failed', message: copy.recoveryWaitForUpdate }
      }
      if (action === 'disable-plugins') return performLocalProfileRecovery()
      if (action !== 'exit') {
        await relaunchForRecovery(action === 'safe-mode-restart')
        return { status: 'finished' }
      }
      console.log('[dsh-chamber] 恢复动作：退出（任务保护已通过；执行清理链并释放租约后 exit 1）')
      await runQuitCleanupChain()
      releaseHostRootLease('恢复退出')
      // Re-sample after cleanup too: if an update completed during cleanup, exit via
      // app.quit() so install-on-quit can run instead of app.exit(1).
      const liveUpdatePending = updatePending()
      if (preparation.updatePending || liveUpdatePending) {
        console.log('[dsh-chamber] 恢复退出：更新已下载待装，走正常 quit 退出链以安装更新（exit 0）')

        quit.quitAfterRecovery()
        return { status: 'finished' }
      }
      console.log('[dsh-chamber] 恢复退出清理完成：控制面已停止（state-root 租约释放）、host-root 租约已释放')
      app.exit(1)
      return { status: 'finished' }
    }
  }
  /** 恢复框不可用时的 fail-closed 退出：仍先执行清理链并释放 host-root 租约（无对话框可确认）。 */
  function failClosedRecoveryExit(): void {
    console.error('[dsh-chamber] 恢复框不可用：按退出 fail-closed（先执行清理链并释放租约）')
    void runQuitCleanupChain().finally(() => {
      releaseHostRootLease('恢复框不可用退出')
      app.exit(1)
    })
  }

  /**
   * 恢复重启腿：先排队 app.relaunch()（清理腿超时强退也不丢重启），再 await 既有
   * 退出清理链（与 will-quit 同一份 runQuitCleanupChain），释放 host-root 租约后才
   * app.exit(0)。安全模式：先备份 chamber 自持文件（只备份、绝不改写 dsh profile），
   * 再把 DSH_CHAMBER_SAFE_MODE 写进本进程 env（安全模式=1，普通重启显式=0，避免
   * 继承上一轮的安全模式）——app.relaunch() 的新实例继承该环境。
   * @param safeMode - true = 安全模式重启（跳过 chamber 宿主包 seeding 与 extra rows）。
   */
  async function relaunchForRecovery(safeMode: boolean): Promise<void> {
    if (recoveryRelaunchInProgress) return
    recoveryRelaunchInProgress = true
    process.env[SAFE_MODE_ENV] = safeMode ? '1' : '0'
    if (safeMode) {
      const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
      for (const outcome of backupChamberStateForRecovery({ userDataDir: app.getPath('userData'), stamp })) {
        const suffix = outcome.error === undefined ? '' : `（${outcome.error}）`
        console.log(`[dsh-chamber] 安全模式备份 ${outcome.id}：${outcome.status}${suffix} → ${outcome.destination}`)
      }
    }
    app.relaunch()
    await runQuitCleanupChain()

    releaseHostRootLease('重启')
    console.log(`[dsh-chamber] 清理完成：控制面已停止、host-root 租约已释放——重启新实例（安全模式=${safeMode}）`)
    app.exit(0)
  }

  return {
    reportFatalStartupFailure,
    showLatestRecoveryReport,
    openRecoveryLogsFolder,
    relaunchForRecovery,
    get cleaningProfile() {
      return recoveryCleanupInProgress
    },
  }
}
export type StartupRecovery = ReturnType<typeof createStartupRecovery>
