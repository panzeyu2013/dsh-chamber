/**
 * 壳窗口可见性事实与页面注意力（design 14 §D1「隐藏窗口渲染活性」）：
 *  - 无事件 / 无壳默认可见（旧前台相位门行为不变）；
 *  - 事件 detail 归一（异形 / 缺字段回落默认；active 只认 boolean 且缺省键缺席）；
 *  - 监听安装 / 卸载语义；
 *  - 页面注意力纯函数真值（文档可见 ∧ 壳在屏 ∧ (active ?? hasFocus)）与派生订阅边沿
 *    （复用壳事件 + focus/blur/visibilitychange；初始不通知、同值去重、退订卸载）；
 *  - 接线锁：background-phase 只叠一层 isShellVisible()，十个相位消费方不另开第二判断；
 *  - 接线锁：通知门三分量（painted ∧ current ∧ 页面注意力）、补臂 foreground 同源、
 *    恢复补偿相位边沿（active-only 变化不重跑补偿轮）；
 *  - 跨语言契约：事件名 / detail 形状（含 active）/ 窗口观察面与 Swift 派发源同一字面量。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'

import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { shouldRunBackgroundPhase } from '../../src/background-phase.ts'
import { createViewStore } from '../../src/host/view-store.ts'
import { SourceOwnershipRegistry } from '../../src/deep-link-activation.ts'
import { startResidentPressureMonitor } from '../../src/resident-pressure.ts'
import type { ChamberSystemMemory } from '../../src/global.d.ts'
import type { ReleaseContext } from '../../src/resident-policy.ts'
import {
  currentPageForeground,
  pageForegroundOf,
  subscribePageForeground,
  type PageDocFacts,
} from '../../src/page-attention.ts'
import {
  SHELL_VISIBILITY_DEFAULT,
  SHELL_VISIBILITY_EVENT,
  currentShellVisibility,
  installShellVisibilityListener,
  isShellVisible,
  normalizeShellVisibilityDetail,
  subscribeShellVisibility,
} from '../../src/shell-visibility.ts'

interface FakeShellTarget {
  target: {
    addEventListener: (type: string, listener: (event: { detail?: unknown }) => void) => void
    removeEventListener: (type: string, listener: (event: { detail?: unknown }) => void) => void
  }
  emit: (detail?: unknown) => void
  listenerCount: () => number
}

/** 最小事件目标假体（node 环境没有 DOM；模块只依赖 add/removeEventListener）。 */
function makeFakeTarget(): FakeShellTarget {
  const listeners = new Set<(event: { detail?: unknown }) => void>()
  const target = {
    addEventListener(type: string, listener: (event: { detail?: unknown }) => void): void {
      if (type === SHELL_VISIBILITY_EVENT) listeners.add(listener)
    },
    removeEventListener(type: string, listener: (event: { detail?: unknown }) => void): void {
      if (type === SHELL_VISIBILITY_EVENT) listeners.delete(listener)
    },
  }
  return {
    target,
    emit(detail?: unknown): void {
      for (const listener of [...listeners]) listener({ detail })
    },
    listenerCount: (): number => listeners.size,
  }
}

interface FakePageTarget {
  target: {
    addEventListener: (type: string, listener: () => void) => void
    removeEventListener: (type: string, listener: () => void) => void
  }
  emit: (type: string) => void
  listenerCount: () => number
}

/** 页面事件目标假体（focus / blur / visibilitychange；记录监听数量用于退订锁）。 */
function makeFakePageTarget(): FakePageTarget {
  const buckets = new Map<string, Set<() => void>>()
  const bucket = (type: string): Set<() => void> => {
    let listeners = buckets.get(type)
    if (listeners === undefined) {
      listeners = new Set()
      buckets.set(type, listeners)
    }
    return listeners
  }
  return {
    target: {
      addEventListener(type: string, listener: () => void): void { bucket(type).add(listener) },
      removeEventListener(type: string, listener: () => void): void { buckets.get(type)?.delete(listener) },
    },
    emit(type: string): void {
      for (const listener of [...(buckets.get(type) ?? [])]) listener()
    },
    listenerCount(): number {
      let count = 0
      for (const listeners of buckets.values()) count += listeners.size
      return count
    },
  }
}

const readRepoFile = (relative: string): string =>
  readFileSync(new URL('../../../../' + relative, import.meta.url), 'utf8')

