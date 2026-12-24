# @dsh-chamber/dsh-chamber-client-ui-sidebar

English | [中文](./README.zh.md)

Chamber's self-built sidebar plugin (design 05 §2): a copy of the official
ui-sidebar shell whose `sidebar.workspaces` region is replaced by the chamber
multi-source session/workspace list, registered into the `sidebar` slot in
place of the official ui-sidebar (which stays untouched in
`vendor/harness-packages`, never in the boot graph).

## alpha.2 extension holes (brand + source-scoped panels)

The shell declares and renders the three holes the alpha.2 official
`ui-sidebar` adds, so an upstream/third-party registration never dangles:

- `sidebar.brand.mark` / `sidebar.brand.name` — the top-left brand row; the
  chamber wordmark stays the mark fallback and the name hole renders nothing
  when unoccupied (the rail renders the mark hole too).
- `sidebar.panellist` (list) — **source-scoped** main-panel entries.
  `src/client/panel-source.ts` mirrors THIS ctx's slot ledger into
  `{id, order, label}` metadata (label thunks resolved at read time,
  notifications fire only on change). The WIDE column renders each entry as a
  compact action in the header of the source that owns it — in the same
  hover-revealed action cluster as the view options and to their left, so a
  folded source keeps it — while the collapsed RAIL keeps the upstream global
  glyph row (`PanelRow`). Every mounted shell publishes its own snapshot to the
  page-level `panel-axis` singleton (client-core), so a NON-active source's
  header (this self-built list renders every source in one sidebar) renders that
  source's own entries too: real `{id, order, label}` for a mounted source (each
  source header subscribes per source, so a publish for an unrelated source bails
  out and the sidebar's row memo stays intact); a not-yet-mounted but CONNECTED
  source gets one chamber fallback clock shortcut for the pin's default
  `schedules` panel (label transcribed from upstream `schedule.manager.panel`).
  The owning source keeps
  the true slot rendering (`PanelHeaderEntry`: `renderSlot` glyph, selected
  state, `ctx.layout.selectPanel`); foreign entries are
  `ForeignPanelHeaderEntry` (same 20px box and tooltip, known-glyph fallback via
  `src/client/remote-panel-axis.tsx`, no selected state) and their click sends
  `chamberBridge.requestActivateSource` plus a one-shot `requestPanelSelect`
  intent that the target source's own shell executes on its own
  `ctx.layout.selectPanel` (pending across a boot, 15 s TTL measured from the
  click; the original instant survives shell handoffs). A source whose header is
  itself not activatable (managed down / transient) offers no foreign entry at
  all — the click's first step is that activation. Unknown panel ids draw
  nothing on a foreign header — a pin upgrade that adds a panellist registrant
  must extend the fallback glyph map (design 05 §2 / design 06 §4.7). Projection is pinned by `test/plugin-kernel/panel-source.test.ts`,
  placement by `panel-entry-placement.test.ts`, the cross-source axis by
  `foreign-panel-axis.test.ts`.

## Structure

- Source groups → workspace groups → session rows: every source (local + each
  registered remote instance) renders in ONE equal list, grouped by source
  only. Source header = label + connection-status badge (active source
  highlighted); remote sources carry a stable accent derived from the source
  id (hue hash), local keeps the default ink; identity rides the fold-glyph
  accent, the active left inset and the rail dots; the rail renders the source
  color dots as one named, operable button per source (see Interactions).
- Sessions outside every workspace trail in one synthetic ungrouped bucket at
  the source's end (sessions only, no workspace actions); blank rows surface
  only while they are the source's current session (rendered as "New Session")
  and that current is ACTUALLY projected — while this source has an open intent
  for a DIFFERENT session the projection gate withholds `current` altogether
  (`projectableCurrent`, 05 §2.2.1), so the blank session the runtime
  self-selects mid-boot stays out of the list. A blank row leaves when the
  selection changes and uses upstream row motion (06 §2.2). The navigation
  list excludes subagent-origin sessions (`packages/dsh-chamber-client-core/src/derive.ts`).
