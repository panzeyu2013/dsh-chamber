/** Pinned keyboard DOM edits for modal invalidation and native browser replay. */
export const SHORTCUT_DOM_EDITS = Object.freeze([
  Object.freeze({
    expect: "import type { ShortcutPlatform, ShortcutRuntime } from '../protocol.ts'",
    replace: "import type { ShortcutCommandId, ShortcutPlatform, ShortcutRuntime } from '../protocol.ts'",
  }),
  Object.freeze({
    expect: "Pick<ShortcutRegistry, 'dispatch' | 'runtime' | 'platform'>",
    replace: "Pick<ShortcutRegistry, 'dispatch' | 'invoke' | 'runtime' | 'platform'>",
  }),
  Object.freeze({
    expect:
      "    const context: ShortcutContext = { region, modal: top === undefined ? null : top.dataset.shortcutModal ?? 'other', target: element }",
    replace: `    const context: ShortcutContext = { region, modal: top === undefined ? null : top.dataset.shortcutModal ?? 'other', target: element }
    const guestReplay = event.isTrusted === false && element?.matches('[data-chamber-browser-tab]') === true
    if (guestReplay && element?.closest('[hidden], [inert]')) return
    const pageCommand = (event as KeyboardEvent & { chamberPageCommand?: string }).chamberPageCommand
    if (guestReplay && (pageCommand === 'page.close' || pageCommand === 'page.refresh')) {
      shortcuts.invoke(pageCommand as ShortcutCommandId, context)
      return
    }`,
  }),
  Object.freeze({
    expect: '    if (native) return\n    shortcuts.dispatch',
    replace: '    if (native && !guestReplay) return\n    shortcuts.dispatch',
  }),
  Object.freeze({
    expect: `  const changedModals = (records: MutationRecord[]): void => {
    if (records.length > 0) dialogs = undefined
    if (records.some(record => record.type === 'attributes'
      ? record.attributeName === 'data-menu-popup' || record.oldValue === 'dialog' || record.oldValue === 'true' || containsModal(record.target)
      : [...record.addedNodes, ...record.removedNodes].some(containsModal))) reset()
  }`,
    replace: `  const changedModals = (records: MutationRecord[]): void => {
    // chamber patch: only a record that can change the modal set invalidates the cache.
    // Upstream cleared it on EVERY mutation, re-running the full-document modal query
    // per keystroke while a streaming conversation keeps the DOM dirty.
    const modalChanged = records.some(record => record.type === 'attributes'
      ? record.attributeName === 'data-menu-popup' || record.oldValue === 'dialog' || record.oldValue === 'true' || record.oldValue === 'menu' || containsModal(record.target)
      : [...record.addedNodes, ...record.removedNodes].some(containsModal))
    if (!modalChanged) return
    dialogs = undefined
    reset()
  }`,
  }),
  Object.freeze({
    expect:
      '/**\n * Install document composition tracking, modal-cache invalidation, and dispatch after local handlers.',
    replace:
      '/** chamber patch marker (verify-vendor-patch-applied.mjs): the modal cache is invalidated\n * only by records that can change the modal set (upstream cleared it on every mutation). */\n;(globalThis as { __dshChamberShortcutModalCache?: number }).__dshChamberShortcutModalCache = 1\n' +
      '/**\n * Install document composition tracking, modal-cache invalidation, and dispatch after local handlers.',
  }),
])
