/**
 * Per-source directory-picker routing (0.2.3-alpha.4 M06-B, design 09 §3.5).
 *
 * Upstream alpha.4 split the capability into: two provider packages that register only
 * their Component Factory (`directory.browser.web` / `directory.browser.native`), a
 * Host-side resolver that advertises the chosen backend through a PAGE global, and an
 * adaptive browser row that reads that global and fills ui-workspace's four
 * directory-flow holes. A page global expresses a per-PAGE fact, but the backend is a
 * per-SOURCE fact (one page hosts N-ctx shells) — so the chamber composition root owns
 * the routing here instead: one unified Factory + four hole occupants per instance ctx,
 * with the surface resolved from THAT instance's own boot facts.
 *
 * The implementation is the vendored component source, never a copy (upstream
 * `flow.tsx` / `outlet.tsx` imported through the `src/client/*` source face by
 * chamber-entry.ts); this module owns only the registrations and the surface decision.
 */

/** Unified Factory every directory-flow consumer renders (vendor contract). */
export const DIRECTORY_BROWSER_FACTORY = 'directory.browser'

/** The four ui-workspace directory-flow holes the routing occupies (vendor contract). */
export const DIRECTORY_FLOW_HOLE_IDS: readonly string[] = [
  'conversation.hero.workspace.directoryFlow',
  'sidebar.workspaces.directoryFlow',
  'workspace.picker.directoryFlow',
  'workspace.dialogs.directoryFlow',
]

/** Provider Factory a routing instance forwards each occurrence to. */
export type DirectoryPickerSurface = 'directory.browser.web' | 'directory.browser.native'

/** The transport mechanism of one chamber source (`ctx.chamberTransport`). */
export type ChamberSourceTransport = 'local' | 'ssh' | 'http'

/**
 * Resolve which picking surface ONE source uses from its own boot facts.
 *
 * `local` and `ssh` sources are hosts the chamber control plane spawned: every managed
 * spawn carries the `SSH_CONNECTION` launch marker (control-plane `spawn-dsh.ts`), and
 * upstream `directory-picker-auto` resolves that marker to `browse` — so the in-app
 * browse surface is the source-level truth for every chamber-managed host. An `http`
 * source is a dsh host chamber did not spawn; its resolved backend is unknown to the
 * page, and `browse` is the only surface that needs no host chooser capability (the
 * remote must serve `directoryPicker/list` / `createDirectory`). The unknown/absent
 * transport follows the same documented boundary.
 * @param transport - this instance's transport word from the per-entry boot context.
 * @returns the provider Factory the unified `directory.browser` entry forwards to.
 */
export function resolveDirectoryPickerSurface(transport: ChamberSourceTransport | undefined): DirectoryPickerSurface {
  switch (transport) {
    case 'local':
    case 'ssh':
      // chamber-managed spawn: the SSH_CONNECTION pin makes upstream resolve browse.
      return 'directory.browser.web'
    case 'http':
      // Known boundary: not a chamber spawn, backend unknown — browse is the capability-
      // free fallback (a host that resolved native refuses the listing primitives).
      return 'directory.browser.web'
    default:
      return 'directory.browser.web'
  }
}

/**
 * The slots face the routing uses. Structural so this leaf stays importable by the node
 * test runner (no cordis runtime import); chamber-entry's Context satisfies it.
 */
export interface DirectoryPickerRoutingContext {
  readonly slots: {
    registerFactory(options: object, component: unknown): unknown
    inject(slot: string, callback: () => unknown): unknown
    register(options: object, component: unknown): unknown
  }
}

/** The vendored component handles the composition root passes in. */
export interface DirectoryPickerRoutingComponents {
  /** Vendored `DirectoryFlow` (unified renderless router). */
  readonly flow: unknown
  /** Vendored `DirectoryFlowOutlet` (one hole occupant). */
  readonly outlet: unknown
}

/**
 * Register ONE instance's directory-picker routing: the unified `directory.browser`
 * Factory and one occupant in each ui-workspace directory-flow hole. The registrations
 * are owned by the calling fiber (chamber-entry's per-instance apply), so N-ctx shells
 * each own their own routing surface and teardown removes exactly their own.
 * @param ctx - the per-instance client root context (slots registry required).
 * @param surface - provider Factory this instance forwards to.
 * @param components - vendored router/outlet component handles.
 */
export function registerDirectoryPickerRouting(
  ctx: DirectoryPickerRoutingContext,
  surface: DirectoryPickerSurface,
  components: DirectoryPickerRoutingComponents,
): void {
  ctx.slots.registerFactory(
    {
      name: DIRECTORY_BROWSER_FACTORY,
      scope: 'root',
      inject: () => ({ surface }),
    },
    components.flow,
  )
  // A hole declaration arrives after the declaring ui-workspace/ui-conversation family
  // applies; `slots.inject` waits for the actual declaration and re-runs after a
  // redeclaration, exactly like the upstream adaptive row does.
  for (const hole of DIRECTORY_FLOW_HOLE_IDS) {
    ctx.slots.inject(hole, () => ctx.slots.register({ name: hole }, components.outlet))
  }
}

/**
 * Which routing registrations are missing at a settled boot: hole ids with no live
 * occupant. The unified Factory is validated synchronously at registration (a duplicate
 * or invalid name throws), so the post-settle probe only needs the hole ledger.
 * @param ctx - the per-instance context whose slot ledger is read.
 * @returns the hole ids with zero occupants, in declaration order.
 */
export function missingDirectoryPickerHoles(ctx: {
  readonly slots: { entries(slot: string): readonly unknown[] }
}): string[] {
  return DIRECTORY_FLOW_HOLE_IDS.filter(hole => ctx.slots.entries(hole).length === 0)
}
