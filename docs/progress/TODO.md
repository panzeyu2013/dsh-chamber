# TODO · 未排期计划与想法

> 本文件只记「未排期 / 未定稿」的计划与想法，**不记进度状态**；契约、取舍与已知限制在 `docs/design/`，
> [deviations.md](./deviations.md) = 冻结前的双 flavor 历史登记（Electron 已冻结，不再维护）；验收 / 发布 / 实机 / 门禁程序归 `docs/checklists/`，本文件不登记。
>
> **版本范围与冻结清单**：唯一出货 flavor = macOS Swift 原生壳；Electron/Windows/Linux 桌面腿冻结、不发布（本文件相关计划一律标「冻结，不排期」，只在复活时执行）。范围、共享契约、禁用面与复活清单见 [electron-frozen.md](./electron-frozen.md) §1/§6 与根 [`AGENTS.md`](../../AGENTS.md)。
> 四部分：A 上游（A 类）、B 平台（B 类）、C 功能（C 类）、D 工程（D 类）。文中 `§N` 指本部分内编号；
> 跨部分引用写 `A§N` / `B§N` / `C§N` / `D§N`。
> 条目内的「剩余 / 未做 / 待…」是**计划范围**，不是进度状态；本文件不记状态，契约见 owning design。
> 新增：先判断阻塞来源；设计定稿移入 `docs/design/0X-*.md`，落地或明确不做则移出（历史归 git / `CHANGELOG.md`）。

## 索引

|部|内容|入口|
|---|---|---|
|A 上游|§1–§13 上游提案、§14 漂移收口、§15 UI 对齐、§16 完成/未读被动信号待裁、§17 客户端插件页面 base path 上游化|A§1–A§17|
|B 平台|macOS Swift 壳、Windows v1（冻结，不排期）|B§1–B§2|
|C 功能|账户登录、侧栏 subagents、open-in 超集|C§1–C§3|
|D 工程|结构性重构、产物新鲜度、页面性能残项、多实例常驻后续研究、右栏浏览器 v3 落地债、唤醒信号读取面、本代 pin 基线后续|D§1–D§7|

## A. 上游依赖（A 类）

> 阻塞来源 = 上游：等 deepseek-harness 落地/裁决或与之对齐；chamber 不等待、不绕过。

### A 部索引（内部 §N = A§N）

本节 §N 即 A§N（编号只增不重排），各节主题见下方小标题与文件顶部索引。

### 1. N-壳宿主下持久化 selection 需要按 shell/入口作用域

- 事实：选择 store 仍是页面级 `persist: { name: 'dsh.sessions.current' }`（无 scope）；store 工厂已支持 `create(scopeKey)`，
  缺的是调用点传 scope。后果 = A 的 current 被 B 读到、B 校验失败清空共享键；冷 boot 无可恢复会话 ⇒ `connectWorkspace()` 在远程宿主最近工作区造空白会话。
- 改法：scope 来源 = 每 entry/壳一份（chamber 用 `chamberBasePath`）；持久化名加 scope 后缀；`current === undefined`
  只清自己的 scope。开放 = scope 权威来源、旧单键迁移、是否把会话/工作区 UI 选择整体纳入。
- chamber 现状：design 05 §2.2.1 的 open 意图本地回显 + `early-open.ts` 只抢时间；vendor store 无法根治。
- 退出：上游落地 scope 后删早开臂与本文。

### 2. 设置面的上游声明式贡献通道（T3）

- 三条硬边界：贡献是代码非数据（`dsh.client` 只有 inject/platform）；无设置面服务契约；泛型 Remote 不可行
  （descriptor 无上线通道）。
- 提议：P1 `dsh.client.contributes.settings`（sections/seats/requires）；P2 最小可注入服务集；P3 typert descriptor 目录。
- 退出：完整桥接（design 05 §5/09 §4）不依赖它；其他宿主可参照，上游落地后简化。

### 3. 已归档会话的 wire 契约（根治，对齐 OpenCode）

- 现状：dsh 无 delete-session、无归档可见查询；单条 `workspace.unarchiveSession` 已有；归档集在
  `workspace.json` 的 `global.archivedSessionIds`，投影按 `!archived.has(id)` 排除。
- 需补：`sessions.delete({ sessionId })`（删目录 + 级联子会话 + workspace 账目自愈 + 清 archived，复用
  `host/session-removed`）；可选 `sessions.list` 行带 `archived` 标志/查询参数。
- 退出：上游 delete 落地后 design 24 的清理域退役；浏览区 A/控制面直删 B 见 design 24 §11 的边界段。

### 4. 会话事实通道的「静默丢帧」自愈

- 驱动面：`chat.deepDiving` 由 `api-session/status`（emit 型）驱动；emit 无重传、开场帧不重放，唯一收敛
  `handleConnected → refreshList` 只挂连接代际 ⇒ 丢帧/静默半死时 running 永久 true。chamber 用 tier-1.5 本地判定 + tier-3 写回把症状确定性收敛，但源端仍丢帧。
- 上游改法：①事实自愈（周期性 summary 或 running 真但 `$events` 静默 ≥N 秒则 `session.list` 对账）；②应用级
  keepalive item（现只有 WS ping/pong，浏览器观测不到）；③`session/follow` 首帧/空闲期限，期限到期写 `openState='error'`（chamber 单档 30s 只补客户端）；④`refresh()` 显式返回 `{ok,error}`；⑤把 `listState/listError` 投影进 store 快照；⑥把 `handleSessionStatus` 写进 `ISessions` 契约；⑦把 `openState` + 在途标志写进 `SessionSnapshot`。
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
- 退出：上游落地后评估退役客户端单档 30s。

### 9. 桌面专属家族门应按宿主能力

- 现象：`dsh-client-ui-settings-account` 门是 `'dshDesktop' in globalThis`；chamber 两 flavor 常驻该载体 ⇒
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

- 现象：PluginManagerPage 是 main 面板整页（居中列/24–48px 侧距/自有 h1+intro）；chamber 以 settings.section 复用，
  容纳层只去 page padding/height/scroll、清 drag inset、给 slot 列宽；宿主列 564px。
- 改法：`surface: 'page' | 'embedded'`（或拆 PluginManagerPanel）。退出：上游落地后删容纳层与三条 seam 锁。

### 14. 漂移收口：剩余项、待退役块与工程环境债

> 本节是容器：14.2 表列退役触发；14.3/14.4 各写触发/退出。

#### 14.2 待退役块（上游 wire 落地前不得删）

|块|规模|退役触发|
|---|---|---|
|`dsh-chamber-seed-archive-cleanup/src`（+~2490 测试）|~1560 行|`scripts/upstream/verify/capabilities.json` → `sessions.delete(sessionId).retireWhen`|
|归档管理器逐条展开|~711 行|`sessions.deleteMany/bulk.retireWhen`|
|purge 墓碑机制|~588 行|同单条 delete|

判据门：`node scripts/upstream/verify/verify-capabilities.mjs`（上游落地即红，红即退役）。

#### 14.3 工程环境债

- 下一 pin 落地「真 `WorkspaceRegistry` + 真 binding」lockstep（当前 ad-hoc 形态；CI 走 node_modules 解析）；复核 vendor 补丁 retire 与 `RETIRED_PATCHES`（3 条退役：ReasoningRow sweep、util-values 比较、ui-theme styles 页面单例）。
- `node-addon-require-builtin` 指纹表未收录当前 Electron pin ⇒ Electron flavor 托管宿主起不来（Electron 已冻结归档，复活按 `electron-frozen.md` §6 第 3 步）。
- 触发：下一 pin 物化「真 `WorkspaceRegistry` + 真 binding」；退出：ad-hoc lockstep 换成真断言后删本条（Electron 指纹项随冻结归档，复活按 `electron-frozen.md` §6）。

#### 14.4 升级期检查两条闭口（待 vendor 物化）

- **P4 首屏 inject 闭合（并入 C4）**：对每个首屏 covered 行读 vendor client 入口 inject，断言成员由 covered id/factory/种子词提供；缺失即红（`shortcuts` 事故）。阻塞 = 无「包名→client 入口」映射、worktree 无 vendor 树；前置 = 在已物化 pin 上写只读探针 + 负例（`test:upgrade-tools`）。
- **P3 侧栏声明−渲染差集**：上游 `sidebar.*` 声明 − 本仓声明/渲染，逐条判定「渲染 / 有意不渲染（带理由）/ 未决」；按 registry 声明表 + 实际渲染点 grep 落地；阻塞同 P4。
- 触发：vendor 树物化且 pin 升级；退出：两条在某个已物化 pin 各跑通一次（含严格模式），负例覆盖「新增键被吞」与「改名假阳性」后删本节。

### 15. UI 对齐：候选与维持差异

判据口径：`SB`/`WS` = 安装包内未压缩 `ui-sidebar`/`ui-workspace` `lib/client.js` 行号；本仓 = `packages/dsh-chamber-client-ui-sidebar`；样式与契约见 design 06 §7、design 05 §2。

#### 15.1 候选（未定稿）

