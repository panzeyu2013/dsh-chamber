/**
 * shell-ipc-plugins-ssh — domain IPC registrations: the ssh plugin READ face
 * (manifest cat → projection) plus the manual chamber host-package seed
 * fallback. No user plugin write surface (apply/undo/materialize) exists in
 * this file; seeding is chamber provisioning, not a
 * plugin-model write (design 21 §6.11), so SSH_SEED_HOST_GRAPH stays.
 */
import type { ShellIpcCtx } from './shell-ipc-ctx.ts'
import { IPC_CHANNELS } from './ipc-events.ts'

export function registerSshPluginHandlers(ctx: ShellIpcCtx): void {
  const { deps } = ctx
  deps.ipc.handle(IPC_CHANNELS.SSH_PLUGIN_LIST, (payload: unknown) =>
    deps.ctx.sshPackages.list((payload as { id: string }).id),
  )
  deps.ipc.handle(IPC_CHANNELS.SSH_SEED_HOST_GRAPH, (payload: unknown) =>
    deps.ctx.sshPackages.seed((payload as { id: string }).id),
  )
}
