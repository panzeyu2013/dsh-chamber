/**
 * Shared snapshot, runtime, search and ordering projections. Workspace rows
 * are composed separately and re-exported here for ./derive consumers.
 */
import { chamberRunId } from '@dsh-chamber/dsh-stream-state'
import type { InstanceSnapshot, SearchRow, SessionRow } from './instance-api.ts'
import {
  resolveSessionRunning,
  type GoalFact,
  type SessionRunningStatus,
  type SubagentActivity,
} from './session-row-state.ts'
import type { ChamberServerAggregate, InstanceRuntimeReport } from './aggregate-store.ts'
import { assertSingletonModule } from './singleton.ts'
import type { ArchivedSessionMetaRow } from './aggregate-types.ts'
import type { ProjectionSessionBaseline, ProjectionWorkspaceBaseline } from './instance-projection-input.ts'
import {
  archivedRowAdmitted,
  basenameOf,
  byRecency,
  compareRecency,
  isHiddenSessionOrigin,
  sessionDisplayTitle,
  workingDirectoryOf,
  type ArchivedFilter,
} from './session-display.ts'
import { UNGROUPED_WORKSPACE_ID } from './workspace-projection.ts'
export { deriveServerWorkspaces, findReusableBlankSession, UNGROUPED_WORKSPACE_ID } from './workspace-projection.ts'
export {
  instanceSnapshotSignature,
  factAtSignatureBucket,
  runtimeReportSignature,
  gapSignature,
  factRecordSignature,
  serversProjectionSignature,
} from './projection-signature.ts'
export type { ArchivedFilter } from './session-display.ts'
export { basenameOf, sessionDisplayTitle } from './session-display.ts'
export {
  MEMBERSHIP_GRACE_MS,
  __resetMembershipGracesForTests,
  armMembershipGrace,
  retainMembershipGraceSources,
  workspaceMembershipGraceKey,
} from './membership-grace.ts'
export type { ArchivedSessionMetaRow } from './aggregate-types.ts'

// Projection grace and diagnostics are shared by the renderer and client plugins.
assertSingletonModule('derive')

/**
 * One-shot diagnostic flag for a malformed `goal` projection value (design 19
 * §3.2.1): the value repeats on every store notification while the host stays
 * broken, so the warning fires once per page lifetime.
 */
let warnedGoalProjectionShape = false

/** goal 相位白名单（wire 词表；未知词 = 形状不符）。 */
const GOAL_PHASES = new Set<GoalFact['phase']>(['active', 'paused', 'blocked', 'complete'])

/**
 * Parse one row's `projectionValues.goal` into the three-valued goal fact
 * (design 19 §3.2.1). The wire value is NESTED:
 * `{ goal: { id, revision, phase }, roundsStarted, updatedAt } | null`.
 *
 * Three values, NOT interchangeable: `undefined` = unknown (absent key, absent
 * value or malformed shape — never folded into "no goal", and the parse stays
 * sparse so the producer can restore the last known fact); `null` = the
 * projection explicitly said "no goal"; object = the projected goal
 * (id/revision/phase/updatedAt only — objective and blockedReason are
 * deliberately never read). Malformed shapes warn once per page lifetime and
 * stay unknown, never a fabricated `null` (which would settle a pending
 * completion).
 */
export function parseGoalFact(
  projectionValues: Readonly<Record<string, unknown>> | undefined,
): GoalFact | null | undefined {
  if (projectionValues === undefined) return undefined
  if (!Object.hasOwn(projectionValues, 'goal')) return undefined
  const value = projectionValues.goal
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) return warnGoalShape()
  const record = value as Record<string, unknown>
  const nested = record.goal
  if (nested === null || typeof nested !== 'object' || Array.isArray(nested)) return warnGoalShape()
  const goal = nested as Record<string, unknown>
  const goalId = goal.id
  const revision = goal.revision
  const phase = goal.phase
  if (typeof goalId !== 'string' || goalId === '') return warnGoalShape()
  // 严格度与 P2a/P2b 对齐（source-mux-facts / control-plane 的 parseProjectedGoalFact）：
  // revision 是安全整数且 >= 1，updatedAt 是安全整数且 >= 0；浮点/负数/不安全整数
  // = 形状不符（unknown）。
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return warnGoalShape()
  if (typeof phase !== 'string' || !GOAL_PHASES.has(phase as GoalFact['phase'])) return warnGoalShape()
  const fact: GoalFact = { goalId, revision, phase: phase as GoalFact['phase'] }
  const updatedAt = record.updatedAt
  if (typeof updatedAt === 'number' && Number.isSafeInteger(updatedAt) && updatedAt >= 0) fact.updatedAt = updatedAt
  return fact
}

/** Warn once, then keep returning `undefined` (unknown) — never a fake `null`. */
function warnGoalShape(): undefined {
  if (!warnedGoalProjectionShape) {
    warnedGoalProjectionShape = true
    console.warn(
      '[chamber] session goal projection has an unexpected shape — treating it as UNKNOWN ' +
        '(not as "no goal"); last-known goal facts stay in force',
    )
  }
  return undefined
}

/** Test-only: re-arm the one-shot goal-shape warning (node tests share the module instance). */
export function __resetGoalProjectionWarningForTests(): void {
  warnedGoalProjectionShape = false
}

/** Canonical-path equality key: trailing separators normalized only. No
 *  fs.realpath in the browser, so symlinked spellings (e.g. macOS /tmp →
 *  /private/tmp) can still miss — unmatched sessions fall back to the
 *  ungrouped bucket. Exported for the workspace echo's host-canonical create
 *  path comparison. */
export function canonicalPathKey(value: string): string {
  return value.replace(/[\\/]+$/, '')
}

/** Wire search query clamp: at most 500 UTF-16 code units. */
export const SEARCH_QUERY_MAX_CODE_UNITS = 500

/**
 * Stable per-workspace icon accent: a deterministic color from the workspace
 * identity — no customization, no persistence, no selection state. Hue is a
 * golden-angle spread of the (serverId, family seed) hash; a second hash
 * jitters lightness (56/61/66%) so near-hue pairs stay distinguishable;
 * saturation is soft (34%, or 21% for derived worktrees).
 * Derived worktrees inherit their repository's family hue — the family seed is
 * the repoKey, shared by the main checkout and every worktree, stable even
 * when the main is unregistered; `mainWorkspaceId` is the repoKey-less
 * fallback. The ungrouped bucket gets NO accent (CSS default ink); selection
 * is deliberately not encoded here (`WorkspaceAccentSeed` is a structural
 * subset of the git plugin's `WorkspaceGitFlag`, keeping this module git-free).
 */
