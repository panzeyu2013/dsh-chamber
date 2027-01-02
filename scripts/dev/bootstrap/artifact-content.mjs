/**
 * artifact-content.mjs — content freshness of the C8 build-time artifact groups.
 *
 * The build scripts are deterministic esbuild bundles; mtime is a paper gate on
 * a fresh checkout (every file carries the checkout time), so the only reliable
 * stale test is rebuild + byte compare. This module performs that comparison
 * for callers that must NOT leave changed working-tree bytes behind: snapshot
 * the artifact directory, run the group's own build script in place, compare
 * the output bytes against the snapshot, then restore the snapshot verbatim.
 *
 * Consumers:
 *  - scripts/dev/bootstrap/ensure-artifacts.mjs (--check / stale detection);
 *  - packages/desktop/scripts/build-sidecar.mjs (--no-artifact-rebuild guard);
 *  - the C8 gate keeps its own lock/signal-aware loop but the comparison
 *    helpers (snapshotDir/restoreDir/compareOutputs) live in artifact-gate.mjs.
 *
 * A build script's publishBundleIfChanged only writes when bytes change, so a
 * fresh artifact keeps its mtime; a stale one is restored to its original bytes
 * (only its mtime moves) and reported for rebuild.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { compareOutputs, restoreDir, snapshotDir } from '../../upstream/verify/artifact-gate.mjs'

/** Default build invocation: the group's own build script, captured output. */
function defaultRunBuild(root, group) {
  const result = spawnSync(process.execPath, [join(root, group.script)], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return { status: result.status ?? 1, stderr: String(result.stderr ?? '') }
}

/** Last non-empty stderr line, for a compact failure detail. */
function lastStderr(stderr) {
  const lines = String(stderr ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
  return lines[lines.length - 1] ?? ''
}

/**
 * Verify ONE artifact group's on-disk bytes against a fresh rebuild.
 * @param {{ root: string, group: { name: string, script: string, packageDir: string, outputs: readonly string[] }, runBuild?: (root: string, group: object) => { status: number | null, stderr?: string } }} options
 * @returns {{ status: 'fresh' | 'stale' | 'absent' | 'unverifiable', changed: string[], detail: string }}
 */
export function verifyArtifactGroupContent({ root, group, runBuild = defaultRunBuild }) {
  const relOutputs = group.outputs.map(output => group.packageDir + '/' + output)
  const absOutputs = relOutputs.map(rel => join(root, rel))
  const missing = relOutputs.filter((rel, index) => !existsSync(absOutputs[index]))
  if (missing.length === relOutputs.length) return { status: 'absent', changed: [], detail: '' }
  if (missing.length > 0) {
    return { status: 'stale', changed: missing, detail: '缺少产物：' + missing.join(', ') }
  }
  const dirs = [...new Set(absOutputs.map(abs => dirname(abs)))]
  let snapshots
  try {
    snapshots = new Map(dirs.map(dir => [dir, snapshotDir(dir)]))
  } catch (error) {
    return {
      status: 'unverifiable',
      changed: [],
      detail: '产物不可读：' + (error instanceof Error ? error.message : String(error)),
    }
  }
  try {
    const run = runBuild(root, group)
    if (run.status !== 0) {
      const detail = lastStderr(run.stderr)
      return {
        status: 'unverifiable',
        changed: [],
        detail: '构建脚本失败（' + (detail === '' ? 'exit ' + String(run.status) : detail) + '）',
      }
    }
    const changed = compareOutputs(relOutputs, root, snapshots, (abs, dir) => relative(dir, abs))
    if (changed.length > 0) {
      return { status: 'stale', changed, detail: '重建后字节不同：' + changed.join(', ') }
    }
    return { status: 'fresh', changed: [], detail: '' }
  } finally {
    for (const [dir, files] of snapshots) restoreDir(dir, files)
  }
}

/**
 * Verify every group in scope. `absent` groups (clean checkout) are reported
 * separately so callers can treat them as missing rather than stale.
 * @param {{ root: string, groups: readonly object[], runBuild?: Function }} options
 * @returns {{ status: string, group: string, changed: string[], detail: string }[]}
 */
export function verifyArtifactGroupsContent({ root, groups, runBuild = defaultRunBuild }) {
  return groups.map(group => ({
    group: group.name,
    ...verifyArtifactGroupContent({ root, group, runBuild }),
  }))
}
