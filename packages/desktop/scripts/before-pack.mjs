#!/usr/bin/env node
/**
 * electron-builder beforePack hook: materialize the shared runtime core
 * inside the desktop's node_modules as a real directory before the
 * dependency scan (build.beforePack → this module's default export).
 *
 * Why: electron-builder's dependency pack follows pnpm workspace links on
 * macOS (symlinks) but misses them on Windows (junctions) — the packaged
 * app.asar would lack node_modules/@dsh-chamber/dsh-runtime/dist/index.js and the
 * afterPack asar assertion would fail the Windows release leg.
 * Replacing the link with a real directory makes the pack deterministic on
 * every platform without depending on link semantics.
 *
 * The copy is scoped to the shipped artifact set (dist + package.json); src/
 * and test/ never enter the app.
 *
 * The replacement is REVERTED when this process exits — on success, on a
 * failed/interrupted pack (SIGINT/SIGTERM/SIGHUP), and also when the tree
 * arrived already materialized (a previous pack that was SIGKILLed cannot run
 * handlers, so the next pack heals it). Without that restore the working tree
 * keeps a dist-only directory where pnpm had a workspace link, so the shared
 * runtime loses its type surface and the NEXT build/typecheck fails with
 * `TS7016 … implicitly has an 'any' type`; neither `pnpm install
 * --frozen-lockfile` nor a rerun repairs it, because pnpm already sees the path
 * as satisfied.
 *
 * The hook also enforces the Electron packaging closure before the
 * electron-builder dependency scan: every built input the packaged app carries
 * (dist/web G3 manifest, compiled dist/preload.cjs mtime, control-plane G3
 * manifest, the three host-package copies' G3 manifests, the win32-x64
 * shared-texture addons, and dist/local-host-launcher.js) is checked at the
 * consumer. Missing or stale inputs fail the pack instead of shipping a white
 * screen, a stale host package, or a missing native preview carrier. Electron
 * is Windows-only (2026-12): the hook first compiles the win32 shared-texture
 * addons, the self-contained local-host launcher and the Office skill assets;
 * beforePack and afterPack reject every non-win32 platform explicitly.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertPackArtifactsFresh } from './pack-input-guards.mjs'
import { PE_MACHINE, inspectPeFile, isAllowedWindowsRuntimePe } from './native-texture-records.mjs'
import { SOURCE_RUNTIME_DESCRIPTOR_RELATIVE, writeSourceRuntimeDescriptor } from './runtime-tree-descriptor.mjs'

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(desktopDir, '..', '..')
const DEFAULT_SOURCE_DIR = resolve(desktopDir, '..', 'dsh-runtime')
const DEFAULT_TARGET_DIR = join(desktopDir, 'node_modules', '@dsh-chamber', 'dsh-runtime')
const NODE_API_HEADERS_CANDIDATES = [
  join(
    REPO_ROOT,
    'vendor',
    'harness-checkout',
    'packages',
    'shared-texture',
    'frame-forwarding',
    'node_modules',
    'node-api-headers',
  ),
  join(REPO_ROOT, 'vendor', 'harness-checkout', 'apps', 'desktop', 'node_modules', 'node-api-headers'),
]

/**
 * Resolve the Node-API headers directory (include/node_api.h + def/node_api.def)
 * for the Windows shared-texture native build, preferring the explicit env and
 * otherwise the already-installed vendor node-api-headers (no new dependency).
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string[]} [candidates]
 * @returns {string | null}
 */
export function resolveNodeApiHeaders(env = process.env, candidates = NODE_API_HEADERS_CANDIDATES) {
  const configured = env.DSH_NODE_API_HEADERS
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'include', 'node_api.h')) && existsSync(join(candidate, 'def', 'node_api.def')))
      return candidate
  }
  return null
}

/**
 * Compile the Windows Electron native inputs before the pack-input guard runs:
 * the three shared-texture addons + frame-forwarding.json/LICENSE into
 * lib/native/win32-x64, and the self-contained dist/local-host-launcher.js.
 * @param {{ desktopDir?: string, env?: NodeJS.ProcessEnv, spawn?: typeof spawnSync, log?: (line: string) => void, arch?: string }} [options]
 * @returns {{ outDir: string, headers: string }}
 */
