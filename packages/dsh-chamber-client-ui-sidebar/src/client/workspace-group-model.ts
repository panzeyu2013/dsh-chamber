import { workspaceAccentStyle } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { FLAT_ACCOUNT_KEY, flatAccountKey } from '@dsh-chamber/dsh-chamber-client-core/flat-account'
import { openErrorKey } from '@dsh-chamber/dsh-chamber-client-core/open-outcome'
import { isSourceGitFlagsLoaded } from '@dsh-chamber/dsh-chamber-client-core/workspace-git-flags'
import { checkoutRowFacts, isCheckoutRow, workspaceFlagOf } from './checkout-row.ts'
import {
  sessionRowDisclosure,
  sessionRowWindow,
  SESSION_ROWS_VISIBLE_FIRST,
} from '@dsh-chamber/dsh-chamber-client-core/session-row-window'
import { collectSessionRowErrors } from './ServerSectionRows.tsx'
import { type SectionState } from './use-server-section.ts'

/** Project the visible prefix, errors and motion keys in one pass. This must
 * happen before AnimatedRowsMotion reads the completed key lists. */
export function projectWorkspaceGroup(section: SectionState, workspace: SectionState['browseWorkspaces'][number]) {
  const {
    server,
    sidebar,
    flatGroupBy,
    treeDepths,
    revealSessionId,
    sessionAttentionFloorRef,
    currentId,
    inlineRenameActive,
    sessionDisclosure,
    hasRowErrors,
    sessionsOf,
    flatSessions,
    workspaceDragMarker,
    checkoutDragMarker,
    windowAttention,
    rowKeys,
    blankKeys,
  } = section
  const { viewPrefs, sessionDrag, rowErrors, renaming } = sidebar
  const workspaceKey = `${server.id}/${workspace.id}`
  // 树模式下的缩进层级（0 = 顶级；家族优先的结果已折进 parents）。
  const treeDepth = treeDepths?.get(workspace.id) ?? 0
  // flat 伪账号：不渲染工作区表头，也不接工作区拖拽（会话行拖拽照常）。
  const flatAccount = flatGroupBy && workspace.id === FLAT_ACCOUNT_KEY
  // 视图状态键：flat 伪账号不得与真实 __flat__ 工作区共享 key（同 flatAccountKey
  // 的理由）——folded / 窗口展开都走哨兵键；DOM/motion 键仍用 workspaceKey
  // （与 data-row-key/rowKeys 同一套）。
  const accountStateKey = flatAccount ? flatAccountKey(server.id) : workspaceKey
  // 派生 checkout 行（design 08 §3.2-§3.3）：与旧 worktree 行同形——可独立折叠
  // （branch 字形 ↔ chevron），无 kebab/rename，动作全在 Git 座席；会话按放置结果渲染。
  const checkout = isCheckoutRow(workspace)
  const folded = viewPrefs.folded[accountStateKey] === true
  // While THIS workspace's inline rename is active the header row
  // hosts the edit form in place (no added list row); the flag
  // gates form embedding, drag-off, double-click re-entry,
  // HoverCard off while typing and .workspaceRenaming.
  const renamingThisWorkspace = inlineRenameActive && renaming?.id === workspace.id
  // Derived (worktree) workspaces drop the kebab and rename (only
  // delete + new-session remain) and seed the icon accent. A derived
  // checkout row carries its own flag (the flags store publishes real
  // workspaces only) — one lookup, no half-populated store.
  const gitFlag = workspaceFlagOf(server.id, workspace)
  // The accent waits for the source's git identity to be RESOLVED
  // (first snapshot): until then a git workspace would flash an
  // independent hue before flipping to its family hue, so default
  // ink renders; every workspace settles at the resolve moment.
  const workspaceAccent = isSourceGitFlagsLoaded(server.id)
    ? workspaceAccentStyle(server.id, workspace.id, gitFlag)
    : undefined
  const isWorktree = gitFlag?.isWorktree === true && !checkout
  // 视觉同形判据：注册 worktree 行与派生 checkout 行共用分支字形/次级标题。
  const gitRow = isWorktree || checkout
  // 行健康（fail-closed）：布局快照未到 = status-unknown，绝不宣称健康；
  // 分支/路径/健康同时进 Git 座席的 occurrence context 与行 tooltip。
  const checkoutFacts = checkout ? checkoutRowFacts(server.id, workspace, workspace.title) : undefined
  // flat 直接用已对账+已分区的 flatSessions，不再走 sessionsOf（否则同一
  // 账号在本渲染里被 reconcile+partition 第二遍，见性能修订）。
  const sessions = flatAccount ? flatSessions : sessionsOf(workspace)
  // The upstream window counts regular sessions. Its leading current blank is extra.
  const leadingBlank = sessions[0]?.blank === true ? 1 : 0
  const total = sessions.length - leadingBlank
  const rowsExpanded = sessionDisclosure.expanded[accountStateKey] === true
  const currentSessionIndex =
    currentId === undefined ? -1 : sessions.findIndex(row => row.id === currentId) - leadingBlank
  // Keep search reveals and bounded attention beyond the default window visible.
  const revealIndex =
    revealSessionId === undefined ? -1 : sessions.findIndex(session => session.id === revealSessionId) - leadingBlank
  const requiredAttentionIndex = Math.max(revealIndex, windowAttention.get(workspace.id) ?? -1)
  const previousAttentionFloor = sessionAttentionFloorRef.current[accountStateKey] ?? -1
  const attentionFloor = Math.max(previousAttentionFloor, requiredAttentionIndex)
  if (attentionFloor !== previousAttentionFloor) {
    sessionAttentionFloorRef.current[accountStateKey] = attentionFloor
  }
  const sessionWindow = sessionRowWindow({
    total,
    currentIndex: currentSessionIndex,
    expanded: rowsExpanded,
    visibleFirst: SESSION_ROWS_VISIBLE_FIRST,
    attentionIndex: attentionFloor,
  })
  const visibleSessions =
    sessionWindow.hiddenCount === 0 ? sessions : sessions.slice(0, leadingBlank + sessionWindow.renderCount)
  // Like upstream, disclosure compares the current window with
  // the live baseline. Past reveals never raise the collapse target.
  const disclosureWindow = sessionRowDisclosure({
    total,
    currentIndex: currentSessionIndex,
    attentionIndex: requiredAttentionIndex,
    visibleFirst: SESSION_ROWS_VISIBLE_FIRST,
  })
  const showDisclosure = disclosureWindow.hiddenCount > 0
  const hiddenVisibleCount = sessionWindow.hiddenCount
  const allRowsVisible = hiddenVisibleCount === 0
  const marker = workspaceDragMarker(workspace) ?? checkoutDragMarker(workspace)
  // 会话拖拽的**放置**身份：一个账号可以渲染成两行（源行 + 它的
  // checkout 行），marker 与提交都按行判定，不按 accountKey。
  const activeSessionDrag =
    sessionDrag !== null && sessionDrag.sourceId === server.id && sessionDrag.placementId === workspace.id
  const sessionMarker = (sessionId: string): 'before' | 'after' | null =>
    activeSessionDrag && sessionDrag.over !== null && sessionDrag.over.id === sessionId ? sessionDrag.over.half : null
  // Action-keyed errors (new/rename/delete share the workspace key family).
  const workspaceError =
    rowErrors[`${server.id}/workspace/${workspace.id}/new`] ??
    rowErrors[`${server.id}/workspace/${workspace.id}/rename`] ??
    rowErrors[`${server.id}/workspace/${workspace.id}/delete`]
  const workspaceDragError = rowErrors[`${server.id}/workspace-drag/${workspace.id}`]
  // Session open failures whose row the fold/window gate hides
  // are hoisted below the header (a failure survives a
  // mid-flight fold); visible rows render the error inline.
  const hoistedOpenErrors = !hasRowErrors
    ? []
    : sessions.filter(
        (session, index) =>
          (folded || index >= visibleSessions.length) && rowErrors[openErrorKey(server.id, session.id)] !== undefined,
      )
  const sessionErrors =
    !folded && hasRowErrors ? collectSessionRowErrors(server.id, visibleSessions, rowErrors) : undefined
  // AnimatedRows keys follow the same DOM order, including each error banner.
  if (!flatAccount) rowKeys.push(`workspace:${workspace.id}`)
  if (workspaceError !== undefined) rowKeys.push(`error:workspace:${workspace.id}`)
  if (workspaceDragError !== undefined) rowKeys.push(`error:workspace-drag:${workspace.id}`)
  for (const session of hoistedOpenErrors) rowKeys.push(`error:open:${session.id}`)
  if (!folded) {
    for (const session of visibleSessions) {
      rowKeys.push(`session:${session.id}`)
      if (session.blank === true) blankKeys.push(`session:${session.id}`)
      const error = sessionErrors?.get(session.id)
      if (error?.drag !== undefined) rowKeys.push(`error:session-drag:${session.id}`)
      if (error?.action !== undefined) rowKeys.push(`error:session-action:${session.id}`)
    }
    if (showDisclosure) rowKeys.push(`more:${workspace.id}`)
  }

  return {
    workspace,
    workspaceKey,
    treeDepth,
    flatAccount,
    accountStateKey,
    checkout,
    folded,
    renamingThisWorkspace,
    gitFlag,
    workspaceAccent,
    isWorktree,
    gitRow,
    checkoutFacts,
    visibleSessions,
    showDisclosure,
    hiddenVisibleCount,
    allRowsVisible,
    marker,
    activeSessionDrag,
    sessionMarker,
    workspaceError,
    workspaceDragError,
    hoistedOpenErrors,
    sessionErrors,
  }
}
export type WorkspaceGroupModel = ReturnType<typeof projectWorkspaceGroup>
