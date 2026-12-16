// Isolated child of windows-app-smoke.mjs. Run the same Windows process
// identity query the managed-host lifecycle uses, without logging its result.
import { windowsIdentity } from '../../control-plane/src/win-probes.ts'

const [hostPid, expectedParent] = process.argv.slice(2).map(Number)
if (process.platform !== 'win32' || ![hostPid, expectedParent].every(pid => Number.isSafeInteger(pid) && pid > 0)) {
  process.exitCode = 1
} else {
  try {
    if (windowsIdentity(hostPid).ppid !== String(expectedParent)) process.exitCode = 2
  } catch {
    process.exitCode = 1
  }
}
