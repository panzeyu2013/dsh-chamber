// Opt-in, read-only developer checks. Paths narrow the owned set and are never
// passed straight to a tool (in particular, an empty list must not mean ".").
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'
import { swiftExecutable } from '../bootstrap/doctor.mjs'
import { walkFiles } from '../../lib/walk.mjs'
import { loadRegistry, verifierForks } from '../../upstream/registry/registry.mjs'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const CONFIG = 'scripts/dev/quality/'
const browser = 'packages/dsh-chamber-client-ui-browser'
const excluded = new Set([
  'packages/desktop/updater.ts',
  'packages/desktop/win-acl.ts',
  'packages/desktop/remote-forward-windows.ts',
  'packages/dsh-runtime/src/windows-process.ts',
  'scripts/dev/bootstrap/ensure-electron.mjs',
  'scripts/gates/checks/verify-electron-artifacts.mjs',
])

export function ownedFiles(root = ROOT, registry = loadRegistry()) {
  const forks = new Map(verifierForks(registry).map(fork => [fork.rel, fork]))
  const upstreamBrowser = join(root, 'vendor/harness-checkout/packages/client/ui-sidebar-browser')
  const roots = [
    'packages',
    'scripts/dev',
    'scripts/lib',
    'scripts/gates',
    'scripts/upstream',
    'scripts/release',
    'macos/Sources',
    'macos/Tests',
  ]
  const isOwned = file => {
    const path = relative(root, file)
    if (excluded.has(path) || /\.(?:d|generated|test)\./u.test(path)) return false
    if (path.startsWith('macos/')) return path.endsWith('.swift')
    if (!/\.(?:tsx?|mjs)$/u.test(path)) return false
    if (path.startsWith('scripts/')) return true
    if (/^packages\/desktop\/[^/]+$/u.test(path)) return true
    const match = /^(packages\/[^/]+)\/(src\/.+)$/u.exec(path)
    if (!match) return false
    const [, pkg, local] = match
    // Browser's byte-locked files also live at these paths in the pinned tree.
    if (pkg === browser) return existsSync(join(upstreamBrowser, 'src')) && !existsSync(join(upstreamBrowser, local))
    const fork = forks.get(pkg)
    if (!fork) return true
    if (Object.hasOwn(fork.patched, local)) return false
    return (
      Object.hasOwn(fork.own, local) ||
      fork.ownPrefix.some(prefix => local === prefix || (prefix.endsWith('/') && local.startsWith(prefix)))
    )
  }
  const extraIgnored = ['generated', 'Generated', '.cache', 'electron', 'fixtures', 'test']
  return roots.flatMap(dir => walkFiles(join(root, dir), isOwned, { extraIgnored })).map(file => relative(root, file))
}

export function selectFiles(files, args, root = ROOT) {
  const targets = args.map(arg => {
    if (!arg || arg.startsWith('-')) throw new Error('只接受仓库内文件或目录路径：' + arg)
    return relative(root, resolve(root, arg))
  })
  return files.filter(
    file => !targets.length || targets.some(target => !target || file === target || file.startsWith(target + '/')),
  )
}

function run(command, args) {
  return spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  })
}

export function checkFiles(files, mode, execute = run, log = console.log) {
  const js = files.filter(file => !file.endsWith('.swift'))
  const swift = files.filter(file => file.endsWith('.swift'))
  const plans = [
    [
      'lint',
      js,
      'node_modules/.bin/oxlint',
      ['--disable-nested-config', '-c', CONFIG + '.oxlintrc.json', '-f', 'unix'],
    ],
    ['format', js, 'node_modules/.bin/oxfmt', ['--list-different', '-c', CONFIG + '.oxfmtrc.json']],
    [
      'swift',
      swift,
      swiftExecutable() ?? 'swift',
      ['format', 'lint', '--no-color-diagnostics', '--configuration', CONFIG + '.swift-format'],
    ],
  ].filter(([name, inputs]) => inputs.length && (!mode || name === mode))
  if (!plans.length) throw new Error('没有匹配的自有源码。请检查路径、语言和排除范围。')
  for (const [name, inputs, command, args] of plans) {
    if (name === 'swift' && !mode && execute(command, ['format', '--version']).status !== 0) {
      log('[swift] 跳过可选检查，PATH 中需要支持 swift format 的工具链')
      continue
    }
    const result = execute(command, [...args, ...inputs])
    if (result.error) throw result.error
    const lines = result.stdout.split(/\r?\n/u).filter(Boolean)
    // Oxfmt uses exit 1 for differences and exit 2 for tool/config errors.
    const differences =
      name === 'format' &&
      result.status === 1 &&
      lines.length &&
      !result.stderr.trim() &&
      lines.every(line => inputs.includes(line))
    if (result.status !== 0 && !differences) {
      throw new Error(
        command + ' 执行失败 (' + (result.signal ?? result.status) + ')\n' + result.stderr + result.stdout,
      )
    }
    const details = [...lines, ...result.stderr.split(/\r?\n/u).filter(Boolean)].filter(
      line => name !== 'lint' || !/^\d+ problems?$/u.test(line),
    )
    const unit = name === 'format' ? '个格式差异文件' : '条提示'
    log(`[${name}] ${inputs.length} 个文件，${details.length} ${unit}`)
    for (const line of mode ? details : details.slice(0, 4)) log(line)
    if (!mode && details.length > 4)
      log('完整列表：pnpm run ' + { lint: 'lint', format: 'fmt:check', swift: 'lint:swift' }[name])
  }
}

if (isCliEntry(import.meta.url)) {
  const args = process.argv.slice(2)
  const mode = ['--lint', '--format', '--swift'].includes(args[0]) ? args.shift().slice(2) : undefined
  if (args[0] === '--') args.shift()
  try {
    checkFiles(selectFiles(ownedFiles(), args), mode)
  } catch (error) {
    console.error('[quality] ' + error.message)
    process.exitCode = 1
  }
}
