/**
 * startup-recovery.test.ts —— C4（启动与修复）纯决策 + main.ts 接线锁步。
 *
 * 覆盖三层：
 *   ① startup-error.ts 的纯决策：恢复动作（退出/重启/可选禁用插件/可选诊断报告/安全模式重启）按钮布局、默认项
 *      与 Esc 都落安全项（恢复框自身的安全项取舍，非 S-43 退出确认 Esc 语义）、越界响应回落安全项；
 *   ② 备份腿：copied / identical（幂等）/ absent / failed（失败不中断）与
 *      「只备份 chamber 自持文件、绝不碰 dsh profile」白名单；
 *   ③ main.ts 接线（Electron main 无法在 node 单测里真跑）：fatal 路径都经
 *      reportFatalStartupFailure、重启腿先 app.relaunch() 再 await 既有清理链、
 *      释放 host-root 租约后才 app.exit(0)、安全模式 env 一行声明生效面；
 *      另钉跨包/跨语言字面量（env 名与页面全局名）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { readSource } from '../support/source-text.ts'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SAFE_MODE_ENV,
  backupChamberOwnedState,
  chamberBackupTargets,
  createDiskBackupIo,
  formatStartupRecoveryDetail,
  formatStartupRecoveryReportStatus,
  isAddressInUseError,
  isSafeModeEnabled,
  planStartupRecovery,
  recoveryBackupDir,
  resolveStartupRecoveryAction,
} from '../../startup-error.ts'
import type { StartupRecoveryCopy, StartupRecoveryReportState } from '../../startup-error.ts'
import { controlledRecoveryReportPath, isCrashReportFileName, latestCrashReportPath, logsDirectory, profileRecoveryFailureCopyKey, profileRecoveryFailureMessage } from '../../electron/recovery.ts'
import { classifyRecoveryTaskError, prepareRecoveryTaskStop, recoveryTaskFailureMessage, updateTaskErrorCode, updateTaskRefusalDetail } from '../../electron/recovery-task-protection.ts'
import type { RecoveryTaskInspection, RecoveryTaskProtectionDeps, UpdateTaskFailureCopy } from '../../electron/recovery-task-protection.ts'
import { crashReportFileName, isCrashReportFileName as crashReportIsCrashReportFileName } from '../../crash-report.ts'
import { shellStrings } from '../../shell-locale.ts'
import {
  LOCAL_HOST_DIAGNOSTIC,
  LOCAL_PLUGIN_OPERATION,
  LOCAL_PLUGIN_OPERATION_HISTORY_FILE,
  findStartupLogForAttempt,
  formatRecoveryEvidence,
  formatRecoveryEvidenceForHostFailure,
  isStartupLogFileName,
  localPluginOperationHistoryRecord,
  parseLocalPluginOperationHistoryRecord,
  projectLocalHostDiagnostic,
  readLocalPluginOperationHistory,
  recoveryEvidenceExitLine,
  recoveryEvidenceLines,
} from '../../recovery-evidence.ts'
import {
  LOCAL_HOST_DIAGNOSTIC as WIRE_LOCAL_HOST_DIAGNOSTIC,
  projectLocalHostDiagnostic as wireProjectLocalHostDiagnostic,
  type LocalHostDiagnostic,
} from '@dsh-chamber/dsh-chamber-wire/local-host-diagnostic'
import {
  LOCAL_PLUGIN_OPERATION as WIRE_LOCAL_PLUGIN_OPERATION,
  projectLocalPluginOperation as wireProjectLocalPluginOperation,
} from '@dsh-chamber/dsh-chamber-wire/local-plugin-operation'
import * as legacyLocalRecovery from '../../local-recovery-diagnostics.ts'
import * as mainSafeLocalRecovery from '../../local-recovery-observer.ts'
import {
  RENDERER_FRAME_PROGRESS_SCRIPT,
  RENDERER_FRAME_PROGRESS_TIMED_SCRIPT,
  RENDERER_FRAME_MAX_STRIKES,
  RENDERER_INPUT_BLOCK_RTT_MS,
  RendererFrameWatchdog,
  RendererProbeTiming,
  watchdogRttForSample,
} from '../../renderer-frame-watchdog.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(here, '..', '..', '..', '..')
const mainSource = readSource(path.join(here, '..', '..', 'electron', 'main.ts'))
const COPY: StartupRecoveryCopy = {
  exit: '退出',
  restart: '重启',
  safeModeRestart: '安全模式重启',
  disablePlugins: '备份并禁用第三方插件',
  diagnosticReport: '获取诊断报告',
  reportPending: '正在保存诊断报告。',
  reportUnavailable: '诊断报告暂不可用。',
  reportLocation: '诊断报告：%@',
  addressInUse: '另一个 DSH 实例正在使用所需端口。',
  reinstallAdvice: '如果应用文件缺失或损坏，请退出并重新安装 Chamber。',
  detailTruncated: '… 错误详情已截短。',
}
const READY_REPORT: StartupRecoveryReportState = {
  kind: 'ready',
  path: '/userData/logs/crash-2026-01-01T00-00-00-000Z-main.log',
}

test('三选恢复：默认项与 Esc 都落安全模式重启（绝不误退出/误普通重启）', () => {
  const plan = planStartupRecovery(COPY, 'startup')
  assert.deepEqual(plan.buttons, ['退出', '重启', '安全模式重启'])
  assert.deepEqual(plan.actions, ['exit', 'restart', 'safe-mode-restart'])
  assert.equal(plan.defaultId, 2, 'Enter 必须落安全项（安全模式重启）')
  assert.equal(plan.cancelId, 2, 'Esc 必须落安全项（安全模式重启）——上游 cancelId=0「Esc=退出」不跟随')
  assert.equal(resolveStartupRecoveryAction(plan, 0), 'exit')
  assert.equal(resolveStartupRecoveryAction(plan, 1), 'restart')
  assert.equal(resolveStartupRecoveryAction(plan, 2), 'safe-mode-restart')
  for (const unknown of [-1, 3, 99]) {
    assert.equal(resolveStartupRecoveryAction(plan, unknown), 'safe-mode-restart',
      '越界/未知响应必须落安全项，绝不静默退出')
  }
})

test('已在运行（锁冲突）：两选，默认与 Esc 都落安全项「重启」而不是退出', () => {
  const plan = planStartupRecovery(COPY, 'already-running')
  assert.deepEqual(plan.buttons, ['退出', '重启'])
  assert.deepEqual(plan.actions, ['exit', 'restart'])
  assert.equal(plan.defaultId, 1)
  assert.equal(plan.cancelId, 1)
  assert.equal(resolveStartupRecoveryAction(plan, 1), 'restart')
  assert.equal(resolveStartupRecoveryAction(plan, 42), 'restart')
})

test('恢复动作扩展（Swift RecoveryDialog 对齐）：报告可用且可禁用插件时按顺序提供，Esc 仍落安全项', () => {
  const plan = planStartupRecovery(COPY, 'startup', {
    canRestart: true,
    canDisablePlugins: true,
    report: READY_REPORT,
  })
  assert.deepEqual(plan.actions, ['exit', 'restart', 'disable-plugins', 'diagnostic-report', 'safe-mode-restart'])
  assert.deepEqual(plan.buttons, ['退出', '重启', '备份并禁用第三方插件', '获取诊断报告', '安全模式重启'])
  assert.equal(plan.defaultId, 4, '默认项仍是安全模式重启')
  assert.equal(plan.cancelId, 4, 'Esc 仍落安全模式重启（不跟随上游 Esc=退出）')
  assert.equal(resolveStartupRecoveryAction(plan, 0), 'exit')
  assert.equal(resolveStartupRecoveryAction(plan, 1), 'restart')
  assert.equal(resolveStartupRecoveryAction(plan, 2), 'disable-plugins')
  assert.equal(resolveStartupRecoveryAction(plan, 3), 'diagnostic-report')
  assert.equal(resolveStartupRecoveryAction(plan, 4), 'safe-mode-restart')
  for (const unknown of [-1, 5, 99]) {
    assert.equal(resolveStartupRecoveryAction(plan, unknown), 'safe-mode-restart', '越界响应仍落安全项')
  }
})

test('锁冲突与地址占用：不提供禁用插件/安全模式重启；报告按可用性保留；默认与 Esc 落重启', () => {
  for (const [kind, options] of [
    ['already-running', { canRestart: true, canDisablePlugins: true, report: READY_REPORT }],
    ['startup', { canRestart: true, canDisablePlugins: true, report: READY_REPORT, addressInUse: true }],
  ] as const) {
    const plan = planStartupRecovery(COPY, kind, options)
    assert.deepEqual(plan.actions, ['exit', 'restart', 'diagnostic-report'])
    assert.equal(plan.defaultId, 1, kind + ' 的安全项是重启')
    assert.equal(plan.cancelId, 1)
    assert.equal(resolveStartupRecoveryAction(plan, 1), 'restart')
    assert.equal(resolveStartupRecoveryAction(plan, 2), 'diagnostic-report')
    assert.equal(resolveStartupRecoveryAction(plan, 77), 'restart')
  }
  const lockedNoReport = planStartupRecovery(COPY, 'already-running', { canDisablePlugins: true })
  assert.deepEqual(lockedNoReport.actions, ['exit', 'restart'])
  assert.equal(lockedNoReport.defaultId, 1)
})

test('不可重启：只保留退出与可用报告动作（默认退出）；report pending 也提供获取报告', () => {
  const plan = planStartupRecovery(COPY, 'startup', {
    canRestart: false,
    canDisablePlugins: true,
    report: READY_REPORT,
  })
  assert.deepEqual(plan.actions, ['exit', 'diagnostic-report'])
  assert.equal(plan.defaultId, 0)
  assert.equal(plan.cancelId, 0)
  const pending = planStartupRecovery(COPY, 'startup', { report: { kind: 'pending' } })
  assert.deepEqual(pending.actions, ['exit', 'restart', 'diagnostic-report', 'safe-mode-restart'])
  const unavailable = planStartupRecovery(COPY, 'startup', { report: { kind: 'unavailable' } })
  assert.deepEqual(unavailable.actions, ['exit', 'restart', 'safe-mode-restart'])
})

test('恢复框 detail：显示 crash 报告位置/状态、地址占用不附重装建议、失败前缀与字符预算', () => {
  assert.equal(formatStartupRecoveryReportStatus(COPY, { kind: 'pending' }), COPY.reportPending)
  assert.equal(formatStartupRecoveryReportStatus(COPY, { kind: 'unavailable' }), COPY.reportUnavailable)
  assert.equal(formatStartupRecoveryReportStatus(COPY, READY_REPORT), '诊断报告：' + READY_REPORT.path)
  const longStatus = formatStartupRecoveryReportStatus(COPY, { kind: 'ready', path: '/x'.repeat(300) })
  assert.ok(longStatus.startsWith('诊断报告：…') && longStatus.length === '诊断报告：…'.length + 399,
    '超长路径按 Swift 同款截成 … + 末 399 字符')

  const detail = formatStartupRecoveryDetail('控制面启动失败：boom', COPY, { report: READY_REPORT })
  assert.ok(detail.includes('诊断报告：' + READY_REPORT.path), 'detail 必须引用 crash 报告位置')
  assert.ok(detail.endsWith(COPY.reinstallAdvice), '非受限场景附重装建议')
  assert.ok(!detail.includes(COPY.detailTruncated))

  assert.equal(isAddressInUseError('Error: listen EADDRINUSE: address already in use 127.0.0.1:17500'), true)
  assert.equal(isAddressInUseError('address in use'), false)
  const addressDetail = formatStartupRecoveryDetail('control failed: listen EADDRINUSE', COPY, {
    report: READY_REPORT,
    addressInUse: true,
  })
  assert.equal(addressDetail, COPY.addressInUse + '\n\n' + formatStartupRecoveryReportStatus(COPY, READY_REPORT),
    '地址占用用本地化正文且不附重装建议')
  const lockDetail = formatStartupRecoveryDetail('lock conflict', COPY, { report: READY_REPORT, showReinstallAdvice: false })
  assert.ok(!lockDetail.includes(COPY.reinstallAdvice), '锁冲突不附重装建议')

  const failureDetail = formatStartupRecoveryDetail('err', COPY, { report: READY_REPORT, failure: 'F'.repeat(500) })
  assert.ok(failureDetail.startsWith('F'.repeat(420) + '\n\n'), '失败正文最多 420 字符并前置')
  const manyLines = Array.from({ length: 20 }, (_, index) => 'line-' + index + '-' + 'x'.repeat(80)).join('\n')
  const truncated = formatStartupRecoveryDetail(manyLines, COPY, { report: READY_REPORT, limit: 600 })
  assert.ok(truncated.length <= 600, '整段 detail 受字符预算约束')
  assert.ok(truncated.includes(COPY.detailTruncated), '截断时保留本地化截短标记')
  assert.ok(truncated.endsWith(formatStartupRecoveryReportStatus(COPY, READY_REPORT) + '\n\n' + COPY.reinstallAdvice),
    '报告状态行与建议必须保留在预算内')
  assert.ok(truncated.includes('line-19-'), '保留错误尾部')
  assert.ok(!truncated.includes('line-0-'), '裁掉头部行')
})

test('诊断报告定位：只认 logs 目录内合法 crash-*.log、不读内容、无报告返回 null', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'chamber-recovery-report-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const logs = logsDirectory(root)
  assert.equal(latestCrashReportPath(logs), null, '日志目录不存在 = 无报告（不编造路径）')
  mkdirSync(logs, { recursive: true })
  assert.equal(latestCrashReportPath(logs), null)
  const older = path.join(logs, 'crash-2026-01-01T00-00-00-000Z-main.log')
  const newer = path.join(logs, 'crash-2026-01-02T00-00-00-000Z-renderer.log')
  writeFileSync(older, 'older body')
  writeFileSync(newer, 'newer body')
  writeFileSync(path.join(logs, 'fatal-report.log'), 'legacy')
  mkdirSync(path.join(logs, 'crash-2026-01-03T00-00-00-000Z-main.log'))
  assert.equal(isCrashReportFileName(crashReportFileName(new Date('2026-01-01T00:00:00.000Z'), 'web-boot')), true,
    'recovery.ts report-name filter stays lockstep with crash-report.ts names')
  assert.equal(isCrashReportFileName, crashReportIsCrashReportFileName,
    'recovery.ts re-exports the single crash-report.ts predicate (no duplicate regex)')
  const recoverySource = readSource(path.join(repoRoot, 'packages', 'desktop', 'electron', 'recovery.ts'))
  assert.match(recoverySource, /import \{ isCrashReportFileName \} from '\.\.\/crash-report\.ts'/)
  assert.doesNotMatch(recoverySource, /const\s+CRASH_REPORT_NAME\b|crash-\\d\{4\}/,
    'recovery.ts must not reintroduce a private crash-report-name regex')
  assert.equal(isCrashReportFileName('fatal-report.log'), false)
  assert.equal(latestCrashReportPath(logs), newer, '目录/非 crash-*.log 文件不算报告')
  assert.equal(controlledRecoveryReportPath(logs, older), older)
  assert.equal(controlledRecoveryReportPath(logs, path.join(logs, 'fatal-report.log')), newer,
    'fatal-report.log 不是 crash 报告，回落目录内最新 crash-*.log')
  assert.equal(controlledRecoveryReportPath(logs, path.join(root, 'outside.log')), newer,
    'logs 目录外的路径绝不 reveal')
  rmSync(newer)
  assert.equal(controlledRecoveryReportPath(logs, newer), older, '记录路径被清理 → 回落磁盘最新')
  rmSync(older)
  assert.equal(controlledRecoveryReportPath(logs, null), null)
  assert.equal(controlledRecoveryReportPath(logs, older), null)
})

test('本地 profile 恢复失败原因映射与备份回执对齐 Swift Failure.message', () => {
  const copy = shellStrings('zh-CN')
  const expected: Record<string, string> = {
    'profile-busy': 'recoveryProfileBusy',
    'writers-unproven': 'recoveryWritersUnproven',
    'profile-unsafe': 'recoveryProfileUnsafe',
    'runtime-unavailable': 'recoveryRuntimeUnavailable',
    'restart-failed': 'recoveryRestartFailed',
    'resume-failed': 'recoveryResumeFailed',
    'update-pending': 'recoveryWaitForUpdate',
    'write-failed': 'recoveryProfileFailed',
    unknown: 'recoveryProfileFailed',
  }
  for (const [reason, key] of Object.entries(expected)) {
    assert.equal(profileRecoveryFailureCopyKey(reason), key, reason)
  }
  assert.equal(profileRecoveryFailureMessage('write-failed', copy, null), copy.recoveryProfileFailed)
  const withBackup = profileRecoveryFailureMessage('write-failed', copy, '/userData/state/dsh-home/profiles/web/plugin-recovery/1-x')
  assert.equal(withBackup, copy.recoveryProfileFailed + '\n\nProfile 备份位置 /userData/state/dsh-home/profiles/web/plugin-recovery/1-x')
})

test('安全模式 env：只有字面量 1 生效（与既有 DSH_CHAMBER_* 开关同契约）', () => {
  assert.equal(isSafeModeEnabled({ [SAFE_MODE_ENV]: '1' }), true)
  for (const value of [undefined, '', '0', 'true', 'yes', ' 1', '2']) {
    assert.equal(isSafeModeEnabled({ [SAFE_MODE_ENV]: value }), false, `env=${String(value)} 不得视为安全模式`)
  }
  assert.equal(isSafeModeEnabled({}), false)
})

test('备份白名单：只有 chamber 自持文件，绝不包含 dsh profile / 凭据 / runtime 树', () => {
  const targets = chamberBackupTargets()
  const paths = targets.map(target => target.relativePath)
  assert.deepEqual(paths, ['chamber-settings.json', path.join('state', 'dsh-chamber-graph.patch.yml')])
  for (const relative of paths) {
    assert.ok(!relative.includes('dsh-home'), 'dsh profile 的插件配置绝不进备份白名单')
    assert.ok(!relative.includes('profiles'), 'dsh profile 的插件配置绝不进备份白名单')
    assert.ok(!relative.includes('credential'), '凭据文件绝不复制')
    assert.ok(!relative.includes('runtime'), '可重建的 runtime 树绝不复制')
  }
})

/** 内存 IO：记录写入次数，支持注入读写失败。 */
function fakeIo(initial: Record<string, Buffer>, fail?: { read?: string[]; write?: string[] }) {
  const files = new Map(Object.entries(initial))
  const writes: string[] = []
  return {
    files,
    writes,
    io: {
      readSource: (p: string) => {
        if (fail?.read?.includes(p)) throw new Error(`read denied: ${p}`)
        return files.get(p) ?? null
      },
      readBackup: (p: string) => files.get(p) ?? null,
      writeBackup: (p: string, content: Buffer) => {
        if (fail?.write?.includes(p)) throw new Error(`write denied: ${p}`)
        writes.push(p)
        files.set(p, content)
      },
    },
  }
}

