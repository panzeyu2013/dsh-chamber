/**
 * Native artifact carriers for the open-in plugin. Upstream
 * `window.dshDesktop.fileActions` / `fileDrag` (apps/desktop/src/preload-app.ts,
 * @deepseek-ai/dsh-client-ui-file-actions/types, @deepseek-ai/dsh-util-file-drag)
 * carry save and Windows drag. Swift drag uses the Blob URL carrier on
 * `window.dshChamber.artifactTransfer`, which also provides Swift save fallback
 * and Office Quick Look.
 */

/** Upstream `FileSaveResult` (@deepseek-ai/dsh-client-ui-file-actions/types). */
export type FileSaveResult =
  | { readonly status: 'cancelled' }
  | { readonly status: 'requested' }
  | { readonly status: 'saved'; readonly path: string }

/** Upstream `DesktopFileSource` (@deepseek-ai/dsh-util-file-drag). */
export type DesktopFileSource = {
  readonly name?: string | undefined
  readonly mediaType: string
  readonly outputExtension?: string | undefined
} & (
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'resource'; readonly address: string; readonly sha256?: string; readonly size?: number }
)

/** Upstream `DesktopFileActions` (@deepseek-ai/dsh-client-ui-file-actions/types). */
export interface DesktopFileActions {
  save(
    this: void,
    request: { url: string; name?: string; mediaType?: string; mode: 'download' | 'saveAs' },
  ): Promise<FileSaveResult>
  readClipboardImage(this: void, url: string): Promise<{ bytes: Uint8Array; mediaType: string }>
}

/** Upstream `dshDesktop.fileDrag` (@deepseek-ai/dsh-util-file-drag; the branded
 *  handle/request ids are plain strings at the renderer boundary). */
export interface DesktopFileDrag {
  prepare(this: void, source: DesktopFileSource, requestId: string): Promise<string | undefined>
  cancel(this: void, requestId: string): void
  start(this: void, handle: string): Promise<boolean>
  release(this: void, handle: string): void
}

/** Swift `window.dshChamber.artifactTransfer` slice consumed here (A bridge). */
export interface ArtifactTransferSurface {
  save(request: { url: string; name: string; mode: 'saveAs' }): Promise<FileSaveResult>
  dragPrepare(request: { request: string; url: string; name: string }): Promise<string>
  dragCancel(request: string): Promise<void>
  dragStart(handle: string): Promise<boolean>
  dragRelease(handle: string): Promise<void>
  previewOffice(request: { request: string; url: string; name: string }): Promise<void>
  closeOfficePreview(request: string): Promise<void>
}

/** The desktop carriers this plugin reads from `window` (each member stays
 *  optional: the two shells install different subsets). */
export interface ArtifactCarrierWindow {
  readonly dshDesktop?: {
    readonly fileActions?: Partial<DesktopFileActions>
    readonly fileDrag?: Partial<DesktopFileDrag>
  }
  readonly dshChamber?: {
    readonly artifactTransfer?: Partial<ArtifactTransferSurface>
    readonly openIn?: { open?: (...args: unknown[]) => unknown }
  }
}

/** Save/drag operations the artifact UI drives; blob and object-URL adaptation
 *  stays inside the carrier adapter, never in the component. */
export interface ArtifactBridge {
  save(request: { blob: Blob; name: string; mode: 'saveAs' }): Promise<FileSaveResult>
  /** The Windows adapter rechecks ownership after the asynchronous byte copy. */
  dragPrepare(request: { request: string; blob: Blob; name: string }, isCurrent?: () => boolean): Promise<string>
  dragCancel(request: string): Promise<void>
  dragStart(handle: string): Promise<boolean>
  dragRelease(handle: string): Promise<void>
}

/** The Swift Office Quick Look carrier (no upstream `dshDesktop` equivalent). */
export interface OfficePreviewCarrier {
  previewOffice(request: { request: string; url: string; name: string }): Promise<void>
  closeOfficePreview(request: string): Promise<void>
}

function resolveSave(win: ArtifactCarrierWindow): ArtifactBridge['save'] | undefined {
  const desktopSave = win.dshDesktop?.fileActions?.save
  if (typeof desktopSave === 'function') {
    return async ({ blob, name, mode }) => {
      const url = URL.createObjectURL(blob)
      try {
        const request: { url: string; name: string; mediaType?: string; mode: 'saveAs' } = { url, name, mode }
        if (blob.type !== '') request.mediaType = blob.type
        return await desktopSave(request)
      } finally {
        URL.revokeObjectURL(url)
      }
    }
  }
  const transferSave = win.dshChamber?.artifactTransfer?.save
  if (typeof transferSave === 'function') {
    return async ({ blob, name, mode }) => {
      const url = URL.createObjectURL(blob)
      try {
        return await transferSave({ url, name, mode })
      } finally {
        URL.revokeObjectURL(url)
      }
    }
  }
  return undefined
}

