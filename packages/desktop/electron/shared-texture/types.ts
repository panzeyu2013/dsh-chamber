/**
 * Local type declarations for Windows Electron shared textures, adapted from
 * upstream apps/desktop-host/src/types.ts, apps/desktop/src/ipc.ts and
 * packages/shared-texture/shared-texture/src/types.ts. The upstream workspace
 * packages are not dependencies of @dsh-chamber/desktop, so the exact wire and
 * client shapes are declared here instead of imported.
 */

/** Host control request; Main validates every field before Electron or native work. */
export type SharedTextureHostRequest =
  | { op: 'capabilities' }
  | {
      /** Main replies with the LUID text of Chromium's compositor adapter or null. */
      op: 'adapter-luid'
      /** Deadline in milliseconds for exporting the compositor texture whose adapter Main reads. */
      timeoutMs: number
    }

/** Whether the presentation host presents shared textures; a reason accompanies false. */
export interface SharedTextureCapabilities {
  supported: boolean
  reason?: string
}

/** Main's capabilities: what the sharedTexture service reports, plus what the Host needs to reach Main. */
export interface SharedTextureMainCapabilities extends SharedTextureCapabilities {
  /** Electron main process. */
  pid: number
  /** Hop addon the Desktop Host loads; present whenever textures are supported. */
  hop?: { addon: string }
  /** Ingress endpoint the hop connects to; present whenever textures are supported. */
  ingress?: { endpoint: string }
}

/** Host -> Main message on the managed host child-process channel; requestId is a positive safe integer. */
export interface SharedTextureHostMessage {
  type: 'shared-texture'
  requestId: number
  request: SharedTextureHostRequest
}

/** Main -> Host reply correlated by requestId; exactly one of value and error is present. */
export interface SharedTextureMainReply {
  type: 'shared-texture'
  requestId: number
  value?: unknown
  error?: string
}

/** The requesting managed host: the only process whose ingress connection Main accepts. */
export interface SharedTextureHostLink {
  readonly pid: number
}

/** Borrowed shared frame; the consumer releases it once it no longer uses frame. */
export interface SharedTextureLease {
  frame: VideoFrame
  /** The presenting host consumer's metadata, parsed from the JSON text it sent; null when it sent none. */
  metadata: unknown
  release(): void
}

/**
 * Renderer texture bridge exposed as dshDesktop.textures to the product document.
 * The document consumes every texture the Host presents; it cannot request, resize, or close textures.
 */
export interface SharedTextureClientExport {
  /**
   * Register the single consumer of presented textures; each delivered lease must be released.
   * @param listener - Takes ownership of each delivered lease.
   * @returns Disposer that stops future delivery without releasing delivered leases.
   */
  onFrame(listener: (lease: SharedTextureLease) => void): () => void
}
