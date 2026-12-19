/**
 * Shell-owned copy for the Electron flavor — the upstream analogue is
 * apps/desktop/src/locale.ts (typed dictionaries + resolveDesktopLocale()).
 * Scope: the strings the **native chrome** renders itself (tray, error boxes, the
 * quit dialog). The Web UI owns its own i18n and is untouched.
 *
 * Resolve supported primary language tags before falling back to English.
 */

import { ja, es, fr, de, ru, pt } from './shell-translations.ts'

export type ShellLocaleId = 'zh-CN' | 'en' | 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'

export interface ShellStrings {
  /** Word used in the tray tooltip next to the control-plane URL. */
  readonly controlPlane: string
  readonly trayShowWindow: string
  readonly trayQuit: string
  /** 首次关闭到托盘的一次性提示标题/正文/确认（上游 backgroundNoticeBody/Confirm 语义）。 */
  readonly backgroundNoticeTitle: string
  readonly backgroundNoticeBody: string
  readonly backgroundNoticeConfirm: string
  readonly startupFailedTitle: string
  readonly rendererCrashedTitle: string
  readonly rendererCrashedMessage: string
  readonly alreadyRunningTitle: string
  readonly quitConfirmTitle: string
  /** `<prefix><reasons joined by join><suffix>` — the reasons come from core. */
  readonly quitDetailPrefix: string
  readonly quitDetailJoin: string
  readonly quitDetailSuffix: string
  readonly quitButton: string
  readonly cancelButton: string
  /** 致命启动失败恢复框：重启（走既有清理链后 relaunch）。 */
  readonly restartButton: string
  /** 致命启动失败恢复框：安全模式重启（跳过 chamber 宿主包 seeding 与 extra rows）。 */
  readonly safeModeRestartButton: string
  /** 恢复框：备份并禁用本地 Web profile 的第三方插件后重启（Swift recovery.disablePlugins）。 */
  readonly recoveryDisablePlugins: string
  /** 恢复框：获取/定位诊断报告（Swift recovery.getReport）。 */
  readonly recoveryGetDiagnosticReport: string
  /** 恢复框报告状态：保存中（Swift recovery.reportPending）。 */
  readonly recoveryReportPending: string
  /** 恢复框报告状态：`诊断报告：%@`（%@ = crash-*.log 路径；Swift recovery.reportLocation）。 */
  readonly recoveryReportLocation: string
  /** 恢复框/Help：诊断报告不可用（Swift recovery.noReport）。 */
  readonly recoveryNoReport: string
  /** 恢复框：报告定位失败（Swift recovery.reportRevealFailed）。 */
  readonly recoveryReportRevealFailed: string
  /** 恢复框：端口被另一实例占用（Swift recovery.addressInUse）。 */
  readonly recoveryAddressInUse: string
  /** 恢复框：应用文件损坏时的重装建议（Swift recovery.reinstall）。 */
  readonly recoveryReinstall: string
  /** 恢复框：错误详情截短标记（Swift recovery.detailTruncated）。 */
  readonly recoveryDetailTruncated: string
  /** 恢复框：禁用插件前确认文案（Swift recovery.confirmProfile）。 */
  readonly recoveryConfirmProfile: string
  /** `Profile 备份位置 %@`（%@ = 备份目录；Swift recovery.backup）。 */
  readonly recoveryBackup: string
  /** 本地 profile 恢复失败原因（Swift recovery.profileBusy/profileUnsafe/writersUnproven/runtimeUnavailable/profileFailed/restartFailed/resumeFailed/waitForUpdate）。 */
  readonly recoveryProfileBusy: string
  readonly recoveryProfileUnsafe: string
  readonly recoveryWritersUnproven: string
  readonly recoveryRuntimeUnavailable: string
  readonly recoveryProfileFailed: string
  readonly recoveryRestartFailed: string
  readonly recoveryResumeFailed: string
  readonly recoveryWaitForUpdate: string
  /** 恢复动作任务检查不可用/已变化（Swift NativeText recoveryTasksUnavailable/Changed）。 */
  readonly recoveryTasksUnavailable: string
  readonly recoveryTasksChanged: string
  /** Help：日志目录不存在 / 打开失败（`%@` = 错误）。 */
  readonly recoveryLogsUnavailable: string
  readonly recoveryLogsOpenFailed: string
  /** 原生菜单（Windows caption Application/Edit 与 context-menu；对齐 Swift NativeText en/zh）。 */
  readonly menuApplication: string
  readonly menuEdit: string
  /** `关于 %@`（%@ = 产品显示名）。 */
  readonly menuAbout: string
  readonly menuSettings: string
  readonly menuCheckUpdates: string
  readonly menuReloadPage: string
  readonly menuRestartAppHost: string
  readonly menuToggleDevTools: string
  readonly menuTimedKeepAwake: string
  readonly menuEndTimedKeepAwake: string
  /** `退出 %@`（%@ = 产品显示名）。 */
  readonly menuQuit: string
  readonly menuUndo: string
  readonly menuRedo: string
  readonly menuCut: string
  readonly menuCopy: string
  readonly menuPaste: string
  readonly menuDelete: string
  readonly menuSelectAll: string
  /** `版本 %@`（%@ = app.getVersion()）。 */
  readonly aboutVersion: string
  readonly aboutOk: string
  /** 托盘待办分区标题与条目种类（Swift tray.todo.*）。 */
  readonly trayTodoTitle: string
  readonly trayTodoApproval: string
  readonly trayTodoPlanReview: string
  readonly trayTodoQuestion: string
  readonly trayTodoCompleted: string
  readonly trayTodoStale: string
  /** `打开窗口查看其余 %d 项`（%d = remaining）。 */
  readonly trayTodoMore: string
  /** 退出确认原因（Swift NativeText quitActiveTasks/quitScheduledTasks）。 */
  readonly quitActiveTasks: string
  readonly quitScheduledTasks: string
  /** 退出任务事实不可得提示（Swift QuitCoordinator.UnavailableAlert）。 */
  readonly quitUnavailableTitle: string
  /** `未能在 %d 秒内确认本地任务状态…`（%d = timeout seconds）。 */
  readonly quitUnavailableDetail: string
  readonly quitWaitButton: string
  readonly quitForceButton: string
  /** 更新安装任务保护（Swift NativeText updateTasks* / recoveryWritersUnproven）。 */
  readonly updateTasksTitle: string
  readonly updateTasksConfirm: string
  readonly updateTasksInstall: string
  readonly updateTasksLater: string
  readonly updateTasksUnavailable: string
  readonly updateTasksChanged: string
  readonly updateTasksStopUnproven: string
  readonly updateTasksStopFailed: string
  /** Help 菜单与项目主页项（Swift menu.help / menu.appHelp）。 */
  readonly menuHelp: string
  /** `%@ 帮助`（%@ = 产品显示名）。 */
  readonly menuAppHelp: string
  /** Help 菜单恢复项（Swift addRecoveryItems：诊断报告定位/禁用插件；Electron 只加报告定位与日志目录）。 */
  readonly menuShowLatestReport: string
  readonly menuOpenLogsFolder: string
}

