#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureArtifacts } from '../../../scripts/dev/bootstrap/ensure-artifacts.mjs'
import { isCliEntry } from '../../../scripts/lib/cli.mjs'
import { RENDERER_DIST_RELATIVE, ensureSharedElectronDist, platformExecutableName } from './electron-shared.mjs'
import { inspectPreload, inspectRendererFreshness } from './pack-input-guards.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(scriptDir, '..')
const repoRoot = path.resolve(desktopDir, '..', '..')

// Dev-mode isolation: the dev instance must coexist with a running packaged
// dsh-chamber. The packaged app and a raw `electron .` share the same app
// identity (name "@dsh-chamber/desktop" → same userData), so a plain dev
// launch collides on the single-instance lock and on the default control-plane
// port 17500. The dev launcher therefore runs with its own user-data dir
// (own lock, state, registry, passwords — the packaged app's live state is
// never touched). The control-plane port is chosen by main.ts: dev starts at
// 17520 and auto-backs off to the first free port (parallel worktrees each
// land on their own port); DSH_CHAMBER_CP_PORT pins a fixed port.
const DEV_USER_DATA_DIR = path.join(desktopDir, '.dev-user-data')

function fail(message) {
  console.error(`[electron:dev] ${message}`)
  process.exit(1)
}

export function prepareDevArtifacts({
  root = repoRoot,
  forceBuild = false,
  runBuild = spawnSync,
  inspectRenderer = inspectRendererFreshness,
  inspectPreloadArtifact = inspectPreload,
} = {}) {
  // P1-2: dev must not silently reuse stale build-time artifacts either: the
  // content check rebuilds stale/missing runtime+seed groups before launch.
  if (!ensureArtifacts({ repoRoot: root, verifyContent: true }).ok) {
    throw new Error('构建期产物准备失败，请检查上方输出或运行 pnpm run build:artifacts')
  }
  const appDir = path.join(root, 'packages', 'desktop')
  // Freshness, not existence (P1-2): a warm launch used to reuse dist/web just
  // because index.html existed, baking stale typert inputs until the user ran
  // --build. The check covers the build manifest AND the generated typert tree.
  const renderer = inspectRenderer({ root })
  if (forceBuild || renderer.status !== 'fresh') {
    console.log('[electron:dev] 执行 build:renderer（' + renderer.status + '：' + renderer.detail + '）')
    const result = runBuild('npm', ['run', 'build:renderer'], {
      cwd: root,
      stdio: 'inherit',
      shell: true,
    })
    if (result.error || result.status !== 0) {
      throw new Error(`渲染层构建失败（exit ${result.status ?? 'null'}）`, { cause: result.error })
    }
  } else {
    console.log('[electron:dev] 复用已校验的 renderer 产物（' + renderer.detail + '）')
  }
  // The sandbox requires a compiled CJS preload. Rebuild it on --build OR when
  // the compiled artifact is older than its compile inputs / absent.
  const preload = inspectPreloadArtifact({ root, desktopDir: appDir })
  if (forceBuild || preload.status !== 'fresh') {
    console.log('[electron:dev] 执行 build:preload（' + preload.status + '：' + preload.detail + '）')
    const result = runBuild(process.execPath, ['scripts/build-preload.mjs'], {
      cwd: appDir,
      stdio: 'inherit',
    })
    if (result.error || result.status !== 0) {
      throw new Error(`preload 编译失败（exit ${result.status ?? 'null'}）`, { cause: result.error })
    }
  }
}

export async function devRuntimeWarning(appDir, userDataDir) {
  // The same runtime selection as main.ts, evaluated only after dsh-runtime's
  // dist exists. Keep the launcher usable for settings and remote connections
  // when a local dsh workspace has not been prepared.
  const { resolveDevBuiltinDshWorkspace, resolveActiveRuntime } = await import('../shell-core.ts')
  const { resolveDshEntry } = await import('../../control-plane/src/spawn-dsh.ts')
  const workspace = resolveActiveRuntime(userDataDir, resolveDevBuiltinDshWorkspace(appDir))
  const workspacePath = workspace.path === null ? null : path.resolve(appDir, workspace.path)
  const entry = workspacePath === null ? null : resolveDshEntry(workspacePath, [])
  if (entry?.layout === 'installed') return null
  if (entry?.layout === 'source' && workspacePath !== null) {
    try {
      createRequire(path.join(workspacePath, 'package.json')).resolve('tsx/esm')
      return null
    } catch {
      // The source checkout has an entry point but has not installed its loader.
    }
  }
  if (workspace.source === 'env') {
    return 'DSH_CHAMBER_DSH_PATH 指向的工作区不可运行。请准备该工作区，或取消覆盖后在仓库根目录运行 pnpm run build:desktop。'
  }
  if (
    workspace.source === 'user' ||
    (workspace.path === null && workspace.blockedReason !== 'bundled dsh workspace not found')
  ) {
    return '当前开发数据目录中的 dsh 运行时选择不可用，请在运行时设置中检查选择。内置运行时可在仓库根目录用 pnpm run build:desktop 准备。'
  }
  const refDsh = path.resolve(appDir, '..', '..', 'ref-dsh')
  if (workspace.path === refDsh) {
    return 'ref-dsh 不可运行。请在 ref-dsh 安装依赖，或移开它并在仓库根目录运行 pnpm run build:desktop 使用内置运行时。'
  }
  return '未找到可运行的本地 dsh 工作区。请在仓库根目录运行 pnpm run build:desktop，再执行 pnpm run dev:desktop。'
}

