import {
  chamberBridge, type ChamberServerAggregate, type InstanceRuntimeReport,
} from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { gapSignature } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { goalSuppressesPresentation } from '@dsh-chamber/dsh-chamber-client-core/session-row-state'

export type SidebarRowFacts = InstanceRuntimeReport['sessions'][string]
type SourceIdentity = Pick<ChamberServerAggregate, 'id' | 'sourceFingerprint'>
type Listener = () => void

const NO_ROW_FACTS = Object.freeze({})

/** Compare just the runtime inputs read by a normal row and its hover card. */
export function sameSidebarRowFacts(left: SidebarRowFacts | undefined, right: SidebarRowFacts | undefined): boolean {
  return left === right || (
    left?.completed === right?.completed && left?.failed === right?.failed
    && left?.pending === right?.pending && left?.runningSubagents === right?.runningSubagents
    && left?.subagentActivity === right?.subagentActivity && left?.factAt === right?.factAt
    && goalSuppressesPresentation(left?.goal) === goalSuppressesPresentation(right?.goal)
  )
}

function samePinnedIds(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  return left === right || (left !== undefined && right !== undefined
    && left.length === right.length && left.every((id, index) => id === right[index]))
}

/** Keep the source chrome, roster and current row. Runtime cells stay in the bridge. */
function browseSource(source: ChamberServerAggregate, previous: ChamberServerAggregate | undefined): ChamberServerAggregate {
  const { runtime, ...chrome } = source
  const current = runtime?.current
  const stale = runtime?.stale === true
  const samePins = samePinnedIds(previous?.pinnedSessionIds, source.pinnedSessionIds)
  if (previous?.pinnedSessionIds !== undefined && samePins) chrome.pinnedSessionIds = previous.pinnedSessionIds
  if (previous !== undefined
    && previous.runtime?.current === current && (previous.runtime?.stale === true) === stale
    && samePins
    && gapSignature(previous.bootGap) === gapSignature(source.bootGap)) {
    const { runtime: _runtime, ...previousChrome } = previous
    // Source updatedAt is a derivation stamp. Session updatedAt lives in the
    // roster and remains an input to the sidebar's activity ordering.
    const keys = new Set([...Object.keys(chrome), ...Object.keys(previousChrome)]) as Set<keyof typeof chrome>
    keys.delete('updatedAt')
    keys.delete('pinnedSessionIds')
    keys.delete('bootGap')
    if ([...keys].every(key => chrome[key] === previousChrome[key])) return previous
  }
  return current === undefined && !stale
    ? chrome
    : { ...chrome, runtime: { sessions: NO_ROW_FACTS, current, ...(stale ? { stale: true } : {}) } }
}

/** A read-side index over the page's one published projection. */
export function createSidebarProjectionStore(bridge: Pick<typeof chamberBridge, 'getServers' | 'subscribe'>) {
  let indexed: ChamberServerAggregate[] | undefined
  let byId = new Map<string, ChamberServerAggregate>()
  let browsed: ChamberServerAggregate[] | undefined
  let browsing: ChamberServerAggregate[] = []
  let browseById = new Map<string, ChamberServerAggregate>()
  const browseBySource = new WeakMap<ChamberServerAggregate, ChamberServerAggregate>()
  const rows = new Map<string, Map<string, Set<Listener>>>()
  let detach: (() => void) | undefined

  const index = (): ReadonlyMap<string, ChamberServerAggregate> => {
    const sources = bridge.getServers()
    if (sources !== indexed) {
      indexed = sources
      byId = new Map(sources.map(source => [source.id, source]))
    }
    return byId
  }

  const getSource = ({ id, sourceFingerprint }: SourceIdentity): ChamberServerAggregate | undefined => {
    const source = index().get(id)
    return source?.sourceFingerprint === sourceFingerprint ? source : undefined
  }

  const getBrowseSources = (): ChamberServerAggregate[] => {
    const sources = bridge.getServers()
    if (sources === browsed) return browsing
    browsed = sources
    const next = sources.map(source => {
      const cached = browseBySource.get(source)
      if (cached !== undefined) return cached
      const view = browseSource(source, browseById.get(source.id))
      browseBySource.set(source, view)
      return view
    })
    if (next.length !== browsing.length || next.some((source, i) => source !== browsing[i])) {
      browsing = next
      browseById = new Map(next.map(source => [source.id, source]))
    }
    return browsing
  }

  const subscribeRow = (sourceId: string, sessionId: string, listener: Listener): (() => void) => {
    const sourceRows = rows.get(sourceId) ?? new Map<string, Set<Listener>>()
    rows.set(sourceId, sourceRows)
    const listeners = sourceRows.get(sessionId) ?? new Set<Listener>()
    let active = true
    const notify = (): void => { if (active) listener() }
    listeners.add(notify)
    sourceRows.set(sessionId, listeners)
    if (detach === undefined) {
      let observed = index()
      detach = bridge.subscribe(() => {
        const before = observed
        const after = index()
        observed = after
        const changed: Listener[] = []
        for (const [id, trackedRows] of rows) {
          const oldSource = before.get(id)
          const newSource = after.get(id)
          const sameSource = oldSource?.sourceFingerprint === newSource?.sourceFingerprint
          const oldFacts = oldSource?.runtime?.sessions
          const newFacts = newSource?.runtime?.sessions
          if (sameSource && oldFacts === newFacts) continue
          for (const [key, callbacks] of trackedRows) {
            if (sameSource && sameSidebarRowFacts(oldFacts?.[key], newFacts?.[key])) continue
            changed.push(...callbacks)
          }
        }
        for (const callback of changed) {
          try {
            callback()
          } catch (error) {
            console.error('[dsh-chamber] sidebar row subscriber threw:', error)
          }
        }
      })
    }
    return () => {
      if (!active) return
      active = false
      listeners.delete(notify)
      if (listeners.size === 0) sourceRows.delete(sessionId)
      if (sourceRows.size === 0) rows.delete(sourceId)
      if (rows.size === 0) {
        detach?.()
        detach = undefined
      }
    }
  }

  return { getBrowseSources, getSource, subscribeRow }
}

export const sidebarProjection = createSidebarProjectionStore(chamberBridge)
