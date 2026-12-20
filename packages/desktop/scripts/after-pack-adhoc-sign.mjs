// Windows electron-builder afterPack guard for the packaged Electron app
// (Electron is Windows-only; 2026-12).
//
// macOS Electron support was removed (2026-12): the Swift native shell is the
// only macOS flavor, so the former ad-hoc signing / ATS / entitlements / locale
// assertions no longer exist here. This hook only verifies the runtime payload
// that every Electron package must carry (app.asar / resources, pnpm runtime,
// embedded dsh runtime and host package copies); it fails closed before
// distributable targets are created.
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { HOST_PACKAGE_BUILD_ROWS } from './build-host-graph-package.mjs'
import {
  shouldComparePreparedPeBytes,
  writePackagedRuntimeDescriptor,
  verifyPackagedRuntimeIntegrity,
} from './runtime-tree-descriptor.mjs'

const require = createRequire(import.meta.url)

/** The desktop manifest this packaging run ships (single source for the pnpm
 *  pin; build-sidecar.mjs reads the same field). */
export const DESKTOP_MANIFEST = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/**
 * The pnpm version the packaged extraResources must carry. Read from the
 * desktop manifest so the Electron-side assertion, the Swift sidecar assembly's
 * `copyPnpm` fail-closed check and the manifest cannot drift apart silently.
 */
export const PACKAGED_PNPM_VERSION = DESKTOP_MANIFEST.dependencies?.pnpm ?? null

export const PACKAGED_RUNTIME_MODULES = Object.freeze(['sanitize-error.ts', 'dsh-runtime-controller.ts'])

/**
 * 上游 client-plugin 闭包抽样。sidebarRight 行的
 * 唯一 provider 是 `@deepseek-ai/dsh-client-ui-sidebar-right`，chat / resources
 * 是该行首屏的注入面；`extraResources` 的 `node_modules/**` 是无界 glob，
 * 部分安装（长路径 / Defender 中断 / pnpm 提前退出）丢包时既有断言全绿、前端
 * 静默降级成永久 pending——这里按包 manifest 抽样 fail-closed。启动期对安装树
 * 的同款抽样见 runtime-tree-check.ts（RUNTIME_CLIENT_CLOSURE_SAMPLE；两表由
 * packages/desktop/test/local-state/runtime-tree-check.test.ts 锁步）。
 */
export const PACKAGED_CLIENT_CLOSURE_SAMPLE = Object.freeze([
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-resources',
  '@deepseek-ai/dsh-client-ui-chat',
])

/**
 * Runtime-version support must be present on the real filesystem: pnpm is an
 * extraResource and the modules are deliberately asar-unpacked so afterPack
 * can assert the exact bytes that Electron will load.
 */
export function verifyPackagedRuntimeSupport(resourcesDir) {
  const pnpmDir = path.join(resourcesDir, 'pnpm')
  const pnpmManifestPath = path.join(pnpmDir, 'package.json')
  const pnpmEntry = path.join(pnpmDir, 'bin', 'pnpm.cjs')
  const pnpmModuleEntry = path.join(pnpmDir, 'bin', 'pnpm.mjs')
  const pnpmDist = path.join(pnpmDir, 'dist', 'pnpm.mjs')
  if (
    !existsSync(pnpmManifestPath) ||
    !existsSync(pnpmEntry) ||
    !existsSync(pnpmModuleEntry) ||
    !existsSync(pnpmDist)
  ) {
    throw new Error(`incomplete packaged pnpm runtime: expected ${pnpmEntry}, ${pnpmModuleEntry} and ${pnpmDist}`)
  }
  const pnpmManifest = JSON.parse(readFileSync(pnpmManifestPath, 'utf8'))
  // The expectation is the desktop manifest's own pin (the same field the
  // Swift sidecar assembly reads), never a second hardcoded literal.
  if (PACKAGED_PNPM_VERSION === null) {
    throw new Error('desktop package.json has no dependencies.pnpm — the packaged pnpm pin has no source')
  }
  if (pnpmManifest.name !== 'pnpm' || pnpmManifest.version !== PACKAGED_PNPM_VERSION) {
    throw new Error(
      `wrong packaged pnpm: ${JSON.stringify(pnpmManifest.name)}@${JSON.stringify(pnpmManifest.version)} (expected pnpm@${PACKAGED_PNPM_VERSION})`,
    )
  }

  const unpackedRoot = path.join(resourcesDir, 'app.asar.unpacked')
  const missing = PACKAGED_RUNTIME_MODULES.filter(name => !existsSync(path.join(unpackedRoot, name)))
  if (missing.length > 0) {
    throw new Error(`incomplete packaged runtime modules: ${missing.join(', ')}`)
  }

  // The shared runtime core ships INSIDE app.asar as a production dependency
  // (node_modules/@dsh-chamber/dsh-runtime/dist/index.js); a missing or stale
  // dist there would surface as a startup module-not-found, not a build
  // failure. Assert the packed asar explicitly. Fixture/CI
  // contexts build no asar — a real electron-builder run always does, so the
  // skip is never silent in production packaging.
  const asarPath = path.join(resourcesDir, 'app.asar')
  if (existsSync(asarPath)) {
    const asar = require('@electron/asar')
    const files = asar.listPackage(asarPath)
    const runtimeCoreDist = 'node_modules/@dsh-chamber/dsh-runtime/dist/index.js'
    // listPackage yields entries with a leading '/' (asar-absolute form) on
    // POSIX hosts but backslash separators on Windows hosts, so an exact-string
    // comparison misses the Windows path shape. Normalize before comparing.
    const packed = files.some(entry => {
      const normalized = entry.replace(/\\/g, '/')
      return normalized === runtimeCoreDist || normalized === `/${runtimeCoreDist}`
    })
    if (!packed) {
      const chamberCount = files.filter(entry => entry.includes('@dsh-chamber')).length
      throw new Error(
        `packaged app.asar is missing ${runtimeCoreDist} — rebuild with build:dsh-runtime before dist:desktop ` +
          `(asar has ${chamberCount} @dsh-chamber entries; Windows hosts list backslash paths — normalize before comparing)`,
      )
    }
  }
  console.log(
    `[after-pack] runtime installer support verified: pnpm@${pnpmManifest.version}, ${PACKAGED_RUNTIME_MODULES.length} modules`,
  )
}

