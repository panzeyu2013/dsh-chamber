/**
 * Electron Main wiring for Windows shared textures (design 23 §3/F9). Keeps the
 * presenter creation, GPU/window/quit lifecycle hooks, renderer import/release IPC
 * registration and managed-host child-IPC connection options out of main.ts, which
 * only calls attachWindow/registerRendererIpc/dispose at its existing hook points.
 */
import { app, ipcMain, type BrowserWindow } from 'electron'
import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import type { IpcSenderLike } from '../../renderer-trust.ts'
import { installedDiagnosticHostArgs } from '../../installed-diagnostic-host-args.ts'
import { SHARED_TEXTURE_CHANNELS } from './channels.ts'
import { createSharedTextureHostConnectionOptions, type SharedTextureHostConnectionOptions } from './host-connection.ts'
import { sharedTextureFrameReceiverPath } from './ingress.ts'
import { createDesktopSharedTextures, type DesktopSharedTextures } from './main.ts'

/** Main-process shared-texture lifecycle owned by Electron Main (one per app process). */
export interface SharedTextureRuntime {
  /** Child-IPC options for createControlPlane's localConnectionOptions. */
  readonly localConnectionOptions: SharedTextureHostConnectionOptions
  /**
   * Attach the window-level reset hooks (committed navigation, renderer loss, window closure).
   * @param win - The current product window.
   */
  attachWindow(win: BrowserWindow): void
  /**
   * Register the renderer import/release IPC handlers behind Main's trusted-sender fence.
   * @param isTrustedSender - The same predicate createTrustedIpc uses for shell IPC.
   */
  registerRendererIpc(isTrustedSender: (event: IpcSenderLike) => boolean): void
  /** Detach the managed-host control channel and dispose the presenter; never rejects. */
  dispose(): Promise<void>
}

/** Native addon root: dev app.getAppPath() (packages/desktop), packaged resources/app.asar.unpacked. */
function sharedTextureNativeRoot(): string {
  return app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked') : app.getAppPath()
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create the shared-texture presenter and wire the app-level GPU-exit reset plus the
 * managed host's parent-IPC launcher arguments (--frame-receiver-path) and channel attach.
 * @param window - Current product window getter (undefined while none exists).
 * @returns The runtime with lifecycle hooks used by main.ts.
 */
export function createSharedTextureRuntime(window: () => BrowserWindow | undefined): SharedTextureRuntime {
  const root = sharedTextureNativeRoot()
  const textures: DesktopSharedTextures = createDesktopSharedTextures(root, window)
  const hostLauncher = app.isPackaged
    ? join(root, 'dist', 'local-host-launcher.js')
    : join(app.getAppPath(), 'local-host-launcher.ts')
  const frameReceiverPath = sharedTextureFrameReceiverPath(root)
  let cleanup: (() => void) | null = null

  app.on('child-process-gone', (_event, details) => {
    // A new GPU process can composite on another adapter (upstream GPU-exit reset).
    if (details.type !== 'GPU') return
    const reset = textures.reset({ gpuProcessGone: true })
    void reset.catch((error: unknown) => {
      console.error('[dsh-chamber] GPU 进程退出后共享纹理重置失败：', describeError(error))
    })
  })

  const attachHost = (child: ChildProcess): void => {
    cleanup?.()
    let stopped = false
    let released = false
    const detach = textures.channel.attach(child, {
      stopping: () => stopped || child.exitCode !== null || child.signalCode !== null,
      fail: error => {
        // A late send-callback error from an already released generation must not tear down
        // the textures of the host generation that replaced it.
        if (released) return
        console.error('[dsh-chamber] 共享纹理宿主控制通道失败：', describeError(error))
        // Upstream DesktopHostProcess.fail -> onFailure -> textures.dispose. The control plane
        // restarts a terminated host, so a broken control channel ends this host generation.
        void textures.dispose().catch((disposeError: unknown) => {
          console.error('[dsh-chamber] 共享纹理清理失败：', describeError(disposeError))
        })
        try { child.kill() } catch { /* the process may already be gone */ }
      },
    })
    const release = (): void => {
      if (released) return
      released = true
      stopped = true
      detach()
      child.off('exit', release)
      child.off('disconnect', release)
      if (cleanup === release) cleanup = null
      void textures.dispose().catch((error: unknown) => {
        console.error('[dsh-chamber] 共享纹理清理失败：', describeError(error))
      })
    }
    cleanup = release
    child.once('exit', release)
    child.once('disconnect', release)
  }

  // Parent IPC runs on Windows only (Electron only Windows); the launcher wrapper, receiver
  // argument and shared-texture channel attach are Windows-only (host-connection.ts owns policy).
  const localConnectionOptions: SharedTextureHostConnectionOptions = createSharedTextureHostConnectionOptions({
    platform: process.platform,
    hostLauncher,
    frameReceiverPath,
    wrapLauncher: installedDiagnosticHostArgs,
    attachHost,
  })

  let rendererIpcRegistered = false
  return {
    localConnectionOptions,
    attachWindow(win) {
      // Committed cross-document navigation replaces the document: settle the previous
      // document's sent textures as invalidated and drop its imports (upstream did-navigate reset).
      win.webContents.on('did-navigate', () => {
        void textures.reset().catch((error: unknown) => {
          console.error('[dsh-chamber] 导航后共享纹理清理失败：', describeError(error))
        })
      })
      // Renderer loss makes its texture references unobservable (upstream render-process-gone reset).
      win.webContents.on('render-process-gone', () => {
        void textures.reset().catch((error: unknown) => {
          console.error('[dsh-chamber] 渲染进程退出后共享纹理清理失败：', describeError(error))
        })
      })
      win.on('closed', () => {
        void textures.reset().catch((error: unknown) => {
          console.error('[dsh-chamber] 窗口关闭后共享纹理清理失败：', describeError(error))
        })
      })
    },
    registerRendererIpc(isTrustedSender) {
      if (rendererIpcRegistered) return
      rendererIpcRegistered = true
      // Renderer texture reports (upstream DESKTOP_IPC.sharedTextureImported/Released):
      // only the trusted product document main frame may report an import result or release.
      ipcMain.on(SHARED_TEXTURE_CHANNELS.sharedTextureImported, (event, id: unknown, result: unknown) => {
        if (typeof id !== 'number' || !isTrustedSender(event)) return
        textures.rendererImported(id, result)
      })
      ipcMain.on(SHARED_TEXTURE_CHANNELS.sharedTextureReleased, (event, id: unknown) => {
        if (typeof id !== 'number' || !isTrustedSender(event)) return
        textures.rendererReleased(id)
      })
    },
    dispose() {
      cleanup?.()
      cleanup = null
      return textures.dispose().catch((error: unknown) => {
        console.error('[dsh-chamber] 共享纹理清理失败：', describeError(error))
      })
    },
  }
}
