# @dsh-chamber/desktop

> **ARCHIVED（2026-11 用户裁决）**：Electron 入口与打包已**冻结归档**（不删除文件、可复活）：Electron
> 主进程 / 边沿 / preload 位于 `electron/`（`main.ts` / `electron-edges.ts` / `preload.cts`），Electron
> 打包与更新腿冻结。本包其余核心继续被 **Swift sidecar** 使用（`host-assembly.ts` / `shell-core.ts` /
> `node-edges.ts` / transport providers / `updater.ts` 的纯函数等），**不是归档面**。范围、共享契约与复活
> 清单见 [`../../docs/progress/electron-frozen.md`](../../docs/progress/electron-frozen.md)；归档目录说明见
> `electron/ARCHIVED.md`。

dsh-chamber 的 Electron 壳（v4 连接管理器形态，**ARCHIVED 冻结归档参考**——不删除文件、可复活；现行出货面是 Swift 原生壳）：单 frame 加载控制面 origin 上的 dsh 官方前端；归档的主进程承担正交目标/传输管理（`dsh|gateway × ssh|http`，其中 `dsh × http` 禁用 ⇒ 三种可达组合）、实例注册表、write-only 凭据事务与 IPC。

## 目录

- `electron/main.ts`（**归档**）— Electron 主进程入口：单窗口单 frame、control-plane 生命周期、Electron edge 接线（edges/dialog/safeStorage/tray/窗口）、退出清理与 IPC 注册点；宿主装配本体在 `host-assembly.ts`。避免并存一套未导入的 handler 实现。
- `host-assembly.ts` — **两 flavor 共享的宿主装配单一实现**（`createHostAssembly(deps)`：运行时启动前导 / 凭据存储 / gateway 会话 / transportManager / host 包 seed / `publishRegistryTransition` / runtime 启动事务宿主 / ctx / 启动尾部 / 回收腿）。`electron/main.ts`（Electron，归档）与 `sidecar-ctx.ts`（Swift sidecar）只保留各自的 edge 差异注入；差异全部在依赖参数层，装配体内无 flavor 分支。
- `ipc-events.ts` — IPC 通道名常量（`IPC_CHANNELS`，主进程侧单一来源；preload 重复字面量由 `test/ipc/ipc-surface-mirror.test.ts` 守卫）
- `control-plane-module.ts` — `@dsh-chamber/control-plane` 双路径门面（dev/测试 → workspace 源码；打包态 → `dist/control-plane/index.js` 自包含 esbuild 产物），导出 `createControlPlane`、共享协议工具（rpc-envelope / cordis-inserts）与 wire plugin-manifest 读算法（parsePluginManifest / readManifestVersion / isMaterializedValue）
- `update-headless.ts` — **Swift 现行更新控制器**（headless sidecar）：共享 `update-discovery.ts` 的有界查询 + 原生腿（Sparkle）check 转发、revision 护栏、idle 看门狗与可选 `update-journal.ts` 取证；Electron-free（只 import `updater.ts` 的纯函数）
- `update-schedule.ts` — 静默检查节奏单源（首检延迟 / 周期 / 失败退避 / 抖动常量，两 flavor 共用）
- `updater.ts` — **Electron 归档更新控制器**（设计 11；`update-headless.ts` 复用其纯函数）：stable 走 GitHub provider；beta 按应用自身版本自动锁定，经有界 Releases API 选择最高 canonical published beta 后切 exact-tag Generic feed（发现失败绝不回退 `latest*`）；静默检查（启动延迟 + 6h 周期）+ 状态机 + 用户确认后下载（autoDownload=false）+ 退出时安装；非秘密状态投影
- `electron/preload.cts`（**归档**）— 沙箱 preload 源码，经 contextBridge 暴露 `window.dshChamber`；运行时使用编译产物 `dist/preload.cjs`（见 `scripts/build-preload.mjs`）
- `renderer-trust.ts` — IPC 围栏（`createTrustedIpc`：sender/frame/origin 校验，语义不变抛 `ipc_sender_forbidden`）+ 渲染进程 URL 信任判定
- `transport-provider.ts` — TransportProvider 接口（来源无关契约：spec 校验 / 可选传输 argv / stderr 分类 / 可选 exec + verifyUp；缺省为无子进程的 direct-endpoint 模式，SSH provider 才拥有本地隧道）
- `transport-manager.ts` — 通用传输运行时：实例注册表 + phase 机 + 两段式重连（快速有界 jitter 退避突发 + 慢速周期重探）+ 环形日志 + 子进程监督 + 非秘密投影
- `ssh-provider.ts` — SSH transport：隧道（ssh -N -o ServerAlive… -L）+ 远端 systemd exec + child-scoped askpass leases + RPC 探测（经 control-plane-module 共享信封）
- `gateway-provider.ts` — HTTP direct transport + gateway 认证/SPKI/session；同一 provider 的 dsh 目标分支严格无认证
- `gateway-plugin-sync.ts` — gateway chamber host 包**供给**的唯一执行腿（自动 ready 边与手动 `desktop_gateway_plugin_sync` 共用）：读已提交注册记录、执行期目标绑定围栏（记录存在 + `transportGen` + 拨号绑定 url/transport/authority/spkiPin/socketPath + InstanceState 身份；不含认证头/`recordGen`）与 per-id 单飞；本地包读完后、GET 后、每个 PUT 后复验，失效即停后续写；任一 failed 且目标确有移动（recordGen/transportGen/拨号绑定）时该 pass 有界重跑一次；成功 pass 越过最后检查点后仅在 `transportGen`/拨号绑定/`InstanceState` 身份变化时重跑一次（`recordGen` 是读面快照代，不触发）。**只上传缓存，从不重启托管 dsh**：生效发生在下一次 spawn——专用显式入口是「重启 dsh」，自然启动/健康重启/激活事务的候选 spawn 同样装载；待生效由 gateway 的 `restartPending` 投影（design 21 §2.5/§6.2/§6.5）
- `ssh-config.ts` — `~/.ssh/config` 非秘密投影解析
- `chamber-settings.ts` — chamber 全局设置 holder（`chamber-settings.json`，原子写，`dsh-chamber:settings-*` 数据面）
- `notifications.ts` — 通知决策纯逻辑（validateNotificationRequest / decideNotification / claimNotificationDetailed，electron-free）
- `deep-link.ts` — 深链解析/VS Code 启动（electron-free 决策 + 主进程执行）；scheme 判定/大小写规范化的单源 = `deep-link-scheme.ts`（leaf：shell-core 与 deep-link 之间有既有 ESM 值依赖环，scheme 放任一侧都会命中 class TDZ）
- `pnpm-launcher.ts` — pnpm 入口候选集/顺序/选择（`bundledPnpmEntryCandidates` / `firstExistingPnpmEntry`）的单源（runtime 安装器与 sidecar 装配共用；绝不命名 win32 `.cmd`）
- `open-in.ts` — OpenInApp 注册表 + 六步 loud 执行管线（electron-free 决策 + 主进程执行）
- `plugin-sync.ts` — 插件**读面 + chamber 宿主包 seed** 纯逻辑：manifest 解析/行投影/spec 分类/远端 probe/seed（cordis insert 渲染与 wire manifest 读算法/掩码判据均经 control-plane-module 共享实现——打包态不引裸包名）。用户插件写面（apply/materialize/undo）已随 2026-09 C 分层裁决退役
- `scripts/bundle-dsh.mjs` — 将官方发布包 `@deepseek-ai/dsh` 安装为本地运行时（`vendor/dsh`）
- `scripts/build-control-plane.mjs` — 打包态将 `@dsh-chamber/control-plane` esbuild 打包为**自包含 ESM 单文件**（`dist/control-plane/index.js`，依赖全部内联，见下）
- `electron/electron-edges.ts`（**归档**）— Electron 的 `HostEdges` 实现（`createElectronEdges`）；Electron-only
- `scripts/build-preload.mjs`（**ARCHIVED**：Electron 打包腿冻结，保留为复活参考）— 将 `electron/preload.cts` 编译为纯 CJS（`dist/preload.cjs`；沙箱 preload 无 TS 类型擦除，`import type` 直接 SyntaxError，dev/打包统一用编译产物）
- `scripts/electron-dev.mjs`（**ARCHIVED**：Electron dev 冻结，保留为复活参考）— dev 编排：共享 Electron dist（每机器一份，worktree 共用，见 `scripts/electron-shared.mjs`）缺失时自动物化 → 按需构建 renderer/preload → 以进程组方式启动 Electron → 信号/退出时清理子进程
- `dist/` — 渲染层构建产物（由 renderer 包构建输出到这里，不在此提交）

