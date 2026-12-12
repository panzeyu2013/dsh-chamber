#!/usr/bin/env node
/**
 * apply-pin.mjs — the single WRITER for the dsh runtime-line pin derivatives.
 *
 * One pin is a two-line fact (source line = harness.commit, runtime line = the refreshed
 * `packages/desktop/vendor/dsh/pnpm-lock.yaml`) plus hand-copied derivative literals. This
 * script writes that derivative set in ONE transaction: `--write` acquires the shared
 * `vendor/.vendor-update.lock` BEFORE reading any pin input (the read side of the pin
 * transaction is serialized with update-vendor.mjs too), prechecks every target line
 * (unique match, expected current value), refuses to write anything when the runtime line
 * has not been refreshed yet, and then rewrites each file through a same-directory temp
 * file + rename. The runtime lockfile must resolve to the target in BOTH its `specifier`
 * and `version` line (a `version` carrying the `(hash)` suffix is accepted); a stale
 * `specifier`/`version` refuses before any write. A failed multi-file write restores every
 * target already written from its in-memory snapshot and reports the touched files (a
 * rollback failure says a half pin may remain). It is idempotent and never touches the
 * runtime single source itself (bundle:dsh owns the lockfile).
 *
 * Writes (the current, deliberately minimal derivative set):
 *   1. .github/workflows/release.yml                    release workflow env
 *   2. scripts/install-gateway.sh                       installer fallback default
 *   3. packages/gateway/package.json                    dshAnchorVersion
 *   4. packages/dsh-client-connection/package.json      fork copy version
 *   5. packages/dsh-client-web/package.json             fork copy version
 *   6. packages/dsh-api-gateway/package.json            fork copy version
 *   7. packages/desktop/primary-runtime-lock.json        provenance.upstreamCommit
 *
 * The table below is the ONE pin-derivative table: the upgrade pipeline imports it for
 * its dry-run diff, `pin-anchor-facts.mjs` derives C10's REQUIRED/ALLOWED views from it,
 * and `apply-pin-check.mjs` is the CI/local hard gate. The writer itself never judges —
 * the gates stay independent.
 *
 * Read-only inputs (validated, never written):
 *   - harness.commit                              source line (update-vendor.mjs writes it)
 *   - packages/desktop/vendor/dsh/pnpm-lock.yaml  runtime single source (bundle:dsh)
 *   - vendor/harness-checkout git tag             resolved commit, when the tag is local
 *
 * Usage:
 *   node scripts/upstream/pin/apply-pin.mjs --check <tag> [--commit <sha>] [--runtime-version <v>]
 *   node scripts/upstream/pin/apply-pin.mjs --write <tag> [--commit <sha>] [--runtime-version <v>]
 *
 *   <tag>                 dsh-vX.Y.Z-(alpha|beta|rc).N (must already be fetched/checked out)
 *   --check               read-only; exit 1 when any derivative is pending or a precondition fails
 *   --write               write every pending derivative after a full preflight
 *   --commit <sha>        expected 40-hex source commit (default: harness.commit)
 *   --runtime-version <v> expected runtime version (default: derived from <tag>)
 *   --help / -h           print this usage
 *
 * Exit codes: 0 aligned/written · 1 pending or a failed precondition · 2 usage error.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Repository root (this file lives in scripts/upstream/pin/). */
export const ROOT = join(HERE, '../../..')

/** Tag shape shared with update-vendor.mjs / pin-upgrade-pipeline.mjs; the version is the tag suffix. */
export const TAG_RE = /^dsh-v(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)$/u

/** The runtime single source (bundle:dsh regenerates it and commits it). */
export const RUNTIME_LOCK = 'packages/desktop/vendor/dsh/pnpm-lock.yaml'

/** The source-line declaration (update-vendor.mjs rewrites it from the submodule HEAD). */
export const HARNESS_COMMIT = 'harness.commit'

/**
 * The shared pin-transaction lock (the SAME directory update-vendor.mjs holds): one pin
 * transaction may not interleave the source-line upgrade with a derivative write.
 */
export const VENDOR_LOCK = 'vendor/.vendor-update.lock'

/** The `@deepseek-ai/dsh` record in the runtime lock (the same shape C10 reads). */
const RUNTIME_LOCK_ENTRY_RE = /'@deepseek-ai\/dsh':\n\s+specifier: (\S+)\n\s+version: (\S+)/u

const VERSION_PATTERN = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u
const COMMIT_PATTERN = /^[0-9a-f]{40}$/u

