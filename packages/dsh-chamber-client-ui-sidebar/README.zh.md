# @dsh-chamber/dsh-chamber-client-ui-sidebar

[English](./README.md) | 中文

chamber 自研侧边栏插件（设计 05 §2）：拷贝官方 ui-sidebar 外壳结构，把
`sidebar.workspaces` 浏览区替换为 chamber 的**多来源 session/workspace 列表**。
插件注册进 layout 的 `sidebar` 槽，**替换官方 ui-sidebar 注册**（官方包在
`vendor/harness-packages` 保持原样，永不进启动图）。

## alpha.2 扩展孔位（品牌 + 来源级面板）

外壳声明并渲染 alpha.2 官方 `ui-sidebar` 新增的三个孔位，使上游/第三方的注册
永不悬空：

- `sidebar.brand.mark` / `sidebar.brand.name`——左上品牌行；chamber 字标保持
  mark 回退，name 孔位无占用时不渲染内容（rail 同样渲染 mark 孔位）。
- `sidebar.panellist`（list）——**来源级**主面板入口。`src/client/panel-source.ts`
  把**本** ctx 的槽位台账镜像为 `{id, order, label}` 元数据（label thunk 读取时
  解析、仅在变化时通知）。**宽态**在每个来源自己的 server 头内渲染紧凑入口
  （`PanelHeaderEntry`：20px 动作盒，与视图选项同一 hover 揭示簇、排在其左侧——
  折叠来源头仍在，入口不随浏览区收起），**rail 态**保留上游全局面板字形行
  （`PanelRow`）。每个已挂载壳把自己的快照发布到页面级 `panel-axis` 单例
  （client-core），所以**非活动**来源的头（本仓自建列表把全部来源渲染在同一份
  侧栏里）也显示该来源自己的入口（每个 server 头按来源订阅：与本来源无关的发布不触发
  重渲染，侧栏行 memo 不被破坏）：已挂载来源用真实 `{id, order, label}`；只有
  尚未挂载且**已连接**时，才回落一条 chamber 自有的时钟快捷键（对应 pin 默认组合
  的 `schedules` 面板，文案转录上游 `schedule.manager.panel`）。owning 来源保留
  真身槽位渲染（`PanelHeaderEntry`：`renderSlot` 字形、选中态、
  `ctx.layout.selectPanel`）；外来源入口是 `ForeignPanelHeaderEntry`（同 20px
  盒与 tooltip、字形经 `src/client/remote-panel-axis.tsx` 的已知面板回落表、无选中
  态），点击发 `chamberBridge.requestActivateSource` + 一次性
  `requestPanelSelect` 意图，由目标来源自己的壳在它自己的
  `ctx.layout.selectPanel` 上执行（跨 boot 时先挂起，15s TTL 自点击起算，原始时刻
  跨壳换代保留）。header 自身不可激活的来源（托管停机/瞬态）不提供任何外来源入口——
  点击的第一步就是那次激活。未知面板 id 在外来源头不渲染——pin 升级带来新 panellist
  注册者时必须补回落字形表并在变更里上报（design 05 §2 / design 06 §4.7）。投影由
  `test/plugin-kernel/panel-source.test.ts` 钉死，位置由
  `panel-entry-placement.test.ts` 钉死，跨来源轴由 `foreign-panel-axis.test.ts`
  钉死。

## 结构

- 来源分组 → workspace 组 → session 行。所有来源（local + 每个注册的远程
  实例）在**同一张平列表**里仅按来源分组呈现：来源组头（标签 + 连接状态
  徽标，当前来源高亮）→ workspace 组 → session 行。远程来源按来源 id 派生
  稳定 accent 色（hue 哈希）；本地来源用默认色。rail 渲染来源色点
  （每个来源一个命名的可操作按钮，见「交互」）。
- 不属任何 workspace 的游离会话落在来源末位合成的一个**未分组**桶（仅
  session 行，无 workspace 操作）；blank 行只在它们**既是该来源当前会话、
  又真的被投影**期间进入列表（以 "New Session" 呈现）——该来源还有指向
  **别的**会话的在途 open 时投影门整体不投影 `current`
  （`projectableCurrent`，05 §2.2.1），运行时 boot 期间自选的 blank 会话
  因此不入列表。空白行在当前会话改变时移出列表，沿用上游的行位移动效
  （06 §2.2）。导航列表排除 subagent 来源的子会话
  （`packages/dsh-chamber-client-core/src/derive.ts`）。
