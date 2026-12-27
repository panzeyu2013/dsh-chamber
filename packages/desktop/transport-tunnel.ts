import type { InstanceState } from './transport-instance-state.ts'
import { onTransportChildEnd } from './transport-child-shutdown.ts'
import { clearSshChild, recordSshChild } from './ssh-orphan.ts'
import { describeError } from './describe-error.ts'
import { CHILD_LINE_MAX_CHARS, createBoundedLineProcessor } from './bounded-lines.ts'
import type {
  SpawnedProcess,
  TransportInstanceSpec,
  TransportProvider,
  TransportSpawnLease,
} from './transport-provider.ts'

import type { TransportManagerDeps } from './transport-manager-contract.ts'
import { appendLogInternal } from './transport-state.ts'

interface TunnelDeps {
  doSpawn: NonNullable<TransportManagerDeps['spawnFn']>
  stopChild(child: SpawnedProcess): void
  sshOrphanStateDir: string | undefined
  warn(message: string): void
}
interface TunnelAttempt {
  spec: TransportInstanceSpec
  providerForSpec: TransportProvider
  state: Pick<InstanceState, 'child' | 'phase' | 'authFailed' | 'hostKeyFailed' | 'portBindFailed' | 'logs'>
  args: readonly string[]
  valid(): boolean
  markStarted(): void
  failed(verdict: { message: string; requiresUserAction?: boolean; userActionKind?: 'environment' | 'auth' }): void
  dropped(message: string): void
  exited(child: SpawnedProcess, code: number | null, signal: NodeJS.Signals | null): void
}

/** Local -L bind races with the OS ephemeral allocator; ExitOnForwardFailure makes
 * the child exit, and the manager re-allocates without charging a retry attempt. */
// Narrow to actual local listener failures: remote forwarding refusals also use
// generic ssh wording and must go through the normal bounded retry path.
const PORT_BIND_FAILURE_PATTERN = /address already in use|cannot listen/i

/** The spawn environment can contain credentials. Only understood OS codes
 * cross the process boundary, never an exception, path or command line. */
function spawnFailure(error: unknown): Parameters<TunnelAttempt['failed']>[0] {
  try {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR')
      return { message: `failed to spawn transport: ${code}`, userActionKind: 'environment' }
  } catch {
    // A throwing code accessor cannot strand the attempt in connecting.
  }
  return { message: 'failed to spawn transport', userActionKind: 'auth' }
}

/** A child owns its askpass lease and orphan record up to actual exit.
 * The manager owns the retry decision, including failures before spawn. */
