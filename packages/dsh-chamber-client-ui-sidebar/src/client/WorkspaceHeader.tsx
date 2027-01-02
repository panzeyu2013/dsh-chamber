import clsx from 'clsx'
import {
  IconBranchOutlineRegular,
  IconChevronRightOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenOutlineRegular,
  IconTrashOutlineRegular,
  isBehindModal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { RowHoverCard } from './RowHoverCard.tsx'
import { SidebarRowMenuButton } from './SidebarRowMenuButton.tsx'
import { sidebarRowMenu } from './sidebar-row-menu.ts'
import { observeWorkspaceArchive } from './workspace-archive.ts'
import { workspaceMenuActions } from './workspace-menu.ts'
import { clearPendingClick } from '@dsh-chamber/dsh-chamber-client-core/pending-click'
import { checkoutFamilyMainOf, checkoutPathOf } from './checkout-row.ts'
import { WorkspaceDragRow } from './ServerSectionRows.tsx'
import { ServerSectionNewSessionButton, ServerSectionRenameForm } from './server-section-controls.tsx'
import { ROW_CARD_OPEN_DELAY_MS, createdLabel, hasCreationFact } from './server-section-model.ts'
import cc from './sidebar-chamber.module.css'
import { type SectionState } from './use-server-section.ts'
import { type WorkspaceGroupModel } from './workspace-group-model.ts'

/** Called only for grouped rows. Flat mode never builds a menu, hover card
 * or drag target for its synthetic workspace. */
export function renderWorkspaceHeader(section: SectionState, row: WorkspaceGroupModel) {
  const { server, sidebar, getTriggerProps, menuPrefix, newSessionShortcut, keyboardFocusKey, setKeyboardFocusKey } =
    section
  const {
    wide,
    t,
    renderWorkspaceGit,
    setWorkspaceFold,
    sessionDrag,
    workspaceDrag,
    serverDrag,
    beginSidebarDrag,
    dragPressOnButtonRef,
    rowMenuOpener,
    setRenaming,
    onDeleteWorkspace,
    onArchiveWorkspace,
  } = sidebar
  const {
    workspace,
    workspaceKey,
    checkout,
    folded,
    renamingThisWorkspace,
    gitFlag,
    workspaceAccent,
    isWorktree,
    gitRow,
    checkoutFacts,
  } = row
  const menuOpener = `${menuPrefix}:${workspace.id}`
  const menuOpen = rowMenuOpener === menuOpener
  const armWorkspaceRename = (title = workspace.title): void => {
    setRenaming({
      sourceId: server.id,
      sourceFingerprint: server.sourceFingerprint,
      kind: 'workspace',
      id: workspace.id,
      value: title,
    })
  }
  const workspaceMenu =
    checkout || workspace.ungrouped || workspace.synthetic || isWorktree || renamingThisWorkspace
      ? undefined
      : sidebarRowMenu(
          menuOpener,
          server,
          menuServer =>
            workspaceMenuActions(menuServer, workspace.id, {
              t,
              armWorkspaceRename,
              onArchiveWorkspace,
              onDeleteWorkspace,
            }),
          observeWorkspaceArchive(server.id, server.sourceFingerprint, workspace.id),
        )
  const toggleFold = (): void => {
    clearPendingClick()
    setWorkspaceFold(server.id, workspace.id, !folded)
  }
  const workspaceHeader = (
    <WorkspaceDragRow
      id={menuOpener}
      className={clsx(
        cc.workspaceHeader,
        menuOpen && cc.workspaceMenuOpen,
        renamingThisWorkspace && cc.workspaceRenaming,
      )}
      // Per-workspace icon accent: deterministic and
      // selection-independent (the current-session row carries its
      // own selected tint); undefined for the ungrouped bucket, so
      // CSS falls back to the default ink.
      style={workspaceAccent}
      data-chamber-row={workspaceKey}
      data-row-key={`workspace:${workspace.id}`}
      // 派生 checkout 行头：与旧 worktree 行同形——整行可折叠（Tab 可达，
      // 焦点揭示 Git 座席），无 kebab/rename；主行折叠仍隐藏整族。
      data-checkout-row={checkout ? '' : undefined}
      role="treeitem"
      aria-expanded={!folded}
      {...getTriggerProps(
        workspaceMenu,
        {
          tabIndex: 0,
          onContextMenu(event) {
            clearPendingClick()
            if (workspaceMenu !== undefined && isBehindModal(event.currentTarget)) event.preventDefault()
          },
          onKeyDown(event) {
            if (isBehindModal(event.currentTarget)) {
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) event.preventDefault()
              return
            }
            if (
              event.defaultPrevented ||
              renamingThisWorkspace ||
              event.target !== event.currentTarget ||
              (event.key !== 'Enter' && event.key !== ' ') ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey ||
              event.nativeEvent.isComposing
            )
              return
            event.preventDefault()
            toggleFold()
          },
        },
        menuOpener,
      )}
      onClick={event => {
        if (
          event.button !== 0 ||
          event.defaultPrevented ||
          renamingThisWorkspace ||
          !(event.target instanceof Element) ||
          !event.currentTarget.contains(event.target) ||
          isBehindModal(event.currentTarget) ||
          event.target.closest('button,a,input,select,textarea,[role="button"],[contenteditable]')
        )
          return
        toggleFold()
      }}
      draggable={!renamingThisWorkspace && workspace.ungrouped !== true && workspace.synthetic !== true}
      onDoubleClick={event => {
        // While this workspace's rename is active a second double
        // click must not re-arm from the stale title (it would wipe
        // the text being typed).
        if (renamingThisWorkspace) return
        if (menuOpen || workspaceMenu === undefined || isBehindModal(event.currentTarget)) return
        if (
          !(event.target instanceof Element) ||
          event.target.closest('button,a,input,select,textarea,[role="button"],[contenteditable]')
        )
          return
        armWorkspaceRename()
      }}
      // 键盘焦点揭示（design 08 §3.2）：Tab 进入本行、以及随后进入簇内按钮时
      // 把 `.rowActionsVisible` 置位；焦点离开整行才收。React 的 onFocus/onBlur
      // 就是 focusin/focusout，后代按钮获得的焦点同样会冒泡到这里。
      onFocus={event => {
        if (event.target instanceof Element && event.target.matches(':focus-visible')) {
          setKeyboardFocusKey(workspaceKey)
        }
      }}
      onBlur={event => {
        const next = event.relatedTarget
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
          setKeyboardFocusKey(current => (current === workspaceKey ? null : current))
        }
      }}
      onMouseDown={
        workspace.ungrouped === true || workspace.synthetic === true
          ? undefined
          : event => {
              // Same press-target guard as the source header: a gesture
              // that STARTED on a workspace-header button never initiates
              // the drag (a >4px micro-drag on the fold toggle must not
              // swallow its click).
              dragPressOnButtonRef.current = event.target instanceof Element && event.target.closest('button') !== null
            }
      }
      beginDrag={
        workspace.ungrouped === true || workspace.synthetic === true
          ? undefined
          : (event, preview) => {
              if (dragPressOnButtonRef.current) {
                dragPressOnButtonRef.current = false
                event.preventDefault()
                return
              }
              const source = {
                sourceId: server.id,
                sourceFingerprint: server.sourceFingerprint,
                over: null,
              }
              if (checkout) {
                const path = checkoutPathOf(workspace)
                const mainId = checkoutFamilyMainOf(workspace)
                if (path === undefined || mainId === undefined) {
                  event.preventDefault()
                  return
                }
                beginSidebarDrag(event, { ...source, kind: 'checkout', rowId: workspace.id, path, mainId }, preview)
              } else {
                beginSidebarDrag(event, { ...source, kind: 'workspace', workspaceId: workspace.id }, preview)
              }
            }
      }
    >
      {/* 派生 checkout 行与旧 worktree 行同形（design 08 §3.2-§3.3）：可独立折叠。
                                  主行折叠仍隐藏整族；checkout 行自己的 folded 只隐藏本行会话。 */}
      <button
        type="button"
        className={clsx(
          cc.foldToggle,
          folded && cc.foldToggleFolded,
          // A worktree/checkout row shows the git-branch glyph
          // at rest and the collapse chevron on hover; a normal
          // workspace shows a FOLDER glyph whose artwork carries the
          // fold state (open / closed, upstream ui-workspace parity);
          // the ungrouped bucket keeps the plain chevron.
          gitRow ? cc.foldToggleGit : workspace.ungrouped !== true && cc.foldToggleFolder,
        )}
        aria-label={folded ? t('workspace.expand') : t('workspace.collapse')}
        tabIndex={-1}
        onClick={toggleFold}
      >
        <IconChevronRightOutlineRegular size={14} className={cc.foldChevron} />
        {gitRow && <IconBranchOutlineRegular size={14} className={cc.foldBranch} />}
        {/* Upstream ui-workspace ProjectRowItem STATE-MECHANISM parity:
                                    the resting folder glyph itself carries the group's state —
                                    OPEN while the group is expanded, CLOSED while folded. The
                                    open artwork stays the primitives' 1px-stroke
                                    IconFolderOpenOutlineRegular (upstream's pair is fill open /
                                    stroke close); the hover chevron swap above stays exactly as
                                    it was. */}
        {!gitRow &&
          workspace.ungrouped !== true &&
          (folded ? (
            <IconFolderCloseRegular size={14} className={cc.foldFolder} />
          ) : (
            <IconFolderOpenOutlineRegular size={14} className={cc.foldFolder} />
          ))}
      </button>
      {renamingThisWorkspace ? (
        // In-place rename: the form replaces the header's trailing
        // content INSIDE the row — fold toggle + gutter stay, so the
        // row keeps its identity and no input row is appended.
        <ServerSectionRenameForm placeholder={workspace.title} />
      ) : (
        <>
          <span
            className={clsx(cc.workspaceTitle, gitRow && cc.workspaceTitleGit)}
            // 分支/路径 tooltip（design 06 §1.2）：checkout 行没有创建时间，
            // 因此没有悬停卡，tooltip 是它唯一的路径可见面。
            title={
              checkoutFacts === undefined
                ? undefined
                : [checkoutFacts.branch, checkoutFacts.path ?? ''].filter(part => part !== '').join(' · ')
            }
          >
            {workspace.ungrouped ? t('list.ungrouped') : workspace.title}
          </span>
          {gitFlag?.orphaned === true && (
            // The workspace's path no longer exists (externally
            // deleted worktree left a ghost). The badge is the
            // resident status marker AND one of the two cleanup
            // entries; both call the same opener.
            <button
              type="button"
              className={cc.orphanBadge}
              title={t('confirm.deleteOrphan', { title: workspace.title })}
              onClick={() => {
                onDeleteWorkspace(server, workspace.id, workspace.title)
              }}
            >
              {t('list.orphaned')}
            </button>
          )}
          {gitFlag?.orphaned === true && isWorktree && !workspace.ungrouped && !workspace.synthetic && (
            // The conventional half of the same cleanup, and the
            // one that matters here: a worktree row has no kebab
            // (design 08 §3.2), and the Git occupant renders
            // NOTHING once the worktree record is gone (no snapshot
            // row -> no Git-side delete control), so without this
            // button the "Missing" capsule was the row's only exit.
            //
            // Resident ON PURPOSE - never inside the hover cluster:
            // a broken row must not hide its only delete behind
            // hover (design 06 §7). Same opener as the badge, so the
            // orphan confirm copy and the single-Modal gate apply.
            //
            // Flag history can be absent (cold start AFTER the record was
            // pruned): isWorktree then falls back to false, this button
            // does not render, and the row keeps its kebab instead - the
            // entry survives, only the row's shape differs (design 06 §11).
            <button
              type="button"
              className={clsx(cc.actionIcon, cc.actionIconDanger, cc.orphanCleanup)}
              title={t('confirm.deleteOrphan', { title: workspace.title })}
              aria-label={t('action.orphanedCleanup.aria', { name: workspace.title })}
              onClick={() => {
                onDeleteWorkspace(server, workspace.id, workspace.title)
              }}
            >
              <IconTrashOutlineRegular size={14} />
            </button>
          )}
          {checkout &&
            checkoutFacts?.path !== undefined &&
            // 派生 checkout 行：workspaceId 仍是**源 main workspace** id（动作落在它上面），
            // checkout 只带 display 身份。带 path 的派生行在表头挂载 Git 动作簇。
            renderWorkspaceGit(
              'sidebar.workspace.git',
              { wide },
              {
                hookContext: {
                  sourceId: server.id,
                  workspaceId: workspace.familyMainId ?? workspace.id,
                  ...(workspace.repoKey === undefined ? {} : { repoKey: workspace.repoKey }),
                  checkout: {
                    path: checkoutFacts.path,
                    branch: checkoutFacts.branch,
                    title: checkoutFacts.title,
                  },
                },
              },
            )}
          {!checkout &&
            workspace.ungrouped !== true &&
            workspace.synthetic !== true &&
            // The per-workspace Git occupant sits INSIDE the header row
            // as the `.rowActions` cluster's SIBLING right before it (the
            // worktree/branch surface is the row itself): the mount renders
            // the create/delete action, and a workspace with no git facts
            // renders nothing at all. The mount carries `data-git-occupant`
            // so the sidebar keeps it OUT of the layout at rest — an in-flow
            // zero-width item still consumes 4px of title space (design 08 §3.2).
            renderWorkspaceGit(
              'sidebar.workspace.git',
              { wide },
              {
                hookContext: { sourceId: server.id, workspaceId: workspace.id },
              },
            )}
          {checkout && (
            // 该行没有 kebab（动作全在 Git 座席）：这个空簇复用同一条键盘揭示路径
            // ——行头 Tab 进入 → `.rowActionsVisible` → `:has(...)` 揭示座席
            // （座席 rest 态 display:none，否则键盘永远进不去；design 08 §3.2）。
            <span
              className={clsx(cc.rowActions, (menuOpen || keyboardFocusKey === workspaceKey) && cc.rowActionsVisible)}
              aria-hidden="true"
            />
          )}
          {!checkout && !workspace.ungrouped && !workspace.synthetic && (
            <span
              className={clsx(cc.rowActions, (menuOpen || keyboardFocusKey === workspaceKey) && cc.rowActionsVisible)}
              onClickCapture={clearPendingClick}
              onClick={event => {
                event.stopPropagation()
              }}
            >
              {workspaceMenu !== undefined && (
                <SidebarRowMenuButton
                  target={workspaceMenu}
                  label={t('action.menu.workspace', { name: workspace.title })}
                  opener={menuOpener}
                  expanded={menuOpen}
                />
              )}
              <ServerSectionNewSessionButton sourceId={server.id} workspace={workspace} shortcut={newSessionShortcut} />
            </span>
          )}
        </>
      )}
    </WorkspaceDragRow>
  )

  return !hasCreationFact(workspace.createdAt) ? (
    // Upstream's own gate (`row.createdAt === void 0`): no
    // creation fact, no card. The sparse wire contract keeps
    // today's writers at undefined, but a second writer must
    // not turn an unparseable value into NaN: createdLabel
    // formats any number verbatim, so the gate admits only a
    // FINITE creation instant.
    workspaceHeader
  ) : (
    <RowHoverCard
      anchor={workspaceHeader}
      // Upstream WorkspaceHoverContent: title, display path,
      // absolute creation time; the whole card copies the cwd.
      content={
        <div className={cc.hoverContent}>
          <div className={cc.hoverTitle}>{workspace.title}</div>
          <div className={cc.hoverPath}>{workspace.path}</div>
          <div className={cc.hoverTime}>{createdLabel(workspace.createdAt, t)}</div>
        </div>
      }
      openDelayMs={ROW_CARD_OPEN_DELAY_MS}
      disabled={
        menuOpen || renamingThisWorkspace || workspaceDrag !== null || sessionDrag !== null || serverDrag !== null
      }
      copyText={workspace.path}
      copyLabel={t('action.copy')}
      copiedLabel={t('hover.copied')}
    />
  )
}
