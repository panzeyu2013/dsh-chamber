/**
 * clone-copy.mjs — copy-on-write tree/file copies for the build scripts.
 *
 * Node's COPYFILE_FICLONE does not clone on this machine (measured: a full copy;
 * COPYFILE_FICLONE_FORCE = ENOSYS), so a same-volume clone must shell out.
 * macOS uses `cp -cRp` (clonefile); Linux uses `cp -a --reflink=auto`.
 *
 * Every path falls back to the previous cpSync call shape, so a filesystem that
 * cannot clone (cross-volume target such as the RAM-volume scratch, non-APFS,
 * missing cp, non-zero cp exit) keeps byte/symlink/permission semantics.
 * The clone path keeps mtime/user-xattr; the fallback does not (no consumer of
 * these copies reads either). Linux `--reflink=auto` may still full-copy while
 * returning the cp path label.
 */
import {
  cpSync as defaultCpSync,
  copyFileSync as defaultCopyFileSync,
  existsSync as defaultExistsSync,
  mkdirSync as defaultMkdirSync,
  rmSync as defaultRmSync,
  statSync as defaultStatSync,
} from 'node:fs'
import { spawnSync as defaultSpawnSync } from 'node:child_process'
import { dirname } from 'node:path'

/** Nearest existing ancestor of `target` (the destination parent may not exist yet). */
function nearestExisting(target, exists = defaultExistsSync) {
  let current = target
  while (!exists(current)) {
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
  return current
}

/** Whether source and the destination's volume are the same (clonefile only works there). */
function sameDevice(source, dest, deps = {}) {
  const { statSync = defaultStatSync, existsSync = defaultExistsSync } = deps
  const parent = nearestExisting(dirname(dest), existsSync)
  if (parent === null || !existsSync(source)) return false
  try {
    return statSync(source).dev === statSync(parent).dev
  } catch {
    return false
  }
}

function treeArgs(platform) {
  if (platform === 'darwin') return ['-cRp']
  if (platform === 'linux') return ['-a', '--reflink=auto']
  return null
}

/**
 * Copy a directory tree, keeping verbatim relative links (the packaging pipeline
 * normalizes them afterwards). Only the non-dereference shape is cloned: the one
 * dereference call site (prepare-python-payload) must stay on cpSync because
 * cp -L and cpSync(dereference) disagree about symlink rewriting.
 * @returns {'clone' | 'copy'} which path produced the destination.
 */
export function copyTreeClone(source, dest, { deps = {} } = {}) {
  const {
    cpSync = defaultCpSync,
    existsSync = defaultExistsSync,
    mkdirSync = defaultMkdirSync,
    rmSync = defaultRmSync,
    spawnSync = defaultSpawnSync,
    statSync = defaultStatSync,
    platform = process.platform,
    sameDeviceFn = (from, to) => sameDevice(from, to, { statSync, existsSync }),
  } = deps
  const plain = () => {
    cpSync(source, dest, { recursive: true, verbatimSymlinks: true })
    return 'copy'
  }
  // An existing destination keeps the previous cpSync semantics (it owns merge/throw).
  if (existsSync(dest)) return plain()
  mkdirSync(dirname(dest), { recursive: true })
  const args = treeArgs(platform)
  if (args === null || !sameDeviceFn(source, dest)) return plain()
  let result
  try {
    result = spawnSync('cp', [...args, source, dest], { stdio: 'ignore' })
  } catch {
    result = { status: null }
  }
  if (result.status === 0) return 'clone'
  rmSync(dest, { recursive: true, force: true })
  return plain()
}

/**
 * Copy one file. The clone keeps the source mode (binary 0755); the fallback
 * matches the previous copyFileSync call shape.
 * @returns {'clone' | 'copy'} which path produced the destination.
 */
export function copyFileClone(source, dest, { deps = {} } = {}) {
  const {
    copyFileSync = defaultCopyFileSync,
    existsSync = defaultExistsSync,
    mkdirSync = defaultMkdirSync,
    rmSync = defaultRmSync,
    spawnSync = defaultSpawnSync,
    statSync = defaultStatSync,
    platform = process.platform,
    sameDeviceFn = (from, to) => sameDevice(from, to, { statSync, existsSync }),
  } = deps
  mkdirSync(dirname(dest), { recursive: true })
  rmSync(dest, { force: true })
  const args = platform === 'darwin'
    ? ['-c', source, dest]
    : platform === 'linux' ? ['--reflink=auto', source, dest] : null
  if (args !== null && sameDeviceFn(source, dest)) {
    let status = null
    try {
      status = spawnSync('cp', args, { stdio: 'ignore' }).status
    } catch {
      status = null
    }
    if (status === 0) return 'clone'
    rmSync(dest, { force: true })
  }
  copyFileSync(source, dest)
  return 'copy'
}
