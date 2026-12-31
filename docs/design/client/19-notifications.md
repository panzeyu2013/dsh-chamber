# 19 · 桌面通知与未读徽标

> 本文是桌面原生通知（会话 complete / ask / request）与未读徽标（Dock/任务栏红气泡）的行为契约。检测端复用 [06](./06-sidebar-enhancements.md) §4 的运行时事实通道（控制面零改动、无新 host 插件、不消费宿主帧）；决策与回执纪律在 core（`packages/desktop/notifications.ts`），呈现腿：macOS = Swift `UNUserNotificationCenter`（[25](../desktop/25-macos-swift-native-shell.md) §7）；Windows = Electron 通知边沿（[design 23](../desktop/23-windows-support.md) §4；[`electron-frozen.md`](../../progress/electron-frozen.md) 登记范围）。设置 = chamber 全局 `chamber-settings.json`（主进程权威），绝不进任何实例的 dsh home（[15](./15-chamber-settings-page.md) D3）；「通知中心/历史/列表」是 [01](../01-overview.md) §4 的移出域，本设计只做壳原生通知这一宿主能力。

## 1. 事实源与术语

- 事实源：06 §4 运行时事实通道（每已挂载 ctx 的 generation-safe runtime producer，上报每会话 `{running, completed, pending}`）；会话标题/来源 label 取 App 聚合（`aggregates[sourceId]` / `server.label`）；goal 三值事实类型单源 = `@dsh-chamber/dsh-chamber-wire/session-state`；窗口隐藏场景见 [14](../runtime/14-sleep-background.md)；设置存储 = 主进程 `chamber-settings.json`（`validatePatch` 白名单）。

**术语**：`complete` = 会话回合结束（壳通道 running→idle 边沿；facts 通道按水位严格前进的候选与 G5 武装栅栏裁决——`completed` 位只驱动完成点/角标，不进通知边沿）；`ask` = pending `'question'`；`request` = pending `'approval' | 'plan-review'`。

## 2. 外部参考（OpenChamber）

外部实现由「服务端事件消费 → 双通道分发 → 设置裁决」组成（服务端组装 `{title,body,tag,kind,sessionId,…}`；桌面形态直调 Electron 主进程、UI 形态经 SSE 广播并带 `desktopNotificationDelivered` 防双发；主进程裁决 `requireHidden && isAnyWindowFocused()`、`Notification.isSupported()`、5s TTL 去重 claim、`activeNotifications` 存活集合；设置在主开关/模式/事件开关/模板）。移植差异：检测改在 chamber renderer（控制面不消费宿主帧）；设置权威在主进程；v1 只做固定文案 + 桌面原生通知（模板/Web Push 不做）；renderer 直接检测边沿 → 一条 IPC 直达主进程（无 SSE 中继）。

## 3. dsh-chamber 设计契约

### 3.1 分层与定位

分层：各实例 dsh 前端 runtime（每来源 ctx）→ 侧边栏插件 runtime producer（06 §4，现成）→ chamberBridge → renderer App 边沿检测与事件组装（`completion-observation.ts`）→ `window.dshChamber.notifications.notify` IPC → 宿主腿（设置裁决 / 去重 claim / 原生通知 / click 回焦 + 推送 `dsh-chamber:notification-open`）→ renderer `openSession`（既有路径）。控制面零改动、不消费宿主帧、设置权威在主进程（15 D3）。

控制面零改动、无新 host 插件、不消费宿主帧（事实来自既有侧边栏事实通道）；设置 = chamber 全局设置（主进程权威），绝不进实例 dsh home（15 D3）。

### 3.2 事件检测与 goal 收敛（renderer，`completion-observation.ts` / `notifications/projection.ts`）

事实源：`chamberBridge.onRuntimeReport`（App 已有订阅）。边沿的唯一现役实现在 `completion-observation.ts`（与完成点状态机——官方 `completionUnread` ∪ 修正臂——并存、互不耦合；完成点带「返回注意力即清」的解除，通知边沿不受解除影响——窗口不在前台（隐藏到托盘/最小化/遮挡/应用失活）时活动来源的当前会话完成也必须通知，见 §3.3 requireHidden）：

边沿类型：`SessionFacts { running?, completed?, pending? }`、`NotificationKind = 'complete' | 'ask' | 'request'`；唯一边沿实现 = `observeSource` → `applyObservationBatch` → `reconcile`（`completion-observation.ts` / `notifications/projection.ts`）。

- `complete` = 壳通道 running true→false 边沿 / facts 候选（水位严格前进 + G5 武装栅栏）；同一 tick 只发一次，重复/迟到按水位与围栏吸收，父会话回合结束但子代理仍运行（G4）时缓行，子代理全部结束后该候选被静默结清（横幅归唤醒回合，§3.5）。
- `ask` = pending → `'question'`、`request` = pending → `'approval'|'plan-review'`：每个新值各通知一次，同值重放与清除不发。

- **N-ctx 读确认偏差（ack，不 patch 上游）**：完成未读的权威仍是宿主读记录位（`sessionStatus` reading records，客户端投影内存；06 §4.1）；chamber 每壳持 mainView retain（会话保活），隐藏壳的 `current` 被官方认作「正在阅读」⇒ 隐藏壳内官方位不武装，且同 Host 的**其它官方客户端**可能被隐藏壳的读确认误清未读。通知链不受影响（边沿仍走运行位；design 06 §4.1/§4.2）；窗内蓝点由修正臂保住；2 壳负向永久测试已落（`packages/dsh-chamber-client-ui-sidebar/test/session-state/n-ctx-ack.test.ts`）。
- **facts-only provenance 的判定输入**：来源没有官方 ctx 上报时（回收壳/从未 boot），`stepArmNow` 与 `reconcileCompletionsNow` 都读 `runtime ?? virtualRuntimeReport(facts 快照)`（`packages/renderer/src/virtual-runtime-report.ts`）；虚拟投影只在有可判 facts 快照时在场，且 `shellReport: true` 只随虚拟批——reconcile 复用的有壳现行报告不带（壳桥首报由 `onRuntimeReport` 自己带），避免同一份壳行被 facts 快照重复声明为新壳报。虚拟批供逐行 running 边沿与 ask/request：完成仍由 facts 候选（水位严格前进 + G5 武装栅栏）裁决——facts 可用时壳完成边沿本就被 `!factsUsable` 门关掉；ask/request 事实 = P2a 镜像行 `pending`，或 P2b 观察者从 `$events` 的 waterfall/cancel 帧只观察出的 `pendingKind`（`approval/request → approval`、`user-questions/request → question`；`agentId` 即 sessionId），观察者永不发 `$events/result`（不替任何客户端结算审批/提问），`running=true` 清待决。壳/running 记忆只在事实载体真正换代时由整代撤回清除；桥面上报撤回（`report === undefined`，facts 载体未换代）只清壳轨——facts 轨与 `prevRunningRef` 保留（§3.5）。
- **首报/撤回即播种（壳轨）与窗口内完成的 facts 轨不丢发**：壳轨 `prev === undefined`（含桥面撤回后的首份壳/虚拟报）只播种不发壳事件——wire 只有 `running` 位，无法区分「窗口内完成」与「窗口内被手动停止」，壳轨不补发。窗口内真正到达的 facts `observed+host` 完成不在此列：facts 载体未换代 ⇒ 观测层的 `factsSeeded`/`factsWatermark` 跨撤回保留，完成仍按「水位严格前进」恰好通知一次（C1；§3.5）。同内容重放不重复（facts 水位吸收 + 壳边沿记忆 + 主进程 claim 兜底）。
- subagent 会话不产生事件（事实通道不含 subagent 行）；父会话归一的 `subagentActivity` 只让完成候选缓行（G4）与驱动子代理计数徽标，不进边沿判定。**「不含 subagent 行」是两条硬门**：P2a 网关镜像在 store 侧只投递身份已由列表事实（baseline/added）确认的顶层行（17 §10.7 S1）；P2b 无壳观察者对仅由 status/activity/waterfall 首建、尚未在任何列表事实出现过的 id 也不建「可投递行」（`identityConfirmed === false`：观察者快照跳过 + `virtualRuntimeReport` 跳过，双保险），基线/added 确认后同拍发布——否则 `added` 丢失窗口里子代理的 status→idle 会合成 host 域 observed 完成并发出真横幅。
- **P3 单入口**：生产裁决的唯一入口是 `packages/renderer/src/notifications/projection.ts` 的 `reconcile(state, observation)`——`completion-observation.ts` 把壳运行时 report 与 facts 快照两条独立通道合并成每 (source, session) 一份可序列化观测；`App.tsx`（facts 轨）与 `use-bridge-subscriptions.ts`（壳 report 轨）都只经 `observeSource` + `applyObservationBatch` 进入（接线锁 `test/wiring/session-authority-wiring.test.ts`），通知组装与 IPC 仍是 App 的单一 `emitSessionNotification` 出口；边沿只有这一套实现。通知路径没有 `usableFacts` 抑制分支，也不存在 App 内第二完成循环。

#### 3.2.1 goal 三值事实与两个门（P1/P2a/P2b）

运行时事实行新增 `goal?: GoalFact | null`（`packages/dsh-chamber-client-core/src/session-row-state.ts` 是唯一类型家）：

`GoalFact = { goalId, revision, phase: 'active'|'paused'|'blocked'|'complete', activation?: 'armed'|'disarmed', updatedAt? }`；字段缺席 = unknown、`null` = 明确无 goal、对象 = 有 goal（类型单源 = `packages/dsh-chamber-client-core/src/session-row-state.ts`）。

- **解析（P1，挂载壳）**：`derive.ts` 的 `parseGoalFact` 读会话行 `projectionValues.goal` 的嵌套形 `{ goal: { id, revision, phase }, roundsStarted, updatedAt } | null`，只保留白名单字段（`objective`/`blockedReason` 永不读取——隐私条）；`revision` 必须是 safe integer ≥1、`updatedAt`（若在）必须是 safe integer ≥0，与控制面 P2a 的 `parseProjectedGoalFact` 及 P2b 的 `source-mux-facts.parseProjectedGoalFact` 同规；键缺席/形状不符 = unknown + warn-once，**绝不折叠成 null**。生产者（`client/index.ts`）按来源代保留最后已知事实（`retainGoalFacts`）：unknown 行回填上一份已知值、行消失即 drop；ctx 重挂/来源指纹变化自然清空。P2a/P2b 的只读 `session/list` 投影提供同一三值（§3.5、17 §10.7）。
- **身份签名**：`runtimeReportSignature` 的行编码必须包含 goal 的全部五个字段（`goalId/revision/phase/activation/updatedAt`），且不得落进 `includeRunning` 分支——activation 是易失缓存，不入签名会被 App 的身份去重冻结在首见值。
- **两个门（刻意不同条件）**：零依赖叶模块 `session-row-state.ts` 是呈现门的唯一出口（`goalSuppressesPresentation`，六面单源）；通知门没有生产消费者——`goalHoldsCompletion` 当前只由测试与文档引用，`reconcile` 在 §3.2.3 的 #5–#8 内联同条件（不 import 该谓词）：`goalSuppressesPresentation(goal) // phase === 'active'（含 activation unknown）`；`goalHoldsCompletion(goal) // phase === 'active' && activation === 'armed'（无生产调用点）`。呈现门更宽（activation unknown 也不得让用户先看到一次假完成，解析为 disarmed 后自愈重现）；通知门更窄（active+unknown 走 §3.2.3 的 unknown-hold，不冒充满足 armed）。`badge-count.ts` 保持零 import，只消费调用方预计算的布尔（§3.2.5）。

#### 3.2.2 activation：事件制（不调用 `goals/get`）

- **唯一来源**是转发事件 `goal/activation-changed`（已在 `$events` 转发 allow-list 内）。侧边栏插件不新增 `inject` 成员：经 `ctx.get('remote')` 访问并 try/catch——未 provide 时 cordis 服务代理会 throw（不是返回 undefined）；订阅失败按 250ms 起、翻倍、上限 8 次的有界重试，耗尽后只 warn 一次并保持 inert（activation 永远 unknown ⇒ 通知层 unknown-hold，绝不伪造 disarmed）。实现里没有任何 `.goals` 访问（源码文本锁，`test/session-state/goal-activation.test.ts`）。订阅就绪时的「重扫」只针对最后一份已观测事实的缓存（没有 activation 读通路，无法凭空枚举在场 active 会话）。缓存有界：`MAX_ACTIVATION_CACHE = 2000`（与 P2a 的 `MAX_PENDING_GOAL_ACTIVATIONS = MAX_SESSIONS` 同值，17 §10.7），超限淘汰最久未更新的一条（LRU：更新已有键 delete+set 刷新保留序，同 P2a），warn-once 并计入 `evictedCount()` 诊断——ghost sessionId 事件洪泛不得无界增长（回归见 §4 `test:sidebar`）。
- **载荷与身份绑定（P1）**：宿主载荷是嵌套 `{sessionId, goal?: {id, revision, activation}}`（pin 上游 `vendor/harness-checkout/packages/goal/goal/src/types.ts#GoalActivationChanged`）。`goal` 键缺席或显式 `undefined` = 宿主明确无 goal：清该会话缓存，值确有变化才 `sync()`；`goal` 非对象、或 `activation` 不在词表 = 形状漂移 ⇒ 丢弃 + warn-once（绝不猜成 disarmed）。`goal.id` 做身份绑定：事件早于投影到达、绑定 id 与当前投影不符时一律保留待匹配，投影追上、id 匹配才应用（activation 永不转移，绝不落到投影里的另一个 goal 上）；边每会话至多一条、新事件覆盖，只随会话离开 report、显式 no-goal 事件、`reset()`/`dispose()` 清除，绑定守卫（`activationOf` 仅在投影 id 匹配时合并）保证它绝不落到别的 goal 上。保留边纪律 P2a/P2b 同规——绑定 id 与基线不符一律保留待匹配、不直接 drop；no-goal 事件只清已知对象 goal、不缓存到 unknown 行、不落到新建行。顶层 `activation`/`armed`/`active` 只是 legacy/test 兜底别名，不是主通路。
- **刷新触发**：running 双向变化、每次 goal 投影变化、`connection/reset`；触发时重扫缓存（会话离开 report / 显式 null ⇒ drop；换 goalId 按上条保留边规则；未绑定边在首个已知投影上落身份；unknown 保留最后已知）；`connection/reset` 整体清空缓存、丢弃死代的订阅并按 attempts 预算重新订阅（新代重获完整预算），且 `sync()` 重报。解析值一旦变化必须 `sync()` 重报——否则 App 的身份去重会冻结 activation（§3.2.1 签名纪律）。
- **禁止 `goals/get`**：宿主该 lookup 的 agent 解析被覆写为 `resolveAgent → resume`，对冷会话等于拉起 agent（写面），违反 17 §10.7「没有任何写面」；且 lookup 已保证 agent live，该 wire 永不返回 `GOAL_AGENT_NOT_LIVE`。
- **unknown 语义（两级 unknown，绝不混同）**：activation unknown（有 goal 对象、相位 active、事件未到）⇒ 完成候选 hold（进 pending 并吸收水位）、已有 pending keep；唯一确定性出口是收到 activation 事件或相位离开 active（刻意代价：宿主重启后 active+disarmed 的会话在收到首个 activation 事件前保持暂存——宁可不打扰，不误报）。goal 事实 unknown（该来源代从未拿到 goal 键）⇒ 无 pending 时按 §3.2.3 #11 fail-open 发中性「会话已完成」；已有 pending 时只吸收水位，既不结算也不 emit。

#### 3.2.3 水平收敛器（状态 / 观测 / 前置门 / 裁决表）

**状态**（`complete-ledger.ts` 的 `CompletionDecisionState`；两级键 `source → session/goalId`）：

账本 `CompletionDecisionState`（键 `source → session/goalId`）：durable 三表 = 身份 `notifiedRuns` / `pending` / `outcomes`（落盘载荷键同此；`notified` 是页内水位表、不落盘，见 §3.2.4）；volatile = `armed`/`armedFloor`/`settleFence`/`generation`/`goalKnown`/`runtimeSettled`（单源 = `complete-ledger.ts`）。

页代 token 不属于账本状态：单源是 `boot-token.ts`（经 `completionIdentity(fingerprint, bootToken)` 进观测层 identity）；账本不读、不存它，`CompleteLedgerOptions.bootToken` 兼容入参已随 beta 线退役（不得加回）。

**观测**（`completion-observation.ts` 每份可序列化、含转移、每会话至多一个候选）：每份观测 = 来源代 `generation`、`running` 三值、`subagents` 三值、goal 三值（`GoalFact | null | 'unknown'`）、可选 `candidate`（`{ kind?, watermark?, evidence: 'shell-edge' | 'facts-watermark', completionSeq? }`；`kind` 缺省 = complete，承载 #12 的 ask/request；`completionSeq` 由完成身份统一的宿主锚继承给出）、`baseline`、`boot: 'same' | 'fresh'`、可选 `factsMemory`（已吸收水位）。边沿所需的 prev 位不在观测里，由观测层 per-session 转移记忆（`shellRunning`/`shellPending`；壳行的 `completed` 位不参与——通道行从不携带它，完成证据只有运行位 true→false 边沿与 facts 水位）承担。running 权威：同代新鲜壳行优先；否则非 stale 且 serviceable 的 facts 行；否则 unknown（不作废、不产生候选）。