export interface WorkspaceAccentSeed {
  /** True when this workspace IS a git worktree (derived workspace). */
  isWorktree?: boolean
  /** True when this workspace is the repository's MAIN checkout. */
  isMain?: boolean
  /** For a derived worktree: the MAIN checkout workspace id of the same repo. */
  mainWorkspaceId?: string
  /** The repository's opaque identity (repoKey) this workspace belongs to. */
  repoKey?: string
}

/**
 * Golden-angle hue step: hue = (hash × 137.508) mod 360. 137.508 = 34377/250,
 * so two hashes share an exact hue only when they differ by a multiple of
 * 30000; the lightness jitter breaks any remaining visual tie.
 */
const WORKSPACE_HUE_STEP = 137.508

/** Deterministic 32-bit string hash (the sidebar sourceHue arithmetic). */
function hashString(input: string): number {
  let hash = 0
  for (let i = 0; i < input.length; i += 1) hash = (hash * 31 + input.charCodeAt(i)) >>> 0
  return hash
}

/**
 * Deterministic per-source accent color: remote sources hash their source id,
 * the LOCAL source omits the accent (undefined) and falls back to the default
 * ink. THE single palette definition for every surface.
 */
export function sourceAccentColor(sourceId: string): string | undefined {
  return sourceId === 'local' ? undefined : `hsl(${hashString(sourceId) % 360} 34% 61%)`
}

/** Per-workspace accent CSS variable for the workspace header row; undefined
 *  for the ungrouped bucket so the CSS fallback chain keeps its visuals. */
export function workspaceAccentStyle(
  serverId: string,
  workspaceId: string,
  seed?: WorkspaceAccentSeed,
): { '--chamber-workspace-accent': string } | undefined {
  if (workspaceId === UNGROUPED_WORKSPACE_ID) return undefined
  const family =
    seed !== undefined && (seed.isWorktree === true || seed.isMain === true)
      ? (seed.repoKey ?? seed.mainWorkspaceId ?? workspaceId)
      : workspaceId
  const rawHue = (hashString(`${serverId}/${family}`) * WORKSPACE_HUE_STEP) % 360
  // One-decimal hue normalized into [0, 360): 359.96 rounds to 360.0.
  const hue = (Math.round(rawHue * 10) % 3600) / 10
  // Soft palette: saturation 34% (21% for worktrees) + lightness 56/61/66%,
  // pastel-calm while keeping the family/main-vs-derived hierarchy.
  const saturation = seed?.isWorktree === true ? 21 : 34
  const lightness = 56 + (hashString(workspaceId) % 3) * 5
  return { '--chamber-workspace-accent': `hsl(${hue} ${saturation}% ${lightness}%)` }
}

/**
 * Search input normalization: strip NULs, clamp to SEARCH_QUERY_MAX_CODE_UNITS
 * UTF-16 code units without splitting a surrogate pair, trim; '' when empty.
 */
export function sanitizeSearchQuery(query: string): string {
  let cleaned = query.replace(/\0/g, '')
  if (cleaned.length > SEARCH_QUERY_MAX_CODE_UNITS) {
    const high = cleaned.charCodeAt(SEARCH_QUERY_MAX_CODE_UNITS - 1)
    const low = cleaned.charCodeAt(SEARCH_QUERY_MAX_CODE_UNITS)
    const end =
      high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff
        ? SEARCH_QUERY_MAX_CODE_UNITS - 1
        : SEARCH_QUERY_MAX_CODE_UNITS
    cleaned = cleaned.slice(0, end)
  }
  return cleaned.trim()
}

/**
 * Merge a stored ungrouped order with the wire order: wire-known ids come in
 * stored order first, then the remaining wire ids in wire order; ids unknown
 * to the wire are skipped.
 */

export function reconciledSessionOrder(stored: readonly string[], wireIds: readonly string[]): string[] {
  const wire = new Set(wireIds)
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const id of stored) {
    if (!wire.has(id) || seen.has(id)) continue
    seen.add(id)
    ordered.push(id)
  }
  for (const id of wireIds) {
    if (seen.has(id)) continue
    seen.add(id)
    ordered.push(id)
  }
  return ordered
}

/**
 * Source display order: stored order first for ids known to the projection,
 * then the remaining projection ids in projection order (a new source appears
 * at the bottom until dragged; unknown stored ids are skipped, so a deleted
 * source leaves no ghost group). `undefined` returns the projection order
 * unchanged — the same reference, so callers can skip re-renders.
 */
export function orderServersForDisplay(
  servers: readonly ChamberServerAggregate[],
  stored: readonly string[] | undefined,
): ChamberServerAggregate[] {
  if (stored === undefined || stored.length === 0) return servers as ChamberServerAggregate[]
  const byId = new Map(servers.map(server => [server.id, server]))
  const placed = new Set<string>()
  const ordered: ChamberServerAggregate[] = []
  for (const id of stored) {
    const server = byId.get(id)
    if (server === undefined || placed.has(id)) continue
    placed.add(id)
    ordered.push(server)
  }
  for (const server of servers) {
    if (placed.has(server.id)) continue
    placed.add(server.id)
    ordered.push(server)
  }
  return ordered
}

/**
 * Server-group drop order math: the display order from inserting
 * `draggedSourceId` at `over`'s boundary of the CURRENT rendered order. `null`
 * = NO-OP (the target or dragged source vanished, the dragged source IS the
 * anchor, or the position did not move); the anchor math mirrors the workspace
 * commit (before -> over.id, after -> next id, undefined = append).
 */
