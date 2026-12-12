// Keep this entry runnable before install, including when the pnpm shim itself is broken.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry, readJson } from '../../lib/cli.mjs'
import { satisfiesEngines } from '../../lib/node-engine.mjs'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

export function findExecutable(name, path = process.env.PATH ?? '') {
  let blocked
  for (const dir of path.split(delimiter)) {
    if (!dir) continue
    const candidate = resolve(dir, name)
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      return { path: candidate }
    } catch (error) {
      if (error.code === 'EACCES') blocked ??= candidate
    }
  }
  return { blocked }
}

// Keep the native macOS toolchain selection on PATH. A Linux development
// image may install the complete Swift distribution outside its login PATH.
export function swiftExecutable(locate = findExecutable, platform = process.platform) {
  const found = locate('swift')
  if (found.path || platform !== 'linux') return found.path
  return locate('swift', '/opt/swift/usr/bin').path
}

function probe(file, args = ['--version']) {
  const result = spawnSync(file, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 8000,
    env: { ...process.env, PNPM_CONFIG_OFFLINE: 'true', COREPACK_ENABLE_NETWORK: '0' },
  })
  if (result.status !== 0 || result.error) return undefined
  const firstLine = result.stdout.trim().split('\n')[0]
  if (firstLine || args[0] !== '--version') return firstLine || undefined
  // Some noninteractive shells suppress pnpm's output. Only trust a direct
  // pnpm installation after a successful launch, never the Corepack version.
  const manifest = join(dirname(realpathSync(file)), '..', 'package.json')
  if (existsSync(manifest)) {
    const pkg = readJson(manifest)
    if (pkg.name === 'pnpm') return pkg.version
  }
}

export function diagnose({
  root = ROOT,
  node = process.versions.node,
  platform = process.platform,
  arch = process.arch,
  locate = findExecutable,
  inspect = probe,
} = {}) {
  const manifest = readJson(join(root, 'package.json'))
  const recommended = readFileSync(join(root, '.nvmrc'), 'utf8').trim()
  const rows = []
  const check = (label, ok, detail, optional = false) =>
    rows.push({ label, status: ok ? 'ok' : optional ? 'warn' : 'error', detail })
  const range = manifest.engines.node
  check(
    'Node',
    satisfiesEngines(node, range),
    `${node} (${platform}/${arch}) ${process.execPath} — 要求 ${range}，推荐 ${recommended}`,
  )

  const expected = manifest.packageManager.split('@')[1]
  const pnpm = locate('pnpm')
  const active = pnpm.path && inspect(pnpm.path)
  const entry = pnpm.path
    ? `${active ?? '无法离线启动'} ${pnpm.path}`
    : pnpm.blocked
      ? `入口不可执行 ${pnpm.blocked}`
      : 'PATH 中未找到'
  check('pnpm', active === expected, `${entry} — 要求 ${expected}`)

  // pnpm 11 stores JSON in this file. A missing/older layout should never
  // prevent the remaining diagnostics from running.
  const modules = join(root, 'node_modules/.modules.yaml')
  if (active === expected && existsSync(modules)) {
    const configured = inspect(pnpm.path, ['store', 'path'])
    let installed
    try {
      installed = readJson(modules).storeDir
    } catch {
      // Report an unreadable modules manifest below.
    }
    const same = !!configured && configured === installed
    const reusable = typeof installed === 'string' && installed.endsWith('/v11') && existsSync(installed)
    const hint = reusable
      ? '可将 PNPM_CONFIG_STORE_DIR 设为 ' + dirname(installed) + ' 后复查。'
      : '重新安装前请核对 store 目录。'
    check(
      'pnpm store',
      same,
      same ? configured : `安装树 ${installed ?? '未知'}，当前配置 ${configured ?? '未知'}。${hint}`,
      true,
    )
  }
  const git = locate('git').path
  check('Git', !!git, git ?? 'PATH 中未找到可执行的 Git')
  const link = join(root, 'vendor/harness-packages/@deepseek-ai/dsh')
  const checkout = join(root, 'vendor/harness-checkout')
  const linked =
    existsSync(join(link, 'package.json')) &&
    existsSync(checkout) &&
    realpathSync(link).startsWith(realpathSync(checkout) + '/')
  check(
    'vendor',
    linked,
    linked ? 'dsh 工作区链接可用' : '检查子模块并运行 node scripts/dev/bootstrap/ensure-harness-vendor.mjs',
  )

  for (const name of ['typescript', 'oxlint', 'oxfmt']) {
    const bin = join(root, 'node_modules/.bin', name === 'typescript' ? 'tsc' : name)
    const observed = inspect(bin)?.replace(/^Version:?\s+/u, '')
    const requested = manifest.devDependencies[name]
    const ok = name === 'typescript' ? satisfiesEngines(observed, requested) : observed === requested
    check(
      name,
      ok,
      (observed ?? '不可用') + ' — ' + requested + (ok ? '' : '，请在当前平台运行 pnpm install --frozen-lockfile'),
    )
  }
  const swift = swiftExecutable(locate, platform)
  const compiler = swift && inspect(swift)
  const format = swift && inspect(swift, ['format', '--version'])
  check('Swift', !!compiler, compiler ?? '仅原生壳需要，检查 Xcode 和 PATH', platform !== 'darwin')
  check('swift format', !!format, format ?? '可选，需要 Swift 6 工具链', true)
  if (platform === 'darwin') {
    const xcode = locate('xcodebuild').path
    const info = xcode && inspect(xcode, ['-version'])
    check('Xcode', !!info, info ?? '检查 xcode-select 选择的开发者目录')
    check('macOS arm64', arch === 'arm64', '当前发布载荷仅提供 arm64', true)
  }
  return rows
}

if (isCliEntry(import.meta.url)) {
  for (const { label, status, detail } of diagnose()) {
    console.log('[' + status + '] ' + label + ' — ' + detail)
    if (status === 'error') process.exitCode = 1
  }
}
