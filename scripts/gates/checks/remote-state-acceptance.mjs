#!/usr/bin/env node
/**
 * remote-state-acceptance —— 远程会话状态与切源体验的**统一验收执行器**
 *
 * 为什么需要它：本仓的验收面横跨 6 个包 + 网关 + 手机壳，且**两种运行环境**
 * 混在一起——CI（有 node_modules、有 vendor 树）与本工作树（无 node_modules、
 * vendor 未物化）。把「真失败」与「环境阻塞」混为一谈，就会得到「本地绿」的
 * 假结论。
 *
 * 本脚本因此做四件事：
 *   1. 按组跑**可跑的**测试文件（默认用装配 payload node，缺件时回退调用者 node；可 --node 覆盖）；
 *   2. 逐文件分类：pass / fail / blocked（ERR_MODULE_NOT_FOUND、vendor 树未物化、
 *      或显式 skip 环境变量），blocked 一律列名并标注「CI 权威」；
 *   3. 打印验收表 + 写 JSON 报告；**blocked 不是绿**：真失败与 blocked 都让脚本
 *      exit 1，只有显式 --allow-blocked（确知本环境跑不了的缺口）才放行 blocked；
 *      blocked 行仍 loud 打印并保留在 JSON 报告里；
 *   4. 显式清单条目必须存在——文件被删/改名时**不得被 existsSync 静默吞成
 *      「少跑一项」的假绿；发现死引用逐条打印并 exit 2（清单腐化 = 仪表腐化）。
 *
 * 用法：
 *   node scripts/gates/checks/remote-state-acceptance.mjs [--json] [--out <path>]
 *        [--node <path>] [--only <group>] [--jobs <n>] [--list] [--self-test] [--allow-blocked]
 * 退出码：0 = 无真失败且无 blocked（或 --allow-blocked 显式放行 blocked）/
 *        1 = 有真失败，或存在 blocked 且未放行 / 2 = 用法错误。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isCliEntry } from '../../lib/cli.mjs'
import { resolveNodeBinary, resolveSidecarDir } from '../../lib/sidecar-assembly.mjs'
import { spawnCaptured, testShardIncludes } from '../../lib/test-manifest.mjs'
import { inheritsTestRam, superviseTestEntry } from '../../lib/test-ram.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/**
 * Default interpreter: the assembly's payload node when it is a real file, else
 * the node running this script.
 */
function defaultNode() {
  return resolveNodeBinary(resolveSidecarDir())
}

