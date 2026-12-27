# 06 · 侧边栏增强（搜索 / 拖拽排序 / 视图持久化 / 运行时事实通道）

> 本设计定义 chamber 自研侧边栏的搜索、来源内拖拽排序、视图偏好持久化与运行时事实通道（完成/待交互状态点、跨来源当前会话高亮、运行中子 agent 计数、会话待办区）；未完成门禁见 [`gui-acceptance-checklist`](../../checklists/acceptance/gui-acceptance-checklist.md) 与 [`TODO.md`](../../progress/TODO.md)。本文档 + [05](../control-plane/05-connection-manager.md) 为实现契约。
> **约束**：不发明协议（只用 wire 既有方法）、不做跨来源移动（拖拽按来源在代码层阻断）、运行时事实只经通道投影（控制面/App 不持有会话权威）。
> fork 会话（侧边栏会话行 kebab 行内 fork + 官方 conversation turn-tail `forkAt`）的契约在 05 §2.2/§9；视图选项三轴（分组 / 排序 / 归档筛选，含 per-source flat 单列表）见 §3.4。

## 1. 会话搜索（每来源）

### 1.1 Wire 契约（零新增）

- `sessions.search { query }` → `{ items: SessionSearchItem[], hasMore }`；`SessionSearchItem = { sessionId, snippet }`（≤240 码点）；query 需 trim、非空、≤500 字符、无 `\0`（schema 校验）；结果 ≤20 条（`SESSION_SEARCH_RESULT_LIMIT`，经 `dsh-client-connection/client` api.ts 再导出）；`hasMore` 提示用户缩小范围；AbortSignal 必传（30s 超时合并）。
- 标题/workspace 标签**不上 wire**——由客户端从该来源聚合快照解析（投影已带 per-session title；workspace 标题或未分组标签兜底）。
- **本地元数据匹配**：本地腿对投影**可见集**做标题/所属 workspace 标题**子串匹配**（大小写不敏感；subagent 行不进投影，blank 行由 `deriveLocalSearchMatches` 显式跳过，故都不可能命中；archived 行按 `archivedFilter` 三态进出投影，故 show/only 下归档命中可现，见 §3.4），命中按 recency 排序（纯函数 `deriveLocalSearchMatches`）；远程腿 = wire `sessions.search` 内容命中，**按投影可见集过滤**（对齐官方 deriveSearchResults）。合并（`mergeSearchResults`）：本地优先（recency 序）→ 远程未覆盖行按后端序追加，跨腿/腿内去重；同会话双命中补远程 snippet（本地行 snippet 为空）。
- 生成的 unary client 已含 `client.sessions.search({query}, signal)`（dsh-host-apiproxy fetch/client.ts），无需发明 wire。

### 1.2 UI 设计

- **位置**：每来源分组头内搜索图标按钮（`sourceHeader` 内、状态徽标旁），点击在头下展开新行（胶囊 input + 清除按钮），wide 态专属（rail 不做）。
- **状态（共享控制器）**：每来源搜索状态与防抖 job 整体移入 `packages/dsh-chamber-client-core/src/search-state.ts` 共享单例（vite shared chunk，所有 ctx 同一实例）——`expandSearch`/`collapseSearch`/`setSearchQuery`/`clearSearch`/`getSearchStates`/`subscribeSearch`；页面快捷键的焦点请求用 `focusRequest` + `focusRequestAcknowledged` 一次性消费（`acknowledgeSearchFocus`），hidden 快照或胶囊重挂不会重放；组件只镜像渲染 + 持 DOM ref（outside-click 包含判定与 focus）。视图切换后搜索仍存活（可见侧边栏换 shell，共享状态不换）；job 单一所有者，杜绝 N shell 对同一查询重复发起/互相中止（单来源击键不打扰其他来源在途搜索，30s 超时与「被替换」区分）。
- **流程**：输入 → sanitize（去 `\0`、500 UTF-16 截断、trim）→ 空则回 idle；非空建 `AbortController` → 250ms 防抖 → `searchSessions(client, query, signal)` → 未中止则提交 ready/error。Escape 清空并收起；outside-click 仅在 query 为空时收起（官方语义）。断连来源的搜索状态被裁剪（重连从干净收起态开始）。
- **结果渲染**：query 非空时该来源的 `workspaceList` 整体替换为结果列表（来源头与状态保留；折叠入口隐藏）。行 = 标题（聚合解析：官方链 `durable title → cwd 目录名 → 会话 id`，**永不为空**，见 05 §2.1）+ 所属 workspace 标签（本地命中行）+ snippet 行（远程内容命中携带，同会话双命中时补入）。**点击顺序 = `requestSearchReveal` → `clearSearch` → `chamberBridge.requestOpenSession`**：reveal 是独立于 `SourceSearchState` 的页面级 map（`search-reveal.ts`，collapse 不删它），只在导航已放进屏上来源且 `server.id === chamberInstanceId` 时消费；导航展开 source/workspace/worktree 或 checkout family main/tree 祖先，把目标下标并入单调窗口水位（不受 200 行窗口/50 自动上限约束），目标行 `scrollIntoView({ block: 'nearest' })`，仅键盘/AT 激活（`event.detail === 0`）再把焦点交给行（`tabIndex=-1`，会话行 Tab 可达另项），最后 ack。目标在投影中缺失时不立即 ack（`aggregateReady` 可能是 unary 兜底；120s 定时器兜底），点击侧在目标已从投影消失时只 open、不 request reveal，保留搜索与 inline 错误；打开失败清 reveal、不恢复 query；归档命中只提示。状态行：loading → `search.pending`；error → `search.unavailable` 横幅（**本地命中仍显示**——内容搜索失败不吞本地元数据命中；文案为「仅显示名称匹配」）；空 → `search.noMatches`；`hasMore` → `search.hasMore`（n=20 取常量）。**结果树可访问名**：`role="tree"` + `search.results.aria`（浏览树同批补名，§7 a11y）；命中行不渲染 chamber 自有 schedule 标记（活动 schedule 标记只在 owning 行首座席由上游 occupant 渲染，§4.3）。
- **取舍**：聚合拉取失败（`aggregateError`）的来源隐藏搜索入口（标题无法解析，与"错误行替换列表"一致）；已挂载来源标题随 store 事件即时更新；仅未挂载或 reconnect baseline 不完整的来源可能在 30s 兜底窗口内暂显兜底名。
- **正文入口**：宿主缺少 `sessionQuery` 或明确返回索引 `openAt: never` 时，胶囊显示当前来源仅支持名称匹配。该来源后续输入在 30 秒内复用这一观察，期限届满后由该来源的下一次新输入触发正文查询。收起重开、断连和来源换代清除观察。宿主的其余失败显示暂不可用，下一条查询照常派发。来源换代撤销旧查询，迟到的结果或错误随该请求丢弃。

### 1.3 代码落点

- 代码落点：`packages/dsh-chamber-client-core/src/instance-api.ts`（`searchSessions` 包装，信号透传）、`SidebarRoot.tsx` + `sidebar-chamber.module.css` + `locales.ts`（`search.*` zh/en）、各包 `src/vendor-modules.d.ts`（ambient 镜像补新导出）。

## 2. 拖拽排序（来源内）

### 2.1 Wire 契约

- `workspace.insertSessionBefore { workspaceId, sessionId, beforeSessionId? }` → 完整新 `WorkspaceView`；**省略 anchor = 追加到末尾**（null 非法，须 omit key）；校验成员资格（`workspace-move-invalid`/`workspace/not-found`）；位置未变/自身为 anchor → 无写入。写入后该来源的 `workspace/follow` 快照即新序。
- `workspace.insertBefore { workspaceId, beforeWorkspaceId? }` → 完整显示序 `workspaceIds[]`；省略 anchor = 追加末尾。生成的 unary client 均已含两方法。

### 2.2 交互（镜像官方 HTML5 DnD）

- **可拖**：真实 workspace 组内会话行、未分组桶内会话行、真实 workspace 分组头。**不可拖**：未分组桶（无 wire 身份）、blank 占位行与归档行（上游 `Rows.tsx` 的 `!row.blank && !row.archived` 门）、跨来源（代码层阻断：`active = drag.sourceId === group.sourceId && drag.accountKey === group.key`）。
- **拖拽归属**。屏上 `SidebarRoot` 持有一个 HTML5 DnD 手势。侧栏生成唯一拖拽 ID，写入本次私有的 `DataTransfer` 类型。`dragover` 按类型接收，`drop` 再核对 ID 与本次接收的目标。行半区用 `rowHalf` 选择 marker。
- **拖入输入框**。仅当前可见壳中同一来源、同一实例指纹的已连接会话行携带 `application/x-dsh-session` 与纯文本 ID，允许复制或移动。上游 `ui-reference` 在可编辑且可见的其他会话输入框上显示放置区，放下后插入引用。右栏沿用同一载荷。其他来源的行只携带排序标记。[session-drop.ts](../../../packages/dsh-chamber-client-ui-sidebar/src/client/session-drop.ts) 在放下前复核可见来源与实例指纹，中途切源或替换实例会阻止本次放置。**Rejected alternatives**。向所有行写入裸 ID 会在不同来源存在同名会话时插入错误引用。仅在开始拖动时校验会漏掉悬浮层存续期间的来源切换。
- **落点与提交**。列表内以实际 `drop` 行计算落点。页面冒泡末端接收列表外未被消费的拖放，会话、workspace 和 checkout 按最后一条有效 marker 提交。右栏 `copy` 由右栏处理，外部文件由附件入口处理。只有侧栏已接收对应的 `dragover` 和匹配的 `drop` 才消费一次排序资格。macOS WKWebView 成功移动时也可能在 `drop` 中报告 `dropEffect === 'none'`，因此以本次已接收的目标和载荷判断归属。提交仍校验当前来源、目标行、置顶分区、放置和家族约束，再用 `anchor = half==='before' ? over.id : nextId`（undefined = 末尾）计算排序。位置未变时跳过写入。宿主排序走乐观覆盖与 wire，成功后刷新，失败走行内 `rowErrors`。
- **顺序确认**。回传顺序与本地覆盖一致时直接撤销覆盖。顺序不同时用集合检查成员，仅在成员不变且仍需等待确认时保留覆盖。逐行扫描整个顺序表会让大工作区的一次确认占用主线程过久。
- **手势收尾**。接受或拒绝本次 `drop` 后释放拖拽资格、预览和监听。别的目标消费 `drop` 时，捕获阶段记录释放，派发结束后清理同一个 ID。源节点的 `dragend`、原拖柄离开列表、来源失效、壳离屏、侧栏收起、页面隐藏或真实鼠标输入恢复时也可结束该 ID。点击、键盘激活与排序生命周期独立。拖起会话时清除本次标题按压留下的双击匹配。
- **拖拽边缘自动滚动**。只滚动发起拖拽的列表。指针进入上下 48px 边缘带时按 rAF 连续写 `scrollTop`，线性速度为 0–1px/ms，单帧步长最多 50ms。600ms 无 `dragover`、离开列表或手势结束后停滚。非滚动列表直接略过此路径。
- **拖柄排除按钮**。按压起于 workspace 或来源头内的按钮时取消排序手势，按钮照常处理点击。
- **被否方案**。跨控件共用的点击抑制依赖 `dragend` 释放，漏发时会持续阻塞导航和键盘。由 `dragend` 或定时清理先后顺序决定是否提交，会让同一个 `drop` 的结果依赖引擎派发时序。
- **未分组桶**：仅本地序（wire 无对应方法），提交后写入视图持久化模块（§3）的 `ungroupedOrder[sourceId]`。
- **workspace 拖拽**：`insertBefore` + `requestRefresh`，同样 no-op 守卫与 inline 失败；列表首界渲染 drop 指示线。
- **边界**。折叠组里没有会话落点。轮询刷新后以原拖柄、来源代际和成员 ID 校验当前手势。排序使用鼠标拖拽。
- **会话排序模式（对齐官方）**：每来源排序偏好 manual（默认）| updated（§3.1 `orderBy`，来源头 hover 操作簇排序按钮打开**显式菜单**——官方 ViewOptionsMenu 模式，勾选标记当前模式）。**updated = 手动序 + 活动置顶（本仓 `nextUpdatedOrder` 的账号语义；本 pin 的上游 updated 是纯 recency 重排 + 账号序，差异见 B1，不存在上游同名函数）**：
  - 每个 account（真实 workspace 与未分组桶各一，键 `${sourceId}/${workspaceId}`）持有持久化活动序（`updatedOrder`）与上次观测时间戳簿记（`sessionUpdatedAtByAccount`），由侧边栏推导 effect 一起写回（diff 守卫，跨 shell 收敛）；
  - 首次观测 / 切回 updated（菜单动作清簿记 = 官方 switchedToUpdated）：整列一次 recency 排序；此后只把**自上次观测以来 updatedAt 增长的会话**置顶（互相 recency 排序），其余保持手动序——置顶会话被钉住（persisted account 序）直到更新的活动或手动拖拽取代；
  - updated 模式下会话拖拽只写 account 序（共享 view-prefs 持久化，不提交 wire、不 requestRefresh——官方「updated 排序时拖拽不落 wire」）；未分组桶 updated 同样走 account 路径（manual 的 `ungroupedOrder` 不受污染）。**有意的偏差**：切回 manual 时 updated 模式下的拖拽位置**不保留**（manual 渲染 = override ?? wire，account 序被忽略，重进 updated 整列 recency 重排）；官方两种模式都渲染 account 序、拖拽跨模式保留，chamber 坚持 manual 的 wire 权威（[01](../01-overview.md) §5），故 updated 是**活动视图**而非持久手动排布层。另：上游 `ui-workspace` 的 `stores.ts` 账号语义是 `setSessionOrder` 在拖拽时把 `orderBy` 切回 `manual`，本仓拖拽只写 mode 自身账号并留在 updated（登记偏差 B5）。本仓 `reconciledSessionOrder` 对应上游 `reconcileManualOrder`（`ui-workspace` 的 `tree.ts`）的成员对账语义，非上游同名函数。
  - 投影签名（`serversProjectionSignature`）**纳入会话 updatedAt**——时间戳变化会重发布投影，推导 effect 才能及时置顶（排序由 account 推导驱动，该字段不可从签名排除）。
- **工作区折叠与会话打开**。单击工作区行、点击折叠钮，或将焦点放在工作区行后按 Enter/Space，都切换展开状态。行内按钮单独执行各自的动作。会话行单击或 Enter/Space 立即打开。
- **双击重命名**。工作区仍可双击表头进入行内编辑。会话在标题上的原生双击与菜单的「重命名」共用上游 `SessionRenameDialog`，保存前核对行所属来源的实例指纹。首按在外来源标题上时，按来源与会话身份保留 350ms，供换壳后命中同一标题的第二按完成改名。弹窗若先于换壳打开，切到所选来源时保留输入。外部点击或窗口失焦取消尚未完成的双击匹配。
  **被否方案**。直接把行目标交给屏上壳的会话上下文会误用该壳的来源，两个实例可以存在同名会话 ID。
  **行内形态**：workspace 重命名编辑框**嵌入表头行本身**——标题、失效路径徽标、Git 动作与其他悬停操作原位替换为输入框 + 保存/取消，行首折叠钮与图标槽保留（行身份与位置不变，**不**在表头下方追加输入行；编辑期行高放宽（输入框为官方行内 14/20 + `padding: 0 2px`，21px 盒：编辑期表头只长 ≈1px）、折叠字形 hover 切换抑制、悬停卡片禁用）；因此**折叠态 workspace 的 kebab 重命名同样可见**（编辑框随表头渲染，不依赖展开），rename/delete/拖拽失败的 inline 错误行也不受折叠门控。
  **停冒泡控件的 pending 清理纪律**：**任何 stopPropagation 控件必须自己 clearPendingClick**（折叠/新建/kebab（含归档动词）+ 来源头排序/添加工作区/搜索）——React 的 stopPropagation 同时停掉原生事件，document 级监听看不到这些点击，残留的 pending 会让窗口内下一次同会话点击误入重命名。**空白"新建会话"行不参与双击重命名**（同款 `blank` 门控）。
  **离开空白会话**。沿用上游 `ui-workspace` 的可见性规则。空白会话在失去当前身份的那次投影中移出列表，浏览树按普通行移除交给 `AnimatedRows`。退出副本只用于淡出，双击重命名以标题上的首按和同一会话身份为准。 [行可见性](../../../packages/dsh-chamber-client-core/src/workspace-projection.ts)
  **侧栏滚动位置**。暖切复用同一个滚动容器。浏览器支持保留状态的 DOM 移动时沿用当前偏移。普通重挂、列表恢复和 rail 展开以最近一次滚动事件的偏移恢复。页面只记录偏移，新的滚动节点挂载时就接过该值。来源切换的放置先于搜索结果行的定位，显式搜索定位可以覆盖该偏移。 [滚动位置](../../../packages/dsh-chamber-client-ui-sidebar/src/client/navigation-host.tsx) · [导航放置](../../../packages/dsh-chamber-client-ui-sidebar/src/client/navigation-placement.ts)

### 2.3 代码落点

- [`sidebar-drag.ts`](../../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-drag.ts) 持有拖拽与原生监听，`sidebar-root-drag.ts` 接投影和排序写入。侧栏渲染按 `reconciledSessionOrder`（§3 纯函数）对未分组会话排序。
- `sidebar-chamber.module.css`：marker/指示线类。
- `packages/dsh-chamber-client-core/src/derive.ts`：纯函数 `reconciledSessionOrder(stored, wireIds)`（stored 序优先、未知 id 按 wire 序追加——官方 `reconciledSessionOrder`/`orderedUngrouped` 移植），`test/session-rows/derive.test.ts` 补用例。

### 2.4 来源级收拢 + 来源显示序

- **来源级收拢（server 折叠）**：来源头左侧折叠开关（与 workspace 头同款槽位：常态 **MONITOR 电脑字形**（folder = workspace、monitor = server；workspace 组头同槽的 folder 字形自带折叠状态——展开=开启 / 折叠=闭合，[08](../plugins/08-git-worktree-plugin.md) §3.2），行 hover/focus 换入折叠 chevron，16px 槽位无位移），点击收拢该来源**整个 workspace 列表**（搜索胶囊、来源级 git 告警与 workspace 列表一并隐藏；搜索状态本身不动，展开后原查询恢复）。**刻意独立于每 workspace 的 `folded`**——收拢服务器**不折叠 workspace 内的对话**，展开后各 workspace 及其会话原样恢复。
- **来源拖拽排序（显示序偏好）**。来源头为拖柄，可在来源 section 上落放。section 边界渲染 `dropBefore` 或 `dropAfter`。拖出来源 section 后清除 marker，列表外释放和 ESC 均取消。有效的 `drop` 通过 `nextServerOrder` 算锚点，位置不变时跳过写入，结果写入 §3 共享存储的 `serverOrder`。`orderServersForDisplay` 按此偏好排列侧栏与 rail，未列出的来源保留投影序并置于末尾。来源从注册表删除后由写入裁剪旧 ID。

### 2.5 页面共享导航与来源插槽

- 页面直接订阅最新的导航投影和视图偏好，持有一棵包含来源头、工作区、会话行、待办区和 rail 来源入口的导航树。来源壳发布布局位置、交互与插槽绑定。暖切把同一个导航容器放进已揭示来源的侧栏，宽态以来源 ID、指纹和原行身份复用行。徽标、新建会话及其装饰、页脚和设置由各壳渲染。 [页面挂载](../../../packages/dsh-chamber-client-ui-sidebar/src/client/navigation-host.tsx) · [来源侧栏](../../../packages/dsh-chamber-client-ui-sidebar/src/client/SidebarRoot.tsx)
- 目标布局位置缺席时，页面把同一棵导航暂存于文档外并暂停其效果。最近的布局宽态、滚动偏移和手动展开状态随树保留，目标位置就绪后接回。暂存只使用仍在注册的来源包装器，全部包装器退役时释放导航树。 [导航放置](../../../packages/dsh-chamber-client-ui-sidebar/src/client/navigation-placement.ts)
- 来源壳提供的导航包装器使用该来源的 renderer host、根标准座席与 scope。会话行插件和工作区 Git 通过各自的上游插槽登记重绑。面板图标和扩展菜单按来源壳代际挂载，跨来源面板选择交给所属来源。会话和工作区的菜单沿屏上来源的菜单服务打开，动作按行的来源 ID 和指纹解析。三点按钮和可聚焦的行随导航复用，每个菜单只清理触发元素上自己写入的 `aria-controls` 标识。独立侧栏环境缺少包装器时沿用内联导航。 [来源绑定与菜单关联](../../../packages/renderer/scripts/vendor-navigation-patches.mjs) · [面板入口](../../../packages/dsh-chamber-client-ui-sidebar/src/client/ServerSectionHeader.tsx)
- Renderer 的 view store 经 [`painted-source.ts`](../../../packages/dsh-chamber-client-core/src/painted-source.ts) 发布唯一的屏上来源事实。壳 id 或页面事实未知时视为可见。[`usePaintedExternalStore`](../../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-painted.ts) 在隐藏期保留最后一次可见快照并解除订阅，在 reveal 的同一次 render 读取实时快照，随后恢复订阅。
- 各壳的拖放、对话框和排序写回读取可见性门控下的投影与偏好。共享导航的列表在同次揭示读取页面快照。页面只渲染一份会话选择、搜索、面板轴、待办与 reading seat 的导航订阅。Git 布局版本在隐藏期读 `-1`。跨来源新建空白会话的行高动画见 §7。
- 搜索状态按来源通知。分组订阅自身的快照，排序菜单只比较其来源的胶囊是否展开。仅在可见侧栏有空搜索胶囊时处理外部点击。跨壳双击的 document 点击守卫与行位移的指针跟踪各在页面上注册一次。指针移动只解除已经门控的分组。
- 滚动条的指针跟踪只绑定可见侧栏。停靠态在布局后的尺寸通知或合并的帧回调中更新几何，抽屉随指针移动每帧最多更新一次。

#### Rejected alternatives（导航共享）

沿用目标来源的冻结快照会在揭示时短暂缩短列表，触发旧行卸载和浏览器滚动钳位。切换时重建列表或单个菜单触发元素会丢失原节点上的焦点与属性。逐座席跨 React 根传送会为每个挂载点注册事件监听，切换成本会随插槽数量增长。跨来源直接共用插件 ctx 会把同名注册和状态混在一起。

### 2.6 侧栏投影与会话行订阅

侧栏从同一份 `chamberBridge` 已发布快照读取来源结构与会话状态。来源结构包含工作区、会话成员、来源头、正式 current 与 stale，按引用复用。工作区顺序和置顶分区按结构与视图偏好缓存。状态更新可扩大会话窗口时，分组才订阅超出默认窗口的注意力候选。搜索结果和待办区读取完整投影，并沿用屏上订阅门。 [来源和行订阅](../../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-projection-store.ts) · [工作区顺序](../../../packages/dsh-chamber-client-ui-sidebar/src/client/server-section-order.ts) · [行窗口注意力](../../../packages/dsh-chamber-client-ui-sidebar/src/client/server-section-attention.ts)

列表行消费自身的标量元数据，在可见时按来源和会话 id 订阅运行时单元格。订阅比较完成、失败、待交互、子代理、目标呈现门和事实时间。来源指纹约束快照读取与动作执行，行菜单和拖放在使用时读取当代来源。临时选中只唤醒前后目标行及正式 current 行。后者在任意临时选中开始或结束时交接高亮，正式 current 也驱动深处会话的窗口。行上下文包含操作和行控件需要的状态，工作区排序偏好更新由来源结构消费。 [会话行](../../../packages/dsh-chamber-client-ui-sidebar/src/client/ServerSectionRows.tsx) · [导航订阅](../../../packages/dsh-chamber-client-core/src/open-intent.ts) · [行上下文](../../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-context.ts)

「最近更新」排序只处理上次发布后工作区列表、归档成员或实例指纹有变化的来源。切换普通会话只改变当前行，已有排序可以沿用。切换到空白会话可能改变工作区成员，仍按新的列表推导。共享偏好快照更换时，所有启用该排序的来源重新对账。可见壳在提交后复核可见来源，每轮只读取一次待写顺序，每个来源复用一份会话索引和归档集合。 [排序写回](../../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-root-projection.ts)

[工作区投影](../../../packages/dsh-chamber-client-core/src/workspace-projection.ts)在一次来源快照内为普通行和 Git 检出行共用会话索引。归档集合已知时，按有效目录和会话 ID 记录可复用空白会话在原始列表中的位置。每个真实工作区只检查自己的成员，选择原始列表里最先出现的候选。临时目录分组和归档集合未知的来源都不提供可复用的会话 ID。

