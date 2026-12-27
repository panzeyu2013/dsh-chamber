/** Pre-purge stop pass (design 24). The host decides whether a tree can be deleted. */
import { callAndThrow, type UnaryResult } from './instance-unary-result.ts'
import { InstanceRpcError } from './instance-rpc-error.ts'
import { pollUntil, sleepMs } from './poll.ts'
import { sessionClosure } from './session-closure.ts'
import { isRecord } from './wire-common.ts'

interface SessionStopClient {
  readonly session: {
    list(request: Record<string, never>): Promise<UnaryResult<{ items?: readonly unknown[] }>>
    cancel(request: { sessionId: string }): Promise<UnaryResult>
  }
}

/**
 * Stop one session's running turn through the OFFICIAL `session/cancel` wire
 * (`{sessionId}` → `{accepted:true}`; host side `agent.cancel({kind:'user'},
 * {keepInbox:true})`). Safe on an idle agent (no-op) and idempotent; a session
 * that is not attached answers `session/not-found` (callers treating "already
 * not running" as success swallow it themselves).
 */
export async function cancelSession(client: SessionStopClient, sessionId: string): Promise<void> {
  await callAndThrow(() => client.session.cancel({ sessionId }))
}

/** True when an error is the official "session is not attached" refusal —
 *  i.e. nothing is running there, so a cancel is a no-op success. */
export function isSessionNotAttached(error: unknown): boolean {
  return error instanceof InstanceRpcError && error.code === 'session/not-found'
}

/**
 * One `session/list` read projected onto the facts a pre-purge stop pass needs:
 * the running bits AND the SUBAGENT-origin parent edges of the same rows.
 * `parents` is child → parent; a row without a non-empty `parentSessionId`
 * contributes no edge.
 *
 * WHY: the host skips an archived TREE whose any member runs, and subagent rows
 * are never listed by the manager — a running descendant would be invisible and
 * permanently undeletable with roots-only cancels. SUBAGENT EDGES ONLY: a fork
 * row carries no origin (a side fork carries 'side') and the purge tree never
 * contains a fork descendant, so cancelling one would abort a live unrelated
 * session (a parent is never guessed).
 */
export interface SessionRunningLineage {
  /** Running session ids (subagent-origin rows included). */
  readonly running: ReadonlySet<string>
  /** child → parent edges from SUBAGENT-ORIGIN rows only (fork rows carry no
   *  edge; the purge tree never contains a fork descendant). A missing/empty
   *  parent link contributes NO entry — row presence is tracked in `subagentIds`. */
  readonly parents: ReadonlyMap<string, string>
  /** EVERY session id present in this read. The vendor list skips cold records
   *  without a cwd, so a row can be absent even though the session exists —
   *  callers must tell "no edge" from "no row". */
  readonly listed: ReadonlySet<string>
  /** Ids whose row is SUBAGENT-origin, whether or not its parent link is
   *  usable. */
  readonly subagentIds: ReadonlySet<string>
}

/**
 * Running session ids + subagent lineage from the OFFICIAL session list.
 * Subagent-origin rows are INCLUDED (a running descendant makes its archived
 * tree undeletable); fork rows count in `running` but never in `parents`.
 */
export async function fetchSessionRunningLineage(client: SessionStopClient): Promise<SessionRunningLineage> {
  const { value } = await callAndThrow(() => client.session.list({}))
  const items = value?.items ?? []
  const running = new Set<string>()
  const parents = new Map<string, string>()
  const listed = new Set<string>()
  const subagentIds = new Set<string>()
  for (const item of items) {
    if (!isRecord(item)) continue
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
    if (sessionId === '') continue
    listed.add(sessionId)
    if (item.running === true) running.add(sessionId)
    // Delegation children only; an absent/unknown origin never contributes an edge.
    if (item.origin !== 'subagent') continue
    subagentIds.add(sessionId)
    const parent = typeof item.parentSessionId === 'string' ? item.parentSessionId : ''
    // A self-referencing row is malformed, not a lineage fact — never an edge.
    if (parent !== '' && parent !== sessionId) parents.set(sessionId, parent)
  }
  return { running, parents, listed, subagentIds }
}

/**
 * TRUE when the upward subagent chain from `sessionId` is fully resolvable over
 * the SAME read: every link has a row, and the chain ends at a row that is not
 * subagent-origin (top-level or a fork edge).
 *
 * An unresolvable link is UNKNOWN, never guessed: the vendor skips cwd-less cold
 * records, so a partial list would silently drop an ancestor's edge and
 * mis-scope the CANCEL pass while the HOST decides the deletion tree. Callers
 * then cancel nothing and let the host protect the viewed id.
 */
export function upwardChainComplete(sessionId: string, lineage: SessionRunningLineage): boolean {
  return protectedAncestors([sessionId], lineage, true) !== null
}