- A connected source whose snapshot failed shows the error text instead
  of the workspace list — never masquerading as "no workspaces". Disconnected
  sources render header + status icon only (dot/spinner, phase on
  hover/aria, no status text); all disconnected → empty hint. One deliberate
  exception: the owning source's `sidebar.panellist` entries stay in its
  header's action cluster while it is disconnected — the true registration
  exists iff its registrant registered it, independent of connection state
  (design 06 §4.7). A foreign source's published entries follow the same
  "registered is enough" rule (the page-level key exists only while its shell
  is mounted); the unmounted-source fallback clock is connected-gated (nothing
  to switch to otherwise).
- Live sessions carry a running dot (`sessions.list.running`), and a
  completed-but-unread session carries the **chamber brand-blue dot**
  (`.stateCompleted`, 6 px solid) — the same mark the pinned session-todo strip
  renders. It deliberately does NOT use the official `StateDot` `done` tone:
  that tone's `--dsw-alias-state-success-primary` is the very token of the
  source header's connection dot, so "session finished, unread" and "server
  connected" would paint the same green (06 §4.3); no relative time cell is
  rendered (06 §4.3 — `relativeTimeBucket` stays as a shared tool only). For
  the owning source, the transferred `sidebar.session.row.leading` seat renders
  the official active-Schedule occupant (ui-schedule's catalog-based
  SessionScheduleMark) before the title; chamber keeps no fallback schedule
  indicator — the pinned host does not project `schedule` into session
  projections (the fact lives in the Host task catalog). Rows of foreign
  sources and search-result rows therefore carry no schedule mark. State-dot
  priority and the current-session highlight (single-selection) are described
  under "Chamber third round (design 06)" below.
- Workspace groups fold via the header chevron. Their fold state persists in
  localStorage view prefs (`dsh-chamber.sidebar.v1`). The
  resting folder glyph carries the same state — open while expanded, closed
  while folded (upstream `ui-workspace` ProjectRowItem parity; the open side
  keeps the primitives' 1px-stroke `IconFolderOpenOutlineRegular`; design 08 §3.2).
- Source groups fold the same way (2026-09, design 06 §2.4): each source
  header's left slot holds a MONITOR glyph (self-drawn `IconMonitorOutline16`
  in `client/icons.tsx` — the primitives set has no server glyph, and the
  former folder glyph read as another workspace; folder = workspace,
  monitor = server user feedback) that swaps to the collapse
  chevron on hover — clicking collapses the source's browsing region
  (search capsule, source-scope git alert and list included; the owning
  source's panel-axis entries ride the header action cluster and stay —
  design 06 §4.7) WITHOUT touching
  any workspace's own conversation fold state (`sourceFolded`, separate from
  `folded`), so expanding restores every workspace with its sessions exactly
  as they were.
- Each workspace header's icon (folder, or the git-branch glyph of a derived
  worktree) carries its own deterministic accent (`workspaceAccentStyle` in
  `packages/dsh-chamber-client-core/src/derive.ts`): a golden-angle hue spread of the
  `(sourceId, family seed)` hash plus a per-workspace lightness jitter
  (56/61/66 %) at a SOFT palette (34 % saturation; 21 % for derived
  worktrees — user feedback softened the original 62/45 % jewel
  tones; the source accent matches at `hsl(hue 34% 61%)`) — no user
  customization, no persistence, selection-independent
  (the current-session row keeps its own official selected tint). Worktrees
  and their repository's MAIN checkout share the family hue (seed = the
  `repoKey`; `mainWorkspaceId` only falls back for a repoKey-less flag — the
  family survives an unregistered or renamed main) at a muted saturation;
  the ungrouped bucket gets no accent (default ink).

## Interactions

- Session row click → `chamberBridge.requestOpenSession(sourceId, sessionId)`;
  the App layer switches to that source's shell and opens the session.
