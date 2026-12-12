import { randomUUID } from 'node:crypto'
import process from 'node:process'
import type { Context } from '@deepseek-ai/cordis'
import {
  LOCAL_PLUGIN_OPERATION,
  projectLocalPluginOperation,
} from '@dsh-chamber/dsh-chamber-wire/local-plugin-operation'

/** Best-effort operation evidence on the managed host's private IPC channel. */
export function observeLocalPluginOperations(ctx: Context): void {
  if (process.send === undefined) return
  const runId = randomUUID()
  let inFlight = 0
  let transportDropped = 0
  // The upstream manager owns the event at runtime. This consumer only reads its diagnostic projection.
  const events = ctx as unknown as { on(name: 'plugin-manager/operation', listen: (event: unknown) => void): void }
  events.on('plugin-manager/operation', value => {
    const operation = projectLocalPluginOperation(value)
    if (operation === null) return
    if (!process.connected || inFlight >= 32) {
      transportDropped += 1
      return
    }
    inFlight += 1
    try {
      process.send?.({ type: LOCAL_PLUGIN_OPERATION, operation, runId, transportDropped }, error => {
        inFlight -= 1
        if (error) transportDropped += 1
      })
    } catch {
      inFlight -= 1
      transportDropped += 1
    }
  })
}
