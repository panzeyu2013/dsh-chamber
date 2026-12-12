#!/usr/bin/env node
/**
 * pin-upgrade-pipeline.mjs — 上游 pin 升级的「机械面单批管线」。
 *
 * 由给定 tag 推导唯一的 pin 派生表 `PIN_TARGETS`（apply-pin.mjs 拥有）的应改值，
 * 把 diff 打印出来；随后自动跑机械面收尾：`registry-views.mjs --write`（registry
 * canonical + §2/§9 生成视图）→ `verify-i18n.mjs --write`（双语记录重录）→
 * `verify-upstream-touchpoints.mjs`（触点门全量收尾）→
 * `verify-runtime-plugin-patches.mjs`（运行期插件补丁的**真实锚点门**：读 bundled payload，
 * 对 raw 与 served combo 形态各验锚；尚未 bundle 的源码检出按 loud skip 通过）。
 * 不自动 commit、不改任何判据。
 *
 * 用法：
 *   node scripts/upstream/pin/pin-upgrade-pipeline.mjs <tag> [--check] [--no-artifact-rebuild] [--strict] [--apply]
 *
 *   <tag>                形如 dsh-vX.Y.Z-<stage>.N（与 update-vendor.mjs 同一形态）；
 *                        目标版本 = tag 去掉 `dsh-v` 前缀。
 *   --check              只读模式：不写盘（禁止与 --apply 同用）；生成视图走 --check 保鲜、i18n 走只读校验、
 *                        触点门强制 --no-artifact-rebuild（C8 退回 advisory）。
 *   --no-artifact-rebuild 触点门传 --no-artifact-rebuild（跳过 C8 产物重建-比对）。
 *   --strict             派生物未全部对齐时红（exit 1）；默认把「待写」当正常输出。
 *   --apply              调 apply-pin 单事务写入全部派生物（全量预检 + temp+rename +
 *                        失败快照回滚）；默认 dry-run 只打印 diff。
 *   --help / -h          打印本用法。
 *
 * 退出码（scripts/README.md §分类规则 3）：0 通过 · 1 红 · 2 用法错误。
 *
 * 派生物表（唯一来源 = apply-pin.mjs 的 PIN_TARGETS；C10 的 REQUIRED/ALLOWED 由
 * pin-anchor-facts.mjs 从同一表派生，本文件不再维护第二张表）：
 *   - version：release.yml env / install-gateway.sh 默认值 / gateway dshAnchorVersion /
 *     3 个 fork 副本 package.json version；
 *   - commit：primary-runtime-lock.json 的 provenance.upstreamCommit（harness.commit）；
 *   - derived：runtime lockfile 由 bundle:dsh 重生成（只报期望值与命令，不写）。
 *
 * 边界：
 *   - 默认 **不写派生物**：diff 只打印，落笔由 `--apply`（apply-pin 单事务）完成；
 *   - 派生锚（运行时锁文件）由 `bundle:dsh` 拥有，只报当前/目标与重生成命令；
 *   - 机械面收尾步骤只在 `--check` 下退化为只读，其余情况写生成视图；
 *   - 运行期补丁锚点门恒为只读；已物化 bundled payload（bundle:dsh 已跑）时加 `--require`，
 *     未 bundle 的源码检出按该门自己的 loud skip 通过；
 *   - 失败重跑规则：用**同一 tag** 重跑整条管线；`apply-pin --write` 幂等、
 *     `registry-views --write` / `verify-i18n --write` 可重入；中断后先核对已写派生物，
 *     不手改 GENERATED 块。
 *   - 前提：`update-vendor.mjs <tag>` 已把源码线（submodule gitlink + harness.commit +
 *     vendor 链 + 根锁文件）切到该 tag，且 `@deepseek-ai/dsh@<version>` 已发布 npm、
 *     `bundle:dsh` 已刷新运行时锁（双线互斥窗口见 dsh-upgrade-checklist.md §2/§5）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'
import {
  HARNESS_COMMIT,
  PIN_TARGETS,
  RUNTIME_LOCK,
  applyPin,
  locateTarget,
  readHarnessCommit,
  readRuntimeLock,
  renderResult,
} from './apply-pin.mjs'

export { RUNTIME_LOCK, readRuntimeLock }

const HERE = dirname(fileURLToPath(import.meta.url))

/** 仓库根（本文件位于 scripts/upstream/pin/）。 */
export const ROOT = join(HERE, '../../..')

/** tag 命名：与 scripts/upstream/pin/update-vendor.mjs 的 TAG_RE 同一形态——两处都是
 *  升级入口的独立守卫；单测把两份规则逐样例锁步，改一处必须同批改另一处。 */
