/**
 * deriveTodoAttention tests (sidebar todo area) — node:test. The derivation mirrors the row-level
 * state indicators exactly (pending > runningSubagents > running > completed), gates per-kind on
 * the filters, excludes the session being read (viewing source only), and orders waiting entries
 * before completed ones while preserving the projection scan order.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChamberServerAggregate, ChamberServerWorkspace, InstanceRuntimeReport } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { deriveTodoAttention, type TodoAttentionFilters } from '@dsh-chamber/dsh-chamber-client-core/todo-attention'

const ALL: TodoAttentionFilters = { completed: true, ask: true, request: true }

/** deriveTodoAttention for the 'local' viewing source (filters default to ALL). */
const run = (
  servers: ChamberServerAggregate[],
  view: { viewingSessionId?: string; filters?: TodoAttentionFilters } = {},
) => deriveTodoAttention(servers, { viewingSourceId: 'local', filters: ALL, ...view })

function session(id: string, extra: { title?: string; running?: boolean; updatedAt?: number } = {}) {
  const title = extra.title ?? `会话 ${id}`
  // The derived row carries the official display label (I3): the ladder over
  // the fixture facts — title, then (no cwd in these fixtures) the row id.
  return {
    id,
    title,
    displayTitle: title !== '' ? title : id,
    running: extra.running,
    updatedAt: extra.updatedAt,
  }
}

function workspace(id: string, sessions: ReturnType<typeof session>[]): ChamberServerWorkspace {
  return { id, title: `工作区 ${id}`, sessions }
}

function server(
  id: string,
  workspaces: ChamberServerWorkspace[],
  runtime: InstanceRuntimeReport | undefined,
  extra: { connected?: boolean } = {},
): ChamberServerAggregate {
  return {
    id,
    sourceFingerprint: id === 'local' ? 'local' : 'a'.repeat(64),
    kind: id === 'local' ? 'local' : 'dsh',
    transport: 'local',
    connected: extra.connected ?? true,
    phase: 'ready',
    label: id,
    workspaces,
    runtime,
    updatedAt: 0,
  }
}

test('an empty projection or a disconnected source yields no entries', () => {
  assert.deepEqual(run([server('local', [], undefined)]), [])
  const disconnected = server('r1', [workspace('w', [session('s1')])], {
    current: 's2', sessions: { s1: { completed: true } },
  }, { connected: false })
  assert.deepEqual(run([disconnected]), [])
})

test('a connected source WITHOUT a runtime snapshot yields no entries (defensive branch)', () => {
  // App 只对 connected 来源附加 merged runtime，但存在「connected 但 runtime 尚未到达/为空」的窗口：
  // `runtime === undefined` 显式再查一次是防御纵深（未知 ≠ 待办，不臆造），此用例直击该分支。
  const connectedNoRuntime = server('r1', [workspace('w', [session('s1'), session('s2')])], undefined)
  assert.deepEqual(run([connectedNoRuntime]), [], 'no runtime snapshot → no attention entries')
})

test('completed-but-unread rides the merged dot state (vendor/App union) and its display gates', () => {
  const withCompleted = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { completed: true } } })
  const entries = run([withCompleted])
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.kind, 'completed')
  assert.equal(entries[0]?.sourceId, 'r1')
  assert.equal(entries[0]?.sessionId, 's1')
  // No merged completed (no official bit, no correction arm) → no entry.
  const idle = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: {} } })
  assert.deepEqual(run([idle]), [])
  // a running row never claims the completed entry: the pinned Host keeps the
  // unread bit across a new turn (`turn/start` does not advance readTurn), so the
  // row presents its running ring (sessionStateDot order pending > subagents >
  // running > completed) and the strip goes silent in the same beat.
  const runningRow = server('r1', [workspace('w', [session('s1', { running: true })])], { sessions: { s1: { running: true, completed: true } } })
  assert.deepEqual(run([runningRow]), [])
  // …the same bit comes back the moment the row is idle again (masked, not cleared).
  const idleAgain = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { running: false, completed: true } } })
  assert.equal(run([idleAgain])[0]?.kind, 'completed')
  // facts-only（无壳）来源同规：合并事实行没有 running，行尾环取聚合位——条带读同一位。
  const factsOnly = server('gw', [workspace('w', [session('s1', { running: true })])], { sessions: { s1: { completed: true } } })
  assert.deepEqual(run([factsOnly]), [], 'a running projection row keeps the strip silent even without a channel bit')
  // 运行中的行**仍可**产出等待条目：pending/waiting 分支在 running 跳过之前返回，
  // 条带不得把「正在跑但在等用户回答」的会话一起吞掉（与行尾 pending 徽标同档）。
  const runningAsking = server('r1', [workspace('w', [session('s1', { running: true })])],
    { sessions: { s1: { running: true, pending: 'question', completed: true } } })
  assert.deepEqual(run([runningAsking]).map(entry => entry.kind), ['question'],
    'a running row waiting on the user keeps its waiting entry (pending outranks running)')
  // …a live background-subagent count does suppress the completed dot
  // (official Rows priority pending > runningSubagents > completed).
  const withSubagents = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { completed: true, runningSubagents: 2 } } })
  assert.deepEqual(run([withSubagents]), [])
})

