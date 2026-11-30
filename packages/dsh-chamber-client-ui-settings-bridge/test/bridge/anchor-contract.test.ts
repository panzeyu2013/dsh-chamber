/**
 * ANCHOR CONTRACT LOCK — the bridge outlet must emit the anchor surface the vendor outlet
 * (`ui-renderer/src/client/scoped-slots.tsx`) emits for the kinds this bridge dispatches
 * (root-scope LIST / KEYED / SINGLE), because stylesheets and the isolation/portal machinery address
 * slots, rows and crash faces through `data-slot` / `data-slot-item` / `data-slot-error` /
 * `data-plugin`, and because the OUTLET/ROW/CRASH TAG follows the official span/div choice
 * for inline slots (`SlotSpec.inline`, or the parent's declared inline mode for an
 * undeclared child).
 *
 * The visible regression this pin prevents: `ui-settings-general` registers a
 * `notifications` group with no item registrant, and `GeneralSection.module.css` hides
 * an empty group through its two `:has(... [data-slot-item] ...)` rules (:43-46; on this
 * page's shape the nested-`[data-slot]` variant at :44 fires). While the bridge did not
 * render `data-slot-item`, both selectors could never match, so the source's「通用设置」
 * page showed a dead「通知」group (and the sibling row-divider rules lost their anchors too).
 *
 * This package deliberately has no React DOM renderer dependency (same discipline as
 * test/shell/settings-trigger-row.test.ts), so the contract is pinned as the repo's
 * source-lock idiom: comments are stripped (a docblock mention must not satisfy the
 * lock), `normalize` removes formatting, and the consuming vendor stylesheet/outlet are
 * read as the other side of the contract. Branch-level attribution is pinned by COUNT,
 * because the vendor outlet deliberately carries `data-plugin` on the keyed/fallback
 * paths and omits it on list-with-rows / dead-cell / undeclared anchors. Negative
 * control: deleting a list-row anchor, switching a rootModule source, dropping the inline
 * tag choice, hard-coding the crash-face tag, or changing ANCHOR_STYLE turns this file red.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8')
const codeOf = (relative: string): string => normalize(stripComments(read(relative)))

const bridge = codeOf('../../src/client/bridge-outlet.tsx')
const primitives = codeOf('../../src/client/bridge-primitives.ts')
const vendorOutlet = codeOf('../../../../vendor/harness-checkout/packages/client/ui-renderer/src/client/scoped-slots.tsx')
const styleScope = codeOf('../../../../vendor/harness-checkout/packages/client/ui-renderer/src/client/styles/style-scope.ts')
const portal = codeOf('../../../../vendor/harness-checkout/packages/client/ui-renderer/src/client/document-portal.tsx')
// CSS is not JS: read it unstripped — the attribute selectors are the consumer contract.
const generalCss = read('../../../../vendor/harness-checkout/packages/client/ui-settings-general/src/client/GeneralSection.module.css')

test('outlet anchor: dynamic span/div tag, [data-slot], branch-level data-plugin, layout-neutral style', () => {
  assert.match(
    bridge,
    /const Anchor: SlotAnchorTag = \(spec === undefined \? declaredInline === true : spec\.inline === true\) \? 'span' : 'div'/u,
    'the outlet tag mirrors the official spec.inline / declaredInline choice',
  )
  assert.match(bridge, /<Anchor data-plugin=\{rootModule\} data-slot=\{slotKey\} style=\{ANCHOR_STYLE\}>/u,
    'the outlet must carry [data-slot] AND the dispatch root module together (upstream outlet())')
  assert.match(primitives, /const ANCHOR_STYLE = \{ display: 'contents' \} as const/u,
    'the anchor stays out of layout (display:contents)')
  assert.match(primitives, /export type SlotAnchorTag = 'div' \| 'span'/u,
    'the anchor tag union is the shared span/div vocabulary')
  // Upstream outlet() rootModule: keyed winner = winning entry; both fallback paths =
  // declaring module; list-with-rows / dead cell / undeclared = NO root module.
  assert.equal((bridge.match(/rootModule: undefined/gu) ?? []).length, 4,
    'undeclared slot + keyed/single dead cells + list-with-rows omit data-plugin (upstream parity)')
  assert.equal((bridge.match(/rootModule: moduleName/gu) ?? []).length, 3,
    'keyed/single/list fallbacks carry the declaring module')
  assert.equal((bridge.match(/rootModule: cell\.entry\.module \?\? ''/gu) ?? []).length, 1,
    'the keyed winner carries ITS entry module, never the declaring/fallback module')
  assert.equal((bridge.match(/rootModule: entry\.module \?\? ''/gu) ?? []).length, 1,
    'the single winner carries its entry module (upstream single branch)')
  assert.match(bridge, /return \{ content: null, rootModule: undefined \}/u,
    'undeclared slots keep the [data-slot] anchor but omit data-plugin')
  assert.match(bridge, /moduleName = ''/u, 'a non-Loader render site (chamber shell) passes no module')
  assert.match(bridge, /moduleName=\{entry\.module \?\? ''\}/u,
    'boundRenderSlot hands the declaring ledger module to the child outlet')
})

test('inline slots: the declared inline mode reaches the child outlet and every anchor tag', () => {
  assert.match(bridge, /declaredInline=\{declared\.inline === true\}/u,
    'boundRenderSlot forwards the undeclared-child declared inline mode')
  assert.match(bridge, /declaredInline\?: boolean/u,
    'BridgeOutlet models the official declaredInline prop')
  assert.match(bridge, /const Anchor = anchor/u,
    'the dispatch helper renders every row/crash face with the same span/div tag')
  assert.ok(bridge.includes('<Anchor data-plugin="" data-slot-error={slotKey} />'),
    'the dead cell crash face uses the slot tag, not a hard-coded div')
})

test('list rows: every WINNING row is a [data-slot-item] anchor with its registering module', () => {
  const rowStart = bridge.indexOf('row.entry !== undefined')
  assert.ok(rowStart >= 0, 'the list-row dispatch branch must be present')
  const rowSite = bridge.slice(rowStart, rowStart + 800)
  assert.ok(rowSite.includes("data-plugin={row.entry.module ?? ''}"),
    'the row anchor carries the registering module as data-plugin')
  assert.ok(rowSite.includes('data-slot-item=""'),
    'the row anchor is the official [data-slot-item] item anchor')
  assert.ok(rowSite.includes('style={ANCHOR_STYLE}'),
    'the row anchor is layout-neutral (display:contents), like the official item anchor')
  assert.ok(rowSite.includes('<Anchor key={`e${entryKeyOf(row.entry)}`}'),
    'the winning row itself is the span/div item anchor, not a hard-coded div')
  assert.ok(rowSite.includes('<BridgeEntryBoundary slotKey={slotKey} anchor={anchor}>'),
    'the boundary wraps the ENTRY inside the row anchor and inherits the slot tag')
  assert.equal((bridge.match(/data-slot-item=""/gu) ?? []).length, 1,
    'exactly one item-anchor site (list winners; keyed/single have no per-item anchor upstream)')
  assert.ok(bridge.includes('data-plugin="" data-slot-error={slotKey}'),
    'dry cells keep the addressable crash anchor (occupied cell, no winner)')
})

test('per-entry isolation: the boundary child is a COMPONENT, never an eager render', () => {
  // React boundaries only catch descendant renders: an eager renderEntry(...) child
  // expression throws in the outlet's own render and escapes to the panel-wide containment
  // (one bad entry would replace the whole settings panel). The body must stay a component.
  assert.equal((bridge.match(/function BridgeEntryBody\(/gu) ?? []).length, 1,
    'the entry body is its own component (the boundary can catch its render)')
  assert.equal((bridge.match(/\{renderEntry\(/gu) ?? []).length, 1,
    'renderEntry is invoked only inside the body component, never at an outlet render site')
  assert.equal((bridge.match(/function renderEntry\(/gu) ?? []).length, 1,
    'renderEntry stays the one body renderer (no second inlet)')
  assert.equal((bridge.match(/<BridgeEntryBody /gu) ?? []).length, 3,
    'every per-entry boundary (keyed / single winner + list winning rows) renders the body component')
  assert.doesNotMatch(bridge, /<BridgeEntryBoundary[^>]*>\s*\{renderEntry\(/u,
    'no boundary may take an eagerly evaluated renderEntry(...) child')
})

test('every per-entry boundary inherits the outlet anchor tag, crash faces included', () => {
  assert.equal((bridge.match(/anchor=\{anchor\}/gu) ?? []).length, 3,
    'the keyed/single winner boundaries and the list row boundary all carry the span/div tag')
  assert.match(bridge, /anchor\?: SlotAnchorTag/u, 'the boundary models the upstream anchor prop')
  assert.match(bridge, /const Anchor = this\.props\.anchor \?\? 'div'/u,
    'a crashed entry renders its crash face with the slot tag, never a hard-coded div (upstream SlotErrorBoundary anchor)')
})

test('dry cells and crash faces: [data-plugin=""][data-slot-error] (four sites)', () => {
  assert.equal((bridge.match(/data-plugin=""/gu) ?? []).length, 4,
    'keyed dead cell + single dead cell + list dry cell + the entry boundary crash face')
  assert.equal((bridge.match(/data-plugin="" data-slot-error=\{/gu) ?? []).length, 4,
    'each data-plugin="" crash anchor also names its slot key in data-slot-error')
})

test('the consuming vendor seams: empty-group hiding + row dividers address [data-slot-item]', () => {
  // Pin the consumer too: an upstream anchor rename (or a bridge anchor removal) is
  // then caught as a contract break instead of silently reappearing as an empty group.
  assert.match(generalCss,
    /\.group:has\(\.card > \[data-slot='settings\.general\.group'\] > \[data-slot-item\]:empty\)/u,
    'upstream hides an empty settings group through the [data-slot-item] anchor')
  assert.match(generalCss,
    /\[data-slot='settings\.general\.group'\] > \[data-slot-item\] > \[data-slot\]:only-child:empty/u,
    'upstream also hides the "item slot wrapper is the only child and empty" shape (the rule this page fires)')
  assert.match(generalCss,
    /\[data-slot='settings\.general\.group'\] > \[data-slot-item\] > \[data-slot\] > \[data-slot-item\] > :last-child/u,
    'the row-divider rules address the same item anchors')
})

test('the vendor outlet emits the same anchors the bridge mirrors', () => {
  assert.match(vendorOutlet, /data-plugin=\{item\.entry\.module \?\? ''\} data-slot-item="" style=\{ANCHOR_STYLE\}/u,
    'vendor list rows: data-slot-item + entry module + display:contents')
  assert.match(vendorOutlet, /data-plugin=\{rootModule\} data-slot=\{slotKey\}/u,
    'vendor outlet: data-plugin + data-slot on the same wrapper')
  assert.match(vendorOutlet, /data-plugin="" data-slot-error=\{this\.props\.slotKey\}/u,
    'vendor crash face: empty data-plugin + slot error anchor')
  assert.match(vendorOutlet, /spec\.inline === true \? 'span' : 'div'/u,
    'vendor outlet picks the span anchor for inline slots')
})

test('the data-plugin consumers the attribution exists for stay on the anchor', () => {
  // style-scope wraps a plugin stylesheet in `@scope ([data-plugin=<module>])`; the
  // document portal attributes a layer to the closest [data-plugin] ancestor.
  assert.ok(styleScope.includes('const own = `[data-plugin=${cssString(owner)}]`'),
    'isolation scoping wraps a plugin stylesheet in a [data-plugin] scope root')
  assert.ok(styleScope.includes('@scope (${own}) to ([data-plugin]:not(${own}))'),
    'the scoped stylesheet is limited by [data-plugin] attribution')
  assert.match(portal, /closest\('\[data-plugin\]'\)/u, 'document-portal attribution keys on [data-plugin]')
})

test('dispatched kinds: root-scope LIST / KEYED / SINGLE (single keeps the outlet anchor surface)', () => {
  // Single child slots are legitimate root-scope declarations (e.g. an onboarding step's
  // sign-in dialog); they render the one winning entry inside the same outlet anchor, with
  // no per-item anchor (upstream single has none) and the same crash face for an occupied
  // cell without a winner.
  assert.match(bridge, /spec\.kind === 'single'/u, 'the single branch exists')
  assert.match(bridge, /spec\.kind !== 'list' && spec\.kind !== 'keyed' && spec\.kind !== 'single'/u,
    'the accepted-kind guard names the three dispatched kinds')
  assert.ok(bridge.includes('slots.entriesOfSlot(slotKey)[0]'),
    'single dispatches the one shadowing winner like upstream')
  assert.equal((bridge.match(/data-slot-item=""/gu) ?? []).length, 1,
    'only list rows carry the item anchor; single/keyed do not (upstream parity)')
})

test('scope of the mirror: unsupported upstream anchor families stay absent by design', () => {
  // The bridge dispatches root-scope LIST/KEYED/SINGLE only; hoc/chain/children anchors
  // belong to kinds it never renders. A new kind must extend the anchors AND this lock.
  assert.doesNotMatch(bridge, /data-slot-children/u)
  assert.doesNotMatch(bridge, /data-slot-factory/u)
})
