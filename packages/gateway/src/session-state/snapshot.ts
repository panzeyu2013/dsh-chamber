import {
  SESSION_STATE_PROTOCOL_VERSION,
  type SessionStateHostInfo,
  type SessionStateMode,
  type SessionStateSnapshot,
} from '@dsh-chamber/control-plane'
import type { ChamberSessionStateDeps } from '../session-state-types.ts'
import { toWireRow, type StoredRow } from './store-codec.ts'
import { featuresForMode } from './features.ts'
/**
 * 单点投递判定（snapshot 与 delta 同规，S1）：子代理行不是桌面事实主体
 *  （design 19 §3.2）；**行身份只能由列表事实确认**——只有 applyBaseline/applyAdded
 *  置真的 originKnown 才算数，仅由 status/activity/pending 建的行（originKnown=false）
 *  一律不投递，直到某次基线或 added 把它确认为顶层。该硬门覆盖进程重启、每次 $events
 *  换代与任何 added 丢失窗口，绝不依赖「本进程见过基线」这类进程级一次性状态。
 *  代价：顶层新会话若 added 丢失，其 status-only 行最晚等一次基线（poll 15s /
 *  sse ≤60s）才进入判定面——以硬约束「子代理绝不通知」为先。
 *  基线缺席行已在 applyBaseline 里直接删除（S3 单阶段），不会走到这里。
 */
export function isDeliverable(row: StoredRow): boolean {
  return row.present && row.origin !== 'subagent' && row.originKnown
}

export function sessionSnapshot(
  rows: ReadonlyMap<string, StoredRow>,
  snapshotMode: SessionStateMode,
  snapshotHost: SessionStateHostInfo,
  cursor: number,
): SessionStateSnapshot {
  const sessions: StoredRow[] = []
  for (const row of rows.values()) if (isDeliverable(row)) sessions.push(row)
  sessions.sort((a, b) => {
    const aw = Math.max(a.updatedAt, a.completedAt ?? 0, a.observedAt)
    const bw = Math.max(b.updatedAt, b.completedAt ?? 0, b.observedAt)
    return bw - aw || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0)
  })
  return {
    protocol: SESSION_STATE_PROTOCOL_VERSION,
    features: featuresForMode(snapshotMode),
    mode: snapshotMode,
    cursor,
    host: snapshotHost,
    sessions: sessions.map(toWireRow),
  }
}
export function diagnosticSnapshot(deps: Pick<ChamberSessionStateDeps, 'observer' | 'store'>): SessionStateSnapshot {
  const observer = deps.observer.status()
  const base = deps.store.snapshotFor(observer.mode, deps.observer.hostInfo())
  const storeStatus = deps.store.status()
  return {
    ...base,
    diagnostics: {
      eventsReceived: observer.eventsReceived,
      lastEventAt: observer.lastEventAt ?? 0,
      // Only the store counts both poll and mux baselines.
      baselines: storeStatus.baselines,
      reconnects: observer.reconnects,
      followReads: observer.followReads,
      followFailures: observer.followFailures,
      heldWaterfalls: observer.heldWaterfalls,
      mode: observer.mode,
      degraded: observer.degraded,
      turnEnds: storeStatus.turnEnds,
      dropped: storeStatus.dropped,
      cursor: storeStatus.cursor,
    },
  }
}
