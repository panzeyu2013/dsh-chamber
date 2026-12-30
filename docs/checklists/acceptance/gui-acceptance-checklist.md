# GUI 验收 Checklist（acceptance）

- 阶段：acceptance；触发：改动 renderer / 侧栏 / 设置面 / 布局 / 右栏或任何界面判据、移动入口后；发布前跑打包态/真机腿；Owner：改动 author 出证据，评审复核；真机项由验收人执行；Timebox：机械 A ≤15 分钟；机械 B / 目检 ≤1 小时；打包态真机另计（按 §4 分组）
- 退出标准：机械腿无 FAIL（INFO 逐条解释）；目检逐条一句结论（含「未判」）；打包态/真机项有可复核证据；自动化入口：`pnpm run acceptance:gui`、`node scripts/gui-acceptance/drivers/run.mjs --flavor native --require-assembly --web-dist packages/desktop/dist/web`；证据：PR 附 `gui-live-report.md`（或 `.json`）与 `gui-walkthrough-report.json` + 关键截图；未判项显式登记

> 本清单**不是**判据副本：判据权威在 `docs/design/`（契约）与本清单 §4.2（打包态/真机验收项）；开放工程项以 owning design 的「已知限制」段为准（本仓不另设进度记录）。本文件只固定流程——跑什么、看什么、留什么证据；判据要改就改 design / TODO。工具箱 [`scripts/gui-acceptance/`](../../../scripts/gui-acceptance/README.md) 的说明、已登记容忍与边界见其 README；放宽容忍先改那里，不在工具箱里猜。范围：现行 = `--flavor native`（默认）与 `--live`、Swift 真机/目检；Electron CDP 腿（`--dev`、`--dev --flavor electron`、`--attach` 的 Electron 档、`acceptance:mobile` 的 CDP 驱动）**仍冻结归档（工具保留；macOS 与 Linux Electron 支持均已移除，[ADR-0008](../../design/decisions/0008-remove-macos-electron-keep-linux.md)、[ADR-0009](../../design/decisions/0009-remove-linux-electron-windows-only.md)），不属现行验收**；Windows Electron 实机验收见 [design 23](../../design/desktop/23-windows-support.md) §7。

## 0. 选择腿

|腿|何时用|命令|产物|
|---|---|---|---|
|机械 A（只读探测）|每次改动控制面/反代/静态壳后；也可对安装态跑|`pnpm run acceptance:gui`|`.tmp/gui-acceptance/gui-live-report.md`|
|目检|机械腿跑完后按 §3 逐条看图|人|截图 + 一句结论|
|打包态/真机|发布前，或涉及安装包、更新、深链、通知、运行时事务|见 §4（真机项）/ design|见 §4|

普通 CI 执行源码测试，发布和发布 dry run 执行 native 装配机器门。原生 WKWebView 界面和右栏 W-13 至 W-30 走真机验收（§4.2）。`--live` 的 SH-7 使用纯 HTTP。Electron CDP 走查仍冻结归档（工具保留；macOS 与 Linux Electron 支持均已移除，[ADR-0008](../../design/decisions/0008-remove-macos-electron-keep-linux.md)、[ADR-0009](../../design/decisions/0009-remove-linux-electron-windows-only.md)）。

## 1. 机械 A：只读运行态（`--live`）

- `CP-1`…`CP-10`：控制面存活（GET/HEAD `/health`）、本地连接行、写者静默诊断、主机日志；信任边界（敌意 Origin 403、非 origin-form（`//`、反斜杠）400）——判据来源 design 04 §3、02 §3.4/§3.8、03 §3.3；`SH-1`…`SH-6`：静态壳 index + 安全头（CSP/XFO/nosniff/referrer）、声明资源全 200、缺失 404、深路径回落、静态路径穿越围栏——design 04 §3/§4.3/§4；`IP-1`…`IP-7`：每实例反代前端文档、声明资源、多入口插件包（含 `rev` 查询）、未知实例诚实报错、穿越围栏；升级（`remote.mux`）敌意 Origin 403、自身 Origin 101——design 03 §3 / 04 §4 / 09 §3.6；`MX-1`/`MX-2`/`IN-1`：桌面注册表各来源经同源前缀返回自己的前端与资源、不可用来源如实报告；实例端口无凭据直连被拒（401）——design 05 §2、09、02。

通过判据：无 `FAIL`；`INFO` 是环境事实、不是通过——旧安装态没有该路由时 `CP-4` 记 INFO（判据 `quiescent === true`，`writers` 列 `reclaimed` 孤儿正常、`kept` 才是活写者）；实例未就绪（`dsh.status != ready`）时 `IP-*` / `IN-1` / `CP-5` 转 INFO（design 18 §3.4 隔离期 503 属预期）；`--dev` 干净状态无远程来源（`MX-*` 记 INFO）。

## 2. 机械 B：Electron CDP 界面走查（冻结归档；不属现行验收）

> Electron CDP 走查（`--dev`/`--attach`/`--require-embed`/`--embed-port`/`--ssh-fixture`）与 `acceptance:mobile` 仍冻结归档（工具保留；macOS 与 Linux Electron 支持均已移除，[ADR-0008](../../design/decisions/0008-remove-macos-electron-keep-linux.md)、[ADR-0009](../../design/decisions/0009-remove-linux-electron-windows-only.md)），不属现行验收；现行 Swift 界面走查 = §3 目检 + §4.2 真机，Windows Electron 实机验收见 [design 23](../../design/desktop/23-windows-support.md) §7。假绿防护（CI 绿 ≠ 载体验收，G-01…G-08 / C-3…C-11）见 [remote-browser-acceptance.md](./remote-browser-acceptance.md) 的「假绿防护」节。
## 3. 目检腿（机械腿不能替代的部分）

逐张看 `shots/`，只判「人眼才能判」的事；看不出来就写「未判」，不要写成通过：