- 已连接来源的聚合拉取失败时，以错误文本代替 workspace 列表呈现——绝不
  冒充"无工作区"；未连接来源只显示分组头 + 状态提示；全部来源断开时显示
  空态提示。**一处有意例外**：owning（活动）来源断开时，它的 `sidebar.panellist`
  入口仍留在头部动作簇里——真身存在与否只取决于注册者是否注册，与连接态无关
  （design 06 §4.7）。非活动来源的已发布入口同守「注册即在」（页面级键只在它的壳
  挂载期间存在）；未挂载来源的默认组合回落时钟带 connected 门（断开时无可切换
  目标）。
- 会话行带**运行指示点**（wire `sessions.list.running`），完成未读用**chamber
  品牌蓝点**（`.stateCompleted`，6px 实心）——与固定待办条带同一枚标记，**不取**
  官方 `StateDot` 的 `done` 绿：该色与来源头连接状态绿点同 token
  （`--dsw-alias-state-success-primary`），"会话完成未读"与"服务器已连接"会同色
  （2026-09 用户裁决，06 §4.3）；不渲染
  相对时间单元格（06 §4.3——`relativeTimeBucket` 仅保留为共享工具）。owning 来源的
  **行首座席（标题之前）**渲染官方 active-Schedule occupant（ui-schedule 的 catalog 版
  SessionScheduleMark）；chamber 不保留回落标记——现行 pin 的宿主不把 `schedule`
  投进会话投影（事实在 Host 任务目录）。外来源会话行与
  搜索结果行因此都不带定时任务标记。状态点优先级与当前会话高亮（全局单选）见下方
  "第三轮（设计 06）"。
- 工作区组通过组头的折叠按钮收展。折叠状态持久化于
  localStorage 视图偏好（`dsh-chamber.sidebar.v1`）。组头 folder 字形同样
  自带状态——展开=开启文件夹 / 折叠=闭合文件夹（上游 `ui-workspace`
  ProjectRowItem 状态机制 parity；展开态沿用 primitives 的 1px 描边
  `IconFolderOpenOutlineRegular`；design 08 §3.2）。
- 来源组同样可**折叠**（2026-09，设计 06 §2.4）：每个来源分组头左侧槽位为
  **MONITOR 电脑字形**（自绘 `client/icons.tsx` `IconMonitorOutline16`——
  primitives 无服务器字形，原 folder 字形与 workspace 文件夹图标重合易
  误解：folder = workspace、monitor = server 用户反馈）、hover 换
  折叠 chevron——点击收拢该来源的**浏览区**
  （搜索胶囊、来源级 git 告警与列表一并隐藏；owning 来源的面板入口在头部
  动作簇内、不随之折叠——design 06 §4.7），**不动各 workspace 自身的
  对话折叠态**（`sourceFolded` 独立于 `folded`），展开后各 workspace 及其
  会话原样恢复。**用户反馈**：来源头身份圆点已移除（身份由折叠
  字形 accent + 激活左内边线 + rail 点承担；连接状态点/转圈保留右端）。
- 每个 workspace 组头图标（文件夹，或派生 worktree 的 git-branch 字形）带
  各自的**确定性 accent 色**（`packages/dsh-chamber-client-core/src/derive.ts` 的 `workspaceAccentStyle`）：
  `(来源 id, 家族种子)` 哈希的黄金角色相散布 + 每 workspace 明度抖动
  （56/61/66%）的**柔和色板**（饱和度 34%，worktree 21%；用户
  反馈由原 62%/45% + 44–54% 明度柔化，来源 accent 同步为
  `hsl(hue 34% 61%)`）；无用户自定义、无持久化、与选中态无关（当前会话行
  保留其官方选中 tint）。worktree 与所属仓库的**主检出共享家族色相**（种子 =
  `repoKey`；`mainWorkspaceId` 仅为无 repoKey 时的回退——主检出未注册或
  改名都不影响家族色）并降饱和；未分组桶无 accent（默认墨色）。

## 交互

- 点击会话行 → `chamberBridge.requestOpenSession(sourceId, sessionId)`；
  App 层切到该来源的 shell 并打开会话。
