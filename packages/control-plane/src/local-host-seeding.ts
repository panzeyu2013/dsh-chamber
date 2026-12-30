/**
 * Local host seeding: the first-run managed-dsh-home defaults and the per-spawn local
 * `--patch` overlay resolution. Neither function has a production importer outside the
 * package entry, and keeping them here keeps the entry a wiring surface.
 */

import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { parsePluginManifest } from '@dsh-chamber/dsh-chamber-wire/plugin-manifest'
import {
  buildPatchOverlay,
  ensureSeedPackage,
  HOST_GRAPH_PATCH_FILENAME,
  HOST_OPEN_IN_INSERT_ID,
  HOST_PACKAGE_SEED_FILES,
  missingHostPackageInserts,
  OFFICIAL_OPEN_IN_DISABLE,
  removeLegacySeedCopy,
  type SeedEntry,
} from './host-graph-seed.ts'
import {
  WEB_APP_BUNDLE_PACKAGE_NAME,
  WEB_APP_SKILL_OFFICE_ROW,
  bundleRowDisableTargetsForSpawn,
  profileBundlePatchReader,
  resolveBundleRowDisables,
  type BundleRowDisableTarget,
} from './bundle-row-disables.ts'
import { parsePatchRows } from './cordis-inserts.ts'
import { planHostLogBridge } from './host-log-bridge.ts'
import { isSafeModeEnabled } from './safe-mode.ts'
import { readDefaultWebBundles } from './web-profile-template.ts'
import {
  STARTUP_PLUGIN_ROWS,
  hasInstalledOfficeSkills,
  planStartupPluginRows,
  profileOwnsStartupRow,
  renderStartupPluginInserts,
  type StartupPluginCapabilities,
  type StartupPluginRow,
} from './startup-plugin-rows.ts'
import { createPrivateFileExclusiveNoFollow, ensurePrivateDirectoryNoFollow } from './private-file.ts'

const localePlugin = '@deepseek-ai/dsh-client-locale'
const profileLocale = `- id: locale\n  name: "${localePlugin}"\n  config:\n    preference: zh\n`

/** initProfile keeps a pre-existing user layer. Seeding it directly avoids a
 * post-boot settings migration and leaves later edits entirely to dsh. */
export function seedDshHomeDefaults(dshHome: string, target: 'legacy' | 'web' = 'legacy'): boolean {
  ensurePrivateDirectoryNoFollow(dshHome, 0o700)
  const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined
  if (present(join(dshHome, 'settings.yaml.imported')) || present(join(dshHome, 'settings.yaml'))) return false
  const profiles = join(dshHome, 'profiles')
  const web = join(profiles, 'web')
  // Also covers the second launch after a direct seed, including a user who
  // deliberately removed the profile patch. Never fall back over an existing profile.
  if (present(join(dshHome, 'cordis.patch.yml'))) return false
  if (target === 'web' || present(profiles)) {
    ensurePrivateDirectoryNoFollow(profiles, 0o700, { existingMode: 'preserve' })
    if (present(web)) return false
  }
  try {
    if (target === 'web') {
      ensurePrivateDirectoryNoFollow(web, 0o700)
      createPrivateFileExclusiveNoFollow(join(web, 'cordis.patch.yml'), profileLocale, { mode: 0o600 })
    } else {
      createPrivateFileExclusiveNoFollow(join(dshHome, 'settings.yaml'), 'locale:\n  preference: zh\n', { mode: 0o600 })
    }
    return true
  } catch (error) {
    // O_EXCL refuses every existing leaf, including a symlink, without opening or modifying
    // it; the dsh settings service owns existing documents.
    if ((error as { code?: unknown } | null)?.code === 'EEXIST') return false
    throw error
  }
}

function supportsProfileLocale(input: LocalHostGraphOverlayInput, template: readonly string[] | null): boolean {
  if (!template?.includes(WEB_APP_BUNDLE_PACKAGE_NAME)) return false
  const bundle = profileBundlePatchReader(input)(WEB_APP_BUNDLE_PACKAGE_NAME)
  if (!bundle.ok) return false
  const rows = bundle.patches.flatMap(parsePatchRows).filter(row => row.id === 'locale')
  return rows.length === 1 && rows[0]?.names.length === 1 && rows[0].names[0] === localePlugin
}

