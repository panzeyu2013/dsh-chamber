/**
 * Bundle-layer id-targeted disables for the local `--patch` overlay (P5b-0).
 *
 * WHY. A row chamber must force OFF can be mounted by an upstream BUNDLE layer (the forge
 * bundle's GitHub provider) rather than by a chamber seed, so there is no insert row to
 * omit: only an id-targeted `disabled` can turn it off. But an id-targeted patch addresses
 * the row by a STRING, and the dsh loader treats an unmatched id or a name mismatch as a
 * per-entry warning that skips the patch — a misspelled id would leave the row enabled
 * while the overlay looks correct. The bundle's own patch file is the only source of truth
 * for the row's identity, so this module verifies against it and implements the two
 * required semantics:
 *
 *   - bundle NOT enabled (P5b is opt-in, so this is the default) → the row will not exist
 *     at boot: the target is skipped with a diagnostic (idempotent, never a boot failure);
 *   - bundle ENABLED but the target id ABSENT → skipped with a diagnostic: that is the
 *     legitimate shape of an OLDER dsh runtime whose bundle does not mount the row yet
 *     (runtime rollback must keep spawning), and a retired row has nothing to disable;
 *   - bundle ENABLED and the row is present but unprovable → fail-closed (throw): a row
 *     bound to another package (name mismatch), the same package name bound to a DIFFERENT
 *     loader id (upstream rename — the id-targeted disable would silently no-op and the
 *     duplicate mount would only surface later), an unreadable bundle, or two rows
 *     claiming the id.
 *
 * IO is injected (the enabled-bundle list and a patch reader) so the decision is
 * unit-testable without a dsh installation; {@link profileBundlePatchReader} is the
 * production reader over the managed profile and dsh installation anchors.
 */

import { existsSync, readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join } from 'node:path'
import { parsePatchRows } from './cordis-inserts.ts'
import type { CordisDisablePatch } from './cordis-inserts.ts'

/** One row a bundle layer mounts that the local overlay must force off. */
export interface BundleRowDisableTarget {
  /** The bundle package that mounts the row (a `dsh.profile.bundles` member). */
  readonly bundle: string
  /** The loader entry id inside that bundle's patch (top level or inside a group). */
  readonly id: string
  /** The exact package name the row must be bound to; a name mismatch is fail-closed. */
  readonly name: string
}

/** The forge bundle (official OPTIONAL bundle; P5b is opt-in). */
export const FORGE_BUNDLE_PACKAGE_NAME = '@deepseek-ai/dsh-experimental-forge-bundle'

/** The web-app bundle: the managed web profile's always-enabled surface bundle. */
export const WEB_APP_BUNDLE_PACKAGE_NAME = '@deepseek-ai/dsh-web-app'

/**
 * The forge bundle's GitHub provider row. RECORDED DIFFERENCE (2026-11-29 review): the PR/MR
 * main panels are rendered by the vendor ui-conversation / ui-sidebar-right rows, but the
 * chamber's self-built sidebar renders `sidebar.panellist` and `sidebar.session.row.hover` but
 * does not adopt the `sidebar.session.row.trailing` family (design 09 §3.5), and
 * the PR surface has no real-machine acceptance yet. Keeping the provider rows off keeps the
 * un-accepted surface out of the default path; retire this target when the sidebar adopts
 * those seats AND the surface passes acceptance.
 *
 * P5b keeps GitHub off: with the provider disabled
 * the worktree UI/tool stay complete (it only injects the GitHub host half), and the
 * trailing-glyph/PR surface is deferred. The bundle mounts the row itself, so the only
 * channel is this id-targeted disable.
 */
export const FORGE_GITHUB_ROW: BundleRowDisableTarget = {
  bundle: FORGE_BUNDLE_PACKAGE_NAME,
  id: 'forge-github',
  name: '@deepseek-ai/dsh-experimental-forge-github',
}

/**
 * The forge bundle's GitLab provider row (alpha.1 新增第 7 行). Same posture as GitHub:
 * with the provider disabled the worktree UI/tool stay complete; the GitLab host half
 * (change-request surface) is not shipped. The row is mounted by the bundle patch, so the
 * only channel is this id-targeted disable.
 */
export const FORGE_GITLAB_ROW: BundleRowDisableTarget = {
  bundle: FORGE_BUNDLE_PACKAGE_NAME,
  id: 'forge-gitlab',
  name: '@deepseek-ai/dsh-forge-gitlab',
}

