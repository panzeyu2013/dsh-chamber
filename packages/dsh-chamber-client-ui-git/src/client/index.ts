/** Chamber Git worktree client plugin: the per-workspace sidebar occupant. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only import activates the locale service's Context merge.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { gitCoordinator } from '../shared/coordinator.ts'
import { SidebarWorkspaceGitLine } from './SidebarWorkspaceGitLine.tsx'
import type { SidebarWorkspaceGitInjected } from './SidebarWorkspaceGitLine.tsx'
import { registerLocalePacks } from '@dsh-chamber/dsh-chamber-client-core/locale-packs'
import { en, zh, type GitSidebarKey } from '../locales.ts'

export type {
  SidebarWorkspaceGitInjected,
  SidebarWorkspaceGitLineProps,
  WorkspaceGitContext,
} from './SidebarWorkspaceGitLine.tsx'
export type { GitSidebarKey } from '../locales.ts'
export { setGitVisibilityEvents } from '../shared/visibility-gate.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'dsh-chamber.sidebar.git': GitSidebarKey
  }
}

const GIT_WORKSPACE_SLOT = 'sidebar.workspace.git' as const
const NS = 'dsh-chamber.sidebar.git'

export const inject = ['slots', 'locale']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-chamber: Git worktree dictionaries')
  ctx.effect(
    () =>
      registerLocalePacks(ctx.locale, NS, {
        ja: () => import('../locales/ja.ts').then(m => m.ja),
        es: () => import('../locales/es.ts').then(m => m.es),
        fr: () => import('../locales/fr.ts').then(m => m.fr),
        de: () => import('../locales/de.ts').then(m => m.de),
        ru: () => import('../locales/ru.ts').then(m => m.ru),
        pt: () => import('../locales/pt.ts').then(m => m.pt),
      }),
    'dsh-chamber: localized git dictionaries',
  )
  // Every N-ctx plugin instance retains the same module-level coordinator; its first/last retain owns the one bridge subscription and poll timer.
  ctx.effect(() => gitCoordinator.attach(), 'dsh-chamber: Git worktree coordinator')

  const t = ctx.locale.bind(NS)

  // Per-workspace occupant (design 08 §3.1): the sidebar renders this seat once per
  // source ('' = source alert strip) and once per workspace group; the occurrence
  // context arrives through the slot-inject hook (factory owned by the sidebar).
  const workspaceInjected = (): SidebarWorkspaceGitInjected => ({ t })
  ctx.slots.inject(GIT_WORKSPACE_SLOT, () =>
    ctx.slots.register(
      {
        name: GIT_WORKSPACE_SLOT,
        id: 'workspace-git',
        label: () => t('title'),
        inject: workspaceInjected,
      },
      SidebarWorkspaceGitLine,
    ),
  )
}
