/**
 * P2 wiring lock: the session-fact authority has exactly ONE policy owner (the pure
 * package) and one executor; the App holds no second planner/state machine.
 *
 * These are source-text locks, not behavior tests: the behavior lives in
 * packages/dsh-stream-state/test/authority/ and the executor's own suite. They exist
 * to make "a new repair function at the symptom layer" fail loudly.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { appHookFiles, appWiringFrame } from '../support/wiring-sources.ts'

const app = stripComments(readFileSync(fileURLToPath(new URL('../../src/App.tsx', import.meta.url)), 'utf8'))
const sidebar = stripComments(readFileSync(
  fileURLToPath(new URL('../../../dsh-chamber-client-ui-sidebar/src/client/index.ts', import.meta.url)), 'utf8'))
const executor = stripComments(readFileSync(
  fileURLToPath(new URL('../../../dsh-chamber-client-core/src/session-fact-reconcile.ts', import.meta.url)), 'utf8'))
const hook = stripComments(readFileSync(
  fileURLToPath(new URL('../../src/app-hooks/use-bridge-subscriptions.ts', import.meta.url)), 'utf8'))
// 事实/壳两条通道与升级 ladder 的执行端已随通知/未读投影簇、聚合刷新簇抽到
// 命名 hook；锁跨 App + 两个 hook 取并集（presence/absence 都不放松）。
const notificationsHook = stripComments(readFileSync(
  fileURLToPath(new URL('../../src/app-hooks/use-notifications.ts', import.meta.url)), 'utf8'))
const factsSource = stripComments(readFileSync(
  fileURLToPath(new URL('../../src/session-facts-source.ts', import.meta.url)), 'utf8'))
const completionObservation = stripComments(readFileSync(
  fileURLToPath(new URL('../../src/completion-observation.ts', import.meta.url)), 'utf8'))
const factsMode = stripComments(readFileSync(
  fileURLToPath(new URL('../../src/session-facts-mode.ts', import.meta.url)), 'utf8'))
const clientCore = stripComments(readFileSync(
  fileURLToPath(new URL('../../../dsh-chamber-client-core/src/derive.ts', import.meta.url)), 'utf8'))
const factsLifecycleRaw = readFileSync(
  fileURLToPath(new URL('../../src/app-hooks/use-session-facts-lifecycle.ts', import.meta.url)), 'utf8')
const factsLifecycle = stripComments(factsLifecycleRaw)
// The frame is ENUMERATED (App.tsx + every app-hooks module), never concatenated by
// hand: a newly extracted hook cannot fall out of the frame and turn the doesNotMatch
// locks below vacuously true.
const { text: frame } = appWiringFrame()
const projection = stripComments(readFileSync(
  fileURLToPath(new URL('../../src/notification-projection.ts', import.meta.url)), 'utf8'))
const logStore = stripComments(readFileSync(
  fileURLToPath(new URL('../../../dsh-chamber-client-core/src/authority-log-store.ts', import.meta.url)), 'utf8'))
const completeLedger = stripComments(readFileSync(
  fileURLToPath(new URL('../../src/complete-ledger.ts', import.meta.url)), 'utf8'))
const correctionMarks = stripComments(readFileSync(
  fileURLToPath(new URL('../../../dsh-chamber-client-core/src/session-correction-marks.ts', import.meta.url)), 'utf8'))
const statusWriteFace = stripComments(readFileSync(
  fileURLToPath(new URL('../../../dsh-chamber-client-ui-sidebar/src/client/status-write-face.ts', import.meta.url)), 'utf8'))

test('the wiring frame enumerates every app-hooks module (no hand-written union)', () => {
  const { files } = appWiringFrame()
  const hooks = appHookFiles()
  assert.equal(files[0], 'App.tsx', 'the frame must start at the composition root')
  assert.ok(hooks.length >= 10, 'the seam directory must stay non-trivial（得到 ' + String(hooks.length) + '）')
  for (const hook of hooks) {
    assert.ok(files.includes('app-hooks/' + hook), 'a hook fell out of the wiring frame: ' + hook)
  }
})

test('the App has no second liveness planner or state machine', () => {
  assert.doesNotMatch(frame, /planSessionLiveness|sessionLivenessRef|markSessionLiveness/)
  assert.match(frame, /sessionAuthorityEscalationLadder\(LADDER_TABLES\.authority\)/)
  assert.match(frame, /planLadder\(/)
  assert.match(frame, /chamberBridge\.requestSessionListRefresh\(id\)/, 'the tick drives the executor')
})

test('the facts-authority gate never enters the completion/notification projection', () => {
  // 完成通知与徽标走原始 factsChannelOf / store，不读展示门：门只允许改
  // `entry.sessionFacts`（评审 m4 的负控）。
  const gate = /facts-authority|presentedSessionFactsMode|producerOwnsSessionFacts/
  assert.doesNotMatch(frame, gate)
  assert.doesNotMatch(projection, gate)
  assert.doesNotMatch(completeLedger, gate)
  assert.doesNotMatch(completionObservation, gate)
})

test('the producer executes the one authority reducer + probe ladder', () => {
  assert.match(sidebar, /new SessionAuthorityReconciler\(/)
  assert.match(sidebar, /readOfficial: readOfficialProjection/)
  assert.match(sidebar, /readAuthority: readAuthorityRunning/)
  assert.match(sidebar, /correct: correctAuthorityRunning/)
  assert.match(executor, /reduceSessionAuthority\(/)
  assert.match(executor, /sessionAuthorityProbeLadder\(LADDER_TABLES\.authority\)/)
  assert.doesNotMatch(executor, /maxAttempts|verifyTimeoutMs|SESSION_FACT_RECONCILE_DEFAULTS/)
})

test('the write-back only ever writes false, behind the detected write face', () => {
  assert.match(sidebar, /face\.write\(id, false\)/)
  assert.doesNotMatch(sidebar, /handleSessionStatus\([^)]*true[^)]*\)/)
  // 具体成员探测与能力守卫只在 write-face 叶子；index.ts 不直呼（I-10）。
  assert.match(statusWriteFace, /typeof concrete === 'function'/)
  assert.match(statusWriteFace, /member: 'handleSessionStatus'/)
  assert.match(sidebar, /face\.write === undefined/, 'none 分支必须有降级路径')
})

test('authority actions persist to the machine-local ring (P5)', () => {
  assert.match(sidebar, /appendAuthorityLog\(storage, chamberInstanceId, entry\)/)
  assert.match(sidebar, /authorityLogStorage\(\)/)
  assert.match(logStore, /AUTHORITY_LOG_KEY = 'dsh-chamber\.authority-log\.v1'/)
  assert.match(logStore, /AUTHORITY_LOG_MAX_PER_SOURCE = 32/)
})

test('completion notifications have one policy entry and one edge implementation (P3, goal-aware v5 migration)', () => {
  // Wave3 迁移后：壳 report 与 facts 快照都经 observeSource → applyObservationBatch
  // 喂**唯一**的 reconcile（notification-projection）；App 与两个接线 hook 都不得再建
  // 第二 planner，也不得在接线层重实现水位原语（nextNotifiedWatermark/shouldNotifyWatermark）。
  assert.match(hook, /observeSource\(/)
  assert.match(hook, /applyObservationBatch\(/)
  assert.match(notificationsHook, /observeSource\(/)
  assert.match(notificationsHook, /applyObservationBatch\(/)
  assert.doesNotMatch(
    frame + '\n' + hook,
    /planRuntimeNotifications|planFactsNotifications|detectNotificationEdges|dedupeCompleteEdges|isStaleRunIdentity|shouldNotifyWatermark|nextNotifiedWatermark/,
  )
  assert.match(projection, /export function reconcile\(/)
  // 边沿判定的唯一现役实现在 completion-observation（壳候选 + 每会话转移记忆）；
  // 旧 planner 与纯函数边沿检测/去重的测试专有孤岛已删除，不得再出现第二套。
  assert.match(completionObservation, /memory\.shellRunning === 'running' && shellRunning === 'idle'/)
  assert.match(completionObservation, /memory\.shellPending !== shellRow\.pending/)
  assert.doesNotMatch(
    frame + '\n' + hook + '\n' + completionObservation + '\n' + projection,
    /planRuntimeNotifications|planFactsNotifications|detectNotificationEdges|dedupeCompleteEdges|isStaleRunIdentity/,
  )
})

test('both run-start sites use the ordering rule, never an unconditional clear (A3)', () => {
  // 迁移自 notification-run-scope（旧 planner 直测已删）：run-start 不得有无条件清
  // 结算标记的第二权威；认领同一完成前必须有「facts 行不晚于 host 锚点」的同域序。
  for (const [label, text] of [['use-bridge-subscriptions', hook], ['use-notifications', notificationsHook]] as const) {
    assert.doesNotMatch(text, /observeRunStart\(|markRunStarted\(/, label + ' 不得有无条件 run-start 权威')
    assert.doesNotMatch(text, /clearRuntimeSettled\(sourceId, (row\.sessionId|sessionId)\)/, label + ' 不得为迟到的 running 快照丢结算标记')
  }
  assert.match(
    notificationsHook,
    /completionAlreadySettled\(settled, notification\.sessionId, factsRow\?\.updatedAt\)/,
    '锚点序：行严格更新才属于下一轮运行（比较本体走唯一实现）',
  )
  assert.match(notificationsHook, /pendingClaims\.has\(notification\.sessionId\)/, '在途原生投递必须让行，不被 facts 吸附')
})

test('the same-completion anchor rule has ONE implementation shared by both sinks (I2)', () => {
  // 缺陷史：facts sink 有锚点判定、壳 sink 没有 ⇒ producer 重置后的壳完成重放双发。
  // 比较本体只允许在 complete-ledger 出现一次；两个 sink 都引用它，且不得内联重写。
  assert.match(completeLedger, /export function completionAlreadySettled\(/)
  assert.match(notificationsHook, /completionAlreadySettled\(/)
  assert.match(hook, /completionAlreadySettled\(\s*completeLedgerRef\.current\.runtimeSettled\(sourceId\)/)
  assert.doesNotMatch(
    hook + '\n' + notificationsHook,
    /updatedAt <= anchor/,
    'sink 不得内联重写锚点比较（唯一实现在 complete-ledger）',
  )
})

test('the correction provenance is minted before the write and gates the shell candidate (I3)', () => {
  // 缺陷：写回造成的 true→false 在 facts 轨不可用时被当宿主完成通知。provenance 必须在
  // 写之前落（写回同步触发 store 订阅 → sync），只在行真正以非 running 落报告时消费；
  // 生命周期（租约到期弃标、写回/自校验失败撤回）在纯包 session-correction-marks 单测，
  // 防的是「写回没落地却把更晚一次真完成认成修正」的反向误判。
  const armAt = sidebar.indexOf('correctionMarks.arm(targets, Date.now())')
  // 写回只走探测出的 write face（I-10）；直呼上游具体成员不再是允许的路径。
  const writeAt = sidebar.indexOf('face.write(id, false)')
  assert.ok(armAt > -1 && writeAt > -1 && armAt < writeAt, '标记必须先于写回落下')
  assert.match(sidebar, /detectStatusWriteFace\(ctx\.sessions\)/, '写面必须经探测决定')
  assert.doesNotMatch(sidebar, /(?:service|ctx\.sessions)\.handleSessionStatus\(/, '不得直呼具体成员')
  assert.match(sidebar, /createCorrectionMarks\(5_000\)/, '租约必须有界')
  assert.match(sidebar, /correctionMarks\.retract\(/, '写回抛出/自校验失败必须撤回标记')
  assert.match(sidebar, /report\.sessions\[id\] = \{ \.\.\.row, corrected: true \}/)
  assert.match(completionObservation, /shellRow\.corrected === true && hostCompletion === undefined/)
  assert.match(
    completionObservation,
    /const hostCompletion = factsChannelRow === undefined \? undefined : factsCompletionOf\(factsChannelRow\)/,
  )
  assert.equal(
    (completionObservation.match(/factsCompletionOf\(factsChannelRow\)/g) ?? []).length,
    1,
    '宿主证据只解析一次：I3 门与 R1 锚继承同读一个值，互斥是结构性的，不得各自重算',
  )
  assert.match(correctionMarks, /now >= deadline/, '过期标记不得消费更晚的边沿')
})

test('the notification association uses the facts host anchor, never the content watermark', () => {
  // The outbox associates a pending runtime edge with a facts completion through the
  // host `updatedAt` BOTH sides carry. Passing the content watermark (completedAt ??
  // updatedAt) as that anchor was the double-banner defect; the API now requires the
  // anchor object, and this lock pins the one caller's value and its single call.
  assert.match(notificationsHook, /hostUpdatedAt: row\.updatedAt/)
  assert.match(notificationsHook, /associateCompletion\(sourceId, lifecycle\.fingerprint, sessionId, observed\)/)
  assert.match(notificationsHook, /pendingSessions\.add\(sessionId\)/)
})

test('the completion observation seam keeps its identity/page-boot/shell-report inputs (v5 §3.2/§3.5)', () => {
  // 两条通道必须用同一个 identity（来源指纹 + 页代 bootToken）与同一个 pageBoot
  // 判定，否则 G1 代际门会在通道之间互相丢弃、fresh 判定会吞掉本页新建的 pending。
  assert.match(hook, /observeSource\(\{[\s\S]{0,400}?identity: completionIdentity\(sourceFingerprint, bootToken\)/)
  assert.match(hook, /pageBoot: bootVerdict/)
  assert.match(hook, /shellReport: true/)
  assert.match(notificationsHook, /identity: completionIdentity\(owner\.fingerprint, bootToken\)/)
  assert.match(notificationsHook, /pageBoot: bootVerdict/)
  // App 把观测状态 / 落盘出口交给桥（P2a/P2b 的 goal 事实断链守卫）。
  assert.match(app, /completionObservationRef,\s+persistCompletionLedger/)
  assert.match(app, /bootToken: notificationsBoot\.boot\.token,\s+bootVerdict: notificationsBoot\.boot\.verdict/)
})

test('the badge is fed the merged runtime projection (design 19 §3.2.5/§3.7, INV7)', () => {
  // deriveServers 的 server.runtime 才是六面共用的合并投影（通道 ∪ 蓝点 ∪ facts
  // overlay ∪ stale）；原始通道报告（App 的 useState runtimeFacts）里没有 facts-only
  // 的 goal 压制输入，徽标退回它时点/待办/徽标分叉（M5 wiring lock，Wave6 收口）。
  assert.match(app, /useBadgeCount\(\{\s*servers,\s*correctionArms,\s*archiveEcho: echoes\.archive,/u)
  const projection = readFileSync(
    fileURLToPath(new URL('../../src/badge-projection.ts', import.meta.url)), 'utf8')
  assert.match(projection, /badgeSuppressionFacts\(\{ \[id\]: server\?\.runtime \}, running\)/)
  assert.match(projection, /projectArchivedSessionIds\(projection, archiveEcho\)/)
  // 纯函数住零 import 的 badge-count.ts（徽标计数模块的零依赖纪律不变）。
  const badgeModule = readFileSync(
    fileURLToPath(new URL('../../src/badge-count.ts', import.meta.url)), 'utf8')
  assert.match(badgeModule, /export function projectArchivedSessionIds\(/, '归档排除集纯函数在 badge-count.ts')
  assert.doesNotMatch(badgeModule, /^import /mu, 'badge-count.ts 保持零 import')
  const badgeCall = /useBadgeCount\(\{([\s\S]*?)\}\)/u.exec(app)
  assert.ok(badgeCall !== null, '必须存在 useBadgeCount 调用点')
  const badgeInputs = badgeCall[1]
  assert.doesNotMatch(badgeInputs, /\bruntimeFacts\s*,/u, '不得以 shorthand 把原始 runtimeFacts 传进徽标')
  assert.doesNotMatch(badgeInputs, /runtimeFacts:\s*runtimeFacts\b/u, '不得把原始 runtimeFacts 直接传给徽标')
})

test('the complete ledger persists when a prune/forget changes the durable tables (M6)', () => {
  // 内存是权威、磁盘是缓存：剪枝/退役删掉的 durable 表项（notifiedRuns/pending/
  // outcomes，落盘载荷三表）必须排一次写，否则重启后旧判定从磁盘复活。prune 返回
  // { changed, durableChanged }：只有 durableChanged 才排盘——页内水位 notified 与
  // 六张易失表的清理不进载荷，排盘是无谓写。App 的早期 effect 在
  // schedulePersistNotifications 定义之前就捕获它，所以走 ref 镜像
  // （与 flushNotificationsRef 同纪律）；退役用 immediate 出口，不等 1s 节流。
  assert.match(app, /if \(completeLedgerRef\.current\.prune\(live\)\.durableChanged\) schedulePersistNotificationsRef\.current\(\)/)
  assert.doesNotMatch(
    app,
    /if \(completeLedgerRef\.current\.prune\(live\)\) schedulePersistNotificationsRef\.current\(\)/,
    '不得退回 boolean changed（易失表清理也会排盘）',
  )
  assert.match(app, /ledger\.hasDurable\(sourceId\)/)
  assert.match(app, /ledger\.forget\(sourceId\)/)
  assert.match(app, /if \(ledgerHadDurable\) persistNotificationsImmediatelyRef\.current\(\)/)
  assert.match(app, /schedulePersistNotificationsRef\.current = schedulePersistNotifications/)
  assert.match(app, /persistNotificationsImmediatelyRef\.current = \(\) => persistCompletionLedger\(true\)/)
})

test('FINAL-C wiring: the observation-state prune withdraws the ledger scope before any rebuild', () => {
  // 观测状态删除 = 观测代终结：同一拍必须 scoped withdraw 账本易失轨（armed/
  // armedFloor/settleFence/goalKnown）+ pending。否则门关窗口（未结算/degraded/
  // rosterIncomplete）下 durable 剪枝不执行，残留的旧 pending 会被重建的新代首个
  // outcome 以旧 watermark flush。notifiedRuns/outcomes 保持 durable（页内水位 notified
  // 本就不落盘），故用 withdraw 而非 forget；pending 被删时必须排一次落盘。
  const loopMarker = 'for (const sourceId of [...completionObservationRef.current.keys()]) {'
  const start = app.indexOf(loopMarker)
  assert.notEqual(start, -1, 'the observation-state prune loop must exist')
  const end = app.indexOf('if (durableUnreadPruneAllowed(', start)
  assert.notEqual(end, -1, 'the loop must sit before the durable prune gate')
  const loop = app.slice(start, end)
  assert.match(loop, /completionObservationRef\.current\.delete\(sourceId\)/, 'the observation state is deleted')
  assert.match(
    loop,
    /withdrawObservationState\(completeLedgerRef\.current, sourceId\)/,
    'the same pass must scoped-withdraw the ledger (FINAL-C)',
  )
  assert.match(loop, /schedulePersistNotificationsRef\.current\(\)/, 'a dropped durable pending must be persisted')
  assert.match(
    app,
    /import \{[\s\S]*?withdrawObservationState,[\s\S]*?\} from '\.\/completion-observation\.ts'/,
    'the helper is imported from the observation module (single source)',
  )
})

test('the badge push retry chain is cancelable on unmount (M4)', () => {
  const badge = stripComments(readFileSync(
    fileURLToPath(new URL('../../src/app-hooks/use-badge-count.ts', import.meta.url)), 'utf8'))
  // 重试链必须由 createBadgePushRetry 持有：调度前清旧 timer、卸载 cancel
  // （否则在途 reject 会在卸载后继续排 timer）。
  assert.match(badge, /createBadgePushRetry\(\{/)
  assert.match(badge, /badgeRetry\.start\(/)
  assert.match(badge, /useEffect\(\s*\(\) => \(\) => \{\s*badgeRetry\.cancel\(\)\s+\},\s+\[badgeRetry\],?\s*\)/)
  assert.doesNotMatch(badge, /badgeRetryTimerRef/)
})

test('the retained-view unverified-running arm stays wired (design 05)', () => {
  assert.ok(frame.includes('shouldDropUnverifiedRunningFacts('), 'the 90s bound must stay wired to the drop decision')
  assert.ok(frame.includes('...new Set([...stalledSources, ...unverifiedSources])'), 'both banner sources share one visible set')
  assert.ok(frame.includes('unverified: unverifiedSourcesRef.current.includes(sourceId)'), 'the report must mark unverified sources')
})

test('the escalation ladder gates both levers on stuck evidence', () => {
  assert.match(frame, /stuckEvidence: authority\?\.stuckSince !== undefined/)
  assert.match(frame, /escalationBlocked:/)
})

test('facts decidability has ONE owner: no consumer may re-spell the rule', () => {
  // 判定面只有一份可用性规则（owner = session-facts-source 导出的两支谓词，判定面直接
  // 引用 isFactsDecisionUsable）：渲染面用 isFactsUsable（含 stale），判定面用
  // isFactsDecisionUsable；不得新增恒真 factsVerified、内联 !stale 等第三/第四种写法
  // ——载体抖动时账本会在两条通道间来回重算。
  assert.ok(factsSource.includes('export function isFactsUsable('))
  assert.ok(factsSource.includes('export function isFactsDecisionUsable('))
  assert.ok(factsSource.includes("verdict === 'ok' && snapshot.serviceable !== false && snapshot.stale !== true"))
  // 判定面必须引用 owner，不得内联重写（stale 检查只能出现在 owner 里）。
  for (const [label, text] of [
    ['notifications hook', notificationsHook],
    ['completion observation', completionObservation],
    ['facts mode', factsMode],
  ] as const) {
    assert.ok(text.includes('isFactsDecisionUsable('), label + ' 必须用唯一判据')
    assert.ok(!text.includes('factsDecisionInput'), label + ' 不得引用已删除的元组 helper')
    assert.ok(!text.includes('stale !== true'), label + ' 不得内联可判性规则')
    // 判定面**不得**触及渲染支谓词：留着它就能用 isFactsUsable(x) && x.stale === false
    // 越过「唯一判据」的命名锁（已验证逃逸路径）。
    assert.ok(!text.includes('isFactsUsable'), label + ' 是判定面，不得引用渲染支谓词')
  }
  // 修正臂装配的唯一接入点：快照可用性取自 owner（恒真 factsVerified 已删）。
  assert.ok(notificationsHook.includes('const usable = isFactsDecisionUsable(snapshot)'))
  // 回归锁：禁止把该判据写成恒真（「可用 ? serviceable!==false : true」会让规则 0 成死代码）。
  assert.ok(!notificationsHook.includes('serviceable !== false'), 'hook 不得内联可判性规则')
  assert.ok(!notificationsHook.includes('factsVerified') && !notificationsHook.includes('usableFacts'))
  // App 不再有第二处判据（读水位/全部已读已退役）：元组 helper 与渲染支谓词都不得复活。
  assert.ok(!app.includes('factsDecisionInput'), 'deleted tuple helper must not come back')
  assert.ok(!app.includes('isFactsDecisionUsable') && !app.includes('isFactsUsable'),
    'App 的 facts 呈现走 host/servers 的 overlay，不得再有判定面/渲染支谓词的直接引用')
  // 能力一览（session-facts-mode）也不得内联重写可判性规则。
  assert.ok(factsMode.includes("return isFactsDecisionUsable(snapshot) ? 'full' : 'degraded'"))
  assert.ok(!factsMode.includes("snapshot.stale === true ? 'degraded'"))
})
test('every RENDERED runtime row field rides the report signature (factAt, quantized to a 1s bucket)', () => {
  // runtimeReportSignature 是 App 提交运行时事实前的去重键：漏签一个渲染字段，
  // 该字段的单独变化就被整个丢弃（factAt 冻结 ⇒ data-chamber-fact-at 永远首见值）。
  // 但原始 factAt 每次观测都前进（实机风暴约 27 次/秒发布），去重门永不命中；因此签名
  // 只签 1000ms 桶（桶内观测不重发布、跨桶仍重发布），原始值仍原样进 report 供渲染。
  assert.match(clientCore, /const FACT_AT_SIGNATURE_BUCKET_MS = 1_000/, 'factAt 的签名桶宽必须是 1000ms')
  assert.match(
    clientCore,
    /return factAt > 0 \? Math\.floor\(factAt \/ FACT_AT_SIGNATURE_BUCKET_MS\) : ''/,
    'factAt 只签量化桶（0/缺席同为「无观察者事实」，不制造 churn）',
  )
  assert.ok(clientCore.includes('const factAtBucket = factAtSignatureBucket(facts.factAt ?? 0)'))
  const mux = stripComments(readFileSync(new URL('../../src/source-mux-facts.ts', import.meta.url), 'utf8'))
  assert.ok(mux.includes('factAtSignatureBucket(row.factAt)'), '两条事实路径必须共用发布桶')
  assert.ok(!clientCore.includes("? facts.factAt : ''"), '不得回到按原始 factAt 签名（那是发布风暴的来源）')
})

test('A3 dev flag wiring: default OFF, arm-time read, mounted-gated plan, and the S2 risk is documented', () => {
  // 开关 = devtools A/B 面（默认关）；打开后已挂载壳来源不进 facts 订阅面。锁四件事：
  // ① 名与极性（只认显式 true；缺省/false/其它真值一律关）；② arm/渲染时读取无缓存；
  // ③ mounted 表只在开关开时驱动重算（默认路径不新增 listener）；④ 期望态只剩规划器一份。
  assert.match(factsLifecycle, /const A3_SKIP_MOUNTED_FACTS_GLOBAL = '__DSH_CHAMBER_A3_SKIP_MOUNTED_FACTS__'/,
    'the dev flag name is pinned')
  assert.match(factsLifecycle, /\[A3_SKIP_MOUNTED_FACTS_GLOBAL\] === true/,
    'only an explicit boolean true enables the dev flag (default OFF)')
  assert.ok(!factsLifecycle.includes('!== false'), 'the A3 flag must not borrow the default-ON polarity of live sync')
  assert.match(factsLifecycleRaw, /默认关闭/, 'the flag must document that it ships off')
  // ② arm-time read, no module-level cache: the read happens in the hook body.
  assert.match(factsLifecycle, /const a3SkipMountedFacts = readA3SkipMountedFacts\(\)/,
    'the flag is read at arm/render time in the hook body (no cache)')
  assert.doesNotMatch(factsLifecycle, /(?:^|\n)(?:let|const) a3SkipMountedFacts/,
    'no module-level cached copy of the flag')
  assert.match(factsLifecycle, /readA3SkipMountedFacts\(scope: unknown = globalThis\): boolean/,
    'the reader keeps the injectable scope seam for tests')
  // ③ the mounted store drives recomputation ONLY when the flag is on (default path adds no listener).
  assert.match(factsLifecycle, /a3SkipMountedFacts \? mountedSources\.subscribe\(onStoreChange\) : \(\) => \{\}/,
    'the mounted subscription is a no-op unless the flag is on')
  assert.match(factsLifecycle, /useSyncExternalStore\(\s*subscribeMountedFacts,/,
    'the hook consumes the mounted table through the React store binding')
  // ④ one planner owns the desired set; default path passes undefined (= pre-flag behavior).
  assert.match(factsLifecycle, /planSessionFactsSources\(servers, a3SkipMountedFacts \? mountedFactsTable : undefined\)/,
    'the render-time plan keeps the flag-off path byte-identical (undefined mounted)')
  assert.equal((factsLifecycle.match(/mountedSources\.getSnapshot\(\) : undefined/g) ?? []).length, 2,
    'both lifecycle effects read the same planner input (gateway + mux)')
  assert.equal((factsLifecycle.match(/sessionFactsSpecSignature\(factsSourcePlan\./g) ?? []).length, 2,
    'both specs are derived from the single plan')
  assert.ok(!factsLifecycle.includes("server.id + ':' + server.sourceFingerprint"),
    'the two pre-flag inline spec formulas must not come back')
  // 文档义务：teardown 的 S2 换代风险必须在源码里写清（只许调试 A/B）。
  assert.match(factsLifecycleRaw, /S2/, 'the flag docblock must name the S2 generation-swap risk')
  assert.match(factsLifecycleRaw, /绝不默认启用/, 'the flag docblock must say it is debug-only')
})