/**
 * rc.2 web-app mounts its own `skill-office` row in EVERY profile (from the package's
 * packaged assets). The Swift sidecar payload's runtime tree is pruned — Markdown outside
 * `docs/`, `skills/` and `references/` is deleted, including the packaged `assets/`
 * `SKILL.md` files — so that row cannot serve
 * skills from the payload; the local spawn mounts its own `chamber-office-skills` row with
 * `assetRoot` pointing at the prune-surviving sibling copy. Two live skill-office mounts
 * would register the same `dsh-office` skill provider twice, and the skill registry makes
 * the second registration throw (packages/skill/skill/src/index.ts: registerProvider
 * duplicate-name guard), so the bundle row MUST be force-disabled whenever the local row
 * is mounted. The rc.2 workspace-dependencies row needs no disable: its
 * `profileContext?.name !== 'desktop' || !DSH_PRIMARY_RUNTIME` gate keeps it disabled under
 * the managed `--profile web` host, so the chamber row is the only mount there.
 */
export const WEB_APP_SKILL_OFFICE_ROW: BundleRowDisableTarget = {
  bundle: WEB_APP_BUNDLE_PACKAGE_NAME,
  id: 'skill-office',
  name: '@deepseek-ai/dsh-skill-office',
}

/**
 * alpha.1 web-app mounts the Remote Connection row (host and client halves in one package)
 * in EVERY profile; the web-app bundle patch is unchanged between alpha.1 and alpha.2, so
 * this row exists for every runtime this pin can serve. The client half already
 * short-circuits under the desktop shell
 * (`'dshDesktop' in globalThis`), but the host half registers an ANONYMOUS `/` route
 * (the login/pairing landing page) on the loopback managed host; force-disabling the row
 * restores the rc.3 posture where `/` requires authentication and removes the dead
 * pairing card from the gateway shape. Unlike the office row this disable is
 * UNCONDITIONAL — no local mount competes for the row, so every spawn carries it.
 * Idempotent by construction: a profile without the web-app layer (first boot before the
 * web template materializes; `local-host-seeding.ts` profileBundleLayer returns []) or an
 * older runtime whose bundle lacks the row skips with a diagnostic.
 */
export const WEB_APP_REMOTE_CONNECTION_ROW: BundleRowDisableTarget = {
  bundle: WEB_APP_BUNDLE_PACKAGE_NAME,
  id: 'remote-connection',
  name: '@deepseek-ai/dsh-client-remote-connection',
}

/** The canonical bundle-row disable registry (the local overlay applies it every spawn). */
export const BUNDLE_ROW_DISABLES: readonly BundleRowDisableTarget[] = [
  FORGE_GITHUB_ROW,
  FORGE_GITLAB_ROW,
  WEB_APP_REMOTE_CONNECTION_ROW,
]

/**
 * The disable targets one LOCAL spawn must carry. `mountsLocalOfficeSkills` is the
 * caller's PLAN RESULT — "this spawn will actually mount a local skill-office row"
 * (the planner's `chamber-office-skills` row, or a user-profile layer row with the same
 * identity), never mere capability presence: an incomplete assets/workspace state skips
 * the local row, so disabling the bundle row there would remove the only office mount
 * (over-disable). A caller without a local mount (Electron/CLI/tests, or an incomplete
 * Swift resource set) leaves the bundle row enabled; the upstream row is then the only
 * mount, subject to payload prune (a payload concern, not a spawn-plan concern).
 */
export function bundleRowDisableTargetsForSpawn(input: {
  readonly mountsLocalOfficeSkills: boolean
}): readonly BundleRowDisableTarget[] {
  return input.mountsLocalOfficeSkills ? [...BUNDLE_ROW_DISABLES, WEB_APP_SKILL_OFFICE_ROW] : BUNDLE_ROW_DISABLES
}