[发布签名](../../../packages/dsh-chamber-client-core/src/projection-signature.ts)统一定义快照、运行时报告和侧栏投影的去重字段。单来源缓存与完整列表使用同一份字段选择，缓存只决定复用哪些来源。

#### Rejected alternatives（会话行更新）

按工作区逐一搜索原始列表会反复读取同一批会话。仅按目录存一个候选则会把同目录其他工作区的会话拿来复用。按成员顺序取首个候选还会让拖拽排序改变新建按钮的行为。

若每个壳各记一份排序输入，切回旧壳时可能跳过另一壳刚排入防抖窗口的变化。因此同一页面只记录最近一次处理的来源，列表从 A 变为 B 再回到 A 时仍复核待写值。

以整份来源为行属性，仍会把一个完成状态传给该来源的全部会话行。为每行增加整来源的深比较仍需逐行做比较。全列视口虚拟化还要求拖放、搜索揭示、键盘焦点和滚动锚点都支持尚未挂载的行。按行订阅直接缩小状态更新的范围，列表保留现有的展开窗口。

## 3. 视图偏好持久化

### 3.1 存储形状

- 单键 `dsh-chamber.sidebar.v1`（整页共享 localStorage；所有实例 ctx 共读共写）：

存储形状（单源 = `packages/dsh-chamber-client-core/src/view-prefs.ts`）：`folded` / `ungroupedOrder` / `orderBy` / `groupBy?` / `archivedFilter?` / `flatOrder?` / `checkoutOrder?` / `updatedOrder` / `sessionUpdatedAtByAccount` / `sidebarWidth` / `sourceFolded?` / `serverOrder?`，单键 `dsh-chamber.sidebar.v1`（整页共享 localStorage）。
键语义：可选字段旧数据缺省即默认（v 保持 1 不重播种）；updated 排序的 account 序与簿记键同 `folded`；checkoutOrder 键 = `__checkout__:<sourceId>/<canonicalMainPath>`（仅本机 localStorage，不写宿主、不跨实例同步）；sidebarWidth 由 ui-layout vendor patch 播种/回写。

- **sourceFolded / serverOrder**：来源级收拢 + 来源显示序（§2.4）。可选字段，旧数据无字段即全展开 / 投影序，v 保持 1 不重播种；裁剪同 orderBy（本会话见过、现已消失的来源才裁）。
- **updatedOrder / sessionUpdatedAtByAccount**：updated 排序的活动序 account 与簿记（§2「会话排序模式」）。键与 folded 同为 `${sourceId}/${workspaceId}`（未分组桶 workspaceId 即 `UNGROUPED_WORKSPACE_ID`），剪裁同 folded；manual 模式不读；v 保持 1，旧数据无字段即从未进入 updated。
- **checkoutOrder（本地子序）**：派生 checkout 行的**族内**拖动序，键 = `__checkout__:<sourceId>/<canonicalMainPath>`（`<sourceId>` = 来源 id，主 checkout 的 canonical path），值 = canonical checkout path 数组；未知名渲染侧跳过、新行按派生序追加（与 `ungroupedOrder` 同款 reconcile）。**只在本机 localStorage 持久化**，不写宿主、不跨实例同步；裁剪随来源/主路径消失；回滚清理 `__checkout__` 前缀键与 `checkoutOrder` 本身。checkout 行不写 `folded`（折叠跟随主行，08 §3.3）。
- **sidebarWidth（ui-layout vendor patch）**：`packages/dsh-chamber-client-ui-layout` 只 re-export vendor 组合入口，chamber 差异经 `vendor-patches.mjs` 的 `dsh-client-ui-layout/src/client/index.ts` 条目重放（接入共享布局偏好、文档主题和按来源显示对话的策略），侧栏宽度经本 store 播种/回写——`init` 从 `getViewPrefs().sidebarWidth` 播种（钳位 vendor `[SIDEBAR_MIN, SIDEBAR_MAX]` 拖拽范围 [264,420]，从未拖过回退 `SIDEBAR_DEFAULT`），每次拖拽 `setSidebar` 经 `updateViewPrefs` 写回同键 `dsh-chamber.sidebar.v1`，所有 live boot 的 store 订阅并即时采纳；替换官方 ui-layout 注册（见 05 §6）。**宽度尾写**：拖拽期仍是 150ms 防抖尾写（拖动热路径不落盘），但窗口 `pagehide`/`beforeunload` 会立即 flush 待写宽度并取消定时器（同一笔尾写恰好一次）——否则关窗会丢掉最后一次拖拽。**Rejected alternatives**：把防抖缩到 0（拖动期每帧写盘，写放大回到热路径）；只在 `beforeunload` 里同步写（WKWebView 的 unload 路径不保证执行，`pagehide` 才是可靠面）。
- **布局占用**。上游布局插件把本 ctx 的 `sidebar` 注册数是否大于零作为可订阅的 `sidebarOccupied` 交给上游 `AppFrame`，空座释放侧栏占宽。点击分隔线但未移动指针时，沿用上游帧的行为，保留原有宽度。右栏宽度由每个壳单独持有。**Rejected alternatives**。沿用上游两栏宽度的全局存储键会让不同来源互相覆盖右栏偏好，也无法同步已经挂载的多个左栏。
- **shell.leading 席位**：官方 AppFrame 在 `darwin && sidebarCollapsed` 时把窗口 chrome 的 `shell.leading` 单席作为唯一的可见重开入口（折叠列宽=0 且 `.sidebarCol{overflow:hidden}` 会裁掉 rail 内控件）。chamber sidebar fork 注册 `SidebarLeadingControls`（展开 + 新建，28px / `--dsw-radius-sm`；宽度与 `--dsh-frame-leading-clearance` 计价锁步），layout fork 在 SlotMap 声明该 root-scoped 单席。窗口侧的红绿灯行、材质与全屏让位（leading 160→84、`.leadingSeat` 12px）见 [25](../desktop/25-macos-swift-native-shell.md) §5.6。
- **darwin 透明与窗口 vibrancy**：侧栏列 `.root` 在 darwin 下透明（规则体与上游 ui-sidebar 逐字同形：`.root` transparent + `.newSession` 白色洗染 + `.brand` cursor: default），让窗口材质从侧栏列透出；中列保持不透明 `--dsw-alias-bg-base`（同上游）。整条透明链（ui-web `html/body`、AppFrame `.frame`/`.sidebarCol`、本侧栏 `.root`、renderer 的 `.app`/`.instance-view`）统一按 `data-window-vibrancy` 门控——Swift 的 darwin 窗口带材质，标记由 `bridge-shim.js` 在 documentStart 落（Electron preload 不发布该标记，`upstream-seats.test.ts` S-55 锁）；无材质的 darwin 窗口形态不落标记，跟着透明会把它压到窗口底色上。窗口侧材质/灯位见 design 25 §5.6。
- **orderBy / groupBy / archivedFilter**：视图选项三轴，全部 per-source（详见 §3.4）；orderBy 两态 `'manual' | 'updated'`，默认 `manual`；v 保持 1 兼容旧数据（无此键即全 manual，不重播种），sanitize 丢弃非法值。**默认 `manual`**（保持既有 wire 序呈现）与官方默认 `updated` 不同——有意取舍：多来源列表下 wire 序即用户/宿主排好的序；该默认不因官方活动提升（updated 排序）而改变：updated = 手动序 + 活动置顶（§2），wire 序仍是默认第一。
- `packages/dsh-chamber-client-core/src/view-prefs.ts`：`loadViewPrefs()`/`saveViewPrefs(prefs)`，JSON 解析/写入 try/catch 兜底（非致命）、版本号不匹配即弃用重播种（官方 persist 引擎纪律）；纯函数，可单测。
- **共享实时存储（跨 ctx 实时联动）**：读写函数之上加 `getViewPrefs()`/`subscribeViewPrefs()`/`updateViewPrefs()`——模块级单例缓存（vite shared chunk，所有 ctx 同一实例）+ 写透 localStorage + 通知全部订阅者。折叠/未分组序在**任一来源**变更即实时反映到**所有来源**，无每 ctx 陈旧副本，也无「B 写回覆盖 A 新状态」的复活问题。
- 裁剪规则（写入时）：**空投影不裁剪**（未就绪投影绝不抹用户偏好）；只裁**本会话内见过、现已从投影消失**的来源键（断连来源的折叠/未分组序保留，重连恢复——渲染侧 `reconciledSessionOrder` 跳过未知 id）。**seenSources 为会话内内存簿记，绝不从存储恢复**：持久化它会令重启后首个写周期（roster 未到、投影仅 local）把上一会话见过、当前尚未加载的远程来源误判为「已删除」而永久抹掉其偏好；上一会话删除、本会话未写过的来源残留 ghost 键（渲染侧跳过未知 id，体积可忽略，接受）。

### 3.2 未分组序

- `ungroupedOrder[sourceId]` 由 §2 拖拽提交写入（经 `updateViewPrefs`）；渲染期 `reconciledSessionOrder` 应用（stored 优先 + 新游离按 recency 追加）；未知 id 由渲染侧跳过。

### 3.3 代码落点

- 代码落点（文件落点单源 = 源码）：`SidebarRoot.tsx`（`useStableHandlers` 冻结动作身份 + memo 边界 + 每渲染每工作区账号序缓存）、`view-prefs.ts`（`checkoutOrder` schema/parse/write/prune + 再导出）、`index.ts` 再导出；行为锁与运动预算见源码与本仓测试。

### 3.4 视图选项三轴（per-source，对齐上游）

快捷键归档成功后，官方提示中的「显示已归档」读取并修改发起来源的侧栏筛选。来源标识与指纹同时匹配、连接有效且归档集合已知时才显示该操作，执行时复核这些条件。其他来源的筛选保持不变。

**被否方案**。写入隐藏工作区的视图存储无法更新可见侧栏，按当前选中的来源写入则可能在提示出现后切换服务器时改错对象。

**比较单元**：单一来源的浏览面 = 上游单主机浏览器。三轴（`groupBy` / `orderBy` / `archivedFilter`）逐条对齐上游 `ViewOptionsMenu`，per-source 是本仓把上游「整页一份」的视图状态**实例化**到每个来源 section 的方式——**不计为与上游的偏差**。

- **菜单**（`ServerSectionHeader.tsx`，上游 `rows/WorkspaceBrowser.tsx` 的 `ViewOptionsMenu` 形态副本）：分组方式（按工作区 / 按工作区树 / 单列表）→ 排序方式（手动排序 / 最近更新）→ 筛选会话（隐藏已归档 / 全部对话（显示已归档）/ 仅显示已归档）；label + separator + icon + `selectedIds` 三轴齐备，密度保持本仓 `compact`（§7，不随上游 dense）；触发钮用上游 sliders 字形 + `viewOptions.label` tooltip/aria。**降级**：`archiveSetKnown !== true` 时筛选轴**三项整体禁用**（默认项若可点会把存储值写回 `default`）、选中按实际渲染态（隐藏已归档）呈现，存储值保留，集合恢复已知后自动生效。
- **归档筛选三态**（`client-core/workspace-projection.ts sessionVisible` 的逐分支移植）：default 隐藏归档行 / show 回原槽位混入并打稀疏 `archived` 标记 / only 仅归档行且丢弃无可见成员的 workspace；**列表与搜索同规则**（`deriveLocalSearchMatches` 同一参数）。投影输入链：renderer `deriveServers(..., archivedFilters)` 按来源解析 + 进按来源缓存键；App 只订阅**筛选映射签名**（其他 view-prefs 写不触发 App 重渲染）；发布签名带 `archived` 位。
- **归档行形态**（上游 `Rows.tsx` 归档分支 + `ArchiveSession.tsx` 的 unarchive 半支）：置灰、不可开（点击就地提示 `toast.archivedNotOpenable`）、不可拖（仍是合法落点）、状态槽留空、pin 两入口缺席、归档钮/菜单项翻转为「恢复」（官方 `workspace/unarchiveSession`，失败落 `/unarchive` 行错误键）；**搜索命中行**同为归档形态，恢复入口以行后文本动作承载（搜索行是单一 button 的 a11y 结构，嵌套按钮非法——形态差异登记在 checklist §4.6 该行，行为面与上游一致）。**同一排除贯穿可见呈现面**：归档行状态槽留空 + 待办区排除（§8.1）+ Dock 角标不计入（[19](./19-notifications.md) §3.7「归档行排除」）——归档行不可打开，任何一面单独宣称「完成未读」都会留下无法通过查看清除的幻影提醒。**诊断面同源**：`data-chamber-session-state`/`data-chamber-state-source` 与行 `title`/`aria-label` 走同一派生（`sessionRowState` 显式吃 `archived`），归档行的仪表、可访问名与状态槽一起沉默。**被否**：由行组件分别门控这三处输出——三份条件，新增任一读者就会再次漏出。
- **来源普通警示**（上游 `RowActionToast` 的 section 内实例化）：同一 per-source 通道承载三组——① 点击归档行不可打开（`toast.archivedNotOpenable`）；② SessionId 菜单（§4）复制反馈（`toast.sessionIdCopied` / `toast.sessionIdCopyFailed`）；③ alpha.4 `workspace/archiveAllSessions` 的 workspace 菜单三态（`toast.workspaceSessionsArchived` / `workspaceSessionsActive` / `workspaceSessionsArchiveFailed`；成功、活跃拒绝、失败），加本仓按丢回答分类增补的 `workspaceSessionsArchiveUnknown`（上游把丢回答归入失败）。均落**触发来源**的 section 内、折叠门内、per-shell 单条覆盖，3s 自动消失（上游 Toast 默认 hold；`sidebar-root-notices.ts`）。上游 archived / stoppedAndArchived 两态的就地提示条（带撤销 / 筛选动作）**仍不存在**：批量归档只给无动作来源警示，不恢复上游那条提示；恢复入口留在视图选项「全部对话（显示已归档）」与行/管理器上，**但归档集未知的降级来源上三者都不可用**（筛选轴整轴禁用、管理器只报 degraded），刚归档的行要等该来源挂载、基线到达才可恢复——被移除的 6s「撤销」按钮正是覆盖这一窗口的入口，按已知代价接受。**Rejected alternatives**：① 原样保留两态提示条——用户否掉的就是这一行；② 只去掉「撤销 / 筛选」动作、保留「会话已归档」文案——仍是同一条多余提示；③ 迁移到上游 `shell.overlay` 顶部横幅——N-ctx 下无法归属触发来源（section 内实例化的存在理由），且与「不要这条提示」的诉求相反。
- **工作区归档所有会话**。真实工作区菜单向[所属来源](../../../packages/dsh-chamber-client-ui-sidebar/src/client/workspace-archive.ts)查询能力。该来源须已挂载、连接可用、声明支持该方法的发行版本，具备 `workspace/archiveAllSessions` 权限，且工作区列表已就绪。没有未归档会话时入口禁用。确认框列明来源、工作区与未归档总数，包含当前筛选隐藏的成员。提交前复核实例、权限和成员集合，变化时须重开确认。客户端仅发一次工作区命令。宿主收到的是工作区 ID，最终范围取决于宿主执行时的成员，确认发出后的并发变化仍可能生效。
  - 有活动任务时宿主整组拒绝，保留所有任务。成功后仅对返回的新归档 ID 发布移除事实并通知该来源的 Forge，刷新聚合。恢复和彻底删除见 [24](../plugins/24-archived-session-cleanup.md)。**Rejected alternatives**。逐行调用单条归档会漏掉隐藏成员，也会在遇到活动任务前造成部分成功。
  - [工作区确认](../../../packages/dsh-chamber-client-ui-sidebar/src/client/WorkspaceArchiveDialog.tsx)每次只接受一次提交。执行使用该来源已挂载的 `uiWorkspace.archiveAllSessions`，同步更新归档、置顶和当前会话。收到明确拒绝时显示来源警示。缺少可核实回执时提示结果未知并刷新原来源，避免重放命令。来源已换代时丢弃旧回执。
- **only 空态**：`empty.noneArchived` + 「查看其他会话」跳回 default（单一 `data-row-key="empty"` 元素内分支，不新增 AnimatedRows 键位）。
- **按工作区树**（上游 `ui-workspace/src/client/tree.ts` 的 `owningParentFolder` 行为镜像，`client-core/workspace-tree.ts`）：仅**已注册**工作区可作父节点、最近前缀胜出（父路径对应多个 workspace 的共享路径不解析唯一父级，保持同级）、大小写敏感、Windows 拼写按 `/` 比较、POSIX 反斜杠是字面字符；测试锁定 Windows 分隔符/UNC/混合大小写与 display identity（显示路径/工作区 id 不重写）；**家族优先**：派生 checkout 行的显示父级取它 main 的父级（checkout 建在 `<repo>/.agents/worktrees`，但派生行不是注册 workspace；纯前缀仍会把家族拆开，08 §3.3），无 git 家族信息退化为纯前缀；`synthetic` / 未分组桶不参与。树只改缩进（`--chamber-tree-depth`）不解序：同级顺序仍由 wire 序与家族约束决定，父组折叠只隐藏自己的会话行。
- **派生 checkout 行**：App derive 从 Git layout 生成 `kind:'checkout'` 行（08 §3.2），带 `path/repoKey/familyMainId`、不带 `synthetic`/`createdAt`；随主行折叠、按 familyMain 归树、族内用本地 `checkoutOrder` 子序；flat 不渲染、窄栏无 Git 动作；0 会话时不渲染占位文案（行头即行，与宿主 workspace 行同形，08 §3.2）。侧栏只读 layout/flags 的中性形状，不依赖 Git 类型。**键盘与 aria**：checkout 行的动作与主行共用 `.rowActionsVisible` 揭示路径，Tab 可达；拖动有非拖动替代；分支/路径/动作有 aria 名称（验收 V16/V17）。
- **flat 单列表**（上游 `FLAT_SESSION_ORDER_KEY` 的 per-source 对应物，`client-core/flat-account.ts` 的 `FLAT_ACCOUNT_KEY`）：该来源一条平铺列表、伪账号替换分组列表（不渲染工作区表头/hover 卡、不接工作区拖拽）；manual 顺序 = `flatOrder[sourceId]`（缺省用合成序：各组显示序 → 组内会话序，`reconciledSessionOrder` 对账），updated 顺序 = `flatAccountKey(sourceId)` 哨兵账号（NUL 哨兵，同一条 `nextUpdatedOrder` 推导与防抖写回，仅该来源为 flat 时维护）；会话拖拽只写本地账号、**不发 wire**（上游 flat 账号同规则）。不做跨来源平铺（拒绝项见 §12）。
- **置顶分区**。工作区、工作区树与平铺列表依次展示空白占位行、未归档的置顶会话和其余会话。集合由 `pinSetKnown` 门控。首次拖拽前，手动模式取宿主置顶序，最近更新模式取当前显示账号序。同一放置内的置顶行可互相排序，提交只更新该放置的 `pinnedOrder`，平铺模式使用自己的账号。历史来源级顺序作为各放置的回退。新置顶项在已排序项之前，解除置顶后回到原账号位置。行和提交分别校验分区与来源，提交同时重读当前置顶事实。**被否方案**。首次拖放写整源顺序会把其它工作区和平铺列表的已有相对位置一并改写。
- **登记与偏差**：A 类（架构实例化，不登记）：三轴 per-source、每来源账号、普通警示 section/per-shell、降级规则、无跨来源序。B 类（真实差异，本设计的既有取舍）：B1 排序模型（默认 `manual` vs 上游 `updated`；manual = 宿主 wire 序 vs 上游本地账号序；updated = 本仓活动视图 vs 上游纯 recency）、B2 pin unpin 落点、B3 树模式家族优先、B4 树模式展开/折叠模型与拖拽父子约束未照搬（上游按 ancestor 自动展开、父组折叠隐藏子组、拖拽受父子约束；本仓 folded 缺席即展开、父组折叠只隐藏自己的行、拖拽无父子约束）、B5 会话拖拽不切换 `orderBy`（上游拖拽即切 `manual`）、B6 本地账号（flatOrder / ungroupedOrder / updated account）的成员集 = **当前可见行**，拖拽提交会把隐藏（归档）成员写出账号（上游 `sessionMemberIds` 保留隐藏成员，恢复时回原槽位）、B7 本地搜索匹配链（displayTitle → cwd basename → session id；上游只匹配 summary.title + workspace 标签）、B8 归档成功不再就地提示（上游 `RowActionToast` 的 archived / stoppedAndArchived 两态已按用户裁决移除；批量归档改为无动作来源普通警示，见 §3.4；archivedNotOpenable 与批量归档警示仍未移植色 tone / 成功警示字形——role=alert 本就是上游 Toast 行为、TTL 仅 hold 层对齐，上游另有 1s 淡出尾巴）、B9 会话行窗口的配额（本仓默认保留前 200 个普通会话及当前空白会话，当前会话和搜索结果仍可扩大窗口。注意力行的自动上限为 50 个普通会话）、B10 本地账号中新 fork 子项落尾（上游 `placeFork`：新普通分叉紧邻其源；本仓按对账把未知成员追加到尾部）、B11 批量归档须经工作区确认层，明确数量包括筛选隐藏的会话。提交后的来源提示不再附数量，另保留回执无法确认的结果未知提示。

  上游形态移植逐行登记在 checklist §4.6（ViewOptionsMenu / owningParentFolder / ArchiveSession 的 unarchive 半支 / Rows 归档行 / RowActionToast / sectionMembers——**六锚点五行**；另有 FLAT 账号一行）。

## 4. 运行时事实通道（完成/待交互点 + 跨来源当前会话高亮）

### 4.1 事实来源（每 ctx 运行时）

