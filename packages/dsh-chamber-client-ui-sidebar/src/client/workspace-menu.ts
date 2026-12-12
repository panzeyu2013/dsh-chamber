/** Resolve against the latest row when the context menu opens. */
import type { MenuAction } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import type { SidebarSectionContextValue } from './sidebar-context.ts'
import { workspaceArchiveRequest } from './workspace-archive.ts'

type Actions = Pick<SidebarSectionContextValue, 't' | 'onArchiveWorkspace' | 'onDeleteWorkspace'> & {
  armWorkspaceRename: (title: string) => void
}

export function workspaceMenuActions(
  server: ChamberServerAggregate,
  workspaceId: string,
  { t, armWorkspaceRename, onArchiveWorkspace, onDeleteWorkspace }: Actions,
): MenuAction[] {
  const target = server.workspaces.find(row => row.id === workspaceId)
  if (target === undefined || target.ungrouped || target.synthetic || target.kind === 'checkout') return []
  const actions: MenuAction[] = [
    {
      id: 'rename',
      label: t('action.rename'),
      icon: { key: 'workspace.rename' },
      run: () => {
        armWorkspaceRename(target.title)
      },
    },
  ]
  const request = workspaceArchiveRequest(server, target.id, target.title)
  if (request)
    actions.push({
      id: 'archiveAllSessions',
      label: t('menu.archiveAllSessions'),
      icon: { key: 'workspace.archive' },
      disabled: request.count === 0 || target.hasUnarchivedMember === false,
      run: () => {
        if (request.count > 0 && target.hasUnarchivedMember !== false) onArchiveWorkspace(request)
      },
    })
  actions.push({
    id: 'delete',
    label: t('delete.workspace'),
    icon: { key: 'workspace.delete' },
    danger: true,
    separatorBefore: true,
    run: () => {
      onDeleteWorkspace(server, target.id, target.title)
    },
  })
  return actions
}
