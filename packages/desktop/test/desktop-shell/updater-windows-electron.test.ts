/**
 * updater-windows-electron.test.ts — Windows Electron update chain (design 11, design 23,
 * electron-updater 6.8.9 + NSIS). Pure Node: injected fake updater and temp cache dirs,
 * so the real Windows installer / Authenticode / SmartScreen behavior stays NOT RUN
 * until a Windows runner exercises it.
 *
 * Pins:
 *  1. packaged Windows feed setup: stable reads the baked GitHub app-update.yml
 *     (autoDownload=false, autoInstallOnAppQuit=true, no prerelease, no downgrade);
 *  2. sealed beta: allowPrerelease + channel=beta, every check switches to the exact-tag
 *     GenericProvider beta feed (beta.yml), re-asserting allowDowngrade=false after
 *     electron-updater 6.8.9's channel setter resets it;
 *  3. NSIS restart: quitAndInstall(true, true) = silent /S + --force-run, the host
 *     close-to-tray exemption arms before the call, and the native
 *     before-quit-for-update bridge fires on Windows too;
 *  4. Windows cache layout and stale-installer cleanup (LOCALAPPDATA, target-platform
 *     separators, NSIS 'Setup X.Y.Z.exe' pending names);
 *  5. the package build invariants this feed relies on: NSIS target, GitHub publish
 *     provider (stable latest.yml), beta publish channel, no blockmap.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cachedUpdateVersion,
  cleanupStaleUpdateCache,
  createUpdateController,
  resolveUpdaterCacheDir,
  updaterCacheRoot,
} from '../../updater.ts'
import { FakeAutoUpdater, makeController, silentLogger } from '../support/updater-harness.ts'

const pkgDir = join(import.meta.dirname, '..', '..')

test('Windows packaged stable: baked GitHub app-update.yml; NSIS asks for no download, no prerelease, no downgrade', async () => {
  const { fake, controller } = makeController({
    version: '0.4.7',
    deps: { app: { isPackaged: true }, packagedUpdateSource: true },
  })
  const state = controller.state()
  assert.equal(state.channel, 'stable')
  assert.equal(state.installBlockedReason, null, 'win32 has no install-shape block')
  assert.equal(fake.autoDownload, false, 'a check never downloads: the user「更新」click is required')
  assert.equal(fake.autoInstallOnAppQuit, true, 'a downloaded NSIS update installs silently on quit')
  assert.equal(fake.allowPrerelease, false, 'stable must never resolve a prerelease')
  assert.equal(fake.allowDowngrade, false, 'no silent downgrade')
  assert.equal(fake.channel, null, 'stable keeps the default latest.yml channel')
  assert.equal(fake.forceDevUpdateConfig, false, 'packaged app uses app-update.yml, not dev-app-update.yml')
  assert.equal(fake.feedUrl, null, 'packaged stable does not override the baked GitHub feed')
  await controller.checkNow()
  assert.equal(fake.checkCalls, 1)
  assert.equal(fake.feedUrl, null, 'a stable check never switches to the beta Generic feed')
  assert.equal(fake.channel, null)
})

test('Windows packaged beta (build seal): beta.yml via exact-tag Generic feed; channel assignment keeps allowDowngrade=false', async () => {
  const betaFeed = 'https://github.com/panzeyu2013/dsh-chamber/releases/download/v0.4.8-beta.1/'
  let resolutions = 0
  const { fake, controller } = makeController({
    version: '0.4.7',
    sealedChannel: 'beta',
    deps: {
      app: { isPackaged: true },
      packagedUpdateSource: true,
      resolveBetaFeed: async () => {
        resolutions += 1
        return betaFeed
      },
    },
  })
  assert.equal(controller.state().channel, 'beta', 'the build seal makes a stable-numbered artifact beta')
  assert.equal(fake.channel, 'beta')
  assert.equal(fake.allowPrerelease, true, 'beta needs allowPrerelease')
  assert.equal(fake.allowDowngrade, false, 'controller re-asserts allowDowngrade=false after setting channel')
  assert.equal(fake.forceDevUpdateConfig, false)
  assert.equal(fake.feedUrl, null, 'the feed override happens per check, not at construction')
  await controller.checkNow()
  assert.equal(resolutions, 1)
  assert.equal(fake.checkCalls, 1)
  assert.deepEqual(fake.feedUrl, { provider: 'generic', url: betaFeed, channel: 'beta' })
  assert.equal(fake.channel, 'beta')
  assert.equal(fake.allowDowngrade, false, 'electron-updater 6.8.9 resets allowDowngrade in the channel setter; re-asserted after it')
  assert.equal(fake.allowPrerelease, true)
  assert.ok(!String((fake.feedUrl as { url?: string }).url).includes('/latest'), 'exact-tag base must never contain a latest path')
})

test('Windows dev app: GitHub dev feed is forced; win32 stays installable-shaped (no block)', async () => {
  const { fake, controller } = makeController({ deps: { app: { isPackaged: false } } })
  assert.equal(controller.state().installBlockedReason, null)
  assert.equal(fake.forceDevUpdateConfig, true)
  assert.deepEqual(fake.feedUrl, { provider: 'github', owner: 'panzeyu2013', repo: 'dsh-chamber' })
  assert.equal(fake.autoInstallOnAppQuit, true)
})

test('Windows NSIS restart: quitAndInstall(true, true) with close-order arming and the native before-quit-for-update bridge', async () => {
  const fake = new FakeAutoUpdater()
  const native = new EventEmitter()
  const order: string[] = []
  const controller = createUpdateController(
    {
      version: '0.4.7',
      logger: silentLogger,
      onQuitAndInstallArmed: () => order.push('armed'),
      onNativeUpdaterQuitting: () => order.push('native-quitting'),
    },
    {
      app: { isPackaged: true },
      autoUpdater: fake,
      platform: 'win32',
      nativeAutoUpdater: native,
      restartWatchdogMs: 60_000,
    },
  )
  fake.emit('update-available', { version: '0.4.8' })
  fake.emit('update-downloaded', { version: '0.4.8' })
  assert.equal(controller.state().phase, 'downloaded')
  const revision = controller.state().revision
  assert.deepEqual(await controller.restartAndInstall(revision), { ok: true })
  assert.deepEqual(fake.quitAndInstallArgs, [[true, true]],
    'silent NSIS install (/S) + forced relaunch (--force-run)')
  assert.deepEqual(order, ['armed'], 'host arms its close-to-tray exemption immediately before quitAndInstall')
  native.emit('before-quit-for-update')
  assert.deepEqual(order, ['armed', 'native-quitting'],
    'BaseUpdater emits before-quit-for-update on win32 too; the host re-arms/takes over on it')
  assert.equal(controller.state().phase, 'installing', 'armed Windows NSIS restart stays installing until exit')
  assert.deepEqual(await controller.restartAndInstall(), { ok: false, error: 'restart already in progress' })
})

test('Windows cache layout: LOCALAPPDATA root and target-platform separators resolve app-update.yml', async () => {
  assert.equal(
    updaterCacheRoot({ LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' }, 'C:\\Users\\t'),
    'C:\\Users\\t\\AppData\\Local',
  )
  assert.equal(updaterCacheRoot({}, 'C:\\Users\\t'), 'C:\\Users\\t\\AppData\\Local')
  // A realistic app-update.yml carries more than the cache scalar (publisherName is a
  // YAML list); the flat scalar scan must still pick updaterCacheDirName.
  const yml = [
    'owner: panzeyu2013',
    'repo: dsh-chamber',
    'provider: github',
    "updaterCacheDirName: '@dsh-chamberdesktop-updater'",
    'publisherName:',
    '  - CN=Example Publisher, O=Example, C=CN',
    '',
  ].join('\n')
  let readPath = ''
  const cacheDir = await resolveUpdaterCacheDir({
    isPackaged: true,
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' },
    home: 'C:\\Users\\t',
    resourcesPath: 'C:\\Users\\t\\AppData\\Local\\Programs\\dsh-chamber-electron\\resources',
    readFile: async (path) => {
      readPath = path
      return yml
    },
  })
  assert.equal(readPath, 'C:\\Users\\t\\AppData\\Local\\Programs\\dsh-chamber-electron\\resources\\app-update.yml')
  assert.equal(cacheDir, 'C:\\Users\\t\\AppData\\Local\\@dsh-chamberdesktop-updater')
})

test('Windows NSIS pending installer cleanup removes only stale pending versions', async () => {
  assert.equal(cachedUpdateVersion('dsh-chamber-electron Setup 0.4.7.exe'), '0.4.7')
  assert.equal(cachedUpdateVersion('dsh-chamber-electron Setup 0.4.7-beta.2.exe'), '0.4.7-beta.2')
  assert.equal(cachedUpdateVersion('dsh-chamber-electron-0.4.7.exe'), '0.4.7')

  async function pendingFile(fileName: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'dsh-updater-win-cache-'))
    const cacheDir = join(root, 'dsh-chamberdesktop-updater')
    await mkdir(join(cacheDir, 'pending'), { recursive: true })
    await writeFile(join(cacheDir, 'pending', 'update-info.json'),
      JSON.stringify({ fileName, sha512: 'abc', isAdminRightsRequired: false }), 'utf8')
    return cacheDir
  }

  for (const [name, pendingName, running, removed] of [
    ['installed-stable', 'dsh-chamber-electron Setup 0.4.7.exe', '0.4.7', true],
    ['older-stable', 'dsh-chamber-electron Setup 0.4.6.exe', '0.4.7', true],
    ['beta-superseded-by-stable', 'dsh-chamber-electron Setup 0.4.7-beta.2.exe', '0.4.7', true],
    ['newer-stable', 'dsh-chamber-electron Setup 0.4.8.exe', '0.4.7', false],
    ['newer-beta', 'dsh-chamber-electron Setup 0.4.7-beta.2.exe', '0.4.7-beta.1', false],
    ['stable-over-running-beta', 'dsh-chamber-electron Setup 0.4.8.exe', '0.4.8-beta.1', false],
  ] as const) {
    const cacheDir = await pendingFile(pendingName)
    try {
      assert.equal(await cleanupStaleUpdateCache(cacheDir, running), removed, name)
    } finally {
      await rm(join(cacheDir, '..'), { recursive: true, force: true })
    }
  }
})

test('Windows feed invariants: NSIS target, GitHub stable feed, beta channel publish, no blockmap', async () => {
  const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    build: {
      win: { target: string[] }
      nsis: { differentialPackage?: boolean }
      publish: { provider?: string; owner?: string; repo?: string; channel?: string }[]
    }
  }
  assert.ok(manifest.build.win.target.includes('nsis'))
  assert.equal(manifest.build.nsis.differentialPackage, false,
    'no blockmap: electron-updater always downloads the full installer (design 11 §5)')
  assert.equal(manifest.build.publish[0]?.provider, 'github')
  assert.equal(manifest.build.publish[0]?.owner, 'panzeyu2013')
  assert.equal(manifest.build.publish[0]?.repo, 'dsh-chamber')
  assert.equal(manifest.build.publish[0]?.channel, undefined,
    'stable publishes latest.yml; only the beta config selects the beta channel')
  const betaYml = readFileSync(join(pkgDir, 'electron-builder.beta.yml'), 'utf8')
  assert.match(betaYml, /channel: beta/, 'beta publish config feeds beta.yml')
})
