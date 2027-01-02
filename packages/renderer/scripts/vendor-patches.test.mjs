/**
 * Vendor patch registry tests (design 09 §3.6).
 *
 * These run against the REAL pinned vendor source, so they fail the moment an
 * upstream anchor drifts (the same condition C9 of
 * verify-upstream-touchpoints.mjs reports before a pin bump).
 *
 * Every patch that rewrites or inserts LOGIC is covered by an EXECUTION test:
 * esbuild transforms the patched source (never a hand copy), the replacement
 * body runs, and the assertion is on observed behaviour (URLs handed to fetch,
 * props reaching the child component, flush timestamps under a simulated
 * stream) instead of substrings. Each execution test runs the SAME behaviour
 * check against the unpatched upstream body as its negative control, proving
 * the old defect is red. CSS has no executable body; the sweep test therefore
 * PARSES the keyframes and asserts the animated property set.
 *
 * The artifact-side markers (verify-vendor-patch-applied.mjs) are pinned for
 * every registered patch: one present marker per vendor file, and each of the five
 * route-bound markers is judged inside the chunk declaring its route.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { API } from 'typescript/unstable/sync'
import { isRecord } from '@dsh-chamber/dsh-chamber-wire/json-guards'
import {
  applyVendorPatches, checkRetiredPatches, checkVendorPatchSources, countSourcemapSegments,
  decodeSourcemapMappings, probeVendorPatchRetirement, RETIRED_PATCHES, VENDOR_PATCHES,
  vendorPatchRegistryProblems,
} from './vendor-patches.mjs'
import {
  VENDOR_PATCH_MARKERS,
  checkVendorPatchBundle,
  checkVendorPatchSourcemaps,
} from './verify-vendor-patch-applied.mjs'
import { collectVendorDiagnostics } from './verify-vendor-types.mjs'
import { resolveVendorSource, vendorTypePaths } from './vendor-source-resolution.mjs'
// The composite transforms only what its graph imports; the patch registry asserts
// every patched package is covered here before the build can fail on a dead patch.
import { CHAMBER_COVERED_IDS } from '../src/chamber-covered.ts'
import { MARKDOWN_PLAIN_TEXT, SettledMarkdownQueue } from '../src/settled-markdown-queue.ts'

// esbuild is resolved through the renderer's vite tree (the build scripts do
// the same) so the patched TypeScript bodies can be evaluated as JS.
const requireFromRenderer = createRequire(new URL('../package.json', import.meta.url))
const esbuild = await import(
  pathToFileURL(createRequire(requireFromRenderer.resolve('vite')).resolve('esbuild')).href
)

const NL = String.fromCharCode(10)
const BT = String.fromCharCode(96)
const VENDOR = fileURLToPath(new URL('../../../vendor/harness-packages/@deepseek-ai/', import.meta.url))

/** Real pinned vendor files. */
const FILES = {
  chatFlow: VENDOR + 'dsh-client-ui-chat/src/client/chat/ChatFlow.tsx',
  chatGroupSeat: VENDOR + 'dsh-client-ui-chat/src/client/chat/ChatGroupSeat.tsx',
  chatSnapshotBuilder: VENDOR + 'dsh-client-ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts',
  conversationLocationIndex: VENDOR + 'dsh-client-ui-conversation/src/client/conversation/location-index.ts',
  trajectoryAssembler: VENDOR + 'dsh-client-ui-conversation/src/client/conversation/assembler.ts',
  sessionManager: VENDOR + 'dsh-api-session-controller/src/client/sessions/manager.ts',
  projectionStore: VENDOR + 'dsh-api-session-controller/src/client/sessions/projection-store.ts',
  uiSession: VENDOR + 'dsh-client-ui-session/src/client/index.ts',
  statsPills: VENDOR + 'dsh-client-ui-chat/src/client/chat/StatsPills.tsx',
  contextMeter: VENDOR + 'dsh-client-ui-conversation/src/client/skeleton/ContextMeter.tsx',
  permissionCatalog: VENDOR + 'dsh-client-ui-permission-presets/src/client/catalog.ts',
  permissionSelect: VENDOR + 'dsh-client-ui-permission-presets/src/client/PermissionSelect.tsx',
  sessionService: VENDOR + 'dsh-api-session-controller/src/client/sessions/service.ts',
  followOpen: VENDOR + 'dsh-api-session-controller/src/client/sessions/session.ts',
  chatApply: VENDOR + 'dsh-client-ui-chat/src/client/apply.ts',
  sessionTransport: VENDOR + 'dsh-api-session-controller/src/client/transport.ts',
  foldHidden: VENDOR + 'dsh-client-ui-chat/src/client/chat/searchable-hidden.ts',
  markdown: VENDOR + 'dsh-client-ui-chat/src/client/chat/AssistantMarkdown.tsx',
  account: VENDOR + 'dsh-client-ui-settings-account/src/client/index.ts',
  models: VENDOR + 'dsh-client-ui-settings-models/src/client/index.ts',
  settingsEntry: VENDOR + 'dsh-client-ui-settings-general/src/client/index.ts',
  layoutIndex: VENDOR + 'dsh-client-ui-layout/src/client/index.ts',
  attachmentDrop: VENDOR + 'dsh-client-ui-attachment/src/client/drop-events.ts',
  sidebarChat: VENDOR + 'dsh-client-ui-subagent/src/client/sidebar-chat/index.tsx',
  attachmentComponent: VENDOR + 'dsh-client-ui-attachment/src/client/ComposerAttachments.tsx',
  nodeView: VENDOR + 'dsh-client-ui-chat/src/client/chat/AssistantNodeView.tsx',
  chatView: VENDOR + 'dsh-client-ui-chat/src/client/chat/ChatView.tsx',
  upload: VENDOR + 'dsh-client-file-upload/src/client/runtime.ts',
  fileDragIndex: VENDOR + 'dsh-client-ui-file-drag/src/client/index.ts',
  presentOpen: VENDOR + 'dsh-client-ui-deliverables/src/client/present-open.ts',
  deliverablesIndex: VENDOR + 'dsh-client-ui-deliverables/src/client/index.ts',
  fileMenus: VENDOR + 'dsh-client-ui-file-actions/src/client/context-menus.tsx',
  deliverables: VENDOR + 'dsh-client-ui-deliverables/src/client/Deliverables.tsx',
  reviewTab: VENDOR + 'dsh-client-ui-deliverables/src/client/ReviewTab.tsx',
  hostReadStore: VENDOR + 'dsh-client-ui-deliverables/src/client/host-read-store.ts',
  exportController: VENDOR + 'dsh-session-log-export/src/client/controller.ts',
  exportIndex: VENDOR + 'dsh-session-log-export/src/client/index.ts',
  assembly: VENDOR + 'dsh-client-ui-conversation/src/client/conversation/assembly.ts',
  reading: VENDOR + 'dsh-client-ui-chat/src/client/chat/use-chat-reading.ts',
  chatNavigation: VENDOR + 'dsh-client-ui-chat/src/client/chat/use-chat-navigation.ts',
  chatScroll: VENDOR + 'dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts',
  workspaceModel: VENDOR + 'dsh-api-workspace-controller/src/client/model.ts',
  workspaceNavigation: VENDOR + 'dsh-client-ui-workspace/src/client/navigation.ts',
  workspaceIndex: VENDOR + 'dsh-client-ui-workspace/src/client/index.ts',
  // ui-theme styles.ts is RETIRED at alpha.1 (upstream replaced the inline-import
  // style-tag installer with bundle CSS imports; see RETIRED_PATCHES). Those module
  // resources are installed by the per-renderer DocumentStyles, which the
  // document-styles page-global entry dedupes for N-ctx.
  iconSprite: VENDOR + 'dsh-client-ui-theme/src/client/icon-sprite.ts',
  documentStyles: VENDOR + 'dsh-client-ui-renderer/src/client/styles/document-styles.ts',
  scopedSlots: VENDOR + 'dsh-client-ui-renderer/src/client/scoped-slots.tsx',
  menu: VENDOR + 'dsh-client-ui-primitives/src/client/Menu.tsx',
  tooltip: VENDOR + 'dsh-client-ui-primitives/src/client/Tooltip.tsx',
  hoverCard: VENDOR + 'dsh-client-ui-primitives/src/client/HoverCard.tsx',
  documentViewport: VENDOR + 'dsh-client-ui-renderer/src/client/document-viewport.ts',
  themePresenter: VENDOR + 'dsh-client-ui-layout/src/client/theme-presenter.ts',
  chatViewport: VENDOR + 'dsh-client-ui-chat/src/client/chat/use-chat-viewport.ts',
  reasoningRow: VENDOR + 'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx',
  conversationContent: VENDOR + 'dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx',
  conversationMainPanel: VENDOR + 'dsh-client-ui-conversation/src/client/skeleton/ConversationMainPanel.tsx',
  modelService: VENDOR + 'dsh-client-ui-model-selection/src/client/service.ts',
  promptService: VENDOR + 'dsh-client-ui-conversation/src/client/service.ts',
  inputHub: VENDOR + 'dsh-client-ui-conversation/src/client/input/hub.ts',
  inputFacade: VENDOR + 'dsh-client-ui-conversation/src/client/input/facade.ts',
  conversationInputBar: VENDOR + 'dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx',
  modelSelect: VENDOR + 'dsh-client-ui-model-selection/src/client/ModelSelect.tsx',
  markdownText: VENDOR + 'dsh-client-ui-primitives/src/client/markdown/MarkdownText.tsx',
  shortcutsNative: VENDOR + 'dsh-client-shortcuts/src/client/native.ts',
  shortcutsDom: VENDOR + 'dsh-client-shortcuts/src/client/dom.ts',
  shortcutsIndex: VENDOR + 'dsh-client-shortcuts/src/client/index.ts',
}

/** Module ids in both forms: the symlinked vendor path and the realpath'd submodule path. */
const IDS = {
  themePresenter: '/x/vendor/harness-checkout/packages/client/ui-layout/src/client/theme-presenter.ts',
  layoutIndex: '/x/vendor/harness-checkout/packages/client/ui-layout/src/client/index.ts',
  layoutIndexLinked: '/x/node_modules/@deepseek-ai/dsh-client-ui-layout/src/client/index.ts',
  trajectoryAssembler: '/x/vendor/harness-checkout/packages/client/ui-conversation/src/client/conversation/assembler.ts',
  sessionManager: '/x/vendor/harness-checkout/packages/api/session-controller/src/client/sessions/manager.ts',
  projectionStore: '/x/vendor/harness-checkout/packages/api/session-controller/src/client/sessions/projection-store.ts',
  uiSession: '/x/vendor/harness-checkout/packages/client/ui-session/src/client/index.ts',
  statsPills: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/StatsPills.tsx',
  contextMeter: '/x/vendor/harness-checkout/packages/client/ui-conversation/src/client/skeleton/ContextMeter.tsx',
  permissionCatalog: '/x/vendor/harness-checkout/packages/client/ui-permission-presets/src/client/catalog.ts',
  permissionSelect: '/x/vendor/harness-checkout/packages/client/ui-permission-presets/src/client/PermissionSelect.tsx',
  sessionService: '/x/vendor/harness-checkout/packages/api/session-controller/src/client/sessions/service.ts',
  followOpen: '/x/vendor/harness-checkout/packages/api/session-controller/src/client/sessions/session.ts',
  chatApply: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/apply.ts',
  sessionTransport: '/x/vendor/harness-checkout/packages/api/session-controller/src/client/transport.ts',
  foldHidden: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/searchable-hidden.ts',
  markdown: '/x/node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/chat/AssistantMarkdown.tsx',
  // The renderer resolves vendor sources through realpathSync, so the id vite
  // reports is normally the SUBMODULE path (this is the form that matters).
  markdownReal: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/AssistantMarkdown.tsx',
  accountReal: '/x/vendor/harness-checkout/packages/client/ui-settings-account/src/client/index.ts',
  modelsReal: '/x/vendor/harness-checkout/packages/client/ui-settings-models/src/client/index.ts',
  settingsEntry: '/x/vendor/harness-checkout/packages/client/ui-settings-general/src/client/index.ts',
  attachmentDropReal: '/x/vendor/harness-checkout/packages/client/ui-attachment/src/client/drop-events.ts',
  sidebarChatReal: '/x/vendor/harness-checkout/packages/client/ui-subagent/src/client/sidebar-chat/index.tsx',
  attachmentComponentReal: '/x/vendor/harness-checkout/packages/client/ui-attachment/src/client/ComposerAttachments.tsx',
  nodeView: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/AssistantNodeView.tsx',
  chatViewReal: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/ChatView.tsx',
  uploadReal: '/x/vendor/harness-checkout/packages/client/file-upload/src/client/runtime.ts',
  fileDragIndex: '/x/vendor/harness-checkout/packages/client/ui-file-drag/src/client/index.ts',
  fileDragIndexLinked: '/x/node_modules/@deepseek-ai/dsh-client-ui-file-drag/src/client/index.ts',
  presentOpen: '/x/vendor/harness-checkout/packages/client/ui-deliverables/src/client/present-open.ts',
  deliverablesIndex: '/x/vendor/harness-checkout/packages/client/ui-deliverables/src/client/index.ts',
  fileMenus: '/x/vendor/harness-checkout/packages/client/ui-file-actions/src/client/context-menus.tsx',
  deliverablesReal: '/x/vendor/harness-checkout/packages/client/ui-deliverables/src/client/Deliverables.tsx',
  reviewTabReal: '/x/vendor/harness-checkout/packages/client/ui-deliverables/src/client/ReviewTab.tsx',
  hostReadStoreReal: '/x/vendor/harness-checkout/packages/client/ui-deliverables/src/client/host-read-store.ts',
  exportController: '/x/vendor/harness-checkout/packages/session-query/session-log-export/src/client/controller.ts',
  exportIndex: '/x/vendor/harness-checkout/packages/session-query/session-log-export/src/client/index.ts',
  assembly: '/x/vendor/harness-checkout/packages/client/ui-conversation/src/client/conversation/assembly.ts',
  workspaceModel: '/x/vendor/harness-checkout/packages/api/workspace-controller/src/client/model.ts',
  workspaceNavigation: '/x/vendor/harness-checkout/packages/client/ui-workspace/src/client/navigation.ts',
  workspaceIndex: '/x/vendor/harness-checkout/packages/client/ui-workspace/src/client/index.ts',
  readingReal: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/use-chat-reading.ts',
  chatNavigation: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/use-chat-navigation.ts',
  chatScroll: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/use-chat-scroll.ts',
  iconSpriteReal: '/x/vendor/harness-checkout/packages/client/ui-theme/src/client/icon-sprite.ts',
  documentStylesReal: '/x/vendor/harness-checkout/packages/client/ui-renderer/src/client/styles/document-styles.ts',
  documentViewportReal: '/x/vendor/harness-checkout/packages/client/ui-renderer/src/client/document-viewport.ts',
  chatViewportReal: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/use-chat-viewport.ts',
  reasoningRowReal: '/x/vendor/harness-checkout/packages/client/ui-chat/src/client/chat/ReasoningRow.tsx',
  conversationContentReal: '/x/vendor/harness-checkout/packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx',
  conversationMainPanelReal: '/x/vendor/harness-checkout/packages/client/ui-conversation/src/client/skeleton/ConversationMainPanel.tsx',
  modelServiceReal: '/x/vendor/harness-checkout/packages/client/ui-model-selection/src/client/service.ts',
  promptServiceReal: '/x/vendor/harness-checkout/packages/client/ui-conversation/src/client/service.ts',
  inputHubReal: '/x/vendor/harness-checkout/packages/client/ui-conversation/src/client/input/hub.ts',
  inputFacadeReal: '/x/vendor/harness-checkout/packages/client/ui-conversation/src/client/input/facade.ts',
  conversationInputBarReal: '/x/vendor/harness-checkout/packages/client/ui-conversation/src/client/skeleton/InputBar.tsx',
  modelSelectReal: '/x/vendor/harness-checkout/packages/client/ui-model-selection/src/client/ModelSelect.tsx',
  markdownTextReal: '/x/vendor/harness-checkout/packages/client/ui-primitives/src/client/markdown/MarkdownText.tsx',
  shortcutsNativeReal: '/x/vendor/harness-checkout/packages/client/shortcuts/src/client/native.ts',
  shortcutsDomReal: '/x/vendor/harness-checkout/packages/client/shortcuts/src/client/dom.ts',
  shortcutsIndexReal: '/x/vendor/harness-checkout/packages/client/shortcuts/src/client/index.ts',
}

test('all roots share an observed document viewport without reading during render', () => {
  const source = readFileSync(FILES.documentViewport, 'utf8')
  const { code } = applyVendorPatches(IDS.documentViewportReal, source)
  const viewportFor = evaluateSlice(code, { from: 'const documentViewports', binding: 'documentViewport' })
  let width = 900
  let widthReads = 0
  const resizeListeners = new Set()
  let rootResize
  let disconnects = 0
  const page = {
    documentElement: { get clientWidth() { widthReads += 1; return width }, clientHeight: 720 },
    defaultView: {
      addEventListener(type, callback) { assert.equal(type, 'resize'); resizeListeners.add(callback) },
      removeEventListener(type, callback) { assert.equal(type, 'resize'); resizeListeners.delete(callback) },
      ResizeObserver: class {
        constructor(callback) { rootResize = callback }
        observe(root) { assert.equal(root, page.documentElement) }
        disconnect() { disconnects += 1 }
      },
    },
  }
  const first = viewportFor(page)
  const other = viewportFor(page)
  assert.equal(first, other)
  const updates = []
  const offFirst = first.subscribe(() => { updates.push(first.getSnapshot()) })
  const offOther = other.subscribe(() => { updates.push(other.getSnapshot()) })
  assert.equal(resizeListeners.size, 1)
  assert.equal(first.getSnapshot(), other.getSnapshot())
  assert.equal(widthReads, 1, 'render-time reads use the snapshot')

  width = 880
  rootResize()
  assert.deepEqual(updates, [{ width: 880, height: 720 }, { width: 880, height: 720 }])
  assert.equal(widthReads, 2, 'one scrollbar observation measures once')
  resizeListeners.values().next().value()
  assert.equal(updates.length, 2, 'an equal observation does not publish')
  offFirst()
  assert.equal(resizeListeners.size, 1)
  offOther()
  assert.equal(resizeListeners.size, 0)
  assert.equal(disconnects, 1)
  width = 850
  assert.equal(first.getSnapshot().width, 850, 'an unobserved page keeps the on-demand read')
})

test('only a known nonblank main session starts loading with its composer docked', () => {
  const source = readFileSync(FILES.conversationMainPanel, 'utf8')
  const { code } = applyVendorPatches(IDS.conversationMainPanelReal, source)
  const Panel = evaluateSlice(code, {
    from: 'export function ConversationMainPanel',
    binding: 'ConversationMainPanel',
    loader: 'tsx',
    transform: { jsx: 'transform', jsxFactory: 'element' },
    params: {
      CONTENT_SLOTS: {},
      css: { root: 'root' },
      conversationPhase: () => 'blank',
      element: (_tag, props) => props,
    },
  })
  const render = (blank, openState = 'loading') => Panel({
    sessionId: 'target',
    useSession: select => select({ openState }),
    useConversation: select => select({}),
    useSessions: select => select({ byId: { target: blank === undefined ? undefined : { blank } } }),
    renderSlot: () => null,
    renderFactorySlot: () => null,
  })
  assert.deepEqual(render(false), { className: 'root', 'data-phase': 'active', 'data-chamber-history-loading': '' })
  assert.deepEqual(render(undefined), { className: 'root', 'data-phase': 'settling', 'data-chamber-history-loading': undefined })
  assert.deepEqual(render(true), { className: 'root', 'data-phase': 'hero', 'data-chamber-history-loading': undefined })
  assert.equal(render(false, 'error')['data-chamber-history-loading'], undefined)
})

/** Strip a leading export keyword so a sliced declaration can run inline. */
function unexport(code) {
  return code.replace(/^export /gm, '')
}

/**
 * esbuild-transform a slice of the PATCHED source and evaluate it, returning
 * one named binding. The slice is real patched code: a broken replacement body
 * reaches the assertions instead of being compared as a substring.
 * @param {string} code - patched module source.
 * @param {{ from: string, to?: string, loader?: string, params?: Record<string, unknown>, binding: string, transform?: object }} input slice + bindings.
 * @returns {unknown} the requested binding.
 */
function evaluateSlice(code, { from, to, loader = 'ts', params = {}, binding, transform = {} }) {
  const start = code.indexOf(from)
  assert.notEqual(start, -1, 'slice start marker not found: ' + from)
  const end = to === undefined ? code.length : code.indexOf(to, start)
  assert.notEqual(end, -1, 'slice end marker not found: ' + to)
  const js = esbuild.transformSync(unexport(code.slice(start, end)), { loader, ...transform }).code
  const names = Object.keys(params)
  return new Function(...names, js + NL + 'return ' + binding)(...names.map((name) => params[name]))
}

test('settings.open targets the owning Chamber shell and defers modal dismissal to the shared stack', () => {
  const source = readFileSync(FILES.settingsEntry, 'utf8')
  const patched = applyVendorPatches(IDS.settingsEntry, source).code
  function exercise(code, connected) {
    const calls = []
    let navigation
    const seat = { open: section => calls.push(section ?? 'chamber') }
    const command = evaluateSlice(code, {
      from: 'const disposeCommand = ctx.shortcuts.register(',
      to: 'const disposeSlot =',
      binding: 'disposeCommand',
      params: {
        ClientContext: {services: "reflect"},
        ctx: {
          reflect: { provide(name, value) { assert.equal(name, 'settingsNavigation'); navigation = value } },
          shortcuts: { register: command => command },
          get: name => connected && name === 'chamberSettingsNavigation' ? seat : undefined,
        },
        shellInstance: { actions: { open: () => calls.push('upstream'), openSection: () => calls.push('stock') } },
        document: {},
        closeTopModal: () => calls.push('close'),
      },
    })
    assert.equal(command.id, 'settings.open')
    assert.equal(command.resolve({ modal: 'another' }).status, 'blocked')
    command.resolve({ modal: null }).run()
    command.resolve({ modal: 'settings' }).run()
    navigation.open({ section: 'models' })
    return calls
  }
  assert.deepEqual(exercise(source, true), ['upstream', 'close', 'stock'])
  assert.deepEqual(exercise(patched, false), ['upstream', 'close', 'stock'])
  assert.deepEqual(exercise(patched, true), ['chamber', 'close', 'models'])
})

test('composer layout batches reads and uses expanded model demand without unfolding the live row', () => {
  const source = readFileSync(new URL('../src/composer-control-layout.ts', import.meta.url), 'utf8')
  const frames = new Map()
  const observed = new Set()
  let frameId = 0
  let measure
  let invalidate
  let isCompact = false
  let width = 315
  let sizeReads = 0
  const writes = []
  const box = value => ({ getBoundingClientRect: () => { sizeReads += 1; return { width: value() } } })
  const labels = box(() => 104)
  const glyph = box(() => 16)
  const modelQueries = []
  const model = {
    ...box(() => isCompact ? 40 : 128),
    querySelector: key => {
      modelQueries.push(key)
      if (key === '[data-chamber-model-glyph]') return glyph
      if (key === '[data-chamber-model-labels]') return labels
      return undefined
    },
  }
  const leading = box(() => 100)
  const trailing = box(() => isCompact ? 132 : 220)
  const row = {
    ...box(() => width),
    children: [leading, trailing],
    querySelector: () => model,
    hasAttribute: () => isCompact,
    toggleAttribute: (_name, next) => { writes.push(next); isCompact = next },
    ownerDocument: { fonts: { addEventListener: () => {}, removeEventListener: () => {} } },
  }
  const observe = evaluateSlice(source, {
    from: 'const COMPACT =',
    params: {
      requestAnimationFrame: callback => { frames.set(++frameId, callback); return frameId },
      cancelAnimationFrame: id => frames.delete(id),
      getComputedStyle: target => target === row
        ? { paddingLeft: '8', paddingRight: '8', columnGap: '12' }
        : { maxWidth: '360' },
      ResizeObserver: class {
        constructor(callback) { measure = callback }
        observe(target) { observed.add(target) }
        unobserve(target) { observed.delete(target) }
        disconnect() { observed.clear() }
      },
      MutationObserver: class {
        constructor(callback) { invalidate = callback }
        observe() {}
        disconnect() {}
      },
    },
    binding: 'observeControlRow',
  })
  const flushFrame = () => {
    const callbacks = [...frames.values()]
    frames.clear()
    callbacks.forEach(callback => callback())
  }
  const dispose = observe(row)
  measure()
  assert.deepEqual(writes, [], 'observer layout reading cannot toggle the live row')
  flushFrame()
  assert.deepEqual(writes, [true])
  measure()
  assert.ok(modelQueries.includes('[data-chamber-model-labels]'), 'the labels group is measured through its marker')
  assert.ok(modelQueries.includes('[data-chamber-model-glyph]'), 'the compact model glyph is measured through its marker')
  assert.equal(modelQueries.includes(':scope > svg'), false,
    'the trigger chevron/state dot is not a stable model-glyph selector')
  assert.equal(frames.size, 0, 'compact width still yields the same expanded demand')
  width = 370
  invalidate()
  invalidate()
  assert.equal(frames.size, 1, 'multiple mutations request one refreshed delivery')
  const readsBeforeRefresh = sizeReads
  flushFrame()
  assert.equal(sizeReads, readsBeforeRefresh, 'the invalidation frame does not force layout')
  assert.deepEqual(writes, [true])
  measure()
  flushFrame()
  assert.deepEqual(writes, [true, false])
  row.children = [trailing]
  measure()
  assert.equal(observed.has(leading), false, 'removed controls release their observation')
  invalidate()
  dispose()
  assert.equal(frames.size, 0)
  assert.equal(observed.size, 0)
})

test('a hidden source unmounts its composer input activity while keeping the composer', () => {
  const upstream = readFileSync(FILES.conversationInputBar, 'utf8')
  const patched = applyVendorPatches(IDS.conversationInputBarReal, upstream)
  assert.ok(patched)

  function composer(code, sourceId) {
    const row = code.indexOf('  const rowRef = useRef<HTMLDivElement | null>(null)')
    const observer = code.indexOf('  useLayoutEffect(() => {\n    const row = rowRef.current', row)
    const seat = /\{([^{}]*\? null : <div className=\{activity \? css\.activityExpanded : css\.activity\}>[\s\S]*?<\/div>)\}/u.exec(code)
    assert.ok(row >= 0 && observer > row && seat)
    const effects = []
    const listeners = new Set()
    const renderedActivity = Symbol('input activity')
    let activityVisible = true
    let painted
    const render = evaluateSlice(`function render() {
${code.slice(row, observer)}
return (${seat[1]})
}`, {
      from: 'function render()',
      loader: 'tsx',
      binding: 'render',
      params: {
        input: {}, sessionId: 'session', activity: false, css: {}, locked: false, setActivity: () => {},
        React: { createElement: (_tag, _props, child) => child },
        renderSlot: () => renderedActivity,
        useRef: () => ({ current: {
          closest: () => sourceId === undefined ? null : { dataset: { instance: sourceId } },
        } }),
        useState: () => [activityVisible, value => { activityVisible = value }],
        useLayoutEffect: effect => { effects.push(effect) },
        getPaintedSource: () => painted,
        subscribePaintedSource: listener => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
    })
    render()
    const dispose = effects.map(effect => effect())
    return {
      show: () => render() === renderedActivity,
      switchTo: next => { painted = next; for (const listener of listeners) listener() },
      unmount: () => {
        for (const cleanup of dispose) cleanup?.()
        assert.equal(listeners.size, 0)
      },
    }
  }

  const local = composer(patched.code, 'local')
  assert.equal(local.show(), true)
  local.switchTo('local')
  assert.equal(local.show(), true)
  local.switchTo('dsh-other')
  assert.equal(local.show(), false)
  local.switchTo('local')
  assert.equal(local.show(), true)
  local.unmount()

  const standalone = composer(patched.code, undefined)
  standalone.switchTo('dsh-other')
  assert.equal(standalone.show(), true)
  standalone.unmount()

  const original = composer(upstream, 'local')
  original.switchTo('dsh-other')
  assert.equal(original.show(), true, 'the upstream composer keeps the hidden activity mounted')
  original.unmount()
})

test('the conversation viewport reads its three dimensions before applying changed style tokens', () => {
  const raw = readFileSync(FILES.conversationContent, 'utf8')
  const patched = applyVendorPatches(IDS.conversationContentReal, raw)
  assert.ok(patched)
  const fixture = (code, from) => {
    const calls = []
    const style = { setProperty: name => calls.push(name) }
    const seat = { get offsetHeight() { calls.push('seat'); return 120 } }
    const scroller = {
      style,
      get clientHeight() { calls.push('height'); return 600 },
      get clientWidth() { calls.push('width'); return 900 },
    }
    const observer = evaluateSlice(code, {
      from, to: '    seatObserver.current.observe(seat)', binding: 'seatObserver.current',
      params: {
        seat, scroller, content: { style }, seatObserver: { current: null },
        ResizeObserver: class { constructor(deliver) { this.deliver = deliver } },
      },
    })
    return { calls, run: observer.deliver }
  }
  const baseline = fixture(raw, '    let width: number | undefined')
  baseline.run()
  assert.deepEqual(baseline.calls.slice(0, 4), ['seat', 'seat', '--dsh-composer-height', 'height'])
  const candidate = fixture(patched.code, '    let composerHeight: number | undefined')
  candidate.run()
  assert.deepEqual(candidate.calls, [
    'seat', 'height', 'width',
    '--dsh-composer-height', '--dsh-conversation-viewport-height', '--dsh-conversation-viewport-width',
  ])
  candidate.calls.length = 0
  candidate.run()
  assert.deepEqual(candidate.calls, ['seat', 'height', 'width'])
})

test('document theme writes only changed styles while preserving the palette and metadata', () => {
  const raw = readFileSync(FILES.themePresenter, 'utf8')
  const patched = applyVendorPatches(IDS.themePresenter, raw)
  assert.ok(patched)
  const snapshot = (scheme, size, tokens = {}) => ({
    preference: scheme,
    active: { colorScheme: scheme, tokens },
    fontSizes: { text: size, code: 14, terminal: 14 },
    fontFamilies: { text: '', code: '', terminal: '' },
  })
  const fixture = (code) => {
    const values = new Map([['--foreign-token', 'keep']])
    const writes = []
    const style = {
      colorScheme: '',
      getPropertyPriority: () => '',
      getPropertyValue: name => values.get(name) ?? '',
      setProperty(name, value) { values.set(name, value); writes.push(name) },
      removeProperty(name) { values.delete(name); writes.push(name) },
    }
    const attrs = new Map()
    const root = { style, getAttribute: name => attrs.get(name), setAttribute: (name, value) => attrs.set(name, value),
      removeAttribute: name => attrs.delete(name) }
    const body = {
      style,
      setAttribute(name) { attrs.set(name, '') },
      removeAttribute(name) { attrs.delete(name) },
      toggleAttribute(name, on) { if (on) attrs.set(name, ''); else attrs.delete(name) },
    }
    const meta = { content: '', isConnected: false, remove() { this.isConnected = false } }
    let reads = 0
    let observer
    let stylesheetColor
    const Presenter = evaluateSlice(code, {
      from: 'export const DARK_ATTRIBUTE', binding: 'ThemePresenter', params: {
        document: { documentElement: root, body, head: { append: node => { node.isConnected = true } }, createElement: () => meta },
        getComputedStyle: () => {
          reads++
          return { backgroundColor: stylesheetColor ?? (attrs.has('data-ds-dark-theme') ? 'dark' : 'light') }
        },
        MutationObserver: class { constructor(notify) { observer = notify } observe() {} disconnect() {} },
      },
    })
    const presenter = new Presenter()
    presenter.start()
    return {
      presenter, meta, values, writes, reads: () => reads,
      stylesheet: color => { stylesheetColor = color; observer([{ target: { nodeName: 'STYLE' } }]) },
    }
  }
  const old = fixture(raw)
  const current = fixture(patched.code)
  for (const arm of [old, current]) {
    arm.presenter.apply(snapshot('light', 14, { '--stable-token': 'same', '--old-token': 'delete' }))
    assert.equal(arm.meta.content, 'light', 'the first paint receives its theme color')
    arm.writes.length = 0
    arm.presenter.apply(snapshot('dark', 16, { '--stable-token': 'same' }))
  }
  assert.deepEqual(current.writes, ['--old-token', '--dsh-content-font-size'])
  assert.ok(old.writes.length > current.writes.length, 'the raw upstream writer reapplies unchanged values')
  assert.equal(current.reads(), 2, 'the computed color follows each actual theme switch')
  assert.equal(current.values.get('--dsh-content-font-size'), '16px', 'font and palette still change before paint')
  assert.equal(current.meta.content, 'dark', 'the meta agrees with the visible palette before paint')
  current.stylesheet('updated color')
  assert.equal(current.meta.content, 'updated color', 'a stylesheet installation refreshes the meta')
  current.presenter.dispose()
  assert.equal(current.meta.isConnected, false)
  assert.equal(current.values.get('--foreign-token'), 'keep')
})

/** The createSnapshotStore seam these modules import; enough for the controllers. */
function fakeSnapshotStore(initial) {
  let snapshot = initial
  return {
    getSnapshot: () => snapshot,
    set: (value) => { snapshot = value },
    update: (mutate) => {
      const draft = { ...snapshot }
      mutate(draft)
      snapshot = draft
    },
  }
}

test('layout retains live sidebar occupancy but writes widths only through shared view preferences', () => {
  const original = readFileSync(FILES.layoutIndex, 'utf8')
  const { code } = applyVendorPatches(IDS.layoutIndex, original)
  assert.match(original, /saveLayoutWidths\(instance, savedWidths\)/)
  assert.doesNotMatch(code, /saveLayoutWidths|savedWidths|disposeWidths|LAYOUT_WIDTHS_STORAGE_KEY|createSnapshotStore/)
  assert.match(code, /trackLayoutInstance\(instance\)/)
  assert.match(code, /sidebarOccupied: HostObservable<boolean>/)
  assert.match(code, /hooks: \{ foldedLandscape, sidebarOccupied \}/)
})

test('every registered patch anchor still matches the pinned vendor source exactly once', () => {
  const results = checkVendorPatchSources()
  assert.equal(results.length, VENDOR_PATCHES.length, 'one result per patch')
  for (const result of results) {
    assert.equal(result.ok, true, result.vendorFile + ': ' + result.detail)
  }
})

test('the patch resolves the file-API base through the per-entry base path', () => {
  const source = readFileSync(FILES.markdown, 'utf8')
  // Both id forms must select the patch: the symlinked vendor path and the
  // realpath'd submodule path (the one vite actually reports).
  const viaVendorPath = applyVendorPatches(IDS.markdown, source)
  const patched = applyVendorPatches(IDS.markdownReal, source)
  assert.notEqual(viaVendorPath, undefined, 'the @deepseek-ai id form must match')
  assert.equal(viaVendorPath.code, patched?.code, 'both id forms produce the same patch')
  assert.deepEqual(patched.applied, ['dsh-client-ui-chat/src/client/chat/AssistantMarkdown.tsx'])
  assert.ok(patched.code.includes('chamberFileApiBase?: string | undefined'), 'the root standard prop is declared')
  assert.ok(patched.code.includes('mentions, renderSlot, useGroupAction, t, chamberFileApiBase,'),
    'the prop is destructured after the alpha.2 parameter additions (renderSlot, useGroupAction)')
  // Behaviour: evaluate the patched memo with a recording resolver; the base it
  // hands the resolver must be this entry's own file-API directory.
  const start = patched.code.indexOf('  const pathImages = useMemo')
  const end = patched.code.indexOf(NL + '  const truncatedLabel =', start)
  assert.notEqual(start, -1)
  assert.notEqual(end, -1)
  const js = esbuild.transformSync(patched.code.slice(start, end) + NL + 'return pathImages', { loader: 'tsx' }).code
  // a4 wraps render-created handlers in useCallback; the resolver memo sits beside one.
  const makePathImages = new Function('useMemo', 'useCallback', 'localPathMediaUrl', 'document', 'chamberFileApiBase', 't', js)
  const resolverBase = (chamberFileApiBase, baseURI) => {
    let seen
    const pathImages = makePathImages(
      callback => callback(),
      callback => callback(),
      (base, value) => { seen = base; return 'resolved:' + value },
      { baseURI },
      chamberFileApiBase,
      () => '',
    )
    assert.equal(pathImages.resolve('/tmp/a.png'), 'resolved:/tmp/a.png')
    return seen
  }
  // Upstream fallback: no base path supplied (official-layout deployment).
  assert.equal(resolverBase(undefined, 'http://127.0.0.1:30800/'), 'http://127.0.0.1:30800/')
  // An empty chamber fact is the absent case: it must not become the origin root.
  assert.equal(resolverBase('', 'http://127.0.0.1:30800/'), 'http://127.0.0.1:30800/')
  // Chamber: the per-entry prefix becomes the resolver's directory.
  assert.equal(resolverBase('/api/i/local', 'http://127.0.0.1:30800/'), 'http://127.0.0.1:30800/api/i/local/')
})

test('the node view forwards the root standard prop into the markdown component (executed component)', () => {
  const source = readFileSync(FILES.nodeView, 'utf8')
  const patched = applyVendorPatches(IDS.nodeView, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-chat/src/client/chat/AssistantNodeView.tsx'])

  const makeComponent = (code) => {
    const rendered = []
    const React = {
      createElement: (type, props) => {
        const element = { type, props }
        rendered.push(element)
        return element
      },
    }
    const AssistantNodeView = evaluateSlice(code, {
      from: 'export const AssistantNodeView',
      loader: 'tsx',
      transform: { jsx: 'transform' },
      params: {
        React,
        memo: (component) => component,
        useCallback: (callback) => callback,
        useMemo: (factory) => factory(),
        AssistantMarkdown: function AssistantMarkdown() {},
      },
      binding: 'AssistantNodeView',
    })
    return { AssistantNodeView, rendered }
  }
  const props = (basePath) => ({
    node: {
      data: { blocks: [], status: 'settled', step: 1, finalNode: undefined },
      location: { kind: 'step', turn: { status: 'open' } },
    },
    groupPart: undefined,
    useDisclosure: undefined,
    useTurnData: () => undefined,
    turnProcess: undefined,
    openFile: () => {},
    loadImage: false,
    fileMentions: () => undefined,
    // 0.2.2: the node view reads the folded-replies policy through this hook.
    usePresentation: (select) => select({ foldedReplies: 'none' }),
    t: 't',
    // 0.2.2-alpha.3: the node view opens the context-menu bindings at render.
    sessionId: 'local',
    useContextMenu: () => ({ getTriggerProps: () => ({}) }),
    resolveFilePath: (path) => path,
    ...(basePath === undefined ? {} : { chamberFileApiBase: basePath }),
  })

  const patchedComponent = makeComponent(patched.code)
  patchedComponent.AssistantNodeView(props('/api/i/local'))
  assert.equal(patchedComponent.rendered.length, 1)
  assert.equal(patchedComponent.rendered[0].props.chamberFileApiBase, '/api/i/local',
    'the executed patched component must hand the root prop to AssistantMarkdown')
  // An official-layout caller without the prop keeps undefined (upstream shape).
  patchedComponent.rendered.length = 0
  patchedComponent.AssistantNodeView(props(undefined))
  assert.equal(patchedComponent.rendered[0].props.chamberFileApiBase, undefined)

  // Negative control: the same behaviour check against the unpatched component
  // must fail — the prop never reaches the child.
  const upstreamComponent = makeComponent(source)
  upstreamComponent.AssistantNodeView(props('/api/i/local'))
  assert.equal(upstreamComponent.rendered[0].props.chamberFileApiBase, undefined)
  assert.notEqual(upstreamComponent.rendered[0].props.chamberFileApiBase, '/api/i/local')
})

test('transcript window keeps admission before running status and steering after it', () => {
  const view = applyVendorPatches(IDS.chatViewReal, readFileSync(FILES.chatView, 'utf8')).code
  const flow = applyVendorPatches(FILES.chatFlow, readFileSync(FILES.chatFlow, 'utf8')).code
  assert.match(view, /entries, admittingInputs, pendingInputs, lastInputTurn, deferCollapse, chamberTranscript/)
  assert.match(view, /pendingInputs: visibleInputs/)
  assert.match(view, /\[\.\.\.admittingInputs, \.\.\.pendingInputs\]/)
  assert.match(flow, /\.\.\.rows, \.\.\.admittingRows,\s*<RunningStatus[\s\S]*?\.\.\.pendingRows,/)
})

test('the chat view file images resolve from the per-entry base path (executed memo)', () => {
  const source = readFileSync(FILES.chatView, 'utf8')
  const patched = applyVendorPatches(IDS.chatViewReal, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-chat/src/client/chat/ChatView.tsx'])
  assert.ok(patched.code.includes('useInteractionIds, dispatchInteraction, t, fileDrag, chamberFileApiBase,'), 'the prop is destructured out of the composed props')
  assert.ok(patched.code.includes('}), [chamberFileApiBase, directory, hostId, hostKnown, t, fileDrag, sessionId])'),
    'the memo depends on the base path (and keeps upstream\'s resolveWorkingDirectory dependency)')

  // Behaviour: evaluate the patched memo with a recording resolver; the base it
  // hands the resolver must be this entry's own file-API directory, and the
  // decoded path must stay unprefixed (the resolver owns the path, not the base).
  const baseFor = (code, deps, prop) => {
    const start = code.indexOf('  const fileImages = useMemo(() => ({')
    const end = code.indexOf(NL + '  ' + deps, start)
    assert.notEqual(start, -1)
    assert.notEqual(end, -1)
    const js = esbuild.transformSync(code.slice(start, end) + NL + '  ' + deps + NL + 'return fileImages', { loader: 'tsx' }).code
    const makeFileImages = new Function('useMemo', 'fileMediaUrl', 'resolveWorkspacePath', 'sessionFileAddress', 'document', 'directory', 't', 'chamberFileApiBase', 'fileDrag', 'sessionId', 'hostId', 'hostKnown', js)
    let seen
    const images = makeFileImages(
      (factory) => factory(),
      (base, path) => { seen = base + '|' + path; return seen },
      (_cwd, path) => path,
      (_sessionId, path) => path,
      { baseURI: 'http://127.0.0.1:30800/' },
      '/work',
      (key) => key,
      prop,
      {},
      'session-1', 'exec', true,
    )
    assert.equal(images.resolve('/tmp/a.png'), seen)
    return seen
  }
  // Upstream fallback: absent OR empty base keeps the document itself.
  assert.equal(baseFor(patched.code, '}), [chamberFileApiBase, directory, hostId, hostKnown, t, fileDrag, sessionId])', undefined), 'http://127.0.0.1:30800/|/tmp/a.png')
  assert.equal(baseFor(patched.code, '}), [chamberFileApiBase, directory, hostId, hostKnown, t, fileDrag, sessionId])', ''), 'http://127.0.0.1:30800/|/tmp/a.png',
    'an empty chamber fact stays document-relative, not origin-root')
  // Chamber: the per-entry prefix becomes the resolver's directory.
  assert.equal(baseFor(patched.code, '}), [chamberFileApiBase, directory, hostId, hostKnown, t, fileDrag, sessionId])', '/api/i/local'), 'http://127.0.0.1:30800/api/i/local/|/tmp/a.png')
  // Negative control: the unpatched memo ignores the prop entirely.
  assert.equal(baseFor(source, '}), [directory, hostId, hostKnown, t, fileDrag, sessionId])', '/api/i/local'), 'http://127.0.0.1:30800/|/tmp/a.png')
})


test('the file-upload patch routes the upload URL through the per-entry base path', async () => {
  const source = readFileSync(FILES.upload, 'utf8')
  const patched = applyVendorPatches(IDS.uploadReal, source)
  assert.notEqual(patched, undefined)
  assert.ok(
    patched.code.includes("function customTransport(customFetch: FileUploadFetch, basePath = ''): FileUploadTransport {"),
    'custom transport takes the prefix',
  )
  assert.ok(
    patched.code.includes("function workerTransport(basePath = ''): FileUploadTransport {"),
    'worker transport takes the prefix',
  )
  assert.ok(
    patched.code.includes('url: new URL(' + BT + '$' + '{basePath}$' + '{request.path}' + BT + ', document.baseURI).href,'),
    'the worker URL carries the prefix',
  )
  // Behaviour: evaluate the patched custom transport; its fetch receives the
  // prefixed document-relative path, and an empty prefix keeps upstream.
  const start = patched.code.indexOf('function customTransport')
  const end = patched.code.indexOf(NL + '}', start)
  const js = esbuild.transformSync(patched.code.slice(start, end + 2), { loader: 'ts' }).code
  const customTransport = new Function(js + NL + 'return customTransport')()
  let seen
  const fetchInput = async input => {
    seen = input
    return { status: 200, text: async () => '' }
  }
  const post = transport => transport.post({ path: 'api/session/uploadFileBinary?x=1', body: new Uint8Array() })
  await post(customTransport(fetchInput, '/api/i/local/'))
  assert.equal(seen, '/api/i/local/api/session/uploadFileBinary?x=1')
  await post(customTransport(fetchInput))
  assert.equal(seen, 'api/session/uploadFileBinary?x=1', 'no prefix keeps the upstream document-relative request')
})

test('the ui-deliverables controller prefixes both present routes (executed patched class)', async () => {
  const source = readFileSync(FILES.presentOpen, 'utf8')
  const patched = applyVendorPatches(IDS.presentOpen, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-deliverables/src/client/present-open.ts'])

  const makeController = (code, basePath) => {
    const calls = []
    const Controller = evaluateSlice(code, {
      // The controller file does not declare PRESENTED_SUCCESS_HOLD_MS; the class is
      // the stable slice root (its imports are supplied as params below).
      from: 'export class PresentedOpenController',
      params: {
        createSnapshotStore: fakeSnapshotStore,
        presentedFileUrl: (sessionId, seq, index) => 'api/present.open?sessionId=' + sessionId + '&seq=' + seq + '&index=' + index,
        changedFileUrl: (sessionId, seq, index) => 'api/present.changed?sessionId=' + sessionId + '&seq=' + seq + '&index=' + index,
        PRESENT_HOST_ROUTE: 'api/present.host',
        isPresentedHost: (value) => value !== null && typeof value === 'object',
        fetch: async (input, init) => {
          calls.push({ url: String(input), method: init?.method })
          return { ok: true, status: 200, json: async () => ({ name: 'host', available: true, fileManager: null }) }
        },
        AbortController,
        AbortSignal,
        setTimeout,
        clearTimeout,
      },
      binding: 'PresentedOpenController',
    })
    return { controller: new Controller(basePath), calls }
  }
  const EXPECTED_URLS = [
    '/api/i/local/api/present.host',
    '/api/i/local/api/present.open?sessionId=s1&seq=7&index=0',
    '/api/i/local/api/present.changed?sessionId=s1&seq=8&index=1',
  ]
  const expectPrefixed = (calls) => assert.deepEqual(calls.map((call) => call.url), EXPECTED_URLS)

  // The constructor normalizes the prefix once; both routes and the host read
  // go through it, and the POST carries the method.
  const prefixed = makeController(patched.code, '/api/i/local')
  await prefixed.controller.loadHost()
  await prefixed.controller.open('s1', 7, 0)
  await prefixed.controller.openChanged('s1', 8, 1)
  expectPrefixed(prefixed.calls)
  assert.deepEqual(prefixed.calls.map((call) => call.method), [undefined, 'POST', 'POST'])
  await prefixed.controller.dispose()

  // Upstream fallback: no base path supplied (official-layout deployment).
  const plain = makeController(patched.code)
  await plain.controller.open('s1', 7, 0)
  assert.equal(plain.calls[0].url, 'api/present.open?sessionId=s1&seq=7&index=0')
  await plain.controller.dispose()

  // Negative control: the SAME behaviour check against the unpatched body must
  // fail — even with the field planted (the pre-fix index assignment shape),
  // the upstream route builder ignores it.
  const upstream = makeController(source)
  upstream.controller.chamberFileApiBase = '/api/i/local/'
  await upstream.controller.loadHost()
  await upstream.controller.open('s1', 7, 0)
  await upstream.controller.openChanged('s1', 8, 1)
  assert.equal(upstream.calls[0].url, 'api/present.host', 'upstream ignores the planted prefix')
  assert.throws(
    () => expectPrefixed(upstream.calls),
    /strictly deep-equal|Expected values/,
    'the unpatched controller must not satisfy the prefixed-route behaviour',
  )
  await upstream.controller.dispose()
})

test('the session-log-export controller concatenates the prefixed route (executed patched class)', async () => {
  const source = readFileSync(FILES.exportController, 'utf8')
  const patched = applyVendorPatches(IDS.exportController, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-session-log-export/src/client/controller.ts'])

  const makeController = (code, base) => {
    const fetches = []
    const saves = []
    const Controller = evaluateSlice(code, {
      from: 'const INITIAL',
      params: {
        createSnapshotStore: fakeSnapshotStore,
        SESSION_LOG_EXPORT_ROUTE: 'api/session.export',
        downloadUrl: () => {},
      },
      binding: 'SessionLogDownloadController',
    })
    const controller = new Controller(
      async (input, init) => {
        fetches.push({ url: String(input), method: init?.method })
        return { ok: true, status: 200, text: async () => '' }
      },
      (url, filename) => saves.push({ url, filename }),
      base,
    )
    return { controller, fetches, saves }
  }
  const route = 'api/session.export?sessionId=s1&includeDescendants=true'
  const local = makeController(patched.code, '/api/i/local/')
  const remote = makeController(patched.code, '/api/i/remote/')
  const plain = makeController(patched.code)
  await Promise.all([local, remote, plain].map(({ controller }) => controller.download('s1')))
  for (const [result, prefix] of [[local, '/api/i/local/'], [remote, '/api/i/remote/'], [plain, '']]) {
    assert.deepEqual(result.fetches, [{ url: prefix + route, method: 'HEAD' }])
    assert.deepEqual(result.saves, [{ url: prefix + route, filename: 'dsh-session-s1.zip' }])
  }

  const upstream = makeController(source, '/api/i/local/')
  await upstream.controller.download('s1')
  assert.equal(upstream.fetches[0].url, route)
})

test('the patched index expressions hand the ctx fact to the controllers (executed statements)', async () => {
  const publicBase = '/api/i/dsh-remote'
  const sourceBoundBase = publicBase + '/_source/' + 'a'.repeat(64)
  const withBase = (chamberBasePath, chamberSourceBoundBasePath) => {
    const services = { chamberBasePath, chamberSourceBoundBasePath }
    return { get: (key) => services[key] }
  }
  // ui-deliverables: the apply body constructs the controller with the ctx fact
  // (undefined-safe), normalizing inside the controller.
  const deliverablesIndex = applyVendorPatches(IDS.deliverablesIndex, readFileSync(FILES.deliverablesIndex, 'utf8'))
  assert.notEqual(deliverablesIndex, undefined)
  const openerLine = deliverablesIndex.code.split(NL).find((line) => line.includes('const opener = new PresentedOpenController('))
  assert.notEqual(openerLine, undefined, 'the apply body constructs the opener')
  const openerJs = esbuild.transformSync(
    'const opener = ' + openerLine.replace(/^\s*const opener = /, ''),
    { loader: 'ts' },
  ).code
  const makeOpener = (basePath, boundPath) => {
    const seen = []
    class Controller {
      constructor(base) { seen.push(base) }
    }
    const ctx = withBase(basePath, boundPath)
    new Function('PresentedOpenController', 'ctx', openerJs + NL + 'return opener')(Controller, ctx)
    return seen[0]
  }
  assert.equal(makeOpener('/api/i/local'), '/api/i/local')
  assert.equal(makeOpener(publicBase, sourceBoundBase), sourceBoundBase)
  assert.equal(makeOpener(undefined), '', 'an absent chamber fact degrades to the official layout')
  assert.equal(makeOpener(''), '', 'an empty chamber fact stays document-relative, not origin-root')

  // session-log-export: apply binds the normalized prefix at construction.
  const exportIndex = applyVendorPatches(IDS.exportIndex, readFileSync(FILES.exportIndex, 'utf8'))
  assert.notEqual(exportIndex, undefined)
  const statements = exportIndex.code.split(NL)
    .filter((line) => line.includes("ctx.get('chamberBasePath')")
      || line.includes('new SessionLogDownloadController(')
      || line.includes('const chamberFileApiBase = chamberBasePath'))
  assert.equal(statements.length, 3)
  const constructJs = esbuild.transformSync(statements.join(NL), { loader: 'ts' }).code
  const exportArguments = (basePath, boundPath) => {
    let argumentsSeen
    class Controller {
      constructor(...args) { argumentsSeen = args }
    }
    const ctx = withBase(basePath, boundPath)
    new Function('ctx', 'SessionLogDownloadController', constructJs)(ctx, Controller)
    return argumentsSeen
  }
  assert.deepEqual(exportArguments('/api/i/local'), [undefined, undefined, '/api/i/local/'])
  assert.deepEqual(exportArguments(publicBase, sourceBoundBase), [undefined, undefined, sourceBoundBase + '/'])
  assert.deepEqual(exportArguments('/api/i/local///'), [undefined, undefined, '/api/i/local/'],
    'a trailing slash on the chamber fact never doubles the prefix')
  assert.deepEqual(exportArguments(undefined), [undefined, undefined, ''])
  assert.deepEqual(exportArguments(''), [undefined, undefined, ''])

  // K-1: the copy controller's fetcher prefixes the relative Markdown route
  // through the same normalized base (and strips duplicate leading slashes).
  const copyStart = exportIndex.code.indexOf('  const chamberBasePath = ')
  const copyEnd = exportIndex.code.indexOf(NL + "  ctx.provide('sessionLogDownload'", copyStart)
  assert.ok(copyStart !== -1 && copyEnd > copyStart, 'the copy fetcher sits between the base read and the first provide')
  const copyJs = esbuild.transformSync(exportIndex.code.slice(copyStart, copyEnd), { loader: 'ts' }).code
  const makeExport = (basePath, boundPath) => {
    const fetchCalls = []
    let downloadArgs
    let copyFetcher = 'unset'
    class DownloadController {
      constructor(...args) { downloadArgs = args }
    }
    class CopyController {
      constructor(fetcher) { copyFetcher = fetcher }
    }
    const ctx = withBase(basePath, boundPath)
    new Function('ctx', 'SessionLogDownloadController', 'SessionMarkdownCopyController', 'fetch', copyJs)(
      ctx, DownloadController, CopyController, async (input, init) => { fetchCalls.push({ input, init }); return { ok: true } })
    return { downloadArgs, copyFetcher, fetchCalls }
  }
  const sourceBound = publicBase + '/_source/' + 'a'.repeat(64)
  for (const [basePath, boundPath, prefix] of [
    ['/api/i/local', undefined, '/api/i/local/'],
    ['/api/i/local/', undefined, '/api/i/local/'],
    [publicBase, sourceBound, sourceBound + '/'],
  ]) {
    const exportRun = makeExport(basePath, boundPath)
    assert.deepEqual(exportRun.downloadArgs, [undefined, undefined, prefix])
    assert.equal(typeof exportRun.copyFetcher, 'function')
    await exportRun.copyFetcher('api/session.markdown?sessionId=s1', { signal: 's' })
    await exportRun.copyFetcher('/api/session.markdown?sessionId=s1', { signal: 's' })
    assert.deepEqual(exportRun.fetchCalls, [
      { input: prefix + 'api/session.markdown?sessionId=s1', init: { signal: 's' } },
      { input: prefix + 'api/session.markdown?sessionId=s1', init: { signal: 's' } },
    ], 'the copy route resolves through the per-entry prefix without a duplicate leading slash')
  }
  for (const empty of [['', undefined], [undefined, undefined]]) {
    const exportRun = makeExport(empty[0], empty[1])
    assert.deepEqual(exportRun.downloadArgs, [undefined, undefined, ''])
    assert.equal(exportRun.copyFetcher, undefined, 'no chamber base keeps the upstream fetch default')
  }

  // ui-deliverables stores: the inserted statements read and normalize the fact
  // for BOTH read stores (the wire URL only; the state key stays unprefixed).
  const storeLines = deliverablesIndex.code.split(NL).filter((line) => line.includes('chamberFileApiBase'))
  const declarations = deliverablesIndex.code.split(NL)
    .filter((line) => line.includes('const chamberBasePath') || line.includes('const chamberFileApiBase'))
  assert.equal(declarations.length, 2, 'the patch inserts the read and the normalized prefix')
  const storeDeclJs = esbuild.transformSync(declarations.join(NL), { loader: 'ts' }).code
  const storeBase = (basePath, boundPath) => {
    const ctx = withBase(basePath, boundPath)
    return new Function('ctx', storeDeclJs + NL + 'return chamberFileApiBase')(ctx)
  }
  assert.equal(storeBase('/api/i/local'), '/api/i/local/')
  assert.equal(storeBase(publicBase, sourceBoundBase), sourceBoundBase + '/')
  assert.equal(storeBase('/api/i/local///'), '/api/i/local/', 'trailing slashes are normalized before the prefix')
  assert.equal(storeBase(undefined), '', 'an absent chamber fact degrades to the official layout')
  assert.equal(storeBase(''), '', 'an empty chamber fact stays document-relative, not origin-root')
  assert.equal(storeLines.filter((line) => line.includes('.chamberFileApiBase = chamberFileApiBase')).length, 2,
    'both read stores receive the prefix')
})

/**
 * A minimal BoundConversation host: the fake feed drives the publication path
 * and every scheduled requestAnimationFrame is queued for the test to run, so
 * the flush timestamps of the REAL patched scheduler are observable.
 */
function schedulerHarness(code, { appendPublication = 'animation-frame' } = {}) {
  const start = code.indexOf('class BoundConversation')
  const end = code.indexOf('interface BindingRecord')
  assert.notEqual(start, -1)
  assert.notEqual(end, -1)
  const js = esbuild.transformSync(code.slice(start, end), { loader: 'ts' }).code
  let now = 1000
  const frames = []
  const timers = new Map()
  const flushes = []
  let token = 0
  const BoundConversation = new Function(
    'createSnapshotStore', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'setTimeout', 'clearTimeout',
    js + NL + 'return BoundConversation',
  )(
    () => ({ getSnapshot: () => ({}), set: () => {}, update: (mutate) => mutate({}) }),
    (callback) => { const id = ++token; frames.push({ id, callback }); return id },
    (id) => { const index = frames.findIndex(frame => frame.id === id); if (index >= 0) frames.splice(index, 1) },
    { now: () => now },
    (callback, delay) => { const id = ++token; timers.set(id, { callback, at: now + delay }); return id },
    (id) => { timers.delete(id) },
  )
  const assembler = {
    flush: () => { flushes.push(now); return true },
    openTurn: () => 1,
    activateTarget: () => false,
    activityTargets: () => [],
    replaceWindow: () => 'none',
    prepend: () => 'none',
    append: () => appendPublication,
    settleAssistant: () => 'immediate',
    rebuildRegistry: () => 'none',
  }
  let listener
  let revision = 0
  let eventWindow = { revision: 0, change: { kind: 'replace' }, entries: [], hasMore: false }
  const feed = {
    getSnapshot: () => eventWindow,
    subscribe: (callback) => { listener = callback; return () => { listener = undefined } },
  }
  // 0.2.3-alpha.1: the binding follows the window only while a reference retains the
  // `conversation` facet; the constructor takes the retention snapshot and `start()`
  // installs the feed subscription (previously the constructor did both).
  const retained = {
    getSnapshot: () => true,
    subscribe: () => () => {},
  }
  const binding = new BoundConversation(feed, assembler, retained)
  binding.start()
  // alpha.1's start() folds the retained window once (an initial flush); the scheduler
  // assertions below measure PUBLICATION-driven flushes only, so the baseline is cleared.
  flushes.length = 0
  frames.length = 0
  const emit = (attemptId = 'first-attempt', transient = true) => {
    revision += 1
    const entry = transient
      ? { type: 'transient', event: { type: 'assistant/live-chunk', seq: revision, data: { attemptId } } }
      : { type: 'durable', event: { type: 'plugin-event', seq: revision } }
    eventWindow = { revision, entries: [...eventWindow.entries, entry], change: { kind: 'append', entries: [entry] }, hasMore: false }
    listener()
  }
  const settle = () => {
    revision += 1
    eventWindow = { revision, entries: [], change: { kind: 'settle-assistant', attemptId: 'first-attempt' }, hasMore: false }
    listener()
  }
  const drive = () => {
    const frame = frames.shift()
    assert.notEqual(frame, undefined, 'no animation frame queued')
    frame.callback()
  }
  const advanceTimers = (value) => {
    now = value
    for (const [id, timer] of timers) {
      if (timer.at > now) continue
      timers.delete(id)
      timer.callback()
    }
  }
  return { frames, timers, flushes, emit, settle, drive, advanceTimers, binding, setNow: (value) => { now = value } }
}

function primeDenseScheduler(harness) {
  harness.emit()
  for (const at of [1008, 1016, 1024]) {
    harness.setNow(at)
    harness.emit()
    harness.drive()
  }
}

test('the conversation scheduler holds saturated streams to the 80 ms slice (executed patched body)', () => {
  const source = readFileSync(FILES.assembly, 'utf8')
  const patched = applyVendorPatches(IDS.assembly, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-conversation/src/client/conversation/assembly.ts'])

  const runStream = (code) => {
    const harness = schedulerHarness(code)
    primeDenseScheduler(harness)
    assert.equal(harness.flushes.length, 1, 'the first publication keeps the three-paint chain')
    let paints = 3
    for (let at = 1032; at <= 1200; at += 8) {
      harness.advanceTimers(at)
      harness.emit()
      if (harness.frames.length === 0) continue
      paints += 1
      harness.drive()
    }
    return { flushes: harness.flushes, paints }
  }

  const candidate = runStream(patched.code)
  assert.deepEqual(candidate.flushes, [1024, 1104, 1184])
  assert.equal(candidate.paints, 5, 'the scheduler does not request frames between dense publications')

  // Negative control: executing the SAME stream against the upstream body
  // keeps the one-chain-per-publication cadence and flushes inside the slice
  // window — exactly the defect this patch removes.
  const { flushes: upstreamFlushes } = runStream(source)
  assert.ok(upstreamFlushes.some((at) => at > 1024 && at < 1104),
    'upstream must flush inside the slice window: ' + JSON.stringify(upstreamFlushes))
  assert.ok(upstreamFlushes.length >= 7,
    'upstream (three paints per flush) must flush far more often: ' + JSON.stringify(upstreamFlushes))
})

test('a dense stream that pauses delivers the pending text on one fallback paint', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = schedulerHarness(code)
  primeDenseScheduler(harness)
  harness.setNow(1032)
  harness.emit()
  assert.equal(harness.frames.length, 0)
  assert.equal(harness.timers.size, 1)
  harness.advanceTimers(1115)
  assert.equal(harness.frames.length, 0)
  harness.advanceTimers(1116)
  assert.equal(harness.frames.length, 1)
  harness.setNow(1120)
  harness.drive()
  assert.deepEqual(harness.flushes, [1024, 1120])
  assert.equal(harness.timers.size + harness.frames.length, 0)
})

test('a non-stream frame publication keeps its ordinary paint cadence during a dense stream pause', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = schedulerHarness(code)
  primeDenseScheduler(harness)
  harness.setNow(1032)
  harness.emit()
  const oldDeadline = [...harness.timers.values()][0].callback
  harness.emit(undefined, false)
  assert.equal(harness.timers.size, 0)
  oldDeadline()
  for (const at of [1040, 1048]) {
    harness.setNow(at)
    harness.drive()
    assert.deepEqual(harness.flushes, [1024])
  }
  harness.setNow(1056)
  harness.drive()
  assert.deepEqual(harness.flushes, [1024, 1056])
})

test('settlement, a new attempt and disposal invalidate old deadlines', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  for (const settle of [false, true]) {
    const harness = schedulerHarness(code)
    primeDenseScheduler(harness)
    harness.setNow(1032)
    harness.emit()
    const oldDeadline = [...harness.timers.values()][0].callback
    if (settle) harness.settle()
    harness.setNow(1033)
    harness.emit('second-attempt')
    assert.equal(harness.timers.size, 0)
    oldDeadline()
    assert.equal(harness.frames.length, 1)
    const baseline = settle ? [1024, 1032] : [1024]
    for (const at of [1040, 1048]) {
      harness.setNow(at)
      harness.drive()
      assert.deepEqual(harness.flushes, baseline)
    }
    harness.setNow(1056)
    harness.drive()
    assert.deepEqual(harness.flushes, [...baseline, 1056], 'the first text of a fresh attempt still crosses three paints')
    harness.setNow(1060)
    harness.emit('second-attempt')
    const oldFrame = harness.frames[0].callback
    harness.binding.dispose()
    oldFrame()
    assert.deepEqual(harness.flushes, [...baseline, 1056])
    assert.equal(harness.timers.size + harness.frames.length, 0)
  }
})

test('immediate publications bypass the scheduler and cancel the pending frame (executed patched body)', () => {
  const source = readFileSync(FILES.assembly, 'utf8')
  const patched = applyVendorPatches(IDS.assembly, source)
  const harness = schedulerHarness(patched.code, { appendPublication: 'animation-frame' })
  harness.setNow(1000)
  harness.emit()
  assert.equal(harness.frames.length, 1, 'the animation-frame publication queued a frame')
  const immediate = schedulerHarness(patched.code, { appendPublication: 'immediate' })
  immediate.setNow(1000)
  immediate.emit()
  assert.deepEqual(immediate.flushes, [1000], 'immediate flushes synchronously')
  assert.equal(immediate.frames.length, 0, 'immediate never queues a paint')
})

/**
 * The follow sampler's settle path, driven through the PATCHED class: the
 * viewport reports a reader-attributed offset (inside or beyond the follow
 * tolerance) and the settle decides whether the tail is re-pinned.
 */
function readingHarness(code, { movedByReader, top, floor, animation, canObserveOpening = false,
  savedPosition = null, initialized = true, anchorAvailable = () => true, pendingMarkdown = () => false,
  viewportOverride }) {
  const metrics = { top, floor, height: 500 }
  const calls = { scrollToBottom: 0, openingObservations: 0, restored: [], saved: [], states: [] }
  const landingMeasurements = []
  const timers = new Map()
  let lastTimer = 1
  const scroll = { metrics, movedByReader }
  const follow = {
    following: true,
    animating: false,
    nearBottom: (value) => value.floor - value.top <= 24,
    sample(value, moved) {
      if (!this.animating && moved) this.following = this.nearBottom(value)
      return this.following
    },
    settle(value) {
      this.animating = false
      return this.sample(value, true)
    },
    setFollowing(value) { this.following = value },
  }
  const viewport = {
    readScroll: () => scroll,
    motion: { foldActive: () => false },
    requestOpeningObservation: () => {
      calls.openingObservations += 1
      return canObserveOpening
    },
    setOpeningMarkdown: () => {},
    restore: (position, historyStaged = false) => {
      calls.restored.push(position)
      if (pendingMarkdown()) return null
      if (anchorAvailable()) return { metrics, turn: 1, position }
      return historyStaged ? null : { metrics: { ...metrics, top: metrics.floor }, turn: null, position: null }
    },
    interruptFollow: () => { follow.animating = false },
    scrollToBottom: (_follow, _behavior, measured) => {
      calls.scrollToBottom += 1
      landingMeasurements.push(measured)
      return { metrics, turn: 1, position: null }
    },
    capturePosition: () => null,
    acknowledge: () => {},
    latestTurn: 1,
    readVisibleTurn: () => 1,
    ...viewportOverride,
  }
  const store = { read: () => savedPosition, save: position => calls.saved.push(position) }
  const ChatReading = evaluateSlice(code, {
    from: 'export class ChatReading {',
    to: 'export function useChatReading',
    binding: 'ChatReading',
    params: {
      ...animation,
      SCROLL_SAMPLE_INTERVAL_MS: 500,
      READER_INTENT_MS: 50,
      window: {
        setTimeout: (callback) => { const id = ++lastTimer; timers.set(id, callback); return id },
        clearTimeout: (id) => { timers.delete(id) },
      },
    },
  })
  const reading = new ChatReading(viewport, store, { initialized, followingTail: savedPosition === null }, (state) => { calls.states.push(state) }, follow)
  reading.sampleTimer = 1
  const expireSample = () => {
    const id = timers.has(reading.sampleTimer) ? reading.sampleTimer : timers.keys().next().value
    const callback = timers.get(id)
    timers.delete(id)
    callback()
  }
  return { reading, calls, scroll, landingMeasurements, expireSample }
}

function openingHarness(code, reading, input) {
  const content = { current: { input, applied: null, opened: false } }
  let events
  let pendingFrame
  let observations = 0
  const processContent = evaluateSlice(code, {
    from: '  const cancelOpeningFrame = useCallback',
    to: '  useLayoutEffect(() => {\n    const previous = content.current.input',
    binding: 'processContent',
    params: {
      content, reading, useCallback: callback => callback, useLayoutEffect: callback => callback(),
      cancelPendingFollow: () => {},
      afterNextPaint: callback => {
        pendingFrame = callback
        return () => { if (pendingFrame === callback) pendingFrame = undefined }
      },
      viewport: {
        connect: value => { events = value }, motion: { foldActive: () => false },
        requestOpeningObservation: () => { observations += 1 },
      },
      navigation: {
        reset: () => {}, contentCommitted: () => false, reconcile: () => {},
        readerSampled: () => {}, requestHistoryCheck: () => {},
      },
    },
  })
  return { processContent, content, events, observations: () => observations, paint: () => pendingFrame?.() }
}

test('cold opens and warm remounts reuse geometry after the commit', () => {
  const source = readFileSync(FILES.reading, 'utf8')
  const { code } = applyVendorPatches(IDS.readingReal, source)
  const scrollCode = applyVendorPatches(IDS.chatScroll, readFileSync(FILES.chatScroll, 'utf8')).code
  for (const fixture of ['cold', 'remount', 'paint fallback', 'input superseded']) {
    const { reading, scroll, calls, landingMeasurements } = readingHarness(code,
      { top: 1400, floor: 1400, movedByReader: false, initialized: false })
    reading.cancelPending()
    const input = { isOpen: fixture !== 'cold', historyStaged: false, order: ['tail'], steeringId: null, submissionId: null }
    const harness = openingHarness(scrollCode, reading, input)
    harness.processContent()
    if (fixture === 'cold') {
      harness.content.current.input = { ...input, isOpen: true }
      harness.processContent()
    }
    assert.equal(harness.observations(), 1)
    assert.equal(calls.scrollToBottom, 0, 'the React commit must not read and write the viewport')
    assert.equal(harness.content.current.opened, false)
    if (fixture === 'input superseded') {
      harness.events.intent({ direction: -1 })
      scroll.metrics.top -= 120
      scroll.movedByReader = true
      harness.events.scroll(scroll)
      assert.equal(harness.content.current.opened, true)
      harness.paint()
      assert.equal(calls.scrollToBottom, 0, 'an old paint callback cannot take the scrollport back')
      continue
    }
    if (fixture === 'paint fallback') harness.paint()
    else harness.events.resize()
    assert.equal(harness.content.current.opened, true)
    harness.paint()
    assert.equal(calls.scrollToBottom, 1)
    assert.deepEqual(landingMeasurements, [scroll.metrics])
    assert.deepEqual(calls.states, [{ initialized: true, followingTail: true, activeTurn: 1 }])
  }

  const control = readingHarness(source, { top: 1400, floor: 1400, movedByReader: false, canObserveOpening: true })
  control.reading.restore(true)
  assert.equal(control.calls.scrollToBottom, 1, 'the pinned implementation reads native geometry in the commit')
})

test('a staged opening keeps the saved key until its row arrives or the window settles', () => {
  const source = readFileSync(FILES.reading, 'utf8')
  const { code } = applyVendorPatches(IDS.readingReal, source)
  const savedPosition = { anchorKey: 'earlier-row', anchorTop: -12, scrollTop: 700 }
  let available = false
  const options = { top: 700, floor: 1400, movedByReader: false, initialized: false,
    savedPosition, anchorAvailable: () => available }
  const pending = readingHarness(code, options)
  pending.reading.beginOpeningRestore()
  assert.equal(pending.reading.restore(true), false)
  assert.deepEqual(pending.calls.saved, [])
  assert.deepEqual(pending.calls.states, [])
  available = true
  assert.equal(pending.reading.restore(true), true)
  assert.deepEqual(pending.calls.saved, [savedPosition])

  available = false
  const missing = readingHarness(code, options)
  missing.reading.beginOpeningRestore()
  assert.equal(missing.reading.restore(true), false)
  assert.equal(missing.reading.restore(false), true)
  assert.deepEqual(missing.calls.saved, [], 'a window with no usable row retains the saved position')

  let preparing = true
  available = true
  const markdown = readingHarness(code, { ...options, pendingMarkdown: () => preparing })
  markdown.reading.beginOpeningRestore()
  assert.equal(markdown.reading.restore(false), false)
  assert.deepEqual(markdown.calls.saved, [], 'the loaded row preserves its key until its content is ready')
  preparing = false
  assert.equal(markdown.reading.restore(false), true)
  assert.deepEqual(markdown.calls.saved, [savedPosition])

  available = false
  const control = readingHarness(source, options)
  control.reading.restore(false, true)
  assert.deepEqual(control.calls.saved, [null], 'upstream would clear the key on the partial page')
})

test('only physical reader movement can supersede a staged opening restore', () => {
  const { code } = applyVendorPatches(IDS.chatScroll, readFileSync(FILES.chatScroll, 'utf8'))
  const readingCode = applyVendorPatches(IDS.readingReal, readFileSync(FILES.reading, 'utf8')).code
  const input = { isOpen: true, historyStaged: true, order: ['latest'], lastIsUser: false,
    steeringId: null, submissionId: null }
  const savedPosition = { anchorKey: 'earlier-row', anchorTop: -12, scrollTop: 700 }
  for (const outerMove of [false, true]) {
    let available = false
    const { reading, scroll, expireSample, calls } = readingHarness(readingCode, {
      top: 700, floor: 1400, movedByReader: false, initialized: false, savedPosition, anchorAvailable: () => available,
    })
    reading.cancelPending()
    const { processContent, content, events, paint } = openingHarness(code, reading, input)
    processContent()
    events.intent({ direction: -1 })
    events.scrollEnd(true)
    assert.equal(content.current.opened, false, 'a stale scrollend cannot release the saved anchor')
    if (outerMove) {
      scroll.metrics.top -= 12
      events.scroll(scroll)
      assert.equal(content.current.opened, true, 'the outer scroll is accepted before opening restore')
      events.scrollEnd(true)
    } else expireSample()
    available = true
    content.current.input = { ...input, historyStaged: false, order: ['earlier-row', 'latest'] }
    processContent()
    paint()
    assert.equal(content.current.opened, true)
    assert.deepEqual(calls.saved, outerMove ? [] : [savedPosition])
  }
})

test('an older staged slice relies on resize to follow the tail', () => {
  const { code } = applyVendorPatches(IDS.chatScroll, readFileSync(FILES.chatScroll, 'utf8'))
  const previous = { isOpen: true, historyStaged: true, firstSeq: 20, lastKey: 'tail',
    order: ['tail'], steeringId: null, submissionId: null, running: false }
  const content = { current: { input: previous, applied: previous, opened: true } }
  const calls = []
  const processContent = evaluateSlice(code, {
    from: '  const cancelOpeningFrame = useCallback',
    to: '  useLayoutEffect(() => {',
    binding: 'processContent',
    params: {
      content, useCallback: callback => callback,
      viewport: {},
      reading: { followingTail: true, scheduleTailFollow: () => calls.push('follow') },
      navigation: { cancel: () => {}, contentCommitted: () => false, reconcile: () => {} },
    },
  })
  for (const [next, scheduled] of [
    [{ firstSeq: 19, order: ['earlier', 'tail'] }, false],
    [{ firstSeq: 19, order: ['earlier', 'tail'], historyStaged: false }, false],
    [{ firstSeq: 19, order: ['earlier', 'tail', 'new'], lastKey: 'new' }, true],
    [{ firstSeq: 21, order: ['replacement'] }, true],
  ]) {
    content.current.applied = previous
    content.current.input = { ...previous, ...next }
    calls.length = 0
    processContent()
    assert.deepEqual(calls, scheduled ? ['follow'] : [], JSON.stringify(next))
  }
})

test('a visible echo removal schedules a tail layout landing while follow owns scrolling', () => {
  const { code } = applyVendorPatches(IDS.chatScroll, readFileSync(FILES.chatScroll, 'utf8'))
  const latest = { requestId: 'newer-submission' }
  const previous = {
    isOpen: true, historyStaged: false, firstSeq: 20, lastKey: 'turn-status', order: ['turn-status'],
    steeringId: null, submissionId: latest.requestId, running: true,
    pendingInputs: [{ requestId: 'older-submission' }, { id: 'inbox-steer' }, latest],
  }
  const content = { current: { input: previous, applied: previous, opened: true } }
  const calls = []
  const reading = {
    followingTail: true,
    pending: false,
    followInputFold: () => { calls.push('fold'); return true },
    scheduleTailFollow: (mayClamp) => calls.push(mayClamp ? 'clamp' : 'schedule'),
  }
  const processContent = evaluateSlice(code, {
    from: '  const cancelOpeningFrame = useCallback',
    to: '  useLayoutEffect(() => {',
    binding: 'processContent',
    params: {
      content, useCallback: callback => callback, reading,
      viewport: {},
      navigation: { cancel: () => {}, contentCommitted: () => false, reconcile: () => {} },
    },
  })
  const commit = (next) => {
    content.current.applied = previous
    content.current.input = { ...previous, ...next }
    calls.length = 0
    processContent()
    return calls
  }
  assert.deepEqual(commit({ pendingInputs: previous.pendingInputs.slice(1) }), ['clamp'],
    'a durable row can replace an older echo at the same height without changing either latest id')
  assert.deepEqual(commit({ pendingInputs: [previous.pendingInputs[0], latest] }), ['clamp'],
    'an Inbox echo can also disappear while the latest submission is still visible')
  assert.deepEqual(commit({ pendingInputs: previous.pendingInputs.map(input => ({ ...input })) }), [],
    'refreshing echo data retains its keyed rows')
  assert.deepEqual(commit({ pendingInputs: [{ requestId: 'replacement' }, previous.pendingInputs[1], latest] }), ['clamp'],
    'a same-size echo replacement still removes a keyed row')
  assert.deepEqual(commit({ lastKey: 'streaming-reply', order: ['turn-status', 'streaming-reply'] }), ['schedule'],
    'an ordinary tail append uses the deferred landing')
  assert.deepEqual(commit({ running: false }), ['clamp'],
    'a running status may disappear when the Session stops')
  assert.deepEqual(commit({ lastKey: 'turn-footer', lastIsTurnTail: true }), ['clamp'],
    'a completed Turn footer can hide the status before the running bit clears')
  assert.deepEqual(commit({ pendingInputs: [latest], deferCompletedTurns: true }), ['fold'],
    'an active input fold retains the scroll clock')

  reading.pending = true
  assert.deepEqual(commit({ pendingInputs: [latest] }), [], 'an in-flight reader gesture owns the scroll')
  reading.pending = false
  reading.followingTail = false
  assert.deepEqual(commit({ pendingInputs: [latest] }), [], 'an established reading position owns the scroll')
})

test('local history backfill blocks automatic paging and still allows a manual request', () => {
  const source = readFileSync(FILES.chatNavigation, 'utf8')
  const { code } = applyVendorPatches(IDS.chatNavigation, source)
  const setup = (module) => {
    const frames = []
    let requests = 0
    const input = { isOpen: true, hasMore: true, loadingOlder: false, historyLoadStatus: 'idle',
      historyStaged: true, loadOlder: () => { requests += 1 } }
    const ChatNavigation = evaluateSlice(module, {
      from: 'export class ChatNavigation',
      to: '/**\n * Retain one navigation owner',
      binding: 'ChatNavigation',
      params: { requestAnimationFrame: callback => frames.push(callback) },
    })
    const navigation = new ChatNavigation({
      confirmHistoryStart: () => true, stopPreserving: () => {}, cancelHistoryPrepend: () => {},
      setNavigationMarkdown: () => {},
    }, { followingTail: false, pauseFollowing: () => {} }, input, () => {})
    const paint = () => { for (const callback of frames.splice(0)) callback() }
    return { navigation, input, paint, requests: () => requests }
  }
  const h = setup(code)
  h.navigation.readerHistoryDirection(-1)
  h.navigation.requestHistoryCheck()
  h.paint()
  assert.equal(h.requests(), 0)
  h.navigation.setInput({ ...h.input, historyStaged: false })
  h.navigation.readerHistoryDirection(-1)
  h.navigation.setInput(h.input)
  h.paint()
  assert.equal(h.requests(), 0, 'a queued automatic check also respects the next staged commit')

  h.navigation.setInput({ ...h.input, historyStaged: false })
  h.navigation.readerHistoryDirection(-1)
  h.paint()
  assert.equal(h.requests(), 1)

  const manual = setup(code)
  manual.navigation.loadEarlier()
  manual.paint()
  assert.equal(manual.requests(), 1)

  const control = setup(source)
  control.navigation.requestHistoryCheck()
  control.paint()
  assert.equal(control.requests(), 1, 'upstream mistakes the temporary top for the history edge')
})

test('an upward approach requests one page even when every passive commit stays near the head', () => {
  const source = readFileSync(FILES.chatNavigation, 'utf8')
  const { code } = applyVendorPatches(IDS.chatNavigation, source)
  const replay = (module) => {
    const frames = []
    const requests = []
    let consumed = 0
    let consumptionMode = 'prepend'
    let nearHead = true
    const input = {
      firstSeq: 100, isOpen: true, hasMore: true, loadingOlder: false, historyLoadStatus: 'idle',
      loadOlder: () => { requests.push(input.firstSeq) },
      consumeOlder: () => { consumed += 1; return true },
    }
    const ChatNavigation = evaluateSlice(module, {
      from: 'export class ChatNavigation', to: '/**\n * Retain one navigation owner', binding: 'ChatNavigation',
      params: { requestAnimationFrame: callback => frames.push(callback) },
    })
    const navigation = new ChatNavigation({
      confirmHistoryStart: () => nearHead, historyConsumption: () => consumptionMode, beginHistoryPrepend: () => true,
      stopPreserving: () => {}, cancelHistoryPrepend: () => {}, setNavigationMarkdown: () => {},
    }, { followingTail: false }, input, () => {})
    const commit = (state) => { Object.assign(input, state); navigation.setInput(input) }
    const check = () => {
      navigation.requestHistoryCheck()
      for (const callback of frames.splice(0)) callback()
    }
    return {
      navigation, requests, consumed: () => consumed, commit, check,
      blockPrepend: blocked => { consumptionMode = blocked ? 'motion' : 'prepend' },
      setNearHead: near => { nearHead = near },
    }
  }
  const h = replay(code)
  h.check()
  assert.deepEqual(h.requests, [], 'opening and passive resizes do not arm a request')
  h.navigation.readerHistoryDirection(1)
  h.check()
  assert.deepEqual(h.requests, [], 'scrolling away from the head does not arm a request')
  h.navigation.readerHistoryDirection(-1)
  h.check()
  assert.deepEqual(h.requests, [100])
  h.commit({})
  h.navigation.readerHistoryDirection(-1)
  h.check()
  assert.deepEqual(h.requests, [100], 'a stale committed input cannot start a second request in flight')
  h.commit({ historyLoadStatus: 'pendingConsumption' })
  h.blockPrepend(true)
  h.check()
  assert.equal(h.consumed(), 0, 'motion can release the first automatic navigation')
  h.blockPrepend(false)
  h.check()
  assert.equal(h.consumed(), 0, 'passive checks leave the prepared page alone')
  h.setNearHead(false)
  h.navigation.readerHistoryDirection(-1)
  h.check()
  assert.equal(h.consumed(), 0, 'an approach away from the head cannot consume it')
  h.setNearHead(true)
  h.navigation.readerHistoryDirection(-1)
  h.check()
  assert.deepEqual(h.requests, [100], 'the waiting page is reused without another request')
  assert.equal(h.consumed(), 1)
  h.commit({ firstSeq: 50, historyLoadStatus: 'idle' })
  h.check()
  h.check()
  assert.deepEqual(h.requests, [100], 'the first page and the resize it causes do not request the next page')
  h.navigation.readerHistoryDirection(-1)
  h.check()
  assert.deepEqual(h.requests, [100, 50])

  const control = replay(source)
  control.check()
  control.commit({ historyLoadStatus: 'pendingConsumption' })
  control.check()
  control.commit({ firstSeq: 50, historyLoadStatus: 'idle' })
  control.check()
  assert.deepEqual(control.requests, [100, 50], 'the old policy chains pages even without another reader input')
})

test('outgoing and incoming contextual menus release their own controls on a shared trigger', () => {
  const source = readFileSync(FILES.menu, 'utf8')
  const id = '/x/vendor/harness-checkout/packages/client/ui-primitives/src/client/Menu.tsx'
  const { code } = applyVendorPatches(id, source)
  const run = (module, firstClose) => {
    let value = 'related-control'
    const trigger = {
      getAttribute: () => value,
      setAttribute: (_, next) => { value = next },
      removeAttribute: () => { value = null },
    }
    const attach = (menuId) => {
      let cleanup
      evaluateSlice(module, {
        from: '  useLayoutEffect(() => {\n    const trigger = returnFocus?.()',
        to: '  /** Index the arrow walk',
        binding: 'undefined',
        params: { menuId, open: true, contextual: true, returnFocus: () => trigger,
          useLayoutEffect: callback => { cleanup = callback() },
        },
      })
      assert.equal(typeof cleanup, 'function', 'the contextual menu linked its trigger')
      return cleanup
    }
    const close = [attach('local-menu'), attach('remote-menu')]
    assert.equal(value, 'related-control local-menu remote-menu')
    close[firstClose]()
    const shared = value
    close[1 - firstClose]()
    return [shared, value]
  }
  assert.deepEqual(run(code, 0), ['related-control remote-menu', 'related-control'])
  assert.deepEqual(run(code, 1), ['related-control local-menu', 'related-control'])
  assert.deepEqual(run(source, 0), ['related-control', 'related-control local-menu'])
})

test('delayed tooltips discard a hidden anchor before showing or fitting', () => {
  const source = readFileSync(FILES.tooltip, 'utf8')
  const id = '/x/vendor/harness-checkout/packages/client/ui-primitives/src/client/Tooltip.tsx'
  const { code } = applyVendorPatches(id, source)
  const measureTooltipAnchor = evaluateSlice(code, {
    from: 'function measureTooltipAnchor(', to: 'function clipped(', binding: 'measureTooltipAnchor',
  })
  const hidden = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
  const visible = { left: 258, right: 278, top: 135, bottom: 155, width: 20, height: 20 }
  const moved = { ...visible, top: 165, bottom: 185 }

  const replay = (module, atShow, atFit, { inertAtShow = false, inertAfterFit = false, hoverLeft = false, focusHeld = false } = {}) => {
    let currentRect = atShow
    let inert = inertAtShow
    let pos = null
    let pinned = !hoverLeft && !focusHeld
    let fitted = null
    let resize
    let mutate
    const owner = { parentElement: null }
    const el = {
      isConnected: true, parentElement: owner, getBoundingClientRect: () => currentRect,
      closest: () => inert ? owner : null, matches: () => !hoverLeft,
      ownerDocument: { activeElement: focusHeld ? {} : null },
      contains: candidate => candidate !== null && candidate === el.ownerDocument.activeElement,
    }
    const anchor = { current: el }
    const bubble = { current: { style: { visibility: 'hidden' }, dataset: {} } }
    const setPos = value => { pos = value }
    const withdraw = () => { pinned = false; pos = null }
    const show = evaluateSlice(module, {
      from: '  const show = () => {', to: '  const showAfterDelay', binding: 'show',
      params: { disabled: false, anchor, onlyWhenClipped: false, measureTooltipAnchor, setPos, withdraw, announce() {} },
    })
    show()
    if (pos !== null) {
      currentRect = atFit
      evaluateSlice(module, {
        from: '  // ResizeObserver supplies the laid-out border box', to: '  useEffect(() => {\n    announce(visible)',
        binding: 'undefined',
        params: {
          pos, visible: true, suppressed: false, pinned, portal: true, bubble, anchor, measureTooltipAnchor,
          triggers: { current: { hover: true, focus: focusHeld } },
          side: 'bottom', align: 'end', gap: 8, setPos, setPinned: value => { pinned = value },
          useEffect: setup => setup(),
          window: { innerWidth: 840, innerHeight: 950, addEventListener() {}, removeEventListener() {} },
          ResizeObserver: class {
            constructor(callback) { resize = callback }
            observe() {}
          },
          MutationObserver: class {
            constructor(callback) { mutate = callback }
            observe() {}
          },
          placeTooltip({ anchor: rect }) {
            fitted = rect
            return { left: 12, top: 12, side: 'bottom', width: 104, height: 26 }
          },
        },
      })
      resize([{ target: bubble.current, borderBoxSize: [{ inlineSize: 104, blockSize: 26 }] }])
      if (inertAfterFit) {
        assert.equal(bubble.current.style.visibility, 'visible', 'the bubble was already open')
        inert = true
        mutate?.()
      }
    }
    return { pos, pinned, fitted, visibility: bubble.current.style.visibility }
  }

  assert.deepEqual(replay(source, hidden, visible), { pos: hidden, pinned: true, fitted: hidden, visibility: 'visible' })
  assert.deepEqual(replay(code, hidden, visible), { pos: null, pinned: false, fitted: null, visibility: 'hidden' })
  assert.deepEqual(replay(source, visible, hidden), { pos: visible, pinned: true, fitted: visible, visibility: 'visible' })
  assert.deepEqual(replay(code, visible, hidden), { pos: null, pinned: false, fitted: null, visibility: 'hidden' })
  assert.deepEqual(replay(code, visible, moved), { pos: visible, pinned: true, fitted: moved, visibility: 'visible' })
  assert.deepEqual(replay(code, visible, visible, { inertAtShow: true }),
    { pos: null, pinned: false, fitted: null, visibility: 'hidden' })
  assert.deepEqual(replay(source, visible, visible, { inertAfterFit: true }),
    { pos: visible, pinned: true, fitted: visible, visibility: 'visible' })
  assert.deepEqual(replay(code, visible, visible, { inertAfterFit: true }),
    { pos: null, pinned: false, fitted: visible, visibility: 'hidden' })
  assert.deepEqual(replay(code, visible, visible, { hoverLeft: true }),
    { pos: null, pinned: false, fitted: null, visibility: 'hidden' })
  assert.deepEqual(replay(code, visible, visible, { hoverLeft: true, focusHeld: true }),
    { pos: visible, pinned: false, fitted: visible, visibility: 'visible' })
})

test('a tooltip dwell ends on native leave or a hidden owner and rechecks hover at expiry', () => {
  const source = readFileSync(FILES.tooltip, 'utf8')
  const { code } = applyVendorPatches(FILES.tooltip, source)
  const run = (module, { exit, hidden, hovered, hoverTrigger = true }) => {
    const rect = { width: 20, height: 20 }
    let pos = null
    let callback
    let ownerChanged
    const owner = {}
    const el = Object.assign(new EventTarget(), {
      isConnected: true,
      closest: selector => selector === '.instance-shell' ? owner : null,
      ownerDocument: { defaultView: new EventTarget() },
      matches: () => hovered,
      getBoundingClientRect: () => rect,
    })
    const watchOverlayDwell = evaluateSlice(readFileSync(new URL('../src/overlay-dwell.ts', import.meta.url), 'utf8'), {
      from: 'export function watchOverlayDwell', binding: 'watchOverlayDwell',
      params: { MutationObserver: class {
        constructor(callback) { ownerChanged = callback }
        observe(node, options) {
          assert.equal(node, owner)
          assert.deepEqual(options.attributeFilter, ['inert'])
        }
        disconnect() { ownerChanged = undefined }
      } },
    })
    const schedule = evaluateSlice(module, {
      from: '  const cancelShow = useCallback(', to: '  const withdraw = useCallback(', binding: 'showAfterDelay',
      params: {
        useEffect() {}, useCallback: fn => fn, openOnClick: false, disabled: false, pinned: false,
        anchor: { current: el }, triggers: { current: { hover: hoverTrigger, focus: !hoverTrigger } },
        showTimer: { current: null }, unwatchDwell: { current: null }, watchOverlayDwell,
        onlyWhenClipped: false, measureTooltipAnchor: anchor => anchor.getBoundingClientRect(),
        setPos: value => { pos = value }, withdraw: () => { pos = null }, announce() {},
        setTimeout: fn => { callback = fn; return 1 },
        clearTimeout: () => { callback = undefined },
      },
    })
    schedule(500, hoverTrigger)
    if (exit) el.dispatchEvent(new Event('pointerleave'))
    if (hidden) ownerChanged?.()
    callback?.()
    assert.equal(ownerChanged, undefined, 'ending the dwell disconnects its observer')
    return pos
  }
  assert.equal(run(source, { exit: true, hovered: false })?.width, 20)
  assert.equal(run(code, { exit: true, hovered: true }), null, 'leave cancels even if the anchor resurfaces before expiry')
  assert.equal(run(code, { hidden: true, hovered: true }), null, 'the old dwell cannot open on a quick source return')
  assert.equal(run(code, { exit: false, hovered: false }), null)
  assert.equal(run(code, { exit: false, hovered: true })?.width, 20)
  assert.equal(run(code, { exit: false, hovered: false, hoverTrigger: false })?.width, 20)
})

test('a file preview discards its dwell on owner loss and rechecks hover before opening', () => {
  const source = readFileSync(FILES.hoverCard, 'utf8')
  const { code } = applyVendorPatches(FILES.hoverCard, source)
  const run = (module, { hidden, hovered }) => {
    let phase = 'closed'
    let timer
    let ownerChanged
    const rootRef = { current: { matches: () => hovered } }
    const timerRef = { current: null }
    const unwatchDwell = { current: null }
    const clearTimer = evaluateSlice(module, {
      from: '  const clearTimer = useCallback(', to: '  const dismissImmediately', binding: 'clearTimer',
      params: { useCallback: fn => fn, timerRef, unwatchDwell, clearTimeout: () => { timer = undefined } },
    })
    // Evaluate the actual delayed arm from the pointer-enter handler.
    const start = module.indexOf("        if (group?.isWarm()) setPhase('open')")
    const end = module.indexOf('      }}\n      onPointerLeave', start)
    assert.ok(start >= 0 && end > start)
    const enter = evaluateSlice('function enter() {\n' + module.slice(start, end) + '\n}', {
      from: 'function enter()', binding: 'enter',
      params: {
        rootRef, clearTimer, group: null, openDelayMs: 500, timerRef, unwatchDwell,
        setPhase: value => { phase = value },
        setTimeout: fn => { timer = fn; return 1 },
        watchOverlayDwell: (_target, cancel) => {
          ownerChanged = cancel
          return () => { ownerChanged = undefined }
        },
      },
    })
    enter()
    if (hidden) ownerChanged?.()
    timer?.()
    return phase
  }
  assert.equal(run(source, { hidden: true, hovered: false }), 'open')
  assert.equal(run(code, { hidden: true, hovered: true }), 'closed')
  assert.equal(run(code, { hovered: false }), 'closed')
  assert.equal(run(code, { hovered: true }), 'open')
})

test('explicit turn navigation directs Markdown work until the reader takes over', async () => {
  const source = readFileSync(FILES.chatNavigation, 'utf8')
  const { code } = applyVendorPatches(IDS.chatNavigation, source)
  const ChatNavigation = evaluateSlice(code, {
    from: 'export class ChatNavigation', to: '/**\n * Retain one navigation owner', binding: 'ChatNavigation',
    params: { requestAnimationFrame: undefined },
  })
  let completeHistory
  let prioritized = null
  const received = []
  const viewport = {
    setNavigationMarkdown: turn => { prioritized = turn },
    beginPreserving: () => {}, stopPreserving: () => {}, cancelHistoryPrepend: () => {},
    scrollToTurn: turn => ({ turn }),
  }
  const reading = { acceptNavigation: landing => received.push(landing.turn), pauseFollowing: () => {} }
  const navigation = new ChatNavigation(viewport, reading, {
    loadThrough: () => new Promise(resolve => { completeHistory = resolve }),
  }, () => {})
  navigation.navigateToTurn({ turn: 12, anchor: { kind: 'loaded' } })
  assert.equal(prioritized, 12)
  assert.deepEqual(received, [12])
  navigation.navigateToTurn({ turn: 7, anchor: { kind: 'unloaded', seq: 75 } })
  assert.equal(prioritized, 7, 'the destination is known before the older window mounts')
  completeHistory()
  await Promise.resolve()
  assert.equal(prioritized, 7, 'landing keeps the turn prioritized for its as-yet-unprepared blocks')
  assert.deepEqual(received, [12, 7])
  navigation.readerSampled({ movedByReader: true })
  assert.equal(prioritized, null)
})

test('an already loaded turn lands after its row enters the transcript window', () => {
  const { code } = applyVendorPatches(IDS.chatNavigation, readFileSync(FILES.chatNavigation, 'utf8'))
  const ChatNavigation = evaluateSlice(code, {
    from: 'export class ChatNavigation', to: '/**\n * Retain one navigation owner', binding: 'ChatNavigation',
  })
  let mounted = false
  const requested = []
  const landed = []
  const busy = []
  const viewport = {
    stopPreserving: () => {}, cancelHistoryPrepend: () => {}, setNavigationMarkdown: () => {},
    scrollToTurn: turn => mounted ? { turn } : null,
    requestTranscriptAnchor: key => { requested.push(key); return true },
  }
  const reading = { pauseFollowing: () => {}, acceptNavigation: landing => landed.push(landing.turn) }
  const navigation = new ChatNavigation(viewport, reading, {
    loadThrough: () => assert.fail('a loaded turn needs no request'),
  }, value => busy.push(value))
  navigation.navigateToTurn({ turn: 12, anchor: { kind: 'loaded', key: 'turn:12' } })
  assert.deepEqual(requested, ['turn:12'])
  assert.deepEqual(landed, [])
  assert.equal(busy.at(-1), 12)
  mounted = true
  navigation.reconcile()
  assert.deepEqual(landed, [12])
  assert.equal(busy.at(-1), null)
})

test('passive commits share a scheduled landing that resize and reader input can consume', () => {
  const source = readFileSync(FILES.reading, 'utf8')
  const { code } = applyVendorPatches(IDS.readingReal, source)
  const frames = new Map()
  let nextFrame = 0
  const { reading, calls, scroll, landingMeasurements, expireSample } = readingHarness(code, {
    movedByReader: false, top: 1400, floor: 1400,
    animation: {
      requestAnimationFrame(callback) { const id = ++nextFrame; frames.set(id, callback); return id },
      cancelAnimationFrame(id) { frames.delete(id) },
    },
  })
  const paint = () => {
    const [[id, callback]] = frames
    frames.delete(id)
    callback()
  }
  reading.sampleTimer = null

  reading.scheduleTailFollow()
  reading.scheduleTailFollow()
  assert.equal(calls.scrollToBottom, 0)
  assert.equal(frames.size, 1)
  reading.onResize()
  assert.equal(calls.scrollToBottom, 1)
  assert.equal(frames.size, 0, 'the resize landing cancels the duplicate frame')

  reading.scheduleTailFollow()
  paint()
  assert.equal(calls.scrollToBottom, 1, 'the fallback lets the frame finish first')
  expireSample()
  assert.equal(calls.scrollToBottom, 2)

  reading.scheduleTailFollow()
  paint()
  reading.beginReaderScroll({ direction: 0 }, () => {})
  scroll.metrics.top -= 160
  scroll.movedByReader = true
  expireSample()
  assert.equal(calls.scrollToBottom, 2, 'upward movement owns the position even after the fallback frame')
  assert.equal(reading.followingTail, false)

  scroll.metrics.top = scroll.metrics.floor
  reading.onScroll(scroll)
  assert.equal(calls.scrollToBottom, 3)
  assert.equal(landingMeasurements.at(-1), scroll.metrics, 'an already measured scroll does not re-read geometry')
  reading.scheduleTailFollow()
  reading.dispose()
  assert.equal(frames.size, 0)
})

test('ordinary growth delegates to a live size observer and clamps still have a fallback', () => {
  const { code } = applyVendorPatches(IDS.readingReal, readFileSync(FILES.reading, 'utf8'))
  const frames = new Map()
  let nextFrame = 0
  const { reading, calls, landingMeasurements } = readingHarness(code, {
    movedByReader: false, top: 1200, floor: 1200,
    viewportOverride: { hasSizeObserver: true },
    animation: {
      requestAnimationFrame(callback) { const id = ++nextFrame; frames.set(id, callback); return id },
      cancelAnimationFrame(id) { frames.delete(id) },
    },
  })
  reading.cancelPending()
  reading.followTail()
  reading.scheduleTailFollow()
  assert.equal(frames.size, 0)
  const measured = { top: 1200, floor: 1240, height: 640 }
  reading.onResize(measured)
  assert.equal(calls.scrollToBottom, 2, 'observed growth still lands at the tail')
  assert.equal(landingMeasurements.at(-1), measured, 'the size delivery supplies the landing geometry')
  reading.scheduleTailFollow(true)
  assert.equal(frames.size, 1, 'an equal-height replacement can still clamp the viewport')
})

test('tail layout keeps ownership when a browser clamp delivers scrollend before the follow task', () => {
  const { code } = applyVendorPatches(IDS.readingReal, readFileSync(FILES.reading, 'utf8'))
  for (const animating of [false, true]) {
    let frame
    const { reading, calls, scroll, expireSample } = readingHarness(code, {
      movedByReader: true, top: 920, floor: 1000,
      animation: {
        requestAnimationFrame(callback) { frame = callback; return 1 },
        cancelAnimationFrame() { frame = undefined },
      },
    })
    reading.cancelPending()
    reading.follow.animating = animating
    reading.scheduleTailFollow()
    reading.scheduleTailFollow(true)
    reading.onScroll(scroll)
    reading.onScrollEnd(true)
    assert.equal(reading.followingTail, true)
    assert.equal(reading.pending, false, 'the clamp does not start a reader sample')
    if (!animating) {
      assert.equal(calls.scrollToBottom, 0, 'ordinary layout waits for the resize or paint task')
      frame()
      expireSample()
    }
    assert.equal(calls.scrollToBottom, 1, 'the existing landing reaches the current floor')
  }
})

test('a passive tail append allows scroll without a preceding reader intent', () => {
  const { code } = applyVendorPatches(IDS.readingReal, readFileSync(FILES.reading, 'utf8'))
  let frame
  const { reading, calls, scroll } = readingHarness(code, {
    movedByReader: true, top: 650, floor: 1000,
    animation: {
      requestAnimationFrame(callback) { frame = callback; return 1 },
      cancelAnimationFrame() { frame = undefined },
    },
  })
  reading.cancelPending()
  reading.scheduleTailFollow()
  reading.onScroll(scroll)
  reading.onScrollEnd(true)
  assert.equal(reading.followingTail, false, 'an ordinary append must preserve native scroll to a focused row')
  assert.equal(frame, undefined)
  assert.equal(calls.scrollToBottom, 0)
})

test('the follow sampler re-pins a residual offset inside the tolerance (executed patched class)', () => {
  const source = readFileSync(FILES.reading, 'utf8')
  const patched = applyVendorPatches(IDS.readingReal, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-chat/src/client/chat/use-chat-reading.ts'])

  // The reported defect: the settle arrives with the tail still owned and a
  // 12 px residual offset (half of a 24 px row) — the tail must win.
  const patchedInside = readingHarness(patched.code, { movedByReader: true, top: 988, floor: 1000 })
  patchedInside.reading.flushSample()
  assert.equal(patchedInside.calls.scrollToBottom, 1, 'a settled offset inside the tolerance re-pins the floor')
  assert.equal(patchedInside.reading.followingTail, true, 'the tail stays owned inside the tolerance')

  // Negative control: the SAME delivery against the upstream body keeps the
  // offset — exactly the defect this patch removes.
  const upstreamInside = readingHarness(source, { movedByReader: true, top: 988, floor: 1000 })
  upstreamInside.reading.flushSample()
  assert.equal(upstreamInside.calls.scrollToBottom, 0, 'upstream keeps the residual offset')

  // A released follow (movement beyond the tolerance) is untouched: the reader
  // position is preserved and nothing is re-pinned.
  const released = readingHarness(patched.code, { movedByReader: true, top: 940, floor: 1000 })
  released.reading.flushSample()
  assert.equal(released.calls.scrollToBottom, 0, 'a released follow must not re-pin')
  assert.equal(released.reading.followingTail, false, 'the reader position is kept')
})

test('reader input owns the first scroll through an opening resize and a stale scrollend', () => {
  const source = readFileSync(FILES.reading, 'utf8')
  const patched = applyVendorPatches(IDS.readingReal, source)
  const { reading, calls, scroll, expireSample } = readingHarness(patched.code, { movedByReader: false, top: 1000, floor: 1000 })
  reading.cancelPending()
  const samples = []
  reading.connect((sample) => samples.push(sample))
  reading.beginReaderScroll({ direction: 0 }, () => {})
  reading.setStore({ read: () => null, save: () => {} })
  assert.equal(reading.pending, true, 'a new set of callbacks for this session cannot cancel reader input')
  reading.onScrollEnd(true)
  assert.equal(reading.pending, true, 'the initial landing can finish before the gesture moves')
  scroll.metrics.floor += 300
  reading.onResize()
  assert.equal(calls.scrollToBottom, 0, 'late opening geometry cannot take the scroll from the reader')
  scroll.metrics.top -= 12
  scroll.metrics.floor = 1000
  const beforePrepend = scroll.metrics.top
  scroll.metrics.top += 300
  scroll.metrics.floor += 300
  reading.acceptReaderPrepend({ metrics: scroll.metrics, position: null }, beforePrepend)
  reading.onScroll(scroll)
  reading.onScrollEnd(false)
  assert.equal(reading.pending, true, 'a nested process body cannot settle the conversation gesture')
  reading.onScrollEnd(true)
  assert.equal(reading.pending, false)
  assert.equal(reading.followingTail, false, 'genuine upward movement releases follow inside the tolerance')
  assert.equal(samples.at(-1).movedByReader, true)
  scroll.metrics.floor += 400
  reading.onResize()
  assert.equal(calls.scrollToBottom, 0, 'later history growth preserves the released position')

  reading.beginReaderScroll({ direction: 0 }, () => {})
  scroll.metrics.top = scroll.metrics.floor
  scroll.movedByReader = true
  reading.onScroll(scroll)
  assert.equal(calls.scrollToBottom, 1, 'scrolling to the physical floor resumes follow immediately')
  assert.equal(reading.pending, false)
  scroll.movedByReader = false
  reading.pauseFollowing()
  reading.followTail()
  assert.equal(calls.scrollToBottom, 2, 'explicit return to the bottom still works')
  assert.equal(reading.followingTail, true)
  scroll.metrics.top = scroll.metrics.floor
  reading.beginReaderScroll({ direction: 0 }, () => {})
  scroll.metrics.floor += 120
  expireSample()
  assert.equal(reading.pending, false)
  assert.equal(calls.scrollToBottom, 3, 'an input without outer movement releases its hold and follows content')
  reading.beginReaderScroll({ direction: 0 }, () => {})
  reading.resetForSession()
  assert.equal(reading.pending, false, 'a different session invalidates the old sample and opening')
})

test('a transcript prepend brackets DOM changes without capturing ordinary growth', () => {
  const source = readFileSync(FILES.chatScroll, 'utf8')
  const { code } = applyVendorPatches(IDS.chatScroll, source)
  const ChatPrependAnchor = evaluateSlice(code, {
    from: 'export class ChatPrependAnchor',
    to: 'interface ChatScrollState',
    binding: 'ChatPrependAnchor',
    params: { Component: class { constructor(props) { this.props = props } } },
  })
  let visible = 10
  const captures = []
  const boundary = new ChatPrependAnchor({
    sessionId: 'new-session',
    firstSeq: 20,
    beforePrepend: () => {
      const saved = visible
      captures.push(saved)
      return () => { visible = saved }
    },
  })
  assert.equal(boundary.getSnapshotBeforeUpdate({ sessionId: 'old-session', firstSeq: 25 }), null,
    'a different session cannot inherit the old reading anchor')
  assert.equal(boundary.getSnapshotBeforeUpdate({ sessionId: 'new-session', firstSeq: null }), null, 'first render has its own initial landing')
  assert.equal(boundary.getSnapshotBeforeUpdate({ sessionId: 'new-session', firstSeq: 20 }), null, 'a tail append has the same head')
  assert.equal(boundary.getSnapshotBeforeUpdate({ sessionId: 'new-session', firstSeq: 19 }), null, 'head eviction is not an older page')
  const before = boundary.getSnapshotBeforeUpdate({ sessionId: 'new-session', firstSeq: 25 })
  assert.deepEqual(captures, [10], 'read the old geometry before the DOM changes')
  visible = 30
  boundary.componentDidUpdate({}, null, before)
  assert.equal(visible, 10, 'restore after the DOM was mutated within the same commit')
})

test('an id without a registered patch is left untouched', () => {
  assert.equal(applyVendorPatches('/x/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/index.ts', 'code'), undefined)
  assert.equal(applyVendorPatches('/x/packages/renderer/src/main.tsx', 'code'), undefined)
})

test('a drifted anchor fails loudly instead of silently shipping an unpatched bundle', () => {
  const source = readFileSync(FILES.markdown, 'utf8')
  const drifted = source.replace(
    'return { resolve: value => localPathMediaUrl(document.baseURI, value) }',
    'return { resolve: value => localPathMediaUrl(value, document.baseURI) }',
  )
  assert.notEqual(drifted, source, 'the test mutation must change the source')
  assert.throws(
    () => applyVendorPatches(IDS.markdown, drifted),
    /AssistantMarkdown\.tsx[\s\S]*anchor matched 0 times \(expected exactly 1\)[\s\S]*Reason: document-relative file-API URL/,
  )
})

test('an ambiguous anchor (duplicated upstream text) also fails loudly', () => {
  const source = readFileSync(FILES.markdown, 'utf8')
  const duplicated = source + NL + source
  assert.throws(() => applyVendorPatches(IDS.markdown, duplicated), /anchor matched 2 times \(expected exactly 1\)/)
})

test('vite module ids with a query string or windows separators still match', () => {
  const source = readFileSync(FILES.markdown, 'utf8')
  assert.notEqual(applyVendorPatches(IDS.markdown + '?v=abc123', source), undefined)
  assert.notEqual(
    applyVendorPatches('C:\\repo\\node_modules\\@deepseek-ai\\dsh-client-ui-chat\\src\\client\\chat\\AssistantMarkdown.tsx', source),
    undefined,
  )
})

/**
 * Context lines of a patched module, from an INDEPENDENT oracle (a plain line
 * diff of patched vs pinned source): `[patchedLine, upstreamLine]` for every line
 * the patch did NOT touch. Lines inside the rewritten anchor are excluded —
 * their mapping is approximate by construction (it lands inside the anchor).
 * @param {string} original
 * @param {string} patched
 * @returns {[number, number][]}
 */
function contextLinePairs(original, patched) {
  const { diffLines } = requireFromRenderer('diff')
  const pairs = []
  let originalLine = 0
  let patchedLine = 0
  for (const part of diffLines(original, patched)) {
    const count = part.count ?? part.value.split(NL).length - 1
    if (part.added) {
      patchedLine += count
      continue
    }
    if (part.removed) {
      originalLine += count
      continue
    }
    for (let index = 0; index < count; index += 1) {
      pairs.push([patchedLine + index, originalLine + index])
    }
    patchedLine += count
    originalLine += count
  }
  return pairs
}

test('every patched module carries a sourcemap that keeps context lines on their own upstream line', () => {
  // The transform rewrites text and moves lines; returning code without a map
  // makes rollup log SOURCEMAP_BROKEN and drop the module from every emitted
  // chunk map (design 09 §3.6). The map is generated by the patcher because
  // `map: null` ("the transformation did not move code") is false here.
  for (const patch of VENDOR_PATCHES) {
    const source = readFileSync(VENDOR + patch.vendorFile, 'utf8')
    const suffix = patch.idSuffixes.find((candidate) => candidate.startsWith('packages/')) ?? patch.idSuffixes[0]
    const id = '/x/vendor/harness-checkout/' + suffix
    const patched = applyVendorPatches(id, source)
    assert.notEqual(patched, undefined, patch.vendorFile + ' must be patched')
    assert.equal(patched.map.version, 3, patch.vendorFile + ': sourcemap version')
    assert.deepEqual(patched.map.sources, [id], patch.vendorFile + ': the map documents the module it rewrote')
    assert.deepEqual(patched.map.sourcesContent, [source], patch.vendorFile + ': sourcesContent is the PINNED source')
    assert.notEqual(patched.map.mappings, '', patch.vendorFile + ': a module without mappings is dropped from the bundle map')
    const decoded = decodeSourcemapMappings(patched.map.mappings)
    // Coverage: a line without a segment falls back to the bundle position.
    const patchedLines = patched.code.split(NL)
    for (const [line, text] of patchedLines.entries()) {
      if (text === '') continue
      assert.notEqual((decoded[line] ?? []).length, 0, patch.vendorFile + ': no mapping on line ' + (line + 1))
    }
    // Accuracy: every context line maps to the upstream line that still holds
    // its text — an insertion/deletion earlier in the file must not shift it.
    for (const [patchedLine, originalLine] of contextLinePairs(source, patched.code)) {
      const mapped = (decoded[patchedLine] ?? []).find((segment) => segment.length === 4)
      assert.notEqual(mapped, undefined, patch.vendorFile + ': no mapping on context line ' + (patchedLine + 1))
      assert.equal(mapped[2], originalLine,
        patch.vendorFile + ': context line ' + (patchedLine + 1) + ' must map to upstream line ' + (originalLine + 1))
    }
  }
})

test('the ui-workspace selection persist key is scoped to the entry base path (I-14)', () => {
  const source = readFileSync(FILES.workspaceNavigation, 'utf8')
  const patched = applyVendorPatches(IDS.workspaceNavigation, source)
  assert.notEqual(patched, undefined, 'the ui-workspace navigation module must be patched')
  assert.ok(patched.applied.includes('dsh-client-ui-workspace/src/client/navigation.ts'))
  assert.ok(patched.code.includes('chamberSelectionScope(this.ctx)'), 'the store call must read the per-entry scope')
  assert.ok(!patched.code.includes("{ persist: { name: 'dsh.sessions.current' } }"),
    'the page-global persist key must be gone')
  const start = patched.code.indexOf('function chamberSelectionScope')
  const end = patched.code.indexOf(NL + '}', start)
  assert.ok(start !== -1 && end !== -1, 'the helper must be injected')
  const helper = esbuild.transformSync(patched.code.slice(start, end + 2), { loader: 'ts' }).code
  const scopeOf = new Function(helper + '\nreturn chamberSelectionScope')()
  assert.equal(scopeOf({ get: () => '/api/i/remote-a' }), './api/i/remote-a')
  assert.equal(scopeOf({ get: () => '/api/i/local' }), './api/i/local')
  const bound = '/api/i/dsh-remote/_source/' + 'a'.repeat(64)
  assert.equal(scopeOf({ get: key => key === 'chamberSourceBoundBasePath' ? bound : '/api/i/dsh-remote' }), '.' + bound)
  assert.equal(scopeOf({ get: () => '/api/i/remote-a/' }), './api/i/remote-a', 'a trailing slash is normalized')
  assert.equal(scopeOf({ get: () => undefined }), '', 'no chamberBasePath keeps upstream behaviour')
  assert.equal(scopeOf({ get: () => 42 }), '', 'a non-string service value keeps upstream behaviour')
})

test('every registered vendor patch has exactly one artifact present marker', () => {
  for (const patch of VENDOR_PATCHES) {
    const markers = VENDOR_PATCH_MARKERS.filter((marker) => marker.vendorFile === patch.vendorFile)
    assert.equal(markers.length, 1, patch.vendorFile + ' must have exactly one artifact marker')
    assert.equal(markers[0].present instanceof RegExp, true, patch.vendorFile + ': present must be a RegExp')
  }
})

test('the session history artifact marker requires a conditional budget for both compact openings', () => {
  const what = VENDOR_PATCH_MARKERS.find(marker => marker.vendorFile.endsWith('/sessions/session.ts')).what
  const missing = source => checkVendorPatchBundle([source]).some(failure => failure.what === what)
  const requests = 'const a={...p,maxMessages:240},b={maxMessages:18,turnWindow:{minMessages:14,minTurns:2}};'
  const opening = (args, tail = 'c?b:void 0') => requests + 'async function f(){const d=' + tail + ';await e.open(' + args + ')}'
  assert.equal(missing(opening('a,d,d')), false)
  assert.equal(missing(opening('a')), true, 'an unused compact request does not prove it reached the artifact')
  assert.equal(missing(opening('a,d')), true, 'first-open-only compaction misses reconnects')
  assert.equal(missing(opening('a,d,b')), true, 'reconnect compaction must stay conditional')
  assert.equal(missing(opening('a,d,d', 'c?a:void 0')), true, 'the conditional must use the compact budget')
})

test('a route-bound marker is judged inside the chunk declaring its route (cross-chunk negative control)', () => {
  const what = 'ui-deliverables present routes carry the per-entry base path'
  const failures = (assets) => checkVendorPatchBundle(assets).filter((failure) => failure.what === what)
  // The marker in the foreign chunk must not vouch for the route's own
  // (unpatched) copy in the owner chunk.
  const owner = 'const o="/api/present.host",d=o.slice(1);async function f(t){return fetch(d,{signal:t})}'
  const foreign = 'async function g(a){return fetch(' + BT + '${this.chamberFileApiBase}${a}' + BT + ')}'
  assert.equal(failures([owner, foreign]).length, 1, 'a foreign marker must not satisfy the route owner')
  assert.equal(failures([foreign]).length, 1, 'a missing route declaration must fail')
  // Marker and route in the SAME chunk: present.
  // BOTH patched routes must appear: the host read (consumed by .ok/.json) and the POST open.
  const patched = 'const o="/api/present.host",d=o.slice(1);async function f(t){const n=await fetch(' + BT + '${this.chamberFileApiBase}${d}' + BT + ',{signal:t});if(n.ok){return await n.json()}}'
    + 'async function g(t){return fetch(' + BT + '${this.chamberFileApiBase}${d}' + BT + ',{method:"POST",signal:t})}'
  assert.deepEqual(failures([patched]), [])
})

test('the sourcemap decoder consumes the optional name field (minifier maps)', () => {
  // A fifth field is the name index (esbuild/rollup emit them for minified
  // bindings). Reading only four fields desynchronises every following segment
  // on that line — the artifact gate and the accuracy test would both go blind.
  assert.deepEqual(decodeSourcemapMappings('AAAAA,CACCC'), [[[0, 0, 0, 0], [1, 0, 1, 1]]])
  assert.deepEqual(decodeSourcemapMappings('AAAAA;;CAACC'), [[[0, 0, 0, 0]], [], [[1, 0, 0, 1]]])
})

test('the segment counter and the decoder agree (two readers, one wire format)', () => {
  // The artifact gate counts with countSourcemapSegments while the accuracy tests
  // decode with decodeSourcemapMappings. A one-sided fix (the optional name field
  // is easy to miss) would blind the gate without failing any map assertion.
  const countFromDecoded = (mappings) => {
    const counts = new Map()
    for (const segments of decodeSourcemapMappings(mappings)) {
      for (const segment of segments) {
        if (segment.length !== 4) continue
        counts.set(segment[1], (counts.get(segment[1]) ?? 0) + 1)
      }
    }
    return counts
  }
  const fixture = 'AAAAA,CACCC;;CAACC'
  assert.deepEqual(countSourcemapSegments(fixture), countFromDecoded(fixture))
  const patched = applyVendorPatches(IDS.workspaceNavigation, readFileSync(FILES.workspaceNavigation, 'utf8'))
  assert.deepEqual(
    countSourcemapSegments(patched.map.mappings),
    countFromDecoded(patched.map.mappings),
    'the emitted map must be counted and read identically',
  )
})

test('the artifact sourcemap gate rejects a patched module without mappings or content', () => {
  const patch = VENDOR_PATCHES[0]
  const suffix = patch.idSuffixes.find((candidate) => candidate.startsWith('packages/')) ?? patch.idSuffixes[0]
  const source = '../../vendor/harness-checkout/' + suffix
  const failuresFor = (maps) => checkVendorPatchSourcemaps(maps)
    .filter((failure) => failure.vendorFile === patch.vendorFile)
  assert.equal(failuresFor([{ sources: [source], sourcesContent: ['pinned'], segmentCounts: new Map([[0, 3]]) }]).length, 0,
    'a mapped source with content passes')
  assert.equal(failuresFor([{ sources: [source], sourcesContent: ['pinned'], segmentCounts: new Map() }]).length, 1,
    'a source that no mapping points at fails')
  assert.equal(failuresFor([{ sources: [source], sourcesContent: [''], segmentCounts: new Map([[0, 3]]) }]).length, 1,
    'a mapped source without content fails')
  assert.equal(failuresFor([{ sources: ['../../src/main.tsx'], sourcesContent: ['x'], segmentCounts: new Map([[0, 1]]) }]).length, 1,
    'a module absent from every chunk map fails')
})

/**
 * A throwaway vendor root for the retirement verdicts. The real tree exercises
 * the happy path above; these fixtures drive the two failure branches.
 */
function retireFixtureRoot(context) {
  const dir = mkdtempSync(join(tmpdir(), 'vendor-retire-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  return {
    root: dir + '/',
    write: (file, text) => {
      const path = join(dir, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
    },
  }
}

const FIXTURE_PATCH = {
  idSuffixes: ['fixture.ts'],
  vendorFile: 'fixture.ts',
  reason: 'fixture reason',
  edits: [{ expect: 'ORIGINAL;', replace: 'PATCHED;' }],
  retireCheck: {
    probes: [{ match: [/FIXED_MARK/], absent: ['ORIGINAL;'] }],
    note: 'upstream carries the fix',
  },
}

test('C9 verdicts separate a retired upstream fix from a construction drift (I-7)', (context) => {
  const fixture = retireFixtureRoot(context)
  fixture.write('fixture.ts', 'ORIGINAL;' + NL)
  const ok = checkVendorPatchSources(fixture.root, [FIXTURE_PATCH])[0]
  assert.equal(ok.verdict, 'ok')
  assert.equal(ok.ok, true)

  // Anchor gone + the fix shape present = retire candidate, still blocking.
  fixture.write('fixture.ts', '// FIXED_MARK' + NL + 'CHANGED;' + NL)
  const candidate = checkVendorPatchSources(fixture.root, [FIXTURE_PATCH])[0]
  assert.equal(candidate.verdict, 'retire-candidate')
  assert.equal(candidate.ok, false)
  assert.match(candidate.detail, /retireCheck matched/)
  assert.match(candidate.detail, /upstream carries the fix/)

  // Anchor gone and no fix shape = plain drift, re-derive against the new pin.
  fixture.write('fixture.ts', 'CHANGED;' + NL)
  const drift = checkVendorPatchSources(fixture.root, [FIXTURE_PATCH])[0]
  assert.equal(drift.verdict, 'drift')
  assert.match(drift.detail, /re-derive the patch against the new pin/)

  // An entry without a retireCheck keeps the drift-only behavior.
  fixture.write('fixture.ts', 'CHANGED;' + NL)
  const noCheck = { ...FIXTURE_PATCH, retireCheck: undefined }
  assert.equal(checkVendorPatchSources(fixture.root, [noCheck])[0].verdict, 'drift')
})

test('live retire probes miss the current pin (a hit is C9 retire-candidate, not drift)', () => {
  // C9 evaluates retireCheck only AFTER an anchor has drifted, so a probe that
  // already matches the pinned source is invisible there: it is either a
  // tautology (a later anchor drift would be misreported as "upstream fixed it")
  // or the upstream fix arrived without moving our anchors. This fence turns red
  // exactly when C9's retire-candidate phase starts: retire the entry, move the
  // upstream shape into RETIRED_PATCHES and delete its artifact marker (I-7).
  let probed = 0
  for (const patch of VENDOR_PATCHES) {
    if (patch.retireCheck === undefined) continue
    probed += 1
    const verdict = probeVendorPatchRetirement(patch)
    assert.equal(
      verdict.ok,
      false,
      patch.vendorFile + ': retireCheck matches the CURRENT pin (' + verdict.detail + ') - C9 would report retire-candidate: retire the entry + its marker',
    )
    assert.ok(!verdict.detail.includes('unreadable'),
      patch.vendorFile + ': retireCheck could not read the pinned source, so this fence proves nothing (' + verdict.detail + ')')
  }
  assert.ok(probed > 0, 'the live fence must cover at least one retireCheck entry')
})

test('C9 reports drift when a multi-behavior patch gets a scheduler-shaped comment', (context) => {
  const fixture = retireFixtureRoot(context)
  const assembly = VENDOR_PATCHES.find(patch => patch.vendorFile.endsWith('/conversation/assembly.ts'))
  const viewport = VENDOR_PATCHES.find(patch => patch.vendorFile.endsWith('/chat/use-chat-viewport.ts'))
  for (const [patch, decoy] of [
    [
      assembly,
      readFileSync(FILES.assembly, 'utf8').replace(
        '// Cross three paint opportunities before publishing high-frequency stream updates.',
        '// Record stream budget with performance.now().',
      ),
    ],
    [
      viewport,
      readFileSync(FILES.chatViewport, 'utf8').replace(
        "    const scroll = this.readScroll()\n    if (scroll !== null) this.events?.scroll(scroll)",
        "    // requestAnimationFrame is one option for later.\n    const scroll = this.readScroll()\n    if (scroll !== null) this.events?.scroll(scroll)",
      ),
    ],
  ]) {
    fixture.write(patch.vendorFile, decoy)
    const [result] = checkVendorPatchSources(fixture.root, [patch])
    assert.equal(result.verdict, 'drift', patch.vendorFile)
    assert.match(result.detail, /independently|retireCheck not matched/u, 'report the separate retirement conditions')
  }
})

test('retired patches are fenced by their ensure assertion', (context) => {
  const fixture = retireFixtureRoot(context)
  fixture.write('fixed.ts', 'const engineIndependent = true;' + NL)
  const entry = { vendorFile: 'fixed.ts', reason: 'fixture fix', ensure: 'const engineIndependent = true;' }
  assert.equal(checkRetiredPatches(fixture.root, [entry])[0].ok, true)
  fixture.write('fixed.ts', 'const regressed = true;' + NL)
  const missing = checkRetiredPatches(fixture.root, [entry])[0]
  assert.equal(missing.ok, false)
  assert.match(missing.detail, /ensure matched 0 times/)
  fixture.write('fixed.ts', 'const engineIndependent = true;' + NL + 'const engineIndependent = true;' + NL)
  assert.match(checkRetiredPatches(fixture.root, [entry])[0].detail, /matched 2 times/)
})

test('the live registry declares a retirement form per patch and no orphan artifact marker', () => {
  assert.deepEqual(vendorPatchRegistryProblems(), [])
  for (const patch of VENDOR_PATCHES) {
    assert.ok(patch.retireCheck !== undefined || patch.noRetireForm !== undefined, patch.vendorFile)
  }
  // Retired at the 0.2.0-rc.1 pin: the running-row sweep moved into the shared
  // TextShimmer and the intrinsic check became engine-independent. A
  // retire-candidate moves here and deletes its patch + marker in the same change.
  assert.deepEqual(RETIRED_PATCHES.map((entry) => entry.vendorFile), [
    'dsh-client-ui-settings-general/src/client/GeneralSection.module.css',
    'dsh-api-session-controller/src/client/sessions/session.ts',
    'dsh-client-ui-primitives/src/client/TextShimmer.module.css',
    'dsh-util-values/src/index.ts',
    // 0.2.3-alpha.1: upstream compiles theme CSS into bundle resources (plain CSS
    // imports) instead of appending per-shell <style data-plugin-css> tags, so the
    // page-global stylesheet singleton patch has nothing left to patch; the module
    // resources are installed by the per-renderer DocumentStyles, deduped by the
    // document-styles page-global entry.
    'dsh-client-ui-theme/src/client/styles.ts',
  ])
  for (const entry of RETIRED_PATCHES) {
    assert.equal(typeof entry.reason, 'string')
    assert.ok(entry.reason.length > 0)
    assert.equal(typeof entry.ensure, 'string')
  }
  // The retired command-row sweep entry must stay out of the registry.
  assert.equal(
    VENDOR_PATCHES.find((patch) => patch.vendorFile.includes('GenericCommandCard')),
    undefined,
    'the retired command-row sweep patch is deleted',
  )
  for (const marker of VENDOR_PATCH_MARKERS) {
    assert.equal(
      VENDOR_PATCHES.some((patch) => patch.vendorFile === marker.vendorFile),
      true,
      'orphan artifact marker (its patch was retired without deleting the marker): ' + marker.vendorFile,
    )
  }
})
test('the summary/diff store prefixes only the wire URL and keeps the state key (executed patched class)', async () => {
  const source = readFileSync(FILES.hostReadStore, 'utf8')
  const patched = applyVendorPatches(IDS.hostReadStoreReal, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-deliverables/src/client/host-read-store.ts'])

  const makeStore = (code) => {
    const seen = []
    const Store = evaluateSlice(code, {
      from: 'export class HostReadStore',
      params: {
        createSnapshotStore: fakeSnapshotStore,
        fetch: async (input) => {
          seen.push(String(input))
          return { ok: true }
        },
      },
      binding: 'HostReadStore',
    })
    const policy = { loading: 'loading', failed: 'error', retryable: () => false, decode: async () => 'decoded' }
    return { store: new Store(policy), seen }
  }
  const route = 'api/changes.summary?sessionId=s1&seq=3'

  // Upstream shape: no base assigned, the document-relative request stands.
  const upstream = makeStore(source)
  await upstream.store.loadUrl(route)
  assert.equal(upstream.seen[0], route)

  // Chamber: the wire URL carries the prefix, the state key does NOT.
  const chamber = makeStore(patched.code)
  chamber.store.chamberFileApiBase = '/api/i/local/'
  await chamber.store.loadUrl(route)
  assert.equal(chamber.seen[0], '/api/i/local/' + route)
  assert.deepEqual(Object.keys(chamber.store.state.getSnapshot()), [route],
    'the state key stays the authenticated URL the callers and the controller key on')
})

test('saved-file feedback reveals the local receipt without sending the path to a remote Session', async () => {
  const source = readFileSync(FILES.fileMenus, 'utf8')
  const { code } = applyVendorPatches(IDS.fileMenus, source)
  const run = async (desktop, status = 'saved') => {
    const opened = []
    let action
    const lifetime = new AbortController()
    const save = evaluateSlice(code, {
      from: '  const save = async',
      to: '  const copy = async',
      loader: 'tsx',
      binding: 'save',
      params: {
        actions: { save: async () => ({ status, path: '/local/receipt.png' }) },
        lifetime, t: key => key,
        document: { documentElement: { dataset: { platform: 'darwin' } } },
        window: { dshDesktop: desktop },
        ctx: {
          contextMenus: { notify: (_message, _ok, value) => { action = value } },
          remote: { desktopFiles: { open: async (...args) => { opened.push(args); return { ok: true } } } },
        },
      },
    })
    await save({}, 'download')
    return { action, lifetime, opened }
  }
  const revealed = []
  const native = { fileActions: { reveal: async path => { revealed.push(path) } } }
  const local = await run(native)
  await local.action.run()
  assert.deepEqual(revealed, ['/local/receipt.png'])
  assert.deepEqual(local.opened, [])
  local.lifetime.abort()
  await assert.rejects(local.action.run(), { name: 'AbortError' })
  assert.equal(revealed.length, 1)
  const web = await run(undefined)
  await web.action.run()
  assert.deepEqual(web.opened, [[{ path: '/local/receipt.png', action: 'reveal' }, web.lifetime.signal]])
  assert.equal((await run(native, 'requested')).action, undefined)
  assert.equal((await run(native, 'cancelled')).action, undefined)
})

test('the file-actions menu source URL resolves against the per-entry base (executed patched resolve)', async () => {
  const source = readFileSync(FILES.fileMenus, 'utf8')
  const { code } = applyVendorPatches(IDS.fileMenus, source)
  assert.notEqual(code, undefined)
  const runMenu = async (text, basePath, boundPath) => {
    let captured
    const registrations = []
    const ctx = {
      get: (key) => key === 'chamberSourceBoundBasePath' ? boundPath : key === 'chamberBasePath' ? basePath : undefined,
      effect: (effect) => { effect() },
      contextMenus: {
        register: (registration) => { registrations.push(registration); return () => {} },
        notify: () => {},
      },
      remote: {
        workspaceFiles: { stat: async () => ({ ok: true, value: { absolutePath: '/w/a.png' } }) },
        desktopFiles: { open: async () => ({ ok: true }) },
      },
    }
    const actions = {
      canSaveAs: false,
      save: async (fileSource, mode) => { captured = { fileSource, mode }; return { status: 'requested' } },
      copyImage: async () => {},
    }
    const registerFileMenus = evaluateSlice(text, {
      from: 'export function registerFileMenus',
      loader: 'tsx',
      binding: 'registerFileMenus',
      params: {
        ctx, actions, t: (key) => key,
        mime: { getType: () => 'image/png' },
        fileMediaUrl: (base, path) => `${base}::${path}`,
        document: { baseURI: 'http://127.0.0.1:30800/' },
        window: {},
      },
    })
    registerFileMenus(ctx, actions, (key) => key)
    const registration = registrations.find((entry) => entry.id === 'file-actions.file')
    assert.notEqual(registration, undefined)
    const items = await registration.resolve({ sessionId: 's1', path: '/w/a.png' }, new AbortController().signal)
    const download = items.find((item) => item.id === 'download')
    assert.notEqual(download, undefined)
    await download.run()
    return captured
  }
  const local = await runMenu(code, '/api/i/local')
  assert.equal(local.mode, 'download')
  assert.equal(local.fileSource.url, 'http://127.0.0.1:30800/api/i/local/::/w/a.png')
  const bound = '/api/i/dsh-remote/_source/' + 'a'.repeat(64)
  const sourceBound = await runMenu(code, '/api/i/dsh-remote', bound)
  assert.equal(sourceBound.fileSource.url, 'http://127.0.0.1:30800' + bound + '/::/w/a.png')
  assert.equal((await runMenu(code, '/api/i/local///')).fileSource.url,
    'http://127.0.0.1:30800/api/i/local/::/w/a.png', 'trailing slashes normalize before the absolute base')
  assert.equal((await runMenu(code, undefined)).fileSource.url, 'http://127.0.0.1:30800/::/w/a.png',
    'an absent chamber fact keeps document.baseURI')
  // Negative control: the unpatched menu resolves every source against document.baseURI.
  assert.equal((await runMenu(source, '/api/i/local')).fileSource.url, 'http://127.0.0.1:30800/::/w/a.png')
})

test('the delivery-card file actions carry the per-entry base path (executed patched component)', () => {
  const source = readFileSync(FILES.deliverables, 'utf8')
  const patched = applyVendorPatches(IDS.deliverablesReal, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-deliverables/src/client/Deliverables.tsx'])

  const render = (code, basePath, execHost) => {
    const slots = []
    const React = { createElement: (type, props) => ({ type, props }), Fragment: Symbol('fragment') }
    const Deliverables = evaluateSlice(code, {
      from: 'export function Deliverables',
      loader: 'tsx',
      transform: { jsx: 'transform' },
      params: {
        React,
        css: {},
        COLLAPSED_PRESENTED_COUNT: 4,
        useCallback: callback => callback,
        useState: (initial) => [initial, () => {}],
        useEffect: () => {},
        PresentedFileRow: function PresentedFileRow() {},
        TurnChangedFiles: function TurnChangedFiles() {},
        Button: function Button() {},
        IconChevronDownOutlineRegular: function IconChevronDownOutlineRegular() {},
        IconChevronUpOutlineRegular: function IconChevronUpOutlineRegular() {},
        presentedFileUrl: (sessionId, seq, index) => 'api/present.open?sessionId=' + sessionId + '&seq=' + seq + '&index=' + index,
        changesSummaryUrl: (sessionId, seq) => 'api/changes.summary?sessionId=' + sessionId + '&seq=' + seq,
        // 0.4.0-alpha.1: relative paths resolve from the Session's current working directory.
        resolveWorkspacePath: (cwd, path) => path.startsWith('/') ? path : cwd + '/' + path,
        resolveWorkingDirectory: (workingDirectory, cwd) => workingDirectory ?? cwd,
      },
      binding: 'Deliverables',
    })
    Deliverables({
      matched: { changes: null, presented: [{ seq: 1, index: 0, path: 'a.txt' }] },
      sessionId: 'local',
      openFile: () => {}, openPresented: () => {}, openChangesReview: () => {},
      loadChangesSummary: () => {}, loadChangesDiff: () => {}, reloadPresentedHost: () => {},
      useChangesDiff: () => undefined, useChangesSummary: () => undefined, useSession: (selector) => selector({ cwd: '/w' }), useProjection: key => key === 'workingDirectoryHost' ? execHost : undefined,
      usePresentedHost: (selector) => selector({ available: true }), usePresentedOpen: (selector) => selector({}),
      useShowCodeDiff: (selector) => selector(false), t: (key) => key,
      // 0.2.2-alpha.3: the delivery card opens the context-menu bindings at render.
      useContextMenu: () => ({ getTriggerProps: () => ({}) }),
      renderSlot: (name, owner) => { slots.push({ name, owner }); return null },
      ...(basePath === undefined ? {} : { chamberFileApiBase: basePath }),
    })
    return slots
  }

  const chamber = render(patched.code, '/api/i/local')
  assert.equal(chamber[0].name, 'deliverables.file.actions')
  assert.equal(chamber[0].owner.artifactPath, '/w/a.txt')
  assert.equal(chamber[0].owner.hostId, undefined)
  const remote = render(patched.code, '/api/i/local', { id: 'worker', cwd: '/nested' })[0].owner
  assert.equal(remote.artifactPath, '/nested/a.txt')
  assert.equal(remote.hostId, 'worker')
  assert.equal(remote.available, false)
  assert.equal(chamber[0].owner.actionUrl, '/api/i/local/api/present.open?sessionId=local&seq=1&index=0')
  // An official-layout caller without the prop keeps the upstream relative route.
  assert.equal(render(patched.code, undefined)[0].owner.actionUrl, 'api/present.open?sessionId=local&seq=1&index=0')

  // Negative control: the unpatched component ignores the prop entirely.
  const upstream = render(source, '/api/i/local')
  assert.equal(upstream[0].owner.actionUrl, 'api/present.open?sessionId=local&seq=1&index=0')
  assert.notEqual(upstream[0].owner.actionUrl, '/api/i/local/api/present.open?sessionId=local&seq=1&index=0')
})

test('the review file actions carry the per-entry base path (executed patched component)', () => {
  const source = readFileSync(FILES.reviewTab, 'utf8')
  const patched = applyVendorPatches(IDS.reviewTabReal, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-deliverables/src/client/ReviewTab.tsx'])

  const summaryUrl = (sessionId, seq) => 'api/changes.summary?sessionId=' + sessionId + '&seq=' + seq
  const diffUrl = (sessionId, seq, index) => 'api/changes.diff?sessionId=' + sessionId + '&seq=' + seq + '&index=' + index
  const changedUrl = (sessionId, seq, index) => 'api/changes.open?sessionId=' + sessionId + '&seq=' + seq + '&index=' + index
  const tab = { id: 'changes-review:1', contentId: 'changes-review?seq=2&turn=1', navigation: { revision: 0, params: undefined }, actions: { openResource: () => {} } }

  const render = (code, basePath) => {
    const slots = []
    const React = { createElement: (type, props) => ({ type, props }), Fragment: Symbol('fragment') }
    const ReviewTab = evaluateSlice(code, {
      from: 'export function ReviewTab',
      loader: 'tsx',
      transform: { jsx: 'transform' },
      params: {
        React,
        css: {},
        diffCss: {},
        useState: (initial) => [initial, () => {}],
        useEffect: () => {},
        useMemo: (factory) => factory(),
        useCallback: (callback) => callback,
        parseChangesReviewAddress: () => ({ seq: 2, turn: 1 }),
        navigatedIndex: () => undefined,
        changesSummaryUrl: summaryUrl,
        changesDiffUrl: diffUrl,
        changedFileUrl: changedUrl,
        fileAddressFor: () => '/w/a.txt',
        // 0.4.0-alpha.1: current-working-directory resolution + workspace-relative resolution.
        resolveWorkspacePath: (cwd, path) => path.startsWith('/') ? path : cwd + '/' + path,
        resolveWorkingDirectory: (workingDirectory, cwd) => workingDirectory ?? cwd,
        resolveWorkspacePath: (_cwd, path) => path,
        GROUPED: { format: (value) => String(value) },
        Counts: function Counts() {}, FileDiff: function FileDiff() {}, Menu: function Menu() {},
        PathLabel: function PathLabel() {}, Tooltip: function Tooltip() {},
        IconChevronDownOutlineRegular: function IconChevronDownOutlineRegular() {},
        IconCompareSplitOutlineRegular: function IconCompareSplitOutlineRegular() {},
        IconInspectOutlineRegular: function IconInspectOutlineRegular() {},
        IconNowrapFillRegular: function IconNowrapFillRegular() {},
        IconWrapFillRegular: function IconWrapFillRegular() {},
      },
      binding: 'ReviewTab',
    })
    ReviewTab({
      useTabInfo: () => ({ tab }),
      sessionId: 'local',
      useSession: (selector) => selector({ cwd: '/w' }),
      useProjection: () => undefined,
      useStore: (selector) => selector({ byTab: { [tab.id]: { navigated: 0, index: 0, split: false, wrap: false } } }),
      useChangesSummary: (selector) => selector({ [summaryUrl('local', 2)]: { files: [{ path: 'a.txt', display: 'a.txt', added: 1, deleted: 0 }], turn: 1 } }),
      useChangesDiff: (selector) => selector({}),
      usePresentedHost: (selector) => selector({ available: true }),
      usePresentedOpen: (selector) => selector({}),
      actions: { navigated: () => {}, forget: () => {}, selected: () => {}, toggledSplit: () => {}, toggledWrap: () => {} },
      loadChangesSummary: () => {}, loadChangesDiff: () => {}, reloadPresentedHost: () => {}, openChanged: () => {},
      t: (key) => key,
      renderSlot: (name, owner) => { slots.push({ name, owner }); return null },
      ...(basePath === undefined ? {} : { chamberFileApiBase: basePath }),
    })
    return slots
  }

  const chamber = render(patched.code, '/api/i/local')
  assert.equal(chamber[0].name, 'deliverables.review.file.actions')
  assert.equal(chamber[0].owner.actionUrl, '/api/i/local/api/changes.open?sessionId=local&seq=2&index=0')
  assert.equal(render(patched.code, undefined)[0].owner.actionUrl, 'api/changes.open?sessionId=local&seq=2&index=0')

  const upstream = render(source, '/api/i/local')
  assert.equal(upstream[0].owner.actionUrl, 'api/changes.open?sessionId=local&seq=2&index=0')
  assert.notEqual(upstream[0].owner.actionUrl, '/api/i/local/api/changes.open?sessionId=local&seq=2&index=0')
})

/**
 * Patched packages that are NOT rows of their own: they arrive in the composite graph
 * as dependencies of covered packages (`util-values` is imported by ui-chat and
 * ui-deliverables). Every id here still has to be transformed by the composite build —
 * the buildEnd applied-coverage gate is the authority; a package that is only served
 * from the instance bundle (ui-sidebar-documentpreview) must never join this list.
 */
/**
 * Boot-graph ids `chamber-entry.ts` actually loads: its static imports and the deferred
 * roster, with the trailing `/client` face stripped. This is the precise set a patch can
 * ever be transformed in, so a patched package outside it is a dead patch even when the
 * covered list (a boot-dedupe set, not a load set) still names it.
 */
function entryLoadedIds(entrySource) {
  const ids = new Set()
  for (const match of entrySource.matchAll(/from\s+['"](@[^'"]+)['"]/gu)) {
    ids.add(match[1].replace(/\/(?:client|server)$/u, ''))
  }
  for (const match of entrySource.matchAll(/\[\s*'(@[^']+)'\s*,\s*\(\)\s*=>\s*import\(/gu)) {
    ids.add(match[1])
  }
  return [...ids]
}
const PATCHED_BUNDLED_DEPENDENCY_IDS = Object.freeze(['@deepseek-ai/dsh-util-values'])

/**
 * Covered ids the composite never loads, so a patch on one could never apply: the
 * deliberate skips `chamber-covered.ts` documents in its header (hmr /
 * directory-picker-native) — page-own rows the composite replaces
 * plus host rows the shell drops on purpose. Without this subtraction the covered
 * check below would vouch for a package no module of which reaches the build — the
 * ui-sidebar-documentpreview case can enter through the dedupe list instead of an
 * instance bundle.
 */
const COVERED_BUT_NEVER_LOADED_IDS = Object.freeze([
  '@deepseek-ai/dsh-client-hmr',
  '@deepseek-ai/dsh-client-ui-directory-picker-native',
  '@deepseek-ai/dsh-client-ui-react',
])

test('every registered vendor patch targets a composite-covered package or dependency', () => {
  // A patch applies only to modules THIS build transforms. Registering one for an
  // instance-bundled row can never apply and fails buildEnd (the ui-sidebar-documentpreview case), so assert graph membership here for early
  // feedback instead of waiting for a full build to fail. buildEnd stays the
  // authority: this names the boot-dedupe set minus the documented skips, not the
  // transformed-module set itself.
  for (const id of COVERED_BUT_NEVER_LOADED_IDS) {
    assert.ok(CHAMBER_COVERED_IDS.includes(id), 'the skip list names an id the covered set lost: ' + id)
  }
  // Pin the constant to the header that documents these skips (chamber-covered.ts):
  // renaming an id, or adding a skip without the header (or vice versa), fails here.
  const coveredHeader = readFileSync(new URL('../src/chamber-covered.ts', import.meta.url), 'utf8')
  for (const id of COVERED_BUT_NEVER_LOADED_IDS) {
    const short = id.replace(/^@[^/]+\//u, '').replace(/^dsh-(client-|chamber-)/u, '')
    assert.ok(coveredHeader.includes(short), 'the covered header no longer documents a skip: ' + short)
  }
  // The chamber layout imports vendor implementation files without loading
  // the official layout registration, which would declare a second root slot.
  const layout = readFileSync(new URL('../../dsh-chamber-client-ui-layout/src/client/index.ts', import.meta.url), 'utf8')
  const packages = VENDOR_PATCHES
    // The layout fork itself is the re-export shim: its vendor files are transformed
    // through the composite's `export *` even when the shim no longer names each one.
    .filter(({ vendorFile }) => !vendorFile.startsWith('dsh-client-ui-layout/')
      && !layout.includes(`from '@deepseek-ai/${vendorFile}'`))
    .map(({ vendorFile }) => '@deepseek-ai/' + vendorFile.slice(0, vendorFile.indexOf('/')))
  // Precision on top of the covered-list check: the covered set is a boot-DEDUPE set, so a
  // phantom id (covered but never loaded) would pass it while its patch can never apply.
  // Bind every patched package to the ids chamber-entry.ts actually loads (plus the listed
  // bundled dependency), and prove the never-loaded list stays disjoint from that set.
  const entrySource = readFileSync(new URL('../src/chamber-entry.ts', import.meta.url), 'utf8')
  // The boot kernel (dsh-client-web) owns the kernel-adopted rows the composite does not
  // import itself: modules and ui-renderer are value-imported there, so a patch on them is
  // transformed by this build just like a composite row.
  const kernelSource = readFileSync(new URL('../../dsh-client-web/src/boot.ts', import.meta.url), 'utf8')
  const loaded = [...new Set([...entryLoadedIds(entrySource), ...entryLoadedIds(kernelSource)])]
  const notLoaded = [...new Set(packages)].filter((id) => !loaded.includes(id) && !PATCHED_BUNDLED_DEPENDENCY_IDS.includes(id))
  assert.deepEqual(notLoaded, [], 'a patched package is not loaded by chamber-entry.ts: its patch can never apply')
  const loadedSkips = COVERED_BUT_NEVER_LOADED_IDS.filter((id) => loaded.includes(id))
  assert.deepEqual(loadedSkips, [], 'the never-loaded list names an id the entry actually loads')
  // A patched package in the skip list can never be transformed, so its patch would fail
  // buildEnd (or silently no-op behind a green fixture). Assert disjointness directly; the
  // covered set alone is a lower bound, and an unlisted phantom id still fails loudly at
  // buildEnd - later, which is the documented residual of this early check.
  const packagesInSkipList = [...new Set(packages)].filter((id) => COVERED_BUT_NEVER_LOADED_IDS.includes(id))
  assert.deepEqual(packagesInSkipList, [], 'a patched package sits in the never-loaded skip list')
  const unchecked = [...new Set(packages)].filter((id) => (
    !CHAMBER_COVERED_IDS.includes(id) && !PATCHED_BUNDLED_DEPENDENCY_IDS.includes(id)
  ))
  assert.deepEqual(unchecked, [],
    'a patched vendor package is neither composite-covered nor a listed bundled dependency: '
  )
})

test('the deliverables base wiring and the read-store field it writes stay registered together', () => {
  // ui-deliverables/src/client/index.ts assigns `.chamberFileApiBase` on both read stores — a
  // field that exists only because of the host-read-store entry. Retire that entry alone and the
  // index anchor still matches upstream text, the build stays green, and the write becomes a
  // silent no-op: summary/diff reads fall back to the control-plane origin. Bind the pair.
  const indexPatch = VENDOR_PATCHES.find((patch) => patch.vendorFile === 'dsh-client-ui-deliverables/src/client/index.ts')
  assert.notEqual(indexPatch, undefined, 'the deliverables index entry is registered')
  const writes = indexPatch.edits.some((edit) => edit.replace.includes('.chamberFileApiBase ='))
  assert.equal(writes, true, 'the index entry still hands the base to the read stores')
  const storePatch = VENDOR_PATCHES.find((patch) => patch.vendorFile === 'dsh-client-ui-deliverables/src/client/host-read-store.ts')
  assert.notEqual(storePatch, undefined, 'a base write without the read-store entry is a silent no-op')
  assert.equal(
    storePatch.edits.some((edit) => edit.replace.includes('chamberFileApiBase')),
    true,
    'the read-store entry no longer declares the field the index writes',
  )
})

test('the deliverables index insert anchors at the read-store constructions (execution order)', () => {
  // The second index edit inserts the base declaration plus both field writes. Anchoring it
  // anywhere else (e.g. after the apply() header) keeps every text-level check green while
  // the emitted code reads `summaries` before initialization - a TDZ ReferenceError at boot.
  // Bind the expect to the store constructions AND assert the patched statement order.
  const patch = VENDOR_PATCHES.find((candidate) => candidate.vendorFile === 'dsh-client-ui-deliverables/src/client/index.ts')
  assert.notEqual(patch, undefined, 'the deliverables index entry is registered')
  const insert = patch.edits.find((edit) => edit.replace.includes('chamberFileApiBase'))
  assert.notEqual(insert, undefined, 'the index entry still inserts the base wiring')
  assert.ok(insert.expect.includes('const summaries = new ChangesSummaryStore()'), 'the insert anchor must sit at the summary store construction')
  assert.ok(insert.expect.includes('const diffs = new ChangesDiffStore()'), 'the insert anchor must sit at the diff store construction')
  const patched = applyVendorPatches(IDS.deliverablesIndex, readFileSync(FILES.deliverablesIndex, 'utf8')).code
  const at = (needle) => {
    const index = patched.indexOf(needle)
    assert.notEqual(index, -1, 'the patched output lost: ' + needle)
    return index
  }
  const summaryStore = at('const summaries = new ChangesSummaryStore()')
  const diffStore = at('const diffs = new ChangesDiffStore()')
  const baseDecl = at("const chamberBasePath = (ctx.get('chamberSourceBoundBasePath')")
  const summaryWrite = at('summaries.chamberFileApiBase =')
  const diffWrite = at('diffs.chamberFileApiBase =')
  assert.ok(summaryStore < baseDecl && diffStore < baseDecl, 'the base declaration must follow both store constructions')
  assert.ok(baseDecl < summaryWrite && summaryWrite < diffWrite, 'the field writes must follow the declaration, summary then diff')
})

test('the ui-chat file-image pair (AssistantMarkdown + ChatView) retires together', () => {
  // Both halves read the same root prop; retiring one alone leaves the other resolving
  // against document.baseURI on an N-ctx page. The deliverables index + read-store pair
  // already has this lock; this is the ui-chat twin, including the forwarding hop.
  const am = VENDOR_PATCHES.find((patch) => patch.vendorFile === 'dsh-client-ui-chat/src/client/chat/AssistantMarkdown.tsx')
  const cv = VENDOR_PATCHES.find((patch) => patch.vendorFile === 'dsh-client-ui-chat/src/client/chat/ChatView.tsx')
  assert.notEqual(am, undefined, 'the AssistantMarkdown entry is registered')
  assert.notEqual(cv, undefined, 'a base prop without the chat-view half leaves images on document.baseURI')
  for (const patch of [am, cv]) {
    assert.ok(VENDOR_PATCH_MARKERS.some((marker) => marker.vendorFile === patch.vendorFile), 'both halves keep an artifact marker: ' + patch.vendorFile)
    assert.ok(patch.edits.some((edit) => edit.replace.includes('chamberFileApiBase')), 'both halves still read the root prop: ' + patch.vendorFile)
  }
  assert.ok(VENDOR_PATCHES.some((patch) => patch.vendorFile.endsWith('AssistantNodeView.tsx')), 'the forwarding hop stays registered with the pair')
  assert.ok(VENDOR_PATCH_MARKERS.some((marker) => marker.vendorFile === 'dsh-client-ui-layout/src/client/index.ts'), 'the root prop publication marker must stay registered')
})
test('vendor patch counts stay in the registry, not hand-copied in README/docs', () => {
  // Counts drift by construction; the docs point at the single source instead of copying it.
  const docs = [
    '../README.md',
    '../../../docs/design/client/09-client-plugin-runtime-loading.md',
    '../../../docs/checklists/upgrade/upstream-touchpoints.md',
  ]
  for (const docPath of docs) {
    const text = readFileSync(fileURLToPath(new URL(docPath, import.meta.url)), 'utf8')
    assert.match(text, /vendor-patches\.mjs/u, 'the doc must point at the patch registry: ' + docPath)
    assert.doesNotMatch(text, /\d+\s*(?:补丁|文件)\s*\/\s*\d+\s*处?锚点/u,
      'a hand-copied patch count must stay out: ' + docPath)
  }
})

test('an assistant chunk reaches the event feed without marking the session snapshot dirty', () => {
  const source = readFileSync(FILES.followOpen, 'utf8')
  const { code } = applyVendorPatches(IDS.followOpen, source)
  const at = code.indexOf('  private publishAssistantEntry(')
  const end = code.indexOf('  /** Prepend one stream-validated history page.', at)
  assert.ok(at >= 0 && end > at)
  const Session = evaluateSlice(`class Session {\n${code.slice(at, end)}\n}`, {
    from: 'class Session', binding: 'Session',
  })
  const session = new Session()
  const entries = []
  let snapshotChanges = 0
  session.eventSource = { append: entry => entries.push(entry), settleAssistant() {} }
  session.notifier = { markDirty: () => { snapshotChanges += 1 } }
  const chunk = { type: 'transient', event: { type: 'assistant/live-chunk' } }
  session.publishAssistantEntry({ type: 'transient', entry: chunk })
  assert.deepEqual(entries, [chunk])
  assert.equal(snapshotChanges, 0)
  session.publishAssistantEntry({ type: 'abandonment', attemptId: 'fixture' })
  assert.equal(snapshotChanges, 1, 'the existing terminal notification remains observable')
})

test('projection frames preserve unrelated list entries and do not rebuild lineage', () => {
  const source = readFileSync(FILES.sessionManager, 'utf8')
  const { code } = applyVendorPatches(IDS.sessionManager, source)
  let lineageBuilds = 0
  class Notifier {
    constructor(rebuild) { this.rebuild = rebuild }
    markDirty() { this.dirty = true }
    ensureFresh() {
      if (!this.dirty) return
      this.dirty = false
      this.rebuild()
    }
  }
  class ProjectionValueStore {
    snapshot = {}
    values() { return this.snapshot }
    get(key) { return this.snapshot[key] }
    apply(key, value) { this.snapshot = { ...this.snapshot, [key]: value } }
    subscribeAny() {}
  }
  const SessionManager = evaluateSlice(code, {
    from: 'export class SessionManager', to: 'function applyMutation', binding: 'SessionManager',
    params: {
      Notifier, ProjectionValueStore, SessionSeq: value => value,
      flattenLineage(rows) {
        lineageBuilds += 1
        return rows.map(({ agentAvailable: _, ...row }) => ({ ...row, depth: 0 }))
      },
    },
  })
  const manager = new SessionManager({})
  manager.summaries = ['a', 'b'].map(sessionId => ({ sessionId, running: false, updatedAt: 0, blank: true }))
  manager.notifier.markDirty()
  const before = manager.getListSnapshot()
  const seen = lineageBuilds
  manager.handleControlFrame({ type: 'projection', sessionId: 'unlisted', seq: 1, changes: [] })
  const withUnlisted = manager.getListSnapshot()
  assert.deepEqual(withUnlisted.projectionsBySession.unlisted.values, {})
  assert.equal(withUnlisted.items, before.items)
  for (let seq = 1; seq <= 20; seq += 1) {
    manager.handleControlFrame({ type: 'projection', sessionId: 'a', seq, changes: [
      { key: 'title', val: 'session ' + seq },
      { key: 'sessionListMetadata', val: { lastPromptAt: seq, blank: false } },
    ] })
    const next = manager.getListSnapshot()
    assert.equal(next.items[0].title, 'session ' + seq)
    assert.equal(next.items[0].updatedAt, seq)
    assert.equal(next.items[0].blank, false)
    assert.equal(next.items[1], before.items[1])
  }
  assert.equal(lineageBuilds, seen)
  assert.equal(before.items[0].title, undefined, 'published list entries stay immutable')
  manager.summaries = manager.summaries.slice(1)
  manager.notifier.markDirty()
  assert.deepEqual(manager.getListSnapshot().items.map(row => row.sessionId), ['b'])
  assert.equal(lineageBuilds, seen + 1, 'catalog removal still rebuilds lineage')
})

test('each patch artifact marker matches its own bundled source, and no other (fixture lockstep)', async () => {
  // Bundle mode, not a single-file transform: only a real bundle pass renames imported
  // and module-level helpers (the emitted chunk calls `$z1(...)` where the source says
  // `localPathMediaUrl(...)`), and a marker must never depend on such a name. Every
  // non-entry import stays external, so this fixture remains unit-speed.
  const externalPlugin = {
    name: 'chamber-external',
    setup(build) {
      build.onResolve({ filter: /.*/u }, (args) => args.kind === 'entry-point' ? undefined : { external: true })
    },
  }
  const bundle = async (code, file, loader, target = 'esnext') => {
    const result = await esbuild.build({
      stdin: { contents: code, resolveDir: dirname(file), sourcefile: basename(file), loader },
      bundle: true, write: false, minify: true, format: 'esm', platform: 'browser', target, logLevel: 'silent', plugins: [externalPlugin],
    })
    return result.outputFiles.map((output) => output.text).join(NL)
  }
  // Every registered vendor file, so no marker escapes the bundle-mode recipe (the
  // route literal rides beside its own file, and the raw bundle must reject the marker).
  const sources = [
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/searchable-hidden.ts', key: 'foldHidden', real: IDS.foldHidden, loader: 'ts', route: '' },
    { vendorFile: 'dsh-api-session-controller/src/client/sessions/manager.ts', key: 'sessionManager', real: IDS.sessionManager, loader: 'ts', route: '' },
    { vendorFile: 'dsh-api-session-controller/src/client/sessions/projection-store.ts', key: 'projectionStore', real: IDS.projectionStore, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-session/src/client/index.ts', key: 'uiSession', real: IDS.uiSession, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/StatsPills.tsx', key: 'statsPills', real: IDS.statsPills, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/ContextMeter.tsx', key: 'contextMeter', real: IDS.contextMeter, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-permission-presets/src/client/catalog.ts', key: 'permissionCatalog', real: IDS.permissionCatalog, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-permission-presets/src/client/PermissionSelect.tsx', key: 'permissionSelect', real: IDS.permissionSelect, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-api-session-controller/src/client/sessions/service.ts', key: 'sessionService', real: IDS.sessionService, loader: 'ts', route: '' },
    { vendorFile: 'dsh-api-session-controller/src/client/sessions/session.ts', key: 'followOpen', real: IDS.followOpen, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/apply.ts', key: 'chatApply', real: IDS.chatApply, loader: 'ts', route: '' },
    { vendorFile: 'dsh-api-session-controller/src/client/transport.ts', key: 'sessionTransport', real: IDS.sessionTransport, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/conversation/assembler.ts', key: 'trajectoryAssembler', real: IDS.trajectoryAssembler, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/AssistantMarkdown.tsx', key: 'markdown', real: IDS.markdownReal, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-settings-account/src/client/index.ts', key: 'account', real: IDS.accountReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-settings-models/src/client/index.ts', key: 'models', real: IDS.modelsReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-settings-general/src/client/index.ts', key: 'settingsEntry', real: IDS.settingsEntry, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/AssistantNodeView.tsx', key: 'nodeView', real: IDS.nodeView, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/ChatView.tsx', key: 'chatView', real: IDS.chatViewReal, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-reading.ts', key: 'reading', real: IDS.readingReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts', key: 'chatScroll', real: IDS.chatScroll, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-navigation.ts', key: 'chatNavigation', real: IDS.chatNavigation, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-file-upload/src/client/runtime.ts', key: 'upload', real: IDS.uploadReal, loader: 'ts', route: 'api/session.uploadFileBinary' },
    { vendorFile: 'dsh-client-ui-file-drag/src/client/index.ts', key: 'fileDragIndex', real: IDS.fileDragIndex, loader: 'ts', route: '' },
    { vendorFile: 'dsh-session-log-export/src/client/controller.ts', key: 'exportController', real: IDS.exportController, loader: 'ts', route: 'api/session.export' },
    { vendorFile: 'dsh-session-log-export/src/client/index.ts', key: 'exportIndex', real: IDS.exportIndex, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-deliverables/src/client/present-open.ts', key: 'presentOpen', real: IDS.presentOpen, loader: 'ts', route: 'api/present.host' },
    { vendorFile: 'dsh-client-ui-deliverables/src/client/index.ts', key: 'deliverablesIndex', real: IDS.deliverablesIndex, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-deliverables/src/client/host-read-store.ts', key: 'hostReadStore', real: IDS.hostReadStoreReal, loader: 'ts', route: 'api/changes.summary' },
    { vendorFile: 'dsh-client-ui-file-actions/src/client/context-menus.tsx', key: 'fileMenus', real: IDS.fileMenus, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-deliverables/src/client/Deliverables.tsx', key: 'deliverables', real: IDS.deliverablesReal, loader: 'tsx', route: 'api/present.open' },
    { vendorFile: 'dsh-client-ui-deliverables/src/client/ReviewTab.tsx', key: 'reviewTab', real: IDS.reviewTabReal, loader: 'tsx', route: 'api/changes.open' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/conversation/assembly.ts', key: 'assembly', real: IDS.assembly, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/ChatFlow.tsx', key: 'chatFlow', real: FILES.chatFlow, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/ChatGroupSeat.tsx', key: 'chatGroupSeat', real: FILES.chatGroupSeat, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts', key: 'chatSnapshotBuilder', real: FILES.chatSnapshotBuilder, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/conversation/location-index.ts', key: 'conversationLocationIndex', real: FILES.conversationLocationIndex, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-attachment/src/client/drop-events.ts', key: 'attachmentDrop', real: IDS.attachmentDropReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-subagent/src/client/sidebar-chat/index.tsx', key: 'sidebarChat', real: IDS.sidebarChatReal, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-attachment/src/client/ComposerAttachments.tsx', key: 'attachmentComponent', real: IDS.attachmentComponentReal, loader: 'tsx', route: '' },
    // The production target list lowers the optional-chain capability read to a null check; keep the marker fixture on that shape.
    { vendorFile: 'dsh-api-workspace-controller/src/client/model.ts', key: 'workspaceModel', real: IDS.workspaceModel, loader: 'ts', route: '', target: 'es2019' },
    { vendorFile: 'dsh-client-ui-workspace/src/client/navigation.ts', key: 'workspaceNavigation', real: IDS.workspaceNavigation, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-workspace/src/client/index.ts', key: 'workspaceIndex', real: IDS.workspaceIndex, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-theme/src/client/icon-sprite.ts', key: 'iconSprite', real: IDS.iconSpriteReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-renderer/src/client/styles/document-styles.ts', key: 'documentStyles', real: IDS.documentStylesReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-renderer/src/client/scoped-slots.tsx', key: 'scopedSlots', real: FILES.scopedSlots, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-primitives/src/client/Menu.tsx', key: 'menu', real: FILES.menu, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-primitives/src/client/Tooltip.tsx', key: 'tooltip', real: FILES.tooltip, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-primitives/src/client/HoverCard.tsx', key: 'hoverCard', real: FILES.hoverCard, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-renderer/src/client/document-viewport.ts', key: 'documentViewport', real: IDS.documentViewportReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-layout/src/client/theme-presenter.ts', key: 'themePresenter', real: IDS.themePresenter, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-layout/src/client/index.ts', key: 'layoutIndex', real: IDS.layoutIndex, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-viewport.ts', key: 'chatViewport', real: IDS.chatViewportReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx', key: 'reasoningRow', real: IDS.reasoningRowReal, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx', key: 'conversationContent', real: IDS.conversationContentReal, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/ConversationMainPanel.tsx', key: 'conversationMainPanel', real: IDS.conversationMainPanelReal, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-model-selection/src/client/service.ts', key: 'modelService', real: IDS.modelServiceReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/service.ts', key: 'promptService', real: IDS.promptServiceReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/input/hub.ts', key: 'inputHub', real: IDS.inputHubReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/input/facade.ts', key: 'inputFacade', real: IDS.inputFacadeReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx', key: 'conversationInputBar', real: IDS.conversationInputBarReal, loader: 'tsx', route: '', target: 'es2019' },
    { vendorFile: 'dsh-client-ui-model-selection/src/client/ModelSelect.tsx', key: 'modelSelect', real: IDS.modelSelectReal, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-ui-primitives/src/client/markdown/MarkdownText.tsx', key: 'markdownText', real: IDS.markdownTextReal, loader: 'tsx', route: '' },
    { vendorFile: 'dsh-client-shortcuts/src/client/index.ts', key: 'shortcutsIndex', real: IDS.shortcutsIndexReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-shortcuts/src/client/native.ts', key: 'shortcutsNative', real: IDS.shortcutsNativeReal, loader: 'ts', route: '' },
    { vendorFile: 'dsh-client-shortcuts/src/client/dom.ts', key: 'shortcutsDom', real: IDS.shortcutsDomReal, loader: 'ts', route: '' },
  ]
  assert.deepEqual(
    [...new Set(sources.map((source) => source.vendorFile))].sort(),
    [...new Set(VENDOR_PATCHES.map((patch) => patch.vendorFile))].sort(),
    'the bundle fixture must cover every registered vendor file exactly once (entries may share a file)',
  )
  const bundled = []
  for (const entry of sources) {
    const file = FILES[entry.key]
    const source = readFileSync(file, 'utf8')
    const patched = applyVendorPatches(entry.real, source)
    assert.notEqual(patched, undefined, 'the registered patch applies: ' + entry.vendorFile)
    bundled.push({
      entry,
      patched: await bundle(patched.code, file, entry.loader, entry.target) + ' ' + entry.route,
      raw: await bundle(source, file, entry.loader, entry.target) + ' ' + entry.route,
    })
  }
  for (const { entry, patched, raw } of bundled) {
    const marker = VENDOR_PATCH_MARKERS.find((candidate) => candidate.vendorFile === entry.vendorFile)
    assert.notEqual(marker, undefined, 'a marker exists for ' + entry.vendorFile)
    assert.equal(marker.present.test(patched), true, 'the marker matches the bundled patched source: ' + entry.vendorFile)
    assert.equal(marker.present.test(raw), false, 'the marker rejects the bundled unpatched source: ' + entry.vendorFile)
    // Gate-shaped: run the same check the build runs (route-scoped where the marker declares
    // one), so this fixture cannot pass a marker the real gate would drop.
    const gateFailures = checkVendorPatchBundle([patched])
    assert.equal(gateFailures.some((failure) => failure.what === marker.what), false, 'the gate-shaped check accepts: ' + entry.vendorFile)
    if (marker.absent !== undefined) {
      assert.ok(checkVendorPatchBundle([patched, raw]).some((failure) => failure.what === marker.what),
        'a patched asset must not excuse a second asset carrying the old General Settings selector')
    }
    if (marker.route !== undefined) {
      // Falsify the route scoping itself: with the route literal removed, the route-bound
      // marker must disappear from the gate's view (otherwise routeOwned is inert here).
      const withoutRoute = patched.split(marker.route).join('').split(marker.route.replace(/^\//u, '')).join('')
      assert.equal(withoutRoute.includes(marker.route), false, 'the route literal is removable in the fixture: ' + entry.vendorFile)
      const stripped = checkVendorPatchBundle([withoutRoute])
      assert.equal(stripped.some((failure) => failure.what === marker.what), true, 'route scoping hides the marker without its route literal: ' + entry.vendorFile)
    }
    for (const other of bundled) {
      if (other.entry === entry) continue
      assert.equal(marker.present.test(other.patched), false, 'the marker stays disjoint from ' + other.entry.vendorFile)
    }
  }
  // The production minifier rewrites module-level helper names, so a marker that
  // names one would pass this fixture (single-file esbuild keeps the name) yet never
  // match the emitted chunk. Deny-list them explicitly: the lesson of the 10:49 red.
  const renamable = ['localPathMediaUrl', 'fileMediaUrl', 'markdownImageUrl', 'changedFileUrl', 'presentedFileUrl', 'resolveWorkspacePath']
  for (const marker of VENDOR_PATCH_MARKERS) {
    const risky = renamable.filter((token) => marker.present.source.includes(token))
    assert.deepEqual(risky, [], 'marker binds a helper the chunk minifier renames: ' + (marker.vendorFile ?? 'layout'))
  }
})

/** Evaluate one installDocumentDropEvents body with fake document/window/Element/Node. */
function createDropHarness(code, { Element, Node, querySelector = () => null, querySelectorAll = () => [] } = {}) {
  // Slice both module-level helpers: onDrop calls droppedDirectories too.
  const start = code.indexOf('function droppedDirectories')
  assert.notEqual(start, -1, 'installer slice start marker not found')
  const js = esbuild.transformSync(unexport(code.slice(start)), { loader: 'ts' }).code
  const listeners = new Map()
  const windowListeners = new Map()
  const documentElement = {}
  const body = {}
  const documentStub = {
    addEventListener: (type, listener) => {
      const list = listeners.get(type) ?? []
      list.push(listener)
      listeners.set(type, list)
    },
    removeEventListener: () => {},
    querySelector,
    querySelectorAll,
    documentElement,
    body,
  }
  const windowStub = {
    addEventListener: (type, listener) => {
      const list = windowListeners.get(type) ?? []
      list.push(listener)
      windowListeners.set(type, list)
    },
    removeEventListener: () => {},
    innerWidth: 1024,
    innerHeight: 768,
  }
  // 0.2.2: the module imports FILE_DRAG_TOKEN_TYPE from dsh-util-file-drag; the slice keeps
  // the reference but not the import, so feed the literal the pinned util exports.
  const install = new Function('document', 'window', 'Element', 'Node', 'FILE_DRAG_TOKEN_TYPE', js + NL + 'return installDocumentDropEvents')(
    documentStub, windowStub, Element, Node, 'application/x-dsh-file',
  )
  return {
    install,
    dispatch: (type, event) => {
      event.type = type
      for (const listener of listeners.get(type) ?? []) listener(event)
    },
    dispatchWindow: (type, event) => {
      for (const listener of windowListeners.get(type) ?? []) listener(event)
    },
    documentElement,
    body,
  }
}

/** Single-installer convenience used by the intake-containment test. */
function installDropEvents(code, options) {
  const harness = createDropHarness(code, options)
  return { install: harness.install, drop: (event) => harness.dispatch('drop', event) }
}

test('a Session drag publishes right-sidebar targets in its own shell only', () => {
  const raw = readFileSync(FILES.sidebarChat, 'utf8')
  const { code } = applyVendorPatches(IDS.sidebarChatReal, raw)
  const measure = (module, { standalone = false, outside = false, hidden = false } = {}) => {
    const panel = width => ({
      getAttribute: () => 'current', hasAttribute: () => false, getBoundingClientRect: () => ({ width }),
    })
    const owner = {
      getAttribute: () => 'remote', matches: () => hidden, querySelectorAll: () => [panel(360)],
    }
    const doc = Object.assign(new EventTarget(), {
      documentElement: { clientWidth: 1200, clientHeight: 900 },
      querySelector: () => standalone ? null : owner,
      // A different shell has the same Session id and appears first in the page.
      querySelectorAll: () => standalone ? [panel(360)] : [panel(210), panel(360)],
      closest: () => standalone || outside ? null : owner, parentElement: null,
    })
    const trackSessionDrags = evaluateSlice(module, {
      from: 'function frameColumnOf(', to: '/** Navigation injected',
      binding: 'trackSessionDrags', params: { SESSION_DRAG_TYPE: 'application/x-dsh-session' },
    })
    const mount = chamberInstanceId => evaluateSlice(module, {
      from: module === raw ? '    const drags = trackSessionDrags' : '    const sourceId = (ctx as',
      to: '    const injected: SessionDropZoneInjected', loader: 'tsx',
      binding: 'drags',
      params: { document: doc, trackSessionDrags,
        ctx: { chamberInstanceId, sidebarRight: { mounted: { getSnapshot: () => 'current' } } } },
    })
    const targets = (standalone ? [undefined] : ['local', 'remote', undefined]).map(mount)
    doc.dispatchEvent(Object.assign(new Event('dragstart'), {
      dataTransfer: { getData: key => key === 'application/x-dsh-session' ? 'dragged' : '' },
    }))
    const widths = targets.map(target => target.source.getSnapshot()?.targets[0].width)
    for (const target of targets) target.dispose()
    return widths
  }
  assert.deepEqual(measure(raw), [210, 210, 210])
  assert.deepEqual(measure(code), [undefined, 360, undefined])
  assert.deepEqual(measure(code, { hidden: true }), [undefined, undefined, undefined])
  assert.deepEqual(measure(code, { outside: true }), [undefined, undefined, undefined])
  assert.deepEqual(measure(code, { standalone: true }), measure(raw, { standalone: true }))
})

test('the attachment drop intake is contained to the view its listener belongs to (executed patched installer)', () => {
  const source = readFileSync(FILES.attachmentDrop, 'utf8')
  const patched = applyVendorPatches(IDS.attachmentDropReal, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-attachment/src/client/drop-events.ts'])

  class NodeStub {}
  class ElementStub extends NodeStub { closest() { return null } }
  const insideNode = new ElementStub()
  const outsideNode = new ElementStub()
  const owner = { matches: () => false, contains: (node) => node === insideNode }
  // 0.2.2 intakes only when the resolved file list is non-empty (an empty drop is a no-op),
  // so the fixture has to carry one file for the intake path to be observable.
  const dropEvent = (target) => ({
    dataTransfer: { types: ['Files'], files: [{ name: 'a.png' }], items: [] },
    target,
    preventDefault: () => {},
  })

  const run = (code) => {
    const calls = []
    const harness = installDropEvents(code, { Element: ElementStub, Node: NodeStub })
    harness.install(true, (files, directories) => { calls.push({ files, directories }) }, { current: 0 }, () => {}, () => undefined, () => owner)
    harness.drop(dropEvent(insideNode))
    harness.drop(dropEvent(outsideNode))
    return calls
  }

  assert.equal(run(patched.code).length, 1, 'the patched installer intakes only the drop inside its own view')
  assert.equal(run(source).length, 2, 'negative control: the unpatched installer intakes both (the fan-out)')

  // owner 解析失败时的兜底：文档里没有任何实例壳 = 官方布局 → 按上游放行；
  // 有壳却解析不到自己 = 挂载脱离等异常 → 拒绝（fail-closed）。
  const dropIn = (code, querySelector) => {
    const calls = []
    const harness = installDropEvents(code, { Element: ElementStub, Node: NodeStub, querySelector })
    harness.install(true, () => { calls.push(1) }, { current: 0 }, () => {}, () => undefined, () => null)
    harness.drop(dropEvent(insideNode))
    return calls.length
  }
  assert.equal(dropIn(patched.code, () => null), 1, 'a layout with no instance shells keeps upstream behaviour')
  assert.equal(dropIn(patched.code, () => ({})), 0, 'an unresolvable owner beside mounted shells is refused')
})

/** Evaluate the patched ComposerAttachments with hook stubs; capture its installer wiring and wrapper element. */
function renderAttachments(code) {
  const start = code.indexOf('export function ComposerAttachments({')
  assert.notEqual(start, -1, 'component slice start marker not found')
  const js = esbuild.transformSync(unexport(code.slice(start)), { loader: 'tsx' }).code
  const installed = []
  const refs = []
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children },
    }),
  }
  const useState = (initial) => [initial, () => {}]
  const useRef = (initial) => {
    const ref = { current: initial }
    refs.push(ref)
    return ref
  }
  const useMemo = (fn) => fn()
  const useCallback = (fn) => fn
  const useEffect = (fn) => { fn() }
  const installDocumentDropEvents = (...args) => { installed.push(args); return () => {} }
  const component = new Function(
    'React', 'useState', 'useRef', 'useMemo', 'useCallback', 'useEffect', 'installDocumentDropEvents',
    'css', 'DropOverlay', 'AttachmentRail', 'FileCard', 'ImageLightbox',
    'dropOverlayLabels', 'attachmentRailLabels', 'fileCardLabels', 'lightboxLabels', 'IconCloseFillRegular',
    js + NL + 'return ComposerAttachments',
  )(
    React, useState, useRef, useMemo, useCallback, useEffect, installDocumentDropEvents,
    {}, () => null, () => null, () => null, () => null, () => ({}), () => ({}), () => ({}), () => ({}), () => null,
  )
  const element = component({
    attachments: [], canAcceptDrop: true, onAddFiles: () => {}, onRemoveAttachment: () => {},
    uploads: {}, onRetryFile: () => {}, dropLimits: {}, t: (key) => key,
    // alpha.3: the renderer-bound `useDocumentPortal` seat (was injected differently before).
    useDocumentPortal: () => () => null,
  })
  return { installed, refs, element }
}

test('the attachment component hands its own view resolver to the drop installer (executed patched component)', () => {
  const source = readFileSync(FILES.attachmentComponent, 'utf8')
  const patched = applyVendorPatches(IDS.attachmentComponentReal, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-attachment/src/client/ComposerAttachments.tsx'])

  const { installed, refs, element } = renderAttachments(patched.code)
  assert.equal(installed.length, 1, 'the install effect runs once')
  assert.equal(installed[0].length, 6, 'the installer receives the file-drag resolver and then its owner resolver')
  const ownerView = installed[0][5]
  assert.equal(typeof ownerView, 'function')

  // The wrapper carries the ref (display:contents generates no box) and the resolver reads the view root from it.
  assert.equal(element.type, 'span')
  assert.equal(element.props.style.display, 'contents')
  assert.equal(element.props.ref, refs[1], 'the wrapper ref is the one the resolver reads')

  const sentinel = {}
  let selector = null
  refs[1].current = { closest: (value) => { selector = value; return sentinel } }
  assert.equal(ownerView(), sentinel)
  assert.equal(selector, '[data-instance]')
  refs[1].current = null
  assert.equal(ownerView(), null, 'a detached mount resolves to null (the installer then fails closed)')

  // Negative control: the unpatched component never passes a resolver at all.
  const raw = renderAttachments(source)
  assert.equal(raw.installed[0].length, 5, 'the unpatched installer call has no owner argument')
})

test('a hidden shell cannot veto or overlay the visible shell drag (executed patched handlers)', () => {
  const source = readFileSync(FILES.attachmentDrop, 'utf8')
  const patched = applyVendorPatches(IDS.attachmentDropReal, source)
  assert.notEqual(patched, undefined)

  class NodeStub {}
  class ElementStub extends NodeStub { closest() { return null } }
  const insideNode = new ElementStub()
  const visibleOwner = { matches: () => false, contains: (node) => node === insideNode }
  const hiddenOwner = { matches: () => true, contains: () => false }
  const run = (code) => {
    const harness = createDropHarness(code, { Element: ElementStub, Node: NodeStub })
    const active = []
    harness.install(true, () => {}, { current: 0 }, (value) => { active.push(['visible', value]) }, () => undefined, () => visibleOwner)
    harness.install(false, () => {}, { current: 0 }, (value) => { active.push(['hidden', value]) }, () => undefined, () => hiddenOwner)
    const event = {
      dataTransfer: { types: ['Files'], files: [], items: [], dropEffect: 'unset' },
      target: insideNode,
      clientX: 10,
      clientY: 10,
      preventDefault: () => {},
    }
    harness.dispatch('dragover', event)
    harness.dispatch('dragenter', event)
    harness.dispatch('dragleave', event)
    return { event, active }
  }

  const patchedRun = run(patched.code)
  assert.equal(patchedRun.event.dataTransfer.dropEffect, 'copy', 'the visible shell keeps the copy effect')
  assert.deepEqual(patchedRun.active, [['visible', true], ['visible', false]], 'only the visible shell reacts to the whole drag sequence (enter/leave)')

  // Negative control: upstream lets the hidden (false, later-registered) shell veto and overlay.
  const rawRun = run(source)
  assert.equal(rawRun.event.dataTransfer.dropEffect, 'none', 'negative control: the hidden shell vetoes')
  assert.deepEqual(rawRun.active.filter(([who]) => who === 'hidden'), [['hidden', true], ['hidden', false]], 'negative control: the hidden shell reacts too')
})

test('only the target shell and page-level modal dialogs can claim a file drag', () => {
  const { code } = applyVendorPatches(IDS.attachmentDropReal, readFileSync(FILES.attachmentDrop, 'utf8'))
  class NodeStub {}
  class ElementStub extends NodeStub {
    constructor(owner) { super(); this.owner = owner }
    closest(selector) { return selector === '[data-instance]' ? this.owner : null }
  }
  const owner = (inactive = false) => ({
    inactive, contains(node) { return node.owner === this },
    matches(selector) {
      assert.equal(selector, '.instance-hidden, .instance-pending, .instance-veil-held')
      return this.inactive
    },
  })
  const visible = owner()
  const hidden = owner(true)
  const target = new ElementStub(visible)
  const portal = new ElementStub(null)
  const dialogs = [new ElementStub(hidden)]
  const harness = createDropHarness(code, {
    Element: ElementStub,
    Node: NodeStub,
    querySelectorAll: selector => {
      assert.equal(selector, '[role="dialog"][aria-modal="true"]')
      return dialogs
    },
  })
  const deliveries = []
  const active = []
  for (const view of [hidden, visible]) {
    harness.install(true, () => deliveries.push(view), { current: 0 }, value => active.push([view, value]), () => undefined, () => view)
  }
  const drag = (type, node, claimed = false) => {
    const event = {
      target: node, defaultPrevented: claimed, preventDefault() { this.defaultPrevented = true },
      dataTransfer: { types: ['Files'], files: [{ name: 'local.png' }], items: [], dropEffect: claimed ? 'copy' : 'unset' },
    }
    harness.dispatch(type, event)
    return event
  }
  assert.equal(drag('dragover', target).dataTransfer.dropEffect, 'copy')
  drag('dragenter', target)
  drag('drop', target)
  assert.deepEqual(deliveries, [visible], 'a background dialog cannot claim a visible drop')
  assert.deepEqual(active, [[visible, true], [visible, false]])

  drag('dragenter', target)
  const dialog = new ElementStub(visible)
  dialogs.push(dialog)
  assert.equal(drag('dragover', dialog, true).dataTransfer.dropEffect, 'copy', 'keep a local handler’s effect')
  assert.deepEqual(active.at(-1), [visible, false], 'the dialog clears the old overlay')
  assert.equal(drag('dragover', target).dataTransfer.dropEffect, 'none')
  assert.equal(drag('dragover', portal).dataTransfer.dropEffect, 'none', 'a visible modal guards outside its shell too')
  for (const type of ['dragenter', 'dragleave', 'drop']) assert.equal(drag(type, target).defaultPrevented, true)
  assert.ok(active.every(([view]) => view === visible), 'the hidden shell cannot mutate its overlay for the visible target')

  dialogs.splice(0, dialogs.length, portal)
  assert.equal(drag('dragover', target).dataTransfer.dropEffect, 'none', 'the page dialog blocks the underlying composer')
  assert.equal(drag('dragover', portal).dataTransfer.dropEffect, 'none')
  assert.equal(drag('dragover', portal, true).dataTransfer.dropEffect, 'copy')
  assert.equal(drag('drop', portal).defaultPrevented, true)
  drag('drop', target)
  dialogs.length = 0
  assert.equal(drag('drop', portal).defaultPrevented, true, 'outside the shells a dropped file cannot navigate the page')
  assert.deepEqual(deliveries, [visible])

  drag('dragenter', target)
  visible.inactive = true
  hidden.inactive = false
  const next = new ElementStub(hidden)
  assert.equal(drag('dragover', next).dataTransfer.dropEffect, 'copy')
  assert.deepEqual(active.at(-1), [visible, false], 'switching sources during a drag clears the pending overlay')
  drag('drop', target)
  assert.deepEqual(deliveries, [visible], 'a late drop on the old target cannot reach its hidden composer')
  drag('drop', next)
  assert.deepEqual(deliveries, [visible, hidden])
})

test('a retained image token resolves only in the target composer and never behind a modal', () => {
  const { code } = applyVendorPatches(IDS.attachmentDropReal, readFileSync(FILES.attachmentDrop, 'utf8'))
  class NodeStub {}
  class ElementStub extends NodeStub {
    constructor(owner) { super(); this.owner = owner }
    closest(selector) { return selector === '[data-instance]' ? this.owner : this }
  }
  const previous = { matches: () => true, contains: node => node.owner === previous }
  const current = { matches: () => false, contains: node => node.owner === current }
  const dialogs = []
  const harness = createDropHarness(code, { Element: ElementStub, Node: NodeStub, querySelectorAll: () => dialogs })
  const deliveries = []
  const reads = []
  for (const source of [previous, current]) {
    harness.install(true, files => deliveries.push(files), { current: 0 }, () => {}, transfer => {
      reads.push(source)
      return transfer.getData('application/x-dsh-file') === source ? { name: 'original.png' } : undefined
    }, () => source)
  }
  const drop = token => harness.dispatch('drop', {
    target: new ElementStub(current), preventDefault() {},
    dataTransfer: { types: ['application/x-dsh-file'], files: [], items: [], getData: () => token },
  })
  drop(previous)
  assert.deepEqual(reads, [current])
  assert.deepEqual(deliveries, [])
  drop(current)
  dialogs.push(new ElementStub(current))
  drop(current)
  assert.deepEqual(reads, [current, current])
  assert.deepEqual(deliveries, [[{ name: 'original.png' }]])
})

test('the upstream viewport-left reset and dragend still clear the overlay (escape hatches)', () => {
  const source = readFileSync(FILES.attachmentDrop, 'utf8')
  const patched = applyVendorPatches(IDS.attachmentDropReal, source)
  assert.notEqual(patched, undefined)

  class NodeStub {}
  class ElementStub extends NodeStub {}
  const insideNode = new ElementStub()
  const owner = { matches: () => false, contains: (node) => node === insideNode }
  const harness = createDropHarness(patched.code, { Element: ElementStub, Node: NodeStub })
  const active = []
  harness.install(true, () => {}, { current: 0 }, (value) => { active.push(value) }, () => undefined, () => owner)

  harness.dispatch('dragenter', { dataTransfer: { types: ['Files'] }, target: insideNode, preventDefault: () => {} })
  assert.deepEqual(active, [true])

  // Target html/body + pointer outside the viewport: not owned by any shell, but the drag session left
  // the window, so every shell must drop its own overlay (OS drags do not guarantee a page dragend).
  harness.dispatch('dragleave', { dataTransfer: { types: ['Files'] }, target: harness.documentElement, clientX: -1, clientY: 5, preventDefault: () => {} })
  assert.deepEqual(active, [true, false], 'leaving the viewport clears the overlay')

  harness.dispatch('dragenter', { dataTransfer: { types: ['Files'] }, target: insideNode, preventDefault: () => {} })
  harness.dispatchWindow('dragend', {})
  assert.deepEqual(active, [true, false, true, false], 'dragend still resets')
})

/* ------------------------------------------------------------------------- *
 * ui-theme icon-sprite page-global singleton. The stylesheet half of this
 * section RETIRED at 0.2.3-alpha.1: upstream now compiles theme CSS into bundle
 * resources (plain CSS imports), so there is no per-shell ui-theme <style>
 * installer to dedupe (RETIRED_PATCHES owns the fence); the module resources are
 * installed by the per-renderer DocumentStyles, deduped by the document-styles
 * page-global entry below.
 * ------------------------------------------------------------------------- */

/** Cordis ctx surface these modules use: inline effects + captured event listeners. */
function createThemeCtx() {
  const cleanups = []
  const listeners = new Map()
  return {
    effect: (fn) => {
      const cleanup = fn()
      cleanups.push(cleanup)
      return cleanup
    },
    on: (event, handler) => {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
    },
    emit: (event, payload) => {
      for (const handler of listeners.get(event) ?? []) handler(payload)
    },
    dispose: () => {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

/** One fake SVG page (body shared by N module instances) for the sprite tests. */
function createSpritePage() {
  const body = []
  const createdSymbols = []
  const makeNode = (kind, markup) => {
    const node = {
      kind,
      markup,
      id: '',
      attrs: {},
      children: [],
      parent: null,
      removed: false,
      get isConnected() {
        return body.includes(this)
      },
      style: { cssText: '' },
      setAttribute(name, value) {
        this.attrs[name] = value
      },
      append(...nodes) {
        for (const child of nodes) {
          child.parent = this
          this.children.push(child)
        }
      },
      replaceWith(next) {
        const index = this.parent === null ? -1 : this.parent.children.indexOf(this)
        if (index !== -1) this.parent.children[index] = next
        next.parent = this.parent
        this.removed = true
      },
      remove() {
        const index = this.parent === null ? -1 : this.parent.children.indexOf(this)
        if (index !== -1) this.parent.children.splice(index, 1)
        this.removed = true
      },
    }
    if (kind === 'symbol') createdSymbols.push(node)
    return node
  }
  const documentStub = {
    createElementNS: (_namespace, kind) => makeNode(kind),
    importNode: (node) => node,
    body: {
      // Real DOM prepend moves an existing child instead of duplicating it.
      prepend: (node) => {
        const existing = body.indexOf(node)
        if (existing !== -1) body.splice(existing, 1)
        node.parent = { children: body }
        body.unshift(node)
      },
    },
  }
  class FakeDomParser {
    parseFromString(markup) {
      return { documentElement: { attributes: [], childNodes: [{ kind: 'path', markup }] } }
    }
  }
  let painted
  const paintedListeners = new Set()
  return { document: documentStub, DOMParser: FakeDomParser, body, createdSymbols,
    getPaintedSource: () => painted,
    subscribePaintedSource: listener => {
      paintedListeners.add(listener)
      return () => paintedListeners.delete(listener)
    },
    paint(source) {
      painted = source
      for (const listener of paintedListeners) listener()
    },
  }
}

/** Evaluate the patched (or upstream) sprite module against one fake page. */
function loadIconSprite(code, page, iconSymbols) {
  const start = code.indexOf('const SVG_NS =')
  assert.notEqual(start, -1, 'icon sprite slice start marker not found')
  const js = esbuild.transformSync(unexport(code.slice(start).replace(/^import .*painted-source'$/mu, '')),
    { loader: 'ts' }).code
  return new Function('document', 'DOMParser', 'ICON_SYMBOLS', 'getPaintedSource', 'subscribePaintedSource',
    js + NL + 'return installIconSprite')(
    page.document, page.DOMParser, iconSymbols, page.getPaintedSource, page.subscribePaintedSource,
  )
}

test('the icon sprite is a page-global singleton with a shared markup map (executed patched installer)', () => {
  const source = readFileSync(FILES.iconSprite, 'utf8')
  const patched = applyVendorPatches(IDS.iconSpriteReal, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-theme/src/client/icon-sprite.ts'])
  assert.ok(patched.code.includes("Symbol.for('dsh-chamber:page-icon-sprite')"),
    'the sprite registry is keyed on a page-global symbol')

  const iconSymbols = { alpha: '<svg data-icon="alpha"/>', beta: '<svg data-icon="beta"/>' }
  const page = createSpritePage()
  const ctxA = createThemeCtx()
  const ctxB = createThemeCtx()
  const installA = loadIconSprite(patched.code, page, iconSymbols)
  const installB = loadIconSprite(patched.code, page, iconSymbols)
  installA(ctxA)
  assert.equal(page.body.length, 1, 'one shell prepends one sprite')
  const sprite = page.body[0]
  assert.equal(sprite.attrs['data-dsh-icon-sprite'], '')
  assert.equal(sprite.attrs['aria-hidden'], 'true')
  assert.equal(sprite.style.cssText, 'position: absolute; width: 0; height: 0; overflow: hidden')
  assert.deepEqual(sprite.children.map((symbol) => symbol.id), ['alpha', 'beta'])
  assert.equal(page.createdSymbols.length, 2, 'one <symbol> per icon id')
  installB(ctxB)
  assert.equal(page.body.length, 1, 'a second bundle instance reuses the same sprite')
  assert.deepEqual(sprite.children.map((symbol) => symbol.id), ['alpha', 'beta'],
    'an identical theme does not rebuild symbols')
  assert.equal(page.createdSymbols.length, 2, 'the shared markup map skips the second shell')

  // theme/change updates the ONE shared sprite; only the changed icon re-parses.
  ctxA.emit('theme/change', { active: { icons: { alpha: '<svg data-icon="alpha-2"/>' } } })
  const alpha = sprite.children.find((symbol) => symbol.id === 'alpha')
  assert.equal(alpha.children[0].markup, '<svg data-icon="alpha-2"/>',
    'the shared sprite follows the last theme/change')
  assert.equal(page.createdSymbols.length, 3, 'only the changed symbol is rebuilt')
  assert.equal(sprite.children.length, 2, 'the sprite keeps one symbol per icon id')

  // refcount: a surviving owner keeps the sprite, the last owner removes it.
  ctxB.dispose()
  assert.equal(page.body.length, 1, 'a surviving owner keeps the shared sprite')
  ctxA.dispose()
  assert.equal(page.body.length, 0, 'the last owner removes the shared sprite')

  // An official-layout / single-instance page must keep the upstream DOM exactly.
  const patchedPage = createSpritePage()
  loadIconSprite(patched.code, patchedPage, iconSymbols)(createThemeCtx())
  const upstreamPage = createSpritePage()
  loadIconSprite(source, upstreamPage, iconSymbols)(createThemeCtx())
  const describe = (spriteElement) => ({
    attrs: spriteElement.attrs,
    cssText: spriteElement.style.cssText,
    ids: spriteElement.children.map((symbol) => symbol.id),
  })
  assert.equal(upstreamPage.body.length, 1)
  assert.deepEqual(describe(patchedPage.body[0]), describe(upstreamPage.body[0]),
    'a single-instance page keeps the upstream sprite DOM')

  // Negative control: upstream prepends one sprite per bundle instance and re-renders every symbol.
  const rawPage = createSpritePage()
  loadIconSprite(source, rawPage, iconSymbols)(createThemeCtx())
  loadIconSprite(source, rawPage, iconSymbols)(createThemeCtx())
  assert.equal(rawPage.body.length, 2, 'negative control: one sprite per bundle instance')
  assert.equal(rawPage.createdSymbols.length, 4, 'negative control: every symbol rendered twice')
})

test('a hidden source queues icon changes until it becomes the painted owner', () => {
  const patched = applyVendorPatches(IDS.iconSpriteReal, readFileSync(FILES.iconSprite, 'utf8'))
  assert.ok(patched)
  const page = createSpritePage()
  const install = loadIconSprite(patched.code, page, { alpha: '<svg data-color="default"/>' })
  function source(id, markup) {
    let change
    let dispose
    install({
      chamberInstanceId: id,
      effect(run) { dispose = run() },
      on(_event, listener) { change = listener },
    }, { alpha: markup })
    return { change, dispose }
  }
  const color = () => page.body[0].children[0].children[0].markup
  page.paint('local')
  const local = source('local', '<svg data-color="local"/>')
  const peer = source('peer', '<svg data-color="peer"/>')
  assert.match(color(), /local/u)
  peer.change({ active: { icons: { alpha: '<svg data-color="edited-peer"/>' } } })
  assert.match(color(), /local/u)
  page.paint('peer')
  assert.match(color(), /edited-peer/u)
  peer.dispose()
  page.paint('local')
  assert.match(color(), /local/u)
  local.dispose()
  assert.deepEqual(page.body, [])
})

test('a detached shared sprite is re-attached by the next acquire (external all-document sweep)', () => {
  const source = readFileSync(FILES.iconSprite, 'utf8')
  const patched = applyVendorPatches(IDS.iconSpriteReal, source)
  assert.notEqual(patched, undefined)
  const iconSymbols = { alpha: '<svg data-icon="alpha"/>' }
  const page = createSpritePage()
  const ctxA = createThemeCtx()
  const install = loadIconSprite(patched.code, page, iconSymbols)
  install(ctxA)
  assert.equal(page.body.length, 1)
  const sprite = page.body[0]
  // Simulate an external all-document sweep: the sprite is gone, the owner still lives.
  page.body.length = 0
  assert.equal(sprite.isConnected, false)
  const ctxB = createThemeCtx()
  install(ctxB)
  assert.equal(page.body.length, 1, 'a new owner re-attaches the shared sprite')
  assert.equal(page.body[0], sprite, 'the same shared sprite node is re-used')
  ctxB.dispose()
  assert.equal(page.body.length, 1)
  ctxA.dispose()
  assert.equal(page.body.length, 0)
})

/* ------------------------------------------------------------------------- *
 * ui-chat scroll geometry: one read per frame (use-chat-viewport)
 * ------------------------------------------------------------------------- */

/** Fake scrollport with geometry read counters; frames are drained manually. */
function createViewportHarness(code, { animate = true, spacer = null, ResizeObserver } = {}) {
  const start = code.indexOf('const READING_INTENTS')
  const end = code.indexOf('/**\n * Bind viewport resource ownership')
  assert.notEqual(start, -1, 'chat viewport slice start marker not found')
  assert.notEqual(end, -1, 'chat viewport slice end marker not found')
  const js = esbuild.transformSync(unexport(code.slice(start, end)), { loader: 'ts' }).code

  const geometry = { top: 0, height: 600, content: 2000 }
  const reads = { top: 0, height: 0, content: 0 }
  const listeners = new Map()
  const scroller = {
    style: {},
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: () => {},
    ownerDocument: { addEventListener: () => {}, removeEventListener: () => {} },
    querySelector: () => null,
    closest: () => scroller,
  }
  Object.defineProperties(scroller, {
    scrollTop: {
      get: () => {
        reads.top += 1
        return geometry.top
      },
      set: (value) => {
        geometry.top = value
      },
    },
    clientHeight: {
      get: () => {
        reads.height += 1
        return geometry.height
      },
    },
    scrollHeight: {
      get: () => {
        reads.content += 1
        return geometry.content
      },
    },
  })
  const list = { closest: () => scroller, querySelector: () => spacer, contains: () => true, style: {} }
  const column = { querySelector: () => null, children: [] }
  const frames = []
  const dispatches = []
  const openings = []
  let nextFrame = 0
  const requestFrame = animate
    ? (callback) => {
      nextFrame += 1
      frames.push({ id: nextFrame, callback })
      return nextFrame
    }
    : undefined
  const cancelFrame = (id) => {
    for (const frame of frames) if (frame.id === id) frame.callback = null
  }
  const scrollMetricsStub = (element) => {
    const height = element.clientHeight
    return { top: element.scrollTop, height, floor: Math.max(0, element.scrollHeight - height) }
  }
  const createFlowMotion = () => ({
    clear: () => {}, foldActive: () => false, inputActive: () => false, active: () => false,
  })
  class ScrollFollowStub { static forElement() { return undefined } }
  const ChatViewport = new Function(
    'scrollMetrics', 'ScrollFollow', 'createFlowMotion', 'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver',
    'setMarkdownOpening', 'Node',
    js + NL + 'return ChatViewport',
  )(scrollMetricsStub, ScrollFollowStub, createFlowMotion, requestFrame, animate ? cancelFrame : undefined, ResizeObserver,
    (_column, opening) => openings.push(opening), { DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_PRECEDING: 2 })
  const viewport = new ChatViewport()
  viewport.attach(list, column)
  viewport.connect({
    scroll: (scroll) => { dispatches.push({ scroll }) },
    scrollEnd: (outer) => { dispatches.push({ scrollEnd: outer }) },
    resize: () => { dispatches.push({ resize: true }) },
    interact: () => {},
  })
  const flushFrame = () => {
    const pending = frames.splice(0)
    for (const frame of pending) if (frame.callback !== null) frame.callback()
  }
  return { viewport, geometry, reads, frames, dispatches, flushFrame, scroller, column, listeners, openings }
}

test('a temporary floor retains the saved reader until Markdown below makes the anchor reachable', () => {
  const viewportCode = applyVendorPatches(IDS.chatViewportReal, readFileSync(FILES.chatViewport, 'utf8')).code
  const readingCode = applyVendorPatches(IDS.readingReal, readFileSync(FILES.reading, 'utf8')).code
  for (const expands of [true, false]) {
    const { viewport, geometry, scroller, column, openings } = createViewportHarness(viewportCode)
    geometry.content = 700
    scroller.getBoundingClientRect = () => ({ top: 0 })
    let pending = true
    column.querySelectorAll = () => pending ? [{}] : []
    const row = {
      dataset: { chatAnchorKey: 'read' },
      getBoundingClientRect: () => ({ top: 180 - geometry.top }),
      querySelector: () => null,
      closest: () => null,
      compareDocumentPosition: () => 4,
    }
    viewport.anchor = () => row
    const savedPosition = { anchorKey: 'read', anchorTop: 0, scrollTop: 180 }
    const { reading, calls } = readingHarness(readingCode, {
      top: 0, floor: 100, movedByReader: false, initialized: false, savedPosition,
      viewportOverride: {
        readScroll: () => viewport.readScroll(),
        restore: (...args) => viewport.restore(...args),
        setOpeningMarkdown: opening => viewport.setOpeningMarkdown(opening),
      },
    })
    reading.cancelPending()
    reading.beginOpeningRestore()
    assert.equal(reading.restore(false), false)
    assert.equal(geometry.top, 100)
    assert.equal(reading.followingTail, false)
    assert.deepEqual(calls.saved, [])
    assert.equal(openings.at(-1).direction, 'after', 'allow pending work below the viewport to unblock the landing')
    pending = false
    if (expands) geometry.content = 1200
    assert.equal(reading.restore(false), true)
    assert.equal(geometry.top, expands ? 180 : 100)
    assert.equal(reading.followingTail, false)
    assert.deepEqual(calls.saved, [expands ? savedPosition : { ...savedPosition, anchorTop: 80, scrollTop: 100 }])
    assert.equal(openings.at(-1), null)
  }
})

test('restoring a process member repositions both viewports only when the inner row is clipped', () => {
  const code = applyVendorPatches(IDS.chatViewportReal, readFileSync(FILES.chatViewport, 'utf8')).code
  const { viewport, geometry, scroller } = createViewportHarness(code)
  scroller.getBoundingClientRect = () => ({ top: 0 })
  const body = {
    scrollTop: 0,
    scrollHeight: 1_200,
    clientHeight: 180,
    getBoundingClientRect: () => ({ top: 400 - geometry.top }),
  }
  const row = {
    dataset: { chatAnchorKey: 'process-member' },
    querySelector: () => null,
    closest: selector => selector === '[data-step-process-body]' ? body : null,
    getBoundingClientRect: () => {
      const top = 820 - geometry.top - body.scrollTop
      return { top, bottom: top + 40 }
    },
  }
  viewport.anchor = () => row
  const saved = { anchorKey: 'process-member', anchorTop: 24, scrollTop: 0 }
  assert.equal(viewport.restore(saved, false, viewport.readScroll().metrics).position.anchorTop, 24)
  assert.equal(body.scrollTop, 420, 'the previously clipped member is now at the top of the body')
  assert.equal(geometry.top, 376)
  body.scrollTop = 380
  assert.equal(viewport.restore(saved, false, viewport.readScroll().metrics).position.anchorTop, 24)
  assert.equal(body.scrollTop, 380, 'an already visible member preserves its remembered inner offset')
  assert.equal(geometry.top, 416)
})

test('opening on an unchanged viewport refreshes the size delivery without measuring in the commit', () => {
  let resize
  const changes = []
  class ResizeObserver {
    constructor(delivery) { resize = delivery }
    observe(target) { changes.push(['observe', target]) }
    unobserve(target) { changes.push(['unobserve', target]) }
    disconnect() { changes.push(['disconnect']) }
  }
  const source = readFileSync(FILES.chatViewport, 'utf8')
  const { code } = applyVendorPatches(IDS.chatViewportReal, source)
  const { viewport, reads, scroller, dispatches } = createViewportHarness(code, { ResizeObserver })
  const initialResize = [{ target: scroller }]
  resize(initialResize)
  const measured = { ...reads }
  changes.length = 0
  dispatches.length = 0
  assert.equal(viewport.requestOpeningObservation(), true)
  assert.deepEqual(changes, [['unobserve', scroller], ['observe', scroller]])
  assert.deepEqual(reads, measured)
  resize(initialResize)
  assert.deepEqual(dispatches, [{ resize: true }])

  viewport.detach()
  assert.deepEqual(changes.at(-1), ['disconnect'])
  assert.equal(viewport.requestOpeningObservation(), false)
  resize(initialResize)
  assert.deepEqual(dispatches, [{ resize: true }], 'a queued old view delivery does not land on a replacement')
})

test('a small native upward wheel stays owned when the compositor moved before the JS event', () => {
  const viewportSource = readFileSync(FILES.chatViewport, 'utf8')
  const readingSource = readFileSync(FILES.reading, 'utf8')
  const { viewport, geometry } = createViewportHarness(applyVendorPatches(IDS.chatViewportReal, viewportSource).code)
  const { reading, calls } = readingHarness(applyVendorPatches(IDS.readingReal, readingSource).code,
    { movedByReader: true, top: 1388, floor: 1400 })
  reading.cancelPending()
  viewport.acknowledge({ top: 1400, floor: 1400, height: 600 })
  geometry.top = 1388
  viewport.connect({ intent: (event) => reading.beginReaderScroll(event, () => {}) })
  viewport.onIntent({ type: 'wheel', deltaY: -12 })
  reading.onScrollEnd(true)
  assert.equal(reading.pending, false)
  assert.equal(reading.followingTail, false)
  assert.equal(calls.scrollToBottom, 0)
})

test('ordinary controls keep passive tail following and nested wheels need actual outer movement', () => {
  const viewportCode = applyVendorPatches(IDS.chatViewportReal, readFileSync(FILES.chatViewport, 'utf8')).code
  const readingCode = applyVendorPatches(IDS.readingReal, readFileSync(FILES.reading, 'utf8')).code
  const { viewport, column, geometry } = createViewportHarness(viewportCode)
  const { reading, calls, scroll, expireSample } = readingHarness(readingCode, {
    movedByReader: false, top: 1000, floor: 1000,
  })
  reading.cancelPending()
  viewport.acknowledge({ ...scroll.metrics })
  const target = { closest: selector => selector === '[data-chat-flow]' ? column : null, contains: node => node === target }
  viewport.connect({ intent: event => reading.beginReaderScroll(event, () => {}) })
  viewport.onIntent({ type: 'pointerdown', target, pointerType: 'mouse', button: 0 })
  geometry.top = 920
  viewport.onIntent({ type: 'focusin', target })
  geometry.top = 1000
  assert.equal(reading.pending, false)
  reading.onResize()
  assert.equal(calls.scrollToBottom, 1)

  viewport.onIntent({ type: 'wheel', target, deltaY: -30 })
  reading.onScrollEnd(false)
  assert.equal(reading.pending, true)
  scroll.metrics.floor += 100
  expireSample()
  assert.equal(reading.pending, false)
  assert.equal(reading.followingTail, true)
  assert.equal(calls.scrollToBottom, 2)
})

test('focus in older transcript content cancels an overlapping tail clamp landing', () => {
  const viewportCode = applyVendorPatches(IDS.chatViewportReal, readFileSync(FILES.chatViewport, 'utf8')).code
  const readingCode = applyVendorPatches(IDS.readingReal, readFileSync(FILES.reading, 'utf8')).code
  for (const movedBeforeFocus of [false, true]) {
    const { viewport, geometry, scroller, column, listeners } = createViewportHarness(viewportCode)
    const { reading, calls, scroll } = readingHarness(readingCode, {
      movedByReader: false, top: 1400, floor: 1400,
      animation: { requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} },
    })
    reading.cancelPending()
    reading.scheduleTailFollow(true)
    viewport.acknowledge({ top: 1400, floor: 1400, height: 600 })
    geometry.top = 1400
    scroller.getBoundingClientRect = () => ({ top: 0 })
    viewport.connect({ intent: (event) => reading.beginReaderScroll(event, () => {}) })
    const onFocus = listeners.get('focusin')
    assert.ok(onFocus)
    const target = {
      closest: selector => selector === '[data-chat-flow]' ? column : null,
      getBoundingClientRect: () => ({ top: movedBeforeFocus ? 20 : -480 }),
    }
    onFocus({ type: 'focusin', target: { ...target, getBoundingClientRect: () => ({ top: 20 }) } })
    assert.equal(reading.pending, false, 'focusing a visible control keeps the scheduled landing')
    geometry.top = movedBeforeFocus ? 900 : 1400
    scroll.metrics.top = geometry.top
    onFocus({ type: 'focusin', target })
    scroll.metrics.top = 900
    scroll.movedByReader = true
    reading.onScroll(scroll)
    reading.onScrollEnd(true)
    assert.equal(reading.followingTail, false, 'native focus scroll takes ownership on either side of focusin')
    assert.equal(calls.scrollToBottom, 0)
  }
})

test('a staged prepend keeps the visible row and reports the shift to the pending reader', () => {
  const source = readFileSync(FILES.chatViewport, 'utf8')
  const { code } = applyVendorPatches(IDS.chatViewportReal, source)
  const { viewport, geometry, scroller } = createViewportHarness(code)
  geometry.top = 280
  scroller.getBoundingClientRect = () => ({ top: 5 })
  let rowContentTop = 272
  const row = {
    dataset: { chatAnchorKey: 'visible-transcript-row' },
    getBoundingClientRect: () => ({ top: rowContentTop - geometry.top + 5 }),
    closest: () => null,
    matches: () => false,
  }
  viewport.anchor = (key) => key === row.dataset.chatAnchorKey ? row : null
  viewport.capturePosition = () => ({ anchorKey: row.dataset.chatAnchorKey, anchorTop: -8, scrollTop: geometry.top })
  viewport.historyPrepend = {}
  assert.equal(viewport.captureReaderPrepend(), null, 'a pending navigation already owns the history write')
  viewport.historyPrepend = null
  const restore = viewport.captureReaderPrepend()
  assert.notEqual(restore, null)
  rowContentTop += 800
  geometry.content += 800
  const result = restore.restore()
  assert.equal(geometry.top, 1_080)
  assert.equal(result.previousTop, 280)
  assert.deepEqual(result.landing.position, { anchorKey: row.dataset.chatAnchorKey, anchorTop: -8, scrollTop: 1_080 })
})

test('transcript Find searches loaded text and nested tool results without rendering rows', () => {
  const source = readFileSync(new URL('../src/transcript-find.tsx', import.meta.url), 'utf8')
  const excerpt = evaluateSlice(source, {
    from: 'function* textContent(', to: 'interface SearchRequest', binding: 'transcriptExcerpt', params: { isRecord },
  })
  const user = { kind: 'user', data: { content: [
    { type: 'image', text: 'not displayed as text' },
    { type: 'text', text: 'a'.repeat(90) + ' 阅读锚点 ' + 'z'.repeat(100) },
  ] } }
  assert.match(excerpt(user, '阅读锚点'), /^…a+ 阅读锚点 z+…$/u)
  assert.equal(excerpt(user, 'not displayed'), undefined)
  const assistant = { kind: 'assistant-step', data: { blocks: [{ kind: 'reasoning', text: 'Earlier result' }] } }
  assert.equal(excerpt(assistant, 'earlier'), 'Earlier result')
  const tool = { kind: 'tool-call', data: { root: {
    name: 'root', phase: 'start', subCalls: [{
      name: 'nested', kind: 'tool-result', content: [{ type: 'text', text: 'Child output' }], subCalls: [],
    }],
  } } }
  assert.equal(excerpt(tool, 'child output'), 'Child output')
  assert.equal(excerpt(tool, ''), undefined)
})

test('transcript Find lands only after materializing its target and cancels a pending landing', () => {
  const { code } = applyVendorPatches(IDS.chatScroll, readFileSync(FILES.chatScroll, 'utf8'))
  const tasks = new Set()
  const accepted = []
  const calls = []
  const content = { current: { input: { sessionId: 'current' } } }
  const { locate, committed } = evaluateSlice(code, {
    from: '  const pendingTranscriptMatch = useRef<', to: '  const anchorCommit = useRef<',
    binding: '({ locate: locateTranscriptMatch, committed: () => pendingTranscriptMatch.current?.(false) })',
    params: {
      content, useRef: current => ({ current }), useCallback: callback => callback,
      viewport: { scrollToTranscriptMatch(key, _opening, afterPaint) {
        calls.push({ key, afterPaint })
        return afterPaint ? null : { key }
      } },
      reading: { pauseFollowing() {}, acceptNavigation(landing) { accepted.push(landing.key) } },
      navigation: { cancel() {} }, releaseOpeningRestore() {}, cancelPendingFollow() {},
      performance: { now: () => 0 },
      afterNextPaint(run) { tasks.add(run); return () => tasks.delete(run) },
    },
  })
  const runFrame = () => {
    const [run] = tasks
    assert.ok(tasks.delete(run))
    run()
  }
  locate('offscreen')
  runFrame()
  assert.deepEqual(accepted, [])
  committed()
  assert.deepEqual(calls, [{ key: 'offscreen', afterPaint: true }, { key: 'offscreen', afterPaint: false }])
  assert.deepEqual(accepted, ['offscreen'])
  assert.equal(tasks.size, 0)
  locate('dismissed')()
  assert.equal(tasks.size, 0)
  locate('old-session')
  content.current.input.sessionId = 'new'
  runFrame()
  assert.deepEqual(accepted, ['offscreen'])
  assert.equal(tasks.size, 0)
})

test('Markdown and prepend snapshots share one reading compensation per React commit', () => {
  const { code } = applyVendorPatches(IDS.chatScroll, readFileSync(FILES.chatScroll, 'utf8'))
  let captures = 0
  let restores = 0
  let acceptances = 0
  const { beforePrepend, beforeMarkdownCommit } = evaluateSlice(code, {
    from: '  const anchorCommit = useRef<',
    to: '  return {\n    listRef, columnRef,',
    binding: '({ beforePrepend, beforeMarkdownCommit })',
    params: {
      useRef: current => ({ current }), useCallback: callback => callback,
      reading: { readerPrependNeedsAnchor: true, acceptReaderPrepend: () => { acceptances += 1 } },
      viewport: {
        captureReaderPrepend() {
          captures += 1
          return {
            affects: element => element !== 'below',
            restore: () => { restores += 1; return { landing: {}, previousTop: 10 } },
          }
        },
      },
      content: { current: { opened: true } },
      navigation: {},
      restoreOpening: () => assert.fail('a settled view does not restore its opening position'),
      processContent: () => assert.fail('a settled view already owns the current content'),
    },
  })
  const below = beforeMarkdownCommit('below')
  const prepend = beforePrepend()
  const above = beforeMarkdownCommit('above')
  assert.equal(captures, 1)
  below()
  above()
  prepend()
  assert.equal(restores, 1)
  assert.equal(acceptances, 1)
  beforeMarkdownCommit('below')()
  assert.equal(captures, 2)
  assert.equal(restores, 1, 'a child-only commit below the anchor must not write the viewport')
})

test('chat scroll geometry is read once per frame instead of once per scroll event (executed patched handler)', () => {
  const source = readFileSync(FILES.chatViewport, 'utf8')
  const patched = applyVendorPatches(IDS.chatViewportReal, source)
  assert.notEqual(patched, undefined)
  assert.deepEqual(patched.applied, ['dsh-client-ui-chat/src/client/chat/use-chat-viewport.ts'])
  assert.ok(patched.code.includes('private flushScroll(): void'), 'the coalesced delivery is its own method')
  assert.ok(patched.code.includes('this.scrollFrame === null'), 'the handler owns a frame slot')

  const harness = createViewportHarness(patched.code)
  harness.geometry.top = 120
  harness.viewport.onScroll({ target: harness.scroller })
  harness.viewport.onScroll({ target: harness.scroller })
  assert.equal(harness.frames.length, 1, 'two scroll events share one frame')
  assert.equal(harness.dispatches.length, 0, 'the patched handler does not dispatch synchronously')
  assert.deepEqual({ ...harness.reads }, { top: 0, height: 0, content: 0 },
    'no synchronous geometry read runs in the scroll events')
  harness.flushFrame()
  assert.equal(harness.dispatches.length, 1, 'one coalesced delivery per frame')
  assert.equal(harness.dispatches[0].scroll.metrics.top, 120)
  assert.equal(harness.dispatches[0].scroll.movedByReader, true, 'movement attribution is the same readScroll result')
  assert.deepEqual({ ...harness.reads }, { top: 1, height: 1, content: 1 }, 'the frame pays exactly one geometry read')

  // Negative control: upstream reads and dispatches per scroll event (the measured forced layout).
  const raw = createViewportHarness(source)
  raw.geometry.top = 120
  raw.viewport.onScroll({ target: raw.scroller })
  raw.viewport.onScroll({ target: raw.scroller })
  assert.equal(raw.dispatches.length, 2, 'negative control: upstream dispatches per event')
  assert.deepEqual({ ...raw.reads }, { top: 2, height: 2, content: 2 }, 'negative control: upstream reads geometry per event')
})

test('the coalesced viewport keeps landing suppression, scrollend ordering and detach/cancel (executed patched handlers)', () => {
  const source = readFileSync(FILES.chatViewport, 'utf8')
  const patched = applyVendorPatches(IDS.chatViewportReal, source)
  assert.notEqual(patched, undefined)

  // 1) Self-authored landing echo: a scroll event at the written position must not redeliver.
  const echo = createViewportHarness(patched.code)
  echo.viewport.observation = { top: 150, landing: { metrics: { top: 150, floor: 1400, height: 600 }, position: null, turn: null } }
  echo.geometry.top = 150
  echo.viewport.onScroll({ target: echo.scroller })
  echo.flushFrame()
  assert.deepEqual(echo.dispatches, [], 'the landing echo is still suppressed')

  // 2) scrollend flushes the coalesced delivery BEFORE the settle (the unbatched order).
  const end = createViewportHarness(patched.code)
  end.geometry.top = 200
  end.viewport.onScroll({ target: end.scroller })
  assert.equal(end.dispatches.length, 0, 'the delivery waits for its frame')
  end.viewport.onScrollEnd({ target: end.scroller })
  assert.deepEqual(end.dispatches.map((entry) => Object.keys(entry)[0]), ['scroll', 'scrollEnd'],
    'the scroll delivery precedes scrollend')
  assert.equal(end.dispatches[0].scroll.metrics.top, 200)
  end.flushFrame()
  assert.equal(end.dispatches.length, 2, 'the flushed frame is cancelled, not delivered twice')

  // 3) The dispatched payload is the same readScroll result upstream computes for that geometry.
  const current = createViewportHarness(patched.code)
  const reference = createViewportHarness(source)
  current.geometry.top = 320
  reference.geometry.top = 320
  current.viewport.onScroll({ target: current.scroller })
  current.flushFrame()
  assert.deepEqual(current.dispatches[0].scroll, reference.viewport.readScroll(),
    'same metrics + movedByReader attribution as the upstream read')

  // 4) A pending frame never runs after detach.
  const detached = createViewportHarness(patched.code)
  detached.viewport.onScroll({ target: detached.scroller })
  assert.equal(detached.frames.length, 1)
  detached.viewport.detach()
  detached.flushFrame()
  assert.deepEqual(detached.dispatches, [], 'a coalesced delivery is cancelled by detach')

  // 5) No requestAnimationFrame (SSR/test environment): flush synchronously like upstream.
  const synchronous = createViewportHarness(patched.code, { animate: false })
  synchronous.geometry.top = 64
  synchronous.viewport.onScroll({ target: synchronous.scroller })
  assert.equal(synchronous.dispatches.length, 1, 'the fallback stays synchronous')
  assert.equal(synchronous.dispatches[0].scroll.metrics.top, 64)
})

/** A spacer element whose style.height writes are countable (bottom-landing harness). */
function createSpacer() {
  let height = ''
  const writes = []
  const style = {}
  Object.defineProperty(style, 'height', {
    get: () => height,
    set: (value) => { height = value; writes.push(value) },
  })
  return { element: { style }, writes }
}

/** Attach the real patched viewport to a spacer and a fake follow controller. */
function landingHarness(code, { spacer, top }) {
  const harness = createViewportHarness(code, { spacer: spacer.element })
  // attach() clears the spacer; a scenario starts from live reserved room.
  spacer.element.style.height = '800px'
  spacer.writes.length = 0
  harness.geometry.top = top
  const landings = []
  const follow = {
    animating: false,
    toBottom: (scroller, metrics, behavior) => {
      landings.push({ metrics, behavior })
      return metrics
    },
  }
  return { harness, follow, landings }
}

test('the bottom landing reuses its measured scroll metrics unless the spacer write invalidates them (executed patched body)', () => {
  const source = readFileSync(FILES.chatViewport, 'utf8')
  const patched = applyVendorPatches(IDS.chatViewportReal, source)
  assert.notEqual(patched, undefined, 'the chat viewport patch applies')

  // 1) No spacer write: scrollToBottom pays exactly the one geometry read it started with
  // (the patched reclaimBelow(measured) builds its scroll sample from that read).
  const noWriteSpacer = createSpacer()
  const noWrite = landingHarness(patched.code, { spacer: noWriteSpacer, top: 1400 })
  const noWriteLanding = noWrite.harness.viewport.scrollToBottom(noWrite.follow)
  assert.deepEqual({ ...noWrite.harness.reads }, { top: 1, height: 1, content: 1 },
    'an unchanged spacer keeps the single measured read: no readScroll and no second scrollMetrics')
  assert.deepEqual(noWriteSpacer.writes, [], 'the spacer was not written')
  assert.deepEqual(noWrite.landings[0].metrics, { top: 1400, height: 600, floor: 1400 },
    'the landing uses the measured geometry')
  assert.deepEqual(noWriteLanding.metrics, noWrite.landings[0].metrics)

  // 2) A spacer write invalidates the measurement: the landing must re-read once.
  const writeSpacer = createSpacer()
  const written = landingHarness(patched.code, { spacer: writeSpacer, top: 100 })
  written.harness.viewport.scrollToBottom(written.follow)
  assert.deepEqual({ ...written.harness.reads }, { top: 2, height: 2, content: 2 },
    'a spacer write costs exactly one fresh geometry read')
  assert.deepEqual(writeSpacer.writes, [''], 'reclaiming the room below writes the spacer once')

  // 3) The executed reclaimBelow(measured?) body: a supplied measurement costs no scrollport read;
  // an absent one reads exactly once. The boolean result is exactly whether the spacer was written.
  const directNoWriteSpacer = createSpacer()
  const directNoWrite = landingHarness(patched.code, { spacer: directNoWriteSpacer, top: 1400 })
  directNoWrite.harness.viewport.observation = { top: 1400, landing: null }
  const returnsNoWrite = directNoWrite.harness.viewport.reclaimBelow({ top: 1400, height: 600, floor: 1400 })
  assert.equal(returnsNoWrite, false)
  assert.deepEqual(directNoWriteSpacer.writes, [])
  assert.deepEqual({ ...directNoWrite.harness.reads }, { top: 0, height: 0, content: 0 },
    'a supplied measurement must not trigger readScroll')
  const returnsUnmeasured = directNoWrite.harness.viewport.reclaimBelow()
  assert.equal(returnsUnmeasured, false)
  assert.deepEqual({ ...directNoWrite.harness.reads }, { top: 1, height: 1, content: 1 },
    'the unmeasured form reads the scrollport exactly once')
  assert.equal(returnsNoWrite, directNoWriteSpacer.writes.length > 0,
    'the return value is exactly whether setSpacer wrote')

  const directWriteSpacer = createSpacer()
  const directWrite = landingHarness(patched.code, { spacer: directWriteSpacer, top: 100 })
  directWrite.harness.viewport.observation = { top: 100, landing: null }
  const returnsWrite = directWrite.harness.viewport.reclaimBelow({ top: 100, height: 600, floor: 1400 })
  assert.equal(returnsWrite, true)
  assert.deepEqual(directWriteSpacer.writes, [''])
  assert.equal(returnsWrite, directWriteSpacer.writes.length > 0,
    'the return value is exactly whether setSpacer wrote')

  // A reader movement is not reclaimed, and the supplied measurement still costs no read.
  const movedSpacer = createSpacer()
  const moved = landingHarness(patched.code, { spacer: movedSpacer, top: 100 })
  moved.harness.viewport.observation = { top: 0, landing: null }
  const returnsMoved = moved.harness.viewport.reclaimBelow({ top: 100, height: 600, floor: 1400 })
  assert.equal(returnsMoved, false)
  assert.deepEqual(movedSpacer.writes, [])

  // 4) Negative control: upstream scrollToBottom always reads the geometry once more (three reads:
  // the start measurement, reclaimBelow's readScroll, and the landing's scrollMetrics).
  const upstream = landingHarness(source, { spacer: createSpacer(), top: 1400 })
  upstream.harness.viewport.scrollToBottom(upstream.follow)
  assert.deepEqual({ ...upstream.harness.reads }, { top: 3, height: 3, content: 3 },
    'negative control: without the patch the bottom landing re-reads the scrollport unconditionally')

  // 5) Synthetic regressions: unconditional reuse (no post-write read) and returning true without
  // writing are both observable; the assertions above reject them.
  const reuseMutant = patched.code.replace(
    'const landingMetrics = this.reclaimBelow(metrics) ? scrollMetrics(this.elements.scroller) : metrics',
    'const landingMetrics = metrics',
  )
  assert.notEqual(reuseMutant, patched.code, 'the unconditional-reuse mutation target exists')
  const reuse = landingHarness(reuseMutant, { spacer: createSpacer(), top: 100 })
  reuse.harness.viewport.scrollToBottom(reuse.follow)
  assert.deepEqual({ ...reuse.harness.reads }, { top: 1, height: 1, content: 1 },
    'the mutant stops re-reading after the spacer write: the two-read assertion above would be red')
  const liarMutant = patched.code.replace('    this.setSpacer(next)\n    return true', '    return true')
  assert.notEqual(liarMutant, patched.code, 'the no-write-return mutation target exists')
  const liarSpacer = createSpacer()
  const liar = landingHarness(liarMutant, { spacer: liarSpacer, top: 100 })
  liar.harness.viewport.observation = { top: 100, landing: null }
  const liarReturns = liar.harness.viewport.reclaimBelow({ top: 100, height: 600, floor: 1400 })
  assert.equal(liarReturns, true)
  assert.deepEqual(liarSpacer.writes, [],
    'the mutant returns true without writing: the return/write equivalence assertion above would be red')
})

/* ------------------------------------------------------------------------- *
 * ui-renderer DocumentStyles page-global singleton (N-ctx). Upstream alpha.1
 * installs module styles from a PER-RENDERER DocumentStyles instance; the
 * chamber page mounts one renderer per instance shell against ONE shared module
 * table, so N shells install N copies of every style[data-plugin][data-path]
 * node into document.head. The registered patch publishes each
 * (container, plugin, path) sheet once per document behind Symbol.for and
 * refcounts it. This test EXECUTES the patched vendor module against a fake
 * DOM/module table, and runs the same scenario against the UNPATCHED source as
 * the negative control (duplicate nodes = the defect the patch removes).
 * ------------------------------------------------------------------------- */

/** Minimal document/element model for DocumentStyles install, ordering and removal. */
function createFakeDocument() {
  const makeElement = (tagName) => ({
    tagName,
    attributes: {},
    textContent: '',
    parent: undefined,
    isConnected: false,
    setAttribute(name, value) { this.attributes[name] = value },
    remove() {
      const list = this.parent?.childNodes
      if (list === undefined) return
      const index = list.indexOf(this)
      if (index !== -1) list.splice(index, 1)
      this.parent = undefined
      this.isConnected = false
    },
    get nextSibling() {
      const list = this.parent?.childNodes
      if (list === undefined) return null
      const index = list.indexOf(this)
      return index === -1 ? null : (list[index + 1] ?? null)
    },
  })
  const document = { createElement: makeElement }
  const container = {
    ownerDocument: document,
    childNodes: [],
    append(node) { this.insertBefore(node, null) },
    insertBefore(node, anchor) {
      if (node.isConnected) node.remove()
      const list = this.childNodes
      const index = anchor === null ? list.length : list.indexOf(anchor)
      list.splice(index === -1 ? list.length : index, 0, node)
      node.parent = this
      node.isConnected = true
      return node
    },
  }
  document.head = container
  return document
}

/** Module table seam DocumentStyles consumes, over fixed client-module records. */
function createFakeModules(records) {
  return {
    activeRecords: () => records,
    subscribeModules: () => () => {},
    resolveAsset: (reference) => reference,
  }
}

/** One client-module record whose metadata produces module stylesheets. */
function styleRecord(ownerId, path, css) {
  return {
    id: ownerId,
    ownerId,
    exports: {},
    edges: new Set(),
    // alpha.3: `DocumentStyles.stylesOf` reads `record.isolation.style` before installing
    // the sheet; a record without the flags loses its stylesheet to the containment catch.
    isolation: { script: false, style: false },
    meta: () => ({ stylesheets: { [path]: { text: () => css } } }),
  }
}

/** Load transformed module source as a fresh ESM module. */
async function importTransformedDocumentStyles(code) {
  const dir = mkdtempSync(join(tmpdir(), 'document-styles-dedupe-'))
  const file = join(dir, 'document-styles.mjs')
  // alpha.3 split `scopeStylesheet` into `./style-scope.ts`; the transformed module keeps a
  // relative import, so the temp dir needs the transformed dependency beside it.
  const scopeSource = readFileSync(VENDOR + 'dsh-client-ui-renderer/src/client/styles/style-scope.ts', 'utf8')
  writeFileSync(join(dir, 'style-scope.mjs'), esbuild.transformSync(scopeSource, { loader: 'ts', format: 'esm' }).code)
  const transformed = esbuild.transformSync(code, { loader: 'ts', format: 'esm' }).code
    .replaceAll("./style-scope.ts", './style-scope.mjs')
  writeFileSync(file, transformed)
  return import(pathToFileURL(file).href + '?' + Date.now())
}

/**
 * Mount two renderers over one page and report the installed sheet nodes.
 * @param {new (container: unknown, modules: unknown) => { mount(): void, dispose(): void }} DocumentStyles
 */
async function mountTwoRenderers(DocumentStyles) {
  const document = createFakeDocument()
  const modules = createFakeModules([
    styleRecord('@scope/one', 'one.css', '.one{}'),
    styleRecord('@scope/two', 'two.css', '.two{}'),
  ])
  const first = new DocumentStyles(document.head, modules)
  const second = new DocumentStyles(document.head, modules)
  first.mount()
  second.mount()
  const installed = document.head.childNodes.map((node) => node.attributes['data-plugin'] + '/' + node.attributes['data-path'])
  first.dispose()
  const afterFirstDispose = document.head.childNodes.length
  second.dispose()
  const afterBothDispose = document.head.childNodes.length
  return { installed, afterFirstDispose, afterBothDispose }
}

test('the ui-renderer DocumentStyles patch installs each module sheet once per page (N shells, one copy)', async () => {
  const source = readFileSync(VENDOR + 'dsh-client-ui-renderer/src/client/styles/document-styles.ts', 'utf8')
  const patched = applyVendorPatches(
    '/x/vendor/harness-checkout/packages/client/ui-renderer/src/client/styles/document-styles.ts',
    source,
  )
  assert.notEqual(patched, undefined, 'the document-styles module must be patched')
  assert.deepEqual(patched.applied, ['dsh-client-ui-renderer/src/client/styles/document-styles.ts'])
  assert.ok(patched.code.includes("Symbol.for('dsh-chamber:page-module-styles')"),
    'the page-level registry is keyed on the document behind Symbol.for')

  const { DocumentStyles } = await importTransformedDocumentStyles(patched.code)
  const deduped = await mountTwoRenderers(DocumentStyles)
  assert.deepEqual(deduped.installed.slice().sort(), ['@scope/one/one.css', '@scope/two/two.css'],
    'two renderers over one page install ONE sheet per (plugin, path)')
  assert.equal(deduped.afterFirstDispose, 2,
    'the surviving shell keeps the shared sheets after the first owner disposes')
  assert.equal(deduped.afterBothDispose, 0,
    'the last owner removes the shared sheets: the upstream single-page DOM on a single-shell page')

  // Negative control: the same scenario on the UNPATCHED pinned source duplicates every sheet.
  const { DocumentStyles: UpstreamDocumentStyles } = await importTransformedDocumentStyles(source)
  const naive = await mountTwoRenderers(UpstreamDocumentStyles)
  assert.equal(naive.installed.length, 4,
    'unpatched per-renderer installers duplicate every sheet (2 shells x 2 paths) - the defect')
  assert.equal(naive.afterFirstDispose, 2)
  assert.equal(naive.afterBothDispose, 0)
})

/** Module table seam whose record set can change, mirroring one module publish. */
function createUpdatableModules(records) {
  let current = records
  const listeners = new Set()
  return {
    activeRecords: () => current,
    subscribeModules: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    resolveAsset: (reference) => reference,
    update(next) {
      current = next
      for (const listener of [...listeners]) listener()
    },
  }
}

/** Sorted "plugin/path" view of the installed page sheets (order-neutral assertions). */
function installedSheetKeys(document) {
  return document.head.childNodes
    .map((node) => node.attributes['data-plugin'] + '/' + node.attributes['data-path'])
    .sort()
}

/** Load the patched module under test from the registered patch + the pinned source. */
async function loadPatchedDocumentStyles() {
  const source = readFileSync(VENDOR + 'dsh-client-ui-renderer/src/client/styles/document-styles.ts', 'utf8')
  const patched = applyVendorPatches(IDS.documentStylesReal, source)
  assert.notEqual(patched, undefined, 'the document-styles module must be patched')
  assert.deepEqual(patched.applied, ['dsh-client-ui-renderer/src/client/styles/document-styles.ts'])
  const { DocumentStyles } = await importTransformedDocumentStyles(patched.code)
  return { DocumentStyles }
}

test('DocumentStyles refresh releases one owner share and re-acquiring a live key reuses the node', async () => {
  const { DocumentStyles } = await loadPatchedDocumentStyles()
  const document = createFakeDocument()
  // Two shells over ONE page with independent module-table views: the page-global
  // registry is keyed by (container, plugin, path), never by the module system.
  const firstModules = createUpdatableModules([styleRecord('@scope/x', 'x.css', '.x{}')])
  const secondModules = createUpdatableModules([styleRecord('@scope/x', 'x.css', '.x{}')])
  const first = new DocumentStyles(document.head, firstModules)
  const second = new DocumentStyles(document.head, secondModules)
  first.mount()
  second.mount()
  assert.equal(document.head.childNodes.length, 1, 'both shells share one sheet')
  const shared = document.head.childNodes[0]

  // The FIRST owner refresh drops the key: it releases only its own ref; the sheet stays.
  firstModules.update([])
  assert.equal(document.head.childNodes.length, 1, 'the surviving shell keeps the sheet (refcount 2 -> 1)')
  assert.equal(document.head.childNodes[0], shared, 'the shared node is kept, never re-created')
  assert.equal(shared.isConnected, true)

  // Same key re-acquire while another owner still holds it returns THAT node (no second copy).
  firstModules.update([styleRecord('@scope/x', 'x.css', '.x{}')])
  assert.equal(document.head.childNodes.length, 1, 're-acquiring a live key must not install a second copy')
  assert.equal(document.head.childNodes[0], shared, 'the re-acquire reuses the live shared node')

  // The other owner releases (refcount 2 -> 1): the first owner's re-acquire keeps it.
  secondModules.update([])
  assert.equal(document.head.childNodes.length, 1, 'one owner still holds the sheet')
  // The last owner's refresh removes the sheet.
  firstModules.update([])
  assert.equal(document.head.childNodes.length, 0, 'the last release removes the shared sheet')
  first.dispose()
  second.dispose()
})

test('a new owner re-attaches shared sheets detached by an external sweep (acquire path)', async () => {
  const { DocumentStyles } = await loadPatchedDocumentStyles()
  const document = createFakeDocument()
  const modules = createFakeModules([
    styleRecord('@scope/one', 'one.css', '.one{}'),
    styleRecord('@scope/two', 'two.css', '.two{}'),
  ])
  const first = new DocumentStyles(document.head, modules)
  const second = new DocumentStyles(document.head, modules)
  first.mount()
  second.mount()
  const shared = [...document.head.childNodes]
  assert.deepEqual(installedSheetKeys(document), ['@scope/one/one.css', '@scope/two/two.css'])

  // An external all-document sweep (removeOwnedStyles-style) detaches every sheet.
  for (const node of [...document.head.childNodes]) node.remove()
  assert.equal(document.head.childNodes.length, 0, 'the sweep detaches every sheet')

  // A third shell mounts: acquire must re-publish the SAME shared nodes, exactly one copy per key.
  const third = new DocumentStyles(document.head, modules)
  third.mount()
  assert.deepEqual(installedSheetKeys(document), ['@scope/one/one.css', '@scope/two/two.css'])
  assert.equal(document.head.childNodes.length, 2, 'the mount re-attaches, never duplicates')
  for (const node of document.head.childNodes) assert.equal(node.isConnected, true, 'a new owner claims connected sheets')
  for (const node of shared) assert.ok(document.head.childNodes.includes(node), 'the re-attached node is the shared one')

  // refcount: the new owner's dispose keeps both sheets for the still-mounted shells.
  third.dispose()
  assert.equal(document.head.childNodes.length, 2, 'two owners still hold the shared sheets')
  first.dispose()
  assert.equal(document.head.childNodes.length, 2, 'one owner still holds the shared sheets')
  second.dispose()
  assert.equal(document.head.childNodes.length, 0, 'the last owner removes the shared sheets')
})

test('an owner refresh re-attaches detached sheets and a full withdraw/re-add reinstalls one copy', async () => {
  const { DocumentStyles } = await loadPatchedDocumentStyles()
  const document = createFakeDocument()
  const modules = createUpdatableModules([
    styleRecord('@scope/one', 'one.css', '.one{}'),
    styleRecord('@scope/two', 'two.css', '.two{}'),
  ])
  const first = new DocumentStyles(document.head, modules)
  const second = new DocumentStyles(document.head, modules)
  first.mount()
  second.mount()
  const shared = [...document.head.childNodes]

  // External sweep detaches the shared sheets; a module publish runs BOTH owners'
  // refresh, whose ordering pass must re-attach the SAME shared nodes.
  for (const node of [...document.head.childNodes]) node.remove()
  modules.update([
    styleRecord('@scope/one', 'one.css', '.one{}'),
    styleRecord('@scope/two', 'two.css', '.two{}'),
  ])
  assert.deepEqual(installedSheetKeys(document), ['@scope/one/one.css', '@scope/two/two.css'])
  for (const node of shared) assert.ok(document.head.childNodes.includes(node), 'refresh re-attaches the shared node')

  // Withdraw every key: both owners release through refresh; the last release removes the sheets.
  modules.update([])
  assert.equal(document.head.childNodes.length, 0, 'refresh release removes the sheets after the last owner')

  // Re-add the same keys: a fresh single copy per key (the registry entry died with its node).
  modules.update([
    styleRecord('@scope/one', 'one.css', '.one{}'),
    styleRecord('@scope/two', 'two.css', '.two{}'),
  ])
  assert.deepEqual(installedSheetKeys(document), ['@scope/one/one.css', '@scope/two/two.css'])
  assert.equal(document.head.childNodes.length, 2, 'a re-added key installs exactly one copy')

  first.dispose()
  assert.equal(document.head.childNodes.length, 2, 'the surviving shell keeps the re-added sheets')
  second.dispose()
  assert.equal(document.head.childNodes.length, 0)
})

test('the patched staged history planner type-checks with TypeScript', (context) => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const start = patched.code.indexOf('  private stagedPlan(')
  const end = patched.code.indexOf('  /** chamber patch: publish staged chunks', start)
  assert.ok(start >= 0 && end > start, 'locate the emitted planner')
  const work = mkdtempSync(join(tmpdir(), 'vendor-staged-types-'))
  context.after(() => rmSync(work, { recursive: true, force: true }))
  const input = join(work, 'planner.ts')
  writeFileSync(input, [
    'interface SessionEventWindow { entries: { event: { type: string } }[] }',
    'class ConversationPublisher {',
    '  private stagedEntryChars(_entry: SessionEventWindow["entries"][number], _bodyOnly = false): number { return 0 }',
    patched.code.slice(start, end),
    '}',
  ].join('\n'))
  const tsc = fileURLToPath(new URL('../../../node_modules/typescript/bin/tsc', import.meta.url))
  execFileSync(process.execPath, [
    tsc, '--noEmit', '--strict', '--noUncheckedIndexedAccess', input,
  ], { cwd: work, stdio: 'pipe' })
})

test('vendor compiler diagnostics include an unpatched consumer of a changed export', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vendor-diagnostic-consumer-'))
  const config = join(root, 'tsconfig.json')
  const entry = join(root, 'entry.ts')
  const producer = join(root, 'producer.ts')
  const consumer = join(root, 'consumer.ts')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(config, JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, files: [entry] }))
  writeFileSync(entry, "import './consumer'\n")
  writeFileSync(consumer, "import { order } from './producer'\nexport const delta = order({}) - 1\n")
  writeFileSync(producer, 'export const order = (_input: object) => 1\n')
  let transformed = false
  const compiler = new API({
    cwd: root,
    fs: {
      readFile: file => transformed && file === producer
        ? 'export const order = (_input: object) => ({ value: 1 })\n' : undefined,
    },
  })
  try {
    const before = await collectVendorDiagnostics(compiler.updateSnapshot({ openProjects: [config] }), config, [producer])
    assert.deepEqual(before.diagnostics, [])
    transformed = true
    const after = await collectVendorDiagnostics(compiler.updateSnapshot({ fileChanges: { changed: [producer] } }), config, [producer])
    assert.deepEqual(after.diagnostics.map(({ code, fileName }) => [code, fileName]), [[2362, consumer]])
  } finally {
    compiler.close()
  }
})

test('vendor type paths check the same ThemePresenter source that Vite bundles', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vendor-layout-type-consumer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = join(root, 'tsconfig.json')
  const consumer = join(root, 'consumer.ts')
  const specifier = '@deepseek-ai/dsh-client-ui-layout/src/client/theme-presenter.ts'
  const presenter = resolveVendorSource(specifier)
  assert.ok(presenter, 'the pinned presenter must resolve to source')
  writeFileSync(consumer, `import { ThemePresenter } from '${specifier}'\nnew ThemePresenter().apply(42)\n`)
  writeFileSync(config, JSON.stringify({
    compilerOptions: {
      module: 'ESNext', moduleResolution: 'Bundler', allowImportingTsExtensions: true,
      strict: true, noEmit: true, skipLibCheck: true, paths: vendorTypePaths({}),
    },
    files: [consumer],
  }))
  const compiler = new API({ cwd: root })
  try {
    const result = await collectVendorDiagnostics(compiler.updateSnapshot({ openProjects: [config] }), config, [presenter])
    const errors = result.diagnostics.filter(item => item.fileName === consumer)
    assert.deepEqual(errors.map(item => item.code), [2345])
    assert.match(errors[0].text, /ThemeSnapshot/u)
  } finally {
    compiler.close()
  }
})

const settledMarkdownSource = readFileSync(new URL('../src/settled-markdown.tsx', import.meta.url), 'utf8')

test('the settled markdown parse cache reuses identical text and evicts by bound', () => {
  let parses = 0
  const cache = evaluateSlice(settledMarkdownSource, {
    from: 'const CACHE_ENTRIES = 128',
    to: 'const queue =',
    params: { parseGfmWithMath: (text) => { parses += 1; return { text } } },
    binding: '({ parseSettledMemoized: text => readOrParseSettled(text, parseGfmWithMath), size: () => trees.size, chars: () => cachedChars })',
  })
  const first = cache.parseSettledMemoized('same text')
  const second = cache.parseSettledMemoized('same text')
  assert.equal(parses, 1, 'identical text must reuse the cached parse')
  assert.equal(second, first, 'the cached tree is the same object')
  cache.parseSettledMemoized('other text')
  assert.equal(parses, 2, 'different text parses again')
  for (let index = 0; index < 140; index += 1) cache.parseSettledMemoized('text-' + index)
  assert.ok(cache.size() <= 128, 'the entry bound holds (' + cache.size() + ')')
  const beforeReuse = parses
  cache.parseSettledMemoized('same text')
  assert.equal(parses, beforeReuse + 1, 'the oldest entry was evicted (the first text re-parses)')

  const oversized = 'x'.repeat(1_100_000)
  const beforeOversized = parses
  const charsBeforeOversized = cache.chars()
  cache.parseSettledMemoized(oversized)
  cache.parseSettledMemoized(oversized)
  assert.equal(parses, beforeOversized + 2, 'an oversized text is parsed without caching')
  assert.equal(cache.chars(), charsBeforeOversized, 'an oversized text leaves the cache intact')

  cache.parseSettledMemoized('a'.repeat(600_000))
  cache.parseSettledMemoized('b'.repeat(600_000))
  assert.equal(cache.chars(), 600_000, 'ordinary inserts evict until the character budget holds')
})

function workerQueueHarness(t, startOverride) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let visible = true
  let idle
  const cache = new Map()
  const workers = []
  const results = []
  const queue = new SettledMarkdownQueue({
    startWorker: startOverride ?? (() => {
      const events = new Map()
      const worker = {
        requests: [], terminated: false,
        addEventListener(name, listener) { events.set(name, listener) },
        postMessage(data) { this.requests.push(data) },
        terminate() { this.terminated = true },
        message(data) { events.get('message')({ data }) },
        fail() { events.get('error')() },
      }
      workers.push(worker)
      return worker
    }),
    read: text => cache.get(text),
    remember: (text, tree) => { cache.set(text, tree); return tree },
    now: Date.now,
    visible: () => visible,
    afterPaint: callback => { idle = callback; return () => { idle = undefined } },
  })
  return {
    workers, results,
    subscribe: (text, rank, label = text) => queue.subscribe(text, {
      priority: () => rank,
      deliver: value => results.push([label, value]),
    }),
    settle: () => new Promise(queueMicrotask),
    show(next) { visible = next; queue.visibilityChanged() },
    idle: () => idle?.(),
  }
}

test('an orphaned parser yields to the requested view and rejects retired worker events', async (t) => {
  const { workers, results, subscribe, settle, idle } = workerQueueHarness(t)
  const leave = subscribe('outgoing', 1)
  await settle()
  const [outgoing] = workers
  assert.deepEqual(outgoing.requests, [], 'wait for the worker to finish startup before dispatch')
  outgoing.message({ ready: true })
  await settle()
  assert.equal(outgoing.requests[0].text, 'outgoing')

  leave()
  subscribe('offscreen', 0)
  subscribe('target', 3)
  subscribe('target', 2, 'shared target')
  await settle()
  assert.equal(outgoing.terminated, true)
  const current = workers[1]
  current.message({ ready: true })
  await settle()
  assert.deepEqual(current.requests.map(x => x.text), ['target'])
  outgoing.message({ id: current.requests[0].id, tree: { stale: true } })
  outgoing.fail()
  assert.deepEqual(results, [])
  current.message({ id: current.requests[0].id, tree: { ok: true } })
  await settle()
  assert.deepEqual(results, [['target', { ok: true }], ['shared target', { ok: true }]])
  assert.equal(current.requests.length, 1, 'offscreen content yields until after paint')
  idle()
  assert.equal(current.requests[1].text, 'offscreen')
})

test('foreground parse timeout falls back for one block and leaves the next parse queued', async (t) => {
  const { workers, results, subscribe, settle, show } = workerQueueHarness(t)
  subscribe('slow', 3)
  subscribe('next', 1)
  await settle()
  const [first] = workers
  first.message({ ready: true })
  await settle()
  t.mock.timers.tick(2_000)
  show(false)
  t.mock.timers.tick(15_000)
  assert.equal(first.terminated, false)
  show(true)
  await settle()
  t.mock.timers.tick(2_999)
  assert.deepEqual(results, [])
  t.mock.timers.tick(1)
  await settle()
  assert.equal(first.terminated, true)
  assert.deepEqual(results, [['slow', MARKDOWN_PLAIN_TEXT]])
  const replacement = workers[1]
  replacement.message({ ready: true })
  await settle()
  assert.equal(replacement.requests[0].text, 'next')
  show(false)
  replacement.message({ id: replacement.requests[0].id, tree: { healthy: true } })
  assert.equal(results.length, 1)
  show(true)
  await settle()
  assert.deepEqual(results, [['slow', MARKDOWN_PLAIN_TEXT], ['next', { healthy: true }]])
})

test('one controlled startup retry precedes the page compatibility fallback', async (t) => {
  const { workers, results, subscribe, settle } = workerQueueHarness(t)
  subscribe('one', 2)
  await settle()
  workers[0].fail()
  await settle()
  assert.equal(workers.length, 2)
  assert.deepEqual(results, [])
  t.mock.timers.tick(5_000)
  await settle()
  assert.equal(workers[1].terminated, true)
  subscribe('two', 2)
  assert.deepEqual(results, [['one', undefined], ['two', undefined]])
})

test('a parse error reply leaves the worker available for a healthy block', async (t) => {
  const { workers, results, subscribe, settle } = workerQueueHarness(t)
  subscribe('failed', 3)
  subscribe('healthy', 1)
  await settle()
  const [worker] = workers
  worker.message({ ready: true })
  await settle()
  worker.message({ id: worker.requests[0].id })
  await settle()
  assert.equal(worker.terminated, false)
  worker.message({ id: worker.requests[1].id, tree: { ok: true } })
  assert.deepEqual(results, [['failed', MARKDOWN_PLAIN_TEXT], ['healthy', { ok: true }]])
})

test('Worker results and carrier failures remain parked until the window is visible', async (t) => {
  const { workers, results, subscribe, settle, show } = workerQueueHarness(t)
  subscribe('complete', 3)
  subscribe('interrupted', 2)
  await settle()
  const [first] = workers
  first.message({ ready: true })
  await settle()
  show(false)
  first.message({ id: first.requests[0].id, tree: { ready: true } })
  first.fail()
  await settle()
  assert.deepEqual(results, [])
  assert.equal(workers.length, 1)
  show(true)
  await settle()
  assert.deepEqual(results, [['complete', { ready: true }]], 'a later carrier failure cannot replace an already received tree')
  const replacement = workers[1]
  replacement.message({ ready: true })
  await settle()
  assert.equal(replacement.requests[0].text, 'interrupted')
  show(false)
  replacement.fail()
  await settle()
  assert.equal(results.length, 1, 'a plain-text fallback cannot change the hidden transcript immediately')
  show(true)
  await settle()
  assert.deepEqual(results.at(-1), ['interrupted', MARKDOWN_PLAIN_TEXT])
})

test('view selection changes parser subscriptions even when two sources name the same session', () => {
  const work = []
  const deliveries = []
  let phase
  let phaseChanges = 0
  let listening
  let selected = { active: 'a', painted: 'a' }
  const scope = evaluateSlice(settledMarkdownSource, {
    from: 'const openingTargets =',
    to: '/** A geometry change brackets',
    loader: 'tsx',
    binding: '({ bindMarkdownViewStore, usePreparedMarkdown, setMarkdownOpening, setMarkdownTurn })',
    params: {
      createContext: () => undefined, useContext: () => 'same-session',
      useState: () => [undefined, value => deliveries.push(value)],
      useLayoutEffect: callback => callback(), startTransition: callback => callback(),
      WORKER_MIN_CHARS: 1, Worker: function () {}, IntersectionObserver: undefined,
      readTree: () => undefined, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
      subscribeForegroundPhase: listener => { phase = listener; return () => { phase = undefined } },
      queue: {
        changed: () => {}, visibilityChanged: () => { phaseChanges++ },
        subscribe(text, subscriber) {
          const entry = { text, subscriber, stopped: false }
          work.push(entry)
          return () => { entry.stopped = true }
        },
      },
    },
  })
  const stop = scope.bindMarkdownViewStore({
    getSnapshot: () => selected,
    subscribe(listener) { listening = listener; return () => {} },
  })
  function mount(source) {
    const shell = { dataset: { instance: source }, contains: () => true }
    const session = { dataset: { conversationSession: 'same-session' }, contains: () => true }
    const column = {}
    const element = {
      isConnected: true,
      closest(selector) {
        if (selector.startsWith('.instance')) return shell
        if (selector === '[data-conversation-session]') return session
        if (selector === '[data-chat-flow]') return column
        if (selector === '[data-chat-turn="14"]') return element
        return null
      },
    }
    scope.usePreparedMarkdown(source, true, { current: element })
    return column
  }
  mount('a')
  const column = mount('b')
  assert.deepEqual(work.map(item => item.text), ['a'])
  selected = { active: 'b', painted: 'a', revealSession: 'same-session' }
  listening()
  assert.deepEqual(work.map(item => item.text), ['a', 'b'])
  scope.setMarkdownOpening(column, { direction: 'after', anchor: { isConnected: true, compareDocumentPosition: () => 4 } })
  assert.ok(work[1].subscriber.priority() > work[0].subscriber.priority())
  scope.setMarkdownTurn(column, null)
  assert.equal(work[1].subscriber.priority(), 3, 'clearing a jump preserves the saved-anchor dependency')
  scope.setMarkdownTurn(column, 14)
  assert.equal(work[1].subscriber.priority(), 4, 'a jump raises its pending turn before it intersects the viewport')
  selected = { active: 'b', painted: 'b' }
  listening()
  assert.equal(work[0].stopped, true)
  work[0].subscriber.deliver({ stale: true })
  work[1].subscriber.deliver({ ready: true })
  selected = { active: 'a', painted: 'b', revealSession: 'same-session' }
  listening()
  assert.deepEqual(work.map(item => item.text), ['a', 'b', 'a'])
  assert.equal(work[1].subscriber.priority(), 0, 'a departing view releases its jump priority immediately')
  assert.deepEqual(deliveries.map(item => item.value), [{ ready: true }])
  phase(false)
  phase(true)
  assert.equal(phaseChanges, 2)
  stop()
  assert.equal(phase, undefined)
})

/** Evaluate the patched deferred-text predicate from the real patched MarkdownText body. */
function markdownDeferredPredicate(code, { deferred, streaming, text }) {
  return evaluateSlice(code, {
    from: '  const deferredText = useDeferredValue(',
    to: '  const children = useMemo(() => {',
    loader: 'tsx',
    params: { useDeferredValue: () => deferred, streaming, text },
    binding: '({ deferredText, displayedText })',
  })
}

/** Run the patched component's streaming/settled render wiring against a fake streaming renderer. */
function markdownDeferredConsumer(code, props) {
  const rendered = []
  const settled = []
  class FakeStreamingRenderer {
    constructor(labels, omitHtml) { this.labels = labels; this.omitHtml = omitHtml }
    render(text) { rendered.push(text); return [] }
  }
  const children = evaluateSlice(code, {
    from: '  const streamRef = useRef',
    to: code.includes('const preparedTree =') ? '  const content = <div' : '  return <div',
    loader: 'tsx',
    params: {
      useRef: (value) => ({ current: value }),
      useMemo: (factory) => factory(),
      useLayoutEffect: () => {},
      usePreparedMarkdown: () => undefined,
      MARKDOWN_PLAIN_TEXT,
      React: { createElement: (type, props, text) => ({ type, props, text }) },
      prepareSettled: true,
      StreamingRenderer: FakeStreamingRenderer,
      renderSettled: (text) => { settled.push(text); return [] },
      fileMentions: undefined,
      pathImages: undefined,
      omitHtml: false,
      textInteractionSource: true,
      ...props,
    },
    binding: 'children',
  })
  return { children, rendered, settled }
}

test('an isolated Markdown failure displays the original text without asking for synchronous parsing', () => {
  const { code } = applyVendorPatches(IDS.markdownTextReal, readFileSync(FILES.markdownText, 'utf8'))
  const text = '<example>\n```\noriginal\n```'
  const result = markdownDeferredConsumer(code, {
    text, streaming: false, labels: {}, useDeferredValue: () => '', usePreparedMarkdown: () => MARKDOWN_PLAIN_TEXT,
  })
  assert.deepEqual(result.settled, [])
  assert.equal(result.children[0].text, text)
  assert.equal(result.children[0].props.style.whiteSpace, 'pre-wrap')
})

test('a long streaming Markdown row renders the deferred prefix only while it is still a prefix (executed patched body)', () => {
  const source = readFileSync(FILES.markdownText, 'utf8')
  const patched = applyVendorPatches(IDS.markdownTextReal, source)
  assert.notEqual(patched, undefined, 'the MarkdownText patch applies')
  assert.notEqual(patched.code.indexOf('const deferredText = useDeferredValue('), -1)

  const prefix = 'a'.repeat(5000)
  const longText = prefix + ' tail'
  const same = markdownDeferredPredicate(patched.code, { deferred: longText, streaming: true, text: longText })
  assert.equal(same.displayedText, longText, 'a current deferred value renders the live text')
  const lagging = markdownDeferredPredicate(patched.code, { deferred: prefix, streaming: true, text: longText })
  assert.equal(lagging.displayedText, prefix, 'a deferred prefix of at least 4096 chars may render')
  const replaced = markdownDeferredPredicate(patched.code, { deferred: 'b'.repeat(5000), streaming: true, text: longText })
  assert.equal(replaced.displayedText, longText, 'a non-prefix deferred value falls back to the live text')
  const shortened = markdownDeferredPredicate(patched.code, { deferred: prefix.slice(0, 100), streaming: true, text: longText })
  assert.equal(shortened.displayedText, longText, 'a deferred value below the length gate falls back')
  const nonStreaming = markdownDeferredPredicate(patched.code, { deferred: '', streaming: false, text: longText })
  assert.equal(nonStreaming.displayedText, longText, 'a settled row never renders a deferred value')

  // The consumer wiring feeds the streaming renderer the SAME displayedText and the settled pipeline the full text.
  const consumer = markdownDeferredConsumer(patched.code, {
    streaming: true, text: longText, labels: {}, useDeferredValue: () => prefix,
  })
  assert.deepEqual(consumer.rendered, [prefix], 'the streaming renderer receives the deferred prefix')
  const consumerFallback = markdownDeferredConsumer(patched.code, {
    streaming: true, text: longText, labels: {}, useDeferredValue: () => 'b'.repeat(5000),
  })
  assert.deepEqual(consumerFallback.rendered, [longText], 'the renderer receives the live text when the deferred value diverged')
  const settledConsumer = markdownDeferredConsumer(patched.code, {
    streaming: false, text: longText, labels: {}, useDeferredValue: () => '',
  })
  assert.deepEqual(settledConsumer.rendered, [], 'a settled row does not touch the streaming renderer')
  assert.deepEqual(settledConsumer.settled, [longText], 'a settled row renders the complete text')
  const waiting = markdownDeferredConsumer(patched.code, {
    streaming: false, text: longText, labels: {}, useDeferredValue: () => '', usePreparedMarkdown: () => null,
  })
  assert.equal(waiting.children, null)
  assert.deepEqual(waiting.settled, [], 'waiting for the Worker cannot parse on the main thread')

  // Negative control: the pinned upstream component has no deferred display, so the same consumer
  // harness hands the renderer the live text while the deferred value lags; the deferred-prefix
  // assertion above would be red against it.
  const upstreamConsumer = markdownDeferredConsumer(source, {
    streaming: true, text: longText, labels: {}, useDeferredValue: () => prefix,
  })
  assert.deepEqual(upstreamConsumer.rendered, [longText],
    'negative control: without the patch the streaming renderer always receives the live text')

  // Synthetic regression: `startsWith` pinned true renders a stale/non-prefix value;
  // the non-prefix assertion above would then compare against the deferred text and fail.
  const startsWithMutant = patched.code.replace('text.startsWith(deferredText)', 'true')
  assert.notEqual(startsWithMutant, patched.code, 'the startsWith mutation target exists')
  const mutated = markdownDeferredPredicate(startsWithMutant, {
    deferred: 'b'.repeat(5000), streaming: true, text: longText,
  })
  assert.notEqual(mutated.displayedText, longText,
    'the mutant renders a non-prefix deferred value: the fallback assertion above would be red')
  // Synthetic regression: rendering the live text instead of displayedText loses the deferred prefix.
  const renderTextMutant = patched.code.replace('streamRef.current.render(displayedText)', 'streamRef.current.render(text)')
  assert.notEqual(renderTextMutant, patched.code, 'the render-input mutation target exists')
  const mutatedConsumer = markdownDeferredConsumer(renderTextMutant, {
    streaming: true, text: longText, labels: {}, useDeferredValue: () => prefix,
  })
  assert.notDeepEqual(mutatedConsumer.rendered, [prefix],
    'the mutant renders the live text: the deferred-prefix consumer assertion above would be red')
})

/** Load the patched searchable-hidden commit body; it closes over one element and hidden flag. */
function loadHiddenCommit(code, element, hidden) {
  return evaluateSlice(code, {
    from: '    const commit = (): void => {',
    to: '    if (transition === undefined) commit()',
    loader: 'ts',
    params: { element, hidden },
    binding: 'commit',
  })
}

/** DOM stub recording every hidden-attribute read/write. */
function createHiddenElement(initialValue) {
  const attributes = new Map()
  if (initialValue !== undefined) attributes.set('hidden', initialValue)
  const writes = []
  return {
    attributes,
    writes,
    setAttribute: (name, value) => { writes.push(['set', name, value]); attributes.set(name, String(value)) },
    removeAttribute: (name) => { writes.push(['remove', name]); attributes.delete(name) },
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    hasAttribute: (name) => attributes.has(name),
  }
}

/** Execute one commit closure against a fresh stub element. */
function applyHiddenCommit(code, initialValue, hidden) {
  const element = createHiddenElement(initialValue)
  loadHiddenCommit(code, element, hidden)()
  return element
}

test('the searchable hidden fold writes only when the hidden attribute actually changes (executed patched body)', () => {
  const source = readFileSync(FILES.foldHidden, 'utf8')
  const patched = applyVendorPatches(IDS.foldHidden, source)
  assert.notEqual(patched, undefined, 'the searchable-hidden patch applies')

  const alreadyFolded = applyHiddenCommit(patched.code, 'until-found', true)
  assert.deepEqual(alreadyFolded.writes, [], 'folding an already until-found subtree writes nothing')
  const alreadyVisible = applyHiddenCommit(patched.code, undefined, false)
  assert.deepEqual(alreadyVisible.writes, [], 'revealing an already visible subtree removes nothing')
  const normalized = applyHiddenCommit(patched.code, '', true)
  assert.deepEqual(normalized.writes, [['set', 'hidden', 'until-found']],
    'an empty hidden attribute is normalized to until-found')
  const revealed = applyHiddenCommit(patched.code, 'until-found', false)
  assert.deepEqual(revealed.writes, [['remove', 'hidden']], 'revealing until-found removes the attribute exactly once')
  assert.equal(revealed.attributes.has('hidden'), false)
  const freshlyFolded = applyHiddenCommit(patched.code, undefined, true)
  assert.deepEqual(freshlyFolded.writes, [['set', 'hidden', 'until-found']], 'an unfoled subtree is folded once')

  // Negative control: upstream writes on every commit, including unchanged folds.
  const upstreamFolded = applyHiddenCommit(source, 'until-found', true)
  assert.deepEqual(upstreamFolded.writes, [['set', 'hidden', 'until-found']],
    'negative control: upstream re-writes the unchanged fold')
  const upstreamVisible = applyHiddenCommit(source, undefined, false)
  assert.deepEqual(upstreamVisible.writes, [['remove', 'hidden']],
    'negative control: upstream removes an absent hidden attribute')

  // Synthetic regression: a constant-true guard restores the unconditional writes the patch removes.
  const unconditional = patched.code
    .replace("if (element.getAttribute('hidden') !== 'until-found')", 'if (true)')
    .replace("} else if (element.hasAttribute('hidden'))", '} else if (true)')
  assert.notEqual(unconditional, patched.code, 'the hidden guard mutation targets exist')
  const mutantFolded = applyHiddenCommit(unconditional, 'until-found', true)
  const mutantVisible = applyHiddenCommit(unconditional, undefined, false)
  assert.equal(mutantFolded.writes.length, 1,
    'the mutant writes the unchanged fold: the no-op assertion above would be red')
  assert.equal(mutantVisible.writes.length, 1,
    'the mutant removes the absent attribute: the no-op assertion above would be red')
})

test('incremental reasoning summaries match the upstream result at every append boundary and after rewrites', () => {
  const source = readFileSync(FILES.reasoningRow, 'utf8')
  const patched = applyVendorPatches(IDS.reasoningRowReal, source)
  assert.ok(patched)
  const scan = evaluateSlice(patched.code, {
    from: 'interface ReasoningSummary {',
    to: '/**\n * Render one assistant',
    loader: 'tsx',
    params: {},
    binding: 'scanReasoningSummary',
  })
  const stock = evaluateSlice(source, {
    from: 'function latestCompletedParagraphFirstLine',
    to: '/**\n * Render one assistant',
    loader: 'tsx',
    params: {},
    binding: 'latestCompletedParagraphFirstLine',
  })
  for (const text of ['\nTitle\n line\n\nNext\n', 'A\r\n\t \r\n\r\nB\nrest', 'First\n\n 😺 \n\r\r\nZ\n', '']) {
    let prior
    for (let stop = 0; stop <= text.length; stop += 1) {
      const prefix = text.slice(0, stop)
      prior = scan(prefix, prior)
      assert.equal(prior.value, stock(prefix), JSON.stringify(prefix))
    }
    const rewritten = 'Replace\n\nNew summary\n'
    assert.equal(scan(rewritten, prior).value, stock(rewritten))
  }
  const cache = { current: undefined }
  const render = (text, running = true) => evaluateSlice(patched.code, {
    from: '  const summaryScan',
    to: '  const summary = useMemo',
    loader: 'tsx',
    params: { useRef: () => cache, scanReasoningSummary: scan, text, running, firstLine: value => value.split('\n')[0] },
    binding: 'summaryText',
  })
  assert.equal(render('First\n'), 'First')
  assert.equal(render('First\n\nSecond\n'), 'Second', 'the final append publishes without another render or timer')
  assert.equal(render(''), '', 'a reset clears the previous preview immediately')
  assert.equal(render('First\n\nSecond\n', false), 'First')
  assert.equal(cache.current, undefined, 'a settled row releases its scan')
})

test('the modal-cache invalidation ignores non-modal mutations but catches role=menu removal (executed patched predicate)', () => {
  const source = readFileSync(FILES.shortcutsDom, 'utf8')
  const patched = applyVendorPatches(IDS.shortcutsDomReal, source)
  assert.notEqual(patched, undefined, 'the shortcuts dom patch applies')
  const containsModal = (node) => node !== undefined && node.modal === true
  const invalidates = (records) => evaluateSlice(patched.code, {
    from: '    const modalChanged = records.some(',
    to: '    if (!modalChanged) return',
    loader: 'ts',
    params: { containsModal, records },
    binding: 'modalChanged',
  })
  const textNode = { modal: false }
  const nonModal = { modal: false }
  const modalNode = { modal: true }
  assert.equal(invalidates([{ type: 'childList', addedNodes: [textNode], removedNodes: [] }]), false,
    'a non-modal text mutation must not invalidate the cache (the streaming case)')
  assert.equal(invalidates([{ type: 'attributes', attributeName: 'role', oldValue: 'menu', target: nonModal }]), true,
    'removing role=menu must invalidate the cache (context menu dismissal)')
  assert.equal(invalidates([{ type: 'attributes', attributeName: 'aria-modal', oldValue: 'true', target: nonModal }]), true,
    'closing an aria-modal dialog must invalidate the cache')
  assert.equal(invalidates([{ type: 'childList', addedNodes: [modalNode], removedNodes: [] }]), true,
    'inserting a modal subtree must invalidate the cache')
})

test('native guest replay keeps its tab target and cannot fall back from a hidden tab', () => {
  const source = readFileSync(FILES.shortcutsDom, 'utf8')
  const patched = applyVendorPatches(IDS.shortcutsDomReal, source)
  assert.notEqual(patched, undefined)
  const start = '    const guestReplay = '
  const end = '    const guarded ='
  const route = patched.code.slice(patched.code.indexOf(start), patched.code.indexOf(end))
  const dispatch = patched.code.slice(patched.code.indexOf('    if (native && !guestReplay) return'), patched.code.indexOf('    shortcuts.dispatch'))
  const calls = []
  const dispatchKey = evaluateSlice(`function handle(event, element, native) {
    const context = { target: element }
${route}
${dispatch}
    return true
}`, {
    from: 'function handle', loader: 'ts', binding: 'handle',
    params: { shortcuts: { invoke: (id, ctx) => calls.push([id, ctx.target]) } },
  })
  const visible = { matches: () => true, closest: () => null }
  const hidden = { matches: () => true, closest: () => ({}) }
  assert.equal(dispatchKey({ isTrusted: false }, visible, true), true)
  assert.equal(dispatchKey({ isTrusted: true }, visible, true), undefined)
  assert.equal(dispatchKey({ isTrusted: false, chamberPageCommand: 'page.close' }, hidden, true), undefined)
  assert.deepEqual(calls, [])
  assert.equal(dispatchKey({ isTrusted: false, chamberPageCommand: 'page.close' }, visible, true), undefined)
  assert.equal(dispatchKey({ isTrusted: false, chamberPageCommand: 'page.refresh' }, hidden, true), undefined)
  assert.equal(dispatchKey({ isTrusted: false, chamberPageCommand: 'page.refresh' }, visible, true), undefined)
  assert.deepEqual(calls, [['page.close', visible], ['page.refresh', visible]])
})
test('the transcript slot element is memoized on the slot factory only (executed patched code)', () => {
  const source = readFileSync(FILES.conversationContent, 'utf8')
  const patched = applyVendorPatches(IDS.conversationContentReal, source)
  assert.notEqual(patched, undefined, 'the ConversationContent patch applies')
  function Views() {}
  const seenDeps = []
  const React = { createElement: (type) => ({ type }) }
  const views = evaluateSlice(patched.code, {
    from: '  const views = useMemo(() => <Views />, [Views])',
    to: '\n',
    loader: 'tsx',
    params: { React, Views, useMemo: (factory, deps) => { seenDeps.push(deps); return factory() } },
    binding: 'views',
  })
  assert.equal(views.type, Views, 'the memoized element renders the slot factory')
  assert.equal(seenDeps.length, 1)
  assert.deepEqual(seenDeps[0], [Views],
    'the memo must depend on the slot factory only - never on the live input state')
})
test('a withheld warm history renders its composer before the Views slot (executed patched component)', () => {
  const source = readFileSync(FILES.conversationContent, 'utf8')
  const patched = applyVendorPatches(IDS.conversationContentReal, source)
  assert.ok(patched)
  function Views() {}
  let ready = false
  let captures = 0
  let starts = 0
  const render = (code, overrides = {}) => {
    const tree = evaluateSlice(code, {
      from: 'function ConversationSessionView',
      loader: 'tsx',
      binding: 'ConversationContent(props)',
      params: {
        props: {
          sessionId: 's1', phase: 'active', variant: 'main', hero: false,
          useSession: select => select({ openState: 'open', blank: false }),
          useSessions: select => select({ byId: {} }),
          useSessionStatus: select => select(new Map()),
          useWorkspaceMark: select => select(false),
          useWorkspaces: select => select({ items: [] }),
          useInput: select => select({}),
          useComposerBlock: select => select(undefined),
          useFactorySlot: (name, fallback) => name === 'views' ? Views : fallback,
          renderSlot: (key, props, options) => options?.children ?? { type: key, props },
          renderSlotChain: (_key, _props, options) => options.fallback,
          t: key => key,
          chamberStageWarmHistory: id => {
            assert.equal(id, 's1')
            captures += 1
            return {
              subscribe: () => () => {},
              getSnapshot: () => ready,
              start: () => { starts += 1; return () => {} },
            }
          },
          ...overrides,
        },
        React: { createElement: (type, props, ...children) => ({ type, props, children }) },
        clsx: () => '', css: {}, WorkspaceChip: () => {},
        useState: value => [value, () => {}], useRef: current => ({ current }),
        useCallback: fn => fn, useMemo: fn => fn(), useEffect: () => {},
        useLayoutEffect: fn => fn(), useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
      },
    })
    // The frame's test seat passes its scroll body through directly.
    const { children } = tree.children[0]
    return { hasViews: children[0]?.type === Views, hasComposer: children[1]?.props?.['data-composer-seat'] === '' }
  }
  assert.deepEqual(render(source), { hasViews: true, hasComposer: true })
  assert.equal(captures, 0)
  assert.deepEqual(render(patched.code), { hasViews: false, hasComposer: true })
  assert.equal(captures, 1)
  assert.equal(starts, 1)
  ready = true
  assert.deepEqual(render(patched.code), { hasViews: true, hasComposer: true })
  ready = false
  captures = 0
  for (const overrides of [
    { variant: 'embedded' },
    { useSession: select => select({ openState: 'loading', blank: false }) },
    { useSession: select => select({ openState: 'open', blank: true }) },
    { chamberStageWarmHistory: undefined },
  ]) {
    assert.deepEqual(render(patched.code, overrides), { hasViews: true, hasComposer: true })
  }
  assert.equal(captures, 0)
})
/**
 * A staged-window host over a REAL module body: the fake feed dispatches
 * window changes to the bound listener, setTimeout callbacks are queued for
 * the test to run, and the fake assembler records every rebuild/replace/
 * prepend with its entries - so partitioning, ordering and the failure
 * fallbacks are observed behaviour, not substrings.
 * @param {string} code - module source (patched or pinned upstream).
 * @param {{ initialEntries?: readonly object[], hasMore?: boolean, queueFrames?: boolean, hooks?: { onRebuild?: Function, onPrepend?: Function } }} [options]
 */
function stagedHarness(code, options = {}) {
  const { initialEntries = [], hasMore = true, queueFrames = false, appendPublication = 'none', hooks = {} } = options
  const start = code.indexOf('class BoundConversation')
  const end = code.indexOf('interface BindingRecord')
  assert.notEqual(start, -1)
  assert.notEqual(end, -1)
  const js = esbuild.transformSync(code.slice(start, end), { loader: 'ts' }).code
  const timers = new Map()
  const frames = new Map()
  let nextTimer = 0
  let nextFrame = 0
  const calls = []
  const errors = []
  class ConversationUpdateError extends Error {
    constructor(message, rebuilt = false) {
      super(message)
      this.rebuilt = rebuilt
    }
  }
  const BoundConversation = new Function(
    'createSnapshotStore', 'requestAnimationFrame', 'cancelAnimationFrame',
    'setTimeout', 'clearTimeout', 'ConversationUpdateError',
    js + NL + 'return BoundConversation',
  )(
    (initial) => {
      let snapshot = initial
      return { getSnapshot: () => snapshot, set: value => { snapshot = value } }
    },
    (callback) => {
      nextFrame += 1
      if (queueFrames) frames.set(nextFrame, callback)
      else callback()
      return nextFrame
    },
    (handle) => { frames.delete(handle) },
    (callback, delay) => { nextTimer += 1; timers.set(nextTimer, { callback, delay }); return nextTimer },
    (handle) => { timers.delete(handle) },
    ConversationUpdateError,
  )
  const assembler = {
    flush: () => true,
    openTurn: () => 1,
    activateTarget: () => false,
    activityTargets: () => [],
    rebuildRegistry: (loaded, nextHasMore) => { calls.push({ kind: 'rebuild', entries: loaded, hasMore: nextHasMore }); hooks.onRebuild?.(loaded); return 'none' },
    replaceWindow: (loaded, nextHasMore) => { calls.push({ kind: 'replace', entries: loaded, hasMore: nextHasMore }); return 'none' },
    prepend: (loaded, nextHasMore) => { calls.push({ kind: 'prepend', entries: loaded, hasMore: nextHasMore }); hooks.onPrepend?.(loaded); return 'none' },
    append: event => { hooks.onAppend?.(event); return appendPublication },
    settleAssistant: (attempt, entry) => { hooks.onSettle?.(attempt, entry); return 'none' },
  }
  let revision = 0
  let window = { revision: 0, change: { kind: 'replace' }, entries: initialEntries, hasMore }
  let feedListener
  let retained = true
  const retentionListeners = new Set()
  const feed = { getSnapshot: () => window, subscribe: (callback) => { feedListener = callback; return () => { feedListener = undefined } } }
  const retention = {
    getSnapshot: () => retained,
    subscribe: (callback) => { retentionListeners.add(callback); return () => { retentionListeners.delete(callback) } },
  }
  const binding = new BoundConversation(feed, assembler, retention, options.scheduleHistoryFill)
  /** Drive one window change through the binding's real subscription. */
  const emit = (change, entries = window.entries, nextHasMore = window.hasMore) => {
    revision += 1
    window = { revision, change, entries, hasMore: nextHasMore }
    feedListener?.()
  }
  const setRetained = (next) => {
    retained = next
    for (const listener of [...retentionListeners]) listener()
  }
  const runNext = () => {
    const [handle, { callback }] = timers.entries().next().value
    timers.delete(handle)
    try {
      callback()
    } catch (error) {
      errors.push(error)
    }
  }
  const runAll = () => {
    for (let count = 0; timers.size > 0 && count < 500; count += 1) runNext()
  }
  const paint = () => {
    for (const handle of [...frames.keys()]) {
      const callback = frames.get(handle)
      frames.delete(handle)
      callback?.()
    }
  }
  return {
    binding, calls, errors, emit, dropFollow: () => setRetained(false), setRetained, runAll, runNext, paint,
    pending: () => timers.size, pendingFrames: () => frames.size,
    nextDelay: () => timers.values().next().value?.delay,
  }
}

/** One window of `steps` steps, each with a step/start and one text-bearing message. */
function stagedEntries(steps, charsPerStep = 28000) {
  const entries = []
  let seq = 0
  for (let index = 0; index < steps; index += 1) {
    entries.push({ event: { seq: seq++, type: 'step/start', data: {} } })
    entries.push({ event: { seq: seq++, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'x'.repeat(charsPerStep) }] } } } })
  }
  return entries
}

/** One window where a step carries several text-bearing messages, so a
 *  chunk cut that ignored the step boundary would land inside a step. */
function stagedEntriesMultiBody(steps, bodiesPerStep, charsPerBody) {
  const entries = []
  let seq = 0
  for (let index = 0; index < steps; index += 1) {
    entries.push({ event: { seq: seq++, type: 'step/start', data: {} } })
    for (let body = 0; body < bodiesPerStep; body += 1) {
      entries.push({ event: { seq: seq++, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'x'.repeat(charsPerBody) }] } } } })
    }
  }
  return entries
}

/** Replay recorded publications through the prepend contract (older page first). */
function reconstructedSeqs(calls) {
  const lastReplace = calls.filter((call) => call.kind === 'replace' || call.kind === 'rebuild').at(-1)
  let seqs = lastReplace.entries.map((entry) => entry.event.seq)
  for (const call of calls.filter((item) => item.kind === 'prepend')) {
    seqs = [...call.entries.map((entry) => entry.event.seq), ...seqs]
  }
  return seqs
}

test('opening and settling a staged inherited conversation never restores its hidden prefix', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(9)
  for (const seq of [3, 7, 11]) {
    entries[seq] = { event: { seq, type: 'session/end-seed', data: { inherited: seq !== 11 } } }
  }
  for (const cold of [false, true]) {
    const harness = stagedHarness(code, { initialEntries: cold ? [] : entries, hasMore: false })
    const snapshot = () => harness.binding.snapshot.getSnapshot()
    harness.binding.setInheritedHistoryFolded(true)
    harness.binding.start()
    if (cold) harness.emit({ kind: 'replace' }, entries)
    assert.equal(snapshot().inheritedHistoryFolded, true)
    assert.equal(snapshot().chamberStagedHistory, true)
    harness.emit({ kind: 'settle-assistant', attemptId: 'old' }, entries)
    harness.runAll()
    assert.deepEqual(harness.errors, [])
    assert.deepEqual(reconstructedSeqs(harness.calls), entries.slice(7).map(({ event }) => event.seq))
    assert.ok(harness.calls.filter(call => call.entries.length > 0).every(call => call.hasMore))
    assert.equal(snapshot().inheritedHistoryFolded, true)
    assert.equal(snapshot().chamberStagedHistory, false)
    harness.binding.setInheritedHistoryFolded(false)
    assert.deepEqual(harness.calls.at(-1), { kind: 'replace', entries, hasMore: false })
    assert.equal(snapshot().inheritedHistoryFolded, false)
  }
})

test('folding during a staged fill cancels old tasks and a silent replacement clears the history flag', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(8)
  entries[5] = { event: { seq: 5, type: 'session/end-seed', data: { inherited: true } } }
  const harness = stagedHarness(code, { initialEntries: entries, hasMore: false, queueFrames: true })
  harness.binding.start()
  assert.equal(harness.pendingFrames(), 1)
  harness.binding.setInheritedHistoryFolded(true)
  assert.equal(harness.pendingFrames(), 0)
  assert.equal(harness.pending(), 0)
  assert.deepEqual(harness.calls.at(-1), { kind: 'replace', entries: entries.slice(5), hasMore: true })
  assert.equal(harness.binding.snapshot.getSnapshot().inheritedHistoryFolded, true)
  assert.equal(harness.binding.snapshot.getSnapshot().chamberStagedHistory, false)
  harness.emit({ kind: 'replace' }, entries.slice(5))
  assert.equal(harness.binding.snapshot.getSnapshot().inheritedHistoryFolded, false)
  assert.deepEqual(harness.calls.at(-1), { kind: 'replace', entries: entries.slice(5), hasMore: false })
})

test('the observed staged window settles even when the last slice has no view publication', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = stagedHarness(code)
  const pending = () => harness.binding.snapshot.getSnapshot().chamberStagedHistory
  harness.binding.start()
  assert.equal(pending(), false)
  harness.emit({ kind: 'replace' }, stagedEntries(8))
  assert.equal(pending(), true)
  harness.runAll()
  assert.equal(pending(), false)
  assert.equal(harness.pending(), 0)

  harness.dropFollow()
  harness.setRetained(true)
  assert.equal(pending(), true, 'a fresh presentation can stage the retained feed')
  harness.dropFollow()
  assert.equal(pending(), false)
  assert.equal(harness.pending(), 0)
})

test('the staged window publishes every entry exactly once, in order, cutting only on step boundaries (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  assert.notEqual(patched, undefined)
  const entries = stagedEntries(12)
  const harness = stagedHarness(patched.code, { initialEntries: entries })
  harness.binding.start()
  harness.runAll()
  assert.deepEqual(harness.errors, [])
  const chunks = harness.calls.filter((call) => call.kind === 'prepend')
  assert.ok(chunks.length > 1, 'a 12-step window must be staged into the tail plus older chunks')
  assert.deepEqual(reconstructedSeqs(harness.calls), entries.map((entry) => entry.event.seq),
    'the prepend contract rebuilds the exact original order')
  for (const chunk of chunks) {
    assert.equal(chunk.entries[0].event.type, 'step/start', 'a prepended chunk starts at a step boundary')
  }
})

test('an older staged slice runs in a task after a paint opportunity, with progress if frames stop', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = stagedHarness(patched.code, { initialEntries: stagedEntries(8), queueFrames: true })
  harness.binding.start()
  assert.deepEqual(harness.calls.map(({ kind }) => kind), ['rebuild'])
  assert.equal(harness.pendingFrames(), 1)
  assert.equal(harness.nextDelay(), 80)

  harness.paint()
  assert.equal(harness.calls.length, 1, 'the frame callback itself does not publish')
  assert.equal(harness.pending(), 1, 'the post-paint task replaces the watchdog')
  assert.equal(harness.nextDelay(), 0)
  harness.runNext()
  assert.deepEqual(harness.calls.map(({ kind }) => kind), ['rebuild', 'prepend'])
  assert.equal(harness.pendingFrames(), 1)
  assert.equal(harness.nextDelay(), 80)

  harness.runAll() // occluded windows can stop delivering frame callbacks
  assert.deepEqual(harness.errors, [])
  assert.ok(harness.calls.length > 2)
  assert.equal(harness.pendingFrames(), 0, 'fallback cancels the unneeded frame')
  assert.equal(harness.pending(), 0)
})

test('parking an older history fill preserves the visible tail and live events and cancels a stale generation', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const queued = new Set()
  const live = []
  const entries = stagedEntries(8)
  const harness = stagedHarness(code, {
    initialEntries: entries,
    queueFrames: true,
    scheduleHistoryFill: run => { queued.add(run); return () => queued.delete(run) },
    hooks: { onAppend: event => live.push(event) },
  })
  harness.binding.start()
  assert.equal(queued.size, 1)
  assert.equal(harness.pending() + harness.pendingFrames(), 0, 'no independent per-binding wakeup')
  const tail = harness.calls.at(-1)
  assert.deepEqual(tail.entries.at(-1), entries.at(-1))
  const incoming = { event: { type: 'step/start', seq: 100 } }
  harness.emit({ kind: 'append', entries: [incoming] }, [...entries, incoming])
  assert.deepEqual(live, [incoming])
  assert.equal(harness.calls.length, 1)
  const oldStep = [...queued][0]
  const replacement = stagedEntries(9)
  harness.emit({ kind: 'replace' }, replacement, false)
  assert.equal(queued.size, 0)
  oldStep()
  assert.deepEqual(harness.calls.at(-1), { kind: 'replace', entries: replacement, hasMore: false })
  harness.dropFollow()
  harness.setRetained(true)
  assert.equal(queued.size, 1)
  harness.binding.dispose()
  assert.equal(queued.size, 0)
})

test('opening a parked long transcript reads a bounded tail to decide staging and sizes older slices on demand', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(500, 28_000)
  const visited = new Set()
  for (const { event } of entries) {
    const data = event.data
    Object.defineProperty(event, 'data', { get() { visited.add(event.seq); return data } })
  }
  const harness = stagedHarness(code, { initialEntries: entries, queueFrames: true })
  harness.binding.start()
  const tail = harness.calls[0].entries
  assert.deepEqual(tail, entries.slice(-2), 'the first commit contains one complete readable step')
  assert.deepEqual([...visited].sort((a, b) => a - b), entries.slice(-4).map(({ event }) => event.seq),
    'the eligibility check does not read payloads outside its two-step proof')
  visited.clear()
  harness.runNext()
  const older = harness.calls[1].entries
  assert.equal(older.length, 2)
  assert.ok(visited.size > 0 && [...visited].every(seq => older.some(({ event }) => event.seq === seq)))
  harness.binding.dispose()
})

test('settled transient rows in parked history cannot return during backfill', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(8)
  const transient = { type: 'transient', event: { type: 'assistant/live-chunk', seq: entries[1].event.seq + 0.5, data: { attemptId: 'old' } } }
  const opened = [...entries.slice(0, 2), transient, ...entries.slice(2)]
  const harness = stagedHarness(code, { initialEntries: opened, queueFrames: true })
  harness.binding.start()
  harness.emit({ kind: 'settle-assistant', attemptId: 'old' }, entries)
  harness.runAll()
  assert.deepEqual(reconstructedSeqs(harness.calls), entries.map(({ event }) => event.seq))
})

test('a warm replacement cancels the queued slice and a later release cancels a new cold fill', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = stagedHarness(patched.code, { initialEntries: stagedEntries(8), queueFrames: true })
  harness.binding.start()
  harness.paint()
  assert.equal(harness.nextDelay(), 0)
  const replacement = stagedEntries(9).map(({ event }) => ({ event: { ...event, seq: event.seq + 500 } }))
  harness.emit({ kind: 'replace' }, replacement, false)
  assert.equal(harness.pending(), 0)
  assert.equal(harness.pendingFrames(), 0)
  assert.deepEqual(harness.calls.at(-1), { kind: 'replace', entries: replacement, hasMore: false })

  harness.dropFollow()
  harness.setRetained(true)
  harness.paint()
  harness.runNext()
  const prepended = harness.calls.filter(({ kind }) => kind === 'prepend')
  assert.equal(prepended.length, 1)
  assert.ok(prepended[0].entries.every(({ event }) => event.seq >= 500))
  harness.dropFollow()
  assert.equal(harness.pending(), 0)
  assert.equal(harness.pendingFrames(), 0)
  harness.paint()
  harness.runAll()
  assert.equal(harness.calls.filter(({ kind }) => kind === 'prepend').length, 1)
  assert.deepEqual(harness.errors, [])
})

test('chunks cut only on step boundaries when a step carries several messages (executed patched body)', () => {
  // Three 12k messages put a 20k cut inside a step if the boundary is ignored.
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntriesMultiBody(12, 3, 12_000)
  const harness = stagedHarness(patched.code, { initialEntries: entries })
  harness.binding.start()
  harness.runAll()
  assert.deepEqual(harness.errors, [])
  const chunks = harness.calls.filter((call) => call.kind === 'prepend')
  assert.ok(chunks.length > 1, 'a multi-message-per-step window must still be staged')
  for (const chunk of chunks) {
    assert.equal(chunk.entries[0].event.type, 'step/start',
      'a chunk may never open inside a step: the boundary entry must be included')
  }
  assert.deepEqual(reconstructedSeqs(harness.calls), entries.map((entry) => entry.event.seq),
    'every entry is published exactly once, in order')
})

/** Rendered text characters of one entry (mirrors the patched body's rule). */
function renderedChars(entry) {
  const content = entry?.event?.data?.message?.content
  if (!Array.isArray(content)) return 0
  return content.reduce((sum, part) => sum + (typeof part?.text === 'string' ? part.text.length : 0), 0)
}

test('an eligible long window publishes one readable step and keeps the 20k step-aligned backfill target', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const small = stagedEntries(40, 1000)
  const smallHarness = stagedHarness(patched.code, { initialEntries: small })
  smallHarness.binding.start()
  smallHarness.runAll()
  const smallChunks = smallHarness.calls.filter((call) => call.kind === 'prepend')
  assert.ok(smallChunks.length > 0, 'a 40-step small window must still stage')
  const tailSmall = smallHarness.calls.filter((call) => call.kind === 'rebuild').at(-1).entries
  const tailChars = tailSmall.reduce((sum, entry) => sum + renderedChars(entry), 0)
  assert.equal(tailChars, 1000, 'a small readable step can paint without parsing older bodies')
  const stepChars = 12_000
  const big = stagedEntries(12, stepChars)
  const bigHarness = stagedHarness(patched.code, { initialEntries: big })
  bigHarness.binding.start()
  bigHarness.runAll()
  const chunks = bigHarness.calls.filter((call) => call.kind === 'prepend')
  const chunkSizes = chunks.map((chunk) => chunk.entries.reduce((sum, entry) => sum + renderedChars(entry), 0))
  assert.deepEqual(chunkSizes, [...Array(5).fill(2 * stepChars), stepChars],
    'each backfill task publishes the smallest whole-step slice that reaches 20k')
})

test('a cold open first publishes the preceding readable body if the latest step has no visible text', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const bodies = stagedEntries(6, 7089)
  const entries = [
    ...bodies,
    { event: { seq: 12, type: 'step/start', data: {} } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: ' \n ' }] } } } },
  ]
  const harness = stagedHarness(code)
  harness.binding.start()
  harness.emit({ kind: 'replace' }, entries, false)
  assert.deepEqual(harness.calls.at(-1), { kind: 'replace', entries: entries.slice(-4), hasMore: true })
  assert.equal(harness.binding.snapshot.getSnapshot().chamberStagedHistory, true)
  harness.runAll()
  assert.deepEqual(reconstructedSeqs(harness.calls), entries.map(({ event }) => event.seq))
  assert.equal(harness.binding.snapshot.getSnapshot().chamberStagedHistory, false)
  assert.equal(harness.calls.at(-1).hasMore, false)
})

test('a cold open keeps the prompt and turn start with the first readable body of a new turn', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(6, 9_000)
  const activeStart = { event: { seq: 9.25, type: 'turn/start', time: 5000, data: { turn: 6 } } }
  const activePrompt = { event: { seq: 9.5, type: 'user/message', data: { content: [{ type: 'text', text: 'follow-up' }] } } }
  const opened = [...entries.slice(0, -2), activeStart, activePrompt, ...entries.slice(-2)]
  const settled = [...opened, { event: { seq: 12, type: 'turn/end', time: 6543, data: { turn: 6 } } }]
  const waiting = [...settled,
    { event: { seq: 13, type: 'turn/start', time: 7000, data: { turn: 7 } } },
    { event: { seq: 14, type: 'step/start', data: { turn: 7, step: 1 } } },
  ]
  for (const [window, expected] of [[opened, opened.slice(-4)], [settled, settled.slice(-5)], [waiting, waiting.slice(-7)]]) {
    const harness = stagedHarness(code, { initialEntries: window })
    harness.binding.start()
    assert.deepEqual(harness.calls[0].entries, expected, 'the prompt and control have their original turn context')
    harness.runAll()
    assert.deepEqual(reconstructedSeqs(harness.calls), window.map(({ event }) => event.seq))
  }
})

test('replacing a staged window cancels live text while an older page keeps both queues', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(6)
  for (const replace of [true, false]) {
    const harness = stagedHarness(code, { initialEntries: entries, queueFrames: true, appendPublication: 'animation-frame' })
    harness.binding.start()
    const live = { type: 'transient', event: { seq: 12, type: 'assistant/live-chunk', data: { attemptId: 'running' } } }
    const withLive = [...entries, live]
    harness.emit({ kind: 'append', entries: [live] }, withLive)
    assert.equal(harness.pendingFrames(), 2, 'the staged fill and live publication both have pending frames')
    if (replace) {
      harness.emit({ kind: 'replace' }, stagedEntries(4), false)
    } else {
      const older = { event: { seq: -1, type: 'step/start', data: {} } }
      harness.emit({ kind: 'prepend', entries: [older] }, [older, ...withLive])
    }
    assert.equal(harness.pendingFrames(), replace ? 0 : 2)
    assert.equal(harness.pending(), replace ? 0 : 1)
    harness.binding.dispose()
  }
})

test('the staged tail never claims the window is complete (fold and cold-open replace) (executed patched body)', () => {
  // 回归：尾部只带「最近的几步」时若把 hasMore 报成 false，上游会把窗口当成完整历史（不再取更早页）。
  // rebuild/replace 的 hasMore 之前没有被 harness 记录，这条断言原来不可观测。
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  const foldHarness = stagedHarness(patched.code, { initialEntries: entries, hasMore: false })
  foldHarness.binding.start()
  foldHarness.runAll()
  const tail = foldHarness.calls.filter((call) => call.kind === 'rebuild').at(-1)
  assert.equal(tail.hasMore, true, 'the staged tail fold keeps hasMore true even when the loaded window is complete')
  const replaceHarness = stagedHarness(patched.code)
  replaceHarness.binding.start()
  replaceHarness.emit({ kind: 'replace' }, entries, false)
  replaceHarness.runAll()
  const replaced = replaceHarness.calls.filter((call) => call.kind === 'replace').at(-1)
  assert.equal(replaced.hasMore, true, 'the staged cold-open replace keeps hasMore true')
})

test('a window that still has older pages keeps hasMore true on every chunk (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = stagedHarness(patched.code, { initialEntries: stagedEntries(12), hasMore: true })
  harness.binding.start()
  harness.runAll()
  const flags = harness.calls.filter((call) => call.kind === 'prepend').map((call) => call.hasMore)
  assert.ok(flags.length > 1, 'the window must be staged')
  assert.deepEqual(flags, flags.map(() => true),
    'the tail chunk reports the loaded window hasMore; a fully loaded window never publishes false')
})

test('consecutive older pages extend the current fill without re-folding the live window', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  const harness = stagedHarness(patched.code, { initialEntries: entries })
  harness.binding.start()
  assert.ok(harness.pending() > 0, 'staging must be in flight')
  const rebuildsBefore = harness.calls.filter((call) => call.kind === 'rebuild').length
  const older = [{ event: { seq: -1, type: 'step/start', data: {} } }]
  harness.emit({ kind: 'prepend', entries: older }, [...older, ...entries], true)
  harness.runNext()
  const earliest = [{ event: { seq: -2, type: 'turn/start', data: {} } }]
  const full = [...earliest, ...older, ...entries]
  harness.emit({ kind: 'prepend', entries: earliest }, full, false)
  assert.equal(harness.calls.filter((call) => call.kind === 'rebuild').length, rebuildsBefore)
  assert.ok(harness.pending() > 0, 'the first queued fill continues')
  harness.runAll()
  assert.deepEqual(harness.errors, [])
  assert.deepEqual(reconstructedSeqs(harness.calls), full.map((entry) => entry.event.seq),
    'the fill publishes both pages exactly once and in order')
  assert.equal(harness.calls.at(-1).hasMore, false)
})

test('closed one-step Turns retain their headers when a staged slice advances', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12).flatMap(({ event }, index) => event.type === 'step/start'
    ? [{ event: { seq: index * 2, type: 'turn/start', data: {} } }, { event: { ...event, seq: index * 2 + 1 } }]
    : [{ event: { ...event, seq: index * 2 } }, { event: { seq: index * 2 + 1, type: 'turn/end', data: {} } }])
  const harness = stagedHarness(code, { initialEntries: entries })
  harness.binding.start()
  harness.runAll()
  const chunks = harness.calls.filter(call => call.kind === 'prepend')
  assert.ok(chunks.length > 1)
  assert.ok(chunks.every(call => call.entries[0].event.type === 'turn/start'
    && call.entries.at(-1).event.type === 'turn/end'))
  assert.deepEqual(reconstructedSeqs(harness.calls), entries.map(entry => entry.event.seq))
})

test('a marker first encountered during explicit paging does not retroactively fold the requested page', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(9)
  entries[3] = { event: { seq: 3, type: 'session/end-seed', data: { inherited: true } } }
  const harness = stagedHarness(code, { initialEntries: entries.slice(4) })
  harness.binding.setInheritedHistoryFolded(true)
  harness.binding.start()
  assert.equal(harness.binding.snapshot.getSnapshot().chamberStagedHistory, true)
  harness.emit({ kind: 'prepend', entries: entries.slice(0, 4) }, entries, false)
  harness.runAll()
  assert.equal(harness.binding.snapshot.getSnapshot().inheritedHistoryFolded, false)
  assert.equal(harness.calls.filter(call => call.kind === 'rebuild').length, 1,
    'the requested page joins the fill without re-folding the visible window')
  assert.deepEqual(reconstructedSeqs(harness.calls), entries.map(entry => entry.event.seq))
  assert.equal(harness.calls.at(-1).hasMore, false)
})

test('the pinned upstream body folds the whole window in one pass (negative control)', () => {
  const harness = stagedHarness(readFileSync(FILES.assembly, 'utf8'), { initialEntries: stagedEntries(12) })
  harness.binding.start()
  harness.runAll()
  assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 0,
    'without the patch nothing is staged, so the tests above cannot pass by accident')
  assert.equal(harness.calls.filter((call) => call.kind === 'rebuild').at(-1).entries.length, 24)
})

test('the staged window keeps hasMore true until the last chunk reports the loaded window (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = stagedHarness(patched.code, { initialEntries: stagedEntries(12), hasMore: false })
  harness.binding.start()
  harness.runAll()
  const flags = harness.calls.filter((call) => call.kind === 'prepend').map((call) => call.hasMore)
  assert.ok(flags.length > 1, 'the window must be staged')
  assert.deepEqual(flags, [...flags.slice(0, -1).map(() => true), false],
    'intermediate chunks keep hasMore true; the last chunk reports the loaded window')
})

test('a cold open stages the replace that carries the loaded window (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  const harness = stagedHarness(patched.code)
  harness.binding.start()
  assert.equal(harness.calls.filter((call) => call.kind === 'rebuild').at(-1).entries.length, 0,
    'the binding starts on an empty window while the session loads')
  harness.emit({ kind: 'replace' }, entries)
  harness.runAll()
  const tail = harness.calls.filter((call) => call.kind === 'replace').at(-1)
  assert.ok(tail !== undefined, 'the loaded window must arrive through replace')
  assert.ok(tail.entries.length < entries.length, 'the first replace carries only the tail')
  assert.deepEqual(reconstructedSeqs(harness.calls), entries.map((entry) => entry.event.seq),
    'the cold-open path must publish the same window exactly once and in order')
})

test('a reconnect replaces a retained transcript in one publication, including during the initial fill', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  for (const settled of [false, true]) {
    const harness = stagedHarness(patched.code, { initialEntries: entries })
    harness.binding.start()
    if (settled) harness.runAll()
    const before = harness.calls.length
    const replacement = stagedEntries(13)
    harness.emit({ kind: 'replace' }, replacement, false)
    harness.runAll()
    assert.deepEqual(harness.calls.slice(before), [{ kind: 'replace', entries: replacement, hasMore: false }])
  }
})

test('a window replacement during staging cancels the older chunks (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = stagedHarness(patched.code, { initialEntries: stagedEntries(12) })
  harness.binding.start()
  assert.ok(harness.pending() > 0, 'staging must be in flight')
  const shortWindow = stagedEntries(3)
  harness.emit({ kind: 'replace' }, shortWindow)
  assert.equal(harness.pending(), 0, 'the replacement clears the scheduled chunk')
  harness.runAll()
  assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 0,
    'no older chunk may land after the window was replaced')
  assert.equal(harness.calls.filter((call) => call.kind === 'replace').at(-1).entries.length, shortWindow.length)
})

test('dropping the follow cancels in-flight staging (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = stagedHarness(patched.code, { initialEntries: stagedEntries(12) })
  harness.binding.start()
  assert.ok(harness.pending() > 0, 'staging must be in flight')
  harness.dropFollow()
  assert.equal(harness.pending(), 0, 'losing retention clears the scheduled chunk')
  harness.runAll()
  assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 0,
    'no older chunk may land after the binding stops following')
})

test('a failed staged fold restores the complete window before the error surfaces (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  const harness = stagedHarness(patched.code, {
    initialEntries: entries,
    hooks: { onRebuild: (loaded) => { if (loaded.length < entries.length) throw new Error('staged fold failed') } },
  })
  assert.throws(() => harness.binding.start(), /staged fold failed/)
  assert.equal(harness.calls.filter((call) => call.kind === 'rebuild').at(-1).entries.length, entries.length,
    'the fallback folds the whole window instead of leaving the tail alone')
  assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 0,
    'no staging starts after a failed fold')
})

test('a failed chunk restores the complete window and stops staging (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  let failed = false
  const harness = stagedHarness(patched.code, {
    initialEntries: entries,
    hooks: { onPrepend: () => { if (failed) return; failed = true; throw new Error('chunk failed') } },
  })
  harness.binding.start()
  harness.runAll()
  assert.equal(harness.errors.length, 1, 'the chunk failure surfaces once')
  assert.equal(harness.calls.filter((call) => call.kind === 'rebuild').at(-1).entries.length, entries.length,
    'the failure falls back to folding the complete window')
  assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 1, 'staging stops after the failed chunk')
})

test('the staged-window kill switch folds the complete window in one publication (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  const previous = globalThis.__dshChamberStagedWindow
  globalThis.__dshChamberStagedWindow = false
  try {
    const harness = stagedHarness(patched.code, { initialEntries: entries, hasMore: false })
    harness.binding.start()
    harness.runAll()
    assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 0, 'the kill switch must not stage anything')
    const rebuilds = harness.calls.filter((call) => call.kind === 'rebuild')
    assert.equal(rebuilds.length, 1)
    assert.equal(rebuilds[0].entries.length, entries.length, 'the switch folds the whole window at once')
    assert.equal(rebuilds[0].hasMore, false, 'the full fold reports the loaded window hasMore')
  } finally {
    if (previous === undefined) delete globalThis.__dshChamberStagedWindow
    else globalThis.__dshChamberStagedWindow = previous
  }
})

test('flipping the kill switch mid-flight folds the complete window and stops staging (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  const previous = globalThis.__dshChamberStagedWindow
  try {
    const harness = stagedHarness(patched.code, { initialEntries: entries })
    harness.binding.start()
    globalThis.__dshChamberStagedWindow = false
    harness.runAll()
    assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 0, 'a switched-off staging must not prepend another chunk')
    assert.equal(harness.calls.filter((call) => call.kind === 'rebuild').at(-1).entries.length, entries.length,
      'switching off restores the complete window instead of leaving the cut')
  } finally {
    if (previous === undefined) delete globalThis.__dshChamberStagedWindow
    else globalThis.__dshChamberStagedWindow = previous
  }
})

test('disposing the binding cancels in-flight staging (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const harness = stagedHarness(patched.code, { initialEntries: stagedEntries(12) })
  harness.binding.start()
  assert.ok(harness.pending() > 0, 'the first chunk must be scheduled after the tail fold')
  harness.binding.dispose()
  assert.equal(harness.pending(), 0, 'dispose clears the scheduled task')
  harness.runAll()
  assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 0, 'no chunk may reach the assembler after disposal')
})

test('windows below four steps fold in one publication (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(3)
  const harness = stagedHarness(patched.code, { initialEntries: entries })
  harness.binding.start()
  harness.runAll()
  assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 0)
  const rebuilds = harness.calls.filter((call) => call.kind === 'rebuild')
  assert.equal(rebuilds.length, 1)
  assert.equal(rebuilds[0].entries.length, entries.length)
})

/* ------------------------------------------------------------------------- *
 * a4 post-cut contract (inherited-history fold x chamber staged window):
 * upstream cut() runs FIRST, staging partitions only cut(loadedWindow).entries,
 * and the last chunk reports window.hasMore || inheritedHidden. These execute
 * the patched body, so a regression to pre-cut staging fails here.
 * ------------------------------------------------------------------------- */

/** A window whose first row sits before an inherited session/end-seed marker. */
function inheritedWindow(steps) {
  const entries = stagedEntries(steps)
  const marker = { event: { seq: 0.5, type: 'session/end-seed', data: { inherited: true } } }
  const loaded = [entries[0], marker, ...entries.slice(1)]
  const cut = loaded.filter((entry) => entry.event.seq >= marker.event.seq)
  return { loaded, cut }
}

test('the inherited-history cut runs before staging and its hasMore reaches the last chunk (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const { loaded, cut } = inheritedWindow(12)
  const harness = stagedHarness(patched.code, { initialEntries: loaded, hasMore: false })
  harness.binding.setInheritedHistoryFolded(true)
  harness.binding.start()
  assert.equal(harness.binding.snapshot.getSnapshot().chamberStagedHistory, true,
    'the first presentation is staged after the cut')
  const first = harness.calls.filter((call) => call.kind === 'rebuild').at(-1)
  assert.ok(first.entries.every((entry) => entry.event.seq >= 0.5),
    'staging only partitions the post-cut window (no inherited row in the tail)')
  assert.equal(first.hasMore, true, 'a partial tail never claims the window is complete')
  harness.runAll()
  assert.deepEqual(harness.errors, [])
  assert.deepEqual(reconstructedSeqs(harness.calls), cut.map((entry) => entry.event.seq),
    'the staged fill publishes exactly the visible window, once and in order')
  const last = harness.calls.filter((call) => call.kind === 'prepend').at(-1)
  assert.equal(last.hasMore, true,
    'the last chunk reports the cut window hasMore (window.hasMore || inheritedHidden)')
  const snapshot = harness.binding.snapshot.getSnapshot()
  assert.equal(snapshot.inheritedHistoryFolded, true, 'the upstream fold flag stays in the snapshot')
  assert.equal(snapshot.chamberStagedHistory, false, 'the chamber staged flag clears when the fill ends')
})

test('a cold-open replacement cuts before staging and keeps inheritedHidden in hasMore (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const { loaded, cut } = inheritedWindow(12)
  const harness = stagedHarness(patched.code, { hasMore: false })
  harness.binding.setInheritedHistoryFolded(true)
  harness.binding.start()
  harness.emit({ kind: 'replace' }, loaded)
  harness.runAll()
  assert.deepEqual(harness.errors, [])
  const first = harness.calls.filter((call) => call.kind === 'replace').at(-1)
  assert.ok(first.entries.every((entry) => entry.event.seq >= 0.5),
    'the staged replacement only carries the post-cut window')
  assert.equal(first.hasMore, true, 'the partial replacement keeps hasMore true')
  assert.deepEqual(reconstructedSeqs(harness.calls), cut.map((entry) => entry.event.seq),
    'the replacement and its backfill publish the visible window exactly once')
  const last = harness.calls.filter((call) => call.kind === 'prepend').at(-1)
  assert.equal(last.hasMore, true,
    'the last chunk reports inheritedHidden through the cut window hasMore')
})

test('the complete-window fallback also folds the post-cut window (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const { loaded, cut } = inheritedWindow(3)
  const harness = stagedHarness(patched.code, { initialEntries: loaded, hasMore: false })
  harness.binding.setInheritedHistoryFolded(true)
  harness.binding.start()
  harness.runAll()
  assert.equal(harness.calls.filter((call) => call.kind === 'prepend').length, 0,
    'a window below the staging threshold folds in one publication')
  const rebuilds = harness.calls.filter((call) => call.kind === 'rebuild')
  assert.equal(rebuilds.length, 1)
  assert.deepEqual(rebuilds[0].entries.map((entry) => entry.event.seq), cut.map((entry) => entry.event.seq),
    'the fallback folds cut(loadedWindow).entries, never the raw feed window')
  assert.equal(rebuilds[0].hasMore, true, 'the full fold still reports inheritedHidden')
})

test('an older page extends a staged inherited cut without revealing the omitted rows', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const { loaded } = inheritedWindow(12)
  // The page loaded after the fold sits before the inherited marker: upstream's
  // "pages loaded afterwards are not cut" keeps it visible, while the other
  // inherited rows the page never asked for stay hidden.
  const page = { event: { seq: -1, type: 'step/start', data: {} } }
  const harness = stagedHarness(patched.code, { initialEntries: loaded, hasMore: false })
  harness.binding.setInheritedHistoryFolded(true)
  harness.binding.start()
  assert.ok(harness.pending() > 0, 'the initial fill is staged')
  harness.emit({ kind: 'prepend', entries: [page] }, [page, ...loaded], true)
  assert.ok(harness.pending() > 0, 'the page joins the staged fill')
  harness.runAll()
  assert.deepEqual(harness.errors, [])
  const published = reconstructedSeqs(harness.calls)
  assert.ok(published.includes(-1), 'the page loaded after the cut stays visible')
  assert.ok(!published.includes(0), 'the inherited row the page never loaded stays hidden')
  assert.ok(published.every((seq) => seq === -1 || seq >= 0.5),
    'only the loaded page may precede the inherited marker')
  assert.equal(harness.calls.filter((call) => call.kind === 'rebuild').length, 1)
  assert.equal(harness.calls.at(-1).hasMore, true, 'the final chunk reports the cut window hasMore')
})

test('a full-window recovery preserves a page explicitly requested after an inherited cut', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const { loaded, cut } = inheritedWindow(12)
  const page = { event: { seq: -1, type: 'step/start', data: {} } }
  const harness = stagedHarness(code, {
    initialEntries: loaded,
    hooks: { onPrepend: () => { throw new Error('failed slice') } },
  })
  harness.binding.setInheritedHistoryFolded(true)
  harness.binding.start()
  harness.emit({ kind: 'prepend', entries: [page] }, [page, ...loaded])
  harness.runAll()
  assert.equal(harness.errors.length, 1)
  assert.deepEqual(harness.calls.at(-1).entries, [page, ...cut])
})

test('settle-assistant resumes the staged fill from the post-cut window (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const { loaded } = inheritedWindow(12)
  const transient = { type: 'transient', event: { type: 'assistant/live-chunk', seq: 8.5, data: { attemptId: 'old' } } }
  const opened = loaded.flatMap((entry) => entry.event.seq === 8 ? [entry, transient] : [entry])
  const harness = stagedHarness(patched.code, { initialEntries: opened, hasMore: false })
  harness.binding.setInheritedHistoryFolded(true)
  harness.binding.start()
  harness.emit({ kind: 'settle-assistant', attemptId: 'old' }, loaded, false)
  harness.runAll()
  assert.deepEqual(harness.errors, [])
  const expected = loaded.filter((entry) => entry.event.seq >= 0.5).map((entry) => entry.event.seq)
  assert.deepEqual(reconstructedSeqs(harness.calls), expected,
    'the resumed fill publishes the settled post-cut window exactly once')
  const last = harness.calls.filter((call) => call.kind === 'prepend').at(-1)
  assert.equal(last.hasMore, true, 'the settled window still reports inheritedHidden through its cut hasMore')
})

test('a settled window replaces the staged fill hasMore (executed patched body)', () => {
  const patched = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  const harness = stagedHarness(patched.code, { initialEntries: entries, hasMore: true })
  harness.binding.start()
  harness.emit({ kind: 'settle-assistant', attemptId: 'none' }, entries, false)
  harness.runAll()
  const last = harness.calls.filter((call) => call.kind === 'prepend').at(-1)
  assert.equal(last.hasMore, false,
    'the settled window hasMore replaces the start-of-fill flag on the last chunk')
})

test('settlement of a parked entry reaches the staged prefix exactly once', () => {
  const { code } = applyVendorPatches(IDS.assembly, readFileSync(FILES.assembly, 'utf8'))
  const entries = stagedEntries(12)
  const transient = { type: 'transient', event: { type: 'assistant/live-chunk', seq: 2.5, data: { attemptId: 'old' } } }
  const settled = { event: { ...entries[3].event, seq: 2.5 } }
  const settledEntries = [...entries.slice(0, 3), settled, ...entries.slice(3)]
  const deliveries = []
  const harness = stagedHarness(code, {
    initialEntries: [...entries.slice(0, 3), transient, ...entries.slice(3)],
    hooks: { onSettle: (attempt, entry) => deliveries.push({ attempt, entry }) },
  })
  harness.binding.start()
  harness.emit({ kind: 'settle-assistant', attemptId: 'old', entry: settled }, settledEntries)
  harness.runAll()
  assert.deepEqual(deliveries, [{ attempt: 'old', entry: undefined }])
  assert.deepEqual(reconstructedSeqs(harness.calls), settledEntries.map(entry => entry.event.seq))
  const published = harness.calls.flatMap(call => call.entries)
  assert.ok(published.includes(settled))
  assert.ok(!published.includes(transient))
})

test('the location prefix reuses the suffix and falls back when a Turn straddles the seam', () => {
  const file = FILES.conversationLocationIndex
  const { code } = applyVendorPatches(file, readFileSync(file, 'utf8'))
  const Index = evaluateSlice(code, { from: 'class MutableLocationDataSource', binding: 'ConversationLocationIndex' })
  const index = new Index()
  const entry = (seq, type, data) => ({ event: { seq, type, data } })
  const turn = (seq, id) => [
    entry(seq, 'turn/start', { turn: id }),
    entry(seq + 1, 'step/start', { turn: id, step: 0 }),
    entry(seq + 2, 'assistant/message', {}),
    entry(seq + 3, 'step/end', { turn: id, step: 0 }),
    entry(seq + 4, 'turn/end', { turn: id }),
  ]
  const tail = turn(10, 5)
  const prefix = turn(5, 4)
  index.rebuild(tail)
  const retained = index.locationOf(tail[2].event)
  const changed = index.rebuild(prefix, () => assert.fail('a closed disjoint page must not reprocess the suffix'))
  assert.deepEqual([...changed], [5, 6, 7, 8, 9])
  assert.deepEqual(index.snapshot().turnOrder, [4, 5])
  assert.strictEqual(index.locationOf(tail[2].event), retained)
  assert.equal(index.locationOf(prefix[2].event).turn.turn, 4)

  const partial = turn(0, 3).slice(0, 3)
  const next = turn(0, 3).slice(3)
  index.rebuild([...next, ...prefix, ...tail])
  let rebuilt = false
  index.rebuild(partial, () => { rebuilt = true; return [...partial, ...next, ...prefix, ...tail] })
  assert.equal(rebuilt, true)
  assert.deepEqual(index.snapshot().turnOrder, [3, 4, 5])
  assert.equal(index.locationOf(partial[2].event).step.status, 'closed')
})

/* ------------------------------------------------------------------------- *
 * Session interaction bodies admitted 2026-11 (B1). Upstream keeps every
 * activated Conversation target for the Session lifetime and opens the first
 * follow with the full history-page constant. The five edits under test here
 * (trajectory lifetime pair, first-follow window) are executed from the real
 * patched source; the negative control is the pinned upstream body. The
 * synthetic mutations prove the assertions reject a regressed replacement.
 * ------------------------------------------------------------------------- */

/**
 * Execute the patched BoundConversation target() subscribe closure plus the
 * patched assembler's releaseTrajectoryView, over a recording assembler shell.
 * @param {string} code - patched (or pinned upstream) assembly.ts source.
 * @param {string} assemblerCode - patched assembler.ts source.
 * @param {{ failActivate?: boolean }} [options]
 */
function trajectoryHarness(code, assemblerCode, { failActivate = false } = {}) {
  const start = code.indexOf('class BoundConversation')
  const end = code.indexOf('interface BindingRecord')
  assert.notEqual(start, -1, 'assembly slice start marker not found')
  assert.notEqual(end, -1, 'assembly slice end marker not found')
  const js = esbuild.transformSync(unexport(code.slice(start, end)), { loader: 'ts' }).code
  const methodStart = assemblerCode.indexOf('/** chamber patch: trajectory has no live owner')
  const methodEnd = assemblerCode.indexOf('  /**' + NL + '   * Read the latest snapshot of a registered target.')
  assert.notEqual(methodStart, -1, 'releaseTrajectoryView marker not found')
  assert.notEqual(methodEnd, -1, 'releaseTrajectoryView end marker not found')
  const probeJs = esbuild.transformSync(
    'class AssemblerProbe {' + NL
    + '  constructor(activeTargets) { this.activeTargets = activeTargets }' + NL
    + unexport(assemblerCode.slice(methodStart, methodEnd)) + NL + '}',
    { loader: 'ts' },
  ).code
  const AssemblerProbe = new Function(probeJs + NL + 'return AssemblerProbe')()
  const activeTargets = new Set()
  const events = []
  const probe = new AssemblerProbe(activeTargets)
  const state = { failActivate }
  let listeners = 0
  const createSnapshotStore = (initial) => {
    let value = initial
    return {
      getSnapshot: () => value,
      set: (next) => { value = next },
      update: (mutate) => { const draft = { ...value }; mutate(draft); value = draft },
      subscribe: () => {
        listeners += 1
        let active = true
        return () => { if (!active) return; active = false; listeners -= 1 }
      },
    }
  }
  const assembler = {
    get: () => undefined,
    openTurn: () => undefined,
    activityTargets: () => new Set(activeTargets),
    activateTarget: (target) => {
      events.push('activate:' + target)
      if (state.failActivate && target === 'trajectory') throw new Error('activate failed: ' + target)
      const fresh = !activeTargets.has(target)
      if (fresh) activeTargets.add(target)
      return fresh
    },
    releaseTrajectoryView: () => { events.push('release'); probe.releaseTrajectoryView() },
    rebuildRegistry: () => 'none',
    flush: () => true,
  }
  class ConversationUpdateError extends Error {}
  const BoundConversation = new Function(
    'createSnapshotStore', 'ConversationUpdateError', js + NL + 'return BoundConversation',
  )(createSnapshotStore, ConversationUpdateError)
  const feed = {
    getSnapshot: () => ({ revision: 0, change: { kind: 'replace' }, entries: [], hasMore: false }),
    subscribe: () => () => {},
  }
  const retained = { getSnapshot: () => true, subscribe: () => () => {} }
  const binding = new BoundConversation(feed, assembler, retained)
  return { binding, events, activeTargets, state, listeners: () => listeners }
}

test('the trajectory target releases its seat exactly on the last subscriber (executed patched body)', () => {
  const source = readFileSync(FILES.assembly, 'utf8')
  const patched = applyVendorPatches(IDS.assembly, source)
  assert.notEqual(patched, undefined, 'the assembly patch applies')
  const assemblerSource = readFileSync(FILES.trajectoryAssembler, 'utf8')
  const assemblerPatched = applyVendorPatches(IDS.trajectoryAssembler, assemblerSource)
  assert.notEqual(assemblerPatched, undefined, 'the assembler patch applies')

  // 1) Two trajectory subscribers: the first unsubscribe keeps the seat, the last releases it once.
  const shared = trajectoryHarness(patched.code, assemblerPatched.code)
  const first = shared.binding.target('trajectory').subscribe(() => {})
  const second = shared.binding.target('trajectory').subscribe(() => {})
  assert.equal(shared.activeTargets.has('trajectory'), true)
  first()
  assert.equal(shared.events.filter((event) => event === 'release').length, 0,
    'one live trajectory subscriber keeps the seat')
  second()
  assert.deepEqual(shared.events, ['activate:trajectory', 'activate:trajectory', 'release'])
  assert.equal(shared.activeTargets.has('trajectory'), false,
    'the executed releaseTrajectoryView deletes the trajectory seat')
  assert.equal(shared.listeners(), 0, 'both snapshot subscriptions are released')

  // 2) Only trajectory is counted: a non-trajectory target never takes or releases the seat,
  // and a live non-trajectory subscriber does not keep the trajectory seat alive.
  const other = trajectoryHarness(patched.code, assemblerPatched.code)
  const otherOff = other.binding.target('messages').subscribe(() => {})
  otherOff()
  assert.deepEqual(other.events, ['activate:messages'], 'a non-trajectory subscription is not counted')
  const mixed = trajectoryHarness(patched.code, assemblerPatched.code)
  const keep = mixed.binding.target('messages').subscribe(() => {})
  const seat = mixed.binding.target('trajectory').subscribe(() => {})
  seat()
  assert.equal(mixed.events.filter((event) => event === 'release').length, 1,
    'only trajectory ownership decides the seat release')
  assert.equal(mixed.activeTargets.has('messages'), true, 'the other target stays active')
  assert.equal(mixed.listeners(), 1, 'the non-trajectory subscription is still live')
  keep()

  // 3) A failed activation unsubscribes before rethrowing and leaves no leaked counter behind.
  const failed = trajectoryHarness(patched.code, assemblerPatched.code, { failActivate: true })
  assert.throws(() => failed.binding.target('trajectory').subscribe(() => {}), /activate failed/)
  assert.equal(failed.listeners(), 0, 'the failed subscribe already unsubscribed its snapshot listener')
  assert.equal(failed.events.filter((event) => event === 'release').length, 0)
  failed.state.failActivate = false
  const retry = failed.binding.target('trajectory').subscribe(() => {})
  retry()
  assert.equal(failed.events.filter((event) => event === 'release').length, 1,
    'the later successful cycle releases exactly once (no leaked count)')

  // 4) Re-subscribing after the release rebuilds through activate, not through a cached view.
  const rebuilt = trajectoryHarness(patched.code, assemblerPatched.code)
  const rebuiltSeat = rebuilt.binding.target('trajectory')
  const off = rebuiltSeat.subscribe(() => {})
  off()
  assert.equal(rebuilt.activeTargets.has('trajectory'), false)
  const reactivated = rebuiltSeat.subscribe(() => {})
  assert.deepEqual(rebuilt.events, ['activate:trajectory', 'release', 'activate:trajectory'],
    'the re-subscribe re-activates the seat')
  assert.equal(rebuilt.activeTargets.has('trajectory'), true)
  reactivated()
  assert.equal(rebuilt.events.filter((event) => event === 'release').length, 2)

  // 5) Negative control: the pinned upstream subscribe body never releases the seat.
  const upstream = trajectoryHarness(source, assemblerPatched.code)
  const upstreamOff = upstream.binding.target('trajectory').subscribe(() => {})
  upstreamOff()
  assert.deepEqual(upstream.events, ['activate:trajectory'],
    'negative control: without the patch releaseTrajectoryView is never called')

  // 6) Synthetic regressions the assertions above contain: without the failure rollback the
  // snapshot listener leaks; without the trajectory guard a non-trajectory unsubscribe releases.
  const leakMutant = patched.code.replace(
    '          try {' + NL + '            this.activate(target)' + NL + '          } catch (error) {' + NL
    + '            unsubscribe()' + NL + '            throw error' + NL + '          }',
    '          this.activate(target)',
  )
  assert.notEqual(leakMutant, patched.code, 'the rollback mutation target exists')
  const leaking = trajectoryHarness(leakMutant, assemblerPatched.code, { failActivate: true })
  assert.throws(() => leaking.binding.target('trajectory').subscribe(() => {}), /activate failed/)
  assert.equal(leaking.listeners(), 1,
    'the mutant leaks the snapshot listener: the rollback assertion above would be red')
  const countAllMutant = patched.code.replace(
    "          if (target !== 'trajectory') return unsubscribe",
    '          if (false) return unsubscribe',
  )
  assert.notEqual(countAllMutant, patched.code, 'the trajectory guard mutation target exists')
  const counted = trajectoryHarness(countAllMutant, assemblerPatched.code)
  const countedOff = counted.binding.target('messages').subscribe(() => {})
  countedOff()
  assert.equal(counted.events.filter((event) => event === 'release').length, 1,
    'the mutant releases on a non-trajectory target: the not-counted assertion above would be red')
})

/** Execute the patched module-level session constants (the shared history page policy). */
function sessionOptionsSnapshot(code) {
  return evaluateSlice(code, {
    from: 'export const PAGE_MESSAGES = 50',
    to: 'interface PendingHistory {',
    loader: 'ts',
    params: {},
    binding: '({ PAGE_MESSAGES, HISTORY_PAGE_OPTIONS, JUMP_PAGE_MESSAGES, JUMP_PAGE_OPTIONS, '
      + 'chamberOpenHistory: typeof chamberOpenHistory === "undefined" ? undefined : chamberOpenHistory, '
      + 'chamberFirstRemoteHistory: typeof chamberFirstRemoteHistory === "undefined" ? undefined : chamberFirstRemoteHistory })',
  })
}

/** Execute the patched Session.doOpen body and record the follow request it opens. */
function sessionOpenHarness(code, transport, hasSavedReadingPosition) {
  const start = code.indexOf('  private async doOpen(generation: number): Promise<void> {')
  const end = code.indexOf('  /** Apply one contiguous journal update')
  assert.notEqual(start, -1, 'doOpen slice start marker not found')
  assert.notEqual(end, -1, 'doOpen slice end marker not found')
  const body = 'class SessionOpenProbe {' + NL
    + '  constructor(remote, notifier, sessionAddress) {' + NL
    + '    this.remote = remote' + NL
    + '    this.notifier = notifier' + NL
    + '    this.sessionAddress = sessionAddress' + NL
    + '    this.openState = \'cold\'' + NL
    + '    this.openError = null' + NL
    + '    this.openGeneration = 0' + NL
    + '    this.events = undefined' + NL
    + '    this.acceptEventChange = () => {}' + NL
    + '    this.failEventStream = () => {}' + NL
    + '  }' + NL
    + unexport(code.slice(start, end)) + NL + '}'
  const js = esbuild.transformSync(body, { loader: 'ts' }).code
  const streams = []
  class FakeSessionEventStream {
    constructor(remote, address, handlers) {
      this.remote = remote
      this.address = address
      this.handlers = handlers
      this.openOptions = null
      streams.push(this)
    }
    async open(options, firstOptions, reconnectOptions) {
      this.openOptions = options
      this.firstOptions = firstOptions
      this.reconnectOptions = reconnectOptions
    }
  }
  const { HISTORY_PAGE_OPTIONS, chamberOpenHistory, chamberFirstRemoteHistory } = sessionOptionsSnapshot(code)
  const Probe = new Function(
    'SessionEventStream', 'isRemoteFailure', 'HISTORY_PAGE_OPTIONS',
    'chamberOpenHistory', 'chamberFirstRemoteHistory', js + NL + 'return SessionOpenProbe',
  )(FakeSessionEventStream, () => true, HISTORY_PAGE_OPTIONS, chamberOpenHistory, chamberFirstRemoteHistory)
  const remotes = {}
  const makeSession = () => {
    const probe = new Probe(remotes, { markDirty: () => {} }, () => 'session-address')
    const scope = { chamberTransport: transport, chamberHasSavedReadingPosition: hasSavedReadingPosition }
    probe.actx = { get: key => scope[key] }
    probe.sessionId = 'session'
    return probe
  }
  return { probe: makeSession(), makeSession, streams }
}

/** Execute the patched Session.prepareOlder body and record the page request it prepends. */
function sessionOlderHarness(code) {
  const start = code.indexOf('  private prepareOlder(): OlderHistoryRequest | null {')
  const end = code.indexOf('  private async doOpen(generation: number): Promise<void> {')
  assert.notEqual(start, -1, 'prepareOlder slice start marker not found')
  assert.notEqual(end, -1, 'prepareOlder slice end marker not found')
  const body = 'class SessionOlderProbe {' + NL
    + '  constructor(events, notifier) {' + NL
    + '    this.events = events' + NL
    + '    this.notifier = notifier' + NL
    + '    this.olderRequest = null' + NL
    + '    this.openState = \'open\'' + NL
    + '    this.hasMore = true' + NL
    + '    this.historyLoadStatus = \'idle\'' + NL
    + '    this.baseSeq = 42' + NL
    + '    this.openGeneration = 0' + NL
    + '  }' + NL
    + unexport(code.slice(start, end)) + NL + '}'
  const js = esbuild.transformSync(body, { loader: 'ts' }).code
  const prepends = []
  const events = {
    prepend: async (options) => { prepends.push(options) },
    restart: () => {},
  }
  const options = sessionOptionsSnapshot(code).HISTORY_PAGE_OPTIONS
  const Probe = new Function(
    'isRemoteFailure', 'HISTORY_PAGE_OPTIONS', js + NL + 'return SessionOlderProbe',
  )(() => true, options)
  const probe = new Probe(events, { markDirty: () => {} })
  return { probe, prepends }
}

test('the patched Session follow activates ordinary opens and keeps progress probes passive', async () => {
  const source = readFileSync(FILES.sessionTransport, 'utf8')
  const patched = applyVendorPatches(IDS.sessionTransport, source)
  assert.notEqual(patched, undefined)
  const start = patched.code.indexOf('  protected override async * follow(')
  const end = patched.code.indexOf('  /** @inheritdoc */\n  protected override async readPage(', start)
  assert.ok(start >= 0 && end > start)
  const body = 'class FollowProbe {'
    + '  constructor(remote) { this.remote = remote; this.address = { kind: "session", sessionId: "s1" }; }'
    + '  repairRequest(request) { return request; }'
    + patched.code.slice(start, end) + '}'
  const Probe = evaluateSlice(body, {
    from: 'class FollowProbe',
    binding: 'FollowProbe',
    params: { assertSessionWireEvent() {} },
  })
  const calls = []
  const stream = new Probe({ session: { async *follow(request, signal) {
    calls.push({ request, signal })
    yield { type: 'snapshot', records: [], cursor: 23, assistantStream: { revision: 7 } }
  } } })
  const signal = new AbortController().signal
  for (const [args, activate] of [[[], true], [[true], false]]) {
    const frames = []
    for await (const frame of stream.follow({ maxMessages: activate ? 18 : 1 }, signal, ...args)) frames.push(frame)
    assert.equal(calls.at(-1).request.activate, activate)
    assert.equal(calls.at(-1).request.assistantStream, true)
    assert.equal(calls.at(-1).signal, signal)
    assert.deepEqual(frames.map(frame => [frame.cursor, frame.page.assistantStream.revision]), [[23, 7]])
  }
})

test('remote reopens at the tail stay compact while saved reading, repair and older pages keep their budgets', async () => {
  const source = readFileSync(FILES.followOpen, 'utf8')
  const patched = applyVendorPatches(IDS.followOpen, source)
  assert.notEqual(patched, undefined, 'the session follow patch applies')
  const expectedFollow = { maxMessages: 240, turnWindow: { minMessages: 50, minTurns: 2 } }

  // 1) The first follow (events.open in doOpen) is bounded to 240 messages but keeps the
  // 50-message / two-turn preference.
  const open = sessionOpenHarness(patched.code)
  await open.probe.doOpen(0)
  assert.equal(open.probe.openState, 'open')
  assert.deepEqual(open.streams[0].openOptions, expectedFollow,
    'the first follow asks for 240 messages while keeping turnWindow:{minMessages:50,minTurns:2}')

  assert.equal(open.streams[0].firstOptions, undefined)
  assert.equal(open.streams[0].reconnectOptions, undefined)
  const chat = applyVendorPatches(IDS.chatApply, readFileSync(FILES.chatApply, 'utf8'))
  const services = new Map()
  const readingPositions = evaluateSlice(chat.code, {
    from: '  const chatScrollPositions = new Map<',
    to: '  const chatSettings =',
    loader: 'ts',
    params: { ctx: { provide: (key, value) => services.set(key, value) } },
    binding: 'chatScrollPositions',
  })
  const hasSavedReadingPosition = services.get('chamberHasSavedReadingPosition')
  const hasAnySavedReadingPosition = services.get('chamberHasAnySavedReadingPosition')
  assert.equal(hasAnySavedReadingPosition(), false)
  const compactWindow = { maxMessages: 18, turnWindow: { minMessages: 14, minTurns: 2 } }
  for (const transport of ['ssh', 'http']) {
    const remote = sessionOpenHarness(patched.code, transport, hasSavedReadingPosition)
    await remote.probe.doOpen(0)
    assert.deepEqual(remote.streams[0].firstOptions, compactWindow)
    assert.deepEqual(remote.streams[0].reconnectOptions, compactWindow)
    assert.deepEqual(remote.streams[0].openOptions, expectedFollow)
    // A fresh object with the same remotes models a Session whose object was pruned.
    await remote.makeSession().doOpen(0)
    assert.deepEqual(remote.streams[1].firstOptions, compactWindow)
    assert.deepEqual(remote.streams[1].reconnectOptions, compactWindow)
    readingPositions.set('session', { anchorKey: 'message-4', anchorTop: 12, scrollTop: 230 })
    assert.equal(hasAnySavedReadingPosition(), true)
    await remote.makeSession().doOpen(0)
    assert.equal(remote.streams[2].firstOptions, undefined)
    assert.equal(remote.streams[2].reconnectOptions, undefined)
    readingPositions.delete('session')
    remote.probe.openGeneration = 1
    await remote.probe.doOpen(1)
    assert.equal(remote.streams[3].firstOptions, undefined)
    assert.equal(remote.streams[3].reconnectOptions, undefined)
    assert.deepEqual(remote.streams[3].openOptions, expectedFollow)
  }

  // 2) The shared history constant keeps 500, so loadOlder prepends and turn jumps are unchanged.
  const constants = sessionOptionsSnapshot(patched.code)
  assert.deepEqual(constants.HISTORY_PAGE_OPTIONS,
    { maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } },
    'the shared history page constant keeps 500 messages')
  assert.deepEqual(constants.JUMP_PAGE_OPTIONS,
    { maxMessages: 500, turnWindow: { minMessages: 200, minTurns: 2 } },
    'a history seek keeps the 500-message transport window and its 200-message jump preference')
  const older = sessionOlderHarness(patched.code)
  const request = older.probe.prepareOlder()
  assert.notEqual(request, null)
  await request.promise
  assert.deepEqual(older.prepends,
    [{ beforeSeq: 42, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }],
    'a later-page prepend still requests the 500-message window')

  // 3) Negative control: the pinned upstream open path passes the shared constant (500).
  const upstreamOpen = sessionOpenHarness(source)
  await upstreamOpen.probe.doOpen(0)
  assert.deepEqual(upstreamOpen.streams[0].openOptions,
    { maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } },
    'negative control: without the patch the first follow opens 500 messages')

  // 4) Synthetic regression: moving 240 into the global constant would shrink every later page.
  const mutated = patched.code.replace(
    'const HISTORY_PAGE_OPTIONS = { maxMessages: 500,',
    'const HISTORY_PAGE_OPTIONS = { maxMessages: 240,',
  )
  assert.notEqual(mutated, patched.code, 'the global-constant mutation target exists')
  const mutatedConstants = sessionOptionsSnapshot(mutated)
  assert.equal(mutatedConstants.HISTORY_PAGE_OPTIONS.maxMessages, 240,
    'the mutant shrinks the shared page constant: the 500 assertion above would be red')
  assert.equal(mutatedConstants.JUMP_PAGE_OPTIONS.maxMessages, 240,
    'the mutant also shrinks history seeks: the jump 500 assertion above would be red')
  const mutatedOlder = sessionOlderHarness(mutated)
  const mutatedRequest = mutatedOlder.probe.prepareOlder()
  assert.notEqual(mutatedRequest, null)
  await mutatedRequest.promise
  assert.equal(mutatedOlder.prepends[0].maxMessages, 240,
    'the mutant shrinks loadOlder: the 500-message prepend assertion above would be red')
})

test('staged-window text is assembled from the inject source, not a copied table', async () => {
  // M03-B: the ~250-line staged algorithm lives as regions in
  // scripts/patches/assembly-staged.inject.txt; the generator strips those regions and the
  // seam anchors stay pinned literals. Reading the inject source here keeps the fixture
  // coupled to the source of truth instead of a second copy of the patched text.
  const generator = await import('./patches/assembly-staged.generator.mjs')
  assert.ok(generator.STAGED_HISTORY_EDITS.length > 0)
  for (const [index, edit] of generator.STAGED_HISTORY_EDITS.entries()) {
    assert.equal(edit.replace, generator.injectRegion('edit-' + String(index)),
      'generated replace must be exactly the inject region edit-' + index)
  }
  assert.match(generator.STAGED_INJECT_SOURCE, /chamber patch: staged-window/u)
})

test('official web account login closure keeps automatic onboarding local and uses the source-bound controller for remote clicks', () => {
  const accountPatched = applyVendorPatches(IDS.accountReal, readFileSync(FILES.account, 'utf8'))
  assert.ok(accountPatched, 'account patch applies at the real submodule id')
  for (const marker of [
    `const chamberInstanceId = ctx.get('chamberInstanceId')`,
    `const chamberAccountLocal = chamberInstanceId === 'local'`,
    `if (!chamberAccountLocal) {`,
    `if (chamberAccountLocal) ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.models.sign-in'`,
    `ctx.get('chamberRemoteLogin')`,
    `login?.observe(view.attempt)`,
    `const shareAuthorizeUrl = chamberAccountLocal || !attempt?.authorizeUrl ||`,
    `(login?.owns(attempt.id) && login.officialAuthorizeUrl(attempt.authorizeUrl))`,
    `const { authorizeUrl: _authorizeUrl, ...attemptWithoutAuthorizeUrl } = attempt`,
    `if (!shareAuthorizeUrl && attempt !== null) {`,
    `cancelSignIn(id as Parameters<typeof ctx.remote.account.cancelSignIn>[0])`,
    `chamberRemoteLogin()?.reset()`,
    `if (!chamberAccountLocal && !login?.owns(id)) return`,
    `if (chamberAccountLocal) ctx.remoteAccess.whenAccess('account/watch', () => {`,
    `const openChamberAuthorizeUrl = (view: AccountUpdate['state'] | undefined): void => {`,
    `if (chamberInstanceId !== 'local' || !desktop) return`,
    `window.open(destination, '_blank', 'noopener,noreferrer')`,
    `openedAuthorizeAttempts.has(attempt.id)`,
    `if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return`,
    `openChamberAuthorizeUrl(view)`,
  ]) assert.ok(accountPatched.code.includes(marker), marker)
  assert.ok(!accountPatched.code.includes(`if (chamberAccountLocal) ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.launcher'`))
  assert.ok(!accountPatched.code.includes('authorizeUrl: undefined'),
    'exactOptionalPropertyTypes: the patch omits the key instead of assigning undefined')
  const newline = String.fromCharCode(10)
  const gateLines = accountPatched.code.split(newline).filter(line =>
    line.includes(`const chamberInstanceId = ctx.get('chamberInstanceId')`) || line.includes(`const chamberAccountLocal =`))
  assert.equal(gateLines.length, 2, 'the account source gate is a two-line derivation')
  const gateOf = new Function('ctx', [...gateLines, 'return chamberAccountLocal'].join(newline))
  assert.equal(gateOf({ get: () => undefined }), false, 'a missing chamberInstanceId is non-local (fail-closed)')
  assert.equal(gateOf({ get: () => 'local' }), true, 'the local source may sign in')
  assert.equal(gateOf({ get: () => 'ssh-box' }), false, 'SSH never takes the local callback path')
  assert.equal(gateOf({ get: () => 'http-box' }), false, 'HTTP never takes the local callback path')
  const modelsPatched = applyVendorPatches(IDS.modelsReal, readFileSync(FILES.models, 'utf8'))
  assert.ok(modelsPatched, 'models patch applies at the real submodule id')
  for (const marker of [
    `const chamberLocalOnboarding = chamberInstanceId === 'local'`,
    `getSnapshot: () => (!nativeShell || chamberLocalOnboarding) && (config.credentialOnboarding.get() ?? ABSENT_CREDENTIAL_ONBOARDING)`,
  ]) assert.ok(modelsPatched.code.includes(marker), marker)
})

test('Chamber local sign-in requests the Web callback, opens each attempt once and allows retry after a failed callback', async () => {
  const source = readFileSync(FILES.account, 'utf8')
  const patched = applyVendorPatches(IDS.accountReal, source)
  assert.ok(patched)
  const callbackOrigin = 'http://127.0.0.1:17520'
  const waiting = id => ({
    attempt: { id, phase: 'waiting-browser', authorizeUrl: 'https://platform.example/authorize/' + id },
  })
  const makeHarness = (code, instanceId, login) => {
    const calls = []
    const opened = []
    const cancelled = []
    const openFrame = code.includes('const openChamberAuthorizeUrl') ? evaluateSlice(code, {
      from: '  const openedAuthorizeAttempts',
      to: '\n  const listeners =',
      binding: 'openChamberAuthorizeUrl',
      params: {
        chamberInstanceId: instanceId, desktop: true, URL,
        ctx: { theme: { getTheme: () => ({ active: { colorScheme: 'dark' } }) } },
        authorizeUrlWithTheme: url => url,
        window: { open: (...args) => opened.push(args) },
      },
    }) : () => {}
    let view = waiting('first')
    const start = evaluateSlice(code.replace('    },\n    async cancel(id)', '    }\n    async cancel(id)').replace('    async start() {', '    async function start() {'), {
      from: '    async function start() {',
      to: '\n    async cancel(id)',
      binding: 'start',
      params: {
        chamberAccountLocal: instanceId === 'local', chamberRemoteLogin: () => login, latestRemoteAttempt: undefined, desktop: true, snapshot: {}, publish: () => {},
        authorizeUrlWithTheme: url => url,
        globalThis: { __DSH_TRANSPORT__: { streamBaseUrl: 'http://127.0.0.1:9999/stream' } },
        client: locale => ({ locale }), window: { location: { origin: callbackOrigin }, open: (...args) => opened.push(args) },
        openChamberAuthorizeUrl: openFrame,
        ctx: {
          theme: { getTheme: () => ({ active: { colorScheme: 'dark' } }) },
          locale: { getSnapshot: () => ({ active: 'en' }) },
          remote: { account: { startSignIn: async (...args) => {
            calls.push(args)
            return { ok: true, value: view }
          }, cancelSignIn: async (...args) => {
            cancelled.push(args)
            return { ok: true, value: view }
          } } },
        },
      },
    })
    return { start, calls, opened, cancelled, openFrame, setView: next => { view = next } }
  }

  const hostSource = readFileSync(new URL(
    '../../../vendor/harness-checkout/packages/account/deepseek-account/src/index.ts', import.meta.url,
  ), 'utf8')
  const finishFailedCallback = evaluateSlice(hostSource.replace('  private finishFailedCallback(', '  function finishFailedCallback('), {
    from: '  function finishFailedCallback(',
    to: '\n}\nexport default DeepSeekAccount',
    binding: 'finishFailedCallback',
    params: { randomBytes: count => Buffer.alloc(count) },
  })
  const failedCallback = loginSource => {
    const reply = {}
    const callback = {
      writeHead: (status, headers) => { Object.assign(reply, { status, headers }); return callback },
      end: html => { reply.html = html },
    }
    finishFailedCallback({ loginSource, locale: 'en_US', callback })
    return reply
  }

  const upstream = makeHarness(source, 'local')
  await upstream.start()
  assert.equal(failedCallback(upstream.calls[0][2]).status, 204)

  const local = makeHarness(patched.code, 'local')
  local.openFrame(waiting('first'))
  await local.start()
  assert.deepEqual(local.calls[0], [{ locale: 'en' }, callbackOrigin, 'web'])
  assert.deepEqual(local.opened, [['https://platform.example/authorize/first', '_blank', 'noopener,noreferrer']])
  const failed = failedCallback(local.calls[0][2])
  assert.equal(failed.status, 200)
  assert.match(failed.html, /Sign-in failed.*try again/)
  local.setView(waiting('retry'))
  await local.start()
  local.openFrame(waiting('first'))
  local.openFrame(waiting('retry'))
  local.openFrame({ attempt: { id: 'retry', phase: 'succeeded' } })
  assert.deepEqual(local.calls[1], local.calls[0])
  assert.deepEqual(local.opened.map(args => args[0]), [
    'https://platform.example/authorize/first',
    'https://platform.example/authorize/retry',
  ])

  let account
  const approved = makeHarness(patched.code, 'dsh-box', { start: operations => { account = operations } })
  approved.openFrame(waiting('foreign'))
  await approved.start()
  assert.deepEqual(approved.calls, [], 'no start before consent')
  assert.deepEqual(approved.opened, [], 'an unsolicited remote watch frame never opens a browser')
  approved.setView({ attempt: { id: 'mine', phase: 'initializing' } })
  assert.equal((await account.request('http://127.0.0.1:54321')).id, 'mine')
  assert.deepEqual(approved.calls, [[{ locale: 'en' }, 'http://127.0.0.1:54321', 'web']])
  const destination = 'https://platform.deepseek.com/dsh/authorize?id=mine'
  account.open(destination)
  assert.deepEqual(approved.opened, [[destination, '_blank', 'noopener,noreferrer']])
  await account.cancel('mine')
  assert.deepEqual(approved.cancelled, [['mine']], 'the source-bound controller forwards the Host attempt id unchanged')

  for (const id of ['ssh-box', 'http-box', undefined]) {
    const remote = makeHarness(patched.code, id)
    remote.openFrame(waiting('remote'))
    await assert.rejects(remote.start(), /unavailable for a remote source/)
    assert.deepEqual(remote.calls, [])
    assert.deepEqual(remote.opened, [])
  }
})

test('the account stream strips foreign authorize URLs and the account cancel path guards ownership', async () => {
  const source = readFileSync(FILES.account, 'utf8')
  const patched = applyVendorPatches(IDS.accountReal, source)
  assert.ok(patched)
  const official = 'https://platform.deepseek.com/dsh/authorize?attempt=owned'
  const attempt = { id: 'owned', phase: 'waiting-browser', authorizeUrl: official }
  const view = { status: 'credential-stored', links: { usageUrl: 'usage', topUpUrl: 'top-up' }, attempt }

  const streamDisplay = ({ local, attempt: inputAttempt, login }) => {
    const published = []
    const opened = []
    const observed = []
    const updated = []
    const frameView = { ...view, attempt: inputAttempt }
    const display = evaluateSlice(patched.code, {
      from: '        const login = chamberRemoteLogin()',
      to: '        frame.accept()',
      binding: 'display',
      params: {
        chamberRemoteLogin: () => login,
        chamberAccountLocal: local,
        latestRemoteAttempt: undefined,
        snapshot: {},
        view: frameView,
        publish: value => published.push(value),
        openChamberAuthorizeUrl: value => opened.push(value),
        browser: { update: value => updated.push(value) },
      },
    })
    return { display, published, opened, observed, updated, view: frameView }
  }
  const makeLogin = ({ owned = false, officialUrl = true, observed = [] } = {}) => ({
    owns: id => owned && id === 'owned',
    officialAuthorizeUrl: url => officialUrl && url === official,
    observe: value => observed.push(value),
  })

  const local = streamDisplay({ local: true, attempt, login: undefined })
  assert.equal(local.display, local.view, 'local sources keep the official authorize URL')
  assert.deepEqual(local.published[0].view, local.view)
  assert.equal(local.opened[0], local.view)
  assert.equal(local.updated[0], local.view)

  const withoutUrl = streamDisplay({ local: false, attempt: { id: 'owned', phase: 'initializing' }, login: undefined })
  assert.equal(withoutUrl.display, withoutUrl.view)
  assert.equal(withoutUrl.opened[0], withoutUrl.view)
  assert.equal(withoutUrl.updated[0], withoutUrl.view)

  const ownedOfficialObserved = []
  const ownedOfficial = streamDisplay({ local: false, attempt, login: makeLogin({ owned: true, observed: ownedOfficialObserved }) })
  assert.equal(ownedOfficial.display, ownedOfficial.view, 'the owned official attempt stays visible')
  assert.equal(ownedOfficialObserved[0], attempt)
  assert.equal(ownedOfficial.opened[0], ownedOfficial.view)

  for (const [name, loginSpec] of [
    ['owned non-official', { owned: true, officialUrl: false }],
    ['foreign official', { owned: false, officialUrl: true }],
    ['foreign non-official', { owned: false, officialUrl: false }],
  ]) {
    const observed = []
    const stripped = streamDisplay({ local: false, attempt, login: makeLogin({ ...loginSpec, observed }) })
    assert.notEqual(stripped.display, stripped.view, name)
    assert.equal('authorizeUrl' in stripped.display.attempt, false, name + ': the key is omitted')
    assert.equal(stripped.display.attempt.authorizeUrl, undefined, name)
    assert.equal(stripped.view.attempt.authorizeUrl, official, name + ': the original view is untouched')
    assert.equal(stripped.opened[0], stripped.view, name + ': open helper receives the original view')
    assert.equal(stripped.updated[0], stripped.view, name + ': the controller observes the original view')
    assert.equal(observed[0], attempt, name + ': the controller observes the original attempt')
  }
  const noController = streamDisplay({ local: false, attempt, login: undefined })
  assert.equal('authorizeUrl' in noController.display.attempt, false, 'no controller cannot authorize a remote attempt')

  const cancellable = patched.code.replace('    async cancel(id) {', '    async function cancel(id) {')
    .replace('      } finally { if (login?.owns(id)) login.reset(false) }\n    },', '      } finally { if (login?.owns(id)) login.reset(false) }\n    }')
  const makeCancel = ({ local, ownedIds = [], loginPresent = true, result = { ok: true } }) => {
    const calls = []
    const resets = []
    const login = loginPresent ? {
      owns: id => ownedIds.includes(id),
      reset: value => { resets.push(value) },
    } : undefined
    const cancel = evaluateSlice(cancellable, {
      from: '    async function cancel(id) {',
      to: '\n    async hasRunningAccountTasks()',
      binding: 'cancel',
      params: {
        chamberAccountLocal: local,
        chamberRemoteLogin: () => login,
        ctx: { remote: { account: { cancelSignIn: async (...args) => { calls.push(args); return result } } } },
      },
    })
    return { cancel, calls, resets }
  }

  const localCancel = makeCancel({ local: true, loginPresent: false })
  await localCancel.cancel('local-id')
  assert.deepEqual(localCancel.calls, [['local-id']])
  assert.deepEqual(localCancel.resets, [])

  const ownedCancel = makeCancel({ local: false, ownedIds: ['owned'] })
  await ownedCancel.cancel('owned')
  assert.deepEqual(ownedCancel.calls, [['owned']], 'the ownership guard forwards the id unchanged')
  assert.deepEqual(ownedCancel.resets, [false], 'an owned cancel resets the controller without cancelling again')

  for (const [name, options] of [
    ['foreign id', { local: false, ownedIds: [] }],
    ['missing controller', { local: false, loginPresent: false }],
  ]) {
    const guarded = makeCancel(options)
    await guarded.cancel('owned')
    assert.deepEqual(guarded.calls, [], name + ': the Host cancel RPC is not called')
    assert.deepEqual(guarded.resets, [], name + ': the controller is not reset')
  }

  const failing = makeCancel({ local: false, ownedIds: ['owned'], result: { ok: false } })
  await assert.rejects(failing.cancel('owned'), /account cancel failed/)
  assert.deepEqual(failing.calls, [['owned']])
  assert.deepEqual(failing.resets, [false], 'the finally path resets only an owned attempt')
})

test('F17 ui-file-drag adds the local sourceId only to native resource requests from the local instance', async () => {
  const source = readFileSync(FILES.fileDragIndex, 'utf8')
  const patched = applyVendorPatches(IDS.fileDragIndex, source)
  assert.notEqual(patched, undefined, 'the ui-file-drag entry patch applies at the real submodule id')
  const linked = applyVendorPatches(IDS.fileDragIndexLinked, source)
  assert.equal(linked?.code, patched.code, 'the @deepseek-ai id form selects the same patch')
  assert.ok(patched.code.includes(`const chamberInstanceId = ctx.get('chamberInstanceId')`),
    'the plugin entry reads the per-entry chamberInstanceId from its own context')
  assert.ok(patched.code.includes('new FileTransfers(chamberFileDragDesktop(desktop, chamberInstanceId), reportFailure)'),
    'the transfer owner receives the sourceId-bound desktop bridge')
  const chamberFileDragDesktop = evaluateSlice(patched.code, {
    from: 'function chamberFileDragDesktop',
    to: '/** @param ctx - client plugin context carrying slots and locale. */',
    binding: 'chamberFileDragDesktop',
  })
  const calls = []
  const desktop = {
    prepare: async (request, requestId) => { calls.push({ op: 'prepare', request, requestId }); return 'handle' },
    cancel: requestId => calls.push({ op: 'cancel', requestId }),
    start: async handle => { calls.push({ op: 'start', handle }); return true },
    release: handle => calls.push({ op: 'release', handle }),
  }
  const resource = {
    kind: 'resource',
    address: 'dsh-resource://file/session/s1/report.pdf',
    name: 'report.pdf',
    mediaType: 'application/pdf',
    sha256: 'a'.repeat(64),
    size: 3,
  }
  const bytes = { kind: 'bytes', bytes: new Uint8Array([1, 2]), name: 'a.txt', mediaType: 'text/plain' }
  const local = chamberFileDragDesktop(desktop, 'local')
  assert.notEqual(local, desktop, 'the local instance wraps the desktop bridge')
  await local.prepare(resource, 'r1')
  const resourceCall = calls.at(-1)
  assert.equal(resourceCall.requestId, 'r1')
  assert.equal(resourceCall.request.kind, 'resource')
  assert.equal(resourceCall.request.address, resource.address)
  assert.equal(resourceCall.request.name, 'report.pdf')
  assert.equal(resourceCall.request.mediaType, 'application/pdf')
  assert.equal(resourceCall.request.sha256, 'a'.repeat(64))
  assert.equal(resourceCall.request.size, 3)
  assert.equal(resourceCall.request.sourceId, 'local', 'the local resource borrow carries sourceId local')
  assert.equal(resource.sourceId, undefined, 'the UI-owned source object is not mutated')
  await local.prepare(bytes, 'r2')
  assert.deepEqual(calls.at(-1).request, bytes, 'byte requests keep the upstream shape without sourceId')
  assert.equal(calls.at(-1).request.sourceId, undefined)
  await local.start('handle')
  local.cancel('r3')
  local.release('handle')
  const control = calls.slice(-3)
  assert.deepEqual(control.map(call => call.op), ['start', 'cancel', 'release'])
  assert.equal(control[1].requestId, 'r3')
  assert.equal(control[2].handle, 'handle')
  for (const value of [undefined, false, '', 'dsh-box', 'ssh-box', 0]) {
    assert.equal(chamberFileDragDesktop(desktop, value), desktop, 'non-local/unknown instance keeps the upstream bridge: ' + String(value))
  }
  const remote = chamberFileDragDesktop(desktop, 'dsh-box')
  await remote.prepare(resource, 'r4')
  assert.equal(calls.at(-1).request.sourceId, undefined, 'remote resource requests never forge sourceId local')
  assert.equal(chamberFileDragDesktop(undefined, 'local'), undefined)
  const transfersPath = VENDOR + 'dsh-client-ui-file-drag/src/client/transfers.ts'
  const transfersSource = readFileSync(transfersPath, 'utf8')
  const bundled = await esbuild.build({
    stdin: { contents: transfersSource, resolveDir: dirname(transfersPath), sourcefile: 'transfers.ts', loader: 'ts' },
    bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent',
    external: ['@deepseek-ai/dsh-util-file-drag', '@deepseek-ai/dsh-util-crypto'],
  })
  const loaded = { exports: {} }
  const requireStub = name => {
    if (name === '@deepseek-ai/dsh-util-file-drag') {
      return { FILE_DRAG_TOKEN_TYPE: 'application/x-dsh-file', resolveDragFileName: request => request.name ?? 'file' }
    }
    if (name === '@deepseek-ai/dsh-util-crypto') return { randomUUID: () => 'request-id' }
    throw new Error('unexpected transfer dependency: ' + name)
  }
  new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(requireStub, loaded, loaded.exports)
  const { FileTransfers } = loaded.exports
  const prepared = []
  const native = {
    prepare: async (request, requestId) => {
      prepared.push({ request, requestId })
      if (request.kind === 'resource') return request.sourceId === 'local' ? 'borrow-handle' : undefined
      return 'bytes-handle'
    },
    cancel: () => {},
    start: async () => true,
    release: () => {},
  }
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'application/pdf' })
  const dragSource = { kind: 'blob', blob, name: 'report.pdf', mediaType: 'application/pdf', resourceAddress: 'dsh-resource://file/session/s1/report.pdf' }
  const localTransfers = new FileTransfers(chamberFileDragDesktop(native, 'local'), () => {})
  await localTransfers.prepare(dragSource, new AbortController().signal)
  assert.equal(prepared.length, 1)
  assert.equal(prepared[0].request.kind, 'resource')
  assert.equal(prepared[0].request.sourceId, 'local', 'the real FileTransfers resource request reaches the native bridge with sourceId local')
  prepared.length = 0
  const remoteTransfers = new FileTransfers(chamberFileDragDesktop(native, 'dsh-box'), () => {})
  await remoteTransfers.prepare(dragSource, new AbortController().signal)
  assert.deepEqual(prepared.map(call => call.request.kind), ['resource', 'bytes'], 'a remote miss without sourceId falls back to bytes')
  assert.equal(prepared[0].request.sourceId, undefined, 'the remote resource request carries no sourceId')
  assert.equal(prepared[1].request.sourceId, undefined, 'the bytes fallback carries no sourceId')
  localTransfers.dispose()
  remoteTransfers.dispose()
})

test('only the painted shortcut service publishes native definitions, including after a source switch', async () => {
  const owner = await import('../../dsh-chamber-client-core/src/painted-source.ts')
  const patched = applyVendorPatches(IDS.shortcutsIndexReal, readFileSync(FILES.shortcutsIndex, 'utf8')).code
  const js = esbuild.transformSync(patched.slice(patched.indexOf('const ABSENT_STOP_SEQUENCE_MS'))
    .replace('export default class', 'class'), { loader: 'ts' }).code
  const published = []
  const disposers = []
  const empty = () => () => {}
  const listeners = new Set()
  let current = { sequence: 1, status: 'ready' }
  let failRead = false
  const storage = {
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    get: async defs => {
      published.push([...defs])
      if (failRead) throw new Error('read unavailable')
      return current
    },
  }
  const env = {
    Service: class {},
    document: {}, navigator: {}, window: { dshDesktop: { keyboard: {} } },
    detectEnvironment: () => ({ runtime: 'desktop', platform: 'windows' }),
    desktopShortcutStorage: () => storage,
    installKeyboard: empty, installNativeKeyboard: empty,
    initialShortcutConfig: () => ({}),
    getPaintedSource: owner.getPaintedSource, bindPaintedSource: owner.bindPaintedSource,
    ShortcutRegistry: class {
      commands = new Set()
      definitions() { return [...this.commands] }
      register(command) { this.commands.add(command.id); return () => this.commands.delete(command.id) }
      state = { sequence: 0, status: 'loading' }
      config = { getSnapshot: () => this.state }
      configure(snapshot) { this.state = snapshot }
    },
  }
  const Service = new Function(...Object.keys(env), js + '\nreturn ShortcutsService')(...Object.values(env))
  const mount = chamberInstanceId => new Service({
    chamberInstanceId, locale: { subscribe: empty }, effect: install => disposers.push(install()),
  }, {})
  try {
    owner.setPaintedSource('a')
    const a = mount('a')
    const b = mount('b')
    a.register({ id: 'settings.open' })
    const remove = b.register({ id: 'browser.new' })
    await Promise.resolve()
    assert.equal(b.config.getSnapshot().status, 'ready', 'settings can target B while A owns input')
    current = { sequence: 2, status: 'ready', revision: 'remapped' }
    for (const listener of listeners) listener(current)
    assert.equal(b.config.getSnapshot(), current)
    const late = mount('late')
    assert.equal(late.config.getSnapshot(), current, 'late settings readers receive the accepted revision')
    for (const listener of listeners) listener({ sequence: 1, status: 'loading' })
    assert.equal(late.config.getSnapshot(), current, 'an older broadcast cannot undo an edit')
    assert.deepEqual(published, [[], ['settings.open']])
    owner.setPaintedSource('b')
    assert.deepEqual(published.at(-1), ['browser.new'])
    a.register({ id: 'page.refresh' })
    assert.equal(published.length, 3)
    owner.setPaintedSource('a')
    remove()
    assert.deepEqual(published.at(-1), ['settings.open', 'page.refresh'])
    failRead = true
    const unregister = a.register({ id: 'page.close' })
    await Promise.resolve()
    assert.equal(b.config.getSnapshot().status, 'unreadable', 'a failed window read must not leave stale editable bindings')
    failRead = false
    unregister()
    await Promise.resolve()
    assert.equal(late.config.getSnapshot().status, 'ready')
    owner.setPaintedSource(undefined)
    assert.deepEqual(published.at(-1), [])
    await Promise.resolve()
  } finally {
    for (const dispose of disposers.splice(0).reverse()) dispose()
    owner.resetPaintedSourceForTests()
  }
  assert.equal(listeners.size, 0)
  try {
    const fresh = mount('fresh')
    assert.equal(fresh.config.getSnapshot().status, 'loading', 'no snapshot survives the last service')
  } finally {
    for (const dispose of disposers.reverse()) dispose()
  }
})

test('document key cancellation follows the active registry and skips stale revisions', () => {
  const code = applyVendorPatches(IDS.shortcutsNativeReal, readFileSync(FILES.shortcutsNative, 'utf8')).code
  const js = esbuild.transformSync(code.slice(code.indexOf('export function installNativeKeyboard'))
    .replace('export function', 'function'), { loader: 'ts' }).code
  const install = new Function('modalSelector', js + '\nreturn installNativeKeyboard')('dialog')
  let dispatch
  const calls = []
  install({ document: { activeElement: null, querySelectorAll: () => [] } },
    { subscribe: fn => { dispatch = fn } },
    { dispatch(input, _, consume) { if (input.code === 'KeyJ') consume() } },
    () => ({ revision: 'ok' }), () => calls.push('reset'))
  for (const [code, revision] of [['KeyJ', 'old'], ['Escape', 'ok'], ['Escape', 'ok']]) {
    dispatch({ kind: 'keyboard', code, revision, chamberConsumeDocumentKey: () => calls.push(code) })
  }
  assert.deepEqual(calls, [], 'unclaimed document keys must not interrupt double Escape')
  dispatch({ kind: 'keyboard', code: 'KeyJ', revision: 'ok', chamberConsumeDocumentKey: () => calls.push('KeyJ') })
  assert.deepEqual(calls, ['reset', 'KeyJ'])
  dispatch({ kind: 'keyboard', code: 'KeyJ', revision: 'ok' })
  assert.deepEqual(calls, ['reset', 'KeyJ', 'reset'], 'native input bypassing the DOM still resets sequences once')
})

test('workspace baseline defaults missing host deletion capability to false and preserves future capabilities', () => {
  const source = readFileSync(FILES.workspaceModel, 'utf8')
  const { code } = applyVendorPatches(IDS.workspaceModel, source)
  const start = code.indexOf('    const sessionDelete = baseline.capabilities')
  const end = code.indexOf("    this.state = 'idle'", start)
  assert.ok(start >= 0 && end > start)
  const original = source.slice(source.indexOf('    if (baseline.capabilities.sessionDelete'), source.indexOf("    this.state = 'idle'", source.indexOf('    if (baseline.capabilities.sessionDelete')))
  assert.throws(() => new Function('baseline', original).call({ capabilities: {} }, {}), TypeError)
  const install = new Function('baseline', code.slice(start, end))
  const model = { capabilities: { sessionDelete: false } }
  for (const [baseline, expected] of [[{}, false], [{ capabilities: { sessionDelete: true } }, true], [{}, false]]) {
    install.call(model, baseline)
    assert.equal(model.capabilities.sessionDelete, expected)
  }
  // An old host omits capabilities on the baseline; the reconnect degrades only
  // deletion and keeps every other capability field the client already holds.
  model.capabilities = { sessionDelete: true, futureCapability: true }
  install.call(model, {})
  assert.deepEqual(model.capabilities, { sessionDelete: false, futureCapability: true })
  // A host that carries a future capability field keeps it, and the next
  // old-host baseline retains it instead of collapsing to {sessionDelete}.
  install.call(model, { capabilities: { sessionDelete: true, futureCapability: false, nextCapability: 'enabled' } })
  assert.deepEqual(model.capabilities, { sessionDelete: true, futureCapability: false, nextCapability: 'enabled' })
  install.call(model, {})
  assert.deepEqual(model.capabilities, { sessionDelete: false, futureCapability: false, nextCapability: 'enabled' })
})

/**
 * Bundle the real patched workspace model class with stubbed runtime imports and
 * import it, so an old-host baseline exercises the actual replaceBaseline method.
 */
async function loadWorkspaceModel(code, label) {
  const scratch = mkdtempSync(join(tmpdir(), `chamber-workspace-model-${label}-`))
  try {
    const result = await esbuild.build({
      stdin: { contents: code, resolveDir: dirname(FILES.workspaceModel), sourcefile: 'model.ts', loader: 'ts' },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      target: 'es2022',
      logLevel: 'silent',
      plugins: [
        {
          name: 'chamber-workspace-model-stubs',
          setup(build) {
            build.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/u }, () => ({ path: 'store', namespace: 'stub' }))
            build.onResolve({ filter: /^@deepseek-ai\/dsh-api-gateway\/client$/u }, () => ({ path: 'gateway', namespace: 'stub' }))
            build.onLoad({ filter: /.*/u, namespace: 'stub' }, args => ({
              contents:
                args.path === 'store'
                  ? 'export function notifySubscribers(listeners){ for (const listener of listeners) listener() }'
                  : 'export function isRemoteFailure(){ return false }',
              loader: 'js',
            }))
          },
        },
      ],
    })
    const file = join(scratch, 'model.mjs')
    writeFileSync(file, result.outputFiles[0].text)
    return await import(pathToFileURL(file).href)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

test('the patched workspace model accepts an old-host baseline without capabilities (executed class)', async () => {
  const source = readFileSync(FILES.workspaceModel, 'utf8')
  const patched = applyVendorPatches(IDS.workspaceModel, source)
  const oldHostBaseline = { items: [], environments: [], archivedSessionIds: [], pinnedSessionIds: [] }
  const raw = await loadWorkspaceModel(source, 'raw')
  assert.throws(
    () => new raw.ClientWorkspaceModel({}).replaceBaseline(oldHostBaseline),
    TypeError,
    'the unpatched model rejects an old host that omits capabilities',
  )
  const model = new (await loadWorkspaceModel(patched.code, 'patched')).ClientWorkspaceModel({})
  model.replaceBaseline(oldHostBaseline)
  assert.deepEqual(model.getSnapshot().capabilities, { sessionDelete: false },
    'an old host without capabilities loads and denies deletion')
  model.replaceBaseline({ ...oldHostBaseline, capabilities: { sessionDelete: true, futureCapability: true } })
  assert.deepEqual(model.getSnapshot().capabilities, { sessionDelete: true, futureCapability: true },
    'a baseline capability field outside WorkspaceCapabilities is retained')
  model.replaceBaseline(oldHostBaseline)
  assert.deepEqual(model.getSnapshot().capabilities, { sessionDelete: false, futureCapability: true },
    'the next old-host baseline degrades deletion without dropping the future capability')
})
