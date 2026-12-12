import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AGGREGATE_UNVERIFIED_FACTS_MS,
  AggregateRefreshQueue,
  type AggregateCoverage,
  archiveSetShrink,
  commitAggregateFailure,
  commitAggregatePull,
  invalidateRemovedAggregateSources,
  isFallbackDerivedView,
  isSnapshotStale,
  repairMissingSessionRows,
  planAggregateRefreshes,
  planSessionListRefresh,
  refreshPullStillCurrent,
  retainSessionLabels,
  remoteRetiredSourceIds,
  matchingRetiredSources,
  retireSelectedSource,
  shouldRebaselineFallbackView,
  shouldDropUnverifiedRunningFacts,
  shouldRequestSessionListRefresh,
  shouldRetainPushedAggregate,
  withoutRemovedSourceIds,
  withoutRemovedSourceKeys,
} from '../../src/aggregate-refresh.ts'
import { SourceOwnershipRegistry } from '../../src/deep-link-activation.ts'
import {
  instanceBasePath,
  isChamberSourceId,
  rawInstanceIdFromSourceId,
  sourceIdForInstance,
  sourceIdForRawInstance,
} from '../../src/transport-source.ts'
import { instanceSnapshotSignature } from '@dsh-chamber/dsh-chamber-client-core'
import type { InstanceAggregate, InstanceSnapshot } from '@dsh-chamber/dsh-chamber-client-core'

// ---- commitAggregatePull ----

/** A session row as the aggregate/snapshot wire carries it, with blank defaulting false. */
const sessionRow = (sessionId: string, running = false): InstanceAggregate['sessions'][number] => ({ sessionId, running, blank: false })

/** A fallback (unary-pull) workspace row: '__cwd__:'-prefixed id, marked synthetic. */
const syntheticWorkspace = (path: string, title: string, sessionIds: string[] = []): InstanceSnapshot['workspaces'][number] =>
  ({ workspaceId: '__cwd__:' + path, path, title, sessionIds, createdAt: '', updatedAt: '', synthetic: true })

/** ok aggregate over an empty workspace/session set; `over` carries per-case state/provenance. */
const okAggregate = (archivedSessionIds: string[], archiveSetKnown = true, over: Partial<InstanceAggregate> = {}): InstanceAggregate =>
  ({ state: 'ok', workspaces: [], sessions: [], archivedSessionIds, archiveSetKnown, error: null, ...over })

const mountedAggregate: InstanceAggregate = {
  state: 'ok',
  workspaces: [{
    workspaceId: 'w-real',
    path: '/real',
    title: 'Real',
    sessionIds: ['s1'],
    createdAt: 't0',
    updatedAt: 't1',
  }],
  sessions: [sessionRow('s1', true)],
  archivedSessionIds: ['archived-1', 'archived-2'],
  error: null,
}

const fallbackSnapshot: InstanceSnapshot = {
  workspaces: [syntheticWorkspace('/real', 'Real', ['s1'])],
  sessions: [sessionRow('s1'), sessionRow('archived-1')],
  archivedSessionIds: [],
}

test('commitAggregatePull: a mounted pushed source keeps groups/archive/state; only sessions come from the fallback', () => {
  const committed = commitAggregatePull(mountedAggregate, fallbackSnapshot, true)
  assert.equal(committed.state, 'ok')
  assert.equal(committed.error, null)
  // Workspace identity and the archive set stay authoritative (mounted push).
  assert.deepEqual(committed.workspaces, mountedAggregate.workspaces)
  assert.deepEqual(committed.archivedSessionIds, mountedAggregate.archivedSessionIds)
  // Live session rows (running bits, new sessions) come from the unary pull.
  assert.deepEqual(committed.sessions, fallbackSnapshot.sessions)
})

test('commitAggregatePull: the mounted merge preserves archive-set provenance (archiveSetKnown) — a mutation pull must never flip the archive manager into the degraded branch', () => {
  // The manager's tri-state reads archiveSetKnown; the unary fallback carries
  // no archive wire source (fetchInstanceSnapshot marks the set unknown).
  // The merge preserves the flag: otherwise the first requestRefresh pull
  // after an archive action puts the source in the degraded manager view
  // ("无法列出已归档会话") until a reload.
  const authoritative: InstanceAggregate = {
    ...mountedAggregate,
    archiveSetKnown: true,
  }
  const merged = commitAggregatePull(authoritative, fallbackSnapshot, true)
  assert.equal(merged.archiveSetKnown, true, 'mounted merge keeps the authoritative provenance')
  assert.deepEqual(merged.archivedSessionIds, authoritative.archivedSessionIds)
  // An authoritative-but-EMPTY archive set must also stay "known" — [] is the
  // true "nothing archived" fact, never the degraded unknown state.
  const authoritativeEmpty: InstanceAggregate = okAggregate([], true, {
    workspaces: mountedAggregate.workspaces, sessions: mountedAggregate.sessions,
  })
  const mergedEmpty = commitAggregatePull(authoritativeEmpty, { ...fallbackSnapshot, archivedSessionIds: [] }, true)
  assert.equal(mergedEmpty.archiveSetKnown, true)
  assert.deepEqual(mergedEmpty.archivedSessionIds, [])
  // A legacy current WITHOUT the flag (pre-flag producers / not authoritative)
  // stays unknown after the merge — no provenance is invented.
  const mergedLegacy = commitAggregatePull(mountedAggregate, fallbackSnapshot, true)
  assert.equal(mergedLegacy.archiveSetKnown, false)
})

test('commitAggregatePull: the full fallback commit carries the unary\'s unknown archive-set provenance', () => {
  const committed = commitAggregatePull(undefined, { ...fallbackSnapshot, archiveSetKnown: false }, false)
  assert.equal(committed.archiveSetKnown, false)
})

test('commitAggregatePull: never-pushed / unmounted sources keep the full degraded fallback commit', () => {
  const committed = commitAggregatePull(undefined, fallbackSnapshot, false)
  assert.deepEqual(committed, { state: 'ok', ...fallbackSnapshot, error: null })
  assert.deepEqual(committed.archivedSessionIds, [])
})

test('commitAggregatePull: a mounted source without an ok aggregate falls back to the full commit (not-connected/error are authoritative states)', () => {
  const notConnected: InstanceAggregate = okAggregate([], true, { state: 'not-connected' })
  const committed = commitAggregatePull(notConnected, fallbackSnapshot, true)
  assert.deepEqual(committed, { state: 'ok', ...fallbackSnapshot, error: null })
})

test('commitAggregatePull: mounted × error-state current and mounted × never-committed (undefined) both take the full commit', () => {
  const errorState: InstanceAggregate = okAggregate([], true, { state: 'error', error: 'transient' })
  assert.deepEqual(commitAggregatePull(errorState, fallbackSnapshot, true), { state: 'ok', ...fallbackSnapshot, error: null })
  assert.deepEqual(commitAggregatePull(undefined, fallbackSnapshot, true), { state: 'ok', ...fallbackSnapshot, error: null })
})

test('commitAggregatePull: an all-synthetic current (last commit came from the fallback) keeps receiving full commits — never freezes the degraded view', () => {
  const syntheticCurrent: InstanceAggregate = okAggregate([], true, {
    workspaces: [syntheticWorkspace('/real', 'Real', ['s1'])], sessions: [sessionRow('s1')],
  })
  const committed = commitAggregatePull(syntheticCurrent, fallbackSnapshot, true)
  assert.deepEqual(committed, { state: 'ok', ...fallbackSnapshot, error: null })
})

test('commitAggregatePull: ANY synthetic row marks the current as fallback-derived (mixed sets — unreachable by construction — stay on full commits)', () => {
  const mixedCurrent: InstanceAggregate = okAggregate(['archived-1'], true, {
    workspaces: [mountedAggregate.workspaces[0] as NonNullable<InstanceAggregate['workspaces'][number]>, syntheticWorkspace('/other', 'Other', ['s2'])],
    sessions: [sessionRow('s1', true), sessionRow('s2')],
  })
  const committed = commitAggregatePull(mixedCurrent, fallbackSnapshot, true)
  assert.deepEqual(committed, { state: 'ok', ...fallbackSnapshot, error: null })
})

