/**
 * Windows Electron main-process startup alignment locks (2026-12 Windows reactivation).
 *
 * main.ts imports electron and cannot be imported by node:test; these source locks
 * pin each startup repair with the same evidence style as main-decision-gates:
 *   - app session identity (design 25 3.3.1) resolved/generated once and handed to
 *     createHostAssembly, never logged, while managed dsh children keep stripping
 *     DSH_CHAMBER_*;
 *   - the startup runHostAttempts reconciliation wave after plane start and before
 *     the startup tail (same order as sidecar-entry);
 *   - the dsh-chamber:shell-visibility dispatch (event name / detail shape locked
 *     against the renderer parser and the Swift shell);
 *   - focusMainWindow wiring for dsh-chamber://open deep links;
 *   - the whenReady rejection boundary and the Windows single-instance / protocol /
 *     second-instance argv deep-link routes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { APP_SESSION_ID_PATTERN, resolveAppSessionId } from '../../connection-intent.ts'
import { balancedBlock } from '../runtime/source-blocks.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = join(HERE, '..', '..')
const REPO_ROOT = join(DESKTOP, '..', '..')
const read = (file: string): string => readFileSync(file, 'utf8')
const code = (file: string): string => stripComments(read(file))
const main = code(join(DESKTOP, 'electron', 'main.ts'))
const visibility = code(join(DESKTOP, 'electron', 'window-visibility.ts'))
const winSource = code(join(DESKTOP, 'electron', 'main-window.ts'))
const recoverySource = code(join(DESKTOP, 'electron', 'startup-recovery.ts'))
const readyAt = main.search(/app\s*\.whenReady\(\)\s*\.then\(async \(\) => \{/)
const ready = balancedBlock(main, readyAt)
const browserGuestsSource = code(join(DESKTOP, 'electron', 'browser-guests.ts'))
const sidecarEntry = code(join(DESKTOP, 'sidecar-entry.ts'))
const hostAssembly = code(join(DESKTOP, 'host-assembly.ts'))
const shellCore = code(join(DESKTOP, 'shell-core.ts'))

test('app session identity: Electron resolves/generates one non-secret id and passes it to the shared host assembly', () => {
  assert.match(main, /import \{\s*APP_SESSION_ID_ENV,\s*APP_SESSION_ID_FLAG,\s*APP_SESSION_ID_PATTERN,\s*resolveAppSessionId,?\s*\} from '\.\.\/connection-intent\.ts';?$/m)
  assert.match(main, /const appSessionResolution = resolveAppSessionId\(process\.argv\.slice\(1\), process\.env\);?$/m)
  assert.match(main, /const appSessionId = appSessionResolution\.session \?\? randomUUID\(\)\.toLowerCase\(\);?$/m)
  assert.match(main, /process\.env\[APP_SESSION_ID_ENV\] = appSessionId;?$/m)
  const callStart = main.indexOf('const assembly = await createHostAssembly({')
  assert.notEqual(callStart, -1, 'createHostAssembly call is gone')
  const call = balancedBlock(main, callStart)
  assert.match(call, /appSessionId,/, 'createHostAssembly receives the process-scoped app session id')
  assert.doesNotMatch(main, /$\{appSessionId\}/, 'the session id value never enters a log payload')
  assert.match(hostAssembly, /appSessionId: deps\.appSessionId \?\? null/, 'host assembly hands the id to the connection-intent store')
  const spawnDsh = code(join(REPO_ROOT, 'packages', 'control-plane', 'src', 'spawn-dsh.ts'))
  assert.match(spawnDsh, /upper\.startsWith\('DSH_GATEWAY_'\) \|\| upper\.startsWith\('DSH_CHAMBER_'\)\) delete output\[name\]/,
    'managed dsh children still strip every DSH_CHAMBER_* variable')
  // Shape lockstep with the Swift generator (UUID().uuidString.lowercased()).
  const swift = read(join(REPO_ROOT, 'macos', 'Sources', 'DSHChamber', 'AppDelegate.swift'))
  assert.ok(swift.includes('childEnv["DSH_CHAMBER_APP_SESSION_ID"] = UUID().uuidString.lowercased()'),
    'Swift still generates one lowercase UUID per app process')
  const generated = randomUUID().toLowerCase()
  assert.ok(APP_SESSION_ID_PATTERN.test(generated), 'randomUUID().toLowerCase() satisfies the shared shape whitelist')
  assert.ok(APP_SESSION_ID_PATTERN.test('00000000-0000-4000-8000-000000000000'), 'UUID string shape accepted')
  // Resolution order (flag > env) and rejection semantics are the shared leaf.
  assert.equal(resolveAppSessionId([], { DSH_CHAMBER_APP_SESSION_ID: generated }).session, generated)
  assert.equal(resolveAppSessionId(['--app-session-id', 'bad id'], {}).rejected, 'flag')
  assert.equal(resolveAppSessionId([], { DSH_CHAMBER_APP_SESSION_ID: 'bad id' }).rejected, 'env')
  assert.equal(resolveAppSessionId([], {}).session, null)
})

test('startup host attempts: main reconciles remote sources after plane start and before the startup tail, in sidecar order', () => {
  const anchors = [
    ['assembly creation', main.indexOf('const assembly = await createHostAssembly({')],
    ['bindPlane', main.indexOf('assembly.bindPlane(controlPlane)')],
    ['control plane start', main.indexOf('await controlPlane.start()')],
    ['startup host attempts', main.indexOf("void assembly.runHostAttempts({ kind: 'startup' })")],
    ['updater start', main.indexOf('updater.start()')],
    ['main window creation', main.indexOf('const created = createMainWindow(rendererOrigin, true)')],
    ['startup tail', main.indexOf('void assembly.runStartupTail()')],
    ['deep link drain', main.indexOf('drainDeepLinkLaunches()')],
  ] as const
  for (const [name, index] of anchors) assert.notEqual(index, -1, name + ' anchor missing')
  const indexes = anchors.map(([, index]) => index)
  assert.deepEqual([...indexes].sort((a, b) => a - b), indexes,
    'main.ts order must stay assembly -> bindPlane -> start -> startup attempts -> updater -> window -> startup tail -> drain')
  assert.equal(main.match(/assembly\.runHostAttempts\(/g)?.length, 1, 'the startup attempt wave is scheduled exactly once')
  // sidecar-entry keeps the same relative order (the wire contract both flavors share).
  const sidecarAnchors = [
    sidecarEntry.indexOf('await controlPlane.start()'),
    sidecarEntry.indexOf("writeProtocolLine({ notify: 'ready'"),
    sidecarEntry.indexOf("void headless.runHostAttempts({ kind: 'startup' })"),
    sidecarEntry.indexOf('headless.runStartupTail()'),
  ]
  assert.ok(sidecarAnchors.every(index => index >= 0), 'sidecar anchors must exist')
  assert.deepEqual([...sidecarAnchors].sort((a, b) => a - b), sidecarAnchors,
    'sidecar order start -> ready -> startup attempts -> startup tail unchanged')
  // The startup wave sits after the renderer origin is published to host facts.
  const published = main.indexOf('assembly.ctx.hostFacts.controlPlaneUrl = rendererOrigin')
  assert.ok(published >= 0 && published < main.indexOf("void assembly.runHostAttempts({ kind: 'startup' })"))
})

test('shell visibility: main dispatches dsh-chamber:shell-visibility with the Swift/renderer detail shape and replays after load', () => {
  assert.match(visibility, /const SHELL_VISIBILITY_EVENT = 'dsh-chamber:shell-visibility';?$/m)
  const rendererVisibility = code(join(REPO_ROOT, 'packages', 'renderer', 'src', 'shell-visibility.ts'))
  assert.match(rendererVisibility, /export const SHELL_VISIBILITY_EVENT = 'dsh-chamber:shell-visibility'/)
  assert.match(rendererVisibility, /typeof raw\.visible !== 'boolean'/)
  assert.match(rendererVisibility, /typeof raw\.occluded === 'boolean'/)
  assert.match(rendererVisibility, /typeof raw\.active === 'boolean'/)
  const swiftController = code(join(REPO_ROOT, 'macos', 'Sources', 'DSHChamber', 'MainWindowController.swift'))
  assert.ok(swiftController.includes('static let shellVisibilityEventName = "dsh-chamber:shell-visibility"'),
    'Swift and Electron share the event literal')
  assert.ok(swiftController.includes('{detail: {visible: \\(facts.visible), occluded: \\(facts.occluded), active: \\(facts.active)}}'),
    'Swift detail carries visible/occluded/active (no focused key)')
  assert.match(visibility, /new CustomEvent\('\$\{SHELL_VISIBILITY_EVENT\}', \{detail: \{visible: \$\{visible\}, occluded: \$\{occluded\}, active: \$\{active\}\}\}\)/)
  assert.match(visibility, /function currentShellVisibilityFacts\(win: BrowserWindow\): ShellVisibilityFacts/)
  assert.match(visibility, /const visible = win\.isVisible\(\) && !win\.isMinimized\(\);?$/m)
  assert.match(visibility, /return \{ visible, occluded: false, active: visible && win\.isFocused\(\) \};?$/m)
  assert.match(visibility, /win\.webContents\.executeJavaScript\(shellVisibilityScript\(facts\)\)/)
  assert.match(visibility, /const SHELL_VISIBILITY_RETRY_DELAYS_MS = \[100, 400, 1_600\] as const;?$/m,
    'bounded retry cadence mirrors Swift ShellVisibilityDelivery (0.1 / 0.4 / 1.6s)')
  assert.match(visibility, /ticket !== shellVisibilityRevision || !facts\.visible \|\| number >= SHELL_VISIBILITY_RETRY_DELAYS_MS\.length/,
    'only the latest revision and foreground facts retry (stale/replay tickets are dropped)')
  assert.match(visibility, /shellVisibilityRevision \+= 1;?$/m)
  assert.match(visibility, /const measureSlowReturn = !force && previous !== null && facts\.active && facts\.visible;?$/m,
    'slow-return measurement is limited like Swift ShellVisibilityDelivery')
  assert.match(visibility, /if \(elapsed >= 150\)/, 'slow foreground visibility returns log a diagnostic')
  assert.match(visibility, /retries=\$\{number\} dispatch=\$\{listenerMs\}/, 'the diagnostic carries retry count and listener cost')
  for (const event of ['show', 'hide', 'minimize', 'restore', 'focus']) {
    assert.ok(visibility.includes("win.on('" + event + "', changed)"))
  }
  assert.match(visibility, /win\.on\('blur', \(\) => dispatchShellVisibility\(\)\)/)
  assert.match(winSource, /const dispatchShellVisibility = installWindowVisibility\(win, reconcileKeepAwake\)/)
  assert.match(visibility, /win\.webContents\.on\('did-finish-load', \(\) => \{[\s\S]*?lastShellVisibilityFacts = null;?[\s\S]*?dispatchShellVisibility\(true\);?[\s\S]*?\}\);?$/m,
    'navigation replay clears dedupe and force-pushes the current facts')
  const closeStart = winSource.indexOf("win.on('close', event => {")
  assert.notEqual(closeStart, -1, 'main-window close handler is gone')
  const closeHandler = balancedBlock(winSource, closeStart)
  assert.match(closeHandler, /win\.hide\(\);?\s*dispatchShellVisibility\(\);?$/m, 'hide-to-tray pushes hidden after hide')
  assert.match(closeHandler, /dispatchShellVisibility\(true, \{ visible: false, occluded: false, active: false \}\);?$/m,
    'a committed close force-pushes hidden like Swift willClose')
  assert.equal(visibility.match(/dsh-chamber:shell-visibility/g)?.length, 1,
    'window-visibility.ts keeps exactly one event literal (the cross-language contract)')
})

test('focusMainWindow: electron-edges implements the D3 focus edge and main passes the edges object to core', () => {
  assert.match(shellCore, /focusMainWindowLeaf = deps\.edges\.focusMainWindow/,
    'shell-core consumes the focus edge for dsh-chamber://open')
  const electronEdges = code(join(DESKTOP, 'electron', 'electron-edges.ts'))
  assert.match(electronEdges, /async focusMainWindow\(\): Promise<void> \{/,
    'electron-edges implements focusMainWindow')
  assert.match(electronEdges, /\| 'focusMainWindow'/, 'the implemented Pick includes focusMainWindow')
  assert.match(electronEdges, /if \(!host\.showMainWindow\(\)\) \{\s*throw new Error\('focusMainWindow: no main window available to restore'\);?$/m,
    'a refused restore rejects so core logs it loud (Swift no-window refusal parity)')
  assert.doesNotMatch(main, /edgesWithFocus/, 'the temporary assembly wrapper is gone')
  assert.match(main, /edges,\s*ctx: assembly\.ctx,/, 'installIpcHandlers receives the electron edges object directly')
})

test('Electron browser guest wiring: six invoke handlers, four push sinks, attachWindow and quit dispose', () => {
  const channels = [
    'BROWSER_ACQUIRE', 'BROWSER_RELEASE', 'BROWSER_NAVIGATE', 'BROWSER_COMMAND', 'BROWSER_FRAME', 'BROWSER_KEYMAP',
    'BROWSER_STATE', 'BROWSER_OPEN_REQUESTED', 'BROWSER_INPUT', 'BROWSER_FORWARD_NEEDED',
  ] as const
  for (const key of channels) {
    assert.equal(main.split('IPC_CHANNELS.' + key).length - 1, 1,
      key + ' must be referenced exactly once in main.ts (manifest direction/dead-key lock)')
  }
  assert.match(main, /import \{ ElectronBrowserGuests \} from '\.\/browser-guests\.ts';?$/m)
  assert.match(main, /new ElectronBrowserGuests\(\{\s*ctx: assembly\.ctx,\s*window: \(\) => getMainWindow\(\),\s*controlPlaneOrigin: \(\) => rendererOrigin,/)
  for (const method of ['acquire', 'release', 'navigate', 'command', 'frame', 'keymap']) {
    assert.ok(main.includes('guests.' + method + '(payload)'), method + ' invoke handler must reach the guest registry')
  }
  for (const key of ['BROWSER_STATE', 'BROWSER_OPEN_REQUESTED', 'BROWSER_INPUT', 'BROWSER_FORWARD_NEEDED']) {
    assert.ok(main.includes('win.webContents.send(IPC_CHANNELS.' + key + ', payload)'),
      key + ' push sink uses the direct webContents.send(IPC_CHANNELS.X) shape')
  }
  assert.match(main, /isEditingInput: contents => editingKeyTarget === contents,/, 'main exposes the caption Edit-key editing target to guest before-input-event')
  assert.match(browserGuestsSource, /if \(this\.options\.isEditingInput\?\.\(contents\) === true\) \{\s*contents\.setIgnoreMenuShortcuts\(true\)\s*return\s*\}/,
    'browser guest before-input-event skips the site keymap for injected editing keys (upstream editingInput)')
  assert.match(main, /browserGuests\?\.attachWindow\(win\);?$/m, 'createMainWindow attaches the fresh window')
  assert.match(main, /createQuitCleanup\(\{[\s\S]*?const guests = browserGuests\s*browserGuests = null[\s\S]*?label: 'browser-guests', run: \(\) => guests\?\.dispose\(\)/,
    'quit cleanup chain disposes browser guests before exit')
})

test('recovery exit/relaunch legs release the host-root lease (L2); no macOS Electron L1 directory lock remains', () => {
  const relaunchStart = recoverySource.indexOf('async function relaunchForRecovery')
  assert.notEqual(relaunchStart, -1)
  const relaunch = recoverySource.slice(relaunchStart)
  const l2 = relaunch.indexOf('releaseHostRootLease(')
  assert.ok(l2 >= 0, 'relaunch releases the host-root lease after the cleanup chain')
  assert.ok(relaunch.indexOf('app.exit(0)') > l2, 'the lease release precedes app.exit(0)')
  const exitStart = recoverySource.indexOf('async function performRecoveryAction(')
  assert.notEqual(exitStart, -1)
  const exitLeg = balancedBlock(recoverySource, recoverySource.indexOf('): Promise<RecoveryActionOutcome> {', exitStart))
  assert.ok(exitLeg.indexOf('await runQuitCleanupChain()') >= 0,
    'the exit recovery leg runs the shared quit cleanup chain (state-root lease released)')
  assert.ok(exitLeg.indexOf("releaseHostRootLease('恢复退出')") > exitLeg.indexOf('await runQuitCleanupChain()'),
    'the exit recovery leg releases the host-root lease after cleanup')
  assert.ok(exitLeg.indexOf('app.exit(1)') > exitLeg.indexOf("releaseHostRootLease('恢复退出')"),
    'the exit recovery leg releases the host-root lease before app.exit(1)')
  assert.ok(!recoverySource.includes('applyStartupRecoveryAction'), 'no recovery action bypasses protection/cleanup')
  assert.ok(!main.includes('chamberLockHandle'), 'the macOS Electron O_EXLOCK L1 handle is gone')
  assert.ok(!main.includes('acquireChamberLock'), 'main no longer acquires the removed L1 directory lock')
})

test('startup failure boundary: whenReady rejections route through the recovery dialog', () => {
  const next = main.slice(main.indexOf(ready, readyAt) + ready.length)
  assert.match(next, /^\)\s*\.catch\(\(error: unknown\) => \{/, 'the whenReady chain lost its rejection boundary')
  const recovery = balancedBlock(next, 0)
  assert.match(recovery, /console\.error\('\[dsh-chamber\] 启动装配失败：', detail\)/)
  assert.match(recovery, /reportFatalStartupFailure\(/)
  assert.match(recovery, /'startup',/)
})

test('Windows single instance, protocol registration and second-instance argv deep links stay wired', () => {
  const lockAt = main.indexOf('const gotTheLock = app.requestSingleInstanceLock()')
  assert.notEqual(lockAt, -1, 'single-instance ownership claim is gone')
  const secondAt = main.indexOf("app.on('second-instance', (_event, commandLine) => {")
  assert.ok(secondAt > lockAt, 'second-instance is registered only by the lock owner')
  assert.match(main, /if \(!gotTheLock\) \{\s*app\.quit\(\);?\s*\} else \{/)
  // F15 single-writer: shell.log configure happens only in the lock-owner branch; the
  // losing second instance exits without opening/rotating the shared log.
  assert.doesNotMatch(main.slice(0, lockAt), /shellLog\.configure\(/,
    'shell.log must not be configured before requestSingleInstanceLock')
  const configureAt = main.indexOf("shellLog.configure(app.getPath('userData'))")
  assert.ok(configureAt > lockAt, 'shell.log configure happens only after the single-instance lock')
  assert.match(main.slice(lockAt, secondAt),
    /if \(!gotTheLock\) \{\s*app\.quit\(\);?\s*\} else \{[\s\S]*?shellLog\.configure\(app\.getPath\('userData'\)\);?$/m)
  const second = balancedBlock(main, secondAt)
  assert.match(second, /const urls = scanDeepLinkUrls\(commandLine\);?$/m)
  assert.match(second, /if \(urls\.length === 0\) \{\s*showMainWindow\(\);?\s*return;?\s*\}/)
  assert.match(second, /if \(quit\.requested\) return;?$/m)
  assert.match(second, /for \(const url of urls\) enqueueDeepLink\(url\);?$/m)
  assert.match(second, /showMainWindow\(\);?$/m)
  const register = balancedBlock(main, main.indexOf('function registerDeepLinkProtocol(): void {'))
  assert.match(register, /decideDeepLinkProtocolRegistration\(\{ isPackaged: app\.isPackaged, platform: process\.platform \}\)/)
  assert.match(register, /attemptDeepLinkProtocolRegistration\(\(\) => app\.setAsDefaultProtocolClient\(DEEP_LINK_SCHEME\)\)/)
  const scanAt = ready.indexOf('for (const url of scanDeepLinkUrls(process.argv)) enqueueDeepLink(url)')
  const registerAt = ready.indexOf('registerDeepLinkProtocol()')
  const windowAt = ready.indexOf('createMainWindow(rendererOrigin, true)')
  assert.ok(scanAt >= 0 && registerAt >= 0 && windowAt >= 0)
  assert.ok(scanAt < windowAt, 'cold-start argv deep links are queued before the window loads')
  assert.ok(registerAt < windowAt, 'protocol registration runs before the window loads')
  // macOS Electron (and its O_EXLOCK L1 lock) is removed: writer identity is
  // the single-instance claim + the cross-platform host-root (L2) lease acquired inside whenReady.
  assert.ok(!ready.includes('acquireChamberLock'), 'main no longer takes the removed L1 directory lock')
  const leaseAt = ready.indexOf('acquireHostRootLease(runtimeBaseDir,')
  assert.ok(leaseAt >= 0, 'host-root lease is acquired inside whenReady')
  assert.ok(leaseAt < windowAt, 'host-root lease is taken before the window loads')
})

test('G3 cold-start dsh-chamber://open is buffered in a bounded queue until window/IPC readiness', () => {
  assert.match(shellCore, /const MAX_PENDING_OPEN_INTENTS = 64/,
    'open intent wait queue is bounded (64)')
  assert.match(shellCore, /const pendingOpenIntents: string\[\] = \[\]/)
  assert.match(shellCore, /if \(openIntentDrainReady && typeof focusMainWindowLeaf === 'function'\) \{\s*focusOpenWindow\(\)\s*return\s*\}/,
    'after readiness open intents focus immediately')
  assert.match(shellCore, /if \(pendingOpenIntents\.length >= MAX_PENDING_OPEN_INTENTS\) \{\s*pendingOpenIntents\.shift\(\)\s*console\.warn\([^\n]*open 深链等待队列已满/,
    'full queue drops the oldest pending open intent with a loud warning')
  assert.match(shellCore, /pendingOpenIntents\.push\(rawUrl\)/,
    'cold-start open intents enqueue instead of being loudly rejected')
  assert.match(shellCore, /export function drainDeepLinkLaunches\(\): void \{\s*openIntentDrainReady = true\s*drainPendingOpenIntents\(\)\s*drainPendingIntents\?\.\(\)\s*\}/,
    'the startup drain opens the readiness gate and consumes queued opens before VS Code intents')
  const scanAt = ready.indexOf('for (const url of scanDeepLinkUrls(process.argv)) enqueueDeepLink(url)')
  const windowAt = ready.indexOf('createMainWindow(rendererOrigin, true)')
  const drainAt = ready.indexOf('drainDeepLinkLaunches()')
  assert.ok(scanAt >= 0 && windowAt >= 0 && drainAt >= 0)
  assert.ok(scanAt < windowAt && windowAt < drainAt,
    'cold argv open is queued before the window exists and consumed only after createMainWindow')
})