/** Outcome of the pre-purge stop pass. */
export interface StopSessionsResult {
  /** Ids whose running turn was aborted by this pass (closure members). */
  readonly cancelled: readonly string[]
  /** Closure ids still reported running after the settle wait. */
  readonly stillRunning: readonly string[]
  /** Per-id cancel failures (other than "not attached" = already not running). */
  readonly failures: readonly { readonly sessionId: string; readonly message: string }[]
  /** TRUE when the initial `session/list` read failed: the stop pass was
   *  SKIPPED (caught, never thrown). ADVISORY ONLY — the run still proceeds
   *  (the host's per-tree running guard is the safety net). */
  readonly unavailable: boolean
  /** Requested roots kept OUT OF THE CANCEL PASS because an excluded id (the
   *  session being viewed) appears in their closure. ADVISORY: the caller still
   *  sends them to the purge — the HOST is the protection authority and skips
   *  such a tree whole. */
  readonly refusedRoots: readonly string[]
  /** The lineage read this pass used, or null when the read failed (callers
   *  verify the viewed session's upward chain before trusting the closure). */
  readonly lineage: SessionRunningLineage | null
}

function sessionChildrenIndex(lineage: SessionRunningLineage | null): ReadonlyMap<string, readonly string[]> {
  const children = new Map<string, string[]>()
  if (!lineage) return children
  for (const [child, parent] of lineage.parents) {
    const siblings = children.get(parent)
    if (siblings) siblings.push(child)
    else children.set(parent, [child])
  }
  return children
}

/** Roots and transitive subagents in cancel order. Fork edges are absent. */
export function sessionPurgeClosure(
  roots: readonly string[],
  lineage: SessionRunningLineage | null,
  children = sessionChildrenIndex(lineage),
): string[] {
  return sessionClosure(roots, children)
}

/**
 * A root reaches an excluded id iff it is on that id's parent chain.
 * A path joining an earlier one is complete. A path joining itself is
 * cyclic and cannot authorize a strict cancel pass.
 */
function protectedAncestors(
  excluded: readonly string[],
  lineage: SessionRunningLineage,
  requireComplete: boolean,
): ReadonlySet<string> | null {
  const protectedIds = new Set<string>()
  for (const id of excluded) {
    if (protectedIds.has(id)) continue
    const path = new Set<string>()
    let current: string | undefined = id
    while (current !== undefined && !protectedIds.has(current)) {
      if (path.has(current)) {
        if (requireComplete) return null
        break
      }
      path.add(current)
      if (requireComplete) {
        if (!lineage.listed.has(current)) return null
        // A contradictory edge must not put a protected id back in the
        // forward cancel walk. A top-level row has no subagent parent.
        if (lineage.subagentIds.has(current) !== lineage.parents.has(current)) return null
        if (!lineage.subagentIds.has(current)) break
      }
      current = lineage.parents.get(current)
    }
    for (const member of path) protectedIds.add(member)
  }
  return protectedIds
}

/**
 * Bounded-concurrency async map whose results keep INPUT order, so per-member
 * accounting (and the user-visible note) is deterministic regardless of RPC
 * interleaving.
 */
