/**
 * Sidebar slot contract: the registrant-side props composition for the
 * layout-owned `sidebar` slot, plus the holes this shell declares. The shell
 * owns column geometry (fold state machine, brand row, New Session) and — as a
 * chamber patch — the multi-source session/workspace list in the browsing
 * region: every source's sessions render equal in one list, grouped by source
 * only, so the region is not the `sidebar.workspaces` registrant's anymore. The
 * hole stays declared (declaring is claiming) so ui-workspace's registration
 * cannot fail, but the shell never calls it. The foot is `sidebar.settings`
 * (ui-settings) followed by optional `sidebar.footer.action`.
 */
import type { ReactNode } from 'react'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime, SnapshotSelectorHook,
} from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: pulls ui-layout's SlotMap merge so PropsRuntime<'sidebar'> resolves.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: pulls ui-workspace's SlotMap merge for the session-row seats this
// shell now declares (patch 13) — the keys must exist in SlotMap to be declared.
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { MainPanelId, PanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { Translate } from '@deepseek-ai/dsh-client-locale/client'
import type { ContextMenuTarget, MenuPoint, UseContextMenu } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { DirectoryListingRow } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import type { ShortcutBridgeReady } from '../shortcut-bridge.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    'sidebar.panel.icon': {
      scope: 'root'
      props: SidebarPanelIconOwnerProps & { readonly id: string }
      children: { 'sidebar.panellist': { kind: 'list'; scope: 'root' } }
    }
    'sidebar.panel.trailing': {
      scope: 'root'
      props: SidebarPanelTrailingOwnerProps & { readonly id: string }
      children: { 'sidebar.panellist.trailing': { kind: 'list'; scope: 'root'; inline: true } }
    }
    /** Owner input of the upstream browse provider's DirectoryBrowserDialogProps. */
    'directory.browser.dialog': {
      scope: 'root'
      props: {
        readonly open: boolean
        readonly busy: boolean
        readonly listDirectory: (path?: string, signal?: AbortSignal) => Promise<DirectoryListingRow>
        readonly createDirectory?: (path: string, name: string) => Promise<string>
        readonly onOpen: (path: string) => void
        readonly onClose: () => void
      }
    }
  }
  interface SlotMap {
    /** Brand mark at the sidebar's top-left; the shell supplies the chamber wordmark fallback. */
    'sidebar.brand.mark': { kind: 'single'; scope: 'root'; owner: SidebarBrandMarkOwnerProps }
    /** Brand name beside the expanded mark; the shell supplies a generic text fallback. */
    'sidebar.brand.name': { kind: 'single'; scope: 'root'; owner: SidebarBrandNameOwnerProps }
    /** Source-scoped panel icons: each list id addresses the matching main panel
     *  key of THIS ctx's instance, so an entry belongs to the source that loaded
     *  its registrant. The shell owns the button, resolves its label from list
     *  metadata, then asks `ctx.layout.selectPanel(id)`; the wide column renders
     *  a compact action in the owning source's header, while the collapsed rail
     *  keeps the upstream global glyph row. */
    'sidebar.panellist': { kind: 'list'; scope: 'root'; owner: SidebarPanelIconOwnerProps }
    'sidebar.panellist.trailing': { kind: 'list'; scope: 'root'; inline: true; owner: SidebarPanelTrailingOwnerProps }
    'sidebar.panellist.actions': { kind: 'list'; scope: 'root'; owner: SidebarPanelActionsOwnerProps }
    /** The workspace/session browsing region: declared by this package's
     *  'sidebar' entry, so ui-workspace may register without error, but the
     *  chamber shell renders its own multi-source list and never calls the hole. */
    'sidebar.workspaces': {
      kind: 'single'; scope: 'root'
      /** Kept for wire compatibility with the official declaration (chamber renders no occupant). */
      owner: { wide: boolean; expandSidebar: () => void }
    }
    /**
     * Per-workspace Git occupant rendered inside every workspace group. The
     * sidebar stays git-type-free: it renders the hole once per workspace with
     * an opaque occurrence context (the workspace identity rides `hookContext`),
     * and the Git plugin occupies it with the branch/create/remove line; non-git
     * workspaces get an empty mount. The contextual hook factory lives in this
     * slot's `inject` — only slot injects bind factories with the occurrence
     * context; the factory stays git-agnostic.
     */
    'sidebar.workspace.git': {
      kind: 'single',
      scope: 'root',
      owner: SidebarWorkspaceGitOwnerProps,
      hookContext: SidebarWorkspaceGitContext,
      inject: {
        hooks: {
          workspaceGitContext: (
            _standard: object,
            context: SidebarWorkspaceGitContext,
          ) => () => SidebarWorkspaceGitContext,
        },
      },
    }
    /** The settings seat at the sidebar foot: ui-settings registers its trigger
     *  row + modal panel; the sidebar passes only its column state. */
    'sidebar.settings': { kind: 'single'; scope: 'root'; owner: SidebarSettingsOwnerProps }
    /** Optional actions beside Settings at the foot; each receives only the
     *  column state. */
    'sidebar.footer.action': { kind: 'list'; scope: 'root'; owner: SidebarFooterActionOwnerProps }
    /**
     * HOC layer around the New-session row's content (upstream rc.3). The shell
     * passes its Tooltip + button as `children`; an occupant returns them,
     * possibly wrapped, together with its own controls, so the row is decorated
     * without adding a wrapper box. Occupants nest around the content instead of
     * rendering beside it: one that adds nothing must return `children`, and
     * with no occupant the content renders unchanged. The renderer inserts its
     * `display: contents` `[data-slot]` anchor between the row and the content,
     * so the row's flex children are the buttons themselves.
     * Declared by this package's 'sidebar' entry; lowest `order` is outermost.
     */
    'sidebar.session.action': { kind: 'hoc'; scope: 'root'; owner: SidebarSessionActionOwnerProps }
  }
}

