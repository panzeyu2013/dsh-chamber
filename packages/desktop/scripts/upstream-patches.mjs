/**
 * Stage the patch subset used by the packaged dsh runtime. The pinned workspace
 * supplies the bytes and registry.patches selects the runtime closure.
 * The complete upstream set is checked against every resolved lock snapshot
 * so a new dependency can never enter the runtime without its required patch.
 */
import { copyFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadRegistry } from '../../../scripts/upstream/registry/registry.mjs'

/** Repo root, derived from this file (`packages/desktop/scripts/...`). */
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

/** The pinned upstream workspace file that owns the patch set. */
export const VENDOR_WORKSPACE = join(REPO_ROOT, 'vendor', 'harness-checkout', 'pnpm-workspace.yaml')

/** The pinned upstream patch directory (the bytes the runtime install applies). */
export const VENDOR_PATCHES = join(REPO_ROOT, 'vendor', 'harness-checkout', 'patches')

/** Committed runtime lockfile — the install face that must record the patch set. */
export const RUNTIME_LOCKFILE = join(REPO_ROOT, 'packages', 'desktop', 'vendor', 'dsh', 'pnpm-lock.yaml')

const PATCH_BLOCK = /^patchedDependencies:\n(?: {2}.*\n)+/mu

/**
 * The upstream `patchedDependencies:` block, verbatim (including its trailing
 * newline).
 * @param workspacePath - override for tests.
 * @returns the YAML block.
 */
export function upstreamPatchedDependencies(workspacePath = VENDOR_WORKSPACE) {
  let text
  try {
    text = readFileSync(workspacePath, 'utf8')
  } catch (error) {
    throw new Error(
      '[upstream-patches] 读不到上游 patch 源 ' +
        workspacePath +
        '：' +
        (error instanceof Error ? error.message : String(error)) +
        '（先跑 ensure-harness-vendor）',
    )
  }
  const match = PATCH_BLOCK.exec(text)
  if (match === null) {
    throw new Error(
      '[upstream-patches] ' + workspacePath + ' 没有 patchedDependencies 块——上游 patch 集合变化必须显式处理（§17-C）',
    )
  }
  return match[0]
}

/**
 * The `specifier: patches/file.patch` pairs of one block (source order).
 * @param block - a `patchedDependencies:` block.
 * @returns {{ spec: string, file: string }[]}.
 */
export function parsePatchedDependencies(block) {
  return [...block.matchAll(/^ {2}["']?([^"':\n]+)["']?: (patches\/[^\n]+)$/gmu)].map(match => ({
    spec: match[1],
    file: match[2],
  }))
}

/** Select patch specs for the runtime install, preserving the vendor paths. */
export function runtimePatchedDependencies(block = upstreamPatchedDependencies()) {
  const { patches } = loadRegistry()
  const wanted = new Set(patches.filter(patch => patch.runtimeClosure).map(patch => patch.spec))
  const selected = parsePatchedDependencies(block).filter(({ spec }) => wanted.has(spec))
  if (selected.length !== wanted.size)
    throw new Error('[upstream-patches] runtime selection has unknown vendor patch specs')
  return 'patchedDependencies:\n' + selected.map(({ spec, file }) => "  '" + spec + "': " + file + '\n').join('')
}

/**
 * Patch file names in one patch directory (sorted).
 * @param patchesDir - override for tests.
 * @returns {string[]}.
 */
export function upstreamPatchFiles(patchesDir = VENDOR_PATCHES) {
  return readdirSync(patchesDir)
    .filter(name => name.endsWith('.patch'))
    .sort()
}

/** Split a `name@version` patch specifier; patch keys must carry an exact version to pin. */
function specName(spec) {
  const at = spec.lastIndexOf('@')
  if (at <= 0) throw new Error('[upstream-patches] 补丁键必须带精确版本（否则无法派生 override）：' + spec)
  const name = spec.slice(0, at)
  const version = spec.slice(at + 1)
  if (!/^(@[^/@]+\/)?[^@/\s]+$/u.test(name) || version === '') {
    throw new Error('[upstream-patches] 补丁键形状非法（name@version）：' + spec)
  }
  return { name, version }
}

/**
 * The resolution pins derived from one patch block: every patched dependency
 * resolves to the version its patch was built for. pnpm matches a versioned
 * patch key exactly; a range that floats past it leaves the patch unused.
 * @param block - a `patchedDependencies:` block.
 * @returns {{ name: string, version: string }[]} in source order.
 */
