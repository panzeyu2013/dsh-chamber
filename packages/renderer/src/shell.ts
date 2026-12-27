/**
 * N-ctx shell orchestration: one AppWebEntry per dsh instance, each an independent cordis
 * ctx with a full ui-* tree in its own container div. Per-instance identity/basePath bind
 * through a closure, so a bounded queue timeout may let a later DIFFERENT-id boot proceed
 * without page-global contamination. Same-id boots stay serialized through the
 * predecessor's settle and async teardown (capped by INSTANCE_TAIL_WAIT_CAP_MS); the
 * generation gate plus the boot-generation fence on producer registration keep a late
 * predecessor superseded (no double-root container survives). Opened sources stay
 * mounted during navigation. Explicit UI release and transient boot cleanup share
 * the teardown barrier with source retirement.
 * 模块表与 bundle 注册表是页面级单例；bundle 通过 module-script 元素加载。
 */

import {
  AppWebEntry,
  ensureWebModuleSystem,
  FIBER_STATE,
  ISOLATED_REALM_PROVIDER_ROWS,
  preloadIsolatedModule,
  registerExtraChunkOwners,
  removeExtraChunkOwners,
  type ExtraBootRow,
} from '@deepseek-ai/dsh-client-web'
import type { Context } from '@deepseek-ai/cordis'
import type { SourcePresentation } from '@dsh-chamber/dsh-chamber-client-core'

import { pageRecovery } from '@dsh-chamber/dsh-chamber-client-core/page-recovery'
import { sourceBoundBasePath } from '@dsh-chamber/dsh-chamber-wire'
import { parseAuthoritativeSourceFingerprint } from './deep-link-activation.ts'
import { BOOT_TIMEOUT_MS } from './boot-budget.ts'
import { texturePluginAdapter } from './shared-texture.ts'
import { createDeferredRowsScheduler } from './deferred-rows.ts'
import { withDeadline } from '@dsh-chamber/dsh-stream-state'

import { WAIT_SCHEDULER } from './wait-scheduler.ts'
// The settled-boot gap fact + its identity live in boot-gap.ts (a leaf) so the
// chamber-entry producer / shell carrier / App renderer triangle stays acyclic.
import {
  bootGapClearMatchesFact,
  bootGapSignature,
  isShellDegradedClear,
  shouldReplaceBootGap,
  type ShellDegradedFact,
  type ShellDegradedReport,
} from './boot-gap.ts'
// The graph-channel decision (kind) is owned by source-readiness.ts; this module carries it.
import type { GraphGapKind } from './source-readiness.ts'
import { scheduleTranscriptHistory } from './transcript-history-schedule.ts'
import { createSessionOpenGate, type WaitForSessionOpen } from './session-open-pacer.ts'
import { instanceBasePath, isChamberSourceId, rawInstanceIdFromSourceId } from './transport-source.ts'
import {
  collectExtraRows,
  failedIdsFromThrown,
  fetchHostGraph,
  restartRequiredMessage,
  usesModuleIsolation,
  type CollectExtraRowsDeps,
  type ExtraModuleRow,
} from './host-graph.ts'
import { installSyncedConfigSupply, type SyncedConfigValues } from './synced-config.ts'
import {
  createClientPluginSyncStore,
  readLiveSyncEnabled,
  startLiveGraphSync,
  type LiveGraphSync,
  type LiveLoaderFace,
} from './live-graph.ts'
import { readSafeModeFlag, SAFE_MODE_GLOBAL } from './safe-mode.ts'
import {
  applyDocumentPreviewHtmlFramePatch,
  applyDocumentPreviewPathImagesBasePatch,
  bundlePackageIdOf,
  classifyClientPluginBundle,
  CLIENT_PLUGIN_PATCHES,
  DOCUMENT_PREVIEW_HTML_FRAME_BINDING,
  DOCUMENT_PREVIEW_PACKAGE_ID,
} from './client-plugin-patches.ts'
import { hasHtmlDocumentPreview, HtmlDocumentPreview } from './html-document-preview.ts'
import { resolveChamberPackageAsset } from './package-assets.ts'
import { classifyProfilePluginBundle } from './profile-plugin-adapters.ts'
import { PROFILE_PLUGIN_ADAPTERS } from './profile-plugin-registry.ts'
import {
  BundlePatchRefusal,
  executePatchedBundle,
  fetchPluginBundleText,
  loadPatchedBundle,
  type LoadableBundlePatch,
} from './patched-bundle-load.ts'
import { wirePageModuleRealms } from './module-realms.ts'
import {
  BundleLoadTimeoutError,
  forgetInstanceGraphRelease,
  instanceGraphRelease,
  loadClientPluginRows,
} from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'
import { chamberBridge, describeThrown, type PluginGraphDiagnostic } from '@dsh-chamber/dsh-chamber-client-core'
import { evictHttpBudgetSource, HttpBudgetUnscheduledError } from '@dsh-chamber/dsh-chamber-client-core/http-budget'
// 插件刷新收敛（design 09 §3.7 / design 15 §3）：重订阅式的 client 图重同步 +
// 有界 restart 事实窗口；预算与流恢复的 document-reload 域独立。壳只做接线，
// reload 闸门与 per-boot 栅栏在 plugin-refresh-control.ts（可单测）。
import {
  createPluginRefreshControl as createPluginRefreshControlFromDeps,
  createPluginRefreshReloadGate,
  type PluginRefreshControl,
} from './plugin-refresh-control.ts'
// Per-instance client-plugin events over the authenticated Remote stream (0.2.3-alpha.1
// decision C): the official HMR row is a covered skip, so the shell mounts its generated
// `pluginEvents` contribution and follows it from THIS instance's ctx. The reconciler
// (live-graph.ts) keeps consuming the same JSON frame texts.
import { subscribeHmrPluginEvents, type HmrEventsSeams } from './hmr-events.ts'
// Page-level machine catalog + the page-level instance client it reads through: pure
// modules with no vendor/runtime links.
import { createMachineCatalog, type MachineCatalog } from '@dsh-chamber/dsh-chamber-client-ui-open-in/machine-catalog'
import {
  hasSessionStreamResync,
  resyncSessionStream,
  sessionOpenInFlight,
  sessionOpenState,
  sessionStreamResyncInFlight,
  type SessionsLoose,
} from '@dsh-chamber/dsh-chamber-client-ui-open-in/stream-health-probe'
import { getInstanceClient } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { PendingOpenQueue } from './pending-open-queue.ts'
import { PERF_MARKS, perfMark } from './perf-marks.ts'
import { canReleaseIdleView } from './resident-budget.ts'
import { scopeWarmHistoryOpening, type ViewStore } from './host/view-store.ts'

const CHAMBER_BOOT = '@dsh-chamber/app'
export type ChamberTransport = 'local' | 'ssh' | 'http'

/**
 * The page's ONE machine application catalog: "which apps are installed, their icons,
 * how to launch" describes the MACHINE, not the source on screen, and upstream can read
 * `location.origin` only because one page is served by one host. The chamber reads it
 * once from the LOCAL instance's own api base path (/api/i/local — same route, envelope,
 * cookie and trust fence every entry uses) and injects the settled catalog into every
 * entry's Context (one page, one machine). A failing read is fail-closed inside the
 * catalog (empty pool), so a stopped local instance degrades marks instead of breaking boot.
 */
let pageMachineCatalog: MachineCatalog | null = null

function machineCatalogForPage(): MachineCatalog {
  pageMachineCatalog ??= createMachineCatalog({
    call: (endpoint, args, signal, callOptions) =>
      getInstanceClient('local').callUnary(endpoint, args, signal, callOptions),
  })
  return pageMachineCatalog
}

/** Direct opens get 8s of list polling; queued opens keep their 68s total deadline and receive at most this remaining dispatch time. */
const OPEN_WAIT_MS = 8000
const OPEN_RETRY_MS = 400

/** Loose mirror of the vendored cordis Entry reached through `ctx.loader.entries()`. */
export interface BootLoaderEntryFace {
  options: { name: string }
  fiber?: { state: number }
}

/**
 * The plugin ids that did NOT activate in a failed boot — the item list the official
 * failure report shows. Upstream derives it from its post-settle sweep and renders one
 * item per id; the chamber overlay replaced that page, so the SAME live loader is read
 * here BEFORE teardown and the ids travel on the ShellState the App already receives — no
 * new channel, no invented list. Tolerated extra rows are excluded (their version skew
 * must never fail a boot; their own failure is reported per id while the boot succeeds).
 */
export function collectFailedEntries(
  ctx: { loader?: { entries(): readonly BootLoaderEntryFace[] } } | undefined,
  tolerated: ReadonlySet<string> = new Set(),
): string[] {
  if (ctx === undefined) return []
  let entries: readonly BootLoaderEntryFace[]
  try {
    // External code: a hostile proxy must not turn a failure report into a second failure.
    entries = ctx.loader?.entries() ?? []
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    const name = entry?.options?.name
    if (typeof name !== 'string' || name === '' || tolerated.has(name)) continue
    if (entry.fiber !== undefined && entry.fiber.state === FIBER_STATE.ACTIVE) continue
    if (!out.includes(name)) out.push(name)
  }
  return out
}

/**
 * How long one boot may hold the serialized queue before the chain moves on: a vendor
 * entry.run() that never settles must not wedge every later DIFFERENT-id boot. Same-id
 * successors first await their predecessor's full settle/teardown, then join the global tail.
 */
const QUEUED_OPEN_TIMEOUT_MS = BOOT_TIMEOUT_MS + OPEN_WAIT_MS

/**
 * Read one served plugin bundle for cross-instance CONTENT identity (host-graph's
 * `readPluginBundle` seam): same-origin through the instance proxy, page-budgeted,
 * bounded in size and time. `null` = unreadable / unverifiable — the caller reports
 * the drift as `unverified`; the row still reuses the page factory.
 */
async function readPluginBundleText(sourceId: string, url: string): Promise<string | null> {
  try {
    return await fetchPluginBundleText(url, { budget: 'acquire', sourceId, timeoutMs: 10_000 })
  } catch {
    return null
  }
}

/**
 * Same-origin script-element loader for one served bundle — the untouched pre-patch path.
 * Every URL that is not a registered single-id combo loads here, and it is also the
 * degrade fallback for a core row whose anchors no longer match (design 09 §4): the
 * original row's semantics (module-script parsing, including ESM-only syntax a skewed
 * bundle may carry) are exactly what a degrade must preserve, so this path cannot turn
 * a degrade into a boot failure. Registered rows keep the PATCHED-TEXT path
 * (loadPatchedModuleBundle) instead.
 */
