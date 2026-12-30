# 18 · dsh 运行时版本管理（运行期从 npm 拉取安装）

> **dsh 运行时版本管理；macOS/Linux 为安装/切换/回退/恢复的 mutation 契约目标，Windows 只读**——本文是该管理的权威行为契约：运行期从 npm 做 source-bound 安装、不可变版本树 + 原子指针切换、探针门控激活与自动回退、DSH_HOME 快照与幂等恢复、per-server 设置段与 gateway `/chamber/runtime` 管理面；开放状态见 design 18 的已知限制段与 TODO。

## 1. 需求与动机

- 内建基线：dsh 运行时随 chamber 捆绑（`vendor/dsh` → extraResources →`resourcesPath/vendor/dsh`），整包更新随应用发版（设计 11），一次全量下载100–140MB（v0.1.3 外部实测：win exe ~97.5MB / mac zip ~139.7MB）。本文通道另供**不随 chamber 发版**的获取路径，内建树始终是回退锚。
- 版本显示：本地版本号已有既成投影（`dsh-chamber:info.dshVersion`），settings「dsh 运行时」段与 connections 本地卡片消费同一 resolve 结果。
- 目标：① **dsh 版本更新不等 chamber 发版**（运行期从 npm 拉包装进壳）；② **版本选择/回滚**：settings 自由选版本（默认当前激活版本，见 §3.6 A.2），坏了可回滚，或升级应用本体求兼容；③ **显示本地 dsh 版本号**。

## 2. 关键技术事实（设计前提）

- npm 上的 `@deepseek-ai/dsh` 是**包**（依赖声明 + lib 产物），**不是** chamber 需要的「裁剪后完整运行时树」（hoisted `node_modules` + 平台原生二进制 + prune）。`bundle-dsh.mjs` 干的活（精确版本 → pnpm install hoisted →allowBuilds 白名单 → prune → 冒烟 → 原子发布）在运行期必须重演。
- 因此「从 npm 拉最新装进壳」= **运行期安装**：下载 tarball → 校验 integrity →pnpm install（hoisted + allowBuilds）→ prune → `bin.js --version` 冒烟 → 发布为版本树，即 **bundle-dsh 语义从构建期搬到运行期**。
- 运行期安装的**额外收益**：安装在目标机执行 → 原生模块自动是本机平台 →**省掉 per-platform 资产矩阵**；**代价/风险**（平台差异面）：
  - 原生模块 prebuilt 与否（node-pty prebuilt ✓；koffi 3.x 的 optionalDeps prebuilt结构已由 lockfile 证实，install 脚本 `cnoke --prebuild` 先 require 探测；开发树Electron-as-node 链已有记录，**真实打包 `.app` 内的 koffi load 以发布验收为准**）；浮动依赖解析（无 frozen lockfile）；安装耗时/体积（预估 2–10 分钟、数百MB 解压）；
  - **Electron-as-node 跑 pnpm 全链路（ESM shim/worker_threads）**：开发树路径已实测，打包态 extraResources 由 acceptance harness 覆盖，无真实 `.app` 结果不得视为通过。

## 3. 架构

### 3.1 获取层：运行期 npm 安装（通道保留，无预打包降级 provider）

```
dsh-runtime-updater.ts（客户端）
  feed = npm registry metadata（versions / dist-tags.latest）
  将 registry origin + 精确版本 + dist.tarball + dist.integrity 绑定为一次安装解析
  同源重定向约束下只下载一次顶层 tarball，流式校验 SRI，落到私有 work 目录
  pnpm install file:./dsh-runtime-package.tgz（内嵌 pnpm，hoisted + allowBuilds）
  prune + 冒烟 + 关键文件摘要 + 只读原子发布
  —— 平台无关、不等 chamber 发版、无预打包
```

- **顶层包不二次解析**：pnpm 只接收已校验的本地 `file:` tarball，不再按包名/版本向registry 重选顶层包——metadata 检查与安装之间 registry 变化也不能替换已绑定字节；传递依赖仍由 pnpm 从同一显式 registry 解析并按各自 integrity 校验。
- 客户端数据面：「目录里有版本树 → 切指针 → 探针门控 → 回退」。
- **无降级 provider**：运行期安装是唯一获取方式；平台验收只确认实现细节（Electron-as-node、原生模块与打包资源等），不过则修实现，无 A/B。

### 3.2 存储模型：不可变版本树 + 原子指针切换

**宿主根（§9 扩展）**：desktop = `<userData>/dsh-runtime/`；gateway =`<stateDir>/dsh-runtime/`（与 gateway state 同目录，权限纪律并入 design 17 §12：目录0700、JSON/secret 0600）。两宿主各管其托管实例的运行时、状态零交叉，树形与保留策略完全同构：

- `<version>/` —— **不可变版本树**（装完即只读；manifest 记录`dependencies["@deepseek-ai/dsh"]` 与 `dsh.platform`，与捆绑树同形）；
- `current` —— **指针文件**（JSON `{version}`），**切换 = 指针的原子写**（tmp +rename），不 rename 任何目录树——Windows 文件锁问题基本消失；**指针用普通文件，禁用symlink**（Windows 无开发者模式时创建失败）；
- `snapshots/<源版本>-<时间戳>/` —— DSH_HOME 快照（§3.7；**命名 = 源版本**，即切换前活跃版）；`failures/<version>.json` —— 失败现场记录（§3.7）；`override.json` ——override 标记（原子写 + 损坏保留 *.corrupt，非秘密）；
- **保留策略（无矛盾版本）**：按「**三版本现场**」语义组织——可正常运行版本、失败版本（保留现场）、尝试中的版本。受保护类版本——当前指针指向、known-good、pending 指向、`.failed` 失败现场——**绝不逐出**；其余版本树由自动清理按上限逐出；**用户显式选择安装过的版本树保留到显式清理**（registry yank 后缓存树仍可用——「自由回滚」的物理基础）。
- **恢复内建**：写 `reset-builtin` intent → 停机/快照 → 原子清 `current` →内建锚全量探针；失败回旧指针并恢复快照，成功才删除 override/journal（连带pending）。dev/env 覆盖下的语义见 §3.5/§3.6。

### 3.3 应用时机 = 下次启动的异步相位

**不在模块级 `resolveDshWorkspace` 里做快照/切换，也不在退出路径上做切换**。pending 应用移入 **whenReady 后的异步启动相位**，**固定顺序**：

```
reaper（回收孤儿实例）→ 快照 DSH_HOME（§3.7，断言无存活写者的静止拷贝）→
切指针（原子写）→ spawn 本地实例 → 探针门控
```

- 快照先于任何可能写 DSH_HOME 的动作；指针切换先于 spawn（未决切换前绝不 spawn）。
- 应用期间状态行「应用 dsh vY…」。
- **换树（指针写）失败路径**：指针原子写几乎不会失败；若失败 → 跳过 pending、保留现有树继续 spawn、响亮提示；**swap-attempted 标记**——仅在阻塞消失（用户再次操作）后重试，避免每次启动重复警告。
- **崩溃安全**：快照/恢复的中断协议见 §3.7（含 restore-in-progress 标记的幂等补完）。
- `resolveDshWorkspace` 改造为**读取 current 指针**（override 生效时），保持同步轻量。

### 3.4 激活门控与回退（自由选择模型的唯一安全网）

换树后、宣布生效前，[激活门](../../../packages/dsh-runtime/src/activation-gate.ts) 按本次启动实际挂载的域确定必需项。[运行时探针](../../../packages/dsh-runtime/src/runtime-probes.ts) 使用现有接口做只读验证，桌面和 Gateway 共用以下规则。

- `commands/execute` 以固定不存在 session 调用并精确期待 `session/not-found`，只验wire 解码、不

进 CommandRuntime；**身份探针固定小体积身份链 `desktopFiles/canOpen` → `session/canOpenWorkspacePath`**（两条零参 boolean Remote——纯同步平台检测，不读会话数据、不激活 Agent、无 IO，true/false 均健康；链表由零依赖 `@dsh-chamber/dsh-chamber-wire/host-identity` 叶子单源拥有，方法名/顺序/代次/载荷/上限/accept 谓词都从该表派生；单臂 HTTP 404 只表示该臂缺席并尝试下一条；两条固定尺寸臂都 404 时才回退 legacy `session/list`（1 MiB上限，行为与旧版逐位一致，老树激活/回退照常通过），回退经 REQUIRED `warn` sink 发 warning（`RuntimeProbeOptions.warn` 由两生产 owner 注入 logger，见

design 02 §3.5）；graph 通道 `clientGraph/graph`；host settings 只读 RPC `settings/describe`（**per-call 响应上限 = 16 MiB**，与 `SETTINGS_FILE_MAX_BYTES`对齐——合法大配置永不误伤；cap 经 seam `RuntimeProbeRpcOptions.maxResponseBytes`透传——desktop 直传 control-plane `call` 自动生效，gateway runtime-manager 两处call seam 同样转发，两

端行为一致）；`gitWorktree/previewCreate` 以空输入期待`invalid-input`，在 Git 进程/仓库扫描前停止；`archiveCleanup/probe`（design 24 第三chamber 域）零参执行，accept = 形态良好的 domain carrier（`ok:true` + 对象 value健康；形态良好的 `ok:false` = 在位但异常 → fail-closed；无

legacy 回退）；`data.settings` **带既有 `$DSH_HOME` profile 数据 boot + 数据可读性探测**：0.1.7 的 `settings/describe` 成功加载活跃 Profile 且报告 `hasDocument: true` 即通过；旧树未提供该字段时，仍对 `settings.yaml` 做有界、不跟随符号链接的读取。**`data.sessions` 已移出探针集**：会话存储健康不在激活契约内——`session/list` 与 `data.sessions` 双双退出。`host.describe`与 `workspace.list` 随上游删除、不在探针集内；三个 chamber 域在空缓存形态（本次 spawn 未 seed 任何宿主域，见下）跳过，该形态期望集 = `PROBE_NAMES_WITHOUT_HOST_DOMAINS` 四项（上列四个非宿主域探针）。
- **探针形态化（design 17 §10；design 24 §7 C 的按域派生）**：`clientGraph/graph`、`gitWorktree/previewCreate` 与 `archiveCleanup/probe`三个 chamber 宿主域只在「种子缓存就绪」时验证——gateway 宿主包由连接的桌面经`/chamber/plugins` 同步，缓存缺包时托管 dsh 是纯 dsh。**期望集按本次spawn 实际 seed 的宿主域派生**（`activationProbeNamesForDomains` 于 dsh-runtime、`syncedHostDomainProbeNames` 于 gateway：空缓存 = 缩减`PROBE_NAMES_WITHOUT_HOST_DOMAINS` 四项；部分同步（2-of-3，老桌面↔新 gateway）=基础四项 + 已挂载域；全量 = 7 项），替代二元 `hostDomains` 布尔；激活裁决期望集（`probeExpectedNames`）与探针结果集同源同快照。桌面形态恒为全域验证。desktop-synced 源缺失 ≠ 版本不可用——激活照常通过，宿主层在桌面同步只写缓存之后，由显式受控重启或任意下一次 spawn（含健康自动重启与激活事务的候选 spawn）补上。
- **探测窗口与裁决**：默认 ≤60s 超时；超时**不立即判失败**——进入「继续观察 + 延迟裁决」（给慢迁移二次确认窗口），再失败才回退。
- **回退目标**：**自动回退 = 切换前版本（若曾探针通过或为 known-good），否则最近known-good**——与 §5「切回旧指针」一致，绝不在两棵坏树间交替。
- **known-good 维护**：探针通过 + **连续健康 24h 且至少 1 次成功 boot** 才推进（离线墙钟时间不算健康时间）；「上一可运行版本」= 最近 known-good。**回退连续失败一次即落内建树 + 响亮终态**。
- **延迟崩溃**：探针通过后 30s 才崩——**restart-exhausted（窗口内 M=5 次重启，设计 02 §3.6；注意与连续探活失败阈值 N=20 区分）且激活树是 override →触发一次自动回退**（复用本路径），作为状态机分支；前提是 `restart-exhausted` 已发布，即本代托管 dsh 的进程组退出已证明。

