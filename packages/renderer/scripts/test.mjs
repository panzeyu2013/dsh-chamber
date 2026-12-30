/**
 * @dsh-chamber/renderer test manifest - authoritative file list for this package test script.
 * Grouped by subject area (mirrors test/<domain>/). Every listed file runs as its
 * own node child with piped stdio (stdout/stderr are written through so the
 * transcript stays intact, and the zero-test guard below can read the node:test
 * summary); the first failure ends the run.
 * A listed file that does not exist is a failure,
 * never a silent skip.
 * Entries: a path, or { file, nodeArgs } when a loader (--import ...) is needed.
 *
 * 平台腿（与 packages/desktop/scripts/test.mjs 同款）：`test` 跑 GROUPS，
 * `test:win32`（`--win32`）只跑 WIN32_FILES——host-graph 合并 → 必需行探针 →
 * 降级呈现这条「boot-gap 机制」的平台无关判定面。没有这条腿时，
 * Windows 特有的部分安装/加载失败只能靠人工发现。
 *
 * 零测试守卫：列出的文件退出 0 但没有 node:test 汇总行、tests 0
 * 或全部 skip（pass 0 / fail 0）时判失败——静默空清单不得变绿。
 */

// Runner semantics (missing listed file, zero-test verdict, platform legs,
// macOS no-skip discipline, per-file timeout) are the shared engine settings
// below: scripts/lib/test-manifest.mjs. This file owns only the data tables.

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const slotContextArgs = [
  '--experimental-transform-types',
  '--import',
  '../../scripts/dev/test-loaders/test-cordis-src-register.mjs',
  '--import',
  '../../scripts/dev/test-loaders/test-slots-register.mjs',
]