function loadScriptElementBundle(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const el = document.createElement('script')
    el.type = 'module'
    el.src = url
    let requestSettled = false
    let scriptSettled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let settleOutcome!: (loaded: boolean) => void
    const bundleOutcome = new Promise<boolean>(resolveOutcome => {
      settleOutcome = resolveOutcome
    })
    const settleScript = (loaded: boolean, action: () => void): void => {
      if (scriptSettled) return
      scriptSettled = true
      if (timer !== undefined) clearTimeout(timer)
      el.remove()
      settleOutcome(loaded)
      if (!requestSettled) {
        requestSettled = true
        action()
      }
    }
    // A hung bundle must not keep this boot pending forever — fail loud on the graph
    // fetch's order of magnitude. Removing a module element does not cancel its fetch, so
    // leave it attached; host-graph tombstones it and observes bundleOutcome.
    timer = setTimeout(() => {
      if (requestSettled) return
      requestSettled = true
      reject(
        new BundleLoadTimeoutError(
          `dsh-chamber: bundle script ${url} timed out after ${BUNDLE_LOAD_TIMEOUT_MS}ms`,
          bundleOutcome,
        ),
      )
    }, BUNDLE_LOAD_TIMEOUT_MS)
    el.addEventListener('load', () => settleScript(true, resolve), { once: true })
    el.addEventListener(
      'error',
      () => {
        settleScript(false, () => reject(new Error(`dsh-chamber: bundle script ${url} failed to load`)))
      },
      { once: true },
    )
    try {
      document.head.append(el)
    } catch (error) {
      settleScript(false, () => reject(error))
    }
  })
}

/**
 * Page loader dispatch, in order: official registered single-id combos load as PATCHED
 * TEXT; a registered official package in a non-single-id combo is refused outright
 * (fail-closed — the message carries the patch reason and anchor count). Optional
 * profile adapters (design 09 §4) are matched next. Those with required host routing
 * can refuse execution. Unmatched URLs keep the script-element path.
 */
interface BundleCarrier {
  loadScript(url: string): Promise<void>
  compile: (...source: string[]) => Function
}

function loadModuleBundle(url: string): Promise<void> {
  return loadModuleBundleIn(url, { loadScript: loadScriptElementBundle, compile: Function })
}

function loadModuleBundleIn(url: string, carrier: BundleCarrier): Promise<void> {
  const match = classifyClientPluginBundle(url)
  if (match.kind === 'refuse')
    return Promise.reject(
      new BundlePatchRefusal(match.patch.packageId, match.message, match.patch.anchorMiss === 'refuse'),
    )
  if (match.kind === 'patch') return loadPatchedModuleBundle(url, match.patch, carrier)
  const profile = classifyProfilePluginBundle(url, PROFILE_PLUGIN_ADAPTERS)
  if (profile.kind === 'patch') return loadPatchedModuleBundle(url, profile.patch, carrier)
  if (profile.kind === 'refuse')
    return Promise.reject(new BundlePatchRefusal(profile.adapter.packageId, profile.message, true))
  if (profile.kind === 'unpatched') {
    console.error('[chamber] ' + profile.message)
  }
  return carrier.loadScript(url)
}

/**
 * Wire the page runtime patch loader (`patched-bundle-load.ts`) with the real
 * dependencies: the caller-held page-budget text read (the loader kernel already owns
 * this dispatch's bundle slot; the read deadline keeps a margin above the loader budget
 * so the loader's own BundleLoadTimeoutError owns the timeout verdict), the page
 * executor, real timers, and the kernel's BundleLoadTimeoutError type.
 * @param url - the served bundle URL.
 * @param patch - the registered patch for that bundle (official table or optional profile registry).
 * @param carrier - execution transport in the page or the package's frame.
 * @returns resolves when the patched bundle executed (or an optional-profile fallback settled).
 */
function loadPatchedModuleBundle(url: string, patch: LoadableBundlePatch, carrier: BundleCarrier): Promise<void> {
  const documentPreview = patch.packageId === DOCUMENT_PREVIEW_PACKAGE_ID
  const isolatedPreview = documentPreview && hasHtmlDocumentPreview()
  const activePatch = documentPreview
    ? {
        ...patch,
        apply(text: string) {
          // An older host may match just one rewrite. Keep each compatible change;
          // the pin gate still requires both sets of anchors in the shipped bundle.
          const images = applyDocumentPreviewPathImagesBasePatch(text)
          if (!isolatedPreview) return images
          const html = applyDocumentPreviewHtmlFramePatch(images ?? text)
          if ((images === null) !== (html === null)) {
            console.warn(
              `[chamber] document preview: ${images === null ? 'Markdown images' : 'HTML frame'} adapter did not match ${url}`,
            )
          }
          return html ?? images
        },
      }
    : patch
  const compile = isolatedPreview
    ? (source: string) =>
        carrier.compile(DOCUMENT_PREVIEW_HTML_FRAME_BINDING, source).bind(undefined, HtmlDocumentPreview)
    : carrier.compile
  return loadPatchedBundle(url, activePatch, {
    readText: target =>
      fetchPluginBundleText(target, {
        budget: 'caller-held',
        timeoutMs: PATCHED_BUNDLE_READ_TIMEOUT_MS,
      }),
    execute: (text, target) => executePatchedBundle(text, target, compile),
    loadUnpatched: carrier.loadScript,
    onAnchorMiss: info => {
      console.error(
        '[chamber] runtime patch for ' +
          info.packageId +
          ' matched no unique anchor (anchors: ' +
          info.anchors +
          ') in ' +
          info.url +
          '; loading the served bundle through the untouched script path (degrade-unpatched) — this instance keeps upstream document-relative behaviour',
      )
    },
    onFallback: info => {
      console.error(
        '[chamber] optional profile adapter for ' +
          info.packageId +
          ' fell back to the untouched script path (' +
          info.reason +
          '): ' +
          info.url,
      )
    },
    // Pre-execution compile gate for optional-profile rows only (the loader asks for it
    // exclusively on 'degrade-unpatched-optional'): a rewritten classic script that cannot
    // compile must degrade, not reject; the loader names a SyntaxError 'compile-failed' and
    // an unavailable eval executor (CSP refusal) 'eval-unavailable'. Official rows never
    // reach this.
    compile: carrier.compile,
    createTimeoutError: (message, bundleOutcome) => new BundleLoadTimeoutError(message, bundleOutcome),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: handle => {
      clearTimeout(handle as ReturnType<typeof setTimeout>)
    },
    timeoutMs: BUNDLE_LOAD_TIMEOUT_MS,
  })
}

/** How long one extra-bundle script load may take before it fails loud (parallel to the graph fetch's 30s budget). */
const BUNDLE_LOAD_TIMEOUT_MS = 30_000

/**
 * Text-read deadline for a patched bundle: a margin ABOVE the loader budget so the
 * loader's own BundleLoadTimeoutError owns the timeout verdict (the read then settles
 * as the observed bundle outcome instead of racing the loader).
 */
const PATCHED_BUNDLE_READ_TIMEOUT_MS = BUNDLE_LOAD_TIMEOUT_MS + 5_000

/** Keep the page claim until a late upstream load and its cleanup actually settle. */
async function loadIsolatedBundle(modules: object, row: ExtraBootRow): Promise<void> {
  const attempt = preloadIsolatedModule(modules, row)
  await withDeadline(attempt, {
    ms: BUNDLE_LOAD_TIMEOUT_MS,
    scheduler: WAIT_SCHEDULER,
    onExpire: () => {
      throw new BundleLoadTimeoutError(
        `dsh-chamber: isolated bundle ${row.id} timed out`,
        attempt.then(
          () => true,
          () => false,
        ),
      )
    },
  })
}

async function loadExtraRowBundle(row: ExtraBootRow, modules: object | null = null): Promise<void> {
  const requiresPagePatch =
    CLIENT_PLUGIN_PATCHES.some(patch => patch.anchorMiss === 'refuse' && patch.packageId === row.id) ||
    PROFILE_PLUGIN_ADAPTERS.some(adapter => adapter.requireHostRoute === true && adapter.packageId === row.id)
  if (requiresPagePatch && (row.isolation.script || bundlePackageIdOf(row.url) !== row.id)) {
    throw new BundlePatchRefusal(
      row.id,
      `dsh-chamber: client compatibility for ${row.id} requires its own single-id client.js bundle executed in the page`,
      true,
    )
  }
  if (!usesModuleIsolation(row)) return loadModuleBundle(row.url)
  if (modules === null) throw new Error('dsh-chamber: no page module system')
  return loadIsolatedBundle(modules, row)
}

/** Per-instance shell lifecycle. */
export interface ShellState {
  instanceId: string
  basePath: string
  /** Boot settled (UI up or failure report shown — AppWebEntry resolves either way). */
  booted: boolean
  /** Boot is in flight (queued behind earlier instances). */
  booting: boolean
  /** Boot failure report (run() rejection or a resolved-but-failed boot) — null on a clean settle. */
  error: string | null
  /** Plugin ids of a FAILED boot: every loader entry that did not activate, in loader
   *  order. Omitted when the boot failed before any loader entry existed. */
  failedEntries?: string[]
  /**
   * The boot settled with a KNOWN gap the App self-heals by re-booting on the ready
   * transition; the fact also has a user surface. Kinds:
   *  - `graph-unavailable`: the source never served its client plugin graph in the window
   *    (ui-chat pends on sidebarRight; the conversation view never registers);
   *  - `local-graph-not-injected`: the LOCAL graph endpoint answered 404/method-missing —
   *    a chamber-side installation fact, not the legitimate gateway/mobile shape;
   *  - `required-services-missing`: graph WAS available but a required service never
   *    materialized; `deferred-registration-failed`: a deferred family's chunk never loaded.
   * SINGLE SLOT: the last reported fact wins; two producers can fire in one boot (deferred
   * at ~0ms, probe at 5s), so only the later verdict is shown — both stay on console.error.
   */
  degraded: ShellDegradedFact | null
  /**
   * Present on a settled CLEAN boot whose graph fetch was ATTEMPTED: did the source answer its
   * client plugin graph? `false` = this boot carried no graph (the legitimate non-local
   * `not-injected` shape — the chamber host packages are not in that profile yet). Such a shell
   * never armed the live subscriber, so the App re-checks the channel once per ready epoch and
   * re-boots this instance once if the graph has appeared (graph-return.ts — the per-instance
   * replacement for the retired window reload). Absent = the fetch was never attempted (safe
   * mode / module-system failure): no graph decision belongs to this boot.
   */
  graphAnswered?: boolean
}

/** The shape lives in the leaf module boot-gap.ts (shared with chamber-entry producers
 *  and the App without an import cycle); re-exported for this module's consumers. */
export type { ShellDegradedFact } from './boot-gap.ts'

/** Only entry materialization is serialized across instances. Graph fetches and ordinary
 *  bundle loads have their own budgets and shared factory ownership in the plugin loader. */
let bootChain: Promise<void> = Promise.resolve()

/** Join once the source is ready to construct its entry. Start the watchdog on admission,
 *  so a queued boot cannot time out behind its predecessor and admit two entries together.
 *  Expiry advances only this page queue. The instance tail still owns the actual boot. */
function acquirePageBoot(): Promise<() => void> {
  const previous = bootChain
  let release!: () => void
  const done = new Promise<void>(resolve => {
    release = resolve
  })
  bootChain = previous
    .then(() =>
      withDeadline(done, {
        ms: BOOT_TIMEOUT_MS,
        onExpire: () => {
          console.error(
            `[shell] boot timed out after ${BOOT_TIMEOUT_MS}ms — queue continues (late settle remains generation-gated)`,
          )
        },
        scheduler: WAIT_SCHEDULER,
      }),
    )
    .then(() => undefined)
  return previous.then(() => release)
}

/**
 * One automatic plugin-refresh reload at a time, bounded by the plugin-refresh domain of
 * document-reload-budget.ts (its OWN key/window, so a plugin reload can never consume the
 * stream-recovery document tier; storage failure fails closed). Single-flight is a
 * page-wide fact, so the gate is a module singleton, not a per-boot one.
 */
