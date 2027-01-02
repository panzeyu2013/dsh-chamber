#!/usr/bin/env node
/**
 * check-dev-web-dist.mjs — dev freshness gate for the Swift source shell's
 * renderer input (P1-2).
 *
 * The Swift dev path (non-packaged sidecar) serves <repo>/packages/desktop/dist/web
 * directly. Before this check it silently reused whatever old build happened to
 * sit there — the exact channel that baked the alpha2 stale typert into the dev
 * UI. AppDelegate runs this script before launching the dev sidecar; a
 * stale/missing build manifest or generated typert tree is a non-zero exit with
 * the rebuild command, never a silent reuse.
 *
 * Usage:
 *   node packages/desktop/scripts/check-dev-web-dist.mjs [--web-dist <dir>] [--root <dir>]
 *   node packages/desktop/scripts/check-dev-web-dist.mjs --help
 * Exit codes: 0 fresh · 1 stale/missing/unverifiable · 2 usage error.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../../scripts/lib/cli.mjs'
import { PACK_INPUT_REBUILD_COMMANDS, inspectRendererFreshness } from './pack-input-guards.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

export const DEV_WEB_DIST_USAGE = [
  '用法: node packages/desktop/scripts/check-dev-web-dist.mjs [--web-dist <dir>] [--root <dir>]',
  '',
  '  校验 Swift 源码壳 dev 态要直接读取的 renderer 产物（dist/web 构建清单 +',
  '  生成 typert 树）。陈旧/缺失/无法复验时 exit 1 并给出重建命令；绝不静默复用。',
  '  --help 打印本用法，exit 0；未知参数 exit 2。',
].join('\n')

/**
 * Parse the tiny closed argv surface (no positional, no --flag=value).
 * @param {string[]} argv - arguments after the script (process.argv.slice(2)).
 * @returns {{ help: boolean, root: string | undefined, webDistDir: string | undefined, errors: string[] }}
 */
export function parseDevWebDistArgs(argv) {
  const errors = []
  let help = false
  let root
  let webDistDir
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help' || argument === '-h') {
      help = true
      continue
    }
    if (argument === '--root' || argument === '--web-dist') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        errors.push(argument + ' 需要一个目录值')
        continue
      }
      index += 1
      if (argument === '--root') root = resolve(value)
      else webDistDir = resolve(value)
      continue
    }
    errors.push('未知参数 ' + argument + '（已知：--web-dist, --root, --help, -h）')
  }
  if (help) return { help: true, root, webDistDir, errors: [] }
  return { help, root, webDistDir, errors }
}

/**
 * Judge the combined renderer freshness verdict.
 * @param {{ status: string, id: string, detail: string }} verdict - inspectRendererFreshness output.
 * @returns {{ ok: boolean, lines: string[] }}
 */
export function devWebDistVerdictLines(verdict) {
  if (verdict.status === 'fresh') {
    return { ok: true, lines: ['[dev-web-dist] OK ' + verdict.id + ' — ' + verdict.detail] }
  }
  return {
    ok: false,
    lines: [
      '[dev-web-dist] ' + String(verdict.status).toUpperCase() + ' ' + verdict.id + ' — ' + verdict.detail,
      '[dev-web-dist] 源码壳 dev 态拒绝静默复用旧 renderer 产物：在仓库根运行 ' +
        PACK_INPUT_REBUILD_COMMANDS.web +
        ' 后重试（typert 生成物由同一条命令的 gen-typert-remotes 步骤刷新）',
    ],
  }
}

/**
 * Run the check with injectable inspection/logging (CLI and tests share it).
 * @param {{ argv?: string[], inspect?: Function, log?: (line: string) => void, error?: (line: string) => void }} [options]
 * @returns {number} exit code.
 */
export function runDevWebDistCheck({
  argv = [],
  inspect = inspectRendererFreshness,
  log = console.log,
  error = console.error,
} = {}) {
  const parsed = parseDevWebDistArgs(argv)
  if (parsed.help) {
    log(DEV_WEB_DIST_USAGE)
    return 0
  }
  if (parsed.errors.length > 0) {
    for (const problem of parsed.errors) error('[dev-web-dist] ' + problem)
    error(DEV_WEB_DIST_USAGE)
    return 2
  }
  const options = { root: parsed.root ?? REPO_ROOT }
  if (parsed.webDistDir !== undefined) options.webDistDir = parsed.webDistDir
  const verdict = inspect(options)
  const judged = devWebDistVerdictLines(verdict)
  for (const line of judged.lines) (judged.ok ? log : error)(line)
  return judged.ok ? 0 : 1
}

const invokedDirectly = isCliEntry(import.meta.url)
if (invokedDirectly) process.exitCode = runDevWebDistCheck({ argv: process.argv.slice(2) })
