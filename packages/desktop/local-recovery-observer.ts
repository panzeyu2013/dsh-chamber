/**
 * Main-safe local recovery diagnostics observer shared by the Windows Electron main process
 * and the macOS Swift sidecar (via the legacy local-recovery-diagnostics.ts re-export).
 *
 * This module has zero runtime imports of @dsh-chamber/dsh-chamber-wire or control-plane-module:
 * - local wire-free validation/projection lives in recovery-evidence.ts (parity locked in tests);
 * - private file primitives below mirror the control-plane subset needed for the single
 *   local-plugin-operations.json store (0600, atomic replace, 100 records / 64 KiB).
 */
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { renameWithWindowsRetrySync } from './windows-file-retry.ts'
import {
  LOCAL_HOST_DIAGNOSTIC,
  LOCAL_PLUGIN_OPERATION,
  LOCAL_PLUGIN_OPERATION_HISTORY_FILE,
  LOCAL_PLUGIN_OPERATION_HISTORY_LIMIT,
  LOCAL_PLUGIN_OPERATION_HISTORY_MAX_BYTES,
  localPluginOperationHistoryRecord,
  parseLocalPluginOperationHistoryRecord,
  projectLocalHostDiagnostic,
  type LocalHostDiagnostic,
  type LocalPluginOperationHistoryRecord,
} from './recovery-evidence.ts'

const SIGNALS = ['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGILL', 'SIGKILL', 'SIGSEGV', 'SIGTERM', 'SIGTRAP']

