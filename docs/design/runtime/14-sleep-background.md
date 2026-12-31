# 14 · 睡眠/后台常驻（窗口收起而 dsh 继续运行）

> **状态：现行（v1 范围）**——窗口隐藏/关闭到托盘时，**本地 dsh 实例、远程隧道、控制面全部继续运行**（长时间任务进行中收起窗口不被中断），OS 睡眠唤醒后快速恢复，可选登录自启后台常驻。本文是睡眠/后台常驻的契约（关窗行为、托盘、退出确认、唤醒恢复与连接活性、防休眠、登录自启、设置权威边界）。**实现面口径（2026-12 用户裁决）**：macOS 现行壳 = macOS Swift 原生壳 + 打包 Node sidecar（[25-macos-swift-native-shell.md](../desktop/25-macos-swift-native-shell.md)）；Windows 现行壳 = Electron（[design 23](../desktop/23-windows-support.md)；Electron 仅支持 Windows）；macOS Electron 与 Linux Electron 支持均已移除（[ADR-0008](../decisions/0008-remove-macos-electron-keep-linux.md)、[ADR-0009](../decisions/0009-remove-linux-electron-windows-only.md)）；本设计的设置/退出决策纯函数（`packages/desktop/chamber-settings.ts` 等）两 flavor 共享，文中 Electron / `main.ts` 实现细节随 Windows Electron 腿现行（[../progress/electron-frozen.md](../../progress/electron-frozen.md) 登记范围）。

---

## 1. 依赖的现有事实（dsh-chamber）

| 项 | 事实 | 证据 |
|---|---|---|
| 进程拓扑 | 控制面（`createControlPlane`）、transport-manager 与全部 dsh 子进程都由**打包 Node sidecar** 持有（共享 `host-assembly`）；Swift 窗口只是视图 | `packages/desktop/sidecar-ctx.ts`、`host-assembly.ts`（Windows Electron 腿：`electron/main.ts`） |
| 断链恢复 | **已具备**：transport-manager jittered 指数退避重连 + 慢速重探（隧道断线自动恢复）；dsh-client-connection 原生 connect/pump/reconnect 循环（长活流断线自动重连） | `transport-manager.ts`（重连状态机）；`dsh-client-connection/src/client/connection.ts`（connect/pump/reconnect） |
| 托盘 | 打包态防御式最小托盘/状态项：tooltip = 产品名；菜单 = 显示窗口 / 会话待办快照（仅有内容时）/ 退出；无独立状态投影/无设置（快照来自当前可信文档，§D3） | Swift `AppDelegate.swift`（`statusItem`）；Windows Electron 腿 `electron/main.ts`（`maybeCreateTray`、`refreshTrayMenu`）+ `electron/session-todo-menu.ts` |
| 退出清理所有权 | 退出链 single-flight 完整 dispose 插件同步/本地插件子进程、传输层、控制面与 runtime 工作 | `sidecar-entry.ts` / `host-exit.ts`（两 flavor 共享退出链）；Windows Electron 腿 `will-quit` |

**结论**：进程拓扑与断链自愈已存在，本设计的全部内容都是**窗口生命周期与设置面**（关窗不杀进程、唤醒后复检连接、防休眠 / 登录自启 / 退出确认）——`hide` 窗口后没有任何东西需要额外保活。

## 2. 设计决策

### D1 关闭到托盘（v1 核心，跨平台一致）

