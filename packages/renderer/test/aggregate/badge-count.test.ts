import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { projectArchivedSessionIds, projectBadgeCount, projectRunningSessionIds } from '../../src/badge-count.ts'
// 徽标推送的有界重推链：hook 本体是 React 效果簇（node 测试不可渲染），链的调度
// 语义由 use-badge-count.ts 的 createBadgePushRetry 承载（纯注入缝，fake timer 直驱）。
import { createBadgePushRetry } from '../../src/app-hooks/use-badge-count.ts'
import { badgeSuppressionFacts, createBadgeCountProjection } from '../../src/badge-projection.ts'

test('source-local badge projection skips unchanged rosters and reacts to archive and running facts', () => {
  let reads = 0
  const other: ChamberServerAggregate = {
    id: 'other', sourceFingerprint: 'other', label: 'other', kind: 'dsh', transport: 'ssh', connected: true, phase: 'ready',
    updatedAt: 0, workspaces: [{
      id: 'w', title: '', get sessions() { reads++; return [{ id: 's', title: '', displayTitle: 's' }] },
    }],
    runtime: { sessions: { s: { completed: true } } },
  }
  const own = { ...other, id: 'own', sourceFingerprint: 'own', workspaces: [] }
  const count = createBadgeCountProjection()
  const project = (current: ChamberServerAggregate, archiveEcho = {}) =>
    count({ servers: [current, other], correctionArms: {}, archiveEcho })
  assert.equal(project(own), 2)
  assert.equal(reads, 1)
  assert.equal(project({ ...own, runtime: { ...own.runtime!, current: 's' } }), 2)
  assert.equal(reads, 1)
  assert.equal(project(own, { own: [{ sessionId: 's' }] }), 1)
  assert.equal(reads, 1)
  const running = { ...own, workspaces: [{ id: 'w', title: '', sessions: [{ id: 's', title: '', displayTitle: 's', running: true }] }] }
  assert.equal(project(running), 1)
  assert.equal(reads, 1)
})
// INV7 同拍对拍：徽标消费的 presented 就是侧栏唯一谓词（sessionRowState）的结果，
// 经生产映射 badgeSuppressionFacts 喂入（纯函数，直测不引入 React 渲染）。
import {
  deriveArchivedSessions,
  deriveServerWorkspaces,
  deriveTodoAttention,
  mergeRuntimeFacts,
  runtimeReportSignature,
  sessionRowState,
  subagentActivityOf,
  type ChamberServerAggregate,
  type GoalFact,
  type InstanceRuntimeReport,
} from '@dsh-chamber/dsh-chamber-client-core'

// ---- 空集 / 缺来源：0（清除）----

test('projectBadgeCount: empty and missing inputs are zero', () => {
  assert.equal(projectBadgeCount({}), 0)
  assert.equal(projectBadgeCount(undefined), 0)
  assert.equal(projectBadgeCount({ local: {} }), 0)
})

// ---- 单来源 ----

test('projectBadgeCount: counts only armed (true) sessions, ignores false entries', () => {
  assert.equal(
    projectBadgeCount({ local: { a: true, b: false, c: true } }),
    2,
  )
  assert.equal(projectBadgeCount({ local: { a: false, b: false } }), 0)
})

// ---- 跨来源求和（每来源各算各的，同 id 会话跨来源独立）----

test('projectBadgeCount: sums across sources', () => {
  assert.equal(
    projectBadgeCount({
      local: { a: true, b: true },
      'dsh-abc123': { c: true },
      'gateway-xyz789': { d: false },
    }),
    3,
  )
})

test('projectBadgeCount: same session id on different sources counts independently', () => {
  assert.equal(
    projectBadgeCount({
      local: { s: true },
      'dsh-abc123': { s: true },
    }),
    2,
  )
})

// ---- 阅读解除的镜像（蓝点状态怎么变，计数就怎么变）----

test('projectBadgeCount: reading-disarm shrinks the count', () => {
  const before = projectBadgeCount({ local: { a: true, b: true } })
  assert.equal(before, 2)
  // 正在阅读 → 解除（蓝点删除该会话）→ 计数回落。
  assert.equal(projectBadgeCount({ local: { b: true } }), 1)
  // 全部解除 → 0 = 清除徽标。
  assert.equal(projectBadgeCount({ local: {} }), 0)
})

// ---- 运行期压制（与侧栏行尾同一优先级：running 压 completed）----

