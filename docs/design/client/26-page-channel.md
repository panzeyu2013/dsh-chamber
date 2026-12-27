# 26 · 页面级多路复用通道（一条长连接承载所有长活流）

## 0. 契约摘要

契约不变量见 §2/§3：页面任一时刻只开一条同源 WebSocket（`/api/page-channel`），三类长活 HTTP 流收敛为它的逻辑订阅，页面池内连接数与实例数无关。

## 1. 目标与非目标

**目标**

1. 页面侧长活 HTTP 流 = 0，**属于 HTTP 池的长连接** = 0，页面级 WS 恰好 1 条；升级后的 WS（每实例 Remote mux、官方客户端）不占池、不计入该不变量，其数量随来源数增长；实例数增长不改变页面的池内连接预算。
2. 每条流有独立失败域与独立流控：一个慢实例/慢上游不队头阻塞其它实例。
3. 通道自己是**唯一**的重连所有者和订阅所有者；消费方只保留“标脏/未知”语义与各自的 generation 栅栏。
4. 可事后定位：socket close code、每次退避的毫秒数与“第几次重连”、订阅错误码都落日志，关键失败落证据账本（`page-channel`）。

**非目标（明确不做）**

- 不把 Remote mux（`/api/remote.mux`）搬到通道上（见 §5）。
- 不改官方客户端协议、不改 gateway 的会话事实协议；控制面只做**上游消费者/转发者**。
- 不为页面引入 HTTP/2（见 §5）。
- 不在 gateway 形态挂载页面通道（当前页面（控制面 origin）是唯一消费方；`packages/gateway` 的升级面仍只认 `/api/remote.mux`。移动端当前不使用 health/sessionFacts 两族（pluginGraph 族已退役，HMR 改 per-instance Remote 流）；将来要用，必须在 gateway 的升级分发注册同一端点，而不是另起一条长活 HTTP 流）。
- 不设“最多几个实例”的容量旋钮（见 §2 D5）。

## 2. 设计决策

### D1 一条页面级 WebSocket

端点 `/api/page-channel`（与页面同源，注册在控制面 `defaultUpgrade` 的 origin 栅栏之后、逐实例代理之前）。选 WebSocket 而不是 SSE：升级后的 socket 不占 6 个 HTTP 槽；双向（订阅、退订、信用确认都在同一条连接上，不需要第二条控制通路）；双向控制帧与仓库其它流协议同形：客户端 → 控制面 `subscribe` / `unsubscribe` / `ack`，控制面 → 客户端 `ready` / `item` / `error` / `end`（wire 契约见 §3）。

### D2 实例在通道内定址

帧里带 `instanceId`（与 `/api/i/<id>` 同一套 id：`local` / `dsh-*` / `gateway-*`）。控制面按 id 解析目标（本地 dsh 端口或已注册的 tunnel/gateway 传输记录），为每个订阅独立打开上游。页面侧不存在“每个实例一条 socket”的概念，因此**新增实例只增加控制面的上游连接**。上游路由的单一来源：`sessionFacts` 走 `SESSION_STATE_STREAM_PATH`（wire 叶 `packages/dsh-chamber-wire/src/session-state.ts` 的常量，模块内不再写第二份字面量）；`pluginGraph` 族已退役：本代 pin 上游 HMR 改由认证 Remote 流承载（renderer 按实例 `$mount`/`$stream`，design 09 §3.7），控制面不再抓取 `/plugins/events`；flow 用例的负向断言钉住该族与转发不再存在。上游订阅与实例反代共用同一套传输登记：目标被替换/注销时（tunnel 重注册、gateway 传输失效），控制面按登记连接撤销该连接上的订阅并回 `instance_unavailable`，客户端按 D4 重新申请开流。受管来源的事实订阅帧携带注册表颁发的 `sourceFingerprint`，控制面开流前与当前目标比对。同 id 换源后，旧订阅收到终态 `instance_replaced`，新来源的观察器另建订阅。`local` 的定址与 `/api/i/local` 同门（exposure + admission）：回收在途的新订阅按 `instance_unavailable` 快速失败，已建立订阅不随该窗口失败（admission 语义与被否方案见 [design 02 §3.6](../runtime/02-host-management-deployment.md)）。