**U1 pinned（残余：块内拖拽 + 跨块守卫 + 账号写入）**

- 现行形态：写入口、三行面、置顶渲染分区（blank → pinned → 其余；manual 取宿主 pinned 序最近置顶在前，updated 用本仓
  account 序，搜索不分区；`pinSetKnown` 门不变）。
- 缺：①块内拖拽/跨块守卫（上游 `sessionDragOrder` 同分区门）；②写进本地账号（上游 `pinSessionOrder` 领先槽；本仓
  unpin 回自然位 = B2）；③半开 follow 的陈旧标记（归档成功时本地清 id）与未挂载源「发送即忘」。
- 候选：A 完整对齐（引入第三条持久账号，碰 manual=wire）；B 现分区（不写账号/不动拖拽）；C 不做（已否）。证据：
  `pin-partition.test.ts`、`session-row-actions.test.ts`、`vendor-session-fact-contract.test.ts`。

**U2 会话行时间列**：上游行尾静息 `trailingLabel ?? timeLabel(updatedAt)`，hover 换出；本仓行尾是状态槽（10px/14px）， 时间只在卡片。候选 A 状态槽静息分支/B 双尾随/C 不落。

**U3 快捷键回调接线**：四活键 = new/fork/archive 调共享服务、rename 走 `shell.overlay`（官方模态真出现）；search/add 已由每实例 shortcut bridge 观察官方 store → 页面总线 → painted 壳执行（见 design 06 §7，键帽仅在 bridge ready 时显示）。剩余 = page-level shortcut gate 让隐藏壳不再先消费 `session.new`/archive 等命令，以及 `openLocal` 的消费无反馈；注册表 `register` 对重复 id / 默认键冲突抛错 ⇒ 不能覆盖同名 id、不能沿用同键。归档走官方两段式，`RowActionToast` 同座席可见。

**U4 重命名**：本仓行内 `ServerSectionRenameForm`（双击，拖拽/pending-click 围着它写）vs 上游 `shell.overlay`
`SessionRenameDialog`；换模态属交互层重写。

**U5 search**：本仓胶囊常驻（展开即挂载）vs 上游 inline `max-width .18s` + `search-skeleton`；动画/骨架会改 design 06 §1。

**U6 侧栏 More**：上游 entry-customization 向 `sidebar.panellist.actions` 注册面板 More（只有 Browse/Create 两项；折叠视图行只属上游 conversation region 分支）；本壳未声明该洞、不渲染，registry 对上游 `panel-pins.ts` 登记 `dropped`。候选 A 采纳（声明洞 + 渲染 More + 消费面板 pin；侧栏新增内容须先交用户裁决）；B 维持不采纳（当前；gateway 官方侧栏仍显示）。证据：`packages/dsh-chamber-client-ui-sidebar/src/client/index.ts` 子洞表、registry `dropped`。

**U9 New Session 的 access 门**：上游侧栏以 `useRemoteAccess('session/create')` 作为 New Session 的渲染门（`SidebarRoot` 与 `HeaderLeadingControls` 各一处），本仓三处入口（`SidebarRoot` 行、字标快捷按钮、`shell.leading` 单席）均无该门 ⇒ 无权限 Peer 仍看到入口。候选 A 与上游同门（三处共用一条 access 快照，需接入 `remoteAccess` 注入面）；B 维持现状（当前）。证据：上游 `useRemoteAccess('session/create')` 两处 vs 本仓 `packages/dsh-chamber-client-ui-sidebar/src/client/` 三入口。

#### 15.2 维持的差异与裁决

- **品牌/文案/workspace 卡**：mark 保持 chamber `BrandWordmark`（rail 用上游 FishLogo）、name 洞空回退；搜索 aria 用 `search.sessions.aria`、workspace 复制用 `action.copy`；workspace 卡维持标题+路径+创建时间，不加会话数行。
- **Windows 标题栏（ARCHIVED，Windows/Electron 冻结归档）**：随 design 23 复活时照抄 `[data-windows-titlebar]`；属性由 win32 preload 写入。
- **路径/命中盒/菜单密度**：绝对路径不缩写；clear 钮 18px；`compact`（24px/11px，比列表行矮 2px），抬到 26px 用 `Menu.listClassName`。
- **布局/交互**：26px 行/13px 标题/20px 命中盒、动作簇 4px/20px、来源 accent、折叠动画删除、`RowHoverCard` 自持、vibrancy 门、`sidebar.workspaces` 只声明、`toggle.badge` 不做、品牌蓝点、默认 manual（B1）、flat/tree/归档过滤 per-source、`data-chamber-row`、归档两段式、面板轴入口按来源下挂（owning=真身；其它已挂载来源=页面级 `panel-axis` 发布；未挂载且 connected=默认组合回落；回落字形表须随上游新 panellist 注册者维护）。
- **会话卡状态行 0–1**：不兜底 `status.idle`。

#### 15.3 清洁项（非裁决）

- `row-render-cost` 的 13 faces 等号与 key==deps 对账是有意收紧（非缺陷）；`ServerSection.tsx` 两处 IIFE/12 空格缩进可无损改写但动行号与源码锁（收益低，最后处理）。

#### 15.4 复用准则

1. 上游有源码路径导出 → 经 `types/vendor-modules.d.ts` + registry `vendorSourceConsumers` 消费；
2. 非导出纯函数 → 逐字拷入 + 出处注 + 语义锁（先例 `session-title-marquee.ts`）；
3. 结构不同可见面 → 只复用片段（CSS/JSX/字典键），逐值对照。

#### 15.5 同步采纳的上游扩展点

- **`sidebar.session.action`（New Session 行 HOC 装饰座）**：采用上游形态——owner props `{ wide }`、占用者收 `children` 并返回「包裹后的内容 + 自有控件」、只装饰 `SidebarRoot` 的 New Session 行（字标快捷按钮 / `shell.leading` 单席 / workspace 行 `+` 不装饰）；契约见 design 05 §2、几何见 design 06 §7。本项不再是差异候选。残留 = 旧版 document-relative 插件的运行期 base 补齐与上游 seam（A§17）。

### 16. 完成/未读被动信号的 pending 口径（待裁）

> 触发（阻塞来源）：产品裁决（语义未定）；owner 指针 = design 06 §4.3（行尾状态 / 待办条带呈现）与 design 19 §3.7（完成未读 / 角标）。

- **开放问题**：`pending`（ask / request，等批准 / 等回答）**是否计入离开前台后的被动信号**（侧栏品牌蓝点 / Dock 角标），以及其清除语义如何定义（是否与完成未读一样「返回前台即清、不设 ack」，还是必须交互处理后才消失）。
- **现状（代码事实）**：现行被动面只由完成位（官方 `completionUnread` ∪ 修正臂）驱动；pending 只作窗口内徽标与待办区呈现，不进入蓝点 / 角标。
- **候选**：A 不计入（维持现行；等待态只在窗口内提示）；B 计入并沿用注意力模型清除（返回前台即清）；C 计入但要求显式处理后才清。裁决后同批更新 design 06 §4.3 与 design 19 §3.7。

### 17. 客户端插件页面 base path 上游化

> 阻塞来源 = 上游；chamber 侧公开契约 v1 见 design 09 §4，本条只记上游化路径。

- **17.1**：上游 `ConnectionInstallOptions` 无 `basePath`（仅 chamber fork 有），且官方 web shell 的插件契约仍假定页面由宿主在 origin root 提供；上游若引入「页面挂载前缀 / 宿主路由基址」通用 seam（client ctx 服务或 boot 配置），chamber 改为消费该键并在至少一个正式发布版本内双读 `chamberBasePath` 后删私有键（CHANGELOG 为发布单源）。触发 = 上游接受 RFC 或 dsh 发布该 seam；退出 = 私有键删除、design 09 §4 改指上游键。
- **17.2**：旧版 document-relative 插件的运行期 base 补齐（design 09 §4）是上游 seam 缺失期的有界实现：页面装载期对登记 bundle 做锚点文本补丁（每 pin 真实产物门 fail-closed：pin 漂移不豁免）。当前两个条目：chat-import 上传基址（`anchorMiss: 'refuse'`）与 `ui-sidebar-documentpreview` Markdown 图片基址（核心官方行，`anchorMiss: 'degrade-unpatched'`：运行期锚点不匹配时回退原 script-element 装载 + console 判词，只有每 pin 门校验的允许集可携带该策略）。**删除条件 = 17.1 的上游 seam 落地**：上游发布「宿主路由基址 / 页面挂载前缀」通用 seam 后，删除补丁条目与补丁表（`packages/renderer/src/client-plugin-patches.ts`）并停用每 pin 锚点 gate（`node scripts/upstream/verify/verify-runtime-plugin-patches.mjs --require`，步骤见 [dsh-upgrade-checklist](../checklists/upgrade/dsh-upgrade-checklist.md) §5/§6）；`chamberBasePath` 按 17.1 的双读期结束后删私有键（CHANGELOG 为发布单源）。另：第三方 profile 插件的装载期可选适配层（同一上游 seam 缺失期的有界实现，契约见 design 09 §4）是**数据驱动框架**——注册表在 `packages/renderer/src/profile-plugin-registry.ts`（唯一包名数据面），框架代码/design/测试/checklists 不写具体包与版本；可选行执行前失败一律回退原 script 装载、不阻断实例启动；每条登记项用 `node packages/renderer/scripts/verify-profile-plugin-adapter.mjs --package <id> --artifact <path>` 留证据；删除条件 = 该插件读 `chamberBasePath` / 把状态移入 `apply`（逐条删数据，框架保留给同类插件）；注册表为空期间可用 `--adapter-json` 验证候选；首个登记项 PR 必须附真实产物证据并跑 gui §4.3 第 9 步；框架删除条件 = 17.1 上游 seam 落地且注册表为空（与官方装载期补丁同批删除）。

