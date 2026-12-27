/**
 * Upstream desktop seat lock: both flavors install the
 * \`globalThis.dshDesktop\` carrier the official Web client looks for, and the carrier
 * keeps the upstream shape (protocolVersion 1 + status/open/subscribe) with an
 * identical phase mapping on both sides (one chamber UpdateState source).
 *
 * S-51 (the `data-platform` document mark) is locked by
 * test/ipc/desktop-carrier-surface.test.ts ④ — do not re-pin it here.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../scripts/dev/test-support/source-text.ts'

const DESKTOP = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(DESKTOP, '..', '..')
/** Source locks must see code, not comments: a commented-out line must not satisfy them. */
const read = (file: string): string => stripComments(readFileSync(file, 'utf8'))
const preload = read(join(DESKTOP, 'electron', 'preload.cts'))
const shim = read(join(REPO_ROOT, 'macos', 'Sources', 'DSHChamber', 'Resources', 'bridge-shim.js'))
const upstreamPreload = (name: string): string => read(join(REPO_ROOT, 'vendor', 'harness-checkout', 'apps', 'desktop', 'src', name))
const preloadCaption = upstreamPreload('preload-caption.ts')
const preloadWindows = upstreamPreload('preload-windows.ts')
const preloadMenu = upstreamPreload('preload-menu.ts')