- 行操作（v1 最小集，走该来源自己的 unary wire 客户端
  `packages/dsh-chamber-client-core/src/instance-api.ts`）**收在行菜单与行内按钮**：会话 = 行菜单的置顶/重命名/分叉/归档
  + 行内悬停的归档钮与置顶钮（design 06 §7）；
  真实 workspace = 行内 new-chat 字形新建会话钮（worktree 行也有）+ kebab 里的重命名/归档所有会话/
  删除（仅非 worktree 行——派生 worktree 刻意无 kebab，OpenChamber parity）。
  派生 worktree 的 workspace 一旦成为孤儿（注册路径已消失），在常驻的「已消失」徽标旁多一个
  常驻垃圾篓钮——worktree 行没有 kebab，工作树记录被 prune 后 Git occupant 也不再渲染，
  它是该行唯一的显式删除入口；两个入口打开**同一个**只注销注册的删除确认
  （design 06 §7/§11、design 08 §3.4）。
  会话行的悬停簇 = kebab + **独立归档钮与独立置顶钮**（上游 `ArchiveSessionRowButton` /
  `PinSessionRowButton`，design 06 §7）；
  归档行随三态筛选进出本投影（design 06 §3.4），上游该钮的 unarchive 半支在本仓**是活的**（行/菜单入口翻转为「恢复」、搜索命中行以行后文本动作恢复）。两处归档入口都走官方**两段式**：安静会话立即归档、
  无确认（归档只隐藏该行、从不触及会话日志——上游把安静归档排除在确认家族之外的同一理由）；
  宿主因该会话仍有活跃工作而拒绝（`workspace/session-active`）时才弹「停止并归档」确认，
  确认后带 `stopActivity` 重发，停止由宿主 provider 完成（design 24 §5）。
  失败内联呈现，绝不静默。每个成功操作后触发
  `chamberBridge.requestRefresh(sourceId)`——App 层立即重拉该来源快照。
- **归档所有会话**要求该来源已连接、已挂载，宿主支持 `workspace/archiveAllSessions`
  并允许此操作。确认时显示的会话数包含被筛选隐藏的会话。侧栏在提交时复核成员和权限，
  通过该来源的 `uiWorkspace` 发送一条命令。若有任务运行，整组保持原状，任务继续运行。
- 工作区删除由**应用内 `Modal`** 确认，绝不用原生 OS 确认框（后者骑不上
  alias token）：上游 chrome——标题与说明句取上游字典键
  `delete.workspace`/`delete.desc`（孤儿态用自己那句陈述文案
  `delete.descOrphan`）、outline 取消 +
  outline 破坏性动作、wire 调用在途时一条 `role="status"` 的 `delete.pending` 行，
  以及**删除失败**时对话框**内**一条 `role="alert"` 行——该行未关闭前对话框不关
  （按行的内联错误行照旧保留，但被删行已卸载后它无处可显，上游同样在对话框里报失败）。
  打开时焦点落进对话框、
  关闭时回到开启者；来源消失或断开即撤销已武装的确认——**除非**对话框里正显示一条已报告
  的失败：那条 `role="alert"` 此时是仅存的解释，故随对话框保留到用户自行关闭。
  任何时刻最多只有**一层**
  chamber Modal，而这条保证是加在**开启点**上的**对称闸门**、不是关于遮罩的说法：官方
  Modal 没有焦点陷阱，nav 在每一层遮罩之后仍可 Tab 到（含始终渲染的孤儿徽标与它旁边的
  常驻清理钮、来源头控件）——因此所有开启点（工作区删除、会话重命名、单条和整工作区归档确认、归档管理器、添加工作区浏览器）在其余任
  一层已打开时都被拒绝，与用户先够到哪一个无关。两层 Modal 会各自注册 document 级
  Escape 监听、一次 Escape 关掉两层——这正是归档管理器自己拒绝第二层的理由。什么也没
  失去：每一层都可关闭（取消 / X / 遮罩 / Escape），被拒的控件在另一层消失的那一刻立即可用。
- 行操作的可访问名带上它作用的**那一行**
  （`action.newSession.aria` / `action.menu.workspace` / `action.menu.session` / `action.archive.aria` / `action.orphanedCleanup.aria`，
  上游的 `{name}` 参数化形式）：一排只报「更多操作」的控件对 AT 等于没说。
  无标题会话在行内与可访问名里解析到同一个 `list.unnamed` 占位。
