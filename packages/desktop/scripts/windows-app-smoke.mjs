#!/usr/bin/env node
import { spawn, spawnSync, execFile as execFileCallback } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve, win32 } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../../scripts/lib/cli.mjs'
import { APP_EXECUTABLE } from './verify-windows-pack.mjs'

const execFile = promisify(execFileCallback)
const LOOPBACK = '127.0.0.1'
const BOOT_TIMEOUT_MS = 180_000
const EXIT_TIMEOUT_MS = 25_000
// Chromium bypasses the proxy for loopback. Other requests (e.g. the
// updater's automatic feed check) are sent to a closed port on this VM.
const OFFLINE_PROXY = 'http://127.0.0.1:9'

export const SMOKE_CLOSE_SETTINGS = { windowCloseBehavior: 'quit', quitConfirmation: false }

export function assertSmokeRunner(platform, env) {
  if (
    platform !== 'win32' ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.CHAMBER_SMOKE_RUNNER !== 'github-hosted' ||
    !env.RUNNER_TEMP ||
    !win32.isAbsolute(env.RUNNER_TEMP)
  ) {
    throw new Error('requires a disposable GitHub-hosted Windows runner')
  }
}

export function smokeLaunchEnvironment(root, port, parent) {
  // Electron and its managed host need the Windows environment and PATH.
  // Inherit only those facts. Release credentials, runtime overrides and node
  // debugging options must never become ambient authority inside the smoke.
  const keys =
    /^(?:systemroot|windir|systemdrive|path|pathext|comspec|os|computername|username|userdomain|userdomain_roamingprofile|logonserver|sessionname|allusersprofile|public|processor_.+|number_of_processors|programdata|programfiles(?:\(x86\))?|programw6432|commonprogramfiles(?:\(x86\))?|commonprogramw6432)$/iu
  // Windows PowerShell and its local CIM provider need the machine identity
  // and system modules even when user data is redirected to a disposable home.
  const home = join(root, 'home')
  const drive = win32.parse(home).root.replace(/[\\/]$/u, '')
  const system = Object.entries(parent).find(([key]) => key.toLowerCase() === 'systemroot')?.[1]
  const inherited = Object.fromEntries(Object.entries(parent).filter(([key]) => keys.test(key)))
  // Model a Windows installation without the runner's package-manager shims,
  // SDK directories or shell aliases. The app must supply its own runtime.
  const pathKey = Object.keys(inherited).find(key => key.toLowerCase() === 'path') ?? 'Path'
  if (system) {
    inherited[pathKey] = [
      win32.join(system, 'System32'), system, win32.join(system, 'System32', 'Wbem'),
      win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0'), win32.join(system, 'System32', 'OpenSSH'),
    ].join(';')
  }
  return {
    ...inherited,
    POWERSHELL_TELEMETRY_OPTOUT: '1',
    POWERSHELL_UPDATECHECK: 'Off',
    ...(system ? { PSModulePath: win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') } : {}),
    APPDATA: join(root, 'roaming'),
    LOCALAPPDATA: join(root, 'local'),
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: drive,
    HOMEPATH: home.slice(drive.length),
    TEMP: join(root, 'tmp'),
    TMP: join(root, 'tmp'),
    DSH_CHAMBER_CP_PORT: String(port),
    HTTP_PROXY: OFFLINE_PROXY,
    HTTPS_PROXY: OFFLINE_PROXY,
    NO_PROXY: '127.0.0.1,localhost',
    NODE_USE_ENV_PROXY: '1',
  }
}

export function discoverSmokeTarget(targets, origin, debugPort) {
  if (!Array.isArray(targets)) return null
  for (const target of targets) {
    if (target?.type !== 'page' || target.url !== origin + '/') continue
    const match = /^ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/page\/([\w-]+)$/u.exec(target.webSocketDebuggerUrl)
    if (match !== null && Number(match[1]) === debugPort) return target.webSocketDebuggerUrl
  }
  return null
}

// Only sample the current page after the isolated host has become ready. FCP
// alone can be the static skeleton, a crash screen, or the loading veil.
export const CHECK_PAGE = `(async () => {
  const inspect = () => {
    const root = document.getElementById('root')
    if (root?.querySelector('.fatal')) return 'fatal'
    if (root?.querySelector('.boot-gap-layer')) return 'boot-gap'
    if (document.visibilityState !== 'visible' || !root ||
        root.querySelector(':scope > .dsh-boot') ||
        !performance.getEntriesByName('first-contentful-paint').length) return 'loading'
    const view = root.querySelector('.instance-view[data-instance="local"][data-chamber-shell-ready]')
    const shell = view?.querySelector(':scope > .instance-shell')
    if (!shell?.childElementCount || shell.inert || view.querySelector(':scope > .instance-loading') ||
        !shell.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return 'loading'
    const rect = shell.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 ? 'ready' : 'loading'
  }
  let page = inspect()
  const desktop = typeof window.dshDesktop === 'object' && window.dshDesktop !== null
  const hostPaths = typeof window.__DSH_HOST_PATHS__?.pathFor === 'function'
  const chamber = typeof window.dshChamber?.desktopSsh?.instances_health === 'function'
  let ipc = false
  if (page === 'ready' && desktop && hostPaths && chamber) {
    const health = await window.dshChamber.desktopSsh.instances_health()
    // A boot failure may have replaced the view while the IPC was pending.
    page = inspect()
    ipc = window.dshChamber.controlPlaneUrl === location.origin
      && health?.degraded === false && health?.rosterIncomplete === false
  }
  return { painted: page === 'ready', page, desktop, hostPaths, chamber, ipc }
})()`

const PAGE_CHECKS = ['painted', 'desktop', 'hostPaths', 'chamber', 'ipc']

export function rendererReady(result) {
  if (result?.page === 'fatal' || result?.page === 'boot-gap') {
    throw new Error('packaged renderer reported ' + result.page)
  }
  return result?.page === 'ready' && PAGE_CHECKS.every(key => result[key] === true)
}

// Reserve both ports together. An explicit debugging port avoids relying on
// Chromium writing a DevToolsActivePort file into Electron's user profile.
export async function smokePorts() {
  const servers = [createServer(), createServer()]
  try {
    for (const server of servers) {
      await new Promise((ready, reject) => {
        server.once('error', reject)
        server.listen(0, LOOPBACK, ready)
      })
    }
    const [port, debugPort] = servers.map(server => server.address().port)
    return { port, debugPort }
  } finally {
    for (const server of servers) {
      if (server.listening) await new Promise(done => server.close(done))
    }
  }
}

async function poll(read, signal, timeoutMessage) {
  while (!signal.aborted) {
    const result = await read()
    if (result) return result
    try {
      await sleep(300, undefined, { signal })
    } catch {
      break
    }
  }
  throw new Error(timeoutMessage())
}

async function fetchLocalJson(url, signal) {
  try {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
    })
    if (response.ok) return await response.json()
    await response.body?.cancel()
  } catch {
    // Startup may not have bound the port yet.
  }
  return null
}