test('S-52: both flavors expose the upstream dshDesktop carrier', () => {
  const arms: [string, string][] = [['preload', preload], ['shim', shim]]
  for (const [name, text] of arms) {
    assert.match(text, /dshDesktop/, name + ' must install the dshDesktop carrier')
    assert.match(text, /protocolVersion: 1,/, name + ' must carry upstream protocolVersion 1')
    assert.match(text, /status: (?:function \(\)|\(\) =>)/, name + ' must implement status()')
    assert.match(text, /open: (?:function \(\)|\(\) =>)/, name + ' must implement open()')
    assert.match(text, /subscribe: (?:function|\(|listener =>)/, name + ' must implement subscribe()')
    // One mapping, both arms: downloaded → ready, everything else idle-ish.
    assert.match(text, /case 'downloaded':\s+return withVersion\('ready'\)/, name + ' maps downloaded → ready')
    assert.match(text, /default:\s+return \{ phase: 'idle' \}/, name + ' maps up-to-date/unknown → idle')
  }
})

test('native theme seat: the Electron arm observes data-ds-theme-source like upstream', () => {
  // Upstream syncNativeTheme() (apps/desktop/src/preload-theme.ts): the Web UI writes
  // html[data-ds-theme-source]; the bootstrap mirrors it to the host so window chrome
  // follows the APP palette instead of the OS appearance. Only the Electron arm
  // carries the observer — the Swift shell already follows page facts
  // (ShellPageFacts → applyAppearance, design 25 §5.3) — so the shared channel keeps
  // its member on both faces while the node edge is a documented no-op.
  assert.match(preload, /'data-ds-theme-source'/, 'the observer reads the theme-source attribute')
  assert.match(preload, /'dsh-chamber:native-theme-set'/, 'the observer invokes the theme channel')
  assert.match(preload, /typeof MutationObserver === 'undefined'\) return/, 'DOM-less hosts skip')
  assert.match(preload, /function syncNativeTheme\(\): void \{/, 'bootstrap-internal observer')
  // Upstream current pin (preload-app.ts:133 syncNativeTheme() + preload-theme.ts):
  // the observer runs on EVERY platform — Windows titleBarOverlay chrome and
  // prefers-color-scheme queries follow the app palette too. A darwin-only guard
  // would leave electron-edges.nativeThemeSet without a Windows caller.
  const syncNativeThemeBody = preload.slice(
    preload.indexOf('function syncNativeTheme(): void {'),
    preload.indexOf('function markDocumentPlatform(): void {'),
  )
  assert.ok(syncNativeThemeBody.includes('MutationObserver'), 'the theme observer body is present')
  assert.doesNotMatch(syncNativeThemeBody, /process\.platform/, 'the Electron theme observer must run on every platform like upstream')
  assert.match(preload, /MutationObserver\(send\)\.observe\(document\.documentElement/,
    'the observer watches the root attribute')
  const shellSettings = read(join(DESKTOP, 'shell-ipc-settings.ts'))
  assert.match(shellSettings, /IPC_CHANNELS\.NATIVE_THEME_SET/, 'core handles the channel')
  assert.match(shellSettings, /deps\.edges\.nativeThemeSet\(source\)/, 'core routes it through the host edge')
  const electronEdges = read(join(DESKTOP, 'electron', 'electron-edges.ts'))
  assert.match(electronEdges, /nativeTheme\.themeSource = source/, 'Electron sets nativeTheme.themeSource')
  const nodeEdges = read(join(DESKTOP, 'node-edges.ts'))
  assert.match(nodeEdges, /nativeThemeSet\(_source: 'light' \| 'dark' \| 'system'\)/,
    'the Swift face keeps the member for the shared edge type')
  assert.match(nodeEdges, /nativeThemeSet\(_source: 'light' \| 'dark' \| 'system'\) \{\s*\}/,
    'the Swift arm stays an empty no-op (the member exists only for the shared edge type)')
})

test('S-52: the carrier classifies the failed operation like upstream', () => {
  // Upstream DesktopUpdateFailureKind: the official error copy is chosen from
  // presentation.failure. Both arms track the in-flight operation and name it on
  // error; both arms prefer UpdateState.failureKind for the two network classes
  // the updater exposes, with the older failedOperation/observed-operation fallback.
  assert.match(preload, /let upstreamActiveOperation: 'check' \| 'download' \| 'install' = 'check'/)
  assert.match(preload, /failure: state\.failureKind \?\? state\.failedOperation \?\? upstreamActiveOperation/,
    'Electron error presentation prefers failureKind, then failedOperation, then the observed operation fallback')
  assert.match(preload, /percent: Math\.floor\(state\.downloadPercent\)/,
    'Electron downloading percent is floored like upstream presentDesktopUpdate')
  assert.match(preload, /readonly failure\?: 'check' \| 'download' \| 'install' \| 'check-network' \| 'download-network'/,
    'Electron presentation failure union carries the two network kinds the updater exposes')
  assert.match(shim, /var upstreamActiveOperation = 'check'/)
  assert.match(
    shim,
    /failed\.failure = state\.failureKind === 'check-network' \|\| state\.failureKind === 'download-network'\s*\? state\.failureKind : upstreamActiveOperation/,
    'Swift error presentation prefers the classified failureKind with upstreamActiveOperation fallback',
  )
  assert.match(
    shim,
    /downloading\.percent = Math\.floor\(state\.downloadPercent\)/,
    'Swift downloading percent is floored like upstream presentDesktopUpdate',
  )
  for (const [name, text] of [['preload', preload], ['shim', shim]] as [string, string][]) {
    assert.match(text, /upstreamActiveOperation = 'download'/, name + ' tracks download failures')
    assert.match(text, /upstreamActiveOperation = 'install'/, name + ' tracks install failures')
    assert.match(text, /'checking'\) upstreamActiveOperation = 'check'/, name + ' tracks check failures')
  }
})

test('S-52: both flavors expose the chamber fileActions.reveal compatibility extension', () => {
  // Upstream preload-app.ts fileActions has no reveal; the Swift shim already exposes
  // desktopFileActions.reveal (artifactTransfer.reveal) and the renderer's vendor
  // patch tries window.dshDesktop.fileActions.reveal(path) before remote.desktopFiles.open.
  // The Electron preload mirrors it over the private dsh-desktop:file-reveal channel.
  assert.match(preload, /reveal: \(path: string\) => ipcRenderer\.invoke\(DESKTOP_FILE_CHANNELS\.fileReveal, path\)/)
  assert.match(shim, /reveal: function \(path\) \{ return invoke\('dsh-chamber:artifact-reveal', \{ path: path \}\) \}/)
  assert.match(shim, /reveal: artifactTransfer\.reveal/)
})

test('Windows caption seat: upstream preload-caption mark + hidden-titlebar window branch', () => {
  // Upstream division (alpha.1): preload-caption.ts owns the titlebar mark, the
  // root.lang observer that refreshes the caption menu labels, installCaptionMenu()
  // and the syncWindowsAppearance() call; preload-windows.ts owns only the
  // two-value palette push; preload-menu.ts owns the shadow-DOM caption menubar;
  // windows-layout.ts owns the height. The shared Web UI's Windows branch keys off
  // html[data-windows-titlebar] and the height variable.
  assert.match(preloadCaption, /export function installWorkspaceCaption\(\): void \{/)
  assert.match(preloadCaption, /import \{ syncWindowsAppearance \} from '\.\/preload-windows\.ts'/)
  assert.match(preloadCaption, /import \{ installCaptionMenu \} from '\.\/preload-menu\.ts'/)
  assert.match(preloadCaption, /root\.dataset\.windowsTitlebar = ''/)
  assert.match(preloadCaption, /--dsh-windows-titlebar-height/)
  assert.match(preloadCaption, /installCaptionMenu\(\)/)
  assert.match(preloadCaption, /menu\.update\(\)/)
  assert.match(preloadCaption, /\.observe\(document\.documentElement, \{ attributes: true, attributeFilter: \['lang'\] \}\)/)
  assert.match(preloadCaption, /syncWindowsAppearance\(\)/)
  assert.match(preloadCaption, /window\.addEventListener\('pagehide'[\s\S]*?disconnect\(\)[\s\S]*?menu\.dispose\(\)/)
  assert.match(preloadWindows, /export function syncWindowsAppearance\(\): void \{/)
  assert.match(preloadWindows, /ipcRenderer\.send\(DESKTOP_IPC\.windowsAppearance, \.\.\.\w+\)/,
    'preload-windows pushes the measured palette to windowsAppearance')
  assert.doesNotMatch(preloadWindows, /root\.lang|menu\.update\(\)|installCaptionMenu\(\)/,
    'the palette-only preload-windows.ts does not own language or caption-menu updates')
  assert.match(preloadMenu, /export function installCaptionMenu\(\)/)
  assert.match(preload, /process\.platform !== 'win32'\) return/, 'the mark is win32-only')
  assert.match(preload, /root\.dataset\.windowsTitlebar = ''/)
  assert.match(preload, /root\.style\.setProperty\('--dsh-windows-titlebar-height', WINDOWS_TITLEBAR_HEIGHT \+ 'px'\)/)
  assert.match(preload, /const syncWindowsAppearance = \(\): void => \{/, 'upstream syncWindowsAppearance is inlined')
  assert.match(preload, /markWindowsTitlebar\(\);?$/m)
  // Mirrored constants must stay equal (preload cannot import across the CJS boundary).
  const mainWindow = read(join(DESKTOP, 'electron', 'main-window.ts'))
  const shippedLayout = read(join(DESKTOP, 'electron', 'windows-layout.ts'))
  const layoutHeight = shippedLayout.match(/export const WINDOWS_TITLEBAR_HEIGHT = (\d+)/)?.[1]
  const preloadHeight = preload.match(/const WINDOWS_TITLEBAR_HEIGHT = (\d+);?$/m)?.[1]
  assert.equal(layoutHeight, '40', 'windows-layout.ts mirrors upstream windows-layout.ts:4')
  assert.equal(preloadHeight, layoutHeight, 'preload mirrors the caption height (self-contained CJS copy)')
  assert.match(mainWindow, /import \{ WINDOWS_TITLEBAR_HEIGHT \} from '\.\/windows-layout\.ts'/,
    'main-window imports the shipped single-source caption height')
  assert.match(mainWindow, /height: WINDOWS_TITLEBAR_HEIGHT,/, 'overlay dimensions use the imported constant')
  assert.match(mainWindow, /titleBarStyle: 'hidden' as const/, 'upstream main.ts:118-122 win32 branch')
  assert.match(mainWindow, /titleBarOverlay: \{/)
  assert.match(preload, /markWindowsTitlebar\(\);?$/m, 'bootstrap installs the mark')
})

test('Windows caption appearance/menu/locale seat: upstream preload-caption + preload-windows + preload-menu split inlined', () => {
  // Electron-internal channels (not A-bridge manifest members; desktop-carrier-surface
  // pins the preload literals equal to main's windows-ui-channels.ts). preload.cts
  // inlines the three upstream sources into one self-contained CJS runtime; this
  // lock asserts behavior, not the inlined helper/variable names.
  assert.match(preload, /APPEARANCE: 'dsh-desktop:windows-appearance'/)
  assert.match(preload, /MENU: 'dsh-desktop:windows-menu'/)
  assert.match(preload, /LOCALE_CHANGED: 'dsh-desktop:locale-changed'/)
  // Caption menubar: Shadow DOM host, Application/Edit buttons (zh/en labels follow
  // the page language), mounted into the upstream AppFrame overlay seat, keyboard
  // navigation, editor focus/selection restore, native popup invoke.
  assert.match(preload, /host\.dataset\.windowsMenu = ''/)
  assert.match(preload, /host\.attachShadow\(\{ mode: 'open' \}\)/)
  assert.match(preload, /application: '应用', edit: '编辑', menuBar: '应用菜单'/)
  assert.match(preload, /application: 'Application', edit: 'Edit', menuBar: 'Application menu'/)
  assert.match(preload, /document\.querySelector\('\[data-shell-overlay\]'\)/)
  assert.match(preload, /createButton\('application', 0\), createButton\('edit', 1\)/)
  assert.match(preload, /ipcRenderer\.invoke\(DESKTOP_WINDOWS_CHANNELS\.MENU, name, rect\.left, rect\.bottom\)/)
  assert.match(preload, /event\.key === 'ArrowLeft' \|\| event\.key === 'ArrowRight'/)
  assert.match(preload, /event\.key === 'ArrowDown'/)
  assert.match(preload, /document\.addEventListener\('focusout', rememberEditor, true\)/)
  assert.match(preload, /restoreEditor\(\)/)
  // Palette probe + appearance/locale pushes: CSS tokens measured through a 1x1 canvas,
  // root.lang observation refreshes the caption menu + sends localeChanged separately
  // from the two-value appearance push; body attributes / head observers and pagehide cleanup.
  assert.match(preload, /--dsw-specific-sidebar-fill\);color:var\(--dsw-alias-label-primary\)/)
  assert.match(preload, /canvas\.getContext\('2d', \{ willReadFrequently: true \}\)/)
  assert.match(preload, /root\.lang/)
  assert.match(preload, /\.observe\(root, \{ attributes: true, attributeFilter: \['lang'\] \}\)/)
  assert.match(preload, /menu\.update\(\)/)
  assert.match(preload, /'pagehide'[\s\S]*?disconnect\(\)[\s\S]*?menu\.dispose\(\)/)
  assert.match(preload, /attributeFilter: \['data-ds-dark-theme', 'style'\]/)
  assert.match(preload, /\.observe\(document\.head, \{ childList: true, subtree: true, characterData: true \}\)/)
  assert.match(preload, /ipcRenderer\.send\(DESKTOP_WINDOWS_CHANNELS\.LOCALE_CHANGED, [^)]+\)/)
  assert.match(preload, /ipcRenderer\.send\(DESKTOP_WINDOWS_CHANNELS\.APPEARANCE, [^,)]+, [^,)]+\)/)
  assert.doesNotMatch(preload, /DESKTOP_WINDOWS_CHANNELS\.APPEARANCE,[^)]*,[^)]*,/,
    'appearance stays a two-value push; language is carried by localeChanged only')
  assert.match(preload, /window\.addEventListener\(\s*'pagehide'/)
  assert.match(preload, /document\.head\.addEventListener\('load', [^,]+, true\)/)
})

