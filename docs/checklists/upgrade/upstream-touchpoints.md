# 上游触点登记与保鲜（upstream touchpoints）

- 阶段：upstream upgrade；触发：改 pin / 升级 dsh，或任何触点结构（fork 副本、深引、契约镜像、covered/assembly 行、生成物）变化；Owner：触点登记 owner（`scripts/upstream/registry/registry.json`）与升级负责人；Timebox：预检 + 审计 ≤2 小时；扩散到具体面按该面 owner 另计
- 退出标准：§6 门全绿（C1/C3–C16；C8 按模式）、§2/§9 生成块与 registry 一致、§7 八步收口；自动化入口：`scripts/upstream/verify/verify-upstream-touchpoints.mjs`、`registry-views.mjs --check/--write`、`verify-registry.mjs`、`check-anchors.mjs`、`preflight-vendor-pin.mjs`；证据：门输出与 C2 报告；升级叙述发版时写 `CHANGELOG.md`，开放偏差进 owning design 的「已知限制」段或 TODO

> 登记 dsh-chamber 对上游 dsh（deepseek-harness）的全部接触面（fork 纯度、深引 vendor、契约镜像、covered/assembly 行、生成物）与升级 tag 后的保鲜闭环。**单一来源 = `scripts/upstream/registry/registry.json`**（路径 / 分类 / 判据 id / 偏差 id / 原因）；§2/§9 的表格即其生成视图（`<!-- GENERATED:registry:… -->` 块**禁止**手改；重生成 `node scripts/upstream/registry/registry-views.mjs --write`，保鲜门 `node scripts/upstream/registry/verify-registry.mjs`）；`verify-upstream-touchpoints.mjs` 启动即读同一份。
> 机械门：C1–C16（C11–C14 插件受保护集合门、C15 悬停卡移植退役门、C16 vendor 源消费者双向门；CI 两条腿 Bootstrap 后 pre-install 跑 `--no-artifact-rebuild`（C1/C3–C16，C8 advisory）、post-install 跑完整门（C8 重建-比对硬失败）；C2 本地 advisory）。基准值不在本表：pin 单一来源 `harness.commit`（== submodule gitlink）、运行时锚 `packages/desktop/vendor/dsh/pnpm-lock.yaml` 的 `@deepseek-ai/dsh`、fork 版本各 `package.json`（对拍门 = C5/C10）。本表只登记结构性触点与判据。

## 0. 结构速查（只登记结构与判据，不记录版本值）

- vendor 链接数由 `ensure-harness-vendor` 断言 == 锁文件 importer 集合——源码线，不是 F；运行时线族集合（F）= `packages/desktop/vendor/dsh/pnpm-lock.yaml` 闭包里的 `@deepseek-ai/*` 名字集合（C11 硬门）：含核心 `dsh`/`dsh-base`/`dsh-web-app`，不含 dev/test 与源码线 harness 段；官方 opt-in（`dsh-experimental-*` 与 vendor `packages/experimental/**` 的去前缀名）只放行**登记白名单**内的名字；C11 另从 vendor `packages/experimental/**` 派生 experimental 名字集合，F 中出现未登记的新名字即红（运行时根包自己声明的 opt-in 依赖属于 F；已登记名字不再出现也红）。本行与上一行是两条线，数量相近但集合不同，不可互推；其余计数（typert remote 装配契约 35（+2 自挂载 = 生成物 37）的挂载表定序、covered/factory 两集合、种子域 `clientGraph/graph`、`gitWorkTree/previewCreate`、`archiveCleanup/probe`、`openInApp/probe`）以 §3 与 §6 的门/源码为准（C4、C7 双门）。

### 0.1 改动层索引（owner map；只做链接，不复述判据）

“本仓对上游的改动”按**机制**分四层，物理位置跟着机制走；每层内容与判据归其 owner：① 依赖补丁（第三方 npm 包，仓内 `patches/` + 根 `patchedDependencies`，登记 = registry `patches`）→ `registry.test.mjs` / `upstream-patches.test.mjs`；② 构建期源码补丁（vendor 树零写入，`vendor-patches.mjs` 即注册表）→ C9 + `vendor-patches.test.mjs` + `verify-vendor-patch-applied`；③ in-repo fork 副本（`dsh-client-connection`/`-web`/`-api-gateway` + chamber-named layout/sidebar/seed-open-in，registry `entries` 的逐文件 `classify`）→ C1/C2/C3/C5/C10 + 预检；④ 运行时页面适配（gateway 代理上游 index 文档的一行 `<script>`，`html-inject.ts` + design 17 §10.5）→ `gateway-proxy.test.ts`。
新增一类“改上游”的机制 = 新层，必须同批在此登记 owner 与登记源；[`types/vendor-modules.d.ts`](../../../types/vendor-modules.d.ts) 不改上游任何字节，只是编译期消费面（登记见 §3 的 deep-import 与 roster）。

## 1. 标记约定（每文件分类）

|标记|含义|机器校验|
|---|---|---|
|[pure]|与上游锚逐字节一致|C1：不一致即硬失败（除非登记 [patch-*]）|
|[patch-add]|补丁仅追加（如package.json追加脚本），上游内容原样保留|C3（放行差异）|
|[patch-mod]|修改上游内容（chamber语义面）|C3（放行差异）|
|[patch-comment]|仅注释级差异（chamber说明/rebase日志）|C3（放行差异）|
|[own-divergent]|结构/内容chamber自有、仅跟踪上游增量（tsconfig构面、base.css）|C3（放行差异）|
|[own]|chamber自有文件/目录（上游无对应物）|C3：漏登记即硬失败|
|[dropped]|上游文件有意不镜像（host半/tests/tsdown/README/文案目录…）；以 `/` 结尾的条目表示目录前缀|C3：漏登记即硬失败|

锚 = fork `package.json` version + `harness.commit`（两者同时漂移才算跟随；任一过期C5硬失败）。

### 1.5 权威梯度与冲突裁决（registry `authority` 字段引用本节）

- `upstream`：pin 住的上游实现/形状是权威，我方只登记在案的补丁（`classify.patched`/`own`/`dropped`）；上游变 ⇒ 我方跟随（重放或改登记），禁止反向解释，C1/C3/C5 硬失败兜底；`chamber`：chamber 自持（上游无对应物，或官方注册被 chamber fork 替换，design 20 §2.2）；只以本仓源码为准，上游同域变化先裁决是否退役/再登记，未裁决不得静默跟随；其它裁决：版本值只认单源（`harness.commit` / 运行时锁 / 各 fork `package.json`），本表与生成块都不记版本值；`status: accepted` 必须带 `rationale`（理由随条目走）；`authority: chamber` 的条目必须带非空 `retireWhen`（一句可判的退役触发）、其余 authority 不得携带（校验在 `scripts/upstream/registry/registry.mjs`，能力面触发由 `verify-capabilities.mjs` 在命中时打印）；符号锚（`registry.entries[].symbols`）写 `path#symbol`（退化 `path#=literal:<唯一子串>`），解析门 = `check-anchors.mjs`。

## 2. fork-mirror 登记（逐 fork）

### 2.1 `packages/dsh-client-connection`（上游 `packages/client/connection`）

上游 `packages/client/connection` 的 shadow fork：`[pure]` 面 = `src/` 核心 + 双语 README（client 构面小项以脚本计数为准）；逐文件分类表由 registry 生成（下方 GENERATED 块即清单），升级时按 §3 重放。

<!-- GENERATED:registry:touchpoints.fork-mirror.connection:begin -->
| 文件 | 标记 | 原因/补丁说明 |
|---|---|---|
| `README.i18n.yaml` | [own-divergent] | chamber 冻结说明面（不随 pin 追上游 README；当前字节是上游文本的 chamber 裁减/改写版，非逐字副本：en 删 installConnection 内部段、zh 另有数段改写；上游文档更新有意不镜像） |
| `README.md` | [own-divergent] | chamber 冻结英文说明面（同 README.i18n.yaml；当前字节非上游逐字副本） |
| `README.zh.md` | [own-divergent] | chamber 冻结中文说明面（同 README.i18n.yaml；当前字节非上游逐字副本） |
| `package.json` | [patch-mod] | 追加 chamber test 脚本 + 删除死发布面 files/main/types（本仓不构建 lib、无发布路径；exports 面保持上游 lib 目标供 renderer 按包名消费；版本行随上游推进）；deps 面按本仓消费面裁剪（不逐字镜像上游 host/dev 依赖集合） |
| `src/api-path.ts` | [patch-mod] | 追加 resolveInstanceBasePath + 头部 chamber 说明（basePath 语义，design 05 §6） |
| `src/client/connection.ts` | [patch-mod] | erasableSyntaxOnly 显式字段改写（两个构造参数属性）+ 顶部 chamber 说明 + 若干上游 JSDoc 压缩删除；Chamber 托管远端按来源传输状态准入，从实际握手到认证就绪持有名额；独立 Web 保留上游网络门（design 14 §D4 / design 27 §3.1）；loopEpoch 守卫与 CONNECTION_BACKOFF_MAX_MS 导出退役，改由原生 reconnect/setNetworkAvailable |
| `src/client/index.ts` | [patch-mod] | 当前代重锚：apply(ctx, config: SyncedConfig<ConnectionConfig>) 从第二参取 recovery 时序（上游本代签名；已退役的 __DSH_CONNECTION_RECOVERY__ 页面全局不再读取，ClientTransportGlobal 的该全局声明随上游删除）→ 读 entry Context 的 chamberSourceBoundBasePath，缺席时读 chamberBasePath → installConnection({basePath, recovery}) → 载波装配（design 05 §6）+ chamberTransport → carrier 分类（local 载体不装 navigator.onLine 网络门：浏览器离线时首连照发、offline 不停泊；托管远端注入来源专属恢复端口，独立 Web 继续使用浏览器网络门，design 14 §D4）+ 远端网络事件订阅与 SYSTEM_RESUME_EVENT 转出 + recovery-policy 转出 + ConnectionHandle.retryIfWaiting 按 foreground/transport-ready 交给当前来源控制器（design 27 §3.1）；上游的 installConnection/ConnectionInstallOptions/transport.rpc 原样保留（本地来源通过 recovery.followBrowserNetwork=false 跳过网络门；isLoopback 语义不变，仅注明它不判载体） |
| `src/client/rpc.ts` | [patch-mod] | 复用上游 unary RPC 源模块，适配实例 base path 与代理 after-body 错误（design 27 §3.5）。只为 session/page 的代理 502/504 丢失读响应保留进程内标记。 |
| `tsconfig.client.json` | [patch-mod] | chamber 构面：extends ../../tsconfig.json + vendor paths + files 列表（与上游 files 增量同步维护） |
| `tsconfig.host.json` | [patch-mod] | chamber 构面：extends ../../tsconfig.json + vendor paths + files 列表（src/peer.ts、src/client/rpc.ts、src/authentication.ts、src/types.ts；上游删除的 browser-auth.ts 不再列入） |
| `scripts/test.mjs` | [own] | chamber 自有测试清单（按域分组的显式 manifest；verify:test-wiring 校验可达性） |
| `tsconfig.check-base.json` | [own] | chamber erasable-only 校验构面 |
| `tsconfig.check-client.json` | [own] | chamber erasable-only 校验构面（files 与 client 同步） |
| `tsconfig.check-host.json` | [own] | chamber erasable-only 校验构面（files 与 host 同步） |
| `src/client/carrier-assembly.ts` | [own] | chamber 载波装配纯策略（basePath 扇出） |
| `src/client/liveness-triggers.ts` | [own] | 远程来源浏览器网络门与唤醒通知，复核离线等待（design 14 §D4） |
| `src/client/recovery-policy.ts` | [own] | chamber 每来源恢复时序策略（远端 45s/5s，本地保持上游默认） |
| `test/` | [own] | chamber 自有测试（api-path/carrier-assembly/http-bridge/liveness-triggers/client-apply + fixtures（含 schemastery/fixture/recovery-config 桩 loader）；http-bridge 锁 alpha.4 bodyless GET/HEAD，client-apply 锁 followBrowserNetwork:false 不装网络门） |
| `locale/` | [dropped] | 上游 fork 文案目录整体不镜像（chamber 侧文案与多来源界面自有实现，该 fork 无 locale 消费面）——按目录前缀登记，免逐语言追加；该目录只承载发布面文案数据，若上游把代码/类型放进此目录需重裁。 |
| `src/client/random-uuid.ts` | [dropped] | 上游 RPC 源模块内部调用其同层实现。 |
| `tests/` | [dropped] | chamber 无 tsdown / 不镜像上游测试 |
| `tsdown.config.ts` | [dropped] | chamber 无 tsdown / 不镜像上游测试 |
<!-- GENERATED:registry:touchpoints.fork-mirror.connection:end -->

### 2.2 `packages/dsh-client-web`（上游 `packages/client/web`）

`[pure]` 面 = `src/base.css` 逐字节（chamber token 表改由 renderer 入口 CSS `packages/renderer/src/styles.css` 引入）+ client 构面小项（以脚本计数为准）；逐文件分类表由 registry 生成。

<!-- GENERATED:registry:touchpoints.fork-mirror.client-web:begin -->
| 文件 | 标记 | 原因/补丁说明 |
|---|---|---|
| `README.i18n.yaml` | [own-divergent] | chamber README 对的哈希记录 |
| `README.md` | [own-divergent] | chamber 说明（boot kernel 差异/维护约定），非上游镜像 |
| `README.zh.md` | [own-divergent] | 同 README.md（中文镜像） |
| `package.json` | [patch-mod] | 描述/测试脚本/deps·peerDeps 面差异 + 删除死发布面 files/main/types（本仓不构建 lib、无发布路径；exports 面保持上游 lib 目标供 renderer 按包名消费；版本行随上游推进）；本代 pin delta = 新增 devDep @deepseek-ai/dsh-package-manifest（seed 静态 module-manifest 类型面）；deps 面不逐字镜像上游 host/dev 依赖集合 |
| `src/boot.ts` | [patch-mod] | N-ctx boot kernel（extraRows / __ModuleLoader__ / configureContext / 异步 dispose）；本代 pin：上游把 module system dispose 收进单壳 dispose，chamber 的 module system 是页面级共享（window.__DSH_MODULES__ 缓存、页面 teardown 才拥有生命周期）⇒ 单壳 dispose 不销毁 modules（:177 偏差注释 + boot-nctx-dispose.test.ts 源锁钉住） |
| `src/index.ts` | [patch-mod] | 入口差异（module-system 宿主接线） |
| `src/platform.ts` | [patch-mod] | PLATFORM_MODULES 11 词按上游顺序拆为 SEEDED（cordis/zod/client-store 3 词）、PROVIDED（react/jsx-runtime/react-dom/react-dom-client/@tanstack/react-virtual 5 词，ui-react provides 面）与 COMPOSITE（ui-slots/ui-primitives/ui-dockkit 3 词）；seed 词/供给词/组合词不再混为一张表 |
| `src/seed.ts` | [patch-mod] | seed 与本代 pin 对齐为 3 个 staticLinked 词（cordis/zod/client-store）；React/ReactDOM/jsx-runtime/react-dom-client/@tanstack/react-virtual 不再静态 seed，由 ui-react immediate 行的 provides 供给（renderer react-provides.ts 三方锁）；compiledModule 在 vendor 源码消费形态下缺 __$dsh_client_module_manifest 导出时用本仓 platform(id, exports) 等价包装（manifest 存在则按上游严格校验、损坏即 throw；seed-manifest.test.ts 钉住） |
| `src/window-drag/recall.ts` | [patch-doc] | 仅注释差异：同上；说明本仓两出货壳均不安装 recall watcher（Swift 走 ShellWindowDrag，Windows Electron 走自有 titlebar/AppFrame），运行时逻辑与上游一致 |
| `src/window-drag/regions.ts` | [patch-doc] | 仅注释差异：上游注释以 macOS desktop shell Electron 为默认；本仓 Electron 仅 Windows，Swift 壳走 ShellWindowDrag/AppFrame，更新说明以免残留 macOS Electron 口径（运行时逻辑与上游一致） |
| `tsconfig.json` | [patch-mod] | chamber 构面（vendor paths/检查面） |
| `scripts/test.mjs` | [own] | chamber 测试清单委托共享 runner（scripts/lib/test-manifest.mjs）：3 文件表 + configure-context 的 vendor register 参数 |
| `src/boot-rows.ts` | [own] | chamber 每实例 boot-rows（design 09 module D） |
| `src/boot-tolerance.ts` | [own] | chamber boot 容忍/恢复（design 09） |
| `src/extra-chunk-owners.ts` | [own] | 登记与撤销 extra row 的包内 chunk 描述符。隔离行在 prefetch 前登记，首次装载失败时撤销描述符并清理 Realm（design 09） |
| `test/` | [own] | chamber 自有测试（boot-tolerance/boot-rows/configure-context + fixtures） |
| `src/apply-injections.ts` | [dropped] | 上游当前代的 index 注入表解释器，服务 apps/web 的 __DSH_BOOT_READY__/Host rows；chamber 不消费（index.ts 刻意不导出 applyIndexInjections，package.json 也无 ./injections 子路径），注入面由 host boot graph + N-ctx kernel 接管 |
| `src/boot-client.ts` | [dropped] | 上游当前代抽出的 bootClient/assertEntriesActive 组合；chamber kernel 在 src/boot.ts 内联 boot 建 entry+await+audit 半边并叠加 extraRows 合并 + boot-tolerance 容忍；entries.start/sync 协调半边在 chamber 无消费者（其唯一消费者 HMR 行被覆盖集 skip，见 chamber-covered.ts） |
| `src/mount.ts` | [dropped] | 上游当前代抽出的 mountClient；chamber kernel 的 mountApp 已含同一 uiRenderer inject 挂载并附 15s 超时兜底 |
| `tests/` | [dropped] | chamber 无 tsdown / 不镜像上游测试（dropped 噪声面：变化只报不计失败，见 preflight 的 isDroppedNoise） |
| `tsdown.config.ts` | [dropped] | chamber 无 tsdown / 不镜像上游打包配置（dropped 噪声面） |
<!-- GENERATED:registry:touchpoints.fork-mirror.client-web:end -->

