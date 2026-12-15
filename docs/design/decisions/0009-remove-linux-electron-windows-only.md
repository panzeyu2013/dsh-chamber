# ADR-0009：彻底移除 Linux Electron（Electron 仅 Windows）

- 状态：accepted
- 日期：2026-12-15
- 被取代：ADR-0008（Linux Electron 保留部分）

## 背景

2026-12 用户裁决：macOS Electron 支持彻底移除、Linux Electron 保留（[ADR-0008](./0008-remove-macos-electron-keep-linux.md)）。用户随后明确裁决：彻底移除 Linux Electron（代码 / 打包 / 更新 / 发布 / 测试 / 门禁 / 文档 / 登记）；Electron 仅保留 Windows，macOS 仍仅 Swift 原生壳。

Linux 上非 Electron 的通用能力继续保留：control-plane / gateway / CLI / dsh-runtime 等共享包的 Linux 支持、Linux 通用 CI 测试与依赖不随 Electron 桌面腿移除。

## 决定

- **Electron 仅 Windows**：Electron 入口 / 边沿 / preload（`packages/desktop/electron/`）、打包、更新、发布、测试与文档只服务 Windows（[design 23](../desktop/23-windows-support.md)、[design 11](../desktop/11-auto-update.md)）；Windows Electron 为现行唯一 Electron 腿。
- **Linux Electron 彻底移除**：删除 Electron 的 Linux 代码分支、electron-builder Linux 目标、AppImage 更新链与 Linux 更新 feed、Linux 桌面集成、`build-linux` 发布腿、Linux Electron 专属测试 / 门禁 / 文档（含 design 22）与范围登记。不保留「Linux Electron 保留 / 冻结参考」作为现行契约或发布面；相关文件不再进入构建 / 门禁 / 发布。
- **macOS 仅 Swift**：维持 ADR-0008 的 macOS Electron 移除决定；macOS 唯一出货 = Swift 原生壳（[design 25](../desktop/25-macos-swift-native-shell.md)），不提供 Electron。
- **保留共享核心与非 Electron Linux 能力**：control-plane、gateway、CLI、dsh-runtime、renderer / client 共享包及其 Linux 支持、Linux 通用 CI 测试与依赖保留；不得把 Linux Electron 的移除误扩到这些通用 Linux 服务器 / 测试面。Swift 壳与其共享契约不回退。
- **共享契约继续维护**：Electron 与 Swift 共用的 A 桥 / HostEdges / 清单生成器与纯函数契约（[electron-frozen.md](../../progress/electron-frozen.md) §3）继续维护；Windows Electron 需要的通道两侧同步注册。

## 被否方案

- **继续把 Linux Electron 冻结保留**：否决——用户要求彻底移除；冻结参考会持续污染构建、门禁、registry 与文档。
- **只移除 Linux Electron 的发布 / 文档，保留代码与测试**：否决——用户明确要求代码 / 测试 / 门禁一并移除；残留分支会持续误导平台适配与锁步断言。
- **同时移除 gateway / CLI / control-plane 的 Linux 支持**：否决——这些是 Linux 服务器与共享核心能力，不属于 Electron 桌面腿，继续保留。
- **把 Linux Electron 迁到独立分支 / 仓库**：本次不做——历史由版本库保留；恢复需用户重新裁决并从历史重建。

## 后果

- Electron 的 Linux 代码 / 打包 / 更新 / 发布 / 测试 / 门禁 / 文档与登记被删除；Electron 仅 Windows，macOS 仅 Swift。
- 共享核心、gateway / CLI / control-plane / dsh-runtime 的 Linux 支持与通用 Linux CI 测试保留。
- 更新 [AGENTS.md](../../../AGENTS.md)、[README.md](../../../README.md)、[docs/DEVELOPMENT.md](../../DEVELOPMENT.md)、[electron-frozen.md](../../progress/electron-frozen.md)、design 01 / 11 / 14 / 15 / 16 / 19 / 23 / 25 / 28 / 02 / 05 / 17 / 21 等与上游 registry / touchpoints；删除 `docs/design/archive/22-linux-desktop.md`。
- 恢复 Linux Electron 需用户重新裁决，并从版本历史重建代码 / 打包 / 更新 / 发布 / 测试 / 门禁 / 文档；不得以归档参考名义保留或加回。
