/**
 * dsh-chamber desktop main process (Windows Electron shell; design 23).
 * The single window loads the control-plane origin directly — one frame, one origin;
 * the control plane serves the built dsh frontend and proxies every instance over
 * /api/i/<id>/*. Remote instances reach the control plane through
 * registerInstanceTransport / unregisterInstanceTransport, driven by the transport
 * manager's ready phase; the transport URL never enters a renderer payload.
 * Host assembly (transport/gateway/seed/runtime) is the SAME implementation the Swift
 * sidecar uses (createHostAssembly); this file injects Electron edge facts and owns
 * window/tray/lifecycle glue (shared shell handlers live in shell-core.ts, pushes in
 * electron-edges.ts, Windows shared textures in electron/shared-texture/).
 */

import { app, BrowserWindow, crashReporter, dialog, ipcMain, Menu, Tray, nativeImage, nativeTheme, powerMonitor, powerSaveBlocker, safeStorage, session, shell } from 'electron';
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import type { DownloadItem, IpcMainEvent, MenuItemConstructorOptions, NativeImage, WebContents } from 'electron';
import {
  SAFE_MODE_ENV,
  backupChamberStateForRecovery,
  formatStartupRecoveryDetail,
  formatStartupRecoveryReportStatus,
  isAddressInUseError,
  isSafeModeEnabled,
  planStartupRecovery,
  resolveStartupRecoveryAction,
} from '../startup-error.ts';
import type { StartupFailureKind, StartupRelaunchAction, StartupRecoveryCopy, StartupRecoveryReportState } from '../startup-error.ts';
import { recoverLocalProfile } from '../local-profile-recovery.ts';
import { controlledRecoveryReportPath, logsDirectory, profileRecoveryFailureMessage } from './recovery.ts';
/** 上游 main.ts chromeFallbackFill 的同值：Windows 窗口底色 / caption overlay 缺省填充，
 *  浅深主题跟随 nativeTheme.shouldUseDarkColors（主题切换时窗口底色随之更新）。 */
function chromeFallbackFill(): string {
  return nativeTheme.shouldUseDarkColors ? '#1b1b1c' : '#f9fafb';
}
/** 产品显示名（Swift MainWindowController.displayName / 上游 aboutProduct 的 chamber 名）。 */
const APP_DISPLAY_NAME = 'dsh-chamber';
/** Help 菜单项目主页（Swift AppDelegate.helpPageURL：README/发布说明/issue 统一入口）。 */
const HELP_PAGE_URL = 'https://github.com/panzeyu2013/dsh-chamber';
/**
 * Windows 应用菜单跟随上游（upstream apps/desktop/src/main.ts:1319-1331）：原生应用菜单
 * 只保留隐藏的 DevTools role（含 F12），不建 File/Edit/View/Window 可见菜单；可见
 * Application/Edit caption menubar 仍由页面自绘并通过 windowsMenu IPC 弹窗。
 */
const windowsDevToolsShortcuts: MenuItemConstructorOptions[] = [
  { role: 'toggleDevTools', visible: false },
  { role: 'toggleDevTools', visible: false, accelerator: 'F12' },
];
function refreshApplicationMenu(): void {
  Menu.setApplicationMenu(process.platform === 'win32'
    ? Menu.buildFromTemplate(windowsDevToolsShortcuts)
    : null);
}
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import type { PlaneHandle } from '@dsh-chamber/control-plane';
import { verifyRuntimeClientClosure } from '../runtime-tree-check.ts';
import { createTrustedIpc, isAllowedBrowserFrameUrl, isExternalLinkUrl, isTrustedIpcSender, isTrustedRendererUrl } from '../renderer-trust.ts';
import type { TrustedIpc } from '../renderer-trust.ts';
import { atomicWritePrivateFileNoFollow, createControlPlane, createLoginShellHostEnv, ensurePrivateDirectoryNoFollow, HTML_PREVIEW_PATH, readPrivateFileNoFollow, startLoginShellEnvironment } from '../control-plane-module.ts';
import { getHeldStateRootLease } from '../control-plane-module.ts';
import { resolveCleanupWriterProven } from '../cleanup-writer-proven.ts';
import { attemptDeepLinkProtocolRegistration, canRestoreMainWindow, decideDeepLinkProtocolRegistration, describeUnknownError } from '../deep-link.ts';
import { createUpdateController, flashUpdateAttentionWindow, normalizeSealedChannel } from '../updater.ts';
import type { InstallAuthorizationResult } from '../updater.ts';
import { resolveShellLocale, shellStrings } from '../shell-locale.ts';
import type { ShellStrings } from '../shell-locale.ts';
import { readShellLocaleCache, writeShellLocaleCache } from '../locale-cache.ts';
import { DesktopBackgroundNotice } from '../background-notice.ts';
import { probeControlPlaneHealth, ShellLog } from '../shell-log.ts';
import { PrecreatedWindowSlot } from '../startup-window.ts';
import {
  createMainFrameLoadFailure,
  createPreloadFailure,
  formatRendererFailureContext,
  type RendererFailureContext,
} from '../renderer-failure-context.ts';
import {
  decideRecoveryUpdateGuard,
  finalizeQuitUpdateRace,
  type QuitFinalizationDecision,
} from '../quit-update-race.ts';
import { acquireHostRootLease, describeHostRootLeaseFailure } from '../host-root-lease.ts';
import type { HostSetBadgeResult } from '../host-edges.ts';
import { createLocalTaskProtection } from '../local-task-protection.ts';
import { appendLocalPluginOperationReport, crashReportPhase, planOperationHistoryAppend, pruneCrashReportsSync, resolveCrashReportContext, writeCrashReportSync } from '../crash-report.ts';
import type { CrashReportOrigin, CrashReportPhase, CrashReportSource } from '../crash-report.ts';
import { createLocalRecoveryDiagnostics } from '../local-recovery-observer.ts';
import type { LocalHostFailure } from '../local-recovery-observer.ts';
import { formatRecoveryEvidenceForHostFailure } from '../recovery-evidence.ts';
import {
  FILE_DOWNLOAD_HASH_PREFIX,
  fileDownloadRequestUrl,
  isFileDownloadRequestUrl,
  parseFileSaveRequest,
  readClipboardImage,
  removeReservedDownloadFile,
  reserveUniqueDownloadPath,
  resolveFileActionLimits,
  resolveFileDownloadTimeoutMs,
  ensureDownloadsDirectory,
  resolveFileSaveDestinationName,
  resolveMainPageDownloadName,
} from '../file-actions.ts';
import type { FileSaveRequest } from '../file-actions.ts';
import { cancellable, isValidFileDragRequestId, parseFileDragRequest, resolveLocalHostDragBorrow, verifyBorrowedDragFile } from '../file-drag.ts';
import type { BorrowedDragResource } from '../file-drag.ts';
import { DragFiles } from '../file-drag-files.ts';
import { DESKTOP_FILE_CHANNELS } from '../file-transfer-channels.ts';
import { DEFAULT_CHAMBER_SETTINGS, decideMainWindowClose, launchAtLoginReconcileDecision, readSettingsFile, shouldUpdaterQuitTakeOver, verifyLaunchAtLoginReadBack } from '../chamber-settings.ts';
import type { ChamberSettings } from '../chamber-settings.ts';
import { APP_SESSION_ID_ENV, APP_SESSION_ID_FLAG, APP_SESSION_ID_PATTERN, resolveAppSessionId } from '../connection-intent.ts';
import { ARCHIVE_CLEANUP_PACKAGE_NAME, CLIENT_GRAPH_PACKAGE_NAME, GIT_WORKTREE_PACKAGE_NAME } from '../plugin-sync.ts';
// 共享宿主装配（transport/gateway/seed/runtime 单一实现，与 Swift sidecar 同一份）。
import { createHostAssembly } from '../host-assembly.ts';
import type { HostAssembly } from '../host-assembly.ts';
import { disposeForwardService } from '../shell-ipc-open-in.ts';
// pnpm 入口候选集/选择算法的单一实现（runtime 安装器 + sidecar 装配共用）。
import { bundledPnpmEntryCandidates, firstExistingPnpmEntry } from '../pnpm-launcher.ts';
// 深链 scheme 的单一来源（协议注册字面量）。
import { DEEP_LINK_SCHEME } from '../deep-link-scheme.ts';
import { IPC_CHANNELS } from '../ipc-events.ts';
import { DESKTOP_SHORTCUTS_CHANNELS, DesktopShortcutsBridge, desktopKeyEvent, loadDesktopShortcutProtocol } from '../shortcuts-bridge.ts';
import type { ShortcutStorage } from '../shortcuts-bridge.ts';
import { RENDERER_CRASH_RELOAD_DELAY_MS, RENDERER_HANG_RELOAD_DELAY_MS, RENDERER_RECOVERY_MAX_RELOADS, noteRendererReload, shouldReloadAfterChildProcessGone, shouldWriteRendererGoneCrashReport, shouldRecoverMainFrameLoadFailure, chamberSettingsFilePath, QUIT_CLEANUP_TIMEOUT_MS, resolveActiveRuntime, resolveControlPlanePort, scanDeepLinkUrls, stateRootDir, applyDebugRuntime, installIpcHandlers, clearBadgeIntentForQuit, drainDeepLinkLaunches, enqueueDeepLink, onRendererLifecycle, openExternally, resolveDevBuiltinDshWorkspace, shouldReloadAfterCrash, shouldScheduleHangReload } from '../shell-core.ts';
import type { RendererReloadBudgetState } from '../shell-core.ts';
import { createElectronEdges, visibleDialogParent, WINDOWS_APP_USER_MODEL_ID, WINDOWS_TOAST_ACTIVATOR_CLSID } from './electron-edges.ts';
import { WINDOWS_UI_CHANNELS } from './windows-ui-channels.ts';
import { parseSessionTodoPublish, sessionTodoDocumentMatches, sessionTodoMenuLabel, sessionTodoOpenTarget, sessionTodoSelectionAllowed, SESSION_TODO_DOCUMENT_CHANNEL } from './session-todo-menu.ts';
import type { SessionTodoOpenTarget, SessionTodoSnapshotBinding } from './session-todo-menu.ts';
import { allowsMicrophoneCheck, allowsMicrophoneRequest, isPrimaryMicrophoneContents } from './windows-permissions.ts';
import { prepareRecoveryTaskStop, updateTaskErrorCode, updateTaskRefusalDetail } from './recovery-task-protection.ts';
import type { RecoveryTaskAction, RecoveryTaskPreparation } from './recovery-task-protection.ts';
import { ElectronBrowserGuests } from './browser-guests.ts';
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts';
import { createSharedTextureRuntime, type SharedTextureRuntime } from './shared-texture/wiring.ts';
import { resolveDshPortBase } from '../dsh-port-base.ts';
import { describeFatalError } from '../describe-error.ts';
import { ConsoleRing, pushConsoleMessage, recordFatalReport } from '../fatal-report.ts';
import { RendererFrameWatchdog, RendererProbeTiming, RENDERER_FRAME_PROGRESS_TIMED_SCRIPT, RENDERER_INPUT_BLOCK_RTT_MS, watchdogRttForSample } from '../renderer-frame-watchdog.ts';
import type { SshCredentialCryptoAdapter } from '../ssh-credentials.ts';

// Last-resort crash boundary: an unknown uncaught exception means the
// privileged main process may be inconsistent and must fail closed rather than
// keep serving IPC, transports and persistence from an indeterminate state.
let fatalExceptionInProgress = false;
// Crash-report phase fact: true only after the shared control plane started successfully
// (startup phase before that, running afterwards).
let backendReady = false;
let startupReadyShownMarked = false;
let startupFirstLoadMarked = false;
// F15: bounded <userData>/logs/shell.log writer (design 23 §8 / Swift ShellLog parity).
// Single-writer boundary: lines before the single-instance lock stay in ShellLog's bounded
// 64-line pending buffer; configure runs only in the lock-owner branch below (and whenReady
// retries on failure). The losing second instance never touches/rotates the shared log.
const shellLog = new ShellLog();
let startupFirstFrameMarked = false;
/**
 * Startup timing marks (log only; no behavior change). F19: elapsed is measured from
 * process start via process.uptime(), so module loading + TypeScript type-stripping are
 * included; marks are mirrored to shell.log as [perf] boot ... for offline triage.
 */
function logStartupMark(stage: string): void {
  const elapsedMs = Math.round(process.uptime() * 1000);
  console.log(`[dsh-chamber] startup ${stage}: ${elapsedMs}ms`);
  shellLog.append(`[perf] boot ${stage} +${elapsedMs}ms`);
}

// 渲染端 console 错误的**有界环**（64KiB，只留尾部）：由主进程注入 hook，
// 打包态 renderer 白屏只剩系统考古；环只进本地 fatal 报告，绝不外发、不转发。
const rendererConsoleRing = new ConsoleRing();

/** Best-effort operation-history append: bounded, cancellation-aware, never blocks the basic report. */
const OPERATION_REPORT_APPEND_TIMEOUT_MS = 500
const operationReportAbort = new AbortController()
let operationReportsStopping = false

/** Append local plugin operation history after a crash report exists; abort on shutdown/500ms. */
function scheduleOperationHistoryAppend(reportPath: string, logsDir: string): void {
  if (operationReportsStopping || operationReportAbort.signal.aborted) return
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  operationReportAbort.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, OPERATION_REPORT_APPEND_TIMEOUT_MS)
  timer.unref?.()
  void appendLocalPluginOperationReport(reportPath, logsDir, { signal: controller.signal }).finally(() => {
    clearTimeout(timer)
    operationReportAbort.signal.removeEventListener('abort', abort)
  })
}

/** noteFatalReport 的回执：既有 fatal-report.log 报告行 + 本次 crash-*.log 路径。 */
interface FatalReportNote {
  readonly line: string
  readonly crashReportPath?: string
}

/**
 * 把一条致命事件落进本地报告，并返回既有 fatal-report.log 行 + 最新 crash-*.log
 * 路径（写失败为 undefined）。只落盘、不外发；写入失败时如实说明（绝不编造路径）。
 * @param input - 事件种类/阶段/正文与附加事实。
 * @returns fatal-report 行与 crash 报告路径（供恢复框/Help 记录 latestCrashReportPath）。
 */
function noteFatalReport(input: {
  event: string
  source: CrashReportSource
  /** Explicit phase; when omitted, backendReady selects startup vs running. */
  phase?: CrashReportPhase
  backendReady?: boolean
  detail: string
  extras?: readonly string[]
  /** 是否另写一份 crash-*.log（默认 true；GPU/Utility/clean-exit 等非致命噪声传 false，fatal-report.log 仍记录）。 */
  crashReport?: boolean
  /** Pre-validated host startup evidence (LOCAL_HOST_DIAGNOSTIC path). */
  hostDiagnostic?: string
}): FatalReportNote {
  const phase = input.phase ?? crashReportPhase({ backendReady: input.backendReady })
  const consoleTail = rendererConsoleRing.snapshot();
  const extras = [...(input.extras ?? [])];
  if (consoleTail !== '') extras.push('renderer-console-tail=' + consoleTail);

  const { line } = recordFatalReport({
    userDataDir: app.getPath('userData'),
    record: {
      at: new Date().toISOString(),
      version: app.getVersion(),
      source: 'electron-main',
      phase,
      event: input.event,
      detail: input.detail,
      extras,
    },
  });
  // A4 crash-report (windows-platform crash-report.ts, lead-approved; keeps the
  // fatal-report.log shape): one crash-<ISO>-<source>.log per fatal event with the
  // renderer console tail + app facts, pruned to the newest 10. Failures never block
  // the recovery dialog.
  let crashReportPath: string | undefined;
  if (input.crashReport !== false) {
    try {
      const logsDir = logsDirectory(app.getPath('userData'));
      const operationHistoryPlanned = planOperationHistoryAppend({
        shuttingDown: quitRequested || willQuitCleanupComplete,
        operationReportsStopping,
      });
      crashReportPath = writeCrashReportSync(logsDir, {
        source: input.source,
        phase,
        error: new Error(input.detail),
        rendererConsole: consoleTail === '' ? [] : consoleTail.split('\n').filter(Boolean),
        hostDiagnostic: input.hostDiagnostic,
        app: {
          name: app.getName(),
          version: app.getVersion(),
          platform: process.platform,
          arch: process.arch,
          electron: process.versions.electron ?? '',
          node: process.versions.node ?? '',
          locale: app.getLocale(),
        },
        time: new Date(),
        operationHistoryPlanned,
      });
      if (crashReportPath !== undefined) {
        pruneCrashReportsSync(logsDir);
        latestCrashReportPath = crashReportPath;
        console.log('[dsh-chamber] crash report: ' + crashReportPath);
        if (operationHistoryPlanned) scheduleOperationHistoryAppend(crashReportPath, logsDir);
      }
    } catch (error) {
      console.warn('[dsh-chamber] crash report write failed:', describeUnknownError(error));
    }
  }
  console.log('[dsh-chamber] ' + line);
  return crashReportPath === undefined ? { line } : { line, crashReportPath };
}

/** 恢复框本地化文案包（StartupRecoveryCopy 的唯一填充点）。 */
function startupRecoveryCopy(): StartupRecoveryCopy {
  const copy = currentShellCopy();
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
  };
}

/** Task/recovery dialogs must be visible: never parent them to a hidden/minimized tray window
 *  (Windows dialogs attached to a hidden owner can be invisible/unfocusable). */
function visibleDialogWindow(): BrowserWindow | null {
  return visibleDialogParent(mainWindow);
}

/** Modal confirmation/info boxes hang off the visible main window; hidden-to-tray or
 *  minimized windows drop the parent so the dialog is never swallowed. */
async function showVisibleMessageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  const win = visibleDialogWindow();
  return win !== null ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}
function showVisibleMessageBoxSync(options: MessageBoxOptions): number {
  const win = visibleDialogWindow();
  return win !== null ? dialog.showMessageBoxSync(win, options) : dialog.showMessageBoxSync(options);
}

/** host-root 租约获取失败是否属活属主占用（state_root_locked）：只有这一种进入
 *  受限的 already-running 恢复动作集；其余 I/O/权限错误仍按 startup 分类。 */
function isHostRootLeaseConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: unknown }).code === 'state_root_locked';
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
    });
  } catch (error) {
    console.warn('[dsh-chamber] 信息提示框失败：', describeUnknownError(error));
  }
}

/** 恢复框「获取诊断报告」：受控定位 crash-*.log 并 shell.showItemInFolder（不读文件内容）。 */
function showStartupDiagnosticReport(report: StartupRecoveryReportState): void {
  const copy = currentShellCopy();
  const logsDir = logsDirectory(app.getPath('userData'));
  const target = controlledRecoveryReportPath(logsDir, report.kind === 'ready' ? report.path : null);
  if (target === null) {
    showInfoBox(
      copy.recoveryGetDiagnosticReport,
      report.kind === 'unavailable' ? copy.recoveryNoReport : formatStartupRecoveryReportStatus(startupRecoveryCopy(), report),
    );
    return;
  }
  try {
    shell.showItemInFolder(target);
  } catch (error) {
    console.error('[dsh-chamber] 诊断报告定位失败：', describeUnknownError(error));
    showInfoBox(
      copy.recoveryGetDiagnosticReport,
      `${copy.recoveryReportRevealFailed}\n\n${formatStartupRecoveryReportStatus(startupRecoveryCopy(), { kind: 'ready', path: target })}`,
    );
  }
}

/** Help → 定位最新诊断报告：本进程记录优先，其次目录内最新；无报告时诚实提示。 */
function showLatestRecoveryReport(): void {
  if (recoveryOperation !== null) return;
  const copy = currentShellCopy();
  const logsDir = logsDirectory(app.getPath('userData'));
  const target = controlledRecoveryReportPath(logsDir, latestCrashReportPath);
  if (target === null) {
    showInfoBox(copy.menuShowLatestReport, copy.recoveryNoReport);
    return;
  }
  try {
    shell.showItemInFolder(target);
  } catch (error) {
    console.error('[dsh-chamber] 诊断报告定位失败：', describeUnknownError(error));
    showInfoBox(
      copy.menuShowLatestReport,
      `${copy.recoveryReportRevealFailed}\n\n${formatStartupRecoveryReportStatus(startupRecoveryCopy(), { kind: 'ready', path: target })}`,
    );
  }
}

/** Help → 打开日志目录（<userData>/logs 受控路径；缺失/打开失败时诚实提示）。 */
function openRecoveryLogsFolder(): void {
  if (recoveryOperation !== null) return;
  const copy = currentShellCopy();
  const dir = logsDirectory(app.getPath('userData'));
  if (!existsSync(dir)) {
    showInfoBox(copy.menuOpenLogsFolder, copy.recoveryLogsUnavailable);
    return;
  }
  const reportFailure = (reason: string): void => {
    console.error('[dsh-chamber] 打开日志目录失败：', reason);
    showInfoBox(copy.menuOpenLogsFolder, copy.recoveryLogsOpenFailed.replace(/%@/gu, reason));
  };
  void shell.openPath(dir).then(
    (error) => { if (error !== '') reportFailure(error); },
    (error: unknown) => { reportFailure(describeUnknownError(error)); },
  );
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
  if (mainWindow === null) destroyPrecreatedMainWindow();
  console.error(`[dsh-chamber] ${input.title}：${input.detail}`);
  shellLog.append(`[shell] 致命启动失败：${input.title}：${input.detail}`);
  if (startupRecoveryShown) return;
  startupRecoveryShown = true;
  // 本地报告（§18 行 1）：完整现场落盘，恢复框只给截断文案 + crash-*.log 路径——
  // 用户不必再猜「日志在哪」，也不必把整段 stderr 抄进截图。
  const crashContext = resolveCrashReportContext({ origin, backendReady, phaseOverride })
  const note = noteFatalReport({
    event: kind === 'already-running' ? 'lock-conflict' : 'startup-failure',
    source: crashContext.source,
    phase: crashContext.phase,
    detail: input.detail,
  });
  latestCrashReportPath = note.crashReportPath ?? latestCrashReportPath;
  presentFatalRecoveryDialog(
    input,
    kind,
    note.crashReportPath === undefined ? { kind: 'unavailable' } : { kind: 'ready', path: note.crashReportPath },
    null,
  );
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
  const addressInUse = isAddressInUseError(input.detail);
  for (;;) {
    const copy = startupRecoveryCopy();
    const plan = planStartupRecovery(copy, kind, {
      canRestart: true,
      canDisablePlugins: true,
      report,
      addressInUse,
    });
    const detail = formatStartupRecoveryDetail(input.detail, copy, {
      report,
      addressInUse,
      showReinstallAdvice: kind !== 'already-running',
      failure,
    });
    let response: number | null = null;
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
      });
    } catch (error) {
      console.error('[dsh-chamber] 启动失败恢复框不可用，按退出处理：', describeUnknownError(error));
    }
    if (response === null) {
      failClosedRecoveryExit();
      return;
    }
    const action = resolveStartupRecoveryAction(plan, response);
    if (action === 'diagnostic-report') {
      showStartupDiagnosticReport(report);
      continue;
    }
    if (action === 'disable-plugins') {
      startLocalProfileRecovery(input, kind, report);
      return;
    }
    startRecoveryAction(action, input, kind, report);
    return;
  }
}

/** 恢复动作单次执行的结果（finished = 已重启/退出在途；cancelled 回恢复框）。 */
type RecoveryActionOutcome =
  | { readonly status: 'finished' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly message: string };

/** 恢复动作单飞运行器：异步任务保护/清理；失败/取消回到同一恢复框（单次呈现门保持不变）。 */
function startRecoveryOperation(
  run: () => Promise<RecoveryActionOutcome>,
  input: { title: string; detail: string },
  kind: StartupFailureKind,
  report: StartupRecoveryReportState,
): void {
  if (recoveryOperation !== null) return;
  shellLog.append(`[shell] 恢复动作开始：${kind}`);
  recoveryOperation = (async () => {
    let outcome: RecoveryActionOutcome;
    try {
      outcome = await run();
    } catch (error) {
      console.error('[dsh-chamber] 恢复动作异常：', describeUnknownError(error));
      shellLog.append(`[shell] 恢复动作异常：${describeUnknownError(error)}`);
      outcome = { status: 'failed', message: currentShellCopy().recoveryProfileFailed };
    }
    shellLog.append(`[shell] 恢复动作结算：${outcome.status}${outcome.status === 'failed' ? `：${outcome.message}` : ''}`);
    recoveryOperation = null;
    if (outcome.status === 'finished' || quitRequested || quitConfirmed) {
      // Recovery is relaunching/exiting or another quit is already confirmed: no replay.
      pendingSignalQuit = false;
      recoverySignalQuitPending = false;
      return;
    }
    presentFatalRecoveryDialog(input, kind, report, outcome.status === 'failed' ? outcome.message : null);
    // P2-1: an ordinary app.quit during recovery has no signal-handler finally hook; replay
    // it here after recovery settles back to the dialog. A concurrent SIGTERM/SIGINT keeps
    // its own pending.finally(app.quit) path, so only replay when no signal is pending.
    if (pendingSignalQuit && !recoverySignalQuitPending) {
      pendingSignalQuit = false;
      app.quit();
    }
    recoverySignalQuitPending = false;
  })();
}

/** 禁用插件恢复入口（复用统一任务保护/清理流）。 */
function startLocalProfileRecovery(
  input: { title: string; detail: string },
  kind: StartupFailureKind,
  report: StartupRecoveryReportState,
): void {
  startRecoveryOperation(performLocalProfileRecovery, input, kind, report);
}

/**
 * 本地插件恢复主路径（对齐 Swift recoverPluginsAndRestart）：任务保护核对/确认 →
 * 停止本地实例并释放 in-process 控制面/宿主与 host-root/state-root 租约 → 调用
 * recoverLocalProfile 离线重置 Web profile（先落备份）→ 成功后 relaunch；失败时
 * 如实返回原因/备份位置（绝不假成功、不静默退出）。
 */
