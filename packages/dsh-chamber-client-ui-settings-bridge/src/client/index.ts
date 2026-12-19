/**
 * Chamber settings shell plugin, browser half: registers the「设置 / Settings」
 * shell into the `sidebar.settings` slot at a LOWER priority than the official
 * SettingsRoot, so the official shell is shadowed (never conflicts — the official
 * entry stays on the ledger and its settings.* children declarations stay valid).
 * The shell renders the SELECTED source's OWN boot-ctx `settings.section` ledger
 * with the seats that ctx's own renderer bound, plus the chamber-global
 * connections surface as a fixed nav entry (design 05 §5). No chamber-side
 * persistence. Remote sign-in rents a callback port. Every configuration fact stays on the
 * target host.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the slot registry face (ctx.slots) and the sidebar seat
// ('sidebar.settings') into this program.
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  SETTINGS_SHELL_ENTRY_ID,
  SETTINGS_SHELL_SHADOW_PRIORITY,
  chamberBridge,
  isValidProducerSourceFingerprint,
  request,
} from '@dsh-chamber/dsh-chamber-client-core'
import { createRemoteLogin, remoteLoginAvailable } from './remote-login.ts'
import { SettingsShell } from './SettingsShell.tsx'
import type { SettingsShellInjected } from './SettingsShell.tsx'
import { createSettingsNavigationSeat } from './settings-navigation.ts'
import {
  publishSettingsSourceRuntime,
  type SettingsSourceLocale,
  type SettingsSourceSlots,
} from './settings-source-face.ts'
import { DshRuntimeSection } from './DshRuntimeSection.tsx'
import { deriveRuntimeSource, runtimeSectionIntentionallyAbsent, runtimeServerProjectionKey } from './runtime-source.ts'
import { registerLocalePacks } from '@dsh-chamber/dsh-chamber-client-core/locale-packs'
import { en, zh, type SettingsBridgeKey } from '../locales.ts'

export type { SettingsShellInjected, SettingsShellProps } from './SettingsShell.tsx'
export type { SettingsBridgeKey } from '../locales.ts'
export type { DshRuntimeSectionProps, DshRuntimeSource } from './DshRuntimeSection.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** The chamber settings shell copy. */
    'dsh-chamber.settings.bridge': SettingsBridgeKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'dsh-chamber.settings.bridge'

/** The embedded connections section's dictionary namespace (owned by dsh-client-ui-settings-connections). */
const CONNECTIONS_NS = 'dsh-chamber.settings.connections'

/**
 * Shadow priority: the official SettingsRoot registers at the default 0, and the
 * slot core renders the LOWEST priority winner, so a lower value replaces the
 * official shell without touching its ledger entry. The value is the documented
 * RESERVED range (client-core face `settings-shell.ts`); the sidebar watchdog
 * reports any registrant that goes below it.
 */
const SHADOW_PRIORITY = SETTINGS_SHELL_SHADOW_PRIORITY

/** Required services: the slot registry and the locale face. */
export const inject = ['slots', 'locale', 'shortcuts']

/**
 * The「dsh 运行时」`settings.section` id this package registers on the source's own
 * boot ctx (order 31, right after agent-presets).
 */
const RUNTIME_SECTION_ID = 'dsh-runtime'