export function patchOverrides(block) {
  const overrides = parsePatchedDependencies(block).map(({ spec }) => specName(spec))
  const seen = new Set()
  for (const { name } of overrides) {
    // One override key cannot pin two versions of the same package; pnpm would
    // reject the duplicated YAML key later with a less direct message.
    if (seen.has(name)) throw new Error('[upstream-patches] 同一包出现多个补丁版本，无法派生唯一 override：' + name)
    seen.add(name)
  }
  return overrides
}

/**
 * Render the runtime work-dir pnpm-workspace.yaml: the supply-chain guard, the
 * patch-version overrides, allowBuilds and the selected runtime patches.
 * @param allowBuilds - indented allowBuilds lines (no trailing newline).
 * @param patchBlock - the verbatim upstream `patchedDependencies:` block.
 * @returns the file content.
 */
export function renderRuntimeWorkspace(allowBuilds, patchBlock) {
  const overrides = patchOverrides(patchBlock)
    .map(({ name, version }) => "  '" + name + "': " + version + '\n')
    .join('')
  return 'minimumReleaseAge: 0\noverrides:\n' + overrides + 'allowBuilds:\n' + allowBuilds + '\n' + patchBlock
}

/**
 * Fail loud when a patched dependency is present in the install graph but its
 * patch did not resolve. In-graph detection comes from the lock, so a stale
 * `runtimeClosure` flag cannot hide a newly installed dependency.
 * @param lockText - one pnpm-lock.yaml.
 * @param block - the same patch block the lock was generated against.
 * @param label - lock identity for the error message.
 * @throws when a patched package resolves in-graph without its patch_hash.
 */
export function assertPatchesApplied(lockText, block, label) {
  const top = /^patchedDependencies:\n(?: {2}.*\n)+/mu.exec(lockText)?.[0]
  if (top === undefined) throw new Error('[upstream-patches] ' + label + ' 缺少 patchedDependencies 块（§17-C）')
  const hashes = new Map(
    [...top.matchAll(/^ {2}["']?([^"':\n]+)["']?: ([0-9a-f]{64})$/gmu)].map(match => [match[1], match[2]]),
  )
  // pnpm records resolutions in snapshots. Package definitions and importer
  // references can never stand in for a patched install snapshot.
  const section = /^snapshots:(?: \{\})?$/mu.exec(lockText)
  if (section === null) throw new Error('[upstream-patches] ' + label + ' 缺少 snapshots 块（§17-C）')
  const snapshots = lockText.slice(section.index + section[0].length).split(/\n(?=\S)/u, 1)[0]
  const keys = [
    ...snapshots.matchAll(/^ {2}(?:'([^'\n]+)'|"([^"\n]+)"|([^\s'"][^\n]*?)):[ \t]*(?:\{\})?[ \t]*$/gmu),
  ].map(match => match[1] ?? match[2] ?? match[3])
  for (const { spec } of parsePatchedDependencies(block)) {
    const { name } = specName(spec)
    const hash = hashes.get(spec)
    const expected = spec + '(patch_hash=' + hash + ')'
    const unpatched = keys.find(
      key =>
        key.startsWith(name + '@') && (hash === undefined || !(key === expected || key.startsWith(expected + '('))),
    )
    if (unpatched !== undefined) {
      throw new Error(
        '[upstream-patches] ' +
          label +
          ': ' +
          name +
          ' 在图内但补丁未生效（snapshot ' +
          unpatched +
          ' 缺少 ' +
          spec +
          ' 的 patch_hash）——拒绝继续（§17-C）',
      )
    }
  }
}

function patchFileNames(block) {
  return parsePatchedDependencies(block).map(({ file }) => {
    if (!/^patches\/[^/]+\.patch$/u.test(file)) throw new Error('[upstream-patches] invalid vendor patch path: ' + file)
    return file.slice('patches/'.length)
  })
}

/** Verify the installed cache before reuse, including a pin change at the same specifier. */
export function hasCurrentRuntimePatchFiles(workDir, block, patchesDir = VENDOR_PATCHES) {
  const staged = join(workDir, 'patches')
  try {
    const files = patchFileNames(block).sort()
    if (upstreamPatchFiles(staged).join('\n') !== files.join('\n')) return false
    return files.every(name => readFileSync(join(staged, name)).equals(readFileSync(join(patchesDir, name))))
  } catch {
    return false
  }
}

/** Stage only the patch files declared by the generated runtime workspace. */
export function stageUpstreamPatches(workDir, block, patchesDir = VENDOR_PATCHES) {
  const files = patchFileNames(block)
  const target = join(workDir, 'patches')
  mkdirSync(target, { recursive: true })
  for (const name of files) copyFileSync(join(patchesDir, name), join(target, name))
  return files.length
}