const pluginRefreshReloadGate = createPluginRefreshReloadGate({
  reload: () => {
    if (typeof window === 'undefined') throw new Error('plugin-refresh reload: no window')
    window.location.reload()
  },
})

/** Close a settled plugin/bundle change whose page-level conflict only a reload can end. */
function requestPluginRefreshReload(instanceId: string): boolean {
  return pluginRefreshReloadGate.request(instanceId)
}

/**
 * The per-boot control face provided to chamber client plugins as
 * `ctx.chamberPluginRefresh` (structural consumers only — no cross-package type is
 * needed, matching the `chamberInstanceId` seam). The embedded settings plugin manager
 * calls `requestRefresh(startedAt)` once per settled plugin/bundle change of THIS instance
 * (`startedAt` = when that action began, the provenance floor for the restart fact) and
 * `actionStarted()` when a new one begins: the shell re-subscribes that source's
 * client-plugin graph (unconditionally) and watches a bounded window for the page-level
 * `restart-required` fact, which the reload gate above then ends.
 * Fenced on the boot generation so a superseded boot can never act.
 */
function createPluginRefreshControl(instanceId: string, bootGeneration: number | undefined): PluginRefreshControl {
  const isCurrentBoot = (): boolean =>
    bootGeneration === undefined || bootGenerations.get(instanceId) === bootGeneration
  return createPluginRefreshControlFromDeps({
    isCurrentBoot,
    resync: () => entries.get(instanceId)?.liveSync?.resync() ?? false,
    subscribeDiagnostic: listener =>
      chamberBridge.onPluginDiagnostic((sourceId, diagnostic) => {
        if (sourceId !== instanceId) return
        listener(diagnostic)
      }),
    requestReload: () => requestPluginRefreshReload(instanceId),
  })
}

function bootProxyPath(sourceId: string, fingerprint: string): string {
  const base = instanceBasePath(sourceId)
  return sourceId !== 'local' && typeof window !== 'undefined' && window.dshChamber?.desktopSsh
    ? sourceBoundBasePath(base, fingerprint)
    : base
}

/** Build the per-entry Context initializer: the closure owns immutable values.
 *  Public client-plugin context contract v1 (design 09 §4): every entry provides
 *  `chamberBasePath` before any plugin applies; third-party plugins read it with
 *  `ctx.get('chamberBasePath')` (never the property: Cordis rejects an uninjected
 *  property read), prefix their own host routes with it, and treat `undefined` as
 *  the native dsh origin-root host. Managed transport consumers use the separate
 *  source-bound path so a replacement cannot inherit calls from the retired entry. */
export function createChamberContextSetup(
  instanceId: string,
  basePath: string,
  sourceFingerprint: string,
  transport: ChamberTransport = instanceId === 'local' ? 'local' : 'ssh',
  bootGeneration?: number,
  reportBootDegraded?: (report: ShellDegradedReport) => void,
  stageWarmHistory?: ReturnType<typeof scopeWarmHistoryOpening>,
  clientSync = createClientPluginSyncStore().state,
  sourcePresentation?: SourcePresentation,
): (ctx: Pick<Context, 'provide'> & Partial<Pick<Context, 'effect'>>) => void {
  if (instanceId.trim() === '') throw new Error('shell: empty instance id')
  if (!isChamberSourceId(instanceId) || (instanceId !== 'local' && rawInstanceIdFromSourceId(instanceId) === null)) {
    throw new Error(`shell: invalid instance id ${JSON.stringify(instanceId)}`)
  }
  if (
    (instanceId === 'local' && transport !== 'local') ||
    (instanceId !== 'local' && transport !== 'ssh' && transport !== 'http')
  ) {
    throw new Error(`shell: invalid transport ${JSON.stringify(transport)} for ${JSON.stringify(instanceId)}`)
  }
  const expectedBasePath = `/api/i/${instanceId}`
  if (basePath !== expectedBasePath) {
    throw new Error(`shell: instance/base-path mismatch (${JSON.stringify(instanceId)}, ${JSON.stringify(basePath)})`)
  }
  if (parseAuthoritativeSourceFingerprint(instanceId, sourceFingerprint) === null) {
    throw new Error(`shell: invalid source fingerprint for ${JSON.stringify(instanceId)}`)
  }
  return ctx => {
    const managed = transport !== 'local' && typeof window !== 'undefined' && window.dshChamber?.desktopSsh
    ctx.provide('chamberInstanceId', instanceId)
    ctx.provide('chamberBasePath', basePath)
    ctx.provide('chamberSourceFingerprint', sourceFingerprint)
    ctx.provide('chamberTransport', transport)
    if (managed) {
      ctx.provide('chamberSourceBoundBasePath', bootProxyPath(instanceId, sourceFingerprint))
      const recovery = pageRecovery.forSource(instanceId, sourceFingerprint)
      ctx.provide('chamberRecovery', recovery)
      ctx.effect?.(
        () => () => {
          recovery.dispose()
        },
        'shell: source recovery',
      )
    }
    if (stageWarmHistory !== undefined) ctx.provide('chamberStageWarmHistory', stageWarmHistory)
    if (sourcePresentation !== undefined) ctx.provide('chamberSourcePresentation', sourcePresentation)
    // The machine catalog is a PAGE fact, not per-source: every entry reads the same
    // instance the shell built for the LOCAL instance — a remote source cannot serve it.
    ctx.provide('chamberMachineCatalog', machineCatalogForPage())
    // 代际事实：生产者注册按注册顺序授权，挂死后恢复的老 boot 会夺走生产权，
    // 其 teardown clear 会把健康后继的通道清空——消费者按它做代际栅栏。
    if (bootGeneration !== undefined) ctx.provide('chamberBootGeneration', bootGeneration)
    // Post-settle producers report a STRUCTURED gap through this seam; the App re-boots
    // the instance and renders the same whole fact (never parsing the diagnostic message).
    if (reportBootDegraded !== undefined) {
      ctx.provide('chamberReportBootDegraded', reportBootDegraded)
    }
    // 插件刷新收敛（design 09 §3.7 / design 15 §3）：本实例内嵌插件管理器的每次结算都
    // 在这里收敛——重订阅 client 图（丢失帧的兜底）+ 有界窗口内的 restart 事实收口。
    // 控制面按 ctx 提供、结构消费，chamber 客户端插件无需新增包依赖；dispose 随 ctx 生命周期。
    const pluginRefresh = createPluginRefreshControl(instanceId, bootGeneration)
    ctx.provide('chamberPluginRefresh', {
      requestRefresh: (startedAt: number) => {
        pluginRefresh.requestRefresh(startedAt)
      },
      actionStarted: () => {
        pluginRefresh.actionStarted()
      },
      clientSync,
      retryClient: pluginRefresh.retryClient,
    })
    ctx.effect?.(
      () => () => {
        pluginRefresh.dispose()
      },
      'shell: plugin refresh convergence',
    )
  }
}

/**
 * One client-plugin graph resync for a mounted source: re-subscribe that shell's
 * per-instance `pluginEvents` stream so the host re-delivers the whole graph through the
 * existing frame pipeline. The settings surface's retry action calls this for the
 * SELECTED source (which the caller may not own); no-op for an unknown/disarmed holder.
 * @returns true when a live subscription was reopened.
 */
export function resyncInstanceClientGraph(instanceId: string): boolean {
  return entries.get(instanceId)?.liveSync?.resync() ?? false
}

/**
 * Boot cancellation (view lifetime = registry entry lifetime): `bootGenerations` hands each
 * boot the next generation; `disposeInstanceShell` records the highest pending generation,
 * and a boot at or below the threshold is torn down on settle instead of registered.
 * Per-boot generations keep cancellation exact (remove→re-add→remove cancels both pending
 * boots; a boot after the last removal registers normally).
 */
const bootGenerations = new Map<string, number>()

/** Page-monotonic boot serial (never per-id, never reused): the post-settle fact path
 * compares it, so a stale producer cannot pass by landing on a reused generation. */
let bootSerialCounter = 0
/** C4 安全模式的一次性提示（每次页面生命周期至多一条）。 */
let safeModeAnnounced = false
const cancelledBoots = new Map<string, number>()

/**
 * The transport word each instance's CURRENT shell (or queued/in-flight boot) was started
 * with — the renderer-side fact a roster commit compares with the authoritative row. A
 * transport MECHANISM change (ssh↔http) is not a source identity change: the source is not
 * retired, its shell is remounted once with the new word. Memory-only by design (cold
 * starts boot every shell from its row), written where the boot generation advances and
 * deleted by the shell dispose primitives.
 */
const bootTransports = new Map<string, ChamberTransport>()

/** The transport word the instance's shell (or queued/in-flight boot) was started with; null
 *  when no boot was ever attempted on this page (an unmounted source needs no remount). */
export function bootTransportOf(instanceId: string): ChamberTransport | null {
  return bootTransports.get(instanceId) ?? null
}

type DispatchCancel = (error: Error) => void

/** One exact live generation. Pollers belong to the holder, so replacement/teardown can
 * cancel them before an old runtime ever reaches the official openSession(). */
interface ShellHolder {
  entry: AppWebEntry
  activeDispatchCancels: Set<DispatchCancel>
  /** Monotonic per-PAGE boot serial (never reused): the pending replay and the holder
   *  identity compare it, so a stale producer cannot land on a reused generation. */
  serial: number
  /** The VIEW's state channel (the bootInstanceShell `onState` argument). A degrade after
   *  settle is republished here so the view's own copy stays true; it is NOT what reaches the App. */
  onState?: (next: ShellState) => void
  /** App-facing sink for POST-SETTLE republishes — deliberately distinct from `onState`
   *  (the view's setter, which never reaches the App's `shellStates` mirror read by the
   *  banner, projections and self-heal). Absent in hosts that boot without an App. */
  onRepublish?: (instanceId: string, next: ShellState) => void
  lastState?: ShellState
  /** Live client-plugin graph sync (armed after settle, disarmed before any
   *  successor preload and inside disposeHolder). Absent = never armed (safe
   *  mode, graph did not answer, kill switch, no HMR transport on this host). */
  liveSync?: LiveGraphSync
}

/**
 * Reports that arrived BEFORE their boot settled. A slow boot can outlive the probe's 5s
 * timer and the deferred cluster's report races the same window; dropping those lost the
 * boot's only user-visible verdict. The newest report per id waits here, keyed by boot
 * SERIAL so only the loading boot can claim it, and LAST-WINS like the live path.
 * Cleared on teardown, cleanup and boot failure.
 */
const pendingDegrades = new Map<string, { serial: number; report: ShellDegradedReport }>()

/**
 * Record a post-settle degrade (or retraction) on the live holder and republish. No-op
 * when the instance has no holder, its boot failed, or the report changes nothing (same
 * signature). Identity is {@link bootGapSignature}, not the kind alone: a re-armed pass
 * can name a LARGER missing set, so kind-only comparison would drop the richer verdict.
 * A {@link ShellDegradedClear} retracts only the fact it exactly matches (kind AND
 * payload), so a newer verdict is never erased; a no-op retraction does not republish.
 */
