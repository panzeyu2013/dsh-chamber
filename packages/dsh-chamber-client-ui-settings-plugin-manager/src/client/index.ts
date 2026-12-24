/** Places the full upstream plugin manager page inside Settings → Plugin management as its own section. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { configLedgerSource } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/config-ledger.ts'
import { tabLedgerSource } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/tab-ledger.ts'
import { en, zh, ja, es, fr, de, ru, pt } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/locales.ts'
import {
  PluginManagerController,
  isInstallPending,
} from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/manager-store.ts'
import {
  PluginRefreshToast,
  type PluginRefreshToastFace,
} from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/PluginRefreshToast.tsx'
import {
  BundleFeaturePreview,
  PluginDetailShell,
} from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/PluginDetailShell.tsx'
import { PluginEnableButton } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/PluginManagerPage.tsx'
import {
  createSectionLedger,
  type PluginSectionRegistry,
  type PluginSectionsFace,
} from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/section-ledger.ts'
import {
  followCompletedUpgrades,
  followRemovedPackages,
} from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/removed-package-selection.ts'
import { createNavigationStore } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/navigation-store.ts'
import { installPluginReference } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/plugin-reference.ts'
import type { PluginManagerFace } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/manager-store.ts'
import type { PluginManagerLocaleKey } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/locales.ts'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/slot-contract.ts'
import { EmbeddedPluginManagerPage, type ClientSyncFace } from './EmbeddedPluginManagerPage.tsx'
import { rewriteDetailImage } from './detail-image-url.ts'
import { createPluginActionTracker } from './plugin-action-tracker.ts'
import {
  createOpenRetryScheduler,
  createPluginNavigation,
  type PluginNavigationProvider,
  type PluginNavigationTarget,
} from './plugin-navigation.ts'
import { sectionLocales, type PluginManagerSectionLocaleKey } from './section-locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'settings.pluginManagerSection': PluginManagerSectionLocaleKey
    pluginManager: PluginManagerLocaleKey
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Cross-plugin navigation to the Plugins page (upstream shape). */
    pluginNavigation: PluginNavigationProvider
    /** Registry for workspace sections contributed to the Installed Plugins sidebar. */
    pluginSections: PluginSectionRegistry
    /**
     * 本实例设置壳的座席（per-ctx）：settings-bridge 通过 `ctx.reflect.provide` 提供。
     * 结构声明放在这里，消费方就不必写显式类型实参——cordis 的 `get` 只接受 key
     * （`K extends string & keyof this`），声明合并后返回值自动带 `| undefined`。
     */
    chamberSettingsNavigation?: { open(sectionId?: string): void }
  }
}

const MANAGER_NS = 'pluginManager'
const SECTION_NS = 'settings.pluginManagerSection'

/** The `settings.section` id this page owns; plugin navigation targets it. */
const PLUGIN_SECTION_ID = 'plugin-manager'

export const inject = [
  'slots',
  'locale',
  'remote',
  'remote:pluginManager',
  'remote:pluginInventory',
  'remote:pluginRegistryProbe',
  'configForms',
  // The page reads the `useTheme`/`useMediaQuery` standard props; each provider service
  // must be injected so both props are published before the first render.
  'theme',
  'uiResponsive',
]

/**
 * The per-instance control face the chamber shell provides on the boot ctx
 * (`ctx.chamberPluginRefresh`, renderer/src/shell.ts). Structural on purpose: this
 * package stays free of a chamber package dependency, exactly like the
 * `chamberInstanceId` seam; absent on non-chamber shells, where the trigger no-ops.
 */
interface ChamberPluginRefreshControl {
  /**
   * One settled plugin/bundle change of this instance: resync the graph, watch for the
   * reload fact. `startedAt` is the action's start on the page wall clock — the shell
   * needs it because the host's graph frame (and the restart fact) usually lands before
   * the RPC answer that settles this action.
   */
  requestRefresh(startedAt: number): void
  /** A new action began: the shell closes any open restart window mid-flight. */
  actionStarted(): void
  readonly clientSync: ClientSyncFace['hooks']['clientSync']
  readonly retryClient: ClientSyncFace['retryClient']
}

