/**
 * Windows Electron shell-behavior locks (2026-12 Windows reactivation).
 *
 * Pins the Windows-exposed window chrome, tray/close lifecycle and application
 * integration against the upstream Electron pin (vendor/harness-checkout apps/desktop):
 *   - hidden titlebar + 40dip titleBarOverlay + opaque theme-following background
 *     (upstream windows-layout.ts / main.ts createWindow win32 branch);
 *   - win32 tray always present, click restores the window, menu show/quit, dispose on
 *     quit; close-to-tray still follows chamber settings (no upstream notice dialog);
 *   - Windows session-end / non-Windows shutdown exempt the quit confirmation;
 *   - AppUserModelId single source + login item named by it with read-back.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { balancedBlock } from '../runtime/source-blocks.ts'
import { shellStrings } from '../../shell-locale.ts'
import { readShellLocaleCache, writeShellLocaleCache } from '../../locale-cache.ts'
import { WINDOWS_UI_CHANNELS } from '../../electron/windows-ui-channels.ts'
import { parseSessionTodoPublish, parseSessionTodoSnapshot, sessionTodoDocumentMatches, sessionTodoMenuLabel, sessionTodoSelectionAllowed, sessionTodoSnapshotContains, SESSION_TODO_DOCUMENT_CHANNEL } from '../../electron/session-todo-menu.ts'
import { allowsMicrophoneCheck, allowsMicrophoneRequest, isPrimaryMicrophoneContents } from '../../electron/windows-permissions.ts'
import { probeControlPlaneHealth, ShellLog } from '../../shell-log.ts'
import { decideQuitFinalization, decideRecoveryUpdateGuard, finalizeQuitUpdateRace } from '../../quit-update-race.ts'
import { decideMainWindowClose, shouldUpdaterQuitTakeOver } from '../../chamber-settings.ts'
import { BoundedVscodeIntentQueue, decideDeepLinkProtocolRegistration, parseOpenWindowIntent } from '../../deep-link.ts'
import { PrecreatedWindowSlot } from '../../startup-window.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = join(HERE, '..', '..')
const REPO_ROOT = join(DESKTOP, '..', '..')
const read = (file: string): string => readFileSync(file, 'utf8')
const code = (file: string): string => stripComments(read(file))
const main = code(join(DESKTOP, 'electron', 'main.ts'))
const readyAt = main.search(/app\s*\.whenReady\(\)\s*\.then\(async \(\) => \{/)
const ready = balancedBlock(main, readyAt)
const transfers = code(join(DESKTOP, 'electron', 'file-transfers.ts'))
const preload = code(join(DESKTOP, 'electron', 'preload.cts'))
const electronEdges = code(join(DESKTOP, 'electron', 'electron-edges.ts'))
const upstreamMain = code(join(REPO_ROOT, 'vendor', 'harness-checkout', 'apps', 'desktop', 'src', 'main.ts'))
const upstreamLayout = code(join(REPO_ROOT, 'vendor', 'harness-checkout', 'apps', 'desktop', 'src', 'windows-layout.ts'))

test('Windows caption: hidden titlebar + 40dip overlay + theme-following opaque background mirror upstream', () => {
  const layoutHeight = Number(upstreamLayout.match(/WINDOWS_TITLEBAR_HEIGHT = (\d+)/)?.[1])
  assert.equal(layoutHeight, 40, 'upstream windows-layout.ts stays the source of the caption height')
  assert.match(main, /import \{ WINDOWS_TITLEBAR_HEIGHT \} from '\.\/windows-layout\.ts'/,
    'main imports the single-source caption height')
  assert.match(main, /height: WINDOWS_TITLEBAR_HEIGHT,/, 'main uses the imported caption height')
  assert.match(preload, /WINDOWS_TITLEBAR_HEIGHT = 40/, 'preload mirrors the same caption height')
  const winOptionsAt = main.indexOf('const win = new BrowserWindow({')
  assert.notEqual(winOptionsAt, -1, 'window options are gone')
  const winOptions = balancedBlock(main, winOptionsAt)
  assert.match(winOptions, /titleBarStyle: 'hidden' as const/)
  assert.match(winOptions, /titleBarOverlay: \{[\s\S]*?height: WINDOWS_TITLEBAR_HEIGHT,\s*color: chromeFallbackFill\(\),\s*symbolColor: nativeTheme\.shouldUseDarkColors \? '#f9fafb' : '#0f1115',/, 'overlay color/symbolColor mirror upstream')
  assert.match(winOptions, /backgroundColor: chromeFallbackFill\(\)/, 'Windows primary window gets the opaque chrome fill (no white flash)')
  const upstreamFill = upstreamMain.match(/function chromeFallbackFill\(\): string \{\s*return nativeTheme\.shouldUseDarkColors \? '(#[0-9a-f]+)' : '(#[0-9a-f]+)'/)
  const mainFill = main.match(/function chromeFallbackFill\(\): string \{\s*return nativeTheme\.shouldUseDarkColors \? '(#[0-9a-f]+)' : '(#[0-9a-f]+)'/)
  assert.ok(upstreamFill !== null, 'upstream chromeFallbackFill shape changed')
  assert.ok(mainFill !== null, 'main chromeFallbackFill helper is gone')
  assert.deepEqual([mainFill[1], mainFill[2]], [upstreamFill[1], upstreamFill[2]],
    'chrome fallback fill values mirror the upstream sidebar palette')
  // nativeTheme update follows the window lifetime.
  const themeAt = main.indexOf('const updateBackground = (): void => {')
  assert.notEqual(themeAt, -1, 'win32 theme update listener is gone')
  const updateBackground = balancedBlock(main, themeAt)
  assert.match(updateBackground, /win\.setBackgroundColor\(chromeFallbackFill\(\)\);?$/m)
  assert.match(updateBackground, /win\.setTitleBarOverlay\(\{/, 'theme switch refreshes the caption overlay colors')
  assert.match(updateBackground, /symbolColor: nativeTheme\.shouldUseDarkColors \? '#f9fafb' : '#0f1115'/)
  assert.match(main, /nativeTheme\.on\('updated', updateBackground\);?$/m)
  assert.match(main, /win\.once\('closed', \(\) => \{\s*nativeTheme\.removeListener\('updated', updateBackground\);?\s*\}\);?$/m)
  // macOS/Linux Electron are removed: no darwin/Linux window chrome branch remains.
  assert.doesNotMatch(main, /acceptFirstMouse|hiddenInset|trafficLightPosition|vibrancy:|visualEffectState/)
  assert.doesNotMatch(main, /: \{ backgroundColor: '#0f1115' \}\)/, 'Linux Electron first-frame fallback is removed')
  assert.doesNotMatch(main, /process\.platform === 'linux'/, 'no Linux Electron branch remains in main')
})

test('Windows tray: always present on win32, click restores, show/quit menu, dispose on quit; close stays chamber settings', () => {
  const trayAt = main.indexOf('function maybeCreateTray() {')
  assert.notEqual(trayAt, -1, 'tray factory is gone')
  const trayFn = balancedBlock(main, trayAt)
  assert.match(trayFn, /if \(process\.platform !== 'win32'\) return;?$/m,
    'tray is Windows-only (Linux Electron removed)')
  assert.match(trayFn, /'tray\.ico', 'tray-windows\.ico', 'icon\.ico', 'icon\.png'/,
    'win32 tray accepts multi-size ICO candidates and the icon.png fallback')
  assert.match(trayFn, /tray\.on\('click', \(\) => \{\s*showMainWindow\(\);?\s*\}\);?$/m, 'Windows tray click restores the main window (upstream DesktopTray click -> open)')
  assert.doesNotMatch(trayFn, /!app\.isPackaged \|\| process\.platform === 'linux'/, 'Linux tray packaged gate is removed')
  assert.match(trayFn, /const resourceRoots = app\.isPackaged/, 'Windows tray resource roots are unconditional')
  assert.match(trayFn, /const iconNames = \['tray\.ico', 'tray-windows\.ico', 'icon\.ico', 'icon\.png'\];?$/m, 'Windows tray always accepts multi-size ICO candidates')
  assert.match(trayFn, /tray\.setToolTip\(APP_DISPLAY_NAME\)/,
    'tooltip is the product display name (Swift displayName / upstream aboutProduct)')
  assert.match(trayFn, /refreshTrayMenu\(\);?$/m, 'tray creation installs the shared menu builder')
  assert.match(trayFn, /catch \(error\) \{[\s\S]*?tray = null;?[\s\S]*?console\.warn/, 'tray failure is loud and never blocks startup')
  const refreshAt = main.indexOf('function refreshTrayMenu(): void {')
  assert.notEqual(refreshAt, -1, 'tray menu builder is gone')
  const refreshFn = balancedBlock(main, refreshAt)
  assert.match(refreshFn, /label: copy\.trayShowWindow,\s*click: \(\) => \{\s*showMainWindow\(\);?\s*\}/)
  assert.match(refreshFn, /label: copy\.trayQuit,\s*click: \(\) => \{\s*app\.quit\(\);?\s*\}/)
  assert.match(refreshFn, /sessionTodoMenuLabel\(item, copy\)/, 'session-todo entries render through the bounded label projection')
  assert.match(refreshFn, /formatShellCopy\(copy\.trayTodoMore, snapshot\.remaining\)/, 'remaining count entry uses the localized template')
  assert.match(main, /import \{ DesktopBackgroundNotice \} from '\.\.\/background-notice\.ts';?$/m)
  assert.match(ready, /if \(process\.platform === 'win32'\) \{\s*backgroundCloseNotice = new DesktopBackgroundNotice\(\{\s*markerPath: path\.join\(runtimeBaseDir, 'background-close-confirmed'\),\s*copy: \(\) => currentShellCopy\(\),\s*show: options => showVisibleMessageBox\(options\),/,
    'D-06: Windows creates the async first-hide confirmation with the private marker under userData')
  assert.match(main, /const recoveryAvailable = tray !== null;?$/m,
    'without a tray the close path falls back to quit instead of hiding without a way back')
  const closeHandler = balancedBlock(main, main.indexOf("win.on('close', event => {"))
  assert.match(closeHandler, /behavior: chamberSettings\.windowCloseBehavior/,
    'close-to-tray/quit still follows chamber settings')
  assert.match(closeHandler, /decideMainWindowClose\(\{/)
  assert.match(closeHandler, /if \(closeAction === 'hide'\) \{\s*event\.preventDefault\(\);?\s*if \(systemSessionEnding\) \{\s*app\.quit\(\);?\s*return;?\s*\}\s*const hide = \(\): void => \{\s*if \(quitRequested \|\| systemSessionEnding \|\| updaterQuitArmed \|\| win\.isDestroyed\(\)\) return;?\s*win\.hide\(\);?\s*dispatchShellVisibility\(\);?\s*\};?\s*if \(backgroundCloseNotice === null\) hide\(\);?\s*else backgroundCloseNotice\.close\(hide\);?\s*return;?\s*\}/,
    'D-06/P3-1: system session end skips hide+notice; only hide-to-tray asks the notice')
  assert.doesNotMatch(closeHandler, /if \(closeAction === 'defer-quit'\) \{[\s\S]*?backgroundCloseNotice/, 'quit confirmation paths never open the hide notice')
  assert.match(main, /function runQuitCleanupChain\(\): Promise<QuitCleanupResult> \{\s*if \(quitCleanupPromise !== null\) return quitCleanupPromise;?\s*shellLog\.append\('\[shell\] 退出清理链开始'\);?\s*backgroundCloseNotice\?\.dispose\(\);?\s*backgroundCloseNotice = null;?$/m,
    'D-06/F15: quit/relaunch cleanup logs the cleanup start and disposes late dialog responses')
  const willQuit = balancedBlock(main, main.indexOf("app.on('will-quit', event => {"))
  assert.match(willQuit, /tray\.destroy\(\)/, 'tray is disposed once quit is committed')
})

test('system session end exempts quit confirmation (Windows session-end; no Linux shutdown branch)', () => {
  assert.match(main, /let systemSessionEnding = false;?$/m)
  assert.match(main, /function attachMainWindowSessionEndExemption\(win: BrowserWindow\): void \{[\s\S]*?win\.on\('session-end', \(\) => \{\s*systemSessionEnding = true;?[\s\S]*?backgroundCloseNotice\?\.dispose\(\);?\s*backgroundCloseNotice = null;?\s*\}\);?\s*\}/,
    'win32 BrowserWindow session-end helper sets the exemption and disposes the first-hide notice (P3-1)')
  assert.match(main, /attachMainWindowSessionEndExemption\(win\);?$/m, 'session-end guard is attached for fresh/rebuild and precreated windows')
  assert.doesNotMatch(main, /powerMonitor\.on\('shutdown'/, 'Linux Electron powerMonitor shutdown branch is removed')
  const beforeQuit = balancedBlock(main, main.indexOf("app.on('before-quit', async event => {"))
  assert.match(beforeQuit, /if \(systemSessionEnding\) \{\s*quitRequested = true;?\s*quitConfirmed = true;?\s*return;?\s*\}/,
    'before-quit skips the confirmation dialog while the OS session is ending')
  assert.doesNotMatch(main, /computeQuitRisk\(/, 'quit confirmation no longer uses the rejected process-alive risk projection')
  assert.match(main, /createLocalTaskProtection\(\(\) => controlPlane\)/, 'main owns the shared local task protection inspector')
  assert.match(beforeQuit, /activity = await quitTaskProtection\.inspect\('quit', updatePending\)/,
    'before-quit inspects fresh local task facts (activeTasks/scheduledTasks + install token when update pending)')
  assert.match(beforeQuit, /if \(activity\.activeTasks\) reasons\.push\(copy\.quitActiveTasks\);?$/m)
  assert.match(beforeQuit, /if \(activity\.scheduledTasks\) reasons\.push\(copy\.quitScheduledTasks\);?$/m)
  assert.match(beforeQuit, /copy\.quitUnavailableTitle/, 'unavailable task facts show the wait/force prompt')
  assert.match(beforeQuit, /formatShellCopy\(copy\.quitUnavailableDetail, 2\)/)
  assert.match(beforeQuit, /copy\.quitWaitButton, copy\.quitForceButton/,
    'unavailable prompt defaults to wait and offers force quit (Swift QuitCoordinator parity)')
})

test('Windows identity: AppUserModelId literal and login item named by it with read-back', () => {
  assert.match(electronEdges, /export const WINDOWS_APP_USER_MODEL_ID = 'com\.dshchamber\.desktop';?$/m,
    'electron-edges owns the AUMID literal (notifications + login item + NSIS uninstaller agree)')
  assert.match(main, /import \{\s*createElectronEdges,\s*visibleDialogParent,\s*WINDOWS_APP_USER_MODEL_ID,\s*WINDOWS_TOAST_ACTIVATOR_CLSID,?\s*\} from '\.\/electron-edges\.ts';?$/m,
    'main.ts consumes the single AUMID + toast activator CLSID source and shared dialog-parent helper')
  assert.doesNotMatch(main, /const WINDOWS_APP_USER_MODEL_ID = /, 'no second AUMID literal in main.ts')
  assert.match(electronEdges, /export const WINDOWS_TOAST_ACTIVATOR_CLSID = '8f6c2a3e-4b1d-4f5a-9c7e-2d6b8a1f0c3e';?$/m,
    'electron-edges owns the fixed ToastActivator CLSID (lead ruling, Windows reliability fix)')
  assert.match(electronEdges, /export const WINDOWS_TOAST_ACTIVATOR_CLSID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';?$/m,
    'the CLSID keeps the GUID shape')
  const edgesAt = main.indexOf('const edges = createElectronEdges({')
  assert.notEqual(edgesAt, -1, 'electron edges construction is gone')
  const edgesHost = balancedBlock(main, edgesAt)
  assert.match(edgesHost, /trayAvailable: \(\) => tray !== null,/, 'tray availability fact is injected from the tray owner')
  assert.match(edgesHost, /setKeepAwake: setKeepAwakeActive,/, 'main keeps the single keep-awake blocker')
  assert.match(edgesHost, /setLoginItem: applyLaunchAtLogin,/, 'main keeps the single login-item writer (platform branch + read-back)')
  const aumidAt = ready.indexOf('app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)')
  const windowAt = ready.indexOf('createMainWindow(rendererOrigin, true)')
  assert.ok(aumidAt >= 0, 'whenReady binds the AppUserModelId')
  assert.ok(aumidAt < windowAt, 'AUMID is bound before the window/notifications exist')
  const toastAt = ready.indexOf('app.setToastActivatorCLSID(WINDOWS_TOAST_ACTIVATOR_CLSID)')
  assert.ok(toastAt >= 0, 'whenReady registers the fixed ToastActivator CLSID')
  assert.ok(toastAt < windowAt, 'ToastActivator CLSID is bound before the window/notifications exist')
  assert.match(main, /if \(process\.platform === 'win32'\) app\.setToastActivatorCLSID\(WINDOWS_TOAST_ACTIVATOR_CLSID\);?$/m,
    'the toast activator call is win32-gated (other platforms do not call it)')
  assert.equal(main.split('app.setToastActivatorCLSID(').length - 1, 1, 'single guarded call site')
  assert.match(main, /if \(process\.platform !== 'win32'\) \{\s*return \{ ok: false, error: 'login autostart is only supported on Windows' \};?\s*\}\s*app\.setLoginItemSettings\(\{ openAtLogin: enabled, name: WINDOWS_APP_USER_MODEL_ID \}\);?$/m,
    'win32 Run value name is pinned to the AUMID; non-Windows honestly unsupported (Linux Electron removed)')
  assert.match(main, /const observed = app\.getLoginItemSettings\(\);?$/m)
  assert.match(main, /verifyLaunchAtLoginReadBack\(enabled, observed, process\.platform\)/,
    'the write is read back before reporting ok')
  assert.match(main, /function applyLaunchAtLogin\(/m, 'applyLaunchAtLogin stays the single login-item writer')
  assert.match(main, /launchAtLoginReconcileDecision\(settingsLoad\.state, chamberSettings\.launchAtLogin\)/,
    'startup reconciles the login item from the read settings state')
})

test('macOS/Linux Electron removal: no darwin or Linux branches/lock remain; Windows stays intact', () => {
  assert.doesNotMatch(main, /process\.platform === 'darwin'/, 'no darwin platform branch in Electron main')
  assert.doesNotMatch(main, /process\.platform !== 'darwin'/, 'no darwin special-case negation in Electron main')
  assert.doesNotMatch(main, /app\.on\('open-url'/, 'macOS open-url handler is removed')
  assert.doesNotMatch(main, /app\.on\('activate'/, 'macOS Dock activate handler is removed')
  assert.doesNotMatch(main, /acceptFirstMouse|hiddenInset|trafficLightPosition|vibrancy:|visualEffectState/,
    'macOS window chrome options are removed')
  assert.doesNotMatch(main, /'macos'/, 'DesktopShortcutsBridge platform no longer reports macos')
  assert.match(main, /platform: 'windows',/, 'shortcuts platform is Windows-only')
  assert.doesNotMatch(main, /'linux'|process\.platform === 'linux'/, 'no Linux Electron platform branch remains')
  assert.match(main, /app\.on\('window-all-closed', \(\) => \{[\s\S]*?app\.quit\(\);?[\s\S]*?\}\);?$/m,
    'window-all-closed quits unconditionally (no darwin Dock stay-alive)')
  assert.doesNotMatch(main, /acquireChamberLock|chamberLockHandle|chamber-lock/,
    'the macOS Electron chamber lock and its main wiring are gone')
  assert.match(main, /function applyLaunchAtLogin\([\s\S]*?if \(process\.platform !== 'win32'\) \{/, 'login item is Windows-only')
  assert.doesNotMatch(main, /process\.platform === 'darwin' \|\| process\.platform === 'win32'/,
    'the old darwin-or-win32 login item guard is gone')
  // Linux Electron removed: no XDG autostart, protocol .desktop rewrite or Linux tray gate.
  assert.doesNotMatch(main, /linuxAutostartDirectory|linuxAutostartDesktopEntry|ensureLinuxProtocolDesktopFile|resolveLinuxLaunchExecutable/)
  assert.doesNotMatch(main, /if \(process\.platform !== 'win32' && !app\.isPackaged\) \{/,
    'Linux tray packaged gate is removed')
})

test('Windows application menu follows upstream: hidden DevTools roles + F12 before window creation (no File menu)', () => {
  const menuAt = ready.indexOf('refreshApplicationMenu()')
  assert.notEqual(menuAt, -1, 'refreshApplicationMenu() installs the upstream Windows menu shape')
  const windowAt = ready.indexOf('createMainWindow(')
  assert.ok(windowAt > 0 && menuAt < windowAt, 'application menu refresh must run before the first window is created')
  assert.match(main, /const windowsDevToolsShortcuts: MenuItemConstructorOptions\[\] = \[\s*\{ role: 'toggleDevTools', visible: false \},\s*\{ role: 'toggleDevTools', visible: false, accelerator: 'F12' \},\s*\];?$/m)
  assert.match(main, /function refreshApplicationMenu\(\): void \{\s*Menu\.setApplicationMenu\(process\.platform === 'win32'\s*\? Menu\.buildFromTemplate\(windowsDevToolsShortcuts\)\s*: null\);?\s*\}/)
  assert.equal((main.match(/Menu\.setApplicationMenu\(/g) ?? []).length, 1, 'only refreshApplicationMenu sets the native application menu')
  assert.doesNotMatch(main, /Menu\.setApplicationMenu\(null\);?/, 'the old null suppression is gone')
  assert.match(main, /role: 'toggleDevTools', label: copy\.menuToggleDevTools/, 'caption Application menu gains Toggle DevTools')
})

test('P2 main wiring: visible-parent dialogs, host-root lock conflict, startupPluginCapabilities, bounded main-frame recovery', () => {
  // Host-root lease conflict (state_root_locked) uses the limited already-running recovery.
  assert.match(ready, /const conflict = isHostRootLeaseConflict\(error\);?\s*const copy = currentShellCopy\(\);?\s*reportFatalStartupFailure\(\s*\{ title: conflict \? copy\.alreadyRunningTitle : copy\.startupFailedTitle, detail \},\s*conflict \? 'already-running' : 'startup',/)
  assert.match(main, /function isHostRootLeaseConflict\(error: unknown\): boolean \{[\s\S]*?'code' in error[\s\S]*?=== 'state_root_locked'\s*\)?;?\s*\}/,
    'only state_root_locked maps to already-running; other lease failures stay startup')
  // Security confirmations use a visible parent or no parent (hidden-to-tray safe).
  assert.match(main, /function visibleDialogWindow\(\): BrowserWindow \| null \{\s*return visibleDialogParent\(mainWindow\);?\s*\}/,
    'main dialogs share electron-edges visibleDialogParent')
  assert.match(main, /import \{[^}]*visibleDialogParent[^}]*\} from '\.\/electron-edges\.ts';?$/m)
  const parentAt = electronEdges.indexOf('export function visibleDialogParent')
  assert.notEqual(parentAt, -1, 'electron-edges owns the shared dialog-parent predicate')
  const parentFn = electronEdges.slice(parentAt, electronEdges.indexOf('/** Electron 边沿对象', parentAt))
  assert.match(parentFn, /candidate\.isDestroyed\(\) \|\| !candidate\.isVisible\(\) \|\| candidate\.isMinimized\(\)\s*\? null\s*: candidate/,
    'hidden/minimized/destroyed windows drop the dialog parent')
  assert.match(main, /async function showVisibleMessageBox\(options: MessageBoxOptions\): Promise<MessageBoxReturnValue> \{\s*const win = visibleDialogWindow\(\);?\s*return win !== null \? dialog\.showMessageBox\(win, options\) : dialog\.showMessageBox\(options\);?$/m)
  assert.match(main, /function showVisibleMessageBoxSync\(options: MessageBoxOptions\): number \{\s*const win = visibleDialogWindow\(\);?\s*return win !== null \? dialog\.showMessageBoxSync\(win, options\) : dialog\.showMessageBoxSync\(options\);?$/m)
  const nativeAt = main.indexOf('showNativeMessage: opts => edges.showMessage(opts),')
  assert.notEqual(nativeAt, -1, 'host showNativeMessage delegates to electron-edges.showMessage')
  const assemblyAt = main.indexOf('const assembly = await createHostAssembly({')
  assert.ok(main.indexOf('const edges = createElectronEdges({') < assemblyAt, 'edges is defined before assembly construction')
  assert.ok(nativeAt > assemblyAt, 'showNativeMessage is wired as an assembly edge callback')
  assert.match(main.slice(nativeAt, nativeAt + 80), /showNativeMessage: opts => edges\.showMessage\(opts\),/, 'the callback captures the already-defined edges object')
  assert.doesNotMatch(main.slice(nativeAt, nativeAt + 120), /showVisibleMessageBox/, 'native message no longer duplicates dialog parenting in main')
  assert.doesNotMatch(main.slice(nativeAt, nativeAt + 120), /throw new Error\('native confirmation unavailable'\)/, 'hidden tray must show the confirm parentless, not throw')
  assert.match(electronEdges, /win = visibleDialogParent\(host\.mainWindow\(\)\);?$/m, 'electron-edges showMessage shares the visible-parent predicate')
  assert.match(electronEdges, /win !== null\s*\? await dialog\.showMessageBox\(win, opts\)\s*: await dialog\.showMessageBox\(opts\);?$/m, 'electron-edges showMessage falls back parentless')
  assert.match(read(join(DESKTOP, 'electron', 'electron-edges.ts')), /托盘可用性事实（必需：main\.ts 持有 Tray 实例/,
    'host hooks are documented as required, not optional')
  assert.match(read(join(DESKTOP, 'electron', 'main.ts')), /以必需 host 钩子/, 'main documents required host hook injection')
  const shellCoreSource = code(join(DESKTOP, 'shell-core.ts'))
  assert.match(shellCoreSource, /supported: computeSupported\(\s*hostFacts\.platform,\s*hostFacts\.trayPresent\(\),\s*hostFacts\.flavor,\s*hostFacts\.flavor === 'swift' && deps\.ctx\.nativeBetaChannelSwitch === true,\s*deps\.edges\.badgeCountApiAvailable\(\),\s*\)/,
    'settings supported passes badgeCountApiAvailable as computeSupported 5th arg')
  // main-page ordinary downloads: silent Downloads with unique naming (Swift WebDownloads).
  assert.match(ready, /fileTransfers\.installDownloadGate\(session\.defaultSession\)/)
  assert.match(transfers, /resolveMainPageDownloadName\(item\.getFilename\(\)\)/)
  // primary-runtime/office-skills capabilities wired to createControlPlane (packaged + dev).
  const cpAt = main.indexOf('createControlPlane({')
  assert.notEqual(cpAt, -1)
  const cp = balancedBlock(main, cpAt)
  assert.match(cp, /startupPluginCapabilities: \{\s*primaryRuntimeDir: app\.isPackaged\s*\? path\.join\(process\.resourcesPath, 'primary-runtime'\)\s*: path\.join\(pkgDir, 'resources', 'primary-runtime'\),\s*officeSkillsDir: app\.isPackaged\s*\? path\.join\(process\.resourcesPath, 'office-skills'\)\s*: path\.join\(pkgDir, 'resources', 'office-skills'\),\s*\},/)
  // Main-frame did-fail-load/preload-error share the renderer recovery budget.
  assert.match(main, /win\.webContents\.on\('did-fail-load', \(_event, errorCode, description, validatedURL, isMainFrame\) => \{[\s\S]*?if \(!isMainFrame\) return;?\s*if \(!shouldRecoverMainFrameLoadFailure\(errorCode, quitRequested, win\.isDestroyed\(\)\)\) return;?\s*rendererFailure = \{[\s\S]*?loadFailure: createMainFrameLoadFailure\(errorCode, description, validatedURL, isMainFrame\),[\s\S]*?if \(startupLoadPending\) return;?[\s\S]*?reload\(\);?$/m)
  assert.match(main, /win\.webContents\.on\('preload-error', \(_event, preloadPath, error\) => \{[\s\S]*?preloadFailure: createPreloadFailure\(preloadPath, errorText\),[\s\S]*?reload\(\);?$/m)
  assert.match(main, /installRendererRecovery\(win, fatalOnLoadFailure\);?$/m)
  assert.match(main, /win\.webContents\.on\('did-finish-load', \(\) => \{\s*loadedOnce = true;?\s*startupLoadPending = false;?\s*recoveryGaveUp = false;?\s*rendererFailure = \{\};?$/m, 'bounded recovery coordination: initial load settles on finish')
  // P2-1: exhausted reload attaches the bounded last failure context to the fatal detail/report.
  assert.match(main, /const failureContext = formatRendererFailureContext\(rendererFailure\);?[\s\S]*?const origin: CrashReportOrigin =\s+rendererFailure\.preloadFailure !== undefined[\s\S]*?reportFatalStartupFailure\(\{ title: copy\.rendererCrashedTitle, detail \}, 'startup', origin, 'running'\);?$/m,
    'fatal recovery must include the bounded last did-fail-load/preload-error context')
  assert.match(main, /loadErrorCode\.errno === -3 \|\| loadErrorCode\.code === 'ERR_ABORTED'/, 'a superseded initial loadURL rejection is not a false startup fatal')
})

test('P1-1/P2-2 perf alignment: ACL tightening only in host assembly; hidden-created window shows on ready-to-show; explicit webPreferences', () => {
  // P1-1: the second synchronous icacls pass in main is gone; host-assembly stays the
  // single pre-credential security authority (existing windows-platform order test).
  assert.doesNotMatch(main, /applyWindowsAclTightening|applyWindowsStartupAclTightening/)
  assert.doesNotMatch(main, /win-acl\.ts/, 'main must not import the win-acl helpers after the duplicate removal')
  const assembly = code(join(DESKTOP, 'host-assembly.ts'))
  assert.equal((assembly.match(/applyWindowsStartupAclTightening\(/g) ?? []).length, 1,
    'host-assembly is the sole startup ACL tightening call')
  // P2-2: upstream createWindow(show=false) + display on the first paintable frame.
  const winOptionsAt = main.indexOf('const win = new BrowserWindow({')
  assert.notEqual(winOptionsAt, -1)
  const winOptions = balancedBlock(main, winOptionsAt)
  assert.match(winOptions, /show: false,/)
  assert.match(winOptions, /webPreferences: \{[\s\S]*?sandbox: true,[\s\S]*?webSecurity: true,[\s\S]*?devTools: true,/)
  assert.doesNotMatch(winOptions, /webviewTag/, 'chamber uses WebContentsView guests, never webviewTag')
  assert.match(main, /let startupFirstFrameMarked = false;?$/m)
  assert.match(main, /win\.once\('ready-to-show', \(\) => \{\s*if \(quitRequested \|\| win\.isDestroyed\(\) \|\| mainWindow !== win\) return;?\s*if \(!startupReadyShownMarked\) \{\s*startupReadyShownMarked = true;?\s*logStartupMark\('ready-to-show'\);?\s*\}\s*if \(!win\.isVisible\(\)\) win\.show\(\);?\s*if \(!startupFirstFrameMarked\) \{\s*startupFirstFrameMarked = true;?\s*logStartupMark\('first-frame'\);?\s*\}\s*\}\);?$/m,
    'hidden-created window marks ready-to-show then first-frame once per process (rebuilds do not re-log boot mark)')
  assert.match(main, /if \(startupFirstLoadMarked\) return;?\s*startupFirstLoadMarked = true;?\s*logStartupMark\('did-finish-load'\);?\s*logStartupMark\('pageReady'\);?$/m, 'ready/first-load/pageReady marks are once per process')
  assert.match(main, /const created = createMainWindow\(rendererOrigin, true\);?\s*logStartupMark\('create-main-window'\);?\s*if \(created === null\) return;?$/m, 'create-main-window mark follows the call')
  assert.doesNotMatch(main, /win\.webContents\.on\('did-finish-load',[\s\S]{0,300}?win\.show\(\)/,
    'reloads must not re-show a window the user hid to tray')
  // Control-plane readiness still precedes createMainWindow/loadURL (never load an unready window).
  const cpStart = ready.indexOf('await controlPlane.start()')
  const createAt = ready.indexOf('const created = createMainWindow(rendererOrigin, true)')
  assert.ok(cpStart > 0 && createAt > cpStart, 'main window creation stays after control-plane readiness')
  // Optional startup performance marks (log-only) cover the window-critical path.
  for (const stage of ['when-ready', 'host-assembly', 'control-plane-started', 'controlPlaneReady', 'shortcut-protocol', 'tray-and-deep-link', 'precreate-main-window', 'create-main-window', 'ready-to-show', 'first-frame', 'did-finish-load', 'pageReady']) {
    assert.ok(main.includes(`logStartupMark('${stage}')`), 'missing startup mark ' + stage)
  }
})

test('F20: hidden main window is precreated before host assembly and adopted/loaded after readiness', () => {
  const precreateAt = ready.indexOf('createHiddenMainWindowShell()')
  const assemblyAt = ready.indexOf('const assembly = await createHostAssembly({')
  const cpStart = ready.indexOf('await controlPlane.start()')
  const healthAt = ready.indexOf('await probeControlPlaneHealth(rendererOrigin)')
  const createAt = ready.indexOf('const created = createMainWindow(rendererOrigin, true)')
  assert.ok(precreateAt > 0, 'early hidden window creation call is wired')
  assert.ok(precreateAt < assemblyAt, 'hidden main window is created before the backend host-assembly await')
  assert.ok(precreateAt < cpStart && cpStart < healthAt && healthAt < createAt,
    'precreate precedes control-plane/health; health preflight still precedes attach/loadURL')
  assert.match(main, /function createHiddenMainWindowShell\(\): BrowserWindow \| null \{[\s\S]*?const preloadPath = path\.join\(pkgDir, 'dist', 'preload\.cjs'\);?\s*if \(!existsSync\(preloadPath\)\) return null;?[\s\S]*?const win = createMainWindowInstance\(preloadPath\);?\s*precreatedMainWindow\.hold\(win\);?[\s\S]*?attachMainWindowSessionEndExemption\(win\);?\s*logStartupMark\('precreate-main-window'\);?\s*return win;?$/m,
    'precreate constructs only the hidden shell, skips on missing preload and marks its timing')
  assert.match(main, /function createMainWindowInstance\(preloadPath: string\): BrowserWindow \{[\s\S]*?const win = new BrowserWindow\(\{[\s\S]*?show: false,/, 'shared hidden BrowserWindow constructor')
  assert.match(main, /const precreated = precreatedMainWindow\.take\(\);?\s*const win = precreated \?\? createMainWindowInstance\(preloadPath\);?\s*mainWindow = win;?$/m,
    'createMainWindow adopts the precreated shell or constructs a fresh window for rebuilds')
  assert.match(main, /browserGuests\?\.attachWindow\(win\);?\s*sharedTextureRuntime\?\.attachWindow\(win\);?$/m, 'guest/sharedTexture attach lifecycle stays on the adopted window')
  assert.match(main, /if \(!existsSync\(preloadPath\)\) \{[\s\S]*?destroyPrecreatedMainWindow\(\);?[\s\S]*?'renderer-preload-failure',/,
    'preload missing still fails loudly and destroys any precreated shell')
  assert.match(main, /installRendererRecovery\(win, fatalOnLoadFailure\);?$/m, 'recovery wiring remains on the adopted window')
  assert.match(main, /createHiddenMainWindowShell\(\);?[\s\S]*?controlPlane\.start\(\)[\s\S]*?probeControlPlaneHealth\(rendererOrigin\)[\s\S]*?createMainWindow\(rendererOrigin, true\);?$/m, 'startup order: precreate -> controlPlane -> health -> attach/load')

  // P2-1: the pre-adoption hidden shell is destroyed on every startup failure path;
  // reportFatalStartupFailure is the central gate and never touches an adopted mainWindow.
  assert.match(main, /function destroyPrecreatedMainWindow\(\): void \{\s*precreatedMainWindow\.destroy\(\);?\s*\}/)
  assert.match(main, /if \(mainWindow === null\) destroyPrecreatedMainWindow\(\);?\s*console\.error\(`\[dsh-chamber\] \$\{input\.title\}/,
    'fatal startup gate destroys the hidden shell only when no main window is active')
  assert.match(main, /const detail = describeUnknownError\(err\);?\s*destroyPrecreatedMainWindow\(\);?\s*reportFatalStartupFailure\(/,
    'controlPlane.start failure destroys the precreated shell before recovery')
  assert.match(main, /if \(!healthProbe\.ok\) \{[\s\S]*?destroyPrecreatedMainWindow\(\);?\s*reportFatalStartupFailure\(/,
    '/health preflight failure destroys the precreated shell before recovery')
  assert.match(main, /const detail = describeUnknownError\(error\);?\s*console\.error\('\[dsh-chamber\] 启动装配失败：', detail\);?\s*destroyPrecreatedMainWindow\(\);?\s*reportFatalStartupFailure\(/,
    'host assembly / whenReady rejection destroys the precreated shell before recovery')
})

test('F20 startup-window slot behavior: destroy only an unadopted hidden shell once; adoption/forget never touch it', () => {
  class FakeWindow {
    destroyed = false
    destroyCalls = 0
    isDestroyed(): boolean { return this.destroyed }
    destroy(): void { this.destroyCalls += 1; this.destroyed = true }
  }
  const slot = new PrecreatedWindowSlot<FakeWindow>()
  const hidden = new FakeWindow()
  slot.hold(hidden)
  assert.equal(slot.destroy(), true, 'unadopted hidden shell is destroyed on failure')
  assert.equal(hidden.destroyCalls, 1)
  assert.equal(slot.destroy(), false, 'destroy is idempotent')
  assert.equal(hidden.destroyCalls, 1)
  const adopted = new FakeWindow()
  slot.hold(adopted)
  assert.equal(slot.take() === adopted, true, 'adoption transfers ownership')
  assert.equal(adopted.destroyCalls, 0, 'adopted window is never destroyed by precreation cleanup')
  assert.equal(slot.destroy(), false)
  const alreadyDestroyed = new FakeWindow()
  alreadyDestroyed.destroy()
  slot.hold(alreadyDestroyed)
  assert.equal(slot.take(), null, 'destroyed precreated shell is not adopted (rebuild path creates fresh)')
  assert.equal(slot.destroy(), false)
  const forgotten = new FakeWindow()
  slot.hold(forgotten)
  slot.forget(forgotten)
  assert.equal(slot.destroy(), false, 'closed-event forget clears the slot without destroy')
  assert.equal(forgotten.destroyCalls, 0)
  const throwing = new FakeWindow()
  throwing.destroy = () => {
    throwing.destroyCalls += 1
    throw new Error('native destroy failed')
  }
  slot.hold(throwing)
  assert.equal(slot.destroy(), false, 'throwing native destroy is contained instead of skipping recovery')
  assert.equal(throwing.destroyCalls, 1)
  assert.equal(slot.destroy(), false, 'the slot is cleared even when destroy throws')
  assert.equal(throwing.destroyCalls, 1)
})

test('task-68 sweep locks: locale cache, Downloads dir, frame-probe visibility gate, forced-exit lease release, token cancel', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-shell-locale-'))
  try {
    assert.equal(readShellLocaleCache(dir), undefined, 'missing cache falls back without error')
    writeShellLocaleCache(dir, 'zh-CN')
    assert.equal(readShellLocaleCache(dir), 'zh-CN')
    assert.equal(readFileSync(join(dir, 'desktop', 'locale-cache'), 'utf8'), 'zh-CN\n')
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(dir, 'desktop', 'locale-cache')).mode & 0o777, 0o600)
    }
    writeShellLocaleCache(dir, 'en')
    assert.equal(readShellLocaleCache(dir), 'en')
    writeFileSync(join(dir, 'desktop', 'locale-cache'), 'zh-Hans-CN\n')
    assert.equal(readShellLocaleCache(dir), undefined, 'non-canonical cache id is rejected and warned')
    const notDir = join(dir, 'plain-file')
    writeFileSync(notDir, 'x')
    writeShellLocaleCache(notDir, 'en')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  // Startup cache read precedes menu/tray/recovery copy; localeChanged writes the cache.
  // G5: the locale cache is primed at module load (upstream main.ts:84), before ready
  // dialogs; whenReady only retries if that read failed and never overwrites a
  // runtime localeChanged value.
  assert.match(main, /let shellLanguage: string \| null = null;?\s*let shellLocaleCacheInitialized = false;?\s*try \{\s*const cachedShellLanguage = readShellLocaleCache\(app\.getPath\('userData'\)\);?$/m,
    'locale cache is read at module load')
  assert.equal((main.match(/readShellLocaleCache\(app\.getPath\('userData'\)\)/g) ?? []).length, 2,
    'one early read plus one whenReady retry; no duplicate ready-time read')
  assert.match(main, /if \(!shellLocaleCacheInitialized\) \{\s*shellLanguage = readShellLocaleCache\(app\.getPath\('userData'\)\) \?\? app\.getLocale\(\);?\s*shellLocaleCacheInitialized = true;?\s*\} else if \(shellLanguage === null\) \{\s*shellLanguage = app\.getLocale\(\);?\s*\}/,
    'whenReady retries only after an early failure and otherwise fills the locale fallback')
  const cacheReadAt = ready.indexOf('readShellLocaleCache')
  assert.ok(cacheReadAt >= 0 && cacheReadAt < ready.indexOf('refreshApplicationMenu()'))
  assert.match(main, /shellLanguage = readShellLocaleCache\(app\.getPath\('userData'\)\) \?\? app\.getLocale\(\);?$/m)
  assert.match(main, /writeShellLocaleCache\(app\.getPath\('userData'\), normalized\);?$/m)
  assert.match(main, /function currentShellCopy\(\): ShellStrings \{\s*return shellStrings\(shellLanguage \?\? app\.getLocale\(\)\);?$/m)
  assert.doesNotMatch(main, /shellStrings\(app\.getLocale\(\)\)/, 'recovery/tray/startup dialogs use the cached language')
  // Downloads directory creation before reservation.
  assert.match(transfers, /const downloadsDir = app\.getPath\('downloads'\);?\s*ensureDownloadsDirectory\(downloadsDir\);?$/m)
  // Frame probe is event-gated; the 1s interval exists only in startFrameProbe.
  assert.equal((main.match(/setInterval\(frameProbeTick, 1_000\)/g) ?? []).length, 1)
  assert.match(main, /startFrameProbe = \(\): void => \{\s*if \(frameProbeTimer !== null \|\| !frameProbeAllowed\(\)\) return;?\s*frameProbeTimer = setInterval\(frameProbeTick, 1_000\);?\s*\};?$/m)
  assert.match(main, /win\.on\('show', \(\) => \{\s*startFrameProbe\(\);?\s*\}\);?\s*win\.on\('restore', \(\) => \{\s*startFrameProbe\(\);?\s*\}\);?\s*win\.on\('focus', \(\) => \{\s*startFrameProbe\(\);?\s*\}\);?\s*win\.on\('hide', \(\) => \{\s*stopFrameProbe\(\);?\s*\}\);?\s*win\.on\('minimize', \(\) => \{\s*stopFrameProbe\(\);?\s*\}\);?\s*win\.on\('blur', \(\) => \{\s*stopFrameProbe\(\);?\s*\}\);?$/m)
  assert.match(main, /win\.webContents\.on\('did-stop-loading', \(\) => \{\s*startFrameProbe\(\);?\s*\}\);?$/m)
  assert.match(main, /win\.on\('closed', \(\) => \{[\s\S]*?stopFrameProbe\(\);?$/m)
  assert.match(main, /win\.webContents\.on\('did-start-loading', \(\) => \{[\s\S]*?stopFrameProbe\(\);?$/m)
  assert.match(main, /win\.webContents\.on\('did-finish-load', \(\) => \{[\s\S]*?startFrameProbe\(\);?$/m)
  // Forced-exit paths release the idempotent host-root lease.
  assert.match(main, /process\.on\('exit', \(\) => \{\s*releaseHostRootLease\('process-exit'\);?\s*\}\);?$/m)
  assert.match(main, /releaseHostRootLease\('退出清理超时'\);?\s*console\.error\('\[dsh-chamber\] 退出清理超时[\s\S]*?app\.exit\(1\);?$/m)
  assert.match(main, /releaseHostRootLease\('fatal-main-error'\);?\s*try \{\s*app\.exit\(1\);?$/m)
  // Inspection tokens are cancelled on explicit-confirm cancel and before-quit superseded paths.
  assert.match(main, /if \(!confirmed\) \{\s*if \(inspection\.installToken !== undefined\) quitTaskProtection\.cancel\(inspection\.installToken\);?$/m)
  assert.match(main, /if \(superseded\(\)\) \{\s*if \(activity\.installToken !== undefined\) quitTaskProtection\.cancel\(activity\.installToken\);?\s*resumeSupersededQuit\(\);?$/m)
})

test('Windows caption UI: private desktop channels with sender guards, 1280x820 window, context menu, menu items', () => {
  // Window outer size/min size (upstream createWindow 1280x820 / min 520x600; Swift WindowMetrics parity).
  assert.match(main, /const win = new BrowserWindow\(\{\s*width: 1280,\s*height: 820,\s*minWidth: 520,\s*minHeight: 600,/)
  assert.deepEqual(WINDOWS_UI_CHANNELS, {
    windowsAppearance: 'dsh-desktop:windows-appearance',
    windowsMenu: 'dsh-desktop:windows-menu',
    localeChanged: 'dsh-desktop:locale-changed',
  }, 'private Windows UI channel literals mirror the upstream DESKTOP_IPC subset')
  assert.match(main, /ipcMain\.handle\(\s*WINDOWS_UI_CHANNELS\.windowsMenu,\s*trustedIpc\(\(name: unknown, x: unknown, y: unknown\) => \{/)
  assert.match(main, /ipcMain\.on\(\s*WINDOWS_UI_CHANNELS\.windowsAppearance,\s*\(event, _language: unknown, color: unknown, symbolColor: unknown\) => \{/)
  assert.match(main, /ipcMain\.on\(WINDOWS_UI_CHANNELS\.localeChanged, \(event, next: unknown\) => \{/)
  assert.match(main, /const isTrustedWindowUiEvent = \(event: IpcMainEvent\): boolean => \{[\s\S]*?event\.sender !== win\.webContents[\s\S]*?frame === win\.webContents\.mainFrame && isTrustedRendererUrl\(frame\.url, rendererOrigin\)/,
    'Windows UI events accept only the main window main frame on the trusted shell origin')
  assert.match(main, /setTitleBarOverlay\(\{ color, symbolColor \}\)/, 'windowsAppearance drives the real titleBarOverlay')
  assert.match(main, /desktop menu: invalid popup request/, 'windowsMenu validates name/x/y bounds')
  const appItemsAt = main.indexOf('const applicationMenuItems = (): MenuItemConstructorOptions[] => {')
  assert.notEqual(appItemsAt, -1, 'application menu builder is gone')
  const appItems = balancedBlock(main, appItemsAt)
  for (const marker of [
    'formatShellCopy(copy.menuAbout, APP_DISPLAY_NAME)',
    'copy.menuCheckUpdates',
    'copy.menuEndTimedKeepAwake',
    'copy.menuTimedKeepAwake',
    'formatShellCopy(copy.menuQuit, APP_DISPLAY_NAME)',
  ]) assert.ok(appItems.includes(marker), 'application menu missing ' + marker)
  assert.match(appItems, /id: 'dsh-settings-open',\s*label: copy\.menuSettings,\s*enabled: settingsAction\?\.enabled === true/, 'Settings enabled via the shortcuts bridge')
  assert.match(appItems, /const settingsAvailable = mainWindow !== null && !mainWindow\.isDestroyed\(\);?\s*const settingsAction = shortcutsBridge\?\.settingsMenuAction\(\{\s*available: settingsAvailable,/, 'Settings available mirrors upstream enteredWorkspace (live main window; chamber has no Welcome/mandatory gate)')
  assert.match(appItems, /click: \(\) => \{\s*settingsAction\?\.click\(\);?\s*\}/, 'Settings click uses the bridge safe action')
  assert.match(appItems, /\.\.\.\(settingsAction\?\.accelerator === undefined \? \{\} : \{ accelerator: settingsAction\.accelerator \}\),/, 'Settings item exposes the active shortcuts binding accelerator')
  assert.match(appItems, /role: 'toggleDevTools', label: copy\.menuToggleDevTools/, 'Toggle DevTools follows upstream')
  assert.match(appItems, /\.\.\.\(development\s+\? \[\s*\{ label: copy\.menuReloadPage, role: 'reload' as const \},/)
  assert.match(appItems, /label: copy\.menuRestartAppHost,/, 'dev restart item present under !app.isPackaged')
  assert.match(appItems, /if \(quitRequested \|\| quitConfirmed\) return;?\s*void relaunchForRecovery\(false\);?$/m, 'dev restart reuses the cleanup+relaunch path')
  assert.match(appItems, /const development = !app\.isPackaged;?$/m, 'dev items follow upstream development = !app.isPackaged')
  assert.doesNotMatch(appItems, /cliCommandMenu|command manager|commandManager/, 'CLI command menu is not faked without command management')
  assert.match(main, /updater\.checkNow\(\)\.then\(/, 'Check for Updates uses the existing update controller (no update dialog)')
  assert.match(main, /formatShellCopy\(copy\.aboutVersion, app\.getVersion\(\)\)/, 'About dialog shows the app version')
  const editItemsAt = main.indexOf('const editMenuItems = (): MenuItemConstructorOptions[] => {')
  assert.notEqual(editItemsAt, -1, 'edit menu builder is gone')
  const editItems = balancedBlock(main, editItemsAt)
  for (const [label, key] of [
    ['copy.menuUndo', 'Z'], ['copy.menuRedo', 'Y'], ['copy.menuCut', 'X'], ['copy.menuCopy', 'C'],
    ['copy.menuPaste', 'V'], ['copy.menuDelete', 'Delete'], ['copy.menuSelectAll', 'A'],
  ] as const) {
    assert.ok(editItems.includes(label) && editItems.includes("'" + key + "'"), label + ' -> ' + key + ' missing')
  }
  assert.match(main, /function sendEditingKey\(keyCode: string, modifiers: Array<'control'>\): void \{[\s\S]*?sendInputEvent\(\{ type: 'keyDown', keyCode, modifiers \}\)[\s\S]*?sendInputEvent\(\{ type: 'keyUp', keyCode, modifiers \}\)/,
    'Edit menu sends real editor-owned key events (upstream sendEditingKey)')
  assert.match(main, /if \(editingKeyTarget === win\.webContents\) \{\s*shortcuts\.resetInput\(\);?\s*win\.webContents\.setIgnoreMenuShortcuts\(true\);?\s*return;?\s*\}/,
    'synthetic editing keys bypass the shortcut gate (upstream editingInput)')
  // Native context menu (upstream webContents context-menu): editable roles or selection copy.
  const ctxAt = main.indexOf("win.webContents.on('context-menu'")
  assert.notEqual(ctxAt, -1, 'context-menu handler is gone')
  const ctx = balancedBlock(main, ctxAt)
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) {
    assert.ok(ctx.includes("localized('" + role + "'"), 'context menu missing ' + role)
  }
  assert.match(ctx, /params\.isEditable[\s\S]*?params\.selectionText\.length > 0/, 'editable menu vs selection-copy branch')
  assert.match(ctx, /process\.platform === 'win32' \? \{ label \} : \{\}/, 'win32 localizes role labels (upstream)')
  assert.match(ctx, /accelerator: ''/, 'empty accelerator suppresses Electron default shortcut labels')
})

test('debug mode + microphone + keep-awake visibility + focus nudge + overlay badge hook', () => {
  // Debug mode: runtime DevTools open/close with honest isDevToolsOpened read-back + startup replay.
  assert.match(main, /setDebugMode: enabled => applyDebugMode\(enabled\)/)
  assert.match(main, /target\.openDevTools\(\{ mode: 'detach' \}\)/)
  assert.match(main, /target\.closeDevTools\(\)/)
  assert.match(main, /isDevToolsOpened\(\)/)
  assert.match(main, /applyDebugRuntime\(\{ enabled: debugEnabled, \.\.\.readBack \}\)/,
    'startup replay feeds the measured read-back into the shell-core debugRuntime projection')
  assert.match(main, /if \(settingsLoad\.state === 'corrupt'\)/, 'corrupt settings skip debug replay')
  // Permissions follow upstream: non-media request/check allow Electron defaults; media delegates to the pure audio-only predicates.
  assert.match(main, /setPermissionRequestHandler\(\(wc, permission, callback, details\) => \{\s*if \(permission !== 'media'\) \{\s*callback\(true\);?\s*return;?\s*\}[\s\S]*?allowsMicrophoneRequest\(\{/)
  assert.match(main, /setPermissionCheckHandler\(\(wc, permission, requestingOrigin, details\) => \{\s*if \(permission !== 'media'\) return true;?[\s\S]*?allowsMicrophoneCheck\(\{/)
  assert.doesNotMatch(main, /isChamberPermissionGranted|CHAMBER_PERMISSION_ALLOWLIST/, 'chamber deny-by-default permission path is removed')
  const origin = 'http://127.0.0.1:17500'
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingUrl: origin + '/', mediaTypes: ['audio'], controlPlaneOrigin: origin }), true)
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingUrl: origin + '/', mediaTypes: ['video'], controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingUrl: origin + '/api/i/x/', mediaTypes: ['audio'], controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: false, isMainFrame: true, requestingUrl: origin + '/', mediaTypes: ['audio'], controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: true, isMainFrame: false, requestingUrl: origin + '/', mediaTypes: ['audio'], controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneRequest({ permission: 'geolocation', isPrimaryContents: true, isMainFrame: true, requestingUrl: origin + '/', controlPlaneOrigin: origin }), true, 'non-media request follows Electron default')
  assert.equal(allowsMicrophoneRequest({ permission: 'clipboard-read', isPrimaryContents: false, isMainFrame: false, requestingUrl: 'https://evil.example/', controlPlaneOrigin: origin }), true, 'non-media ignores media-only guards')
  assert.equal(allowsMicrophoneCheck({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingOrigin: origin, mediaType: 'audio', controlPlaneOrigin: origin }), true)
  assert.equal(allowsMicrophoneCheck({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingOrigin: origin, mediaType: 'video', controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneCheck({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingOrigin: 'http://127.0.0.1:17501', mediaType: 'audio', controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneCheck({ permission: 'media', isPrimaryContents: true, isMainFrame: false, requestingOrigin: origin, mediaType: 'audio', controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneCheck({ permission: 'geolocation', isPrimaryContents: true, isMainFrame: true, requestingOrigin: origin, controlPlaneOrigin: origin }), true, 'non-media check follows Electron default')
  assert.equal(isPrimaryMicrophoneContents(null, undefined), false, 'missing wc must not match a missing primary window')
  assert.equal(isPrimaryMicrophoneContents(undefined, null), false)
  assert.equal(isPrimaryMicrophoneContents(null, null), false)
  const primaryContents = { id: 1 }
  assert.equal(isPrimaryMicrophoneContents(primaryContents, primaryContents), true)
  assert.equal(isPrimaryMicrophoneContents({ id: 2 }, primaryContents), false)
  assert.equal(isPrimaryMicrophoneContents(primaryContents, null), false)
  // keep-awake visibility gate (Swift reconcileKeepAwake): setting intent != held blocker.
  assert.match(main, /applyKeepAwakeBlocker\(keepAwakeRequested && keepAwakeWindowVisible\(\)\)/)
  assert.match(main, /win\.on\('show', \(\) => \{\s*reconcileKeepAwake\(\);?\s*\}\);?$/m)
  assert.match(main, /win\.on\('hide', \(\) => \{\s*reconcileKeepAwake\(\);?\s*\}\);?$/m)
  assert.match(main, /win\.on\('minimize', \(\) => \{\s*reconcileKeepAwake\(\);?\s*\}\);?$/m)
  assert.match(main, /win\.on\('restore', \(\) => \{\s*reconcileKeepAwake\(\);?\s*\}\);?$/m)
  assert.match(main, /endTimedKeepAwake\(\)/, 'timed keep-awake uses an independent timer/blocker')
  // P2-4: updater owns the single focus source (app-level 'browser-window-focus');
  // main's window focus handler must not send a duplicate noteActivity('focus').
  assert.doesNotMatch(main, /noteUpdaterFocus|noteActivity\('focus'\)/)
  const updaterSource = code(join(DESKTOP, 'updater.ts'))
  assert.equal((updaterSource.match(/app\.on\('browser-window-focus'/g) ?? []).length, 1,
    'updater app-level focus listener is the single focus source')
  assert.match(updaterSource, /if \(lastCheckCompletedAt === null\) return/,
    'focus/resume must not bypass the 15s first-check delay')
  // Badge hook: main supplies the taskbar overlay setter to electron-edges.
  const edgesHost = balancedBlock(main, main.indexOf('const edges = createElectronEdges({'))
  assert.match(edgesHost, /setTaskbarOverlayBadge: applyTaskbarOverlayBadge,/)
  assert.match(main, /function applyTaskbarOverlayBadge\(count: number\): HostSetBadgeResult \{[\s\S]*?win\.setOverlayIcon\(null, ''\)[\s\S]*?createFromBuffer\(renderOverlayBadgePng\(label\), \{ scaleFactor: 2 \}\)[\s\S]*?win\.setOverlayIcon\(image, String\(count\)\)/)
})

test('session-todo tray contract: validation, label projection, document binding, handlers, document-scoped clearing', () => {
  assert.equal(main.split('IPC_CHANNELS.SESSION_TODO_MENU_PUBLISH').length - 1, 1,
    'SESSION_TODO_MENU_PUBLISH referenced exactly once on the main side')
  assert.equal(main.split('IPC_CHANNELS.SESSION_TODO_MENU_OPEN').length - 1, 1,
    'SESSION_TODO_MENU_OPEN referenced exactly once on the main side')
  assert.match(main, /ipcMain\.handle\(\s*SESSION_TODO_DOCUMENT_CHANNEL,\s*trustedIpc\(\(\) => sessionTodoDocumentId\),?\s*\)/,
    'preload fetches the current main-issued document id from a trusted private channel')
  assert.match(main, /ipcMain\.handle\(\s*IPC_CHANNELS\.SESSION_TODO_MENU_PUBLISH,\s*trustedIpc\(\(payload: unknown\) => \{\s*const binding = parseSessionTodoPublish\(payload\);?\s*if \(binding === null\) return false;?\s*if \(!sessionTodoDocumentMatches\(binding, sessionTodoDocumentId\)\) return false;?\s*sessionTodoSnapshot = binding;?\s*refreshTrayMenu\(\);?\s*return true;?\s*\}\),?\s*\)/,
    'publish accepts only { documentId, snapshot } for the current document generation')
  assert.match(main, /win\.webContents\.send\(IPC_CHANNELS\.SESSION_TODO_MENU_OPEN, target\)/)
  assert.match(main, /function openSessionTodoTarget\(target: SessionTodoOpenTarget\): void \{[\s\S]*?if \(!sessionTodoSelectionAllowed\(sessionTodoSnapshot, sessionTodoDocumentId, target\)\) return;?$/m,
    'tray clicks double-check current document generation + snapshot target')
  assert.match(main, /function refreshTrayMenu\(\): void \{[\s\S]*?sessionTodoDocumentMatches\(sessionTodoSnapshot, sessionTodoDocumentId\)/,
    'tray menu renders only a snapshot bound to the current document')
  assert.match(main, /function rotateSessionTodoDocument\(\): void \{\s*sessionTodoDocumentId = randomUUID\(\);?$/m,
    'each top-level navigation/reload rotates the document generation')
  assert.match(main, /function invalidateSessionTodoDocument\(\): void \{\s*sessionTodoDocumentId = null;?$/m)
  assert.match(main, /win\.webContents\.on\('did-start-navigation', navigation => \{\s*if \(mainWindow !== win \|\| !navigation\.isMainFrame \|\| navigation\.isSameDocument\) return;?\s*fileTransfers\.retireDocument\(\);?\s*rotateSessionTodoDocument\(\);?\s*\}\);?$/m,
    'main-frame navigation/reload rotates and drops the old document snapshot')
  assert.match(main, /win\.on\('closed', \(\) => \{[\s\S]*?invalidateSessionTodoDocument\(\);?$/m,
    'window close invalidates the document binding and rebuilds the tray')
  assert.match(main, /win\.webContents\.on\('render-process-gone',[\s\S]*?invalidateSessionTodoDocument\(\);?$/m,
    'renderer gone clears the document-bound snapshot')
  assert.match(preload, /const SESSION_TODO_DOCUMENT_CHANNEL = 'dsh-desktop:session-todo-document-id';?$/m)
  assert.equal(SESSION_TODO_DOCUMENT_CHANNEL, 'dsh-desktop:session-todo-document-id', 'main/preload private channel literal stays in lockstep')
  assert.match(preload, /publish: async snapshot => \{\s*const documentId = await resolveSessionTodoDocumentId\(\);?\s*if \(documentId === null\) return false;?\s*return ipcRenderer\.invoke\('dsh-chamber:session-todo-menu-publish', \{ documentId, snapshot \}\);?\s*\},/,
    'preload sends the private wrapper to main; the page A-bridge surface is unchanged')
  // P3-2: id is fetched eagerly at preload load, not only on the first publish.
  const eagerIdAt = preload.indexOf('void resolveSessionTodoDocumentId()')
  assert.ok(eagerIdAt > 0 && eagerIdAt < preload.indexOf('function sessionTodoMenuApi'),
    'preload requests the document id at document load to close the old-document first-publish race')
  assert.equal((preload.match(/void resolveSessionTodoDocumentId\(\);?$/gm) ?? []).length, 1,
    'exactly one eager id request; publish awaits the same promise')

  const base = {
    sourceId: 's', sourceFingerprint: 'f', sessionId: 'id',
    title: '  Task  ', sourceLabel: ' Remote ', kind: 'approval', stale: false,
  }
  const parsed = parseSessionTodoSnapshot({ items: [base], remaining: 0 })
  assert.deepEqual(parsed, { items: [base], remaining: 0 })
  assert.equal(parseSessionTodoSnapshot({ items: [base], remaining: 1 }), null, 'remaining > 0 requires 8 items')
  assert.equal(parseSessionTodoSnapshot({ items: [base], remaining: -1 }), null)
  assert.equal(parseSessionTodoSnapshot({ items: 'x', remaining: 0 }), null)
  assert.equal(parseSessionTodoSnapshot(null), null)
  assert.equal(parseSessionTodoSnapshot({ items: [{ ...base, kind: 'other' }], remaining: 0 }), null)
  assert.equal(parseSessionTodoSnapshot({ items: [{ ...base, title: '' }], remaining: 0 }), null)
  assert.equal(parseSessionTodoSnapshot({ items: [{ ...base, title: 'x'.repeat(257) }], remaining: 0 }), null)
  assert.equal(parseSessionTodoSnapshot({ items: Array.from({ length: 9 }, () => base), remaining: 0 }), null)
  const eight = Array.from({ length: 8 }, (_, index) => ({ ...base, sessionId: 'id-' + index }))
  assert.equal(parseSessionTodoSnapshot({ items: eight, remaining: 3 })?.remaining, 3)
  const labelSnapshot = parseSessionTodoSnapshot({ items: [{ ...base, title: '  Review   this  ', sourceLabel: 'My  Server' }], remaining: 0 })
  assert.ok(labelSnapshot !== null)
  assert.equal(sessionTodoMenuLabel(labelSnapshot.items[0]!, shellStrings('zh-CN')), 'Review this · 等待审批 · My Server')
  const staleSnapshot = parseSessionTodoSnapshot({ items: [{ ...base, stale: true }], remaining: 0 })
  assert.ok(staleSnapshot !== null)
  assert.equal(sessionTodoMenuLabel(staleSnapshot.items[0]!, shellStrings('en')), 'Task · Awaiting approval · Remote · Status may be out of date')
  assert.equal(sessionTodoSnapshotContains(labelSnapshot, { sourceId: 's', sourceFingerprint: 'f', sessionId: 'id' }), true)
  assert.equal(sessionTodoSnapshotContains(labelSnapshot, { sourceId: 's', sourceFingerprint: 'f', sessionId: 'other' }), false)
  assert.equal(sessionTodoSnapshotContains(null, { sourceId: 's', sourceFingerprint: 'f', sessionId: 'id' }), false)

  // F22: late publish/click from an old document generation must be rejected.
  const target = { sourceId: 's', sourceFingerprint: 'f', sessionId: 'id' }
  const otherTarget = { sourceId: 's', sourceFingerprint: 'f', sessionId: 'other' }
  const current = parseSessionTodoPublish({ documentId: 'doc-new', snapshot: labelSnapshot })
  const old = parseSessionTodoPublish({ documentId: 'doc-old', snapshot: labelSnapshot })
  assert.ok(current !== null && old !== null)
  assert.equal(parseSessionTodoPublish(labelSnapshot), null, 'unwrapped legacy snapshot is rejected')
  assert.equal(parseSessionTodoPublish({ documentId: '', snapshot: labelSnapshot }), null)
  assert.equal(parseSessionTodoPublish({ documentId: 'x'.repeat(129), snapshot: labelSnapshot }), null)
  assert.equal(parseSessionTodoPublish({ documentId: 'doc-new', snapshot: { items: 'x', remaining: 0 } }), null)
  assert.equal(parseSessionTodoPublish(null), null)
  assert.equal(sessionTodoDocumentMatches(current, 'doc-new'), true)
  assert.equal(sessionTodoDocumentMatches(old, 'doc-new'), false, 'old-document late publish cannot bind to the current document')
  assert.equal(sessionTodoDocumentMatches(current, null), false, 'before a navigation generation exists every publish is rejected')
  assert.equal(sessionTodoSelectionAllowed(current, 'doc-new', target), true)
  assert.equal(sessionTodoSelectionAllowed(old, 'doc-new', target), false, 'old-document snapshot click is rejected')
  assert.equal(sessionTodoSelectionAllowed(current, 'doc-other', target), false, 'click after document rotation is rejected')
  assert.equal(sessionTodoSelectionAllowed(current, 'doc-new', otherTarget), false, 'click on a stale/unknown target is rejected')
  assert.equal(sessionTodoSelectionAllowed(null, 'doc-new', target), false)
})

test('native file actions/drag wiring + combined will-download gate + crash report hook', () => {
  assert.match(main, /const fileTransfers = createFileTransfers\(\{[\s\S]*?getMainWindow: \(\) => mainWindow,[\s\S]*?getLocalHost: \(\) => controlPlane\?\.localHostIpc \?\? null,/)
  assert.match(main, /fileTransfers\.install\(trustedIpc, rendererOrigin\)/)
  assert.match(main, /fileTransfers\.installDownloadGate\(session\.defaultSession\)/)
  for (const key of ['fileSave', 'fileReveal', 'clipboardImageRead', 'fileDragPrepare', 'fileDragCancel', 'fileDragStart', 'fileDragRelease']) {
    assert.equal(transfers.split('DESKTOP_FILE_CHANNELS.' + key).length - 1, 1,
      key + ' must be referenced exactly once on the main side')
    assert.match(transfers, new RegExp(String.raw`ipcMain\.handle\(\s*DESKTOP_FILE_CHANNELS\.${key},\s*trustedIpc\(`),
      key + ' must be registered behind trustedIpc')
  }
  const gateStart = transfers.indexOf('defaultSession.on(\'will-download\'')
  assert.notEqual(gateStart, -1, 'combined will-download gate is gone')
  const gate = balancedBlock(transfers, gateStart)
  assert.match(gate, /if \(handleFileSaveDownload\(\(\) => event\.preventDefault\(\), item, contents\)\) return;?$/m,
    'file-save requests are matched before the browser download gate')
  assert.match(gate, /if \(owner !== null && !owner\.isDestroyed\(\) && contents === owner\.webContents\) \{\s*if \(!isAllowedMainPageDownloadUrl\(item\.getURL\(\)\)\) \{\s*event\.preventDefault\(\);?\s*return;?\s*\}/,
    'main-page http(s)/blob downloads are allowed; browser-guest/other downloads stay cancelled')
  assert.match(gate, /const name = resolveMainPageDownloadName\(item\.getFilename\(\)\);?$/m,
    'main-page ordinary downloads use the Swift-equivalent sanitized filename')
  assert.match(gate, /const downloadsDir = app\.getPath\('downloads'\);?\s*ensureDownloadsDirectory\(downloadsDir\);?$/m, 'main-page ordinary downloads create the Downloads directory first')
  assert.match(gate, /const destination = reserveUniqueDownloadPath\(downloadsDir, name\);?$/m,
    'main-page ordinary downloads silently reserve a unique Downloads path (no save dialog)')
  assert.match(gate, /item\.setSavePath\(destination\);?$/m)
  assert.match(gate, /item\.once\('done', \(_event, state\) => \{\s*if \(state !== 'completed'\) cleanupReservedFile\(destination\);?\s*\}\);?$/m,
    'non-completed ordinary downloads clean up only after done')
  assert.match(gate, /let reservedDestination: string \| null = null;?[\s\S]*?const destination = reserveUniqueDownloadPath\(downloadsDir, name\);?\s*reservedDestination = destination;?\s*item\.setSavePath\(destination\);?[\s\S]*?catch \(error\) \{[\s\S]*?if \(reservedDestination !== null\) cleanupReservedFile\(reservedDestination\);?\s*console\.error\('\[dsh-chamber\] 主页面下载落盘路径准备失败：'/,
    'setSavePath/preparation throws clean up the reservation before preventDefault/cancel')
  assert.doesNotMatch(gate, /setSaveDialogOptions/,
    'ordinary main-page downloads never rely on Chromium default save dialog; explicit fileSave keeps it')
  assert.doesNotMatch(transfers, /isAllowedBrowserDownloadUrl\(/, 'old same-origin-blob-only main gate is gone')
  const mainPageAt = transfers.indexOf('function isAllowedMainPageDownloadUrl(')
  assert.notEqual(mainPageAt, -1, 'main-page download scheme predicate is gone')
  const mainPage = balancedBlock(transfers, mainPageAt)
  assert.match(mainPage, /protocol === 'http:' \|\| protocol === 'https:' \|\| protocol === 'blob:'/, 'Swift WebDownloads http(s)/blob implicit policy')
  assert.doesNotMatch(mainPage, /data:|file:/, 'other schemes stay rejected')
  const saveAt = transfers.indexOf('function handleFileSaveDownload(')
  assert.notEqual(saveAt, -1)
  const save = balancedBlock(transfers, saveAt)
  assert.match(save, /isFileDownloadRequestUrl\(url\)/)
  assert.match(save, /contents !== entry\.owner\.webContents[\s\S]*?preventDefault\(\);?[\s\S]*?item\.cancel\(\);?$/m,
    'foreign download owners are rejected')
  assert.match(save, /entry\.request\.mode === 'saveAs'[\s\S]*?setSaveDialogOptions\(\{[\s\S]*?showOverwriteConfirmation[\s\S]*?createDirectory/)
  assert.match(save, /const downloadsDir = app\.getPath\('downloads'\);?\s*ensureDownloadsDirectory\(downloadsDir\);?[\s\S]*?reserveUniqueDownloadPath\(downloadsDir, name\)/)
  assert.match(save, /item\.setSavePath\(destination\)/)
  assert.match(save, /item\.once\('done', \(_event, state\) => \{[\s\S]*?state === 'completed'[\s\S]*?cleanupReservedFile\(entry\.reserved\)[\s\S]*?File download interrupted/,
    'done states map to saved/cancelled/interrupted, cleaning reserved files only after done')
  const settleAt = transfers.indexOf('function settlePendingFileSave(')
  assert.notEqual(settleAt, -1)
  const settle = transfers.slice(settleAt, transfers.indexOf('function cancelPendingFileSave(', settleAt))
  assert.doesNotMatch(settle, /removeReservedDownloadFile\(/,
    'timeout/abort/cancel must not delete the reserved file while Chromium holds it open')
  assert.match(settle, /entry\.item\?\.cancel\(\);?$/m,
    'settle cancels the active download item')
  assert.match(settle, /if \(entry\.item === null\) cleanupReservedFile\(entry\.reserved\);?$/m,
    'settle only cleans immediately when no download item ever existed')
  const cleanupAt = transfers.indexOf('function cleanupReservedFile(')
  assert.notEqual(cleanupAt, -1)
  assert.match(balancedBlock(transfers, cleanupAt), /removeReservedDownloadFile\(reserved\)/)
  assert.match(transfers, /win\.webContents\.downloadURL\(url\)/, 'file-save starts the native download')
  assert.match(transfers, /win\.webContents\.startDrag\(\{ file, icon \}\)/, 'fileDragStart hands the verified temp file to OS drag')
  assert.match(transfers, /app\.getFileIcon\(prepared, \{ size: 'normal' \}\)/)
  assert.match(transfers, /fileDragFiles = new DragFiles\(app\.getPath\('temp'\), \{\s*onExpire: handle => \{\s*fileDragIcons\.delete\(handle\);?\s*borrowedDragFiles\.delete\(handle\)/,
    'idle expiry drops both the icon and the borrowed-file identity')
  assert.match(transfers, /async function disposeFileTransfers\(\): Promise<void> \{[\s\S]*?ipcMain\.removeHandler\(channel\)[\s\S]*?files\.dispose\(\)/,
    'quit cleanup aborts preparations, removes handlers and disposes DragFiles')
  const cleanup = balancedBlock(main, main.indexOf('function runQuitCleanupChain()'))
  assert.match(cleanup, /fileTransfers\.dispose\(\)/, 'quit cleanup chain disposes native file transfers')
  // Crash report A4 (keeps fatal-report.log): write + prune a crash-<ISO>-<source>.log per fatal.
  const fatalStart = main.indexOf('function noteFatalReport(')
  assert.notEqual(fatalStart, -1)
  const fatal = balancedBlock(main, main.indexOf('): FatalReportNote {', fatalStart))
  assert.match(fatal, /writeCrashReportSync\(logsDir, \{/)
  assert.match(fatal, /pruneCrashReportsSync\(logsDir\)/)
  assert.match(fatal, /rendererConsole: consoleTail === '' \? \[\] : consoleTail\.split\('\\n'\)\.filter\(Boolean\)/)
  assert.match(fatal, /electron: process\.versions\.electron \?\? ''/)
  assert.match(fatal, /recordFatalReport\(/, 'the existing fatal-report.log path stays intact')
  assert.match(fatal, /if \(input\.crashReport !== false\) \{/, 'crash-*.log write is gated per event')
  assert.match(fatal, /latestCrashReportPath = crashReportPath;?$/m,
    'the written crash report path is recorded for recovery actions/Help')
  assert.match(main, /crashReport: shouldWriteRendererGoneCrashReport\(details\.reason, quitRequested\)/,
    'renderer-gone writes crash-*.log only for real abnormal exits (not clean-exit/quit)')
  assert.match(main, /event: 'child-process-gone',[\s\S]*?crashReport: false,/,
    'GPU/Utility child-process-gone keeps fatal-report.log but never pollutes crash-*.log')
  assert.match(fatal, /return crashReportPath === undefined \? \{ line \} : \{ line, crashReportPath \};?$/m,
    'noteFatalReport returns the crash report path alongside the legacy fatal-report line')
})

test('G-01 update install task protection: authorizeInstall hook, update-pending before-quit leg, refusal/cancel semantics', () => {
  // Updater wiring: the explicit restartAndInstall path authorizes through main's hook.
  const updaterAt = main.indexOf('const updater = createUpdateController({')
  assert.notEqual(updaterAt, -1, 'createUpdateController call is gone')
  const updaterOptions = balancedBlock(main, updaterAt)
  assert.match(updaterOptions, /authorizeInstall: authorizeUpdateInstall,/,
    'updater authorizeInstall is wired to main task protection')
  const authorizeAt = main.indexOf('async function authorizeUpdateInstall(): Promise<InstallAuthorizationResult> {')
  assert.notEqual(authorizeAt, -1, 'authorizeUpdateInstall hook is gone')
  const authorize = balancedBlock(main, authorizeAt)
  assert.match(authorize, /quitTaskProtection\.inspect\('inspect', true\)/,
    'explicit restart inspects active tasks with an install token (host returns scheduledTasks:false for inspect)')
  assert.doesNotMatch(authorize, /inspection\.scheduledTasks/,
    'explicit restart follows Swift authorize includingReminders=false: activeTasks only; reminders belong to quit/recovery inspections')
  assert.match(authorize, /if \(inspection\.activeTasks\) \{\s*const confirmed = await confirmUpdateTasks\(copy\);?[\s\S]*?if \(!confirmed\) \{\s*if \(inspection\.installToken !== undefined\) quitTaskProtection\.cancel\(inspection\.installToken\);?[\s\S]*?if \(pendingSignalQuit\) resumeConcurrentQuit = true;?\s*return \{ ok: false, error: 'update-tasks-cancelled' \};?\s*\}/,
    'active/scheduled tasks prompt a confirmation; cancellation does not prepare and replays any paused quit in finally')
  assert.match(authorize, /const token = inspection\.installToken;?$/m)
  assert.match(authorize, /await quitTaskProtection\.prepare\(token\)/,
    'confirmation precedes prepare(token)')
  assert.match(authorize, /quitTaskProtection\.cancel\(token\);?[\s\S]*?const code = updateTaskErrorCode\(error\);?$/m, 'prepare failure cancels the token')
  assert.match(authorize, /return \{ ok: false, error: updateTaskRefusalDetail\(code, copy\) \};?$/m,
    'refusal returns the localized detail to updater')
  assert.match(authorize, /updateInstallAuthorized = true;?\s*updateTasksPrepared = true;?$/m,
    'success marks the module-level authorized/prepared state')
  assert.match(authorize, /abort: \(\) => \{\s*updateInstallAuthorized = false;?\s*updateTasksPrepared = false;?\s*quitTaskProtection\.cancel\(token\);?[\s\S]*?queueMicrotask/,
    'abort releases the flags, cancels the task handoff, and replays a paused quit after arming failure')
  // Confirmation dialog: default safe button = Install Later (cancelId/defaultId 1).
  const confirmAt = main.indexOf('async function confirmUpdateTasks(copy: ShellStrings): Promise<boolean> {')
  assert.notEqual(confirmAt, -1, 'update task confirmation helper is gone')
  const confirm = balancedBlock(main, confirmAt)
  assert.match(confirm, /title: copy\.updateTasksTitle/)
  assert.match(confirm, /detail: copy\.updateTasksConfirm/)
  assert.match(confirm, /buttons: \[copy\.updateTasksInstall, copy\.updateTasksLater\]/)
  assert.match(confirm, /defaultId: 1,\s*cancelId: 1,/, 'default/cancel is the safe Install Later choice')
  // Refusal dialog + error-code mapping (Swift UpdateTaskProtection.Refusal): main imports
  // the shared pure leaf; no local second switch implementation remains.
  assert.match(main, /import \{[^}]*\bupdateTaskErrorCode\b[^}]*\bupdateTaskRefusalDetail\b[^}]*\} from '\.\/recovery-task-protection\.ts';?$/um)
  assert.equal(main.indexOf('function updateTaskErrorCode('), -1)
  assert.equal(main.indexOf('function updateTaskRefusalDetail('), -1)
  const refusalDialogAt = main.indexOf('async function showUpdateTasksMessage(')
  assert.notEqual(refusalDialogAt, -1)
  const refusalDialog = balancedBlock(main, refusalDialogAt)
  assert.match(refusalDialog, /title: copy\.updateTasksTitle/)
  assert.match(refusalDialog, /buttons: \[copy\.aboutOk\]/)
  assert.match(main, /canStartLocal: \(\) => quitTaskProtection\.canStartLocal\(\(\) => assembly\.localSpawnGates\.canStartLocal\(\)\)/)
  // before-quit: update pending no longer bypasses task protection (even with quitConfirmation off).
  const beforeQuit = balancedBlock(main, main.indexOf("app.on('before-quit', async event => {"))
  assert.doesNotMatch(beforeQuit, /if \(!chamberSettings\.quitConfirmation \|\| \(quitFacts\?\.updateDownloadReady \?\? false\)\) \{/,
    'updateDownloadReady is not a direct exemption')
  assert.match(beforeQuit, /const updatePending = quitFacts\?\.updateDownloadReady \?\? false;?$/m)
  assert.match(beforeQuit, /if \(!updatePending && !chamberSettings\.quitConfirmation\) \{\s*finalizeAllowQuit\(false\);?\s*return;?$/m)
  assert.match(beforeQuit, /if \(\s*updatePending &&\s+quitTaskProtection\.handoffClaimed &&\s+\(updateInstallAuthorized \|\| updateTasksPrepared \|\| updaterQuitArmed\),?\s*\) \{[\s\S]*?finalizeAllowQuit\(false\);?\s*return;?\s*\}/,
    'authorized/prepared/armed explicit restart or a completed quit-leg prepare skips re-inspection')
  // P2: final allow paths resample update state and re-enter protection once on a late download.
  assert.match(beforeQuit, /const finalizeAllowQuit = \(reenter: boolean\): QuitFinalizationDecision => \{\s*const decision = finalizeQuitUpdateRace\(lateUpdateProtectionRetry,\s*\{\s*currentUpdateDownloadReady: \(\) => hostAssembly\?\.quitFacts\(\)\.updateDownloadReady \?\? false,\s*currentUpdateInstallReady: \(\) =>\s+quitTaskProtection\.handoffClaimed && \(updateInstallAuthorized \|\| updateTasksPrepared\),/,
    'quit finalization must resample both updateDownloadReady and install-prepared state')
  assert.match(beforeQuit, /retryProtection: \(\) => \{[\s\S]*?event\.preventDefault\(\);?[\s\S]*?lateUpdateProtectionRetry = true;?[\s\S]*?confirmingQuit = false;?[\s\S]*?app\.quit\(\);?[\s\S]*?\}/,
    'a late download enters before-quit protection once (reset confirmingQuit + app.quit re-entry)')
  assert.match(beforeQuit, /block: \(\) => \{[\s\S]*?event\.preventDefault\(\);?[\s\S]*?lateUpdateProtectionRetry = false;?[\s\S]*?confirmingQuit = false;?[\s\S]*?if \(!quitRequested\) showMainWindow\(\);?[\s\S]*?void showUpdateTaskRefusal\(new Error\('update-tasks-changed'\), copy\);?$/m,
    'a repeated late race refuses without looping, keeps the window and shows the update refusal')
  assert.match(beforeQuit, /if \(reasons\.length === 0\) \{[\s\S]*?confirmingQuit = false;?\s*finalizeAllowQuit\(true\);?$/m, 'no-reasons allow path resamples before quitting')
  assert.match(beforeQuit, /if \(response === 0\) \{\s*finalizeAllowQuit\(true\);?$/m, 'quit confirmation success path resamples before quitting')
  assert.match(beforeQuit, /await quitTaskProtection\.prepare\(token\);?\s*quitTaskProtection\.claimHandoff\(token\);?[\s\S]*?updateTasksPrepared = true;?[\s\S]*?confirmingQuit = false;?[\s\S]*?finalizeAllowQuit\(true\);?$/m, 'updatePending branch resamples/finalizes after prepare')
  assert.match(beforeQuit, /if \(confirmingQuit \|\| updateInstallAuthorizeInFlight\) \{\s*pendingSignalQuit = true;?\s*event\.preventDefault\(\);?\s*return;?\s*\}/,
    'quit confirmation and install authorization stay single-flight and record paused quit requests')
  assert.match(beforeQuit, /activity = await quitTaskProtection\.inspect\('quit', updatePending\)/,
    'update-pending quit requests an install token (scheduled reminders included)')
  assert.match(beforeQuit, /if \(updatePending\) \{[\s\S]*?console\.warn\('\[dsh-chamber\] 更新待装，退出任务事实不可得：', describeUnknownError\(error\)\);?\s*await showUpdateTaskRefusal\(error, copy\);?[\s\S]*?confirmingQuit = false;?\s*lateUpdateProtectionRetry = false;?\s*if \(!quitRequested\) showMainWindow\(\);?\s*return;?$/m,
    'unavailable task facts block the install-on-quit leg (no silent allow)')
  assert.match(beforeQuit, /if \(activity\.activeTasks \|\| activity\.scheduledTasks\) \{\s*const confirmed = await confirmUpdateTasks\(copy\);?[\s\S]*?if \(!confirmed\) \{\s*if \(activity\.installToken !== undefined\) quitTaskProtection\.cancel\(activity\.installToken\);?\s*confirmingQuit = false;?\s*lateUpdateProtectionRetry = false;?\s*if \(!quitRequested\) showMainWindow\(\);?[\s\S]*?if \(resumeSignalQuit\(\)\) return;?\s*return;?\s*\}/,
    'update-pending quit confirms along with scheduled reminders; cancel keeps the window and replays a paused quit')
  assert.match(beforeQuit, /quitTaskProtection\.cancel\(token\);?[\s\S]*?const code = updateTaskErrorCode\(error\);?[\s\S]*?await showUpdateTaskRefusal\(error, copy\);?$/m,
    'prepare failure refuses the quit and keeps the window')
  // Non-update quit leg still keeps the unavailable wait/force and quit-confirmation flows.
  assert.match(beforeQuit, /copy\.quitWaitButton, copy\.quitForceButton/)
  assert.match(beforeQuit, /copy\.quitConfirmTitle/)
  // F24 same-class: Force after unavailable task facts must use the final resample helper,
  // never set quitConfirmed directly and bypass late update protection.
  const forceAt = beforeQuit.indexOf('if (response === 1) {')
  assert.ok(forceAt > 0, 'Force branch must exist')
  const forceBranch = balancedBlock(beforeQuit, forceAt)
  assert.match(forceBranch, /finalizeAllowQuit\(true\);?$/m, 'Force routes through finalizeAllowQuit(true)')
  assert.doesNotMatch(forceBranch, /quitConfirmed\s*=\s*true/, 'Force must not set quitConfirmed directly')
  assert.doesNotMatch(forceBranch, /app\.quit\(\)/, 'Force must not call app.quit directly before the late-update resample')
  assert.ok(forceAt > beforeQuit.indexOf('const finalizeAllowQuit ='), 'finalizeAllowQuit is defined before the Force branch')
  assert.match(beforeQuit, /currentUpdateDownloadReady: \(\) => hostAssembly\?\.quitFacts\(\)\.updateDownloadReady \?\? false,/, 'Force reuses the late-update resample helper')
})

test('G-03/G-04/G-08/G-05: reveal receipt whitelist, main-page downloads, renderer-gone clear, Help menu', () => {
  // G-03 reveal handler: trusted sender + non-empty absolute string + receipt whitelist + existence;
  // reveal never reads file contents; success resolves undefined via shell.showItemInFolder.
  const revealAt = transfers.search(/DESKTOP_FILE_CHANNELS\.fileReveal,\s*trustedIpc\(\(target: unknown\) => \{/)
  assert.notEqual(revealAt, -1, 'fileReveal handler is gone')
  const reveal = balancedBlock(transfers, revealAt)
  assert.match(reveal, /typeof target !== 'string' \|\| target\.length === 0 \|\| !path\.isAbsolute\(target\)[\s\S]*?throw new Error\('Invalid reveal path'\);?$/m,
    'reveal requires a non-empty absolute string path')
  assert.match(reveal, /if \(!savedFileReceipts\.has\(target\) && !savedFileReceipts\.has\(resolved\)\) \{\s*throw new Error\('File is not available'\);?\s*\}/,
    'reveal only accepts paths from this document receipt whitelist')
  assert.match(reveal, /if \(!existsSync\(resolved\)\) \{[\s\S]*?throw new Error\('File is not available'\);?\s*\}/,
    'reveal verifies the path still exists')
  assert.match(reveal, /shell\.showItemInFolder\(resolved\);?$/m, 'reveal only shows the saved file in its folder')
  assert.doesNotMatch(reveal, /readFileSync|readFile\(|createReadStream/, 'reveal never reads file contents')
  assert.doesNotMatch(reveal, /openPath|openExternal/, 'reveal never opens/executes the file')
  const saveAt = transfers.indexOf('function handleFileSaveDownload(')
  const save = balancedBlock(transfers, saveAt)
  assert.match(save, /savedFileReceipts\.add\(savedPath\);?\s*savedFileReceipts\.add\(path\.resolve\(savedPath\)\);?$/m,
    'completed saves record the reveal receipt')
  const navAt = main.indexOf("win.webContents.on('did-start-navigation', navigation => {")
  const nav = balancedBlock(main, navAt)
  assert.match(nav, /fileTransfers\.retireDocument\(\);?$/m, 'navigation clears the document saved-file receipts')
  const goneAt = main.indexOf("win.webContents.on('render-process-gone', (_event, details) => {")
  assert.notEqual(goneAt, -1, 'render-process-gone handler is gone')
  const gone = balancedBlock(main, goneAt)
  assert.match(gone, /if \(mainWindow === win\) \{\s*fileTransfers\.retireDocument\(\);?\s*invalidateSessionTodoDocument\(\);?\s*\}/,
    'G-08/F22 renderer-gone clears document-scoped sessionTodo snapshot + receipts and invalidates the document generation')
  assert.match(gone, /fileTransfers\.retireDocument\(\);?[\s\S]*?stopFrameProbe\(\);?$/m, 'renderer-gone cleanup runs before recovery')
  // G-04 helper + gate behavior were locked in the file-actions test above; ensure helper precedes gate use.
  assert.ok(transfers.indexOf('function isAllowedMainPageDownloadUrl(') < transfers.indexOf('isAllowedMainPageDownloadUrl(item.getURL())'),
    'main-page scheme predicate is defined before use')
  // G-05 Help submenu → project homepage through the existing external-open budget/allowlist.
  assert.match(main, /const HELP_PAGE_URL = 'https:\/\/github\.com\/panzeyu2013\/dsh-chamber';?$/m,
    'Help page URL matches Swift AppDelegate.helpPageURL')
  const appItemsAt = main.indexOf('const applicationMenuItems = (): MenuItemConstructorOptions[] => {')
  const appItems = balancedBlock(main, appItemsAt)
  assert.match(appItems, /label: copy\.menuHelp,\s*submenu: \[/, 'Application menu has a Help submenu')
  assert.match(appItems, /formatShellCopy\(copy\.menuAppHelp, APP_DISPLAY_NAME\),\s*click: \(\) => \{\s*openExternally\(HELP_PAGE_URL\);?\s*\}/,
    'Help item opens the project homepage via openExternally (budget/allowlist kept)')
  assert.match(appItems, /label: copy\.menuShowLatestReport,\s*click: \(\) => \{\s*showLatestRecoveryReport\(\);?\s*\}/,
    'Help adds locate-latest-diagnostic-report (Swift addRecoveryItems parity)')
  assert.match(appItems, /label: copy\.menuOpenLogsFolder,\s*click: \(\) => \{\s*openRecoveryLogsFolder\(\);?\s*\}/,
    'Help adds open logs folder (controlled userData/logs path)')
  assert.match(appItems, /role: 'toggleDevTools', label: copy\.menuToggleDevTools/, 'Application menu follows upstream devtools entry')
  assert.match(appItems, /role: 'toggleDevTools', label: copy\.menuToggleDevTools[\s\S]*?label: copy\.menuHelp,/, 'Help stays after devtools separator')
})

test('task-102: SIGTERM/SIGINT use the full quit chain; child-frame did-start-loading cannot clear renderer state', () => {
  const signalAt = main.indexOf("for (const signal of ['SIGTERM', 'SIGINT'] as const) {")
  assert.notEqual(signalAt, -1, 'signal handlers are installed')
  const signal = balancedBlock(main, signalAt)
  assert.doesNotMatch(signal, /quitConfirmed\s*=\s*true/, 'SIGTERM/SIGINT must not pre-confirm quit and bypass before-quit protection')
  assert.doesNotMatch(signal, /quitRequested\s*=\s*true/, 'SIGTERM/SIGINT must not pre-set quitRequested')
  assert.match(signal, /const pending = recoveryOperation;?\s*if \(pending !== null\) \{[\s\S]*?void pending\.finally\(\(\) => \{\s*app\.quit\(\);?\s*\}\);?\s*return;?\s*\}\s*app\.quit\(\);?$/m,
    'pending local-plugin recovery still settles before normal app.quit()')
  const startLoading = [...main.matchAll(/win\.webContents\.on\('did-start-loading', \(\) => \{/g)]
  assert.equal(startLoading.length, 2, 'both did-start-loading listeners (renderer recovery + lifecycle) must be audited')
  for (const match of startLoading) {
    const handler = balancedBlock(main, match.index!)
    assert.match(handler, /if \(!win\.webContents\.isLoadingMainFrame\(\)\) return;?$/m,
      'child-frame loads must not clear loadedOnce/probe state or reset the renderer lifecycle')
  }
})

test('task-124: paused signal/ordinary quit replays full chain; fatal report phase/origin and no planned operation append', () => {
  const beforeQuit = balancedBlock(main, main.indexOf("app.on('before-quit', async event => {"))
  const authorizeAt = main.indexOf('async function authorizeUpdateInstall(): Promise<InstallAuthorizationResult> {')
  const authorize = balancedBlock(main, authorizeAt)
  const signalAt = main.indexOf("for (const signal of ['SIGTERM', 'SIGINT'] as const) {")
  const signal = balancedBlock(main, signalAt)

  assert.match(main, /let pendingSignalQuit = false;?$/m,
    'one paused quit request slot covers signals and ordinary app.quit')
  assert.match(signal, /if \(confirmingQuit \|\| updateInstallAuthorizeInFlight\) pendingSignalQuit = true;?$/m,
    'signal arriving during confirmation/authorization is recorded')
  assert.match(signal, /pendingSignalQuit = true;?[\s\S]*?void pending\.finally\(\(\) => \{\s*app\.quit\(\);?\s*\}\);?$/m,
    'signal during recovery is recorded and replayed after recovery settles')
  assert.match(beforeQuit, /if \(confirmingQuit \|\| updateInstallAuthorizeInFlight\) \{\s*pendingSignalQuit = true;?\s*event\.preventDefault\(\);?\s*return;?\s*\}/,
    'single-flight guard records ordinary app.quit and signal requests instead of swallowing them')
  assert.match(beforeQuit, /pendingSignalQuit = false;?\s*const copy = currentShellCopy\(\);?$/m,
    'a fresh before-quit entry consumes the paused flag before re-deciding')
  assert.match(beforeQuit, /const resumeSignalQuit = \(\): boolean => \{\s*if \(!pendingSignalQuit\) return false;?\s*confirmingQuit = false;?\s*lateUpdateProtectionRetry = false;?\s*pendingSignalQuit = false;?\s*app\.quit\(\);?\s*return true;?\s*\};?$/m,
    'resumeSignalQuit resets single-flight and replays full before-quit without quitConfirmed')
  const resumeFnAt = beforeQuit.indexOf('const resumeSignalQuit = ')
  const resumeFn = balancedBlock(beforeQuit, resumeFnAt)
  assert.doesNotMatch(resumeFn, /quitConfirmed\s*=|quitRequested\s*=/, 'signal replay must not bypass before-quit protection')
  assert.match(beforeQuit, /confirmingQuit = false;?\s*lateUpdateProtectionRetry = false;?\s*pendingSignalQuit = false;?\s*quitRequested = true;?\s*quitConfirmed = true;?\s*app\.quit\(\);?$/m,
    'system-session-end/explicit-confirm superseded path still allows quit')
  assert.match(beforeQuit, /if \(!quitRequested\) showMainWindow\(\);?[\s\S]*?if \(resumeSignalQuit\(\)\) return;?$/m,
    'confirmation cancel/failure replays a paused signal/ordinary quit')
  assert.match(beforeQuit, /await showVisibleMessageBox\(\{[\s\S]*?confirmingQuit = false;?\s*if \(response === 0\) \{[\s\S]*?finalizeAllowQuit\(true\);?\s*return;?\s*\}[\s\S]*?if \(!quitRequested\) showMainWindow\(\);?[\s\S]*?if \(resumeSignalQuit\(\)\) return;?$/m,
    'quit-confirmation cancel specifically replays the paused quit through the full chain')
  assert.match(beforeQuit, /block: \(\) => \{[\s\S]*?event\.preventDefault\(\);?\s*lateUpdateProtectionRetry = false;?\s*confirmingQuit = false;?\s*if \(!quitRequested\) showMainWindow\(\);?\s*if \(resumeSignalQuit\(\)\) return;?\s*void showUpdateTaskRefusal\(new Error\('update-tasks-changed'\), copy\);?$/m,
    'late-update block replays a paused quit through the full chain')
  assert.match(beforeQuit, /if \(recoveryOperation !== null\) \{\s*pendingSignalQuit = true;?\s*event\.preventDefault\(\);?\s*return;?\s*\}/,
    'ordinary app.quit during recovery is recorded as a paused request')
  const recoveryStart = main.indexOf('function startRecoveryOperation(')
  const recoveryFn = main.slice(recoveryStart, main.indexOf('/** 禁用插件恢复入口', recoveryStart))
  assert.match(recoveryFn, /if \(outcome\.status === 'finished' \|\| quitRequested \|\| quitConfirmed\) \{\s*pendingSignalQuit = false;?\s*recoverySignalQuitPending = false;?\s*return;?\s*\}/,
    'recovery relaunch/exit consumes pending without replay')
  assert.match(recoveryFn, /presentFatalRecoveryDialog\([\s\S]*?if \(pendingSignalQuit && !recoverySignalQuitPending\) \{\s*pendingSignalQuit = false;?\s*app\.quit\(\);?\s*\}/,
    'recovery cancel/failure replays an ordinary quit through full app.quit')
  assert.match(signal, /pendingSignalQuit = true;?\s*recoverySignalQuitPending = true;?\s*console\.log\([^\n]*等待本地插件恢复操作结算后退出[^\n]*\);?\s*void pending\.finally\(\(\) => \{\s*app\.quit\(\);?\s*\}\);?$/m,
    'signal recovery path keeps its finally replay and marks itself to avoid double replay')
  const updaterSource = code(join(DESKTOP, 'updater.ts'))
  const armAt = updaterSource.indexOf('function armAuthorizedRestart(): RestartAndInstallResult {')
  const arm = balancedBlock(updaterSource, armAt)
  const notArmed = arm.indexOf("runPendingInstallAbort('not-armed')")
  const throwAbort = arm.indexOf("runPendingInstallAbort('throw')")
  assert.ok(notArmed > 0 && throwAbort > notArmed,
    'updater arm failures invoke the host abort callback before the synchronous state regression')
  assert.match(arm.slice(notArmed), /if \(state\.restartFailureText === carryBeforeCall\) \{\s*setState\(\{ phase: 'downloaded'/, 'not-armed regression follows abort synchronously')
  assert.match(arm.slice(throwAbort), /setState\(\{ phase: 'downloaded', restartFailureText: sanitizeErrorText\(message\) \}\)/, 'throw regression follows abort synchronously')
  assert.ok((beforeQuit.match(/if \(resumeSignalQuit\(\)\) return;?$/gm) ?? []).length >= 4,
    'inspect refusal / confirmation cancel / prepare failure cancel paths all replay paused quits')

  assert.match(authorize, /let resumeConcurrentQuit = false;?\s*let authorizationSucceeded = false;?$/m)
  assert.match(authorize, /const signalAbort = \(token\?: string\): boolean => \{\s*if \(!pendingSignalQuit\) return false;?\s*if \(token !== undefined\) quitTaskProtection\.cancel\(token\);?\s*resumeConcurrentQuit = true;?\s*return true;?\s*\};?$/m,
    'authorization failure paths report a paused quit for finally replay')
  assert.ok((authorize.match(/if \(signalAbort\(/g) ?? []).length >= 5,
    'inspect/refusal/prepare failure paths recognize paused quit requests')
  assert.match(authorize, /const confirmed = await confirmUpdateTasks\(copy\);?\s*if \(concurrentQuit\(\)\) \{/,
    'authorization continues after a successful task confirmation (no double protection)')
  assert.match(authorize, /if \(!confirmed\) \{[\s\S]*?if \(pendingSignalQuit\) resumeConcurrentQuit = true;?\s*return \{ ok: false, error: 'update-tasks-cancelled' \};?$/m,
    'authorization cancellation replays a paused quit after finally')
  assert.match(authorize, /try \{\s*inspection = await quitTaskProtection\.inspect\('inspect', true\);?\s*\} catch \(error\) \{\s*if \(signalAbort\(\)\) \{/,
    'authorization inspect failure recognizes a paused quit')
  assert.match(authorize, /try \{\s*await quitTaskProtection\.prepare\(token\);?\s*quitTaskProtection\.claimHandoff\(token\);?\s*\} catch \(error\) \{\s*quitTaskProtection\.cancel\(token\);?\s*if \(signalAbort\(\)\) \{/,
    'authorization prepare failure recognizes a paused quit')
  assert.match(authorize, /authorizationSucceeded = true;?\s*updateInstallAuthorized = true;?\s*updateTasksPrepared = true;?$/m,
    'successful authorization hands off to quitAndInstall rather than replaying protection')
  assert.match(authorize, /const signalRetry = resumeConcurrentQuit \|\| \(pendingSignalQuit && !authorizationSucceeded\);?\s*if \(signalRetry\) pendingSignalQuit = false;?[\s\S]*?if \(resumeConcurrentQuit\) app\.quit\(\);?\s*if \(!resumeConcurrentQuit && signalRetry\) app\.quit\(\);?$/m,
    'finally replays cancel/failure through full app.quit but retains a paused quit on authorization success')
  assert.match(authorize, /abort: \(\) => \{\s*updateInstallAuthorized = false;?\s*updateTasksPrepared = false;?\s*quitTaskProtection\.cancel\(token\);?\s*if \(pendingSignalQuit\) \{\s*queueMicrotask\(\(\) => \{\s*if \(!pendingSignalQuit\) return;?\s*pendingSignalQuit = false;?\s*if \(quitConfirmed \|\| systemSessionEnding\) return;?\s*app\.quit\(\);?\s*\}\);?\s*\}\s*\},/,
    'arming failure abort replays a paused quit on a microtask after updater state settles')
  const failurePath = authorize.slice(authorize.indexOf('if (confirmingQuit || recoveryOperation !== null)'), authorize.indexOf('return {\n      ok: true'))
  assert.match(failurePath, /authorizationSucceeded = true;?$/m, 'success flag is set only at the handoff point')
  assert.doesNotMatch(failurePath, /pendingSignalQuit = false;?/, 'success does not clear the paused quit before quitAndInstall is confirmed')
  assert.doesNotMatch(authorize, /quitConfirmed\s*=\s*true/, 'authorization replay never pre-confirms quit')

  const exemptStart = main.indexOf('updateQuitExempt:')
  const exempt = balancedBlock(main, exemptStart)
  assert.match(exempt, /if \(state\.installBlockedReason !== null\) return false;?$/m,
    'updateQuitExempt keeps the installBlockedReason guard')
  assert.match(exempt, /if \(state\.phase === 'downloaded'\) return true;?[\s\S]*?return state\.phase === 'installing'\s*&& \(updateInstallAuthorized \|\| updateTasksPrepared \|\| updaterQuitArmed\);?$/m,
    'updateQuitExempt exempts downloaded or authorized/prepared/armed installing phases')
  assert.match(beforeQuit, /if \(\s*updatePending &&\s+quitTaskProtection\.handoffClaimed &&\s+\(updateInstallAuthorized \|\| updateTasksPrepared \|\| updaterQuitArmed\),?\s*\) \{[\s\S]*?finalizeAllowQuit\(false\);?\s*return;?\s*\}/,
    'explicit restart/armed quit skips re-running protection or confirmation')

  assert.match(main, /let backendReady = false;?$/m)
  assert.match(main, /await controlPlane\.start\(\);?\s*backendReady = true;?\s*logStartupMark\('control-plane-started'\);?$/m,
    'backendReady flips only after the shared control plane starts')
  const fatalAt = main.indexOf('function fatalMainError(')
  const fatal = balancedBlock(main, fatalAt)
  assert.match(fatal, /resolveCrashReportContext\(\{ origin: 'main-uncaught-exception', backendReady \}\)/,
    'fatal main exceptions resolve source/phase via the origin + backendReady fact')
  assert.match(fatal, /noteFatalReport\(\{ event: 'uncaught-exception', source: crashContext\.source, phase: crashContext\.phase, detail \}\)/,
    'fatal report uses startup when backend is not ready and running afterwards')
  assert.doesNotMatch(fatal, /phase: 'running'/,
    'fatalMainError no longer hard-codes running phase')
  const stopAt = fatal.indexOf('operationReportsStopping = true')
  const abortAt = fatal.indexOf('operationReportAbort.abort()')
  const noteAt = fatal.indexOf('noteFatalReport(')
  assert.ok(stopAt >= 0 && abortAt > stopAt && noteAt > abortAt,
    'fatalMainError stops/aborts operation-history append before writing the report')
})

test('task-136: recovery-in-flight ordinary quit replay, arming-failure abort replay, late-update block replay', () => {
  const beforeQuit = balancedBlock(main, main.indexOf("app.on('before-quit', async event => {"))
  const authorizeAt = main.indexOf('async function authorizeUpdateInstall(): Promise<InstallAuthorizationResult> {')
  const authorize = balancedBlock(main, authorizeAt)
  const signal = balancedBlock(main, main.indexOf("for (const signal of ['SIGTERM', 'SIGINT'] as const) {"))
  const recoveryStart = main.indexOf('function startRecoveryOperation(')
  const recoveryFn = main.slice(recoveryStart, main.indexOf('/** 禁用插件恢复入口', recoveryStart))

  assert.match(beforeQuit, /if \(recoveryOperation !== null\) \{\s*pendingSignalQuit = true;?\s*event\.preventDefault\(\);?\s*return;?\s*\}/,
    'P2-1: ordinary app.quit during recovery is recorded as pending')
  assert.match(recoveryFn, /if \(outcome\.status === 'finished' \|\| quitRequested \|\| quitConfirmed\) \{\s*pendingSignalQuit = false;?\s*recoverySignalQuitPending = false;?\s*return;?\s*\}/,
    'P2-1: relaunch/exit recovery clears pending without replay')
  assert.match(recoveryFn, /presentFatalRecoveryDialog\([\s\S]*?if \(pendingSignalQuit && !recoverySignalQuitPending\) \{\s*pendingSignalQuit = false;?\s*app\.quit\(\);?\s*\}/,
    'P2-1: cancel/failure recovery replays an ordinary quit; signal keeps its finally hook')
  assert.match(signal, /pendingSignalQuit = true;?\s*recoverySignalQuitPending = true;?[\s\S]*?void pending\.finally\(\(\) => \{\s*app\.quit\(\);?\s*\}\);?$/m,
    'P2-1: signal during recovery marks its own dedupe flag')

  assert.match(authorize, /const signalRetry = resumeConcurrentQuit \|\| \(pendingSignalQuit && !authorizationSucceeded\);?\s*if \(signalRetry\) pendingSignalQuit = false;?$/m,
    'P3-1: authorization success retains pending until quitAndInstall/quitConfirmed consumes it')
  assert.match(authorize, /abort: \(\) => \{[\s\S]*?if \(pendingSignalQuit\) \{\s*queueMicrotask\(\(\) => \{\s*if \(!pendingSignalQuit\) return;?\s*pendingSignalQuit = false;?\s*if \(quitConfirmed \|\| systemSessionEnding\) return;?\s*app\.quit\(\);?\s*\}\);?\s*\}\s*\},/,
    'P3-1: arming failure abort replays a paused quit after updater state settles')
  assert.match(beforeQuit, /block: \(\) => \{[\s\S]*?if \(!quitRequested\) showMainWindow\(\);?\s*if \(resumeSignalQuit\(\)\) return;?\s*void showUpdateTaskRefusal\(new Error\('update-tasks-changed'\), copy\);?$/m,
    'P3-2: late-update block replays a paused quit through the full chain')
})

test('F15 shell.log: rotation, 0600/0700 permissions, pending buffer and silent degradation', (t) => {
  const at = new Date('2026-12-16T00:00:00.000Z')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-shell-log-'))
  const log = new ShellLog({ now: () => at })
  t.after(() => { log.close(); rmSync(dir, { recursive: true, force: true }) })
  log.append('buffered-line')
  log.configure(dir)
  assert.equal(log.isActive(), true)
  log.append('hello')
  const target = join(dir, 'logs', 'shell.log')
  assert.equal(readFileSync(target, 'utf8'), '[2026-12-16T00:00:00.000Z] buffered-line\n[2026-12-16T00:00:00.000Z] hello\n')
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, 'logs')).mode & 0o777, 0o700, 'logs directory is owner-only')
    assert.equal(statSync(target).mode & 0o777, 0o600, 'shell.log leaf is owner-only')
  }

  const rotDir = mkdtempSync(join(tmpdir(), 'dsh-shell-log-rot-'))
  const rot = new ShellLog({ maxBytes: 80, now: () => at })
  t.after(() => { rot.close(); rmSync(rotDir, { recursive: true, force: true }) })
  rot.configure(rotDir)
  rot.append('first')
  rot.append('second')
  rot.append('third')
  const rotFile = join(rotDir, 'logs', 'shell.log')
  const rotBackup = join(rotDir, 'logs', 'shell.log.1')
  assert.equal(rot.isActive(), true)
  assert.match(readFileSync(rotBackup, 'utf8'), /first[\s\S]*second[\s\S]*third/)
  assert.equal(readFileSync(rotFile, 'utf8'), '')
  rot.append('fourth')
  assert.match(readFileSync(rotFile, 'utf8'), /fourth/)
  rot.append('fifth')
  rot.append('sixth')
  assert.match(readFileSync(rotBackup, 'utf8'), /fourth[\s\S]*fifth/)
  assert.doesNotMatch(readFileSync(rotBackup, 'utf8'), /first/)
  assert.deepEqual(readdirSync(join(rotDir, 'logs')).sort(), ['shell.log', 'shell.log.1'], 'single rotating backup')

  const pendDir = mkdtempSync(join(tmpdir(), 'dsh-shell-log-pending-'))
  const pend = new ShellLog({ maxPendingLines: 2, now: () => at })
  t.after(() => { pend.close(); rmSync(pendDir, { recursive: true, force: true }) })
  pend.append('one')
  pend.append('two')
  pend.append('three')
  assert.equal(pend.isActive(), false)
  pend.configure(pendDir)
  const pendText = readFileSync(join(pendDir, 'logs', 'shell.log'), 'utf8')
  assert.match(pendText, /one[\s\S]*two/)
  assert.doesNotMatch(pendText, /three/)
  assert.match(pendText, /configure 前日志缓冲超上限：已丢弃 1 行/)

  const failDir = mkdtempSync(join(tmpdir(), 'dsh-shell-log-fail-'))
  const blockedPath = join(failDir, 'logs')
  writeFileSync(blockedPath, 'not a directory')
  const failLog = new ShellLog({ now: () => at })
  t.after(() => { failLog.close(); rmSync(failDir, { recursive: true, force: true }) })
  assert.doesNotThrow(() => { failLog.configure(failDir); failLog.append('buffered-after-failure') })
  assert.equal(failLog.isActive(), false)
  rmSync(blockedPath, { force: true })
  failLog.configure(failDir)
  assert.equal(failLog.isActive(), true)
  assert.match(readFileSync(join(failDir, 'logs', 'shell.log'), 'utf8'), /buffered-after-failure/)

  if (process.platform !== 'win32') {
    const symDir = mkdtempSync(join(tmpdir(), 'dsh-shell-log-symlink-'))
    mkdirSync(join(symDir, 'logs'))
    const victim = join(symDir, 'victim.txt')
    writeFileSync(victim, 'original')
    symlinkSync(victim, join(symDir, 'logs', 'shell.log'))
    const symLog = new ShellLog({ now: () => at })
    t.after(() => { symLog.close(); rmSync(symDir, { recursive: true, force: true }) })
    symLog.configure(symDir)
    symLog.append('should-not-write')
    assert.equal(symLog.isActive(), false)
    assert.equal(readFileSync(victim, 'utf8'), 'original', 'symlinked leaf is refused, never followed')
  }
})

test('F15/F19/F23: process-start marks, bounded health preflight and injectable quit/deep-link decisions', () => {
  assert.match(main, /function logStartupMark\(stage: string\): void \{\s*const elapsedMs = Math\.round\(process\.uptime\(\) \* 1000\);?\s*console\.log\(`\[dsh-chamber\] startup \$\{stage\}: \$\{elapsedMs\}ms`\);?\s*shellLog\.append\(`\[perf\] boot \$\{stage\} \+\$\{elapsedMs\}ms`\);?\s*\}/,
    'F19: marks measure from process start (module load included) and mirror to shell.log')
  for (const stage of ['controlPlaneReady', 'first-frame', 'pageReady']) {
    assert.ok(main.includes(`logStartupMark('${stage}')`), 'missing fine-grained startup mark ' + stage)
  }
  assert.match(main, /shellLog\.configure\(runtimeBaseDir\);?$/m)
  assert.match(main, /shellLog\.append\(`\[shell\] 收到退出信号：\$\{signal\}`\)/)
  assert.match(main, /shellLog\.append\('\[shell\] 退出清理链开始'\)/)
  assert.match(main, /updater\.subscribe\(state => \{[\s\S]*?shellLog\.append\(`\[shell\] 更新状态：\$\{summary\}`\);?$/m)

  const shellLogSource = read(join(DESKTOP, 'shell-log.ts'))
  assert.match(shellLogSource, /const CONTROL_PLANE_HEALTH_TIMEOUT_MS = 1_500/)
  assert.match(shellLogSource, /const CONTROL_PLANE_HEALTH_ATTEMPTS = 3/)
  assert.match(shellLogSource, /const CONTROL_PLANE_HEALTH_RETRY_DELAY_MS = 100/)
  const probeAt = main.indexOf('await probeControlPlaneHealth(rendererOrigin)')
  assert.ok(probeAt > 0, 'F15 bounded /health preflight must run')
  assert.ok(probeAt < main.indexOf('const created = createMainWindow(rendererOrigin, true)'),
    '/health preflight precedes window creation/load')
  const healthBlock = main.slice(probeAt, main.indexOf('assembly.ctx.hostFacts.controlPlaneUrl = rendererOrigin', probeAt))
  assert.match(healthBlock, /if \(!healthProbe\.ok\) \{[\s\S]*?reportFatalStartupFailure\([\s\S]*?'control-plane-start-failure',\s*'startup',\s*\);?[\s\S]*?return;?\s*\}/,
    'probe failure surfaces through the existing startup recovery dialog with context')
  assert.match(healthBlock, /logStartupMark\('controlPlaneReady'\)/)

  // F23: injected behavior tests for quit/update arbitration and tray/deep-link decisions
  // (source locks above remain as secondary wiring guards).
  const calls: string[] = []
  const retry = finalizeQuitUpdateRace(false, {
    currentUpdateDownloadReady: () => true,
    currentUpdateInstallReady: () => false,
    allow: () => calls.push('allow'),
    retryProtection: () => calls.push('retry'),
    block: () => calls.push('block'),
  })
  assert.equal(retry, 'retry-protection')
  assert.deepEqual(calls, ['retry'])
  const blocked = finalizeQuitUpdateRace(true, {
    currentUpdateDownloadReady: () => true,
    currentUpdateInstallReady: () => false,
    allow: () => calls.push('allow'),
    retryProtection: () => calls.push('retry'),
    block: () => calls.push('block'),
  })
  assert.equal(blocked, 'block')
  assert.deepEqual(calls, ['retry', 'block'])
  assert.equal(decideQuitFinalization({ updateDownloadReady: true, updateInstallReady: true, retryUsed: false }), 'allow')
  assert.equal(decideRecoveryUpdateGuard({ action: 'exit', updateDownloadReady: true, updateInstallReady: false, retryUsed: false }), 'retry-protection')
  assert.equal(decideRecoveryUpdateGuard({ action: 'restart', updateDownloadReady: true, updateInstallReady: false, retryUsed: false }), 'block')
  assert.equal(decideMainWindowClose({ behavior: 'hide-to-tray', recoveryAvailable: true, quitRequested: false, quitConfirmed: false, updateRestartArmed: false }), 'hide')
  assert.equal(decideMainWindowClose({ behavior: 'quit', recoveryAvailable: true, quitRequested: false, quitConfirmed: false, updateRestartArmed: false }), 'defer-quit')
  assert.equal(decideMainWindowClose({ behavior: 'quit', recoveryAvailable: true, quitRequested: true, quitConfirmed: true, updateRestartArmed: false }), 'close')
  assert.equal(shouldUpdaterQuitTakeOver(false, true, false), true)
  assert.equal(shouldUpdaterQuitTakeOver(false, true, true), false)
  assert.equal(decideDeepLinkProtocolRegistration({ isPackaged: true, platform: 'win32' }).action, 'register')
  assert.equal(decideDeepLinkProtocolRegistration({ isPackaged: false, platform: 'win32' }).action, 'skip')
  assert.equal(decideDeepLinkProtocolRegistration({ isPackaged: true, platform: 'linux' }).action, 'skip')
  assert.equal(parseOpenWindowIntent('dsh-chamber://open').ok, true)
  assert.equal(parseOpenWindowIntent('dsh-chamber://open?x=1').ok, false)
  const queue = new BoundedVscodeIntentQueue(2)
  assert.equal(queue.enqueue({ instanceId: 'local', path: '/a' }).accepted, true)
  assert.equal(queue.enqueue({ instanceId: 'local', path: '/a' }).accepted, false)
  assert.equal(queue.enqueue({ instanceId: 'local', path: '/b' }).accepted, true)
  const evicted = queue.enqueue({ instanceId: 'local', path: '/c' })
  assert.equal(evicted.accepted, true)
  assert.equal(evicted.dropped?.path, '/a')
})

test('F15 ShellLog: non-regular leaf and symlinked logs directory are refused', (t) => {
  const at = new Date('2026-12-16T00:00:00.000Z')
  const nonRegDir = mkdtempSync(join(tmpdir(), 'dsh-shell-log-nonreg-'))
  mkdirSync(join(nonRegDir, 'logs'))
  mkdirSync(join(nonRegDir, 'logs', 'shell.log'))
  const nonReg = new ShellLog({ now: () => at })
  t.after(() => { nonReg.close(); rmSync(nonRegDir, { recursive: true, force: true }) })
  nonReg.configure(nonRegDir)
  nonReg.append('should-not-write')
  assert.equal(nonReg.isActive(), false, 'directory leaf is rejected as non-regular')
  assert.equal(statSync(join(nonRegDir, 'logs', 'shell.log')).isDirectory(), true)

  if (process.platform !== 'win32') {
    const dirSym = mkdtempSync(join(tmpdir(), 'dsh-shell-log-dirsym-'))
    const realLogs = join(dirSym, 'real-logs')
    mkdirSync(realLogs)
    symlinkSync(realLogs, join(dirSym, 'logs'), 'dir')
    const symLog = new ShellLog({ now: () => at })
    t.after(() => { symLog.close(); rmSync(dirSym, { recursive: true, force: true }) })
    symLog.configure(dirSym)
    symLog.append('should-not-write')
    assert.equal(symLog.isActive(), false, 'symlinked logs directory is rejected')
    assert.deepEqual(readdirSync(realLogs), [], 'symlink target directory is never written')
  }
})

test('F15 /health probe behavior: retries, non-2xx, timeout rejection and invalid origin', async () => {
  let calls = 0
  const sleeps: number[] = []
  const recovered = await probeControlPlaneHealth('http://127.0.0.1:1234/', {
    timeoutMs: 7,
    attempts: 3,
    retryDelayMs: 11,
    sleep: async (ms) => { sleeps.push(ms) },
    probeOnce: async (url, timeoutMs) => {
      calls += 1
      assert.equal(url, 'http://127.0.0.1:1234/health')
      assert.equal(timeoutMs, 7)
      if (calls === 1) return { ok: false, statusCode: 503, detail: 'HTTP 503' }
      return { ok: true, statusCode: 200, detail: 'HTTP 200' }
    },
  })
  assert.equal(calls, 2)
  assert.deepEqual(sleeps, [11])
  assert.equal(recovered.ok, true)
  assert.equal(recovered.statusCode, 200)
  assert.match(recovered.detail, /第 2 次/)

  calls = 0
  const timeoutSleeps: number[] = []
  const timedOut = await probeControlPlaneHealth('http://127.0.0.1:1234', {
    timeoutMs: 5,
    attempts: 3,
    retryDelayMs: 2,
    sleep: async (ms) => { timeoutSleeps.push(ms) },
    probeOnce: async () => {
      calls += 1
      throw new Error('超时 5ms')
    },
  })
  assert.equal(calls, 3)
  assert.deepEqual(timeoutSleeps, [2, 2])
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.statusCode, null)
  assert.match(timedOut.detail, /探测错误：超时 5ms/)
  assert.match(timedOut.detail, /第 3\/3 次/)

  calls = 0
  const non2xx = await probeControlPlaneHealth('http://127.0.0.1:1234', {
    attempts: 2,
    retryDelayMs: 0,
    sleep: async () => {},
    probeOnce: async () => {
      calls += 1
      return { ok: false, statusCode: 503, detail: 'HTTP 503' }
    },
  })
  assert.equal(calls, 2)
  assert.equal(non2xx.ok, false)
  assert.equal(non2xx.statusCode, 503)
  assert.match(non2xx.detail, /HTTP 503/)
  assert.match(non2xx.detail, /第 2\/2 次/)

  calls = 0
  const invalid = await probeControlPlaneHealth('not a url', {
    probeOnce: async () => { calls += 1; return { ok: true, statusCode: 200, detail: 'HTTP 200' } },
  })
  assert.equal(calls, 0)
  assert.equal(invalid.ok, false)
  assert.match(invalid.detail, /非法控制面 origin/)
  const ftp = await probeControlPlaneHealth('ftp://127.0.0.1:1', {
    probeOnce: async () => { calls += 1; return { ok: true, statusCode: 200, detail: 'HTTP 200' } },
  })
  assert.equal(calls, 0)
  assert.equal(ftp.ok, false)
})

test('F17: fileDragPrepare borrows only local-source Host resources; start revalidates; release/dispose forget without deleting Host files', () => {
  assert.match(transfers, /import \{\s*cancellable,\s*isValidFileDragRequestId,\s*parseFileDragRequest,\s*resolveLocalHostDragBorrow,\s*verifyBorrowedDragFile,?\s*\} from '\.\.\/file-drag\.ts';?$/m)
  assert.match(transfers, /import type \{ BorrowedDragResource, LocalFileDragHost \} from '\.\.\/file-drag\.ts';?$/m)
  assert.match(transfers, /const borrowedDragFiles = new Map<string, BorrowedDragResource>\(\);?$/m)
  const fileDragSource = code(join(DESKTOP, 'file-drag.ts'))
  assert.match(fileDragSource, /export async function resolveLocalHostDragBorrow\([\s\S]*?if \(source\.sourceId === undefined \|\| source\.sourceId !== LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID\) return undefined[\s\S]*?if \(localHost === null \|\| localHost === undefined\) return undefined[\s\S]*?requestLocalHostFileDragResource\(\s*localHost,\s*\{ address, sourceId \},/, 'pure helper enforces parsed.sourceId=local gate and local-only adapter')
  assert.match(fileDragSource, /export function verifyBorrowedDragFile\([\s\S]*?stat: \(path: string\) => Stats = lstatSync,[\s\S]*?!sameDragFileVersion\(borrowed\.version, current\)[\s\S]*?onInvalid\(\)[\s\S]*?return false/, 'pure start identity helper revalidates with lstat and invokes cleanup')

  const prepareAt = transfers.indexOf('DESKTOP_FILE_CHANNELS.fileDragPrepare')
  assert.notEqual(prepareAt, -1, 'fileDragPrepare handler is gone')
  const prepare = transfers.slice(prepareAt, transfers.indexOf('DESKTOP_FILE_CHANNELS.fileDragCancel', prepareAt))
  assert.match(prepare, /if \(parsed\.kind === 'bytes'\) \{[\s\S]*?const handle = await files\.prepare\(parsed\.bytes, parsed\);?$/m, 'bytes preparation path unchanged')
  assert.doesNotMatch(prepare, /sourceId: 'local'|LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID/, 'main does not hardcode or duplicate the sourceId gate')
  assert.match(prepare, /borrowed = await resolveLocalHostDragBorrow\(parsed, getLocalHost\(\), controller\.signal\);?$/m, 'resource branch passes parsed request + local Host IPC to pure orchestration')
  assert.match(prepare, /if \(borrowed === undefined\) return undefined;?$/m, 'Host/verification failure falls back to bytes')
  assert.match(prepare, /borrowedHandle = files\.borrow\(borrowed\.resource\.path\);?\s*\}\s*catch \{\s*return undefined;?\s*\}\s*borrowedDragFiles\.set\(borrowedHandle, borrowed\);?\s*return finishPrepared\(borrowedHandle\);?$/m, 'borrow + borrowed map + shared icon finishing')
  assert.match(prepare, /borrowedDragFiles\.delete\(handle\);?$/m, 'prepare cancellation/failure forgets the borrowed mapping')
  assert.match(prepare, /if \(controller\.signal\.aborted\) throw controller\.signal\.reason/, 'cancellation propagates abort reason (adapter sends Host cancel)')

  const startAt = transfers.indexOf('DESKTOP_FILE_CHANNELS.fileDragStart')
  const start = transfers.slice(startAt, transfers.indexOf('DESKTOP_FILE_CHANNELS.fileDragRelease', startAt))
  assert.match(start, /const borrowed = borrowedDragFiles\.get\(handle\);?$/m, 'start re-reads the borrowed mapping')
  assert.match(start, /if \(\s*borrowed !== undefined &&\s*!verifyBorrowedDragFile\(borrowed, \(\) => \{\s*fileDragIcons\.delete\(handle\);?\s*borrowedDragFiles\.delete\(handle\);?\s*void files\.release\(handle\)\.catch\(\(\) => undefined\);?\s*\}\)\s*\)\s*return false;?$/m, 'changed/expired borrowed files refuse and clean icon/mapping/handle through the pure helper')
  assert.match(start, /win\.webContents\.startDrag\(\{ file, icon \}\);?\s*files\.take\(handle\);?\s*fileDragIcons\.delete\(handle\);?\s*borrowedDragFiles\.delete\(handle\);?\s*return true;?$/m, 'startDrag success clears icon/borrowed mapping')
  assert.match(start, /catch \(error\) \{[\s\S]*?fileDragIcons\.delete\(handle\);?\s*borrowedDragFiles\.delete\(handle\);?\s*void files\.release\(handle\)\.catch\(\(\) => undefined\);?\s*return false;?$/m, 'startDrag failure cleans icon/borrowed mapping/handle')

  const releaseAt = transfers.indexOf('DESKTOP_FILE_CHANNELS.fileDragRelease')
  const release = transfers.slice(releaseAt, transfers.indexOf('DESKTOP_FILE_CHANNELS.fileReveal', releaseAt))
  assert.match(release, /if \(typeof handle === 'string'\) \{\s*fileDragIcons\.delete\(handle\);?\s*borrowedDragFiles\.delete\(handle\);?\s*\}/, 'release forgets borrowed mapping')

  const disposeAt = transfers.indexOf('async function disposeFileTransfers')
  assert.notEqual(disposeAt, -1, 'disposeFileTransfers is gone')
  const dispose = balancedBlock(transfers, disposeAt)
  const retire = balancedBlock(transfers, transfers.indexOf('function retireDocument()'))
  assert.match(retire, /fileDragIcons\.clear\(\);?\s*borrowedDragFiles\.clear\(\)/)
  assert.match(dispose, /retireDocument\(\)[\s\S]*?await files\.dispose\(\)/, 'quit retires the document before DragFiles.dispose')
  assert.doesNotMatch(retire + dispose, /rm\(|rmSync\(|unlink\(/, 'cleanup never deletes borrowed Host files')
})