**修正 provenance（I3）**：壳行的 `corrected`（侧栏把权威证伪写回官方 store 的标记，随运行时事实通道到观测层）为真时，该行 true→false 不是宿主完成边沿——只有 facts 行携带 host 域 observed 的 `completedAt` 才允许产 `shell-edge` 候选，否则关闭该候选；蓝点仍由修正臂（`completed-store`）武装，UX 不变，其余行不带该字段 ⇒ fail-open。标记生命周期（写回前落下 / 写回或自校验失败撤回 / 租约到期弃标 / 行消失弃标）在纯包 `session-correction-marks.ts` 单测。**已登记边界**：证据判据是「facts 行存在且 observed」，不比较新鲜度——一行在上个回合完成、随后本地停止（facts 该行仍在但过期）时修正边沿仍会产通知（fail-open 侧的错误，不是漏报）。**Rejected alternatives（修正 provenance）**：① 不记 provenance、让修正边沿照发——把侧栏自己的权威写回当成宿主完成，产出假完成通知；② 不做标记，改在观测层比较 store 前后值或 `factAt` 新鲜度——无法区分「宿主完成」与「本地证伪」；③ 把标记塞进 chamberBridge 全局通道——两个 god-file 预算零余量，且它是页内观测 provenance、不是跨包事实。

**stale 壳批（C4-X3）**：壳通道标记 `stale` 时，该批的整体观测在候选生成层关闭 complete 与 ask/request 边沿（stale = 断连来源仍附加的只读事实，不得作运行证据，running 权威也随之降为 unknown）；行记忆照常推进，故 stale true→false 的同一行不凭旧位补发一次边沿；非 stale 的 pending 真变化与新回合照常产边沿。

**观测层状态（D4）**：每来源 `SourceObservationState` 的 `baselineDone` 是 G2 基线与 boot 值闩锁的合并字段：初值 false、每批末尾置 true，`baseline = !baselineDone`、`boot = baselineDone ? 'same' : pageBoot`——`pageBoot` 只到本代首批（含空首帧）。

**前置门**：

- **G1** 观测代际 ≠ 已记录代 ⇒ 整份丢弃（旧代迟到帧不得改状态）。
- **G2** baseline（该来源本代第一份批次，空首帧也算）不 emit：有待结算 pending 时候选可用于水位吸收/静默结清；无 pending 时基线候选直接丢弃。**例外**：延迟位已带更晚完成身份（`absorbedSeq > completionSeq`）且语境属 #13 的三种（goal null / unknown / paused）时，基线也要兑现一次——否则同页 reload 后收尾完成永久丢（#13 的 supersede 出口不受基线门约束，用例 `G4 supersede: a persisted absorbed identity still settles on the first BASELINE observation`）。goal complete/blocked 的首见 outcome 仍走 silent-settle（离线不补发，§3.2.4），supersede 不越过该纪律。
- **G3** unknown 只栅栏对应维度：goal unknown ⇒ 不结算/不 hold（候选照走 #9–#11）；running unknown ⇒ 不作废；subagents unknown ⇒ 不压制。
- **G4** 子代理 busy（仅运行证据，见 §3.5 的 facts-only 修正）⇒ complete 候选延迟：吸收进 pending，不 emit、不 flush、不推进 notified。busy 只延迟、不压制：busy 结束时 goal unknown（#11）/ 已知 null 或 paused（#10）⇒ **静默结清**（`origin='subagent-busy-settled'`：消费 pending、推进水位、arm，无 facts 水位时置 settleFence；**默认不发通知**，例外见 #13 的更晚完成身份）；active/complete/blocked 不在此结清，继续走既有 pending 分支（#2/#4–#6）。**为什么是静默**：可续子代理 settle 时运行时会向父会话投递 settlement 消息并**唤醒**它再跑一轮，那轮 turn 的结束才是用户语义的一次完成；「busy 结束即中性直发」把派出子代理的那一轮（父会话只是转 idle 等子代）当成完成，同一件事必得两条横幅。静默结清不是丢弃：该完成的前半段没有独立语义，横幅归唤醒回合。**已知边界**：父会话不再被唤醒的形态（父 agent 非 ACTIVE/已离线、宿主重启、宿主 teardown、`delivery:'caller'` 的子代理）下这次完成不会再有横幅——那类会话已结束，宁可不打扰也不提前谎报。口径细分（本地/外部 caller 的 catalog 归属）见 §3.5 ①。deferred 结清不受基线门（G2）约束：`deferred:'subagent-busy'` 是 durable 身份，boot=fresh 已在账本构造期丢弃 pending（不会补发离线完成），故基线观测同样静默结清（`baseline` 不参与判定）；否则同页 reload（boot same）后首次观测常是基线，延迟 pending 会永久滞留。非 deferred 的基线行为不变：goal unknown 只保留待下一份非基线观测、已知 null/paused 按 #3 静默结清（离线不补发）。延迟标记只在新建 pending 时采纳——已有 pending 保持自己的身份（目标 hold 不得被一次 busy 改写为可结清的延迟）。
- **候选的完成证据（RC-2 收窄）**：facts 候选只认 host 域、`observed` 的 `completedAt`（`factsCompletionOf`）——`completionWatermark = max(completedAt, updatedAt)` 是内容水位（记忆/围栏用），把 `updatedAt` 的活动前进也算成更高水位；候选若用它，「一条老完成 + 新活动」或权威运行位抖动就会被重提成一次新完成（实测假通知的形状）。observer 域的 `reconstructed` 时刻不在 host 域（不作完成证据：不发通知，也不产生完成点），同样不作证据。
- **候选的可判性门**：候选门是逐观察 provenance，不是快照级 liveness。`factsCompletionOf` 非 undefined 已证明这一行是 host 域、observed 的 `turn/end`——事件型证据自带判别符，`verdict !== 'ok'` 只说明「此刻问不到宿主」，不能推翻一条已经读到的完成；把它当快照门会让窗口内已观察到的完成必须等恢复批才发。因此 `completion-observation.ts` 在 `usable=false` 时仍读原始行产候选，并加一道新鲜度门：该行水位必须严格新于「本批之前已见水位」（`factsSeenWatermark`，含被 I1 挡下未吸收的行）——否则它只是上一轮读过的旧完成（播种批/I1 未吸收行），语义仍是壳边沿（无水位候选 + 围栏）。状态型证据不受影响：running 位权威仍按 `factsUsable` 走；`factsContradictsIdle` 反证守卫按原始行的最后已知运行位判（降级窗口亦然，W2）——状态是「现在如何」的主张必须由活着的通道背书，事件是「发生过什么」。
- **完成身份统一**：同一物理完成在两条轨道上产出同一个 `host:turn/<seq>`：facts 候选带 `lastTurnEnd.seq`（§3.2.7 ⑧）；壳完成边沿在原始 facts 行带新鲜 host 域 observed 完成时继承同一个 seq（`shellEdgeCompletionSeq`），同批 facts 已用带锚候选发过该完成时壳边沿不再重复发。继承必须过两道门，缺一即漏发：① 完成水位严格新于「已见水位与已消费水位的较大者」——已读过或已消费的旧锚属于上一轮；② seq 严格大于已消费的最高 seq（`lastAnchoredSeq`；新鲜锚在场即记账，未成边沿也消费）——行没有前进时不得复用同一个宿主事件序，否则两轨身份相等、身份门按「已显示」吞掉真实新完成。拿不到任何 host 判别符时，身份层绝不再退化成同会话共享常量（`constant` 分支已删）：改用页内事件 nonce（与 ask/request 同形）——共享常量会让两次物理完成共用一个 outbox key 与一条 durable receipt，第二条被宿主按「已显示」静默吞掉。**两种身份的分工**：outbox 行身份（journal 键与宿主回执 eventKey）与 durable `notifiedRuns` 里的身份不是同一个值——后者取投递载荷携带的 host 域判别符（`host:turn/N` 或水位 id），因为行可以先无锚入队、事后被 `associateCompletion` 补上锚；写行身份（nonce）就永远不会被后续 facts 观察命中。**残留边界**：无锚完成在两条轨道上身份不同（页内 nonce vs 水位/宿主 seq），跨通道最坏一次重复（与 §3.2.7 ⑥/⑦ 同源）；同一无锚边沿跨页重放也会得到新 nonce（行内无身份可回解，durable receipt 是唯一网），同样最坏一次重复、绝不漏发。候选门与完成身份统一对 P2a/P2b 是源无关的：gateway 镜像解析同样投影 `lastTurnEnd`。
- **G5** facts 候选的水位必须相对 pending 吸收位与已通知位严格前进；壳候选已被 armed ⇒ 无候选（同一次完成的延迟 completed 边沿不得再出）。无 pending 且壳已 armed 的 facts 候选按 `armedFloor` 分界（armSession 在 arm 时记下该次消费的 candidate/notified 水位上界，易失轨、与 armed 同拍清理）：水位 ≤ 界 ⇒ 同一次完成的重复上报，不 emit、单调记水位（防止重新 running 解除武装后重提旧完成）；水位严格更高 ⇒ 新完成，照常消费并 emit（`consumeCompleteCandidate` 顺带把界推进到本次消费水位）。没有水位界的旧无界入口（`setArmed`）保持原汇合语义。这条界是无 running=true 解除武装出口的 facts-only 来源不被首次 arm 永久吞发的边界。**恢复批重播种**：复位谓词 = 本批显式携带 facts 输入、`usable=false`（stale/degraded/serviceable=false）且来源级易失旗标 `shellCompleteSinceFacts` 为真——该旗标是「自上次可用 facts 批以来，壳轨确实消费过一次无水位完成」的单义证据（只在 **facts 不可用/缺席批** 置位：可用批里的静默结清走下文第五处播种补偿，两种补偿互补、互不重复），由 `applyObservationBatch` 依 reconcile 结果判定（`complete` 通知**或** G4 静默结清 `subagent-busy-settled`，且本次新置/覆盖 `settleFence`）。静默结清必须计入：壳锚定 pending 没有 watermark，结清只能置栏；不登记证据时恢复批不会重播种，被栏守卫的同一完成会按 rule ③ 再报一次——横幅只是推迟而不是消失；

  任何可用 facts 批清位，纯壳批（facts 输入缺席）既不清位也不复位，不可用批在批首按既有旗标复位、在批末按含本批置位的旗标由 `applyObservationBatch` 幂等补做。「壳轨在场 / `shellSeeded`」不再是复位条件（COR-1 收窄）：壳轨首报只播种、仅 stale（C4-X3 无 complete/ask 边沿）、会话只在 facts 行——三者都没有壳通知可吞，复位会把从未通知过的 observed 水位当播种吸收（永久丢发）。复位时只有确实复位了已播种状态（`factsSeeded` 本为真）才挂 `factsReseedPending`；从未播种来源的恢复批仍是本代首份可用批次，按 G2 对全体会话播种。恢复后的首个可用批只在 `factsReseedPending` 下对「确实通知过」的会话重新播种（per-session `shellNotifiedSinceFacts` 为真者吸收水位、不产候选），其余会话照常按水位严格前进通知——复位不得株连从未通知过的 facts-only 会话；不可用窗口内壳轨已通知的完成，facts 追平时水位会严格前进，不重播种就会以「已播种 + 水位前进」产出候选而二次通知。

**12 条裁决表 + G4 结清（#13）**（`reconcile` 逐条实现；每份观测都跑 pending 结算，不依赖跳变帧）：

`reconcile` 的 13 条裁决（`notifications/projection.ts` 单入口实现；每份观测都跑 pending 结算，不依赖跳变帧）：
- #1–#6 pending 结算：running 权威 = running → 作废；goal 已知时 complete/blocked → flush、paused/null/goalId 变化 → drop、active+disarmed（非基线）→ 中性 flush、active+unknown/armed → keep；
- #7–#11 无 pending 的候选：goal active+armed/unknown → hold（吸收水位 + arm）；goal complete/blocked 与 disarmed/paused/null → emit；goal unknown 本代 → fail-open 中性 emit；
- #12 ask/request 直通 emit（仅受 G2 播种约束）；#13 G4 延迟 pending 结清：goal unknown/null/paused ⇒ 消费 pending、推进水位、arm、无水位置栏；**有更晚完成身份（`absorbedSeq` > `completionSeq`）⇒ 兑现一次通知**（身份取更晚那条 `host:turn/<seq>`，disposition `flushed`），否则静默（disposition `dropped`）。goal active/complete/blocked ⇒ 继续 #2/#4–#6（目标 outcome 的 flush 照常发，标题按 outcomes 一次性身份）。
- 水位/围栏（settleFence）与恢复批重播种语义见本节下文；账本 durable/volatile 形状单源 = `complete-ledger.ts`。

- **每份观测可产两条通知**：ask/request 直通与 pending 结算不互斥——`reconcile` 先按「无 complete 候选」跑本体（含每份观测的 pending 结算），再直发 ask/request，回执携带有序 `notifications`（结算通知在前、直发在后；标量 `notification` 为结算优先、否则直发）。否则 hold(g1) → 观测（目标 outcome + ask）会只发 ask，pending 要等下一份观测才 flush，期间撤回即丢一次。

**水位与围栏**：候选并入已有 pending 时 `pending.watermark = max(...)`，入场时刻 `at` 不被刷新（pendingAge 语义）；flush 水位 = `max(pending.watermark, goal.updatedAt)`；`notified` 单调只升。**settleFence（A2/A3-3/B3-1 边界化）**：每次无 facts 水位的消费——壳候选 #9/#10/#11 直发、无水位 flush（#2/#4）、无水位 G4 静默结清（#13）、基线/首见 outcome 的静默结清无水位路径——为该会话置一次性栏 `{ boundary, seededSince? }`，`boundary` = 置栏观测当时该会话已吸收的 facts 水位（`observation.factsMemory`，不可知 = 0）。栏对 facts 候选的裁决按序：① `W ≤ boundary`（含 `W == boundary`）⇒ 必为被守卫的同一完成，吞并推进 `notified`；② 否则 `seededSince !== undefined && W > seededSince` ⇒ 播种只到 ≤ boundary，这是被守卫完成的首次上报，吞并推进 `notified`；

③ 否则（严格高于 boundary 且无播种补偿）⇒ 真正的新完成，清栏放行正常裁决。壳候选（无水位）遇栏 ⇒ 吞并清栏（延迟到达的同一次壳完成不得双发）。栏无论如何都在一次裁决后清除（一次性）；running=true（#1）与撤回/遗忘/剪枝（withdraw/forget/forgetSessions/prune）同样清栏。**播种补偿（`fenceSeeds` / `seedSettleFence`）**：`observeSource` 把「facts 播种 = 对同一完成的等价消费」的会话与吸收水位列入批回执 `fenceSeeds`，`applyObservationBatch` 逐会话交账本裁决——seededWatermark > boundary ⇒ 清栏；否则 `seededSince = max(旧值, seededWatermark)` 并保留（其后首条严格更高的候选按 ①②吞一次）。覆盖四处播种：本代首份可用 facts 快照（`factsSeeded` false→true 的播种批）、重现会话带可用 facts 水位行的播种、`factsSeedPending` 消费的首个真正吸收 observed 水位的 facts 行、以及下一条的恢复批（C4-X2）。

**恢复播种批的第四处（C4-X2）**：恢复批里没有可吸收 observed 水位的在场会话也登记播种（watermark = 播种前 memory 水位），两种形态都算：(a) 行在场但 `completedAt` 非 observed / 无水位行（在途快照）；(b) 行带 observed 水位但被 I1 挡下（running 权威 = running，本批不吸收）。**实现边界**：facts 行完全缺席、会话仅经壳行在场的形态同样按「该会话本批无可用水位」登记——有栏则其后首个严格更高的 observed 水位按 ②吞一次，无栏是 no-op（`seedSettleFence` 无栏即返回），正常新完成不受影响。语义是「被栏守卫的完成尚未在 facts 侧出现」；不这样做时，壳轨无水位 emit 置下的栏会吞掉播种之后真正的新完成（且栏自清，该新完成永久漏发）。**可用批静默结清的第五处（B1 闭环）**：静默结清发生在 **facts 可用**批时没有「恢复批重播种」可依赖，`applyObservationBatch` 在该批 reconcile 之后对新建的栏补记播种补偿（`seedSettleFence(sourceId, sessionId, observation.factsMemory ?? 0)`，C4-X2 同口径）——栏的 `seededSince ≤ boundary`，被延迟完成的迟到 facts 水位按 rule ② 吞一次（否则它按 rule ③ 被当成新完成，派发轮提前一条 + 唤醒轮一条，即重复）。前提是「真正的新回合会先有 running 帧」（`running=true` 按 #1 清栏）；该前提失效时见 §3.5 ⑨。只置旗标/不复位播种位的旧路径不变：不可用批仍由 `applyObservationBatch` 在批末复位 `factsSeeded`。

**同批清栏豁免（`ReconcileOptions.keepFence`）**：`applyObservationBatch` 对同批登记了 `fenceSeed` 的会话向 `reconcile` 传 `keepFence:true`，该批 #1 running 权威跳过 `settleFence` 清除（播种补偿与本份观测同批落账，清栏会让它整条失效）；

豁免只覆盖清栏——pending 作废（结清 `notified` 后 drop）与解除 armed 的 #1 语义不变；缺省参数/单独重放同一观测时没有该选项，仍按 #1 清栏。**I1 契约（running 权威不吸收水位）**：running 权威 = running 的观测不得消费 facts 水位记忆——不推进 `memory.factsWatermark`、不把水位吸收进 pending，facts 候选保持可重提（两通道可能相差一个 commit：facts 已报完成、壳仍停在上一回合 running，此刻 #1 早退丢弃候选；若已推进水位，壳追平 idle 后同一候选永不重提 ⇒ 丢发）。真正的新回合以更高水位覆盖它；相邻 C4-X2 播种块对「被 I1 挡下的水位」只登记围栏播种补偿，不改这条不吸收契约。**结算守卫**：flush/drop 前若 `notified ≥ pending.watermark` 视为已消费，直接 drop（TL3 崩溃重放闭合）。