## B. 平台、契约索引与冻结基线（B 类）

> 阻塞来源 = 平台 / 发布面；本部分只留 macOS Swift 腿的决策索引、WBS 契约落点与冻结基线，**验收 / 实机 / 发布门禁不在此登记**（程序见 `docs/checklists/release/` 与 `docs/checklists/acceptance/`）。契约见 design 25、design 23（ARCHIVED）。
>
> **范围**：只有 macOS Swift 腿继续排期；Windows v1 与 Electron 腿冻结归档（见 [electron-frozen.md](./electron-frozen.md)），B§2 仅在复活时执行。

### 1. macOS Swift 原生壳 v1

> 路线 A：Swift 写壳 + Node sidecar；契约见 `docs/design/desktop/25-macos-swift-native-shell.md`。本节只留 W-xx 索引与契约落点；决策 D1–D7、双线防漂移门禁、A1–A8 中止点、性能/产物体积 A/B 协议与 dev 约定的明细按收口删除（原文存 git 历史），W1–W7 判定已迁入 design 25 §8.5。
> 契约落点 = design 25 §3–§9；本文件不记开放状态。

#### 1.1 决策结果索引（D1–D7）
D1–D7 取向（路线 A、双壳共存 `com.dshchamber.native`、更新 v1 blocked-available→Sparkle、`macos/` SwiftPM、原生 UI 渐进不做、Node 版本与架构、静态凭据 0600 明文）见 design 25 §5 与 §8（正式签核仍开放）。

#### 1.3 WBS 任务号索引（W-01…W-32 → 契约落点）
W-01…W-32 的判定与契约落点以 design 25 §8.5 与 §3.2–§8.4 为准（本文件不手抄映射表，也不记开放状态）。

### 2. Windows v1（**冻结，不排期**）

> **冻结归档**：Windows 桌面腿随 Electron flavor 冻结、不发布、不排期（见 [electron-frozen.md](./electron-frozen.md)）；复活按 electron-frozen.md §6 与 design 23（ARCHIVED）执行。外部门禁 M0–M6、win32 基线登记口径与平台门控拒绝码基线是冻结期的验收/测试记账，原文保留在 git 历史（本文件不再复述）。

#### 2.1 仍生效的取舍

取舍唯一权威是 `docs/design/archive/23-windows-support.md` §5「妥协点（发布附注，唯一权威）」与根 `AGENTS.md`「当前版本范围」：F1 无进程组等价、能力先于开关（M2a 前只读/禁用）、Windows ACL 权限语义、C16 凭据仅内存、未签名发布身份均登记在彼，本文不复述（避免第三份副本漂移）。

## C. 未实现功能想法（C 类）

> 阻塞来源 = 产品优先级/需求触发；未排期。设计定稿移入 design，落地或明确不做则移出。

### 1. 账户 / 登录面（DeepSeek 账号 + 余额）

> 优先级：**低优先，未排期**。触发条件 = 出现「要用官方 DeepSeek 账号的凭据/额度给 dsh 用」的真实需求（API key / 自定义 provider 路径不受影响）。契约权威：design 09 §3.5③ 与 design 05 §5（设置分节注册形状）。

**目标**：在具备账户能力的来源的设置面板内提供完整回路：未登录 → 登录（浏览器 PKCE）→ 等待浏览器 → 已登录（资料 + 普通/赠金钱包 + 充值·用量外链）→ 退出。凭据只落在**该来源宿主**的凭据库（`dsh-credentials-local`），渲染端只见 profile / 余额，不碰 token。

**非目标**（三条路都不做）：官方桌面首启浮层（`desktop-onboarding`）、`WelcomePage` 欢迎页、Electron 账户后端、应用内平台视图、`dshDesktop` 载体扩展、把账号 token 带进渲染端。

**剩余工作**：控制面根路径 `/oauth/callback` → 活动实例反代 + 可达 origin（多实例归属需裁决；`settings.launcher` 座被设置壳阴影后无渲染点）。UI 面（DEFERRED 载入 + vendor 补丁门控）与桌面 flavor 残余见 design 09 §3.5③，本节不复述。关联：design 05 §5（分节注册形状）、§7.4（传输 URL 不进 renderer）；上游最小改法见 A§9。

### 2. session 的 subagents 在侧边栏中的显示

> 未设计、未排期。

**触发/退出**：触发 = 侧栏需要子代理层级的用户诉求成立且先完成呈现形态裁决；退出 = 裁决为「不做」即删本节，采纳则转 owning design（06）并删本节。

**动机**：侧边栏现只展示 session/workspace 行（`docs/design/client/06-sidebar-enhancements.md`）；会话运行时的 subagents（子代理）仅会话内可见，望侧边栏给出子层级/计数/状态。

**现状对照**：侧边栏 = 每来源分组 + workspace/未分组桶 + session 行；行尾状态槽表达 running/completed/pending；每父会话 `runningSubagents` 计数徽标与 tooltip 由 design 06 §4.5 承担（经运行时事实通道上报、vendor `indexSubagentDescendants` 路由）。剩余开放 = 会话行下嵌套子层级（subagent 行缩进显示状态/会话）、层级折叠/截断、跨会话总览视图；逐子代理的可浏览行级列表 wire/store/UI 仍不存在，形态评估（chamber 插件 vs 不做）按 design 08 先例留待设计。

**开放问题（设计时再定）**

- 事实来源与拉取节奏：聚合轮询 / 运行时通道（06 §4.2 chamberBridge runtime report）/ 会话详情按需。
- 呈现形态：会话行下嵌套 subagent 行（缩进）、行尾徽标计数，还是仅当前会话内面板（会话内若已有，侧边栏是否必要）。
- 层级深度（subagent 的 subagent）与大量 subagent 时的折叠/截断。
- 跨来源投影（远程实例的 subagent 在本地侧边栏的呈现）与断连清理。

**关联**：`docs/design/client/06-sidebar-enhancements.md`（侧边栏形态、运行时事实通道）；v1 不做清单见 design 06 §2.2。

### 3. open-in：超集分批（S1/S2/S3）

> 本节是容器：分批的触发/退出写在 §3.1。

> fork & supersede 的契约见 `docs/design/desktop/20-open-in-registry.md`（§4 契约、§6 host 包与八处接线、§8 文件清单、§9 验证门）；实机验收与实施后开放项见 design 20 §10 与 `docs/checklists/acceptance/`。本节只留未排期超集分批与不做的边界。

#### 3.1 超集分批（S1/S2 未排期；S3 残余；S4 不做）

每批独立 PR、各自测试、不引入新运行时依赖。优先级与范围：

**触发/退出**：触发 = 对应批次的实机 scheme 语义验证通过；退出 = 批次合入后从本节删除（S4 的「不做」结论长期有效）。

- **S1 远程 provider 家族**：主进程 open-in 注册表（`packages/desktop/open-in.ts`）当前只有 vscode；待加 Insiders/Cursor/Windsurf/JetBrains Gateway/`ssh://` 终端——只构造 URL 交 OS、不启动进程；每项需实机 scheme 语义验证。实例侧本地目录（`packages/dsh-chamber-seed-open-in` 的 catalog）已覆盖这些应用，但与主进程远程注册表不是同一面。
- **S2 远程文件级打开**：远程来源允许文件路径（纯 URL 构造，不经 host 包）；本地仍目录限定。
- **S3 复制路径（残余）**：工作区悬停卡复制 `workspace.path`（`ServerSection.tsx` 的 `copyText`）；会话行仍只复制标题（`ServerSectionRows.tsx`），待补 `cwd` 复制或裁决只保留工作区。零新 IPC/依赖；「复制 `ssh user@host`/复制 VS Code 深链」不做（结论见 design 20 §7.3）。

- **S4 多入口**：不做（理由见 design 20 §7.3）：header 按钮与目标会话同排相邻，侧栏入口边际价值有限；会话行动作在行菜单（置顶/重命名/分叉/归档）+ 行内悬停归档钮与置顶钮（`packages/dsh-chamber-client-ui-sidebar/src/client/ServerSectionRows.tsx`），新增入口要么重复要么推翻它——不要把「会话行刻意没有 kebab」当理由（会话行有 kebab；刻意无 kebab 的是 worktree 派生的 workspace 行）。快捷键缺基建（vendor 无 keybinding 注册表，只有聊天输入框 keymap），自建 document 级监听还要处理「哪个 entry 是活跃视图」与 chord 冲突。边界（不做，design 20 §7.3 唯一权威）：远端宿主侧打开、扩本地执行面、主进程自行枚举本机应用。