- 首帧与切换：骨架→内容无 FOUC/双骨架；侧栏、设置面在浅/深色下都不漏底、不叠字（design 06 §4.6）。设置面：导航高亮跟随、来源下拉显示当前来源、每页标题与分组层级正确（design 05 §5）；宽栏触发行在更新可用时可见指示器。侧栏底部只有单个「更多」入口：展开显示头像与账号名（未登录显示「更多」），折叠只显示图标或头像，更新指示器仅在展开时显示于菜单右侧（[design 15 §1](../../design/client/15-chamber-settings-page.md)）。窗口尺寸：初始视口 1280×792、最小可拖到 520×572（design 25 §5.6）；会话头视图 More/折叠（`entry-customization` 面）：先在实例里建/选一个工作区（一次性实例无工作区时会先拉起目录选择器）；打开含 ≥2 个视图的会话，窄列下被折叠的视图出现在 More 菜单；点「浏览」后设置面打开在「插件管理」分节；右栏 guide More 的「浏览」同一落点；侧栏 panel More 在桌面复合体**不出现**、gateway 官方侧栏出现（design 05 §5）。移动端 More/标签（触屏档）：会话头 More 命中盒 ≥44×44、长标签按上游 88px 省略、菜单行 44px 底线；判据 = 真机抽检 + 目检（design 17 §18.6 真机项；移动布局由上游前端提供）；多来源侧栏：分组归属（来源 → 工作区 → 会话）、状态点、待办条带与角标不串行（design 05/06）。失败呈现：任何降级/不可达是否如实显示（比「没坏」更重要，design 03 §3.3）。插件刷新收敛（机械腿未覆盖：需真实安装流；判据 design 09 §3.7 / 15 §3）：装/启/卸一个 bundle 后不按 Cmd+R，选中来源的设置分节应即时出现；同 id 新 rev 的重建/重装应出现 header 事实条并在 5s 内自动整页重载一次（或点条上的「重新加载应用」）；跨实例 `instance-version-conflict` 不在设置页出条（只在连接页呈现：卡片诊断行 + 由它打开的插件对话框），不重载。
## 4. 打包态 / 真机腿（本工具箱不覆盖）

只能在打包态或真机上判，逐条判据见 design 与本清单 §4.2 真机项（开放工程项以 owning design 的「已知限制」段为准；本节不复述判据）：

- 安装/更新事务、quitAndInstall、缓存清理 → design 11 §9；桌面更新补充面（nudge / 失败技术详情 / 全屏安装准备）、`dsh-chamber://open` 深链前置、初始/最小视口、快捷键持久化、更新指示器 → design 14 §D2、16 §3.1、25 §5.6/§7/§8.4、05 §5（逐项见 §4.2 真机表）；dsh 运行时版本事务（激活/回退/恢复）→ design 18 §3.5–§3.6、§9；通知与未读徽标、Dock/托盘/任务栏三形态；子代理谱系压制（父会话闲置等子代理时不误报完成点/徽标，子代理结束即释放，断连窗口不误报）→ design 19、§3.2/§3.5；多实例页级持久面（两个来源各自的会话选择/折叠等 scope 互不覆盖，重载后各自恢复）→ design 09 §3.6（第四类补丁）；open-in 拉起外部应用、图标、深链冷热启动 → design 16、20 §6/§10；N-ctx 文件动作 URL 前缀（交付卡文件夹菜单 / 聊天图片）→ design 09 §3.6、20 §2.2；N-ctx 文档预览图片前缀与 degrade（§4.3 第 5–7 步；第三方 profile 适配项为第 9 步）→ design 09 §4；Git worktree 全链（真实远程 Linux 仓库）→ design 08；孤儿 workspace 注册清理（真实仓库两态：①外部删除目录；②目录+Git 记录都已 prune；判据＝该行仍有显式删除入口且可点：②在同一会话内先以 worktree 形态出现过时为常驻清理钮，冷启/重连后为普通 kebab 项（等价，均只注销注册、会话转未分组、行消失）；Git 来源整轮失败期间入口可缺席（design 08 §6.4），须待恢复后复测）→ design 06 §7、§11、08 §3.4、§6.4；归档管理器与 force 清理链（入口字形 = 归档盒、hover/aria = 「查看已归档内容」；保护三态：无会话打开仍可删 + 顶部降级说明行 / 正在查看的会话所在树被 `skippedProtected` 跳过 / 归档即终止）→ design 24 §5、§6、§13。
- gateway 形态（生产 TLS、`/chamber/*`、移动端）→ design 17、21 §9；移动端 Web 面（真机触控档、安全区、键盘只能真机；原 CDP 设备模拟半边随 macOS Electron 支持移除）→ design 17 §18.6，机器侧 = native 真机/目检（§4.2）；native guest 面（macOS Swift .app 一次；Windows Electron 打包态见 design 23，Windows 实机矩阵执行）：远端 dsh+ssh / gateway+ssh 的 loopback guest 加载与关 tab 释放、XFO 站点可见、失败可见性（code+description）、系统浏览器出口（alias 投影）、https 证书错误不绕过、跨源 cookie/登录、新窗/下载/权限/键盘焦点、guest 崩溃恢复、远端页面不能改 chamber 状态 → design 28 §4/§5/§8/§9、design 25 §8.5；Windows Electron 验收 → design 23 §7；Linux Electron 已彻底移除（[ADR-0009](../../design/decisions/0009-remove-linux-electron-windows-only.md)），不设 Linux Electron 验收面。
### 4.1 I-15 矩阵执行序

既有矩阵 + 两组新增（I-12/I-14）——矩阵清单**以下表为准**（含置顶两面；早期「六组矩阵」口径不含该行）。每行 = 怎么跑 → 看什么 → 留什么证据；判据在指针文档，本表只固定流程。跑完把「一句结论 + 截图/日志路径」记进 PR 证据（不另设进度登记）。

