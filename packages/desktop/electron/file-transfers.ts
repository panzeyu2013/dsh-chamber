/**
 * Native file actions and drag handlers for the Windows shell. One instance
 * owns the session download gate and pending transfers across window recreation.
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { BrowserWindow, DownloadItem, NativeImage, WebContents } from 'electron'
import { describeUnknownError } from '../deep-link.ts'
import type { TrustedIpc } from '../renderer-trust.ts'
import {
  FILE_DOWNLOAD_HASH_PREFIX,
  fileDownloadRequestUrl,
  isFileDownloadRequestUrl,
  parseFileSaveRequest,
  readClipboardImage,
  removeReservedDownloadFile,
  reserveUniqueDownloadPath,
  resolveFileActionLimits,
  resolveFileDownloadTimeoutMs,
  ensureDownloadsDirectory,
  resolveFileSaveDestinationName,
  resolveMainPageDownloadName,
} from '../file-actions.ts'
import type { FileSaveRequest } from '../file-actions.ts'
import {
  cancellable,
  isValidFileDragRequestId,
  parseFileDragRequest,
  resolveLocalHostDragBorrow,
  verifyBorrowedDragFile,
} from '../file-drag.ts'
import type { BorrowedDragResource, LocalFileDragHost } from '../file-drag.ts'
import { DragFiles } from '../file-drag-files.ts'
import { DESKTOP_FILE_CHANNELS } from '../file-transfer-channels.ts'

// Native file save (upstream file-actions.ts / windows-platform file-actions.ts): each
// request is identified by its #dsh-download=<id> fragment and matched in will-download.
interface PendingFileSaveEntry {
  readonly owner: BrowserWindow
  readonly request: FileSaveRequest
  readonly resolve: (result: { status: 'saved'; path: string } | { status: 'cancelled' }) => void
  readonly reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | null
  item: DownloadItem | null
  reserved: string | null
  settled: boolean
  readonly onClosed: () => void
  readonly onNavigate: (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => void
}

/** Remove a reserved/partial download destination only after its download handle closed. */
function cleanupReservedFile(reserved: string | null): void {
  if (reserved === null) return
  try {
    removeReservedDownloadFile(reserved)
  } catch (error) {
    console.warn('[dsh-chamber] 取消/失败下载的占位文件清理失败：', describeUnknownError(error))
  }
}

/** Swift WebDownloads implicit policy: main-window http(s)/blob anchor/navigation downloads
 *  reach Chromium's default Downloads; other schemes stay rejected. */
function isAllowedMainPageDownloadUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:' || protocol === 'blob:'
  } catch {
    return false
  }
}

interface FileTransferDeps {
  app: Pick<Electron.App, 'getPath' | 'getFileIcon'>
  ipcMain: Pick<Electron.IpcMain, 'handle' | 'removeHandler'>
  shell: Pick<Electron.Shell, 'showItemInFolder'>
  getMainWindow: () => BrowserWindow | null
  getLocalHost: () => LocalFileDragHost | null
}

