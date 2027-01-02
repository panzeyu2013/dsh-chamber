#!/usr/bin/env node
/**
 * Check built inputs at their consumer before replacing an assembly (design 21 §7).
 * Sidecar verifies the compiled control plane, and the Swift app verifies its
 * served Web tree AND the generated typert tree (P2-16: the Swift --web-dist
 * path must not bypass the build-manifest / typert guard). The Electron-pack
 * mode (Windows Electron release) also covers preload, the generated typert
 * tree and host copies.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CONTROL_PLANE_ARTIFACT_ID,
  CONTROL_PLANE_REBUILD_COMMAND,
  HOST_PACKAGE_ARTIFACT_ID,
  HOST_PACKAGE_REBUILD_COMMAND,
  WEB_DIST_ARTIFACT_ID,
  WEB_DIST_REBUILD_COMMAND,
  controlPlaneInputFiles,
  controlPlaneToolVersion,
  hostPackageArtifactId,
  hostPackageInputFiles,
  hostPackageToolVersion,
  verifyBuildManifest,
  webDistInputFiles,
  webDistToolVersion,
} from './build-manifest.mjs'
import { HOST_PACKAGE_BUILD_ROWS } from './build-host-graph-package.mjs'
import {
  WINDOWS_NATIVE_TEXTURE_DIR,
  WINDOWS_NATIVE_TEXTURE_FILES,
  inspectNativeTextureDirectory,
} from './native-texture-records.mjs'
import { compareGeneratedTree } from './typert-freshness.mjs'

export { WINDOWS_NATIVE_TEXTURE_DIR, WINDOWS_NATIVE_TEXTURE_FILES }

const DESKTOP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(DESKTOP_DIR, '..', '..')

/** mtime tolerance (HFS+/FAT style 1s granularity; build order still dominates). */
const MTIME_TOLERANCE_MS = 1000

/** Rebuild command per guarded artifact (single source of every failure message). */
export const PACK_INPUT_REBUILD_COMMANDS = Object.freeze({
  web: WEB_DIST_REBUILD_COMMAND,
  typert: 'pnpm run build:renderer（gen-typert-remotes）',
  preload: 'pnpm --filter @dsh-chamber/desktop run build:preload',
  controlPlane: CONTROL_PLANE_REBUILD_COMMAND,
  hostPackages: HOST_PACKAGE_REBUILD_COMMAND,
  nativeTextures:
    'DSH_NODE_API_HEADERS=<node-api-headers> node packages/desktop/scripts/build-textures.mjs --out packages/desktop/lib/native/win32-x64 --arch x64',
  hostLauncher: 'node packages/desktop/scripts/build-host-launcher.mjs',
})

/** Input files that only mtime-freshness can judge (no manifest builder writes them). */
const PRELOAD_INPUT_FILES = Object.freeze([
  'packages/desktop/electron/preload.cts',
  'packages/desktop/transport-provider.ts',
  'packages/desktop/ssh-config.ts',
  'packages/desktop/updater.ts',
  'packages/desktop/dsh-runtime-controller.ts',
  'packages/desktop/ipc-events.ts',
  'packages/desktop/scripts/build-preload.mjs',
  'packages/desktop/tsconfig.preload.build.json',
  'tsconfig.json',
])

/** Inputs of the packaged Electron local-host launcher bundle. */
const HOST_LAUNCHER_INPUT_FILES = Object.freeze([
  'packages/desktop/local-host-launcher.ts',
  'packages/desktop/shared-texture-host.ts',
  'packages/desktop/scripts/build-host-launcher.mjs',
  'packages/dsh-chamber-wire/src/local-host-diagnostic.ts',
])
/** Names never walked while collecting mtime inputs. */
const SKIP_INPUT_DIRS = new Set(['node_modules', 'dist', 'test', 'tests', 'test-fixtures', 'coverage', 'release'])

/** @param {string} dir @param {string[]} out @returns {string[]} every regular file under dir */
function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_INPUT_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      walkFiles(full, out)
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