### 2.3 `packages/dsh-api-gateway`（上游 `packages/api/gateway`，client 半）

`[pure]` 面以脚本计数为准；逐文件分类表由 registry 生成。

<!-- GENERATED:registry:touchpoints.fork-mirror.api-gateway:begin -->
| 文件 | 标记 | 原因/补丁说明 |
|---|---|---|
| `README.md` | [own-divergent] | chamber 包契约（职责/边界/模块；补丁与载体语义见 design 14 §D4），非上游镜像 |
| `package.json` | [patch-mod] | description/peer 集裁剪（host 依赖 dropped）+ chamber test 脚本 + 删除死发布面 files/main/types（本仓不构建 lib、无发布路径；exports 面保持上游 lib 目标供 renderer 按包名消费；版本行随上游推进） |
| `src/client/index.ts` | [patch-mod] | apply(ctx) 从本 entry Context 优先读 chamberSourceBoundBasePath，缺席时读 chamberBasePath → /api/remote.mux 落到实例前缀 + start(sinks, recoveryOverridesForTransport(transport))（design 05 §6）+ $stream 工厂组合 carrierFailed 发布 dsh-chamber:stream-carrier-failed 页面事实（design 14 §D4）+ 生命周期取证通道 dsh-chamber:stream-forensics（generation 就绪/丢失；卡死排查）；session/follow 调度与 $waitForJournalProbe 共用每次引导的会话需求判定，session/page 本地传输错误保留只读丢失标记。转出 isRemoteStreamCarrierFailure/RemoteStreamCarrierFailure，$stream carrierFailed 类型与 openRemoteStream reporter 谓词改 code 判定（auth 先于 carrier 的终态/重试顺序不变） |
| `src/client/journal-stream.ts` | [patch-mod] | 静默看门狗在启动超时前按地址等候探测需求，对照游标与域进度，丢弃换代或有新发布期间的迟到探针（design 14 §D4）。初开总期限 90s，用户分页、复连补前段、一次缺口修复各有 60s 上界。补前段与缺口修复各最多暂存 4096 帧，超限、失联或代理丢失读响应时对同一未解决缺口只重开一次。保留紧凑复连和普通窗口回落，普通快照缺前段时按游标补齐并持续读取主流（design 09 §3.6）。保留上游 protected releaseBefore(cursor) |
| `src/client/remote-events.ts` | [patch-mod] | 来源换代立即取消事件交付。插件回调自行释放持有的 Context，退役代不能投递回答或阻塞下一代握手（design 14 §D4） |
| `src/client/remote-stream.ts` | [patch-mod] | 共享载波失连后在总期限内等待新连接代就绪，错峰后复核连接代。其他载波故障走有界退避，活载波上的开流超时只通知并重试当前请求。4401/4403 先映射为终态 gateway/auth，再判断 gateway/carrier-lost（排除 Host RemoteError） |
| `src/client/stream-client.ts` | [patch-mod] | 每 entry 的 basePath，发送前确认当前 OPEN socket。物理连接丢失时立即中止对应请求的 signal，区分 socket 丢失和宿主错误。首帧期限由共享表提供，安静连接与有帧连接均等待 60s。零帧到期走载波判定，有帧到期只失败当前逻辑请求。静默 teardown 用单调时钟，满 15s 且无其他待开流时可触发替换。mux 物理拨号与托管来源的连接代共享来源名额，自查重连退避 1s 至 10s，握手期限 30s。非 OPEN 绕过重建窗口并按 50ms 防抖。证据型拒绝在窗口边排期一次，判词取 reducer，lane 拒绝直接走既有恢复。取证与单一替换所有权见 design 14 §D4 和 design 27 §3.6 |
| `src/remote-error-codes.ts` | [patch-mod] | P1-3 auth close 词表：登记 gateway/auth{closeCode}，供 remote-stream 把 4401/4403 映射为终态 gateway/auth（不重试） |
| `tsconfig.client.json` | [patch-mod] | chamber client 构面（files 表随新增 client 文件同步） |
| `tsconfig.json` | [patch-mod] | chamber 构面（files 表随新增 client 文件同步） |
| `scripts/test.mjs` | [own] | chamber 自有测试清单（按域分组的显式 manifest；verify:test-wiring 校验可达性） |
| `src/client/remote-retry-policy.ts` | [own] | chamber 载波退避纯函数（retry first/base/max 与无世代等待上限）+ 可中止等待 + 开帧身份键 streamOpeningKey + mux 自查重连重排区间 1s/10s（零 import，可脱离 vendor 图行为单测）；首帧期限、静默 teardown 下限与 WebSocket 握手期限均已单源于 @dsh-chamber/dsh-stream-state 的 tables.ts，本文件不再持有副本 |
| `src/client/stream-auth.ts` | [own] | chamber auth-close 判定叶（4401/4403 分类 + RemoteStreamAuthError 契约；零 import，可脱离 vendor 图单测） |
| `src/client/stream-carrier-fact.ts` | [own] | chamber 载波故障页面事实（有界计数 + dsh-chamber:stream-carrier-failed；零 import，可注入 dispatch 单测） |
| `src/client/stream-forensics.ts` | [own] | chamber 流生命周期取证事实（有界计数 + dsh-chamber:stream-forensics：socket lost/reconnect/disposed/silent、opening-timeout、generation ready/lost（detail 带 endpoint、streamId、waitedMs、best-effort sessionId）；零 import，可注入 dispatch 单测） |
| `src/client/stream-stall-policy.ts` | [own] | chamber 静默看门狗纯决策（静默期限、退避、冷却合成下一次可探测时刻及 probe/wait；零 import，可脱离 vendor 图行为单测） |
| `tsconfig.check-base.json` | [own] | chamber erasable-only 校验构面（files 与 client 同步） |
| `tsconfig.check-client.json` | [own] | chamber erasable-only 校验构面（files 与 client 同步） |
| `test/` | [own] | chamber 自有测试（退避真值表 + 可中止等待 + 载波事实契约 + patch 源文本锁 + 载波自救行为用例 test/behavior/mux-self-heal.test.ts + Remote 命名空间生命周期用例 test/behavior/client-namespace-teardown.test.ts） |
| `README.i18n.yaml` | [dropped] | 上游 README 不携带上游镜像；chamber 自有 README.md 以 [own-divergent] 登记，fork 描述仍在 package.json |
| `README.zh.md` | [dropped] | 上游 README 不携带上游镜像；chamber 自有 README.md 以 [own-divergent] 登记，fork 描述仍在 package.json |
| `locale/` | [dropped] | 上游 fork 文案目录整体不镜像（chamber 侧文案与多来源界面自有实现，该 fork 无 locale 消费面）——按目录前缀登记，免逐语言追加；该目录只承载发布面文案数据，若上游把代码/类型放进此目录需重裁。 |
| `src/access.ts` | [dropped] | 上游新增的 host-half RBAC 策略文件（gateway 宿主侧 decide/allows）；本仓 fork 只取 client half（与 src/index.ts、src/stream-server.ts、src/types.ts 同口径不复制）。 |
| `src/index.ts` | [dropped] | 上游 host 插件入口（chamber 不镜像 host 半） |
| `src/stream-server.ts` | [dropped] | 上游 host 半流服务器（dropped） |
| `src/types.ts` | [dropped] | 上游 host/aux 类型文件（源码与 inert ./types 子路径均已移除） |
| `tests/` | [dropped] | chamber 无 tsdown / 不镜像上游测试（dropped 噪声面：变化只报不计失败） |
| `tsconfig.host.json` | [dropped] | host 构面不镜像 |
| `tsdown.config.ts` | [dropped] | chamber 不构建 lib / 不镜像上游打包配置（dropped 噪声面） |
<!-- GENERATED:registry:touchpoints.fork-mirror.api-gateway:end -->

### 2.4 有意未镜像表（跨 fork 汇总）

host 插件入口/半、上游 `tests/`、`tsdown.config.ts`、上游 README 的镜像（chamber 自有 `README.md` 按 [own-divergent] 携带）、构建产物 `lib/` 一律不镜像；升级时按下列判据裁决，判据随重锚复核（逐 tag 叙述属 `CHANGELOG.md` 与 git 历史）：

- fork 面：上游 counterpart 的 `src/` 有改动 ⇒ 逐文件重放并更新 §2.1–§2.3 的分类与原因；只有 `package.json` 版本行变化 ⇒ 仅同步版本标记（C5 对拍）。上游 workspace 成员增删：vendor 链接集合与根 `pnpm-lock.yaml` 随之变化；新增成员按 §5 裁决是否属再生物，删除成员须确认 `restore-lockfile-vendor-records.mjs` 的守卫已跳过该记录（见 `dsh-upgrade-checklist.md` §4）；结构性触点：composite 首屏插件的 cordis `inject` 若由未覆盖的 extra row 提供，该行不挂载时首屏永远 PENDING；探针集合完全派生（记录与并集见 §3），上游改 inject 面无需登记名字。**平台词与 seed 表的分离（本代 pin 起，见 design 09 §3.2/§3.5）**：`platform.ts` 逐词镜像上游词表（含 ui-slots/ui-primitives/ui-dockkit 三个 immediately 客户端包），`seed.ts` 只注册 3 个 staticLinked 词，React 族由 ui-react immediate 行 provides（renderer react-provides.ts），三包由 covered factory 回答；旧的「ui-primitives 不 seed」C3 偏差已被上游吸收并退役；实例侧 `ui-sidebar-documentpreview` 的代码预览依赖与 composite 同代的 `ui-primitives`（`CodeBlock` 的 `contentRef` 与 `[data-code-block-content]` 是其唯一滚动/行定位锚点），composite 比实例旧一代时该行失去独立滚动区与行定位（纯文本仍可用）——版本歪斜把它变成可见功能面；平台词 vs host-graph 行：`client/web` 的平台词表（`platform.ts`/`seed.ts`）与 host-graph 行是互斥裁决——把行当平台词 seed 会让启动失败（C3 不变量）；上游新增平台词时先裁决归属。宿主半的 `webServer` 可选注入会影响 connection 宿主半的重放，须逐面复核。
### 2.5 `packages/dsh-chamber-seed-open-in`（上游 `packages/host/open-in-app`）

> chamber-named fork（design 20 §6，fork & supersede）：不覆盖上游包名、随 chamber 版本发布（`versionAnchor: chamber`，C5 版本等值豁免）；上游 `packages/host/open-in-app` 保留在 vendor 树作 C1 锚，因此不进 `EXCLUDED_UPSTREAM_DIRS`。分类表由 registry 生成：

<!-- GENERATED:registry:touchpoints.fork-mirror.seed-open-in:begin -->
| 文件 | 标记 | 原因/补丁说明 |
|---|---|---|
| `README.md` | [own-divergent] | chamber 包契约（职责/边界/模块；域语义见 design 20 §6），非上游镜像 |
| `package.json` | [patch-mod] | chamber seed package（自有名字/版本/构建入口；upstream 名与发布面不复制） |
| `src/index.ts` | [patch-mod] | typert 门面取代 webServer 路由 + Config schema + SSH 休眠门（design 20 §6.1） |
| `src/shared.ts` | [patch-mod] | wire 契约家：上游三条 webServer 路由常量 → typert Remote 方法名 + 域载体（design 20 §4.1/§6.1） |
| `tsconfig.json` | [patch-mod] | chamber 构面（vendor paths + 本包 files） |
| `dist/index.js` | [own] | chamber 构建期生成产物（不提交；clean checkout 由 pnpm run build:artifacts 自举；C8 逐字节重建-比对；上游无对应文件） |
| `scripts/build.mjs` | [own] | chamber esbuild 产物构建 |
| `scripts/test.mjs` | [own] | chamber 测试清单委托共享 runner（scripts/lib/test-manifest.mjs）：文件表 + core.test.ts 的 transform-types/vendor-stub 加载参数 |
| `src/core.ts` | [own] | chamber 域核心：上游 apply() 的目录/图标/拉起状态机（去掉路由与 SSH 门） |
| `test/` | [own] | chamber 自有测试（域契约 + 载荷拒绝矩阵 + vendor stub loader） |
| `README.i18n.yaml` | [dropped] | 上游 README 不携带上游镜像；chamber 自有 README.md 以 [own-divergent] 登记，域语义见 design 20 §6 |
| `README.zh.md` | [dropped] | 上游 README 不携带上游镜像；chamber 自有 README.md 以 [own-divergent] 登记，域语义见 design 20 §6 |
| `locale/` | [dropped] | 上游 fork 文案目录整体不镜像（chamber 侧文案与多来源界面自有实现，该 fork 无 locale 消费面）——按目录前缀登记，免逐语言追加；该目录只承载发布面文案数据，若上游把代码/类型放进此目录需重裁。 |
| `src/catalog.ts` | [dropped] | 构建期直接内联已登记的上游源文件。 |
| `src/icons.ts` | [dropped] | 构建期直接内联已登记的上游源文件。 |
| `src/internals.ts` | [dropped] | 上游测试接缝（本包的接缝走 OpenInAppCore 构造注入，不需要它） |
| `src/resolver.ts` | [dropped] | 构建期直接内联已登记的上游源文件。 |
| `tests/` | [dropped] | 上游测试不镜像（本包 test/ 覆盖域契约） |
| `tsdown.config.ts` | [dropped] | 上游打包配置（本包走 scripts/build.mjs） |
<!-- GENERATED:registry:touchpoints.fork-mirror.seed-open-in:end -->

### 2.6 `packages/dsh-chamber-client-ui-layout`（上游 `packages/client/ui-layout`）

> chamber-named fork（design 06 — 侧栏宽度共享）：不覆盖上游包名，上游 `@deepseek-ai/dsh-client-ui-layout` 保留在 vendor 树（C1 锚）；本 fork 以 vendor 组合入口 re-export + `vendor-patches.mjs` 的 5 锚 patch 重放 chamber 差异（store/文档主题/根 props），不再复制 frame/shell，也不重实现组合。登记形态 = registry 的 chamber-named 类（`versionAnchor: chamber`，按 `registry.mjs` schema 记 `type: seed`）；上游包仍在官方/gateway 部署形态服役，故**不**进 `excludedUpstreamDirs`（那是三个同名 shadow 替换副本的清单）。覆盖 = C1/C3 分类表 + C2 的 tag 间报告 + 升级预检的 vendor-seam 面（预检的 `FORK_PATHS` 只含 shadow 副本，故本条的 client index/store 上游改动以 C2 报告与 vendor-seam 形式出现，不以 fork-replay 形式出现；把它错记成 shadow fork 会让深引的 frame 文件从 vendor-seam 降级成 fork-unregistered）。分类表由 registry 生成：