**回退的退出证明前提与延后语义（安全优先）**：自动回退只在 gate 已发布 `restart-exhausted` 之后起跑，而 `restart-exhausted` 只在**本代托管 dsh 的 detached 进程组退出已证明**后发布（02 §3.6）；被 stop()/start() 取消的耗尽代不发布 `restart-exhausted`（02 §3.6 第三判据），因此也不会触发回退。退出证明 unknown（保留写者证据）⇒ 本会话状态落 `error`、**不触发回退**：写者可能仍在写 DSH_HOME，此时快照、指针切换与数据恢复会与未证明的写者并发，正是本设计要消灭的数据面路径；这是有意的安全优先行为，不是漏触发。延后语义：activation journal 保留 `applied-monitoring` 与 `nextIntent`，下次应用/gateway 启动的启动事务按 journal 恢复/重试该回退（目标裁决复用 §3.4/§3.5），本会话的恢复入口是人工操作（幂等启动 / 恢复内建）。**被否替代**：unknown 时照旧回退（直接用快照覆盖 DSH_HOME）——把「可能仍在写的进程」与数据恢复并发，改为延后到下次启动由 journal 恢复。

- **激活门控边界（诚实声明）**：探针是 **host 侧**探测；**渲染侧**（chamber 前端 boot实例 web 资产）不在门控内——渲染侧不兼容以首屏 boot 结果呈现（boot 容错降级，设计 09§3.5/§4），boot 失败出 fatal 覆盖层，用户经 settings 换版本恢复。
- **兼容下限（硬性）**：探针 wire 形状随壳重基代漂移（rc.8 `commands.execute` 增 `images` 参数先例——方向是新宿主拒旧客户端，反方向新客户端探旧宿主同样有拒收面）。下限的单一来源 = 打包内建 dsh 版本（desktop 由已提交运行期锁派生；gateway = `packages/gateway/package.json` 的 `dshAnchorVersion` 字段），源码不写版本字面量。低于 floor 的版本**不可选用**：版本选择/安装在选择器入口拒绝（写 error，不写 pending/override）；激活事务在任何 snapshot/换指针之前拒绝 pending 目标（`target-invalid` + `retainPending`，不改数据）；恢复中的 journal 目标低于 floor 同样拒绝（保留证据，指针已切时 `runtimeBlocked`）；current/env 树在 spawn 前拒绝；env 策略**显式不对称**：desktop `DSH_CHAMBER_DSH_PATH` 开发树版本不可读时 loud warn 后放行（保开发流），gateway `DSH_GATEWAY_DSH_PATH`／生产 env 覆盖 fail-closed（server shape 不允许未知版本跨过 floor，落 `env-probe-failed`）。gateway 正常 boot（无 pending）在启动事务后、首个 `startLocal()` 前用 `resolveWorkspace()` 的实际版本对比 floor（缺省 = `dshAnchorVersion`）；低于 floor 或选择不可读时写合成 blocked 理由 `runtime-below-floor` + `operationError` 并保持 managed dsh stopped（不扩共享 `StartupBlockedReason` union，`index.ts` 的 blocked 分支不再 `startLocal`）。等于 floor 通过；非法/缺失版本 fail-closed。远端侧的「兼容下限」是**代次级**（`isCompatibleHostIdentityArm`，03 §2.2）：命中 previous 处理即拒绝，不做版本比较；本节的版本 floor 只约束本地受管运行时树与 gateway 内建锚。

  **最小/自定义 profile 的能力边界（不是版本 floor）**：远端 `current` 臂 = `desktopFiles/canOpen`，由 `workspace-files` 域提供；最小或自定义 web profile 若不挂该域，`current` 与 `previous` 臂都会 404，chamber 只能按 legacy `session/list` 命中判为待升级、或按 404 判为非 dsh。这不是版本号比较，提高/降低 floor 都不能修复；部署自定义 profile 时必须挂 `workspace-files`（design 02 §3.2）。

**持久化兼容性**。切换运行时只能恢复程序版本。工作区存储升级到 v3 时会引入默认环境，旧版会拒绝迁移后的记录，也无法读取写入过 `environment/change` 的会话。可能回退时，首次启动前备份 `<DSH_HOME>/storages/workspace.json` 与同目录的 `schedule.json`，使用 SQLite 的部署备份对应数据库。停机恢复旧副本会丢失备份后的改动，且无法恢复新会话日志对旧版的兼容性。具体步骤见[上游工作区迁移指南](../../../vendor/harness-checkout/docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.zh.md)。

**会话模式**。默认 web 配置的新任务使用智能体模式（`ptc`），通过 `run_code` 组合调用工具。传统模式（`standard`）逐个调用工具。两者都遵循会话的权限设置。在「设置 → 会话模式 → 高级设置」里可分别开启聊天模式和传统模式。极简模式默认隐藏。

**旧会话与定时任务**。原标准模式和创造模式（`cordis`）按传统模式恢复，日志保留原 ID。自定义的同名 `cordis` 预设优先。宿主会跳过对已移除的 `preset-cordis` 行的覆盖。若曾定制工具权限，先备份 profile 和外部组合包，按[上游迁移指南](../../../vendor/harness-checkout/docs/upgrade-guide/v0.4.1-alpha.1/session-modes/guide.zh.md)在恢复任务前核实目标预设的限制。自定义预设要使用电脑操作，需显式装入 `@deepseek-ai/dsh-tool-cua`。

**搜索索引与回退**。正文搜索使用 `sessionSearch`，默认从会话持久层建索引，缓存位于 `<DSH_HOME>/cache/session-search/`。`session-query-sqlite.openAt` 不再控制正文搜索。需要完整回退时，停机备份整个实例数据目录和外置存储。回退前再次停机，将升级后的数据另存，再还原同一时点的快照并切回旧程序。快照不包含升级后的新增会话和后续修改。搜索缓存无法代替会话日志。

### 3.5 `resolveDshWorkspace` 与失效规则

优先级：`DSH_CHAMBER_DSH_PATH`（env）→ userData override（未失效时）→`resourcesPath/vendor/dsh`（dev：ref-dsh → pkgDir/vendor/dsh → null）。override记录 `{shellVersion, chosenVersion, resolvedVersion, pending, swapAttempted, selectedOnly?}`。 开发环境显式指定工作区时，尚未生成清单的内建目录不阻断启动。可读的精确内建版本仍作为兼容性下限。打包应用始终要求有效的内建版本，否则拒绝启动。

**gateway 解析链（§9.3）**：`DSH_GATEWAY_DSH_PATH`（env，恒最高）→override（未失效时）→ 内建锚（`--dsh-path` ?? `findDshWorkspace`）。失效基准`shellVersion` = gateway 包版本；"恢复内建" = 经 §3.3/§3.7 完整激活事务回落锚链，成功裁决才删除 override/journal。既有"仅设 `DSH_GATEWAY_DSH_PATH`"的部署行为不变（env 恒最高）。
  - **gateway update 的内建锚同步（部署纪律）**：gateway 发行与其配套 dsh基线（内建锚版本）同代发布，基线随资产携带（`packages/gateway/package.json` 的 `dshAnchorVersion`；install-gateway.sh 常量 = release.yml env = 该字段，release-preflight 硬断言）。`install-gateway.sh update` 默认（`--dsh-upgrade`）热切换 gateway 后把 dsh-anchor **staging + 原子交换**升级到该基线——首启 F4 回落即落到新基线；`--no-dsh-upgrade` 或交互拒绝保持升级前锚版本（pin），旧资产无该字段时回退运行脚本常量；失败随 update 统一回滚（旧锚换回先于重启旧服务）。

- **gateway staged selection 证明**：select/apply 分步。仅当 select 当下 `current`本就缺失（内建锚是权威）时写 `selectedOnly:true`，允许“已缓存/已安装但尚未 apply”的选择与空 pointer 共存；用户树 v1 正生效而只 stage v2 时必须写 false/省略，随后 v1 pointer 丢失仍 fail closed，绝不能借 staged v2 静默回落内建。apply/rollback 清除此证明并写 pending；解析器只接受完整、未失效的 staged 形态。

- **失效规则（覆盖 override 与 pending）**：启动时 `shellVersion ≠ 当前壳版本`→ override 与 pending **一并失效**。**失效 = 标记失效（保留记录、版本树与快照）**而非删除——F4「自动恢复上一 override 树」依赖记录存活；「恢复内建」仅在内建锚探针通过后显式删除。
- **回落保护（F4）**：回落内建树后跑数据可读性探测——用户曾用较新运行时并迁移过数据、内建 pin（`bundle:dsh` 从已提交运行时锁派生，不随壳版本自动移动）可能读不了新格式数据；探测失败→ **自动恢复上一 override 树（受保护类，仍在）+ 响亮提示**。恢复目标必须 ≥ floor：上一 override 树低于 floor 时按「回退目标无效」降级到内建（=floor，既有 `fallback-builtin` 路径），不探测/保留不受支持的树；内建也读不了新格式数据且无 ≥floor 候选时，落响亮失败 + 快照保留，恢复入口 = 「恢复内建」或安装/选择 ≥floor 版本（不静默跨代回退）。降级在 pre-swap 数据恢复完成后**直接进入** `fallback-builtin` 块（validate / stopHost / `switchPointer(null)` / probe 内建），不再 probe 或提前返回旧树；内建探针通过时结果是 `failed` + `failureKind:'terminal'` + `retryAction:null`（不是 `rolled-back`），内建也失败时 `runtimeBlocked:true` 并保留快照/证据。「单调向前」**仅对壳版本成立**（§7）。
  - **中断失效自愈（gateway/desktop 启动 F4 门）**：「durable 失效 = 回落裁决已提交」有一例外——F4 首事务被中断且其 intent journal 丢失（如安装器健康超时回滚旧壳、旧壳消费新壳 journal）会把 durable 状态卡在「current 指针仍在旧树 + override已失效 + 无 journal」：启动事务报干净、首个 startLocal 的解析却 fail-loud（gateway `resolveWorkspace` 抛 'current pointer has no matching active override'，进程崩溃循环且无 HTTP 恢复面；desktop 永久阻塞且无恢复动作）。指针-有效 + 已失效 +journal-缺失唯一对应「裁决已提交、事务从未持久启动」（settled 失效必为指针已清或记录已重新激活），故两 owner 的启动 F4 门在该指纹下重新武装 shell-invalidation事务（快照 + 探针门控回落内建；陈旧 lastOutcome/swapAttempted 按fresh-transaction-supersedes 清除；settled 不触发）。兄弟 fail-closed 状态（override 缺失 + 指针在、旧壳 builtin journal）不在自愈范围，保持各自的阻塞/恢复面。
  - **gateway F4 启动门（与 desktop 对齐）**：两 owner 判据同一——fresh mismatch（记录未失效 + shellVersion 失配）在 journal 为missing / applied-monitoring / intent（旧壳事务被 F4 intent 替换）时武装；仅 live 事务 phase（prepared/switched/restoring…）不武装——旧壳在途事务保持各自的 journal-mismatch 阻塞 / rollback-continuation 语义（writeActivationIntent亦拒绝覆盖）。回归测试：runtime-start-lease-invalidation.test.ts FRESH-shell 两例（稳态 journal+ intent 替换）。