/**
 * Drop the local `--patch` overlay file. Called by every resolution that passes NO overlay,
 * so the file's presence keeps meaning exactly "the last spawn passed it" — the desktop probe
 * reads it as a mount fact, and a leftover would report a row the current tree does not carry.
 * An undeletable file is a broken state root: fail loud, never a silent skip.
 */
function clearHostGraphPatchOverlay(stateDir: string): void {
  rmSync(join(stateDir, HOST_GRAPH_PATCH_FILENAME), { force: true })
}

/** Inputs of one local host-graph overlay resolution (see {@link resolveLocalHostGraphOverlay}). */
export interface LocalHostGraphOverlayInput {
  /** The control-plane state root (the overlay lives directly under it). */
  readonly stateDir: string
  /** The managed dsh home (the profile's own patch layer is read from under it). */
  readonly dshHome: string
  /**
   * The dsh workspace/install root: the installation anchor an enabled profile BUNDLE is
   * resolved from (the profile anchor is always probed too). Optional so a synthetic caller
   * without a runtime tree can still resolve the profile-only anchors.
   */
  readonly dshWorkspacePath?: string | null
  /**
   * Id-targeted disables for rows a profile BUNDLE mounts (P5b-0); defaults to the canonical
   * registry in bundle-row-disables.ts. Tests pass their own list to pin the semantics.
   */
  readonly bundleRowDisables?: readonly BundleRowDisableTarget[]
  /** The resolved seed registry entries (the four base host packages + extras). */
  readonly entries: readonly SeedEntry[]
  /**
   * Local startup upstream plugin rows (Swift only): the resource roots the sidecar
   * entry resolves (payload + office-skills). Each capability is gated independently
   * and appended to the same `--patch` overlay as a second top-level `- insert:`
   * object with absolute-path config — a missing payload/assets tree emits NO row for
   * that capability (diagnosed, never fatal), and a row the user profile patch already
   * owns is skipped. Absent = this deployment mounts no upstream startup row.
   */
  readonly startupPluginCapabilities?: StartupPluginCapabilities
  /** Informational sink (the plane's logger in production). */
  readonly log?: (message: string) => void
  /** Warning sink (absent/stub seed sources). */
  readonly warn?: (message: string) => void
  /** Error sink for a packaged host entry whose sourceDir exists but lacks its built artifact;
   *  defaults to `warn` so a caller wiring only the warn sink still sees it. */
  readonly error?: (message: string) => void
  /**
   * Environment deciding the opt-in host-log bridge. Defaults to EMPTY (bridge off) so a
   * synthetic caller never picks up the ambient shell by accident; production passes
   * `process.env` explicitly.
   */
  readonly env?: NodeJS.ProcessEnv
  /**
   * 安全模式（C4）：true = 本次解析不 seed 任何条目不传 --patch。缺省按 `env` 里的
   * DSH_CHAMBER_SAFE_MODE=1 判定；装配侧（createControlPlane）把自己解析出的
   * safeMode 显式传进来，避免「选项 true 而 env 未设」时两处读点分叉。
   */
  readonly safeMode?: boolean
  /**
   * Receives the probe domains backed by the host packages this resolution actually seeds,
   * so the desktop's activation expectation set follows the real seed set. Optional.
   */
  readonly onSeededProbeDomains?: (domains: readonly string[]) => void
}

function webManifest(dshHome: string): string {
  return join(dshHome, 'profiles', 'web', 'package.json')
}

/**
 * The managed web profile's `dsh.profile.bundles` layer — the enabled bundle list the local
 * overlay resolves bundle-mounted rows against (null until the profile exists).
 *
 * An unreadable or unparseable manifest is fail-closed because the overlay cannot prove
 * which bundle rows must be disabled. An absent manifest has not selected a bundle layer yet. Return null
 * so the first start can resolve the packaged defaults.
 */