<!-- GENERATED:registry:touchpoints.fork-mirror.layout:begin -->
| 文件 | 标记 | 原因/补丁说明 |
|---|---|---|
| `README.md` | [own-divergent] | chamber fork 说明（动机/形状/深引 frame 面），非上游镜像 |
| `package.json` | [patch-mod] | chamber 自有包名/版本/测试脚本/deps·peerDeps 面（上游发布面与类型入口不复制；版本行不随上游） |
| `src/client/index.ts` | [patch-mod] | 通过 vendor 组合入口与相对 ABI seam（vendor-abi.ts）复用上游注册、槽、服务与清理。vendor-layout-patch.mjs 对共享布局 store、活动视图文档主题、两个扩展根属性及普通 Chat 正文的离屏挂载重放差异。 |
| `src/client/stores.ts` | [patch-mod] | vendor 每 boot 未持久 store → 本包共享/持久 store：view-prefs 播种与写回（150ms 尾随去抖）+ 跨 boot 订阅采纳（关闭态不回开/同值不循环）；右栏与窄屏覆盖保持 transient（design 06） |
| `tsconfig.json` | [patch-mod] | chamber 构面：extends ../../tsconfig.json + rootDir ../.. + 排除 vendor；上游 project references 不镜像 |
| `scripts/test.mjs` | [own] | chamber 自有测试清单（按域分组的显式 manifest；verify:test-wiring 校验可达性） |
| `src/client/document-theme-install.ts` | [own] | 页面级 ThemePresenter 单例 + active-view 门控 effect（从旧 fork index 的第二 effect 原样搬出；design 06 §4.6） |
| `src/client/document-theme.ts` | [own] | chamber 活动视图门控的文档级主题投影（design 06 §4.6；teardown 不回撤、未知活动源 fail-open） |
| `src/client/source-layout.tsx` | [own] | chamber 控制普通 Chat 正文的离屏挂载，沿用原 AppFrame 和来源座席（design 05） |
| `src/client/store-core.ts` | [own] | chamber 布局 store 纯核心工厂（注入式 env；八动作，node 可直测） |
| `src/client/theme-cache.ts` | [own] | chamber 页面级按源主题快照缓存 + 冷切换 prime 决策（design 06 §4.6） |
| `src/client/vendor-abi.ts` | [own] | /client 的 plugin-loader ABI（apply/inject）经相对 re-export 暴露给 seam 诚实门；绑定是 vendor 模块自身（非 wrapper） |
| `src/client/vendor-wiring.ts` | [own] | vendor 构建期接线，提供共享布局 store、活动视图文档主题及普通 Chat 正文的挂载适配 |
| `src/vendor-modules.d.ts` | [own] | repo 级共享 ambient vendor 面的 /// <reference> 存根；全部 dsh specifier 面已合并到 types/vendor-modules.d.ts（vendor 源树无构建类型输出） |
| `test/` | [own] | chamber 自有测试（layout-store：共享/持久/采纳/去抖；document-theme：活动视图门控与 prime 决策） |
| `README.i18n.yaml` | [dropped] | 上游 README 对的哈希记录不携带（fork 说明在 README.md/package.json） |
| `README.zh.md` | [dropped] | 中文 README 不镜像（chamber 说明只有一份） |
| `locale/` | [dropped] | 上游 fork 文案目录整体不镜像（chamber 侧文案与多来源界面自有实现，该 fork 无 locale 消费面）——按目录前缀登记，免逐语言追加；该目录只承载发布面文案数据，若上游把代码/类型放进此目录需重裁。 |
| `src/client/AppFrame.module.css` | [dropped] | frame 样式不镜像：深引 vendor 源 |
| `src/client/AppFrame.tsx` | [dropped] | frame 不镜像：深引 vendor 源（三列网格/拖拽/列解算仍是上游实现） |
| `src/client/DocumentTitle.tsx` | [dropped] | 上游同包文件，本 fork 不镜像（vendor 树内保留） |
| `src/client/columns.ts` | [dropped] | 列几何不镜像：深引 vendor 源并以其常数钉 clamp 范围 |
| `src/client/service.ts` | [dropped] | LayoutController/ILayout/PanelInfo 面深引 vendor 源 |
| `src/client/shortcut-locales.ts` | [dropped] | 上游逐字副本已删：组合入口 re-export vendor index 后由 vendor 自身 ./shortcut-locales.ts 提供，chamber 无消费者 |
| `src/client/theme-presenter.ts` | [dropped] | 文档级投影深引 vendor ThemePresenter 并在 renderer 构建时差分写属性，本包持有活动视图门控 |
| `src/css-modules.d.ts` | [dropped] | 本包不编译 vendor CSS module；实际 specifier 的 ambient 面在 src/vendor-modules.d.ts |
| `tests/` | [dropped] | 上游 tsdown spec 不镜像（本包 test/ 覆盖 store 与 theme 决策） |
| `tsdown.config.ts` | [dropped] | 死配置：本仓不构建 lib、引用不存在的 tsdown.client.ts，已删除 |
<!-- GENERATED:registry:touchpoints.fork-mirror.layout:end -->

### 2.7 `packages/dsh-chamber-client-ui-sidebar`（上游 `packages/client/ui-sidebar`）

> chamber-named fork（design 05 — 多来源侧栏）：不覆盖上游包名，上游 `@deepseek-ai/dsh-client-ui-sidebar` 保留在 vendor 树（C1 锚）并被本 fork 深引其同一 `shell.leading` 席位以自建 `SidebarLeadingControls`（上游同形 clone）占座；上游 `HeaderLeadingControls` 不镜像、也不被源码路径消费——本 fork 只在同一座位上重实现多来源列表、归档管理器与来源信号灯。登记形态 = registry 的 chamber-named 类（`versionAnchor: chamber`，`type: fork`；`registry.mjs` 的 chamberNamedForks 不变量接受 fork 与 seed 两种类型，两者都必须带文件级分类，否则 C1/C3 覆盖不到）。上游包仍在官方/gateway 部署形态服役，故**不**进 `excludedUpstreamDirs`。覆盖 = C1/C3 分类表 + C2 的 tag 间报告。分类表由 registry 生成：

<!-- GENERATED:registry:touchpoints.fork-mirror.ui-sidebar:begin -->
| 文件 | 标记 | 原因/补丁说明 |
|---|---|---|
| `README.i18n.yaml` | [own-divergent] | chamber README 对的哈希记录 |
| `README.md` | [own-divergent] | chamber 多来源侧栏说明，非上游镜像 |
| `README.zh.md` | [own-divergent] | 同 README.md（中文镜像） |
| `package.json` | [patch-mod] | chamber 包名/版本/测试脚本（版本行走 chamber 发布） |
| `src/client/PanelIcon.tsx` | [pure] | 上游 PanelIcon 和 PanelTrailing 逐字副本，使用注册者的字形与计数。 |
| `src/client/SidebarRoot.module.css` | [patch-mod] | 多来源侧栏样式、rail 图标和审阅计数。保留本仓栏距和 --dsh-sidebar-* 变量契约，宽态布局归来源头。 |
| `src/client/SidebarRoot.tsx` | [patch-mod] | 多来源会话列表、来源头面板轴、rail、每来源固定状态和 More。仅屏上的壳承载 More 菜单。 |
| `src/client/contract/slots.ts` | [patch-mod] | 多来源侧栏契约，承接三条会话行座席，复用上游的面板图标、计数工厂和 More 座席。 |
| `src/client/index.ts` | [patch-mod] | 注册侧栏、会话座席、面板工厂和 More。按来源发布可见面板入口并由目标来源消费切换意图。保留 shell.leading、快捷键和已读座席。 |
| `src/client/locales.ts` | [patch-mod] | 多来源侧栏的会话、工作区、来源和面板菜单文案。 |
| `src/client/panel-pins.ts` | [pure] | 上游固定入口内存状态逐字副本，每个来源的 ctx 持有一份。 |
| `src/index.ts` | [patch-mod] | 包入口差异（module-system 宿主接线 + chamber 构面导出） |
| `tsconfig.json` | [patch-mod] | chamber 构面（vendor paths/检查面） |
| `scripts/test.mjs` | [own] | chamber 自有测试清单（按域分组的显式 manifest；verify:test-wiring 校验可达性） |
| `scripts/` | [own] | chamber 自有脚本（测试 manifest 与清单守卫） |
| `src/` | [own] | chamber 自有实现（多来源聚合、面板轴（panel-source 镜像 + ServerSectionHeader 头内紧凑入口）、来源降级、归档管理器、工作区变更/拖拽排序、client-plugin load kernel、席位 chrome、按上游逐字移植的 keyed-row FLIP 动画器 rows/animated-rows.* 等） |
| `test/` | [own] | chamber 自有测试（按域分组：session-rows/session-state/source-runtime/plugin-kernel…） |
| `locale/` | [dropped] | 上游 fork 文案目录整体不镜像（chamber 侧文案与多来源界面自有实现，该 fork 无 locale 消费面）——按目录前缀登记，免逐语言追加；该目录只承载发布面文案数据，若上游把代码/类型放进此目录需重裁。 |
| `src/client/HeaderLeadingControls.module.css` | [dropped] | 该组件的内部样式；上游文件不镜像、也不被消费——同一 shell.leading 席位由本包 SidebarLeadingControls.module.css（上游同形 clone）实现 |
| `src/client/HeaderLeadingControls.tsx` | [dropped] | 上游组件不镜像、不被源码路径消费；同一 shell.leading 席位由本包 SidebarLeadingControls.tsx 注册占座（src/client/index.ts；vendor-modules.d.ts 只声明本包用到的类型面） |
| `src/client/scroll-handoff.ts` | [dropped] | 上游当前 pin 的滚动交接工具（sidebar.workspaces 的 useSectionScroller/hookContext）：vendor 文件不镜像、不渲染 vendor sidebar.workspaces 座；本仓只把 drag 半边按常量移植到自建 src/client/drag-edge-scroll.ts，其余交接面不消费——登记 dropped 以免 C1/C3 判为漏裁决 |
| `tests/` | [dropped] | 上游测试/快照不镜像（chamber 有自建 test/） |
| `tsdown.config.ts` | [dropped] | chamber 不构建 lib/（沿用上游模板形状但 chamber 树不产出该产物） |
<!-- GENERATED:registry:touchpoints.fork-mirror.ui-sidebar:end -->

### 2.8 `packages/dsh-chamber-seed-git-worktree`（上游 `packages/experimental/worktree`）

> chamber-named seed（design 08）：不覆盖上游包名，上游 worktree 宿主包保留在 vendor 树；chamber seed 只保留托管 worktree 域与 `plugin:worktree/entered` 互操作，宿主 API 写入收敛为单 seam（`src/host-api/session-records.ts`）。登记形态 = chamber-named 类（`versionAnchor: chamber`）；覆盖 = C1/C3 分类表 + seed 契约测试。分类表由 registry 生成：

<!-- GENERATED:registry:touchpoints.fork-mirror.git-worktree:begin -->
| 文件 | 标记 | 原因/补丁说明 |
|---|---|---|
| `README.md` | [own-divergent] | chamber seed 包契约（职责/边界/模块；域语义见 design 08），非上游镜像 |
| `package.json` | [patch-mod] | chamber seed package（自有名字/版本/构建入口；upstream 名与发布面不复制） |
| `src/index.ts` | [patch-mod] | chamber seed 入口：托管 worktree 域 + entered-record 互操作（不再注册上游 host 路由） |
| `tsconfig.json` | [patch-mod] | chamber 构面（seed base extends；vendor 源映射在共享 base） |
| `src/enter-record.ts` | [own] | chamber entered-record 纯载荷/记忆模块（不 import vendor；与上游 projection 的 record literal 对拍由契约测试承担） |
| `src/host-api/session-records.ts` | [own] | 唯一宿主 API seam：appendEnteredWorktreeRecord 的窄签名 + 唯一 cast；上游无公开 plugin-record API，退出口见 JSDoc |
| `dist/` | [own] | chamber 自有（前缀/文件） |
| `scripts/` | [own] | chamber 自有（前缀/文件） |
| `src/` | [own] | chamber 自有（前缀/文件） |
| `test/` | [own] | chamber 自有（前缀/文件） |
| `README.i18n.yaml` | [dropped] | chamber seed 不携带上游 README 对的哈希记录（own README 以 [own-divergent] 登记） |
| `README.zh.md` | [dropped] | 上游中文 README 不镜像；chamber seed 只有一份 README.md |
| `locale/` | [dropped] | seed 不发布界面文案，上游 locale 数据目录整体不镜像（该目录只承载发布面文案数据） |
| `src/archive.ts` | [dropped] | 归档清理域由 chamber seed-archive-cleanup 自有实现承担，不在本 seed 复制上游 archive 服务 |
| `src/directory.ts` | [dropped] | 目录/路径工具由 chamber seed 自有 core-* 模块承担；上游 host 服务的目录策略不镜像 |
| `src/error.ts` | [dropped] | 错误码/域载体由 chamber core-errors.ts 自有实现（wire 契约见 design 24） |
| `src/name.ts` | [dropped] | 分支/名称解析由 chamber core-parse.ts 自有实现 |
| `src/process.ts` | [dropped] | 进程执行由 chamber core-git-runner.ts 自有实现（node 直测 seam） |
| `src/projection.ts` | [dropped] | entered-record 投影由 chamber enter-record.ts + host-api seam 承担；上游 worktree 服务其它投影不镜像 |
| `src/removal.ts` | [dropped] | 移除/清理由 chamber 自有 core-ops-* 与 seed-archive-cleanup 承担 |
| `src/types.ts` | [dropped] | wire/域类型由 chamber core-types.ts + dsh-chamber-wire 自有实现 |
| `tests/` | [dropped] | 上游 worktree 测试不镜像；chamber seed 的 test/ 覆盖自有域契约与宿主 API seam |
<!-- GENERATED:registry:touchpoints.fork-mirror.git-worktree:end -->

## 3. deep-import 与 roster 登记

- renderer 深引 vendor：`@deepseek-ai/*` 一律经 vite workspace→src 别名与 `paths`；node 测试经桩 loader（`scripts/dev/test-loaders/test-connection-loader.mjs` 等）——不新增裸运行时 vendor 依赖。上游 patch 集合（§17-C，registry `patches`）与根/dev 腿的字节镜像 / 运行期派生见 §6 及 `registry.test.mjs` / `upstream-patches.test.mjs`；vendor 源直穿登记（门 = C16 + `verify:package-boundaries` 的 A 判据）：生产源里唯一「相对 import 出包到 `vendor/`」必须逐条登记在 registry 的 `vendorSourceConsumers`（consumer / vendorFile / symbols / reason / retiresWhen）；C16 双向判定——登记与真实 import 同时存在、符号集合逐条相等、每个符号在 vendor 文件里仍是 `export function`，未登记的 vendor 相对 import 一律红；A 门按同一块放行，不维护第二份白名单。当前唯一行 = renderer `src/host-graph.ts` ← dsh-client-modules `src/client/manifest.ts`（`optionalStringArray` / `stripClientSuffix`，退役条件见其 `retiresWhen`）；covered/factory：`packages/renderer/src/chamber-covered.ts` 的 `CHAMBER_COVERED_IDS` / `CHAMBER_COVERED_FACTORY_IDS`（chamber-entry 执行期断言 map == 列表）；新增官方 client 行先裁决（消费 / 镜像 / 替换）再登记 covered，删包 fail-loud 哨兵在 C4。typert remote 装配 = `EXPECTED_MOUNT_PACKAGES` 唯一顺序表（数量与内容以该表为准；import 选择无运行时顺序语义，按集合相等断言；gen-typert-remotes 与 C4 双向断言）；契约入口 `remotePackagesFromAssembly`/`remoteMountPackages`（`renderer/scripts/typert-remote-contract.mjs`）；版本锚与「活」版本字面量（门 = C10）：dsh 运行时版本单一来源 = 已提交的 `packages/desktop/vendor/dsh/pnpm-lock.yaml`（同目录 `package.json` 被 gitignore，仅本地存在时交叉校验）；C10 的 REQUIRED/ALLOWED 由 `pin-anchor-facts.mjs` 从 `apply-pin.mjs` 的单一 `PIN_TARGETS` 表派生——vendor 锁文件、`release.yml` env、`install-gateway.sh`、gateway `dshAnchorVersion` 与三个 fork 副本必须等于它；`bundle-dsh.mjs` 的版本与 `release-preflight` 的 `FORK_VERSION` 已是派生值（分别读已提交锁 / vendor `apps/cli/package.json`），不再作为字面量锚；生产源码/脚本/配置（非注释、非夹具、非产物）里不得出现其他 dsh 版本字面量，历史叙述只留注释（身份代次由身份链表达，不再设版本字面量常量）。扫描面排除 `*/test/**` 的合成版本与本地派生状态（由 `.gitignore` 判定：`git ls-files --others --ignored --exclude-per-directory=.gitignore --directory`；不用 `--exclude-standard`，它会把 `core.excludesFile` 带进来），唯一例外是被忽略却必须扫的 `vendor/dsh/package.json`。
- vendor 源码补丁集（构建期改写，design 09 §3.6）：`packages/renderer/scripts/vendor-patches.mjs` 登记五类补丁（数量与锚点以该注册表为准），由 renderer 的 `deepseekSource().transform` 在构建期按精确上游文本改写，vendor 文件零写入。① 同源资源 URL 类（N-ctx 壳必须改写）：`ui-chat` 的 `api/file`（`AssistantMarkdown`/`ChatView` 两处解析器）、`client-file-upload` 的 `api/session/uploadFileBinary`、`ui-deliverables` 的 `api/present.host|open`、`api/changes.open|summary|diff`、`session-log-export` 的 `api/session.export`——上游现行路由已是 document-relative（单一 `document.baseURI`，per-entry 前缀无处承载），从 ctx 取有效代理前缀（组件类站点读 root 标准 prop `chamberFileApiBase`）并拼接（markdown 图片 URL 以 `new URL(basePath + '/', document.baseURI)` 作解析基准），并保留「缺 base path → 回落上游 document-relative」的形状（`ctx.get` 对未 provide 返回 `undefined`；对**服务代理读属性**才抛错），相关包按 covered / covered-deferred 登记。
  ② 实测成本类（正确性优先，两个构件）：逐帧构件 = `ui-conversation` 的三层 rAF 发布链（`ui-chat` 的 `ReasoningRow` 行 sweep 已由上游共享 TextShimmer 合成器 keyframes 承接、`GenericCommandCard` 行 sweep 已不存在）；打开期构件 = 同一 `assembly.ts` 条目的分级上屏编辑（`foldWindow` 与 `replace` 两个入口、尾片先发布 + 倒序 `prepend`）。两个构件的 A/B 协议、取数方法与判据**只以** [design 09 §3.6](../../design/client/09-client-plugin-runtime-loading.md) 为准（`reason` 记录实测数值）；未附 A/B 的**编辑组**（reason 标 `ADMISSION PENDING`）不得随 release 构建，已裁编辑组不受影响，处置见 [release-checklist](../release/release-checklist.md)。
  ③ 模块私有状态机的逻辑缺陷类（维护者裁决）：`ui-chat` 的 `chat/use-chat-reading.ts` 采样 settle——残余偏移在跟随容差（`FOLLOW_THRESHOLD`=24px）内不再保留（实测 12px 非 reader 偏移在 `data-chat-following-tail` 保持时永久残留、任一后续布局变化即回贴；触发侧为直接 bash 调用的 preparing→started 整行替换，scroll 侧成因未定，PTC 子调用不复现），上游携带修复后删除条目；第三类的第二实例 = `util-values` 的 `hasIntrinsicConstructor` 严格单行比较已退役、由 `RETIRED_PATCHES` 钉住上游的引擎无关比较句（症状/取舍/删除条件见 design 09 §3.6）。
  ④ 多实例正确性类（维护者裁决，四形态）：`ui-workspace` 的 `client/navigation.ts` 选择键 per-entry scope + 座席所有权转移 + `ui-attachment` 的 drag/drop per-mount DOM containment + `ui-theme` 的页面级单例（icon sprite，dedupe；维护者裁决已落库，见 design 09 §3.6 第四形态；同类的 theme 样式表补丁已随上游 plain CSS imports 移入 `RETIRED_PATCHES`）；座席转移、per-mount 与页面单例为 `noRetireForm`。
  ⑤ 壳行为门（chamber shell behaviour gate，维护者裁决纳入）：上游按「桌面载体存在」激活的页面级服务在 N-ctx 下每个常驻壳都会安装、隐藏壳也消费屏上壳的输入；判据、准入与删除条件**只以** [design 09 §3.6](../../design/client/09-client-plugin-runtime-loading.md) 为准（当前无登记条目：唯一的页级门候选在落地前撤回，触发条件见 [TODO](../../progress/TODO.md) D§3.9）。
  门：C9（锚点**唯一命中**）+ `vendor-patches.test.mjs`（锚点/行为/id 形态）+ vite `buildEnd` 的 applied 覆盖（按注册表逐条，未 apply 即构建失败）+ `verify-vendor-patch-applied`（产物侧每补丁 present 标记）。新增补丁前先问「能否在 chamber 自己的包里修」；性能类还须先证明成本是每帧的、且 chamber 侧门控覆盖不到它；逻辑缺陷类（第三类）须写明实测症状、接受的取舍与删除条件。

