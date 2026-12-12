/**
 * Per-instance host boot-graph merge: the composite bundle registers the whole
 * official dsh client shell, so a boot needs no host graph EXCEPT the client
 * plugins (`dsh.client` packages) in the instance profile — their rows are
 * missing and their bundles load at runtime. The host composes the same graph it
 * would inject as `window.__DSH_BOOT__`; the chamber frontend fetches it via the
 * reverse proxy, drops the covered rows, and preloads ordinary bundles before
 * the AppWebEntry is constructed. Isolated rows join during the entry's boot.
 * Trust boundary (declared): remote client bundles execute in the local renderer
 * (the official model); a plugin missing its built `./client` bundle fails loud,
 * never silently dropped. Wire shapes: upstream manifest.ts helpers plus the
 * authoritative control-plane rpc-envelope.ts via the shared browser kernel.
 */

import { CHAMBER_COVERED_FACTORY_IDS, CHAMBER_COVERED_IDS, SEED_PLATFORM_IDS } from './chamber-covered.ts'
import { graphGapKindFor, type GraphGapKind } from './source-readiness.ts'
import type { SyncedConfigValues } from './synced-config.ts'
import { BundlePatchRefusal } from './patched-bundle-load.ts'
// Boot-graph wire validators are UPSTREAM's own — never hand-rolled — imported
// by real-source relative path because the renderer has no install-tree copy
// and plain-node tests must resolve the real module without a bundler.
// Keep the local parse LOOSER than upstream's — see the fetchHostGraph comment.
import {
  isClientIsolation,
  optionalStringArray,
  parseClientIsolation,
  stripClientSuffix,
} from '../../../vendor/harness-packages/@deepseek-ai/dsh-client-modules/src/client/manifest.ts'

/** Wire mode of the alpha.3 `isolation` field (mirror of the vendor union; `isClientIsolation` validates). */
type ClientIsolation = 'script' | 'style' | 'scriptandstyle'
/** Decoded flags, inferred from upstream's own decoder so the shapes cannot drift. */
type ClientIsolationFlags = ReturnType<typeof parseClientIsolation>

import type { PluginGraphDiagnostic, PluginGraphDiagnosticState } from '@dsh-chamber/dsh-chamber-client-core'
import { observePageScheduling, recordEvidence } from '@dsh-chamber/dsh-chamber-client-core'
import { classifyObservation, isAdmissible } from '@dsh-chamber/dsh-stream-state'
import { postUnary, type UnaryPostOutcome } from '@dsh-chamber/dsh-chamber-client-core/wire-common'
import {
  HttpBudgetUnscheduledError,
  httpBudgetLaneFor,
  httpBudgetLeaseFor,
  httpBudgetSourceIdFromProxyPath,
  runWithHttpBudget,
} from '@dsh-chamber/dsh-chamber-client-core/http-budget'
// Envelope classification SINGLE SOURCE, also consumed by client-core's
// plugin-graph-recheck.ts: boot and self-heal verdicts for the same wire answer
// can never drift.
import {
  classifyPluginGraphOutcome,
  graphEntryImmediatelyMessage,
  graphEntryLabel,
  wrapGraphTransportFailure,
  type PluginGraphBaseEntry,
  type PluginGraphRelease,
} from '@dsh-chamber/dsh-chamber-client-core/plugin-graph-classify'
// Page-level client-plugin load kernel: the boot path and the settings bridge
// share ONE implementation of combo/id bookkeeping, timeout tombstones and
// rev-conflict facts; resolved through the client-core face.
import {
  clientPluginRowClaim,
  clientPluginRowOwner,
  clientPluginRowRelease,
  dedupeCoveredRows,
  isReleasePublishedPluginId,
  loadClientPluginRows,
  recordInstanceGraphRelease,
  scanClientPluginRowConflicts,
  type ClientRowOutcome,
} from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'

/** One composed client entry row (mirror of upstream WebBootEntry): bundle urls
 *  use the single-id combo form; the graph's multi-id combo BATCHES are ignored
 *  (the fetch reads `entries` only). */
export interface HostGraphRow {
  id: string
  /** Bundle endpoint in the pin's single-id combo form, document-relative
   *  ('plugins/??<id>/client.js&rev=<rev>'; 0.1.6 and earlier were host-root-relative).
   *  Both shapes are accepted — see normalizeBundleUrl below. */
  url: string
  /** Opaque cache-busting build revision, NOT a content hash: the pinned host
   *  derives it from the bundle file's filesystem metadata (mtimeMs/ctimeMs/size —
   *  dsh-client-modules `artifactRevision`), so replacing/rebuilding that file
   *  invalidates its URL while a plain restart does not (an untouched bundle keeps
   *  its rev, so bundle urls stay valid). Two INDEPENDENT installs of the same
   *  bytes usually differ (ctime), while two hard links to one file share it. */
  rev: string
  /** Package-name dependency edges, informational. */
  inject?: string[]
  /** Exact non-inject module requests of this row (WebBootEntry.external):
   *  specifiers the bundle requires beyond its `inject` edges. Load-bearing: a
   *  request onto a covered id that no registration answers (no first-screen
   *  factory, not kernel-adopted) is an unsatisfiable edge this merge must name,
   *  not drop. */
  external?: string[]
  /** Stage-one prefetch mark from the host graph. */
  immediately?: boolean
  /** Browser-synced values of the row's top-level volatile Config fields, secrets removed
   *  (alpha.1 wire field; omitted when the Host ships none). Carried for BOTH the covered and
   *  the kept rows: covered rows are filtered out of the merge but their values are the only
   *  source for the composite's synced-config supply (`synced-config.ts`). */
  config?: SyncedConfigValues
  /** Requested script/style isolation, decoded by the upstream manifest parser. */
  isolation?: ClientIsolation
}

/** One extra module row handed to the boot kernel (mirror of the vendor
 *  BootModuleRow): `initialUrl` equals `url` (the merge preloads each entry's
 *  own combo), `inject` stays empty (the composite covers the shell), and
 *  `external` records the specifiers the factory will `require` from the module
 *  table at materialization — what {@link findUnsatisfiableExternalDependencies}
 *  judges. */
export interface ExtraModuleRow {
  id: string
  url: string
  initialUrl: string
  rev: string
  /** Script/style isolation flags (required by the vendor `BootModuleRow` contract:
   *  `arriveScript` reads `row.isolation.script` before the factory short-circuit). */
  isolation: ClientIsolationFlags
  inject: string[]
  external: string[]
  /** The row's raw synced-config values (wire shape); the MOUNT path wraps them into a
   *  per-field reference object (`synced-config.ts` createSyncedConfigActivation). */
  config?: SyncedConfigValues
}

// Envelope shape is AUTHORITATIVE in packages/control-plane/src/rpc-envelope.ts:
// the browser builds the client-request half via the shared kernel and
// classifies responses locally; any contract change lands there first, then
// mirrors here.

class HostGraphChannelError extends Error {
  readonly diagnosticState: Extract<PluginGraphDiagnosticState, 'not-injected' | 'graph-unreachable'>

  constructor(
    diagnosticState: Extract<PluginGraphDiagnosticState, 'not-injected' | 'graph-unreachable'>,
    message: string,
  ) {
    super(message)
    this.name = 'HostGraphChannelError'
    this.diagnosticState = diagnosticState
  }
}

class HostGraphTransportError extends Error {
  readonly schedulingGap: boolean

  constructor(error: unknown, schedulingGap: boolean) {
    super(wrapGraphTransportFailure(error))
    if (error instanceof Error) this.name = error.name
    this.schedulingGap = schedulingGap
  }
}

/**
 * Fetch the instance's host boot graph over the reverse proxy. Resolves the
 * composed `entries` rows, or null when the instance is not ready yet (proxy
 * 503 `instance_unavailable`; callers treat it as 'no extra plugins').
 * Everything else fails LOUD: transport errors, non-2xx and malformed
 * envelopes/rows all throw — a wrong graph is a boot hazard, not a candidate
 * for guesswork. The parse is deliberately LOOSER than upstream's
 * `parseBootManifest` (which also requires `batches` and one initial-load batch
 * per entry): the chamber reads `entries` only and ignores the graph batches;
 * everything it DOES check is upstream's own check.
 */

/** The page budget refused the boot fetch: nothing was attempted and the source
 *  got no chance to answer — never a graph gap (review round 3). */