export function createTunnelLauncher({ doSpawn, stopChild, sshOrphanStateDir: orphanStateDir, warn }: TunnelDeps) {
  /** Crash-orphan ledger (ssh-orphan.ts): records are per CHILD pid and are removed
   *  on every exit/error path this runtime observes. A crash skips the removal and
   *  the next startup's sweep reclaims the leftover ssh process. Failures here are
   *  diagnostics only — the transport itself must never fail because the ledger did. */
  function childPidOf(child: SpawnedProcess): number | null {
    const pid = child.pid
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : null
  }
  function recordOrphan(child: SpawnedProcess, spec: TransportInstanceSpec): void {
    if (orphanStateDir === undefined) return
    const pid = childPidOf(child)
    if (pid === null) return
    const target = `${spec.user === null ? '' : `${spec.user}@`}${spec.host}:${String(spec.remotePort)}`
    try {
      recordSshChild(orphanStateDir, pid, { target, startedAt: Date.now() })
    } catch (error) {
      warn(`transport-manager: ssh orphan record write failed: ${describeError(error)}`)
    }
  }
  function clearOrphan(child: SpawnedProcess): void {
    if (orphanStateDir === undefined) return
    const pid = childPidOf(child)
    if (pid === null) return
    try {
      clearSshChild(orphanStateDir, pid)
    } catch (error) {
      warn(`transport-manager: ssh orphan record clear failed: ${describeError(error)}`)
    }
  }

  return function launchTunnel({
    spec,
    providerForSpec,
    state,
    args,
    valid,
    markStarted,
    failed,
    dropped,
    exited,
  }: TunnelAttempt): boolean {
    // Provider-owned extra environment (ssh askpass) merges OVER process.env —
    // never replaces it (the child keeps HOME, PATH, …).
    let transportLease: TransportSpawnLease | null = null
    if (providerForSpec.buildStartEnv !== undefined) {
      try {
        transportLease = providerForSpec.buildStartEnv(spec)
      } catch {
        warn(`transport-manager: could not prepare transport environment for ${spec.id}`)
        if (valid()) failed({ message: 'could not prepare transport environment', requiresUserAction: false })
        return false
      }
    }
    let leaseReleased = false
    const releaseTransportLease = () => {
      if (leaseReleased || transportLease === null) return
      leaseReleased = true
      try {
        transportLease.release()
      } catch {
        warn(`transport-manager: could not release transport lease for ${spec.id}`)
      }
    }
    if (!valid()) {
      releaseTransportLease()
      return false
    }
    let child: SpawnedProcess
    try {
      const env = transportLease === null ? undefined : { ...process.env, ...transportLease.env }
      markStarted()
      child = doSpawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env })
    } catch (spawnError) {
      releaseTransportLease()
      if (valid()) failed(spawnFailure(spawnError))
      return false
    }

    recordOrphan(child, spec)
    onTransportChildEnd(child, () => {
      releaseTransportLease()
      clearOrphan(child)
    })
    if (!valid()) {
      stopChild(child)
      return false
    }
    state.child = child
    // A single hint needs a second consecutive hint or exit 255 to confirm it.
    let authLineStreak = 0
    let sawAuthLine = false
    const outputOverflow = () =>
      appendLogInternal(state, 'error', `transport output line dropped: exceeds ${CHILD_LINE_MAX_CHARS} characters`)
    const processStdout = createBoundedLineProcessor(line => {
      let redacted: string
      try {
        redacted = providerForSpec.redactOutput?.(line) ?? line
      } catch {
        // The exception may include sensitive source text: drop the line at the
        // redaction boundary.
        warn('transport-manager: provider.redactOutput threw; stdout dropped')
        appendLogInternal(state, 'error', 'transport output dropped: provider redactor failed')
        return
      }
      if (redacted !== '') appendLogInternal(state, 'info', redacted)
    }, outputOverflow)
    const processStderr = createBoundedLineProcessor(line => {
      // A replaced child's late stderr must never latch a verdict onto the new
      // attempt.
      if (state.child !== child || state.phase === 'idle') return
      if (PORT_BIND_FAILURE_PATTERN.test(line)) state.portBindFailed = true
      let logLine: string
      let terminalAuth: boolean
      let terminalHostKey: boolean
      try {
        const classified = providerForSpec.classifyStderr(line)
        logLine = classified.log
        terminalAuth = classified.terminalAuth
        terminalHostKey = classified.hostKey === true
      } catch {
        // The classifier is also the redaction boundary: never echo its exception
        // or the raw input into logs.
        warn('transport-manager: provider.classifyStderr threw; stderr dropped')
        appendLogInternal(state, 'error', 'transport output dropped: provider classifier failed')
        return
      }
      if (logLine === '') return
      appendLogInternal(state, 'info', logLine)
      if (terminalHostKey) {
        // A ready transport already proved its host key: late chatter must not
        // latch a hostkey verdict onto a healthy incarnation (same rule as auth).
        if (state.phase === 'ready') return
        // Host-key failures have their own terminal class (P0-3): never booked as auth.
        state.hostKeyFailed = true
        appendLogInternal(state, 'error', 'host key verification failed (requires user action)')
      } else if (terminalAuth) {
        // Chatty banners/ProxyCommand output can mention credentials without proving a
        // credential verdict: ONE line is a hint, only the second CONSECUTIVE line is
        // terminal. A ready transport has already proven its identity — late chatter can
        // never latch a credential verdict onto a healthy incarnation.
        if (state.phase === 'ready') return
        authLineStreak += 1
        sawAuthLine = true
        if (authLineStreak >= 2) {
          state.authFailed = true
          appendLogInternal(state, 'error', 'authentication failure detected (requires user action)')
        } else {
          appendLogInternal(
            state,
            'warn',
            'authentication failure hint (1 of 2 consecutive lines) — waiting for confirmation',
          )
        }
      } else {
        // "Consecutive" is the point: an intervening diagnostic line breaks the streak.
        authLineStreak = 0
      }
    }, outputOverflow)
    child.stdout?.on('data', chunk => {
      if (state.child === child) processStdout(String(chunk))
    })
    child.stderr?.on('data', chunk => {
      if (state.child === child) processStderr(String(chunk))
    })
    child.on('exit', (code, exitSignal) => {
      if (state.child === child) {
        processStdout('\n')
        processStderr('\n')
        // ssh exits 255 for every failure of its own (auth, DNS, refused, timeout).
        // Before ready, an auth line already seen on stderr CONFIRMS the credential
        // class even when no second consecutive line arrived; a BARE 255 stays on the
        // bounded retry path (a transient network failure must keep self-healing).
        if (code === 255 && sawAuthLine && !state.authFailed && state.phase !== 'ready') {
          state.authFailed = true
          appendLogInternal(state, 'error', 'authentication failure detected (requires user action)')
        }
      }
      exited(child, code, exitSignal)
    })
    child.on('error', error => {
      if (state.child !== child) return
      // A spawned process still needs termination. Only a failed spawn can lack exit.
      if (child.pid != null) return dropped('transport process error')
      state.child = null
      failed(spawnFailure(error))
    })

    return true
  }
}
