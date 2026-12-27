/**
 * Only the pinned UI owns the directory, the input binding, the editor transaction and the pre-prompt
 * abandonment handle. Keep policy in src/composer and adapt the private seams here.
 */
function edit(expect, replace) {
  return Object.freeze({ expect, replace })
}

function composerPatch(plugin, file, reason, noRetireForm, edits) {
  const vendorFile = `dsh-client-ui-${plugin}/src/client/${file}`
  return Object.freeze({
    vendorFile,
    idSuffixes: Object.freeze([vendorFile, `packages/client/ui-${plugin}/src/client/${file}`]),
    reason,
    noRetireForm,
    edits: Object.freeze(edits),
  })
}

const service = "import { Service } from '@deepseek-ai/cordis'"
const refreshDisplay = "import { useRefreshDisplay } from '@dsh-chamber/renderer/refresh-display'"
const reconnectReason =
  'In two delayed reconnects the permission trigger vanished for about 1.6s, and the loss of both stats and the context meter changed the composer height by 4px. Keep the last committed reading on the same mounted binding during replacement. The original catalog, projection and command paths still invalidate immediately.'

export const COMPOSER_PATCHES = Object.freeze([
  composerPatch(
    'session',
    'index.ts',
    reconnectReason,
    'Remove with the projection-store refresh signal when upstream exposes baseline readiness to the UI.',
    [
      edit(
        '  interface SessionStandardProps {',
        '  interface SessionStandardProps {\n    useChamberProjectionRefresh: SnapshotSelectorHook<boolean>',
      ),
      edit(
        '  interface SessionMaybeStandardProps {',
        '  interface SessionMaybeStandardProps {\n    useChamberProjectionRefresh: MaybeSnapshotSelectorHook<boolean>',
      ),
      edit("  hooks: ['session'],", "  hooks: ['session', 'chamberProjectionRefresh'],"),
      edit("  readonly ['session'],", "  readonly ['session', 'chamberProjectionRefresh'],"),
      edit(
        '    hooks: { session: binding.session },',
        `    hooks: {
      session: binding.session,
      chamberProjectionRefresh: binding.session.projections.chamberProjectionRefresh(),
    },`,
      ),
    ],
  ),
  composerPatch(
    'chat',
    'chat/StatsPills.tsx',
    reconnectReason,
    'Remove when the composer statistics survive a pending baseline without masking an absent metric.',
    [
      edit(
        "import { createPortal } from 'react-dom'",
        `import { createPortal } from 'react-dom'
${refreshDisplay}`,
      ),
      edit(
        '  useProjection: UseProjection',
        "  useProjection: UseProjection\n  useChamberProjectionRefresh: ChatViewSlotProps['useChamberProjectionRefresh']",
      ),
      ...[
        ['ActivityPill', 'stats', 'sessionStats'],
        ['UsagePill', 'usage', 'tokenUsage'],
      ].flatMap(([name, variable, key]) => [
        edit(`function ${name}({ useProjection,`, `function ${name}({ useProjection, useChamberProjectionRefresh,`),
        edit(
          `  const ${variable} = useProjection('${key}')`,
          `  const ${variable} = useRefreshDisplay(useProjection, useProjection('${key}'), useChamberProjectionRefresh(value => value))`,
        ),
      ]),
    ],
  ),
  composerPatch(
    'conversation',
    'skeleton/ContextMeter.tsx',
    reconnectReason,
    'Remove when a refreshing context reading remains visible until capacity is known again.',
    [
      edit(
        "import { contextOccupancy } from '../context-occupancy.ts'",
        `import { contextOccupancy } from '../context-occupancy.ts'
${refreshDisplay}`,
      ),
      edit(
        '  useProjection: UseProjection',
        "  useProjection: UseProjection\n  useChamberProjectionRefresh: ComposerBarProps['useChamberProjectionRefresh']",
      ),
      edit(
        'function ContextMeter({ useProjection,',
        'function ContextMeter({ useProjection, useChamberProjectionRefresh,',
      ),
      edit(
        "  const pressure = useProjection('contextPressure')\n  const breakdown = useProjection('contextBreakdown')",
        `  const chamberRefreshing = useChamberProjectionRefresh(value => value) === true
  const livePressure = useProjection('contextPressure')
  const pressure = useRefreshDisplay(useProjection, livePressure, chamberRefreshing)
  const breakdown = useRefreshDisplay(useProjection, useProjection('contextBreakdown'), chamberRefreshing && livePressure === undefined)`,
      ),
    ],
  ),
  composerPatch(
    'permission-presets',
    'catalog.ts',
    reconnectReason,
    'Remove once a catalog invalidated by generation loss is distinguishable from a failed read.',
    [
      edit(
        'export interface PermissionCatalogState {',
        'export interface PermissionCatalogState {\n  chamberReloading?: boolean\n  chamberGeneration?: number',
      ),
      edit(
        '    this.store.set({ value: null })\n    if (generationId',
        '    this.store.set({ value: null, chamberReloading: true })\n    if (generationId',
      ),
      edit(
        'this.store.set({ value: result.value })',
        'this.store.set({ value: result.value, chamberGeneration: generationId })',
      ),
    ],
  ),
  composerPatch(
    'permission-presets',
    'PermissionSelect.tsx',
    reconnectReason,
    'Remove when the permission seat can retain a read-only caption during a catalog or projection reset.',
    [
      edit(
        "import css from './PermissionSelect.module.css'",
        `import css from './PermissionSelect.module.css'
${refreshDisplay}`,
      ),
      edit(
        '  locked, select, usePermissionCatalog, useProjection, t,',
        '  locked, select, usePermissionCatalog, useProjection, useChamberProjectionRefresh, t,',
      ),
      edit(
        '  const catalog = usePermissionCatalog(state => state.value)',
        `  const { value: catalog, chamberReloading, chamberGeneration } = usePermissionCatalog(state => state)
  const refreshing = useChamberProjectionRefresh(value => value)
  const live = selection !== undefined && catalog !== null
  const display = useRefreshDisplay(useProjection, live ? {
    value: selection.currentValue,
    option: catalog.options.find(option => option.value === selection.currentValue),
  } : undefined, (selection !== undefined || refreshing) && (catalog !== null || chamberReloading === true))`,
      ),
      // A command can outlive both the catalog it came from and a later pick
      // of the same preset. Only its own request may clear its pending label.
      edit(
        '  const [pick, setPick] = useState<string | null>(null)',
        `  const [request, setRequest] = useState<{ id: string; generation: number; owner: typeof useProjection } | null>(null)
  const pick = request?.owner === useProjection && request.generation === chamberGeneration ? request.id : null`,
      ),
      edit(
        '    setPick(id)',
        `    if (chamberGeneration === undefined) return
    const pending = { id, generation: chamberGeneration, owner: useProjection }
    setRequest(pending)`,
      ),
      edit(
        '      .then(() => { setPick(null) })\n  }, [select])',
        '      .then(() => setRequest(active => active === pending ? null : active))\n  }, [select, chamberGeneration, useProjection])',
      ),
      edit('    if (selection === undefined) return', '    if (!live) return'),
      edit('  }, [selection, submit])', '  }, [live, selection, submit])'),
      edit(
        `  if (selection === undefined || catalog === null) return null

  const currentValue = pick !== null && catalog.options.some(option => option.value === pick)
    ? pick : selection.currentValue
  const current = catalog.options.find(option => option.value === currentValue)`,
        `  if (display === undefined) return null

  const picked = live && pick !== null ? catalog.options.find(option => option.value === pick) : undefined
  const current = picked ?? display.option
  const currentValue = picked?.value ?? display.value`,
      ),
      edit(
        '  const items: MenuEntry[] = catalog.options.map',
        '  const items: MenuEntry[] = (live ? catalog.options : []).map',
      ),
      edit('        open={open}', '        open={open && live}'),
      edit(
        '            disabled={locked || busy}',
        `            aria-busy={!live}
            data-chamber-refreshing={!live && !locked && !busy ? '' : undefined}
            disabled={locked || busy || !live}`,
      ),
      edit('      {confirmation !== null && (', '      {live && confirmation !== null && ('),
    ],
  ),
  composerPatch(
    'model-selection',
    'service.ts',
    'The private model directory and prompt service issue independent requests. A delayed selection can still be pending at the first prompt dispatch. On delayed links a prompt can use the previous model. Track only active writes on the exact live session and invalidate waiting prompts on reset. A rejected switch keeps the dependent message unsent.',
    'Remove when the official directory and session share a model selection barrier.',
    [
      edit(
        service,
        `${service}\nimport { ModelWrites, type PromptConnection } from '@dsh-chamber/renderer/model-order'\nimport { RemoteError } from '@deepseek-ai/dsh-typert-protocol'`,
      ),
      edit('interface LiveState {', 'interface LiveState {\n  readonly chamberModelWrites: ModelWrites'),
      edit(
        'live: LiveState = { directories:',
        'live: LiveState = { chamberModelWrites: new ModelWrites(), directories:',
      ),
      edit(
        '      this.catalog.resetGeneration()',
        '      this.live.chamberModelWrites.reset()\n      this.catalog.resetGeneration()',
      ),
      edit(
        '      (selection) => {',
        "      async (selection) => await live.chamberModelWrites.select(binding.session, this.ctx.get('connection') as PromptConnection, () => {",
      ),
      edit(
        '      },\n      sessionId,',
        "      }) ?? { ok: false as const, error: new RemoteError('gateway/cancelled', 'Model selection superseded', {}) },\n      sessionId,",
      ),
      edit(
        '      directory.dispose()',
        '      live.chamberModelWrites.release(binding.session)\n      directory.dispose()',
      ),
    ],
  ),
  composerPatch(
    'conversation',
    'service.ts',
    'Capture the model dependency before the private send path yields. Registration and local echo remain immediate. A failed switch abandons the unsent echo through the existing serialization error path. Only the affected session waits.',
    'Remove when prompt admission itself observes pending model selections.',
    [
      edit(
        service,
        `${service}\nimport { capturePrompt, type PromptConnection } from '@dsh-chamber/renderer/model-order'`,
      ),
      edit(
        "    const session = this.scopedSession('send')",
        `    const session = this.scopedSession('send')
    const ticket = capturePrompt(session, this.ctx.get('connection') as PromptConnection)
    if (ticket.waiting) await ticket.confirmForPrompt()
    ticket.assertCurrent()`,
      ),
      edit(
        '    const submission = session.beginSubmission({',
        `    const ticket = capturePrompt(session, this.ctx.get('connection') as PromptConnection, signal)
    const submission = session.beginSubmission({`,
      ),
      edit(
        '      content = [...uploaded,',
        `      if (ticket.waiting) await ticket.confirmForPrompt()
      ticket.assertCurrent()
      content = [...uploaded,`,
      ),
    ],
  ),
  composerPatch(
    'conversation',
    'input/hub.ts',
    'A delayed rejection can arrive while the next draft is nonempty. Losing the session scope then discards the only in-memory copy of the refused message. Extend the existing connection-free draft hold until disposition. Only real attachments get unload warnings. Bind model ordering before slow reference serialization.',
    'Remove when the upstream hub retains unconfirmed drafts and orders all prompt types against model selection.',
    [
      edit(
        "import { SessionInputShell } from './facade.ts'",
        `import { SessionInputShell } from './facade.ts'
import { draftState } from '@dsh-chamber/renderer/outgoing-draft'
import { capturePrompt, orderSerializedPrompt, type PromptConnection } from '@dsh-chamber/renderer/model-order'`,
      ),
      edit(
        '  return input.attachmentIds.length > 0 && !session.removed',
        `  const { chamberTyping, chamberUnconfirmed } = draftState(input)
  return !session.removed && (input.attachmentIds.length > 0 || chamberTyping === true || chamberUnconfirmed !== undefined)`,
      ),
      edit(
        '      actx,\n      submissionState:',
        `      actx,
      chamberOrderPrompt: (prompt, signal) => orderSerializedPrompt(session, prompt, signal, this.rootCtx.get('connection') as PromptConnection),
      submissionState:`,
      ),
      edit(
        '      return session.prompt([], mode, signal)',
        `      try {
        capturePrompt(session, this.rootCtx.get('connection') as PromptConnection, signal).assertCurrent()
      } catch (error) {
        return Promise.reject(error)
      }
      return session.prompt([], mode, signal)`,
      ),
      edit(
        '      .filter(id => (sessions.retainInfo(id).getSnapshot().retainedBy.draft ?? 0) > 0)',
        `      .filter(id => {
        if ((sessions.retainInfo(id).getSnapshot().retainedBy.draft ?? 0) === 0) return false
        const binding = sessions.binding(id)
        return binding !== undefined && (this.shells.get(binding)?.snapshot.attachmentIds.length ?? 0) > 0
      })`,
      ),
    ],
  ),
  composerPatch(
    'conversation',
    'input/facade.ts',
    'The private send transaction freezes the whole editor until a host acknowledgement. A 380 ms RTT fixture kept typing locked for 383 ms even with the local echo. Detach only unchanged plain text after local admission. The official attempt still owns Send. Never clear a later draft on an early inbox echo or a late receipt. Keep an unconfirmed message separately when the editor is occupied.',
    'Remove when the official composer can edit a separate next draft during a pending submission.',
    [
      edit(
        "import { SubmitMachine } from './machine.ts'",
        `import { SubmitMachine } from './machine.ts'
import { OutgoingDraft } from '@dsh-chamber/renderer/outgoing-draft'`,
      ),
      edit(
        'export interface SessionInputDeps {',
        `export interface SessionInputDeps {
  chamberOrderPrompt?: (prompt: string | Promise<string>, signal: AbortSignal) => string | Promise<string>`,
      ),
      edit('    const prompt = serializeDraftPrompt(', '    const serialized = serializeDraftPrompt('),
      edit(
        '    const send = (text: string): void => {',
        `    const prompt = this.deps.chamberOrderPrompt?.(serialized, attempt.signal) ?? serialized
    const send = (text: string): void => {`,
      ),
      edit(
        '  private lastPublishedDraft:',
        '  private readonly outgoing = new OutgoingDraft<DraftSnapshot>(() => this.publish())\n  private lastPublishedDraft:',
      ),
      edit(
        '    this.persistDraft?.(this.draftSnapshot)',
        '    this.persistDraft?.(this.outgoing.savedDraft(this.draftSnapshot))',
      ),
      edit(
        '    const draft = this.draftSnapshot\n    if (draft !== this.lastPublishedDraft)',
        '    const draft = this.outgoing.savedDraft(this.draftSnapshot)\n    if (draft !== this.lastPublishedDraft)',
      ),
      edit(
        '    this.run(this.core.dispatch(ev))',
        `    const effects = this.core.dispatch(ev)
    if (ev.type === 'sink-settled' && this.outgoing.settle(
      ev.attempt, ev.ok, this.projection.clipboardText === '' && !this.editor.isComposing(),
      text => this.setDraft(text),
    )) {
      this.run(effects.filter(effect => effect.type !== 'commit-draft'))
      return
    }
    this.run(effects)`,
      ),
      edit(
        '      this.settleSink(attempt, this.deps.defaultSink(text, attachmentIds, mode, attempt.signal, () => { this.acceptSink(attempt) }))',
        `      this.settleSink(attempt, this.deps.defaultSink(text, attachmentIds, mode, attempt.signal, () => { this.acceptSink(attempt) }))
      this.draftEditor.afterUpdate(() => {
        if (this.core.sendingAttempt === attempt && this.outgoing.begin(attempt, this.draftSnapshot, this.editor.isComposing())) this.commitDraft(null)
      })`,
      ),
      edit('      phase: core.phase,', '      phase: core.phase,\n      ...this.outgoing.state(),'),
    ],
  ),
])