export function nextServerOrder(
  renderedOrder: readonly string[],
  draggedSourceId: string,
  over: { id: string; half: 'before' | 'after' },
): string[] | null {
  const targetIndex = renderedOrder.findIndex(id => id === over.id)
  if (targetIndex === -1) return null
  const anchor = over.half === 'before' ? over.id : renderedOrder[targetIndex + 1]
  if (anchor === draggedSourceId) return null
  const sourceIndex = renderedOrder.findIndex(id => id === draggedSourceId)
  if (sourceIndex === -1) return null
  const anchorIndex = anchor === undefined ? renderedOrder.length : renderedOrder.findIndex(id => id === anchor)
  if (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1) return null
  const nextOrder = renderedOrder.filter(id => id !== draggedSourceId)
  const insertAt = anchor === undefined ? nextOrder.length : nextOrder.indexOf(anchor)
  nextOrder.splice(insertAt === -1 ? nextOrder.length : insertAt, 0, draggedSourceId)
  return nextOrder
}

/**
 * Turn-end classification of a completion edge: `completed` arms, and so does
 * an UNREADABLE tail (the degraded marker, `lastTurnEnd: null` +
 * `degraded`). `aborted` + cause `user` is a user stop; every other known kind
 * (blocked/error/max-tokens/interrupted) is neutral, i.e. suppresses the arm.
 * Kept as the wire vocabulary so a future kind cannot silently count as a
 * completion.
 */
export interface TurnEndFact {
  kind?: 'completed' | 'aborted' | 'blocked' | 'error' | 'max-tokens' | 'interrupted'
  cause?: 'user' | 'parent' | 'hook' | 'disposed' | 'legacy'
  /** Host-domain timestamp of the edge (wire diagnostics; the predicate reads only `kind`). */
  at?: number
  /** Monotonic completion seq of the edge (wire diagnostics; read mark cursors use it separately). */
  seq?: number
}

/**
 * Project one ctx's sessions snapshot into the chamber runtime-facts report:
 * every listed session carries its live `running` bit (via
 * {@link resolveSessionRunning}), `pending` rides the official sessionStatus
 * projection, and `completed`/`failed` are the OFFICIAL completion-unread and
 * completion-failed bits (`sessionStatus.completionUnread`/
 * `completionFailed`, passed as `statusCompleted`/`statusFailed`) — the
 * vendor's own facts, memory-only in the ctx that owns the session. The official fact rides
 * a run and is masked by the running-first presentation. The App adds only the N-ctx correction arm at merge time ({@link mergeRuntimeFacts},
 * `completion-arm.ts`). `subagentRunning` (running descendant count per parent)
 * and `pendingInteractions` are INJECTED by the plugin (the pending vocabulary
 * mirrors the official `visiblePendingKind`, unknown kinds stay undefined) so
 * this module imports no unbuilt vendor packages. The goal fact (design 19
 * §3.2.1) is parsed HERE from the row's projection bag and rides SPARSELY
 * (absent key = UNKNOWN); the PRODUCER restores the last known value per
 * generation and merges the event-cached activation there.
 */
export function projectRuntimeFacts(
  snapshot: {
    byId?: Record<
      string,
      {
        running?: boolean
        origin?: SessionRow['origin']
        updatedAt?: number
        /** The store row's `projectionValues` — read for the goal fact. */
        projectionValues?: Readonly<Record<string, unknown>>
        retainedBy?: Readonly<Record<string, number>> /** rc.2 row ownership counts: `mainView` = presented. */
      }
    >
  },
  subagentRunning?: ReadonlyMap<string, number>,
  pendingInteractions?: ReadonlyMap<string, { kind?: string }>,
  runIds?: ReadonlyMap<string, string>,
  /** The official live status projection; the running bit goes through
   *  {@link resolveSessionRunning} — the vendor's own rule. Omitted = unmounted
   *  source (no status projection): the row keeps its own bit. */
  statusRunning?: SessionRunningStatus,
  /** The official completion-unread projection (`sessionStatus.completionUnread`).
   *  Sparse: only `true` writes the row field; absent = no such fact (unmounted
   *  source) or the vendor bit is clear. */
  statusCompleted?: ReadonlySet<string>,
  /** The official completion-failed projection (`sessionStatus.completionFailed`);
   *  sparse like the unread bit: only `true` writes the row field. */
  statusFailed?: ReadonlySet<string>,
): InstanceRuntimeReport {
  const sessions: InstanceRuntimeReport['sessions'] = {}
  for (const [id, facts] of Object.entries(snapshot.byId ?? {})) {
    // subagent 行不进入运行时事实（与 projectInstanceSnapshot 的 origin 过滤同规）：导航不呈现
    // 子会话，通知边沿也不得对子代理完成/提问发通知（高频事件漏入会刷屏）。
    if (isHiddenSessionOrigin(facts?.origin)) continue
    const row: {
      completed?: boolean
      failed?: boolean
      running?: boolean
      pending?: 'approval' | 'plan-review' | 'question'
      runningSubagents?: number
      subagentActivity?: SubagentActivity
      runId?: string
      updatedAt?: number
      goal?: GoalFact | null
    } = {
      running: resolveSessionRunning(statusRunning, id, facts?.running),
    }
    // Official bits: the ctx that owns the session armed them in its own memory
    // (running→idle while NOT mainView-retained); the App correction arm only ADDS the N-ctx hole at merge.
    if (statusCompleted?.has(id) === true) row.completed = true
    if (statusFailed?.has(id) === true) row.failed = true
    if (typeof facts?.updatedAt === 'number' && Number.isSafeInteger(facts.updatedAt) && facts.updatedAt >= 0) {
      row.updatedAt = facts.updatedAt
    }
    // v5 §2.1 三值事实：解析成功（对象/null）才写字段；键缺席/形状不符 = unknown，保持稀疏（回填最后已知值）。
    const goal = parseGoalFact(facts?.projectionValues)
    if (goal !== undefined) row.goal = goal
    // pending rides the official ui-session registry; unknown kinds stay undefined (no future-kind leak).
    const pending = pendingKindOf(pendingInteractions?.get(id)?.kind)
    if (pending !== undefined) row.pending = pending
    // 索引缺席 = unknown（不是「没有运行中的子代理」）；索引在场且计数为零 = none；计数稀疏（>0 才写字段）。
    const runningSubagents = subagentRunning === undefined ? undefined : (subagentRunning.get(id) ?? 0)
    if (runningSubagents !== undefined && runningSubagents > 0) row.runningSubagents = runningSubagents
    row.subagentActivity =
      subagentRunning === undefined
        ? 'unknown'
        : runningSubagents !== undefined && runningSubagents > 0
          ? 'running'
          : 'none'
    const runId = runIds?.get(id)
    if (runId !== undefined) row.runId = runId
    sessions[id] = row
  }
  // rc.2: `current` is the official main view's retained row (ui-session's own binding).
  const current = Object.keys(snapshot.byId ?? {}).find(id => (snapshot.byId?.[id]?.retainedBy?.mainView ?? 0) > 0)
  return { sessions, ...(current === undefined ? {} : { current }) }
}

