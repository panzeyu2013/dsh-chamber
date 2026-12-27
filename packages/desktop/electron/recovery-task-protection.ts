/**
 * Recovery-action task protection (design 14 D2 / design 23 §4 / Swift
 * AppDelegate+StartupRecovery.swift): every fatal-recovery action (exit, restart,
 * safe-mode restart, disable-plugins) must inspect local tasks — including scheduled
 * reminders — confirm active work, and prepare the local host stop before it continues.
 *
 * Electron-free pure orchestration: main.ts injects the real task inspector, dialogs and
 * handoff callbacks; tests inject fakes. Update-pending / explicit install-in-flight
 * states refuse recovery actions with the Swift recoveryWaitForUpdate copy.
 */

export type RecoveryTaskAction = 'exit' | 'restart' | 'safe-mode-restart' | 'disable-plugins'

/** Local task facts returned by the shared local-task-protection inspector. */
export interface RecoveryTaskInspection {
  readonly activeTasks: boolean
  readonly scheduledTasks: boolean
  readonly installToken?: string
}

/** Shell-locale subset required by the recovery gate (ShellStrings satisfies this). */
export interface RecoveryTaskCopy {
  readonly recoveryWaitForUpdate: string
  readonly recoveryTasksUnavailable: string
  readonly recoveryTasksChanged: string
  readonly updateTasksStopUnproven: string
  readonly updateTasksStopFailed: string
  readonly quitActiveTasks: string
  readonly quitScheduledTasks: string
}

export type RecoveryTaskFailureCode =
  | 'update-tasks-unavailable'
  | 'update-tasks-changed'
  | 'update-tasks-stop-unproven'
  | 'update-tasks-stop-failed'

/** Update/install refusal copy used by main's updateTaskRefusalDetail path. */
export interface UpdateTaskFailureCopy {
  readonly updateTasksUnavailable: string
  readonly updateTasksChanged: string
  readonly updateTasksStopUnproven: string
  readonly updateTasksStopFailed: string
}

/**
 * Map local-task-protection error messages onto the stable Swift refusal codes.
 * Shared pure leaf for both recovery actions and update/install refusals; main.ts's
 * updateTaskErrorCode migration imports this instead of keeping a second copy.
 */
export function classifyRecoveryTaskError(error: unknown): RecoveryTaskFailureCode {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('update-tasks-changed')) return 'update-tasks-changed'
  if (message.includes('update-tasks-stop-unproven')) return 'update-tasks-stop-unproven'
  if (message.includes('update-tasks-stop-failed')) return 'update-tasks-stop-failed'
  return 'update-tasks-unavailable'
}

/** Shared alias for main.ts's updateTaskErrorCode (same single classifier). */
export const updateTaskErrorCode = classifyRecoveryTaskError

/** Update/install refusal detail (Swift UpdateTaskProtection.Refusal.detail copy). */
export function updateTaskRefusalDetail(code: RecoveryTaskFailureCode, copy: UpdateTaskFailureCopy): string {
  switch (code) {
    case 'update-tasks-changed':
      return copy.updateTasksChanged
    case 'update-tasks-stop-unproven':
      return copy.updateTasksStopUnproven
    case 'update-tasks-stop-failed':
      return copy.updateTasksStopFailed
    default:
      return copy.updateTasksUnavailable
  }
}

/** Swift AppDelegate+StartupRecovery.recoveryErrorText: recovery uses its own unavailable/
 *  changed copy while stop failures keep UpdateTaskProtection.Refusal.detail. */
export function recoveryTaskFailureMessage(error: unknown, copy: RecoveryTaskCopy): string {
  switch (classifyRecoveryTaskError(error)) {
    case 'update-tasks-changed':
      return copy.recoveryTasksChanged
    case 'update-tasks-stop-unproven':
      return copy.updateTasksStopUnproven
    case 'update-tasks-stop-failed':
      return copy.updateTasksStopFailed
    default:
      return copy.recoveryTasksUnavailable
  }
}

export interface RecoveryTaskProtectionDeps {
  readonly action: RecoveryTaskAction
  readonly copy: RecoveryTaskCopy
  /** A downloaded update is pending install-on-quit (Swift mayInstallOnQuit). */
  readonly updatePending: boolean
  /** Explicit update-install authorization/prepared or in-flight state. */
  readonly updateInstallInFlight: boolean
  readonly quitRequested: boolean
  readonly quitConfirmed: boolean
  readonly confirmingQuit: boolean
  /** System shutdown/termination already confirmed: stop prompting/preparing. */
  readonly superseded: () => boolean
  /** Inspect local tasks; null = no control plane/local host to protect. The action is
   *  always 'quit' (including scheduled reminders); prepareInstall requests an install token. */
  readonly inspect: (action: 'quit', prepareInstall: boolean) => Promise<RecoveryTaskInspection | null>
  /** Ask the user; true = continue. `reasons` are already localized. For exit with update
   *  pending the caller chooses the update-task dialog; otherwise the quit/restart/profile copy. */
  readonly confirm: (reasons: readonly string[], updatePending: boolean) => Promise<boolean>
  readonly prepare: (token: string) => Promise<void>
  readonly cancel: (token: string) => void
  readonly log?: (message: string, error?: unknown) => void
}

