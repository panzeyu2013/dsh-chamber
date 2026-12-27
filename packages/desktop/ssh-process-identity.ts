import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { uptime as osUptime } from 'node:os'
/** Linux USER_HZ for /proc/<pid>/stat field 22 (fixed at 100 on every mainstream arch). */
const LINUX_CLOCK_TICKS_PER_SECOND = 100

export function usablePid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
}

/**
 * Read a live process' start time (epoch ms). Linux: `btime` + `starttime/CLK_TCK`;
 * macOS: `ps -o lstart=`; anything else (or unreadable/hidepid) = null, and the
 * sweep keeps the record instead of guessing.
 */
export function readProcessStartedAt(pid: number, platform: NodeJS.Platform = process.platform): number | null {
  if (!usablePid(pid)) return null
  if (platform === 'linux') return linuxProcessStartedAt(pid)
  if (platform === 'darwin') return darwinProcessStartedAt(pid)
  return null
}

function linuxProcessStartedAt(pid: number): number | null {
  let text: string
  try {
    text = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
  } catch {
    return null
  }
  // comm (field 2) may contain spaces/')': the LAST ')' is the field boundary;
  // the first field after it is state (3), starttime is field 22 → rest index 19.
  const close = text.lastIndexOf(')')
  if (close < 0) return null
  const rest = text
    .slice(close + 1)
    .trim()
    .split(/\s+/u)
  if (rest.length < 20) return null
  const startTicks = Number(rest[19])
  if (!Number.isSafeInteger(startTicks) || startTicks < 0) return null
  const bootMs = linuxBootEpochMs()
  if (bootMs === null) return null
  return bootMs + (startTicks * 1000) / LINUX_CLOCK_TICKS_PER_SECOND
}

function linuxBootEpochMs(): number | null {
  try {
    for (const line of readFileSync('/proc/stat', 'utf8').split('\n')) {
      if (!line.startsWith('btime ')) continue
      const seconds = Number(line.slice('btime '.length).trim())
      return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : null
    }
  } catch {
    /* fall through to the uptime estimate */
  }
  // Same estimate the state-root lease uses when btime is unreadable. The sweep
  // tolerance absorbs the jiffy/precision error.
  const uptimeSeconds = osUptime()
  return Number.isFinite(uptimeSeconds) && uptimeSeconds >= 0 ? Date.now() - uptimeSeconds * 1000 : null
}

function darwinProcessStartedAt(pid: number): number | null {
  try {
    const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (text === '') return null
    const parsed = Date.parse(text)
    return Number.isFinite(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM = a same-numbered process exists but is not ours to signal. It cannot
    // be our ssh child (same uid), so "alive" here is conservative but safe: the
    // start-time check still rejects it.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
