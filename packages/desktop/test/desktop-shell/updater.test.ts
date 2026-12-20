/**
 * updater.ts (design 11) part 1: release-page allowlist, the controller state
 * machine over the injected fake electron-updater (check/download/error/
 * subscribe, install-shape gates, single-flight) and start(). Pure Node.
 * Sibling part: updater-restart-install.test.ts. The cache-maintenance suite was
 * merged in as part 1b (round-2 trim).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cachedUpdateVersion, cleanupStaleUpdateCache, compareChamberVersions, createUpdateController, isAllowedReleaseUrl, openReleasePage, resolveUpdaterCacheDir, sanitizeErrorText, updaterCacheDirNameFromYaml, updaterCacheRoot } from '../../updater.ts'
import type { UpdateCleanupFailure, UpdateController, UpdatePhase, UpdateState } from '../../updater.ts'
import { FakeAutoUpdater, makeController, silentLogger, waitFor } from '../support/updater-harness.ts'
test('release-page allowlist pins scheme/origin/repository and rejects encoded traversal or userinfo', () => {
  assert.equal(isAllowedReleaseUrl('https://github.com/panzeyu2013/dsh-chamber/releases/tag/v0.2.0'), true)
  assert.equal(isAllowedReleaseUrl('http://github.com/panzeyu2013/dsh-chamber/releases'), false)
  assert.equal(isAllowedReleaseUrl('https://evil.example/panzeyu2013/dsh-chamber/releases'), false)
  assert.equal(isAllowedReleaseUrl('https://user:pass@github.com/panzeyu2013/dsh-chamber/releases'), false)
  assert.equal(isAllowedReleaseUrl('https://github.com/panzeyu2013/dsh-chamber/%2e%2e/%2e%2e/settings'), false)
  assert.equal(isAllowedReleaseUrl('https://github.com/panzeyu2013/dsh-chamber/..%252f..%252fsettings'), false)
  assert.equal(isAllowedReleaseUrl(null), false)
})
test('openReleasePage awaits the OS handoff and reports rejection instead of false success', async () => {
  const url = 'https://github.com/panzeyu2013/dsh-chamber/releases/tag/v0.2.0'
  let opened: string | null = null
  assert.deepEqual(await openReleasePage(url, async value => { opened = value }), { ok: true })
  assert.equal(opened, url)
  assert.deepEqual(await openReleasePage(url, async () => { throw new Error('/private/path') }), {
    ok: false,
    error: 'open release page failed',
  })
  opened = null
  assert.deepEqual(await openReleasePage('https://evil.example/', async value => { opened = value }), {
    ok: false,
    error: 'url not allowed',
  })
  assert.equal(opened, null, 'a refused URL never reaches the OS')
})


function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}


function collect(controller: UpdateController): UpdateState[] {
  const states: UpdateState[] = []
  controller.subscribe(state => states.push(state))
  return states
}
test('initial state is idle with the injected version/channel (win32: no install block)', () => {
  const { controller } = makeController()
  const state = controller.state()
  assert.equal(state.phase, 'idle')
  assert.equal(state.currentVersion, '0.1.5')
  assert.equal(state.latestVersion, null)
  assert.equal(state.channel, 'stable')
  assert.equal(state.downloadPercent, null)
  assert.equal(state.releaseUrl, null)
  assert.equal(state.installBlockedReason, null)
  assert.equal(state.error, null)
})
test('installBlockedReason: only Windows Electron is install-capable; non-Windows hosts are honestly blocked', () => {
  const nonWindowsPackaged = makeController({ deps: { platform: 'darwin', app: { isPackaged: true } } }).controller.state()
  assert.equal(nonWindowsPackaged.installBlockedReason, 'auto-update is not supported on this platform')
  const nonWindowsDev = makeController({ deps: { platform: 'darwin', app: { isPackaged: false } } }).controller.state()
  assert.equal(nonWindowsDev.installBlockedReason, 'auto-update is not supported on this platform')
  // Windows NSIS is installable both packaged and dev: no shape/platform block.
  const windowsPackaged = makeController({ deps: { platform: 'win32', app: { isPackaged: true } } }).controller.state()
  assert.equal(windowsPackaged.installBlockedReason, null)
  const windowsDev = makeController({ deps: { platform: 'win32', app: { isPackaged: false } } }).controller.state()
  assert.equal(windowsDev.installBlockedReason, null)
})
test('contract invariants are asserted on the injected fake (stable channel + dev app)', () => {
  const { fake } = makeController()
  assert.equal(fake.autoDownload, false, 'autoDownload must be false (design 11: downloads only after user confirmation)')
  assert.equal(fake.autoInstallOnAppQuit, true, 'autoInstallOnAppQuit must be true (install on quit)')
  assert.equal(fake.allowPrerelease, false, 'stable channel + stable version: no prereleases')
  assert.equal(fake.allowDowngrade, false, 'no-silent-downgrade invariant (design 11 §5)')
  assert.equal(fake.forceDevUpdateConfig, true, 'dev app: the dev feed is force-enabled')
  assert.deepEqual(fake.feedUrl, { provider: 'github', owner: 'panzeyu2013', repo: 'dsh-chamber' })
  assert.equal(fake.channel, null, 'stable: no channel assignment')
})
test('packaged app: the dev feed is NOT force-enabled (app-update.yml bakes the channel)', () => {
  const { fake } = makeController({ deps: { app: { isPackaged: true } } })
  assert.equal(fake.forceDevUpdateConfig, false)
  assert.equal(fake.feedUrl, null)
})
test('beta env opt-in: channel + allowPrerelease set, allowDowngrade re-asserted AFTER the channel assignment', () => {
  const { fake, controller } = makeController({ env: { DSH_CHAMBER_UPDATE_CHANNEL: 'beta' } })
  assert.equal(controller.state().channel, 'beta')
  assert.equal(fake.channel, 'beta')
  assert.equal(fake.allowPrerelease, true, 'beta needs allowPrerelease (design 11 §4)')
  // electron-updater's channel setter RESETS allowDowngrade to true — the
  // controller must re-assert false after any channel assignment (§5).
  assert.equal(fake.allowDowngrade, false)
})
test('a prerelease running version is intrinsically pinned to the beta channel', () => {
  const { fake, controller } = makeController({ version: '0.2.0-beta.1' })
  assert.equal(controller.state().channel, 'beta')
  assert.equal(fake.allowPrerelease, true)
  assert.equal(fake.channel, 'beta')
})
test('beta check switches to an exact generic beta feed and never offers the GitHub latest fallback', async () => {
  let resolutions = 0
  const { fake, controller } = makeController({
    version: '0.2.0-beta.7',
    deps: {
      resolveBetaFeed: async () => {
        resolutions += 1
        return 'https://github.com/panzeyu2013/dsh-chamber/releases/download/v0.2.0-beta.8/'
      },
    },
  })
  await controller.checkNow()
  assert.equal(resolutions, 1)
  assert.equal(fake.checkCalls, 1)
  assert.deepEqual(fake.feedUrl, {
    provider: 'generic',
    url: 'https://github.com/panzeyu2013/dsh-chamber/releases/download/v0.2.0-beta.8/',
    channel: 'beta',
  })
  assert.equal(fake.channel, 'beta')
  assert.equal(fake.allowDowngrade, false)
})
test('beta discovery failure is fail-closed before updater check; stable never invokes beta discovery', async () => {
  const beta = makeController({
    version: '0.2.0-beta.3',
    deps: { resolveBetaFeed: async () => { throw new Error('beta feed unavailable') } },
  })
  await beta.controller.checkNow()
  assert.equal(beta.fake.checkCalls, 0)
  assert.equal(beta.controller.state().phase, 'error')
  assert.match(beta.controller.state().error ?? '', /beta feed unavailable/)

  let stableResolutions = 0
  const stable = makeController({
    version: '0.2.0',
    deps: { resolveBetaFeed: async () => { stableResolutions += 1; throw new Error('must not run') } },
  })
  await stable.controller.checkNow()
  assert.equal(stableResolutions, 0)
  assert.equal(stable.fake.checkCalls, 1)
  assert.equal(stable.fake.channel, null)
  assert.deepEqual(stable.fake.feedUrl, { provider: 'github', owner: 'panzeyu2013', repo: 'dsh-chamber' })
})
test('plain-node beta discovery refuses at the electron net.fetch guard instead of requiring electron (4.5)', async () => {
  // The default resolver is the only path that touches the real `electron`
  // specifier; outside the Electron runtime it must fail loudly (the former
  // code could trigger a ~100MB binary download) instead of silently falling
  // back to globalThis.fetch.
  const { fake, controller } = makeController({ version: '0.2.0-beta.3' })
  await controller.checkNow()
  assert.equal(fake.checkCalls, 0, 'the beta feed was never resolved — no updater check may run')
  assert.equal(controller.state().phase, 'error')
  assert.match(controller.state().error ?? '', /electron net\.fetch is unavailable outside the Electron runtime/)
})
test('checking-for-update transitions to checking and clears error', () => {
  const { fake, controller } = makeController()
  const states = collect(controller)
  fake.emit('checking-for-update')
  const state = controller.state()
  assert.equal(state.phase, 'checking')
  assert.equal(state.error, null)
  assert.equal(states.at(-1)?.phase, 'checking')
})
test('update-available transitions to available with latestVersion/releaseUrl and null progress', () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  const state = controller.state()
  assert.equal(state.phase, 'available')
  assert.equal(state.latestVersion, '0.2.0')
  assert.equal(state.releaseUrl, 'https://github.com/panzeyu2013/dsh-chamber/releases/tag/v0.2.0')
  assert.equal(state.downloadPercent, null)
  assert.equal(state.error, null)
})
test('download-progress transitions to downloading with the percent', () => {
  const { fake, controller } = makeController()
  fake.emit('download-progress', { percent: 42 })
  const state = controller.state()
  assert.equal(state.phase, 'downloading')
  assert.equal(state.downloadPercent, 42)
})
test('update-downloaded transitions to downloaded with 100% and the version', () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  fake.emit('update-downloaded', { version: '0.2.0' })
  const state = controller.state()
  assert.equal(state.phase, 'downloaded')
  assert.equal(state.latestVersion, '0.2.0')
  assert.equal(state.downloadPercent, 100)
})
test('update-not-available transitions to up-to-date and clears latestVersion/releaseUrl', () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  fake.emit('update-not-available')
  const state = controller.state()
  assert.equal(state.phase, 'up-to-date')
  assert.equal(state.latestVersion, null)
  assert.equal(state.releaseUrl, null)
})
test('G-01 regression: check/download error events never project state; the promise rejection owns the failure', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  fake.emit('error', new Error('Cannot read /home/example/.cache/dsh-chamber-updater/x'))
  let state = controller.state()
  assert.equal(state.phase, 'available', 'a check/download error event must not overwrite the current phase')
  assert.equal(state.error, null)
  assert.equal(state.latestVersion, '0.2.0')
  const gate = deferred<unknown>()
  fake.downloadResult = gate.promise
  const pending = controller.download()
  fake.emit('error', new Error('Cannot read /home/example/.cache/dsh-chamber-updater/x'))
  assert.equal(controller.state().phase, 'downloading', 'an error event while downloading must not end the attempt')
  gate.reject(new Error('Cannot read /home/example/.cache/dsh-chamber-updater/x'))
  const result = await pending
  assert.equal(result.ok, false)
  state = controller.state()
  assert.equal(state.phase, 'error')
  assert.equal(state.error, 'Cannot read [path]')
  assert.ok(!state.error!.includes('/home/'), 'no path material may reach the projection')
  assert.equal(state.latestVersion, '0.2.0', 'a download-side error keeps latestVersion for the retry path')
  assert.equal(state.failedOperation, 'download', 'the internal failedOperation attribution is projected')
})
test('subscribe pushes every transition and unsubscribe stops them', () => {
  const { fake, controller } = makeController()
  const seen: UpdatePhase[] = []
  const unsubscribe = controller.subscribe(state => seen.push(state.phase))
  fake.emit('checking-for-update')
  fake.emit('update-available', { version: '0.2.0' })
  assert.deepEqual(seen, ['checking', 'available'])
  unsubscribe()
  fake.emit('update-not-available')
  assert.deepEqual(seen, ['checking', 'available'], 'an unsubscribed listener must not be called')
})
test('checkNow refuses loudly on non-Windows hosts without touching the fake', async () => {
  const { fake, controller } = makeController({ deps: { platform: 'darwin' } })
  const result = await controller.checkNow()
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error, 'auto-update is not supported on this platform')
  assert.equal(fake.checkCalls, 0)
})
test('checkNow is a no-op once a download completed (downloaded is final)', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-downloaded', { version: '0.2.0' })
  const result = await controller.checkNow()
  // A gate no-op still resolves {ok:true}: the renderer judges the state push.
  assert.equal(result.ok, true)
  assert.equal(fake.checkCalls, 0, 'runCheck must not start a re-check in the downloaded state')
  assert.equal(controller.state().phase, 'downloaded')
})
test('checkNow single-flights an in-flight check (second call is a no-op)', async () => {
  const { fake, controller } = makeController()
  const gate = deferred<void>()
  fake.checkResult = gate.promise
  const first = controller.checkNow()
  assert.equal(fake.checkCalls, 1)
  const second = await controller.checkNow()
  assert.equal(second.ok, true)
  assert.equal(fake.checkCalls, 1, 'no second checkForUpdates while one is in flight')
  gate.resolve()
  await first
})
test('checkNow is a no-op while a download is in flight', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  const gate = deferred<void>()
  fake.downloadResult = gate.promise
  const download = controller.download()
  assert.equal(fake.downloadCalls, 1)
  const result = await controller.checkNow()
  assert.equal(result.ok, true)
  assert.equal(fake.checkCalls, 0, 'no re-check while the download is in flight')
  assert.equal(controller.state().phase, 'downloading', 'the confirmed download enters downloading immediately')
  assert.equal(controller.state().downloadPercent, 0)
  fake.emit('update-downloaded', { version: '0.2.0' })
  gate.resolve()
  const downloadResult = await download
  assert.equal(downloadResult.ok, true)
})
test('download refuses when no update is available', async () => {
  const { fake, controller } = makeController()
  const result = await controller.download()
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error, 'no update available')
  assert.equal(fake.downloadCalls, 0)
})
test('download refuses after a check failure (latestVersion cleared — never a stale download)', async () => {
  const { fake, controller } = makeController()
  fake.checkResult = Promise.reject(new Error('Cannot find module /opt/dsh-chamber/resources/app.asar'))
  await controller.checkNow()
  const state = controller.state()
  assert.equal(state.phase, 'error')
  assert.equal(state.latestVersion, null, 'a CHECK failure clears latestVersion (settings:「无法检查更新」)')
  assert.equal(state.error, 'Cannot find module [path]')
  const result = await controller.download()
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error, 'no update available')
  assert.equal(fake.downloadCalls, 0)
})
test('download refuses when automatic installation is blocked (non-Windows host)', async () => {
  const { fake, controller } = makeController({ deps: { platform: 'darwin' } })
  fake.emit('update-available', { version: '0.2.0' })
  const result = await controller.download()
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error, 'automatic installation blocked on this platform')
  assert.equal(fake.downloadCalls, 0)
})
test('download single-flights (a second click before the first progress event is refused)', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  const gate = deferred<void>()
  fake.downloadResult = gate.promise
  const first = controller.download()
  assert.equal(fake.downloadCalls, 1)
  assert.equal(controller.state().phase, 'downloading', 'immediate downloading phase (upstream coordinator)')
  assert.equal(controller.state().downloadPercent, 0)
  const second = await controller.download()
  assert.equal(second.ok, false)
  if (!second.ok) assert.equal(second.error, 'download already in progress')
  assert.equal(fake.downloadCalls, 1)
  fake.emit('update-downloaded', { version: '0.2.0' })
  gate.resolve()
  assert.deepEqual(await first, { ok: true })
})
test('download failure: phase error, sanitized message, latestVersion KEPT for retry', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  fake.downloadResult = Promise.reject(new Error('Cannot read C:\\Users\\foo\\AppData\\Local\\dsh-chamber-updater'))
  const result = await controller.download()
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error, 'Cannot read [path]')
  const state = controller.state()
  assert.equal(state.phase, 'error')
  assert.equal(state.error, 'Cannot read [path]')
  assert.equal(state.downloadPercent, null, 'a failed download clears the progress projection')
  assert.equal(state.failureKind, undefined, 'a non-network filesystem failure stays unclassified in the existing union')
  assert.equal(state.latestVersion, '0.2.0', 'a DOWNLOAD failure keeps latestVersion for the retry path')
})
test('download enters downloading with percent 0 immediately and clamps progress to 0..100', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  const gate = deferred<void>()
  fake.downloadResult = gate.promise
  const pending = controller.download()
  assert.equal(controller.state().phase, 'downloading', 'user-confirmed download is downloading before any progress event')
  assert.equal(controller.state().downloadPercent, 0)
  assert.equal(controller.state().error, null)
  fake.emit('download-progress', { percent: -7 })
  assert.equal(controller.state().downloadPercent, 0, 'negative feed progress clamps to 0')
  fake.emit('download-progress', { percent: 150 })
  assert.equal(controller.state().downloadPercent, 100, 'progress > 100 clamps to 100')
  assert.equal(controller.state().phase, 'downloading')
  fake.emit('update-downloaded', { version: '0.2.0' })
  gate.resolve()
  assert.deepEqual(await pending, { ok: true })
})
test('download resolving without update-downloaded fails honestly instead of claiming success', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  fake.downloadResult = Promise.resolve({})
  const result = await controller.download()
  assert.deepEqual(result, { ok: false, error: 'the update download did not report readiness' })
  const state = controller.state()
  assert.equal(state.phase, 'error', 'an event-less resolve must not leave the phase stuck at downloading')
  assert.equal(state.downloadPercent, null)
  assert.equal(state.latestVersion, '0.2.0', 'readiness failure keeps the retry target')
})
test('a mismatched update-downloaded event is ignored; the download still fails as not ready', async () => {
  const { fake, controller } = makeController()
  fake.emit('update-available', { version: '0.2.0' })
  const gate = deferred<void>()
  fake.downloadResult = gate.promise
  const pending = controller.download()
  fake.emit('update-downloaded', { version: '9.9.9' })
  assert.equal(controller.state().phase, 'downloading', 'a completion for another version must not project downloaded')
  assert.equal(controller.state().latestVersion, '0.2.0')
  gate.resolve()
  assert.equal((await pending).ok, false, 'settling without the candidate readiness is a failure')
  assert.equal(controller.state().phase, 'error')
})
test('a null checkForUpdates result is a named error, not a parked checking phase', async () => {
  const { fake, controller } = makeController()
  fake.checkResult = Promise.resolve(null)
  await controller.checkNow()
  assert.equal(controller.state().phase, 'error')
  assert.equal(controller.state().latestVersion, null)
  assert.match(controller.state().error ?? '', /did not return a check result/)
  assert.equal(controller.state().failureKind, undefined)
})
test('network-coded failures use the existing check-network/download-network union', async () => {
  // Check rejection path.
  const check = makeController()
  check.fake.checkResult = Promise.reject(new Error('connect ETIMEDOUT 140.82.112.3:443'))
  await check.controller.checkNow()
  assert.equal(check.controller.state().phase, 'error')
  assert.equal(check.controller.state().failureKind, 'check-network')

  // A check error event while the check is in flight is ignored (G-01); the rejection owns it.
  const checkEvent = makeController()
  const checkGate = deferred<unknown>()
  checkEvent.fake.checkResult = checkGate.promise
  const pendingCheck = checkEvent.controller.checkNow()
  checkEvent.fake.emit('error', new Error('net::ERR_CONNECTION_RESET while fetching the feed'))
  assert.equal(checkEvent.controller.state().phase, 'checking', 'error event must not write the check state')
  assert.equal(checkEvent.controller.state().failureKind, undefined)
  checkGate.reject(new Error('net::ERR_CONNECTION_RESET while fetching the feed'))
  await pendingCheck
  assert.equal(checkEvent.controller.state().phase, 'error')
  assert.equal(checkEvent.controller.state().failureKind, 'check-network')
  assert.equal(checkEvent.controller.state().failedOperation, 'check')

  // Download error event ignored + rejection path (G-01).
  const download = makeController()
  download.fake.emit('update-available', { version: '0.2.0' })
  const downloadGate = deferred<unknown>()
  download.fake.downloadResult = downloadGate.promise
  const pendingDownload = download.controller.download()
  download.fake.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
  assert.equal(download.controller.state().phase, 'downloading', 'error event must not end the download')
  assert.equal(download.controller.state().failureKind, undefined)
  downloadGate.reject(new Error('net::ERR_INTERNET_DISCONNECTED'))
  const failed = await pendingDownload
  assert.equal(failed.ok, false)
  assert.equal(download.controller.state().phase, 'error')
  assert.equal(download.controller.state().failureKind, 'download-network')
  assert.equal(download.controller.state().failedOperation, 'download')
  assert.equal(download.controller.state().downloadPercent, null)

  // A following push without a network request clears the one-shot classification.
  download.fake.emit('checking-for-update')
  assert.equal(download.controller.state().failureKind, undefined)

  // A direct download rejection with a network code (no separate error event) is classified too.
  const direct = makeController()
  direct.fake.emit('update-available', { version: '0.2.0' })
  direct.fake.downloadResult = Promise.reject(new Error('connect ETIMEDOUT 140.82.112.3:443'))
  const rejected = await direct.controller.download()
  assert.equal(rejected.ok, false)
  assert.equal(direct.controller.state().phase, 'error')
  assert.equal(direct.controller.state().failureKind, 'download-network')
  assert.equal(direct.controller.state().downloadPercent, null)
})
test('full happy path: available → download-progress → update-downloaded in sequence', async () => {
  const { fake, controller } = makeController()
  const states = collect(controller)
  fake.emit('checking-for-update')
  fake.emit('update-available', { version: '0.2.0' })
  assert.equal(controller.state().phase, 'available')
  assert.equal(controller.state().latestVersion, '0.2.0')
  const download = controller.download()
  assert.equal(controller.state().phase, 'downloading')
  assert.equal(controller.state().downloadPercent, 0)
  fake.emit('download-progress', { percent: 42 })
  assert.equal(controller.state().phase, 'downloading')
  assert.equal(controller.state().downloadPercent, 42)
  fake.emit('update-downloaded', { version: '0.2.0' })
  await download
  assert.equal(controller.state().phase, 'downloaded')
  assert.equal(controller.state().downloadPercent, 100)
  assert.equal(controller.state().latestVersion, '0.2.0')
  assert.equal(controller.state().error, null)
  // The downloaded phase is terminal: a late progress event is ignored.
  fake.emit('download-progress', { percent: 50 })
  assert.equal(controller.state().downloadPercent, 100, 'late progress after downloaded is ignored')
  assert.equal(states.at(-1)?.phase, 'downloaded')
})
test('after a check failure, checkNow retries from error and can reach available again', async () => {
  const { fake, controller } = makeController()
  fake.checkResult = Promise.reject(new Error('EAI_AGAIN https://github.com'))
  await controller.checkNow()
  assert.equal(controller.state().phase, 'error')
  fake.checkResult = Promise.resolve({})
  const check = controller.checkNow()
  assert.equal(fake.checkCalls, 2, 'checkNow retries from the error phase')
  fake.emit('update-available', { version: '0.3.0' })
  await check
  const state = controller.state()
  assert.equal(state.phase, 'available')
  assert.equal(state.latestVersion, '0.3.0')
  assert.equal(state.error, null, 'a successful retry clears the error')
})
test('start() on non-Windows hosts is inert (no timers, just a log)', () => {
  const logs: string[] = []
  const fake = new FakeAutoUpdater()
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: { log: (...args: unknown[]) => logs.push(args.join(' ')), warn: () => {}, error: () => {} },
    },
    { app: { isPackaged: true }, autoUpdater: fake, platform: 'darwin' },
  )
  assert.equal(controller.state().installBlockedReason, 'auto-update is not supported on this platform')
  controller.start()
  assert.ok(logs.some(line => line.includes('跳过更新检查')), 'non-Windows start must log the skip and never schedule')
  assert.equal(fake.checkCalls, 0)
})
test('start() schedules checks on Windows', () => {
  const logs: string[] = []
  const fake = new FakeAutoUpdater()
  const controller = createUpdateController(
    {
      version: '0.1.5',
      logger: { log: (...args: unknown[]) => logs.push(args.join(' ')), warn: () => {}, error: () => {} },
    },
    { app: { isPackaged: true }, autoUpdater: fake, platform: 'win32' },
  )
  assert.equal(controller.state().installBlockedReason, null)
  controller.start()
  assert.ok(logs.some(line => line.includes('更新检查已启动')), 'Windows start must schedule the periodic checks')
})

// ---------------------------------------------------------------------------
// part 1b — cache maintenance against the same production module updater.ts.
// Whitelist-class assertions (path traversal / relative-root / never-delete-
// newer / never-throw) are pinned here.
// ---------------------------------------------------------------------------

test('sanitizeErrorText redacts absolute paths on both platforms and leaves URLs intact', () => {
  assert.equal(sanitizeErrorText('Cannot read /home/example/.cache/dsh-chamber-updater/x'), 'Cannot read [path]')
  assert.equal(sanitizeErrorText('a /opt/x and /usr/local/bin/y'), 'a [path] and [path]')
  assert.equal(sanitizeErrorText('/root/x at start'), '[path] at start')
  assert.equal(sanitizeErrorText('Cannot read C:\\Users\\foo\\AppData\\Local\\dsh-chamber-updater'), 'Cannot read [path]')
  assert.equal(sanitizeErrorText('err D:/workspace/x'), 'err [path]')
  const tagUrl = 'https://github.com/panzeyu2013/dsh-chamber/releases/tag/v0.2.0'
  assert.equal(sanitizeErrorText(`failed ${tagUrl}`), `failed ${tagUrl}`)
  assert.equal(
    sanitizeErrorText(`Cannot download ${tagUrl}: ENOENT /home/x/.cache/y`),
    `Cannot download ${tagUrl}: ENOENT [path]`,
  )
})

test('updaterCacheDirNameFromYaml reads the baked scalar and refuses traversal names', () => {
  assert.equal(updaterCacheDirNameFromYaml("updaterCacheDirName: '@dsh-chamberdesktop-updater'\n"), '@dsh-chamberdesktop-updater')
  assert.equal(updaterCacheDirNameFromYaml('updaterCacheDirName: "dsh-chamberdesktop-updater"\n'), 'dsh-chamberdesktop-updater')
  assert.equal(updaterCacheDirNameFromYaml('updaterCacheDirName: x-updater # keep\n'), 'x-updater')
  assert.equal(updaterCacheDirNameFromYaml('owner: panzeyu2013\nprovider: github\n'), null)
  assert.equal(updaterCacheDirNameFromYaml('updaterCacheDirName:\n'), null)
  for (const bad of ['../evil', 'a/b', 'a\\b', '..', '.']) {
    assert.equal(updaterCacheDirNameFromYaml(`updaterCacheDirName: ${bad}\n`), null, bad)
  }
})

test('updaterCacheRoot uses the Windows electron-updater cache root only', () => {
  const env = (extra: Record<string, string> = {}) => ({ HOME: 'C:\\Users\\t', ...extra })
  assert.equal(updaterCacheRoot(env({ LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' }), 'C:\\Users\\t'), 'C:\\Users\\t\\AppData\\Local')
  assert.equal(updaterCacheRoot(env(), 'C:\\Users\\t'), 'C:\\Users\\t\\AppData\\Local',
    'Windows root joins with Windows separator rules, independent of the test host')
})

test('macOS/Linux Electron update support stays removed from updater.ts (no mac/Linux probes, AppImage, or XDG cache)', async () => {
  const source = (await Promise.all(['updater.ts', 'update-cache.ts'].map(file =>
    readFile(new URL('../../' + file, import.meta.url), 'utf8'),
  ))).join('\n')
  for (const forbidden of [
    'probeMacSignature',
    'probeMacDeveloperIdSignature',
    'Library/Caches',
    'app.dock',
    'codesign',
    'Squirrel',
    'latest-mac',
    "platform === 'darwin'",
    "platform !== 'darwin'",
    'probeLinuxAppImage',
    'LINUX_UPDATE_UNSUPPORTED_REASON',
    'AppImage',
    'XDG_CACHE_HOME',
    "platform === 'linux'",
  ]) {
    assert.equal(source.includes(forbidden), false, 'removed Electron update support must not return: ' + forbidden)
  }
})

test('resolveUpdaterCacheDir: packaged resolves; dev/unreadable/traversal/relative roots all fail closed to null', async () => {
  const yml = "owner: panzeyu2013\nrepo: dsh-chamber\nprovider: github\nupdaterCacheDirName: '@dsh-chamberdesktop-updater'\n"
  const read = async (path: string) => {
    assert.match(path, /(?:^|[\\/])app-update\.yml$/, `unexpected read: ${path}`)
    return yml
  }
  assert.equal(
    await resolveUpdaterCacheDir({ isPackaged: true, platform: 'darwin', home: '/Users/t', resourcesPath: '/Applications/dsh-chamber.app/Contents/Resources', readFile: read }),
    null,
    'non-Windows Electron hosts resolve no cache dir',
  )
  assert.equal(
    await resolveUpdaterCacheDir({ isPackaged: true, platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' }, home: 'C:\\Users\\t', resourcesPath: 'C:\\dsh-chamber\\resources', readFile: read }),
    'C:\\Users\\t\\AppData\\Local\\@dsh-chamberdesktop-updater',
  )
  assert.equal(await resolveUpdaterCacheDir({ isPackaged: false, readFile: read }), null, 'dev never resolves')
  assert.equal(await resolveUpdaterCacheDir({ isPackaged: true, resourcesPath: '/nonexistent', readFile: async () => { throw new Error('ENOENT') } }), null, 'unreadable yml')
  assert.equal(await resolveUpdaterCacheDir({ isPackaged: true, home: '/Users/t', resourcesPath: '/r', readFile: async () => 'updaterCacheDirName: ../../evil\n' }), null, 'traversal name refused')
  // A relative LOCALAPPDATA must never yield a relative deletion target.
  const rel = async () => "updaterCacheDirName: '@dsh-chamberdesktop-updater'\n"
  assert.equal(await resolveUpdaterCacheDir({ isPackaged: true, platform: 'win32', env: { LOCALAPPDATA: 'Relative\\AppData\\Local' }, resourcesPath: 'C:\\dsh-chamber\\resources', readFile: rel }), null)
  assert.equal(await resolveUpdaterCacheDir({ isPackaged: true, platform: 'win32', env: {}, home: 'relative-home', resourcesPath: 'C:\\dsh-chamber\\resources', readFile: rel }), null)
})

test('cachedUpdateVersion reads the first canonical version and refuses non-strings', () => {
  assert.equal(cachedUpdateVersion('dsh-chamber-electron Setup 0.2.2.exe'), '0.2.2')
  assert.equal(cachedUpdateVersion('dsh-chamber-electron Setup 0.2.2-beta.1.exe'), '0.2.2-beta.1')
  assert.equal(cachedUpdateVersion('dsh-chamber-electron-0.2.2.1-x64.exe'), '0.2.2')
  assert.equal(cachedUpdateVersion('0.2.2'), '0.2.2')
  assert.equal(cachedUpdateVersion('dsh-chamber-latest.exe'), null)
  assert.equal(cachedUpdateVersion(null), null)
  assert.equal(cachedUpdateVersion(undefined), null)
  assert.equal(cachedUpdateVersion(42), null)
})

test('compareChamberVersions is numeric, beta-aware and refuses non-canonical input', () => {
  assert.equal(compareChamberVersions('0.2.2', '0.2.2'), 0)
  assert.ok((compareChamberVersions('0.2.10', '0.2.9') ?? 0) > 0)
  assert.ok((compareChamberVersions('0.2.2', '0.2.2-beta.1') ?? 0) > 0)
  assert.ok((compareChamberVersions('0.2.2-beta.2', '0.2.2-beta.1') ?? 0) > 0)
  for (const bad of ['0.2', 'v0.2.2', '0.2.2-rc.1', 'abc']) {
    assert.equal(compareChamberVersions(bad, '0.2.2'), null, bad)
  }
})

async function makeCacheTree(dirName: string): Promise<{ root: string; cacheDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-updater-cache-test-'))
  return { root, cacheDir: join(root, dirName) }
}

async function writePendingInfo(cacheDir: string, fileName: string): Promise<void> {
  await mkdir(join(cacheDir, 'pending'), { recursive: true })
  await writeFile(join(cacheDir, 'pending', 'update-info.json'),
    JSON.stringify({ fileName, sha512: 'abc', isAdminRightsRequired: false }), 'utf8')
}

test('cleanupStaleUpdateCache deletes only a provably stale pending tree (installed/older/beta-superseded)', async () => {
  for (const [name, pendingName, running] of [
    ['equal', 'dsh-chamber-electron Setup 0.2.2.exe', '0.2.2'],
    ['older', 'dsh-chamber-electron Setup 0.2.1.exe', '0.2.2'],
    ['beta-stale', 'dsh-chamber-electron Setup 0.2.2-beta.1.exe', '0.2.2'],
  ] as const) {
    const { root, cacheDir } = await makeCacheTree(name)
    try {
      await writePendingInfo(cacheDir, pendingName)
      await writeFile(join(cacheDir, 'update.exe'), 'x', 'utf8')
      assert.equal(await cleanupStaleUpdateCache(cacheDir, running), true, name)
      assert.equal(existsSync(cacheDir), false, `${name} cache dir (incl. update.exe) must be removed`)
    } finally { await rm(root, { recursive: true, force: true }) }
  }
  // A genuinely newer pending (0.2.3 > 0.2.2; stable pending > running beta) is never deleted.
  for (const [name, pendingName, running] of [
    ['newer', 'dsh-chamber-electron Setup 0.2.3.exe', '0.2.2'],
    ['beta-fresh', 'dsh-chamber-electron Setup 0.2.2.exe', '0.2.2-beta.1'],
  ] as const) {
    const { root, cacheDir } = await makeCacheTree(name)
    try {
      await writePendingInfo(cacheDir, pendingName)
      await writeFile(join(cacheDir, 'update.exe'), 'x', 'utf8')
      assert.equal(await cleanupStaleUpdateCache(cacheDir, running), false, name)
      assert.equal(existsSync(join(cacheDir, 'update.exe')), true, `${name} cache must stay untouched`)
      assert.ok((await readFile(join(cacheDir, 'pending', 'update-info.json'), 'utf8')).includes(pendingName.slice(0, 0) || 'dsh-chamber'), 'pending metadata must stay')
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})

async function expectCacheKept(name: string, setup: (cacheDir: string) => Promise<void>): Promise<void> {
  const { root, cacheDir } = await makeCacheTree(name)
  try {
    await setup(cacheDir)
    assert.equal(await cleanupStaleUpdateCache(cacheDir, '0.2.2'), false, name)
    assert.equal(existsSync(join(cacheDir, 'update.exe')), true, `${name} must keep the cache`)
  } finally { await rm(root, { recursive: true, force: true }) }
}

test('cleanupStaleUpdateCache keeps the cache when nothing is provably stale (fail-closed, never throws)', async () => {
  const withPayload = async (cacheDir: string) => { await writeFile(join(cacheDir, 'update.exe'), 'x', 'utf8') }
  await expectCacheKept('no-info', async c => { await mkdir(c, { recursive: true }); await withPayload(c) })
  await expectCacheKept('no-file', async c => { await mkdir(join(c, 'pending'), { recursive: true }); await withPayload(c) })
  await expectCacheKept('corrupt', async c => {
    await mkdir(join(c, 'pending'), { recursive: true })
    await writeFile(join(c, 'pending', 'update-info.json'), '{not json', 'utf8')
    await withPayload(c)
  })
  await expectCacheKept('no-version', async c => { await writePendingInfo(c, 'dsh-chamber-latest.exe'); await withPayload(c) })
  const shapes = ['null', '[]', '"a string"', '42', '{}', '{"sha512":"abc"}', '{"fileName":42}']
  for (const [index, content] of shapes.entries()) {
    await expectCacheKept(`shape-${index}`, async c => {
      await mkdir(join(c, 'pending'), { recursive: true })
      await writeFile(join(c, 'pending', 'update-info.json'), content, 'utf8')
      await withPayload(c)
    })
  }
  // A failing removal reports false, leaves the cache intact and never throws.
  const failing = await makeCacheTree('rm-fail')
  try {
    await writePendingInfo(failing.cacheDir, 'dsh-chamber-electron Setup 0.2.2.exe')
    assert.equal(await cleanupStaleUpdateCache(failing.cacheDir, '0.2.2', {
      removeTree: async () => { throw new Error('EACCES /var/cache') },
    }), false)
    assert.equal(existsSync(failing.cacheDir), true, 'a failed removal leaves the cache intact')
  } finally { await rm(failing.root, { recursive: true, force: true }) }
})

test('controller startup cleans a stale injected cache dir and a null override disables it', async () => {
  const stale = await makeCacheTree('controller-stale')
  try {
    await writePendingInfo(stale.cacheDir, 'dsh-chamber-electron Setup 0.2.2.exe')
    const { controller } = makeController({ version: '0.2.2', deps: { staleCache: { cacheDir: stale.cacheDir } } })
    assert.equal(controller.state().phase, 'idle', 'controller construction is not affected by the cleanup')
    assert.equal(await waitFor(() => !existsSync(stale.cacheDir)), true, 'the controller must asynchronously remove the stale cache dir')
  } finally { await rm(stale.root, { recursive: true, force: true }) }
  const kept = await makeCacheTree('controller-kept')
  try {
    await writePendingInfo(kept.cacheDir, 'dsh-chamber-electron Setup 0.2.2.exe')
    const { controller } = makeController({ version: '0.2.2', deps: { staleCache: { cacheDir: null } } })
    assert.equal(controller.state().phase, 'idle')
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(existsSync(kept.cacheDir), true, 'a null staleCache override must disable the cleanup')
  } finally { await rm(kept.root, { recursive: true, force: true }) }
})

test('G-07 packaged update source precheck: missing app-update.yml fails before checkForUpdates', async () => {
  const missing = join(tmpdir(), 'dsh-no-update-source-' + process.pid + '-' + Date.now())
  const { fake, controller } = makeController({
    deps: { app: { isPackaged: true }, resourcesPath: missing },
  })
  const result = await controller.checkNow()
  assert.equal(result.ok, true, 'checkNow keeps the push-first {ok:true} contract')
  assert.equal(fake.checkCalls, 0, 'missing packaged source must not reach electron-updater')
  const state = controller.state()
  assert.equal(state.phase, 'error')
  assert.equal(state.latestVersion, null)
  assert.match(state.error ?? '', /no packaged update source/u)
  assert.equal(state.failedOperation, 'check')
  assert.equal(state.failureKind, undefined)
})

test('G-07 packaged update source precheck: resources/app-update.yml present allows the check', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-update-source-'))
  try {
    await writeFile(join(root, 'app-update.yml'), 'provider: github\nowner: panzeyu2013\nrepo: dsh-chamber\n', 'utf8')
    const { fake, controller } = makeController({
      deps: { app: { isPackaged: true }, resourcesPath: root },
    })
    await controller.checkNow()
    assert.equal(fake.checkCalls, 1, 'packaged app with baked app-update.yml runs the check')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('G-07 explicit feed version valid/gt: invalid or not-newer versions never become available', async () => {
  const invalidEvent = makeController()
  invalidEvent.fake.emit('update-available', { version: 'not-a-version' })
  assert.equal(invalidEvent.controller.state().phase, 'error')
  assert.match(invalidEvent.controller.state().error ?? '', /invalid version/u)
  assert.equal(invalidEvent.controller.state().latestVersion, null)
  assert.equal(invalidEvent.controller.state().failedOperation, 'check')

  const olderEvent = makeController({ version: '0.2.0' })
  olderEvent.fake.emit('update-available', { version: '0.2.0' })
  assert.equal(olderEvent.controller.state().phase, 'up-to-date', 'equal version is not an update')
  assert.equal(olderEvent.controller.state().latestVersion, null)

  const invalidResult = makeController()
  invalidResult.fake.checkResult = Promise.resolve({
    updateInfo: { version: '0.2.0-rc.1' },
    isUpdateAvailable: true,
  })
  await invalidResult.controller.checkNow()
  assert.equal(invalidResult.controller.state().phase, 'error')
  assert.match(invalidResult.controller.state().error ?? '', /invalid version/u)
  assert.equal(invalidResult.controller.state().failedOperation, 'check')

  const resultUpdate = makeController()
  resultUpdate.fake.checkResult = Promise.resolve({
    updateInfo: { version: '0.2.0' },
    isUpdateAvailable: true,
  })
  await resultUpdate.controller.checkNow()
  assert.equal(resultUpdate.controller.state().phase, 'available')
  assert.equal(resultUpdate.controller.state().latestVersion, '0.2.0')
  assert.equal(resultUpdate.controller.state().releaseUrl, 'https://github.com/panzeyu2013/dsh-chamber/releases/tag/v0.2.0')
  assert.equal(resultUpdate.controller.state().failedOperation, undefined)
})

test('G-08 cleanup failures are structured (read/parse/remove) and never throw', async () => {
  const failures: UpdateCleanupFailure[] = []
  const missing = await makeCacheTree('missing-read')
  try {
    assert.equal(await cleanupStaleUpdateCache(missing.cacheDir, '0.2.2', { onFailure: (failure) => failures.push(failure) }), false)
    assert.equal(failures.length, 0, 'ENOENT pending metadata is normal absence, not a cleanup failure')
  } finally {
    await rm(missing.root, { recursive: true, force: true })
  }

  const unreadable = await makeCacheTree('read-fail')
  try {
    const readFailures: UpdateCleanupFailure[] = []
    assert.equal(await cleanupStaleUpdateCache(unreadable.cacheDir, '0.2.2', {
      readFile: async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) },
      onFailure: (failure) => readFailures.push(failure),
    }), false)
    assert.deepEqual(readFailures, [{
      operation: 'read',
      path: join(unreadable.cacheDir, 'pending', 'update-info.json'),
      code: 'EACCES',
      error: 'permission denied',
    }])
  } finally {
    await rm(unreadable.root, { recursive: true, force: true })
  }

  const corrupt = await makeCacheTree('parse-fail')
  try {
    await writePendingInfo(corrupt.cacheDir, 'dsh-chamber-electron Setup 0.2.2.exe')
    await writeFile(join(corrupt.cacheDir, 'pending', 'update-info.json'), '{not json', 'utf8')
    const parseFailures: UpdateCleanupFailure[] = []
    assert.equal(await cleanupStaleUpdateCache(corrupt.cacheDir, '0.2.2', {
      onFailure: (failure) => parseFailures.push(failure),
    }), false)
    assert.equal(parseFailures.length, 1)
    assert.equal(parseFailures[0]?.operation, 'parse')
    assert.equal(parseFailures[0]?.code, null)
    assert.equal(existsSync(corrupt.cacheDir), true, 'a parse failure stays conservative and keeps the cache')
  } finally {
    await rm(corrupt.root, { recursive: true, force: true })
  }

  const removeFail = await makeCacheTree('remove-fail-structured')
  try {
    await writePendingInfo(removeFail.cacheDir, 'dsh-chamber-electron Setup 0.2.2.exe')
    const removeFailures: UpdateCleanupFailure[] = []
    assert.equal(await cleanupStaleUpdateCache(removeFail.cacheDir, '0.2.2', {
      removeTree: async () => { throw Object.assign(new Error('busy file'), { code: 'EBUSY' }) },
      onFailure: (failure) => removeFailures.push(failure),
    }), false)
    assert.deepEqual(removeFailures, [{
      operation: 'remove',
      path: removeFail.cacheDir,
      code: 'EBUSY',
      error: 'busy file',
    }])
    assert.equal(existsSync(removeFail.cacheDir), true, 'a failed remove never deletes and never throws')
  } finally {
    await rm(removeFail.root, { recursive: true, force: true })
  }

  const removeEnoent = await makeCacheTree('remove-enoent')
  try {
    await writePendingInfo(removeEnoent.cacheDir, 'dsh-chamber-electron Setup 0.2.2.exe')
    const removeFailures: UpdateCleanupFailure[] = []
    assert.equal(await cleanupStaleUpdateCache(removeEnoent.cacheDir, '0.2.2', {
      removeTree: async () => { throw Object.assign(new Error('file vanished'), { code: 'ENOENT' }) },
      onFailure: (failure) => removeFailures.push(failure),
    }), false)
    assert.deepEqual(removeFailures, [{
      operation: 'remove',
      path: removeEnoent.cacheDir,
      code: 'ENOENT',
      error: 'file vanished',
    }], 'a remove ENOENT from the tree seam is reported structurally and never throws')
  } finally {
    await rm(removeEnoent.root, { recursive: true, force: true })
  }
})

test('G-08 controller logs structured cleanup failure and remains bootable', async () => {
  const dir = await makeCacheTree('controller-cleanup-log')
  try {
    await mkdir(join(dir.cacheDir, 'pending'), { recursive: true })
    await mkdir(join(dir.cacheDir, 'pending', 'update-info.json'))
    const logs: string[] = []
    const controller = createUpdateController(
      {
        version: '0.2.2',
        logger: {
          log: () => {},
          warn: (...args: unknown[]) => { logs.push(args.map(String).join(' ')) },
          error: () => {},
        },
      },
      {
        app: { isPackaged: false },
        autoUpdater: new FakeAutoUpdater(),
        platform: 'win32',
        staleCache: { cacheDir: dir.cacheDir },
        updateIdleTimeoutMs: 30_000,
      },
    )
    assert.equal(controller.state().phase, 'idle')
    assert.equal(await waitFor(() => logs.some((line) => line.includes('更新缓存清理失败'))), true)
    const line = logs.find((entry) => entry.includes('更新缓存清理失败')) ?? ''
    assert.match(line, /"operation":"read"/u)
    assert.match(line, /"path":/u)
    assert.match(line, /"code":"(?:EISDIR|EPERM|EACCES)"/u)
    assert.match(line, /"error":/u)
  } finally {
    await rm(dir.root, { recursive: true, force: true })
  }
})

test('G-05 controller journal writes the upstream envelope, actions and failedOperation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-updater-journal-int-'))
  try {
    const fake = new FakeAutoUpdater()
    const controller = createUpdateController(
      { version: '0.1.5', logger: silentLogger },
      {
        app: { isPackaged: false },
        autoUpdater: fake,
        platform: 'win32',
        env: { DSH_DESKTOP_UPDATE_JOURNAL_DIR: dir },
        updateIdleTimeoutMs: 30_000,
      },
    )
    await controller.checkNow()
    fake.emit('update-available', { version: '0.2.0' })
    fake.downloadResult = Promise.reject(new Error('net::ERR_CONNECTION_RESET'))
    await controller.download()
    assert.equal(controller.state().phase, 'error')
    assert.equal(controller.state().failedOperation, 'download')
    const files = (await readdir(dir)).filter((name) => name.endsWith('.jsonl'))
    assert.equal(files.length, 1, 'one per-run journal file')
    const filePath = join(dir, files[0]!)
    assert.equal((await stat(filePath)).mode & 0o777, 0o600)
    const records = (await readFile(filePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    assert.equal(records[0]?.event, 'started')
    assert.equal(records[0]?.schemaVersion, 1)
    assert.ok(records.some((record) => record.event === 'check-requested'))
    assert.ok(records.some((record) => record.event === 'download-requested'))
    const errorRecord = records.find((record) => record.event === 'state' && record.phase === 'error')
    assert.equal(errorRecord?.failedOperation, 'download')
    assert.equal(errorRecord?.errorCode, 'ERR_CONNECTION_RESET')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