/**
 * The derivative table. `kind` selects the expected value:
 *  - 'version': the target runtime version (the tag suffix);
 *  - 'commit':  the source-line commit (harness.commit).
 * Each pattern must match EXACTLY ONE line and one occurrence of the captured value;
 * anything else is refused because a blind rewrite would be ambiguous.
 */
export const PIN_TARGETS = Object.freeze([
  {
    id: 'release-workflow-env',
    kind: 'version',
    file: '.github/workflows/release.yml',
    label: 'release workflow env（DSH_CHAMBER_DSH_VERSION）',
    pattern: /^ {2}DSH_CHAMBER_DSH_VERSION: (\S+)$/mu,
  },
  {
    id: 'install-gateway-default',
    kind: 'version',
    file: 'scripts/install-gateway.sh',
    label: 'gateway 安装器回退默认值',
    pattern: /^DSH_CHAMBER_DSH_VERSION="\$\{DSH_CHAMBER_DSH_VERSION:-([^}]+)\}"$/mu,
  },
  {
    id: 'gateway-anchor-version',
    kind: 'version',
    file: 'packages/gateway/package.json',
    label: 'gateway 包 dshAnchorVersion',
    pattern: /^ {2}"dshAnchorVersion": "([^"]+)",$/mu,
  },

  {
    id: 'fork-dsh-client-connection',
    kind: 'version',
    file: 'packages/dsh-client-connection/package.json',
    label: 'fork 副本 dsh-client-connection 版本',
    pattern: /^ {2}"version": "([^"]+)",$/mu,
  },
  {
    id: 'fork-dsh-client-web',
    kind: 'version',
    file: 'packages/dsh-client-web/package.json',
    label: 'fork 副本 dsh-client-web 版本',
    pattern: /^ {2}"version": "([^"]+)",$/mu,
  },
  {
    id: 'fork-dsh-api-gateway',
    kind: 'version',
    file: 'packages/dsh-api-gateway/package.json',
    label: 'fork 副本 dsh-api-gateway 版本',
    pattern: /^ {2}"version": "([^"]+)",$/mu,
  },
  {
    id: 'primary-runtime-provenance',
    kind: 'commit',
    file: 'packages/desktop/primary-runtime-lock.json',
    label: 'primary-runtime-lock provenance.upstreamCommit',
    pattern: /^ {4}"upstreamCommit": "([0-9a-f]{40})",$/mu,
  },
])

/** Derive the target runtime version from a tag; null when the tag shape is invalid. */
export function versionFromTag(tag) {
  if (typeof tag !== 'string') return null
  const match = TAG_RE.exec(tag)
  return match === null ? null : match[1]
}

/** Read the 40-hex source commit from harness.commit (comment lines are ignored). */
export function readHarnessCommit(text) {
  const match = /^([0-9a-f]{40})$/mu.exec(text)
  return match === null ? null : match[1]
}

/** Read the runtime-lock `@deepseek-ai/dsh` record; null when the file/shape is absent. */
export function readRuntimeLock(text) {
  const match = RUNTIME_LOCK_ENTRY_RE.exec(text)
  return match === null ? null : { specifier: match[1], version: match[2] }
}

/** Resolve a local tag to its commit through the submodule; null when git/tag is unavailable. */
export function resolveTagCommit(root, tag) {
  const result = spawnSync(
    'git',
    [
      '-C',
      join(root, 'vendor', 'harness-checkout'),
      'rev-parse',
      '--verify',
      '--quiet',
      'refs/tags/' + tag + '^{commit}',
    ],
    { encoding: 'utf8' },
  )
  if (result.status !== 0 || typeof result.stdout !== 'string') return null
  const sha = result.stdout.trim()
  return COMMIT_PATTERN.test(sha) ? sha : null
}

/** Turn every non-global line pattern into a global twin for the "exactly one line" check. */
function globalOf(pattern) {
  const flags = new Set(pattern.flags)
  flags.add('g')
  return new RegExp(pattern.source, [...flags].join(''))
}

/**
 * Locate one target line and derive its rewritten form. Never guesses: a zero/multi-line
 * match or a value occurrence count other than one is refused with a reason.
 * @returns {{ok: true, current: string, lineNumber: number, oldLine: string, newLine: string, aligned: boolean} | {ok: false, reason: string}}
 */
