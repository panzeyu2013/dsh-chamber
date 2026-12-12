#!/usr/bin/env node
/**
 * release-preflight.mjs — 发布前机械门禁。
 *
 * 本脚本把发布前的机械检查一次性本地化，任何一项失败即阻断发布。
 *
 * 用法：
 *   node scripts/release/preflight/release-preflight.mjs <version> [--fork-version <v>]
 *       默认 fork 副本基线从 vendor 树的 @deepseek-ai/dsh 包版本派生（见 fork-version.mjs）；
 *       --fork-version 可覆盖。
 *   node scripts/release/preflight/release-preflight.mjs --actions-only   # CI 模式：只验
 *       证 .github/workflows/*.yml 的 action SHA（网络解析），其余跳过。
 *   node scripts/release/preflight/release-preflight.mjs <version> --versions-only
 *       # release.yml 早期门：动态核对根、全部 packages 与 dsh 常量。
 *   node scripts/release/preflight/release-preflight.mjs --help   # 打印用法与可用旗标（exit 0）。
 *   逃生舱：--offline 跳过网络 SHA 解析；--skip-install 跳过
 *       pnpm install --frozen-lockfile（耗时步骤，网络受限/无 store 时）。
 *       两者都会打印 SKIP 提示——发布前建议完整跑一遍。
 *
 * 依赖：仅 node 内置模块 + git/pnpm 二进制；网络仅用于 SHA 解析
 * （api.github.com，HEAD 200 = 存在）。GITHUB_TOKEN 环境变量可提升限流
 * （未认证 60 次/时/IP，本脚本按唯一 SHA 去重，单次运行 ≤ 十几次请求）。
 *
 * 约定：本脚本 = release-checklist.md §1.5 的机械预检（承接清单 §0/§1/§2 的
 * 机械项）；§3 完整单测不在此执行（见文末 NOTICE——必须在**精确 release
 * 提交**上重跑，参见 docs/checklists/release/release-checklist.md §3）；
 * §4–§6 的构建 / 打包 / 签名 / 发布态验证另有步骤，不在此本地化。
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseReleaseVersion } from './release-semver.mjs'
import { deriveForkVersion } from './fork-version.mjs'
import { batteryPlan } from '../../gates/registry/gate-registry.mjs'
import { isCliEntry } from '../../lib/cli.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
// ---------------------------------------------------------------------------
// 命令行
// ---------------------------------------------------------------------------

const args = process.argv.slice(2)
const flags = {
  actionsOnly: false,
  versionsOnly: false,
  offline: false,
  skipInstall: false,
  allowFixme: false,
  help: false,
  forkVersion: undefined,
}
const positional = []
for (let i = 0; i < args.length; i++) {
  const arg = args[i]
  if (arg === '--actions-only') flags.actionsOnly = true
  else if (arg === '--versions-only') flags.versionsOnly = true
  else if (arg === '--offline') flags.offline = true
  else if (arg === '--skip-install') flags.skipInstall = true
  else if (arg === '--allow-fixme') flags.allowFixme = true
  else if (arg === '--help') flags.help = true
  else if (arg === '--fork-version') {
    const next = args[i + 1]
    if (next === undefined || next.startsWith('--')) {
      console.error('✗ --fork-version requires a value')
      process.exit(2)
    }
    flags.forkVersion = next
    i += 1
  } else positional.push(arg)
}

const VERSION = positional[0]
// Source baseline: the pinned vendor tree's @deepseek-ai/dsh package (fallback: the
// committed runtime lock when the submodule is absent). --fork-version stops overriding
// being a silent allowlist for a stale baseline: it is an explicit operator choice.
const DERIVED_FORK_VERSION = flags.forkVersion === undefined ? deriveForkVersion(REPO_ROOT) : null
const FORK_VERSION = flags.forkVersion ?? DERIVED_FORK_VERSION?.version

/** `--help` 的用法文本：入口与可用旗标；检查项与既有约定见文件头注释。 */
function printUsage() {
  console.log(`用法：
  node scripts/release/preflight/release-preflight.mjs <version> [--fork-version <v>] [--offline] [--skip-install] [--allow-fixme]
  node scripts/release/preflight/release-preflight.mjs <version> --versions-only
  node scripts/release/preflight/release-preflight.mjs --actions-only

旗标：
  --fork-version <v>  覆盖 fork 副本基线（默认 ${FORK_VERSION ?? '从 vendor 树 @deepseek-ai/dsh 派生（缺失时须显式给值）'}）
  --versions-only     只核对版本一致性（release.yml 早期门）
  --actions-only      只校验 .github/workflows/*.yml 的 action SHA（网络）
  --offline           跳过 action SHA 网络解析
  --skip-install      跳过 pnpm install --frozen-lockfile
  --allow-fixme       放行 open FIXME 标记（= 显式记录的发布决定）
  --help              打印本用法并 exit 0`)
}