### D3 每订阅信用窗口

客户端在消费完一条 item 后按 UTF-8 字节回 `ack`；控制面在某订阅未确认字节超过 `PAGE_CHANNEL_CREDIT_WINDOW_BYTES`（256KiB）时暂停该订阅的上游读取，收到确认后恢复。这是 HTTP/2 per-stream window / SSH channel window 的同一条性质：**隔离而非限流**——慢消费者只暂停自己的上游。真实边界（诚实口径）：`pause()` 停的是**之后的读取**，不是当前块——Node 一次最多交出一个读取块（默认 ~64KiB 水位），控制面会先把这一块里**已解析完的事件全部发出**再停下。所以任意时刻未确认量的上界是 `窗口 + 一个读取块 + 一帧（≤帧上限）`，仍然有界；这是流控（隔离慢消费者），不是计量。口径：两侧都按 item 的 `data` UTF-8 字节记账（不是整帧），否则会永久漂移。原生 `health` 是完整快照，超过信用窗口后只保留最新快照，ACK 恢复信用后补发；它不适用 SSE 的逐事件停读。待发快照归订阅所有，退订、替换与 socket 关闭时丢弃。传输写缓冲超过一个最大 UTF-8 帧加信用窗口的安全边界，或发送失败时回收 socket 与所有上游，客户端按既有阶梯重建。

[控制面解析器](../../../packages/control-plane/src/page-channel.ts)为每条上游 SSE 保留独立的 UTF-8 解码器、未结束的行和当前事件。每次只在新解码的片段中查找换行。块尾的 CR 立即结束一行，下一段开头的 LF 与它合算一次换行。未完成行、本行新片段和已收数据行共用单一事件的字符上限。空行结束事件后，同一读取块内的下一事件重新计数。完整事件仍须通过序列化后的帧长检查，发送后才计入订阅的字节信用。

**被否方案**。把整个新读取块的长度一次性加到未完成事件上，会把与大快照尾部同时到来的增量误算进快照。这样，同一条流在不同的 TCP 分块下会得到不同的超限判定，导致不必要的重订阅。

### D4 失败语义：通道拥有唯一重连阶梯

- 订阅级失败（上游结束、上游报错、通道断开）只通知该订阅（`onError(code,message)`），消费方据此标脏；
- 物理 socket 断开后按 1s 至 30s 阶梯重连。逻辑订阅的瞬态错误按 3s 至 30s 阶梯重新取得排队资格。物理 socket 恢复保留各订阅已承担的退避。
- 客户端有**建连期限**（3s）：socket 从构造到 open 的超时由通道自己退役并走阶梯——环回握手实测 1–5ms，而页面“不可达”的可见阈值是 10s，所以挂起的握手总在用户看见遮罩前自愈；此路径不通知消费方（没有订阅失败，可见性由消费方自己的看门狗负责）；
- 消费方回调一律**异步**到达（`subscribe()` 返回之前绝不回调）：句柄形态的消费方（`subscribeHostHealth`）拿到返回值之后才绑 `onError`，同步投递会丢掉第一条——对没有 WebSocket/页面 origin 的宿主，那也是唯一一条；
- 消费方**禁止**再排自己的重连阶梯（避免重连风暴与“各自为政”的恢复）；boot graph/官方客户端的 unary 仍是权威，插件图只负责机会性更新；
- 上游单帧超帧上限、上游 200 但 content-type 明确不是 `text/event-stream`、5xx、401/403/408/425/429、3xx 与未分类状态，一律按**瞬态** `upstream_failed` 处理并继续按阶梯重订阅（帧上限是内存安全线，不是能力判定；3xx 不跟随重定向，不能仅凭状态类变永久）；上游响应头超时是瞬态 `upstream_timeout`；上游流**结束**（正常或提前）走 `end` 帧，客户端映射 `upstream_end`，同样是瞬态并按阶梯重订阅——“有头无体”没有单独的失败路径（有头之后的结束就是一次 `end`）；
- **4xx（除 401/403/408/425/429）是上游对请求本身的拒绝**（缺路由/不存在/已删除/形状不合法），重发同一条请求只会得到同一个拒绝 ⇒ 永久 `upstream_rejected`，客户端不再重试（旧宿主 404 按瞬态重试的行为不再是契约）。401/403 的 `Authorization` 是传输层注入的，token 刷新/轮换后同一条请求会成功，因此必须留在瞬态阶梯；
- `capability_not_found` 表示能力错配，`upstream_rejected` 表示上游拒绝请求本身，`instance_replaced` 表示订阅指纹已失效。三者使当前订阅进入终态，物理 socket 重开也只恢复仍有资格的订阅。未知码按瞬态重试。判据归 wire 的 `isPageChannelPermanentErrorCode`。