`reconcile` 幂等（INV6，精确边界）：complete 候选的幂等由候选消费保证（facts ⇒ notified 单调前进；壳 ⇒ armed），相同 complete 观测重放不产生第二条通知；ask/request 的幂等不在 `reconcile` 内——由观测层 `observeSource` 的壳边沿记忆（`shellPending` 同值不产生候选）承担，生产唯一接线即该入口：直接重放同一份 ask/request 观测会再发一条。幂等另有批序前提：成立需「批序无中断、不重放旧批」——生产唯一接线即时消费每批，跨批易失状态（`settleFence` 等）只按当前批推进；若在一份 running 批之后重放更早的批，同一完成会被再 emit 一次——该重放形态在生产接线之外（§3.2.7 跨批边界），不可达。

#### 3.2.4 交付契约（重载存活、离线不补发）

- **页代 token**：`sessionStorage` 键 `dsh-chamber.boot-token.v1`（`boot-token.ts`）——同 token = reload（保留 pending/outcomes），缺失/坏值/新进程/新窗口 = fresh（丢 pending 并 loud；身份 `notifiedRuns`/`outcomes` 仍 durable，页内水位 `notified` 不落盘）；storage 不可用降级内存 token 并判 fresh（宁多丢一次 pending，不打断启动）。
- **结算点**：每 (source, session) 本代第一份带已知 goal 事实的观测（首份批次、含空首帧，即基线 G2）：结论已定（complete/blocked ⇒ 静默结清并记 outcomes；null/paused/goalId 变化 ⇒ 静默 drop）一律不通知；goal 仍 active 时按 activation 分出口——armed/unknown ⇒ pending 继续 keep（#5/#6），例外 #4：非本代基线且 activation 已 disarmed 且已有 pending ⇒ 立即 flush 中性「目标未继续运行」一次并 arm。离线「完成 + outcome 已发生」⇒ 首份已知 goal 事实即 outcome/null ⇒ 静默结清、不补发。G4 deferred 的**静默结清**不受结算点与基线门约束（§3.2.3 G4/#13）。
- **落盘**：pending 每次变更（hold/吸收/结清/清）经 `dsh-chamber.notifications.v1`（`notifications/store.ts`，键值 `{v:1, notifiedRuns, pending, outcomes}`）的 `pending`/`outcomes` 增量持久化，与身份 `notifiedRuns` 同一次写；载荷键只含 `notifiedRuns`/`pending`/`outcomes`（页内水位 `notified` 不落盘）；旧持久面一次性迁移自 `dsh-chamber.unread.v4`/`.v2`（取通知三表、删旧键；`v5` 影子键一并清理）；flush、撤回、会话消失与 `voided`/`dropped` 立即排盘（`persist(immediate=true)`；TL3：1s 节流窗口内崩溃重放不得复活已作废 pending）。变更检测 = durable `pending`/`outcomes` 的写时复制引用 + 投递结算对 `notifiedRuns` 的显式 `schedulePersist`（页内水位 `notified` 不是落盘证据；durable 半的纯水位吸收也必须落盘，而非只按 disposition）。**immediate 经微任务合并**（F28，`notification-store.createNotificationSaveCoalescer`）：同 tick 多次 immediate 合并成一次全量落盘（`request()` 只排一次微任务，落盘时读最新内存权威——只推迟写、不改内容），避免一波 `voided`/`dropped`/`flushed` 各做一次全量 prune + stringify。**关键路径同步 flush**：`pagehide`/`visibilitychange(hidden)`/unmount 调 `flush()`（取消待办微任务并同步落最新状态，无待办也落一次）。
- **pending 的 durable 字段**：`deferred`（`'subagent-busy'`）与 `absorbedSeq` 都是逐字段持久化 + sanitize 白名单字段，非法值只丢该字段、绝不整条丢弃（`at` 才是条目成立条件）。丢了 `deferred`，同页 reload 后既无法结清、又可能被 #3 静默 drop；丢了 `absorbedSeq`，reload 后已到达的收尾完成会被静默结清（0 横幅）。
- **重载存活纪律（disk-seeded 剪枝门）**：App 首帧同步载入 `notifications.v1` 三表，而权威远端 roster 是异步事实（桥就绪 + `instances_get` 往返）。durable 剪枝（通知账本三表 `prune`、native 投递 journal 的来源收敛、修正臂表 `completedStore.prune`）必须门控在权威 roster 已结算（`remoteRosterSettled`）之后；未结算不得剪枝、不得落盘，否则会按只含 local 的 live 集合把远端 durable 表在首帧写盘删除（不可恢复）；结算那一拍重跑剪枝 effect，易失轨不在此门内。**无桥形态（F11）**：`durableUnreadPruneAllowed` 把桥面 `'absent'`（500ms 探测预算耗尽仍无 `desktopSsh`，浏览器/dev 直开）视同已结算放行（无远程来源，`live={local}` 即完整权威集合）；预算内缺席（`'pending'`）与有桥未结算同样关门。**探测长尾**：500ms x 5 预算耗尽后降频 30s 继续探——`'absent'` 判定与剪枝门语义一字不变，只把「迟到桥」的采纳延迟上界收到 30s（否决「预算耗尽即永久停探」：迟到挂载的 `desktopSsh` 此后永不被采纳，且剪枝门已在「无桥」错觉下删过远端 durable 表）。

  **注册表加载降级（F13）**：`refreshRemotes` 先 invoke 只读健康通道 `desktop_ssh_instances_health`（载荷 `{degraded, reason?, rosterIncomplete, droppedCount?}`，契约见 [05](../control-plane/05-connection-manager.md) §7.4）：degraded 时空 roster 不是权威——不安装、不置结算位、warn-once，且 `durableUnreadPruneAllowed` 把 degraded/rosterIncomplete 作同档优先否决维（含 `'absent'` 防御性组合）一律关门；注册表成功加载或 authoritative `save_connection` 原子重建后健康位清零再正常收敛（compensation 回滚不清零、降级期回滚写只改内存不落盘、重启仍 degraded，直至 authoritative 保存治愈）。**roster 行级丢弃（V5-A）**：解析成功但条目被丢（`validateSpec` 拒绝、null/非对象、重复 id 首胜）⇒ 健康位报 `{degraded:false, rosterIncomplete:true, droppedCount:N}`（旧生产者缺字段按 false/0 读）；renderer 只走 **partial 提交**：合法行照常可见（新来源 id 安装并激活，已确认行与身份保留，同 id 新指纹只作候选），但不结算、不退役、不缩 live、不删 durable pending，该维同样关死四类剪枝且 incomplete 期间 compensation 回滚跳过落盘；

  一次无丢弃成功 load 或 authoritative 重建后清零，剪枝 effect 下一拍收敛（partial/完整快照的提交契约见 [05](../control-plane/05-connection-manager.md) §7.4）；诊断单源 `rosterIncompleteDiagnostic`、warn-once。**健康探针不可用**（旧桥缺 `instances_health`/invoke 抛错）同走 fail-closed：不安装、不置结算位、不折叠成 degraded，按可区分诊断 warn-once。**已知边界**：同页 reload 后观测状态为空表，`forgotten` 只对本代观测过的会话产生，两通道皆缺席的历史会话不触发 `forgetSessions`，其 durable pending 留到下次 boot 年龄卫生或来源级 `prune`（§3.2.7 ③）。
- **卫生上界**：加载时丢弃 `at` 超 7 天的 pending 并 loud（`PENDING_MAX_AGE_MS`，是卫生上界而非判定计时器）；**内存与落盘同界**（每来源 500）：durable 三表：`notifiedRuns`/`pending` 按首次插入序保留尾部，`outcomes` 按水位降序（同水位 goalId 升序）重排（与 `pruneNotificationPayload` 同规，`notifications/bounds.ts` 单源）；页内水位 `notified` 仅页内使用、同界但不落盘。`loadNotifications` 对 v1 载荷只裁内存、不写盘（避开首帧写与 roster 剪枝门）；flush 后内存三表与盘载荷**内容一致**（load 的 sanitize 会把 pending 字段序规范化，故首次 reload 后的再落盘可能规范化一次、其后逐字节稳定——reload 幂等按内容判）。
- **撤回与遗忘（按 provenance 分域，C1）**：① 桥面上报撤回（`use-bridge-subscriptions` 的 `report === undefined`，壳重连/重 boot；facts 载体未换代）只清壳轨：观测层复位 `shellSeeded` 与每会话壳运行/待决位，账本整体不动——armed/armedFloor/settleFence/pending 是跨通道的去重与结算守卫，清任何一个都会让窗口内追平的同一完成二次通知；facts 轨 `factsSeeded`/`factsWatermark`/`factsReseedPending` 与修正臂 `prevRunning` 原样保留（窗口内 observed+host 完成恰好通知一次；虚拟接管按 facts 逐行边沿武装蓝点）。② 事实载体真正换代（gateway facts teardown / mux 观察者 teardown / aggregate notReady 删 runtime / 观测状态删除）才走整代撤回：清该来源 armed + armedFloor + pending + settleFence + goalKnown + runtimeSettled 并删观测状态（结算点记忆与会话身份同拍作废，恢复后首份已知 goal 事实重新成为结算点；恢复后首份观测不补发窗口内完成），`notifiedRuns`/`outcomes` 保持 durable（页内水位 `notified` 不落盘），reload 不清。会话级 `forgetSessions` 清该会话 armed/armedFloor/settleFence/pending/goalKnown/runtimeSettled（durable 身份不清）。

  ③ `forget/prune/归档/removed` 按既有作用域收敛（来源退役 `forget` 连 durable 表一并删）。**会话级遗忘**：会话从在场集消失时同拍清 armed + armedFloor + settleFence + pending + goalKnown + runtimeSettled（`notifications/projection.ts` 的 `forgetGoalKnown`）并进入 `forgottenSessions` 重现播种集（FIFO 上界 500，`FORGOTTEN_SESSION_LIMIT`）。**重现播种完整规则**：重现批不产候选、facts 水位记为已见；重现批无可用 facts 水位行（通道不可用/行缺席/非 `observed`）的会话挂 per-session `factsSeedPending`，其首个真正吸收 observed 水位的 facts 行只播种后清除——行已可用但 `completedAt=null`/非 `observed` 不清待决位（A3-1：否则下一行会以「已播种 + 水位前进」二次通知）；之后严格前进的水位/新壳边沿照常通知。

  **已知边界（有界优先）**：同来源在记忆窗口内遗忘超 500 个会话时 FIFO 淘汰最旧键，被淘汰者重现不再播种，极端 churn 下「先壳边沿、facts 后到同一完成」可能重复一次壳边沿通知——不做无界水位缓存，已接受登记。
- **观测状态删除 = scoped withdraw（FINAL-C/F30）**：App 从观测表删来源（不在 `live`）时同拍 `withdrawObservationState`（易失轨，不随 durable 剪枝门关门）；若不同拍清账本，重建新代（`freshState`，代际从 1 重算）首个 outcome 会拿旧 watermark flush 旧 pending。**取舍（删除边界）**：scoped withdraw 只清易失轨；durable pending 的删除只属于**真正的载波换代**——断连后的整代撤回（§3.5 与上条②）、事实源退役（gateway facts teardown / mux 观察者 teardown / aggregate notReady 删 runtime）、以及权威完整快照里的同 ID 换代退役。**部分/降级注册表答案不删除 durable pending**：V5-A 的 partial 提交与 degraded 答案不缩 `live`、不退役、不结算，因此既不触发 scoped withdraw，也不触发 durable 剪枝；被丢弃来源只是暂时不可见，重新出现在完整快照后由同一代继续观测。有 pending 被清时必须排一次落盘（否则旧 pending 从磁盘复活，页重载后以旧水位 flush）。
- **在场集定义（原始通道行键）**：在场 = 壳行键 ∪ facts 原始行键（非可用/过滤后的 facts 行）。通道不可用/stale/degraded 只降该维度为 unknown，不得当作会话缺席——否则断连会把 held pending / armed / settleFence 当遗忘清掉（`factsChannelRows` 与 `factsRows` 的分界；通道判定见 §3.5）。

**Rejected alternatives（partial roster 与 durable pending）**：① 直接信任 partial 显示清单并按其剪枝——行级丢弃被读成退役，scoped withdraw 与 durable 剪枝会删除待结算 pending 与旧 run 身份，随后完整快照也无从补发；② 为 partial 建立跨消费者共享的候选状态并持久化——候选生命周期需要新的持久 schema 与每消费者协议，收益不及「只有完整快照才提交」这一条不变量；③ 新增单次 IPC 快照以同时拿健康、清单与注册表代际——preload 面冻结、sidecar 新通道需白名单与用户裁决（[electron-frozen](../../progress/electron-frozen.md) §5），且单次快照只消除两次读取之间换代表这一竞态、不改变 partial 快照的权威性判定；现行实现以 health/instances 两次读取 + renderer refresh 世代校验保证同一读取对不换代表（契约见 [05](../control-plane/05-connection-manager.md) §7.4），单次快照作为后续可选项记录；④ 只在 facts teardown 撤回域打补丁——partial 仍覆盖 owner 指纹，通知泵按新指纹 mismatch 丢弃旧 outbox 条目，完整快照的退役差分又看不到换代边沿，durable pending 与旧 run 身份仍会丢；必须让 partial 不提交身份、不退役，pending 才能跨 partial 窗口存活。

#### 3.2.5 消费面（通知唯一出口 + 六面单源）

- **通知**：唯一组装/发送出口仍是 App 的 `emitSessionNotification`（`kind = 'complete'`），由 `notifications.onComplete` 开关管辖（目标标题不新增开关）。标题身份：`session-completed` → `notification.sessionComplete`（「会话已完成」）、`goal-completed/goal-blocked/goal-stopped` → `notification.goalCompleted/goalBlocked/goalStopped`（zh/en，`renderer/src/locales.ts`；`frame-locale` 用例钉住 key 与调用点）。ask/request 文案与 goal 无关。`notifications.onComplete` 是全部 complete 类通知（含目标标题）的总开关。**刻意分叉**：goal 转 `paused` 后呈现门不再压制（完成未读出现）而通知按 #3 drop——呈现与通知的门本来就不是同一个。
- **六面单源**：`packages/dsh-chamber-client-core/src/session-row-state.ts` 的 `sessionRowState` 是唯一派生源，六面全部由同一结果派生——`server-section-session-state.tsx` 的 `sessionRowPresentation`、`ServerSectionRows.tsx` 的 `data-chamber-session-state` / `data-chamber-state-source` 仪表属性和可选 `data-chamber-goal-active`、`ServerSectionSearch.tsx` 的搜索结果行、`todo-attention.ts` 的待办条目、以及徽标计数（徽标另加 §3.7「归档行排除」的 id 集）。`goalSuppressesPresentation` 生效时 `state` 必须落 `running`/`none`——不得为 completed；`suppressedBy` 区分 `'goal'`（activation 已知）与 `'unknown'`（activation 未知）。
- **M5（已知分叉，留作后续收敛点）**：待办区的阶梯（`todo-attention.ts` 的 pending-before-completed 分支序）与其它五面共享同一组谓词（`goalSuppressesPresentation`/`subagentActivityOf`），但分支顺序不共享——`sessionRowState` 只表达单读数（pending > 子代理 > 运行 > completed/none），直接改由它派生待办条目会把「pending kind 开关关闭时不得回退 completed」的 no-fallback 语义藏进分类器（它不掌握逐 kind 开关）。现状两处等价、用例各自钉住；收敛留作后续。
- **徽标**：`badge-count.ts` 保持零 import，只消费调用方预计算的 `presented` 布尔（行脸的 `completedVisible`，含 pending/运行/子代理/goal/stale 全部呈现门）与投影同一出处的归档行 id 集；`use-badge-count` 传入合并后的 runtime（通道 ∪ 修正臂 ∪ facts overlay ∪ stale）与聚合投影的运行中会话集，与 `sessionRowState` 同拍（INV7）；断连/stale 来源的残留计数不算「在跑」（§3.7）。归档行按同一排除集不计（§3.7）。
- outbox 按来源 id、来源指纹和会话 id 索引尚待结算的完成条目。facts 批次只查询本代来源的候选。候选归属和稳定投递身份由 outbox 裁决。 [证据关联](../../../packages/renderer/src/notifications/outbox.ts)
- **独立计数**：收敛器的 `held/flushed/voided/dropped/deferred` 与 `origin`/`pendingAge` 是独立诊断计数（`notifications/ledger.ts`），与主进程 `sent/suppressed/skipped` 回执账本互不替代；实机正对照读 `held ≥ 1 && sent == 0` 这类判据（§4）。

**Rejected alternatives（I-12 谱系压制）**：① 只给 facts 行补 lineage 计数、消费面仍忽略（或在认证位缺席时读作 idle）——列表不完整/断连时会把「无法证明子代理结束」误报成完成；② 让认证位缺席一律 busy——watcher 来源（无谱系通路）会永久抑制完成。故只对保留谱系表命中的行 fail-closed busy，其余保持 presence 语义，且认证一旦失效（载波/基线丢失、换代）立即回收判 0 资格。

#### 3.2.6 Rejected alternatives（goal 层）

1. `goals/get` 播种 activation：冷会话 resume = 写面，且错误码前提不成立（§3.2.2）。
2. 常驻 `session/control` 流：基线只含 attached 会话、全投影隐私/流量越界——改走只读 `session/list` + `$events`。
3. unknown 重试耗尽后自动判 disarmed：会假报「目标未继续运行」；unknown 唯一出口是事件或相位变化。
4. 目标标题随相位长期重放：complete/blocked 投影会持久保留、每次普通完成都重播目标标题——由 outcomes 一次性身份闭合。
5. 通用 debounce 作主机制：goal 续跑不是频域问题，压制需相位/身份而非时间窗。
6. 只修通知或只修呈现：两门刻意不同（呈现门更宽），只修一侧留假完成或假通知。
7. 让 `session-state.goal` 成 required capability：旧 gateway/桌面须保持可用，只能可选宣告（17 §10.7）。
8. 为 goal 通知新增 kind/设置开关：沿用 `complete` 与 `onComplete`。
9. 改上游 status 位或复用 `completed`：上游事实权威不可由 chamber 改写。
10. pending 延迟全部完成通知：会让普通来源失去即时性；压制须由 goal 身份/相位触发。
11. 蓝点不武装（只在通知层压制）：呈现/待办/徽标会与通知分叉；改为蓝点照常武装、六面同一呈现谓词压制（§3.2.5）。