test('Windows shared-texture seat: preload exposes dshDesktop.textures only on the Electron arm', () => {
  // Upstream preload-app.ts:69 wires createSharedTextureClientExport(ipcRenderer) into
  // dshDesktop.textures; the Swift shim's dshDesktopApi carries no textures member.
  assert.match(preload, /textures: createSharedTextureClientExport\(ipcRenderer\),/)
  assert.match(preload, /finishTransferSharedTexture\(message\.transfer\)/)
  assert.match(preload, /'dsh-desktop:shared-texture'/)
  const shimCarrier = shim.match(/var dshDesktopApi = \{([\s\S]*?)\n  \}/)
  assert.ok(shimCarrier !== null, 'bridge-shim.js must keep dshDesktopApi')
  assert.equal(/\btextures\s*:/.test(shimCarrier[1]), false, 'Swift shim stays without dshDesktop.textures')
})

test('S-54: Electron window options have no darwin/Linux branch; Swift keeps the macOS chrome seats', () => {
  // macOS and Linux Electron support are removed (2026-12 rulings): Electron supports
  // Windows only (titleBarStyle hidden + titleBarOverlay caption). There is no
  // hiddenInset/traffic-light/vibrancy or Linux first-frame fallback left.
  const mainWindow = read(join(DESKTOP, 'electron', 'main-window.ts'))
  for (const main of [read(join(DESKTOP, 'electron', 'main.ts')), mainWindow]) {
    assert.doesNotMatch(main, /process\.platform === 'darwin'/, 'Electron main must not carry a darwin branch')
    assert.doesNotMatch(main, /titleBarStyle: 'hiddenInset' as const/, 'hiddenInset is gone with macOS Electron')
    assert.doesNotMatch(main, /trafficLightPosition:/, 'traffic-light inset is Swift-only now')
    assert.doesNotMatch(main, /vibrancy: 'sidebar' as const/)
    assert.doesNotMatch(main, /visualEffectState: 'active' as const/)
    assert.doesNotMatch(main, /backgroundColor: '#00000000'/)
    assert.doesNotMatch(main, /acceptFirstMouse/)
    // Windows keeps its overlay caption and opaque chrome fill; no Linux fallback remains.
    assert.doesNotMatch(main, /: \{ backgroundColor: '#0f1115' \}/, 'the removed Linux Electron first-frame fallback is gone')
    assert.doesNotMatch(main, /process\.platform === 'linux'/, 'no Linux Electron branch remains in main')
  }
  assert.match(mainWindow, /titleBarStyle: 'hidden' as const/, 'the Windows caption branch stays')
  // Swift shell retains its own macOS chrome seats (hiddenInset equivalent + sidebar material).
  const swiftController = readFileSync(
    join(REPO_ROOT, 'macos', 'Sources', 'DSHChamber', 'MainWindowController.swift'),
    'utf8',
  )
  assert.match(swiftController, /\.fullSizeContentView/, 'Swift keeps full-size content / hidden titlebar')
  assert.match(swiftController, /window\.titlebarAppearsTransparent = true/, 'Swift keeps the transparent titlebar')
  assert.match(swiftController, /ShellWindowMaterial\.install\(in: window, webView: webView\)/, 'Swift keeps the sidebar material seat')
  assert.match(swiftController, /ShellTrafficLightInset\.apply\(to: window\)/, 'Swift keeps the traffic-light inset seat')
  const swiftMaterial = readFileSync(
    join(REPO_ROOT, 'macos', 'Sources', 'DSHChamber', 'ShellWindowMaterial.swift'),
    'utf8',
  )
  assert.match(swiftMaterial, /effect\.material = \.sidebar/, 'Swift keeps the sidebar vibrancy material')
})

