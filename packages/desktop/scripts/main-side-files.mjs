/**
 * main 侧 IPC 注册文件集（ipcMain.handle / rendererPush 调用所在）——单一来源。
 *
 * 两个消费者必须读同一份名单，否则「通道方向判定/死键」与 IPC 面锁步会各说各话：
 *   - ./emit-bridge-manifest.mjs（bridge-manifest 方向判定与死键检查——main 侧零
 *     引用的通道没有方向）；
 *   - ../test/ipc/ipc-surface-mirror.test.ts（preload/renderer 镜像与「每个通道
 *     恰用一次」的源文本锁；其类型来自同目录的 main-side-files.d.mts）。
 *
 * 注册点迁移（例如把两 flavor 的宿主装配收敛到 host-assembly.ts）只改这里：
 * 名单漂移会让 manifest 把真实存在的 push 报成死键（例如名册推送）。
 */
export const MAIN_SIDE_FILES = [
  'electron/main.ts',
  'electron/desktop-tray.ts',
  'electron/windows-menu.ts',
  'electron/renderer-recovery.ts',
  'shell-core.ts',
  'electron/electron-edges.ts',
  // shell-core 的 installIpcHandlers 注册体按域分布在 shell-ipc-*.ts；
  // host-assembly.ts 推送 RUNTIME_STATE_CHANGED 和 SSH_STATUS_CHANGED；
  // registry-publisher.ts 推送 SSH_INSTANCES_CHANGED，由宿主装配接入。
  'shell-ipc-settings.ts',
  'shell-ipc-delivery.ts',
  'renderer-delivery.ts',
  'registry-publisher.ts',
  'shell-ipc-connections.ts',
  'shell-ipc-plugins-ssh.ts',
  'shell-ipc-plugins-gateway.ts',
  'shell-ipc-plugins-local.ts',
  'shell-ipc-open-in.ts',
  // Remote-browser forward registrar (design 28 §7). Mounted from
  // shell-ipc-open-in.ts (w0-ipc-gate-map §3.2 option C: shell-core stays at its
  // 1318/1318 ratchet), so the four forward invoke channels are registered here
  // — leaving this file out would make the generator report them as dead keys.
  'shell-ipc-browser.ts',
  'shell-ipc-update.ts',
  'shell-ipc-runtime.ts',
  'host-assembly.ts',
]