const ZH: ShellStrings = {
  controlPlane: '控制面',
  trayShowWindow: '显示窗口',
  trayQuit: '退出 dsh-chamber',
  backgroundNoticeTitle: 'dsh-chamber 仍在后台运行',
  backgroundNoticeBody: '正在运行的任务不会中断，可在系统托盘中重新打开窗口',
  backgroundNoticeConfirm: '确认',
  startupFailedTitle: 'dsh-chamber 启动失败',
  rendererCrashedTitle: 'dsh-chamber 前端异常',
  rendererCrashedMessage: '前端渲染进程反复崩溃，已停止自动恢复。请重新启动应用。',
  alreadyRunningTitle: 'dsh-chamber 已在运行',
  quitConfirmTitle: '退出 dsh-chamber？',
  quitDetailPrefix: '退出将停止',
  quitDetailJoin: '与',
  quitDetailSuffix: '。确定退出？',
  quitButton: '退出',
  cancelButton: '取消',
  restartButton: '重启',
  safeModeRestartButton: '安全模式重启',
  recoveryDisablePlugins: '备份并禁用第三方插件',
  recoveryGetDiagnosticReport: '获取诊断报告',
  recoveryReportPending: '正在保存诊断报告。选择“获取诊断报告”可再次检查。',
  recoveryReportLocation: '诊断报告：%@',
  recoveryNoReport: '诊断报告暂不可用。',
  recoveryReportRevealFailed: '无法定位诊断报告。请通过下方路径查找文件。',
  recoveryAddressInUse: '另一个 DSH 实例正在使用所需端口。请关闭该实例，再重启 Chamber。',
  recoveryReinstall: '如果应用文件缺失或损坏，请退出并重新安装 Chamber。任务数据存储在独立位置。',
  recoveryDetailTruncated: '… 错误详情已截短。',
  recoveryConfirmProfile:
    'Chamber 将停止本地实例，备份其 Web profile，并恢复该 profile 默认的插件包列表和插件设置。已安装的包会保留。完成后应用将重启。',
  recoveryBackup: 'Profile 备份位置 %@',
  recoveryProfileBusy: '本地 profile 正被另一进程使用。请等它停止后重试。',
  recoveryProfileUnsafe: '无法安全读取本地 Web profile。',
  recoveryWritersUnproven: '无法确认写入本地数据的进程是否已全部停止。请检查本地实例后重试。',
  recoveryRuntimeUnavailable: '无法加载随 dsh 运行时安装的恢复工具。',
  recoveryProfileFailed: '本地 profile 恢复未能完成，可重试或打开诊断报告。',
  recoveryRestartFailed: '无法确认应用已重启。可以重试或退出。',
  recoveryResumeFailed: '本地服务未能恢复。请重启 Chamber 后重新连接。',
  recoveryWaitForUpdate: '请等待当前更新或退出检查结束，再重试恢复。',
  recoveryTasksUnavailable: '无法核对本地任务。请等本地实例状态稳定后重试。',
  recoveryTasksChanged: '确认后本地任务发生了变化。请重新核对任务并确认恢复。',
  recoveryLogsUnavailable: '日志目录不存在。',
  recoveryLogsOpenFailed: '无法打开日志目录：%@',
  menuApplication: '应用',
  menuEdit: '编辑',
  menuAbout: '关于 %@',
  menuSettings: '设置…',
  menuCheckUpdates: '检查更新…',
  menuReloadPage: '刷新页面',
  menuRestartAppHost: '重启应用与 Host',
  menuToggleDevTools: '开发者工具',
  menuTimedKeepAwake: '后台保持唤醒 30 分钟',
  menuEndTimedKeepAwake: '结束临时保持唤醒',
  menuQuit: '退出 %@',
  menuUndo: '撤销',
  menuRedo: '重做',
  menuCut: '剪切',
  menuCopy: '拷贝',
  menuPaste: '粘贴',
  menuDelete: '删除',
  menuSelectAll: '全选',
  aboutVersion: '版本 %@',
  aboutOk: '好',
  trayTodoTitle: '会话待办',
  trayTodoApproval: '等待审批',
  trayTodoPlanReview: '等待方案评审',
  trayTodoQuestion: '等待回答',
  trayTodoCompleted: '完成未读',
  trayTodoStale: '状态待同步',
  trayTodoMore: '打开窗口查看其余 %d 项',
  quitActiveTasks: '本地正在运行的任务和排队消息',
  quitScheduledTasks: '本地定时提醒',
  quitUnavailableTitle: '无法确认本地任务状态',
  quitUnavailableDetail:
    '未能在 %d 秒内确认本地任务状态，本次退出已取消。可以继续等待本地实例恢复，或强制退出并停止本地实例。',
  quitWaitButton: '继续等待',
  quitForceButton: '强制退出',
  updateTasksTitle: '安装更新',
  updateTasksConfirm: '安装更新会停止本地正在运行的任务和排队消息。现在安装吗？',
  updateTasksInstall: '停止任务并安装',
  updateTasksLater: '稍后安装',
  updateTasksUnavailable: '无法确认本地任务状态。请等待本地实例恢复，或先在连接设置中停止本地实例再重试。',
  updateTasksChanged: '确认后出现了新的本地任务、排队消息或定时提醒。请重新检查后再确认。',
  updateTasksStopUnproven: '无法确认写入本地数据的进程是否已全部停止。请检查本地实例后重试。',
  updateTasksStopFailed: '无法确认本地实例已完成退出清理。Chamber 会尝试重新启动本地实例，请检查本地任务后重试。',
  menuHelp: '帮助',
  menuAppHelp: '%@ 帮助',
  menuShowLatestReport: '定位最新诊断报告',
  menuOpenLogsFolder: '打开日志目录',
}

