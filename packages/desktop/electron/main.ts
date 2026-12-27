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

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  powerMonitor,
  safeStorage,
  session,
  shell,
} from 'electron'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import type { MenuItemConstructorOptions, WebContents } from 'electron'
import { SAFE_MODE_ENV, isSafeModeEnabled } from '../startup-error.ts'
import { logsDirectory } from './recovery.ts'
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PlaneHandle } from '@dsh-chamber/control-plane'
import { verifyRuntimeClientClosure } from '../runtime-tree-check.ts'
import { createTrustedIpc, isTrustedIpcSender } from '../renderer-trust.ts'
import type { TrustedIpc } from '../renderer-trust.ts'
import {
  atomicWritePrivateFileNoFollow,
  createControlPlane,
  createLoginShellHostEnv,
  ensurePrivateDirectoryNoFollow,
  readPrivateFileNoFollow,
  startLoginShellEnvironment,
} from '../control-plane-module.ts'
import { getHeldStateRootLease } from '../control-plane-module.ts'
import { createQuitCleanup } from './quit-cleanup.ts'
import {
  attemptDeepLinkProtocolRegistration,
  decideDeepLinkProtocolRegistration,
  describeUnknownError,
} from '../deep-link.ts'
import { createUpdateController, flashUpdateAttentionWindow, normalizeSealedChannel } from '../updater.ts'
import { resolveShellLocale, shellStrings } from '../shell-locale.ts'
import type { ShellStrings } from '../shell-locale.ts'
import { readShellLocaleCache, writeShellLocaleCache } from '../locale-cache.ts'
import { DesktopBackgroundNotice } from '../background-notice.ts'
import { probeControlPlaneHealth, ShellLog } from '../shell-log.ts'
import { acquireHostRootLease, describeHostRootLeaseFailure } from '../host-root-lease.ts'
import { createLocalTaskProtection } from '../local-task-protection.ts'
import { pruneCrashReportsSync, resolveCrashReportContext } from '../crash-report.ts'
import { createLocalRecoveryDiagnostics } from '../local-recovery-observer.ts'
import type { LocalHostFailure } from '../local-recovery-observer.ts'
import { formatRecoveryEvidenceForHostFailure } from '../recovery-evidence.ts'
import { createFileTransfers } from './file-transfers.ts'
import {
  DEFAULT_CHAMBER_SETTINGS,
  launchAtLoginReconcileDecision,
  readSettingsFile,
  verifyLaunchAtLoginReadBack,
} from '../chamber-settings.ts'
import type { ChamberSettings } from '../chamber-settings.ts'
import {
  APP_SESSION_ID_ENV,
  APP_SESSION_ID_FLAG,
  APP_SESSION_ID_PATTERN,
  resolveAppSessionId,
} from '../connection-intent.ts'
import { ARCHIVE_CLEANUP_PACKAGE_NAME, CLIENT_GRAPH_PACKAGE_NAME, GIT_WORKTREE_PACKAGE_NAME } from '../plugin-sync.ts'
import { createHostAssembly } from '../host-assembly.ts'
import type { HostAssembly } from '../host-assembly.ts'
import { disposeForwardService } from '../shell-ipc-open-in.ts'
import { bundledPnpmEntryCandidates, firstExistingPnpmEntry } from '../pnpm-launcher.ts'
import { DEEP_LINK_SCHEME } from '../deep-link-scheme.ts'
import { IPC_CHANNELS } from '../ipc-events.ts'
import { DESKTOP_SHORTCUTS_CHANNELS, DesktopShortcutsBridge, loadDesktopShortcutProtocol } from '../shortcuts-bridge.ts'
import type { ShortcutStorage } from '../shortcuts-bridge.ts'
import {
  chamberSettingsFilePath,
  QUIT_CLEANUP_TIMEOUT_MS,
  resolveActiveRuntime,
  resolveControlPlanePort,
  scanDeepLinkUrls,
  stateRootDir,
  applyDebugRuntime,
  installIpcHandlers,
  clearBadgeIntentForQuit,
  drainDeepLinkLaunches,
  enqueueDeepLink,
  resolveDevBuiltinDshWorkspace,
} from '../shell-core.ts'
import {
  createElectronEdges,
  visibleDialogParent,
  WINDOWS_APP_USER_MODEL_ID,
  WINDOWS_TOAST_ACTIVATOR_CLSID,
} from './electron-edges.ts'
import { allowsMicrophoneCheck, allowsMicrophoneRequest, isPrimaryMicrophoneContents } from './windows-permissions.ts'
import { ElectronBrowserGuests } from './browser-guests.ts'
import { createSharedTextureRuntime, type SharedTextureRuntime } from './shared-texture/wiring.ts'
import { resolveDshPortBase } from '../dsh-port-base.ts'
import type { SshCredentialCryptoAdapter } from '../ssh-credentials.ts'
import { createQuitCoordinator } from './quit-coordinator.ts'
import { createTaskDialogs } from './task-dialogs.ts'
import { createStartupRecovery } from './startup-recovery.ts'
import { installCrashDiagnostics } from './crash-diagnostics.ts'
import { installRendererRecovery as attachRendererRecovery } from './renderer-recovery.ts'
import { createDesktopTray } from './desktop-tray.ts'
import { createWindowPower } from './window-power.ts'
import { createMainWindows } from './main-window.ts'
import { createTaskbarBadge } from './taskbar-badge.ts'
import { installWindowsMenu } from './windows-menu.ts'

/** 产品显示名（Swift MainWindowController.displayName / 上游 aboutProduct 的 chamber 名）。 */
const APP_DISPLAY_NAME = 'dsh-chamber'
/**
 * Windows 应用菜单跟随上游（upstream apps/desktop/src/main.ts:1319-1331）：原生应用菜单
 * 只保留隐藏的 DevTools role（含 F12），不建 File/Edit/View/Window 可见菜单；可见
 * Application/Edit caption menubar 仍由页面自绘并通过 windowsMenu IPC 弹窗。
 */
const windowsDevToolsShortcuts: MenuItemConstructorOptions[] = [
  { role: 'toggleDevTools', visible: false },
  { role: 'toggleDevTools', visible: false, accelerator: 'F12' },
]
function refreshApplicationMenu(): void {
  Menu.setApplicationMenu(process.platform === 'win32' ? Menu.buildFromTemplate(windowsDevToolsShortcuts) : null)
}
// F15: bounded <userData>/logs/shell.log writer (design 23 §8 / Swift ShellLog parity).
// Single-writer boundary: lines before the single-instance lock stay in ShellLog's bounded
// 64-line pending buffer; configure runs only in the lock-owner branch below (and whenReady
// retries on failure). The losing second instance never touches/rotates the shared log.
const shellLog = new ShellLog()
/**
 * Startup timing marks (log only; no behavior change). F19: elapsed is measured from
 * process start via process.uptime(), so module loading + TypeScript type-stripping are
 * included; marks are mirrored to shell.log as [perf] boot ... for offline triage.
 */
function logStartupMark(stage: string): void {
  const elapsedMs = Math.round(process.uptime() * 1000)
  console.log(`[dsh-chamber] startup ${stage}: ${elapsedMs}ms`)
  shellLog.append(`[perf] boot ${stage} +${elapsedMs}ms`)
}

// host-root 租约（L2）句柄：普通退出经 app 'quit' 事件释放；恢复重启/退出腿在 app.exit()
// 前必须显式释放（app.exit 不保证 'quit'；release 幂等，避免残留 owner.json 的瞬时假冲突）。
let hostRootLeaseHandle: { release(): void } | null = null
// Last-resort safety net for forced exits that bypass 'quit' (app.exit); release is idempotent.
process.on('exit', () => {
  releaseHostRootLease('process-exit')
})

let willQuitCleanupComplete = false

/** 恢复腿显式释放 host-root 租约（app.exit 不保证 quit 事件；release 幂等）。 */
function releaseHostRootLease(reason: string): void {
  try {
    hostRootLeaseHandle?.release()
    hostRootLeaseHandle = null
  } catch (error) {
    console.warn(`[dsh-chamber] host-root 租约释放失败（${reason}，内核兜底）：`, describeUnknownError(error))
  }
}