test('commitAggregateFailure: a mounted pushed source keeps its last aggregate (null = keep; 503 health refresh stays caller-owned)', () => {
  assert.equal(commitAggregateFailure(true, 'boom'), null)
})

test('commitAggregateFailure: never-pushed / unmounted sources get the error aggregate (first-boot error surface)', () => {
  assert.deepEqual(commitAggregateFailure(false, 'boom'), {
    state: 'error',
    workspaces: [],
    sessions: [],
    archivedSessionIds: [],
    error: 'boom',
  })
})

test('commitAggregatePull: an empty workspace set is a legitimate mounted state and is never treated as synthetic', () => {
  const emptyWorkspaces: InstanceAggregate = okAggregate(['archived-1'], true, { sessions: [sessionRow('s1', true)] })
  const committed = commitAggregatePull(emptyWorkspaces, fallbackSnapshot, true)
  assert.deepEqual(committed.workspaces, [])
  assert.deepEqual(committed.archivedSessionIds, ['archived-1'])
})

test('commitAggregatePull: identical sessions keep the aggregate identity stable (watchdog re-pulls cause no churn)', () => {
  const current: InstanceAggregate = { ...mountedAggregate, archiveSetKnown: true }
  const fallbackWithSameSessions: InstanceSnapshot = { ...fallbackSnapshot, sessions: [sessionRow('s1', true)] }
  const merged = commitAggregatePull(current, fallbackWithSameSessions, true)
  // The merged object is byte-identical to the current aggregate, so the
  // App's instanceSnapshotSignature dedupe keeps the same state object —
  // an idle watchdog re-pull never re-renders the sidebar.
  assert.deepEqual(merged, current)
})

test('commitAggregatePull preserves the authoritative pin set through a mounted unary pull (markers never flicker)', () => {
  // 置顶集只有挂载 follow 基线一条线源；unary 兜底拉取若把它丢掉，标记会在 30s 看门狗
  // 重拉时闪没。权威集必须与 workspaces/archive set 同权地穿过 mounted 合并。
  const current: InstanceAggregate = {
    ...mountedAggregate, archiveSetKnown: true, pinSetKnown: true, pinnedSessionIds: ['s1', 's9'],
  }
  const merged = commitAggregatePull(current, { ...fallbackSnapshot, sessions: mountedAggregate.sessions }, true)
  // 可达的 identity 形态：集合在场时合并必须逐字节等于 current（去重门不因此抖动）。
  assert.deepEqual(merged, current)
  assert.deepEqual(merged.pinnedSessionIds, ['s1', 's9'])
  assert.equal(merged.pinSetKnown, true)
  // 兜底派生视图（含 synthetic 行）拿完整 fallback 提交：置顶键不得从被冻结的视图漏出去，
  // 否则 cwd 团伙 + 陈旧行会挂着"权威置顶集"的名义继续渲染。
  const fallbackDerived: InstanceAggregate = { ...current, workspaces: [syntheticWorkspace('/real', 'Real', ['s1'])] }
  const degraded = commitAggregatePull(fallbackDerived, fallbackSnapshot, true)
  assert.equal(Object.hasOwn(degraded, 'pinnedSessionIds'), false)
  assert.equal(Object.hasOwn(degraded, 'pinSetKnown'), false)
  // 未推送该面的来源保持稀疏：不产出键（否则 identity 去重门每次都会看到新对象）。
  const bare = commitAggregatePull({ ...mountedAggregate }, fallbackSnapshot, true)
  assert.equal(Object.hasOwn(bare, 'pinnedSessionIds'), false)
  assert.equal(Object.hasOwn(bare, 'pinSetKnown'), false)
})

const coverage = (producers: Record<string, true> = {}): AggregateCoverage => ({ producers, status: {} })

test('watchdog × mounted-source invariant: a ready source with a complete producer is never re-pulled, and even if pulled the commit never degrades groups/archive', () => {
  // Edge path: mounted + previously ready → no unary pull at all.
  const plan = planAggregateRefreshes(['local'], new Set(['local']), coverage({ local: true }), coverage({ local: true }))
  assert.deepEqual(plan.refreshSourceIds, [])
  // Watchdog path (recency-driven, App.tsx): the pull DOES run, but the
  // commit preserves the mounted groups/archive — archived conversations
  // cannot resurface end to end.
  const committed = commitAggregatePull(mountedAggregate, fallbackSnapshot, true)
  assert.deepEqual(committed.archivedSessionIds, mountedAggregate.archivedSessionIds)
  assert.deepEqual(committed.workspaces, mountedAggregate.workspaces)
})

test('a stable ready source with a complete producer needs no unary refresh', () => {
  const plan = planAggregateRefreshes(['local'], new Set(['local']), coverage({ local: true }), coverage({ local: true }))
  assert.deepEqual(plan.refreshSourceIds, [])
  assert.deepEqual([...plan.nextReady], ['local'])
})

test('a ready source without a complete producer keeps the unary fallback', () => {
  const plan = planAggregateRefreshes(['local'], new Set(['local']), coverage({ local: true }), coverage())
  assert.deepEqual(plan.refreshSourceIds, ['local'])
  const steady = planAggregateRefreshes(['local'], plan.nextReady, coverage(), coverage())
  assert.deepEqual(steady.refreshSourceIds, [], 'the first fallback read is not repeated by every unrelated render')
})

test('disconnect then reconnect forces one pull even when the producer still owns an identical snapshot', () => {
  const disconnected = planAggregateRefreshes([], new Set(['ssh-a']), coverage({ 'ssh-a': true }), coverage({ 'ssh-a': true }))
  assert.deepEqual([...disconnected.nextReady], [])
  assert.deepEqual(disconnected.retireReads, ['ssh-a'])

  const reconnected = planAggregateRefreshes(['ssh-a'], disconnected.nextReady, coverage({ 'ssh-a': true }), coverage({ 'ssh-a': true }))
  assert.deepEqual(reconnected.refreshSourceIds, ['ssh-a'])

  const stableAgain = planAggregateRefreshes(['ssh-a'], reconnected.nextReady, coverage({ 'ssh-a': true }), coverage({ 'ssh-a': true }))
  assert.deepEqual(stableAgain.refreshSourceIds, [])
})

test('each source is planned independently across mixed connection generations', () => {
  const plan = planAggregateRefreshes(
    ['local', 'ssh-a', 'ssh-b'],
    new Set(['local', 'ssh-a']),
    coverage({ local: true, 'ssh-a': true }),
    coverage({ local: true, 'ssh-a': true, 'ssh-b': true }),
  )
  assert.deepEqual(plan.refreshSourceIds, ['ssh-b'])
})

test('unrelated health and link verification events do not restart the fallback of a ready source', () => {
  const ready = ['local', 'dsh-a', 'gateway-b']
  const proof = (owner: string, linkEpoch: number, registrationEpoch: number, revision = 1) => ({
    order: { owner, revision }, link: { state: 'healthy' as const, linkEpoch, registrationEpoch, verifiedAt: revision },
  })
  const first = { ...coverage(), localPort: 9000, status: { a: proof('a', 1, 1), b: proof('b', 1, 1) } }
  const initial = planAggregateRefreshes(ready, new Set(), undefined, first)
  assert.deepEqual(initial.refreshSourceIds, ready)
  const after = { ...first, producers: { local: true as const }, status: { ...first.status, b: proof('b', 1, 1, 2) } }
  const steady = planAggregateRefreshes(ready, initial.nextReady, first, after)
  assert.deepEqual(steady.refreshSourceIds, [])
  assert.deepEqual(steady.retireReads, [])
  const parked = planAggregateRefreshes(['local', 'dsh-a'], steady.nextReady, after, after)
  assert.deepEqual(parked.retireReads, ['gateway-b'], 'a parked route loses its outstanding reads only')
  assert.deepEqual(parked.refreshSourceIds, [])
  const recovered = planAggregateRefreshes(ready, parked.nextReady, after, after)
  assert.deepEqual(recovered.refreshSourceIds, ['gateway-b'])
  for (const changed of [proof('b', 2, 1), proof('b', 1, 2), proof('other', 1, 1)]) {
    const result = planAggregateRefreshes(ready, steady.nextReady, after, { ...after, status: { ...after.status, b: changed } })
    assert.deepEqual(result.refreshSourceIds, ['gateway-b'])
    assert.deepEqual(result.retireReads, ['gateway-b'])
  }
  const restart = planAggregateRefreshes(ready, steady.nextReady, after, { ...after, localPort: 9001 })
  assert.deepEqual(restart.refreshSourceIds, ['local'])
  assert.deepEqual(restart.retireReads, ['local'])
})