function evaluatePage(endpoint, signal, expression = CHECK_PAGE) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  return new Promise(resolveResult => {
    if (deadline.aborted) {
      resolveResult(null)
      return
    }
    const socket = new WebSocket(endpoint)
    const finish = result => {
      deadline.removeEventListener('abort', onAbort)
      socket.close()
      resolveResult(result)
    }
    const onAbort = () => finish(null)
    deadline.addEventListener('abort', onAbort, { once: true })
    socket.addEventListener('error', onAbort, { once: true })
    socket.addEventListener('close', onAbort, { once: true })
    socket.addEventListener(
      'open',
      () =>
        socket.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: { expression, returnByValue: true, awaitPromise: true },
          }),
        ),
      { once: true },
    )
    socket.addEventListener('message', ({ data }) => {
      try {
        const result = JSON.parse(data)
        if (result.id === 1) finish(result.result?.result?.value ?? null)
      } catch {
        finish(null)
      }
    })
  })
}

function ledgerFiles(userData) {
  const path = join(userData, 'state', 'managed-dsh')
  if (!existsSync(path)) return []
  return readdirSync(path)
    .filter(name => /^\d+\.json$/u.test(name))
    .map(name => join(path, name))
}

function findManagedHost(userData, ownerPid, port) {
  for (const file of ledgerFiles(userData)) {
    let record
    try {
      record = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      // A host can exit between listing its ledger and opening the file.
      continue
    }
    if (record?.ownerPid === ownerPid && record.port === port && Number.isSafeInteger(record.pid) && record.pid > 0) {
      return record.pid
    }
  }
  return null
}

function pidExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw new Error('could not verify managed host process exit')
  }
}