test('a RUNNING row is not counted, and the count returns when it idles', () => {
  const runtime = { local: { sessions: { s1: { completed: true } } } }
  const running = { local: new Set(['s1']) }
  assert.equal(projectBadgeCount(undefined, badgeSuppressionFacts(runtime, running)), 0,
    'the row presents its running ring, never the dot: the badge must not light a bubble for it')
  assert.equal(projectBadgeCount(undefined, badgeSuppressionFacts(runtime, {})), 1,
    'idle again: the retained unread bit counts (the run only masked the presentation)')
  // 修正臂行同规：臂在重跑期间保留（与官方位同终点），徽标只在运行期遮蔽。
  assert.equal(projectBadgeCount({ local: { s1: true } }, badgeSuppressionFacts(runtime, running)), 0)
  assert.equal(projectBadgeCount({ local: { s1: true } }, badgeSuppressionFacts(runtime, {})), 1)
})

test('a pending interaction suppresses the older unread completion', () => {
  // 行尾优先级 pending > running > completed：等待用户回答的行不呈现完成点，徽标同规。
  const armed = { local: { s1: true } }
  const asking = badgeSuppressionFacts({ local: { sessions: { s1: { completed: true, pending: 'question' } } } }, {})
  assert.equal(projectBadgeCount(armed, asking), 0)
  const idle = badgeSuppressionFacts({ local: { sessions: { s1: { completed: true } } } }, {})
  assert.equal(projectBadgeCount(armed, idle), 1)
})

test('the projection running set is per source: one source running never masks another', () => {
  const runtime = {
    'dsh-a': { sessions: { s: { completed: true } } },
    'dsh-b': { sessions: { s: { completed: true } } },
  }
  const facts = badgeSuppressionFacts(runtime, { 'dsh-a': new Set(['s']) })
  assert.equal(projectBadgeCount({ 'dsh-a': { s: true }, 'dsh-b': { s: true } }, facts), 1,
    'only dsh-a is running; the same id on dsh-b keeps its dot')
})

test('projectRunningSessionIds: the aggregate running bit is the badge suppression source', () => {
  const ids = projectRunningSessionIds([
    { id: 'grid', workspaces: [{ sessions: [{ id: 'a', running: true }, { id: 'b', running: false }, { id: 'c' }] }] },
    { id: 'idle', workspaces: [{ sessions: [{ id: 'x', running: false }] }] },
  ])
  assert.deepEqual([...ids.grid], ['a'])
  assert.equal('idle' in ids, false, 'a source with no running rows carries no key (absent = no suppression)')
})

test('facts-only provenance: the running row is masked through the projection bit', () => {
  // facts-only：合并 runtime 行只有 completed（overlay 不供 running），行尾环取聚合位。
  const merged = mergeRuntimeFacts(undefined, { s1: true }, { s1: { subagentActivity: 'idle' } })
  assert.equal(merged?.sessions?.s1?.running, undefined, 'no channel running on a facts-only row')
  assert.equal(merged?.sessions?.s1?.completed, true)
  const runningIds = projectRunningSessionIds([{ id: 'gw', workspaces: [{ sessions: [{ id: 's1', running: true }] }] }])
  const runtime = { gw: merged }
  assert.equal(projectBadgeCount({ gw: { s1: true } }, badgeSuppressionFacts(runtime, runningIds)), 0,
    'the row presents its running ring; the Dock must not bubble for it')
  assert.equal(projectBadgeCount({ gw: { s1: true } }, badgeSuppressionFacts(runtime, {})), 1, 'idle again ⇒ counted')
})

test('row/badge parity: the badge reads the row face answer (INV7 across every gate)', () => {
  const active: GoalFact = { goalId: 'g', revision: 1, phase: 'active' }
  const goals: Array<GoalFact | null | undefined> = [undefined, null, active, { ...active, phase: 'paused' }]
  for (const goal of goals) {
    for (const running of [true, false]) {
      for (const pending of [undefined, 'question'] as const) {
        for (const subagentActivity of ['none', 'running', 'unknown'] as const) {
          for (const stale of [false, true]) {
            const row = sessionRowState({ running, completed: true, pending, subagentActivity, stale, goal })
            const runtime = { local: { sessions: { s1: { completed: true, pending, subagentActivity, ...(goal === undefined ? {} : { goal }) } }, ...(stale ? { stale: true } : {}) } }
            const count = projectBadgeCount(
              { local: { s1: true } },
              badgeSuppressionFacts(runtime, running ? { local: new Set(['s1']) } : {}),
            )
            assert.equal(count, row.completedVisible ? 1 : 0,
              'badge/row diverged for running=' + String(running) + ' pending=' + String(pending)
                + ' subagents=' + subagentActivity + ' stale=' + String(stale) + ' goal=' + JSON.stringify(goal))
          }
        }
      }
    }
  }
})

// ---- 来源退役（channel clear 删除整来源）----