- 行窗口是**双向披露**：还有隐藏行时条带给 `sessions.expand {n}`（上游文案），
  展开后**同一个**控件给 `sessions.collapse` 并上报 `aria-expanded`——隐藏计数
  取自与展开无关的窗口，故收起入口不会被自己的那次展开吃掉。
- 工作区行支持单击或 Enter/Space 收展，会话行用同样的操作打开，双击会话标题打开上游改名对话框。
  右键、Shift+F10、菜单键及省略号均打开行所属来源的上下文菜单。视图选项沿用紧凑菜单。
  来源头内建控件（视图选项/添加工作区/搜索/归档管理器）改骑官方 `Tooltip`（不再借用原生
  `title`）；每个 `sidebar.panellist` 入口（owning 来源的真身 / 已挂载外来源的已发布
  条目 / 未挂载来源的默认回落时钟）各加一枚紧凑动作、沿用同形 Tooltip，
  添加工作区用官方 project-add 字形；触发钮
  打开三轴视图选项菜单（portal + `align="end"`、`viewOptions.label`）。浏览树带上可访问名
  `section.sessions`，与搜索结果树一致。
- 新建工作区时，每个已连接来源打开同一个应用内目录浏览对话框
  （`directory.browser.dialog`，设计 05 §4），按该来源的 unary client 驱动
  （`host.listDirectory`/`host.createDirectory`）；确认路径后走**该实例**的
  `workspace.create`——路径须为该实例宿主上已存在的目录（远程路径即远端
  服务器路径）。
- 点击非当前来源的分组头 → 切换活动 N-ctx 视图到该来源 shell（不打开
  会话，`chamberBridge.requestActivateSource`）；归档后会话在 **default 筛选**下立即从列表
  消失（show 保留灰显原槽位；`archivedFilter` 过滤在 `packages/dsh-chamber-client-core/src/derive.ts` derive 层）。
- 折叠 rail 为每个来源渲染一个**命名的可操作按钮**（官方 `Tooltip` +
  `aria-label`、当前来源 `aria-current`、**非当前**且不可激活的来源
  `aria-disabled`——当前来源同样不是激活目标，但它用 `aria-current` 标记；名称取
  来源头自己的拒绝理由），取代此前只有 `title` 的惰性色点——因此 rail 上也能
  切换来源；彩色点与活动 accent 环一字未改（含几何）。

## 打开意图闸门、工作区回声与会话回声（design 05 §2.2.1）

本包驱动页面级打开意图槽（模块本体在 client-core）（`packages/dsh-chamber-client-core/src/open-intent.ts`——与 `pending-click.ts` 同款
vite shared 单例纪律，因为目标实例自己的 ctx 也要读它）及其供 App 层消费的纯
规则，工作区回声账本规则（`packages/dsh-chamber-client-core/src/workspace-echo.ts`，含位置锚点）、
pre-create 位置意图账本（`packages/dsh-chamber-client-core/src/workspace-placement.ts`——让新 worktree 行从它出现的
第一帧就按在锚点后）与
**唯一**上报点（`packages/dsh-chamber-client-core/src/workspace-mutations.ts`——应用内任何工作区变更都经它：
侧栏对话框与 Git worktree 插件的 create/adopt/recovery 同路），以及 pre-delete 删除意图账本（位置意图的对偶：`packages/dsh-chamber-client-core/src/workspace-removal.ts`，由同一出口在 delete 线前发布、未提交即撤回；投影按上一投影的真实尾部摘掉观察到下沉的 pending 段，让被删行就地卸载），以及会话回声账本
（`packages/dsh-chamber-client-core/src/session-echo.ts`）与它自己的唯一出口（`packages/dsh-chamber-client-core/src/session-mutations.ts`）。
由此有三个用户可见面：

- **意图闸门**：某来源有在途 open 时，只有它的当前会话**就是**请求的那个
  会话才投影 `current`（`projectableCurrent`）——冷 boot 期间运行时自选的
  blank「新建会话」行因此不会抢在请求的会话之前闪出；幂等重开保持高亮。
  目标视图侧，boot 遮罩在干净 settle 之后继续持有的唯一情形是壳体**尚未**
  显示请求的会话（`shouldHoldViewVeil`）——已经显示它的视图（幂等重开、或
  boot 期早开臂 `client/early-open.ts` 已抢先）永不被遮，失败的壳也永不持有。
