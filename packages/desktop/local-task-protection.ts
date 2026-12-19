import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { PlaneHandle } from '@dsh-chamber/control-plane'
import {
  isLocalShutdownComplete,
  isLocalTaskFacts,
  isLocalTaskLockAction,
  LOCAL_HOST_SHUTDOWN_TIMEOUT_MS,
  LOCAL_TASK_DRAIN_TIMEOUT_MS,
  LOCAL_TASK_PROTECTION,
} from './control-plane-module.ts'
import type {
  LocalTaskAction,
  LocalTaskFacts,
  LocalTaskRequest,
} from '@dsh-chamber/dsh-chamber-wire/local-task-protection'

/**
 * Quit/inspect task-fact deadline shared with the upstream DesktopQuitConfirmation
 * inspection deadline (host-process.ts QUIT_INSPECTION_DEADLINE_MS = 2000) and
 * Swift QuitCoordinator.factsTimeout (2.0 s). The quit-unavailable copy in
 * electron/main.ts also reports 2 seconds; keep this value in lockstep.
 */
export const LOCAL_TASK_INSPECTION_TIMEOUT_MS = 2_000
const INSTALL_HANDOFF_MS = 5000
const NO_TASKS: LocalTaskFacts = { activeTasks: false, scheduledTasks: false }
type LocalHostIpc = NonNullable<PlaneHandle['localHostIpc']>

function requestTasks(
  child: ChildProcess,
  action: Exclude<LocalTaskAction, 'shutdown'>,
  lease?: string,
): Promise<LocalTaskFacts> {
  if (!child.connected) return Promise.reject(new Error('update-tasks-unavailable'))
  const message: LocalTaskRequest = { type: LOCAL_TASK_PROTECTION, id: randomUUID(), action, lease }
  const timeoutMs = isLocalTaskLockAction(action) ? LOCAL_TASK_DRAIN_TIMEOUT_MS : LOCAL_TASK_INSPECTION_TIMEOUT_MS
  const deadline = performance.now() + timeoutMs
  return new Promise((resolve, reject) => {
    function finish(facts?: LocalTaskFacts) {
      clearTimeout(timeout)
      child.off('message', receive)
      child.off('disconnect', unavailable)
      if (facts === undefined) reject(new Error('update-tasks-unavailable'))
      else resolve(facts)
    }
    const unavailable = () => finish()
    const receive = (value: unknown) => {
      if (typeof value !== 'object' || value === null) return
      const reply = value as { type?: unknown; id?: unknown; facts?: unknown; canShutdown?: unknown }
      if (reply.type === LOCAL_TASK_PROTECTION && reply.id === message.id) {
        // An IPC callback can be delivered before an overdue timer after the parent resumes.
        const supported = !isLocalTaskLockAction(action) || reply.canShutdown === true
        finish(supported && performance.now() < deadline && isLocalTaskFacts(reply.facts) ? reply.facts : undefined)
      }
    }
    const timeout = setTimeout(unavailable, timeoutMs).unref()
    child.on('message', receive)
    child.once('disconnect', unavailable)
    try {
      child.send(message, error => {
        if (error) unavailable()
      })
    } catch {
      unavailable()
    }
  })
}

interface ShutdownResult {
  confirmed: boolean
  acknowledged: boolean
  elapsedMs: number
}