test('projectBadgeCount: a retired source drops its dots from the count', () => {
  const withSource = projectBadgeCount({
    local: { a: true },
    'dsh-abc123': { x: true, y: true },
  })
  assert.equal(withSource, 3)
  assert.equal(projectBadgeCount({ local: { a: true } }), 1)
})

// ---- 行脸压制位（presented）：子代理与失败关闭 busy（design 06 §4.5、19 §3.7）----
// 父回合结束但后台子代理仍存活时，行尾呈现子代理环而非蓝点；徽标读行脸的同一答案，
// 不再自己复述优先级阶梯——阶梯的单源是 session-row-state.ts。

test('an armed session whose background subagents still run is not counted', () => {
  const armed = { local: { a: true, b: true } }
  const runtime = {
    local: {
      sessions: {
        a: { completed: true, runningSubagents: 2, subagentActivity: subagentActivityOf({ running: false, runningSubagents: 2 }, false) },
        b: { completed: true, subagentActivity: 'none' as const },
      },
    },
  }
  assert.equal(projectBadgeCount(armed), 2)
  assert.equal(projectBadgeCount(armed, badgeSuppressionFacts(runtime, {})), 1, 'only b is a presented completion')
})

test('suppression is per session and per source', () => {
  const armed = { local: { a: true, b: true }, 'dsh-abc123': { x: true, y: true } }
  const runtime = {
    local: { sessions: { a: { completed: true, subagentActivity: 'running' as const } } },
    // x 有事实行且子代理存活 → 压制；y 无事实行 → 无压制信息不臆测，照计。
    'dsh-abc123': { sessions: { x: { completed: true, subagentActivity: 'running' as const } } },
  }
  assert.equal(projectBadgeCount(armed, badgeSuppressionFacts(runtime, {})), 2, 'b + y')
  // 无运行时事实快照的来源（gateway-xyz789）整体照常计入。
  const withGhost = { ...runtime, 'gateway-xyz789': { sessions: { z: { completed: true, subagentActivity: 'running' as const } } } }
  assert.equal(projectBadgeCount(armed, badgeSuppressionFacts(withGhost, {})), 2, 'z 未武装，无关')
})

test('the count follows the presented bit across subagent start/finish', () => {
  // 同一武装账本在「子代理运行 → 结束」间 0 → 1：没有重新武装工作，纯投影随行事实收敛。
  const armed = { local: { a: true } }
  const at = (activity: 'running' | 'none') => badgeSuppressionFacts(
    { local: { sessions: { a: { completed: true, subagentActivity: activity } } } }, {})
  assert.deepEqual([at('running'), at('none')].map(facts => projectBadgeCount(armed, facts)), [0, 1])
  assert.equal(projectBadgeCount(armed), 1, 'no runtime facts = no suppression information')
})

test('an explicit zero count or an unknown activity is NOT suppressed', () => {
  const armed = { local: { a: true } }
  const plain = badgeSuppressionFacts({ local: { sessions: { a: { completed: true } } } }, {})
  assert.equal(projectBadgeCount(armed, plain), 1)
  const unknown = badgeSuppressionFacts({ local: { sessions: { a: { completed: true, subagentActivity: 'unknown' } } } }, {})
  assert.equal(projectBadgeCount(armed, unknown), 1, 'unknown 中性（stale 的残留计数不是「正在干活」）')
  assert.equal(subagentActivityOf({ runningSubagents: 0 }, false), 'none')
})

test('I-12: a declared running activity suppresses even without a positive count (known busy)', () => {
  const armed = { local: { a: true } }
  const knownBusy = badgeSuppressionFacts(
    { local: { sessions: { a: { completed: true, subagentActivity: 'running', runningSubagents: 0 } } } }, {})
  assert.equal(projectBadgeCount(armed, knownBusy), 0)
})

// ---- 合并投影（裁决 14）：官方通道行 completed（无修正臂条目）必须计入，
// 否则会出现「侧栏蓝点/待办有、Dock 徽标无」的诚实分叉。计数输入 = 修正臂 ∨ 行 completed。

test('projectBadgeCount: a vendor-armed completion counts even with no ledger entry', () => {
  const facts = { local: { sessions: { a: { completed: true } } } }
  assert.equal(projectBadgeCount(undefined, facts), 1)
  assert.equal(projectBadgeCount({}, facts), 1)
})

test('projectBadgeCount: the union never double-counts one session', () => {
  const correctionArms = { local: { a: true } }
  const facts = { local: { sessions: { a: { completed: true } } } }
  assert.equal(projectBadgeCount(correctionArms, facts), 1, '臂 ∨ 行 completed 是并集，不是一个会话两条')
})

