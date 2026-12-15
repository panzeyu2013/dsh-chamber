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
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { balancedBlock } from '../runtime/source-blocks.ts'
import { shellStrings } from '../../shell-locale.ts'
import { readShellLocaleCache, writeShellLocaleCache } from '../../locale-cache.ts'
import { WINDOWS_UI_CHANNELS } from '../../electron/windows-ui-channels.ts'
import { parseSessionTodoSnapshot, sessionTodoMenuLabel, sessionTodoSnapshotContains } from '../../electron/session-todo-menu.ts'
import { allowsMicrophoneCheck, allowsMicrophoneRequest, isPrimaryMicrophoneContents } from '../../electron/windows-permissions.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = join(HERE, '..', '..')
const REPO_ROOT = join(DESKTOP, '..', '..')
const read = (file: string): string => readFileSync(file, 'utf8')
const code = (file: string): string => stripComments(read(file))
const main = code(join(DESKTOP, 'electron', 'main.ts'))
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
  assert.match(updateBackground, /win\.setBackgroundColor\(chromeFallbackFill\(\)\);/)
  assert.match(updateBackground, /win\.setTitleBarOverlay\(\{/, 'theme switch refreshes the caption overlay colors')
  assert.match(updateBackground, /symbolColor: nativeTheme\.shouldUseDarkColors \? '#f9fafb' : '#0f1115'/)
  assert.match(main, /nativeTheme\.on\('updated', updateBackground\);/)
  assert.match(main, /win\.once\('closed', \(\) => \{ nativeTheme\.removeListener\('updated', updateBackground\); \}\);/)
  // macOS/Linux Electron are removed: no darwin/Linux window chrome branch remains.
  assert.doesNotMatch(main, /acceptFirstMouse|hiddenInset|trafficLightPosition|vibrancy:|visualEffectState/)
  assert.doesNotMatch(main, /: \{ backgroundColor: '#0f1115' \}\)/, 'Linux Electron first-frame fallback is removed')
  assert.doesNotMatch(main, /process\.platform === 'linux'/, 'no Linux Electron branch remains in main')
})