/**
 * Windows primary-runtime companion: the generated Office skill assets must be
 * copied next to primary-runtime by extraResources (beforePack prepares them).
 */
export function verifyPackagedOfficeSkills(resourcesDir) {
  const skill = path.join(resourcesDir, 'office-skills', 'office', 'SKILL.md')
  if (!existsSync(skill)) {
    throw new Error(`incomplete packaged office skills: expected ${skill}`)
  }
}

/**
 * The Electron payload the staged app must carry. `dist/web` is the only
 * static-frontend source main.ts serves (missing → the control plane 404s the
 * shell into a white window, main.ts:1354), `dist/preload.cjs` is loaded
 * fail-closed at window creation (missing → showErrorBox + exit(1),
 * main.ts:832-841), `dist/control-plane/index.js` is the compiled plane the
 * packaged main process imports, and each host package copy carries the seed
 * artifact the local profile needs. The Swift builder fails closed on the same
 * payload (build-swift-app.mjs); this is the Electron-side mirror.
 */
export const ELECTRON_PAYLOAD_REQUIRED = ['dist/web/index.html', 'dist/preload.cjs', 'dist/control-plane/index.js']

/**
 * Every asar-relative path the payload assertion requires: the three fixed
 * entries plus `package.json` + `dist/index.js` for every host package
 * build row (the rows are the single source of the packaged directory names —
 * build-host-graph-package.mjs — so a rename cannot silently drop one).
 * @param {{ outDir: string }[]} [rows] - host package build rows.
 * @returns {string[]} required asar-relative entries, in a stable order.
 */
export function electronPayloadEntries(rows = HOST_PACKAGE_BUILD_ROWS) {
  const hostEntries = rows.flatMap(row => {
    const base = 'dist/' + path.basename(row.outDir)
    return [`${base}/package.json`, `${base}/dist/index.js`]
  })
  return [...ELECTRON_PAYLOAD_REQUIRED, ...hostEntries]
}

/**
 * Assert the staged Electron app carries the complete runtime payload.
 * Accepts either a packed `app.asar` (electron-builder's default) or the
 * unpacked staged `app/` directory. Missing payload fails closed: a package
 * that lost one of these entries passes every existing check but ships a
 * white screen or a startup abort.
 * @param {string} resourcesDir - `resources` under the unpacked app directory.
 * @param {{ asarPath?: string, stagedAppDir?: string, rows?: { outDir: string }[] }} [options] - test seams.
 */
