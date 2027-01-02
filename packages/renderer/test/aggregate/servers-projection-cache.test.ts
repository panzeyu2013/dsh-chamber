/**
 * 服务器投影缓存（性能 A1/A2）回归面：
 *  - 签名片段缓存与纯函数逐字节一致；remember 只对"发布的那一个数组"生效；
 *  - deriveServers 按来源缓存：输入身份不变即复用同一条目，只有变化的来源换对象；
 *  - 只在来源的时变判据改变时重算；来源消失即释放缓存条目。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cachedServersProjectionSignature,
  countChangedProjectionSources,
  createChamberProjectionSignatureCache,
  recordProjectionPublish,
  recordSidebarRowDerivations,
  rememberServersProjectionSignature,
  serversProjectionSignature,
  type ChamberServerAggregate,
  type InstanceAggregate,
  type InstanceRuntimeReport,
  type WorkspacePlacementLedger,
  type WorkspaceRemovalLedger,
} from '@dsh-chamber/dsh-chamber-client-core'
import { __resetMembershipGracesForTests, armMembershipGrace } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { createServerProjectionCache, deriveServers, type ServerProjectionCache } from '../../src/host/servers.ts'
import { sourceIdForInstance } from '../../src/transport-source.ts'
import type { HealthResponse } from '../../src/api.ts'
import type { SessionFactsRow, SessionFactsSnapshot } from '../../src/session-facts-source.ts'
import type { SshInstanceSpec, SshStatusProjection } from '../../src/global.d.ts'

const READY_HEALTH = { dsh: { status: 'ready' } } as unknown as HealthResponse

const instance: SshInstanceSpec = {
  id: 'r1', label: 'R1', kind: 'dsh', transport: 'ssh', host: 'h', user: null, sshPort: null,
  remotePort: 1, serviceName: null, remoteDshHome: null, sourceFingerprint: 'b'.repeat(64),
  insecureHttp: false,
}

/** instanceConnected 只读 kind + phase，但投影类型要求全字段，故给一份完整的 ready 投影。 */
const readyStatus: SshStatusProjection = {
  kind: 'dsh', transport: 'ssh', insecureHttp: false, phase: 'ready', localPort: null, transportSocket: 'tcp', sshPort: null,
  remotePort: 1, remoteDshHome: null, retryAttempt: 0, requiresUserAction: false, userActionKind: null,
  serviceActive: null, logSummary: '',
}

/** 一个真实工作区 + 一行会话的 ok 聚合；换 title/updatedAt 即换内容，换对象即换身份。 */
function aggregate(title: string, sessionUpdatedAt = 5): InstanceAggregate {
  return {
    state: 'ok', error: null, archiveSetKnown: true, archivedSessionIds: [],
    workspaces: [{ workspaceId: 'w1', path: '/w1', title, sessionIds: ['s1'], createdAt: '', updatedAt: '' }],
    sessions: [{ sessionId: 's1', title: 'One', displayTitle: 'One', running: false, blank: false, updatedAt: sessionUpdatedAt }],
  }
}

interface Fixture {
  remoteInstances: SshInstanceSpec[]
  aggregates: Record<string, InstanceAggregate>
  remoteStatus: Record<string, SshStatusProjection>
}

/** 远端 aggregate 按 source id（dsh-r1）键控，不是原始实例 id——deriveServers 读的是前者。 */
const REMOTE_SOURCE_ID = sourceIdForInstance(instance)

function fixture(): Fixture {
  return {
    remoteInstances: [instance],
    aggregates: { local: aggregate('Local'), [REMOTE_SOURCE_ID]: aggregate('Remote') },
    remoteStatus: { r1: readyStatus },
  }
}

function derive(f: Fixture, cache?: ServerProjectionCache): ChamberServerAggregate[] {
  return deriveServers(READY_HEALTH, [], f.remoteInstances, f.remoteStatus, f.aggregates,
    {}, {}, {}, 'local', {}, {}, {}, {}, {}, {}, {}, 'zh', {}, cache)
}

/** 读时权威门（design 19 §3.5）用的最小快照：observer 的 transient degraded。 */
function degradedFacts(): SessionFactsSnapshot {
  return { verdict: 'degraded', degradation: 'unavailable', serviceable: false, stale: true } as unknown as SessionFactsSnapshot
}

function deriveWithFacts(
  f: Fixture,
  runtimeFacts: Record<string, InstanceRuntimeReport | undefined>,
  sessionFacts: Record<string, SessionFactsSnapshot | undefined>,
  cache?: ServerProjectionCache,
  activeViewId = 'local',
): ChamberServerAggregate[] {
  return deriveServers(READY_HEALTH, [], f.remoteInstances, f.remoteStatus, f.aggregates,
    {}, runtimeFacts, {}, activeViewId, {}, {}, {}, {}, {}, {}, {}, 'zh', sessionFacts, cache)
}