async function main() {
  if (process.platform !== 'win32') {
    fail(`Electron 仅支持 Windows（macOS 出货 Swift 原生壳；Linux Electron 支持已移除）；当前平台：${process.platform}`)
  }
  prepareDevArtifacts({ forceBuild: process.argv.includes('--build') })
  const warning = await devRuntimeWarning(desktopDir, DEV_USER_DATA_DIR)
  if (warning !== null) console.warn(`[electron:dev] ${warning}`)

  // Shared Electron dist (electron-shared.mjs): ONE binary per machine per
  // version under the platform cache dir — git worktrees and repeated dev
  // runs reuse it instead of downloading/extracting ~300MB each. The zip
  // download is cached by @electron/get, so re-materializing never
  // re-downloads. DSH_CHAMBER_ELECTRON_DIST may point at any existing dist
  // (e.g. a local node_modules dist) to skip the cache.
  let electronDist
  try {
    electronDist = await ensureSharedElectronDist()
  } catch (err) {
    fail(
      `Electron 引导失败：${err instanceof Error ? err.message : String(err)}` +
        '（可设置 DSH_CHAMBER_ELECTRON_DIST 指向现成 dist 目录跳过下载）',
    )
  }
  const electronExecutable = path.join(electronDist.distDir, platformExecutableName())
  if (!existsSync(electronExecutable)) {
    fail(`共享 Electron dist 缺少可执行文件：${electronExecutable}`)
  }

  // The child env must never force Electron into node mode: a parent environment
  // carrying ELECTRON_RUN_AS_NODE=1 (e.g. a shell launched from a
  // node-in-electron runtime) would make the electron binary run as plain node —
  // the main process would then fail to import the built-in 'electron' module.
  // The dev launcher always wants a real Electron app.
  const childEnv = { ...process.env, DSH_CHAMBER_ELECTRON_DEV: '1' }
  delete childEnv.ELECTRON_RUN_AS_NODE

  console.log(
    `[electron:dev] Electron dist=${electronDist.distDir}（${electronDist.status}）；可执行文件=${electronExecutable}`,
  )
  console.log(
    `[electron:dev] dev 隔离：user-data=${DEV_USER_DATA_DIR}（与打包版实例互不冲突；控制面端口由主进程从 17520 自动退避，DSH_CHAMBER_CP_PORT 可固定覆盖）`,
  )

  const electron = spawn(electronExecutable, [`--user-data-dir=${DEV_USER_DATA_DIR}`, '.'], {
    cwd: desktopDir,
    env: childEnv,
    stdio: 'inherit',
  })

  function killTree(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill()
    } catch {}
  }

  let cleaning = false
  function onSignal(exitCode) {
    if (cleaning) return
    cleaning = true
    killTree(electron)
    const timer = setTimeout(() => process.exit(exitCode), 2000)
    electron.once('exit', () => {
      clearTimeout(timer)
      process.exit(exitCode)
    })
  }

  for (const [signal, exitCode] of Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129, SIGQUIT: 131 })) {
    process.on(signal, () => onSignal(exitCode))
  }

  electron.on('exit', (code, signal) => {
    console.log(`[electron:dev] electron 已退出（code ${code ?? 'null'} signal ${signal ?? 'none'}）`)
    process.exit(typeof code === 'number' ? code : 1)
  })

  electron.on('error', err => fail(`无法启动 electron：${err.message}`))
}

if (isCliEntry(import.meta.url)) {
  main().catch(err => fail(err instanceof Error ? err.message : String(err)))
}
