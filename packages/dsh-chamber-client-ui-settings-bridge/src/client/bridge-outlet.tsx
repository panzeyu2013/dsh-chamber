/**
 * Bridge outlet: a minimal re-implementation of the official slot render pipeline
 * (scoped-slots.tsx) covering exactly the root-scope LIST, KEYED and SINGLE slots the
 * settings surface declares. The ledger is the SELECTED source's own boot-ctx registry, so the
 * bridge renders entries itself with that source's own renderer-bound seats: same kit
 * synthesis, inject normalization, ledger-version subscription and cell dispatch. Other
 * scope kinds render nothing. A child slot an entry never declared, or a child capability
 * the bridge cannot dispatch (chain / session scope), throws BridgeOwnershipError — the
 * official SlotOwnershipError class, contained by the per-entry crash face like upstream.
 * Only a miswired shell surface (an entry's locale namespace with no installed face) throws
 * BridgeAssemblyError, which rethrows; the top-level `containAll` boundary keeps even that
 * inside the chamber-owned shell.
 */
import { Component, useMemo, useSyncExternalStore, type FC, type ReactNode } from 'react'
// The official observableHook, not a second copy: bindings.tsx creates three React
// contexts at module load (host / root binding / scope binding), an edge inside the one
// renderer build graph the bridge already shares. The bridge imports ONLY this module —
// the sibling `bind` module is the VENDOR's own edge, with no ambient declaration here.
import { observableHook } from '@deepseek-ai/dsh-client-ui-renderer/src/client/bindings.tsx'
import type {
  HostObservable,
  LocaleFace,
  RenderOpts,
  StoredEntry,
  StoreInstanceLike,
  Translate,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import { dispatchKeyedCell, dispatchListCells } from './cell-dispatch.ts'
import { ANCHOR_STYLE, BridgeAssemblyError, BridgeOwnershipError, type SlotAnchorTag } from './bridge-primitives.ts'
import { createFactorySeat, type BridgeRenderFactorySlot } from './bridge-factory.tsx'
import { SETTINGS_SECTION_SLOT } from './factory-seat.ts'
import type { SettingsSlotSpec, SettingsSourceSeats, SettingsSourceSlots } from './settings-source-face.ts'

/**
 * The ledger read face the outlet drives. Structural on purpose: the public read API of
 * a SlotRegistry (entries / entriesOfSlot / getVersion / subscribe / spec /
 * onEntryError), so the outlet can render ANY source's registry.
 */
export type BridgeLedger = SettingsSourceSlots

/** Type-erased component props share (mirror of the official render boundary). */
type InjectedProps = Record<string, unknown>

/**
 * The COMPLETE root standard kit one source's entries are rendered with — the same
 * compartment the instance's own renderer spreads into every entry of that ctx
 * (settings-source-face.ts). Absent members stay absent: the panel never invents a
 * substitute observable, and nothing here is a hand-picked name list (a subset would
 * silently drop official seats such as `useDocumentPortal` / `useTheme`).
 */
export type BridgeStandardSeats = SettingsSourceSeats

/** Materialize the standard compartment into the props share a section component reads. */
function seatProps(standard: BridgeStandardSeats | undefined): InjectedProps {
  return { ...(standard?.standard ?? {}) }
}

const noopSubscribe = (): (() => void) => () => {}

/** Store-instance cache, root scope: one instance per registered handle. */
const storeInstances = new WeakMap<StoredEntry, StoreInstanceLike>()

function storeOf(entry: StoredEntry): StoreInstanceLike | undefined {
  if (entry.store === undefined) return undefined
  let instance = storeInstances.get(entry)
  if (instance === undefined) {
    instance = entry.store.create()
    storeInstances.set(entry, instance)
  }
  return instance
}

/** t-seat cache per (face, namespace, revision): locale switches mint fresh references. */
const localeSeatCache = new WeakMap<LocaleFace, Map<string, { revision: number; t: Translate }>>()

function localeSeat(face: LocaleFace, ns: string): Translate {
  let perNs = localeSeatCache.get(face)
  if (perNs === undefined) {
    perNs = new Map()
    localeSeatCache.set(face, perNs)
  }
  const revision = face.getSnapshot().revision
  const cached = perNs.get(ns)
  if (cached !== undefined && cached.revision === revision) return cached.t
  const bound = face.bind(ns)
  const t: Translate = (key, params) => bound(key, params)
  perNs.set(ns, { revision, t })
  return t
}

/** Per-face subscription closures (cached by face identity — no churn per render). */
const localeSubscriptionCache = new WeakMap<
  LocaleFace,
  {
    subscribe: (fn: () => void) => () => void
    getRevision: () => number
  }
>()

function localeSubscription(face: LocaleFace): {
  subscribe: (fn: () => void) => () => void
  getRevision: () => number
} {
  let cached = localeSubscriptionCache.get(face)
  if (cached === undefined) {
    cached = {
      subscribe: fn => face.subscribe(fn),
      getRevision: () => face.getSnapshot().revision,
    }
    localeSubscriptionCache.set(face, cached)
  }
  return cached
}

/** Subscribe an outlet to the locale face revision (0 while none is installed). */
export function useLocaleRevision(face: LocaleFace | undefined): number {
  const subscription = face !== undefined ? localeSubscription(face) : undefined
  return useSyncExternalStore(subscription?.subscribe ?? noopSubscribe, subscription?.getRevision ?? (() => 0))
}

/** Normalize an entry-owned inject face: `hooks` sources become `use<Name>` selector hooks. */
function bindInjectHooks(face: InjectedProps): InjectedProps {
  const sources = face['hooks']
  if (sources === undefined) return face
  const { hooks: _hooks, ...rest } = face
  const bound: InjectedProps = rest
  for (const [name, source] of Object.entries(sources as Record<string, HostObservable<unknown>>)) {
    const hookName = `use${name[0]?.toUpperCase() ?? ''}${name.slice(1)}`
    bound[hookName] = observableHook(source)
  }
  return bound
}

/** Run one root-scope entry's inject factory with the baked store actions. */
function runInject(entry: StoredEntry, actions: object | undefined): InjectedProps {
  const inject = entry.inject
  if (inject === undefined) return {}
  const face = (inject as (...args: unknown[]) => InjectedProps)(actions)
  return bindInjectHooks(face)
}

/** Per-entry inject cache (identity-stable per registration, mirrors the official cache axis). */
const rootInjectCache = new WeakMap<StoredEntry, InjectedProps>()

function cachedRootInject(entry: StoredEntry, actions: object | undefined): InjectedProps {
  let props = rootInjectCache.get(entry)
  if (props === undefined) {
    props = runInject(entry, actions)
    rootInjectCache.set(entry, props)
  }
  return props
}

/** renderSlot binding for an entry's declared children (authorization checks, then an outlet). */
function boundRenderSlot(
  slots: BridgeLedger,
  locale: LocaleFace | undefined,
  standard: BridgeStandardSeats | undefined,
  entry: StoredEntry,
): (key: string, owner: object, opts?: RenderOpts) => ReactNode {
  return (key, owner, opts) => {
    const declared = entry.children?.[key]
    // Ownership, not assembly (mirror of the official SlotOwnershipError): misuse of the
    // declared child surface is contained by the per-entry crash face, so a foreign entry's
    // slip never blanks the settings panel.
    if (declared === undefined) {
      throw new BridgeOwnershipError(`bridge: slot '${key}' is not declared by this entry's children`)
    }
    if (declared.kind !== 'list' && declared.kind !== 'keyed' && declared.kind !== 'single') {
      throw new BridgeOwnershipError(
        `bridge: slot '${key}' is declared '${declared.kind}', not 'list', 'keyed' or 'single' — unsupported by the bridge outlet`,
      )
    }
    if (declared.scope !== 'root') {
      throw new BridgeOwnershipError(
        `bridge: slot '${key}' is declared scope '${declared.scope}', not 'root' — the bridge outlet renders root-scope settings slots only`,
      )
    }
    return (
      <BridgeOutlet
        slots={slots}
        locale={locale}
        standard={standard}
        slotKey={key}
        ownerProps={owner}
        opts={opts}
        moduleName={entry.module ?? ''}
        declaredInline={declared.inline === true}
      />
    )
  }
}

/**
 * The entry-kit factory seat (mirror of the official `renderFactorySlot` capability):
 * the bridge renders the settings-page Factory and delegates the workspace picker to its source — see `factory-seat.ts` for why
 * arbitrary Factory definitions are not resolvable from the published ledger face.
 *
 * Cached per (entry, ledger, locale, standard): a panel re-render with the same inputs
 * keeps one seat identity (memoized foreign children do not see a new prop) while a
 * source/face switch mints a fresh seat.
 */
interface EntryFactorySeat {
  slots: BridgeLedger
  locale: LocaleFace | undefined
  standard: BridgeStandardSeats | undefined
  seat: BridgeRenderFactorySlot
}
const factorySeats = new WeakMap<StoredEntry, EntryFactorySeat>()

function factorySeatOf(
  slots: BridgeLedger,
  locale: LocaleFace | undefined,
  standard: BridgeStandardSeats | undefined,
  entry: StoredEntry,
): BridgeRenderFactorySlot {
  const cached = factorySeats.get(entry)
  if (cached !== undefined && cached.slots === slots && cached.locale === locale && cached.standard === standard)
    return cached.seat
  // The settings-page Factory body is exactly one `settings.section` list dispatch:
  // owner props `{ close }`, `only` = the Factory input id. The factory definition's own
  // module attribution is unreadable here, so the nested section outlet carries none —
  // the rendered section row's own `data-plugin` remains the isolation/portal anchor.
  const seat = createFactorySeat(
    input => (
      <BridgeOutlet
        slots={slots}
        locale={locale}
        standard={standard}
        slotKey={SETTINGS_SECTION_SLOT}
        ownerProps={{ close: input.close }}
        opts={{ only: input.id }}
      />
    ),
    standard?.workspacePicker,
  )
  factorySeats.set(entry, { slots, locale, standard, seat })
  return seat
}

/**
 * Render ONE entry body inside the per-entry boundary.
 *
 * React boundaries only catch errors thrown while rendering DESCENDANTS, so the body MUST be
 * a component: an eager `renderEntry(...)` child expression would throw in the outlet's own
 * render, escape the per-entry boundary and hit the top-level `containAll` — one bad entry
 * would replace the whole settings panel with its crash face. The official renderer renders
 * `RootEntry` inside `SlotErrorBoundary` for the same reason; this component is that shape.
 */
function BridgeEntryBody({
  slots,
  locale,
  standard,
  entry,
  ownerProps,
}: {
  slots: BridgeLedger
  locale: LocaleFace | undefined
  standard: BridgeStandardSeats | undefined
  entry: StoredEntry
  ownerProps: object
}): ReactNode {
  return <>{renderEntry(slots, locale, standard, entry, ownerProps)}</>
}

/** Render one root-scope entry: standard kit + t seat + store pair + renderSlot + inject + owner. */
function renderEntry(
  slots: BridgeLedger,
  locale: LocaleFace | undefined,
  standard: BridgeStandardSeats | undefined,
  entry: StoredEntry,
  ownerProps: object,
): ReactNode {
  const Comp = entry.component as FC<InjectedProps>
  // The seats come from the SOURCE'S OWN renderer binding, handed to this panel by that
  // source's settings shell, so a section reads the same seats as in its own frontend.
  // Missing members stay missing — an invented observable would hide an absent source.
  const kit: InjectedProps = seatProps(standard)
  if (entry.locale !== undefined) {
    if (locale === undefined) {
      throw new BridgeAssemblyError(
        `bridge: entry declares locale namespace '${entry.locale}' but no locale face is installed`,
      )
    }
    kit['t'] = localeSeat(locale, entry.locale)
  }
  const store = storeOf(entry)
  const actions = store?.actions
  if (store !== undefined) {
    kit['useStore'] = observableHook(store)
    kit['actions'] = store.actions
  }
  if (entry.children !== undefined) {
    kit['renderSlot'] = boundRenderSlot(slots, locale, standard, entry)
    const declarations = Object.values(entry.children)
    // Upstream's kit carries these seats only when the declaration asks for the capability.
    // The bridge cannot dispatch chain layers or bind session scopes, so the seats exist and
    // fail LOUD when used instead of surfacing as an opaque `undefined` TypeError. Ownership
    // class (not assembly) keeps the blast radius at the rendering entry: a plugin that uses an
    // undispatchable child capability gets its own crash face, never the whole panel's.
    if (declarations.some(declaration => declaration.kind === 'chain')) {
      kit['renderSlotChain'] = (): ReactNode => {
        throw new BridgeOwnershipError('bridge: chain child slots are not dispatchable by the bridge outlet')
      }
    }
    if (declarations.some(declaration => declaration.scope !== 'root')) {
      kit['SessionProvider'] = function BridgeSessionScopeUnsupported(): ReactNode {
        throw new BridgeOwnershipError(
          'bridge: session-scoped child slots need the source renderer session adapter, which the bridge cannot publish',
        )
      }
    }
  }
  // Every renderer-created Component carries this capability upstream (standardKit); the
  // bridge can dispatch the settings page and the selected source’s workspace picker.
  kit['renderFactorySlot'] = factorySeatOf(slots, locale, standard, entry)
  const injected = cachedRootInject(entry, actions)
  return <Comp {...kit} {...injected} {...ownerProps} />
}

/**
 * One entry crash must not take down its siblings (mirror of the official boundary).
 * Assembly failures (a missing locale face) rethrow by default — a miswired shell must fail
 * loud — while ordinary render/inject crashes and OWNERSHIP failures (a child slot outside
 * the declaration, an undispatchable chain/session capability: the official
 * SlotOwnershipError class) are contained as an addressable crash face, so a silent blank
 * never passes for an empty section and a foreign entry's misuse never blanks the panel.
 *
 * `containAll` flips the policy for the foreign-entry → host seam: every top-level
 * `BridgeOutlet` is wrapped in `<BridgeEntryBoundary containAll>` so NO foreign entry
 * error can escape and abdicate the chamber-owned `sidebar.settings` shell (which would
 * fall back to the official SettingsRoot). The chamber's OWN wiring stays fail-loud.
 * `getDerivedStateFromError` is a STATIC, so the mode cannot be decided there: the caught
 * error rides the boundary state and `render()` makes the call — containAll → crash face
 * for EVERY error; default → a BridgeAssemblyError rethrows to the next boundary up.
 */
export class BridgeEntryBoundary extends Component<
  {
    slotKey: string
    containAll?: boolean
    /** Keep a host-owned action available inside the addressable crash face. */
    fallback?: ReactNode
    /** Anchor tag of the crash face: the official boundary uses the slot's span/div anchor. */
    anchor?: SlotAnchorTag
    children: ReactNode
  },
  { failed: boolean; error: unknown }
> {
  override state: { failed: boolean; error: unknown } = { failed: false, error: null }
  static getDerivedStateFromError(error: unknown): { failed: boolean; error: unknown } {
    // Static (no props): the error rides the state and render() applies the mode — see the class doc.
    return { failed: true, error }
  }
  override componentDidCatch(error: unknown): void {
    console.error('bridge settings entry crashed:', error)
  }
  override render(): ReactNode {
    if (this.state.failed) {
      // containAll (host seam): contain EVERYTHING — the crash face renders and the
      // chamber shell survives. Default (per-entry): BridgeAssemblyError rethrows
      // from render, propagating to the next boundary up.
      if (this.props.containAll !== true && this.state.error instanceof BridgeAssemblyError) {
        throw this.state.error
      }
      const Anchor = this.props.anchor ?? 'div'
      return (
        <Anchor data-plugin="" data-slot-error={this.props.slotKey}>
          {this.props.fallback}
        </Anchor>
      )
    }
    return this.props.children
  }
}

/** Entry-identity React keys (mirror of the official entryKeyOf): remount fresh on winner changes. */
let nextEntryKey = 0
const entryKeys = new WeakMap<StoredEntry, number>()

function entryKeyOf(entry: StoredEntry): number {
  let key = entryKeys.get(entry)
  if (key === undefined) {
    key = nextEntryKey++
    entryKeys.set(entry, key)
  }
  return key
}

/**
 * Render one root-scope LIST, KEYED or SINGLE slot from a settings ledger: ledger version
 * subscription + locale revision + entries (shadowing winners) in order, with an
 * `only` id filter for the nav→section dispatch. KEYED slots dispatch the single entry
 * whose `options.key` matches `opts.entryKey`, else the fallback. Subscribe/getVersion
 * closures are memoized per (slots, slotKey) — no resubscribe churn. The ledger is the
 * SELECTED SOURCE's own boot-ctx registry; `standard` carries its renderer-bound seats.
 *
 * The official anchor contract (mirror of the vendor outlet in `scoped-slots.tsx`):
 * - every slot render site exposes a stable `[data-slot="<key>"]` wrapper — the seam
 *   official stylesheets target. The wrapper rides the OUTLET, not the dispatch outcome:
 *   winner, fallback, dead cell and undeclared slot all render inside it, so the anchor
 *   never flickers with registration churn;
 * - the outlet carries `data-plugin` exactly where upstream's `outlet()` receives a root
 *   module: the keyed winner's entry module, or the declaring module on every fallback
 *   path. Upstream's list-with-rows, dead-cell and undeclared anchors OMIT it, and so do
 *   ours; '' means the render site has no Loader module in the rendered ledger (the chamber
 *   shell draws the top-level outlets), not that the chamber itself is module-less;
 * - every WINNING list row is wrapped in `[data-slot-item=""]` carrying the registering
 *   module; dry cells and crash faces render `[data-plugin=""][data-slot-error="<key>"]`;
 * - the anchor TAG follows the official span/div choice: an inline slot declaration
 *   (`spec.inline`, or the parent's declared inline mode for an undeclared child) renders
 *   the span anchor for the wrapper, the winning row and the crash face alike.
 * These are the current pin's CSS seams, not decorations: `ui-settings-general/GeneralSection.module.css`
 * hides a group whose item slot renders empty through its two `:has(... [data-slot-item] ...)`
 * rules (:43-46; this page's shape fires :44) and draws its row dividers off the item
 * anchor; `data-plugin` is the isolation/portal attribution anchor. The bridge dispatches
 * root-scope LIST/KEYED/SINGLE only, so hoc/chain/`data-slot-children` anchors never apply here,
 * and generic Factory occurrences are not resolvable from the published ledger face — the
 * settings-page Factory is rendered by the entry-kit factory seat
 * (`bridge-factory.tsx`: `[data-slot-factory]` occurrence anchor + factory crash face). A
 * newly dispatched kind must extend this set together with
 * `test/bridge/anchor-contract.test.ts`.
 */
export function BridgeOutlet({
  slots,
  locale,
  standard,
  slotKey,
  ownerProps,
  opts,
  singleFallback,
  moduleName = '',
  declaredInline,
}: {
  slots: BridgeLedger
  locale: LocaleFace | undefined
  standard?: BridgeStandardSeats
  slotKey: string
  ownerProps: object
  opts?: RenderOpts
  /** Host-only recovery for a single slot that can disappear or fail (the sidebar launcher). */
  singleFallback?: ReactNode
  /** Module that declared this slot in the rendered ledger ('' = no Loader module there — the chamber shell draws the top-level outlets); rides fallback outlets as `data-plugin`. */
  moduleName?: string
  /** Declared inline mode of an UNDECLARED child slot (upstream `declaredInline`); a live spec wins. */
  declaredInline?: boolean
}) {
  const version = useSyncExternalStore(
    useMemo(() => (fn: () => void) => slots.subscribe(slotKey, fn), [slots, slotKey]),
    useMemo(() => () => slots.getVersion(slotKey), [slots, slotKey]),
  )
  void version
  useLocaleRevision(locale)
  const spec = slots.spec(slotKey)
  const Anchor: SlotAnchorTag = (spec === undefined ? declaredInline === true : spec.inline === true) ? 'span' : 'div'
  const { content, rootModule } = renderOutletContent(
    slots,
    locale,
    standard,
    slotKey,
    ownerProps,
    opts,
    moduleName,
    spec,
    Anchor,
    singleFallback,
  )
  return (
    <Anchor data-plugin={rootModule} data-slot={slotKey} style={ANCHOR_STYLE}>
      {content ?? singleFallback}
    </Anchor>
  )
}

/** One dispatch outcome plus the module that owns this slot render site (outlet `data-plugin`). */
interface OutletContent {
  content: ReactNode
  /** Declaring module; undefined = upstream draws no root module here (undeclared slot, dead cell, list-with-rows) ⇒ attribute omitted. */
  rootModule: string | undefined
}

function renderOutletContent(
  slots: BridgeLedger,
  locale: LocaleFace | undefined,
  standard: BridgeStandardSeats | undefined,
  slotKey: string,
  ownerProps: object,
  opts: RenderOpts | undefined,
  moduleName: string,
  spec: SettingsSlotSpec | undefined,
  anchor: SlotAnchorTag,
  singleFallback: ReactNode,
): OutletContent {
  const Anchor = anchor
  // Undeclared (or no-longer-declared) keys and undispatched scope/kind combos
  // render empty: natural empty, not an ownership failure. Upstream's undeclared
  // anchor has no declaring entry either, so `data-plugin` is omitted there too.
  if (
    spec === undefined ||
    (spec.kind !== 'list' && spec.kind !== 'keyed' && spec.kind !== 'single') ||
    spec.scope !== 'root'
  ) {
    return { content: null, rootModule: undefined }
  }
  if (spec.kind === 'single') {
    // Upstream's single branch: the cell's winning entry, else the crash face when the cell
    // is OCCUPIED but has no winner, else the owner's fallback. Root-scope settings declare
    // single child slots (e.g. an onboarding step's sign-in dialog) — dispatching them here
    // keeps a legitimate child from failing loud as an unsupported kind.
    const entry = slots.entriesOfSlot(slotKey)[0]
    if (entry === undefined) {
      return slots.entries(slotKey).length > 0
        ? {
            content: (
              <Anchor data-plugin="" data-slot-error={slotKey}>
                {singleFallback}
              </Anchor>
            ),
            rootModule: undefined,
          }
        : { content: <>{opts?.fallback ?? singleFallback ?? null}</>, rootModule: moduleName }
    }
    return {
      content: (
        <BridgeEntryBoundary key={entryKeyOf(entry)} slotKey={slotKey} anchor={anchor} fallback={singleFallback}>
          <BridgeEntryBody slots={slots} locale={locale} standard={standard} entry={entry} ownerProps={ownerProps} />
        </BridgeEntryBoundary>
      ),
      rootModule: entry.module ?? '',
    }
  }
  if (spec.kind === 'keyed') {
    // One card per key. A cell whose registrations all abdicated is OCCUPIED but
    // has no winner: it renders the addressable crash face instead of the fallback,
    // so a crashed registrant is never mistaken for an unregistered key.
    const cell = dispatchKeyedCell([...slots.entries(slotKey)], [...slots.entriesOfSlot(slotKey)], opts?.entryKey)
    if (cell.kind === 'fallback') return { content: <>{opts?.fallback ?? null}</>, rootModule: moduleName }
    if (cell.kind === 'dead') {
      // Upstream's deadCell() calls outlet() WITHOUT a root module ⇒ outlet attribute omitted.
      return { content: <Anchor data-plugin="" data-slot-error={slotKey} />, rootModule: undefined }
    }
    return {
      content: (
        <BridgeEntryBoundary key={entryKeyOf(cell.entry)} slotKey={slotKey} anchor={anchor}>
          <BridgeEntryBody
            slots={slots}
            locale={locale}
            standard={standard}
            entry={cell.entry}
            ownerProps={ownerProps}
          />
        </BridgeEntryBoundary>
      ),
      rootModule: cell.entry.module ?? '',
    }
  }
  // One row per id cell — the winner, or the crash face once every entry of the cell abdicated.
  const rows = dispatchListCells([...slots.entries(slotKey)], [...slots.entriesOfSlot(slotKey)], opts?.only)
  if (rows.length === 0) return { content: <>{opts?.fallback ?? null}</>, rootModule: moduleName }
  // Winner rows key by entry identity, dry-cell rows by id — disjoint prefixes keep the two namespaces apart.
  return {
    content: (
      <>
        {/* Official list-row anchor: the upstream CSS seams (`settings.general.group`
            empty-group hiding at GeneralSection.module.css:43-46, row dividers, item
            scoping) address `[data-slot-item]`, so the wrapper must exist around every
            WINNING row — a missing anchor silently un-hides empty groups. */}
        {rows.map((row, index) =>
          row.entry !== undefined ? (
            <Anchor
              key={`e${entryKeyOf(row.entry)}`}
              data-plugin={row.entry.module ?? ''}
              data-slot-item=""
              style={ANCHOR_STYLE}
            >
              <BridgeEntryBoundary slotKey={slotKey} anchor={anchor}>
                <BridgeEntryBody
                  slots={slots}
                  locale={locale}
                  standard={standard}
                  entry={row.entry}
                  ownerProps={ownerProps}
                />
              </BridgeEntryBoundary>
            </Anchor>
          ) : (
            <Anchor data-plugin="" data-slot-error={slotKey} key={`x${row.id ?? index}`} />
          ),
        )}
      </>
    ),
    // Upstream's list-with-rows `outlet(<>{rows}</>)` passes NO root module, so the outlet
    // omits data-plugin — only the fallback path carries the declaring module.
    rootModule: undefined,
  }
}
