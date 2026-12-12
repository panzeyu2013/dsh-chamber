import {
  sessionRowState,
  type ChamberServerAggregate,
  type InstanceRuntimeReport,
} from '@dsh-chamber/dsh-chamber-client-core'
import {
  projectArchivedSessionIds,
  projectBadgeCount,
  projectRunningSessionIds,
  type BadgeSuppressionFacts,
} from './badge-count.ts'

export interface BadgeCountProjectionInputs {
  servers: readonly ChamberServerAggregate[]
  correctionArms: Record<string, Record<string, boolean>>
  archiveEcho: Readonly<Record<string, readonly { sessionId: string }[]>>
}

/**
 * 合并投影 → 徽标压制输入（纯映射）：`presented` 就是行尾蓝点自己的答案
 * （`sessionRowState(...).completedVisible`），pending / 运行 / 子代理 / goal / stale
 * 全在那一处派生——徽标不复述优先级阶梯，任何一档变化跟着同一次派生走。运行位取
 * 聚合投影（与行尾环同一位；facts-only 来源的合并行没有 running）。
 */
export function badgeSuppressionFacts(
  runtimeFacts: Record<string, InstanceRuntimeReport | undefined>,
  runningSessions: Record<string, ReadonlySet<string>>,
): Record<string, BadgeSuppressionFacts | undefined> {
  const facts: Record<string, BadgeSuppressionFacts | undefined> = {}
  for (const [sourceId, report] of Object.entries(runtimeFacts)) {
    if (report === undefined) continue
    const stale = report.stale === true
    const running = runningSessions[sourceId]
    const sessions: NonNullable<BadgeSuppressionFacts['sessions']> = {}
    for (const [sessionId, row] of Object.entries(report.sessions)) {
      if (row.completed !== true) continue
      sessions[sessionId] = {
        completed: true,
        presented: sessionRowState({
          running: running?.has(sessionId) === true,
          completed: true,
          pending: row.pending,
          runningSubagents: row.runningSubagents,
          subagentActivity: row.subagentActivity,
          stale,
          goal: row.goal,
        }).completedVisible,
      }
    }
    facts[sourceId] = { sessions }
  }
  return facts
}

/** A source-local count cache. Current-session changes reuse the same fact and roster inputs. */
export function createBadgeCountProjection() {
  let previous = new Map<string, { inputs: readonly unknown[]; count: number }>()
  return ({ servers, correctionArms, archiveEcho }: BadgeCountProjectionInputs): number => {
    const byId = new Map(servers.map(server => [server.id, server]))
    const sourceIds = new Set([...byId.keys(), ...Object.keys(correctionArms)])
    const next = new Map<string, { inputs: readonly unknown[]; count: number }>()
    let count = 0
    for (const id of sourceIds) {
      const server = byId.get(id)
      const arms = correctionArms[id]
      const inputs = [
        server?.sourceFingerprint,
        server?.runtime?.sessions,
        server?.runtime?.stale,
        server?.workspaces,
        server?.archivedSessions,
        archiveEcho[id],
        arms,
      ]
      const cached = previous.get(id)
      if (cached !== undefined && inputs.every((value, index) => value === cached.inputs[index])) {
        next.set(id, cached)
        count += cached.count
        continue
      }
      const projection = server === undefined ? [] : [server]
      const running = projectRunningSessionIds(projection)
      const facts = badgeSuppressionFacts({ [id]: server?.runtime }, running)
      const archived = projectArchivedSessionIds(projection, archiveEcho)
      const sourceCount = projectBadgeCount(arms === undefined ? undefined : { [id]: arms }, facts, archived)
      next.set(id, { inputs, count: sourceCount })
      count += sourceCount
    }
    previous = next
    return count
  }
}
