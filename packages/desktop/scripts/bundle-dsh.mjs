#!/usr/bin/env node
import { copyFileSync, existsSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { commitBundleSwap, recoverBundleSwap } from './bundle-swap.mjs'
import {
  BUNDLE_PNPM_INSTALL_ATTEMPTS,
  bundlePnpmLaunch,
  isTransientPnpmEagain,
  mergePnpmInstallOutput,
  pnpmInstallRetryEnv,
} from './bundle-pnpm-launcher.mjs'
import {
  RUNTIME_PATCH_GATE_FILE,
  missingRuntimePatchPayloads,
  runtimePatchGateArgs,
  runtimePatchGateFailurePlan,
} from './bundle-dsh-gate.mjs'
import {
  PRUNE_RULES_REVISION,
  collectDeclaredDetailFiles,
  collectRuntimeSkillFiles,
  judgeRuntimeMarkdownRetention,
  renderAllowBuildsBlock,
  pruneRuntimeArtifacts,
} from '@dsh-chamber/dsh-runtime'
import {
  assertPatchesApplied,
  hasCurrentRuntimePatchFiles,
  renderRuntimeWorkspace,
  runtimePatchedDependencies,
  stageUpstreamPatches,
  upstreamPatchedDependencies,
} from './upstream-patches.mjs'

/**
 * 将 dsh 官方发布包 @deepseek-ai/dsh 安装为本地运行时（方案 B）。
 *
 * 安装即得到完整插件依赖图 + 全部已构建的 lib 产物，无需克隆源码、无需
 * tsc/tsdown 构建、无需 tsx 启动器。控制面以
 * `node <workspace>/node_modules/@deepseek-ai/dsh/lib/bin.js` 为统一入口。
 *
 * 版本策略：
 *   - 默认固定为经验证的精确版本（构建永不解析浮动 tag/range）
 *   - 此版本只属于桌面应用内嵌的本地 runtime，不要求远程 dsh 同版本；
 *     远程实例独立升级，只在连接时做协议能力兼容检查
 *   - 环境变量 DSH_CHAMBER_DSH_VERSION 只接受精确 semver（形如 X.Y.Z-<stage>.N）
 *     用于显式升级验证；`latest`、range 与 URL 一律拒绝
 *   - 封装完成后 vendor/dsh/package.json 记录实际解析到的精确版本
 *     （dependencies["@deepseek-ai/dsh"]），可复现重建；--force 刷新当前 pin。
 *
 * pnpm 11 默认拦截依赖构建脚本（node-pty 等原生模块需要），通过
 * pnpm-workspace.yaml 的 allowBuilds 白名单放行。本脚本优先使用 PATH 上与根
 * package.json packageManager 同版本的 pnpm；PATH 版本不一致时自动以同一
 * 版本（BUNDLE_PNPM_VERSION 镜像，scripts/gates/checks/pnpm-pin.mjs 锁步）的 npx 兜底，
 * 无需预装 pnpm；版本值不在注释里写死。
 */

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dest = path.join(pkgDir, 'vendor', 'dsh')
const backup = path.join(pkgDir, 'vendor', '.dsh-backup')
const force = process.argv.includes('--force')
const refreshLockfile = process.argv.includes('--refresh-lockfile')
// --refresh-lockfile keeps the materialized payload root when the runtime-plugin gate fails
// (set below); declared here so the idempotent-skip gate call cannot hit it in the TDZ.
let preserveWorkOnExit = false

/**
 * Derive the default dsh version from the COMMITTED runtime lockfile — the
 * lockfile is the single source of truth for the no-env path (bundle:dsh writes
 * it, apply-pin reads it). There is NO fallback literal: a missing/unreadable
 * lock is a hard failure, because a guessed pin would silently disagree with the
 * line apply-pin --check verifies.
 * @returns {string | undefined}
 */
function lockfileDshVersion() {
  try {
    const text = readFileSync(path.join(pkgDir, 'vendor', 'dsh', 'pnpm-lock.yaml'), 'utf8')
    const match = /@deepseek-ai\/dsh@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(text)
    if (match !== null) return match[1]
  } catch {
    /* reported below */
  }
  return undefined
}
const BUNDLE_PNPM_VERSION = '11.28.5'
const EXACT_SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const DEFAULT_DSH_VERSION = lockfileDshVersion()
if (refreshLockfile && (process.env.DSH_CHAMBER_DSH_VERSION ?? '') === '') {
  console.error(
    '[bundle-dsh] --refresh-lockfile 必须显式给出 DSH_CHAMBER_DSH_VERSION=<精确版本>：刷新运行期锁是 pin 事务的一步，默认值不再从兜底字面量猜。',
  )
  process.exit(1)
}
const VERSION = process.env.DSH_CHAMBER_DSH_VERSION ?? DEFAULT_DSH_VERSION
if (VERSION === undefined) {
  console.error(
    '[bundle-dsh] 读不出已提交的运行期锁 packages/desktop/vendor/dsh/pnpm-lock.yaml 的 @deepseek-ai/dsh 版本：非 refresh 模式必须读已提交锁；首次封装请显式带 --refresh-lockfile + DSH_CHAMBER_DSH_VERSION。',
  )
  process.exit(1)
}
if (!EXACT_SEMVER.test(VERSION)) {
  console.error(`[bundle-dsh] DSH_CHAMBER_DSH_VERSION 必须是精确 semver，拒绝 ${JSON.stringify(VERSION)}`)
  process.exit(1)
}

/**
 * Remove interrupted-build workspaces without racing another live bundler.
 * These directories sit next to the runtime, so leaving one behind can also
 * make an over-broad packager resource rule ship the temporary install tree.
 */
function cleanStaleWorkspaces() {
  const vendorDir = path.dirname(dest)
  if (!existsSync(vendorDir)) return
  for (const entry of readdirSync(vendorDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const match = /^\.dsh-src-(\d+)$/.exec(entry.name)
    if (!match) continue
    const pid = Number(match[1])
    let alive = false
    try {
      process.kill(pid, 0)
      alive = true
    } catch (error) {
      // EPERM means the process exists but is owned by another user.
      alive = error?.code === 'EPERM'
    }
    if (!alive) rmSync(path.join(vendorDir, entry.name), { recursive: true, force: true })
  }
}

cleanStaleWorkspaces()

const recovery = recoverBundleSwap(dest, backup)
if (recovery === 'restored') console.warn('[bundle-dsh] 已恢复上次中断交换前的可用 dsh 封装。')

/** 允许执行安装脚本的依赖（原生模块/编译步骤）——单一来源常量，见
 *  @dsh-chamber/dsh-runtime（design 18 §4：与运行期安装器编译产物同源）。 */

const upstreamPatchBlock = upstreamPatchedDependencies()
const runtimePatchBlock = runtimePatchedDependencies(upstreamPatchBlock)
const installed = path.join(dest, 'node_modules', '@deepseek-ai', 'dsh')
// 平台感知的幂等跳过：node_modules 内含平台原生二进制（node-pty/sharp/ripgrep），
// 跨平台复用会把错误平台的运行时打进包（如 win32 产物用于 macOS Swift 打包）。
// 裁剪规则版本同样进跳过键：只比版本/平台会把旧规则裁出的树当成已完成，
// 规则变更（例如 docs 运行时文档的保留面）就永远到不了安装包。
const platform = `${process.platform}-${process.arch}`
if (existsSync(installed) && !force) {
  const recorded = JSON.parse(readFileSync(path.join(dest, 'package.json'), 'utf8'))
  const recordedVersion = recorded.dependencies?.['@deepseek-ai/dsh']
  if (
    recorded.dsh?.platform === platform &&
    recorded.dsh?.pruneRevision === PRUNE_RULES_REVISION &&
    recordedVersion === VERSION
  ) {
    // 同版本同平台不足以跳过：普通 build 不重生成锁，补丁通道可能在版本不变的情况下变化，
    // 故跳过前逐字节比较现有 workspace 与本次会渲染出的内容（§17-C）。
    const staged = renderRuntimeWorkspace(renderAllowBuildsBlock(), runtimePatchBlock)
    let current
    try {
      current = readFileSync(path.join(dest, 'pnpm-workspace.yaml'), 'utf8')
    } catch {
      current = undefined
    }
    if (current === staged && hasCurrentRuntimePatchFiles(dest, runtimePatchBlock)) {
      // V1 gate first: an idempotent skip may never bypass the page-level runtime
      // client-plugin patch table (a red gate stays red on every rerun, including one
      // after the gate itself failed). Fails the bundle before the skip exit.
      await verifyRuntimePluginPatches(dest)
      console.log(
        `[bundle-dsh] 目标 ${dest} 已封装 @deepseek-ai/dsh@${recorded.dependencies?.['@deepseek-ai/dsh'] ?? '?'}（${platform}），patch 通道逐字节一致，跳过。`,
      )
      console.log(
        `[bundle-dsh] 使用 --force 重新拉取固定版本 @${VERSION}；升级须显式设置精确 DSH_CHAMBER_DSH_VERSION。`,
      )
      process.exit(0)
    }
    console.warn('[bundle-dsh] 现有封装的 patch 通道与当前渲染不一致（同版本补丁集/字节变化），重新封装。')
  }
  console.warn(
    `[bundle-dsh] 现有封装 ${recordedVersion ?? '未知版本'} / ${recorded.dsh?.platform ?? '未知平台'} / 裁剪规则 v${recorded.dsh?.pruneRevision ?? '未记录'} 与要求 ${VERSION} / ${platform} / v${PRUNE_RULES_REVISION} 不符，重新封装。`,
  )
}

mkdirSync(path.dirname(dest), { recursive: true })

const work = path.join(pkgDir, 'vendor', `.dsh-src-${process.pid}`)
rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })
// Synchronous exit cleanup covers normal failures and explicit process.exit().
// A hard kill is recovered by cleanStaleWorkspaces() on the next invocation.
// --refresh-lockfile keeps the materialized tree when the runtime-plugin gate fails: the
// manual --require -> --refresh -> --check --require regeneration needs its payload.
process.on('exit', () => {
  if (!preserveWorkOnExit) rmSync(work, { recursive: true, force: true })
})