test('vendor-only rows obey the same presented gate', () => {
  const runtime = {
    local: { sessions: { a: { completed: true, subagentActivity: subagentActivityOf({ runningSubagents: 2 }, false) }, b: { completed: true } } },
  }
  assert.equal(projectBadgeCount({}, badgeSuppressionFacts(runtime, {})), 1, 'only b is a presented completion')
})

test('projectBadgeCount: an explicit false vendor flag does not arm', () => {
  const facts = { local: { sessions: { a: { completed: false } } } }
  assert.equal(projectBadgeCount({ local: {} }, facts), 0)
})

// ---- goal 呈现门（design 19 §3.2.1/§3.2.5）：目标相位 active（含 activation
// unknown）期间被压制的完成不得点亮 Dock——goal 走行脸的同一派生，徽标读 presented。

test('an active goal suppresses the armed completion (v5 §4)', () => {
  const armed = { local: { a: true, b: true } }
  const active: GoalFact = { goalId: 'g', revision: 1, phase: 'active' }
  const runtime: Record<string, InstanceRuntimeReport> = {
    local: {
      sessions: {
        a: { completed: true, goal: active },
        b: { completed: true, goal: { ...active, phase: 'paused' } },
      },
    },
  }
  assert.equal(projectBadgeCount(armed), 2, 'no suppression information = no suppression')
  assert.equal(projectBadgeCount(armed, badgeSuppressionFacts(runtime, {})), 1)
  // vendor-only 完成（无蓝点账本条目）同样受 goal 门压制。
  assert.equal(projectBadgeCount({}, badgeSuppressionFacts({ local: { sessions: { a: { completed: true, goal: active } } } }, {})), 0)
  // goal 缺席（该来源没有 goal 通路 / unknown）= 不压制，照常计入。
  assert.equal(projectBadgeCount({ local: { a: true } }, badgeSuppressionFacts({ local: { sessions: { a: {} } } }, {})), 1)
})

test('goal suppression is per session and per source', () => {
  const armed = { local: { a: true }, 'dsh-abc': { x: true, y: true } }
  const active: GoalFact = { goalId: 'g', revision: 1, phase: 'active' }
  const runtime = {
    local: { sessions: { a: { completed: true, goal: active } } },
    'dsh-abc': { sessions: { x: { completed: true, goal: active } } },
  }
  assert.equal(projectBadgeCount(armed, badgeSuppressionFacts(runtime, {})), 1, 'only the goal-free y is visible')
})

test('a stale source keeps the goal gate and drops the residual subagent count', () => {
  // stale 只把子代理残留计数降为 unknown（中性）；goal 门按相位，断连不自愈。
  const armed = { local: { a: true } }
  const active: GoalFact = { goalId: 'g', revision: 1, phase: 'active' }
  const staleRow = { local: { sessions: { a: { completed: true, runningSubagents: 2, goal: active } }, stale: true } }
  assert.equal(projectBadgeCount(armed, badgeSuppressionFacts(staleRow, {})), 0)
  const staleGoalFree = { local: { sessions: { a: { completed: true, runningSubagents: 2 } }, stale: true } }
  assert.equal(projectBadgeCount(armed, badgeSuppressionFacts(staleGoalFree, {})), 1)
})

// ---- F6 回归：stale-only 上报的去重链（签名 → 合并 → 徽标压制守卫）----
// use-bridge-subscriptions 用 runtimeReportSignature 去重运行时上报；签名不含
// report.stale 时「行不变、仅 stale 翻转」被吞，App 保留 live report，
// mergeRuntimeFacts 的 stale OR 失效——断连来源的残留子代理计数被当成 live，
// 蓝点被错误压制（计数 0）。本用例用同一组纯函数把这条链端到端钉住。

test('F6: a stale-only flip survives the runtime-report dedupe and keeps the badge honest', () => {
  const liveChannel: InstanceRuntimeReport = { sessions: { a: { running: false, runningSubagents: 2 } } }
  const staleChannel: InstanceRuntimeReport = { ...liveChannel, stale: true }
  // ①去重门必须看见翻转（签名相同的话下一条压根不会被提交，stale 永远不会到合并层）。
  assert.notEqual(runtimeReportSignature(liveChannel), runtimeReportSignature(staleChannel))
  // ②提交后的合并报告带 stale：残留子代理计数降为 unknown → 蓝点不再被压制。
  const merged = mergeRuntimeFacts(staleChannel, { a: true })
  assert.equal(merged?.stale, true)
  assert.equal(merged?.sessions.a?.subagentActivity, 'unknown')
  // 徽标侧读行脸派生：stale 的残留计数归一为 unknown（中性）⇒ presented 真；
  // 未提交新 report 时 App 仍持 live 行 ⇒ 归一为 running ⇒ presented 假（F6 的可见后果）。
  const armed = { local: { a: true } }
  const liveMerged = mergeRuntimeFacts(liveChannel, { a: true })
  assert.equal(projectBadgeCount(armed, badgeSuppressionFacts({ local: merged }, {})), 1)
  assert.equal(projectBadgeCount(armed, badgeSuppressionFacts({ local: liveMerged }, {})), 0)
})


