# 28 · 右栏浏览器（Browser：原生 guest 载体 + SSH 反代）

> 契约 = 上游 `ui-sidebar-browser` **桌面端 guest 语义**在桌面壳的 native 复刻（macOS Swift：每 tab 一个子 `WKWebView`；Windows Electron：每 tab 一个子 `WebContentsView`，见 [design 23](../desktop/23-windows-support.md)）+ SSH 反代；载体决策 = [ADR-0004](../decisions/0004-swift-guest-per-tab.md)（取代 v2 iframe 契约）。macOS Electron 与 Linux Electron 支持均已移除（[ADR-0008](../decisions/0008-remove-macos-electron-keep-linux.md)、[ADR-0009](../decisions/0009-remove-linux-electron-windows-only.md)）；Electron 仅支持 Windows；范围见 [`../../progress/electron-frozen.md`](../../progress/electron-frozen.md)。

## 1. 形态与来源

右栏 `sidebar.right` 的「浏览器」页签 = 上游官方 `@deepseek-ai/dsh-client-ui-sidebar-browser`（当前 pin 见 `harness.commit`）的**桌面 carrier 语义复刻**：地址栏 + 面板内独立浏览上下文 + 工具栏「在系统浏览器打开」出口。载体 = **每 tab 一个子 guest**（macOS Swift = `WKWebView`，独立 web content process、独立非持久数据 store；Windows Electron = 子 `WebContentsView`，非持久分区按 (source, workspace)，见 design 23 §3），由壳持有；renderer 只负责地址栏/历史/store/标题/恢复/失败条与占位几何。UI、地址解析、历史、持久化、多标签、快捷键、标题、8 语言与上游同源：`BrowserNavigation`/`BrowserPersistence`/`url`/`BrowserPresentation`/`BrowserTitle`/`Browser.module.css`/`locales`/`src/index.ts` 8 个文件与上游逐字节一致并 SHA-256 冻结；`BrowserPage` 是 fork-diff 面（v3 page 契约增加 `tabId`/`carrier` 身份字段）。升 pin 时按上游触点纪律重拷贝这 8 个文件并**有意**重生成 digest（表的本地副本与 pinned vendor 两侧同时比对，任一不一致即红）；重锚是升级动作，不是放宽锁。载体实现（`NativeGuestImpl`/`NativeGuestPresentation`/`pages`）是上游 `ElectronWebViewImpl`/`ElectronWebviewPresentation`/`electron/pages`/`electron/workspace` 的语义移植，不逐字复制。**唯一有意功能差异 = SSH 反代**（forward alias 加载、external alias 投影、远端 loopback 导航期协商；载体/引擎等已知差异见 §8）。它不碰 gateway 的 HTTP 面；不做 gateway 隧道、不做共享 `127.0.0.1` 回退、不做服务端抓取渲染。

| 来源 | 地址栏 | 面板内 guest | 系统浏览器 | 说明 |
|---|---|---|---|---|
| `local` | 有 | 有 | 有（工具栏 external） | 任意 http(s) 由本机 guest 直接加载；`127.0.0.1`/`localhost` 即本机，不转发 |
| `dsh` + ssh | 有 | 有 | 有 | target host ∈ {`127.0.0.1`, `localhost`} → forward → alias `dsh-chamber-<slot>.localhost:port` 由 guest 加载；其余 host 直连 |
| `gateway` + ssh | 有 | 有 | 有 | 同 dsh+ssh；目标 = gateway 宿主 loopback |
| `gateway` + http | 无入口 | — | — | 无 SSH 隧道，远端 loopback 腿没有载体 |

**注册**：客户端包 `dsh-chamber/dsh-chamber-client-ui-browser`（`packages/dsh-chamber-client-ui-browser`）+ **deferred covered row** + 三处锁步（`DEFERRED_ROWS` / `DEFERRED_EXTRA_ROW_IDS` / `CHAMBER_COVERED_IDS`）；它是 renderer workspace client 包，由 composite 加载、**不需要 seed**。carrier 门：页面存在 `chamberBrowser` 桥 → 注册 native guest 行；桥缺失 → 不注册任何行（fail-closed；无 iframe 兜底）。官方 `ui-sidebar-browser` 在 web profile 恒禁用（desktop-only 条件）：`CHAMBER_COVERED_IDS` **不需要** skip 条目。`apply` 第一行判来源，http/畸形事实 → 直接 return；`resolveBrowserEntry` 是包自带纯函数（`local` 字面量 + `dsh-`/`gateway-` 前缀 + transport 交叉校验，legacy `ssh-` 拼写拒绝）；`sidebarRightTabs` 不进导出 inject，apply 交给 `registry-wait.ts` 用 `ctx.inject` 等它出现。右栏是 **per-session**（无 Session 无右栏，页签与 guest 按 `(session, tab id)` 记账）；forward 列表是 **per-source**（同 source 的两个 Session 共享列表）。切换 tab / 切 Session / 收起右栏不销毁 guest（`keepMounted`）；宿主显式释放路径（来源退役、手动释放）销毁该源全部 guest 并释放 forward consumer。

**入口门**：除纯 HTTP 来源外全部来源都有入口（`local` / `dsh`+ssh / `gateway`+ssh）；唯一无入口 = `gateway`+http。`mayForward` 从 source id / boot transport 派生（不新增 boot fact）。该来源门相对上游桌面（单一本地 workspace、web profile 禁用该插件）属**有意 delta**（§11）。**入口能力随壳的启动传输字重算**：每个壳的 `apply` 从该 ctx 的 `chamberInstanceId` + `chamberTransport`（boot 时经 `packages/renderer/src/shell.ts#createChamberContextSetup` 写入的传输字）解析（`packages/dsh-chamber-client-ui-browser/src/shared/source.ts#resolveBrowserEntry`）——传输机制（ssh↔http）变化不是逻辑来源身份变化：来源不退役、proof/durable 账本保留，壳在权威完整快照提交期窄重挂（design 05 §4.2），新壳按新 boot transport 重算入口（`gateway`+http 因此无入口、旧 guest 随旧 ctx teardown 释放）。

## 2. Forward 面（SSH）

### 2.1 模块与装配