/** A host without the chamber boot control has no client graph to synchronize. */
const CLIENT_SYNC_IDLE = { syncing: false, failures: [] }
const CLIENT_SYNC_FALLBACK: ClientSyncFace['hooks']['clientSync'] = {
  getSnapshot: () => CLIENT_SYNC_IDLE,
  subscribe: () => () => {},
}

const MANAGER_CHILDREN = {
  // The upstream page renders this seat in the add-plugin menu
  // (PluginManagerPage AddPluginMenu); we embed the page without its apply(),
  // so our registration MUST declare every upstream child or renderSlot throws
  // SlotOwnershipError. Locked by test/dom-seam/vendor-page-dom-seam.test.ts.
  'plugins.add.actions': { kind: 'list', scope: 'root' },
  'plugins.tab': { kind: 'list', scope: 'root' },
  'plugins.section.detail': { kind: 'keyed', scope: 'root' },
  'plugins.item': { kind: 'list', scope: 'root' },
  'plugins.item.preview': { kind: 'keyed', scope: 'root' },
  'plugins.item.control': { kind: 'keyed', scope: 'root' },
  'plugins.bundle.activation': { kind: 'keyed', scope: 'root' },
  'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
  'plugins.bundle.settings': { kind: 'list', scope: 'root' },
  'plugins.row.config': { kind: 'keyed', scope: 'root' },
  'plugins.detail.actions': { kind: 'list', scope: 'root' },
  'plugins.detail.badge': { kind: 'list', scope: 'root' },
  'plugins.detail.section': { kind: 'list', scope: 'root' },
} as const

