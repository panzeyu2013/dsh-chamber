/**
 * Electron-private desktop IPC channels for file actions and native drag
 * (upstream apps/desktop/src/ipc.ts DESKTOP_IPC subset, apps/desktop/src/file-actions.ts,
 * file-drag.ts). These are NOT A-bridge / IPC_CHANNELS entries: the manifest
 * generator only owns the A bridge, while the sandboxed preload inlines these
 * literals because it is a self-contained CJS bundle. The lockstep test reads
 * this table as the single main-side source.
 */
export const DESKTOP_FILE_CHANNELS = {
  fileSave: 'dsh-desktop:file-save',
  fileReveal: 'dsh-desktop:file-reveal',
  clipboardImageRead: 'dsh-desktop:clipboard-image-read',
  fileDragPrepare: 'dsh-desktop:file-drag-prepare',
  fileDragCancel: 'dsh-desktop:file-drag-cancel',
  fileDragStart: 'dsh-desktop:file-drag-start',
  fileDragRelease: 'dsh-desktop:file-drag-release',
} as const
