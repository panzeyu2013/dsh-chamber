/**
 * Shared meaning of descendant counts for mounted lists, mux snapshots and
 * gateway rows. The producer decides which edges are delegation and which
 * running observations win. Fork edges never enter this graph.
 */
export interface SubagentDescendants {
  readonly count: number
  readonly runningCount: number
}

/**
 * Fold each child into its parent once, after the child's own subtree
 * settles. A parent can be absent from the host's list and still receive
 * evidence. Remaining edges belong to cycles and cannot certify idle rows.
 */
export function aggregateSubagentLineage(
  edges: ReadonlyMap<string, string>,
  running: (id: string) => boolean,
): { descendants: ReadonlyMap<string, SubagentDescendants>; cyclic: boolean } {
  const remaining = new Map<string, number>()
  for (const parent of edges.values()) remaining.set(parent, (remaining.get(parent) ?? 0) + 1)

  const descendants = new Map<string, { count: number; runningCount: number }>()
  for (const leaf of edges.keys()) {
    // Only start walks at leaves. Each internal node continues the walk of
    // its last child, even on chains deeper than the JavaScript call stack.
    if (remaining.has(leaf)) continue
    let child = leaf
    for (;;) {
      const parent = edges.get(child)
      if (parent === undefined) break
      const subtree = descendants.get(child)
      const totals = descendants.get(parent) ?? { count: 0, runningCount: 0 }
      totals.count += 1 + (subtree?.count ?? 0)
      totals.runningCount += Number(running(child)) + (subtree?.runningCount ?? 0)
      descendants.set(parent, totals)
      const left = remaining.get(parent)! - 1
      remaining.set(parent, left)
      if (left !== 0) break
      child = parent
    }
  }
  for (const left of remaining.values()) {
    if (left !== 0) return { descendants, cyclic: true }
  }
  return { descendants, cyclic: false }
}
