/**
 * updater.ts part 2 — restart-and-install leg: quitAndInstall arming rules, the
 * native before-quit-for-update bridge, restart-failure reporting, the stall
 * watchdog / win32 latch. Sibling part: updater.test.ts (which now carries the
 * cache-maintenance coverage; harness in test/support/updater-harness.ts).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createUpdateController, STALE_CONFIRMATION_ERROR, type InstallAuthorizationResult } from '../../updater.ts'
import { silentLogger, FakeAutoUpdater, makeController, waitFor } from '../support/updater-harness.ts'
test('restartAndInstall refuses before a download completed (quitAndInstall never armed)', async () => {
  const { fake, controller } = makeController()
  // `available` (and every earlier phase) is not a completed download.
  fake.emit('checking-for-update')
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'no downloaded update to install' })
  fake.emit('update-available', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'no downloaded update to install' })
  fake.emit('error', new Error('EAI_AGAIN https://github.com'))
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'no downloaded update to install' })
  assert.equal(fake.quitAndInstallCalls, 0)
})
test('restartAndInstall arms quitAndInstall once the download completed (fire-and-forget single-flight)', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  const download = controller.download()
  fake.emit('update-downloaded', { version: '0.2.0' })
  await download
  assert.equal(controller.state().phase, 'downloaded')
  assert.equal(controller.state().installBlockedReason, null)
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.equal(fake.quitAndInstallCalls, 1, 'a completed download on an installable shape arms quitAndInstall')
  // Silent install + forced relaunch (design 11: no NSIS window; --force-run
  // ends in the new version).
  assert.deepEqual(fake.quitAndInstallArgs, [[true, true]])
  // The action is fire-and-forget: success is deliberately NOT reset (the app
  // is on its way out) — a second arming is refused.
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'restart already in progress' })
  assert.equal(fake.quitAndInstallCalls, 1)
})
test('restartAndInstall fires the arming hook immediately before quitAndInstall, never on refusals', async () => {
  // Windows close-order: the host's close-to-tray exception must be armed by the
  // LAST synchronous instruction before quitAndInstall (which begins the app quit and
  // closes every window) and never on a refusal that would arm a dead quit.
  const fake = new FakeAutoUpdater()
  const order: string[] = []
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      onQuitAndInstallArmed: () => order.push(`hook(quitAndInstallCalls=${fake.quitAndInstallCalls})`),
    },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
    },
  )
  assert.equal(controller.state().installBlockedReason, null, 'win32 has no install-shape block')
  fake.emit('update-available', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'no downloaded update to install' })
  assert.deepEqual(order, [], 'a phase refusal must never reach the hook')
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.deepEqual(order, ['hook(quitAndInstallCalls=0)'],
    'the hook must run immediately BEFORE quitAndInstall — arming after the returned ok:true would be too late')
  assert.equal(fake.quitAndInstallCalls, 1)
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'restart already in progress' })
  assert.equal(order.length, 1, 'the already-armed refusal must not re-fire the hook')
})

test('native autoUpdater before-quit-for-update is bridged to the host (close-order + quit fallback)', async () => {
  // Windows BaseUpdater emits this INSIDE quitAndInstall(), before app.quit()
  // closes every window — the host arms its close-to-tray exception on it.
  const fake = new FakeAutoUpdater()
  const native = new EventEmitter()
  const calls: string[] = []
  createUpdateController(
    { version: '0.1.5', logger: silentLogger, onNativeUpdaterQuitting: () => calls.push('native-quitting') },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
      nativeAutoUpdater: native,
    },
  )
  assert.deepEqual(calls, [], 'the bridge must not fire without a native quit')
  native.emit('before-quit-for-update')
  native.emit('before-quit-for-update')
  assert.deepEqual(calls, ['native-quitting', 'native-quitting'], 'every occurrence is reported (a late native quit must re-arm the host)')
  // No callback (or no native updater) is a silent no-op.
  const other = new EventEmitter()
  createUpdateController(
    { version: '0.1.5', logger: silentLogger },
    { app: { isPackaged: true }, autoUpdater: new FakeAutoUpdater(), platform: 'win32', nativeAutoUpdater: other },
  )
  other.emit('before-quit-for-update')
})

test('the native quit event RE-ANCHORS the stall watchdog: it must not fire mid-exit, but must still fire', async t => {
  // Both properties matter: the Click-anchored deadline must not land in
  // the native quit leg (a stall push there cancels the only thing finishing
  // the quit), yet the watchdog stays the ONLY release for `restartInFlight`.
  const fake = new FakeAutoUpdater()
  const native = new EventEmitter()
  const calls: string[] = []
  const controller = createUpdateController(
    { version: '0.1.5', logger: silentLogger, onNativeUpdaterQuitting: () => calls.push('native-quitting') },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
      nativeAutoUpdater: native,
      restartWatchdogMs: 1000,
    },
  )
  t.mock.timers.enable({ apis: ['setTimeout'] })
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: true }, 'the restart arms the fallback path')
  t.mock.timers.tick(600)
  native.emit('before-quit-for-update')
  assert.deepEqual(calls, ['native-quitting'], 'the host is still told the native leg is quitting')
  // Past the CLICK-anchored deadline (1000ms), before the re-anchored one (1600ms).
  t.mock.timers.tick(999)
  assert.equal(controller.state().restartFailureText, undefined,
    'the watchdog must not publish a stall while the native quit leg is in flight — its deadline moves with the event')
  // ...and it must still publish one: this is the flight's only release here.
  t.mock.timers.tick(1)
  assert.ok(controller.state().restartFailureText, 'a native leg that never completes must still report a stall')
  assert.ok(controller.state().restartFailureText!.includes('stalled'), 'the watchdog text says the restart stalled')
  // The win32 stall latch refuses re-entry instead of leaving "in progress" forever.
  const refused = await controller.restartAndInstall()
  assert.equal(refused.ok, false)
  if (!refused.ok) assert.match(refused.error, /did not complete/)
  assert.equal(fake.quitAndInstallCalls, 1)
})
test('a native-updater subscription failure is loud but never breaks controller creation', async () => {
  const warnings: string[] = []
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: { log: () => {}, warn: (...args: unknown[]) => warnings.push(args.join(' ')), error: () => {} },
      onNativeUpdaterQuitting: () => { throw new Error('must never be reached') },
    },
    {
      app: { isPackaged: false },
      autoUpdater: new FakeAutoUpdater(),
      platform: 'win32',
      nativeAutoUpdater: { on() { throw new Error('no native updater here') } },
    },
  )
  assert.equal(controller.state().phase, 'idle', 'the controller still works — the hook path covers the click itself')
  assert.ok(warnings.some(line => line.includes('无法订阅原生更新器退出事件')), 'the failure is logged, not swallowed')
})
test('real-electron resolution is guarded: the electron package is never loaded outside the Electron runtime', async () => {
  // The `electron` specifier SPAWNS A ~100MB BINARY DOWNLOAD when its dist/ is
  // absent (the shared-dist shape), so every real-value path is gated and a
  // wiring bug that reaches the real branch must fail loudly, not download.
  if (process.versions.electron !== undefined) return // inside Electron the real branch is the legitimate one
  assert.throws(
    () => createUpdateController({ version: '0.1.5', logger: silentLogger }),
    /unavailable outside the Electron runtime/,
    'a controller without injected deps must refuse to load the electron package',
  )
  // Requesting the native quit bridge without an injected native updater
  // resolves to null (no bridge) instead of loading the package.
  const controller = createUpdateController(
    { version: '0.1.5', logger: silentLogger, onNativeUpdaterQuitting: () => {} },
    { app: { isPackaged: false }, autoUpdater: new FakeAutoUpdater(), platform: 'win32' },
  )
  assert.equal(controller.state().phase, 'idle')
})
test('restartAndInstall failure (sync throw) keeps the downloaded row and releases the single-flight', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  fake.emit('update-downloaded', { version: '0.2.0' })
  fake.quitAndInstallError = new Error('Cannot read /opt/dsh-chamber/resources/app.asar')
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'Cannot read [path]' })
  assert.equal(fake.quitAndInstallCalls, 0, 'a throw means nothing was armed')
  // The phase deliberately stays `downloaded`: the settings row keeps
  // the「重启并安装」button for an in-place RESTART retry — regressing to 'error'
  // would mislabel a download failure. The sanitized failure rides the
  // one-shot restartFailureText carry, never the generic `error`.
  assert.equal(controller.state().phase, 'downloaded')
  assert.equal(controller.state().error, null, 'no error state is pushed on a restart-only failure')
  assert.equal(controller.state().restartFailureText, 'Cannot read [path]')
  fake.quitAndInstallError = null
  assert.deepEqual(await controller.restartAndInstall(), { ok: true }, 'the failure released the single-flight for an in-place retry')
  assert.equal(fake.quitAndInstallCalls, 1)
  // A successful re-arm clears the stale carry (the row then shows in-progress).
  assert.equal(controller.state().restartFailureText, undefined)
})
test('an error event after an armed ok:true is a RESTART failure: phase stays downloaded, single-flight released, restartFailureText set', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.equal(fake.quitAndInstallCalls, 1)
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'restart already in progress' })
  // Async failure AFTER the arm (BaseUpdater install() returning false →
  // dispatchError, or a late installer-spawn error) never reaches the synchronous call: the
  // 'error' listener must release the flag AND keep the phase `downloaded`
  // — an 'error' phase misreads as a download failure, so the failure
  // rides restartFailureText with an enabled retry button instead.
  fake.emit('error', new Error('Cannot read C:\\Users\\x\\AppData\\Local\\dsh-chamber-updater\\pending'))
  const state = controller.state()
  assert.equal(state.phase, 'downloaded', 'an armed-restart error must never regress the phase to error')
  assert.equal(state.error, null, 'not a download/check failure — the generic error field stays null')
  assert.equal(state.restartFailureText, 'Cannot read [path]', 'the sanitized restart failure rides restartFailureText')
  assert.ok(!state.restartFailureText!.includes('C:\\'), 'no path material may reach the projection')
  // Phase is still `downloaded`: the released flight + valid phase re-arm.
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.equal(fake.quitAndInstallCalls, 2)
  assert.equal(controller.state().restartFailureText, undefined, 'a successful re-arm clears the stale carry')
})
test('restartAndInstall: quitAndInstall returning false without an event is a not-armed failure on restartFailureText', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-downloaded', { version: '0.2.0' })
  // The real 6.8.9 non-dispatching refusal (install() false while its
  // quitAndInstallCalled latch stands) is stopped by the win32
  // restartStalled gate BEFORE this call, so a silent falsy return here is
  // fake-seam-only — yet it must still not mislabel an armed restart.
  fake.quitAndInstallResult = false
  const result = await controller.restartAndInstall()
  assert.equal(result.ok, false)
  const state = controller.state()
  assert.equal(state.phase, 'downloaded', 'no error-phase regression on a restart-only failure')
  assert.equal(state.error, null)
  assert.ok(state.restartFailureText !== undefined && state.restartFailureText.includes('did not proceed'),
    'a silent falsy return synthesizes the honest not-armed text')
  // Released flight: with the seam cleared the next click arms in place.
  fake.quitAndInstallResult = undefined
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.equal(fake.quitAndInstallCalls, 2)
  assert.equal(controller.state().restartFailureText, undefined, 'a successful re-arm clears the stale carry')
})
test('restartAndInstall: every post-hook not-armed result republishes, even over a stale carry (host release rule)', async () => {
  // The host's close-to-tray exception is armed by the hook and released by a
  // restartFailureText PUSH: a silent falsy return must publish even over a
  // stale carry, or a host latch keyed on the push stays armed forever.
  const { fake, controller } = makeController()
  fake.emit('update-downloaded', { version: '0.2.0' })
  let publishes = 0
  controller.subscribe(state => { if (state.restartFailureText !== undefined) publishes += 1 })
  fake.quitAndInstallResult = false
  assert.equal((await controller.restartAndInstall()).ok, false)
  assert.equal(publishes, 1)
  // The stale carry still stands (only a successful arm clears it): publish again.
  assert.equal((await controller.restartAndInstall()).ok, false)
  assert.equal(publishes, 2, 'a post-hook refusal must always publish, never hide behind an earlier carry')
})
test('restartAndInstall: quitAndInstall dispatching error mid-call (real 6.8.9 sync shape) is a not-armed failure with the dispatched text', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-downloaded', { version: '0.2.0' })
  // Real 6.8.9 sync failure: install() dispatches 'error' and returns false,
  // and the dispatch runs SYNCHRONOUSLY — the controller must see not-armed
  // and surface the dispatched (sanitized) text, not a fake ok:true.
  fake.quitAndInstallDispatchError = new Error('Cannot read /opt/dsh-chamber/resources/app.asar')
  fake.quitAndInstallResult = false
  const result = await controller.restartAndInstall()
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error, 'Cannot read [path]')
  const state = controller.state()
  assert.equal(state.phase, 'downloaded')
  assert.equal(state.error, null, 'never the generic download/check error field')
  assert.equal(state.restartFailureText, 'Cannot read [path]', 'the mid-call dispatch text rides restartFailureText')
  fake.quitAndInstallDispatchError = null
  fake.quitAndInstallResult = undefined
  assert.deepEqual(await controller.restartAndInstall(), { ok: true }, 'the failure released the flight for an in-place retry')
  assert.equal(fake.quitAndInstallCalls, 2)
})
test('win32 stall latch: after a stalled armed attempt a retry is refused BEFORE quitAndInstall (A2)', async () => {
  // Real 6.8.9 install() returns false WITHOUT dispatching while its
  // quitAndInstallCalled latch stands (the quit never completed), so a
  // re-entry would fake ok:true and re-spawn a duplicate NSIS installer. The
  // per-boot restartStalled latch refuses win32 retries with an honest text.
  const { fake, controller } = makeController({ deps: { restartWatchdogMs: 30 } })
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.equal(fake.quitAndInstallCalls, 1)
  assert.equal(await waitFor(() => controller.state().restartFailureText !== undefined), true,
    'the stall watchdog must release the flight and set restartFailureText')
  assert.ok(controller.state().restartFailureText!.includes('stalled'))
  const refused = await controller.restartAndInstall()
  assert.equal(refused.ok, false)
  if (!refused.ok) {
    assert.match(refused.error, /did not complete/, 'the refusal text says the previous quit never completed')
    assert.equal(refused.error, controller.state().restartFailureText, 'the refusal rides the same restartFailureText channel')
  }
  assert.equal(fake.quitAndInstallCalls, 1, 'quitAndInstall must NOT be re-entered after a win32 stall')
  const state = controller.state()
  assert.equal(state.phase, 'downloaded', 'the refusal never regresses the phase')
  assert.equal(state.error, null)
  // The latch is per-boot: only a real quit/install (an app restart) clears it.
  assert.equal((await controller.restartAndInstall()).ok, false)
  assert.equal(fake.quitAndInstallCalls, 1)
})
test('restart stall watchdog does not interfere with the normal armed-ok path when the grace is large (F4)', async () => {
  const { fake, controller } = makeController({ deps: { restartWatchdogMs: 60_000 } })
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  // Inside the grace the flight stays held and no failure text may appear.
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'restart already in progress' })
  assert.equal(controller.state().restartFailureText, undefined)
  assert.equal(controller.state().phase, 'installing', 'a successful arm keeps installing until exit')
})
test('G-01: non-restart error events (check/download context) are ignored; restart carry still clears on the next push', async () => {
  // Check/download failures are owned by their promise catches. An error event in an
  // available/downloading phase must not overwrite that phase or project an error row.
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  fake.emit('error', new Error('Cannot read C:\\Users\\foo\\AppData\\Local\\dsh-chamber-updater'))
  let state = controller.state()
  assert.equal(state.phase, 'available', 'non-restart error event must not overwrite the phase')
  assert.equal(state.error, null)
  assert.equal(state.latestVersion, '0.2.0')
  assert.equal(state.restartFailureText, undefined, 'a non-restart error never sets restartFailureText')
  // A real restart failure still rides restartFailureText, and the next fresh phase push
  // clears the one-shot carry (the clearing rule).
  fake.emit('update-downloaded', { version: '0.2.0' })
  fake.quitAndInstallError = new Error('boom')
  await controller.restartAndInstall() // restart failure → carry set
  state = controller.state()
  assert.equal(state.restartFailureText, 'boom')
  fake.quitAndInstallError = null
  fake.emit('checking-for-update') // a fresh phase push
  assert.equal(controller.state().restartFailureText, undefined, 'every non-failure push clears the carry')
  assert.equal(controller.state().phase, 'checking')
})
test('an error event at phase downloaded with NOTHING armed is still a restart failure (A1: late error never regresses the phase)', async () => {
  // Nothing else can error at phase `downloaded` (runCheck()/download()
  // gate on earlier phases), so an error there is quit/install-related by
  // construction, including after the flight was released (MacUpdater's
  // native-error bridge re-emits indefinitely). It rides the restart channel —
  // phase stays `downloaded`, `error` stays null.
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.equal(controller.state().phase, 'downloaded')
  // No restart was attempted: a plain late error arrives (e.g. installer-spawn failure).
  fake.emit('error', new Error('Cannot read /tmp/x/update.zip'))
  const state = controller.state()
  assert.equal(state.phase, 'downloaded', 'a downloaded-phase error must never regress the phase to error')
  assert.equal(state.error, null, 'not a download/check failure — the generic error field stays null')
  assert.equal(state.restartFailureText, 'Cannot read [path]', 'the sanitized error rides restartFailureText')
  assert.equal(state.latestVersion, '0.2.0', 'the downloaded projection stays intact')
  // Flight never held: the next click arms cleanly and clears the stale carry.
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.equal(fake.quitAndInstallCalls, 1)
  assert.equal(controller.state().restartFailureText, undefined, 'a successful arm clears the stale carry')
})
test('an error arriving AFTER the stall watchdog fired replaces the stall text with the real error (A1)', async () => {
  const { fake, controller } = makeController({ deps: { restartWatchdogMs: 30 } })
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  // The armed attempt stalls (no quit, no error): watchdog releases + pushes text.
  assert.equal(await waitFor(() => controller.state().restartFailureText !== undefined), true,
    'the stall watchdog must release the flight and set restartFailureText')
  assert.ok(controller.state().restartFailureText!.includes('stalled'))
  // A LATE error arrives — flight released, phase still
  // `downloaded`: it must REPLACE the stall text with the real sanitized error
  // and keep the phase (a not-armed branch would mislabel a download failure).
  fake.emit('error', new Error('Cannot read /tmp/x/update.zip'))
  const state = controller.state()
  assert.equal(state.phase, 'downloaded', 'a late error after the stall must never regress the phase')
  assert.equal(state.error, null)
  assert.equal(state.restartFailureText, 'Cannot read [path]', 'the real error text replaces the stall text')
  assert.equal(controller.state().downloadPercent, 100, 'the downloaded projection stays intact')
})
test('G-01: downloading error event is ignored; the download rejection projects the sanitized phase error', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  let rejectDownload: (error: Error) => void = () => { throw new Error('download gate was not installed') }
  fake.downloadResult = new Promise((_resolve, reject) => { rejectDownload = reject })
  const pending = controller.download()
  fake.emit('download-progress', { percent: 42 })
  assert.equal(controller.state().phase, 'downloading')
  fake.emit('error', new Error('Cannot read C:\\Users\\foo\\AppData\\Local\\dsh-chamber-updater'))
  let state = controller.state()
  assert.equal(state.phase, 'downloading', 'error event must not end the in-flight download')
  assert.equal(state.error, null)
  assert.equal(state.downloadPercent, 42)
  assert.equal(state.latestVersion, '0.2.0')
  assert.equal(state.restartFailureText, undefined, 'a downloading-phase error never touches the restart channel')
  rejectDownload(new Error('Cannot read C:\\Users\\foo\\AppData\\Local\\dsh-chamber-updater'))
  const failed = await pending
  assert.equal(failed.ok, false)
  state = controller.state()
  assert.equal(state.phase, 'error')
  assert.equal(state.error, 'Cannot read [path]')
  assert.equal(state.latestVersion, '0.2.0', 'a download-side error keeps latestVersion for the retry path')
  assert.equal(state.failedOperation, 'download')
})

test('G-01 late error from an abandoned download cannot trigger restart abort or overwrite downloaded', async () => {
  const fake = new FakeAutoUpdater()
  let aborts = 0
  let rejectOld: (error: Error) => void = () => { throw new Error('old download gate was not installed') }
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      authorizeInstall: async () => ({ ok: true, abort: () => { aborts += 1 } }),
    },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
      updateIdleTimeoutMs: 40,
      restartWatchdogMs: 60_000,
    },
  )
  fake.emit('update-available', { version: '0.9.9' })
  fake.downloadResult = new Promise((_resolve, reject) => { rejectOld = reject })
  const first = controller.download()
  assert.equal(await waitFor(() => controller.state().phase === 'error'), true, 'first download generation stalls')
  let resolveRetry: (value: unknown) => void = () => { throw new Error('retry gate was not installed') }
  fake.downloadResult = new Promise((resolve) => { resolveRetry = resolve })
  const retry = controller.download()
  // Old-generation progress must not write the new generation.
  fake.emit('download-progress', { percent: 77 })
  assert.equal(controller.state().downloadPercent, 0, 'stale progress is ignored by the new attempt')
  fake.emit('update-downloaded', { version: '0.9.9' })
  resolveRetry({})
  assert.deepEqual(await retry, { ok: true })
  assert.equal(controller.state().phase, 'downloaded')

  // Stale error while downloaded (old download promise still pending): ignored, no abort.
  fake.emit('error', new Error('old download failed'))
  assert.equal(controller.state().phase, 'downloaded')
  assert.equal(controller.state().restartFailureText, undefined)
  assert.equal(aborts, 0)

  // Arm the restart: another stale error must not abort the prepared install.
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  fake.emit('error', new Error('old download failed again'))
  assert.equal(aborts, 0, 'a stale error must not call the host abort callback')
  assert.equal(controller.state().restartFailureText, undefined)

  // Once the abandoned promise settles, real installer errors reach the restart channel.
  rejectOld(new Error('old download failed'))
  assert.equal((await first).ok, false)
  await new Promise((resolve) => setTimeout(resolve, 10))
  fake.emit('error', new Error('installer spawn failed'))
  assert.equal(aborts, 1, 'a real install error aborts the host authorization exactly once')
  assert.equal(controller.state().restartFailureText, 'installer spawn failed')
})
test('win32 retry after a NORMAL sync failure (no stall) is not blocked by the stall latch (A2)', async () => {
  // Only a WATCHDOG stall sets restartStalled; a plain sync failure releases
  // the flight WITHOUT it, so the win32 in-place retry still arms — the
  // stall refusal covers stalled quits only (the real latch would refuse re-entry).
  const { fake, controller } = makeController()
  fake.emit('update-downloaded', { version: '0.2.0' })
  fake.quitAndInstallError = new Error('Cannot read C:\\Users\\foo\\AppData\\Local\\dsh-chamber-updater\\pending')
  const failed = await controller.restartAndInstall()
  assert.equal(failed.ok, false)
  if (!failed.ok) assert.equal(failed.error, 'Cannot read [path]')
  fake.quitAndInstallError = null
  assert.deepEqual(await controller.restartAndInstall(), { ok: true }, 'a no-stall sync failure leaves the win32 in-place retry open')
  assert.equal(fake.quitAndInstallCalls, 1)
  assert.equal(controller.state().restartFailureText, undefined, 'a successful re-arm clears the stale carry')
})

test('authorizeInstall is awaited before arming; checks/downloads and stale refusals never call it', async () => {
  const fake = new FakeAutoUpdater()
  const order: string[] = []
  let resolveAuth = null as ((result: InstallAuthorizationResult) => void) | null
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      authorizeInstall: async () => {
        order.push('authorize-enter')
        const result = await new Promise<InstallAuthorizationResult>((resolve) => { resolveAuth = resolve })
        order.push('authorize-return')
        return result
      },
      onQuitAndInstallArmed: () => order.push('armed'),
    },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
      restartWatchdogMs: 60_000,
    },
  )
  // Refusal before any completed download happens before the authorization hook.
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'no downloaded update to install' })
  assert.deepEqual(order, [])
  fake.emit('update-available', { version: '0.2.0' })
  const pendingDownload = controller.download()
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await pendingDownload, { ok: true })
  assert.deepEqual(order, [], 'check/download/update-downloaded never call authorizeInstall')
  assert.equal(controller.state().phase, 'downloaded')
  // Stale revision is refused before authorization too.
  const revision = controller.state().revision
  assert.deepEqual(await controller.restartAndInstall(revision - 1), { ok: false, error: STALE_CONFIRMATION_ERROR })
  assert.deepEqual(order, [])
  const pending = controller.restartAndInstall(revision)
  assert.deepEqual(order, ['authorize-enter'], 'arming hook must wait for authorization')
  assert.equal(fake.quitAndInstallCalls, 0, 'quitAndInstall never runs while authorization is pending')
  assert.equal(controller.state().phase, 'installing', 'authorization projects installing before arming')
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'restart already in progress' },
    'pending authorization holds the restart single-flight')
  resolveAuth?.({ ok: true })
  assert.deepEqual(await pending, { ok: true })
  assert.deepEqual(order, ['authorize-enter', 'authorize-return', 'armed'])
  assert.equal(controller.state().phase, 'installing', 'successful arm keeps the installing projection')
  assert.equal(fake.quitAndInstallCalls, 1)
  assert.deepEqual(fake.quitAndInstallArgs, [[true, true]])
})

test('G-04 installing projection: authorization enters installing before arming and keeps fields/revision/guards', async () => {
  const fake = new FakeAutoUpdater()
  let resolveAuth: ((result: InstallAuthorizationResult) => void) | undefined
  let authCalls = 0
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      authorizeInstall: () => {
        authCalls += 1
        return new Promise<InstallAuthorizationResult>((resolve) => { resolveAuth = resolve })
      },
    },
    { app: { isPackaged: true }, autoUpdater: fake, platform: 'win32', restartWatchdogMs: 60_000 },
  )
  fake.emit('update-available', { version: '0.2.0' })
  fake.emit('update-downloaded', { version: '0.2.0' })
  const before = controller.state()
  const installingRevisions: number[] = []
  controller.subscribe((state) => { if (state.phase === 'installing') installingRevisions.push(state.revision) })
  const pending = controller.restartAndInstall(before.revision)
  const during = controller.state()
  assert.equal(authCalls, 1, 'authorization starts after the installing transition')
  assert.equal(during.phase, 'installing')
  assert.equal(during.revision, before.revision + 1, 'entering installing pushes the revision exactly once')
  assert.equal(during.latestVersion, before.latestVersion)
  assert.equal(during.downloadPercent, before.downloadPercent)
  assert.equal(during.releaseUrl, before.releaseUrl)
  assert.equal(during.error, null)
  assert.equal(during.restartFailureText, undefined, 'installing clears the one-shot restart carry')
  assert.deepEqual(installingRevisions, [before.revision + 1], 'exactly one installing state push before arming')

  // Duplicate clicks during authorization get the busy answer (not a phase refusal) and
  // never start a second authorization.
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'restart already in progress' })
  assert.equal(authCalls, 1, 'authorization is single-flight while installing')

  // Checks stay excluded while installing; late check/download events cannot regress it.
  const checksBefore = fake.checkCalls
  await controller.checkNow()
  assert.equal(fake.checkCalls, checksBefore, 'installing keeps the check gate closed')
  fake.emit('update-available', { version: '9.9.9' })
  fake.emit('download-progress', { percent: 42 })
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.equal(controller.state().phase, 'installing', 'late check/download events must not leave installing')
  assert.equal(controller.state().latestVersion, '0.2.0')

  resolveAuth?.({ ok: true, abort: () => {} })
  assert.deepEqual(await pending, { ok: true })
  assert.equal(controller.state().phase, 'installing', 'armed install keeps installing until exit')
  assert.equal(fake.quitAndInstallCalls, 1)
})

test('G-04 cancel during authorization restores downloaded and the prior carry (never stuck installing)', async () => {
  const fake = new FakeAutoUpdater()
  let resolveAuth: ((result: InstallAuthorizationResult) => void) | undefined
  let authCalls = 0
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      authorizeInstall: () => {
        authCalls += 1
        return new Promise<InstallAuthorizationResult>((resolve) => { resolveAuth = resolve })
      },
    },
    { app: { isPackaged: true }, autoUpdater: fake, platform: 'win32', restartWatchdogMs: 60_000 },
  )
  fake.emit('update-downloaded', { version: '0.2.0' })
  // Seed a one-shot carry through the downloaded-phase install-error path (A1).
  fake.emit('error', new Error('previous failure'))
  assert.equal(controller.state().restartFailureText, 'previous failure')
  const before = controller.state().revision
  const pending = controller.restartAndInstall()
  assert.equal(controller.state().phase, 'installing')
  assert.equal(controller.state().restartFailureText, undefined, 'installing hides the prior carry while in progress')
  resolveAuth?.({ ok: false, error: 'update-tasks-cancelled' })
  assert.deepEqual(await pending, { ok: false, error: 'update-tasks-cancelled' })
  const after = controller.state()
  assert.equal(after.phase, 'downloaded')
  assert.equal(after.error, null)
  assert.equal(after.latestVersion, '0.2.0')
  assert.equal(after.restartFailureText, 'previous failure', 'cancel restores the prior carry without writing a new failure')
  assert.equal(after.revision, before + 2, 'one installing push + one cancel restore push')
  assert.equal(fake.quitAndInstallCalls, 0)
  assert.equal(authCalls, 1)

  // A retry after the restore is not stuck installing/stalled and arms normally.
  const retry = controller.restartAndInstall()
  assert.equal(controller.state().phase, 'installing')
  resolveAuth?.({ ok: true })
  assert.deepEqual(await retry, { ok: true })
  assert.equal(controller.state().phase, 'installing')
  assert.equal(fake.quitAndInstallCalls, 1)
})

test('authorizeInstall refusal/throw never arms; state stays downloaded with failure text and retry succeeds', async () => {
  const fake = new FakeAutoUpdater()
  let hook: () => Promise<InstallAuthorizationResult> = async () => ({ ok: false, error: 'update-tasks-unavailable' })
  let armedCalls = 0
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      authorizeInstall: () => hook(),
      onQuitAndInstallArmed: () => { armedCalls += 1 },
    },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
      restartWatchdogMs: 60_000,
    },
  )
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'update-tasks-unavailable' })
  let state = controller.state()
  assert.equal(state.phase, 'downloaded')
  assert.equal(state.error, null)
  assert.equal(state.installBlockedReason, null)
  assert.equal(state.restartFailureText, 'update-tasks-unavailable')
  assert.equal(armedCalls, 0)
  assert.equal(fake.quitAndInstallCalls, 0)
  hook = async () => { throw new Error('prepare failed at /private/tmp/secret') }
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'prepare failed at [path]' })
  state = controller.state()
  assert.equal(state.phase, 'downloaded')
  assert.equal(state.error, null)
  assert.equal(state.restartFailureText, 'prepare failed at [path]')
  assert.equal(armedCalls, 0)
  assert.equal(fake.quitAndInstallCalls, 0)
  hook = async () => ({ ok: true })
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.equal(armedCalls, 1)
  assert.equal(fake.quitAndInstallCalls, 1)
  assert.equal(controller.state().restartFailureText, undefined, 'successful arming clears the stale failure carry')
})

test('authorizeInstall user cancel (update-tasks-cancelled) is silent and preserves the existing carry', async () => {
  const fake = new FakeAutoUpdater()
  let result: InstallAuthorizationResult = { ok: false, error: 'previous failure' }
  let armedCalls = 0
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      authorizeInstall: async () => result,
      onQuitAndInstallArmed: () => { armedCalls += 1 },
    },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
      restartWatchdogMs: 60_000,
    },
  )
  fake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'previous failure' })
  assert.equal(controller.state().restartFailureText, 'previous failure')
  result = { ok: false, error: 'update-tasks-cancelled' }
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'update-tasks-cancelled' })
  assert.equal(controller.state().phase, 'downloaded')
  assert.equal(controller.state().error, null)
  assert.equal(controller.state().restartFailureText, 'previous failure', 'cancel must neither write nor clear restartFailureText')
  assert.equal(armedCalls, 0)
  assert.equal(fake.quitAndInstallCalls, 0)
  // A cancel reported by throwing the same code is silent too.
  const throwingFake = new FakeAutoUpdater()
  const throwingController = createUpdateController(
    { version: '0.1.5', logger: silentLogger, authorizeInstall: async () => { throw new Error('update-tasks-cancelled') } },
    { app: { isPackaged: true }, autoUpdater: throwingFake, platform: 'win32', restartWatchdogMs: 60_000 },
  )
  throwingFake.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await throwingController.restartAndInstall(), { ok: false, error: 'update-tasks-cancelled' })
  assert.equal(throwingController.state().restartFailureText, undefined)
  assert.equal(throwingFake.quitAndInstallCalls, 0)
  // Retry after cancel arms normally.
  result = { ok: true }
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.equal(armedCalls, 1)
  assert.equal(fake.quitAndInstallCalls, 1)
})

test('authorizeInstall abort runs exactly once on post-authorization failures and never on success', async () => {
  const fake = new FakeAutoUpdater()
  let aborts = 0
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      authorizeInstall: async () => ({ ok: true, abort: () => { aborts += 1 } }),
    },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
      restartWatchdogMs: 60_000,
    },
  )
  fake.emit('update-downloaded', { version: '0.2.0' })
  fake.quitAndInstallResult = false
  const notArmed = await controller.restartAndInstall()
  assert.equal(notArmed.ok, false)
  assert.equal(aborts, 1, 'a not-armed quitAndInstall aborts the host authorization exactly once')
  assert.equal(controller.state().phase, 'downloaded')
  fake.quitAndInstallResult = undefined
  assert.deepEqual(await controller.restartAndInstall(), { ok: true })
  assert.equal(aborts, 1, 'a successful arming must not call abort')
  fake.emit('error', new Error('installer spawn failed'))
  assert.equal(aborts, 2, 'an error after arming aborts the host authorization exactly once')
  fake.emit('error', new Error('late duplicate error'))
  assert.equal(aborts, 2, 'a duplicate late error must not call abort again')
  assert.equal(controller.state().phase, 'downloaded')

  // Watchdog stall after arming aborts once and publishes the stall text.
  const stalled = new FakeAutoUpdater()
  let stallAborts = 0
  const stalledController = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      authorizeInstall: async () => ({ ok: true, abort: () => { stallAborts += 1 } }),
    },
    {
      app: { isPackaged: true },
      autoUpdater: stalled,
      platform: 'win32',
      restartWatchdogMs: 20,
    },
  )
  stalled.emit('update-downloaded', { version: '0.2.0' })
  assert.deepEqual(await stalledController.restartAndInstall(), { ok: true })
  assert.equal(await waitFor(() => stalledController.state().restartFailureText !== undefined), true)
  assert.equal(stallAborts, 1, 'a post-arm watchdog stall aborts the host authorization exactly once')
  assert.match(stalledController.state().restartFailureText ?? '', /stalled/u)
  stalled.emit('error', new Error('late error after stall'))
  assert.equal(stallAborts, 1, 'a late error after the stall must not double-abort')
})

test('an error during authorization supersedes it; a late ok authorization never arms and releases abort once', async () => {
  const fake = new FakeAutoUpdater()
  let resolveAuth = null as ((result: InstallAuthorizationResult) => void) | null
  let aborts = 0
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: silentLogger,
      authorizeInstall: () => new Promise<InstallAuthorizationResult>((resolve) => { resolveAuth = resolve }),
    },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
      restartWatchdogMs: 60_000,
    },
  )
  fake.emit('update-downloaded', { version: '0.2.0' })
  const pending = controller.restartAndInstall()
  assert.equal(controller.state().phase, 'installing', 'authorization is projected as installing')
  fake.emit('error', new Error('updater error during authorization'))
  assert.equal(controller.state().phase, 'downloaded', 'a superseded authorization returns to downloaded')
  assert.equal(controller.state().restartFailureText, 'updater error during authorization')
  resolveAuth?.({ ok: true, abort: () => { aborts += 1 } })
  assert.deepEqual(await pending, { ok: false, error: 'updater error during authorization' })
  assert.equal(fake.quitAndInstallCalls, 0, 'a superseded authorization must never arm quitAndInstall')
  assert.equal(aborts, 1, 'a superseded ok authorization releases its host callback exactly once')
  assert.equal(controller.state().restartFailureText, 'updater error during authorization')
})