export function createFileTransfers({ app, ipcMain, shell, getMainWindow, getLocalHost }: FileTransferDeps) {
  /** v2 browser download gate is session-scoped; install once even when the window is recreated. */
  let browserDownloadGateInstalled = false
  const pendingFileSaves = new Map<string, PendingFileSaveEntry>()
  const clipboardReads = new Set<AbortController>()
  // Native file drag (upstream file-drag.ts file-drag-files.ts): temp files, prep aborts and
  // per-handle icons live until drag start/release or quit cleanup.
  let fileTransferIpcInstalled = false
  let fileDragFiles: DragFiles | null = null
  const fileDragPreparations = new Map<string, AbortController>()
  const fileDragIcons = new Map<string, NativeImage>()
  // F17: Host-borrowed files keep their verified local identity until startDrag/release;
  // release only forgets the borrowed entry (never deletes the Host file).
  const borrowedDragFiles = new Map<string, BorrowedDragResource>()
  const pendingFileDragOperations = new Set<Promise<unknown>>()
  // This document's successfully saved file paths (Swift ArtifactTransfer saved receipts):
  // dshDesktop.fileActions.reveal only reveals paths from this whitelist; cleared with the
  // document on navigation / window close / renderer crash.
  const savedFileReceipts = new Set<string>()

  /** Drop the per-request listeners/timer/map entry once a file save settles. */
  function clearPendingFileSave(requestId: string): void {
    const entry = pendingFileSaves.get(requestId)
    if (entry === undefined) return
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    pendingFileSaves.delete(requestId)
    entry.owner.removeListener('closed', entry.onClosed)
    if (!entry.owner.isDestroyed()) entry.owner.webContents.removeListener('did-start-navigation', entry.onNavigate)
  }

  /** Settle one native save request; cleanup only the reserved placeholder on failure/cancel. */
  function settlePendingFileSave(
    requestId: string,
    outcome: { status: 'saved'; path: string } | { status: 'cancelled' } | { status: 'failed'; error: Error },
  ): void {
    const entry = pendingFileSaves.get(requestId)
    if (entry === undefined || entry.settled) return
    entry.settled = true
    clearPendingFileSave(requestId)
    if (outcome.status !== 'saved') {
      try {
        entry.item?.cancel()
      } catch {
        /* already gone */
      }
      // 预留文件绝不在 item.done 前删除：Windows 上 Chromium 仍持有打开句柄，提前
      // 删除会失败/残留。done 回调负责清理；timeout/abort 仍立即结算 promise。
      if (entry.item === null) cleanupReservedFile(entry.reserved)
      if (outcome.status === 'failed') entry.reject(outcome.error)
      else entry.resolve({ status: 'cancelled' })
      return
    }
    entry.resolve(outcome)
  }

  function cancelPendingFileSave(requestId: string): void {
    settlePendingFileSave(requestId, { status: 'cancelled' })
  }

  function failPendingFileSave(requestId: string, error: Error): void {
    settlePendingFileSave(requestId, { status: 'failed', error })
  }

  /**
   * Combined session will-download gate (upstream file-actions + chamber browser gate):
   * #dsh-download= requests are matched to the pending save entry BEFORE the browser
   * gate. Only the main page can start ordinary http(s) or blob downloads. Returns true when the download was a file-save request.
   */
  function handleFileSaveDownload(preventDefault: () => void, item: DownloadItem, contents: WebContents): boolean {
    const chain = item.getURLChain()
    const url = chain[0] ?? item.getURL()
    if (!isFileDownloadRequestUrl(url)) return false
    let requestId = ''
    try {
      requestId = new URL(url).hash.slice(1 + FILE_DOWNLOAD_HASH_PREFIX.length)
    } catch {
      requestId = ''
    }
    const entry = pendingFileSaves.get(requestId)
    if (entry === undefined || entry.settled || entry.item !== null || contents !== entry.owner.webContents) {
      preventDefault()
      item.cancel()
      return true
    }
    entry.item = item
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    try {
      const name = resolveFileSaveDestinationName(entry.request, item.getFilename(), item.getMimeType())
      const downloadsDir = app.getPath('downloads')
      ensureDownloadsDirectory(downloadsDir)
      if (entry.request.mode === 'saveAs') {
        item.setSaveDialogOptions({
          defaultPath: path.join(downloadsDir, name),
          properties: ['showOverwriteConfirmation', 'createDirectory'],
        })
      } else {
        const destination = reserveUniqueDownloadPath(downloadsDir, name)
        entry.reserved = destination
        item.setSavePath(destination)
      }
    } catch (error) {
      const reservation = entry.reserved
      if (reservation !== null)
        item.once('done', () => {
          cleanupReservedFile(reservation)
        })
      failPendingFileSave(requestId, error instanceof Error ? error : new Error(describeUnknownError(error)))
      preventDefault()
      return true
    }
    item.once('done', (_event, state) => {
      if (state === 'completed') {
        if (entry.settled) return
        const savedPath = item.getSavePath()
        // Record the document's saved receipts for dshDesktop.fileActions.reveal.
        if (savedPath !== '') {
          savedFileReceipts.add(savedPath)
          savedFileReceipts.add(path.resolve(savedPath))
        }
        entry.settled = true
        clearPendingFileSave(requestId)
        entry.resolve({ status: 'saved', path: savedPath })
        return
      }
      // 非 completed：下载句柄此时已关闭，安全删除预留占位/残余；timeout/取消可能
      // 已提前结算（entry.settled），仍需完成这里的磁盘清理。
      cleanupReservedFile(entry.reserved)
      entry.reserved = null
      if (entry.settled) return
      entry.settled = true
      clearPendingFileSave(requestId)
      if (state === 'cancelled') entry.resolve({ status: 'cancelled' })
      else entry.reject(new Error('File download interrupted'))
    })
    return true
  }

  /** Revoke the retiring document's work. Delivered files keep their OS read grace period. */
  function retireDocument(): void {
    savedFileReceipts.clear()
    for (const requestId of pendingFileSaves.keys()) cancelPendingFileSave(requestId)
    for (const read of clipboardReads) read.abort(new Error('File action cancelled'))
    clipboardReads.clear()
    for (const controller of fileDragPreparations.values()) controller.abort(new Error('File preparation cancelled'))
    fileDragPreparations.clear()
    // Preparations still awaiting a write or icon release their own handle on abort.
    for (const handle of fileDragIcons.keys()) void fileDragFiles?.release(handle).catch(() => undefined)
    fileDragIcons.clear()
    borrowedDragFiles.clear()
  }

  /** Abort/settle all native file transfers and release the DragFiles temp tree (quit leg). */
  async function disposeFileTransfers(): Promise<void> {
    retireDocument()
    if (fileTransferIpcInstalled) {
      fileTransferIpcInstalled = false
      for (const channel of Object.values(DESKTOP_FILE_CHANNELS)) ipcMain.removeHandler(channel)
    }
    await Promise.allSettled([...pendingFileDragOperations])
    const files = fileDragFiles
    fileDragFiles = null
    if (files !== null) await files.dispose()
  }

  function install(trustedIpc: TrustedIpc, rendererOrigin: string): void {
    if (fileTransferIpcInstalled) return
    fileTransferIpcInstalled = true
    fileDragFiles = new DragFiles(app.getPath('temp'), {
      onExpire: handle => {
        fileDragIcons.delete(handle)
        borrowedDragFiles.delete(handle)
      },
    })
    ipcMain.handle(
      DESKTOP_FILE_CHANNELS.fileSave,
      trustedIpc(
        (value: unknown) =>
          new Promise<{ status: 'saved'; path: string } | { status: 'cancelled' }>((resolve, reject) => {
            const win = getMainWindow()
            if (win === null || win.isDestroyed() || win.webContents.isDestroyed()) {
              reject(new Error('File save unavailable'))
              return
            }
            let request: FileSaveRequest
            try {
              request = parseFileSaveRequest(value)
            } catch (error) {
              reject(error instanceof Error ? error : new Error(describeUnknownError(error)))
              return
            }
            const requestId = randomUUID()
            const url = fileDownloadRequestUrl(request, requestId)
            const timeoutMs = resolveFileDownloadTimeoutMs()
            const entry: PendingFileSaveEntry = {
              owner: win,
              request,
              resolve,
              reject,
              timer: null,
              item: null,
              reserved: null,
              settled: false,
              onClosed: () => {
                cancelPendingFileSave(requestId)
              },
              onNavigate: details => {
                if (details.isMainFrame && !details.isSameDocument) cancelPendingFileSave(requestId)
              },
            }
            pendingFileSaves.set(requestId, entry)
            win.once('closed', entry.onClosed)
            win.webContents.on('did-start-navigation', entry.onNavigate)
            entry.timer = setTimeout(() => {
              failPendingFileSave(requestId, new Error('File download timed out'))
            }, timeoutMs)
            entry.timer.unref?.()
            try {
              win.webContents.downloadURL(url)
            } catch (error) {
              failPendingFileSave(requestId, error instanceof Error ? error : new Error(describeUnknownError(error)))
            }
          }),
      ),
    )
    ipcMain.handle(
      DESKTOP_FILE_CHANNELS.clipboardImageRead,
      trustedIpc(async (value: unknown) => {
        if (typeof value !== 'string') throw new Error('Invalid image URL')
        const win = getMainWindow()
        if (win === null || win.isDestroyed()) throw new Error('Original image unavailable')
        const limits = resolveFileActionLimits()
        const controller = new AbortController()
        const onClosed = (): void => {
          controller.abort(new Error('File action cancelled'))
        }
        const onNavigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
          if (details.isMainFrame && !details.isSameDocument) controller.abort(new Error('File action cancelled'))
        }
        win.once('closed', onClosed)
        win.webContents.on('did-start-navigation', onNavigate)
        clipboardReads.add(controller)
        try {
          return await readClipboardImage({
            url: value,
            hostUrl: rendererOrigin,
            timeoutMs: limits.timeoutMs,
            maxBytes: limits.maxBytes,
            signal: controller.signal,
          })
        } finally {
          clipboardReads.delete(controller)
          win.removeListener('closed', onClosed)
          if (!win.isDestroyed()) win.webContents.removeListener('did-start-navigation', onNavigate)
        }
      }),
    )
    ipcMain.handle(
      DESKTOP_FILE_CHANNELS.fileDragPrepare,
      trustedIpc(async (source: unknown, requestId: unknown) => {
        const parsed = parseFileDragRequest(source)
        if (!isValidFileDragRequestId(requestId) || fileDragPreparations.has(requestId)) {
          throw new Error('Invalid file preparation identity')
        }
        const files = fileDragFiles
        if (files === null) throw new Error('File transfer closed')
        const controller = new AbortController()
        fileDragPreparations.set(requestId, controller)
        const operation = (async (): Promise<string | undefined> => {
          const finishPrepared = async (handle: string): Promise<string> => {
            try {
              const prepared = files.take(handle, false)
              if (prepared === undefined) throw new Error('File transfer closed')
              const icon = await cancellable(app.getFileIcon(prepared, { size: 'normal' }), controller.signal)
              if (controller.signal.aborted) {
                fileDragIcons.delete(handle)
                await files.release(handle).catch(() => undefined)
                borrowedDragFiles.delete(handle)
                throw controller.signal.reason ?? new Error('File preparation cancelled')
              }
              if (files.take(handle, false) === undefined) throw new Error('File preparation expired')
              fileDragIcons.set(handle, icon)
              return handle
            } catch (error) {
              fileDragIcons.delete(handle)
              await files.release(handle).catch(() => undefined)
              borrowedDragFiles.delete(handle)
              throw error
            }
          }
          if (parsed.kind === 'bytes') {
            // Await files.prepare directly (never race it with cancellable): if abort won the
            // race, the underlying write would finish with a handle nobody releases, leaking
            // the temp file until quit. Rather release the handle explicitly on abort.
            const handle = await files.prepare(parsed.bytes, parsed)
            if (controller.signal.aborted) {
              await files.release(handle).catch(() => undefined)
              throw controller.signal.reason ?? new Error('File preparation cancelled')
            }
            return finishPrepared(handle)
          }
          // F17: resolveLocalHostDragBorrow enforces the sourceId=local gate, queries ONLY
          // the local managed Host's parent-IPC handle (never a remote proxy) via
          // requestLocalHostFileDragResource, and verifies Host answer + local file identity.
          // Missing/non-local sourceId, unavailable Host, timeout/disconnect or mismatch all
          // return undefined -> renderer byte fallback; cancellation propagates.
          let borrowed: BorrowedDragResource | undefined
          try {
            borrowed = await resolveLocalHostDragBorrow(parsed, getLocalHost(), controller.signal)
          } catch (error) {
            if (controller.signal.aborted) throw controller.signal.reason ?? error
            return undefined
          }
          if (borrowed === undefined) return undefined
          if (controller.signal.aborted) throw controller.signal.reason ?? new Error('File preparation cancelled')
          let borrowedHandle: string
          try {
            borrowedHandle = files.borrow(borrowed.resource.path)
          } catch {
            return undefined
          }
          borrowedDragFiles.set(borrowedHandle, borrowed)
          return finishPrepared(borrowedHandle)
        })()
        pendingFileDragOperations.add(operation)
        void operation.then(
          () => {
            pendingFileDragOperations.delete(operation)
          },
          () => {
            pendingFileDragOperations.delete(operation)
          },
        )
        try {
          return await operation
        } finally {
          if (fileDragPreparations.get(requestId) === controller) fileDragPreparations.delete(requestId)
        }
      }),
    )
    ipcMain.handle(
      DESKTOP_FILE_CHANNELS.fileDragCancel,
      trustedIpc((requestId: unknown) => {
        if (typeof requestId === 'string') {
          fileDragPreparations.get(requestId)?.abort(new Error('File preparation cancelled'))
        }
      }),
    )
    ipcMain.handle(
      DESKTOP_FILE_CHANNELS.fileDragStart,
      trustedIpc((handle: unknown) => {
        if (typeof handle !== 'string') return false
        const icon = fileDragIcons.get(handle)
        const files = fileDragFiles
        const win = getMainWindow()
        if (icon === undefined || files === null || win === null || win.isDestroyed()) {
          fileDragIcons.delete(handle)
          borrowedDragFiles.delete(handle)
          if (files !== null) void files.release(handle).catch(() => undefined)
          return false
        }
        const file = files.take(handle, false)
        if (file === undefined) {
          fileDragIcons.delete(handle)
          borrowedDragFiles.delete(handle)
          void files.release(handle).catch(() => undefined)
          return false
        }
        // F17: borrowed Host files are re-checked immediately before the OS drag starts;
        // changed/vanished/expired files drop the icon + borrowed entry and are never handed out.
        const borrowed = borrowedDragFiles.get(handle)
        if (
          borrowed !== undefined &&
          !verifyBorrowedDragFile(borrowed, () => {
            fileDragIcons.delete(handle)
            borrowedDragFiles.delete(handle)
            void files.release(handle).catch(() => undefined)
          })
        )
          return false
        try {
          win.webContents.startDrag({ file, icon })
          files.take(handle)
          fileDragIcons.delete(handle)
          borrowedDragFiles.delete(handle)
          return true
        } catch (error) {
          console.warn('[dsh-chamber] 原生拖拽启动失败：', describeUnknownError(error))
          fileDragIcons.delete(handle)
          borrowedDragFiles.delete(handle)
          void files.release(handle).catch(() => undefined)
          return false
        }
      }),
    )
    ipcMain.handle(
      DESKTOP_FILE_CHANNELS.fileDragRelease,
      trustedIpc(async (handle: unknown) => {
        if (typeof handle === 'string') {
          fileDragIcons.delete(handle)
          borrowedDragFiles.delete(handle)
        }
        await fileDragFiles?.release(handle)
      }),
    )
    // G-03 reveal (Swift ArtifactTransfer.reveal): reveal only a path saved by THIS
    // document (receipt whitelist) that is absolute and still exists; reveal never reads
    // the file and resolves void; invalid / unknown / missing paths reject.
    ipcMain.handle(
      DESKTOP_FILE_CHANNELS.fileReveal,
      trustedIpc((target: unknown) => {
        if (typeof target !== 'string' || target.length === 0 || !path.isAbsolute(target)) {
          throw new Error('Invalid reveal path')
        }
        const resolved = path.resolve(target)
        if (!savedFileReceipts.has(target) && !savedFileReceipts.has(resolved)) {
          throw new Error('File is not available')
        }
        if (!existsSync(resolved)) {
          savedFileReceipts.delete(target)
          savedFileReceipts.delete(resolved)
          throw new Error('File is not available')
        }
        try {
          shell.showItemInFolder(resolved)
        } catch (error) {
          throw new Error('Could not reveal file: ' + describeUnknownError(error))
        }
      }),
    )
  }

  function installDownloadGate(defaultSession: Electron.Session): void {
    // Combined session will-download gate (G-04): native file-save requests (#dsh-download=
    // id) are matched first; the main window's own page downloads ordinary http(s)/blob
    // anchor/navigation links to Chromium's default Downloads (Swift WebDownloads implicit
    // policy); browser-guest / other webContents downloads stay cancelled (design 28 §16.7).
    // Session-scoped + once.
    if (browserDownloadGateInstalled) return
    browserDownloadGateInstalled = true
    defaultSession.on('will-download', (event, item, contents) => {
      if (handleFileSaveDownload(() => event.preventDefault(), item, contents)) return
      const owner = getMainWindow()
      if (owner !== null && !owner.isDestroyed() && contents === owner.webContents) {
        if (!isAllowedMainPageDownloadUrl(item.getURL())) {
          event.preventDefault()
          return
        }
        // Swift WebDownloads 隐式下载策略：静默落盘到 Downloads（无保存对话框），
        // 重名按 Chromium/Swift 同形 ` (n)` 去重；只在 done 后清理非完成下载的占位。
        let reservedDestination: string | null = null
        try {
          const name = resolveMainPageDownloadName(item.getFilename())
          const downloadsDir = app.getPath('downloads')
          ensureDownloadsDirectory(downloadsDir)
          const destination = reserveUniqueDownloadPath(downloadsDir, name)
          reservedDestination = destination
          item.setSavePath(destination)
          item.once('done', (_event, state) => {
            if (state !== 'completed') cleanupReservedFile(destination)
          })
        } catch (error) {
          // setSavePath (or a later synchronous step) threw before the done cleanup
          // handler was installed: remove this reservation immediately so no empty
          // placeholder is left in Downloads.
          if (reservedDestination !== null) cleanupReservedFile(reservedDestination)
          console.error('[dsh-chamber] 主页面下载落盘路径准备失败：', describeUnknownError(error))
          event.preventDefault()
          item.cancel()
        }
        return
      }
      event.preventDefault()
    })
  }

  return { install, installDownloadGate, retireDocument, dispose: disposeFileTransfers }
}