const diagnostics = installCrashDiagnostics({
  shellLog,
  releaseHostRootLease,
  isQuitting: (): boolean => quit.requested || willQuitCleanupComplete,
})
const { noteFatalReport } = diagnostics
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(pkgDir, '..', '..')
const desktopManifest = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
  version: string
  /** Build-sealed update channel (electron-builder.beta.yml extraMetadata): the packaged
   *  artifact states its channel. Absent on stable/dev builds = version suffix / env. */
  dshChamberUpdateChannel?: unknown
}
const { version } = desktopManifest

// 应用会话身份（design 25 §3.3.1 / connection-intent.ts）：Swift 壳在 sidecar childEnv
// 组装处生成 UUID 注入 DSH_CHAMBER_APP_SESSION_ID；Electron 主进程就是宿主本体，没有
// sidecar 子进程注入点——同一语义落成「进程启动时解析/生成一次 → 写回 process.env（env
// 名/形状单源 = connection-intent.ts）→ 直接交给 createHostAssembly（运行期读 deps.appSessionId）」。
// 会话 id 非秘密：只在连接意图行内元数据里使用，不进 renderer、不进日志载荷（仅告警非法来源）；
// 托管 dsh 子进程经 control-plane spawn-dsh 的 sanitizeManagedDshEnv 剥掉全部 DSH_CHAMBER_*。
const appSessionResolution = resolveAppSessionId(process.argv.slice(1), process.env)
if (appSessionResolution.rejected !== null) {
  console.error(
    `[dsh-chamber] 忽略非法的应用会话身份 ${appSessionResolution.rejected === 'flag' ? APP_SESSION_ID_FLAG : APP_SESSION_ID_ENV}（形状 ${APP_SESSION_ID_PATTERN.source}；改用新生成的应用会话身份）`,
  )
}
const appSessionId = appSessionResolution.session ?? randomUUID().toLowerCase()
process.env[APP_SESSION_ID_ENV] = appSessionId

function resolveBuiltinDshWorkspace(): string | null {
  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'vendor', 'dsh')
    return existsSync(bundled) ? bundled : null
  }
  // dev 候选顺序由 shell-core 单源提供（<repoRoot>/ref-dsh → <pkgDir>/vendor/dsh）
  // ——Electron-free sidecar 的 dev 回退必须与这里逐字同序（共用同一 helper）。
  return resolveDevBuiltinDshWorkspace(pkgDir)
}

/** 运行时线锚锁文件（F 首选事实源）：随应用发布的 vendor/dsh/pnpm-lock.yaml。
 *  dev 形态指向仓库里的同一份（活动树可能是源码线 ref-dsh，其闭包含 opt-in
 *  段，不能当 F）。 */
function resolvePinnedRuntimeLockfile(): string | null {
  const candidate = app.isPackaged
    ? path.join(process.resourcesPath, 'vendor', 'dsh', 'pnpm-lock.yaml')
    : path.join(pkgDir, 'vendor', 'dsh', 'pnpm-lock.yaml')
  return existsSync(candidate) ? candidate : null
}

/** userData/keybindings.json 存储（upstream keybindings.ts 的同位文件）：快捷键
 *  偏好非凭证，仍走同一 no-follow/私有权限纪律（0600 + 原子替换），绝不静默读写
 *  一个被替换/多链接的叶子。 */
function createKeybindingsStorage(filePath: string): ShortcutStorage {
  return {
    read: () => {
      try {
        return readPrivateFileNoFollow(filePath, { tightenMode: 0o600 }).value
      } catch (error) {
        // 缺文件 = 首次运行（upstream readFile ENOENT -> null）；其余错误如实上抛，
        // 由 ShortcutPersistence 结算为 unreadable。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    write: raw => {
      ensurePrivateDirectoryNoFollow(path.dirname(filePath), 0o700)
      atomicWritePrivateFileNoFollow(filePath, raw, { mode: 0o600 })
    },
  }
}

/** dshDesktop 推送叶：只投给当前主窗口的存活 webContents，绝不 throw。 */
function pushToMainWindow(channel: string, payload: unknown): boolean {
  const win = getMainWindow()
  if (win === null || win.isDestroyed()) return false
  try {
    win.webContents.send(channel, payload)
    return true
  } catch (error) {
    console.warn('[dsh-chamber] dshDesktop 推送失败：', describeUnknownError(error))
    return false
  }
}

/**
 * dshDesktop.shortcuts-* 的 main 处理器（rc.2 官方 preload 的 keyboard/shortcut
 * 面）：get/edit 的语义与校验在 DesktopShortcutsBridge（upstream protocol），
 * 此处只做 IPC 接线；trustedIpc 围栏由调用方包装（design 05 §7.4 sender fence
 * 对 dshDesktop 面同样生效）。
 */
function registerDesktopShortcutsIpc(bridge: DesktopShortcutsBridge, trustedIpc: TrustedIpc): void {
  ipcMain.handle(
    DESKTOP_SHORTCUTS_CHANNELS.GET,
    trustedIpc((input: unknown) => bridge.get(input)),
  )
  ipcMain.handle(
    DESKTOP_SHORTCUTS_CHANNELS.EDIT,
    trustedIpc((input: unknown, revision: unknown) => bridge.edit(input, revision)),
  )
  ipcMain.handle(
    DESKTOP_SHORTCUTS_CHANNELS.RECORDING,
    trustedIpc((active: unknown) => {
      const ignore = bridge.recording(active)
      shortcutsRecording = ignore
      const win = getMainWindow()
      if (win !== null && !win.isDestroyed()) win.webContents.setIgnoreMenuShortcuts(ignore)
    }),
  )
  ipcMain.handle(
    DESKTOP_SHORTCUTS_CHANNELS.CLOSE_WINDOW,
    trustedIpc((expected: unknown) => {
      const win = getMainWindow()
      if (win === null || win.isDestroyed()) return
      if (bridge.closeWindow(expected, { focused: win.isFocused(), enabled: win.isEnabled() })) win.close()
    }),
  )
}

const builtinDshWorkspace = resolveBuiltinDshWorkspace()
if (builtinDshWorkspace === null) {
  console.warn(
    '[dsh-chamber] 未找到 dsh 工作区（DSH_CHAMBER_DSH_PATH / <repoRoot>/ref-dsh / <pkg>/vendor/dsh 均不可用），连接页将显示错误',
  )
}

// rc.2 官方 shortcuts 客户端的原生键盘桥（协议来自活动 runtime 树；null = 未接线）。
let shortcutsBridge: DesktopShortcutsBridge | null = null
let controlPlane: PlaneHandle | null = null
/** Never-created marker (G-08): distinguishes a plane that never existed from one whose stop failed. */
let controlPlaneEverCreated = false
// 退出任务事实（design 14 D2）：before-quit 向本地宿主取 activeTasks/scheduledTasks；
// 与 Swift sidecar projectQuitFacts 同一 createLocalTaskProtection 实现。
const quitTaskProtection = createLocalTaskProtection(() => controlPlane)
// 共享宿主装配（与 Swift sidecar 同一份）：whenReady 装配后赋值；
// will-quit/before-quit 经它读退出事实与回收腿。
let hostAssembly: HostAssembly | null = null
// Electron browser 命名空间载体（design 28；preload-bridge 的 ElectronBrowserGuests）：
// whenReady 构造一次，主窗口创建/重建挂 attachWindow，退出清理链 dispose。
let browserGuests: ElectronBrowserGuests | null = null
// Windows shared textures (design 23 §3 / F9): created in whenReady before the control plane spawns the host.
let sharedTextureRuntime: SharedTextureRuntime | null = null
// D-06: Windows first hide-to-tray one-time confirmation; created in whenReady, disposed by the quit cleanup chain.
let backgroundCloseNotice: DesktopBackgroundNotice | null = null
// Electron shell language cache (upstream windowsLanguage): read as early as module
// load (upstream main.ts:84) so pre-ready fatal dialogs can use the last confirmed
// language; follows the page's locale-changed (dsh-desktop:locale-changed) IPC.
let shellLanguage: string | null = null
let shellLocaleCacheInitialized = false
try {
  const cachedShellLanguage = readShellLocaleCache(app.getPath('userData'))
  if (cachedShellLanguage !== undefined) shellLanguage = cachedShellLanguage
  shellLocaleCacheInitialized = true
} catch (error) {
  // app.getPath should be available before ready (upstream does this at module load);
  // if a platform/test build disagrees, whenReady retries once and falls back to locale.
  console.warn('[dsh-chamber] 启动语言缓存预读失败（whenReady 重试）：', describeUnknownError(error))
}
// Editing-key injection (upstream keyboard.ts sendEditingKey): while a caption Edit-menu
// key is dispatched, before-input-event bypasses shortcut interception.
let editingKeyTarget: WebContents | null = null
// Last applied native-recording menu suppression state (dsh-desktop:shortcuts-recording).
let shortcutsRecording = false
const fileTransfers = createFileTransfers({
  app,
  ipcMain,
  shell,
  getMainWindow,
  getLocalHost: () => controlPlane?.localHostIpc ?? null,
})
// Chamber settings: loaded at startup from <userData>/chamber-settings.json,
// mutated via dsh-chamber:settings-set. The side effects (keep-awake / login
// autostart / close behavior) are applied in the main process — never in any
// instance's dsh home.
let chamberSettings: ChamberSettings = { ...DEFAULT_CHAMBER_SETTINGS }
/** Resolve the shell copy from the cached page locale (upstream windowsLanguage) or app locale. */
function currentShellCopy(): ShellStrings {
  return shellStrings(shellLanguage ?? app.getLocale())
}

/** Task/recovery dialogs must be visible: never parent them to a hidden/minimized tray window
 *  (Windows dialogs attached to a hidden owner can be invisible/unfocusable). */
function visibleDialogWindow(): BrowserWindow | null {
  return visibleDialogParent(getMainWindow())
}

/** Modal confirmation/info boxes hang off the visible main window; hidden-to-tray or
 *  minimized windows drop the parent so the dialog is never swallowed. */
async function showVisibleMessageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  const win = visibleDialogWindow()
  return win !== null ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
}
function showVisibleMessageBoxSync(options: MessageBoxOptions): number {
  const win = visibleDialogWindow()
  return win !== null ? dialog.showMessageBoxSync(win, options) : dialog.showMessageBoxSync(options)
}