export const TAG_RE = /^dsh-v(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)$/u

/** Module-private: the bundled runtime root (bundle:dsh owns its node_modules payload; presence gates --require). */
const RUNTIME_VENDOR_ROOT = dirname(RUNTIME_LOCK)

/** C10 的运行时版本形态（verify-upstream-touchpoints.mjs）。稳定版 tag（无预发布后缀）
 *  不在其中：本管线只点名提醒，不擅自放宽判据（改判据不在本脚本范围内）。 */
export const RUNTIME_VERSION_SHAPE = /^\d+\.\d+\.\d+-(?:alpha|beta|rc)\.\d+$/u

/**
 * The pipeline's anchor view: PIN_TARGETS (apply-pin's single table, imported above) plus
 * the one derived runtime-lockfile site. No local literal table exists here; kind:
 *  - version / commit：按目标版本 / harness.commit 落笔的单行派生物；
 *  - derived：由 bundle:dsh 重生成（本管线只报期望值，不写）。
 */
export const ANCHOR_SITES = Object.freeze([
  ...PIN_TARGETS,
  Object.freeze({
    id: 'runtime-lockfile',
    kind: 'derived',
    file: RUNTIME_LOCK,
    label: '运行时版本单一来源（bundle:dsh 生成并已提交）',
    regenerate:
      'DSH_CHAMBER_DSH_VERSION=<目标版本> pnpm --filter @dsh-chamber/desktop run bundle:dsh -- --force --refresh-lockfile',
  }),
])
export function versionFromTag(tag) {
  if (typeof tag !== 'string') return null
  const match = TAG_RE.exec(tag)
  return match === null ? null : match[1]
}

/**
 * 定位一个派生物站点：整行 pattern 必须**恰好命中一行**、且该行里目标值只出现
 * 一次——否则无法安全给出 diff（宁可红也不猜着改）。
 * @returns {{ ok: true, current: string, lineNumber: number, oldLine: string, newLine: string, aligned: boolean } | { ok: false, reason: string }}
 */
export function locateLiteral(text, pattern, targetValue) {
  // One locator implementation lives in apply-pin.mjs; the pipeline only supplies
  // its pattern form for the derived-site diff view.
  return locateTarget(text, { pattern }, targetValue)
}

/**
 * 读齐 PIN_TARGETS + 派生锁站点的当前值，产出「已对齐 / 待写」计划。
 * @param {object} input - { targetVersion, commit?, readFile?, sites? }
 * @param {string} [input.commit] - 源码线提交（默认读 harness.commit）。
 * @param {(rel: string) => string} [input.readFile] - 仓库根相对路径读取器（测试注入）。
 * @returns {{ targetVersion: string, commit: string, entries: object[], problems: string[] }}
 */
export function deriveAnchorPlan({
  targetVersion,
  commit,
  readFile = rel => readFileSync(join(ROOT, rel), 'utf8'),
  sites = ANCHOR_SITES,
}) {
  const entries = []
  const problems = []
  let expectedCommit = commit
  if (expectedCommit === undefined) {
    try {
      expectedCommit = readHarnessCommit(readFile(HARNESS_COMMIT)) ?? undefined
    } catch {
      /* the commit site reports the missing source line below */
    }
  }
  for (const site of sites) {
    let text
    try {
      text = readFile(site.file)
    } catch (error) {
      problems.push(`${site.file}: 读取失败（${error.message}）`)
      continue
    }
    if (typeof text !== 'string') {
      problems.push(`${site.file}: 读取失败（无内容）`)
      continue
    }
    if (site.kind === 'derived') {
      const lock = readRuntimeLock(text)
      if (lock === null) {
        problems.push(`${site.file}: 读不出 '@deepseek-ai/dsh' 的 specifier/version 行（C10 的单一来源形态已变）`)
        continue
      }
      entries.push({
        ...site,
        current: lock.specifier,
        rawVersion: lock.version,
        aligned: lock.specifier === targetVersion,
      })
      continue
    }
    const expected = site.kind === 'version' ? targetVersion : site.kind === 'commit' ? expectedCommit : undefined
    if (expected === undefined) {
      problems.push(`${site.file}: 无法确定 ${site.kind} 目标值（harness.commit 缺失或被覆盖）`)
      continue
    }
    const located = locateLiteral(text, site.pattern, expected)
    if (!located.ok) {
      problems.push(`${site.file}: ${located.reason}`)
      continue
    }
    entries.push({ ...site, ...located, expected })
  }
  return { targetVersion, commit: expectedCommit ?? '', entries, problems }
}

