/**
 * Roots first, then descendants in parent and edge order. A Set iterator
 * visits appended entries, so the same set is a FIFO queue and a cycle guard.
 * Callers own the edge policy. A skipped descendant is still traversed.
 */
export function sessionClosure(
  roots: readonly string[],
  children: ReadonlyMap<string, readonly string[]>,
  includeDescendant?: (id: string) => boolean,
): string[] {
  const reached = new Set(roots)
  const ordered = [...reached]
  for (const parent of reached) {
    const siblings = children.get(parent)
    if (!siblings) continue
    for (const child of siblings) {
      if (reached.has(child)) continue
      reached.add(child)
      if (!includeDescendant || includeDescendant(child)) ordered.push(child)
    }
  }
  return ordered
}
