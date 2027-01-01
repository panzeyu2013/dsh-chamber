// Upstream surfaces loaded by the renderer's composite, with the part this package consumes.
declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  import type { HTMLAttributes } from 'react'
  import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

  export interface ContextMenuTargetMap {}
  export type ContextMenuTarget = {
    [Kind in keyof ContextMenuTargetMap]: { readonly kind: Kind; readonly value: ContextMenuTargetMap[Kind] }
  }[keyof ContextMenuTargetMap]

  export interface MenuAction {
    readonly id: string
    readonly label: string
    readonly icon?: { readonly key: string }
    readonly commandId?: string
    readonly disabled?: boolean
    readonly danger?: boolean
    readonly separatorBefore?: boolean
    readonly afterContent?: boolean
    readonly run?: () => void | Promise<void>
  }

  type TriggerProps = Pick<HTMLAttributes<HTMLElement>, 'onContextMenu' | 'onKeyDown' | 'tabIndex'>
  export type UseContextMenu = () => {
    getTriggerProps(target: ContextMenuTarget | undefined, handlers?: TriggerProps, opener?: string): TriggerProps
  }

  export interface MenuPoint {
    readonly x: number
    readonly y: number
  }

  export interface ContextMenus {
    readonly active: HostObservable<ContextMenuTarget | null>
    readonly opener: HostObservable<string | null>
    readonly registeredKinds: HostObservable<readonly (keyof ContextMenuTargetMap)[]>
    register<Kind extends keyof ContextMenuTargetMap>(contribution: {
      id: string; target: Kind; order: number
      observe?(target: ContextMenuTargetMap[Kind]): readonly Pick<HostObservable<unknown>, 'subscribe'>[]
      resolve(target: ContextMenuTargetMap[Kind]): readonly MenuAction[]
    }): () => void
    open(target: ContextMenuTarget, point: MenuPoint, options?: { readonly opener: string }): void
    close(): void
  }
}

declare module '@deepseek-ai/dsh-client-ui-workspace/src/client/session-actions/RenameSession.tsx' {
  import type { ReactNode } from 'react'
  import type { Translate } from '@deepseek-ai/dsh-client-locale/client'

  export interface SessionRenameTarget { sessionId: string; currentTitle: string }
  export function SessionRenameDialog(props: {
    useRenameRequest: <T>(select: (value: SessionRenameTarget | null) => T) => T
    settleSessionRename: () => void
    renameSession: (sessionId: string, title: string) => Promise<void>
    t: Translate
  }): ReactNode
}

declare module '@deepseek-ai/dsh-client-ui-workspace/src/client/InstallationDirectoryDialog.tsx' {
  import type { ReactElement } from 'react'
  import type { Translate } from '@deepseek-ai/dsh-client-locale/client'

  export function InstallationDirectoryDialog(props: {
    t: Translate
    title: string
    chooseAgain: boolean
    flowAvailable: boolean
    onProceed: () => void
    onChooseAgain: () => void
    onDecline: () => void
  }): ReactElement
}

declare module '@deepseek-ai/dsh-client-ui-workspace/src/client/tree.ts' {
  interface SearchSummary {
    readonly id: string
    readonly title: string
    readonly updatedAt: number
    readonly retainedBy: { readonly mainView?: number }
    readonly blank: boolean
  }
  interface SidebarIndex { readonly visible: ReadonlySet<string> }
  export function sessionSearchIndex(
    list: { ids: readonly string[]; byId: Readonly<Record<string, SearchSummary>> },
    workspaces: readonly { title: string; sessionIds: readonly string[] }[],
    archived: readonly string[],
    filter: 'default' | 'show' | 'only',
    deletingSessionIds: readonly string[],
    previous?: SidebarIndex,
  ): SidebarIndex
  export function matchSessionMetadata(index: SidebarIndex, query: string): {
    literal: readonly SearchSummary[]
    partial: readonly SearchSummary[]
    fuzzy: readonly SearchSummary[]
  } | undefined
}
