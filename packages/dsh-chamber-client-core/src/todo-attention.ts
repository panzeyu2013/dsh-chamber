/**
 * 会话待办区派生（sidebar todo area）— the chamberBridge projection's PURE
 * attention view: which sessions currently need the user's attention
 * (completed-but-unread, or an agent interaction waiting: approval /
 * plan-review / question). The rule itself is pure and has no DOM access, a plain
 * node:test-runnable derivation over the SAME merged runtime facts the
 * row-level state indicators render (06 §4; the merged `completed` bit is written
 * by the official completion-unread bit carried on the channel row).
 *
 * Mirror-of-the-mirror discipline: an entry appears/disappears exactly when
 * the corresponding row indicator would — the rules below replicate the
 * sessionStateDot priority (pending > runningSubagents > running > completed)
 * so the strip can never claim attention the rows themselves do not show, and
 * vice versa. A RUNNING row is excluded from the completed group: the pinned
 * Host reading record keeps `completedTurn > readTurn` across a new turn
 * (`turn/start` never advances `readTurn`), so the official bit stays true
 * while the session works; the row presents its running ring instead, and the
 * strip must go silent in the same beat.
 *
 * - An entry exists only while its session row is IN the projection. A
 *   disconnected source carries no LIVE runtime facts (unknown ≠ attention);
 *   exactly one door is open: facts the App explicitly marked `stale: true`
 *   ride a disconnected source too, and are rendered (labelled `stale`) while
 *   the rows survive. Rows GONE from the projection surface nothing — the
 *   completed bit lives on the row, so a row-absent session has no fact to show.
 * - Archived rows are excluded: the list and the search refuse to open them (they
 *   show the archived notice instead), so an entry could never be cleared by
 *   viewing it and would haunt the area forever.
 * - The session being read right now (the active view's current session) is
 *   excluded by the caller-provided viewing ids — the same single-selection
 *   rule as the current-session highlight (SidebarRoot chamberInstanceId).
 * - Sorting is deterministic and cross-ctx identical: waiting entries first
 *   (they block the agent), completed after; within each group the scan order
 *   of the projected list (source display order → workspace order → session
 *   order) is preserved. The caller selects the cap (3 +「还有 N 项」).
 */
import type { ChamberServerAggregate } from './aggregate-store.ts'
import type { SidebarTodoPrefs } from './todo-prefs.ts'
import { sessionDisplayTitle } from './derive.ts'
import { goalSuppressesPresentation, subagentActivityOf } from './session-row-state.ts'

/** The attention kinds the strip renders. `completed` = completed-but-unread; the other three are the vendor pending kinds. */
export type TodoAttentionKind = 'approval' | 'plan-review' | 'question' | 'completed'

/** One derived todo entry; `displayTitle` is the official resolved label (never empty), so the component never renders the unnamed fallback for a host-unreadable title. */
export interface TodoAttentionEntry {
  sourceId: string
  sessionId: string
  kind: TodoAttentionKind
  title: string
  /** Official display label — never empty (see derive.ts sessionDisplayTitle). */
  displayTitle: string
  workspaceTitle?: string
  /** Last-activity epoch ms (row fact; absent when the wire gave none). */
  updatedAt?: number
  /**
   * The entry comes from facts of a source that is disconnected right now
   * (the aggregate `runtime.stale` fact). Consumers must label it (I13/I2
   * `data-chamber-stale`); absent = live fact, today's semantics.
   */
  stale?: boolean
}

/** Per-kind gates from the chamber-global `sessionTodo` settings block. */
export interface TodoAttentionFilters {
  completed: boolean
  ask: boolean
  request: boolean
}

interface TodoSelection {
  viewingSourceId?: string
  viewingSessionId?: string
  filters: TodoAttentionFilters
}

/** Pure derivation for arbitrary selection inputs, including unpublished data. */
export function deriveTodoAttention(
  servers: readonly ChamberServerAggregate[],
  opts: TodoSelection,
): TodoAttentionEntry[] {
  const { waiting, completed } = todoGroups(servers, opts)
  return [...waiting, ...completed]
}