- 完成未读 P6（打包态、默认 `notifications.enabled=false` 的被动面优先；逐景一次：① 应用失活——A 在跑时 Cmd+Tab 离开、完成 → 回前台且 A 仍 current；② 隐藏到托盘/最小化；③ 完全遮挡/另一 Space；④ 先开通知（主开关 + hidden-only 档，⑥ 沿用），主窗前台但右栏 Browser guest 抢焦点时完成；⑤ 看 B 时 A、C 分别完成；⑥ hidden-only 档下窗口隐藏期完成产生横幅，点横幅回焦并打开 A；⑦ 整页重载、任一端归档后再看桌面）→ ① 与另一应用并窗可观察 A 行蓝点，回前台且 A 仍 current 时点清零（返回即清，无 ack）；②③ 隐藏/遮挡期看不见蓝点，只验 Dock 角标 1、**回前台且 A 仍 current 后点/角标一起清零**（返回即清，无 ack）；④ **A 行无蓝点、Dock 角标 0、横幅 on-screen 抑制**（active 在场即 attended 的收益面，requireHidden=true 且主进程 focused=true；本清单只跑 hidden-only，always 档同预期 on-screen 抑制但不在本清单执行，design 19 §3.3；④ 期间可见性事实不变、不产生新行，以最近一条 + 回执 reason/requireHidden 判）；⑤ 多未读按会话分别点亮、逐条点击清；⑥ 横幅点击回焦并打开 A（权限被拒导致无横幅的失败态见 design 19 §4.1；点击打开失败见 §3.3）；整页重载后官方位经 baseline 重取（宿主存活即回来）、仅靠修正臂的行复位（design 06 §5）、归档行在六面均无完成点且 Dock 角标不计入（design 19 §3.7）。运行中已武装的行不亮蓝点、不计角标/待办（运行期遮蔽，idle 后按未读位回来；design 06 §4.3）。**诊断取证**（打包态页面控制台：设置 → 通用 → 更新 → 调试模式后 Safari 开发菜单，design 25 §5.1.1）：`__dshChamberNotifications.entries()` 的 requireHidden 分景核对（被动面 ②③ 为 false；④ attended=true 时为 true 并应被 on-screen 抑制）、`__dshChamberBadgeCount` 与蓝点集合一致、主进程 skip 回执的 `error` 含抑制原因（design 19 §4.1）。**事实级判据**：逐景同时 `grep -E 'visible=.*occluded=.*active=.*key=.*focused=' <userData>/logs/shell.log`（路径规格 [design 25 §3.1](../../design/desktop/25-macos-swift-native-shell.md)），记录 visible/occluded/active/key/focused 五值（key = raw window key，focused = 派生值），不以前后行为反推；「遮挡仍 key」由 key= 裁定、「应用仍 active」由 active= 裁定（design 19 §3.3）。旧壳/旧页混跑（缺 `active` 回退 `document.hasFocus()`）打包态不可构造，按单测/源锁判；归档两段式 + 恢复（归档运行中/刚结束会话、杀进程重开、从归档恢复）→ 归档即终止、恢复后内容完整无重复树、保护态提示正确（design 24 §5/§6/§13）；置顶两面（行悬停钮与 kebab 各 pin/unpin 一次、整页重载、快速连点两次或 pin→unpin→pin）→ 标记出现/消失与宿主一致、两入口文案互反、连点只发一次、重载后仍标记、置顶行领跑所属分组/树节点/flat 列表（manual 块内 = 宿主最近置顶在前，updated 保持 account 序）、unpin 回自然位（偏差 B2）、块内拖拽未做（design 06 §3.4/§5/§7）；通知行为四缺口（目标 active 期间完成、paused、unknown 静默窗、重载/冷启各一次）→ 条数与目标相位一致、unknown 窗不通知不双发（design 19 §3.2）；运行位校准 60/190/310s 按 [session-authority-calibration.md](./session-authority-calibration.md) 跑三档 → 阶梯决策与写回时刻落在表定阈值（同清单）；子代理谱系压制 I-12（父会话发起后端子代理、父回合先结束、子代理仍在跑、断开来源再恢复）→ 父完成点/徽标在子代理存活期不亮、子代理结束即释放、断连窗口不误报（design 19 §3.2/§3.5）；多实例持久面 I-14（两来源各选不同会话、整页重载、来回切换）→ 两次重载各自恢复、互不覆盖、官方单实例布局不回归（design 09 §3.6）。

### 4.2 原生桌面验收

#### Swift

Swift 壳（design 25）的窗口是 WKWebView，**没有 CDP 端点**；下列步骤区分机械检查与真机验收。

**机械腿（本仓可跑）**