export const GROUPS = {
  // scripts: 包内构建/契约脚本的自测（留在 scripts/ 原地，不属于 test/<domain>/）
  scripts: [
    'scripts/typert-remote-contract.test.mjs',
    'scripts/typert-schema-factories.test.mjs',
    // 可选 profile 适配证据工具（design 09 §4）：参数/服务变换/artifact 读取/结构诊断/CLI 退出码自测。
    'scripts/verify-profile-plugin-adapter.test.mjs',
    'scripts/vendor-patches.test.mjs',
    'scripts/vendor-composer.test.mjs',
    'scripts/vendor-reconnect.test.mjs',
    'scripts/vendor-settings-patches.test.mjs',
    'scripts/markdown-autolink.test.mjs',
    // E1: simple-icons 必须解析到 ESM 入口（回落到 CJS 会把全量图标表带回 chamber 首屏）。
    'scripts/simple-icons-entry.test.mjs',
    // P-02: Windows module-id 规范化/守卫（盘符/UNC/设备路径、比较 key 判重、构建期 fail loud）。
    'scripts/module-id-normalization.test.mjs',
    'scripts/module-id-guard.test.mjs',
    // G02: DSH_CLIENT_VERSION define 的已提交运行时锁文件单源（pnpm-lock.yaml；值随 pin 走，不写版本字面量）。
    'scripts/dsh-client-version.test.mjs',
    // Boot-blocking build define: the bundled cordis loader reads process.platform.
    'scripts/vite-defines.test.mjs',
    'scripts/css-module-names.test.mjs',
    'scripts/gen-boot-manifest.test.mjs',
    // G02 残留：构建产物必须内联版本字面量、不得残留 define 折叠（build 链同款断言的单测）。
    'scripts/assert-client-version-inline.test.mjs',
    // Real-Cordis provide/get join for the public client-plugin base-path contract (design 09 §4).
    {
      file: 'scripts/chamber-base-path-real-context.test.mjs',
      nodeArgs: [
        '--experimental-transform-types',
        '--import',
        '../../scripts/dev/test-loaders/test-shell-register.mjs',
        '--import',
        '../../scripts/dev/test-loaders/test-cordis-src-register.mjs',
      ],
    },
  ],
  // lifecycle: 实例启动生命周期 —— shell 引导与降级自愈、宿主图/必需行探测、首屏基线预热、page 读路
  lifecycle: [
    // 交付卡/review 的文件动作与两个读 store 的 owner 路由 base 前缀：上游事实源码锁（design 09 §3.6）
    'test/lifecycle/vendor-file-route-base-contract.test.ts',
    'test/lifecycle/boot-degradation.test.ts',
    // C4 安全模式：控制面注入的页面级开关（只认布尔 true）与 extra rows 跳过
    'test/lifecycle/safe-mode.test.ts',
    'test/lifecycle/baseline-harvest.test.ts',
    'test/lifecycle/host-graph.test.ts',
    // W4-0: browser-synced plugin Config supply (covered register + extra-row activation),
    // the wire-row config parse/capture, and the mount-path wiring locks.
    'test/lifecycle/synced-config.test.ts',
    // Decision C / M1 retirement: per-instance pluginEvents over the authenticated Remote
    // stream (bridge translation, access gate, mount/teardown, shell wiring locks).
    'test/lifecycle/hmr-events.test.ts',
    // 页面级运行期插件补丁（design 09 §4 base backfill）：URL 断言 / 正反锚点 / probe-policy / degrade 与 refuse 分派 / 壳分派与 fail-closed 锁。
    'test/lifecycle/client-plugin-patches.test.ts',
    'test/lifecycle/forge-review-storage.test.ts',
    'test/lifecycle/html-document-preview.test.ts',
    // 装载半行为测试（loader 契约/超时 outcome/fetch 文本守卫/new Function 注入面）。
    'test/lifecycle/patched-bundle-load.test.ts',
    // N-ctx 包资产解析（design 09 §4）：上游 require.asset 的 document-relative 引用按认领来源补 /api/i/<id>。
    'test/lifecycle/package-assets.test.ts',
    // 可选 profile 插件适配层（design 09 §4）：通用工厂包裹/baseURI 令牌改写/显式锚点/
    // 组合分类/双 ctx 行为 harness；全部 fixture 为合成插件，注册表为空时也必须全绿。
    'test/lifecycle/profile-plugin-adapters.test.ts',
    // 证据有效性层：定时器、按需帧、焦点与可见性记录调度缺口，判定进入有界证据账本。
    'test/lifecycle/page-schedule.test.ts',
    'test/lifecycle/evidence-log.test.ts',
    // 壳窗口可见性事实（design 14 §D1）：无事件默认可见 + 前台相位门单一判定 + Swift 契约锁。
    'test/lifecycle/shell-visibility.test.ts',
    'test/lifecycle/source-recovery.test.ts',
    // 页面级同源 HTTP 预算：有界派发、local 保留槽、未派发到期=非来源事实、fail-open/kill switch。
    'test/lifecycle/http-budget.test.ts',
    // 活实例 ctx 的客户端插件热同步：帧解析 / id 集 diff / 装-卸-rev 诊断 / 撤臂栅栏。
    'test/lifecycle/live-graph.test.ts',
    // 显式用户已读事实（design 06 §4.9）：bridge 通道扇出 + 行键控清臂 + 通知钩子接线锁。
    'test/lifecycle/marked-read-arm.test.ts',
    // 插件刷新收敛策略：结算→重订阅 + 有界 restart 窗口；订阅重放不得触发重载。
    'test/lifecycle/plugin-refresh-convergence.test.ts',
    // 收敛的壳侧接线：reload 单飞/预算/忽略导航复位 + per-boot 栅栏与 dispose。
    'test/lifecycle/plugin-refresh-control.test.ts',
    // 页面级多路复用通道客户端（design 26）：单 socket、订阅帧、item 分发、信用
    // 确认、断线重连后重订阅、关闭语义，以及 I-1 的静态断言与 EventSource 报警器。
    'test/lifecycle/page-channel.test.ts',
    // 页面 link 投影解读（ready/epoch 的唯一 owner，design 27 §3.1/§6.22）。
    'test/lifecycle/link-projection.test.ts',
    // E2 link-down 消费面（C9 ②③）：boot 门/预热门/遮罩文案/连接卡提示的接线锁 + 中英文案。
    'test/lifecycle/link-down-consumption.test.ts',
    // 页面根接管安全网：外部 shell.overlay 置 0 #root 的检测 / 上报 / 释放。
    'test/lifecycle/root-takeover-watch.test.ts',
    'test/lifecycle/required-extra-rows.test.ts',
    // M05-B′: the page's ONE framework supply row (vendored ui-react provides ↔
    // dsh-client-web platform oracle ↔ composite PLATFORM_PROVIDES identity).
    'test/lifecycle/react-provides.test.ts',
    // M04 contract executed against the REAL module system: only an immediately row may
    // provide, a second provider is rejected, and every import answers the ONE identity.
    { file: 'test/lifecycle/react-provides-system.test.mjs', nodeArgs: ['--experimental-transform-types'] },
    // 0.2.3-alpha.4 M06-B: per-source directory-picker routing contract (composition-root
    // Factory + four-hole occupants + covered dedupe + bounded occupancy diagnostic).
    'test/lifecycle/directory-picker-routing.test.ts',
    // M05 contract on the REAL Cordis/SlotRegistry: late hole declaration → occupants,
    // collapse withdraws them, redeclare reruns, and two per-instance roots stay isolated.
    { file: 'test/lifecycle/directory-picker-routing-real-context.test.ts', nodeArgs: slotContextArgs },
    { file: 'test/lifecycle/responsive-real-context.test.mjs', nodeArgs: slotContextArgs },
    // 延迟簇每行的装载期限：悬挂 chunk 是逐行失败报告，不是整簇静默不挂。
    'test/lifecycle/deferred-rows.test.ts',
    // 页面级 chamberForward adapter（design 28）：wire（record/records、snake_case、
    // 7 态）→ launcher（3 态 / 10 码）的唯一翻译层；无桥时不留服务、不写页面全局。
    'test/lifecycle/chamber-forward-adapter.test.ts',
    // 必需行探针的纯记账（单调钟选择 / 每成员 grace / 有界复查窗口）
    'test/lifecycle/required-service-probe.test.ts',
    // per-source 注册表收敛内核（live 外删除 / 保序 / identity-preserving 负例）。
    'test/lifecycle/source-registry.test.ts',
    // 注册表闸门单一权威（generation 语义 + 订阅通知 + 镜像/双权威助手不得复活）。
    'test/lifecycle/roster-gate.test.ts',
    // 注册表投影单一 store（同步快照/identity-preserving/镜像不得复活）。
    'test/lifecycle/remotes-store.test.ts',
    // mounted 来源表单一 store（mark/withdraw/retire/prune + 三处旧副本不得复活）。
    'test/lifecycle/mounted-sources-store.test.ts',
    // The shell *.test.ts split is served from test/support/shell-harness.ts and needs the
    // dsh-client-web fixture loader (see scripts/dev/test-loaders/test-shell-loader.mjs); the --import
    // specifier resolves from the package root (spawn cwd).
    {
      file: 'test/lifecycle/shell.test.ts',
      nodeArgs: ['--import', '../../scripts/dev/test-loaders/test-shell-register.mjs'],
    },
    // D2 壳启动绑定（roster 换代的唯一内存事实）：boot 入口写入、两个 dispose 原语删除、
    // 重挂换代后旧代 settle 仍被 boot 代际栅栏丢弃。
    {
      file: 'test/lifecycle/shell-boot-binding.test.ts',
      nodeArgs: ['--import', '../../scripts/dev/test-loaders/test-shell-register.mjs'],
    },
    // Public client-plugin context contract v1 (design 09 §4): value shape + rejection cases.
    {
      file: 'test/lifecycle/chamber-base-path-contract.test.ts',
      nodeArgs: ['--import', '../../scripts/dev/test-loaders/test-shell-register.mjs'],
    },
    {
      file: 'test/lifecycle/shell-tail-wait-teardown.test.ts',
      nodeArgs: ['--import', '../../scripts/dev/test-loaders/test-shell-register.mjs'],
    },
    {
      file: 'test/lifecycle/session-open-poll.test.ts',
      nodeArgs: ['--import', '../../scripts/dev/test-loaders/test-shell-register.mjs'],
    },
    'test/lifecycle/page-read-path-lockstep.test.ts',
    // 呈现事实的 vendor 源文本锁：shell 的 openSession 路由 + rc.2 retainedBy 计数。
    'test/lifecycle/vendor-presented-fact-contract.test.ts',
    'test/lifecycle/source-readiness.test.ts',
    // Local serviceability: `degraded` still serves (design 02 §3.5) and keeps
    // aggregate polling alive; the remote transport arm stays `ready`-only.
    'test/lifecycle/transport-source.test.ts',
    // The self-heal decision's truth table, expressed against the container
    // (the planner keeps its own copy).
    'test/lifecycle/degraded-retry-decision.test.ts',
    // 图回归政策（退役窗口重载的每实例替代）的真值表 + App 接线锁。
    'test/lifecycle/graph-return.test.ts',
    // facts 行刷新提示的四拒 + 1s floor。
    'test/lifecycle/source-refresh-hint.test.ts',
    // P3 会话面绘制信号（[data-phase] 揭示门）的纯决策契约。
    'test/lifecycle/session-surface.test.ts',
    // A6：InstanceView 1 Hz 采样座位的可执行契约（仅屏上 settled 挂表 / hidden 先于健康读取）。
    'test/lifecycle/instance-view-sampling.test.ts',
    // P2 露屏接线锁已并入 test/wiring/veil-layering-invariants.test.ts（同一 InstanceView 读数）。
  ],
  // aggregate: 多来源聚合状态与通知投影（聚合拉取/重连、通知边、角标计数）
  aggregate: [
    'test/aggregate/aggregate-refresh.test.ts',
    // 单通知投影：两条证据、一个策略、一个账本键空间。
    'test/aggregate/notification-projection.test.ts',
    // 投递账本：run 级归属锚点 + 原生去重（旧 planner 直测的现役等价面）。
    'test/aggregate/notification-outbox.test.ts',
    // 水位原语单一来源（同一完成不重发、坏值不臆造、max/完成水位负例）。
    'test/aggregate/watermark.test.ts',
    // complete 通知账本内核（两轨：水位 + 武装；撤回只清武装轨 / forget / prune）。
    'test/aggregate/complete-ledger.test.ts',
    // I2 回归：#11 goal 未知的直发完成也必须 arm，
    // 否则同一完成的延迟壳边沿会产生第二条 notification。
    'test/aggregate/goal-unknown-arm.test.ts',
    'test/aggregate/badge-count.test.ts',
    // 投影缓存（性能 A1/A2）：按来源复用 + 签名片段/记忆入口。
    'test/aggregate/servers-projection-cache.test.ts',
    // PR2 Git 布局通道（design 08 §3.2-§3.3）：派生 checkout 行/放置/每来源布局签名失效 +
    // 订阅/发布闸接线锁。
    'test/aggregate/servers-checkout-projection.test.ts',
    // E2 链路可用性投影（design 27 §3.1/§3.3，C9）：linkUp/linkState 派生矩阵、缓存键与发布闸。
    'test/aggregate/servers-link-projection.test.ts',
  ],
  // session-state: gateway session-state 事实源 + 通知三表落盘（旧 v4/v2 一次性迁移）+ 完成观测装配
  'session-state': [
    // 粗分类/快照/增量/SSE 帧 + 与 control-plane 协议模块的源文本锁步。
    { file: 'test/session-state/session-facts-source.test.ts', startEarly: true },
    // 无 ctx 来源的判定侧投影（读回退）：不可判/降级/白名单/listComplete 只认 baselines。
    'test/session-state/virtual-runtime-report.test.ts',
    // 通知三表落盘（notifications.v1 键常量/清洗/旧 v4+v2 一次性迁移/有界化/落盘合并器/隐私白名单）。
    'test/session-state/notification-store.test.ts',
    // 通知 durable 表内存上界（design 19 §3.2.4）：helper 语义 + 账本写点/构造期 + load 只裁内存。
    'test/session-state/notification-bounds.test.ts',
    // 回声事件与快照对账（一次发布、未变保留引用、来源退出、归档续期）。
    'test/session-state/echo-store.test.ts',
    // facts 表单一 store（同步快照/幂等静默/唯一退役路径/渲染期镜像不得复活）。
    'test/session-state/facts-store.test.ts',
    // 完成点修正臂单一 store（相等表静默/退役/prune + 纯内存无 seed + 旧 state+ref 对不得复活）。
    'test/session-state/completed-store.test.ts',
    // W2：通知身份分支顺序 + identitySource 归因读数。
    'test/session-state/notification-identity.test.ts',
    // 仪器：徽标回读 + 通知决定账本（含「没有桥」这一次）与单组装点锁。
    'test/session-state/notification-ledger.test.ts',
    // SSH/dsh 远端的无壳观察者（$events + 每边沿一次 session/follow）。
    { file: 'test/session-state/source-mux-facts.test.ts', startEarly: true },
    // 前台相位门：mux 30s 基线在隐藏/遮挡期只留 5 分钟兜底，恢复边沿补偿一轮。
    'test/session-state/mux-phase-gate.test.ts',
    // 发布门机械半边：pending 条目必红、waiver 条目必带记录（按 reason 判定）。
    'test/session-state/vendor-admission.test.ts',
    // 同源热开的 openIntent 合并（C3）：热壳跳过 arm/release，冷/跨源保留。
    'test/session-state/open-session-hot-path.test.ts',
    // 事实权威门（design 19 §3.5）：producer 在位时观察者 degraded 不得投影为来源能力。
    'test/session-state/facts-authority.test.ts',
    // 页面级会话恢复：整页 reload 后的会话流健康座位与恢复入口（我方可靠性轮）。
    'test/session-state/session-open-recovery.test.ts',
    'test/session-state/session-content-stall.test.ts',
    'test/session-state/document-reload-budget.test.ts',
    'test/session-state/renderer-stall-evidence.test.ts',
    'test/session-state/session-delivery-state.test.ts',
    // SSH/dsh 观察者的 goal 三值投影 + activation 事件（P2b，v5 §6）。
    'test/session-state/source-mux-facts-goal.test.ts',
    // 观测组装：壳/facts 权威合并、候选归属、代际门与批次落盘（v5 §3.2–§3.5）。
    'test/session-state/completion-observation.test.ts',
    // 预热命中率（attempt/hit/cancelled 的定义与计数 + 全局仪器）。
    'test/session-state/prewarm-ledger.test.ts',
    // 有界集合内核（容量/FIFO 淘汰/同键替换裁决的负例）。
    'test/session-state/bounded-ledger.test.ts',
    // 生产端：probe 判定 → 侧栏档位（含陈旧不得说成 full + 跨包词汇锁）。
    'test/session-state/session-facts-mode.test.ts',
  ],
  // session-intent: 会话打开/深链意图管线（路由激活、待发队列、App 意图门接线）
  'session-intent': [
    'test/session-intent/pending-open-queue.test.ts',
    'test/session-intent/deep-link-activation.test.ts',
    'test/session-intent/session-todo-menu.test.ts',
  ],
  // wiring: 跨文件源码文本接线契约（App/InstanceView/侧栏桥）
  wiring: [
    // P2 单一权威链接线锁：一个策略所有者、一个执行端、App 无第二 planner。
    'test/wiring/session-authority-wiring.test.ts',
    // 会话投影事实（标签 + 稀疏日程标记）跨代际保留（代际清空窗口 / unary 弱标签）：
    // 规则只有一处定义，推送与 unary 两处提交点都必须经过它。
    'test/wiring/session-label-retention-wiring.test.ts',
    // 遮罩层叠不变量（P0 租客边界 / P1 遮罩期隐藏 / P2 过渡作用域 / P3 揭幕信号）。
    'test/wiring/veil-layering-invariants.test.ts',
    // P4 源注册表接线：指纹只在 roster 刷新处换代，事件只带 epoch，退役即出表。
    'test/wiring/source-registry-wiring.test.ts',
    // 完成点步进的 #185 重入闸：非重入同步、步骤体永不嵌套、按 id 去重、微任务补跑。
    'test/wiring/step-gate.test.ts',
    // facts apply 纯机制（每来源闸 + 最新载荷槽）的行为契约：文本锁挡不住 first-wins /
    // 丢载荷 / 撤回后复活这类变异。
    'test/wiring/facts-apply-pool.test.ts',
    // F6 回归：durable 通知三表 + outbox 剪枝必须门控在权威 roster 水合后
    // （源码锁 + 纯谓词/假存储双证据），并锁完成修正臂的接线形状。
    // 该文件运行时导入 use-bridge-subscriptions.ts，其模块图经 shell.ts
    // 触达 @deepseek-ai/dsh-client-web：只需 web-only 夹具负载器，不能用替换 client-core
    // 的 shell shim（本测试已加载真实 barrel）。
    {
      file: 'test/wiring/unread-prune-roster-gate.test.ts',
      nodeArgs: ['--import', '../../scripts/dev/test-loaders/test-dsh-web-register.mjs'],
    },
    // roster 提交（health+instances 快照对 → partial/complete 计划 → 一次提交）：partial 不得动
    // 已确认显示行/身份/durable pending，完整快照对同 id 换代恰好退役一次。行为测试走真实
    // complete-ledger + notification-outbox + ownership registry；模块图经 roster hook 触达
    // shell.ts（use-bridge-subscriptions），故与上一条同用 web-only 夹具负载器。
    {
      file: 'test/wiring/source-roster-commit.test.ts',
      nodeArgs: ['--import', '../../scripts/dev/test-loaders/test-dsh-web-register.mjs'],
    },
  ],
  // warm: 来源诊断快照、显式释放和输入保护。
  warm: [
    'test/warm/resident-snapshot.test.ts',
    'test/warm/input-activity-wiring.test.ts',
    'test/warm/resident-wiring.test.ts',
  ],
  // view-runtime: 视图运行时 —— 视图过渡队列、切源揭示
  'view-runtime': [
    'test/view-runtime/view-transition.test.ts',
    'test/view-runtime/settings-dropdown.test.mjs',
    'test/view-runtime/connection-logs.test.mjs',
    'test/view-runtime/plugin-dialog.test.mjs',
    'test/view-runtime/frame-coalescer.test.ts',
    'test/view-runtime/transcript-history-schedule.test.ts',
    {
      file: 'test/view-runtime/recovery-timing.test.mjs',
      nodeArgs: ['--import', '../../scripts/dev/test-loaders/test-dsh-web-register.mjs'],
    },
    // 揭示门（选择/绘制分离 + 有界持有窗）：规则本体（稳态/不可挂载/settled/失败/到期/回拨）。
    'test/view-runtime/reveal-gate.test.ts',
    // 无白帧判据（三形态 + 温壳进度面 + INFO/严格档语义）；采集腿见 scripts/perf/switch-frame-probe.mjs。
    'test/view-runtime/switch-frame-verdict.test.ts',
    // 采集仪器：png-ink 解码自测 + 探针注入表达式/CLI 失败响亮（无 CDP 可跑的部分）。
    'test/view-runtime/switch-frame-instruments.test.ts',
    // SemVer precedence 单一实现（build metadata 忽略 / prerelease 方向 / 非法 null）。
    'test/view-runtime/semver.test.ts',
    // 截止时刻原语（纯判定 + App 的健康宽容窗不再用 1 Hz 计数）。
    'test/view-runtime/deadline.test.ts',
    // 视图对单一 store（select/paint 单字段 + 退役回落同拍 + 两条 ref 镜像不得复活）。
    'test/view-runtime/view-store.test.ts',
    'test/view-runtime/warm-conversation.test.ts',
  ],
  // svg-resource: 文档级 SVG 资源 id 归属（N-ctx 失绘不变量，design 05 §4.4）
  'svg-resource': ['test/svg-resource/svg-resource-scope.test.ts'],
  // frame-chrome: frame 文案/主题兜底与视觉锁
  'frame-chrome': [
    // 错误文案助手的敌意值边界。
    'test/frame-chrome/status-error-text.test.ts',
    'test/frame-chrome/theme-fallback.test.ts',
    // 前台相位门 → DOM 投影：遮挡/隐藏期暂停纯 CSS 动画（design 14 §D1）。
    'test/frame-chrome/phase-attribute.test.ts',
    'test/frame-chrome/frame-locale.test.ts',
    'test/frame-chrome/page-language-hook.test.ts',
    // 桌面宿主路径面的范围门控：文档根 data-chamber-painted-source 的写/读与 App 接线。
    'test/frame-chrome/host-path-scope.test.ts',
    {
      file: 'test/frame-chrome/shared-texture.test.ts',
      nodeArgs: [
        '--experimental-transform-types',
        '--import',
        '../../scripts/dev/test-loaders/test-cordis-src-register.mjs',
      ],
    },
  ],
}

