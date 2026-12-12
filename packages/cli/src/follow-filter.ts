/**
 * Incremental host-log follow over the bounded REST tail snapshot: ISO ts are
 * millisecond-precise only, so compare the previous suffix with the current prefix.
 */
export interface HostLogFollowEntry {
  ts?: unknown
  stream?: unknown
  line?: unknown
}

export interface FollowWindow<T extends HostLogFollowEntry = HostLogFollowEntry> {
  newLines: T[]
  nextKeys: string[]
}

function entryKey(entry: HostLogFollowEntry): string {
  return JSON.stringify([entry.ts ?? null, entry.stream ?? null, entry.line ?? null])
}

/** Match the longest previous suffix that is a current prefix. */
function overlapLength(previous: readonly string[], current: readonly string[]): number {
  const limit = Math.min(previous.length, current.length)
  if (limit === 0) return 0
  const start = previous.length - limit
  // An unchanged or purely appended tail needs no prefix table.
  let common = 0
  while (common < limit && previous[start + common] === current[common]) common += 1
  if (common === limit) return limit

  // KMP failure links keep repeated raw log lines linear even after log rotation.
  const prefix = new Uint32Array(limit)
  function advance(matched: number, key: string): number {
    while (matched > 0 && key !== current[matched]) matched = prefix[matched - 1]
    return key === current[matched] ? matched + 1 : 0
  }
  for (let i = 1; i < limit; i++) prefix[i] = advance(prefix[i - 1], current[i])
  let matched = common
  for (let i = start + common; i < previous.length; i++) matched = advance(matched, previous[i])
  return matched
}

export function followNewLines<T extends HostLogFollowEntry>(
  lines: readonly T[] | null | undefined,
  previousKeys: readonly string[],
): FollowWindow<T> {
  const current = lines ?? []
  const nextKeys = current.map(entryKey)
  return { newLines: current.slice(overlapLength(previousKeys, nextKeys)), nextKeys }
}