test('Windows tray: always present on win32, click restores, show/quit menu, dispose on quit; close stays chamber settings', () => {
  const trayAt = main.indexOf('function maybeCreateTray() {')
  assert.notEqual(trayAt, -1, 'tray factory is gone')
  const trayFn = balancedBlock(main, trayAt)
  assert.match(trayFn, /if \(process\.platform !== 'win32'\) return;/,
    'tray is Windows-only (Linux Electron removed)')
  assert.match(trayFn, /'tray\.ico', 'tray-windows\.ico', 'icon\.ico', 'icon\.png'/,
    'win32 tray accepts multi-size ICO candidates and the icon.png fallback')
  assert.match(trayFn, /tray\.on\('click', \(\) => \{ showMainWindow\(\); \}\);/, 'Windows tray click restores the main window (upstream DesktopTray click -> open)')
  assert.doesNotMatch(trayFn, /!app\.isPackaged \|\| process\.platform === 'linux'/, 'Linux tray packaged gate is removed')
  assert.match(trayFn, /const resourceRoots = app\.isPackaged/, 'Windows tray resource roots are unconditional')
  assert.match(trayFn, /const iconNames = \['tray\.ico', 'tray-windows\.ico', 'icon\.ico', 'icon\.png'\];/, 'Windows tray always accepts multi-size ICO candidates')
  assert.match(trayFn, /tray\.setToolTip\(APP_DISPLAY_NAME\)/,
    'tooltip is the product display name (Swift displayName / upstream aboutProduct)')
  assert.match(trayFn, /refreshTrayMenu\(\);/, 'tray creation installs the shared menu builder')
  assert.match(trayFn, /catch \(error\) \{[\s\S]*?tray = null;[\s\S]*?console\.warn/, 'tray failure is loud and never blocks startup')
  const refreshAt = main.indexOf('function refreshTrayMenu(): void {')
  assert.notEqual(refreshAt, -1, 'tray menu builder is gone')
  const refreshFn = balancedBlock(main, refreshAt)
  assert.match(refreshFn, /label: copy\.trayShowWindow, click: \(\) => \{ showMainWindow\(\); \}/)
  assert.match(refreshFn, /label: copy\.trayQuit, click: \(\) => \{ app\.quit\(\); \}/)
  assert.match(refreshFn, /sessionTodoMenuLabel\(item, copy\)/, 'session-todo entries render through the bounded label projection')
  assert.match(refreshFn, /formatShellCopy\(copy\.trayTodoMore, snapshot\.remaining\)/, 'remaining count entry uses the localized template')
  assert.doesNotMatch(main, /backgroundNotice/,
    'chamber product ruling keeps close silent: upstream DesktopBackgroundNotice is not adopted')
  assert.match(main, /const recoveryAvailable = tray !== null;/,
    'without a tray the close path falls back to quit instead of hiding without a way back')
  const closeHandler = balancedBlock(main, main.indexOf("win.on('close', (event) => {"))
  assert.match(closeHandler, /behavior: chamberSettings\.windowCloseBehavior/,
    'close-to-tray/quit still follows chamber settings')
  assert.match(closeHandler, /decideMainWindowClose\(\{/)
  const willQuit = balancedBlock(main, main.indexOf("app.on('will-quit', (event) => {"))
  assert.match(willQuit, /tray\.destroy\(\)/, 'tray is disposed once quit is committed')
})

test('system session end exempts quit confirmation (Windows session-end; no Linux shutdown branch)', () => {
  assert.match(main, /let systemSessionEnding = false;/)
  assert.match(main, /win\.on\('session-end', \(\) => \{ systemSessionEnding = true; \}\);/,
    'win32 BrowserWindow session-end sets the exemption (upstream main.ts win32)')
  assert.doesNotMatch(main, /powerMonitor\.on\('shutdown'/, 'Linux Electron powerMonitor shutdown branch is removed')
  const beforeQuit = balancedBlock(main, main.indexOf("app.on('before-quit', async (event) => {"))
  assert.match(beforeQuit, /if \(systemSessionEnding\) \{\s*quitRequested = true;\s*quitConfirmed = true;\s*return;\s*\}/,
    'before-quit skips the confirmation dialog while the OS session is ending')
  assert.doesNotMatch(main, /computeQuitRisk\(/, 'quit confirmation no longer uses the rejected process-alive risk projection')
  assert.match(main, /createLocalTaskProtection\(\(\) => controlPlane\)/, 'main owns the shared local task protection inspector')
  assert.match(beforeQuit, /activity = await quitTaskProtection\.inspect\('quit', updatePending\)/,
    'before-quit inspects fresh local task facts (activeTasks/scheduledTasks + install token when update pending)')
  assert.match(beforeQuit, /if \(activity\.activeTasks\) reasons\.push\(copy\.quitActiveTasks\);/)
  assert.match(beforeQuit, /if \(activity\.scheduledTasks\) reasons\.push\(copy\.quitScheduledTasks\);/)
  assert.match(beforeQuit, /copy\.quitUnavailableTitle/, 'unavailable task facts show the wait/force prompt')
  assert.match(beforeQuit, /formatShellCopy\(copy\.quitUnavailableDetail, 2\)/)
  assert.match(beforeQuit, /copy\.quitWaitButton, copy\.quitForceButton/,
    'unavailable prompt defaults to wait and offers force quit (Swift QuitCoordinator parity)')
})

test('Windows identity: AppUserModelId literal and login item named by it with read-back', () => {
  assert.match(electronEdges, /export const WINDOWS_APP_USER_MODEL_ID = 'com\.dshchamber\.desktop';/,
    'electron-edges owns the AUMID literal (notifications + login item + NSIS uninstaller agree)')
  assert.match(main, /import \{ createElectronEdges, WINDOWS_APP_USER_MODEL_ID, WINDOWS_TOAST_ACTIVATOR_CLSID \} from '\.\/electron-edges\.ts';/,
    'main.ts consumes the single AUMID + toast activator CLSID source')
  assert.doesNotMatch(main, /const WINDOWS_APP_USER_MODEL_ID = /, 'no second AUMID literal in main.ts')
  assert.match(electronEdges, /export const WINDOWS_TOAST_ACTIVATOR_CLSID = '8f6c2a3e-4b1d-4f5a-9c7e-2d6b8a1f0c3e';/,
    'electron-edges owns the fixed ToastActivator CLSID (lead ruling, Windows reliability fix)')
  assert.match(electronEdges, /export const WINDOWS_TOAST_ACTIVATOR_CLSID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';/,
    'the CLSID keeps the GUID shape')
  const edgesAt = main.indexOf('const edges = createElectronEdges({')
  assert.notEqual(edgesAt, -1, 'electron edges construction is gone')
  const edgesHost = balancedBlock(main, edgesAt)
  assert.match(edgesHost, /trayAvailable: \(\) => tray !== null,/, 'tray availability fact is injected from the tray owner')
  assert.match(edgesHost, /setKeepAwake: setKeepAwakeActive,/, 'main keeps the single keep-awake blocker')
  assert.match(edgesHost, /setLoginItem: applyLaunchAtLogin,/, 'main keeps the single login-item writer (platform branch + read-back)')
  const readyBlock = balancedBlock(main, main.indexOf('app.whenReady().then(async () => {'))
  const aumidAt = readyBlock.indexOf('app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)')
  const windowAt = readyBlock.indexOf('createMainWindow(rendererOrigin, true)')
  assert.ok(aumidAt >= 0, 'whenReady binds the AppUserModelId')
  assert.ok(aumidAt < windowAt, 'AUMID is bound before the window/notifications exist')
  const toastAt = readyBlock.indexOf('app.setToastActivatorCLSID(WINDOWS_TOAST_ACTIVATOR_CLSID)')
  assert.ok(toastAt >= 0, 'whenReady registers the fixed ToastActivator CLSID')
  assert.ok(toastAt < windowAt, 'ToastActivator CLSID is bound before the window/notifications exist')
  assert.match(main, /if \(process\.platform === 'win32'\) app\.setToastActivatorCLSID\(WINDOWS_TOAST_ACTIVATOR_CLSID\);/,
    'the toast activator call is win32-gated (other platforms do not call it)')
  assert.equal(main.split('app.setToastActivatorCLSID(').length - 1, 1, 'single guarded call site')
  assert.match(main, /if \(process\.platform !== 'win32'\) \{\s*return \{ ok: false, error: 'login autostart is only supported on Windows' \};\s*\}\s*app\.setLoginItemSettings\(\{ openAtLogin: enabled, name: WINDOWS_APP_USER_MODEL_ID \}\);/,
    'win32 Run value name is pinned to the AUMID; non-Windows honestly unsupported (Linux Electron removed)')
  assert.match(main, /const observed = app\.getLoginItemSettings\(\);/)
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
  assert.match(main, /app\.on\('window-all-closed', \(\) => \{[\s\S]*?app\.quit\(\);[\s\S]*?\}\);/,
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

test('P1 default Electron application menu is suppressed before window creation (F13 debug gate)', () => {
  const readyAt = main.indexOf('app.whenReady().then(async () => {')
  assert.notEqual(readyAt, -1, 'whenReady entry is gone')
  const ready = balancedBlock(main, readyAt)
  const menuAt = ready.indexOf('Menu.setApplicationMenu(null);')
  assert.notEqual(menuAt, -1, 'Menu.setApplicationMenu(null) must suppress the default File/Edit/View/Window menu')
  const windowAt = ready.indexOf('createMainWindow(')
  assert.ok(windowAt > 0 && menuAt < windowAt, 'default menu suppression must run before the first window is created')
  assert.equal((main.match(/Menu\.setApplicationMenu\(/g) ?? []).length, 1, 'only the null suppression call sets the application menu')
  assert.doesNotMatch(main, /role: 'toggleDevTools'|Toggle Developer Tools|role: 'reload'/, 'no default devtools/reload menu roles are installed')
})

test('P2 main wiring: visible-parent dialogs, host-root lock conflict, startupPluginCapabilities, bounded main-frame recovery', () => {
  const readyAt = main.indexOf('app.whenReady().then(async () => {')
  assert.notEqual(readyAt, -1)
  const ready = balancedBlock(main, readyAt)
  // Host-root lease conflict (state_root_locked) uses the limited already-running recovery.
  assert.match(ready, /const conflict = isHostRootLeaseConflict\(error\);\s*const copy = currentShellCopy\(\);\s*reportFatalStartupFailure\(\s*\{ title: conflict \? copy\.alreadyRunningTitle : copy\.startupFailedTitle, detail \},\s*conflict \? 'already-running' : 'startup',/)
  assert.match(main, /function isHostRootLeaseConflict\(error: unknown\): boolean \{[\s\S]*?'code' in error[\s\S]*?=== 'state_root_locked';?\s*\}/,
    'only state_root_locked maps to already-running; other lease failures stay startup')
  // Security confirmations use a visible parent or no parent (hidden-to-tray safe).
  assert.match(main, /function visibleDialogWindow\(\): BrowserWindow \| null \{[\s\S]*?win\.isVisible\(\) && !win\.isMinimized\(\)/)
  assert.match(main, /async function showVisibleMessageBox\(options: MessageBoxOptions\): Promise<MessageBoxReturnValue> \{\s*const win = visibleDialogWindow\(\);\s*return win !== null \? dialog\.showMessageBox\(win, options\) : dialog\.showMessageBox\(options\);/)
  assert.match(main, /function showVisibleMessageBoxSync\(options: MessageBoxOptions\): number \{\s*const win = visibleDialogWindow\(\);\s*return win !== null \? dialog\.showMessageBoxSync\(win, options\) : dialog\.showMessageBoxSync\(options\);/)
  const nativeAt = main.indexOf('showNativeMessage: async (opts) => {')
  assert.notEqual(nativeAt, -1)
  const native = balancedBlock(main, nativeAt)
  assert.match(native, /const \{ response \} = await showVisibleMessageBox\(opts\);/)
  assert.doesNotMatch(native, /throw new Error\('native confirmation unavailable'\)/, 'hidden tray must show the confirm parentless, not throw')
  assert.match(electronEdges, /current\.isVisible\(\) && !current\.isMinimized\(\)/, 'electron-edges showMessage parents only to a visible window')
  assert.match(electronEdges, /win !== null\s*\? await dialog\.showMessageBox\(win, opts\)\s*: await dialog\.showMessageBox\(opts\);/, 'electron-edges showMessage falls back parentless')
  // main-page ordinary downloads: silent Downloads with unique naming (Swift WebDownloads).
  assert.match(ready, /resolveMainPageDownloadName\(item\.getFilename\(\)\)/)
  // primary-runtime/office-skills capabilities wired to createControlPlane (packaged + dev).
  const cpAt = main.indexOf('createControlPlane({')
  assert.notEqual(cpAt, -1)
  const cp = balancedBlock(main, cpAt)
  assert.match(cp, /startupPluginCapabilities: \{\s*primaryRuntimeDir: app\.isPackaged\s*\? path\.join\(process\.resourcesPath, 'primary-runtime'\)\s*: path\.join\(pkgDir, 'resources', 'primary-runtime'\),\s*officeSkillsDir: app\.isPackaged\s*\? path\.join\(process\.resourcesPath, 'office-skills'\)\s*: path\.join\(pkgDir, 'resources', 'office-skills'\),\s*\},/)
  // Main-frame did-fail-load/preload-error share the renderer recovery budget.
  assert.match(main, /win\.webContents\.on\('did-fail-load', \(_event, errorCode, description, validatedURL, isMainFrame\) => \{[\s\S]*?if \(!isMainFrame\) return;\s*if \(!shouldRecoverMainFrameLoadFailure\(errorCode, quitRequested, win\.isDestroyed\(\)\)\) return;\s*rendererFailure = \{[\s\S]*?loadFailure: createMainFrameLoadFailure\(errorCode, description, validatedURL, isMainFrame\),[\s\S]*?if \(startupLoadPending\) return;[\s\S]*?reload\(\);/)
  assert.match(main, /win\.webContents\.on\('preload-error', \(_event, preloadPath, error\) => \{[\s\S]*?preloadFailure: createPreloadFailure\(preloadPath, errorText\),[\s\S]*?reload\(\);/)
  assert.match(main, /installRendererRecovery\(win, fatalOnLoadFailure\);/)
  assert.match(main, /win\.webContents\.on\('did-finish-load', \(\) => \{\s*loadedOnce = true;\s*startupLoadPending = false;\s*recoveryGaveUp = false;\s*rendererFailure = \{\};/, 'bounded recovery coordination: initial load settles on finish')
  // P2-1: exhausted reload attaches the bounded last failure context to the fatal detail/report.
  assert.match(main, /const failureContext = formatRendererFailureContext\(rendererFailure\);\s*const detail = failureContext === ''\s*\? copy\.rendererCrashedMessage\s*: `\$\{copy\.rendererCrashedMessage\}\\n\\n\$\{failureContext\}`;\s*reportFatalStartupFailure\(\{ title: copy\.rendererCrashedTitle, detail \}, 'startup'\);/,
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
  assert.match(main, /win\.once\('ready-to-show', \(\) => \{\s*if \(quitRequested \|\| win\.isDestroyed\(\) \|\| mainWindow !== win\) return;\s*if \(!startupReadyShownMarked\) \{\s*startupReadyShownMarked = true;\s*logStartupMark\('ready-to-show'\);\s*\}\s*if \(!win\.isVisible\(\)\) win\.show\(\);\s*\}\);/)
  assert.match(main, /if \(startupFirstLoadMarked\) return;\s*startupFirstLoadMarked = true;\s*logStartupMark\('did-finish-load'\);/, 'ready/first-load marks are once per process')
  assert.match(main, /const created = createMainWindow\(rendererOrigin, true\);\s*logStartupMark\('create-main-window'\);\s*if \(created === null\) return;/, 'create-main-window mark follows the call')
  assert.doesNotMatch(main, /win\.webContents\.on\('did-finish-load',[\s\S]{0,300}?win\.show\(\)/,
    'reloads must not re-show a window the user hid to tray')
  // Control-plane readiness still precedes createMainWindow/loadURL (never load an unready window).
  const readyAt = main.indexOf('app.whenReady().then(async () => {')
  const ready = balancedBlock(main, readyAt)
  const cpStart = ready.indexOf('await controlPlane.start()')
  const createAt = ready.indexOf('const created = createMainWindow(rendererOrigin, true)')
  assert.ok(cpStart > 0 && createAt > cpStart, 'main window creation stays after control-plane readiness')
  // Optional startup performance marks (log-only) cover the window-critical path.
  for (const stage of ['when-ready', 'host-assembly', 'control-plane-started', 'shortcut-protocol', 'tray-and-deep-link', 'create-main-window', 'ready-to-show', 'did-finish-load']) {
    assert.ok(main.includes(`logStartupMark('${stage}')`), 'missing startup mark ' + stage)
  }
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
  const whenReadyAt = main.indexOf('app.whenReady().then(async () => {')
  const ready = balancedBlock(main, whenReadyAt)
  const cacheReadAt = ready.indexOf('readShellLocaleCache')
  assert.ok(cacheReadAt >= 0 && cacheReadAt < ready.indexOf('Menu.setApplicationMenu(null)'))
  assert.match(main, /shellLanguage = readShellLocaleCache\(app\.getPath\('userData'\)\) \?\? app\.getLocale\(\);/)
  assert.match(main, /writeShellLocaleCache\(app\.getPath\('userData'\), normalized\);/)
  assert.match(main, /function currentShellCopy\(\): ShellStrings \{\s*return shellStrings\(shellLanguage \?\? app\.getLocale\(\)\);/)
  assert.doesNotMatch(main, /shellStrings\(app\.getLocale\(\)\)/, 'recovery/tray/startup dialogs use the cached language')
  // Downloads directory creation before reservation.
  assert.match(main, /const downloadsDir = app\.getPath\('downloads'\);\s*ensureDownloadsDirectory\(downloadsDir\);/)
  // Frame probe is event-gated; the 1s interval exists only in startFrameProbe.
  assert.equal((main.match(/setInterval\(frameProbeTick, 1_000\)/g) ?? []).length, 1)
  assert.match(main, /startFrameProbe = \(\): void => \{\s*if \(frameProbeTimer !== null \|\| !frameProbeAllowed\(\)\) return;\s*frameProbeTimer = setInterval\(frameProbeTick, 1_000\);\s*\};/)
  assert.match(main, /win\.on\('show', \(\) => \{ startFrameProbe\(\); \}\);\s*win\.on\('restore', \(\) => \{ startFrameProbe\(\); \}\);\s*win\.on\('focus', \(\) => \{ startFrameProbe\(\); \}\);\s*win\.on\('hide', \(\) => \{ stopFrameProbe\(\); \}\);\s*win\.on\('minimize', \(\) => \{ stopFrameProbe\(\); \}\);\s*win\.on\('blur', \(\) => \{ stopFrameProbe\(\); \}\);/)
  assert.match(main, /win\.webContents\.on\('did-stop-loading', \(\) => \{ startFrameProbe\(\); \}\);/)
  assert.match(main, /win\.on\('closed', \(\) => \{[\s\S]*?stopFrameProbe\(\);/)
  assert.match(main, /win\.webContents\.on\('did-start-loading', \(\) => \{[\s\S]*?stopFrameProbe\(\);/)
  assert.match(main, /win\.webContents\.on\('did-finish-load', \(\) => \{[\s\S]*?startFrameProbe\(\);/)
  // Forced-exit paths release the idempotent host-root lease.
  assert.match(main, /process\.on\('exit', \(\) => \{\s*releaseHostRootLease\('process-exit'\);\s*\}\);/)
  assert.match(main, /releaseHostRootLease\('退出清理超时'\);\s*console\.error\('\[dsh-chamber\] 退出清理超时[\s\S]*?app\.exit\(1\);/)
  assert.match(main, /releaseHostRootLease\('fatal-main-error'\);\s*try \{\s*app\.exit\(1\);/)
  // Inspection tokens are cancelled on explicit-confirm cancel and before-quit superseded paths.
  assert.match(main, /if \(!confirmed\) \{\s*if \(inspection\.installToken !== undefined\) quitTaskProtection\.cancel\(inspection\.installToken\);/)
  assert.match(main, /if \(superseded\(\)\) \{\s*if \(activity\.installToken !== undefined\) quitTaskProtection\.cancel\(activity\.installToken\);\s*resumeSupersededQuit\(\);/)
})

test('Windows caption UI: private desktop channels with sender guards, 1280x820 window, context menu, menu items', () => {
  // Window outer size/min size (upstream createWindow 1280x820 / min 520x600; Swift WindowMetrics parity).
  assert.match(main, /const win = new BrowserWindow\(\{\s*width: 1280,\s*height: 820,\s*minWidth: 520,\s*minHeight: 600,/)
  assert.deepEqual(WINDOWS_UI_CHANNELS, {
    windowsAppearance: 'dsh-desktop:windows-appearance',
    windowsMenu: 'dsh-desktop:windows-menu',
    localeChanged: 'dsh-desktop:locale-changed',
  }, 'private Windows UI channel literals mirror the upstream DESKTOP_IPC subset')
  assert.match(main, /ipcMain\.handle\(WINDOWS_UI_CHANNELS\.windowsMenu, trustedIpc\(\(name: unknown, x: unknown, y: unknown\) => \{/)
  assert.match(main, /ipcMain\.on\(WINDOWS_UI_CHANNELS\.windowsAppearance, \(event, _language: unknown, color: unknown, symbolColor: unknown\) => \{/)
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
  assert.doesNotMatch(appItems, /command manager|toggleDevTools|menuSettings|Settings/,
    'chamber product ruling drops Settings/CLI/Toggle DevTools items')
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
  assert.match(main, /if \(editingKeyTarget === win\.webContents\) \{\s*shortcuts\.resetInput\(\);\s*win\.webContents\.setIgnoreMenuShortcuts\(true\);\s*return;\s*\}/,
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
  // Microphone: request/check handlers delegate to the pure predicates; other permissions stay allowlisted.
  assert.match(main, /setPermissionRequestHandler\(\(wc, permission, callback, details\) => \{[\s\S]*?allowsMicrophoneRequest\(\{/)
  assert.match(main, /setPermissionCheckHandler\(\(wc, permission, requestingOrigin, details\) => \{[\s\S]*?allowsMicrophoneCheck\(\{/)
  assert.match(main, /callback\(isChamberPermissionGranted\(permission\)\)/, 'non-media permissions keep the chamber allowlist')
  const origin = 'http://127.0.0.1:17500'
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingUrl: origin + '/', mediaTypes: ['audio'], controlPlaneOrigin: origin }), true)
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingUrl: origin + '/', mediaTypes: ['video'], controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingUrl: origin + '/api/i/x/', mediaTypes: ['audio'], controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: false, isMainFrame: true, requestingUrl: origin + '/', mediaTypes: ['audio'], controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneRequest({ permission: 'media', isPrimaryContents: true, isMainFrame: false, requestingUrl: origin + '/', mediaTypes: ['audio'], controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneRequest({ permission: 'geolocation', isPrimaryContents: true, isMainFrame: true, requestingUrl: origin + '/', controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneCheck({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingOrigin: origin, mediaType: 'audio', controlPlaneOrigin: origin }), true)
  assert.equal(allowsMicrophoneCheck({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingOrigin: origin, mediaType: 'video', controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneCheck({ permission: 'media', isPrimaryContents: true, isMainFrame: true, requestingOrigin: 'http://127.0.0.1:17501', mediaType: 'audio', controlPlaneOrigin: origin }), false)
  assert.equal(allowsMicrophoneCheck({ permission: 'media', isPrimaryContents: true, isMainFrame: false, requestingOrigin: origin, mediaType: 'audio', controlPlaneOrigin: origin }), false)
  assert.equal(isPrimaryMicrophoneContents(null, undefined), false, 'missing wc must not match a missing primary window')
  assert.equal(isPrimaryMicrophoneContents(undefined, null), false)
  assert.equal(isPrimaryMicrophoneContents(null, null), false)
  const primaryContents = { id: 1 }
  assert.equal(isPrimaryMicrophoneContents(primaryContents, primaryContents), true)
  assert.equal(isPrimaryMicrophoneContents({ id: 2 }, primaryContents), false)
  assert.equal(isPrimaryMicrophoneContents(primaryContents, null), false)
  // keep-awake visibility gate (Swift reconcileKeepAwake): setting intent != held blocker.
  assert.match(main, /applyKeepAwakeBlocker\(keepAwakeRequested && keepAwakeWindowVisible\(\)\)/)
  assert.match(main, /win\.on\('show', \(\) => \{ reconcileKeepAwake\(\); \}\);/)
  assert.match(main, /win\.on\('hide', \(\) => \{ reconcileKeepAwake\(\); \}\);/)
  assert.match(main, /win\.on\('minimize', \(\) => \{ reconcileKeepAwake\(\); \}\);/)
  assert.match(main, /win\.on\('restore', \(\) => \{ reconcileKeepAwake\(\); \}\);/)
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

test('session-todo tray contract: validation, label projection, handlers, document-scoped clearing', () => {
  assert.equal(main.split('IPC_CHANNELS.SESSION_TODO_MENU_PUBLISH').length - 1, 1,
    'SESSION_TODO_MENU_PUBLISH referenced exactly once on the main side')
  assert.equal(main.split('IPC_CHANNELS.SESSION_TODO_MENU_OPEN').length - 1, 1,
    'SESSION_TODO_MENU_OPEN referenced exactly once on the main side')
  assert.match(main, /ipcMain\.handle\(IPC_CHANNELS\.SESSION_TODO_MENU_PUBLISH, trustedIpc\(\(payload: unknown\) => \{[\s\S]*?parseSessionTodoSnapshot\(payload\)/)
  assert.match(main, /win\.webContents\.send\(IPC_CHANNELS\.SESSION_TODO_MENU_OPEN, target\)/)
  assert.match(main, /win\.webContents\.on\('did-start-navigation', \(navigation\) => \{[\s\S]*?sessionTodoSnapshot = null;[\s\S]*?refreshTrayMenu\(\);/,
    'main-frame navigation drops the document snapshot and rebuilds the tray')
  assert.match(main, /win\.on\('closed', \(\) => \{[\s\S]*?sessionTodoSnapshot = null;[\s\S]*?refreshTrayMenu\(\);/,
    'window close drops the snapshot and rebuilds the tray')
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
})

test('native file actions/drag wiring + combined will-download gate + crash report hook', () => {
  for (const key of ['fileSave', 'fileReveal', 'clipboardImageRead', 'fileDragPrepare', 'fileDragCancel', 'fileDragStart', 'fileDragRelease']) {
    assert.equal(main.split('DESKTOP_FILE_CHANNELS.' + key).length - 1, 1,
      key + ' must be referenced exactly once on the main side')
    assert.ok(main.includes('ipcMain.handle(DESKTOP_FILE_CHANNELS.' + key + ', trustedIpc('),
      key + ' must be registered behind trustedIpc')
  }
  const gateStart = main.indexOf('session.defaultSession.on(\'will-download\'')
  assert.notEqual(gateStart, -1, 'combined will-download gate is gone')
  const gate = balancedBlock(main, gateStart)
  assert.match(gate, /if \(handleFileSaveDownload\(\(\) => \{ event\.preventDefault\(\); \}, item, contents\)\) return;/,
    'file-save requests are matched before the browser download gate')
  assert.match(gate, /if \(contents === mainWindow\?\.webContents\) \{\s*if \(!isAllowedMainPageDownloadUrl\(item\.getURL\(\)\)\) \{\s*event\.preventDefault\(\);\s*return;\s*\}/,
    'main-page http(s)/blob downloads are allowed; browser-guest/other downloads stay cancelled')
  assert.match(gate, /const name = resolveMainPageDownloadName\(item\.getFilename\(\)\);/,
    'main-page ordinary downloads use the Swift-equivalent sanitized filename')
  assert.match(gate, /const downloadsDir = app\.getPath\('downloads'\);\s*ensureDownloadsDirectory\(downloadsDir\);/, 'main-page ordinary downloads create the Downloads directory first')
  assert.match(gate, /const destination = reserveUniqueDownloadPath\(downloadsDir, name\);/,
    'main-page ordinary downloads silently reserve a unique Downloads path (no save dialog)')
  assert.match(gate, /item\.setSavePath\(destination\);/)
  assert.match(gate, /item\.once\('done', \(_event, state\) => \{\s*if \(state !== 'completed'\) cleanupReservedFile\(destination\);\s*\}\);/,
    'non-completed ordinary downloads clean up only after done')
  assert.match(gate, /let reservedDestination: string \| null = null;[\s\S]*?const destination = reserveUniqueDownloadPath\(downloadsDir, name\);\s*reservedDestination = destination;\s*item\.setSavePath\(destination\);[\s\S]*?catch \(error\) \{[\s\S]*?if \(reservedDestination !== null\) cleanupReservedFile\(reservedDestination\);\s*console\.error\('\[dsh-chamber\] 主页面下载落盘路径准备失败：'/,
    'setSavePath/preparation throws clean up the reservation before preventDefault/cancel')
  assert.doesNotMatch(gate, /setSaveDialogOptions/,
    'ordinary main-page downloads never rely on Chromium default save dialog; explicit fileSave keeps it')
  assert.doesNotMatch(main, /isAllowedBrowserDownloadUrl\(/, 'old same-origin-blob-only main gate is gone')
  const mainPageAt = main.indexOf('function isAllowedMainPageDownloadUrl(')
  assert.notEqual(mainPageAt, -1, 'main-page download scheme predicate is gone')
  const mainPage = balancedBlock(main, mainPageAt)
  assert.match(mainPage, /protocol === 'http:' \|\| protocol === 'https:' \|\| protocol === 'blob:'/, 'Swift WebDownloads http(s)/blob implicit policy')
  assert.doesNotMatch(mainPage, /data:|file:/, 'other schemes stay rejected')
  const saveAt = main.indexOf('function handleFileSaveDownload(')
  assert.notEqual(saveAt, -1)
  const save = balancedBlock(main, saveAt)
  assert.match(save, /isFileDownloadRequestUrl\(url\)/)
  assert.match(save, /contents !== entry\.owner\.webContents[\s\S]*?preventDefault\(\);[\s\S]*?item\.cancel\(\);/,
    'foreign download owners are rejected')
  assert.match(save, /entry\.request\.mode === 'saveAs'[\s\S]*?setSaveDialogOptions\(\{[\s\S]*?showOverwriteConfirmation[\s\S]*?createDirectory/)
  assert.match(save, /const downloadsDir = app\.getPath\('downloads'\);\s*ensureDownloadsDirectory\(downloadsDir\);[\s\S]*?reserveUniqueDownloadPath\(downloadsDir, name\)/)
  assert.match(save, /item\.setSavePath\(destination\)/)
  assert.match(save, /item\.once\('done', \(_event, state\) => \{[\s\S]*?state === 'completed'[\s\S]*?cleanupReservedFile\(entry\.reserved\)[\s\S]*?File download interrupted/,
    'done states map to saved/cancelled/interrupted, cleaning reserved files only after done')
  const settleAt = main.indexOf('function settlePendingFileSave(')
  assert.notEqual(settleAt, -1)
  const settle = main.slice(settleAt, main.indexOf('function cancelPendingFileSave(', settleAt))
  assert.doesNotMatch(settle, /removeReservedDownloadFile\(/,
    'timeout/abort/cancel must not delete the reserved file while Chromium holds it open')
  assert.match(settle, /entry\.item\?\.cancel\(\);/,
    'settle cancels the active download item')
  assert.match(settle, /if \(entry\.item === null\) cleanupReservedFile\(entry\.reserved\);/,
    'settle only cleans immediately when no download item ever existed')
  const cleanupAt = main.indexOf('function cleanupReservedFile(')
  assert.notEqual(cleanupAt, -1)
  assert.match(balancedBlock(main, cleanupAt), /removeReservedDownloadFile\(reserved\)/)
  assert.match(main, /win\.webContents\.downloadURL\(url\)/, 'file-save starts the native download')
  assert.match(main, /win\.webContents\.startDrag\(\{ file, icon \}\)/, 'fileDragStart hands the verified temp file to OS drag')
  assert.match(main, /app\.getFileIcon\(prepared, \{ size: 'normal' \}\)/)
  assert.match(main, /fileDragFiles = new DragFiles\(app\.getPath\('temp'\)\)/)
  assert.match(main, /async function disposeFileTransfers\(\): Promise<void> \{[\s\S]*?ipcMain\.removeHandler\(channel\)[\s\S]*?files\.dispose\(\)/,
    'quit cleanup aborts preparations, removes handlers and disposes DragFiles')
  const cleanup = balancedBlock(main, main.indexOf('function runQuitCleanupChain()'))
  assert.match(cleanup, /disposeFileTransfers\(\)/, 'quit cleanup chain disposes native file transfers')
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
  assert.match(fatal, /latestCrashReportPath = crashReportPath;/,
    'the written crash report path is recorded for recovery actions/Help')
  assert.match(main, /crashReport: shouldWriteRendererGoneCrashReport\(details\.reason, quitRequested\)/,
    'renderer-gone writes crash-*.log only for real abnormal exits (not clean-exit/quit)')
  assert.match(main, /event: 'child-process-gone',[\s\S]*?crashReport: false,/,
    'GPU/Utility child-process-gone keeps fatal-report.log but never pollutes crash-*.log')
  assert.match(fatal, /return crashReportPath === undefined \? \{ line \} : \{ line, crashReportPath \};/,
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
  assert.match(authorize, /if \(inspection\.activeTasks\) \{\s*const confirmed = await confirmUpdateTasks\(copy\);[\s\S]*?if \(!confirmed\) \{\s*if \(inspection\.installToken !== undefined\) quitTaskProtection\.cancel\(inspection\.installToken\);\s*return \{ ok: false, error: 'update-tasks-cancelled' \};\s*\}/,
    'active/scheduled tasks prompt a confirmation; cancellation does not prepare')
  assert.match(authorize, /const token = inspection\.installToken;/)
  assert.match(authorize, /await quitTaskProtection\.prepare\(token\)/,
    'confirmation precedes prepare(token)')
  assert.match(authorize, /quitTaskProtection\.cancel\(token\);[\s\S]*?const code = updateTaskErrorCode\(error\);/, 'prepare failure cancels the token')
  assert.match(authorize, /return \{ ok: false, error: updateTaskRefusalDetail\(code, copy\) \};/,
    'refusal returns the localized detail to updater')
  assert.match(authorize, /updateInstallAuthorized = true;\s*updateTasksPrepared = true;/,
    'success marks the module-level authorized/prepared state')
  assert.match(authorize, /abort: \(\) => \{\s*updateInstallAuthorized = false;\s*updateTasksPrepared = false;\s*quitTaskProtection\.cancel\(token\);\s*\}/,
    'abort releases the flags and cancels the task handoff')
  // Confirmation dialog: default safe button = Install Later (cancelId/defaultId 1).
  const confirmAt = main.indexOf('async function confirmUpdateTasks(copy: ShellStrings): Promise<boolean> {')
  assert.notEqual(confirmAt, -1, 'update task confirmation helper is gone')
  const confirm = balancedBlock(main, confirmAt)
  assert.match(confirm, /title: copy\.updateTasksTitle/)
  assert.match(confirm, /detail: copy\.updateTasksConfirm/)
  assert.match(confirm, /buttons: \[copy\.updateTasksInstall, copy\.updateTasksLater\]/)
  assert.match(confirm, /defaultId: 1,\s*cancelId: 1,/, 'default/cancel is the safe Install Later choice')
  // Refusal dialog + error-code mapping (Swift UpdateTaskProtection.Refusal).
  const codeAt = main.indexOf('function updateTaskErrorCode(')
  assert.notEqual(codeAt, -1)
  const code = balancedBlock(main, codeAt)
  assert.match(code, /message\.includes\('update-tasks-changed'\)[\s\S]*?return 'update-tasks-changed';/)
  assert.match(code, /message\.includes\('update-tasks-stop-unproven'\)[\s\S]*?return 'update-tasks-stop-unproven';/)
  assert.match(code, /message\.includes\('update-tasks-stop-failed'\)[\s\S]*?return 'update-tasks-stop-failed';/)
  const refusalAt = main.indexOf('function updateTaskRefusalDetail(')
  assert.notEqual(refusalAt, -1)
  const refusal = balancedBlock(main, refusalAt)
  assert.match(refusal, /case 'update-tasks-changed': return copy\.updateTasksChanged;/)
  assert.match(refusal, /case 'update-tasks-stop-unproven': return copy\.updateTasksStopUnproven;/)
  assert.match(refusal, /case 'update-tasks-stop-failed': return copy\.updateTasksStopFailed;/)
  assert.match(refusal, /default: return copy\.updateTasksUnavailable;/)
  const refusalDialogAt = main.indexOf('async function showUpdateTasksMessage(')
  assert.notEqual(refusalDialogAt, -1)
  const refusalDialog = balancedBlock(main, refusalDialogAt)
  assert.match(refusalDialog, /title: copy\.updateTasksTitle/)
  assert.match(refusalDialog, /buttons: \[copy\.aboutOk\]/)
  // before-quit: update pending no longer bypasses task protection (even with quitConfirmation off).
  const beforeQuit = balancedBlock(main, main.indexOf("app.on('before-quit', async (event) => {"))
  assert.doesNotMatch(beforeQuit, /if \(!chamberSettings\.quitConfirmation \|\| \(quitFacts\?\.updateDownloadReady \?\? false\)\) \{/,
    'updateDownloadReady is not a direct exemption')
  assert.match(beforeQuit, /const updatePending = quitFacts\?\.updateDownloadReady \?\? false;/)
  assert.match(beforeQuit, /if \(!updatePending && !chamberSettings\.quitConfirmation\) \{\s*finalizeAllowQuit\(false\);\s*return;/)
  assert.match(beforeQuit, /if \(updatePending && \(updateInstallAuthorized \|\| updateTasksPrepared\)\) \{[\s\S]*?finalizeAllowQuit\(false\);\s*return;\s*\}/,
    'authorized/prepared explicit restart or a completed quit-leg prepare skips re-inspection')
  // P2: final allow paths resample update state and re-enter protection once on a late download.
  assert.match(beforeQuit, /const finalizeAllowQuit = \(reenter: boolean\): QuitFinalizationDecision => \{\s*const decision = finalizeQuitUpdateRace\(lateUpdateProtectionRetry, \{\s*currentUpdateDownloadReady: \(\) => hostAssembly\?\.quitFacts\(\)\.updateDownloadReady \?\? false,\s*currentUpdateInstallReady: \(\) => updateInstallAuthorized \|\| updateTasksPrepared,/,
    'quit finalization must resample both updateDownloadReady and install-prepared state')
  assert.match(beforeQuit, /retryProtection: \(\) => \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?lateUpdateProtectionRetry = true;[\s\S]*?confirmingQuit = false;[\s\S]*?app\.quit\(\);[\s\S]*?\}/,
    'a late download enters before-quit protection once (reset confirmingQuit + app.quit re-entry)')
  assert.match(beforeQuit, /block: \(\) => \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?lateUpdateProtectionRetry = false;[\s\S]*?confirmingQuit = false;[\s\S]*?if \(!quitRequested\) showMainWindow\(\);[\s\S]*?void showUpdateTaskRefusal\(new Error\('update-tasks-changed'\), copy\);/,
    'a repeated late race refuses without looping, keeps the window and shows the update refusal')
  assert.match(beforeQuit, /if \(reasons\.length === 0\) \{[\s\S]*?confirmingQuit = false;\s*finalizeAllowQuit\(true\);/, 'no-reasons allow path resamples before quitting')
  assert.match(beforeQuit, /if \(response === 0\) \{\s*finalizeAllowQuit\(true\);/, 'quit confirmation success path resamples before quitting')
  assert.match(beforeQuit, /await quitTaskProtection\.prepare\(token\);[\s\S]*?updateTasksPrepared = true;[\s\S]*?confirmingQuit = false;[\s\S]*?finalizeAllowQuit\(true\);/, 'updatePending branch resamples/finalizes after prepare')
  assert.match(beforeQuit, /if \(confirmingQuit \|\| updateInstallAuthorizeInFlight\) \{\s*event\.preventDefault\(\);\s*return;\s*\}/,
    'quit confirmation and install authorization stay single-flight')
  assert.match(beforeQuit, /activity = await quitTaskProtection\.inspect\('quit', updatePending\)/,
    'update-pending quit requests an install token (scheduled reminders included)')
  assert.match(beforeQuit, /if \(updatePending\) \{[\s\S]*?console\.warn\('\[dsh-chamber\] 更新待装，退出任务事实不可得：', describeUnknownError\(error\)\);\s*await showUpdateTaskRefusal\(error, copy\);[\s\S]*?confirmingQuit = false;\s*lateUpdateProtectionRetry = false;\s*if \(!quitRequested\) showMainWindow\(\);\s*return;/,
    'unavailable task facts block the install-on-quit leg (no silent allow)')
  assert.match(beforeQuit, /if \(activity\.activeTasks \|\| activity\.scheduledTasks\) \{\s*const confirmed = await confirmUpdateTasks\(copy\);[\s\S]*?if \(!confirmed\) \{\s*if \(activity\.installToken !== undefined\) quitTaskProtection\.cancel\(activity\.installToken\);\s*confirmingQuit = false;\s*lateUpdateProtectionRetry = false;\s*if \(!quitRequested\) showMainWindow\(\);\s*return;\s*\}/,
    'update-pending quit confirms along with scheduled reminders; cancel keeps the window')
  assert.match(beforeQuit, /quitTaskProtection\.cancel\(token\);[\s\S]*?const code = updateTaskErrorCode\(error\);[\s\S]*?await showUpdateTaskRefusal\(error, copy\);/,
    'prepare failure refuses the quit and keeps the window')
  // Non-update quit leg still keeps the unavailable wait/force and quit-confirmation flows.
  assert.match(beforeQuit, /copy\.quitWaitButton, copy\.quitForceButton/)
  assert.match(beforeQuit, /copy\.quitConfirmTitle/)
  // F24 same-class: Force after unavailable task facts must use the final resample helper,
  // never set quitConfirmed directly and bypass late update protection.
  const forceAt = beforeQuit.indexOf('if (response === 1) {')
  assert.ok(forceAt > 0, 'Force branch must exist')
  const forceBranch = balancedBlock(beforeQuit, forceAt)
  assert.match(forceBranch, /finalizeAllowQuit\(true\);/, 'Force routes through finalizeAllowQuit(true)')
  assert.doesNotMatch(forceBranch, /quitConfirmed\s*=\s*true/, 'Force must not set quitConfirmed directly')
  assert.doesNotMatch(forceBranch, /app\.quit\(\)/, 'Force must not call app.quit directly before the late-update resample')
  assert.ok(forceAt > beforeQuit.indexOf('const finalizeAllowQuit ='), 'finalizeAllowQuit is defined before the Force branch')
  assert.match(beforeQuit, /currentUpdateDownloadReady: \(\) => hostAssembly\?\.quitFacts\(\)\.updateDownloadReady \?\? false,/, 'Force reuses the late-update resample helper')
})

test('G-03/G-04/G-08/G-05: reveal receipt whitelist, main-page downloads, renderer-gone clear, Help menu', () => {
  // G-03 reveal handler: trusted sender + non-empty absolute string + receipt whitelist + existence;
  // reveal never reads file contents; success resolves undefined via shell.showItemInFolder.
  const revealAt = main.indexOf('ipcMain.handle(DESKTOP_FILE_CHANNELS.fileReveal, trustedIpc((target: unknown) => {')
  assert.notEqual(revealAt, -1, 'fileReveal handler is gone')
  const reveal = balancedBlock(main, revealAt)
  assert.match(reveal, /typeof target !== 'string' \|\| target\.length === 0 \|\| !path\.isAbsolute\(target\)[\s\S]*?throw new Error\('Invalid reveal path'\);/,
    'reveal requires a non-empty absolute string path')
  assert.match(reveal, /if \(!savedFileReceipts\.has\(target\) && !savedFileReceipts\.has\(resolved\)\) \{\s*throw new Error\('File is not available'\);\s*\}/,
    'reveal only accepts paths from this document receipt whitelist')
  assert.match(reveal, /if \(!existsSync\(resolved\)\) \{[\s\S]*?throw new Error\('File is not available'\);\s*\}/,
    'reveal verifies the path still exists')
  assert.match(reveal, /shell\.showItemInFolder\(resolved\);/, 'reveal only shows the saved file in its folder')
  assert.doesNotMatch(reveal, /readFileSync|readFile\(|createReadStream/, 'reveal never reads file contents')
  assert.doesNotMatch(reveal, /openPath|openExternal/, 'reveal never opens/executes the file')
  const saveAt = main.indexOf('function handleFileSaveDownload(')
  const save = balancedBlock(main, saveAt)
  assert.match(save, /savedFileReceipts\.add\(savedPath\);\s*savedFileReceipts\.add\(path\.resolve\(savedPath\)\);|savedFileReceipts\.add\(savedPath\);/,
    'completed saves record the reveal receipt')
  const navAt = main.indexOf("win.webContents.on('did-start-navigation', (navigation) => {")
  const nav = balancedBlock(main, navAt)
  assert.match(nav, /savedFileReceipts\.clear\(\);/, 'navigation clears the document saved-file receipts')
  const goneAt = main.indexOf("win.webContents.on('render-process-gone', (_event, details) => {")
  assert.notEqual(goneAt, -1, 'render-process-gone handler is gone')
  const gone = balancedBlock(main, goneAt)
  assert.match(gone, /if \(mainWindow === win\) \{\s*savedFileReceipts\.clear\(\);\s*if \(sessionTodoSnapshot !== null\) \{\s*sessionTodoSnapshot = null;\s*refreshTrayMenu\(\);\s*\}\s*\}/,
    'G-08 renderer-gone clears document-scoped sessionTodo snapshot + receipts and rebuilds the tray')
  assert.match(gone, /savedFileReceipts\.clear\(\);[\s\S]*?stopFrameProbe\(\);/, 'renderer-gone cleanup runs before recovery')
  // G-04 helper + gate behavior were locked in the file-actions test above; ensure helper precedes gate use.
  assert.ok(main.indexOf('function isAllowedMainPageDownloadUrl(') < main.indexOf('isAllowedMainPageDownloadUrl(item.getURL())'),
    'main-page scheme predicate is defined before use')
  // G-05 Help submenu → project homepage through the existing external-open budget/allowlist.
  assert.match(main, /const HELP_PAGE_URL = 'https:\/\/github\.com\/panzeyu2013\/dsh-chamber';/,
    'Help page URL matches Swift AppDelegate.helpPageURL')
  const appItemsAt = main.indexOf('const applicationMenuItems = (): MenuItemConstructorOptions[] => {')
  const appItems = balancedBlock(main, appItemsAt)
  assert.match(appItems, /label: copy\.menuHelp,\s*submenu: \[/, 'Application menu has a Help submenu')
  assert.match(appItems, /formatShellCopy\(copy\.menuAppHelp, APP_DISPLAY_NAME\),\s*click: \(\) => \{ openExternally\(HELP_PAGE_URL\); \}/,
    'Help item opens the project homepage via openExternally (budget/allowlist kept)')
  assert.match(appItems, /label: copy\.menuShowLatestReport,\s*click: \(\) => \{ showLatestRecoveryReport\(\); \}/,
    'Help adds locate-latest-diagnostic-report (Swift addRecoveryItems parity)')
  assert.match(appItems, /label: copy\.menuOpenLogsFolder,\s*click: \(\) => \{ openRecoveryLogsFolder\(\); \}/,
    'Help adds open logs folder (controlled userData/logs path)')
  assert.doesNotMatch(appItems, /toggleDevTools|F12|openDevTools/i, 'Help never bypasses debug mode with devtools entries')
})