## 4. contract-mirror 登记（按上游属主分组）

> **Windows Electron 激活（2026-12）**：Windows Electron 腿（electron 入口/边沿/preload、打包/更新/CI）随 design 23 维护；macOS Electron 支持已移除（ADR-0008，macOS 只走 Swift）；Linux Electron 已彻底移除（ADR-0009，Electron 仅支持 Windows；Linux 仅保留非 Electron 共享核心、gateway / CLI 与通用 CI）。升级 pin 时复核 Swift 腿、Windows Electron 腿与共享契约（ipc-events / host-edges / shell-core / wire），Electron 侧需要的通道两侧同步注册。「怎么判」在各自脚本/测试头注；下表只写**契约**镜像点（每行一组上游属主 → chamber mirror 点；门与包测试入口单源 = `scripts/gates/registry/gate-surfaces.json` 与各包 `package.json`）：

- dsh-api-remotes（client）→ typert remote 装配（35；+2 自挂载 = 生成物 37）与 message-feedback / session-reference / subagent 等 wire 面；dsh-api-session-controller → api-gateway fork 的 journal-stream 帧（无游标 notification，形状在 `packages/dsh-api-gateway/src/stream-protocol.ts`；形状 = C1，行为 = 升级时人工重放一次）；client/connection（recovery）→ recovery-config 共享 schema（`DEFAULT_MIN_RESTART_INTERVAL_MS` == schema 默认 `backoffMaxMs`）；dsh-api-session-controller（会话事实语义；人工登记，无 C 编号门）：运行位活性守卫押在四条上游语义上（design 14 §D4）：① sessions.refresh() → refreshList() 单飞并把权威 summary 的 running 回灌已物化会话（handleRunning）；② api-session/status 是 mode:emit 转发事件（无重传/无 ack）；③ session.list 拉取失败（result.ok===false，含 carrier 失败折叠成结果失败）时 refreshList() 照常 resolve、只把 listState 置 error，非 remote 异常仍 reject——故 probe 必须用独立权威读取判定（不依赖 refresh 成败）；④ ClientSessions.handleSessionStatus(sessionId, running) 是具体类公开方法（ISessions 契约只暴露 refresh()），一次调用同时写 list summaries、物化 Session 的 running 与 catalog activity——tier-3 写回押在它上面（只写 false、写后自校验、无 TTL；方法缺失即 WARN 一次并降级）。vendor 源锁步 = vendor-session-fact-contract.test.ts 的 6 断言（vendor 树未物化默认失败）；对话流健康臂另押三条事实（retain() 呈现即重入 Session.open()、Session.open() 在 open/在途 promise 短路、failEventStream() 锁 openState=error 并清空 promise），由 vendor-heal-contract.test.ts 钉住。
- dsh-api-session-controller（goal 投影 + activation；registry `mirror.dsh-api-session-controller-goal`）：① 只读 session/list 行带 projections.values.goal（嵌套 {goal:{id,revision,phase},updatedAt}，只取白名单、不激活 agent）；② $events 转发 goal/activation-changed（emit 形 {sessionId, goal?:{id,revision,activation}}，无重放）；③ activation 只进程内、$events ready 代际清空、绝不落盘；dsh-client-hmr（`pluginEvents` 宿主半；registry `mirror.dsh-client-hmr-plugin-events`）：chamber 在 `packages/renderer/src/hmr-events.ts` 按实例 `$mount` 生成物 `@deepseek-ai/dsh-client-hmr/remote` 并自持 `pluginEvents/follow` $stream（baseline 全量 + graph/rebuilt 增量，帧翻译回 live-graph 既有 JSON 文本）；官方客户端半身不加载（页面级 modules.entries 与 N-ctx 冲突）。旧 `/plugins/events` 宿主路由与页面通道 `pluginGraph` 族已退役。
- dsh-runtime（激活探针域）→ HOST_DOMAIN_PROBE_NAMES ↔ gateway HOST_PACKAGE_PROBE_DOMAINS（C7）；interaction/commands → 激活探针载荷键名 == 上游 execute(agent, line, submittedAttachments, signal) 的参数名（历代皆 submittedAttachments）；dsh-host-webserver（index-inject）→ boot 注入面（`__DSH_BOOT__` 等）；上游本代起 `__DSH_CONNECTION_RECOVERY__` 页面全局退役，recovery 时序走 connection 的 SyncedConfig 第二参（fork C1 的签名/读面由 client-apply.test.ts 钉住）；dsh-host-open-in-app + dsh-client-ui-open-in-app（官方两份）→ chamber fork（design 20 §2.2/§6）：宿主半 `packages/dsh-chamber-seed-open-in/`（构建内联上游 catalog、resolver、icons；{shared,index}.ts patched），客户端半 `packages/dsh-chamber-client-ui-open-in/` 自有 wire 镜像；官方 client 行加载其文件级席位（右栏文档动作 + deliverables 文件动作），官方 host 行由控制面 --patch overlay 显式 disabled: true（OFFICIAL_OPEN_IN_DISABLE）；两代客户端半都注册 session-open-with 子菜单、header 席位都在且文件菜单读 cachedApplications；open/reveal Remote 从 remote.session.openWorkspacePath 族迁到 remote.desktopFiles.open/applications/canOpen，N-ctx 下 header 探针/图标仍 document-relative（inert 属未证实推断）→ registry seed.* 条目（C1/C3/C5 版本锚豁免）。
- dsh-client-ui-primitives（HoverCard/pointer-grace；vendor seam）→ 侧栏行卡片自持移植（RowHoverCard.tsx + client-core hover-intent.ts；页面级单卡、blur/hidden 关闭、两轴定位、copyEpoch），C15 硬失败门 + 真机核对 W-4b；overlayTopMargin 逐行镜像（max(min, (fullscreen ? 0 : 顶部净空) + 20)；darwin 48px / windows caption 40px ⇒ mac 68 / win 60 / 全屏 20）；@deepseek-ai/dsh-client-locale + dsh-client-ui-settings（页面语言归属，design 06 §4.6）→ `packages/renderer/src/locale-ownership.ts` 只依赖四条 vendor 事实（locale 服务名与 slots.installLocale；LOCALE_SETTINGS_NAMESPACE 与 ctx.configForms.get(locale) 形状；locale.subscribe(sync) 先于立即 sync()；每 namespace 的 status: persistence===host ? loading : unavailable 与 derive → ready/unavailable），无自动化锁步、pin 升级时人工复审。

## 4.5 桌面 seat 覆盖审计（`apps/desktop/src`）

> **Windows Electron 激活（2026-12）**：本审计表的 Electron 侧行随 Windows Electron 腿恢复为现行；现行升级复核面 = Swift 腿 + Windows Electron 腿 + 共享契约。

> I-8 的人工覆盖台账（**mirror 行与 registry 条目双向同源**——`verify-registry.mjs` ⑤E 做双向覆盖检查与 chamber 对照点路径存在性检查，非 C 编号门；different-adopted / not-applicable 行以本表为准）：审计对象 = 当前 pin 的 vendor 子模块 `apps/desktop/src`（以 pin 树为准），逐文件裁决中**有 chamber 对照结论者逐行入表**；not-applicable 汇总面 = 本节的 R9 汇总行，`login-shell-environment.ts` 见 §4.6 的手工移植行（`apps/desktop/src/login-shell-environment.ts` → `packages/control-plane/src/login-shell-env.ts`），`apps/desktop-host/src` 的宿主侧文件按 §4.6「desktop-host 宿主侧文件」表登记。registry 落点 = 四条 mirror 条目：`mirror.dsh-desktop-carrier-seats`（data-platform/dshDesktop 载体/`__DSH_HOST_PATHS__`/浏览器 guest 载体/Windows caption preload）、`mirror.dsh-desktop-shortcuts-seat`（DOM 键桥与 chamber-settings 持久化的快捷键适配器）、`mirror.dsh-desktop-native-chrome-seats`（locale/tray/single-instance/quit-confirmation/startup-error）、`mirror.dsh-desktop-update-chain`（更新链：coordinator/schedule/journal/presentation，传输/弹窗面为收窄后的形态）；`upstream`/`ours` 字段受 schema 约束、必须是 pin 树内存在的单一路径（故四条仍写 `apps/desktop/src`，逐文件覆盖清单写在各条目 evidence 与本表行内；出货腿的 Swift/Windows Electron 落点写在 evidence）；Swift 腿窗口量不单列条目，由 design 25 §5.6 逐值重锚（T-04 记明上游无 Sparkle、Swift 更新链自建；mobile anchors 门已随 mobile 包退役）。
> **官方 `ui-sidebar-browser` 客户端行**：pin 住的 `packages/bundle/web-app/cordis.patch.yml` 以 `disabled: !!js "ctx.get('profileContext')?.name !== 'desktop'"` 停用该行；本仓托管宿主恒以 `--profile web` 启动（`packages/control-plane/src/spawn-dsh.ts`），故官方 ui-sidebar-browser 客户端行在 pin 的 web profile 不加载，页面浏览器行 = 本仓 deferred row（`packages/renderer/src/chamber-covered.ts`）；`browser-guests.ts` / `preload-browser.ts` 的 mirror 分类只表达载体语义对齐（design 28 / ADR-0004，唯一 delta = SSH 反代），不依赖官方客户端行加载。升级时按 §7 第 6 步逐条照面：`mirror` 行必须仍有对应 chamber 席位与门；`different-adopted` 行必须仍是显式取舍；`not-applicable` 行一旦被采用（chamber 开始渲染/依赖该上游产品面）即转 mirror 条目。

