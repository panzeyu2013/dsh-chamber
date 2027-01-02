/**
 * typert-freshness.mjs — shared freshness comparison for the generated typert
 * remote tree (packages/renderer/src/generated/typert/**).
 *
 * One implementation for both consumers so they can never drift:
 *  - scripts/gates/checks/verify-artifact-freshness.mjs — the registered
 *    freshness gate ("renderer/src/generated/typert" class);
 *  - packages/desktop/scripts/pack-input-guards.mjs — the Swift / Windows
 *    Electron pack-input guard ("renderer/src/generated/typert" verdict; the
 *    Swift --web-dist flag must not bypass it).
 *
 * The comparison is set + bytes, never mtime: the generator runs in a private
 * scratch tree, the on-disk tree must have exactly the C4 roster artifacts
 * (relative complements both ways empty), and every same-named file must be
 * byte-identical. That catches an old remote left behind after an upstream pin
 * change as well as an unregenerated contract change.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXPECTED_GENERATED_REMOTES, REMOTE_CLIENT_ARTIFACTS } from '../../renderer/scripts/typert-remote-contract.mjs'

/** Repository root, derived from this file's own location (never the caller CWD). */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** Byte comparison that treats an unreadable file as different (never fresh). */
const sameBytes = (a, b) => {
  try {
    return readFileSync(a).equals(readFileSync(b))
  } catch {
    return false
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
export function generatedTreeVerdict(before, after, roster = EXPECTED_GENERATED_REMOTES) {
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

/**
 * Generate in a private tree. A second verifier or a concurrent Vite reader
 * must never see its inputs removed, even if the generator is interrupted.
 * @param {string} tree - the on-disk generated tree to verify.
 * @param {string} generator - the generator script (supports `--scratch <dir>`).
 * @param {readonly string[]} [roster] - C4 roster (tests inject a small one).
 * @param {{ cwd?: string }} [options] - generator working directory.
 * @returns {{ count: number, details: string[] }} details empty = fresh.
 */
export function compareGeneratedTree(tree, generator, roster = EXPECTED_GENERATED_REMOTES, { cwd = REPO_ROOT } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'dsh-typert-fresh-'))
  try {
    execFileSync(process.execPath, [generator, '--scratch', work], { cwd, stdio: 'pipe' })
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