test('signature carries hasUnarchivedMember (archive-all disabled must republish)', () => {
  const servers = derive(fixture())
  const server = servers[0]!
  const workspace = server.workspaces[0]!
  const signature = (value: boolean): string => serversProjectionSignature([{
    ...server,
    workspaces: [{ ...workspace, hasUnarchivedMember: value }],
  }])
  assert.notEqual(signature(true), signature(false),
    'a hidden unarchived member flip must move the publish gate')
})

test('deriveServers forwards deletingSessionIds/capabilities sparsely and the publish gate follows them', () => {
  const f = fixture()
  const cache = createServerProjectionCache()
  const before = derive(f, cache).find(server => server.id === REMOTE_SOURCE_ID)!
  assert.equal(Object.hasOwn(before, 'deletingSessionIds'), false)
  assert.equal(Object.hasOwn(before, 'capabilities'), false)
  // A replaced aggregate carrying the alpha.1 facts must not stay frozen in the cache.
  f.aggregates[REMOTE_SOURCE_ID] = {
    ...f.aggregates[REMOTE_SOURCE_ID]!,
    deletingSessionIds: ['s1'],
    capabilities: { sessionDelete: true },
  }
  const after = derive(f, cache).find(server => server.id === REMOTE_SOURCE_ID)!
  assert.deepEqual(after.deletingSessionIds, ['s1'])
  assert.deepEqual(after.capabilities, { sessionDelete: true })
  assert.notEqual(serversProjectionSignature([before]), serversProjectionSignature([after]))
  // Unknown, explicit false and true are three distinguishable publish facts.
  const denied = { ...after, capabilities: { sessionDelete: false } }
  assert.notEqual(serversProjectionSignature([after]), serversProjectionSignature([denied]))
  assert.notEqual(serversProjectionSignature([denied]), serversProjectionSignature([before]))
  const emptied = { ...after, deletingSessionIds: [] }
  assert.notEqual(serversProjectionSignature([after]), serversProjectionSignature([emptied]))
})

test('facts authority: a producer-owned source is not degraded by the no-shell observer', () => {
  const f = fixture()
  const facts = degradedFacts()
  const withProducer = deriveWithFacts(
    f,
    { local: { stale: false, reportedAt: Date.now() } as InstanceRuntimeReport },
    { local: facts, [REMOTE_SOURCE_ID]: facts },
  )
  assert.equal(
    withProducer.find(server => server.id === 'local')?.sessionFacts,
    undefined,
    'producer-owned local must not inherit the observer degraded mode',
  )
  assert.equal(
    withProducer.find(server => server.id === REMOTE_SOURCE_ID)?.sessionFacts,
    'degraded',
    'an unmounted source keeps the observer mode',
  )

  const withoutProducer = deriveWithFacts(f, {}, { local: facts })
  assert.equal(
    withoutProducer.find(server => server.id === 'local')?.sessionFacts,
    'degraded',
    'once the producer runtime row is gone the observer is authoritative again',
  )

  const staleProducer = deriveWithFacts(f, { local: { stale: true } as InstanceRuntimeReport }, { local: facts })
  assert.equal(
    staleProducer.find(server => server.id === 'local')?.sessionFacts,
    'degraded',
    'a stale residual runtime row does not own the facts',
  )

  // Version facts stay visible even when the producer owns the rows (review m9).
  const versionFact = { ...degradedFacts(), degradation: 'forward-skew' } as SessionFactsSnapshot
  const withVersionFact = deriveWithFacts(f, { local: { stale: false, reportedAt: Date.now() } as InstanceRuntimeReport }, { local: versionFact })
  assert.equal(
    withVersionFact.find(server => server.id === 'local')?.sessionFacts,
    'degraded',
    'a forward-skew version fact is not masked by the producer authority gate',
  )

  // A DISCONNECTED source's producer row is last-known state: the observer (same
  // transport, same reachability) must speak again (design 19 §3.5).
  const disconnected = fixture()
  disconnected.remoteStatus = { r1: { ...readyStatus, phase: 'error' } }
  const producerButOffline = deriveWithFacts(
    disconnected,
    { [REMOTE_SOURCE_ID]: { stale: false, reportedAt: Date.now() } as InstanceRuntimeReport },
    { [REMOTE_SOURCE_ID]: facts },
  )
  assert.equal(
    producerButOffline.find(server => server.id === REMOTE_SOURCE_ID)?.sessionFacts,
    'degraded',
    'a disconnected source never inherits producer authority',
  )

  const cache = createServerProjectionCache()
  const cachedFirst = deriveWithFacts(f, { local: { stale: false, reportedAt: Date.now() } as InstanceRuntimeReport }, { local: facts }, cache)
  const cachedSecond = deriveWithFacts(f, {}, { local: facts }, cache)
  assert.notEqual(
    cachedSecond.find(server => server.id === 'local'),
    cachedFirst.find(server => server.id === 'local'),
    'authority flip invalidates the per-source projection cache',
  )
})