test('无事件时默认可见：前台相位门保持旧行为', () => {
  assert.deepEqual(currentShellVisibility(), { visible: true, occluded: false })
  assert.equal(isShellVisible(), true)
  assert.equal(shouldRunBackgroundPhase('visible'), true)
  assert.equal(shouldRunBackgroundPhase('hidden'), false)
})

test('detail 归一：异形 / 缺字段回落默认可见，occluded 缺省 false', () => {
  assert.deepEqual(normalizeShellVisibilityDetail(undefined), { visible: true, occluded: false })
  assert.deepEqual(normalizeShellVisibilityDetail(null), { visible: true, occluded: false })
  assert.deepEqual(normalizeShellVisibilityDetail({}), { visible: true, occluded: false })
  assert.deepEqual(normalizeShellVisibilityDetail({ visible: 'no' }), { visible: true, occluded: false })
  assert.deepEqual(normalizeShellVisibilityDetail({ visible: false }), { visible: false, occluded: false })
  assert.deepEqual(normalizeShellVisibilityDetail({ visible: true, occluded: 'x' }),
    { visible: true, occluded: false })
  assert.deepEqual(normalizeShellVisibilityDetail({ visible: true, occluded: true }),
    { visible: true, occluded: true })
})

test('detail 归一：active 只认 boolean 且缺省键缺席（无壳回退走页面事实）', () => {
  assert.deepEqual(normalizeShellVisibilityDetail({ visible: true, occluded: false, active: true }),
    { visible: true, occluded: false, active: true })
  assert.deepEqual(normalizeShellVisibilityDetail({ visible: true, occluded: false, active: false }),
    { visible: true, occluded: false, active: false })
  assert.deepEqual(normalizeShellVisibilityDetail({ visible: true, active: 'yes' }),
    { visible: true, occluded: false }, 'active 非法 = 键缺席（绝不伪造 boolean）')
  const missing = normalizeShellVisibilityDetail({ visible: true })
  assert.ok(!('active' in missing), '缺 active 必须是键缺席，不是 active: undefined')
  assert.deepEqual(SHELL_VISIBILITY_DEFAULT, { visible: true, occluded: false },
    '缺事实默认值保持两键（active 缺席 ⇒ 页面注意力回退 hasFocus）')
})

test('事件更新事实：隐藏 / 遮挡停前台相位，恢复重新放行', () => {
  const fake = makeFakeTarget()
  installShellVisibilityListener(fake.target)
  fake.emit({ visible: false, occluded: false })
  assert.deepEqual(currentShellVisibility(), { visible: false, occluded: false })
  assert.equal(isShellVisible(), false)
  assert.equal(shouldRunBackgroundPhase('visible'), false)
  fake.emit({ visible: true, occluded: true })
  assert.equal(isShellVisible(), false, '完全遮挡 / 另一 Space 同样停前台相位')
  fake.emit({ visible: true, occluded: false })
  assert.equal(isShellVisible(), true)
  assert.equal(shouldRunBackgroundPhase('visible'), true)
  assert.equal(shouldRunBackgroundPhase('hidden'), false, '页面级隐藏仍独立生效')
  fake.emit(undefined)
  assert.equal(isShellVisible(), true, '异形事件按默认可见处理（绝不因坏载荷停掉前台相位）')
  // active 是注意力事实（additive），不进相位门：相位仍只看 visible && !occluded。
  fake.emit({ visible: true, occluded: false, active: false })
  assert.deepEqual(currentShellVisibility(), { visible: true, occluded: false, active: false })
  assert.equal(isShellVisible(), true, '应用失活不得停掉相位门（两门不得混用）')
  fake.emit({ visible: true, occluded: false, active: true })
  assert.deepEqual(currentShellVisibility(), { visible: true, occluded: false, active: true })
  fake.emit(undefined)
  assert.deepEqual(currentShellVisibility(), { visible: true, occluded: false }, '还原默认事实供后续用例共享状态')
})

test('卸载监听后不再更新事实', () => {
  const fake = makeFakeTarget()
  const uninstall = installShellVisibilityListener(fake.target)
  fake.emit({ visible: false, occluded: false })
  assert.equal(isShellVisible(), false)
  uninstall()
  assert.equal(fake.listenerCount(), 0)
  fake.emit({ visible: true, occluded: false })
  assert.equal(isShellVisible(), false, '卸载后迟到事件不得改事实')
})

