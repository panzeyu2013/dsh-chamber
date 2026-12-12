/**
 * Chamber halves of the REUSED ui-layout composition (design 06).
 *
 * The composition itself — the root registration, the frame slot declarations,
 * the injected face, the `ctx.layout` service wiring and the teardown order — is
 * the pinned `@deepseek-ai/dsh-client-ui-layout/src/client/index.ts`, re-exported
 * by this package's `index.ts` and patched at build time. Chamber supplies three
 * choices at the composition boundary:
 *
 *  - the root layout store: the fork seeds the sidebar width from — and writes
 *    every drag back to — the page-wide view-prefs store, and registers every
 *    live root instance so a drag in one N-ctx shell is adopted by the others
 *    (`stores.ts` / `store-core.ts`);
 *  - the theme effect: one page-wide, active-view-gated document writer instead
 *    of the vendor's per-instance presenter (`document-theme-install.ts`).
 *  - the source presentation: the AppFrame owns its layout and may park the
 *    ordinary Chat body without replacing the frame or its other slots.
 *
 * This module is build-time wiring for the patched vendor source, not a second
 * public plugin surface: it has no package export subpath, and the vendor patch
 * references it through the renderer's `@dsh-chamber/dsh-chamber-client-ui-layout/vendor-wiring`
 * source alias (see the vendor patch entry for `dsh-client-ui-layout/src/client/index.ts`).
 */
export { createLayoutStore, trackLayoutInstance } from './stores.ts'
export { installChamberDocumentTheme } from './document-theme-install.ts'
export { chamberLayoutFrame, presentSourceChat } from './source-layout.tsx'
