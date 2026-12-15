/**
 * Main-process shared-texture channels (upstream apps/desktop/src/ipc.ts DESKTOP_IPC
 * subset). The sandboxed preload build is a self-contained CJS file and mirrors
 * these literals in preload.cts; test/ipc/desktop-carrier-surface.test.ts locks
 * both copies together.
 */
export const SHARED_TEXTURE_CHANNELS = {
  sharedTexture: 'dsh-desktop:shared-texture',
  sharedTextureImported: 'dsh-desktop:shared-texture-imported',
  sharedTextureReleased: 'dsh-desktop:shared-texture-released',
} as const