#### 3.2.7 开放项与已知边界

- **只读 activation 读**：上游提案或 chamber seed 插件（替换 §3.2.2 的 unknown-hold 静默窗口）（未实现的上游提案，登记在 TODO A 类；生效面见 design 19 §3.2.2）。
- **实机验收**：打包态实机判据见 §4 与 [`gui-acceptance-checklist.md`](../../checklists/acceptance/gui-acceptance-checklist.md)。
- **侧边栏 goal 指示与 schedule/job 续跑扩展**：收敛器只做压制/标题/六面一致；续跑类来源（schedule/job）不在输入内（范围决策见 design 19 §3.7 与 design 06 §8）。

**已知边界/取舍（契约）**：① 无桥形态剪枝门视为已结算（§3.2.4）。② ssh-instances 注册表损坏不剪远端 durable 键（degraded 期间不剪不落盘、补偿写不落空表、重启仍 degraded；契约见 05 §7.4 与 §3.2.4）。③ reload 时两通道皆缺席的会话无 forget 事件：`forgotten` 只对本代观测过的会话产生；历史缺席留到下次 boot 的 7 天年龄卫生或来源级 `prune`（重现则按播种消费）。④ silent-settle 无水位 pending 仍置栏（保守）：基线/首见 outcome 静默结清在 `pending.watermark` 缺席时同样置栏（boundary = 当时已吸收水位）；只吞同一次完成的下一条 facts 候选，不改「离线不补发」。⑤ P1/P2a/P2b 保留边纪律统一：三路一律「绑定 id 与投影/基线不符时保留待匹配」；P1 边每会话至多一条、新事件覆盖，只在会话/行离开、显式 no-goal、`reset()`/`dispose()` 清除；P2a（17 §10.7）/P2b（§3.5）同规；

第三 goalId drop 出口与 `awaitingBaselineOf` 不存在。⑥ **跨批围栏重复**：facts 不可用期壳边沿通知并置栏（boundary=0）→ 新回合 running 观测在另一批先到、该批无 `fenceSeed`，围栏按 #1 清掉 → facts 恢复批的 C4-X2 播种登记无栏可依（no-op）→ facts 侧迟到的被守卫完成水位按 rule ③ 判成新完成再通知一次。用例 `completion-observation.test.ts` 的 `KNOWN-BOUNDARY(C4-X2 cross-batch)` / `(I1 fence cross-batch)` 各钉 2 个物理完成 / 3 条通知；主进程 5s 去重 claim 键为五元组（§3.3），两条投递身份 eventKey 不同故不被吞。本项只在完成无锚时成立（facts 行缺席或只有已见旧行）；一旦原始行带新鲜 host 域 observed 完成，壳边沿继承同一 `turn/end.seq`，两轨身份相等、不再重复。⑦ **facts 输入缺席（纯壳批）不触发复位补偿**：来源已有可用 facts 批 → 某批 facts 输入缺席（与显式不可用不同）→ 壳轨 emit 无水位 complete 置栏（`shellCompleteSinceFacts=true`，但无「不可用窗口」可复位）→ 恢复的首个可用批因 `factsSeeded` 仍真而是非播种批、不登记 `fenceSeed`/`seededSince` → facts 侧同一完成水位高于栏 boundary，rule ③ 放行 ⇒ 同一物理完成双发（claim 键各带 eventKey，5s 去重不吞）。

与 ⑥ 差别：⑥ 的栏被跨批 running 清掉，本项栏还在、只是恢复批无从补种。**G4 变体（同缺口）**：纯壳批里的 G4 静默结清同样只置 `shellCompleteSinceFacts`、不会被批末复位（复位只认显式 `factsUnusable` 批），恢复批同样是「非播种批」——当前不可达（`factsSeeded` 后 facts 缺席只来自 `dropSession`，两条路径都成对 `withdrawSource` 删除观测状态；`applySessionFacts(undefined)` 无生产调用者），注释与实现按「显式不可用批复位」口径写。修法与影响面属本节已知限制。有锚完成两轨身份相等；无锚完成改发页内 nonce——失败方向固定为「最多一次重复」，不再有共享常量身份造成的静默漏发。⑧ **运行身份的生产者**：facts 完成候选携带宿主 `turn/end.seq`（`factsRow.lastTurnEnd.seq`，非负安全整数才带），运行身份因此可产出 `host:turn/<seq>`（`notificationIdentityOf` 的 `host-turn` 分支）。seq 随候选进 durable `pending`（`PendingCompletion.completionSeq`，`sanitizeNotificationPayload` 逐字段保留）并在被压制完成结算（#2/#4 flush、#13 的 supersede 结算）时进入通知 ⇒ 被压制/延迟的完成不会丢身份；等待期间吸收到更晚的 seq 另记 `absorbedSeq`（完成身份 supersede，§3.2.3 #13）；缺席时回退水位族。**残留边界**：壳边沿完成没有 host 事件 id（只有 facts 候选带 seq），因此 ⑥/⑦ 的跨批重复不受本项影响；壳边沿在原始 facts 行带新鲜 host 域 observed 完成时继承同一个 seq，有锚完成的两轨身份相等、⑥/⑦ 对其闭合；

仍无锚的完成改发页内 nonce（唯一），只保留有界重复。⑨ **页内非事件的页代判别符（ask/request）**：`PAGE_GENERATION` 取自 CSPRNG 的 53 位安全整数（跨页必不同、页内稳定），页内事件由 `localEventSequence` 区分。墙钟两条性质都不满足（同毫秒两次加载会撞、NTP 会回拨），故身份模块的 `Date.now()` 预算为 0——行为面由 `notification-identity.test.ts` 的 CSPRNG 页代/跨页唯一性用例覆盖。

- **⑩ durable 表内存窗口**：durable 三表（`notifiedRuns`/`pending`/`outcomes`）的进程内窗口 = 每来源最近 500 会话（outcomes 为 500 goal），与 reload 后一致；页内水位 `notified` 同界但**不落盘**（reload 后为空，靠 facts 播种重建）。`forgottenSessions` FIFO 500 只闭合「从在场集消失→重现」的会话，不能覆盖「仍在场但被 identity 尾截断」的会话——后者重现窗口=500（与 reload 后相同，不新增重复类别）；TL1 的 outcomes 内存窗口补齐为 500 goal（盘侧早已 500，`loadNotifications` 不写盘 ⇒ reload 幂等）。同一完成跨轨去重仍由 settleFence/armed/outbox receipt 承主。**淘汰序=会话键表的首次插入序（不是 LRU；同键替换不刷新位置）；outcomes 仅在超界时按水位降序重排（同水位 goalId 升序）**：durable 半窗=500；易失的 `armed`/`armedFloor`/`settleFence`/`goalKnown` **不设条数界**，按会话/来源生命期与 forgetSessions/withdraw/forget/prune 清；`runtimeSettled` 与身份面共用 500/source 会话窗（迟到的 native 锚点按插入序淘汰）。被尾截断的会话若仍有 pending（目标 active 期间被 pending 吸收的完成，或 G4 子代理延迟位，§3.2.3）属已知残余：现实需 >500 条并发 held 才可达，登记为边界。

同一次来源观测先批量遗忘消失会话，再按原顺序处理围栏播种，最后逐条结算观测。遗忘和播种各自对命中表最多复制一次，未变的表保留引用。单条写入只检查本来源的容量，加载与持久化仍逐来源校验上界。撤回不清除已通知身份和目标结果。

#### 3.2.8 Rejected alternatives（完成身份与跨批围栏）

- 逐会话复制会让整批消失的成本随会话数平方增长。原地改写旧表会损坏已发布的快照，也会绕过以表引用判断是否落盘的逻辑。

1. **跨批围栏存活**（`settleFence` 跨 running 批等 facts 恢复）：否决——`boundary` 只有水位、没有完成身份，facts 恢复若报严格更高水位恰是「真实新完成」，同一栏会吞掉它（丢发）。
2. **计数式启发**（保留 N 次/等下一候选）：同样误吞真实新完成，且把丢发概率换成可调猜测参数。
3. **本地伪造完成身份**（按水位区间/时间窗）：否决——本地输入只有水位，任何身份都是猜测；正确出口是上游只读「完成身份」面，落地前接受有界重复。**宿主事件序**：宿主 `turn/end.seq` 是上游只读面、不是本地伪造——候选带上它（§3.2.7 ⑧），身份 = `host:turn/<seq>`；壳边沿在无新鲜未借出的锚时仍无此判别符（有则继承），跨批重复照 ⑥/⑦ 有界接受。
4. **用内容水位当候选**（`completionWatermark = max(completedAt, updatedAt)`）：否决——内容水位把「用户内容更新」与「运行位抖动」都算成更高水位，同一次老完成被反复重提（实测假通知的生产者）；候选只认 host 域 observed 的 `completedAt`（§3.2.3 候选证据门），`updatedAt` 只保留「活动 ⇒ 作废完成声明」的记忆语义。
5. **保留常量身份、只让宿主回执别吞**（receipt 键加 pending `at`，或让主进程区分同 key 的两次投递）：否决——渲染器自己的身份门（`notifiedRun === runId`）同样以该身份去重，第二次在本地就被抑制，宿主侧补偿救不回来；身份必须唯一，成因修复是给无锚完成发 per-event nonce。
6. **只在回执 settle 处重算身份，不动 `constant`**：否决——重算得到同一个常量，durable 记忆照样与真实键分叉；只改 settle 而不同时改身份层，则 outbox 键与 durable 记忆分叉（重复横幅）。
7. **壳通道借 facts sink 的 producer episode（I1）来对齐身份**：否决——producer episode 是页内非事件身份，可能比当前完成落后一拍；借它会把新完成误认成上一轮，身份门直接抑制（漏发）。对齐必须走 host 域判别符（`turn/end.seq`）；拿不到就发唯一 nonce，让失败方向停在重复而非漏发。
8. **现在就删掉 G5 围栏族**（`armedFloor`/`shellCompleteSinceFacts`/`factsReseedPending`/`settleFence`）：否决（本期）——有锚完成已由身份相等幂等，但无锚完成仍可能双发，围栏仍是目前唯一的跨通道吸收面；删除需要先把「无锚」也纳入同一身份体系（上游只读面），在此之前保留、作用域随 ⑥/⑦ 收窄。
9. **借出的锚不做单调记账**（允许同一个 `turn/end.seq` 归属两条壳边沿）：否决——facts 不可用期间行会停在旧 turn/end，第二条边沿复用同一 seq 即与已投递完成同身份，身份门把真实新完成按「已显示」静默吞掉。宁可无锚发页内 nonce：最坏一次重复，绝不漏发。
10. **把不可用窗口当纯「宽限期」处理**（只把候选推迟到恢复批之外再加宽限）：否决——不恢复被丢弃的判别符，延迟上界仍等于窗口长度，且无锚完成的身份别名照旧；正确做法是按观察 provenance 分型（事件型证据自带判别符、状态型证据仍需 liveness）。

#### 3.2.9 Rejected alternatives（G4 子代理延迟的出口与子代理证据）

1. **busy 结束即中性直发**（本设计的早期口径）：否决——可续子代理 settle 会唤醒父会话再跑一轮，派出那一轮的完成只是「转 idle 等子代」，直发必得两条横幅（一条提前、一条真完成）。改为静默结清；横幅归唤醒回合。
2. **保留结清、只把文案/事件种类换掉**（如「子代理已结束」）：否决——等于为一次任务加第二条横幅（多个子代理最多多条噪音），且把进度谎报为完成，违反「不打扰」与事件词表（`complete`/`ask`/`request` 之外没有进度事件）。
3. **结清时加一次观测宽限**（下一条观测若 `running=true` 就丢弃，否则发）：否决——收敛器无时钟、宽限需要新的易失状态；下一条观测可能很晚才来（facts 30s 对账），延迟无界且重载即丢宽限；把确定性改成概率性。
4. **按「唤醒回合」识别并抑制**（让 settlement 唤醒的那一轮不算完成）：方向正确但要上游信号（`turn/end` 触发原因/消息来源）穿过 P2a/P2b 镜像与 wire；G4 出口本身以「延迟 + 静默结清」达到同一用户效果，不需要新契约（P2a 谱系证据是判定面的加法字段，见 §3.5 / [design 17](../gateway/17-server-side-gateway.md) §10.7，与唤醒信号无关）。登记为后续可替换实现。
5. **用计数启发补救派活瞬间的谱系空窗**（如「刚 spawn 过就算 busy」）：否决——会误吞真实完成，且与上游 `runningChildCount` 口径分叉（运行位未知 ⇒ 不计）。边界如实登记在 §3.5。
6. **只在观察层修 `'unknown'` 而不修「无证据」**：否决——生产壳行恒声明 `running`/`none`，`'unknown'` 只来自 stale（而 stale 已关闭完成边沿），改它等于惰性；真正的空窗是「壳行拿不出活动证据」（facts-only 虚拟行）与「声明 none 但谱系未知」，前者由判定面回退 facts 谱系收敛，后者按上游口径接受。

#### 3.2.10 架构反思：完成身份、通知策略与剩余边界

**目标（产品口径）**：一次用户可见任务**至多一条、且尽量恰好一条**完成通知；重复与漏发两个方向同时受约束——已接受的 0 条 / 2 条形态逐条登记在 §3.5 ①–⑨（本文件内「恰好一条」不构成可无条件引用的不变量）。**策略唯一实现**（契约见 §3.2.3 G4/#13、身份语义见 §3.2.7 ⑧）：完成事件按序走四个出口——① `running` 权威 ⇒ 作废（新一轮已开始）；② 子代理 busy ⇒ 延迟（有身份就记 seq）；③ 延迟位在首个非 busy 观测时结清：吸收到严格更晚的完成身份（`absorbedSeq`）⇒ 兑现一次，否则静默（横幅归唤醒回合）；④ 其余 ⇒ 直接通知。**身份判据**：只有严格更晚的宿主 `turn/end.seq` 才能确证「延迟位之后还有一次真实完成」；`running` 观测链正常时它不会被同一次完成复用（#1 先作废延迟位）；观测链丢帧的极窄竞态（唤醒完成没有 running 帧先到，可能被栏的播种补偿吞一次）登记为 §3.5 ⑨。**信号现状**：`$events` 与摘要投影不含消息级事件；唤醒是否发生由 `session/follow` records 的 `user/message.source.kind=subagent-settled` 承载（P2a/P2b 每个完成边沿本就读一次 `session/follow`，受 `FOLLOW_MAX_MESSAGES=8` 窗口限制），属仓内可读、尚未纳入分类的收敛面（计划见 [TODO](../../progress/TODO.md) D§6）。

**剩余边界（判据与验收口径的唯一登记处 = §3.5，这里只按编号引用）**：①–⑨，不做计数/时间/定时器启发（§3.2.9）。

**Rejected alternatives（本反思的补充）**：① **静默期定时器**（子代理回落后等 N 秒再结清，唤醒回合会取消它）：等待时长是猜测，重载即丢，且把确定性换成概率（与 §3.2.9 #3 同因）；② **无身份也兑现**（facts 不可用的延迟位在结清时直接发）：会让「派出前半段」提前弹横幅，恢复批再报一次就是用户申诉的重复；③ **把 running 未知当 running**（消除边界②）：会让整类无运行位的会话永久压制，且与上游口径分叉；④ **让 facts 恢复批一律不播种**（消除边界③）：跨批重复会回潮（§3.2.7 ⑥/⑦ 已钉住）；⑤ **用 sidecar/主进程补一层去重**：身份在渲染端且跨通道不同族，主进程只能按 (source, session, eventKey) 去重，补不上「两个不同身份其实是同一任务」的判定。

### 3.3 通知事件与 IPC

**事件组装**（App effect 内，读 `activeViewRef` + `runtimeFacts` + `aggregates` ref）：

`NotificationRequest = { sourceId, sourceFingerprint, sessionId, kind, title, body, requireHidden, watermark?, eventKey? }`（形状单源 = `renderer/src/global.d.ts` + `packages/desktop/notifications.ts`）。