async function performLocalProfileRecovery(): Promise<RecoveryActionOutcome> {
  const copy = () => currentShellCopy();
  const raceGuard = { lateUpdateDetected: false };
  const preparation = await runRecoveryTaskProtection('disable-plugins', copy(), async (reasons) =>
    await confirmRecoveryProfile(copy(), reasons), raceGuard);
  if (raceGuard.lateUpdateDetected || decideRecoveryUpdateGuard({
    action: 'disable-plugins',
    updateDownloadReady: hostAssembly?.quitFacts().updateDownloadReady ?? false,
    updateInstallReady: false,
    retryUsed: true,
  }) === 'block') {
    return { status: 'failed', message: copy().recoveryWaitForUpdate };
  }
  if (preparation.status === 'superseded') return { status: 'finished' };
  if (preparation.status === 'cancelled') return { status: 'cancelled' };
  if (preparation.status === 'failed') return { status: 'failed', message: preparation.message };
  console.log('[dsh-chamber] 本地插件恢复：任务保护已准备（含定时提醒），执行清理链并离线重置 Web profile');
  recoveryCleanupInProgress = true;
  let cleanup: { writerProven: boolean; reproveWriterQuiescence?: () => Promise<boolean> } | null = null;
  try {
    cleanup = await runQuitCleanupChain();
  } finally {
    recoveryCleanupInProgress = false;
  }
  releaseHostRootLease('本地插件恢复');
  if (quitRequested || quitConfirmed) return { status: 'finished' };
  let result;
  try {
    result = await recoverLocalProfile(app.getPath('userData'), builtinDshWorkspace, undefined, {
      flavor: 'desktop',
      writerProven: cleanup?.writerProven === true,
      ...(cleanup?.reproveWriterQuiescence === undefined
        ? {}
        : { reproveWriterQuiescence: cleanup.reproveWriterQuiescence }),
    });
  } catch (error) {
    console.error('[dsh-chamber] 本地插件恢复异常：', describeUnknownError(error));
    return { status: 'failed', message: copy().recoveryProfileFailed };
  }
  if (!result.ok) {
    console.warn(`[dsh-chamber] 本地插件恢复未完成：reason=${result.reason}`);
    return { status: 'failed', message: profileRecoveryFailureMessage(result.reason, copy(), result.backup) };
  }
  console.log(`[dsh-chamber] 本地插件恢复完成：backup=${result.backup ?? '无（无需修改）'}`);
  if (quitRequested || quitConfirmed) return { status: 'finished' };
  if (result.backup !== null) {
    const backupCopy = copy();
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
      });
    } catch (error) {
      console.warn('[dsh-chamber] 本地插件恢复备份提示框失败：', describeUnknownError(error));
    }
  }
  if (quitRequested || quitConfirmed) return { status: 'finished' };
  await relaunchForRecovery(false);
  return { status: 'finished' };
}

/** 恢复腿显式释放 host-root 租约（app.exit 不保证 quit 事件；release 幂等）。 */
function releaseHostRootLease(reason: string): void {
  try {
    hostRootLeaseHandle?.release();
    hostRootLeaseHandle = null;
  } catch (error) {
    console.warn(`[dsh-chamber] host-root 租约释放失败（${reason}，内核兜底）：`, describeUnknownError(error));
  }
}

/** 恢复动作确认框：默认/取消都落安全项（取消）。父窗口仅用可见主窗（隐藏托盘窗不作 parent）。 */
async function confirmRecoveryRestart(copy: ShellStrings, reasons: readonly string[]): Promise<boolean> {
  const detail = `${copy.quitDetailPrefix}${reasons.join(copy.quitDetailJoin)}${copy.quitDetailSuffix}`;
  const options = {
    type: 'warning' as const,
    title: copy.restartButton,
    message: copy.restartButton,
    detail,
    buttons: [copy.restartButton, copy.cancelButton],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  try {
    const { response } = await showVisibleMessageBox(options);
    return response === 0;
  } catch (error) {
    console.error('[dsh-chamber] 恢复重启确认框失败：', describeUnknownError(error));
    return false;
  }
}

async function confirmRecoveryQuit(copy: ShellStrings, reasons: readonly string[]): Promise<boolean> {
  const detail = `${copy.quitDetailPrefix}${reasons.join(copy.quitDetailJoin)}${copy.quitDetailSuffix}`;
  const options = {
    type: 'warning' as const,
    title: copy.quitConfirmTitle,
    message: copy.quitConfirmTitle,
    detail,
    buttons: [copy.quitButton, copy.cancelButton],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  try {
    const { response } = await showVisibleMessageBox(options);
    return response === 0;
  } catch (error) {
    console.error('[dsh-chamber] 恢复退出确认框失败：', describeUnknownError(error));
    return false;
  }
}

async function confirmRecoveryProfile(copy: ShellStrings, reasons: readonly string[]): Promise<boolean> {
  let detail = copy.recoveryConfirmProfile;
  if (reasons.length > 0) {
    detail += '\n\n' + `${copy.quitDetailPrefix}${reasons.join(copy.quitDetailJoin)}${copy.quitDetailSuffix}`;
  }
  const options = {
    type: 'warning' as const,
    title: copy.recoveryDisablePlugins,
    message: copy.recoveryDisablePlugins,
    detail,
    buttons: [copy.recoveryDisablePlugins, copy.cancelButton],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  try {
    const { response } = await showVisibleMessageBox(options);
    return response === 0;
  } catch (error) {
    console.error('[dsh-chamber] 本地插件恢复确认框失败：', describeUnknownError(error));
    return false;
  }
}

/** 统一恢复动作任务保护（main.ts 依赖注入 + electron-free 纯流程）。 */
async function runRecoveryTaskProtection(
  action: RecoveryTaskAction,
  copy: ShellStrings,
  confirm: (reasons: readonly string[], updatePending: boolean) => Promise<boolean>,
  raceGuard?: { lateUpdateDetected: boolean },
): Promise<RecoveryTaskPreparation> {
  const liveUpdatePending = (): boolean => hostAssembly?.quitFacts().updateDownloadReady ?? false;
  return await prepareRecoveryTaskStop({
    action,
    copy,
    updatePending: liveUpdatePending(),
    updateInstallInFlight: updateInstallAuthorizeInFlight || updateInstallAuthorized || updateTasksPrepared,
    quitRequested,
    quitConfirmed,
    confirmingQuit,
    superseded: () => quitConfirmed || systemSessionEnding,
    inspect: async (_action, prepareInstall) => (controlPlane === null ? null : await quitTaskProtection.inspect('quit', prepareInstall)),
    confirm: async (reasons, promptUpdatePending) => {
      const confirmed = await confirm(reasons, promptUpdatePending);
      // Non-exit recovery actions refuse once an update becomes pending while confirming.
      if (confirmed && action !== 'exit' && liveUpdatePending()) {
        if (raceGuard !== undefined) raceGuard.lateUpdateDetected = true;
        return false;
      }
      return confirmed;
    },
    prepare: async token => {
      // Re-sample after inspect/confirm awaits before stopping the host for a recovery action.
      if (action !== 'exit' && liveUpdatePending()) {
        if (raceGuard !== undefined) raceGuard.lateUpdateDetected = true;
        throw new Error('recovery-wait-for-update');
      }
      await quitTaskProtection.prepare(token);
      if (action === 'exit') quitTaskProtection.claimHandoff(token);
    },
    cancel: token => quitTaskProtection.cancel(token),
    log: (message, error) => {
      console.warn(message, error === undefined ? '' : describeUnknownError(error));
    },
  });
}

/**
 * 恢复动作执行：先统一任务保护（inspect('quit', updatePending/true) → 有任务确认 →
 * prepare(token)），通过后才执行退出/重启。退出动作与正常退出共用清理链并显式释放
 * host-root 租约（state-root 由清理链中的 controlPlane.stop 释放），之后才 app.exit(1)；
 * 取消/失败/更新待装拒绝返回恢复框，绝不硬退出。
 */
async function performRecoveryAction(action: StartupRelaunchAction): Promise<RecoveryActionOutcome> {
  const copy = currentShellCopy();
  const confirmAction = async (reasons: readonly string[], updatePending: boolean): Promise<boolean> => {
    if (reasons.length === 0) return true;
    if (action === 'exit') {
      return updatePending ? await confirmUpdateTasks(copy) : await confirmRecoveryQuit(copy, reasons);
    }
    return await confirmRecoveryRestart(copy, reasons);
  };
  const raceGuard = { lateUpdateDetected: false };
  let preparation = await runRecoveryTaskProtection(action, copy, confirmAction, raceGuard);
  if (raceGuard.lateUpdateDetected) return { status: 'failed', message: currentShellCopy().recoveryWaitForUpdate };
  if (preparation.status === 'superseded') return { status: 'finished' };
  if (preparation.status === 'cancelled') return { status: 'cancelled' };
  if (preparation.status === 'failed') return { status: 'failed', message: preparation.message };
  if (quitConfirmed || systemSessionEnding) return { status: 'finished' };
  if (action === 'exit') {
    // Re-sample after the async protection flow: a download may have completed while
    // inspect/confirmation awaited. If updatePending became true without an install token
    // prepared, re-enter protection once; never bypass it with quitConfirmed=true.
    let exitUpdateRetried = false;
    for (;;) {
      const liveUpdatePending = hostAssembly?.quitFacts().updateDownloadReady ?? false;
      const decision = decideRecoveryUpdateGuard({
        action,
        updateDownloadReady: liveUpdatePending,
        updateInstallReady: preparation.updatePending || updateInstallAuthorized || updateTasksPrepared,
        retryUsed: exitUpdateRetried,
      });
      if (decision === 'allow') break;
      if (decision === 'block') return { status: 'failed', message: currentShellCopy().recoveryWaitForUpdate };
      exitUpdateRetried = true;
      raceGuard.lateUpdateDetected = false;
      preparation = await runRecoveryTaskProtection(action, copy, confirmAction, raceGuard);
      if (raceGuard.lateUpdateDetected) return { status: 'failed', message: currentShellCopy().recoveryWaitForUpdate };
      if (preparation.status === 'superseded') return { status: 'finished' };
      if (preparation.status === 'cancelled') return { status: 'cancelled' };
      if (preparation.status === 'failed') return { status: 'failed', message: preparation.message };
      if (quitConfirmed || systemSessionEnding) return { status: 'finished' };
    }
    console.log('[dsh-chamber] 恢复动作：退出（任务保护已通过；执行清理链并释放租约后 exit 1）');
    await runQuitCleanupChain();
    releaseHostRootLease('恢复退出');
    // Re-sample after cleanup too: if an update completed during cleanup, exit via
    // app.quit() so install-on-quit can run instead of app.exit(1).
    const liveUpdatePending = hostAssembly?.quitFacts().updateDownloadReady ?? false;
    if (preparation.updatePending || liveUpdatePending) {
      console.log('[dsh-chamber] 恢复退出：更新已下载待装，走正常 quit 退出链以安装更新（exit 0）');
      quitRequested = true;
      quitConfirmed = true;
      app.quit();
      return { status: 'finished' };
    }
    console.log('[dsh-chamber] 恢复退出清理完成：控制面已停止（state-root 租约释放）、host-root 租约已释放');
    app.exit(1);
    return { status: 'finished' };
  }
  // Restart/safe-mode: re-check after the async preparation before relaunching.
  if (decideRecoveryUpdateGuard({
    action,
    updateDownloadReady: hostAssembly?.quitFacts().updateDownloadReady ?? false,
    updateInstallReady: false,
    retryUsed: true,
  }) === 'block') {
    return { status: 'failed', message: currentShellCopy().recoveryWaitForUpdate };
  }
  const safeMode = action === 'safe-mode-restart';
  console.log(`[dsh-chamber] 恢复动作：${safeMode ? '安全模式重启' : '重启'}——任务保护已通过；先走既有退出清理链（传输层/控制面/本地 dsh），再重启`);
  await relaunchForRecovery(safeMode);
  return { status: 'finished' };
}

function startRecoveryAction(
  action: StartupRelaunchAction,
  input: { title: string; detail: string },
  kind: StartupFailureKind,
  report: StartupRecoveryReportState,
): void {
  startRecoveryOperation(() => performRecoveryAction(action), input, kind, report);
}

/** 恢复框不可用时的 fail-closed 退出：仍先执行清理链并释放 host-root 租约（无对话框可确认）。 */
function failClosedRecoveryExit(): void {
  console.error('[dsh-chamber] 恢复框不可用：按退出 fail-closed（先执行清理链并释放租约）');
  void runQuitCleanupChain().finally(() => {
    releaseHostRootLease('恢复框不可用退出');
    app.exit(1);
  });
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
  if (recoveryRelaunchInProgress) return;
  recoveryRelaunchInProgress = true;
  process.env[SAFE_MODE_ENV] = safeMode ? '1' : '0';
  if (safeMode) {
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
    for (const outcome of backupChamberStateForRecovery({ userDataDir: app.getPath('userData'), stamp })) {
      const suffix = outcome.error === undefined ? '' : `（${outcome.error}）`;
      console.log(`[dsh-chamber] 安全模式备份 ${outcome.id}：${outcome.status}${suffix} → ${outcome.destination}`);
    }
  }
  app.relaunch();
  await runQuitCleanupChain();
  try {
    hostRootLeaseHandle?.release();
    hostRootLeaseHandle = null;
  } catch (error) {
    console.warn('[dsh-chamber] host-root 租约释放失败（重启腿，内核兜底）：', describeUnknownError(error));
  }
  console.log(`[dsh-chamber] 清理完成：控制面已停止、host-root 租约已释放——重启新实例（安全模式=${safeMode}）`);
  app.exit(0);
}

/**
 * 退出清理链（will-quit 主体 + 恢复重启腿共享；单飞：重复调用返回同一份 promise）。
 * 装配侧公共回收腿（dispose：quitting 门 + 事务 abort + transport/插件子进程/在飞
 * 事务并行回收 + 会话清理）与控制面 stop 并行等待（互不依赖，总耗时 = max）；
 * 兜底：清理链挂起则超时强制退出，绝不留下「窗口已关、进程仍在」的半退出态。
 * @returns 清理链 settle 后的 promise。
 */
type QuitCleanupResult = { writerProven: boolean; reproveWriterQuiescence?: () => Promise<boolean> };
function runQuitCleanupChain(): Promise<QuitCleanupResult> {
  if (quitCleanupPromise !== null) return quitCleanupPromise;
  shellLog.append('[shell] 退出清理链开始');
  // D-06: late dialog responses after quit/relaunch must not hide or write the marker.
  backgroundCloseNotice?.dispose();
  backgroundCloseNotice = null;
  const cleanupTimer = setTimeout(() => {
    // 超时强制退出走 app.exit()：quit 事件不触发，autoInstallOnAppQuit 不执行
    // ——退出腿下「已下载」更新会被跳过；「重启并安装」腿不受影响。先显式释放
    // 幂等的 host-root 租约（app.exit 不保证 quit/exit 事件；state-root 由下次接管）。
    releaseHostRootLease('退出清理超时');
    console.error('[dsh-chamber] 退出清理超时，强制退出（可能有子进程残留；退出腿的已下载更新不会安装）');
    shellLog.append('[shell] 退出清理超时，强制退出');
    app.exit(1);
  }, QUIT_CLEANUP_TIMEOUT_MS);
  const cp = controlPlane;
  controlPlane = null;
  const cpExistedBeforeStop = cp !== null;
  const assembly = hostAssembly;
  const guests = browserGuests;
  browserGuests = null;
  endTimedKeepAwake();
  const sharedTextures = sharedTextureRuntime;
  sharedTextureRuntime = null;
  let stopResolved = false;
  const stopLeg = cp === null
    ? Promise.resolve()
    : cp.stop().then(() => {
      stopResolved = true;
    }).catch((err) => {
      console.error('[dsh-chamber] 控制面停止失败：', err);
    });
  quitCleanupPromise = Promise.allSettled([
    disposeForwardService(),
    disposeFileTransfers(),
    assembly === null ? Promise.resolve() : assembly.dispose(),
    stopLeg,
    Promise.resolve().then(() => { guests?.dispose(); }),
    sharedTextures === null ? Promise.resolve() : sharedTextures.dispose(),
  ]).then(() => {
    const stateRoot = stateRootDir(app.getPath('userData'));
    const heldLease = getHeldStateRootLease(stateRoot) !== null;
    const writerScanRan = cp?.writerScanRan;
    const localWritersQuiescent = cp?.localWritersQuiescent === true;
    const writerProven = resolveCleanupWriterProven({
      cpExistedBeforeStop,
      controlPlaneEverCreated,
      stopResolved,
      writerScanRan,
      localWritersQuiescent,
      heldLease,
    });
    let reproveWriterQuiescence: (() => Promise<boolean>) | undefined;
    if (!writerProven && cp !== null && cp.reproveLocalWriters !== undefined) {
      const reprove = cp.reproveLocalWriters;
      const readQuiescent = () => cp.localWritersQuiescent === true;
      reproveWriterQuiescence = async () => {
        try {
          await reprove();
          // The state-root lease is released by step ④ of recoverLocalProfile
          // after its independent reaper verdict; requiring lease release here
          // would make the same-process held-lease reproof path unreachable.
          return readQuiescent();
        } catch {
          return false;
        }
      };
    }
    return {
      writerProven,
      ...(reproveWriterQuiescence === undefined ? {} : { reproveWriterQuiescence }),
    };
  }).finally(() => {
    // Gateway 会话与 pre-expiry 刷新计时器已在 assembly.dispose() 内丢弃；
    // 这里只剩计时器与退出簿记。
    clearTimeout(cleanupTimer);
    willQuitCleanupComplete = true;
    shellLog.append('[shell] 退出清理链完成，进程退出');
    console.log('[dsh-chamber] will-quit 清理完成，进程退出');
  });
  const pending = quitCleanupPromise;
  return pending;
}

function fatalMainError(reason: unknown): void {
  if (fatalExceptionInProgress) {
    try { process.abort(); } catch { /* no further recovery is trustworthy */ }
    return;
  }
  // Claim terminal ownership before any formatting/logging/host call: those
  // boundaries can themselves throw and must not recurse through this path.
  fatalExceptionInProgress = true;
  let detail = 'unknown error';
  // 有界致命描述（含 code/syscall/path/cause）：只进本地报告与 stderr，不进任何外发面。
  try { detail = describeFatalError(reason); } catch { detail = 'unknown error'; }
  // Fail-closed exit is immediate: stop/abort any planned operation-history append before
  // writing the report so it never advertises an auxiliary section that cannot finish (P3).
  operationReportsStopping = true;
  operationReportAbort.abort();
  try {
    const crashContext = resolveCrashReportContext({ origin: 'main-uncaught-exception', backendReady });
    noteFatalReport({ event: 'uncaught-exception', source: crashContext.source, phase: crashContext.phase, detail });
  } catch { /* 报告失败不阻断 fail-closed */ }
  try { console.error('[dsh-chamber] fatal main-process error:', detail); } catch { /* console host boundary */ }
  shellLog.append(`[shell] fatal main-process error：${detail}`);
  releaseHostRootLease('fatal-main-error');
  try {
    app.exit(1);
    return;
  } catch {
    try { process.abort(); } catch { /* process is already terminally inconsistent */ }
  }
}
process.on('uncaughtException', (error) => {
  fatalMainError(error);
});
process.on('unhandledRejection', (reason) => {
  fatalMainError(reason);
});

// 本地崩溃记录（不上传）：Crashpad 落盘到 <userData>/Crashpad，缺它就只剩
// 系统 DiagnosticReports 考古"前端消失/白屏"。uploadToServer=false 时
// submitURL 可省略。
crashReporter.start({
  productName: 'dsh-chamber-electron',
  companyName: 'dsh-chamber',
  uploadToServer: false,
});

// 诊断留痕：GPU/Utility 子进程异常退出（渲染进程由窗口级恢复覆盖）。
app.on('child-process-gone', (_event, details) => {
  if (details.type === 'GPU' || details.type === 'Utility') {
    const summary = `子进程退出：type=${details.type} reason=${details.reason} exitCode=${details.exitCode} name=${details.name ?? ''}`;
    console.error('[dsh-chamber] ' + summary);
    // 同一份报告：GPU/Utility 消失是「白屏/黑屏」的常见根因，现与其它终止原因同报告。
    try {
      noteFatalReport({
        event: 'child-process-gone',
        source: 'main',
        phase: 'running',
        detail: summary,
        extras: ['serviceName=' + (details.serviceName ?? ''), 'reason=' + String(details.reason ?? '')],
        crashReport: false,
      });
    } catch { /* 报告失败不改子进程语义 */ }
  }
});

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgDir, '..', '..');
const desktopManifest = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
  version: string;
  /** Build-sealed update channel (electron-builder.beta.yml extraMetadata): the packaged
   *  artifact states its channel. Absent on stable/dev builds = version suffix / env. */
  dshChamberUpdateChannel?: unknown;
};
const { version } = desktopManifest;

// 应用会话身份（design 25 §3.3.1 / connection-intent.ts）：Swift 壳在 sidecar childEnv
// 组装处生成 UUID 注入 DSH_CHAMBER_APP_SESSION_ID；Electron 主进程就是宿主本体，没有
// sidecar 子进程注入点——同一语义落成「进程启动时解析/生成一次 → 写回 process.env（env
// 名/形状单源 = connection-intent.ts）→ 直接交给 createHostAssembly（运行期读 deps.appSessionId）」。
// 会话 id 非秘密：只在连接意图行内元数据里使用，不进 renderer、不进日志载荷（仅告警非法来源）；
// 托管 dsh 子进程经 control-plane spawn-dsh 的 sanitizeManagedDshEnv 剥掉全部 DSH_CHAMBER_*。
const appSessionResolution = resolveAppSessionId(process.argv.slice(1), process.env);
if (appSessionResolution.rejected !== null) {
  console.error(`[dsh-chamber] 忽略非法的应用会话身份 ${appSessionResolution.rejected === 'flag' ? APP_SESSION_ID_FLAG : APP_SESSION_ID_ENV}（形状 ${APP_SESSION_ID_PATTERN.source}；改用新生成的应用会话身份）`);
}
const appSessionId = appSessionResolution.session ?? randomUUID().toLowerCase();
process.env[APP_SESSION_ID_ENV] = appSessionId;

function resolveBuiltinDshWorkspace(): string | null {
  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'vendor', 'dsh');
    return existsSync(bundled) ? bundled : null;
  }
  // dev 候选顺序由 shell-core 单源提供（<repoRoot>/ref-dsh → <pkgDir>/vendor/dsh）
  // ——Electron-free sidecar 的 dev 回退必须与这里逐字同序（共用同一 helper）。
  return resolveDevBuiltinDshWorkspace(pkgDir);
}

/** 运行时线锚锁文件（F 首选事实源）：随应用发布的 vendor/dsh/pnpm-lock.yaml。
 *  dev 形态指向仓库里的同一份（活动树可能是源码线 ref-dsh，其闭包含 opt-in
 *  段，不能当 F）。 */
function resolvePinnedRuntimeLockfile(): string | null {
  const candidate = app.isPackaged
    ? path.join(process.resourcesPath, 'vendor', 'dsh', 'pnpm-lock.yaml')
    : path.join(pkgDir, 'vendor', 'dsh', 'pnpm-lock.yaml');
  return existsSync(candidate) ? candidate : null;
}

/** userData/keybindings.json 存储（upstream keybindings.ts 的同位文件）：快捷键
 *  偏好非凭证，仍走同一 no-follow/私有权限纪律（0600 + 原子替换），绝不静默读写
 *  一个被替换/多链接的叶子。 */
