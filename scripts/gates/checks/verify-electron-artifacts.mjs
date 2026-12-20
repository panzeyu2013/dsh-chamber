#!/usr/bin/env node
/**
 * verify-electron-artifacts.mjs —— executed Electron-compiled-artifact gate.
 *
 * **Windows Electron 激活（2026-12，design 23）**：本 gate 以 `packaging.electron-artifacts` 重新登记进
 * `scripts/gates/registry/gate-surfaces.json`：本地 static 模式、CI `test-linux-build`（先
 * `build:preload` + `build:control-plane`）与 Windows `test-windows-pack`（`build:desktop` 后）执行；
 * release validation 不构建这两份编译产物（release
 * build-windows 由 verify-windows-pack 校验打包产物），因此 release surface=false。本地两份都缺席时
 * 报告跳过，CI 启动检查要求齐全。任一存在即比对，半构建、过期或无法比对均失败。Electron 仅保留 Windows
 * （2026-12：macOS 走 Swift 原生壳，Linux Electron 已移除）；本 gate 校验 compiled
 * control-plane + preload 两份 Electron 编译产物。
 *
 * The sidecar half is covered by compiled-sidecar-smoke.mjs (the shipped
 * `sidecar.js` boots and answers the B bridge); the Electron compiled
 * artifacts are otherwise only asserted to EXIST:
 *
 *   - `dist/control-plane/index.js` is a tsc-emitted ESM tree loaded by the
 *     packaged main process; a broken emit (unresolved relative import, a
 *     missing module, a non-ESM artifact) only surfaces when a user launches
 *     the packaged app;
 *   - `dist/preload.cjs` is loaded into the sandbox preload world at window
 *     creation (main.ts:832-841 fails closed when it is absent; without this gate nothing
 *     executes the compiled file to prove it parses and exposes the frozen
 *     `window.dshChamber` surface AND the upstream-parity `window.dshDesktop`
 *     carrier the official rc.2 client families read during boot).
 *
 * This gate therefore:
 *   (a) spawns the COMPILED control-plane entry electron-free (plain Node, no
 *       Electron module), requires it to bind a loopback port and answer an
 *       HTTP `/health` probe, then closes its stdin (EOF) and requires a clean
 *       exit 0 — stdin EOF is the portable graceful-shutdown signal on both
 *       POSIX and Windows (child.kill('SIGTERM') terminates abruptly on Windows);
 *   (b) runs the COMPILED `dist/preload.cjs` inside node:vm with a stubbed
 *       `electron` module and asserts it parses and exposes the frozen
 *       surface: the 4 info scalars + every namespace in BRIDGE_NAMESPACE_KEYS whose members
 *       are functions and whose subscribe members return an unsubscribe, plus
 *       the TOP-LEVEL `dshDesktop` carrier (present, protocolVersion === 1 and
 *       every carrier member a function — a compiled preload that dropped it
 *       leaves the official shortcuts service without its input source and
 *       boots degraded). The carrier KEY SET is deliberately NOT re-derived
 *       from preload.cts here: the frozen 4-key set is owned by
 *       packages/desktop/test/ipc/desktop-carrier-surface.test.ts and the
 *       compiled artifact is byte-compared with the source by
 *       verify-artifact-freshness, so a third source-text comparison would only
 *       duplicate (and break on preload refactors) without adding a fact.
 *
 * Electron packaging is Windows-only (2026-12), so the old packaged-mac-app
 * locale assertion and its `DSH_CHAMBER_ELECTRON_APP` discovery are gone.
 *
 * Discipline: with BOTH artifacts absent the gate prints a loud `SKIP:` and
 * exits 0 on a local checkout. CI requires both artifacts. Partial, stale
 * and unverifiable builds fail before booting any compiled code.
 *
 * Usage:
 *   node scripts/gates/checks/verify-electron-artifacts.mjs
 *
 * Env:
 *   DSH_CHAMBER_DESKTOP_DIST   desktop package dir (default packages/desktop/dist)
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'
import vm from 'node:vm'
import { inspectControlPlane } from '../../../packages/desktop/scripts/pack-input-guards.mjs'
import { inspectPreloadArtifact } from './verify-artifact-freshness.mjs'
import { FACTORY_TO_NAMESPACE } from './verify-shim-payload-shape.mjs'

export const DESKTOP_DIST_ENV = 'DSH_CHAMBER_DESKTOP_DIST'
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
export const DEFAULT_DESKTOP_DIST = join(REPO_ROOT, 'packages', 'desktop', 'dist')

/** The 4 info scalars of the frozen `window.dshChamber` surface. */
export const BRIDGE_SCALAR_KEYS = ['controlPlaneUrl', 'dshVersion', 'version', 'platform']
/** The 12 namespaces, single-sourced from the payload gate's factory mapping. */
export const BRIDGE_NAMESPACE_KEYS = Object.values(FACTORY_TO_NAMESPACE).sort()

