/**
 * ssh-orphan.ts — crash ledger for spawned ssh tunnel children.
 *
 * A tunnel child (`ssh -N -L …`) is NOT reaped by the kernel when the app dies:
 * it keeps forwarding into its listener until it exits on its own (server-side
 * timeout) or is killed. On POSIX the UDS listener path then still exists and is
 * owned by that orphan, so the next startup reclaims the child BEFORE any new
 * tunnel reuses the path. The stale socket FILE is not swept by directory: the
 * next spawn replaces its own path via StreamLocalBindUnlink=yes, while a
 * uid-wide rm could cut off another live chamber root.
 *
 * Ledger shape: one JSON file per spawned child at
 * `<stateDir>/ssh-children/<pid>.json` = { pid, startedAt, target }.
 * - written right after a successful spawn, removed on every observed child
 *   exit/error (including a replaced/stale child this runtime signalled);
 * - a clean quit therefore leaves nothing, and a crash leaves exactly the set
 *   of children that may still be alive.
 *
 * Sweep identity: "pid alive" alone is NOT ownership — the pid can be reused.
 * The record's wall-clock `startedAt` is compared with the process' actual
 * start time (Linux: /proc/<pid>/stat starttime + /proc/stat btime; macOS:
 * `ps -o lstart=`). A mismatch or an unreadable start time is NOT our process:
 * mismatched records are removed and unverifiable ones are retained for retry.
 * Windows has no ssh UDS tunnel shape here, so record/sweep are no-ops.
 *
 * Pure Node (fs + child_process); no electron, no dependency.
 */
import { processIsAlive, readProcessStartedAt, usablePid } from './ssh-process-identity.ts'
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
export { readProcessStartedAt } from './ssh-process-identity.ts'

/** Subdirectory of the control-plane state root holding one record per ssh child. */
export const SSH_CHILDREN_DIR_NAME = 'ssh-children'
/**
 * Wall-clock tolerance for the recorded start time vs the process' actual start
 * time. Linux derives it from btime (seconds precision) + starttime ticks; macOS
 * lstart has seconds precision too. PID reuse inside this window is extremely
 * unlikely and a false negative only leaves a stale record behind (no kill).
 */
export const SSH_ORPHAN_START_TOLERANCE_MS = 10_000
/** One crash-ledger entry; `target` is non-secret diagnostics (user@host:port). */
export interface SshChildRecord {
  pid: number
  /** Epoch ms captured at spawn (compared with the process' real start time). */
  startedAt: number
  /** Non-secret ssh target for diagnostics only. */
  target: string
}

/** `kept` counts live records awaiting proof of identity or exit after a signal. */
export interface SshOrphanSweepResult {
  killed: number
  removed: number
  kept: number
}

export interface SshOrphanSweepOptions {
  stateDir: string
  /** Platform override (tests); defaults to process.platform. */
  platform?: NodeJS.Platform
  /** Epoch-ms of a live pid's start (tests inject); defaults to the OS reader. */
  readStartedAt?: (pid: number) => number | null
  /** Liveness seam (tests inject); defaults to kill(pid, 0). */
  isAlive?: (pid: number) => boolean
  /** Signal seam (tests inject); defaults to process.kill. */
  signal?: (pid: number, signal: NodeJS.Signals) => void
  /** Non-fatal diagnostics sink. */
  log?: (message: string) => void
  toleranceMs?: number
  /**
   * How long a reclaimed pid gets to exit after SIGTERM before SIGKILL (default
   * 1000ms). The wait is load-bearing, not cosmetic: ssh removes a UDS listener
   * path on exit, so an orphan that is still alive while the NEXT child binds the
   * same path could unlink the fresh listener. 0 disables the wait (tests).
   */
  exitWaitMs?: number
  /** Sync sleep seam (tests); default Atomics.wait. */
  sleepMs?: (ms: number) => void
}

/** True on platforms that have the POSIX ssh UDS tunnel shape. */
export function sshOrphanSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32'
}

/** The crash-ledger directory under the state root. */
export function sshChildrenDir(stateDir: string): string {
  return join(stateDir, SSH_CHILDREN_DIR_NAME)
}

/** Record one spawned child. Returns the record path, or null when unsupported/not-a-real-pid. */
export function recordSshChild(
  stateDir: string,
  pid: number,
  info: { target: string; startedAt?: number },
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!sshOrphanSupported(platform) || !usablePid(pid)) return null
  const dir = sshChildrenDir(stateDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const record: SshChildRecord = {
    pid,
    startedAt: info.startedAt ?? Date.now(),
    // Bounded, non-secret diagnostics: the ssh target may carry a username but never
    // a credential/token, and the file is owner-only.
    target: typeof info.target === 'string' ? info.target.slice(0, 512) : '',
  }
  const path = join(dir, `${String(pid)}.json`)
  writeFileSync(path, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 })
  return path
}