test('恢复边沿订阅：事件归一后通知订阅者，退订后不再收到，订阅者抛错不打断事实管道', () => {
  const fake = makeFakeTarget()
  const uninstall = installShellVisibilityListener(fake.target)
  const seen: { visible: boolean; occluded: boolean }[] = []
  const unsubscribe = subscribeShellVisibility(detail => { seen.push(detail) })
  const throwing = subscribeShellVisibility(() => { throw new Error('subscriber boom') })
  fake.emit({ visible: false, occluded: false })
  assert.deepEqual(seen.at(-1), { visible: false, occluded: false }, '隐藏边沿必须通知订阅者')
  fake.emit(undefined)
  assert.deepEqual(seen.at(-1), { visible: true, occluded: false }, '异形事件归一后通知')
  throwing()
  unsubscribe()
  const count = seen.length
  fake.emit({ visible: false, occluded: false })
  assert.equal(seen.length, count, '退订后不再收到')
  uninstall()
})

test('pageForegroundOf：文档可见 ∧ 壳在屏 ∧ (active ?? hasFocus)（纯函数真值表）', () => {
  const focused: PageDocFacts = { visibilityState: 'visible', hasFocus: true }
  const blurred: PageDocFacts = { visibilityState: 'visible', hasFocus: false }
  const hidden: PageDocFacts = { visibilityState: 'hidden', hasFocus: true }
  assert.equal(pageForegroundOf({ visible: true, occluded: false, active: true }, blurred), true,
    'active=true 时即便页面无焦点也在前台（右栏 Browser guest / 原生面板；active 的收益面）')
  assert.equal(pageForegroundOf({ visible: true, occluded: false, active: false }, focused), false,
    '应用失活 ⇒ 不在前台（即便页面 hasFocus）')
  assert.equal(pageForegroundOf({ visible: true, occluded: false }, focused), true,
    '旧壳 / web 直开缺 active ⇒ 回退 document.hasFocus()')
  assert.equal(pageForegroundOf({ visible: true, occluded: false }, blurred), false,
    '缺 active 且页面失焦 ⇒ 不在前台（旧壳回退形态的返回边沿）')
  assert.equal(pageForegroundOf({ visible: true, occluded: false, active: true }, hidden), false,
    '文档隐藏压过 active（页面不可见 = 不在前台）')
  assert.equal(pageForegroundOf({ visible: true, occluded: true, active: true }, focused), false,
    '完全遮挡 / 另一 Space ⇒ 不在前台（相位门半边）')
  assert.equal(pageForegroundOf({ visible: false, occluded: false, active: true }, focused), false,
    '壳隐藏 / 最小化 ⇒ 不在前台')
  assert.equal(pageForegroundOf(SHELL_VISIBILITY_DEFAULT, focused), true,
    '首帧 / 无壳默认事实 + 页面聚焦 ⇒ 前台（绝不因缺壳事实停注意力门）')
  assert.equal(pageForegroundOf(SHELL_VISIBILITY_DEFAULT, blurred), false)
})

test('currentPageForeground：无 DOM 环境安全回退，壳隐藏 / 应用失活各自回落', () => {
  assert.equal(typeof document, 'undefined', 'node 环境无 DOM：页面事实走安全回退')
  const fake = makeFakeTarget()
  const uninstall = installShellVisibilityListener(fake.target)
  fake.emit({ visible: true, occluded: false })
  assert.equal(currentPageForeground(), true, '无 DOM + 壳在屏 ⇒ 安全返回真（旧行为不回退）')
  fake.emit({ visible: false, occluded: false })
  assert.equal(currentPageForeground(), false, '壳隐藏 ⇒ 页面不在前台')
  fake.emit({ visible: true, occluded: false, active: true })
  assert.equal(currentPageForeground(), true, 'active=true（应用激活）⇒ 前台')
  fake.emit({ visible: true, occluded: false, active: false })
  assert.equal(currentPageForeground(), false, 'active=false ⇒ 不在前台（无 DOM 回退也不假真）')
  fake.emit(undefined)
  assert.equal(currentPageForeground(), true, '还原默认事实')
  uninstall()
})