**开流准入**。首次订阅、物理重开、来源恢复、退避到期和停放探针共享页面队列。每次最多派发一条 `subscribe`，其后至少间隔 120ms。挂起数分钟后恢复执行的定时器也只派发一条。等待上游首个 `ready/error/end` 的订阅全页最多三个，同来源最多一个。当前选中来源尚无在途开流时，为其保留一个位置。收到首个结果、显式退订或 socket 关闭即释放名额。上游迟迟未返回响应头时，控制面在 45 秒后回 `upstream_timeout`。该上界从控制面向上游发请求开始计算；页面或控制面自身暂停执行时，计时回调和结果交付也会延后。已就绪的长流继续使用 D3 的信用窗口。[客户端开流准入](../../../packages/dsh-chamber-client-core/src/page-channel.ts) · [控制面上游期限](../../../packages/control-plane/src/page-channel.ts)

每次派发按最新视图依次考虑页面健康、当前选中、实际呈现、本地及其他来源。最早取得资格的等待项被优先请求越过三次后获得下一次符合条件的名额。切换视图会立即重审等待队列。三个位置都还在等应答而新选中来源已可拨号时，下一次派发撤回一个未经确认的旧开流，优先保留健康和仍在呈现的来源，再把被撤回项放回队列。来源下线撤回排队项和已派发但尚未就绪的开流。后者发送 `unsubscribe`，下次使用新订阅 id，迟到的 `ready` 或数据因此失效。已经就绪的流沿用传输层的短时恢复窗口。用户关闭订阅会一并撤销队列项、探针、重试和该订阅的上游。

### D4.1 收尾闩锁：停止窗口内的 upgrade 一律拒绝

`stop()`（以及启动失败的收尾）先关掉 `accepting`：此后到达的 upgrade 一律销毁，重启监听成功后才重新打开。为什么需要：升级过的 socket **不在 HTTP server 的连接跟踪里**（`closeAllConnections()` 收不回它），而 `pageChannel.closeAll()` 与 `srv.close()` 之间天然存在一个同 tick 窗口——没有闩锁时，一条已经排队/已挂起的 upgrade 事件足以让通道在 `stop()` 之后“复活”。闩锁必须在重启后打开（`wiring` 用例锁着两个方向）。闩锁之外还有一条**合并语义**：`stop()` 的每一次调用都推进 `lifecycleEpoch`——包括合并进进行中 stop 的那次；排队等 stop 结算的 `start()` 发现 epoch 前进就放弃复活。否则 `stop(); start(); stop()` 的最后一次意图是停，控制面却停在运行（`wiring` 的合并用例锁住这个方向）。

### D5 不变量 I-1（替代“写死超参数”）

> **I-1**：页面对自身 origin 的长活 HTTP 流数 = 0，**属于 HTTP 连接池的长连接** = 0，页面级 WS 恰好 1 条（升级后的 WS 不占池、不计入；与实例数无关）。