forward 面由 Electron-free 的 `remote-forward-*.ts` 与 `shell-ipc-browser.ts` 装配。Swift 侧由 sidecar 持有 TCP 监听，SSH 子进程由独立监督进程管理。source delete/retarget 经 transport registry 的 source-retirement 回调收口，退出链调用一次 `disposeForwardService()`。

### 2.2 browserNamespace（持久身份键）

`<userData>/remote-browser/remote-browser-namespaces.json`（0600/ACL、原子写、损坏即重建并 warn）持久 `{sourceId, namespace, aliasHost, identity, assignedAt, retiredAt}`；确认记忆是独立文件 `remote-browser-enabled.json`（无 `confirmedPorts` 视为未确认，fail-closed）。identity 与 live transport identity 同源，任一变化 = retarget（旧 namespace 作废 + 新 alias + 关闭该 source 全部 forward + 确认记忆失效）；删除 source = tombstone，永不回收；文件不可写/损坏 → `alias-store-unavailable`，不创建 forward。

### 2.3 alias 分配

持久槽位沿用 2..254，初选 `2 + namespace % 253`，按顺序跳过已分配槽位和墓碑。253 槽耗尽返回 `alias_exhausted`。Swift 把槽位投影成单层标签 `dsh-chamber-<slot>.localhost`，同一来源的端口共用该站点名。删除和改绑退役原槽位。已存储的 IPv4 字段继续保存槽位，现有确认记录沿用 `namespace:targetPort`。

### 2.4 端口与触发

远端目标固定为 `127.0.0.1:<port>`，端口范围 1..65535，输入 `localhost` 时地址栏保留该拼写。sidecar 先尝试上次成功的端口及符合条件的远端同号端口，再选临时端口。一个端口必须同时绑定 `127.0.0.1` 与 `::1`。任一地址被占时先撤销本次已持有的监听，再选端口。监听从预留连续持有到释放。转发的首个 HTTP Host 或 TLS ClientHello SNI 必须匹配分配的站点，HTTP 还校验端口。TLS 和升级流继续由远端处理。

### 2.5 状态与错误码

状态与错误码的封闭枚举以 wire 单源为准（`packages/dsh-chamber-wire/src/forward.ts`）；launcher 侧只保留其折叠投影。

### 2.6 确认（原生消息）

该来源在当前 `namespace:targetPort` 首次转发时弹出原生确认。主进程从 registry 取得目标与来源名称。确认文案说明同机进程可访问转发地址，guest 只在内存中保留站点数据。取消为默认。对话框返回后复验 fingerprint 和 identity，迟到的确认以 `confirmation_late` 结束。

### 2.7 生命周期与清理

每次打开标签都有独立的转发消费者。关闭时立即停止交付导航目标，逐项清空该标签的解析队列，再释放它持有的转发。关闭前发出的绑定请求即使成功，也只参与清理。解绑期间关闭同样丢弃直连目标。重新打开同一地址的标签保留自己的消费者。见[解析器行为测试](../../../packages/dsh-chamber-client-ui-browser/test/forward/resolver.test.ts)。

来源持有转发，最后一个 tab 释放、来源删除或改绑、退出都会关闭前端监听和已接入连接。重连保留端口，但暂停转发到旧上游。每次 Swift 启动建立全新的 owner-only Unix socket 目录。监督进程用 stdin 管道感知 sidecar 退出，负责停止自己的 SSH 进程组和删除 socket 目录。sidecar 被强杀时，系统先释放其 TCP 监听，管道 EOF 触发监督进程清理上游。旧版 TCP 账本仍按原有身份校验规则处理，无法证明归属的存量进程留待人工处理。

### 2.8 上限、节流、认证

8/source、32 全局。每来源 2 秒内最多启动一个子进程，超额等待。每个 SSH 子进程使用独立 askpass 租约，退出释放。stderr 只做有界分类。连续三次认证失败后冷却 60 秒。密钥和 agent 沿正常 SSH 路径，密码走 askpass。OTP/2FA 不在当前载体范围内。每条转发一条独立 OpenSSH 子进程，Swift 端的 `-L` 绑定私有 Unix socket。

转发启动在分配端口及节流等待后复验来源身份。取得凭据后、启动子进程前再次核对 SSH 目的端。管理器取得停止句柄后，只探测该次启动的私有 socket。连接成功后才启用侧车监听并发布 `bound`。该状态证明当前 SSH 转发通道已经建立，目标应用的响应由 guest 或系统浏览器判断。

### 2.9 与 transport 状态的关系

`ready` 无记录 → 允许 `request`；`ready` 有记录 → 幂等复用（只更新 path）；`connecting/degraded/error` → 不预门；identity 变化 → 全部关闭 + 轮换 alias。transport 断开时有界 reconnect（成功后重置预算），失败 UI 可重试。**传输机制切换（ssh↔http）不退役逻辑来源**：forward 腿按宿主 change set 的 `forwardRevoke` 关闭（旧壳的租约随其 ctx teardown 释放，`forward.release` 幂等），逻辑来源身份、proof 与 durable 通知账本保留；新壳按新 boot transport 重算入口——http 来源不注册 Browser（§1 入口门），ssh 来源重新 acquire + 重新确认。

### 2.10 guest 集成（forward 的唯一差异承载点）

