# Electron 范围登记（Windows 激活 / macOS 已移除 / Linux 已移除）

> **状态（2026-12 用户裁决，[ADR-0009](../design/decisions/0009-remove-linux-electron-windows-only.md)；macOS 部分见 [ADR-0008](../design/decisions/0008-remove-macos-electron-keep-linux.md)）**：Electron 现仅面向 **Windows**（激活，[design 23](../design/desktop/23-windows-support.md)）；macOS 与 Linux 上的 Electron 支持均已**彻底移除**（Windows 唯一 Electron 腿；macOS 唯一出货 = Swift 原生壳，[design 25](../design/desktop/25-macos-swift-native-shell.md)；Linux Electron 的代码 / 打包 / 更新 / 发布 / 测试 / 门禁 / 文档 / 登记全部移除）。Linux 上非 Electron 的共享核心能力保留：control-plane / gateway / CLI / dsh-runtime 的 Linux 支持与 Linux 通用 CI 测试不变。本文件是 Electron 范围、共享契约、禁用面、agent 规则与复活清单的唯一登记面。
>
> 纪律：**不得重新引入 macOS Electron 或 Linux Electron**（需用户重新裁决并重开范围）；**共享契约与 macOS Swift 壳不回退**；**不得因移除 Linux Electron 删除或降级非 Electron 的 Linux 服务器 / CI 能力**。

## 1. 范围声明

- **Windows = 唯一 Electron 腿（激活）**：Electron 入口 / 边沿 / preload（`packages/desktop/electron/` 与 `updater.ts`）、Electron-only 测试、Windows Electron 打包 / 更新 / CI / 发布腿、共享 Windows 平台适配。有上游 Electron 对应面的模块按 `vendor/harness-checkout/apps/desktop` 当前 pin 对齐；没有对应面的综合 Swift 与上游实现。
- **macOS = 仅 Swift 原生壳**（`macos/` + 打包 Node sidecar，design 25）。Electron 的 macOS 支持已移除（ADR-0008）：不保留 macOS Electron 代码、打包、更新 / 发布腿、专属测试或文档。
- **Linux Electron 已彻底移除**（ADR-0009）：不保留 Electron 的 Linux 代码分支、electron-builder Linux 目标、AppImage 更新链 / Linux feed、Linux 桌面集成（XDG / autostart / protocol）、`build-linux` 发布腿、Linux Electron 专属测试 / 门禁 / 文档 / 登记；相关路径不再进入构建、门禁或发布。design 22 已删除。
- **保留的 Linux 通用能力**：control-plane / gateway / CLI / dsh-runtime / renderer / client 共享包与 wire 的 Linux 支持、Linux 通用 CI 测试与依赖、Linux 服务器部署（gateway CLI / systemd）继续保留；不属于 Electron 桌面腿。
- **不采用的上游产品面**：原生 WelcomePage/欢迎、原生 account-backend 账户后端、强制更新、desktop-host、平台嵌入视图等（design 23 / 25 非目标）；**最小采纳官方 web 账号登录闭环（仅 local 来源，D-04，[ADR-0010](../design/decisions/0010-minimal-web-account-login.md)）**，见 design 25 §9.2 G01 与 design 23 §4。
- **继续维护的共享面**：Electron Windows 与 Swift 共用的 A 桥 / HostEdges / 控制面 / 生成器 / 纯函数契约（§3）；gateway / CLI / control-plane / renderer / client 插件 / dsh-runtime / seed 包 / wire 都是现行面。

## 2. 当前处置清单