- 新设置 `windowCloseBehavior`（**用户可设**，settings 壳固定入口「通用」`__general`，设计 15 平铺形态）：`hide-to-tray`（默认，关窗 → 托盘，dsh 继续运行）/ `quit`（关窗 = 退出应用，与现状行为一致）。
- 关窗裁决（行为契约）：设置 = hide-to-tray 且非显式退出 ⇒ **隐藏不销毁**；控制面/传输层/dsh 子进程继续运行（**macOS Swift**：`windowShouldClose` 委托 core 决策后 `orderOut`，`MainWindowController.swift` / `AppDelegate.swift`；Windows Electron 腿：`close` + `preventDefault`/`hide`）。显式退出（托盘「退出」/ Cmd+Q / 应用菜单）走退出清理 single-flight：先阻止新的 runtime 启动并中止在途 runtime operation，再并行等待 plugin-sync/本地插件子进程、transport、control-plane、runtime installer 与在途 runtime transaction；有界超时 fail-loud，不留下孤儿进程（**macOS Swift**：`QuitCoordinator.swift` → sidecar 退出链；Windows Electron 腿 `will-quit`）。**Windows Electron 退出清理超时（`app.exit(1)` 前）、`fatalMainError` 与 `process.on('exit')` 兜底**均幂等释放 host-root 租约（`app.exit` 不保证 quit/exit 事件）；恢复重启/退出腿同样显式释放（design 23 §5）。**更新退出腿例外（[design 11](../desktop/11-auto-update.md) §3）**：更新退出链的 `quitAndInstall` 关闭全部窗口并退出（窗口 `close` 发生在退出路径内；Windows Electron 现行），因此关窗裁决还接收`updateRestartArmed`——更新重启已武装时 `shouldHideToTray` 恒 false，关窗必须真正关闭；被 hide 吞掉会截断安装/重启链，留下「无窗口仍在运行」的进程（Swift 更新安装链同样武装该门，design 25 §7）。
- 设置为 `quit` 时，关窗与 `⌘Q` 一样走 D2 的本地任务检查。
- Swift 在原生关窗时按 `windowCloseBehavior` 决定隐藏或退出。⌘W 优先执行当前页面的关闭命令。该命令请求关窗时也沿用同一策略。默认 ⌘R 只刷新当前可刷新的页面。整窗重载可从「显示」菜单执行，⇧⌘R 强制重载。 [原生快捷键](../desktop/25-macos-swift-native-shell.md#513-关闭页面与录制快捷键)
- **首次隐藏到托盘的一次性确认（Windows Electron，D-06）**：Windows Electron 在首次按 `hide-to-tray` 关闭时先走 `DesktopBackgroundNotice`（`background-notice.ts`）：仅确认按钮（response 0）隐藏并写 `<userData>/background-close-confirmed`（0600，目录 0700）；取消/Esc/对话框失败保持窗口可见且不写 marker；pending 期间再次关闭只 focus 现有对话框、不重复弹；已确认或 marker 存在后直接隐藏；退出清理链调用 `dispose()`，迟到响应不再隐藏或写 marker；marker 读取失败只警告并再次询问，写入失败在用户确认后仍隐藏（下次再问）。`session-end` 置 `systemSessionEnding` 并立即 dispose/null notice；close hide 分支遇 `systemSessionEnding` 直接走 `app.quit()` 既有豁免链，不隐藏、不弹 notice（hide 守卫含 `systemSessionEnding`）。
- **前置门控：hide-to-tray 仅在恢复入口可用时生效**：托盘/状态项缺失（图标资源缺失 → Windows Electron 腿 `maybeCreateTray` 跳过 / Swift `statusItem` 构造跳过）时，非 darwin 回退现状（关窗即退出，仍受 D2 确认保护）——**绝不允许窗口被隐藏后无任何恢复入口**。macOS 无托盘也安全（Dock 图标常驻可恢复，`recoveryAvailable` 恒 true，hide 是系统惯例）。
- **隐藏窗口不消耗前台算力（行为契约）**：隐藏期 renderer 不得继续推进前台动画/发布——前台相位门 `packages/renderer/src/background-phase.ts#shouldRunBackgroundPhase` 必须生效。Electron 腿（`createMainWindow` webPreferences 不设置 `backgroundThrottling: false`）在 Electron 43.4.0 / Chromium 150 / M5 Pro 120 Hz 上的实测对照（历史证据）：
  - 关闭节流的真实后果是 Electron **永久抑制隐藏态**（`disable_hidden_ = !backgroundThrottling_`，`shell/browser/api/electron_api_web_contents.cc`）：窗口隐藏后 rAF 仍 120/s、帧照画照交换、`document.visibilityState` 恒 `'visible'`、`visibilitychange` 0 次。于是 `packages/renderer/src/background-phase.ts#shouldRunBackgroundPhase` 的前台相位门控在Electron 上 **从不生效**，隐藏期 renderer CPU 最高 28.1%（上游常驻动画 19.0% + 发布 19.4%）。
  - 恢复默认节流后同一测量台：隐藏期 rAF 0、CSS 动画暂停、`visibilitychange` 恢复，renderer CPU 0.0–0.1%；**网络流不受影响**（该轮实测的载体是页面 SSE；design 26 §D6 之后长活流走页面通道 WS，同为网络流、结论不变）（隐藏 9s 收 9/9 条、`maxGap` 1005ms、0 错误），唤醒后的连接复检走宿主事件（Swift：`didWakeNotification` → `__host.systemResume`；Windows Electron 腿 `powerMonitor.on('resume')`）→ `dsh-chamber:system-resume` 的推送（非计时器，不受节流影响）。被节流的只有<1s 定时器（100ms→1Hz；1s 保持 1Hz），3s/15s/30s/60s/120s 各档看门狗节奏不变。
  - **Swift 腿**：实机取证确认窗口隐藏时（未区分最小化与其他 Space）WebContent 仍 24–25% CPU 且 `document.visibilityState` 仍为 `visible`（WebKit 不把「不在可见 Space / 完全遮挡」映射到页面可见性）⇒ 宿主在可见性变化时向页面派发 `dsh-chamber:shell-visibility` 事件（`detail = {visible, occluded, active}`，覆盖 orderOut/最小化/Cmd+H/失去 key/遮挡与另一可见 Space/恢复/导航重放；`active = NSApp.isActive`、`occluded = visible && !window.occlusionState.contains(.visible)`；同值去重、失败 loud 不阻断、didFinish 首次注入并每次导航重放；旧壳缺 `active` 的回退见下条）；页面 `shell-visibility.ts` 归一后供 `background-phase.ts#shouldRunBackgroundPhase = document.visibilityState === 'visible' && isShellVisible()`（无事件默认可见，浏览器直开/SSR 保持旧行为），相位消费方统一经该门判定、不在消费方另开第二判断（`InstanceView` 的 1Hz 会话健康采样、`session-facts-source` 的静默对账、`use-shell-retry` 的图返回探针、**每源 mux 的 30s 基线对账**——隐藏/遮挡期只留 5 分钟自愈兜底，恢复边沿对每个观察者立即 `reconcile()` 补偿一轮——同经该门，见 §7「隐藏期不采样、不重臂」）；恢复补偿订阅同一事件的 visible 边沿（visible 且未遮挡）并与页面 visibilitychange 共用一轮去重（250ms），隐藏态没有页面事件也不会漏掉「恢复后补偿一轮」。**边界**：相位门同时停掉壳侧两个常驻定时器——6.7Hz 拖拽板轮询（停表，遮挡只停表、隐藏才清 drag 快照）与 1Hz 渲染看门狗（停表并 reset 证据），映射 = `ShellPhasePlan`，落点与取舍见 [design 25 §5.7](../desktop/25-macos-swift-native-shell.md)；边沿是主事实通道：可见边沿后 250ms 补读一次、停表期每 30s 低频补读兜底（同值命中派发去重，不成环），漏接的可见通知最多 30s 自愈。不断 vendor 会话流，隐藏壳的 WS/React 仍跑（design 06 §4.2 的隐藏壳降载裁决）。**验收**：手工清单归 §5；验收程序归 `docs/checklists/`。
  - **前台定时器**。[统一相位门](../../../packages/renderer/src/background-phase.ts)合并文档和宿主事件。隐藏或完全遮挡时，页面撤销会话采样、启动耗时显示、连接和注册表刷新、托管运行时探针、聚合与挂载检查、压力采样、图恢复探针以及订阅静默检查的周期表。连接与注册表共用一个周期，注册表仍要求监听已就绪。[Git 协调器](../plugins/08-git-worktree-plugin.md)消费同一相位。仅应用激活变化不会重启这些周期表。Markdown 解析与历史回填也只订阅实际前后台转换，原生消息与文档可见性事件报告同一变化时只处理一次。恢复时重新计时，共享补偿轮仍负责事实、连接和预热的错峰刷新。没有实时订阅的来源依赖轮询交付后台通知，保留其交付周期。
  - **Rejected alternatives（前台定时器）**。只在回调入口返回仍会按秒唤醒页面，还会漏掉两次采样之间的短暂遮挡。把所有网络时钟一起暂停会丢失后台完成通知。由每个周期任务在恢复时立即重拉又会重复现有的补偿轮。
  - **纯 CSS 动画的相位投影**。相位门关闭时用 `document.getAnimations()` 找到现存的 CSS 动画及其伪元素的宿主，只对这些宿主标记暂停。隐藏期间捕获新到的 `animationstart`，按同一规则暂停。每次启动最多新增一个宿主，沿集合游标检查至多两个宿主，清理已脱离文档的暂停标记。恢复可见只移除本次写入的标记，保留动画原有的 CSS 播放状态。缺少 `getAnimations` 的引擎沿用文档根属性回退。Swift WKWebView 在两个 SSH 测试来源和约 45,000 个 DOM 节点下，同机各 6 次模拟遮挡恢复，恢复事件到下一次帧回调由 80–97 ms 降至 0–2 ms。 [相位投影](../../../packages/renderer/src/phase-attribute.ts)
  - **Rejected alternatives（CSS 动画暂停）**。用根节点属性批量开关后代规则，会在恢复时让 WebKit 重新计算已挂载会话与侧栏的样式。用 Web Animations API 逐个 `pause()` / `play()` 会接管动画作者的播放状态。按插件维护静态名单会漏掉动态加载的动画。每次启动都检查全部已暂停宿主，会让一批新动画的检查次数随数量平方增长。
  - **横向标签条。** 当前视图完成启动并揭示后，窗口可见时观察右栏 Dockkit 标签条及标签宽度。条带确有横向溢出时启用渐隐遮罩及两条滚动时间轴。离屏、遮挡、等待揭示或无溢出时移除时间轴。单纯暂停动画会保留时间轴对象。 [溢出观察](../../../packages/renderer/src/dockkit-tab-overflow.ts)
  - **两条门不得混用（相位门 ≠ 注意力门）**：相位门 = `document.visibilityState === 'visible' && isShellVisible()`（可见且未遮挡；后台算力/采样停表/keep-awake）语义不变；注意力门 = `pageForegroundOf(detail, docFacts) = docFacts.visibilityState === 'visible' && isShellVisible(detail) && (detail.active ?? docFacts.hasFocus)`（页面可见 ∧ 窗口在屏 ∧ 应用前台），只服务未读与横幅（[06 §4.2](../client/06-sidebar-enhancements.md)、[19 §3.3](../client/19-notifications.md)）。页面侧单源 = `packages/renderer/src/page-attention.ts`（纯谓词 + `currentPageForeground()` + `subscribePageForeground` 边沿）；`active` 是既有壳可见性事件的 additive 字段（`NSApp.isActive`），**不新增派生字段、不建第二事实通道**；orderOut 前的强制 `.hidden` 派发合成 `active=false`（`visible=false` 已压过注意力，非实时激活读数）。**回退边界**：detail 缺 `active`（旧壳/web 直开）时用 `document.hasFocus()`——旧壳在子 webview/原生面板抢焦点时可能抖动，新壳 `active` 在场不受影响；无壳事件时注意力边沿退化到 window focus/blur + `visibilitychange`。**取舍**：注意力边沿不复用 `page-schedule.ts` 的 focused 读数（该模块无订阅 API），改为新增 `focus`/`blur`/`visibilitychange` 监听并复用既有壳事件单订阅——成本 = ≤3 个页面监听（window focus/blur + document visibilitychange）、每条边沿 1 次回调、无计时器、无 RTT；去重基准 = 订阅时的派生布尔（初始不 notify）。
  - **可见性派发**。应用激活、主窗取得 key 和恢复显示共用一次窗口事实采集与派发。每个回调只采一次，同值仍允许 key 单独改变宿主聚焦事实。仅离屏才重置主窗显示通知，普通应用切换不会上报系统唤醒。可见性变化驱动 keep-awake 和拖拽观察。切回可见后 250 ms 复检一次，隐藏或完全遮挡时改用 30 s 周期兜底，切换时撤销旧定时器。渲染卡死探针另要求应用激活，失活即停表并清除先前证据。同相位强制重放只补送事实。
  - **切回耗时**。[Swift 可见性派发](../../../macos/Sources/DSHChamber/ShellVisibilityDelivery.swift)用单调时钟记录已加载页面恢复可见、未遮挡且应用激活至事件成功回执的时间。达到 150 ms 时，`logs/shell.log` 的「前台可见性回执耗时」包含重试次数及最后一次派发的同步监听耗时 `dispatch`。计时不可用时记 `unknown`，不影响派发。启动、强制重放、失效文档和过期回执不入样。没有回执时也没有耗时行。
  - **主循环与页面的区分**。[原生采样](../../../macos/Sources/DSHChamber/ShellPerf.swift)复用看门狗的 1 s 定时器。相邻采样间隔超出周期至少 150 ms 时记录「前台主循环采样延迟」，重新激活后从头计时，不单独参与重载。该值受系统调度影响，短于采样周期的阻塞可能落在两次采样之间。可见性回执还包含 WebKit 排队、重试和回调调度。三个读数与[页面交互计时](../../../packages/renderer/src/return-interaction-timing.ts)的 `dsh:return:view-interactive`、`draft-frame`、`scroll-frame` 可能重叠，不能相加或仅凭其中一项归因。
  - **被否方案（可见性回执）**。若每次派发都等待前一份事实确认，挂起的隐藏页面会挡住真正的前台事件。复用已有回执观测耗时，不增加定时器或页面往返。
  - **Rejected alternatives（Swift 渲染看门狗）**。只门控宿主而保留页面自续链，窗口失活后仍可能执行页面定时器和帧回调。把宿主的每秒期限检查也变成探针，会增加 JS 求值和帧唤醒。只让 tick 提前返回会继续唤醒进程，并使旧证据可能跨激活期残留。仅停探针会留下已排队的重载。统一取消又会丢失真实 WebContent 终止后的恢复。
  - **keep-awake 条件**：`ProcessInfo.beginActivity` 只在 `keepAwake` 开启**且**窗口可见时持有；orderOut/最小化/切 Space（遮挡）后释放、恢复可见重新持有；默认 off 与启动期 reconcile 语义不变（[design 25 §5 E7](../desktop/25-macos-swift-native-shell.md)）。
  - **Rejected alternatives（Windows Electron 腿）**：① 保留 `backgroundThrottling: false` + 新增「窗口隐藏」IPC 推送由渲染侧暂停动画/发布——多一条宿主桥面（preload / bridge manifest / 锁步测试）而收益已被恢复节流完全覆盖（隐藏期已是 0.0%），故不采纳；② 运行时`webContents.backgroundThrottling = true`——实测对**已隐藏**窗口不生效（rAF 仍120/s、`visibilityState` 仍 visible），只在建窗时有效，故不作为恢复手段。
  - **恢复错峰**：统一可见相位恢复后给界面一次绘制机会。先推进 watchdog 与屏上、本地 facts，其他来源依次对账。连接、注册表与托管运行时刷新随后启动，探针提交后才推进预热。mux 在同一连接世代至多发出一条 baseline，在途后收到的新事件引发有界重采样。后台 `session/follow` 按队列间隔至少 120 ms 打开，最多持有两个首包名额，名额在首次交付、流结束或 1.2 秒保护到期时归还。有会话需求的请求进入来源队列后，屏上、选中及本地来源立即派发，等待中的来源一旦选中也立即放行。`session/control` 的来源事实独立派发。
  - **Rejected alternatives（恢复错峰与后台打开 pacing）**：① 恢复时一次性并行推进全部来源（主线程与宿主请求波峰值最高，正是要削的突发）；② 只恢复屏上来源、其余留到下次激活（隐藏源事实陈旧窗口变大）；③ 用固定 delay 线性串联（无自适应，来源多时总时长线性增长；改为事件门 + 有界名额 + 1.2s 首包保护）；④ 后台 `session/follow` 不设名额（冷启动/恢复波占满宿主打开预算）。
  - **Rejected alternatives（Swift 隐藏态）**：① 只读 `document.visibilityState`——另一可见 Space/完全遮挡下 WebKit 仍报 visible（实机证据），门不生效；② 私有 SPI 改 WKWebView 可见性/节流——非公开面、升级即碎；③ 隐藏期暂停/断开每壳 vendor 会话流——与「会话保活」及「mounted shell 是行权威」冲突（design 06 §4.2），需产品裁决，不采纳；④ 隐藏/电池时把刷新率降回 60fps——建页后改 `PreferPageRenderingUpdatesNear60FPSEnabled` 实测不生效（[design 25 §5.1](../desktop/25-macos-swift-native-shell.md)），不采纳；⑤ 遮挡即释放（隐藏后销毁 WKWebView、恢复时重建重载）——通知与徽标的**事件判定**由页面计算（`use-notifications`/`use-badge-count`，主进程只裁决投递），而控制面不消费宿主帧（根 [`AGENTS.md`](../../../AGENTS.md) 的边界），释放整页等于把 facts 消费搬进宿主：成本高一个数量级；且壳常驻本身已由 [design 05 §4.1](../control-plane/05-connection-manager.md) 裁定为 keep-all（无常规空闲退役），故不采纳；⑥ 隐藏期完全停止页面定时器（clearInterval）——恢复后需要重建定时器与一次性补采，反而引入漏采窗口，改为「每条拍过统一门、间隔保留」。
- `showMainWindow()` 保留：隐藏 ≠ 销毁，`activate` / `second-instance` /托盘点击 → `show()+focus()`；销毁后才走重建分支（现有逻辑已覆盖）。Windows Electron 主窗以 `show:false` 隐藏创建，只在首个 `ready-to-show` 显示一次（隐藏到托盘后的 reload/导航不重新显示；加载失败未就绪不显示，走既有 fatal/恢复框）；`webPreferences` 显式 `webSecurity:true` / `devTools:true`、无 `webviewTag`（design 23 §2）。

### D2 退出确认（quitRisk 投影）

- `quitConfirmation` 默认开启。普通退出读取本地宿主的实时任务状态（两 flavor 共用 `local-task-protection.ts` 的 `inspect('quit', updatePending)`：activeTasks / scheduledTasks / installToken；不再用 `computeQuitRisk`、`localRunning` 或进程/页面列表推断），提示运行中的代理（含子代理和待审批回合）、排队的下一步或下一轮消息、运行中或正在停止的后台任务，以及已加载会话中仍在计时的定时提醒。提示列出实际受影响的类别。仅有远程工作时直接退出。关窗隐藏只取窗口设置。失去本地任务事实时，提示继续等待或强制退出。
- macOS 的 Sparkle 和 Windows 的更新器共用[安装前检查契约](../desktop/25-macos-swift-native-shell.md#update-task-protection)。显式重启安装只检查活动任务，退出安装也检查定时提醒，即便关闭普通退出确认也执行。用户取消后释放令牌并保留已下载状态。Windows 的 `before-quit`、进程信号和恢复动作共用退出协调器，等待期间合并请求，最终放行前再核对待装状态与任务交接，见 [design 23](../desktop/23-windows-support.md) §2、§6。
- **恢复动作任务保护**：Windows Electron 的恢复框动作（退出/重启/安全模式重启/禁用插件）同样经 `local-task-protection`：`inspect('quit', true)`（含定时提醒；恢复退出若有 updatePending 取 installToken）→ 有活动/定时任务或禁用插件时确认（restart/safe 用重启确认、disable-plugins 用 profile 确认、updatePending 退出用更新任务确认；默认安全项=取消/稍后）→ `prepare(token)` → 清理链/重启/插件恢复。非退出恢复动作在更新待装（updateDownloadReady）、安装授权在途、退出确认/退出在途时拒绝并回恢复框显示 `recoveryWaitForUpdate`；恢复退出在更新待装时走安装前检查并在清理后走正常 quit（exit 0）以安装更新、在安装授权/退出确认在途时拒绝；恢复侧在 confirm 后、prepare 前并清理后再采样 live `updateDownloadReady`：非退出动作发现待装即拒绝并回恢复框显示 `recoveryWaitForUpdate`；恢复退出清理链后以 `preparation.updatePending || livePending` 决定正常 `app.quit()`（exit 0 安装）或 `app.exit(1)`；取消/失败回恢复框不硬退（任务保护取消清理 inspection token）；恢复框不可用按 fail-closed 先清理链并释放租约再退出；恢复动作与 `authorizeUpdateInstall` 互斥，`before-quit`/`authorizeUpdateInstall` 在 await 后复查 `quitConfirmed`/`systemSessionEnding`。恢复框默认项与 Esc 落安全项，与 Swift `RecoveryDialog`（Return=普通重启、Esc=退出）不同（intentional-diff；S-43 只指退出确认框 Esc，不适用于恢复框）。
- **被否方案（任务检查）**。以本地进程存活决定是否提示，会把空闲实例误当成活跃任务。页面会话列表无法权威读取后台任务、排队消息和已启动的提醒，因此通过宿主检查。
- **豁免：系统关机/注销不确认**——`NSWorkspace.willPowerOffNotification`（注册在 `NSWorkspace.shared.notificationCenter`）置 `sessionEnding`；`applicationShouldTerminate` 最前复用已确认分支，跳过 quitFacts 与确认框（确认框在开时先 `abortModal`），应用重新激活（`NSApplication.didBecomeActiveNotification`）时复位。依据 = 上游桌面 `powerMonitor` 的 shutdown 分支置 `sessionEnding`（Windows Electron 同源）。复位腿 = 应用激活；登出被取消且应用始终未失活时标志可能残留到下一次激活（真机验收项）。
- **被否方案（关机/注销豁免）**：不观察 `willPowerOff`（无法区分系统结束与应用内退出）；用 `NSWorkspaceSessionDidResignActive`（Fast User Switching 也发，会误置位）；在关窗委托里豁免（系统注销走 terminate，不必然经关窗）。
- **单飞**：`quitRequested` 标志置位后不再重复弹确认（防连点/双路径触发两次对话框）；异步退出清理也有独立 single-flight（Windows Electron 腿 `will-quit`），第二次 quit 事件继续 `preventDefault`，不能因首轮已把 controlPlane holder 清空而提前退出。Windows Electron 的确认/消息对话框（任务、恢复、更新、凭据、源切换、运行时变更与转发授权）统一走共享 `visibleDialogParent`/`visibleDialogWindow`：主窗可见且未最小化时才附父窗，隐藏到托盘或最小化时以 parentless 显示（不抛 unavailable）；HostEdges `showNativeMessage` 委派 `edges.showMessage`，main 的 `showVisibleMessageBox*` 与 electron-edges 共用同一 parent 判定。
- renderer 崩溃/无响应恢复 timer 由窗口生命周期持有（**macOS Swift**：`RendererHangWatchdog` / `RendererRecoveryPolicy`，design 25 §5 E19；Windows Electron 腿 `render-process-gone`/unresponsive 支路）：新导航、恢复或窗口 close 会清旧 timer，quit 在途禁止 reload/show/loadURL 失败路径复活窗口或重入 teardown。

### D3 托盘增强（可选）

- 状态 tooltip = 产品名（不再拼诊断 URL/连接状态；诊断进日志），与 Swift `MainWindowController.displayName` / 上游 aboutProduct 一致。
- 菜单：显示窗口 / 会话待办快照（标题、前八项、剩余条数；仅当前文档发布非空快照时出现）/ 退出；左键恢复主窗；待办菜单契约见 design 25 §5.10，Windows Electron 对偶见 design 23 §4。
- 保持防御式构造（无图标资源/构造失败 → 跳过并日志，绝不阻塞启动；Windows Electron 腿沿用 `maybeCreateTray` 的 try/catch 语义，Swift 为 `AppDelegate` 的 `statusItem` 构造）。
- **不做** OpenChamber 式会话级托盘状态机（会话业务归各实例前端 runtime；托盘只呈现当前文档发布的待办快照，不轮询宿主，P2 纪律）。

### D4 唤醒恢复与连接活性

> **单一所有者（会话链重构）**：本节的判定与记忆不再散落在各执行器里。① **载波**：四条替换入口收敛为 `RemoteStreamMuxClient.requestCarrierRebuild`，判定由共享 reducer（`packages/dsh-stream-state` 的 `reduceCarrier`/`decideRebuild` + `tables.json`）持有，执行器执行返回的effects，并只消费包给出的两个纯谓词（`earliestRebuildAt` 的窗口时刻、`isEvidenceBackedRebuild` 的证据/启发式分类）；本地不保存 reason 清单，延迟重排的 reason 取 effect 的裁决值而不是请求字面量；**静默判定也在 reducer**：执行器随 `rebuildRequested` 上报 `framesSinceSend`（本次发帧以来自当前 socket 收到的帧数），零帧把 `openingStall` 归为 `socketNoFrame`（不受 streak 门限），有帧则任何显式静默 reason 都被拒绝；宿主只回读 effect 的reason 作为取证标签，不再自判。开帧期限/握手期限/静默下限只在 `tables.json`/`tables.ts` 单源；`remote-retry-policy` 只持重试常数、不持副本（单一所有者规则见 I2）。
>
> 物理替换记录替换瞬间的 `ConnectionGeneration` 对象；逻辑流重试道在 `current === lostGeneration` 期间只 push 等待新代，到期（`REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS`）以一次重开兜底；socket loss 不耗重试、只等扇出抖动；发送前 socket 已被替换/关闭的拒绝同样按失代打标；事件代自身的开帧仍走裸 `mux.open`，因此闸只在 `RemoteStream` 的重试等待上，不在 `waitForSocket`/`mux.open`。
>
> **开帧期限装载也已归 reducer**：`openingStreaks`/`streamRequestKeys`/`openingPhases` 由 `openingSent`/`openingExpired`/`openingAnswered`（首帧交付即结算）/`episodeClosed` 维护，宿主只上报观测、执行 `armOpeningDeadline` 等 effects；开帧期限由共享表 `OPENING_TIMEOUT_MS` 提供，从发送起固定为 60 s。**身份边界（本地无旁路）**：vendor 的 `open(signal)` 回调不携带流 token，跨重试道的稳定身份仍是 endpoint+payload 摘要（`streamOpeningKey`）；真正的 per-stream token 或宿主侧首帧期限见 `docs/progress/TODO.md` A§4 第③条/A§8。**退役 tripwire**：`verify:upstream-lifecycle-contract`（四方注册）钉住 pin 源的两半——宿主 `follow` 仍以 opening snapshot 开帧且**无期限**、客户端 `doOpen` 仍无界 await；客户端侧保留固定上界。
>
> 上游宿主携带首帧期限后，才轮到重新评估**客户端期限本身**是否退役。② **页面生命周期**：五个账本由**单世代注册表**（`sourceId → {epoch, incarnation, state}`，`packages/dsh-stream-state`）的投影持有——指纹变化只在权威 roster 刷新处 `reincarnate` 换代；容器保留显式 epoch 的错代围栏（G-D）：epoch 是同一 source id **跨退役单调**的高水位，高水位随注册表值以不可枚举内部标记携带（不引入模块级状态），故退役出表（`retainSourceIds`）不重置计代、同 id 再入代（同指纹或新指纹）继续递增，旧代迟到事件的 epoch 永不与新一代重号、不能穿过围栏；渲染层派发点按当前 epoch 派发且当前没有异步捕获点（迟到回执不得作为新代事实新增生产路径；未注册来源的 delete 类账本写直接丢弃，不懒注册幽灵代）；App 侧只剩活视图（P4：删 `incarnationKey`/`retainSources` 键式记录面）；③ **露屏**：遮罩分类与会话面持有合为一次 `decidePresentation`；帧带 `veil`（released/held/actionable）与绝对 `releaseAtMonoMs`，   只有 `planVeilTimer` 能把期限换算成定时器（held 必 >0ms；非 held/坏钟 = `null` = 不挂），hero/settling 越 70s 外层保险即 `actionable` 揭示租客、   absent/unknown 走 2s 兜底、未 settle 过了反馈窗给可操作面（P2：删除「越界后 0ms 重臂仍不出租客」的旧形态；`unknown` 不再折进 hero）。
>
> **Rejected alternatives（遮罩定时器形状）**：曾保留数值哨兵表达"不挂"（`0`=非 held、`Infinity`=坏钟）——`0` 是有限数，调用方的 `!Number.isFinite` 守卫放它过去并挂出 0ms 定时器，在"每次渲染读钟 + tick 是本 effect 自身依赖"的形状下自激（实测 3.4e4 次/秒安装、等量清理、主线程 48% 在 WebKit 定时器堆），且两个哨兵是同一操作语义的两种写法；故改为 `number | null` 单义出口，由类型系统强制调用方处理"不挂"。④ **等待形状**：`withDeadline` / `waitForCondition` / `retryDelayMs` / `createSingleFlight` 四个原语替换手写计时器记账（B6 七站点中 W1/W2/W3/W5/W6 已迁；W4 不做，W7 因异步探测不适用）；⑤ **阈值**：三条阶梯的值集中于 `tables.json` 的 `ladders`（`authority` / `streamHealth` / `delivery`），   消费方直接读表（producer probe、App escalation、open-in）；`scripts/gates/checks/verify-ladder-table-parity.mjs`   保留为「未来本地声明」的漂移守卫（自测见同目录 `.test.mjs`）。
>
> 阶梯**调度半**（tier/cooldown/配额/窗口/证据门）由   包内 `planLadder` 单源持有；**边界**：open-in 的具象 `resync()`、producer 权威执行端的 I/O 仍在宿主，   引擎只持调度（字段级注记见 `ladder.ts` 的工厂）。⑥ **时间与账本**：`src/time.ts` 是「可用钟/滚动窗口」的唯一所有者——NaN/±Inf/回拨只保守持有（never release/0ms），   `rebuildsAt`/dispatch 账本只在窗口内保留；适配器不再各自比较时间戳（G-B/G-C/G-F）。⑦ **取证**：包内 `forensics.ts` 是唯一常驻环形缓冲（默认 cap 256，记录时脱敏，非有限时间戳保守为 0）；api-gateway 的   `StreamForensicsReporter` 记录每次载波决策（含 `carrier-rebuild`/`carrier-throttled` 事实），request/snapshot 触发面（`dsh-chamber:stream-forensics-request` → 逐条 snapshot）随页面终局账本退役而失去生产   dispatcher/listener，保留为调试导出面；live 页事件不变（P5）。
>
>    对照数据以 `node scripts/refactor/stream-state-metrics.mjs --check` 的输出为准（集成后快照见   `scripts/refactor/stream-state-baseline.json`）。**会话事实单一权威**：运行位/「静默完成」只有一套判定。纯 reducer `session-authority.ts` 持有每会话 episode、N=2 权威确认与恰好一次的完成边沿；`ladder.ts` 的一个引擎以两个实例运行（producer 的 probe ladder + App 的 reconnect/notice escalation）；producer 执行端（`packages/dsh-chamber-client-core/src/session-fact-reconcile.ts`）只做官方 store 读、独立 unary 读与 tier-3 写回（只写 false、写后自校验）。完成通知由 `notifications/projection.ts` 单点裁决（两条证据、一个账本键空间），运行位判定不经 planner/回执链。
>
> 异步读写的归属也由同一 reducer 签发：每次 running episode 有单调身份，`readRequested`产生带来源代际与 episode 集的读票据；仅最新待读票据能提交基线，已结束或重跑的 episode不消费旧读。`correct` 效果另带唯一写票据，结果须同时匹配写票据与 episode，旧写回不能结算同名会话的新运行轮次或同轮重试。producer 保持单飞，但在途收到的请求会合并成下一次官方 store tick；来源换代时清空 probe 配额/故障证据，在每次 await 后核对代际，销毁后不再写回或发布快照。一个读轮中若形成多个独立 `correct` 效果，执行端逐个结算。每次权威读另带 5s 硬预算（`withDeadline`，I-11）：读链挂起（含上游单飞悬挂）至多让本拍记 degraded证据，不冻结 ladder（预算只结算本次调用，不替调用方取消底层操作）。probe ladder 的 `sticky` 直接取 reducer 保留的 episode：官方列表尚未完整时，原有运行轮次不会因当次缺席而消失；独立列表只覆盖部分轮次时，未覆盖项保持故障证据，不能记健康进度。**缺席作证**：unary 全量列表缺席 + 两次独立读一致 ⇒ 判 stale 并可写回（由 N=2 与 host-wins 自愈兜底）。
>
> **被否替代**：① 保留官方 refresh 作为每轮首个相位——vendor `refreshList()` 对失败照常resolve（观察不到），等于第二层不透明兜底，且 refresh 成功路径不能替代独立读的证伪面；② 保留 App 侧第二 planner——同一事实两个所有者，跨模块不变量锁不住；③ 用 TTL/latch 在显示层覆盖 running 位——第二份权威，TTL 到期旧位复浮（首版方案已被否）。**Rejected alternatives（异步归属）**：只比较来源代际会放过同代快速重跑及同轮写回重试；只在执行端加序号不能约束纯 reducer 的迟到结果，也不能让 `correct` 效果携带其归属；丢弃在途新增的 tick 请求会让换代后的首个对账必须等下一次外部广播。票据与 episode身份因此由 reducer 持有，执行端只执行票据并合并新的 tick。仍未闭合：阈值真机校准（60s probe / 190s reconnect / 310s notice）、ssh 远端写回时延、macOS 腿、动作的**集中日志面**（机内 Local Storage 有界环 `dsh-chamber.authority-log.v1`已落、跨重载可回读；控制面集中 verb 未做）。校准程序见 [session-authority-calibration.md](../../checklists/acceptance/session-authority-calibration.md)。

**被否方案**：

| 方案 | 为什么否 |
|---|---|
| 保留各执行器的分散判定，只在其上加锁 | 锁只能串行化同一进程内的调用；被否是因为它锁不住**跨模块不变量**（同一时限两份记账、同一阈值两处取值、同一载波两个所有者）——本次三类症状都出自这类不变量 |
| Swift 与 TS 各写一份载波契据、各自维护 | 漂移无法机器检出；载波阈值由纯 TS 包所有，Swift 的 `CarrierDecision` 只镜像所需决策，由 `scripts/gates/checks/verify-stream-state-swift-parity.mjs` 与 `verify-ladder-table-parity.mjs` 钉住。Swift 窗口恢复由原生 `RendererHangWatchdog` 和 `RendererRecoveryPolicy` 所有。 |
| 把 DOM 适配与提示运行壳也收进纯包 | 纯包必须零 import（`packages/dsh-stream-state/scripts/test.mjs` 会红）；DOM 面是各宿主特有的、与「单一所有者」判据无关——移动适配包不在本仓，其约 9 成行数正由此构成 |
| 把所有等待形状都换成原语 | `host-graph` 的异步探测重试环表达不了（`waitForCondition` 的谓词是同步的），`journal-stream` 的 `AbortSignal.timeout` 已是标准原语；故逐站记录「不迁」而非硬套 |
| 容器按条目是否在表计代（退役即重置 epoch） | 同 id 再入代的 epoch 回到旧代数值，旧代迟到事件即可穿过 G-D 围栏作用于新一代；故 epoch 高水位随注册表值以不可枚举内部标记携带，退役出表不重置、跨退役单调 |

**Swift 载入状态所有权**：原生探针、重载预算和失败页面的所有者是 `RendererHangWatchdog` 与 `RendererRecoveryPolicy`（不存在 `LoadState` 的 TS/Swift 镜像）。保留 `CarrierDecision` 的跨语言锁步，因为载波阈值仍由 TS 表提供。**Rejected alternatives**：把 `LoadState` 再接到 Swift 恢复链会形成两套探针计数、重载预算和失败判定；只保留镜像与测试则继续让未执行的模型看似覆盖了原生行为。

**不变量契约（反补丁波次，门禁先行）**：下列七条是流状态链的验收不变量；每条都有机器门禁，且门禁先于修复提交（红先于绿）、都带负控——「无门禁的修复」不进入本链。

| # | 不变量 | 判据 | 门禁 |
|---|---|---|---|
| I1 | 无出口不等待 | 每个等待有期限+触发者+可见出口；拒绝必须产生动作或状态迁移（禁止零动作） | G-B（时间纪律 fuzz）、G-E（遮罩释放） |
| I2 | 单一所有者 | 阈值只在 `tables.json`/`tables.ts`、决策只在包内；宿主不得持有可漂移副本 | G-G（阶梯/载波锁步）、G-H（导出无死面） |
| I3 | 世代封闭 | 事件只作用于产生它的世代；跨代投影不可表达 | G-D（incarnation fence；P4 注册表） |
| I4 | 时间可信 | 非有限/回拨只能保守不动作/保守持有，绝不解除保护、绝不 0ms | G-B、G-F（Swift 镜像锁步） |
| I5 | 可见性有上界 | 遮罩必有绝对 `releaseAtMonoMs` 或终局态，到期必须揭示 | G-E |
| I6 | 无死面 | 事件/效果/相位/导出字段 ↔ 生产消费者一一对应 | G-A（发射面覆盖）、G-H |
| I7 | 可证伪 | 每条不变量有门禁/测试且带负控（self-test / 负控用例 / 变异） | 各门的 `--self-test` 与负控用例 |

**反补丁波次被否方案**：

| 方案 | 为什么否 |
|---|---|
| 先修行为、门禁后补 | 修复的判据本身无人钉住，回归不可预防；改为门禁先行（P0 全部门禁先红，逐阶段转绿） |
| 在调用方加守卫（App 补一次 retainSources、渲染器给 0ms 加节流、api-gateway 加宽计时器） | 不变量留在调用方，任何新调用点都能绕过；改为所有权归位：阈值进表、决策进包、执行器只执行 effects（G-A/G-G/G-H） |
| 新旧路径并存过渡（运行时开关 / 影子实现 / 双写） | 双实现期间差分不可判定且旧路径仍可达；每阶段同一变更删除被替代实现（G-H 无新增豁免） |
| forensics 落盘做成 overlay / 新控制面写面 | 控制面 v1 只接入不新增执行面；overlay 另有 pin 升级负担与 C 门漂移；改为包内 bounded ring + `ForensicsSink` 经既有诊断通道导出，桌面复用 sidecar 崩溃路径 |
| 移动/触屏档靠客户端加宽超时兜底 | 根因在宿主 `session/follow` 无期限，客户端加宽只把等待拉长；服务端流级期限为主、共享客户端半边为辅，两层各自 fail-closed + flavor parity |
| 为让门禁变绿而放宽既有安全/parity/golden 断言 | 门禁是契约不是目标；红必须先给出修复或具名豁免+退役条件 |

- Swift 壳通过 `NSWorkspace.didWakeNotification` 向 sidecar 报告唤醒。sidecar 复检 ready 传输，按已有重试策略恢复 degraded/error 实例，并向页面推送 `dsh-chamber:system-resume`。页面对选中的远端来源复核传输状态，未接入托管恢复的 Web 连接按配置复核浏览器网络状态。
- 无窗口常驻期间（托盘态）resume 事件由宿主 core 持有（`shell-core.ts` 的 held/push 状态机），窗口恢复时一次性补发。
- **为什么还需要连接活性机制**：连接泵只在 close/error 时重连，而睡眠/网络切换后半开 TCP 可以**静默死亡**——不触发任何事件 → 前端"已连接但失明"（POST 照常成功、事件永不抵达，UI 停在运行态）。下列两组机制互补，且都不依赖某个 OS 事件必然触发：
  1. **按来源恢复页面连接**。Swift 托管的远端来源从 sidecar 获取传输状态，页面只为可转发的来源安排握手。WebView 的网络提示不会撤销健康连接。首连、断线重试及看门狗触发的重建共用页面级的握手名额。SSH、HTTP 的连接代就绪期限为 45s，5s 告警。本地 loopback 使用独立路径，就绪期限 15s，3s 告警。新代通过 `handleConnected` 同步宿主事实。[连接与证据顺序](../control-plane/27-network-io-resilience.md)

     [来源恢复](../../../packages/renderer/src/source-recovery.ts)在来源清单不变时，只为本次接受的状态更新对应路由。替换清单或批量写入时核对全部路由，回收移除的来源。每次断开与恢复都同步传递。只保留最后一条状态会掩盖同一批中的断开，导致旧连接继续占有恢复资格。

     选中来源改变、应用重新获得注意力及系统唤醒时，页面读取当前来源的最新状态。已失效的后台任务不能占用新选择的优先级。窗口维护按可见且未遮挡的相位恢复，在一次绘制机会后补事实与预热。聚合推送静默只到期触发有界的会话列表读取。宿主列出已就绪的官方列表缺少的会话时，仅刷新该来源的官方列表。

     **Rejected alternatives**。逐来源消费浏览器 `offline` 会同时撤销多条仍然健康的本机代理连接，遗漏 `online` 还会使页面继续等待。单独限制 sidecar 的并发不能约束 WebContent 中的握手、基线回放与正文回填。把后台留存期间全部计入推送静默，会在切回时误触发健康连接重建。
  2. **控制面代理 WS 心跳，仅下游（浏览器）腿**（`control-plane/src/ws-frames.ts`+ `ws-heartbeat.ts`，RFC 6455 §5.5.2/§5.5.3）：splice 建立后向浏览器周期发免掩码 ping（浏览器按 RFC 自动 pong，透明不上抛 app），`PongScanner`被动扫描浏览器 data 流（不消费字节、不动 pipe）；**参数对齐 `ws` README官方心跳示例（30s 间隔、一个周期未答即断）**→ tearDown → 浏览器 WS close→ 泵重连重基线（已发 ping 等待一个周期，宿主帧未收完整时推迟发 ping，见 [帧边界约束](../control-plane/03-connections-proxy.md#34-响应收敛与体积上限)）。**上游（宿主）腿刻意无心跳**：远程断隧由SSH keepalive（`ServerAliveInterval=30 × CountMax=3` ≈90s，ssh-provider已配）覆盖，本地宿主死亡/重启由 socket error/close 覆盖，宿主自身发送失败即关——代理侧上游 ping 只会与 SSH keepalive 抢跑成"半开隧道上反复重连"的抖动环（严格容忍）或比它更晚（宽松容忍=无用）。

     **直连腿例外（S2）**：direct-http(s) 目标（非 loopback 上游，无 ssh keepalive 覆盖）经 instance-proxy 启用 OS 级 TCP keepalive（`tcpKeepAliveMsForUpstream`，初始空闲 30s；探测间隔/次数走 OS 默认→ 半开发现约 ~10min 级，非 30s 裁决；实际故障由宿主心跳、传输探针或流失败触发恢复，见 design 27 §3.5/§6）。**宿主侧心跳事实**：`/api/remote.mux` 宿主侧每`websocketHeartbeatIntervalMs`（默认 2s）ping 下游、2 次未答 terminate（~6s；`MAX_MISSED_HEARTBEATS = 2` **硬编码不可配**，仅间隔可配且有上界——pinned vendor `api/gateway/src/stream-server.ts` 与 `api/gateway/src/index.ts`的 Config schema）——控制面 30s 浏览器腿心跳对 mux 已是睡眠/唤醒场景的冗余兜底；无心跳的只读下行流是 0.1.1 的 events.mux/events.host（本心跳的原始动机，那两个下行流在上游已删除，见 03 §3.1）。30s 三重合（TCP keepalive初始空闲 / WS_PING / ServerAlive）同值属巧合、理由各异，勿合并。

- **载体由每个 entry 的 Context 标识**。所有 Chamber 来源共用 loopback origin，无法由 URL 推断传输类别。浏览器网络提示的适用范围见 [网络恢复契约](../control-plane/27-network-io-resilience.md#31-transportstatusprojectionlink)。
- **Rejected alternatives（载体本地性判定）**：① 按页面 origin/hostname 判本地——控制面把每个来源都服务在同源 loopback，全部来源都会被判成本地；② 解析 `basePath` 字符串（`/api/i/local`）——多一处路径语法解析且随路由形态漂移，而 entry Context 已有 `chamberTransport` 事实；③ 本地也挂离线门——loopback 不依赖网络，纯损失一次首连。故选 Context 载体类别事实。

- **拆链取证日志**：`proxy-forward.ts` 的 WS splice 拆链必写一行有界日志`WebSocket stream <id> closed (<cause>, <ms>ms)`（cause 为无括号 token：`browser|upstream close|error`，或代理自身心跳的`heartbeat lost after N unanswered ping(s)`——整行可被`closed \(([^)]*), (\d+)ms\)` 解析）。代理自身心跳以外的拆链若没有日志，**实例侧** 2s 心跳判死在 gateway 侧完全无痕——该日志让「实例判死」与「客户端主动重连」在 journal 中可区分，是 design 17 §8 / design 27 §6 连接稳定性取证的第一手证据来源；行为（拆链顺序/计数/销毁）与之无关，且 logger 抛异常不会锁死拆链。**归因边界**：cause 记录的是「先观察到哪条腿结束」——代理**主动**撤销（`closeAllStreams`/revoke）也会记成 `upstream close`，故该行不可单独用于判定"实例侧判死"。

- **会话事实单一权威（P0–P5，Swift 原生版「深度求索中」永久卡死修复）**：ui-chat 的运行指示器由官方 session 的 `running` 位驱动（`dsh-client-ui-chat`: `running = useSession(s => s.running)` → `TurnStatus` →`chat.deepDiving`），而该位只由 mux `$events` 流上一条 **emit 型转发事件** `api-session/status` 递送（`dsh-api-session-controller`: `handleSessionStatus` →`handleRunning`）。emit 无重传、`$events` 开场帧不重放会话状态（逐行核实）。官方另有两条**非周期**写 running 的路径——会话物化时按缓存 summary播种、`refreshList()` 把权威 summary 的 running 回灌（`connection/reset` →`handleConnected`，以及首次 apply 期）——但**没有任何周期性触发点**（全树无官方`sessions.refresh()` 调用者、无 session.list 轮询）⇒ 稳态下丢一帧或 carrier 静默半死时该位永久为 true（客户端零超时、零出口）。**残留故障类要精确命名**：传输层已有周期性 liveness（宿主 mux 2s×2、控制面浏览器腿 30s×1），已覆盖的是「socket/心跳死亡」；本节针对的是「**socket 与心跳全健康、而宿主侧转发事件源停摆**」（fiber 被 dispose /源静默；emit 无重传也无游标）——这一类没有任何现成触发器。

  宿主侧无责：agent loop 在`finally` 必写 `turn/end`。**§D4 的 liveness 触发器覆盖不到这一类**（它们全部要求OS 级事件：唤醒/网络/可见性；窗口可见且机器未睡时一个都不响）。修复 = **单一权威链**：决策半是纯包 reducer `packages/dsh-stream-state/src/session-authority.ts`，调度半是同一个 `ladder.ts` 引擎的两个实例（producer 的 probe ladder + App 的 escalation ladder），执行端是 `packages/dsh-chamber-client-core/src/session-fact-reconcile.ts`（只做 I/O），通知面是 `packages/renderer/src/notifications/projection.ts`（单入口）。决策、调度、执行、通知四层的落点见上句；运行位判定不经 planner/回执链。**① probe（读，不是升级）**：某来源持续 running ≥ 60s ⇒ probe ladder 派遣一次独立unary `session.list`（控制面 HTTP 代理，与被守卫的 WS 事实通道是**两条载体**）；节拍 = 200s（= 滚动窗口 10min / 配额 3：均匀铺开，避免 60s 节拍在 120/180/240s爆发用完窗口后失明 8 分钟）；门槛 60s 只影响「丢帧 → 纠正」的最快可见窗口。

  **①b tier-3 写回（彻底修复；只写 false）**：独立读**正面证伪**（官方说 running、权威说没在跑）且**两次独立读数一致（N=2）**才写；目标 = 已确认证伪 ∩ 此刻 store 仍claiming running（幂等、最小写面）。写进官方 store 自己的公开写路径（`ClientSessions.handleSessionStatus(id, false)`；`ISessions` 契约只暴露`refresh()`，故此面属**上游公开但非契约**的方法）——一次调用同时改侧栏摘要、物化 Session 的 `running`（聊天面「深度求索中」）与子代理 activity。写后**自校验**（等一个宏任务让 store 投影 flush，迟一拍再等一拍；全部掉落才算成功）；写回缺失/失败/自校验不过 ⇒ 记 stuck 证据，允许升级。纪律：**只写 false、从不写 true**；**无 TTL、无 latch**——后续任何成功的官方基线与状态事件都能覆盖写入（host 永远赢）；方法面缺失 WARN 一次后降级升级阶梯；读侧另有 5s 硬预算（I-11），超时按读失败记`stuckSince` 并放弃本拍。**为什么需要它**：官方 `refreshList()` 对拉取失败照常 resolve，且 store 快照**不暴露** `state`/`error`（`projectList()` 只投影ids/byId/current/phase/…），因此「refresh 成功而 running 未回灌」与「官方`session.list` 单飞悬挂」在契约内没有任何纠正路径——写回是仓内唯一不依赖上游修改的确定性修复动作（用户裁决：**不新增 fork、不改上游**）。

  **缺席作证**：unary 全量列表缺席 + 两次独立读一致 ⇒ 判 stale，残余是宿主返回**不完整列表**（无完整性信号），由 N=2 与 host-wins 自愈兜底。**② reconnect（App 升级 ladder，要求 stuck 证据）**：probe 读失败/写回失败产生`stuckSince`；只有带 stuck 证据、且症状年龄到 190s 才派发一次`reconnectInstanceConnection`（复用 S2 watchdog 的杠杆与**同一份 per-source 记账**：同 tick 去重集合 + 跨 tick 的 60s 账本；账单在 App，producer 用 `escalationBlocked`避免被丢弃的派遣吃掉 ladder 配额）；**local 刻意不排除**（本次缺陷现场就是本地实例）。**③ notice（App 升级 ladder）**：症状 310s（= reconnect 190s + 原 120s 宽限）、仍有 stuck证据 ⇒ 顶部非模态横幅（重连 / 重载应用页面 / 忽略），**绝不自动重载**；`progressStamp` 前进（一次健康裁决）即撤销。**核心取舍**：升级的唯一依据是「拿不到权威结论」，不是「沉默很久」——长工具/长推理的合法静默与真卡死在 App 层不可区分，误升级（每次 reconnect 重放全部会话 baseline）会引入比原缺陷更糟的风暴；probe 只是读（+ 可能的写回），因此可以按配额廉价重复。实测依据：活跃 turn 期间宿主 durable 进展 5–21s/次（median 11s，161s 13 次），而合法静默可达 75s（TTFT）到数分钟。**被否替代（Rejected alternatives）**：
   - **显示层证伪覆盖（latch + TTL）**（第一版方案，已否）：在 App 渲染层把被证伪的`running` 位强制成 false 并设 TTL。否因：① 引入**第二份权威**（渲染层与 store 两份事实），与 design 06 §4.3「一个字段一个权威」冲突；② TTL 到期后 store 里的陈旧位会**重新浮上来**（把永久卡死换成周期性假「运行中」）；③ 下一次 producer push 会把渲染层修正整块写回原地；④ 只治侧栏，聊天面与订阅同一 `running` 位的完成边沿/子代理计数照旧。改为**写进 store本身**（①b tier-3）：一次修复覆盖全部消费面，且无 TTL、无 latch。
   - **保留官方 refresh 作为 probe 的第一相位（或保留 receipt 计数/相位预算）**（否决）：vendor `refreshList()` 对失败**照常 resolve**（只置 `listState='error'`），`ISessions.refresh()` 又把结果抹平成 `Promise<void>` ⇒ 对账侧观察不到「这次 refresh其实没应用」；相位预算/重试/verdict 分支只增加了第二层不透明兜底，而独立 unary 读本来就是唯一可判定「官方位是否真的回灌」的证据面。删除后 probe 只剩一条载体、一次读（N=2 时两次），语义与成本都可单测。
   - **新增 `dsh-api-session-controller` fork**（用户裁决：不做）：根治「事件源丢失」要改 host 半的 emit 与 client 半的订阅（上游 `packages/api/session-controller`），而该包**仓内没有 fork**（现有三个 fork 是 connection / client-web / api-gateway-client），新增fork 要背 registry 单源登记 + C 门 + 每次 pin 升级的 rebase。裁决 = 先用仓内杠杆把「丢帧 → 纠正」做成确定性收敛，同时把两个契约诉求提上游（proposals §4）。
   - **在宿主内 seed 一个「状态再断言」包**（根治源端 暂缓）：`api-session/status`的转发白名单是 host 全局的（`dsh-api-remotes` 的 `remote-events.ts`），所以 chamber 的seed 宿主包本可监听 `agent/status` 并周期性再断言——不改上游即可让**所有**客户端（含官方 UI）免于丢帧。暂缓原因：只覆盖 chamber 能 seed 的实例、需重启生效，且与 design 13的保护集合/注入流程耦合；登记为后续根治选项，不阻塞本次仓内修复。
   - **把运行位权威下放进各宿主自己的停滞阶梯**：desktop/Swift 各有自己的停滞面；权威只允许一个所有者（纯包 reducer + producer 执行端），各宿主的阶梯只调度自己的面（open-in 的对话流健康），不复制 running 位判定。
   - **只做 ③ 横幅、不做 probe**：`running` 位不会收敛，用户唯一出路是整页重载（丢页面状态），而真正的收敛动作其实只是（最多）两次独立 `session.list`（N=2 确认后可能写回一次）。
   - **用 disconnected/close 事件驱动升级**：本次缺陷本体是「carrier 静态半死、socket不 close」，事件根本不发，按事件升级只覆盖已经自愈的那一半场景。
   - **决策机放进 client-plugin 直接盯官方 running 位**：插件拿不到 App 的 reconnect杠杆与 registry 代际，且每个挂载页各持一份预算（多 ctx 放大成 N 次对账）；现形态把决策放纯包、执行放挂载 producer、升级放 App。
   - **改 vendor 在宿主侧加日志/心跳**：pin 升级即丢，违反「不改上游」边界；诊断价值已由 P1 的两处落盘（02 §3.8 与 25 §3.1）拿到。
   - **把 local 也纳入既有 S2 重连臂**（最省的想法）：S2 的判据是「mounted 快照静默」——本缺陷里工作区/会话列表的推送照常活着（丢的只是 status 事件）⇒ 源看起来「新鲜」，该臂永远不响；权威必须按**运行位本身的收敛证据**判定，不能复用快照静默。
   - **改用 App 每 30s 兜底 unary pull 的权威 running 行直接对表**：挂载源的 `aggregates`会被 producer push **整块覆盖**，而 push 与 runtimeFacts 同源于官方 store ⇒ 两份事实不独立；push 会作废在途 pull；该 pull 只在源 stale 时发生，推流存活的源根本不拉。要覆盖「丢一帧而流仍活」必须另加旁路采样面——现形态的 probe 就是那条旁路。
   - **把一次读失败当成失败事实立即升级/写回**：读走控制面 HTTP 代理、被守卫的是 WS 事实通道，一次 502/代理重启就会拆流并把全部 baseline 重放一遍；读失败只记 `stuckSince`，reconnect 仍要等 190s 的症状年龄，写回更要 N=2 一致。
   - **让权威读无界等待**：unary 客户端本就有 5s 预算，但注入的 seam 可以永不落定（官方`session.list` 单飞悬挂正是这一形态）——无界等待会把一次悬挂读变成整条 ladder 的冻结。5s `withDeadline` 到期即 abort 本次读取（取消归读取方）：未派发 ⇒ `unscheduled booked=false`并重读一次；已派发超时 ⇒ `deadline booked=true`（真故障不放宽）；ladder 继续按配额重试。**已知限制**：**本节「会话运行位卡死」的逐条形态与失效判据以本节为准（编号沿用工作名 ②③④⑤⑩）**；与本设计直接相关的形态摘要：① transcript 与运行位可能分别收敛（②，需上游逐流交付统计/游标）；② 官方 `session.list` 单飞悬挂时 store 自身的 `listState` 永久 loading，只能靠「重新加载」收口——但侧栏/聊天面的**事实**仍由写回纠正（③）；③ 子代理会话不在事实通道（④）；④ 隐藏期不 tick，恢复补偿 tick 按**累计** running 时长判定（⑤）；⑤ 权威动作落有界 ring + renderer console，并写入机内 Local Storage 持久环（`dsh-chamber.authority-log.v1`，跨重载可回读）；控制面集中日志 verb 未做（可选增强，⑩）；

     ⑥ `handleSessionStatus` 是非契约方法面，pin 升级移除/改名即降级为「WARN 一次 + 升级阶梯」——能力守卫 + 接线锁在 `packages/renderer/test/wiring/session-authority-wiring.test.ts`与 `packages/dsh-chamber-client-ui-sidebar/test/session-state/session-fact-reconcile.test.ts`，两个上游诉求见 `docs/progress/TODO.md` A§4；⑦ probe/reconnect/notice 阈值（60s / 190s / 310s）与 ssh 远端写回时延未在真机校准——程序见 `docs/checklists/acceptance/session-authority-calibration.md`；⑧ 未挂载/已回收来源没有 producer ⇒ 不在权威输入内（其事实由 30s unary 兜底直供；读取失败导致的冻结保留仍是未闭合门（见本节已知限制））；⑨ 宿主返回**不完整列表**是唯一无法在仓内区分的残余（无完整性信号），由 N=2 与host-wins 自愈兜底。另：写回把卡住的 running 位压回 false 时，官方 store 的 `running` 边沿照常触发完成蓝点/通知——通知由 `notifications/projection.ts` 单入口裁决（有可判 facts 的来源完成归 facts、其余归壳边沿），用户能看到这一回合确实结束了。
- **控制面日志落盘（取证缺口修复）**：动机在本节——控制面自身日志（含 WS splice 的 `WebSocket stream <id> closed (<cause>, Nms)` 与`heartbeat lost …`）默认只交给注入的 logger（默认 console），而打包态从Finder/Dock 启动时 stdout/stderr 不落盘（实测 `log show --predicate'process == "DSHChamber"'` 无输出）⇒ 两类 flavor 的这条归因证据都等于丢失。**落盘规格归 design 02 §3.8 拥有**（`<stateDir>/logs/control-plane.log`：JSONL、有界轮转、0700/0600 + 不跟随符号链接、写失败降级告警一次；控制面拥有 stateDir，故两 flavor 共用同一实现）；原生壳侧 sidecar stderr 的对应面归 design 25 §3.1（`<userData>/logs/sidecar.log`，见那里的规格）。**已知限制**：真机事故下「`WebSocket stream … closed` 行确实可检索」未经实测（见本节已知限制）。

- **对话流健康臂（纯 chamber 代码）**：本节阶梯覆盖不到的那类真机卡死的收口。
  - **缺陷本体（已复现）**：连接代际仍 ready 时连续载体丢失 ⇒ 上游`waitForRemoteStreamRetry` 把 `RemoteStreamCarrierError` 抛成终局 ⇒`Session.failEventStream()` 把 `openState` 锁成 `'error'`（窗口保留、流不再重开），官方聊天面只在列首渲染一行 `chat.loadError`。headless 复现：同一 mux socket 在1.2s 内被拆 4 次（`closeAll` + `killNext(3, 25ms)`），页面此后不再重发`session/follow`，DOM 冻结在 213 行 / 92 turn；对照跑（同一抖动、快照被接受）journal正常重开 ⇒ 是 race 不是必失败。真机同形证据：`13:35:47.689Z local closed (upstream close, 368803ms)`（用户报障前 91s）与该源两个子代理会话同时冻结。
  - **杠杆与其硬边界（rc.2 契约）**：`ISession` 公开契约无 `open()`；`Session.open()` 由呈现路径驱动——`service.retain(target, { source })` 会`reference.attachOpening(manager.get(id).open(), signal)`：rc.2 的 presentation 归官方view owner（ui-workspace `openSession` → `replaceMain` 的 retain/release），shell 只经它路由，但该路径只对 `openState !== 'open'` 生效（`'loading'` 的在途 promise 与 `'open'` 都短路）。健康臂的**唯一自动杠杆**是具体对象的 `Session.resync()`（公开于实现类、经 loose 结构切片读取；具象 Session 本身经 rc.2 契约入口 `ISessions.binding(id)` 取得——返回持有 `.session` 的retain binding——形状不符或抛错一律 fail-closed）：非`'cold'` 时递增代际、释放旧事件流、清 `openPromise` 并重跑 `open()`；rc.1 的 stage迁移（开邻居再开目标）随 `ISessions.open()`/`SessionListState.current` 一起删除，不存在第二条自动重开路径。呈现事实也不再读 `current`：以列表行的`retainedBy.mainView > 0`（与 ui-session 绑定中心列同一事实）判定 target 是否在台上；address-only 子代理同样经官方 retain 呈现，不再需要旧阶段“current 且在列表里”的前置。
  - **落地**：`packages/dsh-chamber-client-ui-open-in`（既有的 per-instance 头排座席宿主）新增 `src/client/session-stream-health.ts`（纯决策：error 满 8s 自动 resync 重开，冷却 120s、滚动窗口 10 分钟 ≤3 次；**已执行的 heal 过了 settle 窗（8s grace + 20s）而流仍是 error 即 latch「对话通道未恢复」提示**（提示保留；按钮已退役，见本节「手动出口退役」），自动重试照旧——修复前要等完整预算耗尽才出提示，最坏 ~296s，期间 chip 显示「正在恢复对话…」。判据挂在`lastHealAt` 的 **settle 时钟**而非 `'healing'` 相位：重开自身会同步报 `loading`（vendor `doOpen()` 在首个 await 前写 `openState`），隐藏期会把相位清零——按相位判定会把提示吞掉（实测：28s → >128s，flapping 重开甚至永不 latch）。latch 随loading 驻留、只有**观测到**恢复（open/cold）才清除并结束本次「回合」，之后的报错按新错误重新起 grace——若恢复发生在隐藏期（观测不到 `openState`），回前台第一帧即按 settle钟给出提示；loading 满 20s、或阶梯无杠杆时给同一提示）、`src/client/session-stream-health-probe.ts`（经 `ISessions.binding(id)` 的具象 `Session.resync()` 能力守卫、`retainedBy.mainView` 呈现判定与面形状读取，全部 fail-closed）、`src/client/SessionStreamHealthChip.tsx`（`conversation.session.header.actions`，list/session 作用域：只显示，绝不自行重载）、`src/client/session-stream-health-seat.ts`（座席注册 + **按会话持有的阶梯状态** + 非抛错的 vendor 面读取）。

    两条修正写进契约：①**阶梯状态在座席而不在组件 ref**——会话子树按绑定 key 挂载，切会话即卸载，ref 会让同一会话每次访问重获 grace/冷却/预算，storm bound 失效；②自动 heal 有**前置条件**：target 必须仍是 main view 呈现的会话（`retainedBy.mainView > 0`）且具象`resync()` 经 `ISessions.binding(id)` 可达（rc.2 契约入口），否则 tier 被 blocked、由页面 delivery resync 兜底（`healRoute=false`证据；未 flush 的旧 effect 不得抢回用户已切走的会话）；address-only 子代理经官方 retain呈现，不再有旧 stage 迁移的 listed/邻居前置。控制面侧只保留一条取证日志：握手完成前下游腿离开时记`WebSocket upgrade <id> abandoned (downstream close before upstream handshake, Nms)`（归因边界：控制面自身 `revokeTransportTraffic`/`closeAllStreams` 拆 socket 也走这一行，不可单独据此判定“浏览器主动离开”）。
  - **触发面（被否方案）：代答宿主 pong**。设想是让控制面在上游腿**代答宿主心跳 pong**（被动 `PingScanner` 扫宿主 ping → 自己写 pong），把宿主 2s×2 的判死从浏览器网络进程解耦。实现后被两处**协议级**证据否定，已整体回退（chamber 的“不改上游”边界下无从绕过）：①上游腿里代理是 **client**，RFC 6455 §5.3 要求 client 帧必须掩码，pinned `ws` 服务器对未掩码帧直接 1002（`WS_ERR_EXPECTED_MASK`）——代答反而在首个心跳（~2s）后杀掉每条 mux，正好制造它要消除的 churn；②pong 是在`socket.pipe(upstreamSocket)` 的字节流**中间**插入的，浏览器帧跨 chunk 时会被劈开，宿主解析器按 TCP 顺序读到 `[帧前半][pong][帧后半]`（实测 `invalid UTF-8 sequence`）。正确实现需要“浏览器方向帧边界感知的写入路径 + 掩码”，代价与风险都落在被保护的传输层上，收益只是降频，故不做。触发面的**残余选项**留作 TODO（连接稳定性）：托管实例的 patch overlay 增一行 config 调宽 `websocketHeartbeatIntervalMs`（宿主侧 schema 有该键，`api-gateway` 插件 `Config.websocketHeartbeatIntervalMs`，默认 2s；调宽它只动宿主自己的判死容错（~4–6s ⇒ 例如 30s×2），不注入任何字节。代理下行腿自己的心跳仍是 30s 周期，须在宿主帧边界发送，实际检出时间受帧传输耗时影响（`ws-heartbeat.ts`）。
  - **拒绝替代**：整页**无界**自动重载（丢页面状态；页面级 delivery 阶梯里那条`document-reload` 是有界、记账、预算内的独立档，不在本条之列——本节同纪律地不做无界重载）；`session/follow` 盲空闲超时（合法长静默：实测 TTFT 75s起、工具可数分钟，必然误报）；fork `ui-chat` 改错误行（82 文件，design 09 已拒）；代理注入合成 `end`/未知帧逼客户端重试（未知帧会让客户端 `failAll` 并关 socket，且空闲会话被周期性重放）；代理透明重放客户端流开帧（新宿主 socket 无流上下文，重放会触发`RemoteJournalStream` 的「多次 opening cursor」协议错误）；**上游腿代答宿主 pong**（理由见上一段：掩码与帧边界两条协议约束）；**把滚动预算缩短/提前耗尽以换取更早的「对话通道未恢复」提示**——拒：预算是防风暴的硬界（缩短等于允许更频繁的自动 `resync()`），而「提示何时出现」是呈现问题，正确修法是首次判失败即 latch（见「落地」段）；**把 latch 判据挂在 `'healing'` 相位上**（首版实现 评审否决）——拒：重开自身会同步报 `loading`、隐藏期会把相位清零，相位门控实测让提示被吞（28s → >128s，flapping重开甚至永不 latch），改为挂 `lastHealAt` 的 settle 时钟；**恢复后仍沿用旧回合的 settle钟**——拒：会让新错误第一帧就出提示、跳过自己的 grace，改为`recoveredSinceHeal` 回合标记。
  - **已知限制**：`openState === 'open'` 但静默的半死形态仍无自动杠杆（无 applied cursor水位时与合法长静默不可区分），收口两条：宿主侧流级 keepalive 仍未做；「让 carrier 失败永不终局」的收口见下条；自动重开的**实机验收未做**（判据 = 真机抖动后自查恢复，且 `local closed (upstream close, …)` 的频率不再随浏览器卡顿波动），阶梯阈值（8s/20s/120s/≤3）与 `presented` 判据的近似（document 级 `[data-chat-flow]` 存在性，非「实际可见」）同样待真机校准

- **载体故障的可见面（提示已退役，用户裁决）**：治因 = `packages/dsh-api-gateway/src/client/remote-stream.ts` 在活世代下用有界退避（250ms 起翻倍、10s 封顶，与连接车道自身 `backoffMaxMs` 同值）重开而不逃逸为 `gateway/internal`——**不变**；事实面 = 该包 `$stream` 工厂组合 `carrierFailed` 成有界页面事实`dsh-chamber:stream-carrier-failed`（`stream-carrier-fact.ts`：计数 + 时间 + 实例 id + 截断消息，dispatch 抛错被吞，绝不打断重连）——**保留，诊断用**；**已退役 = open-in 的用户提示**：座席不再监听该页面事实，纯决策不再有 `carrier-churn` 通知与 `carrierChurnMs` 窗口，chip 不再以 `role="status"` 显示「对话流正在重新连接…」，`streamHealth.carrierChurn` 文案与 `LADDER_TABLES.streamHealth.carrierChurnMs` 一并删除。
  - **代价（接受，用户裁决）**：重开窗口回到「静默」——用户无法再从页面区分「流在重连」与「会话本来就安静」。这正是本补丁当初要做可见面的理由；接受它，因为重试道把重开收敛在秒级，且 `error` 面的自动 heal 与页面级阶梯仍在兜底。事实仍落在页面上（无仓内消费者），DevTools/取证可读。
  - **拒绝替代**：（a）保留提示——拒（用户裁决：上游没有这条提示，chamber 的边界是自动恢复 + 显式失败面）；（b）让 carrier 失败重新终局——拒：载波失败本就该由重试道收敛（真根因见本节开头的引擎判定补丁）；（c）把事实本身也删掉——拒：它已是**无消费者的诊断面**（页面事件），删除会连带改 G43 registry/anchors 并丢掉载波故障现场信息；退役只针对可见提示。
  - **已知限制**：载波重开道本身（250ms 起翻倍、10s 封顶）与「重开窗口静默是否可接受」的真机验收未做（「会话打开停滞」残余项）；提示窗口、「按来源而非按会话」的归属粒度与「提示是否出现」的验收项已随提示一并退役。

- **会话「载入历史」永久停驻的真实根因：内建判定被引擎源码文本击穿（chamber vendor 补丁，第三类）**：
  - **根因（已实证）**：JavaScriptCore/WKWebView 的 `Function.prototype.toString` 对**内建函数**返回多行文本（`{ [native code] }` 带换行/缩进），而 pin 住的 `@deepseek-ai/dsh-util-values` 的 `hasIntrinsicConstructor`把该结果与**单行模板**严格比较 ⇒ 判定在 WebKit 里恒假 ⇒ `snapshotJsonValue` 对普通对象/数组返回`undefined` ⇒ 页面在 raw chunk 校验（`expandAssistantStream`）处抛普通 `TypeError`，会话打开不落地任何内容。
  - **为何形态是「永久 loading」而非报错**：vendor `doOpen` 只对 `isRemoteFailure` 的错误写 `error`，普通错误原样rethrow；该 `TypeError` 不是远程失败 ⇒ `openState` 停在 `'loading'`，没有 error 边沿、没有自动出口（间歇性：raw chunk 只对 block-start/block-end/usage/finish 出现）。
   - **A 补丁（`RETIRED_PATCHES`）**：`dsh-util-values/src/index.ts` 的空白归一由上游 0.2.0 的引擎无关比较（与本 realm 的 `Function.prototype.toString` 比）取代；`vendor-patches.mjs` 的 `ensure` 钉住该比较句（design 09 §3.6），补丁只留退役登记。
   - **作用域与第二载体**：renderer 构建期覆盖 chamber 自建前端（桌面两 flavor 与控制面自服务 URL）；gateway `/` 代理的实例官方前端不经过该构建，其 S0 头补丁之二（`packages/gateway/src/html-inject.ts`，design 17 §10.5）在最低支持 runtime 到 0.2.0-rc.1 后只剩信任声明。
  - **与后文防线的关系**：载波重试、开帧期限、静默 socket 升级与 journal 看门狗仍是独立防线（静默半开 socket、慢宿主等形态）；本条修的是「页面自己抛错」这一真根因。
- **逻辑流开帧丢失与首帧期限（ui-chat 卡死排查的客户端防线，chamber fork）**：
  - **缺陷（已实证）**：本地实例的 mux socket 在负载期被页面每 ~20 s 重连一次（`control-plane.log` 3 天 233 次 `WebSocket stream local closed (browser close, …)`；09:04–09:10 七分钟内 15 次，寿命 17.4–21.1 s；远端实例同时段 socket 活数分钟），而 `RemoteStreamMuxClient.open()` 的 `waitForSocket → send` 之间存在窗口：socket 若已被替换或正在关闭，RFC 6455 只在 CONNECTING 抛错，CLOSING/CLOSED 上 `send()` **静默丢弃**载荷 ⇒ 该逻辑流既收不到任何帧、也不会有任何错误。首开场景下 `openState` 永停 `loading`——vendor chat 视图**仅在该态**渲染 `chat.loadingHistory`（`dsh-client-ui-chat/lib/client.js:2515`）——而已开启流表现为 transcript 静默截断；载体、unary 读、`RemoteJournalStream.open()` 三处**都没有期限**，健康臂又全部以 `'error'` 边沿为条件，于是唯一出口是 ⌘R。子代理视图同形：宿主对已结束子代理也能 73 ms 返回快照（本次实测），`loading` 卡死与目录/mode 无关。
  - **物理连接恢复**。[mux 客户端](../../../packages/dsh-api-gateway/src/client/stream-client.ts) 发送前校验 socket 仍是当前连接且为 OPEN。托管远端从事件连接启动起由连接控制器负责普通断线重拨。启动前的预连接和未接入托管恢复的应答端由 mux 自行补连。握手期限为 30 s。自行补连间隔从 1 s 起，失败时翻倍至 10 s，收到第一帧或连接稳定 30 s 才复位。连接控制器主动要求换 socket 不重置间隔。认证拒绝见 [网络恢复契约](../control-plane/27-network-io-resilience.md#36-页面通道恢复与载波-throttle)。
  - **启动与换线**。预连接和加载器共用同一轮握手。重复启动沿用在途尝试和已有退避。若 socket 在同一轮事件中打开又断开，握手任务结束时按当前连接代复查是否需要补连。主动换线在拨号前撤销旧定时器。握手期间收到 `4401/4403` 时，等待者和后续开流请求都能读到认证错误，归还握手名额和加载器启动均保留该错误。托管来源重试仍须通过页面准入。
  - **逻辑流重开**。共享 socket 断开时，mux 把当时仍在发布的连接代随 `RemoteStreamSocketLostError` 传给各条流。[RemoteStream](../../../packages/dsh-api-gateway/src/client/remote-stream.ts) 在等待前撤销旧代读取，等到 `$events` 发布不同的有效连接代后，各流分散在 0–250 ms 内重开。派发前再次核查连接代，若期间再次断线则继续等候就绪。等待上限 30 s，短暂恢复不延长已启动的期限，到期经 `carrierFailed` 记录并重开一次。共享故障不消耗单流的重试次数。独立的开帧超时或单流故障仍使用自身的有界退避。手动重启和销毁都能中断等待。
  - **Rejected alternatives**。补排一次微任务仍可能早于握手任务释放占用，导致本轮断线无人接管。每次启动都在握手结束后立即重拨，会在首次失败时绕过退避，重复失败又推迟下一次尝试。连接控制器可能在 mux 报错之后才撤下旧代。只检查当前连接代存在会让逻辑流抢在新代就绪前集中重开。把共享故障计入每条流的退避还会推迟恢复后首次读取。
  - **会话恢复**。静默看门狗使用被动单条消息 follow 获得进度证据，比较规则见 §7。用户发起历史翻页有独立的 60 s 等待上界，复连回读的游标与发布约束见 [客户端历史窗口](../client/09-client-plugin-runtime-loading.md#36-vendor-源码补丁集构建期改写)。自动恢复只作用于正在呈现的会话，沿用页面的重试冷却与预算。
  - **被否方案**。盲空闲超时会打断合法的等待和长工具调用。把 `Session.resync()` 作为自动杠杆会跨过上游会话的打开状态限制。

- **静默载波与慢首帧**。发出 open 时记录当前 socket 已收帧数。开帧期限内零帧时，载波 reducer 可判 `socketNoFrame`，按共享窗口替换 socket 并使各条流分头重开。逻辑流 teardown 时若同一 socket 全程零帧、单调时钟计满 15 s 且没有其他开流在等首帧，也可走这一替换路径。这覆盖独立会话探针的 20 s 主动取消，同时保护同一 socket 上仍在打开的逻辑流。载波替换须作用于发帧的当前 OPEN socket，并服从 [载波恢复节流](../control-plane/27-network-io-resilience.md#36-页面通道恢复与载波-throttle)。
  - **首帧等待与单流超时**。安静和有帧的连接都给同一请求 60 s，首帧交付立即清除计时器。期限内收到过帧时，到期只取消并退避重开该逻辑请求，其他流继续使用当前 socket。该超时通过 `RemoteStreamOpeningTimeoutError` 表示并记录 opening 取证。`openingTimedOut` 在退避前向本请求的消费者报告超时。初次会话打开仍由 journal 的 90 s 总期限结算。
  - **被否方案**。在仍有流量时重复取消宿主读取，会让稳定超过 30 s 的读取每次从头开始。连续两个请求逾期就更换整个 socket，会连带中断同一连接上的正常流。无限等待会让单流失去恢复出口。
  - **已知限制**。完全静默的载波可能等到 60 s 才出现恢复信号。浏览器收到显式断开或错误时可以更早恢复。宿主期限与应用层活性信号的上游接缝见 [TODO](../../progress/TODO.md)。

- **开帧结算 = 交付即接受，没有 F1 相位机**：
  - **为什么不用相位机**：相位机的唯一结算转移是消费者对 opening item 调用 `accept()`，而 `accept()` 发生在 **transport 层、早于页面应用快照**（`journal-stream.ts` 的 opening() 先 `accept` 再 `replaceFromOpening`/`publish`），页面侧在应用快照时抛出的错误对它**不可观测**；终局错误又是普通 `Error`（`isRemoteFailure=false`），vendor `doOpen` 只对该类失败写`error`、其余原样 rethrow。相位机因此会把「已交付但未接受」判成待决，既不能自愈也无法让 `openState` 落地 error；会话打开路径另有 90 s 域面总期限（`journal-stream.ts` 的 `openDeadlineMs`），相位机阶梯在**会话打开路径**基本不可达。
  - **当前形态**：没有 accept 两跳通道与跨世代预算；reducer 的 `openingAnswered` 表示「首帧已交付给消费者即结算」——交付处先清期限、再清该请求键的连续超时计数。页面侧没有开帧失败账本，open-in chip 的 `loading` 只有 20 s/90 s 纯计时提示。
  - **$events 直连 mux**（`remote-events.ts`，无 accept 通道）同样按「交付即接受」运行，两条路径语义一致。
  - **请求身份**。endpoint 和 payload 摘要组成 `streamOpeningKey`。首帧交付结算该键的超时账本。载波发起的中断保留仍有用的请求记忆，用户取消且无同键活流时释放该键。
- **进入会话必须收敛：证据驱动的失败面（用户裁决：不提供手动出口；`loading` 的停放态走 `open-stall` 自动档，见「当前所有权」）**：
  - **裁决与「100%」的工程含义**：进入一个会话必须看到内容，不接受「大概率」。可证伪的表述是——① 客户端**永不停止**重试，且每一层可检出的失效都被自动升级（载波 → 请求 → 会话 → 连接代际）；② **绝不出现静默无限 spinner**：走到尽头必须是显式失败（页面级阶梯仍有界自动升级；不提供手动按钮，用户裁决）；③ 宿主确实不能供数时（进程卡死/数据丢失）没有客户端魔法，此时给出诚实失败而不是假进度。
  - **当前所有权（B1 反转）**：renderer 的页面级 `InstanceView` 是这套证据的唯一执行者，独立于 vendor 会话 header 的挂载：它从 `shell.ts`读取具象 `Session.openPromise`，把打开证据与在飞状态折成 delivery 证据交给阶梯；`packages/renderer/src/session-delivery-state.ts` **不再在分类器前摘除 `loading` 面**（`InstanceView.tsx` 也不再排除它），共享引擎既有的 `open-stall = loading && openInFlight === false`现在直接驱动既有有界 resync 阶梯（resync grace/cooldown/quota 一字未改）。**不变量**：在飞 open 永不被跨越（`openInFlight === true`时没有任何自动动作），`open-stall` 只到 resync 一档、不上探到实例重启/文档重载。`error` 臂仍走阶梯的自动 heal（能力守卫 +共用 cooldown/滚动预算账本，5 分钟内最多 2 次、间隔 ≥15 s）；`resync()` 在等待旧流 `dispose()` 时 `openPromise` 仍为空，共用能力入口按具象 Session 阻止页面与 header 重复调用，页面探针跳过该在途窗口。header 座席只保留 `error` 的自动 `resync()`，不再暴露任何用户控件（手动出口退役）。
  - **为什么这条证据门是必需的**：pin 住的 `Session.doOpen()` 有三条静默留在 `loading` 的缝——非 `isRemoteFailure` 抛错（原样 rethrow）、以及 `events.open()` 成功返回时 `openGeneration`/`events` 已被推进（dispose/resync 竞争）都直接 `return`，而 rc.2 客户端只在再次呈现或 `resync()` 时才重跑 `open()`；此时 `openPromise` 已清空 = 没人在等 = 重建既不打断任何东西、也是唯一出口。
  - **Rejected alternatives / 被否替代**：(a) 盲超时自动重建（不看 `openInFlight`）会取消慢宿主的真实读——B1 只认`open-stall = loading && openInFlight === false`，在飞 open 永不被跨越；(b) 把 `loading` 一律当失败会误报——停放态才触发、且只到 resync；(c) 用自动重建替代 `doOpen` 状态机修复救不了宿主侧 `follow` 永不回答；(d) 继续把自动臂只放在 header，即使该臂正确也无法覆盖 header 不渲染的空白态；(e) 页面与 header 同时自动执行会产生两本独立账本和重复重建，因此桌面执行权集中在页面；(f) 保留 chip / 失败遮罩上的「重建对话通道 / 重新加载」按钮——拒（用户裁决）：上游没有这条控制，chamber 的边界是「自动升级 + 显式失败面」；页面级阶梯的自动档（resync → 实例重启 → 文档重载，全部有界且记账）覆盖帧计数器/输入阻塞类停滞（上层档要求这类独立证据，见 `DELIVERY_EFFICACY`），而 `open-stall`（停放 loading / 不可 heal 的 error）只到 resync 一档、不上探，退役只删控制、不改任何提示判据。(g) 保留 0.4.0-beta.4 的「`loading` 不是自动症状、只给提示」裁决——拒（B1 反转）：手动出口已退役，parked `loading`需要自动杠杆，仅提示等于让用户面对永不收敛的 spinner；(h) 让 vendor 的 accept 反映页面应用（页面应用成功后才结算）——在 vendor 不改的前提下做不到：`accept()` 在传输层交付时调用，页面应用是更晚的层，chamber 无法让 vendored `Session.doOpen` 等待页面应用的结果；且即使能等，终局错误仍是普通 `Error`、vendor 不写 `error`。**覆盖缺口（B1 后收窄）**：`loading` 面已走回分类器并由 `open-stall` 驱动 resync（仅 `openInFlight === false` 的停放态），不可读/masked 面（`observed === null` ⇒ 健康状态 `missing`）仍拿不到打开证据，也没有自动档，只剩显式失败文案；这是「上游没有的手动出口一律退役」的直接代价（用户裁决），不是自动档的遗漏。
  - **unary 引导通道**：「内容只有一个来源 = 宿主对 `session/follow` 的开帧快照，不存在 unary 引导通道」的论断**是错的**：`session/events` 在宿主是**冷读**（`sourceFor(..., false)`，不激活 Agent），而 `session/control` baseline 为每个 listed 会话给出 `projections[sid].asOfSeq`（= `cursorBefore(session.seq)` = `session.seq - 1`），是**合法 `throughSeq`**；`session/list` 行也带 `asOfSeq`（仅缓存行水位）。当前 pinned 客户端**没有** unary→窗口写入者（`eventSource` 只由 journal 变更管线写，该分页读只在已开启后的 `prepend` 里用）。**裁决：未采纳**（收益 = 不依赖 follow 开帧，是触屏档唯一可能的自动内容引导；代价 = 与 follow 共用同一个宿主 `sourceFor`、**救不了宿主卡死**，只救「开帧在宿主→页面之间丢失」类，且属**非契约窗口写入面**），作为候选登记在上游提案 §4.3。
  - **已知近似**：① 桌面 `open` 臂一律 `action='none'`/`notice=null`（静默 socket 不发任何页面事实，提示已退役）⇒ 已开启会话的静默截断在页面上**没有任何信号/按钮**（teardown 升级让恢复在 ~20 s 内发生，但那段窗口无信号；全仓已无手动按钮，本条不再有例外差别）；② header chip 的 `presented` 是 document 级 `[data-chat-flow]` 近似，renderer 的非活动来源靠 CSS visibility 保活 ⇒ 隐藏实例可能对用户没在看的 `error` 会话执行自动 `resync()`（rc.2 唯一自动杠杆）；`loading` 的停放态（`openInFlight === false`）按 B1 由页面级 `open-stall` 走 resync，在飞 `loading` 不被跨越，隐藏 header 因此也不会对在飞 `loading` 执行任何自动动作。
  - **手动出口（用户裁决不做）**：chip 与失败遮罩只呈现状态文案，不提供「重新加载 / 重建对话通道」按钮（`SessionStreamHealthChip.tsx`、`components/InstanceView.tsx`）；纯决策的 `SessionStreamHealthAction` 只有 `'none' | 'heal'`，座席不持手动守卫或 ledger。自动面是全部恢复杠杆：header 的 error 自动 heal、页面级 delivery 阶梯的 `resync → instance-reboot → document-reload`（有界、记账、预算内；见「当前所有权」）、以及 `loading` 停放的 `open-stall` → resync 自动档（B1）。提示判据与阈值：`heal-failed` / `loading-stall` / `loading-failed` 保持原样；`carrier-churn` 提示按同批裁决不做（见上条）。行为锁在 `test/session-health/*` 与 `test/ui-lock/instance-view-guard.test.ts`（后者锁自动档仍在）。
  - **已知限制**：① 90 s 失败阈值、20 s 停滞阈值与 `open-stall` 触发阈值未经真机校准（误报代价 = 一次自动重建）；② **宿主永不回答**（socket 正常、宿主侧 `session/follow` 卡死）仍只能落到显式失败提示（手动重建已退役；页面级阶梯的自动档是仅剩的动作面，且只对有打开证据的形态有效，见上条 (f) 的覆盖缺口），根治在上游（首帧期限 + `doOpen` 必须写 `error`，见上游提案 §4.3/§4.7）；③ 移动端没有自动臂（`session-stall.ts` 属移动适配层，不在本仓）；触屏档若复现会话打开停滞，按 design 17 §18.4 在 host/session 层加首帧期限/重建。桌面档的 90s/20s 阈值仍未真机校准。

- **渲染进程崩溃归因：三处收敛**
    1. **落地（客户端热路径收敛 + 载波等待有界 + 壳侧归因）**：
       - `remote-stream.ts`：`waitForRemoteStreamRetry` 的「无活跃 generation」等待**加上界**（`REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS = 30_000`，纯策略常量）；到期**以 `'expired'` 正常 resolve**（不是终局 error），调用方随即重开——实测"车道报无世代时，mux 开流本身仍然可用"，所以重开是真正能恢复的动作；同一次到期还经既有 `carrierFailed` seam 落一条事实，把"无进展的等待"从不可见变成可见。旧理由（"只会把永久 loading 换成永久 error"）针对的是抛错，而这里是 resolve+重开，且保留本集退避，不可恢复的车道退化为每上限一次尝试而不是热循环。
       - 侧栏只有一个滚动容器，暖切随屏上来源放置。 [页面共享导航](../client/06-sidebar-enhancements.md#25-页面共享导航与来源插槽)
       - `components/InstanceView.tsx` + 新纯模块 `frame-coalescer.ts`：相位采样的"每次变更排一帧"改为**合并采样**（首帧一次 + 间隔合并 + 尾部必采，`SURFACE_SAMPLE_MIN_INTERVAL_MS = 100`）——boot 窗口里原本等于每帧一次 React 同步 commit，语义不变（遮罩判定只依赖最终相位）。
       - Swift 壳：`RendererCrashAttribution`（纯值）+ `MainWindowController` 接线——崩溃行现在带「距上次加载完成 X.XXs（boot 窗口内/已稳定）+ 本窗口第 N 次崩溃」，恢复落地再记一条「崩溃后 X.XXs 重载完成」。归因量是静默崩溃唯一能被事后判定的依据。

- **仍开放的实机验收与 soak（独立于上述修复）**：① Swift 壳流式中点开 ×20（真机走查页面侧卡死是否复现）；② soak 采集 mux churn——`control-plane.log` 的 `browser close` 频率、`dsh-chamber:stream-forensics`/`dsh-chamber:stream-carrier-failed` 页面事实。

- **页面调度证据层：把「我没被调度」从来源事实里分出去**
  1. **现场证据（打包态实机）**：服务端同时刻全绿——壳外同源探针 30/30 轮`POST /api/i/<id>/api/session/list` 34–98 ms、5 源 `chamber/session-state` 36 轮 3–25 ms、独立 Node WebSocket 客户端挂同一 mux 400 s 无 close；而页面自己的权威日志（WebKit LocalStorage `dsh-chamber.authority-log.v1`）在同一分钟写满`session/list: timeout after 5000ms` / `Load failed` / `read deadline exceeded`，且 probe 都发生在窗口刚获得焦点那一秒、5 s 后窗口已失焦。机制：失焦/遮挡的 WKWebView会被 WebKit 节流甚至挂起，而 `document.visibilityState` 仍是 `visible` ⇒ 墙钟 deadline先到期，页面却从没拿到运行机会。同批取证的另一个独立故障：启动期`页面 emit 失败 dsh-chamber:runtime-state-changed …发生了JavaScript异常`（每次启动数条）让本地卡片的运行时行缺省为「未知 / 端口：—」。
  2. **单一所有者**：`packages/dsh-stream-state/src/evidence.ts` 是观测有效性的唯一分类器（`answered | deadline | unscheduled | superseded | channel | unavailable`，`isAdmissible` 只放行 `answered/deadline/channel`）；`packages/dsh-chamber-client-core/src/page-schedule.ts` 从焦点、文档及 Swift 窗口可见性和定时器记录页面调度缺口。有截止时间的读操作从实际派发起通过 `observePageScheduling()` 共享至多一个帧采样，并保留自身窗口内的多个缺口供结算使用。长连接通过 `hadSchedulingGap(from, to)` 被动查询近期证据。焦点只在还没有采样时提供回退证据；`evidence-log.ts` 是有界（内存 256 / 持久 128）且持久（`dsh-chamber.evidence-log.v1`）的判定账本，控制台行`[chamber:evidence] <verdict> booked=<bool> <owner> {…}`。消费面：mux 基线（`session/list` deadline）、gateway facts 的探测截止与长连接断开归因（断开时标记旧事实为 stale）、权威读 `readBounded`（`onDispatched` 证明派发：未派发 ⇒ `unscheduled` booked=false 并重读一次；派发后发生调度缺口的超时同样不入账；派发后无调度缺口的超时记为 `deadline`；读被独立取消或代理证实未转发时也不入账）、boot 图 `fetchWithRetry`、侧栏权威探针；boot 时由 `main.tsx` 安装探针。**派发记账补全**：`packages/dsh-chamber-client-core/src/http-budget.ts` 是页面级同源 unary/bundle 派发的唯一所有者（条件有界队列——上界只约束带 `queueDeadlineAt` 的调用方、local 保留槽、bundle 子帽、fail-open、kill switch）。Fetch API 没有 dispatch 事件 ⇒「请求是否真的离开客户端队列」只有自有队列可证；分类器因此增加 `dispatched` 输入：`TimeoutError + dispatched===false` ⇒ `unscheduled`（不落账），已派发/未知/非超时错误一律沿用旧语义（真故障不放宽）。
     - **采样取舍**。常驻帧采样在空闲时也会唤醒显示链。只采样定时器会漏掉定时器继续运行而渲染帧停住的缺口。有界读保留帧证据。最后一个读结束，或窗口进入不可见状态时，取消待执行的帧。

     **合成错误名是契约的一部分**：预算拒绝的调用方把 `errorName` 记作 `TimeoutError` 并附 `dispatched:false`，这是"可证未派发"在现有词表里的唯一编码（分类器刻意不为非超时错误放宽，双锁步用例见 `dsh-stream-state`的 `observation-validity.test.ts`）；真实错误名留在`detail.reason`，不要为了"诚实"把它改回去——那会把拒绝写成 `channel` 并 book 成来源故障。消费面：`source-mux-facts.rpc`（未派发 ⇒ 不 increment/不清 stable）、boot 图（每尝试 1.5s 队列截止；未派发 ⇒ 记 `not-injected` 可探测诊断、不写 gap、不 `onGraphUnavailable`，由 graph-return 60s 重试）、graph-return 重检、per-instance unary 与插件清单。gateway 事实 probe 的 `unscheduled`（从未派发）是类型层面的"非观测"：它进不了分类器、不改快照、不降级，并按有界 probe 阶梯重臂（与 mux 基线的 `dispatched=false` 同一语义）。

     **未派发 ≠ 载体仍新鲜**：`unscheduled` 只免「来源故障」这笔账（booked=false），不豁免载体事实——订阅在未调度窗口里报错仍然意味着活载体消失，gap 分支必须同时 `markStale()`（`isFactsDecisionUsable`只认活载体），否则完成/通知面会把死载体的残留行当证据；只有「载体还能推进」的观测才清 stale。同理，**gateway 事实 probe** 的调度缺口判定窗从 **grant 之后** 起算（`dispatchedAt`）：排队期间的旧缺口不得替派发后的真超时开脱，否则归因方向与本节目标相反。**mux 基线相反**：它的 `baselineTimeoutMs` 是**载波窗**（派发后整段），排队段由 `queueDeadlineAt` 限制并单列 `detail.queuedMs`——把排队时间从载波窗里扣掉会让「排队 4.99s + 派发 1ms」被记成来源 deadline，正是本节要消灭的反向归因。**租约回收不是来源 liveness**：watchdog 到期写的`http-budget / deadline / booked=false` 行是「槽位记账被回收」（detail 里带 `leaseMs/ageMs`），不是一次来源观测，读账本时按 owner 区分；调用方的拒绝（queue-deadline/queue-full）另按「每源 1s 采样」落 `unscheduled` 行，好让饱和窗口事后可解释。
  3. **闩锁退役**：侧栏 `verificationExhausted`（4 次失败后整页生命周期不再校验基线）改为有界 defer 下限（30 s）+ 事件驱动重臂（下一次真实 list 变更或 `connection/reset`）。
  4. **Rejected alternatives**：① **抬高 deadline / 增加重试**——throttle 窗口是秒级到分钟级，抬到多少都可能先到期，且真故障的发现时间被同步拉长；要判的是「这条观测是否有效」，不是「等更久」。② **只静默重试、不落账**——事后无法回答「刚才那 5 s 是来源没答还是页面没被调度」，正是本次排查看不到的东西。③ **只信 `document.visibilityState`**——WKWebView 失焦时它仍是 `visible`，那正是旧判定失效的根因；有界帧采样与 Swift 窗口遮挡事实补充调度证据。④ **壳侧总预算 / 超时照常载入**——时间的所有者只能是控制面状态机，壳不设第二时基（前一轮裁决）。⑤ **调大 5s/30s 期限或新增verdict 词**——期限调大只把假事实推迟；新增词不带来任何判定差异（`unscheduled` 的既有契约就是"这不是来源事实"），却要多维护一份词表。能证明「未派发」的只有自有派发队列，故队列与证据维度同批落地。

- **上游 session-auto-resume（alpha.4 OPTIONAL）关系**：chamber 的恢复链只负责传输/会话事实（本节 §D4、design 14 的 stream-state/session-open-recovery/source-recovery），不负责 Turn 续跑。上游 `@deepseek-ai/dsh-session-auto-resume` 是 OPTIONAL/MORE/EXPERIMENTAL bundle，随运行时交付但默认关闭；chamber 不设默认、不接管，用户可在复用的官方插件管理器页显式开启。开启后 Host 重启可续跑被中断的 Turn，恢复卡注册在 **per-source** `shell.overlay`（N-ctx 下只在对应来源壳可见），不与通知边聚合；chamber 的自动重启（5 次窗口）可能触发它，需实机按 GUI 验收清单的 session-auto-resume kill-host 条目验收。

### D5 keep-awake（v1 设置项，默认关）

- **保持唤醒设置。** `keepAwake` 默认关。开启时只在窗口可见且未遮挡期间持有系统空闲睡眠断言。隐藏、遮挡、最小化、退出或停用即释放，恢复可见重新持有。两 flavor 同门：Swift 由 `SwiftEdgeHostLegs.swift` / `reconcileKeepAwake`；Windows Electron 由 `electron/main.ts` 的 `applyKeepAwakeBlocker` / `reconcileKeepAwake`（Electron 无遮挡 API，`occluded` 恒 false，只按可见门）。 [Swift 宿主腿](../../../macos/Sources/DSHChamber/SwiftEdgeHostLegs.swift) · [Windows 宿主腿](../desktop/23-windows-support.md)
- **临时后台保活。** macOS 应用菜单与 Windows caption Application 菜单均可为长任务主动防止系统空闲睡眠 30 分钟，窗口隐藏期间仍生效；用户可通过同一菜单提前结束，退出也释放。macOS 由电源管理器计时与到期释放；Windows 由 `powerSaveBlocker` 持断言、30 分钟定时器到期释放；两种断言均允许显示器休眠。 [限时断言](../../../macos/Sources/DSHChamber/TimedKeepAwake.swift) · [Windows 菜单](../desktop/23-windows-support.md) §2

**Rejected alternatives（keep-awake 可见性门）**。隐藏时无限期持有断言曾持续约 89 小时。由应用 UI 计时释放可能受挂起、卡顿和后台计时合并影响。系统期限提供独立的释放边界。

### D6 登录自启（v1 设置项）+ 后台启动（v1 不做）

- 新设置 `launchAtLogin`（**用户可设**，settings 壳「通用」入口）：登录时自动启动 dsh-chamber（**开窗**启动；v1 不做无窗口后台启动）。
- 实现：**Swift 现行 = macOS `SMAppService.mainApp`**（design 25 §5 E14）；**Windows Electron 腿** = `app.setLoginItemSettings({ openAtLogin, name: AUMID })` 并按上游回读校验（design 23）。Linux Electron（含 XDG autostart 腿）已彻底移除（ADR-0009）。
- `--background` 无窗口后台启动（对齐 OpenChamber `shouldStartInBackground`）**v1 明确不做**：登录自启 = 开窗启动；「无窗口常驻」由「关窗到托盘」覆盖。

### D7 设置存储与权威边界

- 全部 chamber 级运行设置 → 宿主新 **`<userData>/chamber-settings.json`**（原子写、0600、非秘密；共享 `packages/desktop/chamber-settings.ts`，`dsh-chamber:settings-get/set` IPC + 变更 push；Swift 腿由打包 Node sidecar 持有，Windows Electron 腿由 `main.ts` 持有）。
- **绝不进任何实例的 dsh home**（01 §2 P2：每实例配置平面权威，控制面只透传；chamber 设置是 app 级，与实例配置平面不相交）。
- 依赖面：Swift 腿用系统 API（`NSWorkspace` / `ProcessInfo` / `NSStatusItem` / `SMAppService`，无新依赖）；Windows Electron 腿用内置 `powerMonitor` / `powerSaveBlocker` / `Tray`。
- **运行时只读观测快照**：`settings.get` 应答里的 `ChamberSettingsStatus.system`（`{totalBytes, availableBytes, source, capturedAt}`，`packages/desktop/system-memory.ts#readSystemMemory`）是**观测快照，不是设置项**：不持久化、不写 `chamber-settings.json`、不参与`validatePatch`/文件 schema/`DEFAULT_CHAMBER_SETTINGS`，也不进入 settings 变更 push（只随`get` 应答返回；字段缺失 = 宿主早于本版/不支持，消费端读「不可得」，绝不按 0 或 100% 猜）。

## 3. 面与接线（契约）

| 面 | 改动 |
|---|---|
| `packages/desktop/chamber-settings.ts`（两 flavor 共享） | `chamber-settings.json` store + 纯决策：关窗 hide/quit（`shouldHideToTray` / `decideWindowClose`，恢复入口门控）、`launchAtLoginReconcileDecision`、keep-awake；退出任务事实/安装前保护由 `local-task-protection.ts` 提供（不再用 `computeQuitRisk`/`localRunning`）；`dsh-chamber:settings-get/set` IPC + 变更 push |
| 壳与宿主（macOS Swift / Windows Electron） | **Swift**：`AppDelegate.swift` / `MainWindowController.swift`（关窗 hide-to-tray + Dock 恢复、托盘、退出确认 `NSAlert` + 更新安装豁免/单飞、`didWakeNotification` → `__host.systemResume`）、`QuitCoordinator.swift`（退出单飞）、`SwiftEdgeHostLegs.swift`（keep-awake）、`TimedKeepAwake.swift`、`SMAppService` 登录自启；**Windows Electron 腿**：`electron/main.ts`（关窗分支、`powerMonitor` resume、`powerSaveBlocker` 可见门 + 30 分钟限时断言、退出确认 + 更新任务保护、`will-quit` single-flight、sessionTodo 托盘菜单）、`electron/preload.cts`（`settings` 面 + `systemResume` 订阅 + `dshChamber.sessionTodoMenu`）、`electron/session-todo-menu.ts`（Windows 腿现行） |
| `packages/renderer` | 分发系统唤醒供远端连接复核离线等待，回前台后唤醒屏上来源的在线退避；**D4 升级 ladder 的宿主与呈现**：30s tick 请求 producer 对账；`planLadder` + `sessionAuthorityEscalationLadder`（阈值读 `tables.json` 的 `ladders.authority`）决定 reconnect / notice；共享 per-source 重连账本；notice 横幅 + 忽略集合 |
| `packages/dsh-chamber-client-ui-sidebar` | **D4 的执行端**：`packages/dsh-chamber-client-core/src/session-fact-reconcile.ts`（唯一 I/O：官方 store 读、独立 unary 读、tier-3 写回、probe ladder 单飞、有界动作 ring）；producer 订阅 App 的 tick 通道并驱动它，快照经 `InstanceRuntimeReport.sessionAuthority` 回流（05 §3） |
| `packages/dsh-chamber-client-ui-open-in` | **D4 对话流健康臂的座席宿主**：`src/client/session-stream-health.ts`（纯决策）+ `session-stream-health-probe.ts`（经 `binding(id)` 的具象 `Session.resync()`、`retainedBy.mainView` 呈现判定与面形状，全部 fail-closed）+ `SessionStreamHealthChip.tsx`、`session-stream-health-seat.ts`（注册进 `conversation.session.header.actions`，list/session 作用域）；error 臂自动执行具象 resync；chip 只报告提示，不含任何用户控件（手动出口退役） |
| settings-bridge 壳 | 「通用」视图（见设计 15：固定入口 `__general` 平铺） |
| 测试 | `test:desktop`（关窗/退出确认/设置 store 等共享核心单测）、`test:swift`（Swift 壳，darwin-only）、`typecheck`、`build:renderer`（§6 验证门） |
| 控制面 | loopback-only 与对外契约**无改动**；D4 的日志落盘包装（`createControlPlane` 无条件把注入 logger 包成 `<stateDir>/logs/control-plane.log`，规格见 02 §3.8）。另加一处：「握手完成前下游腿离开」的取证日志（`WebSocket upgrade <id> abandoned (downstream close before upstream handshake, Nms)`，不动计数器） |

## 4. 安全与纪律

- 无新秘密面：托盘/设置只投影非秘密状态（连接数/phase/版本）；传输 URL、私钥与代理配置永不进 renderer，密码只有表单瞬时 write-only 输入且绝不返回/回填（05 §8 不变）。
- close-to-tray **不改变 will-quit 清理所有权**：退出完整 dispose plugin-sync/本地插件子进程、传输层、控制面及 runtime 工作，不留孤儿 pack/install、隧道、installer 或 dsh 子进程。
- keep-awake 仅 prevent-app-suspension，无后台执行面。
- 退出确认是本设计新增的 dialog，与 01 §4 移出项（notifications 等）无冲突；其余原生确认框各有其归属设计（插件动作确认、dsh 运行时版本源切换与mutation 确认、VS Code 拉起失败等），更新提示本身仍不弹窗（设计 11）。

## 5. 范围与验证门

**v1 范围（定稿）**：`windowCloseBehavior`（hide-to-tray 默认 / quit，可设）、`launchAtLogin`（可设；mac/win）、关窗到托盘 + 首次隐藏一次性确认（Windows Electron，D-06）+ 托盘显示/待办快照/退出、退出确认（`quitConfirmation` + `local-task-protection` 任务事实）、`chamber-settings.json` store + IPC、唤醒即时重连（powerMonitor resume）、keep-awake 设置项（默认关，可见性门两 flavor）+ 30 分钟临时保活、更新安装前任务保护。**v1 明确不做**：`--background` 无窗口后台启动（登录自启 = 开窗启动；「无窗口常驻」由「关窗到托盘」覆盖）；独立会话级托盘状态机（托盘只呈现页面发布的待办快照，§D3/design 25 §5.10）。

验证门与手工清单见 [release-checklist](../../checklists/release/release-checklist.md)、[gui-acceptance](../../checklists/acceptance/gui-acceptance-checklist.md) 与 `docs/checklists/`；D4 判据见 design 14 关联测试。

## 6. 关联

- 设计 15（Chamber 设置呈现，v1 平铺形态）：睡眠/运行设置的呈现面（`__general` 固定入口）；
- `docs/progress/TODO.md` 与 owning design 的「已知限制」段；

## 7. 观察者对账与页面恢复

Swift 立即按最新窗口状态切换原生相位。对应的文档可见性事件由 WKWebView 求值成功后确认。前台投递失败时只补发当前修订。窗口状态变化、文档提交或内容进程退出会使旧投递失效。在窗口可见且页面加载完成时，Chamber 等当前文档的前台事件确认后再补发最新的运行时与更新信息快照。更新恢复与失败事件继续即时发送。 [文档可见性投递](../../../macos/Sources/DSHChamber/ShellVisibilityDelivery.swift) · [暂存快照](../../../macos/Sources/DSHChamber/HiddenPageStatePushes.swift)

复显时，仍连通的 `$events` 观察者可复用最近半个前台对账周期内的可信基线，并重排正常对账。Gateway 的事件订阅须有完整基线，内容和连接活动都在最近三分之一静默窗内才复用。来源恢复、基线缺失或过期时继续取样。Sidecar 重启触发显式对账。每次复显强制重拉会让仍存活的来源竞争页面调度和连接预算。 [来源对账](../../../packages/renderer/src/source-facts-reconcile.ts)

官方事件连接代结束时取消在途 waterfall。每次调用拥有自己的插件上下文，回调结束时释放，退役连接代的回答会被丢弃。新代握手独立于旧回调是否遵守取消。**Rejected alternatives**。等待所有插件 Promise 再重建会让一个未完成的交互阻塞同来源所有会话。强制销毁正在被插件使用的上下文也会破坏调用生命周期。[远端事件交付](../../../packages/dsh-api-gateway/src/client/remote-events.ts)

无壳 `$events` 观察者把 socket 握手与可信基线分开。每次基线携带连接代际、请求序号和事件修订号；旧请求不能覆盖新状态，取样期间收到状态事件必须重新对账。`session/list` 只有完整 `items` 数组且每行的 `sessionId`、布尔 `running`、host `updatedAt` 均合法才是可信基线；任何坏行使整份基线失败，不能把缺字段当 `running=false` 或空列表。此契约同样用于控制面 mux 和 gateway 轮询。除静默重连外，低频独立对账找回单条丢失的 status。`session/follow` 读尾绑定会话运行轮次，重跑后旧读尾作废；没有 `turn/end` 时保留待分类状态并在后续基线重试。

两次基线都显示 `running=false` 时，host 的 `updatedAt` 仍可能前进：当前宿主实现把它定义为最近用户提示时间。这代表两帧 status 可能都落在基线间。观察者撤销旧完成，发起有界读尾；只有 `turn/end.time` **严格晚于**该提示时刻，才把新尾巴归到这次候选活动并分类。旧尾巴、无 host 时间、读尾失败都维持未知并重试，不生成完成通知；单凭提示水位也不武装未读，因为它可能只是排队的用户消息。同一会话缺少跨通道运行轮次键，故时间同毫秒、无新提示水位及并发重排仍是证据边界，不能用 `running=false` 补出完成。

网关[增量快照](../../../packages/renderer/src/session-facts-source.ts)的游标和载体状态每帧按原规则推进。无行变化时沿用行表，首次实际写入时复制，单独更新的 `factAt` 也保留原始值。无壳[来源观察者](../../../packages/renderer/src/source-mux/facts.ts)按行对象与谱系事实复用投影。已取得可信基线、连接就绪、不处于载体宽限期且没有待完成的读尾时，同一秒内内容相同的重复状态无需重算整张快照。变化的审批、运行边沿及跨桶观察仍走完整交付判定。无壳观察者与运行时报告共享 [签名的时间桶](../../../packages/dsh-chamber-client-core/src/projection-signature.ts)，时间桶只用于去重。

**Rejected alternatives（事实快照）**。仅比较 running 会漏掉审批的解除。原地改行会同时改写历史快照，按会话 id 永久保留投影还会在同名会话重建时复用过期事实。

**Rejected alternatives（基线解析）**：逐行跳过坏记录会把部分会话的缺席误判为可信事实；把坏信封视为空列表会压制运行时后备边沿。两者都不能作为通知事实源。

实例页面在会话 header 缺席时仍能显示打开停滞与失败状态（文本面；本会话重建/整页重载入口已随手动出口退役，自动档的覆盖边界见 §D4「覆盖缺口」）。`loading` 与“当前会话应在场但具象 Session 面缺席”都从同一次未就绪窗口计时，反馈窗与失败窗分别为 20 秒、90 秒；暂时探测不到 Session 不会重置已走过的加载期限。已知空白会话可合法地没有物化 Session，只豁免“缺席”提示，实际 `loading` 或 `error` 仍显示恢复面。这些期限是用户可见的等待上界，不是宿主已停止工作的证明。当前流回调只证明客户端消费，DOM 提交和 WKWebView 绘制仍需分层真机取证，不能用 JS ping 充当画面进度。

`Session.resync()` 先等待旧 journal `dispose()` 再发起新 `open()`，所以取消完成也是恢复链的一部分。`RemoteStream` 对每个 source 的 `next()` 同时监听该物理代的 abort：即使生成端忽略取消，旧代也停止向 domain 交付；旧迭代器的 `return()` 最多等待 2 秒，随后释放本地取消链，让具象 `resync()` 能进入新开流。迟到的旧代结果由 lifetime/revision 栅栏丢弃。这个上界只针对页面事件循环仍能调度的本地取消；宿主无法提供新快照时，页面仍应显示失败状态。**Rejected alternatives**：仅在页面用按钮节流不能释放一个永不结算的 `dispose()`；无限等待旧迭代器完全释放会把一条失联的传输实现变成整个会话恢复的阻塞条件。

[Journal 缺口修复](../../../packages/dsh-api-gateway/src/client/journal-stream.ts)在持久序号不连续时向宿主补页。最多两次补读共用 60 秒，期间继续接收实时流，暂缓静默探针并忽略已在途的探针判定。补读和复连前段回填各自最多暂存 4,096 帧，含通知，跨页累计。缺口读超时、缓存溢出或代理确认丢失读应答时，客户端取消该读取和原订阅，保留已发布窗口，按普通预算重开同一条流。仅已发布游标追上补读目标才恢复这次重开机会。此前若再次超限或重开中的前段读失败，流报告终态错误并退出。宿主对缺口补页的明确拒绝直接交给失败处理。迟到的页和已撤销的尾帧不参与新窗口的发布。复连前段仍按自身的连续性校验及一次重开规则处理。**被否方案**。等待无限期的补页会同时卡住后续消息和通知。只设时限会让高速推送在这段时间占用过多内存，而收到任意快照就重置次数会在重复的旧游标上持续重开。

普通反代的 45 秒无响应期限可以先于上述 60 秒到达。[连接 RPC](../../../packages/dsh-client-connection/src/client/rpc.ts) 仅为 `/api/session/events` 的 `502 upstream_failed` 或 `504 upstream_timeout` 且含 `details.phase=after-body` 的读应答丢失提供本地标记。[生成方法的调用层](../../../packages/dsh-api-gateway/src/client/index.ts) 只把该标记传为本进程内的错误原因，Journal 计入同一次重开额度。主动取消、无标记的 HTTP 失败以及宿主返回的同码同文案错误都不能触发这次重开。RPC 自身不重发，写请求仍报告结果可能已生效。**被否方案**。匹配错误字符串或通用 `gateway/internal` 会把宿主拒绝和解码错误当作网络故障。

**旧远端宿主兼容策略**。读取历史要求宿主提供 `session/events`。仅当该路由返回上游缺失路由的纯文本 `404 not found` 时提示检查并更新 dsh。来源已移除等结构化 404 保留原传输错误。两者都不触发重连。回退到旧 `session/page` 或把错误解释为空历史会掩盖版本不兼容。

Journal 用单调时钟计算静默，所有已发布变化都推进计时。静默 45 s 后按[远程会话需求](../client/09-client-plugin-runtime-loading.md)决定何时通过被动单条消息 follow 读取宿主游标。等候期间原流继续消费，换代或销毁取消等候。放行时再次检查代际、缺口修复和发布版本，期间有进展就按新静默窗口重新计算。探测期限与下一次探测的间隔从实际发起检查时算起。同游标时，由会话适配器比较助手修订号和活动 attempt 身份。活动 attempt 变化或清空可证明本地呈现已经落后，即使修订号重置。已交付的 end 帧同时更新活动状态。只采用发起探针后仍处于同一已发布世代、且期间没有新发布的结果。探针 20 s 到期，未发现进展时探测间隔最长放宽到 90 s。**被否方案**。只比较数字修订号会遗漏 Agent 换代。固定每 15 s 检查会在退避间隔内反复唤醒页面。把等待排在探测超时内会让空闲视图反复超时，回访时还得等下一次退避结束。

Swift 的宿主表以 1 Hz 检查看门狗期限，窗口可见、未遮挡且应用激活时每 5 秒至多求值一次。每次探针最多安排一个页面 rAF。连续三次 3 秒无 JS 应答、求值失败或帧计数未前进时，进入有界渲染重载预算。失活、隐藏或导航复位证据，迟到回执按探针身份丢弃。离开可探测相位会取消已排队的探针重载并退还该次预算。工作项执行前再次核对实时相位。真实 WebContent 终止可以升级同一工作项，保留离屏恢复。Electron 腿主进程 1s interval 仅在主窗聚焦、可见、未最小化、已加载且非恢复/导航中持有；hide/minimize/blur/导航开始/关闭停止并 reset；show/restore/focus/did-stop-loading 重开，仍按 5 秒节奏读页面自续帧计数，共用 60 秒/3 次重载预算。两条路径只观察 JS 应答和帧调度，最终像素合成另需取证。

[Swift 看门狗](../../../macos/Sources/DSHChamber/RendererHangWatchdog.swift)分别统计连续无进展和连续慢应答，任一连续三次才进入同一恢复预算。新帧中断无进展计数，超时和求值失败中断慢应答计数。探针用单调时钟计算往返，阈值为 1 秒。若发送与接收两端的时钟读数均表明页面在预算内完成求值，而仅回程已超过预算，记录回程延迟，仍核对帧进展。网页没有提供可用时间戳时沿用单调往返读数。

**被否方案（渲染归因）**。把全部慢回执算作网页阻塞，会在原生主循环积压时误重载持续出帧的页面。忽略所有慢回执又会漏掉帧仍在推进的连续网页长任务。回程耗时只用于排除有证据的误判，不能单独区分主线程与进程通信延迟。

**隐藏期不采样、不重臂**。Swift 页面由宿主探针触发单帧，页面隐藏时拒绝申请 rAF，已经排入的回调在隐藏期也不增加计数。恢复后由宿主重新采样。Electron 的页面脚本保留 1 秒自续链，但主进程 interval 在隐藏/最小化/失焦/导航开始/关闭时已停表并 reset；页面链在恢复可见/聚焦后重新武装。

`InstanceView` 只为当前可见、已结算且持有会话的视图挂载 1 Hz 健康采样。文档隐藏或壳窗口遮挡立即停表，丢弃打开等待、调度停顿、输入阻塞和本次重同步的证据。定时回调若比可见性事件更早到达，也会先检查文档和壳的状态。恢复时立刻取一次新读数，旧表已入队的回调不能推进新的恢复阶梯。

**Rejected alternatives**：socket `ready` 后直接宣布 facts 可用会压制运行时完成边沿；只在 socket 静默时取基线找不到活跃连接中丢失的一条 status；旧读尾不按运行轮次围栏会把上一轮完成写到新一轮 running 行；把 `false→false` 或仅更新的提示水位直接认定为完成，会把旧 `turn/end` 或用户停止误报为完成；在 90 秒时自动取消所有在途打开会误伤大会话的合法慢读。只用 JS 求值应答会漏掉仍可应答但帧调度停下的页面；逐帧运行额外心跳会增加 60/120Hz 热路径负担；窗口不可见时计 rAF 停止会把正常后台节流误判为卡死。隐藏期继续按 1s 重臂、继续读健康值也不成立：被节流的页面里这些定时器要么不触发、要么在恢复时集中触发，读到的仍是断档前同一批死值，只是白烧唤醒与电量。