test('subscribePageForeground：复用壳事件 + 页面焦点/可见事件，派生布尔去重且初始不通知', () => {
  const shell = makeFakeTarget()
  const uninstallShell = installShellVisibilityListener(shell.target)
  shell.emit({ visible: true, occluded: false })
  const page = makeFakePageTarget()
  let docFacts: PageDocFacts = { visibilityState: 'visible', hasFocus: true }
  const seen: boolean[] = []
  const unsubscribe = subscribePageForeground(foreground => { seen.push(foreground) }, {
    focusTarget: page.target,
    docFacts: () => docFacts,
  })
  assert.deepEqual(seen, [], '初始不通知（基准 = 订阅时派生值）')
  assert.equal(page.listenerCount(), 3, '只新增 focus/blur/visibilitychange 三个监听（壳事件复用订阅）')

  docFacts = { visibilityState: 'visible', hasFocus: false }
  page.emit('blur')
  assert.deepEqual(seen, [false], '旧壳回退形态：页面失焦 = 离开前台')

  page.emit('blur')
  assert.deepEqual(seen, [false], '同派生布尔边沿去重（不重复通知）')

  docFacts = { visibilityState: 'hidden', hasFocus: true }
  page.emit('visibilitychange')
  assert.deepEqual(seen, [false], '文档隐藏不产生 true 边沿')

  docFacts = { visibilityState: 'visible', hasFocus: true }
  page.emit('focus')
  assert.deepEqual(seen, [false, true], '页面恢复可见 + 聚焦 ⇒ 回前台边沿')

  shell.emit({ visible: true, occluded: false, active: false })
  assert.deepEqual(seen, [false, true, false], '壳 active=false（应用切走）⇒ 离前台边沿')

  shell.emit({ visible: true, occluded: false, active: true })
  assert.deepEqual(seen, [false, true, false, true], '壳 active=true ⇒ 回前台边沿（壳事件驱动）')

  unsubscribe()
  assert.equal(page.listenerCount(), 0, '退订即卸载本次新增监听')
  const count = seen.length
  docFacts = { visibilityState: 'visible', hasFocus: false }
  page.emit('blur')
  shell.emit({ visible: false, occluded: false })
  assert.equal(seen.length, count, '退订后焦点 / 可见性 / 壳边沿都不再通知')
  shell.emit(undefined)
  uninstallShell()

  // node 无 window：no-op（生产无壳直开由 focus/blur 回退；测试环境不装监听）。
  const noopUnsubscribe = subscribePageForeground(() => { throw new Error('node subscribe must be a no-op') })
  assert.equal(typeof noopUnsubscribe, 'function')
  noopUnsubscribe()
})