function reportSettledDegrade(instanceId: string, report: ShellDegradedReport, serial: number): void {
  const holder = entries.get(instanceId)
  // A holder of ANOTHER boot owns the slot: this report is from a dead incarnation and
  // must never spread that holder's `lastState`.
  if (holder !== undefined && holder.serial !== serial) return
  if (holder?.lastState === undefined || holder.onState === undefined) {
    // Still booting: hold the NEWEST report (last-wins) for the settle that is coming;
    // only a boot with this serial may claim it.
    pendingDegrades.set(instanceId, { serial, report })
    return
  }
  if (!holder.lastState.booted) return
  const current = holder.lastState.degraded
  if (isShellDegradedClear(report)) {
    if (!bootGapClearMatchesFact(current, report)) return
    // Retraction: the condition no longer holds, so the user surface must go away.
    const cleared: ShellState = { ...holder.lastState, degraded: null }
    holder.lastState = cleared
    holder.onState(cleared)
    holder.onRepublish?.(instanceId, cleared)
    return
  }
  if (current !== null && bootGapSignature(current) === bootGapSignature(report)) return
  // Cause outranks consequence: a still-current higher-priority fact is not overwritten by its symptom.
  if (!shouldReplaceBootGap(current, report)) return
  const next: ShellState = { ...holder.lastState, degraded: report }
  holder.lastState = next
  holder.onState(next)
  holder.onRepublish?.(instanceId, next)
}

/** The live AppWebEntry holder per booted instance (unmount on teardown). */
const entries = new Map<string, ShellHolder>()

/** Strict per-id lifecycle tail: a successor waits for the predecessor's full task
 * (including teardown) before joining the global boot queue. */
const instanceBootTails = new Map<string, Promise<void>>()
/** When the id's current boot started (absolute same-id wait deadline). */
const instanceBootStartedAt = new Map<string, number>()

/** Every async AppWebEntry.dispose() currently in flight, folded per id. */
const instanceTeardownBarriers = new Map<string, Promise<void>>()

/** One short-lived, read-only graph request while a cold target's create is in flight. */
let preparedSessionGraph:
  | {
      sourceId: string
      fingerprint: string
      ownsSource: () => boolean
      cancel: AbortController
      answer: ReturnType<typeof fetchHostGraph>
    }
  | undefined

export function prepareSessionCreateGraph(sourceId: string, fingerprint: string, ownsSource: () => boolean): void {
  // Only fetching coordinates may overlap retirement. The boot still waits on
  // the same-id teardown barrier before any module from the graph can run.
  if (
    bootTransports.has(sourceId) ||
    readSafeModeFlag() ||
    parseAuthoritativeSourceFingerprint(sourceId, fingerprint) === null
  )
    return
  const existing = preparedSessionGraph
  if (existing?.sourceId === sourceId && existing.fingerprint === fingerprint && existing.ownsSource()) return
  existing?.cancel.abort()
  const cancel = new AbortController()
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(2_000)])
  const answer = fetchHostGraph(bootProxyPath(sourceId, fingerprint), signal).catch(() => null)
  preparedSessionGraph = { sourceId, fingerprint, ownsSource, cancel, answer }
  signal.addEventListener(
    'abort',
    () => {
      if (preparedSessionGraph?.cancel === cancel) preparedSessionGraph = undefined
    },
    { once: true },
  )
}

function takePreparedSessionGraph(
  sourceId: string,
  fingerprint: string,
): ReturnType<typeof fetchHostGraph> | undefined {
  const prepared = preparedSessionGraph
  if (prepared?.sourceId !== sourceId) return
  preparedSessionGraph = undefined
  if (prepared.fingerprint !== fingerprint || !prepared.ownsSource()) {
    prepared.cancel.abort()
    return
  }
  return prepared.answer.then(answer => (prepared.ownsSource() ? answer : null))
}

/** Reclaim per-id generation owners only after the exact current tail and teardown
 * barrier settled. The identity checks are essential: remove→same-id re-add may install a newer tail. */
function scheduleInstanceLifecycleOwnerCleanup(instanceId: string): void {
  const capturedGeneration = bootGenerations.get(instanceId)
  const capturedTail = instanceBootTails.get(instanceId)
  const capturedBarrier = instanceTeardownBarriers.get(instanceId)
  void Promise.all([capturedTail ?? Promise.resolve(), capturedBarrier ?? Promise.resolve()]).then(() => {
    if (bootGenerations.get(instanceId) !== capturedGeneration) return
    if (instanceBootTails.get(instanceId) !== undefined) return
    if (instanceTeardownBarriers.get(instanceId) !== undefined) return
    if (entries.has(instanceId)) return
    bootGenerations.delete(instanceId)
    cancelledBoots.delete(instanceId)
    // A stash belongs to a boot that never settled; once the id is free it can only mislead.
    pendingDegrades.delete(instanceId)
  })
}

/** Test-only storage seam: historical source ids must not accumulate. */
export function __testShellLifecycleOwnerCounts(): {
  bootGenerations: number
  cancelledBoots: number
} {
  return {
    bootGenerations: bootGenerations.size,
    cancelledBoots: cancelledBoots.size,
  }
}

/** Session opens requested before boot; their original promises settle on dispatch. */
const pendingOpens = new PendingOpenQueue(QUEUED_OPEN_TIMEOUT_MS)

/**
 * The LAST session each instance was asked to open — the renderer-side record of the
 * per-source request stream (every open enters through {@link openInstanceSession}).
 * A repeat shares the current request until it settles. Comparing request identity
 * also cancels the original A in A→B→A. Retirement clears the source's record.
 */
const lastRequestedSession = new Map<
  string,
  { sessionId: string; signal: AbortSignal | undefined; task?: Promise<void> }
>()

/** Test-only seam: read one source's supersede record — its retirement is not observable
 *  through the public surface, so this is the only way to pin the map's stated invariant. */
export function __testLastRequestedSession(instanceId: string): string | undefined {
  return lastRequestedSession.get(instanceId)?.sessionId
}

/** settle 事实的唯一判据：booted 或已失败；常驻释放守卫、预热槽、挂死放弃臂与
 *  视图遮罩分类共用它，避免各处自写 `booted || error !== null` 漂移。 */
export function isSettledShellState(state: ShellState | undefined): boolean {
  return state !== undefined && (state.booted || state.error !== null)
}

export function shellStateIdle(instanceId: string, basePath: string): ShellState {
  return { instanceId, basePath, booted: false, booting: false, error: null, degraded: null }
}

/** Boot (or queue) the instance shell into `el`; returns the settled state. Boots
 *  normally serialize page-level module materialization while instance facts stay private. */
