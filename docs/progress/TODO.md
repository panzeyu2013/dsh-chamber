# TODO · 未排期计划与想法

本页记录未排期或未定稿的工作。契约、取舍、验收程序与历史按各自文档维护。 [记录规则](./README.md) · [设计索引](../design/INDEX.md) · [阶段清单](../checklists/README.md)


段内用 `§N` 引用，跨部分用 `A§N` 等引用。保留尚开放的旧编号，已移除条目的编号留空。

## 索引

| 类别 | 待办 |
|---|---|
| A 上游 | 会话与事实 §1、§3–§4、§6–§8、§12。插件、座席与资源 §2、§5、§9–§11、§13、§17–§20。升级与交互对照 §14–§15。 |
| B 平台 | Windows Electron 实机验收与已移除 Electron 平台复活时的补验 §2。 |
| C 功能 | 账户 §1，子代理导航 §2，Open In §3，被动提醒 §4，可选插件能力 §5。 |
| D 工程 | 结构、产物和升级 §1–§2、§7。页面侧性能 §3、[多来源常驻与外壳](#4-多实例常驻的后续研究未排期)、[主栏滚动与输入](#8-主栏滚动与输入)。右栏浏览器 §5，通知结算 §6，[Sidecar 真机验收](#9-sidecar-功能重构)。 |

## A. 上游依赖（A 类）

> 阻塞来源 = 上游：等 deepseek-harness 落地/裁决或与之对齐；chamber 不等待、不绕过。

### A 部索引（内部 §N = A§N）

本节 §N 即 A§N（编号只增不重排），各节主题见下方小标题与文件顶部索引。


### 1. N-壳宿主下持久化 selection 需要按 shell/入口作用域

上游 Workspace selection 持久化名为 `dsh.sessions.current`。Chamber 的构建期补丁已按来源代理前缀及指纹隔离选择，能恢复已有本来源的选中记录。首次打开或没有有效记录时仍可能经过官方 blank fallback。 [现行补丁](../../packages/renderer/scripts/vendor-patches.mjs) · [入口契约](../design/client/09-client-plugin-runtime-loading.md#36-vendor-源码补丁集构建期改写)

等待上游提供入口 scope 后复验两来源持久化、旧键迁移、同 ID 换绑与无记录时的直达会话。上游能力覆盖相同场景后退役改键补丁。早开臂按其直达和首次空白会话的独立验收决定是否退役。 [选择与打开](../design/control-plane/05-connection-manager.md#221-打开意图工作区回声与会话回声)

### 2. 设置面的上游声明式贡献通道（T3）

- 三条硬边界：贡献是代码非数据（`dsh.client` 只有 inject/platform）；无设置面服务契约；泛型 Remote 不可行
  （descriptor 无上线通道）。
- 提议：P1 `dsh.client.contributes.settings`（sections/seats/requires）；P2 最小可注入服务集；P3 typert descriptor 目录。
- 退出：完整桥接（design 05 §5/09 §4）不依赖它；其他宿主可参照，上游落地后简化。


### 3. 已归档会话的 wire 契约（根治，对齐 OpenCode）

等待上游提供 `sessions.delete({ sessionId })`，覆盖目录删除、子会话级联、workspace 成员账目修复、清除归档位及 `host/session-removed`。另评估归档查询标志和批量端点。单条与批量能力分别按探针判据替代 Chamber 的清理域、墓碑与管理器逐条展开，退役清单由设计 24 与 capability registry 维护。 [清理域退役](../design/plugins/24-archived-session-cleanup.md) · [能力探针](../../scripts/upstream/verify/capabilities.json)

### 4. 会话事实通道的「静默丢帧」自愈

- 驱动面：`chat.deepDiving` 由 `api-session/status`（emit 型）驱动；emit 无重传、开场帧不重放，唯一收敛
  `handleConnected → refreshList` 只挂连接代际 ⇒ 丢帧/静默半死时 running 永久 true。chamber 用 tier-1.5 本地判定 + tier-3 写回把症状确定性收敛，但源端仍丢帧。
- 上游改法：①事实自愈（周期性 summary 或 running 真但 `$events` 静默 ≥N 秒则 `session.list` 对账）；②应用级
  keepalive item（现只有 WS ping/pong，浏览器观测不到）；③`session/follow` 首帧/空闲期限，期限到期写 `openState='error'`（当前期限由客户端管理，见 design 14 §D4）；④`refresh()` 显式返回 `{ok,error}`；⑤把 `listState/listError` 投影进 store 快照；⑥把 `handleSessionStatus` 写进 `ISessions` 契约；⑦把 `openState` + 在途标志写进 `SessionSnapshot`。
- chamber 现状：tier-1.5 + tier-3（只写 false、写后自校验、无 TTL）；第 1/5/6 落地后可删写回与探针；第 2/3 是正交
  可见面/期限。seed 包再断言 `api-session/status`（只覆盖可 seed 实例、需重启），暂缓。
- 开放：keepalive 的旧客户端兼容（未知 item 会被 `failAll` 关 socket）、隐私/体积、`session.list` 对账成本。
- 退出：上游落地 1/5/6 后删 chamber 写回与探针。

### 5. 图标资源 id 应实例私有（useId）

- 事实（机制与实测见 design 05 §4.4）：仍写死文档级 id 的只剩 `BrandWordmark` 的 whale/badge clip 与附件 `dshDropOverlayClip`；N-ctx 同文档重复定义，WKWebView 首次绘制可能整块失绘并缓存。
- 改法：两族也用 `useId()` 前缀，或 clip/mask 只依赖 viewBox/路径。退出：上游两族私有化后删 chamber 侧 `svg-resource-scope.ts` 的改名缓解与 scope 安装。

### 6. 会话状态的只读观察者与未读事实

- 现状：gateway watcher 需无界面进程观察完成边沿；当前靠 `$events` + 每条边沿一次 `session/follow` 读尾巴。
- 诉求：①`updatedAt` 语义契约（任意 durable 产出推进 ⇒ 可用内容水位判未读；或明确只用户消息推进）；②`turn/end`
  冻结 + 纳入 `API_REMOTE_FORWARDED_EVENTS`；③observer 角色或 `session/list` pending 投影（避免只读方撞瀑布）； ④宿主持久 per-session unread/pending 投影。
- 下游现状：权威 = 宿主 reading records 的 `completionUnread`（页面 reload 经 baseline 重取，宿主重启即忘）；只读镜像协议
  单源 `packages/dsh-chamber-wire/src/session-state.ts`（浏览器经 client-core 具名面），watcher `packages/gateway/src/session-state.ts`。
- 退出：上游 1–4 落地后删 watcher 的补洞逻辑。

### 7. 子代理生命周期/计数与完整性信号（P5）

- 不确定性：没有完整性信号（缺席 = 没有运行中 or 列表不完整）；没有 start/end 边沿（只能等行离开）。
- 诉求：`session/list`（或 `subagentsByParent` 旁）给 `lineageAsOf/complete`；把子代理 start/end 作为稳定事件或
  纳入转发白名单。
- 现状：`packages/dsh-chamber-client-core/src/derive.ts` 把缺席写成 `unknown`、stale 报告降级；上游给信号后删
  fallback 与对应契约测试。
- 通知面的同族空窗（design 19 §3.5 已知边界②）：派活瞬间子会话的**运行位**尚未建立时，谱系计数与上游
  `runningChildCount` 同口径（未知 ⇒ 不计）⇒ 派出那一轮的完成会立即通知一次；等上游给出 start/end 边沿或
  `lineageAsOf` 一并收敛，不在本地加计数启发。
- 会话级收尾信号（`turn/end` 原因/后台工作待决位，或把 `lastTurnEnd` 进摘要投影）：通知面的剩余边界与判据见 design 19 §3.5（那里是唯一登记处，本节不复述）。

### 8. 载波 open 的稳定 episode 身份（P3）

- 事实：`$stream({open})` 只给 `AbortSignal`，本地唯一身份 = `streamOpeningKey`（endpoint+payload FNV）；同键异流
  共享超时计数，调用面无法区分重试/新请求。
- 诉求：`open(signal, { episodeId })` 或宿主分配跨重发 token；或宿主承担首帧期限（A§4 第③条）。
- 退出：宿主提供等效开流期限后，评估退役客户端期限。

### 9. 桌面专属家族门应按宿主能力

- 现象：`dsh-client-ui-settings-account` 门是 `'dshDesktop' in globalThis`；现行 Swift 壳提供该载体 ⇒
  家族激活，`desktop-onboarding` 浮层把 `#root` 置 opacity 0 + inert，非官方桌面宿主无表单结算 ⇒ 永久 「正在加载设置…」。
- 改法：门改宿主能力就绪（`dshOnboarding`/configForms 有值）；loading 态给期限/error 收敛。chamber 侧以构建期
  vendor 补丁关掉 `desktop-onboarding`，并从 DEFERRED 集群加载 `settings-account`；上游落地后 删补丁门控。
- 触发：上游把家族门改为宿主能力就绪；退出：上游落地后删 chamber 构建期补丁与 DEFERRED 例外。

### 10. bundle rev 应由内容派生

- 现象：`artifactRevision = sha1(mtimeMs, ctimeMs, size)` ⇒ 同内容跨宿主 rev 不同 ⇒ first-load-wins 报
  `instance-version-conflict`；重建后旧 URL 404，chamber 需一轮有界恢复。
- 改法：对 bundle 字节求内容哈希。退出：上游落地后删冲突诊断与恢复轮说明（保留超时/迟到语义）。

### 11. 座席声明应可转移

- 现象：`sidebar.session.row.leading/hover` 只能由注册所有者声明，实际渲染者不是它；chamber 自建侧栏不能转交
  声明 ⇒ 官方 schedule 行标记/悬停任务列表必须经本仓自声明座席才渲染（现解法 = 构建期删上游三行、chamber 自声明并渲染，vendor 补丁 13；occupant 只对本实例求值，外来源行仍不渲染）。
- 改法：①声明可委托/指定 renderer；②提升为页面级座席（同 id 幂等合并）。退出：上游落地后删 vendor 补丁。

### 12. workspace 删除的 order/remove 应原子化

- 现象：宿主 `deleteKnown` 先提交不含该 id 的 order、后删表发 remove；client `installOrder` 把未列项沉底 ⇒
  侧栏行先滑到 section 尾再消失。
- 改法：①pending-delete 的 id 已不在 nextOrder 时同步补发 remove；②`installOrder` 保留未列项原位。
- chamber 现状：删除意图补偿（design 05 §2.2.1）；外部/他端删除未补偿。退出：上游原子化后删补偿与本条。

### 13. 插件管理页可嵌入设置分节

- 现象：PluginManagerPage 是 main 面板整页（居中列/24–48px 侧距/自有 h1+工具栏+tabs、MyPluginsWorkspace 与嵌套 activation 槽）；chamber 以 settings.section 复用，
  容纳层以 `--plugin-page-inset: 0px` 中和根 padding/bleed、清 2 条 data-window-drag（页头/详情头）的 28px inset、给深层 activation 槽补列宽/居中（`width:100%`/`min-width:0`/`max-width:960px`/`margin-inline:auto`；`display:contents` 锚点由上游 target 页面/`ui-renderer` 自身提供，容纳层不提供）；宿主列 564px。
- 改法：`surface: 'page' | 'embedded'`（或拆 PluginManagerPanel）。退出：上游落地后删容纳层与 root/2 条 chrome 行/activation 槽的 seam 锁（当前由 `test/dom-seam/containment-selectors.test.ts` 钉住）。


### 14. 升级期的上游对照

#### 14.3 WorkspaceRegistry 锁步

在已物化的升级 pin 上以真实上游 `WorkspaceRegistry` 和 binding 替换归档清理域的 ad-hoc 行为替身。先对照现有失败和并发语义，退出条件是真实对象跑通相同归档读写与退役判据。 [归档 host 边界](../design/plugins/24-archived-session-cleanup.md)

#### 14.4 首屏依赖与侧栏座席检查

在已物化的 pin 上扩展升级检查，验证首屏 covered 行的 inject 成员有实际 provider，并比对上游 `sidebar.*` 与 SlotMap 座席声明和 Chamber 的声明/渲染点；当前 pin 新增的 `sidebar.workspaces.header.action`、`sidebar.right.tab.document.office.pdf.action`、`sidebar.right.tab.document.action`（`pdf/PageNotice`）、`sidebar.session.row.hover`（`worktree-ui.row`）以及非 sidebar 的 `conversation.session.panel.environment.row`/`workspace.edit-project` overlay 按既有设计登记与用户裁决执行。有意保留或省略的座席附设计依据。退出条件是升级探针能检出真实缺席、漏渲染，同时用负例锁住改名或有意省略的误报。 [升级触点与 C4](../checklists/upgrade/upstream-touchpoints.md)


### 15. 侧栏重命名交互

上游已有 `workspace.edit` 菜单与 `EditProjectDialog`（含第 4 个目录洞 `workspace.dialogs.directoryFlow`）；本轮已裁决产品入口 defer，Chamber 自绘侧栏仍只用行内重命名，上游会话面板是唯一入口。后续若要接入，再对照行内表单/上游对话框评估来源绑定、拖拽、双击、取消后的焦点和错误反馈。 [侧栏交互](../design/client/06-sidebar-enhancements.md) · 新条目 §19

### 17. 客户端插件页面 base path 上游化

#### 17.1 上游宿主路由基址

上游提供通用路由基址后，先证明本地及两来源插件的子请求、Worker 与相对动态资源可用，再消费上游键。`chamberBasePath` 保留至少一个正式版本的双读迁移。 [基址契约](../design/client/09-client-plugin-runtime-loading.md#4-信任模型与边界)

#### 17.2 装载期兼容层退役

官方补丁在升 pin 时验证真实产物的锚点与策略。宿主路由改写按 §17.1 的接口与双读期退出。HTML 文档预览和 Forge 审阅存储按各自的上游行为退出。第三方插件采用上游能力后逐条退役适配，通用接口落地且注册表为空后再移除适配框架。`newFilePreview` 旧承诺已随代码预览固定走 `code.viewer` 退役（设置开关移除）；4 条运行期 client-plugin 补丁（chat-import / document-preview / forge-review / plugin-market）仍保留，升级后以 `verify-runtime-plugin-patches --check` 复验 marker/served。 [补丁表](../../packages/renderer/src/runtime-plugin-patch-sources.ts) · [HTML 文档预览](../design/client/09-client-plugin-runtime-loading.md#html-document-preview) · [Forge 审阅存储](../design/client/09-client-plugin-runtime-loading.md#forge-review-storage) · [第三方适配契约](../design/client/09-client-plugin-runtime-loading.md#4-信任模型与边界)

### 18. worktree 的 plugin-record API 上游化

等待上游提供公开的 plugin-record 写入入口或 worktree 服务的 record-without-enter 能力。确认写入结果和会话放置语义等价后，退役 seed 对实验包 `appendPluginRecord` 的私有调用。当前 pin 仍只提供实验包私有 `appendPluginRecord`，无公开写入入口/record-without-enter；seed 私有 seam 与 entered-record 互操作继续保留。 [现行写入边界](../design/plugins/08-git-worktree-plugin.md) · [调用接缝](../../packages/dsh-chamber-seed-git-worktree/src/host-api/session-records.ts)

### 19. Edit workspace / 多文件夹产品入口（D5 defer，未排期）

上游提供 `workspace.edit` 菜单、`EditProjectDialog`、`editProject(workspaceId)` 与第 4 个目录洞 `workspace.dialogs.directoryFlow`；Chamber 已保留第 4 洞与 Remote 兼容，但本轮裁决只 defer 产品入口，自绘侧栏仍只有行内重命名，上游会话面板是环境编辑的唯一入口。后续若要接入，需同时改侧栏菜单/对话框、来源绑定、测试与本地化，并保留多工作区共享主目录/环境身份语义。 [侧栏交互](../design/client/06-sidebar-enhancements.md) · [选组与环境](../design/control-plane/05-connection-manager.md)

### 20. 延后的上游对齐：layout instant、sidebar topStrip、插件管理侧栏宽度持久化（未排期）

- **layout `instant`**：上游 `ui-layout` 的 `openRightbar`/`closeRightbar` 与 `stores` 的 `rightbarInstant`/`openRightbar`/`closeRightbar` 增加可选 `instant?`；Chamber `dsh-chamber-client-ui-layout` 仍两参实现，恢复/切换的“无动画”语义暂不跟随（JS 不报错）。
- **sidebar topStrip 条件拖拽**：上游 `ui-sidebar` 的 `SidebarRoot` 将 `topStrip` 的 `data-window-drag` 改为 `!collapsed || drawer || undefined`；Chamber 自绘 `SidebarRoot.tsx` 仍无条件标记，标题栏拖拽/折叠行为暂不跟随。
- **插件管理侧栏宽度持久化**：上游 `ui-plugin-manager` 的 `MINE_SIDEBAR_WIDTH_STORAGE_KEY` 与 `createNavigationStore(savedSidebarWidth?)` 持久化侧栏宽度；Chamber 仍无参调用，宽度恢复行为暂不跟随。

以上三项为延后项，不纳入当前 WP/验收；后续对齐时同步 owning design/测试/README。 [连接管理](../design/control-plane/05-connection-manager.md) · [侧栏](../design/client/06-sidebar-enhancements.md)

## B. 平台复活待办（B 类）

### 2. Windows Electron 实机验收与已移除 Electron 平台

Windows Electron 腿现行（[design 23](../design/desktop/23-windows-support.md)）；Windows 11 x64 实机打包、安装、更新与 runtime mutation 解锁矩阵（含故障注入）通过前不翻 runtime 只读门。macOS Electron 已彻底移除（ADR-0008）；Linux Electron 已彻底移除（ADR-0009；恢复需用户重新裁决并从历史重建）；非 Electron 的 Linux 共享核心 / gateway / CLI / dsh-runtime 支持与 Linux 通用 CI 测试保留。 [复活清单](./electron-frozen.md#6-复活清单) · [ADR-0009](../design/decisions/0009-remove-linux-electron-windows-only.md)

## C. 未实现功能想法（C 类）

> 阻塞来源 = 产品优先级/需求触发；未排期。设计定稿移入 design，落地或明确不做则移出。

### 1. 账户 / 登录面（DeepSeek 账号 + 余额）

按 [ADR-0011](../design/decisions/0011-trusted-remote-account-login.md) 验收真实 OAuth、Windows 系统浏览器和 macOS WKWebView 外开。分别测试本地、SSH 直连、HTTPS 和已认证网关的登录、资料、余额和退出。两台主机使用不同测试账号，核对授权保存在各自实例，测试取消、重连、旧网关提示和共享主机上的退出效果。

### 2. session 的 subagents 在侧边栏中的显示

现有父会话行已显示运行中子代理的计数与 tooltip。待办是按需浏览子代理行。出现明确需求后，先决定是否在父会话下展示可折叠子层级，再决定行级事实来自会话详情、运行时投影还是宿主摘要。验证多级层次、超长列表、远端来源与断线时的未知状态。采纳后写入侧栏设计，产品裁决结束后移出本节。 [当前计数与呈现](../design/client/06-sidebar-enhancements.md) · [上游完整性信号](#7-子代理生命周期计数与完整性信号p5)

### 3. Open In 扩展

#### 3.1 编辑器与路径操作

- **远端交接。** 有对应编辑器或终端需求时验证 Cursor、Windsurf、JetBrains Gateway、`ssh://` 的实际 URI 语义。分别验收打开文件/项目与定位目录，已支持的 VS Code 走原验收流程。 [Open In 契约与实机入口](../design/desktop/20-open-in-registry.md)
- **会话路径复制。** 工作区悬停卡已有路径复制，会话卡当前复制标题。出现会话级路径需求时评估增加独立的 `cwd` 操作，验证有无 `cwd`、来源归属及原标题复制。 [工作区行](../../packages/dsh-chamber-client-ui-sidebar/src/client/ServerSection.tsx) · [会话行](../../packages/dsh-chamber-client-ui-sidebar/src/client/ServerSectionRows.tsx)

### 4. 离开前台后的 pending 提醒

当前 Dock 角标和侧栏品牌蓝点以完成未读驱动，待审批或待回答在窗口内提示。遇到离开前台遗漏待处理事项的需求，再裁决是否计入被动提醒，以及在返回前台或实际处理后消除。裁决时同步更新侧栏呈现与通知契约。 [侧栏状态](../design/client/06-sidebar-enhancements.md) · [角标口径](../design/client/19-notifications.md)

### 5. 可选插件能力

- **Office 插件卡片。** Swift 用 Quick Look 提供原生快速查看。若插件库存仍向 Swift 用户呈现需原生纹理承载的 Office frame-forwarding bundle，卡片应说明该预览能力的适用范围。以可安装卡片、支持的 Quick Look 入口和远端场景的信息一致为验收。 [Swift Office 预览](../design/desktop/25-macos-swift-native-shell.md#511-office-快速查看)


## D. 工程债（D 类）

### 1. 结构性重构与清理

#### 1.1 开放工作

| 工作 | 触发与退出条件 |
|---|---|
| 设置页运行时分支 | Gateway 与本地渲染体仍分开。下次修改版本管理时，先对照本地订阅、gateway 轮询和 recovery 状态，再评估共享渲染。确认动作、失败提示和恢复相位等价。 [当前入口](../../packages/dsh-chamber-client-ui-settings-bridge/src/client/DshRuntimeSection.tsx) |
| 补丁回归与 CI 基线 | 下次升级聊天或会话补丁时固定交互重放样例。评估拆分与 CI 调整前，按[第四阶段](../checklists/engineering-quality.md#四长期维护与回归基线)采集可比较的运行数据。以用户可见行为等价和同负载复测为出口。 |
| 文件预算 | 有新模块需纳入棘轮时评估自动发现，逐包判断 `ceiling` 或锁定行的归属。以文件预算报告和现有门为验收。 [登记表](../../scripts/gates/registry/file-budgets.json) |
| App 编排 | 再次拆分 `retireSources` 与宿主 JSX 时，先裁决单一运行时容器能否缩小依赖面。以来源退役、换代与可见交付的行为等价为出口。 [现行编排入口](../../packages/renderer/src/App.tsx) |
| Roster 快照 | 需要在一份响应内交付健康、来源和代际时，评估把现有顺序受保护的两次读改为一个通道。按 Swift 通道白名单规则登记，并验证 partial 和旧代响应的行为。 [Swift 通道范围](./electron-frozen.md) |
| 本地写者闩锁与宿主 reconcile | 真机能证明进程组已空却长期持锁时，评估按 reaper 证明自动解锁，残留组负例须拒绝。出现允许自启的来源长期 idle 时，再验证周期 reconcile，检查事件恢复和 transport 自重试只有一次实际动作。 |
| 死导出 | 下次跨包整理时处理普通包自己的 re-export 仍计为消费者的盲区。按受影响入口分批收窄，以能区分正式公共入口、外部 runtime 消费和仅测试消费为出口。 [判据与 client seam 规则](../../scripts/gates/checks/verify-no-dead-exports.mjs) |
| Fork 依赖裁剪 | 在非发布窗口核对 connection 的 credentials 和类型映射、api-gateway 的 timeout/schemastery/ws、git/open-in 的 sidebar，以及 sidebar 对 wire 的运行时需求。确认消费者后缩小依赖面，并用 frozen 安装、notices 及相关类型/行为验证对账。 |
| 持久通知 pending 白名单 | 改动 pending 字段时让落盘清洗和账本载入共用一套字段判据，或用载入到构造的幂等锁证明去掉重复校验。保留已落盘坏字段、旧记录和水位恢复行为。 [落盘清洗](../../packages/renderer/src/notification-store.ts) · [账本载入](../../packages/renderer/src/complete-ledger.ts) |
| 测试超时 | 出现长时间卡住的测试工作流或调整 runner 时，给每文件和相关 CI job 定界。用挂死子进程用例验收按界退出与清理。 [执行器](../../scripts/gates/runners/run-checks.mjs) |

#### 1.5 审计开放项（未排期）

- **控制面组合边界。** `createControlPlane` 组装来源目录、本地宿主、管理接口、实例代理及页面载波。再次拆分前先裁决模块边界和对外类型出口，退出条件是启动、关闭和错误归属保持等价。 [组合入口](../../packages/control-plane/src/index.ts) · [文件预算](../../scripts/gates/registry/file-budgets.json)
- **重复接口与大模块。** 下一次涉及第二套实现时先核实调用者与语义差异，范围包括活跃 Swift/shared 路径的 storage 访问、spec 分类和会话行转换。`PluginDialog`、`ConnectionsSection`、`ServerSection` 及 seed 和 live graph 模块按文件预算报告决定是否拆分或登记。退出条件是明确单一所有者或把有意差异写入 owning design，补足拆分会影响的行为用例。 [文件预算](../../scripts/gates/registry/file-budgets.json)
- **过程批次号。** 下次集中整理注释与测试名时，定位仍需说明行为的旧批次码并换成行为描述。按语言区分注释、测试名与程序字段，逐批核对引用和语义。

#### 1.8 重构脚手架退役

- 载波替换收敛到单一所有者、差分向量的退役条件都满足后，移除差分器、其 gate 登记及相关向量。 [差分退役条件](../../packages/dsh-stream-state/DIVERGENCE.md)
- 流状态指标收口并裁决一次性基线无继续对照价值时，移除指标脚本、基线和工具测试，更新设计 14 的验证入口。 [会话与载波设计](../design/runtime/14-sleep-background.md)

### 2. vendor allowBuilds 锁步守卫（G7）

根 `pnpm-workspace.yaml` 和运行时 `ALLOW_BUILDS`/`DENY_BUILDS` 仍人工同步。新增原生依赖、实际漂移或排期到 G7 时，按两处的有意差异建立锁步断言。以漏 allow、漏 deny 的负例和 registry 登记更新为出口。 [现有守卫与豁免](../../scripts/gates/checks/artifact-freshness-registry.mjs) · [运行时白名单](../../packages/dsh-runtime/src/allow-builds.mjs)

- **Windows Electron 依赖卫生（未排期）**：`pnpm-workspace.yaml` 仍为 `electron-winstaller: true`，`pnpm-lock.yaml` 保留不可达的旧 Electron 快照（`electron-builder@26.15.3`、`electron@43.4.0` 等）；当前无活动引用、不影响 Windows Electron 构建。按锁刷新流程（可达性核验 + `--lockfile-only` 幂等 + frozen 安装）清理后，把 `electron-winstaller` 对齐上游 NSIS-only 的 `false` 并恢复理由。


### 3. 页面侧性能残项（未排期）

#### 3.1 侧栏重渲染与来源缓存

行已从大部分 section 状态中隔离，来源搜索也有 painted 门。若在搜索、行菜单或工作区编辑时仍有明显长帧，用 render 计数先分清 section、行 props 和搜索投影的成本。只对仍热的来源派生评估缓存或合帧，验证菜单与重命名交接、输入反馈和来源被移除后的缓存释放。 [行 context](../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-context.ts) · [来源搜索门](../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-painted.ts)

放大窗口或通过搜索跳到较深行时，工作区会话列表会保留更长的渲染前缀。若长运行取数仍由侧栏列表主导，按工作区测进入、离开和返回后的挂载行数，评估围绕视口保留行并保持搜索定位、键盘、重命名及拖拽。 [工作区列表](../../packages/dsh-chamber-client-ui-sidebar/src/client/ServerSection.tsx)

#### 3.2 首屏依赖与体积

已结算旧回复的 Markdown 解析有 worker 和缓存路径。独立待办是压缩首屏静态图。下次可复现首屏体积或代码块、公式首显退化时，先用同一构建的 `perf-sizes.json` 和 source map 确认高亮、公式、schema 或目录选择器各占多少。按实际贡献决定延迟加载、调预算或走上游；验收比较首屏图、首个代码块/公式可见、滚动与加载时的布局稳定。构建告警以当次产物为准。 [构建预算](../../packages/renderer/scripts/check-chunk-budgets.mjs) · [正文解析契约](../design/client/09-client-plugin-runtime-loading.md#会话滚动与输入)

#### 3.3 page-channel/sessionFacts 重订阅修正（A5）

如长运行或唤醒复现重订阅峰值，按证据账本区分同拍 `channel_closed`、单路 `upstream_end` 及 `instance_unavailable`。前两者分别检查心跳与载体重建、gateway SSE 消费及背压。用相同的 30 分钟窗口对比断流原因、活性恢复时延、重订阅次数和通知完整性，再决定是否调整窗口或调度。 [页面载波](../design/client/26-page-channel.md) · [心跳阈值](../../packages/control-plane/src/proxy-forward.ts) · [SSE 背压](../../packages/gateway/src/session-state/sse.ts)

#### 3.4 N-ctx 样式与资源归属

若 style 或 sprite 总量随壳数增长，按源码包和实际拥有者计数，确认哪些是页面去重的模块样式、哪些是 ctx effect 注入。只对测出跨壳重复或销毁后恢复错位的资源评估页面所有权。样例包含 hairline 变量，验收一壳拆除后另一壳绘制及缩放仍正确。SVG instance ID 隔离按 A§5 的契约核对。 [样式与构建](../design/client/09-client-plugin-runtime-loading.md#36-vendor-源码补丁集构建期改写) · [SVG 归属](../design/control-plane/05-connection-manager.md#44-文档级-svg-资源-id-归属n-ctx-失绘不变量)

#### 3.6 facts 快照分配与投影 memo

相同内容的增量已有发布去重，仍可能构造新的中间快照和行表。若堆采样仍归因到空帧分配或重复派生，再验证把 cursor/lastEventAt 移到观察者账本，或按行身份复用签名、合并与投影。先证明快照和行身份可安全复用。验收前后堆分配、发布/派生数，以及游标单调、重订阅首帧、同内容换会话 ID 和 `factAt` 新鲜度；签名边界的行为用例随受影响路径补齐。 [gateway facts](../../packages/renderer/src/session-facts-source.ts) · [mux 摘要](../../packages/renderer/src/source-mux-facts.ts) · [侧栏投影](../../packages/dsh-chamber-client-core/src/derive.ts)

#### 3.7 交互卡顿：会话切换的 chamber 侧放大器

若真实冷开或需要 `armOpenIntent` 的切换仍出现过量发布，再查 `openIntent`、`retainedBy` 是否扩大了 current 或无关来源的派生范围。验证 pending-open 在准备、取消、揭示和失败时完整交付。测挂载热切时按 D§4 分段，优先按场景记录发布次数、首帧和首键。 [会话导航](../../packages/renderer/src/app-hooks/use-session-navigation.ts) · [热切取证](#42-验收与撤回条件)

#### 3.8 侧栏停靠后会话宽度观察器

左右停靠轨道即时落位后若仍有单次长帧，采样 `ui-conversation` 布局及 `ConversationWidthControls` 的宽度观察器。记录列宽变化后的回调次数、几何读取和 `--dsh-chat-user-width` 写入，验证手动拖拽期间的实时反馈。 [侧栏轨道契约](../design/client/06-sidebar-enhancements.md#13-侧栏停靠轨道的即时落位)

#### 3.9 交互与长运行

- **唤醒突发。** 多来源恢复时若 WS 和 `ssh.reverify` 的峰值占据首个交互，再评估按来源错峰与重新显示时补连。覆盖隐藏来源的事实陈旧时间、激活前的重连次数和补偿 hook 的相位门顺序。Swift 边沿改动时同步验证窗口可见性与 keep-awake 请求交集。 [后台与恢复](../design/runtime/14-sleep-background.md) · [可见性用例](../../macos/Tests/DSHChamberTests/HostPathCatalogTests.swift)
- **快捷键。** 流式时仍出现每键重复 modal 查询，再对照 DOM 与原生适配器调用栈。除了 modal 开闭和无关 DOM 变动，新的页级安装方式须覆盖屏上壳重建及失败窗口。 [补丁准入](../design/client/09-client-plugin-runtime-loading.md#36-vendor-源码补丁集构建期改写)
- **低频开销。** 堆或帧采样指向右栏控制器、悬停卡或设置下拉时，再核对 sessionId 累积、滚动重定位与几何读取后的同步更新。 [浏览器控制器](../../packages/dsh-chamber-client-ui-browser/src/client/index.ts) · [侧栏卡片](../../packages/dsh-chamber-client-ui-sidebar/src/client/RowHoverCard.tsx) · [设置壳](../../packages/dsh-chamber-client-ui-settings-bridge/src/client/SettingsShell.tsx)

### 4. 多实例常驻的后续研究（未排期）

#### 4.1 近期方案

长会话滑动或切换再次变慢时，用相同会话和点击序列区分旧页读取、工具组节点、正文挂载和绘制长帧。待定位的开销落在具体座席或阶段后，再确定取舍。 [正文窗口](../design/client/09-client-plugin-runtime-loading.md#会话滚动与输入) · [常驻契约](../design/control-plane/05-connection-manager.md#41-n-ctx-壳常驻resident-shells)

#### 4.2 验收与撤回条件

在同一台 Mac 的隔离窗口记录请求、可读正文、首帧和首键。固定历史页数，覆盖尾随、旧页、密集工具组、后台更新和快速折返。正文对照同时记录 DOM 数及旧页请求，复核草稿、附件、阅读锚点和会话持续。 [渲染验收](../checklists/acceptance/render-perf-acceptance.md)

### 5. 右栏浏览器 v3 落地债（未排期）

表内 `#` 是稳定条目 ID。真机用例及验收记录归浏览器验收清单。 [浏览器契约](../design/client/28-remote-browser.md) · [真机验收](../checklists/acceptance/remote-browser-acceptance.md)

| # | 工作 | 触发与退出条件 |
|---|---|---|
| 0 | 通用 alias 到逻辑 URL 反查 | 地址栏需要覆盖跨 alias origin 时，补反查与未知 alias 的呈现判据，以 W-26 验收。 |
| 1 | 统一浮层生命周期信号 | 候选几何检测覆盖不到真实浮层时，接可见性信号，同时验证几何回落与 W-19。 |
| 2 | 浏览器来源证明 | `forward.list` 诊断语义需要变更时，评估把来源指纹证明收拢到独立入口，拒绝失败与不匹配的判据由 macOS Swift / Windows Electron 与 sidecar 联合验证。 |
| 3 | Forward 类型单源 | 有 workspace 依赖调整时复用 wire 类型与错误码。验证两侧解析形状及桥接兼容后退役镜像。 |
| 4 | `browser.state` 的 `visible/occluded` 兼容字段 | 下次改 state 载荷时核对真实 Swift / Windows Electron 生产者、旧客户端兼容解析及几何 seam，再决定删除或明确生产，覆盖混合版本。 |
| 6 | Guest 资源级拦截边界 | W-17/W-25 暴露差异或产品要求加强资源级门时，再取真机证据和覆盖判据，按设计 28 的 S-59 退役条件收口。 |
| 7 | 浏览器调用截止 | 真机出现长时间等待来源证明或规则编译时，验证 renderer 的截止与失败投影，含迟到响应及重试。 |

### 6. 唤醒信号的读取面（design 19 §3.5 边界③④⑤⑨ 的收敛面）

当上述通知边界可重现或需收敛时，评估从 `session/follow` 的 records 识别 `user/message.source.kind=subagent-settled`。P2a/P2b 可沿已有尾部读取，P1 需评估不激活会话的有界读取。先验证 `FOLLOW_MAX_MESSAGES` 窗口覆盖唤醒信号，复测静默结清、两条都是真完成、恢复边沿和漏/重报。以可观察的唤醒事实决定是否改变结算语义。 [通知语义及已知边界](../design/client/19-notifications.md#35-覆盖边界与诚实性) · [读取窗口](../../packages/dsh-chamber-wire/src/mux-frame.ts)

### 7. 升级工具与真实 ctx 验证（未排期）

- **`ui-responsive` 双图行为。** 下一次能物化 pin 和真实 Cordis ctx 时，用完整图及移除 `ui-responsive` 行的降级图验证 `ctx.get('uiResponsive')`，并核对注册与注入次序。退出条件是行为覆盖与 A§14 的静态闭合检查能分别识别失败。 [首屏覆盖与依赖](../design/client/09-client-plugin-runtime-loading.md)
- **Registry canonical 与 re-export 复核。** 下一次触点升级出现误报或同一形状产生不稳定 diff 时，再复核字符串排序与 re-export 遍历边界。用真实登记的反例和生成视图稳定性作为退出判据。 [当前 canonical 实现](../../scripts/upstream/registry/registry.mjs) · [升级维护](../checklists/upgrade/upstream-touchpoints.md)

### 8. 主栏滚动与输入

单个超长回复或工具组主导时，分别量该块的解析、传输和组件挂载。取前台正文可读、位置稳定和输入可用三个时点。 [正文窗口](../design/client/09-client-plugin-runtime-loading.md#会话滚动与输入) · [前台验收](../checklists/acceptance/render-perf-acceptance.md)

#### 8.1 真实来源的长历史验收

在原本地和 SSH 来源各取一次非空旧页和一次首开回填期间的手动加载。分别记录网络首包、消费耗时、阅读锚点、首键、草稿附件和流保活。若长帧集中在跨回合边界的慢路径或一个极大的过程组，按实测区分索引重建与单座席渲染。 [前台取证](../design/client/09-client-plugin-runtime-loading.md#原生前台取证) · [翻页采样](../../.agents/skills/chamber-perf-debug/references/interaction.md#首键和滚动竞态)

#### 8.2 输入与其他热点的触发条件

长拼音样本的延迟在 `input` 之前。用同一真实预编辑、转换和提交记录 `compositionupdate`、`beforeinput`、`input` 与首次可见变化，分别量 WebKit 编辑处理和 Lexical 提交。能复现应用端热点时再改具体所有者。 [原生前台取证](../design/client/09-client-plugin-runtime-loading.md#原生前台取证)

- **草稿写入。** 复现并定位到 Conversation store 同步写的长尾时，再试由其单写入者合并 `draft`、`view`、`viewRequest`。按绑定代和修订校验读写，发送成功、主动清稿及视图请求结算使旧快照失效。先验证 `dsh.conversation.<sessionId>` 的来源隔离和旧记录归属，及复建、卸载、关闭和异常终止下的补写与损失窗口。把离屏回访列入输入状态对照。 [当前输入补丁](../../packages/renderer/scripts/vendor-patches.mjs) · [草稿保护](#41-近期方案)

- **命令。** 继续使用上游按会话合并的 `CommandDirectory.ensureReady`，保留会话出现时的目录预热与提交判定。冷目录 RPC、热候选 CPU 和回车判定分别取数。若菜单长帧落在目录返回后的过期查询处理，先补取消后的早退。只有搜索热点稳定出现时复用不可变目录部分的搜索索引，可用性、语言、输入位置和插件目录版本参与失效或当次筛选。 [输入交互取证](../../.agents/skills/chamber-perf-debug/references/interaction.md)
- **远端热复连。** 整窗替换仍在同一次发布中交付。若真实复连时仍有装配尖峰，试验分批准备替换窗口，原子切换视图订阅、导航和助手投影。切换失败沿用已发布窗口和现有恢复路径。网络首包延迟占主导时，按宿主协议评估字节预算与超长记录分片。 [远程历史边界](../design/client/09-client-plugin-runtime-loading.md#36-vendor-源码补丁集构建期改写) · [日志复连实现](../../packages/dsh-api-gateway/src/client/journal-stream.ts)

### 9. Sidecar 功能重构

使用独立数据目录的打包 Swift 应用，验证物理休眠唤醒、原生通知点击和关闭后重开时的投递与重放。在真实 SSH 和 Gateway 上复核断连后唤醒、旧代续期和远端清理。按验收清单记录触发条件和用户可见结果。 [架构拆分与验收标准](./sidecar-refactor-plan.md)
