# 25 · macOS Swift 原生壳（WKWebView + Node sidecar 全复用，macOS 出货 flavor）

> **现行契约**：macOS 的出货 flavor = macOS Swift 原生壳（`macos/` + 打包 Node sidecar）。Windows 的 Electron 壳见 [design 23](./23-windows-support.md)（Electron 仅支持 Windows）；macOS Electron 与 Linux Electron 支持均已移除（[ADR-0008](../decisions/0008-remove-macos-electron-keep-linux.md)、[ADR-0009](../decisions/0009-remove-linux-electron-windows-only.md)）——**本设计只维护 macOS Swift 腿**，Windows Electron 契约归 design 23；正文中裸写的 `main.ts` / `electron-edges.ts` / `preload.cts` 指 `packages/desktop/electron/` 同名文件，此处只作共享契约与映射参考。范围登记见 [electron-frozen.md](../../progress/electron-frozen.md)。
> **形态**：Swift/AppKit 只做壳（窗口、WKWebView、菜单/托盘/通知/角标/深链/对话框/外部打开），壳内不承载业务；业务 = control-plane + desktop 纯 Node 模块，打包为 sidecar 子进程（B 桥 stdio JSON-RPC）；Web UI 100% 复用，仅把 preload 的 `window.dshChamber` 换成 shim（A 桥）。
> **相关契约**：[05-connection-manager.md](../control-plane/05-connection-manager.md) §7.4（IPC 白名单）/§7.5（本地实例）、[electron-frozen.md](../../progress/electron-frozen.md)（Electron 范围登记）、[11-auto-update.md](./11-auto-update.md)（Electron 更新链：Windows 现行）、[14-sleep-background.md](../runtime/14-sleep-background.md)、[16-vscode-deeplink.md](../desktop/16-vscode-deeplink.md)、[17-server-side-gateway.md](../gateway/17-server-side-gateway.md)、[18-dsh-runtime-version.md](../runtime/18-dsh-runtime-version.md)（含 apply-now）、[19-notifications.md](../client/19-notifications.md)、[20-open-in-registry.md](../desktop/20-open-in-registry.md)、[21-gateway-plugin-parity.md](../gateway/21-gateway-plugin-parity.md)、[24-archived-session-cleanup.md](../plugins/24-archived-session-cleanup.md)。§5.3 原生席位 = `macos/Sources/DSHChamber/NativeText.swift#NativeTextKey`（文案键表）与 `#NativeText`（取值链）+ `macos/Sources/DSHChamber/ShellPageFacts.swift#ShellPageFacts`（页面语言/主题事实载波）。
> **架构决策**见 [ADR-0002 swift-only-flavor](../decisions/0002-swift-only-flavor.md)。

## 0. 摘要

- **可行性**：见 §2；**不做**：不重写 UI、不重写宿主服务（路线 B 见 [ADR-0002](../decisions/0002-swift-only-flavor.md)）、不碰 gateway。

## 1. 目标与非目标

### 1.1 目标

1. macOS 上交付与 Electron 壳（Windows 现行，design 23）功能对等的原生应用（原生窗口/菜单/Dock/通知/深链/系统集成），去掉 Electron/Chromium 运行时。
2. **零业务重写**：control-plane、desktop 纯 Node 模块、dsh-runtime 及其测试原样进 sidecar；现有单测/镜像测试继续跑同一 JS 代码面。
3. 单一业务源码：两 flavor 共享同一份 core（main.ts 拆分为前提），行为差异只允许出现在宿主边沿适配层，且有镜像测试与双端冒烟背书。
4. 信任模型不弱化：B 桥语义校验仍在 sidecar，Swift 只做传输层护栏；凭据依旧 write-only、永不进 renderer。

### 1.2 非目标（明确不做）

- 不重写任何 Web UI/插件（renderer、dsh 官方前端、chamber 插件面）。
- 不做 Swift 原生 UI 渐进替换（路线 B/C，按 [ADR-0002](../decisions/0002-swift-only-flavor.md) 单独评估）。
- 不做第二个 gateway、不进匿名控制面的执行域（根 AGENTS.md 硬纪律）。
- 不做 Sparkle 全自动安装之外的更新路径（§7 为现形）；不采纳上游 Electron 的 `develop`/`nightly` 频道与 `updatesChannelUnlock`（用户裁决 v4：stable/beta 两档）。
- 自动电脑操作沿用宿主 Web profile 的内置插件设置，默认开启。原生提供方默认提供 `computer-use` 技能。宿主在启动时迁移旧组合包的选择，保留显式关闭的设置。独立的 `cua-mcp` 模板不随 Web 启动。macOS 辅助程序 `DSH Computer Use.app` 随上游 npm 包分发，仍需在实机验收嵌套签名、公证、辅助功能和屏幕录制授权。
- 自动电脑操作的实时预览仅支持本机托管实例。SSH 实例和独立部署的 Web 宿主不共享桌面接收端，详见 §5.14。
- 不做 dsh CLI 的安装/接管（上游 Manage dsh Command 产品面）：用户自行安装 dsh，本仓不提供命令注册/回滚面（§9.2）。
- 不采用原生 WelcomePage / account-backend 账户后端与首启门、强制更新、`desktop-host` / 平台嵌入视图等上游桌面产品面；官方 web 账号登录覆盖本地与受信任远端（见 §9.2 G01）。

## 2. 关键设计前提（复用可行性）

- **Electron-free 复用面**：真实依赖 Electron 的模块清单单源 = `packages/desktop/electron-free-gate.test.ts` 的登记与传递闭包断言（含 Windows Electron 的 `electron/main.ts`、`electron/electron-edges.ts`、`electron/preload.cts`、`electron/browser-guests.ts`、`electron/shared-texture/**` 与 `updater.ts`；不手抄文件清单）；其余纯 Node 模块零 import、测试直接 `node *.test.ts` 可跑。
- **控制面握手**：`createControlPlane(options)` 作为 sidecar 内的唯一控制面构造入口（§3.1 的 core 拆分前提）。
- **dsh 实例是 Node 进程**：`spawn-dsh.ts` → `process.execPath`；Swift 单 Node 的捆绑基名表 = `{node,node.exe}`，payload 的 `primary-runtime/dependencies/node/bin/node` 直用（§4.3）。
- **A 桥计数不手抄**：通道数与命名空间成员数以 `bridge-manifest.json` 的 `counts` 与 preload 暴露面为准（§4.4.3）。

## 3. 总体架构

### 3.1 进程模型

```text
Swift 应用进程（macos/ 壳）：AppDelegate / MainWindowController + WKWebView（A 桥 shim）
    │ B 桥：stdin/stdout 行式 JSON-RPC（本机受信）
sidecar 子进程（打包 Node + JS bundle，纯 Node）：main.ts 拆出的 core + control-plane + dsh-runtime/pnpm
    │ spawn（payload node）
dsh web profile 实例（Node）×N ── 远程宿主（ssh/gateway）
```

- **Swift 壳**不 import 业务模块，只是「边缘执行器 + 传输层护栏 + 窗口」；业务状态全在 sidecar。
- **sidecar** = 打包产物，传输恒为 **stdio**（未实现的 `--socket` 不作接口面）。启动命令 = **payload Node**：`<sidecar>/primary-runtime/dependencies/node/bin/node <sidecar>/sidecar.js`（单 Node：没有独立的 `dsh-chamber-helper`）。实参同 `sidecar-entry.ts`：`--user-data-dir <dir> [--dsh-path <dir>] [--web-dist-dir <dir>] [--host-graph-dir <dir>] [--host-git-dir <dir>] [--host-archive-dir <dir>] [--host-open-in-dir <dir>] [--port <n>] [--native-updater <feed|off>]`（pnpm/host 路径由内部布局解析，无 `--pnpm-dir`）。stdout/stderr 不混业务：**入口把存量 console.log/console.debug 重定向到 stderr**（main.ts 业务日志如端口行、will-quit 完成串——实机门禁断言该串），否则 B 桥首发即撞非协议行；

  fail-loud 只针对重定向后泄漏；stderr 是唯一日志通道（`~/Library/Logs/` 或 userData/logs）。**sidecar stderr 透传行另有独立有界落盘** `<userData>/logs/sidecar.log`（`ShellLog.sidecar.configureSidecar` + `BridgeClient.sidecarLogSink`；规格：单文件 256 KiB、单份轮转 `sidecar.log.1`（名按实例文件名派生）、目录 0700 / 文件 0600、写失败静默退 stdout——同 [02-host-management-deployment.md](../runtime/02-host-management-deployment.md) §3.8 控制面 sink 的权限纪律、保留量更小）。**壳自身日志** `<userData>/logs/shell.log`（`ShellLog.shared`，同 256 KiB / 单份 `.1` / 0700-0600）记启动、sidecar spawn/退出、导航失败、页面可见性事实（`visible/occluded/active/key/focused`，按变化落一行；同相位的 force 重放也会重放一行，`key` = raw window key 供注意力前提取证，[14 §D1](../runtime/14-sleep-background.md)）、更新相位与退出链关键行（经 `shellLog` 同写）。

  **两链关系**：控制面 `<stateDir>/logs/control-plane.log` 是 WS splice 归因行的权威去向（两 flavor 都有，`createControlPlane` 无条件包装，02 §3.8）；`sidecar.log` 是原生壳兜底（覆盖控制面 sink 建立前的 stderr，如 fatal 启动输出；同批 console 行存两份）。**flavor 偏差（已登记 deviations）**：Electron 1 份 `control-plane.log`（2 MiB × 3 = 6 MiB），原生壳 2 份（另有 `sidecar.log` 256 KiB × 2 轮转环 = 512 KiB），合计 6 MiB + 512 KiB。
- dsh 实例与控制面关系不变（05 §7.5：`PlaneHandle.startLocal()` 预启动、按需 spawn、reaper）；**迁移后 dsh 子进程 Node = sidecar 自身可执行文件**（即 payload Node `primary-runtime/dependencies/node/bin/node`；`spawn-dsh` 经 `process.execPath` 直用，§3.3）。
- **资源路径注入**：Swift 无 isPackaged/resourcesPath 概念，sidecar-entry 以参数注入 .app 内路径：builtin dsh workspace（`Resources/sidecar/vendor/dsh`）、webDistDir（**Resources/dist/web**，由 AppDelegate 按候选解析：resourceURL/dist/web → sidecar/dist/web）、四个宿主包 sourceDir（`Resources/sidecar/dist/<pkg>`；含 localOnly 的 open-in）、pnpm（`Resources/sidecar/pnpm`；sidecar-ctx 探测 moduleDir/pnpm → moduleDir/../pnpm → dev node_modules/pnpm）。对应 main.ts 约 15 处直拼点的参数化（§3.1）。

### 3.2 仓库落位与打包

仓库落位与打包入口的单源：`macos/Package.swift`、`macos/scripts/build-swift-app.mjs`、`packages/desktop/scripts/build-sidecar.mjs`、`packages/desktop/scripts/emit-bridge-manifest.mjs`；目录形状由这些脚本与 CI 装配断言维持。

