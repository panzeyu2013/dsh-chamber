/**
 * verify-artifact-freshness.mjs —— 已提交/打包产物的「陈旧即红」守卫
 *
 * 非注册门（不在 gate-surfaces.json）：tests/CI 在构建前跑，没有产物可比；
 * 发布 checklist §4 在 `build:renderer` / `build:desktop` 之后用 `--require-compare` 手动跑。
 * **ARCHIVED（Electron 冻结）**：第 1 类 `dist/preload.cjs` 与第 5 类
 * `dist/host-*-package` 属 Electron 冻结腿的归档产物，默认构建不再产出，默认档
 * 恒 loud SKIP；两分支都保留作复活校验（host 包副本另由 `--include-electron`
 * 严格档现跑逐行比对）。
 * （design 21 §7 G2–G8）。
 *
 * 为什么需要：以下产物不是 C8（seed dist ×4 + dsh-runtime dist）的覆盖对象——
 * C8 独占 seed/runtime 的新鲜度判定，产物清单的单一来源 =
 * scripts/lib/build-artifacts.mjs；它们也没有各自的 freshness 测试，因此
 * 「改了 src 没重建产物」可以一路绿到用户手里：
 *   1. packages/desktop/dist/preload.cjs —— tsc 编译产物，与 preload.cts 的
 *      编译结果逐字节比对（成员面另有 G4 的锁步检查；本门比内容）；
 *   2. packages/renderer/src/generated/typert/<remote>/ —— gen-typert-remotes 的
 *      生成产物，remote 装配契约（C4）读的就是它；本门在独立临时目录生成，
 *      按「正式与临时树相对补集为空 + 目录键集 == C4 roster」判集合，再逐字节
 *      比对同名文件——单看交集内容会漏掉旧 remote 留下的孤儿产物；
 *   3. packages/gateway/dist/index.js —— build:gateway 的 esbuild 产物（包 exports
 *      的落点）；用包自己的 build.mjs 在临时副本里重建后逐字节比对（模块路径按
 *      packages/gateway cwd 归一），dist 不在场时 loud SKIP。
 *   4/5. G3 构建清单类（design 21 §7）：packages/desktop/dist/web/**
 *      与 dist/host-*-package/** 是忽略态、无稳定文案的产物，构建时由
 *      packages/desktop/scripts/build-manifest.mjs 写 .build-manifest.json
 *      （inputsHash + toolVersion + outputs 指纹）；本门用同一份输入集规则重算并
 *      比对——输入源漂移（改了 src 没重建）与产物漂移（多文件/缺文件/被改）都判
 *      陈旧。目录缺失 = 未构建 ⇒ loud SKIP（clean checkout 正常态）。
 *      第 5 类专属 Electron 冻结腿的打包副本（design 25 §3.2：Swift sidecar 直接读
 *      packages/dsh-chamber-seed-* 现役目录，不读 dist/host-*-package；
 *      docs/progress/electron-frozen.md §2）：默认档按冻结归档 loud SKIP（不判
 *      陈旧），复活/核验时用 --include-electron 严格档逐行比对（缺目录/旧摘要=
 *      陈旧）——冻结归档的陈旧不得卡住现役 Swift 发布门。

 * 语义（与 control-plane-freshness / build-smoke 同款豁免）：
 *   - 输入缺失（clean checkout、未 build 的环境）⇒ **loud SKIP**，不判红；
 *   - 产物在但与「从当前 src 重建/重算」的结果不一致 ⇒ **FAIL（陈旧）**，
 *     绝不自动修复（自动重建会让操作者以为产物被检查过，见
 *     build-smoke.test.ts:110-134）。
 * 退出码：0 无陈旧 / 1 有陈旧 / 2 用法错误。
 *   --self-test       负控：证明比对能抓到人为差异（仪表必须能失败）。
 *   --require-compare 严格档：一类产物都比不了（全 SKIP）即红；默认档下
 *                     clean checkout 的 SKIP 只 loud 打印、不判红。发布前用
 *                     严格档证明「确实比过」，不用 SKIP 冒充通过。
 *   --include-electron 复活/核验 Electron 冻结打包腿：对 dist/host-*-package
 *                     仍逐行比对构建清单（默认档把它们当冻结归档 loud SKIP）。
 *   --help            打印用法（exit 0）；未知参数 exit 2（拼错的开关绝不
 *                     静默退化成普通检查）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'
// The C4 mount-order table is the single source for the generated artifact set
// (shared with the upgrade touchpoint gate); the freshness gate imports it and
// never re-types the roster names.
import {
  EXPECTED_GENERATED_REMOTES,
  REMOTE_CLIENT_ARTIFACTS,
} from '../../../packages/renderer/scripts/typert-remote-contract.mjs'
import { HOST_PACKAGE_BUILD_ROWS } from '../../../packages/desktop/scripts/build-host-graph-package.mjs'
import {
  HOST_PACKAGE_REBUILD_COMMAND,
  WEB_DIST_ARTIFACT_ID,
  WEB_DIST_REBUILD_COMMAND,
  WEB_DIST_RELATIVE,
  formatManifestVerdict,
  hostPackageArtifactId,
  hostPackageInputFiles,
  hostPackageToolVersion,
  sha256File,
  verifyBuildManifest,
  webDistInputFiles,
  webDistToolVersion,
  writeBuildManifest,
} from '../../../packages/desktop/scripts/build-manifest.mjs'
import {
  artifactFreshnessSummary,
  freshnessGuardIds,
  validateArtifactFreshnessRegistry,
} from './artifact-freshness-registry.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const results = []
const note = (id, status, detail = '') => results.push({ id, status, detail })

const sameBytes = (a, b) => {
  try {
    return readFileSync(a).equals(readFileSync(b))
  } catch {
    return false
  }
}

/**
 * The shape esbuild writes for an inlined module comment: `// <relative path>`
 * ending in a source extension. `canonRungs` uses this shape only to decide
 * which lines may have their `../` runs collapsed; it does not probe the
 * filesystem (the gateway compare runs the in-place and staged builds from the
 * same source tree, so the path tail is the only unstable part). A line that is
 * ordinary bundle content is left alone unless it happens to match the same
 * shape; the previous stricter per-file canonicalizer was only needed by the
 * retired mobile bundle check.
 */