async function mapBounded<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await run(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Stop the selected archived sessions' running turns before a purge, using the
 * official `session/cancel` wire ("已归档的对话应该终止"): the host's force purge
 * may then delete merely LOADED content, while a RUNNING member is still refused
 * host-side (a best-effort accelerator, never the safety boundary).
 *
 * CLOSURE: the host skips an archived tree whose ANY member runs, and a running
 * subagent descendant has no manager row — so every closure member (roots plus
 * transitive subagent descendants) is asked to cancel and the pass waits until
 * none is running. Without lineage facts the closure degrades to the roots; a
 * parent is never guessed. A failed initial read must NOT abort the delete
 * (`unavailable: true`, caller continues with the force purge plus an honest
 * note).
 *
 * SCOPE: a MAINTENANCE phase (compaction/schedule) reports `idle` yet still
 * appends to the log, so cancelling every closure member is the only client-side
 * way to abort it; only observed-running members count as `cancelled`, while
 * failures surface for observed-running AND listed members (no row = cold,
 * not-found = documented no-op). `exclude` ids are never cancelled, and a root
 * whose closure contains one is reported in `refusedRoots` (advisory — the HOST
 * is the protection authority).
 *
 * ORDERING: the fan-out is fully awaited, so EVERY cancel RPC has RESOLVED
 * before the return; a member still running after the bounded settle wait is
 * reported in `stillRunning` (the HOST then refuses its tree — fail-closed).
 */
/** Cancel fan-out width: bounded so a large tree cannot open hundreds of
 *  parallel RPCs, wide enough that a remote source pays ~N/4 round trips. */
const CANCEL_CONCURRENCY = 4

export async function stopSessionsForPurge(
  client: SessionStopClient,
  sessionIds: readonly string[],
  deps: {
    readonly fetchRunning?: (client: SessionStopClient) => Promise<SessionRunningLineage>
    readonly cancel?: (client: SessionStopClient, sessionId: string) => Promise<void>
    readonly delay?: (ms: number) => Promise<void>
    readonly attempts?: number
    readonly intervalMs?: number
    /** Ids that must never be cancelled; a requested root whose closure
     *  contains one is kept OUT OF THE CANCEL PASS (see `refusedRoots`). */
    readonly exclude?: readonly string[]
    /** Fail-closed CANCEL gate: when true and an excluded id is present, cancel
     *  NOTHING unless every excluded id's upward subagent chain resolves fully
     *  over the same read — a partial lineage cannot prove which roots contain
     *  the viewed session, and cancelling a tree the host will protect would
     *  abort a live turn for nothing. Gates the CANCELS only, never the purge. */
    readonly requireCompleteExcludeChain?: boolean
    /** The view that the cancel plan protected can change during a network wait. */
    readonly planCurrent?: () => boolean
  } = {},
): Promise<StopSessionsResult> {
  const fetchRunning = deps.fetchRunning ?? fetchSessionRunningLineage
  const cancel = deps.cancel ?? cancelSession
  const delay = deps.delay ?? sleepMs
  const attempts = deps.attempts ?? 10
  const intervalMs = deps.intervalMs ?? 300
  const cancelled: string[] = []
  const failures: { sessionId: string; message: string }[] = []

  let snapshot: SessionRunningLineage
  try {
    snapshot = await fetchRunning(client)
  } catch {
    // Skip cancellation. The host still gates the purge on actual liveness and protected ids.
    return {
      cancelled: [],
      stillRunning: [],
      failures: [],
      unavailable: true,
      refusedRoots: [],
      lineage: null,
    }
  }
  const protectedIds = protectedAncestors(deps.exclude ?? [], snapshot, deps.requireCompleteExcludeChain === true)
  if (protectedIds === null) {
    return { cancelled, stillRunning: [], failures, unavailable: false, refusedRoots: [], lineage: snapshot }
  }
  const refusedRoots: string[] = []
  const kept: string[] = []
  for (const root of new Set(sessionIds)) {
    if (protectedIds.has(root)) refusedRoots.push(root)
    else kept.push(root)
  }
  const observedRunning = snapshot.running
  let running = observedRunning
  const wanted = kept.length ? sessionPurgeClosure(kept, snapshot) : []
  // Bounded fan-out, input-ordered accounting: a big archived tree otherwise
  // pays N sequential round trips before the purge can start.
  // Invalidate once. An obsolete plan cannot resume when the view changes back.
  let obsolete = false
  const planCurrent = () => {
    if (!obsolete && deps.planCurrent && !deps.planCurrent()) obsolete = true
    return !obsolete
  }
  const outcomes = await mapBounded(wanted, CANCEL_CONCURRENCY, async sessionId => {
    if (!planCurrent()) return
    try {
      await cancel(client, sessionId)
      return { sessionId, error: null as unknown }
    } catch (error) {
      return { sessionId, error }
    }
  })
  for (const outcome of outcomes) {
    if (!outcome) continue
    const { sessionId, error } = outcome
    if (error === null) {
      // Only an observed-running member is a real "stopped a turn" fact.
      if (observedRunning.has(sessionId)) cancelled.push(sessionId)
      continue
    }
    // Not attached = nothing was running there (idempotent success).
    if (isSessionNotAttached(error)) continue
    // Actionable failure: the member was observed running, or it is LISTED (a
    // maintenance phase reports `idle` while still appending). Cold = no-op.
    if (observedRunning.has(sessionId) || snapshot.listed.has(sessionId)) {
      failures.push({ sessionId, message: error instanceof Error ? error.message : String(error) })
    }
  }
  if (cancelled.length > 0 && planCurrent()) {
    const settled = await pollUntil<ReadonlySet<string>>({
      attempts,
      intervalMs,
      waitFirst: true,
      sleep: delay,
      probe: async () => (planCurrent() ? (await fetchRunning(client)).running : running),
      // A failed probe ends the settle wait: report the observed set, never a
      // fabricated one.
      onProbeError: () => ({ kind: 'stop' }),
      // The last allowed round returns what it observed, so `stillRunning`
      // stays fresh.
      classify: (next, info) =>
        !planCurrent() || wanted.every(id => !next.has(id)) || info.last
          ? { kind: 'done', value: next }
          : { kind: 'retry' },
    })
    if (settled !== undefined) running = settled
  }
  return {
    cancelled,
    stillRunning: wanted.filter(id => running.has(id)),
    failures,
    unavailable: false,
    refusedRoots,
    lineage: snapshot,
  }
}