- 地址栏导航：renderer 地址解析后，若 `mayForward && host ∈ {127.0.0.1, localhost}` → `forward.request`（确认/限额）→ 以 record 身份导航 guest（`browser.navigate` 的 forward target）；**guest 加载 URL 由 main 用 record 合成 `scheme://alias:port+path`**；external 出口的 alias 投影由 renderer 从 record 字段拼（display-only）。地址栏/历史仍显示逻辑 URL。
- guest 内主 frame 导航到 loopback 目标（不经地址栏，例如页面内链接）：main 在主 frame 导航决策里挂起，向 renderer 推 `browser.forward-needed`（沿用既有 forward 面的确认/限额），renderer 完成后以 forward target 调 `browser.navigate`；成功则以 alias 重载并取消原导航，并把被挂起的目标（不是发起链接所在页）记为地址栏/历史的逻辑地址；失败走失败条。URL 只做**类别门**（必须是 http(s) loopback 目标；`::1` 等归一后的 IPv6 写法也归入类别门），但 **forward 目标只有 `127.0.0.1`/`localhost`**：renderer 对 `::1` 返回 undefined → 失败条，不加载本机 loopback。子帧/子资源不可拦（§8），ssh 来源用 content rule 拦直接 loopback。
- 离开目标 / 关 tab / 页 dispose → detach（保持既有 attach-first / 幂等 renew / late-settle 释放语义）；切 tab、切 Session、收起右栏不动作。
- external 出口：forwarded 页用 alias 投影（`frame.externalUrl`），解析中/attach 失败时禁用；direct 页用逻辑 URL。
- alias→逻辑反向投影（**降级**）：当前只做「同一 forward alias origin 内保持地址栏/历史的逻辑 URL」；不按 forward record 表对任意 alias URL 做反查，离开该 alias origin 的 guest URL 原样成为逻辑地址。通用反查（含未知 alias 显式提示）未实现，登记 [TODO](../../progress/TODO.md) D§5 #0。

## 3. IPC / wire

forward 面 4 个 invoke（wire version 3）：`forward.request({sourceId, sourceFingerprint, port, scheme?, consumer?, path?}) -> {ok:true, record, frameUrl?} | {ok:false,error}`、`forward.release`、`forward.list`、`forward.openInBrowser`；均返回判别形态。

`browser` 命名空间（main 独占 guest 生命周期，renderer 只发意图与几何）：invoke = `acquire` / `release` / `navigate`（target = direct url | forward `{recordId, path}`）/ `command` / `frame`（renderer 恒全量上报 `{tabId, lease, frame, visible, occluded}`，两侧宿主解码逐项 optional 容错）/ `keymap`（code + 四个修饰位）；push = `state`（`{canGoBack, canGoForward, loading, address:"observed", error, url?, title?}`，url/title 缺省即省略键）、`openRequested`、`forward-needed`（url 是被挂起导航目标 B，只做类别门：http(s) loopback `127.0.0.1`/`localhost`；`::1` 归一后不建 forward）、`input`（modifiers canonical = meta/alt/shift/control；双键 chord 不推送）。顺序与其它五面一致（manifest/镜像锁步）；`browser` 命名空间已两侧注册（macOS Swift shim 与 Windows Electron preload/main，载体分别为每 tab 子 `WKWebView` / `WebContentsView`），**不在** `bridge-swift-only-additions.json` 白名单（政策见 [electron-frozen.md](../../progress/electron-frozen.md) §5.2）。[ADR-0004](../decisions/0004-swift-guest-per-tab.md) 正文保留 2026-11-10 的 Swift-only 白名单历史决定；Windows Electron 恢复后 `browser` 已按 design 23 两侧注册，现行载体与通道以本设计与 design 23 为准。

- `state.address` 是 wire 额外字段（两侧宿主恒发 `observed`）；renderer 的 `BrowserGuestState`/`global.d.ts` 不含它，地址态由 renderer 按 target 自算 `empty/requested/observed`。
- 信任规则：四次复验（主帧 + 壳文档围栏 → `verifySource` 来源证明（`forward-list` 返回 ok:true 才成立，否则拒绝并写审计日志）→ source/session/tab 归属 + lease capability → 异步边界后复验）；lease 绑定 document generation + tabId + sessionId；`acquire` 在 content rule 就绪后、mint/attach 前复验 document 存活与归属；URL 只由 main 构造/放行（mayForward 来源上 loopback 目标由 main 返回 `forwardNeeded`，`navigate(.direct)` 拒绝）；伪造/越租一律拒绝并审计，验收含越权反例。Windows Electron 对偶：`proveBrowserSource` 以 `forward-list` 返回 ok:true 为来源证明、证明预算 1s；`acquire`/`navigate` 在 await 后复验 document generation、窗口、来源与 lease 归属。
- 载荷上限：`navigate.forward.recordId` 1–128 且拒收 url；`path` 走 `normalizePath`（`/` 开头、非 `//`、无控制字符/空格/`#`/反斜杠、纯 ASCII、`%` 必须 `%HH`、≤4096 字节，query 只取第一个 `?` 后同规则）；`state.url/title` ≤4096/512；`input.code` ≤64；`acquire.workspaceKey` ≤4096；`frame` 数值 finite 且按 CSS px 取整。
- **重编码（实现约束）**：renderer 发送 forward `path`/query 前按 Swift `normalizePath` 允许集重编码（合法 `%HH` 保留、裸 `%` → `%25`、其余 UTF-8 `%XX`）；逻辑 URL 与地址栏不变。实现点 = `ForwardFrameResolver.encodeForwardComponent`。

## 4. guest 载体与契约

### 4.1 宿主与几何