- **失效的用户可见记录**：壳更新导致运行时选择失效时，settings记录一行「因应用更新，dsh 运行时已回落内建 vX（原选择 vY 保留，可重新选用）」——用户的运行时选择**绝不无声消失**。
- **pending 清除与重放**：pending 清除与探针裁决**同一次原子写**（override.json单一事务）；重放幂等——当前指针版本 == pending 版本 → 跳过切换直接探针；快照记录 pre-swap 时间戳。
- **恢复内建在 dev/env**：`DSH_CHAMBER_DSH_PATH` 优先于 override → UI 对 env 来源显示标记「(env)」且禁用版本 mutation；非 env 的 dev 来源仍走 reset-builtin完整事务，成功后回落现有 fallback 链。
- **dev 工作流边界**。有效的用户 override 优先于 dev 的 `ref-dsh` 回落。持续调试源码树时用 `DSH_CHAMBER_DSH_PATH` 指定生效路径。Swift 开发壳的 userData 默认是 `~/Library/Application Support/dsh-chamber-dev`，可用 `DSH_CHAMBER_SHELL_USER_DATA` 指定，运行时树与快照随该目录隔离。 [目录解析](../../../macos/Sources/DSHChamber/ChamberResources.swift) · [运行时选择](../../../packages/desktop/shell-core.ts)

[磁盘核算](../../../packages/dsh-runtime/src/dsh-runtime-store.ts)遍历运行时目录与 `dsh-home.old*` 备份，版本数与分类来自同一次顶层目录枚举。一次遍历最多并行读取 8 个节点，按批等待读取全部结束，默认每 512 个节点让出事件循环。符号链接仅计自身。顶层条目已消失按零处理，嵌套条目消失或目录读取失败会中止核算。分类按路径累计，未分类项目在本类内按设备号和 inode 去重，`totalBytes` 在全部目录间按同一标识去重。跨类硬链接会使总量小于各类之和。APFS 克隆共享的物理块无法由 stat 精确区分。

[Gateway 磁盘缓存](../../../packages/gateway/src/runtime-disk-projection.ts)从每次遍历开始计时，普通状态查询在 30 秒内复用结果。缓存失效后，旧遍历的结果不能写回缓存。安装准入绕过缓存，失效后的首次查询或安装准入若遇到旧遍历，会请求[有界补跑](../../../packages/dsh-runtime/src/coalesced-refresh.ts)。同一批请求至多遍历三遍。触顶时新加入者共享最后一遍结果。

### 3.6 状态机与 UI

**状态转移表（实现与验收契约，含全部转移）**：

```
idle → checking → available → downloading → installing → installed/pending
  →（下次启动或 [立即应用]）applying → applied | rollback | failed
pending → [恢复内建]（清 pending，放弃切换）→ idle/checking
pending → [立即应用]（addendum §5.1）→ applying；恢复内建仍是唯一"中止待应用切换"逃生口
applying → 回退连续失败 → 落内建树（终态）
applied → 下一周期 checking；rollback/failed → 终态（回滚后可再选版本）
任意态 → error（网络/校验/安装/探测失败，带 error 分支）
```

- **pending / applying 为终态门**：pending 期间除 `[恢复内建]`（连带清 pending）与 `[立即应用]`（addendum §5.1）外动作禁用；选当前激活版本 = no-op；周期/手动检查挂起；**单飞守卫覆盖 install+apply 全程**。
- **gateway 安装与激活隔离分层**：`installing` 只锁 runtime writer/registry 变更并投影下载进度，proxy 与 feature consumers 保持可用；只有 snapshot→switch→probe 的 activation quarantine 令 `canExposeLocal=false`；candidate/rollback candidate 在 probe verdict 前不得 attach，裁决后按权威 connectionState 重同步。
- **applying 相位门控**：applying（快照分钟级）期间本地卡片「启动」与任何 spawn 入口禁用（状态行「应用 dsh vY…」），杜绝与「未决切换前绝不 spawn」竞态。
- **快照失败中止态**：中止本次 + 置「快照失败」标记（settings 可见 + [重试应用]/[恢复内建]），不自动每启重试。
- **settings 落点（per-server）**：「dsh 运行时」段挂在每个服务器自己的设置段列表（注册/顺序见下方组件树；本地 = 完整管理面，gateway = 经反代触达 `/chamber/runtime`，§9.3；dsh 本体 ssh/http 直连不挂载）。
- **应用相位与启动门同源**：`failed/rollback/applied/snapshot-failed/available/pending/error` 到 `applying` 的相位由唯一启动门投影；`idle` 不被自动强进 `applying`；`checking/downloading/installing` 等忙相位在 `setRuntimeGate(true)` 前 join/pending，不新增状态机边。启动阻断统一为 `blocked { reason, cause, retryable }`（cause 五值见 design 02 §3.6），automatic retry/ensure 仅消费 writer-quiescence/runtime-gate 的 retryable=true；终态元数据损坏与 incomplete 不自动重试。`RUNTIME_RETRY_RESTORE` 只对 `half` 开放；`incomplete` 永久，`corrupt`/`unknown` 清除为 `restoreOutcome:none`，不提供 `recover-metadata` 退路。`runRuntimeStartup` 的 incomplete 事务分支同样写 `canRetryRestore:false`。 只读、env 和受管启动路径在恢复完成后立即发布本次恢复结果并关闭恢复重试，后续兼容性探针失败也不会重新显示上一次的 `half`。
- **结果文案按分支**：完整恢复「已回退 vX，数据已恢复」；半态「运行时已回退 vX，**数据恢复失败**（保留现场 .old）」；启动补完失败「数据恢复未完成（现场保留），请勿删除 dsh-runtime 目录」+ [重试恢复]；绝不无条件宣称「数据已恢复」。
- **「状态 × 可见动作 × 文案」矩阵（UI 验收契约）**：覆盖全部状态（含 error/swap-attempted/快照失败/半态/恢复失败），每行 = 该状态可见动作与状态行文案；纯矩阵与主进程合法转移边表同源；损坏元数据恢复能力由主进程权威投影，renderer 不能伪造路径/版本/capability。
- **版本来源双读**：「内建 vA」（resourcesPath；gateway = 部署锚）+「激活 vX」（resolve 结果）；connections 本地卡回显「dsh 运行时 vX」。
- **文案**：zh/en 走 `dsh-chamber.settings.bridge` 命名空间；key 集由 `typecheck:settings-bridge` 的 `Record` 类型强制（`verify:i18n` 只查文档对，插件文案另需 hash-record）。

**前端显示规格（per-server 段）**：
- A. 版本概览：主行「dsh 运行时 vX（激活）」不带来源 tag；副行（激活≠内建）「随应用内建 vX」、gateway「部署锚 vX」；env 来源显 `(env)` 并禁用版本/registry/restore mutation（`[重启 dsh]` 仍可用，两 owner 一致）。
- A. 版本选择器：置顶当前版本（内建行加「内建」后缀）→ 其余 registry 版本 semver 降序 → 离线追加缓存「已缓存」；默认选中当前激活版本；`latest` 只投影不展示；`belowBaseline` 投影且**选择低于基线的 runtime 时给提示**：选择器选项标「低于兼容基线」（本地与 gateway 两支共用）；低于基线 = 不可选用（选择/安装即拒绝），动作行提示改为「所选版本 vX 低于兼容基线：不可选用，请选择不低于基线的版本（内建版本即基线）」——启动门仍是首屏 fatal 覆盖层，但正常路径不会再以「选择后 boot 失败」的方式暴露。
- A. 动作：`[更新到 vY]`/`[切换到 vZ]`（仅所选≠当前激活时显示；相位门控期保留但禁用）/`[恢复内建]`（仅激活≠内建；pending/applying/snapshot-failed 逃生口随主进程 allowedActions）/`[重启 dsh]`（8）；落位与按钮集见组件树；任何 locale 下单行成立。
- A. 版本源行：只读当前源 + `[检查更新]` + `[编辑]`⇄ 编辑态（`npmjs（默认）`/`npmmirror`/`自定义…`；桌面走原生确认；自定义走 §6 URL 白名单）；检查由宿主进程执行一次并对失败回显原因。
- A. 状态/进度行：无块标题与 claim 类文案；机器状态用彩色徽标（正常/检查中/下载中/安装中/待应用/应用中/回退中/重启中/切换失败/快照失败/恢复受阻/启动受阻/操作失败/错误/元数据异常，绿/蓝/黄/红四色）；详情行只承载真实状态/操作/终态（失败文案脱敏）。
- A. 失败记录行：仅失败时「vY 安装失败：<原因> — 建议升级 dsh-chamber / 重试」；失败现场清除仅本地（`dsh-chamber:runtime-clear-failure` → `clearRuntimeFailure`；gateway 无清除按钮，登记偏差）。
- A. 快照与占用事实块（`.runtimeDiskFacts`）展示快照、失败态「快照失败：<原因> [重试应用] [恢复建]」及 §3.5 的磁盘核算结果。
- A. 重启 dsh（刷新插件挂载）：二次确认后受控重启（SIGTERM 进程组 → 1s → SIGKILL → 重新 spawn（同端口/P+1）→ 就绪探测）；语义 = host 包 seed thunk 每次 spawn 前重求值、boot 重读 DSH_HOME profiles + `--patch` overlay、前端页面不重 boot；页面 client 行刷新走 design 09 §3.7 的 per-instance `pluginEvents` Remote 流（投递层重连归 api-gateway fork 的 `$stream` 策略；设置面 resync 以 close+re-open 换取新 baseline，成帧即整图热同步）；通道持续不可用退回 boot 现状（须手动重载页面/重启应用）。
- A. 互斥：与健康状态机 `restarting` 单飞互斥、applying 期间禁用；失败不回滚、不改指针（同一激活树，仅进程级刷新）；per-server：local = `restartLocal()` 事务（§9.3），gateway = `POST /chamber/runtime/restart`（202+轮询）。**完成确认不重载窗口**：`restart-window-reload.ts` 的 page-owned completion 不存在。
- [运行时面板](../../../packages/dsh-chamber-client-ui-settings-bridge/src/client/DshRuntimeSection.tsx)按来源类型、实例 ID 和指纹重建，确认框与操作状态归当前面板。版本选择和仓库字段共用展示逻辑，本地订阅与网关请求各自管理。桥未就绪时禁用控件并显示占位。单个面板内检查、仓库修改与运行时写入共用同步互斥，网关状态轮询等前一次结束后再开始。
- [桌面启动装配](../../../packages/desktop/runtime-startup-host.ts)让发布、操作、激活事务、回退与恢复共用一个启动门和写入约束。各阶段依赖由装配入口传入。
- **Rejected alternatives（来源切换与启动）**。跨来源保留确认框会把旧目标的操作带到新面板。各启动阶段自行创建写入门会让同时到达的操作绕过互斥。