/** 计划计数（报告与退出判定共用）。 */
/** 计划计数：literal = PIN_TARGETS 里由 apply-pin 写出的派生物（version/commit），derived = 运行时锁。 */
export function summarizePlan(plan) {
  const written = plan.entries.filter(entry => entry.kind !== 'derived')
  const derived = plan.entries.filter(entry => entry.kind === 'derived')
  return {
    total: plan.entries.length,
    aligned: plan.entries.filter(entry => entry.aligned).length,
    literal: written.length,
    derived: derived.length,
    pendingLiteral: written.filter(entry => !entry.aligned).length,
    pendingDerived: derived.filter(entry => !entry.aligned).length,
  }
}

/** 渲染 diff 报告（只有待应用字面量才有 -/+ 两行；派生锚只报期望与重生成命令）。 */
export function renderAnchorPlan(plan, { tag } = {}) {
  const lines = [`锚点推导（tag ${tag ?? '?'} → 目标版本 ${plan.targetVersion}）`]
  for (const entry of plan.entries) {
    const prefix = entry.kind === 'derived' ? '[derived]' : '[pin]'
    if (entry.kind === 'derived') {
      const state = entry.aligned ? '✓ 已对齐' : '✗ 待重生成'
      lines.push('')
      lines.push(`${prefix} ${state} · ${entry.label}`)
      lines.push(`    文件: ${entry.file}（bundle:dsh 拥有；本管线不写）`)
      lines.push(`    当前: ${entry.current}（lock 记录 version ${entry.rawVersion}）  目标: ${plan.targetVersion}`)
      if (!entry.aligned) lines.push(`    重生成: ${entry.regenerate}`)
      continue
    }
    if (entry.aligned) {
      lines.push('')
      lines.push(`${prefix} ✓ 已是 ${entry.expected} · ${entry.label}（${entry.file}:${entry.lineNumber}）`)
      continue
    }
    lines.push('')
    lines.push(`${prefix} ✗ 待写 · ${entry.label}`)
    lines.push(`    --- a/${entry.file}`)
    lines.push(`    +++ b/${entry.file}`)
    lines.push(`    @@ 行 ${entry.lineNumber} @@`)
    lines.push(`    -${entry.oldLine}`)
    lines.push(`    +${entry.newLine}`)
  }
  return lines.join('\n')
}

/** 派生物计划的收尾摘要（与退出码判定同一 count）。 */
export function renderPlanSummary(plan) {
  const summary = summarizePlan(plan)
  const lines = [
    `派生物汇总：${summary.aligned}/${summary.total} 已是目标值；待写派生物 ${summary.pendingLiteral} 处；运行时锁${summary.pendingDerived > 0 ? '待 bundle:dsh 重生成' : '已对齐'}。`,
  ]
  if (summary.pendingLiteral > 0) {
    lines.push(
      '默认 dry-run 只打印 diff、不落笔：`--apply` 由 apply-pin 单事务写入（也可单独跑 apply-pin --write <tag>），写后可用 --strict 把「全部对齐」当硬断言。',
    )
  }
  return lines.join('\n')
}

/**
 * 机械面收尾步骤（顺序固定：生成视图 → 双语记录 → 触点门 → 运行期补丁锚点门）。
 * @param {{ check?: boolean, noArtifactRebuild?: boolean, payloadPresent?: boolean }} [options]
 *   payloadPresent = bundled runtime payload already materialized (bundle:dsh ran); the
 *   runtime-patch gate then runs --check with --require so a partial payload is fatal.
 */
export function pipelineSteps({ check = false, noArtifactRebuild = false, payloadPresent = false } = {}) {
  return [
    {
      id: 'registry-views',
      label: 'registry 生成视图（registry.json canonical + §2/§9 GENERATED 块）',
      script: 'scripts/upstream/registry/registry-views.mjs',
      args: [check ? '--check' : '--write'],
    },
    {
      id: 'verify-i18n',
      label: '双语记录（docs 镜像 / 包 README 对）',
      script: 'scripts/gates/checks/verify-i18n.mjs',
      args: check ? [] : ['--write'],
    },
    {
      id: 'verify-upstream-touchpoints',
      label: '上游触点门（C1/C3–C16 收尾）',
      script: 'scripts/upstream/verify/verify-upstream-touchpoints.mjs',
      args: noArtifactRebuild || check ? ['--no-artifact-rebuild'] : [],
    },
    {
      id: 'verify-runtime-plugin-patches',
      label: '运行期插件补丁真实锚点门（bundled payload；无 payload 时 loud skip）',
      script: 'scripts/upstream/verify/verify-runtime-plugin-patches.mjs',
      // Read-only in both modes (no write leg). --check fails when the generated manifest is
      // stale; --require only once the bundled payload exists (a source-only checkout keeps
      // the gate's own loud skip, so the pipeline stays runnable before the runtime leg).
      args: ['--check', ...(payloadPresent ? ['--require'] : [])],
    },
  ]
}

