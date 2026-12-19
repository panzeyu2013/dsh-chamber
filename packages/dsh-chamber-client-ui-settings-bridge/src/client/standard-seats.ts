/**
 * Root standard-seat projection for the settings shell (pure — node:test-runnable).
 *
 * The shell is itself the source ctx's `sidebar.settings` ENTRY, so the vendor renderer
 * already hands it the COMPLETE materialized root standard compartment of that ctx: every
 * plugin's `provideRoot` contribution (props spread verbatim — e.g. `useDocumentPortal`,
 * `useDocumentViewport`, `useContextMenu`, `useMobile` — and hooks already bound as
 * `use<Name>`, e.g. `useSessions`, `useTheme`, `useSessionAccess`). Republishing a hand-picked
 * subset dropped the rest and made official consumers throw (`props.useDocumentPortal()`
 * in the bridged plugins page). This projection forwards a shell prop EXCEPT the
 * framework-owned/non-standard names the shell's own registration adds, so any future root
 * contribution rides through with no list edit here.
 */

/**
 * Names the shell's own registration/owner/capability layer adds to its props; they are NOT
 * root standard seats and must not be republished as such.
 * - registered inject face (`index.ts` `injected()`): t / connectionsT / chamberInstanceId /
 *   navigation;
 * - `sidebar.settings` owner share: wide;
 * - renderer-created capability seats the bridge builds itself: renderSlot /
 *   renderSlotChain / renderFactorySlot / SessionProvider / useStore / actions /
 *   useFactorySlot. `renderFactorySlot` in particular MUST be rebuilt, never forwarded:
 *   the vendor seat is bound to the RENDERING tree's host (`FactoryOutlet` reads
 *   `useHost()`), so the shell's own seat would resolve the HOSTING source's factories
 *   when the panel shows a switched source.
 */
export const SHELL_OWN_PROP_NAMES: readonly string[] = [
  't',
  'connectionsT',
  'chamberInstanceId',
  'navigation',
  'shortcutCatalog',
  'wide',
  'renderSlot',
  'renderSlotChain',
  'renderFactorySlot',
  'SessionProvider',
  'useStore',
  'actions',
  'useFactorySlot',
]

const SHELL_OWN_PROP_SET = new Set(SHELL_OWN_PROP_NAMES)

/**
 * Project a shell entry's props back onto the source ctx's root standard compartment.
 * @param props - the shell entry's full props share.
 * @returns every non-framework member, values untouched.
 */
export function rootStandardSeats(props: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const seats: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(props)) {
    if (!SHELL_OWN_PROP_SET.has(name)) seats[name] = value
  }
  return seats
}

/**
 * Shallow value equality of two seat projections: seat publication must keep one object
 * identity across ordinary re-renders (the face registry republishes on identity change and
 * a fresh object every render would churn every settings-panel reader).
 * @param a - one projection.
 * @param b - the other projection.
 * @returns whether both carry the same names with identical values.
 */
export function sameStandardSeats(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every(key => Object.hasOwn(b, key) && Object.is(a[key], b[key]))
}
