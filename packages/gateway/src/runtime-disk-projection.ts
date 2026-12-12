/**
 * Gateway runtime disk projection: 30 s TTL cache + coalesced async tree walk.
 * The manager holds one instance; invalidate() is the disk half of
 * invalidateDiskCache().
 */
import {
  createCoalescedRefresher,
  runtimeDiskSummaryAsync,
  type RuntimeDiskSummary,
} from '@dsh-chamber/dsh-runtime'
import { sanitizeRouteError } from './sanitize-route-error.ts'

export interface RuntimeDiskProjection {
  projection(force?: boolean): Promise<{ usage: RuntimeDiskSummary | null; error: string | null }>
  invalidate(): void
}

export function createRuntimeDiskProjection(deps: { baseDir: string; dshHome: string }): RuntimeDiskProjection {
  const { baseDir, dshHome } = deps
  const DISK_CACHE_TTL_MS = 30_000
  type Result = { usage: RuntimeDiskSummary | null; error: string | null }
  let diskCache: { checkedAt: number; result: Result } | null = null
  let generation = 0
  let readingGeneration = 0

  // Each pass owns its start time and generation. A late reader can still receive
  // its own result, but cannot put obsolete disk evidence back into the TTL cache.
  const refresh = createCoalescedRefresher(async (): Promise<Result> => {
    readingGeneration = generation
    const checkedAt = Date.now()
    let result: Result
    try {
      result = { usage: await runtimeDiskSummaryAsync(baseDir, dshHome), error: null }
    } catch (error) {
      result = { usage: null, error: sanitizeRouteError(error instanceof Error ? error.message : String(error)) }
    }
    if (readingGeneration === generation) diskCache = { checkedAt, result }
    return result
  })

  return {
    async projection(force = false) {
      if (!force && diskCache && Date.now() - diskCache.checkedAt < DISK_CACHE_TTL_MS) {
        return { ...diskCache.result }
      }
      // Ordinary UI polls share a pass. A write gate or a newly invalidated
      // generation asks for a fresh pass if it encounters an older one in flight.
      return { ...await refresh({ rerunOnJoin: force || readingGeneration !== generation }) }
    },
    invalidate() {
      generation += 1
      diskCache = null
    },
  }
}
