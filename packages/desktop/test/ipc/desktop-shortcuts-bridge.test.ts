/**
 * desktop-shortcuts-bridge.test.ts — rc.2 原生键盘桥（W8/H10）行为锁。
 *
 * 断言链（真协议 + 内存存储；无 Electron/GUI）：
 *  ① 活动 runtime 树的 dsh-client-shortcuts/protocol 可加载且形状完整；
 *  ② get() 装入命令目录后 revision 生效：命中组合 → preventDefault + 归一化
 *     input（revision 与快照一致）；未命中组合不投递（non-match 不拦截）；
 *  ③ 两键 chord：先按第一键不投递、第二键命中 pair 投递（code/secondCode 排序）；
 *  ④ edit() 真落盘（内存 storage 收到 JSON）、revision 换代后旧键不再命中；
 *  ⑤ closeWindow 的 revision/focus 门与 recording 的菜单抑制形态；
 *  ⑥ desktopKeyEvent 透传 Electron 事实并标注 frame/window；
 *  ⑨ windows/macos 的原生投递与 chord/priority 分支（Linux Electron 已移除）；
 *  ⑩ 形状缺 parseShortcutEdit 的 protocol 候选在加载期被拒（不半接线、名字进错误）；
 *  ⑪ N-ctx 偏差证据锁：命令目录是窗口级单槽（末位实例 get() 独占 match），
 *     投递 input 只带共享 revision、无实例身份（按活动源路由时本用例必须被替换）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DesktopShortcutsBridge,
  DESKTOP_SHORTCUTS_CHANNELS,
  desktopKeyEvent,
  loadDesktopShortcutProtocol,
} from '../../shortcuts-bridge.ts'
import type {
  DesktopKeyEvent,
  DesktopShortcutProtocol,
  ShortcutConfigSnapshot,
  ShortcutPlatform,
  ShortcutStorage,
} from '../../shortcuts-bridge.ts'

const vendorTree = fileURLToPath(new URL('../../vendor/dsh', import.meta.url))

/**
 * 运行树物化探针：普通分片与 checkout-only 环境不跑 bundle:dsh，打包后单独要求零跳过，故真协议行为锁在
 * 缺树时按仓库惯例**响亮跳过**（本地物化树仍全跑；跳过原因带修复命令）。
 */
const vendorTreeReady = existsSync(join(vendorTree, 'node_modules', '@deepseek-ai', 'dsh-client-shortcuts', 'package.json'))
const vendorTreeSkip = vendorTreeReady ? false : 'vendor/dsh 运行时树未物化（需 pnpm --filter @dsh-chamber/desktop run bundle:dsh）——真协议行为锁跳过'

/** 需要真协议的用例统一入口（⑥ 是纯函数锁，不带 skip）。 */
function treeTest(name: string, fn: () => Promise<void> | void): void {
  test(name, { skip: vendorTreeSkip }, fn)
}

function memoryStorage(): ShortcutStorage & { writes: string[] } {
  const writes: string[] = []
  return {
    writes,
    read: () => (writes.length === 0 ? null : writes[writes.length - 1]),
    write: (raw) => { writes.push(raw) },
  }
}

function keyEvent(overrides: Partial<DesktopKeyEvent> = {}): DesktopKeyEvent {
  return {
    type: 'keyDown',
    key: 'k',
    code: 'KeyK',
    control: false,
    alt: false,
    shift: false,
    meta: false,
    isAutoRepeat: false,
    isComposing: false,
    modifiers: [],
    frameName: '',
    windowActive: true,
    ...overrides,
  }
}

async function makeBridge(platform: ShortcutPlatform = 'macos'): Promise<{
  bridge: DesktopShortcutsBridge
  pushes: Array<{ channel: string; payload: unknown }>
  storage: ShortcutStorage & { writes: string[] }
}> {
  const protocol = await loadDesktopShortcutProtocol([vendorTree])
  assert.ok(protocol !== null, 'vendor/dsh 树应携带 dsh-client-shortcuts/protocol')
  const pushes: Array<{ channel: string; payload: unknown }> = []
  const storage = memoryStorage()
  const bridge = new DesktopShortcutsBridge({
    protocol,
    platform,
    storage,
    send: (channel, payload) => { pushes.push({ channel, payload }); return true },
  })
  return { bridge, pushes, storage }
}

/**
 * 造一棵只含 dsh-client-shortcuts/protocol 的假 runtime 树。
 * @param includeParseShortcutEdit - false 时模拟旧树/异形 protocol（缺该成员）。
 * @returns 临时 workspace 根（调用方负责 rmSync）。
 */
