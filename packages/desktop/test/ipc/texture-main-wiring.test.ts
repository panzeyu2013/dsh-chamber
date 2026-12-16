/**
 * Windows Electron shared-texture main-process wiring locks (design 23 §3 / F9).
 *
 * Pins the adaptation of upstream apps/desktop/src/shared-texture wiring:
 *  - electron/shared-texture/wiring.ts owns presenter creation, lifecycle resets,
 *    renderer IPC behind the trusted-sender fence and managed-host child IPC options;
 *  - main.ts calls it at its existing hook points and keeps the presenter creation
 *    before the control plane;
 *  - the renderer's dshChamber.sharedTexture stays absent on Windows so the upstream
 *    shared-texture/frame-forwarding client chain takes over.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { createSharedTextureHostConnectionOptions } from '../../electron/shared-texture/host-connection.ts'

const ROOT = join(import.meta.dirname, '..', '..', '..', '..')
const read = (relative: string): string => readFileSync(join(ROOT, relative), 'utf8')
const main = stripComments(read('packages/desktop/electron/main.ts'))
const wiring = stripComments(read('packages/desktop/electron/shared-texture/wiring.ts'))
const sharedMain = stripComments(read('packages/desktop/electron/shared-texture/main.ts'))
const ingress = stripComments(read('packages/desktop/electron/shared-texture/ingress.ts'))
const environment = stripComments(read('packages/desktop/electron/shared-texture/environment.ts'))
const probe = stripComments(read('packages/desktop/electron/shared-texture/probe.ts'))
const preload = stripComments(read('packages/desktop/electron/preload.cts'))
const shell = stripComments(read('packages/renderer/src/shell.ts'))
const adapter = stripComments(read('packages/renderer/src/shared-texture.ts'))
const design = read('docs/design/desktop/23-windows-support.md')

const section = (text: string, start: string, end: string): string => {
  const from = text.indexOf(start)
  assert.notEqual(from, -1, 'missing source section: ' + start)
  const to = text.indexOf(end, from)
  assert.notEqual(to, -1, 'missing source section end: ' + end)
  return text.slice(from, to)
}

test('main creates the shared-texture runtime before the control plane and wires the addon layout', () => {
  assert.match(main, /import \{ createSharedTextureRuntime, type SharedTextureRuntime \} from '\.\/shared-texture\/wiring\.ts'/)
  assert.match(main, /let sharedTextureRuntime: SharedTextureRuntime \| null = null;/)
  assert.equal((main.match(/sharedTextureRuntime = createSharedTextureRuntime\(\(\) => mainWindow \?\? undefined\);/g) ?? []).length, 1)
  const createAt = main.indexOf('sharedTextureRuntime = createSharedTextureRuntime(')
  const planeAt = main.indexOf('controlPlane = createControlPlane({')
  assert.ok(createAt !== -1 && planeAt !== -1 && createAt < planeAt,
    'the presenter must exist before the control plane can spawn the managed host')
  assert.match(main, /sharedTextureRuntime\?\.attachWindow\(win\);/)
  assert.match(main, /sharedTextureRuntime\?\.registerRendererIpc\(isTrustedSender\);/)
  assert.match(wiring, /import \{ createDesktopSharedTextures, type DesktopSharedTextures \} from '\.\/main\.ts'/)
  assert.match(wiring, /const root = sharedTextureNativeRoot\(\)/)
  assert.match(wiring, /return app\.isPackaged \? join\(process\.resourcesPath, 'app\.asar\.unpacked'\) : app\.getAppPath\(\)/)
  assert.match(sharedMain, /sharedTextureHopAddonPath\(appRoot\)/)
  assert.match(sharedMain, /sharedTextureIngressAddonPath\(appRoot\)/)
  assert.match(sharedMain, /createSharedTextureChannel\(presenter\.request\.bind\(presenter\)\)/)
  // Upstream lib/native/<platform>-<arch> layout (lead ruling; texture-host + packaging-ci aligned).
  assert.match(ingress, /join\(appRoot, 'lib', 'native', `\$\{process\.platform\}-\$\{process\.arch\}`\)/)
  assert.match(ingress, /shared-texture-ingress\.node/)
  assert.match(ingress, /shared-texture-hop\.node/)
  assert.match(ingress, /frame-forwarding\.node/)
  // Upstream Electron environment/probe surface: GPU status, sharedTexture import and the
  // Windows-only offscreen Direct3D 11 texture probe.
  assert.match(environment, /gpuCompositingEnabled: \(\) => app\.getGPUFeatureStatus\(\)\.gpu_compositing\.startsWith\('enabled'\)/)
  assert.match(environment, /sharedTextureApiAvailable: \(\) => typeof sharedTexture\.subtle\.importSharedTexture === 'function'/)
  assert.match(environment, /importSharedTexture: info => sharedTexture\.subtle\.importSharedTexture\(info\)/)
  assert.match(probe, /if \(process\.platform !== 'win32' \|\| signal\.aborted\) return null/)
  assert.match(probe, /await app\.getGPUInfo\('complete'\)/)
  assert.match(probe, /displayType === 'ANGLE_D3D11'/)
  assert.match(probe, /app\.getGPUFeatureStatus\(\)\.gpu_compositing\.startsWith\('enabled'\)/)
  assert.match(probe, /offscreen: \{ useSharedTexture: true \}/)
  assert.match(probe, /texture\.textureInfo\.handle\.ntHandle/)
})

test('managed host wiring: parentIpc + launcher --frame-receiver-path + observeHostSpawn channel attach', () => {
  // Main composes the texture connection options with the local-host recovery observer,
  // preserving the texture channel attach inside the combined observeHostSpawn callback.
  assert.match(main, /const sharedTextureConnection = sharedTextureRuntime\.localConnectionOptions;/)
  assert.match(main, /localConnectionOptions: \{\s*\.\.\.sharedTextureConnection,\s*observeHostSpawn: child => \{\s*sharedTextureConnection\.observeHostSpawn\(child\);\s*localRecovery\.observeHostSpawn\(child\);\s*\},\s*\},/)
  assert.match(wiring, /const hostLauncher = app\.isPackaged\s*\? join\(root, 'dist', 'local-host-launcher\.js'\)\s*: join\(app\.getAppPath\(\), 'local-host-launcher\.ts'\)/)
  assert.match(wiring, /const frameReceiverPath = sharedTextureFrameReceiverPath\(root\)/)
  assert.match(wiring, /import \{ installedDiagnosticHostArgs \} from '\.\.\/\.\.\/installed-diagnostic-host-args\.ts'/)
  const options = section(wiring, 'const localConnectionOptions:', 'let rendererIpcRegistered')
  // Electron is Windows-only: parentIpc, the launcher wrapper, --frame-receiver-path
  // and the shared-texture channel attach are all Windows-only.
  assert.match(options, /createSharedTextureHostConnectionOptions\(\{\s*platform: process\.platform,\s*hostLauncher,\s*frameReceiverPath,\s*wrapLauncher: installedDiagnosticHostArgs,\s*attachHost,\s*\}\)/)
  assert.match(wiring, /import \{ installedDiagnosticHostArgs \} from '\.\.\/\.\.\/installed-diagnostic-host-args\.ts'/)
  const policy = stripComments(read('packages/desktop/electron/shared-texture/host-connection.ts'))
  assert.match(policy, /parentIpc: windows,/)
  assert.match(policy, /installedHostArgs: args => \{\s*if \(!windows\) return args\s*const wrapped = inputs\.wrapLauncher\(inputs\.hostLauncher, args\)\s*return wrapped === args \? args : \[\.\.\.wrapped, '--frame-receiver-path', inputs\.frameReceiverPath\]/)
  assert.match(policy, /observeHostSpawn: child => \{\s*if \(windows\) inputs\.attachHost\(child\)\s*\},/)
  const attach = section(wiring, 'const attachHost = (child: ChildProcess): void => {', 'const localConnectionOptions:')
  assert.match(attach, /textures\.channel\.attach\(child, \{/)
  assert.match(attach, /stopping: \(\) => stopped \|\| child\.exitCode !== null \|\| child\.signalCode !== null/)
  assert.match(attach, /child\.once\('exit', release\)\s*child\.once\('disconnect', release\)/)
  assert.match(attach, /void textures\.dispose\(\)\.catch/)
  assert.match(attach, /cleanup\?\.\(\)/, 'a new spawn tears down the previous host generation')
  // Upstream DesktopHostProcess.fail -> onFailure -> textures.dispose: a broken control
  // channel disposes the presenter and ends this host generation.
  assert.match(attach, /fail: error => \{\s*if \(released\) return\s*console\.error\([\s\S]*?void textures\.dispose\(\)\.catch[\s\S]*?try \{ child\.kill\(\) \} catch/)
})

test('non-Windows localConnectionOptions disable parentIpc and never wrap/attach textures', () => {
  const calls: string[] = []
  const wrapLauncher = (launcher: string, args: readonly string[]): readonly string[] => {
    calls.push('wrap:' + launcher)
    return ['launcher', ...args]
  }
  const attachHost = (): void => { calls.push('attach') }
  const inputs = {
    hostLauncher: '/app/local-host-launcher.ts',
    frameReceiverPath: '/app/lib/native/win32-x64/frame-forwarding.node',
    wrapLauncher,
    attachHost,
  }
  const args = ['installed-cli', '--profile', 'web']
  const child = {} as ChildProcess

  for (const platform of ['darwin', 'freebsd'] as const) {
    const other = createSharedTextureHostConnectionOptions({ ...inputs, platform })
    assert.equal(other.parentIpc, false, platform + ': only Windows enables parentIpc')
    assert.equal(other.installedHostArgs(args), args, platform + ' does not wrap through the Windows launcher')
    other.observeHostSpawn(child)
    assert.deepEqual(calls, [], platform + ' attaches no shared-texture channel and appends no receiver path')
  }

  const win32 = createSharedTextureHostConnectionOptions({ ...inputs, platform: 'win32' })
  assert.equal(win32.parentIpc, true)
  assert.deepEqual(win32.installedHostArgs(args), [
    'launcher', ...args, '--frame-receiver-path', '/app/lib/native/win32-x64/frame-forwarding.node',
  ])
  assert.deepEqual(calls, ['wrap:/app/local-host-launcher.ts'])
  win32.observeHostSpawn(child)
  assert.deepEqual(calls, ['wrap:/app/local-host-launcher.ts', 'attach'])

  // A launcher the resolver could not use leaves argv untouched and adds no receiver path.
  const fallback = createSharedTextureHostConnectionOptions({
    ...inputs, platform: 'win32', wrapLauncher: (_launcher, original) => original,
  })
  assert.equal(fallback.installedHostArgs(args), args)
})

test('renderer texture reports accept only the trusted sender and route to the presenter', () => {
  assert.match(main, /const isTrustedSender = \(event: Parameters<typeof isTrustedIpcSender>\[0\]\): boolean => \{[\s\S]*?isTrustedIpcSender\(event, win\.webContents, rendererOrigin\)/)
  assert.match(main, /const trustedIpc = createTrustedIpc\(\{ isTrustedSender, isQuitting: \(\) => quitRequested \}\);/)
  const register = section(wiring, 'registerRendererIpc(isTrustedSender) {', 'dispose() {')
  assert.match(register, /ipcMain\.on\(SHARED_TEXTURE_CHANNELS\.sharedTextureImported, \(event, id: unknown, result: unknown\) => \{\s*if \(typeof id !== 'number' \|\| !isTrustedSender\(event\)\) return\s*textures\.rendererImported\(id, result\)\s*\}\)/)
  assert.match(register, /ipcMain\.on\(SHARED_TEXTURE_CHANNELS\.sharedTextureReleased, \(event, id: unknown\) => \{\s*if \(typeof id !== 'number' \|\| !isTrustedSender\(event\)\) return\s*textures\.rendererReleased\(id\)\s*\}\)/)
  assert.equal((wiring.match(/ipcMain\.on\(SHARED_TEXTURE_CHANNELS\.sharedTextureImported/g) ?? []).length, 1)
  assert.equal((wiring.match(/ipcMain\.on\(SHARED_TEXTURE_CHANNELS\.sharedTextureReleased/g) ?? []).length, 1)
})

test('window, GPU, host and quit lifecycles reset or dispose the shared textures', () => {
  assert.match(wiring, /app\.on\('child-process-gone', \(_event, details\) => \{[\s\S]*?if \(details\.type !== 'GPU'\) return\s*const reset = textures\.reset\(\{ gpuProcessGone: true \}\)\s*void reset\.catch/)
  const attachWindow = section(wiring, 'attachWindow(win) {', 'registerRendererIpc(isTrustedSender) {')
  assert.match(attachWindow, /win\.webContents\.on\('did-navigate', \(\) => \{\s*void textures\.reset\(\)/)
  assert.match(attachWindow, /win\.webContents\.on\('render-process-gone', \(\) => \{\s*void textures\.reset\(\)/)
  assert.match(attachWindow, /win\.on\('closed', \(\) => \{\s*void textures\.reset\(\)/)
  const cleanup = section(main, 'function runQuitCleanupChain(): Promise<void> {', 'const pending = quitCleanupPromise;')
  assert.match(cleanup, /const sharedTextures = sharedTextureRuntime;\s*sharedTextureRuntime = null;/)
  assert.match(cleanup, /sharedTextures === null \? Promise\.resolve\(\) : sharedTextures\.dispose\(\),/)
  assert.match(wiring, /dispose\(\) \{\s*cleanup\?\.\(\)\s*cleanup = null\s*return textures\.dispose\(\)\.catch/)
})

test('Windows Electron renderer path: no dshChamber.sharedTexture, local upstream chain enabled and remote preview chain disabled', () => {
  // Without the Swift bridge the Windows adapter only activates when the Electron carrier exposes
  // dshDesktop.textures; the local instance keeps the upstream chain, while remote instances fail closed.
  assert.match(shell, /adaptPlugin:\s*texturePluginAdapter\(\s*instanceId,\s*typeof window === 'undefined' \? undefined : window\.dshChamber\?\.sharedTexture,\s*\) \?\? windowsTexturePluginAdapter\(instanceId\)/)
  assert.match(adapter, /export function texturePluginAdapter\(instanceId: string, bridge\?: TextureBridge\) \{\s*if \(!bridge\) return undefined/)
  assert.match(adapter, /export function windowsTexturePluginAdapter\(instanceId: string\) \{\s*if \(instanceId === 'local' \|\| !hasDesktopTextures\(\)\) return undefined/)
  assert.match(adapter, /name === SHARED_TEXTURE_PLUGIN \|\| name === FRAME_FORWARDING_PLUGIN \|\| name === APP_CAST_PLUGIN/)
  assert.match(adapter, /if \(name === CUA_PLUGIN\) return adaptCuaWithoutPreview\(module\)/)
  // preload dshChamber both branches omit sharedTexture; dshDesktop.textures is exposed instead.
  const chamberBlocks = [...preload.matchAll(/contextBridge\.exposeInMainWorld\('dshChamber', \{([\s\S]*?)\n    \}\);/g)]
  assert.equal(chamberBlocks.length, 2)
  for (const block of chamberBlocks) assert.equal(/\bsharedTexture\b/.test(block[1]), false)
  assert.match(preload, /textures: createSharedTextureClientExport\(ipcRenderer\),/)
  // Upstream web-app patch carries the shared-texture client plugin; cua.patch carries the
  // frame-forwarding/app-cast rows (both cuaEnabled-gated, so Computer Use off = honest absence).
  const webPatch = read('vendor/harness-checkout/packages/bundle/web-app/cordis.patch.yml')
  assert.match(webPatch, /id: shared-texture\s*\n\s*name: '@deepseek-ai\/dsh-shared-texture'/)
  const cuaPatch = read('vendor/harness-checkout/packages/bundle/web-app/cua.patch.yml')
  assert.match(cuaPatch, /id: frame-forwarding\s*\n\s*name: '@deepseek-ai\/dsh-frame-forwarding'/)
  assert.match(cuaPatch, /id: app-cast\s*\n\s*name: '@deepseek-ai\/dsh-app-cast'/)
  // Design contract for the Windows path (lead referenced this section).
  assert.match(design, /dshDesktop\.textures/)
  assert.match(design, /Windows Electron 不暴露该桥/)
})