/** Loader ids are plain words; bundle/row package names are scoped package specifiers. */
const TARGET_ID_PATTERN = /^[a-zA-Z0-9._-]+$/
const TARGET_PACKAGE_PATTERN = /^@[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/

/**
 * Fail-loud registry pin (runs at load): a malformed target would only surface at render
 * time (or, worse, silently no-op through the loader's warning path), and a duplicate
 * bundle+id pair would make the emitted overlay ambiguous. Throws, never warns.
 */
export function assertBundleRowDisableTargets(targets: readonly BundleRowDisableTarget[] = BUNDLE_ROW_DISABLES): void {
  const seen = new Set<string>()
  for (const target of targets) {
    if (!TARGET_PACKAGE_PATTERN.test(target.bundle)
      || !TARGET_ID_PATTERN.test(target.id)
      || !TARGET_PACKAGE_PATTERN.test(target.name)) {
      throw new Error(`bundle row disable: invalid target ${JSON.stringify(target)}`)
    }
    const key = `${target.bundle}#${target.id}`
    if (seen.has(key)) throw new Error(`bundle row disable: duplicate target ${JSON.stringify(target)}`)
    seen.add(key)
  }
}

assertBundleRowDisableTargets()

/** One bundle's patch read: every declared patch text in application order, or why not. */
export type BundlePatchRead =
  | { readonly ok: true; readonly patches: readonly string[] }
  | { readonly ok: false; readonly reason: string }

/** Inputs of one bundle-row disable resolution. */
export interface BundleRowDisableInput {
  /** `dsh.profile.bundles` from the managed profile manifest (the enabled layer list). */
  readonly enabledBundles: readonly string[]
  /** Read every patch file the bundle declares, in application order. */
  readonly readBundlePatches: (bundleName: string) => BundlePatchRead
  /** Targets to apply; defaults to {@link BUNDLE_ROW_DISABLES}. */
  readonly targets?: readonly BundleRowDisableTarget[]
  /** Diagnostic sink for the idempotent skip (never a failure sink). */
  readonly log?: (message: string) => void
}

/** `'a'`, `'a', 'b'` or `no package name` for one row's name scalars. */
function describeNames(names: readonly string[]): string {
  return names.length === 0 ? 'no package name' : names.map(name => `'${name}'`).join(', ')
}

/**
 * Resolve the disable rows this spawn must carry for bundle-mounted rows.
 *
 * Idempotency/rollback: a target whose bundle is not enabled, or whose bundle patch does
 * not mount the target id at all (an older runtime/pin, or a retired row), is skipped with
 * a diagnostic — there is nothing to disable, and failing here would break the supported
 * dsh-runtime version switch/rollback. Fail-closed: once the id IS present, it must be
 * provable (see the module comment); a rename (same package name, different id) throws so
 * the duplicate mount cannot silently reappear behind a no-op disable.
 */
export function resolveBundleRowDisables(input: BundleRowDisableInput): CordisDisablePatch[] {
  const targets = input.targets ?? BUNDLE_ROW_DISABLES
  assertBundleRowDisableTargets(targets)
  const enabled = new Set(input.enabledBundles)
  const log = input.log ?? (() => {})
  const reads = new Map<string, BundlePatchRead>()
  const claimed = new Set<string>()
  const disables: CordisDisablePatch[] = []
  for (const target of targets) {
    if (!enabled.has(target.bundle)) {
      log(`bundle row disable: bundle '${target.bundle}' is not enabled; the id-targeted disable for '${target.id}' is skipped (the row does not exist at boot — idempotent)`)
      continue
    }
    let read = reads.get(target.bundle)
    if (read === undefined) {
      read = input.readBundlePatches(target.bundle)
      reads.set(target.bundle, read)
    }
    if (!read.ok) {
      throw new Error(
        `bundle row disable: bundle '${target.bundle}' is enabled but its patch could not be read (${read.reason}); `
          + `cannot prove row '${target.id}' — refusing to start (fail-closed)`,
      )
    }
    const allRows = parsePatchRows(read.patches.join('\n'))
    const rows = allRows.filter(row => row.id === target.id)
    if (rows.length === 0) {
      // Absent target id = an older runtime/pin whose bundle does not mount the row yet
      // (runtime rollback must keep spawning), or a retired row: nothing to disable.
      // A row bound to the same PACKAGE under another id is a rename, not an absence —
      // the id-targeted disable would silently no-op, so that stays fail-closed.
      const renamed = allRows.filter(row => row.names.includes(target.name))
      if (renamed.length > 0) {
        throw new Error(
          `bundle row disable: bundle '${target.bundle}' binds package '${target.name}' to loader id(s) `
            + `${JSON.stringify(renamed.map(row => row.id))} instead of '${target.id}' — the row was renamed; `
            + 'an id-targeted disable would silently no-op (fail-closed)',
        )
      }
      log(`bundle row disable: bundle '${target.bundle}' mounts no row with id '${target.id}' `
        + '(older runtime/pin, or the row was retired); nothing to disable — skipped')
      continue
    }
    if (rows.length > 1) {
      throw new Error(
        `bundle row disable: bundle '${target.bundle}' mounts the loader id '${target.id}' ${rows.length} times; `
          + 'refusing to choose one (fail-closed)',
      )
    }
    const names = rows[0]!.names
    if (names.length !== 1 || names[0] !== target.name) {
      throw new Error(
        `bundle row disable: bundle '${target.bundle}' binds '${target.id}' to ${describeNames(names)} instead of `
          + `'${target.name}' — the loader would skip the disable as a name mismatch (fail-closed)`,
      )
    }
    if (claimed.has(target.id)) {
      throw new Error(`bundle row disable: loader id '${target.id}' is targeted twice; the overlay would carry a duplicate row`)
    }
    claimed.add(target.id)
    disables.push({ id: target.id, name: target.name })
  }
  return disables
}

/** The managed web profile directory under a dsh home. */
function profileDirOf(dshHome: string): string {
  return join(dshHome, 'profiles', 'web')
}

/**
 * The installation anchors dsh-app-boot resolves a bundle from (its own package first,
 * then the profile): the installed layout carries the dsh app under
 * `node_modules/@deepseek-ai/dsh`, the source layout under `apps/cli`. Absent anchors
 * contribute nothing; the profile anchor is always included by the reader itself.
 */
function installationAnchors(dshWorkspacePath: string | null | undefined): string[] {
  if (dshWorkspacePath === null || dshWorkspacePath === undefined || dshWorkspacePath === '') return []
  return [
    join(dshWorkspacePath, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(dshWorkspacePath, 'apps', 'cli', 'package.json'),
  ]
}

/** Node's own node_modules lookup order from one anchor, probing for the package manifest
 *  (never requiring the package to export `./package.json`). */
function packageDirFromAnchor(anchor: string, packageName: string): string | null {
  let searchPaths: string[]
  try {
    searchPaths = nodeModule.createRequire(anchor).resolve.paths(packageName) ?? []
  } catch {
    return null
  }
  for (const searchPath of searchPaths) {
    const candidate = join(searchPath, packageName)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return null
}

/** The patch file paths a bundle manifest declares (`dsh.bundle.patch`), or why not. */
function bundlePatchFiles(packageDir: string): { files: string[] } | { reason: string } {
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  } catch (error) {
    return { reason: `its package.json is unreadable (${error instanceof Error ? error.message : String(error)})` }
  }
  const bundle = (manifest as { dsh?: { bundle?: { patch?: unknown } } } | null)?.dsh?.bundle
  if (bundle === null || typeof bundle !== 'object') return { reason: 'its package.json declares no dsh.bundle' }
  const declared = bundle.patch
  const files = typeof declared === 'string'
    ? [declared]
    : Array.isArray(declared) && declared.every(file => typeof file === 'string') ? declared : null
  if (files === null || files.length === 0) {
    return { reason: 'its package.json declares dsh.bundle.patch as neither a file path nor a list of file paths' }
  }
  return { files }
}

/**
 * The production bundle-patch reader for the managed local instance: resolve the bundle
 * package the way dsh-app-boot does (installation anchors first, then the profile
 * directory), read its declared patch files in application order, and return their text.
 * Anything unreadable is reported as a reason (the caller decides fail-closed), never a
 * silent empty read.
 */
export function profileBundlePatchReader(
  input: { readonly dshHome: string; readonly dshWorkspacePath?: string | null },
): (bundleName: string) => BundlePatchRead {
  const profileAnchor = join(profileDirOf(input.dshHome), 'package.json')
  const anchors = [...installationAnchors(input.dshWorkspacePath), profileAnchor].filter(anchor => existsSync(anchor))
  return bundleName => {
    let packageDir: string | null = null
    for (const anchor of anchors) {
      packageDir = packageDirFromAnchor(anchor, bundleName)
      if (packageDir !== null) break
    }
    if (packageDir === null) {
      return { ok: false, reason: 'the bundle package is not installed in the dsh installation or the profile' }
    }
    const declared = bundlePatchFiles(packageDir)
    if ('reason' in declared) return { ok: false, reason: declared.reason }
    const patches: string[] = []
    for (const file of declared.files) {
      const path = join(packageDir, file)
      try {
        patches.push(readFileSync(path, 'utf8'))
      } catch (error) {
        return { ok: false, reason: `its declared patch ${path} is unreadable (${error instanceof Error ? error.message : String(error)})` }
      }
    }
    return { ok: true, patches }
  }
}