/** One observed run episode of a session (the producer's identity memory). */
export interface RunIdentityObservation {
  /** Host activity time of the LAST observed completion. The run's identity is
   *  minted at the completion tick, where the run's own prompt time is available:
   *  the host emits running=true BEFORE the prompt's activity frame, so a start-time
   *  mint would anchor on the PREVIOUS run's timestamp and fold the next run. A
   *  replayed completion with the same activity keeps the existing identity, which
   *  is what lets the durable receipt suppress the duplicate. */
  readonly completedActivityAt?: number
  /** Episode counter, monotonic per session within the producer's lifetime. */
  readonly episode: number
  /** The chamber-family run id minted for this episode. */
  readonly runId: string
  /** Whether the row was running at the last observation. */
  readonly running: boolean
}

/**
 * Advance the producer's per-session run identities from the current store rows.
 *
 * - a row already running keeps its minted id (reports inside one run agree);
 * - a row observed running after a non-running observation mints a NEW episode;
 * - a row that stopped keeps its last id (its completion still belongs to it);
 * - ids absent from `live` are dropped (bounded growth).
 *
 * The minting rule is the shared resolver's chamber fallback, executed by the one
 * authority for this channel, so the App never mints a competing id (I1).
 *
 * `generation` MUST be unique per producer registration (see the sidebar's
 * PRODUCER_GENERATION_BASE): episodes restart at 1 in every lifetime, so a shared
 * generation would let two REAL runs of one session carry the same run id - the
 * native receipt then treats the second completion as already shown (missed
 * notification). A generation change is a new lifetime, never a stale episode.
 */
export interface RunIdentityAdvance {
  readonly identities: Map<string, RunIdentityObservation>
  /**
   * Producer-lifetime episode high-water (sessionId → last minted episode). Callers
   * MUST feed it back. Rebuilding episodes only from `live` let a session that left
   * the snapshot restart at episode 1 in the SAME lifetime, so two real runs shared
   * a run id and the native receipt suppressed the second banner.
   *
   * NEVER PRUNE this map inside a lifetime: dropping an entry is exactly the bug -
   * a session that returns would re-mint an episode already used. It is bounded by
   * the number of distinct session ids one page lifetime ever observed.
   */
  readonly episodes: Map<string, number>
}

export function advanceRunIdentities(input: {
  readonly previous: ReadonlyMap<string, RunIdentityObservation>
  readonly running: ReadonlySet<string>
  readonly live: ReadonlySet<string>
  readonly sourceFingerprint: string
  /** Lifetime nonce from the producer; never re-used across registrations. */
  readonly generation: number
  /** Previous high-water, fed back from the last call. */
  readonly episodes?: ReadonlyMap<string, number>
  /** Host `updatedAt` per session; the run-start ordering key. */
  readonly activity?: ReadonlyMap<string, number>
}): RunIdentityAdvance {
  const episodes = new Map(input.episodes ?? [])
  const next = new Map<string, RunIdentityObservation>()
  for (const sessionId of input.live) {
    const previous = input.previous.get(sessionId)
    const activityAt = input.activity?.get(sessionId)
    if (input.running.has(sessionId)) {
      if (previous !== undefined) {
        // Carry the last completion anchor: the identity is minted on the completion
        // tick, never at the start (the host emits running before the prompt).
        next.set(sessionId, { ...previous, running: true })
        continue
      }
      // First observed mid-run: a provisional identity so the row has a run id; the
      // completion tick mints the one it notifies with.
      const episode = Math.max(episodes.get(sessionId) ?? 0, 0) + 1
      episodes.set(sessionId, episode)
      next.set(sessionId, {
        episode,
        running: true,
        runId: chamberRunId({
          sourceFingerprint: input.sourceFingerprint,
          generation: input.generation,
          sessionId,
          episode,
        }),
      })
      continue
    }
    const lastCompleted = previous?.completedActivityAt
    // With a completion anchor and a host time the ordering is exact. Without one of
    // them only a real run transition (first observation or running->false) mints:
    // repeated no-activity snapshots must not churn a new episode every tick.
    const newCompletion =
      lastCompleted !== undefined && activityAt !== undefined
        ? activityAt > lastCompleted
        : previous === undefined || previous.running === true
    if (!newCompletion && previous !== undefined) {
      // A replay of the completion this identity already belongs to: keeping the id
      // is what makes the durable receipt suppress the duplicate banner.
      next.set(sessionId, { ...previous, running: false })
      continue
    }
    // A live drop is not a new namespace: the episode must clear the high-water
    // even when `previous` was already discarded.
    const episode = Math.max(previous?.episode ?? 0, episodes.get(sessionId) ?? 0) + 1
    episodes.set(sessionId, episode)
    next.set(sessionId, {
      episode,
      running: false,
      ...(activityAt === undefined ? {} : { completedActivityAt: activityAt }),
      runId: chamberRunId({
        sourceFingerprint: input.sourceFingerprint,
        generation: input.generation,
        sessionId,
        episode,
      }),
    })
  }
  return { identities: next, episodes }
}

/** Official `visiblePendingKind` mirror: the three presentation kinds chamber
 *  renders, anything else stays invisible. */
function pendingKindOf(kind: string | undefined): 'approval' | 'plan-review' | 'question' | undefined {
  switch (kind) {
    case 'approval':
    case 'plan-review':
    case 'question':
      return kind
    default:
      return undefined
  }
}

/** Project the two already-live ctx stores into the same chamber snapshot shape as
 *  the unary fallback. `undefined` means either baseline is incomplete: callers must
 *  invalidate the push snapshot and let the bounded fallback pull take over; subagent
 *  rows are excluded (navigation never renders them). */