test('projection cache: deriveServers reuses unchanged sources and rebuilds only the changed one', () => {
  const f = fixture()
  const cache = createServerProjectionCache()
  const first = derive(f, cache)
  assert.equal(first.length, 2)
  assert.ok(first.every(server => server.connected), 'fixture must be connected so rows are actually derived')
  const second = derive(f, cache)
  assert.equal(second[0], first[0], 'unchanged local entry reuses the same object')
  assert.equal(second[1], first[1], 'unchanged remote entry reuses the same object')

  // store 的真实语义只有变化的来源换对象；原地突变聚合记录本身不算（记录只读）。
  f.aggregates[REMOTE_SOURCE_ID] = aggregate('Remote', 9)
  const third = derive(f, cache)
  assert.equal(third[0], first[0], 'untouched source keeps its identity')
  assert.notEqual(third[1], first[1], 'the changed source is rebuilt')
})

test('projection cache: identity churn with equal content still yields one signature', () => {
  const f = fixture()
  const cache = createServerProjectionCache()
  const signatureCache = createChamberProjectionSignatureCache()
  const first = derive(f, cache)
  const firstSignature = cachedServersProjectionSignature(first, signatureCache)
  const changed = fixture()
  const second = derive(changed, cache)
  assert.notEqual(second[1], first[1], 'a new aggregate identity rebuilds the entry')
  assert.equal(cachedServersProjectionSignature(second, signatureCache), firstSignature,
    'equal content keeps the publish gate closed (identity churn alone must not re-publish)')
})

test('projection cache: a later completion reuses the other source and both rosters', (t) => {
  const f = fixture()
  const cache = createServerProjectionCache()
  let now = 1_000
  t.mock.method(Date, 'now', () => now)
  const first = deriveWithFacts(f, { local: { sessions: { s1: { running: true } } } }, {}, cache)
  now += 2_000
  const next = deriveWithFacts(f, { local: { sessions: { s1: { completed: true } } } }, {}, cache)
  assert.notEqual(next[0], first[0])
  assert.equal(next[0].workspaces, first[0].workspaces)
  assert.equal(next[1], first[1])
})

test('projection cache: producer authority aging updates chrome while retaining the workspace roster', (t) => {
  const f = fixture()
  const cache = createServerProjectionCache()
  let now = 1_000
  t.mock.method(Date, 'now', () => now)
  const report = { local: { sessions: {}, reportedAt: now } }
  const facts = { local: degradedFacts() }
  const fresh = deriveWithFacts(f, report, facts, cache)
  assert.equal(fresh[0].sessionFacts, undefined)
  now += 5 * 60_000 + 1
  const aged = deriveWithFacts(f, report, facts, cache)
  assert.equal(aged[0].sessionFacts, 'degraded')
  assert.equal(aged[0].workspaces, fresh[0].workspaces)
  assert.equal(aged[1], fresh[1])
})

test('projection cache: create and fork graces wake only the affected source at the deadline', (t) => {
  const f = fixture()
  const cache = createServerProjectionCache()
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  t.after(__resetMembershipGracesForTests)
  const local = f.aggregates.local
  assert.equal(local.state, 'ok')
  f.aggregates.local = {
    ...local,
    sessions: [
      ...local.sessions,
      { ...local.sessions[0], sessionId: 'created' },
      { ...local.sessions[0], sessionId: 'forked', parentSessionId: 's1' },
    ],
  }
  const first = derive(f, cache)
  assert.deepEqual(first[0].workspaces.flatMap(row => row.sessions.map(session => session.id)), ['s1', 'created'])
  armMembershipGrace('local', 'created', now)
  const armed = derive(f, cache)
  assert.deepEqual(armed[0].workspaces.flatMap(row => row.sessions.map(session => session.id)), ['s1'])
  now += 2_999
  const justBeforeExpiry = derive(f, cache)
  assert.equal(justBeforeExpiry[0], armed[0])
  now += 1
  const expired = derive(f, cache)
  assert.deepEqual(new Set(expired[0].workspaces.flatMap(row => row.sessions.map(session => session.id))),
    new Set(['s1', 'created', 'forked']))
  assert.equal(expired[1], first[1])
  assert.equal(derive(f, cache)[0], expired[0], 'a continuing stray fork cannot re-arm its expired grace')
})

test('cross-source selection preserves stable rosters and updates runtime current independently', () => {
  const f = fixture()
  const local = aggregate('Local')
  if (local.state !== 'ok') throw new Error('fixture roster unavailable')
  f.aggregates.local = { ...local, sessions: [...local.sessions, { ...local.sessions[0], sessionId: 's2' }] }
  const runtime = { local: { current: 's1', reportedAt: 0, sessions: {} } }
  const cache = createServerProjectionCache()
  const first = deriveWithFacts(f, runtime, {}, cache)
  const switched = deriveWithFacts(f, runtime, {}, cache, REMOTE_SOURCE_ID)
  assert.equal(switched[0], first[0])
  assert.equal(switched[1], first[1])

  const opened = deriveWithFacts(f, { local: { ...runtime.local, current: 's2' } }, {}, cache)
  assert.equal(opened[0].runtime?.current, 's2')
  assert.equal(opened[0].runtime?.sessions, first[0].runtime?.sessions)
  assert.equal(opened[0].workspaces, first[0].workspaces)
  assert.equal(opened[1], first[1])
})

