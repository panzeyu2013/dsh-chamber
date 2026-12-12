/**
 * Bridge factory seat: the entry-kit `renderFactorySlot` capability (mirror of the official
 * `boundRenderFactorySlot` + `FactoryOutlet`, scoped to the settings-page Factory and
 * the selected source’s workspace picker — see factory-seat.ts for why arbitrary Factories cannot be
 * resolved from the published ledger face).
 *
 * Mirrored from the official FactoryOutlet: a layout-neutral `[data-slot-factory="<name>"]`
 * occurrence anchor, a recursion guard (one Factory ancestry chain), and a crash face
 * `[data-plugin=""][data-factory-error="<name>"]`. The Factory-definition module attribution
 * (`data-plugin` on the occurrence anchor upstream) is NOT mirrored: the bridge cannot read the
 * definition's module, and no settings stylesheet selects a factory anchor (the settings row's
 * own `data-plugin` carries the isolation/portal attribution).
 */
import { Component, createContext, useContext, useMemo, type ReactNode } from 'react'
import { ANCHOR_STYLE, BridgeAssemblyError, BridgeOwnershipError } from './bridge-primitives.ts'
import {
  planFactorySeat,
  type SettingsSectionViewInput,
} from './factory-seat.ts'
import type { WorkspacePickerSeat } from './workspace-picker-seat.ts'
import { WorkspacePickerTarget } from './WorkspacePickerPortal.tsx'

/** Factory names currently being rendered up the tree (official FactoryAncestryContext guard). */
const FactoryAncestryContext = createContext<ReadonlySet<string>>(new Set())

/**
 * Contain one Factory occurrence without retiring the shared definition (mirror of the
 * official FactoryErrorBoundary): assembly errors rethrow to the entry boundary, while a
 * foreign render crash becomes an addressable factory crash face.
 */
class BridgeFactoryBoundary extends Component<{ name: string; children: ReactNode }, { failed: boolean }> {
  override state: { failed: boolean } = { failed: false }
  static getDerivedStateFromError(error: unknown): { failed: boolean } {
    if (error instanceof BridgeAssemblyError) throw error
    return { failed: true }
  }
  override componentDidCatch(error: unknown): void {
    console.error('bridge settings factory occurrence crashed:', error)
  }
  override render(): ReactNode {
    return this.state.failed ? <div data-plugin="" data-factory-error={this.props.name} /> : this.props.children
  }
}

/** One settings-page Factory occurrence: ancestry guard → occurrence anchor → error face. */
function BridgeSettingsPageFactory({ factoryName, sectionId, close, renderSection }: {
  factoryName: string
  sectionId: string | undefined
  close: (() => void) | undefined
  renderSection: (input: SettingsSectionViewInput) => ReactNode
}): ReactNode {
  const ancestors = useContext(FactoryAncestryContext)
  if (ancestors.has(factoryName)) {
    // Ownership (not assembly) error: exactly like upstream's recursive-Factory guard, it is
    // contained by the nearest per-entry crash face (the setup below renders a section entry
    // inside its own boundary), never rethrown into the whole settings panel.
    throw new BridgeOwnershipError(`bridge: recursive render of factory '${factoryName}'`)
  }
  const next = useMemo(() => new Set(ancestors).add(factoryName), [ancestors, factoryName])
  return (
    <FactoryAncestryContext.Provider value={next}>
      <div data-slot-factory={factoryName} style={ANCHOR_STYLE}>
        <BridgeFactoryBoundary name={factoryName}>
          {renderSection({ id: sectionId, close })}
        </BridgeFactoryBoundary>
      </div>
    </FactoryAncestryContext.Provider>
  )
}

/** One warning per unbridged factory name (diagnostics only; the render still falls back). */
const warnedFactories = new Set<string>()

/** The entry-kit `renderFactorySlot` seat shape (structural: the vendor type is stricter). */
export type BridgeRenderFactorySlot = (name: string, props: object, options?: {
  slots?: Readonly<Record<string, unknown>>
  fallback?: ReactNode
}) => ReactNode

/**
 * Build the entry-kit factory seat over one source's ledger.
 * @param renderSection - renders one `settings.section` entry through the bridge outlet
 *   (owner props `{ close }`, `only` = the Factory input's id).
 * @param picker - only the selected source may host the workspace picker.
 * @returns the `renderFactorySlot` seat.
 */
export function createFactorySeat(
  renderSection: (input: SettingsSectionViewInput) => ReactNode,
  picker?: WorkspacePickerSeat,
): BridgeRenderFactorySlot {
  return (name, props, options) => {
    const plan = planFactorySeat(name, props, options)
    if (plan.kind === 'workspace-picker') {
      return picker ? <WorkspacePickerTarget seat={picker} input={plan.input} /> : <>{plan.fallback}</>
    }
    if (plan.kind === 'fallback') {
      if (!warnedFactories.has(name)) {
        warnedFactories.add(name)
        console.warn(
          `[dsh-chamber] settings bridge: factory '${name}' is not bridgeable; rendering its fallback`)
      }
      return <>{plan.fallback}</>
    }
    return (
      <BridgeSettingsPageFactory
        factoryName={name}
        sectionId={plan.sectionId}
        close={plan.close}
        renderSection={renderSection}
      />
    )
  }
}
