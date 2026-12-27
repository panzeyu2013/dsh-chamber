/**
 * 生产端锁（能力一览）：侧栏消费 `server.sessionFacts`（四级文案级联 +
 * `data-chamber-facts-mode`），桌面侧必须把它投影到聚合条目上，否则属性恒为
 * undefined、能力说明永不出现。本用例既锁映射语义（含"陈旧不得说成 full"、
 * "无快照不得臆造 full"），也锁**跨包词汇一致**。
 *
 * Run directly: node test/session-state/session-facts-mode.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SOURCE_PHASE_UNKNOWN } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { sourceSessionFactsMode } from '../../src/session-facts-mode.ts'

// 投影本体（deriveServers/entry 字面量）已迁到 host/servers.ts；锁跟随实现落点。
const SERVERS = readFileSync(fileURLToPath(new URL('../../src/host/servers.ts', import.meta.url)), 'utf8')
const SIDEBAR = readFileSync(
  fileURLToPath(new URL('../../../dsh-chamber-client-core/src/aggregate-contracts.ts', import.meta.url)),
  'utf8',
)

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    verdict: 'ok', degradation: null, hostState: 'ready',
    serviceable: true, stale: false, cursor: 1, rows: {}, read: null, lastEventAt: 1,
    ...overrides,
  } as never
}

test('the mapping covers the four sidebar modes and never invents a mode', () => {
  assert.equal(sourceSessionFactsMode(undefined), undefined, '无快照 ⇒ 未知，不臆造 full')
  assert.equal(sourceSessionFactsMode(snapshot()), 'full')
  assert.equal(sourceSessionFactsMode(snapshot({ degradation: 'unavailable' })), 'degraded')
  assert.equal(sourceSessionFactsMode(snapshot({ verdict: 'degraded' })), 'degraded')
  assert.equal(sourceSessionFactsMode(snapshot({ verdict: 'legacy-gateway', degradation: 'legacy-gateway' })), 'legacy')
  assert.equal(sourceSessionFactsMode(snapshot({ verdict: 'degraded', degradation: 'watcher-disabled' })), 'disabled')
})

test('stale or unserviceable facts can never be reported as full', () => {
  assert.equal(sourceSessionFactsMode(snapshot({ stale: true })), 'degraded', '流断/静默/断连 ⇒ 受限')
  assert.equal(sourceSessionFactsMode(snapshot({ serviceable: false })), 'degraded', '不可服务 ⇒ 受限')
  // 关掉观察者的优先级高于 legacy：那台网关明确没有这条能力。
  assert.equal(sourceSessionFactsMode(snapshot({ verdict: 'legacy-gateway', degradation: 'watcher-disabled' })), 'disabled')
})

test('the source projection maps the mode onto every aggregate entry, after the entry literal', () => {
  assert.match(SERVERS, /presentedSessionFactsMode\(\s*sourceSessionFactsMode\(sessionFacts\[id\]\),/)
  // 事实权威门（design 19 §3.5）投影仍是两步：probe 档位 → producer 权威门（载波瞬态才压）。
  assert.match(SERVERS, /const presentedFactsMode = presentedSessionFactsMode\(/)
  assert.match(SERVERS, /sessionFacts\[id\],/)
  // 判据除了 producer 行在场，还必须带上该来源自身的 connected（断连来源的 producer 行
  // 只是上次已知状态，不得压掉 observer）——见 design 19 §3.5。
  assert.match(SERVERS, /producerOwnsSessionFacts\(runtimeFacts\[id\], connected, now\)/)
  assert.match(SERVERS, /const cacheKey: readonly unknown\[\] = \[[\s\S]*?presentedFactsMode,/)
  assert.match(SERVERS, /if \(presentedFactsMode !== undefined\) entry\.sessionFacts = presentedFactsMode/)
  // 位置纪律：赋值必须在 entry 字面量之后（TDZ），且在 push 帮助函数内（local/远端/网关全覆盖）。
  const entryLiteral = SERVERS.indexOf('const entry: ChamberServerAggregate = {')
  const assignment = SERVERS.indexOf('entry.sessionFacts = presentedFactsMode')
  assert.ok(entryLiteral > 0 && assignment > entryLiteral, 'assignment must come after the entry literal')
})

test('投影缺席不得折成 idle：App 必须发布侧栏的 SOURCE_PHASE_UNKNOWN（跨包单源）', () => {
  assert.equal(SOURCE_PHASE_UNKNOWN, 'unknown', '常量必须由侧栏 shared 单源导出')
  assert.match(SERVERS, /SOURCE_PHASE_UNKNOWN,/, '投影模块必须 import 该常量，而不是本地再写一个字面量')
  assert.match(
    SERVERS,
    /remoteStatus\[statusKey\]\?\.phase \?\? SOURCE_PHASE_UNKNOWN/,
    '远端投影缺席必须发布 unknown——idle 是"手动断开"的合法事实，折叠会把未知说成未连接',
  )
  assert.equal(
    /remoteStatus\[statusKey\]\?\.phase \?\? 'idle'/.test(SERVERS),
    false,
    "旧的 ?? 'idle' 折叠不得复活",
  )
})

test('the two packages agree on the mode vocabulary (cross-package lock)', () => {
  const sidebarUnion = (SIDEBAR.match(/export type SourceSessionFactsMode = ([^\n]+)/) ?? [])[1] ?? ''
  const rendererUnion = readFileSync(
    fileURLToPath(new URL('../../src/session-facts-mode.ts', import.meta.url)),
    'utf8',
  )
  const modes = (text: string): string[] => (text.match(/'([a-z]+)'/g) ?? []).map(m => m.replace(/'/g, ''))
  assert.deepEqual(
    modes(rendererUnion).slice(0, 4).sort(),
    modes(sidebarUnion).sort(),
    'renderer 的结构性联合必须与侧栏联合逐个相同（改名即红）',
  )
})