// ---- 归档行排除（design 06 §3.4/§8.1、design 19 §3.7）----
// 归档行在任何窗口内呈现面上都不呈现「完成未读」：列表/搜索/悬停的状态槽留空、待办区
// 显式排除、且归档行不可打开（无法通过查看清除）——Dock 计入会留下一个既没有可见对应物、
// 也清不掉的数字，正是待办区已经拒绝的「永久幻影未读」。

test('projectBadgeCount: an archived session never counts, through either input arm', () => {
  const archived = { local: new Set(['a']) }
  // 修正臂路径与官方位路径都被排除；同来源的非归档行照常计数。
  assert.equal(projectBadgeCount({ local: { a: true, b: true } }, undefined, archived), 1)
  assert.equal(projectBadgeCount({}, { local: { sessions: { a: { completed: true } } } }, archived), 0)
  // 并集（臂 ∨ 官方位）仍只算一次：排除先于并集，两路都为真也不会漏成两条。
  assert.equal(
    projectBadgeCount({ local: { a: true } }, { local: { sessions: { a: { completed: true } } } }, archived),
    0,
  )
})

test('projectBadgeCount: the archived exclusion is per source, and absent/empty keeps old semantics', () => {
  // 同一个会话 id 在另一来源未归档时照常计数（行键控纪律与 correctionArms 相同）。
  assert.equal(
    projectBadgeCount({ local: { s: true }, 'dsh-x': { s: true } }, undefined, { local: new Set(['s']) }),
    1,
  )
  // 兼容锁：省略第三参、空表或空来源集合时行为与引入排除前逐字一致。
  assert.equal(projectBadgeCount({ local: { a: true } }), 1)
  assert.equal(projectBadgeCount({ local: { a: true } }, undefined, {}), 1)
  assert.equal(projectBadgeCount({ local: { a: true } }, undefined, { local: new Set() }), 1)
  // 排除集自身不产生来源：没有臂/事实输入时仍是 0。
  assert.equal(projectBadgeCount(undefined, undefined, { local: new Set(['a']) }), 0)
})

test('archived parity: list rows, todo strip and badge all drop the archived completion (INV7)', () => {
  // 归档行「视觉呈现面零呈现」的端到端纯函数对拍：默认筛选的投影不产行、待办不产条目、徽标也
  // 不得计入——三面读同一份归档事实，任何一面单独计数就是 INV7 分叉。
  const snapshot = {
    workspaces: [{
      workspaceId: 'w1', path: '/tmp/project', title: 'proj',
      sessionIds: ['s-done'], createdAt: '', updatedAt: '',
    }],
    sessions: [{
      sessionId: 's-done', running: false, blank: false,
      title: 'Done', cwd: '/tmp/project', updatedAt: 1,
    }],
    archivedSessionIds: ['s-done'],
    archiveSetKnown: true,
  }
  // default：归档行不进列表投影。
  const defaultRows = deriveServerWorkspaces(snapshot, 'src', '', undefined, 0, 'default')
    .flatMap(workspace => workspace.sessions)
  assert.deepEqual(defaultRows, [], '归档行在默认筛选下不进列表投影')
  // show：归档行可见（原槽位、带稀疏 archived 位），状态槽仍留空——待办区必须**在行可见时**
  // 仍排除它，否则本用例走不到 todo-attention 的 archived 分支（空转断言）。
  const workspaces = deriveServerWorkspaces(snapshot, 'src', '', undefined, 0, 'show')
  const showRows = workspaces.flatMap(workspace => workspace.sessions)
  assert.deepEqual(showRows.map(row => row.id), ['s-done'], '归档行在 show 下回到原槽位')
  assert.equal(showRows[0]?.archived, true, '归档位是稀疏 true')
  const archivedSessions = deriveArchivedSessions(snapshot)
  assert.deepEqual(archivedSessions.map(row => row.sessionId), ['s-done'])
  const runtime: InstanceRuntimeReport = {
    sessions: { 's-done': { running: false, completed: true, subagentActivity: 'none' } },
  }
  const server: ChamberServerAggregate = {
    id: 'src', sourceFingerprint: 'f'.repeat(64), kind: 'dsh', transport: 'ssh', label: 'A',
    connected: true, phase: 'ready', workspaces, archivedSessions, archiveSetKnown: true,
    aggregateReady: true, runtime, updatedAt: 0,
  }
  assert.deepEqual(
    deriveTodoAttention([server], { filters: { completed: true, ask: true, request: true } }),
    [],
    '归档行可见时也不进待办区（todo-attention.ts 的显式排除分支）',
  )
  const excluded = { src: new Set(archivedSessions.map(row => row.sessionId)) }
  assert.equal(
    projectBadgeCount({ src: { 's-done': true } }, { src: runtime }, excluded),
    0,
    '徽标与行/待办同一读取形态：归档行的武装/官方位不计数',
  )
  // 反证：同一会话未归档（第三参缺席）时计数为 1——排除集是唯一差异。
  assert.equal(projectBadgeCount({ src: { 's-done': true } }, { src: runtime }), 1)
})