/** Windows CI leg（`test:win32` / `--win32`）：boot-gap 机制的平台无关判定面。 */
export const WIN32_FILES = [
  // P-02: module-id 规范化与 guard 的平台无关纯 Node 测试（Windows 腿同跑）。
  'scripts/module-id-normalization.test.mjs',
  'scripts/module-id-guard.test.mjs',
  // 图合并产出额外行（sidebarRight 的唯一 provider 由宿主任职图给出）。
  'test/lifecycle/host-graph.test.ts',
  // 必需行探针：缺服务时判 required-services-missing 而不是静默 pending。
  'test/lifecycle/required-extra-rows.test.ts',
  // 探针的纯记账（单调钟/grace/复查窗口）——Windows 腿同样要跑。
  'test/lifecycle/required-service-probe.test.ts',
  // 降级事实的呈现策略与自愈重挂计划。
  'test/lifecycle/boot-degradation.test.ts',
]

function main() {
  runTestManifest({
    label: 'renderer',
    packageRoot: PACKAGE_ROOT,
    groups: GROUPS,
    platformFiles: { win32: WIN32_FILES },
    // Belt-and-braces: a test that fails before its own stop()/finally must surface
    // as a bounded red instead of pinning a check:tests slot forever.
    timeoutMs: 120_000,
  })
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()