class HostGraphNotAttemptedError extends Error {
  readonly name = 'HostGraphNotAttemptedError'
}

/** One answered boot graph: the composed rows plus the host's published release
 *  identity when the wire carried a usable one (0.2.1+; older hosts have none). */
export interface HostGraphAnswer {
  rows: HostGraphRow[]
  release?: PluginGraphRelease
}

export async function fetchHostGraph(basePath: string, readAheadSignal?: AbortSignal): Promise<HostGraphAnswer | null> {
  // Shared transport: postUnary (bounded unary, 30s). The bare
  // crypto.randomUUID() rpcId stays explicit so its evaluation is inside this
  // try (a no-randomUUID environment folds the throw into the local wire error).
  const budgetSource = httpBudgetSourceIdFromProxyPath(basePath)
  let outcome: UnaryPostOutcome
  let schedulingGap = false
  try {
    outcome = await runWithHttpBudget(
      {
        sourceId: budgetSource,
        kind: 'unary',
        lane: httpBudgetLaneFor(budgetSource, readAheadSignal === undefined ? 'foreground' : 'background'),
        leaseMs: httpBudgetLeaseFor(30_000),
        // Per-attempt queue bound: the 10×500ms retry budget must stay bounded even
        // when the page pool is saturated (review M1); refusal is "cannot judge yet".
        queueDeadlineAt: Date.now() + (readAheadSignal === undefined ? 1_500 : 150),
        label: 'host-graph:clientGraph/graph',
        ...(readAheadSignal === undefined ? {} : { signal: readAheadSignal }),
      },
      async () => {
        const pageSchedule = observePageScheduling()
        try {
          const answer = await postUnary(
            basePath,
            'clientGraph/graph',
            {},
            {
              rpcId: crypto.randomUUID(),
              ...(readAheadSignal === undefined ? {} : { signal: readAheadSignal }),
            },
          )
          // A body read can expire after the headers arrive. Preserve that
          // transport outcome instead of reporting it as malformed JSON.
          const error = answer.jsonError
          if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw error
          return answer
        } catch (error) {
          schedulingGap = pageSchedule.hadGap()
          throw error
        } finally {
          pageSchedule.dispose()
        }
      },
    )
  } catch (error) {
    // A budget refusal is page-local: nothing was attempted and the caller
    // records ONE unbooked summary line per fetch run (never a graph gap).
    if (error instanceof HttpBudgetUnscheduledError) {
      throw new HostGraphNotAttemptedError(error.message)
    }
    throw new HostGraphTransportError(error, schedulingGap)
  }
  // Shared HTTP/envelope classification; only this boot-policy mapping stays
  // local: 503 → null, channel failure → typed error, malformed → Error, ok → rows.
  const verdict = classifyPluginGraphOutcome(outcome)
  if (verdict.kind === 'instance-unavailable') return null
  if (verdict.kind === 'channel') throw new HostGraphChannelError(verdict.state, verdict.message)
  if (verdict.kind === 'malformed') throw new Error(verdict.message)
  return {
    rows: parseGraphRows(verdict.entries),
    ...(verdict.release === undefined ? {} : { release: verdict.release }),
  }
}

/**
 * 归一一个宿主图行的 bundle url：0.1.7 起上游 client-modules 的 combo url 是
 * **document-relative**（`comboReference = comboUrl().slice(1)`），0.1.6 及以前是
 * root-relative。两种形态都接，统一接在实例前缀之后，combo 语法原样随行（实例
 * 代理是透明的 path+query 直通）。
 *
 * 一律拒绝（毒化图绝不能把 module-script 引到外部 origin，也不能越出实例前缀）：
 *  - 协议相对 `//host/...` 与任何带 scheme 的绝对 url（`http:` / `data:` / `file:` …）；
 *  - 路径里任何一段是 `..` 的穿越，以及反斜杠与 NUL（Windows 风格绕过）。
 * @param url - 图行给出的 url（root-relative 或 document-relative）。
 * @param basePath - 实例代理前缀（如 `/api/i/<id>`）。
 * @returns 归一后的 url；null = 拒绝。
 */
export function normalizeBundleUrl(url: string, basePath: string): string | null {
  if (url.length === 0) return null
  if (url.startsWith('//')) return null
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(url)) return null
  if (url.includes('\\') || url.includes('\u0000')) return null
  const pathOnly = url.split('?', 1)[0].split('#', 1)[0]
  if (pathOnly.split('/').includes('..')) return null
  return basePath + (url.startsWith('/') ? url : '/' + url)
}

/**
 * Turn kept rows into module-table rows, injecting the per-instance proxy
 * prefix into the row's bundle url so the script element fetches same-origin
 * through the instance proxy. Absolute and traversal-shaped urls are dropped:
 * a poisoned host graph must never steer the loader to an external origin.
 */
export function toExtraRows(rows: readonly HostGraphRow[], basePath: string): ExtraModuleRow[] {
  const out: ExtraModuleRow[] = []
  for (const row of rows) {
    const url = normalizeBundleUrl(row.url, basePath)
    if (url === null) {
      console.warn(`[host-graph] dropping unsafe bundle url for ${row.id}`)
      continue
    }
    out.push({
      id: row.id,
      url,
      // initialUrl == url: the merge preloads each entry’s own combo, so
      // arrive() finds the factory already registered and does not re-fetch.
      initialUrl: url,
      rev: row.rev,
      // The module system reads `isolation.script` before the factory short-circuit;
      // the wire mode decodes to flags here (absent ⇒ both false).
      isolation: parseClientIsolation(row.id, 'isolation', row.isolation),
      // The composite covers the shell; kept extras have no inject edges to arrive first.
      inject: [],
      // The wire's non-inject requests travel UNCHANGED; this merge decides
      // which are unsatisfiable (findUnsatisfiableExternalDependencies).
      external: [...(row.external ?? [])],
      // Synced Config values travel with the row so the mount path can activate the
      // plugin with its per-field references (alpha.1 `apply(ctx, config)`).
      ...(row.config === undefined ? {} : { config: row.config }),
    })
  }
  return out
}

/** These rows enter through the upstream module system after their descriptor is registered. */
export function usesModuleIsolation(row: Pick<ExtraModuleRow, 'isolation'>): boolean {
  return row.isolation.script || row.isolation.style
}

/**
 * The COVERED rows' synced-config values of one answered graph, captured BEFORE
 * {@link dedupeCoveredRows} removes those rows. The composite mounts the covered plugins and
 * passes each activation its own reference object, so the per-row `config` values must survive
 * the dedupe; rows without `config` are absent from the map (their activation reads undefined,
 * the plugins' own defaults).
 * @param rows - a validated graph (covered rows included).
 * @returns id → frozen-ish shallow values copy, in wire order.
 */
export function coveredSyncedConfigValues(rows: readonly HostGraphRow[]): ReadonlyMap<string, SyncedConfigValues> {
  const covered = new Set(CHAMBER_COVERED_IDS)
  const values = new Map<string, SyncedConfigValues>()
  for (const row of rows) {
    if (row.config === undefined || !covered.has(row.id)) continue
    values.set(row.id, row.config)
  }
  return values
}

/** One kept row's unsatisfiable create-time requires (see the predicate below). */
interface UnsatisfiableExternalRequests {
  rowId: string
  /** Every unsatisfiable id of this row: stripped form, first-seen order, deduped. */
  dependencies: string[]
}

/**
 * The covered ids the module table answers BESIDES the composite's own factories:
 * the two ids the boot kernel adopts for the shell itself BEFORE any extra row
 * runs (`packages/dsh-client-web/src/boot-rows.ts` `MODULES_ID`/`UI_RENDERER_ID`,
 * registered in `boot.ts` `ensureWebModuleSystem`). Both are page-own covered rows
 * with no composite factory, so without this set the predicate would call a
 * resolvable require unsatisfiable. A lockstep test pins both ends of this list.
 */
const KERNEL_ADOPTED_IDS: readonly string[] = ['@deepseek-ai/dsh-client-modules', '@deepseek-ai/dsh-client-ui-renderer']