| 面 | 处置 |
|---|---|
| `packages/desktop/electron/main.ts`、`electron-edges.ts`、`preload.cts`、`electron/{browser-*,windows-ui-channels,session-todo-menu,windows-permissions,recovery,recovery-task-protection}.ts`、`electron/shared-texture/**` | **仅 Windows 激活**；macOS 专属分支（darwin 窗口 chrome / Dock / 通知 sound / 登录项 / 菜单 / sharedTexture darwin 等）与 Linux 分支均已删除。主进程 / 边沿 / preload 的共享契约面仍供 Windows Electron 与 Swift 锁步读取 |
| `packages/desktop/{file-actions,file-drag,file-drag-files,file-transfer-channels,crash-report,fatal-report,local-task-protection}.ts` | Windows Electron 对齐面（共享纯叶 / 内部通道 / 修复与任务保护），随 design 23 / design 11 维护；不得因平台清理回退共享行为 |
| `packages/desktop/updater.ts`、`update-*.ts`、`shell-ipc-update.ts` | Windows 更新链激活；Linux Electron 更新链（AppImage / Linux feed）与 macOS Electron 更新支持（Squirrel.Mac / codesign / dmg / zip feed 等）均已移除；Swift `update-headless.ts` 与共享纯函数保留 |
| Electron 打包 / 装配（`packages/desktop/package.json` 的 `build`、`electron-builder.base.cjs`、`electron-builder.beta.yml`、`scripts/{electron-dev,electron-shared,ensure-electron,before-pack,after-pack-adhoc-sign,build-host-launcher}.mjs` 等） | Windows 打包 / 更新装配激活；Linux Electron 的 `linux` 目标 / AppImage / 更新 feed 与 macOS Electron 的 `mac` / `dmg` 配置 / 签名 / 公证均已移除；Swift macOS 打包（`macos/scripts/*`、`build-swift-app*`、`icon.icns`）不受影响 |
| Electron 打包的宿主包副本（`packages/desktop/dist/host-*-package/**`） | Windows Electron 打包前按构建链重建并由 `pack-input-guards` 的 electron-pack 档检查；不设 Linux / macOS Electron 要求 |
| Electron 专属测试 | Windows Electron-only 测试仍登记在 `packages/desktop/scripts/test.mjs` 的默认组（`verify-test-wiring` 必须覆盖）；macOS 与 Linux Electron-only 测试已删除；非 Electron 的 Linux 通用测试保留。共享锁步（electron-free-gate / bridge-manifest / bridge-shim / bridge-shim-surface / ipc-surface-mirror / desktop-carrier-surface / upstream-seats / node-edges / notifications / badge / cross-package-contract / host-root-lease 等）留在默认组 |
| CI / 发布腿 | `test-windows` / `test-windows-pack` 与 `build-windows` 激活；**`build-linux` 与 `build-macos` Electron job 已删除**；`build-swift`（macOS Swift）保留；`test-macos` 保留 Swift 测试（Electron 的 macOS 步骤已移除）；Linux 通用 CI job（仓库门 / 包测试 / 类型检查 / 共享构建）保留，不构建或发布 Linux Electron（`test-linux-build` 仍做 Windows Electron preload/control-plane 的跨平台编译产物 smoke，属 Windows Electron 门禁，不是 Linux Electron 腿） |
| 设计文档 | [design 11](../design/desktop/11-auto-update.md)：Windows Electron 更新链（macOS / Linux Electron 已移除；macOS Swift 更新见 design 25 §7）；[design 23](../design/desktop/23-windows-support.md)：Windows Electron（Electron 仅 Windows）；[design 25](../design/desktop/25-macos-swift-native-shell.md)：macOS 唯一 Swift 壳；design 22 已删除 |

## 3. 仍共享的契约

| 契约 / 文件 | 单源与落点 | 为什么必须继续维护 |
|---|---|---|
| `packages/desktop/ipc-events.ts` | `IPC_CHANNELS`：主进程侧通道名单一来源 | A 桥 / B 桥、manifest 生成物、preload 锁步测试都读它；新通道唯一入口 |
| `packages/desktop/host-edges.ts` | `HostEdges` 契约面 | macOS Swift 实现（`node-edges.ts` / `SwiftEdgeHostLegs.swift`）与 Windows Electron 实现（`electron/electron-edges.ts`）共同遵守 |
| `packages/desktop/shell-core.ts`、`host-assembly.ts` | Electron-free 业务装配 + IPC 处理器注册面；两 flavor 共享的宿主装配单一实现 | macOS Swift sidecar 与 Windows Electron 主进程只注入各自 edge 差异 |
| `packages/desktop/{shell-assembly-ctx,shell-ipc-*,runtime-startup-host,host-registry-transition,host-exit,node-edges,sidecar-entry,sidecar-ctx,shared-texture-host}.ts` | sidecar / 共享业务装配 / Swift 侧宿主协议 | macOS Swift 腿现行代码；不得因移除 macOS / Linux Electron 而删除其中的 darwin / 通用行为 |
| `packages/desktop/updater.ts` 的纯函数 | 更新控制器共享叶 | Swift `update-headless.ts` 直接复用；改动需保持 Swift 与 Windows Electron 契约 |
| `packages/desktop/bridge-manifest.json` + `macos/Sources/DSHChamber/Generated/BridgeManifest.swift` + `macos/Sources/DSHChamber/Resources/chamber-bridge.stub.js` | A 桥 manifest 三生成物（`packages/desktop/scripts/emit-bridge-manifest.mjs` 产出） | Swift shim / Windows Electron preload 的通道单源；生成器读 `ipc-events.ts` 与 `MAIN_SIDE_FILES`（含 `electron/main.ts` / `electron-edges.ts`） |
| `scripts/gates/checks/verify-electron-artifacts.mjs`、`packages/desktop/scripts/electron-shared.mjs` | Windows Electron 工具链 | 被共享测试 / Windows CI / 打包引用；macOS 与 Linux Electron 分支已移除，仅保留 Windows 行为 |
| `packages/desktop/bridge-manifest.test.ts`、`bridge-shim.test.ts`、`bridge-shim-surface.test.ts`、`ipc-surface-mirror.test.ts`、`desktop-carrier-surface.test.ts`、`electron-free-gate.test.ts`、`upstream-seats.test.ts` 等 | 契约锁步 | **生成物 == 提交物、Swift-only 白名单 == manifest、core 家族零 electron import** 必须继续绿；Electron 的 macOS / Linux 断言已移除，Swift darwin 与 Windows Electron 的断言保留 |
| `packages/desktop/electron-free-gate.test.ts` | core 零 electron import 与 Electron 入口登记 | 入口 / 模块清单以测试内 `WHITELIST` 与 Electron 文件集合为准；不得把 macOS / Linux Electron 文件重新登记回来 |
| 上游 `apps/desktop-host` 的 native 鉴权 / 发布脚本漂移 | 只登记，不并入本仓 | 上游 desktop-host 产品面不采用（Windows Electron 也不采用）；Swift 按自身 A 桥面维护 |
| `packages/control-plane` / `packages/renderer` / `packages/dsh-chamber-*` / `packages/dsh-runtime` / `packages/gateway` / `packages/cli` / `macos/` | 现行包 | 与 Electron 平台范围无关的出货面；Linux 通用服务器 / CI 支持保留 |