## D. 工程债（D 类）

> 阻塞来源 = 工程优先级（重构/性能/门禁）；未排期。范围 = `packages/**`；行数单一来源 =
> `scripts/gates/registry/file-budgets.json`；核心指标 = 消除补丁式修改（根因、单源、先锁后删）。

### 1. 结构性重构与清理

> 本节是容器：§1.1/§1.5 是计划（写触发/退出）；§1.2 是不做与保留结论，§1.3/§1.4/§1.6–§1.8 是参考口径与结论。

#### 1.1 开放工作（按优先级）

|#|工作|现状|验收判据|
|---|---|---|---|
|1|settings 两分支剩余合流：`DshRuntimeSection` 的 gateway/local 数据权威与渲染体|selection/confirm controller 已单源（parity 测试已落：`packages/dsh-chamber-client-ui-settings-bridge/test/runtime/runtime-management.test.ts`、`confirm-machine-guards.test.ts`）；剩余 = 数据权威（local 主进程订阅 vs gateway 3s 轮询投影）与两段渲染体合并——需新文件与 client-core action-runner 边界|runtime-management / 设置桥套件绿；渲染体合并前先按已知差异（recovery 相位）裁决|
|2|逐包棘轮收尾：file-budgets.json 只降不升（含新叶、`kind:ceiling` 单列与 FROZEN 行；行数与缺口**以表为准**，不在文档里复写）|目标与缺口一律看 node scripts/gates/checks/verify-file-budgets.mjs --report|verify:file-budgets 恒绿；**未决**：新模块仍需人工登记|
|3|§1.5 的审计开放项|未动|各自条目内|
|4|App 残余编排的依赖容器化（`retireSources`+`JSX`；`refreshRemotes` 已抽为 `packages/renderer/src/app-hooks/use-roster-commit.ts` 的显式入参）|未决：逐字搬剩余自由标识符会得到大入参对象，不如现状；需先裁决「单一 AppRuntime 容器」是否值得（会改变模块边界而非减少耦合）|裁决后要么引入容器并继续切，要么把「App 编排核心」登记为有意保留的边界|
|5|单次 roster 快照（health+instances+generation 同一响应）|未排期：现行两次读 + seq 世代等价，无功能缺口；触发 = 扩冻结 preload 面 / sidecar 通道白名单裁决（[electron-frozen](electron-frozen.md) §5.2）|裁决后以单次响应替代两次读并补等价锁；未裁决不动宿主面|
|5b|本地写者强制回收（forced reclaim）评估|未排期：退出证明未知时闩锁粘滞、只由重启应用再证明；触发 = 真机出现「无残留组但闩锁误粘滞」证据；修法 = 仅当 reaper 能证明组不存在时自动解锁|负控：人工注入 residual-group 时仍 fail-closed；verify:file-budgets 恒绿|
|5c|宿主周期兜底 reconcile|未排期：现依赖事件（bindPlane 后启动 / 权威新增 / 唤醒）与 transport-manager 自身重试；触发 = 出现「意图允许但行长期 idle」的漏事件证据|注入时钟单测下不与 manager 重试重复动作；事件路径用例保持绿|
|6|死导出/导出面收口：`verify:no-dead-exports` 的 own-entry skip 只覆盖 `import`，包自身 barrel 的 `export {…} from` 仍算消费者 ⇒ 已知 31 个 test-only runtime 导出保持绿（control-plane 15 / dsh-runtime 14 / client-core 1 / 其它 1）；另有 280 个 runtime 导出 + 799 个 type 导出「声明外零引用」（多数只是多余 `export` 关键字）|门禁注释是本条唯一登记处；该门 local-only（CI/发布不跑）|把 barrel-only 盲区补进门（或登记豁免表）后 31 归零；批量 `export` 收敛按文件分批做并保持 file-budgets/测试绿；出口 = 门禁能报出真零消费者导出且数归零，条目删除|
|7|fork 复本依赖面裁剪（发布窗口外做）：`packages/dsh-client-connection` 的 `@deepseek-ai/dsh-credentials`；`packages/dsh-api-gateway` 的 `@deepseek-ai/dsh-timeout`/`schemastery`/`ws`；`packages/dsh-chamber-client-ui-git`/`open-in` 的 `sidebar`；`sidebar` 的 `wire` 移 devDependencies；connection `tsconfig.client.json`/`tsconfig.check-base.json` 两处 stale `dsh-credentials/types` 映射|registry 已记「按本仓消费面裁剪」，实测这些依赖零 import（Node-only `ws` 在客户端包安装图里、凭据面声明是安全审查信号）；改动会同步 pnpm-lock 与 THIRD_PARTY_NOTICES|四项同时删/移 + 两处 tsconfig 映射删除；`pnpm install` 后 frozen 安装、notices 无未审 diff、相关包 typecheck/测试绿；出口 = registry 裁剪清单与 package.json 一致|
|8|pending durable 字段白名单双源：`notification-store.ts` 与 `complete-ledger.ts` 各写一份（deferred/completionSeq/absorbedSeq），注释自称同口径但 goalId 非法时 store 只丢字段、ledger 整条丢弃（生产链路 store 先清洗 ⇒ 当前不可达）|未来单侧改动会分叉，reload 路径可能静默丢 pending|抽共享叶函数（如 sanitizePendingCompletion）两处复用，或删 ledger 重复校验并加 load→constructor 幂等锁；出口 = 仅一处白名单 + 双路径幂等用例|
|9|测试 runner 每文件超时与 CI job 超时：runner 自述「省略即无界」，22 个包清单只有 2 个传 timeoutMs；ci.yml/release.yml 无 timeout-minutes|子进程挂死时套件与 job 可被钉到 GitHub 默认 6h；实测最慢单文件 13.3s，暂无迫近风险|各清单传 timeoutMs（或 runner 给默认界）+ workflow job 加 timeout-minutes；出口 = 注入挂死用例在界内失败|

#### 1.2 不做与保留（结论）

- **vendor 声明成员并集**：上界 ≈100 行、需动 8 个 tsconfig，ROI 低 → 不做（入档）。
- **有意的保留**：安全清理类残留（`.tmp` 残留 / askpass 旧目录 / autostart）保留，不删。

#### 1.3 门禁与用法

- 证据选择：`node scripts/gates/runners/run-checks.mjs <static|tests|typecheck|full>`（`--list` 看计划）；模式名与 ci.yml/release 一致；模式之外的门及其归属以 `scripts/gates/registry/gate-surfaces.json` 为准（本文件不复述清单）。
- 门成员资格单源 = `scripts/gates/registry/gate-surfaces.json`（loader `gate-registry.mjs`，`run-checks` 只派生模式）；`ci.yml`/`release.yml` 的 static 步骤由 `gate-workflow-views.mjs` 从 registry 生成（四个标记块 + `--check` 保鲜）；不变量与生成视图细节归该单源；文档写作规则见 `docs/AGENTS.md`。
- 本重构三门：`verify:import-cycles`（值环 0 + 类型环 allowance——现为空）、`verify:file-budgets`（只降不升，清单与阈值以 `scripts/gates/registry/file-budgets.json` 为准）、`verify:no-dead-exports`（零消费者导出即红）；执行面见 `scripts/gates/registry/gate-surfaces.json` 与 `scripts/gates/runners/run-checks.mjs`。

#### 1.4 边界与不做

- 不新增 utils/抽象包；不引入状态库；不做全仓重写。
- 不动 design 14 会话权威链、上游 fork（dsh-client-connection / dsh-client-web / dsh-api-gateway / vendor）、
  Swift 业务面与已移出项（design 01 §4/§5）。
- 不把「再导出/转发」当成减量；不把格式化折叠当减量。

#### 1.5 审计开放项（未排期）

- **session-state 语义单源（A-1/A-2/A-3）**：协议常量、wire 类型、descriptor 解析、capability 分类与 turn-end 分类单源在 `packages/dsh-chamber-wire/src/session-state.ts`；mux 路径、`$events` 端点、follow 载荷、goal 投影白名单与 `goal/activation-changed` 归一化单源在 `packages/dsh-chamber-wire/src/mux-frame.ts`；`isPlainRecord`/`isRecord`/`isWatermark` 单源在 `packages/dsh-chamber-wire/src/json-guards.ts`（浏览器经 client-core 的 `./session-state`、`./mux-frame`、`./json-guards` 具名面）。**刻意的残余差异（不得「顺手统一」）**：①外层 frame 容器解析仍分两处（`parseMuxServerFrame` ⇄ `parseMuxFrame`，容器与返回形状不同，只共享内层语义）；②status args 的对象形仍只有 renderer 接受；③`packages/desktop/store-file-hygiene.ts` 的同名守卫是**宽松**变体（任意非数组对象），已在文件内注明；④fork `dsh-api-gateway/src/stream-protocol.ts` 按 pin 重放纪律保留；源码文本锁步测试只保留 fork 侧与瀑布字面量两类。
- **第二实现复核**：`openPromise` 三态证据在 `packages/dsh-chamber-client-ui-open-in/src/client/session-stream-health-probe.ts`；`safeStorage` 访问器 5 份（gateway-provider / host-assembly / main / registry-projection / sidecar-ctx）；spec 分类的客户端对照文件需先重新取证再收口。
- **client/seed god 文件与形态**：`PluginDialog.tsx`（约 32 个 useState）、`ConnectionsSection.tsx`、
  `ServerSection.tsx`（JSX 内派生状态残留）等已在棘轮内；`packages/dsh-chamber-seed-git-worktree/src/core.ts`、 `packages/dsh-chamber-seed-archive-cleanup/src/core.ts`、`packages/renderer/src/live-graph.ts` 是否纳入棘轮由后续裁决定。
