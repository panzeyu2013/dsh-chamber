/**
 * scripts/lib/build-artifacts.mjs - the SINGLE source of the untracked
 * build-time artifact set (clean checkouts bootstrap it with
 * 'pnpm run build:artifacts').
 *
 * Consumers (all import this module; none re-declares a path):
 *  - scripts/dev/bootstrap/ensure-artifacts.mjs - bootstrap/--check by artifactEntriesForGroups(groups) (ARTIFACTS = the full set)
 *    and the aggregate BUILD_ARTIFACTS_COMMAND;
 *  - scripts/upstream/verify/verify-upstream-touchpoints.mjs C8 - deterministic
 *    rebuild-and-byte-compare per group (script + output paths);
 *  - scripts/gates/checks/verify-artifact-freshness.mjs cites C8 as the owner of the
 *    seed-dist freshness invariant (it keeps no second seed list).
 *
 * A group is one build script and its outputs: the script is what C8 re-runs,
 * 'build' is the narrow pnpm command ensure-artifacts prints, and 'reason'
 * records why the artifact must exist.
 */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Aggregate build command that produces every artifact in ARTIFACT_GROUPS. */
export const BUILD_ARTIFACTS_COMMAND = 'pnpm run build:artifacts'

/**
 * Build-time artifact groups, in ensure-artifacts report order.
 * @type {readonly {
 *   name: string,
 *   idPrefix: string,
 *   packageDir: string,
 *   script: string,
 *   build: string,
 *   outputs: readonly string[],
 *   reason: string,
 * }[]}
 */
export const ARTIFACT_GROUPS = [
  {
    name: 'dsh-runtime',
    idPrefix: 'dsh-runtime',
    packageDir: 'packages/dsh-runtime',
    script: 'packages/dsh-runtime/scripts/build.mjs',
    build: 'pnpm run build:dsh-runtime',
    outputs: ['dist/index.js'],
    reason:
      'the shared runtime core bundle the desktop/gateway installer ships; a stale copy is as wrong as a stale seed bundle',
  },
  {
    name: 'seed-client-graph',
    idPrefix: 'seed-client-graph',
    packageDir: 'packages/dsh-chamber-seed-client-graph',
    script: 'packages/dsh-chamber-seed-client-graph/scripts/build.mjs',
    build: 'pnpm run build:host-graph',
    outputs: ['dist/index.js'],
    reason: 'seeded host bundle for the client boot graph insert row',
  },
  {
    name: 'seed-git-worktree',
    idPrefix: 'seed-git-worktree',
    packageDir: 'packages/dsh-chamber-seed-git-worktree',
    script: 'packages/dsh-chamber-seed-git-worktree/scripts/build.mjs',
    build: 'pnpm run build:host-git',
    outputs: ['dist/index.js'],
    reason: 'seeded host bundle for the git worktree insert row',
  },
  {
    name: 'seed-archive-cleanup',
    idPrefix: 'seed-archive-cleanup',
    packageDir: 'packages/dsh-chamber-seed-archive-cleanup',
    script: 'packages/dsh-chamber-seed-archive-cleanup/scripts/build.mjs',
    build: 'pnpm run build:host-archive-cleanup',
    outputs: ['dist/index.js'],
    reason: 'seeded host bundle for the archive cleanup insert row',
  },
  {
    name: 'seed-open-in',
    idPrefix: 'seed-open-in',
    packageDir: 'packages/dsh-chamber-seed-open-in',
    script: 'packages/dsh-chamber-seed-open-in/scripts/build.mjs',
    build: 'pnpm run build:host-open-in',
    outputs: ['dist/index.js'],
    reason:
      'design 20 §6: the open-in host domain (fork of upstream open-in-app) is seeded like the other host bundles; its built bundle must equal a fresh rebuild',
  },
]

/**
 * Flat artifact entries for the selected groups (default: every group). This is
 * the ONE flattening rule of the manifest: `ARTIFACTS` is it over the full set,
 * and a scoped consumer (the run-checks tests-mode pre-step) passes a subset
 * instead of re-deriving ids and paths.
 * @param {readonly { idPrefix: string, packageDir: string, build: string, outputs: readonly string[] }[]} [groups] - groups to flatten.
 * @returns {{ id: string, path: string, build: string }[]} entries, manifest order.
 */
export function artifactEntriesForGroups(groups = ARTIFACT_GROUPS) {
  return groups.flatMap(group =>
    group.outputs.map(output => ({
      id: group.idPrefix + '/' + output,
      path: group.packageDir + '/' + output,
      build: group.build,
    })),
  )
}

/**
 * Flat artifact list (every group; path + narrow build command).
 * @type {readonly { id: string, path: string, build: string }[]}
 */
export const ARTIFACTS = artifactEntriesForGroups()

/**
 * C8 view: one entry per group with repo-relative output paths.
 * @type {readonly { id: string, script: string, outputs: readonly string[], reason: string }[]}
 */
export const ARTIFACT_REBUILD_GROUPS = ARTIFACT_GROUPS.map(group => ({
  id: group.name,
  script: group.script,
  outputs: group.outputs.map(output => group.packageDir + '/' + output),
  reason: group.reason,
}))

/** Publish complete bundle bytes without rewriting an identical previous build. */
export function publishBundleIfChanged(file, contents) {
  try {
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile() && readFileSync(file).equals(contents)) return false
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const directory = dirname(file)
  mkdirSync(directory, { recursive: true })
  const staging = mkdtempSync(join(dirname(directory), '.bundle-stage-'))
  try {
    const candidate = join(staging, basename(file))
    writeFileSync(candidate, contents)
    renameSync(candidate, file)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return true
}