- Row actions (v1 minimal set over the source's own unary wire client,
  `packages/dsh-chamber-client-core/src/instance-api.ts`) live in the ROW MENUS or on the row
  itself: session = pin / rename / fork / archive in the menu plus the row's own hover pin and
  archive buttons (design 06 §7); real workspace = a new-chat-glyph new-session button in the row (worktree rows
  included) plus rename / archive all sessions / delete behind the kebab — non-worktree rows only,
  since a derived worktree deliberately keeps no kebab (OpenChamber parity).
  An ORPHANED workspace that is a derived worktree (its registered path is gone)
  shows a resident trash button beside the always-rendered `Missing` badge:
  that row has no kebab and its Git occupant disappears with the pruned worktree
  record, so this is its only explicit delete entry; both entries open the SAME
  registration-only confirm below (design 06 §7/§11, design 08 §3.4).
  The session row's hover cluster is the kebab plus TWO dedicated buttons —
  archive and pin (upstream `ArchiveSessionRowButton` / `PinSessionRowButton`,
  design 06 §7); archived rows ride the three-state filter into this projection
  (design 06 §3.4) and the unarchive half is live (row/menu flip + search text
  action). Both archive entries follow the official TWO-PHASE call — a quiet session archives
  immediately, with no confirmation, because archiving only hides the row and
  never touches the session log (upstream's own reason for keeping quiet
  archives out of the confirm family); the host refuses a session that still has
  running work (`workspace/session-active`), and only then does a "stop and
  archive" confirmation appear — confirming resends with `stopActivity` and the
  host's own providers stop the work (design 24 §5). Failures surface inline,
  never silently; every success triggers `chamberBridge.requestRefresh(sourceId)` —
  the App layer re-pulls that source's snapshot immediately.
- **Archive all sessions** requires a connected, mounted source whose Host
  supports `workspace/archiveAllSessions` and grants the workspace action.
  Confirmation includes hidden members. The sidebar checks membership and
  access again before sending one command through the source's `uiWorkspace`.
  Active work prevents archiving the entire group and keeps running.
- Workspace delete is confirmed by an in-app `Modal`, never by a native OS
  confirm (which cannot ride the alias tokens): upstream chrome — its
  `delete.workspace` title, its `delete.desc` description (the orphaned case
  carries its own statement copy, `delete.descOrphan`), an outline cancel +
  outline destructive pair, a `role="status"` `delete.pending` line while the
  wire call is in flight, and — when the delete FAILS — a `role="alert"` line
  INSIDE the dialog, which stays open until dismissed (the row-keyed inline
  error line stays too, but it has no surface once the deleted row unmounted,
  and upstream reports the failure in the dialog as well). Focus lands inside
  the dialog when it opens and returns to the opener when it closes; a source
  that vanishes or disconnects drops the armed confirm — EXCEPT while a reported
  failure is on screen, whose in-dialog `role="alert"` is then the only
  explanation left and therefore stays until the user dismisses the dialog.
  At most ONE chamber
  Modal layer is ever up, and that guarantee is a SYMMETRIC GATE on the
  openers, not a claim about the mask: the official Modal has no focus trap, so
  the nav stays tabbable behind every mask — the always-rendered orphan badge
  and its resident cleanup button, plus the source-header controls — and all
  openers (workspace deletion, session rename, single-session and workspace
  archive confirmations, archive manager and add-workspace browser)
  refuse while any of the other layers is up, in whichever order the user
  reaches them. Two layers would each register a document Escape listener and
  close on one Escape — the reason the archive manager itself refuses a second
  layer. Nothing is lost: every layer is dismissible (cancel / X / mask /
  Escape), so a refused control works again the moment the other one is gone.