- 宿主：`BrowserGuestLayerView`（isFlipped）挂在壳 `webView` 之上的 contentView 子视图（contentView 已多子视图：shell material + webView，不重排）；`hitTest` 只在活动 guest rect 内命中，其余穿透给壳页面；`visible=false` 时整层不参与命中。
- 坐标：`points = cssPx * webView.pageZoom`；rect 相对壳 webView bounds 左上角；renderer 用 `ResizeObserver` + 捕获阶段 scroll + `visualViewport`/window resize + `requestAnimationFrame` 合并，只在变化时发（≥1px 或可见性变化）。scroll 只对**文档/占位祖先容器**的滚动响应：占位祖先链为 `overflow:hidden|clip`（右栏 `.rightbarCol` 自身 `overflow:visible`，但不承载内容滚动），聊天等无关 scroller 物理上不能移动占位 rect，事件本身不触发几何测量（trailing 复检会补测一次，≤10Hz；design 28 §4.1，`classifyScrollTarget`）。
- 遮挡由占位 rect 的九点 DOM 命中、浮层候选的相交矩形与显式 `setOccluded` 合成。候选含 `data-menu-popup`，因此搜索菜单的输入区也能遮挡 guest。单个文档观察器在候选增删或属性变化时安排下一帧复检。`open` 属性只在原生 `dialog` 上触发这条路径。普通几何变化期间，候选和命中检查按 100ms 节流并在结束后补测。触发遮挡、离屏或面积为空时隐藏 guest。 [覆盖候选](../../../packages/dsh-chamber-client-ui-browser/src/client/browser/guest-geometry.ts) · [浮层观察](../../../packages/dsh-chamber-client-ui-browser/src/client/view/observe-guest-overlays.ts)
- 统一的浮层生命周期信号仍登记在 [TODO](../../progress/TODO.md) D§5 #1。W-19 覆盖浮层打开、关闭与筛选菜单。
- 几何传输：每个 lease 最多一条 frame invoke 在飞，随后保留一份最新完整几何与可见状态。回执到达后才提交差异，释放或文档退役会停止旧租约补发。Swift 合并同轮窗口 resize 的裁剪，每次以 guest 原始 CSS 矩形和当前壳边界重算。面积为零时隐藏 guest 并清活动路由，窗口重新扩大时可恢复同一 lease。无变化时跳过 AppKit frame 与活动 guest 操作。
- 调试面：`DSH_CHAMBER_SHELL_DEBUG` 下 registry 的 `emitRectAudit` 在几何/可见性变化与崩溃重建挂载时打一行 `[shell][browser-guest][rect-debug]`（含 actual/placeholder/差值 ≤1pt 判据），是 macOS Swift W-20 的唯一出口；不提供查询 accessor（查询面已删）。**Windows Electron 差异（G09/P3）**：Windows 不提供 `emitRectAudit`/`rect-debug` 输出，W-20 的 debug-hook 证据仅 macOS Swift 真机项；Windows 几何验收按 design 23 §7 实机项记录，不要求该输出。

### 4.2 生命周期

- 挂载：tab body mount → `browser.acquire`（登记 lease、解析 workspaceKey、创建或复用数据 store、创建 guest）→ 首次 `browser.navigate`；失败保留地址、显示失败条。
- `keepMounted`：切换 tab / 切 Session / 收起右栏不销毁 guest；宿主显式释放（来源退役、手动释放）以及 renderer 的**传输机制窄重挂**都销毁该源全部 guest 并 release consumer（窄重挂经 ctx teardown 到达，不是 push 边）。**换壳（传输机制 ssh↔http）的 guest 回收走 ctx teardown 主路径**：壳换代 = `disposeInstanceShell` 排空旧 ctx，browser 插件在该 ctx 上的 effect 清理逐 tab `controller.dispose()` → `NativeGuestImpl.dispose()` → `releaseLease`（`packages/dsh-chamber-client-ui-browser/src/client/browser/NativeGuestImpl.ts#NativeGuestImpl`）；新壳按新 boot transport 重新注册入口、重新 acquire，**不需要**额外 A 桥退役边。来源退役由宿主侧消费既有 `desktop_ssh_instances_changed` push（`{retiredSources:[{sourceId,fingerprint}], reconcileSources?, removedIds?, retiredIds?}`，不新增 A 桥通道）调 `retireSource`：`retiredSources` 优先，按 fingerprint 只关闭该代的租约与分区；`reconcileSources` 先触发 stale-source sweep；legacy 仅 `removedIds`/`retiredIds` 时按 `dsh-`/`gateway-` 前缀展开 source id（旧载荷兼容），与 renderer 的 `retireSources` 幂等——`retiredSources` 只覆盖**真退役**（逻辑来源身份 retarget/删除），窄换代不在其中，故旧租约的主回收路径就是 ctx dispose。
- 壳文档 reload / crash：跨文档导航开始时捕获旧文档（`pendingRetireDocumentId`）。若[候选导航](../desktop/25-macos-swift-native-shell.md)被取消或取代，原文档仍在时清除待退役标志、保留租约。若已见到可信新文档首调，先结清旧文档的租约。收到新文档请求后，旧文档的迟到请求无法改回 `currentDocumentId`。可信壳文档 `didCommit` 时由 registry 释放旧文档租约和视图，已挂载的新文档 guest 保有视图及键盘路由。旧文档未知时保留已观测的存活文档及其 guest，回收其他文档。尚未观察到存活文档时全量回收。壳 WebContent 终止时释放所有 guest，保留数据分区，并退役当前文档及待退役的旧文档。**Windows Electron 对偶**：`BrowserGuestDocumentGeneration` 在主帧 `did-start-navigation`（非同文档）进入 provisional（挂起新 acquire、不回收旧 lease），`did-navigate` 提交新文档才推进代际并回收旧 lease，`did-fail-load`（忽略 `ERR_ABORTED` -3）/`did-stop-loading` 未提交则恢复旧文档，renderer-gone/close 作废当前代；旧文档/旧代 acquire、navigate、frame 等请求被拒绝并审计（迟到 acquire 不得复活旧代）。
- **Rejected alternatives（文档提交时的 guest 回收）**。窗口控制器单独清空原生视图层会拆掉新文档已挂载的 guest，registry 中的租约和键盘目标仍存活。按文档交给 registry 一并释放这些状态。
- 应用退出：销毁全部 guest；forward 清理由既有 3s 硬顶保证。

### 4.3 导航、状态与失败

| 上游 Electron 事件 | Swift 等价 | 投影 |
|---|---|---|
| did-start-navigation / did-navigate(+SPA pushState/hash) / did-stop-loading / page-title-updated / did-fail-load / render-process-gone | didStartProvisionalNavigation / didCommit + KVO webView.url / didFinish + isLoading / KVO title / didFailProvisionalNavigation·didFail / webViewWebContentProcessDidTerminate | loading、url/title/canGoBack/Forward、失败条 `error={code,description}`（NSURLErrorDomain）、guest 重建 |

失败条沿用上游 `load.failed`/`load.failed.detail` 文案；错误码为 `NSURLErrorDomain`（引擎词汇表差异登记 §8）。地址恒 `observed`（无 `unknown` 态）；SPA 同文档导航由 `webView.url` KVO 刷新并随 state push 投影；历史为 guest 原生 history + renderer 应用历史；重启恢复只存地址 checkpoint（沿用上游 store/restore 语义）。

### 4.4 存储

`WKWebsiteDataStore.nonPersistent()`，键 =（source 身份, workspace 键），进程生命周期；source 退役/删除丢该 source 的分区；站点数据不落盘、无需清除 UI（与上游 per-workspace 非持久分区同义）。guest 与壳 store 隔离。