const EN: ShellStrings = {
  controlPlane: 'control plane',
  trayShowWindow: 'Show Window',
  trayQuit: 'Quit dsh-chamber',
  backgroundNoticeTitle: 'dsh-chamber is still running in the background',
  backgroundNoticeBody: 'Running tasks will continue. You can reopen the window from the system tray.',
  backgroundNoticeConfirm: 'Confirm',
  startupFailedTitle: 'dsh-chamber failed to start',
  rendererCrashedTitle: 'dsh-chamber renderer error',
  rendererCrashedMessage:
    'The renderer process crashed repeatedly, so automatic recovery stopped. Restart the application.',
  alreadyRunningTitle: 'dsh-chamber is already running',
  quitConfirmTitle: 'Quit dsh-chamber?',
  quitDetailPrefix: 'Quitting stops ',
  quitDetailJoin: ' and ',
  quitDetailSuffix: '. Quit anyway?',
  quitButton: 'Quit',
  cancelButton: 'Cancel',
  restartButton: 'Restart',
  safeModeRestartButton: 'Restart in safe mode',
  recoveryDisablePlugins: 'Back Up and Disable Third-Party Plugins',
  recoveryGetDiagnosticReport: 'Get Diagnostic Report',
  recoveryReportPending: 'The diagnostic report is being saved. Choose Get Diagnostic Report to check again.',
  recoveryReportLocation: 'Diagnostic report: %@',
  recoveryNoReport: 'A diagnostic report is unavailable.',
  recoveryReportRevealFailed: 'The report could not be located. Use the path below to check for the file.',
  recoveryAddressInUse: 'Another DSH instance is using the required port. Quit that instance, then restart Chamber.',
  recoveryReinstall:
    'If application files are missing or damaged, quit and reinstall Chamber. Tasks are stored separately.',
  recoveryDetailTruncated: '… Error details shortened.',
  recoveryConfirmProfile:
    'Chamber will stop the local instance, back up its Web profile, and restore the default bundle list and plugin settings for that profile. Installed packages will be kept. The app will then restart.',
  recoveryBackup: 'Profile backup: %@',
  recoveryProfileBusy: 'Another process is using the local profile. Try again once it has stopped.',
  recoveryProfileUnsafe: 'Chamber could not safely read the local Web profile.',
  recoveryWritersUnproven:
    'Chamber could not confirm that all processes writing local data have stopped. Check the local instance and try again.',
  recoveryRuntimeUnavailable: 'Chamber could not load the installed dsh runtime’s recovery tools.',
  recoveryProfileFailed: 'The local profile recovery could not be completed. Try again or open the diagnostic report.',
  recoveryRestartFailed: 'Chamber could not confirm the restart. You can try again or quit.',
  recoveryResumeFailed: 'The local service could not resume. Restart Chamber to reconnect.',
  recoveryWaitForUpdate: 'Wait for the current update or quit check to finish before retrying recovery.',
  recoveryTasksUnavailable: 'Chamber could not check local tasks. Try again once the local instance has settled.',
  recoveryTasksChanged: 'Local tasks changed after confirmation. Review the tasks and confirm recovery again.',
  recoveryLogsUnavailable: 'The logs folder does not exist.',
  recoveryLogsOpenFailed: 'Could not open the logs folder: %@',
  menuApplication: 'Application',
  menuEdit: 'Edit',
  menuAbout: 'About %@',
  menuSettings: 'Settings…',
  menuCheckUpdates: 'Check for Updates…',
  menuReloadPage: 'Reload Page',
  menuRestartAppHost: 'Restart App and Host',
  menuToggleDevTools: 'Developer tools',
  menuTimedKeepAwake: 'Keep Awake in Background for 30 Minutes',
  menuEndTimedKeepAwake: 'End Temporary Keep Awake',
  menuQuit: 'Quit %@',
  menuUndo: 'Undo',
  menuRedo: 'Redo',
  menuCut: 'Cut',
  menuCopy: 'Copy',
  menuPaste: 'Paste',
  menuDelete: 'Delete',
  menuSelectAll: 'Select All',
  aboutVersion: 'Version %@',
  aboutOk: 'OK',
  trayTodoTitle: 'Session To-Do',
  trayTodoApproval: 'Awaiting approval',
  trayTodoPlanReview: 'Awaiting plan review',
  trayTodoQuestion: 'Awaiting answer',
  trayTodoCompleted: 'Completed · Unread',
  trayTodoStale: 'Status may be out of date',
  trayTodoMore: 'Show Window for %d More',
  quitActiveTasks: 'active local tasks and queued messages',
  quitScheduledTasks: 'local scheduled reminders',
  quitUnavailableTitle: 'Could not check local tasks',
  quitUnavailableDetail:
    'Chamber could not check local tasks within %d seconds and cancelled this quit. You can wait for the local instance to recover or force quit and stop it.',
  quitWaitButton: 'Keep Waiting',
  quitForceButton: 'Force Quit',
  updateTasksTitle: 'Install Update',
  updateTasksConfirm: 'Installing this update will interrupt active local tasks and queued messages. Install now?',
  updateTasksInstall: 'Stop Tasks and Install',
  updateTasksLater: 'Install Later',
  updateTasksUnavailable:
    'Chamber could not check local tasks. Wait for the local instance to recover, or stop the instance in Connections before trying again.',
  updateTasksChanged:
    'New local work or a scheduled reminder appeared after confirmation. Check again before continuing.',
  updateTasksStopUnproven:
    'Chamber could not confirm that all processes writing local data have stopped. Check the local instance and try again.',
  updateTasksStopFailed:
    'Chamber could not confirm that the local instance finished cleaning up. It will try to restart the instance. Check your local tasks and try again.',
  menuHelp: 'Help',
  menuAppHelp: '%@ Help',
  menuShowLatestReport: 'Locate Latest Diagnostic Report',
  menuOpenLogsFolder: 'Open Logs Folder',
}

export const SHELL_STRINGS: Record<ShellLocaleId, ShellStrings> = {
  'zh-CN': ZH,
  en: EN,
  ja,
  es,
  fr,
  de,
  ru,
  pt,
}

/** Upstream `resolveDesktopLocale(locale)`: match the primary language of the active source. */
export function resolveShellLocale(locale: string): ShellLocaleId {
  const [primary] = locale.trim().toLowerCase().split(/[-_]/u)
  if (primary === 'zh') return 'zh-CN'
  return primary && Object.hasOwn(SHELL_STRINGS, primary) ? (primary as ShellLocaleId) : 'en'
}

/** The shell copy for Electron's `app.getLocale()`. */
export function shellStrings(locale: string): ShellStrings {
  return SHELL_STRINGS[resolveShellLocale(locale)]
}