export function projectInstanceSnapshot(
  workspaces: ProjectionWorkspaceBaseline,
  sessions: ProjectionSessionBaseline,
  /** See {@link projectRuntimeFacts}: the SAME resolved bit feeds the ring, so one
   *  rendered fact keeps the vendor's authority. Omitted = the row's own bit. */
  statusRunning?: SessionRunningStatus,
): InstanceSnapshot | undefined {
  // Both arrival phases are sticky after their first success. The workspace store
  // also projects its pull-activity `state` (loading/error while `phase` stays
  // ready), so a loading/error workspace withdraws here — clearing the producer's
  // content signature so an identical recovered baseline is emitted again instead
  // of being suppressed forever. The session store projects only `phase`, and its
  // baseline refreshes with the workspace one, so the workspace `state` is the
  // single completeness authority (upstream has no `baselinesReady` field).
  if (workspaces.state !== 'idle' || workspaces.phase !== 'ready' || sessions.phase !== 'ready') return undefined
  const byId = sessions.byId ?? {}
  const items = (workspaces.items ?? []).map(item => ({
    workspaceId: String(item.workspaceId),
    path: item.path,
    title: item.title,
    sessionIds: item.sessionIds.map(String),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }))
  return {
    workspaces: items,
    sessions: (sessions.ids ?? []).flatMap(id => {
      const row = byId[id]
      if (row === undefined || isHiddenSessionOrigin(row.origin)) return []
      const sessionId = String(row.id)
      // Placement fact (design 08): the projected working directory rides
      // the snapshot row SPARSELY; derive reads `workingDirectory ?? cwd`.
      const workingDirectory = workingDirectoryOf(row.projectionValues)
      return [
        {
          sessionId,
          ...(workingDirectory === undefined ? {} : { workingDirectory }),
          ...(typeof row.updatedAt === 'number' ? { updatedAt: row.updatedAt } : {}),
          running: resolveSessionRunning(statusRunning, sessionId, row.running),
          blank: row.blank === true,
          ...(row.origin === 'rewind' ? { origin: row.origin } : {}),
          // Use the mounted store label with the official cwd/id fallback.
          displayTitle: sessionDisplayTitle({
            displayTitle: row.displayTitle,
            title: row.title,
            ...(row.cwd === undefined ? {} : { cwdBasename: basenameOf(row.cwd) }),
            sessionId,
          }),
          ...(row.cwd !== undefined ? { cwd: row.cwd } : {}),
          ...(row.title !== undefined ? { title: row.title } : {}),
          ...(row.parentId !== undefined ? { parentSessionId: String(row.parentId) } : {}),
        },
      ]
    }),
    archivedSessionIds: (workspaces.archivedSessionIds ?? []).map(String),
    // The mounted ctx store's workspace baseline IS the authoritative
    // archive-set source — even an empty set is a true "nothing archived" fact.
    archiveSetKnown: true,
    pinnedSessionIds: (workspaces.pinnedSessionIds ?? []).map(String),
    // 与归档集同址的权威来源；字段缺失 = 老宿主形状，绝不把它当成"真无置顶"。
    pinSetKnown: workspaces.pinnedSessionIds !== undefined,
  }
}

/**
 * Narrow RENDER-FIELD overlay of one session row (facts-injection projection):
 * the headless-observer / SessionFactsSource contribution that must reach the
 * sidebar even when the source's shell is not mounted. ONLY rendered fields
 * ride it — `updatedAt`/`completedAt` deliberately never enter the projection.
 */
export interface RuntimeFactsOverlayRow {
  pending?: 'approval' | 'plan-review' | 'question'
  runningSubagents?: number
  /** facts 谱系活动三值（I-12 判定侧同映射：busy=verified>0 或 known；idle=verified 0；unknown=无谱系证据）。 */
  subagentActivity?: 'busy' | 'idle' | 'unknown'
  /** 观察者刷新这一行事实的 host 域毫秒（渲染字段，不参与任何判定）。 */
  factAt?: number
  /**
   * Goal 三值事实（design 19 §3.2.1 P2a/§3.5）：**无壳来源**（facts-only）
   * 的 goal 行事实经 overlay 进投影——mounted 源的 goal 由它自己的生产者经通道
   * 行给出，此处缺席 = unknown（绝不伪造 null）。null = 明确无 goal（可覆盖通道
   * 行的 unknown）。
   */
  goal?: GoalFact | null
}

/** One source's render-field overlay, keyed by session id (see {@link RuntimeFactsOverlayRow}). */
export type RuntimeFactsOverlay = Readonly<Record<string, RuntimeFactsOverlayRow>>

/**
 * Merge one source's live runtime-facts report with the App's N-ctx correction arms,
 * preserving the current session and every other live row. `completed` comes from the
 * CHANNEL (the official `sessionStatus.completionUnread` bit); the App only ORs in
 * `correctionArms` — row-keyed arms for the hidden source's mainView-retained rows the
 * vendor rule could not arm, plus a facts-only source's every row with a host
 * running→idle edge (`completion-arm.ts`; design 06 §4.1/§4.2). PURE; undefined when nothing attaches.
 *
 * `overlay` supplies render fields when the shell channel is absent (pending:
 * channel wins, overlay fills an absent kind; runningSubagents: channel ?? overlay;
 * `current` and the running bit never come from it). `stale` marks a DISCONNECTED
 * source's rows (consumers label, never present them as live) and needs attachable
 * content, so stale alone returns undefined; the input report's own `stale` bit is
 * OR-ed in, or the six-face guards would read retained facts as live.
 */