/**
 * The `external` requests of the kept rows this page can NEVER satisfy: a request
 * naming a composite-COVERED id that no registration ever answers. Covered rows are
 * filtered out of the host graph, and the page's module table answers only:
 *  - the composite's FIRST-SCREEN factories (`COVERED_FACTORIES`),
 *  - the shell seed's platform words ({@link SEED_PLATFORM_IDS}), and
 *  - the kernel-adopted ids above.
 * Everything else covered is permanently unresolvable: the deliberate skips
 * (hmr / directory-picker-native / ui-react — the last one is skipped BECAUSE the
 * composite provides its ids) are never loaded; the deferred families
 * (the desktop account family among them, its onboarding overlay gated off at build
 * time) are mounted with `ctx.plugin` but never register a module-table factory;
 * page-own and replaced official rows register nothing either.
 * This is NOT a timing claim — there is no later moment at which those ids resolve,
 * which is why every qualifying id is reported the same way. Only this merge knows
 * the covered/factory/kernel sets without a round trip, so it names the miss here.
 * Requests are matched suffix-stripped as the kernel does; first-screen factories, the
 * seed's platform words, the composite boot row's provided ids and kernel-adopted ids
 * are satisfied, not reported, while kept peers and every other non-covered id are
 * OUTSIDE the domain. Seed ∩ factory = ∅, yet a covered seed word stays satisfied via
 * SEED_PLATFORM_IDS (pinned by test). Three
 * boundaries: only the `external` WIRE form is judged (a bundle's bare `inject`-style
 * require was already dropped by toExtraRows and stays the kernel fix's failure face),
 * and the verdict assumes the composite entry EVALUATED — a failed prefetch is not re-derived.
 * Requests onto ids OUTSIDE the covered set are not judged either: a non-covered id
 * that never loads is the kernel `require`'s failure face.
 */
export function findUnsatisfiableExternalDependencies(
  rows: readonly ExtraModuleRow[],
): UnsatisfiableExternalRequests[] {
  const covered = new Set(CHAMBER_COVERED_IDS)
  const satisfied = new Set<string>([...CHAMBER_COVERED_FACTORY_IDS, ...SEED_PLATFORM_IDS, ...KERNEL_ADOPTED_IDS])
  const out: UnsatisfiableExternalRequests[] = []
  for (const row of rows) {
    const dependencies: string[] = []
    for (const request of row.external) {
      const id = stripClientSuffix(request)
      if (!covered.has(id) || satisfied.has(id) || dependencies.includes(id)) continue
      dependencies.push(id)
    }
    if (dependencies.length > 0) out.push({ rowId: row.id, dependencies })
  }
  return out
}

/**
 * Preload registry keyed by BUNDLE URL (page-level, shared across instances):
 * the shared module table refuses a duplicate factory registration, and a combo
 * script registers EVERY id its query names, so one script URL must never
 * execute twice. First-load-wins: the first combo to execute a factory owns
 * that id for the page's lifetime; a later consumer carrying it at another rev
 * cannot load a second copy and materializes under the owner's factory (the
 * kernel awaits that execution: `reuseForeignBuilds`). A same-instance verdict
 * drops the rebuilt row (restart-required: a reload switches it); a cross-instance
 * verdict is accepted and ALWAYS reported as instance-version-conflict from the
 * tables in the client-core face, which the settings bridge shares — the boot is
 * never failed for it, so the drift surfaces only on the connections page.
 */
function reportDiagnostic(
  instanceId: string,
  state: PluginGraphDiagnosticState,
  extra: { message?: string; pluginId?: string } = {},
  listener?: CollectExtraRowsDeps['reportDiagnostic'],
): void {
  listener?.(instanceId, { state, ...extra, updatedAt: Date.now() })
}

/**
 * A boot that died because one or more client bundles could not load. The message is the
 * ONE merged boot-failure diagnostic (failed ids + a co-recorded rev conflict), and
 * `failedIds` lets the shell's failure overlay list the rows even though the throw lands
 * BEFORE AppWebEntry exists (so the live-loader sweep inside the shell has nothing to read).
 */
export class BootLoadError extends Error {
  readonly failedIds: readonly string[]
  readonly cause: unknown

  constructor(failedIds: readonly string[], cause: unknown, message: string) {
    super(message)
    this.name = 'BootLoadError'
    this.failedIds = [...failedIds]
    this.cause = cause
  }
}

/** Failed ids carried by a thrown BootLoadError, minus the boot's tolerated (extra-row) set.
 *  Never throws: the caller's catch arm must contain ANY hostile thrown value, and both
 *  `instanceof` and the property read can run foreign traps. */
export function failedIdsFromThrown(reason: unknown, tolerated: ReadonlySet<string>): string[] {
  try {
    if (!(reason instanceof BootLoadError)) return []
    return reason.failedIds.filter(id => !tolerated.has(id))
  } catch {
    return []
  }
}

/** Why a foreign row cannot share the page factory: the hosts publish different
 *  releases, one side did not report a release at all (pre-0.2.1 host), the verified
 *  contents differ, or the content could not be verified. */
export type InstanceConflictReason = 'release' | 'release-unknown' | 'content' | 'unverified'

/** Max cross-instance content verifications per boot: a profile plugin set is
 *  small, and an unbounded wave would turn one boot into a bundle download. */
const MAX_IDENTITY_VERIFICATIONS = 8

/**
 * Remove the host's rev self-reference from a served bundle before comparing
 * contents: the host writes `//# sourceMappingURL=…&rev=<install metadata>` into
 * every served bundle, so that line differs across independent installs of
 * IDENTICAL bytes and must not take part in a content identity.
 */
export function normalizePluginBundleText(text: string): string {
  return text
    .split('\n')
    .filter(line => !line.startsWith('//# sourceMappingURL='))
    .join('\n')
}

/** Whether two served bundles are the SAME build (identical text once the host's
 *  rev self-reference is removed). The only identity a profile/third-party plugin
 *  can offer: it is not published with the dsh release. */
export function pluginTextsShareIdentity(ownerText: string, candidateText: string): boolean {
  return normalizePluginBundleText(ownerText) === normalizePluginBundleText(candidateText)
}

/** The cross-instance bundle-rev drift fact text (shared by the boot projection and live sync):
 *  states the FILE-METADATA fact, the releases actually in play, the factory's owner, what the
 *  page DID (reuse that factory; the boot was not blocked) and the conditional closure
 *  (design 09 §3.5) — never an unproven "the plugin versions differ". */
export function versionConflictMessage(
  id: string,
  ownerSourceId: string,
  ownerRelease?: string,
  candidateRelease?: string,
  reason: InstanceConflictReason = 'release',
  /** Which surface states the fact: the boot reuses the row, a live hot-install
   *  refuses to create its entry (the running view cannot switch factories). */
  surface: 'boot' | 'live' = 'boot',
): string {
  const owner = ownerRelease === undefined || ownerRelease === '' ? '未知' : ownerRelease
  const candidate = candidateRelease === undefined || candidateRelease === '' ? '未知' : candidateRelease
  const closure =
    reason === 'release'
      ? '两侧 dsh 发布版本不同，跨发布复用的构建可能与宿主预期不一致；如该实例界面异常，请把其 dsh 运行时升到与桌面相同的发布版本后重载页面（或重启应用）'
      : reason === 'release-unknown'
        ? '至少一侧未报告 dsh 发布版本（0.2.1 之前的宿主），无法证明两侧可互换；如该实例界面异常，请把该来源的 dsh 运行时升到与桌面相同的发布版本后重载页面（或重启应用）'
        : reason === 'content'
          ? '两侧插件的构建内容不同（已按内容校验），复用的是页面先加载的构建；如该实例界面异常，请让两侧安装同一插件构建后重载页面（或重启应用）'
          : '无法证明两侧是同一构建（未通过内容校验），复用的是页面先加载的构建；如该实例界面异常，请让两侧使用同一构建后重载页面（或重启应用）'
  const action =
    surface === 'live'
      ? '该 rev 的热装行本次未创建（页面保留先加载的构建），重载页面后按启动规则复用'
      : '该行沿用该 factory 且不阻断启动'
  return `实例间 ${id} 的 bundle rev 不同（rev 由 bundle 文件的 mtime/ctime/size 派生，不是内容哈希；独立安装/拷贝通常不同，仅当两侧指向同一底层文件时才相同）：页面 factory 属于实例 ${ownerSourceId}（dsh ${owner}），本实例是 dsh ${candidate}，${action}；${closure}。`
}

/** A page-held factory needs a reload to adopt another build or isolation mode. */
export function restartRequiredMessage(id: string): string {
  return `页面中的 ${id} 构建或隔离配置与本次请求不同，重载页面（或重启应用）后才能切换`
}

