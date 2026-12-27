/** Source locks for the P1-4 shortcut bridge wiring and the capsule focus token. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { decidePageShortcut } from '../../src/client/sidebar-shortcut-decision.ts'

const read = (rel: string): string =>
  stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))

const HEADER = read('../../src/client/ServerSectionHeader.tsx')
const ROOT = read('../../src/client/SidebarRoot.tsx')
const SEARCH = read('../../src/client/ServerSectionSearch.tsx')
const STATE = read('../../../dsh-chamber-client-core/src/search-state.ts')
const BRIDGE = read('../../src/client/shortcut-bridge.ts')
const CONSUMER = read('../../src/client/use-sidebar-shortcut-requests.ts')
const DECISION = read('../../src/client/sidebar-shortcut-decision.ts')
const CONTRACT = read('../../src/client/contract/slots.ts')
const INDEX = read('../../src/client/index.ts')

test('header hides each keycap/aria unless its bridge is ready and this header owns the source', () => {
  assert.match(HEADER, /const shortcutWiredHere = server\.id === chamberInstanceId/u)
  assert.match(HEADER, /shortcutAddWired && shortcutWiredHere \? addWorkspaceShortcut\?\.keys : undefined/u)
  assert.match(HEADER, /shortcutAddWired && shortcutWiredHere \? addWorkspaceShortcut\?\.aria : undefined/u)
  assert.match(HEADER, /shortcutSearchWired && shortcutWiredHere \? searchShortcut\?\.keys : undefined/u)
  assert.match(HEADER, /shortcutSearchWired && shortcutWiredHere \? searchShortcut\?\.aria : undefined/u)
  assert.match(HEADER, /if \(sourceFolded\) toggleSourceFold\(server\.id\)/u)
})

test('SidebarRoot uses a stable fallback snapshot and consumes the page bus', () => {
  assert.match(ROOT, /NO_SHORTCUT_READY/u)
  assert.match(ROOT, /useSyncExternalStore/u)
  assert.match(ROOT, /useSidebarShortcutRequests\(/u)
  assert.match(ROOT, /shortcutSearchWired,/u)
  assert.match(ROOT, /shortcutAddWired,/u)
})

test('capsule consumes a one-shot shared focus request and acknowledges it', () => {
  assert.match(SEARCH, /focusRequestAcknowledged/u)
  assert.match(SEARCH, /acknowledgeSearchFocus\(server\.id, focusRequest\)/u)
  assert.match(SEARCH, /const painted = useSidebarPainted\(\)\n/u)
  assert.match(SEARCH, /const ownsSource = server\.id === chamberInstanceId\n/u)
  assert.match(SEARCH, /if \(!painted \|\| !ownsSource \|\| search === undefined \|\| focusRequest <= focusAcknowledged\) return\n/u)
  assert.match(SEARCH, /focusRequest <= focusAcknowledged/u)
  assert.match(SEARCH, /input\.focus\(\)/u)
  assert.match(STATE, /focusRequest\?: number/u)
  assert.match(STATE, /focusRequestAcknowledged\?: number/u)
  // Monotonic focus and duplicate acknowledgements run against the store in search-state.test.ts.
})

test('bridge reads the winner inject face and acks add; contract exposes optional ready', () => {
  assert.match(BRIDGE, /entriesOfSlot\('sidebar\.workspaces'\)\[0\]/u)
  assert.match(BRIDGE, /closeAddWorkspace/u)
  assert.match(BRIDGE, /lastAdd = closeFailed && initial\.addRequested/u)
  assert.match(BRIDGE, /lastAdd = !closed/u)
  assert.match(CONTRACT, /shortcutBridge\?: HostObservable<ShortcutBridgeReady>/u)
})

test('index creates the bridge before inject, starts it in an effect, and publishes ready', () => {
  assert.match(INDEX, /createShortcutBridge\(/u)
  assert.match(INDEX, /readShortcutFace\(ctx\.slots/u)
  assert.match(INDEX, /publishShortcutRequest/u)
  assert.match(INDEX, /shortcutBridge: shortcutBridge\.ready/u)
  assert.match(INDEX, /const stop = shortcutBridge\.start\(\)/u)
})

test('the consumer fails closed outside the painted shell and gates each wired kind', () => {
  assert.match(DECISION, /input\.paintedSource !== input\.instanceId/u)
  assert.match(DECISION, /input\.kind === 'search' && !input\.searchWired/u)
  assert.match(DECISION, /input\.kind === 'add' && !input\.addWired/u)
  assert.match(DECISION, /!input\.connected/u)
  assert.match(DECISION, /input\.aggregateError && !input\.searchExpanded/u)
  assert.match(DECISION, /shouldHandleShortcut\(input\.stamp, input\.kind, input\.now\)/u)
  assert.match(CONSUMER, /decidePageShortcut\(\{/u)
  assert.match(CONSUMER, /current\.collapsed\) current\.toggleSidebar\(\)/u)
  assert.match(CONSUMER, /expandSourceFold\(id\)/u)
  assert.match(CONSUMER, /expandSearch\(id, \{ focus: true \}\)/u)
  const stamp = CONSUMER.indexOf('last.current = { sourceId: id, kind: action')
  const action = CONSUMER.indexOf('if (action === null) return')
  assert.ok(stamp > action, 'only a request that reaches an action consumes the coalesce stamp')
})

test('decidePageShortcut truth table: painted, wired, live, aggregate and coalesce gates', () => {
  const base = {
    kind: 'search' as const, paintedSource: 'a', instanceId: 'a', searchWired: true, addWired: true,
    connected: true, aggregateError: false, searchExpanded: false,
    stamp: { kind: '' as const, at: 0 }, now: 1_000,
  }
  assert.equal(decidePageShortcut(base), 'search')
  assert.equal(decidePageShortcut({ ...base, paintedSource: 'b' }), null)
  assert.equal(decidePageShortcut({ ...base, instanceId: undefined }), null)
  assert.equal(decidePageShortcut({ ...base, searchWired: false }), null)
  assert.equal(decidePageShortcut({ ...base, kind: 'add', addWired: false }), null)
  assert.equal(decidePageShortcut({ ...base, connected: false }), null)
  assert.equal(decidePageShortcut({ ...base, aggregateError: true }), null)
  assert.equal(decidePageShortcut({ ...base, aggregateError: true, searchExpanded: true }), 'search')
  assert.equal(decidePageShortcut({ ...base, aggregateError: true, searchExpanded: true, kind: 'add' }), 'add')
  assert.equal(decidePageShortcut({ ...base, stamp: { kind: 'search', at: 950 }, now: 1_000 }), null)
  assert.equal(decidePageShortcut({ ...base, stamp: { kind: 'search', at: 950 }, now: 1_071 }), 'search')
  assert.equal(decidePageShortcut({ ...base, stamp: { kind: 'add', at: 950 }, now: 1_000 }), 'search')
})