function profileBundleLayer(dshHome: string): string[] | null {
  const manifestPath = webManifest(dshHome)
  let text: string
  try {
    text = readFileSync(manifestPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(
      `bundle enablement: cannot read ${manifestPath} (${error instanceof Error ? error.message : String(error)}); refusing to start with an unknown bundle layer`,
    )
  }
  const parsed = parsePluginManifest(text)
  if (!parsed.ok) {
    throw new Error(
      `bundle enablement: the local web profile manifest is unusable (${parsed.fault}); refusing to start with an unknown bundle layer`,
    )
  }
  return parsed.bundles
}

/** Inspect a missing template off the serving thread. No managed writes until
 * the lifecycle owner has rechecked the epoch, runtime and writer gate. */
export async function prepareLocalHostGraphOverlay(
  input: LocalHostGraphOverlayInput,
  signal: AbortSignal,
): Promise<(assertCurrent?: () => void) => Promise<string | null>> {
  const safeMode = input.safeMode ?? isSafeModeEnabled(input.env ?? {})
  let template: string[] | null = null
  if (!safeMode && input.dshWorkspacePath && !lstatSync(webManifest(input.dshHome), { throwIfNoEntry: false })) {
    template = await readDefaultWebBundles(input.dshWorkspacePath, signal)
  }
  return (assertCurrent = () => signal.throwIfAborted()) => {
    signal.throwIfAborted()
    const target = supportsProfileLocale(input, template) ? 'web' : 'legacy'
    if (seedDshHomeDefaults(input.dshHome, target)) input.log?.(`dsh-home: seeded ${target} locale default (zh)`)
    return resolveLocalHostGraphOverlay(input, template, assertCurrent)
  }
}

const clientHmrId = 'client-hmr'
const clientHmrName = '@deepseek-ai/dsh-client-hmr'
const packagedHmrPollIntervalMs = 15_000

/** Override only a unique official web-app row with no user-owned configuration. */
function webAppOverrides(
  input: LocalHostGraphOverlayInput,
  profilePatch: string | null,
  bundles: readonly string[],
  readBundle: ReturnType<typeof profileBundlePatchReader>,
): string {
  const capabilities = input.startupPluginCapabilities
  const directory = capabilities?.windowsInstallationDirectory
  const packaged = capabilities?.packagedDshWorkspace
  const slowHmr = packaged !== undefined && input.dshWorkspacePath === packaged
  if (!slowHmr && directory === undefined) return ''
  if (!bundles.includes(WEB_APP_BUNDLE_PACKAGE_NAME)) return ''
  const bundle = readBundle(WEB_APP_BUNDLE_PACKAGE_NAME)
  if (!bundle.ok) return ''
  const profile = profilePatch === null ? [] : parsePatchRows(profilePatch)
  const rows = bundle.patches.flatMap(parsePatchRows)
  function available(id: string, name: string): boolean {
    if (profile.some(row => row.id === id)) return false
    const matches = rows.filter(row => row.id === id)
    return matches.length === 1 && matches[0]?.names.length === 1 && matches[0].names[0] === name
  }
  let patch = ''
  if (slowHmr && available(clientHmrId, clientHmrName)) {
    patch += `- id: ${clientHmrId}\n  config:\n    pollIntervalMs: ${packagedHmrPollIntervalMs}\n`
  }
  // The stock web profile ignores DSH_DESKTOP_INSTALLATION_DIRECTORY.
  // Keep the policy on the Host so aliases and folder edits use its own checks.
  if (directory !== undefined && available('workspace-controller', '@deepseek-ai/dsh-api-workspace-controller')) {
    // A drive-relative root such as "\\App" fails the host's startup validation.
    const root = win32.parse(directory).root
    if (!win32.isAbsolute(directory) || root === '\\' || root === '/' || /[\r\n\0]/u.test(directory)) {
      throw new Error('Invalid installation directory')
    }
    patch += `- id: workspace-controller\n  config:\n    installationDirectory: ${JSON.stringify(directory)}\n`
  }
  return patch
}

/**
 * Resolve one local spawn's `--patch` overlay, or null when that spawn passes none.
 *
 * The overlay carries ONLY the rows the profile's own `cordis.patch.yml` does not already
 * own (loader identities are global: a duplicated id/name pair is a boot failure, so an
 * already user-owned row is reused, never repeated), PLUS the id-targeted non-insert rows
 * this spawn must apply above every layer — currently the official open-in HOST half's
 * disable when chamber's own open-in host package is seeded (the renderer page-own-skips the
 * official CLIENT row, so its webServer routes would be a second live wire face with no
 * caller) and a P5b-0 id-targeted disable for a row an enabled profile BUNDLE mounts (see
 * bundle-row-disables.ts: an unenabled bundle is an idempotent skip, an enabled one whose row
 * cannot be proven is fail-closed). Those disables are NOT insert identities and are emitted
 * even when the profile patch owns every chamber row.
 *
 * Local desktop startup rows ride the same overlay as a SECOND top-level
 * `- insert:` object (startup-plugin-rows.ts): the primary-runtime/workspace-dependencies
 * row and the office-skills row, each carrying absolute-path config. The capability roots
 * come from the owning desktop shell; each row is gated independently on its resources and skipped
 * (with a diagnostic) when absent, and a row the profile patch already owns is skipped.
 * A startup-only overlay is a valid `--patch` too.
 *
 * The no-overlay paths REMOVE a leftover overlay file, keeping the desktop probe's invariant:
 * the file exists exactly when the spawn about to run passes it.
 */
export async function resolveLocalHostGraphOverlay(
  input: LocalHostGraphOverlayInput,
  template: string[] | null = [],
  assertCurrent?: () => void,
): Promise<string | null> {
  const { stateDir, dshHome, entries: baseEntries } = input
  const log = input.log ?? (() => {})
  const warn = input.warn ?? (() => {})
  const error = input.error ?? warn
  // 安全模式（C4）：本次启动一条 seed 都不写——不刷新 profile 包、不生成/传
  // --patch overlay、期望集发空集（激活探针不得按上次的域做 exact-set 裁决）。
  // 遗留 overlay 必须清掉：「文件存在 ⟺ 本次 spawn 会传它」是 desktop 探针读的
  // 不变式，陈旧文件会把「没 seed」误读成「seed 了」。
  if (input.safeMode ?? isSafeModeEnabled(input.env ?? {})) {
    clearHostGraphPatchOverlay(stateDir)
    input.onSeededProbeDomains?.([])
    log(`安全模式：跳过 chamber 宿主包 seeding（${baseEntries.length} 条 seed 条目）；下次普通启动自动恢复`)
    return null
  }
  // The profile can appear while the scratch probe runs. Its choices win.
  const enabledBundles = profileBundleLayer(dshHome) ?? template
  if (enabledBundles === null) throw new Error('bundle enablement: web profile disappeared during preparation')
  // Opt-in host-log bridge: ONE extra seed entry while DSH_CHAMBER_HOST_LOG_LEVEL is set for
  // this spawn. With the switch absent the entry list (and every overlay byte below) carries none.
  const bridgeEntry = planHostLogBridge({ stateDir, env: input.env ?? {}, warn })
  const entries = bridgeEntry === null ? baseEntries : [...baseEntries, bridgeEntry]
  // Migrate the pre-fix seed copies out of the profile's pnpm-owned tree. A copy there
  // shadows the fallback-level seed (Node searches the deeper node_modules first) and is
  // pruned by every `dsh plugin add/remove`, the exact failure the fallback level ends.
  // Runs before any availability decision: a stub entry's stale copy is still a shadow.
  for (const entry of entries) {
    if (removeLegacySeedCopy(dshHome, entry.insert.name)) {
      log(
        `${entry.insert.id}: removed the legacy ${entry.insert.name} copy from the profile's pnpm-managed node_modules`,
      )
    }
  }
  // An extra entry with no packaged source is warned, never fatal — but the wording
  // distinguishes a true stub from a desktop-synced entry awaiting its first sync. The base
  // packaged dirs keep their silent-skip behavior (absent source or dist = no row).
  for (const entry of entries) {
    if (entry.sourceDir === null || !existsSync(entry.sourceDir)) {
      const message = `seed entry '${entry.insert.id}' (${entry.insert.name}): source absent; skipped`
      if (entry.source === 'desktop-synced') log(`${message} (awaiting the first desktop sync)`)
      else warn(`${message} (stub: package not shipped in this runtime)`)
      continue
    }
    // A sourceDir that EXISTS without dist/index.js is filtered out below: a packaged host
    // package missing its artifact is a real defect and must not disappear silently.
    const artifact = join(entry.sourceDir, 'dist', 'index.js')
    if (!existsSync(artifact)) {
      const message = `seed entry '${entry.insert.id}' (${entry.insert.name}): built artifact missing at ${artifact}; skipped — this spawn has no --patch row for it`
      if (entry.kind === 'host' && entry.source === 'packaged') error(message)
      else warn(message)
    }
  }
  // 影子条目若缺 probeDomains，会让该宿主域在激活期望集中静默消失——必须 loud。桥接条目无宿主域，排除在外。
  for (const entry of baseEntries) {
    if (entry.kind === 'host' && (entry.probeDomains ?? []).length === 0) {
      warn(
        `seed entry '${entry.insert.id}' (${entry.insert.name}): host entry without probeDomains; its chamber domain will not be probed`,
      )
    }
  }
  const available = entries
    .filter(entry => entry.sourceDir !== null && existsSync(join(entry.sourceDir, 'dist', 'index.js')))
    // A desktop-synced cache dir can be an INCOMPLETE PUBLISH RESIDUE: the cache writes
    // artifacts first and the manifest (the commit mark) last, so a crash between the two
    // leaves dist/index.js without package.json. That residue must never block a spawn
    // (the preflight below only gates PACKAGED defects), so it is warned + skipped like a
    // first-sync miss. The cached version stays null for this package, so the desktop's
    // version gate re-uploads BOTH files on its next ready edge.
    .filter(entry => {
      // Completeness is derived from the shared seed tuple (HOST_PACKAGE_SEED_FILES), not from
      // the two file names: a third declared file must not pass this filter and then throw in
      // the seeder (provisioning state never stops a spawn).
      if (
        entry.source !== 'desktop-synced' ||
        HOST_PACKAGE_SEED_FILES.every(relative => existsSync(join(entry.sourceDir as string, relative)))
      )
        return true
      warn(
        `seed entry '${entry.insert.id}' (${entry.insert.name}): desktop sync incomplete (a declared seed file is missing); skipped — the next desktop sync re-uploads`,
      )
      return false
    })
    .map(entry => ({
      label: entry.insert.id,
      sourceDir: entry.sourceDir as string,
      seedFiles: entry.seedFiles,
      insert: entry.insert,
      packageName: entry.insert.name,
      probeDomains: entry.probeDomains ?? [],
    }))
  // The callback fires on the empty set too, so a previously seeded plane resets instead of keeping a stale domain list.
  input.onSeededProbeDomains?.(available.flatMap(entry => entry.probeDomains))

  // The user profile patch is read ONCE here: the startup rows' reuse decision and the
  // chamber rows' identity reconciliation below must see the same layer.
  const profilePatchPath = join(dshHome, 'profiles', 'web', 'cordis.patch.yml')
  const profilePatch = existsSync(profilePatchPath) ? readFileSync(profilePatchPath, 'utf8') : null
  // Local desktop startup rows: pure planning (no writes), gated per
  // capability root and appended to this same overlay. Planner failures are limited to
  // relative capability roots (programming errors); a missing payload/assets tree or a
  // user-owned row is a diagnosed skip.
  let startupRows: StartupPluginRow[] = []
  if (input.startupPluginCapabilities !== undefined) {
    if (input.dshWorkspacePath === undefined || input.dshWorkspacePath === null) {
      log('startup plugin rows: workspace path is unresolved; skipped')
    } else {
      startupRows = planStartupPluginRows({
        capabilities: input.startupPluginCapabilities,
        workspacePath: input.dshWorkspacePath,
        dshHome,
        profilePatch,
        log,
        warn,
      })
    }
  }
  // Does THIS spawn actually mount a local skill-office row? Only then may the bundle's
  // own row be force-disabled: capability presence alone is not a mount (the planner
  // skips on an absent/incomplete assets tree or an uninstalled workspace package), and
  // disabling there would remove the only office mount. A user-profile row with the same
  // identity is a live local mount too (the planner's own row is reused, not repeated).
  const mountsLocalOfficeSkills =
    input.startupPluginCapabilities !== undefined &&
    (startupRows.some(row => row.id === STARTUP_PLUGIN_ROWS.officeSkills.id) ||
      profileOwnsStartupRow(profilePatch, STARTUP_PLUGIN_ROWS.officeSkills))
  // Resolve and validate bundle-row policy even when this start mounts no seed packages.
  const readBundlePatches = profileBundlePatchReader({ dshHome, dshWorkspacePath: input.dshWorkspacePath })
  const webOverrides = webAppOverrides(input, profilePatch, enabledBundles, readBundlePatches)
  const bundleDisables = resolveBundleRowDisables({
    enabledBundles,
    readBundlePatches,
    // Tests pin their own list; the production default adds the web-app office-row
    // disable exactly when this spawn mounts a local office row (rc.2 double mount would
    // throw in the skill registry — see bundle-row-disables.ts).
    targets: input.bundleRowDisables ?? bundleRowDisableTargetsForSpawn({ mountsLocalOfficeSkills }),
    log,
  })
  const office = WEB_APP_SKILL_OFFICE_ROW
  const officeDisable = bundleDisables.findIndex(row => row.id === office.id && row.name === office.name)
  let officeOverlay = ''
  if (
    officeDisable !== -1 &&
    startupRows.some(row => row.id === STARTUP_PLUGIN_ROWS.officeSkills.id) &&
    input.dshWorkspacePath != null &&
    hasInstalledOfficeSkills(input.dshWorkspacePath)
  ) {
    startupRows = startupRows.filter(row => row.id !== STARTUP_PLUGIN_ROWS.officeSkills.id)
    bundleDisables.splice(officeDisable, 1)
    // Point the official provider at the bundled Python environment. Its package
    // serves the skills from the assets that survived pruning.
    officeOverlay = `- id: ${office.id}\n  name: '${office.name}'\n  config:\n    pythonEnvironment: workspace-dependencies\n`
  }
  const startupOverlay = renderStartupPluginInserts(startupRows) + officeOverlay + webOverrides
  if (available.length === 0 && bundleDisables.length === 0 && startupOverlay === '') {
    clearHostGraphPatchOverlay(stateDir)
    return null
  }
  // Preflight every declared package before writing any of them. A damaged
  // second artifact must not leave the first package partially refreshed. The availability
  // filter above already excluded the incomplete desktop-synced residue, so only a PACKAGED
  // defect can reach this throw: provisioning state never stops the managed dsh starting.
  for (const entry of available) {
    const manifest = join(entry.sourceDir, 'package.json')
    if (!existsSync(manifest)) {
      throw new Error(`${entry.label}: built seed package is missing ${manifest}`)
    }
  }
  // Loader identities are global across the profile patch and this overlay: reuse an exact
  // user-owned row, but fail before any write when an id/name is duplicated or bound differently.
  // The canonical renderer rejects an empty row list, so a startup/disable-only overlay skips
  // the chamber reconciliation entirely (there is no chamber insert to place).
  const overlayInserts =
    available.length === 0
      ? []
      : missingHostPackageInserts(
          profilePatch,
          available.map(entry => entry.insert),
        )
  // The validated package names are unique. Keep each package's file order,
  // but overlap independent fsync calls. Drain every writer even on failure:
  // stop/restore must never inherit a still-running write.
  const seeded = await Promise.allSettled(
    available.map(entry =>
      ensureSeedPackage(dshHome, entry.packageName, entry.sourceDir, entry.seedFiles, assertCurrent),
    ),
  )
  assertCurrent?.()
  for (const [index, result] of seeded.entries()) {
    if (result.status === 'rejected') throw result.reason
    const entry = available[index]!
    if (result.value) log(`${entry.label}: seeded ${entry.packageName} into the profile module fallback`)
  }
  // The official web bundle's open-in HOST row is superseded exactly when chamber's own
  // open-in host package is actually seeded (the renderer page-own-skips the official CLIENT
  // row, so its webServer routes would be a second live wire face). The disable rides the SAME
  // overlay, which composes after every bundle and user layer, so a user layer that re-enabled
  // the row is superseded too. The condition is the SEEDED set, not the registry.
  const disables = [
    ...(available.some(entry => entry.insert.id === HOST_OPEN_IN_INSERT_ID) ? [OFFICIAL_OPEN_IN_DISABLE] : []),
    ...bundleDisables,
  ]
  if (overlayInserts.length === 0 && disables.length === 0 && startupOverlay === '') {
    clearHostGraphPatchOverlay(stateDir)
    return null
  }
  // The startup block is the overlay's second top-level `- insert:` object, appended after
  // the chamber rows and their id-targeted disables; zero rows render as '' (legacy bytes).
  return buildPatchOverlay(stateDir, overlayInserts, disables, startupOverlay)
}