/**
 * THE single row projection of one composed graph: the boot fetch (unary
 * `clientGraph/graph`) and the live SSE subscriber both validate through here,
 * so a wire shape can never be read two ways. Deliberately LOOSER than upstream's
 * `parseBootManifest` (which also requires `batches` and one initial-load batch
 * per entry): the chamber reads `entries` only and ignores the graph batches;
 * everything it DOES check is upstream's own check.
 * @param entries - wire rows that passed the shared base gate (string id/url/rev).
 * @returns validated rows in wire order.
 * @throws Error when a present optional field is malformed — a wrong graph is a
 *   boot hazard, never guesswork; live callers catch and drop the frame instead.
 */
export function parseGraphRows(entries: readonly PluginGraphBaseEntry[]): HostGraphRow[] {
  const rows: HostGraphRow[] = []
  for (const row of entries) {
    const where = graphEntryLabel(row)
    // Optional fields via upstream's helper; present-but-malformed THROWS (a
    // wrong graph is a boot hazard, not a candidate for guesswork) — a dropped
    // `external` would hide the one require edge the deferred diagnostic names.
    const subject = `boot graph entry ${where}`
    const inject = optionalStringArray(subject, 'inject', row.inject)
    const external = optionalStringArray(subject, 'external', row.external)
    if (row.immediately !== undefined && typeof row.immediately !== 'boolean') {
      throw new Error(graphEntryImmediatelyMessage(row))
    }
    // Synced Config (alpha.1 wire field): a present value must be a JSON object, exactly
    // as upstream's parseBootManifest requires (`manifest.ts`); the values are copied so a
    // caller cannot mutate the parsed graph.
    if (
      row.config !== undefined &&
      (typeof row.config !== 'object' || row.config === null || Array.isArray(row.config))
    ) {
      throw new Error(`${subject} config must be an object`)
    }
    const config = row.config === undefined ? undefined : { ...(row.config as Record<string, unknown>) }
    // alpha.3 isolation: the wire field is the MODE string; decode it at the row→module
    // boundary (`toExtraRows`), but reject a present-but-unknown mode here — a wrong graph
    // is a boot hazard, like every other optional field.
    // Upstream's decoder treats null exactly like absent (`manifest.ts:85-88`); the local
    // parse stays looser than upstream everywhere else, so it must not turn null into a throw.
    if (row.isolation !== undefined && row.isolation !== null && !isClientIsolation(row.isolation)) {
      throw new Error(`${subject} isolation must name a Client isolation mode`)
    }
    rows.push({
      id: row.id,
      url: row.url,
      rev: row.rev,
      // Optional wire fields, carried through when well-formed (malformed throws
      // above); `external` is LOAD-BEARING for the deferred-dependency diagnostic.
      ...(inject === undefined ? {} : { inject: [...inject] }),
      ...(external === undefined ? {} : { external: [...external] }),
      ...(typeof row.immediately === 'boolean' ? { immediately: row.immediately } : {}),
      ...(row.isolation === undefined || row.isolation === null ? {} : { isolation: row.isolation }),
      ...(config === undefined ? {} : { config }),
    })
  }
  return rows
}

/** The shell-owned bundle loader, injected so pure-node tests can stub it (shell.ts owns the DOM). */
/** Attempt-start window per serving pass. An already-dispatched attempt may
 *  outlive it by its 1.5s queue bound + the carrier's own timeout; serving waits
 *  are bounded separately (MAX_SERVING_WAITS / SERVING_HEAL_BUDGET_MS). */
const GRAPH_FETCH_TOTAL_BUDGET_MS = 5_000

export interface CollectExtraRowsDeps {
  /** A bounded read started before session.create acknowledged. Null falls back to normal boot. */
  preparedGraph?: Promise<HostGraphAnswer | null>
  loadModuleBundle(url: string, row: ExtraModuleRow): Promise<void>
  /**
   * Read one plugin bundle's served text for cross-instance CONTENT identity:
   * profile/third-party rows carry no release identity, so their bytes are the only
   * interchangeable proof. Omitted = content cannot be verified, so the boot reports
   * the drift as `unverified` while the row still reuses the page factory.
   */
  readPluginBundle?(url: string): Promise<string | null>
  reportDiagnostic?(sourceId: string, diagnostic: PluginGraphDiagnostic): void
  /**
   * Instance-serving gate for the 503 path: `instance_unavailable` means "not
   * serving YET", and a cold start or restart-straddled attach can outlive the
   * boot window. Resolves true once the source serves again, false when it left
   * or the gate deadline passed; omitted → the fixed retry budget only.
   */
  waitForServing?(instanceId: string): Promise<boolean>
  /**
   * This boot settled WITHOUT the host graph — budget and serving wait both
   * exhausted (the source is expected to serve later), or the channel answered
   * a hard failure. `kind` comes from {@link graphGapKindFor}. Never called for
   * a NON-LOCAL instance that does not inject the graph at all (gateway/mobile
   * shapes): that is legitimate, not degraded.
   */
  onGraphUnavailable?(message: string, kind: GraphGapKind): void
  /**
   * The channel ANSWERED a valid graph for this boot (the fetch resolved rows —
   * an all-covered/empty row set counts). Fired once, after the first non-null
   * fetch; the recovery fetch never re-fires it. This is the live-sync arm
   * condition: the subscriber only exists for a source whose host graph answers,
   * and `not-injected`/unreachable boots never arm (they wait for the App's
   * readiness self-heal to re-boot the shell instead).
   */
  onGraphAnswered?(): void
  /**
   * The COVERED rows' synced-config values, captured from the answered graph BEFORE
   * `dedupeCoveredRows` drops those rows (alpha.1 projects `config` per row; the composite
   * mounts the covered plugins, so the values must survive the dedupe). Called once per boot,
   * after the first non-null fetch; the recovery fetch does not re-fire it.
   */
  onCoveredConfig?(values: ReadonlyMap<string, SyncedConfigValues>): void
  /**
   * Awaited once the rows are known, BEFORE the first extra-bundle load pass:
   * the composite entry must have evaluated so its covered factories answer the
   * ui-primitives require edges the seed does not serve. The graph fetch itself
   * stays concurrent; absent callers keep the current ordering.
   */
  awaitBeforeLoad?(): Promise<void>
  /**
   * Retry budget for the transient 503 `instance_unavailable` pre-ready signal
   * (the shell may boot while the instance is starting). Only the fast 503-null
   * path retries — a hung fetch (30s timeout) or other channel failure fails
   * fast, so the budget is bounded by the delay sum, never by per-attempt
   * timeouts. Exhaustion is not silent: a non-404 channel failure reports a
   * named `graph-unreachable` diagnostic and upfloats the App-facing degrade
   * fact. The 10-attempt default spans the observed local spawn→ready window
   * of ~3s, which a 2.5s delay sum would not cover.
   */
  retry?: {
    /** Total fetch attempts including the first. Default 10. */
    attempts?: number
    /** Delay between attempts. Default 500ms. */
    delayMs?: number
    /** Sleep implementation (test seam). Defaults to setTimeout. */
    sleep?(ms: number): Promise<void>
  }
}

/**
 * Serving waits per boot. ONE is the honest bound: the wait already spans the
 * App's readiness gate (60s), and a source that serves but still has no
 * answerable graph is a channel problem, not a serving problem. A source that
 * restarts during the wait ends degraded; the App's self-heal re-boots it on
 * the next ready transition and owns repeated attempts.
 */
const MAX_SERVING_WAITS = 1

/**
 * Backstop ceiling for one boot's serving wait (the App's readiness gate is capped at 60s).
 */
const SERVING_HEAL_BUDGET_MS = 70_000