// Report only fixed labels. App output can include URLs, paths or credentials.
const BOOT_STAGES = [
  'when-ready', 'precreate-main-window', 'host-assembly', 'control-plane-started', 'controlPlaneReady',
  'shortcut-protocol', 'tray-and-deep-link', 'create-main-window', 'ready-to-show', 'first-frame',
  'did-finish-load', 'pageReady',
]
const FAILURE_CODES = [
  'ERR_MODULE_NOT_FOUND', 'ERR_UNKNOWN_FILE_EXTENSION', 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
  'ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_DLOPEN_FAILED', 'MODULE_NOT_FOUND',
  'SyntaxError', 'ReferenceError', 'TypeError', 'EACCES', 'EPERM', 'EADDRINUSE', 'ENOENT', 'EISDIR', 'EBADF', 'EINVAL', 'ENOTDIR', 'EBUSY', 'ENOSPC',
]

// Public health hides a quarantined candidate. Query the desktop's separate
// runtime verdict without publishing its free-form text.
const RUNTIME_CHECK = 'window.dshChamber?.runtime?.state()'
const RUNTIME_FAILURES = [
  ...FAILURE_CODES, 'port-busy', 'child-exit', 'listen-timeout', 'spawn-error', 'identity-probe', 'auth-bootstrap',
  'runtime compatibility probes failed', 'clientGraph/graph', 'settings/describe', 'data.settings',
  'gitWorktree/previewCreate', 'archiveCleanup/probe', 'openInApp/probe', 'commands/execute',
  'runtime current pointer', 'no readable exact dsh version', 'workspace not found', 'managed Web profile startup failed',
  'dsh failed to start', 'dsh CLI entry', '写进程', '元数据', '数据恢复', 'private state', 'seed', 'patch',
]

export function runtimeFailure(state) {
  if (state?.runtimeBlocked !== true || state.phase !== 'failed') return null
  const reason = typeof state.runtimeBlockedReason === 'string' ? state.runtimeBlockedReason : ''
  return RUNTIME_FAILURES.filter(key => reason.includes(key)).join(',') || 'unclassified'
}

export function smokeDiagnostics(userData, host, renderer, failureCode) {
  let log = ''
  try {
    log = readFileSync(join(userData, 'logs', 'shell.log'), 'utf8')
  } catch { /* startup can fail before the log is configured */ }
  const marks = BOOT_STAGES.filter(stage => log.includes('[perf] boot ' + stage + ' +'))
  const code = FAILURE_CODES.find(key => key === failureCode || log.includes(key)) ?? 'none'
  const state = ['stopped', 'starting', 'ready', 'degraded', 'restarting', 'error'].includes(host) ? host : 'unreachable'
  const page = ['no-target', 'no-response', 'loading', 'ready', 'fatal', 'boot-gap'].includes(renderer) ? renderer : 'not-checked'
  const quit = log.includes('[shell] 退出清理超时') ? 'timeout'
    : log.includes('[shell] 退出清理链完成') ? 'complete'
    : log.includes('[shell] 退出清理链开始') ? 'started' : 'none'
  return 'stages=' + (marks.join(',') || 'none') + ' host=' + state + ' page=' + page + ' error=' + code + ' quit=' + quit
}

// Use the production CIM probe in a separate process with the exact app
// environment. No command line, error text or other process data crosses back.
export function verifySmokeParent(env, hostPid, ownerPid) {
  const start = Date.now()
  const probe = fileURLToPath(new URL('./windows-smoke-parent.mjs', import.meta.url))
  const check = spawnSync(process.execPath, [probe, String(hostPid), String(ownerPid)], {
    env,
    windowsHide: true,
    timeout: 32_000,
    stdio: 'ignore',
  })
  if (check.error?.code === 'ETIMEDOUT') throw new Error('isolated Windows CIM process query timed out')
  if (check.status === 2) throw new Error('managed host live parent does not match its ledger')
  if (check.status !== 0) throw new Error('isolated Windows CIM process query failed')
  return Date.now() - start
}

// Ask the same trusted document we inspected to close its owning BrowserWindow.
// Wait for actual process exit and ledger retirement independently of this call.
export const CLOSE_PAGE = `(async () => {
  const bridge = window.dshChamber
  if (bridge?.controlPlaneUrl !== location.origin || location.href !== location.origin + '/') return 'wrong-page'
  const { settings } = await bridge.settings.get()
  if (settings?.windowCloseBehavior !== 'quit' || settings.quitConfirmation !== false) return 'wrong-settings'
  // Acknowledge the request before the web contents and CDP socket disappear.
  setTimeout(() => window.close(), 50)
  return 'requested'
})()`