### 4.5 键盘与焦点

每个来源在浏览器桥安装时提供稳定的按键表订阅。Cordis 激活快捷键服务时向已有页签补发，目录变更时重算，服务卸载时清空。只转发配置就绪后可执行、无冲突且原生桥能完整表示的单键组合。固定参考项只参与冲突检查。

Swift 按物理键码匹配标点和功能键，扩展键盘还可通过 AppKit 功能键字符匹配至 F24。Windows 每个网页视图独立记录组合重音键，放行随后的字符按键，失焦或主文档导航时清除记录。

**被否方案**。安装时仅查询一次服务会错过异步激活。加入固定参考项会让网页里的回车和方向键失效，丢掉无法表达的修饰键还会误拦普通按键。仅检查当前按键的 `isComposing` 会漏掉组合重音键松开后的字符输入。

`NSEvent.addLocalMonitorForEvents(matching: .keyDown)`：firstResponder 属于 guest、且按键落在 renderer 上报的 `browser.keymap` 表内（code + 四个修饰位精确匹配；primary = 平台主修饰键）→ 推 `browser.input`（带 tabId + lease；renderer 送入 shortcut 管线，target 由 lease 归属的 tab 上下文给出）；表外组合与双键 chord 原样放行（不消费、不丢键）。AppKit 菜单 key equivalents 与页面内快捷键并存；IME/编辑键归 guest。zoom：guest 自带 `pageZoom`，Cmd+±/Cmd+0 作用于**焦点所在 webview**（壳或 guest；实现 = `MainWindowController.zoomIn`/`zoomOut`/`resetPageZoom` 按 `focusedGuestWebView()` 分流），一次按键只缩一个目标、不双投；guest 占位 rect 按壳 `webView.pageZoom` 换算；无应用级 zoom 覆盖（上游同）。

活动 guest 隐藏或拆除前，宿主确认其原生视图持有 firstResponder，再把焦点归还主 WebView。键盘事件绑定当前壳文档和活动 lease。renderer 只在旧载体省略 lease 时按 `tabId` 查找。传入的租约无效或找不到对应占位时，丢弃该事件。后台 guest 崩溃时保留另一活动页签的键盘目标。

**被否方案（按键目标）**。在已知租约找不到占位时按 `tabId` 重试，可能把旧页签的关闭命令交给同编号的新 guest。**Windows Electron 对偶**：caption Edit-menu 编辑键注入目标收窄为聚焦的主窗 browser guest，否则主窗 webContents（不向 DevTools/其他窗口注入）；`editingKeyTarget` 为该次注入设置 `isEditingInput` 旁路，避免 synthetic key 被 guest 当成页面 keymap 组合消费。

### 4.6 崩溃与重建

`webViewWebContentProcessDidTerminate` → 失败条 + 销毁 guest 视图（lease 保留在 tab occurrence）；`browser.navigate` 在 `controller.isTerminated` 时先重建 guest（同 store，重新挂载几何）再加载合成 URL（forward 目标同样适用）；`browser.command` 的 reload 重建并重载 checkpoint URL、stop 停止加载；forward record 不因 guest 崩溃释放（consumer 仍属该 tab），重启后按需重协商。首次加载的有界性：`browser` 命名空间由 Swift 本地 `BrowserIPCRouter` 分派、**不经 A 桥 45s invoke deadline**（该 deadline 只约束其余 A 桥 invoke：普通 45s / runtime·update 720s）；renderer 未另设独立超时（等待期只由 push 投影失败条兜底），登记 [TODO](../../progress/TODO.md) D§5 #7。

### 4.7 引导与配置

guest 使用全新 `WKWebViewConfiguration`：无 `userContentController` 注入脚本（guest 内无 `dshChamber`）、`dataStore` = 分区、`isInspectable` = 调试开关且非打包；不加载 `about:blank#lease` 引导文档（WKWebView 无 clearHistory，避免脏历史），lease 校验在 `browser.acquire` 完成。

## 5. 安全模型