type DragOperations = Pick<ArtifactBridge, 'dragPrepare' | 'dragCancel' | 'dragStart' | 'dragRelease'>

function resolveDrag(win: ArtifactCarrierWindow): DragOperations | undefined {
  const transfer = win.dshChamber?.artifactTransfer
  if (
    transfer !== undefined &&
    typeof transfer.dragPrepare === 'function' &&
    typeof transfer.dragCancel === 'function' &&
    typeof transfer.dragStart === 'function' &&
    typeof transfer.dragRelease === 'function'
  ) {
    const prepare = transfer.dragPrepare
    const cancel = transfer.dragCancel
    const start = transfer.dragStart
    const release = transfer.dragRelease
    return {
      dragPrepare: async ({ request, blob, name }) => {
        const url = URL.createObjectURL(blob)
        try {
          return await prepare({ request, url, name })
        } finally {
          URL.revokeObjectURL(url)
        }
      },
      dragCancel: request => cancel(request),
      dragStart: handle => start(handle),
      dragRelease: handle => release(handle),
    }
  }
  const fileDrag = win.dshDesktop?.fileDrag
  if (
    fileDrag !== undefined &&
    typeof fileDrag.prepare === 'function' &&
    typeof fileDrag.cancel === 'function' &&
    typeof fileDrag.start === 'function' &&
    typeof fileDrag.release === 'function'
  ) {
    const prepare = fileDrag.prepare
    const cancel = fileDrag.cancel
    const start = fileDrag.start
    const release = fileDrag.release
    return {
      dragPrepare: async ({ request, blob, name }, isCurrent) => {
        const bytes = new Uint8Array(await blob.arrayBuffer())
        if (isCurrent && !isCurrent()) throw new DOMException('Drag superseded', 'AbortError')
        const handle = await prepare({ kind: 'bytes', bytes, name, mediaType: blob.type }, request)
        if (handle === undefined) throw new Error('File preparation unavailable')
        return handle
      },
      dragCancel: request => {
        cancel(request)
        return Promise.resolve()
      },
      dragStart: handle => start(handle),
      dragRelease: handle => {
        release(handle)
        return Promise.resolve()
      },
    }
  }
  return undefined
}

/**
 * Resolve the native save/drag operations for this document.
 * @param win - document window carrier slice.
 * @returns the bridge when both save and drag carriers are complete, else undefined.
 */
export function resolveArtifactBridge(win: ArtifactCarrierWindow | undefined): ArtifactBridge | undefined {
  if (win === undefined) return undefined
  const save = resolveSave(win)
  const drag = resolveDrag(win)
  if (save === undefined || drag === undefined) return undefined
  return { save, ...drag }
}

/**
 * Resolve the Swift-only Office Quick Look carrier.
 * @param win - document window carrier slice.
 * @returns the preview bridge when the Swift artifactTransfer exposes both
 *  preview calls; Electron has no upstream equivalent and resolves undefined
 *  so no preview entry is registered.
 */
export function resolveOfficePreviewBridge(win: ArtifactCarrierWindow | undefined): OfficePreviewCarrier | undefined {
  const transfer = win?.dshChamber?.artifactTransfer
  const previewOffice = transfer?.previewOffice
  const closeOfficePreview = transfer?.closeOfficePreview
  if (typeof previewOffice !== 'function' || typeof closeOfficePreview !== 'function') return undefined
  return {
    previewOffice: request => previewOffice(request),
    closeOfficePreview: request => closeOfficePreview(request),
  }
}

/**
 * Whether this document runs inside a native desktop shell (the official
 * `dshDesktop` carrier or the Swift `dshChamber` bridge). Web and gateway
 * pages expose neither.
 * @param win - document window carrier slice.
 */
export function hasDesktopOpenInCarrier(win: ArtifactCarrierWindow | undefined): boolean {
  if (win === undefined) return false
  if (win.dshDesktop !== undefined) return true
  const chamber = win.dshChamber
  return typeof chamber?.openIn?.open === 'function' || chamber?.artifactTransfer !== undefined
}