-- 接线范围：本段「重启 dsh」两形态、gateway 卡「重启 dsh」/「启动实例」、插件对话框 footer 重启与全部 restart-to-apply、ssh 卡「重启实例」（仅 dsh 目标）都**没有任何页面级收尾**（gateway 两态仍按 `pollGatewayReady` 确认）；本地卡「启动」/写者接管、本地「立即应用」/「重试应用」/「重试恢复」只执行事务本身；「重启网关服务」（systemd）不改变实例插件集，**不接**。

**被拒替代**：①只重挂该来源的页内壳——换不掉已加载 id 的实现，也覆盖不了 rev 变化（宿主行 rev 是文件 metadata hash `sha1(mtimeMs,ctimeMs,size)`；真正的 `restart-required` 来自文件改写，只有窗口重载才能换掉旧实现）；②单插件热替换（vendor `invalidate → 装载 → registry-first teardown → 清样式 → entry.refresh()`）——要在 chamber 侧重实现 HMR 换血纪律（样式重复注入、依赖闭包、跨来源同 id 共享），成本风险远超收益，只登记为将来可选；③恢复整份 `restart-window-reload.ts`——把「重启实例」与「插件换血」重新耦合，且对不改插件集的 systemd 重启路径也 arm；④「结算后 250ms 去抖再请求」——一次安装流最多两次结算，代价有界；⑤「事实条倒计时 + 取消」——需新增 per-source pending-reload 事实通道（TODO 未排期项）；⑥「仅手动重载」——不自动刷新正是主诉求；⑦「仅插件分节激活时自动重载」——需新增「当前分节」事实通道，且同 document 其它分节仍看陈旧插件集。
**重订阅判据（负面契约）**：`lastFrameAt >= startedAt` 不得作为跳过重订阅的捷径——「到过一帧」≠「最终图已到」（`rebuilt` 按条目逐帧、主题可能随后冻结），跳过会在丢帧场景留下静默 stale（design 09 §3.7①）；每次插件图结算都重订阅，不看帧新鲜度。
**两类 restart 的区分**：`installBundle` 对已安装包返回的 `restart-required` 是宿主级 notice（不落页面 `pluginDiagnostic`、面板不误导），与页面级 restart 事实是两类；后者才进本收口。

**B. connections 本地实例卡片**：加一行/chip「dsh vX」，读同一 resolve 结果（桥未就绪回落 `window.dshChamber.dshVersion`）。

**页面结构与样式（per-server 段；实现细节以源码为单源）**：
- 结构：settings 壳在服务器设置段列表的 agent-presets 之后追加 `settings.section`（id `dsh-runtime`、order 31；connections 是壳的固定 nav、不占 ledger order）；不出现在 `__general`；该段在该来源自己的 boot ctx 上注册（settings-bridge `apply`，随 chamberBridge roster 投影 reconcile），投影不可识别时只 `console.error` 不抛错。
- 每服务器分支（同一段、同一视觉，事实与动作随实例路由）：local = 完整管理面（规格 A 全量，动作走既有 IPC，重启 = `restartLocal()`）；gateway = 同一段、经 `/api/i/gateway-<id>/chamber/runtime/*` 反代（不接触 token，§9.3），重启 = `POST /chamber/runtime/restart`；dsh（ssh/http 直连）**不挂载**（远端运行时 systemd 部署、无 `/chamber` 通道，重启经 connections 卡 `restart_service`）。
- 行序（组件树）：`.generalGroup` → h3 段标题 → `.updateVersionRow`（版本概览 + 状态徽标/详情行）→ `.runtimeSelectRow`（选择器 + 更新到/切换到 + 重启 dsh）→ `.generalRow`（版本源）→ `.updateStatusLine`（恢复行动行 + 失败记录 role=alert）→ `.runtimeProgressBlock`（aria-live）→ `.runtimeDiskFacts`（快照 + 占用，段尾）；connections 卡 `.localMeta` 追加 mono 版本 chip。
- 样式：全部走 `--dsw-alias-*` token + 官方 settings-section 词汇（`.generalGroup` gap 8px、段标题 12px/600/upper、主行 13px primary、副行/hint 12px tertiary、字段 label 14px/500、下拉 8px radius/12px、状态行 13px、失败行 12px error、chip mono 12px）；动作按钮一律官方 `ui-primitives Button`（primary/outline，size sm、禁用 opacity .4）；下拉箭头统一 `IconChevronDownOutlineRegular`；空/占位纪律：桥未水合时控件 disabled + 占位，绝不假 off/假「已是最新」。

### 3.7 用户数据保护（跨版本数据安全）

**事实基础**：运行时树与用户数据（DSH_HOME = `<userData>/state/dsh-home`）物理分离——切指针不动数据目录，chamber 自有数据不在切换链路上。真实风险只有：① 新版本读旧格式数据不兼容；② 回滚后旧版本读新版本写过的数据失败。

**方案（单一 DSH_HOME 跨版本共享 + 切换前自动快照）**：

- **数据跨版本延续**：DSH_HOME 恒定，升级后会话/工作区无缝可见；
- **快照**：每次切换前，在 **reaper 之后、spawn 之前**（§3.3 顺序），对 DSH_HOME做**静止拷贝**（断言无存活写者）到 tmp → 原子发布到`snapshots/<源版本>-<时间戳>/`（**源版本 = 切换前活跃版**）。**不变量：无快照不切指针**——快照失败（ENOSPC/权限）→ 中止 + 快照失败标记（§3.6）；
- **数据可读性探测**（§3.4）：新版本启动后由 `data.settings` 行验证活跃 Profile 的设置读面；无 `hasDocument` 字段的旧运行时继续校验 `settings.yaml`；会话数据可读性不在契约内（§3.4 已移出探针集）；
- **失败回退 = 切回旧指针 + 恢复快照**。**恢复协议（两阶段 + 幂等补完）**：写 `restore-in-progress` 标记 → `DSH_HOME → DSH_HOME.old` → `snapshot →DSH_HOME` → 删标记。**补完只按持久 phase 与精确路径状态推进**，不以“目录非空”猜完成；快照缺失时保留 `.old` 与 marker 并响亮失败（§3.6 文案分支）。restore marker 经有界 `O_NOFOLLOW` 描述符读取、单硬链接与父目录/inode 前后复验；dangling/external symlink、多硬链接或不安全 staging/home/backup 目录一律视为未完成，**绝不**跟随、chmod 或清 marker。数据与树回退**分别跟踪**（半态显式可辨）。`dsh-runtime`、`snapshots`、`pre-rollback` 与 DSH_HOME 父目录同样要求真实目录及稳定parent identity；root symlink 时快照、遍历、prune/cleanup 整轮 fail-closed，**绝不**向外部目录写入或删除。
- **手动回滚数据语义（显式取舍）**：**手动回滚 = 恢复到目标版本上次活跃期的数据**（= 其作为源版本时的快照）；回滚前**当前活跃数据暂存`<dsh-runtime>/pre-rollback/<时间戳>/`**（保留至下次切换，上限 1 份）——回滚不丢弃当前数据，且用户可反悔。目标版本无快照（保留范围外） → 用当前数据 + 探针兜底（既有路径）。
- **快照保留**：当前/known-good 每个来源版本保留最新一份；激活 journal 与失败现场精确引用的快照绝不删除；另保留最近 3 份未受保护快照；pre-rollback 暂存上限 1 份。恢复标记或 retention 元数据损坏时清理 fail-closed（保留而非猜删）。
- **清理依据**。失败记录目录在首次检查时不存在，才按无记录处理。目录是链接、不可读或枚举期间身份变化时，保留版本树和快照。设置页每次列举可清理版本只读取一轮保护记录。实际删除时重新核验，以覆盖展示后发生的安装、激活或恢复。
- **损坏选择元数据的显式恢复**：`current` / `override` / activation journal 损坏时本地实例先隔离；主进程仅在 writer/reaper/restore 静止且内建版本可验证时投影[保留数据并恢复内建]。原生确认后先把完整 DSH_HOME 发布到私有 recovery stash，再逐个原子归档原始元数据字节，最后隔离启动内建树并执行完整探针；任一崩溃点由durable marker 幂等续作，探针未全绿绝不开放代理。正常 profile 与 dangling symlink只按链接实体保存、绝不读取目标；目录身份复制前后复验，多硬链接与特殊文件fail-closed，避免 TOCTOU 越界或改写旧证据。
- **恢复标记自身损坏（二阶恢复）**：仅普通、可读、单硬链接 marker 可由同一无参可信动作显式 rescue。实现使用独立 `metadata-recovery-rescue-data/<id>`，在新完整DSH_HOME stash 与旧 marker 的长度/SHA256/身份副本落稳后以一次 rename 提交新 marker；旧 `metadata-recovery-data` 整树不改，commit 后仍复用普通续作的archive/probe/finalize。marker 是 symlink、特殊文件、不可读或多硬链接时保持隔离并保留现场，不猜测修复；rescue data 与 commit 前 orphan 均纳入逻辑磁盘配额。

**诚实边界（写进契约）**：chamber 保证「数据不因版本切换而丢失/损坏不可恢复」（快照兜底 + 两阶段恢复 + 幂等补完 + 无快照不切换 + pre-rollback 暂存）；**不保证**「新版本 dsh 一定能读懂旧数据」——数据迁移是 dsh 官方责任；读不懂走回退，数据仍在快照里。

