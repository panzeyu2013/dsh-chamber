import { getInstanceClient } from '@dsh-chamber/dsh-chamber-client-core/instance-api'

export interface ConnectionReadOptions {
  signal?: AbortSignal
  expectedFingerprint?: string
}

/** A reload/close and a replaced connection can each retire a read, including a queued one. */
export function connectionRead(sourceId: string, options: ConnectionReadOptions) {
  const client = getInstanceClient(sourceId, options.expectedFingerprint)
  const signal = options.signal ? AbortSignal.any([client.signal, options.signal]) : client.signal
  signal.throwIfAborted()
  return { basePath: client.basePath, signal }
}

// Strict Mode can retire a subscription in the same turn. Don't issue a
// desktop operation (which has no transport cancellation) until it survives.
export function scheduleRead(read: (signal: AbortSignal) => void) {
  const controller = new AbortController()
  queueMicrotask(() => {
    if (!controller.signal.aborted) read(controller.signal)
  })
  return () => controller.abort()
}