function protocolFixture(includeParseShortcutEdit: boolean): string {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'dsh-shortcuts-protocol-'))
  const packageDir = join(workspaceDir, 'node_modules', '@deepseek-ai', 'dsh-client-shortcuts')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(workspaceDir, 'package.json'), '{}\n')
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-client-shortcuts',
    version: '0.0.0-fixture',
    type: 'module',
    exports: { './protocol': './protocol.js' },
  }) + '\n')
  writeFileSync(join(packageDir, 'protocol.js'), [
    'export function ShortcutPersistence() {}',
    'export function parseShortcutDefinitions() { return [] }',
    ...includeParseShortcutEdit ? ['export function parseShortcutEdit(value) { return value }'] : [],
    'export function effectiveShortcuts() { return [] }',
    'export function bindingKey(binding) { return binding.code }',
    '',
  ].join('\n'))
  return workspaceDir
}

/** 捕获一次加载期间 console.error 的行（形状不完整的 fail-loud 证据）。 */
async function captureErrors<T>(run: () => Promise<T>): Promise<{ value: T; errors: string[] }> {
  const errors: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')) }
  try {
    return { value: await run(), errors }
  } finally {
    console.error = original
  }
}

const SINGLE = [
  { id: 'test.open', defaults: { 'desktop:macos': { code: 'KeyK', modifiers: ['primary'] } } },
]
const CHORD = [
  { id: 'test.chord', defaults: { 'desktop:macos': { code: 'KeyK', secondCode: 'KeyO', modifiers: ['primary'] } } },
]
const WINDOWS = [
  { id: 'test.open', defaults: { 'desktop:windows': { code: 'KeyK', modifiers: ['primary'] } } },
]

treeTest('① 活动 runtime 树的 protocol 可加载且形状完整', async () => {
  const protocol = await loadDesktopShortcutProtocol([vendorTree])
  assert.ok(protocol !== null)
  assert.equal(typeof protocol.ShortcutPersistence, 'function')
  assert.equal(typeof protocol.parseShortcutDefinitions, 'function')
  assert.equal(typeof protocol.parseShortcutEdit, 'function')
  assert.equal(typeof protocol.effectiveShortcuts, 'function')
  assert.equal(typeof protocol.bindingKey, 'function')
})

treeTest('② get() 发出已接受 revision；命中组合投递归一化 input，未命中不拦截', async () => {
  const { bridge, pushes } = await makeBridge()
  const snapshot = await bridge.get(SINGLE)
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.usingDefaults, true)
  assert.equal(typeof snapshot.revision, 'string')
  assert.ok(pushes.some((push) => push.channel === DESKTOP_SHORTCUTS_CHANNELS.CHANGED
    && (push.payload as ShortcutConfigSnapshot).revision === snapshot.revision), 'CHANGED 必须带上已接受快照')

  const hit = bridge.handleKeyEvent(keyEvent({ meta: true }))
  assert.equal(hit.preventDefault, true)
  assert.equal(hit.ignoreMenuShortcuts, true)
  assert.ok(hit.input !== null)
  assert.equal(hit.input.revision, snapshot.revision)
  assert.equal(hit.input.kind, 'keyboard')
  if (hit.input.kind !== 'keyboard') throw new Error('unreachable')
  assert.equal(hit.input.code, 'KeyK')
  assert.equal(hit.input.meta, true)
  assert.equal(hit.input.repeat, false)

  const miss = bridge.handleKeyEvent(keyEvent({ key: 'j', code: 'KeyJ', meta: true }))
  assert.equal(miss.preventDefault, false)
  assert.equal(miss.input, null)
  assert.equal(miss.ignoreMenuShortcuts, false)
})

treeTest('③ 两键 chord：第二键命中 pair 时按排序 code/secondCode 投递', async () => {
  const { bridge } = await makeBridge()
  await bridge.get(CHORD)
  const first = bridge.handleKeyEvent(keyEvent({ meta: true }))
  assert.equal(first.input, null, '单键 KeyK 未绑定（pair 命中需第二键），主 frame 不投递')
  const second = bridge.handleKeyEvent(keyEvent({ key: 'o', code: 'KeyO', meta: true }))
  assert.ok(second.input !== null)
  if (second.input.kind !== 'keyboard') throw new Error('unreachable')
  assert.equal(second.input.code, 'KeyK')
  assert.equal(second.input.secondCode, 'KeyO')
  assert.equal(second.preventDefault, true)
})

