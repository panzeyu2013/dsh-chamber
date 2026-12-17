# ADR-0010：最小官方 web 账号登录闭环（仅 local 来源）

- 状态：superseded（仅 local 限制由 [ADR-0011](./0011-trusted-remote-account-login.md) 取代，其余决定继续有效）
- 日期：2026-12-16
- 取代：ADR-0007 中「无账号」产品约束部分（[ADR-0007](./0007-windows-electron-reactivation.md) 的 Windows 恢复 Electron 决定与其余约束继续有效）

## 背景

2026-12 用户裁决默认跟随上游对齐，并要求在三方交叉对比中逐项处理旧 intentional-diff。审计发现官方账号登录在 chamber 中不可达并非只有一项缺口：控制面缺少本地 `GET /oauth/callback` 根路由，且 renderer 官方 web onboarding/sign-in 入口被桌面载体门控、授权页也不自动打开（证据见 [design 23](../desktop/23-windows-support.md) §4、[design 25](../desktop/25-macos-swift-native-shell.md) §9.2 G01、[design 09](../client/09-client-plugin-runtime-loading.md) §3.5③）。

旧 [ADR-0007](./0007-windows-electron-reactivation.md) 的历史约束把「无账号」与欢迎、强制更新、desktop-host 并列；ADR 不可变，因此以本 ADR 单独处理账号产品面的最小采纳，不修改 ADR-0007 正文。

## 决定

Windows Electron 与 macOS Swift 共享**最小官方 web 账号登录闭环**（D-04），且**仅 local 来源**可达：

- 启用官方 web onboarding/sign-in 入口：仅 local 来源放行官方 credential onboarding，并向设置壳暴露账号 launcher/sign-in/accountSignIn；远端来源隐藏入口并拒绝登录启动。**不做 per-source 回调**，也不把账号状态扩展到远端来源。
- 控制面提供本地 `GET /oauth/callback` 根路由并只转发 local 托管 Host；Host/query/cookie/fail-closed 与安全边界以 [design 23](../desktop/23-windows-support.md) §4 和 [design 25](../desktop/25-macos-swift-native-shell.md) §9.2 G01 的契约为准，本 ADR 不复制细节。
- renderer 的 `waiting-browser` 授权页每个 attempt 自动打开一次，失败时保留复制链接兜底；不拦截首屏，保持匿名连接管理器与既有离线/多来源使用路径。
- 仍不采用原生 WelcomePage、原生 account-backend 账户后端、强制更新、desktop-host、平台嵌入视图与全屏 `desktop-onboarding` 首启门；账号 token 不进入渲染端。
- 真实 OAuth 网络往返、Electron 系统浏览器/`window.open` 与 WKWebView 弹窗、GUI 登录/退出实机验收 NOT RUN。若后续需要远端账号登录或原生首启门，另行立项并重新裁决。

## 被否方案

- **维持 ADR-0007 的「无账号」旧约束**：否决——在“默认跟随上游”的用户指令下，官方 web 登录是低风险可吸收面；只修 `dshDesktop` 门而不补本地回调/自动打开仍会让登录停在等待或失败。
- **整体搬入上游原生 WelcomePage / account-backend 首启门**：否决——会拦截无账号且无 API key 的工作区，与 chamber 匿名连接管理器、多来源和离线优先冲突，且与官方 web onboarding 重复。
- **为远端来源做 per-source 回调与账号归属**：本次不做——远端来源的回调落点、origin 归属与多实例共享需要独立协议设计；本决定仅闭合 local 来源，远端入口保持隐藏/拒绝。
- **自建 chamber 账号 UI / token 存储**：否决——重复官方 web 账号协议与 UI，扩大 token 接触面；应复用官方 web onboarding/账号设置 UI，凭据仍留在宿主凭据库。
- **开启全屏 `desktop-onboarding` overlay**：否决——在 N-ctx 自建壳下会接管 `#root` 并因缺少桌面 configForms 停在加载态（design 09 §3.5③）。
- **只在 design/README 记录而不立新 ADR**：否决——ADR-0007 的「无账号」约束是历史决策记录；按 ADR 不可变规则，应以新 ADR 显式取代该部分并留下索引指引。

## 后果

- 账号产品面按 D-04 最小采纳；ADR-0007 中「无账号」约束仅由本 ADR 取代，其余 Windows 恢复与既有约束继续有效；ADR-0007 正文保持历史不变。
- 范围/设计同步：[design 23](../desktop/23-windows-support.md) §4、[design 25](../desktop/25-macos-swift-native-shell.md) §1.2/§9.2 G01、[design 09](../client/09-client-plugin-runtime-loading.md) §3.5③、[TODO](../../progress/TODO.md) C§1、[electron-frozen](../../progress/electron-frozen.md) §1、[AGENTS](../../../AGENTS.md) 当前版本范围；[decisions README](./README.md) 索引登记本 ADR。
- local 用户可经官方 web 入口登录；匿名使用、首屏加载与远端连接管理器行为不变；不新增 token 进渲染端的路径。
- 仍保留的限制：真实 OAuth/系统浏览器/`window.open`/WKWebView 弹窗与 GUI 实机 NOT RUN；多实例仅 local；remote/独立部署来源不接回调且入口隐藏/拒绝；原生 WelcomePage/account-backend/desktop-host/强制更新/平台嵌入视图不采用。
- 后续若需要远端账号登录、原生欢迎/首启门或平台视图，应新立 ADR 并更新 owning design，不以本 ADR 自动扩展。