/** 默认命令执行器：`node <repo-relative script> <args...>`，cwd = 仓库根、输出直通。 */
export function defaultRunCommand({ script, args, root = ROOT }) {
  const result = spawnSync(process.execPath, [join(root, script), ...args], { cwd: root, stdio: 'inherit' })
  if (result.error !== undefined) {
    console.error(`✗ 无法执行 ${script}: ${result.error.message}`)
    return 1
  }
  return result.status ?? 1
}

export const USAGE = [
  '用法: node scripts/upstream/pin/pin-upgrade-pipeline.mjs <tag> [--check] [--no-artifact-rebuild] [--strict] [--apply]',
  '',
  '<tag>                  形如 dsh-vX.Y.Z-<stage>.N（与 update-vendor.mjs 同一形态）',
  '--check                只读模式：不写盘（生成视图 --check、i18n 只读、触点门 --no-artifact-rebuild）；禁止与 --apply 同用',
  '--no-artifact-rebuild  触点门跳过 C8 产物重建-比对（advisory）',
  '--strict               派生物未全部对齐时 exit 1；默认把「待写」当正常输出',
  '--apply                调 apply-pin 单事务写入全部派生物（默认 dry-run 只打印 diff）',
  '--help / -h            打印本用法',
  '',
  '行为：由 tag 推导 PIN_TARGETS（apply-pin 单表）的应改值并打印 diff（默认不落笔）。',
  '随后跑 registry-views --write → verify-i18n --write → verify-upstream-touchpoints →',
  'verify-runtime-plugin-patches --check（只读；有 bundled payload 时再加 --require，否则 loud skip）。',
  '失败重跑：用同一 tag 重跑整条管线（apply-pin --write 幂等、生成视图/i18n 可重入；先核对已写派生物，不手改生成块）。',
].join('\n')

/**
 * 解析 CLI 参数；问题聚合到 problems（调用方统一判 exit 2，不在解析里直接退出）。
 * @param {string[]} argv
 * @returns {{ tag: string | null, version: string | null, check: boolean, noArtifactRebuild: boolean, strict: boolean, apply: boolean, help: boolean, problems: string[] }}
 */
export function parseArgs(argv) {
  const flags = { check: false, noArtifactRebuild: false, strict: false, apply: false, help: false }
  const problems = []
  let tag = null
  for (const argument of argv) {
    if (argument === '--help' || argument === '-h') {
      flags.help = true
      continue
    }
    if (argument === '--check') {
      flags.check = true
      continue
    }
    if (argument === '--no-artifact-rebuild') {
      flags.noArtifactRebuild = true
      continue
    }
    if (argument === '--strict') {
      flags.strict = true
      continue
    }
    if (argument === '--apply') {
      flags.apply = true
      continue
    }
    if (argument.startsWith('-')) {
      problems.push(`未知参数 ${argument}`)
      continue
    }
    if (tag !== null) {
      problems.push(`多余的位置参数 ${argument}（只接受一个 <tag>）`)
      continue
    }
    tag = argument
  }
  const version = tag === null ? null : versionFromTag(tag)
  if (flags.check && flags.apply && !flags.help) problems.push('--check 与 --apply 互斥：--check 只读，--apply 写盘')
  if (tag === null && !flags.help) problems.push('缺少 <tag> 参数（形如 dsh-vX.Y.Z-alpha.N）')
  if (tag !== null && version === null) {
    problems.push(`tag 命名不合法: ${tag}（须为 dsh-vX.Y.Z 或 dsh-vX.Y.Z-(alpha|beta|rc).N）`)
  }
  return { tag, version, ...flags, problems }
}

/**
 * 跑完整批处理：锚点推导/打印 → 机械面步骤 → 收尾判定。
 * @param {object} input - { parsed, io?, readFile?, runCommand?, applyPinImpl?, root?, payloadPresent? }
 * @param {boolean} [input.payloadPresent] - bundled runtime payload materialized (default: probe the runtime vendor root)
 * @returns {number} 退出码（0 通过 / 1 红 / 2 用法错误；parseArgs 问题由 main 判 2）
 */