test('an independent ready edge immediately uses an idle slot while the local list stalls', async () => {
  const queue = new AggregateRefreshQueue()
  queue.enqueue(['local'])
  const starts: string[] = []
  let resume!: () => void
  const local = new Promise<void>(resolve => { resume = resolve })
  const work = queue.drain(4, async sourceId => {
    starts.push(sourceId)
    if (sourceId === 'local') await local
  })
  try {
    queue.enqueue(['ssh-late', 'ssh-late'])
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(starts, ['local', 'ssh-late'])
  } finally {
    resume()
    await work
  }
  assert.equal(queue.size, 0)
})

test('one in-flight source retains one follow-up without blocking the next eligible source', async () => {
  const queue = new AggregateRefreshQueue()
  queue.enqueue(['a', 'b'])
  const starts: string[] = []
  let resume!: () => void
  const stalled = new Promise<void>(resolve => { resume = resolve })
  const work = queue.drain(2, async sourceId => {
    starts.push(sourceId)
    if (sourceId === 'a') await stalled
  })
  try {
    queue.enqueue(['a', 'a', 'c', 'a'])
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(starts, ['a', 'b', 'c'])
    assert.equal(queue.size, 1)
  } finally {
    resume()
    await work
  }
  assert.deepEqual(starts, ['a', 'b', 'c', 'a'])
})

test('a pending source stays coalescible and cancellable until a real slot is available', async () => {
  const queue = new AggregateRefreshQueue()
  queue.enqueue(['a', 'retired', 'b'])
  const starts: string[] = []
  const work = queue.drain(1, async id => { starts.push(id) })
  queue.delete(['retired'])
  queue.enqueue(['b', 'b'])
  await work
  assert.deepEqual(starts, ['a', 'b'])
})

test('a reconnected source waits for its cancelled read, while another source takes the spare slot', async () => {
  const queue = new AggregateRefreshQueue()
  const starts: string[] = []
  const signals: AbortSignal[] = []
  let release!: () => void
  const old = new Promise<void>(resolve => { release = resolve })
  queue.enqueue(['a'])
  const work = queue.drain(2, async (id, signal) => {
    starts.push(id)
    signals.push(signal)
    if (starts.length === 1) await old
  })
  try {
    queue.enqueue(['a'])
    queue.delete(['a'])
    assert.equal(signals[0].aborted, true)
    assert.equal(queue.size, 0)
    queue.enqueue(['a', 'b'])
    // Multiple callers must share the same drain even if the requested limit changes.
    assert.equal(queue.drain(4, async () => { starts.push('second pool') }), work)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(starts, ['a', 'b'])
    assert.equal(signals[1].aborted, false)
  } finally {
    release()
    await work
  }
  assert.deepEqual(starts, ['a', 'b', 'a'])
  assert.equal(signals[2].aborted, false)
})

test('parking a link or tearing down cancels reads and removes pending hints without leaking into a new drain', async () => {
  const queue = new AggregateRefreshQueue()
  queue.enqueue(['parked', 'kept', 'waiting'])
  const signals = new Map<string, AbortSignal>()
  const failures: string[] = []
  const work = queue.drain(2, async (id, signal) => {
    signals.set(id, signal)
    await new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }, id => failures.push(id))
  queue.enqueue(['kept', 'parked'])
  queue.delete(['parked', 'waiting'])
  assert.equal(signals.get('kept')?.aborted, false)
  assert.equal(signals.get('parked')?.aborted, true)
  assert.equal(queue.size, 1)
  queue.delete(['kept'])
  await work
  assert.equal(signals.get('kept')?.aborted, true)
  assert.equal(signals.has('waiting'), false)
  assert.equal(queue.size, 0)
  assert.deepEqual(failures, [])

  const starts: string[] = []
  queue.enqueue(['kept'])
  await queue.drain(1, async id => { starts.push(id) })
  assert.deepEqual(starts, ['kept'])
})

test('a synchronous pull and a failing diagnostic can enqueue other sources without recursion or lost work', async () => {
  const queue = new AggregateRefreshQueue()
  const starts: string[] = []
  queue.enqueue(['a'])
  await queue.drain(1, id => {
    starts.push(id)
    if (id === 'a') {
      queue.enqueue(['b'])
      throw new Error('synchronous pull failure')
    }
    return Promise.resolve()
  }, () => {
    queue.enqueue(['c'])
    throw new Error('diagnostic failure')
  })
  assert.deepEqual(starts, ['a', 'b', 'c'])
})

test('AggregateRefreshQueue: N>4 sources never exceed the 4-pull cap, and every source is pulled exactly once', async () => {
  const queue = new AggregateRefreshQueue()
  const sourceIds = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10']
  queue.enqueue(sourceIds)
  let inFlight = 0
  let maxInFlight = 0
  const pulls: string[] = []
  const pull = async (sourceId: string): Promise<void> => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise(resolve => setImmediate(resolve))
    pulls.push(sourceId)
    inFlight -= 1
  }
  await queue.drain(4, pull)
  assert.equal(maxInFlight, 4, '同时最多 4 个在途（跨源行提示共享同一个帽）')
  assert.deepEqual([...pulls].sort(), [...sourceIds].sort(), '每个来源恰好拉一次')
  assert.equal(queue.size, 0)
})

test('AggregateRefreshQueue: duplicate hints of a pending source coalesce into one pull', async () => {
  const queue = new AggregateRefreshQueue()
  // 同一来源被多次提示（facts 行提示可能连发）只该产生一次拉取。
  queue.enqueue(['a'])
  queue.enqueue(['a', 'a'])
  const pulls: string[] = []
  await queue.drain(4, async (sourceId: string) => { pulls.push(sourceId) })
  assert.deepEqual(pulls, ['a'])
})

test('AggregateRefreshQueue: a new edge before the last promise settles is never lost', async () => {
  const queue = new AggregateRefreshQueue()
  queue.enqueue(['a'])
  let releaseA: () => void = () => {}
  const gateA = new Promise<void>(resolve => { releaseA = resolve })
  const pulls: string[] = []
  const wave = queue.drain(4, async (sourceId: string) => {
    if (sourceId === 'a') await gateA
    pulls.push(sourceId)
  })
  // A new edge while the first read is still pending.
  queue.enqueue(['b'])
  releaseA()
  await wave
  assert.deepEqual([...pulls].sort(), ['a', 'b'])
})

test('AggregateRefreshQueue: a rejected pull drops only its item, including during a reentrant enqueue (S5)', async () => {
  const queue = new AggregateRefreshQueue()
  queue.enqueue(['a', 'b', 'c', 'd', 'e'])
  const pulls: string[] = []
  const failures: string[] = []
  let successorQueued = false
  await queue.drain(4, async (sourceId: string) => {
    if (sourceId === 'a') {
      // 在 pull 内入队：拒绝路径若拆掉 drain，'f' 永远不会被拉。
      if (!successorQueued) { successorQueued = true; queue.enqueue(['f']) }
      throw new Error('boom')
    }
    pulls.push(sourceId)
  }, (sourceId, error) => { failures.push(sourceId + ':' + (error as Error).message) })
  assert.deepEqual([...pulls].sort(), ['b', 'c', 'd', 'e', 'f'],
    '原有项与新加入项都不丢（拒绝只丢弃失败项本身）')
  assert.deepEqual(failures, ['a:boom'], '失败项计数诊断一次；绝不重入队（无界重入队 = 活锁）')
  assert.equal(queue.size, 0)
})

