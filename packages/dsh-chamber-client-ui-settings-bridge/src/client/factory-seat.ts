/**
 * Factory-seat planning for bridged entries (pure — no React runtime import, node:test-runnable).
 *
 * WHY only two named Factories: an entry's `renderFactorySlot` seat resolves a Factory by
 * name from the source's OWN slot registry. The bridge's published ledger face exposes the
 * public SlotRegistry read API only; Factory definitions live behind the renderer-private host
 * face (`registry.ts` `hostFace()`: factoryOf / subscribeFactory / getFactoryVersion /
 * isFactoryLive / reportFactoryError / factoryStoreOf) and are NOT published, so the bridge
 * cannot resolve arbitrary factories. The bridge emulates
 * the official `settings.section.view` Factory (ui-settings-general): the plugins page renders
 * its bundle/row settings pages through it. That Factory's whole body is a `settings.section`
 * list dispatch with `{ close }` owner props and an `only` id filter — the exact dispatch this
 * bridge already owns. Chat Import uses workspace.picker in the selected renderer. Follow the
 * missing-definition behavior for every other name (`options.fallback ?? null`).
 */
import type { ReactNode } from 'react'
import { WORKSPACE_PICKER_FACTORY } from './workspace-picker-seat.ts'

/** The official settings-page Factory (ui-settings-general, `FactoryComponentPropsOf<'settings.section.view'>`). */
export const SETTINGS_SECTION_VIEW_FACTORY = 'settings.section.view'

/** The slot that Factory dispatches — its declared `settings.section` child. */
export const SETTINGS_SECTION_SLOT = 'settings.section'

/** Input props the settings-page Factory accepts (`SettingsSectionViewProps`). */
export interface SettingsSectionViewInput {
  /** The settings-section id to render (`only` filter). */
  id?: string
  /** The calling surface's leave action, handed to the section entry. */
  close?: () => void
}

/** One factory-seat dispatch plan. */
export type FactorySeatPlan =
  | { kind: 'workspace-picker'; input: object; fallback: ReactNode }
  | {
      kind: 'settings-section'
      sectionId: string | undefined
      close: (() => void) | undefined
    }
  | {
      kind: 'fallback'
      /** The caller's fallback, untouched (official missing-definition behavior). */
      fallback: ReactNode
    }

/**
 * Plan one `renderFactorySlot(name, props, options?)` call.
 * The settings-page Factory declares no local slots, so `options.slots` is not consumed
 * (no settings surface passes any); an inline local slot would be a different Factory.
 * @param name - factory name requested by the bridged entry.
 * @param props - factory input props.
 * @param options - caller fallback / local component selection.
 * @returns the dispatch plan.
 */
export function planFactorySeat(
  name: string,
  props: object,
  options?: { slots?: Readonly<Record<string, unknown>>; fallback?: ReactNode },
): FactorySeatPlan {
  if (name === WORKSPACE_PICKER_FACTORY) {
    return { kind: 'workspace-picker', input: props, fallback: options?.fallback ?? null }
  }
  if (name !== SETTINGS_SECTION_VIEW_FACTORY) {
    return { kind: 'fallback', fallback: options?.fallback ?? null }
  }
  const input = props as SettingsSectionViewInput
  return {
    kind: 'settings-section',
    // Official `SettingsSectionView` forwards both values verbatim (typed callers pass a
    // string id + leave action). An out-of-contract id must simply match no row — it must
    // NEVER be normalized to `undefined`, which would widen `only` to "render every section".
    sectionId: input.id,
    close: input.close,
  }
}