/** Remove the record for one child (clean exit/error); absent record is not an error. */
export function clearSshChild(stateDir: string, pid: number, platform: NodeJS.Platform = process.platform): void {
  if (!sshOrphanSupported(platform) || !usablePid(pid)) return
  try {
    unlinkSync(join(sshChildrenDir(stateDir), `${String(pid)}.json`))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4))

function readRecord(path: string): SshChildRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (!usablePid(record.pid)) return null
  if (typeof record.startedAt !== 'number' || !Number.isFinite(record.startedAt) || record.startedAt <= 0) return null
  if (typeof record.target !== 'string') return null
  return { pid: record.pid, startedAt: record.startedAt, target: record.target }
}

/**
 * Reclaim ssh children left behind by a crashed predecessor. Runs BEFORE the UDS
 * socket directory is removed, so a reclaimed child cannot keep forwarding into a
 * path that is about to disappear. A record is removed in every terminal case:
 * dead pid, malformed record, or a live pid whose start time proves it is a
 * DIFFERENT process (pid reuse → never signalled). Keep records for processes
 * still alive or unverified after the shared exit deadline.
 */
export function sweepSshOrphans(options: SshOrphanSweepOptions): SshOrphanSweepResult {
  const result: SshOrphanSweepResult = { killed: 0, removed: 0, kept: 0 }
  if (!sshOrphanSupported(options.platform ?? process.platform)) return result
  const dir = sshChildrenDir(options.stateDir)
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return result
  }
  const isAlive = options.isAlive ?? processIsAlive
  const signal =
    options.signal ??
    ((pid: number, sig: NodeJS.Signals) => {
      process.kill(pid, sig)
    })
  const readStartedAt = options.readStartedAt ?? ((pid: number) => readProcessStartedAt(pid, options.platform))
  const toleranceMs = options.toleranceMs ?? SSH_ORPHAN_START_TOLERANCE_MS
  const exitWaitMs = options.exitWaitMs ?? 1_000

  const pending = new Map<number, { path: string; startedAt: number }>()
  function retire(path: string) {
    try {
      unlinkSync(path)
      result.removed++
    } catch {
      /* raced */
    }
  }
  function signalOwned(pid: number, sig: NodeJS.Signals, path: string) {
    try {
      signal(pid, sig)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') retire(path)
      else options.log?.(`ssh orphan ${pid} could not be signalled: ${String(error)}`)
      return false
    }
  }
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    const path = join(dir, entry)
    const record = readRecord(path)
    if (!record || entry !== String(record.pid) + '.json' || !isAlive(record.pid)) {
      retire(path)
      continue
    }
    const startedAt = readStartedAt(record.pid)
    if (startedAt === null) {
      result.kept++
      continue
    }
    if (Math.abs(startedAt - record.startedAt) > toleranceMs) {
      retire(path)
      continue
    }
    if (!signalOwned(record.pid, 'SIGTERM', path)) continue
    result.killed++
    if (exitWaitMs > 0) pending.set(record.pid, { path, startedAt })
    else retire(path)
  }
  // Every child gets TERM before waiting. The synchronous startup cost is
  // bounded by one grace period for the entire roster and one escalation.
  function waitForExit(ms: number) {
    const until = performance.now() + ms
    while (pending.size) {
      for (const [pid, { path }] of pending) {
        if (isAlive(pid)) continue
        pending.delete(pid)
        retire(path)
      }
      const remaining = until - performance.now()
      if (!pending.size || remaining <= 0) return
      const delay = Math.min(25, Math.ceil(remaining))
      if (options.sleepMs) options.sleepMs(delay)
      else Atomics.wait(sleeper, 0, 0, delay)
    }
  }
  waitForExit(exitWaitMs)
  for (const [pid, child] of pending) {
    // The PID may have been recycled while the rest of the roster exited.
    const live = readStartedAt(pid)
    if (live !== null && live === child.startedAt && signalOwned(pid, 'SIGKILL', child.path)) continue
    pending.delete(pid)
    if (live === null) result.kept++
    else if (live !== child.startedAt) retire(child.path)
  }
  waitForExit(Math.min(exitWaitMs, 500))
  result.kept += pending.size
  if (result.killed > 0) options.log?.(`reclaimed ${String(result.killed)} orphaned ssh tunnel child(ren)`)
  return result
}