async function forceCleanup(child, exited, root, env) {
  // Terminate the spawned app tree while the child handle proves ownership.
  if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    await execFile(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      env,
      timeout: 10_000,
      windowsHide: true,
    }).catch(() => {})
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await poll(
      () => exited(),
      AbortSignal.timeout(5_000),
      () => 'packaged app survived forced cleanup',
    )
  }

  // A detached managed host can outlive its app parent. Scope the fallback to
  // live command lines carrying this exact temporary profile (e.g. --patch).
  // A PID file alone is never authority to signal a potentially reused PID.
  try {
    const psHome = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')
    const script = [
      "$ErrorActionPreference = 'Stop'",
      'function Get-SmokeProcesses {',
      '  Get-CimInstance Win32_Process | Where-Object {',
      '    $_.CommandLine -and $_.CommandLine.IndexOf($env:CHAMBER_SMOKE_ROOT, [System.StringComparison]::OrdinalIgnoreCase) -ge 0',
      '  }',
      '}',
      'foreach ($item in @(Get-SmokeProcesses)) {',
      "  $live = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $item.ProcessId)",
      '  if ($live -and $item.CreationDate -and $live.CreationDate -eq $item.CreationDate) {',
      "    & (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID $item.ProcessId /T /F *> $null",
      '  }',
      '}',
      'for ($attempt = 0; $attempt -lt 10; $attempt++) {',
      '  if (@(Get-SmokeProcesses).Count -eq 0) { exit 0 }',
      '  Start-Sleep -Milliseconds 200',
      '}',
      'exit 1',
    ].join('\n')
    // Run the controller outside the isolated app profile. Never forward CI
    // credentials to the process inspecting the disposable VM.
    const profile = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(?:userprofile|appdata|localappdata|homedrive|homepath|home|temp|tmp)$/iu.test(key),
    ))
    const controller = { ...env, ...profile, PSModulePath: join(psHome, 'Modules'), CHAMBER_SMOKE_ROOT: root }
    // The controller queries only local processes. It never starts the app.
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY']) delete controller[key]
    const cleanup = execFile(join(psHome, 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      env: controller,
      timeout: 30_000,
      windowsHide: true,
    })
    // Windows PowerShell can wait for EOF on a redirected input pipe.
    cleanup.child.stdin?.end()
    await cleanup
  } catch {
    throw new Error('could not prove isolated Windows smoke processes were cleaned up')
  }
}

