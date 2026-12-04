/** Workspace header controls. */
import { IconLoadingOutlineRegular, IconNewChatOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChamberServerWorkspace } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { clearPendingClick } from '@dsh-chamber/dsh-chamber-client-core/pending-click'
import type { SidebarShortcutEntry } from './contract/slots.ts'
import { useSidebarSection } from './sidebar-context.ts'
import { useSidebarWorkspaceSessionPending } from './sidebar-root-sessions.ts'
import cc from './sidebar-chamber.module.css'

export function ServerSectionNewSessionButton({ sourceId, workspace, shortcut }: {
  sourceId: string
  workspace: ChamberServerWorkspace
  shortcut: SidebarShortcutEntry | undefined
}) {
  const { onNewSession, suppressClickRef, t, setWorkspaceFold } = useSidebarSection()
  const creating = useSidebarWorkspaceSessionPending(sourceId, workspace.id)
  return (
    <Tooltip label={t('actions.newSession')} shortcutKeys={shortcut?.keys} side="bottom" align="end" delayMs={500}>
      <button
        type="button"
        className={cc.actionIcon}
        aria-keyshortcuts={shortcut?.aria}
        aria-label={t('action.newSession.aria', { name: workspace.title })}
        aria-busy={creating || undefined}
        onClick={() => {
          if (suppressClickRef.current) return
          clearPendingClick()
          setWorkspaceFold(sourceId, workspace.id, false)
          onNewSession(sourceId, workspace.id)
        }}
      >
        {creating ? <IconLoadingOutlineRegular className={cc.statusSpinner} /> : <IconNewChatOutlineRegular />}
      </button>
    </Tooltip>
  )
}

export function ServerSectionRenameForm({ placeholder }: { placeholder: string }) {
  const { t, renaming, setRenaming, commitRename } = useSidebarSection()
  return (
    <form
      className={`${cc.inlineForm} ${cc.workspaceInlineForm}`}
      onClick={(event) => {
        // stopPropagation also stops the native event, so the document-level pending-click
        // canceller never sees this click — every propagation-stopping control clears the pending itself (pending-click.ts INVARIANT).
        event.stopPropagation()
        clearPendingClick()
      }}
      onSubmit={(event) => { event.preventDefault(); commitRename() }}
      // Escape cancels wherever focus sits inside the form (input or the save/cancel buttons), not only on the input.
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        setRenaming(null)
      }}
    >
      <input
        className={cc.inlineInput}
        autoFocus
        // The treeitem label (title span) is swapped out while editing, so the input
        // carries the rename action as its accessible name.
        aria-label={t('action.rename')}
        placeholder={placeholder}
        value={renaming?.value ?? ''}
        onChange={(event) => setRenaming((prev) => prev === null ? prev : { ...prev, value: event.target.value })}
      />
      <button type="submit" className={cc.actionButton}>{t('action.save')}</button>
      <button type="button" className={cc.actionButton} onClick={() => setRenaming(null)}>{t('action.cancel')}</button>
    </form>
  )
}