- **回声工作区行**：从本侧栏新建的工作区立刻出现在列表里，不等任何挂载基线
  带来它：该行带真实宿主 id（**不带 `synthetic`**，故工作区级动作照常可用）、
  与同路径合成组相遇时原位替换后者，并在该来源 push 列出它后交由权威行接管
  （05 §2.2.1）。Git 创建 worktree 的那次事实带位置锚点（`afterWorkspaceId` = 其主
  checkout），行因此落在主 checkout 之后而不是列表尾部。**挂载来源**上锚点单独来晚一步：
  宿主 create 无条件 PREPEND，带该行的 push 在 create 回答之前就到——出口因此在
  **wire 之前**先发一条**位置意图**（`reportWorkspacePlacement`，按请求路径键控、随回声升级
  为宿主 id），投影从第一帧就把该行按在锚点后（05 §2.2.1）。它的 git flag 由出口的
  `beforePublish` 在**事实之前**写好，行因此生来就是 worktree 形态，不会先渲染成
  普通 workspace 再翻转；adopt 另带分支名标题提示，行生来就是最终标签。
  同一通道还承载撤销/改名两半：`workspace.delete` 成功后
  `reportWorkspaceRemoved`（没有它，未挂载来源上的 create → delete 会留下一个
  带真 id 的幽灵行直到 TTL 到期）、`workspace.rename` 成功后
  `reportWorkspaceRenamed` 带新标题（回声行标题是路径 basename，否则改名前
  看起来完全没生效）——两者都由 App 施加到同一个账本。
- **回声会话行**：workspace 行的「+」与会话行的 fork / archive 动词经**该来源
  自己的 unary client** 建改会话，新行因此只能靠宿主 `api-session/added` 的
  **异步**广播进投影——该来源的壳未挂载时（基线收割后的稳态：推送过的工作区行仍是
  真实行、「+」仍可点）根本收不到广播。紧跟在 open 之后的那次挂载 push 会用一份
  **可能还不含该 id** 的 summaries store 整份替换聚合，30s unary 兜底的 merge 又保留
  被冻结的推送工作区成员位，于是新 id 最多只能作为未归属散落行出现——而官方临时
  blank 行不允许这样渲染。因此成功创建同时发布一条单向事实
  （`packages/dsh-chamber-client-core/src/session-mutations.ts`：侧栏「+」/fork/archive 与 Git 插件的会话创建），
  App 把**宿主 id** 记入渲染端账本并把它并入所属工作区（`withSessionEcho`：只按宿主
  `workspaceId`/`sessionIds` 归属；path 仅用于展示、blank 复用资格与 checkout 去重，不作归属回退），随后请求该来源的官方 session-list 刷新
  （仅挂载壳有这条 seam），并在权威成员位命名该 id 时立刻退休（挂载 push，或未挂载
  来源的兜底拉取）——**例外 = 带 checkout 放置意图（`workingDirectory`）的条目**：它要等
  该会话行自身投影出 `workingDirectory` 才退休（`enter` 是第二次 unary，承载成员位的
  push 必然先带源 cwd 到达，按成员位退休会把已渲染在 checkout 的行抬回源行，
  design 08 §4.2）。意图存活期间投影只给**缺**该字段的已列出行补上意图（宿主既有值
  永远优先），`enter` 失败侧由 `reportSessionPlacementFailed` 立刻作废。**blank 语义刻意不被覆盖**——暂存行仍只在它是该来源 current 时
  渲染；窗口内"创建后立刻归档"由同一出口的撤下事实上报。成员位插在该工作区**头部**，
  与宿主 `attachSession` 的顺序一致（`[sessionId, ...rest]`），行不会先渲染在尾部、
  收敛时再跳上去。这条撤下事实同时记一条本地**归档墓碑**：壳未挂载的来源会继续列出
  那条已归档的行（unary 兜底根本没有归档 wire，mounted merge 又冻结上次推送的集合），
  墓碑因此按 id 过滤它，直到**权威**归档集命名该 id（挂载 push）；租约由每一份仍在列
  它的降级列表续期，归档管理器仍只读权威集。

