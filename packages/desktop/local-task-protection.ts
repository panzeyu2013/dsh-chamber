import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { PlaneHandle } from '@dsh-chamber/control-plane'
import {
  isLocalTaskFacts,
  isLocalTaskLockAction,
  LOCAL_TASK_DRAIN_TIMEOUT_MS,
  LOCAL_TASK_PROTECTION,
  type LocalTaskAction,
  type LocalTaskFacts,
  type LocalTaskRequest,
} from '@dsh-chamber/dsh-chamber-wire/local-task-protection'

const TASK_REQUEST_TIMEOUT_MS = 1500
const EXIT_EVENT_TIMEOUT_MS = 1_000
const INSTALL_HANDOFF_MS = 5000
const NO_TASKS: LocalTaskFacts = { activeTasks: false, scheduledTasks: false }
type LocalHostIpc = NonNullable<PlaneHandle['localHostIpc']>

function requestTasks(child: ChildProcess, action: LocalTaskAction, lease?: string): Promise<LocalTaskFacts> {
  if (!child.connected) return Promise.reject(new Error('update-tasks-unavailable'))
  const message: LocalTaskRequest = { type: LOCAL_TASK_PROTECTION, id: randomUUID(), action, lease }
  const timeoutMs = isLocalTaskLockAction(action) ? LOCAL_TASK_DRAIN_TIMEOUT_MS : TASK_REQUEST_TIMEOUT_MS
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
      const reply = value as { type?: unknown; id?: unknown; facts?: unknown }
      if (reply.type === LOCAL_TASK_PROTECTION && reply.id === message.id) {
        // An IPC callback can be delivered before an overdue timer after the parent resumes.
        finish(performance.now() < deadline && isLocalTaskFacts(reply.facts) ? reply.facts : undefined)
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

/** Swift lifecycle decisions use one fresh inspection of the owned local host generation. */
export function createLocalTaskProtection(getPlane: () => PlaneHandle | null) {
  let inspection:
    | { token: string; host: LocalHostIpc | null; action: 'quit' | 'inspect'; facts: LocalTaskFacts }
    | undefined
  let preparing = false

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
      return preparing
    },

    async inspect(
      action: 'quit' | 'inspect',
      prepareInstall: boolean,
    ): Promise<LocalTaskFacts & { installToken?: string }> {
      const plane = getPlane()
      if (plane === null || (prepareInstall && preparing)) throw new Error('update-tasks-unavailable')
      const host = currentHost(plane)
      const facts = host === null ? NO_TASKS : await requestTasks(host.child, action)
      if (currentHost(plane) !== host) throw new Error('update-tasks-unavailable')
      if (!prepareInstall) return facts
      inspection = { token: randomUUID(), host, action, facts }
      return { ...facts, installToken: inspection.token }
    },

    async prepare(token: string) {
      const plane = getPlane()
      const accepted = inspection
      if (plane === null || accepted?.token !== token || preparing) throw new Error('update-tasks-unavailable')
      inspection = undefined
      const { host } = accepted
      if (currentHost(plane) !== host) throw new Error('update-tasks-unavailable')
      preparing = true
      try {
        if (host !== null) {
          const facts = await requestTasks(host.child, accepted.action === 'quit' ? 'lock-quit' : 'lock', token)
          if (currentHost(plane) !== host) throw new Error('update-tasks-unavailable')
          if (
            (facts.activeTasks && !accepted.facts.activeTasks) ||
            (facts.scheduledTasks && !accepted.facts.scheduledTasks)
          )
            throw new Error('update-tasks-changed')
        }
        // The host refuses new requests until stopped. The sidecar also fences local respawn
        // through the same gate used by runtime changes until Swift takes over the quit.
        try {
          await plane.stopLocal(host === null ? 'normal' : 'protected')
        } catch {
          throw new Error('update-tasks-stop-unproven')
        }
        if (host !== null) {
          // The OS group probe can settle before Node delivers this child's exit status.
          // Keep the respawn fence up and use only the inspected generation's evidence.
          if (host.child.exitCode === null && host.child.signalCode === null) {
            await once(host.child, 'exit', { signal: AbortSignal.timeout(EXIT_EVENT_TIMEOUT_MS) }).catch(() => {})
          }
          if (!host.exitedWithoutForce) throw new Error('update-tasks-stop-failed')
        }
        const expiresAt = Date.now() + INSTALL_HANDOFF_MS
        setTimeout(() => {
          preparing = false
        }, INSTALL_HANDOFF_MS).unref()
        return { expiresAt }
      } catch (error) {
        if (host?.child.connected) await requestTasks(host.child, 'unlock', token).catch(() => {})
        preparing = false
        throw error
      }
    },
  }
}