// ---------------------------------------------------------------------------
// 检查器（fail-fast：任一失败即退出 1，消息指明修复方向）
// ---------------------------------------------------------------------------

function check(name) {
  return { name, passed: false }
}
function fail(c, message) {
  console.error(`✗ ${c.name}: ${message}`)
  process.exit(1)
}
function ok(c, detail) {
  c.passed = true
  console.log(`✓ ${c.name}${detail ? ` — ${detail}` : ''}`)
}
function readJson(relPath) {
  return JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8'))
}

/** (a) 版本统一：根 + 全部非 fork 包 = 目标版本；@deepseek-ai/* fork 副本 =
 *  FORK_VERSION；install-gateway.sh 的 DSH_CHAMBER_DSH_VERSION 与 release.yml
 *  env 一致（清单 §1 第三条）。数据驱动，新增包自动纳入。 */
function checkVersionUniformity() {
  const c = check('version uniformity (root + packages + installer dsh constant)')
  const mismatches = []
  const root = readJson('package.json')
  if (root.version !== VERSION) mismatches.push(`package.json=${root.version}`)

  let packageCount = 0
  for (const entry of readdirSync(join(REPO_ROOT, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    packageCount += 1
    const rel = join('packages', entry.name, 'package.json')
    let pkg
    try {
      pkg = readJson(rel)
    } catch {
      continue
    }
    const isFork = pkg.name?.startsWith('@deepseek-ai/')
    const expected = isFork ? FORK_VERSION : VERSION
    if (pkg.version !== expected) {
      mismatches.push(`${rel}=${pkg.version} (${isFork ? `fork, expected ${FORK_VERSION}` : `expected ${VERSION}`})`)
    }
  }

  const installer = readFileSync(join(REPO_ROOT, 'scripts/install-gateway.sh'), 'utf8')
  const scriptMatch = /DSH_CHAMBER_DSH_VERSION="\$\{DSH_CHAMBER_DSH_VERSION:-([^}]+)\}"/.exec(installer)
  const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')
  const envMatch = /env:\s*\n\s*DSH_CHAMBER_DSH_VERSION:\s*([^\s]+)/.exec(workflow)
  let pkgMatch = null
  try {
    const gatewayPkg = readJson(join('packages', 'gateway', 'package.json'))
    const anchor = gatewayPkg?.dshAnchorVersion
    if (
      typeof anchor === 'string' &&
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?(\+[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$/.test(
        anchor,
      )
    ) {
      pkgMatch = anchor
    }
  } catch {
    /* missing gateway manifest → mismatch below */
  }
  const scriptVer = scriptMatch?.[1]
  const envVer = envMatch?.[1]
  if (scriptVer === undefined || envVer === undefined || pkgMatch === null) {
    mismatches.push(
      'DSH_CHAMBER_DSH_VERSION 常量在 install-gateway.sh / release.yml / packages/gateway/package.json(dshAnchorVersion) 中缺失或格式不符',
    )
  } else if (scriptVer !== envVer || pkgMatch !== scriptVer) {
    mismatches.push(
      `dsh 锚基线不一致: install-gateway.sh=${scriptVer} release.yml env=${envVer} gateway pkg dshAnchorVersion=${pkgMatch}`,
    )
  }

  if (mismatches.length > 0) fail(c, mismatches.join('; '))
  ok(
    c,
    `${VERSION} across root+${packageCount} packages; fork copies @ ${FORK_VERSION}; installer/release.yml/gateway pkg dsh anchor constant in sync`,
  )
}

/**
 * (a2) 双线一致性硬门禁：源码线（harness pin / fork 副本
 * 基线 = FORK_VERSION）与运行时线（打包进桌面的 @deepseek-ai/dsh，从
 * packages/desktop/vendor/dsh/pnpm-lock.yaml 读取）必须同代。升级上游源码
 * 后若 npm 尚未发布对应 @deepseek-ai/dsh，运行时线滞后 —— 源码线的探针/wire
 * 是斜杠面，旧 host 不提供斜杠方法：本地实例 spawn 探针必败、
 * 远端连接判「非 dsh」、gateway features 全灭。本检查把该互斥窗口变成发布
 * 硬失败：先发布 @deepseek-ai/dsh@<FORK_VERSION>，再 `bundle:dsh -- --force
 * --refresh-lockfile` 与 release.yml env / install-gateway.sh 同步后，门禁放行。
 */
function checkRuntimeSourceLine() {
  const c = check('runtime dsh line matches the fork/source baseline (dual-line consistency)')
  const runtimeLock = readFileSync(join(REPO_ROOT, 'packages', 'desktop', 'vendor', 'dsh', 'pnpm-lock.yaml'), 'utf8')
  const match = /@deepseek-ai\/dsh@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(runtimeLock)
  if (match === null) {
    fail(
      c,
      'packages/desktop/vendor/dsh/pnpm-lock.yaml carries no @deepseek-ai/dsh version (bundle:dsh --refresh-lockfile first)',
    )
  }
  if (match[1] !== FORK_VERSION) {
    fail(
      c,
      `runtime dsh=${match[1]} != fork/source baseline=${FORK_VERSION} — 双线互斥窗口：` +
        `源码线已是 ${FORK_VERSION} wire，旧 host 不提供斜杠方法（本地 spawn 探针必败/远端判非 dsh/gateway features 全灭）。` +
        `先 npm publish @deepseek-ai/dsh@${FORK_VERSION}，再 bundle:dsh -- --force --refresh-lockfile + release.yml env + install-gateway.sh 同步`,
    )
  }
  // FORK_VERSION is derived from the vendor @deepseek-ai/dsh package (or an explicit
  // --fork-version override); bind it to the SOURCE pin so that override and the anchor
  // copies (release.yml env, install-gateway.sh default) cannot drift together away from
  // the checked-out upstream. Skip when the submodule is not materialised (the pin itself
  // is asserted by verify-upstream-touchpoints C5; the runtime-lock fallback keeps the
  // create-release job runnable).
  const vendorPkg = join(REPO_ROOT, 'vendor', 'harness-checkout', 'package.json')
  if (existsSync(vendorPkg)) {
    const pinned = JSON.parse(readFileSync(vendorPkg, 'utf8')).version
    if (pinned !== FORK_VERSION) {
      fail(
        c,
        `vendor pin version=${pinned} != fork/source baseline=${FORK_VERSION} — FORK_VERSION 必须随源码线 pin 移动（harness.commit 的 tag 版本）`,
      )
    }
  } else {
    // Say it out loud: a green line must not be read as "the pin was compared".
    // The release job checks out without submodules, so this binding only runs where the
    // vendor tree exists; the pin itself stays covered by verify-upstream-touchpoints C5/C10.
    console.log(
      'SKIP vendor pin binding — vendor/harness-checkout absent (C5/C10 still bind the pin; ' +
        'run the full preflight on a materialised vendor tree to compare version↔FORK_VERSION)',
    )
  }
  ok(c, `runtime dsh ${match[1]} == source baseline ${FORK_VERSION}`)
}

/** (a3) pin 对齐：source / payload / pnpm / runtime 坐标 ↔ 上游 pin 树（vendor 缺失时 SKIP）。 */
function checkPinAlignment() {
  const c = check('pin alignment (payload/pnpm/runtime ↔ upstream pin)')
  const script = join(REPO_ROOT, 'scripts/release/preflight/verify-pin-alignment.mjs')
  if (!existsSync(join(REPO_ROOT, 'vendor/harness-checkout/scripts/primary-runtime/lock.json'))) {
    console.log(`SKIP ${c.name} — vendor/harness-checkout absent（初始化 submodule 后再跑）`)
    return
  }
  const result = spawnSync(process.execPath, [script], { cwd: REPO_ROOT, encoding: 'utf8' })
  if (result.status !== 0) {
    fail(c, `verify-pin-alignment exited ${result.status}\n${result.stdout ?? ''}${result.stderr ?? ''}`)
    return
  }
  ok(c, 'payload/pnpm/runtime pins aligned')
}

/** (b) changelog：两份 CHANGELOG 均有 `## [<version>]` 节（release.yml 提取
 *  发布正文，缺失即失败），且中英条目数相等、非空。 */
function checkChangelog() {
  const c = check(`changelog sections [${VERSION}] in CHANGELOG.md + docs/CHANGELOG.en-US.md`)
  const files = ['CHANGELOG.md', 'docs/CHANGELOG.en-US.md']
  const counts = {}
  for (const rel of files) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    const lines = text.split('\n')
    const start = lines.findIndex(l => l.startsWith(`## [${VERSION}]`))
    if (start === -1)
      fail(c, `${rel}: no section for [${VERSION}] (release.yml would fail extracting the release body)`)
    let count = 0
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i].startsWith('## [')) break
      if (/^- /.test(lines[i])) count += 1
    }
    counts[rel] = count
  }
  if (counts['CHANGELOG.md'] === 0) fail(c, 'CHANGELOG.md section is empty')
  if (counts['docs/CHANGELOG.en-US.md'] !== counts['CHANGELOG.md']) {
    fail(
      c,
      `zh/en entry counts differ: CHANGELOG.md=${counts['CHANGELOG.md']}, docs/CHANGELOG.en-US.md=${counts['docs/CHANGELOG.en-US.md']}`,
    )
  }
  ok(c, `zh ${counts['CHANGELOG.md']} entries = en ${counts['docs/CHANGELOG.en-US.md']} entries`)
}