export function apply(ctx: ClientContext): void {
  ctx.effect(
    () => ctx.locale.register(MANAGER_NS, { zh, en, ja, es, fr, de, ru, pt }),
    'settings-plugin-manager: manager dictionaries',
  )
  ctx.effect(() => ctx.locale.register(SECTION_NS, sectionLocales), 'settings-plugin-manager: section dictionary')
  ctx.effect(
    () =>
      ctx.slots.registerFactory({ name: 'plugins.detail.shell', scope: 'root', locale: MANAGER_NS }, PluginDetailShell),
    'settings-plugin-manager: detail shell factory',
  )
  ctx.effect(
    () =>
      ctx.slots.registerFactory(
        { name: 'plugins.detail.toggle', scope: 'root', locale: MANAGER_NS },
        PluginEnableButton,
      ),
    'settings-plugin-manager: detail toggle factory',
  )
  ctx.effect(
    () =>
      ctx.slots.registerFactory(
        { name: 'plugins.detail.preview', scope: 'root', locale: MANAGER_NS },
        BundleFeaturePreview,
      ),
    'settings-plugin-manager: detail preview factory',
  )
  const sectionLedger = createSectionLedger()
  ctx.effect(
    () => ctx.reflect.provide('pluginSections', sectionLedger.registry),
    'settings-plugin-manager: plugin sections service',
  )
  installPluginReference(ctx, ctx.locale.bind(MANAGER_NS))

  const controller = new PluginManagerController(ctx)
  ctx.effect(
    () => () => {
      controller.dispose()
    },
    'settings-plugin-manager: controller',
  )
  ctx.effect(
    () =>
      ctx.reflect.provide('pluginChanges', {
        bundle: (packageName: string) => controller.observeChanges(packageName),
      }),
    'settings-plugin-manager: plugin changes service',
  )

  ctx.effect(() => {
    const refresh = (): void => {
      controller.details.reset()
      if (controller.getSnapshot().status !== 'idle') void controller.load()
    }
    const disposers = [
      ctx.remote.$on('plugin-manager/changed', refresh),
      ctx.remote.$on('plugin-manager/install-log', (chunk: Parameters<PluginManagerController['appendLog']>[0]) => {
        controller.appendLog(chunk)
      }),
      ctx.remote.$on(
        'plugin-manager/install-state',
        (progress: Parameters<PluginManagerController['installProgress']>[0]) => {
          controller.installProgress(progress)
        },
      ),
      ctx.remote.$on(
        'plugin-manager/update-state',
        (progress: Parameters<PluginManagerController['updateProgress']>[0]) => {
          controller.updateProgress(progress)
        },
      ),
      ctx.on('connection/reset', refresh),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'settings-plugin-manager: host invalidations')

  const configLedger = configLedgerSource(ctx)
  const sectionLabel = ctx.locale.bind(SECTION_NS)
  const resolveText: PluginManagerFace['resolveText'] = text =>
    (ctx.locale as unknown as { resolveText: PluginManagerFace['resolveText'] }).resolveText(text)
  // Upstream's refresh toast is the plugin manager's own shell.overlay seat: the
  // face is hoisted so the settings section and the overlay toast share one
  // controller face (upstream registers the same pair from one place).
  const injectedFace = controller.inject(configLedger, tabLedgerSource(ctx), resolveText)
  // Bundle-detail images are document-relative upstream: in the N-ctx shell the page
  // origin is the control plane, so the face rewrites that one route onto this entry's
  // own API base path while every other destination stays as upstream returned it.
  const chamberRoot = (ctx.get('chamberSourceBoundBasePath') ?? ctx.get('chamberBasePath') ?? '') as string
  const face: PluginManagerFace = {
    ...injectedFace,
    detailImage: (...args) => rewriteDetailImage(injectedFace.detailImage(...args), chamberRoot, document.baseURI),
  }
  // 插件刷新收敛触发（design 09 §3.7 / design 15 §3）：本页控制器的一次
  // 「动作在途 → 结算」边沿 = 一次用户发起的插件/组合包变更，通知所属实例的壳做
  // client 图重同步 + 有界 restart 窗口。控制面缺席（测试夹具/非 chamber 壳）即 no-op。
  const pluginRefresh = (ctx as ClientContext & { chamberPluginRefresh?: ChamberPluginRefreshControl })
    .chamberPluginRefresh
  if (pluginRefresh !== undefined) {
    ctx.effect(() => {
      // The vendor predicate travels in: this plugin already imports the manager store,
      // and a pin that adds a pending phase must reach the tracker, not be mirrored.
      const tracker = createPluginActionTracker(isInstallPending)
      const unsubscribe = face.hooks.pluginManager.subscribe(() => {
        const transition = tracker.observe(face.hooks.pluginManager.getSnapshot())
        if (transition?.kind === 'started') pluginRefresh.actionStarted()
        else if (transition?.kind === 'settled') pluginRefresh.requestRefresh(transition.startedAt)
      })
      return () => {
        unsubscribe()
      }
    }, 'settings-plugin-manager: plugin refresh convergence')
  } else if ((ctx as ClientContext & { chamberInstanceId?: unknown }).chamberInstanceId !== undefined) {
    // A chamber shell lacking the seam would silently stop converging (the seam is
    // wired by string key + structural type across packages): stay loud, like other
    // missing-seat diagnostics in this package.
    console.warn(
      '[dsh-chamber] settings-plugin-manager: chamberPluginRefresh control missing; plugin refresh will not converge',
    )
  }
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'plugin-manager.refresh-toast',
        locale: MANAGER_NS,
        inject: (): PluginRefreshToastFace => ({
          hooks: { pluginManager: face.hooks.pluginManager },
          dismissNotice: face.dismissNotice,
        }),
      },
      PluginRefreshToast as never,
    ),
  )
  // Navigation service (design 05 §5): the page's view half binds when its
  // `settings.section` declaration lands; the dialog half goes through the per-ctx
  // `chamberSettingsNavigation` seat the settings shell provides. Both peers are
  // deferred chunks and either may arrive first, so a request queues and the dynamic
  // inject flushes a queued open when the seat appears (a refused seat stays queued).
  let armOpenRetry: (() => void) | undefined
  const openSettingsSection = (): boolean => {
    // ctx.get / the seat's open() can throw while a service is being disposed (the
    // cordis proxy's documented edge; same guard as the sidebar's goal-activation
    // read). A click in that window must queue, not surface a TypeError — and unlike
    // an absent seat, a throw consumes the service-appearance event, so the queued
    // open gets a bounded next-tick retry instead of waiting for the next click.
    try {
      const seat = ctx.get('chamberSettingsNavigation')
      if (seat === undefined) return false
      seat.open(PLUGIN_SECTION_ID)
      return true
    } catch {
      armOpenRetry?.()
      return false
    }
  }
  const navigation = createPluginNavigation({ openSettingsSection })
  // The dynamic inject flushes a queued open when the seat appears; a transient throw
  // has no such event, so the bounded scheduler retries on the next ticks. No timer
  // outlives the plugin ctx.
  ctx.effect(() => {
    const retry = createOpenRetryScheduler({
      retryOpen: () => navigation.retryOpen(),
      schedule: (run, delayMs) => {
        const timer = setTimeout(run, delayMs)
        return () => clearTimeout(timer)
      },
    })
    armOpenRetry = () => {
      retry.request()
    }
    return () => {
      armOpenRetry = undefined
      retry.cancel()
    }
  }, 'settings-plugin-manager: navigation open retry')
  // Dynamic dependency: the callback runs now when the seat is already provided and
  // when it appears later (cordis keeps the child Fiber until this plugin ctx dies).
  ctx.inject(['chamberSettingsNavigation'], () => {
    navigation.retryOpen()
  })
  ctx.effect(
    () => ctx.reflect.provide('pluginNavigation', navigation.provider),
    'settings-plugin-manager: navigation service',
  )
  ctx.slots.inject('settings.section', function* () {
    const handle = createNavigationStore()
    const instance = handle.create()
    const store: typeof handle = { ...handle, create: () => instance }
    const applyNavigation = (target: PluginNavigationTarget): void => {
      // The page has tabs: any programmatic open lands on Installed first. A bundle
      // open also preselects its settings detail tab (upstream openBundle behavior).
      if (target !== 'list' && target.kind === 'package') {
        instance.actions.setDetailTab(target.name, 'settings')
      }
      instance.actions.setTab('installed')
      instance.actions.setView(target === 'list' ? { kind: 'list' } : target)
    }
    yield navigation.attach(applyNavigation)
    yield followRemovedPackages(face.hooks.pluginManager, instance.actions.forgetRemovedPackages)
    yield followCompletedUpgrades(face.hooks.pluginManager, instance.actions.openUpgradedPackage)
    yield ctx.slots.register(
      {
        name: 'settings.section',
        id: PLUGIN_SECTION_ID,
        order: 16,
        label: () => sectionLabel('nav'),
        locale: MANAGER_NS,
        store,
        // The page reads its section ledger and client-sync faces beside the controller
        // face (`InjectFace<PluginSectionsFace>` / `InjectFace<ClientSyncFace>`); the
        // intersection keeps those members typed so an upstream rename turns this red.
        // The live graph and its retry belong to this boot context.
        inject: () =>
          ({
            ...face,
            hooks: {
              ...face.hooks,
              sections: sectionLedger.source,
              clientSync: pluginRefresh?.clientSync ?? CLIENT_SYNC_FALLBACK,
            },
            retryClient: () => {
              pluginRefresh?.retryClient()
            },
          }) as PluginManagerFace & PluginSectionsFace & ClientSyncFace,
        children: MANAGER_CHILDREN,
      },
      EmbeddedPluginManagerPage as never,
    )
  })
}