- **身份与去重键**：renderer 身份生成在 `notifications/identity.ts`（`notificationIdentityOf`：`host-turn` / `event-nonce` / `watermark` 分支；run-id 门 `notifiedRun === runId`）；主进程 claim 键 = 五元组 `[sourceId, sourceFingerprint, sessionId, kind, eventKey]`（`packages/desktop/notifications.ts` 的 `notificationDeliveryKey` 与 `NotificationClaimWindow.claim`；`eventKey` 是 renderer 待投递账本条目的稳定身份，重试间不变：同一次完成经壳通道与 facts 源两个入口到达时由同一 outbox 身份派生出同一 `eventKey` ⇒ 合并成一条横幅，新一轮完成是新身份 ⇒ 不得被吞）——`kind` 与 `sourceFingerprint` 必须保留，否则同一会话的 ask/complete 互吞、或 same-id 换宿主继承旧 claim；`'test'` 无身份、不走 claim（每次点击都是新请求）。镜像定义见 `packages/renderer/src/global.d.ts`。
- **`requireHidden` = 注意力门（渲染侧单一谓词）**：`requireHidden = (viewStore.getSnapshot().painted === entry.sourceId && factsStore.getSnapshot().runtime[entry.sourceId]?.current === entry.sessionId && currentPageForeground())`——用户正在看着这个会话（无论主开关/模式都豁免）。`currentPageForeground()` 单源 = `packages/renderer/src/page-attention.ts#currentPageForeground`，派生式 = `document.visibilityState === 'visible' && isShellVisible(detail) && (detail.active ?? document.hasFocus())`（壳 detail 的 `active` = `NSApp.isActive`，[14 §D1](../runtime/14-sleep-background.md)）；遮挡/最小化/隐藏/另一 Space/应用失活下不得宣称「正在看」，只有壳 `active` 缺失（旧壳/web 直开）才回退 `document.hasFocus()`。**主进程门的 `focused` 事实与本谓词对齐**：Swift 侧 `HostEdges.isFocused` 派生为 `isKeyWindow && foregroundAllowed && NSApp.isActive`（隐藏/最小化/遮挡/应用失活都为 false，[25 §4.1](../desktop/25-macos-swift-native-shell.md)），主进程再查一次作权威；应用失活另有 `didResignActive` 观察者显式推 `focused=false` 兜底。**未证实前提**：macOS 在「完全遮挡/另一可见 Space」下窗口是否仍 key、应用是否仍 active 未经真机证实；事实级判据 = `<userData>/logs/shell.log` 的 `visible/occluded/active/key/focused` 行（`key` = raw window key，可裁定「遮挡仍 key」；`active` 可裁定「应用仍 active」；procedure 见 [gui-acceptance-checklist](../../checklists/acceptance/gui-acceptance-checklist.md) P6），不以前后行为反推。**Electron 注释**：`packages/desktop/electron/preload.cts` 的 `requireHidden` 注释若与旧口径不一致，以本设计为准。**always 档的预期副作用**：`requireHidden` 统一为注意力后，`always` 在「应用前台但主 webview `document.hasFocus()` = false」的任意瞬间——主窗仍 key 的右栏 Browser guest、页内插件 guest/检查器等——预期 on-screen 抑制；原生模态（NSAlert/NSOpenPanel）等独立 key 窗会抢走 key ⇒ 主进程 focused=false，requireHidden 不被采纳，横幅照发（不受本谓词影响）；默认 `hidden-only` 无差（且默认关），保留统一谓词，不按 kind 分支。
- **文案（v1 固定，renderer 组装）**：取 App 框架的 typed 字典 `packages/renderer/src/locales.ts`（该 effect 依赖为 `[]`、拿不到 render 作用域的 `t`，故按文档语言 `<html lang>` 用 `readDocumentLocale()` 解析）：complete「会话已完成」/ `{来源 label} · {会话标题}`（`notification.sessionComplete`）；ask「代理正在等待你的回答」/ label · 标题（`notification.awaitingAnswer`）；request「代理请求你的批准」/ label · 标题（`notification.awaitingApproval`）；会话标题查 `aggregates[sourceId]`（无标题/空白会话回落「未命名会话」，即 `session.untitled`）。
- 发送：`window.dshChamber?.notifications?.notify(payload)`；桥未就绪记为可重试失败，待投递账本保留事件并退避重试（§6）。
- `sourceFingerprint` 来自生产该份 runtime facts 的 ctx：local 固定 `local`，远程是主进程随 roster 投影的 64 位小写十六进制 opaque proof；App 只接受 proof 与当前权威来源代相等的 report，renderer 不从 registry 字段推导 proof。proof 名册持久化在 `<userData>/notification-source-proofs.json`（只存 identity 摘要 + proof，0600）；proof 轮换的**唯一口径 = 逻辑来源身份**（单源 `packages/desktop/credential-identity.ts#logicalSourceIdentity`）：gateway = `kind+host+remotePort`（SSH 登录与 SSH 守护端口只是到达机制），dsh = `kind+host+user+sshPort+remotePort`；presentation/service/home 编辑不轮换，**传输机制（ssh↔http）切换也不轮换**（重建传输、保留来源历史与 durable 账本），只有逻辑来源 retarget/删除才轮换。

- **Rejected alternatives（hidden-only 语义迁移）**：① 保留旧「窗口任意聚焦」主进程门、只收紧 renderer `requireHidden`——应用失活/遮挡期间主进程仍按「聚焦」抑制，横幅在用户最需要时静默丢失，且形成两个不同事实的第二道门；② 让主进程门直接接收壳可见性/激活事实——多一条跨进程事实通道与锁步面，而 `focused` 同步门已承载同一语义；③ 按 kind 分支（ask/request 保留旧门）——同类通知的抑制判据随 kind 漂移，P6 无法用单一矩阵验收。取舍 = 统一注意力谓词（renderer 细粒度 + 主进程 focused 粗粒度复核）。

**主进程**（`packages/desktop/notifications.ts` 纯逻辑模块，electron-free 便于单测；宿主调用经 `HostEdges`，Swift macOS 与 Windows Electron 各自实现，见 design 23 §4）：

- IPC：`dsh-chamber:notify`（`trustedIpc` invoke，payload 白名单校验 sourceId/sourceFingerprint/sessionId/kind/title/body/requireHidden + 可选 watermark/eventKey（complete/ask/request 的 `eventKey` 必填）+ 长度上限；canonical sourceId 集 = `local | dsh-<raw-id> | gateway-<raw-id>`（迁移兼容再接受 legacy `ssh-<raw-id>`），raw id 必须匹配 `INSTANCE_ID_PATTERN`，显式拒绝保留字 `local`、空值、非法字符、超过 64 位；proof 还必须与主进程当前来源代精确匹配）。
- 主进程以两组仅保留 active roster 的 Map 管理远程 proof 与 ownership token：删除即删项；proof/generation 只在**逻辑来源身份**（gateway = `kind+host+remotePort`，dsh = `kind+host+user+sshPort+remotePort`；单源同上）变化时轮换，同 id 重建也不复用旧 proof；`transport`（ssh↔http 机制切换）、`serviceName`、`remoteDshHome` 可触发各自 live/exec generation teardown，但既不轮换 proof 也不清 durable 通知状态（05 §4/§7.6）；历史 id 不留 tombstone，内存上界随当前远程实例数而非历史 churn 增长。
- `maybeShowNativeNotification(payload)` 裁决链（设置权威在主进程内存，随 `dsh-chamber:settings-changed` 更新）：1) `kind === 'test'` 跳过设置门禁；2) `notifications.enabled === false` → 跳过；kind 对应事件开关关 → 跳过；3) `requireHidden && 窗口被注意（notificationWindowAttended(deps.edges)：deps.edges.isFocused()；Swift = key ∧ 前台相位允许，见 §3.3）` → 跳过（reason `on-screen`）；4) `mode === 'hidden-only' && 窗口被注意` → 跳过（reason `focused-hidden-only`；`always` 放行）；5) `Notification.isSupported()` → 否则跳过（记日志）；6) **去重 claim**：key = 五元组 `JSON.stringify([sourceId, sourceFingerprint, sessionId, kind, eventKey ?? null])`，5s TTL、64 条硬上限，Map + 时间序列只清理过期前缀（`'test'` 不走 claim）；

   7) **全局呈现预算**：所有实际呈现尝试（含 `test`）共享 5s/8 次滑窗硬上限（1.6 次/秒，容纳多来源同时完成但不允许 banner 风暴）；`BoundedActiveNotifications`（`activeNotifications`）把跨多个速率窗口仍不 close 的存活通知对象硬上界在 16 条——满员时不拒发（macOS 横幅进通知中心后不触发 close，满员 fail-closed 会让 16 条存量横幅永久卡死通知流），按插入序 loud 淘汰最旧一条并继续登记——硬上界不变，仅最旧条目 click 失效；该宿主预算不读取 session roster（控制面/主进程仍不成为 session consumer）；8) 展示：宿主腿呈现（Swift 写 `UNUserNotificationCenter`；Electron 腿（仅 Windows）实现为 `new Notification({title, body, silent})`，不传 macOS 专属 sound）并由 `BoundedActiveNotifications` Map 持有通知 → 来源 token（防 GC 吞 click、允许按退役来源关闭旧 banner）；

  IPC 只在原生「已显示」回执后回报 `{shown:true, outcome:'shown'}`，异步失败、同步 throw、show 前 close 或 5s 超时则释放 claim 并回报 `shown:false` + `retryable`/`permanent`（`failureClass`，缺省 retryable；不推进已通知水位，交由待投递账本重试），绝不把「调用了 show()」冒充「已显示」；9) click → 先复验创建 banner 时捕获的 ownership token，再聚焦/显示窗口（macOS 先 `app.focus`，同 14 恢复路径；退出在途 `quitRequested` 则终止恢复/重建；'test' 通知只聚焦不打开会话）+ 推送 `dsh-chamber:notification-open` `{sourceId, sourceFingerprint, sessionId, deliveryId, attempt}`。来源删除或身份编辑同步 close 旧 banner 并丢弃该来源全部 pending/in-flight open；

  旧 click closure 迟到也不能打开 replacement。

**点击打开会话**（renderer）：App 订阅 `window.dshChamber.notifications.onOpen` → `openSession(sourceId, sessionId)`（既有路径：挂载选中视图 → 按来源对账并调用 `openInstanceSession`）。**窗口重建竞态**：主进程对 notification-open 用 64 条硬上限 FIFO + reentrancy guard——renderer 注册监听后 invoke `dsh-chamber:notifications-ready` 置位（`did-start-loading`/`render-process-gone` 重置），就绪后才放行。一次 drain 只提交成功发送的前缀；每条 push 携带稳定 `deliveryId`、逐次递增 `attempt` 与来源 proof；`webContents.send` 返回只把记录移入 in-flight，不算消费成功。renderer 在完整 payload 已执行/入有界 roster 队列后调 trusted `notification-open-ack(deliveryId,attempt)`；

仅精确当前 attempt 释放容量。reload/crash/start-loading/closed 把全部未 ACK 前缀按 FIFO 放回队首，旧 document 的迟到 ACK 因 attempt 不匹配而无效；同步 send throw 只 rollback 当前项，早先已发送项继续等各自 ACK。pending+in-flight 总计 64；满时 loud 淘汰最旧 pending，全为 in-flight 则 loud 拒绝新点击。主进程 replay 之后还有 renderer 的**权威 roster + proof 二级门**：`local` 立即打开；规范 `dsh-<id>` / `gateway-<id>`（及 legacy `ssh-<id>`）远程来源在当前 generation 首次 `instances_get` 成功前，以完整 `{sourceId,sourceFingerprint,sessionId,deliveryId,attempt}` 的 64 条有界 FIFO hold，roster settle 后按序 replay，目标缺失或 proof 过期才逐项 loud 丢弃并 ACK；

串行 runner 捕获精确来源 token，旧代排队项不能在 same-id replacement 上执行。与深链的单槽 last-intent-wins 不同，这里每一次点击都必须保留。`deliveryId` 是 ACK/重放坐标，不建立 renderer 持久去重账本；精确 `attempt` 防止旧 document 的 ACK 误提交新发送。

**preload / 类型**（`preload.cts` Windows Electron 腿现行 + `renderer/src/global.d.ts` 镜像，ipc-surface-mirror 锁步）：

`window.dshChamber.notifications` = `notify(payload) → { shown, outcome, error? }` / `ready()` / `ack(deliveryId, attempt)` / `onOpen(listener)`；形状单源 = `preload.cts` + `renderer/src/global.d.ts`（ipc-surface-mirror 锁步）。

### 3.4 设置模型与 UI

**chamber-settings.json 扩展**（`packages/desktop/chamber-settings.ts` + `renderer/src/global.d.ts` 结构镜像同步）：

`settings.notifications = { enabled=false, mode='hidden-only', onComplete=true, onAsk=true, onRequest=true, badgeEnabled=true }`（默认值即契约）；结构单源 = `packages/desktop/chamber-settings.ts` + `renderer/src/global.d.ts`。

- `normalizeSettings` / `validatePatch` / `SETTINGS_KEYS` 扩展（嵌套对象校验、未知键拒绝；`test/local-state/chamber-settings.test.ts` 补用例）；渲染端助手在 `settings-bridge/src/client/notifications-settings.ts`（`NOTIFICATIONS_DEFAULTS`/`notificationsOf`/`notificationsPatch`），纯函数由 `test/settings/settings-groups.test.ts` 与 `test/settings/notify-test-result.test.ts` 覆盖；主进程在 `dsh-chamber:notify` 裁决时读内存设置（同一次 settings-set 即生效）。
- `generalNotifyOnComplete` 仍是「会话完成时」开关的既有键名（实现偏差：设置开关文案未改成「完成（含目标结束）」；若改需同步 renderer `locales.ts` 与编译期配对门）
- `notifications.onComplete` 是全部 complete 类通知（含目标标题 `goal-completed/goal-blocked/goal-stopped`）的总开关；目标标题不新增事件开关（§3.2.5）。

**设置 UI**（`packages/dsh-chamber-client-ui-settings-bridge`）：并入 `__general`（客户端 / Desktop 页，[15](./15-chamber-settings-page.md) D1），新增「通知」控制组（不新增设置壳固定入口——平铺形态入口数保持 2 个）；客户端页各控制组之间用分割线（`.generalGroup + …` hairline，`--dsw-alias-border-l2`）分隔，通知组插在「运行/会话待办区」与「更新」之间（备选独立 `__notifications` 入口未采纳）。组件内容：控制组「通知」= 主开关行 + 未读徽标开关行；「通知时机」= 模式单选（仅窗口不在前台、不可见或被遮挡时 / 始终）+ 事件开关 ×3（完成 / 提问 / 审批请求）；模式说明文案写明「始终」在窗口处于前台（可见且聚焦）时也会发送、正在查看的会话除外；「发送测试通知」按钮（`notifications.notify({sourceId:'local', sourceFingerprint:'local', kind:'test', …})`，主进程绕过门禁直接显示；`'test'` 豁免空 sessionId 白名单，click 不触发打开会话）；i18n zh/en（`locales.ts` 扩展，配对由 `typecheck:settings-bridge` 的 `Record<keyof typeof zh, string>` 编译期强制）。

**展示层契约**：主开关是无边框披露行（`.generalSwitchRow`），启用后展开的子设置（通知时机 / 事件开关 ×3 / 测试按钮）整体收入唯一一张卡片（`.generalNotifyCard`），内部行不再自带边框（`.generalLinePlain` / `.generalEventRow`）——通知组只保留一层边框；开关关闭时子设置整体收起。

### 3.5 覆盖边界与诚实性

- [会话观察器](../../../packages/renderer/src/session-facts-observers.ts)按已确认的来源指纹和载体类型绑定。网关暂时断开时保留只读事实源，mux 只在连接期间订阅。来源退役同步停止观察并撤回通知观察状态。旧名册在新名册确认前不能重建订阅。关闭页面只释放监听和传输资源。
- [前台补读队列](../../../packages/renderer/src/source-facts-reconcile.ts)先处理屏上来源和本地来源，其他来源错峰。sidecar 重启要求的强制读取只保留给当时尚未补读且绑定未变的观察器。网关连接状态变化、重加或指纹变化都使旧排队项失效。
- **Rejected alternatives（会话观察器）**。多个订阅表各自根据 ID 查找当前实例，会把排队中的读取交给同名新来源。复用旧网关对象还会沿用创建时捕获的 HTTP 路径与页面通道指纹。

