// The original ui-layout registration retains ownership of its root slots.
import { normalizeChamberBasePath } from './chamber-base-path-snippet.mjs'

export const layoutPatch = Object.freeze({
  idSuffixes: Object.freeze([
    'dsh-client-ui-layout/src/client/index.ts',
    'packages/client/ui-layout/src/client/index.ts',
  ]),
  noRetireForm:
    'no stable upstream text shape: retiring needs the pinned ui-layout composition to expose an extension seam (store, theme, root props and a source presentation under the same root owner). C9 drift failure + maintainer ruling, not an automated retire check.',
  vendorFile: 'dsh-client-ui-layout/src/client/index.ts',
  reason:
    'The chamber fork reuses the pinned layout registration and its services (design 06). The original AppFrame delegates only the ordinary Chat body’s mounting to Chamber (design 05). The shell supplies page preferences, document theme and file/history root props (design 09).',
  edits: Object.freeze([
    Object.freeze({
      expect: "import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'\n",
      replace: '',
    }),
    Object.freeze({
      expect: "import { createLayoutStore, LAYOUT_WIDTHS_STORAGE_KEY, saveLayoutWidths } from './stores.ts'",
      replace:
        "import { chamberLayoutFrame, createLayoutStore, installChamberDocumentTheme, trackLayoutInstance } from '@dsh-chamber/dsh-chamber-client-ui-layout/vendor-wiring'",
    }),
    Object.freeze({
      expect:
        "import { en, ja, es, fr, de, ru, pt, zh } from './shortcut-locales.ts'\nimport { ThemePresenter } from './theme-presenter.ts'",
      replace: "import { en, ja, es, fr, de, ru, pt, zh } from './shortcut-locales.ts'",
    }),
    Object.freeze({
      expect:
        '    const savedWidths = createSnapshotStore<unknown>(null, { persist: { name: LAYOUT_WIDTHS_STORAGE_KEY } })\n' +
        '    const handle = createLayoutStore(savedWidths.getSnapshot())\n    const instance = handle.create()\n' +
        '    const store: typeof handle = { ...handle, create: () => instance }\n' +
        '    const disposeWidths = saveLayoutWidths(instance, savedWidths)',
      replace:
        '    const handle = createLayoutStore()\n    const instance = handle.create()\n    // chamber: join the page-wide view-prefs subscription so a drag in any N-ctx\n    // shell adopts the shared width (design 06).\n    trackLayoutInstance(instance)\n    const store: typeof handle = { ...handle, create: () => instance }',
    }),
    Object.freeze({
      expect: '      disposeWidths()\n',
      replace: '',
    }),
    Object.freeze({
      expect: '    const disposePanelInfo = ctx.slots.provideRoot({ hooks: { panelInfo: layout.panelInfo } })',
      replace:
        '    // chamber patch (design 06/09): the root standard compartment also publishes\n' +
        "    // this entry's effective API base path (the ui-chat file resolver reads it) and\n" +
        '    // the page-owned history reveal gate.\n' +
        '    type StageWarmHistory = (sessionId: string) => (HostObservable<boolean> & { start(): () => void }) | undefined\n' +
        '    const chamberBasePath = ' +
        normalizeChamberBasePath({ strict: false }) +
        '\n' +
        "    const chamberFileApiBase = chamberBasePath === '' ? undefined : chamberBasePath\n" +
        "    const chamberStageWarmHistory = ctx.get('chamberStageWarmHistory') as StageWarmHistory | undefined\n" +
        '    const disposePanelInfo = ctx.slots.provideRoot({\n' +
        '      hooks: { panelInfo: layout.panelInfo },\n' +
        '      props: {\n' +
        '        ...(chamberFileApiBase === undefined ? {} : { chamberFileApiBase }),\n' +
        '        ...(chamberStageWarmHistory === undefined ? {} : { chamberStageWarmHistory }),\n' +
        '      },\n' +
        '    })',
    }),
    Object.freeze({
      expect: '    }, AppFrame)\n    const disposeShortcut = ctx.shortcuts.register({',
      replace: '    }, chamberLayoutFrame(ctx, AppFrame))\n    const disposeShortcut = ctx.shortcuts.register({',
    }),
    Object.freeze({
      expect:
        '  // Theme presentation: pure DOM writes from resolved snapshots — initial\n' +
        '  // state through the getter once, then event-driven only; no React path.\n' +
        '  ctx.effect(() => {\n' +
        '    const presenter = new ThemePresenter()\n' +
        '    presenter.start()\n' +
        '    presenter.apply(ctx.theme.getTheme())\n' +
        "    const off = ctx.on('theme/change', (snapshot) => { presenter.apply(snapshot) })\n" +
        '    return () => {\n' +
        '      off()\n' +
        '      presenter.dispose()\n' +
        '    }\n' +
        "  }, 'ui-layout: theme presenter')",
      replace:
        '  // Theme presentation (chamber): ONE page-wide, active-view-gated writer for the\n' +
        '  // shared document — a per-instance presenter would repaint or strip the visible\n' +
        "  // view's palette in the N-ctx shell (document-theme-install.ts, design 06 §4.6).\n" +
        '  installChamberDocumentTheme(ctx)',
    }),
  ]),
})