/** host-root 租约获取失败是否属活属主占用（state_root_locked）：只有这一种进入
 *  受限的 already-running 恢复动作集；其余 I/O/权限错误仍按 startup 分类。 */
function isHostRootLeaseConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'state_root_locked'
  )
}

const dialogs = createTaskDialogs(showVisibleMessageBox)
const hasPlane = () => controlPlane !== null
const updatePending = () => hostAssembly?.quitFacts().updateDownloadReady ?? false

function getMainWindow(): BrowserWindow | null {
  return windows.current
}
function showMainWindow(): boolean {
  return windows.showMainWindow()
}
function disposeCloseNotice() {
  backgroundCloseNotice?.dispose()
  backgroundCloseNotice = null
}
function retireDocument(navigating: boolean) {
  fileTransfers.retireDocument()
  tray.retireDocument(navigating)
}
const quit = createQuitCoordinator({
  tasks: quitTaskProtection,
  dialogs,
  currentShellCopy,
  hasPlane,
  updatePending,
  needsConfirmation: () => chamberSettings.quitConfirmation,
  windowAlive: (): boolean => windows.isAlive(),
  showMainWindow,
  requestQuit: () => app.quit(),
})
const { armUpdaterQuit, armNativeUpdaterQuit, disarmUpdaterQuit, authorizeUpdateInstall } = quit
const power = createWindowPower(getMainWindow)
const { setKeepAwakeActive, endTimedKeepAwake } = power
const applyTaskbarOverlayBadge = createTaskbarBadge(getMainWindow, nativeImage)
const tray = createDesktopTray({
  displayName: APP_DISPLAY_NAME,
  pkgDir,
  currentShellCopy,
  getWindow: getMainWindow,
  showMainWindow,
})
const { maybeCreateTray } = tray
const runQuitCleanupChain = createQuitCleanup({
  timeoutMs: QUIT_CLEANUP_TIMEOUT_MS,
  detach() {
    shellLog.append('[shell] 退出清理链开始')
    const plane = controlPlane
    controlPlane = null
    const assembly = hostAssembly
    const guests = browserGuests
    browserGuests = null
    const sharedTextures = sharedTextureRuntime
    sharedTextureRuntime = null
    return {
      plane,
      controlPlaneEverCreated,
      legs: [
        { label: 'close-notice', run: disposeCloseNotice },
        { label: 'keep-awake', run: endTimedKeepAwake },
        { label: 'forward', run: disposeForwardService },
        { label: 'file-transfers', run: () => fileTransfers.dispose() },
        { label: 'assembly', run: () => assembly?.dispose() },
        { label: 'browser-guests', run: () => guests?.dispose() },
        { label: 'shared-textures', run: () => sharedTextures?.dispose() },
      ],
    }
  },
  heldLease: () => getHeldStateRootLease(stateRootDir(app.getPath('userData'))) !== null,
  onFailure(label) {
    console.error(`[dsh-chamber] 退出清理失败（${label}）`)
    shellLog.append(`[shell] 退出清理失败（${label}）`)
  },
  onTimeout() {
    // app.exit skips the quit event and autoInstallOnAppQuit.
    releaseHostRootLease('退出清理超时')
    console.error('[dsh-chamber] 退出清理超时，强制退出（可能有子进程残留；退出腿的已下载更新不会安装）')
    shellLog.append('[shell] 退出清理超时，强制退出')
    app.exit(1)
  },
  onComplete() {
    willQuitCleanupComplete = true
    shellLog.append('[shell] 退出清理链完成，进程退出')
    console.log('[dsh-chamber] will-quit 清理完成，进程退出')
  },
})
const recovery = createStartupRecovery({
  diagnostics,
  quit,
  tasks: quitTaskProtection,
  dialogs,
  currentShellCopy,
  showVisibleMessageBoxSync,
  builtinDshWorkspace,
  shellLog,
  hasPlane,
  updatePending,
  runQuitCleanupChain,
  releaseHostRootLease,
  discardUnusedWindow: (): void => {
    if (!getMainWindow()) windows.destroyPrecreatedMainWindow()
  },
})
const { reportFatalStartupFailure } = recovery
const windows = createMainWindows({
  pkgDir,
  quit,
  currentShellCopy,
  logStartupMark,
  reportFatalStartupFailure,
  attachWindow(win) {
    browserGuests?.attachWindow(win)
    sharedTextureRuntime?.attachWindow(win)
  },
  installRendererRecovery(win, fatalOnLoadFailure) {
    attachRendererRecovery(win, fatalOnLoadFailure, {
      diagnostics,
      reportFatalStartupFailure,
      currentShellCopy,
      isCurrent: () => getMainWindow() === win,
      isQuitting: () => quit.requested,
      retireDocument: () => retireDocument(false),
    })
  },
  reconcileKeepAwake: power.reconcileKeepAwake,
  retireDocument,
  shortcuts: () => shortcutsBridge,
  isEditingInput: contents => editingKeyTarget === contents,
  trayAvailable: tray.available,
  closeBehavior: () => chamberSettings.windowCloseBehavior,
  disposeCloseNotice,
  hideAfterNotice(hide) {
    if (backgroundCloseNotice === null) hide()
    else backgroundCloseNotice.close(hide)
  },
})
const { createMainWindow, createHiddenMainWindowShell, destroyPrecreatedMainWindow } = windows

/** 深链协议注册：`app.isPackaged` 门控——开发态注册会把裸 Electron 注册成
 *  scheme handler，污染系统协议注册表并与打包身份冲突。打包形态用无
 *  relaunch args 形态：argv[1] 可能正是本次冷启动 URL，固化会毒化后续启动；
 *  setAsDefaultProtocolClient 统一兜底（同目标幂等）。失败 loud，绝不打断启动。 */