function createKeybindingsStorage(filePath: string): ShortcutStorage {
  return {
    read: () => {
      try {
        return readPrivateFileNoFollow(filePath, { tightenMode: 0o600 }).value;
      } catch (error) {
        // 缺文件 = 首次运行（upstream readFile ENOENT -> null）；其余错误如实上抛，
        // 由 ShortcutPersistence 结算为 unreadable。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    write: (raw) => {
      ensurePrivateDirectoryNoFollow(path.dirname(filePath), 0o700);
      atomicWritePrivateFileNoFollow(filePath, raw, { mode: 0o600 });
    },
  };
}

/** dshDesktop 推送叶：只投给当前主窗口的存活 webContents，绝不 throw。 */
function pushToMainWindow(channel: string, payload: unknown): boolean {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return false;
  try {
    win.webContents.send(channel, payload);
    return true;
  } catch (error) {
    console.warn('[dsh-chamber] dshDesktop 推送失败：', describeUnknownError(error));
    return false;
  }
}

/**
 * dshDesktop.shortcuts-* 的 main 处理器（rc.2 官方 preload 的 keyboard/shortcut
 * 面）：get/edit 的语义与校验在 DesktopShortcutsBridge（upstream protocol），
 * 此处只做 IPC 接线；trustedIpc 围栏由调用方包装（design 05 §7.4 sender fence
 * 对 dshDesktop 面同样生效）。
 */
function registerDesktopShortcutsIpc(bridge: DesktopShortcutsBridge, trustedIpc: TrustedIpc): void {
  ipcMain.handle(DESKTOP_SHORTCUTS_CHANNELS.GET, trustedIpc((input: unknown) => bridge.get(input)));
  ipcMain.handle(DESKTOP_SHORTCUTS_CHANNELS.EDIT, trustedIpc((input: unknown, revision: unknown) => bridge.edit(input, revision)));
  ipcMain.handle(DESKTOP_SHORTCUTS_CHANNELS.RECORDING, trustedIpc((active: unknown) => {
    const ignore = bridge.recording(active);
    shortcutsRecording = ignore;
    const win = mainWindow;
    if (win !== null && !win.isDestroyed()) win.webContents.setIgnoreMenuShortcuts(ignore);
  }));
  ipcMain.handle(DESKTOP_SHORTCUTS_CHANNELS.CLOSE_WINDOW, trustedIpc((expected: unknown) => {
    const win = mainWindow;
    if (win === null || win.isDestroyed()) return;
    if (bridge.closeWindow(expected, { focused: win.isFocused(), enabled: win.isEnabled() })) win.close();
  }));
}

const builtinDshWorkspace = resolveBuiltinDshWorkspace();
if (builtinDshWorkspace === null) {
  console.warn(
    '[dsh-chamber] 未找到 dsh 工作区（DSH_CHAMBER_DSH_PATH / <repoRoot>/ref-dsh / <pkg>/vendor/dsh 均不可用），连接页将显示错误',
  );
}

let mainWindow: BrowserWindow | null = null;
/** F20：backend 装配期间预建的隐藏主窗槽；由 createMainWindow 接管并附着完整生命周期。 */
const precreatedMainWindow = new PrecreatedWindowSlot<BrowserWindow>();
/** v2 browser download gate is session-scoped; install once even when the window is recreated. */
let browserDownloadGateInstalled = false;
// rc.2 官方 shortcuts 客户端的原生键盘桥（协议来自活动 runtime 树；null = 未接线）。
let shortcutsBridge: DesktopShortcutsBridge | null = null;
let controlPlane: PlaneHandle | null = null;
/** Never-created marker (G-08): distinguishes a plane that never existed from one whose stop failed. */
let controlPlaneEverCreated = false;
// 退出任务事实（design 14 D2）：before-quit 向本地宿主取 activeTasks/scheduledTasks；
// 与 Swift sidecar projectQuitFacts 同一 createLocalTaskProtection 实现。
const quitTaskProtection = createLocalTaskProtection(() => controlPlane);
// 共享宿主装配（与 Swift sidecar 同一份）：whenReady 装配后赋值；
// will-quit/before-quit 经它读退出事实与回收腿。
let hostAssembly: HostAssembly | null = null;
// Electron browser 命名空间载体（design 28；preload-bridge 的 ElectronBrowserGuests）：
// whenReady 构造一次，主窗口创建/重建挂 attachWindow，退出清理链 dispose。
let browserGuests: ElectronBrowserGuests | null = null;
// Windows shared textures (design 23 §3 / F9): created in whenReady before the control plane spawns the host.
let sharedTextureRuntime: SharedTextureRuntime | null = null;
let tray: Tray | null = null;
// D-06: Windows first hide-to-tray one-time confirmation; created in whenReady, disposed by the quit cleanup chain.
let backgroundCloseNotice: DesktopBackgroundNotice | null = null;
// Electron shell language cache (upstream windowsLanguage): read as early as module
// load (upstream main.ts:84) so pre-ready fatal dialogs can use the last confirmed
// language; follows the page's locale-changed (dsh-desktop:locale-changed) IPC.
let shellLanguage: string | null = null;
let shellLocaleCacheInitialized = false;
try {
  const cachedShellLanguage = readShellLocaleCache(app.getPath('userData'));
  if (cachedShellLanguage !== undefined) shellLanguage = cachedShellLanguage;
  shellLocaleCacheInitialized = true;
} catch (error) {
  // app.getPath should be available before ready (upstream does this at module load);
  // if a platform/test build disagrees, whenReady retries once and falls back to locale.
  console.warn('[dsh-chamber] 启动语言缓存预读失败（whenReady 重试）：', describeUnknownError(error));
}
// Windows caption/tray application menu: updater is constructed inside whenReady; this
// focus hook is wired after construction and safely ignored before it exists.
// Session-todo tray snapshot (design 25 §5.10 / F22): bound to the current main-frame
// document generation; rotation invalidates old-document late publishes and clicks.
let sessionTodoDocumentId: string | null = null;
let sessionTodoSnapshot: SessionTodoSnapshotBinding | null = null;
// Editing-key injection (upstream keyboard.ts sendEditingKey): while a caption Edit-menu
// key is dispatched, before-input-event bypasses shortcut interception.
let editingKeyTarget: WebContents | null = null;
// Last applied native-recording menu suppression state (dsh-desktop:shortcuts-recording).
let shortcutsRecording = false;
// Native file save (upstream file-actions.ts / windows-platform file-actions.ts): each
// request is identified by its #dsh-download=<id> fragment and matched in will-download.
interface PendingFileSaveEntry {
  readonly owner: BrowserWindow
  readonly request: FileSaveRequest
  readonly resolve: (result: { status: 'saved'; path: string } | { status: 'cancelled' }) => void
  readonly reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | null
  item: DownloadItem | null
  reserved: string | null
  settled: boolean
  readonly onClosed: () => void
  readonly onNavigate: (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => void
}
const pendingFileSaves = new Map<string, PendingFileSaveEntry>();
// Native file drag (upstream file-drag.ts file-drag-files.ts): temp files, prep aborts and
// per-handle icons live until drag start/release or quit cleanup.
let fileTransferIpcInstalled = false;
let fileDragFiles: DragFiles | null = null;
const fileDragPreparations = new Map<string, AbortController>();
const fileDragIcons = new Map<string, NativeImage>();
// F17: Host-borrowed files keep their verified local identity until startDrag/release;
// release only forgets the borrowed entry (never deletes the Host file).
const borrowedDragFiles = new Map<string, BorrowedDragResource>();
const pendingFileDragOperations = new Set<Promise<unknown>>();
// This document's successfully saved file paths (Swift ArtifactTransfer saved receipts):
// dshDesktop.fileActions.reveal only reveals paths from this whitelist; cleared with the
// document on navigation / window close / renderer crash.
const savedFileReceipts = new Set<string>();
// Update-install task protection state (design 14 D2 / Swift UpdateTaskProtection): an
// explicit restartAndInstall authorization sets authorized+prepared; the before-quit
// autoInstallOnAppQuit leg sets prepared after its own inspect/confirm/prepare. Both let
// the immediate quit re-entry skip duplicate inspection.
let updateTasksPrepared = false;
let updateInstallAuthorized = false;
let updateInstallAuthorizeInFlight = false;
// 当前窗口 URL（控制面 origin）。窗口被关闭后可据此重建——没有它，窗口
// 一旦关闭应用就永久无窗。
let mainWindowUrl: string | null = null;

// 主窗口 'show' 事件订阅面（HostEdges.onMainWindowShown 的装配侧注册点；
// mainWindow===win 身份守卫在 createMainWindow glue）。
const mainWindowShownSubscribers = new Set<() => void>();

// Chamber settings: loaded at startup from <userData>/chamber-settings.json,
// mutated via dsh-chamber:settings-set. The side effects (keep-awake / login
// autostart / close behavior) are applied in the main process — never in any
// instance's dsh home.
let chamberSettings: ChamberSettings = { ...DEFAULT_CHAMBER_SETTINGS };
let keepAwakeBlockerId: number | null = null;
// keep-awake setting intent (Swift keepAwakeRequested): the powerSaveBlocker itself is
// held only while the setting is on AND the main window is visible (Swift reconcileKeepAwake).
let keepAwakeRequested = false;
// Timed keep-awake (Swift TimedKeepAwake / TimedKeepAwakeMenu): an independent 30-minute
// blocker/timer, separate from the setting's keepAwakeBlockerId.
let timedKeepAwakeBlockerId: number | null = null;
let timedKeepAwakeTimer: ReturnType<typeof setTimeout> | null = null;
const TIMED_KEEP_AWAKE_MS = 30 * 60 * 1_000;
// Quit state machine: quitRequested 置位后关窗不再 hide（退出在途）；
// quitConfirmed 表示退出已获确认/豁免；confirmingQuit 是确认对话框单飞闸。
let quitRequested = false;
let quitConfirmed = false;
let confirmingQuit = false;
// SIGTERM/SIGINT or ordinary app.quit received while a quit decision or update-install
// authorization is in flight. Never treated as quitConfirmed: cancel/failure paths replay
// app.quit() through the full before-quit/task-protection/update-authorization chain;
// successful confirm/authorization paths consume it without re-prompting.
let pendingSignalQuit = false;
// Signal-specific marker while recoveryOperation is in flight: its pending.finally(app.quit)
// callback replays the signal, so startRecoveryOperation must not replay it a second time.
let recoverySignalQuitPending = false;
// One-shot guard for a download that completes while before-quit awaits task protection:
// re-enter before-quit once with the fresh updatePending=true path, then refuse instead of looping.
let lateUpdateProtectionRetry = false;
// 系统注销/关机/重启在途（design 14 §D2 / design 25 §5 E9；Swift willPowerOff 豁免同义）：
// Windows 由 BrowserWindow 'session-end' 置位；置位后 before-quit 跳过退出确认
// （只豁免确认框，绝不跳过退出清理链）。
let systemSessionEnding = false;
// 启动失败恢复（C4，design 25 §6 / 计划 §12.10）：单次呈现门 + 重启腿单飞 +
// 退出清理链单飞 promise + host-root 租约句柄（重启/退出腿要在 app.exit() 前显式释放：
// app.exit() 不保证 'quit' 事件，而 host-root 租约的 release() 幂等）。
let startupRecoveryShown = false;
let recoveryRelaunchInProgress = false;
// 本次进程写出的最新 crash-*.log（恢复框「获取诊断报告」/Help 定位用；写失败保持上一次）。
let latestCrashReportPath: string | null = null;
// 本地插件恢复在途（单飞；before-quit 延后、SIGTERM 等它结算，绝不半途终止写入或重复 relaunch）。
let recoveryOperation: Promise<void> | null = null;
// 本地插件恢复的清理链会把 assembly.dispose() 的 markQuitting 触达 quitRequested；
// 该标记只用于清理期间区分“正在拆解”与用户退出，避免恢复失败时被误判为已退出而吞掉恢复框。
let recoveryCleanupInProgress = false;
let quitCleanupPromise: Promise<QuitCleanupResult> | null = null;
// host-root 租约（L2）句柄：普通退出经 app 'quit' 事件释放；恢复重启/退出腿在 app.exit()
// 前必须显式释放（app.exit 不保证 'quit'；release 幂等，避免残留 owner.json 的瞬时假冲突）。
let hostRootLeaseHandle: { release(): void } | null = null;
// Last-resort safety net for forced exits that bypass 'quit' (app.exit); release is idempotent.
process.on('exit', () => {
  releaseHostRootLease('process-exit');
});

// 「重启并安装」在途标志。quitAndInstall 会先关闭全部窗口再退出，
// 而 hide-to-tray 只在 quitRequested 后才放行关窗——若被 hide 吞掉，窗口消失、
// 进程（连同本地 dsh 与隧道）永久留存、更新永不安装。控制器的
// onQuitAndInstallArmed 在调用 quitAndInstall 之前置位（关窗发生在调用内部），
// 原生退出每次到达重新武装，失败/停滞由状态订阅撤回。
let updaterQuitArmed = false;
// 原生更新器退出兜底计时器（见 armNativeUpdaterQuit）。
let updaterQuitFallback: ReturnType<typeof setTimeout> | null = null;

/** 更新退出兜底宽限期：原生 before-quit-for-update 已发出后正常腿应立即退出
 *  （win: setImmediate；mac: 原生终止）；超过 5s（与退出清理上限同量级）仍未
 *  进入退出序列，就由主进程接管退出。 */
const UPDATER_QUIT_FALLBACK_MS = 5_000;

/** 武装「更新退出腿」：期间关窗一律真正关闭，绝不 hide 到托盘。 */
function armUpdaterQuit(): void {
  if (updaterQuitArmed) return;
  updaterQuitArmed = true;
  console.log('[dsh-chamber] 更新重启已武装：更新退出腿的关窗不再隐藏到托盘');
}

/** 撤回武装（重启失败/停滞，或本次调用什么都没武装）：恢复正常关窗语义。 */
function disarmUpdaterQuit(reason: string): void {
  if (updaterQuitFallback !== null) {
    clearTimeout(updaterQuitFallback);
    updaterQuitFallback = null;
  }
  if (!updaterQuitArmed) return;
  updaterQuitArmed = false;
  console.warn(`[dsh-chamber] 更新重启未成立（${reason}），恢复关窗到托盘语义`);
  // 把主窗口拉回来——无窗口常驻绝不能是「更新卡住」的表现形式。
  if (mainWindow === null || mainWindow.isDestroyed()) showMainWindow();
}

/** 原生更新器正在关窗退出（autoUpdater `before-quit-for-update`，在
 *  quitAndInstall 内部、关窗之前发出）。两件事：1) 武装关窗豁免——这次关窗属于
 *  安装退出腿，绝不能被 hide 吞掉；2) 兜底自退——原生更新器腿只关窗、不保证走到
 *  app.quit()，宽限期仍未退出就由主进程走正常清理路径。此刻退出是安全的：该
 *  事件由 Windows 原生更新器（NSIS/BaseUpdater）在 quitAndInstall 流程中发出，退出即安装。 */
function armNativeUpdaterQuit(): void {
  armUpdaterQuit();
  if (updaterQuitFallback !== null) return;
  updaterQuitFallback = setTimeout(() => {
    updaterQuitFallback = null;
    // 三个守卫（退出在途 / 武装已撤回 / 窗口仍在）是纯判定
    // shouldUpdaterQuitTakeOver：原生腿没走到关窗就绝不能无预警把应用拽下去，
    // 那种情况交给 60s 停滞 watchdog 呈现与恢复。
    const windowAlive = mainWindow !== null && !mainWindow.isDestroyed();
    if (!shouldUpdaterQuitTakeOver(quitRequested, updaterQuitArmed, windowAlive)) return;
    console.warn('[dsh-chamber] 原生更新退出腿未完成退出：进程仍在，改由主进程 app.quit()（已 staged 的更新随退出安装）');
    app.quit();
  }, UPDATER_QUIT_FALLBACK_MS);
  updaterQuitFallback.unref?.();
}
// Runtime 生命周期门与退出事实全部归共享装配——本文件不再持有运行时状态。
let willQuitCleanupComplete = false;

/** Remove a reserved/partial download destination only after its download handle closed. */
function cleanupReservedFile(reserved: string | null): void {
  if (reserved === null) return;
  try {
    removeReservedDownloadFile(reserved);
  } catch (error) {
    console.warn('[dsh-chamber] 取消/失败下载的占位文件清理失败：', describeUnknownError(error));
  }
}

/** Drop the per-request listeners/timer/map entry once a file save settles. */
function clearPendingFileSave(requestId: string): void {
  const entry = pendingFileSaves.get(requestId);
  if (entry === undefined) return;
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  pendingFileSaves.delete(requestId);
  entry.owner.removeListener('closed', entry.onClosed);
  if (!entry.owner.isDestroyed()) entry.owner.webContents.removeListener('did-start-navigation', entry.onNavigate);
}

/** Settle one native save request; cleanup only the reserved placeholder on failure/cancel. */
function settlePendingFileSave(
  requestId: string,
  outcome:
    | { status: 'saved'; path: string }
    | { status: 'cancelled' }
    | { status: 'failed'; error: Error },
): void {
  const entry = pendingFileSaves.get(requestId);
  if (entry === undefined || entry.settled) return;
  entry.settled = true;
  clearPendingFileSave(requestId);
  if (outcome.status !== 'saved') {
    try { entry.item?.cancel(); } catch { /* already gone */ }
    // 预留文件绝不在 item.done 前删除：Windows 上 Chromium 仍持有打开句柄，提前
    // 删除会失败/残留。done 回调负责清理；timeout/abort 仍立即结算 promise。
    if (entry.item === null) cleanupReservedFile(entry.reserved);
    if (outcome.status === 'failed') entry.reject(outcome.error);
    else entry.resolve({ status: 'cancelled' });
    return;
  }
  entry.resolve(outcome);
}

function cancelPendingFileSave(requestId: string): void {
  settlePendingFileSave(requestId, { status: 'cancelled' });
}

function failPendingFileSave(requestId: string, error: Error): void {
  settlePendingFileSave(requestId, { status: 'failed', error });
}

/**
 * Combined session will-download gate (upstream file-actions + chamber browser gate):
 * #dsh-download= requests are matched to the pending save entry BEFORE the browser
 * gate (which only allows same-origin blob exports); everything else keeps the v2
 * browser download gate. Returns true when the download was a file-save request.
 */
function handleFileSaveDownload(
  preventDefault: () => void,
  item: DownloadItem,
  contents: WebContents,
): boolean {
  const chain = item.getURLChain();
  const url = chain[0] ?? item.getURL();
  if (!isFileDownloadRequestUrl(url)) return false;
  let requestId = '';
  try {
    requestId = new URL(url).hash.slice(1 + FILE_DOWNLOAD_HASH_PREFIX.length);
  } catch {
    requestId = '';
  }
  const entry = pendingFileSaves.get(requestId);
  if (entry === undefined || entry.settled || contents !== entry.owner.webContents) {
    preventDefault();
    item.cancel();
    return true;
  }
  entry.item = item;
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  try {
    const name = resolveFileSaveDestinationName(entry.request, item.getFilename(), item.getMimeType());
    const downloadsDir = app.getPath('downloads');
    ensureDownloadsDirectory(downloadsDir);
    if (entry.request.mode === 'saveAs') {
      item.setSaveDialogOptions({
        defaultPath: path.join(downloadsDir, name),
        properties: ['showOverwriteConfirmation', 'createDirectory'],
      });
    } else {
      const destination = reserveUniqueDownloadPath(downloadsDir, name);
      entry.reserved = destination;
      item.setSavePath(destination);
    }
  } catch (error) {
    const reservation = entry.reserved;
    if (reservation !== null) item.once('done', () => { cleanupReservedFile(reservation); });
    failPendingFileSave(requestId, error instanceof Error ? error : new Error(describeUnknownError(error)));
    preventDefault();
    return true;
  }
  item.once('done', (_event, state) => {
    if (state === 'completed') {
      if (entry.settled) return;
      const savedPath = item.getSavePath();
      // Record the document's saved receipts for dshDesktop.fileActions.reveal.
      if (savedPath !== '') {
        savedFileReceipts.add(savedPath);
        savedFileReceipts.add(path.resolve(savedPath));
      }
      entry.settled = true;
      clearPendingFileSave(requestId);
      entry.resolve({ status: 'saved', path: savedPath });
      return;
    }
    // 非 completed：下载句柄此时已关闭，安全删除预留占位/残余；timeout/取消可能
    // 已提前结算（entry.settled），仍需完成这里的磁盘清理。
    cleanupReservedFile(entry.reserved);
    entry.reserved = null;
    if (entry.settled) return;
    entry.settled = true;
    clearPendingFileSave(requestId);
    if (state === 'cancelled') entry.resolve({ status: 'cancelled' });
    else entry.reject(new Error('File download interrupted'));
  });
  return true;
}

/** Abort/settle all native file transfers and release the DragFiles temp tree (quit leg). */
async function disposeFileTransfers(): Promise<void> {
  for (const requestId of [...pendingFileSaves.keys()]) cancelPendingFileSave(requestId);
  for (const controller of fileDragPreparations.values()) controller.abort(new Error('File transfer closed'));
  fileDragPreparations.clear();
  if (fileTransferIpcInstalled) {
    fileTransferIpcInstalled = false;
    for (const channel of Object.values(DESKTOP_FILE_CHANNELS)) ipcMain.removeHandler(channel);
  }
  await Promise.allSettled([...pendingFileDragOperations]);
  fileDragIcons.clear();
  borrowedDragFiles.clear();
  const files = fileDragFiles;
  fileDragFiles = null;
  if (files !== null) await files.dispose();
}

/** Swift WebDownloads implicit policy: main-window http(s)/blob anchor/navigation downloads
 *  reach Chromium's default Downloads; other schemes stay rejected. */
function isAllowedMainPageDownloadUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:' || protocol === 'blob:';
  } catch {
    return false;
  }
}