test('projectArchivedSessionIds: authoritative set ∪ page archive echo, per source', () => {
  const servers = [
    { id: 'a', archivedSessions: [{ sessionId: 's1' }] },
    { id: 'b' },
  ]
  const echo = { b: [{ sessionId: 's2', at: 1 }] }
  const ids = projectArchivedSessionIds(servers, echo)
  assert.deepEqual([...(ids.a ?? [])], ['s1'], '权威归档集进入排除集')
  assert.deepEqual([...(ids.b ?? [])], ['s2'], '本页归档回声（未挂载来源的墓碑）同样进入排除集')
  // 同一 id 同时来自权威集与回声：集合语义去重。
  assert.deepEqual(
    [...(projectArchivedSessionIds([{ id: 'a', archivedSessions: [{ sessionId: 's1' }] }], { a: [{ sessionId: 's1', at: 1 }] }).a ?? [])],
    ['s1'],
  )
  // 无归档的来源不产键——排除集缺席时 projectBadgeCount 的语义与引入前逐字一致。
  assert.deepEqual(projectArchivedSessionIds([{ id: 'a' }]), {})
  assert.deepEqual(projectArchivedSessionIds([]), {})
})

// ---- 有界重推链（design 19 §3.7 / M4）：连续失败、取代与卸载 -----------------

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createBadgeTimers() {
  let nextId = 1
  const pending = new Map<number, () => void>()
  return {
    setTimer(callback: () => void, _ms: number): unknown {
      const id = nextId
      nextId += 1
      pending.set(id, () => {
        pending.delete(id)
        callback()
      })
      return id
    },
    clearTimer(handle: unknown): void {
      pending.delete(handle as number)
    },
    runNext(): boolean {
      const id = [...pending.keys()].sort((a, b) => a - b)[0]
      if (id === undefined) return false
      pending.get(id)?.()
      return true
    },
    pendingCount(): number {
      return pending.size
    },
  }
}

/** 让 push 的 reject 回调（微任务）跑完。 */
async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function createChain(options: {
  push?: (count: number) => Promise<unknown> | undefined
  timers: ReturnType<typeof createBadgeTimers>
  errors?: unknown[]
}) {
  return createBadgePushRetry({
    push: options.push ?? (() => undefined),
    setTimer: options.timers.setTimer,
    clearTimer: options.timers.clearTimer,
    warn: error => { options.errors?.push(error) },
  })
}

test('badge retry chain: consecutive rejections retry once each, then warn at exhaustion', async () => {
  const timers = createBadgeTimers()
  const calls: Array<{ count: number; pending: Deferred }> = []
  const errors: unknown[] = []
  const chain = createChain({
    timers,
    errors,
    push: count => {
      const pending = deferred()
      calls.push({ count, pending })
      return pending.promise
    },
  })
  chain.start(7, 1, 40)
  assert.deepEqual(calls.map(call => call.count), [7])
  assert.equal(timers.pendingCount(), 0, 'a push in flight has no timer yet')
  calls[0]!.pending.reject(new Error('ipc-1'))
  await settle()
  assert.equal(timers.pendingCount(), 1, 'the first rejection schedules exactly one retry timer')
  assert.equal(timers.runNext(), true)
  assert.deepEqual(calls.map(call => call.count), [7, 7])
  calls[1]!.pending.reject(new Error('ipc-2'))
  await settle()
  assert.equal(timers.pendingCount(), 0, 'attemptsLeft 0 = exhausted, no further timer')
  assert.equal(errors.length, 1, 'exhaustion warns exactly once')
  assert.equal(timers.runNext(), false)
})

