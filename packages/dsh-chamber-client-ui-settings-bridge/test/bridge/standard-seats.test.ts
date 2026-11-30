/**
 * STANDARD-SEAT COMPLETENESS LOCK — the settings shell must republish the source ctx's
 * COMPLETE root standard compartment, not a hand-picked subset.
 *
 * Background: the shell is itself the source ctx's `sidebar.settings` ENTRY, so the vendor
 * renderer already hands it every root `provideRoot` contribution of that ctx (props spread
 * verbatim — `useDocumentPortal` / `useDocumentViewport` / `useMobile` / `useContextMenu` …;
 * hooks bound as `use<Name>`). The bridge re-renders that source's entries with this
 * compartment, so a hand-picked list silently dropped official seats: the bridged official
 * plugins page calls `props.useDocumentPortal()` unconditionally and threw on first render
 * (the whole「插件管理」section became a crash face). The projection forwards every prop
 * except the framework-owned/non-standard names the shell's own registration adds, so a
 * future root contribution rides through with no list edit.
 *
 * Pure truth table + source wiring lock + the vendor consumers that make the compartment
 * load-bearing. Negative control: adding a standard name (e.g. useDocumentPortal) to the
 * omit list, flattening the projection to a literal list, or dropping the wholesale spread
 * in the bridge turns this file red.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { SHELL_OWN_PROP_NAMES, rootStandardSeats, sameStandardSeats } from '../../src/client/standard-seats.ts'

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8')
const codeOf = (relative: string): string => normalize(stripComments(read(relative)))

const shell = codeOf('../../src/client/SettingsShell.tsx')
const face = codeOf('../../src/client/settings-source-face.ts')
const bridge = codeOf('../../src/client/bridge-outlet.tsx')
const standardSeats = codeOf('../../src/client/standard-seats.ts')
const pluginsPage = codeOf('../../../../vendor/harness-checkout/packages/client/ui-plugin-manager/src/client/PluginManagerPage.tsx')
const scopedSlots = codeOf('../../../../vendor/harness-checkout/packages/client/ui-renderer/src/client/scoped-slots.tsx')
const renderer = codeOf('../../../../vendor/harness-checkout/packages/client/ui-renderer/src/client/renderer.ts')
const sidebarSlots = codeOf('../../../../vendor/harness-checkout/packages/client/ui-sidebar/src/client/contract/slots.ts')
const sidebarRoot = codeOf('../../../../vendor/harness-checkout/packages/client/ui-sidebar/src/client/SidebarRoot.tsx')

const SHARED_PROPS = {
  // official root contributions (the ones a subset dropped)
  useDocumentPortal: () => {},
  useDocumentViewport: () => {},
  useMobile: () => {},
  useContextMenu: () => {},
  useTheme: () => {},
  useSessionStatus: () => {},
  useSessionAccess: () => {},
  chamberFileApiBase: '/api/i/local',
  // the shell's own registration / owner / capability names
  t: () => {},
  connectionsT: () => {},
  chamberInstanceId: 'local',
  navigation: {},
  wide: true,
  renderSlot: () => {},
  renderSlotChain: () => {},
  renderFactorySlot: () => {},
  SessionProvider: () => {},
  useStore: () => {},
  actions: {},
  useFactorySlot: () => {},
} as const

test('the projection forwards every root standard member and drops only the shell-owned names', () => {
  const projected = rootStandardSeats(SHARED_PROPS as unknown as Record<string, unknown>)
  assert.deepEqual(Object.keys(projected).sort(), [
    'chamberFileApiBase', 'useContextMenu', 'useDocumentPortal',
    'useDocumentViewport', 'useMobile', 'useSessionAccess', 'useSessionStatus', 'useTheme',
  ], 'the complete standard compartment survives; no framework name leaks in')
  assert.deepEqual(projected, {
    useDocumentPortal: SHARED_PROPS.useDocumentPortal,
    useDocumentViewport: SHARED_PROPS.useDocumentViewport,
    useMobile: SHARED_PROPS.useMobile,
    useContextMenu: SHARED_PROPS.useContextMenu,
    useTheme: SHARED_PROPS.useTheme,
    useSessionStatus: SHARED_PROPS.useSessionStatus,
    useSessionAccess: SHARED_PROPS.useSessionAccess,
    chamberFileApiBase: SHARED_PROPS.chamberFileApiBase,
  }, 'values are untouched (one projection, no rebinding)')
  for (const own of ['t', 'connectionsT', 'chamberInstanceId', 'navigation', 'wide',
    'renderSlot', 'renderSlotChain', 'renderFactorySlot', 'SessionProvider', 'useStore', 'actions', 'useFactorySlot']) {
    assert.ok(!(own in projected), `shell-owned prop '${own}' must not be republished as a standard seat`)
  }
})

test('the omit list names exactly the shell-owned layer (registration + owner + capabilities)', () => {
  assert.deepEqual([...SHELL_OWN_PROP_NAMES].sort(), [
    'SessionProvider', 'actions', 'chamberInstanceId', 'connectionsT', 'navigation',
    'renderFactorySlot', 'renderSlot', 'renderSlotChain', 't', 'useFactorySlot', 'useStore', 'wide',
  ])
})

test('sameStandardSeats: identity-stable publication without content churn', () => {
  const a = { useSessions: SHARED_PROPS.useTheme, wide: true }
  const b = { wide: true, useSessions: SHARED_PROPS.useTheme }
  assert.equal(sameStandardSeats(a, b), true, 'key order is irrelevant; values decide')
  assert.equal(sameStandardSeats(a, { useSessions: SHARED_PROPS.useTheme }), false, 'a dropped seat is a change')
  assert.equal(sameStandardSeats(a, { useSessions: () => {}, wide: true }), false, 'a swapped seat identity is a change')
  assert.equal(sameStandardSeats({}, {}), true, 'two empty projections are equal')
})

test('wiring: the shell publishes the projected compartment wholesale (no hand-picked list)', () => {
  assert.match(shell, /const shellProps = props as unknown as Record<string, unknown>/u)
  assert.match(shell, /const projectedStandard = rootStandardSeats\(shellProps\)/u)
  assert.match(shell, /if \(!sameStandardSeats\(standardCache\.current\.seats, projectedStandard\)\)/u)
  assert.match(shell, /return publishSettingsSourceSeats\(chamberInstanceId, ownSeats\)/u)
  assert.doesNotMatch(shell, /const useSessions = props\.useSessions/u,
    'the hand-picked seat list must not come back')
  assert.match(face, /standard: Record<string, unknown>/u,
    'the face compartment is the complete standard kit, not a named subset')
  assert.match(bridge, /return \{ \.\.\.\(standard\?\.standard \?\? \{\}\) \}/u,
    'the bridge kit spreads the whole compartment, names untouched')
  assert.match(standardSeats, /export function rootStandardSeats\(/u)
})

test('the omit list stays coupled to the shell registration (new injected/owner names cannot leak)', () => {
  // SHELL_OWN_PROP_NAMES is the one hand-maintained list in this contract. Couple it to the
  // shell's actual registration: every key its inject face adds and its owner share must be
  // omitted, otherwise a future injected member would be republished as a root standard seat.
  const index = codeOf('../../src/client/index.ts')
  const match = /const injected = \(\): SettingsShellInjected => \(\{([^}]*)\}\)/u.exec(index)
  assert.ok(match !== null, 'the shell registration inject face must be present')
  const injectedKeys = (match[1] ?? '').split(',').map(key => key.trim()).filter(key => key !== '')
  assert.ok(injectedKeys.length >= 4, 'the inject face keeps its registered members')
  for (const key of injectedKeys) {
    assert.ok(SHELL_OWN_PROP_NAMES.includes(key),
      `inject-face member '${key}' must be in the standard-seat omit list`)
  }
  assert.ok(SHELL_OWN_PROP_NAMES.includes('wide'),
    "the sidebar.settings owner share ({ wide }) is not a root standard seat")
})

test('the vendor sidebar.settings seam stays a single slot with the {wide} owner share and no inject', () => {
  // The omit list's 'wide' entry is derived from this owner share; if upstream adds an owner
  // prop or a slot-level inject face, the projection contract must be re-derived first.
  assert.match(sidebarSlots, /'sidebar\.settings': \{ kind: 'single'; scope: 'root'; owner: SidebarSettingsOwnerProps \}/u,
    'the shell occupies a single root slot with a typed owner share')
  assert.match(sidebarSlots, /interface SidebarSettingsOwnerProps \{ wide: boolean \}/u,
    'the owner share is exactly { wide } (no extra owner facts to omit)')
  assert.ok(sidebarRoot.includes("renderSlot('sidebar.settings', { wide })"),
    'the sidebar passes the {wide} owner share and nothing else')
})

test('the vendor consumers that make the compartment load-bearing stay reachable', () => {
  assert.match(pluginsPage, /const Portal = props\.useDocumentPortal\(\)/u,
    'the bridged official plugins page calls useDocumentPortal unconditionally (the seat that was missing)')
  assert.match(renderer, /useDocumentPortal/u, 'the vendor renderer provides the document portal root props')
  assert.match(renderer, /useDocumentViewport/u, 'the vendor renderer provides the document viewport root prop')
  assert.match(scopedSlots, /const kit: InjectedProps = \{ \.\.\.standard, renderFactorySlot: boundRenderFactorySlot\(entry\) \}/u,
    'upstream spreads the standard compartment into every entry kit — the bridge mirrors that shape')
})