/**
 * Fetch the host boot graph, drop the covered rows, and preload ordinary bundles before
 * the AppWebEntry is constructed: a bundle registers its factory through the
 * shared module table at script execution, and entry creation consumes that
 * factory. Isolated rows are handed to the entry with their placement intact.
 * A channel failure degrades to [] but is not silent: unless the channel
 * answered 404 (legitimate for non-local gateway/mobile; the LOCAL instance's
 * 404 is a chamber-side installation/seed fact with its own kind), it reports
 * the App-facing degrade fact — a composite first-screen family injecting a
 * service a covered-away official row provides stays PENDING while boot still
 * reports success (derived probe roster, `required-extra-rows.ts`). A 503 is
 * the expected pre-ready state: bounded retries + one serving wait, then a
 * named `graph-unreachable` diagnostic. A kept row whose `external` requests a
 * covered id with no module-table factory is a NAMED diagnostic, not `ok`. A
 * bundle that fails to LOAD fails the boot loud after ONE bounded recovery pass:
 * a bundle rewritten between the graph fetch and its load (dev rebuild,
 * reinstall) takes a new metadata rev while the fetched url still names the old
 * one, and a transient 404 lands here too; the pass re-fetches and retries at
 * fresh URLs, and only still-failing rows fail the boot. A DOM-script TIMEOUT is not recovery:
 * its tombstone observes the original element. A rev conflict is never recovered by a
 * re-fetch: the page holds ONE factory per id, so a CROSS-INSTANCE drift is reported and the
 * row materializes under the owner's factory (the kernel awaits that execution), while a
 * SAME-INSTANCE rebuild drops its row. The scans above own the diagnostic (the connections
 * page's only surface); the kernel only shares/awaits: same host release for a
 * release-published `@deepseek-ai/*` id, byte-identical served content for a profile id, or
 * the caller's reuse policy.
 */