treeTest('Windows Dead key protects the next composed character even after keyUp', async () => {
  const { bridge } = await makeBridge('windows')
  await bridge.get([{ id: 'page.refresh', defaults: { 'desktop:windows': { code: 'KeyE', modifiers: [] } } }])
  const quote = { code: 'Quote', key: 'Dead' }
  bridge.handleKeyEvent(keyEvent(quote))
  bridge.handleKeyEvent(keyEvent({ ...quote, type: 'keyUp', key: "'" }))
  const composed = bridge.handleKeyEvent(keyEvent({ code: 'KeyE', key: 'é' }))
  assert.equal(composed.input, null)
  assert.equal(composed.preventDefault, false)
  bridge.handleKeyEvent(keyEvent({ code: 'KeyE', key: 'é', type: 'keyUp' }))
  assert.ok(bridge.handleKeyEvent(keyEvent({ code: 'KeyE', key: 'e' })).input, 'a new press still works')
})

treeTest('Windows chord consumes its first key once until it is pressed again', async () => {
  const { bridge } = await makeBridge('windows')
  await bridge.get([{ id: 'page.refresh', defaults: { 'desktop:windows': { code: 'KeyA', secondCode: 'KeyJ', modifiers: [] } } }])
  const press = (key: string, type: 'keyDown' | 'keyUp' = 'keyDown') =>
    bridge.handleKeyEvent(keyEvent({ code: 'Key' + key.toUpperCase(), key, type })).input !== null
  assert.deepEqual([press('a'), press('j'), press('j', 'keyUp'), press('j')], [false, true, false, false])
  press('j', 'keyUp')
  press('a', 'keyUp')
  assert.deepEqual([press('a'), press('j')], [false, true])
})

treeTest('④ edit() 落盘并换代；旧 revision 下的命中在新目录中失效', async () => {
  const { bridge, storage } = await makeBridge()
  const snapshot = await bridge.get(SINGLE)
  const saved = await bridge.edit({ type: 'set', id: 'test.open', binding: null }, snapshot.revision)
  assert.equal(saved.status, 'saved')
  assert.equal(saved.snapshot.usingDefaults, false)
  assert.notEqual(saved.snapshot.revision, snapshot.revision)
  assert.equal(storage.writes.length, 1)
  assert.match(storage.writes[0], /"test\.open": null/)
  const after = bridge.handleKeyEvent(keyEvent({ meta: true }))
  assert.equal(after.input, null, '解绑后 KeyK 不再命中')
})

treeTest('⑤ closeWindow revision/focus 门 + recording 抑制菜单加速器', async () => {
  const { bridge } = await makeBridge()
  const snapshot = await bridge.get(SINGLE)
  assert.equal(bridge.closeWindow(snapshot.revision, { focused: true, enabled: true }), true)
  assert.equal(bridge.closeWindow(snapshot.revision, { focused: false, enabled: true }), false)
  assert.equal(bridge.closeWindow('00000000-0000-4000-8000-000000000000', { focused: true, enabled: true }), false)
  assert.equal(bridge.recording(true), true)
  const recorded = bridge.handleKeyEvent(keyEvent({ meta: true }))
  assert.equal(recorded.ignoreMenuShortcuts, true)
  assert.equal(recorded.input, null, '录制态不投递输入')
  assert.equal(bridge.recording(false), false)
})

test('⑥ desktopKeyEvent 透传 Electron 事实并标注 frame/window', () => {
  const fact = desktopKeyEvent({
    type: 'keyDown',
    key: 'k',
    code: 'KeyK',
    control: false,
    alt: false,
    shift: false,
    meta: true,
    isAutoRepeat: true,
    isComposing: false,
    modifiers: ['meta'],
  }, 'preview-frame', false)
  assert.equal(fact.type, 'keyDown')
  assert.equal(fact.meta, true)
  assert.equal(fact.isAutoRepeat, true)
  assert.equal(fact.frameName, 'preview-frame')
  assert.equal(fact.windowActive, false)
})

treeTest('⑨ windows/macos：主文档命中仍原生投递', async () => {
  const { bridge: windows } = await makeBridge('windows')
  await windows.get(WINDOWS)
  const hit = windows.handleKeyEvent(keyEvent({ control: true }))
  assert.equal(hit.preventDefault, true)
  assert.ok(hit.input !== null)
  assert.equal(hit.input.kind, 'keyboard')
  if (hit.input.kind !== 'keyboard') throw new Error('unreachable')
  assert.equal(hit.input.code, 'KeyK')

  const { bridge: macos } = await makeBridge('macos')
  await macos.get(CHORD)
  const first = macos.handleKeyEvent(keyEvent({ meta: true }))
  assert.equal(first.input, null)
  const second = macos.handleKeyEvent(keyEvent({ key: 'o', code: 'KeyO', meta: true }))
  assert.ok(second.input !== null, 'macOS chord/priority 分支保持原生投递')
  assert.equal(second.preventDefault, true)
})