/** Newest mtime (ms) over files + walked dirs; missing entries are a hard error. */
function newestMtime(root, dirs, files) {
  let newest = 0
  for (const relativeDir of dirs) {
    const full = join(root, relativeDir)
    if (!existsSync(full)) throw new Error('pack-input-guards: 声明的输入目录不存在：' + relativeDir)
    for (const file of walkFiles(full)) newest = Math.max(newest, statSync(file).mtimeMs)
  }
  for (const relativeFile of files) {
    const full = join(root, relativeFile)
    if (!existsSync(full)) throw new Error('pack-input-guards: 声明的输入文件不存在：' + relativeFile)
    newest = Math.max(newest, statSync(full).mtimeMs)
  }
  return newest
}

/** Verdict helper. */
function verdict(id, status, detail, rebuild) {
  return { id, status, detail, rebuild }
}

/**
 * dist/web: presence = index.html, freshness = G3 manifest (inputs digest +
 * toolchain + output fingerprints).
 * @param {{ desktopDir?: string, webDistDir?: string, root?: string }} [options]
 */
export function inspectWebDist({
  desktopDir = DESKTOP_DIR,
  webDistDir = join(desktopDir, 'dist', 'web'),
  root = REPO_ROOT,
} = {}) {
  const dir = webDistDir
  const rebuild = PACK_INPUT_REBUILD_COMMANDS.web
  if (!existsSync(join(dir, 'index.html'))) {
    return verdict('dist/web', 'missing', '未构建（缺 dist/web/index.html）', rebuild)
  }
  try {
    const result = verifyBuildManifest(dir, {
      artifactId: WEB_DIST_ARTIFACT_ID,
      inputs: webDistInputFiles({ root }),
      toolVersion: webDistToolVersion({ root }),
      rebuildCommand: rebuild,
    })
    // verifyBuildManifest 的成功态是 'ok'；G5 的判词只有 fresh/missing/stale。
    if (result.status === 'ok') {
      return verdict(
        'dist/web',
        'fresh',
        '构建清单一致（' +
          String(result.manifest.inputsCount) +
          ' 输入 / ' +
          String(result.manifest.outputs.length) +
          ' 输出）',
        rebuild,
      )
    }
    return verdict('dist/web', result.status, result.problems.join('；'), rebuild)
  } catch (error) {
    return verdict(
      'dist/web',
      'stale',
      '无法判定新鲜度：' + (error instanceof Error ? error.message : String(error)),
      rebuild,
    )
  }
}

/**
 * renderer/src/generated/typert: regenerate in a private scratch tree and compare
 * the C4 roster set + every same-named file byte-for-byte (P2-16: the pack guard
 * judges the generated tree itself, not only the dist/web manifest that baked it).
 * @param {{ root?: string, tree?: string, generator?: string }} [options]
 */
export function inspectTypert({
  root = REPO_ROOT,
  tree = join(root, 'packages', 'renderer', 'src', 'generated', 'typert'),
  generator = join(root, 'packages', 'renderer', 'scripts', 'gen-typert-remotes.mjs'),
} = {}) {
  const rebuild = PACK_INPUT_REBUILD_COMMANDS.typert
  const id = 'renderer/src/generated/typert'
  if (!existsSync(tree)) {
    return verdict(id, 'missing', '未生成（缺 src/generated/typert；先跑 gen-typert-remotes）', rebuild)
  }
  try {
    const { count, details } = compareGeneratedTree(tree, generator)
    if (details.length > 0) return verdict(id, 'stale', details.join('；'), rebuild)
    return verdict(id, 'fresh', count + ' 个生成文件与重跑结果一致（集合与 C4 roster 一致）', rebuild)
  } catch (error) {
    return verdict(
      id,
      'stale',
      '无法复验 typert 生成物：' + (error instanceof Error ? error.message : String(error)),
      rebuild,
    )
  }
}

/**
 * The renderer dev/reuse decision: dist/web (build manifest) AND the generated
 * typert tree must both be fresh. A self-consistent old dist/web manifest can
 * still bake a stale typert tree; the manifest alone cannot prove the generated
 * inputs, so the generator is re-run (P1-2).
 * @param {{ desktopDir?: string, webDistDir?: string, root?: string, tree?: string, generator?: string }} [options]
 */