test('runtime cells survive a current change and invalidate on channel, overlay and stale changes', () => {
  const f = fixture()
  const cache = createServerProjectionCache()
  const facts = { local: factsSnapshot({ s1: factsRow({ pendingKind: 'approval', factAt: 12 }) }) }
  const runtime: InstanceRuntimeReport = { current: 's1', sessions: { s1: { subagentActivity: 'running' } } }
  const first = deriveWithFacts(f, { local: runtime }, facts, cache)[0].runtime
  const next = deriveWithFacts(f, { local: { ...runtime, current: 's2' } }, facts, cache)[0].runtime
  assert.equal(next?.current, 's2')
  assert.equal(next?.sessions, first?.sessions)
  assert.equal(next?.sessions.s1.pending, 'approval')

  const freshChannel = { ...runtime, current: 's2', sessions: { s1: { ...runtime.sessions.s1, pending: 'question' as const } } }
  const channelChanged = deriveWithFacts(f, { local: freshChannel }, facts, cache)[0].runtime
  assert.notEqual(channelChanged?.sessions, next?.sessions)
  assert.equal(channelChanged?.sessions.s1.pending, 'question')

  const refreshed = { local: factsSnapshot({ s1: factsRow({ factAt: 42 }) }) }
  const overlayChanged = deriveWithFacts(f, { local: freshChannel }, refreshed, cache)[0].runtime
  assert.equal(overlayChanged?.sessions.s1.factAt, 42)
  assert.equal(overlayChanged?.sessions.s1.subagentActivity, 'running')
  assert.equal(overlayChanged?.stale, undefined)
  const stale = deriveWithFacts(f, { local: { ...freshChannel, stale: true } }, refreshed, cache)[0].runtime
  assert.equal(stale?.stale, true)
  assert.equal(stale?.sessions.s1.subagentActivity, 'unknown')
})

test('a blank row leaves with the selection and only invalidates its source roster', () => {
  const f = fixture()
  const local = aggregate('Local')
  if (local.state !== 'ok') throw new Error('fixture roster unavailable')
  f.aggregates.local = { ...local, sessions: [{ ...local.sessions[0], blank: true }] }
  const runtime = { local: { current: 's1', reportedAt: 0, sessions: {} } }
  const cache = createServerProjectionCache()
  const selected = deriveWithFacts(f, runtime, {}, cache)
  const otherSession = deriveWithFacts(f, { local: { ...runtime.local, current: 's2' } }, {}, cache)
  assert.equal(selected[0].workspaces[0].sessions[0]?.id, 's1')
  assert.equal(otherSession[0].workspaces[0].sessions.length, 0)
  assert.equal(otherSession[1], selected[1])

  const restored = deriveWithFacts(f, runtime, {}, cache)
  assert.equal(restored[0].workspaces[0].sessions[0]?.id, 's1')
  const switched = deriveWithFacts(f, runtime, {}, cache, REMOTE_SOURCE_ID)
  assert.equal(switched[0].workspaces[0].sessions.length, 0)
  assert.equal(switched[1], restored[1])
})

test('projection cache: the placement ledger is a cache-key component', () => {
  // 位置意图只改**投影**（把 create-prepend 的头部行搬到锚点后）：账本变化必须让该来源重算，
  // 否则缓存会把旧序当作"输入没变"复用（新参数 workspacePlacements 的键分量回归锁）。
  const cache = createServerProjectionCache()
  const head: InstanceAggregate = {
    state: 'ok', error: null, archiveSetKnown: true, archivedSessionIds: [],
    workspaces: [
      { workspaceId: 'w2', path: '/w2', title: 'WT', sessionIds: [], createdAt: '', updatedAt: '' },
      { workspaceId: 'w1', path: '/w1', title: 'Main', sessionIds: [], createdAt: '', updatedAt: '' },
    ],
    sessions: [],
  }
  const deriveWith = (aggregates: Record<string, InstanceAggregate>, placements?: WorkspacePlacementLedger) =>
    deriveServers(READY_HEALTH, [], [], {}, aggregates,
      {}, {}, {}, 'local', {}, {}, {}, {}, {}, {}, {}, 'zh', {}, cache, placements)
  const placement: WorkspacePlacementLedger = {
    local: [{ path: '/w2', afterWorkspaceId: 'w1', at: 1 }],
  }
  const withoutIntent = deriveWith({ local: head })
  assert.deepEqual(withoutIntent[0].workspaces.map(workspace => workspace.id), ['w2', 'w1'],
    'authority order is the create-prepend transient')
  const withIntent = deriveWith({ local: head }, placement)
  assert.notEqual(withIntent[0], withoutIntent[0], 'a ledger-only change is not a cache hit')
  assert.deepEqual(withIntent[0].workspaces.map(workspace => workspace.id), ['w1', 'w2'])
  // 账本身份不变 ⇒ 缓存命中（不因每次渲染重建账本数组而抖动）。
  assert.equal(deriveWith({ local: head }, placement)[0], withIntent[0])
})