## 依赖安装

> **ARCHIVED 提示（2026-11）**：Electron 二进制按需物化（`DSH_CHAMBER_ELECTRON=1` / `dev:desktop` 首启）
> 随 Electron flavor 冻结；默认开发/门禁不需要 Electron 二进制。下列说明保留为复活参考。

```sh
# 仓库根目录一次安装（pnpm workspaces 会把 @dsh-chamber/control-plane symlink 进来）
pnpm install
```

- pnpm install 默认不再下载 Electron 二进制（DSH_CHAMBER_ELECTRON=1 或 dev:desktop 首启时经 electron_mirror 物化；**Electron dev 已冻结归档，默认开发不需要该二进制**）。二进制是**每机器共享 dist**（见 `scripts/electron-shared.mjs`）：位于平台缓存目录、按 `<版本>-<平台>-<架构>` 分键（macOS `~/Library/Caches/dsh-chamber/electron/v43.4.0-darwin-arm64/`；Linux `$XDG_CACHE_HOME|~/.cache/dsh-chamber/electron/...`；Windows `%LOCALAPPDATA%\dsh-chamber\Cache\electron\...`），所有 git worktree / 重复 dev 运行共用同一份——每台机器每个 (版本, 平台, 架构) 只需下载解压一次，不再每个 worktree 各 ~300MB。旧流程遗留的本地 dist（electron 包目录内、版本匹配）会被自动复用（status=legacy，离线可用），`DSH_CHAMBER_ELECTRON_DIST` 可显式指向任意现成 dist 目录并跳过缓存。
- `@dsh-chamber/control-plane` 是工作区包，dev/测试态经 `control-plane-module.ts` 门面直接 `import` 工作区源码；打包态该门面改加载 esbuild 自包含产物（同一条 `electron/main.ts` 代码路径，归档面）。

## 运行