function registerDeepLinkProtocol(): void {
  const decision = decideDeepLinkProtocolRegistration({ isPackaged: app.isPackaged, platform: process.platform })
  if (decision.action === 'skip') return
  // Windows packaged registration uses the no-args form (NSIS may also write the same
  // HKCU handler; idempotent).
  const result = attemptDeepLinkProtocolRegistration(() => app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME))
  if (!result.ok) {
    console.error(`[dsh-chamber] 深链协议注册失败：${result.error}`)
  }
}

/** Wait for a DevTools open/close transition, bounded; resolves the actual isDevToolsOpened(). */
function waitForDevToolsState(target: WebContents, wantOpen: boolean, timeoutMs = 3_000): Promise<boolean> {
  if (target.isDevToolsOpened() === wantOpen) return Promise.resolve(wantOpen)
  return new Promise<boolean>(resolve => {
    let settled = false
    const detach = (): void => {
      target.removeListener('devtools-opened', finish)
      target.removeListener('devtools-closed', finish)
    }
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      detach()
      resolve(target.isDevToolsOpened())
    }
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
    if (wantOpen) target.once('devtools-opened', finish)
    else target.once('devtools-closed', finish)
  })
}

/**
 * Debug mode (design 25 ShellDebug / Swift MainWindowController.setInspectable parity):
 * Electron has no runtime isInspectable switch; the honest equivalent is opening/closing
 * the detached DevTools on the trusted shell window and reading back isDevToolsOpened().
 * The return value is the measured fact, never an echo of the requested intent.
 */
async function applyDebugMode(
  enabled: boolean,
): Promise<{ inspectable: boolean; apiAvailable: boolean; reason?: string }> {
  const win = getMainWindow()
  if (win === null || win.isDestroyed() || win.webContents.isDestroyed()) {
    return { inspectable: false, apiAvailable: true, reason: 'electron-debug-mode-unavailable:no-window' }
  }
  const target = win.webContents
  try {
    if (enabled) {
      if (!target.isDevToolsOpened()) target.openDevTools({ mode: 'detach' })
      const opened = await waitForDevToolsState(target, true)
      if (!opened) {
        return {
          inspectable: false,
          apiAvailable: true,
          reason: 'electron-debug-mode-unavailable:devtools-open-timeout',
        }
      }
      return { inspectable: true, apiAvailable: true }
    }
    if (target.isDevToolsOpened()) target.closeDevTools()
    const opened = await waitForDevToolsState(target, false)
    if (opened) {
      return { inspectable: true, apiAvailable: true, reason: 'electron-debug-mode-unavailable:devtools-close-timeout' }
    }
    return { inspectable: false, apiAvailable: true }
  } catch (error) {
    return {
      inspectable: target.isDevToolsOpened(),
      apiAvailable: true,
      reason: `electron-debug-mode-unavailable:${describeUnknownError(error)}`,
    }
  }
}

/**
 * Editing-key injection (upstream keyboard.ts sendEditingKey): caption-menu Edit actions
 * dispatch real key events so the editor's own history handles them (not Chromium's native
 * undo stack). A focused main-window browser guest wins, else main window webContents (never DevTools; upstream keyboard.ts:246-262).
 */
function sendEditingKey(keyCode: string, modifiers: Array<'control'>): void {
  const win = getMainWindow()
  if (win === null || win.isDestroyed()) return
  const focusedGuest = browserGuests?.focusedGuestContents() ?? null
  const target = focusedGuest !== null && !focusedGuest.isDestroyed() ? focusedGuest : win.webContents
  if (target.isDestroyed()) return
  target.focus()
  const previous = editingKeyTarget
  editingKeyTarget = target
  try {
    target.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    target.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  } catch (error) {
    console.warn('[dsh-chamber] 编辑键注入失败：', describeUnknownError(error))
  } finally {
    editingKeyTarget = previous
    if (!target.isDestroyed()) target.setIgnoreMenuShortcuts(shortcutsRecording)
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
      return { ok: false, error: 'login autostart is only supported on Windows' }
    }
    // Windows 显式钉 `name` = AUMID：与 Electron 默认键名逐字相同（回读不
    // 受影响），从此由本仓单一常量决定，卸载器按同一名字清理。
    app.setLoginItemSettings({ openAtLogin: enabled, name: WINDOWS_APP_USER_MODEL_ID })
    // 写完必须回读——OS 可能静默拒绝；绝不无回读地回 {ok:true}。
    const observed = app.getLoginItemSettings()
    const verdict = verifyLaunchAtLoginReadBack(enabled, observed, process.platform)
    if (!verdict.ok) {
      console.warn(`[dsh-chamber] 登录自启写入后回读不符：${verdict.error}`)
    }
    return verdict
  } catch (error) {
    return { ok: false, error: describeUnknownError(error) }
  }
}

