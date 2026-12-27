import { Fragment, type CSSProperties } from 'react'
import clsx from 'clsx'
import { openErrorKey } from '@dsh-chamber/dsh-chamber-client-core/open-outcome'
import { ServerSectionSessionRows } from './ServerSectionRows.tsx'
import { rowHalf } from './server-section-model.ts'
import cc from './sidebar-chamber.module.css'
import { type SectionState } from './use-server-section.ts'
import { type WorkspaceGroupModel } from './workspace-group-model.ts'
import { renderWorkspaceHeader } from './WorkspaceHeader.tsx'

export function renderWorkspaceGroup(section: SectionState, row: WorkspaceGroupModel) {
  const {
    server,
    sidebar,
    revealSessionId,
    revealFocus,
    sessionAttentionFloorRef,
    currentId,
    setSessionDisclosure,
    workspaceDropBlocked,
    checkoutDragLive,
    checkoutDropHere,
  } = section
  const { t, workspaceDrag, checkoutDrag, hoverSidebarDrag, dropSidebarDrag, rowErrors } = sidebar
  const {
    workspace,
    treeDepth,
    flatAccount,
    accountStateKey,
    checkout,
    folded,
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
  } = row
  return (
    <Fragment key={workspace.id}>
      <div
        key={workspace.id}
        className={clsx(
          cc.workspaceGroup,
          workspace.ungrouped && cc.ungroupedGroup,
          treeDepth > 0 && cc.workspaceTreeNested,
          marker === 'before' && cc.dropBefore,
          marker === 'after' && cc.dropAfter,
        )}
        // 缩进深度走 CSS 变量（同一规则服务任意层数），并留机器可读锚点。
        style={treeDepth > 0 ? ({ '--chamber-tree-depth': String(treeDepth) } as CSSProperties) : undefined}
        data-chamber-tree-depth={treeDepth > 0 ? treeDepth : undefined}
        role="group"
        onDragOver={
          flatAccount || workspace.ungrouped === true || workspace.synthetic === true
            ? undefined
            : checkoutDragLive && checkoutDrag !== null
              ? event => {
                  const over = checkoutDropHere(workspace) ? { id: workspace.id, half: rowHalf(event) } : undefined
                  hoverSidebarDrag(event, checkoutDrag.dragId, over)
                }
              : workspaceDrag === null || workspaceDrag.sourceId !== server.id
                ? undefined
                : event => {
                    const half = rowHalf(event)
                    const over = workspaceDropBlocked(workspace.id, half) ? undefined : { id: workspace.id, half }
                    hoverSidebarDrag(event, workspaceDrag.dragId, over)
                  }
        }
        onDrop={
          flatAccount || workspace.ungrouped === true || workspace.synthetic === true
            ? undefined
            : checkoutDragLive && checkoutDrag !== null
              ? event => {
                  const over = checkoutDropHere(workspace) ? { id: workspace.id, half: rowHalf(event) } : null
                  dropSidebarDrag(event, checkoutDrag.dragId, over)
                }
              : workspaceDrag === null || workspaceDrag.sourceId !== server.id
                ? undefined
                : event => {
                    const half = rowHalf(event)
                    const over = workspaceDropBlocked(workspace.id, half) ? null : { id: workspace.id, half }
                    dropSidebarDrag(event, workspaceDrag.dragId, over)
                  }
        }
      >
        {flatAccount ? null : renderWorkspaceHeader(section, row)}
        {/* Workspace-scoped failures are hoisted OUT of the
                                fold gate: new-session/rename/delete/drag
                                failures must surface even while the group is
                                folded, since all of those are reachable from a
                                folded header. */}
        {workspaceError !== undefined && (
          <div className={cc.rowError} role="alert" data-row-key={`error:workspace:${workspace.id}`}>
            {workspaceError}
          </div>
        )}
        {workspaceDragError !== undefined && (
          <div className={cc.rowError} role="alert" data-row-key={`error:workspace-drag:${workspace.id}`}>
            {workspaceDragError}
          </div>
        )}
        {/* The hoisted open failures (see the key block above);
                                visible rows render the error inline below. */}
        {hoistedOpenErrors.map(session => (
          <div
            key={session.id}
            className={clsx(cc.rowError, cc.sessionNested)}
            role="alert"
            data-row-key={`error:open:${session.id}`}
          >
            {rowErrors[openErrorKey(server.id, session.id)]}
          </div>
        ))}
        {!folded && (
          <>
            <ServerSectionSessionRows
              server={server}
              workspace={workspace}
              sessions={visibleSessions}
              currentId={currentId}
              revealSessionId={revealSessionId}
              revealFocus={revealFocus}
              sessionMarker={sessionMarker}
              activeSessionDrag={activeSessionDrag}
              errors={sessionErrors}
              flat={flatAccount}
              // 拖动提交的 account（源 workspace id）与放置身份（本行 id）：
              // 一个账号可渲染成两行，锚点空间与 no-op 门都按行判定。
              dragAccountKey={checkout ? (workspace.familyMainId ?? workspace.id) : workspace.id}
              dragPlacementId={workspace.id}
            />
            {showDisclosure && (
              <button
                type="button"
                className={cc.sessionRowsMore}
                data-row-key={`more:${workspace.id}`}
                aria-expanded={allRowsVisible}
                onClick={() => {
                  if (allRowsVisible) delete sessionAttentionFloorRef.current[accountStateKey]
                  setSessionDisclosure(prev => ({
                    expanded: { ...prev.expanded, [accountStateKey]: !allRowsVisible },
                    revision: prev.revision + 1,
                  }))
                }}
              >
                {allRowsVisible ? t('sessions.collapse') : t('sessions.expand', { n: hiddenVisibleCount })}
              </button>
            )}
          </>
        )}
      </div>
    </Fragment>
  )
}