test('projection cache: the removal ledger drops the observed tail sink (and is a cache-key component)', () => {
  // 删除意图（pre-delete 半边，client-core workspace-removal.ts）：宿主删除的 order 帧把被删行
  // 沉到列表尾部（pinned client store 的 unranked-sink），投影在**观察到下沉**的那一帧摘掉它；
  // 证据 = 上一次投影的真实尾部（缓存条目记录）不是它。被删行本来就排在尾部时恒等。
  const cache = createServerProjectionCache()
  const order = (ids: readonly string[]): InstanceAggregate => ({
    state: 'ok', error: null, archiveSetKnown: true, archivedSessionIds: [],
    workspaces: ids.map(id => ({ workspaceId: id, path: '/' + id, title: id, sessionIds: [], createdAt: '', updatedAt: '' })),
    sessions: [],
  })
  const deriveWith = (aggregates: Record<string, InstanceAggregate>, removals?: WorkspaceRemovalLedger, activeCache = cache) =>
    deriveServers(READY_HEALTH, [], [], {}, aggregates,
      {}, {}, {}, 'local', {}, {}, {}, {}, {}, {}, {}, 'zh', {}, activeCache, undefined, undefined, removals)
  const removal: WorkspaceRemovalLedger = { local: [{ workspaceId: 'b', at: 1 }] }

  // 删除在途、但行还在中间：恒等（意图绝不隐藏仍在列表中间的行）。聚合身份复用，才谈得上缓存语义。
  const midOrder = order(['a', 'b', 'c'])
  const before = deriveWith({ local: midOrder }, removal)
  assert.deepEqual(before[0].workspaces.map(workspace => workspace.id), ['a', 'b', 'c'],
    'a pending row still mid-list is never hidden')

  // 宿主 order 帧：b 沉到尾部（[a,c,b]）。上一次投影的尾部是 c ⇒ 观察到下沉 ⇒ 摘掉 b。
  const sunkOrder = order(['a', 'c', 'b'])
  const sunk = deriveWith({ local: sunkOrder }, removal)
  assert.deepEqual(sunk[0].workspaces.map(workspace => workspace.id), ['a', 'c'],
    'the observed sink drops the doomed tail row instead of gliding it to the last line')
  assert.equal(deriveWith({ local: sunkOrder }, removal)[0], sunk[0],
    'an unchanged input set keeps the per-source cache hit')

  // 账本本身是键分量：同一个聚合对象、只是没有账本 ⇒ 重算且不摘行（否则缓存会把旧结果当
  // "输入没变"复用，行又回到尾部）。
  const withoutIntent = deriveWith({ local: sunkOrder })
  assert.notEqual(withoutIntent[0], sunk[0], 'a ledger-only change is not a cache hit')
  assert.deepEqual(withoutIntent[0].workspaces.map(workspace => workspace.id), ['a', 'c', 'b'],
    'without the intent the authority order renders as-is')

  // 被删行本来就是尾部：没有位移要修 ⇒ 恒等，交给权威 remove 帧（失败撤回也不闪）。
  const freshCache = createServerProjectionCache()
  const lastOrder = order(['a', 'b'])
  deriveWith({ local: lastOrder }, removal, freshCache)
  const alreadyLast = deriveWith({ local: lastOrder }, { local: [{ workspaceId: 'b', at: 2 }] }, freshCache)
  assert.notEqual(alreadyLast[0], undefined)
  assert.deepEqual(alreadyLast[0]?.workspaces.map(workspace => workspace.id), ['a', 'b'],
    'a row that was already the tail never moved, so nothing is corrected')
})