// Group disappearance, Node's exit event and the last buffered IPC message can
// arrive in different orders. A zero exit alone can also mean failed disposal.
function requestShutdown(child: ChildProcess, lease: string): Promise<ShutdownResult> {
  if (!child.connected) return Promise.resolve({ confirmed: false, acknowledged: false, elapsedMs: 0 })
  const id = randomUUID()
  const started = performance.now()
  return new Promise(resolve => {
    let acknowledged = false
    function finish(ok: boolean) {
      clearTimeout(timer)
      child.off('message', receive)
      child.off('exit', checkExit)
      child.off('disconnect', disconnected)
      const elapsedMs = performance.now() - started
      resolve({ confirmed: ok && elapsedMs < LOCAL_HOST_SHUTDOWN_TIMEOUT_MS, acknowledged, elapsedMs })
    }
    function checkExit() {
      if (child.signalCode !== null || (child.exitCode !== null && child.exitCode !== 0)) finish(false)
      else if (acknowledged && child.exitCode === 0) finish(true)
    }
    function receive(value: unknown) {
      if (!isLocalShutdownComplete(value, id, lease)) return
      acknowledged = true
      checkExit()
    }
    function disconnected() {
      if (!acknowledged) finish(false)
    }
    const timer = setTimeout(() => finish(false), LOCAL_HOST_SHUTDOWN_TIMEOUT_MS).unref()
    child.on('message', receive)
    child.once('exit', checkExit)
    child.once('disconnect', disconnected)
    try {
      child.send({ type: LOCAL_TASK_PROTECTION, id, action: 'shutdown', lease } satisfies LocalTaskRequest, error => {
        if (error) finish(false)
      })
    } catch {
      finish(false)
    }
  })
}

interface Preparation {
  token: string
  cancelled: boolean
}

