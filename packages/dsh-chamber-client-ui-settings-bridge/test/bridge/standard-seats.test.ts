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
 * load-bearing + the merge-site scan that keeps the omit list disjoint from every real root
 * standard member. Negative control: adding a standard name (e.g. useDocumentPortal) to the
 * omit list, flattening the projection to a literal list, dropping the wholesale spread in
 * the bridge, or letting the merge-site scan surface shrink turns this file red.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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
    'renderFactorySlot', 'renderSlot', 'renderSlotChain', 'shortcutCatalog', 't', 'useFactorySlot', 'useStore', 'wide',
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

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

/** One root-standard merge site: the file that declares it and the members it adds. */
interface StandardMerge {
  path: string
  members: readonly string[]
}

/**
 * Read one interface body's member names: every `name:` / `name?:` field at the start of a line.
 * @param body - the interface body between its braces.
 * @returns the declared member names.
 */
function memberNames(body: string): string[] {
  return [...body.matchAll(/^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*:/gmu)].map(match => match[1] ?? '')
}

/**
 * Collect every `interface GlobalStandardProps` merge block: the vendor client sources plus
 * this repository's own packages. The scan is directory-driven, not a file list, so a plugin
 * upstream adding a root seat of its own enters the surface with no edit here. A merge is a
 * block opened at end of line: the declaration catalog's quoted mirror and the empty base
 * declaration are not merges.
 * @param roots - repository-relative directories to walk.
 * @returns the merge blocks found, with their declared member names.
 */
function collectStandardMerges(roots: readonly string[]): StandardMerge[] {
  const merges: StandardMerge[] = []
  const visit = (directory: string): void => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (['node_modules', '.git', 'lib', 'dist', 'test', 'tests'].includes(entry.name)) continue
      const path = `${directory}/${entry.name}`
      if (entry.isDirectory()) { visit(path); continue }
      if (!/\.tsx?$/u.test(entry.name) || /\.(?:test|spec)\./u.test(entry.name)) continue
      if (!path.includes('/src/client/')) continue
      const source = stripComments(readFileSync(path, 'utf8'))
      const opener = /interface GlobalStandardProps \{\s*$/gmu
      let match: RegExpExecArray | null
      while ((match = opener.exec(source)) !== null) {
        const start = match.index + match[0].length
        let depth = 1
        let index = start
        while (index < source.length && depth > 0) {
          if (source[index] === '{') depth += 1
          else if (source[index] === '}') depth -= 1
          index += 1
        }
        merges.push({ path, members: memberNames(source.slice(start, index - 1)) })
      }
    }
  }
  for (const root of roots) visit(`${repoRoot}${root}`)
  return merges
}

test('the omit list never collides with a real root standard member (merge-site scan)', () => {
  // The projection subtracts the shell's own names from the entry props. If a future root
  // seat is named like one of them, the projection silently drops it — the same class of
  // defect this file guards, one pin later. Scan every merge site instead of trusting the
  // list: vendor plugins (theme/media/portal/session/resource/remote-access …) and our own
  // root contributions (chamberFileApiBase).
  const merges = collectStandardMerges(['vendor/harness-checkout/packages', 'packages'])
  assert.ok(merges.length >= 12,
    `root standard merge sites dropped to ${merges.length}: the scan surface broke (api/extensions packages must be covered)`)
  const members = new Set<string>()
  for (const merge of merges) for (const member of merge.members) members.add(member)
  assert.ok(members.size >= 16,
    `root standard members dropped to ${members.size}: the member reader broke`)
  for (const probe of ['useDocumentPortal', 'useTheme', 'useMediaQuery', 'useRemoteAccess', 'chamberFileApiBase']) {
    assert.ok(members.has(probe), `the scan must cover the root standard member '${probe}'`)
  }
  const collisions = [...members].filter(member => SHELL_OWN_PROP_NAMES.includes(member))
  assert.deepEqual(collisions, [],
    'a root standard member shares a name with the shell omit list, so the projection would drop it: '
    + 'rename the shell-owned key (or re-derive the projection) before adding the seat')
})

test('identity stability of the published compartment rests on the vendor cache axes', () => {
  // The shell republishes only when the shallow comparison sees a moved value; that promise
  // holds only while the renderer materializes the kit (and binds each hook) once per
  // source/binding. Pin both cache axes, so a vendor change that starts minting fresh values
  // turns this lock red instead of silently republishing on every render.
  const bindings = codeOf('../../../../vendor/harness-checkout/packages/client/ui-renderer/src/client/bindings.tsx')
  assert.match(bindings, /const hookCache = new WeakMap<object, unknown>\(\)/u,
    'observableHook no longer caches per source: every render would mint a new seat identity')
  assert.match(bindings, /hookCache\.get\(source\)/u,
    'observableHook stopped reusing the cached hook for a source')
  assert.match(scopedSlots, /const rootStandardCache = new WeakMap<StandardSourceBinding, InjectedProps>\(\)/u,
    'standardProps no longer caches the root compartment per binding: kit identities would drift')
  assert.match(scopedSlots, /rootStandardCache\.get\(rootBinding\)/u,
    'standardProps stopped reading the per-binding root cache')
})