## 数据纪律

- 外壳只订阅 chamberBridge 投影；renderer App 层持有并发布它（状态走
  推送：/health 由页面级通道（`/api/page-channel`，design 26）的 health 订阅驱动、隧道相位 onStatusChanged、注册表
  onInstancesChanged + 30s 轮询兜底；已挂载 ctx 的 runtime/snapshot producer
  事件级推送聚合，30s unary 仅兜底无完整 producer 的来源，动作后的
  requestRefresh 仍即时）。
  控制面不持有任何会话事实。
- 每个已挂载 ctx 都用 `(sourceId, sourceFingerprint)` 注册 runtime/snapshot
  producer。fingerprint 是桌面主进程投影的 opaque、非秘密来源代 proof
  （本地为 `local`，远程 proof 只存在主进程内存），renderer 不自行推导。
  注册表删除或传输身份编辑经 `retiredIds` 到达后，App 在异步 dispose shell 前
  同步调用 `chamberBridge.retireInstanceProducers(sourceId)`，同时撤销两类 token
  与缓存投影；旧 ctx 的迟到 report/clear 即使发生在 replacement producer 注册前，
  也不能污染同 id 新代。

## 第三轮（设计 06）

- **每来源会话搜索**（wide 专属）：来源分组头展开胶囊输入框；输入经
  250ms 防抖 + 30s 调用方超时后走该来源的 unary `sessions.search`（查询
  变更替换在途 job；Escape / 清除按钮 / 空 query 的 outside-click 收起
  胶囊——非空 query 按官方语义不因 blur 丢弃）——query 非空时结果行
  （标题 + snippet）替换该来源的 workspace 列表。点击结果会请求页面级
  reveal、清 query 并打开会话；painted 的 owning 壳展开目标的 source/
  workspace/checkout/tree 祖先，把目标行滚入视野（仅键盘/AT 激活时聚焦），
  然后 ack。点击时目标已消失则只 open、不请求 reveal；消费侧目标暂不在投影中
  时等权威基线（120s 上界）。开始新查询或打开失败会取消尚未完成的定位。
  点击收起后按当前会话和实时注意力恢复窗口。
- 添加工作区后，在同一来源打开该工作区的既有空会话或新建会话。原草稿保留在原会话中。
- **来源内拖拽排序**：会话行（真实 workspace 与未分组桶）与真实 workspace
  分组头经 HTML5 DnD 在各自来源内重排（跨来源 drop 在代码层阻断）。真实
  workspace 经 wire（`insertSessionBefore`/`insertBefore`）提交，渲染期以
  瞬态乐观序覆盖、下轮拉取自愈；未分组序持久化于视图偏好。原生拖拽在
  列表上下 48px 带内自动滚动。会话和工作区拖拽沿用上游收尾行为，以最后有效
  落点提交排序。会话被复制目标消费时跳过排序。仅当前可见来源的行携带供输入框或
  右栏使用的会话 ID。拖动期间切换来源或实例指纹发生变化时，取消本次放置。
- **来源组拖拽排序（2026-09，设计 06 §2.4）**：来源分组头为拖柄，落点在
  section 边界即重排来源组。**纯显示偏好**：新序持久化到共享 `serverOrder`
  视图偏好（跨 ctx 实时联动；无 wire、不动 App 层 N-ctx/注册表——导航按
  id 键控）；锚点数学为带单测的 `nextServerOrder` 纯函数，渲染序经
  `orderServersForDisplay` 应用（存储序优先、未知 id 跳过、未列出 id 按
  投影序尾随——新来源出现在列表底部直到被拖走）。
- **视图偏好持久化（06 §3）**：折叠状态与未分组序存于单键
  localStorage（`dsh-chamber.sidebar.v1`，`packages/dsh-chamber-client-core/src/view-prefs.ts`）之上的
  **共享实时存储**——vite shared chunk 下所有 ctx 的侧边栏共享同一内存
  实例（`getViewPrefs`/`subscribeViewPrefs`/`updateViewPrefs`），写透
  localStorage + 通知全部订阅者，任一来源的折叠/未分组序变更实时反映到
  所有来源（无每 ctx 陈旧副本、无写回复活）；写入只裁本会话内见过且已
  消失的来源键（`seenSources` 为会话内内存簿记，绝不从存储恢复——启动
  窗口不会抹掉远程偏好）。