- **两个官方事实面，别混**：`ctx.sessions.list`（ObservableSnapshot）行字段就是客户端 store 行（`projectList()` 之后）：`id`、`displayTitle`、`running`、`blank`、`updatedAt`、`retainedBy`，稀疏的 `title`/`cwd`/`parentId`/`origin`/`projectionValues`；**没有 `completed`**，也没有 `pendingInteraction`。`ctx.uiSession.sessionStatus` 是实时投影（**只在内容变化时发布**：真源 `dsh-client-ui-session-status` 用 `sameSessionStatus` 去重后早退），行形状 `{ running?: boolean; pendingInteraction?: { kind: 'approval'|'plan-review'|'question' }; completionUnread: boolean; completionFailed: boolean }`；行 id 并集含「只因 pending 交互或完成提醒而存在」的行，所以 `running` 可能是 `undefined`。官方 nav 自己把两者合成一行：`running: status?.running ?? s.running`、`completed: status?.completionUnread === true`。chamber 两条都取官方口径：运行位按同一规则在生产者里解析（§4.3），**完成未读（蓝点）= `sessionStatus.completionUnread` 官方位**——官方权威是**宿主** `sessionStatus` 服务的 reading records（宿主内存、不落盘：`completionUnread`/`completionFailed` 由 `completedTurn > readTurn && id !== viewing` 与 `manualUnread`/`failed` 派生）；页面 reload 经 `sessionStatus/follow` 的 baseline 重取（宿主存活即回来），宿主重启才清空；生产者把它们稀疏带进通道行 `completed`/`failed`，App 只追加一条 N-ctx 修正臂（§4.2）补官方 `isMain` 在隐藏来源上漏掉的那一格。
- **goal 三值事实**（[19](./19-notifications.md) §3.2.1）：行字段 `goal?: GoalFact | null`——**字段缺席 = unknown**（投影还没给出 goal 键）、`null` = 明确无 goal、对象 = 有 goal；`GoalFact = { goalId, revision, phase: 'active'|'paused'|'blocked'|'complete', activation?: 'armed'|'disarmed', updatedAt? }`。解析只读写 `projectionValues.goal` 的白名单字段（`objective`/`blockedReason` 永不读取），形状不符 = unknown + warn-once（绝不折叠成 null）；生产者按来源代保留最后已知值（`retainGoalFacts`），行消失即 drop，activation 由事件缓存绑定同一 goalId。两个门与六面单源见 §4.3/§4.5；无壳来源的 facts overlay 见 §4.2。
- 每实例 boot = 独立 ctx、独立 store；侧边栏插件在每个 ctx 都挂载，即每个来源都有一个可订阅自身运行时的事实生产者。
- **插件 = 投影**：上报端只做快照投影——`current` + 每列出会话的实时 `running` 位（按官方 `status?.running ?? s.running` 解析）+ 官方 `sessionStatus` 的 `pendingInteraction` **与 `completionUnread`/`completionFailed`**，上报端持有 design 24 §12 的 purged 墓碑与收敛状态，并保留上一份投影及其输入快照。会话引用计数独自变化时可重用未变化的目录和状态，当前会话变化时才上报。会话顺序、字段或每会话投影变化后重新投影。官方完成位的判定原样留在 vendor：`completionUnread = manualUnread || (id !== viewing && completedTurn > readTurn)`——`viewing` 是「页面 visible+focused 且本 ctx 主视图会话 open」的那一行；`completedTurn` 只在宿主 `turn/end` 时前进，`readTurn` 只由客户端 `mark` 与可见主视图的 `acknowledge` 推进，`turn/start` 不前移任一计数（未读位因此跨重跑保留，只由阅读/显式标记解除；运行期的呈现遮蔽见 §4.3）；chamber 每个已挂载实例视图都持着自己的 mainView retain（会话保活，§4.2），所以隐藏来源的 `current` 行会一直停在「正在阅读」、其完成按官方规则不武装——那一格由 App 的修正臂补（§4.2），官方位本身照常经通道行 `completed` 全量透传、不清位（这里的「正在阅读」是官方 `viewing` 语义，**不等于**页面注意力：注意力判据 `attended = painted ∧ pageForeground` 只属于补臂，见 §4.2）。**N-ctx 读确认偏差（已知，不 patch 上游）**：上游读确认的可见性判据是**页面级** visible/focused（pin 的 `ui-session-status` 的 `document.visibilityState === 'visible' && document.hasFocus()`）× 自己的 mainView 绑定；chamber 每壳持 mainView retain（会话保活），隐藏壳因此仍被认作「正在阅读」⇒ 隐藏壳内官方 `completionUnread` 不武装（这正是修正臂存在的原因，窗内蓝点由修正臂保住）；同页面级判据还意味着读确认写回是宿主级读记录，同 Host 其它客户端可能因此在被隐藏壳 ack 后不见未读（边界见 §5）。本仓不 patch 上游，偏差由 2 壳负向永久测试钉住（`packages/dsh-chamber-client-ui-sidebar/test/session-state/n-ctx-ack.test.ts`）。插件侧无重复状态、不碰任何来源 selection（无竞态、会话保活不受影响）。
- **运行中子 agent 计数**：插件另上报每父会话 `runningSubagents`——chamber 纯函数 `indexSubagentDescendants(byId)` 的 runningCount（经不间断 subagent 起源链统计的后代 running 数；与官方 tree.ts 的 `runningChildCount` **只同「子行运行位解析」这一条规则**，行集不同：官方读该父的直接子目录，本函数把后代归给全部祖先——见 §4.5），动机与语义见 §4.5：父会话 running 位只反映「agent 回合进行中」，后台子 agent 存活时父回合已结束（running=false）、子 agent 仍在工作——没有这条计数，完成蓝点会在子 agent 干活时提前亮起。
- **无壳来源的判定侧读回退（facts-only provenance）**：没有任何官方 ctx 上报的来源（被释放、或从未 boot）没有壳行可读，但 facts 通道与挂载无关（P2a 镜像 / P2b 观察者，§4.2）。App 在**两个判定读取点**（修正臂步进与通知 reconcile 的 shell 输入）用纯投影 `packages/renderer/src/virtual-runtime-report.ts` 把 `SessionFactsSnapshot` 投影成壳上报的结构子集：`{ sessions: { running 必填, pending?（仅 approval/question）, beforeBaseline? }, listComplete, listKnown, stale }`。**绝不物化**：不写 `factsStore`、不建第二张表、不新增写者（物化被否，§9）；投影只在无 ctx 上报时在场。provenance 因此显式三分：有 ctx 上报 = `ctx`；无 ctx 上报且有可判 facts 快照 = `virtual`（臂输入 `factsOnly`）；其余 = `none`（不产壳输入）。`listComplete`/`listKnown` 复用已冻结的 `diagnostics.baselines`（就绪 / 基数已知），**不动 wire、不加字段**（口径与闩锁规则见 §4.2）；子代理行在**源侧**排除（镜像不投递 `origin === 'subagent'` 的行、观察者本地跳过），行集 = 顶层会话。

### 4.2 通道 API（chamberBridge 扩展）

> 接口定义（`InstanceRuntimeReport` / `registerInstanceRuntimeProducer` / producer `report/clear` / `onRuntimeReport`）以 **05 §3** 为权威，本节只描述**上报时机与对账规则**。

- 每 ctx 插件 apply 内先为该来源注册一代 runtime producer，再由 effect 订阅 `ctx.sessions.list` **与 `ctx.uiSession.sessionStatus`**，挂载时发布当前快照（`{ current, sessions: { id: { running, completed?, pending?, runningSubagents? } } }`）。`completed` 只携带官方 `completionUnread=true`，`runningSubagents` 只携带正值（见 §4.5）。清理时调用该 producer 的 `clear`。注册 token 隔离同 id 的不同 ctx。
- 列表通知若只改变行的引用计数，且状态表、列表阶段、行顺序与行内容均保持相同，生产者复用已发布的行表。只有主视图选择改变才同步更新 `current`。列表内容、状态表、归档墓碑或运行修正标记涉及的通知走完整投影和对账。被否方案是按点击来源直接跳过列表通知，因为运行、未读或会话删除可与切换同拍发生。
- App 侧：`runtimeFacts` state；**`correctionArms`（`packages/renderer/src/host/completed-store.ts` 的 `completedStore`）——纯内存修正臂，本模型唯一新增状态**。每次上报对账一次，纯函数 `stepCompletionArm`（`packages/dsh-chamber-client-core/src/completion-arm.ts`，单测 `packages/dsh-chamber-client-ui-sidebar/test/session-rows/completion-arm.test.ts`）——
  - **provenance 与两类输入**：`stepCompletionArm` 新增 `factsOnly`（= provenance `virtual`：来源此刻**没有官方 ctx 上报**；**不得**由 `current === undefined` 推断——有壳 ctx 也可合法无 `current`，那是 §9 第 5 条的被否形状；缺席 = false ⇒ 有壳路径逐字不变）与 `readIntent`（虚拟路径的「已读」事实 = App 的会话打开意图；有壳路径不用）。来源从 `ctx` 切到 `virtual` 的**撤回按 provenance 分域**（C1；语义见 design 19 §3.2.4/§3.5）：事实载体真正换代（抽壳 / facts 源退役换代 / aggregate notReady 删 runtime）删 running 边沿记忆与整份观测状态（`withdrawSource` 缺省 `scope='all'`），虚拟接管不把旧壳记忆当边沿证据；**桥面 `report === undefined`（facts 载体未换代）只清壳轨**——`withdrawSource(id, 'shell')` 复位观测层 `shellSeeded` 与每会话壳运行/待决位（旧壳位不得当新边沿证据），但保留 `prevRunning` 与 facts 轨水位：窗口内到达的 facts 完成仍恰好通知一次（清掉 facts 轨会让恢复批变 G2 播种批、通知与蓝点两面皆丢），虚拟接管按 facts 逐行边沿继续武装。反向（`virtual` → `ctx`：壳 boot 完成、桥面首份 report 到达）**不重播种记忆**：同一化身内 host running 位是同一条事实，保留 `prevRunning` 让 boot 窗口里发生的真完成（虚拟 running true → 首份壳报 idle）仍被武装；只有事实载体换代/新化身才清整份记忆（壳上报撤回只清壳轨）。
  - 武装：该来源**不在注意力内**（`attended = paintedView === sourceId ∧ pageForeground` 为假；事实级单一出处 = `packages/renderer/src/page-attention.ts#pageForegroundOf`，`document.hasFocus` 只在壳 `active` 事实缺失时回退，见 [14 §D1](../runtime/14-sleep-background.md)）且上报不 stale 时，按 provenance 二选一——
    - **有壳路径**（无 `factsOnly`）：该来源 `current`（mainView 持有行）在新报里 `running false`、上一份新鲜报为 `true`——即官方规则因陈旧 `isMain` 漏掉的那一格；**只有 `current` 可被武装，且绝不扫描其它行**（这是**有壳来源**的边界，仍成立）；
    - **无壳路径**（`factsOnly`）：没有官方 `current/isMain` 主场，**逐行**的 host `running true → false` 边沿是唯一证据（每行一格，与上游「N 个未读会话」同语义；该行等于 `readIntent` 时不武装——读到与完成同拍也不留点，因为无官方位可清）。该边沿的证据面只含**真实停止**：镜像的一次成功且完整基线缺席是**单阶段删除**（直接进 `removedSessionIds`，绝不投影 `running:false`；见 [17](../gateway/17-server-side-gateway.md) §10.7），离表清除由 `listComplete` 门控，不产生边沿。首基线前的 status 行也进不了这份证据面——镜像侧的 origin 门（17 §10.7 S1）会在基线确认身份前扣下它们。两形态共享的 running 记忆**逐行保存观察到的布尔**：`false` 也写、`unknown`（行缺 running 位）缺席，只有 `undefined` 才算「从未观察」——这是第二支（首见 idle）与「点击读清后不得重新武装」的共同判据（`stepCompletionArm` 用 `sameRunningMemory` 逐值比较；只存 true 会让读清后的下一拍把 false 当首见重新武装，W11）。另有上游 `observeRunning` 的第二支：该行**首见即 idle**（`prevRunning` 无该行）、行自带 `firstSeenByDelta`（**无壳观察者的 status 事件首建**；列表播种与网关平面都不带）、且列表基数**已知**未就绪（`listKnown === true && listComplete === false`；未知 ≠ 未就绪）⇒ 一并武装。该窗口今天两个平面实际上都到不了：P2b 可判即 ≥1 基线；P2a（网关平面）的行**永不带 `firstSeenByDelta`**（快照与增量帧都不赋该位）⇒ 第二支永不触发。登记为已知窗口。
    - 两形态都**按会话行键控**：读一行只清那一行，`current` 迁移或逐行完成各自保留。
  - 清除：**有壳**读清 = 来源进入注意力（attended = painted ∧ pageForeground）且该行仍是其 `current`（返回前台即清）；重跑**不**清臂（官方位同样跨 `turn/start` 保留，§4.1）——运行期由呈现层遮蔽（§4.3），idle 后点自然回来，与官方位同终点；**无壳**读清 = 该行等于 App 的打开意图 `readIntent`（因此壳 boot 失败、永不出现 `current` 时点击也能消点；边界见 §5）；权威列表里该行消失（`listComplete === true` 时缺席即删除）。来源退役不走步进：App 按同一批 id 对 `completedStore` 整表 `retire`（纯步进因此没有 retired 输入，见该模块头注）。**用户显式已读**（§4.9 行菜单「标为已读」成功写回后侧栏经 `chamberBridge` 上报的显式事实）= 清该行的臂：这是用户决定而非第二条推断规则，行键控、不扫描，且只有读方向上报（mark-unread 由官方 `completionUnread` 位接手）。facts 不可判（`virtualRuntimeReport` 返回 undefined：host stopped/disabled/forward-skew/legacy）时无壳读清与武装一并冻结，打开意图不消点——与冻结条款一致，登记为已知边界。
  - 冻结：**没有上报**（`rows === undefined`）时两表原样——既不武装也不清除；失败方向是「与上游一致地不亮」。
  - 页面重新进入注意力时，App 只读取屏上来源的当前会话键并清除这一格修正臂。无壳来源沿用可用事实与打开意图的读取条件。事实事件继续维护运行边沿和离表清除。**Rejected alternatives（恢复注意力）** 重新遍历该来源的全部会话会把与焦点无关的重算排进首个点击和键盘输入前。
  - stale 上报：**不武装**（不当作完成证据），但清除与 running 边沿记忆照常推进（`completion-arm.test.ts` 钉住）——故断连期间的完成在重连后不补臂，fail-closed 方向与上游一致。有壳路径当前生产者不在**原始通道报告**上写 stale（stale 只作为合并事实的标记，servers.ts 第四参），这条属预留语义；无壳路径的 `stale` 由 `virtual-runtime-report.ts` 从 `isFactsDecisionUsable` 给出，是现役输入——facts 降级窗口（`disabled`/`forward-skew`/unversioned/曾探到协议载荷后的 404）保留既有行并标 stale，无壳路径因此冻结武装、保留记忆，不触发遗忘结算。
  - **五条不变式**：①不进口官方位（呈现 = 官方位 ∨ 臂；官方为真时臂无意义）；②行键控、绝不扫描（**有壳**来源只有 `current` 可武装，**无壳**来源按逐行 host 运行边沿；两种形态都读一行不清另一行）；③纯内存、不落盘、不跨 reload（无 localStorage 键、不进 `notifications.v1`）；④无水位（不比较 `updatedAt`/`completedAt`，时间只用于诊断）；⑤无第二**推断**清除规则：**有壳来源**的读取判据 = attended（painted ∧ pageForeground，`document.hasFocus` 只作壳 `active` 事实缺失时的回退）；**无壳** provenance 的读清仍是 readIntent（边界见 §5）。唯一非推断清除 = 用户显式已读（§4.9 的 mark-read 上报），且它只清该行；不引入其它清除规则。
- `deriveServers` 把 `correctionArms` 传入 `mergeRuntimeFacts(runtime, correctionArms, overlay?, stale?)`（`packages/dsh-chamber-client-core/src/derive.ts`）：合并语义写死为 **`completed = 通道官方位 || 臂`**——只在臂为真时补 `true`、从不清位，通道下拍不带官方位时自然消失；两参调用「无内容即 undefined」的逐字节相容保留。`pollAggregates` 的 not-connected 分支清空该来源**上报事实**（断连即清，generation 级事实随断连失效）；臂在无上报时冻结，重连后按新上报重新对账。
- **通道字段与判定面**：每条上报另带 `listComplete?: boolean`（vendor list store `phase === 'ready'`，即本客户端至少成功拉过一次基线——臂「缺席即删除」的唯一门控）与 `stale?: boolean`（断连/主机不可达时仍可附加的只读事实）。**stale 只走渲染面**：overlay 的 `isFactsUsable` 保留 stale 行（读取只读事实 + 标 stale），而完成观测（通知候选）走更严的 `isFactsDecisionUsable`（额外 `!stale`）——载体已断的行不得当证据；臂的武装证据同样要求 `!stale`。facts 行/水位**不参与**完成点武装（对齐后无水位概念），只服务通知候选与渲染；`todo-attention` 对断连来源只渲染 `runtime.stale === true` 的事实（方案 A）。
- **facts 快照的行级输入**：`SessionFactsSnapshot.baselines` 从 wire `diagnostics.baselines` 闩锁——该值的单一来源是 **store** 的「成功且完整基线」计数（每次成功 `applyBaseline` 递增，**含 poll 档**；mux 自己的 reconcile 计数另放 `SessionStateObserverStatus.muxBaselines`，不再进 wire，17 §10.7 S4/T2）。无诊断帧的增量帧沿用上一份闩锁值，来源指纹换代复位；无壳来源的 `listComplete = (baselines ?? 0) > 0`——它是**离表清臂**的唯一闩锁（poll 档缺了它，已完成且随后离表的行会残留蓝点）。`SessionFactsRow.firstSeenByDelta` 是客户端本地位（**无壳观察者的 status 事件首建**；列表播种与网关平面——快照/增量——都**不赋该位**，基线合并保留、行退役即消失），只供无壳路径的 `beforeBaseline` 武装支（该支另要 `listKnown === true && listComplete === false`）。`SessionFactsRow.identityConfirmed` 是同一族的另一客户端本地位：**缺席 = 已确认**（网关平面与列表播种行不带），显式 `false` = 仅由 status/activity/waterfall 首建、尚未被任何列表事实确认的行——观察者快照与 `virtualRuntimeReport` 都跳过它（S1 的 P2b 等价门，19 §3.2/§3.5），直到 baseline/added 确认后同拍发布。行集变化产生 `onRowHint`（优先级 added > removed > changed）；消费者的「提示 → 四拒 → ≤1 次 unary 拉取」链路见 §4.3。降级窗口（`disabled`/`forward-skew`/2xx unversioned/曾探到协议载荷后的 404）**保留既有行并标 `stale`/`serviceable=false`，绝不是权威空行集**——空行集会让在场集判空、走遗忘结算、清 held pending 并撤掉已武装的行（19 §3.5）。
- **goal 事实过桥与身份签名**（v5 §2.1/§6 P2a）：mounted 来源由插件生产者在 `sync()` 里先回填最后已知值、再合并 activation 缓存（`applyGoalActivation`，门读它）；无壳来源的 goal 经 App 的 `factsOverlay` 走 `mergeRuntimeFacts` 的 overlay 行——通道行已给对象/显式 null 即权威，overlay 只在通道 unknown 时填补（含显式 null），缺席 = unknown **绝不伪造 null**。四处必须同批：`session-facts-source.ts` 行类型 + `RuntimeFactsOverlayRow.goal` + `mergeRuntimeFacts` 的填补分支 + `use-badge-count` 的合并 runtime 入参（否则无壳源的 goal 到不了 `server.runtime`）。**签名**：goal 的五个字段（`goalId/revision/phase/activation/updatedAt`）必须整体进 `runtimeReportSignature` 的**行编码**，且**不得**落进 `includeRunning` 分支——activation 是易失缓存，不入签名会被 App 的身份去重冻结在首见值（`goalFactSignature`）。
- **facts 快照通道判定（`session-facts-source.ts` 单源）**：`classifySessionFactsProbe` 判 2xx 无 `protocol`（解析失败 / 非协议载荷）= `degraded/unversioned`——通道**不可用（unknown）**：**保留既有行**（无既往行才给空行）并标 `serviceable=false`/`stale=true`；消费侧按原始行键判在场、按 `factsUsable=false` 停判（不得当权威空行集，否则无壳来源整体遗忘）。404 = `legacy-gateway` 二分：**首探**（从未探到协议载荷）给空权威快照（路由不存在的版本事实，侧栏 legacy 档由它可达）；**曾探到协议载荷后转 404**（`protocolFactsSeen`，来源指纹换代清零）保留既有行/游标并标 `serviceable=false`/`stale=true`（不可用但绝不当会话消失，held pending 不被清），404→ok 恢复权威。**2xx unversioned、404、5xx/超时统一排一次有界重探**（`scheduleProbe(reconnectMs)`，幂等 guard）——unversioned 不再永久不可用，除非 connected false→true 或来源指纹变化才解围。

### 4.3 UI 语义（状态指示）

- 行尾为**固定 10px 状态槽**（非常驻身份点——来源身份由来源头折叠字形 accent + 激活左内边线 + rail 点承担）：
  - 常态（不运行、未完成、无子 agent）：空槽（保留宽度，行右缘跨行对齐）；
  - 运行中：官方 `StateDot` **ongoing 圆环**（`--dsw-static-deepseek-450` 蓝色 chase ring）；
  - **子 agent 运行中**：同一 ongoing 圆环，tooltip/aria「N 个子代理运行中」——父回合已结束但后台子 agent 仍在工作时会话依旧"进行中"，**绝不在这个阶段亮起完成蓝点**（§4.5）；
  - 运行结束未读（completed）：**chamber 品牌蓝点**（`.stateCompleted`，6px 实心圆点、`background: var(--dsw-static-deepseek-450)`，居中于 10px 状态槽；tooltip/aria "已完成"）——列表行与待办条带共用这一个类。**有意偏差**：官方 `StateDot state="done"`（10px，success 绿 `--dsw-alias-state-success-primary` = `--dsw-static-green-500` `#22C55E`）与**来源头连接绿点同一 token**（`sidebar-chamber.module.css` `.statusOk`），同侧栏里"会话完成未读"与"服务器已连接"会同色，故**不用官方 done 色**；它与运行中同属品牌蓝（`--dsh-state-ongoing` 同为 `--dsw-static-deepseek-450`），但 6px 实心点与官方 10px 八格追逐环可区分。**武装/解除事实 = 官方 `completionUnread` 位 ∪ 修正臂**（§4.1/§4.2；通知边沿继续走运行位）。**运行期不亮点**：官方位跨重跑保留，`running` 在优先级上压过 completed（§4.3），已武装的完成只被遮蔽、事实不清位（行菜单方向与 a11y 仍读原始位）。判据按此钉住：蓝点必须存在、`StateDot state="done"` 不得回归、运行环仍是官方 ongoing、运行中已武装的行不呈现蓝点。
  - **活动定时任务标记（owning 来源，上游 occupant）**：行首座席（标题之前）由上游 `ui-schedule` 的 `SessionScheduleMark` occupant 渲染（座席声明权本仓代持，见 §4.4 / [09](./09-client-plugin-runtime-loading.md) §3.6 / checklist §4.6）；事实来自该实例自己的 Host 任务目录（`schedule/catalog`，`ui-schedule/src/client/session-schedule-state.ts`）。chamber **没有**自己的 schedule 回落标记：现行 pin 的宿主不把 `schedule` 投进会话投影（`SessionProjectionMap` 无该键），旧的 `projectionValues.schedule` 回落链（`hasActiveScheduleOf` / `SessionScheduleIndicator` / 搜索行同形标记 / `instanceSnapshotSignature` 稀疏位 / 跨连接代际保留）**不存在**。外来源行与搜索结果行因此都没有定时任务标记；**不**按来源拉 catalog 恢复（那需要新的 per-source wire 读面），版本歪斜的旧远端宿主即便仍送旧 `schedule` 投影也**有意不读**。无定时任务的行零足迹。**Rejected alternatives（回落链删除）**：① 只为版本歪斜的旧远端宿主保留旧投影回落——现行 pin 的路径在基线上不可达，只剩签名/wire 行事实/跨代际保活的维护成本；② 按来源拉 `schedule/catalog` 恢复外来源标记——需要新的 per-source wire 读面与 N 份目录查询，与「侧栏不新增执行面/读通道」的取向冲突；③ 留着死代码等上游把 `schedule` 放回会话投影——无证据的预测。判据 = 现行 pin 的 vendor 证据 + 外来源行零足迹；恢复条件 = 上游把标记事实放回会话投影或提供外来源读面（checklist §4.6 的 `Rows.tsx` 行首/悬停座席行的升 pin 触发）。
  - **失败（`completionFailed`）**：本代 pin 新位；chamber 只在**已呈现的 completed** 行换档为失败（红点 `.stateFailed` + `status.failed` 文案 + `data-chamber-session-failed` 机器属性），pending/子代理/running/goal 门仍优先于失败档。失败位只进渲染通道（生产者按行稀疏附加 `failed: true`，`mergeRuntimeFacts` 逐行透传），不改 `sessionRowState` 的 state 联合、也不造第二个完成权威。
  - **待交互（pending）**：不与运行中同形——槽加宽至 14px，按类型渲染**可辨识图标徽标**：`question` = 问号（business 蓝）、`plan-review` = 清单（business 蓝）、`approval` = 警示三角（warn 琥珀）。tooltip/aria 沿用 `status.waitingAnswer/planReview/waitingApproval`。官方对三种 pending 一律渲染 `StateDot state="warning"`（10px 琥珀圆点，形状不区分类别，只有悬停卡与读屏文本区分）；chamber **保留**图标徽标形态，不随上游对齐而改。ongoing（运行中/子代理进行中）与官方**同组件、同默认 10px**；completed 用 chamber 品牌蓝点（有意偏差 = 与来源头连接绿点同 token）。**配色**：运行 = `--dsw-static-deepseek-450`；completed = 同一品牌蓝 6px 实心点（**不取**官方 `done` 的 success 绿）；pending 徽标用 business/warn 两个 state token。三档的**来源**：running 位按官方规则在生产者里解析（`status?.running ?? s.running`），pending 只来自官方 `sessionStatus.pendingInteraction`，completed = 官方 `completionUnread` 位 ∪ App 修正臂（§4.1/§4.2）。
