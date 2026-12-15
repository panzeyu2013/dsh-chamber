/**
 * 调试模式呈现决策（debug-mode-gate.ts）的真值表测试。
 *
 * 为什么单测纯函数而不是 pin 组件源码文本：源码断言会在「把行抽到独立文件」这类
 * 等价重构上误报，又会在「把可见性条件改成 enabled && …」这类真实回归上放过。
 * 呈现决策全部收敛到这三个纯函数后，UI 只负责映射，行为面由这里覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  debugCopyKeys,
  debugFactsCard,
  debugFactsCardVisible,
  debugInspectionSurface,
  debugOnlySectionsVisible,
  debugStatusKind,
  debugSupported,
  debugToggleDisabled,
} from '../../src/client/debug-mode-gate.ts'
import { en, zh } from '../../src/locales.ts'

test('debugStatusKind: 回读缺省 = 未知（绝不按 enabled 推断）', () => {
  assert.equal(debugStatusKind(undefined, false), 'unknown')
  assert.equal(debugStatusKind(undefined, true), 'unknown', '意图开着但宿主没报过 = 仍是未知，不是已开')
})

test('debugStatusKind: 回读为真 = 已开（与意图无关）', () => {
  assert.equal(debugStatusKind({ inspectable: true }, true), 'on')
  assert.equal(debugStatusKind({ inspectable: true }, false), 'on', '设置说关但宿主还开着 → 事实优先，仍是 on')
})

test('debugStatusKind: 回读为假时按意图区分「失败」与「正常关」', () => {
  // 想开没开成 = 错误（带宿主原因）。
  assert.equal(debugStatusKind({ inspectable: false, reason: 'x' }, true), 'error')
  assert.equal(debugStatusKind({ inspectable: false }, true), 'error')
  // 本来就关着 = 正常，不渲染事实卡（否则每次关都报一条假错误）。
  assert.equal(debugStatusKind({ inspectable: false }, false), 'off')
  assert.equal(debugStatusKind({ inspectable: false, reason: 'stale' }, false), 'off')
})

test('debugFactsCardVisible: 不支持的壳不呈现事实面；支持的壳按「意图｜实测｜保存错误」', () => {
  const base = { supported: true, enabled: false, inspectable: false, saveError: false }
  assert.equal(debugFactsCardVisible(base), false)
  assert.equal(debugFactsCardVisible({ ...base, enabled: true }), true)
  // 撤销未被宿主确认（设置已关但实测仍开）必须显示——这正是「事实优先」的本体。
  assert.equal(debugFactsCardVisible({ ...base, inspectable: true }), true)
  assert.equal(debugFactsCardVisible({ ...base, saveError: true }), true)
  // 不支持的壳（Electron 未接线）：没有事实可言，原因已在行内说明。
  assert.equal(debugFactsCardVisible({ ...base, supported: false, enabled: true, saveError: true }), false)
})

test('debugFactsCard: 状态行键的映射（on/error/unknown），off 与在飞都不渲染状态行', () => {
  const base = { saving: false }
  assert.equal(debugFactsCard({ ...base, kind: 'on' }).statusKey, 'debugModeStatusOn')
  assert.equal(debugFactsCard({ ...base, kind: 'error' }).statusKey, 'debugModeStatusError')
  assert.equal(debugFactsCard({ ...base, kind: 'unknown' }).statusKey, 'debugModeStatusUnknown')
  // off：用户本就关着，说任何话都是假错。
  assert.equal(debugFactsCard({ ...base, kind: 'off' }).statusKey, null)
  // 在飞：宿主回读是跨进程 await，此刻展示的是上一次结果 → 暂缓（卡片其余部分照常）。
  assert.equal(debugFactsCard({ saving: true, kind: 'error', reason: 'stale' }).statusKey, null)
  assert.equal(debugFactsCard({ saving: true, kind: 'on' }).showEnableHints, true)
})

test('debugFactsCard: 只有在「开启面」才讲检查器提示/信任边界；原因原文只在 error 时透传', () => {
  assert.equal(debugFactsCard({ kind: 'off', saving: false }).showEnableHints, false)
  assert.equal(debugFactsCard({ kind: 'on', saving: false }).showEnableHints, true)
  assert.equal(debugFactsCard({ kind: 'error', saving: false, reason: 'no-window' }).reason, 'no-window')
  assert.equal(debugFactsCard({ kind: 'unknown', saving: false }).reason, undefined)
})

test('debugToggleDisabled: 未水合 / 不支持 / 保存在飞 三者任一即禁用', () => {
  const open = { hydrated: true, supported: true, saving: false }
  assert.equal(debugToggleDisabled(open), false)
  assert.equal(debugToggleDisabled({ ...open, hydrated: false }), true)
  assert.equal(debugToggleDisabled({ ...open, supported: false }), true)
  // 在飞门：跨进程回读是 await，两次连点的落盘顺序不保证 → 一次只允许一个意图在途。
  assert.equal(debugToggleDisabled({ ...open, saving: true }), true)
})

test('debugOnlySectionsVisible: 只有「已水合 + 调试模式打开」才挂载调试专用区块', () => {
  // 挂载门（不是隐藏门）：面板的订阅/DOM 节点数采集/显示时钟随挂载存在，所以关闭调试
  // 模式必须是「不挂载」，而不是 CSS 隐藏。
  assert.equal(debugOnlySectionsVisible({ hydrated: true, enabled: true }), true)
  assert.equal(debugOnlySectionsVisible({ hydrated: true, enabled: false }), false)
  // 未水合 = 开关状态未知：不先渲染一帧再撤。
  assert.equal(debugOnlySectionsVisible({ hydrated: false, enabled: true }), false)
  assert.equal(debugOnlySectionsVisible({ hydrated: false, enabled: false }), false)
})

test('debugSupported: 缺字段 = 早于该门的主进程 → 按不支持读（非对称契约）', () => {
  assert.equal(debugSupported({ debugInspectable: true }), true)
  assert.equal(debugSupported({ debugInspectable: false }), false)
  assert.equal(debugSupported({}), false, '缺字段绝不乐观成支持（否则呈现一个可能无效的开关）')
  assert.equal(debugSupported(undefined), false, 'status 未水合 → 未知按不支持门控（文案另行区分）')
})

// --- 平台化文案（macOS Swift = Safari Web Inspector；Windows Electron = DevTools） ---

test('debugInspectionSurface: Windows Electron → DevTools；macOS Swift（darwin/macos）与未知 → Web Inspector', () => {
  assert.equal(debugInspectionSurface('win32'), 'devtools')
  assert.equal(debugInspectionSurface('windows'), 'devtools')
  // macOS Swift 壳的桥平台是 process.platform = darwin；短名 macos 同样保留 Safari 语义。
  assert.equal(debugInspectionSurface('darwin'), 'web-inspector')
  assert.equal(debugInspectionSurface('macos'), 'web-inspector')
  // 无法判定（桥未就绪 / 字段缺省 / 未来未知值）绝不猜成 DevTools。
  assert.equal(debugInspectionSurface(undefined), 'web-inspector')
  assert.equal(debugInspectionSurface(null), 'web-inspector')
  assert.equal(debugInspectionSurface(''), 'web-inspector')
  assert.equal(debugInspectionSurface('freebsd'), 'web-inspector')
})

test('debugCopyKeys: 两载体各取自己的描述/状态 on/提示键，绝不串用 Safari 键', () => {
  const swift = debugCopyKeys('web-inspector')
  assert.deepEqual(swift, {
    descKey: 'debugModeDesc',
    statusOnKey: 'debugModeStatusOn',
    hintKey: 'debugModeSafariHint',
  })
  const electron = debugCopyKeys('devtools')
  assert.deepEqual(electron, {
    descKey: 'debugModeDescDevtools',
    statusOnKey: 'debugModeStatusOnDevtools',
    hintKey: 'debugModeDevtoolsHint',
  })
  for (const key of [electron.descKey, electron.statusOnKey, electron.hintKey]) {
    assert.notEqual(key, swift.descKey)
    assert.notEqual(key, swift.statusOnKey)
    assert.notEqual(key, swift.hintKey)
  }
})

test('debug platform copy: DevTools 文案不含 Safari，信任边界保留，zh/en 键集合镜像', () => {
  for (const dict of [zh, en]) {
    for (const key of ['debugModeDescDevtools', 'debugModeStatusOnDevtools', 'debugModeDevtoolsHint'] as const) {
      assert.equal(typeof dict[key], 'string')
      assert.notEqual(dict[key].trim(), '', key + ' 不能为空')
      assert.doesNotMatch(dict[key], /Safari/i, key + ' 不得出现 Safari')
    }
    // 信任边界两载体共用，保留。
    assert.equal(typeof dict.debugModeWarning, 'string')
    assert.notEqual(dict.debugModeWarning.trim(), '')
  }
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'en/zh 键集合必须一致')
})