export function locateTarget(text, target, expected) {
  const matches = [...text.matchAll(globalOf(target.pattern))]
  if (matches.length === 0) {
    return { ok: false, reason: '目标行未命中（形状可能已变——先更新 PIN_TARGETS 并复核门禁）' }
  }
  if (matches.length > 1) {
    return { ok: false, reason: '目标行不唯一（命中 ' + matches.length + ' 行），拒绝盲写' }
  }
  const match = matches[0]
  const current = match[1]
  const line = match[0]
  if (line.split(current).length - 1 !== 1) {
    return { ok: false, reason: '目标行内值出现多次，无法安全定位：' + line.trim() }
  }
  const lineNumber = text.slice(0, match.index).split('\n').length
  return {
    ok: true,
    current,
    lineNumber,
    oldLine: line,
    newLine: line.replace(current, () => expected),
    index: match.index,
    aligned: current === expected,
  }
}

/** Same-directory temp file + rename so a reader never observes a partially written target. */
export function writeFileAtomic(file, content) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  try {
    const mode = existsSync(file) ? statSync(file).mode : undefined
    writeFileSync(tmp, content, mode === undefined ? undefined : { mode })
    renameSync(tmp, file)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * Run the pin transaction.
 * @param {object} input
 * @param {string} input.tag - dsh-vX.Y.Z-stage.N (already fetched)
 * @param {string} [input.commit] - expected source commit (default: harness.commit)
 * @param {string} [input.runtimeVersion] - expected runtime version (default: tag suffix)
 * @param {boolean} [input.write=false] - false = check only; true = write after full preflight
 * @param {boolean} [input.requireTag=false] - an unresolvable <tag> becomes a problem (apply-pin-check --require-tag)
 * @param {string} [input.root=ROOT]
 * @param {(rel: string) => string} [input.readFile]
 * @param {(tag: string) => string | null} [input.resolveCommit]
 * @param {(file: string, content: string) => void} [input.writeAtomic]
 * @returns {{ok: boolean, mode: 'check' | 'write', targetVersion: string, commit: string, runtimeLock: {specifier: string, version: string} | null, entries: object[], problems: string[], warnings: string[], pending: number, written: number, writtenFiles: string[], rolledBack: boolean}}
 */
/** Write-mode lock wrapper: acquire the shared pin lock BEFORE any input read, then delegate. */
export function applyPin(options) {
  if (!options.write) return applyPinUnlocked(options)
  const root = options.root ?? ROOT
  const lockDir = join(root, VENDOR_LOCK)
  try {
    mkdirSync(dirname(lockDir), { recursive: true })
    mkdirSync(lockDir)
  } catch (error) {
    return {
      ok: false,
      mode: 'write',
      targetVersion: versionFromTag(options.tag) ?? '',
      commit: '',
      runtimeLock: null,
      entries: [],
      warnings: [],
      pending: 0,
      written: 0,
      writtenFiles: [],
      rolledBack: false,
      problems: [
        error.code === 'EEXIST'
          ? 'pin 事务进行中（' + VENDOR_LOCK + ' 存在）：拒绝并发 --write；确认上次事务已结束后删除该目录再重试'
          : '无法获取写锁 ' + VENDOR_LOCK + '（' + error.message + '）',
      ],
    }
  }
  try {
    return applyPinUnlocked(options)
  } finally {
    rmSync(lockDir, { recursive: true, force: true })
  }
}

function applyPinUnlocked({
  tag,
  commit,
  runtimeVersion,
  write = false,
  requireTag = false,
  root = ROOT,
  readFile = rel => readFileSync(join(root, rel), 'utf8'),
  resolveCommit = value => resolveTagCommit(root, value),
  writeAtomic = writeFileAtomic,
}) {
  const problems = []
  const warnings = []
  const targetVersion = versionFromTag(tag)
  if (targetVersion === null) {
    return {
      ok: false,
      mode: write ? 'write' : 'check',
      targetVersion: '',
      commit: '',
      runtimeLock: null,
      entries: [],
      problems: ['tag 命名不合法: ' + String(tag) + '（须为 dsh-vX.Y.Z 或 dsh-vX.Y.Z-(alpha|beta|rc).N）'],
      warnings,
      pending: 0,
      written: 0,
      writtenFiles: [],
      rolledBack: false,
    }
  }
  if (runtimeVersion !== undefined && runtimeVersion !== targetVersion) {
    problems.push('--runtime-version ' + runtimeVersion + ' 与 tag 版本 ' + targetVersion + ' 不一致')
  }
  // Source line: harness.commit is the declaration update-vendor wrote; an explicit
  // --commit may only agree with it. A local tag, when resolvable, must agree too.
  let declaredCommit = ''
  try {
    declaredCommit = readHarnessCommit(readFile(HARNESS_COMMIT)) ?? ''
  } catch (error) {
    problems.push(HARNESS_COMMIT + ': 读取失败（' + error.message + '）')
  }
  if (declaredCommit === '') {
    problems.push(HARNESS_COMMIT + ': 未找到 40-hex 提交行')
  }
  // Tag verification is mandatory unless --commit explicitly takes over the source-line
  // identity. An unresolvable tag must never silently skip the check (a tag-less checkout or
  // CI runner would otherwise print a green --check without ever proving tag↔commit).
  let tagCommit = null
  if (commit !== undefined) {
    if (!COMMIT_PATTERN.test(commit)) {
      problems.push('--commit 必须是 40-hex 提交：' + commit)
    } else if (declaredCommit !== '' && commit !== declaredCommit) {
      problems.push('--commit ' + commit + ' 与 ' + HARNESS_COMMIT + ' 的 ' + declaredCommit + ' 不一致')
    }
    const resolved = resolveCommit(tag)
    if (resolved === null) {
      if (requireTag) {
        problems.push(
          'tag ' +
            tag +
            ' 无法在本地解析——--require-tag 要求 tag↔' +
            HARNESS_COMMIT +
            ' 交叉校验（先 fetch submodule tags，或去掉 --require-tag）',
        )
      } else {
        warnings.push(
          'tag ' +
            tag +
            ' 无法在本地解析——--commit 显式给定，跳过 tag↔' +
            HARNESS_COMMIT +
            ' 交叉校验（本次 tag 未验证）',
        )
      }
    } else {
      tagCommit = resolved
      if (tagCommit !== commit) {
        problems.push('tag ' + tag + ' 解析到 ' + tagCommit + '，与 --commit ' + commit + ' 不一致')
      }
    }
  } else {
    tagCommit = resolveCommit(tag)
    if (tagCommit === null) {
      problems.push(
        'tag ' +
          tag +
          ' 无法解析到提交（未 fetch / 无 git）：先跑 update-vendor.mjs，或显式 --commit <sha> 承担源提交校验；--check/--write 不再静默通过',
      )
    } else if (declaredCommit !== '' && tagCommit !== declaredCommit) {
      problems.push(
        'tag ' +
          tag +
          ' 解析到 ' +
          tagCommit +
          '，与 ' +
          HARNESS_COMMIT +
          ' 的 ' +
          declaredCommit +
          ' 不一致（先跑 update-vendor.mjs）',
      )
    }
  }
  const expectedCommit = commit ?? tagCommit ?? declaredCommit

  // Runtime line: the lockfile is the single source and must ALREADY resolve to the target
  // version (bundle:dsh --refresh-lockfile runs before this writer). Refusing here is what
  // prevents a half pin (anchors moved while the packaged runtime still resolves the old one).
  let runtimeLock = null
  try {
    runtimeLock = readRuntimeLock(readFile(RUNTIME_LOCK))
  } catch (error) {
    problems.push(RUNTIME_LOCK + ': 读取失败（' + error.message + '）')
  }
  if (runtimeLock === null) {
    if (!problems.some(problem => problem.startsWith(RUNTIME_LOCK + ':'))) {
      problems.push(RUNTIME_LOCK + ": 读不出 '@deepseek-ai/dsh' 的 specifier/version 行")
    }
  } else if (runtimeLock.specifier !== targetVersion) {
    problems.push(
      '运行期锁 ' +
        runtimeLock.specifier +
        ' ≠ 目标 ' +
        targetVersion +
        '——先跑 ' +
        'DSH_CHAMBER_DSH_VERSION=' +
        targetVersion +
        ' pnpm --filter @dsh-chamber/desktop run bundle:dsh -- --refresh-lockfile',
    )
  } else if (runtimeLock.version !== targetVersion && !runtimeLock.version.startsWith(targetVersion + '(')) {
    problems.push(
      '运行期锁 version ' +
        runtimeLock.version +
        ' 与目标 ' +
        targetVersion +
        ' 不一致（specifier 已对齐但 version 行仍旧）——重跑 ' +
        'DSH_CHAMBER_DSH_VERSION=' +
        targetVersion +
        ' pnpm --filter @dsh-chamber/desktop run bundle:dsh -- --force --refresh-lockfile',
    )
  }

  const entries = []
  for (const target of PIN_TARGETS) {
    let text
    try {
      text = readFile(target.file)
    } catch (error) {
      problems.push(target.file + ': 读取失败（' + error.message + '）')
      continue
    }
    const expected = target.kind === 'version' ? targetVersion : expectedCommit
    if (target.kind === 'version' && !VERSION_PATTERN.test(expected)) {
      problems.push(target.file + ': 目标版本形态不合法（' + expected + '）')
      continue
    }
    if (target.kind === 'commit' && !COMMIT_PATTERN.test(expected)) {
      problems.push(target.file + ': 目标提交形态不合法（' + expected + '）')
      continue
    }
    const located = locateTarget(text, target, expected)
    if (!located.ok) {
      problems.push(target.file + ': ' + located.reason)
      continue
    }
    entries.push({ ...target, ...located, text })
  }
  const pendingEntries = entries.filter(entry => !entry.aligned)
  if (problems.length > 0) {
    return {
      ok: false,
      mode: write ? 'write' : 'check',
      targetVersion,
      commit: expectedCommit,
      runtimeLock,
      entries,
      problems,
      warnings,
      pending: pendingEntries.length,
      written: 0,
      writtenFiles: [],
      rolledBack: false,
    }
  }
  // Multi-file write with snapshot rollback: every target's original text is retained; on
  // the first write failure the files already written are restored from those snapshots and
  // the report lists exactly which files the attempt touched. A rollback failure is loud and
  // says a half pin may remain. (The temp+rename primitive makes the failing file itself
  // unmodified, so only prior targets need restoring.)
  const originalByFile = new Map(pendingEntries.map(entry => [entry.file, entry.text]))
  const writtenFiles = []
  let rolledBack = false
  if (write) {
    for (const entry of pendingEntries) {
      const nextText =
        entry.text.slice(0, entry.index) + entry.newLine + entry.text.slice(entry.index + entry.oldLine.length)
      try {
        writeAtomic(join(root, entry.file), nextText)
      } catch (error) {
        problems.push(
          '写入失败: ' +
            entry.file +
            '（' +
            error.message +
            '）；已写 ' +
            writtenFiles.length +
            ' 个文件，开始按快照回滚',
        )
        const rollbackFailures = []
        for (const file of [...writtenFiles].reverse()) {
          try {
            writeAtomic(join(root, file), originalByFile.get(file))
          } catch (rollbackError) {
            rollbackFailures.push(file + '（' + rollbackError.message + '）')
          }
        }
        rolledBack = rollbackFailures.length === 0
        if (!rolledBack) problems.push('回滚失败，可能留下半 pin：' + rollbackFailures.join('; '))
        return {
          ok: false,
          mode: 'write',
          targetVersion,
          commit: expectedCommit,
          runtimeLock,
          entries,
          problems,
          warnings,
          pending: rolledBack ? pendingEntries.length : 0,
          written: rolledBack ? 0 : writtenFiles.length,
          writtenFiles,
          rolledBack,
        }
      }
      writtenFiles.push(entry.file)
    }
  }
  return {
    ok: write || pendingEntries.length === 0,
    mode: write ? 'write' : 'check',
    targetVersion,
    commit: expectedCommit,
    runtimeLock,
    entries,
    problems,
    warnings,
    pending: write ? 0 : pendingEntries.length,
    written: writtenFiles.length,
    writtenFiles,
    rolledBack,
  }
}

export const USAGE = [
  '用法:',
  '  node scripts/upstream/pin/apply-pin.mjs --check <tag> [--commit <sha>] [--runtime-version <v>]',
  '  node scripts/upstream/pin/apply-pin.mjs --write <tag> [--commit <sha>] [--runtime-version <v>]',
  '',
  '  --check               只读：列出待写派生物；有任何 pending 或前置条件失败则 exit 1',
  '  --write               全量预检通过后写入所有待写派生物（逐文件 temp+rename；失败按快照回滚，幂等）',
  '  --commit <sha>        期望源码线提交（默认 harness.commit）',
  '  --runtime-version <v> 期望运行期版本（默认 tag 后缀）',
  '  --help / -h           打印本用法',
  '',
  '不写 packages/desktop/vendor/dsh/pnpm-lock.yaml（bundle:dsh 拥有）；运行期锁未刷新到目标版本时拒绝写。',
  '写腿与 update-vendor.mjs 共用 vendor/.vendor-update.lock（mkdir 原子取锁；并发 pin 事务被拒绝）。',
  'tag 必须可解析到提交，否则 --check/--write 记 problem（可用 --commit 显式承担源提交校验并留下“tag 未验证”警告；apply-pin-check --require-tag 把该警告升级为 problem）。',
].join('\n')

/**
 * Parse CLI arguments; problems are aggregated so main can exit 2 before touching files.
 * @param {string[]} argv
 * @returns {{tag: string|null, commit: string|undefined, runtimeVersion: string|undefined, check: boolean, write: boolean, help: boolean, problems: string[]}}
 */
export function parseArgs(argv) {
  const parsed = {
    tag: null,
    commit: undefined,
    runtimeVersion: undefined,
    check: false,
    write: false,
    help: false,
    problems: [],
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') {
      parsed.help = true
      continue
    }
    if (argument === '--check') {
      parsed.check = true
      continue
    }
    if (argument === '--write') {
      parsed.write = true
      continue
    }
    if (argument === '--commit' || argument === '--runtime-version') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('-')) {
        parsed.problems.push(argument + ' 需要一个值')
        continue
      }
      if (argument === '--commit') parsed.commit = value
      else parsed.runtimeVersion = value
      index += 1
      continue
    }
    if (argument.startsWith('-')) {
      parsed.problems.push('未知参数 ' + argument)
      continue
    }
    if (parsed.tag !== null) {
      parsed.problems.push('多余的位置参数 ' + argument + '（只接受一个 <tag>）')
      continue
    }
    parsed.tag = argument
  }
  if (!parsed.help && parsed.tag === null) parsed.problems.push('缺少 <tag> 参数（形如 dsh-vX.Y.Z-alpha.N）')
  if (!parsed.help && parsed.check === parsed.write) parsed.problems.push('必须且只能给一个模式：--check 或 --write')
  return parsed
}

