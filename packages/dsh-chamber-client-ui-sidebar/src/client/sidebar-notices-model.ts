/**
 * 来源级普通警示的**框架无关模型**（design 06 §3.4）：类型、TTL 与断连裁剪规则。
 * hook（sidebar-root-notices.ts）只负责计时与 React 状态；规则在这里可独立单测
 * （本包测试跑在 plain node 下，没有 React/DOM 环境）。
 *
 * 普通警示面 = 点击归档行不可打开 + SessionId 复制反馈 + alpha.4 批量归档
 * 成功/活跃拒绝/失败/结果未知；上游 RowActionToast 的 archived / stoppedAndArchived
 * 就地条（撤销 + 筛选动作）仍不在此面（design 06 §3.4 的 Rejected alternatives）。
 * 恢复入口留在视图选项「全部对话（显示已归档）」与行/管理器上，但
 * **归档集就绪前（未挂载的降级来源）这三条都不可用**——刚归档的行由本地墓碑撤下后
 * 要等该来源挂载、基线到达才能恢复（design 06 §3.4 登记的已知代价）。
 */

import type { SidebarKey } from './locales.ts'

/** The transient notice kinds one source can show (alpha.4 adds the archive-all outcomes). */
export type SourceNoticeKind =
  | 'archivedNotOpenable'
  | 'sessionIdCopied'
  | 'sessionIdCopyFailed'
  | 'deletionDeleted'
  | 'deletionBusy'
  | 'deletionFailed'
  | 'deletionUnknown'
  | 'deletionChanged'
  | 'workspaceSessionsArchived'
  | 'workspaceSessionsActive'
  | 'workspaceSessionsArchiveFailed'
  | 'workspaceSessionsArchiveUnknown'

/** Per-source transient warning set: one kind per source id (the last write wins). */
export type SourceNotices = Readonly<Record<string, SourceNoticeKind>>

/** 上游 Toast 的默认 hold（普通警示 3s）。 */
export const SOURCE_NOTICE_TTL_MS = 3_000

/** Workspace warnings stay visible for six seconds. */
export function noticeLifetime(kind: SourceNoticeKind): number {
  return kind === 'deletionBusy' || kind === 'deletionFailed' || kind === 'deletionUnknown'
    ? 6_000
    : SOURCE_NOTICE_TTL_MS
}

/** One locale key per notice kind; the exhaustive table is the single mapping source. */
export const SOURCE_NOTICE_LOCALE_KEYS = {
  archivedNotOpenable: 'toast.archivedNotOpenable',
  sessionIdCopied: 'toast.sessionIdCopied',
  sessionIdCopyFailed: 'toast.sessionIdCopyFailed',
  deletionDeleted: 'toast.deletionDeleted',
  deletionBusy: 'toast.deletionBusy',
  deletionFailed: 'toast.deletionFailed',
  deletionUnknown: 'toast.deletionUnknown',
  deletionChanged: 'toast.deletionChanged',
  workspaceSessionsArchived: 'toast.workspaceSessionsArchived',
  workspaceSessionsActive: 'toast.workspaceSessionsActive',
  workspaceSessionsArchiveFailed: 'toast.workspaceSessionsArchiveFailed',
  workspaceSessionsArchiveUnknown: 'toast.workspaceSessionsArchiveUnknown',
} as const satisfies Record<SourceNoticeKind, SidebarKey>

/** Locale key for one notice kind (the table is exhaustive by construction). */
export function noticeLocaleKey(kind: SourceNoticeKind): SidebarKey {
  return SOURCE_NOTICE_LOCALE_KEYS[kind]
}

/**
 * Drop notices whose source disconnected or left the projection: the notice is
 * gated on `server.connected` in the render, so a reconnect inside the TTL must
 * not make a notice the user believes gone pop back. Identity-preserving when
 * nothing is dropped (the caller can skip setState).
 */
export function retainConnectedNoticeSources(
  notices: SourceNotices,
  connectedSourceIds: ReadonlySet<string>,
): SourceNotices {
  let changed = false
  const next: Record<string, SourceNoticeKind> = {}
  for (const [sourceId, notice] of Object.entries(notices)) {
    if (connectedSourceIds.has(sourceId)) next[sourceId] = notice
    else changed = true
  }
  return changed ? next : notices
}
