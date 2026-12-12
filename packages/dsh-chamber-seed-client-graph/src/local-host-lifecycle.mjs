import process from 'node:process'
import { installLocalTaskProtection } from './local-task-protection.ts'
import { observeLocalPluginOperations } from './local-plugin-observer.ts'

const lifecycle = Symbol.for('dsh-chamber.local-host-lifecycle')

/** Attach only private parent-channel observers to a settled host context. */
export function installLocalHostLifecycle(ctx) {
  if (process.send === undefined || process[lifecycle]) return
  process[lifecycle] = true
  ctx.effect(() => () => {
    delete process[lifecycle]
  })
  installLocalTaskProtection(ctx)
  observeLocalPluginOperations(ctx)
}