const MODULE_COMMENT_LINE = /^\/\/ (.+\.(?:ts|tsx|js|jsx|mjs|cjs|css))$/

/**
 * Line-wise rung canonicalization for the gateway bundle compare. The staged
 * build reaches the pinned tree through a temp dir and on some platforms (macOS
 * `/var` -> `/private/var`, a symlinked worktree) spells a different number of
 * up-level rungs than the in-place build, so runs of `../` collapse to one
 * token — but ONLY on lines that parse as module comments. The previous
 * whole-text `replace(/(?:\.\.\/)+/gu, '@up@/')` also rewrote `../` runs inside
 * code strings, so a genuine content difference could hide behind it.
 * @param {string} line
 * @returns {string}
 */
export function canonRungs(line) {
  if (!MODULE_COMMENT_LINE.test(line)) return line
  return line.replace(/(?:\.\.\/)+/gu, '@up@/')
}

/** 2. preload.cjs：tsc -p tsconfig.preload.build.json --outDir <tmp> 后比对。 */
function checkPreload() {
  const dist = join(ROOT, 'packages', 'desktop', 'dist', 'preload.cjs')
  if (!existsSync(dist)) {
    note('desktop/preload.cjs', 'skip', '未构建（无 dist/preload.cjs）')
    return
  }
  const work = mkdtempSync(join(tmpdir(), 'dsh-preload-fresh-'))
  try {
    execFileSync(
      process.execPath,
      [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.preload.build.json', '--outDir', work],
      { cwd: join(ROOT, 'packages', 'desktop'), stdio: 'pipe' },
    )
    const emitted = join(work, 'electron', 'preload.cjs')
    if (!existsSync(emitted)) {
      note('desktop/preload.cjs', 'skip', 'tsc 未产出 preload.cjs（配置变了？）')
      return
    }
    if (!sameBytes(emitted, dist))
      note(
        'desktop/preload.cjs',
        'stale',
        '与 preload.cts 的编译结果不一致（重建：pnpm --filter @dsh-chamber/desktop run build:preload）',
      )
    else note('desktop/preload.cjs', 'ok', '与 preload.cts 编译结果逐字节一致')
  } catch (error) {
    note('desktop/preload.cjs', 'skip', 'tsc 不可用：' + String(error.message ?? error).split('\n')[0])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/**
 * Pure set verdict for the generated tree:
 *  - the relative complements BOTH ways must be empty (a stale artifact the
 *    rerun did not produce is a removal; an artifact the snapshot never had is
 *    an addition),
 *  - each C4 roster entry must emit its runtime and declaration files at the
 *    expected paths.
 * @param {readonly string[]} before - relative paths in the pre-rerun snapshot.
 * @param {readonly string[]} after - relative paths after the rerun.
 * @param {readonly string[]} roster - package names of the C4 contract.
 */
function generatedTreeVerdict(before, after, roster = EXPECTED_GENERATED_REMOTES) {
  const beforeSet = new Set(before)
  const afterSet = new Set(after)
  const expected = new Set(
    roster.flatMap(name =>
      Object.values(REMOTE_CLIENT_ARTIFACTS).map(file => name.slice('@deepseek-ai/'.length) + '/' + file),
    ),
  )
  const added = after.filter(file => !beforeSet.has(file))
  const removed = before.filter(file => !afterSet.has(file))
  const missing = [...expected].filter(file => !afterSet.has(file))
  const unexpected = after.filter(file => !expected.has(file))
  const stale = added.length > 0 || removed.length > 0 || missing.length > 0 || unexpected.length > 0
  return { added, removed, missing, unexpected, stale }
}

/** Generate in a private tree. A second verifier or a concurrent Vite reader
 * must never see its inputs removed, even if the generator is interrupted. */
export function compareGeneratedTree(tree, generator, roster = EXPECTED_GENERATED_REMOTES) {
  const work = mkdtempSync(join(tmpdir(), 'dsh-typert-fresh-'))
  try {
    execFileSync(process.execPath, [generator, '--scratch', work], { cwd: ROOT, stdio: 'pipe' })
    const staged = join(work, 'typert')
    const files = dir =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter(entry => !entry.isDirectory())
        .map(entry => relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
        .sort()
    const before = files(tree)
    const now = files(staged)
    const verdict = generatedTreeVerdict(before, now, roster)
    const changed = now.filter(file => !sameBytes(join(tree, file), join(staged, file)))
    const details = []
    if (verdict.added.length > 0) details.push('重跑多出：' + verdict.added.slice(0, 5).join(', '))
    if (verdict.removed.length > 0) details.push('重跑未产出（旧残留）：' + verdict.removed.slice(0, 5).join(', '))
    if (verdict.missing.length > 0) details.push('缺少清单中的产物：' + verdict.missing.slice(0, 5).join(', '))
    if (verdict.unexpected.length > 0) details.push('生成了清单外产物：' + verdict.unexpected.slice(0, 5).join(', '))
    if (changed.length > 0) details.push('内容不一致：' + changed.slice(0, 5).join(', '))
    return { count: before.length, details }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function checkGenerated() {
  const tree = join(ROOT, 'packages', 'renderer', 'src', 'generated', 'typert')
  if (!existsSync(tree)) {
    note('renderer/src/generated/typert', 'skip', '未生成（无 src/generated/typert）')
    return
  }
  try {
    const generator = join(ROOT, 'packages', 'renderer', 'scripts', 'gen-typert-remotes.mjs')
    const { count, details } = compareGeneratedTree(tree, generator)
    if (details.length > 0) {
      note('renderer/src/generated/typert', 'stale', details.join('；') + '（重建：pnpm run build:renderer）')
    } else {
      note('renderer/src/generated/typert', 'ok', count + ' 个生成文件与重跑结果一致（集合与 C4 roster 一致）')
    }
  } catch (error) {
    note('renderer/src/generated/typert', 'stale', '已有产物无法复验：' + String(error.message ?? error).split('\n')[0])
  }
}

/** 4. gateway/dist/index.js：用包自己的 build.mjs 在临时副本里重建后逐字节比对。 */
function checkGatewayDist() {
  const dist = join(ROOT, 'packages', 'gateway', 'dist', 'index.js')
  if (!existsSync(dist)) {
    note('gateway/dist/index.js', 'skip', '未构建（无 dist/index.js）（重建：pnpm run build:gateway）')
    return
  }
  const pkgDir = join(ROOT, 'packages', 'gateway')
  const prerequisites = [
    join(pkgDir, 'node_modules', 'pnpm', 'package.json'),
    join(pkgDir, 'node_modules', 'esbuild', 'package.json'),
  ]
  const missingPrerequisite = prerequisites.find(path => !existsSync(path))
  if (missingPrerequisite !== undefined) {
    note(
      'gateway/dist/index.js',
      'skip',
      '重建前置缺失：' + relative(ROOT, missingPrerequisite) + '（重建：pnpm run build:gateway）',
    )
    return
  }
  // Stage a copy of the package so the package's OWN build script (single
  // source of the build recipe) runs unmodified but writes into the temp tree.
  // build.mjs derives packageDir from its own location, so package.json,
  // scripts/build.mjs and src are copied while node_modules is symlinked. The
  // pnpm copy the script makes stays in temp; the working tree is never written.
  const work = mkdtempSync(join(tmpdir(), 'dsh-gateway-fresh-'))
  try {
    const stage = join(work, 'gateway')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    mkdirSync(join(stage, 'scripts'), { recursive: true })
    cpSync(join(pkgDir, 'package.json'), join(stage, 'package.json'))
    cpSync(join(pkgDir, 'scripts', 'build.mjs'), join(stage, 'scripts', 'build.mjs'))
    cpSync(join(pkgDir, 'src'), join(stage, 'src'), { recursive: true })
    symlinkSync(join(pkgDir, 'node_modules'), join(stage, 'node_modules'), linkType)
    const result = spawnSync(process.execPath, [join(stage, 'scripts', 'build.mjs')], { cwd: stage, stdio: 'pipe' })
    if (result.status !== 0) {
      const lines = String(result.stderr ?? '')
        .trim()
        .split('\n')
      const detail = lines[lines.length - 1]
      note('gateway/dist/index.js', 'skip', '重建不可用：' + (detail === '' ? 'exit ' + String(result.status) : detail))
      return
    }
    // esbuild prints module comments as paths relative to the process cwd. The
    // in-place build (pnpm --filter @dsh-chamber/gateway run build) runs with
    // cwd = packages/gateway, so rebase the staged bundle back to that spelling:
    // repo-root prefix -> '../../..', then '<root>/packages/<x>' -> '../<x>'.
    // Both roots go through realpathSync: mkdtemp lives under a symlinked temp
    // dir on macOS (/var -> /private/var), and esbuild spells module comments
    // against the real path — a non-realpath relative() misses by one rung and
    // every comment compares as different (probe: 71 false diffs).
    const inPlaceRoot = relative(pkgDir, ROOT)
    const stagedRoot = relative(realpathSync(stage), realpathSync(ROOT))
    // Belt and braces for a platform that still spells the roots differently:
    // collapse RUNG RUNS on module-comment lines only (canonRungs). The module
    // list, every referenced file and all code still compare byte for byte, and
    // code strings are never rewritten, so a stale bundle cannot hide here.
    const canonicalRungs = text => text.split('\n').map(canonRungs).join('\n')
    let rebuilt = readFileSync(join(stage, 'dist', 'index.js'), 'utf8')
    if (stagedRoot !== inPlaceRoot) rebuilt = rebuilt.split(stagedRoot).join(inPlaceRoot)
    rebuilt = canonicalRungs(rebuilt.split(inPlaceRoot + '/packages/').join('../../'))
    const onDisk = canonicalRungs(readFileSync(dist, 'utf8'))
    if (rebuilt !== onDisk) {
      note('gateway/dist/index.js', 'stale', '与 src 重建结果不一致（重建：pnpm run build:gateway）')
    } else {
      note('gateway/dist/index.js', 'ok', '与 src 重建逐字节一致')
    }
  } catch (error) {
    note('gateway/dist/index.js', 'skip', '重建不可用：' + String(error.message ?? error).split('\n')[0])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/**
 * 4. G3：packages/desktop/dist/web/** —— 读构建清单（.build-manifest.json）并与
 * 当前输入集/输出指纹比对。目录缺失 = 未构建 ⇒ loud SKIP（clean checkout 正常态）；
 * 清单缺失/输入漂移/产物漂移 ⇒ 陈旧（绝不自动重建）。
 */
function checkWebDistBuildManifest() {
  const dir = join(ROOT, WEB_DIST_RELATIVE)
  const rebuild = WEB_DIST_REBUILD_COMMAND
  if (!existsSync(dir)) {
    note('desktop/dist/web', 'skip', '未构建（无 packages/desktop/dist/web）（重建：' + rebuild + '）')
    return
  }
  try {
    const verdict = verifyBuildManifest(dir, {
      artifactId: WEB_DIST_ARTIFACT_ID,
      inputs: webDistInputFiles({ root: ROOT }),
      toolVersion: webDistToolVersion({ root: ROOT }),
      rebuildCommand: rebuild,
    })
    if (verdict.status === 'stale') {
      note('desktop/dist/web', 'stale', formatManifestVerdict(verdict, rebuild))
      return
    }
    note(
      'desktop/dist/web',
      'ok',
      '构建清单一致（' +
        String(verdict.manifest.inputsCount) +
        ' 输入 / ' +
        String(verdict.manifest.outputs.length) +
        ' 输出）',
    )
  } catch (error) {
    note(
      'desktop/dist/web',
      'stale',
      '无法重算输入集：' + String(error.message ?? error).split('\n')[0] + '（重建：' + rebuild + '）',
    )
  }
}

/**
 * 第 5 类的冻结归档判据（纯函数；--self-test 与单测直接断言两侧）。默认档把
 * Electron 冻结腿的打包副本当冻结归档 loud SKIP：它们不是 Swift 出货产物
 * （design 25 §3.2：sidecar 读 packages/dsh-chamber-seed-* 现役目录），陈旧不得
 * 卡住现役发布门；复活/核验 Electron 打包腿时 --include-electron 恢复逐行比对。
 * 两个分支都必须发射同一个 note id（G2 双向锁步），这里只决定走哪一支。
 * @param {{ includeElectron?: boolean }} [options]
 * @returns {{ compare: boolean, detail: string }}
 */
export function hostPackageFreshnessArm({ includeElectron = false } = {}) {
  if (includeElectron) return { compare: true, detail: '' }
  return {
    compare: false,
    detail:
      'Electron 冻结腿的打包副本（docs/progress/electron-frozen.md §2；design 25 §3.2：' +
      'Swift sidecar 读 packages/dsh-chamber-seed-* 现役目录、不读本副本）——按冻结归档 SKIP，' +
      '不判陈旧；复活/核验时用 --include-electron 严格档逐行比对（缺目录/旧摘要=陈旧）',
  }
}

/**
 * 5. G3：packages/desktop/dist/host-*-package/** —— 逐行读构建清单比对（行集不得
 * 缩水：只要有一个目录在场，缺目录/旧摘要都判陈旧）。全部缺失 = 未构建 ⇒ SKIP。
 * 默认档走冻结归档 SKIP（见 hostPackageFreshnessArm）；--include-electron 才是
 * 原逐行比对。
 * @param {{ includeElectron?: boolean }} [options]
 */
function checkHostPackageBuildManifests({ includeElectron = false } = {}) {
  const arm = hostPackageFreshnessArm({ includeElectron })
  if (!arm.compare) {
    note('desktop/dist/host-*-package', 'skip', arm.detail)
    return
  }
  const rebuild = HOST_PACKAGE_REBUILD_COMMAND
  const desktopDir = join(ROOT, 'packages', 'desktop')
  const rows = HOST_PACKAGE_BUILD_ROWS.map(row => ({ row, dir: join(desktopDir, 'dist', basename(row.outDir)) }))
  const present = rows.filter(entry => existsSync(entry.dir))
  if (present.length === 0) {
    note('desktop/dist/host-*-package', 'skip', '未构建（无 dist/host-*-package）（重建：' + rebuild + '）')
    return
  }
  const problems = []
  for (const entry of rows) {
    if (!existsSync(entry.dir)) {
      problems.push('缺目录 ' + basename(entry.dir))
      continue
    }
    try {
      const verdict = verifyBuildManifest(entry.dir, {
        artifactId: hostPackageArtifactId(entry.dir),
        inputs: hostPackageInputFiles(entry.row.sourceDir, { root: ROOT }),
        toolVersion: hostPackageToolVersion(),
        rebuildCommand: rebuild,
      })
      if (verdict.status === 'stale') problems.push(entry.row.label + '：' + verdict.problems.join('；'))
    } catch (error) {
      problems.push(entry.row.label + '：无法重算输入集：' + String(error.message ?? error).split('\n')[0])
    }
  }
  if (problems.length > 0) note('desktop/dist/host-*-package', 'stale', formatManifestVerdict({ problems }, rebuild))
  else note('desktop/dist/host-*-package', 'ok', rows.length + ' 个 host 包产物的构建清单一致')
}

/** 用法（--help 与未知参数都打印它）。 */
const USAGE = [
  '用法: node scripts/gates/checks/verify-artifact-freshness.mjs [--require-compare] [--include-electron] [--self-test]',
  '',
  '  无参数           比对已构建的 preload / typert / gateway dist / dist-web 构建清单；',
  '                    dist/host-*-package 属 Electron 冻结归档，默认档 loud SKIP。',
  '  --require-compare 严格档：一类产物都比不了（全 SKIP，例如 clean checkout）即红；',
  '                    用于必须证明「比过」的场合；默认档下 SKIP 只 loud 打印、不判红。',
  '  --include-electron 复活/核验 Electron 冻结打包腿：仍逐行比对 dist/host-*-package',
  '                    构建清单（缺目录/旧摘要=陈旧），默认档不比对。',
  '  --self-test       负控：证明比对能抓到人为差异，exit 0/1。',
  '  --help            打印本用法，exit 0。',
  '未知参数 = exit 2（拼错的参数绝不能静默退化成普通检查）。',
].join('\n')

/**
 * 汇总判定（纯函数，main 与负控共用）：比较过几类（ok/stale 都算比过）、跳过
 * 几类、陈旧几类、严格档是否失败。--require-compare 的语义是「一类都比不了即
 * 红」：全 SKIP 常见于 clean checkout / 未 build 的环境，默认档 loud SKIP 不判
 * 红；发布前的严格档必须证明「比过」，不能拿 SKIP 冒充通过。
 * @param {readonly { status: string }[]} results - note() 收集的判定。
 * @param {{ requireCompare?: boolean }} [options] - 严格档开关。
 * @returns {{ compared: number, skipped: number, stale: number, strictFailure: boolean }}
 */
export function summarizeResults(results, { requireCompare = false } = {}) {
  const compared = results.filter(result => result.status === 'ok' || result.status === 'stale').length
  const skipped = results.filter(result => result.status === 'skip').length
  const stale = results.filter(result => result.status === 'stale').length
  return { compared, skipped, stale, strictFailure: requireCompare && compared === 0 }
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE)
    return
  }
  const unknown = argv.filter(
    argument => !['--require-compare', '--include-electron', '--self-test'].includes(argument),
  )
  if (unknown.length > 0) {
    console.error('artifact-freshness: 未知参数 ' + unknown.join(' '))
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  const requireCompare = argv.includes('--require-compare')
  const includeElectron = argv.includes('--include-electron')
  // G2/G8: the registry is validated before anything is compared — an artifact
  // without a guard or a signed exemption fails the gate even on a clean tree.
  const registryProblems = validateArtifactFreshnessRegistry()
  if (registryProblems.length > 0) {
    for (const problem of registryProblems) console.error('artifact-freshness registry: ' + problem)
    console.error('artifact freshness: G2/G8 登记表不合法（见上）')
    process.exit(1)
  }
  if (argv.includes('--self-test')) {
    const a = join(tmpdir(), 'dsh-fresh-a-' + process.pid)
    const b = join(tmpdir(), 'dsh-fresh-b-' + process.pid)
    cpSync(join(ROOT, 'package.json'), a)
    cpSync(join(ROOT, 'package.json'), b)
    const identical = sameBytes(a, b)
    execFileSync(process.execPath, [
      '-e',
      'require("node:fs").appendFileSync(process.argv[1], String.fromCharCode(10))',
      b,
    ])
    const detected = !sameBytes(a, b)
    rmSync(a, { force: true })
    rmSync(b, { force: true })
    // Set arm (the checkGenerated instrument): an EXTRA artifact the rerun does
    // not emit must read as stale (removed), a missing one as stale too, and the
    // output names and directories must match the roster.
    const roster = ['@deepseek-ai/dsh-a', '@deepseek-ai/dsh-b']
    const emitted = [
      'dsh-a/typert.remote-client.js',
      'dsh-a/typert.remote-client.d.ts',
      'dsh-b/typert.remote-client.js',
      'dsh-b/typert.remote-client.d.ts',
    ]
    const clean = generatedTreeVerdict(emitted, emitted, roster)
    const extra = generatedTreeVerdict([...emitted, 'dsh-stale/f.js'], emitted, roster)
    const missing = generatedTreeVerdict(emitted, emitted.slice(0, -1), roster)
    const wrongOutput = [...emitted.slice(0, -1), 'dsh-b/wrong.d.ts']
    const wrongName = generatedTreeVerdict(wrongOutput, wrongOutput, roster)
    const setArm =
      clean.stale === false &&
      extra.stale &&
      extra.removed.length === 1 &&
      extra.added.length === 0 &&
      missing.stale &&
      missing.missing.length === 1 &&
      wrongName.stale &&
      wrongName.missing.length === 1 &&
      wrongName.unexpected.length === 1
    // Strict arm (the --require-compare instrument): an all-SKIP result set must
    // read as a failure, one compared class must not.
    const strictArm =
      summarizeResults([{ status: 'skip' }, { status: 'skip' }], { requireCompare: true }).strictFailure &&
      !summarizeResults([{ status: 'ok' }], { requireCompare: true }).strictFailure
    // G3 arm (the build-manifest instrument): a manifest written for a fixture
    // artifact must read ok; a mutated output OR a mutated input must read
    // stale. Same negative-control discipline as the arms above: the new
    // comparison must be shown able to fail.
    const manifestWork = mkdtempSync(join(tmpdir(), 'dsh-fresh-manifest-'))
    let manifestArm = false
    try {
      const artifact = join(manifestWork, 'artifact')
      mkdirSync(artifact, { recursive: true })
      writeFileSync(join(artifact, 'index.html'), 'html\n')
      writeFileSync(join(manifestWork, 'src.txt'), 'source\n')
      const currentInputs = () => [
        { path: 'src.txt', bytes: 7, sha256: sha256File(join(manifestWork, 'src.txt')), mtimeMs: Date.now() },
      ]
      const expected = {
        artifactId: 'fixture/artifact',
        inputs: currentInputs(),
        toolVersion: 'fixture/1',
        rebuildCommand: 'pnpm run build:renderer',
      }
      writeBuildManifest(artifact, {
        artifactId: expected.artifactId,
        inputs: expected.inputs,
        toolVersion: expected.toolVersion,
      })
      const ok = verifyBuildManifest(artifact, expected).status === 'ok'
      writeFileSync(join(artifact, 'index.html'), 'mutated\n')
      const outputDrift = verifyBuildManifest(artifact, expected).status === 'stale'
      writeFileSync(join(manifestWork, 'src.txt'), 'source-2\n')
      const inputDrift = verifyBuildManifest(artifact, { ...expected, inputs: currentInputs() }).status === 'stale'
      manifestArm = ok && outputDrift && inputDrift
    } finally {
      rmSync(manifestWork, { recursive: true, force: true })
    }
    // Electron-frozen arm (the --include-electron instrument): the default must
    // read as a loud frozen-archive SKIP naming the revival flag (same note id),
    // and --include-electron must still compare — the frozen default may not turn
    // into a silent pass, nor may the strict arm stop judging staleness.
    const electronFrozen = hostPackageFreshnessArm()
    const electronStrict = hostPackageFreshnessArm({ includeElectron: true })
    const electronArm =
      electronFrozen.compare === false &&
      /冻结归档/.test(electronFrozen.detail) &&
      /--include-electron/.test(electronFrozen.detail) &&
      /缺目录\/旧摘要/.test(electronFrozen.detail) &&
      electronStrict.compare === true
    const selfTestOk = identical && detected && setArm && strictArm && manifestArm && electronArm
    console.log(
      'artifact-freshness self-test: ' +
        (selfTestOk
          ? 'ok（同内容=一致，追加一字节=陈旧，多余/缺失/错名产物=陈旧，全 SKIP 严格档=红，构建清单输出/输入漂移=陈旧，冻结归档默认 SKIP/--include-electron 比对）'
          : 'FAIL'),
    )
    process.exit(selfTestOk ? 0 : 1)
  }
  console.log('  ' + artifactFreshnessSummary())
  checkPreload()
  checkGenerated()
  checkGatewayDist()
  checkWebDistBuildManifest()
  checkHostPackageBuildManifests({ includeElectron })
  // G2 two-way lockstep: every freshness id the registry claims must have been
  // observed by a note() here, and every observed id must be registered — adding a
  // comparison without registering it (or vice versa) fails the gate.
  const observedIds = new Set(results.map(result => result.id))
  const registeredIds = new Set(freshnessGuardIds())
  for (const id of registeredIds) {
    if (!observedIds.has(id)) {
      console.error('artifact freshness: G2 登记的 freshness id ' + id + ' 没有被本门观测（登记表与实现失步）')
      process.exit(1)
    }
  }
  for (const id of observedIds) {
    if (!registeredIds.has(id)) {
      console.error('artifact freshness: 本门观测到 ' + id + '，但 G2/G8 登记表未登记（新增比较必须同批登记）')
      process.exit(1)
    }
  }
  for (const result of results) {
    const tag = result.status === 'ok' ? 'OK   ' : result.status === 'skip' ? 'SKIP ' : 'STALE'
    console.log('  ' + tag + ' ' + result.id + (result.detail ? ' — ' + result.detail : ''))
  }
  const summary = summarizeResults(results, { requireCompare })
  if (summary.stale > 0) {
    console.error(
      'artifact freshness: ' +
        summary.stale +
        ' 类产物陈旧或缺失（比较 ' +
        summary.compared +
        ' 类 / 跳过 ' +
        summary.skipped +
        ' 类无法比对；缺失类先跑 pnpm run build:artifacts）',
    )
    process.exit(1)
  }
  if (summary.strictFailure) {
    console.error(
      'artifact freshness: --require-compare 要求至少比较一类产物，但全部 ' +
        summary.skipped +
        ' 类都 SKIP（未 build 的环境——先跑 pnpm run build:artifacts）',
    )
    process.exit(1)
  }
  console.log(
    'artifact freshness: 全部已构建产物与当前 src 一致（比较 ' +
      summary.compared +
      ' 类 / 跳过 ' +
      summary.skipped +
      ' 类无法比对）',
  )
}

const entry = process.argv[1]
if (isCliEntry(import.meta.url, entry)) await main(process.argv.slice(2))