test('接线锁：页面注意力单点（按参数纯函数 / 复用壳订阅 / 单向依赖）', () => {
  const attention = stripComments(readRepoFile('packages/renderer/src/page-attention.ts'))
  assert.match(attention, /docFacts\.visibilityState === 'visible'/, '文档可见是注意力门的页面半边')
  assert.match(attention, /isShellVisible\(detail\)/, '壳在屏未遮挡必须按传入 detail 判（不双读全局相位门）')
  assert.match(attention, /detail\.active \?\? docFacts\.hasFocus/, 'active 缺席时回退 document.hasFocus()')
  assert.match(attention, /pageForegroundOf\(currentShellVisibility\(\), defaultDocFacts\(\)\)/,
    'currentPageForeground 必须自用纯函数（renderer ENTRYLESS 死导出门：selfUsed）')
  assert.match(attention, /subscribeShellVisibility\(/, '订阅复用壳事实订阅（不装第二份壳事件监听）')
  assert.match(attention, /window as unknown as PageAttentionEventTarget/,
    '生产 focus/blur 目标 = window（默认监听目标写反时现测必须变红）')
  assert.match(attention, /document as unknown as PageAttentionEventTarget/,
    '生产 visibilitychange 目标 = document（默认监听目标写反时现测必须变红）')
  assert.doesNotMatch(attention, /installShellVisibilityListener/, '不得再装第二份壳事件监听')
  assert.doesNotMatch(attention, /background-phase|shouldRunBackgroundPhase/,
    '注意力门不得复用相位门（其内部 isShellVisible() 读全局，纯函数会失真）')
  const shellVisibility = stripComments(readRepoFile('packages/renderer/src/shell-visibility.ts'))
  assert.doesNotMatch(shellVisibility, /page-attention/, '单向依赖：shell-visibility 不得反向 import page-attention（值环）')
})

test('恢复补偿：宿主可见边沿也补偿一轮，且不新增第二前台门', () => {
  const compensation = readRepoFile('packages/renderer/src/app-hooks/use-visibility-compensation.ts')
  assert.match(compensation, /subscribeForegroundPhase\(visible => \{\s*if \(visible\) compensate\(\)\s*else cancelCompensation\(\)/u,
    '只在统一相位变为可见时补偿，离开前台时取消旧轮次')
  const entry = stripComments(readRepoFile('packages/renderer/src/chamber-entry.ts'))
  assert.match(entry, /UiGit\.setGitVisibilityEvents\(\{\s*read: \(\) => shouldRunBackgroundPhase\(document\.visibilityState\) \? 'visible' : 'hidden',\s*onChange: subscribeForegroundPhase,/,
    'Git 的读数与恢复事件来自同一相位门')
  assert.doesNotMatch(compensation, /reconnectInstanceConnection|pageRecovery/,
    'maintenance has no ownership of page generations')
  const recovery = readRepoFile('packages/renderer/src/source-recovery.ts')
  assert.match(recovery, /subscribePageForeground/, 'activation also reconciles when the visible window never became occluded')
  assert.doesNotMatch(compensation, /detail\.visible && !detail\.occluded/,
    '旧「只看壳 detail」的边沿必须废弃（active-only 变化不得驱动补偿）')
})

test('接线锁：background-phase 单一叠加壳可见性，十个相位消费方不另开第二判断', () => {
  const backgroundPhase = readRepoFile('packages/renderer/src/background-phase.ts')
  assert.match(backgroundPhase, /isShellVisible\(\)/, '前台相位门必须叠加壳可见性事实')
  assert.match(backgroundPhase, /visibilityState === 'visible'/, '文档可见性判定必须仍在门内')
  const consumers = [
    'packages/renderer/src/App.tsx',
    'packages/renderer/src/host/use-managed-runtime.ts',
    'packages/renderer/src/app-hooks/use-aggregate-refresh.ts',
    'packages/renderer/src/app-hooks/use-view-scheduler.ts',
    'packages/renderer/src/app-hooks/use-host-health-stream.ts',
    'packages/renderer/src/app-hooks/use-session-facts-lifecycle.ts',
    'packages/renderer/src/resident-pressure.ts',
    // design 14 §D1：1Hz 会话健康采样走统一门（Swift 腿 visibilityState 恒 visible）。
    'packages/renderer/src/components/InstanceView.tsx',
    // 隐藏期不做每源 60s 图返回探针 / 静默对账（design 14 §D1）。
    'packages/renderer/src/app-hooks/use-shell-retry.ts',
    'packages/renderer/src/session-facts-source.ts',
  ]
  for (const consumer of consumers) {
    const source = readRepoFile(consumer)
    assert.match(stripComments(source), /(?:shouldRunBackgroundPhase|startForegroundInterval)\(/, consumer + ' 必须经统一门')
    for (const forbidden of ['shell-visibility', 'isShellVisible', 'SHELL_VISIBILITY_EVENT']) {
      assert.ok(!source.includes(forbidden), consumer + ' 不得出现第二判断：' + forbidden)
    }
  }
})

test('接线负控：门序/压力采样相位门/通知事实与壳边沿回退都会变红', () => {
  const compensation = stripComments(readRepoFile('packages/renderer/src/app-hooks/use-visibility-compensation.ts'))
  const gateAt = compensation.indexOf('if (!shouldRunBackgroundPhase(document.visibilityState)) return')
  const dedupeAt = compensation.indexOf('lastCompensationAt = now')
  assert.ok(gateAt !== -1 && dedupeAt !== -1 && gateAt < dedupeAt,
    '补偿必须先过统一相位门再记录 250ms 去重时间戳')
  const resident = stripComments(readRepoFile('packages/renderer/src/app-hooks/use-resident-guard.ts'))
  assert.match(resident, /startResidentPressureMonitor\(/, '压力阀只有一个采样调度入口')
  assert.match(resident, /releaseSource\(id, 'pressure'\)/, '拆壳仍走同一释放入口')
  const pressure = stripComments(readRepoFile('packages/renderer/src/resident-pressure.ts'))
  assert.match(pressure, /subscribeForegroundPhase\(/, '压力阀统一恢复门')
  const notifications = stripComments(readRepoFile('packages/renderer/src/app-hooks/use-notifications.ts'))
  assert.match(notifications,
    /const requireHidden = viewStore\.getSnapshot\(\)\.painted === entry\.sourceId[\s\S]{0,240}?current === entry\.sessionId[\s\S]{0,160}?currentPageForeground\(\)/u,
    'requireHidden = 3 元注意力门（painted ∧ 同会话 current ∧ 页面注意力）')
  assert.doesNotMatch(notifications, /document\.hasFocus\(\)|document\.visibilityState|isShellVisible\(\)/u,
    '通知门不得自拼页面 / 壳事实（单一注意力谓词）')
  assert.match(notifications, /foreground: currentPageForeground\(\),/u,
    '补臂输入 foreground 与通知门同源（页面注意力）')
  assert.match(notifications, /subscribePageForeground\(/u, '返回前台边沿必须订阅页面注意力')
  assert.match(compensation, /subscribeForegroundPhase\(/u, '统一相位边沿订阅不得丢失')
})

test('跨语言契约：Swift 派发的事件名 / detail 形状 / 窗口观察面与 renderer 同字面量', () => {
  const swift = readRepoFile('macos/Sources/DSHChamber/MainWindowController.swift')
  assert.ok(swift.includes(SHELL_VISIBILITY_EVENT), 'Swift 必须派发同一事件名')
  assert.ok(swift.includes('{detail: {visible: '), 'detail 形状必须含 visible')
  assert.ok(swift.includes(', occluded: '), 'detail 形状必须含 occluded')
  assert.ok(swift.includes(', active: '), 'detail 形状必须含 active（应用激活事实 additive）')
  assert.ok(swift.includes('didChangeOcclusionStateNotification'), '必须观察窗口遮挡状态变化')
  assert.doesNotMatch(stripComments(swift), /"(?:windowVisible|windowOccluded)"/u,
    'hostFacts 不得再携带无消费者的可见性键（事件是唯一事实通道）')
})

function memory(capturedAt: number, availableBytes: number): ChamberSystemMemory {
  return { capturedAt, availableBytes, totalBytes: 100, source: 'vm-stat' }
}

function monitorPressure(t: TestContext, read?: () => Promise<ChamberSystemMemory | undefined>) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  const shell = makeFakeTarget()
  const uninstall = installShellVisibilityListener(shell.target)
  const occlude = (occluded: boolean) => shell.emit({ visible: true, occluded })
  occlude(false)
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
  const view = createViewStore('local')
  const targets = ['a', 'b', 'c']
  const owners = new SourceOwnershipRegistry(targets)
  const ctx: ReleaseContext = {
    mountedIds: ['local', ...targets], activeId: 'local', paintedId: 'local',
    pendingId: null, settingsTargetId: null, bootingIds: new Set(),
    residentIds: new Set(targets), autoPrewarmedIds: new Set(),
    lastActiveAt: {}, lastInputAt: {}, now: Date.now(),
  }
  const layout: boolean[] = []
  const releases: string[] = []
  let resumptions = 0
  const capReleases: string[] = []
  const { stop, refreshCap } = startResidentPressureMonitor({
    owners, viewStore: view, now: () => Date.now(), armed: () => true,
    ...(read ? { read } : {}),
    overCap: () => ctx.cap !== undefined && ctx.mountedIds.length > ctx.cap,
    releaseCap: id => { capReleases.push(id); return true },
    context: () => ({ ...ctx, now: Date.now(), activeId: view.getSnapshot().active, paintedId: view.getSnapshot().painted }),
    allowLayout: allowed => layout.push(allowed),
    release: id => releases.push(id),
    resumePrewarm: () => { resumptions++ },
  })
  t.after(() => {
    stop()
    shell.emit(undefined)
    uninstall()
    if (prior) Object.defineProperty(globalThis, 'document', prior)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  const tick = async (ms: number): Promise<void> => {
    t.mock.timers.tick(ms)
    await Promise.resolve()
  }
  return { tick, view, ctx, doc, owners, stop, refreshCap, capReleases, occlude, layout, releases, resumptions: () => resumptions }
}

test('短时遮挡沿用原采样期限，同一物理快照不能重复拆壳或恢复预热', async t => {
  let reads = 0
  let sample: ChamberSystemMemory | undefined = memory(1, 5)
  const valve = monitorPressure(t, async () => { reads++; return sample })
  await valve.tick(64)
  assert.deepEqual(valve.layout, [false], '首个低内存读数已限制布局')
  for (let index = 0; index < 3; index++) {
    valve.occlude(true)
    await valve.tick(750)
    valve.occlude(false)
    await valve.tick(250)
  }
  await valve.tick(26_999)
  assert.equal(reads, 1)
  await valve.tick(1)
  assert.equal(reads, 2, '短时切换既不提前采样，也不把采样向后推')
  await valve.tick(0)
  assert.deepEqual(valve.releases, [], '缓存快照不累计第二击')
  sample = memory(2, 5)
  await valve.tick(30_000)
  await valve.tick(0)
  assert.deepEqual(valve.releases, ['a'])
  await valve.tick(250)
  await valve.tick(250)
  assert.deepEqual(valve.releases, ['a', 'b', 'c'], '确认严重压力仍释放所有可释放来源')
  sample = memory(3, 20)
  await valve.tick(30_000)
  await valve.tick(30_000)
  assert.equal(valve.resumptions(), 0, '同一正常读数不能解除预热抑制')
  sample = undefined
  await valve.tick(30_000)
  sample = memory(4, 20)
  await valve.tick(30_000)
  assert.equal(valve.resumptions(), 0, '缺失读数不能拼成连续两次正常')
  sample = memory(5, 20)
  await valve.tick(30_000)
  assert.equal(valve.resumptions(), 1)
})

test('桥重启时拒绝的读数打断连续压力与预热恢复判定', async t => {
  const values = [5, null, 5, 50, null, 50, 50]
  let index = 0
  const valve = monitorPressure(t, async () => {
    const free = values[index++]
    if (free == null) throw new Error('bridge reset')
    return memory(index, free)
  })
  await valve.tick(64)
  for (let i = 1; i < 6; i++) {
    await valve.tick(30_000)
    await valve.tick(0)
  }
  assert.deepEqual(valve.releases, [])
  assert.equal(valve.resumptions(), 0)
  await valve.tick(30_000)
  assert.equal(valve.resumptions(), 1)
})

test('错峰释放只执行当前轮，重新检查输入保护，隐藏再返回不继承旧队列', async t => {
  let capture = 0
  const valve = monitorPressure(t, async () => memory(++capture, 4))
  await valve.tick(64)
  await valve.tick(30_000)
  await valve.tick(0)
  valve.ctx.lastInputAt = { b: Date.now() }
  await valve.tick(250)
  assert.deepEqual(valve.releases, ['a'], '计划后有新输入时跳过该来源')
  valve.occlude(true)
  valve.occlude(false)
  await valve.tick(1_000)
  assert.deepEqual(valve.releases, ['a'], '恢复前台不接续此前未拆的 c')
  valve.occlude(true)
  await valve.tick(60_000)
  assert.equal(capture, 2, '隐藏期停表')
  valve.occlude(false)
  assert.equal(capture, 2, '过期采样让出首帧')
  await valve.tick(64)
  assert.equal(capture, 3)
  valve.doc.visibilityState = 'hidden'
  await valve.tick(0)
  assert.deepEqual(valve.releases, ['a'], '事件派发前文档已隐藏，拆壳应被拒绝')
})

test('在途采样跨越遮挡即失效，恢复不并发读取，销毁后迟到的答复也无效', async t => {
  let reads = 0
  let resolve!: (sample: ChamberSystemMemory) => void
  const valve = monitorPressure(t, () => new Promise(done => { reads++; resolve = done }))
  await valve.tick(64)
  valve.occlude(true)
  valve.occlude(false)
  await valve.tick(500)
  assert.equal(reads, 1)
  resolve(memory(1, 5))
  await valve.tick(0)
  assert.deepEqual(valve.layout, [])
  await valve.tick(64)
  assert.equal(reads, 2)
  resolve(memory(2, 5))
  await valve.tick(0)
  await valve.tick(0)
  assert.deepEqual(valve.layout, [false])
  assert.deepEqual(valve.releases, [], '跨相位回包不计压力')
  await valve.tick(30_000)
  valve.stop()
  resolve(memory(3, 5))
  await valve.tick(0)
  await valve.tick(60_000)
  assert.equal(reads, 3)
  assert.deepEqual(valve.layout, [false])
  assert.deepEqual(valve.releases, [])
})

test('错峰释放遇到同 ID 来源替换时跳过旧代，受限档仍保留最近来源', async t => {
  let capture = 0
  const valve = monitorPressure(t, async () => memory(++capture, 12))
  await valve.tick(64)
  await valve.tick(30_000)
  await valve.tick(0)
  valve.owners.activate('b', 'replacement')
  await valve.tick(250)
  await valve.tick(250)
  assert.deepEqual(valve.releases, ['a'])
})

test('压力释放避开选择与揭示，等待慢来源时仍可回收无关壳', async t => {
  let capture = 0
  const valve = monitorPressure(t, async () => memory(++capture, 4))
  await valve.tick(64)
  await valve.tick(30_000)
  await valve.tick(0)
  assert.deepEqual(valve.releases, ['a'])
  valve.view.select('c')
  await valve.tick(250)
  assert.deepEqual(valve.releases, ['a'], '选择后不能同拍拆除另一个壳')
  await valve.tick(1_250)
  assert.deepEqual(valve.releases, ['a', 'b'], '等待连接时仍可释放其它壳')
  await valve.tick(250)
  assert.deepEqual(valve.releases, ['a', 'b'], '实际选择的 c 仍受保护')
})

test('选择后延迟揭示重新开启保护窗，期满后继续复查候选', async t => {
  let capture = 0
  const valve = monitorPressure(t, async () => memory(++capture, 4))
  await valve.tick(64)
  await valve.tick(30_000)
  valve.view.select('c')
  await valve.tick(1_000)
  valve.view.paint('c')
  await valve.tick(1_499)
  assert.deepEqual(valve.releases, [])
  valve.ctx.settingsTargetId = 'b'
  await valve.tick(1)
  await valve.tick(250)
  assert.deepEqual(valve.releases, ['a'])
})

test('没有内存接口时硬上限仍工作，隐藏撤销，恢复后重新保护切换和输入', async t => {
  const valve = monitorPressure(t)
  valve.ctx.cap = 3
  valve.refreshCap()
  await valve.tick(1_000)
  valve.occlude(true)
  await valve.tick(60_000)
  assert.deepEqual(valve.capReleases, [])
  valve.occlude(false)
  await valve.tick(1_000)
  valve.view.select('a', true)
  await valve.tick(1_499)
  assert.deepEqual(valve.capReleases, [])
  valve.ctx.lastInputAt = { b: Date.now() }
  await valve.tick(1)
  assert.deepEqual(valve.capReleases, ['c'])
  valve.stop()
  await valve.tick(60_000)
  assert.deepEqual(valve.capReleases, ['c'])
})

test('压力和硬上限共用一次释放，持续无候选时仍在前台有界重试', async t => {
  let capture = 0
  const valve = monitorPressure(t, async () => memory(++capture, 4))
  await valve.tick(64)
  await valve.tick(29_000)
  valve.ctx.cap = 2
  valve.refreshCap()
  await valve.tick(1_000)
  await valve.tick(0)
  valve.ctx.mountedIds = ['local', 'b', 'c']
  valve.ctx.lastInputAt = { b: Date.now(), c: Date.now() }
  await valve.tick(250)
  await valve.tick(250)
  assert.deepEqual(valve.releases, ['a'])
  assert.deepEqual(valve.capReleases, [])
  await valve.tick(1_500)
  valve.ctx.lastInputAt = {}
  await valve.tick(9_999)
  assert.deepEqual(valve.capReleases, [])
  await valve.tick(1)
  assert.deepEqual(valve.capReleases, ['b'])
  valve.ctx.mountedIds = ['local', 'c']
  valve.refreshCap()
  await valve.tick(1_500)
  assert.deepEqual(valve.capReleases, ['b'])
})

for (const prior of ['压力', '硬上限'] as const) {
  test(`新压力样本接管队列时，仍与上次${prior}释放错开至少 250ms`, async t => {
    let capture = 0
    const valve = monitorPressure(t, async () => memory(++capture, 4))
    await valve.tick(64)
    if (prior === '压力') {
      await valve.tick(30_000)
      // 持续切换让第二次采样的首个释放推迟到第三次采样前 100ms。
      for (let index = 0; index < 20; index++) {
        valve.view.select(index % 2 === 0 ? 'c' : 'local', true)
        await valve.tick(1_420)
      }
      valve.view.select('c', true)
    } else {
      await valve.tick(28_400)
      valve.ctx.cap = 3
      valve.refreshCap()
    }
    await valve.tick(1_500)
    assert.deepEqual(prior === '压力' ? valve.releases : valve.capReleases, ['a'])
    valve.ctx.mountedIds = ['local', 'b', 'c']
    valve.refreshCap()
    await valve.tick(100)
    assert.equal(capture, prior === '压力' ? 3 : 2)
    await valve.tick(149)
    assert.deepEqual([...valve.capReleases, ...valve.releases], ['a'])
    await valve.tick(1)
    assert.deepEqual([...valve.capReleases, ...valve.releases], ['a', 'b'])
  })
}