export const MODEL_FEEDBACK_EDITS = Object.freeze([
  edit(
    "import { pickerGroups } from './provider-order.ts'",
    `import { pickerGroups } from './provider-order.ts'
${refreshDisplay}`,
  ),
  edit('renderSlot, useProjection, useMobile,', 'renderSlot, useProjection, useChamberProjectionRefresh, useMobile,'),
  edit(
    "'locked' | 'useProjection' | 'useMobile'",
    "'locked' | 'useProjection' | 'useChamberProjectionRefresh' | 'useMobile'",
  ),
  edit('  const state = useSyncExternalStore(', '  const snapshot = useSyncExternalStore('),
  edit(
    "  const teamEnabled = useProjection('agentTeam',",
    `  const state = snapshot.pending === null ? snapshot : { ...snapshot, current: snapshot.pending }
  const teamEnabled = useProjection('agentTeam',`,
  ),
  // Only the model and effort rows use the per-session write queue. Keep the
  // pending indicator on the trigger and keep plugin actions locked until ACK.
  edit(
    '  const busy = pending !== null',
    `  const selecting = pending !== null
  const busy = locked
  const refreshing = useChamberProjectionRefresh(value => value)
  const hasSelection = useProjection('modelSelection', value => value !== undefined)
  // The session reset can precede the catalog reset. The directory still
  // exposes its last choice in this interval even though the projection is gone.
  const projectionPending = refreshing && !hasSelection
  const loading = projectionPending || (state.status === 'loading' && (!hasSelection || currentChoice === undefined))
  const trigger = useRefreshDisplay(directory,
    loading ? undefined : {
      choice: currentChoice && { provider: currentChoice.group.provider, model: currentChoice.model },
      effortLabel, teamEnabled,
    },
    loading && (refreshing || hasSelection), selecting)
  const triggerChoice = trigger?.choice
  const triggerEffort = trigger?.effortLabel
  const holding = projectionPending || (loading && trigger !== undefined)
  useLayoutEffect(() => {
    if (holding) setOpen(false)
  }, [holding])`,
  ),
  edit(
    "  const waiting = currentChoice === undefined && state.status === 'loading'",
    '  const waiting = loading && trigger === undefined',
  ),
  edit('    : currentChoice?.model.name', '    : triggerChoice?.model.name'),
  edit(
    '  const showTeam = teamEnabled && !waiting',
    '  const showTeam = (trigger?.teamEnabled ?? teamEnabled) && !waiting',
  ),
  edit(
    '  const triggerLabel = effortLabel === undefined ? modelLabel : `${modelLabel} · ${effortLabel}`',
    '  const triggerLabel = triggerEffort === undefined ? modelLabel : `${modelLabel} · ${triggerEffort}`',
  ),
  edit('  else if (currentChoice === undefined) triggerAria', '  else if (triggerChoice === undefined) triggerAria'),
  edit('  else if (showTeam || effortLabel === undefined)', '  else if (showTeam || triggerEffort === undefined)'),
  edit('model: modelLabel, effort: effortLabel', 'model: modelLabel, effort: triggerEffort'),
  edit(
    '        disabled={locked}',
    `        data-chamber-refreshing={holding && !locked ? showTeam ? 'team' : '' : undefined}
        disabled={locked || holding}`,
  ),
  edit('      {open && <Portal>', '      {open && !holding && <Portal>'),
  edit('    locked: locked || busy,', '    locked: locked || selecting,'),
  edit('        aria-busy={busy}', '        aria-busy={selecting || holding}'),
  edit('        {busy\n          ? <StateDot', '        {selecting\n          ? <StateDot'),
  edit(
    `    if (result.ok) {
      if (rootRef.current !== null) closeAfterSelection()
      return
    }`,
    "    if (result.ok || directory.getSnapshot().status !== 'error') return",
  ),
  edit(
    `    // Disabled option rows cannot retain focus while a selection is pending.
    setSelectionFocus(true)
    triggerRef.current?.focus()
    void select(selection).then(settleSelection)`,
    `    closeAfterSelection()
    void select(selection).then(settleSelection)`,
  ),
])

