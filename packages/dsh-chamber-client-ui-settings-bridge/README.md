# @dsh-chamber/dsh-chamber-client-ui-settings-bridge

English | [中文](./README.zh.md)

Chamber's self-built **settings shell** plugin: it registers the 设置 / Settings
shell into the `sidebar.settings` slot at the RESERVED shadow priority (`-1000`, shared face
`settings-shell.ts`), so the official SettingsRoot is shadowed — never
conflicted: the official entry stays on the ledger and its `settings.*` children
declarations remain valid. The chamber sidebar watches the seat's cell winner and
reports (console) any registrant that goes below the reserved range.

## Complete bridge

The panel renders the **selected source's own settings surface** — the
`settings.section` ledger of that source's own boot cordis context, with the
standard seats that context's own renderer bound (`settings-source-face.ts`).
Nothing is mounted twice and no service is stubbed, so a third-party plugin that
is active in that instance's own frontend is active here too, with its real
`remote` (WS event stream), live settings invalidation, and that ctx's complete
root standard kit (`useSessions` / `useWorkspaces` / `useTheme` /
`useDocumentPortal` … whatever it provides) — never a curated subset.

Two halves make a source renderable, published per instance:

- the bridge plugin's `apply` (one per instance boot ctx) publishes the ctx's
  `slots` registry, `locale` face and authoritative `chamberSourceFingerprint`;
- that instance's settings shell component — the `sidebar.settings` occupant,
  hence the one chamber entry the renderer hands the complete standard kit to —
  publishes those seats. The published compartment IS the complete kit (every root
  `provideRoot` contribution of that ctx: props forwarded verbatim, hooks bound as
  `use<Name>`), minus the shell's own registration/owner/capability names — a
  hand-picked subset would drop official seats (e.g. `useDocumentPortal`) and make
  those consumers throw (`standard-seats.ts`). The one hand-maintained list is the
  shell's own framework capability names; an upstream entry-kit capability rename or
  addition must update it (upgrade-time check, design §5 known limits).

The panel only renders a face whose `sourceFingerprint` matches the roster's
current incarnation for that source id. While the panel is open it asks the App
layer to keep that source's shell MOUNTED (`chamberBridge.setSettingsTarget`:
mount off-screen if needed — never switching the active view — and exclude it
from retention reclaim); closing the panel releases both guarantees.

## Behavior

- A server dropdown over the selected instance; the options column renders that
  instance's own sections exactly as its own frontend does (icon + label; the
  ledger's `registrant` stamp is diagnostics-only upstream and is not rendered).
  A gateway
  source's own ledger additionally carries the
  per-server "dsh runtime" section, which this package registers on that
  instance's ctx (design 18 §3.6/§9.3, proxying `/chamber/runtime` — version
  select/apply/rollback/restart); it is derived from projected capability facts
  and reported (never thrown) when a projection is malformed.
- A source that is not mounted yet shows the "starting this instance's
  frontend" intermediate state; an unreachable source shows the existing
  unavailable placeholder plus the connections route, and triggers no mount.
- Fixed chamber-global **Connections** and **Desktop** nav entries: the
  connections page renders the settings-connections section from the chamber
  packages; the desktop page renders chamber-global runtime settings (design
  14 D7/15 — quit confirmation / launch at login / keep awake + the design 11
  update status). The OFFICIAL section is the one named 通用设置/General; the
  chamber-global desktop-client page and its nav cell are named
  `客户端` / `Desktop` (one dictionary key serves both).
- The shell also coordinates its OWN boot ctx's `settings.onboarding` stage
  (upstream SettingsRoot parity): the first ordered, not-yet-completed step
  mounts while that ctx's current session is blank or absent, and the step's own
  component (registered in that ctx) owns its readiness gate, its ctx reads and
  its dialog chrome — the shell paints none of it. The stage is per-ctx on
  purpose: it is driven by the ctx's own sessions seat (`props.useSessions`) and
  its own ledger, never by the panel's selected source (two mounted shells
  selecting the same source would otherwise mount the same step twice), and it
  is gated on the chamber's App-published active-view fact — several instance
  shells are mounted at once, and a first-run dialog is document-global. That gate
  covers MOUNTING only: the completed set resets on the sessions fact ALONE
  (a plain view switch never wipes a step the user finished or explicitly
  deferred). Registered residual: the set is
  component-local, so a shell REMOUNT still starts the run over; closing that
  needs per-instance state that survives the mount.
- Every bridged outlet renders inside the official `[data-slot="<key>"]` anchor
  (`display: contents`; the wrapper rides the outlet, not the dispatch outcome),
  and every WINNING list row inside the official `[data-slot-item=""]` row
  anchor, carrying the registering module as `data-plugin` (a dry cell keeps the
  addressable crash face instead of an item anchor); the outlet / row / crash TAG
  follows the official span-vs-div choice for inline slots (`spec.inline`, or a
  parent's declared inline mode) — so official
  stylesheets that address a slot's children (General's trailing-separator rule
  AND its empty-group hide rule, both keyed on the item anchor, in
  `ui-settings-general/GeneralSection.module.css`) match inside this panel
  exactly as they do in the instance's own frontend. A cell whose registrations
  all abdicated keeps its addressable crash face
  (`<div data-plugin="" data-slot-error="<key>">`) instead of collapsing into the
  owner's fallback. The outlet dispatches root-scope LIST / KEYED / SINGLE slots;
  chain / hoc child slots fail loud when used, and slot-level `inject` / `hookContext`
  faces are not mirrored (registered limitations in
  `docs/design/control-plane/05-connection-manager.md` §5).