- sidecar 的 JS 面不动仓库布局：`packages/desktop` 仍是宿主核心包（Electron entry（`packages/desktop/electron/main.ts`）归 Windows Electron 腿（design 23）；`sidecar-entry.ts` 及 host-edge 适配见 §4.1）。sidecar 打包布局 = **编译产物 `dist/control-plane/` + host 包 `dist/dsh-chamber-seed-*/` + 内嵌 `vendor/dsh/` 与 `pnpm/` + `primary-runtime/`（全量 payload：node/pnpm/python）+ `office-skills/`**；renderer 产物 `dist/web` 属 .app 的 `Contents/Resources/dist/web`（不在 sidecar 目录内）。复用 build-control-plane.mjs 的「双路径解析」（打包态 import 编译产物、dev/测试走 pnpm 符号链接，`control-plane-module.ts` 注释）——sidecar 与 Electron 共享 `packages/desktop/dist/control-plane`；**host 包不同源**：Electron 走 `build-host-graph-package.mjs` 产的 `dist/host-*-package`，sidecar 直接读 `packages/dsh-chamber-seed-*/{package.json,dist/index.js}` 拷进自己的 `dist/dsh-chamber-seed-*/`（两条腿别混目录名）。
- **装配目录**（`packages/desktop/scripts/build-sidecar.mjs` 的 `sidecarLayout`）：`<out>/{sidecar.js, local-host-launcher.js, package.json, textures/, dist/control-plane/, dist/dsh-chamber-seed-*/, vendor/dsh/, pnpm/, primary-runtime/, office-skills/}`。要点：`sidecar.js` = esbuild 入口（shell-core 全家 + sidecar-ctx + node-edges + dsh-runtime）；`@dsh-chamber/control-plane`、`electron` 与 `./dist/control-plane/index.js` 为运行期外部；装配目录必须带 `package.json`（`{type:'module'}` + chamber 版本）——shell-core 模块级 `version` 读取（`new URL('./package.json', import.meta.url)`）与 ESM 判定依赖它。
- **四个 chamber host 包**（`packages/dsh-chamber-seed-{client-graph,git-worktree,archive-cleanup,open-in}`）：拷贝进 `<out>/dist/<同名>/`，Swift 侧按 `--host-graph-dir/--host-git-dir/--host-archive-dir/--host-open-in-dir` 注入同一基名（`BuildSidecar.HOST_PACKAGES` 单源；`sidecar-ctx` 的 `hostPackageSourceDir` dev 兜底按同名在 `packages/` 探测）——`scripts/release/preflight/packaging-manifest-lockstep.test.mjs` 在 build-sidecar / control-plane / 根构建链 / `HOST_PACKAGE_BUILD_ROWS` / AppDelegate 五处锁步，改名/加包要一起改。
- **open-in 是 localOnly 行**（[20-open-in-registry.md](../desktop/20-open-in-registry.md) §6）：随 .app 分发、只喂本地实例播种（`sidecar-entry --host-open-in-dir` → control-plane 的 `hostOpenInPackageSourceDir`）；远端（SSH）种子表永不携带它（`sidecar-ctx` 远端种子仍三项可移植行，`portableChamberHostPackageSeeds` 按 registry 的 `localOnly` 过滤，与 Electron 侧 `chamberHostSourceDirs` 同源）——加进远端 seed 会把本地形态专属域上传到别人的机器。
- **运行期标记**：Swift Supervisor 装配态 spawn 注入 `DSH_CHAMBER_SIDECAR_COMPILED=1`（`control-plane-module.isPackagedSidecarRuntime`）→ control-plane 走相对编译入口；装配目录无 node_modules，裸说明符不可解析。
- **单 Node（无 dsh-chamber-helper）**：装配内唯一的 Node 在 `primary-runtime/dependencies/node/bin/node`（payload 的 node 半边；路径单源 = `scripts/lib/sidecar-assembly.mjs` 的 `PAYLOAD_NODE_RELATIVE`/`payloadNodePath`）。装配目录顶层没有 `node`/`dsh-chamber-helper`；`build-sidecar` 在开工时清理这两个旧布局产物，`build-swift-app` 对顶层 `node`/`node.exe`/`dsh-chamber-helper` 旧布局条目一律 loud（fail-closed）。Node 版本与 sha256 的唯一来源 = `primary-runtime-lock.json` 的 `nodeVersion`/`nodeSha256`（随 payload 下载校验；sidecar 不再有独立 pin，§3.3）。
- **payload（`primary-runtime/`）**：`runtime.json` + `dependencies/{node,pnpm,python}`，由 `prepare-python-payload --with-node --with-pnpm` 生成（`--with-pnpm` 隐含 `--with-node`；默认仍 python-only；Windows Electron 用 win-x64 python-only，gateway 行为不变）。`--require-python`/`--require-node`/`--require-pnpm` 三个门各自 fail-closed；`--skip-node` 只表达「本次不要求 payload node」（dev/CI 的 compiled-sidecar smoke 用调用者 node 启动 sidecar.js）。pnpm = 构建机 `node_modules/pnpm`（版本单源 = desktop `dependencies.pnpm`）整包拷到 `dependencies/pnpm`，按目标 platform/arch prune 外平台原生包，入口 `bin/pnpm.mjs`。
- **office-skills/**。与 primary-runtime 平级，提供唯一的 `office/SKILL.md`，清单由 `prepare-office-assets.mjs` 的 `OFFICE_SKILL_FILES` 管理。`--require-office-assets` 在缺件时终止 Swift 装配。包内资产复用、旧载荷回退和 provider 唯一性见 [客户端装载设计 §3.5](../client/09-client-plugin-runtime-loading.md#35-加载契约端点seed-与去重集)。仓库内 `packages/desktop/resources/office-skills/` 是构建期落点。Windows Electron 对偶：随包 `primary-runtime`（python-only）与 `office-skills`，由 `beforePack`/`afterPack` 生成并校验（[design 23](./23-windows-support.md) §4）。
- **.app 装配**（`macos/scripts/build-swift-app.mjs`）：`<App>.app/Contents/{Info.plist, MacOS/dsh-chamber, Resources/{icon.icns, DSHChamber_DSHChamber.bundle, sidecar/, dist/web}}`。约束：**SwiftPM 资源包必须放 `Contents/Resources`**（放 .app 根会被 codesign 判为「unsealed contents present in the bundle root」；`Bundle.module` 只查 `Bundle.main.bundleURL` 与构建目录，打包态改用 `ChamberResources`（resourceURL → bundleURL → 可执行目录））；**entitlements plist 不能带 XML 注释**（codesign 的 AMFIUnserializeXML 解析失败）；壳侧最小集 = `disable-library-validation`（加载装配目录内独立签名的 payload Node 与运行时安装的未签名原生模块）；payload Node 另加 `allow-jit` / `allow-unsigned-executable-memory`（`entitlements.node.plist`，`build-swift-app` 按精确路径 `isBundledPayloadNode` 给嵌套签名）。
- **Sparkle 装配**。先检查同一 SwiftPM 构建配置的产品，再查 XCFramework。候选库的 Mach-O 必须包含主程序的每个架构切片。主程序链接 Sparkle 或配置了更新时，所有候选均不兼容会在签名前终止装配。**被否方案**。按目录名推断架构会接受上次构建的残留产物。单靠严格签名会放过 dyld 无法加载的框架。
- **LibreOffice kit helper 的签名面**：vendor 运行时线里的原生 helper（`<sidecar>/vendor/dsh/node_modules/@deepseek-ai/libreoffice-kit-darwin-<arch>/bin/<helper>`）只带 `com.apple.security.cs.allow-jit` 一项权限（`macos/entitlements.jit.plist`；`build-swift-app` 按引擎包的 `bin/<file>` 形状给嵌套签名——helper 名不写死，由 `prebuilds.json` 的 `engine.executable` 决定：历史证据 = kit 曾用 `libreoffice-kit`、现用 `dsoffice`，写死旧名会静默漏掉 JIT；签名后立即用 `codesign -d --entitlements` 核验、缺失 fail-closed，与上游 desktop 的 `jit-entitlements.plist` 同口径），其余嵌套 Mach-O（`.node`/`dylib` 与除该 helper 外的引擎内二进制）保持裸 hardened runtime。理由：LibreOffice 的 C++/binary UNO bridge 运行期生成机器码（上游 `sysui/desktop/macosx/hardened_runtime.xcent.in` 注释即此；上游 `fix(desktop): unpack and verify native Office conversion` 提交为对拍依据——历史证据 `54d46ad4d4`，不随本仓 pin 移动）。缺该权限时 helper 在引擎引导即 SIGTRAP 后 SIGABRT，CLI 报 `LibreOffice helper returned an invalid response`。
- **构建期引擎断言**：`build:sidecar` 在拷贝 `vendor/dsh` 前对运行时清单做 fail-closed 断言——运行时闭包带 `@deepseek-ai/libreoffice-kit` 时，目标平台引擎包必须在场（linux 目标为 `libreoffice-kit-linux-<arch>-glibc`（Kit 新代起；wasm 已退役）；darwin/win32 为 `libreoffice-kit-<platform>`，其 `prebuilds.json` 的 `engine.executable` 是实际可执行面），缺引擎即失败（G39；判据 = `build-sidecar` 的 G39/G39b 用例）。
- **control-plane 只能经 `control-plane-module` facade 取**：装配目录无 node_modules，裸说明符 `@dsh-chamber/control-plane` 会 `ERR_MODULE_NOT_FOUND`；facade 在装配态加载 `<sidecar>/dist/control-plane/index.js`。
- **签名顺序** = 嵌套 Mach-O（payload Node、LibreOffice kit helper、.node/dylib）→ 嵌套 bundle（Sparkle / LibreOfficeDev.app 等，由深到浅）→ 主 app；Developer ID 带 hardened runtime（公证前置），ad-hoc 不带。正式发布前置 = Apple Developer ID 凭据（签名/公证）。

**Rejected alternatives（LibreOffice kit helper 的权限面）**：① helper 裸 hardened runtime——引擎在 UNO bridge bootstrap 阶段崩溃（SIGTRAP → SIGABRT），否；② 给 helper 复用 `entitlements.node.plist`（`allow-jit` + `allow-unsigned-executable-memory` + `disable-library-validation`）——权限面大于需要，也与上游「helper 只带 JIT」的判据相悖，否；③ 只给 `disable-library-validation`——helper 不加载未签名库，缺的是 JIT，不解决引导崩溃，否。结论 = 只给 `com.apple.security.cs.allow-jit` 一项。

### 3.3 启动序列（状态机）

1. Swift `applicationDidFinishLaunching`：解析 argv/深链 → 计算 userData dir（§6.1）→ 校验 shim、创建主窗控制器并接好 B 桥回调和宿主应答 → SidecarSupervisor 取**目录锁**（§6.3）并启动子进程 → 主线程创建窗口和 WKWebView，与 Node 启动并行。若 ready 或失败先到，控制器保留状态，在窗口装配后处理。启动链 reconcile `<userData>/chamber-settings.json` 的 `keepAwake`（缺文件 = off 且无日志、损坏 = loud + off、合法 = 经与 settings UI 同一个 `setKeepAwake` 宿主腿应用；`AppDelegate.swift#=literal:StartupSettings.apply(StartupSettings.readKeepAwake` / `StartupSettings.swift`）。同一处按持久值 reconcile `debug.enabled`（§5.1.1：缺文件 = 不动作且无日志；文件级损坏 = loud + 不动作；合法文件——含缺 debug 键的——按文件值经同一个 `setDebugMode` 腿应用），回读暂存，等 sidecar ready 帧后再上报。
2. Supervisor：spawn `<sidecar>/primary-runtime/dependencies/node/bin/node <sidecar>/sidecar.js`；sidecar 完成 Electron 腿 `main.ts` 的启动职责（契约归 design 23；目录锁在 sidecar 内复验但不二次 flock）→ `createControlPlane`（**端口由 Swift 解析后以 `--port` 注入**：打包态固定 17500、无退避，EADDRINUSE 即 loud 失败；dev 态按 `DSH_CHAMBER_SHELL_PORT` > `DSH_CHAMBER_CP_PORT` > 17520 起 bind 探测首个空闲端口（200 个候选；`ControlPlanePort.swift`）；**dsh 实例端口从 17510 起 +1 ≤5 次**——[design 02](../runtime/02-host-management-deployment.md) §2.2 端口占用重试注）→ 输出 **ready 帧最小化 {port, shellVersion}**（其余身份字段走既有 `dsh-chamber:info`，保留其 10×50ms 重试与 null 兜底，防双源漂移）→ 异步启动尾部 `runStartupTail` 内 pre-spawn 本地实例（**绝不使 ready 帧延迟**；与 main.ts 同序——`controlPlane.start()` → 建窗/ready → `runStartupTail()`）。**两 flavor 都重叠**：main.ts 不等本地 dsh，spawn 与页面加载重叠；Swift 腿在 (3) 改为「2xx 即导航」后，首次冷启的页面加载与本地 spawn 并行（此前被就绪门串行化，首帧因此多等宿主冷启动的整段）。等待期深链不丢：`DeepLinkBuffer`（RendererRecovery.swift）有界暂存到 ready，`handleSidecarReady` 的 `markReady()` 按序补发；也没有 host 侧 ready 超时会被这段等待耗尽（门只消费控制面相位、深链缓冲只有容量上界，两者都无期限）。
3. Swift 收到 ready → 以 `/health` 做首载门：**HTTP 2xx 即导航**（`ready` 与在途的 `starting`/`restarting` 一律开载，status 原样进日志而非伪装成 ready），由页面画骨架；本地实例的取图交给渲染端的每实例服务门（`waitForServing` 等到 `ready`，预算 `SERVING_WAIT_MS = BOOT_TIMEOUT_MS`；`host-graph` 另有 70s 自愈预算兜底），不再把窗口压在宿主冷启动上。**事实缺失**（2xx 但 `dsh.status` 缺失/不可解析/为空）按「还没到」等待、绝不读成终态，按有界退避节拍持续探测（0.5→5s、×2 递增、单步封顶 5s，独立计数、**不消耗 `navRetries`**）；**静止相位中的 `ready` 已随上句开载**；`stopped`/`error`/`degraded`/`restart-exhausted` 与词表外的未知词同样立即载入控制面，以开放诊断与恢复入口。壳不设等待总期限：在途相位在开载之后由控制面状态机与页面健康流呈现，壳只消费 `/health` 的即时相位，时间只有一个所有者。**已知代价（首次安装/极慢冷启）**：本地实例的 boot 图取数受 `waitForServing` 预算约束（该门只认 `ready`；宿主处于 `degraded` 时按 [design 02 §3.5](../runtime/02-host-management-deployment.md) 仍是可服务态，但服务门会继续等到预算耗尽）；宿主冷启超过约 65s（5s REST 预算 + `SERVING_WAIT_MS` 服务门）时该次 boot 以无图形态收尾并上报 `graph-unreachable`，宿主转 `ready` 后由 degraded self-heal 重挂一次。事实缺失分支只在 2xx 来自非控制面时才可达：控制面 `/health` 恒带 `dsh.status`（`getHealth`），端口由 sidecar 独占、EADDRINUSE 即 loud fatal，故它是对陌生 2xx 的防御性等待，正常路径不经过。A 桥注入时机见 §4.4.1 D1。
4. 运行时故障分级：
   - sidecar 崩溃/非零退出 → Supervisor 按重启退避重启（**无 Electron 先例，退避语义另立**：cp.start 失败 = fatal 退出；运行中崩溃 = 退避重启，上限与 renderer 恢复参数化同族）；fatal 边界 = stderr 记录 + 非零退出码分级（启动失败 vs 崩溃），Supervisor 据码分流 NSAlert 文案。
   - WebView 进程终止 → `webViewWebContentProcessDidTerminate` 恢复循环 + ready 位复位 + in-flight requeue（§5 E19 三事件映射；自动重载 = 本壳 EXTRA+（上游当前 pin 已无 `installRendererRecovery` 符号），语义 = 500ms 延迟重载、**60s 滚动窗口内至多 3 次**、15s unresponsive 探测——Swift v1 无 unresponsive 事件，改用心跳探针）；重复崩溃 → NSAlert 停止自动恢复。**5×500ms 是 renderer-ready 握手（deep-link-ready/notifications-ready）重试语义（05 §7.4），不是崩溃恢复——勿混用**。
   - 退出链复用关窗与确认逻辑。关窗检查期间收到的退出请求保留同一轮 `.terminateLater`，关窗决策返回后重新检查本地任务，再按 [退出确认契约](../runtime/14-sleep-background.md#d2-退出确认quitrisk-投影) 结算。确认后回收 sidecar，清理链有 5 秒硬顶。
5. SIGTERM/SIGINT：Swift 捕获后转 `terminate` 优雅路径；sidecar 自身也处理信号——纯 Node 下 `process.on('SIGTERM')` 真实可达（Electron 43 下是死代码）。

**壳文档 origin 单源**：`cpURL` 的 origin（打包 `localhost`、dev `127.0.0.1`、显式 `DSH_CHAMBER_SHELL_CP_URL` 只取 origin 根）是 TrustGuard、page facts、A 桥与缩放键的唯一 origin；页面实际导航/请求的 URL（含预览 `frame-src` 源）不得由控制面监听 bind 地址重建（按请求 Host 派生，见 [04 §5](../control-plane/04-control-plane-api-data.md)）。

**Rejected alternatives（首屏就绪门）**：① 只等 sidecar ready 帧——会把「控制面开始监听」误当成「本地 dsh 已 ready」，因为 `runStartupTail()` 有意异步启动本地实例；② 对所有状态无限等待——会把终态错误的诊断/恢复 UI 一并藏掉（`stopped`/`restart-exhausted` 正是「重试已停止、需手动启动」的终态）；③ **在途相位（`starting`/`restarting`）继续等到 ready 再导航**（曾按 0.5→5s 退避实施）——实测首帧因此多等宿主冷启动的整段（3.7s），而「半初始化 UI」的风险已由渲染端每实例服务门承接（`waitForServing` 在 `starting` 期等待、`error` 期判不可服务），故不再成立；④ 也给等待加第二个时间所有者（壳侧总期限）——会把控制面已经在管的事再管一遍，并让「超时之后显示什么」变成新的兜底。

[启动采集](../../../scripts/perf/README.md)以外部发出打开应用请求为起点，以本地 dsh 首次通过激活检查、对外可用为终点。sidecar 订阅[公开状态](../runtime/02-host-management-deployment.md)，在状态改变时写入事件发生时间。采集器只在这段跨进程计时使用系统时间，以单调时钟检查时钟跳变。窗口加载和本地就绪的样本独立判定。

Swift 进程内用单调时钟记录 `Process.run` 调用首尾、首次读到管道字节、sidecar ready、文档提交和首次成功通知握手。首次管道读取可能先于 `Process.run` 返回，因此从调用开始计算到首字节的间隔。sidecar 按进程运行时间分别记录首次创建宿主、首次通过身份探测和首次对外就绪。Windows Electron 对偶：主进程以 `process.uptime()` 换算毫秒（`Math.round(process.uptime() * 1000)`，process-start 基线，含静态 import 求值与 TS 类型擦除/模块加载）打印 `[dsh-chamber] startup <stage>: <N>ms`，阶段顺序 = `when-ready` / `precreate-main-window` / `host-assembly` / `control-plane-started` / `controlPlaneReady` / `shortcut-protocol` / `tray-and-deep-link` / `create-main-window` / `ready-to-show` / `first-frame` / `did-finish-load` / `pageReady`（主窗在 backend 装配 await 前预建隐藏壳，preload 缺失不预建；`precreate-main-window` 由预建壳记录）（`create-main-window` 在 `createMainWindow` 返回后记录；`ready-to-show` 与首个 `did-finish-load` 各一次）；窗口先 `show:false` 隐藏创建、`ready-to-show` 首显（design 23 §2）。

**Rejected alternatives（启动顺序与计时）**　等 WebKit 建好再启动子进程会推迟本地 dsh 的整个启动过程。先启动再接线会漏掉早到的桥消息。以端口监听或窗口显示为终点会遗漏宿主初始化和激活检查，按日志落盘时间计算又会引入管道和写盘延迟。

#### 3.3.1 应用会话身份（AppSessionId）

**生成与注入**：Swift 每次应用进程装配在既有 sidecar `childEnv` 组装处生成一个**非秘密** UUID（小写）并注入 `DSH_CHAMBER_APP_SESSION_ID`（`macos/Sources/DSHChamber/AppDelegate.swift#AppDelegate`；env 名与形状单源 = `packages/desktop/connection-intent.ts#APP_SESSION_ID_ENV`）。它是「本次应用会话」的身份，只用于连接意图（[05](../control-plane/05-connection-manager.md) §7.8）：Supervisor 重启 sidecar（崩溃/退避重启）复用同一进程内环境 ⇒ 同一 id（用户的「本会话手动断开」跨 sidecar 重启仍成立）；应用完全退出重开 ⇒ 新 id（旧会话的断开不抑制新会话的自动连接）。该值不是凭据、不进 A 桥/renderer、不进日志载荷。

**sidecar 侧校验与关闭语义**：解析顺序 = 显式参数 `--app-session-id` > env > 无（测试/诊断注入；`packages/desktop/connection-intent.ts#resolveAppSessionId`）；形状白名单 `^[A-Za-z0-9_-]{8,64}$`，非法/缺失 = 会话身份 null + 一条 loud 告警（绝不 exit——调试参数不得砖掉产品；也绝不让任意 env 内容进持久文件）。身份缺席时**意图功能整体关闭**：不读行内元数据、拒绝一切意图写入、不抑制任何自动尝试，行为与无意图逐字相同（headless harness 因此在同一份代码上保持旧行为）。

**边界（宿主内部事实不扩散）**：托管 dsh 子进程的 spawn 环境经 `packages/control-plane/src/spawn-dsh.ts#sanitizeManagedDshEnv` 剥掉全部 `DSH_CHAMBER_*`（与 `DSH_GATEWAY_*` 同规、大小写不敏感）——应用会话身份与 dev/state 覆盖都只属于宿主进程，不能成为子进程/tools/plugins 的环境权威。

**Rejected alternatives**：① **在 sidecar 侧生成**——sidecar 崩溃重启会换 id，「本会话断开」在重启后静默失效（自动连回，正是要修的可见形态）；② **持久化进 `chamber-settings.json`**——与「完全退出换值」直接冲突，且把一个会话作用域事实写成跨会话权威；③ **经 B 桥握手传递**——多一条协议消息与排序依赖（ready 前/后的竞态），而 sidecar spawn 的环境组装点本就存在，一行注入即可；④ **放 A 桥/renderer 生成**——渲染端重载即变，且渲染端没有抑制宿主尝试的权威（05 §7.8 的同一裁决）。

## 4. 复用与拆分（核心工程）

### 4.1 main.ts 拆分：core / host-edge 契约

现状：`main.ts` 已拆为纯编排；业务装配与 Electron 边沿调用分别在 `shell-core.ts` / `host-edges.ts` / `host-assembly.ts`（行数预算见 `scripts/gates/registry/file-budgets.json`）。当前职责归属：

- `shell-core.ts`（Electron-free）负责共享壳装配、生命周期转发和兼容入口。`renderer-delivery.ts` 独占通知点击与深链的有界 ACK 队列、页面握手和唤醒补发；`shell-ipc-delivery.ts` 注册通知与投递通道。来源身份由 `notification-sources.ts` 管理，提交后同步退役旧项。运行时宿主管理恢复和操作准入，`host-assembly.ts` 订阅并推送运行时快照。
- Swift 的 `rendererPushResult` 区分已入队、可重试拒收和永久拒收；stdout 背压不撤销已入队帧，恢复可写后重试被拒收的投递。Electron 等调用方继续使用布尔 `rendererPush`。
- `HostEdges` 依赖注入面（下述）。判定标准：core 对 `electron` 零 import（CI lint 门禁，electron-free-gate.test.ts）；Electron 腿全部桌面测试继续绿。
- `electron-edges.ts`（Electron flavor，Windows 腿激活，design 23）：HostEdges → Electron API。Electron 应用菜单的现行契约由 design 23 维护；**上游当前 pin 的菜单基准**（`Menu.setApplicationMenu` + 原生 context-menu popup）见 registry `mirror.dsh-desktop-native-chrome-seats` 的 evidence。
- `node-edges.ts`（Swift flavor）：HostEdges → B 桥（Swift 执行边沿）。

HostEdges 契约（字段语义与实现一一对应）：成员清单（必需成员与可选成员）与逐成员 doc 语义单源 = `packages/desktop/host-edges.ts`，本文不抄写计数；实现 = Swift `node-edges.ts` / `SwiftEdgeHostLegs.swift` 与 Windows Electron `electron/electron-edges.ts`（design 23）。

字段语义单源 = `packages/desktop/host-edges.ts` 逐成员 doc 注释；`isFocused` 的语义 = 通知裁决的窗口注意力事实（窗口可见且未遮挡、key window、应用在前台；Swift 派生 = `isKeyWindow && foregroundAllowed && NSApp.isActive`（隐藏/最小化/遮挡/应用失活都为 false），应用失活另有 `didResignActive` 观察者显式推 `focused=false` 兜底，§5 E21；Electron 实现 = `win.isVisible() && win.isFocused()`（不含遮挡/应用激活收窄、不回填本语义；Windows 腿见 design 23），见 [19 §3.3](../client/19-notifications.md)）；`showNativeNotification` 带 `clickRoute`，`desktop_pick_directory` 在 `IPC_CHANNELS`/preload 中不存在；宿主对象登记/淘汰留 `electron-edges`，投递模块持有界 ACK 队列，通知注册器持去重/限速。

> 注：`showNativeNotification` 带 `clickRoute` 并返回 `{dispose, shown}`；`setBadge` 判别形态、`showMessage` 归 number；`desktop_pick_directory` 在 `IPC_CHANNELS`（通道计数以 `bridge-manifest.json` 的 `counts` 为准）与 preload 中均不存在。宿主对象登记/淘汰（BoundedActiveNotifications 持 Electron Notification、淘汰=evicted.close()）留 electron-edges，投递模块持有界 ACK 队列，通知注册器持去重/限速。
> **`notifyClicked` 与 `resolveResource` 已作为零消费者死契约删除**（`host-edges.ts` 头注：Swift 对经 `notify` 到达的 clicked 判 unexpected 并 loud 忽略；resources 推送无人消费，未知事实键按前向兼容忽略）。零 core 消费者的保留面（`isPackaged`、`trayAvailable`、`openPath`、`showItemInFolder`、同步 `setKeepAwake`/`setLoginItem`——settings 路径走装配 ctx 的 async 叶）为有意保留；`launchApp` 已作为零消费者死面从契约与两侧实现删除；`focusMainWindow` 已离开该保留面：core 的 `enqueueDeepLink` 经它消费 `dsh-chamber://open`（design 16 §3.1）。

**宿主事实（`hostFacts`，task-104 对齐）**：能力类缺省为 fail-closed=false（`isPackaged` / `trayAvailable` / `badgeCountApiAvailable` / `notificationSupported`，交付事实亦然）；sidecar ready 时 Swift `resetHostFactsBookkeeping()` 清空去重簿记并推全量真实快照（能力四项 + `focused` / `mainWindowAlive` / `webViewLoading` / `webViewContentAlive`），之后每次 hostFacts 推送自动携带当前真实能力；sidecar `__host.hostFacts` 入站按布尔键刷新缓存（含 badge/notification/isPackaged）。收到真实快照前通知/徽标/交付门保持关闭，不假装可用；Windows Electron 继续每次实时探测；其 `ElectronEdgesHost` 必需注入 `mainWindow` / `showMainWindow` / `onMainWindowShown` / `trayAvailable` / `setKeepAwake` / `setLoginItem` / `setTaskbarOverlayBadge`（main 单一所有者）；`showNativeMessage` 委派 `edges.showMessage`，对话框 parent 判定共用 `visibleDialogParent`；settings 的 `computeSupported` 第 5 参为 `edges.badgeCountApiAvailable()`。

#### Rejected alternatives

- 让设置 IPC 和窗口生命周期各自持有投递队列与就绪位：多个写入者容易在重载或背压时将未送出的事件当成已送出。
- 把 stdout.write 的 `false` 当成拒收：Node 已经接收该帧，重发会造成重复；只有写入前配额拒绝才等待可写后重试。

### 4.2 复用清单

- 复用面 = 除 `electron-free-gate.test.ts` 登记的 Electron 依赖模块外的全部纯 Node 模块（单源 = 该测试的传递闭包断言）；规模与行数预算单源 = `scripts/gates/registry/file-budgets.json`。
- `updater.ts` 的去向见 §7；IPC 通道单源见 §4.4.3；资源/打包路径直拼点参数化进 `HostEdges.resolveResource`。

### 4.3 Node 运行时分发（sidecar 的运行时底座）

- **单 Node（payload）**：唯一 Node = `primary-runtime/dependencies/node/bin/node`（路径单源 = `scripts/lib/sidecar-assembly.mjs` 的 `PAYLOAD_NODE_RELATIVE`/`payloadNodePath`）；sidecar 与托管 dsh 都用 `process.execPath`（`resolveNodeExecutable` 纯 Node 分支基名 `{node,node.exe}`）；无独立 `dsh-chamber-helper`。
- **版本、签名与归因**：版本/sha256 单源 = `primary-runtime-lock.json`（升级 = 全链路行为变化）；payload Node 只带 `allow-jit`/`allow-unsigned-executable-memory`（按路径 `isBundledPayloadNode` 判定），壳侧最小集 `disable-library-validation`，嵌套签名面与 `codesign --verify --deep --strict` 为装配期 fail-closed 门（细节 = `build-swift-app`）；进程归属按应用派生子进程关系，不靠名字/自动探针。
- **pnpm 与执行器**：pnpm 两份同源（`<sidecar>/pnpm` 与 payload `dependencies/pnpm`，版本单源 = 根 `package.json` 的 `packageManager`）；dsh-runtime 默认执行器恒纯 Node（`{file: process.execPath}`，runtime-installer.ts）。

**Rejected alternatives（单 Node 合并）**：① 保留独立 `dsh-chamber-helper` + payload 再带一份 Node——同一 .app 两份约 110MB 运行时、两条版本/摘要轴与两套签名面，且「payload full = node+pnpm+python」裁决已把 Node 收进 payload，否；② 给 payload Node 造第二个名字（构建期硬链接/符号链接/重命名）——布局必须与上游官方 payload 一致（工具把 payload 装到 DSH_HOME 后返回的是 `dependencies/node/bin/node` 布局），改名制造布局偏差；bundle 多目录项与封签/更新叙事同样成立，否；③ 保留 helper 作 `--python-only` 过渡双轨——契约不留长期双轨：回滚 = 整批 revert 或限时演练 `--python-only`（payload 只 python，不挂 Node 相关能力），不保留 helper 代码路径，否；④ 只改监控规则、不改启动链（继续让进程名 `node` 的多个进程混在一起再按名字区分）——单 Node 后启动树是确定的，按应用派生子进程关系归属即可，不需要「靠名字」第二条判别轴，否。结论 = 唯一 Node = payload `dependencies/node/bin/node`（不重命名；`build-sidecar` 清理旧 `<out>/node` / `<out>/dsh-chamber-helper`，`build-swift-app` 拒绝任何顶层 `node`/`node.exe`/`dsh-chamber-helper` 旧布局条目；`sidecar.js` 由它启动）。

### 4.4 桥接设计（本方案的信任核心）

#### 4.4.1 A 桥（web ↔ Swift，preload 等价物）

- preload 职责：`contextBridge.exposeInMainWorld('dshChamber', {…})` = **info 标量与命名空间面**（`preload.cts` 的 `DshChamberBridge` 为单源，命名空间清单不在此手抄；`bridge-manifest.json` 的 `counts` 与 preload 共同给出通道/成员计数）。Swift 注入 `bridge-shim.js`（WKUserScript、page world、documentStart；资源名 = `MainWindowController.swift` 的 `shimResourceName`）定义同形 API：
  - **挂出时机**：documentStart 定义内部管路（resolve/emit/rehydrate，带窗口随机令牌），**`dsh-chamber:info` 成功后**才暴露 `dshChamber`；info 未就绪/失败期 invoke 回 `ipc_not_ready`（1 次 + 10 次 50ms 重试），渲染端走既有 surface 缺失链自愈；全败分支与 preload 同形（surface 在、标量 null）。
  - Swift 在每份文档首次暴露 `dshChamber` 后派发 `dsh-chamber:bridge-exposed`。页面挂载时立即检查桥，收到事件时复查 `desktopSsh`，确实可用后开始注册表和通知订阅。未发现桥时，定时探测继续为浏览器和旧载体提供兼容路径。**Rejected alternatives**　缩短轮询间隔仍会留下等待窗口，并增加无桥页面的定时唤醒。 [页面探测](../../../packages/renderer/src/app-hooks/use-ssh-bridge-probe.ts)
  - 方法面：按 manifest 生成 `dshChamber.<ns>.<method>(args)` → postMessage({id, method, payload})，以 id 关联 Promise（info 的 10×50ms 重试照搬——仅 reject 时重试）。事件面按 bridge manifest 映射到 shim 订阅表，Swift `evaluateJavaScript("__dshChamberEmit(event,payload)")` 派发（通道名/载荷以 IPC_CHANNELS/05 §7.4 为权威）。防护：Object.defineProperty 非可配置挂载防页面覆盖。
- Swift `WKScriptMessageHandler` 护栏：① 主 frame；② **壳文档判定**（origin === 当前控制面 origin **且** pathname == "/" 且无 query，与 Electron `isTrustedRendererUrl` 对齐，port 只在 ready 帧后放开）；③ 信封结构/尺寸上限（≤4 MiB），方法须在 manifest 白名单内；④ WKUIDelegate 建窗返回 nil，导航由 `decidePolicyFor` 围栏和 NSWorkspace 外链处理。每个通道由其处理器校验载荷和所有权。仅 Swift 的原生能力见 §5.8–§5.10。

#### 4.4.2 B 桥（Swift ↔ sidecar，本机受信通道）

- 传输：sidecar stdin/stdout 行式 JSON-RPC（NDJSON）；stderr 独立为日志。sidecar-entry 入口必须把存量 console.* 重定向到 stderr（§3.1）。
- 信封：`{id, method, payload}` / `{id, ok, result|error}` / `{notify, payload}`（唯一推送面）/ `edge:*`（sidecar→Swift 的 HostEdge 请求，Swift 执行后回响应）；id 单调。`event` 族随 `onEvent` 订阅面一并退役（桩已迁 notify；`FrameCodec` 不再分类，旧桩 event 行落未知帧丢弃）。
- **保留入站方法**。Swift 通过 `HostInboundMethod` 调用 sidecar 的 [处理表](../../../packages/desktop/node-edges.ts)。`__host.quitFacts` 接收 `{quitRequested, recoveryAvailable, updatePending}`，返回关窗决定、受影响的任务类别和可选的安装确认标识。`__host.updateTasks` 处理安装检查和准备，仅供 Swift 调用。
- 退出纪律：清理后入站 invoke 一律回 `{error:'app is quitting', code:'app_quitting'}`（与 renderer-trust 的 `createTrustedIpc` 同码同语义）；清理自身 4.5s 硬顶（`QUIT_CLEANUP_TIMEOUT_MS=5_000` − 500，早于宿主 5s SIGKILL grace 留 500ms 余量；`shell-core.ts#QUIT_CLEANUP_TIMEOUT_MS` / `sidecar-entry.ts` 的同一硬顶 `QUIT_CLEANUP_DEADLINE_MS`）。
- 护栏：Swift 只接受自己 spawn 的进程 fd；帧长上限与超时；非协议帧 fail-loud。事件推送经 B 桥到 Swift → A 桥 emit，事件名清单 = manifest。
- **出站写与期限**：Swift 的 invoke 和 edge 应答共用每个 sidecar 会话独立的串行写器；排队上限为 64 帧 / 16 MiB（另有正在写的单帧 ≤4 MiB）。edge 应答越过尚未写出的普通请求，满队列时可淘汰排队请求并将其明确结算为写失败。invoke 在登记 pending 时启动全程期限（缺省 60s，页面普通 45s、长交互 720s），涵盖排队、管道背压、sidecar 执行与响应读取；过期排队帧在真正写入前丢弃。单次物理写超过 20s 时重建 sidecar；stop / 自然退出立即作废旧写器，重启使用新写器。写抛错可能留下半帧，因此同样作废整条出站传输并终止本代 sidecar，由 Supervisor 建立新协议会话。已经进入内核的写不能撤回，超时后的远端副作用须靠宿主事实对账；sidecar 对未收到 edge 应答另设普通 30s / 交互 660s 期限。

[宿主 UI 调用](../../../macos/Sources/DSHChamber/SwiftEdgeHostLegs.swift)通过主队列异步回执。默认桥的管道读取线程可以继续处理其他消息。徽标、聚焦等普通 UI 调用保留 1 秒期限，消息对话框保留 600 秒。过期后尚未开始的动作被跳过，已经开始的动作无法撤销，迟到的结果不能再次回执。通知投递与原生更新沿用各自的完成条件。默认桥把请求绑定到读入帧的 sidecar 代次，在执行主队列动作前、通知授权返回后和退出全屏准备安装时重新核对。请求完成即取消对应的期限计时器，迟到的通知投递成功会触发清理。只丢弃旧代回执仍会让排队中的旧请求改写新窗口的徽标。

[页面调用](../../../macos/Sources/DSHChamber/PageInvoke.swift)的普通成功结果在主线程和管道读取线程之外编码为脚本。主线程提交前重新核对目标文档。就绪登记保留与生命周期事件的入队顺序，原生短回复和错误仍在主线程组装。

- **期限回收**。每个未决 invoke 和每次实际写入各自持有一个一次性 `DispatchSourceTimer`（`BridgeDeadline.swift`）。登记与启动受同一把所属锁保护。取出续体时撤销请求计时器，实际写返回、抛错或写器失效时撤销写计时器。已开始执行的回调仍须在锁内核对请求 id 和登记代际，或核对写器状态和写序号。只有移除未决请求的路径能在锁外恢复续体。请求超时后若管道仍阻塞，写期限继续生效。

**Rejected alternatives（B 桥期限）**。每一帧都用 `asyncAfter` 延迟检查，会让已完成的调用在两个期限到达时再次调度并争用锁。让写入和请求共用一个计时器，会在请求超时时一并撤掉阻塞写的保护。

**Rejected alternatives（B 桥写出）**：继续在 invoke / stdout 回调线程持锁直接写 stdin，会让满管道绕过 invoke 期限并堵住 edge 应答；只把同步写包进全局串行队列，会让旧会话的阻塞写占住新会话；写失败后继续使用同一 NDJSON 管道，可能把新帧拼到半帧后面。每会话有界写器把这些风险分别收敛到请求期限、会话代际和协议重建。

#### 4.4.3 通道 manifest（防双份漂移）

- 单源：`IPC_CHANNELS`（ipc-events.ts）+ preload 的 invoke/on 字面量集。`ipc-surface-mirror.test.ts` 锁步通道名字符串集合 + 类型/字段镜像；`packages/desktop/scripts/emit-bridge-manifest.mjs` 解析 `packages/desktop/scripts/main-side-files.mjs` 的 `MAIN_SIDE_FILES` 所列 main 侧注册文件，产出提交物 `packages/desktop/bridge-manifest.json`（通道 + 方向 invoke|push + IPC_CHANNELS 键）→ 生成 `macos/Sources/DSHChamber/Generated/BridgeManifest.swift`（提交物）与 `Resources/chamber-bridge.stub.js`（提交物；不进 Swift target、不随 .app 打包，仅锁步样本，见 `Package.swift` 的 `exclude`）。**命名空间归属不由 manifest 承载**：preload/shim 暴露面是唯一单源，`bridge-shim-surface.test.ts` 逐命名空间断言 shim 方法集与 preload 一一对应。

### 4.5 通知点击与深链去重语义（design 19 §3.3 / 16 §4.2 的宿主移植）

- 通知 click：`pendingNotificationOpens` 有界 ACK 队列与去重/限速留 core；**click 回执路由的存活期 = dispose / 来源退役 / 有界淘汰**——显示成功不得注销（否则 Swift flavor 点击命中不到路由；`node-edges.ts` 的审计修复）。来源退役经 `sourceId` 扣掉路由（`showNativeNotification` 载荷携带 `sourceId`），Swift `NotificationDeliveryRegistry`（sourceId → identifier，FIFO 16）在 retire 时用 `removeDeliveredNotifications` 移除已投递横幅。非 silent 通知用具名音效（缺省 `Glass`；`UNUserNotificationCenter` 无法解析的名字由系统回落默认声——差异已登记，`SwiftEdgeHostLegs.swift`）。**对象登记/淘汰（BoundedActiveNotifications 持 Electron Notification 宿主对象）属 electron-edges**（core 不能持有宿主对象；UNUserNotificationCenter 的 delegate 由系统持有、Swift 无防 GC 坑也无 close 事件需登记）。HostEdges showNativeNotification 返回 click 回执绑定；**click 顺序** = NSApp.activate + 窗口 orderFront（含无窗重建，applicationShouldHandleReopen 同路）→ 回 B 桥 notification-clicked → core 队列 → 窗口就绪后 push。
- 深链：**macOS = open-url 事件 + argv 防御式扫描双路径**（归一化 intent key 去重）——Swift 侧 = `application(_:open:)`（冷启动先于 ready → Swift 暂存，ready 后按序转交）+ 二次启动 argv 深链（`AppDelegate` 的 secondaryDeepLink 私有通知，与二次启动显窗请求同路）→ B 桥 deep-link(url) → core enqueueDeepLink（归一化去重、VS Code intent、proof 队列不动；`dsh-chamber://open` 的 open intent 分支在 VS Code 解析之前只做一次 `focusMainWindow` 焦点唤醒，不导航页面）；Windows 的 second-instance argv 扫描仅 Windows Electron flavor 保留（Linux Electron 已移除）。

[主窗加载状态](../../../macos/Sources/DSHChamber/ShellDocumentLoad.swift)分别跟踪已提交页面和候选导航，按 WKNavigation 身份匹配回调。开始尝试导航即报告加载中、撤销在途文件操作。原页面仍能同步录制和待办状态。首次装载直接开始新一代，已有页面则在替代文档的可信首调或提交时开始，以先到者为准。此时才清理绑定并发送 `did-start-loading`，由 core 重置就绪、重排在途投递并撤销旧转发。提交前取消或失败时保留仍在场的页面和租约。旧页面若仍在加载，继续等它完成。所有加载结束时，`did-finish-load` 唤醒待投递队列。崩溃和真正关窗使旧登记立即失效。

主窗事实、生命周期、恢复信号和两个无载荷的就绪登记在调用时按序进入同一条有界写入队列，写管道和等待应答均不占主线程。通知和深链消费者先订阅再[登记就绪](../../../packages/renderer/src/delivery-readiness.ts)，sidecar 重启后各自重新登记，每次最多尝试 5 次，间隔 500 ms。旧进程的失败回执不能启动新重试。已在 Swift 等待主线程的点击和深链只投递给原文档，换代后的重排交给 core。

**被否方案（文档交接）**。预导航即撤销就绪会使取消后仍在显示的页面丢失投递资格。等所有资源加载完再重置，又会覆盖新页面已经完成的登记。分别创建异步任务发送窗口事实和就绪请求会让旧登记越过重置。

## 5. 原生边沿逐项设计（Electron → Swift 映射）

本节的 Swift 实现均在 `macos/Sources/DSHChamber/` 下（XCTest 在 `macos/Tests/DSHChamberTests/`），符号名以该树为单源；行号不写进设计（按符号 grep 现取）。本节的 E 编号（§5 原生边沿）与 W 编号（§8 parity 判定）是本设计自己的边沿/验收项编号，**不是渲染 P0 批的工作名**（批名单源见 [TODO.md](../../progress/TODO.md) §3）；渲染批的 D2/D4 等与本节 E/W 编号无关。

| 边沿 | 现行 Swift 契约（不变量/边界） |
|---|---|
| E1/E20 | `NSWindow`+`WKWebView`；`windowShouldClose` 按 14 D1 hide 而非关、mac Dock 为恢复入口；close-behavior='quit' 走完整确认链，绝不无窗常驻；重建只允许单窗 |
| E7 | keep-awake 设置开启且窗口可见时持有断言。启动时读取 `keepAwake`，缺省关，损坏落日志并关。应用菜单另有可取消的 30 分钟临时后台断言（Windows caption Application 菜单同项）。 [行为契约](../runtime/14-sleep-background.md#d5-keep-awakev1-设置项默认关) |
| E19 | 文档交接（§4.5）及 WebContent 进程终止恢复+ 500ms 有界重载（60s ≤3 次 + NSAlert）；unresponsive 腿 v1 不可移植 → `RendererHangWatchdog` 心跳探针；前端 boot 逃生归页面（05 §4.3）；**自动重载 = EXTRA+**（上游当前 pin 无对应符号；本壳语义 = §3.3 启动序列的 WebView 恢复腿） |
| E21 | 宿主可见性事实（`dsh-chamber:shell-visibility {visible, occluded, active}`；`active = NSApp.isActive` 为 additive 字段）= 页面唯一事实通道（14 §D1）；相位门（可见且未遮挡）与注意力门（相位 ∧ active）分用，`focused` 事实按 `isKeyWindow && foregroundAllowed && NSApp.isActive` 派生、应用失活另有 `didResignActive` 显式推 `false` 兜底（§4.1）。 |
| E3/E4/E16 | Edit 菜单保 Cmd+C/V/全选（上游菜单基准 = registry native-chrome evidence，见 §4.1）；网页 Notification 无预拒绝 API（双路径风险待实测）；剪贴板写自动放行、读走 NSPasteboard 用户授权 |
| E2/E5/E6/E8–E15/E17/E18 | Tray/Dock 角标/唤醒补发/NSOpenPanel/NSAlert/外链/SMAppService/safeStorage（不移植，诚实 0600 明文）/crashReporter（不移植）等映射；逐项细节单源 = `macos/Sources/DSHChamber/` 源码，Electron Windows 映射见 [design 23](./23-windows-support.md) |

**Rejected alternatives（E2 的托盘图标产出方式）**：① 继续把共享的 `NSApp.applicationIconImage` 改 size 再交给按钮——除首次布局竞态外还有全局副作用（Sparkle/关于面板等消费者会看到被改成 18pt 的共享图），否；② 专用菜单栏资产（36px PNG / asset catalog）——观感更常规，但要连带改 `Package.swift` 的逐条 `.process` 资源、`build-swift-app.mjs` 的 icns 装配链与本表 E2 行 / T-15 的「图标=应用图标」语义，属独立变更，不夹带；③ `isTemplate` 模板图——把彩色应用图标变单色剪影，改外观契约，否；④ `NSImage(size:flipped:drawingHandler:)`——代码更短，但 rep 是 0px 延迟 rep，「绘制域 = rep.size」这条唯一真会回归的断言无法表达，否；⑤ 只留单个 rep——非 Retina 外接屏走降采样发虚，收益极小，否。结论 = 自持 18pt 位图副本（`StatusItemIcon`），几何与时序无关。

### 5.1 刷新率（ProMotion 120Hz，裁决）

**问题**：原生壳在 120Hz ProMotion 机器上默认跑 60fps（WKWebView 的 `PreferPageRenderingUpdatesNear60FPSEnabled` 默认开），低电量模式再降一档（120Hz 屏 ≈60fps）；同机 Electron/Chromium 为 120fps。

- **决议**：**关闭该偏好**——`WKPreferences` 只有私有 SPI（`WKPreferencesPrivate.h` 的 `_features` / `_setEnabled:forFeature:`，`_features` 需 macOS 13.3+），Swift 无直调面 ⇒ 新增独立 C target `macos/Sources/DSHChamberWebKitSupport`（唯一职责 = 关偏好；公共 C 面只一个函数，零状态、零第三方依赖）。**必须在构造 `FirstMouseWebView(frame:configuration:)` 之前调用**（创建后再改不生效；稳态前提 = 未换屏、未发生节流原因变化、未重启 WebProcess）：偏好变更会下发 WebProcess，但偏好变更路径不重设刷新节奏——节奏只在 `RenderingUpdateScheduler::adjustRenderingUpdateFrequency()` 的既有触发点（页面创建、换屏、节流原因变化）更新，`Page::settingsDidChange()` 不做。装配点 = `MainWindowController.setupWindow()`；折算与日志在 `RefreshRatePolicy`（纯逻辑，可单测）。
- **低电量模式 ×2 不覆盖（accepted）**：该状态由 WebContent 进程内 `WebCore::LowPowerModeNotifier` 直读系统状态；WebKit 内确有强制「关」的钩子（`Page::setLowPowerModeEnabledOverrideForTesting(false)` + `m_throttlingReasonsOverridenForTesting`），但只经 `Internals`（`window.internals`）暴露给布局测试，WKWebView/UI 进程无可达面 ⇒ 结论是「无应用级开关」，不是「不存在能强制关的钩子」。关闭偏好后低电量模式页面更新上限 = 显示器刷新率 ÷ 2（120Hz 屏 = 60fps；偏好仍开时是 nearest(nominal) ÷ 2 = 30fps）；要满 120fps 只能退出低电量模式（系统设置 > 电池），壳只如实写日志。系统级限制按 accepted 登记差异，不追求注入 bundle 覆盖原型。
- **`DSH_CHAMBER_SHELL_DEBUG` 帧率观测**：`DSH_CHAMBER_SHELL_DEBUG=1` 注入 rAF 计数（每 2s 一行 `[shell-fps]`，走既有 shellConsole 回传）；缺省/打包态不注入（S14/T-11 调试面纪律不变）。
- **启动日志（唯一对照口径）**：`[shell] 刷新率：显示器刷新率 120fps（当前模式）；prefer-60fps 偏好=已关闭(跟随显示器刷新率)；低电量模式=开 → 页面更新上限约 60fps（…）`——由 `RefreshRatePolicy.startupLogLine` 产出。刷新率取窗口所在屏的当前模式（`CGDisplayCopyDisplayMode`；取不到回落面板上限 `NSScreen.maximumFramesPerSecond` 并标「面板上限」）；建窗后立即记一次，并在换屏/屏幕参数变化（同屏改刷新率）/低电量模式切换时按值去重补记。仅在此前缺失所在屏读数时，取得 key 才补采（`MainWindowController.logRefreshRateIfChanged`）。`RefreshRatePolicyTests` 钉住 60/120/30 三个实测点、上游整数除法折算、接线时序（apply 先于 `WKWebView` 构造）与 SPI 不可用时的诚实降级（unknown 按 WebKit 默认折算，绝不虚报 120）；同屏改刷新率时 WebKit 是否重读 nominal 未证实，验收以 `[shell-fps]` 实测为准。

**隐藏/电池降频（不采纳；渲染 P0 批工作名 D4，非本设计编号）**：现有 C target 只有单向「关偏好」函数（`DSHChamberWebKitSupport.h`），且建页后改偏好实测不生效（上文「创建后再改不生效」）⇒ 隐藏/遮挡/低电量时把偏好置回 near-60 只能建页时定型或重建视图；扩 C target 双向函数并重建视图的成本/收益未证，**不采纳**——隐藏期由 D2 相位门 + keep-awake 条件降载，真机若仍见 GPU/合成开销再按 §5.1 测量协议重开。

**页面调度采样**。出货页每 250 ms 取一次事件循环样本。有界存活性观测期间才共享帧采样，文档隐藏或 Swift 窗口离屏、完全遮挡时停表。Inspector 可用 `__dshChamberPageTickMode` 对照 `on-demand`（默认）、`sampled-raf`、`raf`、`timer` 与 `off`。以 `__dshChamberPageTickIntervalMs` 调整定时采样间隔，支持 16–5000 ms。Swift 的独立卡死看门狗只在窗口可见、未遮挡且应用激活时运行。宿主每秒检查期限，每 5 秒至多探测一次，每次探测在页面最多安排一帧。取舍见 [后台与恢复 §D1](../runtime/14-sleep-background.md)。

系统隐藏应用时，AppKit 在失去 key 的通知中仍可能通过 `NSApp.keyWindow` 返回原主窗，WebKit 因此能在文档已经隐藏后继续更新编辑光标。[Swift 壳](../../../macos/Sources/DSHChamber/ShellApplicationHide.swift) 在 `willHide` 先移出可见的主窗，条件是它持有 key，或 AppKit 暂无 key 且仍认它为 main window。WKWebView 的第一响应者和页面选区继续有效。`didUnhide` 复原本次移出的同一窗口，已有其他 key window 时在其下恢复。显式关窗取消恢复。最小化由 AppKit 处理。

**Rejected alternatives（隐藏时的编辑光标）**。切走 WKWebView 的第一响应者会让紧接复显的首键插错位置。调用应用失活无法保证 WebKit 收敛到隐窗的焦点状态。补发 WebKit 的视图可见性回调只更新可见性，实测仍有光标唤醒。 [WebKit 的窗口活跃判定](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/UIProcess/mac/PageClientImplMac.mm#L172-L176)

[状态队列](../../../macos/Sources/DSHChamber/HiddenPageStatePushes.swift)在后台串行整理运行时和更新状态。主窗隐藏、完全遮挡或文档未就绪时，每个通道只留一份普通快照，不为它们派发主线程任务。仅失去应用焦点时可见窗口继续接收状态。失败、恢复信号与未知更新状态保持实时交付，覆盖同通道较旧的快照。如果在检查、下载或安装期间转入错误，[sidecar 更新控制器](../../../packages/desktop/update-headless.ts)在错误快照附上 `failedOperation`。[Swift 桥](../../../macos/Sources/DSHChamber/Resources/bridge-shim.js)可据此显示失败操作，字段缺失或无效时使用最近观察到的操作。窗口相位与[前台计时](../runtime/14-sleep-background.md)共用事实来源。

已完成加载的同源文档与就绪的 sidecar 同时在场时，恢复先提交可见性，再补送最新快照。[状态交付](../../../macos/Sources/DSHChamber/PagePushDelivery.swift)将运行时、更新与 SSH 状态按序编码。每批最多 32 条，脚本达到 64 KiB 后结束当前批，单条载荷保持完整。主线程复核可见性代次后提交，收到 WebKit 完成回调才提交下一批。回调失败也释放名额，不重放可能已执行的监听器。中途隐藏时合并未提交的普通快照，保留失败信号与每次 SSH 变化。页面长时间无回调时，必须保序的消息仍会在原生端积累。

来源清单变更、通知点击和深链按接收顺序直接进主队列。来源退役先释放关联的原生浏览器，再让页面撤销旧清单的有效性，后续点击才能等待新清单。文档换代、WebContent 终止、关窗及 sidecar 更换清理旧状态队列并撤销旧文档的点击和深链。旧回执无法释放新批次，原生来源退役不随文档失效。

[设置](../../../packages/dsh-chamber-client-ui-settings-bridge/src/client/settings-store.ts)和[运行时](../../../packages/dsh-chamber-client-core/src/runtime-management.ts)在 sidecar 重新就绪时作废旧查询，有订阅者才补查。设置丢弃未确认的本地覆盖，不自动重放保存。运行时重新确认前不放行本地启动。普通切换应用不触发换代。设置首次恢复结束后，只有存在订阅者才继续安排失败重试。宿主串行保存设置，成功回执清除截至该次写入的本地覆盖，保留其后提交的修改。失败只撤销该次写入。设置入口只订阅指示状态，详情页仍接收下载进度。让每个已挂载的入口都订阅逐次进度，会把一次下载的重绘扩散到其他来源。

[更新状态](../../../packages/dsh-chamber-client-ui-settings-bridge/src/client/update-store.ts)按操作区分下载与安装回执。sidecar 重启后废弃旧查询和快照，有订阅者才立即重读，已到达的推送优先。重启本身或普通的已下载快照都不能解除安装保护。明确的失败推送或换代后权威查询中的失败可恢复重试，迟到的操作回执不能解除新操作的保护。

普通[壳日志](../../../macos/Sources/DSHChamber/ShellLog.swift)在提交时取时间，分别向文件和标准输出顺序写入。每个出口最多保留一批在写、一批等待，每批上限 256 行或 256 KiB。超出时该出口记录首个丢弃时间与丢弃行数。正常退出为两个出口合计预留最多 100 ms，强制退出可能缺少尾部记录。崩溃标记仍使用独立的信号安全路径。

**被否方案（后台恢复）**。只在主队列分批而不等 WebKit 回调，仍会把积压转交给 WebKit。让管道读取线程等待 UI 操作，会连带阻塞无关请求。暂停整条桥会延后通知和深链。只保留最后一条更新会丢失解除待处理动作所需的失败信号。让标准输出和文件共用单个写入队列，在管道堵塞时也会阻止诊断文件落盘。

**Rejected alternatives（本决策）**：① 接受 60fps、不做——同机 Electron/Chromium 是 120fps，双 flavor 刷新率不同且原生侧更差，无产品理由保留；关闭偏好只是一个 SPI 调用的成本。② 等 WebKit 公开开关——无时间表，期间 60fps 上限持续（S-48）；落地已按「SPI 缺失即 Unknown 降级」设计，换公开 API 只需替换 `apply(to:)` 一处。③ 页面内规避（CSS 合成/自绘）——节流点在引擎调度器，页面拿不到旁路；流式文本必须走渲染更新。④ 按显示器能力门控（仅 `NSScreen.maximumFramesPerSecond > 60` 时关偏好）——页面创建后再改偏好不生效，换屏后无法重配；60Hz 屏 `nominal = 60`、`framesPerSecondNearestFullSpeed(60) = 60` 本不额外限制；建窗前 `NSScreen.main` 未必是最终屏。⑤ 覆盖低电量模式（injected bundle / UI 进程转发 / dyld interpose）——注入面（`_WKProcessPoolConfiguration.injectedBundleURL`，所属类自 macOS 12 deprecated）存在但未实测，覆盖需自建 bundle 并链接 WebCore 测试钩子，代价远超收益；UI 进程不转发。⑥ 换渲染引擎（Chromium/CEF）——唯一能在低电量模式拿满 120fps 的路径，但超出路线 A 定义，发布/签名代价巨大；电池场景替代品是 Electron flavor（Windows 腿见 [design 23](./23-windows-support.md)）。

### 5.1.1 调试模式（发布态可开检查器）

**问题**：WKWebView 无 CDP；原生检查器由 `WKWebView.isInspectable`（macOS 13.3+ 公开 API，可运行期改）经 Safari「开发」菜单暴露。`#if DEBUG` 构建把该值置真，发布包对用户不可达——本机调试（页面内测量、GUI 走查、真机取证）因此只能换 DEBUG 构建，而两种构建共用同一 userData 目录锁、不能并跑。

**决议**：release 默认仍关，新增**运行期、持久化、显式**的用户开关。

- **落点**：设置 → 通用 → 「更新」组内；标签「调试模式」，默认关。
- **设置键**：`chamber-settings.json` 的嵌套块 `debug: { enabled: boolean }`（与 `notifications`/`sessionTodo` 同形：partial patch 深合并、未知嵌套键 loud 拒绝、损坏块整文件不采信）。缺省 = 关：读不懂的块绝不用来打开调试面。
- **宿主腿**：新 edge `setDebugMode`。Swift 腿施加 `webView.isInspectable` 后**回读实测值** `{inspectable, apiAvailable, reason?}`——回读优先于推断，腿失败/无窗 = `inspectable:false` + 原因，绝不把「用户想开」上报成「已开」。Windows Electron 腿以 detached DevTools 等价：`openDevTools({mode:'detach'})` / `closeDevTools()`，等待 `devtools-opened` / `devtools-closed` 事件（3s 有界）并回读 `webContents.isDevToolsOpened()` 作为实测值；无窗口/超时/异常返回 `inspectable:false` + `electron-debug-mode-unavailable:<reason>`。Windows Electron 模块加载期预读 locale-cache（八种受支持的规范语言标识），`app.whenReady` 仅在预读失败时重试一次并回退 `app.getLocale()`，随后、创建主窗前调用 `refreshApplicationMenu()` 安装 win32 隐藏 `toggleDevTools` role + F12（跟随上游 `windowsDevToolsShortcuts`；不再整体抑制、不建可见 File/Edit/View/Window 原生菜单）；caption Application/Edit 菜单由页面自绘（Application 含 Toggle DevTools 等；Settings 发官方 menu command）；调试入口 = Toggle DevTools/F12 + 设置 → 调试模式开关（design 23 §2/F13；CLI command management 未实现）。平台能力 `supported.debugInspectable` 对 macOS Swift 与 win32 Electron 均为 true（`chamber-settings.ts` 的 `computeSupported`）。
- **状态可见性**：设置行状态 = settings 投影里的 `debugRuntime`（缺省 = 本次进程尚未应用过 →「未知」，绝不按 `enabled` 回声）；宿主侧每次施加（切换或启动重放）记录请求值与实测值。平台检查器提示按平台文案：macOS Swift 为 Safari「开发 → 本机 → dsh-chamber」，Electron 为独立 DevTools 窗口（`debugInspectionSurface` 按 `platform` 取 `devtools` 或 `web-inspector`）；程序化查询「是否已被附着」无公开 API，Swift 的 Safari 侧只能人工看，Electron 以 `isDevToolsOpened()` 回读为准。
- **启动重放**：两 flavor 启动时按持久值经**同一条腿**应用（看门人只此一处）。Swift 回读经 `__host.debugModeApplied` 报给 sidecar；Electron main 在启动期调用 `applyDebugMode` 并经 `applyDebugRuntime` 推给设置面，使用户打开设置页前投影已带事实。
- **投递时机 = ready 门（Swift 腿）**：该上报只在 sidecar ready 帧之后发出（sidecar 侧 `installIpcHandlers` 先于 ready，装配前到达的入站会被 loud 拒绝），且**每次 ready 都重报**（含 sidecar 崩溃重启后的新 ready）：`debugRuntime` 是 sidecar 进程内的内存投影，而检查器状态活在 Swift 进程里——只报启动那一刻会让重启后的投影把「其实还开着」低报成「尚未应用」。重报读的是当下事实（`MainWindowController.currentInspectable()` + 设置文件里的持久意图），不是启动快照。Electron 腿无 sidecar ready 门：启动期按 `chamber-settings.json` 的 `debug.enabled` 应用并推送回读。
- **信任边界**：开启 = 本机任意程序可读页面内容并可注入 JS；默认关、只对本机、不涉网关/隧道/远程实例，文案在开关旁明写。
- **设置面副作用**：开启后「通用」页末尾出现只读的「性能与内存」组（常驻来源表 / 内存读数 / 手动释放；契约与挂载门见 [15](../client/15-chamber-settings-page.md) §D5），关闭即卸载。

**Rejected alternatives**：① 维持 `#if DEBUG` 单一入口——正是发布包无检查器的痛点；② 单独分发 debug 构建——第二份签名/公证产物 + 用户手上永远不是 release，验证价值反降；③ 环境变量开关（`DSH_CHAMBER_SHELL_DEBUG` 一类）——打包态被硬剥离（T-11 纪律），且对 GUI 用户不可达，GUI 设置是唯一不破坏该纪律的用户面；④ 默认开、允许关——发布包默认降低信任边界，不可接受；⑤ 自建调试端口 / CDP 兼容面——WKWebView 无 CDP 实现，自造协议等于新增监听端口与长期维护面，而 `isInspectable` 直接复用 Safari 官方检查器（零新端口）。

### 5.2 视口越界（根级弹性回弹）与壳侧策略

macOS WebKit 在**视口层**实现弹性越界：指针停在不可滚动 chrome（顶栏、侧栏头部）上滚动，或滚动器到端点后继续滚时，越界量落在视口，**整页（含 position: fixed 层）被平移再弹回**。按 CSS Overscroll Behavior 规范，视口越界效果由根元素的 `overscroll-behavior` 决定，故壳在 configuration 段以 WKUserScript（documentStart、仅主 frame）注入根规则 `html, body { overscroll-behavior: none !important; }`（`ShellOverscrollPolicy.swift`，装配点 `MainWindowController.swift#setupWindow` 的 `ShellOverscrollPolicy.install(config:)`）：

- **只落文档根**：不改任何滚动容器的滚动范围，也不改文档内链式滚动（`none` 管的是视口越界效果与向视口外链接）；页面结构、上游代码零改动。
- **`!important` + 样式元素标记**（`data-dsh-shell-overscroll`）：`!important` 压过页面普通声明；**层叠边界**——页面若在根上再声明同属性 `!important`（同特异性、文档序靠后）或根元素内联 `!important` 仍可翻转。当前上游无根级声明（`packages/dsh-client-web` 全目录 `overscroll` 命中 0；其余命中是滚动容器的 `contain`，无一定在文档根），故为理论边界；author 源内也挡不住页面 JS。将来上游若在根声明，升级手段 = documentEnd 再追加一次（文档序靠后）或对 documentElement 设内联 `important`；打包态可用 `getComputedStyle(document.documentElement).overscrollBehavior` 自检。
- **时机与作用域**：documentStart、仅主 frame（子 frame 保持自身行为）；崩溃/卡死恢复只 reload，注入随每次导航生效。本机实测 documentStart 时序 = readyState=loading、documentElement 已存在、head 尚不存在；落点始终优先 documentElement（保住「页面重写 head 也删不掉」的免疫），两者都取不到时才走一次 DOMContentLoaded。
- **证据**：契约有单测（`macos/Tests/DSHChamberTests/ShellOverscrollPolicyTests.swift` 锁 CSS 串、documentStart/仅主 frame 注入与「不得逐容器 contain」反例）；行为效果实机目检：滚到端点或指针停在不可滚动 chrome 上滚动，整页不得平移。
- **范围**：只关视口越界与链式越界；内层滚动器局部回弹不在范围内。
- **CSP 依赖（指令级守卫）**：注入的 `<style>` 依赖控制面 CSP 的 `style-src 'self' 'unsafe-inline'`（`packages/control-plane/src/browser-response-headers.ts` 的响应头组装处：注释 + 指令同段）。页面当前没有 meta CSP；即便将来加入 meta `style-src 'self'`，documentStart 注入也早于其解析（本地 fixture 实测），唯一真实耦合是响应头 CSP。对抗验证（本地 HTTP fixture + 真实 WKWebView）实测三种同样静默失效的改法：① 删掉 `'unsafe-inline'`；② 同一 `style-src` 再加 `'nonce-…'`/`'sha256-…'`（CSP3：出现 nonce/hash 即忽略 unsafe-inline）；③ 新增 `style-src-elem`（覆盖 style-src 对 `<style>` 的管辖）——都让 computed 回 `auto`、回弹复现。守卫：`packages/control-plane/test/proxy/static-serving.test.ts` 按指令解析响应头（同一 policy 内重复指令首次生效；逗号分隔的每个 policy 都生效），要求每一条生效的 `style-src` 保留 `'unsafe-inline'`、不带 nonce/hash、不出现 `style-src-elem`/`style-src-attr`；校验边界：子串正则会绕过 `style-src 'self' 'unsafe-inline', style-src 'none'` 这类多 policy 写法。改 CSP 必须同时复核本策略与 S-50。
- **双 flavor 差异**：Electron 未同步，登记见 deviations S-50。

**Rejected alternatives（本策略）**：逐个滚动容器加 `overscroll-behavior: contain`（含按上游类名选择）——管不到「指针停在非滚动 chrome 上」，且要按上游结构改上游滚动语义，拒；改 `packages/dsh-client-web/src/base.css` 等上游 shell 副本——给上游打补丁 + 重建前端产物，本方案零页面改动，拒；私有 SPI `_setRubberBandingEnabled:`——非公开接口，发行风险与逐系统复核成本高于一条标准 CSS，拒；JS `wheel` 事件拦截——逐事件逻辑，WebKit 对合成/惯性相位事件的可取消性不由页面保证，最易回归，拒；把固定 chrome 移出 WKWebView（原生分层自绘）——不阻止内容区位移，且要重做命中测试/主题投影，代价与收益不成比例，拒。

### 5.3 原生席位：语言与外观跟随

**控件与事实源**：语言与主题的**唯一权威是页面 document 事实**（控件 = 页面设置面，壳不是事实源）；语言 = `documentElement.lang`（按语言主标签匹配，未知语言回退英语，空值保留上次事实），主题 = `body[data-ds-dark-theme]` 存在或 html 内联 `color-scheme` 以 dark 开头（`ShellPageLanguage`、`ShellPageFacts`）。壳**只读、不回写页面**；无事实（首次安装/从未记录）时保持系统默认。

**载波（脚本 + 独立 handler + 对账 + last-known）**：

- **脚本** `ShellPageFactsScript`（WKUserScript、documentStart、仅主 frame、page world）观察 html[lang]、html 内联 style（color-scheme）、body[data-ds-dark-theme]、meta[theme-color]（仅变化触发面，不参与 dark 判定）；观察面只挂在 `documentElement`（属性 + 直接子节点）与 `head`/`body` 本身（childList / 属性），**绝不订阅整棵子树**——childList 全树会让页面每一次节点增删（流式 token、虚拟列表换行）都生成 MutationRecord 并回调本壳，而事实只需要上述四处；body/head 晚于 documentElement 出现或被整段替换时在每次回调里补挂（幂等）。同文档一次性安装 + (lang,dark) 快照去重，全部 try/catch（异常退化为不上报）；只留一次性安装标记 `__dshChamberFactsState__`，不改 DOM、不读页面变量、绝不回写；装配点 `MainWindowController.swift#setupWindow`。
- **独立 handler**：消息名 `ShellPageFactsScript.messageName`（dshChamberFacts），由 `ShellScriptMessageHandlers.swift#ShellPageFactsMessageHandler` 消费——**不**进 A 桥白名单/就绪门（事实须在 sidecar ready 前可用）；护栏 = 名称 + 主 frame（`accepts`）+ 同源 `MainWindowController.swift#isSameOriginDocument`（委托 `TrustGuard.swift#isTrustedOrigin`：仅 scheme/host/port 全等，不限定 pathname="/"、不限定无 query）。严格壳文档判定 `TrustGuard.swift#isTrustedDocument` 只留给 A 桥（首载归一化 `AppDelegate.swift#applicationDidFinishLaunching` 与 A 桥消息门）：本通道只带 lang/dark 两个非敏感事实，且 SPA 路由 pushState/replaceState 会让 frameInfo.request.url 变化、严格门会把同一文档判成不可信 ⇒ 事实通道静默断链到下次 didFinish 才对账恢复。主 frame + 同源 + 导航护栏足以挡住失败页/about:blank 与异源文档。
- **对账**：`MainWindowController.swift#reconcilePageFacts` 在 didFinish 以 `snapshotSource()` 再读（同 dark 判定），覆盖首次上报窗口；回调先过 `acceptsReconcile`（与观察器路径共用 `isSameOriginDocument`）才 ingest，失败页/about:blank 静默丢弃；loud 只针对 `evaluateJavaScript` 错误（不致命，观察器路径仍在）。
- **last-known**：`ShellPageFactsStore` 合并上报并持久化（lang 空/dark 缺失 = 保留旧值；不变即幂等；revision = max(夹紧后的上报值, 旧值 + 1) 且夹在 [0, `maxRevision`=1_000_000]——上报值由页面 postMessage 提供，可构造 `Int.max`，未夹紧时「旧值 + 1」即整型溢出陷阱，落盘载入同样夹紧），键 `native-shell.page-facts`；启动早期只读入口 = `MainWindowController.swift#lastKnownPageFacts`。

**本地化资源与装配**：壳内建文案走 `NativeText.swift#NativeTextKey`（键表）与 `NativeText.swift#NativeText`（取值链优先语言覆盖包 → Bundle.main → SwiftPM 资源包 → rawValue；缺资源显示键名、不谎报翻译）。八套 `Localizable.strings` 和麦克风用途说明在 `macos/Sources/DSHChamber/Resources/{en,zh-Hans,ja,es,fr,de,ru,pt}.lproj/`，经 `macos/Package.swift#=literal:defaultLocalization: "en"` 与各语言的 `.process("…lproj")` 进资源包；装配腿 `macos/scripts/build-swift-app.mjs#LOCALIZATIONS` 的三处同源 = 该常量、Info.plist.template 的 `CFBundleLocalizations`（dry-run 逐字比对）、Package.swift 各 `.process` 的产物（装配期验证所有 `.lproj` 的必要文件及其内容）；装配腿把 `.lproj` 平移到 `<App>.app/Contents/Resources`（Bundle.main 与系统框架的 preferredLocalizations 只看这一层，资源包内那份只服务 Bundle.module）；`assertLocalizationsPresent` 缺席即 fail，`plistLocalizations` 让 dry-run 声明面与资源面同源。壳内标识符以 `ShellPageLanguage` 的 `localizationIdentifier` 为唯一入口（zh 用 Apple 拼写 `zh-Hans`）；该集合由 `ShellIdentityTests.swift#testLocalizationIdentifiersLockstepAcrossBuildInputs` 机械锁步（读源码比对上述三处 + `LOCALIZATIONS`，少/多/拼写变体即红）；`NativeTextLanguageOverrideTests` 只作「两个方向都能解析到随包 .lproj」的隐式兜底。`CFBundleLocalizations` 是进程偏好集合的声明面（不是翻译清单）：它决定 preferredLocalizations 允许的本地化全集；盘上 .lproj 也参与 Foundation 解析，两者叠加会让 localizations 出现重复项（无功能影响），真正文案来自随包 .lproj。

**应用点与生效时机**（入口：启动期 `AppDelegate.swift#applicationWillFinishLaunching`（last-known，早于 didFinishLaunching 的主菜单构造）与事实变化 `AppDelegate.swift#pageFactsDidChange`）：

- **自建文案即时**：页面语言变化 → `NativeText.swift#setLanguageOverride` 先换运行期语言覆盖（显式加载目标语言 .lproj；CFBundle 的 preferredLocalizations 是进程启动期解析并缓存的，只写 `AppleLanguages` 不会让运行期取串换语言——这是「重建菜单」真正换文案的前提），再由 `AppDelegate.swift#installMainMenu` 重建主菜单（接线一律按 tag：appSectionTag…helpSectionTag/servicesItemTag，绝不按本地化后的标题查找）；状态菜单由 `SessionTodoStatusMenu.swift#menuNeedsUpdate` 在打开时按当前语言构建；对话框/失败页在下一次取串时跟随。
- **进程级 = 下次启动生效**：框架与 Sparkle 标准窗的本地化在进程启动时按 bundle 偏好集合解析、运行期不可变；`AppDelegate.swift#applyLanguage` 把页面语言写进本 app 域的 `AppleLanguages`，仅当页面语言族与系统语言族不同才写，且所有权以本壳写入的确切值为准（记录键 `native-shell.appleLanguagesWritten`）：app 域已有值且 ≠ 记录 ⇒ 视为用户/系统设置，不覆盖；回收仅当「当前值 == 记录」才删，值被外部改过就作废记录、绝不删值；旧布尔标记 `native-shell.appleLanguagesOwned` 只清理。系统设置「语言与地区 → 应用程序」写的是同一个 app 域键；已知边界：用户显式设置的语言恰等于上次写入值时无法区分（同键双写者固有歧义）。系统语言读取显式排除本 app 写过的覆盖（`AppDelegate.swift#systemLanguageIdentifiers`）。
- **右键菜单同属进程级**（语言随 `AppleLanguages`；平台默认项集不可定制）。

**两层语义**：壳自建文案跟随应用内设置（页面语言，切换即生效：菜单/托盘/对话框/失败页/面板）；系统与框架面默认跟随系统语言（Sparkle 标准窗与其提示、AppKit 内建按钮与 About 标签、WebKit 右键菜单、Services 子项与帮助搜索框）。系统首选语言与页面语言经主标签解析后不同时，写入 `AppleLanguages`，下次启动生效。两者一致时保持系统偏好，例如繁体中文系统配简体中文页面，框架仍用繁体。语言匹配已本机实测（`Bundle.preferredLocalizations`）：`["zh-Hans"]→zh_CN`、`["zh-Hans-CN"]→zh_CN`、`["en"]→en`、`["ja-JP"]→ja`、`["zh-Hant-TW"]→zh_TW`。

**外观**：默认 nil（跟系统；HIG 不鼓励 app 专属外观开关）；仅页面显式主题与系统主题不同才覆盖为 darkAqua/aqua（`ShellAppearancePolicy`，应用点 `AppDelegate.swift#applyAppearance`），页面回到「跟随系统」即重置 nil；系统深浅读 `AppleInterfaceStyle`，不读被覆盖后的 effectiveAppearance。**不采纳上游当前 pin 的 Host 主题起步读取**：上游桌面壳在启动期读 Host `ui-theme` 命名空间来定 welcome/壳外观（`apps/desktop/src/welcome-backend.ts` 的 Host theme preference，Electron-only 臂）；Swift 壳不读 Host 设置——**页面 document 事实是唯一权威**（本节开头），有意不采纳该臂。

**露底色的两段语义**：① 建窗即按 last-known 对账：`#setupWindow` 末尾调 `reconcileThemedBackground`（读 `ShellPageFactsStore.lastKnown` 幂等收敛），首帧不再是骨架常量；只有无事实时才用骨架常量 `#0f1115`——页面骨架与主题无关（`packages/renderer/index.html` 明示「不跟随 prefers-color-scheme」），跟骨架走才不会首帧反向闪色。② 透明露底经异常安全包装：WKWebView 缺省白底会首帧/重载白闪，故经包装置 `drawsBackground` = false；包装失败仅降级 WebKit 白底 + 日志，绝不崩（`responds(to:)` 探测实测恒 false，不再作门）。③ 事实到达后按主题换 `underPageBackgroundColor` 与窗口底色（`themedBackgroundColor`：light → 浅色内容底、dark/无事实 → 骨架常量；装材质后窗口底转 clear、露底色在 WebKit 真能透明时也转 clear，见 §5.6），缩放/全屏/重载的露底与页面一致。

**右键菜单不可定制的取舍**：WKWebView（macOS）公开面无右键菜单定制 API（`contextMenu*` 属 UIKit/SwiftUI 控件层；`#setupWindow` 无任何 menu/contextmenu 覆写）；AppKit `willOpenMenu:withEvent:`/`didCloseMenu:` 属视图自有 NSMenu，对网页内部菜单是否生效未验证；故保持平台默认项集，不改项、不禁用。语义命令（Cmd+C/V/全选等）由 `#installMainMenu` 的 Edit 主菜单承担；语言随进程、外观随 `NSApp.appearance`。退役判据 = Apple 放出 WKWebView 右键菜单 API（或 NSView 回调对网页菜单确实生效）时重评并回写本节与 [deviations.md](../../progress/deviations.md) S-11。

**Rejected alternatives**：在 `chamber-settings.json` 加全局 `language`/`theme` 键——页面语言/主题是按实例投影的，全局键与「页面 document 是唯一事实源」冲突（同窗口切换实例即失配），且会与布局 store 的文档级投影互写，拒；壳写回页面——制造第二个事实源，页面重载即被自身投影覆盖，且与 active view 的主题所有权打架，拒；语言只靠 `AppleLanguages`（不设运行期覆盖）——preferredLocalizations 进程启动期解析并缓存（实测写后同进程取串不变），等于「语言下次启动才跟随」，故自建文案另加显式 .lproj 覆盖，框架/Sparkle/右键菜单保持进程级，拒前者单用；框架面一律强制应用内语言（跨族也写覆盖）——会把日/韩/法/德系统的 Sparkle 与 AppKit 内建串强制成英文，也会给「页面是 ja/ko」的情形制造错误覆盖，拒；首帧就按系统外观解析动态露底色——页面骨架恒 `#0f1115` 且与主题无关，浅色系统上会在深色骨架前反向闪色，拒「一次解析」；暴露 app 专属外观开关（含 `NSApp.appearance` 常驻值）——HIG 不鼓励，且让「页面说了算」变成「壳说了算」，拒；覆写 WKWebView 右键菜单项集——无公开 API，任何实现都是私有 SPI 或重做上下文菜单，发行风险与逐系统复核成本不成比例，拒（退役判据见上）。

**已知边界**：`ShellPageLanguage.resolve` 把 `zh-*`（含 zh-Hant）折叠为 zh ⇒ zh-Hant 页面/系统下壳自建文案按简体渲染（与页面 frame 自身的折叠规则一致：`packages/renderer/src/locales.ts` 的 zh 字典即简体），未覆盖的系统框架/Sparkle 则按系统 zh-Hant 显示；简繁混排是否可接受需实机判断，若要收口须先决定是否随包 zh-Hant。

**Windows Electron 对偶**：模块加载期预读 `<userData>/desktop/locale-cache`（八种受支持的规范语言标识，0600；缺/非法/不可读回落系统 `app.getLocale()`，不抛）；`whenReady` 仅在预读失败时重试一次并回填 `app.getLocale()`，已有运行期写回时不覆盖；恢复框/托盘/启动失败/About 统一 `currentShellCopy`；页面 `localeChanged` 写缓存（写失败仅警告）并按语言变化重建托盘（design 23 §2）。

### 5.4 原生崩溃最小诊断（替代 Crashpad）

- 落点：`<userData>/logs/shell-crash.log` 一行一条（UTC/kind/信号名/bundle 短版本/pid/`source`/`phase`）+ `shell-crash.marker`；`phase` 在 sidecar ready 后翻转，信号上下文只做 async-signal-safe 工作（记录体安装期预格式化 + `write(2)`/`open`+`fstat`，绝不 Swift 分配/String/锁/FileManager/ObjC），写完恢复 `SIG_DFL` 并重发信号（不吞信号，保留系统 DiagnosticReports）。
- 标记：启动期消费一行 `shellLog`（记录路径 + 最近一条记录）后清除；清除失败必须 loud（否则每次启动重复报同一条旧崩溃）；正常退出清除。
- 叶子纪律：目录 0700 / 文件 0600、no-follow、`open→fstat` 常规文件判据（与 ShellLog 共用）；信号上下文不做 rename 轮转，改安装期按上限清零。
- 覆盖 `NSSetUncaughtExceptionHandler` + SIGSEGV/SIGABRT/SIGBUS/SIGILL/SIGFPE/SIGTRAP；不做 Crashpad/上报/设置页展示；SIGKILL/断电不写标记，诊断写失败静默降级。
- 细节与可测性 seam 单源 = `macos/Sources/DSHChamber/CrashDiagnostics.swift`（注入打开器/处理器安装器，固定 epoch 直调）。
- **release 反汇编可验**：`emitSignal`/`handleSignal` 只调 `renderTimestampPrefix`（纯整数 civil-date 换算）/`write`/`open`/`fstat`/`close`/`time`/`signal`/`raise`，无任何分配/retain/ObjC 调用（B3/B5 的锁步判据，见 `CrashDiagnosticsTests`）。

**Rejected alternatives**：Crashpad / 任一第三方崩溃 SDK——新增运行时依赖 + 自带上报面，与「不新增依赖」红线冲突；最小诊断已满足「闪退后日志能给出原因」的判据。在处理器里用 Swift String/Array/Formatter 格式化记录——崩溃时分配器与锁状态未知，可能死锁或二次崩溃；改为安装期预格式化 + 定长栈缓冲手写时间戳。处理器内做 `shell.log` 式 rename 轮转——会把记录搬去 `.1`，启动期读「最近一条」就落空，且徒增信号上下文里的文件系统操作；改为安装期清零。处理器写完就 `_exit`（或吞掉信号）——会丢掉系统 DiagnosticReports 的原生崩溃报告；改为恢复 `SIG_DFL` + `raise`。设置页展示「上次异常退出」——需要新桥面/页面契约，本期不做。在处理器里继续用 `gmtime_r`（或任何不在 `man 2 sigaction` 名单里的 libc 调用）——与「只做 async-signal-safe」声明矛盾，改为纯整数 civil-date 换算。启动期清除标记失败保持静默——标记清不掉时每次启动都会重复报告同一条旧崩溃，改为 loud 一行失败。

<a id="local-recovery"></a>

**原生恢复报告与本地插件恢复**

- `RecoveryReports` 为原生崩溃、壳启动失败、sidecar 致命故障、网页启动失败、WebContent 恢复耗尽和本地 dsh 启动或重启失败生成独立的 `logs/crash-*.log`。后台串行写入 0600 文件并保留最近 10 份。恢复框最多等候一秒，之后可用「获取诊断报告」查看本次报告的状态和位置。帮助菜单可在 Finder 中定位最新报告。当 sidecar 的故障触发网页说明页时，报告归 sidecar 所有。
- Swift 管理的本地安装态宿主通过已选 dsh 运行时公开的 `runProfile` 启动 Web profile，原 CLI 路径仍用于子进程身份验证。启动载体捕获异常链、已知错误码、包栈位置、必需和未启动的插件、插件组成以及缺失服务的已观察提供者。启动异常和运行期未捕获错误经私有父子 IPC 上报。重试时按子进程配对诊断和退出事实，sidecar 校验后经 B 通知送给原生壳。控制面只提供启动和生命周期。缺少公开入口的旧运行时以及源码形态沿用其 CLI，报告保留状态、退出事实和同次 CLI 诊断文件指引。报告中的 WebContent 历史来自可信主文档的异常、拒绝、资源错误和 console 错误分类，保留最近 64 条。诊断尾准入（`RendererDiagnosticTail.accepts`）改用同源门：实时 `webView.url` 优先、`frameInfo.request.url` 兜底；SPA `history.pushState`/`replaceState` 后仍是同源文档，继续接收（不再用严格壳文档门），非主帧/异源丢弃。文件在本机由用户查看或分享。
- 本地插件管理事件保留宿主代次、投递丢失计数、操作标识和时间，以及启用意图、版本、提交结果、错误码和重启原因。sidecar 用 0600 原子文件保留最近 100 条且最多 64 KiB，报告读取同一有界历史。旧记录缺少的新字段保持未知。缺失的记录可能来自中断、传输拥塞或写入失败，操作时间用于排障背景。
- 壳启动失败、sidecar 致命故障、主页面加载失败和 WebContent 重试耗尽共用首个故障的 AppKit 恢复框。运行期可附在可见主窗上。Return 和小键盘 Enter 默认普通重启，Esc 转入常规退出流程。目录锁和端口占用仅提供退出、普通重启和可用的报告。其他故障还可提供插件恢复与安全模式重启。恢复操作失败时保留原始原因和本次报告。
- 常规退出核对本地运行任务、排队消息和定时提醒。重启和插件恢复也检查这些活动，并在确认后复用上游准入锁再次核对，再停止本地宿主和 sidecar。普通重启显式写安全模式值 0，安全模式写 1。旧进程异步等 LaunchServices 确认替代实例后退出。安全模式的安装态启动器直接安装私有任务观察器和准入锁，保留跳过宿主扩展的语义。从帮助菜单发起的离线恢复失败时，原先运行的 sidecar 与窗口恢复连接。
- Swift 持应用目录锁启动离线 sidecar。离线命令持 host-root 和 state-root 租约，解析实际选中的 dsh 运行时并复核托管宿主进程组已经退出。恢复使用该版本的 profile 文件锁与 Web 模板。备份目录 `profiles/web/plugin-recovery/` 保留原始 `package.json` 和 `cordis.patch.yml`。恢复替换该 profile 的启用列表并移走原 patch，保留已安装依赖与 DSH_HOME 级 patch。中断后可使用原件，并可对未完成的变更重试。
- **Windows Electron 对偶**：同源生成 `logs/crash-*.log`（最近 10 份、0600；文件名含 UTC 时间与 source）并保留既有 `fatal-report.log`，恢复框以本次报告路径回执/定位，Help 可定位最新诊断报告或打开日志目录（Help 无禁用插件入口，禁用插件只在恢复框）；恢复框动作集对齐 Swift（退出 / 普通重启 / 备份并禁用第三方插件后重启 / 获取诊断报告 / 安全模式重启；host-root 租约冲突按 `already-running` 归类，只给退出 / 普通重启 / 诊断报告，与 Swift 目录锁/端口占用对偶）；默认项与 Esc 落安全项（安全模式重启 > 重启 > 退出），与 Swift RecoveryDialog（Return=普通重启、Esc=退出）不同，为既有安全项取舍（intentional-diff；S-43 仅指退出确认框 Esc，不适用于恢复框）。恢复动作全部经 `electron/recovery-task-protection.ts` 纯编排：`inspect('quit', true)`（含定时提醒；恢复退出在 updatePending 时取 installToken）→ 有任务/禁用插件/更新待装时确认（默认安全项=取消；restart/safe 用重启确认、disable-plugins 用 profile 确认、updatePending 退出用更新任务确认）→ `prepare(token)` → 清理链/重启/插件恢复；非退出恢复动作在更新待装/安装授权在途/退出确认或退出在途时拒绝并回恢复框显示 `recoveryWaitForUpdate`；取消/失败回恢复框不硬退；恢复退出走清理链后释放 host-root 租约（state-root 由 controlPlane.stop 释放）；更新待装时走正常 quit（exit 0）安装，否则 exit(1)；本地插件恢复清理期间 dispose 的 markQuitting 不置 quitRequested（恢复失败回恢复框），恢复框不可用按 fail-closed 走清理链 + 释放租约 + exit；`before-quit` / `authorizeInstall` 在 await 后复查 `quitConfirmed`/`systemSessionEnding`，`authorizeInstall` 与恢复动作互斥；任务/恢复/更新确认及服务层对话框以共享 `visibleDialogParent`/`visibleDialogWindow` 为 parent（主窗可见且未最小化时）；隐藏到托盘或最小化时以 parentless 显示（不抛 unavailable）；禁用插件经共享 `local-profile-recovery.ts` 的 `flavor: 'desktop'` 路径（win32 只做目录/符号链接检查，私有 ACL 由启动期收紧），普通重启显式写 `DSH_CHAMBER_SAFE_MODE=0`、安全模式写 1，安全模式跳过 chamber 宿主包 seeding 与 extra rows；Windows Electron 的 GPU/Utility `child-process-gone` 与 renderer-gone 的 `clean-exit` / `quitRequested` 不写 `crash-*.log`（仅保留 `fatal-report.log` 行），主 frame `did-fail-load`（忽略 `ERR_ABORTED`）与 `preload-error` 进入与 render-process-gone / hang / GPU 共用的 60s / 3 次有界恢复预算；主页面普通 http(s)/blob 下载走静默 Downloads（`resolveMainPageDownloadName` + `reserveUniqueDownloadPath`，不按 MIME 改扩展名）与唯一路径去重（与 Swift WebDownloads 对偶），显式保存保留保存面板，显式保存取消/超时清理延到 `item` 的 `done` 后（`item` 不存在时立即清理）；`fatal-report.log` 目录 0700 / 文件 0600 / no-follow 有界追加（启动 ACL 目标含 `<userData>/logs`）；退出清理超时 / `fatalMainError` / `process.on('exit')` 释放 host-root 租约；任务保护取消调用 `cancel(token)` 清理 inspection token；主 frame `did-fail-load` / `preload-error` 的最近失败上下文（字段 ≤400、合计 ≤1200）在预算耗尽时附恢复框与 `crash-*.log`，成功 `did-finish-load` 清空；初始 `loadURL.catch` 失败显式以 `phaseOverride='startup'` 记 crash/fatal 报告 phase=startup；`fatalMainError` 以 `main-uncaught-exception` + `backendReady` 推导 startup/running，写报告前先置 `operationReportsStopping=true` 并 abort 操作历史追加（不声明 planned append）；装配前 fatal 写 logs 早于 host-assembly ACL 收紧（Windows 依赖继承 ACL，[design 23](./23-windows-support.md) §8 F14/F24）；关键 Electron 行为测试仍多 source 正则（[design 23](./23-windows-support.md) §8 F23）；恢复证据/宿主启动结构化诊断/插件操作历史已接入（`local-recovery-observer` + `recovery-evidence` 60KiB 白名单 + 单一 `local-plugin-operations.json` + 500ms 可取消 append + 启动 prune；[design 23](./23-windows-support.md) §5/§8 F16）；仍保留的恢复面对偶差异见 F16。任务检查共用 `LOCAL_TASK_INSPECTION_TIMEOUT_MS = 2000`（main 文案 2 秒）；恢复/更新拒绝分类叶为 `electron/recovery-task-protection.ts`（`updateTaskErrorCode`/`updateTaskRefusalDetail`）。
- **被否方案**。在信号处理器收集完整报告会碰到分配器和文件系统重入。在线插件 API 依赖已启动的故障宿主。等待写盘或轮询 LaunchServices 回调会阻塞恢复界面。直接复制异常或 console 文本可能将配置与凭据写入可分享报告。启动载体与 WebKit 观察器分别提交受控字段。

### 5.5 窗口拖拽（`-webkit-app-region` 的等价面）

- **注入**：documentStart、仅主 frame 的 capture `mousedown` 监听；命中标记行且未命中控件时 `preventDefault + stopPropagation`，经独立通道 `dshChamberWindowDrag` 交回壳（载荷只 `{kind:"drag"}`）。
- **判定三条纪律**：只有标记行是拖拽面；控件优先（`interactiveSelector` 与 `regions.ts#INTERACTIVE_SELECTOR` 锁步；`data-window-drag-exclude` 命中也算「不拖」）；⌘/⌃/⌥/⇧ 按下不拖。命中按 DOM 真实命中而不是几何盒序。
- **起拖**：主线程用当前 `NSEvent.mouseLocation` 合成 `leftMouseDown` 调 `NSWindow.performDrag`（窗口坐标系 ⇒ 零抓取偏移、不跳窗；已抬键不挂壳）。
- **安全边界**：窗口与位置都取自壳自己的事实，准入 = 通道名 + 主 frame + 同源文档门；本通道不并入 A 桥白名单/就绪门。
- **范围**：子 frame 不注入；非左键/双击/页面自 preventDefault 原样放行；**本方案仅 macOS Swift**（deviations T-30 的 Swift 腿）；Windows Electron 不再有 darwin 拖拽腿，使用自身标题栏 `[data-windows-titlebar]` 的 `-webkit-app-region: drag`（design 23 §2），macOS Swift 与 Windows Electron 不共享同一拖拽实现。细节与行为锁单源 = `ShellWindowDrag.swift`。

**Rejected alternatives**：让 `isMovableByWindowBackground` 生效（子类化 WKWebView 覆写 `mouseDownCanMoveWindow`，或让命中视图不再是 WebView）——命中视图是 WebKit 自己的内层视图，覆写不到；把整窗设成拖拽面又会吃掉文本选择、滚动条与画布拖拽，拒；原生覆盖层（把 `data-window-drag` 盒镜像成一组 `mouseDownCanMoveWindow = true` 的透明 NSView）——要几何镜像 + 布局变化时重采集，陈旧矩形会把控件「盖死」，失败模式更重，拒；自己跑拖拽循环（mousemove 报偏移 → `setFrameOrigin`）——逐帧 IPC，跟手感与多屏/缩放边界处理都差，拒；在 ui-web 副本里加 Swift 专用分支——本方案零页面改动（标记是上游本来就有的属性），拒；把 `-webkit-app-region: drag` 留在页面上等 WKWebView 支持——无此计划，且窗口整场不能移动，拒。

### 5.6 窗口 chrome 面（hiddenInset / 全屏标记 / 侧栏材质的等价面）

§5.5 的窗口形态还需要窗口 chrome 的三个上游等价面，否则页面按 `data-platform=darwin` 画的顶部带与真实窗口不成一条带；窗口尺寸的折算见下表末行。上游的量取自官方 desktop 主进程的 darwin 分支（`vendor/harness-checkout/apps/desktop/src/main.ts` 与 `preload-platform.ts`：`titleBarStyle:'hiddenInset'`、`trafficLightPosition:{x:16,y:18}`、`vibrancy:'sidebar'`、`visualEffectState:'active'`、`backgroundColor:'#00000000'`）与 preload（`dataset.fullscreen`）；本壳的量全部由本机同形窗探针实测；Electron（Windows 现行）不再有 darwin 窗口分支（`upstream-seats.test.ts` S-54），Windows Electron 窗口形态见 [design 23](./23-windows-support.md) §2；页面几何（`--dsh-frame-top-clearance: 48px`、`.topStrip`、`[data-fullscreen]`）由 renderer 维护，macOS Swift 的 darwin 窗口形态按下表落位：

| 面 | 上游 | 本壳等价物 |
|---|---|---|
| 红绿灯行 | `hiddenInset` + `trafficLightPosition:{x:16, y:18}`：灯组左上角钉在 (16,18)（ui-sidebar 侧注释同写 "(16, 18)"；ui-layout 把 `--dsh-frame-leading-clearance: 160px` 拆成「灯到 x 68，控件自 88 起（28+8+28），尾留 8px」） | `macos/Sources/DSHChamber/ShellTrafficLightInset.swift`：建窗后把三灯整组平移到首灯目标中心 (23,25) = 上游 pin (16,18) + 本机灯盒半宽/半高（本机灯盒 14×14、中心距 23；y 与页面 chrome 行 25 同值，第三灯右沿 76 < 88 不压控件），保持 AppKit 自己的灯距/尺寸。AppKit 默认中心 (16,16)（实测：标题栏带 32pt、`NSTitlebarView` 非 flipped、frame (9,9,14,14)）比页面那条带高 9pt ⇒ 整条顶部带不成一行。重排时机：缩放（`setFrame`/`zoom(_:)`，实测）、跨屏 / backing 变化 / 最小化恢复（防御性订阅）与进出全屏都进 `reapplyNotifications`（进场时 AppKit 在 `didEnterFullScreen` 之前还会再静默排一次——本机真全屏探针：该通知同一轮读到的仍是默认位，故处理器在下一轮主循环再补一次，那一轮才是进场真正落位的一次；出全屏时同步那次已落位，补做是幂等 no-op）；标题换值同样重排且不发任何窗口通知（实测），由 `MainWindowController.setWindowTitle` 在写标题后无条件重做（`apply` 幂等、约 1µs，顺带自愈任何一次错位；`translatesAutoresizingMaskIntoConstraints = true` 实测挡不住重排） |
| 全屏状态 | preload 的 `syncWindowFullscreen` 在每次切换与每次装载后把状态写到 html（`dataset.fullscreen = 'true'` / delete）；ui-layout / ui-sidebar 的全屏规则据此把灯带让给座位（leading 160→84、`.leadingSeat` 12px、`.topStrip` 左对齐） | `macos/Sources/DSHChamber/ShellWindowFullscreenMark.swift`：`didEnter/didExitFullScreen` 两侧通知各写一次，`didFinish` 按窗口 `styleMask` 重放（导航会重置 document）；写入与上游同形——`document.documentElement.dataset.fullscreen = 'true'` / `delete document.documentElement.dataset.fullscreen` |
| 侧栏材质 | 上游 Electron `vibrancy:'sidebar'` + `visualEffectState:'active'`（vendor 注释明确拒用 followWindow："'followWindow' washes the sidebar out behind an unfocused window"）+ `backgroundColor:'#00000000'`；页面在 darwin 下把自己的底设为透明（ui-web `base.css`："the window's sidebar vibrancy shows only through a transparent page background"） | `macos/Sources/DSHChamber/ShellWindowMaterial.swift`：内容视图换成「材质 + 页面」容器，`material = .sidebar`、`blendingMode = .behindWindow`（采样窗后桌面 = 真 vibrancy）、`state = .active`（AppKit 默认正是 `followsWindowActiveState`＝上游拒用的那个形态，故必须显式写出）；窗口 `isOpaque = false` + 底色 clear。露底色按 `underPageColor(usesTransparentPage:themed:)`：只在 `drawsBackground` 私有键**真生效**时 clear（建窗收尾即转 clear——窗口在首个 didCommit 前不呈现、页面骨架不透明，故不白闪）；键不可用时 WebKit 不透明绘制，露底色必须留主题色。窗口底归材质面独家：`install` 置 clear，`applyBackdrop` 在最小化/隐藏期置兜底色。最小化/隐藏兜底（上游 darwin 对 minimize/hide/restore/show 切 `setVibrancy(null)` + `chromeFallbackFill()` 的等价面，成因 electron#25368 的 deminiaturize 材质重挂间隙）：本壳材质是 contentView 的常驻子视图（探针：最小化后仍在层级里、`hidden=false`），仍按上游同形面防御——抑制期 `effect.isHidden = true` + 窗口转兜底色 `#1b1b1c`/`#f9fafb`（＝上游 `chromeFallbackFill()`，与侧栏填充同 token），恢复期切回 clear + `isHidden = false`（等价于上游 null→'sidebar' 的强制重挂），四个时机 = `didMiniaturize`/`didDeminiaturize` + 应用 `didHide`/`didUnhide`。Reduce Transparency：系统把 vibrancy 层压平成实色，页面侧 vendor `AppFrame` 的 `prefers-reduced-transparency` 规则把 `.sidebarCol` 换成同 token 的 90% 不透明填充——当前 pin 为**单条** `color-mix(in srgb, var(--dsw-specific-sidebar-fill) 90%, transparent)`（`packages/client/ui-layout/src/client/AppFrame.module.css` 的 reduce 媒体块；旧的「双主题各一条」已收敛），壳侧无需另作处理；darwin 的 `.newSession` glass 填充在 `[data-fullscreen]` 下让位（上游 vendor `:not([data-fullscreen])` 同形——全屏回 Web 填充），本仓四条 gated 填充规则带同一排除，规则体仍由 `macos-top-strip.test.ts` 与 vendor 逐字比对 |
| 首次点击 | 上游 desktop（Electron）darwin `BrowserWindow` 的 `acceptFirstMouse: true`（历史上游对照，alpha.4）：点击非活动窗口时一次点击既激活窗口又执行页面动作 | `macos/Sources/DSHChamber/MainWindowController.swift` 的主文档 WebView 与 `BrowserGuestRegistry.swift` 的右栏 guest 都用 `FirstMouseWebView`：`WKWebView` 子类覆写 `acceptsFirstMouse(for:) -> true`；AppKit 按命中视图询问，故窗口激活与页面按钮/行/浏览器内容点击同时发生。测试 = `FirstMouseWebViewTests.swift`（override + guest 接线源码锁）与 `ShellOverscrollPolicyTests.swift`（主文档装配点源码锁）；真实鼠标首击按 GUI 验收清单实机复核 |
| 窗口尺寸 | 官方 `main.ts` 的 1280×820 外框 / 最小 520×600 外框 | `macos/Sources/DSHChamber/MainWindowController+WindowMetrics.swift` 的 `WindowMetrics`：`fullSizeContentView` 下 `contentRect == frame == 视口`，标题栏 28pt ⇒ 建窗内容 1280×792、最小内容 520×572（视口 parity；外框值单点、两份内容值由它折算；视口折算为按 28pt 标题栏的推断值，真机目检验收）；宽度偏好 per-flavor 见 deviations T-18 |

**材质可见面的前提**：材质只在页面存在透明区域时才可见，上游的形态是「侧栏列透明、中列不透明」。完整链是四层：ui-web `base.css` 的 `html/body` → AppFrame 的 `.frame` 与半透明 `.sidebarCol` tint → 侧栏 `.root`（ui-sidebar 在 darwin 下 transparent，vendor 注释："an opaque fill here would sit on top of it and block the window vibrancy"）→ renderer 的 `.app`/`.instance-view` 两个 chamber 容器（`packages/renderer/src/styles.css`；不透明时整视口盖住材质）。自建侧栏 fork 的三组 darwin 规则（`.root` 透明、`.newSession` 白色洗染、`.brand` `cursor: default`）与上游逐字一致（`packages/dsh-chamber-client-ui-sidebar/src/client/SidebarRoot.module.css`，规则体与 vendor 同名文件逐条一致，由测试比对）。四层统一按 `data-window-vibrancy` 门控（Swift 壳的 `bridge-shim.js` 在 documentStart 落标记；Electron preload 不发布该标记，`upstream-seats.test.ts` S-55 锁）：窗口背后真有材质才命中；无材质的 darwin 窗口形态（不落标记）不会被误透明化——只按 `data-platform` 跟着透明会把侧栏 tint 与中列一起压到窗口底色上（浅色主题下侧栏≈rgb(107,109,113) 对白中列）。中列在 darwin 下保持不透明 `--dsw-alias-bg-base`；骨架 `.dsh-boot` 铺满 #0f1115 只在 React 挂载前可见（不白闪），失败说明页自带不透明底。故实机判据 = 侧栏列可见窗后模糊、中列仍是不透明底。


**被否方案（窗口尺寸）**：沿用旧 800 外框基准 / 保留最小宽 880 / 最小高保留内容 600——三者都与 pin 的视口值不等值，且「与 pin 同值或重立数值单源」的判据无从成立；改为 `WindowMetrics` 从官方外框 + 28pt 标题栏单源折算（内容 1280×792 / 最小 520×572）。

**Rejected alternatives**：只应用一次（或把按钮的 `translatesAutoresizingMaskIntoConstraints` 置 true 顶住重排）——实测两者都被 AppKit 的重排覆盖（`setFrame`/`zoom(_:)` 后三灯回 (16,16)），改为在缩放与进出全屏的通知上重做；标题换值是第四个时机、没有任何可接的通知，单独由 `setWindowTitle` 在写标题后兜住（KVO 未采用：NSWindow.h 未把 title 列为 KVO compliant）；红绿灯写死偏移 (+9,+9)——AppKit 的灯距/尺寸随系统版本可动，写死会在别的版本上叠错，改为「整组平移到首灯目标中心」，只锁两个数；材质用 `.followsWindowActiveState`（上游 Electron 的 followWindow 默认）——上游试过并明确拒用，且它正是 AppKit 默认值，写成它等于没有等价面，拒；全屏标记写 `toggleAttribute`（属性值空串）——CSS 今天只判存在、行为等价，但上游 preload 写的是 `dataset.fullscreen = 'true'`，值形状照抄可避免将来任何值比较/快照断言分叉，拒空串形态；

自绘窗口按钮或隐藏系统红绿灯——丢掉系统全屏/最小化/关闭语义与辅助功能，拒；全屏标记走 A 桥或新消息通道——状态源在壳（窗口），而 A 桥是页面→壳的白名单/就绪门，方向相反且要过 sidecar-ready 门，拒；材质用 `.withinWindow`，或只把窗口底设成半透明色——`.withinWindow` 采样的是窗内背板，得不到窗后桌面的模糊，等于没有 vibrancy，拒；保留不透明窗底当作材质——页面在 darwin 下的透明区域就会露出那层色，与上游观感不是一回事，拒；透明规则完全照抄 vendor 选择器（只按 `data-platform='darwin'`）——「有 material」是窗口选项而非平台事实，同一平台仍可建出无材质的窗口形态（嵌入/预览），只按平台门控会在那些形态把侧栏 tint 与中列一起压到窗口底色上；改挂 `data-window-vibrancy`（有材质的窗口才落标记），代价是选择器与 vendor 不再逐字（规则体仍逐字，由测试锁住），拒照抄；用 6 条 Auto Layout 约束把三灯钉在 titlebar 上（探针可行：位置在缩放/改标题/最小化/全屏下全保持，零重排开销，约 8 行 vs 约 60 行）——会让 AppKit 自带的 12 条按钮约束消失、依赖私有 `NSTitlebarView` 的约束可被系统重建顶掉且没有任何通知可补救，标题换值时也要等下一轮布局才纠正；

事件驱动自愈没有这些前提，拒；`setWindowTitle` 保留「同值早退」——只省一次约 1µs 的幂等 apply，却让任何绕过接缝的写入永久留在默认位，拒早退；最小化/隐藏不做材质兜底——上游 darwin 明确做了（electron#25368 的材质重挂间隙）；本壳材质是常驻子视图、本机探针未见间隙，但兜底只是四个幂等通知 + 一次底色切换，且与上游同形，拒不做。

### 5.7 宿主路径引用面（`__DSH_HOST_PATHS__`）

composer 的拖入/回形针入稿有两条分支（上游 `apps/desktop/src/preload-app.ts` 的载体，消费点在 `ui-conversation` 的 `hostPathBridge()`/`addFiles` 与 `ui-attachment` 的 drop 监听）：有宿主路径 ⇒ 记成 `@相对路径`（文件夹带尾斜杠的 folder chip、非图片文件是同形引用），没有 ⇒ 文件回退上传——**文件夹在远端来源**（载体存在但 painted 门控为假）得到上游的 `attachment.pathUnavailable`「无法获取文件夹路径，请重新拖入」（重试指引不成立，且上游在该分支整批作废——同批文件既不上传也不成引用；残余登记于 S-56），只有纯浏览器（无载体）才是上游「只有桌面端支持添加文件夹」文案。两 flavor 均提供该载体（下表）；缺载体时桌面壳里的文件夹拖入退化成浏览器分支。

| 面 | Electron（镜像上游） | Swift（WKWebView 无该 API） |
|---|---|---|
| 取路径 | `packages/desktop/electron/preload.cts` 的 `exposeHostPaths()`：`webUtils.getPathForFile(file)`（Electron 29+；无 `webUtils` 则不暴露全局 = 浏览器分支） | DOM `File` 不携带路径，只能「事件前快照 + 事件中同步配对」：`macos/Sources/DSHChamber/HostPathCatalog.swift` 的主线程 `.common` Timer 观察 `NSPasteboard(name:.drag)`（拖拽开始即有内容，`changeCount` 变化才读；读门=可见+按键+指针在窗内，清门只看几何/可见性——释放不清快照），`NSOpenPanel` 回执走 `adoptPicked`；`bridge-shim.js` 在捕获相位记录本次投递的 File 名单（`drop` 在 window、`change` 在 document） |
| 配对 | `webUtils` 按 File 身份精确 | `pathFor(file)` = 作用域门 → 批次 → 目录条目（**唯一匹配**：目录按名（size===0 或列表无同名文件条目时可作候选），**文件要求精确字节数**；候选 0 个或 ≥2 个一律回退上传——同名同 size、同名目录+空文件跨类都不猜路径），批次只由可信事件（`event.isTrusted`：drop / 文件面板回执的 change）装填，目录快照必须比上一次投递更新（否则旧手势残留条目被拒绝）、可信 `paste` 直接清批，私有目录快照记录原生导入方式，批次只匹配同类投递（旧的无标记快照沿用原匹配），批次与条目各消费一次、批次门 5s、目录快照不设 TTL（慢速悬停没有上限；新鲜度由批次门与整体换代保证）、上限 256；配不到即 `''` |
| 入稿归属（intake） | 两 flavor 共用 vendor 补丁：`ui-attachment` 的 document 级 drop 监听按本壳自己的 `[data-instance]` 子树做 containment（`packages/renderer/scripts/vendor-patches.mjs` 两条精确改写，构建期生效、vendor 树零写入；产物 marker 由 `verify-vendor-patch-applied` 验证）——同一次 drop 只由落点所在的那个壳入稿，隐藏远端壳不再扇出（同时修掉既有的图片双附缺陷）；dragenter/dragover/dragleave 的副作用（dropEffect 否决、遮罩层、深度计数）与 drop 入稿同一归属判定。已接受取舍：落在所有实例壳之外的 drag/drop（chamber 侧栏、壳 chrome、跨实例 portal）不再由任何 composer 入稿（那些位置没有可达 composer）；布局里根本没有 `[data-instance]` 时按上游放行、有壳却解析不到自身则拒绝 |
| 范围门控 | 文档根 `data-chamber-painted-source` 由屏上 `InstanceView` 发布（`packages/renderer/src/host-path-scope.ts`，离开时 compare-and-clear）。只有屏上为本地实例才返回路径 | 共用文档根标记。文件面板的可信 `change` 还检查输入框最近的 `[data-instance]`。屏上来源和输入框都属于本地实例才记录本批次，其余可信文件投递清理上一批次和旧目录快照。 |

**信任定位（重要）**：`data-chamber-painted-source` 是**协作路由标记，不是安全边界**——远端实例的 client bundle 与本页同 world（[09-client-plugin-runtime-loading.md](../client/09-client-plugin-runtime-loading.md) §4），可以写属性或在 composer 之前调用 `pathFor`，而 `pathFor(file)` 也拿不到调用者身份。把三条低成本滥用路径封死：合成事件（`isTrusted`）、全系统拖拽板（Swift 指针门：窗口可见 + 按键按下 + 指针在窗框内，离开即清）、名字猜配（文件精确 size）。剩余面 =「用户真实投递 + 同页恶意代码」，登记为残余（S-56）。**flavor 范围**：这三条封堵只对 Swift 腿成立——Electron 腿的 `pathFor` = painted 门 + `webUtils.getPathForFile(file)`（镜像上游，无批次/TTL/一次性消费），同页代码持任一真实 `File` 引用即可随时取宿主路径，不需要「本批次内投递」。

**粘贴的 flavor 分叉**：Electron 腿照上游（dropped/picked/pasted）天然覆盖粘贴；Swift 腿 v1 只覆盖拖入与回形针（读 `NSPasteboard.general` 有隐私面与时序耦合，列后续项），且 shim 在可信 `paste` 时清批以免粘贴借用上一手势条目。实机矩阵按 flavor 分开验。

**回形针顺序**。文件面板的 URL 元数据在后台串行读取，主线程在发出路径快照后回执 WebKit。请求绑定文档与面板轮次。导航开始和文档提交都取消旧回执，实际关窗、进程终止和退出复用同一清理。面板请求持有路径快照期间，新拖拽可走文件上传回退。`evaluateJavaScript` 异步执行，页面仍以可信投递和唯一匹配为准。**参数面差异**：Swift 的 `pathFor` 接受任意 `{name,size}` 对象（同页代码可达，残余②），Electron/上游要求真 `File`（非 File 抛错→`''`）。**稳态成本与相位策略**：首窗可见后才启动 0.15s 轮询（容差 10%）。相位由 `dispatchShellVisibility` 的唯一出口映射成 `ShellPhasePlan`：遮挡只停表、保留拖拽快照（窗口仍在屏，会话可能仍在进行）；隐藏停表并按「会话结束」清 drag 快照（`.picked` 快照不随相位清空）；恢复可见时重建。依据 = 2026-11 耗电取证：全遮挡 15s 窗本进程 idle wakeups 9.33/s（含可见期的混相窗不计），`sample` 主线程命中 `__CFRunLoopDoTimer → __NSFireTimer → HostPathCatalogService.poll()`，即 6.7Hz 轮询是遮挡期唤醒的主要来源之一；CPU 侧它只占约 0.126% 单核，但空闲唤醒是电池口径。拖拽会话可跨相位（在停表期开始、恢复可见后才 drop）：`start()` 不重新播种 `lastChangeCount`，恢复边沿在指针仍在窗内且按键仍按下时立即补一次 `poll()`，因此停表不丢路径。

- **行为锁**：`packages/desktop/upstream-seats.test.ts`（S-56：双 flavor 载体 + painted 门控属性与 'local' 值锁步）、`packages/desktop/test/ipc/bridge-shim-host-paths.test.ts`（门控/可信事件/精确 size/目录按名/消费一次/TTL/代际/封顶/载荷失败闭合）、`macos/Tests/DSHChamberTests/HostPathCatalogTests.swift`（顺序/去重/封顶/指针门/载荷形状/相位停表/恢复采纳/遮挡保留快照）、`packages/renderer/test/frame-chrome/host-path-scope.test.ts`（标记写入/清理与接线）、`packages/renderer/scripts/vendor-patches.test.mjs`（containment 执行测试 + 未打补丁负控制 + marker 锁步；产物门 = `verify-vendor-patch-applied`）。

**Rejected alternatives**：在文件面板回调里同步读取元数据会让慢盘和网络卷阻塞 AppKit 主线程；开放多个请求共享同一份在途快照会把文件路径投到错误的投递批次。按可见性**不停表**（只当 CPU 成本论证：遮挡期 0.126% 单核看似可忽略，但同一取证的全遮挡窗 idle wakeups 9.33/s 才是电池口径，含可见期的混相窗 5.2–15.4/s 不计）；**停表并清快照、恢复不补采**（会让跨相位拖拽静默回退上传，已由回归测试否掉）；**可见期把 0.15s 降到 0.5s**（观测延迟预算从 ≤0.15s 放宽到 ≤0.5s，3.3×，收益只是空闲 CPU，不做）；**遮挡时也清 drag 快照**（遮挡下窗口仍在屏、拖拽会话可能仍在进行，清了会让遮挡中或跨相位的 drop 丢路径，故只在隐藏时清）；WKWebView 子类实现拖放目的地（`draggingEntered`/`performDragOperation` 读 `draggingPasteboard`）——能否收到回调取决于 WebKit 内部拖放目标的解析（内容视图 vs WKWebView 本体），未证；且若真成为目的地，WebKit 不再合成 DOM drop，必须自己消费并重放事件；拖拽板轮询与该解析无关，先采用可验证的一条。原生消费 drop 后合成 DOM 事件——需要伪造 `DataTransferItem.webkitGetAsEntry`（客户端据它判目录），且与 WebKit 自身合成的 drop 二选一，事件可信度/维护面都差，拒。同步 `prompt()` 桥（WKUIDelegate 的 runJavaScriptTextInputPanel）取精确路径——阻塞 JS、非常规用法，且拖拽结束后拖拽板可能已换代；作为轮询失效时的后手保留，不进 v1。私有 SPI `_dragDestinationAction`——本仓只容忍已有那一个 WebKit SPI（刷新率，有独立 C target 与探针），不为本面再引入，拒。不做（维持浏览器分支）——用户可感的桌面识别缺口（本地拖入文件夹被当作浏览器），且与上游桌面行为分叉，拒。把粘贴（general pasteboard）一并纳入 v1——读取 `NSPasteboard.general` 会把用户为别的 App 复制的文件路径读进页面（隐私面），且轮询时序与 ⌘C→⌘V 间隔耦合；v1 先覆盖拖入与回形针，粘贴列为后续项（残余登记见本文件 §9 风险与限制与 [TODO](../../progress/TODO.md)）。把 painted 门控当安全边界，或按调用者身份门控——同一 JS realm 内没有页面可写的标记可被信任；上游签名（只有 File）也给不出调用者身份；要真边界只能把远端 client bundle 移进独立 realm/iframe，或对远端实例整体不暴露该全局——架构级改动，不在本次范围；只封低成本滥用面并如实登记残余。

### 5.8 右栏浏览器 guest 载体（child WKWebView）

右栏 Browser 的面板内容 = 每 tab 一个子 `WKWebView` guest；载体契约（lease/分区/几何与遮挡协议/键盘输入转发/崩溃重建/安全门）以 [28-remote-browser.md](../client/28-remote-browser.md) §4/§5 为单源，本文只记录壳侧装配面：`BrowserGuestLayerView`（contentView 子视图、isFlipped、命中穿透）/ `KeyboardBridge` / zoom 按 `focusedGuestWebView()` 分流。载体决策 = [ADR-0004](../decisions/0004-swift-guest-per-tab.md)。

### 5.9 会话产物另存为与拖出

产物卡操作和预览文件菜单复用来源上下文的 `workspaceFiles` 原始读路径。Swift 的 `dshDesktop.fileActions` 与 `fileDrag` 接收同一可信文档的 Blob URL，或按实例路由限定的同源文件响应。二进制经 WebKit 下载交付，A 桥只传 URL、名称和句柄。HTTP 重定向留在同一实例与路由内，跨域原图读取沿用浏览器的 CORS 和无凭据请求。工作区读取大小沿用宿主的单文件上限。

另存为通过 `NSSavePanel` 选择路径。发起窗口可见、未最小化且没有其他附属面板时，保存面板附在该窗口上，读取期间切换焦点后也可呈现。WebKit 写入目的卷的私有暂存文件，下载完整后才进行原子移动或替换。目的地在写入期间出现或变化时，保留该文件并报告失败。取消无成功通知。Finder 定位使用当前文档的成功保存回执。普通导航下载仍由 WebKit 的 Downloads 目录规则处理。

拖出以真实的左键按下和拖动事件开启 AppKit 文件复制会话。准备中的文件不会补发已结束的手势。文件暂存采用每窗口 64 MiB 合计上限，取消或卸载释放未交付文件，已交付文件保留 60 秒供接收方读取。文档换代、崩溃和正常退出撤销未完成的交付。暂存文件只能来自该文档提供的授权内容和当前窗口创建的句柄。

**Windows Electron 对偶**：`dshDesktop.fileActions` / `fileDrag` 共用 `file-actions.ts` / `file-drag*.ts`；普通主页面下载与显式 `#dsh-download=` 保存前先 `ensureDownloadsDirectory` 创建缺失 Downloads（失败日志 + `preventDefault`/取消）；主页面静默 Downloads 唯一路径去重、不按 MIME 改扩展名；显式保存取消/超时占位清理延到 done 后；`DragFiles` 以 `pendingReservations` 计并发预留槽，活动 + 待处理 + 借出真实活动句柄总数 ≤64；Host file-drag resource 借用已接入（wire `local-file-drag-resource` 仅保留 6 个生产 runtime 导出；seed `localHostIpc file-drag-resource`、desktop adapter/main `resolveLocalHostDragBorrow`/`verifyBorrowedDragFile` 与 renderer 仅 local `sourceId` 注入；>64MB 资源走 borrow；真实 Windows 端到端/>64MB/Host fs/remote 隔离 NOT RUN，[design 23](./23-windows-support.md) §3）；MIME 表按 upstream `mime@4` 补齐常见图像/Office/PDF/文本/音视频本地子集，未知 MIME 不发明扩展名（[design 23](./23-windows-support.md) §8 F18）；`readClipboardImage` 对 hostname 去尾点+小写后校验同端口/loopback 守卫（design 23 §5）。

**剪贴板读边界**。Swift 的 `readClipboardImage` 经 `dsh-chamber:artifact-clipboard-image` 调用 [sidecar 读取器](../../../packages/desktop/sidecar-clipboard-image.ts)，与 Windows 共用 `file-actions.ts`。Swift 用原生信封的文档 ID 标记请求，和文档退役事件按序提交。sidecar 仅接受无凭据的 HTTP(S)，每跳复核，拒绝任何与控制面有效端口相同的地址，避免别名回指。URL 上限 16 KiB，同时最多两次读取，每次最长 30 秒、最多 20 跳和 64 MiB。按 1 MiB 分块编码回传，后台生成每块的页面脚本，主线程复核文档仍有效后投递。超时、取消或页面退役时清理。主页面无需放宽 `connect-src` 或依赖图片站点的 CORS。交付文件拖出优先直接传递 Blob URL 给 `artifactTransfer`，避免悬停准备时将整个 Blob 转成字节再重建。

**被否方案**。要求发起窗口在面板呈现时仍持有键盘焦点，会让读取期间切换窗口的另存为请求失效。从 Swift 根据远程文件名读取文件会绕开原来源的授权载体。通过 A 桥传原文件会把受桥信封限制的大数据复制和编码。持续借用本地文件路径还会增加覆盖、链接及生存期判定。保留原始读取与 WebKit 文件写入，用同一种暂存交付覆盖本地和 SSH。

<a id="session-todo-status-menu"></a>

### 5.10 菜单栏会话待办

菜单栏打开时，AppKit 展示同一页面最近发布的待办快照。页面复用[会话待办投影和设置](../client/06-sidebar-enhancements.md#8-会话待办区sidebar-todo-area)，前台时排除正在查看的会话，窗口隐藏、遮挡或应用失焦时包含该会话。等待交互排在完成未读之前，陈旧事实带状态待同步标记。菜单列出前八项及来源，剩余条目通过打开主窗查看。快照为空时仅显示窗口与退出操作。

`sessionTodoMenu.publish` 由当前可信壳文档发送；通道是共享 A 桥命名空间（Swift AppKit 与 Windows Electron 托盘/主进程两侧注册，manifest 单源，已迁出 [Swift-only A 桥白名单](../../../packages/desktop/bridge-swift-only-additions.json)）。快照只存于各自壳主进程内存，跨文档导航、WebContent/渲染进程终止、sidecar 失效和窗口关闭时清除。点击时壳复核条目仍归当前文档，恢复主窗，经 `sessionTodoMenu.onOpen` 转交来源 ID、来源指纹和会话 ID。页面验证来源仍在当前注册表中且会话可打开后调用 `chamberBridge.requestOpenSession`。条目随宿主投影增删；Windows Electron 托盘对偶见 [design 23](./23-windows-support.md) §4。**发布 wrapper（两侧同形）**：`sessionTodoMenu.publish(snapshot)` 实际发送 `{documentId, snapshot}`；Swift shim 用 per-document `documentId`，sidecar 校验 `wrapper.documentId == envelope.documentId`（非空、≤128），malformed/旧裸 snapshot 一律拒绝；`onOpen` 与 push envelope 语义不变。Windows Electron 由主进程签发 documentId；preload 在加载/文档就绪即预取 `dsh-desktop:session-todo-document-id`（与 publish 共用 promise、失败可重试），并在 main 侧做 wrapper + 当前文档双检（[design 23](./23-windows-support.md) §4/F22）。

**被否方案**。由 Swift 轮询宿主会引入第二套会话状态和后台请求。复用系统通知回执会把菜单可用性绑到通知授权和投递历史。独立的菜单快照以现有待办投影更新，由当前文档负责打开会话。

### 5.11 Office 快速查看

Swift 壳的文件右键菜单和文档工具栏提供「快速查看 Office 文档」，支持 `.docx`、`.xlsx` 与 `.pptx`。本地、SSH 和网关的文件均由该会话所属实例的 `workspaceFiles.readBytes` 授权读取。前端把原始字节封装为同源 Blob，受宿主的整文件上限和 64 MiB 的预览上限约束。

`artifactTransfer.previewOffice` 接收当前壳文档的 Blob URL、文件名和请求 ID。AppKit 使用 `WKDownload` 写入私有临时目录，校验写入长度后把只读副本交给 `QLPreviewView`。面板显示后立即解除 Blob URL。同一窗口最多持有一个预览。关闭面板、更换预览、切换来源、重载壳文档或 sidecar 失去就绪时取消下载并清除临时副本。文件菜单与工具栏都保留所属来源的取消信号，工具栏还追踪当前文档操作组件的生命周期。实现见 [OfficeQuickLookPreview.swift](../../../macos/Sources/DSHChamber/OfficeQuickLookPreview.swift) 和 [office-preview.tsx](../../../packages/dsh-chamber-client-ui-open-in/src/client/office-preview.tsx)。

**Rejected alternatives**。Office 编辑器需要自己的文档生命周期和呈现协议，§5.14 的窗口预览只接受自动电脑操作的画面。原生进程直接读取路径无法统一验证本地与远程会话的读权限。JSON 桥传文件内容会引入整文件的编码与拷贝。Quick Look 使用会话读接口和现有 WebKit 文件传输。

### 5.12 麦克风语音输入

来源启用官方语音输入组合包后，输入框通过 WebKit 录音，转写由该来源的 dsh 处理。Swift 只允许主窗口的主 frame 为控制面壳文档发起纯音频授权（Windows Electron 的同形策略见 [design 23](./23-windows-support.md) §4）。当前文档、请求发起文档和 WebKit 报告的安全来源均经校验。匹配时返回 WebKit 的 prompt 决策，由 WebKit 和 macOS 处理用户授权。摄像头、音视频组合采集、子 frame 与右栏网页的采集请求均拒绝。应用包提供八种语言的麦克风用途说明，音频输入签名权限只授予 Swift 主应用。 [权限判定](../../../macos/Sources/DSHChamber/ShellMicrophonePermission.swift) · [主应用签名权限](../../../macos/entitlements.plist)

切换来源并显示新会话时，旧输入框保留草稿并卸载其输入活动座席。上游语音组件随之释放录音，中止在途转写，授权晚到时也会释放后来取得的音轨。打包时校验基础 `Info.plist` 和两种语言的 `InfoPlist.strings` 都包含非空的用途说明。 [输入活动补丁](../../../packages/renderer/scripts/vendor-interaction-patches.mjs) · [原生包组装](../../../macos/scripts/build-swift-app.mjs)

**被否方案**。应用直接授予网页录音会绕过 WebKit 的来源授权。原生壳另行录音并通过桥接传输会重复上游的采集和转写流程。仅隐藏旧输入框会让离屏录音继续进行。派发窗口失焦事件也会影响新来源的其他组件。

### 5.13 关闭页面与录制快捷键

主文档的快捷键捕获保留本次按下的物理键作为主键，另一个按住的键仅参与双键匹配。注册表按组合排序查找，未命中则尝试本次按键。屏上来源同步认领命令时，shim 才取消 WebKit 默认行为并阻止继续传播。消费回调只存在于同文档内，菜单和跨进程消息均不携带它。

命令消费按键后清空组合记录。双键组合的首键松开时仍交给原处理方，按住首键再次敲击第二键不会重复执行。组合重音符号及随后用于合成字符的按键交给 WebKit。未被命令消费的按键继续进入页面的固定按键序列，原生菜单事件仍重置序列。

**被否方案**。预先按字母排序并取首键作为单键会在连续输入时重复或漏发命令。统一取消原始事件会阻断编辑器的正常输入。捕获每个按键时都重置序列会让连续两次 Esc 无法停止回复。

默认 ⌘W 由屏上来源的快捷键注册表解析为 `page.close`，也遵循用户改键。「文件 → 关闭页面」向同一注册表派发该命令。命令优先处理所在的弹窗或右栏页签；没有可关闭的页面时，经可信壳文档的 A 桥调用窗口的 `performClose`，服从窗口关闭设置。「窗口 → 关闭窗口」直接执行已选窗口的关闭策略。右栏 WebKit guest 的按键及菜单动作按租约找到占位元素，经上游快捷键适配器以该页签为目标。 [键盘桥](../../../macos/Sources/DSHChamber/KeyboardBridge.swift) · [Swift-only 通道](../../../packages/desktop/bridge-swift-only-additions.json)

默认 ⌘R 和「显示 → 刷新当前页面」调用当前来源的 `page.refresh`。只有焦点页签仍有效且提供刷新动作时才执行。右栏浏览器按活动租约定位目标。输入框、终端或无刷新目标时沿用注册表裁决，绝不回退到整窗重载。「显示 → 重新加载整个窗口」没有默认快捷键，⇧⌘R 保留强制重载。默认 ⌘, 和应用菜单「设置…」调用 `settings.open`。这些页面命令的键位由快捷键注册表决定，AppKit 菜单只发命令。

录制器开启时，Swift 将当前主网页焦点收到的 Command 组合键直接交给 WebKit。shim 暂停常规快捷键和上述菜单命令，录制器继续收到物理按键。结束录制或壳文档失效时清除录制状态。sidecar 重启后，可信壳文档在桥恢复就绪时等在途录制请求结算，再向 Swift 重报最新状态。录制器如果已关闭，Swift 随即恢复原生快捷键。原生关窗请求被拒绝时，桥将失败返回给命令调用方。

**被否方案**。普通刷新无目标时重载整个窗口会让所有来源的前端重新初始化。为 AppKit 菜单固定登记 ⌘W、⌘R 或 ⌘, 会与用户改键后的页面命令争抢按键。仅在 DOM 中拦截录制按键无法阻止 AppKit 抢先执行菜单动作。sidecar 一断开就解除录制会让仍在录制的 Command 组合键触发原生菜单。

### 5.14 自动电脑操作的实时预览

用户启用自动电脑操作后，可在该插件的偏好设置中切换「显示实时预览」。预览偏好沿用上游默认值（开）。只有上游发起投屏并取得系统授权后才会产生画面。关闭预览不改变自动电脑操作的开关。上游继续管理目标窗口、屏幕录制权限、采集、浮窗交互和停止操作。

本机托管进程沿用 Web profile。sidecar 从实际启动的子进程取得 PID，经私有原生接口创建 Mach 接收端，只通过子进程 IPC 返回端点。接收端复用上游 Darwin 传输，按内核审计信息校验发送进程。宿主注入 `sharedTexture` 与 `desktopFrameReceiver`，由上游帧转发插件独占使用。子进程断连、退出或 sidecar 断开时释放接收端。

渲染器先订阅 `sharedTexture.onChanged`，再查询原生接收端。接收端晚到、退出或重建时，本机插件重新判定能力，旧查询的结果失效。原生接收端不可用或来源为远程时，只在自动电脑操作插件内关闭桌面预览入口，其他插件的快捷键服务不变。本机 `app-cast` 的显示适配器在独立作用域内复用上游 `adaptFrameForwardingBridge` 的通道快照和事件顺序。单帧错误交给上游诊断。同一通道的接收端由上游 `frameAttacher` 复用。浮窗卸载时释放图层并上报不可见，继续接收宿主的通道事件。通道关闭或事件流无法恢复时，`closed` 通知上游清理缓存，随后解除事件订阅。

预览浮窗通过 Portal 挂在文档根部，隐藏实例容器无法同时隐藏浮窗。本机 `app-cast` 仅在本机实例显示且 `sidebarRight.mounted` 与 `uiSession.adapter.current` 的会话一致时订阅该会话。其余时间，适配器只向该插件提供空的屏上会话。上游取消旧订阅并清空窗口和浮窗，卸载画面时释放原生图层。切回后重新监听后续窗口访问，不保证立即恢复上一帧。切换不影响后台自动操作。

`sharedTexture.frame` 接受能力查询、浮窗定位、虚拟指针和移除。渲染器在尺寸、拖动、遮挡和焦点变化时更新位置，连续采样仅覆盖浮窗归位和指针动画。中心点被普通元素挡住时记录该元素，移除它或其祖先后重新判断可见性。切换来源或页面不可见时立即隐藏图层，丢弃在途的旧定位和视口回执。WebKit 导航开始时暂时隐藏当前页面的图层，取消导航后恢复，页面退役时清理。

上游在 `app-cast.overlay` 注册 `cua-pointer`，用 CSS 计算轨迹、点击和减少动态效果。Metal 画面位于网页上方，渲染器按预览区域采样箭头、最多两个点击圈和拖动线段，Swift 在对应图层内绘制。指针只更新匹配当前文档、通道、挂载标识和视口代次的可见浮窗，不改变采集尺寸，也不触发系统输入。外观使用本机矢量图形。

Swift 按页面、接收通道和挂载标识管理图层，校验尺寸代次与帧序号，只呈现当前窗口流。画面从 IOSurface 经 Metal 绘入不接收点击的原生图层。每个浮窗允许一帧在 GPU 上绘制，另保留最新的一帧等候，替换时立即归还未提交的表面。GPU 读完才归还已提交的表面。帧数据不进入 JS 桥。

macOS 的 `build:sidecar` 从固定的上游源码编译两个 Node 原生模块，连同协议清单和许可证放入 `textures/`。源码模式可先运行 `node packages/desktop/scripts/build-textures.mjs`。Node 头文件默认取当前 Node 安装的 `include/node`，也可用 `DSH_NODE_INCLUDE` 指向头文件目录。SwiftPM 直接编入同一份上游 Mach 接收代码。升级时复核插件注入、浮窗结构、帧元数据与两端协议。上游若提供可直接在 WKWebView 使用的接收端，再评估退役适配层。

Windows Electron 的实时预览不走本节的 Metal overlay 路径：它按上游 Electron sharedTexture 传输实现（`dshDesktop.textures` + Electron sharedTexture API + win32 原生 addon）。**门控对偶**：远端实例 fail-closed 禁用 `shared-texture`/`frame-forwarding`/`app-cast` 并隐藏 CUA 预览偏好；本地实例仅在 Main capabilities（`supported`/`reason` + `ingress`/`hop` addon + `--frame-receiver-path`）齐全且探测完成后开放预览，`available` 与 `blocked.get()` 双包装（app-cast 捕获准入只看 blocked；不可用时 captures=0、captureUnavailable=0），每次查询触发 single-flight 重探，能力恢复/晚到或热替换 provider 经 `context.inject` 重新 gate + `loader/volatile-update` 通知，初始探测失败可恢复；真实 Cordis 集成测试覆盖；source-layout 开发宿主无 sharedTexture 注入为已知限制（design 23 §8 F27）；Windows 实机 GPU/D3D11/ANGLE/真实 app-cast capture NOT RUN。契约见 [design 23](./23-windows-support.md) §3/§8 F9。

**被否方案**。将 Chromium 的视频轨道写入器注入所有实例会把本机显示能力暴露给远端和其他消费者。逐帧经 JS 桥传位图会增加编码和拷贝开销。应用仅为本机预览提供独立的显示路径。在浮窗卸载时关闭接收端会丢失隐藏期间的关闭事件，重新挂载时也会复用已失效的通道。切换会话时调用 `dismiss` 会让宿主持续抑制该会话中同一窗口的预览，因此只在用户手动关闭时调用它。

## 6. 数据、状态兼容与共存

### 6.1 userData 目录

- 目录根：**`~/Library/Application Support/@dsh-chamber/desktop`**（`PackagedLayout.userDataDir`，纯函数由 Swift `PackagedLayoutTests` 钉住；`DSH_CHAMBER_SHELL_USER_DATA` 可覆盖，dev 用 `~/Library/Application Support/dsh-chamber-dev`）；sidecar 以 `--user-data-dir` 接收。
- 直拼点全集（参数化收口）：chamber-settings.json；runtime 基目录 = userData 本体（dsh-runtime 树在 `<userData>/dsh-runtime/…`）；stateDir = `userData/state`（localDshHome=state/dsh-home）；ssh-passwords.json；gateway-secrets.json；audit-log.jsonl；ssh-instances.json。
- 旧版遗留 `*.corrupt` 保留禁用、不主动清理。

### 6.2 bundle id 与存储隔离

- Swift 版 bundle id = `com.dshchamber.native`（`com.dshchamber.desktop` 是 Windows Electron 的 appId / AUMID；macOS Electron 与 Linux Electron 支持均已移除）；通知授权按该 id 重新请求（风险 R4）。
- **WebKit 存储隔离**：WKWebView 的 WKWebsiteDataStore 落 `~/Library/WebKit/<bundle id>/`；dsh web profile 的 launch-token 登录态在 WebKit jar 下的保持/重建属 P0 实测项（G 门）。
- 不迁移既有目录（避免改写/降级风险）。

### 6.3 互斥与单实例（flock）

- 同一 userData 根**绝不允许并发写者**（registry/凭据事务/runtime 树无跨进程锁）。实现（kernel-backed lock，不用 pidfile/mkdir stale 模式）：
  - **macOS Swift 壳**持 `<userData>/.dsh-chamber.lock` 的 **flock(LOCK_EX|LOCK_NB)**（O_CREAT|O_NOFOLLOW，0600，原子创建）；fd 常驻进程寿命，进程死亡内核自动释放——天然免 stale。
  - 文件内 pid/启动时间**只作诊断与 sidecar 复验**（不是仲裁依据——仲裁始终是 flock 本身）。
  - **防自锁**：sidecar 若在新 fd 上再 flock 会与 Swift 首锁互斥（flock 按 open file description 计）——复验 = 读锁文件记录校验父 pid，**绝不二次 flock**。复验语义：记录 pid 是持锁方（Swift 壳）的 pid，sidecar 是其直接子进程 → `record.pid === process.ppid` =「我方父进程持锁」放行；`record.pid ∉ {self, ppid}` 且该 pid 仍存活 =「另一 flavor/实例占用」→ loud `exit 3`（Supervisor 对 exit 3 走 fatal、不重启）；`record.pid` 已死 = 陈旧记录（flock 随进程死亡由内核释放）→ 放行。
  - 锁文件与秘密文件同纪律（0600、no-follow、原子创建）；已登记进根 `AGENTS.md` 秘密文件纪律清单。
  - **Electron 腿**：Electron Darwin 的 `O_EXLOCK` 实现已随 macOS Electron 移除，Linux Electron 已移除；Windows Electron 用 Electron single-instance ownership（`requestSingleInstanceLock`）与 L2 host-root/state-root 租约（[design 23](./23-windows-support.md) §2）。
- 与既有机制：RuntimeOperationFence/RuntimeWriterFence（进程内单飞，dsh-runtime/runtime-operation-fence.ts）与跨进程 flock 正交互补。
- **state 根写者租约（L2）**：与上方 app 实例锁（L1，`<userData>/.dsh-chamber.lock`）不同 scope——L2 的单一文件是 `<stateRoot>/owner.json`（桌面/CLI 默认 `<userData>/state/owner.json`；host-root 另取 `<userData>/owner.json`，`scope` 字段区分），契约模块 `packages/control-plane/src/state-root-lease.ts`：no-follow O_EXCL + 回读终验、身份核实的活持有者拒绝（结构化 `state_root_locked` + holder pid/flavor + 判定依据；记录带 `identity{machineId,bootId,pidNamespace,procStartTicks}`；Linux 上重启/pid 复用按陈旧接管，macOS/Windows 读不到 bootId/ticks（身份字段全为 null），只做「写于本次开机之前」的代际推断、同一启动内的 pid 复用保守锁定——见 [17-server-side-gateway.md](../gateway/17-server-side-gateway.md) §12 与 design 17 §12 的跨平台残差）、陈旧记录 rename 认领 + 字节/identity 证明、token+inode 精确 release（不匹配 `state_root_not_owner` 且绝不删除）、未知 `schemaVersion` fail-closed、同进程同根 `state_root_duplicate`。
- gateway 在首次 store 写之前取锁并把**同一 handle** 传 store/plane/runtime-manager（它们只 `assertCurrent`，仅顶层 owner 在其写者静止后 release）；**同一 state 根只有一个写者**，第二写者 fail-closed 退出 3（gateway/CLI/standalone 形态；确定性冲突，systemd 单元不自动重启，其余启动失败仍为 1），逃生口由单一 `resolveStateRoot` 承担（`--state-dir` > `DSH_<FLAVOR>_STATE` > `DSH_CHAMBER_STATE` > `~/.dsh-chamber`）。Swift 时序：壳先持 L1 flock → spawn sidecar → sidecar 取 host-root（L2）→ 装配期经 plane 取 state-root（L2，严格先于 `start` 的 reaper）；host-root 或 state-root 冲突时 sidecar stderr 输出 `state_root_locked` + holder pid/flavor + root 并以 `EXIT_STARTUP_FAILURE=70` 退出（Supervisor 按 fatal 不重启；70 是 sidecar 自己的分级，L1 目录锁的 3 另有所指）。

### 6.4 凭据与安全文件

- SSH 密码镜像（ssh-passwords.json v2 明文 / v3 带 `storage` 判别符）：endpoint-bound 0600；Swift flavor 写明文，Electron flavor 写出的 safeStorage 密文凭判别符逐字节保留、本进程不可解密时要求重录。
- gateway-secrets（v3，safeStorage|plaintext 判别）：Swift flavor 无 safeStorage → 新写一律 plaintext 判别 + 0600 原子写（既有诚实回退）；读旧 safeStorage 判别条目 → 解密不可用 → **保留文件与绑定、标记禁用待重录**（复用「legacy 保留禁用」语义；判别路径补单测 S1）。
- 静态加密按决策 7（Keychain 持随机文件密钥 + HostEdges encrypt/decrypt edge）设计，不在当前范围。
- **宿主鉴权 cookie 不落 WKWebView jar**：host browser-auth cookie 由控制面**只放内存**（`packages/control-plane/src/browser-auth-cookie.ts`；never persisted/logged/returned to renderer），代理响应剥离 `set-cookie`（`instance-proxy.ts` 的响应头白名单），主窗口 WKWebView 因此不持有 `dsh-auth-*`；上游当前 pin 的 Electron「按 hostname 清旧 cookie」修法在本壳没有对应宿主面。残余（**未证实**）= 远端实例页面或第三方插件对 `WKWebsiteDataStore.httpCookieStore` 的写入累积；验证 = 连续启动 N 次后读该 store 的 cookie 数是否随启动次数增长。

## 7. 更新（design 11 的 Swift 侧形态）

- Electron 腿（仅 Windows 现行）维持 electron-updater（GitHub provider；Windows = NSIS，[design 11](./11-auto-update.md)）；静默首检 15s，`focus`/`resume` 不绕过首检，focus 单源 = updater 的 `app.on('browser-window-focus')`；`error` 事件只处理安装/重启失败，check/download 失败由 promise catch + generation 投影，journal/打包前置/feed 版本校验见 design 11 §3；无原生腿时 sidecar headless 控制器 `noteActivity` 同一首检门（`lastCheckCompletedAt===null` 直接返回）且共用 schedule/journal（design 11 §3、design 23 §6）。
- **更新呈现投影**：`dshDesktop.updates`（Swift shim 与 Windows preload 同形）把内部状态映射为 checking/available/downloading/ready/installing/error；已知 `latestVersion` 的相位带 `version`；downloading 的 `percent` 取 `Math.floor`；error 的 `failure` = `failureKind`（仅 `check-network` / `download-network`）`?? failedOperation ??` 最近观察到的 active operation（`check`/`download`/`install`；Windows preload 与 Swift 同形，旧 sidecar `failedOperation` fallback 保留）；`downloaded` 映射 `ready`、`installing` 映射 `installing`（Windows Electron 与 Swift 都产生 installing）；`shell-ipc-update` 以 `installing`/`downloaded` 为 settling 相位、仅 `restartFailureText` 或相位离开该集合时 `disarmUpdaterQuit`；carrier 是子集（无 `channels`/`configurationError`）为既有 G-09 范围。
- **Swift 版更新链 = Sparkle 2（「D-1 选 B」）**：壳内 `AppUpdater`（`macos/Sources/DSHChamber/AppUpdater.swift`）持 `SPUStandardUpdaterController`，承担检查 → 下载 → 重启并安装。安装必须由 bundle 外 helper 完成（运行中的 .app 不能覆盖自己），更新包以 **EdDSA 公钥**（`SUPublicEDKey`）鉴权（与 Developer ID 签名/公证两回事：后者分发信任，前者更新通道鉴权）。
- **装配**：`Info.plist` 的 `SUFeedURL`/`SUPublicEDKey` 由 `build-swift-app` 的 `--sparkle-feed`/`--sparkle-public-key` 注入（占位符 `__SPARKLE_FEED_URL__` / `__SPARKLE_PUBLIC_ED_KEY__`）；任一为空 = 更新不可用（菜单「检查更新…」禁用，不声明 `--native-updater sparkle`）。`SUEnableAutomaticChecks` 模板常量 **true**：每次启动强制一次后台检查（S-37），此后 `SUScheduledCheckInterval=600`（固定 10 min；抖动/退避属**无原生腿的 sidecar 形态** `update-schedule.ts`，Sparkle 腿不消费其 `DSH_DESKTOP_UPDATE_CHECK_*` env；通道侧 env 只认 `DSH_CHAMBER_UPDATE_CHANNEL`）；scheduled 标准窗被壳内抑制（`SPUStandardUserDriverDelegate` 把展示权收回壳 → 相位进设置页），用户手动的「检查更新…」仍走标准窗。
- **最低系统版本**：Swift 原生壳 = **macOS 14.4**（`LSMinimumSystemVersion` 写精确 14.4；`Package.swift` 的 `.macOS` 只能写 major，故写 `.macOS(.v14)`，精确下限由 Info.plist 承担；两处一致由 release 策略测试钉住）。**为什么 14.4**：OS WebKit 的出货 bundle 在多处构造路径直接调 `Promise.withResolvers`，该 API 自 Safari 17.4 / macOS 14.4 才有（13.x 与 14.0–14.3 会构造期 TypeError）；不加 polyfill。
- **feed 必须 appcast**：Sparkle 只读 appcast（XML feed + EdDSA 签名），不消费 GitHub REST API 或 Electron 更新 feed（`latest*.yml`）；`SUFeedURL` 指向本仓 release 自带资产：稳定通道 `releases/latest/download/appcast-swift.xml`，beta 通道 `releases/download/appcast-swift-beta/appcast-swift-beta.xml`（滚动 tag `appcast-swift-beta`，每 beta `--clobber` 覆盖 ⇒ beta.N 见 beta.N+1）。
- **确认门的有界武装**：页面回答携带状态 revision（过期回答被拒，宿主在拒绝时重推当前状态供就地重试）；`{ok:true}`（quitAndInstall 已武装）后页面侧单飞门**最多保持 60s**，超时仍未退出即释放门并提示「安装没有在预期时间内开始」（`installing` 相位期间继续武装——安装中放开会触发第二次安装）；单次确认 invoke 另设 **15s 竞速**，仅在 15s 内**未观测到 `installing` 推送**且宿主不回包时释放并显示 timeout（不是取消/移除真实失败处理）；一旦观测到 `installing` 推送即取消该竞速、继续等宿主回答（不提前 resolve），超时后迟到的 resolve/reject 忽略；`installing` 推送保持武装，授权取消/失败或离开 `installing` 才释放门并允许重试；`restartTimeoutFailureStale` 仅清 timeout 类 actionFailure（真实失败/其他拒绝保留）；宿主的原生安装触发另设 30s 上限（壳不回应按拒绝回执返回，不把 IPC 挂住）。被否：永久武装（退出被取消 / 全屏未退 / Sparkle 静默失败时，按钮与提示双双钉死，用户既不能重试也不能消除）；仅靠失败推送释放（宿主不推就永远锁死，用户已实际撞上）。
- **Shell 分工**：壳声明原生更新器可用时检查也由壳承担——页面「检查更新」经 `updateNativeAction kind=check` 转 Sparkle，页面只消费壳推回的 `dsh-chamber:update-state-changed` 相位（checking/available/downloading/downloaded/installing/failed），不再发 GitHub Releases 查询；Electron 腿（仅 Windows 现行）无原生腿，保留 headless GitHub 检查。sidecar 清空 `installBlockedReason`，「更新 / 重启并安装」经 edge（`updateNativeCapability` / `updateNativeAction`）：`kind=check` → 壳内检查，`kind=download|install` → Sparkle 标准窗口（无「仅下载」公开 API），忙碌/未配置/未知 kind 如实拒绝；能力查询回 `{available, error}`，坏 feed/密钥不再「假装可用」（S-38/S-39）；无原生腿时仍回显「原生壳不支持自动安装」。
<a id="update-task-protection"></a>

- **更新装配**。`build-swift-app` 将 `Sparkle.framework` 嵌入 `Contents/Frameworks` 后签名。应用自动检查更新，下载由用户触发。
- **安装前任务保护**。Sparkle 的 `shouldPostponeRelaunchForUpdate` 暂停安装，Swift 从 `__host.updateTasks` 查询本地宿主。有在途工作时由 Swift 提示确认。确认后，sidecar 针对同一宿主关闭新 API 请求准入，等待已准入的请求完成，再复查任务。退出时可能安装更新、重启应用或恢复插件时，复查还包含定时提醒。发现未确认的任务类别、宿主换代、检查超时或缺少关闭能力时，取消操作并释放任务锁。
- **Windows Electron 对偶**：`authorizeInstall` / `before-quit` 与恢复框动作（退出/重启/安全模式/禁用插件）都经 `local-task-protection` 的 inspect / 确认 / prepare 承接安装前与恢复任务保护；用户取消返回 `update-tasks-cancelled` 并静默释放请求（不写失败行/不弹窗），见 [design 11](./11-auto-update.md) §3 与 [design 23](./23-windows-support.md) §6。恢复动作在更新待装/安装授权在途时拒绝并回恢复框显示 `recoveryWaitForUpdate`；`updateQuitExempt` 仅在 `installBlockedReason === null` 且（downloaded 或 installing 且 `updateInstallAuthorized || updateTasksPrepared || updaterQuitArmed`）成立；`before-quit` 快速放行包含 `updaterQuitArmed`（显式重启武装后不再进任务检查/确认，未授权/未准备 installing 不豁免）。`before-quit` 最终放行前以 `quit-update-race.ts` 重采样 updateDownloadReady/install-prepared：late 待装未准备则 reset 单飞并 `app.quit()` 重入一次完整 `inspect('quit', true)`/确认/prepare，二次仍竞态则 block + `showUpdateTaskRefusal('update-tasks-changed')` 保持/显示窗口，取消/失败/被取代分支复位 once guard；`inspect('quit', updatePending=false)` 失败后用户选 Force 的分支同样走 `finalizeAllowQuit(true)` 重采样（不再直接 `quitConfirmed`）；系统结束的 `superseded`/`resumeSupersededQuit` 既有豁免不变；SIGTERM/SIGINT 转 `app.quit()` 标准链，`confirmingQuit`/`updateInstallAuthorizeInFlight`/恢复在途记录 `pendingSignalQuit`（恢复在途信号另置 `recoverySignalQuitPending` 去重）并在取消/失败/superseded 后重走完整链（成功授权保留 pending、abort 回调 microtask 重放；成功武装由 before-quit fresh entry 消费不重复保护）；late-update block 优先重放 pending 完整链、重放仍 block 再 refusal；恢复侧在 confirm 后、prepare 前并清理后再采样 live 待装，非退出动作发现待装拒绝 `recoveryWaitForUpdate`，恢复退出清理链后以 `preparation.updatePending || livePending` 决定正常 `app.quit()`（exit 0 安装）或 `app.exit(1)`（极窄残余见 design 23 §8 F24）；恢复框不可用按 fail-closed 走清理链 + 释放租约 + exit；取消/失败回恢复框不硬退，`authorizeInstall` 与恢复动作互斥；默认项/Esc 与 Swift RecoveryDialog 的差异（Electron 落安全项；S-43 仅指退出确认框 Esc）见 §5.4 与 [design 23](./23-windows-support.md) §8 F16。
- **任务检查通道**。Swift sidecar 为本地 Node 宿主打开私有 IPC，宿主包复用上游 `quit-inspection.ts` 和 `update-tasks.ts`。安装态启动器将 `runProfile()` 返回的关闭控制器交给同一组监听器，兼容宿主包先加载和安全模式。只有完成复查且仍有效的任务锁能接受一次 `shutdown`。开始清理前，取消、断连或锁过期会恢复准入。开始清理后保持关闭。
- **宿主清理**。启动器先等待 dsh 的内存根入口（标识为 `include`，插件名为 `cordis:include`）卸载插件树，再调用 `shutdown.shutdown(0)` 释放根上下文和代理。未识别出该入口或其卸载方法时，由关闭控制器完成全部清理。卸载抛错时仍调用控制器，但不发送完成回执。两个阶段共用主动关闭的 10 秒上限。
- **停止确认**。宿主完成清理后发送带请求标识和任务锁标识的 `shutdown-complete`，写完 IPC 后断开并退出。sidecar 必须收到匹配的回执和零退出码，并由控制面确认[整个进程组已自行退出](../runtime/02-host-management-deployment.md#37-优雅停止)。Swift 准备请求和任务锁各限时 35 秒，覆盖请求排空 10 秒、主动关闭 10 秒、两次信号各 5 秒和通信开销。
- **失败恢复**。复查和停止期间禁止重新启动，成功后再保留 5 秒交给 Swift。若已证明本次停止的进程组消失，但清理回执或正常退出证据不足，sidecar 拒绝放行，记录等待耗时、回执与退出状态，并通过常规启动入口尝试恢复实例。原本已停、其他操作发起的停止、无法证明写进程已退出或 sidecar 正在退出时均不自动启动。
- **取消交接**。Swift 准备请求失败或 Sparkle 在 `willInstallUpdate` 前中止时，按本次令牌发送 `cancel`。5 秒过后，Swift 无权继续交接，但仍可取消并恢复同一次停止的实例。任何新的本地状态变化或下一次确认检查都会使旧令牌失效。恢复期间暂停新检查，重试必须重新确认。
- **被否方案（安装前检查）**。页面按钮无法覆盖 Sparkle 的菜单与恢复路径。`willInstallUpdate` 到达时安装已经获准，无法可靠取消。仅延长 sidecar 或 SIGTERM 的等待时间无法阻止 dsh 关闭控制器在 5 秒后强制退出。dsh 在清理抛错或超时时可能以零退出码结束，单凭退出码和进程组消失会误放行。
- **发布（增量更新）**：`SPARKLE_PUBLIC_ED_KEY` 注入 feed/公钥、`SPARKLE_PRIVATE_KEY` 签名 appcast；**单钥匙是发布 FAIL**，两钥匙都缺才是 loud 降级；stable 与 beta 的收件目录/feed 上传面完全分开（`generate_appcast` 按内嵌 `SUFeedURL` 分组，同目录会 `multiple appcasts found`）；**两个前缀是契约**：beta 期抄来的 final 走版本固定前缀 `releases/download/<stable-tag>/`，stable 刷新后的 final 走滚动前缀；stable `--maximum-versions 1`、beta 保留最近 3 条；delta 逐基线账目 + Ed25519 逐条真验签；`SPARKLE_DELTA_SOURCES` 默认 2、上限 5。
- **发布流程细节**（draft 顺序、同版本重跑字节比对、DMG 外层公证与应用票据、S-23 feed 合并、逐基线 FAIL 判据）单源 = [发布工作流](../../../.github/workflows/release.yml) 和 `scripts/release/`；发布前置清单见 [release-checklist](../../checklists/release/release-checklist.md)。

- **公开写入顺序**由 [release.yml](../../../.github/workflows/release.yml) 控制。Swift 构建只向版本草稿上传归档，最后上传 appcast。验证及各构建成功后，`finalize-release` 转公开。仅非演练且有签名 feed 的运行进入 `publish-swift-feed`。它核对公开版本与 release ID，重新校验归档签名，回读滚动归档后才替换 feed。首个 beta 创建滚动源，正式版只刷新已有 beta 源。
- **中断与重跑**由[滚动发布脚本](../../../scripts/release/feed/publish-native-feed.mjs)处理。合并前先检查现有滚动源或中断留下的备份。若 XML 损坏、缺少 beta 历史或版本字段格式无效，脚本停止写入。同名 zip 和 delta 内容一致则复用，冲突则停止。脚本先回读 `.next`，再把旧 feed 改名为 `.previous`，最后启用新 feed 并回读。两次改名之间可能短暂缺少公开 feed。启用失败时尝试还原旧名，中断后可重跑该作业恢复。重跑保护较新的同通道版本，并保留另一通道期间发布的正式版。
- **预览通道订阅（`betaUpdates`，设置页开关，纯用户偏好）**：更新通道只由用户偏好决定，与安装包版本后缀无关。`<userData>/chamber-settings.json` 的 `betaUpdates?: boolean`（缺省未设置 = 关；false = 明确关闭）持久保存；生效通道 = `DSH_CHAMBER_UPDATE_CHANNEL=beta`（恒最强，仅加 beta）或（本构建的两条通道 feed URL 可用且 `betaUpdates=true`）→ beta，否则 stable。两条 feed 都构建期注入（stable/beta 两种 native 构建都注入同一对 URL）：`SUFeedURL` 保持现状（发布链按归档内嵌 feed 分组生成 appcast，不得改烤值）、`DSHChamberStableFeedURL`（稳定 appcast，`releases/latest/download/appcast-swift.xml`）与 `DSHChamberBetaFeedURL`（滚动 beta appcast）由 `build-swift-app --sparkle-stable-feed/--sparkle-beta-feed` 注入，两条 URL 必须成对（只缺一个 = 装配 FAIL；都缺 = 旧构建，开关不可用）；`AppUpdater` 的 `feedURLString(for:)`：beta 通道 → beta URL，stable 通道 → stable URL（未配置则 nil 走 `SUFeedURL`，仅旧构建）。
- **beta 构建默认也是 stable 通道**：开关关闭时只收正式版（该系列 final 发布时版本更高，仍会被推送并自动收口）；打开开关一次后偏好持久，之后每轮 beta 都会继续收到。**季节性生命周期**：正式期里 beta feed 的最新条目就是正式版（S-23），订阅在正式期无副作用。**运行期生效**：设置变更经 settings-changed → 壳重读 `chamber-settings.json` → `applyBetaUpdates` 重算通道；变化时在空闲期发起一次后台检查（忙态 `resetUpdateCycle()` 延后），不弹 Sparkle 标准窗、不降级；发现单源不变（仍只有壳内 Sparkle）。**UI**：设置 → 通用 → 更新组仅在宿主能力事实 `betaUpdatesSupported === true`（Swift 原生壳且 stable/beta 两条 feed URL 均在构建期注入）时挂载一行「接收预览版（beta）更新」普通开关；false/缺字段（旧主进程、Windows Electron）整行不渲染，不显示恒禁用开关或「需要原生壳」类误导文案；`update` 未水合时开关禁用但不断言不支持；开关状态回读壳的生效通道。**边界**：beta 周期中途关闭开关只影响后续检查（不降级；已下载的更新仍按原相位安装）；跨通道切换通常整包下载（beta feed 的 delta 基线是 beta 构建）。**Electron Windows 腿不消费该字段**（其更新腿只认封签/`DSH_CHAMBER_UPDATE_CHANNEL`）。
- **shell-flavor 判别字段**：`dsh-chamber:info` 载荷带 `flavor`（`main.ts` 的 `hostFacts`；镜像面仍 4 标量），但共享 renderer 至今无消费者——UI 能力门（更新文案/重启安装按钮）实际由 `installBlockedReason` 与原生能力位驱动；字段保留备查（用前须补消费者与 preload.cts/global.d.ts 镜像测试）。
- **检查腿的宿主叶**：headless 控制器 `setState` 时逐个 listener 走 try/catch，推送腿抛错绝不反噬控制器（`update-headless.ts`）；sidecar-ctx 的 HostEdges 必须**显式**提供惰性 `disarmUpdaterQuit: () => {}`（`sidecar-ctx.ts` 的 `disarmUpdaterQuit`）——methodStub 把「缺失成员」变成调用即抛的 `sidecar-ctx-unavailable:*` 递归 stub（`sidecar-ctx.ts` 的 `methodStub`），省略会让首次「检查更新」抛错、checking 卡死；这是有意的惰性契约叶，不是死代码。

**公证**。发布流程向 Apple 提交 Developer ID 签名的外层 DMG，并核对日志覆盖磁盘映像和嵌套应用的签名哈希。DMG 由外层票据支持离线打开。等待公证时压缩应用到临时 ZIP，并读取更新所需的历史归档和 feed。应用装订并验证后补入票据并核对票据字节。票据带扩展属性或追加失败时，用已装订的应用重建 ZIP。Sparkle 签署最终 ZIP，对实际发布的 feed 逐条验证本版本 ZIP 与差分签名。发布前解包复核代码签名、票据和 Gatekeeper。 [Apple 打包指南](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution) · [Apple 公证流程](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

**Sparkle 差分与嵌套签名**。正式发布并行预取一个同通道历史 ZIP，并用 GitHub 发布资产的 SHA-256 校验完整下载。组装时仅检查两个独立 arm64 签名目标，即内置 Node 和 LibreOffice helper。用当前 Developer ID 证书及正式 hardened runtime、entitlements 参数对当前二进制的临时副本签名，省去探针的网络时间戳。历史文件须带安全时间戳、持有同一张叶证书、拥有同一完整 SHA-256 CodeDirectory 摘要，并通过指定证书的 `codesign --verify --strict`。命中后保留历史签名的原始字节，减少差分输入。缺少历史包、预取未完成或任一验证失配时，按正式参数重新签名对应文件。外层应用与 DMG 同样签名及公证。构建日志记录命中数与回退原因。差分阶段只有在 GitHub 当前资产摘要仍匹配时才使用预取 ZIP，并继续检查更新公钥、最低系统版本、构建号和差分签名。 [Apple CodeDirectory 说明](https://developer.apple.com/documentation/technotes/tn3126-inside-code-signing-hashes)

**Rejected alternatives（嵌套签名）**。按版本号、Team ID 或证书名称直接复用签名会漏过同版本载荷变更和同团队证书轮换。离线探针仅用于计算当前完整摘要。单通道预取与离线比较可以在常规组装和签名预算内完成，历史 ZIP 延迟会触发重签。

**Rejected alternatives（公证）**。分别提交应用和 DMG 会上传两份相同的应用代码，并让 DMG 的提交等待应用公证完成。把整包 ZIP 压缩留到票据就绪之后会延长发布关键路径。临时 ZIP 的内容由最终归档校验复核，票据元数据无法原样追加时重建。

**Rejected alternatives（滚动发布）** 在并行构建时更新滚动源会让已安装客户端提前看到尚未通过全部检查的版本。直接覆盖在线 appcast 还可能因上传中断丢失旧入口。采用版本公开后同步、归档回读和可恢复的改名步骤，代价是版本发布与滚动源可见之间存在时间差。

**Rejected alternatives（更新链）**：① 两通道共用一个收件目录——首个正式版原生包落地时必报 `multiple appcasts found`，否；② beta 腿下载最新正式版 zip 放进收件目录（S-36 旧做法）——每次 beta 多下 83MB，且 final 条目 URL 依赖可变的 `releases/latest`，改为从已发布 stable feed 复制条目；③ 用「放弃标记计数」精确复现 Sparkle 的 7/8 体积规则并硬 FAIL——合法的大改版会误红正式发布，改为标记存在即 loud 降级、无标记才 FAIL（签名失败另行硬失败）；④ 把 delta 期望逐条绑到每个基线——`--maximum-deltas` 与 branch point 会让合法放弃变成红，改为「最新基线精确 + 条数 ≥ 剩余基线数 + 账目守恒」；⑤ stable 保留多条历史条目——历史条目会引用 `releases/latest/download/<旧 zip>` 死链，改为 `--maximum-versions 1`；⑥ beta 降为 1 个 delta 基线——可省约 1m11s job 墙钟，但要求 beta 与 stable 一样保留双版本增量覆盖，不采纳，保留 2；⑦ 让 dmg 公证继续阻塞——3m47s 与 appcast 串行相加；让 app/dmg 两个提交真正并发——dmg 必须在 app 装订前生成，装订后重做 dmg 会使票据失效；把 dmg 拆独立 job——再付一次 runner 排队与产物传输。均否决，改为「dmg 后台提交 + verify 有界等待」。
**Rejected alternatives（beta 通道）**：① 让 beta 构建把 `SUFeedURL` 改烤 stable feed、再靠 delegate 切回 beta——发布链按归档内嵌 `SUFeedURL` 分组生成 appcast（`multiple appcasts found` 纪律），改烤值会让 beta 通道归档被按 stable 分组，风险远大于多注入一条 URL；② 保留「beta 构建 = beta 通道」（版本后缀入表）——用户裁决通道是纯偏好，beta 构建默认应只收正式版；③ 单 appcast + `<sparkle:channel>`——须改 appcast 生成/合并/校验，且每次 beta 都要刷新 stable feed。
**Rejected alternatives（安装前全屏准备）**：① 自定义 `SPUUserDriver`（方案 A）——16 个 required + 7 个 optional（其中 6 个 deprecated）、3 个 `NS_SWIFT_ASYNC` 桥接都没有编译证据，私有 informal selector 无法静态核，且要重接唯一更新链，否；② 子类覆写——`willInstallUpdate` 等协议方法未在 `@interface` 声明，覆写不可见，否；③ 只在 `willInstallUpdate` 退全屏——确认面已经过去，用户仍会在全屏里看到 Sparkle 窗，否；④ `downloaded` 即退全屏——打断用户且可复现，否。结论 = 设置行/页面安装动作前检测并退全屏（`FullscreenPreparation`，5s 超时以 `fullscreen-timeout` 拒绝），标准窗二次确认路径不在覆盖内。

**被否方案（nudge / 技术详情）**：为 nudge 另建自定义定时器/退避（与 Sparkle 调度器形成双权威，否）；把失败技术详情做成 dialog / tooltip / 新 wire 字段（违反 design 11 无弹窗，且上游 `technicalDetails` 是主进程独立字段、本仓只展开既有已脱敏 `error`，否）。

### 7.1 差异复核方法：可达性优先

双端差异复核顺序固定为**可达性 → 用户可见性 → 最小改动位置**（来源：open-in 复核，见 [deviations.md](../../progress/deviations.md) §6.1）：① 先查调用点/消费者（`grep "edges\.<member>("\`、A 桥通道消费者、host 包域使用者）；无调用点 = 潜伏差异，不进修复队列；② 只修「可达且用户可见」的差异，位置优先 `macos/`；③ 跨出 `macos/` 必须给出调用点证据：只有新增能力/通道/契约才动共享面，否则只登记；④ **契约面 ≠ 功能面**：`HostEdges` 有成员不等于用户路径有行为（`HostEdges` 25 个声明 = 24 个方法（含 2 个可选）+ `isPackaged` 属性；生产直调 18 个成员（含可选 `rendererPushResult` / `setBadgeAndWait`），加 `focusMainWindow` 由深链叶消费 = 可达 19；潜伏 6 = trayAvailable / setKeepAwake / openPath / showItemInFolder / setLoginItem / isPackaged；`launchApp` 已删除）。`SwiftEdgeHostLegs` 能力分三栏：**共享执行面（可达，必须与 Electron 逐字一致）**、**壳侧执行面（shell-internal/超集，不宣称共享契约）**、**潜伏契约面（保留形状，等第一个消费者）**。

## 8. 验证与测试

### 8.1 验证门（P0 判定：G1–G5 + C1/C2）

P0 判据与失败处置见 [原生验收](../../checklists/acceptance/gui-acceptance-checklist.md#42-原生桌面验收)。[日常门禁登记](../../../scripts/gates/registry/gate-surfaces.json) 覆盖源码侧的桥接、XCTest 和 Darwin 目录锁。[发版工作流](../../../.github/workflows/release.yml) 运行打包脚本套件，使用候选 .app 内的 Node、sidecar 和 Web 资源完成编译后冒烟与 N-1 至 N-7，缺件阻断发版。真实 DMG 和签名兼容性问题在发版或发版 dry run 暴露。

**被否方案**。普通 push 和 PR 另建一份 `--skip-node` sidecar 再做装配验收，会重复编译、拷贝和占用一台 macOS runner，且依赖构建机上的 Node。候选 .app 验收覆盖实际分发的 Node 和资源布局。

### 8.2 测试分层

分层与判据见 [gui-acceptance-checklist.md](../../checklists/acceptance/gui-acceptance-checklist.md) 与 `scripts/gates/registry/gate-surfaces.json`。

### 8.3 Swift 壳 v1 实施与双端 harness

E1–E21 按 §5 实现（E15 走 §6.4）；manifest 生成与三件锁步护栏（§4.4.3）；Supervisor 与启动序列（§3.3）；A 桥 shim 全通道对拍；双端 harness 冒烟（`swift-harness-driver`：node 集成测试拉起 Swift harness 断言真实窗口/桥，`loopback-http-test-server.ts` 同款思路）需 GUI 会话，验收按 [gui-acceptance-checklist.md](../../checklists/acceptance/gui-acceptance-checklist.md)。

### 8.4 发布产物装配与桌面集成（DMG / SwiftPM 资源 / 构建链）

- **发布产物装配**：DMG 拖拽引导由 `macos/scripts/dmg.mjs` 生成，Finder 写入 `.DS_Store` 并校验 ULFO（LZFSE）产物。SwiftPM 资源包形态由 `resourceBundleResourcesDir()` 收敛扁平，运行期 `ChamberResources.candidateURLs()` 兼容嵌套。构建链准备 primary runtime 和 Office 资产，由 `build:sidecar --require-*` 与 `build-swift-app` 验证装配输入。macOS CI 负责 Swift 构建、XCTest 与打包，Release 负责签名与公证。

CI 构建 Release XCTest 时保存本次 SwiftPM 发现的用例清单。执行阶段按测试类及其耗时权重分片，每个已发现用例均需完成一次。打包作业在 Swift 编译期间也构建 renderer 和 control-plane。正式发布在私有目录内装配并签名应用，DMG 直接读取权限为 0755 的卷输入子目录，确保挂载后其他用户也能访问卷根。公证和 appcast 准备完成后，应用移到 ZIP 的输入路径。本地构建可继续从现成应用经 `ditto` 制作 DMG。日志分别记录暂存、可写卷创建和压缩转换的耗时。

**Rejected alternatives（构建与暂存）**。重新运行 SwiftPM 发现会重复规划同一测试产物。制作镜像前临时移走应用需要在取消时恢复源路径。

- **键盘快捷键桥（pin 升级前对齐）**：官方 `dsh-client-shortcuts` provider 在 desktop 运行时要求 `window.dshDesktop.keyboard`（缺即构造期 `Desktop keyboard bridge unavailable`）。Electron 腿由主进程 `before-input-event` 产出规范化 input（命中组合才投递、`setIgnoreMenuShortcuts`、blur/导航复位），偏好经 `ShortcutPersistence` 落 `<userData>/keybindings.json`（0600 原子写）；Swift 腿在 documentStart 注入的 `dshDesktop` 里以主文档 keydown/keyup 归一化投递，revision 由会话内适配器持有，偏好经 chamber-settings 的 `shortcutsDocument`（`settings-get`/`settings-set` 的原始 JSON 文本，≤65536 字符（UTF-16 code units；ASCII JSON ≈64KiB））持久化、重启恢复——chamber-settings 的损坏纪律不因该字段把整份设置判 corrupt，shim 在 sidecar-ready（或 `info` 成功）后 hydrate，未 hydrate 不写（防默认覆盖磁盘）；`get`/`edit` 都在 hydrate 后再次校验 revision（落定换代不写旧快照）；快照 `status` ∈ loading/ready/unreadable、`error` ∈ read/invalid/future（页面据此区分默认与读坏）；`info` 全败时落 unreadable(read) 而非永久 loading；按上游 `parseShortcutDocument` 同严格校验文档（未知顶层键/profile 名/command id/binding 字形均判 invalid；`edit` 候选写前也走同一校验，坏 binding 不落盘）。`edit` 经 shim 内串行写队列（镜像上游 `ShortcutPersistence` 的 serialize）：后到请求在队内按已提交 revision 重判（同 revision 第二笔 → stale），不会丢更新。关闭页面、右栏 guest 与录制期菜单见 §5.13。普通子 frame 的原生按键归属仍见 §9.2。

Swift 文档启动脚本内嵌当前 pin 的 `@deepseek-ai/dsh-client-shortcuts/protocol` 偏好解析与编辑函数。桥接测试会从 pin 重建产物并核对生成块。重生成命令是 `node packages/desktop/scripts/sync-shortcut-protocol.mjs --write`。桥按屏上来源的命令目录检查编辑权限，改绑和恢复默认值都用上游函数计算生效键位。冲突时保留原配置和修订号。Node 检查偏好文档外层和长度后按原文持久化。设置桥确认写入后才发布新快照。

实际装配先按当前 pin 验证生成区，再在替换旧 `.app` 前把 SwiftPM 资源中的桥脚本与源码逐字节比对。拷贝后的资源也必须相同。`--skip-build` 复用同一份校验通过的资源。出现旧桥脚本时，重新构建对应的 SwiftPM 配置。

**Rejected alternatives**：不用 `<userData>/keybindings.json`（用户指定既有 settings 通道，且会新增一份独立于 chamber-settings 的持久面）；不新增 A/B 通道（`settings-get/set` 已在 manifest 内）。

**Rejected alternatives（偏好函数装载）**。由 renderer 动态加载会使偏好函数晚于 `documentStart` 可用。手写镜像需要随上游分别同步键码、文档版本和编辑操作的校验规则。只查资源文件是否存在会允许旧的 SwiftPM 缓存通过装配和签名。
### 8.5 实机矩阵（打包态全链 + W1–W7）

实机走查与 W1–W7 parity 判据见 [gui-acceptance-checklist.md](../../checklists/acceptance/gui-acceptance-checklist.md) §4.2；性能/体积 A/B 口径见 `scripts/perf/README.md`。

### 8.6 验收程序

按 [gui-acceptance-checklist.md](../../checklists/acceptance/gui-acceptance-checklist.md) §4.2 执行并记录证据；性能口径见 `scripts/perf/README.md`。

## 9. 风险与限制

- **R1 双业务源码漂移**：core 拆分后 Windows Electron 腿独立演进会让 Swift 版滞后。缓解：单 repo 单 core；host-edge 契约评审门禁；mirror + bridge-manifest 双锁步（含 `bridge-shim-surface.test.ts`）；同 tag 双壳发布。
- **R2 WKWebView 差异**：渲染引擎/权限模型/devtools 不同；无 backgroundThrottling/unresponsive 等价物（C1）；无网页 Notification 预拒绝 API；存储独立 jar（C2）。缓解：P0 先行证伪（G1–G5 + C1/C2），见 §8 实机列。
- **R3 Node 版本与架构**：单 Node 后不再有独立 sidecar Node pin——版本/摘要随 `primary-runtime-lock.json`（`nodeVersion`，§4.3），升级 lock 是全链路行为变更（payload node/托管 dsh/签名公证重验）；v1 为 arm64-only（x86_64/universal2 未出货，决策 6 剩余项）。
- **R4 通知授权身份变更**：新 bundle id → 用户需重新授权通知。
- **R5 目录并发互斥**：§6.3 flock 为仓库首个跨进程锁，协议需新定义（格式/诊断字段/双进程复验）；与进程内围栏正交。
- **R6 旧 safeStorage 密文迁移**：Swift flavor 首启遇旧 gateway 凭据不可解密——「保留禁用待重录」（S1 单测）。
- **R7 Swift 代码面安全评审**：桥护栏（§4.4.1/§4.4.2）是新信任边界；负例测试覆盖伪造 frame/超大帧/非协议流/伪造事件名/越 origin。
- **R8 更新密钥与回滚**：Sparkle 密钥/回滚面单独评审（§7）。
- **R9 维护负担**：Swift 壳新增一门语言/一条 macOS CI；需有人持续负责 Swift 侧。
- **R10 开发期双后端竞态**：Electron dev 与 sidecar dev 共享 cp 端口族 → 各自退避 + 端口钉死 + 独立 .dev-user-data。
- **R11 Swift 侧人手单点**：护栏规则集中 DSHChamber 单 target + Generated 产物减少手写面。
- **R12 manifest 解析脆弱性**：正则扫字面量会漏新写法 → 复用 mirror 解析函数 + 通道数守恒断言（数值以 `bridge-manifest.json` 的 `counts` 与测试为准，不手抄）。
- **R13 WKWebView devtools**：默认关；发布态由设置页运行期开关显式开启（§5.1.1），`#if DEBUG` 构建仅在无设置文件/文件级损坏（不动作）时保留开发便利的默认开。inspector 属信任边界。

**Rejected alternatives（架构调整）**：**装配保持两份**（main.ts 与 sidecar-ctx.ts 各自维护整套装配）：否决——去空白后 186 行逐字重复且已出现微差漂移；改为 `packages/desktop/host-assembly.ts` 的 `createHostAssembly(deps)` 单实现，两 flavor 只留各自 edge 接线（实测重复 186→3；差异全部经 `HostAssemblyDeps` 显式注入，体内零 flavor 分支）。**深链 scheme 放 shell-core、deep-link 反向 import**：否决——shell-core 顶层 `new BoundedVscodeIntentQueue(...)` 来自 deep-link.ts，反向 import 形成 ESM 值依赖环并命中 class TDZ；改为零依赖 leaf `deep-link-scheme.ts`，两侧比较收敛为 `isDeepLinkUrl`/`isDeepLinkProtocol`。**state 根沿用三把锁**（gateway `.gateway.lock` + `dsh-runtime/owner.json` + serve/standalone 无锁入口）：否决——三处语义不同，且无锁入口可与运行中 gateway 双写同一 state 根；改为单一 `<stateRoot>/owner.json` 租约模块（`state-root-lease.ts`，§6.3 的 L2），L1 app 实例 flock 保持不动（不同文件、不同 scope）。**把 Swift 布局锚点迁移与 R1/R2 同批做**：推迟——`PackagedLayoutTests.swift` 文本锁 sidecar-ctx 的七个助手与 `resolvePnpmEntry` 候选顺序，迁移属 macOS 实机门；本次保持锚点逐字成立（静态核对通过）。

### 9.1 A 桥导航与 sidecar 重启的时序契约

每个注入文档生成独立 `documentId`，与请求 ID 一起进入信封并由 Swift 回显。页面只接受同文档回执，避免重载后旧文档的 `id=1` 结算新文档的 `id=1`。B 桥调用按方法设置期限；导航只需丢弃旧文档回执，sidecar 退出会作废全部在途调用。新 ready 帧触发 `info` 再水化、通知监听重新握手与会话事实对账。WebContent 自动重载期间窗口标题显示本地化恢复状态，导航完成后清除。

**Rejected alternatives**：只用请求 ID 无法区分导航前后的重复编号；只重新读取 `info` 会让通知打开监听与事实基线保持在旧 sidecar 世代；把普通调用无限等待会让宿主重启后页面永久悬挂；用 `evaluateJavaScript("1")` 证明内容已绘制不成立，它只证明 JS 上下文应答。可见页的主动 rAF 心跳证明帧调度仍在前进，但 WKWebView 不向宿主暴露最终合成帧的提交游标；JS 与 rAF 同时正常而像素仍停滞时，宿主依旧无法单凭该探针自动重载。
**Rejected alternatives（恢复预算）**：把排定后被新导航取消的重载仍计入 60s 配额，会让零次实际重载也耗尽三次预算；取消时退还该次计数，并用排程代际阻断取消后迟到执行的 work item。

### 9.2 未对齐上游桌面能力面（登记）

本节是**已知未对齐 / 已收窄的上游桌面能力面**的 owning 登记（§4.5 审计表里「缺口登记 = design 25 §9.2」的指针指向本节；分类沿用 parity 口径 GAP/PARTIAL/INTENT/已注入）。上游锚 = 当前 pin 的 `apps/desktop/src`（逐文件清单见 §4.5）；「本仓形态」是现行实现或缺口形态，**不是**排期承诺。

| 面 | 上游锚 | 本仓形态 | 分类 |
|---|---|---|---|
| G01 账号登录闭环 | `account-backend.ts`、`welcome-backend.ts`（原生 PKCE + 本机回环回调） | [官方 web 登录](../decisions/0011-trusted-remote-account-login.md)由共享渲染器和 Node sidecar 承载。自动引导仅限本地。根回调固定交给本地 dsh。受信任的远端通过[独立回环端口](../control-plane/03-connections-proxy.md#35-远程登录回调)登录，凭据留在目标主机。两壳共用[账号菜单](../client/15-chamber-settings-page.md)并通过现有外开处理器打开授权页。 | PARTIAL（原生账户后端不采用，真实 OAuth 和 WKWebView 弹窗待实机验证） |
| G02 客户端元数据注入 | `client-metadata.ts`（构建期内联 `DSH_CLIENT_VERSION`，缺值即抛） | **已闭合**：构建期 define 注入同一键，值从已提交的运行时锁文件派生（`packages/renderer/scripts/dsh-client-version.mjs`） | 已注入（§4.5 client-metadata 行） |
| G03 诊断报告导出/取回 | `crash-report.ts`、`fatal-recovery.ts` | Swift 本地报告保留 10 份，从恢复框或帮助菜单在 Finder 定位。报告包含宿主异常链、WebContent 错误分类与原日志指引 | 已接入（§5.4） |
| G04 插件操作取证链 | `operation-{journal,history,report,report-job,report-worker}.ts`、`desktop-host/operation-diagnostics.ts` | Swift sidecar 保存最近 100 条本地操作及代次、丢失计数和结算字段 | 已接入（§5.4） |
| P04 下载百分比 / verifying | `update-coordinator.ts`、`update-presentation.ts` | Sparkle 不逐条上报百分比，相位表无 verifying | PARTIAL（§4.5 update-presentation 行） |
| P09 页面刷新 | `keyboard.ts`、`page.refresh` | ⌘R 跟随当前来源的页面刷新绑定，整窗重载独立。见 §5.13。 | 对齐（14 §D1） |
| P12 宿主启动结构化诊断 | `desktop-host/fatal-diagnostic.ts` | 安装态 Web 宿主经公开 profile 入口捕获启动失败，报告包含异常链、插件组成、缺失服务和观察到的提供者 | 已接入（§5.4） |
| P13 致命恢复动作集 | `fatal-recovery.ts`（禁用第三方插件 + 备份 profile patch） | Swift 恢复框支持本地 Web profile 备份与禁用、任务复查、失败后恢复连接和定位报告 | 已接入（§5.4） |
| P18 `dshDesktop.updates.open` 语义 | `preload-app.ts`（打开壳自有更新对话流） | shim 映射为一次 `update.check`（无消费者） | PARTIAL（design 05 §5 被否方案） |
| P20 残余：安装前全屏准备 | `update-window.ts`（`fullscreen-timeout`） | 设置行/页面路径已准备；Sparkle 标准窗二次确认路径未覆盖 | PARTIAL（§7 被否方案） |
| 更新配置失败面 | `update-configuration.ts`、`settings-file.ts`（配置不可读 → 挂起更新） | 无挂起态；失败经失败行 / 技术详情呈现（§7） | PARTIAL |
| 快捷键残余 | `keyboard.ts`、`keybindings.ts` | 普通子 frame 缺原生键盘事件来源标记。 | PARTIAL（§8.4） |
| Manage dsh Command | `command-{installation,management,manager-entry}.ts` | 不提供该产品面（用户自行安装 dsh） | INTENT（§1.2 非目标） |

**维护义务**：新增 / 关闭任一行时同步 §4.5 对应行的理由与 §4.6（若涉及手工移植面）；分类变化（GAP/PARTIAL → 已闭合）在本节就地改写并保留可复核锚（不写行号锚）。

## 相关文档

- [ADR-0002 swift-only-flavor](../decisions/0002-swift-only-flavor.md)（macOS 唯一出货 flavor 的历史架构决策；Windows 恢复见 [ADR-0007](../decisions/0007-windows-electron-reactivation.md)，macOS Electron 移除见 [ADR-0008](../decisions/0008-remove-macos-electron-keep-linux.md)，Linux Electron 移除见 [ADR-0009](../decisions/0009-remove-linux-electron-windows-only.md)）
- [electron-frozen.md](../../progress/electron-frozen.md)（Electron 范围登记、共享契约与保留面）
- [05-connection-manager.md](../control-plane/05-connection-manager.md) §7.4/§7.5（IPC 白名单、本地实例）
- [02-host-management-deployment.md](../runtime/02-host-management-deployment.md) §3.8（日志 sink 纪律）
- [14-sleep-background.md](../runtime/14-sleep-background.md)（关窗/托盘/唤醒）
- [19-notifications.md](../client/19-notifications.md)（通知投影与未读徽标）
- [11-auto-update.md](./11-auto-update.md)（Electron 更新链：Windows 现行）
- [gui-acceptance-checklist.md](../../checklists/acceptance/gui-acceptance-checklist.md)（实机走查程序）
- [deviations.md](../../progress/deviations.md)（双 flavor 差异与可达性纪律，历史参考）