export function bootInstanceShell(
  instanceId: string,
  basePath: string,
  el: HTMLElement,
  onState: (next: ShellState) => void,
  sourceFingerprint: string,
  transport: ChamberTransport = instanceId === 'local' ? 'local' : 'ssh',
  /** App-owned seams: `waitForServing` lets the host-graph fetch wait for a
   *  still-starting source instead of losing its client plugins. */
  options: {
    waitForServing?: (instanceId: string) => Promise<boolean>
    waitForSessionOpen?: WaitForSessionOpen
    pageViewStore?: ViewStore
    sourcePresentation?: SourcePresentation
    /** App-owned sink for post-settle republishes; the caller passes the SAME handler
     *  as `onStateChange` (the view's `onState` cannot reach the App's mirror). */
    onRepublish?: (instanceId: string, state: ShellState) => void
    /** Test seam: host-graph retry budget (attempts/delayMs/sleep). Production keeps
     *  the shipped 10×500ms window. */
    retry?: CollectExtraRowsDeps['retry']
    /** Test seam: the per-instance `pluginEvents` subscriber this shell arms after a
     *  settled boot. Production mounts the HMR client's generated Remote contribution;
     *  an explicit `null` models a host with no HMR transport (live sync stays off). */
    pluginEventsSubscribe?: typeof subscribeHmrPluginEvents | null
    /** Test seam: the HMR contribution/snapshot-stream seams the bridge consumes. */
    pluginEventsSeams?: HmrEventsSeams
  } = {},
): Promise<ShellState> {
  // perf 埋点：boot 入口（含全局队列排队；注册表见 perf-marks.ts）。
  perfMark(PERF_MARKS.shellBootStart, instanceId)
  // C4 安全模式：控制面注入的页面级开关，本次页面全程有效（值在 index.html
  // head 里、bundle 求值前写入）。
  const safeMode = readSafeModeFlag()
  // Validate the source/base-path pair before installing module globals or starting the
  // host-graph request. 取序在入队前：dispose 阈值与 settle 检查都按本次 boot 的代；也在
  // configureContext 之前，因为上下文要携带本次代际事实。
  const gen = (bootGenerations.get(instanceId) ?? 0) + 1
  bootGenerations.set(instanceId, gen)
  // 换代判定的唯一内存事实：本代（含排队/在飞）启动时用的传输字。roster 提交期拿它与
  // 权威行比较；重挂后的新 boot 立即覆盖，dispose 删除。
  bootTransports.set(instanceId, transport)
  // Page-monotonic serial: unlike `gen` it is NEVER reused, so it identifies the post-settle fact path.
  const serial = ++bootSerialCounter
  // Only the current, non-cancelled generation may publish.
  const mayPublish = (): boolean =>
    bootGenerations.get(instanceId) === gen && (cancelledBoots.get(instanceId) ?? 0) < gen
  /** Degrade facts of this boot: `graphUnavailable` is known before settle; the entry's
   *  producers arrive later and are republished through the holder. */
  let graphUnavailable: { kind: GraphGapKind; message: string } | null = null
  /** This boot's host graph ANSWERED (the only arm condition for live sync). */
  let graphAnswered = false
  /** The covered rows' synced Config values captured before the merge drops those rows
   *  (alpha.1 W4-0): the composite passes each covered plugin its per-field references. */
  let coveredSyncedConfig: ReadonlyMap<string, SyncedConfigValues> = new Map()
  /** This boot ATTEMPTED the graph fetch (safe mode / module-system failure never do) — the
   *  settled `graphAnswered` fact is published only for an attempt, so a non-graph boot is not
   *  mistaken for a graph-less host. */
  let graphFetchAttempted = false
  const reportPluginDiagnostic = (sourceId: string, diagnostic: PluginGraphDiagnostic): void => {
    if (!mayPublish()) return
    chamberBridge.reportPluginDiagnostic(sourceId, diagnostic)
  }
  /** The ONE fenced writer for post-settle gaps: a superseded boot's late verdict must
   *  never overwrite a healthy successor's state. */
  const reportBootDegraded = (report: ShellDegradedReport): void => {
    if (!mayPublish()) return
    reportSettledDegrade(instanceId, report, serial)
  }
  const clientSync = createClientPluginSyncStore()
  const configureContext = createChamberContextSetup(
    instanceId,
    basePath,
    sourceFingerprint,
    transport,
    gen,
    reportBootDegraded,
    options.pageViewStore === undefined
      ? undefined
      : scopeWarmHistoryOpening(options.pageViewStore, instanceId, mayPublish),
    clientSync.state,
    options.sourcePresentation,
  )
  const previousInstanceTail = instanceBootTails.get(instanceId)
  // 前代 boot 的起始时刻（绝对等待上限用）：必须在覆盖本代记录之前读取。
  const previousInstanceBootStartedAt = instanceBootStartedAt.get(instanceId)
  const before: ShellState = { instanceId, basePath, booted: false, booting: true, error: null, degraded: null }
  onState(before)
  // A completed boot has no instance tail, but removing/replacing its live holder
  // registers an async teardown barrier synchronously — capture it before any page-global preloading.
  const previousTeardownBarrier = instanceTeardownBarriers.get(instanceId)
  const hadLiveHolder = entries.has(instanceId)
  // A same-id successor must stop the predecessor's live sync BEFORE any page-global
  // preload: the page-level loader kernel / module table are shared, so a pass still in
  // flight could interleave with this boot's eager preload (and clear the same combo
  // records). The in-flight pass joins the id-local barrier synchronously here, so the
  // later retireSameIdPredecessors() waits for it too.
  const predecessorHolder = hadLiveHolder ? entries.get(instanceId) : undefined
  if (predecessorHolder?.liveSync !== undefined) {
    registerTeardownBarrier(instanceId, predecessorHolder.liveSync.disarm())
  }
  const previousInstanceBoot = Promise.all([
    previousInstanceTail ?? Promise.resolve(),
    previousTeardownBarrier ?? Promise.resolve(),
  ]).then(() => undefined)
  // The page-level module table must be installed before ANY bundle executes: extra
  // bundles self-register at script execution, and a missing sink makes the official
  // bundle's top-level handoff throw. ensureWebModuleSystem is idempotent; a malformed
  // manifest throws here, skipping extra preload, and run() still fails loud with it.
  let moduleSystemError: string | null = null
  let modulesSystem: ReturnType<typeof ensureWebModuleSystem> | null = null
  try {
    // Package assets of extra rows are document-relative upstream refs; the page document
    // is the control-plane origin, so the module system needs the claiming instance base
    // (design 09 §4, package-assets.ts).
    modulesSystem = ensureWebModuleSystem({
      loadBundle: loadModuleBundle,
      resolveAsset: resolveChamberPackageAsset,
    })
    wirePageModuleRealms(modulesSystem, (realm, script) =>
      loadModuleBundleIn(script.url, {
        loadScript: url => realm.execute({ url }),
        compile: (...source) => {
          const compile = realm.window?.Function
          if (compile === undefined) throw new Error('dsh-chamber: the script Realm does not expose its compiler')
          return compile(...source)
        },
      }),
    )
  } catch (reason) {
    moduleSystemError = describeThrown(reason)
  }
  // Const capture: TS does not narrow a mutable captured variable inside the closure below.
  const installedModulesSystem = modulesSystem
  // Ordering gate: the covered factory for ui-primitives is registered by the chamber
  // entry itself, so this entry must finish evaluating before ANY extra bundle executes.
  // Prefetch fires now, in parallel with the host-graph fetch; failures are swallowed
  // (loader.create's create-side re-import is the loud surface, uncached on failure).
  let chamberEval: Promise<void> | null = null
  const fireChamberPrefetch = (): void => {
    if (chamberEval !== null) return
    chamberEval = (async () => {
      try {
        if (installedModulesSystem !== null) await installedModulesSystem.prefetch(CHAMBER_BOOT)
      } catch {
        // 吞掉：loud 面在 loader.create 的 create-side import 重取。
      }
    })()
  }
  // Host-graph/bundle preloading may overlap the global queue for a source with no same-id
  // predecessor; a same-id successor MUST defer it until its strict instance tail settles.
  const startExtraRows = (): Promise<ExtraModuleRow[]> => {
    // chamber prefetch 与 host-graph 取图并行；collectExtraRows 装载 extra bundle 前 await 本门。
    fireChamberPrefetch()
    // C4 安全模式：不装 extra rows（profile 客户端插件行）——不发 host-graph 图
    // 请求、不执行任何 extra bundle；chamber composite 照常启动，用户可经设置
    // 卸载坏插件后普通重启恢复（注入面见 safe-mode.ts）。
    if (safeMode) {
      if (!safeModeAnnounced) {
        safeModeAnnounced = true
        console.warn(`[chamber] 安全模式生效：跳过 extra rows 装载（${SAFE_MODE_GLOBAL}=true）；下次普通启动自动恢复`)
      }
      return Promise.resolve<ExtraModuleRow[]>([])
    }
    graphFetchAttempted = moduleSystemError === null
    const preparedGraph = graphFetchAttempted ? takePreparedSessionGraph(instanceId, sourceFingerprint) : undefined
    const promise = graphFetchAttempted
      ? collectExtraRows(instanceId, bootProxyPath(instanceId, sourceFingerprint), {
          ...(preparedGraph === undefined ? {} : { preparedGraph }),
          loadModuleBundle: (_url, row) => loadExtraRowBundle(row),
          readPluginBundle: (url: string) => readPluginBundleText(instanceId, url),
          awaitBeforeLoad: () => chamberEval ?? Promise.resolve(),
          // A retry may start before the previous queued boot settled — the generation guard covers it.
          reportDiagnostic: reportPluginDiagnostic,
          // 503 = the source is still starting; wait for it instead of booting without client plugins.
          ...(options.waitForServing === undefined ? {} : { waitForServing: options.waitForServing }),
          ...(options.retry === undefined ? {} : { retry: options.retry }),
          onGraphUnavailable: (message, kind) => {
            if (mayPublish()) graphUnavailable = { kind, message }
          },
          onGraphAnswered: () => {
            graphAnswered = true
          },
          // Covered rows' values must be captured before `dedupeCoveredRows` filters the rows
          // out; this boot's composite mounts those plugins and needs THEIR values.
          onCoveredConfig: values => {
            coveredSyncedConfig = values
          },
        })
      : Promise.resolve<ExtraModuleRow[]>([])
    // An eager source may reject before the boot continuation awaits its result below.
    void promise.catch(() => undefined)
    return promise
  }
  const eagerExtraRows =
    previousInstanceTail === undefined && previousTeardownBarrier === undefined && !hadLiveHolder
      ? startExtraRows()
      : undefined
  const tailDeadlineAt =
    previousInstanceBootStartedAt === undefined ? undefined : previousInstanceBootStartedAt + INSTANCE_TAIL_WAIT_CAP_MS
  const tailRemainingMs = previousInstanceBoot === undefined ? 0 : tailWaitRemainingMs(tailDeadlineAt, Date.now())
  const task = (
    tailRemainingMs <= 0
      ? Promise.resolve()
      : withDeadline<undefined>(
          previousInstanceBoot.then(
            () => undefined,
            () => undefined,
          ),
          { ms: tailRemainingMs, onExpire: () => undefined, scheduler: WAIT_SCHEDULER },
        ).then(() => undefined)
  ).then(async () => {
    let releasePageBoot: (() => void) | undefined
    let staleEntry: AppWebEntry | undefined
    // Hoisted so the catch arm can apply the SAME tolerated-row filter the failed-entry
    // sweep uses; it stays [] until the rows resolved, so the filter never guesses.
    let extraRows: ExtraModuleRow[] = []
    try {
      let blocked: ReturnType<typeof blockedBoot>

      /** Drain every same-id teardown and retire a live predecessor; run both before a
       *  deferred preload and after every preload (a removal may begin while in flight). */
      const retireSameIdPredecessors = async (): Promise<ShellState | undefined> => {
        while (true) {
          const barrier = instanceTeardownBarriers.get(instanceId)
          if (barrier !== undefined) {
            await barrier
            continue
          }
          blocked = blockedBoot(instanceId, gen)
          if (blocked !== undefined) {
            if (bootGenerations.get(instanceId) === gen) rejectPendingOpens(instanceId, blocked.message)
            return { instanceId, basePath, booted: false, booting: false, error: blocked.message, degraded: null }
          }
          // Defensive direct replacement: duplicate callers must retire and AWAIT a live holder.
          const previousHolder = entries.get(instanceId)
          if (previousHolder === undefined) return undefined
          entries.delete(instanceId)
          await disposeHolder(instanceId, previousHolder, 'shell replaced by a newer generation')
        }
      }

      if (eagerExtraRows !== undefined) {
        extraRows = await eagerExtraRows
      } else {
        const stopped = await retireSameIdPredecessors()
        if (stopped !== undefined) return stopped
        extraRows = await startExtraRows()
      }

      // Host boot-graph merge: the composite covers the whole official shell; client
      // plugins in the instance's profile arrive as rows the composite does not cover and
      // isolated bundles wait for the entry's Realm providers. Re-check for a
      // remove/retry that began during preload or while waiting for page admission.
      releasePageBoot = await acquirePageBoot()
      const stoppedAfterPreload = await retireSameIdPredecessors()
      if (stoppedAfterPreload !== undefined) return stoppedAfterPreload

      // Bind instance facts to THIS entry instead of page globals: configureContext runs
      // synchronously before loader/plugin materialization. perf 埋点：boot 内核即将接管。
      perfMark(PERF_MARKS.shellEntryReady, instanceId)
      // Synced Config supply (alpha.1 W4-0): the covered rows' captured values plus the
      // extra rows' wire values, published on THIS instance's ctx before any plugin
      // materializes. The composite reads it for its covered `register` calls; the
      // per-instance `internal/config` listener activates the extra rows.
      const syncedConfigValues = new Map<string, SyncedConfigValues>(coveredSyncedConfig)
      for (const row of extraRows) {
        if (row.config !== undefined) syncedConfigValues.set(row.id, row.config)
      }
      const supply = {
        values: syncedConfigValues,
        extraRowIds: new Set(extraRows.map(row => row.id)),
      }
      const syncedConfigSupply = {
        handle: undefined as ReturnType<typeof installSyncedConfigSupply> | undefined,
      }
      const deferredRows = createDeferredRowsScheduler(el, mayPublish)
      const configureContextWithSyncedConfig = (targetContext: Parameters<typeof configureContext>[0]): void => {
        configureContext(targetContext)
        targetContext.provide('chamberScheduleDeferredRows', deferredRows.schedule)
        const waitForSessionOpen = options.waitForSessionOpen
        const viewStore = options.pageViewStore
        if (viewStore)
          targetContext.provide('chamberScheduleHistoryFill', (run: () => void) =>
            scheduleTranscriptHistory(viewStore, instanceId, run),
          )
        if (waitForSessionOpen !== undefined) {
          targetContext.provide(
            'chamberSessionOpenGate',
            createSessionOpenGate(targetContext, instanceId, transport === 'local', waitForSessionOpen),
          )
        }
        syncedConfigSupply.handle = installSyncedConfigSupply(targetContext, supply)
      }
      const entry = new AppWebEntry(el, {
        loadBundle: loadModuleBundle,
        resolveAsset: resolveChamberPackageAsset,
        extraRows,
        prepareIsolatedRows: async rows => {
          const omitted = new Set<string>()
          const releaseVersion = instanceGraphRelease(instanceId)
          await Promise.all(
            rows.map(async row => {
              try {
                const [outcome] = await loadClientPluginRows(
                  instanceId,
                  [row],
                  {
                    loadBundle: () => loadExtraRowBundle(row, installedModulesSystem),
                  },
                  {
                    ordinary: 'throw',
                    timeout: 'throw',
                    reuseForeignBuilds: true,
                    ...(releaseVersion === undefined ? {} : { releaseVersion }),
                  },
                )
                if (outcome?.state === 'rev-conflict') {
                  omitted.add(row.id)
                  if (mayPublish())
                    reportPluginDiagnostic(instanceId, {
                      state: 'restart-required',
                      pluginId: row.id,
                      message: restartRequiredMessage(row.id),
                      updatedAt: Date.now(),
                    })
                } else registerExtraChunkOwners(installedModulesSystem, [row])
              } catch (error) {
                omitted.add(row.id)
                if (mayPublish() && !(error instanceof HttpBudgetUnscheduledError))
                  reportPluginDiagnostic(instanceId, {
                    state: 'bundle-load-failed',
                    pluginId: row.id,
                    message: describeThrown(error),
                    updatedAt: Date.now(),
                  })
              }
            }),
          )
          return omitted
        },
        nativeDragRegions: typeof window !== 'undefined' && window.dshChamber?.browser !== undefined,
        adaptPlugin: texturePluginAdapter(
          instanceId,
          typeof window === 'undefined' ? undefined : window.dshChamber?.sharedTexture,
        ),
        configureContext: configureContextWithSyncedConfig,
      })
      staleEntry = entry
      await entry.run()
      blocked = blockedBoot(instanceId, gen)
      if (blocked !== undefined) {
        // Registration is guarded by BOTH cancellation and current generation: a same-id
        // successor awaits this entire task, so a timed-out predecessor is fully retired.
        await teardownEntry(instanceId, entry, 'stale boot')
        // Pending opens are keyed by instance, so an old generation must not reject its
        // replacement's queued requests; if still current, they must fail loud.
        if (bootGenerations.get(instanceId) === gen) rejectPendingOpens(instanceId, blocked.message)
        return {
          instanceId,
          basePath,
          booted: false,
          booting: false,
          error: blocked.message,
          degraded: null,
        } satisfies ShellState
      }
      // chamber: run() RESOLVES on boot-chain failures by design (the official loading page
      // renders the report), but the chamber needs the failure to show its own retry/server
      // fallback. Treat a resolved-but-failed boot as a failure: dispose the entry and
      // project the error like a rejection.
      const bootFailure = entry.bootError
      if (bootFailure !== undefined) {
        // Read the failed loader entries NOW (the ctx is live until teardown) so the
        // overlay can list the same ids; guard a hostile runtimeCtx getter like every boundary.
        let failedEntries: string[] = []
        try {
          failedEntries = collectFailedEntries(entry.runtimeCtx, new Set(extraRows.map(row => row.id)))
        } catch (error) {
          console.error(`[shell] instance ${instanceId} failed-entry sweep unavailable:`, error)
        }
        await teardownEntry(instanceId, entry, 'failed boot')
        if (bootGenerations.get(instanceId) === gen) {
          rejectPendingOpens(instanceId, bootFailure)
          // 与 catch 分支同代际门控：teardown await 期间可能换代。
          perfMark(PERF_MARKS.shellBootFailed, instanceId)
        }
        return {
          instanceId,
          basePath,
          booted: false,
          booting: false,
          error: bootFailure,
          degraded: null,
          ...(failedEntries.length === 0 ? {} : { failedEntries }),
        } satisfies ShellState
      }
      // An older timed-out boot may have begun teardown while this entry ran: drain it
      // before registration so the final barrier/holder checks and entries.set are atomic.
      while (true) {
        const barrier = instanceTeardownBarriers.get(instanceId)
        if (barrier !== undefined) {
          await barrier
          continue
        }
        blocked = blockedBoot(instanceId, gen)
        if (blocked !== undefined) {
          await teardownEntry(instanceId, entry, 'superseded during registration')
          if (bootGenerations.get(instanceId) === gen) rejectPendingOpens(instanceId, blocked.message)
          return {
            instanceId,
            basePath,
            booted: false,
            booting: false,
            error: blocked.message,
            degraded: null,
          } satisfies ShellState
        }
        const displacedHolder = entries.get(instanceId)
        if (displacedHolder === undefined || displacedHolder.entry === entry) break
        entries.delete(instanceId)
        await disposeHolder(instanceId, displacedHolder, 'shell replaced during registration')
      }
      const settled: ShellState = {
        instanceId,
        basePath,
        booted: true,
        booting: false,
        error: null,
        degraded: graphUnavailable === null ? null : { kind: graphUnavailable.kind, message: graphUnavailable.message },
        ...(graphFetchAttempted ? { graphAnswered } : {}),
      }
      const holder: ShellHolder = {
        entry,
        activeDispatchCancels: new Set(),
        serial,
        onState,
        onRepublish: options.onRepublish,
        lastState: settled,
      }
      entries.set(instanceId, holder)
      // A verdict stashed while this boot was loading; the serial check keeps a dead incarnation out.
      const pending = pendingDegrades.get(instanceId)
      if (pending !== undefined) {
        pendingDegrades.delete(instanceId)
        if (pending.serial === serial) reportSettledDegrade(instanceId, pending.report, serial)
      }
      // 注册成功即清旧阈值：同 id 尾已让前代完成/被判 superseded，current-generation
      // 门覆盖 await 期间被新代取代的情形；残留阈值只会扩大 Map。
      cancelledBoots.delete(instanceId)
      flushPendingOpens(instanceId)
      // Live client-plugin graph sync: armed only for a boot whose host graph ANSWERED,
      // in normal mode, with an HMR transport available. The holder owns the subscription;
      // a successor boot or disposal disarms it (see the boot-entry fence above and
      // disposeHolder).
      const pluginEventsSubscribe =
        options.pluginEventsSubscribe === undefined ? subscribeHmrPluginEvents : options.pluginEventsSubscribe
      if (
        graphAnswered &&
        !safeMode &&
        installedModulesSystem !== null &&
        readLiveSyncEnabled() &&
        pluginEventsSubscribe !== null
      ) {
        // 机会性通道：arm 自身的失败绝不把已 settle 的 boot 变成失败。
        try {
          const liveCtx = entry.runtimeCtx
          const liveLoader = readLiveLoaderFace(liveCtx)
          if (liveLoader !== undefined && liveCtx !== undefined) {
            const modules = installedModulesSystem
            holder.liveSync = startLiveGraphSync({
              sourceId: instanceId,
              basePath: bootProxyPath(instanceId, sourceFingerprint),
              initialRows: extraRows,
              loader: liveLoader,
              registerChunkOwners: rows => {
                registerExtraChunkOwners(modules, rows)
              },
              removeChunkOwners: ids => {
                removeExtraChunkOwners(modules, ids)
              },
              loadBundle: (_url, row) => loadExtraRowBundle(row, modules),
              realmProviderIds: ISOLATED_REALM_PROVIDER_ROWS,
              // A row the live graph adds later must be known to the per-instance supply
              // BEFORE its entry materializes, or the internal/config listener (which only
              // activates boot-known extra ids) lets a config-consuming plugin mount without
              // its reference object — the silent-empty-shell failure W4-0 removed.
              registerSyncedConfigRow: (id, config) => {
                syncedConfigSupply.handle?.register(id, config as SyncedConfigValues | undefined)
              },
              updateSyncedConfigRow: (id, config) => {
                syncedConfigSupply.handle?.update(id, config)
              },
              forgetSyncedConfigRow: id => {
                syncedConfigSupply.handle?.forget(id)
              },
              diagnostics: {
                read: () => chamberBridge.getPluginDiagnostics()[instanceId],
                write: record => {
                  reportPluginDiagnostic(instanceId, record)
                },
              },
              publishClientSync: clientSync.publish,
              isCurrent: () => entries.get(instanceId) === holder && mayPublish(),
              fiberIsActive: fiber => fiber?.state === FIBER_STATE.ACTIVE,
              // A terminal fiber can never activate: live drops the entry and retries via the
              // next frame's add, so a boot-tolerated apply failure reports its real error
              // instead of "mount but inactive" forever (boot-tolerance.ts owns the verdict).
              fiberIsTerminal: fiber =>
                fiber?.state === FIBER_STATE.FAILED ||
                fiber?.state === FIBER_STATE.DISPOSED ||
                fiber?.state === FIBER_STATE.UNLOADING,
              // The SHELL binds THIS instance's runtime ctx: one authenticated
              // `pluginEvents/follow` stream per shell, mounted from the HMR client's own
              // generated Remote contribution and gated by remoteAccess (upstream's gate).
              // The stream owns reconnection; this holder owns arm/disarm only.
              subscribePluginGraph: handlers => pluginEventsSubscribe(liveCtx, handlers, options.pluginEventsSeams),
            })
          }
        } catch (error) {
          console.error(`[shell] instance ${instanceId} live plugin sync failed to arm:`, error)
        }
      }
      // perf 埋点：该实例 shell 成功 settle（真实 UI 可用的最近似点）。
      perfMark(PERF_MARKS.shellSettled, instanceId)
      deferredRows.settle()
      return settled
    } catch (reason) {
      const message = describeThrown(reason)
      // catch 兜底：run() 不拒绝（失败经 bootError 上浮），但构造期/挂载期的同步异常
      // 仍可能在此抛出且 live ctx 已存在。先 dispose（移除 boot DOM / 卸载 root），重试
      // 才能干净重 boot；读取失败清单与 try 分支同规矩（teardown 前读、try 包裹、
      // 容忍集合来自已解析的 extra rows）。
      let caughtFailedEntries: string[] = []
      const toleratedExtraRows = new Set(extraRows.map(row => row.id))
      try {
        caughtFailedEntries = collectFailedEntries(staleEntry?.runtimeCtx, toleratedExtraRows)
      } catch (error) {
        console.error(`[shell] instance ${instanceId} failed-entry sweep unavailable:`, error)
      }
      // A host-graph throw lands BEFORE AppWebEntry exists, so the live-loader sweep above
      // has nothing to read; the BootLoadError carries the failed ids itself. Tolerated
      // extra rows stay excluded (their failure degrades instead of failing the boot).
      for (const id of failedIdsFromThrown(reason, toleratedExtraRows)) {
        if (!caughtFailedEntries.includes(id)) caughtFailedEntries.push(id)
      }
      if (staleEntry !== undefined) {
        const registered = entries.get(instanceId)
        if (registered?.entry === staleEntry) {
          entries.delete(instanceId)
          await disposeHolder(instanceId, registered, 'boot failed after registration')
        } else {
          await teardownEntry(instanceId, staleEntry, 'boot exception')
        }
      }
      // 失败的旧代不能清掉新代排队的 opens；只有仍为 current 的失败 boot 才拥有该队列，
      // 才打失败 perf 标记。
      if (bootGenerations.get(instanceId) === gen) {
        rejectPendingOpens(instanceId, message)
        perfMark(PERF_MARKS.shellBootFailed, instanceId)
      }
      // The failure overlay owns the surface; a stashed verdict must not linger.
      pendingDegrades.delete(instanceId)
      return {
        instanceId,
        basePath,
        booted: false,
        booting: false,
        error: message,
        degraded: null,
        ...(caughtFailedEntries.length === 0 ? {} : { failedEntries: caughtFailedEntries }),
      } satisfies ShellState
    } finally {
      releasePageBoot?.()
    }
  })
  const instanceTail = task.then(
    () => undefined,
    () => undefined,
  )
  instanceBootTails.set(instanceId, instanceTail)
  instanceBootStartedAt.set(instanceId, Date.now())
  void instanceTail.then(() => {
    if (instanceBootTails.get(instanceId) === instanceTail) {
      instanceBootTails.delete(instanceId)
      instanceBootStartedAt.delete(instanceId)
    }
    scheduleInstanceLifecycleOwnerCleanup(instanceId)
  })
  return task
}