export function mergeRuntimeFacts(
  runtime: InstanceRuntimeReport | undefined,
  correctionArms: Record<string, boolean> | undefined,
  overlay?: RuntimeFactsOverlay,
  stale?: boolean,
): InstanceRuntimeReport | undefined {
  const chamberCompleted = correctionArms
  const hasArmed = chamberCompleted !== undefined && Object.values(chamberCompleted).some(value => value === true)
  const hasOverlay = overlay !== undefined && Object.keys(overlay).length > 0
  // The report's own stale bit (channel) counts exactly like the explicit arg.
  const hasStale = stale === true || runtime?.stale === true
  // `stale` alone is not content: with no report, no armed dot and no overlay
  // row there is nothing to attach, so the two-argument early return is
  // preserved verbatim (compatibility lock).
  if (runtime === undefined && !hasArmed && !hasOverlay) {
    return undefined
  }
  const sessions: InstanceRuntimeReport['sessions'] = { ...(runtime?.sessions ?? {}) }
  if (chamberCompleted !== undefined) {
    for (const [sessionId, armed] of Object.entries(chamberCompleted)) {
      if (armed !== true) continue
      const row = sessions[sessionId] ?? {}
      sessions[sessionId] = { ...row, completed: true }
    }
  }
  if (hasOverlay) {
    for (const [sessionId, extra] of Object.entries(overlay)) {
      if (extra === undefined) continue
      const row = sessions[sessionId] ?? {}
      let next = row
      // pending: the channel's authoritative kind wins; the overlay only fills
      // an absent one.
      if (row.pending === undefined && extra.pending !== undefined) next = { ...next, pending: extra.pending }
      // runningSubagents stays sparse (absent = 0) so an overlay 0 never adds a
      // signature key.
      if (next.runningSubagents === undefined && extra.runningSubagents !== undefined && extra.runningSubagents > 0) {
        next = { ...next, runningSubagents: extra.runningSubagents }
      }
      // I-12：壳轨声明优先；缺席时按判定侧三值填补（绝不由 runningSubagents 反推）。
      if (next.subagentActivity === undefined && extra.subagentActivity !== undefined)
        next = {
          ...next,
          subagentActivity:
            extra.subagentActivity === 'busy' ? 'running' : extra.subagentActivity === 'idle' ? 'none' : 'unknown',
        }
      // I5 时间戳只随观察者走，overlay 直接写；它是渲染字段，不参与判定。
      if (extra.factAt !== undefined && extra.factAt > 0) next = { ...next, factAt: extra.factAt }
      // goal（P2a）：通道行已给出（对象或显式 null）即权威；absent = unknown 由
      // overlay 的已知值（含显式 null）填补——无壳来源的呈现门/徽标/待办读它。
      if (next.goal === undefined && extra.goal !== undefined) next = { ...next, goal: extra.goal }
      sessions[sessionId] = next
    }
  }
  // 断连来源上残留的子代理计数不是「正在干活」的证据——running 降为 unknown（计数本身
  // 保留给诊断）；overlay 合并后通道补进来的计数同样受守卫，不留旁路。
  if (hasStale) {
    for (const [sessionId, row] of Object.entries(sessions)) {
      if (
        row.subagentActivity === 'running' ||
        (row.subagentActivity === undefined && (row.runningSubagents ?? 0) > 0)
      ) {
        sessions[sessionId] = { ...row, subagentActivity: 'unknown' }
      }
    }
  }
  // 刻意的形状收敛：`sessionAuthority` 不进投影（侧边栏不渲染、投影签名按此去重）；
  // 升级 ladder 读 App 原始 runtimeFacts，不是 server.runtime。
  const report: InstanceRuntimeReport = { current: runtime?.current, sessions }
  if (hasStale) report.stale = true
  return report
}

/**
 * v5 §2.1 last-known goal retention — the PRODUCER-side merge (client/index.ts
 * owns one map per source generation): a parsed object/null wins and enters the
 * map, an unknown row gets the previous fact written back, and a session absent
 * from THIS report leaves the map (行消失即 drop ⇒ the map stays bounded by the
 * current report). PURE except for the write-back on the passed report.
 */
export function retainGoalFacts(
  report: InstanceRuntimeReport,
  previous: ReadonlyMap<string, GoalFact | null>,
): Map<string, GoalFact | null> {
  const next = new Map<string, GoalFact | null>()
  for (const [sessionId, row] of Object.entries(report.sessions)) {
    if (row.goal !== undefined) {
      next.set(sessionId, row.goal)
      continue
    }
    const lastKnown = previous.get(sessionId)
    if (lastKnown === undefined) continue
    row.goal = lastKnown
    next.set(sessionId, lastKnown)
  }
  return next
}

/**
 * Merge the event-cached activation (design 19 §3.2) into known OBJECT goal
 * facts only, and only when the value changes (an unchanged pass keeps the goal
 * object identity — no churn). The cache belongs to client/goal-activation.ts;
 * this is the pure merge seam.
 */
export function applyGoalActivation(
  report: InstanceRuntimeReport,
  activationOf: (sessionId: string) => GoalFact['activation'],
): void {
  for (const [sessionId, row] of Object.entries(report.sessions)) {
    const goal = row.goal
    if (goal === undefined || goal === null) continue
    const activation = activationOf(sessionId)
    if (activation === undefined || goal.activation === activation) continue
    row.goal = { ...goal, activation }
  }
}

/**
 * Sidebar running-ring visibility: the ring shows ONLY from the aggregate snapshot
 * field; the channel's bit is IGNORED (`channelRunning` is accepted so the
 * contract stays testable) — the renderer never OR/precedence merges the two
 * faces. That field is the PRODUCER's resolved bit (both faces go through
 * {@link resolveSessionRunning}, agreeing within one commit); the rule lives in
 * ONE place, and this predicate only forbids a second one here.
 */
export function runningRingVisible(_channelRunning: boolean | undefined, polledRunning: boolean | undefined): boolean {
  return polledRunning === true
}

/**
 * Relative time for session rows as a structured, localizable bucket
 * ("now"/"5min"/"3h"/"2d"/"4mo"/"1y"): mirrors the official relativeTime()
 * exactly — 60s/60min/24h/30d/365d thresholds, n floored, diff clamped at
 * >=0, unit 'now' with n=0.
 */
export interface RelativeTimeBucket {
  unit: 'now' | 'minutes' | 'hours' | 'days' | 'months' | 'years'
  n: number
}

export function relativeTimeBucket(updatedAt: number, now: number): RelativeTimeBucket {
  const MIN = 60_000
  const HOUR = 3_600_000
  const DAY = 86_400_000
  const diff = Math.max(0, now - updatedAt)
  if (diff < MIN) return { unit: 'now', n: 0 }
  if (diff < HOUR) return { unit: 'minutes', n: Math.floor(diff / MIN) }
  if (diff < DAY) return { unit: 'hours', n: Math.floor(diff / HOUR) }
  if (diff < 30 * DAY) return { unit: 'days', n: Math.floor(diff / DAY) }
  if (diff < 365 * DAY) return { unit: 'months', n: Math.floor(diff / (30 * DAY)) }
  return { unit: 'years', n: Math.floor(diff / (365 * DAY)) }
}

/** Per-workspace session ordering preference (orderBy). */
export type SessionOrderBy = 'manual' | 'updated'