treeTest('⑩ 缺 parseShortcutEdit 的 protocol 候选在加载期被拒且名字进错误', async () => {
  const complete = protocolFixture(true)
  const incomplete = protocolFixture(false)
  try {
    // 对照组：同一 fixture 形状补全时可加载 —— 证明拒绝确由缺成员触发，而非解析失败。
    assert.ok(await loadDesktopShortcutProtocol([complete]) !== null)

    const rejected = await captureErrors(() => loadDesktopShortcutProtocol([incomplete]))
    assert.equal(rejected.value, null, '缺 parseShortcutEdit 的候选不得被接受（否则 edit() 才在运行期炸）')
    assert.ok(rejected.errors.some(line => line.includes('parseShortcutEdit')),
      '形状不完整必须 fail-loud 并点名缺失成员，实际：' + JSON.stringify(rejected.errors))

    // 坏候选只淘汰该候选：候选序（活动 runtime → 内置树）语义不变。
    const fallthrough = await captureErrors(() => loadDesktopShortcutProtocol([incomplete, vendorTree]))
    assert.ok(fallthrough.value !== null, '坏候选必须继续尝试后续候选，而不是整体放弃')
    assert.equal(typeof fallthrough.value.parseShortcutEdit, 'function')
  } finally {
    rmSync(complete, { recursive: true, force: true })
    rmSync(incomplete, { recursive: true, force: true })
  }
})

treeTest('⑪ 切换前台来源时，窗口匹配表替换为当前来源的定义', async () => {
  // The bridge holds a single painted catalog. vendor-patches.test.mjs exercises
  // the production owner switch and verifies background clients never publish.
  const { bridge } = await makeBridge()
  const instanceA = await bridge.get(SINGLE)
  const instanceB = await bridge.get(CHORD)
  assert.notEqual(instanceA.revision, instanceB.revision,
    '每个实例的 get()/setDefinitions 都会换代：末位实例的 revision 才是 input 携带的那个')

  // A 的独有绑定在 B 的目录装入后不再命中：match 槽被末位实例覆盖。
  const aOnly = bridge.handleKeyEvent(keyEvent({ meta: true }))
  assert.equal(aOnly.input, null, 'A 的 KeyK 单键绑定已不被末位实例目录承认')
  assert.equal(aOnly.ignoreMenuShortcuts, false, '菜单抑制也按末位实例目录判定')

  // B 的 chord 命中；投递结构里没有任何实例身份可被页面用于路由。
  const first = bridge.handleKeyEvent(keyEvent({ meta: true }))
  assert.equal(first.input, null, 'chord 第一键不单独投递')
  const second = bridge.handleKeyEvent(keyEvent({ key: 'o', code: 'KeyO', meta: true }))
  assert.ok(second.input !== null)
  assert.equal(second.input.revision, instanceB.revision)
  assert.equal(Object.hasOwn(second.input, 'instanceId'), false, '原生 input 无实例标记，页面仅绑定前台来源')
  assert.equal(Object.hasOwn(second.input, 'sourceId'), false)

  // 反向再装 A：槽位翻转，证明是「最后 get 的实例独占」而不是「两个目录合并」。
  await bridge.get(SINGLE)
  const flipped = bridge.handleKeyEvent(keyEvent({ meta: true }))
  assert.ok(flipped.input !== null, '重新装入 A 的目录后 KeyK 再次命中（单槽后写胜出）')
})

