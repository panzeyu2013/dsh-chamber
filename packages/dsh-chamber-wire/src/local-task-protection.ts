/** Messages on the managed local host's private Node parent channel. */
export const LOCAL_TASK_PROTECTION = 'dsh-chamber:local-task-protection'
export const LOCAL_TASK_DRAIN_TIMEOUT_MS = 10_000
export const LOCAL_HOST_SHUTDOWN_TIMEOUT_MS = 10_000
export const LOCAL_TASK_LOCK_LEASE_MS = 35_000

export type LocalTaskAction = 'quit' | 'inspect' | 'lock' | 'lock-quit' | 'unlock' | 'shutdown'

export interface LocalTaskFacts {
  activeTasks: boolean
  scheduledTasks: boolean
}

export interface LocalTaskRequest {
  type: typeof LOCAL_TASK_PROTECTION
  id: string
  action: LocalTaskAction
  lease?: string
}

export function isLocalTaskLockAction(action: unknown): action is 'lock' | 'lock-quit' {
  return action === 'lock' || action === 'lock-quit'
}

export function isLocalTaskRequest(value: unknown): value is LocalTaskRequest {
  if (typeof value !== 'object' || value === null) return false
  const frame = value as Partial<LocalTaskRequest>
  return (
    frame.type === LOCAL_TASK_PROTECTION &&
    typeof frame.id === 'string' &&
    (frame.action === 'quit' ||
      frame.action === 'inspect' ||
      ((isLocalTaskLockAction(frame.action) || frame.action === 'unlock' || frame.action === 'shutdown') &&
        typeof frame.lease === 'string' &&
        frame.lease.length > 0))
  )
}

export interface LocalShutdownComplete {
  type: typeof LOCAL_TASK_PROTECTION
  id: string
  action: 'shutdown-complete'
  lease: string
}

export function isLocalShutdownComplete(value: unknown, id: string, lease: string): boolean {
  if (typeof value !== 'object' || value === null) return false
  const reply = value as Partial<LocalShutdownComplete>
  return (
    reply.type === LOCAL_TASK_PROTECTION &&
    reply.action === 'shutdown-complete' &&
    reply.id === id &&
    reply.lease === lease
  )
}

export function isLocalTaskFacts(value: unknown): value is LocalTaskFacts {
  if (typeof value !== 'object' || value === null) return false
  const facts = value as Partial<LocalTaskFacts>
  return typeof facts.activeTasks === 'boolean' && typeof facts.scheduledTasks === 'boolean'
}