- **注释/测试名里的历史批次码（过程债）**：写入注释/测试标题的历史批次号（`PRn`/`P#-#`/`RT-#`/`INC-#`/`R#-#`/`B#-#`/`P0x·P1x·P2x`/`FW#`/`V3-C` 等）实测 358 行 / 153 文件；计数与退出判据单源 = 本节末尾命令。清理只允许逐语言 AST/词法且只改注释与测试名——全树文本替换会误伤代码与散文。
- 触发：对应收口裁决落地（单源收口 / 第二实现复核 / god 文件入棘轮）或下一轮注释/文档专项；退出：落地项从本节删除并写 owning design，批次码债 = 下列命令命中归零（当前 358 行 / 153 文件）：

```bash
grep -rEn '\b(PR[0-9]|P[0-9]-[0-9]|RT-?[0-9]+|INC-[0-9]+|R[0-9]-[0-9]+|B[0-9]-[0-9]+[A-Za-z]?|P(0|1|2)[0-9]{1}(-[A-Z])?|FW[0-9]+|V3-C|P2-E)\b' packages scripts macos types --include='*.ts' --include='*.tsx' --include='*.mjs' --include='*.cjs' --include='*.swift' | wc -l
```

#### 1.6 跨包逐字重复复核（口径与结论）

- 口径：多行函数体（≥3 行）逐字相同且跨包为重复；台账只统计较大函数体，两者差异属**口径**而非新增重复。
- 结论：在既有约束（不新增抽象包、不动 fork、不引入反向依赖）下**可删 0 组**，登记而非强改。唯一成组的是
  control-plane `win-probes.ts` ⇄ dsh-runtime `windows-process.ts` 的 parity 锁 （`test/protocol/win-probes-parity.test.ts` 钉住，删除即红）；其余为 3–5 行守卫/错误串助手与 fork 内部重复。

#### 1.7 未删项与判面/锁步依据（非漏做）

- 需先补跨端锁步测试再收口的 seam：`sessionStateNoteKey` / `SESSION_STATE_ROUTES`（读水位与路由字面量锁，待 §1.5 单源）、`pendingStats`（control-plane `dsh-client.ts`，settle-once 诊断缝）；删前依据见各文件注释与对应测试。
- `dsh-stream-state/swift` 的 Swift 镜像只剩 `CarrierDecision.swift`（`LoadState` 镜像归 design 14 §D4）；client-ui `./client/**` 整包在 `RUNTIME_LOADED_PACKAGES`，扩死导出门需逐包注册客户端 seam，独立一轮；`safeStorage` 访问器 5 份 / spec 分类两套 / session-row 三转换 / reconnect 第四臂归 §1.5 单源条目。

#### 1.8 重构脚手架退役（B1/B7 收口后）

- **B1 收口**（`DIVERGENCE.md` 退役条件满足：三条旧替换入口删除、`CarrierSupervisor` 单一所有者）：整批删除差分门 `scripts/refactor/equivalence.mjs` + `gate-surfaces.json` 的 `refactor.equivalence` 条目 + `packages/dsh-stream-state/test/refactor/*` + `DIVERGENCE.md`，并同步 `scripts/README.md`。
- **B7 收口**：删除 `scripts/refactor/stream-state-metrics.mjs`、`stream-state-baseline.json` 与其 `metrics-tool.test.ts`，并移除 design 14 §D4 ⑤ 的 `--check` 引用。
- 两条均为未排期；触发 = 对应收口裁决落地。

### 2. 产物新鲜度守卫（G7；未排期）

> 现有守卫：`desktop/dist/web/**` 的 G3 输入摘要（`.build-manifest.json`，构建末尾写、`verify-artifact-freshness` 比对）、`desktop/dist/host-*-package/**` 是 Electron 冻结腿打包副本（默认按冻结归档 loud SKIP、`--include-electron` 严格档才逐行比对，[electron-frozen](electron-frozen.md) §2）、`desktop/dist/control-plane/**`/`gateway/dist/**`（标记守卫）、`preload.cjs`、`renderer/src/generated/**`、`gateway/dist/index.js`（重建-比对，`scripts/gates/checks/verify-artifact-freshness.mjs`；**非注册门**，发布 checklist §4 构建后手动 `--require-compare`）、G5 打包前兜底（`packages/desktop/scripts/build-sidecar.mjs` CLI 装配成功后跑 `assertPackArtifactsFresh({mode:'sidecar'})`；失败带重建命令）；seed `dist/index.js` ×4 + `dsh-runtime/dist/index.js` 归 C8（`scripts/lib/build-artifacts.mjs` 单源）；G1/G4/G6 = `verify:test-wiring`。G2/G8 的唯一登记 = `scripts/gates/checks/artifact-freshness-registry.mjs`（`verify-artifact-freshness` 默认档校验，并与门自身观测的 freshness id 双向锁步；新增比较或新产物不同批登记即红）。本节只留仍无守卫的产物（§2.1）与剩余最小守卫建议（G7）；开放状态见 design 21 §7 与 `scripts/gates/registry/gate-surfaces.json`。

**触发/退出**：触发 = 发布链实际出现一次 vendor allowBuilds 漂移或 G7 被排期；退出 = 守卫接线并登记 `gate-surfaces.json` 后删本节。

#### 2.1 仍无守卫的产物

|产物|生成者|提交？|当前守卫|陈旧后果|
|---|---|---|---|---|
|vendor `allowBuilds` 锁步（根 `pnpm-workspace.yaml` ↔ `packages/dsh-runtime/src/allow-builds.mjs`）|人工同步|提交|无|新增原生依赖漏登或漏 deny 会静默漂移|

`dist/` 整族在 `.gitignore`：干净 checkout 的「缺失」是正常态——首批 host/dsh-runtime 产物须先由 `pnpm run build:artifacts` 自举，其余按需构建；要防的是本地/打包态的「存在但陈旧」——CI 每次全新构建， 看不到这一类。上表 `scripts/*` 指 `packages/desktop/scripts/*`（Electron 构建脚本；gateway 侧 `packages/gateway/scripts/*`），非仓库根 `scripts/`。上表剩余的 vendor allowBuilds 已在 G2/G8 登记表登记为带理由的 `exemption`；
`verify-artifact-freshness` 对「门观测到但未登记」「登记了但门没观测」两个方向都判红。

#### 2.2 最小守卫建议

- **P2 G7 vendor allowBuilds 锁步**：断言根 `pnpm-workspace.yaml` 的 `allowBuilds` 与
  `packages/dsh-runtime/src/allow-builds.mjs` 的 `ALLOW_BUILDS`/`DENY_BUILDS` 镜像关系。成本低；收益：把 AGENTS 的硬事实从人工同步变成门。

#### 2.3 开放问题

- 标记串与输入摘要（G3）当前并存：标记只证明「构建发生过」，摘要才判「输入没变」，两者语义不同，保留。失败信息带重建命令已是实现约束（G3/G5 共用），新增守卫必须沿用。
- Swift `.app` 装配腿（`macos/scripts/build-swift-app.mjs`）在 `--skip-sidecar` 复用旧装配时没有等价 G5 兜底——是否接线到该脚本需 macos owner 决定（同一 `assertPackArtifactsFresh` 一行调用）。G3 输入集的 vendor 只按 `harness.commit` 计入（不逐文件哈希 2 万文件/190MB），同 semver 范围内第三方小版本漂移不改变 `inputsHash`；发布/打包链靠「全新构建 + 构建顺序」兜底。

### 3. 页面侧性能残项（推迟中）

> 本节只承载页面侧性能修订中**未实现**的残项（侧栏 T2、E2 首屏 markdown 按需化、A5 重订阅修正、B2 style 归属测量、B5 虚拟化 spike、A7 剩余、3.7 切会话放大器、3.8 左栏/M×N/recall watcher、3.9 唤醒/快捷键/主题/vendor-RO 扩面（M2/M3/M5/M6））；
> 既有实现面契约见 `docs/design` 的 05 §3（发布门与投影缓存）、14 §7（观察者对账与页面恢复：隐藏期不采样）、19 §3.5（覆盖边界与诚实性：`factAt` 1s 签名桶、facts/mux 空帧去重）、
> 24 F5（purged 孤儿键收敛）。各项都保留证据与设计以便下次决策，落地前不进入任何提交面。本节条目 ID（E2/A5/B2/B5/A7 与 E1/W2/D4/B1/B6 等）是渲染 P0 批的工作名，只在本节内有效；与各 design 文档的既有编号（design 25 §5 的 E2/E7/E21、[design 14](../design/runtime/14-sleep-background.md) §D4 唤醒恢复、design 25 §8 的 W2 菜单快捷键、design 06 §3.4 的 B6「本地账号成员集」、[remote-browser-acceptance.md](../checklists/acceptance/remote-browser-acceptance.md) §E2 等）无关。
>
> **触发/退出**：触发 = 某项被重新排期且有实机证据；退出 = 该项落地或裁决不做后从本节删除。