> **ARCHIVED 提示（2026-11）**：`build:desktop` 仍现行（Swift sidecar 复用其 control-plane / renderer 产物），
> 但 `pnpm run dev:desktop` 已从默认脚本面移除（Electron 冻结；复活命令见
> [`../../docs/progress/electron-frozen.md`](../../docs/progress/electron-frozen.md) §6）；现行壳入口 = macOS
> `build:sidecar` + `build:swift-app`。

```sh
# 编译到可运行产物（renderer 构建 + 控制面编译 + dsh 封装），仓库根目录执行：
pnpm run build:desktop

# ARCHIVED（Electron 冻结；复活参考）：
# dev 模式：renderer 产物缺失时自动构建，然后启动 Electron
#（可传 --build 强制重建 renderer 产物；Ctrl+C 退出时级联清理 Electron 进程树）
# pnpm run dev:desktop
```

### 打包为可分发的软件（**ARCHIVED**）

> `dist:desktop*` 已从默认脚本面移除，不再产出 Electron 安装包；下列命令保留为复活参考。

```sh
# macOS（产出 dmg + zip 到 packages/desktop/release/）
pnpm run dist:desktop:mac   # 仓库根目录：build:desktop + electron-builder --mac

# 其他平台
pnpm run dist:desktop
```

## 构建链

### bundle-dsh：dsh 运行时封装（scripts/bundle-dsh.mjs）

- **dsh 运行时 = 官方发布包**：脚本把 `@deepseek-ai/dsh` 以**精确版本**（版本单源 = `vendor/dsh/pnpm-lock.yaml` 的解析值）写进封装清单，再按**冻结**的 runtime 锁安装（hoisted 布局；换版本时先用 `--refresh-lockfile` 以 `--lockfile-only` 重解），装完跑 `bin.js --version` 冒烟（`DSH_CHAMBER_DSH_VERSION` 只接受精确 semver 做显式升级验证，拒绝 `latest`/range/URL；`--force` 仅刷新当前精确版本）。这个 pin **只约束桌面应用内嵌的本地 runtime，不约束远程实例版本**；各远程可独立升级，连接时只检查所需协议能力是否兼容。发布包自带完整插件依赖图 + 已构建 lib，**不克隆源码、不 tsc/tsdown 构建、不需要 tsx**。
- 构建工具固定为根 `package.json` 的 `packageManager` 指定的 pnpm；PATH 不匹配时自动以
  `npx --yes pnpm@<同一版本>` 兜底（版本从 `packageManager` 读取，不手抄），不解析浮动 major tag。