/**
 * Per-source session grouping preference (upstream ui-workspace SessionGroupBy).
 * `workspace-tree` nests each workspace under the nearest REGISTERED parent
 * directory; where a git repo family exists the family's main anchor decides
 * the level (design 06 §3.4). `flat` renders one session list per source.
 */
export type SessionGroupBy = 'workspace' | 'workspace-tree' | 'flat'

/**
 * Recency-sort an id array by updatedAt (newest first, id ascending
 * tiebreak; missing updatedAt sorts as 0). PURE.
 */
function sortIdsByRecency<T extends { id: string; updatedAt?: number }>(
  ids: readonly string[],
  byId: ReadonlyMap<string, T>,
): string[] {
  return [...ids].sort((a, b) => compareRecency(a, byId.get(a)?.updatedAt, b, byId.get(b)?.updatedAt))
}

/**
 * One session order account's next updated-mode derivation — the official
 * `nextSessionOrderAccount` port (updated = manual order + activity promotion,
 * not a pure recency re-sort). Stored order and last-observed timestamps are
 * written back together: baseline = stored order reconciled with the current
 * membership (new wire ids appended), or the wire order when never observed.
 * With no bookkeeping (first observation, or just switched in) it is ONE full
 * recency sort; otherwise sessions whose updatedAt increased (or was never
 * observed) are PROMOTED to the top, recency-sorted, and stay pinned until a
 * newer promotion or a manual drag. PURE. `changed` = stored order or
 * timestamps differ from the given state.
 */
export function nextUpdatedOrder<T extends { id: string; updatedAt?: number }>({
  sessionIds,
  stored,
  previousUpdatedAt,
  byId,
}: {
  sessionIds: readonly string[]
  stored: readonly string[] | undefined
  previousUpdatedAt: Readonly<Record<string, number>> | undefined
  byId: ReadonlyMap<string, T>
}): { order: string[]; updatedAt: Record<string, number>; changed: boolean } {
  const baseline = stored === undefined ? [...sessionIds] : reconciledSessionOrder(stored, sessionIds)
  let order = baseline
  if (previousUpdatedAt === undefined) {
    // First observation / just switched in: full recency sort.
    order = sortIdsByRecency(baseline, byId)
  } else {
    const promoted = sessionIds.filter(id => {
      const session = byId.get(id)
      const previous = previousUpdatedAt[id]
      return session !== undefined && (previous === undefined || (session.updatedAt ?? 0) > previous)
    })
    if (promoted.length > 0) {
      const promotedSet = new Set(sortIdsByRecency(promoted, byId))
      order = [...promotedSet, ...baseline.filter(id => !promotedSet.has(id))]
    }
  }
  const updatedAt: Record<string, number> = {}
  for (const id of sessionIds) {
    const session = byId.get(id)
    if (session !== undefined && session.updatedAt !== undefined) updatedAt[id] = session.updatedAt
  }
  const orderChanged =
    stored === undefined || order.length !== stored.length || order.some((id, index) => id !== stored[index])
  const timestampsChanged =
    previousUpdatedAt === undefined ||
    Object.keys(updatedAt).length !== Object.keys(previousUpdatedAt).length ||
    Object.entries(updatedAt).some(([id, timestamp]) => previousUpdatedAt[id] !== timestamp)
  return { order, updatedAt, changed: orderChanged || timestampsChanged }
}

/**
 * Ungrouped-bucket order resolution (PURE, MANUAL mode only — updated mode
 * goes through `nextUpdatedOrder`): stored ids first via
 * reconciledSessionOrder, unknown ids appended in wire order; the wire order
 * copy when no stored order exists.
 */
export function orderUngroupedSessions<T extends { id: string; updatedAt?: number }>(
  wire: readonly T[],
  stored: readonly string[] | undefined,
): T[] {
  if (stored === undefined) return [...wire]
  const order = reconciledSessionOrder(
    stored,
    wire.map(session => session.id),
  )
  const byId = new Map(wire.map(session => [session.id, session]))
  return order.flatMap(id => {
    const session = byId.get(id)
    return session === undefined ? [] : [session]
  })
}

/**
 * Local-metadata search hits (the official deriveSearchResults local segment):
 * a session matches when its title OR the title of a workspace it belongs to
 * contains the query substring (case-insensitive). Blank / subagent-origin rows
 * never match; archived rows follow `archivedFilter`; a missing session title
 * can still hit via a workspace title. Hits are recency-ordered with an empty snippet (the
 * remote merge overlays the content snippet).
 */
export function deriveLocalSearchMatches(
  snapshot: InstanceSnapshot,
  query: string,
  archivedFilter: ArchivedFilter = 'default',
): SearchRow[] {
  const q = query.trim().toLowerCase()
  if (q === '') return []
  const archived = new Set(snapshot.archivedSessionIds)
  const workspaceTitleBySession = new Map<string, string>()
  for (const workspace of snapshot.workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceTitleBySession.has(sessionId)) workspaceTitleBySession.set(sessionId, workspace.title)
    }
  }
  const matches: { sessionId: string; updatedAt?: number }[] = []
  for (const session of snapshot.sessions) {
    if (isHiddenSessionOrigin(session.origin) || session.blank) continue
    if (!archivedRowAdmitted(archivedFilter, archived.has(session.sessionId))) continue
    // The DISPLAY label is what the user reads, so search matches it: a row
    // labeled by its project directory must be findable by that directory,
    // not only by its durable title.
    const title = sessionDisplayTitle({
      displayTitle: session.displayTitle,
      title: session.title,
      ...(session.cwd === undefined ? {} : { cwdBasename: basenameOf(session.cwd) }),
      sessionId: session.sessionId,
    })
    const workspaceTitle = workspaceTitleBySession.get(session.sessionId)
    const titleHit = title.toLowerCase().includes(q)
    const workspaceHit = workspaceTitle !== undefined && workspaceTitle.toLowerCase().includes(q)
    if (!titleHit && !workspaceHit) continue
    matches.push(session)
  }
  matches.sort(byRecency)
  return matches.map(session => ({ sessionId: session.sessionId, snippet: '' }))
}