/** Both shells fence local starts from the beginning of drain through the install handoff. */
export function createLocalTaskProtection(getPlane: () => PlaneHandle | null) {
  let inspection:
    | { token: string; host: LocalHostIpc | null; action: 'quit' | 'inspect'; facts: LocalTaskFacts }
    | undefined
  let preparing: Preparation | undefined
  let handoff: { token: string; readonly claimed: boolean; claim(): void; retire(): void; cancel(): void } | undefined
  let restoring = false

  function restore(plane: PlaneHandle) {
    if (
      getPlane() !== plane ||
      plane.connectionState !== 'stopped' ||
      plane.localProcessAlive ||
      !plane.localWritersQuiescent ||
      restoring
    )
      return
    // Starting a replacement can take longer than Swift's request deadline.
    // Use the ordinary spawn gates and refuse another inspection until it settles.
    restoring = true
    void plane
      .startLocal()
      .catch(() => {
        console.warn('[sidecar] Could not restore the local instance after a cancelled relaunch')
      })
      .finally(() => {
        restoring = false
      })
  }

  // The five-second window limits Swift's permission to proceed. An explicit
  // abort can arrive later, but only until the next local transition or inspection.
  function beginHandoff(plane: PlaneHandle, token: string, wasRunning: boolean) {
    const expiresAt = Date.now() + INSTALL_HANDOFF_MS
    let claimed = false
    const timeout = setTimeout(() => {
      preparing = undefined
      if (!wasRunning) retire()
    }, INSTALL_HANDOFF_MS).unref()
    const unsubscribe = plane.onLocalStateChange(retire)
    function retire() {
      clearTimeout(timeout)
      unsubscribe()
      preparing = undefined
      handoff = undefined
    }
    handoff = {
      token,
      get claimed() {
        return claimed && getPlane() === plane
      },
      claim() {
        if (!preparing || getPlane() !== plane || Date.now() >= expiresAt || claimed)
          throw new Error('update-tasks-unavailable')
        // Electron owns the install in this process. Once accepted, the updater's
        // abort or a new local transition releases the fence, even on a slow quit.
        clearTimeout(timeout)
        claimed = true
      },
      retire,
      cancel() {
        retire()
        if (wasRunning) restore(plane)
      },
    }
    return { expiresAt }
  }

  function currentHost(plane: PlaneHandle): LocalHostIpc | null {
    if (
      !plane.localWritersQuiescent ||
      plane.connectionState === 'starting' ||
      plane.connectionState === 'restarting'
    ) {
      throw new Error('update-tasks-unavailable')
    }
    if (!plane.localProcessAlive) return null
    const host = plane.localHostIpc
    if (!host?.child.connected) throw new Error('update-tasks-unavailable')
    return host
  }

  return {
    get preparing() {
      return preparing !== undefined
    },

    canStartLocal<T extends { ok: true } | { ok: false; reason: string; cause?: string; retryable?: boolean }>(
      check: () => T,
    ): T | { ok: false; reason: string; cause: 'local-busy'; retryable: false } {
      // Task-protection arms are local busy work (never writer quiescence / stopping-quit).
      return preparing ? { ok: false, reason: 'update-installing', cause: 'local-busy', retryable: false } : check()
    },

    claimHandoff(token: string) {
      if (handoff?.token !== token) throw new Error('update-tasks-unavailable')
      handoff.claim()
    },

    get handoffClaimed() {
      return handoff?.claimed === true
    },

    cancel(token: string) {
      if (handoff?.token === token) handoff.cancel()
      else if (preparing?.token === token) preparing.cancelled = true
      else if (inspection?.token === token) inspection = undefined
    },

    async inspect(
      action: 'quit' | 'inspect',
      prepareInstall: boolean,
    ): Promise<LocalTaskFacts & { installToken?: string }> {
      const plane = getPlane()
      if (plane === null || restoring || (prepareInstall && preparing)) throw new Error('update-tasks-unavailable')
      const host = currentHost(plane)
      const facts = host === null ? NO_TASKS : await requestTasks(host.child, action)
      if (getPlane() !== plane || currentHost(plane) !== host || restoring || (prepareInstall && preparing))
        throw new Error('update-tasks-unavailable')
      if (!prepareInstall) return facts
      handoff?.retire()
      inspection = { token: randomUUID(), host, action, facts }
      return { ...facts, installToken: inspection.token }
    },

    async prepare(token: string) {
      const plane = getPlane()
      const accepted = inspection
      if (plane === null || accepted?.token !== token || preparing || restoring)
        throw new Error('update-tasks-unavailable')
      inspection = undefined
      const { host } = accepted
      if (currentHost(plane) !== host) throw new Error('update-tasks-unavailable')
      const attempt: Preparation = { token, cancelled: false }
      preparing = attempt
      let stopped = false
      let completed: Promise<ShutdownResult> | undefined
      try {
        if (host !== null) {
          const facts = await requestTasks(host.child, accepted.action === 'quit' ? 'lock-quit' : 'lock', token)
          if (getPlane() !== plane || currentHost(plane) !== host || attempt.cancelled)
            throw new Error('update-tasks-unavailable')
          if (
            (facts.activeTasks && !accepted.facts.activeTasks) ||
            (facts.scheduledTasks && !accepted.facts.scheduledTasks)
          )
            throw new Error('update-tasks-changed')
        }
        // Initiate shutdown only inside the connection's retirement barrier, after
        // it has detached crash recovery. A concurrent normal stop gives no receipt.
        try {
          await plane.stopLocal(
            host === null
              ? 'normal'
              : {
                  graceMs: LOCAL_HOST_SHUTDOWN_TIMEOUT_MS,
                  requestShutdown(child) {
                    if (child === host.child) completed = requestShutdown(child, token)
                  },
                },
          )
          stopped = true
        } catch {
          throw new Error('update-tasks-stop-unproven')
        }
        if (host !== null) {
          if (!completed) throw new Error('update-tasks-unavailable')
          const { confirmed, acknowledged, elapsedMs } = await completed
          if (!confirmed || !host.exitedWithoutForce) {
            console.warn(
              `[sidecar] update-tasks-stop-failed elapsedMs=${Math.round(elapsedMs)} receipt=${acknowledged}` +
                ` exitCode=${host.child.exitCode} signal=${host.child.signalCode} exitedWithoutForce=${host.exitedWithoutForce}`,
            )
            throw new Error('update-tasks-stop-failed')
          }
        }
        if (attempt.cancelled || getPlane() !== plane) throw new Error('update-tasks-unavailable')
        return beginHandoff(plane, token, host !== null)
      } catch (error) {
        if (!stopped && host?.child.connected) await requestTasks(host.child, 'unlock', token).catch(() => {})
        preparing = undefined
        if (stopped && completed) restore(plane)
        throw error
      }
    },
  }
}