export type RecoveryTaskPreparation =
  | { readonly status: 'ready'; readonly token: string | null; readonly updatePending: boolean }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly message: string }
  | { readonly status: 'superseded' }

/**
 * Prepare one recovery action: inspect → (confirm when work exists / profile recovery) →
 * prepare(token). Non-quit recovery actions refuse while an update is pending or an
 * explicit install authorization is in flight; exit follows normal quit semantics and
 * only prepares an install token when the update is pending.
 */
export async function prepareRecoveryTaskStop(deps: RecoveryTaskProtectionDeps): Promise<RecoveryTaskPreparation> {
  const { action, copy } = deps
  if (deps.superseded()) return { status: 'superseded' }
  if (action === 'exit') {
    if (deps.quitConfirmed || deps.quitRequested) return { status: 'superseded' }
    if (deps.updateInstallInFlight || deps.confirmingQuit) {
      deps.log?.('[dsh-chamber] 更新安装/退出确认在途，拒绝恢复退出')
      return { status: 'failed', message: copy.recoveryWaitForUpdate }
    }
  } else if (
    deps.updatePending ||
    deps.updateInstallInFlight ||
    deps.quitRequested ||
    deps.quitConfirmed ||
    deps.confirmingQuit
  ) {
    deps.log?.('[dsh-chamber] 更新待装/安装授权在途，拒绝恢复动作')
    return { status: 'failed', message: copy.recoveryWaitForUpdate }
  }

  let inspection: RecoveryTaskInspection | null
  try {
    // Exit mirrors normal quit: the install token exists only when an update is pending.
    // Restart/safe-mode/disable-plugins always request the token and include reminders.
    inspection = await deps.inspect('quit', action === 'exit' ? deps.updatePending : true)
  } catch (error) {
    if (deps.superseded()) return { status: 'superseded' }
    deps.log?.('[dsh-chamber] 恢复动作任务检查失败：', error)
    return { status: 'failed', message: recoveryTaskFailureMessage(error, copy) }
  }
  if (deps.superseded()) {
    if (inspection?.installToken !== undefined) deps.cancel(inspection.installToken)
    return { status: 'superseded' }
  }

  const reasons: string[] = []
  if (inspection?.activeTasks === true) reasons.push(copy.quitActiveTasks)
  if (inspection?.scheduledTasks === true) reasons.push(copy.quitScheduledTasks)
  const mustConfirm = action === 'disable-plugins' || reasons.length > 0
  if (mustConfirm) {
    let confirmed = false
    try {
      confirmed = await deps.confirm(reasons, action === 'exit' && deps.updatePending)
    } catch (error) {
      deps.log?.('[dsh-chamber] 恢复动作确认框失败：', error)
      confirmed = false
    }
    if (deps.superseded()) {
      if (inspection?.installToken !== undefined) deps.cancel(inspection.installToken)
      return { status: 'superseded' }
    }
    if (!confirmed) {
      if (inspection?.installToken !== undefined) deps.cancel(inspection.installToken)
      return { status: 'cancelled' }
    }
  }

  let token: string | null = null
  if (action === 'exit') {
    if (deps.updatePending) {
      if (inspection?.installToken === undefined) {
        return { status: 'failed', message: copy.recoveryTasksUnavailable }
      }
      token = inspection.installToken
    }
  } else if (inspection !== null) {
    if (inspection.installToken === undefined) {
      return { status: 'failed', message: copy.recoveryTasksUnavailable }
    }
    token = inspection.installToken
  }
  if (token !== null) {
    try {
      await deps.prepare(token)
    } catch (error) {
      deps.cancel(token)
      if (deps.superseded()) return { status: 'superseded' }
      deps.log?.('[dsh-chamber] 恢复动作停止本地任务失败：', error)
      return { status: 'failed', message: recoveryTaskFailureMessage(error, copy) }
    }
    if (deps.superseded()) {
      deps.cancel(token)
      return { status: 'superseded' }
    }
  }
  return { status: 'ready', token, updatePending: deps.updatePending }
}