#### 3.1 侧栏 T2：更细的上下文拆分与按来源缓存

**证据（代码）**：sidebar 的行状态把 menuOpen/renaming/rowErrors 与全量字段 ctxValue 放在同一条更新通道上， 任何一处的交互都会走到全部 ServerSection 与全部行；搜索通道（client-core 的 search-state.ts）每个按键立即 notify，menus.ts 与 ServerSection.tsx 都订阅它，所以一次键入会重渲染所有壳的全部行；
sessionsOf/orderedWorkspaces/dropEnv 每次渲染按来源重算。

**已知前置**：`ctxValue` 的 useMemo 覆盖全量字段；动作回调已由 `useStableHandlers` 冻结身份（[SidebarRoot.tsx](../../packages/dsh-chamber-client-ui-sidebar/src/client/SidebarRoot.tsx)），因此「动作回调每次渲染重建」不再是当前判据——ctxValue 命中率取决于其余字段与 memo 依赖，是否仍值得拆 context 需先用 render 计数重新取基线。

**设计**：menuOpen/renaming/rowErrors 拆成独立 context（只有需要它们的行与 section 订阅）；
sessionsOf/orderedWorkspaces/dropEnv 按 (server 身份, 相关 prefs 字段) 加一层按来源缓存；搜索通知合并到一次 （微任务或帧级），把「每键通知」降为「每帧至多一次」。

**预期收益**：交互提交从 O(全部 section x 全部行) 降到 O(1) 行加 O(1) section；搜索键入从壳数 x 全行降到一次通知；
派生对象数按来源从每次渲染 N 个降到变化时才新建。结构性倍数，不承诺毫秒。

**风险与验证**：context 拆分会让「同一事实两个座位」的同步面变多（menuOpen 与 renaming 当前共用一个状态源，拆开要保持同一行不会出现半开菜单）；搜索通知合帧后，键入的可见反馈上界从「立即」变成「下一帧」，需要实机确认主观延迟。现有源码文本锁（session-row-state.test.ts 把 7 个侧栏源文件——6 个 tsx + server-section-model.ts——读成文本 正则断言）在拆分时必须同步更新，否则锁会失真。验证 = sidebar 包全部测试 + renderer 接线锁；实机用 Web Inspector 记录「单击 kebab 后的重渲染行数」与「搜索键入一次的通知次数」前后对比。

#### 3.2 E2 首屏 markdown 家族按需化（mainGraph 唯一大池）

**证据（结构实测，数值随构建漂移）**：mainGraph 当前实测值以 `packages/desktop/dist/web/perf-sizes.json` 为准（当前构建已越 warn；具体值以该文件为准，不在此写死）；结构面 = vendor `ui-primitives` 的 markdown 家族静态 import（shiki core/JS engine + boot grammar、katex + katex.min.css、micromark）占静态 `langs/vendor` chunk 的主体，katex + shiki 家族在 map sourcesContent 中占比最高；可移出面比例与 KB 数按本节方法在改动前用同一构建重算，不在此写死（docs/AGENTS 派生数字纪律）。次大 = zod。

**设计**：markdown 高亮/公式渲染改动态 import（首块先纯文本、空闲后升级，或按会话是否已出现代码块/公式预取）；zod 侧改 `zod/mini` 或把非 boot 路径（sidebar-right persistence 等）改惰性 import。shiki/katex 在 vendor 源内，需 vendor patch（第二类准入 = macOS 同机 A/B：首个代码块/公式 TTI + 帧成本）或上游接受；chamber 自有副本（connection/web）的 zod 可先改。

**风险与验证**：首块纯文本回落带来视觉抖动与时序契约变化，首屏 TTI 与块级体验冲突需真机 A/B；动态 import 后的 chunk 预算与预取策略要同批核。验证 = `build:renderer` 前后 perf-sizes（mainGraph/headCss/chunk 数）；macOS Web Inspector 记录首个代码块/公式 TTI、滚动帧时；失败即回退（不改 vendor 静态图）。

#### 3.3 page-channel/sessionFacts 重订阅修正（A5）

**证据（实机计数 + 代码）**：2026-11 取证每来源 sessionFacts 29–31 次重订阅。判据（零新仪表）：`[session-facts] session-facts channel failed (<code>)` 诊断行 + page-channel 证据账本 code 分布——`channel_closed` = socket 级（全体同拍；最可疑 30s 心跳漏 1 拍拆链 / 控制面 1012），`upstream_end` = 订阅级（gateway SSE 背压/实例重启），`instance_unavailable` = link park。

**设计（按性价比）**：① socket 级若为心跳拆链：`WS_PING_MISSES_BEFORE_TEARDOWN` 1→2–3（真死链晚报 30–60s）或隐藏期放宽判定（用 D2 可见性事实）；② 订阅级：查实例重启节奏与 gateway SSE `MAX_SSE_PENDING_FRAMES` 是否被慢 ack 打穿；③ link park 只做归因不改。真机 code 分布确认前不动代码。

**验证**：macOS 真机 30 分钟采集 code 分桶（诊断行 + 证据账本）；修复后同口径重订阅次数、断流恢复时延与通知完整性回归。

#### 3.4 N-ctx style 归属测量（B2 收口前置）

**证据（代码纠正）**：插件 `.module.css` 已是页级一份（构建期 tagId 去重 + 页级 module table），「每壳一份」按代码不成立；theme 样式表的 per-shell 重复随上游 `plain CSS imports` 消失（chamber 补丁已移入 `RETIRED_PATCHES`，design 09 §3.6），每壳重复只剩 ctx.effect 内联样式。实机 575 `<style>` 的归属未证实。

**测量协议（macOS）**：Web Inspector 里按 `style[data-plugin]`/`data-plugin-css` 分组计数并记录每壳归属（同一时刻壳数 N、隐藏壳数），对照 `[data-dsh-icon-sprite]` 数；若仍有按壳重复的包 ⇒ 按方案 B（chamber 侧包补丁，0.5–2 人日/条 + 每 pin 0–0.5）逐包页面单例化；若总量来自非模块注入（shiki/katex/内联），转 §3.2 或其他条目。**不得**用总 style 数当判据。

**验证**：打/不打 W2 两版对比 style/sprite/symbol 计数与隐藏壳切换后的增长。

#### 3.5 B5 聊天行虚拟化（唯一值得 fork 的路线，spike 先行）

**证据**：vendor `ChatFlow` 对全部 entries map 成行；行级 content-visibility 已否决（rail 落点/scrollHeight/跟随/active mark 被估算破坏，`packages/renderer/src/styles.css`）。上游唯一横向手段 = 真行虚拟化（fork ui-chat + ui-conversation）。

**判据（任一红即停）**：rail 跳转、scrollHeight/settledContent、跟随（FOLLOW_THRESHOLD/scrollend settle）、active mark 四几何消费者回归；前置测量（macOS）= 240-turn 合成会话的行数/DOM 节点数/`document.getAnimations()` 数、滚动 10s 帧时/长任务/layout 次数、`[shell-fps]`、四消费者各 10 样本 A/B 基线。成本口径 = 热点 4 包 72–128 人日、深改 107–208、每 pin 8–21；虚拟化单项 60–120（spike 先行）。

**验证**：spike 通过后按四消费者回归 + macOS A/B；不通过即停，不进入 fork 脚手架。

#### 3.6 facts 快照账本化与投影 memo（A7 剩余）

**证据（代码）**：无内容变化的 delta 仍构造成新 snapshot/rows map（`session-facts-source.ts` 的 `applySessionFactsDelta` 返回对象 + `applyItem` 覆盖 `lastEventAt`）；`mergeRuntimeFacts` 每次新 sessions map + 逐行 spread（`derive.ts`）；`sessionProjectionRow` 每来源每发布全量重建成新行对象。

**设计**：① 把 cursor/lastEventAt 从快照对象移入内部账本，下一次真实交付再合成快照（需同批改 4 处游标门：`applyItem`、`publishCompleteSnapshot`、`publishProbe` priorCursor、reset/stop）；② `mergeRuntimeFacts` 按 (runtime, correctionArms, overlay, stale) 四元组身份 memo——前置是 `factsOverlay` 按快照身份 memo（否则 overlay 每次新建、零命中）；③ `sessionProjectionRow` 按 (行对象身份, archived/pinned/pinSetKnown) memo；④ mux 交付摘要的每事件 O(rows) 分配：`snapshotDigest` 对全量行算 `sessionFactsRowSignature`（JSON.stringify），行对象身份稳定时可对签名做按行对象 WeakMap 缓存（须先证 source-mux-facts 复用 row 身份、不原地改行），收益 = 省每事件全表序列化。