- **ask/request 的来源分档**：有壳来源用 ctx 内实时 mux 事实；无壳来源按 facts 通道分档——P2a 镜像行带 `pending`，P2b 观察者从 `$events` 的 waterfall/cancel 帧只观察出 `pendingKind`（设计上永不回 `$events/result`，不替任何客户端结算审批/提问）。两者都经判定侧虚拟投影进入同一条边沿（§3.2）。**开放**：P2b 的 `$events` 降级窗口（宿主重负载/插件管理器长 RPC 期间没有瀑布帧证据——投递能力已实测，成因与出口见 TODO A§4（P2b 事实通道降级））；上游 `observeRunning` 的第二支（首见 idle 武装）只在「列表基数已知且未就绪（`listKnown && baselines === 0`）」时启用，且要求行带 `beforeBaseline`——今天两个平面实际上都到不了该窗口：P2b 可判即 ≥1 基线；P2a 网关平面的行永不带 `firstSeenByDelta`，第二支永不触发。有载体但未收到任何帧的来源不产生通知。
- [待决请求索引](../../../packages/dsh-chamber-wire/src/session-index.ts)只关联事件 id、会话 id 和请求种类。网关和无壳观察者都展示同一会话最新一个仍待处理的请求。取消只移除对应事件，若还有其他请求则恢复显示其中最新的一项。运行状态重置待决位或会话退役时，一并清除对应关系。
- **Rejected alternatives（待决请求）** 仅保存会话最后一个请求种类会让迟到的取消清空新请求，也无法在最新请求取消后恢复仍待处理的上一项。
- **goal 活性事实的覆盖边界**：压制与目标标题需要 goal 事实，通路按来源形态分三档——**P1（有挂载壳）**：插件从会话投影 `projectionValues.goal` 读三值，零新增 wire；被释放/收割释放的源在 P1 下没有 goal 事实（无壳即无投影）⇒ P2a/P2b。**P2a（gateway）**：只读 `/chamber/session-state` 镜像——`session/list` 投影的 `projections.values.goal` 白名单（goalId/revision/phase/updatedAt；加上进程内 activation）+ `$events` 的 `goal/activation-changed`；能力 `session-state.goal` 可选（旧端缺它 = 现状，不降级）；隐私白名单在 gateway 解析处丢弃 objective/blockedReason（17 §10.7）。**P2b（SSH/dsh）**：`source-mux/facts.ts` 讲实例自己的远程协议（`session/list` 投影 + `$events` + 每边沿一次 `session/follow`），不消费 gateway 镜像；

  两条事实源在 renderer 侧汇成同一份 `SessionFactsSnapshot`。行集 = 列表事实确认过的顶层会话：status/activity/waterfall 首建的 id 先扣在观察者内部（`SessionFactsRow.identityConfirmed === false`，边沿照常分类、读尾照常发生），基线/added 确认顶层后同拍发布；揭示为子代理即退役且全程不可见——S1 门在 P2b 的等价形态（17 §10.7 的 `originKnown` 同语义）；`virtualRuntimeReport` 再挡一道。其 `goalActivations` 保留边与 P1/P2a 同纪律：绑定 id 与基线不符保留待匹配、不直接 drop（由后续 baseline/added 携带匹配 identity 时消费），no-goal 事件只把已知对象 goal 即时清成 null——不缓存、不落到 unknown 行、不新建行。其 `$events` 订阅为长连接（已去 45s 静默换代）：订阅静默既不是内容证据、也不是载波证据，事实刷新由 30s `reconcile()` 的 `session/list` 基线承担；

  真失败（close/error、end/error 帧、握手超时）仍按 1s→30s 有界退避换代；旧行为每次换代都会关 socket + 置 `baselineTrusted=false` + 清 stable + `emit()` 整表，即每 45s 一次周期性全量失效，已退役。**实测事实**：`$events` 的边沿事实有投递（按观察者同款帧订阅 4 分钟收到 18 帧 `api-session/status`、13 `added`、5 `removed`；与真实完成对齐的两次投递证明稳态完成由状态边沿即时触发、不必等 30s HTTP 基线）；降级窗口的成因（宿主重负载/插件长 RPC）与投递能力无关。facts 行变化可提示一次有界 unary 聚合刷新，但仅对尚未 mounted 的来源生效；已发布完整官方 ctx 快照的来源由该推送持续维护，提示不得再为同一来源发起重复 `session/list`；来源撤回 mounted 状态后，后续 facts 提示重新允许补读。**事实权威门**：`packages/renderer/src/host/facts-authority.ts` 是「哪个平面可以代表来源事实能力」的唯一所有者。

  判据 = 该来源的 runtime producer 行在场、该来源自身连接可用（投影里的 `connected`；断连来源的 producer 行只是上次已知状态，不能靠它压制 observer）、`stale !== true`（`mountedSources` 只表示「本代推送过完整聚合」、壳死后不撤，不能当权威判据）且 **`reportedAt` 年龄在界内**：App 在接收处给每条 runtime report 打戳（同内容上报被签名去重时就地刷戳、不换对象），超过 `PRODUCER_AUTHORITY_MAX_AGE_MS`（默认 5min；该常量可调，不改本门语义）或缺戳/非法戳即按「年龄未知」交还 observer——producer 无 teardown 的静默悬挂不能永久压制观察者。归因是页面本地的：observer 的 5s 基线可能在页面派发队列里排队、或被同源池压住而到期——那正是 26 §D7 预算层要归因的东西，不是来源能力，因此 producer 在位时不许它冒充来源能力。producer 权威期间，只压掉 stale 的无壳 observer 载波瞬态 `degraded`（`stale=true` 且 degradation 为 `unavailable` 或缺失）；fresh degraded（含 2xx serviceable=false）与版本/服务事实（`unversioned`/`forward-skew`/`watcher-disabled`）照常呈现——门压的是页面假阴性，不是来源能力真相。`full`/`legacy`/`disabled` 原样保留；

  runtime 行被撤（回收/停机/换代）后 observer 自动恢复权威。门只作用于 `deriveServers` 的能力字段：行 overlay、完成边沿与 `isFactsDecisionUsable` 一律不读它（丢失完成通知是禁止的回归）。**Rejected alternatives（事实权威门）**：① store 层抑制 observer 快照——会把观察者行从 `factsChannelOf`/virtual 判定面抽掉，直接丢完成通知；② mounted 即停观察者——本地壳 boot 失败/尚未上报时观察者是唯一事实通道，且交接存在窗口；③ 让门作用于通知/完成判定——两个平面各自的可判谓词已是唯一所有者，叠加第二份判定只会漂移。**调试 A/B 面（默认关）**：`__DSH_CHAMBER_A3_SKIP_MOUNTED_FACTS__` 可短暂启用 ② 的形态以量化其成本；打开时挂载边沿触发事实载体换代（S2：旧代数行删除、通知账本易失轨撤回、完成候选可能撤回/重播种），只用于测量，不得默认启用。**Rejected alternatives（facts 行刷新）**：对 mounted 来源仍逐边沿补读会重复请求完整会话列表，并与独立 facts 基线/权威探针争用同一页面 origin 的连接；该 unary 行还可能缺少官方 `displayTitle`，其 cwd basename 回退会短暂覆盖已推送的会话名；全局禁用行提示则会让未 mounted 的来源只能等 30s 对账才更新。

  **基线失败恢复**：`session/list` 超时、传输失败或响应形状不可信时，保持现有事实不可判规则，同时按 500ms 起、最多 5s 的有界指数退避重试；每代至多一个待办重试，下一份完整基线成功后归零，30s 对账继续作为后备（只等下一次 30s 对账会把一次瞬态 fetch 超时放大成长期事实降级；无退避的立即重试又会在持续拥塞时叠加完整 `session/list` 请求）。
- **浏览器/gateway 移动入口（官方 web 直连）**不加载 chamber sidebar/renderer ⇒ 不存在 goal 压制/通知面；**chamber renderer 被浏览器/dev 直开**是另一形态：渲染器与 durable 剪枝门都在（无桥按 §3.2.4 F11 视同已结算放行），只是没有远程来源、压制面为空。两者分述，不得合并成「浏览器一律没有渲染器」。行缺席即无 goal 事实（unknown），不压制；`schedule`/job/队列 followup 本期不覆盖（收敛器输入可后续扩展）。activation unknown 的静默窗口（§3.2.2）是文档化取舍。**facts-only 源的子代理证据只在谱系认证时成立（I-12）**：P2b mux 观察者用官方 `session/list` 的 `origin`/`parentSessionId` 在同一份完整基线上重算 running 子代，子代理 `api-session/status` 帧同拍改计数（`source-mux/facts.ts` 的 `noteSubagentRunning`）；P2a 网关镜像同规（重算实现与三加法字段见 design 17 §10.7）——两侧同一口径，漏帧由下一次基线整表重算收敛——认证位 `lineageVerified`（P2b 行 = 每条 subagent 行都有可用父边；P2a wire 只在**可归因且运行中后代数>0** 时下发，旧读者按「verified && 在场数>0 ⇒ busy」读法恰在此处正确——见 design 17 §10.7）、保留表 `subagentKnown`（基线不可判时不清，durable 子代仍在官方列表里）；分类器输入 = **运行中后代数**（P2a 优先 `subagentRunningCount`、旧网关缺席退回在场数）：认证过 0 判 idle、>0 判 busy，认证位缺席但保留表命中的行按 busy 处理（列表不完整 ⇒ 抑制而非误报）；watcher 来源（无谱系证据）保持 presence 语义（count>0 = unknown、永不 busy）。通知账本的 `held/flushed/voided/dropped/deferred` 与 `origin` 是独立计数，不替代主进程 `sent/suppressed/skipped` 回执账本（§3.2.5）。
- **facts 通道可用性语义（2xx unversioned / 404 legacy 二分）**：2xx 但无 `protocol`（解析失败/非协议载荷）⇒ 通道不可用（unknown），绝不是「权威空行集」：既有行原样保留（无既往行才给空行），快照标 `verdict='degraded'`、`degradation='unversioned'`、`serviceable=false`、`stale=true`。消费侧按 §3.2.4 的在场集纪律仍用原始行键判在场、按 `factsUsable=false` 停判——否则无壳来源的会话会被整体遗忘。404 是版本事实（网关没有该镜像路由），按本代是否曾探到协议载荷（`session-facts-source.ts` 的 `protocolFactsSeen`：ok 或带协议载荷的降级档投递过即置位，来源指纹换代清零）二分：**首探 404（从未探到协议载荷）**⇒ 给 `rows` 空、`cursor` 0、`stale=false`、`serviceable=false`、`mode=null` 的空快照 + `verdict/degradation='legacy-gateway'`——这是权威空行集（该网关确实没有镜像协议）；

  侧栏 `session-facts-mode` 的 `legacy` 档位由它可达，且仍走有界低频重探（网关可能升级）。**ok→404（曾探到协议载荷后转 404）**⇒ 网关回滚/路由拆除，行集不再权威，但行本身仍是无壳来源唯一的在场证据——保留既有行/游标/read，只把 `verdict/degradation` 标 `legacy-gateway`、`serviceable=false`、`stale=true`（不可用但不触发遗忘、held pending 不被清）；持续 404 的重探不得清掉这些行，行与水位也绝不推进；**404→ok 恢复**时由新的协议快照重新成为权威行集（自愈）。**disabled / forward-skew 同规**：503 `session_state_disabled`、mode `off`、2xx 无 `protocol`、`protocol > 1` 等无载荷降级一律保留既有行 + `serviceable=false`/`stale=true`，同样不是权威空行集——空行集会触发遗忘结算、清 held pending、撤掉已武装的完成点。

  该档重试无意义（等流/版本自愈），恢复由 connected 边沿或新协议快照接回。**恢复纪律**：2xx unversioned 不是永久不可用——三条出口（首探空快照 / 已表达同事实 / 保留既有行）都在置快照后排一次有界重探（`scheduleProbe(reconnectMs)`），与 404 legacy、5xx/网络失败同一纪律（`scheduleProbe` 自带幂等 guard）；否则一次坏载荷就让 facts 永久停在 unknown，只有 connected false→true 或来源指纹变化才解围。**恢复批重播种（B3-2/COR-1，F30 精度）**：复位谓词 = 本批显式携带 facts 输入、`usable=false` 且来源级易失旗标 `shellCompleteSinceFacts` 为真（§3.2.3 G5）；复位时只有确实复位了已播种状态才挂 `factsReseedPending`，恢复后的首个可用批才对 per-session `shellNotifiedSinceFacts` 为真的会话重新播种（吸收水位、不产候选）；其余 facts-only 会话照常按水位严格前进通知，从未播种来源的恢复批仍按 G2 对全体会话播种。

  无壳轨/壳轨在场但从未通知的形态不再触发复位（COR-1 收窄）。**被否决的替代**：404 一律清成空权威集——它把无壳来源唯一的在场证据清成「会话消失」（触发遗忘结算、清 held pending），而「路由不存在」只证明镜像协议不权威，不能证明会话不存在。
- **断线时的完成边沿**。每个来源单独记录待判定边沿。连接丢失时，[无壳观察者](../../../packages/renderer/src/source-mux/facts.ts)作废本代的尾部读取，包括已收到帧、尚未运行完成回调的读取。保留待判定状态，等新一代可信基线后再核实。当前代真实超时仍按既有降级规则处理。退役前保留在场行，关闭旧连接并解除订阅后才发布不可判定快照，允许接收方在回调内立即重新订阅。
- **Rejected alternatives（断线）**。把旧读取取消当成真实超时会误报完成，直接清空边沿会漏掉断线期间结束的会话。
- **可判性唯一谓词（渲染 vs 判定两支）**：一份 facts 快照的可判性由 `session-facts-source.ts` 拥有，不得被任何消费点重写：`isFactsUsable(snapshot) = verdict==='ok' && serviceable!==false`——渲染面（侧栏 overlay）用；stale 仍可渲染只读事实并明确标注（`mergeRuntimeFacts` 的 stale OR）。`isFactsDecisionUsable(snapshot) = verdict==='ok' && serviceable!==false && !stale`——判定面（完成观测的 `factsChannelOf(...).usable` 与通知投影）用；stale 快照的行不得当证据。**完成未读不再经过这条判定面**：完成点的权威是官方 `completionUnread`（06 §4.1），facts 水位/时间域概念随对齐整体退役（06 §5）；判定面现在只服务通知候选与压制，facts 不可用时按 §3.2.3 G5 的降级/冻结规则走。**载体终结纪律**：观察者退役（`stop()`/指纹换代/来源拆除）必须让 store 里不再存在可判快照——要么发布一份「保留最后一批行 + `degraded/unavailable/stale:true`」的退役快照（无壳观察者 `source-mux/facts.ts` 的 `stop()`），要么清掉该来源的快照（gateway 生命周期 teardown 的 `factsStore.dropSession`）；否则最后一份 readable 快照会被判定面继续当证据（`emit()` 在 `stopped` 后拦下所有后续刷新，死载体的行就永久「可判」）。退役快照只在 `ready()` 时发。接线锁 `test/wiring/session-authority-wiring.test.ts` 钉住「不得再出现第二个可用性表达式」。**适用范围（C1 分域）**：本纪律只约束事实载体的终结——真正换代/退役走整代撤回（`withdrawSource` 缺省 `scope='all'`）；壳上报撤回不是载体终结，只清壳轨、保留 facts 轨与臂记忆。
- **`factAt` 是渲染字段，必须骑运行时上报签名（量化到 1s 桶）**：`runtimeReportSignature` 是 App 提交运行时事实前的去重键，漏签一个渲染字段即该字段单独变化被整个丢弃（行的 `data-chamber-fact-at` 证据锚冻结在首见值）。`factAt` 编码为稀疏（0/缺席同为空串，不制造 churn），两条签名路径（身份与投影）都签，但签名值取 `Math.floor(factAt / 1000)` 的桶：同一秒内的观测不改变去重键，跨桶才重发布——原始 `factAt` 仍原样进入 report 与 `data-chamber-fact-at` 渲染，呈现粒度最坏晚 1s、绝不冻结（下一次跨桶必发布）；量化的度面 = `render-counters` 的 `publishes` 计数。facts 源的增量帧另有空帧去重：行 wire 内容与快照级渲染/判定输入（hostState/serviceable/mode/stale）都未变时不得发布（只有 cursor/lastEventAt 前进的空帧），见 `session-facts-source.ts` 的 `applyItem`（行 `factAt` 的 1s 桶由 report 签名侧承担；只动行 `factAt` 的重复 added/重结算帧不重发布，证据锚最坏落后到下一次整量快照（probe/sync））。mux 观察者（本地/直连 dsh 来源）的交付同样按内容摘要去重（来源级判定输入 + 每行复用同一 `sessionFactsRowSignature` + `completedAtDomain`/客户端位 + `factAt` 1s 桶；`source-mux/facts.ts` 单一 `emit()` 出口）：重复 status/ready 帧不再交付、不触发 row hint；真实边沿（running/pending/completed/goal/added/removed/可判性/baselines）同步交付，新订阅寿命第一份快照必交付（`publishedDigest` 重置）。**A4（page-channel 每消息独立 apply）**：消费侧已有 latest-slot + 每来源 step gate 合步；再叠 rAF/微任务合帧会把完成判定与通知时序整体推迟一帧，不采纳（不改代码）。**被否决的替代**：① 不签 `factAt`、把证据锚改成不渲染的诊断字段——失去「这一行事实有多新」的机内取证面（06 §4.3 行状态的排障入口）；② 按原始 `factAt` 签名（每次观测都重发布）——实机风暴锚点 1,098 次徽标翻转 / 40.8 s（约 27 次/秒），App/侧栏重渲染与电池代价远大于 1s 呈现粒度；③ shell producer 权威时跳过 overlay `factAt`——`factAt` 只由 facts observer 生产、producer 不提供该时间戳，跳过会让 `data-chamber-fact-at` 证据锚停在首见值；1s 桶已把发布压到 ≤1/s，不采纳。**被否决的替代（facts 空帧去重）**：① 消费侧去重（App/侧栏按快照引用或摘要跳过重渲染）——只省下游渲染，producer 仍逐帧构造快照并唤醒全部订阅者，且把「同内容」判据复制到第二个所有者；② 每帧合批后再发（rAF/微任务合并窗口）——把完成边沿与通知时序整体推迟一帧（A4 已否），且不消除每帧构造/序列化成本；③ 按 cursor/lastEventAt 判「无变化」——cursor 只作单调门（本模块外无读取）、lastEventAt 非内容事实，content-equal 的重复帧仍会发布；故取 producer 单出口内容摘要（行 wire 字段 + 来源级渲染/判定输入）+ 新订阅寿命第一份快照必交付，值语义边界（`factAt` 1s 桶）仍归 report 签名侧。
- **断连/重连：撤回按 provenance 分域，窗口内完成不丢发**（C1）：桥面上报撤回分支（`report === undefined`，shell 重连/重 boot；来源移除的 clear 由 liveServerIds/指纹检查挡在前面）先删该来源的 factsStore 运行时事实上报，再经 `withdrawSource(sourceId, 'shell')` 只清壳轨（观测层 `shellSeeded` 复位 + 每会话壳运行/待决位清空 ⇒ 恢复后首份壳/虚拟报只播种，不产壳候选）；facts 轨 `factsSeeded`/`factsWatermark`/`factsReseedPending`、修正臂 `prevRunningRef` 与账本守卫（armed/armedFloor/settleFence/pending）原样保留后重算通知观测与臂。理由：facts 载体未换代——窗口内到达的 observed+host 完成必须仍按「已播种 + 水位严格前进」恰好通知一次；清掉 facts 轨会让恢复批变成 G2 播种批、把窗口完成吸收进 `factsWatermark`（既不通知也不可重提），清掉 `prevRunningRef` 则蓝点没有边沿（通知与未读两面皆丢）。真正换代的路径（gateway facts teardown / mux 观察者 teardown / aggregate notReady 删 runtime / 观测状态删除）仍走整代撤回（`withdrawSource` 缺省 `scope='all'`：删两轨转移记忆 + `completeLedger.withdraw` 易失轨，`notifiedRuns`/`outcomes` durable，页内水位 `notified` 不落盘）。**已知取舍**：壳轨首报只播种，故窗口内被手动停止的会话不由壳边沿补发通知；保留 `prevRunningRef` 后，窗口内被手动停止且恰为来源 `current` 的会话在壳恢复时会武装一次蓝点（wire 无法区分完成与手动停止，上游 `observeRunning` 同样无法区分）——通知面不撒谎，蓝点面与上游同形。窗口内状态在 UI（Rows / pending 徽标）照常可见；同内容重放仍不重复。
- 窗口内提醒仍由侧边栏蓝点/pending 徽标承担；通知只在窗口不在前台/不可见（hidden-only 默认）或显式 always 时打扰。**被裁决跳过的完成不补发**：hidden-only + 窗口在前台（可见且聚焦）时主进程跳过（renderer 的 complete 去重记忆在边沿通过时已记账，窗口稍后隐藏不会重新触发），侧边栏蓝点仍覆盖。
- **子代理运行期不视为完成（一次任务至多一条，目标恰好一条）**：父会话回合结束但 `subagentActivity === 'running'`（壳轨声明）或 facts 谱系证据为 busy 时，complete 候选进 G4 延迟（§3.2.3）。子代理全部结束后该 pending 在 **goal null / unknown / paused 语境**被**静默结清**——不弹横幅（goal active+disarmed / complete / blocked 仍按 #2/#4–#6 结算，横幅照常一次）；可续子代理的 settlement 会唤醒父会话再跑一轮，那一轮的完成才是用户看到的「会话已完成」（恰好一条）。**证据归一（I-12 判定面）**：壳行**声明过**活动（`subagentActivity` 或稀疏 `runningSubagents`）就由它裁决；壳行拿不出任何活动证据时（facts-only 来源的 `virtualRuntimeReport` 行、老生产者）回退 facts 谱系三值的单源分类器 `subagentActivityFromLineage`（client-core，与呈现面 facts overlay 同一份），两轨都没有证据才是 unknown（G3 不压制）。壳轨声明优先保证 mounted 来源的通道读数不被滞后 facts 改写（六面同源，§3.2.5；徽标一面见 §3.7）；壳轨这道守卫（declared 优先 + stale 降 unknown）在 `completion-observation.ts` 与 client-core `subagentActivityOf` 各有一份实现（输入形状不同、规则相同），改动须同拍并各自有测试锁。**已知边界（判据与验收口径的唯一登记处；§3.2.10 与 TODO A§7 只按编号引用）**：