test('projection cache: overlapping removals drop together and a rolled-back order restores the rows', () => {
  // 正确性评审 m3 的两条 deriveServers 层用例：①两个 pending 连续下沉一帧摘完；②宿主回滚 order
  // （表删除失败）时行回原位、不误摘（旧尾部匹配证明这一帧没把它推到尾部）。
  const cache = createServerProjectionCache()
  const order = (ids: readonly string[]): InstanceAggregate => ({
    state: 'ok', error: null, archiveSetKnown: true, archivedSessionIds: [],
    workspaces: ids.map(id => ({ workspaceId: id, path: '/' + id, title: id, sessionIds: [], createdAt: '', updatedAt: '' })),
    sessions: [],
  })
  const deriveWith = (aggregates: Record<string, InstanceAggregate>, removals?: WorkspaceRemovalLedger) =>
    deriveServers(READY_HEALTH, [], [], {}, aggregates,
      {}, {}, {}, 'local', {}, {}, {}, {}, {}, {}, {}, 'zh', {}, cache, undefined, undefined, removals)
  const removalB: WorkspaceRemovalLedger = { local: [{ workspaceId: 'b', at: 1 }] }
  const removalBC: WorkspaceRemovalLedger = { local: [{ workspaceId: 'b', at: 1 }, { workspaceId: 'c', at: 2 }] }

  deriveWith({ local: order(['a', 'b', 'c', 'd']) })
  const sinkB = order(['a', 'c', 'd', 'b'])
  assert.deepEqual(deriveWith({ local: sinkB }, removalB)[0].workspaces.map(workspace => workspace.id),
    ['a', 'c', 'd'], 'B sinks alone')
  // C 的 order 帧：C 也沉到尾部（B 的 remove 帧尚未到达，B 仍在 items 里）⇒ 整段一帧摘完。
  const sinkC = order(['a', 'd', 'c', 'b'])
  assert.deepEqual(deriveWith({ local: sinkC }, removalBC)[0].workspaces.map(workspace => workspace.id),
    ['a', 'd'], 'the whole trailing pending run is dropped in one pass')
  // 宿主回滚：order 恢复成原序 ⇒ 旧尾部再次成为尾部 ⇒ 恒等，所有行回到原位。
  const rolledBack = order(['a', 'b', 'c', 'd'])
  assert.deepEqual(deriveWith({ local: rolledBack }, removalBC)[0].workspaces.map(workspace => workspace.id),
    ['a', 'b', 'c', 'd'], 'a rolled-back order restores every row (no wrong drop)')
})

test('projection cache: a non-ok derive invalidates the sink evidence until the authority frame', () => {
  // 评审 A 的 Minor 2（已登记边界）：意图发布后、下沉帧之前若有一次非 ok 派生，缓存条目不再带
  // tailWorkspaceId ⇒ 下一次下沉帧没有证据、不纠正，且该帧成为新基准 ⇒ 纠正被锁到权威 remove 帧
  // 为止（与修复前同形、自愈；不是"只差一帧"）。
  const cache = createServerProjectionCache()
  const order = (ids: readonly string[]): InstanceAggregate => ({
    state: 'ok', error: null, archiveSetKnown: true, archivedSessionIds: [],
    workspaces: ids.map(id => ({ workspaceId: id, path: '/' + id, title: id, sessionIds: [], createdAt: '', updatedAt: '' })),
    sessions: [],
  })
  const deriveWith = (aggregates: Record<string, InstanceAggregate>, removals?: WorkspaceRemovalLedger) =>
    deriveServers(READY_HEALTH, [], [], {}, aggregates,
      {}, {}, {}, 'local', {}, {}, {}, {}, {}, {}, {}, 'zh', {}, cache, undefined, undefined, removals)
  const removal: WorkspaceRemovalLedger = { local: [{ workspaceId: 'b', at: 1 }] }

  deriveWith({ local: order(['a', 'b', 'c']) })
  deriveWith({ local: { state: 'error', error: 'disconnected', workspaces: [], sessions: [], archivedSessionIds: [] } })
  const sunk = deriveWith({ local: order(['a', 'c', 'b']) }, removal)
  assert.deepEqual(sunk[0].workspaces.map(workspace => workspace.id), ['a', 'c', 'b'],
    'no evidence ⇒ one uncorrected frame (the pre-fix shape), self-healed by the authority frame')
})

test('projection cache: a removed source releases its entry', () => {
  const f = fixture()
  const cache = createServerProjectionCache()
  derive(f, cache)
  assert.equal(cache.entries.size, 2)
  derive({ ...f, remoteInstances: [] }, cache)
  assert.equal(cache.entries.size, 1, 'entries follow the live source set')
})

test('projection signature cache: fragments are byte-identical to the pure signature', () => {
  const servers = derive(fixture())
  const cache = createChamberProjectionSignatureCache()
  assert.equal(cachedServersProjectionSignature(servers, cache), serversProjectionSignature(servers))
  assert.equal(cachedServersProjectionSignature(servers), serversProjectionSignature(servers), 'no cache stays pure')
})

test('projection signature cache: remembered signatures serve the published array only', () => {
  const servers = derive(fixture())
  const computed = serversProjectionSignature(servers)
  rememberServersProjectionSignature(servers, 'remembered')
  assert.equal(cachedServersProjectionSignature(servers), 'remembered')
  assert.equal(cachedServersProjectionSignature([...servers]), computed, 'a copy is not remembered')
})