function blockedBoot(instanceId: string, gen: number): { superseded: boolean; message: string } | undefined {
  const currentGeneration = bootGenerations.get(instanceId)
  const superseded = currentGeneration !== gen
  if (superseded) {
    return { superseded: true, message: `shell boot superseded by generation ${currentGeneration ?? 'none'}` }
  }
  if ((cancelledBoots.get(instanceId) ?? 0) >= gen) {
    return { superseded: false, message: 'shell disposed (instance left ready)' }
  }
  return undefined
}

/**
 * Absolute cap on a same-id predecessor that never settles. The strict per-id tail must
 * stay (releasing early would let a late abandoned boot register over its successor), but
 * an unbounded wait pins the id forever. Two boot budgets: past a slow-but-healthy
 * predecessor and below the App's 135s harvest-abandon cap.
 */
export const INSTANCE_TAIL_WAIT_CAP_MS = BOOT_TIMEOUT_MS * 2

/**
 * Remaining wait for a same-id predecessor. All successors share the ABSOLUTE deadline
 * (predecessor start + cap) instead of arming a fresh cap each — otherwise a retry at the
 * abandon cap would wait a whole extra cap.
 */
export function tailWaitRemainingMs(deadlineAt: number | undefined, now: number): number {
  if (deadlineAt === undefined) return INSTANCE_TAIL_WAIT_CAP_MS
  return Math.max(0, deadlineAt - now)
}