test('goal-active completed facts are suppressed like the row dot (v5 §4 single source)', () => {
  const active = { goalId: 'g1', revision: 1, phase: 'active' as const }
  const activeRow = server('r1', [workspace('w', [session('s1')])], {
    sessions: { s1: { completed: true, goal: active } },
  })
  assert.deepEqual(run([activeRow]), [], 'active 相位压制完成条目（activation unknown 也压制，与行尾点同门）')
  // 离开 active 即自愈（paused/blocked/complete 都不压制呈现）。
  for (const phase of ['paused', 'blocked', 'complete'] as const) {
    const healed = server('r1', [workspace('w', [session('s1')])], {
      sessions: { s1: { completed: true, goal: { ...active, phase } } },
    })
    assert.equal(run([healed]).length, 1, phase + ' 不再压制')
  }
  // 明确 null 与 unknown 都不压制（只有 active 压制）。
  const none = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { completed: true, goal: null } } })
  assert.equal(run([none]).length, 1)
  const unknown = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { completed: true } } })
  assert.equal(run([unknown]).length, 1)
  // 等待输入条目不受 goal 相位影响（ask/request 面与完成面不同轨）。
  const pending = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { pending: 'question', goal: active } } })
  assert.equal(run([pending])[0]?.kind, 'question')
  // sessionTodo 三开关语义不变：completed 开关关闭时，paused 条目照样消失。
  assert.deepEqual(
    run([server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { completed: true, goal: { ...active, phase: 'paused' } } } })],
      { filters: { completed: false, ask: true, request: true } }),
    [],
  )
})

test('per-kind filters gate entries independently', () => {
  const two = server('r1', [workspace('w', [session('done'), session('ask')])], {
    sessions: { done: { completed: true }, ask: { pending: 'question' } },
  })
  assert.equal(run([two], { filters: { completed: true, ask: false, request: true } }).length, 1)
  const onlyAsk = run([two], { filters: { completed: false, ask: true, request: false } })
  assert.equal(onlyAsk.length, 1)
  assert.equal(onlyAsk[0]?.sessionId, 'ask')
})

test('request filters gate approval AND plan-review; ask gates question', () => {
  const three = server('r1', [workspace('w', [session('approval'), session('plan'), session('question')])], {
    sessions: { approval: { pending: 'approval' }, plan: { pending: 'plan-review' }, question: { pending: 'question' } },
  })
  const requestOnly = run([three], { filters: { completed: false, ask: false, request: true } })
  assert.deepEqual(requestOnly.map(entry => entry.sessionId), ['approval', 'plan'])
  const askOnly = run([three], { filters: { completed: false, ask: true, request: false } })
  assert.deepEqual(askOnly.map(entry => entry.sessionId), ['question'])
})

test('waiting entries outrank completed ones for the same session (row priority mirror)', () => {
  const mixed = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { pending: 'approval', completed: true } } })
  const entries = run([mixed])
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.kind, 'approval')
})

test('pending outranks a live subagent count too (row priority: pending first)', () => {
  const session1 = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { pending: 'question', runningSubagents: 3 } } })
  const entries = run([session1])
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.kind, 'question')
})

test('a pending session whose kind gate is off never falls back to a completed entry', () => {
  // The row indicators show the PENDING badge (kind-gates are a strip-only
  // preference) — a completed fallback would claim "completed" for a session
  // the rows present as waiting. Lock the no-fallback semantics.
  const session1 = server('r1', [workspace('w', [session('s1')])], { sessions: { s1: { pending: 'question', completed: true } } })
  assert.deepEqual(run([session1], { filters: { completed: true, ask: false, request: true } }), [])
})