守它的三件东西：**静态断言**（`packages/*/src` 里任何 `EventSource` 引用——限定名/别名/字符串键都算——与流式 `getReader` 都算违例；白名单只有审计器实现文件与三处有界的一次性响应体读取，且判据自带正控语料与扫描文件数下限，避免“扫描空转也算绿”；剥离器按表达式位置识别正则字面量，正则里的 `/` 不再截断该行——那是“反向源锁假绿”的入口，正控语料钉着它）、**运行期报警器** `installPageChannelEventSourceAudit()`（页面里任何 `EventSource` 构造都记一条 `page-channel` 证据并告警；入口以锚定赋值 `__chamberPageChannelAuditInstalled` 安装，压缩产物可判定）、**socket 级 ping/pong 活性回收**（半个死连接不长期占着上游）。

`assertSingletonModule('page-channel')` 在同一 bundle 出现第二份模块实例时记录错误，不能阻止第二条 socket。[通道统计](../../../packages/control-plane/src/page-channel.ts)在首条页面 socket 连接时启动 60 秒诊断定时器，最后一条断开时停表。关闭控制面时仍有连接则先记一行 `shutdown stats`。

[代理的普通 HTTP 请求准入](../../../packages/control-plane/src/instance-proxy.ts)与诊断共用 `stats()` 的活动计数。socket 或订阅增删时立即令缓存失效，下一次读取从活动表重算。连续请求复用计数，读取方拿到独立副本。页面侧没有任何“最多 N 个实例”的容量配额（上游连接数 = O(活跃订阅数)，归控制面）；页面池的**同源请求并发**常量只允许出现在 §D7 的 `http-budget.ts`（参数表单源），两者不是同一类旋钮。

### D6 健康 SSE 端点不存在

两条页面健康 SSE 迁走之后，`/api/host/health-events` 不再有生产消费方；保留它等于给 I-1 留一条回归通道，因此该 HTTP 路由**不存在**（控制面内部生产者 `subscribeHealthEvents` 保留，供通道使用）。

### D7 页面级同源 HTTP 预算（unary/bundle 侧）

I-1 之后页面池内长连接 = 0，但**有界、可数的 unary 请求仍然共享同一条 6 槽池**。`packages/dsh-chamber-client-core/src/http-budget.ts` 是这些请求派发的唯一所有者：全局在飞 ≤ `totalMax`（4，留头寸给官方客户端与 script/import 等不可调度消费者）、`local` 车道严格保留 1 槽且**永不被队列上界拒绝**（lane 级保留，不承诺多个 local 请求下的基线优先）、bundle 子帽 2、lease watchdog 只回收不重派、fail-open 与 kill switch。队列上界（`queueMax`/`perSourceQueueMax`）只对显式带 `queueDeadlineAt` 的调用方生效（**per-source 计数也只统计这些条目**：bundle 行与无 deadline 的用户动作不计入，否则一个来源自己的 boot 波会把同源的 bounded 读取即时拒掉；无 deadline 条目本身永不被拒，但其深度计入全局 `queueMax`（饱和时有界调用方吃的最后一道拒绝面））：无 deadline 的调用方（bundle 行装载、gateway-runtime request）由各自生产者的单飞/波控收敛，不因队列深度被拒；

交互请求优先于刚排队的后台工作。一个后台请求等待满 1 s 后恢复 FIFO 顺位。非本地后台最多占两槽，留下非本地交互头寸。远程观察者 baseline、facts probe、周期运行时查询和图复检走后台车道，每个远端来源最多一个在飞后台 unary，给其他来源留出第二个后台槽。同一远端的交互、后台 unary 和 bundle 合计最多占用远端容量减一，默认两槽。远端容量只有一槽时仍可使用该槽。这样一个慢来源无法用混合请求占满默认的三个远端名额。两个同源慢请求在飞时，该来源的第三个请求也要等候，带截止时间的请求可能在队列中过期。控制面自身的管理 REST 汇集独立端点，只受车道与全局约束。经 `/api/i/<id>/` 代理的 REST 按实际来源计入同一上限，包括网关的安装清单、种子缓存与宿主日志。远程观察者的 `session/list` 与网关的快照 probe/refetch 随各自连接代际取消排队和在飞请求，后继代际独立对账。