- pnpm 11 两个坑（bundle-dsh 已处理）：① 默认拦截依赖构建脚本 → 生成的 `pnpm-workspace.yaml` 用 `allowBuilds` 白名单放行 node-pty/koffi/protobufjs/@google/genai/@deepseek-ai/dsh-subprocess-local（原生模块）；② 默认发布年龄策略可能过滤指定版本 → 临时 workspace 使用 `minimumReleaseAge: 0`，但输入仍必须是精确 semver，不引入浮动解析。
- **安装后清理运行期不需要的内容**（`pruneRuntimeArtifacts`）：node-pty 的构建源料（deps/third_party/src/scripts/typings/binding.gyp）与**异平台**预编译归档——运行时按 build/Release → build/Debug → `prebuilds/<platform>` 顺序加载，因此**保留当前平台的 prebuilds 子目录**，只删其余平台；mistralai/openai 的 TS 源码/示例/测试；全树 `*.d.ts`/`*.d.cts`/`*.d.mts`/`*.map`；文档/许可/测试类文件（`*.md`、README/CHANGELOG/LICENSE、`*.test.*`）——**例外：`docs/`、`skills/`、`references/` 下的 Markdown 保留**（任意深度、目录名大小写不敏感；三面内的 `test`/`examples` 等附属物目录仍整目录删除）：`docs/` 是插件管理器 bundle 详情页在运行期要读的 locale `meta.detail` 指名文档，`skills/` 是技能正文、`references/` 是技能参考文档（两者只能从包内相对路径读到，裁掉即技能装载 ENOENT）。`bundle-dsh` 在 prune 前后核对声明目标的详情文档与 `collectRuntimeSkillFiles()` 收集的技能面 Markdown：**删掉即封装失败，技能面为空同样失败**（`judgeRuntimeMarkdownRetention`）。正确性由安装后冒烟与上述核对兜底。
- 控制面 spawn 入口统一为 `<node> <workspace>/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web`（`resolveDshEntry` + `resolveNodeExecutable`，spawn-dsh.ts）。node 可执行不假设在 PATH 上：Electron 主进程（**归档**）内用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`（另前置 `--expose-internals`，dsh loader 需要），纯 node 环境用 `process.execPath`，兜底 PATH 搜索——打包 App 从 Finder 启动时 PATH 极简，裸 `spawn('node')` 会 ENOENT。
- 封装完成后 `vendor/dsh/package.json` 记录实际解析到的精确版本（`dependencies["@deepseek-ai/dsh"]`）、封装平台（`dsh.platform`）与裁剪规则版本（`dsh.pruneRevision`）；已封装且**平台、版本与裁剪规则一致**时再次 bundle 跳过（跨平台复用会打进错误平台的原生二进制，自动重封装；裁剪规则一变也重封，旧规则裁出的树不会被当成已完成），`--force` 刷新当前 pin。重新封装期间保留 last-known-good 目录；只有安装、裁剪、版本核验与 smoke 全部通过后才交换目录，交换失败自动回滚，进程中断后的下次运行会恢复备份。

### build:control-plane：打包态控制面打包（scripts/build-control-plane.mjs）

- `build:desktop` 先执行 `build:control-plane`（① `tsc -p tsconfig.control-plane.build.json --noEmit` 编译闭包校验；② esbuild 打包 `packages/control-plane/src/index.ts` 为**自包含 ESM 单文件** `dist/control-plane/index.js`）。**（ARCHIVED）** 默认 `build:desktop` 不再调用 `build:preload`（`electron/preload.cts` → `dist/preload.cjs` 属冻结打包腿，保留为复活参考）。
- 打包态 `electron/main.ts`（**归档**；经 `control-plane-module.ts` 门面，打包分支走相对入口 `./dist/control-plane/index.js`；sidecar 装配同路径）条件导入该产物；开发态仍走 workspace 符号链接零构建直接运行源码（`pnpm run dev:desktop` 不需要编译步骤；**该 dev 流程已随 Electron 冻结归档**）。
- 原因：Node 类型擦除不覆盖 node_modules，workspace 包的 raw TS 无法在 asar/装配目录内运行；而**逐文件 tsc 产物会残留裸说明符**（如 `@dsh-chamber/dsh-chamber-wire/plugin-manifest`，打包树里解析到 node_modules 下的 .ts → `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`；sidecar 装配目录没有 node_modules → `ERR_MODULE_NOT_FOUND`）。因此打包必须把 workspace/运行时依赖**全部内联**（与 gateway dist 同规；`ws` 的 CJS 内建 require 由 createRequire banner 承接）。构建脚本在产物上断言「只含 `node:` 说明符」，`scripts/control-plane-freshness.test.mjs` 对既有产物重复同一断言与保鲜标记检查。沙箱 preload 没有类型擦除，必须预编译为纯 CJS（`electron/main.ts` 优先加载 `dist/preload.cjs`，`electron-dev.mjs` 缺失时自动编译）。

### electron-builder 配置要点（packages/desktop/package.json 的 `build` 键）（**ARCHIVED**）

> Electron 打包冻结；本节保留为复活参考。`build.files` **已含** `electron/**/*.ts` / `electron/**/*.cts`
> （与 `packages/desktop/package.json` 一致），复活时只需核对、不再补 glob；根 `tsconfig.json` 默认不含
> `electron/**`（有意不让冻结类型检查反向绑定共享契约改动），复活按需加回（见 electron-frozen.md §6 第 4 步）。

- `files` 只收主进程/预加载/transport/settings/plugin-sync 源文件、package.json 与 dist（vendor 与 scripts 不进 asar；`node_modules/@dsh-chamber/control-plane` 显式排除）；`vendor/dsh` 经两个精确的 `extraResources` FileSet 拷入产物：根 manifest/lock/workspace 文件一组，`vendor/dsh/node_modules` 作为独立复制根一组（electron-builder 会无条件忽略任一 FileSet 根下名为 `node_modules` 的直接子目录，不能只复制 `vendor/dsh`）。`afterPack` 在生成 DMG/ZIP/NSIS 前校验 dsh package manifest、版本与目标平台，缺失/漂移直接使打包失败；暂存树和交换备份不会进入产物。
- `electronLanguages: ["en-US", "zh-CN"]` 裁剪 locales；mac 腿另有 `build.mac.electronLanguages: ["en","zh_CN"]`——`zh-CN` 匹配不到实际目录 `zh_CN.lproj`，app-builder-lib 会静默删除中文 `locale.pak`（S-47）。
- **更新 feed（设计 11 §6）**：stable 使用 package 默认 GitHub publish 配置且只产 `latest.yml`/`latest-mac.yml`；SemVer beta 使用独立 `electron-builder.beta.yml`（经 `electron-builder.base.cjs` 继承同一 files/signing/runtime 配置）且只产 `beta.yml`/`beta-mac.yml`，发布策略测试同时做另一通道缺失断言。mac target 增加 `zip`（electron-updater mac 需要，dmg 保留首装）；`nsis.differentialPackage: false`（Windows 无 exe blockmap，更新全量下载）。`--publish=never` 不生成 update-info yml。
- **公开 release fail-closed**：正式 macOS 缺少五项签名/公证凭据时在任何 Release mutation 前阻断；构建后必须通过 Developer ID、公证、stapler 与 spctl 才能公开 finalize。dry-run 即使正式 secrets 已配置也强制清空签名/Apple 环境与 `GH_TOKEN`，只产 ad-hoc 包，且不创建/修改 Release、不上传资产。Windows 首版未签名，SmartScreen 是明确让步（设计 11 §7）。

## 主进程（**ARCHIVED**：以下为 Electron 主进程的归档参考；共享契约见 AGENTS.md / electron-frozen.md）

### 单 frame

- `BrowserWindow` 1280x800，`loadURL` 控制面 origin（`http://127.0.0.1:<port>`，默认 17500）；webPreferences 无 `webviewTag`——N-ctx 是同窗口内 ctx 切换，不是 webview 嵌套。右栏 Browser 的面板内容由 Swift 壳的每 tab 子 `WKWebView` guest 承载（design 28 v3 / [ADR-0004](../../docs/design/decisions/0004-swift-guest-per-tab.md)），不是 Electron `webviewTag`/iframe 载体。
- `contextIsolation: true`、`nodeIntegration: false`，默认 sandbox。

### 控制面

`createControlPlane({ stateDir: <userData>/state, dshWorkspacePath })`：`stateDir` 固定为 `app.getPath('userData')/state`；`dshWorkspacePath` 为 dsh 工作区解析结果（打包态 `<resources>/vendor/dsh`；开发态环境变量 `DSH_CHAMBER_DSH_PATH` → `<repoRoot>/ref-dsh` → `<pkg>/vendor/dsh`；找不到时为 null，控制面内部回退到默认解析）。port 默认 17500、host 默认 127.0.0.1，start 后经 `controlPlane.port` 读取实际绑定端口。**dev 隔离**：`electron-dev.mjs` 以独立 `--user-data-dir`（`packages/desktop/.dev-user-data`，gitignored）启动，且 dev 模式控制面端口从 17520 起**自动退避到首个空闲端口**（多 worktree 并行 dev 各占各的端口；`DSH_CHAMBER_CP_PORT` 可固定覆盖；退避区间全占时回退系统临时端口）——与运行中的打包版实例（共享同一应用名 `@dsh-chamber/desktop` → 同一 userData 与单实例锁、占用 17500）互不冲突；renderer origin 始终取自实际绑定端口（`controlPlane.port`），无硬编码地址。dev 的注册表/密码/状态独立存放，绝不触碰打包版线上数据。本地 dsh 的**起始端口默认 17510**（spawn 失败逐次 +1，最多 5 次）；`DSH_CHAMBER_DSH_PORT_BASE` 可覆盖它——dev/验收实例与在跑安装并存时用它避开 17510..17514 的 `connection_busy`（非法值 loud 一次后回落默认）。

### transport-manager + providers（transport-provider.ts / transport-manager.ts / ssh-provider.ts / gateway-provider.ts）

- **来源无关运行时**：目标 kind（`dsh|gateway`）与 transport（`ssh|http`）正交；provider 按 transport 注册。`buildStartArgs` 缺省 = **direct endpoint 模式**（无子进程，运行时探测 `probeTarget()`、暴露 `endpointUrl()`）。
- **SSH 隧道**：`ssh -N -o ServerAliveInterval=30 -o ServerAliveCountMax=3 [-p <sshPort>] -L <localPort>:127.0.0.1:<remotePort> <user@host>`；localPort 由 `net listen(0)` 分配。dsh 目标以统一身份链（链表单源 = `@dsh-chamber/dsh-chamber-wire/host-identity` 零依赖叶子：current → previous 固定小体积 boolean；两臂都 404 时才回退 legacy `session/list` 作 signature 证据，任一 200 坏形状即 terminal）握手；gateway 目标以认证后 `/chamber/runtime/status` 固定 marker 握手，使 managed dsh blocked/down 时恢复面仍可达。gateway tunnel 的 HTTP Host/session authority 固定远端 `127.0.0.1:<remotePort>`，绝不复用 SSH alias。非目标服务均显式失败，绝不呈现假 ready。
- **phase 机**：`idle → connecting → ready ⇄ degraded → error`，**两段式重连**：快速**半开 jitter** 指数退避突发（保留下界 0.5×、上界 1×，多实例/唤醒后错峰；至多 5 次 ≈31s）+ 突发耗尽后落 error（诚实红态）但进入**慢速周期重探**（已连接隧道掉线后的 90 秒内，默认以 12 秒为慢探基准。窗口过期或冷连失败耗尽后以 60 秒为基准，尝试次数无上限——瞬时故障是时变的，「放弃」绝不停摆，条件修复自动恢复；手动 connect/disconnect 取消在途重探）。认证失败置 `requiresUserAction`，**终态默认不自动重试**（用户须修复凭据/host key；provider 显式 `terminalRetryable` 的升级窗口为例外）。**确定性验证失败默认免重试**：`verifyUp` 的 `terminal` 分类——目标应答了但证明不是（兼容的）dsh → 第一次失败即 error 终态；**唯一例外**是 provider 显式声明的 `terminalRetryable`（仅“远端 dsh 版本/身份不匹配”的滚动升级窗口），按滚动升级窗口上限慢重探（具体档位由 packages/desktop/transport-retry-timing.ts 承载，不在此列）并保持红态提示；凭据/配置拒绝（gateway 401/403/421、口令拒绝）永不重探。慢探延迟带 ±20% 抖动；post-KEX 认证/转发建立允许一次性就绪窗口延展。投影的 `userActionKind` 区分终态类别（`'auth'` = 传输层认证/主机密钥/spawn；实例层确定性失败按 provider `failureKind` 细分：`'instance-auth'` = 远端 dsh 的 browser-auth 401——SSH 隧道正常、应改用 Gateway 接入；`'endpoint'` = 版本过旧/非 dsh 应答——SSH 隧道本身正常，连接设置页展示实例提示而非 SSH 认证失败提示；gateway 目标 401/403 保持 `'endpoint'`，由 `spec.kind` 分支给 gateway 文案，杜绝误导）。子进程监督 per-child：SIGTERM → 宽限后 SIGKILL。 [网络恢复 §3.1](../../docs/design/control-plane/27-network-io-resilience.md)
- **远端 systemd exec**：`ssh user@host systemctl <action> -- <serviceName>`——固定参数数组 spawn（**无 shell**，`--` 终止 option 解析），serviceName 先过白名单 `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`（首字符必须为字母或数字）再执行；有界超时（`execTimeoutMs`，默认 15s）；失败写入实例环形日志并作为错误结果返回（响亮，绝不吞掉）；认证失败复用 `AUTH_FAILURE_PATTERNS`，只经结果错误显式返回（**不写隧道终态**）。结果按需写入状态投影的 `serviceActive`（不轮询）。`systemctl` 默认目标为远端 system 级 unit 管理器。
- stderr 按行缓冲后脱敏 + 终态认证判定（跨 chunk 不绕过）；每实例环形日志（约 200 行）。
- **可选密码认证**（design 05 §8 例外，明文文件兜底——用户决策）：密码只在主进程内存 + `<userData>/ssh-passwords.json`（schema v2：password + SSH endpoint binding；no-follow/普通文件/inode 校验、读前收紧 0600、原子写）。非空 legacy v1 无可信 binding，唯一 `.unbound-*` 保留并禁用至重录。askpass helper 位于每进程 `mkdtemp` 私有 0700 目录，复验 uid/type/inode/mode，O_EXCL 创建且完整 fsync 后才设 0700；历史共享 tmp 目录永不写入，EPERM/异主 fail closed。每个 tunnel/systemd/run child 独占 helper lease，只有真实 exit/error/spawn-fail 才释放；disconnect/removal/clear 请求 purge，但仍在途的 lease 延迟至引用归零，崩溃残留由下一启动回收。元数据与 SSH password/gateway token/password 由 `desktop_ssh_save_connection` 在主进程 crash-safe 提交；renderer 不读旧秘密。Gateway token 限 32–4096 visible ASCII，Gateway 登录密码允许 12–1024 Unicode JavaScript 字符。`sshPasswordSupported()`（非 win32）为 false 时显式拒绝。
- **Gateway session / SPKI 门**：Cookie key = 网络 origin + `Host` authority + 稳定 connection-id/target scope，localPort 不代表 ownership；scope invalidation 的 generation 在登录、Cookie probe、Bearer fallback 与 401 relogin 每次 await 后拦截迟到结果。session provider 六个 hooks 必须 all-or-none；当前 generation 的 `cookie|bearer` proof 门控 ready 注册，缺失时 fail closed。refresh arm/disarm/dispose 另提升按 id epoch，并在提交前复验凭据、URL、pin、authority 与 scope。Gateway+HTTPS 配置 pin 时，登录/探针在 peer SPKI 匹配前不 `write/end`、不发送凭据或 body；control-plane 的 HTTP/WS 反代遵循同一零应用字节门。

### 实例注册表

`<userData>/ssh-instances.json`，核心字段：`{id,label,kind,transport,host,user,sshPort,remotePort,serviceName,remoteDshHome,insecureHttp,spkiPin}`；kind=`dsh|gateway` 是目标，transport=`ssh|http` 是机制，旧 kind 载入时迁移。凭据不进注册表，只投影 `sshPasswordSet/tokenSet/passwordSet/secretStorage`。SSH mirror schema v2 与 gateway mirror schema v3 分别持久化 endpoint/target binding，读取/注入时复验当前 registry；secret→registry 崩溃窗口 fail closed。元数据白名单、原子写、损坏保留、重复 id 首胜都在核心强制。`serviceName`/`remoteDshHome` 等 live+exec identity 编辑会提升 transport generation 与 `execEpoch`，先撤销旧传输/重连/探针及 exec child（SIGTERM→SIGKILL），再按旧状态决定是否以新参数重启；多步 exec 下一次 spawn 和迟到日志/投影/结果均复验 generation。

### ~/.ssh/config 发现（ssh-config.ts）

主进程读取 `~/.ssh/config`，**只投影非秘密字段**（alias / hostName / user / port）；IdentityFile、ProxyCommand、密码等一概不进投影。手写行解析（无依赖）：大小写不敏感、`#` 注释与双引号参数、续行折叠（保留内部空白）、通配符 Host 跳过、多别名展开、`Match` 块整体跳过、文件头全局 User/Port 作为条目默认（first-obtained-wins）、端口仅接受十进制。文件缺失 = 空集（ENOENT）；不可读 = 响亮 `{error}`，绝不静默为空。ssh stderr 含密钥/口令路径的行在入环形日志前**脱敏**（`redactSshStderr`，design 05 §8）。

### 运行数据位置

- **打包态**：`userData = appData + app.getName()`；`app.getName()` 取 package.json 的**顶层** `productName`、其次 `name`。本仓顶层没有 `productName`（`build.productName` 只命名 .app/DMG）→ 目录名是包名：macOS `~/Library/Application Support/@dsh-chamber/desktop`（2026-09 实机核实；Windows/Linux 同推导）。Swift 壳同根（`PackagedLayout.userDataDir`，由 `chamber-lock.test.ts` ⑦ lockstep 断言钉住）。
- **dev 态**：`electron-dev.mjs` 显式传 `--user-data-dir=packages/desktop/.dev-user-data`（gitignored）——**dev 与打包态目录不同、状态互不共享**（注册表/密码/目录各自独立）。
- userData 下内容：`ssh-instances.json`、`ssh-passwords.json`（schema v2 binding）、`gateway-secrets.json`（schema v3 binding；safeStorage 优先、诚实 0600 plaintext fallback）与 `state/`（Electron 自身缓存为归档参考）。
- **不在 userData 下**：askpass 助手位于 `os.tmpdir()/dsh-chamber-ssh-<pid>-<random>/`；独立控制面默认 `~/.dsh-chamber` 或 `$DSH_CHAMBER_STATE`。

### IPC 清单（preload 白名单）

| 通道 | 方向 | 说明 |
|---|---|---|
| `dsh-chamber:info` | invoke | `{controlPlaneUrl, dshVersion, version, platform, flavor}`（4 标量为页面暴露面；flavor = E2 有意保留的零消费者字段，preload 不镜像、页面无消费者，用前须补消费者与 preload/global.d.ts 镜像测试。不向 renderer 暴露本机工作区/状态目录） |
| `desktop_ssh_instances_get` | invoke | 实例列表 |
| `desktop_ssh_instances_health` | invoke | 注册表**加载**健康位 `{degraded, reason?, rosterIncomplete, droppedCount?}`：损坏保留为 `*.corrupt` 后空启动（或 live 缺失而副本仍在）时 `{degraded:true, reason}`（F13）；JSON 数组内条目被丢弃（`validateSpec` 拒绝 / null 非对象行 / 重复 id 首胜）时 `{degraded:false, rosterIncomplete:true, droppedCount:N}`（V5-A，合法行照常安装/可见）；健康完整为 `{degraded:false, rosterIncomplete:false}`；`droppedCount` 仅随 incomplete 出现，旧生产者缺字段按 false/0 读。degraded 与 incomplete **同档**关死 renderer durable 剪枝门，incomplete 期间 `compensation` 也跳过落盘；一次无丢弃成功 load 或 `save_connection`（authoritative）重建后恢复 |
| `desktop_ssh_save_connection` | invoke | add/edit/非空凭据写唯一入口；元数据 + 三类 write-only 凭据的主进程 crash-safe binding/补偿事务，旧值不返回 renderer |
| `desktop_ssh_delete_connection` | invoke | 精确 id-addressed 删除；先断开/撤销 exact-scope session/清凭据，再删 metadata；不存在 id 为幂等 no-op |
| `desktop_ssh_set_password` | invoke | legacy clear-only：仅接受 '' / null 清除 SSH 密码；非空写必须走 save_connection，未知 id → `{error}` |
| `desktop_gateway_set_token` / `desktop_gateway_set_password` | invoke | legacy clear-only：仅清除单个 gateway 凭据维度；非空写必须走 save_connection |
| `desktop_ssh_config_list` | invoke | `~/.ssh/config` 非秘密投影 `{hosts:[{alias,hostName,user,port}]}` 或 `{error}` |
| `desktop_ssh_connect` | invoke | 启动/重启隧道 |
| `desktop_ssh_disconnect` | invoke | 停止隧道（SIGTERM → 宽限后 SIGKILL） |
| `desktop_ssh_status` | invoke | 非秘密状态投影 `{kind, transport, phase, localPort, sshPort, remotePort, retryAttempt, requiresUserAction, serviceActive, logSummary}` |
| `desktop_ssh_logs` / `desktop_ssh_logs_clear` | invoke | 环形日志读取/清空 |
| `desktop_ssh_start_service` / `stop_service` / `is_active` / `restart_service` | invoke | 远端 systemctl 起停/查询/重启 |
| `desktop_ssh_plugin_list` | invoke | 远端插件清单投影（cat 远端 manifest + 本地解析；只读） |
| `desktop_ssh_seed_host_graph` | invoke | 向远端注入 chamber host 包（idempotent，hash-skip；供给面，非插件模型写面） |
| `desktop_local_plugin_list` | invoke | 本地插件清单（依赖值路径**脱敏**为 `file:<hidden>`；只读） |
| `dsh-chamber:update-state` | invoke | 更新状态快照（设计 11）：`{phase, currentVersion, latestVersion, channel, revision, downloadPercent, releaseUrl, installBlockedReason, error}`——非秘密投影（`revision` = 状态代际，确认动作回传它） |
| `dsh-chamber:update-check` | invoke | 用户主动检查；复用周期检查路径，只做 feed 发现、不下载 |
| `dsh-chamber:update-download` | invoke | 用户确认的「更新」动作（载荷 `{revision}` = 渲染快照代际）：触发后台下载（`autoDownload=false`，不点击永不下载）；过期/缺失 revision loud 拒绝并重推当前状态；`{ok}` 或 `{error}` |
| `dsh-chamber:update-restart` | invoke | 「重启并安装」（载荷 `{revision}`，同一过期护栏）：quitAndInstall；原生腿在场走 Sparkle 标准窗 |
| `dsh-chamber:open-release` | invoke | 「前往下载页」：经主进程 `shell.openExternal` 打开，仅允许本仓库 GitHub 页（严格白名单） |
| `dsh-chamber:update-state-changed` | 主进程推送 | 更新状态变化（检查/下载/就绪/失败），renderer 订阅刷新 settings「更新」部分 |
| `desktop_ssh_status_changed` | 主进程推送 | 状态变化事件 `{id, status}` |
| `desktop_ssh_instances_changed` | 主进程推送 | 注册表增删改后触发（renderer 重拉 roster；另有 30s 轮询兜底） |

preload 暴露 `window.dshChamber` = **4 个 info 标量**（`controlPlaneUrl`/`dshVersion`/`version`/`platform`）+ **10 个命名空间面**（`desktopSsh`/`update`/`settings`/`systemResume`/`rendererStall`/`openIn`/`deepLink`/`runtime`/`notifications`/`badge`；`update` 为设计 11 的更新面：`state/download/openReleasePage/onChanged`）。宿主 seam 的保留成员不属于这层暴露面。

### 零 core 消费者的保留面（退役判据）

HostEdges 的 `trayAvailable`/`setKeepAwake`/`launchApp`/`setLoginItem`/`isPackaged` 当前全仓无调用点（core 未 Pick；`.member(` grep 排除测试）。它们保留的是**两 flavor 同形的契约面**而不是用户路径，删除会让 Electron/Swift 两条 HostEdges 实现失去锁步面；HostEdges 不在 preload/bridge-manifest 内，删除不会动 A 桥暴露面：

- `launchApp`（design 25 E12/S-05）：两 flavor 均无实现，等第一个消费者；消费者出现即在两侧实现，若 open-in 最终确认永不由壳执行（实例内 seed-open-in 包独占），随该裁决删除。
- 同步 `setKeepAwake`/`setLoginItem`：settings 路径走装配 ctx 的 async 叶（`shell-assembly-ctx.ts`）；到保留面复核时仍无 HostEdges 直接调用方 → 删除成员、保留 ctx 叶。
- `trayAvailable`/`isPackaged`（E2/B1）：Electron 侧本就未实现；关闭行为与打包裁决不再需要经本 seam 暴露 → 删除成员与 node-edges 缓存。

`focusMainWindow` 已**离开**该保留面：core 的 `enqueueDeepLink` 消费 `dsh-chamber://open`（design 16 §3.1），只抬升已有主窗、零新通道；Swift 实现把该成员折算成 `sendEdge('focusMainWindow')`（restore+activate），通知 click 仍在各自宿主内自办。

`dsh-chamber:info` 的 `flavor` 字段同为 E2 有意保留的零消费者字段（preload 不镜像）；`hostFacts.flavor`（`electron/main.ts`/`sidecar-ctx.ts`）仍由 `chamber-settings` 的能力门消费，二者不是一回事。

### 退出 / 单实例 / 错误处理

- 退出时 `will-quit` 中 `transportManager.disposeAsync()`（终止所有隧道与在途 exec，等待 SIGKILL 升级完成，传输生命周期归运行时）与 `cp.stop()` 级联终止 dsh 子进程以 `Promise.allSettled` **并行**执行。
- 单实例锁：`requestSingleInstanceLock`；二次启动只 focus 已存在的窗口。
- 出错不静默：控制面启动失败 / 渲染层产物（`dist/index.html`）缺失 / 打包态控制面编译产物（`dist/control-plane/index.js`）缺失 / 前端 loadURL 失败时 `dialog.showErrorBox` 并以退出码 1 退出；损坏实例文件先改名保留 `*.corrupt` 再置空。
- 打包态且图标资源存在时创建托盘（状态 tooltip + 显示/退出菜单）；任何失败只记日志，不阻塞启动。

## 安全

- **传输 URL 只在主进程**：`readyUrl()` 仅限内部使用，永不经过 `status()` 或 IPC 面；renderer 只见 phase/localPort 投影，自行用 localPort 构造访问 URL。
- **systemctl 无 shell 拼接**：固定参数数组 `systemctl <action> -- <serviceName>`；serviceName 以 `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$` 校验，首字符必须为字母或数字。
- **凭据由主进程拥有（表单瞬时 write-only 输入例外）**：默认 ssh key/agent；可选 SSH 密码与 gateway token/password 只由表单瞬时采集并经 write-only IPC 进入主进程及上述 owner-only 镜像，永不返回/回填或由 renderer 持久化；askpass 永不上命令行，Gateway 仅向 exact connection-target scope 对应的注册 transport 注入白名单头；generation/proof/refresh epoch 阻止撤销后的迟到认证结果。HTTPS pin 匹配前登录/探针/HTTP/WS 反代发送零应用层字节；日志只含非秘密存在性/主机端口。
- **插件写面退役（2026-09 C 分层裁决）**：安装/卸载/物化/撤销/npm 搜索/tarball 应用及对应的 ssh/gateway 写 IPC 已全部删除；仅保留只读清单投影（`plugin_list` / `local_plugin_list`，依赖值路径脱敏）、行投影与 capability 探针。chamber 宿主包 seed 与其 gateway seed-cache 同步是供给面，保留。

## 桌面环境验收清单（**ARCHIVED**：Electron dev 已冻结；现行 Swift 壳验收见 design 25 / GUI 验收清单）

1. 运行 `pnpm run dev:desktop`（**ARCHIVED**，复活参考）后出现 1280x800 主窗口，本地实例的 dsh Web UI 加载（v1 无登录面）。
2. DevTools 无报错：Menu > View > Toggle Developer Tools（或 Ctrl/Cmd+Shift+I）查看 console，无 error。
3. chamber 侧栏可见（管理 | 本地 dsh | 远程实例列表），实例分区展开显示 workspace/session 聚合，点击会话行打开该实例 shell（N-ctx 切换正常）。
4. chamber 管理视图中远程实例 CRUD/连接/断开/日志可用；配了 `serviceName` 时 systemd 起停生效。
5. 退出应用后无残留进程（`ps aux | grep dsh` 无 dsh 相关子进程、无 ssh -N 隧道进程）。
6. 再次启动应用只 focus 已有窗口，不重复开新窗口。
