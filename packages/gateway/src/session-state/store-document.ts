/**
 * Persisted session-state DOCUMENT: shape, schema version, the document clock and the
 * load-time validators (R1-A + validation layer). Split from store-codec.ts so the row
 * codec stays one screen; store.ts is this module's only importer (it imports both).
 */
import { validateRow } from './stored-row-reader.ts'
import { persistedGoalFact } from './store-codec.ts'
import { isPlainRecord, isWatermark } from '@dsh-chamber/dsh-chamber-wire/json-guards'
import { normalizeHostState } from './features.ts'
import type { PersistedStoredRow, SessionStateDocument, StoredRow } from './store-codec.ts'

export const SESSION_STATE_SCHEMA_VERSION = 1

/** The two process-scoped values the validators need (never module state). */
export interface DocumentClock {
  now: () => number
  epoch: string
}

/** 持久化投影：派生谱系证据（运行数/认证位/保留位）不落盘——它们由行集重建，且认证位是
 *  进程内结论（重启后等首份基线）；goal 只留 durable 白名单。 */
export function persistedRow(row: StoredRow): PersistedStoredRow {
  const { subagentRunningCount: _running, lineageVerified: _verified, subagentKnown: _known, ...durable } = row
  return row.goal === undefined || row.goal === null ? durable : { ...durable, goal: persistedGoalFact(row.goal) }
}

export function emptyDocument(at: number, epoch: string): SessionStateDocument {
  return {
    schemaVersion: SESSION_STATE_SCHEMA_VERSION,
    revision: 0,
    cursor: 0,
    watcherEpoch: epoch,
    mode: 'poll',
    host: { state: 'unknown', serviceable: false, since: at },
    sessions: [],
    dropped: { sessions: 0, goalActivations: 0 },
  }
}

export function validateDocument(
  raw: Record<string, unknown>,
  clock: DocumentClock,
): { doc: SessionStateDocument; droppedSessions: number } {
  if (raw.schemaVersion !== SESSION_STATE_SCHEMA_VERSION) {
    throw new Error('unsupported session-state schemaVersion ' + String(raw.schemaVersion))
  }
  const normalized = emptyDocument(clock.now(), clock.epoch)
  normalized.revision = isWatermark(raw.revision) ? raw.revision : 0
  normalized.cursor = isWatermark(raw.cursor) ? raw.cursor : 0
  normalized.watcherEpoch = typeof raw.watcherEpoch === 'string' ? raw.watcherEpoch : clock.epoch
  normalized.mode = raw.mode === 'sse' || raw.mode === 'poll' || raw.mode === 'off' ? raw.mode : 'poll'
  if (isPlainRecord(raw.host)) {
    const state = typeof raw.host.state === 'string' ? normalizeHostState(raw.host.state) : 'unknown'
    normalized.host = {
      state,
      serviceable: raw.host.serviceable === true,
      since: isWatermark(raw.host.since) ? raw.host.since : clock.now(),
    }
  }
  let droppedSessions = 0
  const sessions: StoredRow[] = []
  if (Array.isArray(raw.sessions)) {
    for (const value of raw.sessions) {
      const row = validateRow(value)
      if (row === null) {
        droppedSessions += 1
        continue
      }
      sessions.push(row)
    }
  }
  normalized.sessions = sessions
  // Load-time losses ride the document itself (adoptDocument replaces the
  // in-memory counters); a closure-only increment would be silently lost. The
  // process-local goalActivations counter loads as 0: its retained state is
  // never persisted, so adopting a stale value would be a lie.
  normalized.dropped = { sessions: droppedSessions, goalActivations: 0 }
  return { doc: normalized, droppedSessions }
}