/**
 * Request opening one session: schedule dispatch when the shell already booted, else queue
 * for the boot-settle flush. Resolves once the runtime accepted the open (the sessions face and
 * the official view owner may still be activating after settle; dispatch polls up to 8s,
 * and a pre-boot request keeps its original 68s total deadline across the flush).
 */
export function openInstanceSession(instanceId: string, sessionId: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  const previous = lastRequestedSession.get(instanceId)
  if (previous?.sessionId === sessionId && previous.signal === signal && previous.task !== undefined)
    return previous.task
  const request: { sessionId: string; signal: AbortSignal | undefined; task?: Promise<void> } = { sessionId, signal }
  lastRequestedSession.set(instanceId, request)
  const isCurrent = () => !signal?.aborted && lastRequestedSession.get(instanceId) === request
  const holder = entries.get(instanceId)
  const task =
    holder === undefined
      ? pendingOpens.enqueue(instanceId, sessionId, isCurrent, signal)
      : dispatchOpen(instanceId, holder, sessionId, undefined, isCurrent, signal)
  request.task = task
  const clearTask = () => {
    delete request.task
  }
  void task.then(clearTask, clearTask)
  return task
}

export function currentSessionFace(instanceId: string, fingerprint?: string): SessionsLoose | undefined {
  try {
    const ctx = entries.get(instanceId)?.entry.runtimeCtx
    if (fingerprint !== undefined && ctx?.get('chamberSourceFingerprint', false) !== fingerprint) return undefined
    return ctx?.sessions as unknown as SessionsLoose | undefined
  } catch {
    return undefined
  }
}

/** A hidden source can cold-start only when its live UI owns no protected state. */
export function mayReleaseIdleInstance(instanceId: string): boolean {
  const holder = entries.get(instanceId)
  if (
    holder?.lastState?.booted !== true ||
    holder.lastState.degraded !== null ||
    holder.activeDispatchCancels.size !== 0 ||
    lastRequestedSession.get(instanceId)?.task !== undefined
  )
    return false
  const ctx = holder.entry.runtimeCtx
  return ctx !== undefined && canReleaseIdleView(ctx)
}

/** Only the official input resolver may initialize the real, retained session editor. */
export function offerInstanceDraft(
  target: { sourceId: string; fingerprint: string; navigation: AbortSignal },
  sessionId: string,
  text: string,
): boolean {
  try {
    const ctx = entries.get(target.sourceId)?.entry.runtimeCtx
    if (!ctx || ctx.get('chamberSourceFingerprint', false) !== target.fingerprint) return false
    const sessions = ctx.get('sessions', false) as { binding(id: string): unknown } | undefined
    const binding = sessions?.binding(sessionId)
    const conversation = ctx.get('conversation', false) as
      | {
          input: {
            requestDraftInitialization(binding: unknown, options: { prompt: string; whenDraftExists: 'keep' }): string
          }
        }
      | undefined
    return (
      !!binding &&
      !target.navigation.aborted &&
      conversation?.input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'keep' }) === 'applied'
    )
  } catch {
    return false
  }
}

/** Session data kept by the current shell can present with its composer. */
export function sourceRetainsOpenSession(instanceId: string, fingerprint: string, sessionId: string): boolean {
  const holder = entries.get(instanceId)
  if (holder?.lastState?.booted !== true || holder.activeDispatchCancels.size !== 0) return false
  try {
    const ctx = holder.entry.runtimeCtx
    return (
      ctx?.get('chamberSourceFingerprint', false) === fingerprint &&
      sessionOpenState(ctx.sessions as unknown as SessionsLoose, sessionId) === 'open'
    )
  } catch {
    return false
  }
}

/** The stable object published by the mounted connection changes on every handshake,
 * including when a shell is rebuilt for the same source id. */
export function readInstanceConnectionGeneration(instanceId: string, fingerprint: string): object | undefined {
  try {
    const ctx = entries.get(instanceId)?.entry.runtimeCtx as
      | {
          chamberSourceFingerprint?: string
          connection?: { generation: { getSnapshot(): object | undefined } }
        }
      | undefined
    return ctx?.chamberSourceFingerprint === fingerprint ? ctx.connection?.generation.getSnapshot() : undefined
  } catch {
    return undefined
  }
}

/** The page-level recovery seat reads the same concrete session as the header seat. */
export function readInstanceSessionStreamHealth(
  instanceId: string,
  sessionId: string,
): {
  openState: 'cold' | 'loading' | 'open' | 'error'
  openInFlight: boolean | undefined
  resyncInFlight: boolean
  resyncAvailable: boolean
  /**
   * The header's automatic heal is usable for this target. rc.2: the header
   * executes the concrete per-session `resync()`, so this is the same presented
   * target + reachable-face read as `resyncAvailable`; `false` leaves the error
   * to the page's bounded delivery resync.
   */
  healRoute: boolean
} | null {
  const sessions = currentSessionFace(instanceId)
  const openState = sessionOpenState(sessions, sessionId)
  if (openState === undefined) return null
  const resyncAvailable = hasSessionStreamResync(sessions, sessionId)
  return {
    openState,
    openInFlight: sessionOpenInFlight(sessions, sessionId),
    resyncInFlight: sessionStreamResyncInFlight(sessions, sessionId),
    resyncAvailable,
    healRoute: resyncAvailable,
  }
}

export function rebuildInstanceSessionStream(instanceId: string, sessionId: string): boolean {
  return resyncSessionStream(currentSessionFace(instanceId), sessionId)
}

/** Boot settled: dispatch every queued open without resetting its original
 * 68s total deadline; only the remaining budget (capped at 8s) is available. */
function flushPendingOpens(instanceId: string): void {
  const holder = entries.get(instanceId)
  if (holder === undefined) return
  pendingOpens.flush(instanceId, (sessionId, deadline, isCurrent, signal) =>
    dispatchOpen(instanceId, holder, sessionId, deadline, isCurrent, signal),
  )
}

/** Boot failed: the queued opens can never dispatch — drop them loud. */
function rejectPendingOpens(instanceId: string, message: string): void {
  const error = new Error(`实例 ${instanceId} 无法打开会话：${message}`)
  const count = pendingOpens.reject(instanceId, error)
  if (count > 0)
    console.error(`[shell] instance ${instanceId} failed to boot; ${count} queued session open(s) dropped: ${message}`)
}

/** The official view owner's navigation entry point (the ui-workspace service). */
interface SessionViewNavigation {
  /** Present `target`: retain it as the main view and release the replaced reference. */
  openSession(target: string): void
}

/**
 * Read the instance ctx's official view-owner service without tripping a
 * not-yet-registered Cordis proxy: a missing service must stay on the transient
 * poll path (the ui-workspace first-screen row activates after the session
 * controller, so the face can be absent while ctx.sessions already reads).
 */
function readSessionViewNavigation(ctx: object): SessionViewNavigation | undefined {
  // REFLECT-ONLY, never the direct property: the real cordis service lookup is a
  // throwing proxy for an absent service, so a direct `ctx.uiWorkspace` read can
  // blow up while the ui-workspace row is still activating. The non-throwing
  // `reflect.get(name, false)` form is the one supported read; a ctx that exposes
  // no reflect face has no readable service and stays on the transient poll path.
  const reflect = (ctx as { reflect?: { get?(name: string, strict?: boolean): unknown } }).reflect
  if (reflect?.get === undefined) return undefined
  const found = reflect.get('uiWorkspace', false)
  if (found === null || found === undefined || typeof found !== 'object') return undefined
  const candidate = found as { openSession?: unknown }
  return typeof candidate.openSession === 'function' ? (candidate as SessionViewNavigation) : undefined
}

/**
 * Dispatch one open through one EXACT settled holder/runtime ctx. The boot settle waits
 * only on entry ROOT fibers, so ctx.sessions (a child fiber behind async api-remotes
 * mounts) and the ui-workspace view owner can register after the holder exists; the poll
 * covers both faces plus list visibility within the same deadline, with distinct terminal
 * reports. Every retry and the final openSession call re-check holder identity; teardown
 * cancels the poller.
 *
 * Presentation itself stays with the OFFICIAL view owner: ui-workspace retains the
 * presented session with source 'mainView' and releases the reference it replaced — that
 * is what the UI renders and what the health probe reads. The chamber shell only routes
 * the request; it holds no second main-view reference and mirrors no "current".
 */