**Electron 腿的 CSP**：Windows Electron 的 `electron/main.ts` 向控制面传 v2 `frameSources` 扩展源集（`blob:` + loopback/alias host + 裸 `http:`/`https:`）；`ControlPlaneOptions.frameSources` 的校验面为它保留。Swift sidecar 不传 `frameSources`；基础 `frame-src blob:`，启用 HTML 文档预览时追加本页 origin 的固定预览源。gateway/cli 保持基础 `blob:`（SH-7 判据见 design 28 §5）。

**A 桥通道计数**：以生成物 `packages/desktop/bridge-manifest.json` 的 `counts` 为单源（改动通道时同批重生成三件：manifest / `BridgeManifest.swift` / `chamber-bridge.stub.js`）；本文不复述数字。

## 4. 禁用面与保留面

- **macOS Electron 已移除**：不存在 macOS Electron 的打包配置、签名 / 公证、更新 feed、发布 job、专属测试或归档参考；不得以「归档参考」名义把代码加回。
- **Linux Electron 已移除**：不存在 Linux Electron 的代码分支、electron-builder Linux 目标、AppImage 更新链 / Linux feed、Linux 桌面集成、`build-linux` 发布腿、专属测试 / 门禁 / 文档或登记；不得以「冻结 / 保留 / 归档参考」名义保留或加回。
- **保留的非 Electron Linux 能力**：control-plane / gateway / CLI / dsh-runtime / renderer / client 共享包的 Linux 支持、Linux 服务器部署（gateway CLI / systemd）与 Linux 通用 CI 测试继续保留；不属于 Electron 桌面腿。
- **不作为现行面**：原生欢迎 / account-backend / 强制更新 / desktop-host / 平台嵌入视图等产品面（design 23 / 25 非目标）；官方 web 账号登录闭环（local-only，D-04）为现行，见 design 25 §9.2 G01 / design 23 §4。
- **不禁止**：读取历史、维护共享契约、跑 Windows Electron 与 macOS Swift 门禁、运行非 Electron 的 Linux 通用测试。

## 5. agent 规则与 Swift-only A 桥 additions 政策

### 5.1 agent 默认规则

1. Windows Electron 激活面（`packages/desktop/electron/`、`updater.ts`、Windows 打包 / 更新 / CI / 发布腿、共享 Windows 平台适配）与共享契约可改；改前读 design 23 / design 11。
2. **不得重新引入 macOS Electron**：不添加 darwin 分支 / macOS 打包 / 更新 / 发布 / 文档；确需恢复 = 用户重开范围（ADR-0008）。
3. **不得重新引入 Linux Electron**：不添加 Linux Electron 分支 / electron-builder Linux 目标 / AppImage 或 Linux feed / `build-linux` / Linux 桌面集成 / 专属测试 / 门禁 / 文档 / 登记；确需恢复 = 用户重开范围（ADR-0009）。非 Electron 的 Linux 通用支持不在此限制内，且不得删除或降级。
4. 改共享契约时保证 **macOS Swift + Windows Electron + 契约单源 + 生成管线**一致；`bridge-swift-only-additions.json` 只留真正 Swift-only 的项（如 Swift overlay 的 `sharedTexture` 2 条）。
5. Windows Electron 需要的 A 桥通道 / 命名空间 / 方法必须两侧（preload + 主进程）同步注册，并迁出 Swift-only 白名单。
6. 不把「已移除」写成「从未存在」；macOS Swift 文件与其 darwin 逻辑不回退；非 Electron Linux 能力不得被误删或降级。