/** Render one transaction report (no writes; the caller owns exit codes). */
export function renderResult(result, io = console) {
  const log = (line = '') => io.log(line)
  const error = line => io.error(line)
  log(
    '[apply-pin] ' +
      (result.mode === 'write' ? 'write' : 'check') +
      ' · 目标版本 ' +
      result.targetVersion +
      ' · 源码提交 ' +
      result.commit,
  )
  if (result.runtimeLock !== null) {
    const state = result.runtimeLock.specifier === result.targetVersion ? '✓ 已刷新' : '✗ 未刷新'
    log('[apply-pin] 运行期锁: ' + result.runtimeLock.specifier + '（' + state + '）')
  }
  for (const entry of result.entries) {
    const state = entry.aligned ? '✓' : result.mode === 'write' ? '→ 写入' : '✗ 待写'
    log(
      '  ' + state + ' ' + entry.file + ':' + entry.lineNumber + ' · ' + entry.label + '（当前 ' + entry.current + '）',
    )
  }
  for (const warning of result.warnings) log('⚠ [apply-pin] ' + warning)
  for (const problem of result.problems) error('✗ [apply-pin] ' + problem)
  if (result.mode === 'write') {
    if (result.writtenFiles.length > 0 && result.problems.length > 0) {
      log(
        '[apply-pin] 本次写入触及 ' +
          result.writtenFiles.length +
          ' 个文件: ' +
          result.writtenFiles.join(', ') +
          (result.rolledBack ? '（已按快照回滚，净变更 0）' : '（回滚未完成，可能留下半 pin）'),
      )
    } else if (result.problems.length === 0) {
      log('[apply-pin] 已写 ' + result.written + ' 个文件（全量预检通过后才写；temp+rename 原子替换；失败按快照回滚）')
    }
  } else if (result.pending > 0) {
    error('[apply-pin] ' + result.pending + ' 个派生物待写——确认运行期锁已刷新后跑 --write')
  } else if (result.problems.length === 0) {
    log('[apply-pin] 全部派生物已对齐目标 pin')
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.help) {
    console.log(USAGE)
    return
  }
  if (parsed.problems.length > 0) {
    for (const problem of parsed.problems) console.error('[apply-pin] ' + problem)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  const result = applyPin({
    tag: parsed.tag,
    ...(parsed.commit === undefined ? {} : { commit: parsed.commit }),
    ...(parsed.runtimeVersion === undefined ? {} : { runtimeVersion: parsed.runtimeVersion }),
    write: parsed.write,
  })
  renderResult(result)
  process.exitCode = result.ok && result.problems.length === 0 ? 0 : 1
}

/** Entry guard: shared isCliEntry (realpath both sides) so a symlinked invocation is not a silent no-op. */
const isEntry = isCliEntry(import.meta.url)
if (isEntry) main()