test('备份腿：copied → 幂等 identical → 源缺失 absent，且永不上抛', () => {
  const userDataDir = '/tmp/userdata'
  const backupDir = recoveryBackupDir(userDataDir, '2026-01-01T00-00-00-000Z')
  const settings = Buffer.from('{"keepAwake":true}')
  const patch = Buffer.from('insert: []')
  const source = path.join(userDataDir, 'chamber-settings.json')
  const patchSource = path.join(userDataDir, 'state', 'dsh-chamber-graph.patch.yml')
  const fake = fakeIo({ [source]: settings, [patchSource]: patch })

  const first = backupChamberOwnedState({ userDataDir, backupDir, io: fake.io })
  assert.deepEqual(first.map(o => o.status), ['copied', 'copied'])
  assert.equal(fake.writes.length, 2)

  const second = backupChamberOwnedState({ userDataDir, backupDir, io: fake.io })
  assert.deepEqual(second.map(o => o.status), ['identical', 'identical'], '同内容重复执行必须零写（幂等）')
  assert.equal(fake.writes.length, 2)

  const missing = backupChamberOwnedState({
    userDataDir: '/tmp/empty',
    backupDir,
    io: fakeIo({}).io,
  })
  assert.deepEqual(missing.map(o => o.status), ['absent', 'absent'], '源缺失不是错误')
})

test('备份腿失败路径：读失败/写失败逐条 failed、绝不 throw、不阻断其它目标', () => {
  const userDataDir = '/tmp/userdata'
  const backupDir = '/tmp/userdata/recovery-backup/stamp'
  const settingsSource = path.join(userDataDir, 'chamber-settings.json')
  const patchSource = path.join(userDataDir, 'state', 'dsh-chamber-graph.patch.yml')
  const settingsBackup = path.join(backupDir, 'chamber-settings.json')
  const io = fakeIo(
    { [settingsSource]: Buffer.from('settings'), [patchSource]: Buffer.from('patch') },
    { write: [settingsBackup] },
  ).io
  const outcomes = backupChamberOwnedState({ userDataDir, backupDir, io })
  assert.deepEqual(outcomes.map(o => o.status), ['failed', 'copied'],
    '单目标写失败必须只记 failed，后续目标照常备份')
  assert.match(outcomes[0].error ?? '', /write denied/)
  assert.equal(outcomes[1].status, 'copied')
})

test('备份腿：目标清单可注入（用例回归面）+ 实盘 IO 缺失目标返回 absent', () => {
  const fake = fakeIo({})
  const outcomes = backupChamberOwnedState({
    userDataDir: '/tmp/none',
    backupDir: '/tmp/none/backup',
    io: fake.io,
    targets: [{ id: 'only', relativePath: 'chamber-settings.json' }],
  })
  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0].id, 'only')
  assert.equal(outcomes[0].status, 'absent')
  assert.equal(typeof createDiskBackupIo().readBackup, 'function')
})

test('main.ts 接线：fatal 路径都走三选恢复框（含 whenReady 装配异常），单键 showErrorBox 已清零', () => {
  const callSites = mainSource.split('reportFatalStartupFailure(').length - 1
  assert.ok(callSites >= 5, `致命路径（渲染器反复崩溃/preload 缺失/loadURL 失败/host-root 租约冲突/控制面启动失败/whenReady 装配异常）都必须走恢复框，实际 ${callSites}`)
  assert.ok(!mainSource.includes('dialog.showErrorBox'), 'main.ts 的致命路径不得再有单键 showErrorBox')
  assert.match(mainSource, /const failureContext = formatRendererFailureContext\(rendererFailure\);?[\s\S]*?const origin: CrashReportOrigin =\s+rendererFailure\.preloadFailure !== undefined[\s\S]*?reportFatalStartupFailure\(\{ title: copy\.rendererCrashedTitle, detail \}, 'startup', origin, 'running'\)/,
    'renderer crash fatal includes bounded failure context')
  assert.ok(!mainSource.includes('acquireChamberLock') && !mainSource.includes('chamberLockHandle'),
    'L1 目录锁已随 macOS Electron 移除（L2 host-root 冲突仍走 already-running 恢复框）')
  // P2: host-root L2 lease conflict (state_root_locked) is the limited already-running
  // recovery (alreadyRunningTitle); other acquire failures stay regular startup recovery.
  assert.match(mainSource, /isHostRootLeaseConflict\(error\)/,
    'host-root conflict classification must go through the state_root_locked predicate')
  assert.match(mainSource, /alreadyRunningTitle/,
    'host-root conflict dialog uses the alreadyRunningTitle copy')
  assert.match(mainSource, /'already-running' \: 'startup'|\? 'already-running' : 'startup'/,
    'state_root_locked selects the limited already-running recovery action set')
  assert.match(mainSource, /控制面启动失败：/, '控制面启动失败必须是恢复框的一条路径')
  assert.match(mainSource, /preload 构建产物缺失/)
})