- Row-action accessible names carry the ROW they act on
  (`action.newSession.aria` / `action.menu.workspace` / `action.menu.session` /
  `action.archive.aria` / `action.orphanedCleanup.aria`, upstream's `{name}`-parameterized form): a per-row control named with a bare
  "more actions" tells AT nothing. An untitled session resolves to the same
  `list.unnamed` placeholder in the row and in its accessible name.
- The session-row window is a TWO-WAY disclosure: while rows are hidden the
  strip offers `sessions.expand {n}` (upstream copy), and once expanded the
  SAME control offers `sessions.collapse` and reports `aria-expanded` — its
  hidden count comes from an expansion-independent window, so the collapse
  entry point survives its own expansion.
- Workspace rows expand or collapse on click or Enter/Space. Session rows open
  on the same gestures, and double-clicking the title opens the upstream rename
  dialog. Right-click, Shift+F10, the Menu key, and the ellipsis open the
  shared context menu for the row's own source. View options use the compact menu.
  The source header's built-in
  controls (view options / add workspace / search / archive manager) ride the
  `Tooltip` instead of a borrowed native `title`; every `sidebar.panellist`
  entry (the owning source's true entry, a mounted foreign source's published
  entry, or the unmounted-source fallback clock) adds one compact action with
  the same Tooltip form;
  add-workspace draws the official project-add glyph, and the trigger opens the
  three-axis View Options
  menu (portal + `align="end"`, `viewOptions.label`). The browse tree carries the
  accessible name `section.sessions`, exactly like its search-results sibling.
- Add workspace: each connected source opens one in-app directory-browser
  dialog (`directory.browser.dialog`, design 05 §4) driven over THAT
  source's unary client (`host.listDirectory`/`host.createDirectory`); a confirmed
  path commits `workspace.create` on that instance — the path must be an existing
  directory on that instance's host (remote paths are remote-server paths).
- A non-current source's header click switches the active N-ctx view without
  opening a session (`chamberBridge.requestActivateSource`); archiving hides the
  session immediately under **default** (show keeps it grayed; `archivedFilter` in `derive.ts`).
- The collapsed rail renders one NAMED, operable button per source (official
  `Tooltip` + `aria-label`, `aria-current` on the active source, `aria-disabled`
  on a NON-active source that cannot be activated — the active source is not an
  activation target either and is marked with `aria-current` instead; a
  managed-down source's name is the
  header's own refusal) instead of the former inert title-only dot, so a source
  can also be switched from the rail; the coloured dot and the active accent
  ring are unchanged, geometry included.

## Open-intent gates, the workspace echo and the session echo (design 05 §2.2.1)

This package drives the page-wide open-intent slot (the module itself is client-core's) (`packages/dsh-chamber-client-core/src/open-intent.ts` — the
same vite-shared singleton discipline as `pending-click.ts`, because the target
instance's own ctx must read it too) together with the pure rules the App layer
consumes, plus the workspace-echo ledger rules (`packages/dsh-chamber-client-core/src/workspace-echo.ts`,
placement anchors included), the pre-create placement intent ledger that holds a
new worktree row at its anchor from the first frame it appears
(`packages/dsh-chamber-client-core/src/workspace-placement.ts`) and their publish site (`packages/dsh-chamber-client-core/src/workspace-mutations.ts`
— the single funnel every in-app workspace mutation goes through: the sidebar
dialogs and the Git worktree plugin's create/adopt/recovery alike), plus the pre-delete removal intent — the placement intent's dual — that drops the observed trailing pending run so a removed row unmounts where it stands (`packages/dsh-chamber-client-core/src/workspace-removal.ts`, published by the same funnel before the delete wire and withdrawn when the delete does not commit), plus the
session-echo ledger (`packages/dsh-chamber-client-core/src/session-echo.ts`) and its own single funnel
(`packages/dsh-chamber-client-core/src/session-mutations.ts`). Three user-visible surfaces follow:

- **Intent gates.** A source with an in-flight open projects its `current` only
  when that current IS the requested session (`projectableCurrent`), so the
  blank "New Session" row the runtime self-selects during a cold boot never
  flashes before the requested one lands; an idempotent re-open keeps its
  highlight. On the incoming view the boot veil is held past a clean settle
  exactly while the shell does NOT yet show the requested session
  (`shouldHoldViewVeil`) — a view that already shows it (idempotent re-open, or
  the boot-time early-open arm `client/early-open.ts` having preempted the
  runtime) is never veiled, and a failed shell never holds.
- **Echoed workspace row.** A workspace created from this sidebar renders in
  the list immediately, before any mounted baseline can carry it: the row
  carries the real host id (never `synthetic`, so workspace-level actions stay
  available), replaces a same-path synthetic group in place, and is handed over
  to the authoritative row once that source's push lists it (05 §2.2.1). A Git
  worktree creation carries the placement anchor (`afterWorkspaceId` = its main
  checkout), so the row lands directly below that checkout instead of at the
  tail. On a MOUNTED source the anchor alone is one RPC too late: the host
  PREPENDS, so the push carrying the row arrives before the create answers — the
  funnel therefore publishes a **placement intent BEFORE the wire**
  (`reportWorkspacePlacement`, keyed by the requested path, upgraded with the
  host id by the echo), and the projection holds that row at its anchor from the
  first frame that carries it (05 §2.2.1). Its git flags are published by the funnel's `beforePublish` hook —
  BEFORE the echo fact, not after it — so the row is born in its worktree shape
  and never renders as a plain workspace first; the adopt path also carries its
  branch title as a hint, so the row is born with its final label. The
  same channel carries the withdraw/patch halves — `reportWorkspaceRemoved`
  after a successful `workspace.delete` (without it a create → delete on an
  unmounted source leaves a real-id ghost row until the TTL) and
  `reportWorkspaceRenamed` with the new title after a successful
  `workspace.rename` (an echo row's title is the path basename, so the rename
  otherwise looks like a no-op) — and the App applies both to that one ledger.
- **Echoed session row.** The workspace row's `+` and a session row's `fork` /
  `archive` verbs mint and mutate sessions through that source's own unary
  client, so a new row reaches the projection only through the host's
  ASYNCHRONOUS `api-session/added` broadcast — or never, when that source's
  shell is not mounted (the post-harvest steady state, where its pushed
  workspace rows stay real and `+` stays clickable). The mounted push that
  follows the open request replaces the aggregate from a summary store that may
  not list the id yet, and the 30s unary fallback's merge keeps the pushed
  workspace membership frozen, so the new id can at best appear as an
  unaccounted stray — which a provisional blank row is not allowed to render.
  A successful create therefore also publishes a one-way fact
  (`packages/dsh-chamber-client-core/src/session-mutations.ts`: sidebar `+`/fork/archive and the Git plugin's
  session creates), the App records the HOST id in a renderer-local ledger and
  projects the row INTO its workspace (`withSessionEcho` — by host
  `workspaceId`/`sessionIds` only; path is display/blank-reuse/checkout-dedup metadata, not an attribution fallback), requests that source's official session-list
  refresh (mounted contexts only) and retires the entry as soon as the
  authoritative membership names the id (the push, or an unmounted source's
  fallback pull) — except a checkout PLACEMENT intent (`workingDirectory`),
  which retires on the authoritative `workingDirectory` projection instead:
  `enter` is a second unary call, so the membership push always arrives with
  the source cwd first and retiring there would lift a row already rendered in
  its checkout back to the source row (design 08 §4.2). While it lives, the
  projection patches only a MISSING `workingDirectory` onto a listed row (the
  host value always wins), and the `enter` failure side voids it
  (`reportSessionPlacementFailed`). Blank semantics are deliberately NOT overridden — a
  provisional row still renders only while it is that source's current session
  — and a create → archive inside the window is retired by the same funnel's
  removal fact. The membership is inserted at the workspace HEAD, matching the
  host's own `attachSession` order (`[sessionId, ...rest]`), so the row never
  renders at the tail and then jumps up on convergence. That same removal fact
  also records a local ARCHIVE TOMBSTONE: a source whose shell is not mounted
  keeps listing the archived row (the unary fallback has no archive wire at
  all, and the mounted merge keeps the frozen pushed set), so the id is
  filtered until an AUTHORITATIVE archive set names it — a mounted push; the
  lease is refreshed by every degraded listing that still shows the row, and
  the archive manager keeps reading the authoritative set only.

## Data discipline

- The shell subscribes to the chamberBridge projection only; the renderer App
  layer owns and publishes it (state via push: /health page-channel health
  subscription (/api/page-channel, design 26), tunnel phase onStatusChanged,
  registry onInstancesChanged + 30s poll
  fallback; mounted ctx runtime/snapshot producers push aggregates, while a
  30s unary fallback covers only sources without a complete producer, and
  requestRefresh keeps action refreshes immediate). The control plane holds no
  session facts.
- Every mounted ctx registers its runtime and snapshot producers with
  `(sourceId, sourceFingerprint)`. The fingerprint is the opaque, non-secret
  lifecycle proof projected by the desktop main process (`local` for local;
  an in-memory proof for remotes), not a value derived by the renderer. A
  registry removal or transport-identity edit arrives in `retiredIds`; the App
  synchronously calls `chamberBridge.retireInstanceProducers(sourceId)` before
  async shell disposal, revoking both producer tokens and cached projections.
  Late reports/clears from the old ctx therefore cannot affect a same-id
  replacement, even before the replacement producer registers.

## Chamber third round (design 06)

- Per-source session search (wide only): the source header opens a capsule
  input; queries run over that source's unary `sessions.search` after a
  250 ms debounce with a 30 s caller timeout (a changed query supersedes the
  in-flight job; Escape / the clear button / outside-click with an empty
  query collapse the capsule — a non-empty query survives blur by design,
  official semantics) — result rows (title + snippet) replace the workspace
  list while a query is active. A result click requests a page-level reveal,
  clears the query, and opens the session; the painted owning shell unfolds
  the target's source/workspace/checkout/tree ancestors, scrolls the row into
  view (focus only for keyboard/AT activation), then acknowledges. A click whose
  target already vanished opens without requesting a reveal; a reveal whose
  target is temporarily absent from the projection waits for the authoritative
  baseline (bounded by 120 s). A new query or an open failure cancels the pending
  reveal. Show fewer resets the expanded window to the current session and live
  attention baseline.
- Adding a workspace opens its existing blank or starts a session in that workspace
  on the same source. The previous draft stays with its session.
- In-source drag ordering: session rows (real workspaces and the ungrouped
  bucket) and real workspace group headers reorder via HTML5 DnD within
  their own source only (cross-source drops are blocked in code). Real
  workspaces commit through the wire (`insertSessionBefore`/`insertBefore`)
  with a transient optimistic order override that self-heals on the next
  pull; the ungrouped order persists in view prefs. Native drags auto-scroll
  the list inside a 48 px top/bottom band. Session and workspace ordering use
  the last valid target at drag end, as upstream does. A session drop claimed
  by a copy target skips ordering. Only rows from the painted source carry
  a Session ID for the composer or right sidebar. A change of source or source
  fingerprint between drag start and drop cancels the drop.
- Source-group drag ordering (2026-09, design 06 §2.4): source headers are
  the drag handles — dropping on a section boundary reorders the source
  groups. A pure DISPLAY preference: the new order persists into the shared
  `serverOrder` view pref (cross-ctx live sync, no wire, no App-layer
  N-ctx/registry change — navigation is id-keyed); the anchor math is the
  unit-tested `nextServerOrder` pure function and the render order is
  `orderServersForDisplay` (stored order first, unknown ids skipped,
  unlisted ids trail in projection order — a new source appears at the
  bottom until dragged).
- View-preference persistence (06 §3): fold state and the
  ungrouped order live in ONE shared live store under one localStorage key
  (`dsh-chamber.sidebar.v1`, `packages/dsh-chamber-client-core/src/view-prefs.ts`) — a single vite-shared
  in-memory instance across every ctx's sidebar (`getViewPrefs`/
  `subscribeViewPrefs`/`updateViewPrefs`), writes persist + notify every
  subscriber, so a fold toggle in ANY source's sidebar propagates live to all
  sources (no per-ctx stale copy, no write-back resurrecting another ctx's
  newer state); writes prune only sources seen-then-vanished this session
  (`seenSources` is session-only memory, never restored from storage — the
  startup window can never wipe remote prefs).
- Runtime-fact status indicators ride the runtime-facts channel: pending
  interactions render distinguishable icon badges (question `?`, plan-review
  checklist, approval warning triangle — priority over the live
  running-subagent ring, the completed dots, then the polled running pulse);
  the pending map is the official ui-session pending-interactions registry
  (the same authoritative source the official ui-workspace tree consumes via
  `useSessionPendingInteraction`);
  each source's own ctx reports its
  `sessions.list` projection (including the vendor lineage index's running
  subagent count per parent) through the generation-safe producer returned by
  `chamberBridge.registerInstanceRuntimeProducer(sourceId, sourceFingerprint)`,
  the App layer merges it into `server.runtime`, and this shell renders the
  indicators for every source without subscribing to any store. The
  current-session
  highlight is single-selection: only the source owning the visible ctx
  (the active view) renders it, so exactly one session is highlighted
  globally.

## Kept official shell geometry

- Logo row (wide/rail), New Session (rides this ctx's runtime action — always
  the current source), the wide/rail fold state machine (slide + class-driven
  crossfade; no entrance animations — design 06 §7), the pointer-followed scrollbar discipline, the foot
  (`sidebar.footer.action` + `sidebar.settings`), i18n namespace `sidebar` (zh key source; `src/client/locales.ts`).
- The macOS Swift top strip (`.topStrip`): the hiddenInset titlebar floats the traffic
  lights over the column's top edge, so the strip reserves that band and carries
  the panel toggle (upstream ui-sidebar geometry: a 52px band whose negative
  margins cancel the root padding, the logo row tucking 12px back under it; the
  toggle's centre stays level with the collapsed `shell.leading` seat, so
  collapse/expand never shifts it vertically). Off macOS the toggle stays at the
  logo row's right edge. The strip and the logo row carry upstream's
  `data-window-drag` mark (a window-chrome row): the macOS Swift shell turns
  presses on marked rows into native window dragging (`ShellWindowDrag.swift`,
  design 25 §5.5) and controls inside a row are never dragged. (Windows Electron
  uses its own titlebar drag surface — `data-windows-titlebar` / AppFrame — and
  does not read these marks.)
- The frame's `shell.leading` window-chrome seat (`SidebarLeadingControls.tsx`):
  on macOS the collapsed sidebar hides the whole column, so the frame mounts
  this seat beside the traffic lights and the occupant restores the reopen
  toggle + New Session there, each carrying its effective keycap and
  `aria-keyshortcuts` from the page shortcut catalog (`ctx.shortcuts.catalog`;
  absent while the command is unbound). It reuses the shell's inject face and
  `sidebar` locale (no id/order/priority — official ui-sidebar parity); the
  control band keeps the frame-priced 28 + 8 + 28 geometry.
- Official `session.search` / `workspace.add` commands are observed per
  instance through the winner `sidebar.workspaces` inject face and
  republished on a page-level request bus; only the painted shell acts on a
  request (120 ms coalesce). Each bridge exposes readiness; a non-owning source
  header and a missing/broken vendor face hide the two keycaps/
  `aria-keyshortcuts` while the buttons remain usable.

## Shared gateway-runtime face (design 21 §5.2)

- The pure gateway dsh-runtime core (status parse/fetch, action gates, error
  classification, restart-readiness poll — `pollGatewayReady`, 1 s interval /
  120 s cap, deliberately not abortable) lives in client-core:
 `packages/dsh-chamber-client-core/src/gateway-runtime.ts` +
 `gateway-runtime-poll.ts`, reached through the
 `@dsh-chamber/dsh-chamber-client-core` `.` face (source-only; vite consumers
 bundle the real source).
- Consumer packages (settings-bridge, connections, git, layout, renderer)
  typecheck the REAL client-core sources through the node_modules workspace
 link + the client-core package exports; no handwritten ambient mirror exists,
 so drift is impossible by construction now that the consumers compile this one
 source.
- The settings-bridge `remoteRuntimeStatusView` view mapping and its
  SettingsBridgeKey coupling stay in settings-bridge; nothing in this face
  imports settings-bridge.
