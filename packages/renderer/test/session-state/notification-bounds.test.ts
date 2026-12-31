/**
 * 通知 durable 表内存上界（design 19 §3.2.4「卫生上界」，M1 修复）：
 *  - notification-bounds 的尾截断/水位 LRU helper 与落盘 prune 同规；
 *  - complete-ledger 构造期与四个写点把内存表收敛到同一上界；
 *  - notification-store load 对 v1 载荷只裁内存、不写盘；save 仍幂等兜底，
 *    save→load 内容一致、第二次落盘起逐字节稳定（load 会把带 goalId 的 pending 键序归一）；
 *  - hasDurable 覆盖每个落盘载荷表，页内水位与易失表不算；纯页内推进不排盘。
 * 变异自检：把 helper 改成 no-op（tailSessionTable 恒返回原表）时本文件必须红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  NOTIFICATION_MAX_SESSIONS_PER_SOURCE,
  tailOutcomeTable,
  tailSessionTable,
} from '../../src/notifications/bounds.ts'
import { createCompleteLedger } from '../../src/complete-ledger.ts'
import { reconcile, type CompletionObservation } from '../../src/notifications/projection.ts'
import {
  applyObservationBatch,
  type CompletionSink,
  type ObservationBatch,
} from '../../src/completion-observation.ts'
import {
  NOTIFICATIONS_V1_KEY,
  loadNotifications,
  pruneNotificationPayload,
  saveNotifications,
  type NotificationStorageLike,
} from '../../src/notifications/store.ts'

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial))
  const writes: string[] = []
  const storage: NotificationStorageLike = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); writes.push(key) },
    removeItem: (key) => { data.delete(key) },
  }
  return { storage, data, writes }
}

/** applyObservationBatch 只读 batch 的元数据/观测；state 由调用方持有。 */
function batchOf(observations: CompletionObservation[]): ObservationBatch {
  return {
    state: undefined as unknown as ObservationBatch['state'],
    generation: 1,
    generationChanged: false,
    freshState: false,
    observations,
    forgotten: [],
    fenceSeeds: [],
  }
}

const sessionTable = (n: number, prefix = 'session-') => {
  const out: Record<string, string> = {}
  for (let i = 0; i < n; i += 1) out[prefix + i] = 'host:run-' + i
  return out
}

test('the durable-table bound constant is 500 (single shared source)', () => {
  assert.equal(NOTIFICATION_MAX_SESSIONS_PER_SOURCE, 500)
})

test('tailSessionTable keeps the newest tail per source and never reorders', () => {
  const table = { a: sessionTable(4), b: sessionTable(2), empty: {} }
  const bounded = tailSessionTable(table, 2)
  assert.deepEqual(Object.keys(bounded), ['a', 'b'])
  assert.deepEqual(Object.keys(bounded.a!), ['session-2', 'session-3'])
  assert.equal(Object.keys(bounded.b!).length, 2)
  // under the bound returns the SAME reference (no needless churn)
  assert.equal(tailSessionTable(bounded, 2), bounded)
  assert.deepEqual(tailSessionTable(table, 0), {})
})

test('in-memory eviction matches the persisted order for numeric ids and updates', () => {
  const ledger = createCompleteLedger({ s: sessionTable(500) })
  const old = ledger.notifiedRunTable()
  ledger.setNotifiedRun('s', 'session-0', 'host:run-replacement')
  ledger.setNotifiedRun('s', '42', 'host:run-integer')
  assert.equal(ledger.notifiedRun('s', '42'), undefined)
  assert.equal(ledger.notifiedRun('s', 'session-0'), 'host:run-replacement')
  ledger.setNotifiedRun('s', 'new', 'host:run-new')
  assert.equal(ledger.notifiedRun('s', 'session-0'), undefined)
  assert.equal(old.s!['session-0'], 'host:run-0')
  assert.deepEqual(ledger.notifiedRunTable(), tailSessionTable({ s: { ...old.s, new: 'host:run-new' } }))
})

test('tailOutcomeTable keeps the highest watermarks with goalId ascending tie-break', () => {
  const table = {
    s: { g1: 1, g2: 5, g3: 5, g4: 2 },
  }
  assert.deepEqual(tailOutcomeTable(table, 3), { s: { g2: 5, g3: 5, g4: 2 } })
  assert.deepEqual(tailOutcomeTable({ s: { g1: 1, g2: 5, g3: 5, g4: 5 } }, 2), { s: { g2: 5, g3: 5 } },
    'equal watermarks truncate by goalId ascending, not descending')
  assert.deepEqual(tailOutcomeTable({ s: { a: 1, b: 2 } }, 0), {})
})