/** (c) i18n：spawn verify-i18n.mjs（无 --write），全部 pair consistent。 */
function checkI18n() {
  const c = check('verify:i18n (documentation pairs consistent)')
  const result = spawnSync(process.execPath, ['scripts/gates/checks/verify-i18n.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    fail(c, `verify-i18n failed (exit ${result.status})\n${(result.stderr || result.stdout || '').trim()}`)
  }
  const consistent = (result.stdout || '').split('\n').filter(l => /consistent/.test(l)).length
  ok(c, `${consistent} pairs consistent`)
}

/** (d) action SHA：.github/workflows/*.yml 每个 uses: 必须 pin 到完整 40 位
 *  SHA；随后对唯一 SHA 发 api.github.com HEAD（200 = 存在；422/404 = 幻影
 *  SHA）。 */
export function parseActionPins(workflowText) {
  const pins = []
  // `uses:` 在 YAML 步骤里两种形态都存在：`- uses: owner/repo@sha` 与
  // `id: x` / `name: x` 步骤下的裸 `uses: owner/repo@sha` 键。
  const re = /^\s*(?:-\s*)?uses:\s*([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)@([^\s#]+)/gm
  let m
  while ((m = re.exec(workflowText)) !== null) pins.push({ owner: m[1], repo: m[2], ref: m[3] })
  return pins
}

export function actionPinsFromWorkflowDir(repoRoot = REPO_ROOT) {
  const pins = []
  for (const file of readdirSync(join(repoRoot, '.github/workflows')).filter(f => f.endsWith('.yml'))) {
    const text = readFileSync(join(repoRoot, '.github/workflows', file), 'utf8')
    for (const pin of parseActionPins(text)) pins.push({ ...pin, file })
  }
  return pins
}

export async function verifyActionShas(pins, { token } = {}) {
  const seen = new Map()
  for (const pin of pins) {
    const key = `${pin.owner}/${pin.repo}@${pin.ref}`
    if (!seen.has(key)) seen.set(key, [])
    seen.get(key).push(pin)
  }
  const results = []
  for (const [key, occurrences] of seen) {
    const slash = key.indexOf('/')
    const at = key.indexOf('@')
    const owner = key.slice(0, slash)
    const repo = key.slice(slash + 1, at)
    const sha = key.slice(at + 1)
    const headers = {
      'User-Agent': 'dsh-chamber-release-preflight',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (token) headers.Authorization = `Bearer ${token}`
    let response
    try {
      response = await fetch(`https://api.github.com/repos/${owner}/${repo}/commits/${sha}`, {
        method: 'HEAD',
        headers,
      })
      if (response.status === 405) {
        // HEAD 不被端点支持时退回 GET（仅读取状态码，丢弃 body）。
        response = await fetch(`https://api.github.com/repos/${owner}/${repo}/commits/${sha}`, {
          method: 'GET',
          headers,
        })
        await response.arrayBuffer().catch(() => {})
      }
    } catch (error) {
      results.push({ owner, repo, sha, ok: false, status: 'network-error', message: error.message, occurrences })
      continue
    }
    if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
      results.push({
        owner,
        repo,
        sha,
        ok: false,
        status: 403,
        message: 'GitHub API rate limit exhausted — set GITHUB_TOKEN or wait (60 req/hr unauthenticated per IP)',
        occurrences,
      })
      continue
    }
    const status = response.status
    results.push({
      owner,
      repo,
      sha,
      ok: status === 200,
      status,
      message:
        status === 200
          ? undefined
          : status === 422 || status === 404
            ? 'no such commit — phantom/typo SHA (check the "# vX.Y.Z" comment)'
            : `unexpected status ${status}`,
      occurrences,
    })
  }
  return results
}

/** 语法 + 网络解析合一（await 后 fail-fast）。 */
async function checkActionShas(pins = actionPinsFromWorkflowDir()) {
  const c = check('action SHA pins resolve upstream (network)')
  const unpinned = pins.filter(p => !/^[0-9a-f]{40}$/i.test(p.ref))
  if (unpinned.length > 0) {
    fail(
      c,
      `unpinned action refs (must be full 40-hex commit SHAs): ${unpinned.map(p => `${p.owner}/${p.repo}@${p.ref} (${p.file})`).join(', ')}`,
    )
  }
  const results = await verifyActionShas(pins, { token: process.env.GITHUB_TOKEN })
  const bad = results.filter(r => !r.ok)
  if (bad.length > 0) {
    for (const b of bad) {
      console.error(
        `✗ ${b.owner}/${b.repo}@${b.sha} (${b.occurrences.map(o => o.file).join(', ')}): ${b.message ?? `status ${b.status}`}`,
      )
    }
    fail(c, `${bad.length} of ${results.length} unique action SHA(s) do not resolve`)
  }
  ok(c, `${pins.length} pins / ${results.length} unique SHAs resolve to real commits`)
}

// ---------------------------------------------------------------------------
// 工作区 / 仓库级检查
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'vendor',
  'dist',
  'release',
  '.cache',
  '.dev-user-data',
  '.pnpm-store',
  '.turbo',
])

/** (e) 冲突标记：packages/ docs/ scripts/ 中行首 `<<<<<<< ` / `>>>>>>> `
 *  （真实 merge 冲突签名；行内文本如清单里的字面模式不算）。跳过二进制与
 *  生成/依赖目录。 */
function checkConflictMarkers() {
  const c = check('no merge-conflict markers in packages/ docs/ scripts/')
  const hits = []
  const TEXT_EXT = new Set([
    '.ts',
    '.cts',
    '.mts',
    '.tsx',
    '.js',
    '.mjs',
    '.cjs',
    '.json',
    '.md',
    '.sh',
    '.yml',
    '.yaml',
    '.css',
    '.html',
    '.vue',
  ])
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && TEXT_EXT.has(entry.name.slice(entry.name.lastIndexOf('.')))) {
        const buf = readFileSync(full)
        if (buf.includes(0)) continue // binary
        const text = buf.toString('utf8')
        if (/^(<<<<<<< |>>>>>>> )/m.test(text)) hits.push(relative(REPO_ROOT, full))
      }
    }
  }
  walk(join(REPO_ROOT, 'packages'))
  walk(join(REPO_ROOT, 'docs'))
  walk(join(REPO_ROOT, 'scripts'))
  if (hits.length > 0) fail(c, hits.join(', '))
  ok(c, 'clean')
}

