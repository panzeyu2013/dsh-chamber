/**
 * The boot-graph entry ids the chamber page covers WITHOUT the host graph — the
 * dedupe set the per-instance host-graph merge filters against (dedupeCoveredRows).
 * Loading any of these again from the host graph would register the same plugin
 * twice on one cordis ctx (duplicate provide / slot), so they are skipped, never
 * loaded — mostly the client plugin packages the composite registers, plus the
 * page-own rows (ui-sidebar / ui-modules / ui-renderer / ui-layout) and the one
 * seed platform word that must be deduped (`@deepseek-ai/dsh-client-store`; the page
 * seed answers it, the composite registers no factory for it).
 *
 * The deliberate extra ids — covered but never loaded — are the skips: hmr /
 * directory-picker-native / client-ui-react (alpha.4: the composite's own boot row
 * PROVIDES React, so the host row must never load; see the id's comment) plus the
 * adaptive directory-picker host row (the composition root owns the per-source routing,
 * so the host row's page-global-based routing must never mount). They are page-own rows
 * the composite replaces plus host rows the shell drops on purpose; each carries its own
 * reason below,
 * and design 09 §3.5 有意跳过名单 owns their re-review. (settings-account left that
 * list in alpha.3: covered DEFERRED row, desktop overlay gated off by the
 * build-time vendor patch — design 09 §3.5 ③.)
 *
 * Maintenance: a plugin import added to chamber-entry.ts must append its package
 * name here in the same batch (missing ids fail LOUD at boot; extra ids are
 * harmless). Lockstep with chamber-entry.ts COVERED_FACTORIES: every factory id
 * must be covered here. Own module so shell.ts can import it without pulling
 * chamber-entry.ts's module-table handoff into the main chunk.
 */

/**
 * The shell seed's platform words (`packages/dsh-client-web/src/platform.ts`
 * SEEDED_PLATFORM_MODULES): the module system registers them at CREATION, before any
 * bundle executes. The composite must NEVER factory-register one — a second registration
 * is boot-fatal — and the unsatisfiable-external predicate treats them as answered.
 * Pinned against the seed source by test; the local copy keeps the renderer's pure
 * modules importable under plain node.
 */
export const SEED_PLATFORM_IDS: readonly string[] = [
  '@deepseek-ai/cordis',
  'cordis',
  'zod',
  '@deepseek-ai/dsh-client-store',
]

/**
 * The ids the chamber composite PROVIDES from its `immediately` boot row
 * (`packages/renderer/src/react-provides.ts`, locked against the vendored `ui-react`
 * package's `provides` map and dsh-client-web's PROVIDED_PLATFORM_MODULES). The module
 * system answers them once per page; a host-graph bundle requiring one is satisfied by
 * this page's single identity, and the host `ui-react` row stays covered/skipped.
 */
export const PROVIDED_PLATFORM_IDS: readonly string[] = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@tanstack/react-virtual',
]