## 4. 运行期安装细节
实现细节以源码为单源：`packages/dsh-runtime/src/runtime-installer.ts`（安装/命令/env scrubbing/源钉死）、`allow-builds.mjs`（allowBuilds 单一来源常量）、`prune-runtime.mjs`（prune 规则）、`packages/desktop/scripts/prepare-python-payload.mjs`（primary-runtime 载荷）；本节只留契约要点。

- **内嵌 pnpm（新增运行时依赖，显式声明）**：desktop dependencies 增加 `pnpm`，钉精确版本（单源 = 根 `package.json` 的 `packageManager`）；放置 = extraResources（实体盘、非 asar 内）；install 子进程纳入 will-quit 回收。
- **安装**：work manifest 写 `dependencies["@deepseek-ai/dsh"] = "file:./dsh-runtime-package.tgz"`，`node <pnpm>/bin/pnpm.cjs install --config.node-linker=hoisted --store-dir <userData>/dsh-runtime/.pnpm-store --cache-dir … --registry <所选源> --fetch-retries=0`。
- **源钉死**：安装子进程 env scrubbing（只留 PATH + HTTP(S)/NO_PROXY）+ HOME/XDG_CACHE_HOME 钉到 `.install-home`/`.xdg-cache` + `NPM_CONFIG_USERCONFIG` 指向壳自管空文件 + 显式 `--registry`；registry 源用户自设（settings 版本源，URL 白名单 §6，非秘密），**不做按 locale 的静默默认切换**（语言≠地理位置，换源=换信任锚）。
- **allowBuilds**：单一来源常量放行 6 项（node-pty / koffi / fs-ext / protobufjs / @google/genai / @deepseek-ai/dsh-subprocess-local）+ 显式否认 `msgpackr-extract`（运行时闭包不含）；work 目录必须先写 pnpm-workspace.yaml 且不得位于其祖先下；**白名单 miss 是硬失败**（ERR_PNPM_IGNORED_BUILDS）→ UI 引导升级 chamber（「不等 chamber 发版」对这类版本不成立）。
- **prune 打包纪律**：规则单源 `prune-runtime.mjs`（bundle 与运行期安装器同一实现）；版本切换 = current 指针原子写（不搬 bundle-swap 目录 rename）；`docs/`、`skills/`、`references/` 三个面上任意深度的 Markdown 是运行时内容 → prune 保留：`docs/` 是插件 bundle 详情页读 locale `meta.detail` 指名的文档，`skills/` 是技能正文（provider 以 `new URL('../skills/…', import.meta.url)` 读取），`references/` 是技能参考文档（`import.meta.resolve` 的路径被写进创建流程 prompt）；三面都只能从包内相对路径读到，没有外部 assetRoot 可替代。其余 Markdown 裁剪。声明目标（详情文档 = `docs/DETAIL*.md`；技能面 = `skills/`、`references/` 下 Markdown）prune 前后逐项比对，删掉即封装失败；安装树里一条技能面 Markdown 都没有时同样封装失败（防上游把技能面移出这两个目录后核对静默通过）；数量以 collector 实测为准，不硬编码清单。规则漂移由 `PRUNE_RULES_REVISION` 进入封装 manifest（v2 起含 `skills/`、`references/` 保留面；Windows 目标另裁剪 `libreoffice-kit/frame-forwarding/prebuilds` 到目标平台并按 PE magic 移除非目标 Mach-O/ELF/PE arm64 等 `.node`，`PRUNE_RULES_REVISION` 与 `dsh-runtime` dist 同步更新）。Office 包的 `assets/` 下 Markdown 同属运行时内容，封装前后按技能面核对；其他包的 `assets/` 按常规裁剪。旧布局仍可使用外部 `assetRoot`（§4.2）。运行期安装树同规失效：安装 manifest 的 `dsh.pruneRevision` 与当前规则不一致（含旧 chamber 未记录该字段）即按「可替换」处理，重装会覆盖；激活/启动判定不读该字段，升级 chamber 不会拒绝已选中的旧树（旧树需重装才拿到技能面 Markdown）。
- **供应链/浮动/路径/磁盘**：信任模型 = 钉源 + 精确版本 + integrity + allowBuilds fail-safe（用户选择安装即显式接受）；无 frozen lockfile → pnpm 解析最新传递依赖，冒烟（`bin.js --version` == 目标版本）+ 探针兜底；registry 版本串进路径前强制 EXACT_SEMVER 预校验 + 拒绝 `/`、`\`、`..`，tarball 302 最终 origin 同白名单 + 强制 HTTPS；安装中断残留启动判活清理，新安装超 10 GiB 软阈值 fail-closed；用户清理只允许 inactive 且 explicit-retained 版本（writer fence 内重读保护集，受保护必须响亮拒绝）。
- **发布**：prune + 冒烟后写精确版本/源/SRI/关键文件 SHA-256，原子发布为只读版本树并复验（半成品绝不当作已装、既有有效树绝不覆盖）；一次 source-bound 顶层下载（metadata `{origin,version,tarball,integrity}` 先绑定，pnpm 从本地 `file:` 安装）；metadata 用简略 packument（`dist-tags.latest` 缺失回退 max semver/报无法推荐）；integrity 粒度 = 顶层 SRI 钉死 + 传递依赖各自 integrity + 关键文件摘要/冒烟/探针兜底。

### 4.1 已否决的替代方案——裁剪与运行时 Markdown
- **只保留 locale `meta.detail` 指名文件**：少留约 405 KiB，但 prune 会与上游文档约定耦合；取「保留 `docs/` Markdown」超集，只对声明的详情文档负责。
- **删掉 `*.md` 裁剪规则**（约 +1429 文件/10.5 MiB，但顶掉 Windows 逐文件解压目标）/ **改上游 `readPackageDocument`**（上游要求 fail loudly）/ **保留包根 README 作详情回退**（`README.zh.md` 不匹配 readme 名规则）：均不采纳。
- **核对只在封装期做**：运行期安装器复用同一 prune 实现但不二次断言保留面——它不知道上游「应有哪些」技能面文件，按目录名断言会与上游布局耦合；封装期 guard 只覆盖 pin 树，运行期装的任意版本若把技能面移出 `skills/`/`references/` 会安静发布缺件树（由 §3.7 的 `pruneRevision` 失效与本节已知限制承接；详情文档同理，宁可降级也不阻断安装）。
- **已知边界**：包内 `assets/**` 仍被裁 → 本地启动行用外部 `assetRoot` sibling（§4.2），bundle 同名行 id-targeted disable（三态：缺失=跳过+诊断 / 在=disable / 改名=loud）。
- **只保留 `docs/` 的 Markdown（v1 行为）**：`skills/` 与 `references/` 下的 Markdown 同样被裁 → 技能目录照常列出条目、装载却以 ENOENT 失败（`official-plugins` / `personalized-pages` / preset `dsh-doc` 三处实测），创建流程还会拿到不存在的参考路径；这些文件只能从包内相对路径读到、没有 assetRoot 替代，不采纳（§3.7 的三面保留面即为此）。
- **`assets/` 下的运行期 Markdown（已知限制）**：`dsh-skill-badge` 的 `assets/dsh-badge.md`（`lib/index.js` 以 `new URL('../assets/…')` 在 `get()` 里读取）仍被裁掉，启用该 opt-in bundle 后技能装载同样 ENOENT。不并入保留面：`assets/` 是 chamber 既定不读的包内资产面（office skill 走外部 `assetRoot`，§4.2），按包登记保留路径属单独裁决；在补面之前，发布说明不得声称「运行期 Markdown 已全部保留」。
- **把保留面收窄到「包根 `skills/`」**：需要识别包边界（hoisted 顶层实体目录 vs `.pnpm` 隔离布局 vs 嵌套包），收益为零，且漏掉 presets/模板里的技能目录；不采纳。
- **按包白名单**：上游新增 skill 包或改目录即失效，每次 dsh pin 升级都要重新审计；不采纳。
- **静态扫描代码里被读取的 Markdown**：`new URL` 拼接、`import.meta.resolve`、模板字符串与 `join` 让规则脆弱、也无法在 prune 时判定运行期可达性；不采纳（按三个目录名收口）。

### 4.2 内建 primary-runtime 载荷（Swift 本地 full / Windows Electron python-only）
- 范围 = **macOS Swift flavor（full：python + node + pnpm）** 与 **Windows Electron 腿（python-only win-x64）**（design 25 §3.2 sidecar 装配；design 23 §5）；remote（gateway/SSH）不随包、不做 provisioning。它与 §3/§4 的「dsh 运行时版本树」是两份东西：前者供上游 `load_workspace_dependencies` 使用，后者是可切换 dsh 宿主树；唯一版本交集 = pnpm（单源 = 根 `package.json` 的 `packageManager`）。
- **布局/生成器**：`primary-runtime/` = `runtime.json` + `dependencies/{python,node,pnpm}`（python-only 只有 python）；`office-skills/` 为 sibling；生成器默认 python-only，`--with-node`/`--with-pnpm`（隐含 node），目标平台由 `--target <platform-arch>` 选择。Swift 腿 = mac-arm64 `--with-node --with-pnpm`；Windows Electron = win-x64 python-only（`dependencies/python/python.exe` + `Lib/site-packages`；`--with-node` 的 win32 布局 `dependencies/node/bin/node.exe` + `LICENSE` 由 Node zip 归档支持，首发 Electron 载荷不启用）。
- **单源/校验**：Node 版本+sha256、CPython/wheel 坐标来自 `primary-runtime-lock.json` 的 mac-arm64 与 win-x64 targets（逐字镜像上游 pin 锁；本仓不独立联网复核字节，首次真实构建按 sha256 fail-closed）；pnpm 版本读 desktop `dependencies.pnpm`（`pnpm-pin` 门禁锁步）；`--verify`（发布门）校验格式/解释器/发行版精确命中/无未登记发行版/Node+pnpm 在场且版本一致/无外平台原生包；`payloadDigest` = sha256 over 锁输入 + pnpm 版本（不含时间戳），改任一构件即新身份。
- **安装语义**：本地启动行以 `config{source:<primary-runtime 目录>, root:<DSH_HOME>/dsh-runtimes/dsh-primary-runtime}` 挂载（design 09 §3.5）；首次 `load_workspace_dependencies` 由上游 `installPrimaryRuntime` 复制到 root（保留 python 相对别名、其余链接实体化），返回安装后绝对路径与发行版版本；不改 PATH、不注入 env。
- **Office 技能资产**。裁剪保留 `@deepseek-ai/dsh-skill-office/assets/`，供 Web 组合中的官方 provider 读取。同级 `office-skills` 携带 `office/SKILL.md` 以兼容旧裁剪载荷。准备脚本逐文件原子更新并清理多余文件，`--verify` 核对清单及可读的上游源摘要。OfficeKit 由上游包解析。首启模板与本地覆盖规则见 [客户端装载设计 §3.5](../client/09-client-plugin-runtime-loading.md#35-加载契约端点seed-与去重集)。
- **载荷闭包（量化，现行 pin）**：闭包内 334 个包随包 `src` ≈24.63 MiB/2834 文件，`@deepseek-ai/dsh` 的 `docs/` ≈491 文件/5.80 MiB；上一运行时线旧量化按当前载荷作废；`validateVendorDshDocs` 构建期 fail-closed（docs 目录 + `user/index.md` + `upgrade-guide/README.md` 在场可读）。
- **启动行挂载面**。启动行由 `createControlPlane` 的 `startupPluginCapabilities` 按目录存在性逐能力挂载：macOS Swift sidecar 传 `primaryRuntimeDir` / `officeSkillsDir`（sidecar 装配目录）；Windows Electron 的 `main.ts` 同样传 `primaryRuntimeDir`（打包态 `process.resourcesPath/primary-runtime`、dev 态 `packages/desktop/resources/primary-runtime`）与 `officeSkillsDir`（打包态 `process.resourcesPath/office-skills`、dev 态 `packages/desktop/resources/office-skills`）；Windows 包随包并校验 primary-runtime 与 office-skills（`beforePack` 从 vendor `skill-office` assets 生成、`afterPack` 与 `test-windows-pack` 校验 `office/SKILL.md`），dev 态未 prepare 时控制面按缺失目录跳过对应能力（不致命）；primary-runtime 按平台布局校验（Unix：`dependencies/python/bin/python3` + `lib/pythonX.Y/site-packages`；Windows：`dependencies/python/python.exe` + `Lib/site-packages`）。提供的受管 Python 为 Web profile 提供 `chamber-workspace-dependencies`；Office 复用和回退遵循 [客户端装载设计 §3.5](../client/09-client-plugin-runtime-loading.md#35-加载契约端点seed-与去重集)；`office-kit` 由 Web bundle 挂载。
- **Windows Electron 装配/发布腿**：`pnpm run build:desktop` → `prepare-python-payload --target win-x64` → `electron-builder --win --x64`；`beforePack` 运行 `prepare-office-assets` 生成 `resources/office-skills`，`afterPack` 与 `test-windows-pack` 校验 `resources/office-skills/office/SKILL.md`；`extraResources` 投递 `primary-runtime` 与 `office-skills`，主进程经 `startupPluginCapabilities` 交给控制面。
- **Swift 装配/发布腿**：`build-sidecar` 拷 primary-runtime 与 office-skills 到 sidecar 同级；`--require-python` 走 `--verify`，`--require-node`/`--require-pnpm` 只核对 payload 内对应文件；`build-swift-app` 断 payload Node 存在/可执行、唯一 `office/SKILL.md` 齐全、Node 与 .app 架构有交集（`lipo`）、嵌套 Mach-O 用 Node entitlements、LibreOffice helper 按 `prebuilds.json engine.executable` 形状匹配并核 `allow-jit`；发布腿顺序 = prepare-python-payload → prepare-office-assets → build:sidecar（`--require-*`）→ build:swift-app → 再 `--verify`。
- **拒绝方案**：① 两 flavor 共用 full payload；② `--with-pnpm` 不隐含 node（上游 `parsePrimaryRuntime` 要求 pnpm 必须有 node）；③ pnpm 另下 tarball（第二版本源与校验轴）；④ 运行时解压到 app 内（不可写、破坏签名）；⑤ 远程也 provisioning（远程不随包）。

**LibreOffice 引擎包名随 Kit 代次移动**：Kit 新代（本代 pin 起）移除 wasm 引擎，Linux 目标使用 `libreoffice-kit-linux-<arch>-glibc`，darwin/win32 仍是 `libreoffice-kit-<platform>`；`build-sidecar` 的引擎断言按此映射校验（缺引擎 fail-closed，运行期不静默降级）。

## 5. 数据流与 UX

状态/动作/文案与失败分支见 §3.3、§3.6、§3.7；安装与探测流程见 §3.1/§3.4，本文不重复流程图。

## 6. 安全与已知让步

- **完整性**：顶层 tarball source-bound 一次下载 + SRI；传递依赖由 pnpm 校验 registry integrity；发布树再做关键文件摘要、冒烟/探针。版本选择器只允许 registry 真实版本或已验证缓存树（精确 semver + 路径预校验）。
- **源钉死**：`--registry` + `NPM_CONFIG_USERCONFIG` + env scrubbing（§4）；registry源由用户在 settings 显式设置（默认 npmjs，白名单镜像可选，§3.6/§4）。
- **URL 白名单**：registry 域（metadata / tarball 最终 origin / **search 端点`/-/v1/search`**）同款校验（new URL + origin + userinfo 拒绝 + decode 后前缀），为registry 域新写实例（`isAllowedReleaseUrl` 硬编码 github 不可复用）；既有`desktop_npm_search` IPC 同一口径（`packages/dsh-runtime/src/registry-url.ts`）并有行为保持测试。
- **错误脱敏**：`sanitizeErrorText`（`sanitize-error.ts` 导出）共享模块导出，评估相对路径覆盖。
- **出网面**：desktop 仅主进程、gateway 仅 gateway 进程访问 npm registry（§9.3），控制面与 spawn 的 dsh 子进程零出网、loopback 闭环不变。第三方插件安装子进程（`dsh plugin add`的 pnpm 子进程）随 design 21 写面整体退役；现行受控出网 = dsh 运行时安装（`@dsh-chamber/dsh-runtime` 的 `runtime-installer`，env 白名单 `INSTALL_ENV_WHITELIST`（PATH+代理族）+ 私有目录 pins）。
- **隐私**：不携带用户/SSH 材料；失败记录仅版本/时间戳/探测结果/脱敏路径。
- **已知限制（运行时闭包目录）**：打包门不逐包校验 runtime lock 的闭包目录；新增包缺目录只能由安装失败或运行期首用暴露。候选只读断言（release 预检/打包腿，clean checkout 跳过；不进 static）见 [TODO](../../progress/TODO.md)。
- **已接受让步**：无验证 + 自由选版本 = 壳可能跑在未重基的 dsh 上；不做「已验证/未验证」徽标、不区别对待版本。安全网 = §3.4 探针门控（含延迟裁决）+known-good 终态 + §3.7 快照/两阶段恢复/pre-rollback 暂存/一键恢复 + 失败记录引导「升级应用求兼容」。
- **平台范围**：macOS/Linux 为 mutation 契约目标；Windows 仅展示只读状态，安装、切换、回滚、清理等动作由 controller/main/UI 三层拒绝；只读为默认口径，不把未经Windows 实机验证的恢复与进程组语义声明为可用。验证门`DSH_CHAMBER_WINDOWS_RUNTIME_MUTATIONS=1`（严格 `'1'`、默认关、开发/CI 验证专用）可开放 mutation，正式解锁待真实 Windows 验证记录（design 23 §3）。
- **Rejected alternatives（平台/恢复读路径）**：Win32 读取时仍 tighten/quarantine（只读操作污染状态）；把 corrupt/unsafe 失败记录省略成空摘要（丢失证据且误导 UI）；对 `restoreOutcome:"incomplete"` 保持可重试或对 corrupt/unknown 省略字段（残留旧投影/永久循环）；为平台能力新增跨包 leaf bundle（包边界与 parity 成本大于收益）。
- **平台能力与只读读取**：`private-fs` 的平台策略是唯一能力来源；win32 读路径不做 `fchmod`/`chmod`，目录不 `fchmod`/`fsync`，写句柄不 `fchmod`，rename 使用有界重试；POSIX 保留 mode 检查与收紧。只读快照/元数据/恢复预读（`inspectInterruptedRestoreState`、`readStorePruneRequestState`、`listRuntimeFailuresState`、`readOverrideState`、known-good 读取）不得创建目录/文件、不得 quarantine/写 marker。`RuntimeFailuresState` 增 `corrupt/unsafe` 条目（稳定 basename/file/version/detail/reason）与 `summary.corrupt`；读取损坏按 fail-closed 记录，不用空状态伪装成功。A7 旧 API 保留兼容；A8 readOnly 不 quarantine；A9 读不创建；A10 写/rename 失败不丢证据。真实 Windows EPERM、目录 fsync 与安装包路径仍归 Windows CI/真机验证。

## 7. 版本管理与数据兼容

- **目录版本** = npm registry 中 chamber 侧可安装的 dsh 版本；**内建基线** = 当前捆绑的 dsh（随应用更新移动；gateway 宿主 = 部署者提供的 `--dsh-path`/`findDshWorkspace` 锚，§9.3）；**用户选择** = override 记录（desktop `<userData>` /gateway `<stateDir>/dsh-runtime`，非秘密，不进 `ssh-instances.json`/registry）。
- **「单调向前」仅对壳版本成立**：应用整包更新后回落内建（新壳重基代）；运行时版本失效（用户选择）非单调向前——可显式选更旧版本，失效回落带数据可读性探测保护（§3.5）。显式选择更旧版本的边界 = 兼容下限：低于 floor 的选择在入口被拒；已存在的 override 在壳版本变化时按失效规则失效，因此升级后不会自动跑旧树。
- **chamber 发版版本集**：根包 + 全部非 fork `@dsh-chamber/*` 包统一 bump；`release-preflight.mjs` 的数据驱动扫描与 release.yml 断言集是唯一权威，新增 chamber 包自动纳入。三个 fork 副本（`@deepseek-ai/dsh-client-connection` / `dsh-client-web` / `dsh-api-gateway`）保持上游基线版本。`packages/dsh-runtime` 随 chamber 版本集锁步并嵌入desktop/gateway 产物，但按 §9.6 D2 不作独立 npm 发布物；与用户在 registry 选择的**dsh 运行时版本**正交。
- 运行时替换后 `$DSH_HOME` 数据跨版本兼容：dsh 自身迁移责任；门控含数据可读性探测，安全由 §3.7 兜底。
- 双更新通道并存（design 11 + 本设计）：不同存储路径、不同状态机；失效规则覆盖override 与 pending（含用户可见记录）。

## 8. 验收与证据边界

验收装置（`acceptance:runtime:*` 夹具）、平台证据口径与实机判据见 [release-checklist](../../checklists/release/release-checklist.md)、[gui-acceptance](../../checklists/acceptance/gui-acceptance-checklist.md) 与 `docs/checklists/`；实机项未跑不得写成已通过。

## 9. 服务端化与共享核心（gateway 宿主）

> 本节把本设计的运行时管理能力扩展到 gateway 服务端形态（涉及 design 17§2.1/§4/§8/§10/§11/§12/§13 与 S17–S20），并把实现核心从 desktop 主进程抽取为共享包。关键代码事实：control-plane 已有运行时切换 seam `getDshWorkspacePath()` / `canStartLocal()` / `canExposeLocal()`（`createControlPlane` 的惰性 options，desktop `main.ts` 已完整使用）——版本切换路径**control-plane 零改动**；「重启 dsh」动作另有一个**增量的 `restartLocal()` 事务接口**（§9.3，与健康状态机重启单飞行串行化，避免 stop/start 与健康自动重启交错）；gateway的 `dshWorkspacePath` 是构造时固定字符串（`cli.ts` → `config.ts` →`createControlPlane`），仅作内建锚与 boot 日志。

### 9.1 共享核心抽取：`packages/dsh-runtime`
workspace 包 `@dsh-chamber/dsh-runtime`：**纯 Node**（不 import Electron/desktop/gateway/control-plane；运行版本单源 = 上游 pin 树根 `package.json` 的 engines，本仓根/gateway/安装器/CI 与它逐项对齐并由 `verify-pin-alignment` 校验）；依赖方向 = desktop/gateway → dsh-runtime（后者无 chamber 依赖）；gateway 构建沿用 `scripts/build.mjs` esbuild 与 control-plane 一起打入 `dist/`。共享模块清单、allowBuilds 白名单、10 GiB 软阈值与保留策略等**单一来源常量**见 §4 与包源码（`runtime-installer.ts`/`runtime-startup.ts`/`snapshot-store.ts`/`activation-gate.ts`/`runtime-probes.ts` 等）。
宿主适配 seam `RuntimeHostAdapter`（**测试夹具契约**、生产侧无实现者：desktop/gateway 各经 `StartupDeps`/`ApplyDeps`/`InstallerDeps`/`ControllerDeps` 直接适配）覆盖：stateRoot/dshHome/内建锚/env 覆盖/shellVersion/node 与 pnpm 入口/spawnAndProbe/stopHost/restartHost/install 子进程登记/notify/platformGate——字段形状以源码 `runtime-host-adapter.ts` + `test/support/fake-adapter.ts` 为单源。**核心裁决逻辑零分叉**，分叉只在适配器；行为等价证明 = 共享包纯 Node fake adapter 测试 + 宿主绑定层薄适配测试（「现有测试原样搬迁」不成立）。

### 9.2 内嵌 pnpm 承载
两处 pnpm 不混用：§4 的「内嵌 pnpm」服务 dsh 运行时安装器与插件管理器 PATH 供给；§4.2 的 primary-runtime 载荷内另有 `dependencies/pnpm`（供 `load_workspace_dependencies`，只在 Swift 本地装配）。两者共用同一版本（根 `package.json` 的 `packageManager` 为声明单源，`pnpm-pin` 门禁锁步），但落点/打包过滤器/消费者不同。gateway 新增**钉版本运行时依赖** `pnpm`（pack 后 npm 安装装入依赖树，解压 ~37MB，与 extraResources 裁剪版不同，属已知取舍）；local 安装路径只解包 tarball、不安装 gateway 依赖，故 `scripts/build.mjs` 构建时把 `node_modules/pnpm` **解引用复制**进 `dist/pnpm`（版本守卫对照 `dependencies.pnpm`，失败即 build 失败）；`pnpmEntry()` 优先 `dist/pnpm/bin/pnpm.cjs`、回退 `require.resolve('pnpm')`；安装器对缺 `dist/pnpm/bin/pnpm.cjs` 的资产 fail-fast，release smoke 断言 tarball 成员与裸解包 `node dist/pnpm/bin/pnpm.cjs --version`。消费面 = 宿主插件管理器：`withPnpmShim` 在宿主 PATH 无 pnpm 时以 wrapper 前置供给（02 §3.1），宿主已有 pnpm 时逐字不动（不遮蔽）。备选 `--pnpm-path` 注入 + PATH 探测不采纳（版本漂移）。

### 9.3 gateway 宿主

```ts
const plane = createControlPlane({
  ...,
  getDshWorkspacePath: () => {
    if (runtimeTransactionWorkspace !== null) return runtimeTransactionWorkspace
    const resolved = resolveActiveRuntime(runtimeBaseDir) // desktop 单参形态；gateway 侧为 runtimeManager.resolveWorkspace()
    if (resolved.path === null) throw new Error(resolved.blockedReason ?? 'dsh workspace not found')
    return resolved.path
  },
  canStartLocal: () => runtimeStartBlocked && !runtimeInternalStart
    ? { ok: false, reason: runtimeStartBlockedReason } : { ok: true },
  canExposeLocal: () => !runtimeStartBlocked,
})
```

静态 `dshWorkspacePath` 字段保留作内建锚与 boot 日志；`runtimeTransactionWorkspace`在激活事务期间指向候选树，事务结束即清空。

**启动顺序（design 17 §4.1）**：在 `startLocal()` 之前插入运行时启动事务（共享包 `runtime-startup`）：残留 install 清理 → 逐出 → interrupted-restore幂等补完 →（有 pending 时）快照 `<stateDir>/dsh-home` → 原子切指针 → 经`startLocal()` spawn 候选（`canExposeLocal` 隔离）→ 全量只读探针 + ≤60s 窗口 +延迟裁决；通过 → 开放投影；失败 → 回退目标（切换前/最近 known-good）+ 快照恢复（两阶段 + 幂等补完）；快照失败 → 中止 + 可见标记（不自动每启重试）。无 pending 仅清理/补完。`stop()` 等 startupPromise 前先触发 lifecycle abort，再 drain runtime writer（编排面剥离后 chamber 面除同步插件 put 外只读）；writer 静止并停host/plane 后才释放 runtime owner 与外层 state lock。`spawnAndProbe`/`stopHost` = `plane.startLocal()`/`plane.stopLocal()`（既有`PlaneHandle` seam）。探针清单同 §3.4 全量，共享包提供、gateway 零新探针。

Gateway 在 `DSH_GATEWAY_DSH_PATH` env 来源下，startup core 的 `env-override` bypass 标记归一为健康结果：**但以 env 运行时通过激活探针门且版本可读为条件**——env 树无法读出 dsh 版本（低于/无法比较 floor）时 fail-closed 为 `env-probe-failed`，status 显示 blocked/error 且 managed dsh 保持 stopped；探针通过时 status 不得显示 blocked/error。env 只禁止版本、registry 与 restore mutation；来源无关的受控 `restartLocal()` 仍可用。正常 boot（env 与 managed 树）在事务后用实际解析版本对比内建锚 floor，低于时落合成 `runtime-below-floor`（managed dsh 保持 stopped、不暴露旧锚）；该理由与 `env-probe-failed` 一样**没有 HTTP 恢复路由**（其余 mutation 被 recovery gate 关闭），恢复 = 把部署锚/活动选择修到 ≥floor 后重启 gateway。

**重启 dsh 事务接口（增量，`PlaneHandle.restartLocal()`）**：用户触发的「重启 dsh」**不得**用 `stopLocal()`+`startLocal()` 裸组合——优雅停止会让健康监控看到"进程死亡"并触发自动重启分支（02 §3.5 进程死亡 → 直接重启），与用户的 start 交错成双 spawn/端口竞争。新增 `restartLocal()`：与健康状态机的重启单飞行（`currentRestartPromise`）**共用同一串行化**——(1) 事务内SIGTERM→1s→SIGKILL 停止；(2) 窗口内挂起健康触发重启（单飞行合并，绝不双respawn）；(3) 重新 spawn（同端口 / P+1 退让）+ 就绪探测；(4) 成功后清零健康失败计数（一次就绪 = 清零，02 §2.4）；(5) 每次重启（含成功）计入 restart 背压窗口（与 02 §3.6 一致——窗口内重启次数 ≥ M 即耗尽），`restart-exhausted` 语义不变；(6) applying 期间由 `canStartLocal` 门直接拒绝。desktop 与 gateway 均经 control-plane 的 `PlaneHandle.restartLocal()`（§9.3）共享同一原语（`RuntimeHostAdapter.restartHost()` 仅为 §9.1 草图口径）。HTTP语义：`POST /chamber/runtime/restart` 返回 **202**（接受即返回，不阻塞等ready——就绪窗口可达 90s），进度与结果经 `GET /chamber/runtime/status` 轮询或 status 轮询；installing/applying/pending/已有 restart 在途时 409。

**管理面 `/chamber/runtime`（gateway 自有 runtime 控制器，认证后，design 17§4/§10 已登记）**：

| 路由 | 语义 |
|---|---|
| `GET /chamber/runtime/status` | 固定身份 `kind:'dsh-chamber-gateway-runtime'` + 实际生效版本/来源 tag（内建锚/用户选择/env）+ 状态机态 + pending + operation/restart + 失败记录（脱敏）+ restore/pre-rollback + 快照 + 安装进度 + 全分类磁盘统计。**该「实际生效版本」同时是插件安装代耦合校验的事实源**（design 21 §6.11 R2：官方 scope 安装必须与它精确同代，预发布字符串全等）——不得在插件写面另立版本读取路径 |
| `GET /chamber/runtime/versions` | registry metadata（简略 packument）+ 全部有效缓存版本；离线仍返回缓存，当前 builtin 只标 active、不误标 cached |
| `POST /chamber/runtime/select` | 绑定源/版本/tarball/SRI → 下载+SRI → pnpm `file:` install → prune → 冒烟 → 只读原子发布（异步 job，进度经 status 轮询） |
| `POST /chamber/runtime/apply` | 置 pending（下次 gateway 重启应用） |
| `POST /chamber/runtime/rollback` | 手动回滚（pre-rollback 暂存 + 快照语义同 §3.7） |
| `POST /chamber/runtime/apply-now` | 立即执行待应用/已选版本的切换事务（18-addendum §5.1）：202 接受、结果经 status 轮询 |
| `POST /chamber/runtime/cleanup-version` | 台账门 + 删除点保护集重读的一次性显式版本清理（§3.6 清理版本语义），随后消费 `store-prune-needed` 标记执行共享 store prune；成功解除磁盘软上限门（与 desktop 对齐） |
| `POST /chamber/runtime/restore-pre-rollback` | 把最近一次手动回滚前暂存还原到 DSH_HOME（完整 → 恢复启动；half → restore-blocked 由 retry-restore 续作）；env 不禁（数据恢复来源无关，与 desktop 对齐） |
| `POST /chamber/runtime/recover-metadata` | FATAL 元数据救援——另存 DSH_HOME 副本 + 损坏元数据按原字节归档 + 内建锚全量只读探针通过后才恢复访问（marker-corrupt 走二阶 rescue）；失败保留持久记录可重试（与 desktop 对齐） |
| `POST /chamber/runtime/restore-builtin` | 写 `reset-builtin` intent 后执行与版本切换相同的数据安全事务：停机 → 快照 → 原子清指针 → 内建锚全量探针；失败切回旧指针并恢复快照，只有成功才删除 override/journal。snapshot-failed 恢复未改动来源，其余硬恢复阻塞保持 dsh 停机且管理面可轮询 |
| `POST /chamber/runtime/retry-apply` | 恢复被中断的指针切换（swap-attempted）或快照失败（snapshot-failed）：清标志 → 重跑启动事务 → 干净时拉起 dsh（desktop retry-apply 对齐） |
| `POST /chamber/runtime/retry-restore` | 从持久 journal 继续被中断的快照恢复（restore-half/restore-incomplete）：重跑启动事务续作 |
| `POST /chamber/runtime/restart` | 受控重启 gateway 托管的 dsh 进程（§3.6 项 8：刷新插件挂载；指针不动、无快照/探针；ready 过渡订阅仅把权威状态转发给 runtime 管理器——剥离后无 feature 面可 detach/attach）；202 接受、结果经 status().restart（running/ok/failed）+ operationError 轮询，resolve ≠ success |
| `POST /chamber/runtime/start` | **停机恢复原语（design 21 决策 12）**：仅 `stopped/error/restart-exhausted` 放行，受 canStartLocal/exposureQuarantine/单飞与 profile-write 栅栏守卫，**恢复门不可绕过**（recovery phase 与 phase-less `startupBlockedReason` 只开放各自 retry，FATAL 只开放 recover-metadata；restore-builtin 仅限 pending/健康选择——与桌面 blocked 面一致）；202 + status().start（running/ok/failed）+ operationError 轮询（resolve ≠ success）；停机恢复闭环（移除插件后回到可启动入口）与 connections 卡片「启动实例」入口同源 |
| `GET/PUT /chamber/runtime/registry` | registry 源设置（owner-only 0600；URL 白名单校验同 §6；仅文件真实缺失时回默认 npmjs；损坏/符号链接/硬链接隔离保留并响亮失败；原子写，激活/安装期间禁止换源） |

普通 `phase:'pending'` 是 core + route + 两套 UI 的一致终态门：除 `restore-builtin`外，路由表内其余 mutation 一律 `409 runtime_pending`；snapshot-failed/swap-attempted/restore-half 等持久记录即使含 pending 也属显式recovery phase，只开放各自 retry（restore-builtin 仅限 pending/健康选择），不被普通pending 分支吞掉或被 select 清除。

状态机 × 可见动作 × 文案矩阵同 §3.6；`/chamber/` 页提供与 §3.6 A 同规格的完整 runtime块。Desktop settings-bridge 对固定身份精确校验并透传同一投影，不把普通 dsh 响应误认成Gateway runtime。**blocked 启动保持存活**：启动事务返回 `swap-attempted`/`restore-half`/`restore-incomplete` 时gateway **不**中止启动——管理面可轮询、托管 dsh 停机，`status().startupBlockedReason` 投影原因，恢复面为 `retry-apply`/`retry-restore`；**元数据损坏（journal/current/override corrupt、journal-mismatch）**同口径：FATAL不拒启 gateway，恢复面 = `POST /chamber/runtime/recover-metadata`（归档证据 + 内建锚探针 + 仅成功后恢复访问；失败保留持久记录可重试）。**兜底**：`restore-builtin` **不能**治愈 profile_corrupt（它与 corrupt profile 探同一 dsh-home、不随目标版本更换）——兜底 = operator runbook（从 `<stateDir>/dsh-runtime/snapshots/` 手工恢复 dsh-home 快照）；`start` 原语与 restart-exhausted 自动回退衔接（F7 auto-rollback 尾不在 start 窗口内重复触发——start 经同一 assertMutationIdle/恢复门）。

**挂载点纪律（不随 ready detach）**：runtime 面是挂在 gateway dispatch 面的自有runtime 控制器（与 auth/dispatch 同级）——feature host（session index / approvals /notify / scheduler / git）不在本面提供，没有 feature 面可 detach/attach（ready 过渡只把权威状态转发给 runtime 管理器：`syncFeatures` 仅 `observeLocalState`）。该管理面管的是 dsh 本身，**必须全程可轮询**（重启/applying 期间 UI 靠它拿进度）；dsh 派生字段（如`connectionState`）停机窗口诚实降级为 `stopped/starting`，绝不伪装。安全：全部认证后；token/password 不进 runtime 日志；registry 配置损坏不得静默改用 npmjs（信任锚只能由用户显式修复），离线列表保留所有通过树校验的缓存版本；install 子进程 env scrubbing+ `NPM_CONFIG_USERCONFIG` 空文件 + 显式 `--registry`（§4 源钉死原样适用）；registry源切换即信任边界切换。**出网面**：仅 gateway 进程访问 npm registry（§6），spawn 的 dsh子进程与控制面零出网；gateway 的 Node 执行器走 `resolveNodeExecutable` 纯 node分支，安装链路比 desktop 简单。**向前兼容注记**：runtime mutation 是全权操作；若未来 gateway 引入 per-principal角色，runtime 写路由必须 operator-scoped（当前 password/token 均为全权，无此问题）。

### 9.4 desktop 宿主装配

- desktop 的 runtime 家族 import/re-export 共享包（§9.1），宿主适配器在 `main.ts`装配（`buildStartupDeps` 多由共享包提供，仅 §9.1 差异注入留在 desktop）；
- 行为等价证明同 §9.1；打包不变（共享包 `prune-runtime.mjs`、extraResources pnpm 副本、`resolveDshWorkspace` 优先级维持 §3.5）；dev 隔离（`.dev-user-data`）不变。

### 9.5 验收门禁（服务端化）

自动化门与实机门成员见 [gate-surfaces.json](../../../scripts/gates/registry/gate-surfaces.json) 与 [release-checklist](../../checklists/release/release-checklist.md)；Windows 只读口径同 §6。

### 9.6 打包与依赖纪律

- **`packages/dsh-runtime` 发版形态**：作为 desktop/gateway 的 workspace依赖打入产物、不单独进 npm 发版集；若改为独立发版，需同步修订§7 版本集口径与 release.yml 断言；
- **产物纪律**：`packages/dsh-runtime/dist/index.js`（包 main 指向它）为构建期生成、不提交；desktop shim 的静态 import 与 gateway 打包复制都以先构建为前提，clean checkout 由 `pnpm run build:artifacts` 自举（取舍见 design 05 §6）；
- **lockfile 纪律**：新增 workspace 包与 pnpm 依赖后，按 AGENTS.md 用带 vendor 树的现场重新生成 lockfile 并 frozen 验证（pnpm 11 prunes `vendor/harness-packages/@deepseek-ai/*` importer 记录的坑）；
- **运行时闭包与打包过滤**：sidecar 按已提交的 runtime lock（frozen）安装整个 `@deepseek-ai/dsh` 依赖图，`build-sidecar` 以 `VENDOR_DSH_FILES` + 整棵 `node_modules` 拷贝进产物（无 per-package 白名单）；因此运行时闭包新增包不需要资源清单/`allowBuilds` 动作，前提是包内无 install/preinstall/postinstall 脚本、无 `*.node`/binding.gyp/prebuilds/wasm 原生面；出现原生面时同批登记 `allowBuilds`/裁剪规则并重新生成 lock。`build-sidecar` 的 `verifyVendorDshRuntime` 只校验 dsh 版本/平台/LibreOffice kit，不逐包校验闭包目录：安装树被裁剪或安装部分失败不在现有门内。
- **依赖偏差登记**：gateway 新增运行时依赖 `pnpm`（版本单源 = 根 `package.json` 的 `packageManager`）属于 AGENTS.md「不新增运行时依赖」纪律的显式偏差（与 design 11 引入electron-updater、design 18 桌面引入 pnpm 同性质），已在 AGENTS.md 的runtime dependency current set 登记。

### 9.7 安全不变量（权威 = design 17 §17 续号 S17–S20）

本设计的安全不变量**不在两处重复表述**（防双处漂移，04 §7.1 同款纪律）：S17–S20 的权威表格在 `design/gateway/17-server-side-gateway.md` §17，本节只引用。要点：无快照不切指针（S17）、探针全绿才宣布（S18）、runtime 凭据不进日志 +0600/0700 + install 源钉死（S19）、不削弱 S12 且 `/chamber/runtime` 全认证（S20）。restart 动作不引入新编号——它受既有 S4（诚实失败）与 02 §3.5 健康状态机契约约束。

## 10. 关联文档

- 桌面和服务端的运行环境、装配与回收。 [Swift 桌面壳](../desktop/25-macos-swift-native-shell.md) · [Gateway](../gateway/17-server-side-gateway.md) · [本地宿主托管](./02-host-management-deployment.md) · [后台与恢复](./14-sleep-background.md)
- 运行时事实的插件加载与设置呈现。 [客户端插件运行时加载](../client/09-client-plugin-runtime-loading.md) · [Chamber 设置](../client/15-chamber-settings-page.md)
- 工具链：TypeScript 编译器线（单一 TS7 原生主线，不跟随上游 TS6/tsrs 三实现）见 [ADR-0006](../decisions/0006-typescript-compiler-line.md)。

### Rejected alternatives（架构调整）

- 逐个版本读取完整保护记录会重复打开同一批文件。跨操作缓存候选列表又可能漏掉刚写入的失败记录，因此只在同一次只读查询或自动回收内共享。

- 逐节点串行等待读盘会拖慢大型运行时目录的安装准入。按目录递归并行会让并发量随目录分支数增长。整次遍历共享上限可保留其他文件操作的调度机会。
- 仅清空已缓存的磁盘统计会让在途遍历重新填入失效前的读数。每次遍历以开始时的缓存代次判定能否写回。

- 将兼容方法也列为必需探针会让只注册其中一个方法的宿主无法激活，也会阻断回滚。固定一个裁决名，由探针在请求时选择兼容方法。

- **桌面运行时检查与恢复依赖 IPC 注册和页面生命周期**：否决——运行时宿主独立拥有动作准入、共享写锁、定时检查和退出中止；装配层订阅控制器并负责页面推送。公共启动仍读取宿主的实时阻断，重启耗尽回退在锁内重读选择与日志，仅解除自身建立的阻断。


- **继续要求所有版本的 `settings.yaml` 存在**：0.1.7 正常启动会把它改名为 `.imported`，因此该规则必然误判并停掉健康的本地实例；也不把 `.imported` 当活配置读取。
- **保持 wholesale `export *` 入口**：否决——入口面看不出谁真正消费，死导出无从判定（审计实测该包曾有一批零消费者导出）；改为显式具名面（137 个 runtime 值 = 有生产消费者的名字），内部实现留在各模块供包内相对 import。
- **为过死导出门而砍掉导出函数的签名类型**（`PnpmEntrySearch`/`DshCliEntryResolution` 等）：否决——导出函数的参数/返回类型是其 API 的一部分，宿主需可命名/标注；类型导出不参与 runtime 死面判定，故入口规则写明唯一例外：导出函数/类签名引用的具名类型随签名出口（共 112 个类型契约）。
- **桌面/网关各自维护 pnpm 入口、内建版本、dsh CLI entry 解析**：否决——同一判定多份手抄，布局或上游变化需改多处；共享原语落本包（`pnpm-entry`/`anchor-version`/`dsh-cli-entry`/`registry-url`），gateway 已接入；desktop 接入受 Swift 文本锚点约束，见 TODO 与 design 25 的已知限制。
