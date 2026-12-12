/**
 * Preflight the mandatory inputs of the `test:macos` packaging suites.
 *
 * Read-only: it runs before the RAM supervisor and the packaging suites so a
 * missing Swift build / control-plane bundle / dependency fails in the first
 * second with the commands that fix it, instead of after the RAM volume and
 * a cold artifact bootstrap.  The checks are exactly the inputs the suites spawn
 * (`build-swift-app` assembly, `build-sidecar` tsc/esbuild, and the shortcut
 * protocol generator that every real assembly runs).
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MODULE_NAME,
  RESOURCE_BUNDLE_NAME,
  findSparkleFramework,
  resourceBundleResourcesDir,
} from '../../../macos/scripts/build-swift-app.mjs'
import { inspectControlPlane } from './pack-input-guards.mjs'
import { resolveEsbuildPath } from '../../../scripts/lib/esbuild.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')

/** Read-only authority for the harness vendor tree (pin + symlink tree). */
function checkHarnessVendor(repoRoot) {
  const result = spawnSync(
    process.execPath,
    [path.join(repoRoot, 'scripts', 'dev', 'bootstrap', 'ensure-harness-vendor.mjs'), '--check'],
    { stdio: 'ignore' },
  )
  return result.status === 0
}

/**
 * Every missing prerequisite of `test:macos`, with the command that fixes it.
 * @param {object} [options] - path/injection overrides (tests inject the probes).
 * @returns {{ label: string, fix: string }[]} missing entries, in check order.
 */
export function missingPackagingPrerequisites({
  repoRoot = REPO_ROOT,
  macosDir = path.join(repoRoot, 'macos'),
  desktopDir = path.join(repoRoot, 'packages', 'desktop'),
  exists = existsSync,
  sparkle = findSparkleFramework,
  controlPlane = inspectControlPlane,
  esbuild = resolveEsbuildPath,
  harnessCheck = checkHarnessVendor,
} = {}) {
  const missing = []
  const releaseBuild = path.join(macosDir, '.build', 'release')
  const binary = path.join(releaseBuild, MODULE_NAME)
  if (!exists(binary)) {
    missing.push({
      label: `SwiftPM release 产物 ${path.relative(repoRoot, binary)}`,
      fix: 'swift build -c release（在 macos/ 下）',
    })
  }
  const bundle = path.join(releaseBuild, RESOURCE_BUNDLE_NAME)
  const bridgeShim = path.join(resourceBundleResourcesDir(bundle, exists), 'bridge-shim.js')
  if (!exists(bridgeShim)) {
    missing.push({
      label: `SwiftPM 资源包 bridge-shim.js（${path.relative(repoRoot, bridgeShim)}）`,
      fix: 'swift build -c release（在 macos/ 下）',
    })
  }
  if (sparkle(macosDir) === null) {
    missing.push({
      label: 'Sparkle.framework（.build/artifacts/sparkle，需与宿主架构兼容）',
      fix: 'swift package resolve（在 macos/ 下）；架构不匹配时重建 SwiftPM 依赖',
    })
  }
  const controlPlaneVerdict = controlPlane({ desktopDir, root: repoRoot })
  if (controlPlaneVerdict.status !== 'fresh') {
    const dependencyFailure = /Cannot find module/u.test(controlPlaneVerdict.detail ?? '')
    missing.push({
      label: `control-plane 产物 ${controlPlaneVerdict.id}：${controlPlaneVerdict.detail}`,
      fix: dependencyFailure
        ? 'pnpm install --frozen-lockfile（缺依赖，无法判定 control-plane 新鲜度）'
        : controlPlaneVerdict.rebuild,
    })
  }
  if (!exists(path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'))) {
    missing.push({ label: 'node_modules/typescript（sidecar tsc 闭包校验）', fix: 'pnpm install --frozen-lockfile' })
  }
  if (esbuild(repoRoot) === undefined) {
    missing.push({ label: '通过 packages/renderer 解析的 esbuild', fix: 'pnpm install --frozen-lockfile' })
  }
  if (!exists(path.join(desktopDir, 'vendor/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'))) {
    missing.push({ label: '随包 dsh 运行时（启动适配回归）', fix: 'pnpm --filter @dsh-chamber/desktop run bundle:dsh' })
  }
  const harnessPaths = ['vendor/harness-checkout', 'vendor/harness-packages']
  const harnessMissing = harnessPaths.filter((relative) => !exists(path.join(repoRoot, relative)))
  if (harnessMissing.length > 0) {
    for (const relative of harnessMissing) {
      missing.push({
        label: `${relative}（A 桥 shortcut 协议生成器需要）`,
        fix: 'git submodule update --init -- vendor/harness-checkout && node scripts/dev/bootstrap/ensure-harness-vendor.mjs',
      })
    }
  } else if (!harnessCheck(repoRoot)) {
    missing.push({
      label: 'vendor/harness-checkout 与 harness-packages 与 pin 不一致（A 桥 shortcut 协议生成器会拒绝）',
      fix: 'node scripts/dev/bootstrap/ensure-harness-vendor.mjs',
    })
  }
  for (const tool of ['/usr/bin/codesign', '/usr/bin/hdiutil']) {
    if (!exists(tool)) missing.push({ label: tool, fix: '安装/修复 Xcode Command Line Tools' })
  }
  return missing
}