- **① 父会话不再被唤醒**（父 agent 非 ACTIVE/已离线、宿主重启、`delivery:'caller'`、宿主 teardown）⇒ 该完成无横幅。会话已结束，接受。口径细分：**本地** caller 子代理仍进父 catalog（上游 `subagent/types.ts` 的「本地子代总是进 catalog」），因此照样构成 G4 busy 证据、且 caller 在 `notifySettlement` 早退不唤醒父会话 ⇒ 正是本边界；**外部** caller 运行不进 catalog、不构成 G4 证据。
- **② 派活瞬秒运行位未建立**（`runningChildCount` 同口径：运行位未知 ⇒ 不计）⇒ 派出那一轮的完成会立即通知一次。与上游一致，不用计数启发补救。
- **③ 延迟位无身份期间 + facts 中途恢复**（首报走壳边沿、或 facts 在结清前未曾可用）：恢复批的 COR-1 播种吸收首条可用水位 ⇒ 若它正是收尾完成则 0 横幅。与 ① 的区别是父会话确实被唤醒并完成，只是两轨都没留下可发的边沿。
- **④ 首次延迟候选即收尾**（前半段没有成为候选：I1 丢弃后 facts 行已前进、或页面晚开基线播种吸收）：延迟位拿到的就是收尾那次完成，没有更晚身份可依 ⇒ 结清静默，0 横幅。
- **⑤ goal 语境双标题**：延迟位遇 goal active+disarmed / complete / blocked 走 #2/#4 flush（「目标已完成/已停止」），随后唤醒回合的完成再发一条「会话已完成」。
- **⑥ 旧版本混跑**：三档横幅面——新网关 + 新桌面 = 不额外引入 0/2（§3.5 ①–⑨ 的已接受形态在任意组合下仍然适用；本组合不是无条件「恰好一条」）；旧网关 + 新桌面 = 镜像缺谱系字段 ⇒ 判定退回 presence/unknown（不 busy），派发轮与收尾轮可能各一条（1–2 条）；新网关 + 旧桌面 = `lineageVerified` 只在运行数>0 时下发（旧端的 busy 恰在正确处），但旧端 `releaseDeferred` 在 running 回落后仍会立即释放（旧口径的提前补发）⇒ 1–2 条；损坏谱系下发 `subagentKnown`，新旧两端都按 fail-closed 处理。双向保证是**不制造永久压制**，不是「不提前通知」；升级两端即收敛到 §3.5 ①–⑨ 已登记的界内。
- **⑦ 壳轨声明优先**：壳行声明 `subagentActivity:'none'` 而 facts 谱系显示在跑时，以壳为准（mounted 来源六面同源的必要条件）⇒ 该形态仍可能提前一条。声明与 facts 冲突属于通道滞后，不引入第二份判定。
- **⑧ 重启/首基线窗口的 fail-closed 延迟位**：gateway 重启后到首份成功基线之间，父行的 `subagentKnown`（谱系未认证 ⇒ fail-closed busy）会让该窗口内到达的**普通回合完成**进 G4 延迟；首份基线揭示子代全部 idle 后按常规静默结清（无 `absorbedSeq`，也没有唤醒回合可归）⇒ 0 横幅。窗口内若有多次完成，supersede 出口至多兑现**最后一条**（更晚身份），其余静默。窗口长度 = 重启到首份完整基线（poll 15s / sse ≤60s）；与 ④ 的区别是这里根本没有唤醒回合。
- **⑨ 静默结清后的「无 running 帧」唤醒完成**：可用 facts 批静默结清会补记栏的播种补偿（§3.2.3 水位与围栏第五处），让被延迟完成的迟到水位吞一次；若唤醒回合的完成**没有 running 帧**先到（观测链丢帧/合步），它就可能被这次补偿吞掉 ⇒ 该任务 0 横幅。与 ③ 的区别是 facts 全程可用（不是恢复批吸收）。取舍：宁少勿重——补偿存在的理由是同一完成的水位必然迟到，而「是不是新回合」只能靠 running 帧区分；闭合需要完成身份/唤醒信号（§3.2.10、TODO D§6），不得用计数/定时启发。

③④⑤⑨ 的闭合依赖「唤醒是否发生」的仓内信号（`session/follow` records 的 `user/message.source.kind=subagent-settled`，见 §3.2.10 与 TODO D§6）；①②⑥⑦⑧ 属上游/版本/窗口事实。

**损坏谱系（成环 / 自指父边 / 缺父边）的裁决**：`lineageVerified` 失效、`subagentKnown` 接管为 fail-closed busy；归并遍历用 in-progress 集合截断回边（2 环也必须在毫秒级终止，绝不死循环）。凭据是 `subagent-evidence.ts` 的模块说明与 `session-state-store.test.ts` 的环/自指用例——这是「列表不完整 ⇒ 抑制」在损坏数据上的同一纪律。**运行位滞后且带宿主完成身份**的形态已闭合：更晚的 `turn/end.seq` 记入 `absorbedSeq`，结清时按该身份兑现一次（§3.2.3 #13），同一完成随后从 facts 轨重放被 notified 水位吞掉；`running=true` 先作废延迟位（#1），「用户自己发一轮」不会被误认成收尾完成（对照用例钉住）。未读徽标应用同一压制（完成位保持武装，徽标投影同一个析取）。
- 通知失败（isSupported false / 系统权限拒绝）按永久或可重试结果保留在待投递账本，不推进已通知水位；会话业务不受影响，蓝点照常。notification-open 的可靠投递（`send()` 返回不等于消费成功、未 ACK replay、deliveryId/attempt ACK 坐标、FIFO、proof 隔离 same-id replacement）见 §3.3。renderer 来源 ownership/producer 账本同样只保留 active Map 项，退役即删除；单调 serial 只生成 token，不按历史 sourceId 留 tombstone；权威 delta 到达时 `retireInstanceProducers` 同步撤销 runtime/snapshot token 与缓存，再异步 dispose shell。

- **现行实现补遗**：修正臂的退役触发登记在 `scripts/upstream/verify/capabilities.json`（`session-controller/handleSessionStatus`、`sessionStatus.completionUnread` 两条 `retireWhen`）——capability 退役后本设计的修正 provenance 与完成点修正臂一并收敛。桥面判定名：`bridgeVerdict='absent' / 'pending'`（无桥形态与迟到桥的剪枝门口径，§3.2.4）；facts 播种态 `factsSeeded=true`（播种批/恢复批判定，§3.2.3 G5）。会话遗忘边界回归含 `FORGOTTEN_SESSION_LIMIT + 1` 越界用例（`completion-observation.test.ts`）。activation 事件到达后的缓存重扫（`scan`）只针对最后一份已观测事实缓存，不凭空枚举在场会话（§3.2.2）。

### 3.6 安全与纪律

- IPC 沿用 `trustedIpc` 全部门禁（sender = 主窗口 mainFrame + 控制面 origin）；payload 白名单 + 长度上限（防异常 title/body 刷屏）。
- 载荷全为非秘密投影（会话 id/标题/来源 label + 主进程签发的 opaque 生命周期 proof——侧边栏同源数据，无隧道 URL、无 SSH 材料）；proof 名册持久化在 `<userData>/notification-source-proofs.json`（0600、临时文件 + rename 原子替换），文件只存身份摘要 + proof（现行 scheme 2 = `sha256(logicalSourceIdentity)`；旧条目可能仍是 scheme 1 的五字段摘要，见下），不含明文 host/user/port（摘要不是可逆承诺——低熵主机名可被猜测；同目录 `<userData>/ssh-instances.json` 已含明文传输字段且权限相同，故不新增暴露面）；写失败 loud 并保留 dirty，下一个提交点重试（内存继续服务）。该持久化是“宿主重启不换身份”的最小实现：Registry 损坏/缺行（degraded/V5-A）时禁止落盘，避免把空/子集名册写成权威。
- 纪律见 §3.1。

**已知边界（proof 名册）**：首启（文件缺失）或名册损坏/格式不可识别 → 空名册启动、全部远端 proof 轮换一次，旧 durable 键（ledger/outbox/receipts）随之失效；这是升级的一次性代价，写入 release note。名册条目数 = 当前 active roster（不按固定条数截断）；损坏/格式不可识别 warn 一次。**摘要字段集迁移是条目级、不升文件版本**（`packages/desktop/notifications.ts#NotificationSourceProofs`）：文件版本保持 1，条目新增可选 `identityScheme`（缺失 = 1 = 旧五字段元组摘要；写入恒为 2 = 逻辑来源身份）；载入只保留条目的 scheme，首次投影时按该 scheme 计算匹配——旧条目若仍命中旧五字段元组即视为「未 retarget」，**升级为新摘要 + scheme=2、proof 原样保留**（dirty，下一个提交点落盘），命中不了才按原语义轮换。于是**升级首启不轮换历史**：gateway 换 SSH 账号/机制的行同样保留 proof 与 durable 通知历史，只有逻辑来源真的变了才轮换（回归 `packages/desktop/test/desktop-shell/notifications.test.ts` 的 scheme 迁移用例）。

来源证明与当前代际由 `notification-sources.ts` 统一持有，证明文件只负责读写；已提交名册先同步来源并清理旧代待发事件，再尝试写入证明、退役原生通知并发布变化。Swift 页面收到退役消息时以消息携带的旧来源指纹校验当前来源，避免迟到的删除消息清理同 ID 新代。发布暂时拒收时按旧身份有界合并并在可写或窗口恢复时重试；若身份历史超限或缺少旧证明，页面与原生 guest 通过完整健康名册按指纹对账，损坏或不完整的快照不裁决退役。**Rejected alternatives（退役身份）**：仅按连接 ID 处理迟到消息无法区分删除后的新代；仅依靠再次查询名册会漏掉两次查询都观察到重建后的边沿。

**Rejected alternatives（来源 proof 持久化）**：① 连接记录持久 durable id——要动 spec/两 provider 白名单/renderer 镜像/迁移，而 proof 已是全部 durable 键（outbox `eventKey`、chamber run 身份、宿主 receipts）的共同身份分量，收益重复；② 用传输身份元组哈希做 durable 键——要改全部 key/identity 调用点 + outbox v3/receipts v2，且不区分“删后同 id 同目标重加”；③ proof 每进程轮换、只把请求/订阅改代际——重启仍会退役并清空 durable 账本（本设计要修的正是这条）；④ 把 proof 写进 registry 文件——违反 registry 的凭据/证明分离与 `transport-manager.test.ts` 的“proofs 不进 registry 数据”断言；⑤ **整文件升 v2 + 一次性轮换**（摘要字段集变了就重算全部 proof）——一次升级会清空所有 gateway 来源的 durable 通知历史（outbox/receipts/ledger 键全部失效），与「保留历史」目标直接冲突；条目级 `identityScheme` 懒迁移把「字段集变了」与「来源真的变了」分开，代价只是每条目一个可选字段；⑥ **一次性迁移脚本 / 按文件 mtime 或备份名探测**——增加运维面且无法区分「已升级但尚未写回」，懒迁移（读到旧方案就按旧方案匹配、命中即就地升级）不需要第二遍不可回滚的批处理。

### 3.7 未读徽标：Dock/任务栏应用图标红气泡

完成未读 = 官方位（通道行 `completed`）∪ 修正臂（`correctionArms`）→ `projectBadgeCount(correctionArms, badgeSuppressionFacts(runtimeFacts, runningSessions), archivedSessions)`（跨来源；行脸的 `presented` 与归档行排除两道压制；0 = 清除）→ `window.dshChamber.badge.set(count)` IPC → 主进程（设置 `badgeEnabled` 权威 / 平台门）→ 宿主腿：Swift 写 `NSApp.dockTile` 后真读回 `{count, applied}`，同值跳过按读回判定，失败 loud 且有界重试；Windows Electron 经主进程 `setOverlayIcon` 写任务栏 overlay（0 清除、>99 显示 `99+`，窗口销毁清理）；窗口恢复/重载有重放钩子。
纯内存、不落盘、无水位；无壳来源按逐行 host 运行边沿武装（06 §4.2），facts 降级窗口只冻结武装、保留记忆；子代理行在源侧排除、永不主体。细节单源 = `packages/renderer/src/badge-count.ts` / `packages/renderer/src/app-hooks/use-badge-count.ts` / `packages/desktop/badge.ts`。