/** facts 通道完整行形（session-facts-source.SessionFactsRow）。 */
function factsRow(over: Partial<SessionFactsRow> = {}): SessionFactsRow {
  return {
    sessionId: 's1', running: false, pendingKind: null, subagentCount: 0, updatedAt: 5,
    completedAt: null, completedAtSource: null, lastTurnEnd: null, factAt: 5, ...over,
  }
}

function factsSnapshot(rows: Record<string, SessionFactsRow>): SessionFactsSnapshot {
  return {
    verdict: 'ok', degradation: null, mode: 'sse', hostState: 'ready', serviceable: true,
    stale: false, cursor: 1, lastEventAt: null, baselines: 1, rows,
  }
}

test('I-12 facts overlay: activity is the lineage classification, never the raw count', () => {
  const f = fixture()
  const servers = deriveServers(READY_HEALTH, [], f.remoteInstances, f.remoteStatus, f.aggregates,
    {}, {}, {}, 'local', {}, {}, {}, {}, {}, {}, {}, 'zh',
    { [REMOTE_SOURCE_ID]: factsSnapshot({
      a: factsRow({ sessionId: 'a', subagentCount: 2, lineageVerified: true }),
      b: factsRow({ sessionId: 'b', lineageVerified: true }),
      c: factsRow({ sessionId: 'c', subagentKnown: true }),
      d: factsRow({ sessionId: 'd', subagentCount: 3 }),
    }) })
  const remote = servers.find(server => server.id === REMOTE_SOURCE_ID)
  const sessions = remote?.runtime?.sessions ?? {}
  assert.equal(sessions.a?.subagentActivity, 'running', 'verified running child = busy')
  assert.equal(sessions.a?.runningSubagents, 2, 'the count still rides for display')
  assert.equal(sessions.b?.subagentActivity, 'none', 'verified zero children = idle')
  assert.equal(sessions.c?.subagentActivity, 'running', 'known durable child fails closed (busy)')
  assert.equal(sessions.c?.runningSubagents, undefined, 'no positive count is invented')
  assert.equal(sessions.d?.subagentActivity, 'unknown', 'unverified presence count is never running')
  assert.equal(sessions.d?.runningSubagents, 3, 'the raw count still rides, but only for display')
})


test('I-12 facts overlay: the RUNNING count (not raw presence) drives activity and display', () => {
  // P2a 网关行带运行数前，presence 只作 unknown；带运行数后必须用**运行数**判定，
  // 否则「3 个在场、0 个在跑」会被误判成 busy（并把 3 当运行数显示）。
  const f = fixture()
  const servers = deriveServers(READY_HEALTH, [], f.remoteInstances, f.remoteStatus, f.aggregates,
    {}, {}, {}, 'local', {}, {}, {}, {}, {}, {}, {}, 'zh',
    { [REMOTE_SOURCE_ID]: factsSnapshot({
      a: factsRow({ sessionId: 'a', subagentCount: 3, subagentRunningCount: 0, lineageVerified: true }),
      b: factsRow({ sessionId: 'b', subagentCount: 3, subagentRunningCount: 2, lineageVerified: true }),
    }) })
  const remote = servers.find(server => server.id === REMOTE_SOURCE_ID)
  const sessions = remote?.runtime?.sessions ?? {}
  assert.equal(sessions.a?.subagentActivity, 'none', '在场 3 但运行 0 ⇒ idle（不是 busy）')
  assert.equal(sessions.a?.runningSubagents, undefined, '运行数为 0 时不显示在场数')
  assert.equal(sessions.b?.subagentActivity, 'running', '运行数 >0 ⇒ busy')
  assert.equal(sessions.b?.runningSubagents, 2, '显示口径同样用运行数（六面同源）')
})

test('I-12 facts overlay: the inclusion predicate uses the RUNNING count too (presence zero must not drop the row)', () => {
  // N1：factsOverlay 的行纳入谓词必须与同函数的分类口径一致。旧谓词用在场的
  // subagentCount（present 数），P2a 行「在场 0 / 运行 2」会被整行 continue：
  // activity 与 runningSubagents 一起不发布（呈现面静默丢证据），直到 producer 补 factAt。
  // 这里 x/y 的 factAt 保持 0（不靠 I5 的 factAt 通路兜过纳入），只有运行数能救它们。
  const f = fixture()
  const servers = deriveServers(READY_HEALTH, [], f.remoteInstances, f.remoteStatus, f.aggregates,
    {}, {}, {}, 'local', {}, {}, {}, {}, {}, {}, {}, 'zh',
    { [REMOTE_SOURCE_ID]: factsSnapshot({
      x: factsRow({ sessionId: 'x', subagentCount: 0, subagentRunningCount: 2, factAt: 0 }),
      y: factsRow({ sessionId: 'y', subagentCount: 0, subagentRunningCount: 2, lineageVerified: true, factAt: 0 }),
      // 真实新网关的 idle 形状（r-gateway 弱锁②）：运行数 0、认证位缺席、presence 仍在。
      z: factsRow({ sessionId: 'z', subagentCount: 3, subagentRunningCount: 0 }),
    }) })
  const sessions = servers.find(server => server.id === REMOTE_SOURCE_ID)?.runtime?.sessions ?? {}
  assert.equal(sessions.x?.runningSubagents, 2, '运行数 >0 的行必须过桥（旧在场数谓词会整行跳过）')
  assert.equal(sessions.x?.subagentActivity, 'unknown', '未认证位的运行计数只作 presence（绝不 busy）')
  assert.equal(sessions.y?.subagentActivity, 'running', '认证 + 运行数 >0 ⇒ busy（呈现面与判定面 running 口径一致）')
  assert.equal(sessions.y?.runningSubagents, 2)
  assert.equal(sessions.z?.subagentActivity, 'none', '运行数 0 ⇒ idle（新网关真实形状：无 verified 位也能证明不忙）')
  assert.equal(sessions.z?.runningSubagents, undefined, '运行数为 0 时不显示在场数')
})