test('badge retry chain: an honest applied:false receipt retries like a rejection, then warns (W4)', async () => {
  const timers = createBadgeTimers()
  const calls: Array<{ count: number; pending: Deferred<unknown> }> = []
  const errors: unknown[] = []
  const chain = createChain({
    timers,
    errors,
    push: count => {
      const pending = deferred<unknown>()
      calls.push({ count, pending })
      return pending.promise
    },
  })
  chain.start(5, 1, 40)
  calls[0]!.pending.resolve(false) // Electron 腿的显式未应用
  await settle()
  assert.equal(timers.pendingCount(), 1, '回执未应用 = 未派发 ⇒ 排一次重试')
  assert.equal(timers.runNext(), true)
  assert.deepEqual(calls.map(call => call.count), [5, 5])
  calls[1]!.pending.resolve({ applied: false, reason: 'swift-edge-ui-unavailable:setBadge:no-window' })
  await settle()
  assert.equal(timers.pendingCount(), 0, '预算耗尽不再排')
  assert.equal(errors.length, 1, '耗尽时 loud 一次')
  assert.match(String((errors[0] as Error).message), /badge not applied/)
})

test('badge retry chain: an applied receipt (or an absent verdict) never retries (W4)', async () => {
  const timers = createBadgeTimers()
  const calls: Array<{ count: number; pending: Deferred<unknown> }> = []
  const errors: unknown[] = []
  const chain = createChain({
    timers,
    errors,
    push: count => {
      const pending = deferred<unknown>()
      calls.push({ count, pending })
      return pending.promise
    },
  })
  chain.start(3, 2, 40)
  calls[0]!.pending.resolve(true)
  await settle()
  assert.equal(timers.pendingCount(), 0, '已应用不重试')
  chain.start(4, 2, 40)
  calls[1]!.pending.resolve({ applied: true })
  await settle()
  assert.equal(timers.pendingCount(), 0, 'applied:true 不重试')
  chain.start(5, 2, 40)
  calls[2]!.pending.resolve(undefined)
  await settle()
  assert.equal(timers.pendingCount(), 0, '缺省视为已应用（绝不误重试）')
  assert.equal(errors.length, 0)
})

test('badge retry chain: a newer start clears the pending timer and supersedes the in-flight chain', async () => {
  const timers = createBadgeTimers()
  const calls: Array<{ count: number; pending: Deferred }> = []
  const chain = createChain({
    timers,
    push: count => {
      const pending = deferred()
      calls.push({ count, pending })
      return pending.promise
    },
  })
  chain.start(1, 3, 40)
  const superseded = calls[0]!.pending
  // 旧链还在途时 effect 重跑（计数变化）：start 换代并清 pending。
  chain.start(2, 3, 40)
  assert.deepEqual(calls.map(call => call.count), [1, 2])
  superseded.reject(new Error('late rejection of the superseded chain'))
  await settle()
  assert.equal(timers.pendingCount(), 0, 'a superseded chain can never arm a timer')
  // 活链自己失败才排 timer，且链上只有一条。
  calls[1]!.pending.reject(new Error('ipc'))
  await settle()
  assert.equal(timers.pendingCount(), 1)
  assert.equal(timers.runNext(), true)
  assert.deepEqual(calls.map(call => call.count), [1, 2, 2])
})

test('badge retry chain: cancel clears the pending timer and stops an in-flight rejection (unmount)', async () => {
  const timers = createBadgeTimers()
  const calls: Array<{ count: number; pending: Deferred }> = []
  const chain = createChain({
    timers,
    push: count => {
      const pending = deferred()
      calls.push({ count, pending })
      return pending.promise
    },
  })
  chain.start(5, 3, 40)
  calls[0]!.pending.reject(new Error('ipc'))
  await settle()
  assert.equal(timers.pendingCount(), 1)
  chain.cancel()
  assert.equal(timers.pendingCount(), 0, 'unmount clears the pending retry timer')
  assert.equal(timers.runNext(), false)
  // 卸载后到达的 reject 不得再排 timer。
  chain.start(6, 3, 40)
  const late = calls[1]!.pending
  chain.cancel()
  late.reject(new Error('after unmount'))
  await settle()
  assert.equal(timers.pendingCount(), 0)
  // cancel 后重新 start（StrictMode 重挂）仍工作；成功不重推。
  chain.start(8, 1, 40)
  calls[2]!.pending.resolve()
  await settle()
  assert.deepEqual(calls.map(call => call.count), [5, 6, 8])
  assert.equal(timers.pendingCount(), 0)
})

test('badge retry chain: an absent bridge face never schedules a retry and never warns', async () => {
  const timers = createBadgeTimers()
  const chain = createChain({ timers, push: () => undefined })
  chain.start(0, 3, 40)
  await settle()
  assert.equal(timers.pendingCount(), 0)
})