### 5.2 Swift-only A 桥 additions 政策

只存在于 Swift shim、不需要 Electron preload / 主进程注册的通道（含命名空间 / 方法）必须登记在 **`packages/desktop/bridge-swift-only-additions.json`**，由 `packages/desktop/scripts/emit-bridge-manifest.mjs` 合入 manifest（方向必需），并豁免「两侧必须相等 / 每通道恰用一次」类锁步检查。空表时生成物逐字节不变（现行表非空，见下）。

**schema**：`version` / `policy` / `entries[]`（`channel` / `key` / `direction` / `namespace` / `method` / `reason` + 可选 `design`）；现行形状与条数以 [`packages/desktop/bridge-swift-only-additions.json`](../../packages/desktop/bridge-swift-only-additions.json) 为单源，本文不复述计数。

规则（实现 = `packages/desktop/scripts/emit-bridge-manifest.mjs` 的 `loadSwiftOnlyAdditions` / `validateSwiftOnlyAdditions`，violation 一律 loud 拒绝）：`channel` / `key` 必须与 `ipc-events.ts` 的 `IPC_CHANNELS` 常量一致；`key` 必须满足 `^[A-Z][A-Z0-9_]*$`；`direction` 必填且 ∈ {invoke,push}；`namespace` / `method` / `reason` 为非空字符串；同一 key/channel 不得重复登记；**main 侧注册文件对该 key 的引用必须为零**；白名单项不得与 `dshDesktop`（官方 desktop carrier，单源 `shortcuts-bridge.ts` 的 `DESKTOP_SHORTCUTS_CHANNELS`）的 channel/key/namespace 冲突；空表恒 no-op（生成物逐字节不变）；白名单项**不得**成为 Electron 运行时路径；Windows Electron 需要的通道两侧同步注册并迁出白名单；增加白名单项必须同批重新生成三件 manifest 产物并让锁步测试绿。

## 6. 复活清单

> 本文件的「复活」仅适用于经用户重新裁决后从历史重建 Linux Electron 或 macOS Electron；不得作为绕过用户裁决的加回依据。现有代码树不保留任何 macOS / Linux Electron 代码、配置、测试或归档参考。

1. **用户裁决**：记录到根 `AGENTS.md` 范围段并新建 / 修订 ADR；恢复 Linux Electron 需取代 ADR-0009，恢复 macOS Electron 需取代 ADR-0008 并同步更新 ADR-0009 的 macOS 部分。
2. **Linux Electron 重建**（需用户裁决）：从版本历史恢复 Electron 代码 / Linux 分支、electron-builder Linux 配置、更新链与 feed、`build-linux` 发布腿、Linux 桌面集成、专属测试 / 门禁 / 文档与登记；不得影响已保留的非 Electron Linux 能力（control-plane / gateway / CLI / dsh-runtime / Linux 通用 CI）；验证打包、安装、更新链与桌面集成后再纳入发布。
3. **macOS Electron 重建**（需用户裁决）：从版本历史恢复代码 / 打包 / 更新 / CI / 文档，重新做 darwin 分支与 Swift / 共享契约的锁步、签名 / 公证 / feed 验证；不得把 macOS Electron 归档参考留在默认路径。
4. **验证**：按 change 类型跑 `check:static` / `check:typecheck` / 目标包测试 / `test:release-workflow`；Windows 实机项如实登记；Linux 通用 CI 测试保持通过。

## 7. 政策指针

- 范围 / 索引 / 进度：`AGENTS.md`「当前版本范围」、`docs/INDEX.md`、`docs/design/INDEX.md`、design 01 §3/§4、TODO 顶部范围行。
- 设计：macOS Swift = `docs/design/desktop/25-macos-swift-native-shell.md`；Windows Electron = `docs/design/desktop/23-windows-support.md`；Windows Electron 更新链 = `docs/design/desktop/11-auto-update.md`；共享宿主生命周期 = `docs/design/runtime/02-host-management-deployment.md`。
- 保留面：`packages/desktop/electron/README.md`、Swift-only A 桥白名单 `packages/desktop/bridge-swift-only-additions.json`（政策见 §5.2）、发布 checklist 与 `.github/workflows/{ci,release}.yml` 的 Windows / Swift 范围声明、发布证明脚本 `scripts/release/preflight/verify-release-ci-proof.mjs`。