export const NEXT_DRAFT_EDITS = Object.freeze([
  edit('  useProjection, sessionId, variant,', '  useProjection, useChamberProjectionRefresh, sessionId, variant,'),
  edit(
    '<ContextMeter useProjection={useProjection}',
    '<ContextMeter useChamberProjectionRefresh={useChamberProjectionRefresh} useProjection={useProjection}',
  ),
  edit(
    "import { DraftEditor } from '../input/editor/DraftEditor.tsx'",
    `import { DraftEditor } from '../input/editor/DraftEditor.tsx'
import { draftState } from '@dsh-chamber/renderer/outgoing-draft'
import { UnconfirmedDraft } from '@dsh-chamber/renderer/unconfirmed-draft'`,
  ),
  edit(
    '  const modelSeatLocked = removed || inert || !live',
    "  const modelSeatLocked = removed || inert || !live || input?.phase === 'sending'",
  ),
  edit(
    '  const editable = live && !locked && !machineBusy',
    `  const { chamberTyping, chamberUnconfirmed } = draftState(input)
  const editable = live && !locked && (!machineBusy || chamberTyping === true)`,
  ),
  edit(
    '  gate.current = {\n    locked, machineBusy, canSteerQueue,',
    '  gate.current = {\n    locked, machineBusy: machineBusy && !chamberTyping, canSteerQueue,',
  ),
  edit(
    '        <DraftEditor\n',
    '        {chamberUnconfirmed && <UnconfirmedDraft draft={chamberUnconfirmed} />}\n        <DraftEditor\n',
  ),
])
