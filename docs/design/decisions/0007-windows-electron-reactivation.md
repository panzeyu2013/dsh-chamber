# ADR-0007：Windows 恢复 Electron 腿（macOS 保持 Swift）

- 状态：superseded（macOS Electron 移出见 [ADR-0008](./0008-remove-macos-electron-keep-linux.md)；Linux Electron 保留部分由 [ADR-0009](./0009-remove-linux-electron-windows-only.md) 取代；Windows 恢复仍成立）
- 日期：2026-12-15
- 被取代：ADR-0002（Windows 部分）

## 背景

2026-12 用户裁决：Windows 恢复 Electron flavor，macOS 继续 Swift 原生壳出货。此前 2026-11 的裁决把 Electron 整体冻结归档（[ADR-0002](./0002-swift-only-flavor.md)、[electron-frozen.md](../../progress/electron-frozen.md)）。

约束：有上游 Electron 对应面的模块按 `vendor/harness-checkout/apps/desktop` 的当前 pin 对齐；没有对应面的模块综合 Swift 现行能力与上游实现。Windows 是新增的激活腿，Linux 桌面腿保持冻结；chamber 既有产品裁决（stable/beta 更新、无弹窗更新、无账号/欢迎/强制更新/desktop-host）不变。

## 决定

- **macOS = Swift 原生壳**（[design 25](../desktop/25-macos-swift-native-shell.md)），仍是 macOS 唯一出货 flavor；macOS 的 Electron 打包/更新/发布腿继续归档。
- **Windows = Electron 壳**（[design 23](../desktop/23-windows-support.md)）：Electron 主进程运行进程内的共享宿主装配（`createHostAssembly`），沿用既有 A 桥/HostEdges 契约；不改成 sidecar 薄壳。
- **上游对齐是默认**：壳级模块（主进程/窗口/托盘/单实例/深链/preload 载体/打包/更新机制）在 chamber 没有相反裁决时采用上游当前 pin 的实现语义；chamber 特有面（控制面 origin、连接管理器、A 桥、HostEdges、browser 命名空间、stable/beta 更新）按 Swift 与共享契约实现。
- **Windows 出货前置**：win32 CI 与实机验收矩阵通过前，`host-assembly.ts` 的 win32 runtime mutation 只读门保持关闭（design 23 的前置条件）。

## 被否方案

- **继续冻结 Windows**：否决——与 2026-12 用户恢复 Windows 的目标相反。
- **Windows 也做成 sidecar 薄壳（Electron 仅窗口）**：暂不选——它需要新的 Electron↔sidecar B 桥客户端，且要丢弃冻结 Electron 已在进程内复用共享宿主装配的入口；当前上游虽已采用宿主子进程，但其宿主协议与 chamber 的 B 桥不同，不能直接复用。若未来 macOS/Windows 宿主生命周期收敛，再单独立项评估。
- **Swift on Windows**：否决——没有 AppKit/WKWebView/SwiftUI/Sparkle 等价物，WebView2 只能经 COM 接入，仍需重写壳层与系统集成。
- **整体换成上游桌面产品**：否决——上游的账号、欢迎、强制更新、desktop-host/profile 模型与 chamber 的连接管理器定位和 N-ctx 前端契约冲突。

## 后果

- Electron 入口/边沿/preload、Electron 测试、Windows 打包/更新/CI/发布腿恢复为激活面；macOS Electron 腿保留归档，Linux 桌面腿保持冻结。
- 范围登记同步 [`docs/progress/electron-frozen.md`](../../progress/electron-frozen.md) 与根 [`AGENTS.md`](../../../AGENTS.md)。
- Windows runtime mutation 解锁、真实 Windows 打包/安装/更新验收仍以 win32 CI 与实机矩阵为前置。
- owning design：[design 23](../desktop/23-windows-support.md)；macOS 壳契约仍归 [design 25](../desktop/25-macos-swift-native-shell.md)。