test('AggregateRefreshQueue: rejections never orphan workers — the cap holds and every item is attempted (S5)', async () => {
  const queue = new AggregateRefreshQueue()
  const sourceIds = Array.from({ length: 10 }, (_, index) => 's' + String(index))
  queue.enqueue(sourceIds)
  let inFlight = 0
  let maxInFlight = 0
  const attempted: string[] = []
  await queue.drain(4, async (sourceId: string) => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      await new Promise(resolve => setImmediate(resolve))
      if (sourceId === 's0' || sourceId === 's5') throw new Error('boom')
      attempted.push(sourceId)
    } finally {
      inFlight -= 1
    }
  })
  assert.equal(maxInFlight, 4, '并发帽不因拒绝被突破（无孤儿 worker 与下一波叠加）')
  assert.deepEqual([...attempted].sort(), sourceIds.filter(id => id !== 's0' && id !== 's5').sort())
})

test('AggregateRefreshQueue: an isolated pull rejection never becomes an unhandledRejection (S5)', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const queue = new AggregateRefreshQueue()
    queue.enqueue(['x', 'y'])
    await queue.drain(4, async (sourceId: string) => {
      if (sourceId === 'x') throw new Error('boom')
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(unhandled, [], '每项隔离在 worker 内，异常不得逃成 unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('AggregateRefreshQueue: a throwing onPullFailure sink cannot reject the drain (cap/queue discipline survives a broken diagnostic)', async () => {
  const queue = new AggregateRefreshQueue()
  queue.enqueue(['a', 'b', 'c', 'd', 'e'])
  const attempted: string[] = []
  await queue.drain(2, async (sourceId: string) => {
    attempted.push(sourceId)
    if (sourceId === 'a') throw new Error('boom')
  }, () => { throw new Error('sink boom') })
  assert.deepEqual([...attempted].sort(), ['a', 'b', 'c', 'd', 'e'],
    'sink 抛错被隔离：本波与所有项仍照常拉完，drain 正常 resolve')
  assert.equal(queue.size, 0)
})

test('a disconnected source is removed before the first slot opens', async () => {
  const queue = new AggregateRefreshQueue()
  queue.enqueue(['ssh-ready', 'ssh-dropped'])
  queue.delete(['ssh-dropped'])
  const starts: string[] = []
  await queue.drain(4, async id => { starts.push(id) })
  assert.deepEqual(starts, ['ssh-ready'])
})

test('isSnapshotStale: never-pushed sources are stale (unmounted / dead push)', () => {
  assert.equal(isSnapshotStale(undefined, 1_000, 30_000), true)
})

test('isSnapshotStale: a recent push is fresh even when the producer is quiet', () => {
  assert.equal(isSnapshotStale(1_000, 30_000, 30_000), false)
  assert.equal(isSnapshotStale(1_000, 30_999, 30_000), false)
})

test('isSnapshotStale: silence past the threshold is stale (push channel presumed dead)', () => {
  assert.equal(isSnapshotStale(1_000, 31_001, 30_000), true)
})

test('transport source ids preserve the registry kind across N-ctx and proxy routing (v2, design 17 §2.1)', () => {
  const instances = [
    { id: 'east', kind: 'dsh' as const },
    { id: 'edge-west', kind: 'gateway' as const },
  ]
  assert.equal(sourceIdForInstance(instances[0]), 'dsh-east')
  assert.equal(sourceIdForInstance(instances[1]), 'gateway-edge-west')
  assert.equal(sourceIdForRawInstance('edge-west', instances), 'gateway-edge-west')
  assert.equal(sourceIdForRawInstance('local', instances), 'local')
  assert.equal(sourceIdForRawInstance('missing', instances), null)
  assert.equal(rawInstanceIdFromSourceId('dsh-east'), 'east')
  assert.equal(rawInstanceIdFromSourceId('gateway-edge-west'), 'edge-west')
  // The legacy ssh-<id> spelling keeps parsing (design 17 §2.2 — deep links
  // and older persisted source ids stay routable).
  assert.equal(rawInstanceIdFromSourceId('ssh-east'), 'east')
  assert.equal(rawInstanceIdFromSourceId('ssh-ssh-east'), 'ssh-east')
  assert.equal(rawInstanceIdFromSourceId('local'), null)
  assert.equal(instanceBasePath('gateway-edge-west'), '/api/i/gateway-edge-west')
  assert.equal(instanceBasePath('dsh-east'), '/api/i/dsh-east')
  assert.equal(instanceBasePath('ssh-east'), '/api/i/ssh-east')
})

test('chamber source-id validation accepts canonical and legacy prefixes but rejects unknown/malformed ones', () => {
  for (const sourceId of [undefined, 'local', 'dsh-east', 'ssh-east', 'gateway-west']) {
    assert.equal(isChamberSourceId(sourceId), true, String(sourceId))
  }
  for (const sourceId of ['', 'ssh-', 'gateway-', 'dsh-', 'gateway-../east', 'dsh-../east', 'http-east', '../gateway-east']) {
    assert.equal(isChamberSourceId(sourceId), false, sourceId)
    assert.throws(() => instanceBasePath(sourceId), /invalid chamber source id/)
  }
  assert.throws(() => instanceBasePath(undefined as never), /invalid chamber source id/)
  assert.throws(
    () => sourceIdForInstance({ id: '../east', kind: 'gateway' }),
    /invalid transport instance id/,
  )
  assert.throws(
    () => sourceIdForInstance({ id: 'east', kind: 'direct' as never }),
    /invalid transport kind/,
  )
})

// ---- disconnect retention + fallback-view heal ----

test('isFallbackDerivedView: only ok aggregates with synthetic rows are the degraded unary view', () => {
  assert.equal(isFallbackDerivedView(undefined), false)
  assert.equal(isFallbackDerivedView({ ...mountedAggregate }), false)
  assert.equal(isFallbackDerivedView(okAggregate([])), false, 'an EMPTY workspace set is a legitimate mounted state, never synthetic')
  assert.equal(isFallbackDerivedView(okAggregate([], true, {
    state: 'not-connected', workspaces: [syntheticWorkspace('/x', 'x')],
  })), false, 'not-connected/error states are not an ok fallback VIEW')
  assert.equal(isFallbackDerivedView(okAggregate([], true, { workspaces: [syntheticWorkspace('/x', 'x')] })), true)
})

test('shouldRetainPushedAggregate: a previously-pushed mounted source keeps its ok aggregate through a transport outage', () => {
  assert.equal(shouldRetainPushedAggregate(true, mountedAggregate), true)
  assert.equal(shouldRetainPushedAggregate(true, { ...mountedAggregate, archiveSetKnown: true }), true)
  // Legitimate empty workspaces (fresh mounted instance) stay retainable.
  assert.equal(shouldRetainPushedAggregate(true, okAggregate([])), true)
})

test('shouldRetainPushedAggregate: never-pushed / unmounted / degraded / non-ok currents are NOT retainable', () => {
  assert.equal(shouldRetainPushedAggregate(false, mountedAggregate), false, 'unmounted sources keep the fallback scope')
  assert.equal(shouldRetainPushedAggregate(true, undefined), false)
  assert.equal(shouldRetainPushedAggregate(true, okAggregate([], true, { state: 'not-connected' })), false)
  assert.equal(shouldRetainPushedAggregate(true, okAggregate([], true, { state: 'error', error: 'x' })), false)
  // A current ALREADY degraded to the fallback view is not retainable — the
  // retention prevents NEW degraded views, it must not freeze existing ones.
  assert.equal(shouldRetainPushedAggregate(true, okAggregate([], true, {
    workspaces: [syntheticWorkspace('/real', 'Real', ['s1'])], sessions: [sessionRow('s1')],
  })), false)
})

test('retention closes the ready-edge full-commit: a retained ok aggregate merges sessions-only (archive set survives the reconnect pull)', () => {
  // End-to-end shape: the aggregate that survived the
  // outage (state ok, real workspaces, archive set) meets the ready-edge
  // unary pull — the commit is the MOUNTED MERGE, never the full fallback.
  const committed = commitAggregatePull(mountedAggregate, fallbackSnapshot, true)
  assert.deepEqual(committed.archivedSessionIds, mountedAggregate.archivedSessionIds)
  assert.deepEqual(committed.workspaces, mountedAggregate.workspaces)
  assert.deepEqual(committed.sessions, fallbackSnapshot.sessions)
})

// ---- shouldRebaselineFallbackView (heal a mounted source whose
// aggregate is stuck on the degraded fallback view via a bounded ctx
// reconnect) ----

const NOW2 = 2_000_000
const BACKOFF2 = 60_000

test('shouldRebaselineFallbackView: a mounted source stuck on the fallback view reconnects when the backoff has elapsed', () => {
  assert.equal(shouldRebaselineFallbackView({
    mounted: true,
    fallbackView: true,
    lastReconnectAt: undefined,
    now: NOW2,
    reconnectBackoffMs: BACKOFF2,
  }), true)
  assert.equal(shouldRebaselineFallbackView({
    mounted: true,
    fallbackView: true,
    lastReconnectAt: NOW2 - BACKOFF2,
    now: NOW2,
    reconnectBackoffMs: BACKOFF2,
  }), true)
})

test('shouldRebaselineFallbackView: a recent reconnect holds off the next attempt (backoff window)', () => {
  assert.equal(shouldRebaselineFallbackView({
    mounted: true,
    fallbackView: true,
    lastReconnectAt: NOW2 - 1,
    now: NOW2,
    reconnectBackoffMs: BACKOFF2,
  }), false)
})

test('shouldRebaselineFallbackView: unmounted sources and healthy (non-fallback) views never arm', () => {
  assert.equal(shouldRebaselineFallbackView({
    mounted: false,
    fallbackView: true,
    lastReconnectAt: undefined,
    now: NOW2,
    reconnectBackoffMs: BACKOFF2,
  }), false, 'unmounted sources have no ctx connection to reconnect — unary fallback is their scope')
  assert.equal(shouldRebaselineFallbackView({
    mounted: true,
    fallbackView: false,
    lastReconnectAt: undefined,
    now: NOW2,
    reconnectBackoffMs: BACKOFF2,
  }), false, 'a real pushed view needs no rebaseline bounce')
})

// ---- refresh pull validity domains (create/fork latency) ----

test('a mutation-triggered pull stays committable across pushes (the interim frame cross-section must not kill it)', () => {
  assert.equal(refreshPullStillCurrent({
    mutationTag: 7,
    mutationSeq: 7,
    pollSeq: 42,
    startedPollSeq: 3,
  }), true)
})

test('a newer mutation pull supersedes an older one (same source, rapid actions)', () => {
  assert.equal(refreshPullStillCurrent({
    mutationTag: 7,
    mutationSeq: 8,
    pollSeq: 8,
    startedPollSeq: 8,
  }), false)
})

test('the not-ready sweep invalidates an in-flight mutation pull (it bumps both domains)', () => {
  assert.equal(refreshPullStillCurrent({
    mutationTag: 7,
    mutationSeq: 9,
    pollSeq: 9,
    startedPollSeq: 8,
  }), false)
})

test('an ordinary pull is still invalidated by a push or a newer pull (shared seq, unchanged semantics)', () => {
  assert.equal(refreshPullStillCurrent({
    mutationTag: undefined,
    mutationSeq: undefined,
    pollSeq: 42,
    startedPollSeq: 3,
  }), false)
  assert.equal(refreshPullStillCurrent({
    mutationTag: undefined,
    mutationSeq: undefined,
    pollSeq: 3,
    startedPollSeq: 3,
  }), true)
})

test('a mutation tag with no recorded mutation seq fails closed (defensive; unreachable in App)', () => {
  assert.equal(refreshPullStillCurrent({
    mutationTag: 5,
    mutationSeq: undefined,
    pollSeq: 5,
    startedPollSeq: 5,
  }), false)
})

test('authoritative removal invalidates a deferred unary result and same-id re-add starts clean', () => {
  const requestOwners = new SourceOwnershipRegistry()
  const oldDeferredOwner = requestOwners.renew('ssh-readd')
  const original = {
    failuresBySource: { 'ssh-readd': 4, 'ssh-keep': 1 },
    snapshotAtBySource: {
      'ssh-readd': 1_000,
      'ssh-keep': 2_000,
    },
    readySources: new Set(['ssh-readd', 'ssh-keep']),
  }

  const invalidated = invalidateRemovedAggregateSources(
    new Set(['local', 'ssh-readd', 'ssh-keep']),
    new Set(['local', 'ssh-keep']),
    original,
  )
  requestOwners.retire(invalidated.removedSourceIds)

  assert.deepEqual(invalidated.removedSourceIds, ['ssh-readd'])
  assert.equal(requestOwners.owns(oldDeferredOwner), false,
    'the old deferred pull no longer owns a resolve/reject write')
  assert.equal(invalidated.failuresBySource['ssh-readd'], undefined)
  assert.equal(invalidated.snapshotAtBySource['ssh-readd'], undefined)
  assert.equal(invalidated.readySources.has('ssh-readd'), false)

  // Unrelated sources survive byte-for-byte, and the helper never mutates the
  // caller's snapshot while deriving the authoritative transition.
  assert.equal(invalidated.failuresBySource['ssh-keep'], 1)
  assert.equal(invalidated.snapshotAtBySource['ssh-keep'], 2_000)
  assert.equal(invalidated.readySources.has('ssh-keep'), true)
  assert.equal(original.readySources.has('ssh-readd'), true)

  // A re-added pull gets a fresh object owner without retaining the removed
  // id in the active table.
  assert.equal(requestOwners.size, 0)
  const readdedOwner = requestOwners.renew('ssh-readd')
  assert.notEqual(readdedOwner, oldDeferredOwner)
  assert.equal(requestOwners.owns(oldDeferredOwner), false)
})

test('authoritative removal retires every keyed/view owner before a rapid same-id re-add', () => {
  const removed = new Set(['ssh-readd'])
  const mounted = ['local', 'ssh-readd', 'ssh-keep']
  const prewarmQueue = ['ssh-readd', 'ssh-keep']
  const keyed = {
    local: { generation: 1 },
    'ssh-readd': { generation: 7 },
    'ssh-keep': { generation: 2 },
  }

  const retiredMounted = withoutRemovedSourceIds(mounted, removed)
  const retiredPrewarm = withoutRemovedSourceIds(prewarmQueue, removed)
  const retiredKeyed = withoutRemovedSourceKeys(keyed, removed)

  assert.deepEqual(retiredMounted, ['local', 'ssh-keep'])
  assert.deepEqual(retiredPrewarm, ['ssh-keep'])
  assert.deepEqual(retiredKeyed, {
    local: { generation: 1 },
    'ssh-keep': { generation: 2 },
  })
  assert.equal(retireSelectedSource('ssh-readd', removed, 'local'), 'local')
  assert.equal(retireSelectedSource('ssh-readd', removed, null), null)

  // The following authoritative re-add only restores roster membership. It
  // cannot resurrect any old state owner; a new mount/producer must do that.
  const readdedRoster = new Set(['local', 'ssh-readd', 'ssh-keep'])
  assert.equal(readdedRoster.has('ssh-readd'), true)
  assert.equal(retiredMounted.includes('ssh-readd'), false)
  assert.equal(Object.hasOwn(retiredKeyed, 'ssh-readd'), false)

  // Inputs are immutable snapshots, so sibling owners and the caller's old
  // generation remain untouched while the transition is derived.
  assert.deepEqual(mounted, ['local', 'ssh-readd', 'ssh-keep'])
  assert.equal(keyed['ssh-readd'].generation, 7)
})

test('presentation-only same-id edit carrying no retired delta preserves renderer owners', () => {
  const noRemoval = new Set<string>()
  const mounted = ['local', 'ssh-edit']
  const keyed = { 'ssh-edit': 3 }

  assert.equal(withoutRemovedSourceIds(mounted, noRemoval), mounted)
  assert.equal(withoutRemovedSourceKeys(keyed, noRemoval), keyed)
  assert.equal(retireSelectedSource('ssh-edit', noRemoval, 'local'), 'ssh-edit')
})

test('authoritative removal delta survives two pulls that both observe the final same-id re-add', () => {
  const liveBefore = new Set(['local', 'ssh-readd'])
  // Pull A (remove) and pull B (re-add) can both resolve with this same final
  // roster, so snapshot differencing alone observes no removal.
  const finalRosterSeenByBothPulls = new Set(['local', 'ssh-readd'])
  assert.deepEqual(
    [...liveBefore].filter(sourceId => !finalRosterSeenByBothPulls.has(sourceId)),
    [],
  )

  const removalDelta = remoteRetiredSourceIds(['readd', 'readd'])
  // A raw registry generation can previously have owned either canonical v2
  // source id, or the legacy ssh-prefixed compatibility view. Retirement must
  // synchronously fence all three owners before a same-id re-add.
  assert.deepEqual([...removalDelta], ['dsh-readd', 'gateway-readd', 'ssh-readd'])
  const invalidated = invalidateRemovedAggregateSources(
    liveBefore,
    new Set([...liveBefore].filter(sourceId => !removalDelta.has(sourceId))),
    {
      failuresBySource: { 'ssh-readd': 2 },
      snapshotAtBySource: { 'ssh-readd': 100 },
      readySources: new Set(['ssh-readd']),
    },
  )
  assert.deepEqual(invalidated.removedSourceIds, ['ssh-readd'])

  // Presentation-only edits carry no retired ids and preserve the ctx.
  assert.equal(remoteRetiredSourceIds([]).size, 0)
})

// ---- archiveSetShrink / shouldRequestSessionListRefresh (design 24 §12:
// purge-completed signal + official session-list refresh coalescing) ----

test('archiveSetShrink returns exactly the ids a known ok aggregate lost to the next known snapshot', () => {
  const previous = okAggregate(['a1', 'a2', 'a3'])
  assert.deepEqual(
    archiveSetShrink(previous, { archivedSessionIds: ['a1', 'a3'], archiveSetKnown: true }),
    ['a2'],
  )
  // A full removal and an empty-next case both shrink.
  assert.deepEqual(archiveSetShrink(previous, { archivedSessionIds: [], archiveSetKnown: true }), ['a1', 'a2', 'a3'])
  // Same set or additions only = no shrink (unarchive — 0.1.7's
  // workspace/unarchiveSession — or a registry re-seed can re-add; additions
  // must never trigger).
  assert.deepEqual(archiveSetShrink(previous, { archivedSessionIds: ['a1', 'a2', 'a3', 'a4'], archiveSetKnown: true }), [])
  assert.deepEqual(archiveSetShrink(previous, { archivedSessionIds: ['a1', 'a2', 'a3'], archiveSetKnown: true }), [])
})

test('archiveSetShrink never triggers from unknown provenance or non-ok aggregates', () => {
  // The unary fallback's EMPTY unknown set is a known-degraded artifact, never
  // a shrink fact.
  assert.deepEqual(archiveSetShrink(okAggregate(['a1']), { archivedSessionIds: [], archiveSetKnown: false }), [])
  assert.deepEqual(archiveSetShrink(undefined, { archivedSessionIds: ['a1'], archiveSetKnown: true }), [])
  // A legacy aggregate without the provenance flag stays untrusted.
  assert.deepEqual(archiveSetShrink(okAggregate(['a1'], false), { archivedSessionIds: [], archiveSetKnown: true }), [])
  const notConnected: InstanceAggregate = okAggregate([], true, { state: 'not-connected' })
  assert.deepEqual(archiveSetShrink(notConnected, { archivedSessionIds: [], archiveSetKnown: true }), [])
  const errorState: InstanceAggregate = okAggregate([], true, { state: 'error', error: 'x' })
  assert.deepEqual(archiveSetShrink(errorState, { archivedSessionIds: [], archiveSetKnown: true }), [])
})

test('shouldRequestSessionListRefresh opens on absent history and reopens only past the coalescing gap', () => {
  assert.equal(shouldRequestSessionListRefresh(undefined, 1_000, 5_000), true)
  assert.equal(shouldRequestSessionListRefresh(0, 1_000, 5_000), false)
  assert.equal(shouldRequestSessionListRefresh(1_000, 5_999, 5_000), false)
  assert.equal(shouldRequestSessionListRefresh(1_000, 6_000, 5_000), true)
})

// ---- planSessionListRefresh (design 24 §12 ghost-row convergence machine) ----

const snapshotWithRows = (archivedSessionIds: string[], rowIds: string[], archiveSetKnown = true): InstanceSnapshot => ({
  workspaces: [],
  sessions: rowIds.map(sessionId => sessionRow(sessionId)),
  archivedSessionIds,
  archiveSetKnown,
})

test('planSessionListRefresh: a shrink whose rows are still listed requests convergence and keeps them pending', () => {
  const previous = okAggregate(['a1', 'a2', 'a3'])
  const next = snapshotWithRows(['a1', 'a3'], ['s0', 'a2', 'a3', 's1'])
  const decision = planSessionListRefresh(previous, next, undefined)
  assert.equal(decision.request, true)
  assert.deepEqual(decision.pending, ['a2'])
  // Converged push: the rows of a2 are gone → pending cleared, no request.
  const converged = snapshotWithRows(['a1', 'a3'], ['s0', 'a3', 's1'])
  assert.deepEqual(planSessionListRefresh(previous, converged, decision.pending), { request: false, pending: [] })
})

test('planSessionListRefresh: a shrink whose rows are already gone (refreshed elsewhere) never requests', () => {
  const previous = okAggregate(['a1', 'a2'])
  const next = snapshotWithRows(['a1'], ['s0', 'a1'])
  assert.deepEqual(planSessionListRefresh(previous, next, undefined), { request: false, pending: [] })
})

test('planSessionListRefresh: carried pending ids re-request while still listed and clear once gone', () => {
  const previous = okAggregate(['a1']) // shrink already committed in an earlier push
  // No NEW shrink here — the previous push already removed a2 from the set.
  const same = snapshotWithRows(['a1'], ['s0', 'a2'])
  assert.deepEqual(planSessionListRefresh(previous, same, ['a2']), { request: true, pending: ['a2'] })
  assert.deepEqual(planSessionListRefresh(previous, same, ['a2', 'ghost-unknown']), { request: true, pending: ['a2'] })
  // Rows vanished without this push seeing a shrink (generation change /
  // host restart) → converged by observation.
  const gone = snapshotWithRows(['a1'], ['s0'])
  assert.deepEqual(planSessionListRefresh(previous, gone, ['a2']), { request: false, pending: [] })
})

test('planSessionListRefresh: a new shrink unioned with carried pending dedupes and orders removed-first', () => {
  const previous = okAggregate(['a1', 'a2', 'a3', 'a4'])
  const next = snapshotWithRows(['a2', 'a4'], ['a1', 'a2', 's0'])
  // New shrink removes a1 and a3; a2 (pending carried from an earlier run,
  // still listed) rides along; a3 has no row and a4 is still archived.
  const decision = planSessionListRefresh(previous, next, ['a2', 'a3'])
  assert.deepEqual(decision.pending, ['a1', 'a2'])
  assert.equal(decision.request, true)
})

test('planSessionListRefresh: unknown provenance or non-ok previous never requests and drains carried pending only by row absence', () => {
  // Unknown NEXT (degraded full commit) → no shrink contribution, but carried
  // pending still drains when its rows leave the snapshot.
  const degradedNext = { ...snapshotWithRows([], ['s0']), archiveSetKnown: false }
  assert.deepEqual(planSessionListRefresh(okAggregate(['a1']), degradedNext, undefined), { request: false, pending: [] })
  assert.deepEqual(planSessionListRefresh(okAggregate(['a1']), degradedNext, ['a1']), { request: false, pending: [] })
  const degradedWithRow = { ...snapshotWithRows([], ['s0', 'a1']), archiveSetKnown: false }
  assert.deepEqual(planSessionListRefresh(okAggregate(['a1']), degradedWithRow, ['a1']), { request: true, pending: ['a1'] })
  // Legacy previous without the provenance flag: never a shrink source, but
  // carried pending semantics are unaffected (untrusted shrink only).
  const legacy = okAggregate(['a1', 'a2'], false)
  assert.deepEqual(planSessionListRefresh(legacy, snapshotWithRows(['a2'], ['a2']), undefined), { request: false, pending: [] })
  const notConnected: InstanceAggregate = okAggregate([], true, { state: 'not-connected' })
  assert.deepEqual(planSessionListRefresh(notConnected, snapshotWithRows(['a2'], ['s0', 'a2']), ['a2']), { request: true, pending: ['a2'] })
})

// ---- design 24 §12: remembered authoritative archive set ----

test('archiveSetShrink: a remembered authoritative set is the baseline when the committed aggregate lost provenance', () => {
  const fallbackView = okAggregate([], false)
  assert.deepEqual(
    archiveSetShrink(fallbackView, { archivedSessionIds: ['keep'], archiveSetKnown: true }, ['g1', 'g2', 'keep']),
    ['g1', 'g2'],
  )
  // No memory and no provenance -> no shrink (the conservative rule).
  assert.deepEqual(archiveSetShrink(fallbackView, { archivedSessionIds: [], archiveSetKnown: true }), [])
  // A non-authoritative next snapshot never shrinks, memory or not.
  assert.deepEqual(
    archiveSetShrink(fallbackView, { archivedSessionIds: [], archiveSetKnown: false }, ['g1']),
    [],
  )
  // A committed authoritative aggregate still wins over the memory.
  assert.deepEqual(
    archiveSetShrink(okAggregate(['a1', 'a2']), { archivedSessionIds: ['a2'], archiveSetKnown: true }, ['zzz']),
    ['a1'],
  )
})

test('planSessionListRefresh: a remembered baseline makes a shrink observable from a degraded view', () => {
  const degraded = okAggregate([], false)
  const push = { archivedSessionIds: [] as string[], archiveSetKnown: true, sessions: [sessionRow('g1')] }
  assert.deepEqual(planSessionListRefresh(degraded, push, undefined), { request: false, pending: [] })
  assert.deepEqual(
    planSessionListRefresh(degraded, push, undefined, ['g1']),
    { request: true, pending: ['g1'] },
  )
})

test('commitAggregatePull: a degraded full commit carries the remembered archive set without claiming provenance', () => {
  const fallback = { ...fallbackSnapshot, archiveSetKnown: false }
  const committed = commitAggregatePull(undefined, fallback, false, ['archived-1', 'archived-2'])
  assert.equal(committed.state, 'ok')
  assert.deepEqual(committed.archivedSessionIds, ['archived-1', 'archived-2'])
  // Provenance stays FALSE: the remembered set is a rendering aid, never an
  // authority (the archive manager must keep its degraded branch).
  assert.equal(committed.archiveSetKnown, false)
  // The fallback's synthetic groups and rows still ride along.
  assert.deepEqual(committed.sessions, fallback.sessions)
})

test('commitAggregatePull: without a remembered set the degraded commit stays byte-identical to the old behaviour', () => {
  assert.deepEqual(
    commitAggregatePull(undefined, fallbackSnapshot, false),
    { state: 'ok', ...fallbackSnapshot, error: null },
  )
})

test('commitAggregatePull: the remembered set never leaks into the mounted merge branch', () => {
  const authoritative = { ...mountedAggregate, archiveSetKnown: true }
  const merged = commitAggregatePull(authoritative, fallbackSnapshot, true, ['remembered-x'])
  assert.deepEqual(merged.archivedSessionIds, authoritative.archivedSessionIds)
  assert.equal(merged.archiveSetKnown, true)
})

// ---- 保留视图的「无法验证」界限（design 05 §2.3）----

test('shouldDropUnverifiedRunningFacts: 从未验证过就没有断言可丢（fail-open，不误伤首拉）', () => {
  assert.equal(shouldDropUnverifiedRunningFacts({ factsAt: undefined, now: 1_000_000 }), false)
})

test('shouldDropUnverifiedRunningFacts: 界限内不丢（瞬时失败不得清掉运行环）', () => {
  assert.equal(
    shouldDropUnverifiedRunningFacts({ factsAt: 1_000_000, now: 1_000_000 + 89_999 }),
    false,
  )
})

test('shouldDropUnverifiedRunningFacts: 恰好到界即丢（边界含等号，与 90s 文档口径一致）', () => {
  assert.equal(
    shouldDropUnverifiedRunningFacts({ factsAt: 1_000_000, now: 1_000_000 + 90_000 }),
    true,
  )
  assert.equal(AGGREGATE_UNVERIFIED_FACTS_MS, 90_000, '生产界限 = 90s（≈3 个 30s watchdog 周期）')
})

test('shouldDropUnverifiedRunningFacts: budgetMs 可注入（测试与未来调参用）', () => {
  assert.equal(
    shouldDropUnverifiedRunningFacts({ factsAt: 0, now: 5_000, budgetMs: 5_000 }),
    true,
  )
  assert.equal(
    shouldDropUnverifiedRunningFacts({ factsAt: 0, now: 4_999, budgetMs: 5_000 }),
    false,
  )
})

test('a quiet mounted source keeps its generation; only host rows missing from a ready official list request a list refresh', async () => {
  let refreshes = 0
  const snapshot = { phase: 'ready', byId: { known: {} } }
  const service = { list: { getSnapshot: () => snapshot }, async refresh() { refreshes++ } }
  const rows = (id: string) => [{ sessionId: id, running: false, blank: false }]
  assert.equal(isSnapshotStale(0, 10 * 60_000, 30_000), true)
  assert.equal(repairMissingSessionRows(service, rows('known')), undefined)
  assert.equal(repairMissingSessionRows(service, []), undefined)
  assert.equal(repairMissingSessionRows(undefined, rows('new')), undefined)
  snapshot.phase = 'pending'
  assert.equal(repairMissingSessionRows(service, rows('new')), undefined)
  assert.equal(refreshes, 0)
  snapshot.phase = 'ready'
  await repairMissingSessionRows(service, rows('new'))
  assert.equal(refreshes, 1)
})

// ---- retainSessionLabels (connection-generation projection-store clear) ----

/** One pushed session row with a durable title (the producer's good shape). */
const titledRow = (
  sessionId: string,
  title: string,
  cwd: string,
): InstanceAggregate['sessions'][number] => ({ sessionId, running: false, blank: false, cwd, title, displayTitle: title })

/** The same row as the producer pushes it while the client projection store is
 *  cleared: no `title`, and the resolved label is the cwd basename. */
const clearedRow = (
  sessionId: string,
  cwd: string,
  displayTitle: string,
): InstanceAggregate['sessions'][number] => ({ sessionId, running: false, blank: false, cwd, displayTitle })

test('retainSessionLabels: a title-less row keeps the last known durable label (the observed clear-window shape)', () => {
  const previous = [titledRow('s1', '阅读工作区文档并制定执行计划', '/root/projects/photo')]
  const cleared = [clearedRow('s1', '/root/projects/photo', 'photo')]
  const retained = retainSessionLabels(previous, cleared)
  // Byte-identical to the last known row: the only difference the transient
  // introduced (the label) is gone.
  assert.deepEqual(retained[0], previous[0])
  assert.notEqual(retained, cleared, 'a carried label must not be silenced by returning the cleared array')
})

test('retainSessionLabels: a real rename wins, unrelated/untitled rows pass through untouched', () => {
  const previous = [titledRow('s1', 'old title', '/w'), titledRow('s2', 'untouched', '/w')]
  const renamed = [{ ...clearedRow('s1', '/w', 'w'), title: 'new title' }, titledRow('s2', 'untouched', '/w')]
  assert.equal(retainSessionLabels(previous, renamed), renamed, 'no row carries ⇒ identity preserved')
  // A row whose previous counterpart had no durable title is never invented.
  const untitledBefore = [clearedRow('s3', '/w', 'w')]
  const later = [{ ...clearedRow('s3', '/w', 'w'), running: true }]
  assert.equal(retainSessionLabels(untitledBefore, later)[0].title, undefined)
  // Empty strings are "no title" on BOTH sides (same rule as sessionDisplayTitle):
  // an incoming '' still takes the carried label, a previous '' carries nothing.
  const emptyIncoming = [{ ...clearedRow('s1', '/w', 'w'), title: '' }]
  assert.equal(retainSessionLabels(previous, emptyIncoming)[0].title, 'old title')
  const emptyBefore = [{ ...clearedRow('s9', '/w', 'w'), title: '' }]
  assert.equal(retainSessionLabels(emptyBefore, [clearedRow('s9', '/w', 'w')])[0].title, undefined)
})

test('retainSessionLabels: the carried label always wins over an incoming DERIVED displayTitle', () => {
  // The incoming row has no durable title, so its displayTitle is derived
  // (cwd basename / id) and must NOT shadow the carried title (a previous row
  // without displayTitle, or with an empty one, is the reachable gap the row
  // shape allows even though today's producers always write both fields).
  const withoutDisplayTitle = [{ sessionId: 's1', running: false, blank: false, title: 'Real name' }]
  const emptyDisplayTitle = [{ sessionId: 's1', running: false, blank: false, title: 'Real name', displayTitle: '' }]
  for (const previous of [withoutDisplayTitle, emptyDisplayTitle]) {
    const retained = retainSessionLabels(previous, [clearedRow('s1', '/root/projects/photo', 'photo')])
    assert.equal(retained[0].title, 'Real name')
    assert.equal(retained[0].displayTitle, 'Real name', 'the derived basename must not survive the carry')
  }
})

test('retainSessionLabels: identity-preserving when there is nothing to carry (dedupe gate unaffected)', () => {
  const rows = [titledRow('s1', 'title', '/w')]
  assert.equal(retainSessionLabels(undefined, rows), rows)
  assert.equal(retainSessionLabels([], rows), rows)
  assert.equal(retainSessionLabels(rows, rows), rows)
})

test('retainSessionLabels: a vanished session drops its memory (no TTL needed)', () => {
  const previous = [titledRow('s1', 'title-a', '/a'), titledRow('s2', 'title-b', '/b')]
  const retained = retainSessionLabels(previous, [clearedRow('s1', '/a', 'a')])
  assert.equal(retained.length, 1)
  assert.equal(retained[0].title, 'title-a')
  // A same-id re-add after the row disappeared starts from the NEW row.
  assert.equal(retainSessionLabels(retained, [clearedRow('s2', '/b', 'b')])[0].title, undefined)
})

test('retainSessionLabels: the 2026-10-01 clear-window push (Harness/photo) commits no degraded label', () => {
  // previous = the last committed aggregate; clearedPush = the push produced
  // between the vendor client's projection-store clear and its session/list
  // response (observed live: the sidebar row rendered "photo" for ~0.7 s).
  const previous: InstanceAggregate = {
    state: 'ok',
    workspaces: [{
      workspaceId: 'w-photo', path: '/root/projects/photo', title: 'photo',
      sessionIds: ['session-00642886'], createdAt: 't0', updatedAt: 't1',
    }],
    sessions: [titledRow('session-00642886', '阅读工作区文档并制定执行计划', '/root/projects/photo')],
    archivedSessionIds: [],
    archiveSetKnown: true,
    error: null,
  }
  const clearedPush: InstanceAggregate = {
    ...previous,
    sessions: [clearedRow('session-00642886', '/root/projects/photo', 'photo')],
  }
  const retained: InstanceAggregate = {
    ...clearedPush,
    sessions: retainSessionLabels(previous.sessions, clearedPush.sessions),
  }
  assert.deepEqual(retained.sessions, previous.sessions, 'the durable name survives the clear window')
  // The App compares signatures at the commit gate: the retained snapshot is
  // byte-identical to the committed aggregate, so the transient push is fully
  // deduped (no state object, no re-render, no flicker). WITHOUT the retention
  // the same push differs and would render the directory name.
  assert.equal(instanceSnapshotSignature(retained), instanceSnapshotSignature(previous))
  assert.notEqual(instanceSnapshotSignature(clearedPush), instanceSnapshotSignature(previous))
})

test('retainSessionLabels + commitAggregatePull: the unary weak label is restored and new rows pass through', () => {
  // The mounted merge still takes the fallback rows wholesale (its own contract
  // test pins that); the App-side retention is what keeps a pushed label across
  // the weaker unary row. A session the fallback ADDS has no previous label and
  // must arrive untouched.
  const pushed: InstanceAggregate = {
    state: 'ok',
    workspaces: [{
      workspaceId: 'w1', path: '/root/projects/photo', title: 'photo',
      sessionIds: ['s1'], createdAt: 't0', updatedAt: 't1',
    }],
    sessions: [titledRow('s1', 'Real name', '/root/projects/photo')],
    archivedSessionIds: [],
    archiveSetKnown: true,
    error: null,
  }
  const fallback: InstanceSnapshot = {
    workspaces: [syntheticWorkspace('/root/projects/photo', 'photo', ['s1', 's2'])],
    sessions: [clearedRow('s1', '/root/projects/photo', 'photo'), clearedRow('s2', '/root/projects/photo', 'photo')],
    archivedSessionIds: [],
  }
  const merged = commitAggregatePull(pushed, fallback, true)
  assert.equal(merged.sessions[0].title, undefined, 'the raw merge contract stays unchanged')
  const committed: InstanceAggregate = {
    ...merged,
    sessions: retainSessionLabels(pushed.sessions, merged.sessions),
  }
  assert.equal(committed.sessions[0].title, 'Real name')
  assert.equal(committed.sessions[0].displayTitle, 'Real name')
  assert.equal(committed.sessions[1].title, undefined, 'a row the previous aggregate never knew carries nothing')
  assert.equal(committed.sessions[1].displayTitle, 'photo')
})

test('retainSessionLabels: a commit that DOES happen (other fields degraded) still keeps the name', () => {
  // The live clear window also downgrades the row's timestamp/projection-derived
  // fields. The signature then differs and the App really commits — the name
  // guarantee must not depend on the dedupe gate.
  const previous: InstanceAggregate = {
    state: 'ok',
    workspaces: [],
    sessions: [titledRow('s1', 'Real name', '/root/projects/photo')],
    archivedSessionIds: [],
    archiveSetKnown: true,
    error: null,
  }
  const degraded: InstanceAggregate = {
    ...previous,
    sessions: [{ ...clearedRow('s1', '/root/projects/photo', 'photo'), updatedAt: 42 }],
  }
  const retained: InstanceAggregate = {
    ...degraded,
    sessions: retainSessionLabels(previous.sessions, degraded.sessions),
  }
  assert.notEqual(instanceSnapshotSignature(retained), instanceSnapshotSignature(previous),
    'the updatedAt advance still commits')
  assert.equal(retained.sessions[0].title, 'Real name')
  assert.equal(retained.sessions[0].displayTitle, 'Real name')
})

test('retainSessionLabels: durable new activity ends the carry (the hard bound)', () => {
  const previous = [{ ...titledRow('s1', 'Real name', '/w'), updatedAt: 7 }]
  const advanced = { ...clearedRow('s1', '/w', 'w'), updatedAt: 8 }
  assert.equal(retainSessionLabels(previous, [advanced])[0].title, undefined,
    'an advanced updatedAt means the authority re-read the session: show the honest derived label')
  // Equal, shrunk or absent timestamps still carry — a metadata-only shrink is
  // not new activity.
  assert.equal(retainSessionLabels(previous, [{ ...advanced, updatedAt: 7 }])[0].title, 'Real name')
  assert.equal(retainSessionLabels(previous, [{ ...advanced, updatedAt: 3 }])[0].title, 'Real name')
  assert.equal(retainSessionLabels(previous, [clearedRow('s1', '/w', 'w')])[0].title, 'Real name')
  // No previous timestamp ⇒ no advance evidence ⇒ carry.
  assert.equal(retainSessionLabels([titledRow('s1', 'Real name', '/w')], [advanced])[0].title, 'Real name')
})

test('a delayed retirement cannot remove a replacement with the same source id', () => {
  const old = [{ sourceId: 'dsh-readd', fingerprint: 'old' }]
  assert.deepEqual([...matchingRetiredSources(old, () => 'old')], ['dsh-readd'])
  assert.deepEqual([...matchingRetiredSources(old, () => 'new')], [])
  assert.deepEqual([...matchingRetiredSources(old, () => undefined)], [])
})