// 单实例（上游 single-instance.ts 的 claimDesktopSingleInstance 同义，内联在入口）：
// Electron app.requestSingleInstanceLock 是进程级单实例仲裁（按 userData 作用域；拿不到锁
// 的第二个实例安静退出），second-instance 只负责恢复窗口 / 把 argv 深链入队。写者身份另由
// 跨平台 L2 租约守卫：host-root 租约 <userData>/owner.json 在 whenReady 取锁、
// state-root 租约在 createControlPlane 构造期自取（恢复动作/退出统一经清理链 controlPlane.stop
// 释放，不因单实例豁免）。macOS Electron 的 O_EXLOCK L1 目录锁（原 chamber-lock.ts）已随其移除；
// Electron 仅 Windows，不取目录锁。
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
} else {
  // F15 single-writer: only the lock owner opens/rotates <userData>/logs/shell.log; early
  // lines buffered in ShellLog's bounded pending queue flush here in order. whenReady retries.
  try {
    shellLog.configure(app.getPath('userData'))
  } catch {
    /* path unavailable: keep bounded pending; whenReady retries */
  }
  app.on('second-instance', (_event, commandLine) => {
    // Windows 二次启动：无深链 argv → 仅恢复窗口；深链 argv 且 quit 在途 →
    // ignore（不重建窗口）；否则入队并恢复窗口。
    const urls = scanDeepLinkUrls(commandLine)
    if (urls.length === 0) {
      showMainWindow()
      return
    }
    if (quit.requested) return
    for (const url of urls) enqueueDeepLink(url)
    showMainWindow()
  })

  // 终止信号转 app.quit() 标准退出链（对齐 Swift installSignalHandlers →
  // NSApp.terminate → applicationShouldTerminate）：不预置 quit.requested/quitConfirmed，
  // 让 before-quit 走完整退出确认/本地任务保护/更新待装 installToken 流程；系统注销/
  // 关机仍由 session-end → systemSessionEnding 单独豁免确认。
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (quit.requested) return
      shellLog.append(`[shell] 收到退出信号：${signal}`)
      app.quit()
    })
  }
  app.on('window-all-closed', () => {
    // Electron 仅 Windows：窗口全部关闭即退出。该路径的窗口在确认前不会被销毁
    // （close 被 defer），取消即原地存活；hide-to-tray 在 close 阶段被拦截，不会走到这里。
    app.quit()
  })

  app.on('before-quit', quit.beforeQuit)
  app.on('will-quit', event => {
    diagnostics.stopReports()
    if (willQuitCleanupComplete) return
    quit.markQuitting()
    setKeepAwakeActive(false)
    endTimedKeepAwake()
    // 兜底清除未读徽标（曾有意图才触碰，避免无谓日志）；Windows 任务栏 overlay 清 0 /
    // tray destroy / keep-awake 停止等属宿主生命周期职责，依附 will-quit。
    clearBadgeIntentForQuit(() => {
      applyTaskbarOverlayBadge(0)
    })

    tray.dispose()
    event.preventDefault()
    // 清理链与恢复重启腿共享（单飞 promise）；完成后再 app.quit() 收尾。
    void runQuitCleanupChain().finally(() => {
      app.quit()
    })
  })

  app
    .whenReady()
    .then(async () => {
      // Last confirmed shell language was already primed at module load; retry once if
      // that early read failed, otherwise fill the OS-locale fallback without re-reading
      // (never overwrite a runtime localeChanged value).
      if (!shellLocaleCacheInitialized) {
        shellLanguage = readShellLocaleCache(app.getPath('userData')) ?? app.getLocale()
        shellLocaleCacheInitialized = true
      } else if (shellLanguage === null) {
        shellLanguage = app.getLocale()
      }
      // 应用菜单跟随上游 Windows 形状：原生应用菜单仅装隐藏的 toggleDevTools role + F12
      // 快捷键（upstream windowsDevToolsShortcuts），不再整体抑制；可见 Application/Edit
      // caption menubar 由 preload 自绘并经 windowsMenu IPC 弹出。必须在建窗前安装。
      refreshApplicationMenu()
      logStartupMark('when-ready')
      // Page locale-changed IPC updates shellLanguage and the shell language cache.
      // Windows toast identity: native notifications require the AppUserModelID to
      // match the NSIS shortcut, so packaged builds bind Action Center reliably;
      // dev/portable builds stay best-effort.
      // Windows toast 激活器 CLSID（lead 裁决的固定 GUID，单源 = electron-edges.ts）：Electron 44
      // 未设置时每次运行随机生成 CLSID，EnsureShortcut 因此每次重写快捷方式；必须在任何通知/窗口
      // 之前调用（win32-only；NSIS 快捷方式与卸载器对齐同一 AUMID + CLSID）。
      if (process.platform === 'win32') app.setToastActivatorCLSID(WINDOWS_TOAST_ACTIVATOR_CLSID)
      if (process.platform === 'win32') app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)
      // 冷启动深链 argv：防御式扫描（非深链零副作用、绝不 throw 打断启动）；
      // 与二次启动 argv 的双触发由 core 的归一化 intent key 去重。
      for (const url of scanDeepLinkUrls(process.argv)) enqueueDeepLink(url)
      // HostEdges 的 Electron 实现：showMainWindow = 通知 click 激活腿；
      // onMainWindowShown = 主窗口 'show' 事件订阅面。
      const edges = createElectronEdges({
        mainWindow: getMainWindow,
        showMainWindow,
        onMainWindowShown: windows.onMainWindowShown,
        trayAvailable: tray.available,
        setKeepAwake: setKeepAwakeActive,
        setLoginItem: applyLaunchAtLogin,
        // Windows taskbar overlay badge (host-edges electron-edges setBadge win32 delegation).
        setTaskbarOverlayBadge: applyTaskbarOverlayBadge,
      })
      const runtimeBaseDir = app.getPath('userData')
      // F15: configure/retry the bounded shell.log now that the resolved userData path is
      // available (early lines buffered by the module-load attempt flush in order).
      shellLog.configure(runtimeBaseDir)
      shellLog.append(
        `[shell] 壳日志落盘：${shellLog.isActive() ? (shellLog.path() ?? '未启用（仅 stdout）') : '未启用（仅 stdout）'}`,
      )
      // Retain only the newest crash reports before any startup lease/report handling.
      pruneCrashReportsSync(logsDirectory(runtimeBaseDir))
      if (process.platform === 'win32') {
        backgroundCloseNotice = new DesktopBackgroundNotice({
          markerPath: path.join(runtimeBaseDir, 'background-close-confirmed'),
          copy: () => currentShellCopy(),
          show: options => showVisibleMessageBox(options),
          focus: () => {
            const win = visibleDialogWindow()
            win?.focus()
          },
        })
      }
      // 写者身份仲裁 = Electron 单实例（模块装入时 requestSingleInstanceLock）+ 跨平台 L2
      // host-root/state-root 租约；macOS Electron 的 O_EXLOCK 目录锁已随其移除，Windows
      // Electron 不取 L1 目录锁（Swift 壳用自己的 flock，与本进程不同 userData 进程）。
      // host-root 租约：<userData> 的写者身份，任何 runtime 元数据写入之前取得；失败 loud +
      // 恢复框 + exit 1（与 state-root 租约在 createControlPlane 构造期自取同纪律）。
      let hostRootLease: ReturnType<typeof acquireHostRootLease> | null = null
      try {
        hostRootLease = acquireHostRootLease(runtimeBaseDir, 'desktop')
        // 恢复重启/退出腿的显式释放句柄（与 quit 事件同一对象；release 幂等）。
        hostRootLeaseHandle = hostRootLease
      } catch (error) {
        const detail = describeHostRootLeaseFailure(error)
        console.error(`[dsh-chamber] ${detail}`)
        const conflict = isHostRootLeaseConflict(error)
        const copy = currentShellCopy()
        reportFatalStartupFailure(
          { title: conflict ? copy.alreadyRunningTitle : copy.startupFailedTitle, detail },
          conflict ? 'already-running' : 'startup',
          conflict ? 'host-root-lock-conflict' : 'main-startup-exception',
          'startup',
        )
        return
      }
      // Release ONLY after the async cleanup finishes (releasing in a will-quit
      // listener would let another flavor take the lock while transports and
      // control-plane were still writing <userData>); `quit` fires after the
      // cleanup chain settled.

      app.on('quit', () => releaseHostRootLease('quit'))

      // Chamber settings：启动加载 + 应用副作用（keep-awake / 登录自启 reconcile）；
      // 损坏 loud（*.corrupt 保留），绝不静默假默认。先于 createHostAssembly
      // ——settings 内存 holder 是共享装配的注入依赖。
      const settingsLoad = readSettingsFile(chamberSettingsFilePath(runtimeBaseDir))
      if (settingsLoad.notice !== null) console.error(`[dsh-chamber] ${settingsLoad.notice}`)
      chamberSettings = settingsLoad.settings
      setKeepAwakeActive(chamberSettings.keepAwake)
      // 损坏文件绝不触碰系统登录项——默认值只回落给内存/UI：文件被保留为
      // *.corrupt 后，下次启动仍判 corrupt 并 skip，绝不因状态衰减成 missing 而
      // 重放默认 false（真正无副本的缺失文件仍 replay 默认 false）。
      {
        const loginItemDecision = launchAtLoginReconcileDecision(settingsLoad.state, chamberSettings.launchAtLogin)
        if (loginItemDecision.action === 'skip') {
          console.warn('[dsh-chamber] chamber settings 损坏——本次启动不改动系统登录项（S-41）')
        } else {
          const loginItemResult = applyLaunchAtLogin(loginItemDecision.enabled)
          if (!loginItemResult.ok) {
            console.warn(`[dsh-chamber] 登录自启 reconcile 失败：${loginItemResult.error}`)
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
        // 每次调用实时读 getMainWindow()——窗口可能在检查期间重建/关闭。
        flashFrame: on => flashUpdateAttentionWindow(on, { window: getMainWindow() }),
        // 上游 parent.isFocused() 检查的宿主半边：窗口已聚焦时控制器只消费该版本的提醒闩锁、
        // 不打扰（无窗/已销毁 = 未聚焦）。
        isWindowFocused: () => windows.isAlive() && getMainWindow()?.isFocused() === true,
      })
      // F15: record meaningful updater phase/arming transitions in shell.log (non-secret state).
      let lastShellLoggedUpdate = ''
      updater.subscribe(state => {
        const summary = `phase=${state.phase}${state.latestVersion === null ? '' : ` version=${state.latestVersion}`}${state.downloadPercent === null ? '' : ` percent=${Math.floor(state.downloadPercent)}`}${state.installBlockedReason === null ? '' : ` blocked=${state.installBlockedReason}`}${state.restartFailureText === undefined ? '' : ` restartFailure=${state.restartFailureText}`}`
        if (summary === lastShellLoggedUpdate) return
        lastShellLoggedUpdate = summary
        shellLog.append(`[shell] 更新状态：${summary}`)
      })
      // Windows credentials are encrypted by safeStorage. Each store handles
      // DPAPI unavailability without writing a plaintext replacement.
      const credentialCrypto: SshCredentialCryptoAdapter = {
        isAvailable: () => safeStorage.isEncryptionAvailable(),
        encrypt: (plain: string) => safeStorage.encryptString(plain).toString('base64'),
        decrypt: (blob: string) => safeStorage.decryptString(Buffer.from(blob, 'base64')),
      }
      // Host package sources for the remote seed: packaged builds carry copies
      // under dist/; dev reads the same source dirs the local control-plane seed uses.
      const clientGraphHostSourceDir = app.isPackaged
        ? path.join(pkgDir, 'dist', 'host-graph-package')
        : path.join(repoRoot, 'packages', 'dsh-chamber-seed-client-graph')
      const gitWorktreeHostSourceDir = app.isPackaged
        ? path.join(pkgDir, 'dist', 'host-git-worktree-package')
        : path.join(repoRoot, 'packages', 'dsh-chamber-seed-git-worktree')
      const archiveCleanupHostSourceDir = app.isPackaged
        ? path.join(pkgDir, 'dist', 'host-archive-cleanup-package')
        : path.join(repoRoot, 'packages', 'dsh-chamber-seed-archive-cleanup')
      // Per-package SOURCE DIRS are desktop-specific (packaged vs repo); insert
      // id/name come from the control-plane registry, so a registry rename can
      // never drift from the seed list. This ONE map feeds the remote ssh seed
      // list and the gateway sync upload.
      const chamberHostSourceDirs: Record<string, string> = {
        [CLIENT_GRAPH_PACKAGE_NAME]: clientGraphHostSourceDir,
        [GIT_WORKTREE_PACKAGE_NAME]: gitWorktreeHostSourceDir,
        [ARCHIVE_CLEANUP_PACKAGE_NAME]: archiveCleanupHostSourceDir,
        // Registry rows marked `localOnly` are deliberately ABSENT: this map feeds
        // the two REMOTE consumers, and a local-shape-only domain must never reach
        // another machine (its dir is passed to the control plane separately).
      }
      // pnpm 入口解析：候选集/顺序/选择算法的唯一实现在 pnpm-launcher
      // ——packaged 走 <resourcesPath>/pnpm/...，dev 走 <pkgDir>/node_modules/pnpm/...；
      // 全缺失时保留安装形状（安装路径上的 loud 失败语义不变）。
      const pnpmEntryCandidates = bundledPnpmEntryCandidates({
        platform: process.platform,
        moduleDir: pkgDir,
        resourcesPath: app.isPackaged ? process.resourcesPath : null,
      })
      const pnpmEntry = firstExistingPnpmEntry(pnpmEntryCandidates, existsSync) ?? pnpmEntryCandidates[0]

      // F20: 按上游在 backend 协调期间提前创建隐藏主窗（show:false，尚未 loadURL/显示）；
      // 完整信任/恢复/键盘/guest 生命周期仍在控制面 + /health 预探通过后由 createMainWindow
      // 接管。preload 缺失时此处跳过，维持既有 loud fatal 路径与恢复框。
      createHiddenMainWindowShell()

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
            if (channel === IPC_CHANNELS['SSH_INSTANCES_CHANGED']) browserGuests?.applySourceRetirement(payload)
            return edges.rendererPush(channel, payload)
          },
          mainWindowAlive: () => windows.isAlive(),
          retireNotificationsForSources: retiredSourceIds => edges.retireNotificationsForSources(retiredSourceIds),
          // 原生确认对话框腿：委派 electron-edges.showMessage（与 main 对话框共享
          // visibleDialogParent 判定：可见主窗作 parent，隐藏托盘/最小化/无可见窗
          // parentless，不再抛 unavailable 把安全确认吞掉）。edges 在本调用点前定义。
          showNativeMessage: opts => edges.showMessage(opts),
        },
        settings: {
          current: () => chamberSettings,
          commit: next => {
            chamberSettings = next
          },
        },
        setKeepAwake: enabled => setKeepAwakeActive(enabled),
        setLoginItem: enabled => applyLaunchAtLogin(enabled),
        // 调试模式（design 25 ShellDebug 对齐）：运行时 openDevTools/closeDevTools + 实测
        // isDevToolsOpened 回读；无窗/超时走诚实失败 reason（绝不回声意图）。
        setDebugMode: enabled => applyDebugMode(enabled),
        isQuitting: () => quit.requested,
        markQuitting: () => {
          if (!recovery.cleaningProfile) quit.markQuitting()
        },
        hostFacts: { flavor: 'electron', trayPresent: tray.available },
        credentialCrypto,
        hostPackageSourceDirs: chamberHostSourceDirs,
        pnpmEntry,
        updateController: updater,
        disarmUpdaterQuit: reason => disarmUpdaterQuit(reason),
        // 退出确认豁免：更新已下载待装，或显式重启授权/武装后的 installing 腿，且无安装阻塞 → 不弹确认。
        updateQuitExempt: () => {
          const state = updater.state()
          if (state.installBlockedReason !== null) return false
          // G-04: explicit restartAndInstall keeps phase='installing' while authorized/armed;
          // only a fully authorized/prepared/armed installing phase is exempt, never a
          // stalled/unauthorized installing phase, and downloaded stays the auto-install fact.
          if (state.phase === 'downloaded') return true
          return state.phase === 'installing' && quit.installing
        },
        pinnedRuntimeLockfilePath: () => resolvePinnedRuntimeLockfile(),
      })
      hostAssembly = assembly
      logStartupMark('host-assembly')

      // Windows shared textures (design 23 §3 / F9): create the presenter before the control
      // plane can spawn the managed host; the ingress addon loads on the first Host query.
      sharedTextureRuntime = createSharedTextureRuntime(() => getMainWindow() ?? undefined)
      const sharedTextureConnection = sharedTextureRuntime.localConnectionOptions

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
            })
            const evidence = formatRecoveryEvidenceForHostFailure(failure, {
              startupLogsDirectory: path.join(stateRootDir(runtimeBaseDir), 'dsh-home', 'logs'),
              nowMs: Date.now(),
            })
            noteFatalReport({
              event: 'local-host-failure',
              source: crashContext.source,
              phase: crashContext.phase,
              detail: 'local host ' + failure.state,
              extras: ['state=' + failure.state, 'historyIncomplete=' + String(failure.historyIncomplete)],
              hostDiagnostic: evidence,
            })
          } catch (error) {
            console.warn('[dsh-chamber] 本地宿主诊断报告写入失败：', describeUnknownError(error))
          }
        },
        { logTag: '[dsh-chamber]' },
      )

      try {
        const controlPlanePort = await resolveControlPlanePort()
        const portSourceLabel = process.env.DSH_CHAMBER_CP_PORT
          ? 'DSH_CHAMBER_CP_PORT 固定覆盖'
          : process.env.DSH_CHAMBER_ELECTRON_DEV === '1'
            ? 'dev 自动退避（17520 起，首个空闲端口）'
            : '打包默认'
        console.log(
          `[dsh-chamber] 控制面端口：${controlPlanePort}（${portSourceLabel}${controlPlanePort === 0 ? '；0 = 系统临时分配' : ''}）`,
        )
        // 本地 dsh 起始端口（缺省 17510，spawn 逐次 +1）。env 覆盖用于 dev/验收实例与
        // 在跑安装并存（否则 17510..17514 的 connection_busy 让 dev 实例永远起不来）。
        const dshPortBase = resolveDshPortBase()
        console.log(
          `[dsh-chamber] 本地 dsh 端口基址：${dshPortBase === undefined ? '默认 17510' : `${dshPortBase}（DSH_CHAMBER_DSH_PORT_BASE 覆盖）`}`,
        )
        // C4 安全模式（design 25 §6 / 计划 §12.5）：env 不落盘，只影响本次进程；
        // 一行声明生效面，并显式传给控制面（选项优先于 env，两个读点不分叉）。
        const safeModeActive = isSafeModeEnabled(process.env)
        if (safeModeActive) {
          console.log(
            `[dsh-chamber] 安全模式生效（${SAFE_MODE_ENV}=1）：跳过 chamber 宿主包 seeding 与 extra rows 装载；下次普通启动自动恢复`,
          )
        }
        // Dock/Finder 启动只继承 launchd 环境：登录 shell 读一次，全部托管宿主共用
        // （rc.2 对齐，design 02 §3.1 姊妹项）。读取在入口发起、首个宿主 spawn 前才
        // await（上游同序）：窗口与控制面构造不被探测阻塞；失败或非法 timeout env
        // 只告警并回退继承环境；will-quit 终止仍在跑的探测进程组。
        const loginShellAbort = new AbortController()
        app.on('will-quit', () => {
          loginShellAbort.abort()
        })
        const loginShellEnvironment = startLoginShellEnvironment(
          message => {
            console.warn(`[dsh-chamber] ${message}`)
          },
          { signal: loginShellAbort.signal },
        )
        // Early start only (prefetch/perf overlap); every host spawn resolves the provider
        // afresh so a failed early read retries instead of being cached for the lifetime.
        void loginShellEnvironment
        controlPlane = createControlPlane({
          remoteAccountLogin: true,
          port: controlPlanePort,
          ...(dshPortBase === undefined ? {} : { dshPortBase }),
          stateDir: stateRootDir(app.getPath('userData')),
          // 宿主 PATH 无 pnpm 时供给随包 launcher（design 02 §3.1）；与 sidecar-entry 同参。
          pnpmEntry,
          // 托管宿主继承登录 shell 环境：每次 spawn 重新解析 provider（成功缓存/失败重试）。
          hostEnv: createLoginShellHostEnv(
            message => {
              console.warn(`[dsh-chamber] ${message}`)
            },
            { signal: loginShellAbort.signal },
          ),
          localConnectionOptions: {
            ...sharedTextureConnection,
            observeHostSpawn: child => {
              sharedTextureConnection.observeHostSpawn(child)
              localRecovery.observeHostSpawn(child)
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
          // Local and remote seeds use the same three package roots.
          hostGraphPackageSourceDir: clientGraphHostSourceDir,
          hostGitWorktreePackageSourceDir: gitWorktreeHostSourceDir,
          hostArchiveCleanupPackageSourceDir: archiveCleanupHostSourceDir,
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
        })
        controlPlaneEverCreated = true
        // Recovery observer binds before start so startup/restart-exhausted states are seen.
        localRecovery.bind(controlPlane)
        // plane 先绑定再 start：writers-quiescent 门启动期即读同一实例，
        // onLocalStateChange 订阅只接线一次。
        assembly.bindPlane(controlPlane)
        await controlPlane.start()
        diagnostics.markBackendReady()
        logStartupMark('control-plane-started')
      } catch (err) {
        const detail = describeUnknownError(err)
        destroyPrecreatedMainWindow()
        reportFatalStartupFailure(
          { title: currentShellCopy().startupFailedTitle, detail: `控制面启动失败：\n${detail}` },
          'startup',
          'control-plane-start-failure',
          'startup',
        )
        return
      }

      // Capture the non-null control plane before registering closures over it.
      const cp = controlPlane
      const rendererOrigin = `http://127.0.0.1:${cp.port}`
      // F15: bounded /health pre-probe before any window/loadURL. Failure surfaces through
      // the existing startup-recovery dialog with probe context (no custom failure page) and
      // records the detail in shell.log/crash-report; success is the controlPlaneReady mark.
      const healthProbe = await probeControlPlaneHealth(rendererOrigin)
      if (!healthProbe.ok) {
        const detail = `控制面健康预检失败：\n${healthProbe.detail}`
        console.error(`[dsh-chamber] ${detail}`)
        destroyPrecreatedMainWindow()
        reportFatalStartupFailure(
          { title: currentShellCopy().startupFailedTitle, detail },
          'startup',
          'control-plane-start-failure',
          'startup',
        )
        return
      }
      logStartupMark('controlPlaneReady')
      shellLog.append(`[shell] 控制面健康预检通过：${healthProbe.detail}`)
      // 宿主事实回填：装配体构造时 controlPlaneUrl 占位 ''，端口确定后写入。
      assembly.ctx.hostFacts.controlPlaneUrl = rendererOrigin
      // 宿主统一尝试调度器（startup 波次）：与 sidecar-entry 同序——bindPlane 且控制面
      // 开始监听之后、启动尾部之前触发（renderer 已删除页面首连 effect / knownRemoteIdsRef，
      // 远端来源的自动首连只能由宿主 runHostAttempts 负责；electron-frozen §6 第 4 步 ⑤b）。
      void assembly.runHostAttempts({ kind: 'startup' })
      const isTrustedSender = (event: Parameters<typeof isTrustedIpcSender>[0]): boolean => {
        const win = getMainWindow()
        return win !== null && !win.isDestroyed() && isTrustedIpcSender(event, win.webContents, rendererOrigin)
      }
      const trustedIpc = createTrustedIpc({ isTrustedSender, isQuitting: () => quit.requested })
      sharedTextureRuntime?.registerRendererIpc(isTrustedSender)

      tray.install(trustedIpc)
      fileTransfers.install(trustedIpc, rendererOrigin)
      const checkForUpdates = (): void => {
        void updater.checkNow().then(
          result => {
            if (!result.ok) console.error('[dsh-chamber] 检查更新失败：', result.error)
          },
          (error: unknown) => {
            console.error('[dsh-chamber] 检查更新失败：', describeUnknownError(error))
          },
        )
      }

      installWindowsMenu({
        trustedIpc,
        isTrustedSender,
        displayName: APP_DISPLAY_NAME,
        getWindow: getMainWindow,
        showMainWindow,
        currentShellCopy,
        showVisibleMessageBox,
        getShortcuts: () => shortcutsBridge,
        editing: () => editingKeyTarget !== null,
        sendEditingKey,
        checkForUpdates,
        recovery,
        isQuitting: () => quit.requested || quit.confirmed,
        timedKeepAwakeActive: power.timedKeepAwakeActive,
        toggleTimedKeepAwake: power.toggleTimedKeepAwake,
        localeChanged(next) {
          const normalized = resolveShellLocale(next)
          const previous = resolveShellLocale(shellLanguage ?? app.getLocale())
          shellLanguage = next
          // Cache the canonical confirmed language; write failures only warn (never block).
          writeShellLocaleCache(app.getPath('userData'), normalized)
          if (normalized !== previous) tray.refreshTrayMenu()
        },
      })

      // rc.2 原生键盘桥装配：官方 shortcuts 服务从实例 client graph 挂载，构造期
      // 要求 window.dshDesktop.keyboard；其 native input 又以
      // userData/keybindings.json 事务（main 侧唯一 revision 源）为准。协议实现从
      // 活动 runtime 树加载——页面加载的 client 半来自同一棵树，规范化/校验/revision
      // 无双源。协议缺失只降级到「壳可挂载、快捷键走 DOM 默认」，绝不半接线拦截。
      const activeRuntimePath = resolveActiveRuntime(runtimeBaseDir, builtinDshWorkspace).path
      const shortcutProtocol = await loadDesktopShortcutProtocol([activeRuntimePath ?? '', builtinDshWorkspace ?? ''])
      logStartupMark('shortcut-protocol')
      if (shortcutProtocol === null) {
        console.error(
          '[dsh-chamber] 未找到 dsh-client-shortcuts/protocol：原生键盘桥未接线' +
            '（dshDesktop.keyboard 仍存在，官方壳可挂载；快捷键停留在 DOM 默认）',
        )
      } else {
        shortcutsBridge = new DesktopShortcutsBridge({
          protocol: shortcutProtocol,
          platform: 'windows',
          storage: createKeybindingsStorage(path.join(runtimeBaseDir, 'keybindings.json')),
          send: pushToMainWindow,
        })
        registerDesktopShortcutsIpc(shortcutsBridge, trustedIpc)
        console.log(
          '[dsh-chamber] rc.2 原生键盘桥已接线（偏好文件 = ' + path.join(runtimeBaseDir, 'keybindings.json') + '）',
        )
      }

      // OS 唤醒即时重探（传输层腿）：对 error/degraded 实例立即重探，绝不触碰
      // idle；held lastResume 补发 + SYSTEM_RESUME 推送在 shell-core。
      powerMonitor.on('resume', () => {
        assembly.reconnectStaleTransports()
        // Ready transports can be half-open after sleep: force one identity probe
        // instead of waiting for the next heartbeat (or a 90s ssh keepalive).
        assembly.reverifyAllTransports()
        // 系统唤醒同时驱动更新检查的 resume 腿：闭包读到的是已构造的实例；未构造
        // （启动早期/极晚期唤醒）时静默跳过。
        updater.noteActivity('resume')
      })

      maybeCreateTray()
      registerDeepLinkProtocol()
      logStartupMark('tray-and-deep-link')

      // P1-1: Windows startup ACL tightening is owned SOLELY by shared host assembly
      // (applyWindowsStartupAclTightening before any credential store/askpass read, F14).
      // main no longer re-runs the same six icacls targets synchronously after assembly.
      // 安装树上游 client-plugin 闭包抽样（仅打包态）：部分安装丢包时前端会静默
      // 少一行（sidebarRight 的唯一 provider 就在抽样里），这里对已安装运行树做
      // 同一抽样，缺件大声报出且绝不阻断启动。dev 形态是源码树锚，不在此断言。
      if (app.isPackaged) {
        const runtimeClosure = verifyRuntimeClientClosure(builtinDshWorkspace)
        if (!runtimeClosure.ok) {
          console.error(
            `[dsh-chamber] 已安装 dsh 运行树缺少上游 client-plugin：missing ${runtimeClosure.missing.join(', ')} — ` +
              '请重装应用或删除 resources/vendor/dsh 后重跑 bundle:dsh；否则 sidebarRight/chat/resources 行会静默不可用',
          )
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
          callback(true)
          return
        }
        const isMainFrame = 'isMainFrame' in details ? details.isMainFrame === true : false
        const requestingUrl =
          'requestingUrl' in details && typeof details.requestingUrl === 'string' ? details.requestingUrl : ''
        const securityOrigin =
          'securityOrigin' in details && typeof details.securityOrigin === 'string' ? details.securityOrigin : undefined
        const mediaTypes = 'mediaTypes' in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : undefined
        callback(
          allowsMicrophoneRequest({
            permission,
            isPrimaryContents: isPrimaryMicrophoneContents(wc, getMainWindow()?.webContents),
            isMainFrame,
            requestingUrl,
            ...(securityOrigin === undefined ? {} : { securityOrigin }),
            ...(mediaTypes === undefined ? {} : { mediaTypes }),
            controlPlaneOrigin: rendererOrigin,
          }),
        )
      })
      session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
        if (permission !== 'media') return true
        return allowsMicrophoneCheck({
          permission,
          isPrimaryContents: isPrimaryMicrophoneContents(wc, getMainWindow()?.webContents),
          isMainFrame: details.isMainFrame === true,
          requestingOrigin,
          ...(details.mediaType === undefined ? {} : { mediaType: details.mediaType }),
          ...(details.requestingUrl === undefined ? {} : { requestingUrl: details.requestingUrl }),
          controlPlaneOrigin: rendererOrigin,
        })
      })
      fileTransfers.installDownloadGate(session.defaultSession)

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
      })
      // Browser guest wiring (design 28): leases/gates live in ElectronBrowserGuests; the
      // 6 invokes + 4 push sinks below keep IPC_CHANNELS single-reference locks.
      const guests = new ElectronBrowserGuests({
        ctx: assembly.ctx,
        window: () => getMainWindow(),
        controlPlaneOrigin: () => rendererOrigin,
        // Caption Edit-menu editing-key bypass (upstream keyboard.ts editingInput).
        isEditingInput: contents => editingKeyTarget === contents,
        push: {
          state: payload => {
            const win = getMainWindow()
            if (win !== null && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.BROWSER_STATE, payload)
          },
          openRequested: payload => {
            const win = getMainWindow()
            if (win !== null && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.BROWSER_OPEN_REQUESTED, payload)
          },
          input: payload => {
            const win = getMainWindow()
            if (win !== null && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.BROWSER_INPUT, payload)
          },
          forwardNeeded: payload => {
            const win = getMainWindow()
            if (win !== null && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.BROWSER_FORWARD_NEEDED, payload)
          },
        },
      })
      browserGuests = guests
      ipcMain.handle(
        IPC_CHANNELS.BROWSER_ACQUIRE,
        trustedIpc((payload: unknown) => guests.acquire(payload)),
      )
      ipcMain.handle(
        IPC_CHANNELS.BROWSER_RELEASE,
        trustedIpc((payload: unknown) => guests.release(payload)),
      )
      ipcMain.handle(
        IPC_CHANNELS.BROWSER_NAVIGATE,
        trustedIpc((payload: unknown) => guests.navigate(payload)),
      )
      ipcMain.handle(
        IPC_CHANNELS.BROWSER_COMMAND,
        trustedIpc((payload: unknown) => guests.command(payload)),
      )
      ipcMain.handle(
        IPC_CHANNELS.BROWSER_FRAME,
        trustedIpc((payload: unknown) => guests.frame(payload)),
      )
      ipcMain.handle(
        IPC_CHANNELS.BROWSER_KEYMAP,
        trustedIpc((payload: unknown) => guests.keymap(payload)),
      )
      updater.start()

      // 启动期附着/加载主窗口（F20 隐藏壳已在 backend 装配前预建）：加载失败 = 大声失败 +
      // 退出；恢复路径共用同一创建函数。null = 致命失败已呈现恢复框（退出或重启在途）：
      // 启动尾部不得再跑。
      const created = createMainWindow(rendererOrigin, true)
      logStartupMark('create-main-window')
      if (created === null) return
      // 启动期调试模式重放（Swift reconcileDebugMode / debugModeApplied 同义）：settings
      // 合法/缺失时以持久意图走同一个 setDebugMode，并把实测回读灌入 shell-core 的
      // debugRuntime 投影；损坏文件保持未知（不猜值、不触控件）。
      if (settingsLoad.state === 'corrupt') {
        console.warn('[dsh-chamber] chamber settings 损坏——本次启动不改动调试模式（保持未知）')
      } else {
        const debugEnabled = chamberSettings.debug.enabled
        void applyDebugMode(debugEnabled).then(
          readBack => {
            applyDebugRuntime({ enabled: debugEnabled, ...readBack })
            if (debugEnabled || readBack.inspectable || readBack.reason !== undefined) {
              console.log(
                `[dsh-chamber] 启动期调试模式：enabled=${debugEnabled} inspectable=${readBack.inspectable}` +
                  (readBack.reason === undefined ? '' : `（${readBack.reason}）`),
              )
            }
          },
          (error: unknown) => {
            console.error('[dsh-chamber] 启动期调试模式应用失败：', describeUnknownError(error))
          },
        )
      }
      // 启动尾部（host-assembly.runStartupTail，与 Swift sidecar 同一实现）。
      void assembly.runStartupTail()

      // 深链统一 drain：队列与消费循环在 shell-core（失败 loud 走对话框+日志；
      // quit 在途的新深链在 core 内 ignore）；此处只保留启动完成后的首次 drain。
      drainDeepLinkLaunches()
    })
    .catch((error: unknown) => {
      // 启动装配异常（上游 whenReady(main).catch(reportFatal) 同形）：统一呈现启动失败
      // 恢复框，而不是只剩 unhandledRejection 日志后静默 exit（启动期无法保证进程状态一致）。
      const detail = describeUnknownError(error)
      console.error('[dsh-chamber] 启动装配失败：', detail)
      destroyPrecreatedMainWindow()
      reportFatalStartupFailure(
        { title: currentShellCopy().startupFailedTitle, detail: `启动失败：\n${detail}` },
        'startup',
        'main-startup-exception',
        'startup',
      )
    })
}
