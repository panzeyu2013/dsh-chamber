#!/usr/bin/env node
/**
 * ensure-artifacts.mjs — 构建期产物自举。
 *
 * 这些产物不入 git，在构建期生成，因此 clean checkout 必须能自举。产物清单的
 * **单一来源** = scripts/lib/build-artifacts.mjs：本文件与 C8 重建-比对门
 * （scripts/upstream/verify/verify-upstream-touchpoints.mjs）消费同一模块，这里不再
 * 手抄第二份路径清单。
 *
 * 契约：
 *   - 默认（ensure）——缺产物就打印清单并构建缺件所属组；构建
 *     失败或构建后仍缺件 ⇒ exit 1（绝不静默放行）。
 *   - --check —— 只检查不构建；缺件时 exit 1 并指明 'pnpm run build:artifacts'。
 *     供 run-checks static 模式使用：static 是纯只读门，缺产物必须 loud fail，
 *     而不是替操作者把工作树写脏。
 *   - --rebuild —— 执行全部构建器，按产物字节复用已有输出。
 *
 * 产物路径固定相对仓库根解析（脚本自身位置），与调用者 cwd 无关；被
 * scripts/gates/runners/run-checks.mjs 以 ES module import 复用纯函数，入口判定保证
 * import 不触发构建。
 *
 * Usage:
 *   node scripts/dev/bootstrap/ensure-artifacts.mjs           # ensure（缺则构建）
 *   node scripts/dev/bootstrap/ensure-artifacts.mjs --check   # 只检查不构建
 *   node scripts/dev/bootstrap/ensure-artifacts.mjs --rebuild # 重新核算全部产物
 * Exit codes: 0 齐全（或已构建） · 1 缺件/构建失败。
 */
import { statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'

import {
  ARTIFACT_GROUPS,
  ARTIFACTS,
  BUILD_ARTIFACTS_COMMAND,
  artifactEntriesForGroups,
} from '../../lib/build-artifacts.mjs'

export { ARTIFACTS, BUILD_ARTIFACTS_COMMAND }

/** Repository root, derived from this file's own location (never the caller CWD). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/**
 * Which artifacts are absent under 'repoRoot'.
 * @param {string} [repoRoot] - repository root (defaults to this checkout).
 * @param {typeof ARTIFACT_GROUPS} [groups] - groups to check (default: every group).
 * @returns {{ id: string, path: string, build: string }[]} missing entries, manifest order.
 */
export function missingArtifacts(repoRoot = REPO_ROOT, groups = ARTIFACT_GROUPS) {
  return artifactEntriesForGroups(groups).filter(
    artifact => !statSync(join(repoRoot, artifact.path), { throwIfNoEntry: false })?.isFile(),
  )
}

/**
 * Render the loud missing-artifact report: every missing id + path, its narrow
 * build command and the aggregate one. Always names the aggregate command so an
 * operator has one copy-pasteable fix.
 * @param {readonly { id: string, path: string, build: string }[]} missing - {@link missingArtifacts} output.
 * @returns {string[]} report lines (without a trailing newline).
 */
export function formatMissingArtifacts(missing) {
  const lines = [
    '[ensure-artifacts] 缺失 ' + missing.length + ' 个构建期产物（这些产物已不入 git，clean checkout 需自举）：',
  ]
  for (const artifact of missing) {
    lines.push('  - ' + artifact.id + '  →  ' + artifact.build)
  }
  lines.push('  一键构建全部：' + BUILD_ARTIFACTS_COMMAND)
  return lines
}

/**
 * Run the exact same leaf builders as the independent C8 check. Inherit stdio so their
 * output stays visible; never throws on a non-zero child exit.
 * @param {{ repoRoot?: string, groups?: typeof ARTIFACT_GROUPS, log?: (line: string) => void }} [options]
 * @returns {number} child exit status (or 1 when the child was killed by a signal).
 */
export function runBuildArtifacts({ repoRoot = REPO_ROOT, groups = ARTIFACT_GROUPS, log = console.log } = {}) {
  for (const group of groups) {
    log('[build-artifacts] ' + group.name)
    const result = spawnSync(process.execPath, [join(repoRoot, group.script)], { cwd: repoRoot, stdio: 'inherit' })
    if (result.status !== 0) return result.status ?? 1
  }
  return 0
}

/**
 * Ensure every artifact exists, optionally building the missing ones.
 * @param {{ repoRoot?: string, build?: boolean, groups?: typeof ARTIFACT_GROUPS, log?: (line: string) => void }} [options] - overrides (groups = the scope to ensure/report; default every group).
 * @returns {{ ok: boolean, missing: { id: string, path: string, build: string }[], built: boolean }} verdict;
 *   'missing' is what is still absent after the attempt.
 */
export function ensureArtifacts({
  repoRoot = REPO_ROOT,
  build = true,
  groups = ARTIFACT_GROUPS,
  log = line => {
    console.log(line)
  },
} = {}) {
  const before = missingArtifacts(repoRoot, groups)
  if (before.length === 0) {
    log('[ensure-artifacts] ' + artifactEntriesForGroups(groups).length + ' 个构建期产物齐全')
    return { ok: true, missing: [], built: false }
  }
  for (const line of formatMissingArtifacts(before)) log(line)
  if (!build) return { ok: false, missing: before, built: false }
  const missingPaths = new Set(before.map(artifact => artifact.path))
  const neededGroups = groups.filter(group =>
    group.outputs.some(output => missingPaths.has(group.packageDir + '/' + output)),
  )
  const status = runBuildArtifacts({ repoRoot, groups: neededGroups, log })
  const after = missingArtifacts(repoRoot, groups)
  if (status !== 0) {
    log('[ensure-artifacts] ' + BUILD_ARTIFACTS_COMMAND + ' 失败（exit ' + status + '）')
    return { ok: false, missing: after.length > 0 ? after : before, built: false }
  }
  if (after.length > 0) {
    for (const line of formatMissingArtifacts(after)) log(line)
    log('[ensure-artifacts] 构建报告成功但产物仍缺失——构建脚本与其输出清单不一致')
    return { ok: false, missing: after, built: true }
  }
  log('[ensure-artifacts] 已构建 ' + before.length + ' 个产物')
  return { ok: true, missing: [], built: true }
}

function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/dev/bootstrap/ensure-artifacts.mjs [--check | --rebuild]')
    return
  }
  const checkOnly = process.argv.includes('--check')
  const rebuild = process.argv.includes('--rebuild')
  if (rebuild) {
    if (checkOnly) throw new Error('--check and --rebuild are mutually exclusive')
    const status = runBuildArtifacts()
    if (status !== 0) process.exit(status)
  }
  const verdict = ensureArtifacts({ build: !checkOnly && !rebuild })
  if (!verdict.ok) {
    if (checkOnly) {
      console.error(
        '[ensure-artifacts] --check 失败：产物缺失（先跑 ' +
          BUILD_ARTIFACTS_COMMAND +
          '；或直接跑 pnpm run check:typecheck / check:tests 让其自举）',
      )
    }
    process.exit(1)
  }
}

const isEntry = isCliEntry(import.meta.url)
if (isEntry) main()
