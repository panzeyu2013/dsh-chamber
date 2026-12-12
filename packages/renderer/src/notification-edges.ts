/**
 * 每会话事实（运行时事实通道 report.sessions 的行，合并后）与通知边沿的类型面。
 *
 * 边沿判定的**唯一实现**在 completion-observation.ts（observeSource 的壳边沿候选 +
 * 每会话转移记忆；reconcile 负责裁决与去重）；本模块只有类型面。
 *
 * `running` 已由生产者按官方 `status?.running ?? row.running` 解析；`completed` 是官方
 * `sessionStatus.completionUnread`（宿主 reading record，客户端投影内存），由侧栏生产者写进通道行；App 只在
 * `mergeRuntimeFacts` 追加 N-ctx 修正臂（design 06 §4，通知观察面不读该位）。
 *
 * `corrected` 域是 design 19 §3.2.7 的类型级契约：生产侧由壳报告与 facts 通道提供该
 * 字段，本模块只声明形状（类型不进 no-dead-exports 的判定面）。
 */
export interface SessionFacts {
  running?: boolean
  completed?: boolean
  pending?: 'approval' | 'plan-review' | 'question'
  /** 运行中子代理计数（>0 稀疏）；现役通知链的压制走 completion-observation 的子代理三值。 */
  runningSubagents?: number
  /** Host activity time of this row. */
  updatedAt?: number
  /**
   * I3 correction provenance（见 client-core InstanceRuntimeReport）：true = 本行的
   * running 刚被侧栏 tier-3 权威写回压假，不是宿主完成。通知候选门在无 host 域
   * observed 完成证据时不把它当完成；旧壳不写 ⇒ fail-open。
   */
  corrected?: boolean
}
export type NotificationKind = 'complete' | 'ask' | 'request'
export interface NotificationEdge {
  sessionId: string
  kind: NotificationKind
}