export function prepareWindowsPackInputs({
  desktopDir: desktop = desktopDir,
  env = process.env,
  spawn = spawnSync,
  log = console.log,
  arch = 'x64',
  candidates = NODE_API_HEADERS_CANDIDATES,
} = {}) {
  const headers = resolveNodeApiHeaders(env, candidates)
  if (headers === null) {
    throw new Error(
      'before-pack: node-api-headers not found (include/node_api.h + def/node_api.def) — set DSH_NODE_API_HEADERS',
    )
  }
  const childEnv = { ...env, DSH_NODE_API_HEADERS: headers }
  const outDir = join(desktop, 'lib', 'native', 'win32-x64')
  log('[before-pack] building Windows shared-texture addons -> ' + outDir)
  const textures = spawn(
    process.execPath,
    [join(desktop, 'scripts', 'build-textures.mjs'), '--out', outDir, '--arch', arch],
    { cwd: desktop, stdio: 'inherit', env: childEnv },
  )
  if (textures.error) throw textures.error
  if (textures.status !== 0)
    throw new Error('before-pack: Windows shared-texture build failed (exit ' + (textures.status ?? 'null') + ')')
  buildHostLauncher({ desktop, env: childEnv, spawn, log })
  prepareOfficeSkillAssets({ desktop, env: childEnv, spawn, log })
  return { outDir, headers }
}

function buildHostLauncher({ desktop, env, spawn, log }) {
  log('[before-pack] building dist/local-host-launcher.js')
  const launcher = spawn(process.execPath, [join(desktop, 'scripts', 'build-host-launcher.mjs')], {
    cwd: desktop,
    stdio: 'inherit',
    env,
  })
  if (launcher.error) throw launcher.error
  if (launcher.status !== 0)
    throw new Error('before-pack: local-host-launcher build failed (exit ' + (launcher.status ?? 'null') + ')')
}

/** Materialize the generated Office skill assets into resources/office-skills so
 *  extraResources can ship the Windows primary-runtime companion directory. */
function prepareOfficeSkillAssets({ desktop, env, spawn, log }) {
  log('[before-pack] preparing Office skill assets -> resources/office-skills')
  const assets = spawn(process.execPath, [join(desktop, 'scripts', 'prepare-office-assets.mjs')], {
    cwd: desktop,
    stdio: 'inherit',
    env,
  })
  if (assets.error) throw assets.error
  if (assets.status !== 0)
    throw new Error('before-pack: Office skill assets build failed (exit ' + (assets.status ?? 'null') + ')')
}

/** `lstat` that tolerates a missing path (and does NOT follow links, so a
 *  dangling link is still reported as a link). */
function lstatOrNull(target) {
  try {
    return lstatSync(target)
  } catch {
    return null
  }
}

/**
 * Replace the workspace link (or refresh an earlier materialization) with a
 * real dist-only directory.
 * @param root0 - materialize inputs.
 * @param root0.sourceDir - workspace package to copy from.
 * @param root0.targetDir - node_modules path electron-builder must see.
 * @param root0.log - sink for the one-line progress note.
 * @returns what happened, so callers (and tests) can assert it.
 */
export function materializeRuntimeCore({
  sourceDir = DEFAULT_SOURCE_DIR,
  targetDir = DEFAULT_TARGET_DIR,
  log = console.log,
} = {}) {
  if (!existsSync(sourceDir) || !existsSync(join(sourceDir, 'dist', 'index.js'))) {
    throw new Error(`before-pack: dsh-runtime source missing at ${sourceDir} — run build:dsh-runtime first`)
  }
  const before = lstatOrNull(targetDir)
  const linkTarget = before?.isSymbolicLink() ? readlinkSync(targetDir) : null
  // Always rebuild from scratch: a refreshed tree must not keep files the
  // current build does not produce (the pack ships whatever is here).
  rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })
  cpSync(join(sourceDir, 'package.json'), join(targetDir, 'package.json'))
  mkdirSync(join(targetDir, 'dist'), { recursive: true })
  cpSync(join(sourceDir, 'dist'), join(targetDir, 'dist'), { recursive: true })
  log(
    `[before-pack] materialized @dsh-chamber/dsh-runtime (${linkTarget === null ? 'refreshed' : 'link replaced'}) -> ${targetDir}`,
  )
  return { replacedLink: linkTarget !== null, linkTarget }
}

/**
 * Put back the workspace link pnpm had at `targetDir`.
 * @param root0 - restore inputs.
 * @param root0.targetDir - the materialized directory to replace.
 * @param root0.sourceDir - workspace package the link must resolve to.
 * @param root0.linkTarget - the exact link text observed before materializing
 *   (pnpm writes a relative link); recomputed when absent.
 * @returns whether a link was (re)created, plus the reason when it was not.
 */
export function restoreRuntimeCoreLink({
  targetDir = DEFAULT_TARGET_DIR,
  sourceDir = DEFAULT_SOURCE_DIR,
  linkTarget = null,
} = {}) {
  if (lstatOrNull(targetDir)?.isSymbolicLink()) {
    return { restored: false, reason: 'already a workspace link' }
  }
  if (!existsSync(sourceDir)) {
    // Never create a dangling link: without the workspace package there is
    // nothing to point at, so leave the tree as the pack left it.
    return { restored: false, reason: `workspace package missing at ${sourceDir}` }
  }
  rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(dirname(targetDir), { recursive: true })
  symlinkSync(linkTarget ?? relative(dirname(targetDir), sourceDir), targetDir, 'junction')
  return { restored: true }
}

