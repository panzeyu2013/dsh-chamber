/**
 * 通知账本和 reconcile 共享的写时复制。调用方按语义选择要清理的表。
 * 未命中保持引用（pending 引用是排盘信号），每批只复制一次命中的来源。
 */
export function withoutSource<T>(table: Record<string, T>, sourceId: string): Record<string, T> {
  if (!Object.hasOwn(table, sourceId)) return table
  const next = { ...table }
  delete next[sourceId]
  return next
}

export function replaceRows<T>(
  table: Record<string, Record<string, T>>,
  sourceId: string,
  rows: Record<string, T>,
): Record<string, Record<string, T>> {
  return Object.keys(rows).length === 0 ? withoutSource(table, sourceId) : { ...table, [sourceId]: rows }
}

export function withoutSessions<T>(
  table: Record<string, Record<string, T>>,
  sourceId: string,
  ids: readonly string[],
): Record<string, Record<string, T>> {
  const rows = table[sourceId]
  if (!rows) return table
  let kept: Record<string, T> | undefined
  for (const id of ids) {
    if (!Object.hasOwn(rows, id)) continue
    kept ??= { ...rows }
    delete kept[id]
  }
  return kept ? replaceRows(table, sourceId, kept) : table
}

export function withoutMembers(
  table: Record<string, Set<string>>,
  sourceId: string,
  ids: readonly string[],
): Record<string, Set<string>> {
  const members = table[sourceId]
  if (!members) return table
  let kept: Set<string> | undefined
  for (const id of ids) {
    if (!members.has(id)) continue
    kept ??= new Set(members)
    kept.delete(id)
  }
  if (!kept) return table
  return kept.size === 0 ? withoutSource(table, sourceId) : { ...table, [sourceId]: kept }
}