- Entry kits carry the official `renderFactorySlot` capability. The one settings-page
  Factory this bridge renders — `settings.section.view`, which the official
  plugins page uses to show a plugin's settings page inside its row/bundle detail — is
  rendered through the same outlet with the Factory's own contract (owner props
  `{ close }`, `only` = the requested section id) inside the official
  `[data-slot-factory]` occurrence anchor and its `[data-factory-error]` crash face.
  Chat Import uses `workspace.picker`. The selected source renders the picker and
  its nested directory browser into the dialog through a React portal. The
  shell displaying Settings never resolves the other source’s factory.
  Every other Factory name — including a registered Factory this bridge cannot resolve,
  whose real component is therefore not rendered — follows upstream's missing-definition
  behavior (caller `options.fallback ?? null`, one warning per name): arbitrary Factory
  definitions live only on the renderer-private host face, not on the slot registry's
  published read API, so a cross-source bridge cannot resolve them (registered limitation —
  see `docs/design/control-plane/05-connection-manager.md` §5). Chain / session-scoped child
  capabilities are supplied only when the child declaration asks for them and fail loud
  when used, never as an opaque `undefined` TypeError.
- Controls and shared symbols come from upstream: the toggle is `ui-primitives`'
  `Switch` (36×20, required accessible name; a disclosure row's
  `aria-expanded`/`aria-controls` are written by this package onto the primitive's
  OWN `role="switch"` node — `src/client/disclosure-attrs.ts` — because the
  primitive exposes no attribute pass-through and a role-less wrapper cannot carry
  `aria-expanded` at all), every action capsule and every
  confirmation dialog is `ui-primitives` (`Button`, and the `Modal` the dsh
  runtime section confirms through — title + description + outline Cancel +
  error-toned confirm, with an aria-live pending row while the action runs), the
  nav projection resolves labels with upstream's exported `resolveSlotLabel`,
  and the outlet binds hooks with the renderer's exported `observableHook`.
  The More menu opens Settings in both sidebar widths. Local and connected SSH or HTTPS instances use the upstream account menu. Verify the target and confirm trust before signing in remotely. The remote host keeps the authorization, and other people using that instance may be able to use it. Gateways must support remote sign-in and require authentication. After sign-in the launcher shows the instance’s avatar. Offline instances, plain HTTP connections and unavailable account plugins show only Settings. Reopening Settings selects the current instance. Closing the panel returns focus to the menu button. The panel has 32px corners and each section renders its own heading once. The multi-source view adds a server subtitle and an empty-ledger placeholder.
- The「dsh 运行时」section confirms every destructive action — the restart on both
  shapes and all seven gateway mutations — through ONE in-app dialog
  (`RuntimeConfirmDialog` over the official `Modal`, driven by the pure
  `confirm-machine.ts` machine: arming runs nothing, a cancel performs nothing,
  and an accept launches exactly one runner — after re-validating the armed
  request against the LIVE facts, so a request whose gates closed while the dialog
  was open is dropped and reported instead of reaching the wire; the gateway-legged
  actions also carry a 12-minute wall-clock ceiling, the 11-minute status-poll
  budget plus a one-minute margin, since a pending dialog deliberately ignores
  cancel/Escape/mask). A native confirm on the desktop shape and
  `window.confirm` on the gateway shape cannot ride the panel's
  `--dsw-alias-*` vocabulary or its multi-shell document, and the gateway shape
  has no native dialog at all. Which layer
  confirms an action is otherwise unchanged — the local apply-now transaction is
  still confirmed inside the local runtime surface, so the panel never
  double-asks.
- Config facts stay on the target host: no chamber-side persistence, no new
  control-plane API.


## Shared gateway-runtime split (design 21 §5.2)

- The pure gateway dsh-runtime core (status parse/fetch, action gates, error
  classification, restart-readiness poll) lives in the client-core kernel
 (`@dsh-chamber/dsh-chamber-client-core`;
 `packages/dsh-chamber-client-core/src/gateway-runtime*.ts`, reached through
 the core `.` face); this package imports it back for its
  gateway dsh-runtime section and typechecks it against the REAL client-core source through the
 node_modules workspace link + the client-core package exports; no handwritten
 ambient mirror (`src/ambient/chamber-bridge.d.ts`) exists.
- Only the settings-bridge-local view mapping stays here:
  `remoteRuntimeStatusView` / `RemoteRuntimeStatusView` (SettingsBridgeKey
  coupling) in `src/client/gateway-runtime-api.ts`.
## Keyed slots & containment

- The bridge outlet supports root+keyed slots (`settings.plugin.item`,
  entryKey dispatch + fallback, mirroring the official scoped-slots contract).
- Every outlet this shell renders (the local-only `settings.action`, the
  selected-instance `settings.section` content outlet, and this ctx's own
  `settings.onboarding`) is contained by
  `<BridgeEntryBoundary containAll>` — the source's own plugin content never
  abdicates wholesale to the official SettingsRoot (bridge-owned assembly errors
  still fail loud).

## i18n

Owns the `dsh-chamber.settings.bridge` dictionary namespace (zh key source;
`src/locales.ts`); binds the `dsh-chamber.settings.connections` namespace for
the embedded connections section.