test('badge retry chain: start reports whether it dispatched (the count-change gate may only commit on true)', async () => {
  const timers = createBadgeTimers()
  const calls: number[] = []
  const live = createChain({ timers, push: count => { calls.push(count); return Promise.resolve() } })
  assert.equal(live.start(0, 3, 40), true,
    'a dispatched push returns true — the hook commits pushedCountRef only on this value')
  assert.deepEqual(calls, [0])
  // 缺桥 / 版本偏斜（window.dshChamber.badge 缺失或没有 set）：push 返回 undefined，
  // 没有可重试的调用 ⇒ start 必须返回 false（调用方不得提交计数，下一次 effect 用同一计数重试）。
  const absent = createChain({ timers, push: () => undefined })
  assert.equal(absent.start(0, 3, 40), false, 'an absent bridge must not be reported as dispatched')
  assert.equal(absent.start(0, 3, 40), false, 'and the same count may be re-attempted until it dispatches')
  await settle()
  assert.equal(timers.pendingCount(), 0, 'nothing dispatched = no retry timer to arm')
})

/**
 * (h) 计数变化闸是 effect 内联逻辑，本包没有 React 渲染 harness（不为此引入第二套运行时）：
 * 用源码语义锁钉住「同计数不得二次 push」与「缺桥/版本偏斜时首推不被闸吞」。变异删掉
 * `pushedCountRef.current === count` 闸、或把提交改成无条件，本用例即红。
 */
test('badge count-change gate: same-count effects never re-push and a failed dispatch never commits', () => {
  const hook = readFileSync(
    fileURLToPath(new URL('../../src/app-hooks/use-badge-count.ts', import.meta.url)), 'utf8')
  const effect = hook.slice(hook.indexOf('const count = countFor('), hook.indexOf('// 桥迟到的兜底'))
  assert.ok(effect.length > 0, 'the count projection effect must exist')
  const publishAt = effect.indexOf('publishBadgeCount(count)')
  // ① 闸：与上次真正推出去的计数相同 ⇒ 直接返回（runtimeFacts/correctionArms 换身份 4.8Hz 重推）。
  const gateAt = effect.indexOf('if (pushedCountRef.current === count) return')
  assert.notEqual(gateAt, -1, 'the count-change gate must exist (same count must not re-push)')
  // ② 提交：只有 start 真的派发（true）才提交；缺桥/版本偏斜（push 返回 undefined ⇒ start false）不提交，
  //    下一次 effect 用同一计数重试 —— 首个计数（含重载复位的 0）永不丢。
  const startAt = effect.indexOf('if (badgeRetry.start(count, retryLimit, retryMs)) pushedCountRef.current = count')
  assert.notEqual(startAt, -1, 'the commit must be conditional on start() returning true')
  assert.ok(publishAt !== -1 && publishAt < gateAt && gateAt < startAt,
    'order: publish the readback value, gate the duplicate, then dispatch')
  const commits = effect.match(/pushedCountRef\.current = count/g) ?? []
  assert.equal(commits.length, 1, 'the gate is committed exactly once, only behind the dispatched boolean')
  // ③ 桥面缺失/版本偏斜的 push 实现返回 undefined（typeof 守卫），start 因此对首推返回 false。
  assert.match(hook, /if \(badge === undefined \|\| typeof badge\.set !== 'function'\) return undefined/,
    'the push seam must degrade an absent/skewed bridge face to undefined, never throw')
})

/**
 * (h2) 桥迟到兜底的收窄（W4）：桥正常时兜底 interval 不得重复推同一计数（绕过闸的冗余 IPC），
 * 但桥缺席/版本偏斜时仍必须有界探测到桥出现、经**同一闸**推当前计数（重载复位 0 永不丢）。
 */
test('badge bridge-late fallback: only for a bridge that was absent at mount, and it goes through the gate', () => {
  const hook = readFileSync(
    fileURLToPath(new URL('../../src/app-hooks/use-badge-count.ts', import.meta.url)), 'utf8')
  const fallback = hook.slice(hook.indexOf('W4：只在**挂载时桥确实缺席**'))
  assert.ok(fallback.length > 0, 'the bridge-late fallback must exist')
  const mountCheckAt = fallback.indexOf("if (badgeAtMount !== undefined && typeof badgeAtMount.set === 'function') return")
  const probeAt = fallback.indexOf('const badge = window.dshChamber?.badge')
  const gateAt = fallback.indexOf('if (pushedCountRef.current === badgeCountRef.current) return')
  const commitAt = fallback.indexOf('if (badgeRetry.start(badgeCountRef.current, retryLimit, retryMs)) {')
  assert.notEqual(mountCheckAt, -1, 'bridge present at mount ⇒ the fallback must not arm an interval at all')
  assert.ok(probeAt !== -1 && probeAt > mountCheckAt, 'the fallback only runs when the mount-time bridge was missing')
  assert.ok(gateAt !== -1 && gateAt > probeAt, 'the late push must consult the same count-change gate')
  assert.ok(commitAt !== -1 && commitAt > gateAt, 'the late push must commit the gate only on a real dispatch')
})
