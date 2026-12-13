import process from 'node:process'
import type { Context } from '@deepseek-ai/cordis'
import { installDesktopQuitInspection, installDesktopUpdateTaskControl } from './upstream-task-inspection.mjs'
import {
  isLocalTaskLockAction,
  isLocalTaskRequest,
  LOCAL_TASK_DRAIN_TIMEOUT_MS,
  LOCAL_TASK_PROTECTION,
  type LocalTaskFacts,
} from '@dsh-chamber/dsh-chamber-wire/local-task-protection'

// Cover Swift's full 20s prepare deadline, including the protected host's disposal window.
const LOCK_LEASE_MS = LOCAL_TASK_DRAIN_TIMEOUT_MS + 10_000

/** Mount on the managed host's private parent channel. There is no Web endpoint. */
export function installLocalTaskProtection(ctx: Context): void {
  if (process.send === undefined) return
  const inspectQuit = installDesktopQuitInspection(ctx)
  const controlUpdate = installDesktopUpdateTaskControl(ctx)
  let lock: { lease: string; timeout: NodeJS.Timeout } | undefined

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
    if (!isLocalTaskRequest(message)) return
    const locking = isLocalTaskLockAction(message.action)
    const send = (facts: LocalTaskFacts | null) => {
      if (process.connected) {
        process.send?.({ type: LOCAL_TASK_PROTECTION, id: message.id, facts }, error => {
          if (error && locking && message.lease !== undefined) void release(message.lease)
        })
      }
    }
    void (async () => {
      if (message.action === 'quit') return inspectQuit()
      if (message.action === 'unlock' && message.lease !== undefined) await release(message.lease)
      if (!locking) {
        return { activeTasks: await controlUpdate('inspect'), scheduledTasks: false }
      }
      const lease = message.lease
      if (lease === undefined || lock !== undefined) return null
      // Release admission even if a request never drains or its parent abandons the attempt.
      lock = {
        lease,
        timeout: setTimeout(() => {
          void release(lease)
        }, LOCK_LEASE_MS).unref(),
      }
      try {
        const activeTasks = await controlUpdate('lock')
        const facts = message.action === 'lock-quit' ? await inspectQuit() : { activeTasks, scheduledTasks: false }
        return lock?.lease === lease ? facts : null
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