function todoGroups(servers: readonly ChamberServerAggregate[], opts: TodoSelection) {
  const waiting: TodoAttentionEntry[] = []
  const completed: TodoAttentionEntry[] = []
  for (const server of servers) {
    const runtime = server.runtime
    // 断连来源无实时状态——未知 ≠ 待办；这里只放行显式标 stale 的只读事实（App 是标记的唯一写者，再查一次是防御纵深）。
    const offline = server.connected !== true
    if (offline && runtime?.stale !== true) continue
    if (runtime === undefined) continue
    // 事实是否 stale 只信事实本身（连接态也可能带着一份标注过期的快照）。
    const factsStale = runtime.stale === true
    for (const workspace of server.workspaces) {
      for (const session of workspace.sessions) {
        // 正在查看的会话不进待办（同高亮单选纪律；内容已在屏幕上）。
        if (server.id === opts.viewingSourceId && session.id === opts.viewingSessionId) continue
        // 归档行不进待办：归档行不可打开（show/only 下虽进投影但点击只提示），若进待办会留下
        // 永久无法通过“查看”清除的幻影未读，直接违反归档=不可打开的契约。
        if (session.archived === true) continue
        const facts = runtime.sessions[session.id]
        if (facts === undefined) continue
        const pending = facts.pending
        if (pending !== undefined) {
          // 行尾徽章优先级第一位：任何 pending 覆盖其它状态。
          const allowed = pending === 'question' ? opts.filters.ask : opts.filters.request
          if (!allowed) continue
          const entry: TodoAttentionEntry = {
            sourceId: server.id,
            sessionId: session.id,
            kind: pending,
            title: session.title ?? '',
            displayTitle: sessionDisplayTitle({
              displayTitle: session.displayTitle,
              title: session.title,
              sessionId: session.id,
            }),
          }
          if (session.updatedAt !== undefined) entry.updatedAt = session.updatedAt
          if (workspace.title !== undefined && workspace.title !== '') entry.workspaceTitle = workspace.title
          if (factsStale) entry.stale = true
          waiting.push(entry)
          continue
        }
        // 运行中不收完成条目：与行尾同一优先级、同一位（聚合投影的 session.running；见
        // session-row-state 头注），运行期只遮蔽呈现、不清位。
        if (session.running === true) continue
        // completed 与行尾蓝点同一条件：pending 无、子代理不存活、合并 completed 为真（官方位 ∪
        // 修正臂）。只有**确证在跑**的子代理压制未读；unknown（stale/索引缺席）不压制。
        if (subagentActivityOf(facts, factsStale) === 'running') continue
        // goal 呈现门（v5 §4）：相位 active（含 activation unknown）压制「完成未读」
        // 条目——与行尾点/文案/仪表/搜索同一单源派生（INV7），否则待办区会为一条
        // 用户看不到完成点的行宣称「完成」。三个 kind 开关语义不变。
        if (goalSuppressesPresentation(facts.goal)) continue
        if (facts.completed !== true || !opts.filters.completed) continue
        const entry: TodoAttentionEntry = {
          sourceId: server.id,
          sessionId: session.id,
          kind: 'completed',
          title: session.title ?? '',
          displayTitle: sessionDisplayTitle({
            displayTitle: session.displayTitle,
            title: session.title,
            sessionId: session.id,
          }),
        }
        if (session.updatedAt !== undefined) entry.updatedAt = session.updatedAt
        if (workspace.title !== undefined && workspace.title !== '') entry.workspaceTitle = workspace.title
        if (factsStale) entry.stale = true
        completed.push(entry)
      }
    }
  }
  return { waiting, completed }
}

interface TodoIndex {
  prefs: SidebarTodoPrefs
  waiting: TodoAttentionEntry[]
  completed: TodoAttentionEntry[]
  currentCount: number
}

// The bridge replaces a source object whenever any of its facts change.
// Both the native menu and visible sidebar can read this same projection.
// Focus and display order are presentation inputs, never row inputs.
const bySource = new WeakMap<ChamberServerAggregate, TodoIndex>()

function indexFor(server: ChamberServerAggregate, prefs: SidebarTodoPrefs): TodoIndex {
  const cached = bySource.get(server)
  if (
    cached &&
    cached.prefs.onAsk === prefs.onAsk &&
    cached.prefs.onRequest === prefs.onRequest &&
    cached.prefs.onComplete === prefs.onComplete
  )
    return cached
  const groups = todoGroups([server], {
    filters: { ask: prefs.onAsk, request: prefs.onRequest, completed: prefs.onComplete },
  })
  const current = server.runtime?.current
  let currentCount = 0
  if (current !== undefined) {
    for (const group of [groups.waiting, groups.completed]) {
      for (const entry of group) if (entry.sessionId === current) currentCount++
    }
  }
  const index = { prefs: { ...prefs }, ...groups, currentCount }
  bySource.set(server, index)
  return index
}

export interface PublishedTodoEntry extends TodoAttentionEntry {
  sourceLabel: string
  sourceFingerprint: string
}

/** Accept only immutable, display-ordered bridge snapshots. A bounded view
 * materializes only its visible entries, with the exact full count. */
export function publishedTodoList(
  servers: readonly ChamberServerAggregate[],
  prefs: SidebarTodoPrefs,
  viewingSourceId: string | undefined,
  limit: number,
) {
  const entries: PublishedTodoEntry[] = []
  let total = 0
  if (!prefs.enabled) return { entries, total }
  const sources = servers.map(server => {
    const index = indexFor(server, prefs)
    const viewing = server.id === viewingSourceId
    total += index.waiting.length + index.completed.length - (viewing ? index.currentCount : 0)
    return { server, index, exclude: viewing ? server.runtime?.current : undefined }
  })
  if (limit <= 0) return { entries, total }
  // Preserve group priority across sources, including a cap crossing a group.
  for (const group of ['waiting', 'completed'] as const) {
    for (const { server, index, exclude } of sources) {
      for (const entry of index[group]) {
        if (entry.sessionId === exclude) continue
        entries.push({ ...entry, sourceLabel: server.label, sourceFingerprint: server.sourceFingerprint })
        if (entries.length === limit) return { entries, total }
      }
    }
  }
  return { entries, total }
}
