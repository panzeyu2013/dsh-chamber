/** Only a proven absence permits discarding a detached host's PID record. */
import { cimPidLiveness, hasWindowsResidualTree } from './win-probes.ts'

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw error
  }
}

/** An unreadable CIM table cannot exclude descendants of a dead leader. */
export function managedTreeAlive(pid: number): boolean {
  if (process.platform === 'win32') return cimPidLiveness(pid) !== false || hasWindowsResidualTree(pid)
  return pidAlive(-pid) || pidAlive(pid)
}
