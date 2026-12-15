# ADR-0008：彻底移除 macOS Electron，保留 Linux Electron

- 状态：superseded（Linux Electron 保留部分由 [ADR-0009](./0009-remove-linux-electron-windows-only.md) 取代；macOS Electron 移除仍成立）
- 日期：2026-12-15
- 被取代：ADR-0007（macOS Electron 部分）

## 背景

2026-12 用户裁决：macOS 上的 Electron 支持彻底移除；Linux 上的 Electron 保留。此前 [ADR-0007](./0007-windows-electron-reactivation.md) 恢复 Windows Electron 时仍把 macOS Electron 作为归档参考保留，Linux Electron 冻结保留。

macOS 的唯一出货壳是 Swift 原生壳（[design 25](../desktop/25-macos-swift-native-shell.md)）；Electron 仅服务 Windows（现行，[design 23](../desktop/23-windows-support.md)）与 Linux（保留、冻结、不发布，design 22；该保留部分已由 ADR-0009 取代，design 22 已删除）。

## 决定

- **macOS 不再提供 Electron**：删除 Electron 的 macOS 代码路径（darwin 分支、macOS 专属原生边沿、macOS 更新/签名/公证/打包配置、macOS Electron 发布腿与专属测试/文档）。不保留「macOS Electron 归档参考」作为现行契约或发布面；相关文件不再进入构建/门禁/发布。
- **Linux Electron 保留**：Linux 分支、electron-builder linux 配置、归档的 `build-linux` 发布腿（不发布）与 Linux 测试继续保留；不因移除 macOS Electron 而删除或降级。Linux 桌面仍冻结、不发布。
- **Windows Electron 不变**：继续按 [design 23](../desktop/23-windows-support.md) 与上游对齐；macOS Swift 壳与其共享代码不变。
- **共享契约**：Electron 与 Swift 共用的 A 桥/HostEdges/清单生成器仍维护，但不再为 macOS Electron 保留 darwin 分支或锁步断言。

## 被否方案

- **继续把 macOS Electron 作为归档参考保留**：否决——用户要求彻底移除；归档参考会持续污染锁步测试、文档与构建配置。
- **同时移除 Linux Electron**：否决——用户明确要求保留；Linux 配置、分支与测试保持原状。
- **把 macOS Electron 迁到独立分支/仓库**：本次不做——代码与文档直接移除，历史由版本库保留。

## 后果

- Electron 代码/打包/更新/CI/文档的 macOS 支持被删除；Linux 与 Windows 继续成立；macOS 只有 Swift 壳。
- [electron-frozen.md](../../progress/electron-frozen.md) 更新为 Electron 范围登记（Windows 激活 / Linux 保留 / macOS 已移除）；[AGENTS.md](../../../AGENTS.md)、README、design 11/23/25/02 等同步。
- 恢复 macOS Electron 需用户重新裁决。
