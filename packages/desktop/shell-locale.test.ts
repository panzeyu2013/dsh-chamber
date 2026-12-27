/**
 * Shell-owned copy lock: the Electron flavor resolves the
 * native-chrome strings from typed dictionaries, mirroring upstream
 * apps/desktop/src/locale.ts (match the primary language). Scope = tray, error boxes and
 * the quit dialog; the Web UI keeps its own i18n.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SHELL_STRINGS, resolveShellLocale, shellStrings } from './shell-locale.ts'

const DESKTOP = dirname(fileURLToPath(import.meta.url))
const main = readFileSync(join(DESKTOP, 'electron', 'main.ts'), 'utf8')

test('shell locale: upstream resolve rule (match the primary language)', () => {
  assert.equal(resolveShellLocale('zh-Hans-CN'), 'zh-CN')
  assert.equal(resolveShellLocale('ZH'), 'zh-CN')
  assert.equal(resolveShellLocale('zh-TW'), 'zh-CN')
  assert.equal(resolveShellLocale('en-US'), 'en')
  assert.equal(resolveShellLocale('fr-FR'), 'fr')
  assert.equal(resolveShellLocale(''), 'en')
  assert.equal(shellStrings('zh-CN').quitButton, '退出')
  assert.equal(shellStrings('de').quitButton, 'Beenden')
})

test('shell locale: every packaged language resolves and carries the same keys and format arguments', () => {
  assert.deepEqual(Object.keys(SHELL_STRINGS).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh-CN'])
  assert.equal(resolveShellLocale('zhx'), 'en')
  assert.equal(resolveShellLocale('toString'), 'en')
  for (const [id, strings] of Object.entries(SHELL_STRINGS)) {
    assert.equal(resolveShellLocale(id + '_Latn'), id)
    assert.deepEqual(Object.keys(strings).sort(), Object.keys(SHELL_STRINGS.en).sort())
    for (const [key, value] of Object.entries(strings)) {
      const expected = SHELL_STRINGS.en[key as keyof typeof SHELL_STRINGS.en]
      assert.deepEqual(value.match(/%[@d]/gu), expected.match(/%[@d]/gu), id + '.' + key)
      assert.equal(typeof value, 'string', id + '.' + key + ' must be a string')
      assert.ok(value.length > 0, id + '.' + key + ' must not be empty')
    }
  }
  assert.deepEqual(
    Object.keys(SHELL_STRINGS['zh-CN']).sort(),
    Object.keys(SHELL_STRINGS.en).sort(),
    'both dictionaries must stay in lockstep',
  )
})

test('shell locale: preload caption labels match every native application and edit menu', () => {
  const preload = readFileSync(join(DESKTOP, 'electron/preload.cts'), 'utf8')
  for (const [id, strings] of Object.entries(SHELL_STRINGS)) {
    const key = id === 'zh-CN' ? "'zh-CN'" : id
    assert.ok(preload.includes(key + ": { application: '" + strings.menuApplication + "', edit: '" + strings.menuEdit + "'"), id)
  }
})

test('shell locale: Swift resources have the same keys and ordered format arguments in all languages', () => {
  const resources = join(DESKTOP, '../../macos/Sources/DSHChamber/Resources')
  function read(id: string) {
    const content = readFileSync(join(resources, id + '.lproj/Localizable.strings'), 'utf8')
    const entries = new Map<string, string[]>()
    for (const line of content.split('\n')) {
      if (!line.startsWith('"')) continue
      const pair = /^"([^"]+)" = (".*");$/u.exec(line)
      assert.ok(pair, line)
      const value: string = JSON.parse(pair[2])
      assert.ok(value.trim() && !entries.has(pair[1]), id + '.' + pair[1])
      entries.set(pair[1], value.match(/%(?:lld|ld|d|@)/gu) ?? [])
    }
    return entries
  }
  const expected = read('en')
  assert.ok(expected.has('menu.reload'))
  for (const id of Object.keys(SHELL_STRINGS)) {
    assert.deepEqual(read(id === 'zh-CN' ? 'zh-Hans' : id), expected, id)
  }
})

test('shell locale: native menu / session-todo / quit-task copy aligns Swift NativeText zh-Hans/en', () => {
  const zh = shellStrings('zh-CN')
  const en = shellStrings('en')
  assert.deepEqual(
    [zh.menuApplication, zh.menuEdit, zh.menuAbout, zh.menuCheckUpdates, zh.menuTimedKeepAwake, zh.menuEndTimedKeepAwake, zh.menuQuit],
    ['应用', '编辑', '关于 %@', '检查更新…', '后台保持唤醒 30 分钟', '结束临时保持唤醒', '退出 %@'],
  )
  assert.deepEqual(
    [zh.menuUndo, zh.menuRedo, zh.menuCut, zh.menuCopy, zh.menuPaste, zh.menuDelete, zh.menuSelectAll],
    ['撤销', '重做', '剪切', '拷贝', '粘贴', '删除', '全选'],
  )
  assert.deepEqual([zh.aboutVersion, zh.aboutOk], ['版本 %@', '好'])
  assert.deepEqual(
    [zh.trayTodoTitle, zh.trayTodoApproval, zh.trayTodoPlanReview, zh.trayTodoQuestion, zh.trayTodoCompleted, zh.trayTodoStale, zh.trayTodoMore],
    ['会话待办', '等待审批', '等待方案评审', '等待回答', '完成未读', '状态待同步', '打开窗口查看其余 %d 项'],
  )
  assert.deepEqual(
    [zh.quitActiveTasks, zh.quitScheduledTasks, zh.quitUnavailableTitle, zh.quitWaitButton, zh.quitForceButton],
    ['本地正在运行的任务和排队消息', '本地定时提醒', '无法确认本地任务状态', '继续等待', '强制退出'],
  )
  assert.deepEqual(
    [en.menuAbout, en.menuCheckUpdates, en.menuTimedKeepAwake, en.menuEndTimedKeepAwake, en.menuQuit, en.aboutOk],
    ['About %@', 'Check for Updates…', 'Keep Awake in Background for 30 Minutes', 'End Temporary Keep Awake', 'Quit %@', 'OK'],
  )
  assert.deepEqual(
    [en.trayTodoTitle, en.trayTodoApproval, en.trayTodoPlanReview, en.trayTodoQuestion, en.trayTodoCompleted, en.trayTodoStale, en.trayTodoMore],
    ['Session To-Do', 'Awaiting approval', 'Awaiting plan review', 'Awaiting answer', 'Completed · Unread', 'Status may be out of date', 'Show Window for %d More'],
  )
  assert.deepEqual(
    [en.quitActiveTasks, en.quitScheduledTasks, en.quitUnavailableTitle, en.quitWaitButton, en.quitForceButton],
    ['active local tasks and queued messages', 'local scheduled reminders', 'Could not check local tasks', 'Keep Waiting', 'Force Quit'],
  )
})

test('shell locale: update-install task protection and Help copy aligns Swift NativeText zh-Hans/en', () => {
  const zh = shellStrings('zh-CN')
  const en = shellStrings('en')
  assert.deepEqual(
    [zh.updateTasksTitle, zh.updateTasksConfirm, zh.updateTasksInstall, zh.updateTasksLater],
    ['安装更新', '安装更新会停止本地正在运行的任务和排队消息。现在安装吗？', '停止任务并安装', '稍后安装'],
  )
  assert.deepEqual(
    [zh.updateTasksUnavailable, zh.updateTasksChanged, zh.updateTasksStopUnproven, zh.updateTasksStopFailed],
    [
      '无法确认本地任务状态。请等待本地实例恢复，或先在连接设置中停止本地实例再重试。',
      '确认后出现了新的本地任务、排队消息或定时提醒。请重新检查后再确认。',
      '无法确认写入本地数据的进程是否已全部停止。请检查本地实例后重试。',
      '无法确认本地实例已完成退出清理。Chamber 会尝试重新启动本地实例，请检查本地任务后重试。',
    ],
  )
  assert.deepEqual(
    [en.updateTasksTitle, en.updateTasksConfirm, en.updateTasksInstall, en.updateTasksLater],
    ['Install Update', 'Installing this update will interrupt active local tasks and queued messages. Install now?', 'Stop Tasks and Install', 'Install Later'],
  )
  assert.deepEqual(
    [en.updateTasksUnavailable, en.updateTasksChanged, en.updateTasksStopUnproven, en.updateTasksStopFailed],
    [
      'Chamber could not check local tasks. Wait for the local instance to recover, or stop the instance in Connections before trying again.',
      'New local work or a scheduled reminder appeared after confirmation. Check again before continuing.',
      'Chamber could not confirm that all processes writing local data have stopped. Check the local instance and try again.',
      'Chamber could not confirm that the local instance finished cleaning up. It will try to restart the instance. Check your local tasks and try again.',
    ],
  )
  assert.deepEqual([zh.menuHelp, zh.menuAppHelp, en.menuHelp, en.menuAppHelp], ['帮助', '%@ 帮助', 'Help', '%@ Help'])
  assert.deepEqual(
    [zh.recoveryTasksUnavailable, zh.recoveryTasksChanged, en.recoveryTasksUnavailable, en.recoveryTasksChanged],
    [
      '无法核对本地任务。请等本地实例状态稳定后重试。',
      '确认后本地任务发生了变化。请重新核对任务并确认恢复。',
      'Chamber could not check local tasks. Try again once the local instance has settled.',
      'Local tasks changed after confirmation. Review the tasks and confirm recovery again.',
    ],
  )
})

test('shell chrome resolves the cached locale instead of hardcoding copy', () => {
  assert.match(main, /function currentShellCopy\(\): ShellStrings \{\s*return shellStrings\(shellLanguage \?\? app\.getLocale\(\)\);?$/m,
    'main.ts chrome copy resolves the cached shell language with OS fallback')
  assert.match(main, /shellLanguage = readShellLocaleCache\(app\.getPath\('userData'\)\) \?\? app\.getLocale\(\);?$/m,
    'startup prefers the cached shell locale and falls back to app.getLocale()')
  const chrome = ['main', 'main-window', 'startup-recovery', 'renderer-recovery', 'desktop-tray', 'windows-menu', 'task-dialogs']
    .map(name => [name, readFileSync(join(DESKTOP, 'electron', name + '.ts'), 'utf8')] as const)
  for (const literal of [
    "'显示窗口'",
    "'退出 dsh-chamber'",
    "'退出 dsh-chamber？'",
    "'dsh-chamber 启动失败'",
    "'dsh-chamber 已在运行'",
    "'dsh-chamber 前端异常'",
  ]) {
    for (const [name, source] of chrome) assert.ok(!source.includes(literal), name + '.ts must not hardcode ' + literal)
  }
})

test('shell locale: recovery dialog / Help copy aligns Swift NativeText zh-Hans/en', () => {
  const zh = shellStrings('zh-CN')
  const en = shellStrings('en')
  assert.deepEqual(
    [zh.recoveryDisablePlugins, zh.recoveryGetDiagnosticReport, zh.recoveryReportPending, zh.recoveryReportLocation, zh.recoveryNoReport, zh.recoveryConfirmProfile, zh.recoveryBackup, zh.menuShowLatestReport, zh.menuOpenLogsFolder],
    [
      '备份并禁用第三方插件',
      '获取诊断报告',
      '正在保存诊断报告。选择“获取诊断报告”可再次检查。',
      '诊断报告：%@',
      '诊断报告暂不可用。',
      'Chamber 将停止本地实例，备份其 Web profile，并恢复该 profile 默认的插件包列表和插件设置。已安装的包会保留。完成后应用将重启。',
      'Profile 备份位置 %@',
      '定位最新诊断报告',
      '打开日志目录',
    ],
  )
  assert.deepEqual(
    [en.recoveryDisablePlugins, en.recoveryGetDiagnosticReport, en.recoveryReportPending, en.recoveryReportLocation, en.recoveryNoReport, en.recoveryConfirmProfile, en.recoveryBackup, en.menuShowLatestReport, en.menuOpenLogsFolder],
    [
      'Back Up and Disable Third-Party Plugins',
      'Get Diagnostic Report',
      'The diagnostic report is being saved. Choose Get Diagnostic Report to check again.',
      'Diagnostic report: %@',
      'A diagnostic report is unavailable.',
      'Chamber will stop the local instance, back up its Web profile, and restore the default bundle list and plugin settings for that profile. Installed packages will be kept. The app will then restart.',
      'Profile backup: %@',
      'Locate Latest Diagnostic Report',
      'Open Logs Folder',
    ],
  )
  assert.deepEqual(
    [zh.recoveryProfileBusy, zh.recoveryProfileUnsafe, zh.recoveryWritersUnproven, zh.recoveryRuntimeUnavailable, zh.recoveryProfileFailed, zh.recoveryRestartFailed, zh.recoveryResumeFailed, zh.recoveryWaitForUpdate],
    [
      '本地 profile 正被另一进程使用。请等它停止后重试。',
      '无法安全读取本地 Web profile。',
      '无法确认写入本地数据的进程是否已全部停止。请检查本地实例后重试。',
      '无法加载随 dsh 运行时安装的恢复工具。',
      '本地 profile 恢复未能完成，可重试或打开诊断报告。',
      '无法确认应用已重启。可以重试或退出。',
      '本地服务未能恢复。请重启 Chamber 后重新连接。',
      '请等待当前更新或退出检查结束，再重试恢复。',
    ],
  )
  assert.deepEqual(
    [en.recoveryProfileBusy, en.recoveryProfileUnsafe, en.recoveryWritersUnproven, en.recoveryRuntimeUnavailable, en.recoveryProfileFailed, en.recoveryRestartFailed, en.recoveryResumeFailed, en.recoveryWaitForUpdate],
    [
      'Another process is using the local profile. Try again once it has stopped.',
      'Chamber could not safely read the local Web profile.',
      'Chamber could not confirm that all processes writing local data have stopped. Check the local instance and try again.',
      'Chamber could not load the installed dsh runtime’s recovery tools.',
      'The local profile recovery could not be completed. Try again or open the diagnostic report.',
      'Chamber could not confirm the restart. You can try again or quit.',
      'The local service could not resume. Restart Chamber to reconnect.',
      'Wait for the current update or quit check to finish before retrying recovery.',
    ],
  )
})
