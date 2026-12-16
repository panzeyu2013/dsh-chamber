import process from 'node:process'
import { installLocalTaskProtection } from './local-task-protection.ts'
import { installLocalFileDragResource } from './local-file-drag-resource.ts'
import { observeLocalPluginOperations } from './local-plugin-observer.ts'

const lifecycle = Symbol.for('dsh-chamber.local-host-lifecycle')
const profileShutdown = Symbol.for('dsh-chamber.local-profile-shutdown')

/** Attach only private parent-channel observers to a settled host context. */
export function installLocalHostLifecycle(ctx, controller) {
  if (process.send === undefined) return
  // The bundled seed can mount before runProfile returns. The launcher owns the
  // process-wide controller even when the seed context is later reloaded.
  if (typeof controller?.shutdown === 'function') process[profileShutdown] = () => controller.shutdown(0)
  if (process[lifecycle]) return
  process[lifecycle] = true
  ctx.effect(() => () => {
    delete process[lifecycle]
  })
  installLocalTaskProtection(ctx, () => process[profileShutdown])
  installLocalFileDragResource(ctx)
  observeLocalPluginOperations(ctx)
}