/** (g) 发布阻塞标记：`FIXME` 表示"应当阻塞发布"，因此发布前必须为零——
 *  除非调用者用 `--allow-fixme` 显式放行（AGENTS.md「Release-blocking
 *  markers」把放行定义为一个被记录的决定，而不是疏漏）。`TODO`/`XXX` 只是
 *  待办分级，不进门禁；扫描面与冲突标记一致（packages/ scripts/）。 */
function checkFixmeMarkers() {
  const c = check('no release-blocking FIXME markers in packages/ scripts/')
  const hits = []
  const TEXT_EXT = new Set(['.ts', '.cts', '.mts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.sh', '.yml', '.yaml'])
  // This checker names the marker it looks for, so it would always find itself.
  const selfPath = fileURLToPath(import.meta.url)
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && full !== selfPath && TEXT_EXT.has(entry.name.slice(entry.name.lastIndexOf('.')))) {
        const buf = readFileSync(full)
        if (buf.includes(0)) continue // binary
        const text = buf.toString('utf8')
        for (const [index, line] of text.split('\n').entries()) {
          if (line.includes('FIXME')) hits.push(`${relative(REPO_ROOT, full)}:${index + 1}`)
        }
      }
    }
  }
  walk(join(REPO_ROOT, 'packages'))
  walk(join(REPO_ROOT, 'scripts'))
  if (hits.length === 0) {
    ok(c, 'none')
    return
  }
  if (flags.allowFixme) {
    console.log(
      `⚠ ${c.name} — ALLOWED by --allow-fixme: ${hits.length} marker(s) (${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ', …' : ''})`,
    )
    return
  }
  fail(
    c,
    `${hits.length} FIXME marker(s) must be resolved before a release: ${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ', …' : ''} — fix them, or re-run with --allow-fixme to record the decision`,
  )
}