test('projection signature cache: fragments are keyed by source identity (immutability contract)', () => {
  const servers = derive(fixture())
  const cache = createChamberProjectionSignatureCache()
  const before = cachedServersProjectionSignature(servers, cache)
  const mutated = servers[1] as unknown as { label: string }
  mutated.label = 'renamed-in-place'
  assert.equal(cachedServersProjectionSignature(servers, cache), before, 'identity-keyed fragment reuse')
  assert.notEqual(cachedServersProjectionSignature([servers[0], { ...servers[1] }]), before,
    'a new object recomputes its fragment')
})

/**
 * 仅开发档的页面渲染计数器（design 05 §3）：读面是页面全局
 * `globalThis.__dshChamberRenderCounters()`（devtools/inspector 现场可读；无 UI、无持久化）。
 * 这里锁三件事：变化来源计数按对象身份、签名缓存命中/未命中与派生行数的读数会动、
 * 以及投影网关一次真实派生记为「实际派生的会话行数」。
 */
interface RenderCountersReading {
  publishes: number
  lastChangedSources: number
  maxChangedSources: number
  signatureRememberedHits: number
  signatureFragmentHits: number
  signatureFragmentMisses: number
  sidebarRowDerivations: number
}

function readRenderCounters(): RenderCountersReading {
  const read = (globalThis as { __dshChamberRenderCounters?: () => RenderCountersReading }).__dshChamberRenderCounters
  assert.equal(typeof read, 'function', 'the devtools-only read view is installed with the counter module')
  return (read as () => RenderCountersReading)()
}

test('render counters: changed-source counting is identity-based', () => {
  const a = { id: 'a' }
  const b = { id: 'b' }
  assert.equal(countChangedProjectionSources(null, [a, b]), 2, 'the first publish counts every source')
  assert.equal(countChangedProjectionSources([a, b], [a, b]), 0, 'identical identities do not change')
  assert.equal(countChangedProjectionSources([a, b], [b, a]), 0, 'a reorder is not a source change')
  assert.equal(countChangedProjectionSources([a, b], [{ id: 'a' }, b]), 1, 'a replaced source counts once')
  assert.equal(countChangedProjectionSources([a, b], [a]), 1, 'a removed source counts')
  assert.equal(countChangedProjectionSources([a], [a, b]), 1, 'a new source counts')
})

test('render counters: publish, signature-cache and row-derivation readings move', () => {
  // 先跑一次派生，把「派生本身」的读数排除在 before/after 窗口外。
  const servers = derive(fixture())
  const before = readRenderCounters()
  recordProjectionPublish(7)
  const cache = createChamberProjectionSignatureCache()
  cachedServersProjectionSignature(servers, cache) // 2 fragment misses
  cachedServersProjectionSignature([...servers], cache) // 2 fragment hits (same source objects)
  rememberServersProjectionSignature(servers, 'remembered')
  cachedServersProjectionSignature(servers, cache) // 1 remembered hit (O(1))
  recordSidebarRowDerivations(3)
  const after = readRenderCounters()
  assert.equal(after.publishes - before.publishes, 1)
  assert.equal(after.lastChangedSources, 7)
  assert.ok(after.maxChangedSources >= 7)
  assert.equal(after.signatureFragmentMisses - before.signatureFragmentMisses, 2)
  assert.equal(after.signatureFragmentHits - before.signatureFragmentHits, 2)
  assert.equal(after.signatureRememberedHits - before.signatureRememberedHits, 1)
  assert.equal(after.sidebarRowDerivations - before.sidebarRowDerivations, 3)
})

test('render counters: one projection pass records the rows it actually derived', () => {
  const before = readRenderCounters().sidebarRowDerivations
  // 两个已连接来源 × 各 1 个 workspace × 各 1 行会话 ⇒ 2 行派生。
  derive(fixture(), createServerProjectionCache())
  assert.equal(readRenderCounters().sidebarRowDerivations - before, 2)
})