writeFileSync(
  path.join(work, 'package.json'),
  `${JSON.stringify({ name: 'dsh-embedded-runtime', version: '0.0.0', private: true, dependencies: { '@deepseek-ai/dsh': VERSION } }, undefined, 2)}\n`,
)
// Stage the selected runtime patches and use the same block for installation.
writeFileSync(
  path.join(work, 'pnpm-workspace.yaml'),
  renderRuntimeWorkspace(renderAllowBuildsBlock(), runtimePatchBlock),
)
const stagedPatches = stageUpstreamPatches(work, runtimePatchBlock)
console.log(`[bundle-dsh] 上游 patch 通道：${stagedPatches} 个运行期补丁`)

/**
 * 解析 pnpm 命令：只复用 PATH 上精确匹配的版本；否则以同一精确版本的
 * npx 兜底（自动下载到 npx 缓存，不写入项目依赖）。
 */
function resolvePnpmCommand() {
  // 与下方 run() 同一平台感知启动形状：Windows 上 pnpm 是 pnpm.cmd，只有经
  // shell 才能从 PATH 解析（Node 拒绝直启 .cmd）；直启会让
  // PATH 上的精确版本被误判为"未检测到"，每次都走 npx 兜底。
  const launcher = bundlePnpmLaunch()
  const probe = spawnSync(launcher.command, ['--version'], {
    stdio: 'pipe',
    shell: launcher.shell,
  })
  if (probe.error) {
    console.log(`[bundle-dsh] 未检测到 pnpm，改用 npx --yes pnpm@${BUNDLE_PNPM_VERSION} 兜底（首次自动下载）。`)
    return ['npx', '--yes', `pnpm@${BUNDLE_PNPM_VERSION}`]
  }
  const raw = String(probe.stdout ?? '').trim()
  if (raw === BUNDLE_PNPM_VERSION) return ['pnpm']
  console.warn(`[bundle-dsh] 检测到 pnpm ${raw || '?'}（要求 ${BUNDLE_PNPM_VERSION}），改用精确版本 npx 兜底。`)
  return ['npx', '--yes', `pnpm@${BUNDLE_PNPM_VERSION}`]
}