function argValue(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function listFiles(dir, match = /.test.(ts|mjs)$/) {
  const abs = join(ROOT, dir)
  if (!existsSync(abs)) return []
  return readdirSync(abs)
    .filter(f => match.test(f))
    .map(f => join(dir, f))
}

/**
 * 显式清单条目必须存在。历史缺陷：`.filter(f => existsSync(...))` 把「文件已删」
 * 静默吞成「少跑一项」的假绿——notification-dedupe.test.ts 被删后 renderer-state
 * 组照常 exit 0。listFiles() 的条目由 readdirSync 产出（存在性由构造保证），
 * 只有字面量需要校验：缺失项记入 DEAD_ENTRIES，main() 在跑任何用例前 loud 失败。
 * @type {{ group: string, file: string }[]}
 */
const DEAD_ENTRIES = []

/** 纯判据（--self-test 负控也用它）：返回不存在的登记文件。 */
function deadEntries(files) {
  return files.filter(file => !existsSync(join(ROOT, file)))
}

/** 显式条目的 loud 校验入口：返回存活项，缺失项留证到 DEAD_ENTRIES。 */
function requiredEntries(group, files) {
  const missing = deadEntries(files)
  for (const file of missing) DEAD_ENTRIES.push({ group, file })
  return files.filter(file => !missing.includes(file))
}

/** 组 = 一条验收面。独立模式可将缺失 vendor 的侧栏测试标记为阻塞。 */
const GROUPS = [
  {
    id: 'control-plane-protocol',
    cwd: 'packages/control-plane',
    // protocol/ = 协议与 mux；proxy/sse-resume = Last-Event-ID 续传的行为锁。
    files: [...listFiles('packages/control-plane/test/protocol'), 'test/proxy/sse-resume.test.ts'],
  },
  // session-state 组按包自己 test manifest 登记的 loader 缝运行（packages/gateway/scripts/test.mjs
  // 的 nodeArgs）：cwd=packages/gateway，--import 必须是**包内相对**路径；多一层 ../../../
  // 会从仓库根再上跳一级（旧缺陷：组内 6 个文件全部 ERR_MODULE_NOT_FOUND）。
  {
    id: 'gateway-session-state',
    cwd: 'packages/gateway',
    nodeArgs: ['--import', './test/session-state/workspace-loader.mjs'],
    files: listFiles('packages/gateway/test/session-state'),
  },
  {
    id: 'sidebar-state',
    cwd: 'packages/dsh-chamber-client-ui-sidebar',
    allowVendorSkip: true,
    files: [
      ...listFiles('packages/dsh-chamber-client-ui-sidebar/test/session-rows'),
      ...listFiles('packages/dsh-chamber-client-ui-sidebar/test/session-state'),
    ],
  },
  {
    id: 'layout-theme',
    cwd: 'packages/dsh-chamber-client-ui-layout',
    files: listFiles('packages/dsh-chamber-client-ui-layout/test'),
  },
  {
    id: 'renderer-state',
    cwd: 'packages/renderer',
    files: [
      ...requiredEntries('renderer-state', [
        'packages/renderer/test/aggregate/badge-count.test.ts',
        'packages/renderer/test/aggregate/notification-projection.test.ts',
        // 通知边沿/去重的现役覆盖：completion-observation、notification-projection（reconcile）、complete-ledger、notification-outbox。
        'packages/renderer/test/aggregate/complete-ledger.test.ts',
        'packages/renderer/test/aggregate/goal-unknown-arm.test.ts',
        // keep-all 常驻（design 05 §4.1）：隐藏壳 retention 不在现行契约内，本组只覆盖现行门。
        'packages/renderer/test/view-runtime/reveal-gate.test.ts',
        'packages/renderer/test/view-runtime/switch-frame-verdict.test.ts',
        'packages/renderer/test/view-runtime/switch-frame-instruments.test.ts',
        'packages/renderer/test/wiring/session-authority-wiring.test.ts',
        'packages/renderer/test/lifecycle/source-readiness.test.ts',
        'packages/renderer/test/lifecycle/source-refresh-hint.test.ts',
      ]),
      // 事实接线（probe/SSE 源 + v2 未读落盘 + 派生）
      ...listFiles('packages/renderer/test/session-state'),
    ],
  },
  {
    id: 'desktop-edges',
    cwd: 'packages/desktop',
    files: [
      ...requiredEntries('desktop-edges', [
        'packages/desktop/test/desktop-shell/notifications.test.ts',
        'packages/desktop/test/desktop-shell/badge.test.ts',
        'packages/desktop/test/ipc/ipc-surface-mirror.test.ts',
      ]),
    ],
  },
  {
    id: 'instruments',
    cwd: '.',
    files: [],
    self: [
      { label: 'budget-check --self-test', args: ['scripts/perf/budget-check.mjs', '--self-test'] },
      {
        label: 'switch-frame-probe CLI fails loud on an unknown flag',
        args: ['scripts/perf/switch-frame-probe.mjs', '--definitely-not-a-flag'],
        expectExit: 'nonzero',
        marker: 'unknown argument',
      },
      { label: 'png-ink --self-test', args: ['scripts/lib/png-ink.mjs', '--self-test'] },
    ],
  },
]

const BLOCKED_MARKERS = [
  'ERR_MODULE_NOT_FOUND',
  'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
  'ERR_INVALID_TYPESCRIPT_SYNTAX',
  'vendor/harness-packages',
  '未物化',
  'ran no test body',
]

function testInvocationKey(cwd, file, nodeArgs) {
  return JSON.stringify([cwd, file, ...(nodeArgs ?? [])])
}

function indexPackageResults(results) {
  const runs = new Map()
  for (const { entry, result, verdict } of results) {
    if (verdict.ok && entry.packageRoot && !entry.command && !entry.env && !entry.rawStatus && !entry.preResult) {
      runs.set(testInvocationKey(entry.packageRoot, entry.file, entry.nodeArgs), result)
    }
  }
  return runs
}

async function runOne(node, cwd, file, nodeArgs, env, reuse) {
  const abs = resolve(ROOT, cwd)
  const relative = file.startsWith(cwd + '/') ? file.slice(cwd.length + 1) : file
  const previous =
    env === undefined && node === process.execPath ? reuse?.get(testInvocationKey(abs, relative, nodeArgs)) : undefined
  const res =
    previous ??
    (await spawnCaptured(node, [...(nodeArgs ?? []), relative], {
      cwd: abs,
      timeoutMs: 300_000,
      env: { ...process.env, ...(env ?? {}) },
    }).promise)
  const out = (res.stdout ?? '') + (res.stderr ?? '')
  const pass = Number((out.match(/^ℹ pass (\d+)$/m) ?? [])[1] ?? '0')
  const fail = Number((out.match(/^ℹ fail (\d+)$/m) ?? [])[1] ?? '0')
  const tests = Number((out.match(/^ℹ tests (\d+)$/m) ?? [])[1] ?? '0')
  // BLOCKED 子串启发式会把输出里恰好含环境标记的**真断言失败**降级成
  // blocked（不计 fail ⇒ exit 0）。真失败优先：AssertionError / ℹ fail>0 一律判 fail。
  const blockedByEnv = BLOCKED_MARKERS.some(m => out.includes(m))
  const hardFail = fail > 0 || /AssertionError/.test(out)
  const blocked = blockedByEnv && !hardFail
  let verdict = 'pass'
  if (blocked) verdict = 'blocked'
  else if (hardFail || res.error != null || res.status !== 0 || pass === 0) verdict = 'fail'
  return {
    file: relative,
    verdict,
    tests,
    pass,
    fail,
    exit: res.status,
    detail: blocked ? ((out.match(/^(?:Error|AssertionError)[^\n]*/m) ?? [])[0] ?? null) : null,
    reused: previous !== undefined,
  }
}

/**
 * 退出判据（纯函数；--self-test 负控直接断言两侧）：真失败必非零；blocked
 * 默认也非零——「本环境跑不了」不得被验收入口当成绿；确知环境缺口时调用方
 * 显式 --allow-blocked 放行（blocked 行仍 loud 打印、仍写进 JSON 报告）。
 * @param {{ fail: number, blocked: number }} totals
 * @param {{ allowBlocked?: boolean }} [options]
 * @returns {0 | 1}
 */
function acceptanceExitCode(totals, { allowBlocked = false } = {}) {
  if (totals.fail > 0) return 1
  if (totals.blocked > 0 && !allowBlocked) return 1
  return 0
}

/**
 * `--self-test`：**仪表本身必须能失败**。用三个合成用例跑同一条 runOne 判据：
 * 故意失败必须判 fail 且非零退出、故意通过必须判 pass、环境阻塞（模块解析失败）
 * 必须判 blocked（不是 pass）——排除「一律判红」「一律判绿」「blocked 冒充通过」
 * 三种假绿。退出判据再用合成 totals 正反断言：fail=1、blocked-only 默认=1、
 * --allow-blocked 才=0、干净=0。
 */
async function selfTest(node, dir) {
  writeFileSync(
    join(dir, 'synthetic-fails.test.mjs'),
    "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('synthetic failure', () => { assert.equal(1, 2) })\n",
  )
  writeFileSync(
    join(dir, 'synthetic-passes.test.mjs'),
    "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('synthetic pass', () => { assert.equal(1, 1) })\n",
  )
  // 环境阻塞型的形状：模块解析失败（ERR_MODULE_NOT_FOUND）——判 blocked，不是 pass
  // （它不得冒充通过），也不是 fail（它不是产品失败）。
  writeFileSync(join(dir, 'synthetic-blocked.test.mjs'), "import './__missing-for-self-test__.mjs'\n")
  const [bad, good, blocked] = await Promise.all([
    runOne(node, dir, 'synthetic-fails.test.mjs'),
    runOne(node, dir, 'synthetic-passes.test.mjs'),
    runOne(node, dir, 'synthetic-blocked.test.mjs'),
  ])
  const failExit = acceptanceExitCode({ pass: 0, fail: 1, blocked: 0 })
  const blockedExit = acceptanceExitCode({ pass: 0, fail: 0, blocked: 1 })
  const blockedAllowedExit = acceptanceExitCode({ pass: 0, fail: 0, blocked: 1 }, { allowBlocked: true })
  const cleanExit = acceptanceExitCode({ pass: 1, fail: 0, blocked: 0 })
  // 死引用检测同样必须有负控：合成缺失路径必须被 deadEntries 抓到，
  // 真实存在路径必须放行——否则「loud 校验」可能退化成「一律报死」。
  const deadDetected = deadEntries(['packages/renderer/test/__deleted-for-self-test__.test.ts']).length === 1
  const liveKept = deadEntries(['packages/renderer/test/session-state/session-facts-source.test.ts']).length === 0
  const fixture = 'synthetic-passes.test.mjs'
  const packageRun = await spawnCaptured(process.execPath, [fixture], { cwd: dir }).promise
  const reuse = indexPackageResults([
    { entry: { file: fixture, packageRoot: dir }, result: packageRun, verdict: { ok: true } },
  ])
  const [identical, differentArgs] = await Promise.all([
    runOne(process.execPath, dir, fixture, [], undefined, reuse),
    runOne(process.execPath, dir, fixture, ['--no-warnings'], undefined, reuse),
  ])
  const ok =
    bad.verdict === 'fail' &&
    bad.exit !== 0 &&
    good.verdict === 'pass' &&
    blocked.verdict === 'blocked' &&
    failExit === 1 &&
    blockedExit === 1 &&
    blockedAllowedExit === 0 &&
    cleanExit === 0 &&
    deadDetected &&
    liveKept &&
    identical.reused &&
    identical.verdict === 'pass' &&
    !differentArgs.reused &&
    differentArgs.verdict === 'pass'
  console.log(
    ok
      ? `acceptance self-test: ok（合成失败判 fail/exit ${bad.exit}；通过和阻塞判据正确；死引用负控正确；同调用复用、参数变化独立执行）`
      : `acceptance self-test: FAIL（失败用例判 ${bad.verdict}/exit ${bad.exit}，通过用例判 ${good.verdict}，阻塞用例判 ${blocked.verdict}，退出判据 ${failExit}/${blockedExit}/${blockedAllowedExit}/${cleanExit}，死引用负控 ${deadDetected}/${liveKept}）`,
  )
  return ok ? 0 : 1
}

async function runProbe(node, s) {
  const res = await spawnCaptured(node, s.args, { cwd: ROOT, timeoutMs: 120_000 }).promise
  const out = (res.stdout ?? '') + (res.stderr ?? '')
  // A CLI negative control must exit with an error, not disappear on a signal.
  const exitOk = s.expectExit === 'nonzero' ? Number.isInteger(res.status) && res.status !== 0 : res.status === 0
  const ok = res.error == null && exitOk && (s.marker === undefined || out.includes(s.marker))
  return {
    file: s.label,
    verdict: ok ? 'pass' : 'fail',
    tests: 0,
    pass: 0,
    fail: ok ? 0 : 1,
    exit: res.status,
    detail: ok ? null : out.split('\n').slice(-3).join(' '),
  }
}

export async function runAcceptance({
  node = defaultNode(),
  only,
  jobs = 1,
  wantJson = false,
  allowBlocked = false,
  list = false,
  outPath,
  packageResults,
  shard,
} = {}) {
  if (!existsSync(node)) {
    console.error(
      `remote-state-acceptance: node 解释器不存在：${node}——用 --node 指定可执行文件，或先物化 sidecar 装配（${'DSH_CHAMBER_SIDECAR_DIR'}）`,
    )
    return 2
  }
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) {
    console.error('remote-state-acceptance: --jobs must be an integer from 1 to 8')
    return 2
  }
  const groups = GROUPS.filter(g => only === undefined || g.id === only)
  if (only !== undefined && groups.length === 0) {
    console.error(`未知分组 ${only}；可用：${GROUPS.map(g => g.id).join(', ')}`)
    return 2
  }
  // 显式清单的死引用先于一切执行 loud 失败（exit 2）：existsSync 过滤曾把它
  // 静默吞成少跑一项的假绿。按 --only 选中的组过滤，与空组检查同口径。
  const dead = DEAD_ENTRIES.filter(entry => only === undefined || entry.group === only)
  if (dead.length > 0) {
    for (const { group, file } of dead) console.error(`分组 ${group} 登记文件不存在（清单死引用）：${file}`)
    console.error('死引用不得被 existsSync 静默吞掉——恢复文件或修正清单后重跑。')
    return 2
  }
  // 整组文件来自 listFiles/existsSync —— 目录改名或清空会让该组变成
  // 0 项而整体仍 exit 0。这与本脚本头注释的"不静默跳过"矛盾，故空组一律报错退出。
  const emptyGroups = groups.filter(g => g.files.length + (g.self?.length ?? 0) === 0)
  if (emptyGroups.length > 0) {
    for (const g of emptyGroups) console.error(`分组 ${g.id} 登记项为 0——目录改名/清空不得静默通过`)
    return 2
  }
  if (list) {
    for (const g of groups) console.log(`${g.id.padEnd(24)} ${g.files.length + (g.self?.length ?? 0)} 项`)
    return 0
  }
  // Package tests and the combined CI matrix use the same strict vendor environment.
  // The standalone matrix can still classify vendor-absent worktrees as blocked.
  const reuse = packageResults === undefined ? undefined : indexPackageResults(packageResults)
  const tasks = groups.flatMap(group => {
    const env = group.allowVendorSkip && reuse === undefined ? { DSH_CHAMBER_VENDOR_ABSENT: 'skip' } : undefined
    const files = group.files.filter(file =>
      testShardIncludes((file.startsWith(group.cwd + '/') ? file : join(group.cwd, file)).split(sep).join('/'), shard),
    )
    return [
      ...files.map(file => ({ group, run: () => runOne(node, group.cwd, file, group.nodeArgs, env, reuse) })),
      ...(shard === undefined || shard.index === 1 ? (group.self ?? []) : []).map(s => ({
        group,
        run: () => runProbe(node, s),
      })),
    ]
  })
  const rows = new Array(tasks.length)
  let next = 0
  let reusedFiles = 0
  await Promise.all(
    Array.from({ length: Math.min(jobs, tasks.length) }, async () => {
      while (next < tasks.length) {
        const index = next++
        const { group, run } = tasks[index]
        const { reused, ...row } = await run()
        rows[index] = { group: group.id, ...row }
        if (reused) reusedFiles += 1
      }
    }),
  )
  const totals = {
    pass: rows.filter(r => r.verdict === 'pass').length,
    fail: rows.filter(r => r.verdict === 'fail').length,
    blocked: rows.filter(r => r.verdict === 'blocked').length,
    assertions: rows.reduce((n, r) => n + r.pass, 0),
  }
  const report = { schema: 'remote-state-acceptance/v1', capturedAt: new Date().toISOString(), node, totals, rows }
  if (outPath) {
    const abs = resolve(outPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, JSON.stringify(report, null, 2))
  }
  if (wantJson) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`remote-state-acceptance（node=${node}）`)
    for (const group of groups) {
      const mine = rows.filter(r => r.group === group.id)
      console.log(`\n[${group.id}]`)
      for (const r of mine) {
        const tag = r.verdict === 'pass' ? 'PASS   ' : r.verdict === 'fail' ? 'FAIL   ' : 'BLOCKED'
        console.log(
          `  ${tag} ${r.file.padEnd(64)} pass=${r.pass} fail=${r.fail}${r.detail ? `  （${r.detail.slice(0, 90)}）` : ''}`,
        )
      }
    }
    console.log(
      `\n合计：pass=${totals.pass} fail=${totals.fail} blocked=${totals.blocked}（断言通过 ${totals.assertions}）`,
    )
    if (reuse !== undefined) console.log(`从本次包测试复用 ${reusedFiles} 个同调用参数的文件结果`)
    if (totals.blocked > 0)
      console.log(
        'blocked = 本环境无法跑（无 node_modules / vendor 未物化），**不是通过**：默认判 exit 1；确知环境缺口时用 --allow-blocked 显式放行（blocked 行仍保留在报告里）。',
      )
    if (totals.fail > 0) console.log('存在真失败：见上方 FAIL 行。')
  }
  return acceptanceExitCode(totals, { allowBlocked })
}

if (isCliEntry(import.meta.url)) {
  const verifyRunner = process.argv.includes('--self-test')
  const list = process.argv.includes('--list')
  if ((verifyRunner || !list) && !inheritsTestRam()) {
    process.exitCode = await superviseTestEntry()
  } else if (verifyRunner) {
    const dir = mkdtempSync(join(tmpdir(), 'remote-state-self-test-'))
    try {
      process.exitCode = await selfTest(argValue('--node') ?? defaultNode(), dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  } else
    process.exitCode = await runAcceptance({
      node: argValue('--node'),
      only: argValue('--only'),
      outPath: argValue('--out'),
      jobs: process.argv.includes('--jobs') ? Number(argValue('--jobs')) : 1,
      wantJson: process.argv.includes('--json'),
      allowBlocked: process.argv.includes('--allow-blocked'),
      list,
    })
}