- **门（对齐上游 `browser-guests`）**：① lease 一次性挂载校验（owner=壳文档、tab/session/source 归属、指纹；`acquire` 在 content rule 就绪等待后复验）；② 主 frame 导航仅 http(s)、无凭据、非 app-host（引擎初始 `about:blank` 例外）；`blob:`/`data:` 与其余 scheme 主 frame cancel（子帧 `blob:`/`data:` allow）；③ 新窗 `createWebViewWith` 一律不建 guest：仅「http(s)、无凭据、非 app-host、且非 POST/PUT/PATCH」→ 推 `browser.openRequested` 由面板开新 tab（按 tab occurrence 限流 6 次/60s），其余丢弃；④ 权限：媒体采集 deny，其余 WebKit 无回调 = 隐式拒；⑤ 下载：navigation action 的 `shouldPerformDownload` cancel + response 的不可展示 MIME cancel（无 `WKDownload` 面）；⑥ HTTP auth：`didReceive challenge` 对 HTTP auth cancel；⑦ 证书：server trust 走 performDefaultHandling（错误自然投影失败条，不做 `certificate-error` 放宽）；`shouldAllowDeprecatedTLS` 返回 false；⑧ 对话框：alert/confirm/prompt 立即关闭；⑨ 数据 store 隔离 + guest 独立进程；⑩ guest 无注入脚本/桥；⑪ URL 只由 main 构造。
- **app-host 定义**（与上游 `isApplicationHost` 的必要差异）：只拒 **控制面 origin 的 host:port**（`127.0.0.1:cpPort` / `localhost:cpPort` / `[::1]:cpPort`），含所有 `*.localhost:cpPort`。host 先经 RT-01 归一（尾点 / 十进制 IPv4 / IPv4-mapped IPv6 / `[::1]` 与 `[0:0:0:0:0:0:0:1]` 等全展开 loopback 写法在比较前收敛）再判 loopback/app-host。请求级门 = `WKContentRuleList` **两变体**（`BrowserGuestPolicy.ruleObjects(controlPlanePort:blocksDirectLoopback:)`，输出 WebKit 接受的**顶层规则数组**，`url-filter` 只用 `^`/`$`/`.`/`*`/`+`/`?`/`[...]`/字面量/反斜杠转义——无 `|`、无 `{m,n}`、无分组括号）：**base** = block `http(s)/ws(s)://<cpHost>:<cpPort>/*`（local/非 ssh 源，只挡 cp origin）；**ssh 变体**（mayForward 来源）= base + block 直接 loopback 子资源与 ws（任意端口），先阻止 `*.localhost` 子域，再为合法的 `dsh-chamber-<slot>.localhost` 开例外，并继续封锁控制面端口。用显式枚举覆盖 `127.0.0.1`/`localhost`/`[::1]` 及其 legacy 写法（`127.1`、`127.0.0.1.`、前导零、`2130706433`、`0x7f000001`、`017700000001`、`[::ffff:127.0.0.1]`/`[::ffff:7f00:1]`、`[0:0:0:0:0:0:0:1]` 等）与 `127/8` 中除 alias 之外的段。两变体**各自独立**编译与就绪（local 只等 base；ssh 失败只影响 mayForward 源）；每次编译 3s 超时并自动重试一次，仍失败才 fail-closed（`content_rules_unavailable`），不以静默降级绕过。未枚举的混合进制/任意前导零逐段写法、其它 IPv6 展开写法与带 userinfo 的子资源 URL 登记 S-59（判据 = 真机 W-17/W-25）。
- **子帧门**：子帧导航按上游语义拦「非 http(s)/带凭据/app-host」（实现面 = `isMainFrame == false` 分支）。**可拦截性由真机探针定性（guest 页内子帧发起 http(s)/`file://` 导航，观察 `decidePolicyFor navigationAction` 是否投递、`isMainFrame` 取值）**：投递 ⇒ 按上游语义实现、S-59 可闭合；不投递 ⇒ 降级为 `WKContentRuleList` 资源级兜底（顶层规则数组；app-host 与 ssh 来源直接 loopback 子资源）并把探针证据与限制写进 §8-3；反例验收 = 子帧 `file://` 与子帧发起的下载不落盘（W-25/W-28）。
- **CSP**：Browser guest 是顶层文档。Swift 和 Windows Electron 主窗口的 `frame-src` 允许 Blob 与[固定 HTML 文档预览地址](09-client-plugin-runtime-loading.md#html-document-preview)，主窗口继续由 `frame-ancestors 'none'`、XFO 和 COOP 保护。两个桌面入口均不扩展主窗子帧来源。**ATS**：`NSAllowsArbitraryLoadsInWebContent = true`（guest 任意 http）。
- **remote-source 残余风险**：远端实例的 client 插件能驱动本页开 browser tab（http(s)/非 app-host），即可让本机 guest 访问本机/内网地址（浏览器语义，但属新可驱动面）——登记 §8；缓解 = URL 类别门不变、guest 无桥/无凭据注入、一条「远端插件不能改变 chamber/dsh 状态」验收。

## 6. 系统浏览器出口（failure/外部打开）

工具栏 external = 上游 `window.open(target.url)`，由桌面壳既有 window-open 门转系统浏览器（不自动打开）；代理页用 alias 投影（`frame.externalUrl`），解析中/失败为 null 时禁用。链接腿：`<a target="_blank" rel="noreferrer">` 触发既有 window-open 门，`isExternalLinkUrl` 为真交系统浏览器并拒绝新建窗口；Swift 对偶走 `TrustGuard` + `ExternalOpenBudget`；不新增 IPC。`forward.openInBrowser` 从记录构造 alias URL 并 await `openExternal`，独立 per-source 预算 5 次/60s；失败呈现沿用既有码（`forward_stale`/`rate_limited`/`open_failed`）。

## 7. Swift / Electron flavor

- **Swift = 载体**：guest 由主进程独占；`BrowserGuestRegistry`（lease/分区/guest 表）、`BrowserGuestLayerView`（几何/命中/遮挡）、`BrowserGuestPolicy`（导航/请求/权限/下载/证书/对话框）、`KeyboardBridge`（guest 聚焦时的 keymap 匹配与 input 推送）、`BrowserIPC`（`browser` 命名空间 registrar + push）。
- **Windows Electron 腿**：每 tab 一个子 `WebContentsView`（`electron/browser-guests.ts`），lease / 导航门 / 权限沿用上游语义，分区按 (source, workspace)，桥面同为 `dshChamber.browser`；契约见 [design 23](../desktop/23-windows-support.md) §3。
- 与上游实现的已知差异：引导文档（不加载 `about:blank#lease`）、app-host 定义、子帧门引擎可拦截性、引擎（WebKit）、错误码词汇表、非 GET popup 不可承载、z-order/rect 协议、快捷键转发（`browser.input` 带 lease、chord 不转发）、content rule 正则子集。

## 8. 已知限制与风险

1. **XFO/CSP frame-ancestors 不再适用**：guest 是顶层文档。
2. **引擎上限**：WebKit ↔ Chromium 的 UA、媒体/DRM、CSS、右键菜单、自动填充、devtools 面与错误码词汇表不同；「与上游桌面一致」以载体语义为界（[deviations](../../progress/deviations.md) S-64）。
3. **子帧门的引擎可拦截性待真机探针定性**：若 WKWebView 不对子帧投递导航决策，则子帧安全面降级为 content rule 资源级（顶层规则数组 + WebKit 正则子集；S-59 为 open，判据 = 真机探针（子帧导航是否投递 `decidePolicyFor`））；投递则子帧门按上游语义实现、S-59 可闭合。
4. **非 GET popup 不可承载**：`createWebViewWith` 拿不到 postBody → POST/PUT/PATCH 新窗一律丢弃（S-60）。
5. **原生层几何**。DOM 只能通过遮挡事实隐藏原生 guest。窗口缩放、DPR 与 120Hz 事件节奏由 W-19/W-20 真机验证。
6. **分区键含 source 身份**：同一 workspace 在不同 source 不共享站点数据（S-62）。
7. **remote-source 可驱动本机 guest 访问内网**：浏览器语义的既有面，登记 + 验收（S-63）。
8. **guest 进程数/内存**：每 tab 独立 web content process + keep-all 常驻；内存压力下 WebKit 可终止后台进程（崩溃投影承接）。**不设 guest 数量配额**：guest 随标签和来源生命周期释放。W-22 记录多标签内存。
9. **无 sandbox 开关**：guest 恒隔离（上游桌面同）。
10. **下载一律取消**：与上游一致（guest 内无下载）。
11. **站点数据非持久**：重启即失登录态（上游同）；无清除 UI 需求。
12. **系统代理、OTP/2FA、localhost 与 127.0.0.1 输入共享 alias origin**。沿用 §2 的约束。本地 relay 校验连接的首个 HTTP 请求或 TLS ClientHello，远端负责随后协议交换和证书。
13. **网页文件上传**。活动且可见的 guest 主文档在同源校验通过后可以打开原生文件选择面板。WebKit 的文件输入先校验用户手势，面板再显示目标站点并由用户选择普通文件。壳在后台将所选文件复制到该文档的私有临时目录，只把这些副本交给 WebKit。复制失败且请求仍有效时，原生窗口提示检查文件可读性与磁盘空间，文件选择回调按取消结算。目录选择和子 frame 请求取消。切换标签或启动导航会取消未完成的选择，旧文档已收到的副本保留到导航提交，供原表单完成提交。提交新文档、关闭或内容进程终止时撤销副本。 [上传边界](../../../macos/Sources/DSHChamber/BrowserGuestFileUpload.swift)
14. **Windows Electron 对偶（D-01 N/A）**：Windows Electron 使用 Chromium 原生文件选择器（跟随上游），不新增自定义上传边界；上面的站点提示/私有临时副本/提交时清理是 WebKit/WKWebView 的 macOS Swift 平台专属实现，不适用于 Windows。W-27 是 macOS 真机验收项。
15. **元素全屏/画中画**：guest 内 video 全屏依赖 `WKPreferences` 与窗口接管路径，属引擎能力面。
16. **无障碍占位**：占位 div 只是原生 guest 的几何标记（guest 是壳的兄弟平台视图、自带可访问树）——对辅助技术隐藏（`aria-hidden="true"`）且**不设 `aria-label`**，避免公告一个没有内容的「浏览器」区域；可访问名只由 guest 内容提供。面板其余控件的名字不变：地址输入与工具栏按钮各带自己的 `aria-label`，tab 标题来自 `definition.tsx` 的 `t('type.label')`；失败条用 `role=alert`/`status`。
17. **popup 链**：新 tab 请求按发起 tab occurrence 限流 6 次/60s（安全阀，超出静默丢弃；上游无对应上限，登记为安全加固）；OAuth 弹窗环由站点与用户行为决定，无应用侧跨 tab 预算。
18. **content rule 编译/超时 = fail-closed**：输出 WebKit 接受的顶层规则数组（`url-filter` 只用 `^`/`$`/`.`/`*`/`+`/`?`/`[...]`/字面量/反斜杠转义，无 `|`、无 `{m,n}`、无分组括号）；每变体 3s 超时后自动重试一次，仍失败则该变体的 acquire 报 `content_rules_unavailable`（不静默降级放行）；ssh 变体失败只影响 mayForward 源，local 源只看 base。规则在 acquire 前按 base→ssh 顺序完成编译/就绪，无迟到补装路径（acquire 必须等所需变体 ready 才建 controller）。

**被否方案（文件上传与遮挡）**。回执原始文件路径会扩大 guest 能读取的本机文件范围。仅依赖滚动和尺寸事件无法感知原地打开的无命中浮层。文件输入使用文档私有副本；浮层观察器复用原有候选矩形与命中判定。

## 9. 验收与门禁

L1–L6 见 [remote-browser-acceptance.md](../../checklists/acceptance/remote-browser-acceptance.md) §E2。macOS 套接字回归覆盖同端口双来源、双栈端口争抢、就绪前接入和 sidecar 强退回收。真实 SSH 与原生 guest 行为按真机清单验证。门禁入口为 `scripts/gates/runners/run-checks.mjs`。

## 10. 回退 / 迁移

- 迁移沿用 tab 类型、store 键与逻辑地址。已有 slot 和确认记录无需迁移。转发地址改为 `.localhost` 名称，旧转发 URL 通过逻辑地址重新打开。
- 回退：无同版本双载体（v2 iframe 载体不在本契约内）；回退 = 退回旧版本 app（其 iframe 契约与安全面随版本保留）。
- 紧急面：`chamberBrowser` 桥缺失 → 浏览器行不注册（fail-closed），不是 iframe 回退。

## 11. Rejected alternatives

- 只在导航开始时检查标签状态会漏掉等待绑定或解绑期间的关闭事件。解析器在异步操作返回后再次检查，避免把旧地址交给调用方。按记录全局释放还会中断共享该记录的新标签，因此沿用消费者级清理。

- **用已裁剪 frame 继续裁剪**会丢失窗口再次扩大时所需的原始几何。先拆视图再判断 firstResponder 会失去焦点归属依据。宿主保留原始 CSS 矩形，并在拆视图前归还焦点。

- **iframe 载体（v2）**：被否——受目标站 XFO/frame-ancestors 限制、失败不可见、与壳共享存储/进程、弹窗无反应；与「与上游桌面端一致」的目标冲突（[ADR-0004](../decisions/0004-swift-guest-per-tab.md)）。
- **同版本双载体（iframe 兜底）**：被否——兜底与 CSP 收窄互斥（兜底触发即被 CSP 全拒），且 Swift 恒有 native 桥（「无桥」在出货面不成立），双载体带来双验收/双文档/双安全面。
- **Windows Electron 恢复**：2026-12 用户裁决后改为子 WebContentsView guest 载体（[design 23](../desktop/23-windows-support.md)）；iframe 兜底仍不保留。
- **整帧节流（几何 ≤10Hz）**：被否——占位/guest 最多滞后 100ms，展开/收起/拖动时可见错位；只节流遮挡档。
- **单点/少点命中**：被否——只盖一角/一边中点的对话框/菜单会漏判；v2 的多点采样保留。
- **候选否定预判**：被否——9 点是主判据、候选 selector 只是 `pointer-events:none` 补充，否定式预判会把「非候选浮层盖住 guest」变成可见回归。
- **候选缓存保留 250ms**：被否——遮挡 due 检查每 100ms 跑一次，250ms 候选缓存会让 pointer-events:none 浮层在最多 150ms 的窗口内漏判；改为与 due 同拍刷新（QSA ≤10Hz，成本有界）。
- **整帧/阈值过滤**：被否——阈值 >1px 破坏「≥1px 才上报」契约；几何事件流用因果过滤（祖先链不可滚）而非节流。
- **服务端抓取渲染（控制面代理取页再内嵌）**：新域（登录态/JS/证书/安全边界全部重做），且把控制面变成任意 URL 抓取面。拒绝。
- **gateway 隧道（`/chamber/browser/<port>` 反代）**：把控制面变成任意远端端口的执行/转发面。拒绝。
- **由 SSH 争抢已探测的 TCP 端口**会留下释放后重绑的窗口。要求用户注册 `lo0` 别名会给普通安装引入系统前置。Swift 统一使用由 sidecar 连续持有的监听，并按来源生成 `.localhost` 站点名。共享 IP 字面量作为 URL 主机名会让本机页面与转发站点共用 Cookie 主机。
- **原生子视图在 v2 被否决、v3 重启**：否决理由是「第二套渲染路径与安全边界 + N-ctx 耦合」；v3 的目标（上游桌面一致 + XFO 可用）使该成本成立，且载体面按平台收敛到 Swift（macOS）与 Windows Electron（[design 23](../desktop/23-windows-support.md)）。见 ADR-0004。
- **窄门（只对 `dsh`+ssh 开入口）/ http 来源也给入口**：前者让 gateway+ssh 不可达；后者页签退化成第二个外链入口。维持「除 http 外全部来源」。
- **pin / retry / subscribe、renderer 内模块 + synthetic id、`sidebarRightTabs` 进导出 inject、一次性 `ctx.get` 探测、`chamberTargetKind` boot fact、把 URL 交给 renderer 构造、https 静默降级、ControlMaster 复用、Windows Job Object、alias 由 sourceId/fingerprint 哈希、加载官方包再打 vendor patch、自研 launcher / 远端转发列表 / 自定义 refusing 面板**：沿用既有否决理由（见 §13 映射与 git 历史）。
- **把 `::1` 当 forward 目标**：ssh 远端的 IPv6 loopback 转发假设不成立，且本机 `::1` 直连会绕过「远端 loopback 必须经 forward」的语义；`::1` 只做类别门，协商后以失败条结束。
- **content rule 使用完整正则（含 `|`/`{m,n}`）**：WebKit 的 `WKContentRuleList` 只接受正则子集，超出子集的 filter 会编译失败；用顶层规则数组 + 子集内显式枚举换取可编译、可测试。
- **为壳换代给 `desktop_ssh_instances_changed` 加 `remountIds` 字段**：被否——载荷有三方镜像（shim 重建对象并丢弃未知字段、Electron preload、renderer 类型）与三个消费者，且 push 载荷没有门可锁；换代真值改由 renderer 在完整权威快照提交期比较 `bootTransport` 与权威行 `transport` 得出，丢推送由回读兜底。
- **只更新 `InstanceView` 的 transport prop、不换壳**：被否——boot ctx 把 `chamberTransport`/`sourceFingerprint` 固化为不可变事实，`startedRef` 会挡住重 boot，浏览器入口/forward 判据会长期停留旧值。
- **换壳走 `retireSources`**：被否——那条路径同时清 durable 通知账本/outbox/facts/owner，而机制切换只应换壳、保留逻辑来源历史。
- **用 sourceId 变化表达换代**：被否——`sourceId = kind-id` 在 SSH↔HTTP 切换时不变，逻辑来源会随 id 存续；用 id 变化表达会把「换机制」误升级为「换来源」。
- **main 侧 guest 数量配额（8/source、32 全局）**：固定配额会打断 keepMounted 和多标签使用。租约由现有生命周期管理。

## 12. 关联

- [05](../control-plane/05-connection-manager.md) §4.1/§7.4/§7.6：N-ctx 壳常驻与 forward 面字段。
- [09](./09-client-plugin-runtime-loading.md) §4：远端 web 内容进入 shell document 的条款。
- [25](../desktop/25-macos-swift-native-shell.md)：Swift 壳窗口层级、child WKWebView、键盘与 ATS。
- [ADR-0004](../decisions/0004-swift-guest-per-tab.md)：载体决策；[ADR-0003](../decisions/0003-remote-browser-v2-iframe.md)：被取代的 v2 记录。
- [`../../progress/electron-frozen.md`](../../progress/electron-frozen.md) §3：Electron 共享契约与主窗口 CSP。
- 验收清单与残余：[`docs/checklists/acceptance/remote-browser-acceptance.md`](../../checklists/acceptance/remote-browser-acceptance.md)。

## 13. 旧节号对照（既有代码/清单引用）

本文按 v3 契约重排；下列旧节号到现节的映射供既有注释/清单的 `design 28 §X` 引用定位（v2 的 §16.x 对应见末行）。本文的 `§6.N` / `§8.N` 指该节第 N 条（编号列表），不是小节号。

| 旧节号 | 现节 |
|---|---|
| §1 定位与范围（§1.1–§1.4）、§2 决策 D1–D12、§3 能力表 | §1 |
| §4 地址栏 host/scheme、§5 右栏注册 | §1、§4.3 |
| §6 ForwardManager（§6.1–§6.9） | §2（同序 2.1–2.9） |
| §7 API（forward 命名空间）、§8 两条打开腿（§8.1–§8.3） | §3、§6 |
| §9 安全（§9.6 ssh argv 纪律） | §5、§2.8 |
| §10 Launcher UI / §12 测试与门禁 / §13 文档集成 / §14 Rejected / §15 已知限制 | §9、§1、§11、§8 |
| §16 v2 形态（§16.1–§16.10：契约/来源与通道/CSP/iframe 宿主/生命周期/IPC/安全门/双 flavor/验收/迁移） | §1、§3、§4、§5、§7、§9、§10 |
| §16.11 上游对齐（v2 契约主体） | §1、§4、§5、§7（v3 全文即其 guest 语义展开） |