bundle 行装载的**排队等待**另有上限而不改 admission：`client-plugin-loader` 以 `AbortSignal.timeout(BUNDLE_QUEUE_WAIT_MS = 15s)` 作 wait cap（不是 `queueDeadlineAt`，不参与 queue-full/每源计数），到期以 `HttpBudgetUnscheduledError`（从未派发）结算，host-graph 按页面预算 defer——本 boot 丢该行、不写 `bundle-load-failed` 来源诊断、交 graph-return 重试。

bounded 调用方另含用户动作（plugin-capability/plugin-inventory/restart，各 10s 队列截止，拥塞时快速失败并本地化）与 gateway facts probe（5s 队列截止，拒绝后重臂探针阶梯）、设置页 status 探针（5s 队列 + 10s 上限）与 restart/start 控制 POST（30s）；bounded 调用方（mux、per-instance unary、gateway runtime poll、boot 图每段**派发起点** 5s 且每尝试 1.5s（serving 门后重新计时；已派发的一次尝试可越界 ≤1.5s+30s）、控制面 REST 10s）的拒绝发生在派发前，按预算错误上抛、绝不落来源事实（见 §5 第 8、9 条）。它同时提供 design 14 §D4 需要的 `dispatched` 证据：到期时仍在自有队列中的请求按 `unscheduled` 结算，绝不写成来源事实；gateway 事实 probe 的 `unscheduled` 结果按类型排除在分类器之外并重臂有界阶梯。来源退役驱逐是权威退役调用的显式选项（`retire(ids, { evict: true })`，仅 lifecycle 实例；该类还被请求世代复用），壳回收**不**驱逐仍存活来源的读取；

页面拆除 `disposeAllShells` 同时驱逐 booting 代的排队请求。

kill switch 开启即回到无预算语义（派发超时会重新按 `deadline` 归类），仅供现场排障：开关打开后新请求**不再入队**（该来源的 `evicted` 因而恒 0、`retire` 无法撤回已派发项，只能等槽释放或 lease 回收），旁路（kill-switch / fail-open）仍计入在飞容量，读数因此保持诚实。per-instance unary 的调用窗 = 排队 ≤min(timeoutMs, 10s) + 派发后 timeoutMs；git RPC 同规（排队 ≤10s、派发 60s）。boot 图的 recovery 取图被预算拒时丢弃该行但保留 `bundle-load-failed` 诊断（不落 ok）。接入面：per-instance unary（`instance-api`，透传取消 signal）、共享 `postUnary` 调用点（boot 图、graph-return、插件清单/能力）、无壳观察者 `rpc`、gateway 事实 probe、控制面 REST、gateway runtime/poll（body 在槽内消费）、设置页重启/启动控制 POST（`restart-action` 与 `remoteRuntimeControl`）与 `client-plugin-loader` 的 bundle 装载。

**绑定范围（残余）**：官方客户端 connection RPC、官方 module system 的 script 装载、`chamber-entry` 的 deferred 动态 chunk，不经本预算（属 fork/上游通道）；另有 vendor file-upload 的 worker XHR（document-relative，当前控制面 404）、shiki 懒 grammar chunk、iframe/图片元素加载，以及同 origin 第二页面的独立预算实例（realm 级单例、池是 origin 级）——`totalMax=4` 的 2 槽头寸因此是假设而非强制；`globalThis.__dshChamberHttpBudget()` 提供现场读数。graph-return 的每 pass 配额按 `lastProbeAt` 最旧优先轮转（等于 60s 节拍也不饿死尾部）。HTTP 并发/队列容量常量只允许出现在本模块（参数表单源；lease 覆盖：控制面 130s、gateway runtime request 300s（`MAX_UNARY_LEASE_MS` 上限）、**长预算调用方与期限同源**（mutation 的 body 推导预算可达 ~60min；gateway-runtime 安装/应用动作 12min；`MAX_LONG_UNARY_LEASE_MS` 65min 上限——5min 上限会让 watchdog 在请求仍在飞时回收槽、低估在飞量）、restart/start 控制 POST 与 restart-action 65s（30s POST 上限）、recheck 队列 10s、poll 按剩余窗口 +5s）；图探测配额与 git 波控是各自的调度表，不共享这些数值。

