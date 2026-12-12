import {
  IconChecklistOutlineRegular,
  IconQuestionOutlineRegular,
  IconWarningOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { runningRingVisible } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { sessionRowState, type SessionRowStateResult } from '@dsh-chamber/dsh-chamber-client-core/session-row-state'
import type { SidebarRootComponentProps } from './contract/slots.ts'
import type { SidebarRowFacts } from './sidebar-projection-store.ts'
import { failedFactOf } from './session-fact-failed.ts'
import cc from './sidebar-chamber.module.css'

type Translate = SidebarRootComponentProps['t']

function stateLabel(row: SessionRowStateResult, failed: boolean, t: Translate): string | undefined {
  switch (row.state) {
    case 'pending:approval':
      return t('status.waitingApproval')
    case 'pending:plan-review':
      return t('status.planReview')
    case 'pending:question':
      return t('status.waitingAnswer')
    case 'completed':
      return t(failed ? 'status.failed' : 'status.completed')
    case 'running':
      return t('status.running')
    default: {
      const running = row.subagents
      return running === undefined
        ? undefined
        : t(running === 1 ? 'status.subagentsRunning.one' : 'status.subagentsRunning.other', { n: running })
    }
  }
}

function stateDot(row: SessionRowStateResult, failed: boolean) {
  switch (row.state) {
    case 'pending:approval':
      return <IconWarningOutlineRegular className={cc.statePendingApproval} />
    case 'pending:plan-review':
      return <IconChecklistOutlineRegular className={cc.statePendingPlan} />
    case 'pending:question':
      return <IconQuestionOutlineRegular className={cc.statePendingQuestion} />
    case 'completed':
      return <span className={failed ? cc.stateFailed : cc.stateCompleted} />
    default:
      return row.state === 'running' || row.state.startsWith('subagents:') ? (
        <StateDot state="ongoing" size={10} />
      ) : null
  }
}

/** Derive the label, dot and instrument attributes together from one row. */
export function sessionRowPresentation(
  facts: SidebarRowFacts | undefined,
  session: { running?: boolean; archived?: boolean },
  stale: boolean | undefined,
  t: Translate,
) {
  const marker = sessionRowState({
    running: runningRingVisible(facts?.running, session.running),
    completed: facts?.completed,
    pending: facts?.pending,
    runningSubagents: facts?.runningSubagents,
    subagentActivity: facts?.subagentActivity,
    stale,
    goal: facts?.goal,
    archived: session.archived === true,
  })
  const failed = marker.state === 'completed' && failedFactOf(facts)
  return {
    marker,
    failed,
    pending: marker.pending,
    label: stateLabel(marker, failed, t),
    dot: stateDot(marker, failed),
  }
}