type PrivateFileStat = Stats
interface PrivateFileIdentity {
  dev: number
  ino: number
}
interface PinnedParent {
  path: string
  before: PrivateFileStat
  fd: number | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function noFollowOpenFlag(): number {
  return typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
}

function privateIdentityOf(stat: PrivateFileStat): PrivateFileIdentity {
  return { dev: stat.dev, ino: stat.ino }
}

function samePrivateIdentity(left: PrivateFileIdentity, right: PrivateFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

function stableFileSnapshot(left: PrivateFileStat, right: PrivateFileStat): boolean {
  return (
    left.isFile() &&
    right.isFile() &&
    left.nlink === 1 &&
    right.nlink === 1 &&
    samePrivateIdentity(privateIdentityOf(left), privateIdentityOf(right)) &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}

function pinParent(path: string): PinnedParent {
  const before = lstatSync(path)
  if (before.isSymbolicLink()) {
    throw new Error('private state parent is not a real directory: ' + path)
  }
  if (!before.isDirectory()) {
    throw Object.assign(new Error('private state parent is not a directory: ' + path), { code: 'ENOTDIR' })
  }
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_DIRECTORY !== 'number') {
    return { path, before, fd: null }
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
  try {
    const opened = fstatSync(fd)
    if (!opened.isDirectory() || !samePrivateIdentity(privateIdentityOf(before), privateIdentityOf(opened))) {
      throw new Error('private state parent changed while opening: ' + path)
    }
    return { path, before, fd }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function verifyParent(pin: PinnedParent): void {
  const atPath = lstatSync(pin.path)
  if (
    atPath.isSymbolicLink() ||
    !atPath.isDirectory() ||
    !samePrivateIdentity(privateIdentityOf(pin.before), privateIdentityOf(atPath))
  ) {
    throw new Error('private state parent identity changed: ' + pin.path)
  }
  if (pin.fd !== null) {
    const opened = fstatSync(pin.fd)
    if (!opened.isDirectory() || !samePrivateIdentity(privateIdentityOf(atPath), privateIdentityOf(opened))) {
      throw new Error('private state parent descriptor changed: ' + pin.path)
    }
  }
}

function closeParent(pin: PinnedParent): void {
  if (pin.fd !== null) closeSync(pin.fd)
}

function syncParent(pin: PinnedParent): void {
  verifyParent(pin)
  if (pin.fd !== null) {
    try {
      fsyncSync(pin.fd)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EINVAL' && code !== 'ENOTSUP') throw error
    }
  }
  verifyParent(pin)
}

function assertReplaceableLeaf(path: string): void {
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw new Error('private state leaf is not a single-link regular file: ' + path)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

/** Create/verify the caller-owned final directory without following that final component. */
function ensurePrivateDirectoryNoFollow(path: string, mode = 0o700): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  let created = false
  try {
    mkdirSync(path, { recursive: false, mode })
    created = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const pin = pinParent(path)
  try {
    const opened = pin.fd === null ? null : fstatSync(pin.fd)
    const existing = opened ?? pin.before
    const currentMode = existing.mode & 0o777
    const posixModeSemantics = process.platform !== 'win32'
    const effectiveUid = process.geteuid?.() ?? -1
    if (posixModeSemantics && !created && existing.uid !== effectiveUid) {
      throw new Error(
        'private state directory is not owned by the current user (uid ' + String(existing.uid) + '): ' + path,
      )
    }
    if (posixModeSemantics && currentMode !== mode) {
      if (pin.fd !== null) {
        fchmodSync(pin.fd, mode)
        if (!created && (fstatSync(pin.fd).mode & 0o777) !== mode) {
          throw new Error('cannot tighten private directory mode (filesystem ignored chmod): ' + path)
        }
      } else {
        throw new Error('cannot safely tighten private directory mode: ' + path)
      }
    }
    verifyParent(pin)
  } finally {
    closeParent(pin)
  }
}

/** Stable, bounded, no-follow read matching readPrivateFileNoFollow semantics. */
function readPrivateFileNoFollow(path: string, options: { maxBytes: number; requiredMode: number }): { value: string } {
  const parent = pinParent(dirname(path))
  let fd: number | null = null
  try {
    verifyParent(parent)
    const leafBefore = lstatSync(path)
    if (leafBefore.isSymbolicLink() || !leafBefore.isFile() || leafBefore.nlink !== 1) {
      throw new Error('private state leaf is unsafe: ' + path)
    }
    if (leafBefore.size > options.maxBytes) {
      throw new Error('private state leaf exceeds its read bound: ' + path)
    }
    fd = openSync(path, constants.O_RDONLY | noFollowOpenFlag())
    const opened = fstatSync(fd)
    if (!stableFileSnapshot(leafBefore, opened)) {
      throw new Error('private state leaf changed while opening: ' + path)
    }
    const beforeRead = fstatSync(fd)
    if (!beforeRead.isFile() || beforeRead.nlink !== 1 || beforeRead.size > options.maxBytes) {
      throw new Error('private state leaf became unsafe before read: ' + path)
    }
    // POSIX mode bits are the owner-private boundary. Windows fstat synthesizes 0o666
    // for any writable file (libuv), so checking mode there rejects every re-read; the
    // directory guard skips POSIX checks on win32 for the same reason and private ACLs
    // own the boundary instead. Never relax the POSIX check.
    if (process.platform !== 'win32' && (beforeRead.mode & 0o777) !== options.requiredMode) {
      throw new Error('private state leaf must have mode 0600: ' + path)
    }
    const value = readFileSync(fd, 'utf8')
    const afterRead = fstatSync(fd)
    const atPath = lstatSync(path)
    verifyParent(parent)
    if (
      !stableFileSnapshot(beforeRead, afterRead) ||
      !stableFileSnapshot(afterRead, atPath) ||
      Buffer.byteLength(value) !== afterRead.size
    ) {
      throw new Error('private state leaf changed during read: ' + path)
    }
    return { value }
  } finally {
    if (fd !== null) closeSync(fd)
    closeParent(parent)
  }
}

function writeAll(fd: number, value: string): void {
  const buffer = Buffer.from(value, 'utf8')
  let offset = 0
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset)
    if (written <= 0) throw new Error('private temp file write made no progress')
    offset += written
  }
}

/** Atomic replace one regular leaf through an exclusive temporary descriptor. */
function atomicWritePrivateFileNoFollow(path: string, value: string, mode: number): void {
  const parent = pinParent(dirname(path))
  const temp = join(
    dirname(path),
    '.' + basename(path) + '.tmp-' + String(process.pid) + '-' + randomBytes(8).toString('hex'),
  )
  let tempIdentity: PrivateFileIdentity | null = null
  let fd: number | null = null
  let published = false
  const dispose = (): void => {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* best effort */
      }
    }
    if (!published && tempIdentity !== null) {
      try {
        verifyParent(parent)
        const tempStat = lstatSync(temp)
        if (
          !tempStat.isSymbolicLink() &&
          tempStat.isFile() &&
          tempStat.nlink === 1 &&
          samePrivateIdentity(tempIdentity, privateIdentityOf(tempStat))
        )
          unlinkSync(temp)
      } catch {
        /* fail-closed residue; never traverse a replaced parent */
      }
    }
    closeParent(parent)
  }
  try {
    verifyParent(parent)
    assertReplaceableLeaf(path)
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowOpenFlag(), mode)
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1) throw new Error('private temp leaf is unsafe: ' + temp)
    tempIdentity = privateIdentityOf(opened)
    if (process.platform !== 'win32' && (opened.mode & 0o777) !== mode) fchmodSync(fd, mode)
    const descriptor = fd
    writeAll(descriptor, value)
    fsyncSync(descriptor)
    closeSync(descriptor)
    fd = null
    verifyParent(parent)
    const tempAtPath = lstatSync(temp)
    if (
      tempAtPath.isSymbolicLink() ||
      !tempAtPath.isFile() ||
      tempAtPath.nlink !== 1 ||
      !samePrivateIdentity(tempIdentity, privateIdentityOf(tempAtPath))
    ) {
      throw new Error('private temp leaf changed before publish: ' + temp)
    }
    assertReplaceableLeaf(path)
    renameWithWindowsRetrySync(temp, path)
    published = true
    verifyParent(parent)
    const publishedStat = lstatSync(path)
    if (
      publishedStat.isSymbolicLink() ||
      !publishedStat.isFile() ||
      publishedStat.nlink !== 1 ||
      !samePrivateIdentity(tempIdentity, privateIdentityOf(publishedStat))
    ) {
      throw new Error('private state publish identity verification failed: ' + path)
    }
    syncParent(parent)
  } finally {
    dispose()
  }
}