/** 执行命令并在失败时退出；cwd 固定为 work。 */
function run(args, what) {
  console.log(`[bundle-dsh] ${what}`)
  const result = spawnSync(args[0], args.slice(1), {
    cwd: work,
    stdio: 'inherit',
    shell: bundlePnpmLaunch().shell,
  })
  if (result.error) {
    console.error(`[bundle-dsh] 无法执行 ${args[0]}：${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`[bundle-dsh] ${what} 失败（exit code ${result.status}），封装未完成`)
    process.exit(1)
  }
}

/**
 * 安装命令执行：捕获 stdout + stderr（转发的同时供分类——瞬时 `ERR_PNPM_EAGAIN`
 * 行可能落在任一流），瞬时失败（ZFS 建链，首次失败二次成功）有界重试一次，重试尝试
 * 强制 hardlink 导入（`npm_config_package_import_method=hardlink`）；其它失败立即
 * 退出，绝不重试。stdin 仍继承（pnpm 的交互/审批提示保持原语义）；两个输出管道各自
 * 转发，捕获上限显式放宽到 64 MiB（spawnSync 默认 1 MiB 会让大树安装的进度输出
 * 触发 ENOBUFS，反而把可重试失败变成硬失败）。
 */
function runPnpmInstall(args, what) {
  for (let attempt = 1; attempt <= BUNDLE_PNPM_INSTALL_ATTEMPTS; attempt += 1) {
    console.log(`[bundle-dsh] ${what}${attempt === 1 ? '' : `（第 ${attempt} 次尝试）`}`)
    const result = spawnSync(args[0], args.slice(1), {
      cwd: work,
      stdio: ['inherit', 'pipe', 'pipe'],
      shell: bundlePnpmLaunch().shell,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: pnpmInstallRetryEnv(attempt),
    })
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    if (result.error) {
      console.error(`[bundle-dsh] 无法执行 ${args[0]}：${result.error.message}`)
      process.exit(1)
    }
    if (result.status === 0) return
    if (
      attempt < BUNDLE_PNPM_INSTALL_ATTEMPTS &&
      isTransientPnpmEagain(mergePnpmInstallOutput(result.stdout, result.stderr))
    ) {
      console.warn('[bundle-dsh] pnpm 安装瞬时失败（ERR_PNPM_EAGAIN，ZFS 建链），用 hardlink 导入有界重试一次…')
      continue
    }
    console.error(`[bundle-dsh] ${what} 失败（exit code ${result.status}），封装未完成`)
    process.exit(1)
  }
}

/**
 * 封装运行期（含布局选择）：
 * - `--config.node-linker=hoisted`：以 pnpm 扁平布局安装（npm 式，无
 *   .pnpm store、无符号链接）。这是 Windows 安装体验的关键：isolated 布局
 *   的符号链接在打包时会被展开成实体副本，NSIS 安装器要逐文件解压
 *   92,070 个条目 / ~1.1GB（实测）；hoisted 布局只有 ~3.3 万真实文件、
 *   无重复展开，解压负担降为约 1/3（dsh 官方发行即 npm 全局安装，扁平布局
 *   是 dsh 已验证的运行形态；控制面冒烟对 hoisted 树实测通过）。
 * 裁剪实现见 @dsh-chamber/dsh-runtime prune-runtime（独立模块,可对任意目录
 * 直接验证）；
 * 安装后 `node bin.js --version` 冒烟检查兜底裁剪正确性。
 */
const sourceLockfile = path.join(dest, 'pnpm-lock.yaml')
if (!existsSync(sourceLockfile) && !refreshLockfile) {
  console.error(
    '[bundle-dsh] 缺少已提交的 runtime pnpm-lock.yaml；拒绝解析浮动传递依赖。升级时请显式使用 --refresh-lockfile。',
  )
  process.exit(1)
}
if (existsSync(sourceLockfile)) copyFileSync(sourceLockfile, path.join(work, 'pnpm-lock.yaml'))
const pnpmCommand = resolvePnpmCommand()
if (refreshLockfile) {
  runPnpmInstall(
    [...pnpmCommand, 'install', '--lockfile-only', '--no-frozen-lockfile'],
    `显式刷新 @deepseek-ai/dsh@${VERSION} runtime lockfile…`,
  )
}
{
  // 检查全部上游补丁。新进入运行时闭包的依赖缺少 patch_hash 时终止封装。
  const workLockfile = path.join(work, 'pnpm-lock.yaml')
  if (existsSync(workLockfile)) {
    assertPatchesApplied(readFileSync(workLockfile, 'utf8'), upstreamPatchBlock, 'runtime lock')
  }
}
runPnpmInstall(
  [...pnpmCommand, 'install', '--frozen-lockfile', '--config.node-linker=hoisted'],
  `按冻结 lockfile 安装 @deepseek-ai/dsh@${VERSION}（hoisted 布局）…`,
)
// 详情页在运行期读取 bundle 的 locale meta.detail 文档（docs/ 下，prune 规则保留）：
// 先记录安装树里实际存在的声明目标，裁剪后逐个核对——规则若漂移（上游把文档移出
// docs/），这里失败而不是让封装出的应用显示「插件声明的详细介绍文件无效」。
const declaredDetailFiles = collectDeclaredDetailFiles(work)
// 技能面 Markdown（skills/、references/ 下）同样是运行期内容：上游 provider 以包内相对路径读取，
// prune 的保留面见 prune-runtime；这里同样先记录后核对——规则漂移（技能面被重新列入
// 删除面）时封装失败，而不是让装好的应用在第一个技能装载时 ENOENT。
const runtimeSkillFiles = collectRuntimeSkillFiles(work)
// 技能面为空 = 上游把技能面移出 skills/、references/ 或收集器失效：封装失败，
// 而不是让「核对删掉了谁」在空集合上静默通过（pre-prune 即可判定，无需先裁剪）。
const emptySkillFace = judgeRuntimeMarkdownRetention(runtimeSkillFiles)
if (!emptySkillFace.ok && emptySkillFace.kind === 'empty') {
  console.error(
    '[bundle-dsh] 安装树里没有任何 skills/ 或 references/ 下的 Markdown：上游把技能面移出这两个目录或保留面失效，封装未完成（复核 design 18 §3.7 后调整保留面）。',
  )
  process.exit(1)
}
const pruned = pruneRuntimeArtifacts(work)
const removedDetailFiles = declaredDetailFiles.filter(file => !existsSync(file))
if (removedDetailFiles.length > 0) {
  console.error(
    `[bundle-dsh] 裁剪删除了 ${removedDetailFiles.length} 个 locale meta.detail 声明的运行时文档，封装未完成：`,
  )
  for (const file of removedDetailFiles.slice(0, 5)) console.error(`  ${path.relative(work, file)}`)
  process.exit(1)
}
const skillRetention = judgeRuntimeMarkdownRetention(runtimeSkillFiles)
if (!skillRetention.ok) {
  console.error(
    `[bundle-dsh] 裁剪删除了 ${skillRetention.missing.length} 个运行期技能面 Markdown（skills/、references/ 下），封装未完成：`,
  )
  for (const file of skillRetention.missing.slice(0, 5)) console.error(`  ${path.relative(work, file)}`)
  process.exit(1)
}
console.log(
  `[bundle-dsh] 清理运行期不需要内容：${pruned.removedFiles} 个文件（含 ${pruned.removedDirs} 个整目录）+ node-pty/mistralai/openai 构建产物；保留 ${declaredDetailFiles.length} 个 bundle 详情文档与 ${runtimeSkillFiles.length} 个 skills/references 下 Markdown`,
)

const binPath = path.join(work, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
if (!existsSync(binPath)) {
  console.error('[bundle-dsh] 安装异常：node_modules/@deepseek-ai/dsh/lib/bin.js 不存在')
  process.exit(1)
}

const smoke = spawnSync('node', [binPath, '--version'], {
  cwd: work,
  stdio: 'inherit',
  shell: process.platform === 'win32',
})
if (smoke.status !== 0) {
  console.error(`[bundle-dsh] 冒烟检查失败（exit code ${smoke.status}），封装未完成`)
  process.exit(1)
}

// 记录实际解析到的精确版本 + 封装平台 + 裁剪规则版本，供可复现重建、排查与幂等跳过。
const resolvedVersion = JSON.parse(
  readFileSync(path.join(work, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'),
).version
if (resolvedVersion !== VERSION) {
  console.error(`[bundle-dsh] 解析版本不匹配：要求 ${VERSION}，实际 ${resolvedVersion}`)
  process.exit(1)
}
const manifest = JSON.parse(readFileSync(path.join(work, 'package.json'), 'utf8'))
manifest.dependencies = { '@deepseek-ai/dsh': resolvedVersion }
manifest.dsh = { platform, pruneRevision: PRUNE_RULES_REVISION }
writeFileSync(path.join(work, 'package.json'), `${JSON.stringify(manifest, undefined, 2)}\n`)

// Gate the fully materialized work tree BEFORE swapping it into `dest`: a red gate
// must leave the previous runtime and its backup untouched, not commit and then fail.
await verifyRuntimePluginPatches(work)
commitBundleSwap(work, dest, backup)

/**
 * The page-level client-plugin patch table is the single source of the registered
 * runtime-patch package ids. It has zero imports, so Node's type stripping loads it
 * directly (the same module the gate itself imports).
 * @returns {Promise<readonly { packageId: string }[]>} registered patch entries.
 */
async function runtimePluginPatchPackages() {
  const table = path.join(pkgDir, '..', 'renderer', 'src', 'client-plugin-patches.ts')
  return (await import(pathToFileURL(table).href)).CLIENT_PLUGIN_PATCHES
}

/**
 * Verify one materialized runtime against the page-level client-plugin patch table.
 * `--require` makes every registered payload mandatory, so a bundle cannot ship while
 * a runtime patch anchor is missing, duplicated or shape-drifted (design 09 §4: the
 * gate is the packaging-closure proof, never a remembered checklist step). A runtime
 * that carries NONE of the registered payloads is fail-closed (the pin dropped/renamed
 * them); a partial payload is left to `--require`. Read-only.
 * @param vendorRoot - materialized runtime root (its `node_modules` holds the payloads).
 */
async function verifyRuntimePluginPatches(vendorRoot) {
  const patches = await runtimePluginPatchPackages()
  const missing = missingRuntimePatchPayloads(patches, vendorRoot)
  if (patches.length > 0 && missing.length === patches.length) {
    // A fully materialized runtime carrying NONE of the registered payloads means the pin
    // dropped/renamed them or the install tree is incomplete: a loud skip would ship an
    // unpatched runtime, so this is fail-closed (design 09 §4 packaging closure).
    console.error(
      '[bundle-dsh] 运行期插件补丁锚点门：注册补丁的 payload 全部缺失（' +
        missing.map(patch => patch.packageId).join(', ') +
        '）：上游删包/改名或安装树不完整，封装未完成',
    )
    process.exit(1)
  }
  const repoRoot = path.resolve(pkgDir, '..', '..')
  const gate = path.join(repoRoot, RUNTIME_PATCH_GATE_FILE)
  console.log('[bundle-dsh] 运行期插件补丁锚点门：verify-runtime-plugin-patches --check --require（清单保鲜 + 真实锚）')
  const result = spawnSync('node', [gate, ...runtimePatchGateArgs(vendorRoot)], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (result.error) {
    console.error(`[bundle-dsh] 无法执行运行期插件补丁门：${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    // D2: the bundler never writes tracked evidence itself. The plan records the retention
    // BEFORE anything is printed, so the exit cleanup keeps the payload root alive for the
    // manual regeneration; the next bundle run cleans the stale work tree.
    const plan = runtimePatchGateFailurePlan({ refreshLockfile, gatePath: gate, vendorRoot })
    preserveWorkOnExit = plan.preserveWorkOnExit
    if (plan.preserveWorkOnExit) {
      console.error(
        `[bundle-dsh] 运行期插件补丁门失败（exit code ${result.status}）：pin 升级需要重生成清单；已保留 payload 根 ${vendorRoot}（work 树会在下一次 bundle:dsh 启动时清理）`,
      )
      console.error('[bundle-dsh] 人工按顺序重跑（写出的清单与 pin 更新同一提交）：')
      for (const step of plan.steps) console.error('[bundle-dsh]   node ' + step.join(' '))
      console.error('[bundle-dsh] 封装未完成：旧 dest/backup 保持不变；清单刷新通过后重新运行 bundle:dsh。')
      process.exit(1)
    }
    console.error(
      `[bundle-dsh] 运行期插件补丁门失败（exit code ${result.status}）：补丁锚点缺失/重复/形态漂移，封装未完成`,
    )
    process.exit(1)
  }
}

console.log(`[bundle-dsh] 封装完成：@deepseek-ai/dsh@${resolvedVersion} -> ${dest}`)