async function showUpdateTasksMessage(detail: string, copy: ShellStrings): Promise<void> {
  const options = {
    type: 'warning' as const,
    title: copy.updateTasksTitle,
    message: copy.updateTasksTitle,
    detail,
    buttons: [copy.aboutOk],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  try {
    await showVisibleMessageBox(options);
  } catch (error) {
    console.error('[dsh-chamber] 更新安装提示框失败：', describeUnknownError(error));
  }
}

async function showUpdateTaskRefusal(error: unknown, copy: ShellStrings): Promise<void> {
  await showUpdateTasksMessage(updateTaskRefusalDetail(updateTaskErrorCode(error), copy), copy);
}

async function confirmUpdateTasks(copy: ShellStrings): Promise<boolean> {
  const options = {
    type: 'warning' as const,
    title: copy.updateTasksTitle,
    message: copy.updateTasksTitle,
    detail: copy.updateTasksConfirm,
    buttons: [copy.updateTasksInstall, copy.updateTasksLater],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  try {
    const { response } = await showVisibleMessageBox(options);
    return response === 0;
  } catch (error) {
    console.error('[dsh-chamber] 更新任务确认框失败：', describeUnknownError(error));
    return false;
  }
}

/** Explicit「重启并安装」authorization hook (updater.authorizeInstall / Swift
 *  UpdateTaskProtection.authorize): inspect('inspect', true) → confirm when active tasks
 *  exist (scheduled reminders are excluded here, matching Swift authorize's default
 *  includingReminders=false) → prepare(token) → allow quitAndInstall; abort releases the
 *  task handoff and the prepared state if the later arming fails. */
async function authorizeUpdateInstall(): Promise<InstallAuthorizationResult> {
  if (recoveryOperation !== null) {
    // A local recovery action is running and owns the shared task-protection handoff:
    // never let an explicit install authorization race its inspect/prepare.
    console.warn('[dsh-chamber] 本地恢复在途，拒绝更新安装授权');
    return { ok: false, error: currentShellCopy().updateTasksUnavailable };
  }
  if (quitConfirmed || confirmingQuit || updateInstallAuthorizeInFlight) {
    return { ok: false, error: 'update-tasks-unavailable' };
  }
  updateInstallAuthorizeInFlight = true;
  const copy = currentShellCopy();
  const concurrentQuit = (): boolean => quitConfirmed || systemSessionEnding;
  let resumeConcurrentQuit = false;
  let authorizationSucceeded = false;
  const signalAbort = (token?: string): boolean => {
    if (!pendingSignalQuit) return false;
    if (token !== undefined) quitTaskProtection.cancel(token);
    resumeConcurrentQuit = true;
    return true;
  };
  try {
    let inspection: { activeTasks: boolean; scheduledTasks: boolean; installToken?: string };
    try {
      inspection = await quitTaskProtection.inspect('inspect', true);
    } catch (error) {
      if (signalAbort()) {
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      if (concurrentQuit()) {
        // SIGTERM/SIGINT/system shutdown arrived while task facts were in flight: abort
        // the install authorization and resume the already-requested quit after finally.
        resumeConcurrentQuit = true;
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      const code = updateTaskErrorCode(error);
      console.warn(`[dsh-chamber] 更新安装任务检查失败（${code}）：`, describeUnknownError(error));
      await showUpdateTaskRefusal(error, copy);
      if (signalAbort()) {
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      if (concurrentQuit()) {
        resumeConcurrentQuit = true;
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      return { ok: false, error: updateTaskRefusalDetail(code, copy) };
    }
    if (concurrentQuit()) {
      if (inspection.installToken !== undefined) quitTaskProtection.cancel(inspection.installToken);
      resumeConcurrentQuit = true;
      return { ok: false, error: copy.updateTasksUnavailable };
    }
    // Swift UpdateTaskProtection.authorize 默认 includingReminders=false：显式
    // 「重启并安装」只检查 activeTasks（host 对 inspect 返回 scheduledTasks:false）；
    // 定时提醒只在 before-quit 的 updatePending 与恢复动作（inspect('quit', true)）参与确认。
    if (inspection.activeTasks) {
      const confirmed = await confirmUpdateTasks(copy);
      if (concurrentQuit()) {
        if (inspection.installToken !== undefined) quitTaskProtection.cancel(inspection.installToken);
        resumeConcurrentQuit = true;
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      if (!confirmed) {
        if (inspection.installToken !== undefined) quitTaskProtection.cancel(inspection.installToken);
        // A paused quit request (SIGTERM/SIGINT or ordinary app.quit) that arrived while
        // the task confirmation was open is replayed in finally after this cancellation.
        if (pendingSignalQuit) resumeConcurrentQuit = true;
        return { ok: false, error: 'update-tasks-cancelled' };
      }
    }
    const token = inspection.installToken;
    if (token === undefined) {
      await showUpdateTaskRefusal(new Error('update-tasks-unavailable'), copy);
      if (signalAbort()) {
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      if (concurrentQuit()) {
        resumeConcurrentQuit = true;
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      return { ok: false, error: copy.updateTasksUnavailable };
    }
    try {
      await quitTaskProtection.prepare(token);
      quitTaskProtection.claimHandoff(token);
    } catch (error) {
      quitTaskProtection.cancel(token);
      if (signalAbort()) {
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      if (concurrentQuit()) {
        resumeConcurrentQuit = true;
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      const code = updateTaskErrorCode(error);
      console.warn(`[dsh-chamber] 安装更新前停止本地任务失败（${code}）：`, describeUnknownError(error));
      await showUpdateTaskRefusal(error, copy);
      if (signalAbort()) {
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      if (concurrentQuit()) {
        resumeConcurrentQuit = true;
        return { ok: false, error: copy.updateTasksUnavailable };
      }
      return { ok: false, error: updateTaskRefusalDetail(code, copy) };
    }
    if (concurrentQuit()) {
      quitTaskProtection.cancel(token);
      resumeConcurrentQuit = true;
      return { ok: false, error: copy.updateTasksUnavailable };
    }
    if (confirmingQuit || recoveryOperation !== null) {
      quitTaskProtection.cancel(token);
      return { ok: false, error: copy.updateTasksUnavailable };
    }
    // P3-1: keep a paused quit request until quitAndInstall is actually armed and the
    // before-quit/quitConfirmed path consumes it. If arming fails/stalls/throws, updater
    // calls abort below; replay then (after updater settles/disarms) through the full chain.
    authorizationSucceeded = true;
    updateInstallAuthorized = true;
    updateTasksPrepared = true;
    return {
      ok: true,
      abort: () => {
        updateInstallAuthorized = false;
        updateTasksPrepared = false;
        quitTaskProtection.cancel(token);
        if (pendingSignalQuit) {
          // Run after the updater's synchronous state regression/disarm so the replay
          // re-enters the full task-protection chain instead of the armed fast path.
          queueMicrotask(() => {
            if (!pendingSignalQuit) return;
            pendingSignalQuit = false;
            if (quitConfirmed || systemSessionEnding) return;
            app.quit();
          });
        }
      },
    };
  } finally {
    updateInstallAuthorizeInFlight = false;
    const signalRetry = resumeConcurrentQuit || (pendingSignalQuit && !authorizationSucceeded);
    if (signalRetry) pendingSignalQuit = false;
    // The concurrent SIGTERM/system-shutdown/paused quit was deferred by before-quit's
    // updateInstallAuthorizeInFlight single-flight guard; retry it now that the flag is clear.
    if (resumeConcurrentQuit) app.quit();
    if (!resumeConcurrentQuit && signalRetry) app.quit();
  }
}

/** Rotate the shell-document generation on a top-level navigation/reload: old preload
 *  document ids then fail publish/click checks until the new document fetches its id. */
function rotateSessionTodoDocument(): void {
  sessionTodoDocumentId = randomUUID();
  if (sessionTodoSnapshot !== null) {
    sessionTodoSnapshot = null;
    refreshTrayMenu();
  }
}

/** Invalidate document-bound session-todo state on renderer crash/window close. */
function invalidateSessionTodoDocument(): void {
  sessionTodoDocumentId = null;
  if (sessionTodoSnapshot !== null) {
    sessionTodoSnapshot = null;
    refreshTrayMenu();
  }
}

/** Refresh the tray menu from the current locale + session-todo snapshot (Swift
 *  SessionTodoStatusMenu / upstream tray.ts): Show Window, optional session-todo section
 *  (title, bounded entries, remaining count), Quit. Tooltip = product name (Swift
 *  MainWindowController.displayName / upstream aboutProduct); diagnostics stay in logs, not
 *  the tooltip. Any failure is loud and leaves the tray usable. */
function refreshTrayMenu(): void {
  if (tray === null) return;
  try {
    const copy = currentShellCopy();
    const items: MenuItemConstructorOptions[] = [
      { label: copy.trayShowWindow, click: () => { showMainWindow(); } },
    ];
    const snapshot = sessionTodoDocumentMatches(sessionTodoSnapshot, sessionTodoDocumentId)
      ? sessionTodoSnapshot!.snapshot
      : null;
    if (snapshot !== null && snapshot.items.length > 0) {
      items.push({ type: 'separator' }, { label: copy.trayTodoTitle, enabled: false });
      for (const item of snapshot.items) {
        items.push({
          label: sessionTodoMenuLabel(item, copy),
          click: () => { openSessionTodoTarget(sessionTodoOpenTarget(item)); },
        });
      }
      if (snapshot.remaining > 0) {
        items.push({
          label: formatShellCopy(copy.trayTodoMore, snapshot.remaining),
          click: () => { showMainWindow(); },
        });
      }
    }
    items.push({ type: 'separator' }, { label: copy.trayQuit, click: () => { app.quit(); } });
    tray.setContextMenu(Menu.buildFromTemplate(items));
  } catch (error) {
    console.warn('[dsh-chamber] 托盘菜单刷新失败：', describeUnknownError(error));
  }
}

/** Push one validated session-todo selection to the live document (Swift openSessionTodo). */
function openSessionTodoTarget(target: SessionTodoOpenTarget): void {
  const win = mainWindow;
  if (win === null || win.isDestroyed() || win.webContents.isDestroyed()) return;
  if (!sessionTodoSelectionAllowed(sessionTodoSnapshot, sessionTodoDocumentId, target)) return;
  win.webContents.send(IPC_CHANNELS.SESSION_TODO_MENU_OPEN, target);
}

/** Tray（上游 tray.ts 的 Electron 对偶）：**Windows 整个运行期常驻**——它是隐藏到
 *  托盘的窗口唯一的恢复入口，同时也是显式退出入口；左键点击恢复主窗口，右键菜单
 *  显示/会话待办/退出。上游在 win32 恒建（dev 资源 = appPath/resources/tray-windows.ico，
 *  打包 = resourcesPath/tray.ico），这里按同一形状接受多尺寸 ICO 候选，并保留既有
 *  resourcesPath/icon.png 兜底；托盘缺失时关闭路径回退「关窗即退」（见 close 决策的
 *  recoveryAvailable），绝不把窗口藏进无入口状态（Electron 仅 Windows）。
 *  Defensive by construction — 任何失败只记 loud 日志并跳过托盘，绝不阻断启动。 */
function maybeCreateTray() {
  if (process.platform !== 'win32') return;
  // 候选：多尺寸 ICO（上游 tray.ts 的 tray-windows.ico / 打包 tray.ico；本仓打包资源
  // 含 icon.ico/icon.png），按显示缩放由 nativeImage 选位图，icon.png 兜底。
  const resourceRoots = app.isPackaged
    ? [process.resourcesPath, path.join(app.getAppPath(), 'resources'), path.join(pkgDir, 'resources')]
    : [path.join(pkgDir, 'resources'), path.join(app.getAppPath(), 'resources')];
  const iconNames = ['tray.ico', 'tray-windows.ico', 'icon.ico', 'icon.png'];
  const candidates = resourceRoots.flatMap(root => iconNames.map(name => path.join(root, name)));
  const iconPath = candidates.find((candidate) => existsSync(candidate));
  if (iconPath === undefined) {
    console.warn(`[dsh-chamber] 未找到托盘图标资源（候选：${candidates.join(', ')}），跳过托盘`);
    return;
  }
  try {
    const image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) throw new Error('icon image is empty');
    tray = new Tray(image);
    // 上游 tray.ts：左键点击直接恢复窗口（Windows 托盘交互）。
    tray.on('click', () => { showMainWindow(); });
    // 原生 chrome 文案走 shell-locale（上游 locale.ts 的等价物）：tray/对话框
    // 由壳自己渲染，页面 i18n 管不到它们；tooltip = 产品名（Swift displayName 对齐）。
    tray.setToolTip(APP_DISPLAY_NAME);
    refreshTrayMenu();
    console.log(`[dsh-chamber] 托盘已创建（icon=${iconPath}）`);
  } catch (error) {
    tray = null;
    console.warn('[dsh-chamber] 托盘创建失败，跳过：', describeUnknownError(error));
  }
}

/** 深链协议注册：`app.isPackaged` 门控——开发态注册会把裸 Electron 注册成
 *  scheme handler，污染系统协议注册表并与打包身份冲突。打包形态用无
 *  relaunch args 形态：argv[1] 可能正是本次冷启动 URL，固化会毒化后续启动；
 *  setAsDefaultProtocolClient 统一兜底（同目标幂等）。失败 loud，绝不打断启动。 */
function registerDeepLinkProtocol(): void {
  const decision = decideDeepLinkProtocolRegistration({ isPackaged: app.isPackaged, platform: process.platform });
  if (decision.action === 'skip') return;
  // Windows packaged registration uses the no-args form (NSIS may also write the same
  // HKCU handler; idempotent).
  const result = attemptDeepLinkProtocolRegistration(() => app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME));
  if (!result.ok) {
    console.error(`[dsh-chamber] 深链协议注册失败：${result.error}`);
  }
}

/** 显示/恢复主窗口；窗口已关闭时按控制面 origin 重建。second-instance /
 *  托盘菜单 / 通知点击共用这条恢复路径——没有重建分支时，窗口一旦关闭
 *  应用就以无窗口状态常驻，点任何入口都毫无反应。 */
function showMainWindow(): boolean {
  if (!canRestoreMainWindow(quitRequested)) return false;
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return true;
  }
  if (mainWindowUrl !== null) {
    createMainWindow(mainWindowUrl, false);
    return true;
  }
  return false;
}

/** Resolve the shell copy from the cached page locale (upstream windowsLanguage) or app locale. */
function currentShellCopy(): ShellStrings {
  return shellStrings(shellLanguage ?? app.getLocale());
}

/** Format the shell copy placeholders (%@ / %d) used by menus and tray entries. */
function formatShellCopy(template: string, ...values: ReadonlyArray<string | number>): string {
  let index = 0;
  return template.replace(/%(?:@|d)/gu, () => String(values[index++] ?? ''));
}

/**
 * keep-awake visibility gate (Swift SwiftEdgeHostLegs reconcileKeepAwake):
 * the setting's powerSaveBlocker is held only while the setting is on AND the main window is
 * visible (not hidden/minimized; Electron has no occlusion API, occluded is always false).
 */
function applyKeepAwakeBlocker(active: boolean): void {
  const current = keepAwakeBlockerId;
  const isActive = current !== null && powerSaveBlocker.isStarted(current);
  if (active) {
    if (!isActive) {
      keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      console.log('[dsh-chamber] keep-awake 断言已持有（setting=on，窗口可见=是）');
    }
    return;
  }
  if (isActive && current !== null) {
    powerSaveBlocker.stop(current);
    keepAwakeBlockerId = null;
    console.log(`[dsh-chamber] keep-awake 断言已释放（setting=${keepAwakeRequested ? 'on' : 'off'}，窗口可见=${keepAwakeWindowVisible() ? '是' : '否'}）`);
  }
}

function keepAwakeWindowVisible(): boolean {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return false;
  return currentShellVisibilityFacts(win).visible;
}

/** Reconcile the setting's blocker after a window visibility change or a setting write. */
function reconcileKeepAwake(): void {
  applyKeepAwakeBlocker(keepAwakeRequested && keepAwakeWindowVisible());
}

/** keep-awake setting intent (Swift updateKeepAwake). */
function setKeepAwakeActive(enabled: boolean): void {
  keepAwakeRequested = enabled;
  reconcileKeepAwake();
}

/** Timed keep-awake (Swift TimedKeepAwake / TimedKeepAwakeMenu): independent 30-minute blocker. */
function timedKeepAwakeActive(): boolean {
  const current = timedKeepAwakeBlockerId;
  return current !== null && powerSaveBlocker.isStarted(current);
}

function endTimedKeepAwake(): void {
  if (timedKeepAwakeTimer !== null) {
    clearTimeout(timedKeepAwakeTimer);
    timedKeepAwakeTimer = null;
  }
  const current = timedKeepAwakeBlockerId;
  if (current !== null) {
    if (powerSaveBlocker.isStarted(current)) powerSaveBlocker.stop(current);
    timedKeepAwakeBlockerId = null;
  }
}

function toggleTimedKeepAwake(): void {
  if (timedKeepAwakeActive() || timedKeepAwakeTimer !== null) {
    endTimedKeepAwake();
    console.log('[dsh-chamber] 临时保持唤醒已结束');
    return;
  }
  try {
    timedKeepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    timedKeepAwakeTimer = setTimeout(() => {
      timedKeepAwakeTimer = null;
      endTimedKeepAwake();
      console.log('[dsh-chamber] 临时保持唤醒 30 分钟到期，已释放');
    }, TIMED_KEEP_AWAKE_MS);
    timedKeepAwakeTimer.unref?.();
    console.log('[dsh-chamber] 临时保持唤醒已开启（30 分钟）');
  } catch (error) {
    endTimedKeepAwake();
    console.warn('[dsh-chamber] 临时保持唤醒开启失败：', describeUnknownError(error));
  }
}

/** Wait for a DevTools open/close transition, bounded; resolves the actual isDevToolsOpened(). */
function waitForDevToolsState(target: WebContents, wantOpen: boolean, timeoutMs = 3_000): Promise<boolean> {
  if (target.isDevToolsOpened() === wantOpen) return Promise.resolve(wantOpen);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const detach = (): void => {
      target.removeListener('devtools-opened', finish);
      target.removeListener('devtools-closed', finish);
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      resolve(target.isDevToolsOpened());
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    if (wantOpen) target.once('devtools-opened', finish);
    else target.once('devtools-closed', finish);
  });
}

/**
 * Debug mode (design 25 ShellDebug / Swift MainWindowController.setInspectable parity):
 * Electron has no runtime isInspectable switch; the honest equivalent is opening/closing
 * the detached DevTools on the trusted shell window and reading back isDevToolsOpened().
 * The return value is the measured fact, never an echo of the requested intent.
 */
async function applyDebugMode(enabled: boolean): Promise<{ inspectable: boolean; apiAvailable: boolean; reason?: string }> {
  const win = mainWindow;
  if (win === null || win.isDestroyed() || win.webContents.isDestroyed()) {
    return { inspectable: false, apiAvailable: true, reason: 'electron-debug-mode-unavailable:no-window' };
  }
  const target = win.webContents;
  try {
    if (enabled) {
      if (!target.isDevToolsOpened()) target.openDevTools({ mode: 'detach' });
      const opened = await waitForDevToolsState(target, true);
      if (!opened) {
        return { inspectable: false, apiAvailable: true, reason: 'electron-debug-mode-unavailable:devtools-open-timeout' };
      }
      return { inspectable: true, apiAvailable: true };
    }
    if (target.isDevToolsOpened()) target.closeDevTools();
    const opened = await waitForDevToolsState(target, false);
    if (opened) {
      return { inspectable: true, apiAvailable: true, reason: 'electron-debug-mode-unavailable:devtools-close-timeout' };
    }
    return { inspectable: false, apiAvailable: true };
  } catch (error) {
    return {
      inspectable: target.isDevToolsOpened(),
      apiAvailable: true,
      reason: `electron-debug-mode-unavailable:${describeUnknownError(error)}`,
    };
  }
}

/**
 * Editing-key injection (upstream keyboard.ts sendEditingKey): caption-menu Edit actions
 * dispatch real key events so the editor's own history handles them (not Chromium's native
 * undo stack). A focused main-window browser guest wins, else main window webContents (never DevTools; upstream keyboard.ts:246-262).
 */
function sendEditingKey(keyCode: string, modifiers: Array<'control'>): void {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return;
  const focusedGuest = browserGuests?.focusedGuestContents() ?? null;
  const target = focusedGuest !== null && !focusedGuest.isDestroyed() ? focusedGuest : win.webContents;
  if (target.isDestroyed()) return;
  target.focus();
  const previous = editingKeyTarget;
  editingKeyTarget = target;
  try {
    target.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    target.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  } catch (error) {
    console.warn('[dsh-chamber] 编辑键注入失败：', describeUnknownError(error));
  } finally {
    editingKeyTarget = previous;
    if (!target.isDestroyed()) target.setIgnoreMenuShortcuts(shortcutsRecording);
  }
}

// --- Windows taskbar overlay badge (design 23 F10; Swift Dock badge parity) -------------
// A tiny 32x32 RGBA PNG (scaleFactor 2 → 16 logical DIP) with a red disc and white
// count text (cap 99+). Pure encoder keeps the main process dependency-free.
const OVERLAY_ICON_SIZE = 32;
const OVERLAY_GLYPHS: Record<string, readonly string[]> = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  '+': ['000', '010', '111', '010', '000'],
};
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xFFFFFFFF;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xFF]! ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function renderOverlayBadgePng(label: string): Buffer {
  const size = OVERLAY_ICON_SIZE;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x + 0.5 - size / 2;
      const dy = y + 0.5 - size / 2;
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (distance > size / 2) continue;
      const coverage = Math.min(1, size / 2 - distance);
      const offset = (y * size + x) * 4;
      pixels[offset] = 229;
      pixels[offset + 1] = 72;
      pixels[offset + 2] = 77;
      pixels[offset + 3] = Math.round(coverage * 255);
    }
  }
  const scale = label.length <= 2 ? 3 : 2;
  const glyphWidth = 3 * scale;
  const glyphHeight = 5 * scale;
  const spacing = scale;
  const textWidth = label.length * glyphWidth + (label.length - 1) * spacing;
  let cursorX = Math.floor((size - textWidth) / 2);
  const cursorY = Math.floor((size - glyphHeight) / 2);
  for (const character of label) {
    const glyph = OVERLAY_GLYPHS[character];
    if (glyph !== undefined) {
      for (let row = 0; row < 5; row += 1) {
        const line = glyph[row] ?? '';
        for (let col = 0; col < 3; col += 1) {
          if (line[col] !== '1') continue;
          for (let sy = 0; sy < scale; sy += 1) {
            for (let sx = 0; sx < scale; sx += 1) {
              const px = cursorX + col * scale + sx;
              const py = cursorY + row * scale + sy;
              if (px < 0 || py < 0 || px >= size || py >= size) continue;
              const offset = (py * size + px) * 4;
              pixels[offset] = 255;
              pixels[offset + 1] = 255;
              pixels[offset + 2] = 255;
              pixels[offset + 3] = 255;
            }
          }
        }
      }
    }
    cursorX += glyphWidth + spacing;
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    Buffer.from(pixels.buffer, pixels.byteOffset + y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const signature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Windows taskbar overlay badge (host-edges electron-edges setBadge win32 hook):
 * count <= 0 clears the overlay; positive counts render the red disc / white count icon.
 * Returns the honest applied result; failures carry a reason and never throw.
 */
function applyTaskbarOverlayBadge(count: number): HostSetBadgeResult {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return { applied: false, reason: 'no main window for the taskbar overlay badge' };
  try {
    if (count <= 0) {
      win.setOverlayIcon(null, '');
      return { applied: true };
    }
    const label = count > 99 ? '99+' : String(count);
    const image = nativeImage.createFromBuffer(renderOverlayBadgePng(label), { scaleFactor: 2 });
    if (image.isEmpty()) return { applied: false, reason: 'taskbar overlay badge image is empty' };
    win.setOverlayIcon(image, String(count));
    return { applied: true };
  } catch (error) {
    return { applied: false, reason: describeUnknownError(error) };
  }
}

/** Windows 打包态身份（AUMID）：字面量单源 = electron-edges.ts 的
 *  WINDOWS_APP_USER_MODEL_ID（通知 AUMID、登录自启 Run 值名与卸载器三处必须同一个
 *  字面量）；省略 `name` 时 Electron 写/读 AUMID，显式钉住既不改写读回语义，
 *  又让卸载器有确定的键名（scripts/nsis-uninstall-cleanup.nsh）。 */

/** 登录自启：仅 Windows setLoginItemSettings（显式钉 AUMID name + 写后回读）；
 *  卸载残留由 NSIS 卸载段清理。失败 loud 返回 {error}，绝不静默假成功。 */
function applyLaunchAtLogin(enabled: boolean): { ok: true } | { ok: false; error: string } {
  try {
    if (process.platform !== 'win32') {
      return { ok: false, error: 'login autostart is only supported on Windows' };
    }
    // Windows 显式钉 `name` = AUMID：与 Electron 默认键名逐字相同（回读不
    // 受影响），从此由本仓单一常量决定，卸载器按同一名字清理。
    app.setLoginItemSettings({ openAtLogin: enabled, name: WINDOWS_APP_USER_MODEL_ID });
    // 写完必须回读——OS 可能静默拒绝；绝不无回读地回 {ok:true}。
    const observed = app.getLoginItemSettings();
    const verdict = verifyLaunchAtLoginReadBack(enabled, observed, process.platform);
    if (!verdict.ok) {
      console.warn(`[dsh-chamber] 登录自启写入后回读不符：${verdict.error}`);
    }
    return verdict;
  } catch (error) {
    return { ok: false, error: describeUnknownError(error) };
  }
}

/** 渲染进程崩溃/卡死恢复（有界自动重载）：60s 窗口内至多重载 3 次，超出即
 *  大声失败（错误框一次，绝不静默白屏）；正常退出不重载。 */
function installRendererRecovery(win: BrowserWindow, fatalOnLoadFailure: boolean): void {
  // 预算/门判定走 shell-core 共享纯函数（Swift RendererRecoveryPolicy/
  // HangWatchdog 同参数），本文件只留计时器与窗口销毁守卫。
  const reloadBudget: RendererReloadBudgetState = { windowStart: 0, count: 0 };
  // 启动首次 loadURL 失败由 loadURL().catch 直接呈现 fatal 恢复框；它自己也会发
  // did-fail-load，这里不抢跑自动重载（避免恢复框与重载竞争）。首次成功加载、
  // reload 启动或重建窗口后，主 frame 失败才进入同一有界重载预算。
  let startupLoadPending = fatalOnLoadFailure;
  // Bounded last main-frame/preload failure context attached when the reload budget
  // is exhausted (successful did-finish-load clears it).
  let rendererFailure: RendererFailureContext = {};
  // 首次加载完成标志：boot（加载数十个插件模块）期间主线程长时间忙碌是合法
  // 的，unresponsive 只在成功加载过之后才触发重载，避免打断正常启动。
  let loadedOnce = false;
  let recoveryGaveUp = false;
  let unresponsiveTimer: NodeJS.Timeout | null = null;
  let crashReloadTimer: NodeJS.Timeout | null = null;
  const frameWatchdog = new RendererFrameWatchdog();
  // The page delivery owner consumes the same strike evidence the shell acts on
  // (schedule stall / input block); the push is transient and re-emitted on every
  // counter change, so a push lost while the renderer was replacing its listener is
  // simply superseded by the next observation.
  frameWatchdog.onChange = observation => {
    if (quitRequested || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(IPC_CHANNELS.RENDERER_STALL_EVIDENCE, {
      scheduleStrikes: observation.scheduleStrikes,
      inputBlockStrikes: observation.inputBlockStrikes,
      at: Date.now(),
    });
  };
  let frameProbeTimer: NodeJS.Timeout | null = null;
  const stopFrameProbe = (): void => {
    if (frameProbeTimer !== null) {
      clearInterval(frameProbeTimer);
      frameProbeTimer = null;
    }
    frameWatchdog.reset();
  };
  let startFrameProbe: () => void = () => {};
  const clearUnresponsiveTimer = (): void => {
    if (unresponsiveTimer === null) return;
    clearTimeout(unresponsiveTimer);
    unresponsiveTimer = null;
  };
  const clearCrashReloadTimer = (): void => {
    if (crashReloadTimer === null) return;
    clearTimeout(crashReloadTimer);
    crashReloadTimer = null;
  };
  const reload = () => {
    if (quitRequested || win.isDestroyed() || recoveryGaveUp) return;
    startupLoadPending = false;
    stopFrameProbe();
    clearUnresponsiveTimer();
    // A crash deferral inside the 500ms teardown window must not stack a second
    // reload and burn a budget slot.
    clearCrashReloadTimer();
    const { allowed, attempt } = noteRendererReload(reloadBudget, Date.now());
    if (allowed) {
      console.warn(`[dsh-chamber] 渲染器异常或无进度，尝试重载 (${attempt}/${RENDERER_RECOVERY_MAX_RELOADS})`);
      win.setTitle('dsh-chamber-electron — 正在恢复');
      win.webContents.reload();
    } else {
      recoveryGaveUp = true;
      console.error('[dsh-chamber] 渲染器反复异常或无进度，停止自动恢复');
      const copy = currentShellCopy();
      const failureContext = formatRendererFailureContext(rendererFailure);
      const detail = failureContext === ''
        ? copy.rendererCrashedMessage
        : `${copy.rendererCrashedMessage}\n\n${failureContext}`;
      const origin: CrashReportOrigin = rendererFailure.preloadFailure !== undefined
        ? 'renderer-preload-failure'
        : rendererFailure.loadFailure !== undefined
          ? 'renderer-load-failure'
          : 'renderer-recovery-exhausted'
      reportFatalStartupFailure({ title: copy.rendererCrashedTitle, detail }, 'startup', origin, 'running');
    }
  };
  win.webContents.on('did-start-loading', () => {
    // Child-frame loads also emit did-start-loading; only a top-level document
    // start may clear the loaded flag / stop the frame probe.
    if (!win.webContents.isLoadingMainFrame()) return;
    loadedOnce = false;
    stopFrameProbe();
    clearUnresponsiveTimer();
    clearCrashReloadTimer();
  });
  win.webContents.on('did-finish-load', () => {
    loadedOnce = true;
    startupLoadPending = false;
    recoveryGaveUp = false;
    rendererFailure = {};
    frameWatchdog.reset();
    win.setTitle('dsh-chamber-electron');
    // ready() can run while late subresources still keep isLoading() true.
    // The first drain then correctly holds; finish is the deterministic replay
    // edge. Guard window identity so an old window cannot drain/reset a newer
    // main window's queues (drains + ready bits live in shell-core —
    // this glue only forwards the lifecycle event of the current main window).
    if (mainWindow === win) {
      onRendererLifecycle('did-finish-load');
    }
    startFrameProbe();
  });
  // 主 frame 致命错误（upstream main.ts did-fail-load / preload-error → reportFatal 的
  // 有界等价）：与 crash/hang/GPU 共用同一 reload 预算；ERR_ABORTED（-3，正常导航
  // 取代）与退出/销毁窗口忽略。预算耗尽后 reload() 弹 fatal 恢复框，不循环。
  win.webContents.on('did-fail-load', (_event, errorCode, description, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (!shouldRecoverMainFrameLoadFailure(errorCode, quitRequested, win.isDestroyed())) return;
    rendererFailure = {
      ...rendererFailure,
      loadFailure: createMainFrameLoadFailure(errorCode, description, validatedURL, isMainFrame),
    };
    if (startupLoadPending) return;
    console.warn(
      `[dsh-chamber] 主 frame 加载失败（${String(errorCode)}: ${description}）${validatedURL === '' ? '' : ' URL=' + validatedURL}——进入有界恢复`,
    );
    reload();
  });
  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    if (quitRequested || win.isDestroyed() || recoveryGaveUp) return;
    const errorText = describeUnknownError(error);
    rendererFailure = {
      ...rendererFailure,
      preloadFailure: createPreloadFailure(preloadPath, errorText),
    };
    console.error('[dsh-chamber] preload 脚本执行失败：', preloadPath, errorText);
    reload();
  });
  // 渲染端 console 证据通道：只收 error 级、只进有界环（64KiB），绝不转发/外发。
  // Electron 43 的 console-message 既有旧式位置参数也有 details 对象，两种都收。
  win.webContents.on('console-message', (...args: unknown[]) => {
    pushConsoleMessage(rendererConsoleRing, args);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    // The document is gone: its session-todo snapshot and saved-file receipts must not
    // outlive the renderer (Swift retires document-scoped state on crash).
    if (mainWindow === win) {
      savedFileReceipts.clear();
      invalidateSessionTodoDocument();
    }
    stopFrameProbe();
    clearUnresponsiveTimer();
    clearCrashReloadTimer();
    // 终止原因进同一份报告（退出码/reason 与 console 同进一份报告）。
    // 报告字段与退出码同源，不依赖控制台留存。
    try {
      noteFatalReport({
        event: 'renderer-gone',
        source: 'renderer',
        phase: 'running',
        detail: '渲染进程终止：reason=' + details.reason + ' exitCode=' + details.exitCode,
        extras: ['reason=' + details.reason, 'exitCode=' + String(details.exitCode)],
        crashReport: shouldWriteRendererGoneCrashReport(details.reason, quitRequested),
      });
    } catch { /* 报告失败不改恢复语义 */ }
    // 用户关窗/退出等正常路径（判定单源 = shouldReloadAfterCrash）。
    if (!shouldReloadAfterCrash(details.reason, quitRequested)) return;
    // 通知就绪标志立即失效：崩溃到 reload 之间没有导航事件，不重置则向死
    // frame 推送丢事件（ready 位复位 + in-flight 重排在 shell-core）。
    if (mainWindow === win) {
      onRendererLifecycle('crashed');
    }
    console.error(
      `[dsh-chamber] 渲染进程退出：reason=${details.reason} exitCode=${details.exitCode}`,
    );
    // 稍候重载，避开崩溃拆除期（立即 reload 会与拆除竞争）。
    crashReloadTimer = setTimeout(() => {
      crashReloadTimer = null;
      reload();
    }, RENDERER_CRASH_RELOAD_DELAY_MS);
  });
  win.webContents.on('unresponsive', () => {
    if (!shouldScheduleHangReload(loadedOnce)) {
      console.warn('[dsh-chamber] 渲染进程无响应（首次加载中，仅记录不重载）');
      return;
    }
    if (unresponsiveTimer !== null) return;
    console.warn('[dsh-chamber] 渲染进程无响应，15s 内未恢复将重载');
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null;
      reload();
    }, RENDERER_HANG_RELOAD_DELAY_MS);
  });
  win.webContents.on('responsive', clearUnresponsiveTimer);
  const frameProbeAllowed = (): boolean => loadedOnce && !quitRequested && !recoveryGaveUp
    && !win.isDestroyed() && !win.webContents.isDestroyed()
    && win.isVisible() && !win.isMinimized() && win.isFocused()
    && !win.webContents.isLoading() && crashReloadTimer === null;
  const resolveFrameProbe = (id: number, result: unknown, failed: boolean, timing: RendererProbeTiming): void => {
    if (!frameProbeAllowed()) { stopFrameProbe(); return; }
    // The page may become hidden between the native visibility check and the
    // JS read. `null` is an explicit suspension, not a failed frame. A stale
    // callback is fenced by its probe id inside suspended().
    if (!failed && result === null) { frameWatchdog.suspended(id); return; }
    let frames: number | undefined;
    let watchdogRtt: number | undefined;
    let slowReturnRtt: number | undefined;
    if (!failed && typeof result === 'object' && result !== null) {
      const payload = result as { frames?: unknown; executedAtMs?: unknown };
      if (typeof payload.frames === 'number' && Number.isSafeInteger(payload.frames)) {
        const sample = timing.sample(
          typeof payload.executedAtMs === 'number' ? payload.executedAtMs : undefined,
        );
        frames = payload.frames;
        watchdogRtt = watchdogRttForSample(sample);
        if (sample.slowReturn) slowReturnRtt = sample.rttMs;
      }
    }
    const action = frames === undefined ? frameWatchdog.failed(id) : frameWatchdog.succeeded(id, frames, watchdogRtt);
    if (slowReturnRtt !== undefined) {
      console.warn(
        `[dsh-chamber] 可见页面探针慢返回：往返 ${slowReturnRtt}ms 超预算，但页面 JS 执行在预算内（不计入输入阻塞 strike）`,
      );
    }
    if (action.kind === 'reload') {
      console.warn('[dsh-chamber] 可见页面 JS/rAF 连续无进度或 JS 线程连续延迟，执行有界重载');
      reload();
    } else if (action.kind === 'input-block') {
      // 主进程 → 渲染器 → 主进程的往返延迟：JS 线程被长任务占住（rAF 可能仍在走）。
      // 单次只作为证据记录并计数；连续超预算才升级重载（同一 strike 上界）。
      console.warn(
        `[dsh-chamber] 可见页面 JS 线程延迟证据：探针往返 ${action.rttMs}ms 超预算 ${RENDERER_INPUT_BLOCK_RTT_MS}ms`,
      );
    }
  };
  // Chromium's unresponsive event sees a blocked main thread. This probe also
  // sees a page that can answer JS while its animation-frame loop is stopped.
  // It runs only while the main window is focused and visible; background frame
  // throttling is expected and cannot count as renderer failure.
  const frameProbeTick = (): void => {
    if (!frameProbeAllowed()) { stopFrameProbe(); return; }
    const action = frameWatchdog.tick(performance.now());
    if (action.kind === 'reload') {
      console.warn('[dsh-chamber] 可见页面 JS 探针连续超时，执行有界重载');
      reload();
    } else if (action.kind === 'probe') {
      const timing = new RendererProbeTiming();
      try {
        void win.webContents.executeJavaScript(RENDERER_FRAME_PROGRESS_TIMED_SCRIPT).then(
          result => resolveFrameProbe(action.id, result, false, timing),
          () => resolveFrameProbe(action.id, undefined, true, timing),
        );
      } catch {
        resolveFrameProbe(action.id, undefined, true, timing);
      }
    }
  };
  // P3-2: only hold the 1s probe interval while the window is visible, focused, loaded
  // and not loading/crashing. Hidden/minimized/blurred windows stop it (and reset the
  // watchdog); show/restore/focus/finish restart it with the same 5s probe cadence.
  startFrameProbe = (): void => {
    if (frameProbeTimer !== null || !frameProbeAllowed()) return;
    frameProbeTimer = setInterval(frameProbeTick, 1_000);
  };
  win.webContents.on('did-stop-loading', () => { startFrameProbe(); });
  win.on('show', () => { startFrameProbe(); });
  win.on('restore', () => { startFrameProbe(); });
  win.on('focus', () => { startFrameProbe(); });
  win.on('hide', () => { stopFrameProbe(); });
  win.on('minimize', () => { stopFrameProbe(); });
  win.on('blur', () => { stopFrameProbe(); });
  // Paint freeze without a renderer stall: a crashed GPU process leaves the
  // window surface frozen while the page keeps scheduling frames. The reload is
  // the only in-shell recovery and stays inside the same bounded reload budget.
  const onChildProcessGone = (
    _event: unknown,
    details: { readonly type: string; readonly reason: string; readonly exitCode: number },
  ): void => {
    if (!shouldReloadAfterChildProcessGone(details.type, details.reason, quitRequested)) return;
    console.warn(
      `[dsh-chamber] GPU 进程退出（reason=${details.reason} exitCode=${details.exitCode}）——画面合成已失效，执行有界重载`,
    );
    reload();
  };
  app.on('child-process-gone', onChildProcessGone);
  win.on('closed', () => {
    app.off('child-process-gone', onChildProcessGone);
    stopFrameProbe();
    clearUnresponsiveTimer();
    clearCrashReloadTimer();
  });
}

/** 非可信导航统一处理（will-navigate / will-redirect 共用，与
 *  setWindowOpenHandler 同款 scheme + 同源白名单）：非 shell 文档导航一律
 *  preventDefault；外链（外部 http(s)/mailto）转交系统默认处理器——否则
 *  mailto:（不带 target，走导航事件）仍是死链。 */
function handleUntrustedNavigation(event: { preventDefault(): void }, url: string, rendererOrigin: string): void {
  if (isTrustedRendererUrl(url, rendererOrigin)) return;
  event.preventDefault();
  if (isExternalLinkUrl(url, rendererOrigin)) {
    openExternally(url);
  }
}

/**
 * 壳窗口可见性事实（design 14 §D1「隐藏窗口不消耗前台算力」/ design 25 §5 E21）：
 * 页面前台相位门（renderer background-phase.ts）与页面注意力门（page-attention.ts）
 * 的宿主事实半边。Swift 壳经 WKWebView evaluateJavaScript 派发同一事件；Windows
 * Electron 主进程经 shellVisibilityScript 派发同一事件（页面不再只剩 document.hasFocus 回退）。
 * 事件名跨语言契约字面量 = renderer SHELL_VISIBILITY_EVENT = Swift
 * MainWindowController.shellVisibilityEventName；detail 形状 = {visible, occluded, active}
 * （renderer normalizeShellVisibilityDetail 逐键解析）。Electron 无 AppKit
 * occlusionState：visible = 窗口在屏且未最小化，occluded 恒 false（隐藏/最小化页面的
 * document.visibilityState 由 Chromium 自身维护），active = 主窗口聚焦（应用失焦 →
 * blur → false）。
 */
const SHELL_VISIBILITY_EVENT = 'dsh-chamber:shell-visibility';

/** 当前窗口的可见性事实；已销毁窗口按不在屏处理（Swift .hidden 同义）。 */
interface ShellVisibilityFacts {
  visible: boolean
  occluded: boolean
  active: boolean
}

function currentShellVisibilityFacts(win: BrowserWindow): ShellVisibilityFacts {
  if (win.isDestroyed()) return { visible: false, occluded: false, active: false };
  try {
    const visible = win.isVisible() && !win.isMinimized();
    return { visible, occluded: false, active: visible && win.isFocused() };
  } catch {
    return { visible: false, occluded: false, active: false };
  }
}

/** 与 Swift MainWindowController.shellVisibilityScript 同形：window 上派发
 *  CustomEvent 并返回同步监听耗时（ms，仅诊断；失败不影响派发结果）。 */
function shellVisibilityScript(facts: ShellVisibilityFacts): string {
  const visible = facts.visible ? 'true' : 'false';
  const occluded = facts.occluded ? 'true' : 'false';
  const active = facts.active ? 'true' : 'false';
  return '(() => { let start; try { start = performance.now() } catch {} '
    + `window.dispatchEvent(new CustomEvent('${SHELL_VISIBILITY_EVENT}', {detail: {visible: ${visible}, occluded: ${occluded}, active: ${active}}})); `
    + 'try { return start == null ? null : Math.round(performance.now() - start) } catch { return null } })()';
}

/** F20：预建/重建主窗共享的 BrowserWindow 构造（隐藏 show:false）。窗口创建与
 *  loadURL/信任/生命周期附着解耦；调用方负责 attach 与 loadURL。 */
function createMainWindowInstance(preloadPath: string): BrowserWindow {
  // 窗口外框与最小尺寸：上游 Windows createWindow 1280×820 / 最小 520×600，且 Swift
  // WindowMetrics 以同一官方外框为 parity 依据（macOS 内容区因 titlebar 28pt 减为
  // 1280×792/520×572；Windows Electron 的 width/height 即外框，故直接取 1280×820/520×600）。
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 520,
    minHeight: 600,
    // 上游 createWindow(show=false) 同形：先隐藏创建，首帧可绘制（ready-to-show）后显示，
    // 避免空底色窗口；控制面/loadURL 就绪顺序不变。
    show: false,
    // Windows：上游形态（官方 desktop main 的 win32 分支逐值）——隐藏系统标题栏，
    // 由 titleBarOverlay 提供 caption 区；页面按 preload 打的 [data-windows-titlebar]
    // 与 --dsh-windows-titlebar-height 布局（无该标记时仍是普通标题栏）。
    // Electron 仅 Windows（macOS/Linux Electron 已移除）；窗口选项即上游 win32 形态：
    // 隐藏系统标题栏 + overlay caption，底色 = chromeFallbackFill()（主题 updated 时由
    // 下方 setBackgroundColor 跟随）。
    titleBarStyle: 'hidden' as const,
    titleBarOverlay: {
      height: WINDOWS_TITLEBAR_HEIGHT,
      color: chromeFallbackFill(),
      symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115',
    },
    backgroundColor: chromeFallbackFill(),
    // 固定窗口标题：官方前端会把当前会话名投影到 document.title，不拦截
    // page-title-updated 则原生标题栏随选中会话变化。
    title: 'dsh-chamber-electron',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      // Keep Electron's renderer sandbox explicit: this window only needs the
      // narrow contextBridge surface, never Electron/Node powers.
      sandbox: true,
      // 官方 createWindow 同形显式化（当前默认即 true，零行为变化）：安全基线保持，
      // 且不复制上游 webviewTag:true（chamber 用每 tab WebContentsView guest）。
      webSecurity: true,
      devTools: true,
      // backgroundThrottling 保持默认：关闭它会让 Electron 永久抑制隐藏态
      // （rAF 仍 120/s、visibilityState 恒 visible），隐藏期 renderer CPU 显著
      // 升高；默认节流下 SSE（网络流）不受影响，唤醒即时重连由 powerMonitor
      // resume 的 IPC 推送驱动，不依赖隐藏期计时器。
    },
  });
  return win;
}

/** Windows 注销/关机/重启由窗口 'session-end' 先到：提前预建的隐藏窗也必须在接管前
 *  置位会话结束豁免并清理首次隐藏提示，避免退出确认框挡住系统登出。幂等按窗登记。 */
const sessionEndGuardedWindows = new WeakSet<BrowserWindow>();
function attachMainWindowSessionEndExemption(win: BrowserWindow): void {
  if (sessionEndGuardedWindows.has(win)) return;
  sessionEndGuardedWindows.add(win);
  win.on('session-end', () => {
    systemSessionEnding = true;
    // P3-1: system logoff/shutdown must not wait behind the D-06 first-hide notice;
    // dispose it so a late dialog response cannot hide the window during session end.
    backgroundCloseNotice?.dispose();
    backgroundCloseNotice = null;
  });
}

/** F20: destroy the pre-adoption hidden shell (no mainWindow binding); safe for startup
 *  failure paths before createMainWindow adopts it. Adopted/active windows are never touched. */
function destroyPrecreatedMainWindow(): void {
  precreatedMainWindow.destroy();
}

/**
 * F20（上游 backend 协调期间提前隐藏建窗）：在 host 装配 await 前仅构造 show:false
 * BrowserWindow，不 loadURL/不显示/mainWindow 未暴露。preload 缺失时跳过（维持既有
 * loud fatal 路径）；完整信任/恢复/键盘/guest/sharedTexture 生命周期由 createMainWindow
 * 在控制面 + /health 预探通过后接管；窗口重建仍走 createMainWindow 新建。
 */
function createHiddenMainWindowShell(): BrowserWindow | null {
  const preloadPath = path.join(pkgDir, 'dist', 'preload.cjs');
  if (!existsSync(preloadPath)) return null;
  const win = createMainWindowInstance(preloadPath);
  precreatedMainWindow.hold(win);
  win.once('closed', () => {
    precreatedMainWindow.forget(win);
  });
  attachMainWindowSessionEndExemption(win);
  logStartupMark('precreate-main-window');
  return win;
}

/** 创建主窗口（单 frame，控制面 origin）。启动期与通知点击/托盘恢复重建共用：
 *  fatalOnLoadFailure=true 时加载失败 = 大声失败 + 退出；重建路径只记录。 */
function createMainWindow(rendererOrigin: string, fatalOnLoadFailure: boolean): BrowserWindow | null {
  // Normalize a possibly-trailing-slash origin: appending unconditionally would
  // produce a `//`-leading path that `new URL('//', base)` rejects and crashes
  // the control plane's request handler.
  const url = `${rendererOrigin.replace(/\/+$/, '')}/`;
  mainWindowUrl = url;
  // 沙箱 preload 只接受 build:preload 的 dist/preload.cjs（纯 CJS）；源码
  // preload.cts 不能作静默回退（沙箱/CJS 下会 SyntaxError）——缺失即 loud 失败。
  const preloadPath = path.join(pkgDir, 'dist', 'preload.cjs');
  if (!existsSync(preloadPath)) {
    // 缺失 = 安装/构建回归，必须 loud：打包态 stderr 不可见，统一走启动失败
    // 对话框 + 退出（与 loadURL 失败同 UX）。预建隐藏窗若存在则先销毁，不留无主窗口。
    destroyPrecreatedMainWindow();
    const message = `preload 构建产物缺失：${preloadPath}（先运行 build:preload）`;
    console.error(`[dsh-chamber] ${message}`);
    reportFatalStartupFailure(
      { title: currentShellCopy().startupFailedTitle, detail: message },
      'startup',
      'renderer-preload-failure',
      'startup',
    );
    return null;
  }
  // F20: backend 装配期间预建的隐藏窗在此接管；预建窗不可用/重建路径则构造同配置新窗。
  // browser guest/sharedTexture 的生命周期仍在这里附着（旧窗口租约先释放）。
  const precreated = precreatedMainWindow.take();
  const win = precreated ?? createMainWindowInstance(preloadPath);
  mainWindow = win;
  // Electron browser guest 载体绑定到当前主窗口（发布时由 whenReady 构造；它自己挂
  // 主文档导航代际与崩溃/关闭回收，旧窗口租约先释放）。
  browserGuests?.attachWindow(win);
  sharedTextureRuntime?.attachWindow(win);
  // 原生编辑上下文菜单（上游 main.ts createWindow context-menu）：可编辑区提供
  // undo/redo/cut/copy/paste/selectAll，只读选区只提供 copy；win32 标签走 shell-locale
  // （Swift NativeText 对齐 zh/en），空 accelerator 抑制 Electron 默认快捷键标签。
  win.webContents.on('context-menu', (_event, params) => {
    const copy = currentShellCopy();
    const localized = (role: string, label: string, enabled: boolean): MenuItemConstructorOptions => ({
      role: role as MenuItemConstructorOptions['role'],
      enabled,
      ...(process.platform === 'win32' ? { label } : {}),
      accelerator: '',
    });
    const items: MenuItemConstructorOptions[] = [];
    if (params.isEditable) {
      items.push(
        localized('undo', copy.menuUndo, params.editFlags.canUndo),
        localized('redo', copy.menuRedo, params.editFlags.canRedo),
        { type: 'separator' },
        localized('cut', copy.menuCut, params.editFlags.canCut),
        localized('copy', copy.menuCopy, params.editFlags.canCopy),
        localized('paste', copy.menuPaste, params.editFlags.canPaste),
        { type: 'separator' },
        localized('selectAll', copy.menuSelectAll, params.editFlags.canSelectAll),
      );
    } else if (params.selectionText.length > 0) {
      items.push(localized('copy', copy.menuCopy, params.editFlags.canCopy));
    }
    if (items.length > 0) Menu.buildFromTemplate(items).popup({ window: win });
  });
  // 上游 createWindow(win32 primary) / enterWorkspace 的主题跟随：nativeTheme 更新时
  // 刷新窗口底色；监听随窗口销毁解除（重建窗口不叠加监听）。
  if (process.platform === 'win32') {
    const updateBackground = (): void => {
      if (win.isDestroyed()) return;
      win.setBackgroundColor(chromeFallbackFill());
      // 主题切换同步 caption 区配色：主页面经私有 windowsAppearance 通道
      //（dsh-desktop:windows-appearance）回传实测调色板；这里的 nativeTheme 跟随作为
      // 尚未收到页面回报/重建窗口时的同值兜底，避免标题栏停留旧主题。
      try {
        win.setTitleBarOverlay({
          color: chromeFallbackFill(),
          symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115',
        });
      } catch { /* 无 overlay 的窗口/平台：保留创建期配色 */ }
    };
    nativeTheme.on('updated', updateBackground);
    win.once('closed', () => { nativeTheme.removeListener('updated', updateBackground); });
    // 上游 main.ts win32：Windows 注销/关机/重启由窗口 'session-end' 先到——置位会话结束
    // 豁免（Swift willPowerOff 同义；否则本地实例在跑时退出确认框会挡住系统登出）。
    // 预建壳已在构造时登记；这里对新建/重建窗口幂等补登记。
    attachMainWindowSessionEndExemption(win);
  }
  // 壳窗口可见性事实派发（design 14 §D1 / design 25 §5 E21；electron-frozen §6 第 4 步
  // 的缺失派发腿）：窗口事件驱动、同值去重、did-finish-load 强制重放（导航重装页面
  // 监听器）、真正关窗前按 Swift willClose 同形强制 hidden。
  let lastShellVisibilityFacts: ShellVisibilityFacts | null = null;
  let shellVisibilityRevision = 0;
  // Swift ShellVisibilityDelivery 的有界重试节拍（秒换算 ms：0.1 / 0.4 / 1.6）：
  // 只有前台事实会重试，且只允许最新 revision 重试（导航重放产生的新 revision 使旧重试作废）。
  const SHELL_VISIBILITY_RETRY_DELAYS_MS = [100, 400, 1_600] as const;
  const dispatchShellVisibility = (
    force = false,
    overrideFacts?: ShellVisibilityFacts,
  ): void => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    const facts = overrideFacts ?? currentShellVisibilityFacts(win);
    const previous = lastShellVisibilityFacts;
    if (!force && previous !== null
      && previous.visible === facts.visible
      && previous.occluded === facts.occluded
      && previous.active === facts.active) return;
    // Swift ShellVisibilityDelivery：只在非 force、已有前次事实、前台且激活的回执上计量
    // 慢返回（>=150ms 记一条诊断；启动/导航重放/被取代的回执不计数）。
    const startedAt = performance.now();
    const measureSlowReturn = !force && previous !== null && facts.active && facts.visible;
    lastShellVisibilityFacts = facts;
    shellVisibilityRevision += 1;
    const ticket = shellVisibilityRevision;
    const attempt = (number: number): void => {
      if (ticket !== shellVisibilityRevision || win.isDestroyed() || win.webContents.isDestroyed()) return;
      void win.webContents.executeJavaScript(shellVisibilityScript(facts)).then((dispatchMs: unknown) => {
        if (ticket !== shellVisibilityRevision || !measureSlowReturn) return;
        const elapsed = performance.now() - startedAt;
        if (elapsed >= 150) {
          const listenerMs = typeof dispatchMs === 'number' ? `${dispatchMs}ms` : 'unknown';
          console.warn(`[dsh-chamber] 前台可见性回执耗时 ${Math.round(elapsed)}ms retries=${number} dispatch=${listenerMs}`);
        }
      }, () => {
        // 页面尚未就绪或正在切换文档：前台事实按 Swift 同款节拍有限重试（共 3 次），
        // 隐藏事实不重试（页面不可见时无需前台相位）；did-finish-load 强制重放兜底。
        if (ticket !== shellVisibilityRevision || !facts.visible || number >= SHELL_VISIBILITY_RETRY_DELAYS_MS.length) return;
        const timer = setTimeout(() => { attempt(number + 1); }, SHELL_VISIBILITY_RETRY_DELAYS_MS[number]);
        timer.unref?.();
      });
    };
    attempt(0);
  };
  win.on('show', () => { dispatchShellVisibility(); });
  win.on('hide', () => { dispatchShellVisibility(); });
  win.on('minimize', () => { dispatchShellVisibility(); });
  win.on('restore', () => { dispatchShellVisibility(); });
  win.on('focus', () => { dispatchShellVisibility(); });
  win.on('blur', () => { dispatchShellVisibility(); });
  // keep-awake visibility gate (Swift reconcileKeepAwake / design 14 D5): the setting's
  // blocker is held only while the main window is visible; hidden/minimized releases it,
  // show/restore re-acquires. Timed keep-awake stays independent.
  win.on('show', () => { reconcileKeepAwake(); });
  win.on('hide', () => { reconcileKeepAwake(); });
  win.on('minimize', () => { reconcileKeepAwake(); });
  win.on('restore', () => { reconcileKeepAwake(); });
  win.on('focus', () => {
    if (mainWindow !== win) return;
    reconcileKeepAwake();
    // Updater focus nudges are owned solely by updater.ts's app-level
    // 'browser-window-focus' listener (one focus source; no duplicate here).
  });
  reconcileKeepAwake();
  // Session-todo snapshot is document-scoped (Swift retireCommittedPage): a main-frame
  // navigation drops it and rebuilds the tray menu before the next document publishes.
  win.webContents.on('did-start-navigation', (navigation) => {
    if (!navigation.isMainFrame || navigation.isSameDocument) return;
    savedFileReceipts.clear();
    rotateSessionTodoDocument();
  });
  win.webContents.on('did-finish-load', () => {
    // 导航/重载后页面监听器重新安装：清同值去重并强制重放当前事实（Swift didFinish replay 同形）。
    lastShellVisibilityFacts = null;
    dispatchShellVisibility(true);
  });
  // 冻结窗口标题：不 preventDefault 则原生标题栏跟随会话切换。
  win.on('page-title-updated', (event) => {
    event.preventDefault();
  });
  // 上游 preload 的 `html[data-fullscreen]` 镜像（vendor apps/desktop/src/
  // preload-platform.ts）：页面只在窗口全屏时把红绿灯那条带让给座位
  // （--dsh-frame-leading-clearance / .leadingSeat / .topStrip 三处规则）。Electron
  // 侧没有 preload 等价面，由 main 用同一 dataset 表达式推送，并在每次装载完成后
  // 重放一次（导航重置 document）——与 Swift 壳 ShellWindowFullscreenMark 同形同拼写。
  const pushFullscreenMark = (fullscreen: boolean): void => {
    const script = fullscreen
      ? "document.documentElement.dataset.fullscreen = 'true'"
      : 'delete document.documentElement.dataset.fullscreen';
    void win.webContents.executeJavaScript(script).catch(() => {
      // 页面尚未就绪或窗口正在销毁：装载重放会补上，绝不因标记失败中断窗口生命周期。
    });
  };
  win.on('enter-full-screen', () => { pushFullscreenMark(true); });
  win.on('leave-full-screen', () => { pushFullscreenMark(false); });
  win.webContents.on('did-finish-load', () => { pushFullscreenMark(win.isFullScreen()); });
  // The preload exposes host-impacting IPC: keep it confined to the exact
  // control-plane document — never open a popup/new WebContents (it would inherit
  // the bridge), cancel cross-origin main-document navigation/redirects, and
  // hand genuinely external http(s)/mailto targets to the OS while always
  // denying the window. Same-origin targets, file:/custom schemes and parse
  // failures stay denied. Browser tabs have their own WebContentsView policy.
  const previewUrl = new URL(HTML_PREVIEW_PATH, rendererOrigin).href;
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalLinkUrl(url, rendererOrigin)) {
      openExternally(url);
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    handleUntrustedNavigation(event, url, rendererOrigin);
  });
  win.webContents.on('will-redirect', (details) => {
    // A preview redirect must never trigger the shell's system browser exit.
    if (!details.isMainFrame) {
      if (!isAllowedBrowserFrameUrl(details.url, previewUrl)) details.preventDefault();
      return;
    }
    handleUntrustedNavigation(details, details.url, rendererOrigin);
  });
  win.webContents.on('will-frame-navigate', (details) => {
    if (!details.isMainFrame && !isAllowedBrowserFrameUrl(details.url, previewUrl)) details.preventDefault();
  });
  // rc.2 原生键盘门（upstream keyboard.ts before-input-event 语义）：只有命中已
  // 接受命令目录的组合才 preventDefault + 投递；其余键保持正常 DOM 交付。
  const shortcuts = shortcutsBridge;
  if (shortcuts !== null) {
    shortcuts.resetInput();
    win.webContents.on('before-input-event', (event, input) => {
      // Caption Edit-menu key injection bypass (upstream keyboard.ts editingInput): the
      // synthetic key must reach the editor's own history, not the shortcut gate.
      if (editingKeyTarget === win.webContents) {
        shortcuts.resetInput();
        win.webContents.setIgnoreMenuShortcuts(true);
        return;
      }
      const focused = win.webContents.focusedFrame;
      const frameName = focused === null ? null
        : focused === win.webContents.mainFrame ? '' : focused.name;
      const decision = shortcuts.handleKeyEvent(desktopKeyEvent(input, frameName, win.isFocused() && win.isEnabled()));
      win.webContents.setIgnoreMenuShortcuts(decision.ignoreMenuShortcuts);
      if (decision.preventDefault) event.preventDefault();
      if (decision.input !== null) win.webContents.send(DESKTOP_SHORTCUTS_CHANNELS.INPUT, decision.input);
    });
    win.webContents.on('blur', () => {
      shortcuts.resetInput();
      win.webContents.setIgnoreMenuShortcuts(false);
    });
    win.on('blur', () => { shortcuts.resetInput(); });
    win.webContents.on('did-start-navigation', (navigation) => {
      // 主 frame 导航（重载/换实例根）重建接受态：旧目录不得继续拦截新文档。
      if (navigation.isMainFrame && !navigation.isSameDocument) shortcuts.clearCatalog();
    });
    win.on('closed', () => { shortcuts.resetInput(); });
  }
  installRendererRecovery(win, fatalOnLoadFailure);
  // 通知点击的重建竞态兜底：点击时窗口若在重建/加载中，打开意图入队，renderer
  // 就绪后统一补发。就绪标志重置点选 did-start-loading（而非 did-finish-load）：
  // finish 可能被慢子资源拖到 ready() 之后，在 finish 重置会把已置位标志
  // clobber 成永久 false；start-loading 必先于页面脚本执行（invoke 恒在其后）。
  // （ready 位复位/requeue/drain 在 shell-core，本 glue 只转发事件。）
  win.webContents.on('did-start-loading', () => {
    if (mainWindow !== win) return;
    // `did-start-loading` also fires for child-frame loads (e.g. the v2 embedded
    // document preview). This vocabulary means "a new top-level document" — ready
    // flags and the forward revoke funnel must not run for iframe navigations,
    // or every remote-loopback attach would revoke its own listener.
    if (!win.webContents.isLoadingMainFrame()) return;
    onRendererLifecycle('did-start-loading');
  });
  win.on('closed', () => {
    if (mainWindow === win) {
      onRendererLifecycle('closed');
      mainWindow = null;
      savedFileReceipts.clear();
      invalidateSessionTodoDocument();
      reconcileKeepAwake();
    }
  });
  // 关窗到托盘：hide-to-tray 且存在恢复入口（Windows Electron 需托盘）且非
  // 退出在途 → hide（不 destroy），控制面/传输层/dsh 继续运行；托盘缺失时回退
  // 关窗即退——绝不允许窗口隐藏后无恢复入口。更新退出腿（updaterQuitArmed）例外：
  // hide 会截断 quitAndInstall 的退出链。
  win.on('close', (event) => {
    const recoveryAvailable = tray !== null;
    // close 决策走纯函数 decideMainWindowClose。hide 分支保持 hide；任何会走到
    // 退出的 close 一律 defer：先 preventDefault，把窗口留到退出决策拍板之后
    // ——窗口先销毁会让取消退出只能重建 = 整页重载；Swift 腿则原地 resume。
    const closeAction = decideMainWindowClose({
      behavior: chamberSettings.windowCloseBehavior,
      recoveryAvailable,
      quitRequested,
      quitConfirmed,
      updateRestartArmed: updaterQuitArmed,
    });
    if (closeAction === 'hide') {
      event.preventDefault();
      if (systemSessionEnding) {
        // P3-1: never hide to tray or show/await the D-06 notice while the OS is ending
        // the session; route through app.quit so the existing systemSessionEnding
        // exemption lets the full cleanup chain run.
        app.quit();
        return;
      }
      const hide = (): void => {
        // The dialog is async: quit/update-teardown/window destruction/session end may
        // have started while it was open; never hide a window after that.
        if (quitRequested || systemSessionEnding || updaterQuitArmed || win.isDestroyed()) return;
        win.hide();
        // Swift orderOut 后显式补发（同值去重）：保证隐藏事实落到页面（hide 事件与 close 合并时不漏）。
        dispatchShellVisibility();
      };
      if (backgroundCloseNotice === null) hide();
      else backgroundCloseNotice.close(hide);
      return;
    }
    if (closeAction === 'defer-quit') {
      // 决策在 before-quit：窗口此刻仍存活；确认后重触发 close 才真正销毁。
      event.preventDefault();
      app.quit();
      return;
    }
    // 真正销毁窗口（退出已确认 / 更新退出腿）：页面即将卸载，按 Swift willClose 强制 hidden。
    dispatchShellVisibility(true, { visible: false, occluded: false, active: false });
  });
  // 无窗口常驻期间的唤醒事件由 core held，窗口恢复可见时一次性补发（补发在
  // shell-core；此处经 mainWindowShownSubscribers 通知订阅面）。
  win.on('show', () => {
    if (mainWindow !== win) return;
    for (const subscriber of mainWindowShownSubscribers) {
      try { subscriber(); } catch (error) {
        try { console.warn(`[dsh-chamber] 主窗口 show 订阅回调失败：${describeUnknownError(error)}`); } catch { /* subscriber boundary must never throw */ }
      }
    }
  });
  // P2-2 官方对齐：隐藏创建的主窗在首个可绘制帧后显示一次；loadURL 仍在控制面就绪后
  // 调用，不提前加载。ready-to-show only 是 one-shot：隐藏到托盘后的 reload/导航不会
  // 把窗口重新弹出；加载失败未就绪时不显示，直接走既有 fatal/恢复框。
  win.once('ready-to-show', () => {
    if (quitRequested || win.isDestroyed() || mainWindow !== win) return;
    if (!startupReadyShownMarked) {
      startupReadyShownMarked = true;
      logStartupMark('ready-to-show');
    }
    if (!win.isVisible()) win.show();
    if (!startupFirstFrameMarked) {
      startupFirstFrameMarked = true;
      logStartupMark('first-frame');
    }
  });
  win.webContents.on('did-finish-load', () => {
    if (startupFirstLoadMarked) return;
    startupFirstLoadMarked = true;
    logStartupMark('did-finish-load');
    logStartupMark('pageReady');
  });
  void win.loadURL(url).catch((loadError) => {
    // Closing/quitting intentionally aborts navigation: not a startup failure.
    if (quitRequested || win.isDestroyed()) return;
    // A bounded recovery reload (e.g. preload-error) supersedes the initial loadURL;
    // Chromium rejects the superseded promise with ERR_ABORTED (-3) — the newer load's
    // own events own the outcome (never report a false startup fatal).
    const loadErrorCode = typeof loadError === 'object' && loadError !== null
      ? loadError as { errno?: unknown; code?: unknown }
      : {};
    if (loadErrorCode.errno === -3 || loadErrorCode.code === 'ERR_ABORTED') return;
    const detail = describeUnknownError(loadError);
    if (fatalOnLoadFailure) {
      reportFatalStartupFailure(
        { title: currentShellCopy().startupFailedTitle, detail: `前端加载失败：\n${detail}` },
        'startup',
        'web-boot-load-failure',
        'startup',
      );
    } else {
      console.error('[dsh-chamber] 重建窗口加载失败：', detail);
    }
  });
  return win;
}