/** One local host failure report payload (Swift localHostFailure / Electron main callback). */
export interface LocalHostFailure {
  phase: 'startup' | 'running'
  state: 'error' | 'restart-exhausted'
  since: number
  diagnostic?: LocalHostDiagnostic
  exit?: { code: number | null; signal: string | null }
  historyIncomplete: boolean
}

/** Optional diagnostics observer knobs; default preserves the Swift sidecar behavior. */
export interface LocalRecoveryDiagnosticsOptions {
  /** Prefix for the bounded history-write warning (default [sidecar]). */
  readonly logTag?: string
}

/** Minimal control-plane plane surface needed to follow local state transitions. */
export interface LocalRecoveryPlane {
  onLocalStateChange(
    listener: (snapshot: { status: string; port: number | null; error: string | null }) => void,
    visibility?: 'internal' | 'public',
  ): unknown
}

/** Record one LOCAL_PLUGIN_OPERATION message into <userData>/logs/local-plugin-operations.json. */
export function recordLocalPluginOperation(userDataDir: string, value: unknown): void {
  if (!isRecord(value) || value.type !== LOCAL_PLUGIN_OPERATION) return
  const record = localPluginOperationHistoryRecord(value)
  if (record === null) return

  const directory = join(userDataDir, 'logs')
  ensurePrivateDirectoryNoFollow(directory, 0o700)
  const filename = join(directory, LOCAL_PLUGIN_OPERATION_HISTORY_FILE)
  let previous: unknown = []
  try {
    previous = JSON.parse(
      readPrivateFileNoFollow(filename, {
        requiredMode: 0o600,
        maxBytes: LOCAL_PLUGIN_OPERATION_HISTORY_MAX_BYTES,
      }).value,
    )
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const records = Array.isArray(previous)
    ? previous
        .slice(-(LOCAL_PLUGIN_OPERATION_HISTORY_LIMIT - 1))
        .map(parseLocalPluginOperationHistoryRecord)
        .filter((record): record is LocalPluginOperationHistoryRecord => record !== null)
    : ([] as LocalPluginOperationHistoryRecord[])
  records.push(record)
  let json = JSON.stringify(records)
  while (Buffer.byteLength(json) + 1 > LOCAL_PLUGIN_OPERATION_HISTORY_MAX_BYTES) {
    records.shift()
    json = JSON.stringify(records)
  }
  atomicWritePrivateFileNoFollow(filename, json + '\n', 0o600)
}

/** Observe the local host as soon as it spawns. The connection manager supplies ownership and phases. */
export function createLocalRecoveryDiagnostics(
  userDataDir: string,
  report: (failure: LocalHostFailure) => void,
  options: LocalRecoveryDiagnosticsOptions = {},
) {
  const logTag = options.logTag ?? '[sidecar]'
  let child: ChildProcess | undefined
  let attemptStart = Date.now()
  let hasRun = false
  let reported = false
  let historyIncomplete = false
  let diagnostic: LocalHostDiagnostic | undefined
  let exit: LocalHostFailure['exit']

  function receive(value: unknown): void {
    if (!isRecord(value)) return
    if (value.type === LOCAL_HOST_DIAGNOSTIC) {
      diagnostic = projectLocalHostDiagnostic(value.evidence) ?? diagnostic
    } else if (value.type === LOCAL_PLUGIN_OPERATION) {
      try {
        recordLocalPluginOperation(userDataDir, value)
      } catch {
        if (!historyIncomplete) console.warn(logTag + ' could not save local plugin operation history')
        historyIncomplete = true
      }
    }
  }

  function onExit(code: number | null, signal: NodeJS.Signals | null): void {
    exit = {
      code: typeof code === 'number' && code >= 0 && code <= 255 ? code : null,
      signal: signal !== null && SIGNALS.includes(signal) ? signal : null,
    }
  }

  function observeHostSpawn(next: ChildProcess): void {
    if (child === next) return
    child?.off('message', receive)
    child?.off('exit', onExit)
    child = next
    attemptStart = Date.now()
    diagnostic = undefined
    exit = undefined
    next.on('message', receive)
    next.once('exit', onExit)
  }

  return {
    observeHostSpawn,
    bind(plane: LocalRecoveryPlane) {
      plane.onLocalStateChange(({ status }) => {
        if (status === 'starting' || status === 'ready') {
          attemptStart = Date.now()
          hasRun = status === 'ready'
          reported = false
          diagnostic = undefined
          exit = undefined
        }
        if (!reported && (status === 'error' || status === 'restart-exhausted')) {
          reported = true
          report({
            phase: hasRun ? 'running' : 'startup',
            state: status,
            since: attemptStart,
            diagnostic,
            exit,
            historyIncomplete,
          })
        }
      })
    },
  }
}