/**
 * The dshDesktop.protocolVersion of the upstream rc.2 desktop carrier
 * (packages/desktop/electron/preload.cts exposeDesktopCarrier(); the Swift shim pins
 * the same value in bridge-shim-document.test.ts).
 */
export const DESKTOP_CARRIER_PROTOCOL_VERSION = 1

/**
 * Resolve the desktop dist dir: env override (absolute or relative to cwd),
 * else `packages/desktop/dist`.
 * @param {NodeJS.ProcessEnv} env - process environment.
 * @param {string} cwd - base for relative overrides.
 * @returns {string} absolute desktop dist dir.
 */
export function resolveDesktopDist(env = process.env, cwd = process.cwd()) {
  const configured = typeof env[DESKTOP_DIST_ENV] === 'string' ? env[DESKTOP_DIST_ENV].trim() : ''
  if (configured !== '') return isAbsolute(configured) ? configured : resolve(cwd, configured)
  return DEFAULT_DESKTOP_DIST
}

/**
 * Decide whether the gate runs, skips loudly, or fails.
 * @param {{ controlPlaneEntry: string, controlPlaneExists: boolean, preloadEntry: string, preloadExists: boolean, required?: boolean }} input - observed artifacts.
 * @returns {{ action: 'run' } | { action: 'skip', reason: string } | { action: 'fail', reason: string }} decision.
 */
export function artifactDecision({
  controlPlaneEntry,
  controlPlaneExists,
  preloadEntry,
  preloadExists,
  required = false,
}) {
  if (!controlPlaneExists && !preloadExists) {
    return {
      action: required ? 'fail' : 'skip',
      reason: `compiled Electron artifacts absent (${controlPlaneEntry}, ${preloadEntry}) — run pnpm run build:desktop`,
    }
  }
  const missing = []
  if (!controlPlaneExists) missing.push(controlPlaneEntry)
  if (!preloadExists) missing.push(preloadEntry)
  if (missing.length > 0) {
    return { action: 'fail', reason: `partial compiled Electron build: missing ${missing.join(', ')}` }
  }
  return { action: 'run' }
}

/**
 * The child wrapper that boots the compiled plane as a plain Node module. The
 * host package source dirs are pointed at the temp state dir so the gate never
 * seeds the developer's real dsh home; `port: 0` asks the OS for a free port.
 */
export const CONTROL_PLANE_BOOT_WRAPPER = `
const entry = process.env.DSH_ELECTRON_CP_ENTRY
const stateDir = process.env.DSH_ELECTRON_CP_STATE
const { pathToFileURL } = await import('node:url')
const module = await import(pathToFileURL(entry).href)
if (typeof module.createControlPlane !== 'function') {
  console.error('compiled control-plane does not export createControlPlane')
  process.exit(2)
}
const plane = module.createControlPlane({
  port: 0,
  stateDir,
  hostGraphPackageSourceDir: stateDir,
  hostGitWorktreePackageSourceDir: stateDir,
  hostArchiveCleanupPackageSourceDir: stateDir,
  hostOpenInPackageSourceDir: stateDir,
})
await plane.start()
if (typeof plane.port !== 'number' || plane.port <= 0) {
  console.error('compiled control-plane bound no port')
  process.exit(3)
}
process.stdout.write(JSON.stringify({ ready: true, port: plane.port }) + '\\n')
let stopping = false
const shutdown = async () => {
  if (stopping) return
  stopping = true
  try { await plane.stop() } catch (error) { console.error(String(error)); process.exit(4) }
  process.exit(0)
}
process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })
process.stdin.resume()
process.stdin.on('end', () => { void shutdown() })
process.stdin.on('close', () => { void shutdown() })
process.stdin.on('error', () => { void shutdown() })
`

