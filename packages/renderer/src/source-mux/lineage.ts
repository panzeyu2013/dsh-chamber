/**
 * The mux hides delegated sessions from navigation and notifications.
 * Their active descendants still suppress premature completion on the parent.
 */
import { aggregateSubagentLineage } from '@dsh-chamber/dsh-chamber-wire/session-index'
import { isRecord } from '@dsh-chamber/dsh-chamber-wire/json-guards'

export function isSubagentListItem(item: unknown): item is Record<string, unknown> {
  return isRecord(item) && item.origin === 'subagent'
}

export interface MuxLineageIndex {
  /** child → parent 边（只含 subagent-origin 行）。 */
  readonly edges: ReadonlyMap<string, string>
  /** 列表事实里 `running === true` 的子代理 id（计数证据面，见下）。 */
  readonly running: ReadonlySet<string>
  /** true = 全部 subagent 行都可归属。 */
  readonly verified: boolean
}

function parentOf(id: string, item: Record<string, unknown>): string | undefined {
  const parent = item.parentSessionId
  return typeof parent === 'string' && parent !== '' && parent !== id ? parent : undefined
}

/** Missing parent or running facts cannot certify an idle parent. Even an
 * unassignable delegated row must stay out of the top-level session list. */
export function indexMuxLineage(items: readonly unknown[]) {
  const edges = new Map<string, string>()
  const running = new Set<string>()
  const hidden = new Set<string>()
  let verified = true
  for (const item of items) {
    if (!isSubagentListItem(item)) continue
    const id = item.sessionId
    if (typeof id !== 'string' || !id) {
      verified = false
      continue
    }
    hidden.add(id)
    const parent = parentOf(id, item)
    if (parent === undefined) {
      verified = false
      continue
    }
    if (typeof item.running !== 'boolean' || (edges.has(id) && edges.get(id) !== parent)) verified = false
    edges.set(id, parent)
    if (item.running === true) running.add(id)
  }
  const totals = aggregateSubagentLineage(edges, id => running.has(id))
  return { edges, running, hidden, totals, verified: verified && !totals.cyclic }
}

/** 一棵谱系压制表（边 + 认证位 + 保留的已知子代表）的现状。 */
export interface MuxLineageState extends Omit<MuxLineageIndex, 'running'> {
  readonly children: ReadonlyMap<string, ReadonlySet<string>>
  /** 列表事实里的在跑子代（行外的计数证据面；缺席 = 只认行内状态）。 */
  readonly running?: ReadonlySet<string>
}

/** 一行会话的谱系压制事实。 */
export interface MuxLineageFacts {
  /** running 子代理后代数（沿 subagent 链归并到所有祖先；与 sidebar index 同口径）。 */
  readonly count: number
  readonly verified: boolean
  /** 保留表有 durable 子代（含已结束——它们仍在官方列表里），或本拍有在跑子代证据。 */
  readonly known: boolean
}

function lineageProjection(
  totals: ReturnType<typeof aggregateSubagentLineage>,
  verified: boolean,
  known: { has(id: string): boolean },
) {
  const trusted = verified && !totals.cyclic
  const quiet = { count: 0, verified: trusted, known: false }
  const retained = { ...quiet, known: true }
  return (id: string): MuxLineageFacts => {
    const count = totals.descendants.get(id)?.runningCount ?? 0
    if (count > 0) return { count, verified: trusted, known: true }
    return known.has(id) ? retained : quiet
  }
}

/** Pure projection also accepts sources that represent running children as rows. */
export function lineageFactsForRows(
  rows: ReadonlyMap<string, { readonly running: boolean }>,
  state: MuxLineageState,
): ReadonlyMap<string, MuxLineageFacts> {
  const totals = aggregateSubagentLineage(
    state.edges,
    id => rows.get(id)?.running === true || state.running?.has(id) === true,
  )
  const factsFor = lineageProjection(totals, state.verified, state.children)
  const facts = new Map<string, MuxLineageFacts>()
  for (const id of rows.keys()) facts.set(id, factsFor(id))
  return facts
}

/** One observer lifetime. A bad baseline cannot erase previously proven children. */
export function createMuxLineage() {
  let edges = new Map<string, string>()
  let running = new Set<string>()
  let hidden = new Set<string>()
  let verified = false
  // Index retained evidence by child as well. A removal can then revoke a
  // retained edge even when the newest incomplete list omitted the parent.
  let retained = new Map<string, string>()
  let projected: ReturnType<typeof lineageProjection> | undefined

  function project() {
    if (!projected) {
      const totals = aggregateSubagentLineage(edges, id => running.has(id))
      if (totals.cyclic) verified = false
      projected = lineageProjection(totals, verified, new Set(retained.values()))
    }
    return projected
  }

  function setRunning(id: string, active: boolean): boolean {
    if (running.has(id) === active) return false
    if (active) running.add(id)
    else running.delete(id)
    projected = undefined
    return true
  }

  function forget(id: string): boolean {
    hidden.delete(id)
    const wasRunning = running.delete(id)
    const wasIndexed = edges.delete(id)
    const wasRetained = retained.delete(id)
    if (!wasRunning && !wasIndexed && !wasRetained) return false
    projected = undefined
    return true
  }

  return {
    project,
    setRunning,
    forget,
    isSubagent: (id: string) => hidden.has(id),
    replace(items: readonly unknown[]): ReadonlySet<string> {
      const index = indexMuxLineage(items)
      edges = index.edges
      running = index.running
      hidden = index.hidden
      verified = index.verified
      if (verified) retained = new Map(edges)
      projected = lineageProjection(index.totals, verified, new Set(retained.values()))
      return hidden
    },
    added(id: string, item: Record<string, unknown>) {
      hidden.add(id)
      const parent = parentOf(id, item)
      let changed = setRunning(id, parent !== undefined && item.running === true)
      if (verified && (parent === undefined || typeof item.running !== 'boolean')) {
        verified = false
        changed = true
      }
      if (parent !== undefined && (edges.get(id) !== parent || retained.get(id) !== parent)) {
        edges.set(id, parent)
        retained.set(id, parent)
        changed = true
      }
      if (changed) projected = undefined
      return changed
    },
    invalidate() {
      verified = false
      projected = undefined
    },
    clear() {
      edges.clear()
      running.clear()
      hidden.clear()
      retained.clear()
      verified = false
      projected = undefined
    },
  }
}
