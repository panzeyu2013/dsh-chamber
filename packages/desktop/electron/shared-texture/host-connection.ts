/**
 * Managed-host child-IPC connection options for Electron shared textures.
 *
 * Parent IPC is enabled on Windows only (shared-texture control protocol + local-task
 * protection child IPC). The host launcher wrapper, its --frame-receiver-path argument
 * and the shared-texture channel attach are Windows-only; macOS/Linux Electron are removed.
 */
import type { ChildProcess } from 'node:child_process'

/** Connection options supplied to the control plane for the managed local host. */
export interface SharedTextureHostConnectionOptions {
  readonly parentIpc: boolean
  readonly installedHostArgs: (args: readonly string[]) => readonly string[]
  readonly observeHostSpawn: (child: ChildProcess) => void
}

/** Platform-specific inputs for the managed-host shared-texture connection. */
export interface SharedTextureHostConnectionInputs {
  /** Electron Main process platform. */
  readonly platform: NodeJS.Platform
  /** Development or packaged local-host launcher path. */
  readonly hostLauncher: string
  /** Windows frame-forwarding receiver addon path passed to the launcher. */
  readonly frameReceiverPath: string
  /** Wrap installed CLI arguments through the local-host launcher (installedDiagnosticHostArgs). */
  readonly wrapLauncher: (launcher: string, args: readonly string[]) => readonly string[]
  /** Attach the shared-texture control channel to one spawned managed host. */
  readonly attachHost: (child: ChildProcess) => void
}

/**
 * Build createControlPlane's localConnectionOptions for the managed host.
 * @param inputs - Platform, launcher path, receiver path, and callback seams.
 * @returns Local connection options; only Windows enables parent IPC, launcher wrapping,
 *   --frame-receiver-path and the texture channel attach.
 */
export function createSharedTextureHostConnectionOptions(
  inputs: SharedTextureHostConnectionInputs,
): SharedTextureHostConnectionOptions {
  const windows = inputs.platform === 'win32'
  return {
    parentIpc: windows,
    installedHostArgs: args => {
      if (!windows) return args
      const wrapped = inputs.wrapLauncher(inputs.hostLauncher, args)
      return wrapped === args ? args : [...wrapped, '--frame-receiver-path', inputs.frameReceiverPath]
    },
    observeHostSpawn: child => {
      if (windows) inputs.attachHost(child)
    },
  }
}