test('pruneNotificationPayload keeps its old semantics through the shared helpers', () => {
  const payload = {
    v: 1 as const,
    notifiedRuns: { s: sessionTable(600) },
    pending: { s: { 'session-0': { at: 1 }, 'session-1': { at: 2 }, 'session-2': { at: 3 } } },
    outcomes: { s: { g1: 1, g2: 9, g3: 7 } },
  }
  const pruned = pruneNotificationPayload(payload, 2)
  assert.deepEqual(Object.keys(pruned.notifiedRuns.s!), ['session-598', 'session-599'])
  assert.deepEqual(Object.keys(pruned.pending!.s!), ['session-1', 'session-2'])
  assert.deepEqual(pruned.outcomes!.s, { g2: 9, g3: 7 })
  // prune is pure: input unchanged
  assert.equal(Object.keys(payload.notifiedRuns.s!).length, 600)
})

test('the ledger bounds all four durable tables at every write point', () => {
  const ledger = createCompleteLedger()
  const N = NOTIFICATION_MAX_SESSIONS_PER_SOURCE + 1
  const expected = Array.from({ length: NOTIFICATION_MAX_SESSIONS_PER_SOURCE }, (_unused, index) => 'session-' + (index + 1))
  for (let i = 0; i < N; i += 1) {
    ledger.setNotifiedRun('source-a', 'session-' + i, 'host:run-' + i)
    ledger.setNotifiedWatermark('source-a', 'session-' + i, 'complete', i + 1)
    ledger.setPending('source-a', 'session-' + i, { at: Date.now() })
    ledger.setOutcome('source-a', 'goal-' + i, i + 1)
  }
  assert.deepEqual(Object.keys(ledger.notifiedRunTable()['source-a']!), expected)
  assert.deepEqual(Object.keys(ledger.state().notified['source-a']!), expected)
  assert.deepEqual(Object.keys(ledger.pendingTable()['source-a']!), expected)
  // outcomes keep the 500 highest watermarks: goal-0(watermark 1) is dropped, goal-1..500 survive.
  assert.equal(ledger.outcomesTable()['source-a']!['goal-0'], undefined)
  assert.equal(ledger.outcomesTable()['source-a']!['goal-500'], 501)
  assert.equal(Object.keys(ledger.outcomesTable()['source-a']!).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  // other sources are independent
  ledger.setNotifiedRun('source-b', 'other', 'host:run-b')
  assert.deepEqual(Object.keys(ledger.notifiedRunTable()['source-b']!), ['other'])
})

test('the ledger trims oversized persisted tables at construction', () => {
  const N = NOTIFICATION_MAX_SESSIONS_PER_SOURCE + 1
  const runs: Record<string, Record<string, string>> = { s: sessionTable(N) }
  const pending: Record<string, Record<string, { at: number }>> = { s: {} }
  const outcomes: Record<string, Record<string, number>> = { s: {} }
  for (let i = 0; i < N; i += 1) {
    pending.s['session-' + i] = { at: Date.now() }
    outcomes.s['goal-' + i] = i + 1
  }
  const ledger = createCompleteLedger(runs, { pending, outcomes })
  assert.equal(Object.keys(ledger.notifiedRunTable().s!).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  assert.deepEqual(Object.keys(ledger.notifiedRunTable().s!).slice(0, 2), ['session-1', 'session-2'])
  assert.equal(Object.keys(ledger.pendingTable().s!).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  assert.equal(Object.keys(ledger.outcomesTable().s!).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  assert.equal(ledger.outcomesTable().s!['goal-0'], undefined)
})

test('the ledger trims oversized persisted watermarks at construction', () => {
  const N = NOTIFICATION_MAX_SESSIONS_PER_SOURCE + 1
  const watermarks: Record<string, Record<string, { complete: number }>> = { s: {} }
  for (let i = 0; i < N; i += 1) watermarks.s['session-' + i] = { complete: i + 1 }
  const ledger = createCompleteLedger(watermarks)
  const kept = ledger.notifiedTable().s ?? {}
  assert.equal(Object.keys(kept).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  assert.equal(kept['session-0'], undefined, 'oldest watermark row is evicted')
  assert.ok(kept['session-' + (N - 1)] !== undefined, 'newest watermark row is kept')
})

test('loadNotifications bounds the in-memory payload without writing it back', () => {
  const oversized = {
    v: 1,
    notifiedRuns: { s: sessionTable(700) },
    pending: {},
    outcomes: {},
  }
  const { storage, writes, data } = fakeStorage({ [NOTIFICATIONS_V1_KEY]: JSON.stringify(oversized) })
  const loaded = loadNotifications(storage)
  assert.equal(Object.keys(loaded.notifiedRuns.s!).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  // load must not write the pruned payload back (roster-gate safe: no boot write)
  assert.deepEqual(writes, [])
  assert.equal(JSON.parse(data.get(NOTIFICATIONS_V1_KEY)!).notifiedRuns.s['session-0'], 'host:run-0')
})

test('reconcile bounds notified, pending and outcomes as sessions arrive', () => {
  const ledger = createCompleteLedger()
  const obs = (sessionId: string, watermark: number): CompletionObservation => ({
    sourceId: 'source-p',
    sessionId,
    generation: 1,
    running: 'idle',
    subagents: 'idle',
    goal: 'unknown',
    candidate: { watermark, evidence: 'facts-watermark' },
    baseline: false,
    boot: 'same',
  })
  for (let i = 0; i < 600; i += 1) reconcile(ledger.state(), obs('session-' + i, i + 1), 10)
  const notifiedRows = ledger.state().notified['source-p'] ?? {}
  assert.equal(Object.keys(notifiedRows).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE,
    'reconcile notified table must keep exactly the 500/source window')
  assert.equal(notifiedRows['session-0'], undefined, 'oldest notified session is evicted')
  assert.ok(notifiedRows['session-599'] !== undefined, 'newest notified session is kept')
  // Real hold → flush, with a different goal per session and a full pending window.
  const goals = createCompleteLedger()
  const observeGoal = (i: number, phase: 'active' | 'complete'): CompletionObservation => ({
    ...obs('session-' + i, i + 1),
    goal: { goalId: 'g-' + i, revision: 1, phase, activation: 'armed', updatedAt: 1000 + i },
  })
  for (let i = 0; i <= 500; i += 1) reconcile(goals.state(), observeGoal(i, 'active'), 10)
  assert.equal(Object.keys(goals.pendingTable()['source-p']!).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  assert.equal(goals.pendingEntry('source-p', 'session-0'), undefined)
  goals.setOutcome('source-p', 'old', 1)
  for (let i = 1; i <= 500; i += 1) reconcile(goals.state(), observeGoal(i, 'complete'), 11)
  assert.equal(goals.pendingTable()['source-p'], undefined)
  assert.equal(Object.keys(goals.outcomesTable()['source-p']!).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  assert.equal(goals.outcomeWatermark('source-p', 'old'), undefined)
  assert.equal(goals.outcomeWatermark('source-p', 'g-500'), 1500)
})

test('single-source writes never enumerate another source’s rows', () => {
  let scans = 0
  const track = <T extends object>(rows: T) => new Proxy(rows, {
    ownKeys(target) { scans++; return Reflect.ownKeys(target) },
  })
  const ledger = createCompleteLedger()
  const state = ledger.state()
  state.notified.other = track({ x: { complete: 1 } })
  state.pending.other = track({ x: { at: 1 } })
  state.outcomes.other = track({ g: 1 })
  ledger.setPending('src', 'x', { at: 2 })
  ledger.setOutcome('src', 'g', 2)
  ledger.setNotifiedWatermark('src', 'x', 'complete', 2)
  reconcile(state, {
    sourceId: 'src', sessionId: 'y', generation: 1, running: 'idle', subagents: 'idle',
    goal: 'unknown', baseline: false, boot: 'same', candidate: { watermark: 3, evidence: 'facts-watermark' },
  }, 10)
  assert.equal(scans, 0)
})

test('one observation batch retires sessions, preserves snapshots and processes duplicate fence seeds in order', () => {
  const ledger = createCompleteLedger()
  const state = ledger.state()
  const ids = ['a', 'b', 'c', 'kept']
  state.pending.src = { a: { at: 1 }, b: { at: 2 }, kept: { at: 3 } }
  state.armed.src = new Set(ids)
  state.armedFloor.src = { a: 1, b: 2, c: 3, kept: 4 }
  state.goalKnown.src = new Set(ids)
  state.settleFence.src = {
    a: { boundary: 2 }, b: { boundary: 2 }, c: { boundary: 2 },
    kept: { boundary: 5 },
  }
  for (const id of ids) ledger.markRuntimeSettled('src', id, undefined)
  ledger.setNotifiedWatermark('src', 'a', 'complete', 10)
  ledger.setOutcome('src', 'g', 10)
  ledger.setNotifiedRun('src', 'b', 'host:run-b')
  const before = { ...state }
  const settled = ledger.runtimeSettled('src')
  const persists: boolean[] = []
  const sink: CompletionSink = {
    emitNotification: () => assert.fail('no observations'),
    countDisposition: () => assert.fail('no observations'),
    persist: immediate => { persists.push(immediate) },
  }
  applyObservationBatch({ ledger, sourceId: 'src', sink, batch: {
    ...batchOf([]), forgotten: ['a', 'b', 'a', 'absent'],
    fenceSeeds: [
      { sessionId: 'a', watermark: 1 },
      { sessionId: 'c', watermark: 2 }, { sessionId: 'c', watermark: 3 }, { sessionId: 'c', watermark: 1 },
      { sessionId: 'kept', watermark: 4 }, { sessionId: 'kept', watermark: 1 },
    ],
  } })
  assert.deepEqual(persists, [true])
  assert.deepEqual(state.pending.src, { kept: { at: 3 } })
  assert.deepEqual(state.settleFence.src, { kept: { boundary: 5, seededSince: 4 } })
  assert.deepEqual(state.armedFloor.src, { c: 3, kept: 4 })
  assert.deepEqual([...state.armed.src!], ['c', 'kept'])
  assert.deepEqual([...state.goalKnown.src!], ['c', 'kept'])
  assert.deepEqual([...ledger.runtimeSettled('src').keys()], ['c', 'kept'])
  assert.equal(ledger.notifiedRun('src', 'b'), 'host:run-b')
  assert.equal(state.outcomes, before.outcomes)
  assert.equal(state.notified, before.notified)
  assert.ok(before.armed.src!.has('a') && before.pending.src!.a && before.settleFence.src!.a && settled.has('a'))
  const stable = { ...state }
  ledger.forgetSessions('src', ['absent'])
  ledger.seedSettleFences('src', [{ sessionId: 'kept', watermark: 3 }])
  for (const key of Object.keys(stable) as (keyof typeof stable)[]) assert.equal(state[key], stable[key])
})

test('forgetSessions clears the volatile native-settled attribution for that session', () => {
  const ledger = createCompleteLedger()
  ledger.markRuntimeSettled('s', 'session-x', 123)
  ledger.markRuntimeSettled('s', 'session-y', 456)
  assert.deepEqual([...ledger.runtimeSettled('s').keys()].sort(), ['session-x', 'session-y'])
  ledger.forgetSessions('s', ['session-x'])
  assert.deepEqual([...ledger.runtimeSettled('s').keys()], ['session-y'])
  // 来源表项收敛后回落到共享空 Map（同一引用，不为「空」分配新表）。
  ledger.forget('s')
  assert.equal(ledger.runtimeSettled('s').size, 0)
  assert.equal(
    ledger.runtimeSettled('s'),
    ledger.runtimeSettled('never-marked'),
    '无来源表项时返回共享空 Map（同一引用）',
  )
  // withdraw (carrier generation change) also drops the volatile anchors.
  ledger.markRuntimeSettled('s', 'session-z', 789)
  ledger.withdraw('s')
  assert.equal(ledger.runtimeSettled('s').size, 0)
})

test('the projection pending/outcome writers keep the same bound', () => {
  const ledger = createCompleteLedger()
  const base = { generation: 1, running: 'idle', subagents: 'idle', baseline: false, boot: 'same' } as const
  for (let i = 0; i < 600; i += 1) {
    reconcile(ledger.state(), {
      ...base, sourceId: 'source-pending', sessionId: 'pending-' + i,
      goal: { goalId: 'goal-p-' + i, revision: 1, phase: 'active', activation: 'armed' },
      candidate: { watermark: i + 1, evidence: 'facts-watermark' },
    }, 10)
  }
  const pendingTable = ledger.pendingTable()['source-pending'] ?? {}
  assert.equal(Object.keys(pendingTable).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE,
    'reconcile writePending must keep exactly the 500/source window')
  assert.equal(pendingTable['pending-0'], undefined, 'oldest pending session is evicted')
  assert.ok(pendingTable['pending-599'] !== undefined, 'newest pending session is kept')

  const outcomeLedger = createCompleteLedger()
  for (let i = 0; i < 600; i += 1) {
    reconcile(outcomeLedger.state(), {
      ...base, sourceId: 'source-outcome', sessionId: 'outcome-' + i,
      goal: { goalId: 'goal-o-' + i, revision: 1, phase: 'active', activation: 'armed' },
      candidate: { watermark: i + 1, evidence: 'facts-watermark' },
    }, 10)
    reconcile(outcomeLedger.state(), {
      ...base, sourceId: 'source-outcome', sessionId: 'outcome-' + i,
      goal: { goalId: 'goal-o-' + i, revision: 2, phase: 'complete', updatedAt: i + 2 },
    }, 20)
  }
  const outcomeTable = outcomeLedger.outcomesTable()['source-outcome'] ?? {}
  assert.equal(Object.keys(outcomeTable).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE,
    'reconcile recordOutcome must keep exactly the 500/source window')
  assert.equal(outcomeTable['goal-o-0'], undefined, 'lowest-watermark outcome is evicted')
  assert.ok(outcomeTable['goal-o-599'] !== undefined, 'highest-watermark outcome is kept')
})

test('runtimeSettled keeps the shared per-source window', () => {
  const ledger = createCompleteLedger()
  const N = NOTIFICATION_MAX_SESSIONS_PER_SOURCE + 1
  for (let i = 0; i < N; i += 1) ledger.markRuntimeSettled('source-r', 'session-' + i, i)
  assert.equal(ledger.runtimeSettled('source-r').size, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  assert.equal(ledger.runtimeSettled('source-r').has('session-0'), false, 'oldest anchor is evicted')
  assert.equal(ledger.runtimeSettled('source-r').has('session-' + (N - 1)), true)
})

test('runtimeSettled evicts by insertion order, not by the smallest host timestamp', () => {
  const ledger = createCompleteLedger()
  ledger.markRuntimeSettled('source-r', 'old-but-newest-host-time', 999)
  for (let i = 0; i < NOTIFICATION_MAX_SESSIONS_PER_SOURCE - 1; i += 1) {
    ledger.markRuntimeSettled('source-r', 'session-' + i, i)
  }
  ledger.markRuntimeSettled('source-r', 'latest', 1_000)
  const settled = ledger.runtimeSettled('source-r')
  assert.equal(settled.size, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
  assert.equal(settled.has('old-but-newest-host-time'), false, 'first-inserted entry is evicted regardless of its host time')
  assert.equal(settled.has('session-0'), true, 'smallest host time is not the eviction key')
  assert.equal(settled.has('latest'), true)
})

test('runtimeSettled re-mark does not refresh insertion order', () => {
  const ledger = createCompleteLedger()
  for (let i = 0; i < NOTIFICATION_MAX_SESSIONS_PER_SOURCE; i += 1) ledger.markRuntimeSettled('source-r', 'session-' + i, i)
  ledger.markRuntimeSettled('source-r', 'session-0', 9_999)
  ledger.markRuntimeSettled('source-r', 'latest', 10_000)
  const settled = ledger.runtimeSettled('source-r')
  assert.equal(settled.has('session-0'), false, 're-marking an existing entry must not make it newest')
  assert.equal(settled.has('session-1'), true)
  assert.equal(settled.has('latest'), true)
})

test('the page-local notified watermark is not counted as durable', () => {
  const ledger = createCompleteLedger()
  ledger.setNotifiedWatermark('s', 'session-x', 'complete', 5)
  assert.equal(ledger.hasDurable('s'), false, 'only persisted payload keys count for retirement flushes')
})

test('save stays bounded for an oversized payload', () => {
  const { storage, data } = fakeStorage()
  const ok = saveNotifications(storage, {
    v: 1,
    notifiedRuns: { s: sessionTable(700) },
    pending: {},
    outcomes: {},
  })
  assert.equal(ok, true)
  const persisted = JSON.parse(data.get(NOTIFICATIONS_V1_KEY)!)
  assert.equal(Object.keys(persisted.notifiedRuns.s).length, NOTIFICATION_MAX_SESSIONS_PER_SOURCE)
})

test('save → load → save is content-idempotent; the second flush onward is byte-stable (load 归一 pending 键序)', () => {
  // design 19 §3.2.4：load 只裁内存不写盘；**内容**幂等（reload 不改语义、不额外写盘）。
  // 键序细节（S1 修正）：sanitizePendingTables 逐字段重建 pending 条目，键序规范成
  // at,watermark,goalId,completionSeq,absorbedSeq,deferred；内存写点顺序是
  // at,watermark,completionSeq,absorbedSeq,goalId,deferred。带 goalId 的 pending 因此
  // 首轮落盘与 reload 后重建的 JSON 键序不同（内容相等），**第二次落盘起**逐字节稳定。
  const { storage, data, writes } = fakeStorage()
  const payload = {
    v: 1 as const,
    notifiedRuns: { s: sessionTable(600) },
    pending: {
      s: {
        'session-598': { at: 1 },
        'session-599': {
          at: 2, watermark: 80, completionSeq: 77, absorbedSeq: 91, goalId: 'g1', deferred: 'subagent-busy' as const,
        },
      },
    },
    outcomes: { s: { g1: 1, g2: 9 } },
  }
  assert.equal(saveNotifications(storage, payload), true)
  const first = data.get(NOTIFICATIONS_V1_KEY)!
  assert.deepEqual(writes, [NOTIFICATIONS_V1_KEY], 'flush 只写一次 v1 键')
  // (a) save → load 内容一致：键序在 load 时归一，不按首轮字节比较。
  const loaded = loadNotifications(storage)
  assert.deepEqual(loaded, JSON.parse(first), 'load 读回的内容与盘载荷一致（pending 键序归一不影响内容）')
  // (c) load 不得写盘（避开首帧写与 roster 剪枝门）。
  assert.deepEqual(writes, [NOTIFICATIONS_V1_KEY], 'load 不得写盘（避开首帧写与 roster 剪枝门）')
  // (b) 第二次落盘起逐字节稳定：save(load(save(x))) 与再一轮 save(load(save(load(x)))) 相同。
  assert.equal(saveNotifications(storage, loaded), true)
  const second = data.get(NOTIFICATIONS_V1_KEY)!
  const reloaded = loadNotifications(storage)
  assert.equal(saveNotifications(storage, reloaded), true)
  const third = data.get(NOTIFICATIONS_V1_KEY)!
  assert.equal(third, second, '第二次落盘起逐字节相同 ⇒ reload 幂等')
})

test('hasDurable counts every payload table: pending-only and outcomes-only are durable', () => {
  // 页内水位 notified-only 不算 durable（见上面的 'the page-local notified watermark is not counted as durable'）；
  // pending/outcomes 各占一格载荷，
  // 任一有内容都必须让来源退役 flush 文件，否则重启后旧判决从磁盘复活。
  const pendingOnly = createCompleteLedger()
  pendingOnly.setPending('s', 'session-x', { at: 1 })
  assert.equal(pendingOnly.hasDurable('s'), true, 'pending 是落盘载荷')

  const outcomesOnly = createCompleteLedger()
  outcomesOnly.setOutcome('s', 'goal-x', 7)
  assert.equal(outcomesOnly.hasDurable('s'), true, 'outcomes 是落盘载荷')
})

test('a pure page-local advance does not schedule a durable write (围栏吞并负向对照)', () => {
  // 与 completion-observation.test.ts 的 G5 armed 门负向对照同源、路径独立：围栏吞并
  // （candidate ≤ boundary）只推进页内水位 notified 并清易失 settleFence，两者都不进
  // 落盘载荷（notified 不落盘、settleFence 是易失轨）。旧实现按 notified 引用变化置
  // dirty ⇒ 每次吞并都排一次无谓全量 prune+stringify；新契约下 persists 必须为空。
  const ledger = createCompleteLedger()
  ledger.state().settleFence = { 'source-p': { 'session-x': { boundary: 500 } } }
  const persists: boolean[] = []
  const sink: CompletionSink = {
    emitNotification: () => { assert.fail('a fenced candidate must not emit') },
    countDisposition: () => {},
    persist: immediate => { persists.push(immediate) },
  }
  applyObservationBatch({
    ledger,
    sourceId: 'source-p',
    sink,
    batch: batchOf([{
      sourceId: 'source-p', sessionId: 'session-x', generation: 1,
      running: 'idle', subagents: 'idle', goal: 'unknown', baseline: false, boot: 'same',
      candidate: { kind: 'complete', watermark: 300, evidence: 'facts-watermark' },
    }]),
  })
  assert.deepEqual(persists, [], '页内水位 + 易失围栏的变化不需要落盘')
  assert.equal(ledger.state().notified['source-p']?.['session-x']?.complete, 300, '页内水位照常推进')
  assert.equal(ledger.state().settleFence['source-p'], undefined, '易失围栏照常清除')
  assert.deepEqual(ledger.pendingTable(), {})
  assert.deepEqual(ledger.outcomesTable(), {})
  assert.deepEqual(ledger.notifiedRunTable(), {})
})