- 装配与验收按 [打包闭包](../release/packaging-closure-checklist.md#4-闭包复核命令发布前逐条跑) 操作。发版执行 `pnpm run test:macos` 并在候选 .app 上核对 N-1 至 N-7（ready、B 桥、health、Origin 围栏、壳 index 和声明资源、SIGTERM）。保留 `.tmp/gui-acceptance/gui-native-report.*`。日常源代码门使用 `pnpm run test:swift`。
- B 桥载荷 parity：`pnpm run verify:shim-payload`（macOS 腿）→ preload ↔ shim 的成员/通道/载荷键一致，留脚本收尾行。

**只能真机（工具箱不可替代）**：更新通道订阅（design 25 §7：稳定构建开/关订阅后的后台检查与 beta 发现、beta 构建默认只收正式版、打开订阅后继续 beta、final 收口后偏好保留、构建缺两条通道 feed URL 时开关禁用+原因；逐项记录 `[shell] Sparkle 更新通道=…` 日志与设置行状态）、`.app` 双击/首启、WKWebView 页面装载与 §5.2 视口、W1–W7 矩阵、C1/C2（含 S-10 隐藏态/App Nap 与心跳）、刷新率三工况（S-48）、通知音效回落、键盘桥（S-54）、macOS 14.4 首启（S-50）、Developer ID/公证/stapler/spctl 与首个 build-swift 发布腿（凭据）。逐条判据在 design 25 §8（§8.1 门定义、§8.5 实机矩阵）与 `scripts/perf/README.md`，本节只固定怎么跑与留什么。**右栏浏览器 v3 载体验收（W-13…W-30）按 [`remote-browser-acceptance.md`](./remote-browser-acceptance.md) §E2 真机执行**：本工具箱不实现（native 壳无 CDP；`--dev`/`--attach`/`--require-embed`/`--embed-port`/`--ssh-fixture` 属冻结归档的 Electron CDP 腿——工具保留给 Windows Electron，macOS 与 Linux Electron 支持均已移除（ADR-0008 / ADR-0009）；native driver 拒绝这些参数）；主 frame 导航门、app-host 定义、`NSAllowsArbitraryLoadsInWebContent`（只放宽 Web 内容）、下载 cancel、证书/权限/对话框策略由 design 28 §5 规定。

**桌面壳补充真机项（逐项判据在 design，本节只固定怎么跑/看什么/留什么）**：

- **session-auto-resume 开启后的 kill-host 续跑。** 在复用的插件管理器里显式开启 `session-auto-resume`（默认关闭），重启托管宿主；在一个会话里发起可中断的 Turn，随后从 Activity Monitor 或 `kill -9` 杀掉该来源的托管 dsh 进程，让壳按既有 5 次窗口自动重启。确认恢复卡只在该来源的 per-source `shell.overlay` 出现（不串来源、不聚合进通知边），点击恢复后按上游语义续跑被中断的 Turn；记录 bundle 开启态、宿主重启次数、恢复卡来源归属与续跑结果。
- **非活动窗口首击。** 打包态启动 `.app` 后切到另一应用使窗口失活；分别直接点击主页面按钮/侧栏行与右栏 Browser guest 内容各一次。一次点击应同时激活窗口并执行页面动作（不是「第一次只激活、第二次才点击」）；主文档与 guest 都必须命中 `FirstMouseWebView`，结论写进 PR 证据。[首击契约](../../design/desktop/25-macos-swift-native-shell.md)。
- **退出确认与键位。** 用隔离数据目录启动打包 `.app`。分别在本地空闲、运行任务、仅有排队消息、仅有定时提醒和仅远端有任务时按 ⌘Q。核对提示只在本地存在受影响的工作时出现，并核对提示类别。用 Escape 和 Return 各取消一次，确认本地工作继续。
- **更新前任务复查。** 用隔离的打包态安装测试更新。分别从设置和原生菜单进入，验证存在本地任务时可取消，确认后新到达的任务会拒绝原安装，本地实例继续可用。重新确认后核对本地宿主先退出、安装器再重启应用。重复一次已暂存更新后的普通退出。 [任务检查契约](../../design/desktop/25-macos-swift-native-shell.md#update-task-protection)
- **诊断与插件恢复。** 用隔离数据目录制造本地 Web profile 配置失败、必需插件缺失服务、控制面端口占用和 WebContent 重试耗尽。核查每个终止故障只出现一个恢复框，诊断有正确来源、异常链、服务与提供者。端口占用只提供退出、重启和报告。测试 Return 默认重启、Esc 转常规退出确认、取消后返回恢复框、报告保存中可重查和帮助菜单可在 Finder 定位。执行插件恢复，核查运行任务、排队消息和定时提醒的确认与复查，比较备份原件、已选运行时的启用列表、原 patch 和已安装依赖。持真实 profile 写锁触发拒绝并取消，原窗口应重新连接。核查安全模式和随后普通重启的新旧进程及环境值。 [本地恢复契约](../../design/desktop/25-macos-swift-native-shell.md#local-recovery)
- **菜单栏会话待办。** 在隔离的打包态连接本机和一台具备会话事实的远端，让两个来源各出现等待交互或完成未读。隐藏窗口后从菜单栏检查顺序、状态和来源。点击远端条目应恢复窗口并打开该会话。切换待办开关后重开菜单，确认条目随设置更新。删除并以原名称重加来源后，原条目不可跳到新来源。 [菜单栏契约](../../design/desktop/25-macos-swift-native-shell.md#session-todo-status-menu)
- 系统关机/注销豁免（打包态运行本地实例后注销/关机；再正常 Cmd+Q 一次）→ 注销/关机无退出确认、`shell.log` 有 willPowerOff 行；正常 Cmd+Q 确认不变（[design 14 §D2](../../design/runtime/14-sleep-background.md)）。前台/唤醒补充检查（隐藏/最小化后回前台、系统唤醒各一次；距上次检查 ≥600s 或启动后首检，否则 nudge 按判据不触发属预期）→ `shell.log` 有检查相位、无新弹窗、`downloaded` 不被改回 `available`（[design 25 §7](../../design/desktop/25-macos-swift-native-shell.md)）；冷启动首帧（打包态连跑 5 次：`node scripts/perf/collect-boot.mjs --runs 5 --yes`）→ 每轮 `firstFrame`（document commit）与 `pageReady`（renderer handshake）两列；窗口出现后本地实例行先 `starting`、宿主 ready 后自动挂载，不出现「无插件」永久态；另做两次故障目检（初次启动即让本地宿主失败——坏 profile patch；宿主 ready 后再进入 `restart-exhausted`）都要能回到可操作的恢复入口（[design 25 §3.3](../../design/desktop/25-macos-swift-native-shell.md)）；隐藏期降载（最小化与「另一可见 Space」各 60s；打包态读 Activity Monitor 的 WebContent CPU/内存 与 `pmset -g assertions`，另可带 `DSH_CHAMBER_SHELL_DEBUG=1` 的 dev 构建读 `[shell-fps]`，打包态不注入该探针）→ 隐藏期无前台动画/发布推进（design 14 §D1 行为契约）；读数与工况写进 PR 报告；阈值在读数定稿后回填 design/STATE 之外的单源（[design 14 §D1](../../design/runtime/14-sleep-background.md)）；失败技术详情（一次下载/检查失败后看失败行）→ 可展开「技术详情」（已脱敏、无弹窗）（[design 25 §7](../../design/desktop/25-macos-swift-native-shell.md)）。初始/最小视口（打包态首启、拖到最小尺寸）→ 初始 1280×792、最小 520×572（目检）（[design 25 §5.6](../../design/desktop/25-macos-swift-native-shell.md)）。
- 连接生命周期改造（打包态运行本地实例，另接一条 `dsh × ssh` 与一条 `gateway` 来源；逐项制造/观察）→ ① 退出证明：停止本地实例后，PTY 与插件起的后代（`node-pty` 会话）不得留在已证明退出的进程组；② 粘滞闩锁：手动断开后完全退出重开应用，启动扫描须重新证明（`dsh_writer_quiescence_unknown` 不再复现、行可再连接）；③ sidecar 崩溃重启（非页面重载）后远端来源由宿主 startup 对账自动连回；④ 页面重载不恢复本会话手动断开的来源（行保持 idle、不自动重连）；⑤ 已挂载 gateway 在 SSH↔HTTP 间切换后壳按 boot transport 换代、旧浏览器 guest 租约被回收；⑥ `dsh × ssh` 远端 browser-auth 401 在连接页提示 `instance-auth`（指向改用 Gateway），不显示成 SSH 认证失败。判据 = 六项逐项成立（打包态 `pnpm run build:swift-app` 出包后跑；未判/不成立项显式登记，不得当通过）（[design 02 §3.4/§3.6/§3.7](../../design/runtime/02-host-management-deployment.md)、[design 04 §3.2](../../design/control-plane/04-control-plane-api-data.md)、[design 05 §7.8](../../design/control-plane/05-connection-manager.md)、[design 03 §2.2](../../design/control-plane/03-connections-proxy.md)、[design 28 §2.7/§4.2](../../design/client/28-remote-browser.md)）。
- `dsh-chamber://open` 深链（已有主窗含最小化时打开；再试非法变体）→ 窗口前置/还原、不导航、不启 VS Code，非法变体 loud（[design 16 §3.1](../../design/desktop/16-vscode-deeplink.md)）。更新指示器（有可用更新时看设置触发行、点击、折叠侧栏；另制造一次更新检查失败）→ 指示器可见（icon + tooltip/aria）、点击进 `__general` 更新组、折叠钮徽标仍无、失败时触发行不出现红点且设置更新组仍显示失败行（[design 05 §5](../../design/control-plane/05-connection-manager.md)、[design 15 D1](../../design/client/15-chamber-settings-page.md)）；快捷键持久化（改键→退出→重启；再制造写失败/坏文档）→ 键位恢复、写失败可见且不假保存、坏文档不被覆盖（[design 25 §8.4](../../design/desktop/25-macos-swift-native-shell.md)）。全屏安装准备（全屏下点「重启并安装」；另一次人为拖 5s；全屏下点「更新（下载）」）→ ≤5s 退全屏进确认、超时状态行显示超时文案并保持可重试、全屏下 Sparkle 标准窗可见/可操作（标准窗路径未前置准备，作为残余观察）（[design 25 §7](../../design/desktop/25-macos-swift-native-shell.md)）。
- **统一「更多」菜单与远程登录（Swift 与 Windows 两端）。** 在本地、SSH、HTTPS 与 gateway 来源各一，打开侧栏底部唯一「更多」菜单：条目含「设置」「意见反馈」与「登录」（已登录为「退出登录」）；登录后入口显示该实例的头像与账号名，折叠时只显示图标或头像，更新指示器仅在展开时显示于菜单右侧（[design 15 §1](../../design/client/15-chamber-settings-page.md)）。远程登录逐次核对并确认信任，提示显示主机名、实例 ID 与 SSH 或 HTTPS 传输方式，并说明授权保存在该主机、其他使用者可能消耗账号额度；已有登录提示等待时不代为取消；取消、离开当前视图或来源失效会撤销待处理请求；确认后由本实例经临时回环端口接收并转发回调（[design 03 §3.5](../../design/control-plane/03-connections-proxy.md#35-远程登录回调)）；登录后查看资料与退出，两台主机用不同账号核对授权各自保存，断开连接只结束桌面访问；离线、明文 HTTP、来源指纹不符或账号插件缺席时保留「更多 → 设置」（[design 15 §3](../../design/client/15-chamber-settings-page.md)、[ADR-0011](../../design/decisions/0011-trusted-remote-account-login.md)）。

在隔离 profile 和原生 .app 副本中做分段历史回放。用 [历史回放夹具](../../../scripts/gui-acceptance/fixtures/staged-history-replay.mjs) 暂停首个较旧分片。确认首屏可滚、离开尾部并记录首个可见正文锚，再释放分片。采集释放后实际插入在原首行之前的键、阅读锚位移和尾部距离。保留来源切回和逐来源卸载结果。夹具通过脚本派发滚动，触控板与物理拖出留在真机腿。

#### Windows Electron 单独验收

在可还原的 Windows x64 虚拟机上按 [Windows 设计](../../design/desktop/23-windows-support.md) 分开记录各步骤的候选包哈希、系统版本和结果。旧版 CDP 走查不参与这些步骤。

- [ ] 从 CI 核对 `Windows packaged desktop smoke` 的结论，确认解包后的 exe 在隔离目录启动，本地 dsh 就绪后本地实例已挂载且可见，无加载或错误遮罩，三个全局对象和只读 IPC 可用，关窗退出后宿主进程与登记文件消失。
- [ ] 全新安装 NSIS 包。选含空格和中文的安装路径，检查开始菜单、协议唤起、通知点击和自启默认关闭。修改一项非敏感设置并启用自启。
- [ ] 展开和折叠侧栏，切换来源并释放后台视图，核对开关、新建会话和菜单可分别点击。在隔离安装目录用空文件夹验证添加工作区的取消、重选和明确继续。远程来源应仍按远端目录判断。
- [ ] 用上一正式版和候选包验证就地升级。检查运行中的任务确认、取消后能继续工作、安装重启后设置和自启保留、协议和通知指向新程序。真实更新链另核对免签状态（`app-update.yml` 无 `publisherName`）、通道和版本。
- [ ] 完整卸载后检查快捷方式、自启、协议和 Toast 激活注册已清除，用户数据按保留策略仍存在。还原虚拟机。
- [ ] 两端分别验证 local 登录失败后的重试和成功回跳、远程登录（本地、SSH、HTTPS、gateway 各一，按 §4.2 桌面壳补充真机项「统一『更多』菜单与远程登录」逐项核对）、离线后多来源恢复、HTML 预览与右栏独立网页。Windows 另核对统一底部「更多」菜单与账号头像、账号名、折叠态和更新指示器（[design 15 §1/§3](../../design/client/15-chamber-settings-page.md)、[ADR-0011](../../design/decisions/0011-trusted-remote-account-login.md)）。Swift 另测跨域图片、重定向、页面卸载取消，以及大文件悬停后快速移出时的内存峰值和清理。

### 4.3 运行期装载补丁探针（打包态）

在打包态实例打开「设置 → 通用设置 → 数据管理 → 导入 DeepSeek 会话」。确认所选来源及目标工作区，每步记「操作 → 观察到什么 → 证据路径」。（步骤 5–7、9 不需要该先决；第 9 步先决 = 已安装并启用登记项对应插件，注册表为空时记 NOT RUN。）

1. **eval 可用性**：主窗口页面控制台执行 `new Function('return 1')()`，期望 `1`；抛 `EvalError` / CSP 拒绝 ⇒ 记「CSP/eval 不支持」并阻断后续（本探针面 = design 09 §4 的 classic-script 与 CSP `'unsafe-eval'` 前提，与锚点无关）。
2. **导入路由**。选小于宿主与代理两者上限的测试 ZIP。用调试模式打开的开发者工具 Network（macOS Swift 为 Safari Web Inspector；Windows Electron 为设置 → 调试模式打开的独立 DevTools）断言 `POST /api/i/<源 id>/api/deepseek-chat-import/archive?workspaceId=…` 返回 200 且 `application/x-ndjson`（若干 progress 行后 1 条 outcome 行）。用测试账号核对账号导入的 `POST /api/i/<源 id>/api/deepseek-chat-import/account`，只记录路径和响应状态。在本机页面的设置中切到 SSH 来源，点击「导入到」，确认工作区列表及「添加工作区」的目录都来自 SSH 实例。取消后切回本机复测，两个请求都只能发给选定来源。超出宿主上限或 300 MiB 的 ZIP 应在发请求前被拒绝。直接向代理发超限测试请求应得到 413，控制面根路径应返回 404。
3. **served 文本一致性**：经代理取该实例 `GET /api/i/<源 id>/plugins/??@deepseek-ai/dsh-deepseek-chat-import/client.js&rev=…` 的响应文本，与 `packages/desktop/vendor/dsh/node_modules/@deepseek-ai/dsh-deepseek-chat-import/lib/client.js` 按同一 serving 变换（剥 trailer / 补换行）后比较 sha256（变换实现单源 = `verify-runtime-plugin-patches.mjs`；未变换字节直接比 sha 不成立）。
4. **失败分类**：① 步骤 1 失败 ⇒ eval/CSP 面；② 连接页出现 `bundle-load-failed` 且诊断点名补丁 `reason`/`anchors` ⇒ 锚点或 URL 形态漂移，按 design 09 §4 更新补丁表；③ 上传 404 ⇒ 补丁未生效或前缀错误（先核步骤 2 的 URL）；④ 413 ⇒ 上传超代理上限（若从文件选择器发出则检查大小预检）。
5. **文档预览本地图片前缀（docpreview 补丁）**：两来源（local + SSH 各一）各放 `/tmp/t1-preview/{README.md,diagram.png}`（README 只含一行相对图片引用，两张 PNG 字节不同）。分别打开右栏文档 tab，Web Inspector 取两个 `<img>` 的 `src`：期望前缀分别为 `/api/i/local/` 与 `/api/i/<ssh-id>/`，`path` 查询相同；分别 `fetch` 两 src → 200 且 sha256 各自等于源文件。负向：`fetch('/api/file?path=…')`（无前缀）⇒ 404 `{"error":"not_found"}`。
6. **degrade 启动**：受控单实例——只打开该来源、确保它第一个装载 documentpreview（其它已 pinned 来源暂不 boot；否则会经 first-load-wins 复用已补丁 factory 而假红）。把本地实例切到与 pin 不同的运行时线（或接一台**已含该包**但 Markdown 与 HTML 两组锚点均失配的 dsh 远端并让其先装载）→ 期望壳正常启动（无失败覆盖层）、右栏图片保持坏（alt 文本）、Console 有 `degrade-unpatched` 判词；出现 `bundle-load-failed` 覆盖层 = 红灯。**旧远端臂（未证实，登记待远端实证）**：远端 dsh 旧于该包引入的版本时该行**整行缺席**（无右栏文档 tab、无 degrade 判词，壳正常）——该臂不得按 degrade 期望判红。
7. **回归**：外链 HTTPS 图片及 PDF/Excel 预览仍正常。分别从本地与 SSH 的文件入口打开只有标题的 HTML，再打开直接引用相对 JS/CSS 的 HTML，核对标题、脚本写入的正文和样式。启用「显示代码工作视图」时检查预览的 opaque origin 与主窗口 CSP，关闭时检查静态正文。阻断固定预览页的装载，期望右栏显示失败提示和静态预览。打包态（`http://localhost:<port>`）与 dev（`http://127.0.0.1:<port>`）各打开一次交互预览，并用 `--live --plane` 两个 origin 核对 `frame-src` 与 iframe 实际 URL 同源；127/localhost 错配 = 红灯。最后禁用 documentpreview 行，核对文档 tab 与 `/api/file` 请求消失。
8. **gateway 形态 smoke**：gateway 页面（官方前端、单实例）启用该 bundle 后按步骤 2 上传一次；URL 无 `/api/i/` 前缀（root 直达），期望同样 200 NDJSON（验证「gateway 不需要该机制」的契约）。

9. **可选 profile 适配项（仅当注册表有登记项时逐条执行）**：先决 = 对应第三方插件已安装在目标实例且其 client 行可加载。① 设置选中该实例 → 打开该插件的配置面 → 读取/保存/重开，用调试模式打开的开发者工具 Network（macOS Swift 为 Safari Web Inspector；Windows Electron 为设置 → 调试模式打开的独立 DevTools）断言请求走所选实例并返回 200，Swift 托管远端路径同时带 `/_source/<proof>`；负向对照：控制面根同名路径 ⇒ 404 JSON。② 同一插件在两个来源都安装并启用时分别读取/保存，A 的改动不影响 B（再打开 B 配置仍为 B 原值）。③ 若该插件提供侧栏面板或斜杠命令：先在 A 打开/捕获其动作，切到 B 后执行 A 的延迟动作，写请求仍只带 A 前缀；B 的命令列表读到 B 的值。更换 A 的宿主并复用其 ID 后，替换前捕获的写请求返回 `409 instance_replaced`，替换后的宿主收不到该请求。④ 原生 dsh 部署（root 与带路径前缀两种）不变：请求按 `document.baseURI` 原样。⑤ 制造形状漂移（换一个未登记版本或改 bundle 文本）：实例照常启动。要求正确宿主路由的条目仅省略对应客户端行并给出该来源的 `bundle-load-failed` 诊断，普通条目通过 Console 报告原脚本回退。

### 4.4 适配增量用户可见面验收

打包态真机（或 2 实例浏览器）逐项记录「操作 → 观察 → 证据」，本机无法执行项标 NOT RUN：

- **未读/已读标记**（design 06 §4.9）：侧栏会话行菜单出现「标为已读/未读」；未挂载源禁用；点击后行完成点/待办按预期收敛；跨源切源不被隐藏壳 ack 误清（同 Host 第二客户端观察）。
- **完成失败红点**（design 06 §4.9）：制造一次完成失败（源侧中断/错误）→ 行 `.stateFailed` 红点 + `status.failed`；恢复后消失。
- **拖会话到右栏和输入框**。拖动当前来源的已连接会话，右栏能打开会话，另一会话的可编辑输入框能插入引用。拖动其他来源的会话只能在所属来源排序。拖动中切换来源或替换同名实例，放下后不能插入原会话。完成和取消拖动后，首次点击均可导航。
- **工作区归档所有会话**。使用有权限且支持批量归档的来源，核对确认框的来源、工作区和数量包含筛选隐藏的会话。取消后不改变归档状态。有活动任务时整组拒绝，任务继续。空闲后重新确认，核对仅该工作区成员归档并可恢复。对不支持或无权限的来源确认入口不出现。确认时更换来源实例或改变成员，确认旧对话框不得提交。
- **文件预览与可选面板**。通用设置不提供「启用新版文件预览」开关；在本地与 SSH 两个来源的右栏打开非空文本文件和源文件，确认只读 CodeMirror 显示正文和行号，查找与复制可用。模拟查看器缺失、加载或挂载失败，核对预览区的错误提示；`codeViewer.find` 在快捷键参考可见，用户已有 Mod+F 时让位。分别在两个来源启停 IM Bots、Forge 与 Sidechat，核对入口与已挂载插件对应，未启用来源不显示相应入口。
- **主题色**：切主题/系统外观 → 页面级单例 theme-color 同步（`ThemePresenter.start()` 创建一次；多壳无重复）。
- **插件客户端同步。** 打开设置的插件管理分节，触发两个测试插件的客户端装载失败，检查所选来源的同步状态和失败列表。保持载体有其他流量并延迟插件事件首帧，检查首帧超时后重试可用。恢复夹具后点重试，确认清除的是该来源的失败。插件页内可见 connector-account（若 runtime 提供）。
- **插件引用与更新进度。** 在两个插件清单不同的来源分别输入 `@`，检查候选跟随会话所属来源。发送含插件引用的测试消息并点击引用，确认打开对应来源的插件详情。更新一个有可用新版本的测试插件，检查对话框在更新完成前显示宿主上报的步骤，结算后重同步的是当前操作所属来源的插件图。
- **Swift 页面快捷键。** 从文件菜单关闭设置弹窗和右栏页签，验证 ⌘W 在主网页与聚焦的浏览器 guest 都走同一页面命令。把关闭页面改到另一组合键再试。录制 ⌘W、⌘Q 或 ⌘R 时，检查窗口、进程和页面仍在，录制器收到对应组合。录制中重启 sidecar，分别保持录制器开启与在重启期间关闭它，确认桥恢复就绪后原生菜单按各自的状态响应。直接选择「窗口 → 关闭窗口」时检查窗口关闭策略。
- **Swift 麦克风语音输入。** 在签名包中启用官方语音输入组合包并配置转写服务。点麦克风后检查授权提示，允许后录制并确认转写进入消息草稿。录音中切换来源，应在新来源上屏后停止旧录音。模拟切换来源后才返回授权，检查旧来源随即释放音轨。拒绝授权时检查失败提示，用右栏网页和子 frame 验证采集请求被拒绝。
- **HMR 热同步**：安装/启停/卸载插件后页面侧行热更新（per-instance `pluginEvents` 流；Host 重载期应重连而非终断；重启型变更仍提示 restart-required）。
- **remote-connection 关闭**：本地/网关实例不出现连接配对卡；gateway `/` 恢复认证（匿名 landing 不出现）。
- **Office 技能与 pypdf**：/office 与技能可用（资产面 = 唯一 `office/SKILL.md`，清单单源 = `prepare-office-assets.mjs` 的 `OFFICE_SKILL_FILES`）；Python 载荷含 pypdf（版本单源 = `packages/desktop/primary-runtime-lock.json` 的 `pythonPackages`；`predev`/dry-run 清单核对）。
- **Swift Office 预览**。在本地、SSH 与网关会话用文件菜单和文档工具栏打开 `.docx`、`.xlsx` 和 `.pptx` 样例，检查 Quick Look 显示与原件一致。关闭预览、切换来源和快速打开另一份文件，核对旧面板退出、临时副本清理。用读权限不足与超过预览上限的样例验证失败反馈。 [原生壳设计](../../design/desktop/25-macos-swift-native-shell.md#511-office-快速查看)
- **GitHub PR 审阅**。在拥有测试 PR 和 `gh` 认证的托管实例中开启官方 Forge 组合包并重启。在来源头打开审阅页，检查待审计数、链接会话的 PR 行标记与悬停详情。用测试 PR 检查差异、审阅草稿、行评论和提交审阅。切换到第二来源核对入口、计数和 PR 归属。 [Forge 接入设计](../../design/plugins/08-git-worktree-plugin.md#72-p5bforge-审阅与-node)
- **GitLab MR 审阅**。在测试宿主认证 `glab`，从插件管理器启用 Forge 组合包。在应用仍运行时检查提供方、来源审阅入口、计数与会话悬停，再重启实例确认结果一致。用专用测试 MR 验证差异、行评论、提交回执，以及关闭审阅后恢复结果未知的写入。自托管站点另验配置主机名后可列出 MR。用第二来源打开同一 MR，核对草稿、待确认写入和文件已读标记各归其来源。从组合包详情停用 GitLab 提供方并重启，检查 GitHub PR 审阅与 GitLab 的禁用状态。 [Forge 接入设计](../../design/plugins/08-git-worktree-plugin.md#72-p5bforge-审阅与-node)
- **Forge 与旧 Worktree 配置**。从已启用独立 Worktree 组合包的托管 profile 启用 Forge，再重启。检查两个工作树插件分别只有一个可编辑的行，原有插件设置生效。停用 Forge 后核对独立组合包的工作树功能仍可用，再按相反顺序启用两个组合包。覆盖本机和 Gateway。
- **Forge 旧审阅数据升级**。在升级前的测试 profile 留下普通草稿、结果未知的写入和本地文件已读标记。升级后从两个来源打开各自的审阅页和会话页，核对草稿与本地已读初始为空，原键字节保持一致。只有结果未知的记录出现核对提示。在一个来源确认后重开，另一个来源仍须核对。[存储契约](../../design/client/09-client-plugin-runtime-loading.md#forge-review-storage)
- **来源头面板更多**。由活动来源的头部打开「更多」，检查浏览插件打开该来源的插件管理分节，创建插件准备草稿。取消固定一个面板入口，检查它可从「更多」打开并重新固定。切换来源、收合窄窗或解除菜单条目注册时检查菜单关闭和入口可达性。 [侧栏设计](../../design/client/06-sidebar-enhancements.md#47-面板轴sidebarpanellist-的宽态落点)
- **worktree 进退**：enter checkout 的会话可正常 exit 回源根（不再 `WORKTREE_NOT_ENTERED`）；重复 enter 不产生重复记录。
- **worktree 未发送草稿复用**（[design 08 §4.2](../../design/plugins/08-git-worktree-plugin.md)）。点 checkout 行「+」，输入文本不发送，切到别处后再点「+」，应回到同一会话和草稿。在读取列表与宿主复用之间归档候选时，界面采用宿主返回的新会话并进入原 checkout。
- **按需 Git 写授权**（[design 08 §1.9](../../design/plugins/08-git-worktree-plugin.md)）。在干净的默认 Web profile 验证 linked checkout 没有额外 Git 写授权。启用官方 forge 或 tool-worktree bundle 后，在 linked checkout 顶层的会话中验证可提交。禁用 bundle 再重启，验证额外授权撤下。
- **nested worktree 删除守卫**（[design 08 §5.1](../../design/plugins/08-git-worktree-plugin.md)）：在已验证的 checkout 内手工建一个嵌套 worktree（或让 agent 从该 checkout 内 `enter_worktree` 创建）→ 侧栏出现嵌套行 → 删除父 checkout 被 `nested-worktree` 硬拒（即使父树 clean 或勾选丢弃）；先删嵌套树再删父树成功；缺失父记录的清理不受影响。
- **免费继承（covered/extra 行）冒烟**：① `ui-session-panel` 会话头折叠/浮层、环境区与 cwd；② `action-cards` 推荐卡默认开、General 开关可达；③ `connector-account` 落设置 → 插件管理页（若 runtime 提供）；④ 压缩摘要右栏预览。逐项只验出现与基本交互，不预实现。

## 5. 证据与记录纪律

- PR 里附 `gui-live-report.md`（或 `.json`）与 `gui-walkthrough-report.json` + 关键截图；目检结论逐条一句（「看了什么、看到什么、哪条未判」）。不写进度台账：跑过、通过、轮次、计数不落任何文档；验收暴露的新开放项写 owning design 的「已知限制」段或 TODO。机械腿的 `INFO` 要变成门禁，改 design/checklist 的判据，而不是让工具箱猜。