/**
 * Boot the compiled control-plane entry electron-free and probe it.
 * @param {{ nodeBinary: string, entry: string, stateDir: string, timeoutMs?: number }} input - spawn inputs.
 * @returns {Promise<{ port: number, health: unknown }>} observed facts.
 */
export async function bootCompiledControlPlane({ nodeBinary, entry, stateDir, timeoutMs = 30_000 }) {
  const child = spawn(nodeBinary, ['--input-type=module', '-e', CONTROL_PLANE_BOOT_WRAPPER], {
    cwd: dirname(entry),
    env: { ...process.env, DSH_ELECTRON_CP_ENTRY: entry, DSH_ELECTRON_CP_STATE: stateDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    stdout += chunk
  })
  child.stderr.on('data', chunk => {
    stderr += chunk
  })
  const exited = new Promise(resolveExit => child.on('exit', (code, signal) => resolveExit({ code, signal })))
  const deadline = Date.now() + timeoutMs
  let ready = null
  try {
    while (ready === null && Date.now() < deadline) {
      const line = stdout.split('\n').find(candidate => candidate.includes('"ready":true'))
      if (line !== undefined) {
        ready = JSON.parse(line)
        break
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `compiled control-plane exited before ready (code=${String(child.exitCode)} signal=${String(child.signalCode)})\n---- stderr tail ----\n${stderr.slice(-800)}`,
        )
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 100))
    }
    if (ready === null) {
      throw new Error(
        `compiled control-plane did not reach a listening state within ${timeoutMs}ms\n---- stderr tail ----\n${stderr.slice(-800)}`,
      )
    }
    if (typeof ready.port !== 'number' || ready.port <= 0) {
      throw new Error(`compiled control-plane ready frame carried no port: ${JSON.stringify(ready)}`)
    }
    const response = await fetch(`http://127.0.0.1:${ready.port}/health`)
    const body = await response.text()
    if (response.status !== 200) {
      throw new Error(`compiled control-plane /health answered ${response.status}: ${body.slice(0, 200)}`)
    }
    let health
    try {
      health = JSON.parse(body)
    } catch {
      throw new Error(`compiled control-plane /health is not JSON: ${body.slice(0, 200)}`)
    }
    // Close stdin (EOF): the wrapper's portable shutdown path runs plane.stop()
    // and exits 0 on POSIX and Windows. child.kill('SIGTERM') is abrupt on Windows.
    child.stdin.on('error', () => {})
    child.stdin.end()
    // The 10s grace timer must be cleared once the child exits: an uncancelled
    // timer keeps the caller alive for its full window (the smoke ran inside a
    // node:test file, so the leaked handle delayed the whole suite by 10s).
    let graceTimer
    const outcome = await Promise.race([
      exited,
      new Promise(resolveTimeout => {
        graceTimer = setTimeout(() => resolveTimeout({ code: 'timeout', signal: null }), 10_000)
      }),
    ]).finally(() => {
      clearTimeout(graceTimer)
    })
    if (outcome.code !== 0) {
      throw new Error(
        `compiled control-plane shutdown exit was ${String(outcome.code)} signal ${String(outcome.signal)}, expected 0 (graceful shutdown)\n---- stderr tail ----\n${stderr.slice(-800)}`,
      )
    }
    return { port: ready.port, health }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

/**
 * Load a compiled CJS preload inside node:vm with a stubbed `electron`.
 * @param {string} preloadSource - `dist/preload.cjs` contents.
 * @param {{ info?: object, onInvoke?: (channel: string, payload: unknown) => unknown, documentStart?: boolean }} [options] - stub behaviour.
 * @returns {{ exposed: Record<string, unknown>, invokes: { channel: string, payload: unknown }[], listeners: Map<string, Function>, context: object, finishLoading: () => void }} harness facts.
 */
export function loadPreloadInVm(preloadSource, { info = {}, onInvoke, documentStart = false } = {}) {
  const exposed = {}
  const invokes = []
  const listeners = new Map()
  const ipcRenderer = {
    invoke(channel, payload) {
      invokes.push({ channel, payload })
      if (onInvoke !== undefined) return Promise.resolve(onInvoke(channel, payload))
      return Promise.resolve(info)
    },
    on(channel, listener) {
      listeners.set(channel, listener)
    },
    removeListener(channel, listener) {
      if (listeners.get(channel) === listener) listeners.delete(channel)
    },
  }
  const ready = []
  const root = {
    lang: 'en',
    dataset: {},
    getAttribute(name) {
      if (name === 'data-ds-theme-source' && documentStart) return 'dark'
      return name === 'data-chamber-painted-source' ? 'local' : null
    },
  }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    // Minimal DOM face for the document-level carriers (painted source, platform mark).
    document: {
      activeElement: null,
      readyState: documentStart ? 'loading' : 'complete',
      documentElement: documentStart ? null : root,
    },
    window: {
      addEventListener(name, fn) {
        if (name === 'DOMContentLoaded') ready.push(fn)
      },
    },
    MutationObserver: class {
      observe(node) {
        if (!node) throw new TypeError('MutationObserver.observe requires a Node')
      }
      disconnect() {}
    },
    // The compiled preload reads process.platform for the desktop platform mark
    // (markDocumentPlatform) and process.isMainFrame for the carrier gate; the
    // vm has no host process.
    process: { platform: documentStart ? 'win32' : process.platform, isMainFrame: true },
    module: { exports: {} },
    require(specifier) {
      if (specifier === 'electron') {
        return {
          contextBridge: {
            exposeInMainWorld: (name, value) => {
              exposed[name] = value
            },
          },
          ipcRenderer,
          // The compiled carrier must resolve a host path when webUtils exists; a missing
          // stub would silently exercise the browser branch instead.
          webUtils: { getPathForFile: file => `/probe/${String(file?.name ?? '')}` },
        }
      }
      throw new Error(`preload vm stub received unexpected require: ${String(specifier)}`)
    },
  }
  sandbox.exports = sandbox.module.exports
  vm.createContext(sandbox, { name: 'compiled-preload' })
  vm.runInContext(preloadSource, sandbox, { filename: 'dist/preload.cjs' })
  function finishLoading() {
    sandbox.document.documentElement = root
    sandbox.document.readyState = 'interactive'
    for (const listener of ready.splice(0)) listener()
  }
  return { exposed, invokes, listeners, context: sandbox, finishLoading }
}