// 单实例（上游 single-instance.ts 的 claimDesktopSingleInstance 同义，内联在入口）：
// Electron app.requestSingleInstanceLock 是进程级单实例仲裁（按 userData 作用域；拿不到锁
// 的第二个实例安静退出），second-instance 只负责恢复窗口 / 把 argv 深链入队。写者身份另由
// 跨平台 L2 租约守卫：host-root 租约 <userData>/owner.json 在 whenReady 取锁、
// state-root 租约在 createControlPlane 构造期自取（恢复动作/退出统一经清理链 controlPlane.stop
// 释放，不因单实例豁免）。macOS Electron 的 O_EXLOCK L1 目录锁（原 chamber-lock.ts）已随其移除；
// Electron 仅 Windows，不取目录锁。
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  // F15 single-writer: only the lock owner opens/rotates <userData>/logs/shell.log; early
  // lines buffered in ShellLog's bounded pending queue flush here in order. whenReady retries.
  try {
    shellLog.configure(app.getPath('userData'));
  } catch {
    /* path unavailable: keep bounded pending; whenReady retries */
  }
  app.on('second-instance', (_event, commandLine) => {
    // Windows 二次启动：无深链 argv → 仅恢复窗口；深链 argv 且 quit 在途 →
    // ignore（不重建窗口）；否则入队并恢复窗口。
    const urls = scanDeepLinkUrls(commandLine);
    if (urls.length === 0) {
      showMainWindow();
      return;
    }
    if (quitRequested) return;
    for (const url of urls) enqueueDeepLink(url);
    showMainWindow();
  });

  // 终止信号转 app.quit() 标准退出链（对齐 Swift installSignalHandlers →
  // NSApp.terminate → applicationShouldTerminate）：不预置 quitRequested/quitConfirmed，
  // 让 before-quit 走完整退出确认/本地任务保护/更新待装 installToken 流程；系统注销/
  // 关机仍由 session-end → systemSessionEnding 单独豁免确认。
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (quitRequested) return;
      shellLog.append(`[shell] 收到退出信号：${signal}`);
      // P2-1: if a quit decision or install authorization is already in flight,
      // before-quit's single-flight guard will preventDefault() this app.quit(); record
      // the signal so that flow re-enters the full chain when it cancels/fails.
      if (confirmingQuit || updateInstallAuthorizeInFlight) pendingSignalQuit = true;
      const pending = recoveryOperation;
      if (pending !== null) {
        // 本地插件恢复在途：等它结算（释放租约/写完备份）再退出，绝不半途杀写或覆盖 relaunch。
        // pendingSignalQuit 让结算后的 before-quit 服务这次信号（而不是丢失）。
        pendingSignalQuit = true;
        recoverySignalQuitPending = true;
        console.log('[dsh-chamber] 收到退出信号：等待本地插件恢复操作结算后退出');
        void pending.finally(() => { app.quit(); });
        return;
      }
      app.quit();
    });
  }

  // 系统注销/关机：Windows 由 BrowserWindow 'session-end' 置位 systemSessionEnding
  // （见 createMainWindow）；只豁免退出确认框，不跳过退出清理链。

  app.on('window-all-closed', () => {
    // Electron 仅 Windows：窗口全部关闭即退出。该路径的窗口在确认前不会被销毁
    // （close 被 defer），取消即原地存活；hide-to-tray 在 close 阶段被拦截，不会走到这里。
    app.quit();
  });

  // 退出确认在 before-quit（窗口关闭前）拦截（design 14 D2 / Swift decideQuit +
  // UpdateTaskProtection）：普通退出在确认开关开启时查任务事实；更新已下载待装时即使
  // 关闭确认开关也先 inspect('quit', true) → 有本地任务则确认 → prepare(token) 后才放行
  // （不再直接豁免）。显式「重启并安装」已由 updater.authorizeInstall 授权并 prepare
  // （prepared/authorized 状态）时直接放行；用户取消/失败 preventDefault 保留窗口。
  // 关键时序：close-to-tray 的 close 处理器靠 quitRequested 区分退出在途 vs 普通关窗，
  // will-quit 要等窗口全关后才触发——在 will-quit 内置位已太晚（close 会先
  // hide+preventDefault 吞掉退出）。before-quit 先置位/拦截：确认后重触发才放行，
  // 取消时窗口从未关闭。async handler 在第一个 await 前同步 preventDefault。
  app.on('before-quit', async (event) => {
    if (quitConfirmed) return; // 已确认/豁免：放行（重入）
    if (systemSessionEnding) {
      // 系统注销/关机/重启：豁免退出确认（Swift willPowerOff / 上游 sessionEnding 同义），
      // 置位后直接放行清理链，绝不把系统登出挡回去。
      quitRequested = true;
      quitConfirmed = true;
      return;
    }
    if (recoveryOperation !== null) {
      // 本地插件恢复在途（已停控制面或正在等任务确认）：quit 请求记入 pending，
      // 由 startRecoveryOperation 在恢复结算回恢复框后重放（信号另有 finally 钩子）。
      pendingSignalQuit = true;
      event.preventDefault();
      return;
    }
    const cp = controlPlane;
    if (cp === null) {
      // 控制面未就绪：无可保护内容，放行；必须同时置位确认位，否则 defer 分支
      // 重入 app.quit() 会与 close 形成自递归（窗口永远关不掉）。
      quitRequested = true;
      quitConfirmed = true;
      return;
    }
    // Single-flight guard: any quit request (SIGTERM/SIGINT or ordinary app.quit)
    // arriving while a decision/authorization is in flight is paused and recorded as
    // pendingSignalQuit; the in-flight flow replays the full before-quit/task/update
    // chain after cancel/failure (never quitConfirmed bypass, never swallowed).
    if (confirmingQuit || updateInstallAuthorizeInFlight) {
      pendingSignalQuit = true;
      event.preventDefault();
      return;
    }
    // This fresh entry services any pending quit (e.g. recovery settled and called
    // app.quit()); consume it now so a later user cancel is final and cannot loop.
    pendingSignalQuit = false;
    const copy = currentShellCopy();
    // Shared replay helper (also used by finalizeAllowQuit's late-update block): reset the
    // single-flight state, consume the paused request, and re-enter the full before-quit
    // chain without setting quitConfirmed/quitRequested.
    const resumeSignalQuit = (): boolean => {
      if (!pendingSignalQuit) return false;
      confirmingQuit = false;
      lateUpdateProtectionRetry = false;
      pendingSignalQuit = false;
      app.quit();
      return true;
    };
    // Final allow decision: resample updateDownloadReady/install-prepared state after
    // every await. A download that completes late must re-enter protection once instead
    // of setting quitConfirmed and installing without inspect/prepare. A second late
    // sample refuses with the update-task dialog instead of looping.
    const finalizeAllowQuit = (reenter: boolean): QuitFinalizationDecision => {
      const decision = finalizeQuitUpdateRace(lateUpdateProtectionRetry, {
        currentUpdateDownloadReady: () => hostAssembly?.quitFacts().updateDownloadReady ?? false,
        currentUpdateInstallReady: () => quitTaskProtection.handoffClaimed && (updateInstallAuthorized || updateTasksPrepared),
        allow: () => {
          lateUpdateProtectionRetry = false;
          pendingSignalQuit = false;
          quitRequested = true;
          quitConfirmed = true;
          if (reenter) app.quit();
        },
        retryProtection: () => {
          // Download finished while inspect/confirmation awaited: do not set quitConfirmed.
          // Reset the single-flight gate and let the fresh before-quit see updatePending=true
          // so it obtains the install token via inspect/prepare.
          event.preventDefault();
          lateUpdateProtectionRetry = true;
          pendingSignalQuit = false;
          confirmingQuit = false;
          app.quit();
        },
        block: () => {
          event.preventDefault();
          lateUpdateProtectionRetry = false;
          confirmingQuit = false;
          if (!quitRequested) showMainWindow();
          // P3-2: a quit request paused during confirmation must not be lost when the late-
          // update resample blocks; replay the full chain (the retried decision owns its own
          // block/refusal display, no loop because pending is consumed).
          if (resumeSignalQuit()) return;
          void showUpdateTaskRefusal(new Error('update-tasks-changed'), copy);
        },
      });
      if (decision !== 'allow') event.preventDefault();
      return decision;
    };
    const quitFacts = hostAssembly?.quitFacts();
    const updatePending = quitFacts?.updateDownloadReady ?? false;
    if (!updatePending && !chamberSettings.quitConfirmation) {
      finalizeAllowQuit(false);
      return;
    }
    if (updatePending && quitTaskProtection.handoffClaimed && (updateInstallAuthorized || updateTasksPrepared || updaterQuitArmed)) {
      // Explicit restartAndInstall already authorized+prepared (updater hook), the updater
      // quit leg is armed, or this quit leg already prepared the handoff: allow quitAndInstall /
      // exit directly without re-running task protection or showing a confirmation.
      finalizeAllowQuit(false);
      return;
    }
    // 任务事实（design 14 D2 / Swift sidecar projectQuitFacts / UpdateTaskProtection）：
    // 向本地宿主取一次有界 activeTasks/scheduledTasks（不是进程存活推断）。先同步
    // preventDefault，await 后才决定；更新待装时必须取 installToken 供 prepare。
    event.preventDefault();
    confirmingQuit = true;
    // Signal-only superseding is handled by resumeSignalQuit() right after every
    // superseded() check: full before-quit retry, never quitConfirmed bypass.
    const superseded = (): boolean => quitConfirmed || systemSessionEnding;
    const resumeSupersededQuit = (): void => {
      // SIGTERM/SIGINT/system shutdown arrived while we were awaiting: stop waiting and
      // let the already-requested quit proceed (its re-entrant before-quit sees quitConfirmed).
      confirmingQuit = false;
      lateUpdateProtectionRetry = false;
      pendingSignalQuit = false;
      quitRequested = true;
      quitConfirmed = true;
      app.quit();
    };
    let activity: { activeTasks: boolean; scheduledTasks: boolean; installToken?: string };
    try {
      activity = await quitTaskProtection.inspect('quit', updatePending);
    } catch (error) {
      if (superseded()) {
        resumeSupersededQuit();
        return;
      }
      if (resumeSignalQuit()) return;
      if (updatePending) {
        // Update pending: unavailable task facts block the install-on-quit leg (Swift
        // decideQuit → refuseQuitForUpdate(.unavailable)); never silently allow.
        console.warn('[dsh-chamber] 更新待装，退出任务事实不可得：', describeUnknownError(error));
        await showUpdateTaskRefusal(error, copy);
        if (superseded()) {
          resumeSupersededQuit();
          return;
        }
        if (resumeSignalQuit()) return;
        confirmingQuit = false;
        lateUpdateProtectionRetry = false;
        if (!quitRequested) showMainWindow();
        return;
      }
      console.warn('[dsh-chamber] 退出任务事实不可得：', describeUnknownError(error));
      try {
        const { response } = await showVisibleMessageBox({
          type: 'warning',
          title: copy.quitUnavailableTitle,
          message: copy.quitUnavailableTitle,
          detail: formatShellCopy(copy.quitUnavailableDetail, 2),
          buttons: [copy.quitWaitButton, copy.quitForceButton],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (superseded()) {
          resumeSupersededQuit();
          return;
        }
        confirmingQuit = false;
        lateUpdateProtectionRetry = false;
        if (response === 1) {
          // Force must still resample updatePending after the dialog await: a download
          // completing late re-enters before-quit protection instead of bypassing it
          // with quitConfirmed=true (F24 same-class race).
          finalizeAllowQuit(true);
        } else {
          if (!quitRequested) showMainWindow();
          // Paused quit request (signal/ordinary) survives Wait and replays the full chain.
          if (resumeSignalQuit()) return;
        }
      } catch (dialogError) {
        if (superseded()) {
          resumeSupersededQuit();
          return;
        }
        confirmingQuit = false;
        lateUpdateProtectionRetry = false;
        console.error('[dsh-chamber] 退出任务不可得提示框失败，取消退出：', dialogError);
        if (!quitRequested) showMainWindow();
        if (resumeSignalQuit()) return;
      }
      return;
    }
    if (superseded()) {
      if (activity.installToken !== undefined) quitTaskProtection.cancel(activity.installToken);
      resumeSupersededQuit();
      return;
    }
    if (updatePending) {
      // Install-on-quit task protection (Swift finishQuit): confirm active/scheduled tasks
      // even when quitConfirmation is off, then prepare(token) before allowing quit.
      if (activity.activeTasks || activity.scheduledTasks) {
        const confirmed = await confirmUpdateTasks(copy);
        if (superseded()) {
          if (activity.installToken !== undefined) quitTaskProtection.cancel(activity.installToken);
          resumeSupersededQuit();
          return;
        }
        if (!confirmed) {
          if (activity.installToken !== undefined) quitTaskProtection.cancel(activity.installToken);
          confirmingQuit = false;
          lateUpdateProtectionRetry = false;
          if (!quitRequested) showMainWindow();
          // Paused quit request survives the task-confirmation cancel and replays full chain.
          if (resumeSignalQuit()) return;
          return;
        }
      }
      const token = activity.installToken;
      if (token === undefined) {
        await showUpdateTaskRefusal(new Error('update-tasks-unavailable'), copy);
        if (superseded()) {
          resumeSupersededQuit();
          return;
        }
        if (resumeSignalQuit()) return;
        confirmingQuit = false;
        lateUpdateProtectionRetry = false;
        if (!quitRequested) showMainWindow();
        return;
      }
      try {
        await quitTaskProtection.prepare(token);
        quitTaskProtection.claimHandoff(token);
      } catch (error) {
        quitTaskProtection.cancel(token);
        if (superseded()) {
          resumeSupersededQuit();
          return;
        }
        if (resumeSignalQuit()) return;
        const code = updateTaskErrorCode(error);
        console.warn(`[dsh-chamber] 退出安装更新前停止本地任务失败（${code}）：`, describeUnknownError(error));
        await showUpdateTaskRefusal(error, copy);
        if (superseded()) {
          resumeSupersededQuit();
          return;
        }
        if (resumeSignalQuit()) return;
        confirmingQuit = false;
        lateUpdateProtectionRetry = false;
        if (!quitRequested) showMainWindow();
        return;
      }
      if (superseded()) {
        quitTaskProtection.cancel(token);
        resumeSupersededQuit();
        return;
      }
      updateTasksPrepared = true;
      confirmingQuit = false;
      finalizeAllowQuit(true);
      return;
    }
    const reasons: string[] = [];
    if (activity.activeTasks) reasons.push(copy.quitActiveTasks);
    if (activity.scheduledTasks) reasons.push(copy.quitScheduledTasks);
    if (reasons.length === 0) {
      // 没有需要确认的本地任务：放行本轮退出（已 preventDefault，需重新触发）；
      // 放行前重新采样 updatePending（await 期间下载可能完成）。
      confirmingQuit = false;
      finalizeAllowQuit(true);
      return;
    }
    // 需确认：在关窗前拦截（任务事实在前，异常不会静默吞掉退出）。
    const detail = `${copy.quitDetailPrefix}${reasons.join(copy.quitDetailJoin)}${copy.quitDetailSuffix}`;
    try {
      const { response } = await showVisibleMessageBox({
        type: 'warning',
        title: copy.quitConfirmTitle,
        message: copy.quitConfirmTitle,
        detail,
        buttons: [copy.quitButton, copy.cancelButton],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (superseded()) {
        resumeSupersededQuit();
        return;
      }
      confirmingQuit = false;
      if (response === 0) {
        // Confirmation succeeded after await: resample updatePending before allowing
        // (allow also consumes any paused quit request: this quit satisfies it).
        finalizeAllowQuit(true);
        return;
      }
      lateUpdateProtectionRetry = false;
      // 取消：quitRequested 保持 false。窗口未先销毁（close 被 defer），这里
      // 原地恢复即可，绝不重建/重载页面（与 Swift 取消分支对偶）；SIGTERM 已
      // 置位退出在途则不恢复——取消对已确认的退出无效力。
      if (!quitRequested) showMainWindow();
      // A paused SIGTERM/SIGINT or ordinary quit request survives cancel: replay the
      // full before-quit chain once (pending flag consumed, so a second cancel ends it).
      if (resumeSignalQuit()) return;
    } catch (error) {
      if (superseded()) {
        resumeSupersededQuit();
        return;
      }
      // showMessageBox 同步/异步失败都必须复位 confirmingQuit，否则后续所有
      // before-quit 都被单飞闸拦死、应用再也退不出。
      confirmingQuit = false;
      lateUpdateProtectionRetry = false;
      console.error('[dsh-chamber] 退出确认对话框失败，取消退出：', error);
      // 与取消同义：本次退出作废，原地恢复存活的窗口。
      if (!quitRequested) showMainWindow();
      if (resumeSignalQuit()) return;
    }
  });

  app.on('will-quit', (event) => {
    // Shutdown: stop advertising operation-history append and abort any in-flight append.
    operationReportsStopping = true;
    operationReportAbort.abort();
    if (willQuitCleanupComplete) return;
    // 真正退出在途（窗口已全部关闭）：close 分支不再 hide；keep-awake / 临时保活停止。
    // 确认/豁免已在 before-quit 完成，这里只剩清理。
    quitRequested = true;
    setKeepAwakeActive(false);
    endTimedKeepAwake();
    // 兜底清除未读徽标（曾有意图才触碰，避免无谓日志）；Windows 任务栏 overlay 清 0 /
    // tray destroy / keep-awake 停止等属宿主生命周期职责，依附 will-quit。
    clearBadgeIntentForQuit(() => {
      applyTaskbarOverlayBadge(0);
    });
    // 立即移除托盘：退出在途不需要恢复入口，残留托盘图标是「退不干净」观感。
    if (tray !== null) {
      try {
        tray.destroy();
      } catch { /* already gone */ }
      tray = null;
    }
    event.preventDefault();
    // 清理链与恢复重启腿共享（单飞 promise）；完成后再 app.quit() 收尾。
    void runQuitCleanupChain().finally(() => {
      app.quit();
    });
  });

  app.whenReady().then(async () => {
    // Last confirmed shell language was already primed at module load; retry once if
    // that early read failed, otherwise fill the OS-locale fallback without re-reading
    // (never overwrite a runtime localeChanged value).
    if (!shellLocaleCacheInitialized) {
      shellLanguage = readShellLocaleCache(app.getPath('userData')) ?? app.getLocale();
      shellLocaleCacheInitialized = true;
    } else if (shellLanguage === null) {
      shellLanguage = app.getLocale();
    }
    // 应用菜单跟随上游 Windows 形状：原生应用菜单仅装隐藏的 toggleDevTools role + F12
    // 快捷键（upstream windowsDevToolsShortcuts），不再整体抑制；可见 Application/Edit
    // caption menubar 由 preload 自绘并经 windowsMenu IPC 弹出。必须在建窗前安装。
    refreshApplicationMenu();
    logStartupMark('when-ready');
    // Page locale-changed IPC updates shellLanguage and the shell language cache.
    // Windows toast identity: native notifications require the AppUserModelID to
    // match the NSIS shortcut, so packaged builds bind Action Center reliably;
    // dev/portable builds stay best-effort.
    // Windows toast 激活器 CLSID（lead 裁决的固定 GUID，单源 = electron-edges.ts）：Electron 44
    // 未设置时每次运行随机生成 CLSID，EnsureShortcut 因此每次重写快捷方式；必须在任何通知/窗口
    // 之前调用（win32-only；NSIS 快捷方式与卸载器对齐同一 AUMID + CLSID）。
    if (process.platform === 'win32') app.setToastActivatorCLSID(WINDOWS_TOAST_ACTIVATOR_CLSID);
    if (process.platform === 'win32') app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
    // 冷启动深链 argv：防御式扫描（非深链零副作用、绝不 throw 打断启动）；
    // 与二次启动 argv 的双触发由 core 的归一化 intent key 去重。
    for (const url of scanDeepLinkUrls(process.argv)) enqueueDeepLink(url);
    // HostEdges 的 Electron 实现：showMainWindow = 通知 click 激活腿；
    // onMainWindowShown = 主窗口 'show' 事件订阅面。
    const edges = createElectronEdges({
      mainWindow: () => mainWindow,
      showMainWindow: () => showMainWindow(),
      onMainWindowShown: subscriber => {
        mainWindowShownSubscribers.add(subscriber);
        return () => { mainWindowShownSubscribers.delete(subscriber); };
      },
      // main.ts 持有 Tray 实例 / keep-awake blocker / 登录项平台分支：以必需 host 钩子
      // 注入，保持状态单一所有者（单 blocker、单 Run 值写入与回读、tray 恢复入口事实）。
      trayAvailable: () => tray !== null,
      setKeepAwake: setKeepAwakeActive,
      setLoginItem: applyLaunchAtLogin,
      // Windows taskbar overlay badge (host-edges electron-edges setBadge win32 delegation).
      setTaskbarOverlayBadge: applyTaskbarOverlayBadge,
    });
    const runtimeBaseDir = app.getPath('userData');
    // F15: configure/retry the bounded shell.log now that the resolved userData path is
    // available (early lines buffered by the module-load attempt flush in order).
    shellLog.configure(runtimeBaseDir);
    shellLog.append(`[shell] 壳日志落盘：${shellLog.isActive() ? (shellLog.path() ?? '未启用（仅 stdout）') : '未启用（仅 stdout）'}`);
    // Retain only the newest crash reports before any startup lease/report handling.
    pruneCrashReportsSync(logsDirectory(runtimeBaseDir));
    if (process.platform === 'win32') {
      backgroundCloseNotice = new DesktopBackgroundNotice({
        markerPath: path.join(runtimeBaseDir, 'background-close-confirmed'),
        copy: () => currentShellCopy(),
        show: options => showVisibleMessageBox(options),
        focus: () => {
          const win = visibleDialogWindow();
          win?.focus();
        },
      });
    }
    // 写者身份仲裁 = Electron 单实例（模块装入时 requestSingleInstanceLock）+ 跨平台 L2
    // host-root/state-root 租约；macOS Electron 的 O_EXLOCK 目录锁已随其移除，Windows
    // Electron 不取 L1 目录锁（Swift 壳用自己的 flock，与本进程不同 userData 进程）。
    // host-root 租约：<userData> 的写者身份，任何 runtime 元数据写入之前取得；失败 loud +
    // 恢复框 + exit 1（与 state-root 租约在 createControlPlane 构造期自取同纪律）。
    let hostRootLease: ReturnType<typeof acquireHostRootLease> | null = null;
    try {
      hostRootLease = acquireHostRootLease(runtimeBaseDir, 'desktop');
      // 恢复重启/退出腿的显式释放句柄（与 quit 事件同一对象；release 幂等）。
      hostRootLeaseHandle = hostRootLease;
    } catch (error) {
      const detail = describeHostRootLeaseFailure(error);
      console.error(`[dsh-chamber] ${detail}`);
      const conflict = isHostRootLeaseConflict(error);
      const copy = currentShellCopy();
      reportFatalStartupFailure(
        { title: conflict ? copy.alreadyRunningTitle : copy.startupFailedTitle, detail },
        conflict ? 'already-running' : 'startup',
        conflict ? 'host-root-lock-conflict' : 'main-startup-exception',
        'startup',
      );
      return;
    }
    // Release ONLY after the async cleanup finishes (releasing in a will-quit
    // listener would let another flavor take the lock while transports and
    // control-plane were still writing <userData>); `quit` fires after the
    // cleanup chain settled.
    app.on('quit', () => {
      // 只在异步清理链 settle 之后释放（释放必须在写入者停止之后；release 幂等）。
      try {
        hostRootLease?.release();
      } catch (error) {
        console.error('[dsh-chamber] host-root 租约释放失败：', error);
      }
    });

    // Chamber settings：启动加载 + 应用副作用（keep-awake / 登录自启 reconcile）；
    // 损坏 loud（*.corrupt 保留），绝不静默假默认。先于 createHostAssembly
    // ——settings 内存 holder 是共享装配的注入依赖。
    const settingsLoad = readSettingsFile(chamberSettingsFilePath(runtimeBaseDir));
    if (settingsLoad.notice !== null) console.error(`[dsh-chamber] ${settingsLoad.notice}`);
    chamberSettings = settingsLoad.settings;
    setKeepAwakeActive(chamberSettings.keepAwake);
    // 损坏文件绝不触碰系统登录项——默认值只回落给内存/UI：文件被保留为
    // *.corrupt 后，下次启动仍判 corrupt 并 skip，绝不因状态衰减成 missing 而
    // 重放默认 false（真正无副本的缺失文件仍 replay 默认 false）。
    {
      const loginItemDecision = launchAtLoginReconcileDecision(settingsLoad.state, chamberSettings.launchAtLogin);
      if (loginItemDecision.action === 'skip') {
        console.warn('[dsh-chamber] chamber settings 损坏——本次启动不改动系统登录项（S-41）');
      } else {
        const loginItemResult = applyLaunchAtLogin(loginItemDecision.enabled);
        if (!loginItemResult.ok) {
          console.warn(`[dsh-chamber] 登录自启 reconcile 失败：${loginItemResult.error}`);
        }
      }
    }

    // Update controller: silent startup check + 6h interval; autoDownload=false —
    // checking never downloads (the download starts only on the user's「更新」
    // click), install is deferred to quit (autoInstallOnAppQuit, no mid-session
    // interruption), and the explicit restart goes through the normal before-quit/
    // will-quit cleanup. The state projection is non-secret (versions / channel /
    // release URL / short error text) and no failure blocks startup.
    const updater = createUpdateController({
      version,
      // 通道封签（design 11 §4）：打包清单里的构建期事实优先；dev/stable 无键 = 版本后缀 + env。
      sealedChannel: normalizeSealedChannel(desktopManifest.dshChamberUpdateChannel),
      logger: {
        log: (...args) => console.log('[updater]', ...args),
        warn: (...args) => console.warn('[updater]', ...args),
        error: (...args) => console.error('[updater]', ...args),
      },
      // 更新退出腿的关窗豁免：控制器恰好在调用 quitAndInstall 之前同步回调；
      // 关窗一旦被 hide 吞掉，安装+重启链就地中断。只在真正武装的路径上触发，
      // 失败/停滞由状态订阅撤回。
      onQuitAndInstallArmed: armUpdaterQuit,
      // 原生更新器开始关窗退出：关窗豁免 + 兜底自退。
      onNativeUpdaterQuitting: armNativeUpdaterQuit,
      // 显式「重启并安装」的任务保护（design 14 D2 / Swift UpdateTaskProtection）：
      // inspect → 有本地任务则确认 → prepare(token)；取消/失败不 arm quitAndInstall。
      authorizeInstall: authorizeUpdateInstall,
      // Windows 任务栏注意力：seam 只在 win32 驱动当前主窗（无窗/已销毁静默）。
      // 每次调用实时读 mainWindow——窗口可能在检查期间重建/关闭。
      flashFrame: (on) => flashUpdateAttentionWindow(on, { window: mainWindow }),
      // 上游 parent.isFocused() 检查的宿主半边：窗口已聚焦时控制器只消费该版本的提醒闩锁、
      // 不打扰（无窗/已销毁 = 未聚焦）。
      isWindowFocused: () => mainWindow !== null && !mainWindow.isDestroyed() && mainWindow.isFocused(),
    });
    // F15: record meaningful updater phase/arming transitions in shell.log (non-secret state).
    let lastShellLoggedUpdate = '';
    updater.subscribe((state) => {
      const summary = `phase=${state.phase}${state.latestVersion === null ? '' : ` version=${state.latestVersion}`}${state.downloadPercent === null ? '' : ` percent=${Math.floor(state.downloadPercent)}`}${state.installBlockedReason === null ? '' : ` blocked=${state.installBlockedReason}`}${state.restartFailureText === undefined ? '' : ` restartFailure=${state.restartFailureText}`}`;
      if (summary === lastShellLoggedUpdate) return;
      lastShellLoggedUpdate = summary;
      shellLog.append(`[shell] 更新状态：${summary}`);
    });
    // Credential mirrors (gateway-secrets.json schemaVersion 3 + ssh-passwords.json, both 0600
    // atomic writes): ONE shell adapter, safeStorage-encrypted when the OS keychain answers
    // (Keychain / DPAPI / libsecret). Never logged, never returned to/prefilled in the renderer;
    // legacy files without a credential-domain binding stay unbound evidence until re-entry.
    // Passed UNCONDITIONALLY so an unavailable keychain is an explicit per-store policy decision:
    // gateway keeps its documented 0600 plaintext fallback, while a NEW SSH password is refused
    // (legacy plaintext stays readable) instead of silently written in the clear. On Windows an
    // unavailable DPAPI keeps the gateway store memory-only (0600 cannot be expressed there).
    const credentialCrypto: SshCredentialCryptoAdapter = {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain: string) => safeStorage.encryptString(plain).toString('base64'),
      decrypt: (blob: string) => safeStorage.decryptString(Buffer.from(blob, 'base64')),
    };
    // Host package sources for the remote seed: packaged builds carry copies
    // under dist/; dev reads the same source dirs the local control-plane seed uses.
    const moduleASourceDir = app.isPackaged
      ? path.join(pkgDir, 'dist', 'host-graph-package')
      : path.join(repoRoot, 'packages', 'dsh-chamber-seed-client-graph');
    const gitWorktreeHostSourceDir = app.isPackaged
      ? path.join(pkgDir, 'dist', 'host-git-worktree-package')
      : path.join(repoRoot, 'packages', 'dsh-chamber-seed-git-worktree');
    const archiveCleanupHostSourceDir = app.isPackaged
      ? path.join(pkgDir, 'dist', 'host-archive-cleanup-package')
      : path.join(repoRoot, 'packages', 'dsh-chamber-seed-archive-cleanup');
    // Per-package SOURCE DIRS are desktop-specific (packaged vs repo); insert
    // id/name come from the control-plane registry, so a registry rename can
    // never drift from the seed list. This ONE map feeds the remote ssh seed
    // list and the gateway sync upload.
    const chamberHostSourceDirs: Record<string, string> = {
      [CLIENT_GRAPH_PACKAGE_NAME]: moduleASourceDir,
      [GIT_WORKTREE_PACKAGE_NAME]: gitWorktreeHostSourceDir,
      [ARCHIVE_CLEANUP_PACKAGE_NAME]: archiveCleanupHostSourceDir,
      // Registry rows marked `localOnly` are deliberately ABSENT: this map feeds
      // the two REMOTE consumers, and a local-shape-only domain must never reach
      // another machine (its dir is passed to the control plane separately).
    };
    // pnpm 入口解析：候选集/顺序/选择算法的唯一实现在 pnpm-launcher
    // ——packaged 走 <resourcesPath>/pnpm/...，dev 走 <pkgDir>/node_modules/pnpm/...；
    // 全缺失时保留安装形状（安装路径上的 loud 失败语义不变）。
    const pnpmEntryCandidates = bundledPnpmEntryCandidates({
      platform: process.platform,
      moduleDir: pkgDir,
      resourcesPath: app.isPackaged ? process.resourcesPath : null,
    });
    const pnpmEntry = firstExistingPnpmEntry(pnpmEntryCandidates, existsSync) ?? pnpmEntryCandidates[0];

    // F20: 按上游在 backend 协调期间提前创建隐藏主窗（show:false，尚未 loadURL/显示）；
    // 完整信任/恢复/键盘/guest 生命周期仍在控制面 + /health 预探通过后由 createMainWindow
    // 接管。preload 缺失时此处跳过，维持既有 loud fatal 路径与恢复框。
    createHiddenMainWindowShell();

    // —— 共享宿主装配（与 Swift sidecar 同一实现；本文件只保留宿主 edge 接线
    // 与差异注入）——装配顺序与 sidecar 同一权威：registry/凭据 → transportManager
    // → seed 目标闭包 → gateway 会话 refresh → 订阅 → runtime 启动事务宿主。
    const assembly = await createHostAssembly({
      logTag: '[dsh-chamber]',
      userDataDir: runtimeBaseDir,
      shellVersion: version,
      // 应用会话身份（design 25 §3.3.1）：与 Swift 壳 childEnv 注入同一 UUID 语义——
      // 每次进程装配一个值，崩溃/重试复用，完全退出重开换新；连接意图只认本会话。
      appSessionId,
      builtinDshWorkspace,
      edges: {
        rendererPush: (channel, payload) => {
          if (channel === IPC_CHANNELS['SSH_INSTANCES_CHANGED']) browserGuests?.applySourceRetirement(payload);
          return edges.rendererPush(channel, payload);
        },
        mainWindowAlive: () => mainWindow !== null && !mainWindow.isDestroyed(),
        retireNotificationsForSources: retiredSourceIds => edges.retireNotificationsForSources(retiredSourceIds),
        // 原生确认对话框腿：委派 electron-edges.showMessage（与 main 对话框共享
        // visibleDialogParent 判定：可见主窗作 parent，隐藏托盘/最小化/无可见窗
        // parentless，不再抛 unavailable 把安全确认吞掉）。edges 在本调用点前定义。
        showNativeMessage: opts => edges.showMessage(opts),
      },
      settings: {
        current: () => chamberSettings,
        commit: next => { chamberSettings = next; },
      },
      setKeepAwake: enabled => setKeepAwakeActive(enabled),
      setLoginItem: enabled => applyLaunchAtLogin(enabled),
      // 调试模式（design 25 ShellDebug 对齐）：运行时 openDevTools/closeDevTools + 实测
      // isDevToolsOpened 回读；无窗/超时走诚实失败 reason（绝不回声意图）。
      setDebugMode: enabled => applyDebugMode(enabled),
      isQuitting: () => quitRequested,
      markQuitting: () => { if (!recoveryCleanupInProgress) quitRequested = true; },
      hostFacts: { flavor: 'electron', trayPresent: () => tray !== null },
      credentialCrypto,
      hostPackageSourceDirs: chamberHostSourceDirs,
      pnpmEntry,
      updateController: updater,
      disarmUpdaterQuit: reason => disarmUpdaterQuit(reason),
      // 退出确认豁免：更新已下载待装，或显式重启授权/武装后的 installing 腿，且无安装阻塞 → 不弹确认。
      updateQuitExempt: () => {
        const state = updater.state();
        if (state.installBlockedReason !== null) return false;
        // G-04: explicit restartAndInstall keeps phase='installing' while authorized/armed;
        // only a fully authorized/prepared/armed installing phase is exempt, never a
        // stalled/unauthorized installing phase, and downloaded stays the auto-install fact.
        if (state.phase === 'downloaded') return true;
        return state.phase === 'installing'
          && (updateInstallAuthorized || updateTasksPrepared || updaterQuitArmed);
      },
      pinnedRuntimeLockfilePath: () => resolvePinnedRuntimeLockfile(),
    });
    hostAssembly = assembly;
    logStartupMark('host-assembly');

    // Windows shared textures (design 23 §3 / F9): create the presenter before the control
    // plane can spawn the managed host; the ingress addon loads on the first Host query.
    sharedTextureRuntime = createSharedTextureRuntime(() => mainWindow ?? undefined);
    const sharedTextureConnection = sharedTextureRuntime.localConnectionOptions;

    // Local host recovery diagnostics observer (shared shape with the Swift sidecar):
    // records bounded plugin-operation history and saves structured startup evidence as a
    // crash report without a recovery dialog. The single local-plugin-operations.json store
    // is reused; observer + crash-report append are main-safe (wire-free closure).
    const localRecovery = createLocalRecoveryDiagnostics(
      runtimeBaseDir,
      (failure: LocalHostFailure) => {
        try {
          const crashContext = resolveCrashReportContext({
            origin: 'host-startup-failure',
            backendReady: failure.phase === 'running',
            phaseOverride: failure.phase,
          });
          const evidence = formatRecoveryEvidenceForHostFailure(failure, {
            startupLogsDirectory: path.join(stateRootDir(runtimeBaseDir), 'dsh-home', 'logs'),
            nowMs: Date.now(),
          });
          noteFatalReport({
            event: 'local-host-failure',
            source: crashContext.source,
            phase: crashContext.phase,
            detail: 'local host ' + failure.state,
            extras: ['state=' + failure.state, 'historyIncomplete=' + String(failure.historyIncomplete)],
            hostDiagnostic: evidence,
          });
        } catch (error) {
          console.warn('[dsh-chamber] 本地宿主诊断报告写入失败：', describeUnknownError(error));
        }
      },
      { logTag: '[dsh-chamber]' },
    );

    try {
      const controlPlanePort = await resolveControlPlanePort();
      const portSourceLabel = process.env.DSH_CHAMBER_CP_PORT
        ? 'DSH_CHAMBER_CP_PORT 固定覆盖'
        : process.env.DSH_CHAMBER_ELECTRON_DEV === '1'
          ? 'dev 自动退避（17520 起，首个空闲端口）'
          : '打包默认';
      console.log(`[dsh-chamber] 控制面端口：${controlPlanePort}（${portSourceLabel}${controlPlanePort === 0 ? '；0 = 系统临时分配' : ''}）`);
      // 本地 dsh 起始端口（缺省 17510，spawn 逐次 +1）。env 覆盖用于 dev/验收实例与
      // 在跑安装并存（否则 17510..17514 的 connection_busy 让 dev 实例永远起不来）。
      const dshPortBase = resolveDshPortBase();
      console.log(`[dsh-chamber] 本地 dsh 端口基址：${dshPortBase === undefined ? '默认 17510' : `${dshPortBase}（DSH_CHAMBER_DSH_PORT_BASE 覆盖）`}`);
      // C4 安全模式（design 25 §6 / 计划 §12.5）：env 不落盘，只影响本次进程；
      // 一行声明生效面，并显式传给控制面（选项优先于 env，两个读点不分叉）。
      const safeModeActive = isSafeModeEnabled(process.env);
      if (safeModeActive) {
        console.log(`[dsh-chamber] 安全模式生效（${SAFE_MODE_ENV}=1）：跳过 chamber 宿主包 seeding 与 extra rows 装载；下次普通启动自动恢复`);
      }
      // Dock/Finder 启动只继承 launchd 环境：登录 shell 读一次，全部托管宿主共用
      // （rc.2 对齐，design 02 §3.1 姊妹项）。读取在入口发起、首个宿主 spawn 前才
      // await（上游同序）：窗口与控制面构造不被探测阻塞；失败或非法 timeout env
      // 只告警并回退继承环境；will-quit 终止仍在跑的探测进程组。
      const loginShellAbort = new AbortController();
      app.on('will-quit', () => { loginShellAbort.abort() });
      const loginShellEnvironment = startLoginShellEnvironment(
        message => { console.warn(`[dsh-chamber] ${message}`); },
        { signal: loginShellAbort.signal },
      );
      // Early start only (prefetch/perf overlap); every host spawn resolves the provider
      // afresh so a failed early read retries instead of being cached for the lifetime.
      void loginShellEnvironment;
      controlPlane = createControlPlane({
        remoteAccountLogin: true,
        port: controlPlanePort,
        ...(dshPortBase === undefined ? {} : { dshPortBase }),
        stateDir: stateRootDir(app.getPath('userData')),
        // 宿主 PATH 无 pnpm 时供给随包 launcher（design 02 §3.1）；与 sidecar-entry 同参。
        pnpmEntry,
        // 托管宿主继承登录 shell 环境：每次 spawn 重新解析 provider（成功缓存/失败重试）。
        hostEnv: createLoginShellHostEnv(
          message => { console.warn(`[dsh-chamber] ${message}`); },
          { signal: loginShellAbort.signal },
        ),
        localConnectionOptions: {
          ...sharedTextureConnection,
          observeHostSpawn: child => {
            sharedTextureConnection.observeHostSpawn(child);
            localRecovery.observeHostSpawn(child);
          },
        },
        // 租约记录的诊断 flavor（冲突方读到「desktop」而不是笼统的 control-plane）。
        stateWriter: 'desktop',
        // 本地 dsh spawn 门 = 共享装配的 localSpawnGates（与 Swift sidecar 同一语义）。
        getDshWorkspacePath: () => assembly.localSpawnGates.getDshWorkspacePath(),
        canStartLocal: () => quitTaskProtection.canStartLocal(() => assembly.localSpawnGates.canStartLocal()),
        // A privileged activation may spawn a candidate while public starts remain
        // blocked; keep its HTTP/WS and ready projection quarantined until the full
        // probe verdict opens runtimeState.startBlocked.
        canExposeLocal: () => assembly.localSpawnGates.canExposeLocal(),
        ensureLocalStartable: () => assembly.ensureLocalStartable(),
        localExposureBlockedReason: () => assembly.localExposureBlockedReason(),
        // The built dsh frontend served by the control plane: <pkg>/dist/web in
        // dev and packaged alike (renderer owns dist/web only; preload and host
        // packages live beside it in dist/).
        webDistDir: path.join(pkgDir, 'dist', 'web'),
        // Browser tabs navigate in separate WebContentsViews. The shell only
        // embeds Blob previews and the fixed, sandboxed HTML document.
        htmlDocumentPreview: true,
        safeMode: safeModeActive,
        // Host-graph package source: seeded into the local web profile at start
        // (dev source tree; packaged copy in dist/). Missing → graceful
        // degradation (no --patch overlay, v4 baseline spawn).
        hostGraphPackageSourceDir: app.isPackaged
          ? path.join(pkgDir, 'dist', 'host-graph-package')
          : path.join(repoRoot, 'packages', 'dsh-chamber-seed-client-graph'),
        hostGitWorktreePackageSourceDir: app.isPackaged
          ? path.join(pkgDir, 'dist', 'host-git-worktree-package')
          : path.join(repoRoot, 'packages', 'dsh-chamber-seed-git-worktree'),
        hostArchiveCleanupPackageSourceDir: app.isPackaged
          ? path.join(pkgDir, 'dist', 'host-archive-cleanup-package')
          : path.join(repoRoot, 'packages', 'dsh-chamber-seed-archive-cleanup'),
        // The open-in host domain is LOCAL-shape-only: the local profile is the
        // only target, so it is absent from `chamberHostSourceDirs` (the remote
        // seed list and the gateway upload both read that map).
        hostOpenInPackageSourceDir: app.isPackaged
          ? path.join(pkgDir, 'dist', 'host-open-in-package')
          : path.join(repoRoot, 'packages', 'dsh-chamber-seed-open-in'),
        // 随包载荷消费（与 Swift sidecar-entry 同一契约）：Windows Electron 把
        // primary-runtime payload 与 office-skills 资源根交给控制面规划启动行。
        // 打包态在 process.resourcesPath（extraResources 的 primary-runtime/office-skills）；
        // dev 态与 sidecar 同源在 packages/desktop/resources/；缺失目录由 planner 逐能力
        // 诊断跳过，不阻塞启动。
        startupPluginCapabilities: {
          primaryRuntimeDir: app.isPackaged
            ? path.join(process.resourcesPath, 'primary-runtime')
            : path.join(pkgDir, 'resources', 'primary-runtime'),
          officeSkillsDir: app.isPackaged
            ? path.join(process.resourcesPath, 'office-skills')
            : path.join(pkgDir, 'resources', 'office-skills'),
        },
      });
      controlPlaneEverCreated = true;
      // Recovery observer binds before start so startup/restart-exhausted states are seen.
      localRecovery.bind(controlPlane);
      // plane 先绑定再 start：writers-quiescent 门启动期即读同一实例，
      // onLocalStateChange 订阅只接线一次。
      assembly.bindPlane(controlPlane);
      await controlPlane.start();
      backendReady = true;
      logStartupMark('control-plane-started');
    } catch (err) {
      const detail = describeUnknownError(err);
      destroyPrecreatedMainWindow();
      reportFatalStartupFailure(
        { title: currentShellCopy().startupFailedTitle, detail: `控制面启动失败：\n${detail}` },
        'startup',
        'control-plane-start-failure',
        'startup',
      );
      return;
    }

    // Capture the non-null control plane before registering closures over it.
    const cp = controlPlane;
    const rendererOrigin = `http://127.0.0.1:${cp.port}`;
    // F15: bounded /health pre-probe before any window/loadURL. Failure surfaces through
    // the existing startup-recovery dialog with probe context (no custom failure page) and
    // records the detail in shell.log/crash-report; success is the controlPlaneReady mark.
    const healthProbe = await probeControlPlaneHealth(rendererOrigin);
    if (!healthProbe.ok) {
      const detail = `控制面健康预检失败：\n${healthProbe.detail}`;
      console.error(`[dsh-chamber] ${detail}`);
      destroyPrecreatedMainWindow();
      reportFatalStartupFailure(
        { title: currentShellCopy().startupFailedTitle, detail },
        'startup',
        'control-plane-start-failure',
        'startup',
      );
      return;
    }
    logStartupMark('controlPlaneReady');
    shellLog.append(`[shell] 控制面健康预检通过：${healthProbe.detail}`);
    // 宿主事实回填：装配体构造时 controlPlaneUrl 占位 ''，端口确定后写入。
    assembly.ctx.hostFacts.controlPlaneUrl = rendererOrigin;
    // 宿主统一尝试调度器（startup 波次）：与 sidecar-entry 同序——bindPlane 且控制面
    // 开始监听之后、启动尾部之前触发（renderer 已删除页面首连 effect / knownRemoteIdsRef，
    // 远端来源的自动首连只能由宿主 runHostAttempts 负责；electron-frozen §6 第 4 步 ⑤b）。
    void assembly.runHostAttempts({ kind: 'startup' });
    const isTrustedSender = (event: Parameters<typeof isTrustedIpcSender>[0]): boolean => {
      const win = mainWindow;
      return win !== null && !win.isDestroyed() && isTrustedIpcSender(event, win.webContents, rendererOrigin);
    };
    const trustedIpc = createTrustedIpc({ isTrustedSender, isQuitting: () => quitRequested });
    sharedTextureRuntime?.registerRendererIpc(isTrustedSender);

    // ---- Session-todo tray snapshot (design 23 §4 / design 25 §5.10 / F22) ----------
    // The preload exposes a private per-document id fetched from this channel; each publish
    // carries `{ documentId, snapshot }` and main accepts it only for the current shell
    // document generation (old-document late publishes are rejected). The tray click double-
    // checks the current generation + snapshot target. SESSION_TODO_MENU_OPEN is sent from
    // openSessionTodoTarget.
    ipcMain.handle(SESSION_TODO_DOCUMENT_CHANNEL, trustedIpc(() => sessionTodoDocumentId));
    ipcMain.handle(IPC_CHANNELS.SESSION_TODO_MENU_PUBLISH, trustedIpc((payload: unknown) => {
      const binding = parseSessionTodoPublish(payload);
      if (binding === null) return false;
      if (!sessionTodoDocumentMatches(binding, sessionTodoDocumentId)) return false;
      sessionTodoSnapshot = binding;
      refreshTrayMenu();
      return true;
    }));

    // ---- Native file actions + drag (upstream file-actions.ts / file-drag.ts; shared
    // electron-free modules from windows-platform; preload exposes dshDesktop.fileActions /
    // dshDesktop.fileDrag over the private DESKTOP_FILE_CHANNELS) ------------------------
    if (!fileTransferIpcInstalled) {
      fileTransferIpcInstalled = true;
      fileDragFiles = new DragFiles(app.getPath('temp'));
      ipcMain.handle(DESKTOP_FILE_CHANNELS.fileSave, trustedIpc((value: unknown) =>
        new Promise<{ status: 'saved'; path: string } | { status: 'cancelled' }>((resolve, reject) => {
          const win = mainWindow;
          if (win === null || win.isDestroyed() || win.webContents.isDestroyed()) {
            reject(new Error('File save unavailable'));
            return;
          }
          let request: FileSaveRequest;
          try {
            request = parseFileSaveRequest(value);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(describeUnknownError(error)));
            return;
          }
          const requestId = randomUUID();
          const url = fileDownloadRequestUrl(request, requestId);
          const timeoutMs = resolveFileDownloadTimeoutMs();
          const entry: PendingFileSaveEntry = {
            owner: win,
            request,
            resolve,
            reject,
            timer: null,
            item: null,
            reserved: null,
            settled: false,
            onClosed: () => { cancelPendingFileSave(requestId); },
            onNavigate: (details) => {
              if (details.isMainFrame && !details.isSameDocument) cancelPendingFileSave(requestId);
            },
          };
          pendingFileSaves.set(requestId, entry);
          win.once('closed', entry.onClosed);
          win.webContents.on('did-start-navigation', entry.onNavigate);
          entry.timer = setTimeout(() => {
            failPendingFileSave(requestId, new Error('File download timed out'));
          }, timeoutMs);
          entry.timer.unref?.();
          try {
            win.webContents.downloadURL(url);
          } catch (error) {
            failPendingFileSave(requestId, error instanceof Error ? error : new Error(describeUnknownError(error)));
          }
        })));
      ipcMain.handle(DESKTOP_FILE_CHANNELS.clipboardImageRead, trustedIpc(async (value: unknown) => {
        if (typeof value !== 'string') throw new Error('Invalid image URL');
        const win = mainWindow;
        if (win === null || win.isDestroyed()) throw new Error('Original image unavailable');
        const limits = resolveFileActionLimits();
        const controller = new AbortController();
        const onClosed = (): void => { controller.abort(new Error('File action cancelled')); };
        const onNavigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
          if (details.isMainFrame && !details.isSameDocument) controller.abort(new Error('File action cancelled'));
        };
        win.once('closed', onClosed);
        win.webContents.on('did-start-navigation', onNavigate);
        try {
          return await readClipboardImage({
            url: value,
            hostUrl: rendererOrigin,
            timeoutMs: limits.timeoutMs,
            maxBytes: limits.maxBytes,
            signal: controller.signal,
          });
        } finally {
          win.removeListener('closed', onClosed);
          if (!win.isDestroyed()) win.webContents.removeListener('did-start-navigation', onNavigate);
        }
      }));
      ipcMain.handle(DESKTOP_FILE_CHANNELS.fileDragPrepare, trustedIpc(async (source: unknown, requestId: unknown) => {
        const parsed = parseFileDragRequest(source);
        if (!isValidFileDragRequestId(requestId) || fileDragPreparations.has(requestId)) {
          throw new Error('Invalid file preparation identity');
        }
        const files = fileDragFiles;
        if (files === null) throw new Error('File transfer closed');
        const controller = new AbortController();
        fileDragPreparations.set(requestId, controller);
        const operation = (async (): Promise<string | undefined> => {
          const finishPrepared = async (handle: string): Promise<string> => {
            try {
              const prepared = files.take(handle, false);
              if (prepared === undefined) throw new Error('File transfer closed');
              const icon = await cancellable(app.getFileIcon(prepared, { size: 'normal' }), controller.signal);
              if (controller.signal.aborted) {
                fileDragIcons.delete(handle);
                await files.release(handle).catch(() => undefined);
                borrowedDragFiles.delete(handle);
                throw controller.signal.reason ?? new Error('File preparation cancelled');
              }
              fileDragIcons.set(handle, icon);
              return handle;
            } catch (error) {
              fileDragIcons.delete(handle);
              await files.release(handle).catch(() => undefined);
              borrowedDragFiles.delete(handle);
              throw error;
            }
          };
          if (parsed.kind === 'bytes') {
            // Await files.prepare directly (never race it with cancellable): if abort won the
            // race, the underlying write would finish with a handle nobody releases, leaking
            // the temp file until quit. Rather release the handle explicitly on abort.
            const handle = await files.prepare(parsed.bytes, parsed);
            if (controller.signal.aborted) {
              await files.release(handle).catch(() => undefined);
              throw controller.signal.reason ?? new Error('File preparation cancelled');
            }
            return finishPrepared(handle);
          }
          // F17: resolveLocalHostDragBorrow enforces the sourceId=local gate, queries ONLY
          // the local managed Host's parent-IPC handle (never a remote proxy) via
          // requestLocalHostFileDragResource, and verifies Host answer + local file identity.
          // Missing/non-local sourceId, unavailable Host, timeout/disconnect or mismatch all
          // return undefined -> renderer byte fallback; cancellation propagates.
          let borrowed: BorrowedDragResource | undefined;
          try {
            borrowed = await resolveLocalHostDragBorrow(parsed, controlPlane?.localHostIpc ?? null, controller.signal);
          } catch (error) {
            if (controller.signal.aborted) throw controller.signal.reason ?? error;
            return undefined;
          }
          if (borrowed === undefined) return undefined;
          if (controller.signal.aborted) throw controller.signal.reason ?? new Error('File preparation cancelled');
          let borrowedHandle: string;
          try {
            borrowedHandle = files.borrow(borrowed.resource.path);
          } catch {
            return undefined;
          }
          borrowedDragFiles.set(borrowedHandle, borrowed);
          return finishPrepared(borrowedHandle);
        })();
        pendingFileDragOperations.add(operation);
        void operation.then(() => { pendingFileDragOperations.delete(operation); },
          () => { pendingFileDragOperations.delete(operation); });
        try {
          return await operation;
        } finally {
          fileDragPreparations.delete(requestId);
        }
      }));
      ipcMain.handle(DESKTOP_FILE_CHANNELS.fileDragCancel, trustedIpc((requestId: unknown) => {
        if (typeof requestId === 'string') {
          fileDragPreparations.get(requestId)?.abort(new Error('File preparation cancelled'));
        }
      }));
      ipcMain.handle(DESKTOP_FILE_CHANNELS.fileDragStart, trustedIpc((handle: unknown) => {
        if (typeof handle !== 'string') return false;
        const icon = fileDragIcons.get(handle);
        const files = fileDragFiles;
        const win = mainWindow;
        if (icon === undefined || files === null || win === null || win.isDestroyed()) {
          fileDragIcons.delete(handle);
          borrowedDragFiles.delete(handle);
          if (files !== null) void files.release(handle).catch(() => undefined);
          return false;
        }
        const file = files.take(handle, false);
        if (file === undefined) {
          fileDragIcons.delete(handle);
          borrowedDragFiles.delete(handle);
          void files.release(handle).catch(() => undefined);
          return false;
        }
        // F17: borrowed Host files are re-checked immediately before the OS drag starts;
        // changed/vanished/expired files drop the icon + borrowed entry and are never handed out.
        const borrowed = borrowedDragFiles.get(handle);
        if (borrowed !== undefined && !verifyBorrowedDragFile(borrowed, () => {
          fileDragIcons.delete(handle);
          borrowedDragFiles.delete(handle);
          void files.release(handle).catch(() => undefined);
        })) return false;
        try {
          win.webContents.startDrag({ file, icon });
          files.take(handle);
          fileDragIcons.delete(handle);
          borrowedDragFiles.delete(handle);
          return true;
        } catch (error) {
          console.warn('[dsh-chamber] 原生拖拽启动失败：', describeUnknownError(error));
          fileDragIcons.delete(handle);
          borrowedDragFiles.delete(handle);
          void files.release(handle).catch(() => undefined);
          return false;
        }
      }));
      ipcMain.handle(DESKTOP_FILE_CHANNELS.fileDragRelease, trustedIpc(async (handle: unknown) => {
        if (typeof handle === 'string') {
          fileDragIcons.delete(handle);
          borrowedDragFiles.delete(handle);
        }
        await fileDragFiles?.release(handle);
      }));
      // G-03 reveal (Swift ArtifactTransfer.reveal): reveal only a path saved by THIS
      // document (receipt whitelist) that is absolute and still exists; reveal never reads
      // the file and resolves void; invalid / unknown / missing paths reject.
      ipcMain.handle(DESKTOP_FILE_CHANNELS.fileReveal, trustedIpc((target: unknown) => {
        if (typeof target !== 'string' || target.length === 0 || !path.isAbsolute(target)) {
          throw new Error('Invalid reveal path');
        }
        const resolved = path.resolve(target);
        if (!savedFileReceipts.has(target) && !savedFileReceipts.has(resolved)) {
          throw new Error('File is not available');
        }
        if (!existsSync(resolved)) {
          savedFileReceipts.delete(target);
          savedFileReceipts.delete(resolved);
          throw new Error('File is not available');
        }
        try {
          shell.showItemInFolder(resolved);
        } catch (error) {
          throw new Error('Could not reveal file: ' + describeUnknownError(error));
        }
      }));
    }

    // ---- Windows caption UI channels (upstream main.ts windowsMenu / windowsAppearance /
    // localeChanged; private desktop channels mirrored inline by preload.cts) -----------
    const isTrustedWindowUiEvent = (event: IpcMainEvent): boolean => {
      const win = mainWindow;
      if (win === null || win.isDestroyed() || event.sender !== win.webContents) return false;
      const frame = event.senderFrame;
      return frame !== null && frame === win.webContents.mainFrame && isTrustedRendererUrl(frame.url, rendererOrigin);
    };
    if (process.platform === 'win32') {
      const showAbout = (): void => {
        const copy = currentShellCopy();
        const options = {
          type: 'info' as const,
          title: formatShellCopy(copy.menuAbout, APP_DISPLAY_NAME),
          message: APP_DISPLAY_NAME,
          detail: formatShellCopy(copy.aboutVersion, app.getVersion()),
          buttons: [copy.aboutOk],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        };
        const pending = showVisibleMessageBox(options);
        void pending.catch((error: unknown) => {
          console.error('[dsh-chamber] About 对话框失败：', describeUnknownError(error));
        });
      };
      const checkForUpdates = (): void => {
        void updater.checkNow().then((result) => {
          if (!result.ok) console.error('[dsh-chamber] 检查更新失败：', result.error);
        }, (error: unknown) => {
          console.error('[dsh-chamber] 检查更新失败：', describeUnknownError(error));
        });
      };
      const applicationMenuItems = (): MenuItemConstructorOptions[] => {
        const copy = currentShellCopy();
        const development = !app.isPackaged;
        // Upstream main passes enteredWorkspace && !isMandatory(); chamber has no Welcome/
        // workspace or mandatory-update policy gate, so equivalent availability = live main window.
        const settingsAvailable = mainWindow !== null && !mainWindow.isDestroyed();
        const settingsAction = shortcutsBridge?.settingsMenuAction({
          available: settingsAvailable,
          windowState: () => {
            const win = mainWindow;
            const alive = win !== null && !win.isDestroyed();
            return {
              alive,
              focused: alive && win.isFocused(),
              enabled: alive && win.isEnabled(),
              blocked: editingKeyTarget !== null,
            };
          },
          focusWindow: () => { showMainWindow(); },
        });
        return [
          { label: formatShellCopy(copy.menuAbout, APP_DISPLAY_NAME), click: showAbout },
          { type: 'separator' },
          {
            id: 'dsh-settings-open',
            label: copy.menuSettings,
            enabled: settingsAction?.enabled === true,
            ...(settingsAction?.accelerator === undefined ? {} : { accelerator: settingsAction.accelerator }),
            click: () => { settingsAction?.click(); },
          },
          { type: 'separator' },
          { label: copy.menuCheckUpdates, click: checkForUpdates },
          {
            label: timedKeepAwakeActive() ? copy.menuEndTimedKeepAwake : copy.menuTimedKeepAwake,
            click: toggleTimedKeepAwake,
          },
          { type: 'separator' },
          ...(development ? [
            { label: copy.menuReloadPage, role: 'reload' as const },
            {
              label: copy.menuRestartAppHost,
              click: () => {
                if (quitRequested || quitConfirmed) return;
                void relaunchForRecovery(false);
              },
            },
          ] : []),
          { role: 'toggleDevTools', label: copy.menuToggleDevTools },
          { type: 'separator' },
          // Help → project homepage (Swift AppDelegate.helpPageURL): uses the existing
          // external-open budget/allowlist; never adds a debug/devtools bypass.
          {
            label: copy.menuHelp,
            submenu: [
              {
                label: formatShellCopy(copy.menuAppHelp, APP_DISPLAY_NAME),
                click: () => { openExternally(HELP_PAGE_URL); },
              },
              { type: 'separator' },
              // Swift addRecoveryItems 的 Electron 对偶：诊断报告定位 + 日志目录（受控路径；
              // 无报告/无目录时诚实提示，绝不编造路径）。
              {
                label: copy.menuShowLatestReport,
                click: () => { showLatestRecoveryReport(); },
              },
              {
                label: copy.menuOpenLogsFolder,
                click: () => { openRecoveryLogsFolder(); },
              },
            ],
          },
          { type: 'separator' },
          { label: formatShellCopy(copy.menuQuit, APP_DISPLAY_NAME), click: () => { app.quit(); } },
        ];
      };
      const editMenuItems = (): MenuItemConstructorOptions[] => {
        const copy = currentShellCopy();
        const editItem = (
          label: string,
          keyCode: string,
          modifiers: Array<'control'>,
          accelerator?: string,
        ): MenuItemConstructorOptions => ({
          label,
          ...(accelerator === undefined ? {} : { accelerator }),
          click: () => { sendEditingKey(keyCode, modifiers); },
        });
        return [
          editItem(copy.menuUndo, 'Z', ['control'], 'Ctrl+Z'),
          editItem(copy.menuRedo, 'Y', ['control'], 'Ctrl+Y'),
          { type: 'separator' },
          editItem(copy.menuCut, 'X', ['control'], 'Ctrl+X'),
          editItem(copy.menuCopy, 'C', ['control'], 'Ctrl+C'),
          editItem(copy.menuPaste, 'V', ['control'], 'Ctrl+V'),
          editItem(copy.menuDelete, 'Delete', []),
          { type: 'separator' },
          editItem(copy.menuSelectAll, 'A', ['control'], 'Ctrl+A'),
        ];
      };
      ipcMain.handle(WINDOWS_UI_CHANNELS.windowsMenu, trustedIpc((name: unknown, x: unknown, y: unknown) => {
        if ((name !== 'application' && name !== 'edit')
          || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)
          || x < 0 || y < 0 || x > 100_000 || y > 100_000) {
          throw new Error('desktop menu: invalid popup request');
        }
        const win = mainWindow;
        if (win === null || win.isDestroyed()) throw new Error('desktop menu: no main window');
        const items = name === 'application' ? applicationMenuItems() : editMenuItems();
        const zoom = win.webContents.getZoomFactor();
        return new Promise<void>((resolve) => {
          Menu.buildFromTemplate(items).popup({
            window: win,
            x: Math.round(x * zoom),
            y: Math.round(y * zoom),
            callback: () => { resolve(); },
          });
        });
      }));
      ipcMain.on(WINDOWS_UI_CHANNELS.windowsAppearance, (event, _language: unknown, color: unknown, symbolColor: unknown) => {
        if (!isTrustedWindowUiEvent(event)) return;
        const validColor = (value: unknown): value is string =>
          typeof value === 'string' && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(value);
        if (!validColor(color) || !validColor(symbolColor)) return;
        const win = mainWindow;
        if (win === null || win.isDestroyed()) return;
        try {
          win.setTitleBarOverlay({ color, symbolColor });
        } catch (error) {
          console.warn('[dsh-chamber] 标题栏配色更新失败：', describeUnknownError(error));
        }
      });
      ipcMain.on(WINDOWS_UI_CHANNELS.localeChanged, (event, next: unknown) => {
        if (!isTrustedWindowUiEvent(event) || typeof next !== 'string' || next === '') return;
        const normalized = resolveShellLocale(next);
        const previous = resolveShellLocale(shellLanguage ?? app.getLocale());
        shellLanguage = next;
        // Cache the canonical confirmed language; write failures only warn (never block).
        writeShellLocaleCache(app.getPath('userData'), normalized);
        if (normalized !== previous) refreshTrayMenu();
      });
    }

    // rc.2 原生键盘桥装配：官方 shortcuts 服务从实例 client graph 挂载，构造期
    // 要求 window.dshDesktop.keyboard；其 native input 又以
    // userData/keybindings.json 事务（main 侧唯一 revision 源）为准。协议实现从
    // 活动 runtime 树加载——页面加载的 client 半来自同一棵树，规范化/校验/revision
    // 无双源。协议缺失只降级到「壳可挂载、快捷键走 DOM 默认」，绝不半接线拦截。
    const activeRuntimePath = resolveActiveRuntime(runtimeBaseDir, builtinDshWorkspace).path;
    const shortcutProtocol = await loadDesktopShortcutProtocol([
      activeRuntimePath ?? '',
      builtinDshWorkspace ?? '',
    ]);
    logStartupMark('shortcut-protocol');
    if (shortcutProtocol === null) {
      console.error('[dsh-chamber] 未找到 dsh-client-shortcuts/protocol：原生键盘桥未接线'
        + '（dshDesktop.keyboard 仍存在，官方壳可挂载；快捷键停留在 DOM 默认）');
    } else {
      shortcutsBridge = new DesktopShortcutsBridge({
        protocol: shortcutProtocol,
        platform: 'windows',
        storage: createKeybindingsStorage(path.join(runtimeBaseDir, 'keybindings.json')),
        send: pushToMainWindow,
      });
      registerDesktopShortcutsIpc(shortcutsBridge, trustedIpc);
      console.log('[dsh-chamber] rc.2 原生键盘桥已接线（偏好文件 = '
        + path.join(runtimeBaseDir, 'keybindings.json') + '）');
    }

    // OS 唤醒即时重探（传输层腿）：对 error/degraded 实例立即重探，绝不触碰
    // idle；held lastResume 补发 + SYSTEM_RESUME 推送在 shell-core。
    powerMonitor.on('resume', () => {
      assembly.reconnectStaleTransports();
      // Ready transports can be half-open after sleep: force one identity probe
      // instead of waiting for the next heartbeat (or a 90s ssh keepalive).
      assembly.reverifyAllTransports();
      // 系统唤醒同时驱动更新检查的 resume 腿：闭包读到的是已构造的实例；未构造
      // （启动早期/极晚期唤醒）时静默跳过。
      updater.noteActivity('resume');
    });

    maybeCreateTray();
    registerDeepLinkProtocol();
    logStartupMark('tray-and-deep-link');

    // P1-1: Windows startup ACL tightening is owned SOLELY by shared host assembly
    // (applyWindowsStartupAclTightening before any credential store/askpass read, F14).
    // main no longer re-runs the same six icacls targets synchronously after assembly.
    // 安装树上游 client-plugin 闭包抽样（仅打包态）：部分安装丢包时前端会静默
    // 少一行（sidebarRight 的唯一 provider 就在抽样里），这里对已安装运行树做
    // 同一抽样，缺件大声报出且绝不阻断启动。dev 形态是源码树锚，不在此断言。
    if (app.isPackaged) {
      const runtimeClosure = verifyRuntimeClientClosure(builtinDshWorkspace);
      if (!runtimeClosure.ok) {
        console.error(
          `[dsh-chamber] 已安装 dsh 运行树缺少上游 client-plugin：missing ${runtimeClosure.missing.join(', ')} — `
          + '请重装应用或删除 resources/vendor/dsh 后重跑 bundle:dsh；否则 sidebarRight/chat/resources 行会静默不可用',
        );
      }
    }

    // Single frame, single origin: the control plane serves the built dsh frontend — no
    // local file loads; a load failure is a loud startup failure (dialog + exit, control
    // plane stopped first so no local dsh child orphans). The runtime startup transaction
    // starts after window creation, so spawn boot overlaps the page load while the
    // renderer's auto-start POST stays idempotent.
    // Permission posture follows upstream installMicrophonePermissions: non-media permissions
    // keep Electron's defaults (check true / request callback(true)); only media is restricted
    // to audio from the primary window's trusted shell main frame (Swift ShellMicrophonePermission).
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (permission !== 'media') {
        callback(true);
        return;
      }
      const isMainFrame = 'isMainFrame' in details ? details.isMainFrame === true : false;
        const requestingUrl = 'requestingUrl' in details && typeof details.requestingUrl === 'string' ? details.requestingUrl : '';
        const securityOrigin = 'securityOrigin' in details && typeof details.securityOrigin === 'string' ? details.securityOrigin : undefined;
        const mediaTypes = 'mediaTypes' in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : undefined;
        callback(allowsMicrophoneRequest({
          permission,
          isPrimaryContents: isPrimaryMicrophoneContents(wc, mainWindow?.webContents),
          isMainFrame,
          requestingUrl,
          ...(securityOrigin === undefined ? {} : { securityOrigin }),
          ...(mediaTypes === undefined ? {} : { mediaTypes }),
          controlPlaneOrigin: rendererOrigin,
        }));
    });
    session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
      if (permission !== 'media') return true;
      return allowsMicrophoneCheck({
        permission,
        isPrimaryContents: isPrimaryMicrophoneContents(wc, mainWindow?.webContents),
        isMainFrame: details.isMainFrame === true,
        requestingOrigin,
        ...(details.mediaType === undefined ? {} : { mediaType: details.mediaType }),
        ...(details.requestingUrl === undefined ? {} : { requestingUrl: details.requestingUrl }),
        controlPlaneOrigin: rendererOrigin,
      });
    });
    // Combined session will-download gate (G-04): native file-save requests (#dsh-download=
    // id) are matched first; the main window's own page downloads ordinary http(s)/blob
    // anchor/navigation links to Chromium's default Downloads (Swift WebDownloads implicit
    // policy); browser-guest / other webContents downloads stay cancelled (design 28 §16.7).
    // Session-scoped + once.
    if (!browserDownloadGateInstalled) {
      browserDownloadGateInstalled = true;
      session.defaultSession.on('will-download', (event, item, contents) => {
        if (handleFileSaveDownload(() => { event.preventDefault(); }, item, contents)) return;
        if (contents === mainWindow?.webContents) {
          if (!isAllowedMainPageDownloadUrl(item.getURL())) {
            event.preventDefault();
            return;
          }
          // Swift WebDownloads 隐式下载策略：静默落盘到 Downloads（无保存对话框），
          // 重名按 Chromium/Swift 同形 ` (n)` 去重；只在 done 后清理非完成下载的占位。
          let reservedDestination: string | null = null;
          try {
            const name = resolveMainPageDownloadName(item.getFilename());
            const downloadsDir = app.getPath('downloads');
            ensureDownloadsDirectory(downloadsDir);
            const destination = reserveUniqueDownloadPath(downloadsDir, name);
            reservedDestination = destination;
            item.setSavePath(destination);
            item.once('done', (_event, state) => {
              if (state !== 'completed') cleanupReservedFile(destination);
            });
          } catch (error) {
            // setSavePath (or a later synchronous step) threw before the done cleanup
            // handler was installed: remove this reservation immediately so no empty
            // placeholder is left in Downloads.
            if (reservedDestination !== null) cleanupReservedFile(reservedDestination);
            console.error('[dsh-chamber] 主页面下载落盘路径准备失败：', describeUnknownError(error));
            event.preventDefault();
            item.cancel();
          }
          return;
        }
        event.preventDefault();
      });
    }

    // shell IPC 注册点 = shell-core 的 installIpcHandlers；本文件只做装配与注入
    // （ipc：trustedIpc 围栏；edges：createElectronEdges；ctx：装配体 ctx）。调用
    // 点：whenReady 内、createMainWindow 之前——窗口加载前注册完毕（renderer 最早
    // invoke 也晚于全部启动代码）。
    installIpcHandlers({
      ipc: {
        handle: (channel, handler) => ipcMain.handle(channel, trustedIpc(handler)),
      },
      edges,
      ctx: assembly.ctx,
    });
    // Browser guest wiring (design 28): leases/gates live in ElectronBrowserGuests; the
    // 6 invokes + 4 push sinks below keep IPC_CHANNELS single-reference locks.
    const guests = new ElectronBrowserGuests({
      ctx: assembly.ctx,
      window: () => mainWindow,
      controlPlaneOrigin: () => rendererOrigin,
      // Caption Edit-menu editing-key bypass (upstream keyboard.ts editingInput).
      isEditingInput: (contents) => editingKeyTarget === contents,
      push: {
        state: (payload) => {
          const win = mainWindow;
          if (win !== null && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.BROWSER_STATE, payload);
        },
        openRequested: (payload) => {
          const win = mainWindow;
          if (win !== null && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.BROWSER_OPEN_REQUESTED, payload);
        },
        input: (payload) => {
          const win = mainWindow;
          if (win !== null && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.BROWSER_INPUT, payload);
        },
        forwardNeeded: (payload) => {
          const win = mainWindow;
          if (win !== null && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.BROWSER_FORWARD_NEEDED, payload);
        },
      },
    });
    browserGuests = guests;
    ipcMain.handle(IPC_CHANNELS.BROWSER_ACQUIRE, trustedIpc((payload: unknown) => guests.acquire(payload)));
    ipcMain.handle(IPC_CHANNELS.BROWSER_RELEASE, trustedIpc((payload: unknown) => guests.release(payload)));
    ipcMain.handle(IPC_CHANNELS.BROWSER_NAVIGATE, trustedIpc((payload: unknown) => guests.navigate(payload)));
    ipcMain.handle(IPC_CHANNELS.BROWSER_COMMAND, trustedIpc((payload: unknown) => guests.command(payload)));
    ipcMain.handle(IPC_CHANNELS.BROWSER_FRAME, trustedIpc((payload: unknown) => guests.frame(payload)));
    ipcMain.handle(IPC_CHANNELS.BROWSER_KEYMAP, trustedIpc((payload: unknown) => guests.keymap(payload)));
    updater.start();

    // 启动期附着/加载主窗口（F20 隐藏壳已在 backend 装配前预建）：加载失败 = 大声失败 +
    // 退出；恢复路径共用同一创建函数。null = 致命失败已呈现恢复框（退出或重启在途）：
    // 启动尾部不得再跑。
    const created = createMainWindow(rendererOrigin, true);
    logStartupMark('create-main-window');
    if (created === null) return;
    // 启动期调试模式重放（Swift reconcileDebugMode / debugModeApplied 同义）：settings
    // 合法/缺失时以持久意图走同一个 setDebugMode，并把实测回读灌入 shell-core 的
    // debugRuntime 投影；损坏文件保持未知（不猜值、不触控件）。
    if (settingsLoad.state === 'corrupt') {
      console.warn('[dsh-chamber] chamber settings 损坏——本次启动不改动调试模式（保持未知）');
    } else {
      const debugEnabled = chamberSettings.debug.enabled;
      void applyDebugMode(debugEnabled).then((readBack) => {
        applyDebugRuntime({ enabled: debugEnabled, ...readBack });
        if (debugEnabled || readBack.inspectable || readBack.reason !== undefined) {
          console.log(
            `[dsh-chamber] 启动期调试模式：enabled=${debugEnabled} inspectable=${readBack.inspectable}`
            + (readBack.reason === undefined ? '' : `（${readBack.reason}）`),
          );
        }
      }, (error: unknown) => {
        console.error('[dsh-chamber] 启动期调试模式应用失败：', describeUnknownError(error));
      });
    }
    // 启动尾部（host-assembly.runStartupTail，与 Swift sidecar 同一实现）。
    void assembly.runStartupTail();

    // 深链统一 drain：队列与消费循环在 shell-core（失败 loud 走对话框+日志；
    // quit 在途的新深链在 core 内 ignore）；此处只保留启动完成后的首次 drain。
    drainDeepLinkLaunches();
  }).catch((error: unknown) => {
    // 启动装配异常（上游 whenReady(main).catch(reportFatal) 同形）：统一呈现启动失败
    // 恢复框，而不是只剩 unhandledRejection 日志后静默 exit（启动期无法保证进程状态一致）。
    const detail = describeUnknownError(error);
    console.error('[dsh-chamber] 启动装配失败：', detail);
    destroyPrecreatedMainWindow();
    reportFatalStartupFailure(
      { title: currentShellCopy().startupFailedTitle, detail: `启动失败：\n${detail}` },
      'startup',
      'main-startup-exception',
      'startup',
    );
  });
}