/**
 * The occurrence identity of one `sidebar.workspace.git` mount. It rides the
 * slot's `hookContext` because only the shell knows which row it is rendering:
 *
 * - source scope: `workspaceId === ''` (the source-level alert strip);
 * - a host workspace row: the row's own id (the occupant renders only the MAIN
 *   checkout's create-worktree entry; a registered worktree renders nothing);
 * - a DERIVED checkout row (design 08/11 §4): `workspaceId` stays the SOURCE
 *   main workspace id (the only host workspace its sessions belong to) and
 *   `checkout` carries the display identity the occupant renders and acts on
 *   (new session inside the worktree, delete, copy path). `repoKey` stays the
 *   repository identity, unchanged from the workspace-row form.
 */
export interface SidebarWorkspaceGitContext {
  sourceId: string
  workspaceId: string
  repoKey?: string
  /** Present only for a derived checkout row (never for a host workspace). */
  checkout?: { path: string; branch: string; title: string }
}

export interface SidebarBrandMarkOwnerProps {
  /** Requested square edge in pixels. */
  size: number
}

export interface SidebarBrandNameOwnerProps {
  /** Marker field: the occupant owns its own content and width. */
  children?: never
}

export interface SidebarPanelIconOwnerProps {
  size: number
  /** Whether this panel is selected in the main column. */
  active: boolean
}

export interface SidebarPanelTrailingOwnerProps {
  readonly wide: boolean
  readonly active: boolean
}

export interface SidebarPanelActionEntry {
  readonly id: string
  readonly label: string
  readonly pinned: boolean
  readonly active?: boolean
}

export interface SidebarPanelActionsOwnerProps {
  readonly entries: readonly SidebarPanelActionEntry[]
  readonly onOpen: (id: string) => void
  readonly onPinnedChange: (id: string, pinned: boolean) => void
  readonly onDismiss: () => void
}

/** Root-scope panel-selection selector hook (the framework-bound `usePanelInfo`
 *  seat): a row subscribes only to its own active state. */
export type PanelSelectorHook = SnapshotSelectorHook<PanelInfo>

/** Serializable metadata for one active panel-list registration of THIS ctx. */
export interface SidebarPanelMetadata {
  /** List id and matching main panel key. */
  id: MainPanelId
  /** Ascending row order; ties retain registration order. */
  order: number
  /** Row title and accessible name: resolved label, or the id when omitted. */
  label: string
}