export const CHAMBER_COVERED_IDS: readonly string[] = [
  // chamber composite registration (chamber-entry.ts import list)
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-typert-registry',
  '@deepseek-ai/dsh-api-gateway',
  // alpha.3: required by ui-session/ui-workspace (remoteAccess inject); first-screen.
  '@deepseek-ai/dsh-api-remote-access',
  // 0.2.2: required by ui-chat/ui-attachment (fileDrag inject); first-screen.
  '@deepseek-ai/dsh-client-ui-file-drag',
  // 0.2.2-alpha.3: the context-menu hub. It provides the useContextMenu root standard
  // prop that the covered ui-chat/ui-deliverables read at render, and the contextMenus
  // service ui-workspace/ui-sidebar-right/ui-open-in-app inject. Covered first-screen for
  // the same reason as shortcuts/file-drag: an uncovered provider leaves covered families
  // PENDING (or throws at render) on a degraded or older host graph while boot reports success.
  '@deepseek-ai/dsh-client-ui-context-menu',
  '@deepseek-ai/dsh-api-remotes',
  // provider group: the platform store word (seed-answered; listed here only so a host
  // that ever serves it as a graph row never double-mounts the store engine), the two
  // api controllers (ctx.sessions / ctx.workspaces), and the three conversation
  // families the web roster carries.
  '@deepseek-ai/dsh-client-store',
  // 0.2.3-alpha.4 (M05-B′): the page's five framework module ids (React, React DOM,
  // jsx-runtime, TanStack Virtual) are PROVIDED by the chamber composite's own
  // `immediately` boot row (react-provides.ts, see PROVIDED_PLATFORM_IDS above), exactly
  // as upstream provides them from its `ui-react` row. The host graph still emits that
  // row on every alpha.4 instance; letting it load would make a SECOND provider register
  // the same ids, which ClientModuleSystem rejects (`already provides that id`) and takes
  // the whole page down. Covered skip: no factory, never loaded — the composite's row is
  // the one provider. (A future pin that stops emitting the row may drop this id.)
  '@deepseek-ai/dsh-client-ui-react',
  // alpha.3: ui-slots / ui-primitives / ui-dockkit are `immediately` dynamic client
  // packages (each carries `dsh.client`). The composite answers all three client faces
  // through covered factories, so the host rows are deduped here; nothing is seeded.
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
  // alpha.3: ui-responsive provides `uiResponsive` (root standard props useMediaQuery /
  // useMobile). ui-conversation / ui-model-selection / ui-agent-preset / ui-settings-account
  // hard-inject it, so it must be a first-screen covered factory: on a host graph without
  // that row (alpha.2 remote instances) those families would otherwise stay PENDING.
  '@deepseek-ai/dsh-client-ui-responsive',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-workspace-controller',
  '@deepseek-ai/dsh-client-locale',
  // The official ui-layout/ui-workspace inject faces name `shortcuts`, whose
  // ONLY provider is @deepseek-ai/dsh-client-shortcuts (inject: ['locale']).
  // Uncovered it was a second reverse dependency on a host-graph row: a degraded
  // or failed graph channel left the layout/workspace fibers PENDING and the
  // whole shell unregistered while boot still reported success; the covered
  // locale already satisfies its inject face, so the provider is first-screen now.
  '@deepseek-ai/dsh-client-shortcuts',
  '@deepseek-ai/dsh-client-ui-theme',
  '@dsh-chamber/dsh-chamber-client-ui-layout',
  '@dsh-chamber/dsh-chamber-client-ui-sidebar',
  '@dsh-chamber/dsh-chamber-client-ui-git',
  '@dsh-chamber/dsh-chamber-client-ui-open-in',
  // ui-settings stays FIRST-SCREEN (C4): locale/ui-theme root-inject its
  // configForms service; its section families + the chamber settings shell/connections
  // are deferred (ids stay covered).
  '@deepseek-ai/dsh-client-ui-settings',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-commands',
  '@deepseek-ai/dsh-client-input-trigger',
  '@deepseek-ai/dsh-client-ui-commands',
  '@deepseek-ai/dsh-client-ui-input-trigger',
  '@deepseek-ai/dsh-client-ui-jobs',
  '@deepseek-ai/dsh-client-ui-goal',
  '@deepseek-ai/dsh-client-ui-workspace',
  '@deepseek-ai/dsh-client-ui-model-selection',
  '@deepseek-ai/dsh-client-ui-message-feedback',
  '@deepseek-ai/dsh-client-ui-plan',
  '@deepseek-ai/dsh-client-ui-skill',
  '@deepseek-ai/dsh-client-ui-subagent',
  '@deepseek-ai/dsh-client-ui-tool',
  '@deepseek-ai/dsh-client-ui-trajectory',
  '@deepseek-ai/dsh-client-ui-user-questions',
  '@deepseek-ai/dsh-client-ui-agent-preset',
  '@deepseek-ai/dsh-client-ui-deliverables',
  '@deepseek-ai/dsh-client-ui-file-actions',
  // conversation families (first-screen static imports, chamber-entry.ts):
  '@deepseek-ai/dsh-client-ui-session',
  // alpha.1: the Session status table (running / pendingInteraction / completionUnread /
  // completionFailed) moved OUT of ui-session into its own package/service
  // (`uiSession:sessionStatus`); the covered conversation/workspace families + the chamber
  // sidebar inject it, so the composite must register the row first-screen (a host-graph
  // load would double-register the service, and a missing row leaves those fibers PENDING).
  '@deepseek-ai/dsh-client-ui-session-status',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-approval',
  // The background-upload client is composite-covered for two reasons: two
  // packages root-inject `fileUpload`, and its vendor bundle builds a same-origin
  // absolute upload URL that 404s under the N-ctx shell — only a composite-bundled
  // copy can carry the registered vendor patch.
  '@deepseek-ai/dsh-client-file-upload',
  // Directory picking (M06-B): the composite mounts the browse provider first-screen and
  // owns the per-source routing; its `directory.browser.web` Factory is the forward target
  // of the unified `directory.browser` entry, so the covered factory stays here.
  '@deepseek-ai/dsh-client-ui-directory-picker-browse',
  '@deepseek-ai/dsh-client-ui-permission-presets',
  // The session-log export client is composite-covered (deferred) for the same
  // reason as file-upload: its vendor bundle builds a same-origin absolute export
  // URL that 404s under the N-ctx shell.
  '@deepseek-ai/dsh-session-log-export',
  // chamber skips (covered, no factory, never loaded INTO the chamber shell from the
  // graph): page-own rows, rows the shell deliberately drops, and rows the composite
  // remounts from its own bundle (the adaptive directory picker). The `native`
  // directory-picker face can never win because the host's picker interaction is
  // pinned to `browse`.
  '@deepseek-ai/dsh-client-ui-directory-picker-native',
  // 0.2.3-alpha.4 (M06-B): the adaptive picker's host row. It is NOT mounted any more —
  // the composition root owns the routing per source (chamber-entry.ts +
  // directory-picker-routing.ts: unified `directory.browser` Factory + four hole
  // occupants from the vendored flow/outlet sources). The alpha.4 host graph still emits
  // this row; loading it would register a SECOND routing surface (duplicate slot
  // occupants / factory name) on the same page, so it stays a covered skip: no factory,
  // never loaded. Its browser half's page-global advertisement is intentionally unused.
  '@deepseek-ai/dsh-host-directory-picker-auto',
  // The official desktop account family is NOT skipped any more (alpha.3): the build-time
  // vendor patch gates its desktop-onboarding shell.overlay seat off (the overlay took
  // over #root and parked without desktop configForms), and chamber-entry loads the row
  // from the DEFERRED cluster, so the account settings section registers normally.
  '@deepseek-ai/dsh-client-ui-settings-account',
  // deferred families (registerDeferred dynamic imports): registered after the
  // boot settles — composite-owned namespaces all the same, so a host-graph row
  // would double-register the package on the same ctx.
  '@deepseek-ai/dsh-client-ui-attachment',
  '@deepseek-ai/dsh-client-ui-brand-official',
  '@deepseek-ai/dsh-client-ui-reference',
  // C4 settings cluster (registerDeferred): the official settings sections + the
  // chamber settings shell & connections register after settle; ui-settings itself
  // stays first-screen. Ids stay covered: loading any row again would
  // double-register once the deferred chunk registers it. The only observable
  // transient is the settings entry being absent for ≈1 chunk round-trip; until
  // it lands the panel shows the "starting that instance's frontend" state.
  '@deepseek-ai/dsh-client-ui-settings-general',
  '@deepseek-ai/dsh-client-ui-settings-models',
  // The upstream plugin-manager entry registers a permanent sidebar panel; the
  // chamber replacement mounts the same page as its own Settings section.
  '@deepseek-ai/dsh-client-ui-plugin-manager',
  '@dsh-chamber/dsh-chamber-client-ui-settings-plugin-manager',
  '@dsh-chamber/dsh-chamber-client-ui-settings-connections',
  '@dsh-chamber/dsh-chamber-client-ui-settings-bridge',
  // Remote Browser launcher (design 28): a deferred row. Its apply() registers a
  // sidebar-right tab type, the keyed body/title seats and a locale namespace on
  // local and every SSH source; an http source leaves no trace. Covered so the
  // host graph can never load a second copy.
  '@dsh-chamber/dsh-chamber-client-ui-browser',
  // page-own rows (see header comment)
  '@deepseek-ai/dsh-client-ui-sidebar',
  // The official layout registration the chamber ui-layout fork REPLACES: loading
  // it would register a second 'root' entry — rejected by the one-declarer rule.
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-modules',
  // The renderer install lives in this row (the boot mounts through the row's
  // ctx.uiRenderer), so a second entry would install a second slot renderer.
  // Page-own only, no factory: chamber-entry never imports it.
  '@deepseek-ai/dsh-client-ui-renderer',
  // The official HMR entry (0.2.3-alpha.1: an authenticated `pluginEvents/follow` Remote
  // stream; rc.3 and earlier: a document-relative `new EventSource('plugins/events')`).
  // Its client half drives the PAGE-LEVEL `modules.entries` reconciler, which cannot run
  // per instance under N-ctx (one page, one module system, one entries controller). The
  // chamber shell therefore mounts the same generated `pluginEvents` contribution and
  // follows the stream from EACH instance's ctx (hmr-events.ts + live-graph.ts), and this
  // client row stays skipped forever (page-own, no factory).
  '@deepseek-ai/dsh-client-hmr',
  // The official open-in client row is NOT skipped any more (D2): it loads from
  // the host graph so its file-level surfaces register — the right-sidebar
  // document actions (sidebar.right.tab.document.actions / .unpreviewable) and
  // the deliverables file actions (deliverables[.review].file.actions), whose
  // owner route (api/present.open / api/changes.open) the ui-deliverables covered
  // fork prefixes per entry (design 09 §3.6); the document seats carry only an
  // absolutePath and stay on their own per-instance source, not on open-in's host
  // half. Its directory entries — the header one (id open-in-app at
  // conversation.session.header.utilities) and the Files-tab one (same id at
  // sidebar.right.tab.files.actions, owner {absolutePath}) — read the
  // document-relative open-in-app/* routes, which resolve to the control-plane
  // origin this composite page is served from (only host-graph bundle urls get
  // the per-instance prefix — host-graph.ts toExtraRows; the control plane answers
  // the catalog request with 404, which the controller treats as an empty app list), and the official HOST half is disabled by the per-spawn overlay
  // while dsh-chamber-seed-open-in is seeded — so both directory entries render null
  // here. The effective directory-open entry is
  // @dsh-chamber/dsh-chamber-client-ui-open-in (id open-in) in BOTH slots (header
  // order -10 beside the vendor Session log; the Files-tab actions hole at the
  // default order the official occupant uses); the ids differ, so list entries coexist, and
  // if the official entries ever become live the shell shows two directory entries —
  // the residual risk registered in design 20 §7.2 and the checklist §4.6 row.
]