- **无壳来源的角标**：修正臂在 `factsOnly` 下对逐行 host `running true → false` 边沿武装（06 §4.2），徽标投影仍走同一析取 `armed = correctionArms[source][session] || row.completed`；facts 降级窗口保留行 + `stale` 只冻结武装、保留记忆，不触发遗忘（丢点方向 fail-closed）。子代理行已在源侧排除（镜像不投递、观察者跳过），永不主体、永不武装、不计徽标。
- **计数语义**：一个未读会话 = 1（同 OpenChamber「chats with unseen activity」，非通知条数）；pending（ask/request）不计数（窗口内提醒仍由侧边栏 pending 徽标承担）。投影输入只有两样：合并后的完成析取（`projectBadgeCount` 的 `row.completed`）与行脸的呈现位 `presented`（`sessionRowState(...).completedVisible` 的预计算结果——pending / 运行 / 子代理 / goal / stale 全在那一处派生，徽标不复述阶梯），外加归档行排除集。
- **离开前台的完成照常计入**：角标与通知门解耦——应用失活（窗口仍可见未遮挡）、最小化、隐藏、完全遮挡/另一 Space 期间的完成都照常武装并计入（修正臂按 attended 武装，返回前台且该行仍 current 时清除）；pending 不计数（窗口内提醒仍由侧边栏 pending 徽标承担）。
- **归档行排除**：归档会话不计数。归档行在任何视觉呈现面上都不呈现「完成未读」——列表/搜索/悬停卡的状态槽留空（06 §3.4；诊断属性/a11y 名的同源缺口见 06 §3.4），待办区显式排除（06 §8.1），且归档行不可打开（点击只提示），用户无法通过查看把它清掉；计入 Dock 会留下一个没有可见对应物、也清不掉的数字。排除集与渲染投影同源：来源连接且聚合就绪时取权威归档集（`deriveArchivedSessions`，含降级来源仍携带的记住集合）∪ 本页归档回声（`withPendingArchives` 隐藏的行）。**断连残余**：来源当前无投影时排除集不可得，冻结臂里若有归档会话，角标在断连期间仍可能显示该未读——重连后归档集恢复即归零（与「呈现边界」同一断连边界）。`badge-count.ts` 保持零 import，只消费 App 传入的 sourceId → sessionId 集合（`projectBadgeCount` 第 3 参）；省略/空集时语义与引入前逐字一致。
- **呈现边界（与窗口内蓝点同一析取）**：窗口内完成点 = `mergeRuntimeFacts` 合并后的行 `completed`（官方位 ∪ 修正臂），徽标投影同一读取形态——例外是归档行（行本身不渲染状态槽，呈现面不呈现的完成不计数）与运行中行（行尾呈现运行环，蓝点被优先级遮蔽，见下一条）。断连（来源 not-ready）清空该来源的通道运行时事实（窗口内无行可显示；App 合并层仍会以冻结臂补出 stale 行供徽标计数）；修正臂在无上报时冻结（06 §4.2），重连后按新上报重新对账。**首拉/投影滞后窗口同规**：来源已连接但聚合未就绪（`workspaces` 为空）、或事实行先于侧栏行落地时，徽标以事实为准、可能短暂领先于行/待办，聚合或行落地即对齐；行长期缺席只可能来自降级/失灵的事实载体，不改写冻结事实。
- **子代理压制（同窗口内蓝点语义）**：父会话回合结束但后台子代理仍存活（归一后 `subagentActivity === 'running'`）时，该会话已武装的完成点不计入徽标——否则「主分支闲置等子代理」期间 Dock 误亮红气泡。压制随行脸的 `presented` 一起给出（`sessionRowState` 的子代理/失败关闭 busy 分支），来源计数同时接收修正臂、合并运行时行及聚合投影的运行位，子代理计数归零即重推；父会话重新运行自然归零。断连窗口：来源 not-ready 即清运行时事实而修正臂冻结，重连后按新上报重新对账，自愈窗口接受。
- **运行中压制（同窗口内蓝点语义）**：会话 `running` 为真时，已武装的完成蓝点不在窗口内呈现（`sessionRowState` 把 running 排在 completed 之前，06 §4.3），徽标同样不计入——官方未读位跨 `turn/start` 保留（06 §4.1），运行期只遮蔽、不清位，idle 后计数自然回来；修正臂同样在运行期保留。`use-badge-count` 从聚合投影取运行中会话集（`projectRunningSessionIds`，与行尾环同一位——facts-only 来源的合并行没有 running）喂给行脸派生，`badge-count.ts` 保持零 import。
- **goal 压制（同窗口内蓝点语义）**：会话 goal 相位为 `active`（含 activation unknown）时，该会话已武装的完成蓝点不在窗口内呈现，徽标同样不计入。goal 走行脸 `sessionRowState` 的呈现门（同一 `presented`，`badge-count.ts` 保持零 import），输入是合并后 runtime（通道 ∪ 修正臂 ∪ facts overlay ∪ stale），与行/待办同拍（INV7）；断连来源上残留的 `subagentActivity` 照旧降 unknown 不压制。
- **主进程裁决与状态**：`pendingBadgeCount`（最近一次 renderer 意图）+ 设置权威裁决——`badgeEnabled` 关闭即强制清零，重开经 `reconcileBadgeCount` 恢复当前未读数（settings-set 后即时收敛，不等下一次推送）；quit 在途兜底清零。renderer 始终推真实计数，开关裁决在主进程（与横幅同纪律）。
- **平台门**（`badgePlatformGate`，诚实不假装）：darwin = Dock 红气泡（Swift）；win32 = Windows 任务栏 overlay 角标（主进程 `setOverlayIcon`；`badgeCountApiAvailable` 以主窗口 overlay 钩子存在为准，钩子缺失时 `supported:false` + 原因、`setBadge` 诚实拒绝 `applied:false`；design 23 §4）；其余平台 `supported:false` + 原因（Linux Electron 已移除，ADR-0009）；平台判定先于 API 可用性判定。
- **设置**：`notifications.badgeEnabled`（默认 true——被动指示，镜像蓝点「始终开启」与 OpenChamber 默认；与横幅主开关 `enabled` 独立）。设置 UI 在客户端页「通知」组加一条始终可见的无边框开关行（主开关下方、子设置卡上方），不增加边框层数；zh/en i18n。
- **renderer 推送**。按来源缓存徽标计数，合并运行时行、运行位所在的列表、修正臂或归档排除输入变化时重算该来源。合计变化后推送 Dock。首个计数包含清零，桥迟到与回执失败按有界重试收敛。 [来源计数](../../../packages/renderer/src/badge-projection.ts) · [推送](../../../packages/renderer/src/app-hooks/use-badge-count.ts)
- **校验**：`{ count }` 必须为有限数（结构化克隆可携带 NaN/Infinity，显式拒绝）、非负、≤ 9999（超上限响亮拒绝不静默截断）；小数 `Math.floor` 归一。
- **回执事件名**：宿主腿的呈现回执按事件区分 `show`（已显示）、`failed`（失败/超时）与诊断里的 `badge write` / `retire`（徽标写、来源退役关闭 banner）；Electron Windows 入口 `packages/desktop/electron/main.ts` 为现行接线（design 23），逻辑在 `notifications.ts` + 共享装配。
- **回执（W4）**：处理器是 async，返回真实投递结果——Swift 宿主提供 `setBadgeAndWait`（写后读回；放弃/主线程忙/读回不一致 ⇒ `applied:false` + 原因），Electron 缺省走同步叶（它本身就是真实结果）。渲染端把 `applied:false` 当未派发，与 IPC rejection 走同一条有界重试链，预算耗尽才释放计数变化闸并 loud。
- **纪律**：同 §3.1；计数是瞬时投影，绝不持久化。

**Rejected alternatives（角标/回执面）**：

- 「按窗口状态门控 Dock 角标写」：已删除。`NSApp.dockTile` 是应用级状态——主窗关闭后 app 仍在运行、Dock 图标仍在，按窗口状态丢弃清 0 写会让陈旧数字无法被纠正；窗口守卫只保留给真正需要窗口的腿（focusMainWindow/showMessage…）。回执不再乐观：宿主写后真读回 `{count, applied}`，读回不一致 ⇒ `applied:false`。
- 「按本地记忆跳过同值写」：否决。记忆一旦与真实 `dockTile` 分叉（别处改过角标），「跳过」会把写永久锁死（每次都读回不一致、却每次都不写 ⇒ `applied:false` 死循环）；同值判定必须取写后读回值，`applied = readback == intent`。
- 「跨通道别名表」（`notification-outbox` 的 `{hostKey → canonical run id}` 关联窗，残留键 `dsh-chamber.notification-outbox.aliases.v1`）：已删除。它存在的理由是「facts 完成没有宿主域判别符、只能按 host 时间关联」；身份换成 `completionSeq`（宿主 `turn/end.seq`）之后，带序的完成各有自己的身份，别名既不需要也不该赢。跨族关联由候选阶段的一次 `absorbCandidate` 与 outbox 的 `associateCompletion` 完成；残留存量键在 outbox 构造时一次性 `removeItem`，失败方向仍是重复而非丢失。**删除结论**：生产 facts intent 从不携带 `hostObservedAt`（只有壳边写它），旧 `hostKeyOf(facts)` 只能是 `seq:<seq>`、壳边是 `at:<updatedAt>`——两族键从不相等，这张表对 facts↔壳跨通道去重从未生效。
- 「给 gateway 事实源的 `dropSession` 也加一层过门」：触发条件是源整个离开连接 roster，此时丢弃该源的快照是正确语义；非权威空 roster 的风险已由既有 roster 权威门承担（05 §7.4）。真出现 roster 抖动导致的侧栏闪空，应在 roster 权威门收口。
- 「徽标按侧栏可见行集过滤」（覆盖归档之外的断连/聚合未就绪/`only` 筛选）：否决。断连与冷聚合窗口里行与点会随重连同拍恢复，这是「呈现边界」已登记的诚实边界；让徽标随无投影归零会在每次连接抖动时闪一次、并丢掉「离线来源仍有未读」的提醒。`only` 归档筛选是用户显式视图偏好，同样不该改写应用级未读数。归档行不同：它在任何筛选下都不呈现完成未读、且不可打开，是唯一永久不可见的类别，故只排除它。
- 「在 `mergeRuntimeFacts`/`deriveServers` 里删除归档行的 runtime 事实」：否决。归档行的 pending/goal 事实仍被悬停卡与诊断消费；删除事实会牺牲非完成读数，并把「呈现排除」混进事实合并层。排除只发生在徽标计数这一个投影点上，由 App 传 id 集合、`badge-count.ts` 保持零 import。
- 「不排除归档行，改为在归档行上呈现完成提示」：否决。归档行不可打开（点击只提示），任何提醒面宣称它需要查看都无法通过阅读结算；且与上游「归档行状态槽留空」的形态直接冲突。

## 4. 验证门与实机验收

- 判据与执行见 [gui-acceptance-checklist.md](../../checklists/acceptance/gui-acceptance-checklist.md) ；门清单单源 = `scripts/gates/registry/gate-surfaces.json`。


### 4.1 拒绝态的可见性与恢复入口

现象与契约：macOS 通知权限一旦落到 denied，系统不再允许 App 弹出授权框（`UNUserNotificationCenter.requestAuthorization` 只在 `.notDetermined` 弹），用户看到「测试通知发送失败」，真正原因（未授权/调度失败/超时）只进 sidecar 日志。契约（两个 flavor 共用同一条 IPC 面）：

- `dsh-chamber:notify` 应答为 `{shown, outcome, error?}`：宿主/OS 原文（Swift 的 `swift-edge-notification-*` 码、Electron 的 `describeNativeNotificationFailure` 文案）与裁决侧抑制原因（设置/注意力/去重/速率）都随应答返回——抑制原因**只并入既有 `error` 字符串**（如 `notification suppressed: on-screen`），不新增回执字段，冻结 preload / `global.d.ts` 回执形状 / ipc-surface-mirror golden 零变化；`error` 是结果而非拒绝。
- `dsh-chamber:open-notification-settings`（新 invoke，无载荷）：主进程用固定常量 URL（`x-apple.systempreferences:com.apple.Notifications-Settings.extension`）打开「系统设置 → 通知」，非 darwin 诚实回 false。renderer 不能传 URL——不把 `OPEN_RELEASE` 的白名单纪律扩成任意 URL 打开面。
- 设置页失败态展示：原因原文（不翻译）+ 权限提示 + 「打开系统设置」按钮；打开失败也 loud 展示。

**Rejected alternatives**：① 只在 Swift 侧加日志/对话框——Electron 侧同一失败面同样静默，会造出未登记的双端差异，且原因已在 sidecar 算出、只在 IPC 边界被丢掉；② 把授权申请提前到启动/进设置页——违反 design 25 S3·V1 的既定双端时机（首次真正投递才申请），且对已 denied 的账户零作用；③ 新增任意 URL 打开通道——把 release 页的严格白名单扩成通用打开面，安全面净增；④ denied 时回退成「应用内提示/响铃」——超出本设计的投影边界，且与 Electron 现状不等价。

## 5. 关联

- [06](./06-sidebar-enhancements.md) §4：运行时事实通道（检测事实源）；goal 行字段/三值解析/两个谓词/六面单源见 06 §4.1–§4.5（本设计 §3.2.1/§3.2.5 与之同一契约）。
- [17](../gateway/17-server-side-gateway.md) §10.7：P2a goal 事实增量面（只读 `session/list` 投影 + `$events` activation、可选 `session-state.goal` capability、隐私白名单）；P2b 的 SSH/dsh 通路见本设计 §3.5。
- [14](../runtime/14-sleep-background.md)：关窗/托盘/后台常驻——通知只在窗口不在前台/不可见时打扰；[15](./15-chamber-settings-page.md)：settings 壳平铺入口形态（通知并入 `__general`）；[16](../desktop/16-vscode-deeplink.md)：`pendingIntents` 队列 + drain（notification-open 重建竞态复用）；[01](../01-overview.md) §4：通知中心为移出域。

同一任务内到达的待投递变更合并写 journal。首次派发前同步冲刷对应身份，页面隐藏时同步冲刷待写变更。原生派发同时在飞最多两条，并发授权查询共用一次系统查询。每条通知仍单独按真实宿主回执结算。完成事实按来源所有权与会话查找候选，复用原始投递键。

## 6. 投递账本与回执

完成边沿先写入 renderer 的有界待投递账本，键包含来源化身、会话、类别与 host 水位；无水位的运行时边沿保留独立事件键，后到的可信 host 水位可补充该条记录。账本在重载后恢复；宿主进程重启（页面保留）时 durable 账本不因 proof 轮换而删除（proof 名册持久化）；应用新启动（fresh boot）仍按 §3.5 丢弃 complete 账本的 pending 结算位。native 投递 journal 是独立的 durable 投递记录：跨 reload 与跨应用重启继续投递（同一完成由身份门防重），不随 fresh boot 丢弃。原生回执明确区分 `shown`、策略性 `suppressed`、`retryable` 与 `permanent`；只有前两类结算通知水位。暂时读不到 `turn/end` 的事实保持待分类，后续基线继续读尾；观察者时间只用于未读，不能伪装成 host 完成水位。主进程用稳定 `eventKey` 识别回执丢失后的重试；设置页 `test` 每次点击都是新请求，不进入已显示回执表。账本另为每次 renderer→原生尝试签发单调回执票据；`eventKey` 在重试间保持稳定供原生防重，回执票据只准结算当前在途尝试。记录被撤销后即使同键重新入队，旧回执也不能删除或封锁新记录。过期回执不计入投递诊断与通知水位。

- **gateway 镜像与无壳观察者**在已观察到停止边沿但读不到 `turn/end` 时只能报告 `reconstructed` 未读；只有后续读到可归属的新 `completed` 尾巴才升级到 `observed`，进入通知账本。若只知道最近用户提示水位前进，连运行和停止都没有观察到，就保留待分类且不凭该提示武装未读（它也可能只是排队的用户消息）；提示水位前进时仍要撤销旧完成，避免 `max(updatedAt, completedAt)` 把旧完成伪装成新通知水位。
- **无壳观察者**在已经知道本轮最近用户提示的 host 时间时，也不得把 `session/follow` 返回的上一轮尾巴归给本轮：`turn/end.time` 必须严格晚于该提示水位。等于水位、缺少 host 时间或读尾失败均保留待分类并由独立基线再次读尾；观察者的 `pendingClassifications` 仪表显示待分类数量。`session/list` 的 `running=false`、authority 的 `episodeEnded` 只能证明停止，不能在缺少可归属 `turn/end.reason` 时生成完成通知。
- `session/list` 是 HTTP unary，`session/follow` 是同一 `remote.mux` 载波上的逻辑流：按独立 `streamId` 打开，只消费该流的 opening snapshot 与后续 event，读到 `turn/end` 即发 cancel；无尾巴的 snapshot 保持流至有界期限，载波替换和观察者停止也结算并取消在途流。把 follow 当作 HTTP unary 会使真实宿主拒绝读尾，完成永远只能降级为 reconstructed。`updatedAt` 来自最近用户消息的事件时间（空会话回退创建时间），与 `turn/end.time` 都是毫秒精度；两事件同毫秒无法仅凭时间比较区分先后，故保留待分类，不把等值尾巴用于通知。要消除该漏报边界，需要能关联用户消息和 turn/end 的序号或轮次键。
- **facts 通道实现**：可判性/快照在 `session-facts-source.ts`（含 `buildEmptySnapshot`、`handleStatus` 与 `protocolFactsSeen`）；判定面读 `projectRuntimeFacts`（`use-notifications` 侧）后 `isFactsDecisionUsable`。
- **无壳观察者的可信全量 `session.list` 连续两次缺席同一会话**，才将该行退役；一次缺席保留原行，但暂停其在途读尾分类，期间收到该会话的 status/added/activity 会重置缺席计数。**两平面差异（有意登记）**：P2a 网关镜像已改为单阶段删除——一次成功且完整的基线缺席即进 `removedSessionIds` 并从 store 删除（17 §10.7）；观察者保留两次容忍，因为它的 `session/list` 采样时点不可知（host churn 下一次样本可能不完整），而网关的缺席分支只在「成功且完整」的基线上到达且删除有显式 wire 通道。退役与显式 `removed` 走同一清理路径，删除不生成完成边沿。观察者 `stop()` 清除行、运行轮次及待分类读尾；同一对象再次 `start()` 必须从新基线建立事实，旧生命周期的读尾不能写入新行。
- [投递队列](../../../packages/renderer/src/app-hooks/use-notification-delivery.ts)按事件安排重试。来源身份暂不可用时，仅该来源的到期事件等待 5 秒再检查，其他来源仍按各自的截止时间唤醒。身份已变更的旧事件直接作废。
- **待投递与事实水位按同一次完成匹配**：旧水位的 `permanent` 记录留作失败证据，但不得压住同会话更高水位的新完成。运行时 armed 只代表边沿已经入队；无水位运行时边沿收到 `shown` / 策略性 `suppressed` 后，另记易失的已结算待归属位，后到的 host 水位才可据此播种已通知水位。观察到重新 running 即清除该位；单凭 armed 不得将新的 host 水位当成已投递。
- 原生系统显示与 renderer 落盘之间没有原子事务。宿主进程在显示后、回执记录前崩溃时，静态测试不能证明跨进程恰好一次；该窗口由打包态故障注入验收。运行时边沿没有 host 运行轮次 ID。若旧运行时通知仍待投递，且新一轮运行的 true/false 两个状态都丢失，后到的 host 水位不能无歧义地归属旧或新完成。该混合证据窗口需端到端故障注入；要消除歧义须由宿主提供两通道共有的运行轮次键。

**Rejected alternatives** 全队列统一等待会让一个断开的来源推迟健康来源的通知。提前推进通知水位会把投递失败变成永久漏报；把所有原生 `shown:false` 当策略压制会吞掉暂时性权限、速率和 IPC 故障；把重试仅交给 5 秒去重窗会在其到期后重复显示；把同会话任一 pending 或 armed 当作已通知，会让旧永久失败吞掉新一轮完成；仅用稳定 `eventKey` 归属异步回执会让已撤销记录的旧结果结算同键新记录，因此投递尝试另有票据；无壳观察者基线首次缺席就退役会把短暂不完整样本误判为删除（observer 保留两次容忍；网关镜像 plane 的缺席分支只由成功且完整的基线到达且有显式 `removedSessionIds` 通道，故按上游 ready-即删单阶段删除）；永不按基线缺席收敛则让丢失 `removed` 帧的旧 running 行永久存在；把 `running=false` 或 authority 的纠偏边沿升级成 complete 会将用户停止误报为完成；把 `session/follow` 的最近尾巴无条件归给当前运行会复用旧 `turn/end`，因此必须按 host 提示时间校验。