- **悬停替换（真正替换，零占位）**：行/头操作静止时 `display:none`（不占布局空间），状态图标/徽标因此真正位于行/头末端；悬停时操作簇 `display:inline-flex` 换入、状态槽 `display:none` 换出（session 行：状态环 ↔ **kebab 菜单（置顶/重命名/分叉/归档四项）+ 独立归档钮 + 独立置顶钮**（归档与置顶各是同源双出口，形态见 §7；静息置顶标记与状态槽一起换出；归档只隐藏行、不触碰会话日志；安静会话直接归档，宿主因仍有活跃工作而拒绝时才弹「停止并归档」确认，[24](../plugins/24-archived-session-cleanup.md) §5）；来源头：连接状态 ↔ 簇首的每条已注册 `sidebar.panellist` 紧凑入口（条件成员，见 §4.7）+ 排序菜单 + 搜索 + 添加工作区（官方 project-add 字形，`IconProjectAddOutlineRegular`）+ 归档管理器（归档盒字形）；workspace：悬停显示 `+`（新建会话）与更多菜单（重命名/符合 §3.4 条件时归档所有会话/删除）。派生 checkout 行显示 Git 动作（08 §3.2））。

  胶囊/菜单展开时操作簇保持显示（`.sourceActionsVisible`/`.rowActionsVisible`，`:has` 同步换出状态槽）。**键盘焦点（Tab）与 kebab 展开共用同一个 JS 揭示状态**：`ServerSection.tsx` / `ServerSectionHeader.tsx` 在头部行的 `onFocus`（React focusin）里按 `:focus-visible` 置位、焦点离开整行时清除；不发 blur 的卸载路径（行消失、行内重命名表单被替换）另按渲染/重命名状态过渡清理，否则悬留的键会把该行的簇永久钉在静息态。不能只靠 CSS 的 `:has(:focus-visible)` 揭示：Blink 的 Tab 导航不认 `:has()` 失效出的 display 变化——同页 A/B 里 `:has(:focus-visible)` 揭示的簇已 `display:inline-flex` 却仍被 Tab 跳过，JS 类揭示的簇 Tab 依次进入（`test/visual-lock/keyboard-reveal-reachability.test.ts` 钉住）。

  **Rejected alternatives**：① 只用 CSS `:has(:focus-visible)` 承担键盘揭示——视觉可见但键盘不可达；② 改用 `:focus-within`——指针点击后 Chromium 聚焦被点按钮，簇在鼠标移开后常驻（正是本条「真正替换」的由来，08 §3.2 同述）。
