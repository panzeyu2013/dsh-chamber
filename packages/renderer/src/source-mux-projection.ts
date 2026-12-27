import { factAtSignatureBucket } from '@dsh-chamber/dsh-chamber-client-core'
import { createMuxLineage } from './source-mux-lineage.ts'
import type { SessionFactsRow, SessionFactsSnapshot } from './session-facts-source.ts'
import { sessionFactsRowSignature, storeSessionFactsRow } from './session-facts-source.ts'
import { type SourceMuxRow } from './source-mux-protocol.ts'

export function createMuxProjection(
  rows: ReadonlyMap<string, SourceMuxRow>,
  lineage: ReturnType<typeof createMuxLineage>,
) {
  // Rows from a verified baseline need a lineage overlay even when the count
  // is zero. Preserve the projected identity until the row or its lineage changes.
  const projectedRows = new WeakMap<SourceMuxRow, SessionFactsRow>()
  /** **与 gateway 事实源同形**的快照（同一套字段，App 因此走同一条管线）。 */

  function snapshot(usable: boolean, lastEventAt: number | null, baselines: number): SessionFactsSnapshot {
    const record: Record<string, SessionFactsRow> = {}
    const factsFor = lineage.project()
    for (const [sessionId, row] of rows) {
      // S1 等价门（P2b）：身份未由列表事实确认的行不进快照——它可能其实是子代理，
      // 投递就会为子代理发真横幅。行仍在内部（边沿/读尾照常），基线/added 确认后同拍发布。
      if (row.identityConfirmed === false) continue
      const facts = factsFor(sessionId)
      const verified = facts.verified || undefined
      const known = facts.known || undefined
      let projected = projectedRows.get(row) ?? row
      if (
        projected.subagentCount !== facts.count ||
        projected.lineageVerified !== verified ||
        projected.subagentKnown !== known
      ) {
        projected = {
          ...row,
          subagentCount: facts.count,
          ...(verified === undefined ? {} : { lineageVerified: true }),
          ...(known === undefined ? {} : { subagentKnown: true }),
        }
        projectedRows.set(row, projected)
      }
      storeSessionFactsRow(record, projected)
    }
    return {
      // 观察者自带通道：verdict=ok 表示"这条通道可用"，与网关镜像的版本协商无关
      // （出口判据正是"不依赖 gateway 版本"）。这里是 $events WebSocket 观察者，
      // 全程走 WS mux + unary、从不轮询——'sse'/'poll' 都是 gateway 平面的词，
      // 在这里是谎报；新增 'ws' 需同步 gateway 镜像三处白名单，收益为 0
      // 。快照的 mode 因此诚实报 null，而不是照抄一个
      // 它并不使用的传输档（唯一消费 mode 的 session-facts-source.startDelivery
      // 只读自己 payload 的 mode，不读这里）。
      verdict: usable ? 'ok' : 'degraded',
      degradation: usable ? null : 'unavailable',
      mode: null,
      hostState: usable ? 'ready' : 'unknown',
      serviceable: usable,
      stale: !usable,
      cursor: 0,
      rows: record,
      lastEventAt,
      // 本观察者自己的完整基线计数（与 wire diagnostics.baselines 同语义）：
      // listComplete 的唯一来源，绝不由行数推断。
      baselines,
    }
  }

  /**
   * 快照**内容摘要**（A1' 交付去重的唯一判据）：来源级渲染/判定输入（verdict /
   * degradation / serviceable / stale / baselines）+ 每条快照行的 wire/判定字段（复用
   * gateway 平面同一份 {@link sessionFactsRowSignature}）+ 本模块自有的
   * completedAtDomain / 客户端本地位 + factAt 的 1000ms 桶。
   *
   * WHY：`handleStatus` 对 running 位未变的重复 status 帧也写 `factAt: now()` 后 emit；
   * 每次交付都让 factsStore 换状态对象 → App 重派生投影、重跑完成观测/修正臂、侧栏重渲染
   * （实机发布风暴的一类）。摘要不变 ⇒ 不交付；真实内容变化与状态边沿（running/pending/
   * completed/goal、added/removed、可判性、baselines）都改摘要 ⇒ 必交付，通知候选不会被吞。
   * lastEventAt 与 cursor 刻意不进摘要：本模块外无读取（cursor 恒 0 只是结构占位）。
   */
  // Published rows are immutable. Mutations replace the row in the source map.
  const rowDigests = new WeakMap<SessionFactsRow, string>()
  function snapshotDigest(next: SessionFactsSnapshot): string {
    const parts: string[] = [
      next.verdict,
      next.degradation ?? '-',
      next.serviceable ? '1' : '0',
      next.stale ? '1' : '0',
      next.baselines === undefined ? 'u' : String(next.baselines),
    ]
    for (const row of Object.values(next.rows)) {
      let digest = rowDigests.get(row)
      if (digest === undefined) {
        digest =
          JSON.stringify(row.sessionId) +
          '\u0000' +
          sessionFactsRowSignature(row) +
          '|' +
          (row.completedAtDomain ?? '') +
          '|' +
          factAtSignatureBucket(row.factAt) +
          '|' +
          (row.firstSeenByDelta === true ? 'f' : '') +
          '|' +
          (row.identityConfirmed === false ? '0' : '')
        rowDigests.set(row, digest)
      }
      parts.push(digest)
    }
    return parts.join('\u0001')
  }

  return { snapshot, snapshotDigest }
}