/** Restore bookkeeping: the hook registers once per process and keeps the
 *  target plus the exact link text the first materialization replaced (pnpm
 *  writes a relative link; reusing it is faithful even if that shape changes). */
let restoreState = null
let restoreRegistered = false

/** Resolve the restore plan for the current process (dirs + recorded link). */
function restorePlan(overrides = {}) {
  return {
    targetDir: overrides.targetDir ?? restoreState?.targetDir ?? DEFAULT_TARGET_DIR,
    sourceDir: overrides.sourceDir ?? restoreState?.sourceDir ?? DEFAULT_SOURCE_DIR,
    linkTarget: overrides.linkTarget ?? restoreState?.linkTarget ?? null,
  }
}

function restoreLink(log = console.log, errorLog = console.error) {
  try {
    const result = restoreRuntimeCoreLink(restorePlan())
    if (result.restored) log(`[before-pack] restored the workspace link -> ${restorePlan().targetDir}`)
    else if (result.reason !== 'already a workspace link')
      errorLog(`[before-pack] workspace link not restored: ${result.reason}`)
  } catch (error) {
    errorLog(
      `[before-pack] failed to restore the workspace link: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Arm the restore for THIS process. Called before materialization, so a
 * failure *inside* materialization (it clears the link before it copies) still
 * leaves an armed handler behind.
 * @param root0 - restore inputs.
 * @param root0.sourceDir - workspace package to point the link at.
 * @param root0.targetDir - node_modules path the pack materializes.
 * @param root0.log - sink for the restore note.
 * @returns whether a handler was registered by this call.
 */
export function registerExitRestore({
  sourceDir = DEFAULT_SOURCE_DIR,
  targetDir = DEFAULT_TARGET_DIR,
  log = console.log,
} = {}) {
  restoreState = { sourceDir, targetDir, linkTarget: restoreState?.linkTarget ?? null }
  if (restoreRegistered) return { registered: false }
  restoreRegistered = true
  // electron-builder keeps running in THIS process, so one exit hook covers the
  // failed/interrupted pack.
  process.once('exit', () => restoreLink(log))
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ]) {
    process.once(signal, () => {
      restoreLink(log)
      // Re-raise after dropping our own listener: the default action (and any
      // other listener, e.g. electron-builder's async cleanup) then runs with
      // the conventional 128+n status instead of being preempted by exit().
      // Windows has no real signal delivery, so fall back to an explicit exit.
      try {
        process.removeAllListeners(signal)
        process.kill(process.pid, signal)
      } catch {
        process.exit(code)
      }
    })
  }
  return { registered: true }
}

const NATIVE_BINARY_EXTENSIONS = Object.freeze(['.node', '.exe', '.dll', '.pyd'])
const isNativeBinaryName = name => NATIVE_BINARY_EXTENSIONS.some(ext => name.toLowerCase().endsWith(ext))

/**
 * Find non-target PE binaries (`.node`/`.exe`/`.dll`/`.pyd`) in the pnpm
 * extraResources source and return electron-builder negative filter patterns.
 * `signExts` matches by extension and verify rejects non-x64 PE, so foreign
 * Mach-O/ELF/x86/arm64 binaries (including pnpm vendor fastlist x86) must never
 * reach copy/sign. Target x64 PE files are kept.
 * @param {string} pnpmDir - source node_modules/pnpm directory.
 * @param {number} [machine] - expected PE machine (default x64).
 * @returns {string[]} sorted `!relative/posix/path` matcher patterns.
 */
export function collectForeignPnpmNativeFilters(pnpmDir, machine = PE_MACHINE.x64) {
  const filters = []
  const dist = join(pnpmDir, 'dist')
  if (!existsSync(dist)) return filters
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full)
        continue
      }
      if (!entry.isFile() || !isNativeBinaryName(entry.name)) continue
      const binary = inspectPeFile(full)
      if (isAllowedWindowsRuntimePe(entry.name, binary, machine)) continue
      filters.push('!' + relative(pnpmDir, full).split('\\').join('/'))
    }
  }
  visit(dist)
  return filters.sort()
}

/**
 * Append foreign-native exclusions to the pnpm extraResources filter before
 * electron-builder computes matchers. Returns the added patterns.
 * @param {{ extraResources?: { from?: string, filter?: string[] }[] }} config
 * @param {string} pnpmDir
 * @param {number} [machine]
 */
export function applyPnpmNativeFilters(config, pnpmDir, machine = PE_MACHINE.x64) {
  const patterns = collectForeignPnpmNativeFilters(pnpmDir, machine)
  if (patterns.length === 0) return []
  const entry = Array.isArray(config?.extraResources)
    ? config.extraResources.find(item => item?.from === 'node_modules/pnpm')
    : undefined
  if (entry === undefined) throw new Error('before-pack: extraResources entry node_modules/pnpm is missing')
  if (!Array.isArray(entry.filter)) entry.filter = []
  const added = []
  for (const pattern of patterns) {
    if (entry.filter.includes(pattern)) continue
    entry.filter.push(pattern)
    added.push(pattern)
  }
  return added
}

/**
 * Fail closed if a prepared runtime tree still contains a native PE-capable
 * file (`.node`/`.exe`/`.dll`/`.pyd`) that is not a Windows x64 PE. This catches
 * foreign prebuilds (including node-pty arm64 conpty dll/exe) before signtool
 * or verify-windows-pack sees them.
 * @param {{ desktopDir: string, machine?: number }} options
 */
export function assertPackNativeAddons({ desktopDir, machine = PE_MACHINE.x64 }) {
  const roots = [
    join(desktopDir, 'vendor', 'dsh'),
    join(desktopDir, 'resources', 'primary-runtime'),
    join(desktopDir, 'resources', 'office-skills'),
  ]
  const bad = []
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full)
        continue
      }
      if (!entry.isFile() || !isNativeBinaryName(entry.name)) continue
      const binary = inspectPeFile(full)
      if (!isAllowedWindowsRuntimePe(entry.name, binary, machine)) bad.push(full)
    }
  }
  for (const root of roots) if (existsSync(root)) visit(root)
  if (bad.length > 0) {
    throw new Error(
      'before-pack: non-Windows-x64 native binaries remain in extraResources' +
        ' (run `pnpm --filter @dsh-chamber/desktop run bundle:dsh --force` to re-prune): ' +
        bad.slice(0, 10).join(', '),
    )
  }
}

/**
 * electron-builder beforePack entry. Accepts the builder's pack context (its
 * keys are ignored) and, for tests, an explicit
 * `{ sourceDir, targetDir, log, verifyInputs }`. An explicit sourceDir/targetDir
 * fixture skips the repo-layout pack-input guard; `verifyInputs` injects a
 * guard for tests.
 */
export default async function beforePack(options = {}) {
  const sourceDir = options.sourceDir ?? DEFAULT_SOURCE_DIR
  const targetDir = options.targetDir ?? DEFAULT_TARGET_DIR
  const log = options.log ?? console.log
  const builderCall = options.sourceDir === undefined && options.targetDir === undefined
  const platformName = options.electronPlatformName ?? (builderCall ? 'win32' : null)
  if (builderCall && platformName !== 'win32') {
    throw new Error(`before-pack: Electron packaging supports Windows (win32) only; got ${String(platformName)}`)
  }
  if (builderCall && options.prepareInputs !== false) {
    const prepare = options.prepareInputs ?? prepareWindowsPackInputs
    prepare({ log })
  }
  if (builderCall) {
    const pnpmDir = join(desktopDir, 'node_modules', 'pnpm')
    if (existsSync(pnpmDir) && options.packager?.config !== undefined) {
      const excluded = applyPnpmNativeFilters(options.packager.config, pnpmDir)
      if (excluded.length > 0)
        log('[before-pack] pnpm extraResources excludes ' + String(excluded.length) + ' foreign native prebuild(s)')
    }
    // Fail before electron-builder's extraResources transformer/signtool sees a
    // non-PE addon (e.g. a stale vendor/dsh tree without the new prune revision).
    assertPackNativeAddons({ desktopDir })
  }
  const verifyInputs = options.verifyInputs ?? (builderCall ? assertPackArtifactsFresh : null)
  if (verifyInputs !== null) {
    // Fail closed before touching the workspace link: a stale or missing
    // payload is reported with its rebuild command and the pack stops.
    verifyInputs({ mode: 'electron-pack', requirePresence: true, platform: platformName ?? 'win32', log })
  }
  if (builderCall) {
    // Seal the prepared source trees before electron-builder copies/signs
    // extraResources; afterPack/verify compare this independent selection.
    // Use the same resolved config electron-builder will copy with, including
    // any dynamic pnpm native-binary negations added above.
    writeSourceRuntimeDescriptor({ desktopDir, config: options.packager?.config })
    log('[before-pack] prepared source runtime descriptor written: ' + SOURCE_RUNTIME_DESCRIPTOR_RELATIVE)
  }
  // Registered BEFORE materializing, and also when the tree already arrived
  // materialized: that is how a SIGKILLed pack (whose handlers cannot run) is
  // healed by the next one, and how a copy that dies mid-way still restores.
  registerExitRestore({ sourceDir, targetDir, log })
  const state = materializeRuntimeCore({ sourceDir, targetDir, log })
  if (state.linkTarget !== null) restoreState.linkTarget = state.linkTarget
}