- **运行时事实状态指示**（待交互 = 可辨识图标徽标——问号 `?`/清单/警示
  三角，优先级高于实时子 agent 运行环、已完成圆点与轮询运行脉冲）走
  运行时事实通道：pending 映射取自官方 ui-session pending-interactions
  注册表（与官方 ui-workspace 树经 `useSessionPendingInteraction` 消费的
  同一权威源）；每个来源自己的 ctx 把 `sessions.list` 投影（含 vendor
  血缘索引的每父会话运行中子 agent 计数）经
  `chamberBridge.registerInstanceRuntimeProducer(sourceId, sourceFingerprint)` 返回的
  generation-safe producer 上报，App 层合并进
  `server.runtime`，本外壳为所有来源渲染状态指示，不再订阅任何 store。
  当前会话高亮为**全局单选**：仅拥有可见 ctx 的来源（正在查看的视图）
  渲染高亮，全局只有一个会话被选中标记。

## 保留的官方外壳几何

- logo 行（wide/rail）、New Session（走本 ctx 的运行时动作——恒为当前来源）、
  wide/rail 折叠状态机（滑动 + 类驱动的交叉淡化；无入场动画，见 design 06 §7）、跟随指针的滚动条
  纪律、foot（`sidebar.footer.action` + `sidebar.settings`）。
- macOS Swift 顶部带（`.topStrip`）：隐藏标题栏下红绿灯浮在列顶，故该带预留这一条并
  把面板开关停在带内（上游 ui-sidebar 同形：52px 带、负 margin 抵消 root 内距，
  logo 行上提 12px 钻回带下沿；开关中心与折叠态 `shell.leading` 座同高，收展
  不跳位）。非 macOS 上开关仍停在 logo 行右端。带与 logo 行带上游的
  `data-window-drag` 标记（窗口 chrome 行）：macOS Swift 壳把标记行上的按下转成原生窗口拖拽
  （`ShellWindowDrag.swift`，design 25 §5.5），行内控件一律不拖。（Windows Electron 使用
  自有标题栏拖拽面 `data-windows-titlebar` / AppFrame，不读这批标记。）
- 框架的 `shell.leading` 窗口 chrome 座（`SidebarLeadingControls.tsx`）：macOS 下
  收起的侧边栏整列隐藏，框架在红绿灯旁挂载该座，占用者把「展开侧边栏」与
  New Session 放回那里，两者各自展示页面快捷键目录（`ctx.shortcuts.catalog`）
  的有效键帽与 `aria-keyshortcuts`（未注册时缺席）。复用侧栏的 inject 面与
  `sidebar` 命名空间（不写 id/order/priority——与官方 ui-sidebar 同形）；
  控件带宽保持框架计价的 28 + 8 + 28 几何。
- 官方的 `session.search` / `workspace.add` 由每实例的 winner
  `sidebar.workspaces` inject face 观察，经页面级请求总线发布；只有 painted
  壳处理请求（120ms 合并）。每个 bridge 暴露 ready；非 owning 来源头与 vendor
  face 缺失/读失败时这两个键帽与 `aria-keyshortcuts` 不展示，按钮本身仍可用。
- i18n 命名空间 `sidebar`（zh 键源；见 `src/client/locales.ts`）。

## 共享 gateway-runtime 面（design 21 §5.2）

- gateway dsh-runtime 纯核心（status parse/fetch、动作门、错误分类、重启就绪
  轮询 `pollGatewayReady`：1s/120s、有意不可取消）现驻 client-core：
 `packages/dsh-chamber-client-core/src/gateway-runtime.ts` +
 `gateway-runtime-poll.ts`，经
  `@dsh-chamber/dsh-chamber-client-core` 的 `.`
 面到达（免构建；vite 消费者打真实源码）。
- 消费包（settings-bridge/connections/git/layout/renderer）经 node_modules
 workspace 链接 + client-core package exports 对**真实 client-core 源码**
  做 typecheck；无手写 ambient 镜像，消费方直接
  编译这一份源码后漂移在构造上不可能。
- settings-bridge 的 `remoteRuntimeStatusView` 视图映射与其 SettingsBridgeKey
  耦合留在 settings-bridge；本面不 import settings-bridge。