test('S-55: Electron preload no longer publishes the darwin vibrancy marker; Swift shim keeps it', () => {
  // The page rules gate on html[data-platform=darwin][data-window-vibrancy]. That
  // marker is Swift-shell only now: Electron preload writes data-platform and has
  // no darwin branch, while the Swift shim (macos/) keeps publishing the vibrancy
  // marker locked by CrossLanguageLockstepTests.
  assert.equal(preload.includes('windowVibrancy'), false, 'Electron preload must not publish the darwin vibrancy marker')
  assert.doesNotMatch(preload, /process\.platform === 'darwin'/, 'Electron preload must not carry a darwin branch')
  assert.match(preload, /dataset\.platform = process\.platform/, 'the platform mark stays (upstream preload-platform.ts)')
  assert.match(shim, /dataset\.windowVibrancy = 'true'/, 'Swift shim keeps the darwin vibrancy marker')
})

test('S-52: the carrier is installed before info hydration', () => {
  const installAt = preload.search(/^exposeDesktopCarrier\(\);?$/m)
  assert.ok(
    installAt >= 0 && installAt < preload.indexOf('requestAppInfo().then('),
    'Electron: the carrier must precede the bridge payload request',
  )
  // lastIndexOf: the rehydrate helper declares an earlier fetchInfo call, the
  // kick-off at the end of the IIFE is the one that must follow the carrier.
  // Both indexes must exist: a renamed carrier would make this assertion
  // vacuously true (-1 < n).
  const carrierInstall = shim.indexOf("defineWindowGlobal('dshDesktop', dshDesktopApi)")
  const hydrationKickoff = shim.lastIndexOf('fetchInfo(INFO_MAX_ATTEMPTS + 1)')
  assert.ok(carrierInstall !== -1, 'Swift: the shim must install the dshDesktop carrier')
  assert.ok(hydrationKickoff !== -1, 'Swift: the shim must kick off info hydration')
  assert.ok(
    carrierInstall < hydrationKickoff,
    'Swift: the carrier must precede info hydration',
  )
})

