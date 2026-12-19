import process from 'node:process'
import { installLocalTaskProtection } from './local-task-protection.ts'
import { installLocalFileDragResource } from './local-file-drag-resource.ts'
import { observeLocalPluginOperations } from './local-plugin-observer.ts'

const lifecycle = Symbol.for('dsh-chamber.local-host-lifecycle')
const profileShutdown = Symbol.for('dsh-chamber.local-profile-shutdown')

async function shutdownProfile(ctx, controller) {
  // runProfile's controller forces exit(0) after five seconds. Let slow plugins
  // finish within Chamber's shutdown budget before starting that shorter timer.
  try {
    // Only app-boot's in-memory root Include owns the whole profile tree.
    const entry = ctx.get('loader')?.store?.include
    if (entry?.options?.name === 'cordis:include' && typeof entry.fiber?.dispose === 'function')
      await entry.fiber.dispose()
  } finally {
    // Always release the root context and proxy. A rejected drain still fails
    // the shutdown and must never produce a completion receipt.
    await controller.shutdown(0)
  }
}

/** Attach only private parent-channel observers to a settled host context. */
export function installLocalHostLifecycle(ctx, controller) {
  if (process.send === undefined) return
  // The bundled seed can mount before runProfile returns. The launcher owns the
  // process-wide controller even when the seed context is later reloaded.
  if (typeof controller?.shutdown === 'function') process[profileShutdown] = () => shutdownProfile(ctx, controller)
  if (process[lifecycle]) return
  process[lifecycle] = true
  ctx.effect(() => () => {
    delete process[lifecycle]
  })
  installLocalTaskProtection(ctx, () => process[profileShutdown])
  installLocalFileDragResource(ctx)
  observeLocalPluginOperations(ctx)
}
