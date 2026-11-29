/**
 * Per-row state readers (label / pending / marker / dot) of the chamber sidebar
 * ServerSection subtree; the two-argument (server, session) reader shape is fixed.
 *
 * Single source (design 19 §3.2.1/§3.2.5): every reader below derives from ONE
 * {@link sessionRowState} result — the shared leaf that also owns the goal
 * presentation gate — so an active goal cannot leave one half of a row showing
 * "completed" while another suppresses it (R2-K/INV7).
 */
import { useMemo, type ReactNode } from 'react'
import { IconChecklistOutlineRegular, IconQuestionOutlineRegular, IconWarningOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { runningRingVisible } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { sessionRowState, type SessionRowStateResult } from '@dsh-chamber/dsh-chamber-client-core/session-row-state'
import { createSessionRowStateCache } from './session-row-state-cache.ts'
import { failedFactOf } from './session-fact-failed.ts'
import { useSidebarSection } from './sidebar-context.ts'
import cc from './sidebar-chamber.module.css'

export function useServerSectionSessionState() {
  const { t } = useSidebarSection()
  // Per-row STATE indicator for the leading slot — NOT server identity (the source
  // header dot owns identity). Normal sessions show nothing; running shows the
  // official StateDot ongoing RING; completed-but-unread shows the chamber brand-blue
  // 6px dot (`.stateCompleted`), distinct from the connection green. Pending
  // (approval / plan-review / question) renders a 14px icon badge INSTEAD of the ring.
  // Priority: pending > runningSubagents > running > completed — a parent's running
  // bit goes false while background subagents still work, and the two reports may
  // land one commit apart, so the fixed priority keeps that skew from hiding state.
  // The one resolved input is handed to sessionRowState — the shared leaf that also
  // owns the goal gate — so label, pending, marker and dot can never drift.
  // 一份派生喂全部读数：一次行渲染会调用 sessionRowStateOf 9-12 次（marker / label /
  // pending / dot + 悬停卡），而 sessionRowState 是纯的，其输入恰好是 (facts 行对象
  // 身份, session.running, 来源 stale, session.archived)：未变化的行在 mergeRuntimeFacts 里按引用保留，
  // 所以同一行只派生一次，其余调用命中同一个结果对象（槽按 WeakMap 随行对象回收）。
  const rowStateCache = useMemo(() => createSessionRowStateCache<SessionRowStateResult>(), [])
  const sessionRowStateOf = (server: ChamberServerAggregate, session: { id: string; running?: boolean; archived?: boolean }): SessionRowStateResult => {
    const facts = server.runtime?.sessions[session.id]
    const slot = rowStateCache.slot(facts, session.running, server.runtime?.stale, session.archived === true)
    if (slot.result !== undefined) return slot.result
    const result = sessionRowState({
      running: runningRingVisible(facts?.running, session.running),
      completed: facts?.completed,
      pending: facts?.pending,
      runningSubagents: facts?.runningSubagents,
      subagentActivity: facts?.subagentActivity,
      stale: server.runtime?.stale,
      goal: facts?.goal,
      archived: session.archived === true,
    })
    slot.result = result
    return result
  }
  /**
   * The failure PRESENTATION overlay (alpha.1 `completionFailed`): the row state machine
   * still decides whether a completion is presented at all (pending > subagents > completed,
   * plus the goal gate), so the red dot/label only replace the COMPLETED presentation — a
   * live ask or a running subagent outranks it, exactly like upstream's `failed ? error :
   * done` fold on the row that renders. The bit itself is sparse (`session-fact-failed.ts`).
   */
  const failedPresented = (server: ChamberServerAggregate, session: { id: string }, row: SessionRowStateResult): boolean =>
    row.state === 'completed' && failedFactOf(server.runtime?.sessions[session.id])
  const sessionStateLabel = (server: ChamberServerAggregate, session: { id: string; running?: boolean }): string | undefined => {
    const row = sessionRowStateOf(server, session)
    switch (row.state) {
      case 'pending:approval':
        return t('status.waitingApproval')
      case 'pending:plan-review':
        return t('status.planReview')
      case 'pending:question':
        return t('status.waitingAnswer')
      case 'completed':
        // alpha.1: a failed completion presents as "Failed", never as "Completed"
        // (upstream ui-workspace rows: status.failed label on the error state).
        return t(failedPresented(server, session, row) ? 'status.failed' : 'status.completed')
      case 'running':
        return t('status.running')
      default: {
        // 只有确证在跑才播报「N 个子代理运行中」；来源 stale 或索引缺席时读数 unknown，中性呈现（不宣称在跑，也不冒充已完成）。
        if (!row.state.startsWith('subagents:')) return undefined
        const runningSubagents = row.subagents ?? 0
        return t(runningSubagents === 1 ? 'status.subagentsRunning.one' : 'status.subagentsRunning.other', { n: runningSubagents })
      }
    }
  }
  /** Pending-interaction kind of the row, or undefined when not pending. */
  const sessionStatePending = (server: ChamberServerAggregate, session: { id: string }): 'approval' | 'plan-review' | 'question' | undefined =>
    sessionRowStateOf(server, session).pending
  /** 行状态读数的机器可读标记——与圆点同一优先级输入（同一个派生结果）。 */
  const sessionStateMarker = (server: ChamberServerAggregate, session: { id: string; running?: boolean }): SessionRowStateResult =>
    sessionRowStateOf(server, session)
  /** 失败完成呈现（alpha.1 completionFailed）：与圆点/文案同一判定，供行的机器可读属性。 */
  const sessionStateFailed = (server: ChamberServerAggregate, session: { id: string; running?: boolean }): boolean =>
    failedPresented(server, session, sessionRowStateOf(server, session))
  const sessionStateDot = (server: ChamberServerAggregate, session: { id: string; running?: boolean }): ReactNode => {
    const row = sessionRowStateOf(server, session)
    switch (row.state) {
      case 'pending:approval':
        return <IconWarningOutlineRegular className={cc.statePendingApproval} />
      case 'pending:plan-review':
        return <IconChecklistOutlineRegular className={cc.statePendingPlan} />
      case 'pending:question':
        return <IconQuestionOutlineRegular className={cc.statePendingQuestion} />
      case 'completed':
        // 完成未读用 chamber 品牌蓝点（.stateCompleted，6px），而非官方 StateDot `done`：
        // 后者取色 `--dsw-alias-state-success-primary` 与来源头连接绿点（`.statusOk`）完全相同，
        // 会让“会话完成未读”与“服务器已连接”同色。蓝点与运行环同属品牌蓝（`--dsw-static-deepseek-450`），形状/动效不同。
        // 被 goal 门压制时 state 永不落 completed（sessionRowState 已保证），所以蓝点不会在目标活跃期间亮起。
        // alpha.1 失败完成：同一 6px 槽位换错误色（.stateFailed）——需要处理的未读与普通完成
        // 在行尾即可区分，且不新增一档优先级（pending/subagents 仍压过它）。
        return <span className={failedPresented(server, session, row) ? cc.stateFailed : cc.stateCompleted} />
      case 'running':
        return <StateDot state="ongoing" size={10} />
      default:
        // 后台子 agent 存活：父回合已结束但会话仍在工作中（子计数压过父 completed），蓝色完成点不得亮起。
        return row.state.startsWith('subagents:') ? <StateDot state="ongoing" size={10} /> : null
    }
  }
  return { sessionStateLabel, sessionStatePending, sessionStateMarker, sessionStateFailed, sessionStateDot }
}