test('S-53: the Electron flavor mirrors the fullscreen mark like the Swift shell', () => {
  // vendor apps/desktop/src/preload-platform.ts writes html[data-fullscreen]; the
  // Electron flavor has no preload equivalent, so main pushes the same expression on
  // enter/leave and replays it after every load (the Swift shell does it natively in
  // ShellWindowFullscreenMark.swift — same spelling, same dataset form).
  const mainWindow = read(join(DESKTOP, 'electron', 'main-window.ts'))
  const swift = readFileSync(
    join(REPO_ROOT, 'macos', 'Sources', 'DSHChamber', 'ShellWindowFullscreenMark.swift'),
    'utf8',
  )
  for (const [name, text] of [['main-window', mainWindow], ['swift', swift]] as const) {
    assert.match(text, /document\.documentElement\.dataset\.fullscreen = 'true'/, name + ' must set the fullscreen mark')
    assert.match(text, /delete document\.documentElement\.dataset\.fullscreen/, name + ' must clear the fullscreen mark')
  }
  for (const event of ['enter-full-screen', 'leave-full-screen']) {
    assert.ok(mainWindow.includes("'" + event + "'"), 'main must listen to ' + event)
  }
  assert.match(mainWindow, /did-finish-load/, 'main must replay the mark after a load')
})

