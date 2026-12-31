/**
 * 仪器锁：
 * 徽标计数必须可回读、通知的**每一个决定**（含"没有桥"这次）必须可查，且账本记的是
 * **主进程回执**而不是"我们调用了通知"——负断言只有配上同一次运行内的正对照
 * 才有意义，而正对照要求看见主进程的诚实结果。
 *
 * Run directly: node test/session-state/notification-ledger.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  createNotificationLedger,
  notificationLedger,
  publishBadgeCount,
  publishNotificationInstrument,
} from '../../src/notifications/ledger.ts'

const APP = readFileSync(fileURLToPath(new URL('../../src/App.tsx', import.meta.url)), 'utf8')
const APP_LINES = APP.split('\n')
// 唯一组装点（emitSessionNotification）已随通知投影簇抽到命名 hook
// （use-notifications.ts）；决策账本与单组装点锁跨 App + 该 hook 取并集
// （数量锁仍是"全 frame 恰好一次"）。
const NOTIFICATIONS_HOOK = readFileSync(
  fileURLToPath(new URL('../../src/app-hooks/use-notifications.ts', import.meta.url)), 'utf8') + '\n' + readFileSync(
  fileURLToPath(new URL('../../src/app-hooks/use-notification-delivery.ts', import.meta.url)), 'utf8')
const NOTIFICATIONS_LINES = NOTIFICATIONS_HOOK.split('\n')
const FRAME = APP + '\n' + NOTIFICATIONS_HOOK
// 徽标推送 effect 簇是命名 hook；锁钉在该 hook（App 内不可渲染测试，
// hook 的行为由窗口桥面在真机验证）。
const BADGE_HOOK = readFileSync(
  fileURLToPath(new URL('../../src/app-hooks/use-badge-count.ts', import.meta.url)),
  'utf8',
)
const BADGE_PROJECTION = readFileSync(
  fileURLToPath(new URL('../../src/badge-projection.ts', import.meta.url)), 'utf8')

function entry(decision: 'sent' | 'suppressed' | 'skipped', extra: Partial<Record<string, unknown>> = {}) {
  return { at: 1, sourceId: 'local', sessionId: 's1', kind: 'complete', requireHidden: false, decision, ...extra } as never
}

test('every decision also lands in the one incident ring (run identity excluded when absent)', () => {
  const ledger = createNotificationLedger()
  ledger.record({
    at: 5,
    sourceId: 'gateway-a',
    sessionId: 's1',
    kind: 'complete',
    watermark: 9,
    requireHidden: true,
    decision: 'suppressed',
    error: 'on-screen',
  } as never)
  const view = Reflect.get(globalThis, '__dshChamberIncident') as {
    entries(): readonly Record<string, unknown>[]
  }
  const last = view.entries().at(-1)
  assert.equal(last?.source, 'renderer')
  assert.equal(last?.kind, 'notification-suppressed')
  assert.equal(last?.symptom, 'complete')
  assert.equal(last?.action, 'suppressed')
  assert.equal(last?.sessionId, 's1')
  assert.equal(last?.sourceId, 'gateway-a')
  assert.ok(String(last?.detail).includes('on-screen'))
  assert.ok(String(last?.detail).includes('watermark=9'))
})

test('the ledger counts decisions and is bounded, and its snapshots are copies', () => {
  const ledger = createNotificationLedger({ limit: 3 })
  ledger.record(entry('sent'))
  ledger.record(entry('suppressed', { error: 'duplicate' }))
  ledger.record(entry('skipped', { error: 'no-notification-bridge' }))
  ledger.record(entry('sent'))
  assert.deepEqual(ledger.counts(), { sent: 2, suppressed: 1, skipped: 1 })
  assert.equal(ledger.total(), 4, 'counters count every decision even when entries evict')
  assert.equal(ledger.entries().length, 3)
  assert.equal(ledger.entries()[0].error, 'duplicate', 'oldest entry evicted')
  const counts = ledger.counts()
  counts.sent = 99
  assert.equal(ledger.counts().sent, 2, 'counters snapshot is a copy')
})

test('the instruments publish once and stay live views', () => {
  const host: Record<string, unknown> = {}
  publishNotificationInstrument(host)
  const first = host.__dshChamberNotifications
  publishNotificationInstrument(host)
  assert.equal(host.__dshChamberNotifications, first, 'idempotent')
  publishBadgeCount(7, host)
  assert.equal(host.__dshChamberBadgeCount, 7)
  const instrument = first as { counts(): { sent: number } }
  // "stay live views"：发布后再记一条必须被同一对象看见（delta，避免与进程级单例污染）。
  const before = instrument.counts().sent
  notificationLedger.record(entry('sent'))
  assert.equal(instrument.counts().sent, before + 1, 'the published instrument must be a live view, not a publish-time snapshot')
})

test('the badge hook publishes the dispatched count next to the projection', () => {
  // goal-aware v5 §4：投影输入是**合并后**的 runtime（badgeSuppressionFacts 把它折成
  // 行脸的 presented），发布点仍必须紧邻同一次投影。
  // 归档排除集同批过桥（归档行永不呈现完成未读，design 19 §3.7）。
  assert.match(BADGE_HOOK, /const count = countFor\(\{ servers, correctionArms, archiveEcho \}\)[\s\S]{0,220}?publishBadgeCount\(count\)/)
  // 压制位只有一个来源：行脸的 completedVisible（徽标不复述 pending/运行/子代理/goal 阶梯）。
  assert.match(BADGE_PROJECTION, /presented: sessionRowState\(\{/, 'the suppression bit IS the row face answer')
  assert.doesNotMatch(BADGE_PROJECTION, /goalActive:|subagentActivity: subagentActivityOf/, 'no second copy of the priority ladder in the badge path')
  // 运行中压制读**与行尾同一位**：聚合投影的 session.running（facts-only 来源的合并行没有
  // running）——直接读 report 行的 running 会把那一类来源的运行期蓝点点亮成 Dock 气泡。
  assert.match(BADGE_PROJECTION, /runningSessions: Record<string, ReadonlySet<string>>/,
    'the running set is a first-class input, never read off the merged row')
  assert.match(BADGE_HOOK, /\[servers, correctionArms, archiveEcho, countFor, badgeRetry, retryLimit, retryMs\]/,
    'running-only flips must re-run the projection effect (a missing dep silently freezes the badge)')
  assert.doesNotMatch(BADGE_PROJECTION, /row\.running === true \? \{ running: true \}/,
    'the channel running bit must not be the suppression source (row/badge parity)')
  assert.match(BADGE_PROJECTION, /projectRunningSessionIds\(projection\)/, 'the running set comes from the same source projection the rows read')
  assert.match(APP, /useBadgeCount\(\{\s*servers,/u, 'the hook receives the merged projection')
})

test('every notification decision is recorded — including the no-bridge case', () => {
  assert.match(NOTIFICATIONS_HOOK, /if \(bridge === undefined\) \{\s*settle\('retryable', 'no-notification-bridge'\)/)
  assert.match(NOTIFICATIONS_HOOK, /decision: outcome === 'shown' \? 'sent' : outcome === 'suppressed' \? 'suppressed' : 'skipped'/)
  assert.match(NOTIFICATIONS_HOOK, /error => settle\('retryable', String\(error\)\)/)
  assert.match(NOTIFICATIONS_HOOK, /notificationOutboxRef\.current\.settle\(attempt, outcome\)/)
  assert.match(FRAME, /publishNotificationInstrument\(\)/)
})

test('the ledger records the MAIN-PROCESS result, and notify is still called exactly once', () => {
  // 账本读的是回执（shown/error），不是"调用了"。
  assert.doesNotMatch(FRAME, /notificationLedger\.record\(\{\s*\.\.\.ledgerBase,\s*decision: 'sent' \}\)/)
  // 单组装点锁：去掉注释行后 bridge.notify( 在 App + 投影 hook 的并集里只出现一次。
  // 注释行两种形态都要剔除：行注释 `//` 与块注释体 `*`（文档注释里也会提到这个调用）。
  const calls = [...APP_LINES, ...NOTIFICATIONS_LINES].filter(line => {
    const trimmed = line.trimStart()
    return !trimmed.startsWith('//') && !trimmed.startsWith('*') && line.includes('bridge.notify(')
  })
  assert.equal(calls.length, 1, calls.join(' | '))
})
test('the reconcile counters are independent from the three-value decision counts', () => {
  const ledger = createNotificationLedger({ limit: 2 })
  ledger.record(entry('sent', { origin: 'goal-outcome', pendingAge: 42 }))
  ledger.countReconcile('held')
  ledger.countReconcile('held')
  ledger.countReconcile('flushed')
  ledger.countReconcile('voided')
  ledger.countReconcile('dropped')
  ledger.countReconcile('deferred')
  assert.deepEqual(
    ledger.reconcileCounts(),
    { held: 2, flushed: 1, voided: 1, dropped: 1, deferred: 1 },
    '投影处置独立计数（v5 §6.5）',
  )
  assert.deepEqual(ledger.counts(), { sent: 1, suppressed: 0, skipped: 0 }, '三值计数不被处置计数污染')
  assert.equal(ledger.total(), 1, 'total 契约不变')
  assert.equal(ledger.entries()[0].origin, 'goal-outcome', '¤origin¤ 诊断随 entry 保留')
  assert.equal(ledger.entries()[0].pendingAge, 42, 'pendingAge 诊断随 entry 保留')
  const snapshot = ledger.reconcileCounts()
  snapshot.held = 99
  assert.equal(ledger.reconcileCounts().held, 2, '计数快照是副本')
})

test('the instrument exposes the held counter for the acceptance positive-control read-back', () => {
  const host: Record<string, unknown> = {}
  publishNotificationInstrument(host)
  const instrument = host.__dshChamberNotifications as {
    held(): number
    reconcile(): { held: number }
  }
  const before = instrument.held()
  notificationLedger.countReconcile('held')
  assert.equal(instrument.held(), before + 1)
  assert.equal(instrument.reconcile().held, before + 1)
})