/**
 * The first-screen families the chamber composite statically imports and
 * registers a module-table factory for (chamber-entry.ts COVERED_FACTORIES).
 * This leaf list is the TESTABLE contract behind the map (chamber-entry cannot
 * be imported by the node test runner):
 *
 *   every id here ∈ CHAMBER_COVERED_IDS (else the composite's own factory
 *   registration collides with the host-graph row's bundle — double register);
 *   chamber-entry asserts the map matches this list EXACTLY at execution.
 *
 * Maintenance: one first-screen family = one import + one map row + one id here
 * + one id in CHAMBER_COVERED_IDS, in the same batch.
 */
export const CHAMBER_COVERED_FACTORY_IDS: readonly string[] = [
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-typert-registry',
  '@deepseek-ai/dsh-api-gateway',
  // alpha.3: required by ui-session/ui-workspace (remoteAccess inject); first-screen.
  '@deepseek-ai/dsh-api-remote-access',
  // 0.2.2: required by ui-chat/ui-attachment (fileDrag inject); first-screen.
  '@deepseek-ai/dsh-client-ui-file-drag',
  // 0.2.2-alpha.3: the context-menu hub. It provides the useContextMenu root standard
  // prop that the covered ui-chat/ui-deliverables read at render, and the contextMenus
  // service ui-workspace/ui-sidebar-right/ui-open-in-app inject. Covered first-screen for
  // the same reason as shortcuts/file-drag: an uncovered provider leaves covered families
  // PENDING (or throws at render) on a degraded or older host graph while boot reports success.
  '@deepseek-ai/dsh-client-ui-context-menu',
  '@deepseek-ai/dsh-api-remotes',
  // provider group: the controllers and conversation families are first-screen plugins.
  // The store word is seed-answered (PLATFORM_MODULES) and must NEVER be a factory here:
  // the seed registers it before any bundle executes and a second registration is
  // boot-fatal. C3: ui-primitives joins here — a platform word the seed dropped
  // (factory only).
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  // the docking-kit word answered by the composite factory.
  '@deepseek-ai/dsh-client-ui-dockkit',
  // service provider `uiResponsive` (mounted in chamber-entry.ts, not only a factory).
  '@deepseek-ai/dsh-client-ui-responsive',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-workspace-controller',
  '@deepseek-ai/dsh-client-locale',
  // The official ui-layout/ui-workspace inject faces name `shortcuts`, whose
  // ONLY provider is @deepseek-ai/dsh-client-shortcuts (inject: ['locale']).
  // Uncovered it was a second reverse dependency on a host-graph row: a degraded
  // or failed graph channel left the layout/workspace fibers PENDING and the
  // whole shell unregistered while boot still reported success; the covered
  // locale already satisfies its inject face, so the provider is first-screen now.
  '@deepseek-ai/dsh-client-shortcuts',
  '@deepseek-ai/dsh-client-ui-theme',
  '@dsh-chamber/dsh-chamber-client-ui-layout',
  '@dsh-chamber/dsh-chamber-client-ui-sidebar',
  '@dsh-chamber/dsh-chamber-client-ui-git',
  '@dsh-chamber/dsh-chamber-client-ui-open-in',
  // ui-settings stays FIRST-SCREEN (C4 — locale/ui-theme root-inject its
  // configForms service); the deferred settings sections + chamber settings shell/
  // connections have NO static factory (see CHAMBER_COVERED_IDS).
  '@deepseek-ai/dsh-client-ui-settings',
  '@deepseek-ai/dsh-client-ui-conversation',
  // The commands contract, trigger service and both UI plugins are needed
  // before the model picker can bind to commandUi.
  '@deepseek-ai/dsh-client-commands',
  '@deepseek-ai/dsh-client-input-trigger',
  '@deepseek-ai/dsh-client-ui-commands',
  '@deepseek-ai/dsh-client-ui-input-trigger',
  '@deepseek-ai/dsh-client-ui-workspace',
  '@deepseek-ai/dsh-client-ui-model-selection',
  // conversation families (first-screen: factories must be registered before any
  // loader entry materializes).
  '@deepseek-ai/dsh-client-ui-session',
  // alpha.1: the extracted Session status table, covered first-screen with its factory
  // (the chamber sidebar's status producer and the covered conversation families consume
  // `uiSession:sessionStatus`; see CHAMBER_COVERED_IDS).
  '@deepseek-ai/dsh-client-ui-session-status',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-approval',
  '@deepseek-ai/dsh-client-file-upload',
  '@deepseek-ai/dsh-client-ui-directory-picker-browse',
]