/** (f) git 工作区健康：无已修改/未跟踪，stash 为空。 */
function checkGitStatus() {
  const c = check('git status clean + no untracked + empty stash')
  // porcelain v1 每行是 `XY PATH`（X/Y 各 1 字符含空格占位 + 1 空格分隔）。
  // 不能先 trim 整行再 slice(3)：前导空格被吃掉后路径会错位（如
  // ` M vendor/...` 会切出 'endor/...'）。
  const porcelain = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  const dirty = porcelain.filter(l => {
    const path = l.slice(3).trim()
    // vendor/harness-checkout 是 git submodule：其内部未跟踪内容（ensure
    // 建的 node_modules 解析 shim）是预期产物、不影响 gitlink。只有
    // gitlink（index）与 submodule HEAD 不一致（漂移/未物化）才算 dirty。
    if (path === 'vendor/harness-checkout') {
      try {
        const gitlink = execFileSync('git', ['rev-parse', ':vendor/harness-checkout'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        }).trim()
        const head = execFileSync('git', ['-C', 'vendor/harness-checkout', 'rev-parse', 'HEAD'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        }).trim()
        return gitlink !== head
      } catch {
        return true // 判定失败时保守视为 dirty
      }
    }
    return true
  })
  if (dirty.length > 0) fail(c, `uncommitted/untracked changes:\n${dirty.map(l => `    ${l}`).join('\n')}`)
  const stash = execFileSync('git', ['stash', 'list'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  if (stash.length > 0) fail(c, `non-empty git stash:\n${stash}`)
  ok(c, 'working tree clean')
}

/** (g) 锁文件一致：pnpm install --frozen-lockfile（清单 §4；含 vendor importer
 *  记录——pnpm 11 重新生成锁文件会裁剪它们，frozen 校验即捕获）。 */
function checkFrozenInstall() {
  const c = check('pnpm install --frozen-lockfile')
  if (flags.skipInstall) {
    console.log(`SKIP ${c.name} — --skip-install given (run it before push!)`)
    return
  }
  const result = spawnSync('pnpm', ['install', '--frozen-lockfile'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    timeout: 15 * 60 * 1000,
  })
  if (result.status !== 0) {
    fail(c, `pnpm install --frozen-lockfile exited ${result.status}${result.error ? ` (${result.error.message})` : ''}`)
  }
  ok(c, 'lockfile in sync')
}

/** (h) 发布工作流策略测试：test:release-workflow（静态策略；CI 同步跑）。 */
function checkReleaseWorkflow() {
  const c = check('pnpm run test:release-workflow')
  const result = spawnSync('pnpm', ['run', 'test:release-workflow'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    timeout: 5 * 60 * 1000,
  })
  if (result.status !== 0) {
    fail(c, `test:release-workflow exited ${result.status}${result.error ? ` (${result.error.message})` : ''}`)
  }
  ok(c, 'release workflow policy holds')
}

/** (i) vendor 补丁准入：reason 含 `ADMISSION PENDING` 的构建期补丁不得随发布构建
 *  （design 09 §3.6）。分支构建是 advisory，这里强制 release 档：任何 pending 条目 exit 1。 */
function checkVendorAdmission() {
  const c = check('vendor patch admission (DSH_CHAMBER_RELEASE=1)')
  const result = spawnSync(process.execPath, ['scripts/gates/checks/verify-vendor-admission.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, DSH_CHAMBER_RELEASE: '1' },
    timeout: 60 * 1000,
  })
  if (result.error) fail(c, `verify-vendor-admission could not run: ${result.error.message}`)
  if (result.status !== 0) {
    fail(
      c,
      `verify-vendor-admission failed (exit ${result.status}) — an ADMISSION PENDING patch may not ride a release build` +
        `\n${(result.stderr || result.stdout || '').trim()}`,
    )
  }
  ok(c, 'no ADMISSION PENDING vendor patch in the table')
}

/**
 * (j) NOTICE：完整单测必须在**精确 release 提交**上重跑——在上一轮提交跑绿不等于本提交绿。
 * 命令清单不手写：从 gate-surfaces.json 派生（batteryPlan，gate-registry.mjs），
 * 新增/移除 unit test 或 typecheck 门自动进出该清单（锁在 gate-registry.test.mjs）。
 */
function printFullBatteryNotice() {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  const plan = batteryPlan(readJson('scripts/gates/registry/gate-surfaces.json'))
  const lines = commands => commands.map(command => '  pnpm run ' + command).join('\n')
  console.log(
    '\n────────────────────────────────────────────────────────────────' +
      '\n⚠ NOTICE — run the FULL unit battery (§3 of release-checklist.md)' +
      '\n  on the EXACT release commit (current HEAD: ' +
      head +
      '), not on a\n  commit where it merely ran green earlier (a late change can invalidate\n  an early battery run; CI is the last resort, not the first proof).' +
      '\n\n' +
      lines(plan.unitTests) +
      '\n' +
      lines(plan.typechecks) +
      '\n────────────────────────────────────────────────────────────────',
  )
}

// ---------------------------------------------------------------------------
// 入口（ESM 顶层 await；网络检查必须真正等完再进入下一项）。仅当本文件作为
// 主入口运行时执行 CLI——作为模块被 import（如 release-workflow-policy.test.mjs
// 的 CI SHA 校验）时只导出函数，不触发任何检查。
// ---------------------------------------------------------------------------

const IS_MAIN = isCliEntry(import.meta.url)

/** Fail before any check when the source baseline cannot be derived (no vendor tree and no --fork-version). */
function requireForkVersion() {
  if (FORK_VERSION !== undefined) return
  console.error(
    '✗ cannot derive the fork/source baseline: materialise vendor/harness-checkout (git submodule) or pass --fork-version <v>',
  )
  process.exit(2)
}

async function runPreflight() {
  console.log(`release preflight for ${VERSION} (fork baseline ${FORK_VERSION}) — ${new Date().toISOString()}\n`)
  try {
    parseReleaseVersion(VERSION) // 复用 release.yml 的 stable | canonical beta.N 门
  } catch (error) {
    console.error(`✗ version: ${error.message}`)
    process.exit(1)
  }
  const ran = []
  checkVersionUniformity()
  ran.push('version uniformity')
  checkRuntimeSourceLine()
  ran.push('dual-line consistency')
  checkPinAlignment()
  ran.push('pin alignment')
  checkChangelog()
  ran.push('changelog')
  checkI18n()
  ran.push('i18n')
  if (flags.offline) {
    console.log('SKIP action SHA pin resolution — --offline given (run online before release!)')
  } else {
    await checkActionShas()
  }
  ran.push('action SHAs')
  checkConflictMarkers()
  ran.push('conflict markers')
  checkFixmeMarkers()
  ran.push('release-blocking markers')
  checkGitStatus()
  ran.push('git status')
  checkFrozenInstall()
  ran.push('frozen install')
  checkReleaseWorkflow()
  ran.push('release workflow')
  checkVendorAdmission()
  ran.push('vendor patch admission')
  printFullBatteryNotice()
  console.log(
    `\n✓ release preflight passed: ${ran.join(' → ')}. Gate open for the §3 full battery, then §7 commit/tag/push.`,
  )
}

async function runActionShaOnly() {
  if (flags.offline) {
    console.log('SKIP action SHA pin resolution — --offline given (CI must not skip)')
    process.exit(0)
  }
  const pins = actionPinsFromWorkflowDir()
  console.log(`action SHA preflight for .github/workflows/*.yml (${pins.length} pins) — ${new Date().toISOString()}\n`)
  await checkActionShas(pins)
  console.log('\n✓ action SHA preflight passed — safe to run the release workflow.')
}

function runVersionsOnly() {
  console.log(`release version preflight for ${VERSION} (fork baseline ${FORK_VERSION})\n`)
  try {
    parseReleaseVersion(VERSION)
  } catch (error) {
    console.error(`✗ version: ${error.message}`)
    process.exit(1)
  }
  checkVersionUniformity()
  checkRuntimeSourceLine()
}

if (IS_MAIN) {
  if (flags.help) {
    printUsage()
    process.exit(0)
  } else if (flags.actionsOnly) {
    await runActionShaOnly()
  } else if (flags.versionsOnly) {
    if (VERSION === undefined) {
      console.error('usage: node scripts/release/preflight/release-preflight.mjs <version> --versions-only')
      process.exit(2)
    }
    requireForkVersion()
    runVersionsOnly()
  } else {
    if (VERSION === undefined) {
      console.error(
        'usage: node scripts/release/preflight/release-preflight.mjs <version> [--fork-version <v>] [--offline] [--skip-install]',
      )
      console.error('       node scripts/release/preflight/release-preflight.mjs <version> --versions-only')
      console.error('       node scripts/release/preflight/release-preflight.mjs --actions-only')
      process.exit(2)
    }
    requireForkVersion()
    await runPreflight()
  }
}