test('item 71: both flavors read the questionnaire machine description from the info payload', () => {
  // Upstream preload-app.ts exposes dshDesktop.deviceInfo() reading the info payload;
  // the payload field is produced once in shell-ipc-settings.ts (readDeviceInfo).
  assert.match(preload, /deviceInfo: \(\) => readAppInfo\(\)\.then/, 'preload must read the payload on demand')
  assert.match(shim, /deviceInfo: function \(\)/, 'shim must expose deviceInfo')
  assert.match(shim, /fetchInfo\(INFO_MAX_ATTEMPTS \+ 1\)/, 'shim must read the payload through the info channel')
})

test('S-56: both flavors expose the upstream host-path carrier', () => {
  // Upstream apps/desktop/src/preload-app.ts:79-84 (__DSH_HOST_PATHS__): the composer
  // cites dropped/picked files and folders that have a real host path as @ references.
  // Electron mirrors webUtils.getPathForFile exactly; the Swift shell cannot query
  // WebKit for a DOM File path, so its shim pairs the event batch with a native
  // drag-pasteboard catalog. Both arms install the global at documentStart and gate
  // on the chamber renderer's painted-source document mark.
  assert.match(preload, /contextBridge\.exposeInMainWorld\('__DSH_HOST_PATHS__'/)
  assert.match(preload, /webUtils\.getPathForFile/)
  assert.match(preload, /function exposeHostPaths\(\): void \{/)
  assert.match(preload, /data-chamber-painted-source/)
  const hostPathsCall = preload.search(/^exposeHostPaths\(\);?$/m)
  const bridgeRequest = preload.indexOf('requestAppInfo().then(')
  assert.notEqual(hostPathsCall, -1, 'Electron: the bootstrap must call exposeHostPaths()')
  assert.notEqual(bridgeRequest, -1, 'Electron: the bridge payload request must stay')
  assert.ok(hostPathsCall < bridgeRequest, 'Electron: the carrier must precede the bridge payload request')
  assert.match(shim, /defineWindowGlobal\('__DSH_HOST_PATHS__', \{ pathFor: hostPathFor \}\)/)
  assert.match(shim, /defineWindowGlobal\('__dshChamberHostPaths', adoptHostPathCatalog\)/)
  assert.match(shim, /data-chamber-painted-source/)
  const scope = read(join(REPO_ROOT, 'packages', 'renderer', 'src', 'host-path-scope.ts'))
  assert.match(scope, /HOST_PATH_SCOPE_ATTRIBUTE = 'data-chamber-painted-source'/)
  assert.match(scope, /export function publishHostPathScope/)
  // The VALUE contract too: both carriers compare against the local instance id, and a
  // rename would otherwise silently disable the carrier on both flavors with every gate
  // green (fail-closed, but the feature dies unnoticed).
  const localInstance = read(join(REPO_ROOT, 'packages', 'renderer', 'src', 'local-instance.ts'))
  assert.match(localInstance, /LOCAL_INSTANCE_ID = 'local'/)
  assert.match(preload, /getAttribute\('data-chamber-painted-source'\) === 'local'/)
  assert.match(shim, /getAttribute\('data-chamber-painted-source'\) === 'local'/)
})
