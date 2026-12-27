import type { MessageBoxOptions } from 'electron'
import type { ShellStrings } from '../shell-locale.ts'
import { describeUnknownError } from '../deep-link.ts'
import { updateTaskErrorCode, updateTaskRefusalDetail } from './recovery-task-protection.ts'

/** Format the shell copy placeholders (%@ / %d) used by menus and tray entries. */
export function formatShellCopy(template: string, ...values: ReadonlyArray<string | number>): string {
  let index = 0
  return template.replace(/%(?:@|d)/gu, () => String(values[index++] ?? ''))
}

/** The second choice cancels destructive actions. The unavailable-task
 * prompt deliberately defaults to waiting. A failed dialog always cancels. */
export function createTaskDialogs(
  showVisibleMessageBox: (options: MessageBoxOptions) => Promise<{ response: number }>,
) {
  async function confirm(
    title: string,
    detail: string,
    action: string,
    cancel: string,
    waitFirst = false,
  ): Promise<boolean> {
    const cancelId = waitFirst ? 0 : 1
    try {
      const { response } = await showVisibleMessageBox({
        type: 'warning',
        title,
        message: title,
        detail,
        buttons: waitFirst ? [cancel, action] : [action, cancel],
        defaultId: cancelId,
        cancelId,
        noLink: true,
      })
      return response === (waitFirst ? 1 : 0)
    } catch (error) {
      console.error('[dsh-chamber] 任务确认框失败：', describeUnknownError(error))
      return false
    }
  }
  async function showUpdateTaskRefusal(error: unknown, copy: ShellStrings): Promise<string> {
    const detail = updateTaskRefusalDetail(updateTaskErrorCode(error), copy)
    try {
      await showVisibleMessageBox({
        type: 'warning',
        title: copy.updateTasksTitle,
        message: copy.updateTasksTitle,
        detail,
        buttons: [copy.aboutOk],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
    } catch (dialogError) {
      console.error('[dsh-chamber] 更新安装提示框失败：', describeUnknownError(dialogError))
    }
    return detail
  }
  const summary = (copy: ShellStrings, reasons: readonly string[]) =>
    `${copy.quitDetailPrefix}${reasons.join(copy.quitDetailJoin)}${copy.quitDetailSuffix}`
  return {
    showUpdateTaskRefusal,
    confirmUpdateTasks: (copy: ShellStrings) =>
      confirm(copy.updateTasksTitle, copy.updateTasksConfirm, copy.updateTasksInstall, copy.updateTasksLater),
    confirmForceQuit: (copy: ShellStrings) =>
      confirm(
        copy.quitUnavailableTitle,
        formatShellCopy(copy.quitUnavailableDetail, 2),
        copy.quitForceButton,
        copy.quitWaitButton,
        true,
      ),
    confirmQuit: (copy: ShellStrings, reasons: readonly string[]) =>
      confirm(copy.quitConfirmTitle, summary(copy, reasons), copy.quitButton, copy.cancelButton),
    confirmRestart: (copy: ShellStrings, reasons: readonly string[]) =>
      confirm(copy.restartButton, summary(copy, reasons), copy.restartButton, copy.cancelButton),
    confirmProfile: (copy: ShellStrings, reasons: readonly string[]) =>
      confirm(
        copy.recoveryDisablePlugins,
        copy.recoveryConfirmProfile + (reasons.length ? '\n\n' + summary(copy, reasons) : ''),
        copy.recoveryDisablePlugins,
        copy.cancelButton,
      ),
  }
}
export type TaskDialogs = ReturnType<typeof createTaskDialogs>
