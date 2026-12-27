/**
 * desktop-carrier-surface.test.ts — dshDesktop 载体（官方桌面面）锁步。
 *
 * 为什么不是 ipc-surface-mirror.test.ts 的一部分：那个测试锁的是 **A 桥**
 * （dshChamber <-> Swift sidecar，IPC_CHANNELS / bridge-manifest.json）；本文件
 * 锁的是官方 desktop preload 的 **dshDesktop** 面（apps/desktop/src/ipc.ts
 * DESKTOP_IPC 子集），它不进 A 桥 manifest，也不得与 IPC_CHANNELS 重叠——
 * 否则 Swift 白名单/生成物会被无关通道污染。
 *
 * 断言链:
 *  ① preload 的字面量表 == main 侧 DESKTOP_SHORTCUTS_CHANNELS（单源锁步）；
 *  ② preload 用常量调用 invoke/on；main.ts 用常量 handle；bridge 用常量推送；
 *  ③ dshDesktop 共享键与 Swift 文件动作表面；
 *  ④ 两 flavor 都写 dataset.platform（desktop 判定 + keyboard 必需性的触发点）；
 *  ⑤ Swift shim 的 dshDesktop：keyboard.subscribe 的 DOM 源、shortcuts 适配器、
 *     documentStart 暴露；
 *  ⑥ 通道域与 IPC_CHANNELS 零交集（A 桥 manifest 不承载 dshDesktop）；
 *  ⑦ INFO 的 deviceInfo 描述保持上游 name=value 格式（值不带字段分隔符）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { readSource } from '../support/source-text.ts'
import { DESKTOP_SHORTCUTS_CHANNELS } from '../../shortcuts-bridge.ts'
import { IPC_CHANNELS } from '../../ipc-events.ts'
import { SHARED_TEXTURE_CHANNELS } from '../../electron/shared-texture/channels.ts'
import { WINDOWS_UI_CHANNELS } from '../../electron/windows-ui-channels.ts'
import { DESKTOP_FILE_CHANNELS } from '../../file-transfer-channels.ts'

const ROOT = join(import.meta.dirname, '..', '..', '..', '..')
const preload = readSource(join(ROOT, 'packages', 'desktop', 'electron', 'preload.cts'))
const main = readSource(join(ROOT, 'packages', 'desktop', 'electron', 'main.ts'))
const windowSource = readSource(join(ROOT, 'packages', 'desktop', 'electron', 'main-window.ts'))
const menuSource = readSource(join(ROOT, 'packages', 'desktop', 'electron', 'windows-menu.ts'))
const transfers = readSource(join(ROOT, 'packages', 'desktop', 'electron', 'file-transfers.ts'))
const textureWiring = readSource(join(ROOT, 'packages', 'desktop', 'electron', 'shared-texture', 'wiring.ts'))
const bridge = readSource(join(ROOT, 'packages', 'desktop', 'shortcuts-bridge.ts'))
const shim = readSource(join(ROOT, 'macos', 'Sources', 'DSHChamber', 'Resources', 'bridge-shim.js'))

function preloadLiteralTable(name: string): Record<string, string> {
  const block = preload.match(new RegExp('const ' + name + ' = \\{([\\s\\S]*?)\\n\\} as const'))
  assert.ok(block !== null, 'preload.cts 应声明 ' + name + ' 字面量表')
  const table: Record<string, string> = {}
  for (const line of block[1].split('\n')) {
    const row = /^ {2}([a-zA-Z_]+): '([^']+)',$/.exec(line)
    if (row !== null) table[row[1]] = row[2]
  }
  return table
}

test('dshDesktop.updates projection carries version for checking/available (upstream presentDesktopUpdate)', () => {
  assert.match(preload, /case 'checking':\s+return withVersion\('checking'\)/)
  assert.match(preload, /case 'available':\s+return withVersion\('available'\)/)
  assert.match(preload, /const version = state\?\.latestVersion \?\? undefined/)
})

function loadUpdateProjection(): (state: unknown) => {
  phase: string
  version?: string
  percent?: number
  failure?: string
} {
  const start = preload.indexOf('let upstreamActiveOperation')
  const end = preload.indexOf('export interface DesktopUpdatesApi', start)
  assert.ok(start >= 0 && end > start, 'preload.cts must keep the update presentation block')
  const source = stripTypeScriptTypes(preload.slice(start, end), { mode: 'strip' }).replace(/\bexport\s+/g, '')
  return new Function(source + '\nreturn toUpstreamUpdatePresentation;')() as (state: unknown) => {
    phase: string
    version?: string
    percent?: number
    failure?: string
  }
}

test('dshDesktop.updates first status() identifies a late failure via failedOperation and prefers failureKind', () => {
  // A fresh page can miss the push that failed; its first status() must still name
  // the failed operation (failedOperation), not the check fallback.
  const first = loadUpdateProjection()
  assert.deepEqual(first({ phase: 'error', latestVersion: '1.2.3', failedOperation: 'download' }), {
    phase: 'error',
    version: '1.2.3',
    failure: 'download',
  })
  assert.deepEqual(first({ phase: 'error', latestVersion: '1.2.3', failureKind: 'check-network', failedOperation: 'download' }), {
    phase: 'error',
    version: '1.2.3',
    failure: 'check-network',
  })
  assert.deepEqual(first({ phase: 'error', latestVersion: '1.2.3', failedOperation: 'install' }), {
    phase: 'error',
    version: '1.2.3',
    failure: 'install',
  })
  // Legacy state with neither classified field keeps the observed-operation fallback.
  const legacy = loadUpdateProjection()
  assert.deepEqual(legacy({ phase: 'error', latestVersion: '1.2.3' }), {
    phase: 'error',
    version: '1.2.3',
    failure: 'check',
  })
  legacy({ phase: 'checking', latestVersion: '1.2.3' })
  legacy({ phase: 'downloading', latestVersion: '1.2.3', downloadPercent: 41.9 })
  assert.deepEqual(legacy({ phase: 'error', latestVersion: '1.2.3' }), {
    phase: 'error',
    version: '1.2.3',
    failure: 'download',
  })
  assert.deepEqual(legacy({ phase: 'downloading', latestVersion: '1.2.3', downloadPercent: null }), {
    phase: 'downloading',
    version: '1.2.3',
  })
})

test('① preload 通道字面量 == main 侧单源（无缺无多）', () => {
  assert.deepEqual(preloadLiteralTable('DESKTOP_SHORTCUTS_CHANNELS'), { ...DESKTOP_SHORTCUTS_CHANNELS })
  assert.deepEqual(preloadLiteralTable('DESKTOP_SHARED_TEXTURE_CHANNELS'), { ...SHARED_TEXTURE_CHANNELS })
  // Windows caption/menu/locale: Electron-internal channels (upstream DESKTOP_IPC
  // subset), mirrored inline in the self-contained preload and pinned to main's
  // windows-ui-channels.ts single source.
  assert.deepEqual(preloadLiteralTable('DESKTOP_WINDOWS_CHANNELS'), {
    APPEARANCE: WINDOWS_UI_CHANNELS.windowsAppearance,
    MENU: WINDOWS_UI_CHANNELS.windowsMenu,
    LOCALE_CHANGED: WINDOWS_UI_CHANNELS.localeChanged,
  })
  // Desktop file actions/drag: Electron-internal channels (upstream preload-app.ts),
  // mirrored inline in the self-contained preload and pinned to file-transfer-channels.ts.
  assert.deepEqual(preloadLiteralTable('DESKTOP_FILE_CHANNELS'), { ...DESKTOP_FILE_CHANNELS })
})

test('② preload 用常量 invoke/on；main 用常量 handle；bridge 用常量推送', () => {
  for (const key of ['GET', 'EDIT', 'RECORDING', 'CLOSE_WINDOW']) {
    assert.ok(preload.includes(`ipcRenderer.invoke(DESKTOP_SHORTCUTS_CHANNELS.${key}`),
      `preload.cts 应以常量 invoke ${key}`)
    assert.match(main, new RegExp(String.raw`ipcMain\.handle\(\s*DESKTOP_SHORTCUTS_CHANNELS\.${key}\b`),
      `main.ts 应以常量 handle ${key}`)
  }
  assert.ok(preload.includes('ipcRenderer.on(DESKTOP_SHORTCUTS_CHANNELS.CHANGED'),
    'preload.cts 应订阅 CHANGED 推送')
  assert.ok(bridge.includes('this.send(DESKTOP_SHORTCUTS_CHANNELS.CHANGED, snapshot)'),
    'shortcuts-bridge.ts 的 publish 应推送 CHANGED')
  assert.ok(windowSource.includes('win.webContents.send(DESKTOP_SHORTCUTS_CHANNELS.INPUT'),
    'windowSource.ts 的 before-input-event 应推送 INPUT')
  assert.equal((preload.match(/textures: createSharedTextureClientExport\(ipcRenderer\),/g) ?? []).length, 1,
    'preload.cts 应把 createSharedTextureClientExport 接到 dshDesktop.textures')
  for (const key of ['sharedTexture', 'sharedTextureImported', 'sharedTextureReleased']) {
    assert.ok(preload.includes('DESKTOP_SHARED_TEXTURE_CHANNELS.' + key),
      'preload.cts 应以共享纹理常量引用 ' + key)
  }
  for (const key of ['sharedTextureImported', 'sharedTextureReleased']) {
    assert.ok(textureWiring.includes('ipcMain.on(SHARED_TEXTURE_CHANNELS.' + key),
      'electron/shared-texture/wiring.ts 应以常量注册 ' + key)
  }
  for (const key of ['fileSave', 'fileReveal', 'clipboardImageRead', 'fileDragPrepare', 'fileDragCancel', 'fileDragStart', 'fileDragRelease']) {
    assert.ok(preload.includes('DESKTOP_FILE_CHANNELS.' + key),
      'preload.cts 应以常量引用 fileActions/fileDrag 通道 ' + key)
  }
  // Chamber compatibility extension: dshDesktop.fileActions.reveal(path) (Swift shim
  // has the same member; upstream fileActions does not) sends the path string on the
  // private fileReveal channel and the renderer type mirror keeps it optional.
  assert.ok(
    preload.includes('reveal: (path: string) => ipcRenderer.invoke(DESKTOP_FILE_CHANNELS.fileReveal, path)'),
    'preload.cts must expose dshDesktop.fileActions.reveal(path) over DESKTOP_FILE_CHANNELS.fileReveal',
  )
  assert.match(shim, /reveal: artifactTransfer\.reveal/, 'Swift shim keeps its desktopFileActions.reveal')
  assert.ok(
    /ipcMain\.handle\(\s*DESKTOP_FILE_CHANNELS\.fileReveal,\s*trustedIpc\(/.test(transfers),
    'file-transfers.ts must register fileReveal through the shared channel table + trustedIpc fence',
  )
  // Windows caption UI channels: main registers with the shared constants and preload
  // talks through its inline mirror (both pinned to WINDOWS_UI_CHANNELS above).
  for (const call of [
    'ipcRenderer.invoke(DESKTOP_WINDOWS_CHANNELS.MENU',
    'ipcRenderer.send(DESKTOP_WINDOWS_CHANNELS.APPEARANCE',
    'ipcRenderer.send(DESKTOP_WINDOWS_CHANNELS.LOCALE_CHANGED',
  ]) {
    assert.ok(preload.includes(call), `preload.cts must use ${call}`)
  }
  assert.match(menuSource, /ipcMain\.handle\(\s*WINDOWS_UI_CHANNELS\.windowsMenu\b/,
    'menuSource.ts must register the caption menu with WINDOWS_UI_CHANNELS.windowsMenu')
  assert.match(menuSource, /ipcMain\.on\(\s*WINDOWS_UI_CHANNELS\.windowsAppearance\b/,
    'menuSource.ts must listen on WINDOWS_UI_CHANNELS.windowsAppearance')
  assert.match(menuSource, /ipcMain\.on\(\s*WINDOWS_UI_CHANNELS\.localeChanged\b/,
    'menuSource.ts must listen on WINDOWS_UI_CHANNELS.localeChanged')
})

test('③ dshDesktop 共享键与 Swift 文件动作表面', () => {
  const carrier = preload.match(/exposeInMainWorld\('dshDesktop', \{([\s\S]*?)\n  \}\);?$/m)
  assert.ok(carrier !== null, 'preload.cts 应 exposeInMainWorld dshDesktop')
  const keys = new Set<string>()
  for (const line of carrier[1].split('\n')) {
    const row = /^ {4}([a-zA-Z_$][a-zA-Z0-9_$]*):/.exec(line)
    if (row !== null) keys.add(row[1])
  }
  // Electron dshDesktop carries the upstream product keys (fileActions/fileDrag) plus
  // the Electron-only Windows textures bridge; the Swift shim carries fileActions/fileDrag
  // through artifactTransfer and omits textures (design 23 §3/§5.10).
  assert.deepEqual([...keys].sort(), ['deviceInfo', 'fileActions', 'fileDrag', 'keyboard', 'protocolVersion', 'shortcuts', 'textures', 'updates'])
  const shimCarrier = shim.match(/var dshDesktopApi = \{([\s\S]*?)\n  \}/)
  assert.ok(shimCarrier !== null, 'bridge-shim.js 应声明 dshDesktopApi')
  const shimKeys = new Set<string>()
  for (const line of shimCarrier[1].split('\n')) {
    const row = /^ {4}([a-zA-Z_$][a-zA-Z0-9_$]*):/.exec(line)
    if (row !== null) shimKeys.add(row[1])
  }
  assert.deepEqual([...shimKeys].sort(), ['deviceInfo', 'fileActions', 'fileDrag', 'keyboard', 'protocolVersion', 'shortcuts', 'updates'])
})

test('⑨ dshDesktop.fileActions.reveal type mirror + preload/shim member parity', () => {
  const rendererTypes = readSource(join(ROOT, 'packages', 'renderer', 'src', 'global.d.ts'))
  assert.match(rendererTypes, /reveal\?\(this: void, path: string\): Promise<void>/,
    'renderer DesktopFileActions must mirror the optional reveal(path) extension')
  assert.match(preload, /reveal: \(path: string\) => ipcRenderer\.invoke\(DESKTOP_FILE_CHANNELS\.fileReveal, path\)/)
  assert.match(shim, /reveal: artifactTransfer\.reveal/)
})

test('④ 两 flavor 都写 documentElement.dataset.platform', () => {
  assert.ok(preload.includes('document.documentElement.dataset.platform = process.platform'),
    'preload.cts 的 markDocumentPlatform 必须写平台标记')
  assert.ok(shim.includes('document.documentElement.dataset.platform = platform'),
    'bridge-shim.js 的 markDocumentPlatform 必须写平台标记')
})

test('⑤ Swift shim：DOM 键事件源 + 真 shortcuts 适配器 + documentStart 暴露', () => {
  assert.ok(shim.includes("window.addEventListener('keydown', desktopKeyDown, true)"),
    'shim 键盘桥必须以主文档 keydown(capture) 为事件源')
  assert.ok(shim.includes("window.addEventListener('keyup', desktopKeyUp, true)"),
    'shim 键盘桥必须以 keyup 维护 chord 状态')
  assert.ok(shim.includes('revision: shortcutsRevision'),
    'shim 投递的 input 必须带 shortcuts 适配器持有的 revision')
  assert.ok(shim.includes('defineWindowGlobal(\'dshDesktop\', dshDesktopApi)'),
    'shim 必须在 documentStart 暴露 dshDesktop（不依赖 info 水化）')
  assert.ok(shim.includes("invoke('dsh-chamber:settings-set', { patch: { shortcutsDocument:"),
    'shim 的 shortcuts.edit 必须通过设置桥持久化')
})

test('⑦ INFO 的 deviceInfo 描述保持上游 name=value 格式', () => {
  const settings = readSource(join(ROOT, 'packages', 'desktop', 'shell-ipc-settings.ts'))
  // Electron-only `process.getSystemVersion` first, then the kernel release: the
  // plain-Node sidecar flavor must NOT use os.version() (it carries "; ", which
  // would fabricate extra fields for whoever parses the description).
  assert.ok(!settings.includes('version as osVersion'), 'os.version() must not feed the field list')
  assert.ok(settings.includes('release as osRelease'), 'the plain-Node fallback is the kernel release')
  assert.ok(/replace\(\/\[;\\r\\n\]\+\/g/.test(settings),
    'collected field values must be stripped of the separator before joining')
  assert.ok(settings.includes("fields.join('; ')"), 'the description keeps the upstream join')
})

test('⑥ dshDesktop 通道域与 A 桥 IPC_CHANNELS 零交集', () => {
  const aBridge = new Set<string>(Object.values(IPC_CHANNELS))
  for (const channel of [
    ...Object.values(DESKTOP_SHORTCUTS_CHANNELS),
    ...Object.values(SHARED_TEXTURE_CHANNELS),
    ...Object.values(WINDOWS_UI_CHANNELS),
    ...Object.values(DESKTOP_FILE_CHANNELS),
  ]) {
    assert.equal(aBridge.has(channel), false, `dshDesktop 通道 ${channel} 不得进入 A 桥 manifest`)
  }
})

function loadExposeHostPaths(webUtils: unknown, painted: string | (() => string | null)) {
  const readPainted = typeof painted === 'function' ? painted : () => painted
  const start = preload.indexOf('function exposeHostPaths(): void {')
  assert.notEqual(start, -1, 'preload.cts must declare exposeHostPaths')
  // Brace-balanced slice: a signature or formatting change must not silently move the end.
  let depth = 0
  let end = -1
  for (let index = preload.indexOf('{', start); index < preload.length; index += 1) {
    const char = preload[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) { end = index; break }
    }
  }
  assert.notEqual(end, -1, 'exposeHostPaths must close with balanced braces')
  const js = preload
    .slice(start, end + 1)
    .replace('function exposeHostPaths(): void {', 'function exposeHostPaths() {')
    .replace('(file: File): string =>', '(file) =>')
  const exposed: Array<{ name: string; api: { pathFor(file: unknown): string } }> = []
  const contextBridge = {
    exposeInMainWorld: (name: string, api: { pathFor(file: unknown): string }) => { exposed.push({ name, api }) },
  }
  const documentStub = {
    documentElement: { getAttribute: (name: string) => (name === 'data-chamber-painted-source' ? readPainted() : null) },
  }
  const factory = new Function('webUtils', 'contextBridge', 'document', js + '\nreturn exposeHostPaths')
  factory(webUtils, contextBridge, documentStub)()
  return exposed
}

test('⑧ exposeHostPaths honours the painted scope and degrades without webUtils', () => {
  assert.equal(loadExposeHostPaths(undefined, 'local').length, 0, 'no webUtils = no global (browser branch)')
  const remote = loadExposeHostPaths({ getPathForFile: () => '/x' }, 'gateway-alpha')
  assert.equal(remote.length, 1, 'a usable webUtils exposes the global once')
  assert.equal(remote[0].name, '__DSH_HOST_PATHS__')
  assert.equal(remote[0].api.pathFor({ name: 'a' }), '', 'a non-local painted source never resolves')
  const local = loadExposeHostPaths({ getPathForFile: () => '/host/a.txt' }, 'local')
  assert.equal(local[0].api.pathFor({}), '/host/a.txt')
  const throwing = loadExposeHostPaths({ getPathForFile: () => { throw new Error('nope') } }, 'local')
  assert.equal(throwing[0].api.pathFor({}), '', 'a throwing webUtils degrades to upload')

  // The gate is read per call, not snapshotted at expose time: flip the attribute on an
  // already-exposed API and the next pathFor must follow.
  const state: { painted: string | null } = { painted: 'local' }
  const live = loadExposeHostPaths({ getPathForFile: () => '/host/live.txt' }, () => state.painted)
  assert.equal(live[0].api.pathFor({}), '/host/live.txt')
  state.painted = 'gateway-alpha'
  assert.equal(live[0].api.pathFor({}), '', 'the painted source is re-read on every call')
})

// Payload key sets are shared by the renderer's TextureBridge writer and the
// Swift native SharedTextureHost parser. Each side has its own unit tests, but
// without this cross-language lock a rename on one side can leave both green
// while the native preview silently rejects every placement.
function memberKeys(body: string): string[] {
  return [...body.matchAll(/([A-Za-z_$][\w$]*)\??\s*:/g)].map(match => match[1])
}

function sortedKeys(values: readonly string[]): string[] {
  return [...new Set(values)].sort()
}

function swiftFieldKeys(source: string): string[] {
  return [...source.matchAll(/fields\[\s*"([^"]+)"\s*\]/g)].map(match => match[1])
}

test('⑩ sharedTexture payload keys match Swift SharedTextureHost for every operation', () => {
  const rendererTypes = readSource(join(ROOT, 'packages/renderer/src/global.d.ts'))
  const rendererSharedTexture = readSource(join(ROOT, 'packages/renderer/src/shared-texture.ts'))

  // Renderer send sites: literal keys plus the spread of TexturePosition.
  assert.match(rendererSharedTexture,
    /bridge\.frame\(\{\s*source:\s*'local',\s*op:\s*'available'\s*\}\)/,
    'available send site must carry only source/op')
  assert.match(rendererSharedTexture,
    /bridge\.frame\(\{\s*source:\s*'local',\s*op:\s*'drop',\s*rx,\s*lease\s*\}\)/,
    'drop send site must carry source/op/rx/lease')
  assert.match(rendererSharedTexture,
    /bridge\.frame\(\{\s*source:\s*'local',\s*op:\s*'place',\s*rx,\s*lease,\s*version,\s*\.\.\.current\s*\}\)/,
    'place send site must carry source/op/rx/lease/version and spread TexturePosition')

  assert.match(rendererSharedTexture,
    /bridge\.frame\(\{\s*source:\s*'local',\s*op:\s*'pointer',\s*rx,\s*lease,\s*version,\s*value:\s*sent\s*\}\)/,
    'pointer updates carry the panel lease and the placement version')

  const position = /export type TexturePosition = \{([\s\S]*?)\}/.exec(rendererTypes)
  assert.ok(position !== null, 'global.d.ts must declare TexturePosition')
  const positionKeys = sortedKeys(memberKeys(position[1]))
  assert.deepEqual(positionKeys, ['controls', 'depth', 'frame', 'radius', 'visible'])

  const updateStart = rendererTypes.indexOf('type TextureUpdate =')
  const updateEnd = rendererTypes.indexOf('export interface TextureBridge', updateStart)
  assert.ok(updateStart >= 0 && updateEnd > updateStart, 'global.d.ts must keep TextureUpdate before TextureBridge')
  const updateBlock = rendererTypes.slice(updateStart, updateEnd)

  const base = /\{\s*source:\s*'local'\s*\}/.exec(updateBlock)
  assert.ok(base !== null, 'TextureUpdate must keep the shared source local base')
  const baseKeys = base[0].slice(1, -1)
  const branches = [...updateBlock.matchAll(/\{\s*op:\s*'(\w+)'[^}]*\}/gu)]
  assert.deepEqual(branches.map(match => match[1]).sort(), ['available', 'drop', 'place', 'pointer'])
  const keys = (op: string) => {
    const branch = branches.find(match => match[1] === op)
    assert.ok(branch)
    return sortedKeys([...memberKeys(baseKeys), ...memberKeys(branch[0])])
  }
  const place = /\(\{\s*op:\s*'place';\s*([^}]*)\}\s*&\s*TexturePosition\)/.exec(updateBlock)
  assert.ok(place, 'place must spread TexturePosition')
  const placeKeys = sortedKeys([...keys('place'), ...positionKeys])

  // Swift native parser: TexturePlacement guards the place keys; update()'s
  // initial guard is shared by every op, and the available/pointer/drop branches add
  // only their own fields.
  const swiftHost = readSource(join(ROOT, 'macos/Sources/DSHChamber/SharedTextureHost.swift'))
  const placementStart = swiftHost.indexOf('init?(_ fields: [String: AnyCodable])')
  const placementGuardEnd = swiftHost.indexOf('else { return nil }', placementStart)
  assert.ok(placementStart >= 0 && placementGuardEnd > placementStart,
    'SharedTextureHost.swift must keep TexturePlacement.init')
  const swiftPlaceKeys = sortedKeys(swiftFieldKeys(swiftHost.slice(placementStart, placementGuardEnd)))

  const updateStartSwift = swiftHost.indexOf('func update(_ value: AnyCodable?')
  const updateGuardEnd = swiftHost.indexOf('else { return false }', updateStartSwift)
  assert.ok(updateStartSwift >= 0 && updateGuardEnd > updateStartSwift,
    'SharedTextureHost.swift must keep update() initial guard')
  const sharedGuardKeys = sortedKeys(swiftFieldKeys(swiftHost.slice(updateStartSwift, updateGuardEnd)))
  assert.deepEqual(sharedGuardKeys, ['op', 'source'])

  const availableStart = swiftHost.indexOf('if operation == "available"', updateStartSwift)
  const pointerStart = swiftHost.indexOf('if operation == "pointer"', updateStartSwift)
  const dropStart = swiftHost.indexOf('if operation == "drop"', updateStartSwift)
  const positionStart = swiftHost.indexOf('TexturePlacement(fields)', dropStart)
  assert.ok(availableStart > updateGuardEnd && pointerStart > availableStart && dropStart > pointerStart && positionStart > dropStart)
  const swiftKeys = (start: number, end: number) =>
    sortedKeys([...sharedGuardKeys, ...swiftFieldKeys(swiftHost.slice(start, end))])

  assert.deepEqual(swiftKeys(availableStart, pointerStart), keys('available'))
  assert.deepEqual(swiftKeys(pointerStart, dropStart), keys('pointer'))
  assert.deepEqual(swiftKeys(dropStart, positionStart), keys('drop'))
  assert.deepEqual(swiftPlaceKeys, placeKeys)
  assert.deepEqual(placeKeys, ['controls', 'depth', 'frame', 'lease', 'op', 'radius', 'rx', 'source', 'version', 'visible'])
  assert.deepEqual(keys('pointer'), ['lease', 'op', 'rx', 'source', 'value', 'version'])
  assert.deepEqual(keys('drop'), ['lease', 'op', 'rx', 'source'])
  assert.deepEqual(keys('available'), ['op', 'source'])
})
