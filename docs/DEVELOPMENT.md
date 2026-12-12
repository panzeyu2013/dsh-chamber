# dsh-chamber 开发文档（Development）

本页涵盖环境、运行和构建。 [用户指南](../README.md) · [贡献指南](../CONTRIBUTING.md) · [仓库约束](../AGENTS.md)

> English: [DEVELOPMENT.en-US.md](./DEVELOPMENT.en-US.md)

现行桌面开发和发布走 macOS Swift 壳与共享包。Electron、Windows 和 Linux 桌面归档的范围与复活流程见 [冻结登记](./progress/electron-frozen.md)。

## 1. 架构总览

Swift 窗口通过 WKWebView 加载控制面的同源页面。Node sidecar 管理本地 dsh、远程连接和静态前端资源。复用的 dsh 前端按来源挂载各自的实例上下文，实例请求经 `/api/i/<id>/*` 代理。 [桌面壳设计](./design/desktop/25-macos-swift-native-shell.md) · [连接管理器设计](./design/control-plane/05-connection-manager.md)

Gateway 是单独启动的服务端部署形态，在默认认证的入口后管理自己的本地 dsh。各包职责以仓库约束与包 README 为准。 [Gateway 设计](./design/gateway/17-server-side-gateway.md) · [包职责](../AGENTS.md#runtime-boundaries)

## 2. 环境搭建

### 2.1 要求

- Node.js 匹配 `engines.node`，推荐版本见 `.nvmrc`。TypeScript 源码由 Node 原生类型擦除运行。 [版本声明](../package.json)
- 使用 `packageManager` 指定的 pnpm，并安装 Git。 [工具链声明](../package.json)
- 构建和测试桌面壳需要 macOS 与 Swift/Xcode。发行签名与公证凭据由发布流程检查。 [原生环境和验收](./checklists/acceptance/gui-acceptance-checklist.md) · [发布清单](./checklists/release/release-checklist.md)

### 2.2 克隆与安装

```bash
git clone --recurse-submodules https://github.com/panzeyu2013/dsh-chamber.git
cd dsh-chamber
node scripts/dev/bootstrap/ensure-harness-vendor.mjs
pnpm install --frozen-lockfile
```

已有检出缺少 submodule 时，先运行 `git submodule update --init`。引导脚本校验 `vendor/harness-checkout` 与 `harness.commit`，并建立工作区使用的 `vendor/harness-packages` 符号链接树。用 `--check` 只校验。 [引导脚本](../scripts/dev/bootstrap/ensure-harness-vendor.mjs)

依赖变更后显式运行 `pnpm install` 更新锁文件。升级 dsh 源码 pin 走专用升级流程。正式构建使用官方源，本地 `.npmrc` 用于开发配置。 [升级清单](./checklists/upgrade/dsh-upgrade-checklist.md) · [工作区配置](../pnpm-workspace.yaml)

安装后运行 `pnpm run doctor`。pnpm 无法启动时，直接运行 `node scripts/dev/bootstrap/doctor.mjs`，检查实际使用的 Node、pnpm 入口权限、Git、dsh 链接和本地工具版本。缺少依赖时先按上面的步骤安装。如果 pnpm store 路径与现有安装树不一致，先核对最初安装时的 `--store-dir` 参数。保留当前安装树时，在当前终端将 `PNPM_CONFIG_STORE_DIR` 指向原缓存的父目录（不含末尾的 `v11`），再运行诊断。macOS 还检查 Swift 和 Xcode。 [环境诊断](../scripts/dev/bootstrap/doctor.mjs)

日常修改可用 `pnpm run quality` 做只读检查。下面的例子把扫描限制在给定目录。

```bash
pnpm run quality packages/renderer/src
pnpm run lint packages/renderer/src
pnpm run fmt:check scripts/dev
pnpm run lint:swift macos/Sources
```

汇总命令只显示前几条提示，单项命令列出全部结果。Oxlint 和 Oxfmt 由根工作区安装。Swift 格式检查优先调用 PATH 中的 `swift format`。Linux 还会查找 `/opt/swift/usr/bin/swift`。汇总时缺少支持该命令的工具链会跳过，单独调用则报错。格式差异和规则提示供人工复核，工具故障或没有匹配文件会返回非零状态。检查不会改写文件，也没有接入提交钩子或发布门禁。

扫描范围包括自有客户端和服务源码、共享桌面模块、开发与验证脚本、Swift 源码和测试。路径参数只能缩小范围。上游镜像、补丁文件、生成物和归档入口不参与检查。 [范围选择](../scripts/dev/quality/check.mjs) · [编辑器约定](../.editorconfig)

### 2.3 封装 dsh 运行时

`build:desktop` 备齐构建期产物（dsh-runtime、四个 seed 宿主包、renderer、control-plane）并生成 `packages/desktop/vendor/dsh`；它不装配 sidecar 或 `.app`（见 §4）。只准备运行时时，从干净检出按下面两条命令构建。 [运行时锁文件](../packages/desktop/vendor/dsh/pnpm-lock.yaml) · [运行时设计](./design/runtime/18-dsh-runtime-version.md)

```bash
pnpm run build:dsh-runtime
pnpm --filter @dsh-chamber/desktop run bundle:dsh
```

## 3. 运行

独立控制面默认监听 `http://127.0.0.1:17500`，用于调试管理 API 与宿主生命周期。本地 dsh 由连接请求按需启动，可用 `--dsh-path` 选择工作区。并行调试时给实例分配不同的 `--port` 和 `--state-dir`。服务端部署走 Gateway 指引。 [控制面入口](../packages/control-plane/src/standalone.ts) · [Gateway 部署](./deploy/deploy-gateway.md)

```bash
pnpm run dev:control-plane
# 在另一终端检查独立控制面
curl -fsS http://127.0.0.1:17500/health
```

从仓库根目录运行 Swift 源码壳调试桌面界面。源码壳直接运行 Node sidecar 源码并读取工作区的 renderer 产物。修改 renderer 后重新运行 `build:renderer`。开发壳默认使用独立的 `dsh-chamber-dev` 数据目录，可用 `DSH_CHAMBER_SHELL_USER_DATA` 为各工作区指定目录，用 `DSH_CHAMBER_SHELL_DSH_PATH` 选择本地 dsh 工作区。 [Swift 启动入口](../macos/Sources/DSHChamber/AppDelegate.swift) · [路径解析](../macos/Sources/DSHChamber/ChamberResources.swift)

```bash
pnpm run build:artifacts
pnpm run build:renderer
swift run --package-path macos DSHChamber
```

## 4. 构建与打包

本机桌面构建依次准备 Web、宿主包与 dsh 运行时，准备载荷，最后装配 sidecar 和 Swift .app。载荷脚本按宿主平台与架构选择锁定目标。 [构建入口](../package.json) · [打包闭包](./checklists/release/packaging-closure-checklist.md)

载荷下载默认用官方源。本地测试需要加速时显式设置 `DSH_PAYLOAD_MIRRORS=1`，走国内镜像（PyPI 轮子→清华 TUNA、node 归档→npmmirror、GitHub 归档→gh-proxy），`DSH_PAYLOAD_PYPI_MIRROR` / `DSH_PAYLOAD_NODE_MIRROR` / `DSH_PAYLOAD_GITHUB_MIRROR` 可逐项覆盖。镜像只改写下载地址，构件仍按锁的 sha256 逐件校验；CI 与发布腿不设置这些变量。 [载荷脚本](../packages/desktop/scripts/prepare-python-payload.mjs)

```bash
pnpm run build:desktop
node packages/desktop/scripts/prepare-python-payload.mjs --with-node --with-pnpm
node packages/desktop/scripts/prepare-office-assets.mjs
pnpm run build:sidecar --no-artifact-rebuild --out macos/release/.sidecar-stage
pnpm run build:swift-app --no-zip --no-dmg --staged-sidecar macos/release/.sidecar-stage
codesign --verify --deep --strict macos/release/dsh-chamber.app
```

上述命令生成 ad-hoc 签名的 `macos/release/dsh-chamber.app`，用于安装态验收。关闭占用相同数据目录的实例后，打开该产物核对窗口与 sidecar 就绪。 [原生验收](./checklists/acceptance/gui-acceptance-checklist.md)

正式安装包、Sparkle feed、签名、公证和发行证明由发布流程统一验证。 [发布清单](./checklists/release/release-checklist.md)

## 5. CI 与发布

提交前按改动面选验证。普通 CI 在 macOS 跑 XCTest、目录锁和桥接契约，原生 sidecar 装配和 DMG 往返由发布工作流执行。日常模式的成员以验证门登记为准。 [提交前验证](../CONTRIBUTING.md#提交前验证) · [CI 工作流](../.github/workflows/ci.yml) · [验证门登记](../scripts/gates/registry/gate-surfaces.json)

CI 并行执行 Linux 静态与类型检查、共享构建和四份包测试。包测试与远端状态验收按仓库相对路径分片，保证同一文件的验收可以复用包测试结果。复现单份 CI 用 `node scripts/gates/runners/run-checks.mjs tests --remote-state --shard 1/4`，完整本地门禁用 `pnpm run check:full`。衡量 CI 耗时时，分别记录各作业从开始到结束的时间，并按作业依赖取关键路径。 [运行器](../scripts/gates/runners/run-checks.mjs)

测试进程的 `TMPDIR` 与 Node 编译缓存使用本轮 RAM 空间；打包测试（`test:macos`）默认也在其中——`.app` 拷贝、codesign 临时件与 hdiutil 镜像写内存盘，而仓库内的构建产物（`packages/*/dist`、`macos/.build/<fixture-config>`）仍写磁盘。macOS 默认容量 256 MiB，扩容示例：`DSH_TEST_RAM_MIB=1024 pnpm run check:full`、`DSH_TEST_RAM_MIB=1024 pnpm run test:macos`。需要观察真实磁盘字节、或本机内存盘承载不了时，用 `DSH_PACK_TEST_RAM=0 pnpm run test:macos` 退回真实 `TMPDIR`。监管进程被 SIGKILL 时内存盘可能残留：`hdiutil info` 找到 `/Volumes/CT*` 对应设备后 `hdiutil detach <device> -force`；镜像已 attach 但未挂载时（`/Volumes` 下没有对应目录），在同一段 `hdiutil info` 信息里按 `image-path: ram://…` 找相邻的 `/dev/diskN`，再执行 `hdiutil detach /dev/diskN -force`。Linux 默认使用 `/dev/shm`，可用 `DSH_TEST_RAM_DIR` 指定另一个允许执行测试夹具的 tmpfs。Swift 测试夹具通过 `testTemporaryDirectory` 显式读取 `TMPDIR`，因为 macOS Foundation 可能返回系统临时目录。SwiftPM、依赖和 renderer 等可复用的构建产物保存在各自的构建目录。直接执行单个测试文件时，临时目录由调用者提供。 [RAM 测试入口](../scripts/lib/test-ram.mjs)

发布按清单准备版本和双语发布说明，验证精确提交及打包闭包。工作流产出 Swift 桌面包和独立 Gateway 分发包。发版 dry run 使用真实装配执行测试，正式发布继续签名、公证与验证更新源。 [发布清单](./checklists/release/release-checklist.md) · [发布工作流](../.github/workflows/release.yml)

## 6. 仓库结构

```text
macos/      Swift 壳与原生装配
packages/   共享包、renderer、Node sidecar 和 Gateway
scripts/    构建、验证、上游维护与诊断工具
vendor/     固定 dsh 源码检出与工作区符号链接
docs/       设计、操作流程、计划与运维指引
```

[包职责](../AGENTS.md#runtime-boundaries) · [脚本结构](../scripts/README.md)

## 7. 脚本

命令定义见根 `package.json`。验证选型见贡献指南，涉及原生性能取证时从技能入口按症状选采样方法。 [命令定义](../package.json) · [提交前验证](../CONTRIBUTING.md#提交前验证) · [性能排查](../.agents/skills/chamber-perf-debug/SKILL.md)

## 8. 文档导航

按任务选择设计、清单或运维指引。 [文档地图](./INDEX.md)
