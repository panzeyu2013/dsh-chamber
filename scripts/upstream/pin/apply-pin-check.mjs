#!/usr/bin/env node
/**
 * apply-pin-check.mjs — CI/local hard gate for the one pin transaction.
 *
 * The tag is derived from the SINGLE SOURCE at run time: the committed runtime lock's
 * @deepseek-ai/dsh specifier (dsh-v<version>), with the source commit read from
 * harness.commit. No pin version is written in this file or in the workflows that call
 * it; a pin upgrade changes the lock (bundle:dsh) and harness.commit (update-vendor),
 * and this gate then proves every derivative (release env, installer default, gateway
 * dshAnchorVersion, the three fork copies, primary-runtime provenance) matches — a half
 * pin fails here instead of at a later consumer. apply-pin's own --check remains the
 * detailed report; this wrapper only supplies the pin input and the exit code.
 *
 * Usage:
 *   node scripts/upstream/pin/apply-pin-check.mjs [<tag>] [--commit <sha>] [--require-tag] [--help]
 *
 *   <tag>            explicit tag for an upgrade rehearsal (default: derived from the lock)
 *   --commit <sha>   explicit source commit (default: harness.commit)
 *   --require-tag    require the tag to resolve locally and match the source commit (local/release
 *                    rehearsal). CI (fetch-depth: 1, tags live in the submodule) does not verify
 *                    the tag by default: a real CI check needs an explicit submodule-tag fetch.
 *   --help / -h      print this usage
 *
 * Exit codes: 0 aligned · 1 a derivative/precondition is pending · 2 usage error.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isCliEntry } from '../../lib/cli.mjs'
import {
  HARNESS_COMMIT,
  ROOT,
  RUNTIME_LOCK,
  applyPin,
  readHarnessCommit,
  readRuntimeLock,
  renderResult,
} from './apply-pin.mjs'

export { ROOT }

/**
 * Derive the gate input from the committed pin pair.
 * @param {{root?: string, readFile?: (rel: string) => string}} [options] - repo root and reader override.
 * @returns {{tag: string | null, commit: string | null, source: string, problem: string | null}}
 */
export function deriveCheckInput({ root = ROOT, readFile = rel => readFileSync(join(root, rel), 'utf8') } = {}) {
  let lock = null
  let problem = null
  try {
    lock = readRuntimeLock(readFile(RUNTIME_LOCK))
    if (lock === null) problem = '读不出 @deepseek-ai/dsh 的 specifier/version 行'
  } catch (error) {
    problem = error.message
  }
  let commit = null
  try {
    commit = readHarnessCommit(readFile(HARNESS_COMMIT))
  } catch {
    /* reported below when needed */
  }
  if (lock !== null && commit === null) problem = HARNESS_COMMIT + ' 未找到 40-hex 提交行'
  return {
    tag: lock === null ? null : 'dsh-v' + lock.specifier,
    commit,
    source: lock === null ? RUNTIME_LOCK + '（不可读）' : RUNTIME_LOCK + ' → ' + lock.specifier,
    problem,
  }
}

/**
 * Run the read-only pin check with the derived (or explicitly overridden) pin input.
 * @param {{root?: string, readFile?: (rel: string) => string, tag?: string, commit?: string, requireTag?: boolean, applyPinImpl?: Function}} [options] - overrides.
 * @returns {object} apply-pin's result plus the derived tag/commit and their source.
 */
export function runPinCheck({ root = ROOT, readFile, tag, commit, requireTag = false, applyPinImpl = applyPin } = {}) {
  const derived = deriveCheckInput({ root, ...(readFile === undefined ? {} : { readFile }) })
  const resolvedTag = tag ?? derived.tag
  const resolvedCommit = commit ?? derived.commit
  if (resolvedTag === null || resolvedTag === undefined || resolvedCommit === null || resolvedCommit === undefined) {
    return {
      ok: false,
      mode: 'check',
      targetVersion: '',
      commit: resolvedCommit ?? '',
      runtimeLock: null,
      entries: [],
      pending: 0,
      written: 0,
      writtenFiles: [],
      rolledBack: false,
      problems: ['无法派生 pin 输入：' + (derived.problem ?? 'unknown')],
      warnings: [],
      derivedTag: resolvedTag ?? '',
      derivedCommit: resolvedCommit ?? '',
      source: derived.source,
    }
  }
  const result = applyPinImpl({
    tag: resolvedTag,
    commit: resolvedCommit,
    write: false,
    requireTag,
    root,
    ...(readFile === undefined ? {} : { readFile }),
  })
  return { ...result, derivedTag: resolvedTag, derivedCommit: resolvedCommit, source: derived.source }
}

export const USAGE = [
  '用法: node scripts/upstream/pin/apply-pin-check.mjs [<tag>] [--commit <sha>] [--require-tag] [--help]',
  '',
  '<tag>           升级演练用显式 tag（默认从已提交运行期锁派生 dsh-v<version>）',
  '--commit <sha>  显式源码提交（默认 harness.commit）',
  '--require-tag   要求 tag 在本地可解析并校验 tag↔提交（本地/发布演练）；不给时 tag 不可解析只记 warning',
  '--help / -h     打印本用法',
  '',
  '只读门：tag↔提交、运行期锁已刷新、PIN_TARGETS 每个派生物都等于目标 pin；任一 pending 即 exit 1。',
  'CI（fetch-depth:1，且 tag 在 submodule）默认不验 tag；要 CI 真验需先 fetch submodule tags 再开 --require-tag。',
].join('\n')

/**
 * Parse CLI arguments; problems aggregate so main can exit 2 before any read.
 * @param {string[]} argv - process arguments.
 * @returns {{tag: string | undefined, commit: string | undefined, requireTag: boolean, help: boolean, problems: string[]}}
 */
export function parseArgs(argv) {
  const parsed = { tag: undefined, commit: undefined, requireTag: false, help: false, problems: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') {
      parsed.help = true
      continue
    }
    if (argument === '--require-tag') {
      parsed.requireTag = true
      continue
    }
    if (argument === '--commit') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('-')) {
        parsed.problems.push('--commit 需要一个 40-hex 提交')
        continue
      }
      parsed.commit = value
      index += 1
      continue
    }
    if (argument.startsWith('-')) {
      parsed.problems.push('未知参数 ' + argument)
      continue
    }
    if (parsed.tag !== undefined) {
      parsed.problems.push('多余的位置参数 ' + argument + '（只接受一个 <tag>）')
      continue
    }
    parsed.tag = argument
  }
  return parsed
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.help) {
    console.log(USAGE)
    return
  }
  if (parsed.problems.length > 0) {
    for (const problem of parsed.problems) console.error('[apply-pin-check] ' + problem)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  const result = runPinCheck({
    ...(parsed.tag === undefined ? {} : { tag: parsed.tag }),
    ...(parsed.commit === undefined ? {} : { commit: parsed.commit }),
    requireTag: parsed.requireTag,
  })
  console.log(
    '[apply-pin-check] tag ' + result.derivedTag + '（来源：' + result.source + '）· 源码提交 ' + result.derivedCommit,
  )
  renderResult(result)
  process.exitCode = result.ok && result.problems.length === 0 ? 0 : 1
}

/** Entry guard: shared isCliEntry (realpath both sides) so a symlinked invocation is not a silent no-op. */
const isEntry = isCliEntry(import.meta.url)
if (isEntry) main()