function dispatchOpen(
  instanceId: string,
  holder: ShellHolder,
  sessionId: string,
  queuedDeadline?: number,
  isCurrent?: () => boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const deadline = Math.min(queuedDeadline ?? Number.POSITIVE_INFINITY, Date.now() + OPEN_WAIT_MS)
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let observedList: unknown
    let unsubscribeList: (() => void) | undefined

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      unsubscribeList?.()
      unsubscribeList = undefined
      signal?.removeEventListener('abort', succeed)
      holder.activeDispatchCancels.delete(cancel)
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const succeed = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    const cancel: DispatchCancel = error => fail(error)
    holder.activeDispatchCancels.add(cancel)
    signal?.addEventListener('abort', succeed, { once: true })

    // Whether each runtime face was EVER observed, to pick the terminal report.
    let serviceSeen = false
    let viewSeen = false

    const timeout = (): void => {
      // One last guarded read: a face may have registered inside the final
      // OPEN_RETRY_MS window — never blame boot readiness for one present by deadline.
      if (!serviceSeen || !viewSeen) {
        try {
          const runtimeCtx = holder.entry.runtimeCtx
          if (!serviceSeen) serviceSeen = runtimeCtx?.sessions !== undefined
          if (!viewSeen && runtimeCtx !== undefined) {
            viewSeen = readSessionViewNavigation(runtimeCtx) !== undefined
          }
        } catch {
          // Swallow: the deadline report stands on the observed attempts.
        }
      }
      fail(
        new Error(
          serviceSeen
            ? viewSeen
              ? `会话 ${sessionId} 未出现在实例会话列表中（等待超时）`
              : `实例会话导航服务不可用（boot 未完全就绪）：会话 ${sessionId} 未打开`
            : `实例会话服务不可用（boot 未完全就绪）：会话 ${sessionId} 未打开`,
        ),
      )
    }

    /** Schedule the next poll inside the remaining budget; at the deadline the report fires. */
    const scheduleRetry = (): void => {
      if (settled) return
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        timeout()
        return
      }
      timer = setTimeout(attempt, Math.min(OPEN_RETRY_MS, remaining))
    }

    const attempt = (): void => {
      timer = undefined
      if (settled) return
      if (entries.get(instanceId) !== holder) {
        fail(new Error(`实例 ${instanceId} shell 已失效，会话 ${sessionId} 未打开`))
        return
      }
      // 被取代的请求不得再开：同一来源的 open 是「最后意图胜出」流，官方
      // ui-workspace.openSession 只是普通 select，一个已离开的旧请求会把壳翻回旧会话
      //（连点两个会话可见抖动）。
      // 静默 resolve：被放弃的请求不是失败，失败面归最新那次请求。
      if (isCurrent?.() === false) {
        succeed()
        return
      }
      if (Date.now() >= deadline) {
        timeout()
        return
      }
      let sessions: NonNullable<AppWebEntry['runtimeCtx']>['sessions'] | undefined
      let navigation: SessionViewNavigation | undefined
      try {
        // runtimeCtx is shell-owned, but Cordis lookup may be a throwing proxy: same boundary.
        const runtimeCtx = holder.entry.runtimeCtx
        sessions = runtimeCtx?.sessions
        navigation = runtimeCtx === undefined ? undefined : readSessionViewNavigation(runtimeCtx)
      } catch (err) {
        fail(new Error(describeThrown(err)))
        return
      }
      if (sessions === undefined) {
        // TRANSIENT, not terminal: the settle only waits on ROOT fibers while ctx.sessions
        // arrives with the session-controller CHILD fiber (after async api-remotes mounts).
        // Poll service readiness on the same cadence/budget as the list wait.
        scheduleRetry()
        return
      }
      serviceSeen = true
      if (navigation === undefined) {
        // TRANSIENT too: the official ui-workspace row activates after the controller;
        // the same poll covers its Service registration.
        scheduleRetry()
        return
      }
      viewSeen = true
      let listed = false
      try {
        const list = sessions.list
        listed = list?.getSnapshot()?.byId?.[sessionId] !== undefined
        if (!listed && list !== observedList) {
          unsubscribeList?.()
          observedList = list
          unsubscribeList = list?.subscribe?.(() => {
            if (timer === undefined || observedList !== list) return
            try {
              if (list.getSnapshot()?.byId?.[sessionId] === undefined) return
            } catch (err) {
              fail(new Error(describeThrown(err)))
              return
            }
            clearTimeout(timer)
            timer = undefined
            // Keep navigation outside the official list's synchronous notification.
            queueMicrotask(attempt)
          })
        }
      } catch (err) {
        fail(new Error(describeThrown(err)))
        return
      }
      if (listed) {
        // getSnapshot() is external synchronous code and may re-enter teardown; re-check now.
        if (entries.get(instanceId) !== holder) {
          fail(new Error(`实例 ${instanceId} shell 已失效，会话 ${sessionId} 未打开`))
          return
        }
        if (isCurrent?.() === false) {
          succeed()
          return
        }
        if (Date.now() >= deadline) {
          timeout()
          return
        }
        try {
          // Presentation belongs to the OFFICIAL view owner: it retains the target as
          // 'mainView' (starting its shared open) and releases the reference it replaced,
          // so the chamber keeps no second main-view reference and no "current" mirror.
          navigation.openSession(sessionId)
          succeed()
        } catch (err) {
          fail(new Error(describeThrown(err)))
        }
        return
      }
      scheduleRetry()
    }
    // Register dispatch/cancellation immediately, but keep the official view
    // owner off the sidebar click stack and independent of a paint opportunity.
    queueMicrotask(attempt)
  })
}

/**
 * Register one async work item into the id-local teardown barrier (serialized per id;
 * rejections are the caller's problem — this only sequences). A successor boot awaits
 * the barrier, so holder-owned work (entry dispose, live-sync join) must land here.
 */
function registerTeardownBarrier(instanceId: string, work: Promise<void>): Promise<void> {
  const prior = instanceTeardownBarriers.get(instanceId) ?? Promise.resolve()
  const barrier = Promise.all([prior, work]).then(() => undefined)
  instanceTeardownBarriers.set(instanceId, barrier)
  void barrier.then(() => {
    if (instanceTeardownBarriers.get(instanceId) === barrier) instanceTeardownBarriers.delete(instanceId)
    scheduleInstanceLifecycleOwnerCleanup(instanceId)
  })
  return barrier
}

/** Register one async teardown into the id-local barrier; rejections are loud but contained
 * so a broken disposer cannot wedge every future boot for that source. */
function teardownEntry(instanceId: string, entry: AppWebEntry, reason: string): Promise<void> {
  let ownTeardown: Promise<void>
  try {
    ownTeardown = Promise.resolve(entry.dispose()).catch(error => {
      console.error(`[shell] async dispose of instance ${instanceId} (${reason}) rejected:`, error)
    })
  } catch (error) {
    console.error(`[shell] dispose of instance ${instanceId} (${reason}) threw:`, error)
    ownTeardown = Promise.resolve()
  }
  return registerTeardownBarrier(instanceId, ownTeardown)
}

/**
 * The cordis loader face the live reconciler drives. Read through a guard: a hostile
 * runtimeCtx getter must not turn a settled boot into a failure, and a ctx without a
 * loader (pre-materialization shapes) simply keeps live sync off.
 */
function readLiveLoaderFace(ctx: unknown): LiveLoaderFace | undefined {
  try {
    const loader = (ctx as { loader?: LiveLoaderFace } | undefined)?.loader
    return loader === undefined || loader === null ? undefined : loader
  } catch {
    return undefined
  }
}

/** A registered context retains state when the startup veil is dismissed. */
export function hasRegisteredInstanceShell(instanceId: string): boolean {
  return entries.has(instanceId)
}

/** Invalidate all holder-owned dispatches before disposing its runtime ctx. */
function disposeHolder(instanceId: string, holder: ShellHolder, reason: string): Promise<void> {
  const error = new Error(`实例 ${instanceId} 无法打开会话：${reason}`)
  for (const cancel of [...holder.activeDispatchCancels]) cancel(error)
  holder.activeDispatchCancels.clear()
  // 同步撤活插件同步（关通道 + 上栅栏），在飞 pass 并入同一 id 屏障；再 dispose ctx。
  if (holder.liveSync !== undefined) {
    registerTeardownBarrier(instanceId, holder.liveSync.disarm())
  }
  return teardownEntry(instanceId, holder.entry, reason)
}

/**
 * Tear down ONE instance's shell (the source was REMOVED from the registry, or the
 * resident policy releases a shell: manual/hard-cap/pressure/abandon): dispose the AppWebEntry and drop the
 * entry and pending/active opens; async ctx teardown becomes an id-local barrier a re-added
 * source must await, and a queued/in-flight boot is cancelled on settle (cancelledBoots).
 * The container div is React's to remove. Connection state never reaps a shell.
 */
export function disposeInstanceShell(instanceId: string): void {
  if (preparedSessionGraph?.sourceId === instanceId) preparedSessionGraph.cancel.abort()
  // Cancel through the generation current at disposal time: a live holder does not imply
  // there is no newer queued/in-flight same-id boot, and a missing threshold would let it
  // resurrect a removed source after this holder is torn down.
  const currentGeneration = bootGenerations.get(instanceId) ?? 0
  cancelledBoots.set(instanceId, Math.max(cancelledBoots.get(instanceId) ?? 0, currentGeneration))
  // The record retires with the source: a same-id re-add is a new generation, and its
  // first open must not be judged as superseded by the previous incarnation's last request.
  lastRequestedSession.delete(instanceId)
  // The boot binding belongs to the shell lifetime: a disposed id has no boot capability fact,
  // so a later roster commit cannot plan a remount for it (a re-add boots from its own row).
  bootTransports.delete(instanceId)
  // The release fact is one boot generation's: the next boot records its own.
  forgetInstanceGraphRelease(instanceId)
  const holder = entries.get(instanceId)
  if (holder !== undefined) {
    entries.delete(instanceId)
    void disposeHolder(instanceId, holder, 'shell disposed (instance left ready)')
  }
  rejectPendingOpens(instanceId, 'shell disposed (instance left ready)')
  scheduleInstanceLifecycleOwnerCleanup(instanceId)
}

/**
 * Tear down every mounted shell (window unload / crash screen). In-flight or queued boots
 * must also be cancelled: a boot settling after this call would re-register its entry and
 * either overwrite a retry's fresh entry (leaking its ctx) or double-root the container.
 */
export function disposeAllShells(): void {
  preparedSessionGraph?.cancel.abort()
  // Invalidate every identity before any teardown can re-enter dispatch; holders reject synchronously.
  const holders = [...entries]
  entries.clear()
  for (const [instanceId, holder] of holders) {
    evictHttpBudgetSource(instanceId)
    forgetInstanceGraphRelease(instanceId)
    void disposeHolder(instanceId, holder, 'all shells disposed')
    scheduleInstanceLifecycleOwnerCleanup(instanceId)
  }
  for (const [instanceId, gen] of bootGenerations) {
    cancelledBoots.set(instanceId, gen)
    // Page teardown also drops a booting source's never-dispatched requests
    // (the entry loop above only covers mounted holders).
    evictHttpBudgetSource(instanceId)
    forgetInstanceGraphRelease(instanceId)
    scheduleInstanceLifecycleOwnerCleanup(instanceId)
  }
  lastRequestedSession.clear()
  bootTransports.clear()
  pendingOpens.rejectAll(new Error('全部实例 shell 已释放，排队的会话未打开'))
}

/**
 * Replace one instance's generation on explicit user action, a mounted degraded
 * view or stuck authority evidence. The page recovery owner admits the new handshake.
 * The caller tag is required for forensics. The
 * success line is INSPECTOR-LIVE only (console.warn is not captured by the desktop
 * console ring, which keeps error level); the durable trail stays the carrier's
 * `dsh-chamber:stream-forensics` facts plus the control-plane's WS close line.
 */
export function reconnectInstanceConnection(instanceId: string, reason: 'fallback' | 'authority' | 'manual'): boolean {
  const holder = entries.get(instanceId)
  if (holder === undefined) return false
  try {
    const ctx = holder.entry.runtimeCtx
    if (ctx === undefined) return false
    // Shape-typed: the ambient cordis module only declares the sessions face, so read the
    // connection service through its minimal surface instead of extending vendor-modules.d.ts.
    const connection = (ctx as { connection?: { reconnect(): void } }).connection
    if (typeof connection?.reconnect !== 'function') return false
    connection.reconnect()
    try {
      console.warn(`[renderer] connection reconnect: ${instanceId} (${reason})`)
    } catch {
      /* logging never decides the reconnect outcome */
    }
    // ConnectionHandle.reconnect() is a silent no-op with no owner (deep no-op still reports
    // true here); unreachable for this caller.
    return true
  } catch (error) {
    console.error(`[shell] instance ${instanceId} reconnect failed: ${describeThrown(error)}`)
    return false
  }
}