export function runPipeline({
  parsed,
  io = console,
  readFile,
  runCommand = defaultRunCommand,
  applyPinImpl = applyPin,
  root = ROOT,
  payloadPresent = existsSync(join(root, RUNTIME_VENDOR_ROOT, 'node_modules')),
}) {
  const log = (line = '') => io.log(line)
  const error = line => io.error(line)
  const { tag, version, check, noArtifactRebuild, strict, apply } = parsed
  if (check && apply) {
    error('[pin-upgrade-pipeline] --check 与 --apply 互斥：--check 只读，--apply 写盘')
    return 2
  }
  log(
    `[pin-upgrade-pipeline] tag ${tag} → 目标版本 ${version}${check ? '（check 模式：不写盘）' : ''}${apply ? '（--apply：apply-pin 单事务写入派生物）' : ''}`,
  )
  log('前提：update-vendor.mjs 已把源码线切到该 tag；本管线不改 pin、不改判据、不自动提交。')
  if (!RUNTIME_VERSION_SHAPE.test(version)) {
    log(
      `注意：${version} 不在 C10 的运行时版本形态内（需 x.y.z-(alpha|beta|rc).N）；稳定版 tag 须先扩展 C10 正则，否则触点门会红。`,
    )
  }
  log('')

  if (apply) {
    log('[pin-upgrade-pipeline] --apply：apply-pin 全量预检后写入全部派生物（temp+rename；失败按快照回滚）')
    const applied = applyPinImpl({ tag, write: true, ...(readFile === undefined ? {} : { readFile }) })
    renderResult(applied, io)
    if (!applied.ok || applied.problems.length > 0) {
      error('[pin-upgrade-pipeline] --apply 失败：派生物未全部写入（见上方问题）；后续机械面步骤未执行。')
      return 1
    }
  }
  const plan = deriveAnchorPlan({ targetVersion: version, readFile, sites: ANCHOR_SITES })
  if (plan.problems.length > 0) {
    for (const problem of plan.problems) error(`✗ 锚点推导: ${problem}`)
    error('[pin-upgrade-pipeline] 锚点表与工作树形态不一致——先修本脚本锚点表（C10 同一形态），不猜着改文件。')
    return 1
  }
  log(renderAnchorPlan(plan, { tag }))
  log('')
  log(renderPlanSummary(plan))
  log('')

  let failed = null
  for (const step of pipelineSteps({ check, noArtifactRebuild, payloadPresent })) {
    const command = `node ${step.script}${step.args.length > 0 ? ' ' + step.args.join(' ') : ''}`
    log(`[pin-upgrade-pipeline] ▶ ${step.label}: ${command}`)
    if (runCommand({ ...step, root }) !== 0) {
      failed = { step, command }
      break
    }
  }
  if (failed !== null) {
    error(`✗ [pin-upgrade-pipeline] ${failed.step.label} 失败（${failed.command}）——批处理中止，后续步骤未执行。`)
    return 1
  }

  log('')
  const summary = summarizePlan(plan)
  const pending = summary.pendingLiteral + summary.pendingDerived
  if (summary.pendingLiteral > 0) {
    log(
      `[pin-upgrade-pipeline] 机械面完成；仍有 ${summary.pendingLiteral} 处派生物待写（见上方 diff；--apply 走 apply-pin 单事务）` +
        `${summary.pendingDerived > 0 ? '，运行时锁待 bundle:dsh 重生成' : ''}。`,
    )
  } else if (summary.pendingDerived > 0) {
    log('[pin-upgrade-pipeline] 机械面完成；派生物已对齐，运行时锁待 bundle:dsh 重生成。')
  } else {
    log('[pin-upgrade-pipeline] 机械面完成；全部派生物已对齐目标 pin。')
  }
  if (strict && pending > 0) {
    error(
      '[pin-upgrade-pipeline] --strict: pin 派生物未全部对齐目标版本 ⇒ 红（--apply / apply-pin --write / bundle:dsh 后重跑）。',
    )
    return 1
  }
  log(
    '[pin-upgrade-pipeline] 未提交：apply-pin --write 的派生物 + 生成视图 + i18n 记录须同批提交；本管线不自动 commit。',
  )
  return 0
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.help) {
    console.log(USAGE)
    return
  }
  if (parsed.problems.length > 0) {
    for (const problem of parsed.problems) console.error(`[pin-upgrade-pipeline] ${problem}`)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  process.exitCode = runPipeline({ parsed })
}

/** 入口判定：共享 isCliEntry 的 realpath 双侧比较（符号链接绝对路径调用时也不静默 no-op）。 */
const isEntry = isCliEntry(import.meta.url)
if (isEntry) main()