/**
 * Merge local metadata hits with the remote content-search page: local rows
 * lead in their recency order, then remote rows not already covered by a local
 * hit keep the backend order; duplicate sessionIds collapse to one row, and a
 * locally-hit session that also matched remotely carries the remote snippet.
 * hasMore = remote hasMore OR the merged result exceeds the limit.
 *
 * Remote items are filtered against the caller's visible-session set first:
 * when the projection is READY that set is authoritative and an empty set
 * filters ALL remote hits (hidden sessions must never resurface in clickable
 * results); only a not-ready projection degrades to no filtering, so a
 * temporarily absent snapshot never wipes out remote hits.
 */
export function mergeSearchResults(
  local: readonly SearchRow[],
  remote: { items: readonly SearchRow[]; hasMore: boolean },
  limit: number,
  visibleIds: ReadonlySet<string>,
  projectionReady: boolean,
): { items: SearchRow[]; hasMore: boolean } {
  // 投影 READY 后可见集是权威：空集 = 合法空；未就绪时降级为不过滤（避免临时缺位清空全部命中）。
  const filterRemote = projectionReady
  const remoteBySession = new Map<string, string>()
  for (const item of remote.items) {
    if (filterRemote && !visibleIds.has(item.sessionId)) continue
    if (!remoteBySession.has(item.sessionId)) remoteBySession.set(item.sessionId, item.snippet)
  }
  const ordered: SearchRow[] = []
  const included = new Set<string>()
  const include = (row: SearchRow): void => {
    if (included.has(row.sessionId)) return
    included.add(row.sessionId)
    const snippet = remoteBySession.get(row.sessionId)
    ordered.push(snippet === undefined ? row : { sessionId: row.sessionId, snippet })
  }
  for (const row of local) include(row)
  for (const row of remote.items) {
    if (filterRemote && !visibleIds.has(row.sessionId)) continue
    include(row)
  }
  return {
    items: ordered.slice(0, limit),
    hasMore: remote.hasMore || ordered.length > limit,
  }
}

/**
 * Archived-session metadata for the archive manager. The archived SET is the
 * authoritative membership gate: a row classifies as archived only when its id
 * is in snapshot.archivedSessionIds. Subagent rows never enter the snapshot,
 * so only top-level sessions are listed (their descendants are deleted with
 * the tree by host purge semantics). Rows sort by recency. The unary fallback
 * has NO archive-set wire source (known degradation) and carries an empty set —
 * except when the App substitutes its remembered authoritative set on a
 * degraded commit, while `archiveSetKnown` stays false as the provenance gate.
 * Workspace attribution is authoritative membership only.
 */
export function deriveArchivedSessions(snapshot: InstanceSnapshot): ArchivedSessionMetaRow[] {
  // Fast paths: the derive runs on the render path for every connected source,
  // so empty results must cost nothing — no Set build, no scan, no sort, no
  // attribution index.
  if (snapshot.archivedSessionIds.length === 0) return []
  const archived = new Set(snapshot.archivedSessionIds)
  // Both snapshot producers keep session ids unique, so the filter cannot yield
  // duplicates; row order = snapshot order, then a stable recency sort below.
  const rows = snapshot.sessions.filter(session => archived.has(session.sessionId))
  if (rows.length === 0) return []
  rows.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
  // A degraded snapshot can retain archived ids alongside display-only cwd groups.
  const memberOf = new Map<string, { id: string; title: string }>()
  for (const workspace of snapshot.workspaces) {
    if (workspace.synthetic === true || workspace.kind === 'checkout') continue
    const meta = { id: workspace.workspaceId, title: workspace.title }
    for (const sessionId of workspace.sessionIds) memberOf.set(sessionId, meta)
  }
  return rows.map(session => {
    const workspace = memberOf.get(session.sessionId)
    return {
      sessionId: session.sessionId,
      ...(session.title !== undefined ? { title: session.title } : {}),
      ...(session.cwd !== undefined ? { cwd: session.cwd } : {}),
      ...(session.updatedAt !== undefined ? { updatedAt: session.updatedAt } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      // NOTE: the running bit is deliberately NOT carried — the host purge skips
      // running subtrees whole (skippedRunning); a per-row delete of a running
      // archived session is a safe post-hoc skip surfaced by the result note.
    }
  })
}

/** One workspace group of the manager's collapsible listing: the header facts
 *  plus its archived rows. */
export interface ArchivedSessionGroup {
  /** The workspace's registry id, or UNGROUPED_WORKSPACE_ID for rows with no
   *  attribution. */
  key: string
  /** Display title of real workspace groups ('' for the ungrouped bucket). */
  title: string
  /** Present only for real workspace groups (folder/accent chrome). */
  workspace?: { id: string; title: string }
  rows: ArchivedSessionMetaRow[]
}

/**
 * Split archived rows into ordered workspace groups: groups by their NEWEST
 * member (updatedAt desc, stable ties), rows within a group by recency desc;
 * the UNGROUPED bucket trails LAST, mirroring the nav's trailing group. PURE.
 */
export function groupArchivedRows(rows: readonly ArchivedSessionMetaRow[]): ArchivedSessionGroup[] {
  const byKey = new Map<string, { group: ArchivedSessionGroup; newest: number }>()
  for (const row of rows) {
    const key = row.workspace?.id ?? UNGROUPED_WORKSPACE_ID
    let entry = byKey.get(key)
    if (entry === undefined) {
      entry = {
        group: {
          key,
          title: row.workspace?.title ?? '',
          ...(row.workspace !== undefined ? { workspace: row.workspace } : {}),
          rows: [],
        },
        newest: 0,
      }
      byKey.set(key, entry)
    }
    entry.group.rows.push(row)
    const at = row.updatedAt ?? 0
    if (at > entry.newest) entry.newest = at
  }
  const entries = [...byKey.values()].sort((left, right) => right.newest - left.newest)
  // Ungrouped trails last (nav trailing-bucket parity) regardless of recency.
  const ungroupedIndex = entries.findIndex(entry => entry.group.key === UNGROUPED_WORKSPACE_ID)
  if (ungroupedIndex !== -1 && ungroupedIndex !== entries.length - 1) {
    const [entry] = entries.splice(ungroupedIndex, 1)
    if (entry !== undefined) entries.push(entry)
  }
  for (const entry of entries) {
    // Defensive per-group re-sort: older callers may not pre-sort (the only
    // in-tree caller already returns global-recency rows, so this is a no-op).
    entry.group.rows.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
  }
  return entries.map(entry => entry.group)
}