/** Register the chamber settings shell once the `sidebar.settings` declaration is on the ledger. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-chamber: settings shell dictionaries')
  ctx.effect(
    () =>
      registerLocalePacks(ctx.locale, NS, {
        ja: () => import('../locales/ja.ts').then(m => m.ja),
        es: () => import('../locales/es.ts').then(m => m.es),
        fr: () => import('../locales/fr.ts').then(m => m.fr),
        de: () => import('../locales/de.ts').then(m => m.de),
        ru: () => import('../locales/ru.ts').then(m => m.ru),
        pt: () => import('../locales/pt.ts').then(m => m.pt),
      }),
    'dsh-chamber: localized settings-bridge dictionaries',
  )

  const t = ctx.locale.bind(NS)
  const connectionsT = ctx.locale.bind(CONNECTIONS_NS)
  const chamberInstanceId = (ctx as ClientContext & { chamberInstanceId?: string }).chamberInstanceId
  const sourceFingerprint = (ctx as ClientContext & { chamberSourceFingerprint?: string }).chamberSourceFingerprint
  // Complete-bridge face publication: this plugin runs once per instance boot ctx,
  // so it is the ONE place that can hand the panel that source's own settings ledger
  // and locale face. An invalid or absent instance id keeps the plugin inert.
  const validBinding =
    chamberInstanceId !== undefined && isValidProducerSourceFingerprint(chamberInstanceId, sourceFingerprint)
  if (validBinding) {
    // The ambient cordis face declares only the WRITE half of these two services;
    // the read halves the face publishes are the real registry/locale faces.
    const remoteLogin =
      chamberInstanceId === 'local'
        ? undefined
        : createRemoteLogin(
            chamberInstanceId,
            sourceFingerprint,
            () =>
              chamberBridge.getActiveSource() === chamberInstanceId &&
              remoteLoginAvailable(
                chamberBridge.getServers().find(row => row.id === chamberInstanceId),
                sourceFingerprint,
              ),
            request,
          )
    if (remoteLogin)
      ctx.effect(() => {
        const withdraw = ctx.reflect.provide('chamberRemoteLogin', remoteLogin)
        return () => {
          remoteLogin.reset()
          void withdraw()
        }
      }, 'dsh-chamber: remote sign-in')
    const slots = ctx.slots as unknown as SettingsSourceSlots
    const localeFace = ctx.locale as unknown as SettingsSourceLocale
    ctx.effect(
      () =>
        publishSettingsSourceRuntime(chamberInstanceId, {
          slots,
          remoteLogin,
          locale: localeFace,
          sourceFingerprint,
        }),
      'dsh-chamber: settings source face',
    )
    registerRuntimeSection(ctx, chamberInstanceId, sourceFingerprint, localeFace)
  }

  // Per-ctx settings-navigation seat (design 05 §5): another plugin in THIS boot ctx
  // asks the shell to open one section (pluginNavigation.openList/openBundle/openItem). The seat
  // is provided before the shell registration so a request that lands later still finds
  // its consumer, and it stays alive across shell unmounts (the shell consumes on mount).
  const navigation = createSettingsNavigationSeat()
  ctx.effect(
    () => ctx.reflect.provide('chamberSettingsNavigation', navigation),
    'dsh-chamber: settings navigation seat',
  )

  const shortcutCatalog = (
    ctx as ClientContext & {
      shortcuts: { catalog: SettingsShellInjected['shortcutCatalog'] }
    }
  ).shortcuts.catalog
  const injected = (): SettingsShellInjected => ({
    t,
    connectionsT,
    chamberInstanceId,
    navigation,
    shortcutCatalog,
  })

  ctx.slots.inject('sidebar.settings', () =>
    ctx.slots.register(
      {
        name: 'sidebar.settings',
        id: SETTINGS_SHELL_ENTRY_ID,
        priority: SHADOW_PRIORITY,
        label: () => t('trigger'),
        inject: injected,
      },
      SettingsShell,
    ),
  )
}

/**
 * Register this instance's own「dsh 运行时」settings section into its OWN ledger.
 *
 * WHY here and not per panel target: the panel renders the selected source's own
 * boot-ctx ledger, so a section that only exists because the CHAMBER adds it must be
 * registered by the ctx it belongs to. The capability matrix is unchanged — local
 * and gateway sources carry the section, a direct dsh target carries none.
 *
 * Failure policy: this runs INSIDE a source's own frontend boot, so a malformed
 * projection is reported and skipped instead of throwing — a settings-section
 * derivation must never take down the instance's UI; the projection is reconciled
 * on every roster publish, so a source that becomes identifiable later still gets
 * its section.
 */
function registerRuntimeSection(
  ctx: ClientContext,
  instanceId: string,
  sourceFingerprint: string,
  localeFace: SettingsSourceLocale,
): void {
  ctx.slots.inject('settings.section', () => {
    let dispose: (() => void) | undefined
    let lastKey: string | undefined
    const reconcile = (): void => {
      const row = chamberBridge.getServers().find(server => server.id === instanceId)
      const projection =
        row?.sourceFingerprint !== sourceFingerprint
          ? undefined
          : {
              id: row.id,
              sourceFingerprint: row.sourceFingerprint,
              kind: row.kind,
              transport: row.transport,
              ...(row.rawId === undefined ? {} : { rawId: row.rawId }),
              ...(row.dshVersion === undefined ? {} : { dshVersion: row.dshVersion }),
            }
      const key = projection === undefined ? undefined : runtimeServerProjectionKey(projection)
      if (key === lastKey) return
      lastKey = key
      dispose?.()
      dispose = undefined
      if (projection === undefined) return
      const source = deriveRuntimeSource(projection)
      if (source === null) {
        if (!runtimeSectionIntentionallyAbsent(projection)) {
          console.error(
            `[dsh-chamber] invalid dsh runtime projection for instance '${instanceId}': ` +
              'the dsh-runtime settings section is not mounted',
          )
        }
        return
      }
      dispose = ctx.slots.register(
        {
          name: 'settings.section',
          id: RUNTIME_SECTION_ID,
          order: 31,
          label: () => localeFace.bind(NS)('runtimeNav'),
          locale: NS,
          inject: () => ({
            t: localeFace.bind(NS),
            instanceSource: source,
            chamberInstanceId: instanceId,
            expectedFingerprint: sourceFingerprint,
          }),
        },
        DshRuntimeSection,
      ) as () => void
    }
    reconcile()
    const unsubscribe = chamberBridge.subscribe(reconcile)
    return () => {
      unsubscribe()
      dispose?.()
    }
  })
}