test('main.ts 重启腿：先 relaunch、再 await 既有清理链、释放 host-root 租约后才 app.exit(0)', () => {
  const relaunchStart = mainSource.indexOf('async function relaunchForRecovery')
  assert.ok(relaunchStart > 0, 'relaunchForRecovery 必须存在')
  const body = mainSource.slice(relaunchStart, mainSource.indexOf('function runQuitCleanupChain', relaunchStart))
  const relaunchIndex = body.indexOf('app.relaunch()')
  const cleanupIndex = body.indexOf('await runQuitCleanupChain()')
  const releaseIndex = body.indexOf('hostRootLeaseHandle?.release()')
  const exitIndex = body.indexOf('app.exit(0)')
  assert.ok(relaunchIndex > 0 && cleanupIndex > relaunchIndex, 'app.relaunch() 必须先排队（清理腿超时也不丢重启）')
  assert.ok(releaseIndex > cleanupIndex, 'host-root 租约必须在清理链之后显式释放')
  assert.ok(exitIndex > releaseIndex, '释放 host-root 租约之后才 app.exit(0)——绝不在锁未释放时退出重启')
  assert.ok(!body.includes('chamberLockHandle'), '重启腿不再释放已移除的 L1 目录锁')
  assert.match(body, /backupChamberStateForRecovery/, '安全模式重启必须先备份 chamber 自持文件')
  assert.match(body, /process\.env\[SAFE_MODE_ENV\] = safeMode \? '1' : '0'/, '重启腿必须把安全模式/普通模式 env 显式交给新实例')
})

