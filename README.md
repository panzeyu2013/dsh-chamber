# dsh-chamber（中文说明）

[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![Node.js version](https://img.shields.io/badge/Node.js-version-informational)](./package.json)
[![Release](https://img.shields.io/github/v/release/panzeyu2013/dsh-chamber?include_prereleases&label=release)](https://github.com/panzeyu2013/dsh-chamber/releases)
[![Downloads](https://img.shields.io/github/downloads/panzeyu2013/dsh-chamber/total)](https://github.com/panzeyu2013/dsh-chamber/releases)

dsh（DeepSeek Harness）的桌面连接管理器：把本机与任意多台服务器的dsh实例收进一个原生窗口——本地打开即用，远程经SSH隧道或认证Gateway一键接入，全部来源共用同一条dsh原生侧边栏与官方前端。

macOS版本采用 **Swift/AppKit原生壳**：窗口、菜单、托盘、通知、Dock角标、深链、文件对话框、隐藏/恢复与Sparkle应用内更新都在Swift侧实现；业务由随包分发的Node sidecar承载；页面100%复用dsh官方前端，不是浏览器套壳。 Windows版本采用 **Electron壳**：主进程承载同一份共享宿主装配与控制面，页面同样100%复用官方前端（[design 23](./docs/design/desktop/23-windows-support.md)）。Linux 上保留的是非 Electron 的共享核心与服务器能力（control-plane / gateway / CLI / dsh-runtime 及通用 CI）；Linux Electron 已彻底移除。

> **版本范围（2026-12用户裁决）**：macOS版本 = **macOS Swift原生壳**（Apple Silicon；**macOS 不提供 Electron**，Electron 的 macOS 支持已彻底移除）；Windows版本 = **Electron桌面版**（Electron 仅支持 Windows）；**Linux Electron 已彻底移除**（恢复需用户重新裁决并从历史重建），仅保留非 Electron 的共享核心与 Linux 服务器 / 通用 CI 能力。范围/共享契约/禁用面/复活清单见 [docs/progress/electron-frozen.md](./docs/progress/electron-frozen.md)。

## 用户界面

![dsh-chamber用户主界面](./assets/page.png)

*用户主界面——单窗口，dsh原生侧边栏按来源列出（本地 + 远程）session/workspace，主区为活动实例的dsh shell。*

> English: [README.en-US.md](./docs/README.en-US.md) · 文档地图 [docs/INDEX.md](./docs/INDEX.md) · 开发文档 [DEVELOPMENT.md](./docs/DEVELOPMENT.md) · 设计索引 [design/INDEX.md](./docs/design/INDEX.md) · 未排期计划 [TODO.md](./docs/progress/TODO.md)

## 为什么是 dsh-chamber

- **远程是一等来源** —— 本地实例只是第一个来源：远程服务器经SSH隧道接入（应用自动建隧道并管理远端systemd），公网/团队场景经认证Gateway接入；两者与本地实例在同一条dsh原生侧边栏里平等列出。
- **官方前端，不做第二套UI** —— 界面是dsh官方前端源码复用自建，每个实例保持原生外观与完整能力；壳未覆盖的插件行降级为「特性缺席」，绝不整boot崩溃。
- **连接管理是唯一职责** —— 控制面只做托管、反代与静态服务：桌面loopback-only、公网Gateway默认认证；凭据只经write-only表单输入，不进入渲染层与日志；本机只以0600文件保存连接凭据（存储位置、设置页提示与跨 flavor 残差见下文常见问题「我的凭据会被存到哪里？」），且从不回填界面。

|能力|dsh-chamber|官方Desktop|SSH/隧道型社区客户端|
|---|---|---|---|
|本机dsh自动托管|✅|✅|✅|
|远程实例SSH接入（隧道+远端systemd）|✅|❌|多为同步或运维面板，而非接入远端实例|
|认证Gateway（服务器端公网形态）|✅|❌|❌|
|多实例同窗（N-ctx）与统一侧边栏|✅|❌|部分|
|官方前端源码复用|✅|✅|部分为WebUI打包|

> 官方Desktop覆盖「只在本机用」的场景；需要**本机+多台服务器统一管理**，或把dsh以认证形态放到公网时，才需要连接管理器。

## 快速开始

### 1 · 下载安装

macOS 与 Windows 安装包见 [GitHub Releases](https://github.com/panzeyu2013/dsh-chamber/releases)：

- macOS（Apple Silicon）：`dsh-chamber-<version>-macos-arm64.dmg`
- Windows（x64）：`dsh-chamber-electron` NSIS 安装器（`.exe`；由 release 工作流的 `build-windows` 腿产出，默认使用 Authenticode 签名，免签 beta 会在发布说明中标明；stable / beta 分别随 `latest.yml` / `beta.yml` 发布，以对应 Release 附件为准）

版本与通道策略以 [CHANGELOG.md](./CHANGELOG.md) 与 GitHub Releases 为准：stable 与 beta 通道独立；设置页「更新」组可订阅预览版（beta）更新（纯用户偏好、默认关闭；打开后接收 beta 且偏好跨版本保留）。

### 2 · 启动应用

启动后本地dsh实例自动托管（web profile自动启动/守护/健康检查，无需命令行），首屏即其完整dsh界面。

### 3 · 部署服务器端（连接远程之前）

要接入远程服务器上的dsh，需先在服务器完成部署，桌面端才能连接。两种方式任选：

#### 方式一：一键脚本安装 Gateway（推荐）

Gateway在服务器上托管dsh实例，提供统一认证入口。一条命令启动交互式向导（选项均带说明与校验，`q` 退出，`ESC` 或 `back` 返回上一步）：

```bash
curl -fsSL -o install-gateway.sh \
  https://raw.githubusercontent.com/panzeyu2013/dsh-chamber/main/scripts/install-gateway.sh
bash install-gateway.sh
```

脚本自动完成（默认仅本机访问、安装到 `~/.dsh-chamber`、gateway监听30801、托管dsh监听30800，均可修改）：

1. dsh就绪 — 探测本机dsh：受管版本直接复用，非受管版本询问是否接管，没有则自动安装
2. 下载 + 校验 — 从GitHub Release拉取安装包并做sha256校验
3. 安装 — 默认local安装；gateway自管dsh版本，运行期可在 `/chamber/runtime` 切换
4. 凭据 — 双重输入 + 字符计数，写入0600权限的配置文件
5. 服务化 — systemd单元（root系统单元；非root默认 `systemctl --user`；无systemd自动前台运行）
6. 健康检查 — 轮询 `/health` 直至就绪

安装完成后：

- 日常管理：`install-gateway.sh status|logs|restart|update|uninstall`
- 公网接入：用Nginx/Caddy将HTTPS反代到 `127.0.0.1:30801`，见 [docs/deploy/deploy-gateway.md](./docs/deploy/deploy-gateway.md)
- 桌面接入：「设置 → 连接」添加Gateway来源（表单默认 `gateway × ssh`；公网/反代入口选 HTTP transport + 反代地址），按需配置共享token / 登录密码

#### 方式二：远程 dsh 实例 + systemd

不装gateway时，可用systemd（系统或user单元，非root用户运行）持久化服务器上的dsh实例，桌面端经SSH隧道接入；完整配置与排障见 [docs/deploy/remote-dsh-instance.md](./docs/deploy/remote-dsh-instance.md)。

> **BrowserAuth 兼容性**：官方 dsh web profile 的宿主启用 browser-auth 门——每个 `/api` 请求都要校验启动期签发的 cookie，而换取它的 launch token 只出现在宿主启动输出里、桌面只在同机 spawn 时捕获——SSH 附着没有取得面。因此桌面经 SSH 对裸 dsh 的身份探测会以 HTTP 401 结束：`dsh × ssh` 只适用于不带该门的远端 dsh（旧版本或其它部署形态）。**认证远端请改用 Gateway**（方式一），再以 `gateway` 目标接入。

已有直连实例、想改用Gateway？旧数据不会自动跟随；安装Gateway后按 [deploy-gateway.md §3「从直连dsh迁移到Gateway」](./docs/deploy/deploy-gateway.md) 迁移一次即可。

### 4 · 添加远程主机

「设置 → 连接」按目标（`dsh` / `gateway`）× 传输（`ssh` / `http`）支持三种可达组合：`gateway × ssh`、`gateway × http`、`dsh × ssh`。SSH由应用自动建隧道并管理远端systemd；HTTP(S) 由主进程直连（默认HTTPS，显式HTTP常驻风险提示）。`dsh × http` 被禁用——带 browser-auth 门的宿主对每个 `/api` 请求校验启动期 cookie，launch token 只能从同机 spawn 的启动输出捕获，SSH 附着没有取得面；`dsh × ssh` 也仅适用于不带该门的远端 dsh，带门时探测返回 HTTP 401。认证远端请部署 Gateway 并以 `gateway` 目标接入（见 [deploy-gateway.md](./docs/deploy/deploy-gateway.md)）。

## 功能特性

- macOS Swift原生壳 — AppKit窗口+WKWebView；菜单/托盘/通知/角标/深链/文件对话框/隐藏恢复与应用内更新（Sparkle）均为原生实现；壳内不承载业务，页面100%复用官方前端
- Windows Electron壳 — 主进程承载共享宿主装配与控制面，托盘/通知/深链/自启/NSIS安装与electron-updater更新；原生 caption 菜单、文件保存/拖出（常见图像/Office/PDF/音视频类型）与静默 Downloads、启动语言缓存、恢复失败上下文和设置内调试模式；页面同样100%复用官方前端（[design 23](./docs/design/desktop/23-windows-support.md)）
- 本地dsh一键托管 — 本地实例自动启动、就绪检测、守护/回收、健康状态与宿主日志；首屏即完整dsh界面
- 运行时版本管理（热重载） — 设置页按实例切换/升级/回滚运行时即时生效，插件更新无需重启桌面应用（本地与gateway均可）
- 远程实例SSH接入 — 添加主机后自动建立SSH隧道并管理远端systemd服务（远端须不带 browser-auth 门；认证远端用 Gateway）；支持密钥或密码认证
- 认证Gateway接入 — 部署gateway后将其作为 `gateway` 来源接入，共享token / 登录密码按需配置，默认HTTPS
- 统一侧边栏多来源导航 — 本地 + 远程各实例的session/workspace在同一dsh原生侧边栏按来源分组、平等列出（远程带颜色徽标）；单击打开、双击重命名
- 侧边栏折叠 / 拖拽 / 强调色 — 来源级折叠开关一键收拢该来源workspace列表；server分组可拖拽排序（跨实例持久化）；来源/workspace带柔和强调色条
- Git Worktree生命周期 — 工作树是源仓库内的Git checkout：每个仓库用自己的 `<repo>/.agents/worktrees` 池（首次创建写一份忽略自身的 `.gitignore`，源仓库 `git status` 保持干净）；创建不再注册workspace，侧栏在主检出下派生一枚 `kind:'checkout'` 行（分支名标题，该checkout内新建的会话按 `workingDirectory` 归到这一行）；删除只走path-based `git worktree remove`：主检出/locked/运行中/状态未知硬阻断，dirty须显式确认「丢弃未提交更改」后才force（分支与已提交内容保留），对话框可选同时删除本地分支、或归档该checkout内的会话（默认关闭）
- 多实例并行（N-ctx） — 一个窗口内多个dsh shell共存，随时切换活动实例
- open-in打开注册表 — 会话头部统一打开面：本地来源在Finder/文件管理器显示目录；本地或SSH远程来源可拉起VS Code（本地 `vscode://file/`、远程Remote-SSH）；支持 `dsh-chamber://` 深链
- 远端浏览器 — 右栏「浏览器」页签由 **桌面原生 guest 载体**承载（design 28 v3 / ADR-0004）：macOS Swift 为每页签一个独立子 `WKWebView`（独立 web content process、非持久分区 store、main 独占 lease/分区/安全门），Windows Electron 为每页签一个独立子 `WebContentsView`（同一 lease/分区/安全门语义，`browser` 桥两侧注册）；renderer 保留上游 `ui-sidebar-browser` 的 UI/地址解析/历史/多标签/标题/store/占位几何（iframe 载体已退役）；唯一有意功能差异 = SSH 反代（forward alias 由 main 合成并加载、地址栏/历史保留逻辑 URL、external 出口投影 alias 并在租约解析中/失败时禁用，关页签即释放）。桌面 CSP 基础为 `frame-src blob:`，启用 HTML 文档预览时追加本页 origin 的固定预览地址；不做 gateway 隧道、不做共享 `127.0.0.1` 回退
- 桌面通知 — 会话完成 / 提问 / 审批时推送桌面通知，点击直达会话；设置「通知」分组可开关
- 桌面端更新 — stable与beta配置和feed独立；设置页「更新」组可订阅预览版（beta）更新（纯用户偏好、默认关闭；beta 构建默认也走稳定通道，打开开关后继续接收 beta）；静默检查，确认后下载、退出时安装（低打扰、无弹窗）
- 睡眠/后台常驻 — 关窗可隐藏到托盘继续运行（或退出并确认）；登录自启（macOS Swift `SMAppService`；Windows Electron 登录项 Run 值 / AUMID）；OS唤醒即时重连；保持唤醒开关
- Chamber设置页 — 设置壳固定入口：连接 / 客户端；chamber全局设置与各实例配置严格分离
- 后端版本容忍 — 实例后端dsh前端版本与chamber壳不同步时照常可用：壳未覆盖的额外插件行降级为「特性缺席」（绝不整boot崩溃）

## 常见问题

- **`pnpm run smoke` 为什么打印SKIP？** — 冒烟测试需要dsh安装；找不到时打印SKIP并以0退出，属正常而非失败。
- **怎么单独检查远端浏览器？** — `pnpm run typecheck:browser` 做类型检查，`pnpm run test:browser` 跑该插件测试。
- **我的凭据会被存到哪里？** — 两处，都在本机：① 实例自身的配置平面（本地 = 本机dsh home，远程 = 远端dsh home，由该实例的dsh管理）；② 桌面壳在 `<userData>` 下保存的连接凭据（macOS Swift 形态没有 OS 密钥链集成：Gateway 凭据与 SSH 密码由本形态写为 0600 明文文件；Windows Electron 形态经 safeStorage / DPAPI 加密并在无加密可用时拒绝明文回退；Windows Electron 形态写出的 safeStorage 密文逐字节保留——Gateway 密文凭 `secretStorageUnreadable` 在设置页提示并可就地重录，SSH 密码密文本进程不可解密且拒绝明文覆盖，需回到 Windows Electron 形态才能继续使用），用于免重录重连。凭据只经write-only表单输入，从不回填界面，也不进入渲染层或日志；Gateway安装向导写入的配置文件为0600权限。
- **它和官方Desktop有什么区别？** — 官方Desktop覆盖「只在本机用」的场景；dsh-chamber的差异集中在远程与多机：SSH接入远端实例、认证Gateway、本地与远程同为窗口内一等来源。本地场景两者都开箱即用，按是否需要远程来选。
- **远程实例需要什么？** — dsh目标需要可达的dsh API面（web profile）且远端不带browser-auth门（带门宿主经SSH探测返回HTTP 401，不可附加）；gateway目标需要已部署的 `@dsh-chamber/gateway`，可经SSH隧道或显式HTTP(S) 直连。认证远端请选Gateway；远端无需单独装web前端，UI复用本地前端并经同源反代。
- **agent preset / profile在各实例间怎么工作？** — 按实例权威：每个实例的 `settings`/`credentials`/`llm`/`agentPreset` 配置平面只在该实例一侧（本地 = 本机，远程 = 远端）。编辑远程预设须切到该来源shell的「设置 → Agent presets」页。
- **前端从哪来？** — dsh官方前端源码复用自建；每个实例保持原生UI。
- **macOS上弹了录屏权限框、设置里却找不到dsh-chamber（或开关已开仍无法截图）？** — 打开「系统设置 → 隐私与安全性 → 录屏与系统录音」：列表里若有旧条目，先选中并用左下「−」删除，再用「+」把 `/Applications/dsh-chamber.app` 重新加入并打开开关，最后 **⌘Q 完全退出并重开 dsh-chamber**（升级自旧版或换过 bundle id 的机器必须「删除旧条目 → 重新加入」一次；`tccutil reset` 只能清记录，建记录只能靠这一步）。

## 文档

|文档|用途|
|---|---|
|[docs/INDEX.md](./docs/INDEX.md)|**全局文档地图**：入口 / 设计 / 清单 / 进度 / 运维的唯一导航|
|[docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md)|开发文档：架构总览/环境搭建/构建打包/CI发布/仓库结构|
|[docs/design/INDEX.md](./docs/design/INDEX.md)|设计索引：按领域 × 状态 × owner（含总览 [01-overview.md](./docs/design/01-overview.md)）|
|[docs/design/decisions/README.md](./docs/design/decisions/README.md)|跨域决策记录（ADR：背景 / 决定 / 被否方案 / 后果）|
|[docs/checklists/README.md](./docs/checklists/README.md)|检查清单阶段矩阵：commit / push / release / upgrade / acceptance / ops 的门与入口|
|[docs/progress/STATUS.md](./docs/progress/STATUS.md)|**已停用**（2026-11-23 用户裁决：不记录开放项/进度状态；开放工作见 owning design 与 TODO）|
|[docs/progress/electron-frozen.md](./docs/progress/electron-frozen.md)|Electron 范围登记：Windows 激活 / macOS 与 Linux Electron 已移除 / 共享契约 / 禁用面 / 复活清单|
|[docs/deploy/deploy-gateway.md](./docs/deploy/deploy-gateway.md)|Gateway服务器端部署指南|
|[docs/deploy/remote-dsh-instance.md](./docs/deploy/remote-dsh-instance.md)|远程dsh实例的systemd持久化说明|
|[CONTRIBUTING.md](./CONTRIBUTING.md)|贡献指南（测试/Commit/PR契约）|
|[AGENTS.md](./AGENTS.md)|开发约束（常驻仓库规则）|
|[docs/AGENTS.md](./docs/AGENTS.md)|文档标准（类型 / 放置 / 写作 / 篇幅 / 文档门）|
|[CHANGELOG.md](./CHANGELOG.md)|版本变更记录|
|[docs/README.en-US.md](./docs/README.en-US.md)|English README|

## 相关项目

- [deepseek-harness（dsh）](https://github.com/deepseek-ai/deepseek-harness) — 被管理的宿主
- [OpenChamber](https://github.com/openchamber/openchamber) — dsh-chamber的N-ctx设计灵感与命名来源，感谢启发！

## 社区

- DeepSeek Harness官方Discussions：[dsh-chamber介绍帖](https://github.com/deepseek-ai/deepseek-harness/discussions/8724)

## 贡献

见 [CONTRIBUTING.md](./CONTRIBUTING.md)；开发约束见 [AGENTS.md](./AGENTS.md)，环境与构建见 [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md)。

## License

MIT — 见 [LICENSE](./LICENSE)。