export function verifyPackagedElectronPayload(resourcesDir, options = {}) {
  const required = electronPayloadEntries(options.rows)
  const asarPath = options.asarPath ?? path.join(resourcesDir, 'app.asar')
  const stagedAppDir = options.stagedAppDir ?? path.join(resourcesDir, 'app')
  let hasEntry
  if (existsSync(asarPath)) {
    const asar = require('@electron/asar')
    const packed = new Set(asar.listPackage(asarPath).map(entry => entry.replace(/\\/g, '/').replace(/^\//, '')))
    hasEntry = relative => packed.has(relative)
  } else if (existsSync(stagedAppDir)) {
    hasEntry = relative => existsSync(path.join(stagedAppDir, relative))
  } else {
    throw new Error(`no Electron payload to verify under ${resourcesDir} (neither app.asar nor app/ exists)`)
  }
  const missing = required.filter(relative => !hasEntry(relative))
  if (missing.length > 0) {
    throw new Error(
      `incomplete packaged Electron payload: missing ${missing.join(', ')}` +
        ' (web dist / preload / compiled control-plane / host package artifacts must all ship)',
    )
  }
  console.log(
    `[after-pack] Electron payload verified: ${required.length} required entries ` +
      `(web dist, preload, control-plane, ${required.length - ELECTRON_PAYLOAD_REQUIRED.length} host package files)`,
  )
}

/**
 * Fail the build before distributable targets are created when extraResources
 * did not carry the complete embedded runtime. electron-builder deliberately
 * ignores a FileSet root's `node_modules` child, so this is a required product
 * invariant rather than a CI-only assertion.
 */
export function verifyPackagedDshRuntime(resourcesDir, electronPlatformName) {
  if (electronPlatformName !== 'win32') {
    throw new Error(
      `packaged Electron runtime verification supports Windows (win32) only; got ${String(electronPlatformName)}`,
    )
  }
  const runtimeDir = path.join(resourcesDir, 'vendor', 'dsh')
  const runtimeManifestPath = path.join(runtimeDir, 'package.json')
  const dshManifestPath = path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  if (!existsSync(runtimeManifestPath) || !existsSync(dshManifestPath)) {
    throw new Error(`incomplete packaged dsh runtime: expected ${dshManifestPath}`)
  }
  const runtimeManifest = JSON.parse(readFileSync(runtimeManifestPath, 'utf8'))
  const dshManifest = JSON.parse(readFileSync(dshManifestPath, 'utf8'))
  const recordedVersion = runtimeManifest.dependencies?.['@deepseek-ai/dsh']
  if (recordedVersion !== dshManifest.version) {
    throw new Error(
      `packaged dsh version mismatch: runtime=${JSON.stringify(recordedVersion)}, package=${JSON.stringify(dshManifest.version)}`,
    )
  }
  const expectedPlatform = 'win32'
  if (
    typeof runtimeManifest.dsh?.platform !== 'string' ||
    !runtimeManifest.dsh.platform.startsWith(`${expectedPlatform}-`)
  ) {
    throw new Error(
      `wrong packaged dsh platform: expected ${expectedPlatform}-*, got ${JSON.stringify(runtimeManifest.dsh?.platform)}`,
    )
  }
  // 上游 client-plugin 闭包抽样：缺一个包时 pnpm 安装/打包全绿，前端却只在
  // 运行期静默少一行（sidebarRight 的唯一 provider 就在抽样里）。
  const missingPlugins = PACKAGED_CLIENT_CLOSURE_SAMPLE.filter(
    name => !existsSync(path.join(runtimeDir, 'node_modules', name, 'package.json')),
  )
  if (missingPlugins.length > 0) {
    throw new Error(
      `incomplete packaged dsh runtime: missing upstream client plugins ${missingPlugins.join(', ')} ` +
        '(extraResources node_modules/** is an unbounded glob — a partial install ships silently and the ' +
        'sidebarRight/chat/resources rows never load; re-run bundle:dsh with the pinned pnpm)',
    )
  }
  console.log(
    `[after-pack] packaged dsh verified: ${recordedVersion} (${runtimeManifest.dsh.platform}, ` +
      `${PACKAGED_CLIENT_CLOSURE_SAMPLE.length} upstream client plugins)`,
  )
}

/** @param {import('app-builder-lib').AfterPackContext} context */
export default async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') {
    throw new Error(
      `after-pack: Electron packaging supports Windows (win32) only; got ${String(context.electronPlatformName)}`,
    )
  }
  const resourcesDir = path.join(context.appOutDir, 'resources')
  verifyPackagedDshRuntime(resourcesDir, context.electronPlatformName)
  verifyPackagedRuntimeSupport(resourcesDir)
  verifyPackagedOfficeSkills(resourcesDir)
  verifyPackagedElectronPayload(resourcesDir)
  let descriptor
  try {
    descriptor = writePackagedRuntimeDescriptor({ resourcesDir })
  } catch (error) {
    throw new Error(
      'packaged runtime descriptor generation failed: ' + (error instanceof Error ? error.message : String(error)),
    )
  }
  // electron-builder signs extraResources PE during copy (before afterPack),
  // so prepared↔staged PE byte comparison is only valid for unsigned staging.
  const comparePreparedPeBytes = shouldComparePreparedPeBytes({ env: process.env, packager: context?.packager })
  const integrity = verifyPackagedRuntimeIntegrity({ resourcesDir, comparePreparedPeBytes })
  if (integrity.problems.length > 0) {
    throw new Error('packaged runtime integrity failed:\n  - ' + integrity.problems.join('\n  - '))
  }
  console.log(
    '[after-pack] runtime tree descriptor written (' +
      String(descriptor.trees['vendor/dsh'].length) +
      ' vendor/dsh files) and ASAR-unpacked identity verified',
  )
}