test('the viewing session is excluded only on the viewing source', () => {
  const local = server('local', [workspace('w', [session('cur'), session('other')])], {
    current: 'cur', sessions: { cur: { pending: 'question' }, other: { completed: true } },
  })
  const remote = server('r1', [workspace('w', [session('sameIdAsViewing')])], {
    current: 'x', sessions: { sameIdAsViewing: { pending: 'question' } },
  })
  // The visible sidebar ctx owns 'local': its current session is excluded…
  const entries = run([local, remote], { viewingSessionId: 'cur' })
  assert.deepEqual(entries.map(entry => entry.sessionId), ['sameIdAsViewing', 'other'])
  // …but the SAME session id on another source is not excluded.
  const localOnly = server('local', [workspace('w', [session('cur')])], { current: 'cur', sessions: { cur: { completed: true } } })
  const other = server('r2', [workspace('w', [session('cur')])], { current: 'y', sessions: { cur: { pending: 'approval' } } })
  const both = run([localOnly, other], { viewingSessionId: 'cur' })
  assert.deepEqual(both.map(entry => entry.sessionId), ['cur'])
  assert.equal(both.length, 1)
  assert.equal(both[0]?.sourceId, 'r2')
})

test('ordering: waiting first, completed after; both keep the projection scan order', () => {
  const s = server('local', [
    workspace('w1', [session('c1', { title: '完成一' }), session('w1ask', { title: '提问一' })]),
    workspace('w2', [session('c2', { title: '完成二' }), session('w2req', { title: '批准一' })]),
  ], {
    sessions: {
      c1: { completed: true }, w1ask: { pending: 'question' },
      c2: { completed: true }, w2req: { pending: 'approval' },
    },
  })
  const entries = run([s])
  // 等待类在前（按扫描序 w1ask、w2req），完成未读在后（c1、c2）。
  assert.deepEqual(entries.map(entry => entry.sessionId), ['w1ask', 'w2req', 'c1', 'c2'])
  assert.deepEqual(entries.map(entry => entry.kind), ['question', 'approval', 'completed', 'completed'])
})

test('entries carry the title/workspace/updatedAt presentation facts when present', () => {
  const s = server('local', [workspace('repo-a', [session('s1', { title: '重构 API', updatedAt: 1234 })])], {
    sessions: { s1: { completed: true } },
  })
  const [entry] = run([s])
  assert.equal(entry?.title, '重构 API')
  assert.equal(entry?.displayTitle, '重构 API', 'the official display label rides the entry too (I3)')
  assert.equal(entry?.workspaceTitle, '工作区 repo-a')
  assert.equal(entry?.updatedAt, 1234)
  // An empty title stays empty in the DURABLE field — the component's unnamed
  // copy is not reachable for it: the entry carries the official display
  // label (here the row's id, since the derived row has no cwd fact), so the
  // todo strip can never claim 「未命名会话」 for a session the host simply
  // could not title.
  const untitled = server('local', [workspace('w', [session('s2', { title: '' })])], {
    sessions: { s2: { pending: 'question' } },
  })
  const [untitledEntry] = run([untitled])
  assert.equal(untitledEntry?.title, '')
  assert.equal(untitledEntry?.displayTitle, 's2')
})

test('workspace rows without session runtime facts never produce entries (fact == projection row)', () => {
  const s = server('local', [workspace('w', [session('noFacts'), session('withFacts')])], {
    sessions: { withFacts: { completed: true } },
  })
  const entries = run([s])
  assert.deepEqual(entries.map(entry => entry.sessionId), ['withFacts'])
})

// ---- stale facts of a disconnected source (option A) ----

test('R14 option A: a disconnected source with rows renders stale-marked facts only', () => {
  const rows = [workspace('w', [session('s1'), session('s2')])]
  // Without the explicit stale marker the rule holds: unknown ≠ attention.
  const unmarked = server('r1', rows, {
    sessions: { s1: { completed: true }, s2: { pending: 'question' } },
  }, { connected: false })
  assert.deepEqual(run([unmarked]), [], 'unmarked disconnected facts must stay invisible')
  // Marked stale (App-side decision): the facts render, every entry labelled.
  const marked = server('r1', rows, {
    stale: true,
    sessions: { s1: { completed: true }, s2: { pending: 'question' } },
  }, { connected: false })
  const entries = run([marked])
  assert.deepEqual(entries.map(entry => [entry.sessionId, entry.kind, entry.stale]), [
    ['s2', 'question', true],
    ['s1', 'completed', true],
  ])
  // The marker comes from the fact, not from the connection bit: a connected
  // source carrying a stale report is labelled too (consumers never lie).
  const connectedStale = server('r1', rows, {
    stale: true,
    sessions: { s1: { completed: true } },
  })
  assert.equal(run([connectedStale])[0]?.stale, true)
  // A connected fresh source keeps the marker absent (today's semantics).
  assert.equal('stale' in (run([server('r1', rows, { sessions: { s1: { completed: true } } })])[0] ?? {}), false)
})
