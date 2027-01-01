/** File- and review-delivery edits consumed by the main vendor patch registry. */
import { chamberAbsoluteBase, chamberFileApiBase, normalizeChamberBasePath } from './chamber-base-path-snippet.mjs'

export const deliveryHostPatches = NO_RETIRE_FORM_ENTRY_BASE_API => [
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-deliverables/src/client/present-open.ts',
      'packages/client/ui-deliverables/src/client/present-open.ts',
    ]),
    noRetireForm: NO_RETIRE_FORM_ENTRY_BASE_API,
    vendorFile: 'dsh-client-ui-deliverables/src/client/present-open.ts',
    reason:
      'document-relative present URLs resolve to the control-plane root in the N-ctx shell (delivery-card open/reveal 404)',
    edits: Object.freeze([
      Object.freeze({
        expect:
          'export class PresentedOpenController {\n' +
          '  /** File action URLs key the state across Sessions, turns, and both clickable surfaces. */',
        replace:
          'export class PresentedOpenController {\n' +
          '  /** chamber patch: per-entry API base prefix (`/api/i/<id>/`; empty when absent). */\n' +
          '  private readonly chamberFileApiBase: string\n' +
          '  /**\n' +
          "   * @param chamberFileApiBase - per-entry API base path (`/api/i/<id>`), '' when absent.\n" +
          '   */\n' +
          "  constructor(chamberFileApiBase = '') {\n" +
          "    this.chamberFileApiBase = chamberFileApiBase === '' ? '' : `${chamberFileApiBase}/`\n" +
          '  }\n' +
          '  /** File action URLs key the state across Sessions, turns, and both clickable surfaces. */',
      }),
      Object.freeze({
        expect: '      const response = await fetch(PRESENT_HOST_ROUTE, { signal })',
        replace: '      const response = await fetch(`${this.chamberFileApiBase}${PRESENT_HOST_ROUTE}`, { signal })',
      }),
      Object.freeze({
        expect: "      const response = await fetch(target, { method: 'POST', signal: this.lifetime.signal })",
        replace:
          "      const response = await fetch(`${this.chamberFileApiBase}${target}`, { method: 'POST', signal: this.lifetime.signal })",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-deliverables/src/client/index.ts',
      'packages/client/ui-deliverables/src/client/index.ts',
    ]),
    noRetireForm: 'retires with the present-open entry above; no independent upstream text shape to assert.',
    vendorFile: 'dsh-client-ui-deliverables/src/client/index.ts',
    reason:
      'hands the per-entry API base path to the present controller and both read stores (the plugin apply owns the only ctx)',
    edits: Object.freeze([
      Object.freeze({
        expect: '  const opener = new PresentedOpenController()',
        replace: '  const opener = new PresentedOpenController(' + normalizeChamberBasePath() + ' as string)',
      }),
      Object.freeze({
        expect: '  const summaries = new ChangesSummaryStore()\n' + '  const diffs = new ChangesDiffStore()',
        replace:
          '  const summaries = new ChangesSummaryStore()\n' +
          '  const diffs = new ChangesDiffStore()\n' +
          "  // chamber patch: the summary and diff reads must carry this entry's API base prefix\n" +
          '  // (undefined/empty-safe; the store keeps the un-prefixed URL as its state key).\n' +
          '  const chamberBasePath = ' +
          normalizeChamberBasePath() +
          ' as string\n' +
          '  const chamberFileApiBase = ' +
          chamberFileApiBase('chamberBasePath') +
          '\n' +
          '  summaries.chamberFileApiBase = chamberFileApiBase\n' +
          '  diffs.chamberFileApiBase = chamberFileApiBase',
      }),
    ]),
  }),
]

