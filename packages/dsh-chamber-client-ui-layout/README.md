# @dsh-chamber/dsh-chamber-client-ui-layout

A minimal chamber-owned fork of the official
`@deepseek-ai/dsh-client-ui-layout` shell plugin (design 06 — sidebar width
sharing). **The fork replaces the layout STORE and owns the document-level
theme projection; the composition itself is the pinned vendor client index,
re-exported, not copied.** The frame (`AppFrame` — the three-column grid, drag
handles, column solve), the `LayoutController` service / `ctx.layout` face, the
root registration, the slot declarations and the injected face are the pinned
vendor source, reached through the vendor patch registered for
`dsh-client-ui-layout/src/client/index.ts` in
`packages/renderer/scripts/vendor-patches.mjs`; the patch wires the store, theme and Chat presentation. A background source can
park the ordinary Chat body while its original frame, services and other seats stay mounted.

## Why the fork exists

The sidebar width is a **per-shell/per-boot** layout-store preference: each
N-ctx shell boot instantiates its own store (`ui-layout stores.ts`), and the
vendor `defineStore` persistence is opt-in and unpersisted. As a result the
width the user drags in ONE shell was invisible in the other shells, and every
restart reset to the 280px contract default.

The chamber fork feeds the store from — and writes every drag back to — the
client-core page-wide view-prefs store (`@dsh-chamber/dsh-chamber-client-core`,
the single in-memory module instance all boots share, persisted under one
versioned `localStorage` key):

- `init` seeds `sidebar` from `getViewPrefs().sidebarWidth` (clamped into the
  vendor `[SIDEBAR_MIN, SIDEBAR_MAX]` drag range, falling back to
  `SIDEBAR_DEFAULT` when never dragged);
- `setSidebar` (every drag) writes the clamped width back through
  `updateViewPrefs`, so every other live boot's store adopts it and the next
  page load restores it;
- `toggleSidebar` re-expands to the persisted width instead of the contract
  default (closing still forgets nothing — the width preference survives);
- every instance registered through `trackLayoutInstance` (the patched
  composition registers the root instance it mints) joins the shared view-prefs
  subscription and adopts external width changes (guarded: never when the
  instance is collapsed `sidebar === 0`, never when the value is unchanged — no
  loops, no un-collapsing another shell's closed sidebar).

Docked sidebar toggles and right-panel presentation changes use the frame's
`rightbarInstant` flag. The center grid track lands in one frame. The right
panel and narrow sidebar drawer keep their own transform slides.
See [design 06 §13](../../docs/design/client/06-sidebar-enhancements.md) for the
A/B evidence and rejected alternatives.

The document theme is the fork's second real difference: the vendor composition
installs one `ThemePresenter` per plugin fiber and disposes it on teardown,
which is correct for one shell per document but repaints or strips the visible
view's palette in the N-ctx shell. The patch replaces that effect with
`installChamberDocumentTheme`, the page-wide active-view-gated writer
(design 06 §4.6).

The official `@deepseek-ai/dsh-client-ui-layout` bundle must never load in the
chamber page (a second `root` slot registration at priority 0 would throw the
one-declarer rule); it stays covered in
`packages/renderer/src/chamber-covered.ts`.

## Shape

- `src/client/index.ts` — **the pinned vendor composition, re-exported**
  (`export * from '@deepseek-ai/dsh-client-ui-layout/src/client/index.ts'`) so the
  composite keeps loading this package's `/client` as the single root-slot
  declarer. It carries no copy of the composition: the root registration, the
  child-slot declarations, the injected face (`foldedLandscape` +
  `sidebarOccupied`), the `usePanelInfo` root-hook projection, the
  `inject: ['slots', 'theme', 'locale', 'shortcuts']` face and the teardown
  order are the vendor source, and the registered vendor patch is the single
  place the fork difference is stated. The only declarations here are the
  chamber root-standard props (design 09 file routes, history reveal gate).
- `src/client/vendor-abi.ts` — the plugin-loader ABI (`apply` / `inject`)
  surfaced through a relative re-export: the bindings are the vendor module's
  own (the client-plugin seam gate proves a registered ABI name from the client
  entry's local declarations, which an absolute star re-export is invisible to).
- `src/client/vendor-wiring.ts` — the chamber halves the vendor patch splices
  in: the store factory + instance registration (`stores.ts`) and the
  active-view document theme installer (`document-theme-install.ts`).
- `src/client/store-core.ts` — the pure, dependency-injected store factory
  (alpha.2 nested `LayoutState`, eight actions) so the behavior is testable
  under plain node.
- `src/client/stores.ts` — the production wiring: the vendor column geometry +
  view-prefs seed/persist/subscribe environment and `trackLayoutInstance`.
- `src/client/document-theme.ts` — the active-view-gated document theme
  projector (design 06 §4.6).
- `src/client/document-theme-install.ts` — the page-wide presenter singleton and
  the effect the vendor patch calls in place of the pinned per-instance theme
  effect; teardown never disposes the singleton (that would strip the active
  view's palette).
- `src/client/theme-cache.ts` — the page-wide per-source palette cache that
  primes a cold-switch target (§4.6).
- `src/vendor-modules.d.ts` — a one-line `/// <reference>` stub to the repo-level
  `types/vendor-modules.d.ts`, which carries the ambient faces for every dsh
  specifier this package imports (vendor packages are excluded from the repository typecheck
  and their built type outputs do not exist in the source-only vendor tree;
  the renderer compiles the real vendor source via vite aliases, see
  `packages/renderer/vite.config.mjs`).

The renderer's `chamber-entry.ts` registers this package's `/client` in the
composite boot in place of the official layout; `vite.config.mjs` aliases
`@dsh-chamber/dsh-chamber-client-ui-layout(/client)` to this source tree, the
`vendor-wiring` seam the patch imports, and resolves the vendor deep subpaths
through the `deepseekSource` plugin (which applies the registered vendor patch
to the re-exported composition entry).