test('main.ts：既有清理链单飞（will-quit 与恢复重启共享同一 promise）', () => {
  assert.match(mainSource, /type QuitCleanupResult = \{ writerProven: boolean; reproveWriterQuiescence\?: \(\) => Promise<boolean> \};?$/m)
  assert.match(mainSource, /function runQuitCleanupChain\(\): Promise<QuitCleanupResult> \{/)
  assert.match(mainSource, /if \(quitCleanupPromise !== null\) return quitCleanupPromise/)
  assert.match(mainSource, /void runQuitCleanupChain\(\)\.finally\(\(\) => \{\s*\n\s*app\.quit\(\);?\s*\n\s*\}\)/)
  assert.match(mainSource, /if \(response === null\) \{\s*failClosedRecoveryExit\(\);?\s*return;?\s*\}/,
    '对话框失败必须 fail-closed 按退出处理')
  const failClosedStart = mainSource.indexOf('function failClosedRecoveryExit()')
  assert.ok(failClosedStart > 0)
  const failClosedFn = mainSource.slice(failClosedStart, mainSource.indexOf('async function relaunchForRecovery(', failClosedStart))
  assert.match(failClosedFn, /runQuitCleanupChain\(\)[\s\S]*?releaseHostRootLease\('恢复框不可用退出'\)[\s\S]*?app\.exit\(1\)/,
    'fail-closed 退出也先执行清理链并释放 host-root 租约（不再裸 app.exit(1)）')
  assert.ok(!mainSource.includes("applyStartupRecoveryAction('exit')"), '恢复退出不得再绕过清理链/任务保护')
})

test('main.ts：恢复框扩展接线（crash 报告路径/禁用插件/诊断报告定位/Help）', () => {
  assert.match(mainSource, /function reportFatalStartupFailure[\s\S]*?const note = noteFatalReport\(\{[\s\S]*?latestCrashReportPath = note\.crashReportPath \?\? latestCrashReportPath;?$/m,
    '恢复框记录最新 crash 报告路径')
  assert.match(mainSource, /function reportFatalStartupFailure\(\s*input: \{ title: string; detail: string \},\s*kind: StartupFailureKind,\s*origin: CrashReportOrigin,\s*phaseOverride\?: CrashReportPhase,\s*backendReady = false,\s*\): void/,
    'fatal report requires an explicit origin and accepts an explicit phase/ready input')
  assert.match(mainSource, /const crashContext = resolveCrashReportContext\(\{ origin, backendReady, phaseOverride \}\)/,
    'fatal report derives source/phase from explicit origin + ready/override instead of mainWindow existence')
  assert.doesNotMatch(mainSource, /mainWindow === null \|\| mainWindow\.isDestroyed\(\) \? 'startup' : 'running'/, 'window existence no longer selects report phase')
  assert.match(mainSource, /reportFatalStartupFailure\(\s*\{ title: currentShellCopy\(\)\.startupFailedTitle, detail: `前端加载失败：\\n\$\{detail\}` \},\s*'startup',\s*'web-boot-load-failure',\s*'startup',\s*\);?$/m,
    'initial loadURL fatal explicitly uses web-boot origin and startup phase')
  assert.match(mainSource, /note\.crashReportPath === undefined \? \{ kind: 'unavailable' \} : \{ kind: 'ready', path: note\.crashReportPath \}/,
    '报告状态由 crash-*.log 写入结果给定（不编造路径）')
  assert.match(mainSource, /const plan = planStartupRecovery\(copy, kind, \{\s*canRestart: true,\s*canDisablePlugins: true,\s*report,\s*addressInUse,\s*\}\)/,
    '恢复框按报告/地址占用/禁用插件能力规划动作')
  assert.match(mainSource, /const detail = formatStartupRecoveryDetail\(input\.detail, copy, \{[\s\S]*?report,[\s\S]*?failure,/,
    'detail 由 formatStartupRecoveryDetail 生成（含报告位置/状态与失败前缀）')
  assert.match(mainSource, /if \(action === 'diagnostic-report'\) \{\s*showStartupDiagnosticReport\(report\);?\s*continue;?\s*\}/,
    '获取诊断报告动作在恢复框内定位并重绘')
  assert.match(mainSource, /if \(action === 'disable-plugins'\) \{\s*startLocalProfileRecovery\(input, kind, report\);?\s*return;?\s*\}/,
    '禁用插件动作进入异步离线恢复')
  assert.match(mainSource, /startRecoveryAction\(action, input, kind, report\);?\s*\n\s*return;?\s*\n  \}\n\}/,
    '退出/重启/安全模式动作进入统一任务保护恢复流')
  const reportStart = mainSource.indexOf('function showStartupDiagnosticReport(')
  assert.ok(reportStart > 0, '诊断报告定位 helper 必须存在')
  const reportFn = mainSource.slice(reportStart, mainSource.indexOf('function showLatestRecoveryReport(', reportStart))
  assert.match(reportFn, /controlledRecoveryReportPath\(/, '报告定位路径受控（logs 目录内 + crash 文件名 + 常规文件）')
  assert.match(reportFn, /shell\.showItemInFolder\(target\)/, '用 shell.showItemInFolder 定位报告')
  assert.doesNotMatch(reportFn, /readFileSync|readFile\(|createReadStream/, '定位诊断报告绝不读取文件内容')
  assert.match(reportFn, /if \(target === null\) \{\s*showInfoBox\(\s*\n\s*copy\.recoveryGetDiagnosticReport,/)

  const recoveryStart = mainSource.indexOf('async function performLocalProfileRecovery(')
  assert.ok(recoveryStart > 0, '本地插件恢复主路径必须存在')
  const recoveryFn = mainSource.slice(recoveryStart, mainSource.indexOf('function releaseHostRootLease(', recoveryStart))
  const prepIndex = recoveryFn.search(/await runRecoveryTaskProtection\(\s*'disable-plugins',\s*copy\(\),\s*async reasons =>/)
  const cleanupIndex = recoveryFn.indexOf('await runQuitCleanupChain()')
  const releaseIndex = recoveryFn.indexOf("releaseHostRootLease('本地插件恢复')")
  const recoverIndex = recoveryFn.indexOf("recoverLocalProfile(app.getPath('userData'), builtinDshWorkspace, undefined, {")
  const relaunchIndex = recoveryFn.indexOf('await relaunchForRecovery(false)')
  assert.ok(prepIndex >= 0 && cleanupIndex > prepIndex && releaseIndex > cleanupIndex && recoverIndex > releaseIndex && relaunchIndex > recoverIndex,
    '本地插件恢复顺序：统一任务保护（含定时提醒/确认/prepare）→ 清理链 → 释放 host-root 租约 → recoverLocalProfile → relaunch')
  assert.match(recoveryFn, /confirmRecoveryProfile\(copy\(\), reasons\)/, '禁用插件确认框附任务原因且默认取消')
  const actionStart = mainSource.indexOf('async function performRecoveryAction(')
  assert.ok(actionStart > 0, '统一恢复动作执行入口必须存在')
  const actionFn = mainSource.slice(actionStart, mainSource.indexOf('function releaseHostRootLease(', actionStart))
  assert.match(actionFn, /runRecoveryTaskProtection\(action, copy, confirmAction, raceGuard\)/, '退出/重启先走统一任务保护（带 late-update race guard）')
  assert.match(actionFn, /const confirmAction = async \(reasons: readonly string\[\], updatePending: boolean\): Promise<boolean> =>/, '恢复确认回调保持 updatePending 参数语义')
  assert.match(actionFn, /action === 'exit'[\s\S]*?await runQuitCleanupChain\(\);?[\s\S]*?releaseHostRootLease\('恢复退出'\);?[\s\S]*?app\.exit\(1\);?$/m,
    '恢复退出：清理链 → 释放 host-root 租约（state-root 由 controlPlane.stop）→ app.exit(1)')
  assert.match(actionFn, /await relaunchForRecovery\(safeMode\);?$/m,
    '恢复重启/安全模式仍复用既有 relaunch 清理腿')
  assert.match(mainSource, /async function runRecoveryTaskProtection\([\s\S]*?action: RecoveryTaskAction,[\s\S]*?copy: ShellStrings,[\s\S]*?prepareRecoveryTaskStop\(\{/,
    '统一保护通过 electron-free 的 prepareRecoveryTaskStop 执行')
  assert.match(mainSource, /prepareRecoveryTaskStop\(\{[\s\S]*?inspect: async \(_action, prepareInstall\) =>\s*controlPlane === null \? null : await quitTaskProtection\.inspect\('quit', prepareInstall\)/,
    '恢复任务检查走 inspect(quit, …) 含定时提醒')
  assert.match(mainSource, /confirm: async \(reasons, promptUpdatePending\) => \{\s*const confirmed = await confirm\(reasons, promptUpdatePending\);?[\s\S]*?if \(confirmed && action !== 'exit' && liveUpdatePending\(\)\) \{[\s\S]*?raceGuard\.lateUpdateDetected = true;?\s*return false;?$/m,
    '非退出恢复动作在确认 await 后重采样 updatePending，新变为待装则拒绝继续')
  assert.match(mainSource, /prepare: async token => \{\s*if \(action !== 'exit' && liveUpdatePending\(\)\) \{[\s\S]*?raceGuard\.lateUpdateDetected = true;?[\s\S]*?throw new Error\('recovery-wait-for-update'\);?$/m,
    '恢复动作在 prepare 前再重采样 updatePending，避免 await 后陈旧 sample')
  assert.match(mainSource, /confirmingQuit \|\| recoveryOperation !== null\)/, 'authorizeUpdateInstall 在恢复在途时拒绝')
  assert.match(recoveryFn, /if \(!result\.ok\) \{\s*console\.warn[\s\S]*?profileRecoveryFailureMessage\(result\.reason, copy\(\), result\.backup\)/,
    '失败必须带原因/备份路径如实返回（绝不假成功）')
  assert.match(recoveryFn, /result = await recoverLocalProfile\([\s\S]*?\n  \} catch[\s\S]*?recoveryProfileFailed/)
  assert.match(recoveryFn, /if \(quitRequested \|\| quitConfirmed\) return \{ status: 'finished' \}/,
    '退出在途时不得恢复后 relaunch')
  assert.match(mainSource, /if \(recoveryOperation !== null\) \{[\s\S]*?event\.preventDefault\(\);?\s*return;?\s*\}/,
    'before-quit 在本地插件恢复在途时延后退出')
  assert.match(mainSource, /const pending = recoveryOperation;?\s*if \(pending !== null\) \{[\s\S]*?void pending\.finally\(\(\) => \{\s*app\.quit\(\);?\s*\}\);?\s*return;?\s*\}/,
    'SIGTERM/SIGINT 等待恢复操作结算后再退出')

  const appItemsAt = mainSource.indexOf('const applicationMenuItems = (): MenuItemConstructorOptions[] => {')
  const appItems = mainSource.slice(appItemsAt, mainSource.indexOf('const editMenuItems = ', appItemsAt))
  assert.match(appItems, /label: copy\.menuShowLatestReport,\s*click: \(\) => \{\s*showLatestRecoveryReport\(\);?\s*\}/,
    'Help 子菜单新增定位最新诊断报告')
  assert.match(appItems, /label: copy\.menuOpenLogsFolder,\s*click: \(\) => \{\s*openRecoveryLogsFolder\(\);?\s*\}/,
    'Help 子菜单新增打开日志目录')
  const latestStart = mainSource.indexOf('function showLatestRecoveryReport(')
  assert.ok(latestStart > 0)
  const latestFn = mainSource.slice(latestStart, mainSource.indexOf('function openRecoveryLogsFolder(', latestStart))
  assert.match(latestFn, /controlledRecoveryReportPath\(logsDir, latestCrashReportPath\)/, 'Help 定位走受控路径')
  assert.match(latestFn, /showInfoBox\(copy\.menuShowLatestReport, copy\.recoveryNoReport\)/, '无报告时诚实提示')
  const logsStart = mainSource.indexOf('function openRecoveryLogsFolder(')
  assert.ok(logsStart > 0)
  const logsFn = mainSource.slice(logsStart, mainSource.indexOf('function presentFatalRecoveryDialog(', logsStart))
  assert.match(logsFn, /logsDirectory\(app\.getPath\('userData'\)\)/, '日志目录是受控的 userData/logs 路径')
  assert.match(logsFn, /showInfoBox\(copy\.menuOpenLogsFolder, copy\.recoveryLogsUnavailable\)/, '目录缺失时诚实提示')
  assert.match(logsFn, /shell\.openPath\(dir\)/, '受控日志目录用 shell.openPath 打开')
})

test('main.ts 安全模式声明行 + 显式传给控制面', () => {
  assert.match(mainSource, /console\.log\(\s*\`\[dsh-chamber\] 安全模式生效（\${SAFE_MODE_ENV}=1）/)
  assert.match(mainSource, /const safeModeActive = isSafeModeEnabled\(process\.env\)/)
  assert.match(mainSource, /safeMode: safeModeActive,/, '控制面必须收到装配期快照')
})


test('跨包/跨语言字面量锁步：env 名与页面全局名四处一致', () => {
  const cpSafeMode = readSource(path.join(repoRoot, 'packages', 'control-plane', 'src', 'safe-mode.ts'))
  const rendererSafeMode = readSource(path.join(repoRoot, 'packages', 'renderer', 'src', 'safe-mode.ts'))
  // Swift 侧的恢复实现住在扩展文件（AppDelegate+StartupRecovery.swift）；主工程
  // AppDelegate.swift 只做接线。两处都读，字面量落在哪边都能钉住。
  const swift = ['AppDelegate+StartupRecovery.swift', 'AppDelegate.swift']
    .map((name) => readSource(path.join(repoRoot, 'macos', 'Sources', 'DSHChamber', name)))
    .join('\n')
  assert.equal(SAFE_MODE_ENV, 'DSH_CHAMBER_SAFE_MODE')
  assert.ok(cpSafeMode.includes(`SAFE_MODE_ENV = '${SAFE_MODE_ENV}'`), '控制面 env 名必须同名')
  assert.ok(swift.includes(`"${SAFE_MODE_ENV}"`), 'Swift 壳必须认同一 env 名')
  assert.ok(cpSafeMode.includes("SAFE_MODE_GLOBAL = '__DSH_CHAMBER_SAFE_MODE__'"))
  assert.ok(rendererSafeMode.includes("SAFE_MODE_GLOBAL = '__DSH_CHAMBER_SAFE_MODE__'"),
    '注入方与消费方的页面全局名必须逐字相同')
})

const RECOVERY_TASK_COPY = {
  recoveryWaitForUpdate: 'wait-update',
  recoveryTasksUnavailable: 'tasks-unavailable',
  recoveryTasksChanged: 'tasks-changed',
  updateTasksStopUnproven: 'stop-unproven',
  updateTasksStopFailed: 'stop-failed',
  quitActiveTasks: 'active tasks',
  quitScheduledTasks: 'scheduled reminders',
}

interface RecoveryHarnessOptions extends Partial<RecoveryTaskProtectionDeps> {
  facts?: RecoveryTaskInspection | null
  confirmResult?: boolean
  inspectError?: Error
  prepareError?: Error
  supersededAfterInspect?: boolean
  supersededAfterPrepare?: boolean
}

/** Fake recovery-task dependencies with an observable call log (pure behavior test, no Electron). */
function recoveryHarness(options: RecoveryHarnessOptions = {}) {
  const calls: string[] = []
  const facts = options.facts === undefined
    ? { activeTasks: false, scheduledTasks: false, installToken: 'token-1' }
    : options.facts
  let supersededNow = false
  const deps: RecoveryTaskProtectionDeps = {
    action: options.action ?? 'exit',
    copy: RECOVERY_TASK_COPY,
    updatePending: options.updatePending ?? false,
    updateInstallInFlight: options.updateInstallInFlight ?? false,
    quitRequested: options.quitRequested ?? false,
    quitConfirmed: options.quitConfirmed ?? false,
    confirmingQuit: options.confirmingQuit ?? false,
    superseded: options.superseded ?? (() => supersededNow),
    inspect: options.inspect ?? (async (action, prepareInstall) => {
      calls.push('inspect:' + action + ':' + String(prepareInstall))
      if (options.inspectError !== undefined) throw options.inspectError
      if (options.supersededAfterInspect === true) supersededNow = true
      return facts
    }),
    confirm: options.confirm ?? (async (reasons, updatePending) => {
      calls.push('confirm:' + reasons.join('+') + ':' + String(updatePending))
      return options.confirmResult ?? true
    }),
    prepare: options.prepare ?? (async (token) => {
      calls.push('prepare:' + token)
      if (options.prepareError !== undefined) throw options.prepareError
      if (options.supersededAfterPrepare === true) supersededNow = true
    }),
    cancel: options.cancel ?? ((token) => { calls.push('cancel:' + token) }),
    log: () => {},
  }
  return { deps, calls, supersede: () => { supersededNow = true } }
}

test('恢复退出：无任务直接 ready（inspect quit 不含安装 token 时不 prepare）', async () => {
  const { deps, calls } = recoveryHarness({
    action: 'exit',
    updatePending: false,
    facts: { activeTasks: false, scheduledTasks: false },
  })
  const result = await prepareRecoveryTaskStop(deps)
  assert.deepEqual(result, { status: 'ready', token: null, updatePending: false })
  assert.deepEqual(calls, ['inspect:quit:false'])
})

test('恢复退出：有活动/定时任务先确认（默认取消路径）——取消回恢复框、不 prepare/不退出', async () => {
  const { deps, calls } = recoveryHarness({
    action: 'exit',
    updatePending: false,
    facts: { activeTasks: true, scheduledTasks: true, installToken: 'tok-exit' },
    confirmResult: false,
  })
  const result = await prepareRecoveryTaskStop(deps)
  assert.deepEqual(result, { status: 'cancelled' })
  assert.deepEqual(calls, [
    'inspect:quit:false',
    'confirm:active tasks+scheduled reminders:false',
    'cancel:tok-exit',
  ], '取消后通知 cancel(inspection token) 且绝不 prepare')
})

test('恢复退出：确认后允许（updatePending=false 时无需 prepare token）', async () => {
  const { deps, calls } = recoveryHarness({
    action: 'exit',
    updatePending: false,
    facts: { activeTasks: true, scheduledTasks: false, installToken: 'tok-exit' },
    confirmResult: true,
  })
  const result = await prepareRecoveryTaskStop(deps)
  assert.deepEqual(result, { status: 'ready', token: null, updatePending: false })
  assert.deepEqual(calls, [
    'inspect:quit:false',
    'confirm:active tasks:false',
  ], '普通退出无需 install handoff prepare（Swift finishQuit token 仅在更新待装时存在）')
})

test('恢复退出 + 更新待装：inspect(quit, true) 取 token → 确认（update 对话框标记）→ prepare(token)', async () => {
  const { deps, calls } = recoveryHarness({
    action: 'exit',
    updatePending: true,
    facts: { activeTasks: true, scheduledTasks: false, installToken: 'tok-update' },
    confirmResult: true,
  })
  const result = await prepareRecoveryTaskStop(deps)
  assert.deepEqual(result, { status: 'ready', token: 'tok-update', updatePending: true })
  assert.deepEqual(calls, [
    'inspect:quit:true',
    'confirm:active tasks:true',
    'prepare:tok-update',
  ])
})

test('恢复退出 + 更新待装：无任务也 prepare；prepare 失败取消 token 并按 Swift recovery 文案返回', async () => {
  const noTasks = recoveryHarness({
    action: 'exit',
    updatePending: true,
    facts: { activeTasks: false, scheduledTasks: false, installToken: 'tok-update' },
  })
  assert.deepEqual(await prepareRecoveryTaskStop(noTasks.deps), { status: 'ready', token: 'tok-update', updatePending: true })
  assert.deepEqual(noTasks.calls, ['inspect:quit:true', 'prepare:tok-update'], '无任务不弹确认，直接 prepare')

  for (const [message, expected] of [
    ['update-tasks-changed', 'tasks-changed'],
    ['update-tasks-stop-unproven', 'stop-unproven'],
    ['update-tasks-stop-failed', 'stop-failed'],
    ['update-tasks-unavailable', 'tasks-unavailable'],
  ] as const) {
    const failed = recoveryHarness({
      action: 'exit',
      updatePending: true,
      facts: { activeTasks: false, scheduledTasks: false, installToken: 'tok-update' },
      prepareError: new Error(message),
    })
    assert.deepEqual(await prepareRecoveryTaskStop(failed.deps), { status: 'failed', message: expected })
    assert.ok(failed.calls.includes('cancel:tok-update'), 'prepare 失败必须 cancel token')
  }
})

test('恢复重启/安全模式/禁用插件：更新待装或安装授权在途一律拒绝（recoveryWaitForUpdate），不 inspect', async () => {
  for (const action of ['restart', 'safe-mode-restart', 'disable-plugins'] as const) {
    for (const variant of ['updatePending', 'updateInstallInFlight', 'quitRequested', 'quitConfirmed', 'confirmingQuit'] as const) {
      const harness = recoveryHarness({ action, [variant]: true })
      const result = await prepareRecoveryTaskStop(harness.deps)
      assert.deepEqual(result, { status: 'failed', message: 'wait-update' }, action + ' / ' + variant)
      assert.deepEqual(harness.calls, [], action + ' / ' + variant + ' 不得触碰任务检查/确认/prepare')
    }
  }
})

test('恢复重启/安全模式/禁用插件：inspect(quit,true) 含定时提醒，有任务确认后 prepare(token)', async () => {
  for (const action of ['restart', 'safe-mode-restart', 'disable-plugins'] as const) {
    const harness = recoveryHarness({
      action,
      updatePending: false,
      facts: { activeTasks: false, scheduledTasks: true, installToken: 'tok-recovery' },
      confirmResult: true,
    })
    const result = await prepareRecoveryTaskStop(harness.deps)
    assert.deepEqual(result, { status: 'ready', token: 'tok-recovery', updatePending: false })
    assert.deepEqual(harness.calls, [
      'inspect:quit:true',
      'confirm:scheduled reminders:false',
      'prepare:tok-recovery',
    ], action + ' 必须包含定时提醒检查并 prepare')
  }
})

test('禁用插件恢复：即使无任务也弹确认（默认取消），取消不 prepare', async () => {
  const cancelled = recoveryHarness({
    action: 'disable-plugins',
    facts: { activeTasks: false, scheduledTasks: false, installToken: 'tok-profile' },
    confirmResult: false,
  })
  assert.deepEqual(await prepareRecoveryTaskStop(cancelled.deps), { status: 'cancelled' })
  assert.deepEqual(cancelled.calls, ['inspect:quit:true', 'confirm::false', 'cancel:tok-profile'])

  const ready = recoveryHarness({
    action: 'disable-plugins',
    facts: { activeTasks: false, scheduledTasks: false, installToken: 'tok-profile' },
    confirmResult: true,
  })
  assert.deepEqual(await prepareRecoveryTaskStop(ready.deps), { status: 'ready', token: 'tok-profile', updatePending: false })
  assert.deepEqual(ready.calls, ['inspect:quit:true', 'confirm::false', 'prepare:tok-profile'])
})

test('恢复任务检查/停止失败映射对齐 Swift recoveryErrorText', async () => {
  assert.equal(classifyRecoveryTaskError(new Error('update-tasks-changed')), 'update-tasks-changed')
  assert.equal(classifyRecoveryTaskError(new Error('update-tasks-stop-unproven')), 'update-tasks-stop-unproven')
  assert.equal(classifyRecoveryTaskError(new Error('update-tasks-stop-failed')), 'update-tasks-stop-failed')
  assert.equal(classifyRecoveryTaskError(new Error('update-tasks-unavailable')), 'update-tasks-unavailable')
  assert.equal(recoveryTaskFailureMessage(new Error('update-tasks-changed'), RECOVERY_TASK_COPY), 'tasks-changed')
  assert.equal(recoveryTaskFailureMessage(new Error('update-tasks-unavailable'), RECOVERY_TASK_COPY), 'tasks-unavailable')
  assert.equal(recoveryTaskFailureMessage(new Error('update-tasks-stop-unproven'), RECOVERY_TASK_COPY), 'stop-unproven')
  assert.equal(recoveryTaskFailureMessage(new Error('update-tasks-stop-failed'), RECOVERY_TASK_COPY), 'stop-failed')
  for (const action of ['exit', 'restart', 'safe-mode-restart', 'disable-plugins'] as const) {
    const harness = recoveryHarness({ action, inspectError: new Error('update-tasks-changed'), updatePending: false })
    assert.deepEqual(await prepareRecoveryTaskStop(harness.deps), { status: 'failed', message: 'tasks-changed' })
    assert.deepEqual(harness.calls, ['inspect:quit:' + (action === 'exit' ? 'false' : 'true')])
  }
})

test('恢复任务保护 Superseded：系统退出/确认后不再弹框或 prepare', async () => {
  const before = recoveryHarness({ action: 'disable-plugins', facts: { activeTasks: true, scheduledTasks: false, installToken: 'tok' } })
  before.supersede()
  assert.deepEqual(await prepareRecoveryTaskStop(before.deps), { status: 'superseded' })
  assert.deepEqual(before.calls, [])

  const afterInspect = recoveryHarness({
    action: 'restart',
    facts: { activeTasks: true, scheduledTasks: false, installToken: 'tok' },
    supersededAfterInspect: true,
  })
  assert.deepEqual(await prepareRecoveryTaskStop(afterInspect.deps), { status: 'superseded' })
  assert.deepEqual(afterInspect.calls, ['inspect:quit:true'], '退出确认后不弹确认/不 prepare')

  const afterPrepare = recoveryHarness({
    action: 'disable-plugins',
    facts: { activeTasks: false, scheduledTasks: false, installToken: 'tok' },
    supersededAfterPrepare: true,
  })
  assert.deepEqual(await prepareRecoveryTaskStop(afterPrepare.deps), { status: 'superseded' })
  assert.deepEqual(afterPrepare.calls, ['inspect:quit:true', 'confirm::false', 'prepare:tok', 'cancel:tok'],
    'prepare 后系统退出已确认：cancel handoff 并停止恢复')
})

test('恢复退出：另一退出在途按 superseded 处理；安装授权/确认在途拒绝', async () => {
  for (const flag of ['quitRequested', 'quitConfirmed'] as const) {
    const harness = recoveryHarness({ action: 'exit', [flag]: true })
    assert.deepEqual(await prepareRecoveryTaskStop(harness.deps), { status: 'superseded' })
    assert.deepEqual(harness.calls, [])
  }
  for (const flag of ['updateInstallInFlight', 'confirmingQuit'] as const) {
    const harness = recoveryHarness({ action: 'exit', [flag]: true })
    assert.deepEqual(await prepareRecoveryTaskStop(harness.deps), { status: 'failed', message: 'wait-update' })
    assert.deepEqual(harness.calls, [])
  }
})

test('P2：恢复在途拒绝更新安装授权、before-quit await 后复查 quitConfirmed、隐藏窗对话框不加 parent', () => {
  const authorizeAt = mainSource.indexOf('async function authorizeUpdateInstall(')
  assert.ok(authorizeAt > 0)
  const authorize = mainSource.slice(authorizeAt, mainSource.indexOf('function refreshTrayMenu(', authorizeAt))
  assert.match(authorize, /if \(recoveryOperation !== null\) \{[\s\S]*?console\.warn\('\[dsh-chamber\] 本地恢复在途，拒绝更新安装授权'\);?\s*return \{ ok: false, error: currentShellCopy\(\)\.updateTasksUnavailable \};?\s*\}/,
    '恢复在途时拒绝更新安装授权（不与恢复共享 task protection 竞争）')
  assert.match(authorize, /if \(confirmingQuit \|\| recoveryOperation !== null\) \{[\s\S]*?quitTaskProtection\.cancel\(token\);?$/m,
    'prepare 后再次复查恢复/确认在途并 cancel handoff')
  assert.match(authorize, /const concurrentQuit = \(\): boolean => quitConfirmed \|\| systemSessionEnding;?$/m)
  assert.ok((authorize.match(/if \(concurrentQuit\(\)\) \{/g) ?? []).length >= 5, '授权各 await 后必须复查并发退出')
  assert.match(authorize, /let resumeConcurrentQuit = false;?[\s\S]*?finally \{[\s\S]*?updateInstallAuthorizeInFlight = false;?[\s\S]*?if \(resumeConcurrentQuit\) app\.quit\(\);?$/m,
    '并发退出放行：finally 清单飞标志后重试 app.quit()')

  const beforeQuitAt = mainSource.indexOf("app.on('before-quit'")
  const beforeQuit = mainSource.slice(beforeQuitAt, mainSource.indexOf("app.on('will-quit'", beforeQuitAt))
  assert.match(beforeQuit, /const superseded = \(\): boolean => quitConfirmed \|\| systemSessionEnding;?$/m)
  assert.match(beforeQuit, /const resumeSupersededQuit = \(\): void => \{[\s\S]*?confirmingQuit = false;?[\s\S]*?quitRequested = true;?[\s\S]*?quitConfirmed = true;?[\s\S]*?app\.quit\(\);?\s*\};?$/m,
    'SIGTERM/系统注销后的放行助手：复位单飞并按新状态继续退出')
  const supersededChecks = beforeQuit.match(/if \(superseded\(\)\) \{/g) ?? []
  assert.ok(supersededChecks.length >= 6, '每个 await 后都必须复查 quitConfirmed/systemSessionEnding（实际 ' + supersededChecks.length + ' 处）')
  assert.match(beforeQuit, /await quitTaskProtection\.inspect\('quit', updatePending\);?\s*\} catch \(error\) \{\s*if \(superseded\(\)\) \{/,
    'inspect await 失败/返回后先复查是否已有并发退出')
  assert.match(beforeQuit, /await confirmUpdateTasks\(copy\);?\s*if \(superseded\(\)\) \{/,
    '更新任务确认 await 后复查')
  assert.match(beforeQuit, /await showUpdateTaskRefusal\(error, copy\);?\s*if \(superseded\(\)\) \{/,
    'refusal 对话框 await 后复查')
  assert.match(beforeQuit, /await showVisibleMessageBox\(\{[\s\S]*?if \(superseded\(\)\) \{/,
    '退出确认对话框 await 后复查')

  const visibleAt = mainSource.indexOf('function visibleDialogWindow(): BrowserWindow | null {')
  assert.ok(visibleAt > 0, '可见父窗选择 helper 必须存在')
  const visible = mainSource.slice(visibleAt, mainSource.indexOf('function showInfoBox(', visibleAt))
  assert.match(visible, /return visibleDialogParent\(mainWindow\);?$/m, '可见父窗 helper 委派共享 visibleDialogParent')
  const edgesSource = readSource(path.join(here, '..', '..', 'electron', 'electron-edges.ts'))
  assert.match(edgesSource, /candidate\.isDestroyed\(\) \|\| !candidate\.isVisible\(\) \|\| candidate\.isMinimized\(\)[\s\S]*?\? null\s*:\s*candidate;?$/m,
    '隐藏/最小化托盘窗不得作为任务/恢复对话框 parent')
  for (const fn of ['showUpdateTasksMessage', 'confirmUpdateTasks', 'confirmRecoveryRestart', 'confirmRecoveryQuit', 'confirmRecoveryProfile']) {
    const at = mainSource.indexOf('async function ' + fn + '(')
    assert.ok(at > 0, fn + ' must exist')
    const until = mainSource.indexOf('\n}', at)
    const body = mainSource.slice(at, until)
    assert.ok(body.includes('showVisibleMessageBox('), fn + ' 必须使用可见父窗 helper（隐藏时无 parent）')
    assert.ok(!/const win = mainWindow;?/.test(body), fn + ' 不得直接用可能隐藏的 mainWindow 作 parent')
  }
  // Every dialog goes through the visible-parent helpers; only the helpers themselves
  // call dialog.showMessageBox* directly.
  const helperAt = mainSource.indexOf('async function showVisibleMessageBox(')
  const helper = mainSource.slice(helperAt, mainSource.indexOf('function showInfoBox(', helperAt))
  assert.match(helper, /return win !== null \? dialog\.showMessageBox\(win, options\) : dialog\.showMessageBox\(options\);?$/m, 'async dialog helper uses visible parent or none')
  assert.match(helper, /return win !== null \? dialog\.showMessageBoxSync\(win, options\) : dialog\.showMessageBoxSync\(options\);?$/m, 'sync dialog helper uses visible parent or none')
  const outsideHelpers = mainSource.slice(0, helperAt) + mainSource.slice(helperAt + helper.length)
  assert.doesNotMatch(outsideHelpers, /dialog\.showMessageBox(?:Sync)?\(/, 'no direct dialog.showMessageBox call outside the visible-parent helpers')
  assert.doesNotMatch(outsideHelpers, /dialog\.showMessageBox\(win, opts\)/, 'native confirmation must also route the visible-parent helper')
  const transfers = readSource(path.join(here, '..', '..', 'electron', 'file-transfers.ts'))
  const dragPrepareAt = transfers.indexOf('DESKTOP_FILE_CHANNELS.fileDragPrepare')
  const dragPrepareEnd = transfers.indexOf('DESKTOP_FILE_CHANNELS.fileDragCancel', dragPrepareAt)
  assert.ok(dragPrepareAt >= 0 && dragPrepareEnd > dragPrepareAt)
  const dragPrepare = transfers.slice(dragPrepareAt, dragPrepareEnd)
  assert.match(dragPrepare, /const handle = await files\.prepare\(parsed\.bytes, parsed\);?\s*if \(controller\.signal\.aborted\) \{\s*await files\.release\(handle\)/, 'prepare 后取消立即 release 暂存文件')
  assert.match(dragPrepare, /if \(controller\.signal\.aborted\) \{\s*fileDragIcons\.delete\(handle\);?\s*await files\.release\(handle\)/, 'icon 期间取消也 release 暂存文件')
  const permAt = mainSource.indexOf('session.defaultSession.setPermissionRequestHandler')
  assert.match(mainSource.slice(permAt), /isPrimaryContents: isPrimaryMicrophoneContents\(wc, mainWindow\?\.webContents\),/,
    '麦克风 permission 走非空 contents 守卫')
})

test('main.ts：恢复 P0 回归锁：dispose 的 markQuitting 不得吞掉禁用插件恢复；恢复退出待装更新走 quit 安装路径', () => {
  assert.match(mainSource, /markQuitting: \(\) => \{\s*if \(!recoveryCleanupInProgress\) quitRequested = true;?\s*\},/,
    'dispose 的 markQuitting 在本地插件恢复清理期间不得置 quitRequested')
  const recoveryStart = mainSource.indexOf('async function performLocalProfileRecovery(')
  const recoveryEnd = mainSource.indexOf('function releaseHostRootLease(', recoveryStart)
  const recoveryFn = mainSource.slice(recoveryStart, recoveryEnd)
  assert.match(recoveryFn, /recoveryCleanupInProgress = true;?[\s\S]*?await runQuitCleanupChain\(\);?[\s\S]*?finally \{\s*recoveryCleanupInProgress = false;?\s*\}/,
    '禁用插件清理链必须在该标记内执行（恢复失败后仍回恢复框）')
  assert.ok(recoveryFn.indexOf('recoveryCleanupInProgress = true') < recoveryFn.indexOf("releaseHostRootLease('本地插件恢复')"))
  const exitRetryAt = mainSource.indexOf('let exitUpdateRetried = false')
  const exitAt = exitRetryAt > 0 ? mainSource.lastIndexOf("if (action === 'exit') {", exitRetryAt) : -1
  assert.ok(exitAt > 0, '恢复动作退出分支必须在 await 后重新采样 updatePending')
  const exitFn = mainSource.slice(exitAt, mainSource.indexOf("const safeMode = action === 'safe-mode-restart'", exitAt))
  assert.match(exitFn, /decideRecoveryUpdateGuard\(\{[\s\S]*?action,\s*updateDownloadReady: liveUpdatePending,\s*updateInstallReady: preparation\.updatePending \|\| updateInstallAuthorized \|\| updateTasksPrepared,/,
    '恢复退出在保护 await 后重采样，并区分已准备/未准备安装 token')
  assert.match(exitFn, /preparation = await runRecoveryTaskProtection\(action, copy, confirmAction, raceGuard\);?$/m, '未准备的 late update 重新进入一次保护流程')
  assert.match(exitFn, /const liveUpdatePending = hostAssembly\?\.quitFacts\(\)\.updateDownloadReady \?\? false;?$/m, '恢复退出清理后再次读取更新待装事实')
  assert.match(exitFn, /if \(preparation\.updatePending \|\| liveUpdatePending\) \{[\s\S]*?quitConfirmed = true;?[\s\S]*?app\.quit\(\);?$/m, '恢复退出且更新待装时走 app.quit() 让 electron-updater 安装（exit 0）')
})

test('recovery evidence formats whitelisted host error chain/plugins/services/exit facts', () => {
  const diagnostic = {
    errors: [
      {
        kind: 'StartupError', code: 'ERR_MODULE_NOT_FOUND', stage: 'required-plugins',
        frames: [{ module: '@test/failed', line: 4, column: 2 }, { module: '/private/secret', line: 1, column: 1 }],
      },
      { kind: 'TypeError', stage: 'module-load', parent: 0, frames: [] },
      { kind: 'NotAWhitelistedKind', stage: 'module-load', frames: [] },
    ],
    inactive: [{ id: 'entry-1', module: '@test/failed', required: true, outcome: 'failed' }],
    plugins: [{
      id: 'entry-1', module: '@test/failed', state: 'pending', source: 'profile', version: '1.2.3',
      missing: ['workspace', '/private/secret'],
    }],
    services: [{
      consumer: 'entry-1', service: 'workspace', omittedProviders: 1,
      providers: [
        { entry: 'provider', state: 'failed', visibility: 'same-scope' },
        { entry: 'bad', state: 'weird', visibility: 'same-scope' },
      ],
    }],
    omittedPlugins: 0, omittedServices: 0, omittedErrors: 1, omittedInactive: 0,
  } as unknown as LocalHostDiagnostic
  const lines = recoveryEvidenceLines({
    diagnostic,
    exit: { code: 137, signal: 'SIGKILL' },
    historyIncomplete: true,
    startupLog: 'startup-2026-12-15T10-00-00.000Z-12345678-1234-1234-1234-123456789abc.log',
  })
  assert.equal(lines[0], 'Host exit signal: SIGKILL', 'valid signal takes precedence over code')
  assert.ok(lines.includes('Host error chain (structured):'))
  assert.ok(lines.includes('#0 StartupError stage=required-plugins code=ERR_MODULE_NOT_FOUND'))
  assert.ok(lines.includes('  @test/failed:4:2'))
  assert.ok(lines.includes('#1 TypeError stage=module-load cause-of=#0'))
  assert.ok(lines.includes('Omitted errors: 1'), 'invalid kind counts as omitted, never printed')
  assert.ok(lines.includes('Inactive startup entries:'))
  assert.ok(lines.includes('entry-1 module=@test/failed required=true outcome=failed'))
  assert.ok(lines.includes('entry-1 module=@test/failed state=pending source=profile version=1.2.3 missing=workspace'))
  assert.ok(lines.includes('entry-1 needs workspace providers=provider/failed/same-scope omitted=1'))
  assert.ok(lines.includes('Plugin history: a journal write failed'))
  assert.ok(lines.some(line => line.startsWith('Host startup diagnostic (local, may contain private configuration): state/dsh-home/logs/startup-')))
  const text = formatRecoveryEvidence({ diagnostic })
  assert.ok(!text.includes('/private/secret'))
  assert.ok(!text.includes('NotAWhitelistedKind'))
  assert.equal(recoveryEvidenceExitLine({ code: 0, signal: null }), 'Host exit code: 0')
  assert.equal(recoveryEvidenceExitLine({ code: 999, signal: null }), undefined)
  assert.equal(recoveryEvidenceExitLine({ code: null, signal: 'SIGBOGUS' }), undefined)
  assert.equal(recoveryEvidenceLines({ startupLog: '../evil.log' }).length, 0, 'invalid startup log path is never emitted')
  assert.equal(isStartupLogFileName('startup-2026-12-15T10-00-00.000Z-12345678-1234-1234-1234-123456789abc.log'), true)
  assert.equal(isStartupLogFileName('../startup-2026-12-15T10-00-00.000Z-12345678-1234-1234-1234-123456789abc.log'), false)
})

test('recovery evidence bounds UTF-8 bytes and resolves bounded startup logs', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'chamber-recovery-evidence-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const logs = path.join(root, 'state', 'dsh-home', 'logs')
  mkdirSync(logs, { recursive: true, mode: 0o700 })
  const since = Date.now() - 1_000
  const validName = 'startup-2026-12-15T10-00-00.000Z-12345678-1234-1234-1234-123456789abc.log'
  writeFileSync(path.join(logs, validName), 'startup')
  writeFileSync(path.join(logs, 'unrelated.log'), 'x')
  if (process.platform !== 'win32') {
    symlinkSync(path.join(logs, 'unrelated.log'), path.join(logs, 'startup-2026-12-15T10-00-01.000Z-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.log'))
  }
  const found = findStartupLogForAttempt(logs, since, Date.now() + 1_000)
  assert.equal(found, validName, 'only regular whitelisted startup logs in the attempt window are selected')
  assert.equal(findStartupLogForAttempt(logs, Date.now() + 1_000, Date.now() + 2_000), null)
  assert.equal(findStartupLogForAttempt(path.join(root, 'missing'), since, Date.now()), null)
  const failure = {
    diagnostic: { errors: [], inactive: [], plugins: [], services: [], omittedPlugins: 0, omittedServices: 0, omittedErrors: 0, omittedInactive: 0 } as unknown as LocalHostDiagnostic,
    exit: { code: 1, signal: null },
    historyIncomplete: true,
    since,
  }
  const evidence = formatRecoveryEvidenceForHostFailure(failure, { startupLogsDirectory: logs, nowMs: Date.now() + 1_000 })
  assert.ok(evidence.includes('Host exit code: 1'))
  assert.ok(evidence.includes('state/dsh-home/logs/' + validName))
  assert.ok(evidence.includes('Plugin history: a journal write failed'))
  const bounded = formatRecoveryEvidence({ diagnostic: failure.diagnostic }, { maxBytes: 220 })
  assert.ok(Buffer.byteLength(bounded) <= 220)
  assert.ok(bounded.endsWith('[recovery evidence truncated]'))
  assert.throws(() => formatRecoveryEvidence({}, { maxBytes: 0 }), RangeError)
})

test('local plugin operation history store is bounded, validated and wire-free for report reads', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'chamber-local-plugin-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const logs = path.join(root, 'logs')
  mkdirSync(logs, { recursive: true, mode: 0o700 })
  assert.deepEqual(readLocalPluginOperationHistory(logs).records, [])
  const good = {
    time: '2026-12-15T10:00:00.000Z',
    operation: {
      id: '12345678-1234-1234-1234-123456789abc', time: '2026-12-15T10:00:00.000Z',
      reason: 'bundle', stage: 'enable', phase: 'started', target: 'fixture-bundle',
    },
  }
  writeFileSync(path.join(logs, LOCAL_PLUGIN_OPERATION_HISTORY_FILE), JSON.stringify([
    good,
    { time: 'bad', operation: good.operation },
    { ...good, operation: { ...good.operation, target: 'https://secret.invalid/x', configuration: 'secret' } },
  ]))
  const read = readLocalPluginOperationHistory(logs)
  assert.equal(read.storedRecords, 3)
  assert.equal(read.records.length, 2)
  assert.equal(read.invalidRecords, 1)
  assert.equal(read.records[0]?.operation.target, 'fixture-bundle')
  assert.equal(read.records[1]?.operation.target, undefined, 'URL targets are dropped by the whitelist')
  assert.ok(!JSON.stringify(read).includes('secret'))
  const messageRecord = localPluginOperationHistoryRecord({ ...good, runId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', transportDropped: 2 }, new Date('2026-12-16T00:00:00.000Z'))
  assert.equal(messageRecord?.time, '2026-12-15T10:00:00.000Z', 'manager operation time wins over receipt time')
  assert.equal(messageRecord?.transportDropped, 2)
  writeFileSync(path.join(logs, LOCAL_PLUGIN_OPERATION_HISTORY_FILE), '[' + ' '.repeat(2048) + ']')
  const oversize = readLocalPluginOperationHistory(logs, { maxBytes: 128 })
  assert.equal(oversize.unavailableFiles, 1)
  assert.equal(oversize.truncated, true)
  assert.equal(readLocalPluginOperationHistory(logs, { signal: AbortSignal.abort() }).cancelled, true)
  const linkTarget = path.join(root, 'target.json')
  writeFileSync(linkTarget, JSON.stringify([good]))
  rmSync(path.join(logs, LOCAL_PLUGIN_OPERATION_HISTORY_FILE))
  if (process.platform !== 'win32') {
    symlinkSync(linkTarget, path.join(logs, LOCAL_PLUGIN_OPERATION_HISTORY_FILE))
    assert.equal(readLocalPluginOperationHistory(logs).unavailableFiles, 1)
  }
})

test('renderer frame watchdog finishProbe streaks align with Swift', () => {
  const watchdog = new RendererFrameWatchdog()
  let at = 0
  const succeed = (frames: number, rttMs?: number) => {
    const probe = watchdog.tick(at)
    assert.equal(probe.kind, 'probe')
    at += 5_000
    return watchdog.succeeded(probe.kind === 'probe' ? probe.id : 0, frames, rttMs)
  }
  assert.deepEqual(succeed(5), { kind: 'none' }, 'first reply sets the baseline')
  assert.deepEqual(succeed(5), { kind: 'none' }, 'one frame strike')
  assert.deepEqual(succeed(6, RENDERER_INPUT_BLOCK_RTT_MS + 1), { kind: 'input-block', rttMs: RENDERER_INPUT_BLOCK_RTT_MS + 1 })
  for (let index = 0; index < RENDERER_FRAME_MAX_STRIKES - 1; index += 1) {
    assert.deepEqual(succeed(6), { kind: 'none' }, 'frame strikes restarted at zero after slow progress')
  }
  assert.deepEqual(succeed(6), { kind: 'reload' }, 'third consecutive no-progress reply reloads')

  const timeoutWatchdog = new RendererFrameWatchdog()
  let second = 0
  const nextProbe = () => {
    const probe = timeoutWatchdog.tick(second)
    assert.equal(probe.kind, 'probe')
    second += 5_000
    return probe.kind === 'probe' ? probe.id : 0
  }
  const slow = RENDERER_INPUT_BLOCK_RTT_MS + 1
  assert.equal(timeoutWatchdog.succeeded(nextProbe(), 1, slow).kind, 'input-block')
  assert.equal(timeoutWatchdog.succeeded(nextProbe(), 2, slow).kind, 'input-block')
  const timedOutId = nextProbe()
  second -= 5_000
  assert.deepEqual(timeoutWatchdog.tick(second + 3_000), { kind: 'none' })
  second += 5_000
  assert.deepEqual(timeoutWatchdog.failed(timedOutId), { kind: 'none' })
  assert.equal(timeoutWatchdog.succeeded(nextProbe(), 3, slow).kind, 'input-block', 'timeout reset the slow-reply streak')
})

test('renderer probe timing discounts only return-leg delays with valid wall anchors', () => {
  const startWall = 1_700_000_000_000
  const timing = new RendererProbeTiming({ uptimeMs: 10_000, wallMs: startWall })
  const fast = timing.sample(startWall + 100, { uptimeMs: 10_500, wallMs: startWall + 500 })
  assert.deepEqual(fast, { rttMs: 500, slowReturn: false })
  assert.equal(watchdogRttForSample(fast), 500)
  const slowReturn = timing.sample(startWall + 400, { uptimeMs: 11_500, wallMs: startWall + 1_500 })
  assert.equal(slowReturn.slowReturn, true, 'JS executed within budget; return leg alone exceeded it')
  assert.equal(watchdogRttForSample(slowReturn), undefined)
  const slowJs = timing.sample(startWall + 1_400, { uptimeMs: 11_500, wallMs: startWall + 1_500 })
  assert.equal(slowJs.slowReturn, false, 'JS itself exceeded budget; normal input-block accounting applies')
  assert.equal(timing.sample(startWall - 1, { uptimeMs: 11_500, wallMs: startWall + 1_500 }).slowReturn, false)
  assert.equal(timing.sample(startWall + 2_000, { uptimeMs: 11_500, wallMs: startWall + 1_500 }).slowReturn, false)
  assert.equal(timing.sample(null, { uptimeMs: 11_500, wallMs: startWall + 1_500 }).slowReturn, false)
  const boundary = timing.sample(startWall + 500, { uptimeMs: 11_500, wallMs: startWall + 1_500 })
  assert.equal(boundary.rttMs, 1_500)
  assert.equal(boundary.slowReturn, false, 'an exactly-budget return leg is not over budget')
})

test('timed probe script variant returns frame count with executedAtMs', () => {
  assert.notEqual(RENDERER_FRAME_PROGRESS_TIMED_SCRIPT, RENDERER_FRAME_PROGRESS_SCRIPT)
  assert.match(RENDERER_FRAME_PROGRESS_TIMED_SCRIPT, /executedAtMs/u)
  assert.match(RENDERER_FRAME_PROGRESS_TIMED_SCRIPT, /frames: state\.frames/u)
})

test('quit-unavailable 2 second copy matches the shared local task inspection timeout', () => {
  const taskProtection = readSource(path.join(repoRoot, 'packages', 'desktop', 'local-task-protection.ts'))
  assert.match(taskProtection, /export const LOCAL_TASK_INSPECTION_TIMEOUT_MS = 2_000/)
  assert.match(mainSource, /formatShellCopy\(copy\.quitUnavailableDetail, 2\)/)
})

test('main.ts recovery/diagnostic wiring: explicit origins, observer, prune, append, timed probe, shared classifier', () => {
  assert.match(mainSource, /import \{\s*appendLocalPluginOperationReport,\s*crashReportPhase,\s*planOperationHistoryAppend,\s*pruneCrashReportsSync,\s*resolveCrashReportContext,\s*writeCrashReportSync,?\s*\} from '\.\.\/crash-report\.ts';?$/m)
  assert.match(mainSource, /import \{ createLocalRecoveryDiagnostics \} from '\.\.\/local-recovery-observer\.ts';?$/m)
  assert.doesNotMatch(mainSource, /from '\.\.\/local-recovery-diagnostics\.ts'/)
  assert.match(mainSource, /import \{ formatRecoveryEvidenceForHostFailure \} from '\.\.\/recovery-evidence\.ts';?$/m)
  assert.match(mainSource, /import \{\s*RendererFrameWatchdog,\s*RendererProbeTiming,\s*RENDERER_FRAME_PROGRESS_TIMED_SCRIPT,\s*RENDERER_INPUT_BLOCK_RTT_MS,\s*watchdogRttForSample,?\s*\} from '\.\.\/renderer-frame-watchdog\.ts';?$/m)

  const noteStart = mainSource.indexOf('function noteFatalReport(')
  const noteEnd = mainSource.indexOf('function startupRecoveryCopy(', noteStart)
  assert.ok(noteStart > 0 && noteEnd > noteStart)
  const noteFn = mainSource.slice(noteStart, noteEnd)
  assert.match(noteFn, /source: input\.source,/)
  assert.doesNotMatch(noteFn, /event\.startsWith\('renderer'\)/)
  assert.match(noteFn, /planOperationHistoryAppend\(\{\s*shuttingDown: quitRequested \|\| willQuitCleanupComplete,\s*operationReportsStopping,/)
  assert.match(noteFn, /operationHistoryPlanned,/)
  assert.match(noteFn, /hostDiagnostic: input\.hostDiagnostic,/)
  assert.match(noteFn, /if \(operationHistoryPlanned\) scheduleOperationHistoryAppend\(crashReportPath, logsDir\);?$/m)
  assert.match(mainSource, /const OPERATION_REPORT_APPEND_TIMEOUT_MS = 500/)
  assert.match(mainSource, /operationReportAbort\.signal\.addEventListener\('abort', abort, \{ once: true \}\)/)
  assert.match(mainSource, /appendLocalPluginOperationReport\(reportPath, logsDir, \{ signal: controller\.signal \}\)/)
  assert.match(mainSource, /app\.on\('will-quit', event => \{[\s\S]*?operationReportsStopping = true;?\s*operationReportAbort\.abort\(\);?$/m)

  const pruneIdx = mainSource.indexOf('pruneCrashReportsSync(logsDirectory(runtimeBaseDir))')
  const leaseIdx = mainSource.indexOf("hostRootLease = acquireHostRootLease(runtimeBaseDir, 'desktop')")
  assert.ok(pruneIdx > 0 && leaseIdx > pruneIdx, 'startup prune must precede host-root lease')

  assert.match(mainSource, /reportFatalStartupFailure\(\s*\{ title: currentShellCopy\(\)\.startupFailedTitle, detail: message \},\s*'startup',\s*'renderer-preload-failure',\s*'startup',\s*\);?$/m)
  assert.match(mainSource, /reportFatalStartupFailure\(\s*\{ title: conflict \? copy\.alreadyRunningTitle : copy\.startupFailedTitle, detail \},\s*conflict \? 'already-running' : 'startup',\s*conflict \? 'host-root-lock-conflict' : 'main-startup-exception',\s*'startup',\s*\);?$/m)
  assert.match(mainSource, /detail: `控制面启动失败：[\s\S]*?'control-plane-start-failure',\s*'startup',\s*\);?$/m)
  assert.match(mainSource, /detail: `启动失败：[\s\S]*?'main-startup-exception',\s*'startup',\s*\);?$/m)
  assert.match(mainSource, /const crashContext = resolveCrashReportContext\(\{ origin: 'main-uncaught-exception', backendReady \}\);?\s*noteFatalReport\(\{ event: 'uncaught-exception', source: crashContext\.source, phase: crashContext\.phase, detail \}\);?$/m,
    'fatalMainError uses explicit origin + backendReady-derived source/phase')
  assert.match(mainSource, /event: 'child-process-gone',\s*source: 'main',\s*phase: 'running'/)
  assert.match(mainSource, /event: 'renderer-gone',\s*source: 'renderer',\s*phase: 'running'/)

  const observerStart = mainSource.indexOf('const localRecovery = createLocalRecoveryDiagnostics(')
  const observerEnd = mainSource.indexOf('const controlPlanePort = await resolveControlPlanePort()', observerStart)
  assert.ok(observerStart > 0 && observerEnd > observerStart)
  const observerBlock = mainSource.slice(observerStart, observerEnd)
  assert.match(observerBlock, /\(failure: LocalHostFailure\) => \{/)
  assert.match(observerBlock, /resolveCrashReportContext\(\{\s*origin: 'host-startup-failure',\s*backendReady: failure\.phase === 'running',\s*phaseOverride: failure\.phase,/)
  assert.match(observerBlock, /formatRecoveryEvidenceForHostFailure\(failure, \{\s*startupLogsDirectory: path\.join\(stateRootDir\(runtimeBaseDir\), 'dsh-home', 'logs'\),\s*nowMs: Date\.now\(\),/)
  assert.match(observerBlock, /noteFatalReport\(\{[\s\S]*?hostDiagnostic: evidence,/)
  assert.doesNotMatch(observerBlock, /presentFatalRecoveryDialog|reportFatalStartupFailure/, 'host failure saves a report without a recovery dialog')
  assert.match(mainSource, /const sharedTextureConnection = sharedTextureRuntime\.localConnectionOptions;?$/m)
  assert.match(mainSource, /localConnectionOptions: \{\s*\.\.\.sharedTextureConnection,\s*observeHostSpawn: child => \{\s*sharedTextureConnection\.observeHostSpawn\(child\);?\s*localRecovery\.observeHostSpawn\(child\);?\s*\},\s*\},/)
  assert.match(mainSource, /localRecovery\.bind\(controlPlane\);?$/m)

  const resolveAt = mainSource.indexOf('const resolveFrameProbe = ')
  assert.ok(resolveAt > 0)
  const resolveBlock = mainSource.slice(resolveAt, mainSource.indexOf('const frameProbeTick = (): void => {', resolveAt))
  assert.match(resolveBlock, /timing: RendererProbeTiming/)
  assert.match(resolveBlock, /timing\.sample\(\s*typeof payload\.executedAtMs === 'number' \? payload\.executedAtMs : undefined,?\s*\)/)
  assert.match(resolveBlock, /watchdogRttForSample\(sample\)/)
  assert.match(resolveBlock, /frameWatchdog\.suspended\(id\)/)
  assert.match(resolveBlock, /sample\.slowReturn[\s\S]*?console\.warn\(/)
  assert.match(mainSource, /const timing = new RendererProbeTiming\(\);?\s*try \{\s*void win\.webContents\.executeJavaScript\(RENDERER_FRAME_PROGRESS_TIMED_SCRIPT\)/)

  assert.match(mainSource, /import \{ prepareRecoveryTaskStop, updateTaskErrorCode, updateTaskRefusalDetail \} from '\.\/recovery-task-protection\.ts';?$/m)
  assert.doesNotMatch(mainSource, /function updateTaskErrorCode\(/)
  assert.doesNotMatch(mainSource, /function updateTaskRefusalDetail\(/)
  assert.match(mainSource, /formatShellCopy\(copy\.quitUnavailableDetail, 2\)/)
})

function hostDiagnosticParityCorpus(): unknown[] {
  const validError = {
    kind: 'StartupError', code: 'ERR_MODULE_NOT_FOUND', stage: 'required-plugins',
    frames: [
      { module: '@test/failed', line: 4, column: 2 },
      { module: '/private/x', line: 1, column: 1 },
    ],
  }
  const hugeErrors = Array.from({ length: 300 }, (_, index) => ({ ...validError, parent: index > 0 ? 0 : undefined }))
  const hugePlugins = Array.from({ length: 270 }, (_, index) => ({
    id: 'entry-' + index, module: '@test/failed', version: '1.2.3', state: 'pending',
    source: index % 2 === 0 ? '/Users/private/node_modules/@test/failed' : '/Users/private/profiles/web/cordis.patch.yml',
    missing: ['workspace', '/private/secret'],
  }))
  const hugeServices = Array.from({ length: 270 }, (_, index) => ({
    consumer: 'entry', service: 'svc-' + index, omittedProviders: 4,
    providers: Array.from({ length: 10 }, (_, provider) => ({
      entry: provider % 2 === 0 ? 'p' + provider : '../bad',
      state: provider === 0 ? 'failed' : 'weird',
      visibility: 'same-scope',
    })),
  }))
  return [
    undefined,
    null,
    [],
    {},
    { errors: [] },
    {
      errors: [
        validError,
        { kind: 'NotARealKind', stage: 'module-load', frames: [] },
        { kind: 'TypeError', stage: 'module-load', parent: 0, code: 'BAD_CODE', frames: [{ module: '@test/ok', line: 1, column: 2 }, { module: '../bad', line: 1, column: 1 }] },
      ],
      plugins: [
        { id: 'entry-1', module: '@test/failed', state: 'pending', version: '1.2.3', source: 'profile', missing: ['workspace', '/private/secret'], configuration: 'secret' },
        { id: 'bad-state', state: 'weird', source: 'profile' },
      ],
      services: [{
        consumer: 'entry-1', service: 'workspace', omittedProviders: 1,
        providers: [{ entry: 'provider', state: 'failed', visibility: 'same-scope' }, { entry: '../bad', state: 'failed', visibility: 'same-scope' }],
      }],
      inactive: [
        { id: 'optional', module: 'm', required: false, outcome: 'pending' },
        { id: 'required', module: 'm', required: true, outcome: 'failed' },
        { id: 'bad', required: 'yes', outcome: 'failed' },
      ],
      omittedErrors: 2, omittedPlugins: 3, omittedServices: 4, omittedInactive: 5,
    },
    {
      errors: hugeErrors, plugins: hugePlugins, services: hugeServices,
      inactive: Array.from({ length: 270 }, (_, index) => ({ id: 'i' + index, module: 'm', required: index % 2 === 0, outcome: index % 3 === 0 ? 'failed' : 'pending' })),
      omittedErrors: 'bad', omittedPlugins: 2, omittedServices: 3, omittedInactive: 4,
    },
  ]
}

test('wire-free host diagnostic projection is semantically identical to the wire source', () => {
  assert.equal(LOCAL_HOST_DIAGNOSTIC, WIRE_LOCAL_HOST_DIAGNOSTIC)
  assert.equal(LOCAL_PLUGIN_OPERATION, WIRE_LOCAL_PLUGIN_OPERATION)
  for (const value of hostDiagnosticParityCorpus()) {
    assert.deepEqual(projectLocalHostDiagnostic(value), wireProjectLocalHostDiagnostic(value))
  }
})

test('wire-free plugin operation projection is semantically identical to the wire source', () => {
  const id = '12345678-1234-1234-1234-123456789abc'
  const base = {
    id, reason: 'install', stage: 'enable', phase: 'settled', application: 'failed',
    target: 'fixture-bundle', version: '1.2.3-beta.4', enabled: true, changed: false,
    errorCode: 'not-bundle', restartReason: 'no-hmr',
  }
  const corpus = [
    undefined,
    null,
    {},
    { ...base, id: 'bad' },
    { ...base, application: undefined },
    { ...base, reason: 'bundle', target: 'https://user:secret@registry.invalid/x' },
    { ...base, reason: 'plugin', target: 'loader:fixture-entry' },
    { ...base, phase: 'started', target: 'fixture-bundle' },
    { ...base, configuration: 'secret', diagnostic: 'secret' },
  ]
  for (const value of corpus) {
    const localRecord = parseLocalPluginOperationHistoryRecord({ time: '2026-12-15T10:00:00.000Z', operation: value })
    assert.deepEqual(localRecord?.operation ?? null, wireProjectLocalPluginOperation(value))
  }
})

test('local recovery observer is single-sourced and keeps sidecar-compatible history behavior', t => {
  assert.equal(legacyLocalRecovery.createLocalRecoveryDiagnostics, mainSafeLocalRecovery.createLocalRecoveryDiagnostics)
  assert.equal(legacyLocalRecovery.recordLocalPluginOperation, mainSafeLocalRecovery.recordLocalPluginOperation)
  assert.equal(typeof legacyLocalRecovery.installedDiagnosticHostArgs, 'function')
  const root = mkdtempSync(path.join(tmpdir(), 'chamber-observer-safe-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const userData = path.join(root, 'user-data')
  const operation = { id: '12345678-1234-1234-1234-123456789abc', reason: 'plugin', stage: 'enable', phase: 'started', target: 'fixture-plugin' }
  mainSafeLocalRecovery.recordLocalPluginOperation(userData, { type: LOCAL_PLUGIN_OPERATION, operation, configuration: 'secret' })
  const logs = path.join(userData, 'logs')
  const history = path.join(logs, LOCAL_PLUGIN_OPERATION_HISTORY_FILE)
  if (process.platform !== 'win32') {
    assert.equal(statSync(logs).mode & 0o777, 0o700)
    assert.equal(statSync(history).mode & 0o777, 0o600)
  }
  const raw = readFileSync(history, 'utf8')
  assert.match(raw, /fixture-plugin/)
  assert.doesNotMatch(raw, /secret|configuration/)

  // A symlinked logs directory must fail closed without writing outside userData.
  if (process.platform !== 'win32') {
    const target = path.join(root, 'outside-logs')
    mkdirSync(target)
    const poisoned = path.join(root, 'poisoned')
    mkdirSync(poisoned)
    symlinkSync(target, path.join(poisoned, 'logs'))
    assert.throws(() => mainSafeLocalRecovery.recordLocalPluginOperation(poisoned, { type: LOCAL_PLUGIN_OPERATION, operation }))
    assert.throws(() => readFileSync(path.join(target, LOCAL_PLUGIN_OPERATION_HISTORY_FILE)), /ENOENT/)
  }
})

test('local plugin history enforces owner-only mode on POSIX', t => {
  if (process.platform === 'win32') {
    t.skip('POSIX mode bits are not observable on win32')
    return
  }
  const root = mkdtempSync(path.join(tmpdir(), 'chamber-observer-posix-mode-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const userData = path.join(root, 'user-data')
  const history = path.join(userData, 'logs', LOCAL_PLUGIN_OPERATION_HISTORY_FILE)
  const operation = (last: string) => ({
    id: '12345678-1234-1234-1234-' + last, reason: 'plugin', stage: 'enable', phase: 'started', target: 'fixture-plugin',
  })
  mainSafeLocalRecovery.recordLocalPluginOperation(userData, { type: LOCAL_PLUGIN_OPERATION, operation: operation('000000000001') })
  mainSafeLocalRecovery.recordLocalPluginOperation(userData, { type: LOCAL_PLUGIN_OPERATION, operation: operation('000000000002') })
  assert.equal(JSON.parse(readFileSync(history, 'utf8')).length, 2, 'POSIX 0600 history remains appendable')
  chmodSync(history, 0o644)
  assert.throws(
    () => mainSafeLocalRecovery.recordLocalPluginOperation(userData, { type: LOCAL_PLUGIN_OPERATION, operation: operation('000000000003') }),
    /private state leaf must have mode 0600/,
  )
  assert.equal(JSON.parse(readFileSync(history, 'utf8')).length, 2, 'rejected loose mode is not rewritten')
})

test('Windows-local-recovery mode semantics keep multiple history records across reads', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'chamber-observer-win-mode-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const userData = path.join(root, 'user-data')
  const history = path.join(userData, 'logs', LOCAL_PLUGIN_OPERATION_HISTORY_FILE)
  const operation = (last: string) => ({
    id: '12345678-1234-1234-1234-' + last, reason: 'plugin', stage: 'enable', phase: 'started', target: 'fixture-plugin',
  })
  const suffixes = ['000000000001', '000000000002', '000000000003']
  const originalPlatform = process.platform
  try {
    // On real win32 the platform already matches; on POSIX simulate it for the logic test.
    if (originalPlatform !== 'win32') {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    }
    for (const [index, suffix] of suffixes.entries()) {
      mainSafeLocalRecovery.recordLocalPluginOperation(userData, {
        type: LOCAL_PLUGIN_OPERATION, operation: operation(suffix),
      })
      // libuv synthesizes 0o666 for any writable file on win32; re-reads must not reject it.
      if (index < suffixes.length - 1 && originalPlatform !== 'win32') chmodSync(history, 0o666)
    }
    const records = JSON.parse(readFileSync(history, 'utf8')) as Array<{ operation: { id: string } }>
    assert.equal(records.length, 3)
    assert.deepEqual(records.map(record => record.operation.id), suffixes.map(suffix => '12345678-1234-1234-1234-' + suffix))
  } finally {
    if (originalPlatform !== 'win32') {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  }
})

test('sidecar recovery observer binds before control-plane start', () => {
  const sidecarSource = readSource(path.join(repoRoot, 'packages', 'desktop', 'sidecar-entry.ts'))
  const bindAt = sidecarSource.indexOf('recovery.bind(controlPlane)')
  const startAt = sidecarSource.indexOf('await controlPlane.start()')
  assert.ok(bindAt > 0 && startAt > bindAt, 'sidecar must observe startup/restart-exhausted states from before start')
  assert.equal(sidecarSource.split('recovery.bind(controlPlane)').length - 1, 1, 'recovery observer binds exactly once')
})

test('shared task-protection classifier serves recovery and update refusal paths', () => {
  const cases = [
    [new Error('update-tasks-changed'), 'update-tasks-changed'],
    [new Error('update-tasks-stop-unproven'), 'update-tasks-stop-unproven'],
    [new Error('update-tasks-stop-failed'), 'update-tasks-stop-failed'],
    [new Error('other failure'), 'update-tasks-unavailable'],
    ['update-tasks-changed', 'update-tasks-changed'],
    [undefined, 'update-tasks-unavailable'],
  ] as const
  for (const [error, code] of cases) {
    assert.equal(classifyRecoveryTaskError(error), code)
    assert.equal(updateTaskErrorCode(error), code)
  }
  assert.equal(updateTaskErrorCode, classifyRecoveryTaskError, 'one shared classifier leaf, no second copy')
  const copy: UpdateTaskFailureCopy = {
    updateTasksUnavailable: 'U', updateTasksChanged: 'C',
    updateTasksStopUnproven: 'P', updateTasksStopFailed: 'F',
  }
  assert.equal(updateTaskRefusalDetail('update-tasks-changed', copy), 'C')
  assert.equal(updateTaskRefusalDetail('update-tasks-stop-unproven', copy), 'P')
  assert.equal(updateTaskRefusalDetail('update-tasks-stop-failed', copy), 'F')
  assert.equal(updateTaskRefusalDetail('update-tasks-unavailable', copy), 'U')
})