export function inspectRendererFreshness(options = {}) {
  const web = inspectWebDist(options)
  const typert = inspectTypert(options)
  const parts = []
  for (const item of [web, typert]) {
    if (item.detail !== '') parts.push(item.id + '：' + item.detail)
  }
  const status =
    web.status === 'fresh' && typert.status === 'fresh'
      ? 'fresh'
      : web.status === 'stale' || typert.status === 'stale'
        ? 'stale'
        : 'missing'
  return verdict(
    'dist/web+typert',
    status,
    parts.join('；') || '构建清单与 typert 生成物一致',
    PACK_INPUT_REBUILD_COMMANDS.web,
  )
}

/**
 * dist/preload.cjs: presence + mtime freshness against its compile inputs.
 * @param {{ desktopDir?: string, root?: string }} [options]
 */
export function inspectPreload({ desktopDir = DESKTOP_DIR, root = REPO_ROOT } = {}) {
  const artifact = join(desktopDir, 'dist', 'preload.cjs')
  const rebuild = PACK_INPUT_REBUILD_COMMANDS.preload
  if (!existsSync(artifact))
    return verdict(
      'dist/preload.cjs',
      'missing',
      '未构建（Electron 打包需要 preload 编译产物；先跑 build:preload）',
      rebuild,
    )
  const newest = newestMtime(root, [], PRELOAD_INPUT_FILES)
  const artifactMtime = statSync(artifact).mtimeMs
  if (artifactMtime + MTIME_TOLERANCE_MS < newest) {
    return verdict(
      'dist/preload.cjs',
      'stale',
      '产物早于编译输入（artifact mtime ' +
        new Date(artifactMtime).toISOString() +
        ' < input ' +
        new Date(newest).toISOString() +
        '）',
      rebuild,
    )
  }
  return verdict('dist/preload.cjs', 'fresh', '产物不早于全部编译输入', rebuild)
}

/**
 * lib/native/win32-x64: the three shared-texture addons + per-addon sha256
 * build records + both licenses that the Windows Electron main and managed
 * host load. Shared validation lives in native-texture-records.mjs so this
 * guard and verify-windows-pack cannot drift from the build plan.
 * @param {{ desktopDir?: string }} [options]
 */
export function inspectWindowsNativeTextures({ desktopDir = DESKTOP_DIR } = {}) {
  const dir = join(desktopDir, ...WINDOWS_NATIVE_TEXTURE_DIR.split('/'))
  const rebuild = PACK_INPUT_REBUILD_COMMANDS.nativeTextures
  const id = WINDOWS_NATIVE_TEXTURE_DIR
  const missing = WINDOWS_NATIVE_TEXTURE_FILES.filter(file => !existsSync(join(dir, file)))
  if (missing.length > 0) {
    return verdict(
      id,
      'missing',
      '未构建（缺 ' +
        missing.join(' / ') +
        '；Windows Electron 打包需要 win32-x64 shared-texture addons/记录/LICENSE）',
      rebuild,
    )
  }
  const check = inspectNativeTextureDirectory(dir, { platform: 'win32-x64', arch: 'x64' })
  if (check.problems.length > 0) return verdict(id, 'stale', check.problems.join('；'), rebuild)
  const record = check.records['frame-forwarding']
  return verdict(
    id,
    'fresh',
    WINDOWS_NATIVE_TEXTURE_FILES.length +
      ' 个 win32-x64 addon/记录/LICENSE 在场且哈希/PE 架构/记录一致（protocol ' +
      record.protocolVersion +
      '）',
    rebuild,
  )
}

/**
 * dist/local-host-launcher.js: self-contained ESM bundle of local-host-launcher.ts
 * that the packaged Electron main spawns for the managed local host; presence +
 * mtime freshness against its bundle inputs.
 * @param {{ desktopDir?: string, root?: string }} [options]
 */