- **会话更新时间**：相对更新时间只在会话悬停卡中显示。会话行的尾部空间留给状态和置顶标记。
- **会话高亮为全局单选**。Swift 侧栏点击后的临时选择按来源世代和会话 ID 匹配，可见侧栏的行直接订阅。平时取屏上来源的 `server.runtime?.current`。主栏与正式投影都命中临时选择后交接。 [页面会话导航](../control-plane/05-connection-manager.md#221-打开意图工作区回声与会话回声)
- **状态点优先级**：**pending 徽标 > runningSubagents 运行环 > running 环 > completed 点**；goal 呈现门不新增档位，而是**整体压掉 completed 档**（相位 active，含 activation unknown）。completed/pending/runningSubagents 来自 runtime facts，`running` 来自完整 aggregate snapshot；两者均由已挂载 ctx 的同一 sessions store 事件驱动，但独立 bridge state 可能相差一个 React commit。**running 压过 completed**：官方未读位跨 `turn/start` 保留（§4.1），运行中与未读可以同时为真；运行期呈现运行环、蓝点被遮蔽（`suppressedBy='running'`），事实保留给行菜单方向与 a11y——上游同样把实时活动排在前、未读留作次级状态（vendor `ui-workspace/src/client/rows/Rows.tsx` 的 `sessionStatuses`）；与上游的唯一偏差是运行期行 aria 只剩「运行中」（本仓 `state` 是单值联合，没有第二读屏通道）。待办条带与 Dock 角标消费同一规则（运行中不计完成未读）。runningSubagents 同样压过 running 环与 completed 点。官方 sessionStatuses 的「有运行中子 agent 就显示 ongoing」语义原样对齐（chamber 为避免瞬时双通道错位把用户需处理状态前置）。
- **goal 呈现门与压制后 state**（v5 §2.3/§4 单源）：唯一派生入口是 `packages/dsh-chamber-client-core/src/session-row-state.ts` 的 `sessionRowState(facts)`（零依赖叶模块，同时是 `GoalFact` / `goalSuppressesPresentation` / `goalHoldsCompletion` 的类型家）；label/dot、`data-chamber-session-state` / `data-chamber-state-source` 仪表属性、搜索结果行、待办条目与徽标计数全部消费同一个结果（INV7）。`goalSuppressesPresentation(goal)` 生效时 `state` 必须落 `none`——**不得返回 completed**（否则仪表报一个用户看不到的完成点；running 已在 §4.3 的优先级里先返回）；可选落 `data-chamber-goal-active`；`suppressedBy` 区分 `'goal'`（activation 已知）、`'unknown'`（activation 未知，静默窗口与通知层 unknown-hold 同态）与 `'running'`（运行期遮蔽，先于本门）。pending 档不标 suppressedBy（等待输入不是压制）。
- **列表与状态的同步发布**。[每个来源的投影订阅](../../../packages/dsh-chamber-client-ui-sidebar/src/client/instance-list-face.ts)保存上一次收到的列表快照引用。官方列表同步派发时，状态服务可能按变动行逐次通知。若列表引用已更新而本订阅尚未收到该列表，就在列表回调里一次读取最终状态。列表回调先推进引用再上报，重入、后到及独立的状态变化仍逐次同步处理。依赖官方快照引用稳定和列表同步派发。若列表订阅先于状态服务执行，后续变化会逐次上报，合并收益随之消失。
- **被否方案（状态合并）**。按微任务、帧或定时器仅保留最后一份状态会吞掉同一任务内的运行与停止、审批与解除、完成与已读，还会混淆相邻两次运行的身份。
- **运行位解析：镜像官方规则、一处解析（`resolveSessionRunning`）**：官方 `dsh-client-ui-workspace` 的会话节点自己就写着 `running: status?.running ?? s.running`——`ui-session-status` 实时 `sessionStatus` 投影优先、会话列表行兜底，且 `false` 是**真实观测**（`??` 承重）。chamber 的每个运行位消费点因此走**同一个实现**（`packages/dsh-chamber-client-core/src/session-row-state.ts resolveSessionRunning`）：侧栏运行环（`projectInstanceSnapshot`）、搜索行（同树行）、runtime facts 通道（`projectRuntimeFacts`；驱动完成位/通知边沿/修正臂/徽标）、运行身份 mint（`runningIds`）与子代理谱系计数（`indexSubagentDescendants`——其头注本就声明须与官方 ui-workspace 语义一致）。挂载来源在有观测时取 status 位；未挂载/unary 来源没有该投影，保持行自身位。**一次解析、两路同值**，所以下条的 `runningRingVisible` 仍只取 snapshot 位、不与 runtime facts 做 OR/优先合并——它禁的是**渲染器**里再长出第二权威，而不是禁止生产者按官方规则解析。上游语义由 vendor 源 lockstep 钉住（`vendor-session-fact-contract.test.ts`：`status?.running ?? s.running`、`completed: status?.completionUnread === true`、`publishStatus` 行形状、store 行无 `completed`、`visiblePendingKind` 三档）。
- **显示面与修复面分工**：store 的**主张**读取保持原语义——`readOfficialProjection`（权威梯的官方读数）、`correctAuthorityRunning` 的自校验与 `readAuthorityRunning`（独立 unary 传输）继续读 store 行，因为它们的职责是**修 store** 而不是描述真相。副作用是写回不可能再把一个真在跑的会话显示成空闲（status 位优先于被改写的行位），而 store 仍会被修好；分歧只在渲染面按官方规则消解。取证：producer 在分歧集合**变化**时向既有 authority-log 有界环写一条 `status-divergence`（两侧取值 + 时刻，跨重载可回读）；DOM 仪表档位保持不变（新增档位要把标记穿过 snapshot/两条签名/侧栏行类型，收益不足——被否）。
- **运行环 snapshot 单一权威（`runningRingVisible`）**：运行环只取完整 aggregate snapshot 的 running 位（该位即上条的解析结果），runtime facts 的 running 不参与渲染。已挂载来源的 snapshot 由自身 ctx store 在 host-frame 事件上即时上报；未挂载或 reconnect baseline 未完成的 ready 来源走 30s unary 兜底。`runtimeReportSignature(includeRunning=false)` 保证 runtime 通道的 running-only 变化不重复驱动同一环渲染；通道 running 位仍保留在 `InstanceRuntimeReport` 中，供 App 完成修正臂（`stepCompletionArm`）推导 running→idle 边沿（App 内部逻辑，非侧边栏渲染）。
- **G1 的真实机制**：运行环的唯一权威仍是聚合快照行（`runningRingVisible` **不吃**通道/虚拟上报的 running 位）；实时性由「facts 行集变化提示（`onRowHint`，快照帧与增量帧都发）→ 既有 `requestFactsRefresh` 四拒 + 1s 底线 → **≤1 次 unary 聚合拉取**」承担（P2a 网关档与 P2b 观察者同规；poll 档为一个 poll 周期）；该次拉取与就绪事件、普通失败重试、定时对账共用 [AggregateRefreshQueue](../../../packages/renderer/src/aggregate-refresh.ts)。全页最多同时执行 4 次普通列表读取，每个来源最多 1 次在途和 1 次合并补读。有空位时可立即派发其他来源。等待中的请求可以撤回，已取消的请求结束后释放并发名额。写入后的显式刷新独立排序。来源换代和缓存保留规则见[设计 05](../control-plane/05-connection-manager.md#23-数据纪律)。判定侧读回退（§4.1）只服务通知/修正臂，**不驱动环**；若将来要「通道 running 直接画环」，那是独立契约变更（需改 `runningRingVisible` 与两条锁测试并登记第二权威例外），本版不做。
- **被否方案（运行位解析）**：①**扩大 tier-3 写回去写 `true`**——要检测分歧就得先读 `status.running`（读是必需的），却把 chamber 变成 running 的第二写入者（违反既有锁；上游 `refreshList` 才是契约内的修复路径），还会把渲染事实绑到 N=2/60s 门槛上；②**只调阈值/频率**（90s 未验证丢弃、写回周期）——与官方 UI 的不一致窗口永远存在，治标；③**UI 层各自兜**（侧栏与 App 各写一次优先级）——同一事实两处解析正是缺陷形态；④**只把 status 位并入事实通道、不动渲染面**——环与蓝点边沿会给出两个不同的运行位。
- **搜索结果行状态点**：结果行经投影解析 running 位（命中会话必在投影可见集内，查得到即用投影位，查不到回落 false）——状态槽优先级与 running 环 snapshot 权威同树行（只取投影位，runtime facts 的 running 不参与，`runningRingVisible`）。已知窗口（接受）：未挂载来源的兜底拉取失败期间树行整体消失（错误横幅替代），搜索结果行运行环随投影为空回落 false；槽**恒占位**。

### 4.4 代码落点

- 代码落点（文件落点单源 = 源码）：`aggregate-store.ts`（通道/行字段）、`client/index.ts`（订阅+投影上报+墓碑抑制+`indexSubagentDescendants`）、`App.tsx`（runtimeFacts + 修正臂对账/合并）、`completion-arm.ts` + `renderer/src/host/completed-store.ts`、`virtual-runtime-report.ts`、`use-notifications.ts`、`renderer/src/page-attention.ts`（页面注意力谓词 + 边沿订阅）、`session-facts-source.ts`、`use-session-facts-lifecycle.ts`、`SidebarRoot.tsx` + `sidebar-chamber.module.css`、`ServerSectionRows.tsx`/`RowHoverCard.tsx`、`derive.ts`、`session-row-state.ts`、`client/goal-activation.ts`、`session-row-window.ts`、`locales.ts`。
- 接线细节（座席声明、LRU 上限与重试、`sessionRowWindow` 纯函数、A1 座席所有权）以源码头注为准。

### 4.5 运行中子 agent（runningSubagents 圆环）

**问题**：agent 状态是二元的——`status = phase.kind === 'idle' | 'maintenance' ? 'idle' : 'running'`，driver 在工具调用 await 期间不释放 running 相位；会话 running 位 = agent.status === 'running'。subagent 工具两种运行模式：**one-shot（默认，前台等待）**——父回合 await 子 agent，父 running 保持 true；**后台（run_in_background: true / continuable 默认）**——工具立即返回，父回合先结束（running=false），子 agent 继续在后台工作。官方 `completed` 提醒在父 running→idle 边沿武装（manager.ts syncCompletedNotifications），官方 UI 的 sessionStatuses 把「有运行中子 agent」（runningSubagentCount > 0）排在 node.completed 之前——官方保证「子 agent 在跑就显示 ongoing」，即使父会话自身已 completed。

**缺口**：状态链缺少 subagent 信号（档位顺序的现行契约见 §4.3）——后台模式下父回合结束即武装完成蓝点，子 agent 仍在干活时蓝点就亮了；蓝点的武装/遮蔽/清除规则见 §4.2/§4.3。

**修复**：
- 插件（vendor 边界）在每次快照投影时调用 chamber 纯函数 `indexSubagentDescendants(snapshot.byId)`，把每父会话的 runningCount（>0 稀疏）并入事实通道。**镜像范围**：子行运行位与官方 tree.ts `runningChildCount` 同规则（`status?.running ?? row.running`，经 `resolveSessionRunning` 一处解析）；**行集与归属不同**——官方读 `list.projectionsBySession[parentId].values.subagentCatalog`（该父的**直接**子行），本函数按 `parentId` 链把每个后代归给**全部**祖先，故嵌套委派（子代理再生子代理）时祖辈也会被计入：这是比官方更宽的压制面（祖辈回合结束后、孙辈仍在跑时，官方 nav 已显示 completed 而侧栏仍显示运行环）。差异的裁决与失效判据见 §4.5；`packages/dsh-chamber-client-core/src/derive.ts projectRuntimeFacts` 保持纯（计数经参数注入，import 图不引入未构建 vendor 包）。
- [委派计数](../../../packages/dsh-chamber-wire/src/subagent-lineage.ts)从叶子向父节点合并，每条有效父边只处理一次。只有委派关系参与计算，普通分叉不进入索引。侧栏决定运行位的来源，网关和无壳观察者各自决定列表证据的可信度。
- **Rejected alternatives（委派计数）** 每个子行分别走到根会反复经过共同祖先，长链上的工作量随深度平方增长。递归后序遍历还会受到调用栈深度限制。
- 渲染优先级改为 **pending 徽标 > runningSubagents 运行环 > running 环 > completed 点**（单源见 §4.3）：子 agent 存活期间绝无完成蓝点（对齐官方 sessionStatuses）；子 agent 全部结束后蓝点正常浮现（官方位与修正臂的武装/解除都不看子代理计数——完成位在子 agent 运行期间保持武装但被渲染压制，与官方「completed 保持武装、subagents 分支优先呈现」同构）。
- tooltip/aria：`status.subagentsRunning.one/other`（官方 copy：`{n} 个子代理运行中` / `{n} subagent(s) running`）。
- **可呈现性三值（P5）**：计数只说明「索引在场时算出了几个运行中的后代」，不是「正在干活」的证据。父行改带 `subagentActivity: none | running | unknown`：索引缺席或来源 stale 时读数是 `unknown`，中性呈现——不点亮子代理圆环/播报，也不据此压制 completed/running 读数与待办条目；`runningSubagents` 保持稀疏计数供诊断。守卫单源 = `packages/dsh-chamber-client-core/src/session-row-state.ts` 的 `subagentActivityOf`（行读数、圆点、待办共用）；上游完整性信号落地后删除本地 fallback（[`docs/progress/TODO.md`](../../progress/TODO.md) A§7）。
- **facts-only 源的子代理证据只在谱系认证（或保留表 fail-closed）时成立（I-12）**：P2a（gateway）facts 行的 `subagentCount` 是「在场子会话数」（旧端渲染口径的 cross-section；新端显示计数取运行数），默认不是「正在干活」的证据，运行数另在 `subagentRunningCount`；P2b（mux）行的 `subagentCount` 本身就是运行数。判定侧统一经 `runningSubagentCountOf`（优先运行数，旧网关缺席 ⇒ 退回在场数 ⇒ 只判 presence/unknown）。`completion-observation.ts` 优先读**壳通道声明**的 `runningSubagents`/`subagentActivity`；壳行拿不出活动证据时（facts-only 来源的 `virtualRuntimeReport` 行、老生产者）回退 facts 谱系，两者用同一分类器 `subagentActivityFromLineage`（`packages/dsh-chamber-client-core/src/session-row-state.ts`，呈现面 facts overlay 同用）；facts 行要成为运行证据须命中源侧认证——`lineageVerified`（P2b = 每条 subagent 行都有可用父边；P2a wire 只在**可归因且运行中后代数>0** 时下发，旧读者按「verified && 在场数>0」读法恰在此处正确——见 design 17 §10.7）或保留表 `subagentKnown`（基线不可判时不清，durable 子代仍在官方列表里）：分类器输入 = 运行中后代数，认证过 0 判 idle、>0 判 busy，认证位缺席但保留表命中按 busy（列表不完整 ⇒ 抑制而非误报）；其余（watcher/无谱系证据）保持 presence/unknown，绝不据此压制完成（complete 通知延迟 G4 与徽标/待办压制同规——误判 busy 就是永久 hold）。口径与落点见 19 §3.5 与 `packages/renderer/src/source-mux-facts.ts` 的 `lineageFactsForRows`；goal 门的唯一出口同样是本模块的 `goalSuppressesPresentation`（§4.3），待办与徽标只消费它的结果。

**残留（记录）**：one-shot await 期间父回合与子 agent 同活，我们只显示子 agent 计数文案（官方显示「运行中」主标签 + 计数次标签；圆环同形，仅 tooltip 单值取舍）；聚合轮询陈旧（≤一个轮询周期）时两环瞬时同形，取实时通道为真。

### 4.6 文档级全局量的活动视图归属（N-ctx）

- **缺陷**：官方 `ThemePresenter`（vendor `packages/client/ui-layout/src/client/theme-presenter.ts`）把主题投影到**文档级**状态——`html{color-scheme}`（原生控件/滚动条）、`body[data-ds-dark-theme]`（token 调色板）、`--dsh-content-font-size`、一个 `theme-color` meta——且 `dispose()` **无条件回收**它们。chamber 把 N 个实例壳挂同一份文档，每个挂载视图各跑自己的 ui-layout fiber ⇒ N 个 presenter 争夺同一组全局量：隐藏视图（空闲预热）的 apply 重绘可见视图，其 teardown（UI 壳释放）**抹掉可见视图的投影**，把 dsh 浅色默认调色板（`design-platform.css` 的 `body` 块，无属性即浅色）与 chamber 壳的 `:root{color-scheme}` 兜底拼在一起——「浅色界面 + 深色原生 checkbox」到某次 theme/change 或重挂载才自愈。
- **归属规则**：文档级全局量只由**屏上视图**（painted）的实例写。纳入该规则的两条——**主题**（以下各条）与**页面语言 `<html lang>`**——共用同一份「谁在屏上」权威与 producer+projector 模式；其余写入者见下方「同族残留」。App 是「谁在屏上」的唯一权威，经 page-wide chamberBridge 发布（`setActiveSource`/`getActiveSource`/`onActiveSource`，`packages/dsh-chamber-client-core/src/aggregate-store.ts`）；ui-layout fork 的 `document-theme.ts` 按 `ctx.chamberInstanceId` 门控：非屏上视图**不写**文档，变为屏上视图时用最近快照重投影（无需新的 theme/change），teardown **永不回收**文档（全页单例 presenter 交给下一个活动视图复用，retraction 集天然是"上一个 applier 的 token 集"）；屏上来源未发布、或 boot 无 `chamberInstanceId`（官方单壳形态）时**失败开放**为旧的无条件行为。
- **首屏主题样式**。渲染器 `main.tsx` 在外壳 `styles.css` 前依次静态引入 ui-theme 的 `base`、`design-platform`、`scrollbar`、`gradient-shadow-text` 和 `shiki`。Vite 与插件入口复用同一组 CSS 模块，主题在首屏可用。上游 `installThemeStyles` 只维护跟随设备像素比的描边宽度。外壳 `body` 沿用主题的 `--dsw-alias-bg-base`，缺少 token 时回退到 `--bg`。Darwin 窗口的透明背景规则仍优先。
  - **Rejected alternatives**。在外壳 CSS 里用 `@import` 会内联这五份样式，插件入口又输出一份。只在插件激活时加载会让首屏缺少主题 token。
- **兜底值**：chamber `styles.css` 的 `:root{color-scheme}` 与「无属性即浅色」的调色板默认对齐（`light`）；活动实例投影落地后由 `html` 内联值覆盖。
- **presenter 生命周期（本代 pin 新增）**：vendor `ThemePresenter` 新增 `start()`（`MutationObserver(document.head)`，样式安装/替换后刷新 `meta[name=theme-color]`）；页面级单例在**创建时调用一次**、永不 dispose（per-shell start 会得到 N 个 observer 与 N 次 `getComputedStyle`）。回归 `test/theme-presenter-lifecycle.test.ts`。
- **代码落点**：`packages/dsh-chamber-client-ui-layout/src/client/document-theme.ts`（纯投影器 + 单测 `test/document-theme.test.ts`）、`src/client/index.ts`（全页单例 presenter + effect）、`packages/renderer/src/App.tsx`（活动视图发布，`useLayoutEffect` 保证绘制前生效）、`packages/dsh-chamber-client-core/src/aggregate-store.ts`（活动来源事实 + 单测）、`packages/renderer/src/styles.css`（兜底值，源码级钉子 `packages/renderer/test/frame-chrome/theme-fallback.test.ts`）。
- **页面语言（`<html lang>`）归属**：官方 locale 服务的 `syncDocumentLanguage` 在**每个实例壳**的 ctx 里无条件写 `document.documentElement.lang`——激活时一次、之后**每次字典注册**再写一次（`@deepseek-ai/dsh-client-locale` 的 `apply()` → `sync()`），无 teardown、无活动来源判定。N 壳同文档即 last-writer-wins：预热/收割壳的 en（`detectBrowserLocale` 只认已注册语言，`navigator.languages` 指不到 zh 时回落 en——运行形态相关：打包配置按平台拼写裁剪 locales（Electron 打包顶层 = `zh-CN`；历史偏差见 S-47），dev/整包形态可能直接报 zh-CN）会把可见中文文档翻成 `lang=en`；**框架 chrome 也按该属性解析**（`renderer/src/locales.ts`），用户可感形态是「本地实例 / Local instance」在 boot 期间来回闪烁，最终由"谁最后写"决定。
  - **归属规则**：页面语言 = **屏上来源**（App 的 `paintedView`，初值为本地实例）**设置面已敲定**之后的语言；**设置面未敲定期间**的 provisional 永不拥有页面（含屏上来源自己的）；后台/预热壳的任何写入一律被就地回写；切到尚未敲定的来源时保持当前页面语言，等它敲定再切一次（敲定后该实例的**有效语言**才成为页面语言——没有存过偏好时即其仍在用的浏览器兜底值）。
  - **机制**：`renderer/src/page-language.ts`（纯投影 + 页级 owner，带 MutationObserver 兜底）＋ `renderer/src/locale-ownership.ts`（每 entry 上报钩子：读 vendor LocaleFace 的 active，用 `ctx.configForms.get('locale')` 的 status 判「设置面已敲定」）＋ `chamber-entry.ts` 挂载装饰器（`decorateMount` 在 vendor `apply()` **之后同栈**运行，"vendor 写 → 归属器回写"落在同一同步任务、中间不可能绘制；首屏 `register` 与 `registerDeferred` **两条挂载路径**都过装饰器）＋ `main.tsx` 在任何壳 boot 前安装 owner（served markup 的 `lang` 即冷启动值）＋ `App.tsx` 在发布活动来源的同一 `useLayoutEffect` 里发布给它。三处加固：① owner 在**页级全局槽**（`globalThis` 上的 `__dshChamberPageLanguageOwner__`）——frame 与 composite 入口是两个 chunk，重估（HMR）或未来拆构建不得产生第二个 owner/观察者；② 事实带**挂载世代**（`mountGeneration`），退出的旧挂载不能抹掉同 id 新挂载的事实；③ 绑到的 settings scope 与 LocaleFace 一样做**形状检查**，坏形状 fail-open 而不是把异常抛进 vendor fiber。
  - **失败开放**：无 `chamberInstanceId`（官方单壳形态）/读不到 LocaleFace/绑不到 settings scope 时该壳**不参与归属**，其语言永不被采纳（页面停在当前语言，直到出现可归属来源），但页级归属器仍把它的写入回写为当前页面语言（不会闪）；"vendor 行为完全不变"只对**根本不装归属器**的官方单壳形态成立。`registerDeferred` 挂载同样过 `decorateMount`，未来把受装饰 id 移进 `DEFERRED_ROWS` 时不静默失去归属。
  - **既定结果**：设置桥可编辑**非活动**来源的设置，其中 ctx-free 时间戳渲染（`DshRuntimeSection.tsx` 的 `formatTimestamp`）按页面语言（= 屏上来源）取值——"只有屏上实例能拥有页面语言"的直接推论，不是缺陷；要让设置面跟随被编辑来源的语言需另立规则（未采纳）。
  - **被否的替代方案**：**vendor fork 门控**（`dsh-client-locale` 纳入 in-repo fork 并按 `chamberInstanceId` 门控）语义等价、写入点更干净，但该包要进受保护集合与 upstream-touchpoints 登记、每次升级背维护，而 composite 已有同栈挂载缝（`decorateMount`）；**构建期 vendor patch**（`packages/renderer/scripts/vendor-patches.mjs` 加 C9 锚点，在 `syncDocumentLanguage` 里门控 `ctx.get('chamberInstanceId')`）同样更干净，但埋进 vendor 文本重写、锚点是每次升级的常驻成本，仅在观察者回写被证明不够时升级；**只在框架侧解耦**（框架改读来源事实而非 `document.lang`）只消框架 chrome 闪烁、`document.lang` 本身仍错（a11y `:lang`、语言相关 CSS、settings-bridge 的 ctx-free 读取点仍跳），属症状级；**页面语言长期归本地实例**与 05 §4「文档级全局量由屏上视图独占」冲突；**只按活动来源门控、不判"设置面已敲定"** 会让本地实例自己的 provisional 把默认进入闪一次；**继续用 activeView 作页面级发布**——选中即切到尚未揭示的壳会先落目标主题/语言，取消或失败再回退，与「谁在屏上」的单一权威冲突。
- **同族残留（非本节修复面）**：同一文档里其它 document-global 状态被逐实例写/监听，属同一"N-ctx 单文档"缺陷族：①**文档级 `drop` 扇出（已修）**——vendor `ui-attachment` `ComposerAttachments.tsx` 在 document 挂 drop 监听且无 containment/活动视图判定，local 与任一挂载远程同时在场时拖入图片会同时附到两个实例的草稿；已按「按 event.target 归属」落地：两条构建期 vendor 补丁（`packages/renderer/scripts/vendor-patches.mjs` 的 drop-events + ComposerAttachments，按 drop 落点所属 `[data-instance]` 子树 containment，[25](../desktop/25-macos-swift-native-shell.md) §5.7）；②**`document.title`**（机制上仍活着，被主进程冻结窗口标题掩盖）——ui-layout fork deep-import 官方 `AppFrame`，其 `DocumentTitle` 每个壳竞争写/清；

  它**不**并入页面语言归属器（被拥有值是语言，没有会话标题投影），将来归属点是与 `document-theme` 同址的 ui-layout fork（按 `chamberBridge` 活动来源门控）或 ui-layout vendor patch；③**`--dsh-content-font-size` 播种**（vendor `bootstrapFontSize` 读 body 变量）会读到"上一个 applier"的值，下一次投影自愈；④**portal 逃逸（真实缺陷，部分收窄）**——vendor `ui-primitives/Modal`（含 backdrop）与 chamber 的 SettingsShell 都 portal 到 `document.body`，而 `.instance-hidden` 只隐藏视图子树：视图 A 里打开的模态在程序化切换（深链/通知/注册表回落）后仍盖在 B 上；**唯一收窄的是 open-in 的 chevron 菜单**（[20](../desktop/20-open-in-registry.md) §5）：菜单本体是官方 `ui-primitives` `Menu`（portal 到 body），但 N-ctx 归属守卫 `instance-view-guard.ts` 在菜单所属 `.instance-view` 失活（`instance-hidden`/`instance-pending`/`hidden`/`aria-hidden`/断开）时立刻关闭它；

  SettingsShell Modal 与其它官方 portal 面仍未修，同族 `ui-attachment/DropOverlay` 每个挂载中的 ComposerAttachments 各渲染一份（N 层遮罩）。①（document 级 drop 扇出）已按「构建期 vendor 补丁 + 按落点壳 containment」落地：drop/dragenter/dragover/dragleave 四副作用同归属、隐藏壳不再入稿或叠遮罩（25 §5.7，残余见 S-56）；④ 的 portal 逃逸仍未修（任意打开态在程序化切换后盖在别的视图上），其中 `ui-attachment` 的 N 层遮罩已随 containment 消除。

- **跨源切换的文档主题**。页面级 presenter 比较实际投影到文档的配色模式、系统偏好标记、字体和 token。相同投影沿用已有样式。不同投影仅同步写入变化的属性，并撤回新主题缺席的旧 token。单例观察器在样式表变动后仍从实际背景色更新浏览器主题色。同一 Swift WKWebView 在两条 SSH 来源之间交替切换，每组 32 次，字体属性写入由每次 6 个降至 1 个，64 次主题色均与实际背景色一致。**Rejected alternatives** 按主题 id 跳过会漏掉来源覆盖值，revision 在不同来源间没有共同语义。把主题色读取推到绘制后，在双 SSH 的原生对照中增加了切换期帧间隔。 [页面主题投影](../../../packages/dsh-chamber-client-ui-layout/src/client/document-theme.ts) · [主题差分补丁](../../../packages/renderer/scripts/vendor-interaction-patches.mjs)

### 4.7 面板轴（`sidebar.panellist` 的宽态落点）

**契约与 Rejected alternatives 见 [05](../control-plane/05-connection-manager.md) §2「来源级面板轴」**；本节只记实现面与副作用。

- **宽态（两个形态：owning 真身 / 非 owning 回落；后者再分「已发布投影」与「默认组合」两种事实来源）**：入口渲染在该来源自己的 server 头内——`ServerSectionHeader.tsx` 的 `.sourceActions` 动作簇首位（视图选项左侧），随簇静息 `display:none`（hover / 键盘焦点 / 视图选项菜单或搜索胶囊展开才显形；用户裁决「可以接受 display:none 保持静止不可见」）。
  - **owning 来源（本壳 ctx 的真身）**：`server.id === chamberInstanceId` 分支上，每个 `sidebar.panellist` 注册渲染成一个 20px `.actionIcon` 按钮（`PanelHeaderEntry`，`sidebar-root-chrome.tsx`）：`usePanelInfo` 只订阅自己条目的选中态，`sidebar.panel.icon` 工厂绘制 14px 字形，`sidebar.panel.trailing` 工厂挂载注册者的计数，并通过 `aria-describedby` 提供计数说明，点击经 `selectPanel(id)` 转发 `ctx.layout.selectPanel`。
  - **其它已挂载来源（页面级投影）**：每个已挂载壳的侧栏把本 ctx 可见的 `sidebar.panellist` 入口快照（`{id, order, label}`；空数组 = 已挂载但无入口）发布到 `panel-axis.ts` 页面级单例。**每个 server 头按来源订阅**该快照（`useSyncExternalStore(subscribePanelAxes, () => getPanelAxesSnapshot()[server.id])`：未变时返回同一数组引用、React bail out；不放进 section 共用 context，否则后台壳的挂载/面板注册会换 ctxValue 令行/section memo 白算）。header 据此在非 owning 来源头渲染 `ForeignPanelHeaderEntry`（同 20px `.actionIcon`、同 tooltip 形态、**无选中态 / 无 `aria-current`**）。字形来自本仓的已知面板回落字形表（`remote-panel-axis.tsx`：`schedules` → 上游 `TaskManagerIcon` 同一 `IconClockOutlineRegular` 时钟字形，14px = 宽态入口请求的 size、与 owning 真身字形同尺寸；已发布的 `forge-review` 使用分支字形；`im-bots`（上游 IM connector 的 `sidebar.panellist` 注册）使用上游 `BotsIcon` 同一 `IconPaperPlaneOutlineRegular` 纸飞机字形；其它未知 id 不渲染——见下方残余）。**激活门**：点击链第一步是 `requestActivateSource`，故与 header/rail 的激活门一致——托管停机/瞬态（`sourceHeaderActivatable=false`）的来源不渲染外来源入口（其壳可能仍挂载、页面级轴仍发布，但 header 本身拒绝该切换，入口不得承诺）；已发布档不带 `connected` 门，但同样受该激活门约束。点击 = `requestActivateSource(sourceId)` + `requestPanelSelect({ sourceId, panelId })`：目标来源自己的壳在它的 `ctx.layout.selectPanel` 上执行（只在该壳已注册该 id 时；目标壳未挂载时意图存页面级 pending，挂载后消费——注册晚于挂载（first-screen 侧栏 vs extra-row panellist）时意图挂起至注册或 `PANEL_SELECT_INTENT_TTL_MS` = 15s 到期，不因"此刻未注册"被丢；壳释放/换代也不擦在飞意图）。`consumePanelSelect` 把**原始点击时刻**一并交出：壳内挂起、清理回灌与下一次 consume 都沿用该时刻，跨壳换代不会把 15s 上限续期（TTL 自点击起算）。
  - **未挂载但已连接的来源（默认组合回落）**：没有该来源的注册事实可读，按 pin 默认组合（`packages/bundle/web-app/cordis.patch.yml` 无条件挂载 `ui-schedule`）渲染一条 chamber 自有时钟快捷键（label 转录自上游 `schedule.manager` 的 `panel` 键）；点击同样走「切来源 + 意图」，意图挂起至该来源的面板注册到达或 15s TTL 到期（boot 竞态下不会因"此刻还未注册"被丢）；注册不到即随 TTL 静默过期（判定只在面板轴变化时发生，没有独立的「挂载完成」检查点）。**这一档带 `server.connected` 门**（断开来源无法切换，诚实不承诺）；已发布档不带 connected 门、但受上面的激活门约束。
- **rail 态**：分组不渲染，保留上游全局面板字形行（`SidebarRoot.tsx` 的 窄栏有可见图标或 More 时挂载；18px 字形、tooltip、`aria-current` 沿用上游 rail 形态并支持计数角标；`PanelRow` 的上游 wide 半支（16px / title / disabled tooltip）随入口进头部成为死分支，清理时删除而非留作不可达代码）。**宽态**每个侧栏 DOM 内每条**有回落字形**的注册**恰好一个**入口（owning 真身或跨来源回落二者之一；未知面板 id 见下方残余）；**rail 只渲染本 ctx 的字形行**（跨来源入口仅宽态；位置锁：`test/plugin-kernel/panel-entry-placement.test.ts` 与 `test/plugin-kernel/foreign-panel-axis.test.ts`）。
- **侧栏「更多」**。当前来源存在 `sidebar.panellist.actions` 注册时，宽栏在该来源头部显示「更多」，rail 在面板轴显示同一入口。菜单复用官方 `entry-customization` 的浏览与创建插件操作。浏览进入该来源的插件管理分节，创建通过其 Workspace 服务准备草稿。菜单的「取消固定入口」列出当前固定的面板。取消固定的入口保留在「更多」内，可以打开并重新固定。固定状态由每个来源的 ctx 持有，重新创建该壳时恢复默认。切换来源会关闭旧来源菜单，菜单注册撤回时恢复所有入口。
- **PR 行尾**。`sidebar.session.row.trailing` 在本来源的常规会话行标题后内联渲染。Forge 从同一实例读取会话关联 PR 与 worktree 状态，悬停卡经 `sidebar.session.row.hover` 展开详情。
- **可选插件的入口**。IM Bots 的来源头和主面板、Forge 的评审页签及标题、Sidechat 的右栏引导项均随该来源插件注册和撤回。未挂载来源不推测这些入口。文件预览固定走上游 `code.viewer`（只读 CodeMirror，支持文件内查找与复制）；查看器缺失或加载失败时回退纯文本并保留行定位，设置页不提供「启用新版文件预览」开关。
- **折叠只收浏览区**（搜索胶囊 / 来源级 git 提示 / 工作区列表）：入口在来源头内，折叠不隐藏它；折叠钮只有 `aria-expanded`、**无 `aria-controls`**，故不构成「受控区域已折叠却仍渲染其内容」的矛盾。
- **可达性**：owning 来源的入口是其注册真身；其它来源在两种条件下可达——已挂载来源读页面级投影（该来源自己的元数据），未挂载但 connected 的来源走默认组合回落。宽态入口仍要求该来源已进入 App 的 `servers` 投影；来源不在投影时 App 的 `InstanceView`（含侧栏）**整个不渲染**（`packages/renderer/src/App.tsx` 的 viewId 门），不是「只有入口缺失」，rail 轴不受影响（自愈，不设回退轴——那会重新引入双挂载）。
- **断连来源**：owning 来源的入口仍渲染（「注册即在」，**有意不过 `connected` 门**；随头部动作簇 hover 揭示），点开的页面自呈该 Host 的失败态——与其余头部动作的 connected 门不同，是对「断连来源只渲染 header + 状态」的**有意例外**。页面级投影档的键存在即代表该壳已挂载并发布过轴：连接状态**从不回收壳**（`shell.ts` 的 "Connection state never reaps a shell"；[05](../control-plane/05-connection-manager.md) §4.1 keep-all），**链路断连**的已挂载来源仍保留入口（`headerActivatable` 仍为真、可切换），点击只切来源（目标前端自呈失败态）；**托管停机/瞬态**不可激活的来源按上面的**激活门**不渲染外来源入口（只保留 owning 真身）；只有壳释放（手动释放或来源退役）才 `retirePanelAxis` 并退回默认档；默认组合回落档带 connected 门。
- **语言**：owning 条目 label thunk 由该实例自己的 locale 解析（per-ctx）；其它已挂载来源用该来源自己发布时解析的 label（同一页面语言，per-ctx 解析）；未挂载来源的默认回落文案转录自上游 `panel` 键（本仓 zh/en 字典）。
- **形态与已知副作用**：
  - 盒形：宽态入口（两种）都用 `.actionIcon`（20px 命中盒 / 14px 字形 / tertiary 墨色，hover 只变色）；仅 owning 真身用 `.actionPanelActive` 品牌浅底（`.sortActive` 同族 token）。不复用上游 36px `.panelRow` 行几何（该行只在 rail 保留）。
  - 静息不可见：入口与视图选项同簇，不 hover 时不占位；代价是「注册即在」只在 hover / 键盘可达路径上兑现（owning 头自身**不可聚焦**——`sourceHeaderActivatable` 对活动来源为 false；真实键盘路径是恒在且可聚焦的折叠钮：Tab 落到它，focusin 冒泡置位 `.sourceActionsVisible`，再 Tab 进入本条）。
  - **a11y 分组壳的丢失（有意、已登记）**：上游宽态是 `nav[aria-label=panels.label]`（「全局面板」）包住面板行；本仓宽态改为来源头动作簇里的裸按钮（每个按钮用注册者 label 自带可访问名），`panels.label` 只在 rail 的 `nav` 上渲染。同时**选中态 `.actionPanelActive` 也只在簇现形时可见**（旧 `.panelActive` 底色是可静息感知的「当前面板」标记）——两者都是「入口进头部、静息 display:none」的直接后果。
  - **wide↔rail 重挂载**：入口的两个站点父级不同，收起/展开会卸载→重挂（上游是同一元素）⇒ 键盘焦点若正停在该入口，折叠后落回 `document.body`（需重新 Tab）。入口组件无状态，无可见状态丢失；接受，不为此改结构（rail 不渲染 section，单站点方案在本仓不成立）。
  - **跨壳回落的残余**：① 其它未知面板 id（上游后续新增 registrant / 第三方面板）在非活动来源头不渲染，需 pin 升级时补 `remote-panel-axis.tsx` 的字形表或上报待裁；② 未挂载来源的默认组合假设在该实例 profile 关闭 `ui-schedule` 时不成立——点击只切来源、面板不打开（意图被目标壳丢弃），已发布档一挂载即纠正为真实轴；③ 回落入口没有本页选中态（`aria-current` 只在真身）；④ 意图 TTL **自点击起算**（`consumePanelSelect` 返回原点击时刻，壳内挂起/清理回灌/下一次 consume 都沿用，跨代不重置）：激活失败后它在 TTL 内仍可能被同来源一次重激活消费并开面板（每来源一条上限，已接受取舍）；壳释放/换代**不会**擦掉在飞意图（core pending 保留 + 壳清理把本壳未解决的挂起 re-arm 回 core，保留原 TTL、已过期即丢弃）。
  - 位置锁按**源码文本**钉：两种入口都在 `.sourceActions` 内、`cc.sortActive`（视图选项）之前；`ServerSectionPanels.tsx` 不存在且 `ServerSection.tsx` 不含任何面板轴挂载点（本包无 DOM）；「owning 入口不过 `connected` 门」另有一条同文件锁——header 元素到 owning 入口之间无 `server.connected`，且动作簇以无条件兄弟节点打开（含 section 的 header 站点）；跨来源回落档的 `connected` 只允许出现在「无页面级投影」的分支里。
  - `ui-schedule` 的**点击埋点**（上游 `selectPanel` 对 `plugins`/`schedules` 发 `sidebar_menu_click{menu_name}`）**有意未复制**：它是遥测而非 UI 行为，且桌面壳是否上报产品分析是既有开放裁决（既有产品裁决）。若将来要逐字对齐，落点是 `packages/dsh-chamber-client-ui-sidebar/src/client/index.ts` 的 `selectPanel`（实际可达的只有 `schedules → 'cron'` 一条，`plugins` 面板在本仓已迁设置页）。
- **Rejected alternatives**（实现面）：① 36px 面板行挂在来源头与浏览区之间（行高使 section 增高约 38–42px、把入口从头部动作簇割出来，拖拽中点与滚动回退锚都随之位移）——用户裁决删除；② 常驻显示在状态点旁——用户明确接受静息 `display:none`；③ 全局轴 + 分组内双渲染——一条注册两个入口，上游只有一行；④ rail 不显示——丢掉上游「折叠后仍可达」；⑤ 26px 密度变体——本仓明确维持上游 rail 几何；⑥ 只渲染 owning 来源——非活动来源入口不可达；⑦ 跨壳 React portal——两棵 root 的生命周期互相约束；⑧ 对**已挂载的**非活动来源也硬编码单一动作而不读该来源的注册元数据——默认组合写死进侧栏，profile 关掉面板时承诺不存在的面板（未挂载来源没有注册事实可读，才允许默认组合回落）。

**Rejected alternatives（更多）**。全局固定表会把不同来源里的同名入口联动。跨壳渲染 More 的操作会落到提供渲染绑定的来源。按所属来源保存固定状态和执行菜单动作，向其他壳发布可见入口的元数据。

### 4.8 连接可用性投影（链路子态）与断连/重连入口

**事实与派生**：链路子态的事实所有者是 design 27 §3.1/§3.3（`TransportStatusProjection.link`），页面只读、不重算：`packages/renderer/src/host/servers.ts#deriveServers` 用 `packages/dsh-chamber-client-core/src/link-projection.ts#linkReady` / `#linkHealthOf` 派生两个投影字段并进 `serversProjectionSignature` 与按来源投影缓存键——`linkUp`（此刻可对这条传输发起新工作：ready 且链路非 down；local = 可服务的本地状态）与 `linkState`（ready 期子态 `healthy|suspect|down`；null = local/无投影/未 ready）。旧生产者缺该字段按 `healthy` fail-open；托管 dsh 折叠只进 `phase`/`managedRuntimeDown`，**绝不把健康隧道标成 down**。当前自建侧栏只读 `linkState`（与页通道闸的 `linkReady` 同源）；`linkUp` 是桥契约字段（页面级消费/第三方插件），二者派生不 fork。

**呈现语义（侧栏 + 连接页）**：ready + down = **链路不可用，但不是断开**——`connected` 仍为真、壳与聚合快照原样保留（不退役、不释放、不清行）；侧栏来源点按不可用色呈现、相位文本仅 hover/aria（`status.linkDown`），连接页该来源卡片用同档告警色 + 共享 `linkDownHint`（新请求会被快速拒绝、链路恢复自动重试、已挂载页面保留）。`suspect` 仍转发（design 27 I3），呈现上仍是 ready（绿点 / `status.ready`），不把一次非确定性失败谎报成不可用。

**新实例请求的四道门（不新增 wire 字段）**：① **boot 推迟**——`packages/renderer/src/source-readiness.ts#bootDeferralReasonForSource`（`shouldDeferBootForSource` 为其布尔化）在 idle 之外增加「ready + 链路 down」，否则一次注定吃满 503 预算的 boot 白烧；App 用值化来路一次判定并把 reason 随行传给遮罩（遮罩不从相位反推），遮罩按 `deferredBootReason` 分支呈现「链路不可用」+「重试」（`retryView`：即时再验证 + 复位重 boot；**不是**「连接」——传输相位仍 ready，不存在可连接的断开态），App 的 boot 推迟集合只喂**原始** transport 投影的相位（`deriveServers` 的 `?? 'idle'` 折叠值不是手动断开证据）；② **投机预热/收割**——候选过滤用 `linkReady`（ready 且非 down），down 链路的新请求被代理快速拒绝，预热/收割只会白烧 503 预算并占唯一后台槽；③ **覆盖层重试**——遮罩动作与失败覆盖层共用 `retryView`（探测 + 隧道再试 + 令牌递增），链路 down 的文案与动作不得承诺「连接」；④ **聚合拉取/陈旧 watchdog**——`packages/renderer/src/transport-source.ts#partitionSourceReachability` 只把 connected ∧ `linkReady` 的来源放进 ready（刷新计划、watchdog 有界列表对账、降级视图修复与权威 ladder、已挂载 push 的 ready 守卫同源），ready + down 的两桶都不进、**不落 not-connected**（不剪快照、不清 runtime facts、不退役，保持「链路不可用 ≠ 断开」），恢复后按 ready 边沿补拉；`suspect` 照常放行。

**状态接收**。推送与单来源快照写入同一 store，写时检查当前行的传输方式、来源生命周期与序号。带版本的状态按注册行 `statusOwner` 拒绝其他实例化周期的结果，同一 owner 只接受更高 revision。旧桥没有顺序字段时，读取仍校验请求发出时的来源身份和期间的状态更新。[传输状态与页面恢复](../control-plane/27-network-io-resilience.md)

**断连状态与重连入口**：`idle` 只是观察相位，「本会话手动断开」的语义由宿主意图事实决定（design 05 §7.8）；自动连接被宿主意图抑制的行保持 idle，打开该来源不启动 boot（值化裁决 `bootDeferralReasonForSource` 对 idle 返回 manual-disconnect；App 的推迟集合见上条），遮罩呈现「未连接」+「连接」——`连接` 走显式 IPC `desktop_ssh_connect`（先清意图再 connect，与设置页 Connect 同一入口）；切换来源经当前来源恢复入口检查传输状态与自动连接意图，**绝不**顺手连接 idle，因此「手动断开不被自动触碰」只靠显式动作守恒。侧栏该来源点按 idle 灰点呈现（05 §2.1）。

**Rejected alternatives**：① 把 down 当断开（清壳/退役/剪 durable）——链路是 ready 期子态、transport 仍在，断开语义属于 phase，混淆会让一次网络抖动释放温壳并清掉通知账本；② 在 renderer 重算链路阈值（再判一次 probe 失败次数）——第二套策略/第二时钟，事实所有者是 design 27；③ 新增「链路」wire 字段——`TransportStatusProjection.link` 已是既有投影且旧端 fail-open 兼容，按 17 §10.7 的加法字段策略可行，但需动三镜像与旧端解释面、且救不了同机制迟到；④ 覆盖层对 down 也给「连接」按钮——传输相位仍 ready、没有可连接的断开态，点了只会空转（正是本次用「重试」取代的形状）；⑤ 预热不排除 down、靠 boot 失败自愈——白烧 503 预算且占唯一后台槽；⑥ 聚合可达性两分 ready/notReady（down 落 not-connected）——not-connected 重置会清聚合快照与 runtime facts、退役来源，违反本节「链路不可用 ≠ 断开」，故三分且 ready+down 两桶都不进；⑦ 仅凭传输方式和接收先后判断归属——同 id 的旧结果可以晚于新状态抵达，页面须比对来源状态的 owner 与 revision。

### 4.9 会话已读/未读标记（`uiSession.sessionStatus`）

侧栏会话行菜单提供「标为已读/未读」：各挂载壳在 `reading-seat.ts` 发布来源的已读基线是否就绪，菜单打开时订阅对应状态。没有就绪基线时禁用该项。写入走所选来源的 `sessionStatus/mark`，已读水位由宿主校验。`completionUnread`/`completionFailed` 的读取来自本代 pin 的 covered `ui-session-status` 行，失败事实的呈现档（`.stateFailed` 红点 + `data-chamber-session-failed`）复用同一行状态链；`failed` 字段已是 client-core 正式行字段（`derive.ts` 第 7 参 `statusFailed` / 行 `failed?: boolean`），呈现档直接消费，无窄 cast。N-ctx ack 偏差（隐藏壳 document 级读确认）由 design 19 §3 登记，不 patch 上游。**与修正臂的一致性**：菜单方向读**合并位**（官方 `completionUnread` ∪ App 修正臂）——只由臂点亮的行也必须出现「标为已读」；已读写回成功后侧栏经 `chamberBridge.reportSessionMarkedRead(sourceId, sessionId, server.sourceFingerprint)` 上报显式用户已读事实（携带行菜单渲染所用的聚合来源代），App（`use-notifications`）订阅后先与该来源**当前发布代**的 `sourceFingerprint` 比对（旧代迟到回执不得清新代同 id 的臂），再 `clearSessionArm` 清该行臂（行键控、幂等），否则「点击已读后红/蓝点不消失」；未读方向不上报。`completionFailed` 与 `completionUnread` 一样是**渲染事实**：`failed` 已进入 `runtimeReportSignature` 的两条行编码（身份与投影路径都签 `f`），failed-only 变化必须重新发布（红点/文案收敛）。**被否方案**：① 用 vendor `acknowledge`/document 级读确认承担标记——N-ctx 一文档多壳下会把隐藏壳的 `current` 误认作已读（§4.1 的偏差），且动作词表只有 acknowledge；② 每壳本地维护 reading 座席、不发布页面级——跨壳行菜单与待办无法同拍，隐藏壳写回会成为第二权威；③ 改上游 `sessionStatus` 契约加公共 mark wire——私有缝合面（`handleSessionStatus`）已存在，加公共 wire 会扩大上游面并需逐 pin 追踪；④ 菜单方向只读官方位——臂行会显示「标为未读」，点击只写宿主记录而点仍亮（同族死动作）；⑤ 不建页面级事实、让 mark 顺带请求打开会话——打开是另一条意图（§2.2），会把「标记」变成视图切换。

## 5. 已知取舍与开放项

- **窄窗 drawer：采用上游帧的声明/交互语义最小面，不做产品化**——帧宽 <768px 时 vendor `AppFrame` 把侧栏改为覆盖层（`data-sidebar-drawer`/`drawerMask`、center/rightbar `inert`、`shell.leading` 重新挂载）；仅当前显示的来源将已展开的 `drawer` 注册到文档模态栈并声明 `aria-modal`。隐藏来源保留抽屉状态，避免拦截新来源的 Escape 和焦点。侧栏 fork 接收 `drawer` 并补齐模态语义（`useModalLayer` 关闭路径、`role=dialog`/`aria-modal`/`data-shortcut-modal=sidebar`、关闭后焦点回 opener），快捷键 `modals:['sidebar']` 放行其它模态。被否方案（判据 = 是否与 vendor frame 的 inert/mask 语义相容、是否超出 pin 升级范围）：①CSS 反向覆盖回旧的内联侧栏——与 vendor frame 的 inert/mask 相冲，窄窗会留下「主区已 inert、侧栏却内联」的死区；②完整产品化（重设布局/宽度记忆/移动端入口）——超出 pin 升级范围；③只接 `drawer` 属性不做模态层——窄窗没有 Escape/外点关闭路径，只能靠快捷键退出。残余：①drawer 内 `newSession` 的 darwin 填充未镜像上游 `:where(.root:not([role='dialog']))` 门控（Swift 锁步要求带 vibrancy 的裸选择器）＝纯视觉差异（已知边界）；②**关闭态内容不保活**——vendor 让关闭的 drawer 继续持有展开内容（`wide = drawer || …`），本 fork 的 collapse settle 会卸载宽内容改渲 rail，故每次重开 drawer，浏览区局部状态（滚动位置）重置；要保活只需把 collapse 的宽判据补上 drawer（vendor 是 `wide = drawer || …`，本 fork 是 `wide = !collapsed || !settled`），代价是窄窗常驻宽子树——本版不取，登记为残余而不是产品化改造；③store 的两处窄窗分支（`selectPanel` 在 <768 清零 `narrowExpanded`、`setViewportWidth` 同时看 768 与 1024 两个断点）是 chamber 侧镜像，行为用例见 `packages/dsh-chamber-client-ui-layout/test/layout-store.test.ts`；④导航座席文案在本壳里改写为「侧边栏」/`Sidebar`（vendor 为「导航」/`Navigation`）——该座席在本壳承载整个侧栏而不只是导航列表。
- **左栏扩展**。上游 `ui-workspace` 声明 `sidebar.workspaces.header.action`，保留 `exec-host.add` 注册能力。自绘左栏不渲染远程目录入口。启用 Forge 后，`worktree-ui.row` 可在 `sidebar.session.row.hover` 提供工作树信息。Forge 仍由用户选启。
- **右栏预览**。保留 PDF 和 Office 转 PDF 的失败页提示。上游 `PdfPageNoticeAction` 分别挂到 `sidebar.right.tab.document.action` 和 `sidebar.right.tab.document.office.pdf.action`，只在当前标签有渲染失败的页面时显示。复用上游预览能直接读取标签内的页码，避免在外层重复统计。
- **Edit workspace / 多文件夹入口**：自绘侧栏只保留行内重命名，不新增上游 `workspace.edit` 菜单与 `EditProjectDialog` 入口；保留第 4 个目录洞 `workspace.dialogs.directoryFlow` 与 workspace Remote 兼容，环境编辑由上游会话面板承担。**被否方案**：把上游 `workspace.edit`/`EditProjectDialog` 直接接入自绘侧栏——需要同时补齐来源绑定、多文件夹/环境身份语义与拖拽/焦点行为，未排期前不扩产品入口。接入条件见 [TODO](../../progress/TODO.md)。
- **置顶（pin）**。行菜单和悬停钮通过宿主执行 pin/unpin。置顶块顺序由 §3.4 的来源偏好管理，取消置顶后会话回到其原账号位置。
- **归档筛选（`archivedFilter` 三态）**：见 §3.4；管理器（[24](../plugins/24-archived-session-cleanup.md)）仍是批量维护面，purge 是其独有能力。
- **flat 单列表（per-source）**：该来源一条平铺列表（伪账号替换分组列表，不渲染工作区表头），manual 走 `flatOrder[sourceId]`、updated 走 `flatAccountKey(sourceId)` 哨兵账号；会话拖拽只写本地账号、不发 wire（上游 flat 账号同规则）。**不做跨来源平铺**（拒绝项见 §12）。
- **按工作区树（家族优先）**：上游 `owningParentFolder` 的已注册父目录前缀嵌套（共享父路径不解析唯一父级，相关行保持同级）；派生 checkout 行的显示父级取它 main 的父级，家族不被拆开（[08](../plugins/08-git-worktree-plugin.md) §3.3 连续家族不变式）；无 git 家族信息时退化为纯前缀。树只改缩进不改序：同级顺序仍由 wire 序与家族约束决定，父组折叠只隐藏自己的会话行。
- **来源级会话选择**。构建期补丁把官方 `dsh.sessions.current` 存储键按来源代理前缀及来源指纹分开。侧栏依旧从对应来源的运行时事实读取 current。无有效选择记录时的 blank fallback 归打开流程，上游 scope 负责替换持久化改键补丁。 [打开与回声](../control-plane/05-connection-manager.md#221-打开意图工作区回声与会话回声) · [上游 scope 待办](../../progress/TODO.md#1-n-壳宿主下持久化-selection-需要按-shell入口作用域)
- **完成未读对齐的明确放弃**——下列能力是「官方位唯一权威」的代价，逐条登记（判定/生命周期与上游相同，偏差只在呈现）：
  - **reload 丢臂、宿主重启全清**：官方位在宿主 reading records（宿主内存）：页面 reload 经 `sessionStatus/follow` 的 baseline 重取、官方位回来；修正臂是页面内存，reload/重启即空，且只覆盖隐藏来源 current 行与无壳来源——这些行要等下一次完成边沿才重新武装。宿主重启清空全部 reading records（官方位与臂都无）。chamber 没有 durable 账本，也不做任何恢复或播种。
  - **未挂载来源的官方完成位缺席**：无 ctx 即无官方 `completionUnread`（「正在阅读」的解除语义也只存在于挂载 ctx）；受控的**判定侧读回退**——facts-only provenance 的来源由修正臂按逐行 host 运行边沿补蓝点、facts 候选补完成通知（§4.1/§4.2、[19](./19-notifications.md) §3.2/§3.5），只在**无 ctx 上报**时生效。
  - **未读 = 注意力模型（返回即清，不设 ack）**：有壳来源的蓝点在来源重新进入注意力（attended = painted ∧ pageForeground）且该行仍是其 `current` 时清除——点是在离开注意力时武装的，因此「离开后完成 → 回到前台看到该行」即已读，不需要点击/确认动作（ack 被否见 §9 #14）。
  - **facts-only 已知边界（登记不改）**：无壳 provenance 没有 `current` 可判——readIntent 例外不看前台（painted + 应用不在前台时打开行完成不武装）；已武装的新臂在来源成为 painted 后没有「回到前台」自动清除（只能点击/离表/重跑）；运行位/环、待办与徽标同取聚合投影（未挂载来源为 30s unary 兜底），完成边沿在 facts 侧 ⇒ 蓝点可能晚 ≤1 个轮询周期出现（三面同步延迟，非分叉）。
  - **手机读不清桌面**：跨端读回执（`read-watermark`、gateway `POST /chamber/session-state/read|read-all`）不存在；桌面点/角标只由本端阅读解除。
  - **没有「全部已读」入口**：来源级批量已读（桥/菜单/文案）不存在。
  - **facts 水位不参与武装**：observer 域 `completedAt` 不武装未读（无水位、无播种、无时间域概念；facts 只服务通知候选与渲染）；无壳路径的 `beforeBaseline` 支也只用 host 运行边沿 + status 首发位，不引入 observer 戳。
- **有壳来源在 shell 首次观察之前的完成仍无官方位**（与上游相同）：官方位只在已挂载 ctx 里产生。该窗口只在**没有 facts 载体**时才是完成的盲区：P2a 镜像 / P2b 观察者与挂载无关，被观察到的 host 运行边沿 + facts 候选可补完成点与通知（§4.1/§4.2）；采样粒度之间起止的短任务仍可能漏（P2b 30s 基线、poll 档一个周期，19 §3.5）。空闲预热仍保证连接后尽快挂载。「不做轮询级完成推导（10s 粒度会漏掉更短任务）」仍是官方位的边界：无壳完成点来自 host 运行边沿，不是轮询采样推导。
- **修正臂跨断连冻结**：上报事实（runtimeFacts）断连即清（generation 级），修正臂在无上报时冻结（不武装也不清除）——断连期间该来源无行可显示，也不会有新完成；重连后按新上报重新对账。官方位照旧留在宿主 reading records（页面重连后按 baseline 重取）。无壳路径同规：facts 降级窗口保留行 + `stale` ⇒ 只冻结武装、保留边沿记忆；桥面上报撤回（`report === undefined`，facts 载体未换代）只清壳轨、保留 running 记忆与 facts 轨（§4.2 分域）；真正换代/退役由 `withdrawSource` 缺省 `scope='all'` 删 running 记忆与观测状态、撤回账本易失轨，**臂表冻结不误清**（§4.2）。
- **保留的呈现偏差**：Dock/任务栏红气泡与桌面通知是 chamber 独有（上游无对应物），角标 = 官方位 ∪ 修正臂的投影 + 行脸的呈现位（运行中/pending/goal/子代理压制同源，19 §3.7）；品牌蓝点与 14px pending 徽标同 §4.3。
- 结果标题滞后 / 聚合错误源隐藏搜索 / rail 无搜索：接受（§1.2）。拖拽无 touch/键盘：已知限制（官方亦然）；拖拽乐观重排不设回滚：pull 模型自愈 + inline 错误，接受。

- **拖拽边缘滚动/搜索 reveal/快捷键桥已知边界**：拖拽边缘滚动不接 `prefers-reduced-motion`（与上游原生 DnD 一致，touch/键盘排序仍不支持）；搜索定位可把窗口放大到目标行，窗口增减沿用列表行位移动效。定位完成后保留扩大的窗口，用户收起时清除该组的历史水位，按当前会话和实时注意力重算。输入新非空查询会取消该来源尚未完成的定位。目标行在 `scrollIntoView` 后立刻 ack；reveal 未消费时 `use-view-selection` 跳过 outgoing anchor 并取消在途 restore（该跳过只有源码锁，无行为测）；会话行统一设 `tabIndex=-1` 供程序化聚焦，Tab 序与焦点归还留给会话行 Tab 可达；page shortcut 的 focusRequest 以 `focusRequestAcknowledged` 一次性消费，hidden/remount 不重放；shortcut bridge 只覆盖 `session.search`/`workspace.add`，`session.new`/archive 等的 page-level 输入门与 `openLocal` 消费无反馈仍归 TODO U3，vendor inject face 缺失、读失败或快照字段类型不符时隐藏键帽；closeAdd 失败后 add 永久降级（直到 vendor store 换代或壳重挂），且不会重放卡住的 addRequested。

## 6. 验证门

- 判据与执行见 [gui-acceptance-checklist.md](../../checklists/acceptance/gui-acceptance-checklist.md) 与 `scripts/gates/runners/run-checks.mjs`（门清单单源 = `scripts/gates/registry/gate-surfaces.json`）。
- **上游对齐判据**：以下对齐面仍是契约（判据见该包测试）——归档动词在行菜单，另有同一动词的行内悬停钮（§7「行内操作」）、全包无原生 confirm、workspace 删除是官方 `Modal` chrome（含对话框内 `role="alert"` 失败行与「仅成功才关闭」）、**同一时刻至多一层 chamber Modal**（见下）、completed 走 chamber 品牌蓝点（官方 `done` 绿点因与来源头连接点同 token 被否）、行窗口是双向 disclosure、行菜单 `closeOnPointerLeave` 且 `compact`、`{name}` 参数化可访问名（pin 的行钮按上游用行菜单长名，是这条政策的**有意例外**，判据在 `test/session-rows/session-row-actions.test.ts`）、**pin 面形态与行级漏斗**（同文件：座席顺序 100/200、静息标记的稀疏集合事实、`pin` 行错误键、in-flight 守卫与 toggle 方向）、上游 pin 形态/座席/文案/线协议的源码 lockstep（`test/session-state/vendor-session-fact-contract.test.ts`）、`data-git-action` 属性钩子（`:disabled` 在方括号之外）；行为面单测在函数旁边（`test/session-rows/session-row-window.test.ts` 的 disclosure 窗口、`test/plugin-kernel/panel-source.test.ts` 的 `createSnapshotStore` 投影与通知纪律、`test/plugin-kernel/foreign-panel-axis.test.ts` 的跨壳发布/回落与一次性 selectPanel 意图）。
- **同一时刻至多一层 chamber Modal**。上游 `Modal` 每个实例都在 document 监听 Escape，键盘仍能到达遮罩后的部分控件。由 [sidebar-root-dialogs.tsx](../../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-root-dialogs.tsx) 的 `otherChamberDialogOpen` 统一检查工作区删除、归档管理器、单条活动会话归档、整个工作区归档、会话重命名与添加工作区。打开时同步占用，关闭后释放，防止同一次 Escape 关闭两层。

## 7. 样式定稿

- **Token 契约**：状态色 `--dsw-alias-state-{success,warn,error,business}-primary`（completed 点 / connected 徽标、pending 点、错误文本）、运行中点 `--dsw-static-deepseek-450`、搜索胶囊 focus 边框 `--dsw-alias-brand-primary`、折叠 chevron `--dsw-alias-label-caption`、来源头底色 `--dsw-specific-sidebar-fill`；不存在的 `--dsw-alias-accent/success/danger/input-fill` 一律不得使用。
- **来源 accent**：每元素 `--chamber-source-accent` 承载远程来源 hue（柔和色板 `hsl(hue 34% 61%)`；本地省略、回退默认 ink），用于来源头激活左内边线与 rail 活动环；**workspace 组 chevron 不取来源 accent**（workspace 图标自带确定性 accent）。**来源头身份圆点已移除**（折叠字形 accent 承担身份；rail 点保留）。
- **workspace 图标 accent**：workspace 头行内联 `--chamber-workspace-accent`（`.foldToggle` 基色/hover 同取，图标 currentColor）——色相 = `(serverId, 家族种子)` 哈希 × 137.508 黄金角步进 mod 360，明度 56/61/66%（第二哈希抖动）；家族种子 = `repoKey`（worktree 与主检出共享色相，改名不漂移；`mainWorkspaceId` 仅作无 repoKey 回退），worktree 饱和 21%、主检出/普通 workspace 34%；未分组桶无 accent 回退 caption ink；来源首个 git 快照发布前不渲染 accent（默认 ink），`isSourceGitFlagsLoaded` 后整源一次性落定。纯函数 `workspaceAccentStyle`（`packages/dsh-chamber-client-core/src/derive.ts`）；无自定义、无持久化、**与选中态无关**（当前会话指示由 session 行官方 selected tint 承担）。
- **当前会话高亮**：session 行 = 官方 `.sessionRow.selected` 的浅 `interactive-bg-hover` 色调（无 inset 阴影、无深色调、无标题加粗）；所在 workspace 组无底色、图标色恒定；两组高亮永不相邻融合。
- **打开意图在途 ⇒ 不投影"非请求中"的 current**（05 §2.2.1）：来源还有在途 `openSession` 且其投影 `current` 不是请求会话时不投影 `runtimeFacts.current`（`projectableCurrent` 纯函数）——消除「切远程会话先闪一行高亮」；**幂等重开保持高亮**。
- **回声工作区行**（05 §2.2.1）。创建后用宿主 ID 立即显示新行，收到该 ID 的权威记录时交接。同路径只有一个候选工作区时才原位替换临时分组。树视图对 Windows 分隔符和目录末尾斜杠做归一化。最近父目录对应多个工作区时保留顶层行，避免按列表顺序猜测父级。
- **排版**：字号下限 12px；会话标题 13/18（官方 14px，此为多来源密度折中）。**墨色 = 两级**（官方是常驻 `label-primary` 无 hover 覆盖，本页不取）：会话行标题静止 `label-secondary`、行 hover 转 `label-primary`（`.sessionRow:hover .sessionTitle`），搜索结果标题与待办条带同语言（`.todoRow` 自带次级墨色、`.todoRowTitle` 随行两级）——只按官方常驻主色时行 hover 只剩极低对比底色 wash，卡片出现前读不到反馈。**这是对官方的有意偏离**；搜索结果与结果行的 12/18 字号、结果行几何仍归 §1.2 待决。来源身份点 8px（**仅 rail**）；session 行首为固定 10px 状态槽（常态空）。**行几何**：圆角 8px（来源头/workspace 头/会话行一致）。
- **New Session 行（`sidebar.session.action` 的 HOC 装饰层）**：行容器 `.newSessionRow` 宽态横排（`display:flex`、`align-items:center`、`gap:6px`、`margin:0 2px 12px`），折叠态纵排（`flex-direction:column`、`align-items:flex-start`、`gap:4px`、`margin:0 0 12px`）；行内 `.newSession` 取 `flex:1 1 auto` + `min-width:0` + `margin:0`，38px 高、圆角与配色不变（`.collapsed .newSession` 仍是 `flex:none` 图标钮）。渲染器的 HOC 出口在行与内容之间放**无盒**的 `display:contents` 锚点（`[data-slot='sidebar.session.action']`），故动画/揭示类选择器按上游口径命中锚点的子元素、不写裸 `.newSessionRow > *`。**不搬**上游的 `railIn` 入场动画与 `[data-windows-titlebar]` 行偏移规则（本仓无 `railIn` 类，Windows 腿冻结）。**macOS 出货形态折叠后列宽为 0**（vendor `ui-layout` 的 `AppFrame`：darwin / 窗口标题栏形态 / drawer 折叠列宽均为 0），该行只在展开侧栏出现；折叠纵排规则保留给折叠列宽非零的形态（非 darwin 且非窗口标题栏、非 drawer）。上游 `HeaderLeadingControls` 的 `shell.leading` 单席同样不装饰。
- **搜索胶囊**（§1）：`border-l4` 发丝边（= 官方 `.searchExpanded`；胶囊体 r-md、无填充）+ `:focus-within` 品牌墨色边框（官方 primitives `Input.module.css` 的 `.wrap:focus-within` 是 `state-business-primary`，本仓用 `brand-primary` 墨色，属登记的视觉档位）；`maxLength` 取 `SEARCH_QUERY_MAX_CODE_UNITS`；30s 调用方 abort；结果分支优先于 aggregateError。
- **未连接来源呈现**：搜索入口按 `connected` 门控；状态徽标语义见 05 §2.1（色点/转圈枚举、重试折叠为稳定「重连中」、相位文本仅 hover/aria）；状态槽居来源头右端、hover 时被搜索/新建会话簇替换；全部断开时保留各来源分组、空态为列表底部一行；断连即清空该来源搜索状态。
- **行内操作（图标化 + 悬停替换）**：workspace 组头 = 新建会话钮（官方 new-chat 字形 `IconNewChatOutlineRegular`，16px 默认）+ 官方 16px 横排三点 kebab（重命名、满足 §3.4 条件时归档所有会话、删除，`Menu` portal）；横排省略号按官方 16px（不旋转 90° 成竖排 14px），`.actionIcon` 20×20 命中盒不变。**动作簇间距**：统一走图标节奏 **4px**（`.rowActions` 与 workspace 头自身），不取官方 `Rows .rowActions` 的 12px（只描述无 git occupant 的两项簇，含 `.headerGit` 的三项簇会被切成 4px+12px）；`.headerGit`/`.sourceActions` 的 4px 出自命中盒 pass。**孤儿行例外**：`.orphanCleanup` 是**常驻**（不在 `.rowActions` 内、不吃 hover 揭示）的 20×20 `.actionIcon` 垃圾篓，静息取 `state-warn-primary` 墨色（与 `.orphanBadge` 同一条告警语言）、hover 交 `.actionIconDanger`；只在 **orphaned 且 isWorktree** 的真实 workspace 行渲染（`!ungrouped && !synthetic`，与头内其它控件同门）——worktree 行没有 kebab（[08](../plugins/08-git-worktree-plugin.md) §3.2），且工作树记录消失后 Git occupant 不再挂载（`SidebarWorkspaceGitLine.tsx` 读到 `gitFactsForWorkspace` 为空即整块 `return null`），它是该行唯一的显式删除动词，因此**不得**收进任何 hover 揭示。旗标历史缺失（记录已 prune 之后的冷启动）时 `isWorktree` 回落为 false，本钮不渲染、该行按普通 workspace 形态带 kebab，入口不丢；Git 来源整轮失败期间的入口缺席是已登记残余（08 §6.4）。细节与被否方案见 §11。
  session 行簇 = **置顶/重命名/分叉/归档四项菜单的 kebab** + **独立归档钮** + **独立置顶钮**（上游 ui-workspace `session-actions/ArchiveSession.tsx` 的 `ArchiveSessionRowButton` 形态移植：同一簇里 kebab 之后的第二个成员，`IconArchiveOutlineRegular` 14px / 20px `.actionIcon` 命中盒、tooltip 用上游键 `actions.archive`（`side="bottom" align="end" delayMs={500}`）、无障碍名按本仓行级政策**参数化行名**（`action.archive.aria`；上游同座席用的是行菜单同款泛化名，本仓记为有意分歧——菜单项仍是 `menu.archiveSession`），点击走既有两段式归档出口（标题随行传入）；

  归档筛选落地后（§3.4）归档行随三态进投影，该钮与 kebab 归档项在归档行上**翻转为「恢复」**（官方 `workspace/unarchiveSession`，图标/文案/aria 同步切换，即上游同文件的 unarchive 半支）；kebab 里的归档项保留（快捷方式入口）。**pin 面**（上游 `session-actions/PinSession.tsx` 的两个入口 + `PinnedIndicator`，见 checklist §4.6）：菜单项 order 100 = 菜单首项（键 `menu.pinSession`/`menu.unpinSession`）；行悬停钮 order 200 = 归档钮之后的最右成员（tooltip 上游短名 `actions.pin`/`actions.unpin`，无障碍名**照上游**用行菜单长名——行名参数化只留在归档钮上；

  14px 实心/空心双字形）；静息标记 = 上游 `PinnedIndicator` 形态（非交互 `role="img"` + `row.pinned` 双名 + 14px 实心针，`.pinSlot` 跟齐本仓动作盒 20×20、caption 墨色、**不另加左边距**——间距由本仓行的 6px gap 供给；对照上游 16×20 + `margin-left:6px`，两处差异都只源于本仓行结构，已登记 checklist §4.6），落在状态槽之后、与状态槽共用同一条 hover 换出规则——复现上游「静息标记与悬停钮共用行右缘同一格」的替换语义（盒宽跟齐动作盒使 hover 换入不跳字）。**置顶分区**：置顶行领跑所属分组、树节点与 flat 列表（上游 `sectionMembers` 语义，`pin-partition.ts`）；manual 块内按宿主「最近置顶在前」，updated 保留本仓 account 序；

  `pinSetKnown !== true`（老宿主形状 / unary 兜底）时无置顶块（blank 占位行仍提前）、标记不出现、动作按 pin 方向出（宿主 pin 幂等，重复 pin 无害；反向才会造成假断言）；块内拖拽与账号写入未做（§5）。会话与工作区行可用 Tab 聚焦，键盘焦点、悬停或菜单展开时显示动作簇。**添加工作区** = 来源头部按钮（官方 project-add 字形，与搜索/排序成簇、悬停替换连接状态槽，胶囊展开时簇保持可见）；文案在 aria 与**官方 `Tooltip`**（来源头内建动作——簇首的每条 `sidebar.panellist` 入口、排序菜单、添加工作区、搜索、归档管理器——由原生 `title` 换成设计系统 Tooltip，形状串 `side="bottom" delayMs={500}`；

  workspace 新建会话钮的 label 用官方的独立键 `actions.newSession`（zh「新会话」/ en "New session"，不共用 `session.new`）；行与状态槽仍原生 title）。替换为真正 display 交换；kebab 展开或**键盘焦点（Tab）**期间行操作保持可见（`.rowActionsVisible`）；行内图标按钮全量 reset（`appearance:none`/`outline:none`/grid 居中，focus-visible 用 brand 自绘环）。
  **行菜单**。会话和工作区行通过右键、Shift+F10、菜单键或省略号开启上游上下文菜单。会话菜单按置顶、重命名、读标记、分叉、复制 ID、归档分组，归档行展示恢复。目标绑定所选行的来源与实例指纹。菜单打开期间跟踪该来源的投影和已读基线。来源头的视图选项通过显式激活打开 `compact` 菜单。侧栏折叠、来源离开屏上或锚点消失时撤销菜单请求。设置页服务器下拉是自家 markup：`padding:7px 10px`、13px、行框 18px，圆角/背景 = 官方（item r10、列表 r20 + `bg-layer-3` + elevation）。
- **图标钮命中区 = 视觉盒**：小于 24px 的六个图标钮（`.actionIcon` 20 / `.searchButton` 20 / `.searchClear` 18 / `.foldToggle`、`.sourceFoldToggle`、`.railDotButton` 16）连同 `.sourceActions` 4px gap：**命中区就是视觉盒**。外扩命中区会压窄按钮与行边缘之间的可命中带，增加浏览器只派发原生 `pointerleave` 的机会。行预览、标题滚动和按钮提示直接处理原生离场，按钮尺寸见 [侧栏样式](../../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-chamber.module.css)。代价：24px 目标尺寸重新成为本模块偏差（[24](../plugins/24-archived-session-cleanup.md) §13 第 17 条、[08](../plugins/08-git-worktree-plugin.md) §3.2）。**簇间距**：`.rowActions` 4px 与 footer 4px 保留；`.sourceActions` 与 `.headerGit` 2px。**rail**：只回退该 pass 加宽的 `gap`（16→12px），点按钮自带 `margin: -4px 0` 保留 ⇒ 20px 点距 / 12px 可见间隙；**不要只删 margin 不改 gap**（点距会松成 28px/20px）。小图标钮圆角 = `--dsw-radius-xs`（=4px，官方 rows 图标钮角色值；官方 WorkspaceBrowser 的 28px 搜索钮与 24px 清除钮用 r-sm=8px，本模块因回退到 20/18/16px 视觉盒而用 xs；`.railDotButton` 是 8px 点的无圆角热区，不声明 radius）。
- **会话行窗口与展开条**：工作区标题行省略会话总数，展开条显示列表当前隐藏的会话数，临时占位行不计入。每个 workspace 只展开前 N 行（`sessionRowWindow`），其余由展开条揭示；与上游的**配额语义差异**（登记见 §3.4 的 B9）：上游把 blank/running/有存活子代理的行排除在空闲配额之外（运行中的行永不被折叠），本仓按位置窗口（首个窗口 + 当前行），第 N+1 行若在运行会落在展开条之后；展开条用官方 `sessionOverflowButton` 几何：28px 高 / r8 / `0 12px 0 26px`（左内距取会话标题列 26px，官方 28px）/ 12px 字 / hover 次级色。展开条是**双向 disclosure**：`aria-expanded` 报告状态，展开后同一控件给出 `sessions.collapse`；隐藏计数由与展开位无关的 `sessionRowDisclosure` 窗口算出（按展开后的 hiddenCount 决定去留会使点开一次再无收起入口）。
- **悬停卡片**：workspace 头与真实会话行悬停显示卡片——workspace 卡 = 标题 + 展示路径 + 绝对创建时间（上游 `WorkspaceHoverContent` 逐字：`path` 与 `Date.parse(createdAt)` 进投影；创建时刻非**有限数**（`undefined`/`NaN`/`Infinity`）不挂卡——`hasCreationFact` 门：合成 ungrouped 桶没有创建时刻，而 derive 对不可解析的 wire 值做**稀疏写入**（`''` 的 unary 兜底 cwd 派生组不产出 `NaN`），第二个写入点仍由有限数门兜底，否则逐字的 `createdLabel` 会画出「NaN年NaN月NaN日」），点卡片复制 cwd；展示路径为**绝对路径**（官方在宿主给出 home 时缩写；本仓**选择**绝对路径——`dsh-api-remotes` 的 home 事实可达，非外部约束，收敛记录见 `TODO.md` A§15.2）；会话行卡 = 标题 + 相对时间 + 状态点列表 + 复制标题按钮（blank 行不显示时间）。开卡 dwell = **800ms** 单源常量 `ROW_CARD_OPEN_DELAY_MS`（`server-section-model.ts`，行/工作区头两处消费；上游行内值同为 800，`RowHoverCard` 机器默认 500 = vendor `HoverCard` 默认值，C15 仍锁 500 对）。disabled = 菜单打开、拖拽中或行内重命名进行中（`menuOpen`/`sessionDrag`/`workspaceDrag`/`serverDrag`/`renamingThisWorkspace`）。
  - [侧栏预览卡](../../../packages/dsh-chamber-client-ui-sidebar/src/client/RowHoverCard.tsx)通过 [hover-intent](../../../packages/dsh-chamber-client-core/src/hover-intent.ts) 的同步状态开合。只有已进入的行监听原生离场。菜单或拖拽暂时禁用预览时立即收卡。解除禁用时，指针仍停留且未按下才重新计时。800ms 到期时重新核对指针和位移门，离场收卡保留 200ms 宽限供指针跨过 8px 间隙。失焦、页面隐藏、切源和侧栏停放会清除悬停意图并关闭现有卡，恢复后需重新进入。

  - 定位在卡片打开期间跟随锚点。锚点与侧栏滚动区及窗口都有交集时，卡片靠可见区域放置。锚点完全离开可见区域时立即关闭。同页只显示一张行卡片。卡片仍支持文本选择、点击和键盘复制。关闭或卸载时撤销尚未结算的复制反馈。按钮提示与行卡片各自按停留时间开启。

  - **被否方案（悬停清理）**。只用 React 的合成离场会漏掉浏览器仅派发原生 `pointerleave` 的情况。只检查窗口边界时，已被侧栏裁掉的行仍有窗口内坐标。持续跟踪所有行的布局会把测量带入普通鼠标移动。
- **会话标题滚动**使用上游公开的 `MarqueeText` 和 `useHoverMarquee`。鼠标或笔移入时测量标题溢出，菜单打开期间保持动画，指针离开且菜单关闭后复位。离场监听与行预览共享，窗口失焦也结束标题悬停。触摸悬停不启动滚动，减少动态效果时直接显示末端。行位移的指针门仍先于上游 enter 回调。
- **会话拖拽预览**使用上游 `useRowDragPreview`。在文档中创建行快照并交给浏览器拖拽载体，dragend 或行卸载时清理。快照在列表外，隔离于焦点和指针输入。会话的来源、排序、放置判定和拖拽尾随点击仍由本仓处理。
- **a11y**：来源分组 `role="group"`、列表 `role="tree"`（可访问名 `section.sessions`，与搜索结果树 `search.results.aria` 成对）、workspace 头 `role="treeitem"` + `aria-expanded`、会话行 `role="treeitem"` + `aria-selected`、搜索结果行 `button` + `role="treeitem"`；来源头（非当前）`role="button"` 可键盘激活。**行级动作可访问名带行名**（`action.newSession.aria`/`action.menu.workspace`/`action.menu.session` 以 `{name}` 带行标题）——一排同读作「新建会话/更多操作」对 AT 毫无信息。**折叠 rail 每来源一个具名可操作按钮**：`aria-label` = 来源名 + 激活提示（复用 `sourceHeaderTitle`/`sourceHeaderActivatable` 单一判定）、当前来源 `aria-current`、**非当前且不可激活**（托管停机等）来源 `aria-disabled` 且点击不动作；

  点/环仍是内层 span 既有几何（点 8px、间距 12px），`aria-hidden`。**快捷键提示**：带命令的按钮/菜单项读目录行的生效绑定——toggle、New Session、workspace 新建会话钮、搜索、添加工作区在 Tooltip 上传 `shortcutKeys` 并在按钮上传 `aria-keyshortcuts`；会话菜单通过上游命令目录显示重命名、切换已读、分叉、归档的当前键帽。`session.search`/`workspace.add` 由每个实例的 shortcut bridge 观察官方浏览器 store 的边沿，经页面级请求总线交给 painted 壳执行；bridge ready=false（vendor face 缺失/引脚漂移/读失败）或来源头不是 owning 来源（`server.id !== chamberInstanceId`）时这两个键帽与 aria 不展示（按钮本身仍可用），其余命令键帽只读镜像。`session.rename`/`session.archive` 打开官方 `SessionRenameDialog`/`SessionArchiveConfirmDialog`——两者是 `shell.overlay` 的座席，本仓 layout fork 声明该座席并用官方 AppFrame 渲染，故模态真的出现（详见 `TODO.md` A§15.1 U3）。N-ctx 下隐藏壳仍可能先消费 native 命令，本项只把 search/add 的 UI 落到 painted 壳；`session.new`/archive 等的 page-level 门是独立后续项（`TODO.md` U3）。

  **Rejected alternatives**（键帽面）：①不给回调不通的命令画键帽——否决：官方目录四键同面展示，本仓按官方席位重实现控件，只在本仓侧隐藏会让同一条命令的来源可见性不一致；②自建 `chamber.*` 复用同一默认键——否决：注册表对默认键重叠抛 `Conflicting shortcut defaults`；③覆盖注册同名官方 id——否决：`ShortcutRegistry.register` 对重复 id 抛 `Duplicate shortcut command`。
- **空白行**隐藏行内操作簇和双击重命名入口。离开时按 §2.2 移出浏览树。
- **会话状态指示**：固定 10px 行尾状态槽——常态空、运行中 = 官方 `StateDot` ongoing 蓝圆环、运行结束未读 = **chamber 品牌蓝点** `.stateCompleted`（6px 实心；官方 `done` 绿点因与来源头连接绿点同 token 被否，理由见 §4.3）；**待交互 = 14px 图标徽标**（问号/清单/警示三角；几何与配色契约见 §4.3）。token：运行/completed = `--dsw-static-deepseek-450`（同一品牌蓝，形状区分），pending 徽标用 `--dsw-alias-state-{business,warn}-primary`。状态槽非身份标记（身份由来源头折叠字形 accent + 激活左内边线 + rail 按钮/色点承担；连接状态点/转圈保留在头部右端）。
- **嵌套缩进（收紧）**：workspace 列表距来源头 10+1+6 = 17px；session 行左 padding 26px——session 标题相对 workspace 标题（24px）深 18px，server→session 标题级联 ~59px；会话级错误行同缩进。
- **添加工作区与新会话**。来源头和快捷键共享目录选择器。主侧栏新建行、字标入口与折叠后窗口控件读取本壳上游 `session/create` 权限。键盘的 DOM 和原生适配器由当前屏上来源持有，切换来源时清除挂起组合键。可见会话的 Open In 主按钮承接 `workspace.openLocal`，反馈通过正常的 Open In 状态显示。
- **拖拽鲁棒性**。手势生命周期由 §2.2 的拖放归属控制，拖放结束后首次点击可用。`rowHalf` 防御零高行。列表区域由 `ChamberListBoundary` 隔离，行渲染错误只影响列表区域。

---

- **入场动画不存在（可见性不变式）**：侧栏没有 `wide-in`/`rail-in`/`rail-fade-in` 入场动画（`SidebarRoot.module.css`）——它们以 `opacity: 0` 为首帧，而 CSS 时间线只在子树被渲染时推进：隐藏实例壳（`content-visibility: hidden`）或窗口被遮挡时字标与设置座席会停在首帧（不可见、仍可命中、除重挂载外不自愈，WKWebView 实测见 [05](../control-plane/05-connection-manager.md) §4.4）。必要内容不参与入场动画；折叠的位移/裁剪仍由 AppFrame 轨道过渡承担，`.fading` 保留（类驱动 + settle 定时器界定）。回归锁：`test/visual-lock/` + 渲染器隐藏壳门（[05](../control-plane/05-connection-manager.md) §4）；设置壳按来源重放的 `contentFadeIn` 同样不存在。类钩子 `css.wide`/`css.railIn` 与 `everWide` 记账 ref 删除（CSS Modules 对未定义的类返回 `undefined` ⇒ 幽灵引用；锁改为「不再出现」）。同一「切源后座席/字标空白」症状另有根因，本段只覆盖**入场动画特有**的失绘风险；当前根因（文档级重复 SVG 资源 id × 隐藏壳的 WebKit 丢绘）与修复契约见 05 §4.4。
- **行位移动效**由上游公开的 `AnimatedRows` 处理。浏览树通过 `AnimatedRowsMotion` 在测量前应用每列表动画预算，在动画提交后更新指针门控。换位的行滑动 200ms，进入或退出淡入淡出 100ms。退出副本不接收输入。搜索结果与聚合错误分别使用普通列表。

  **跨来源新建**。工作区新建按钮先展开折叠的工作区。等待宿主确认时，按钮从页面共享的创建请求中读取进行中状态，换壳后仍能显示。目标壳首次显示确认后的空白会话行时，该行在 200ms 内展开。离开空白会话走常规行移除，紧接新建时也允许上游退出动画开始。减少动态效果模式下行直接落位。 [跨来源行高动画](../../../packages/dsh-chamber-client-ui-sidebar/src/client/rows/blank-row-entrance.ts)

  **被否方案**。为已离开的空白会话保留定时占位会推迟上游已有的淡出与上移。把自动窗口放大写入视图重置键会吞掉同一提交的行位移。

  **行键**。工作区、会话、内联错误和展开条按 DOM 顺序登记。拖拽插入指示独立呈现。列表动画以自身矩形和窗口交集裁剪，外层侧栏负责滚动。

  **删除 workspace 的 unranked-sink 瞬时不由动画器处理**：pinned client store 在两帧之间把被删行排到权威列表**尾部**（05 §2.2.1 的删除意图头注），若照渲染序走就会 FLIP 到"本 section 最后一行"再淡出；投影侧的删除意图在**观察到下沉**的那一帧摘掉尾部 pending 段中真正沉下来的那部分，动画器收到的始终是"键消失"（退出克隆在原位 + 下方行上滑）——除 05 §2.2.1 边界清单的窄窗（投影自追加的回声行挡住走查）及边界①的失败撤回（order 写之后失败 / 回答丢失时撤下意图，行在尾部重现一帧）外，动画器收到的是"键消失"——动画器与常量因此零改动。

  **会话窗口与视图替换**。排序、分组、归档筛选及手动展开或收起更新视图重置键。当前会话与搜索结果引起的自动窗口调整保留行位移动效，空白行占独立位置。列表就绪、可见且没有进行中的拖拽时，指针或键盘输入会启用上游动画。




- **行位移期间的指针门控（`hover-motion-gate.ts` + `data-hover-gate`）**：一次提交把某 keyed 行搬到**静止指针**下时，浏览器会为该行合成 boundary 事件——本机 headless Chromium 149 实测：提交后 t≈347ms 收到 `pointerover`/`pointerenter`/`mouseover`/`mouseenter`（`clientX/Y` 与按下时相同，同期 0 个 `pointermove`），随后 `:hover` 也命中它。于是三条"指针进入"路径在用户并未指向该行时被触发：
  - ① `:hover` 揭示树（整行洗色占该行盒 93.19% 像素 + 文件夹→chevron + 显示新建会话、更多菜单及 Git 动作）——即「删除会话时对应的 workspace 闪一下」；
  - ② `RowHoverCard` 的 `onPointerEnter` → 800ms 停留后卡片自己弹开；
  - ③ 会话标题跑马灯 `onPointerEnter` → 标题自己开始爬行。
  动画器在提交后的 layout 阶段创建位移动效，再通知门控机器用 `getAnimations({ subtree: true })` 取候选。该通知早于本帧 hover 更新，`matches(':hover')` 仍反映位移前状态。仅更新选中态或会话事实的提交无需遍历行键。随后只给**本帧正在位移且扫描时不在 `:hover`** 的 keyed 行加 `data-hover-gate`（机器不读指针坐标；这正是本帧会 latch `:hover` 的那批）；下一个真实 `pointermove`（坐标变化）或 `pointerdown` 摘门控，并对仍在指针下的行补一次 `pointerover` 让 React 重算 enter（`pointerenter/leave` 不冒泡，React 由 `pointerover/out` 合成），卡片与跑马灯语义不丢。样式侧只给**行级** `:hover` 揭示加 `:not([data-hover-gate])` 条件（含 `more:` 披露行；归档管理器、JS 揭示半边 `:has(.rowActionsVisible)`、未分组桶的 transparent 复位都不在面内；重命名态的**抑制**规则不是揭示面，但其 hover 半边必须带同一条款——`:not()` 计一个额外伪类，不带上就会被 `(0,5,0)` 的揭示反超、改名中仍交换字形）；

  门控行仍可点击、kebab 与键盘揭示照旧。**实测边界**：退出克隆体不是本现象成因（后继组头的标题行框与克隆体重叠始于 t≈60ms，彼时克隆体透明度已 ≤0.215，t≥83ms 像素差 ≤maxΔ7），更改退出克隆无法消除静止指针触发的事件；残余 = 常驻可见控件的子元素级 hover（`.foldToggle:hover` 的墨色台阶、`.orphanBadge:hover`）与原生 `title` 提示不可门控；另一类 = **无 key 的行表面**（来源表头 `.sourceHeader:hover .sourceActions`、面板行 `.panelRow:hover`、git 未注册行 `.unregisteredRow:hover`、归档管理器组头 `.archiveManagerGroupHeader:hover`）在相邻 section 因折叠/增删行瞬时变高变矮（无动画）时被搬到静止指针下，机器只认带 `data-row-key` 的动画目标、看不见它们——两类一并登记为已知边界，实机核验同看。回归锁：`test/session-rows/hover-motion-gate.test.ts`（纯判定真值表 + 机器/接线/样式条款漂移锁）与 `test/visual-lock/git-occupant-rest-flow.test.ts`、`test/session-rows/session-row-actions.test.ts` 的揭示选择器对拍（容器与动作两侧必须同时带门控，漏一侧即红）。
- **Rejected alternatives（列表交互）** 保留本地动画和标题滚动副本需要在每次升 pin 时重放已有实现。整棵采用上游工作区列表会改变多来源归属、落点和行操作。现行接入复用公开组件，预算、标题布局及拖拽提交留在调用侧。
- **Rejected alternatives（行位移指针门控）**：①*改退出克隆体的画序*（给 `.workspaceList` 加 `z-index`，或把覆盖层挂进列表）——实测克隆体不是成因，改了只把叠影从"盖住"变成"透出"，还要调用方耦合 vendor 未导出的覆盖层结构。②*改 vendor 动画器退出段*——退出时调整动画不会阻止浏览器向移动行派发指针事件。③*容器级 `pointer-events: none` 锁*——会吞掉门控行上的真实点击（门控行必须仍是可点目标）。④*只把揭示延后到动画结束*——仍是"无指令揭示"，且会把位移前已悬停的行打断成"闪掉再回来"。
- **视图选项三轴的新增几何**：树模式嵌套缩进 = `--chamber-tree-depth × 12px`（`calc()`，任意层数一条规则，§3.4）；归档警示 `.archiveNotice` = header 之下的内联行（12/18 字级、caption 墨色、可换行；`.archiveNoticeAction` 是无胶囊文本动作，hover 下划线）；归档行 `.sessionArchived` 只把行标题落到 caption 墨色，**不新增行高/命中盒档位**。

## 8. 会话待办区（sidebar todo area）

**问题**：会话多时行尾状态指示随列表滚出视野，用户需频繁滑动检查「哪个会话完成 / 在等批准 / 在等回答」；缺一个**常驻、免滚动**的侧边栏内呈现面（桌面通知与 Dock 徽标已有）。

### 8.1 机制（镜子，非盒子）

待办区是对 chamberBridge 投影的**纯派生视图**（`packages/dsh-chamber-client-core/src/todo-attention.ts`），不维护独立的待办状态：输入 = 每来源每会话的**合并运行时事实**（官方 `completionUnread` 位 ∪ App 修正臂 ∪ `uiSession.sessionStatus` 中的 `pendingInteraction`——与行尾指示同一事实源）；输出 = 「此刻需要你注意」的条目（来源 + 会话 + kind：`approval / plan-review / question / completed`）；出现/消失 = 投影刷新后的重算：断连来源无 runtime → 不臆造条目（重连后按真实状态重现或不再出现）；会话重新 running（运行期遮蔽，idle 后按未读位重现）/ 已读解除 / `pendingInteraction` 清除 → 自动消失。**移除从来不是动作，而是重算。** pending 的客户端权威输入是官方 `ui-session-status` 服务公开的 `sessionStatus` observable；每个 session status 的 `pendingInteraction` 进入运行时事实投影。不要读取 ui-session 内部的 pending registry：它不属于服务接口，缺席时会让同步函数抛错，而 sidebar 插件 fiber 的错误回滚会同时撤销该来源的所有 sidebar slot。**Rejected alternatives**：直接访问 `uiSession.pendingInteractions` 可以复用内部 Map，代码看起来更短，但该字段不是公开服务契约，实际服务未暴露它，导致首次同步抛错并整棵侧栏卸载；改读公开 `sessionStatus` 并提取 `pendingInteraction` 保留官方投影语义，也让状态变化经服务的 observable 显式传播。

侧栏与菜单按不可变来源快照和筛选条件复用[待办分组](../../../packages/dsh-chamber-client-core/src/todo-attention.ts)。消费时按来源顺序合并各组，排除正在查看的会话，再统计总数与截取可见条目。来源快照改变时只重建对应分组。列表结果相同的更新沿用侧栏快照。sidecar 换代时，[待办筛选](../../../packages/dsh-chamber-client-core/src/todo-prefs.ts)保留上次确认值，有订阅者且 100 毫秒内未收到新设置时补读。旧进程的查询不能覆盖新偏好。

**被否方案（待办）**。只按会话 ID 保存最后一次列表会混淆不同来源的同名会话。把正在查看的会话排除在分组之外，则每次焦点变化都要重扫会话，或在恢复时错过该条待办。

派生纪律（与 `sessionStateDot` 同优先级，待办区绝不声称行指示未呈现的注意）：

1. `pending` 压过一切；`question` 归 ask 门，`approval`/`plan-review` 归 request 门；
2. completed 仅在 `runningSubagents === 0`、行 `running === false`、合并 completed 为真时出现，且受 completed 门控——**运行环优先于 completed**（sessionStateDot 同序：pending > 子代理 > running > completed；官方未读位跨 `turn/start` 保留，运行期只遮蔽呈现、事实不清位，idle 后条目按未读位自然回来）；
3. 正在查看的会话（`server.id === chamberInstanceId && current`，同高亮 currentId 单选纪律）不进入；
4. 排序：等待类在前（阻塞 agent）、完成未读在后，组内保持列表扫描序（确定、跨 ctx 一致）；上限 3 条 +「还有 N 项」展开（组件本地态，条目数回到上限即自动收起；展开侧有界——行区内部滚动约 8 行，「收起」常驻行区之外，积压再多也不挤压会话列表或埋掉折叠钮）。

归档行排除（规则 2 之外的单列；视觉面）：待办区与 Dock 角标共用同一「归档行永不呈现完成未读」排除——归档行不可打开、状态槽留空，计入任何提醒面都是清不掉的幻影（19 §3.7）。诊断属性/a11y 名与状态槽同源（§3.4）。

### 8.2 交互：点击即跳转，权威式移除

点击条目 = `chamberBridge.requestOpenSession(sourceId, sessionId)` —— 与列表行点击、通知点击同一条权威路径：目标来源未常驻自动挂载 boot，跨来源自动切活动视图。

- **completed 条目**：目标会话真正打开（成为活动来源 current = mainView 持有行）→ 该行成为官方 `viewing`（页面 visible+focused 且 open）⇒ 官方位不呈现，可见主视图的 `acknowledge` 推进 `readTurn`（App 的臂在 attended ∧ current 时清除）→ 条目随投影消失。打开失败（断连/来源移除）→ 条目保留、可重试，绝不丢提醒。
- **pending 条目**：打开**不**移除——只有交互被真正处理（批了/答了/agent 继续，`uiSession.sessionStatus` 中的 `pendingInteraction` 清除）才消失；切走看别的会话条目仍在，直到处理完毕。

**不做**自动展开/滚动定位：跳转目的地是会话正文；折叠/滚动是用户布局状态（跨 ctx 共享持久偏好），跳转从不改写；方位感由条目上下文（tooltip 见 §8.5：完整标题 + 状态 · 来源 · 工作区）、多来源时的来源色点与既有 current 高亮提供。业界同构（GitHub/Linear inbox：跳转与树可见性解耦，树状态归用户；显式 reveal 不进 v1）。

### 8.3 设置（chamber 全局，客户端页新组）

`sessionTodo` 嵌套块（`ChamberSessionTodoSettings`）由客户端页「运行」与「通知」组之间的「会话待办区」组编辑（主开关 + 展开后三类事件开关；卡片内行、与通知组同节奏）。侧栏交互事实：待办区被动呈现、空时零占用（区别于通知的 opt-in 默认关）；设置值经 `packages/dsh-chamber-client-core/src/todo-prefs.ts` 只读订阅（get + onChanged；值域校验 + 未知键过滤 + 未水合回落默认——漂移最坏退化为默认，绝不假 off/假 on 之外的状态）。设置组形态、默认值、持久化与类型镜像契约归 [15](./15-chamber-settings-page.md) §D4。

### 8.4 代码落点

- 代码落点（文件落点单源 = 源码）：派生 `packages/dsh-chamber-client-core/src/todo-attention.ts`；设置订阅同包 `todo-prefs.ts`（只读水合 get + onChanged）；UI `client/SessionTodoArea.tsx` + `sidebar-chamber.module.css` 的 `.todo*`，`SidebarRoot` 在 `regionArea` 内、滚动容器外渲染（wide 门控、rail 无待办区）；设置面 = `desktop/chamber-settings.ts`（类型/默认/校验）+ `shell-core.ts`（deep-merge）+ preload/global.d.ts 镜像 + settings-bridge 助手与 zh/en 键。
- [macOS 菜单栏待办](../desktop/25-macos-swift-native-shell.md#session-todo-status-menu)复用本节的投影与设置。

### 8.5 行序与列

**行列定格**（状态槽一律在行尾，与普通会话行同列；左右缩进与会话行对齐；代码注释与本节同步）：

- **条带边界**：`.todoArea` 取**下边一条** `0.5px solid var(--dsw-alias-border-l2)`——与下方滚动列表分界，不引入第二套边框语言（官方 TodoPanel 是 `.5px l1` 描边 + `--dsw-specific-tip` 底 + r12 整卡，我们只取"分隔"这一半）。**只保留下边线**：条带上方 8px 处是自带圆角描边的 New Session 卡，上边线没有可分隔的邻居且会随条带 mount/unmount 忽隐忽现。
- **行几何**：行高 26px + 2px 间距（间距由 `.todoRows` 的 flex gap 提供，行自身 `margin: 0`；「还有 N 项」是该容器之外的兄弟节点，用自身 2px 外边距接同一节奏）、计数 pill 12px——与会话行同节距、同 12px 字号下限（§7 排版条）。
- **行序** = 行首来源点（多来源才渲染点；空槽恒占位，标题列不跳动，与来源头字形列同列）→ 标题 → **行尾状态槽**：直接复用会话行的 `.sessionStateSlot` / `.sessionStateSlotPending`（10/14px 槽）与标记类——`StateDot state="ongoing"`（运行中/子代理）、`.stateCompleted`（完成未读品牌蓝点，官方 `done` 绿点因与来源头连接点同 token 被否，见 §4.3）与 `.statePending*` 标记，蓝点/徽章与会话行行尾**同列同像素带**（两行容器共享同一右缘与 8px 滚动条槽位；展开溢出时 `.todoRows` 的 −8/+8 外扩把滚动条带保持在内容右侧，不压尾槽）。
- **文字列** = 40px（来源标签列）：表头标题、「还有 N 项」与行标题同列；表头计数 pill 右缘与行尾状态槽同列。
- **墨色** = 会话行纪律（两级）：`.todoRow` 自带 `label-secondary`、hover 转 `label-primary`；`.todoRowTitle` 不自带墨色，随行两级；条带头部标题 `.todoTitle` 与计数 pill 在 `.todoHeader`（行外，`SessionTodoArea.tsx:79-81`），两级同为 `label-secondary`。hover 另画行底色；行与「还有 N 项」按钮均带 brand focus-visible 自绘环（§7）。
- **a11y 取舍（记录）**：装饰性槽位 aria-hidden；可访问名 = 状态 · 标题 · 来源（region 名带条目数）；tooltip = 完整标题 + 状态 · 来源 · 工作区——截断标题由此可复现（vendor tooltip 无 aria-describedby，hover 卡片不进读屏，不重复播报）。待办区**不做**列表行式条件 `role="status"` 实时宣告——固定区是投影镜像，每次投影变化播报噪音大于价值；未读状态在聚焦条目时仍可听到。

## 9. Rejected alternatives（完成未读：官方位 + 修正臂）

被否路线台账（判据：任何让 chamber 独立产生完成状态、引入第二时钟/第二水位、或复制官方规则的方案都落在此列）。契约与边界表见 §4.1–§4.3。

1. **保留 durable 账本**（App 落盘状态机）：与上游内存语义双重分叉（跨重载/跨端保留都变成必须维护的能力），且账本可独立产生 completed = 影子权威。删。
2. **补 host 域完成游标**：引入第二时钟与第二水位，上游无此概念；「已完成」的判定会再次落到水位比较上。
3. **observer 戳有界推进**（同族补丁）：observer 域时刻不在 host 域，要让水位推进就必须再定义域/边界规则，仍是第二套判定。
4. **切源释放 mainView retain（让官方规则自洽）**：不做 spike。①vendor `dsh-api-session-controller` 的引用计数归零即 `retireScope` → `manager.drop` → `Session.dispose()`——历史分页与实时流一起拆掉，重开是 cold（只重拉尾部一页）；②公开可调用的是 `ui-workspace` 的 `clearMain()`，它同时清掉**持久选择**并关闭右侧面板，冷 boot 的 restoreSelection 会改走 host 新建 blank；③`sidebarView`/`sidebarChat` 是兄弟持有者，释放可能落空（`retainedBy` 仍 > 0）；④chamber 全仓无 `.retain(` 调用，释放面无既有接线。
5. **逐 ctx 复制官方规则**（把 `isMain` 换成 App 的 reading、不 OR 官方位）：重复规则，上游改一处即漂移；官方位的武装/清除本就由 vendor 拥有。**边界 = 有壳来源**：无壳来源没有官方位可复制、也没有 `isMain` 主场，走的是逐行 host 运行边沿 + facts 候选（§4.2）。
6. **用 focus/隐藏收紧官方位**（失焦即未读）：与上游 `isMain` 语义分叉；官方位本身不由 chamber 改写。`document.hasFocus` 不再只留在通知门：它只是**壳 `active` 事实缺失时**页面注意力谓词的回退（§4.2 ⑤；新壳恒有 `active`），完成点/未读的呈现仍是官方位 ∪ 修正臂。
7. **保留 facts 轨武装**（observer 域戳）：**边界 = 有壳来源**：无壳来源没有官方位可用，当前实现的上游 `beforeBaseline` 支只用 host running 边沿 + status 首发位（列表基数已知未就绪），不引入 observer 戳/水位。
8. **把通知候选也改成官方位边沿**：会让「开着但失焦的会话完成」不再通知（官方位被 `isMain` 抑制），与通知既有 gates 语义冲突；通知继续用运行边沿（本已独立）。
9. **物化写者**（把虚拟投影写进 `factsStore` 或新建「判定事实表」）：引入第二写者与第二套生命周期/撤回次序，渲染 stale 与判定 stale 混用、共享壳轨记忆、第二个壳边沿裁决点；对渲染零贡献（环不吃通道 running，`server.runtime.current` 补不出官方 current，pending 已由 facts overlay 供给）⇒ 改为判定侧两读取点回退（§4.1）。
10. **wire 加字段**（`listPhase`/`origin`/`completionUnread` 位）：`listComplete` 用已冻结的 `diagnostics.baselines`、子代理在源侧过滤即可闭合；按 17 §10.7 的加法字段策略虽可行，但仍需 route fixture 与旧端解释面，且没有消费者收益，不做。
11. **全量 `SourceSessionStatus` 店**（第二未读权威 + 全来源常驻）：有壳来源已由官方位 ∪ 修正臂承担，新建权威要维护交接/去重/持久化语义；复访条件 = 决定收敛有壳路径时。
12. **把 attended 折进 painted**（调用点先算 painted ∧ pageForeground 再喂补臂）：偷改 painted 契约、让 client-core 失去唯一定义点，任何新调用点都能绕开 2 元判定；改为 `CompletionArmStepInput` 的必需字段 `foreground` 显式传入（编译期防漏传）。
13. **`active` 独立事件/独立去重**：多一条事实通道与跨语言锁；`active` 并入既有 `dsh-chamber:shell-visibility` detail（additive 字段，[14 §D1](../runtime/14-sleep-background.md)、[25 §5 E21](../desktop/25-macos-swift-native-shell.md)），派生布尔去重只在页面侧做一次。
14. **ack 模型**（返回后留点直到显式确认）：需 seen 事件 + 第二清除规则/时钟/持久位，与上游「官方位由宿主 reading records 派生、页面重连重取 baseline」的语义分叉（ack 状态要么成第二权威、要么跨 reload 丢失）；用户裁决不做。重启条件 = 上游提供持久未读事实，或产品明确要求跨宿主重启保留未读。
15. **patch vendor 的完成位/`isMain` 规则**：官方位是唯一权威，patch 会背 pin 升级 rebase 成本并制造第二清除规则；修正臂保持仓内、按行键控、纯内存。
16. **payload 传前台事实**（IPC/`NotificationRequest` 携带 pageForeground）：要动冻结 preload/`global.d.ts`/ipc-surface-mirror golden，且不解决未读面；注意力事实留在页面侧与既有壳可见性通道。
17. **运行期完成位的三种处理**（官方位跨 `turn/start` 保留，`running` 与 `completionUnread` 可同时为真）：①**生产者抹掉事实**（`projectRuntimeFacts` 在 running 时不写 `completed`）——行菜单方向（§4.9 读原始合并位）会跟着翻成「标为未读」、把事实与呈现混为一谈，且与「官方位全量透传」（§4.1）冲突；②**只改行尾状态机**——点对了，但待办条带与 Dock 角标仍按原始位计数（六面分叉）；③**pin vendor 让上游在 `turn/start` 清位**——违反官方位唯一权威并背 rebase 成本（同 §9-15）。采纳**呈现层遮蔽**：`sessionRowState` 把 running 排在 completed 之前（`suppressedBy='running'`），待办与角标消费同一规则；事实保留给行菜单方向与 a11y。代价如实登记：运行期行 aria 只剩「运行中」（上游把 unread 留作次级读屏文案，本仓单值 `state` 联合没有第二通道）。

## 10. Rejected alternatives（pin 面：会话行置顶）

1. **渲染官方两座席**（`sidebar.workspaces.session.menu.item` / `.row.action`）：与「`sidebar.workspaces` 洞只声明不渲染」的既有裁决（[24](../plugins/24-archived-session-cleanup.md) §1）直接冲突，且本仓行簇是自己的组件；改为按上游文件形态**手工移植**两个入口 + 静息标记（checklist §4.6 登记；这两个官方座席本仓不注册，只声明 `sidebar.workspaces` 洞）。
2. **只做展示半**（标记 + 置顶序，无写入口）：无人能 pin，等于永远空的集合。
3. **走官方 `ctx.uiWorkspace.pinSession`**（本包已能取到该服务）：它同时写客户端 `pinSessionOrder`（本仓首落不接置顶序）并用 `notify` 弹失败提示（本仓行级动作失败归 `rowErrors` 槽），会把两条已定边界一起破掉；改为直接消费 unary Remote（`workspace/pinSession`/`unpinSession`），失败走既有行级漏斗。
4. **乐观回声**（本地先改标记集）：置顶集只有挂载 follow（基线 + 增量）一条线源，本地回声要与未知集合、并发 unpin、推送竞态三处对账，而对已挂载来源收益只是一次推送延迟（未挂载来源上标记要等挂载，见 §5）；改为 wire 成功后 `requestRefresh` + 权威推送落定（与归档墓碑不同：pin 不移除行，没有非回声不可的可见性理由）。
5. **将置顶顺序写入手动账号**。本壳的手动账号由宿主提供，改写它会改变取消置顶后的会话位置。置顶块采用 §3.4 的来源布局偏好。

## 11. Rejected alternatives（孤儿 workspace 的删除入口）

> 新 checkout 不再注册 workspace；本节只覆盖**旧 registered worktree / 普通 workspace** 的遗留形态。旧 `$DSH_HOME/worktrees` 池按发布前提清空（[08](../plugins/08-git-worktree-plugin.md) §7.4），不产生新的孤儿行。

背景：注册 workspace 的路径消失后，行显示 `orphaned` 的「已消失」徽标。若该工作树的 Git 记录也已被外部 prune，快照里没有对应 worktree 行，**Git occupant 整块不渲染**（`SidebarWorkspaceGitLine.tsx` 读到 `gitFactsForWorkspace` 为空即 `return null`）——行上没有任何 Git 侧删除控件；worktree 行又按 §7 / 08 §3.2 没有 kebab，于是「已消失」徽标曾是唯一出口。被否方案：

1. **启用 Git occupant 那个被禁用的垃圾桶**（把 `removeBlockReason` 的 missing 从 `unhealthy` 拆成独立原因再放行）：只覆盖"记录还在"的状态；记录已被 prune 时该控件根本不存在，且会把同一图标从"Git 删除"扩到"仅注销注册"两个语义域。另注：「记录仍在、仅目录消失」态下静止时只有本钮，hover 揭示后同行的 occupant 会再出一个**灰色禁用**垃圾桶（`status!=='ready'` ⇒ `removeBlockReason='unhealthy'`）——两种语义并存是既知成本，不是可用入口。
2. **给 worktree 行恢复 kebab**（全量或仅孤儿态）：全量会让健康态的「删除工作区」变成绕过 running/dirty/locked 守卫的 registration-only 删除，或被迫转发进同一条 saga（第二扇门）；仅孤儿态则把删除藏进"只有坏状态才出现"的菜单，发现性没有变好，却换来随状态变化的行形态。
3. **只改徽标形态**（按钮外观 / 常驻提示）：零语义风险，但仍是"标签当按钮"，治标。
4. **把徽标降级为纯状态标记**（只留新清理钮）：不可取的理由不是"唯一出口"——新钮同样常驻、可 Tab，两条入口各自都够用——而是**冗余是刻意的**：徽标把"状态陈述"本身留作入口（也继续是 §6 单层 Modal 论证引用的常驻 opener），新钮补上通用删除字形，同一动作、同一 opener、同一层闸门，故都保留。
5. **一键链**（注销后自动接着清 Git 记录）：registration-first 是宿主不变量（注册仍在时未注册清理被 `workspace-registered` 拒绝），链式动作要跨两步新增 recovery 类别；第二步交给未注册 missing 行的垃圾桶或外部 prune 即可（08 §5.5）。

**已登记残余**（不进被否方案清单，见 08 §6.4）：只有 Git 来源的 unary 调用**直接抛错**这一支（客户端拿不到任何新快照）时，当前新出现的 `path-unavailable` 无从合并出 `orphaned`；若该行旗标历史是 worktree，则徽标与本钮都缺席、kebab 也在 `isWorktree` 门上关闭，直到下一轮成功快照或按 08 §6.3 重启来源。空快照的 deadline/`git-unavailable` 支已由 `effectiveSnapshot`（`git-facts.ts`：保留上一轮 repos、合并当前 `errors`）收口。来源健康时不可达，余下这一支按已接受残余登记。

## 12. Rejected alternatives（视图选项三轴）

1. **页面级全局提示条 / 全局置顶区**：与「全局跨来源面只有待办提醒」的裁决冲突；归档警示改为落触发来源的 section 内（per-shell 瞬态，与 `rowErrors` 同纪律）。
2. **在 sidebar 侧后处理插入归档行**（不改进 derive）：归档行的原槽位与行形态在 renderer 投影里已被过滤，后处理拿不到「记账槽位」；改为把 `archivedFilter` 作为**投影输入**（renderer `deriveServers` 参数 + 按来源缓存键 + 发布签名 `archived` 位）。
3. **树模式纯前缀（完全上游）**：会把 git 家族拆开（checkout 建在 `<repo>/.agents/worktrees`，而派生行不是注册 workspace，父子关系仍只能由 familyMain 给出）；改**家族优先**（08 §3.3）。
4. **全局 flat（跨来源一条列表）**：需要跨来源排序权威与跨来源拖拽（后者本就是 v1 不做项），与 per-source 实例化原则冲突；改**每来源平铺**。
5. **降级时清掉筛选存储值**：把瞬时可用性问题固化成偏好改写；改禁用三项 + 按默认渲染 + 保留存储值（并因此整体禁用——点击默认项也会把存储值写回 `default`）。
6. **普通归档/置顶动作失败也弹来源警示**：单会话归档/置顶失败仍归行级 `rowErrors` 槽（既有族约定）；来源警示只承载 archivedNotOpenable、SessionId 复制反馈与 workspace `archiveAllSessions` 的四态结果，不扩到其他动作（上游 archived/stoppedAndArchived 两态已按用户裁决移除，§3.4）。

## 13. 侧栏停靠轨道的即时落位

右栏 `openRightbar` 和 `closeRightbar` 接受上游 `instant` 参数。显式传入 `true` 时，即使重复打开、关闭或全屏恢复也立即落位。拖动或改变视口时复位。左栏顶部仅在展开或抽屉模式下设置 `data-window-drag`。停靠折叠时移除属性，避免原生标题栏命中测试拦截点击。

左栏停靠态开关、右栏停靠态呈现变化和全屏退出在 [`store-core.ts`](../../../packages/dsh-chamber-client-ui-layout/src/client/store-core.ts) 置位 `rightbarInstant`。vendor `AppFrame` 使用该标记同时抑制两侧网格列宽和拖拽手柄位置的过渡，中心列轨道在一帧内落位。右侧面板和窄视口左抽屉各自保留 transform 滑动。左抽屉开关保留在途轨道标记，拖拽改宽或视口宽度发生变化时复位。右栏全屏进入仍由 vendor `[data-rightbar-fullscreen]` 抑制轨道过渡。用 [`layout-store.test.ts`](../../../packages/dsh-chamber-client-ui-layout/test/layout-store.test.ts) 锁定开关与复位，用 [`frame-slots.test.ts`](../../../packages/dsh-chamber-client-ui-layout/test/frame-slots.test.ts) 校验上游 CSS 接口和层叠顺序。

动机（运行页 A/B：向运行中的打包版页面注入 `[data-animating]{transition:none!important}` 作为「track 瞬时」代理，点击后 700ms 帧窗）：docked 开关的 300ms eased track 让活动壳的整棵会话树逐帧重排。4+4 reps 实测（基线每 rep 35–44 帧、抑制后 63–70 帧；注入代理一次性验证，协议与原始 rep 数据未随仓归档，witness-only）：开基线 p95 62/66/105/62ms、关 111–119ms；抑制后开 p95 11–17ms、关 10–15ms（p50 两者都 ~8–9ms；≥50ms 帧 4–5→2；阻塞 285–360→93–124ms）。重会话样本（~20k 节点）基线开 p95 113/213ms→抑制后 16/22ms；另有一次 close p95 645ms 的离群样本（track:false，n=6、p50 161ms、blocked ~1129ms），说明 p95 在长短样本混合时不稳定——引用以 worst/≥50ms 帧/阻塞为主。该 A/B 是**注入代理**，不是构建产物路径；handle/窄视口未被 A/B 覆盖，真机生效验证需重建+重启（登记 [TODO §3.9](../../progress/TODO.md) 的 D1 真机项）。

### Rejected alternatives

保留网格过渡会在整个 300ms 动画内逐帧重排长会话。用覆盖样式缩短过渡会依赖上游 CSS 模块选择器，改用覆盖层还会改变停靠形态。为左栏新增专用标记会重复已有 frame-wide 信号和上游重放触点。面板的 transform 与网格轨道独立，可以继续反馈开关动作。

中心列落位仍有一次重排。若此时出现长帧，复测上游会话宽度观察器与行渲染的开销。 [待办](../../progress/TODO.md#38-侧栏停靠后会话宽度观察器)

## 14. Rejected alternatives（拖拽边缘滚动、搜索 reveal、页面快捷键桥）

置顶块的排序单独按来源保存。将 pin 位置写回宿主会话顺序会挪动取消置顶后的自然位置，也会把客户端布局选择广播给其他客户端。键盘在适配器入口切换所有权，允许待机壳继续注册命令并准备目录。等命令回调自行检查可见性会让隐藏壳先消耗按键。搜索胶囊沿用来源下方的布局，以尊重 reduced motion 的宽度入场完成提示，远程等待且没有已知结果时展示骨架。会话、工作区和来源行的拖拽预览由上游快照钩子回收。

1. **拖拽边缘滚动绑在 `.chamberList` ref 上**：列表在折叠成 rail 时卸载，在目标布局位置缺席时暂存。document capture 从事件 target 解析当前在页的列表。
2. **由滚动器取消空白落点上的拖拽**。上游行状态持有最后有效落点，也负责判断复制目标是否已消费。把提交条件放进滚动器会改变已有排序手势。
3. **搜索 reveal 塞进 `SourceSearchState`**：点击流程先 `clearSearch` 删状态，reveal 会一并丢失；页面级独立 map 才能在清 query 后等目标行消费，也避免 `chamberBridge.subscribe` 的 `states.size===0` 早退绕过清理。
4. **目标不在当前投影时立即 ack**：`aggregateReady` 可能是 unary 兜底，权威基线稍后才到；立即 ack 会让目标永远不展开。改为不立即 ack + 120s 定时兜底；打开失败/其他显式导航才提前取消。
5. **定位时临时挂载全列表**。目标下标只抬高当前窗口到能容纳目标的位置。历史水位留在渲染窗口，收起按钮按实时基线计算。
6. **每个侧栏壳直接包一份 shortcut store/自己重注册 `session.search`/`workspace.add`**：重复 id 会被 `ShortcutRegistry.register` 拒绝；改为观察每个实例 winner registration 的 store 边沿，页面总线交给 painted 壳执行。
7. **修页面级 shortcut 输入门（`TODO.md` U3）作为本项的前置**：会扩大本项到 N-ctx 输入路由；本项只把 search/add 的可见 UI 落到 painted 壳，`session.new`/archive 等的 page-level 门保留为独立后续项。
8. **总线排队重放**：队列会在首个 painted 壳出现时重放 boot 前的按键；改为无队列、无订阅即丢弃，120ms 合并压 N 个实例重复边沿，也压 120ms 内真实双按。

## 15. Rejected alternatives（悬停恢复）

直接复用上游 `HoverCard` 会留下一个竞态。上游在解除禁用时检查指针，进入和重新启用的两个定时器到期时都直接开卡。如果指针在到期后、React 提交前离开，离场处理仍读到关闭状态，卡片可能留在屏幕上。侧栏因此保留同步状态机。[C15](../../../scripts/upstream/verify/verify-upstream-touchpoints-hover.mjs) 分别核对两个计时入口、离场条件和提交后的关闭逻辑，任一变化都触发退役复核。