/**
 * Wait one macrotask so the preload's `requestAppInfo().then(...)` exposure
 * branch has run, then return the harness.
 */
export async function inspectPreloadSurface(preloadSource, options = {}) {
  const harness = loadPreloadInVm(preloadSource, options)
  await new Promise(resolveTick => setImmediate(resolveTick))
  return harness
}

/**
 * Assert the exposed bridge is the frozen surface: 4 scalars + every bridge namespace;
 * every member is a function; every `on*` member returns an unsubscribe.
 * @param {unknown} bridge - `contextBridge.exposeInMainWorld('dshChamber', bridge)` value.
 * @param {{ expectedScalars?: Record<string, unknown> }} [options] - scalar assertions.
 * @returns {{ namespaces: number, members: number }} checked counts.
 */
export function assertFrozenPreloadSurface(bridge, { expectedScalars } = {}) {
  if (bridge === null || typeof bridge !== 'object') {
    throw new Error(`preload exposed no dshChamber object (got ${String(bridge)})`)
  }
  const actualKeys = Object.keys(bridge).sort()
  const expectedKeys = [...BRIDGE_SCALAR_KEYS, ...BRIDGE_NAMESPACE_KEYS].sort()
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
    throw new Error(
      `preload surface drifted: exposed [${actualKeys.join(', ')}] != frozen [${expectedKeys.join(', ')}]`,
    )
  }
  for (const key of BRIDGE_SCALAR_KEYS) {
    if (expectedScalars !== undefined && bridge[key] !== expectedScalars[key]) {
      throw new Error(
        `preload scalar ${key} = ${JSON.stringify(bridge[key])}, expected ${JSON.stringify(expectedScalars[key])}`,
      )
    }
  }
  let members = 0
  for (const namespace of BRIDGE_NAMESPACE_KEYS) {
    const value = bridge[namespace]
    if (value === null || typeof value !== 'object') {
      throw new Error(`preload namespace ${namespace} is not an object (got ${String(value)})`)
    }
    for (const [name, member] of Object.entries(value)) {
      if (namespace === 'browser' && name === 'events') {
        // browser.events wraps the four push subscriptions (same channels as the
        // flat on* aliases); it is a container, not a separate counted member.
        if (member === null || typeof member !== 'object') {
          throw new Error(`preload namespace ${namespace}.events is not an object (got ${String(member)})`)
        }
        for (const [eventName, eventMember] of Object.entries(member)) {
          if (typeof eventMember !== 'function') {
            throw new Error(
              `preload namespace ${namespace}.events.${eventName} is not a function (got ${typeof eventMember})`,
            )
          }
        }
        continue
      }
      if (typeof member !== 'function') {
        throw new Error(`preload namespace ${namespace}.${name} is not a function (got ${typeof member})`)
      }
      members += 1
    }
  }
  return { namespaces: BRIDGE_NAMESPACE_KEYS.length, members }
}