export function inspectHostLauncher({ desktopDir = DESKTOP_DIR, root = REPO_ROOT } = {}) {
  const artifact = join(desktopDir, 'dist', 'local-host-launcher.js')
  const rebuild = PACK_INPUT_REBUILD_COMMANDS.hostLauncher
  const id = 'dist/local-host-launcher.js'
  if (!existsSync(artifact)) {
    return verdict(
      id,
      'missing',
      '未构建（Electron 打包需要 local-host-launcher 单文件 JS；先跑 build-host-launcher）',
      rebuild,
    )
  }
  const packageJsonPath = join(desktopDir, 'dist', 'package.json')
  if (!existsSync(packageJsonPath)) {
    return verdict(
      id,
      'missing',
      '缺 dist/package.json（unpacked launcher 需 {\"type\":\"module\"} 才按 ESM 执行；先跑 build-host-launcher）',
      rebuild,
    )
  }
  let distPackage
  try {
    distPackage = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  } catch (error) {
    return verdict(
      id,
      'stale',
      'dist/package.json 无法解析：' + (error instanceof Error ? error.message : String(error)),
      rebuild,
    )
  }
  if (distPackage?.type !== 'module') {
    return verdict(
      id,
      'stale',
      'dist/package.json type 必须为 module，实际 ' + JSON.stringify(distPackage?.type),
      rebuild,
    )
  }
  const newest = newestMtime(root, [], HOST_LAUNCHER_INPUT_FILES)
  const artifactMtime = statSync(artifact).mtimeMs
  if (artifactMtime + MTIME_TOLERANCE_MS < newest) {
    return verdict(
      id,
      'stale',
      '产物早于打包输入（artifact mtime ' +
        new Date(artifactMtime).toISOString() +
        ' < input ' +
        new Date(newest).toISOString() +
        '）',
      rebuild,
    )
  }
  return verdict(id, 'fresh', '产物不早于全部打包输入', rebuild)
}

/**
 * Verify the compiled control-plane bytes and the same inputs used at build time.
 * @param {{ desktopDir?: string, root?: string, dist?: string }} [options]
 */
export function inspectControlPlane({
  desktopDir = DESKTOP_DIR,
  root = REPO_ROOT,
  dist = join(desktopDir, 'dist'),
} = {}) {
  const dir = join(dist, 'control-plane')
  const rebuild = PACK_INPUT_REBUILD_COMMANDS.controlPlane
  const id = 'dist/control-plane'
  if (!existsSync(join(dir, 'index.js')))
    return verdict(id, 'missing', '未构建（缺 dist/control-plane/index.js）', rebuild)
  try {
    const result = verifyBuildManifest(dir, {
      artifactId: CONTROL_PLANE_ARTIFACT_ID,
      inputs: controlPlaneInputFiles({ root }),
      toolVersion: controlPlaneToolVersion({ root }),
      rebuildCommand: rebuild,
    })
    if (result.status !== 'ok') return verdict(id, result.status, result.problems.join('；'), rebuild)
    const outputs = result.manifest.outputs
    if (outputs.length !== 1 || outputs[0].path !== 'index.js') {
      return verdict(id, 'stale', '构建清单必须只包含 index.js', rebuild)
    }
    return { ...verdict(id, 'fresh', '构建清单一致', rebuild), outputSha256: outputs[0].sha256 }
  } catch (error) {
    return verdict(id, 'stale', '无法判定新鲜度：' + (error instanceof Error ? error.message : String(error)), rebuild)
  }
}

/**
 * dist/host-*-package: every row must be present WITH a G3 manifest whose inputs
 * (the seed package's built dist) still match. One aggregate verdict keeps the
 * row set from silently shrinking to the one directory that happens to exist.
 * @param {{ desktopDir?: string, root?: string, rows?: readonly {label: string, sourceDir: string, outDir: string}[] }} [options]
 */
export function inspectHostPackages({
  desktopDir = DESKTOP_DIR,
  root = REPO_ROOT,
  rows = HOST_PACKAGE_BUILD_ROWS,
} = {}) {
  const rebuild = PACK_INPUT_REBUILD_COMMANDS.hostPackages
  const results = []
  for (const row of rows) {
    const dir = join(desktopDir, 'dist', basename(row.outDir))
    if (!existsSync(join(dir, 'dist', 'index.js')) || !existsSync(join(dir, 'package.json'))) {
      results.push({ label: row.label, status: 'missing', problems: ['缺 ' + dir] })
      continue
    }
    try {
      const result = verifyBuildManifest(dir, {
        artifactId: hostPackageArtifactId(dir),
        inputs: hostPackageInputFiles(row.sourceDir, { root }),
        toolVersion: hostPackageToolVersion(),
        rebuildCommand: rebuild,
      })
      results.push({ label: row.label, status: result.status, problems: result.problems })
    } catch (error) {
      results.push({
        label: row.label,
        status: 'stale',
        problems: ['无法判定新鲜度：' + (error instanceof Error ? error.message : String(error))],
      })
    }
  }
  const missing = results.filter(result => result.status === 'missing')
  const stale = results.filter(result => result.status === 'stale')
  const detail = results
    .filter(result => result.status !== 'fresh')
    .map(result => result.label + '：' + result.problems.join('；'))
    .join('、')
  if (missing.length === results.length) {
    return verdict(
      HOST_PACKAGE_ARTIFACT_ID,
      'missing',
      '未构建（Electron Windows 打包需要 host 包副本；先跑 build:host-graph-package）',
      rebuild,
    )
  }
  if (stale.length > 0 || missing.length > 0) {
    return verdict(HOST_PACKAGE_ARTIFACT_ID, 'stale', detail, rebuild)
  }
  return verdict(HOST_PACKAGE_ARTIFACT_ID, 'fresh', results.length + ' 个 host 包产物与输入摘要一致', rebuild)
}

