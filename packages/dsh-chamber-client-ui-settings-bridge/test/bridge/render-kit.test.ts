/**
 * RENDER-KIT SEAT LOCK — the entry kit must carry the official capability seats for the
 * kinds this bridge can serve, and dispatch settings sections and workspace pickers with the selected source.
 *
 * Background (gap this lock pins): upstream's `standardKit` always supplies
 * `renderFactorySlot`; the bridge did not, so the bridged official plugins page
 * (PluginManagerPage) got `undefined` when its row/bundle detail rendered a plugin's
 * settings page through `renderFactory('settings.section.view', { id, close })` and threw.
 *
 * The factory seat is deliberately narrow: the published ledger face exposes the public
 * SlotRegistry read API only, while Factory definitions live behind the renderer-private
 * host face (factoryOf / subscribeFactory / factoryVersion / isFactoryLive / ...) — so
 * arbitrary Factories cannot be resolved cross-source. The settings-page Factory's whole
 * body is a `settings.section` list dispatch with `{ close }` owner props and an `only`
 * id filter, i.e. exactly what the bridge outlet owns. The selected source renders workspace.picker itself. Other names follow
 * the official missing-definition behavior (caller fallback ?? null).
 *
 * Pure plan truth table + source wiring lock (this package has no DOM renderer facility —
 * same discipline as test/shell/settings-trigger-row.test.ts). Negative control: deleting
 * the factory seat from the kit, dropping the fail-loud capability seats, or changing the
 * settings-page Factory dispatch turns this file red.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createWorkspacePickerSeat } from '../../src/client/workspace-picker-seat.ts'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import {
  SETTINGS_SECTION_SLOT, SETTINGS_SECTION_VIEW_FACTORY, planFactorySeat,
} from '../../src/client/factory-seat.ts'

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8')
const codeOf = (relative: string): string => normalize(stripComments(read(relative)))

const bridge = codeOf('../../src/client/bridge-outlet.tsx')
const factory = codeOf('../../src/client/bridge-factory.tsx')
const seat = codeOf('../../src/client/factory-seat.ts')

test('settings-page Factory names are the pinned upstream contract', () => {
  assert.equal(SETTINGS_SECTION_VIEW_FACTORY, 'settings.section.view')
  assert.equal(SETTINGS_SECTION_SLOT, 'settings.section')
  assert.match(seat, /export const SETTINGS_SECTION_VIEW_FACTORY = 'settings\.section\.view'/u)
  assert.match(seat, /export const SETTINGS_SECTION_SLOT = 'settings\.section'/u)
})

test('planFactorySeat: the settings-page Factory dispatches the requested section', () => {
  const close = (): void => {}
  assert.deepEqual(
    planFactorySeat('settings.section.view', { id: 'plugins', close }),
    { kind: 'settings-section', sectionId: 'plugins', close },
    'known Factory keeps the input id + leave action',
  )
  assert.deepEqual(
    planFactorySeat('settings.section.view', {}),
    { kind: 'settings-section', sectionId: undefined, close: undefined },
    'omitted id/close stay undefined (no fabricated filter or leave action)',
  )
  // Official SettingsSectionView forwards both values verbatim: an out-of-contract id must
  // match no row, never widen `only` to "render every section".
  assert.deepEqual(
    planFactorySeat('settings.section.view', { id: 42, close: 'nope' }),
    { kind: 'settings-section', sectionId: 42, close: 'nope' },
    'Factory input values are forwarded verbatim (no normalization that widens the filter)',
  )
})

test('planFactorySeat: every other Factory follows the official missing-definition fallback', () => {
  assert.deepEqual(
    planFactorySeat('connector.account', { account: 'mcp:x' }, { fallback: 'F' }),
    { kind: 'fallback', fallback: 'F' },
    'unknown Factory renders the caller fallback verbatim',
  )
  assert.deepEqual(
    planFactorySeat('connector.account', {}),
    { kind: 'fallback', fallback: null },
    'unknown Factory without a caller fallback renders nothing (upstream behavior)',
  )
})

test('entry kit: renderFactorySlot is always supplied; the seat dispatches the page Factory', () => {
  assert.match(bridge, /kit\['renderFactorySlot'\] = factorySeatOf\(slots, locale, standard, entry\)/u,
    'the kit always carries the upstream renderFactorySlot capability')
  assert.match(bridge, /slotKey=\{SETTINGS_SECTION_SLOT\}/u,
    'the seat renders the Factory declared child slot, not a second settings model')
  assert.match(bridge, /ownerProps=\{\{ close: input\.close \}\}/u,
    'the section entry receives the Factory-owner leave action')
  assert.match(bridge, /opts=\{\{ only: input\.id \}\}/u,
    'the section dispatch carries the Factory input id as the only filter')
  assert.match(bridge, /import \{ createFactorySeat, type BridgeRenderFactorySlot \} from '\.\/bridge-factory\.tsx'/u,
    'the kit consumes the factory seat module (one implementation)')
})

test('entry kit: chain / session-scope child capabilities fail LOUD instead of undefined', () => {
  assert.match(bridge, /kit\['renderSlotChain'\] = \(\): ReactNode => \{/u,
    'a declared chain child gets an explicit seat, not an opaque undefined')
  assert.match(bridge, /bridge: chain child slots are not dispatchable by the bridge outlet/u,
    'using the chain seat names the bridge limitation')
  assert.match(bridge, /kit\['SessionProvider'\] = function BridgeSessionScopeUnsupported/u,
    'a declared session-scope child gets an explicit seat, not an opaque undefined')
  assert.match(bridge, /bridge: session-scoped child slots need the source renderer session adapter/u,
    'using the session seat names the bridge limitation')
  // Blast radius: upstream classifies child-slot misuse as an OWNERSHIP failure
  // (SlotOwnershipError) and its boundary contains those per entry; only assembly failures
  // rethrow. An assembly class here would escalate one foreign entry's slip to the panel-wide
  // crash face (every top-level outlet is wrapped in `containAll`).
  assert.equal((bridge.match(/throw new BridgeOwnershipError\(/gu) ?? []).length, 5,
    'undeclared / undispatchable-kind / non-root / chain / session misuse are ownership failures')
  assert.equal((bridge.match(/throw new BridgeAssemblyError\(/gu) ?? []).length, 1,
    'only a genuinely miswired surface (no locale face) is an assembly failure that escapes the entry boundary')
})

test('workspace.picker retains the caller input and renders only in the chosen shell', () => {
  const input = { selectedId: 'shared-name', anchorRef: { current: null }, onPick() {} }
  const plan = planFactorySeat('workspace.picker', input, { fallback: 'unavailable' })
  assert.equal(plan.kind, 'workspace-picker')
  assert.equal(plan.input, input)
  assert.equal(plan.fallback, 'unavailable')
  assert.match(bridge, /standard\?\.workspacePicker/u)
  const shell = codeOf('../../src/client/SettingsShell.tsx')
  assert.match(shell, /useState\(createWorkspacePickerSeat\)/u)
  assert.match(shell, /<WorkspacePickerHost seat=\{workspacePicker\} render=\{props\.renderFactorySlot\}/u)
  const portal = codeOf('../../src/client/WorkspacePickerPortal.tsx')
  assert.match(portal, /createPortal\(render\(WORKSPACE_PICKER_FACTORY, input\), target, id\)/u)
})

test('a replaced picker survives stale cleanup and cannot transfer to a different source', () => {
  const a = createWorkspacePickerSeat()
  const b = createWorkspacePickerSeat()
  let changed = 0
  const off = a.subscribe(() => { changed++ })
  const initial = { id: 'same', target: {} as HTMLElement, input: { open: false } }
  const next = { ...initial, input: { open: true } }
  const closeOld = a.mount(initial)
  const closeNew = a.mount(next)
  closeOld()
  assert.deepEqual(a.snapshot(), [next])
  assert.deepEqual(b.snapshot(), [])
  const closeOther = b.mount(initial)
  closeNew()
  assert.deepEqual(a.snapshot(), [])
  assert.deepEqual(b.snapshot(), [initial])
  assert.equal(changed, 3)
  off()
  closeOther()
  assert.deepEqual(b.snapshot(), [])
})

test('the plugin page and Chat Import use the two supported settings factories', () => {
  const dialog = codeOf('../../../../vendor/harness-checkout/packages/account/deepseek-chat-import/src/client/ImportSessions.tsx')
  assert.deepEqual([...dialog.matchAll(/renderFactorySlot\('([^']+)'/gu)].map(match => match[1]), ['workspace.picker'])
  const workspace = codeOf('../../../../vendor/harness-checkout/packages/client/ui-workspace/src/client/index.ts')
  assert.match(workspace, /name: 'workspace\.picker', scope: 'root'/u)
  // Pin the consumers: if upstream/opt-in plugins start calling another Factory from a
  // settings-reachable component, this lock forces a strategy decision instead of a silent
  // fallback blank.
  const pluginsPage = codeOf('../../../../vendor/harness-checkout/packages/client/ui-plugin-manager/src/client/PluginManagerPage.tsx')
  const called = [...pluginsPage.matchAll(/renderFactory\('([^']+)'/gu)].map(match => match[1])
  assert.deepEqual([...new Set(called)], ['settings.section.view'],
    'the bridged plugins page calls only the settings-page Factory')
  assert.equal(called.length, 2, 'both detail render sites (row + bundle) call it')
  const scopedSlots = codeOf('../../../../vendor/harness-checkout/packages/client/ui-renderer/src/client/scoped-slots.tsx')
  assert.ok(scopedSlots.includes('if (definition === undefined) return <>{fallback ?? null}</>'),
    'upstream missing-definition behavior stays the fallback this seat mirrors for other names')
})

test('the upstream settings-page Factory definition stays shape-compatible with the seat', () => {
  // The seat renders the Factory as "settings.section dispatch with {close}/only". That
  // equivalence holds only while the definition carries no store / locale / inject / local
  // slots (the seat does not synthesize those factory seats). Pin the shape.
  const index = codeOf('../../../../vendor/harness-checkout/packages/client/ui-settings-general/src/client/index.ts')
  const start = index.indexOf("name: 'settings.section.view', scope: 'root'")
  assert.ok(start >= 0, 'the Factory definition must be present upstream')
  const end = index.indexOf('}, SettingsSectionView)', start)
  assert.ok(end > start, 'the Factory registration block must be delimited by its component')
  const definition = index.slice(start, end)
  assert.doesNotMatch(definition, /\bstore:|\blocale:|\binject:|\bslots:/u,
    'the settings-page Factory has no factory store/locale/inject/local-slots seats to synthesize')
  assert.match(definition, /children: \{ 'settings\.section': \{ kind: 'list', scope: 'root' \} \}/u,
    'its one declared child is the settings.section list the bridge dispatches')
})

test('the upstream settings-page Factory contract stays the one this seat mirrors', () => {
  // Pin the consumer contract: if upstream renames the slot/owner-props/dispatch, the seat's
  // equivalence proof (FactoryOptions body == settings.section dispatch with {close}/only)
  // has to be re-derived — this lock turns red at that moment.
  const settingsSectionView = codeOf('../../../../vendor/harness-checkout/packages/client/ui-settings-general/src/client/SettingsSectionView.tsx')
  const settingsGeneralIndex = codeOf('../../../../vendor/harness-checkout/packages/client/ui-settings-general/src/client/index.ts')
  assert.ok(settingsSectionView.includes("renderSlot('settings.section', { close }, { only: id })"),
    'the Factory body is exactly the settings.section dispatch this seat renders')
  assert.match(settingsGeneralIndex, /name: 'settings\.section\.view', scope: 'root'/u,
    'the Factory name/scope the seat dispatches stays registered upstream')
  assert.match(settingsGeneralIndex, /children: \{ 'settings\.section': \{ kind: 'list', scope: 'root' \} \}/u,
    'the Factory declared child stays the settings.section list slot')
})

test('factory occurrence: official anchor vocabulary, ancestry guard and crash face', () => {
  assert.match(factory, /const FactoryAncestryContext = createContext<ReadonlySet<string>>\(new Set\(\)\)/u,
    'factory ancestry is tracked (recursion guard)')
  assert.match(factory, /if \(ancestors\.has\(factoryName\)\) \{/u,
    'a recursive Factory render fails loud')
  assert.match(factory, /<div data-slot-factory=\{factoryName\} style=\{ANCHOR_STYLE\}>/u,
    'the occurrence anchor is layout-neutral and addressable ([data-slot-factory])')
  assert.match(factory, /<BridgeFactoryBoundary name=\{factoryName\}>\s*\{renderSection\(/u,
    'the occurrence body renders inside its own crash boundary')
  assert.match(factory, /<div data-plugin="" data-factory-error=\{this\.props\.name\} \/>/u,
    'a crashed Factory occurrence leaves an addressable factory crash face')
  assert.match(factory, /throw new BridgeOwnershipError\(/u,
    'recursion is an ownership failure: contained by the nearest per-entry crash face, never a panel-wide rethrow')
  assert.match(factory, /if \(error instanceof BridgeAssemblyError\) throw error/u,
    'only assembly failures rethrow; foreign render crashes stay at the factory seam')
  assert.match(factory, /const plan = planFactorySeat\(name, props, options\)/u,
    'the seat plans through the pure resolver, not an inline special case')
  assert.match(factory, /return <>\{plan\.fallback\}<\/>/u,
    'unknown factories render their fallback (never a fabricated occurrence)')
})
