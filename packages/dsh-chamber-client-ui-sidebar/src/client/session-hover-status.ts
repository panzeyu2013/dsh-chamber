import { runningRingVisible } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { goalSuppressesPresentation, subagentActivityOf } from '@dsh-chamber/dsh-chamber-client-core/session-row-state'
import type { SidebarRootComponentProps } from './contract/slots.ts'
import { failedFactOf } from './session-fact-failed.ts'
import type { SidebarRowFacts } from './sidebar-projection-store.ts'

const pendingLabels = {
  approval: 'status.waitingApproval',
  'plan-review': 'status.planReview',
  question: 'status.waitingAnswer',
} as const

interface HoverStatus {
  state: 'idle' | 'ongoing' | 'warning' | 'done' | 'error'
  label: string
}

/** The upstream card lists concurrent statuses separately using Chamber's source facts. */
export function sessionHoverStatuses(
  facts: SidebarRowFacts | undefined,
  session: { running?: boolean; archived?: boolean },
  stale: boolean | undefined,
  t: SidebarRootComponentProps['workspaceT'],
): readonly HoverStatus[] {
  const statuses: HoverStatus[] = []
  if (facts?.pending !== undefined) {
    statuses.push({ state: 'warning', label: t(pendingLabels[facts.pending]) })
  } else if (runningRingVisible(facts?.running, session.running)) {
    statuses.push({ state: 'ongoing', label: t('status.running') })
  }

  const count = facts?.runningSubagents ?? 0
  if (count > 0 && subagentActivityOf(facts, stale) === 'running') {
    statuses.push({
      state: 'ongoing',
      label: t(count === 1 ? 'status.subagentsRunning.one' : 'status.subagentsRunning.other', { n: count }),
    })
  }

  if (!session.archived && facts?.completed === true && !goalSuppressesPresentation(facts.goal)) {
    const failed = failedFactOf(facts)
    statuses.push({ state: failed ? 'error' : 'done', label: t(failed ? 'status.failed' : 'status.unread') })
  }
  if (!session.archived && statuses.length === 0) {
    statuses.push({ state: 'idle', label: t('status.idle') })
  }
  return statuses
}