/** Supported guard modes. */
export const PACK_INPUT_MODES = Object.freeze(['sidecar', 'swift-app', 'electron-pack'])

/**
 * G5 verdicts. Missing artifacts are 'missing' (caller decides whether that is
 * a SKIP or a failure); existing-but-drifted artifacts are 'stale'.
 * @param {{ desktopDir?: string, webDistDir?: string, root?: string, rows?: readonly object[], mode?: 'sidecar' | 'swift-app' | 'electron-pack', platform?: 'win32' }} [options]
 * @returns {{ id: string, status: 'fresh' | 'missing' | 'stale', detail: string, rebuild: string }[]}
 */
export function inspectPackArtifacts(options = {}) {
  const { mode = 'electron-pack', platform = 'win32' } = options
  if (!PACK_INPUT_MODES.includes(mode)) throw new Error('pack-input-guards: 未知 mode ' + JSON.stringify(mode))
  if (mode === 'sidecar') return [inspectControlPlane(options)]
  if (mode === 'swift-app') return [inspectWebDist(options), inspectTypert(options)]
  if (platform !== 'win32')
    throw new Error('pack-input-guards: Electron packaging supports Windows (win32) only; got ' + String(platform))
  return [
    inspectWebDist(options),
    inspectTypert(options),
    inspectPreload(options),
    inspectControlPlane(options),
    inspectHostPackages(options),
    inspectWindowsNativeTextures(options),
    inspectHostLauncher(options),
  ]
}

/**
 * Pack/build-time assertion: fresh = OK log line; missing = loud SKIP (default)
 * or failure (requirePresence); stale = failure with the rebuild command.
 * @param {{ desktopDir?: string, webDistDir?: string, root?: string, rows?: readonly object[], mode?: 'sidecar' | 'swift-app' | 'electron-pack', platform?: 'win32', requirePresence?: boolean, log?: (line: string) => void }} [options]
 * @returns {{ verdicts: readonly object[] }}
 * @throws Error aggregating every stale/missing problem and its rebuild command.
 */
export function assertPackArtifactsFresh({
  desktopDir = DESKTOP_DIR,
  webDistDir,
  root = REPO_ROOT,
  rows = HOST_PACKAGE_BUILD_ROWS,
  mode = 'electron-pack',
  platform = 'win32',
  requirePresence = false,
  log = console.log,
} = {}) {
  const verdicts = inspectPackArtifacts({ desktopDir, webDistDir, root, rows, mode, platform })
  const failures = []
  for (const item of verdicts) {
    if (item.status === 'fresh') {
      log('[pack-inputs] OK   ' + item.id + ' — ' + item.detail)
    } else if (item.status === 'missing' && !requirePresence) {
      log('[pack-inputs] SKIP ' + item.id + ' — ' + item.detail + '（重建：' + item.rebuild + '）')
    } else {
      failures.push(item)
    }
  }
  if (failures.length > 0) {
    const lines = failures.map(item => '  ✗ ' + item.id + '：' + item.detail + '（重建：' + item.rebuild + '）')
    throw new Error(
      '打包前输入断言失败（' +
        failures.length +
        ' 项）——产物存在但已陈旧（或严格档下缺失），拒绝打包：\n' +
        lines.join('\n'),
    )
  }
  return { verdicts }
}