**风险与验证**：① 会让 `data-chamber-fact-at` 在内容不变期更旧（渲染字段语义变化，需裁决）；②③ 收益在 A2a/A1' 后约每来源 ≤1 次/秒，需 heap allocation profile 证明占比再落地。验证 = 现有回归集 + 新不变量测试；macOS heap profile / `__dshChamberRenderCounters` 前后对比。

**未闭环测试 / owner 登记**：⑤ A6/A7⑤ 签名缓存的行为测试需把 `reportSignatureOf`/`snapshotSignatureOf` 抽成纯工厂（当前仅源码锁）；⑥ Swift 纯函数缺 XCTest（macOS 测试 target；本机 NOT RUN）：`MainWindowController` 的 `shellVisibilityFacts`/`shellVisibilityScript` 与 `SwiftEdgeHostLegs` 的 keep-awake `desired = keepAwakeRequested && windowVisible` 判据；`pushShellVisibility` 接线（AppDelegate 4 处恢复入口 + 3 处 orderOut 双保险、SwiftEdgeHostLegs focusMainWindow 腿）同样缺 XCTest/源文本锁；⑦ W2 hairline `--dsh-hairline-width` 页面级 refcount（每个 ctx.effect 各自写/还原，A dispose 会删仍在的 B 的值；上游同形态，本补丁未扩大）；⑧ D2 恢复补偿 hook 行为测（当前源码锁；门序已改为先判统一相位门、后记 250ms 去重，仍缺行为测试）；⑨ A1 摘要行 key 与 `start()` 重置回归测试（同内容换 id 必须交付、新订阅寿命首帧必交付）；⑩ 1s 桶两份字面量（`source-mux-facts.ts` 的 `FACT_AT_PUBLISH_BUCKET_MS` 与 `derive.ts` 的 `FACT_AT_SIGNATURE_BUCKET_MS`）统一到单源；⑪ A3 打开态 A/B 必须包含「隐藏壳静默死亡 >~5min + 恢复」场景（mounted 为 sticky 权威位，observer 可能已不存在）。

#### 3.7 交互卡顿：会话切换的 chamber 侧放大器

**证据**：每次会话点击（含点已选中行的 noop）触发 openIntent arm+release 的 ≥2 次全 fleet 派生/发布（publishes 1–3、rowDerivations 26–110）；`retainedBy` 与 `current` 同处投影 cacheKey，变更时逐源重建；`selectView` 每次点会话都调 `ssh.reverify`（源码路径显示收益小，先测再定）。

**设计**：openIntent 只影响 current 的窄派生、arm+release 合并只发终态（会削弱 pending-open 语义，需单独裁决）；`retainedBy` 变化用窄签名跳过逐源重建；`openSession` 路径跳过 `ssh.reverify`；行级成本需 vendor 行虚拟化/markdown 按需化（§3.2/§3.5 同一批）。

**触发**：右栏 docked track 按 design 06 §13 改为瞬时落位后，若仍反馈切 session 慢，或需把 settle 从 ~0.5–1.3s 继续压缩时。

**验收判据（重建后）**：①同源热开不得在冷 boot 期跳过 intent（壳未 settle 必须走完整 intent）；②同源点击 publishes 增量 ≤1、无 profile 级 derive 峰；③若做 `openSession` 跳过 `ssh.reverify`：先证明探针不在点击同步路径上的收益（fire-and-forget IPC），并保证 ready-but-dead 来源恢复时延不高于基线。

仍余：`retainedBy` 窄签名、行级成本（vendor 虚拟化/markdown 按需化）。

**验证**：运行页注入探针同口径 A/B（帧 p95/worst、≥50ms 帧、__dshChamberRenderCounters publishes/derivations）+ 相关包测试；真机生效需重建+重启（单独安排）。

#### 3.8 交互卡顿：同族未修项（左栏 track / 侧栏 M×N / recall watcher）


**证据**：vendor `.frame[data-animating]` 的 300ms `grid-template-columns` 同样作用于左栏 collapse/expand（本仓 D1 只压右栏）；多源侧栏在每个常驻壳各渲一遍全部来源 section（`SidebarRoot.tsx` 常驻 policy 硬上限 12），每 section 挂 document 级 pointer 捕获/click 监听与 search 订阅，`setSearchQuery` 每击键 notify 全部监听者（壳数 M×来源数 N，上限 12×12）；`window-drag/recall.ts` 每壳一份 MutationObserver + document 监听 + 每行 ResizeObserver，行移动过渡期间逐帧全行测量。

**设计**：①左栏 toggle 复用 track 瞬时落位（视觉变化需先裁决/或先 A/B）；②侧栏 document 监听收成页面单例、search notify 按帧合并且只让承载该来源的 active 壳订阅；③recall watcher 页面级单例（首装复用 + dispose 引用计数）。

**触发**：按「左栏折叠卡顿 / 搜索打字卡顿 / 窗口拖动/行移动耗电」的用户反馈排序，右栏/切 session 主项收敛后再排期。

**验证**：运行页 A/B（左栏 toggle、搜索每键、窗口 resize 与行移动）+ 无行为回归；先登记再排期。

#### 3.9 交互/长运行：扩面的残余（M2/M3/M5/M6，未排期）

**证据（运行页实测）**：①**M2** 唤醒/online 扇出：N=5 壳 = 5 个来源（local+4 ssh），resume → 5 个 mux WS、online → 4 次 `ssh.reverify` 是 **per-source 必要成本**，不是冗余（无可合并对象）（设计读法见 [design 14 §D4](../design/runtime/14-sleep-background.md)）；可优化项只有「一次唤醒同时重连」的突发（隐藏壳延迟到下次激活/错峰），代价是隐藏源推送陈旧窗口。②**M3** 每键 20 次 → 105 次 `querySelectorAll(modalSelector)`（≈5/键 = 每壳 1 次，N=5；200 键 1005 次、单键 1.45–1.78ms）；机制 = vendor `shortcuts/dom.ts` 的 `changedModals` 在**任意** mutation 记录时清空 modal 缓存（应只对 modal 相关记录失效），live DOM churn 下每键每壳重查；修点属 vendor-patch 第二类准入（2026-11-29 裁决准入，不设同机 A/B 前置要求），且需先做 stack 归因区分 DOM/native 两条安装路径。③**M5** 同主题跨源切换实测≈0（3–5 次 getComputedStyle/切换、≈0ms），异主题整页 restyle 是换调色板固有成本；本机 5 源全 light/zh-CN，数百条 token 定义量级未测。④**M6** 右栏 docked 窗口已由 [design 06 §13](../design/client/06-sidebar-enhancements.md) 消除；剩余左栏 track 与 vendor RO 链见 §3.8①，不在本仓修。⑤**跨源隐藏壳 reveal/catch-up**：运行页注入实测跨源切换 worst 333–519ms、≥50ms 帧 10–13、阻塞 ~1.7s、settle ~6s（注入代理口径，未随仓归档）；当前无修复，触发=跨源切换用户反馈/右栏主项收敛后 A/B。⑥**D1 真机生效验证**：docked track 瞬时落位需重建 renderer + 重启 app 后验证；判据 = 开/关帧 p95/worst、≥50ms 帧、track 值/视觉；触发 = 合并后首轮真机验收。

**设计**：M2 若做 = 页面定向派发（事件携带 targetSourceId）+ painted 变更补连，先注入 A/B 判收益再改；M3 = 5 条候选与 2026-11-30 的 6 组 vendor 编辑组已按维护者裁决随发布出货，准入面与 A/B 口径以 [design 09 §3.6](../design/client/09-client-plugin-runtime-loading.md) 与条目 reason 为准（不手抄 id）；其中 `ui-shortcuts/dom.ts` 的修点为收窄 `changedModals` 的失效条件（先 stack 归因）；V1（ui-shortcuts 页级门，design 09 §3.6 第五类）已撤回、未进 `VENDOR_PATCHES`：painted 壳在 reboot/失败期会全页零适配器，重开条件 = 先修该窗口（壳未 settle 时回落上游安装）再按第五类登记；M5 = 需 light↔dark 或 zh↔en 来源 fixture，同值短路收益≈0，不排期；M6 = 只登记，vendor RO 链不在本仓修。

**触发**：按用户反馈排序（唤醒后卡顿 / 打字延迟 / 跨源主题切换 / 左栏折叠），先有运行页 A/B 数字再动代码。