| 上游文件 | 分类 | chamber 对照点 | 一句理由 |
|---|---|---|---|
| `backend-controller.ts` | different-adopted | `packages/control-plane/src/local-connection.ts`、`packages/desktop/host-assembly.ts` | 本地 dsh 后端的启动/就绪/失败状态机归控制面持有，desktop 只消费 PlaneHandle，不再由 Electron 主进程自持 backend。 |
| `browser-guests.ts` | mirror | `macos/Sources/DSHChamber/{BrowserGuestRegistry.swift,BrowserGuestPolicy.swift}`、`macos/Sources/DSHChamber/Resources/bridge-shim.js`、`packages/desktop/electron/{browser-guests.ts,browser-guest-policy.ts}`、`packages/desktop/electron/preload.cts` | 上游为 sidebar-browser 的 webview 租客做分区/租约/权限/导航门；macOS Swift = 每 tab 一个 WKWebView，Windows Electron = 每 tab 一个子 WebContentsView（非持久分区），同一载体语义（design 28 / ADR-0004），唯一 delta = SSH 反代别名。 |
| `client-metadata.ts` | different-adopted | `packages/renderer/scripts/dsh-client-version.mjs`、`packages/renderer/vite.config.mjs`、`packages/renderer/scripts/dsh-client-version.test.mjs` | 客户端身份注入面：上游在构建期把版本内联进 `DSH_CLIENT_VERSION`、缺值即抛错（账号 RPC 的 clientMetadata 依赖它）；本仓不搬 Electron main helper，用同一键的构建期 define 注入，值从已提交的运行时锁文件 `packages/desktop/vendor/dsh/pnpm-lock.yaml` 解析（`bundle:dsh` 生成的 `package.json` 被 `.gitignore` 忽略，不作来源；不写版本字面量），clientMetadata 形状不变。 |
| `command-installation.ts` | not-applicable | 无（INTENT 非目标；见 design 25 §1.2 非目标与 §9.2） | 上游 Manage dsh Command 的 PATH 注册/回滚实现（纯 Node，无 Electron）；本仓不提供该产品面（桌面壳只做连接管理器，用户自行安装 dsh）——INTENT，登记见 design 25 §9.2。 |
| `command-management.ts` | not-applicable | 无（同 `command-installation.ts` 的 INTENT） | 上游命令管理对/安装位置校验面；同属 Manage dsh Command 产品面，不采用。 |
| `command-manager-entry.ts` | not-applicable | 无（同 `command-installation.ts` 的 INTENT） | 上游命令管理 worker 入口（提权前固定 macOS 变更目标）；同属该产品面，不采用。 |
| `core-package-set.ts` | different-adopted | `packages/dsh-runtime/src/registry-integrity.ts`、`packages/dsh-runtime/src/anchor-version.ts`、`packages/desktop/vendor/dsh/pnpm-lock.yaml` | chamber 的运行树完整性由 registry 版本 + 已提交 lockfile 锚管理（design 18），不下载/校验上游 desktop-packages.json 的 tgz 包集与 sha512。 |
| `crash-report.ts` | different-adopted | `macos/Sources/DSHChamber/RecoveryReports.swift`、`macos/Sources/DSHChamber/CrashDiagnostics.swift`、`packages/desktop/crash-report.ts`、`packages/desktop/fatal-report.ts`、`packages/desktop/electron/recovery.ts`、`packages/desktop/electron/main.ts` | Swift 记录原生信号并在正常执行上下文发布有来源/阶段的报告，保留 10 份，由恢复框和帮助菜单在 Finder 定位；Windows Electron 接入同形 `crash-*.log`（每次 fatal 一枚、0600、保留 10 份）并保留既有 `fatal-report.log`，恢复框以本次报告路径回执、Help 定位最新报告/打开日志目录（Help 无禁用插件入口）；两侧报告采用受控字段与本地日志指引；恢复证据/插件操作历史未在 Electron 实现（crash 报告 `operationHistoryPlanned=false`，F16）。 |
| `device-info.ts` | different-adopted | `packages/desktop/shell-ipc-settings.ts`、`macos/Sources/DSHChamber/Resources/bridge-shim.js` | 上游 readDeviceInfo 的 platform/os/app_arch/cpu/memory_gib 同形实现由 sidecar 产出、carrier 按需读 info.deviceInfo；等价物已存在，故从「不适用汇总面」移入表内。 |
| `directory-picker.ts` | not-applicable | `packages/renderer/src/chamber-covered.ts` 有意跳过名单（directory-picker-native） | 上游为 native 目录选择行提供窗口级对话框 IPC；chamber 把该行列为「covered 但不加载」，picker 交互钉在 browse。 |
| `duration-env.ts` | different-adopted | `packages/desktop/update-schedule.ts` | 上游把时长 env 解析抽成纯 helper（非法值抛错）；本仓 update-schedule 用同语义读取，非法值回退默认并 loud（有意差异，见该行）。 |
| `fatal-recovery.ts` | different-adopted | `macos/Sources/DSHChamber/RecoveryDialog.swift`、`macos/Sources/DSHChamber/AppDelegate.swift`、`macos/Sources/DSHChamber/RecoveryReports.swift`、`packages/desktop/startup-error.ts`、`packages/desktop/local-profile-recovery.ts`、`packages/desktop/electron/main.ts`、`packages/desktop/electron/recovery.ts`、`packages/desktop/electron/recovery-task-protection.ts` | 比对首个故障、安全默认与按键语义、端口占用选项和有界报告等待；Swift 复用常规退出任务保护，提供安全模式、恢复框动作集与本地 Web profile 离线备份/恢复。Windows Electron 恢复框对齐动作集（退出/重启/备份并禁用第三方插件后重启/获取诊断报告/安全模式重启），但默认项与 Esc 落安全项（Swift RecoveryDialog Return=普通重启、Esc=退出）为 intentional-diff（S-43 仅指退出确认框 Esc，不适用于恢复框）。全部恢复动作由 `recovery-task-protection.ts` 纯编排：`inspect('quit', true)`（含定时提醒）→ 有任务/禁用插件/updatePending 确认（默认安全项=取消/稍后）→ `prepare(token)`；非退出恢复动作在 updateDownloadReady/安装授权/退出确认在途时拒绝并回恢复框显示 `recoveryWaitForUpdate`；取消/失败回恢复框不硬退；恢复退出清理链+释放 host-root 租约（state-root 由 controlPlane.stop）再 exit；恢复框不可用 fail-closed 走清理链+释放租约+exit；`before-quit`/`authorizeUpdateInstall` 在 await 后复查 `quitConfirmed`/`systemSessionEnding`，authorizeInstall 与恢复动作互斥；隐藏到托盘时对话框不用隐藏窗口作 parent；禁用插件走共享 `local-profile-recovery.ts` 的 `flavor: 'desktop'` 路径（win32 只做目录/符号链接检查 + 启动期 ACL），普通重启显式写 `DSH_CHAMBER_SAFE_MODE=0`、安全模式写 1；Help 只定位报告/打开日志目录、无禁用插件入口，插件离线恢复失败/取消回恢复框后不能原地 resume in-process 服务；恢复证据/宿主结构化诊断/插件操作历史未实现（F16）。 |
| `file-actions.ts` | different-adopted | `macos/Sources/DSHChamber/ArtifactDownload.swift`、`macos/Sources/DSHChamber/Resources/bridge-shim.js`、`packages/desktop/file-actions.ts`、`packages/desktop/file-transfer-channels.ts`、`packages/desktop/electron/main.ts`、`packages/desktop/electron/preload.cts` | 比对原始字节、同名处理、取消和保存回执。Swift 通过 WebKit 与 AppKit 交付，跨域原图保留浏览器 CORS；Windows Electron 镜像上游 `dshDesktop.fileActions`（`save` / `readClipboardImage` + chamber 兼容 `reveal`，`#dsh-download=` 先在 will-download 匹配挂起保存请求，主页面普通 http(s)/blob 下载放行，browser guest 仍拒绝；reveal 只允许本文件保存回执中的绝对且仍存在路径）。 |
| `file-drag-files.ts` | different-adopted | `macos/Sources/DSHChamber/ArtifactTransfer.swift`、`packages/desktop/file-drag-files.ts`、`packages/desktop/electron/main.ts` | 比对临时文件预算（64 MiB）、取消清理与接收读取宽限期（60s）。Swift 外拖使用暂存副本；Windows Electron 镜像上游临时文件预算/清理，退出统一 settle 并释放临时目录。 |
| `file-drag.ts` | different-adopted | `macos/Sources/DSHChamber/ArtifactTransfer.swift`、`packages/desktop/file-drag.ts`、`packages/desktop/file-transfer-channels.ts`、`packages/desktop/electron/main.ts`、`packages/desktop/electron/preload.cts` | 比对 prepare/cancel/start/release 的顺序与清理。Swift 使用 AppKit 原生复制手势；Windows Electron 经 `dshDesktop.fileDrag` 与 main handlers 镜像同一顺序（bytes 暂存、app icon、startDrag、release/退出清理），resource 请求回退 renderer 字节复制；命名清洗使用本地内联 MIME 子集表（不依赖 `mime` 包），与上游 `mime` 全量映射存在已知子集差异（design 23 §8 F18）。 |
| `host-process.ts` | different-adopted | `packages/control-plane/src/spawn-dsh.ts`、`packages/control-plane/src/reaper.ts`、`packages/desktop/local-task-protection.ts` | 复核关闭回执、退出码和信号升级时限，以及 `main.ts` 在安装失败后的恢复条件。Chamber 还要求整个进程组退出。 |
| `host-protocol.ts` | different-adopted | `packages/desktop/sidecar-entry.ts`（B 桥 NDJSON）、`packages/desktop/sidecar-exit-codes.ts` | chamber 的双 flavor 宿主协议是自持 B 桥与退出码分级，没有上游 Desktop host protocol v4 这一 Electron↔host 版本面。 |
| `ipc.ts` | mirror | `packages/desktop/ipc-events.ts`、`packages/desktop/shortcuts-bridge.ts`（DESKTOP_SHORTCUTS_CHANNELS 六个字面量与上游同名）、`packages/desktop/electron/preload.cts`、`packages/desktop/electron/windows-ui-channels.ts`、`packages/desktop/file-transfer-channels.ts`、`packages/desktop/test/ipc/desktop-carrier-surface.test.ts` | 通道表与 DesktopUpdatePresentation/失败分类形状镜像上游；native-theme 通道改用 chamber 前缀 `dsh-chamber:native-theme-set`（upstream-seats 钉住）；Windows caption UI（windowsAppearance/windowsMenu/localeChanged）与 fileActions/fileDrag/reveal 内部通道采用 `dsh-desktop:*` 同形字面量，preload 内副本与 main 单源由锁步测试钉住；Swift 载体不实现 `updates.channels`（官方设置壳以 `protocolVersion === 1` 门读 ⇒ 渠道行优雅缺席，见 registry `mirror.dsh-desktop-carrier-seats` evidence）。 |
| `keybindings.ts` | mirror | `macos/Sources/DSHChamber/Resources/bridge-shim.js`（内嵌上游 `dsh-client-shortcuts/protocol` 的解析和编辑函数）、`packages/desktop/chamber-settings.ts`（`shortcutsDocument` 原始 JSON 文本字段）、`packages/desktop/shortcuts-bridge.ts`（Windows Electron 腿现行；macOS Electron 已移除） | Swift 桥按 revision 串行处理编辑，经 chamber-settings 的 `shortcutsDocument` 保存原文并在重启时恢复（差异 S-54 已登记）。 |
| `keyboard.ts` | mirror | `macos/Sources/DSHChamber/Resources/bridge-shim.js`、`macos/Sources/DSHChamber/KeyboardBridge.swift`、`packages/desktop/shortcuts-bridge.ts`（Windows Electron 腿现行；macOS Electron 已移除） | Swift 接入页面关闭、右栏 guest 按键和录制期菜单抑制。普通子 frame 的原生来源标记与刷新差异见 [原生壳设计](../../design/desktop/25-macos-swift-native-shell.md#92-未对齐上游桌面能力面登记)。 |
| `locale-cache.ts` | different-adopted | `macos/Sources/DSHChamber/NativeText.swift`、`macos/Sources/DSHChamber/AppDelegate.swift`、`packages/desktop/locale-cache.ts`、`packages/desktop/electron/main.ts` | 官方 locale 缓存 + AppleLanguages 面在壳侧复刻：macOS Swift 以「页面事实 → 原生文案/菜单重建 + AppleLanguages 所有权」实现（方向相反，保留 zh/en 与运行期 override）；Windows Electron 在 `<userData>/desktop/locale-cache` 存 canonical `zh-CN`/`en`（0600），启动优先读取、`localeChanged` 写缓存，缺失/非法/不可读回落系统 `app.getLocale()`，恢复框/托盘/启动失败/About 统一 `currentShellCopy`。 |
| `locale.ts` | mirror | `macos/Sources/DSHChamber/NativeText.swift`、`macos/Sources/DSHChamber/AppDelegate.swift`、`packages/desktop/shell-locale.ts`（Windows Electron 腿现行；macOS Electron 已移除） | 原生 chrome 语言归属席位镜像（typed 字典 + 语言判定方向）；范围收窄到 zh/en 且由页面事实驱动原生菜单/托盘重建（上游 8 语言 typed 字典不镜像）。 |
| `main.ts` | different-adopted | `packages/desktop/electron/main.ts`（单帧加载控制面 origin）、`packages/desktop/shell-core.ts`、`packages/desktop/electron/windows-ui-channels.ts`、`packages/desktop/electron/windows-permissions.ts`、`packages/desktop/electron/session-todo-menu.ts`、`packages/desktop/electron/recovery.ts`、`packages/desktop/electron/recovery-task-protection.ts`、`packages/desktop/electron/shared-texture/host-connection.ts`、`macos/Sources/DSHChamber/*` | 上游是单进程桌面宿主（web document + account + overlay + app menu）；chamber 是连接管理器单帧 + 双 flavor core。Windows Electron 已吸收上游 Windows 专属壳面：窗口 1280×820 / 最小 520×600、windowsAppearance 调色板、windowsMenu Application/Edit 菜单（browser guest 聚焦编辑键经 isEditingInput 旁路）、localeChanged、原生 context-menu、启动时 `Menu.setApplicationMenu(null)` 抑制默认 File/Edit/View/Window 应用菜单（无 F12/DevTools 菜单；调试入口只走设置→调试模式）；BrowserWindow show:false + once ready-to-show 首显（显式 webSecurity:true/devTools:true、无 webviewTag）；`[dsh-chamber] startup <stage>: <N>ms` 启动标记（when-ready→host-assembly→control-plane-started→shortcut-protocol→tray-and-deep-link→create-main-window→ready-to-show→did-finish-load）、主窗主 frame 纯音频麦克风权限（null 守卫）、sessionTodo 托盘菜单、任务栏 overlay 角标、更新任务保护与 crash-*.log/恢复框动作；恢复动作任务保护/updatePending 拒绝/取消不硬退/清理链与租约释放见 recovery-task-protection.ts，before-quit/authorize 在 await 后复查 quitConfirmed/systemSessionEnding，authorizeInstall 与恢复动作互斥；显式「重启并安装」仅 inspect('inspect', true) 的 activeTasks（scheduledTasks=false，不含定时提醒），before-quit updatePending 与恢复动作才用 inspect('quit', true)；启动传 startupPluginCapabilities（primaryRuntimeDir/officeSkillsDir；Windows 包随包并校验 primary-runtime 与 office-skills，planner 支持 win32 `python.exe` + `Lib/site-packages` 布局）；host-root 锁冲突按 already-running 限退出/重启/报告；主页面普通下载静默 Downloads + reserveUniqueDownloadPath 去重（显式保存保留 saveAs；取消/超时清理延到 item done 后）；主 frame did-fail-load（忽略 -3）/preload-error 进 60s/3 恢复预算，GPU/Utility 与 renderer-gone clean-exit 不写 crash-*.log；启动 ACL 收紧唯一权威 = host-assembly.applyWindowsStartupAclTightening（main 无二次复核）；updater 首检 15s 不被 focus/resume 绕过（lastCheckCompletedAt===null 直接返回），focus 单源 = updater 的 browser-window-focus（main 无 noteUpdaterFocus）、resume 经宿主 noteActivity('resume')；visibleDialogWindow 统一对话框 parent（隐藏托盘/最小化 parentless）；fileDragPrepare 取消释放句柄；shared-texture host-connection.ts 的 sharedTexture / host launcher / --frame-receiver-path / channel attach 仅 Windows（Linux Electron 已移除，ADR-0009）；macOS 窗口 chrome 由 Swift 壳实现（macOS Electron 已移除）。有意差异：Menu.setApplicationMenu(null) 抑制默认应用菜单、无 File→Close Page/F12 与 DevTools 菜单（intentional-diff），首帧隐藏门已对齐（show:false + ready-to-show），/health 预探失败页与 shell.log 仍缺（G-07 残余）；Help 无禁用插件入口；恢复框默认/Esc 落安全项与 Swift RecoveryDialog（Return=重启/Esc=退出）不同（intentional-diff；S-43 仅指退出确认框 Esc）。Windows Electron 扫尾：`renderer-failure-context.ts` 记录主 frame `did-fail-load` / `preload-error` 有界摘要（字段 ≤400、合计 ≤1200，控制字符清洗），预算耗尽附恢复框与 `crash-*.log` detail，成功 `did-finish-load` 清空；主页面普通下载与显式保存前 `ensureDownloadsDirectory` 创建 Downloads（失败日志 + `preventDefault`/取消）；`locale-cache.ts` 启动语言缓存/`currentShellCopy`；`readClipboardImage` hostname 去尾点/小写后拒绝同端口 loopback 绕过；`DragFiles` 活动+待处理+借出句柄 ≤64；退出清理超时/fatalMainError/`process.on('exit')` 与恢复腿释放 host-root 租约；`local-task-protection.cancel` 清理 inspection token；`win-acl` 启动目标含 `<userData>/logs`；`fatal-report.log` 目录 0700/文件 0600/no-follow 有界追加；帧探针 1s interval 仅在可见/聚焦/已加载持有，hide/minimize/blur/load/关闭停并 reset；MIME 表按 upstream `mime@4` 补齐常见图像/Office/PDF/文本/音视频（本地子集 F18）；启动 marks `create-main-window` 在 `createMainWindow` 返回后、`ready-to-show`/首个 `did-finish-load` 各一次且基线不含静态 import/TS strip（F19/F20 残余）；`verify-electron-artifacts` 改 stdin EOF 关停、`test-windows-pack` 增 compiled artifacts smoke、`verify-windows-pack` 增 asar/pnpm/primary-runtime/office 校验、`build-windows` verify 增 `prepare-office-assets --verify`、`control-plane-freshness` 锁 main 闭包/files glob、`gate-surfaces` 的 `packaging.electron-artifacts` coveredBy 更新。退出/恢复更新待装竞态：新增 `quit-update-race.ts`；before-quit 最终放行前重采样 `updateDownloadReady`/`updateInstallAuthorized || updateTasksPrepared`，late 待装未准备则 reset `confirmingQuit` + `app.quit()` 重入一次完整 `inspect('quit', true)`/确认/prepare，二次仍竞态则 block + `showUpdateTaskRefusal('update-tasks-changed')` 保持/显示窗口，取消/失败复位 once guard；恢复非退出动作 confirm await 后/prepare 前重采样 live pending 并拒绝 `recoveryWaitForUpdate`，恢复退出清理链后再采样决定 app.quit exit 0 或 app.exit(1)；`inspect('quit', updatePending=false)` 失败后用户选 Force 的分支同样走 `finalizeAllowQuit(true)` 重采样（不再直接 `quitConfirmed`/`app.quit()`），系统结束/SIGTERM 的 `superseded`/`resumeSupersededQuit` 既有豁免不变，恢复侧改为 confirm 后、prepare 前并清理后再采样；清理链期间新完成下载与非退出恢复 prepare 后才待装的极窄残余登记 F24。P3：DragFiles 改 `pendingReservations` 计真实活动句柄（并发测试）；主页面下载 reserve 后 `setSavePath` 抛错立即清理预留占位；`reportFatalStartupFailure` 加 `phaseOverride`，初始 `loadURL.catch` 以 startup 记录；ACL-before-logs 残余（装配前 fatal 在 host-assembly ACL 收紧前写 logs；fatal-report 自身 POSIX 0700/0600/no-follow/常规文件，Windows 依赖继承 ACL）登记 F14/F24，main 不 import win-acl 的单一权威契约不变；F22 sessionTodo 无 documentId/文档代际，F23 关键 Electron 行为测试仍以 source 正则为主。`app.whenReady` 后先读 locale cache，再在创建任何窗口前 `Menu.setApplicationMenu(null)`（唯一 app-menu 抑制动作；F13）。深链另有 `dsh-chamber://open` intent（前置已有主窗，官方 `dsh://open` 同义，design 16 §3.1）；上游应用菜单/原生右键菜单语义见 registry `mirror.dsh-desktop-native-chrome-seats` evidence（上游基准限定见 design 25 §4.1）。 |
| `microphone-permissions.ts` | different-adopted | `macos/Sources/DSHChamber/MainWindowController.swift`、`macos/Sources/DSHChamber/ShellMicrophonePermission.swift`、`packages/desktop/electron/windows-permissions.ts`、`packages/desktop/electron/main.ts` | Swift 为当前壳主 frame 的纯音频请求交由 WebKit 与 macOS 授权；Windows Electron 用 `windows-permissions.ts` + session request/check handlers 镜像上游策略：仅主窗口主 frame 且可信控制面 origin 的 audio-only 请求放行，其余权限请求拒绝。见 [原生壳设计](../../design/desktop/25-macos-swift-native-shell.md#512-麦克风语音输入)。 |
| `node-environment.ts` | different-adopted | `packages/control-plane/src/spawn-dsh.ts`（resolveNodeExecutable）、`packages/desktop/host-assembly.ts`（pnpm 子进程 ELECTRON_RUN_AS_NODE 分支） | 同样用 Electron-as-node，但 node 解析由控制面单源（process.execPath + ELECTRON_RUN_AS_NODE + --expose-internals），无上游的 launcher 目录 / DSH_DESKTOP_NODE_EXECUTABLE / PATH 契约。 |
| `operation-history.ts` | different-adopted | `macos/Sources/DSHChamber/RecoveryReports.swift` | 读取 Swift sidecar 维护的本地记录，限制 64 KiB 和 100 条。 |
| `operation-journal.ts` | different-adopted | `packages/desktop/local-recovery-diagnostics.ts` | 本地 IPC 记录经筛选后保留最近 100 条，使用 0600 原子文件。 |
| `operation-report-job.ts` | not-applicable | `macos/Sources/DSHChamber/RecoveryReports.swift` | Swift 报告生成时读取单个有界历史文件。 |
| `operation-report-worker.ts` | not-applicable | `macos/Sources/DSHChamber/RecoveryReports.swift` | 报告内的历史采样限制为单次有界读取。 |
| `operation-report.ts` | different-adopted | `macos/Sources/DSHChamber/RecoveryReports.swift` | Swift 报告包含最近本地插件操作与宿主日志指引。 |
| `owned-directory.ts` | different-adopted | `packages/dsh-runtime/src/dsh-runtime-store.ts`、`packages/dsh-runtime/src/private-fs.ts` | chamber 的受管目录清理/校验在 dsh-runtime（lstat + 符号链接拒绝 + 私有 FS 纪律），没有上游那个专用于 Electron 递归 rm 的 junction-safe 删除助手。 |
| `parent-authentication.ts` | different-adopted | `packages/control-plane/src/browser-auth-cookie.ts`、`packages/control-plane/src/spawn-dsh.ts` | 上游父进程经私有 IPC 交付一次性 secret 铸 `dsh-desktop-session` cookie；本仓以 stdout launch-token 交换出 cookie、仅内存持有并注入反代（凭据不进渲染端语义等价，交付机制不同；未采纳父 IPC 面）。 |
| `paths.ts` | different-adopted | `packages/desktop/host-root-lease.ts`、`macos/Sources/DSHChamber/{SidecarSupervisor.swift,PrivateFS.swift}`（共享目录锁 `<userData>/.dsh-chamber.lock`） | chamber 的路径根 = Electron userData + L2 host-root 租约；Swift 侧共享目录锁（flock）在 Swift 实现；Electron 无 macOS 支持，不再有 Electron 侧 O_EXLOCK；上游 `profiles/desktop` profile 布局不采用。 |
| `preload-app.ts` | mirror | `packages/desktop/electron/preload.cts`（exposeDesktopCarrier：protocolVersion 1 + fileActions/fileDrag/fileActions.reveal 兼容扩展 + updates/keyboard/shortcuts + Windows 的 `textures` = 上游 createSharedTextureClientExport；exposeHostPaths：webUtils.getPathForFile + painted-source 门控）、`packages/desktop/file-actions.ts`、`packages/desktop/file-drag.ts`、`packages/desktop/file-drag-files.ts`、`packages/desktop/file-transfer-channels.ts`、`macos/Sources/DSHChamber/Resources/bridge-shim.js`（dshDesktop + `__DSH_HOST_PATHS__`：HostPathCatalog 拖拽板快照 × 事件批次；`sharedTexture` 走 Swift-only overlay 命名空间）、`packages/renderer/src/host-path-scope.ts`（data-chamber-painted-source）、`packages/desktop/upstream-seats.test.ts`（S-52/S-56） | dshDesktop 载体与 `__DSH_HOST_PATHS__` 宿主路径面的存在、成员、安装时机与值契约双 flavor 锁步（S-56）；成员级三分：fileActions/fileDrag 两 flavor 均提供（Windows Electron 经共享 file-actions/file-drag/file-drag-files + main handlers；Swift 以 artifactTransfer 同形承载；`reveal` 为 chamber 兼容扩展）、`updates.channels` 未实现（官方设置壳以 `protocolVersion === 1` 门读 ⇒ 渠道行优雅缺席）、`updates.open` 语义 = 一次 update.check（P18 残余，见 design 25 §9.2）、browser 换成 `dshChamber.browser` 命名空间（design 28；Windows Electron 同时实现）、Windows Electron 的 `dshDesktop.textures` 走 Electron sharedTexture API 与 win32 addons（design 23；Swift 不提供）、dshOnboarding/dshPlatform/dshDesktopBoot/`__DSH_LOCALE__`/`__DSH_DIRECTORY_PICKER__` 不采用（非目标/已登记）。 |
| `preload-browser.ts` | mirror | `macos/Sources/DSHChamber/{BrowserGuestRegistry.swift,BrowserGuestPolicy.swift}`、`macos/Sources/DSHChamber/Resources/bridge-shim.js`、`packages/desktop/electron/preload.cts`（browserApi + events）、`packages/desktop/electron/browser-guests.ts` | 上游 sidebar-browser preload 的 acquire/release/onOpenRequested 改为 `dshChamber.browser` 命名空间（Swift A 桥 + Electron preload/主进程；design 28 / ADR-0004）；页面浏览器行 = 本仓 deferred row，官方客户端行不在 web profile 加载（见上方复核结论）。 |
| `preload-menu.ts` | mirror | `packages/desktop/electron/preload.cts`（shadow DOM Application/Edit menubar + zh/en 标签 + language/palette 观察 + 当前 zoom 折算坐标）、`packages/desktop/electron/main.ts`（windowsMenu handler：Application/Edit 项、About/Check for Updates/Timed Keep-Awake/Help/Quit、编辑键注入）、`packages/desktop/electron/windows-ui-channels.ts` | Windows caption 菜单的 preload 挂载与主进程原生 popup 双端镜像；Swift 用 AppKit 应用菜单（design 25 §5.13），不套用该 web carrier 菜单。 |
| `preload-platform.ts` | mirror | `packages/desktop/electron/preload.cts`（markDocumentPlatform 逐字）、`packages/desktop/electron/main.ts`（全屏标记推送：进出全屏 + 装载后重放）、`macos/Sources/DSHChamber/ShellWindowFullscreenMark.swift`（fullscreen 原生半边）、`packages/desktop/upstream-seats.test.ts`（S-51/S-53） | `dataset.platform` 与 fullscreen 标记镜像上游；**两 flavor 都写 fullscreen**（Electron `main.ts` 的 pushFullscreenMark / Swift `ShellWindowFullscreenMark`，`dataset.fullscreen = 'true'` / `delete` 逐字同形，design 25 §5.6）。 |
| `preload-theme.ts` | mirror | `packages/desktop/electron/preload.cts`（syncNativeTheme observer，全平台）、`packages/desktop/shell-ipc-settings.ts`（NATIVE_THEME_SET）、`packages/desktop/electron/electron-edges.ts`（nativeTheme.themeSource）、`packages/desktop/electron/main.ts`（nativeTheme updated 同步背景/标题栏）、`packages/desktop/node-edges.ts`（显式 no-op） | `data-ds-theme-source` 观察者与宿主投影镜像上游（全平台）；Windows Electron 经 titleBarOverlay + nativeTheme 驱动，Swift 腿按页面事实跟随，通道保留成员。 |
| `preload-welcome.ts` | not-applicable | 无 | 欢迎页 preload；不采用。 |
| `preload-windows.ts` | mirror | `packages/desktop/electron/preload.cts`（markWindowsTitlebar：`data-windows-titlebar` + `--dsh-windows-titlebar-height`；syncWindowsAppearance：canvas 实测调色板 → windowsAppearance、root.lang → localeChanged、shadow DOM menubar）、`packages/desktop/electron/main.ts`（titleBarStyle hidden + titleBarOverlay、windowsAppearance/color 校验与 localeChanged handler）、`packages/desktop/electron/windows-ui-channels.ts`、`windows-layout.ts` 常数 | Windows caption 席位逐值镜像（高度 40）；windowsAppearance 动态调色板、windowsMenu caption 菜单与 localeChanged 语言刷新接通，preload/main 两份通道字面量与常数相等由锁步测试钉住；macOS = Swift 出货，Windows = Electron 出货。 |
| `project-manager.ts` | different-adopted | `packages/dsh-runtime/src/runtime-installer.ts`、`packages/desktop/local-profile-recovery.ts` | Chamber 通过运行时版本机制管理安装树。离线恢复使用托管 Web profile、该运行时的默认 bundle 列表与文件锁，先备份再恢复本地配置。 |
| `quit-confirmation.ts` | mirror | `macos/Sources/DSHChamber/QuitCoordinator.swift`、`packages/desktop/electron/main.ts`（Windows 腿现行）、`packages/desktop/local-task-protection.ts` | Swift 与 Windows Electron 共用 `local-task-protection` 的 inspect/prepare 任务事实（`inspect('quit', ...)` 含 activeTasks/scheduledTasks/installToken；显式安装 `inspect('inspect', true)` 仅 activeTasks、scheduledTasks=false，不含定时提醒；不再是进程存活推断），并覆盖更新安装前保护与取消静默。 [退出契约](../../design/runtime/14-sleep-background.md#d2-退出确认quitrisk-投影) |
| `release.ts` | different-adopted | `packages/desktop/package.json`（version）、`packages/desktop/vendor/dsh/pnpm-lock.yaml`、`packages/desktop/primary-runtime-lock.json` | chamber 的版本身份单源 = 包版本 + lockfile 锚；不读上游 desktop-runtime.json 的 release 元数据（node/pnpm 版本）。 |
| `runtime-tree.ts` | different-adopted | `packages/dsh-runtime/src/dsh-runtime-store.ts`、`packages/desktop/runtime-tree-check.ts` | 运行树清单/校验在 dsh-runtime + 启动期闭包抽样，不采用上游 desktop-runtime.json 描述符与 shared package inventory。 |
| `settings-file.ts` | different-adopted | `packages/desktop/chamber-settings.ts` | 上游共享 shell 设置文档（`<userData>/desktop/settings.json`：updates.channel + allowTestAuthPopupWindow，字段失败独立分类）；本仓壳配置 = chamber-settings.json（更强持久化/校验），不采用该文档面。 |
| `settings.ts` | different-adopted | `packages/desktop/chamber-settings.ts` | 本仓壳配置 = chamber-settings.json（chamber-settings.ts）；上游当前 pin 有 `<userData>/desktop/settings.json` 文档面（settings-file.ts），本仓不采用（改用 chamber-settings.json，持久化/校验更强）；allowTestAuthPopupWindow 属强制更新面，不适用。 |
| `single-instance.ts` | mirror | `packages/desktop/host-root-lease.ts`（L2 host-root 租约）、`macos/Sources/DSHChamber/SidecarSupervisor.swift`（flock LOCK_EX/LOCK_NB，macOS 出货腿）、`macos/Sources/DSHChamber/AppDelegate.swift`（二次启动恢复与深链转发）、`packages/desktop/electron/main.ts`（Windows Electron `requestSingleInstanceLock` + argv 深链） | 单实例所有权与二次启动聚焦镜像上游；macOS 的锁实现与恢复入口在 Swift 侧，Windows 在 Electron 主进程（macOS Electron 与 Linux Electron 已移除，O_EXLOCK 已移除）。 |
| `startup-error.ts` | mirror | `packages/desktop/startup-error.ts`（desktopErrorState 同形） | 启动失败态的形状/文案投影与上游同名同义。 |
| `tray.ts` | mirror | `macos/Sources/DSHChamber/StatusItemIcon.swift`、`macos/Sources/DSHChamber/AppDelegate.swift`（NSStatusItem 恒建）、`packages/desktop/electron/main.ts`（Windows Electron `maybeCreateTray` / `refreshTrayMenu`：tooltip 产品名 + Show Window / 会话待办快照 / Quit）、`packages/desktop/electron/session-todo-menu.ts` | 托盘位语义镜像（常驻 = 回窗 + 显式退出）；官方 tray 构造点仅 win32、macOS 官方无托盘，本壳 NSStatusItem 是壳独有增量（EXTRA+），Windows Electron 以同一 tooltip/回窗/会话待办菜单补齐；该行钉「回窗/退出/待办快照」位语义而非平台存在性。 |
| `update-attention.ts` | mirror | `macos/Sources/DSHChamber/MainWindowController.swift`（raiseUpdateAttention） | 更新就绪注意力席位镜像（每目标一次、聚焦闩锁）；官方该类只服务强制更新窗，本仓用于普通更新 downloaded 的 Dock 注意力，属壳增量用法。 |
| `update-channel.ts` | different-adopted | `macos/Sources/DSHChamber/AppUpdater.swift`（stable/beta 双 appcast + betaUpdates 偏好） | 上游当前 pin：三渠道 stable/develop/nightly——默认渠道由安装包 manifest 的 `dshDesktopUpdateChannel` 决定（develop 包默认 develop，其余 stable；nightly 需五连击解锁后才可选），另加用户选择的持久面（`userData/desktop/settings.json` 的 `updates.channel`，已保存选择优先）——默认渠道仍是安装包产物属性；本仓无安装包封签默认（beta 构建默认 stable，用户开开关才进 beta，用户裁决 v4），通道 = Sparkle 双 appcast + 用户 betaUpdates 订阅（env 可硬覆盖），属壳增量。 |
| `update-cleanup-log.ts` | different-adopted | `packages/desktop/updater.ts`、`packages/desktop/update-headless.ts` | 上游为「旧更新文件删不掉」的有界诊断日志；本仓无 discard/残留清理面（更新暂存归 Sparkle），失败只进既有更新日志。 |
| `update-configuration.ts` | different-adopted | `packages/desktop/updater.ts`、`macos/Sources/DSHChamber/AppUpdater.swift` | 上游把渠道配置不可读归类为 configuration 失败并挂起更新；本仓渠道由 Sparkle feed + betaUpdates 偏好决定，配置错误经失败行/技术详情呈现（无挂起态）。 |
| `update-coordinator.ts` | mirror | `packages/desktop/updater.ts`（相位机/焦点 nudge/单飞/quitAndInstall 武装）、`packages/desktop/update-headless.ts`（Swift 腿同相位） | 更新编排的相位/注意力/安装语义镜像（§22.3.5）；上游当前 pin 另含渠道切换 generation 门（串行化 + 取消在途检查/下载 + discard 旧 target + 残留清理日志，落点 `updates/electron-updater/{channel,discard}.ts` 与 `update-cleanup-log.ts`）与下载失败细分——本仓 Electron 腿（Windows 现行）渠道切换由封签/electron-updater 通道承担，Swift 由 Sparkle feed 委托 + `resetUpdateCycle` 承担、无 discard 面，传输面有意不同（见 update-http-executor）。 |
| `update-dialog.ts` | different-adopted | `packages/dsh-chamber-client-ui-settings-bridge`（UpdateSection / update-store / update-gate） | chamber 的更新面是 settings 普通状态行，无对话框/遮罩窗口（design 11 §2 无弹窗硬约束）。 |
| `update-error.ts` | different-adopted | `macos/Sources/DSHChamber/UpdateTaskProtection.swift`、`packages/desktop/updater.ts`（Windows Electron 腿现行；macOS Electron 已移除） | Swift 在原生提示中区分任务不可用、任务变更和停止失败。全屏准备仍由设置行入口决定。 [安装前检查](../../design/desktop/25-macos-swift-native-shell.md#update-task-protection) |
| `updates/electron-updater/http-executor.ts` | different-adopted | `packages/desktop/updater.ts`（idle 看门狗 + 忽略迟到事件） | 上游当前 pin 已把该传输实现迁到 `updates/electron-updater/http-executor.ts`（仍是注入 electron-updater 私有传输）；registry 明载：chamber 不替换传输（需注入私有字段，Electron 升级即碎），改用外部 watchdog + 忽略迟到事件。 |
| `update-journal.ts` | mirror | `packages/desktop/update-journal.ts`、`packages/desktop/update-journal.test.ts` | 白名单字段 JSONL 取证日志同名镜像（同 env 开关 DSH_DESKTOP_UPDATE_JOURNAL_DIR、同白名单、失败自禁用）；已核验差异 = 本仓单文件追加、无 action 里程碑（上游 started/workspace-ready/安装确认等动作面未移植）。 |
| `update-overlay.ts` | different-adopted | `packages/desktop/electron/main.ts`（唯一 BrowserWindow）、settings-bridge UpdateSection | 上游用遮罩子窗阻塞父窗输入；chamber 只有一个主窗 + settings 状态行，无遮罩面。 |
| `update-presentation.ts` | mirror | `packages/desktop/electron/preload.cts`（toUpstreamUpdatePresentation 相位映射）、`packages/desktop/updater.ts`（failureKind）、`packages/desktop/upstream-seats.test.ts`（S-52 失败归类） | 对官方设置壳的相位/失败归类呈现契约镜像（downloaded→ready、downloading→download…）；上游当前 pin 的失败归类新增 configuration 与 download-{space,permission,busy} 摘要（`desktopUpdateFailureKind`），本仓呈现相位表无 verifying（及其进度呈现）、失败分类只覆盖本模式可检测的网络类；本仓失败行可展开行内 `<details>`「技术详情」复用已脱敏 `update.error`（空错误不渲染入口、无弹窗；上游 `technicalDetails` 字段未镜像）。 |
| `update-schedule.ts` | mirror | `packages/desktop/update-schedule.ts`、`packages/desktop/update-schedule.test.ts`、`macos/Sources/DSHChamber/AppUpdater.swift`（`nudgeBackgroundCheck`） | 600s 基准 ±20% 抖动、失败退避封顶 1h、同 env 名镜像；有意差异 = 非法 env 回退默认并 loud 警告而非抛错；native 腿节奏归 Sparkle（固定 600s，无抖动/退避），本文件调度只服务无原生腿的 sidecar；Swift 腿回前台/唤醒补充一次后台静默检查（相位门 + `checkInterval` + 60s 合并窗，不改周期/退避）；Windows Electron 的 `updater.ts` 首次检查固定 15s、`lastCheckCompletedAt===null` 时 focus/resume 不绕过首检，focus 唯一源 = updater 的 `app.on('browser-window-focus')`（main 无 `noteUpdaterFocus`），resume 经宿主 `noteActivity('resume')`（design 11 §3、design 23 §6）。 |
| `update-settings.ts` | different-adopted | `packages/desktop/chamber-settings.ts`、`macos/Sources/DSHChamber/AppUpdater.swift` | 上游渠道选择的持久面 = `<userData>/desktop/settings.json` 的 `updates.channel`（保存选择优先、坏配置挂起）；本仓 = chamber-settings 的 `betaUpdates` 开关 + `DSH_CHAMBER_UPDATE_CHANNEL` 硬覆盖（§7）。 |
| `update-window.ts` | different-adopted | `packages/desktop/updater.ts`、`macos/Sources/DSHChamber/AppUpdater.swift`；缺口登记 = design 25 §9.2 | 官方独立 update-dialog 窗口 + 安装前全屏退出准备；本仓是 Sparkle 标准窗 + 设置页状态行（design 11 无弹窗）；设置行/页面「重启并安装」路径已有全屏准备（5s 超时以 `fullscreen-timeout` 拒绝并保持重试），Sparkle 标准窗内二次确认路径仍无该准备（缺口登记 = design 25 §9.2）。 |
| `updates/electron-updater/channel.ts` | different-adopted | `packages/desktop/updater.ts`（Windows Electron 腿）、`macos/Sources/DSHChamber/AppUpdater.swift` | 上游在 electron-updater 的 channel setter 之后追加通道策略（接受预发布、防降级）；本仓 Electron 腿（Windows 现行）走 electron-updater 封签通道（stable/beta feed），macOS Swift 通道 = Sparkle 双 appcast + betaUpdates 偏好。 |
| `updates/electron-updater/discard.ts` | different-adopted | `packages/desktop/updater.ts` | 上游渠道切换时丢弃旧 target/清理在途产物；本仓 Electron 腿（Windows）由封签/electron-updater 通道承担，Swift 由 Sparkle feed 委托 + `resetUpdateCycle` 承担，无 discard 面。 |
| `web-document.ts` | different-adopted | `packages/control-plane/src/static-serving.ts`、`packages/control-plane/src/instance-proxy.ts` | 不用 `dsh-app:` scheme：boot 注入与凭据注入由控制面以同源 HTTP + CSP nonce 完成（static-serving 注入 boot 对象、instance-proxy 注入凭据），不是「不做注入」；插件 bundle 响应（`/plugins/` 前缀）的 `cache-control` 已镜像为 `no-store`（instance-proxy 的 `onUpstreamResponseHeaders` seam，回归 = `packages/control-plane/test/proxy/plugin-bundle-cache.test.ts`）；gateway 形态经共享 `proxy-forward.ts` 原样透传，`cache-control` 策略不在本仓镜像面（owning = design 17）。 |
| `welcome-backend.ts` | not-applicable | 无 | 欢迎后端连接（账号流）；不采用。 |
| `welcome-window.ts` | not-applicable | 无 | 欢迎窗口；不采用。 |
| `windows-layout.ts` | mirror | `packages/desktop/electron/main.ts`（WINDOWS_TITLEBAR_HEIGHT = 40）、`packages/desktop/electron/preload.cts`（同值副本） | caption 高度常数逐值镜像（上游 40），两份副本相等由 upstream-seats 钉住；macOS = Swift 出货，Windows = Electron 出货。 |

> **R9 不采用面汇总**：上游 Electron 桌面产品面中 16 个 not-applicable 文件（账号/欢迎/强制更新/平台视图：account-backend / background-notice / client/WelcomePage.tsx / client/styles.d.ts / client/welcome.tsx / mandatory-update-* / platform-ipc / platform-view / policy-test-auth / preload-mandatory* / preload-platform-account / preload-update-dialog / welcome-api）本仓均不采用；缺口与登录闭环见 design 25 §9.2 与 TODO C§1；Windows Electron 恢复见 ADR-0007/design 23；macOS Electron 已移除（ADR-0008）；Linux Electron 已彻底移除（ADR-0009；Electron 仅支持 Windows）。

### 计数与落点

- 本表 69 行：mirror 21 / different-adopted 39 / not-applicable 9（另 16 行上游 Electron 桌面产品面的 not-applicable 已按 R9 汇总为上方一行；本表 69 + R9 16 + §4.6 的 `login-shell-environment.ts` 1 行 = 上游 `apps/desktop/src` 全 86 文件）；mirror 行 = 四条 `mirror.dsh-desktop-*` 条目 + 各自 relatedGates（mirror 行逐条写进 mirror 条目 evidence；different-adopted 行以本表分类 + 理由为准，registry 仅对 update-chain 等显式外指的行有记录）；测试入口单源 = `scripts/gates/registry/gate-surfaces.json` 与各包 `package.json`，表内不重复列（个别行保留说明者见行内）。

## 4.6 手工移植登记（hand-transplant register）

本节登记**手工移植 / 镜像上游形态**的面：上游锚（当前 pin 的 vendor 树）→ 本仓落点、移植形态、有意分歧 / 我方增量、今日钉法、升 pin 复核触发。人工台账，与 §4.5 同规矩**无 C 编号门**；文件级分类（`[own]` / `[patch-*]` / `[pure]` / `[dropped]`）仍归 §2 / §9 生成块，本表不重复；版本值不进本表。**评审义务**：新增这样的面（或上游新增的占用者 / 键值被本仓接手）时，先补本表一行，并按 §7 第 5 步交用户裁决**采纳 / 跳过 / 替换**——默认处置只有「上报待裁」，不得默认拒绝、也不得静默跟随；升 pin 时按 §7 第 6 步逐行照面复核。**移植形态词**：形态副本（上游组件 / 标记的 markup 逐字复刻）｜逐字副本（源码级复刻）｜行为镜像（语义等价、实现不同）｜声明转移（座席 / 契约声明的所有权转移）。

> 每条「今日钉法」的测试文件清单按 R8 归单源：门与包测试入口 = `scripts/gates/registry/gate-surfaces.json` / 各包 `package.json`；升 pin 时按 §7 第 6 步逐行照面复核。

- `ArchiveSessionRowButton`（`sidebar.workspaces.session.row.action` order 100）→ 侧栏 `ServerSectionRows.tsx` 行悬停动作簇（形态副本；aria 名参数化、归档行翻转为「恢复」、拖拽尾随 click 门、类名 `.actionIcon`）；`ui-primitives` 的 `HoverCard`/`overlayTopMargin` → `RowHoverCard.tsx` + client-core `hover-intent.ts`（形态副本 + 行为镜像，C15 见 §4）；`ui-primitives/client` 的 `AnimatedRows`、`MarqueeText` / `useHoverMarquee`、`useRowDragPreview` → 直接消费公开导出，复核动画预算、菜单保持、指针门控与拖拽预览的调用契约；`Rows.tsx` 会话行座席（`sidebar.session.row.{leading,trailing,hover}`）→ `ServerSectionRows.tsx` + `index.ts` 声明 + `contract/slots.ts`（声明转移 + 行为镜像：只对本实例求值，外来源行不渲染该座席；守卫同上游 `!archived && !blank`；三席声明权本仓代持（vendor 补丁 13），trailing 承载 Forge 行尾图标）；`HeaderLeadingControls.tsx` → `SidebarLeadingControls.tsx`（形态副本 + 声明转移，`shell.leading` 占座）。
- 上游 `PanelIcon.tsx` 和 `panel-pins.ts` → 同名逐字副本。`sidebar.panel.icon`、`sidebar.panel.trailing` 与 More 的根座席由本仓注册，计数随拥有面板渲染，发布给其他来源的轴只携带可见入口元数据。升 pin 时一起核对 `entry-customization` 与 Forge 的占用契约（design 06 §4.7）。
- `SidebarRoot.tsx` 的 darwin 顶部带 + `.topStrip`/`.logoRow` → darwin 分支 + module.css（形态副本 + 几何值镜像；透明三组加 `[data-window-vibrancy]` 门）；`sidebar.panellist` 全局面板轴（`syncPanels` + `PanelRow` + `panels.label`）→ `ServerSectionHeader.tsx` 宽态紧凑入口 + `SidebarRoot.tsx` rail + client-core `panel-axis.ts`（行为镜像 + 位置有意偏差：宽态不再有上游 `nav[aria-label=panels.label]` 分组壳；宽态 20px `.actionIcon` 静息隐藏、rail 行 36px；上游点击埋点 `sidebar_menu_click` 未复制）；`SessionArchiveConfirmDialog`（`shell.overlay`）→ `SessionArchiveConfirmDialog.tsx` + `session-archive-confirm.ts`（形态副本 + 文案转录：Modal 与入口归本仓、generic 活动行阶梯、框内 `role=alert` 失败行、单层 Modal）；官方应用内 Modal chrome（删除工作区）→ `sidebar-root-dialogs.tsx`（行为镜像 + 文案转录：焦点入框/归还 opener、四开启点单层闸门、来源消失撤武装）。
- `PinSession.tsx` 两入口 + `PinnedIndicator` → 侧栏行菜单首项 + 悬停置顶钮 + 静息标记 + client-core 置顶集投影/unary 出口（形态副本，不注册官方座席；置顶渲染分区 `pin-partition.ts`：来源内保存置顶块拖拽顺序，unpin 回原账号位置；失败走行级 `rowErrors`；`pinSetKnown !== true` 时标记不出现）；`WorkspaceBrowser.tsx` 的 `ViewOptionsMenu` → `ServerSectionHeader.tsx` 视图选项菜单（形态副本；per-source 轴、密度 compact、`archiveSetKnown !== true` 时筛选轴禁用；排序偏差 B1）；`SectionMembers` 置顶分区 + `pin-order.ts` → client-core `pin-partition.ts`（行为镜像（选项1：不写账号）；manual 块内取宿主 `pinnedSessionIds`、updated 保持 account 序）；`owningParentFolder`/`groupByWorkspace` 前缀嵌套 → client-core `workspace-tree.ts` + `ServerSection.tsx`（行为镜像：家族优先（上游纯前缀，design 08 §3.3）、synthetic/未分组不嵌套、只缩进不改序）；`SessionMemberIds`/`deriveFlat` → client-core `flat-account.ts` + 平铺渲染（每来源一个平铺账号：manual=flatOrder[sourceId]、updated=NUL 哨兵，拖拽只写本地；成员集与 workspace 折叠无关）；归档行 unarchive 半支 → 归档行形态与恢复翻转（形态副本；搜索命中行用单一 button + 行后文本动作）。
- `RowActionToast` 归档通知（`archivedNotOpenable` + 批量归档四态，其中 unknown 为本仓增补）→ 来源内普通警示 + `sidebar-root-notices.ts`（形态副本/部分移植：落触发来源 section 内、折叠门内、per-shell 瞬态、无动作、3s；复制反馈另承载 `toast.sessionIdCopied`/`CopyFailed`；上游 `workspace/archive-notice`/`archive-followup-*` 与 `workspace/sessions-archived` 客户端事件不采纳，偏差见 design 06 §3.4/B11）；`ui-workspace/session-actions/context-menus.tsx` 的 `SessionIdInjected` → 行菜单项 + `writeClipboard` + locales（行为镜像；`SourceNoticeKind` 七态）；`WorkspaceBrowser.tsx` 注意力水位 → `ServerSection.tsx` + client-core `session-row-window.ts`（行为镜像；注意力行抬前缀窗口、自动上限 50、每工作区单调 floor）；`ui-workspace`/`ui-sidebar` 的 `locales.ts` 键值 → 侧栏 `locales.ts`（形态副本，词典值逐字；键为本仓并集）；宿主 runtime service 的 fork 标题递增 → client-core `fork-titles.ts` 的 `increasedForkTitle(title, taken)`（递增逐字副本 + 两参 skip-taken；taken 由 `session-mutations.ts` 按来源汇合、含在飞预留——本仓增量）；brand 按钮（上游无 Tooltip 包裹）→ `SidebarRoot.tsx` brand 洞直接渲染 button（有意去掉包裹层，aria 保留）；`apps/desktop/src/login-shell-environment.ts` → `packages/control-plane/src/login-shell-env.ts` + `hostEnv`（行为镜像：显式 failures 进启动日志、进程级一次读取 memo、PROBE_ENVIRONMENT 键集与 `DSH_*`/`ELECTRON_*` 保护、候选链 `-ilc`/`env -0`/超时杀进程组、gateway 不调用）；`ui-sidebar-files` 的 `sidebar.right.tab.files.actions` 声明 + 官方 `ui-open-in-app` 占座 → `dsh-chamber-client-ui-open-in` 同槽占座（声明镜像 + 同槽占座，per-source 目录/记忆与远端门照旧）。
### desktop-host 宿主侧文件（非 `apps/desktop/src`）

上游 `apps/desktop-host/src` 持有官方桌面的宿主适配。Swift 直接复用退出检查和安装准入，其他宿主适配按下表对照。

| 上游文件（`apps/desktop-host/src/`） | 分类 | chamber 对照点 | 一句理由 |
|---|---|---|---|
| `authentication.ts` | different-adopted | `packages/control-plane/src/browser-auth-cookie.ts`、`packages/control-plane/src/spawn-dsh.ts` | 上游父进程经私有 IPC 交付一次性 secret 铸 `dsh-desktop-session` cookie；本仓以 stdout launch-token 交换 + 仅内存 cookie 承载同一「凭据不进渲染端」语义（交付机制不同，未采纳父 IPC 面）。 |
| `cli.ts` | not-applicable | `packages/cli`、`packages/control-plane/src/spawn-dsh.ts` | Desktop profile 的 CLI/引导入口；本仓 CLI 薄壳与宿主生命周期归 `packages/cli` + 控制面，不采用 Desktop profile 入口。 |
| `fatal-diagnostic.ts` | different-adopted | `packages/desktop/local-host-launcher.ts`、`packages/dsh-chamber-wire/src/local-host-diagnostic.ts` | Swift 管理的本地 Web 宿主调用 dsh 公开的 `runProfile`。复核异常链、插件组成与服务观察的投影和 IPC 预算。 |
| `file-drag.ts` | not-applicable | `macos/Sources/DSHChamber/ArtifactTransfer.swift` | Swift 通过来源授权内容暂存原文件。上游宿主借用本机路径的优化依赖独立的资源解析载体。 |
| `index.ts` | different-adopted | `packages/desktop/local-host-launcher.ts`、`packages/dsh-chamber-seed-client-graph/src/local-task-protection.ts` | 对照 `apps/cli/src/profile-boot.ts` 和 `process-shutdown.ts`，复核 Web profile 关闭控制器、清理失败时的退出码和回执发送顺序。 |
| `operation-diagnostics.ts` | different-adopted | `packages/dsh-chamber-seed-client-graph/src/local-plugin-observer.ts`、`packages/desktop/local-recovery-diagnostics.ts` | 核对私有 IPC 的宿主代次、传输丢失计数、操作时间及结算白名单。 |
| `platform-session.ts` | not-applicable | 无（账号/平台会话面 INTENT；见 TODO C§1） | 上游 host 内账号会话订阅；本仓无平台账户面（非目标）。 |
| `quit-inspection.ts` | mirror | `packages/dsh-chamber-seed-client-graph/src/upstream-task-inspection.mjs` | 直接打包上游函数，由本地宿主返回活动任务与定时提醒。 |
| `update-tasks.ts` | mirror | `packages/dsh-chamber-seed-client-graph/src/upstream-task-inspection.mjs` | 直接打包上游函数，确认后锁定本地宿主 API 准入并复查。 |
| `windows-cli-signals.ts` | not-applicable | 无（Windows Electron 腿不采用上游 CLI 信号面） | koffi 原生 + Windows CLI 信号；chamber Windows Electron 不采用该上游 CLI 产品面（design 23）。 |

注：上表为人工台账（无 C 编号门）；升 pin 时按 §7 第 6 步逐行照面。Office 面已随上游本代 pin 迁入 web-app bundle（desktop-host 不再有 office 文件）；本仓 Office 启动行/资产由 `packages/control-plane/src/startup-plugin-rows.ts` 与 payload `office-skills` 承担（design 18 §4.2、design 25 §3.2）；`DSH_PRIMARY_RUNTIME`：上游 `desktop-host/src/index.ts` 注入，**本仓不注入**（同一能力由 `startup-plugin-rows.ts` 的行装配承担，design 18 §4.2），见 `index.ts` 行。Windows Electron 恢复裁决见 ADR-0007/design 23；归档/复活：`docs/progress/electron-frozen.md` §4/§6。

## 5. 再生物登记

|再生物|源|提交纪律|
|---|---|---|
|renderer typert工件（gen-typert-remotes输出）|vendor typert/remote源码|**构建期生成、`.gitignore` 忽略，不提交**（`renderer/src/generated/`；升级后由 `build:renderer` 重生成）|
|host dist ×4（`dist/index.js`，含seed-open-in）+ `dsh-runtime/dist/index.js`|chamber host包src / dsh-runtime src|**构建期生成、`.gitignore` 忽略，不提交**（clean checkout 由 `pnpm run build:artifacts` 自举；C8 逐组重建-比对硬失败盯陈旧）；两个build脚本都带 `absWorkingDir`，产物与调用者CWD无关|
|boot manifest / perf-sizes|build:renderer|构建产物diff随批审查|
|schemastery桩loader（connection/web测试）|vendor source-only现实|新增vendor运行时导入面时同步补桩|

## 6. 保鲜自动化

- **Forge 托管宿主适配**。C12 和启动钩子共用 app-boot 的插入位置判据，核对上游源码及已物化的运行时产物。控制面测试用上游实际声明的两份组合包 patch 验证合并，已物化运行时另执行编译后的 profile loader。[Forge 接入设计](../../design/plugins/08-git-worktree-plugin.md#72-p5bforge-审阅与-node)
- **依赖补丁 provenance**：`registry.json` 的 `patches[]` 每条必须带 `origin`（`upstream-mirror` / `chamber`）；`upstream-mirror` 条目必须能从 vendor pin 读到字节源并与仓内 `patches/` 逐字节相等，`chamber` 条目才允许语义增量（`registry.test.mjs` 全条目门）。dist 通道只收上游字节；pi-ai 1.8.0 是上游镜像（Gemini-only），不回填 chamber 的 partial 抑制；alpha.4 起 1.3 的 delta 抑制已退役（1.8 ToolCallArgumentsStream 线性增量解析；dsh 只消费 delta/final；303 个 chunk 逐字节不变），registry note 同源。
- `node scripts/upstream/verify/verify-upstream-touchpoints.mjs`（除 C8 正常路径「重建-比对后原样还原」外只读；中断/并发/额外产物路径由整目录快照 + SIGINT/SIGTERM 处理器 + `wx` 独占锁兜底）。门清单 C1–C16 以脚本头注为权威（C1 pure 字节恒等 / C3 完整性 / C4 roster / C5 过期锚 / C6 EXCLUDED / C7 种子域 / C8 生成物重建 / C9 vendor 补丁锚 / C10 版本锚 / C11–C14 受保护集合与代耦合 / C15 悬停卡退役 / C16 vendor 源消费者；判据纯函数在 `plugin-protection-gate.mjs` / `verify-upstream-touchpoints-vendor.mjs`，负例随 `pnpm run test:upgrade-tools`）。CI 两条腿 Bootstrap 后 pre-install 跑 `--no-artifact-rebuild`（C1/C3–C16，C8 advisory）、post-install 跑完整门；C2 `--tags <old> <new>` 本地 advisory（遍历 registry 分类条目）；参数守卫与退出码（措辞与脚本头注同源）：默认模式会就地重建并还原构建期生成物（唯一写盘路径），因此未知参数/位置参数由 `verify-upstream-touchpoints-args.mjs` 判为用法错误——`--help`/`-h` = 打印权威用法文本、exit 0，不跑门、不写盘；未知参数（如拼错的 `--no-artifact-rebuid`）、位置参数、重复 flag 或 `--tags` 缺值 = exit 2 且不先跑门；门硬失败 = exit 1；全通过 = exit 0；registry 单一来源与生成闭环（`registry.json` 为唯一机器来源）：`registry-views.mjs --check|--write`（生成物保鲜；手改生成块 ⇒ `verify-registry` 红）、`verify-registry.mjs`（schema / canonical / 引用存在性 / deviations id / 覆盖面网（§2.x 标题 ↔ 条目、`chamberNamedForks` ↔ `versionAnchor: chamber`、`excludedUpstreamDirs` ↔ `ensure-harness-vendor` 的 EXCLUDED、§4.5 seat 审计表 ↔ mirror 条目 ⑤E）/ 生成块字节一致）、`check-anchors.mjs`（registry 符号锚可解析 + 遗留 `文件:行` 锚预算棘轮，只降不升；`--report` 出漂移与测试面三分类，`--fix --file <md> [--apply]` 只回写「同行唯一可解析符号」的锚点、拒绝生成块）；`scripts/upstream/pin/preflight-vendor-pin.mjs <tag>`（只读，§7 第 0 步）：覆盖三个 shadow fork 面，另报深引 vendor seam 文件、上游包集合增删、新增 client 行、运行时 npm 状态，以及两类「被吞掉的新增面」——dropped 面变化（带 drop 理由）与名词差集（上游新增而本仓副本没有的导出 / `@Remote` 方法 / 点号座席键）；纯函数单测随 `pnpm run test:upgrade-tools` 在 CI 跑。`update-vendor.mjs` 完成输出提示运行本脚本；不进 preinstall。

## 7. 每 tag 维护循环（预检 + 8 步）

> 分工：本节是**触点序**（预检 + 8 步，含 0.5）；**阶段序**见 [`dsh-upgrade-checklist.md`](./dsh-upgrade-checklist.md) §0–§7——同一循环的两个视图，都要走完；判据只在 §6 增删，本节不另立清单。
> 顺序硬约束：`pnpm install` 必须在 `ensure-harness-vendor.mjs`（或根 `preinstall`）之后——先 install 再 bootstrap 以 0 退出但只装 20/304 个 workspace 项目（vendor 依赖缺失），随后 `build:renderer` 才报 `Rollup failed to resolve import "lexical"`。CI 的 linux/win 两条腿都已是 `Bootstrap → install`。

0. 预检（动pin之前）：`node scripts/upstream/pin/preflight-vendor-pin.mjs <tag> --offline` —— 一次给出「fork pure/replay + **dropped 面变化（带 registry 的 drop 理由）** + 深引vendor seam文件 + 上游包增删 + 新增client行 + 运行时npm状态 + **名词差集**」；`--fail-on-replay` 可当硬门。（C2只报fork面，本脚本另覆盖seam与roster面；dropped 面变化与名词差集是「上游新功能被 chamber 改写吞掉」的两个预检口；名词差集只报不判，dropped 的测试/配置/README/文案数据 噪声面只报不计。）
0.5. 结构登记改动只改 `scripts/upstream/registry/registry.json`，然后 `node scripts/upstream/registry/registry-views.mjs --write` 重生成 §2/§9 的块，`node scripts/upstream/registry/verify-registry.mjs` 必须绿（手改生成块或漏改 registry 都红）。
1. 读C2报告逐面裁决；仍 open 的偏差登记进 owning design 的「已知限制」段或 TODO——本表只更新结构登记行，
   不记版本值、不加「追踪 <tag>」行；
2. `node scripts/upstream/pin/update-vendor.mjs <tag>`（原子升级 + 锁文件重生成）；
3. C2触点报告（`--tags old new`）→ 逐文件裁决：重放 [pure]/[patch-*] 或改登记；
4. fork重放 + 版本标记同步（三副本 → 新版本）；
5. roster pass：covered/factory存在性、typert契约、新增官方行裁决；**侧栏新增内容面必须提请用户裁决，不得默认拒绝**——上游若在侧栏（`sidebar.*` 任一键：会话行/工作区行/页脚/设置/面板入口等）新增声明、新增占用者，或把内容注册进「已声明但本壳未渲染」的键，逐条列出并交用户裁决采纳/跳过/替换；默认处置只有一条：**上报待裁**，不得以「本壳不渲染」为由拒绝或静默丢弃（键仍被声明 ⇒ 第三方 `inject` 不会失败，面却不会出现，静默即漏裁决）。差集取法：`grep -rhoE "'sidebar\.[a-z.]+" vendor/harness-checkout/packages/client/ui-*/src/client/index.ts | sort -u` 对 chamber 侧栏 `packages/dsh-chamber-client-ui-sidebar/src/client/index.ts` 的声明表 + 各渲染点，逐键判定「已渲染 / 未渲染待裁」；裁决结果按 §2.7 登记行或 owning design 的偏差段落账；同时跑 `node scripts/upstream/verify/verify-opt-in-bundles.mjs`：上游 `dsh.bundle` 全集（vendor 包树扫描：profile 模板 / OPTIONAL / ON_DEMAND / CONNECTOR 中已安装者；RETIRED 名单只用于「上游未开放」判据，不是包）必须与 `scripts/upstream/registry/opt-in-bundles.json` 逐条相等，disposition/证据锚/默认关/形态可见性由门判定；上游新增 bundle 时先给裁决再改台账（未登记即红）。
6. 契约复验：contract-mirror 表逐行（§4）+ 相关测试。针对 Swift 快捷键桥运行 `node packages/desktop/scripts/sync-shortcut-protocol.mjs --write`，审查生成块并复跑 `bridge-shim-document.test.ts`。插件管理页容纳层的 DOM 缝先跑 §3 末条的锁步门（`pnpm --filter @dsh-chamber/dsh-chamber-client-ui-settings-plugin-manager test`；跑在 `test:plugin-manager` 腿里，红了即形状已变，按本步重锚），再按 §3 末条 grep 复核（`data-plugin-panel`、页头/More/详情三条 `data-window-drag`、页根直接子 `[data-slot]`、`settings.section` 的 `plugin-manager` 注册）：零命中或形状变化 ⇒ 按改动的契约面在 owning design 裁决。
7. 运行时线与源码线必须**同一提交**（C5「fork 版本 == 上游源码版本」与 C10「fork 活字面量 == 运行时锚」的联合不变量：拆批的任一中间态必红，历史 pin 升级均为单提交）；bundle-dsh 刷新 + apply-pin 单事务 + bin.js 冒烟是其中的步骤；机械面单批跑 `node scripts/upstream/pin/pin-upgrade-pipeline.mjs <tag>`（打印 PIN_TARGETS 的 unified diff、派生锁文件只报重生成命令，`--apply` 才由 apply-pin 落笔，随后 `registry-views --write` / `verify-i18n --write` / `verify-upstream-touchpoints` 收尾；不自动提交、不改判据；失败重跑规则 = 用同一 tag 重跑整条管线，`apply-pin --write` 幂等、生成视图/i18n 可重入，中断后先核对已写派生物、不手改 GENERATED 块）；**派生物统一由 `node scripts/upstream/pin/apply-pin.mjs --write <tag>` 单事务落笔，再用 `--check` 验收**，不再逐文件手改；CI/本地硬门 = `node scripts/upstream/pin/apply-pin-check.mjs`（从运行期锁派生 tag；CI 默认不验 tag，`--require-tag` 供本地/发布演练）；
8. 文档回写：CHANGELOG + owning design/TODO + registry 刷新后重生成本表 §2/§9（`registry-views.mjs --write`，`verify-registry.mjs` 绿；版本值不进 checklist）+ i18n 重录；另做两项**无门禁**的目检——① 全仓 docs/README 的「当前基线」版本/tag 字面量复扫（旧值只许留在历史叙述，如「…起」），② 运行时闭包 diff 的**非 experimental** 增删目检（C11 只双向看守 experimental 白名单，非 experimental 名字的进出没有信号；新锚点一律写符号锚，勿加 `文件:行`）。

## 8. PR 评审清单条目

改动含下列任一项 ⇒ **必须**登记/刷新本表与 verify 脚本（PR 模板已含自检项）：新增 `@deepseek-ai/*` 深导入或裸 vendor 运行时导入面（→ §3/§5）；修改 fork 副本文件（pure 面改动会被 C1 拦，`[patch-*]` 须同批更新登记原因）；镜像新上游 wire / 契约（→ §4）；新增再生物（→ §5）；covered/factory/assembly 行变化（→ §3）；触点/分类/契约结构变化 ⇒ 改 `scripts/upstream/registry/registry.json` 并重生成 §2/§9（`verify-registry` 是硬门）；新增文档锚点一律写符号锚 `path#symbol`，遗留 `文件:行` 锚只降不升（`check-anchors` 预算棘轮）。

## 9. 触点总表（生成）
> 由 `scripts/upstream/registry/registry.json` 生成；机械索引，表格**禁止**手改；散文在本表之外。

<!-- GENERATED:registry:touchpoints.index:begin -->
| id | 类型 | 上游 | 我方 | 判据 | 偏差 / 门 | 状态 |
|---|---|---|---|---|---|---|
| `fork.dsh-client-connection` | fork | `packages/client/connection` | `packages/dsh-client-connection` | C1, C2, C3, C5, C6 | packages/dsh-client-connection/test/base-path/rpc-after-body.test.ts | aligned |
| `fork.dsh-client-web` | fork | `packages/client/web` | `packages/dsh-client-web` | C1, C2, C3, C5, C6 | packages/dsh-client-web/test/boot-nctx-dispose.test.ts, packages/dsh-client-web/test/seed-manifest.test.ts | aligned |
| `fork.dsh-api-gateway` | fork | `packages/api/gateway` | `packages/dsh-api-gateway` | C1, C2, C3, C5, C6 | G43, packages/dsh-api-gateway/test/behavior/carrier-code.test.ts, packages/dsh-api-gateway/test/behavior/client-namespace-teardown.test.ts, packages/dsh-api-gateway/test/behavior/client-unary-result.test.ts, packages/dsh-api-gateway/test/behavior/client-uplink-support.test.ts, packages/dsh-api-gateway/test/behavior/journal-reconnect-window.test.ts, packages/dsh-api-gateway/test/behavior/mux-self-heal.test.ts, packages/dsh-api-gateway/test/behavior/stream-auth-close.test.ts, packages/dsh-api-gateway/test/behavior/upstream-parity.test.mjs, packages/dsh-api-gateway/test/patch-lock/base-path-normalization-lock.test.ts, packages/dsh-api-gateway/test/patch-lock/journal-stall-watchdog-lock.test.ts, packages/dsh-api-gateway/test/patch-lock/remote-stream-carrier-retry-lock.test.ts, test:api-gateway, typecheck:api-gateway, typecheck:connection, verify:upstream-lifecycle-contract | open |
| `seed.dsh-chamber-seed-open-in` | seed | `packages/host/open-in-app` | `packages/dsh-chamber-seed-open-in` | C1, C2, C3, C5 | packages/dsh-chamber-seed-open-in/test/core.test.ts | aligned |
| `seed.dsh-chamber-seed-git-worktree` | seed | `packages/experimental/worktree` | `packages/dsh-chamber-seed-git-worktree` | C1, C2, C3, C5 | packages/dsh-chamber-seed-git-worktree/test/seed-host-api-contract.test.ts, packages/dsh-chamber-seed-git-worktree/test/vendor-worktree-contract.test.ts | accepted |
| `seed.dsh-chamber-client-ui-layout` | seed | `packages/client/ui-layout` | `packages/dsh-chamber-client-ui-layout` | C1, C2, C3, C5 | packages/dsh-chamber-client-ui-layout/test/document-theme.test.ts, packages/dsh-chamber-client-ui-layout/test/layout-store.test.ts, packages/dsh-chamber-client-ui-layout/test/theme-presenter-lifecycle.test.ts, test:layout, typecheck:layout | aligned |
| `fork.dsh-chamber-client-ui-sidebar` | fork | `packages/client/ui-sidebar` | `packages/dsh-chamber-client-ui-sidebar` | C1, C2, C3, C5 | packages/dsh-chamber-client-ui-sidebar/test/plugin-kernel/foreign-panel-axis.test.ts, packages/dsh-chamber-client-ui-sidebar/test/plugin-kernel/panel-entry-placement.test.ts, packages/dsh-chamber-client-ui-sidebar/test/plugin-kernel/panel-source.test.ts, packages/dsh-chamber-client-ui-sidebar/test/plugin-kernel/shortcut-bridge.test.ts, packages/dsh-chamber-client-ui-sidebar/test/plugin-kernel/shortcut-requests.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-rows/archived-filter.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-rows/drag-edge-scroll.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-rows/flat-list.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-rows/pin-partition.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-rows/search-reveal-wiring.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-rows/search-reveal.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-rows/view-options-menu.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-rows/workspace-tree.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-state/session-status-alpha1.test.ts, packages/dsh-chamber-client-ui-sidebar/test/source-runtime/shortcut-bridge-vendor-face.test.ts, packages/dsh-chamber-client-ui-sidebar/test/visual-lock/search-keycap-wiring.test.ts | aligned |
| `mirror.dsh-api-session-controller-goal` | mirror | `packages/api/session-controller` | `packages/control-plane` | — | packages/control-plane/test/protocol/session-mux.test.ts, packages/renderer/test/session-state/source-mux-facts-goal.test.ts | accepted |
| `mirror.dsh-api-session-controller-working-directory` | mirror | `packages/api/session-controller` | `packages/dsh-chamber-client-core/src/instance-api.ts` | — | packages/dsh-chamber-client-ui-git/test/shared/checkout-new-session.test.ts | accepted |
| `mirror.dsh-session-status-write-face` | mirror | `packages/api/session-controller` | `packages/dsh-chamber-client-ui-sidebar/src/client/status-write-face.ts` | — | packages/dsh-chamber-client-ui-sidebar/test/session-state/session-status-alpha1.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-state/status-write-face.test.ts, packages/dsh-chamber-client-ui-sidebar/test/session-state/vendor-session-fact-contract.test.ts | accepted |
| `mirror.dsh-desktop-carrier-seats` | mirror | `apps/desktop/src` | `packages/desktop` | — | S-56, macos/Tests/DSHChamberTests/HostPathCatalogTests.swift, packages/desktop/test/ipc/bridge-shim-document.test.ts, packages/desktop/test/ipc/bridge-shim-host-paths.test.ts, packages/desktop/test/ipc/desktop-carrier-surface.test.ts, packages/desktop/upstream-seats.test.ts, packages/renderer/test/frame-chrome/host-path-scope.test.ts | accepted |
| `mirror.dsh-desktop-shortcuts-seat` | mirror | `apps/desktop/src` | `macos/Sources/DSHChamber/Resources/bridge-shim.js` | — | S-54, packages/desktop/test/ipc/bridge-shim-document.test.ts, packages/desktop/test/ipc/desktop-shortcuts-bridge.test.ts, packages/desktop/test/local-state/chamber-settings.test.ts | accepted |
| `mirror.dsh-desktop-native-chrome-seats` | mirror | `apps/desktop/src` | `packages/desktop` | — | macos/Tests/DSHChamberTests/StartupRecoveryTests.swift, packages/desktop/shell-locale.test.ts, packages/desktop/test/desktop-shell/startup-recovery.test.ts | accepted |
| `mirror.dsh-desktop-update-chain` | mirror | `apps/desktop/src` | `packages/desktop` | — | packages/desktop/test/desktop-shell/updater-attention.test.ts, packages/desktop/test/desktop-shell/updater-channel-seal.test.ts, packages/desktop/test/desktop-shell/updater-main-wiring.test.ts, packages/desktop/test/desktop-shell/updater-revision.test.ts, packages/desktop/test/desktop-shell/updater-watchdog.test.ts, packages/desktop/test/ipc/shell-ipc-update.test.ts, packages/desktop/update-journal.test.ts, packages/desktop/update-schedule.test.ts | accepted |
| `mirror.dsh-client-hmr-plugin-events` | mirror | `packages/client/hmr` | `packages/renderer/src/hmr-events.ts` | — | packages/renderer/test/lifecycle/hmr-events.test.ts, packages/renderer/test/lifecycle/live-graph.test.ts | accepted |
<!-- GENERATED:registry:touchpoints.index:end -->