test('⑦ settingsMenuAction: definitions/revision gate, recording/focus/window guards, official menu input', async () => {
  const settingsDefs = [{ id: 'settings.open', defaults: { 'desktop:windows': { code: 'Comma', modifiers: ['primary'] } } }]
  const pushes: Array<{ channel: string; payload: unknown }> = []
  const protocol: DesktopShortcutProtocol = {
    ShortcutPersistence: class {
      definitions: readonly { readonly id: string; readonly defaults: Readonly<Record<string, unknown>> }[] = []
      sequence = 0
      readonly publish: (snapshot: ShortcutConfigSnapshot) => void
      constructor(_storage: ShortcutStorage, _runtime: 'desktop', _platform: ShortcutPlatform, _reread: boolean, publish: (snapshot: ShortcutConfigSnapshot) => void) {
        this.publish = publish
      }
      setDefinitions(definitions: readonly { readonly id: string; readonly defaults: Readonly<Record<string, unknown>> }[] | null): void {
        this.definitions = definitions ?? []
      }
      dispose(): void {}
      async readCurrent(): Promise<ShortcutConfigSnapshot> {
        this.sequence += 1
        const snapshot: ShortcutConfigSnapshot = {
          revision: `synthetic-${this.sequence}`,
          sequence: this.sequence,
          document: { schemaVersion: 1, profiles: {} },
          status: 'ready',
          error: null,
          usingDefaults: true,
        }
        this.publish(snapshot)
        return snapshot
      }
      async edit(): Promise<never> { throw new Error('not used') }
    },
    parseShortcutDefinitions: value => value as readonly { readonly id: string; readonly defaults: Readonly<Record<string, unknown>> }[],
    parseShortcutEdit: value => value,
    effectiveShortcuts: definitions => definitions.some(entry => entry.id === 'settings.open')
      ? [{ id: 'settings.open', binding: { code: 'Comma', modifiers: ['meta'] }, issue: null, conflicts: [] }]
      : [],
    bindingKey: binding => binding.code,
    presentBinding: binding => binding === null
      ? { keys: [], aria: undefined }
      : { keys: [], aria: `Meta+${binding.code}` },
  }
  const bridge = new DesktopShortcutsBridge({
    protocol,
    platform: 'windows',
    storage: memoryStorage(),
    send: (channel, payload) => { pushes.push({ channel, payload }); return true },
  })
  let state = { alive: true, focused: true, enabled: true, blocked: false }
  const initial = bridge.settingsMenuAction({ windowState: () => state })
  assert.equal(initial.enabled, false, 'no catalog/revision = disabled')
  assert.equal(initial.click(), false)
  await bridge.get(WINDOWS)
  assert.equal(bridge.settingsMenuAction({ windowState: () => state }).enabled, false, 'settings.open absent = disabled')
  const snapshot = await bridge.get(settingsDefs)
  const action = bridge.settingsMenuAction({ windowState: () => state })
  assert.equal(action.enabled, true, 'settings.open + valid revision = enabled')
  assert.equal(action.accelerator, 'Super+Comma', 'upstream menuAccelerator: presentBinding aria + Windows Meta->Super transform')
  assert.equal(action.click(), true)
  const menuInputs = pushes.filter(push => push.channel === DESKTOP_SHORTCUTS_CHANNELS.INPUT)
  assert.deepEqual(menuInputs.at(-1)?.payload, { kind: 'menu', commandId: 'settings.open', revision: snapshot.revision })

  bridge.recording(true)
  assert.equal(action.click(), false, 'recording suppresses Settings menu input')
  bridge.recording(false)
  state = { ...state, focused: false }
  assert.equal(action.click(), false, 'unfocused window refuses without focusWindow')
  let focusCalls = 0
  const focusAction = bridge.settingsMenuAction({
    windowState: () => state,
    focusWindow: () => { focusCalls += 1; state = { ...state, focused: true } },
  })
  assert.equal(focusAction.click(), true, 'focusWindow restores focus then sends')
  assert.equal(focusCalls, 1)
  assert.equal(pushes.filter(push => push.channel === DESKTOP_SHORTCUTS_CHANNELS.INPUT).length, 2)
  // Upstream post-check: when focusWindow is supplied, window.isFocused() is not required
  // after the callback (show/focus may complete asynchronously on Windows).
  state = { ...state, focused: false }
  const deferredFocus = bridge.settingsMenuAction({
    windowState: () => state,
    focusWindow: () => { focusCalls += 1 },
  })
  assert.equal(deferredFocus.click(), true, 'focusWindow provided skips post-focus isFocused requirement')
  assert.equal(focusCalls, 2)
  assert.equal(pushes.filter(push => push.channel === DESKTOP_SHORTCUTS_CHANNELS.INPUT).length, 3)
  state = { ...state, focused: true, enabled: false }
  assert.equal(focusAction.click(), false, 'disabled window refuses')
  state = { ...state, enabled: true, blocked: true }
  assert.equal(focusAction.click(), false, 'blocked window refuses')
  state = { ...state, blocked: false, alive: false }
  assert.equal(focusAction.click(), false, 'destroyed/missing window refuses')
  state = { ...state, alive: true, focused: true }
  const unavailable = bridge.settingsMenuAction({ available: false, windowState: () => state })
  assert.equal(unavailable.enabled, false)
  assert.equal(unavailable.click(), false)
  bridge.clearCatalog()
  assert.equal(action.click(), false, 'cleared catalog/revision invalidates click')
  assert.equal(bridge.settingsMenuAction({ windowState: () => state }).enabled, false)
})