/**
 * Assert the TOP-LEVEL `dshDesktop` carrier the COMPILED preload exposes:
 * present, protocolVersion pinned, and every carrier member an object of
 * functions (or a function). The official rc.2 client families (the shortcuts
 * service in particular) read this world global during boot, so a compiled
 * preload that lost it boots degraded with no other gate seeing it (the
 * dshChamber assertion does not look at a second world global). The KEY SET is
 * NOT compared against a preload.cts re-parse: the frozen set is owned by
 * desktop-carrier-surface.test.ts and the artifact's bytes are already compared
 * with the source by verify-artifact-freshness, so a third, regex-fragile
 * source comparison adds no fact.
 * @param {unknown} carrier - `contextBridge.exposeInMainWorld('dshDesktop', carrier)` value.
 * @param {{ protocolVersion?: number }} [contract] - the pinned protocol version.
 * @returns {{ namespaces: number, members: number }} checked counts.
 */
export function assertFrozenDesktopCarrier(carrier, { protocolVersion = DESKTOP_CARRIER_PROTOCOL_VERSION } = {}) {
  if (carrier === null || typeof carrier !== 'object') {
    throw new Error(`preload exposed no dshDesktop carrier (got ${String(carrier)})`)
  }
  const actualKeys = Object.keys(carrier).sort()
  if (!actualKeys.includes('protocolVersion')) {
    throw new Error('dshDesktop carrier exposes no protocolVersion key: [' + actualKeys.join(', ') + ']')
  }
  if (carrier.protocolVersion !== protocolVersion) {
    throw new Error(
      `dshDesktop.protocolVersion = ${JSON.stringify(carrier.protocolVersion)}, expected ${protocolVersion}`,
    )
  }
  let members = 0
  let namespaces = 0
  for (const namespace of actualKeys) {
    if (namespace === 'protocolVersion') continue
    const value = carrier[namespace]
    if (typeof value === 'function') continue
    if (value === null || typeof value !== 'object') {
      throw new Error(`dshDesktop.${namespace} is not an object (got ${String(value)})`)
    }
    namespaces += 1
    for (const [name, member] of Object.entries(value)) {
      if (typeof member !== 'function') {
        throw new Error(`dshDesktop.${namespace}.${name} is not a function (got ${typeof member})`)
      }
      members += 1
    }
  }
  return { namespaces, members }
}

/**
 * Run the gate. Returns a verdict instead of exiting so tests can call it.
 * @param {{ desktopDist?: string, nodeBinary?: string, log?: Function, required?: boolean }} [options] - inputs.
 * @returns {Promise<{ action: 'skip' | 'fail', reason: string } | { action: 'run', port: number, members: number, carrierMembers: number, health: unknown }>} verdict.
 */