## 3. 契约

- wire：`packages/dsh-chamber-wire/src/page-channel.ts`——路径、族、帧、信用窗口、出/入站帧上限、解析器与构造器（两侧唯一来源）。
- 客户端内核：`packages/dsh-chamber-client-core/src/page-channel.ts`——`subscribePageChannel(options)` 返回只影响本订阅的句柄；模块独占 socket、重连阶梯、重订阅与信用确认；`installPageChannelEventSourceAudit()` 是 I-1 的运行期报警器。
- 控制面：`packages/control-plane/src/page-channel.ts`——WS 服务端 + 两类上游适配（health 原生 / sessionFacts 走上游 SSE；pluginGraph 族已退役）+ 信用窗口暂停恢复 + 关停清理。

**现行形态（负面契约）**：页面不存在每实例 EventSource 工厂与重订阅阶梯（`live-graph` 的 `LiveEventSourceFace`/`LIVE_RESUBSCRIBE_DELAYS_MS`/`scheduleResubscribe`/readyState 分支）、`api.ts` 与设置页的 `new EventSource`、事实镜像的 fetch+reader 流循环与客户端连接期限时器、`/api/host/health-events` HTTP 路由及其测试。Remote mux（每实例 WS，官方协议）、unary HTTP（本地/远端会话列表、官方客户端 RPC）、事实镜像的 unary 快照对账（权威仍在 unary）保留。

## 4. 验证门

验证门与用例登记单源 = `scripts/gates/registry/gate-surfaces.json`；静态断言、单元/集成、生命周期、现场可观测与页面级 HTTP 预算的判据见 §2/§3 各条与本包既有测试。

## 5. Rejected alternatives