async function runWindowsAppSmoke(appDir) {
  assertSmokeRunner(process.platform, process.env)
  const executable = join(resolve(appDir), APP_EXECUTABLE)
  if (!existsSync(executable)) throw new Error('packaged Windows executable is missing')
  const { port, debugPort } = await smokePorts()
  const root = mkdtempSync(join(process.env.RUNNER_TEMP, 'chamber-app-smoke-'))
  const userData = join(root, 'profile')
  const env = smokeLaunchEnvironment(root, port, process.env)
  const interrupt = new AbortController()
  const onInterrupt = () => interrupt.abort()
  const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK']
  for (const signal of signals) process.on(signal, onInterrupt)
  let child
  let exit
  let host
  let renderer
  let failureCode
  const removeProfile = () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  try {
    for (const dir of [userData, env.APPDATA, env.LOCALAPPDATA, env.USERPROFILE, env.TEMP]) mkdirSync(dir)
    writeFileSync(join(userData, 'chamber-settings.json'), JSON.stringify(SMOKE_CLOSE_SETTINGS))
    child = spawn(
      executable,
      [
        '--user-data-dir=' + userData,
        '--remote-debugging-address=' + LOOPBACK,
        '--remote-debugging-port=' + debugPort,
        '--proxy-server=' + OFFLINE_PROXY,
      ],
      { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] },
    )
    child.stderr.setEncoding('utf8').on('data', chunk => {
      failureCode ??= FAILURE_CODES.find(key => chunk.includes(key))
    })
    child.once('error', () => {
      exit = { spawnFailed: true }
    })
    child.once('exit', code => {
      exit = { code }
    })

    const origin = `http://${LOOPBACK}:${port}`
    const bootSignal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(BOOT_TIMEOUT_MS)])
    const pageEndpoint = async () => discoverSmokeTarget(
      await fetchLocalJson(`http://${LOOPBACK}:${debugPort}/json/list`, bootSignal), origin, debugPort,
    )
    let nextRuntimeCheck = Date.now() + 5_000
    const hostPid = await poll(
      async () => {
        if (exit) throw new Error('packaged app exited before local dsh was ready')
        const health = await fetchLocalJson(origin + '/health', bootSignal)
        if (health?.dsh) host = health.dsh.status
        if (typeof health?.dsh?.error === 'string') {
          failureCode ??= FAILURE_CODES.find(key => health.dsh.error.includes(key))
        }
        if ((host === 'starting' || host === 'error') && Date.now() >= nextRuntimeCheck) {
          nextRuntimeCheck = Date.now() + 5_000
          const endpoint = await pageEndpoint()
          if (endpoint !== null) {
            const failure = runtimeFailure(await evaluatePage(endpoint, bootSignal, RUNTIME_CHECK))
            if (failure !== null) throw new Error('managed runtime startup blocked: ' + failure)
          }
        }
        if (health?.dsh?.status !== 'ready' || !Number.isSafeInteger(health.dsh.port)) return null
        return findManagedHost(userData, child.pid, health.dsh.port)
      },
      bootSignal,
      () => 'timed out waiting for a ready, isolated managed dsh host',
    )

    const elapsed = verifySmokeParent(env, hostPid, child.pid)
    console.log('windows-app-smoke: local host ready and ownership verified (CIM ' + elapsed + 'ms)')
    let last = null
    const mainPage = await poll(
      async () => {
        if (exit) throw new Error('packaged app exited before renderer and bridge checks completed')
        const endpoint = await pageEndpoint()
        renderer = 'no-target'
        if (endpoint === null) return null
        last = await evaluatePage(endpoint, bootSignal)
        renderer = last?.page ?? 'no-response'
        return rendererReady(last) ? endpoint : null
      },
      bootSignal,
      () => {
        return (
          'timed out waiting for packaged renderer checks: ' + PAGE_CHECKS.filter(key => last?.[key] !== true).join(', ')
        )
      },
    )
    console.log('windows-app-smoke: visible local shell and desktop bridge IPC verified')

    const quitSignal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(EXIT_TIMEOUT_MS)])
    const close = await evaluatePage(mainPage, quitSignal, CLOSE_PAGE)
    if (close === 'wrong-settings') throw new Error('app did not load the isolated window close settings')
    if (close !== 'requested') throw new Error('could not request close on the verified main page')
    console.log('windows-app-smoke: quit settings verified and normal window close requested')
    const result = await poll(
      () => exit,
      quitSignal,
      () => 'packaged app did not quit after its window closed',
    )
    if (result.code !== 0) throw new Error('packaged app did not quit successfully')
    await poll(
      () => !pidExists(hostPid) && ledgerFiles(userData).length === 0,
      quitSignal,
      () => 'local dsh process or its ledger survived app quit',
    )
  } catch (error) {
    console.error('windows-app-smoke: ' + smokeDiagnostics(userData, host, renderer, failureCode))
    try {
      if (child?.pid !== undefined) await forceCleanup(child, () => exit, root, env)
      removeProfile()
    } catch (cleanupError) {
      // Never hide a boot failure behind a secondary teardown failure.
      const code = FAILURE_CODES.find(key => key === cleanupError.code)
      console.error('windows-app-smoke: isolated profile cleanup could not be verified: ' + (code ?? 'process-check'))
    }
    throw error
  } finally {
    for (const signal of signals) process.off(signal, onInterrupt)
  }
  removeProfile()
}

if (isCliEntry(import.meta.url)) {
  const [appDir, ...rest] = process.argv.slice(2)
  if (!appDir || rest.length > 0 || appDir.startsWith('-')) {
    console.error('usage: node packages/desktop/scripts/windows-app-smoke.mjs <win-unpacked>')
    process.exitCode = 2
  } else {
    try {
      await runWindowsAppSmoke(appDir)
      console.log('windows-app-smoke: PASS (packaged app and managed host exited)')
    } catch (error) {
      // Do not publish child stdout/stderr, raw CDP responses, or an app log.
      console.error('windows-app-smoke: ' + error.message)
      process.exitCode = 1
    }
  }
}
