# packages/desktop/electron/ — Windows Electron 腿

**状态（2026-12 用户裁决，Windows 恢复见 [ADR-0007](../../../docs/design/decisions/0007-windows-electron-reactivation.md)，macOS Electron 移除见 [ADR-0008](../../../docs/design/decisions/0008-remove-macos-electron-keep-linux.md)，Linux Electron 移除见 [ADR-0009](../../../docs/design/decisions/0009-remove-linux-electron-windows-only.md)）**：**Electron 仅支持 Windows**，Windows 的 Electron 腿现行（[design 23](../../../docs/design/desktop/23-windows-support.md)）。本目录的入口 / 边沿 / preload 是**激活源码**：主进程入口、HostEdges 的 Electron 实现、沙箱 preload；它们随 Windows Electron 打包、测试与发布腿维护。macOS Electron 与 Linux Electron 支持均已移除（macOS 出货 = Swift 原生壳，[design 25](../../../docs/design/desktop/25-macos-swift-native-shell.md)；Linux 仅保留非 Electron 共享核心 / 服务器 / CI 能力）。

## 维护规则

- 改 A 桥通道 / 命名空间 / 方法时同批：`packages/desktop/bridge-manifest.json`、`macos/Sources/DSHChamber/Generated/BridgeManifest.swift`、`macos/Sources/DSHChamber/Resources/chamber-bridge.stub.js`（生成器 `packages/desktop/scripts/emit-bridge-manifest.mjs`）。
- 只存在于 Swift shim 的通道仍登记在 `../bridge-swift-only-additions.json`（政策见 [electron-frozen §5.2](../../../docs/progress/electron-frozen.md)）；Windows Electron 已经实现的命名空间（如 `browser`）必须两侧同步注册并迁出白名单。
- 共享契约（`ipc-events.ts` / `host-edges.ts` / `shell-core.ts` / `host-assembly.ts`）是双腿单源；改动保证 macOS Swift 与 Windows Electron 都成立。
- 范围登记与禁用面：[docs/progress/electron-frozen.md](../../../docs/progress/electron-frozen.md)；Windows 设计：[docs/design/desktop/23-windows-support.md](../../../docs/design/desktop/23-windows-support.md)；Linux Electron 已移除（[ADR-0009](../../../docs/design/decisions/0009-remove-linux-electron-windows-only.md)）。
- 文件历史：原先迁移自 `packages/desktop/{main.ts,electron-edges.ts,preload.cts}`；相对 import 守护当前 `electron/` 落位。
