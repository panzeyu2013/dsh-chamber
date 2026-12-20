/** Chamber owns the visible session rows and their per-source archive filter. */
export const WORKSPACE_PATCH = Object.freeze({
  idSuffixes: Object.freeze([
    'dsh-client-ui-workspace/src/client/index.ts',
    'packages/client/ui-workspace/src/client/index.ts',
  ]),
  noRetireForm:
    'no stable upstream text shape: the fix is upstream relocating the seat declarations out of the workspace-browser registration (or an API that lets another owner take a declared child over), which cannot be asserted as text today. C9 drift failure + maintainer ruling, not an automated retire check.',
  vendorFile: 'dsh-client-ui-workspace/src/client/index.ts',
  reason:
    'shared row seats are declared by the official workspace browser. The chamber sidebar owns and renders all three seats on its own rows. Remove the upstream declarations and view to give ui-slots a single owner, retaining the workspace store and injected actions. Archive notices follow the visible source filter. See design 06 §4.7 and design 09 §3.6.',
  edits: Object.freeze([
    Object.freeze({
      expect:
        "        'sidebar.session.row.leading': { kind: 'list', scope: 'root', inline: true },\n" +
        "        'sidebar.session.row.trailing': { kind: 'list', scope: 'root', inline: true },\n" +
        "        'sidebar.session.row.hover': { kind: 'list', scope: 'root' },\n",
      replace: '',
    }),
    Object.freeze({
      expect: "    showArchived: () => { viewInstance.actions.setArchivedFilter('show') },",
      replace: '    showArchived: () => { archiveFilter.show() },',
    }),
    Object.freeze({
      expect: '  registerToasts(ctx, viewStore, toastActions)',
      replace: `  const archiveFilter = archiveToastFilter(ctx as { chamberInstanceId?: string; chamberSourceFingerprint?: string })
registerToasts(ctx, {
  ...viewStore,
  create: () => {
    let snapshot = viewInstance.getSnapshot()
    return {
      ...viewInstance,
      subscribe: archiveFilter.subscribe,
      getSnapshot: () => {
        const archivedFilter = archiveFilter.getSnapshot()
        if (snapshot.archivedFilter !== archivedFilter) snapshot = { ...snapshot, archivedFilter }
        return snapshot
      },
    }
  },
}, toastActions)`,
    }),
    Object.freeze({
      expect: "import { WorkspaceBrowser } from './rows/WorkspaceBrowser.tsx'",
      replace:
        "import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'\nimport { archiveToastFilter } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'",
    }),
    Object.freeze({
      expect: '    WorkspaceBrowser,\n  ))',
      replace:
        "    (_props: PropsRenderSlots<'sidebar.workspaces.directoryFlow' | 'sidebar.workspaces.session.row.action'>) => null,\n  ))",
    }),
  ]),
})