**验证**：同口径注入代理 A/B（协议未归档）+ 包单测；M2 判据 = resume WS 数 = active 壳数、隐藏源在下次激活前无额外重连；M3 判据 = quiet 且非 modal mutation 时 qSA/键 = 0、modal 打开/关闭回归绿；M5/M6 先测量后定。
**相邻小项（已定位、先登记不修）**：① browser `controllers` Map 以 sessionId 为键、仅 ctx dispose 清（[index.ts](../../packages/dsh-chamber-client-ui-browser/src/client/index.ts)）；② `RowHoverCard` 打开时 window scroll 每次 place（[RowHoverCard.tsx](../../packages/dsh-chamber-client-ui-sidebar/src/client/RowHoverCard.tsx)）；③ 设置页服务器下拉打开时 window scroll 同步 GBCR+setState（[SettingsShell.tsx](../../packages/dsh-chamber-client-ui-settings-bridge/src/client/SettingsShell.tsx)）——均低频/有早退/量级小，随隐藏壳门控或真实帧证据再处理。


### 4. 多实例常驻的后续研究（未排期）

> 本条目的触发条件独立于 v1.1 落地；v1.1 只落 keep-all + 硬上限 + 压力阀（design 05 §4.1），
> 下列工作不提前做；触发条件见下表（本仓不另设进度记录）。

| # | 工作 | 触发条件 | 说明 / 验收方向 |
|---|---|---|---|
| 1 | 侧边栏单实例化 / 隐藏壳监听门控 | 来源 ≥8，或实测 p95（切源/首帧/流式）劣化 | N 壳共享一个 renderer：隐藏壳的 React 更新与监听仍跑。先有帧时/输入延迟度量面，再评估「仅屏上壳订阅/暂停隐藏壳监听」；不得改变「会话保活」契约。**2026-11 取证**：page-channel 9 subs / 8 upstreams、4 个 sessionFacts 与已挂载壳并存（`use-session-facts-lifecycle.ts` 的 spec 未按 `mountedSources` 门控）⇒ 触发条件已满足；注意 gateway facts teardown 会触发 S2 换代语义（假完成风险），需先定设计。**A3 实验面 = 默认关闭的调试开关** `__DSH_CHAMBER_A3_SKIP_MOUNTED_FACTS__`（只认显式 true；mounted 边沿走 teardown ⇒ S2 换代风险，只许 A/B），A/B 判据 = page-channel 订阅数/WebContent CPU/通知四项对拍，未通过不开默认 |
| 2 | 进程 / 视图隔离（`WebContentsView` / 独立 WKWebView） | 来源 >8，或「一个壳的长任务卡住整页」真机复现 | design 05 §9 的重评触发；开做前先取整页卡顿证据（rAF/帧时/长任务），不以猜测开做 |
| 3 | 每壳内存研究 | 面板/实测定标显示 N=5 稳态内存不可接受，或需要按壳归因的统计 | 单 renderer 下无每壳字节读数；方向 = Electron `app.getAppMetrics()`（仅 Electron）与 DOM/节点计数代理，**不伪造**每壳字节；Swift 腿只有整机内存 |
| 4 | upstream freeze（vendor pin 升级冻结） | 常驻改造（D1–D4）未收口前冻结；出现上游安全修复/阻断则解冻单次并回归 | 避免 pin 升级把 vendor 隐藏壳行为/补丁面与常驻改造改动混进同一回归窗口；收口后按既有升级 checklist 恢复 |
### 5. 右栏浏览器 v3 落地债（未排期）

> 契约 = [design 28](../design/client/28-remote-browser.md) / [ADR-0004](../design/decisions/0004-swift-guest-per-tab.md)；验收 = [remote-browser-acceptance.md](../checklists/acceptance/remote-browser-acceptance.md) §E2。此处只记未排期的计划与触发条件，不记状态。表内 `#` 是条目 id（删除后不复用；引用写 `#N`，不按行序）。

|#|工作|触发 / 范围|退出|
|---|---|---|---|
|0|通用 alias→逻辑 URL 反查（**降级已裁决**）：只保持同一 forward alias origin 内的逻辑地址；不做 record 表通用反查、无未知 alias 显式提示（地址栏/历史会原样显示离开 origin 的 alias URL）|W-26 真机；产品要求地址栏永不暴露 alias 时|反查纯函数 + 状态表达式落地，W-26 该半段有可执行判据并 PASS|
|1|统一 overlay 遮挡信号：当前 = 9 点 DOM 命中 + overlay 候选 selector（`OVERLAY_SELECTOR`，候选列表 100ms 缓存）+ 显式 `setOccluded` seam，浮层来源未统一接线|design 28 §4.1 / W-19 真机遮挡负例|一条统一信号驱动 guest 隐藏（9 点启发式仅兜底），W-19 以截图 region diff 转 PASS|
|2|verifySource 专用通道：当前借 `dsh-chamber:forward-list`（诊断面）返回 `ok:true` 做 source 指纹证明（失败/异常 = 拒绝并写审计日志）；替代 = Swift↔sidecar 专用 prove 通道（**不动 E1 manifest 的通道表**前提下评估复用/内部通道）|E1 通道表冻结期；`forward.list` 语义变化前|浏览器信任面不再耦合 forward 诊断面；`forward.list` 语义变化不静默破 browser|
|3|forward 类型两处镜像去重：`packages/dsh-chamber-wire/src/forward.ts` 与 client 侧 `shared/forward-bridge.ts` 的 ForwardRecord/错误码表重复；合并需 `package.json` workspace 依赖（当前 client 包零依赖契约）|下次 workspace 依赖调整同批|单一类型源，镜像测试删除|
|4|`browser.state` 的 `visible/occluded` 死可选字段清理：Swift 的 state push 不发这两个字段（遮挡走几何检测 + `setOccluded` seam），renderer 类型与服务侧保留可选仅为向前兼容|下次 state 载荷变更同批|字段从类型/解析删除或由 Swift 真实生产；删除前确认向前兼容臂不依赖|
|5|`runOpenPanel` 的安全开启：当前 = guest delegate 显式 `completionHandler(nil)` 拒绝（design 28 §8-13）；开启前置 = 用户手势证据 + **只回本 guest 的临时授权**（不回执本机路径、不落日志）|产品要求 guest 内可上传文件时；与 W-27 真机判据同批|安全开启路径落地 + W-27 判据从「显式拒绝」改写为「手势授权后仅本 guest 可用」并真机 PASS；未开启前保持拒绝|
|6|content rule 残面扩展：正则子集无法做地址归一，未枚举的混合进制/任意前导零逐段写法、其它 IPv6 展开写法与带 userinfo 的子资源 URL 仍可能绕过（S-59）|真机 W-17/W-25 出现绕过，或产品要求更强的资源级门|残面收敛为有证据的已知限制或资源级 seam 扩展；S-59 退役条件成立|
|7|browser 面 invoke 的 renderer 侧 deadline：`browser` 命名空间由 Swift 本地 `BrowserIPCRouter` 分派、不经 A 桥 45s deadline；renderer 未设独立超时（等待期只由 push 投影失败条兜底）|真机出现永久 loading，或内容规则编译/来源证明等待明显时|renderer 侧截止与失败投影有可执行判据|

### 6. 唤醒信号的读取面（design 19 §3.5 边界③④⑤⑨ 的收敛面）

> 契约与边界判据见 [design 19](../design/client/19-notifications.md) §3.5 / §3.2.10；此处只记未实施的计划与待裁问题。

- 现成事实：P2a/P2b 每个完成边沿已发一次 `session/follow` 并读同一份 records（只抽 turn/end）；记录里 `user/message.source.kind=subagent-settled` 即「唤醒即将发生」，纳入分类**零额外 RPC**。
- 待裁：是否把该来源纳入收尾判定以关闭边界③④⑤⑨；两个约束 = `FOLLOW_MAX_MESSAGES=8` 窗口（溢出即取不到，需调大或加 turnWindow）与「何时判定收尾」的语义面变更（并需回归「两条都是真完成」的极窄竞态，见 design 19 §3.2.9 #4）。挂载壳（P1）侧没有 follow 读，可用不激活的一次性 `session/follow`（每边沿一次 RPC）。
- 在此之前不加计数/时间/定时器启发。

### 7. 本代 pin 基线后续（未排期）

- **`ui-responsive` 双图行为测试**：现有覆盖 = covered/factory/register 的源文本锁 + `AUDITED_FIRST_SCREEN_FACES` + provider 表；缺「本代 pin 图与删除该行的降级图下 `ctx.get('uiResponsive')` 均非空」的运行期用例（需要能构造真 cordis ctx 的测试载体）。
- **forge trailing 座席与 PR 面验收**：`bundle-row-disables` 保留 forge-github/forge-gitlab 两条 id-targeted disable（有记录差异，退役触发写在源文件注释）；采纳侧栏 `sidebar.session.row.trailing` 一族并完成真机 PR/MR 验收后删除。
- **office 原生预览卡片说明（Swift）**：插件页把 office frame-forwarding bundle 列为可开，但 Swift 壳无纹理接收面；需要在卡片上给出「Swift 不可用」的说明（当前只有台账 disposition，无 UI 文案）。
- **Linux glibc 引擎的 CI 覆盖**：`build-sidecar` 已按 Kit 新代映射 `libreoffice-kit-linux-<arch>-glibc`，但该断言只在 `test:macos` 腿（darwin）覆盖；Linux 装配腿冻结，复活时把引擎名正例纳入 Linux CI。