1. **继续每实例一条 SSE，只调小数量**：容量必须随实例数增长，任何固定上限都会静默剥夺第 N+1 个实例的实时通道——把“饿死”换成“看起来连上但永不更新”。
2. **把 Remote mux 也搬到通道**：mux 已经是升级后的 WS（不占 HTTP 池），搬它不解决任何池问题，却把整套交互式 UI 的 RPC 绑到新通道的失败域上（相关性故障从“单来源”放大到“整页”）。
3. **loopback HTTP/2（一条 TCP 多 stream，流控白送）**：WebKit 没有 h2c（明文 HTTP/2），要上就得处理 TLS 证书与信任；而且 RFC 8441（WebSocket over HTTP/2）在 WebKit 上也拿不到，连 Remote mux 都搭不上这条 h2 连接——它能省掉槽位竞争，却要为此改掉整条协议栈。留作将来可选。
4. **运行时配额（例如“最多 3 条长连接”）**：见 D5——配额是错的表述，正确表述是不变量 + 静态/运行期断言。
5. **把 SSE 的 5s 期限改成更长/去掉期限**：只把失败推迟，不改变请求排不到 socket 的事实。
6. **把逐实例反代的转发核心（`proxy-forward.ts`）与通道的上游适配合并成一份实现**：两者的下游形状根本不同——反代把上游流原样写给浏览器的 HTTP 响应（体上限、HTML 注入、计数器、pending upgrade 租约），通道是**服务端消费者**（逐订阅信用窗口、按帧重封、订阅级拆除）。合并要在 ws 下游重建整套反代语义，收益只是十几行头构造；真正需要共享的是**传输登记**（撤销与计数），那按 F2 由 `onTransportRevoked` 承载，而不是靠复制转发核心。
7. **一条多路复用 SSE 承载全部订阅族**：它只占 6 个槽里的 1 个，却仍然占着池——一旦这条流写阻塞/半开，unary 与它自己一起被拖住（正是要消灭的耦合）；订阅/退订/信用确认需要第二条控制通路（POST），服务端也无法发 ping，只能靠注释保活。池内长连接 = 0 是比“少占几个槽”更强的性质，所以选 WS。
8. **给 unary 单开第二条 origin / 本地专用端口**：dsh 前端硬编码同源 `/api`，拆域要重建整套代理与信任面，且不解决“同一池内没有优先级”的问题；保留同源、在客户端队列里做严格保留槽是更小且可测的边界。
9. **只把观测期限调长**：见 §D7；能证明“未派发”的只有自有队列，期限不是归因。
10. **channel 级 keepalive**：与 socket 级 ping/pong（30s/1miss）重叠；`PAGE_CHANNEL_KEEPALIVE_EVENT` 是把上游 SSE 注释行投影成 item 的活性语义，不是通道帧。新增通道帧要 `protocolVersion`/新帧型；同节奏只是重复，更快则等于把 socket ping 调快，成本与误杀面另算。
11. **每源只允许一次后台读取**会串行化同源启动脚本，也会把管理面不同端点的请求相互阻塞。只对后台 unary 限流又允许一个慢来源用前台和脚本请求占满所有远端名额。因此对单来源合计设限，同时保留后台 unary 的独立上限。若按请求封装函数统一归入管理面，同一网关可以同时用 REST 和 RPC 占满远端容量。
12. **限制已就绪的订阅总数**会让超过上限的来源长期缺失实时事实。三个名额只覆盖上游建立期间，流就绪后即释放。
13. **新增 `frame_too_large` 永久码**：帧上限是内存安全线，不是能力判定；超帧是单条订阅的瞬态失败（下一次快照/事件可能合规），永久码会教客户端放弃。冻结词表只允许收窄或新增永久码，不能为它开瞬态例外。
14. **分片/压缩当前不做**：4MiB 单帧与 256KiB 信用窗下大 session list 仍可能触顶；分片要改 wire 契约、序号/重组/超时与两端测试，压缩（`perMessageDeflate`）要先测 loopback 的 CPU/延迟/内存且默认关，解决不了单帧不可达；两者都另案，涉及协议须新 `protocolVersion` 与通道级帧型。
15. **原生生产者背压**：① 只记账而继续发送——没有可暂停响应的原生生产者会持续积压；② 为每次健康转移建立无限队列——消费者需要当前完整状态，中间快照可被最新状态取代；③ 发送失败后只记日志——客户端会等待从未收到的帧，信用停读也可能永久悬留。传输缓冲保护是异常连接的回收边界，不是实例或订阅数量配额。
16. **按来源分别错峰**仍会让同一时刻恢复的多个来源一起打开上游，且物理 socket 重开绕开来源计时器。全页准入同时约束开流间隔和等候响应头的数量，慢来源只占自己的一个名额。
17. **另存一套上游增减计数**。替换、启动失败和 socket 关闭可能嵌套触发清理。独立计数一旦漏减或重减，会影响普通请求的准入。按成员变化使统计缓存失效，活动表仍是唯一依据。

## 6. 关联

- [14](../runtime/14-sleep-background.md) §D4：证据有效性层（`unscheduled` 不再被当作来源事实）。
- [04](../control-plane/04-control-plane-api-data.md)：控制面 REST 与逐实例反代形状（本设计新增一个页面级 WS 端点）。
- [05](../control-plane/05-connection-manager.md)：多来源会话导航与 Remote mux 的客户端契约。
- [09](./09-client-plugin-runtime-loading.md)：客户端插件图与 `plugins/events` 上游。

## 7. 旧节号对照（既有代码/清单引用）

| 旧节号 | 现节 |
|---|---|
| §1 背景与实测证据 | §0「约束（为什么）」 |
| §2 目标与非目标 | §1 |
| §3 设计决策 D1–D7（含 §D4.1） | §2（D 编号不变） |
| §4 契约 | §3 |
| §5 迁移与删除清单 | §3「现行形态（负面契约）」 |
| §6 拒绝的备选 | §5 |
| §7 验证门 | §4 |
| §8 关联 | §6 |
