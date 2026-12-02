/** Keep the host's newly pinned sessions first, then the saved order of current pins. */
export function resolvePinnedOrder(
  hostOrder: readonly string[],
  saved: readonly string[] | undefined,
): readonly string[] {
  if (saved === undefined || saved.length === 0) return hostOrder
  const current = new Set(hostOrder)
  const retained = Array.from(new Set(saved.filter(id => current.has(id))))
  const ranked = new Set(retained)
  return [...hostOrder.filter(id => !ranked.has(id)), ...retained]
}

export interface PinnedPartitionOptions {
  /** 宿主置顶集（非归档成员在调用侧已由行自己的 archived 位过滤）。 */
  pinnedIds?: ReadonlySet<string>
  /** 「最近置顶在前」的宿主数组序；省略 = 块内保持传入顺序。 */
  pinOrder?: readonly string[]
}

/** Old documents keep their source-wide order until a placement has its own drag. */
export function savedPinOrder(
  orders: Readonly<Record<string, string[]>> | undefined,
  sourceId: string,
  placementKey: string,
): readonly string[] | undefined {
  return orders?.[placementKey] ?? orders?.[sourceId]
}

/**
 * Partition rows as upstream `sectionMembers` does: the blank placeholder first,
 * then pinned non-archived rows, then everything else — each partition keeping
 * the caller's order. `pinOrder` re-ranks the pinned partition only.
 */
export function partitionPinnedSessions<T extends { id: string; blank?: boolean; archived?: boolean }>(
  rows: readonly T[],
  options: PinnedPartitionOptions = {},
): T[] {
  const pinned = options.pinnedIds
  const placeholders: T[] = []
  const pinnedRows: T[] = []
  const rest: T[] = []
  for (const row of rows) {
    if (row.blank === true) placeholders.push(row)
    else if (pinned !== undefined && row.archived !== true && pinned.has(row.id)) pinnedRows.push(row)
    else rest.push(row)
  }
  // 集合未知 = 不宣称任何置顶（无置顶块），但 blank 占位行照上游 sectionMembers **无条件提前**
  // （集合已知但为空同理）；未知集不能因此丢掉占位行分区（design 06 §3.4）。
  if (pinned === undefined) return [...placeholders, ...rest]
  if (options.pinOrder !== undefined && pinnedRows.length > 1) {
    const rank = new Map(options.pinOrder.map((id, index) => [id, index]))
    // Stable sort: an id missing from pinOrder keeps its relative position after ranked ones.
    pinnedRows.sort((a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER))
  }
  return [...placeholders, ...pinnedRows, ...rest]
}
