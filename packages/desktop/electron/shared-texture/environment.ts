/** Electron-backed operations for the shared-texture presenter (upstream apps/desktop/src/shared-texture/main.ts wiring). */
import { app, sharedTexture } from 'electron'
import { probeSharedTexture } from './probe.ts'
import type { SharedTexturePresenterEnvironment } from './presenter.ts'

/**
 * Build the Main-process environment the presenter reads for platform support,
 * Electron's sharedTexture API and the compositor adapter probe.
 * @returns Environment backed by the live Electron app and sharedTexture module.
 */
export function createElectronSharedTextureEnvironment(): SharedTexturePresenterEnvironment {
  return {
    platform: process.platform,
    gpuCompositingEnabled: () => app.getGPUFeatureStatus().gpu_compositing.startsWith('enabled'),
    sharedTextureApiAvailable: () => typeof sharedTexture.subtle.importSharedTexture === 'function',
    importSharedTexture: info => sharedTexture.subtle.importSharedTexture(info),
    probeSharedTexture,
  }
}
