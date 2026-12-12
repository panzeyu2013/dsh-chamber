/**
 * Page-wide document theme installation for the layout plugin (design 06 §4.6).
 *
 * The pinned vendor client index installs ONE `ThemePresenter` per plugin fiber
 * and disposes it on teardown — correct for one shell per document, but the
 * chamber shell mounts N views into one document: a hidden view's apply/teardown
 * would repaint or strip the visible view's palette. The registered vendor patch
 * replaces that effect with {@link installChamberDocumentTheme}; the gating rules
 * themselves live in `document-theme.ts` / `theme-cache.ts`.
 *
 * The presenter is deliberately page-wide module state, not per-fiber: every
 * boot's projector funnels its resolved snapshots into the same writer, started
 * once (its stylesheet observer belongs to the page, exactly like the presenter)
 * and never disposed — a teardown that disposed it would strip the ACTIVE view's
 * palette.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Extensionless vendor deep-source specifier: the transformed-vendor type
// program rejects an absolute `.ts` specifier in patch-reached modules (TS2877);
// see src/vendor-modules.d.ts for the loose face mapping.
import { ThemePresenter } from '@deepseek-ai/dsh-client-ui-layout/client/theme-presenter'
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core'
import { createDocumentThemeProjector, sameDocumentTheme, type DocumentThemeSnapshot } from './document-theme.ts'
import { resolveSourceThemeCache } from './theme-cache.ts'

/**
 * Page-wide document theme writer: ONE vendor ThemePresenter for the whole
 * document; instance teardown never disposes it (that would strip the ACTIVE
 * view's palette). See `document-theme.ts`.
 *
 * alpha.1: the vendor presenter gained a lifecycle — `start()` installs a
 * MutationObserver on `document.head` (`theme-presenter.ts:61-70`) so the
 * `meta[name="theme-color"]` is refreshed when a stylesheet is installed or
 * replaced AFTER the theme initialization (the framework installs client-plugin
 * styles at materialize time now; N-ctx shells arrive one by one). The observer
 * belongs to the page-wide singleton exactly like the presenter itself: started
 * once on creation, never disposed (a per-shell start would mean N observers and
 * N `getComputedStyle` calls per head mutation). See design 06 §4.6.
 */
let documentThemePresenter: ThemePresenter | undefined
let appliedDocumentTheme: DocumentThemeSnapshot

/**
 * The vendor presenter's snapshot face. The projector's snapshot type is opaque
 * (`DocumentThemeSnapshot` is `unknown`: this package's loose program cannot see
 * the vendor theme types); the value handed here is a `ctx.theme` snapshot.
 */
type VendorThemeSnapshot = Parameters<ThemePresenter['apply']>[0]

/** Project one resolved snapshot onto the shared document. */
function applyDocumentTheme(snapshot: DocumentThemeSnapshot): void {
  if (documentThemePresenter !== undefined && sameDocumentTheme(appliedDocumentTheme, snapshot)) return
  if (documentThemePresenter === undefined) {
    const presenter = new ThemePresenter()
    // alpha.1 lifecycle: absent from the repo-level loose vendor face (which W4
    // owns and will add `start` to); optional-call so this stays correct on an
    // older pin whose presenter has no observer lifecycle.
    ;(presenter as ThemePresenter & { start?(): void }).start?.()
    documentThemePresenter = presenter
  }
  documentThemePresenter.apply(snapshot as VendorThemeSnapshot)
  appliedDocumentTheme = snapshot
}

/**
 * Install the active-view-gated document theme effect for one layout fiber. The
 * patched vendor composition calls this in place of its per-instance
 * `ThemePresenter` effect (the pinned source's second `ctx.effect` arm).
 * @param ctx - the layout plugin's client context.
 */
export function installChamberDocumentTheme(ctx: ClientContext): void {
  // Theme presentation: pure DOM writes from resolved snapshots, event-driven only.
  // CHAMBER FORK: only the ACTIVE view's instance may project; teardown never retracts.
  ctx.effect(() => {
    // The ctx proxy THROWS for an un-provided service, so the boot fact is read
    // defensively to keep the projector failing open.
    let instanceId: string | undefined
    try {
      instanceId = (ctx as ClientContext & { chamberInstanceId?: string }).chamberInstanceId
    } catch {
      instanceId = undefined
    }
    const cache = resolveSourceThemeCache()
    // The first snapshot is the runtime's PROVISIONAL value, so it must never
    // become a source palette; identity is a sound settledness gate.
    const initial = ctx.theme.getTheme()
    const projector = createDocumentThemeProjector(
      instanceId,
      {
        getActiveSource: () => chamberBridge.getActiveSource(),
        onActiveSource: listener => chamberBridge.onActiveSource(listener),
        apply: applyDocumentTheme,
      },
      {
        cache,
        isSettled: snapshot => snapshot !== initial,
      },
    )
    projector.project(initial)
    const off = ctx.on('theme/change', snapshot => {
      projector.project(snapshot)
    })
    return () => {
      off()
      projector.dispose()
    }
  }, 'ui-layout: document theme presenter (active view only)')
}