/** The effective-binding fields of one registered command this shell reads. */
export interface SidebarShortcutEntry {
  /** Registered command id; the shell reads the effective binding of every command it shows
   * a keycap for: sidebar.left.toggle, session.new, session.search, workspace.add,
   * session.rename, session.fork, session.archive. */
  readonly id: string
  /** Effective keycap sequence; empty when the command is unbound. */
  readonly keys: readonly string[]
  /** `aria-keyshortcuts` spelling of the effective binding; undefined when unbound. */
  readonly aria: string | undefined
}

/** Bound `useShortcuts` selector hook (the loose vendor inject face erases the hook's type). */
export type ShortcutsHook = <Selected>(selector: (rows: readonly SidebarShortcutEntry[]) => Selected) => Selected

/** Owner share of the settings seat: the column display state the trigger row renders against. */
export interface SidebarSettingsOwnerProps {
  /** Whether the sidebar renders wide content (false = 56px rail). */
  wide: boolean
}

/** Owner share of the per-workspace Git occupant: the workspace identity rides
 *  the slot's `hookContext`, so this carries only the column state. */
export interface SidebarWorkspaceGitOwnerProps {
  /** Whether the sidebar renders wide content; the occupant hides on the rail. */
  wide: boolean
}

export interface SidebarFooterActionOwnerProps {
  wide: boolean
}

/** Owner share of the New-session row's HOC layer. */
export interface SidebarSessionActionOwnerProps {
  /** Whether the sidebar renders wide content (false = 56px rail). */
  wide: boolean
}

/** Registrant-private injected share (via the register inject factory): the
 *  shell's own controls — New Session, column toggle, panel selection — plus
 *  the chamber instance id for the active-source highlight. */
export type SidebarRootInjected = {
  /** Start a New Session: with a workspace, reuse-or-create its blank session
   *  and open it; without one, inherit the current Session Workspace, then the
   *  recent Workspace, else clear into the pure New Session view. */
  startSession: (workspaceId?: WorkspaceId) => void
  /** Superseded by a new page navigation or navigation in this shell's layout. */
  beginSessionNavigation: () => AbortSignal
  /** Toggle the sidebar column through the layout service. */
  toggleSidebar: () => void
  /** Select the main panel addressed by a sidebar row (the keyed `main` entry
   *  of the owning ctx's layout). */
  selectPanel: (id: MainPanelId) => void
  setPinned: (id: string, pinned: boolean) => void
  closeRowMenu: () => void
  toggleRowMenu: (target: ContextMenuTarget, point: MenuPoint, opener: string) => void
  /** Private reactive sources bound to framework selector hooks. */
  hooks: {
    panels: HostObservable<readonly SidebarPanelMetadata[]>
    entryPins: HostObservable<readonly string[]>
    entryActions: HostObservable<boolean>
    rowMenuOpener: HostObservable<string | null>
    /** The page shortcut catalog (`ctx.shortcuts.catalog`): effective keycap/aria per registered command. */
    shortcuts: HostObservable<readonly SidebarShortcutEntry[]>
  }
  /** chamber: the immutable per-entry instance id this ctx's shell belongs to
   *  (installed by AppWebEntry.configureContext); the list highlights it. */
  chamberInstanceId?: string
  workspaceT: Translate
  /** Page shortcut bridge readiness (P1-4): false hides the matching keycap/aria
   *  while the button itself stays usable. */
  shortcutBridge?: HostObservable<ShortcutBridgeReady>
}

/** Full component props: layout owner state/actions, the declared holes' render
 *  shares, this package's injected callbacks and the locale seat. */
export type SidebarRootComponentProps =
  PropsRuntime<'sidebar'>
  & {
    useRemoteAccess: (action: 'session/create') => boolean
    useContextMenu: UseContextMenu
    /** Optional renderer build seam exposing this entry's real source providers. */
    chamberNavigationScope?: (children: ReactNode) => ReactNode
  }
  & PropsRenderSlots<
    | 'sidebar.brand.mark'
    | 'sidebar.brand.name'
    | 'sidebar.panellist.actions'
    | 'sidebar.workspaces'
    | 'sidebar.workspace.git'
    | 'sidebar.settings'
    | 'sidebar.footer.action'
    | 'sidebar.session.action'
    | 'sidebar.session.row.leading'
    | 'sidebar.session.row.trailing'
    | 'sidebar.session.row.hover'
  >
  & PropsRenderFactories & InjectFace<SidebarRootInjected> & PropsLocale<'sidebar'>