export const deliveryViewPatches = NO_RETIRE_FORM_ENTRY_BASE_API => [
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-file-actions/src/client/context-menus.tsx',
      'packages/client/ui-file-actions/src/client/context-menus.tsx',
    ]),
    vendorFile: 'dsh-client-ui-file-actions/src/client/context-menus.tsx',
    reason:
      'a native save returns a path on the desktop machine even when the menu belongs to a remote Session; the file-action source URL builds its media route against document.baseURI, which is the control-plane origin in the N-ctx shell',
    noRetireForm:
      'remove when the upstream native file-actions carrier can reveal the saved destination and file-action source URLs resolve against a per-entry base.',
    edits: Object.freeze([
      Object.freeze({
        expect:
          "          const opened = await ctx.remote.desktopFiles.open({ path: result.path, action: 'reveal' }, lifetime.signal)",
        replace:
          '          const desktop = (window as Window & { dshDesktop?: { fileActions?: { reveal?: (path: string) => Promise<void> } } }).dshDesktop?.fileActions\n' +
          '          if (desktop?.reveal !== undefined) return desktop.reveal(result.path)\n' +
          "          const opened = await ctx.remote.desktopFiles.open({ path: result.path, action: 'reveal' }, lifetime.signal)",
      }),
      Object.freeze({
        expect:
          '      const source: FileActionSource = {\n' +
          '        url: fileMediaUrl(document.baseURI, absolutePath ?? path, { sessionId, hostId }) ?? path,',
        replace:
          '      // chamber patch: the page base is the control plane in the N-ctx shell, so the\n' +
          "      // file-action source URL must resolve from this entry's own base path.\n" +
          '      const chamberBasePath = ' +
          normalizeChamberBasePath() +
          '\n' +
          '      const chamberBase = ' +
          chamberAbsoluteBase('chamberBasePath') +
          '\n' +
          '      const source: FileActionSource = {\n' +
          '        url: fileMediaUrl(chamberBase, absolutePath ?? path, { sessionId, hostId }) ?? path,',
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-deliverables/src/client/Deliverables.tsx',
      'packages/client/ui-deliverables/src/client/Deliverables.tsx',
    ]),
    noRetireForm: NO_RETIRE_FORM_ENTRY_BASE_API,
    vendorFile: 'dsh-client-ui-deliverables/src/client/Deliverables.tsx',
    reason:
      'the delivery-card file-action owner route (api/present.open) is document-relative, so the official open-in consumer fetches the control-plane page origin in the N-ctx shell: the delivery-card menu cannot list applications; the same owner forwards the Session path for native artifact export',
    edits: Object.freeze([
      Object.freeze({
        expect:
          "& Pick<GlobalStandardProps, 'useContextMenu'> & InjectFace<DeliverablesInjected> & PropsRenderSlots<'deliverables.file.actions'>)",
        replace:
          "& Pick<GlobalStandardProps, 'useContextMenu'> & {\n" +
          '  /**\n' +
          "   * chamber patch: this entry's API base path (`/api/i/<id>`, no trailing\n" +
          '   * slash), absent when the chamber fact is absent. An owner action route must\n' +
          '   * carry it: the official open-in consumer fetches this URL directly, and in\n' +
          '   * the N-ctx shell the page origin is the control plane.\n' +
          '   */\n' +
          '  chamberFileApiBase?: string | undefined\n' +
          "} & InjectFace<DeliverablesInjected> & PropsRenderSlots<'deliverables.file.actions'>)",
      }),
      Object.freeze({
        expect:
          '  useChangesDiff, loadChangesDiff, useChangesSummary, reloadPresentedHost, loadChangesSummary, useShowCodeDiff, renderSlot,\n' +
          "}: Pick<TurnTailOwnerProps, 'openFile'> & {",
        replace:
          '  useChangesDiff, loadChangesDiff, useChangesSummary, reloadPresentedHost, loadChangesSummary, useShowCodeDiff, renderSlot,\n' +
          '  chamberFileApiBase,\n' +
          "}: Pick<TurnTailOwnerProps, 'openFile'> & {",
      }),
      Object.freeze({
        expect: '            actionUrl: presentedFileUrl(sessionId, file.seq, file.index),',
        replace:
          "            actionUrl: (chamberFileApiBase === undefined || chamberFileApiBase === '' ? '' : `${chamberFileApiBase}/`) + presentedFileUrl(sessionId, file.seq, file.index),\n" +
          '            ...{ artifactPath: resolveWorkspacePath(cwd, file.path), hostId },',
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-deliverables/src/client/ReviewTab.tsx',
      'packages/client/ui-deliverables/src/client/ReviewTab.tsx',
    ]),
    noRetireForm: NO_RETIRE_FORM_ENTRY_BASE_API,
    vendorFile: 'dsh-client-ui-deliverables/src/client/ReviewTab.tsx',
    reason:
      'the review file-action owner route (api/changes.open) is document-relative, so the official open-in consumer fetches the control-plane page origin in the N-ctx shell: the review tab folder menu cannot list applications',
    edits: Object.freeze([
      Object.freeze({
        expect:
          "export type ReviewTabProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsStore<ReturnType<typeof createReviewStore>>",
        replace:
          "export type ReviewTabProps = PropsRuntime<'sidebar.right.pane.tab'> & {\n" +
          '  /**\n' +
          "   * chamber patch: this entry's API base path (`/api/i/<id>`, no trailing\n" +
          '   * slash), absent when the chamber fact is absent. An owner action route must\n' +
          '   * carry it: the official open-in consumer fetches this URL directly, and in\n' +
          '   * the N-ctx shell the page origin is the control plane.\n' +
          '   */\n' +
          '  chamberFileApiBase?: string | undefined\n' +
          '} & PropsStore<ReturnType<typeof createReviewStore>>',
      }),
      Object.freeze({
        expect:
          '  usePresentedOpen, usePresentedHost, loadChangesSummary, loadChangesDiff, reloadPresentedHost, openChanged, t, renderSlot,\n' +
          '}: ReviewTabProps): ReactNode {',
        replace:
          '  usePresentedOpen, usePresentedHost, loadChangesSummary, loadChangesDiff, reloadPresentedHost, openChanged, t, renderSlot,\n' +
          '  chamberFileApiBase,\n' +
          '}: ReviewTabProps): ReactNode {',
      }),
      Object.freeze({
        expect: '            actionUrl: changedFileUrl(sessionId, seq, index), available: native,',
        replace:
          "            actionUrl: (chamberFileApiBase === undefined || chamberFileApiBase === '' ? '' : `${chamberFileApiBase}/`) + changedFileUrl(sessionId, seq, index), available: native,",
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-deliverables/src/client/host-read-store.ts',
      'packages/client/ui-deliverables/src/client/host-read-store.ts',
    ]),
    noRetireForm: NO_RETIRE_FORM_ENTRY_BASE_API,
    vendorFile: 'dsh-client-ui-deliverables/src/client/host-read-store.ts',
    reason:
      'the summary and diff reads (api/changes.summary, api/changes.diff) are document-relative, so both stores fetch the control-plane page origin in the N-ctx shell: the summary never resolves (changed-files card missing, review tab unreachable) and the diff errors. ONLY the wire URL is rebased — the state key stays the authenticated URL every caller already holds',
    edits: Object.freeze([
      Object.freeze({
        expect: 'export class HostReadStore<T> {\n' + '  /** Record URLs key the state across Sessions and turns. */',
        replace:
          'export class HostReadStore<T> {\n' +
          "  /** chamber patch: per-entry API base prefix (`/api/i/<id>/`; '' when absent). */\n" +
          "  chamberFileApiBase = ''\n" +
          '  /** Record URLs key the state across Sessions and turns. */',
      }),
      Object.freeze({
        expect: '      next = await this.policy.decode(await fetch(url, { signal }))',
        replace: '      next = await this.policy.decode(await fetch(`${this.chamberFileApiBase}${url}`, { signal }))',
      }),
    ]),
  }),
]