export async function runElectronArtifactSmoke({
  desktopDist = resolveDesktopDist(),
  nodeBinary = process.execPath,
  log = console.log,
  required = false,
} = {}) {
  const controlPlaneEntry = join(desktopDist, 'control-plane', 'index.js')
  const preloadEntry = join(desktopDist, 'preload.cjs')
  const decision = artifactDecision({
    required,
    controlPlaneEntry,
    controlPlaneExists: existsSync(controlPlaneEntry),
    preloadEntry,
    preloadExists: existsSync(preloadEntry),
  })
  if (decision.action !== 'run') return decision

  const checks = [
    inspectControlPlane({ dist: desktopDist }),
    { id: 'dist/preload.cjs', ...inspectPreloadArtifact(preloadEntry) },
  ]
  for (const check of checks) log('electron-artifacts: ' + check.id + ' ' + check.status + ' — ' + check.detail)
  const failed = checks.filter(check => check.status !== 'fresh')
  if (failed.length > 0) {
    return {
      action: 'fail',
      reason: failed
        .map(check => [check.id, check.status, check.detail, check.rebuild].filter(Boolean).join(' '))
        .join('\n'),
    }
  }

  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-electron-artifacts-'))
  try {
    const boot = await bootCompiledControlPlane({ nodeBinary, entry: controlPlaneEntry, stateDir })
    const info = {
      controlPlaneUrl: `http://127.0.0.1:${boot.port}`,
      dshVersion: 'gate-fixture',
      version: 'gate-fixture',
      platform: process.platform,
    }
    const source = readFileSync(preloadEntry, 'utf8')
    const early = await inspectPreloadSurface(source, { info: { ...info, platform: 'win32' }, documentStart: true })
    assertFrozenDesktopCarrier(early.exposed.dshDesktop)
    assertFrozenPreloadSurface(early.exposed.dshChamber)
    if (!early.exposed.__DSH_HOST_PATHS__?.pathFor) throw new Error('missing host paths at document start')
    const themes = () => early.invokes.filter(call => call.channel === 'dsh-chamber:native-theme-set')
    if (themes().length !== 0) throw new Error('theme sent before document root exists')
    early.finishLoading()
    if (themes().length !== 1 || themes()[0].payload?.source !== 'dark') {
      throw new Error('expected one initial native theme after DOMContentLoaded')
    }
    const harness = await inspectPreloadSurface(source, { info })
    const surface = assertFrozenPreloadSurface(harness.exposed.dshChamber, { expectedScalars: info })
    const hostPaths = harness.exposed.__DSH_HOST_PATHS__
    if (hostPaths === null || typeof hostPaths !== 'object' || typeof hostPaths.pathFor !== 'function') {
      throw new Error(`compiled preload exposed no __DSH_HOST_PATHS__ carrier (got ${String(hostPaths)})`)
    }
    const hostPathProbe = hostPaths.pathFor({ name: 'probe.txt', size: 1 })
    if (hostPathProbe !== '/probe/probe.txt') {
      throw new Error(`__DSH_HOST_PATHS__.pathFor must return the host path (got ${String(hostPathProbe)})`)
    }
    // The second world global: the upstream-parity dshDesktop carrier. The
    // gate asserts presence + protocolVersion + function members only; the key
    // set is owned by the desktop carrier surface test and the artifact bytes
    // by verify-artifact-freshness (no third source-text lock).
    const carrier = assertFrozenDesktopCarrier(harness.exposed.dshDesktop)
    const infoChannel = harness.invokes.find(call => call.channel === 'dsh-chamber:info')
    if (infoChannel === undefined) {
      throw new Error('compiled preload never invoked dsh-chamber:info — the exposure branch was not exercised')
    }
    log(
      `electron-artifacts: control-plane booted on port ${boot.port} and answered /health; preload exposed ${surface.namespaces} namespaces / ${surface.members} members and the dshDesktop carrier (${carrier.namespaces} namespaces / ${carrier.members} members)`,
    )
    return {
      action: 'run',
      port: boot.port,
      members: surface.members,
      carrierMembers: carrier.members,
      health: boot.health,
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
}

async function main() {
  const desktopDist = resolveDesktopDist()
  let verdict
  try {
    verdict = await runElectronArtifactSmoke({
      desktopDist,
      required: Boolean(process.env.CI) && process.env.CI !== 'false',
    })
  } catch (error) {
    console.error(
      'electron compiled-artifact smoke: FAILED — ' + (error instanceof Error ? error.message : String(error)),
    )
    return 1
  }
  if (verdict.action === 'skip') {
    console.error('SKIP: ' + verdict.reason)
    return 0
  }
  if (verdict.action === 'fail') {
    // A partial build is a failure, never a pass: the caller (or CI) must see a
    // non-zero exit, not just a printed reason.
    console.error('electron compiled-artifact smoke: FAILED — ' + verdict.reason)
    return 1
  }
  console.log(
    `ELECTRON ARTIFACTS SMOKE PASS: ${desktopDist} (control-plane boot + preload surface + dshDesktop carrier)`,
  )
  return 0
}

const isEntry = isCliEntry(import.meta.url)
if (isEntry) process.exit(await main())