export async function collectExtraRows(
  instanceId: string,
  basePath: string,
  deps: CollectExtraRowsDeps,
): Promise<ExtraModuleRow[]> {
  let preparedGraph = deps.preparedGraph
  const retry = {
    attempts: deps.retry?.attempts ?? 10,
    delayMs: deps.retry?.delayMs ?? 500,
    sleep: deps.retry?.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms))),
  }
  /** Fetch the host graph on the bounded 503-retry budget, then (with a serving
   *  gate) wait for the source to serve and retry on a fresh budget. Resolves
   *  rows, a channel error (non-503 fails fast), or `starting: true` on timeout. */
  const fetchWithRetry = async (): Promise<{
    rows: HostGraphRow[] | null
    release?: PluginGraphRelease
    error: unknown
    starting: boolean
    cancelled: boolean
    notAttempted: boolean
    reachedHost: boolean
  }> => {
    let lastError: unknown = null
    /** True when at least one attempt reached the host (a 503/other answer, not a budget refusal). */
    let reachedHost = false
    /** True when at least one attempt ended in a cancelled (non-admissible) observation. */
    let cancelled = false
    /** True when at least one attempt was refused by the page budget before dispatch. */
    let notAttempted = false
    /** One unbooked ledger line per run, not one per refused attempt. */
    let refusalRecorded = false
    let servingWaits = 0
    const healDeadline = deps.waitForServing === undefined ? 0 : Date.now() + SERVING_HEAL_BUDGET_MS
    servingWindow: for (;;) {
      // A confirmed startup response may hand off to the serving gate once.
      // If readiness is published before the endpoint answers, normal bounded retries remain.
      const attemptDeadline = Date.now() + GRAPH_FETCH_TOTAL_BUDGET_MS
      for (let attempt = 1; attempt <= retry.attempts; attempt++) {
        if (Date.now() >= attemptDeadline) break
        const attemptStartedAt = Date.now()
        try {
          const prepared = preparedGraph
          preparedGraph = undefined
          const answer =
            prepared === undefined
              ? await fetchHostGraph(basePath)
              : ((await prepared) ?? (await fetchHostGraph(basePath)))
          if (answer !== null) {
            return {
              rows: answer.rows,
              ...(answer.release === undefined ? {} : { release: answer.release }),
              error: null,
              starting: false,
              cancelled: false,
              notAttempted: false,
              reachedHost: true,
            }
          }
          // null = 503 instance-unavailable: the host DID answer.
          reachedHost = true
          if (deps.waitForServing !== undefined && servingWaits < MAX_SERVING_WAITS && Date.now() < healDeadline) {
            servingWaits += 1
            if (await deps.waitForServing(instanceId)) continue servingWindow
            return { rows: null, error: lastError, starting: true, cancelled, notAttempted, reachedHost }
          }
        } catch (error) {
          // Budget refusal: no observation was made (provenance already recorded).
          if (error instanceof HostGraphNotAttemptedError) {
            notAttempted = true
            if (!refusalRecorded) {
              refusalRecorded = true
              recordEvidence(
                'host-graph',
                'unscheduled',
                {
                  instance: instanceId,
                  reason: error.message,
                  windowMs: Date.now() - attemptStartedAt,
                },
                false,
              )
            }
          } else {
            reachedHost = true
            // The evidence classifier owns "is this a source fact?": a WebKit cancellation
            // (superseded) or a deadline that expired while the page was not scheduled
            // (unscheduled) is NOT one (design 14 §D4) — book nothing, retry in budget.
            const verdict = classifyObservation({
              outcome: 'error',
              errorName: error instanceof Error ? error.name : undefined,
              errorMessage: error instanceof Error ? error.message : String(error),
              schedulingGap: error instanceof HostGraphTransportError && error.schedulingGap,
            })
            const detail = {
              instance: instanceId,
              attempt,
              windowMs: Date.now() - attemptStartedAt,
              reason: error instanceof Error ? error.message : String(error),
            }
            if (!isAdmissible(verdict)) {
              // 取消不是来源事实（挂载被取代 / 我们自己的拆除 / 页面被节流）：不落任何判定，
              // 在同一有界预算内重试。旧形态把它读成通道失败，把 graph-unreachable 钉在来源上
              // 交给一次性自愈，留下一个只能手动重载的空壳（实机 P5）。
              recordEvidence('host-graph', verdict, detail, false)
              cancelled = true
            } else {
              // Non-503 channel failures are NOT transient: fail fast (a hung fetch
              // already consumed its 30s timeout; retrying would only stack them).
              recordEvidence('host-graph', verdict, detail, true)
              lastError = error
              return { rows: null, error: lastError, starting: false, cancelled: false, notAttempted, reachedHost }
            }
          }
        }
        if (attempt < retry.attempts) await retry.sleep(retry.delayMs)
      }
      return { rows: null, error: lastError, starting: true, cancelled, notAttempted, reachedHost }
    }
  }
  const firstFetch = await fetchWithRetry()
  if (firstFetch.notAttempted && !firstFetch.reachedHost && firstFetch.rows === null && firstFetch.error === null) {
    // 页内派发预算拒绝：来源从未得到说话机会 ⇒ 不写 graph-unreachable、不 onGraphUnavailable。
    // 图回归探测会在预算恢复后重试；把页内拥塞写成来源缺口正是本任务要消灭的假事实。
    const message = `instance ${instanceId} boot graph was not attempted: page dispatch budget saturated`
    console.error(`[shell] instance ${instanceId} boot-graph deferred: ${message}`)
    // Channel-class (not-injected) so the graph-return probe retries in 60s; shell.degraded
    // stays null because onGraphUnavailable is NOT called (no source gap).
    reportDiagnostic(instanceId, 'not-injected', { message }, deps.reportDiagnostic)
    return []
  }
  if (firstFetch.cancelled && firstFetch.rows === null) {
    // 预算在"只有取消"的情况下走完：来源从未得到说话的机会，因此关于它不能有任何结论。
    // 无图启动是合法形态（gateway/mobile 本来就没有图），既有 graph-return 探测会在图真的
    // 可答时重挂；**绝不上浮 onGraphUnavailable**——那正是让缺口粘住的路径（实机 P5）。
    const message =
      `instance ${instanceId} client plugin graph observation was cancelled before it completed ` +
      '(superseded mount / aborted request); no gap recorded'
    console.error(`[shell] instance ${instanceId} boot-graph cancelled: ${message}`)
    reportDiagnostic(instanceId, 'graph-unreachable', { message }, deps.reportDiagnostic)
    return []
  }
  if (firstFetch.rows === null && firstFetch.error === null && firstFetch.starting) {
    // Must not degrade in TOTAL silence: the boot keeps succeeding (gateway/
    // mobile may legitimately run without the graph), but a merely slow source
    // names itself in the log, publishes the `graph-unreachable` diagnostic,
    // and tells the shell to re-boot the instance once the source turns ready.
    const message =
      `instance did not serve its client plugin graph inside the boot window ` +
      `(${retry.attempts}×${retry.delayMs}ms${deps.waitForServing === undefined ? '' : ' + serving wait'}); ` +
      'this boot carries no profile client plugins'
    console.error(`[shell] instance ${instanceId} boot-graph unavailable: ${message}`)
    reportDiagnostic(instanceId, 'graph-unreachable', { message }, deps.reportDiagnostic)
    deps.onGraphUnavailable?.(message, 'graph-unavailable')
    return []
  }
  if (firstFetch.error !== null) {
    console.error(
      `[shell] instance ${instanceId} host boot-graph fetch failed; booting without extra plugins`,
      firstFetch.error,
    )
    const detail = firstFetch.error instanceof Error ? firstFetch.error.message : String(firstFetch.error)
    const state =
      firstFetch.error instanceof HostGraphChannelError ? firstFetch.error.diagnosticState : 'graph-unreachable'
    reportDiagnostic(instanceId, state, { message: detail }, deps.reportDiagnostic)
    // 通道失败（502/504/网络错误）也是可解释的降级，不能只留诊断：非本地来源
    // 的 404（not-injected）合法，但通道失败会缺掉整套 profile 客户端插件
    // （典型是 ui-chat 的 sidebarRight 永久 pending）；上浮成 ShellState.degraded
    // 后 App 横幅才说得出口并获得 ready 世代冷重挂；本地实例的 404/method 缺失
    // 只可能是 chamber 安装/seed 破损，走 local-graph-not-injected。
    const gapKind = graphGapKindFor(state, instanceId)
    if (gapKind !== null) {
      deps.onGraphUnavailable?.(
        `instance did not answer its client plugin graph request (${detail}); ` +
          'this boot carries no profile client plugins',
        gapKind,
      )
    }
    return []
  }
  // 上方三条失败出口已 return，此处 rows 必非 null；判别式无法跨类型层关联，显式断言。
  const firstRows = firstFetch.rows as HostGraphRow[]
  const bootRelease = firstFetch.release?.version
  // The live path classifies foreign rev changes with the SAME identity this boot
  // used; record it before arming the subscriber.
  recordInstanceGraphRelease(instanceId, bootRelease)
  // The channel answered: the live subscriber may arm for this source (once per boot).
  deps.onGraphAnswered?.()
  // The covered rows' synced Config must be captured BEFORE the dedupe filters them out:
  // the composite mounts those plugins and needs their per-instance values (alpha.1 W4-0).
  deps.onCoveredConfig?.(coveredSyncedConfigValues(firstRows))
  const rows = toExtraRows(dedupeCoveredRows(firstRows, CHAMBER_COVERED_IDS), basePath)
  // The chamber entry must have evaluated before any extra bundle executes (it
  // answers the ui-primitives require edges the seed does not serve); the shell
  // already fired this gate in parallel with the graph fetch.
  if (deps.awaitBeforeLoad !== undefined && rows.length > 0) {
    await deps.awaitBeforeLoad()
  }
  let versionConflict: ExtraModuleRow | undefined
  let versionConflictReason: InstanceConflictReason = 'release'
  /** Same-instance rebuilds this boot cannot materialize: the page keeps the first-loaded
   *  factory for its lifetime, so these rows are DROPPED from this boot instead of failing
   *  it. The live path keeps its mounted old entry; a fresh boot has none to keep, and an
   *  instance that still boots (minus one plugin, named by the restart-required diagnostic)
   *  beats one that dies with an unswitchable factory. */
  const restartDrops = new Map<string, ExtraModuleRow>()
  /** Rows whose fresh load failed ordinary (not a DOM-script timeout): recovery candidates. */
  const failedRows: { row: ExtraModuleRow; error: unknown }[] = []
  /** Rows whose PAGE-BUDGET wait expired before dispatch (design 26 §D7 ③): never a
   *  source fact — these are deferred to a later graph-return pass, with no
   *  bundle-load-failed diagnostic (the wait cap is not a queueDeadline). */
  const budgetDeferredRows: { row: ExtraModuleRow; error: unknown }[] = []

  /** Record one conflict verdict: cross-instance drift is reported and reused, a same-instance rebuild drops. */
  const recordConflict = (
    found: { row: ExtraModuleRow; conflict: 'restart' | 'version' },
    reason: InstanceConflictReason = 'release',
  ): void => {
    if (found.conflict === 'version') {
      if (versionConflict === undefined) {
        versionConflict = found.row
        versionConflictReason = reason
      }
    } else if (!restartDrops.has(found.row.id)) {
      restartDrops.set(found.row.id, found.row)
    }
  }
  /** The reason a cross-instance version conflict could not share: restart verdicts
   *  ignore it; a profile/third-party row has no release identity, and a missing
   *  release on either side is not the same as a published-release drift. */
  const conflictReasonFor = (id: string): InstanceConflictReason => {
    const ownerRelease = clientPluginRowRelease(id)
    return !isReleasePublishedPluginId(id)
      ? 'unverified'
      : ownerRelease !== undefined && bootRelease !== undefined
        ? 'release'
        : 'release-unknown'
  }
  /** Whether the cross-instance drift already reached the connections-page slot. It is
   *  reported as soon as it is known (before the load) so a boot that later fails for
   *  ANOTHER reason still leaves the fact behind; the projection re-calls this. */
  let versionConflictReported = false
  const reportVersionConflict = (): void => {
    const conflicted = versionConflict
    if (conflicted === undefined || versionConflictReported) return
    versionConflictReported = true
    const ownerSourceId = clientPluginRowOwner(conflicted.id) ?? '—'
    reportDiagnostic(
      instanceId,
      'instance-version-conflict',
      {
        pluginId: conflicted.id,
        message: versionConflictMessage(
          conflicted.id,
          ownerSourceId,
          clientPluginRowRelease(conflicted.id),
          bootRelease,
          versionConflictReason,
        ),
      },
      deps.reportDiagnostic,
    )
  }
  /** The conflict recorded so far, if any. Read through a function because the boot's
   *  flow analysis already narrowed the slots past the pre-scan, while the recovery pass
   *  can still record one through `recordConflict`. */
  const recordedConflict = (): ExtraModuleRow | undefined => versionConflict ?? restartDrops.values().next().value
  /** Drop every row this boot cannot materialize at its revision (late verdicts included).
   *  Rows sharing a dropped row's bundle URL go too: a combo URL is ONE script that registers
   *  every id it names, so a kept sibling would re-register the dropped id and the module
   *  table refuses the duplicate registration (today's pinned graph rows are single-id
   *  combos; this keeps the multi-id form honest instead of failing the boot loudly). */
  const dropRestartRows = (): void => {
    if (restartDrops.size === 0) return
    const droppedUrls = new Set([...restartDrops.values()].map(dropped => dropped.url))
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index]!
      if (restartDrops.has(row.id) || droppedUrls.has(row.url)) rows.splice(index, 1)
    }
  }
  /** Unsatisfiable-dependency BOOT fact of the rows this boot carries (post-recovery when
   *  the load ran): computed + logged ONCE, because the single diagnostic slot can carry
   *  only one state and a conflict must not hide the fact. */
  let unsatisfiableFact: { firstRowId: string; message: string } | null | undefined
  const unsatisfiableBootFact = (): { firstRowId: string; message: string } | null => {
    if (unsatisfiableFact !== undefined) return unsatisfiableFact
    const misses = findUnsatisfiableExternalDependencies(rows)
    unsatisfiableFact =
      misses.length === 0
        ? null
        : {
            firstRowId: misses[0]!.rowId,
            message:
              `额外行的模块依赖本 boot 无法满足：${misses
                .map(miss => `${miss.rowId} → ${miss.dependencies.join(', ')}`)
                .join('; ')}` +
              ' — 这些 id 在覆盖集内，而覆盖集内可被模块表应答的只有首屏 factory、seed 平台词与内核收编的 ' +
              `${KERNEL_ADOPTED_IDS.join(' / ')}；有意跳过行、延迟族（只以 ctx.plugin 挂载）、页面自有/被替换的` +
              '官方行都不注册 factory，任何时刻都拿不到；相关功能在本 boot 缺失（extra 行的 create 期 require 落空）',
          }
    if (unsatisfiableFact !== null) console.error(`[shell] instance ${instanceId} ${unsatisfiableFact.message}`)
    return unsatisfiableFact
  }

  /** Kernel seams for this boot: the shell's transport plus the page-level
   *  diagnostic sink (the kernel reports shared-load failures and timeouts itself). */
  const rowLoadDeps = {
    loadBundle: deps.loadModuleBundle,
    ...(deps.reportDiagnostic === undefined ? {} : { reportDiagnostic: deps.reportDiagnostic }),
  }
  /** Map one kernel verdict into this boot's policy: a same-instance rebuild is dropped
   *  after the single-diagnostic projection; a cross-instance drift is reused (the row
   *  materializes under the owner's factory) and reported; an ordinary first-pass
   *  failure defers to recovery; the kernel throws on timeouts. */
  const applyOutcome = (outcome: ClientRowOutcome<ExtraModuleRow>): void => {
    if (outcome.state === 'rev-conflict') {
      recordConflict(outcome, conflictReasonFor(outcome.row.id))
      return
    }
    // 'shared' needs no action: the row stays and materializes under the owner factory.
    // A page-budget refusal is "never dispatched": defer it instead of treating it as a
    // load failure (a saturated page must not become a source diagnostic).
    if (outcome.state === 'failed') {
      if (outcome.error instanceof HttpBudgetUnscheduledError)
        budgetDeferredRows.push({ row: outcome.row, error: outcome.error })
      else failedRows.push({ row: outcome.row, error: outcome.error })
    }
  }
  // The page's first-load-wins table keeps ONE factory per id, so a row at another
  // revision can only materialize under the owner's factory. This scan decides what
  // that means BEFORE any bundle executes: a same-instance rebuild is dropped (the
  // page keeps the first factory; restart-required) and cross-instance drift is
  // accepted + reported (instance-version-conflict) — never a boot failure. Claims
  // appearing AFTER this scan are caught by the later sync scans and the recovery pass
  // (this one is a fast path); the kernel itself only shares/awaits a foreign row
  // (`reuseForeignBuilds`) or reports a same-instance restart.
  // Cross-instance identity is decided in two steps, cheapest first:
  //  1. the sync pre-scan recognizes release-published (@deepseek-ai/*) ids whose two
  //     hosts report the SAME dsh release — the artifacts ship with that release;
  //  2. profile/third-party ids carry no release identity, so their served bytes are
  //     compared on demand (bounded); identical content needs no warning, anything
  //     else is reported while the owner's factory answers the row.
  const sharedRevisions = new Map<string, string>()
  const foreignRows: { row: ExtraModuleRow; conflict: 'version'; ownerSourceId: string }[] = []
  for (const found of scanClientPluginRowConflicts(instanceId, rows, bootRelease)) {
    if (found.conflict === 'restart') {
      recordConflict(found)
      continue
    }
    if (!isReleasePublishedPluginId(found.row.id)) {
      foreignRows.push(found as { row: ExtraModuleRow; conflict: 'version'; ownerSourceId: string })
      continue
    }
    recordConflict(found, conflictReasonFor(found.row.id))
  }
  // One recorded conflict already names the drift on the connections page; a second
  // profile verdict could only repeat the same warning (the single slot carries one).
  if (foreignRows.length > 0 && versionConflict === undefined) {
    let verified = 0
    for (const found of foreignRows) {
      const claim = clientPluginRowClaim(found.row.id)
      const reader = deps.readPluginBundle
      if (claim === undefined || reader === undefined || verified >= MAX_IDENTITY_VERIFICATIONS) {
        recordConflict(found, 'unverified')
        continue
      }
      verified += 1
      const [ownerText, candidateText] = await Promise.all([
        reader(claim.url).catch(() => null),
        reader(found.row.url).catch(() => null),
      ])
      if (ownerText !== null && candidateText !== null && pluginTextsShareIdentity(ownerText, candidateText)) {
        // The approval is bound to THIS candidate rev: the same id rebuilt differently
        // must be verified again, never shared on the strength of an older approval.
        sharedRevisions.set(found.row.id, found.row.rev)
      } else {
        recordConflict(found, ownerText === null || candidateText === null ? 'unverified' : 'content')
      }
    }
  }
  // A claim published while the pre-scan verified contents (its awaits) is invisible to
  // that sync pass; one cheap re-scan keeps the connections-page fact honest AND drops a
  // late same-instance rebuild BEFORE the load (a kept row would execute it again).
  for (const found of scanClientPluginRowConflicts(instanceId, rows, bootRelease)) {
    if (found.conflict === 'version' && sharedRevisions.get(found.row.id) === found.row.rev) continue
    recordConflict(found, conflictReasonFor(found.row.id))
  }
  dropRestartRows()
  // Written BEFORE the load: a boot that later fails for another reason keeps the fact.
  reportVersionConflict()
  const identityOptions = {
    ...(bootRelease === undefined ? {} : { releaseVersion: bootRelease }),
    // `sharedRevisions` is deliberately NOT passed: the reuse policy already answers
    // every foreign row, so the verified-content map only decides whether this boot
    // emits a warning (the scans above), never the kernel verdict.
    reuseForeignBuilds: true,
  }
  // Direct script execution registers a factory before the upstream module system
  // knows its placement. Isolated rows join after the Realm providers activate.
  for (const outcome of await loadClientPluginRows(
    instanceId,
    rows.filter(row => !usesModuleIsolation(row)),
    rowLoadDeps,
    {
      ordinary: 'defer',
      timeout: 'throw',
      ...identityOptions,
    },
  )) {
    applyOutcome(outcome)
  }
  // The pass itself can record a same-instance verdict: a graph carrying one id TWICE at
  // different revs has the later occurrence judged against the record the earlier one
  // published (there is no await between the scan and the kernel's synchronous checks).
  // Those rows were refused, never loaded: drop them before anything else consumes the rows.
  dropRestartRows()
  // No second gate: it settled before the first pass, and recovery only
  // re-executes scripts (their synchronous requires run later, during run()'s
  // loader.create materialization, after the chamber entry has evaluated).
  // One bounded recovery cycle: a bundle rebuilt/replaced between fetch and load
  // (its fetched URL still names the old metadata rev) — or a transient 404 —
  // fails its row. Re-fetch the graph and reload at fresh URLs; only still-failing
  // Blocking failures after recovery fail the boot. Known optional anchor refusals omit the row.
  let deferredLoadFailure: { row: ExtraModuleRow; error: unknown } | undefined
  /** Set when the ONE merged boot-failure diagnostic was written (the throw path never reaches the projection). The projection must never overwrite it. */
  let mergedBootFailureReported = false
  if (failedRows.length > 0) {
    const secondFetch = await fetchWithRetry()
    const keptFailures: { row: ExtraModuleRow; error: unknown }[] = []
    const recoveredRows: ExtraModuleRow[] = []
    // A page-budget refusal / cancellation gives no fresh verdict: boot without the
    // failed rows and keep their diagnostic, but never turn page queueing into a fatal.
    // "Not attempted" only defers when NO attempt reached the host: a run whose last
    // verdict was a host answer (503 / real 404) is a source fact and must keep the
    // original throw, not be re-labelled as page-budget deferral (review round 2).
    const recoveryDeferred =
      secondFetch.error === null &&
      secondFetch.rows === null &&
      (secondFetch.cancelled || (secondFetch.notAttempted && secondFetch.reachedHost === false))
    if (secondFetch.error !== null || secondFetch.rows === null) {
      // No fresh verdict (channel failed again or budget ran out): keep all failures.
      keptFailures.push(...failedRows)
    } else {
      const freshById = new Map(
        toExtraRows(dedupeCoveredRows(secondFetch.rows, CHAMBER_COVERED_IDS), basePath).map(
          fresh => [fresh.id, fresh] as const,
        ),
      )
      for (const failure of failedRows) {
        // A row already dropped by the conflict policy (the same graph carried this id at
        // another rev) must not be recovered: the fresh row would execute and publish an
        // owner record for a row this boot does not carry (a ghost claim that later boots
        // would be refused against).
        if (restartDrops.has(failure.row.id)) continue
        const fresh = freshById.get(failure.row.id)
        if (fresh === undefined) {
          keptFailures.push(failure)
          continue
        }
        // A claim published AFTER the boot pre-scan (another instance booted in between,
        // or a late first-load) is invisible to it — the scan is a fast path. Re-check
        // this one row so the drift still reaches the diagnostic while the kernel shares.
        const [lateConflict] = scanClientPluginRowConflicts(instanceId, [fresh], bootRelease)
        if (lateConflict !== undefined) recordConflict(lateConflict, conflictReasonFor(fresh.id))
        if (usesModuleIsolation(fresh)) {
          recoveredRows.push(fresh)
          continue
        }
        let outcomes: ClientRowOutcome<ExtraModuleRow>[]
        try {
          // No further recovery to defer to — throw so the kept-failure set is exact.
          outcomes = await loadClientPluginRows(instanceId, [fresh], rowLoadDeps, {
            ordinary: 'throw',
            timeout: 'throw',
            ...identityOptions,
          })
        } catch (error) {
          keptFailures.push({ row: fresh, error })
          continue
        }
        // A rev conflict is a VERDICT, not an error: with `reuseForeignBuilds` a
        // foreign row is SHARED, so a verdict here is the same-instance rebuild —
        // the boot drops that row and the projection below owns the fact. Treating
        // it as recovered would re-execute a bundle at a superseded revision.
        const outcome = outcomes[0]
        if (outcome !== undefined && outcome.state === 'rev-conflict') {
          recordConflict(outcome, conflictReasonFor(outcome.row.id))
          continue
        }
        recoveredRows.push(fresh)
      }
    }
    // Surface the recovery's FRESH urls/revs: pass-1 urls carry the SUPERSEDED
    // metadata rev (not a per-process identity) and must never reach the kernel
    // as loadable sources.
    if (recoveredRows.length > 0) {
      const recoveredById = new Map(recoveredRows.map(fresh => [fresh.id, fresh] as const))
      for (let index = 0; index < rows.length; index++) {
        const fresh = recoveredById.get(rows[index]!.id)
        if (fresh !== undefined) rows[index] = fresh
      }
    }
    if (keptFailures.length > 0) {
      // A page-budget refusal is "never dispatched", not a load verdict: it is deferred
      // (below) WITHOUT a source diagnostic; only real load failures report.
      const realKeptFailures = keptFailures.filter(failure => !(failure.error instanceof HttpBudgetUnscheduledError))
      // A refusal can exempt only its own row. A shared combo may contain other rows.
      const blockingFailure = realKeptFailures.find(
        ({ row, error }) =>
          !(error instanceof BundlePatchRefusal && error.omitOptionalRow && error.packageId === row.id),
      )
      for (const failure of keptFailures) {
        if (failure.error instanceof HttpBudgetUnscheduledError) budgetDeferredRows.push(failure)
      }
      let mergedFailureMessage: string | undefined
      let failedIdList: string[] = []
      if (realKeptFailures.length > 0) {
        // ONE merged boot-failure diagnostic: the conflict recorded by the pre-scan (or by
        // this recovery pass) and the load failures are the SAME boot fact, and the single
        // connections-page slot must carry both. The old per-row loop overwrote the earlier
        // `instance-version-conflict` with the LAST failed row, losing the drift.
        failedIdList = [...new Set(realKeptFailures.map(failure => failure.row.id))]
        const failureSummary = realKeptFailures
          .map(
            failure =>
              `${failure.row.id}: ` + (failure.error instanceof Error ? failure.error.message : String(failure.error)),
          )
          .join('; ')
        const conflict = recordedConflict()
        const conflictSummary =
          conflict === undefined
            ? ''
            : versionConflict === conflict
              ? `；同时 rev 冲突 ${conflict.id}（${versionConflictReason}）—— 该行沿用页面已加载的构建`
              : `；同时同实例重建 ${conflict.id}（restart-required，本 boot 已丢弃该行）`
        mergedBootFailureReported = true
        mergedFailureMessage = `bundle 装载失败：${failureSummary}${conflictSummary}`
        reportDiagnostic(
          instanceId,
          'bundle-load-failed',
          {
            pluginId: failedIdList[0]!,
            message: mergedFailureMessage,
          },
          deps.reportDiagnostic,
        )
        if (conflict !== undefined) {
          console.error(
            `[shell] instance ${instanceId} row ${conflict.id} also carries a rev conflict; ` +
              'the merged boot-failure diagnostic carries both facts',
          )
        }
      }
      if (recoveryDeferred || blockingFailure === undefined) {
        // Drop unrecovered rows for this boot. The diagnostic above carries real refusals;
        // page-budget-only deferrals keep their neutral log, never a source verdict.
        deferredLoadFailure = keptFailures[0]
        const droppedIds = new Set(keptFailures.map(failure => failure.row.id))
        const reason = recoveryDeferred ? 'recovery fetch deferred by page budget' : 'optional bundle patch refused'
        console.error(`[shell] instance ${instanceId} rows dropped (${reason}): ` + [...droppedIds].join(', '))
        for (let index = rows.length - 1; index >= 0; index -= 1) {
          if (droppedIds.has(rows[index]!.id)) rows.splice(index, 1)
        }
      } else {
        // The shell's failure overlay cannot read the live loader (AppWebEntry was never
        // constructed: this throw lands BEFORE it), so the error itself carries the ids.
        throw new BootLoadError(failedIdList, blockingFailure.error, mergedFailureMessage!)
      }
    }
  }
  if (budgetDeferredRows.length > 0) {
    // The page HTTP budget never dispatched these rows (their queue wait expired):
    // defer them to a later graph-return pass and keep only a neutral log line — a
    // saturated page is not a source verdict (design 26 §D7 ③).
    const deferredIds = new Set(budgetDeferredRows.map(failure => failure.row.id))
    deferredLoadFailure = budgetDeferredRows[0]
    console.error(
      `[shell] instance ${instanceId} rows deferred by the page HTTP budget (no source verdict): ` +
        [...deferredIds].join(', '),
    )
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if (deferredIds.has(rows[index]!.id)) rows.splice(index, 1)
    }
  }
  // A claim can appear while the load/recovery passes await their scripts — the sync
  // pre-scan cannot see it. One final scan keeps the "always reported" promise and drops
  // a late same-instance rebuild before the rows are returned.
  for (const found of scanClientPluginRowConflicts(instanceId, rows, bootRelease)) {
    if (found.conflict === 'version' && sharedRevisions.get(found.row.id) === found.row.rev) continue
    recordConflict(found, conflictReasonFor(found.row.id))
  }
  // Recovery can record one more same-instance verdict: drop its row before the rows are
  // consumed, so "recorded ⇒ absent" holds for every path that reaches the projection.
  dropRestartRows()
  const unsatisfiable = unsatisfiableBootFact()
  const conflicted = versionConflict
  const dropped = restartDrops.values().next().value
  if (mergedBootFailureReported) {
    // A deferred recovery already wrote the ONE merged boot-failure diagnostic; the slot
    // must keep it — never an `ok`/restart/conflict overwrite for a boot that dropped rows.
  } else if (conflicted !== undefined) {
    // Cross-instance drift is NOT a boot failure: the row reused the page's factory,
    // and this diagnostic is the only surface that names the drift (design 09 §3.5).
    // It outranks a same-instance restart fact for the single slot: a rebuild heals on
    // reload, a cross-release mismatch does not. Already written before the load.
    reportVersionConflict()
  } else if (dropped !== undefined) {
    // The rebuilt plugin is absent from THIS boot (the page keeps the first factory for its
    // lifetime): the instance stays usable and the diagnostic names the reload that switches.
    reportDiagnostic(
      instanceId,
      'restart-required',
      {
        pluginId: dropped.id,
        message: restartRequiredMessage(dropped.id),
      },
      deps.reportDiagnostic,
    )
  } else if (deferredLoadFailure !== undefined) {
    // A deferred recovery keeps the merged diagnostics written above (one slot, one
    // entry): never overwrite them with `ok` for a boot that DROPPED rows, and
    // never let the unsatisfiable fact claim the same slot (design 26 §D7).
  } else if (unsatisfiable !== null) {
    // A kept row's create-time require can never be answered (see
    // findUnsatisfiableExternalDependencies). This is a BOOT fact, so it must not
    // be `ok`; projected as `bundle-load-failed` ("row cannot materialize"), which
    // the settings recheck never heals (it heals channel facts only). One entry per
    // boot with the first row id is deliberate: the message names every edge.
    reportDiagnostic(
      instanceId,
      'bundle-load-failed',
      {
        pluginId: unsatisfiable.firstRowId,
        message: unsatisfiable.message,
      },
      deps.reportDiagnostic,
    )
  } else {
    reportDiagnostic(instanceId, 'ok', {}, deps.reportDiagnostic)
  }
  return rows
}
