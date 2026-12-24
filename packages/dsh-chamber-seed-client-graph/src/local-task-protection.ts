import process from 'node:process'
import type { Context } from '@deepseek-ai/cordis'
import { installDesktopQuitInspection, installDesktopUpdateTaskControl } from './upstream-task-inspection.mjs'
import {
  isLocalTaskLockAction,
  isLocalTaskRequest,
  LOCAL_HOST_SHUTDOWN_TIMEOUT_MS,
  LOCAL_TASK_LOCK_LEASE_MS,
  LOCAL_TASK_PROTECTION,
  type LocalShutdownComplete,
  type LocalTaskFacts,
} from '@dsh-chamber/dsh-chamber-wire/local-task-protection'

// dsh can exit(0) inside shutdown on disposal failure or timeout. Only a
// completed shutdown gets a receipt, flushed before disconnecting the IPC pipe.
async function shutdownHost(shutdown: () => Promise<void>, reply: LocalShutdownComplete): Promise<void> {
  // Bound both teardown stages even if the parent disappears during disposal.
  // Every path below exits the process, including a failed IPC flush.
  setTimeout(() => process.exit(1), LOCAL_HOST_SHUTDOWN_TIMEOUT_MS)
  await shutdown()
  const send = process.send?.bind(process)
  if (process.connected && send) {
    await new Promise<void>((resolve, reject) => {
      send(reply, error => (error ? reject(error) : resolve()))
    })
    if (process.connected) process.disconnect?.()
  }
  process.exit()
}

/** Mount on the managed host's private parent channel. There is no Web endpoint. */
export function installLocalTaskProtection(ctx: Context, getShutdown: () => (() => Promise<void>) | undefined): void {
  if (process.send === undefined) return
  const inspectQuit = installDesktopQuitInspection(ctx)
  const controlUpdate = installDesktopUpdateTaskControl(ctx)
  let lock: { lease: string; ready: boolean; deadline: number; timeout: NodeJS.Timeout } | undefined
  let closing = false

  async function release(lease: string): Promise<void> {
    if (lock?.lease !== lease) return
    clearTimeout(lock.timeout)
    lock = undefined
    await controlUpdate('unlock').catch(() => {})
  }

  function releaseCurrent(): void {
    if (lock !== undefined) void release(lock.lease)
  }

  function receive(message: unknown): void {
    if (closing || !isLocalTaskRequest(message)) return
    if (message.action === 'shutdown') {
      const shutdown = getShutdown()
      if (!shutdown || !lock?.ready || lock.lease !== message.lease || performance.now() >= lock.deadline) return
      closing = true
      clearTimeout(lock.timeout)
      lock = undefined // Keep admission closed, including during context disposal.
      void shutdownHost(shutdown, {
        type: LOCAL_TASK_PROTECTION,
        id: message.id,
        lease: message.lease,
        action: 'shutdown-complete',
      }).catch(() => process.exit(1))
      return
    }
    const locking = isLocalTaskLockAction(message.action)
    const send = (facts: LocalTaskFacts | null) => {
      if (process.connected) {
        process.send?.({ type: LOCAL_TASK_PROTECTION, id: message.id, facts, canShutdown: !!getShutdown() }, error => {
          if (error && locking && message.lease !== undefined) void release(message.lease)
        })
      }
    }
    void (async () => {
      if (message.action === 'quit') return inspectQuit()
      if (message.action === 'unlock' && message.lease !== undefined) await release(message.lease)
      if (!locking) {
        return { activeTasks: (await controlUpdate('inspect')) !== null, scheduledTasks: false }
      }
      const lease = message.lease
      if (lease === undefined || lock !== undefined || !getShutdown()) return null
      // Release admission even if a request never drains or its parent abandons the attempt.
      lock = {
        lease,
        ready: false,
        deadline: performance.now() + LOCAL_TASK_LOCK_LEASE_MS,
        timeout: setTimeout(() => {
          void release(lease)
        }, LOCAL_TASK_LOCK_LEASE_MS).unref(),
      }
      try {
        const activeTasks = (await controlUpdate('lock')) !== null
        const facts = message.action === 'lock-quit' ? await inspectQuit() : { activeTasks, scheduledTasks: false }
        if (lock?.lease !== lease || performance.now() >= lock.deadline) return null
        lock.ready = true
        return facts
      } catch {
        await release(lease)
        return null
      }
    })().then(send, () => send(null))
  }

  ctx.effect(() => {
    process.on('message', receive)
    process.once('disconnect', releaseCurrent)
    return () => {
      process.off('message', receive)
      process.off('disconnect', releaseCurrent)
      releaseCurrent()
    }
  })
}
