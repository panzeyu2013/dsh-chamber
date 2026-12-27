import type { ReactNode } from 'react'
import clsx from 'clsx'
import { IconArchiveOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { relativeTimeBucket } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { useSidebarRow } from './sidebar-context.ts'
import { RowHoverCard } from './RowHoverCard.tsx'
import { ROW_CARD_OPEN_DELAY_MS, type ProjectedRowHit } from './server-section-model.ts'
import { sessionHoverStatuses } from './session-hover-status.ts'
import type { SidebarRowFacts } from './sidebar-projection-store.ts'
import cc from './sidebar-chamber.module.css'

/** Both trees defer time, status labels and the source-owned worktree seat until dwell. */
export function SessionHover({
  anchor,
  session,
  sessionTitleText,
  facts,
  sourceStale,
  sourceId,
  sourceFingerprint,
  menuOpenRow = false,
}: {
  anchor: ReactNode
  session: ProjectedRowHit['session']
  sessionTitleText: string
  facts: SidebarRowFacts | undefined
  sourceStale: boolean | undefined
  sourceId: string
  sourceFingerprint: string
  menuOpenRow?: boolean
}) {
  const {
    t,
    workspaceT,
    renderSessionSeat,
    chamberInstanceId,
    chamberSourceFingerprint,
    sessionDrag,
    workspaceDrag,
    serverDrag,
  } = useSidebarRow()
  const hoverTimeLabel = (updatedAt: number, now: number): string => {
    const { unit, n } = relativeTimeBucket(updatedAt, now)
    return unit === 'now' ? t('time.now') : t('time.ago', { t: t(`time.${unit}`, { n }) })
  }
  return (
    <RowHoverCard
      anchor={anchor}
      content={(now: number) => (
        <div className={cc.hoverContent}>
          <div className={cc.hoverTitle}>{session.blank === true ? t('session.new') : sessionTitleText}</div>
          {session.blank !== true && session.updatedAt !== undefined && session.updatedAt > 0 && (
            <div className={cc.hoverTime}>{hoverTimeLabel(session.updatedAt, now)}</div>
          )}
          {/* 座席转移（补丁 13）：上游把座席放在状态行**之前**（状态行保持尾行，Rows.tsx:442）；
                  只对本实例的行求值（外来源行没有本实例 occupant 的事实面）。 */}
          {sourceId === chamberInstanceId &&
            sourceFingerprint === chamberSourceFingerprint &&
            renderSessionSeat('sidebar.session.row.hover', { sessionId: session.id })}
          {sessionHoverStatuses(facts, session, sourceStale, workspaceT).map(status => (
            <div className={cc.hoverStatus} key={status.label}>
              <StateDot state={status.state} />
              <span>{status.label}</span>
            </div>
          ))}
          {session.archived === true && (
            <div className={clsx(cc.hoverStatus, cc.hoverArchived)}>
              <IconArchiveOutlineRegular size={14} />
              <span>{workspaceT('row.archived')}</span>
            </div>
          )}
        </div>
      )}
      openDelayMs={ROW_CARD_OPEN_DELAY_MS}
      disabled={menuOpenRow || sessionDrag !== null || workspaceDrag !== null || serverDrag !== null}
      copyText={session.blank === true ? undefined : sessionTitleText}
      copyLabel={t('action.copy')}
      copiedLabel={t('hover.copied')}
    />
  )
}
