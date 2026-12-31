/** Registers the chamber sidebar shell (design 05 §2) into the layout-owned slot. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ContextMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { indexSubagentDescendants } from '@dsh-chamber/dsh-chamber-client-core/subagent-lineage'
// Liveness evidence (design 14 §D4): the baseline verification records WHY a probe did
// not answer, and a deadline that expired while the page was not scheduled never books
// a source fact.
import { observePageScheduling, recordEvidence } from '@dsh-chamber/dsh-chamber-client-core'
import { HttpBudgetUnscheduledError } from '@dsh-chamber/dsh-chamber-client-core/http-budget'
// 页面级面板轴（N-ctx）：发布本壳 ctx 的 `sidebar.panellist` 快照、消费「切到目标来源后选中
// 该来源自己的面板」的一次性意图（目标来源未挂载时由 core 侧 pending，挂载后消费，TTL 见 core）。
import {
  PANEL_SELECT_INTENT_TTL_MS,
  consumePanelSelect,
  onPanelSelectRequest,
  publishPanelAxis,
  requestPanelSelect,
  retirePanelAxis,
} from '@dsh-chamber/dsh-chamber-client-core'
import type { SidebarRootInjected, SidebarWorkspaceGitContext } from './contract/slots.ts'
import { SidebarRoot } from './SidebarRoot.tsx'
import { observeSidebarRowMenu, SIDEBAR_ROW_MENU } from './sidebar-row-menu.ts'
import { bindWorkspaceArchive } from './workspace-archive.ts'
import { SidebarLeadingControls } from './SidebarLeadingControls.tsx'
import { currentAfterRetentionUpdate, resolveInstanceListFace, subscribeSessionProjection } from './instance-list-face.ts'
import {
  getOpenIntent,
  beginSessionNavigation,
} from '@dsh-chamber/dsh-chamber-client-core/open-intent'
import { startEarlyOpenArm } from './early-open.ts'
import { registerLocalePacks } from '@dsh-chamber/dsh-chamber-client-core/locale-packs'
import { en, zh, type SidebarKey } from './locales.ts'
import { chamberBridge, isValidProducerSourceFingerprint } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  advanceRunIdentities,
  applyGoalActivation,
  instanceSnapshotSignature,
  projectInstanceSnapshot,
  projectRuntimeFacts,
  retainGoalFacts,
  type RunIdentityObservation,
} from '@dsh-chamber/dsh-chamber-client-core/derive'
import {
  resolveSessionRunning,
  type GoalFact,
  type SessionRunningStatus,
} from '@dsh-chamber/dsh-chamber-client-core/session-row-state'
import { createGoalActivationTracker } from './goal-activation.ts'
import { createPanelSelectPending } from './panel-select-pending.ts'
import { createPanelSource, visiblePanelEntries, type SlotsReader } from './panel-source.ts'
import { createPanelPins } from './panel-pins.ts'
import { PanelIcon, PanelTrailing } from './PanelIcon.tsx'
import { createShortcutBridge, readShortcutFace, type ShortcutSlots } from './shortcut-bridge.ts'
import { publishShortcutRequest } from '@dsh-chamber/dsh-chamber-client-core/shortcut-requests'
import { createPurgeTracker } from '@dsh-chamber/dsh-chamber-client-core/purged-tracker'
import {
  createPurgedSessionStore, legacySessionRecheckDelay, legacyStaleSessionCandidates,
  legacyStaleSessionProtectedIds,
} from './purged-session-store.ts'
import { publishSessionCreationInstrument } from '@dsh-chamber/dsh-chamber-client-core/session-create-ledger'
import { createCorrectionMarks } from '@dsh-chamber/dsh-chamber-client-core/session-correction-marks'
import { detectStatusWriteFace } from './status-write-face.ts'
import { onSessionRestored } from '@dsh-chamber/dsh-chamber-client-core/session-restore'
import {
  SessionAuthorityReconciler,
  writeBackTargets,
  type AuthorityOfficialRead,
} from '@dsh-chamber/dsh-chamber-client-core/session-fact-reconcile'
import { appendAuthorityLog, authorityLogStorage } from '@dsh-chamber/dsh-chamber-client-core/authority-log-store'
// 单一权威链：reducer 的输入类型；reducer 本体与策略都在纯包。
import {
  classifyObservation, isAdmissible, type AuthorityOfficialRow, type AuthorityRead,
} from '@dsh-chamber/dsh-stream-state'
import { fetchInstanceSnapshot, getInstanceClient, NotForwardedError } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { publishReadingSeat } from './reading-seat.ts'
import type { SessionStatusFace } from './session-status-face.ts'
import {
  classifySettingsSeatOccupant, settingsSeatTakeoverMessage,
} from '@dsh-chamber/dsh-chamber-client-core/settings-shell'

export type {
  SidebarBrandMarkOwnerProps, SidebarBrandNameOwnerProps, SidebarFooterActionOwnerProps,
  SidebarPanelIconOwnerProps, SidebarPanelMetadata,
  SidebarPanelActionEntry, SidebarPanelActionsOwnerProps, SidebarPanelTrailingOwnerProps,
  SidebarRootComponentProps, SidebarRootInjected,
  SidebarSessionActionOwnerProps, SidebarSettingsOwnerProps, SidebarWorkspaceGitContext, SidebarWorkspaceGitOwnerProps,
} from './contract/slots.ts'
export type { SidebarKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    sidebar: SidebarKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'sidebar'

/**
 * Producer-lifetime identity nonce (I1). Module scope survives a ctx remount, so a
 * new lifetime never re-mints a previous lifetime's run ids; the ms clock makes a
 * page reload's first lifetime distinct as well. Multiplying by 1000 leaves room
 * for the per-page-load registration counter without ever re-using a value
 * (a reload cannot happen inside the same millisecond as the previous module load).
 */
const PRODUCER_GENERATION_BASE = Date.now() * 1_000
let producerGenerationCounter = 0

/**
 * Floor between two `status-divergence` writes for ONE source generation (see
 * `recordRunningDivergence`). The authority log is a bounded ring SHARED with the
 * authority ladder's own acts (32 entries per source, authority-log-store.ts), so an
 * A/B-flapping status/list disagreement must not evict probe/correct evidence: at
 * most one entry per floor, later changes fold into the next entry's suppression
 * count. Same discipline (and shape) as the renderer's SOURCE_REFRESH_HINT_FLOOR_MS.
 */
const RUNNING_DIVERGENCE_FLOOR_MS = 30_000

/**
 * Services required by the sidebar plugin.
 *
 * alpha.1: the status projection moved out of `ui-session` into the separate
 * `dsh-client-ui-session-status` service, registered under the associated name
 * `uiSession:sessionStatus`. Cordis resolves an associated member only when that exact
 * name is injected (otherwise the get throws "cannot get property … without
 * inject"), so the associated entry is declared next to its parent; this shell reads
 * nothing else from that package (`session-status-face.ts`).
 */
export const inject = [
  'slots', 'layout', 'sessions', 'workspaces', 'uiSession', 'uiSession:sessionStatus',
  'uiWorkspace', 'locale', 'shortcuts', 'contextMenus',
]

/**
 * Registers the sidebar shell and its service callbacks. `sidebar.workspaces` stays
 * declared as in the official shell: an undeclared hole makes `slots.inject` skip its
 * callback silently, so revoking the declaration would drop the official registrant
 * (and any third-party injection) instead of failing loudly. The chamber shell renders
 * its own multi-source list in that region instead — declared, never rendered (I-4).
 */
export function apply(ctx: ClientContext): void {
  bindWorkspaceArchive(ctx)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-chamber: sidebar dictionaries')
  ctx.effect(
    () => registerLocalePacks(ctx.locale, NS, {
      ja: () => import('./locales/ja.ts').then(m => m.ja),
      es: () => import('./locales/es.ts').then(m => m.es),
      fr: () => import('./locales/fr.ts').then(m => m.fr),
      de: () => import('./locales/de.ts').then(m => m.de),
      ru: () => import('./locales/ru.ts').then(m => m.ru),
      pt: () => import('./locales/pt.ts').then(m => m.pt),
    }),
    'dsh-chamber: localized sidebar dictionaries',
  )
  const contextMenus = ctx.get('contextMenus') as ContextMenus
  const rowMenuActive = () => contextMenus.active.getSnapshot()?.kind === SIDEBAR_ROW_MENU
  const toggleRowMenu: SidebarRootInjected['toggleRowMenu'] = (target, point, opener) => {
    if (!contextMenus.registeredKinds.getSnapshot().includes(SIDEBAR_ROW_MENU)) return
    if (contextMenus.opener.getSnapshot() === opener) contextMenus.close()
    else contextMenus.open(target, point, { opener })
  }
  ctx.effect(() => contextMenus.register({
    target: SIDEBAR_ROW_MENU,
    id: SIDEBAR_ROW_MENU,
    order: 100,
    observe: target => [...observeSidebarRowMenu(target), ctx.locale],
    resolve: ({ actions }) => actions(),
  }), 'dsh-chamber: sidebar row context menu')

  // 会话创建归因的只读仪表：挂到页面全局一次（幂等）；无 IPC 即可按标签读取 blank 计数。
  ctx.effect(() => { publishSessionCreationInstrument() }, 'dsh-chamber: session-creation instrument')

  // 导航都在 ui-workspace 的跨 Controller 视图所有者服务上（官方侧边栏形态）。
  // rc.2：presentation 归视图所有者——`openSession` 用 `mainView` retain 目标并释放被替换
  // 的 reference（另写持久选择）；chamber 自己不再持有第二个 mainView reference。
  const workspaceNavigation = ctx.get('uiWorkspace') as unknown as {
    startSession(workspaceId?: Parameters<SidebarRootInjected['startSession']>[0]): void
    openSession(target: string): void
  }
  // 面板轴：把本实例 ctx 的 `sidebar.panellist` 注册镜像成可序列化快照，
  // 宽态由 owning source 的 server 头动作簇渲染（PanelHeaderEntry）、rail 态由壳的
  // 全局面板轴渲染；点击转发到 `ctx.layout.selectPanel`（两种受支持布局都声明了它）。
  const panels = createPanelSource()
  const syncPanels = (): void => { panels.sync(ctx.slots as unknown as SlotsReader) }
  ctx.effect(() => ctx.slots.subscribe('sidebar.panellist', syncPanels), 'dsh-chamber: sidebar panel entries')
  // A pack arriving after a language switch publishes a new locale revision.
  ctx.effect(() => ctx.locale.subscribe(syncPanels), 'dsh-chamber: sidebar panel labels')
  const pins = createPanelPins()
  const entryActions = {
    getSnapshot: () => ctx.slots.entriesOfSlot('sidebar.panellist.actions').length > 0,
    subscribe: (listener: () => void) => ctx.slots.subscribe('sidebar.panellist.actions', listener),
  }

  const shortcutBridge = createShortcutBridge({
    readFace: () => readShortcutFace(ctx.slots as unknown as ShortcutSlots),
    subscribeSlots: attach => ctx.slots.subscribe('sidebar.workspaces', attach),
    publish: publishShortcutRequest,
    warn: (message) => { console.warn(`${message} (${String((ctx as any).chamberInstanceId)})`) },
  })

  const injectProps = (): SidebarRootInjected => ({
    // New Session 走本 ctx 的 Workspace UI 共享动作（当前会话工作区 → 最近工作区），始终作用于当前来源。
    startSession: (workspaceId) => { workspaceNavigation.startSession(workspaceId) },
    beginSessionNavigation: () => AbortSignal.any([beginSessionNavigation(), ctx.layout.beginNavigation()]),
    toggleSidebar: () => { ctx.layout.toggleSidebar() },
    // 直调：没有 `selectPanel` 的布局属配置错误（本壳只与声明了该方法的布局同载），
    // 必须响亮失败而不是静默丢点击。
    selectPanel: (id) => { ctx.layout.selectPanel(id) },
    setPinned: pins.setPinned,
    closeRowMenu: () => {
      if (rowMenuActive()) contextMenus.close()
    },
    toggleRowMenu,
    hooks: {
      panels: panels.source,
      entryPins: pins.unpinned,
      entryActions,
      rowMenuOpener: {
        getSnapshot: () => rowMenuActive() ? contextMenus.opener.getSnapshot() : null,
        subscribe: listener => contextMenus.opener.subscribe(listener),
      },
      // Page shortcut catalog: the layout fork registers `sidebar.left.toggle`,
      // ui-workspace registers `session.new`; the seat shows each effective binding.
      shortcuts: (ctx as ClientContext & {
        shortcuts: { catalog: SidebarRootInjected['hooks']['shortcuts'] }
      }).shortcuts.catalog,
    },
    // renderer 壳在任何插件物化前装好的不可变 per-entry 事实。
    chamberInstanceId: (ctx as any).chamberInstanceId as string | undefined,
    chamberSourceFingerprint: (ctx as any).chamberSourceFingerprint as string | undefined,
    workspaceT: ctx.locale.bind('workspace'),
    // P1-4: bridge readiness gates each keycap; the bridge itself republishes any
    // instance's official command-store edge onto the page request bus.
    shortcutBridge: shortcutBridge.ready,
  })
  // `'sidebar'` 由 layout 的 'root' 条目声明，其 apply 顺序相对本插件不确定：直接
  // `ctx.slots.register` 会在声明尚未注册时抛错，侧边栏壳就此缺失。因此等待声明
  // （`ctx.slots.inject(key, () => ctx.slots.register(…))`），父声明撤销时移除贡献、
  // 重新声明（HMR）后重跑；等待由 effect 持有。
  // 子声明表由 chamber 自持而非 import 上游 client 入口：(1) 官方 bundle 从不进入 chamber
  // boot，本包自建入口，上游的 apply/子表无法在此执行，仅为数据 import 会把整个客户端插件
  // 拉进本 bundle；(2) 上游 `LocaleNamespaceMap` 用它自己的 locales 声明 `sidebar: SidebarKey`，
  // 本包用自身 key 并集声明同一 map 项，两个并集按设计不同（chamber 多来源文案上游没有），
  // 同程序内二次声明即类型冲突。分歧恰是 chamber 列表自己的洞（`sidebar.workspace.git`）。
  ctx.effect(
    () => ctx.slots.inject('sidebar', function* () {
      yield ctx.slots.registerFactory({
        name: 'sidebar.panel.icon', scope: 'root', inline: true,
        children: { 'sidebar.panellist': { kind: 'list', scope: 'root' } },
      }, PanelIcon)
      yield ctx.slots.registerFactory({
        name: 'sidebar.panel.trailing', scope: 'root', inline: true,
        children: { 'sidebar.panellist.trailing': { kind: 'list', scope: 'root', inline: true } },
      }, PanelTrailing)
      yield ctx.slots.register({
      name: 'sidebar',
      locale: NS,
      children: {
        'sidebar.brand.mark': { kind: 'single', scope: 'root' },
        'sidebar.brand.name': { kind: 'single', scope: 'root' },
        'sidebar.panellist.actions': { kind: 'list', scope: 'root' },
        'sidebar.workspaces': { kind: 'single', scope: 'root' },
        // 每工作区 Git 洞：slot 级 inject 工厂与 git 无关（只闭包 sidebar 持有的
        // occurrence context）；chamber Git 插件消费绑定的 `useWorkspaceGitContext`。
        'sidebar.workspace.git': {
          kind: 'single',
          scope: 'root',
          inject: {
            hooks: {
              // 声明侧与壳侧同一 occurrence identity（含派生 checkout 行的 display 身份）：
              // 工厂只把 sidebar 传进来的 context 原样闭包，自身与 Git 无关。
              workspaceGitContext: (
                _standard: object,
                context: SidebarWorkspaceGitContext,
              ) => () => context,
            },
          },
        },
        // 补丁 13 把会话行座席从官方 Rows 转交给本壳。
        'sidebar.session.row.leading': { kind: 'list', scope: 'root' },
        'sidebar.session.row.trailing': { kind: 'list', scope: 'root', inline: true },
        'sidebar.session.row.hover': { kind: 'list', scope: 'root' },
        'sidebar.settings': { kind: 'single', scope: 'root' },
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        // 会话导入已移入设置，保留上游的通用新建会话行扩展点。
        // 未注册扩展时原样渲染 children，第三方扩展仍可通过 slots.inject 挂载。
        'sidebar.session.action': { kind: 'hoc', scope: 'root' },
      },
      inject: injectProps,
      }, SidebarRoot)
    }),
    'dsh-chamber: sidebar slot registration',
  )
  // 顺序：在注册存在后发布（可能已填充的）面板列表，首帧即可见。
  syncPanels()
  // The bridge waits for ui-workspace's `sidebar.workspaces` registration; the slot
  // is declared by the register effect above, and `slots.subscribe` may run before it.
  ctx.effect(() => {
    const stop = shortcutBridge.start()
    return () => { stop() }
  }, 'dsh-chamber: shortcut bridge')

  // 页面级面板轴发布（N-ctx）：本壳 ctx 的注册快照按 chamberInstanceId 发布到页面单例，
  // 任意挂载壳的侧栏都能在「非活动来源」的 server 头渲染该来源自己的入口。空数组是合法
  // 事实（已挂载但无面板注册），与 panel-source 的快照语义一致；壳卸载时退役该来源轴。
  ctx.effect(() => {
    const instanceId = (ctx as any).chamberInstanceId as string | undefined
    if (instanceId === undefined) return () => {}
    const publish = (): void => {
      publishPanelAxis(instanceId, visiblePanelEntries(panels.source.getSnapshot(), pins.unpinned.getSnapshot(),
                                                       entryActions.getSnapshot()))
    }
    // 首次发布填补「订阅生效前」的窗口（syncPanels() 已在上面跑过一次）。
    publish()
    const off = panels.source.subscribe(publish)
    const offPins = pins.unpinned.subscribe(publish)
    const offActions = entryActions.subscribe(publish)
    return () => {
      off()
      offPins()
      offActions()
      retirePanelAxis(instanceId)
    }
  }, 'dsh-chamber: page panel-axis publication')

  // 页面级面板选中意图消费（N-ctx）：另一来源 server 头的点击 = 激活该来源 + 一次性
  // `selectPanel` 意图，由目标来源自己的壳执行（本壳绝不替别的 ctx 选面板）。意图可能先于
  // 目标壳挂载到达（core 侧 pending，TTL 15s），故挂载时先消费一次；监听器只认本来源。
  // 只对**已注册**面板调用 selectPanel：上游对未注册 id 会 throw。
  //
  // **boot 竞态（first-screen vs extra row）**：本侧栏是 first-screen 同步注册，而
  // ui-schedule 等 panellist 注册者是宿主图的 extra row，在 collectExtraRows 之后才 apply。
  // 因此目标壳 boot 时本 effect 先跑、`panels.source` 仍为空——此时绝不能把刚消费到的意图
  // 当成「未注册」丢弃。挂起/解析/TTL 的窗口状态机在纯叶子 panel-select-pending.ts
  // （行为测见 test/plugin-kernel/panel-select-pending.test.ts）；本 effect 只接线：
  // 意图先落到本地挂起，并订阅面板轴——注册到达时由那次变化唤醒重试；只有超过 core 的 TTL
  // 才丢弃（不挂计时器，轴变化时判定——面板轴没有变化就没有可执行的对象）。
  ctx.effect(() => {
    const instanceId = (ctx as any).chamberInstanceId as string | undefined
    if (instanceId === undefined) return () => {}
    const selectIfRegistered = (panelId: string): void => {
      try {
        ctx.layout.selectPanel(panelId as Parameters<typeof ctx.layout.selectPanel>[0])
      } catch (error) {
        console.error('[dsh-chamber] panel select failed:', error)
      }
    }
    const intent = createPanelSelectPending({
      ttlMs: PANEL_SELECT_INTENT_TTL_MS,
      now: () => performance.now(),
      isRegistered: (panelId) => panels.source.getSnapshot().some(panel => panel.id === panelId),
      selectPanel: selectIfRegistered,
    })
    /**
     * 武装一条意图并立即尝试一次（面板已注册的常规路径当场命中）。`at` 是**原始点击时刻**：
     * 挂载时从 core pending 继承（consume 把原 at 一并交出），监听器收到的新点击才用当前时刻——
     * 这样跨壳换代不会把 TTL 上限续期（早先的挂起若已超时，tryResolve 直接丢弃）。
     */
    const pending = consumePanelSelect(instanceId)
    if (pending !== undefined) intent.arm(pending.panelId, pending.at)
    // 面板注册/改 label 是 boot 竞态的唯一解药：先订阅，挂起意图等这次变化。
    const offPanels = panels.source.subscribe(intent.tryResolve)
    const offSelect = onPanelSelectRequest((request) => {
      if (request.sourceId !== instanceId) return
      // 本监听器已接收该意图：清掉 core 的 pending（改由本地挂起，boot 竞态下等待注册），
      // 避免目标壳下次挂载时重复执行。监听器路径是**本次新点击**：用当前时刻重新计时。
      consumePanelSelect(instanceId)
      intent.arm(request.panelId)
    })
    return () => {
      // 先摘监听：re-arm 若还活着本壳监听器，会被自己同步消费并再次落入本地挂起。
      offPanels()
      offSelect()
      // 本壳收下但未解决的挂起意图交还 core：壳在异步释放/换代窗口里不能把用户点击一起带走，
      // 目标来源下一次 apply 的 consumePanelSelect 会取走（每来源一条）。回灌**保留原 TTL**
      // （以 armedAt 作为 requestPanelSelect 的注入时钟，不重置为新的 15s）；已超时的意图直接
      // 丢弃——TTL 外绝不落到之后的手工激活上。
      const held = intent.pending()
      if (held !== undefined) {
        const remaining = PANEL_SELECT_INTENT_TTL_MS - (performance.now() - held.at)
        if (remaining > 0) requestPanelSelect({ sourceId: instanceId, panelId: held.panelId }, held.at)
        intent.clear()
      }
    }
  }, 'dsh-chamber: page panel-select intent')

  // macOS 折叠（darwin + layout collapsed）下框架整列隐藏（宽 0 + `overflow:hidden`），
  // rail 的展开开关与 New Session 一起被裁掉，鼠标失去重开控件；rc.2 AppFrame 仅在该状态
  // 挂载 `shell.leading` 窗口 chrome 座（vendor AppFrame.tsx `darwin && sidebarCollapsed`）。
  // 官方 ui-sidebar 以同一 inject 面占座（HeaderLeadingControls），本 fork 走同形注册：
  // 等 `shell.leading` 声明（layout 的 root 注册提供），复用侧栏的 injectProps 与 `sidebar`
  // 命名空间，不写 id/order/priority（单席默认值，与官方一致）。
  ctx.effect(
    () => ctx.slots.inject('shell.leading', () => ctx.slots.register({
      name: 'shell.leading',
      locale: NS,
      inject: injectProps,
    }, SidebarLeadingControls)),
    'dsh-chamber: leading seat controls',
  )

  // chamber settings 壳以 RESERVED shadow 优先级占据 `sidebar.settings`；slot 规则渲染
  // 最低优先级胜者，低于该区间的注册者会静默替换整个设置面（它是连接/通用页与所有
  // per-source 插件设置段的唯一渲染者）。这里只检测（console.error）：sidebar 无法安全
  // 重钉 slot，抢占不得无声通过。官方 SettingsRoot 在优先级 0 的窗口不算抢占——
  // classifySettingsSeatOccupant 只上报低于保留区间的注册者。
  ctx.effect(() => {
    const check = (): void => {
      const winner = (ctx.slots as unknown as SlotsReader).entriesOfSlot('sidebar.settings')[0]
      if (classifySettingsSeatOccupant(winner) !== 'taken-over') return
      console.error(settingsSeatTakeoverMessage(winner?.options.id ?? 'unknown'))
    }
    check()
    return ctx.slots.subscribe('sidebar.settings', check)
  }, 'dsh-chamber: settings shell seat watchdog')

  // chamber patch (06 §4.3/§4.5): runtime-facts 通道的生产端。每次 boot 是独立 ctx 与
  // sessions store，本插件在每个 ctx 挂载、只上报本实例的事实（当前会话、pending 交互、
  // 完成、每会话 live `running`、按父 RUNNING 子代理数）；App 合并进多来源投影
  // （server.runtime）并自行派生完成未读点（它持有活动视图与全部开放请求），侧边栏从投影
  // 渲染。组件不订阅 store：首次 report 前的 boot 帧不渲染高亮。zustand subscribe 不在挂载时
  // 触发，故立即上报一次快照。生产端只保留一份自有状态：purged 行抑制集 + 校验式收敛链
  // （purge 后官方 summaries 不刷新，故过滤掉已离开归档集合的行，运行时事实通道同样只过滤
  // tombstoned id）；其余字段是源 store 的纯投影。
  // 按官方状态优先级解析运行位。嵌套委派也计入祖先的运行数（design 06 §4.5）。
  ctx.effect(() => {
    const chamberInstanceId = (ctx as any).chamberInstanceId as string | undefined
    const chamberSourceFingerprint = (ctx as any).chamberSourceFingerprint as string | undefined
    if (typeof chamberInstanceId !== 'string'
      || !isValidProducerSourceFingerprint(chamberInstanceId, chamberSourceFingerprint)) return () => {}
    // 两个列表面都走与下方 `refresh()` seam 相同的守卫路径：ctx 带服务却没有 observable
    // （或代理取成员抛错）时必须 WARN 并跳过整个生产者注册——绝不注册永远无法上报、
    // 或在首次快照读就崩溃的生产者。
    const sessionsList = resolveInstanceListFace<SessionListState>(
      chamberInstanceId, 'sessions', () => ctx.sessions)
    const workspacesList = resolveInstanceListFace<WorkspaceSnapshot>(
      chamberInstanceId, 'workspaces', () => ctx.workspaces)
    if (sessionsList === undefined || workspacesList === undefined) return () => {}
    // 代际事实由 shell 的 configureContext 注入：producer 注册表按注册顺序授权，挂死后恢复的老 boot 会夺走生产权。
    const bootGeneration = (ctx as any).chamberBootGeneration as number | undefined
    const runtimeProducer = chamberBridge.registerInstanceRuntimeProducer(
      chamberInstanceId, chamberSourceFingerprint, bootGeneration)
    const snapshotProducer = chamberBridge.registerInstanceSnapshotProducer(
      chamberInstanceId, chamberSourceFingerprint, bootGeneration)
    // design 24 §12（归档清理收敛）：purge 对官方运行时不可见（宿主 session 事件是 no-op），被删
    // 会话的行滞留官方 summaries，并在 id 移出归档集后继续浮现，打开即 session/not-found。
    // `refresh()` 让 summaries 与服务端语料对账并丢弃已删行；App 侧收敛机是一次性跃迁检测器
    // （重新变脏的 push、提交态失去溯源的收缩都对它不可见），故生产端自担修复：
    //   - F1 抑制：权威收缩给被移除 id 立墓碑（宿主 `clearIds` 只含内容删除成功的树与无记录孤儿，
    //     故「离开归档集」⇔「内容已消失」）并滤出每个发出的快照，直到原始 summaries 不再列出它们；
    //   - F2 校验式收敛：同一次收缩（及每个桥请求）跑官方 refresh 后有界重试校验 id 确已离开
    //     summaries，并覆盖 refreshList 的单飞陈旧响应与瞬时错误；`refresh()` 是服务对象原型方法，
    //     必须以方法调用（分离引用会抛错并让收敛 seam 静默失效）。
    /** One official session-list refresh. */
    const officialSessionRefresh = (): Promise<unknown> | undefined => {
      const service = ctx.sessions as unknown as { refresh?: () => Promise<unknown> }
      if (typeof service.refresh !== 'function') {
        console.warn(`[chamber] session list refresh requested for ${chamberInstanceId} but the official ` +
          'session client exposes no refresh() method — ghost-row convergence is unavailable')
        return undefined
      }
      try {
        return Promise.resolve(service.refresh())
      } catch (error) {
        // 同步抛错是**可重试**的瞬时失败（代理/客户端状态窗口），与「方法不存在」
        // 的永久失败必须区分：返回 rejected promise 让对账链走有界重试，而不是
        // 被当成「seam 缺失」直接结算失败。
        console.warn(`[chamber] session list refresh for ${chamberInstanceId} threw synchronously:`,
          error instanceof Error ? error.message : String(error))
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    }

    /** Ids still listed by the OFFICIAL summaries (the convergence probe). */
    const listedSummaryIds = (): Set<string> => {
      const byId = (sessionsList.getSnapshot() as { byId?: Record<string, unknown> }).byId ?? {}
      return new Set(Object.keys(byId))
    }

    /** 官方 store 的 byId 投影（本轮判定与写回共用的唯一事实读）。 */
    const readStoreRunning = (): Record<string, { running?: boolean; origin?: string }> =>
      (sessionsList.getSnapshot() as {
        byId?: Record<string, { running?: boolean; origin?: string }>
      }).byId ?? {}

    /**
     * 权威读（单一权威链，design 14 §D4）：控制面 HTTP 代理上的一次独立 unary
     * `session.list` —— 与被守卫的 WS 事实通道是**两条载体**，因此一次 502/代理重启
     * 不会误伤事实判定。宿主目前不返回完整性标记，因此 proof = none：缺席不再作证据
     * （I5），显式 `running=false` 行仍是否定证据；等宿主给出 asOfSeq/游标后在此返回
     * 对应 proof，「缺席作证」再由 reducer 的 N=2 把关。
     */
    const readAuthorityRunning = async (signal?: AbortSignal, onDispatched?: (queuedMs: number) => void): Promise<AuthorityRead> => {
      // The reconciler classifies typed deadline, cancellation and transport errors.
      const snapshot = await fetchInstanceSnapshot(
        getInstanceClient(chamberInstanceId), signal, onDispatched === undefined ? undefined : { onDispatched })
      const rows: Record<string, boolean> = {}
      for (const row of snapshot.sessions) rows[row.sessionId] = row.running
      return { ok: true, proof: { kind: 'none' }, rows }
    }

    /** 官方 store 的投影（reducer 每轮 tick 的输入；子代理行由 reducer 忽略）。 */
    const readOfficialProjection = (): AuthorityOfficialRead => {
      const byId = readStoreRunning()
      const rows: Record<string, AuthorityOfficialRow> = {}
      for (const [sessionId, row] of Object.entries(byId)) {
        rows[sessionId] = {
          running: row?.running === true,
          ...(row?.origin === 'subagent' ? { subagent: true } : {}),
        }
      }
      const snapshot = sessionsList.getSnapshot() as { phase?: string }
      return { rows, listComplete: snapshot.phase === 'ready' }
    }

    /**
     * tier-3 写回：把独立权威读的正面证伪写进官方 store 的写面——一次调用同时改侧栏摘要、物化
     * Session 的 `running` 与子代理 activity，完成蓝点/通知边沿照常武装。写面由
     * `detectStatusWriteFace` 探测（I-10）：契约面（上游落地后）优先，缺失时用上游公开但非契约的
     * `ClientSessions.handleSessionStatus` 并 WARN-once，两者都没有 ⇒ 只读阶梯（不写回）。纪律：
     * 只写 false、从不写 true，且只写权威已证伪而 store 仍 claiming running 的 id（幂等、最小写面）；
     * 写后自校验（等一个宏任务再读，迟一拍重试一次）失败即记 stuck 证据、允许升级；host 永远赢，
     * 无 TTL、无 latch。
     */
    const correctAuthorityRunning = async (sessionIds: readonly string[]): Promise<boolean> => {
      const targets = writeBackTargets(new Set(sessionIds), readStoreRunning())
      if (targets.length === 0) return true
      const face = detectStatusWriteFace(ctx.sessions)
      if (face.write === undefined) {
        if (!warnedMissingStatusWriteFace) {
          warnedMissingStatusWriteFace = true
          console.warn(`[chamber] official session client exposes no authoritative status write face (${chamberInstanceId}) — `
            + 'tier-3 running-bit write-back is unavailable; falling back to the reconnect/reload ladder')
        }
        return false
      }
      if (face.nonContract && !warnedNonContractStatusWriteFace) {
        warnedNonContractStatusWriteFace = true
        console.warn(`[chamber] authoritative write-back uses the upstream-public but non-contract ${face.member}() (${chamberInstanceId}) — `
          + 'the vendor-session-fact-contract lockstep pins that member; a pin upgrade must keep it green or land the contract face')
      }
      // I3：provenance 必须在写之前落下——写回会触发本生产者的 store 订阅 → sync()，
      // 若等自校验通过再记，那一拍的报告已把修正的 true→false 当成宿主完成边沿发出去。
      // 只写 false；写不出去的 id 在 catch 里撤回（其行仍是 running，标记无意义）。
      correctionMarks.arm(targets, Date.now())
      let written = 0
      try {
        for (const id of targets) {
          face.write(id, false)
          written += 1
        }
      } catch (error) {
        correctionMarks.retract(targets.slice(written))
        console.warn(`[chamber] authoritative write-back threw for ${chamberInstanceId}:`,
          error instanceof Error ? error.message : String(error))
        return false
      }
      // 等一个宏任务覆盖官方 manager 的微任务投影；再迟一拍重试一次，避免误升级。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await new Promise(resolve => { setTimeout(resolve, 0) })
        const after = readStoreRunning()
        if (targets.every(id => after[id]?.running !== true)) return true
      }
      // 自校验失败 ⇒ store 位没被这次写回改成 false；其 false 边沿不可能由本写回产生，撤回标记
      // （留着会被之后一次真实完成消费，反把真完成通知压掉）。行仍在 running 的 id 继续走升级阶梯。
      const after = readStoreRunning()
      correctionMarks.retract(targets.filter(id => after[id]?.running === true))
      return false
    }

    /**
     * 独立权威行源：chamber 自己经实例代理的 unary `session.list`——每次调用重新扫盘，不受
     * 官方单飞与客户端缓存影响。仅在官方 refresh 链有界重试后仍不收敛时使用：仍列出的 id 是
     * 未被 purge 的活会话（释放抑制），省略的 id 无内容（保持抑制）。失败 ⇒ 保持抑制。
     */
    const authoritativeListedIds = async (): Promise<ReadonlySet<string> | undefined> => {
      const startedAt = Date.now()
      let pageSchedule: ReturnType<typeof observePageScheduling> | undefined
      try {
        const snapshot = await fetchInstanceSnapshot(getInstanceClient(chamberInstanceId), undefined, {
          onDispatched: () => { pageSchedule = observePageScheduling() },
        })
        return new Set(snapshot.sessions.map(row => row.sessionId))
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        // Provenance first: is this the source failing, or the page being throttled?
        const refused = error instanceof HttpBudgetUnscheduledError || error instanceof NotForwardedError
        const verdict = classifyObservation({
          outcome: 'error',
          errorName: refused ? 'TimeoutError' : (error instanceof Error ? error.name : undefined),
          errorMessage: reason,
          ...(refused ? { dispatched: false } : {}),
          schedulingGap: pageSchedule?.hadGap(),
        })
        recordEvidence('baseline-verification', verdict, {
          instance: chamberInstanceId,
          windowMs: Date.now() - startedAt,
          reason,
        }, isAdmissible(verdict))
        console.warn(`[chamber] authoritative session-list probe failed for ${chamberInstanceId}:`,
          error instanceof Error ? error.message : String(error))
        return undefined
      } finally {
        pageSchedule?.dispose()
      }
    }

    /**
     * per-source purged 行抑制 + 校验式收敛（状态机在 shared/purged-tracker.ts）：观察权威
     * 归档集，给收缩移除的 id 立墓碑，滤出快照与运行时事实，并跑有界的官方 refresh 链。触发源
     * 含桥通道（App 收敛机/归档管理器）与生产端自己观察到的收缩——广播无人收到的请求仍被本地覆盖。
     */
    const durablePurgeState = createPurgedSessionStore(chamberInstanceId, chamberSourceFingerprint)
    const purgedRows = createPurgeTracker({
      refresh: officialSessionRefresh,
      listedSummaryIds,
      probe: authoritativeListedIds,
      restore: durablePurgeState.load,
      persist: durablePurgeState.save,
      // 探针确认的释放必须重发两条通道：sync() 重报运行时事实（被抑制 id 的
      // running/pending/completed/current 事实已被丢弃）并排队快照。
      onRelease: () => { sync() },
      warn: (message) => { console.warn(`[chamber] ${message} (${chamberInstanceId})`) },
    })
    // I-1 恢复与 F1 墓碑的交叉口：官方 unarchive 让归档集收缩，但内容还在、行仍被官方
    // summaries 列出——F1 的「收缩 ⇔ 内容已删」前提对它不成立。恢复事实一到就释放该 id 的
    // 墓碑并重发两轨（release → onRelease → sync()，sync 末尾 queueSnapshot）。事实先于
    // 收缩推送到达时由 tracker 的 restored 集兜住：那次收缩不为该 id 立碑。
    const unsubscribeRestored = onSessionRestored((fact) => {
      if (fact.sourceId !== chamberInstanceId) return
      purgedRows.release([fact.sessionId])
    })
    // pending（审批/提问/plan-review）的权威源是官方 `uiSession.sessionStatus` 投影
    // （alpha.1 由 dsh-client-ui-session-status 提供；rc.3 时挂在 ui-session 上）；内部
    // pending registry 是私有状态，不能从服务面直接读取。订阅公开投影并把
    // pendingInteraction 并入运行时事实通道，驱动琥珀点/等待分类与 ask/request 通知边沿。
    // 真实不变量：该服务是 chamber 复合 boot 的 first-screen 行（covered + register 在
    // ui-workspace 之前），每个 boot 必然存在；inject 声明是该服务可解析的前提。
    // 类型来自本包唯一的面文件（alpha.1 前的 `as unknown as { sessionStatus: … }` 内联 cast 已删）：
    // 本包程序里 `ctx.uiSession` 是 loose vendor face 的 any，赋值标注给这一处契约一个家。
    const sessionStatus: SessionStatusFace = ctx.uiSession.sessionStatus

    /**
     * 官方运行位投影的读——chamber 全部运行位消费点的**同一个**输入（侧栏环、搜索行、
     * 运行时事实通道、运行身份、子代理计数）。id 并集含「只因 pending 交互或完成提醒而
     * 存在」的行，故值为 `boolean | undefined`；解析规则见 {@link resolveSessionRunning}。
     */
    const readStatusRunning = (): SessionRunningStatus => {
      const rows = new Map<string, boolean | undefined>()
      for (const [sessionId, status] of sessionStatus.getSnapshot()) rows.set(sessionId, status.running)
      return rows
    }

    /**
     * 官方完成未读位的读：与运行位同一订阅、同一份投影。位为真才进集合（稀疏），
     * 缺席 = 官方未武装。chamber 不再自持账本，也不做任何时间戳/水位判定。
     */
    const readStatusCompleted = (): ReadonlySet<string> => {
      const ids = new Set<string>()
      for (const [sessionId, status] of sessionStatus.getSnapshot()) {
        if (status.completionUnread === true) ids.add(sessionId)
      }
      return ids
    }

    /**
     * 官方失败完成位的读（alpha.1 `completionFailed` = unread ∧ Host 观测到该次
     * 回合以执行错误结束；见 `ui-session-status/src/client/status.ts`）。与完成位同一
     * 订阅、同一份投影；位为真才进集合（稀疏）。它只作**呈现档**（失败红点/文案），
     * 绝不进入通知边沿：通知只看 turn/end 的 kind（design 14 §D4 红线）。
     * 作为 {@link projectRuntimeFacts} 的第 7 参喂入（client-core 正式契约字段），facts-only
     * 来源没有该事实（保持稀疏）。
     */
    const readStatusFailed = (): ReadonlySet<string> => {
      const ids = new Set<string>()
      for (const [sessionId, status] of sessionStatus.getSnapshot()) {
        if (status.completionFailed === true) ids.add(sessionId)
      }
      return ids
    }

    /**
     * 分歧取证：官方 status 投影与 store 行不一致时，把**变化后的分歧集合**记一条进既有的
     * authority-log 有界环（并 console.warn 一次）。
     * 「状态没反应到侧栏」这类报告的第一个问题永远是「这个位由哪条链给出」，而这条记录就是
     * 那个答案（含两侧取值与时刻，跨重载可回读）。
     *
     * 预算纪律：该环是**权威动作（probe/correct/...）与分歧记录共用的、每来源 32 条**的有界
     * 环（authority-log-store.ts）。因此写入门槛是「集合变化」**且**距上次写入
     * ≥ {@link RUNNING_DIVERGENCE_FLOOR_MS}（30s，与 source-refresh-hint 的 floor 同规）：
     * A/B 交替的抖动一次只留一条，被压制的次数带进下一条的 detail（`+N suppressed`），
     * 抖动数十秒也只能占 1–2 格，不会把写回/探针证据挤出环外。
     */
    let loggedRunningDivergence = ''
    let lastDivergenceWriteAt = 0
    let suppressedDivergenceWrites = 0
    const recordRunningDivergence = (
      statusRunning: SessionRunningStatus,
      byId: Readonly<Record<string, { running?: boolean } | undefined>>,
    ): void => {
      const diverged: string[] = []
      for (const [sessionId, status] of statusRunning) {
        if (status === undefined) continue
        const row = byId[sessionId]
        // 行不在 store = status 并集的旁支（pending/完成提醒侧），不是分歧。
        if (row === undefined) continue
        if ((row.running === true) === status) continue
        diverged.push(sessionId + ':status=' + (status ? '1' : '0') + ':row=' + (row.running === true ? '1' : '0'))
      }
      const detail = diverged.sort().join(',')
      if (detail === loggedRunningDivergence) return
      loggedRunningDivergence = detail
      if (detail === '') return
      const now = Date.now()
      if (now - lastDivergenceWriteAt < RUNNING_DIVERGENCE_FLOOR_MS) {
        suppressedDivergenceWrites += 1
        return
      }
      const suppressed = suppressedDivergenceWrites === 0 ? '' : ` +${suppressedDivergenceWrites} suppressed`
      lastDivergenceWriteAt = now
      suppressedDivergenceWrites = 0
      console.warn(`[chamber] session status diverged from the list row (${chamberInstanceId}): ${detail}`)
      const storage = authorityLogStorage()
      if (storage === undefined) return
      appendAuthorityLog(storage, chamberInstanceId, {
        at: now,
        kind: 'status-divergence',
        detail: detail + suppressed,
      })
    }
    let snapshotSignature = ''
    let snapshotQueued = false
    let disposed = false
    // I1：本生产者的运行身份记忆（sessionId → 观察到的运行 episode）。App 侧的
    // 通知边沿消费它，不再自行铸 run id。generation 是本 lifetime 独有的 nonce：
    // 重挂后 episode 重新从 1 开始，但身份不会与上一 lifetime 的 id 相同。
    const producerGeneration = PRODUCER_GENERATION_BASE + (producerGenerationCounter += 1)
    let runIdentities: ReadonlyMap<string, RunIdentityObservation> = new Map()
    // Episodes are lifetime high-water, not derived from the current snapshot: a
    // session that briefly leaves the list must not restart at episode 1 (two real
    // runs would share an id and the durable banner receipt would drop the second).
    let runEpisodes: ReadonlyMap<string, number> = new Map()
    // 会话事实单一权威的执行端：策略在包内 reducer + ladder，本类只做 I/O；先声明后装配（二者互为闭包）。
    let sessionFacts: SessionAuthorityReconciler | undefined
    /** 写面缺失（只读阶梯）与非契约写面各只告警一次（永久性事实，不重试）。 */
    let warnedMissingStatusWriteFace = false
    let warnedNonContractStatusWriteFace = false
    /** I3 修正 provenance 的标记生命周期（写回前落下 / 失败撤回 / 报告边沿消费 / 租约到期弃标）
     *  在纯包 session-correction-marks.ts 里单测；租约 5s 远大于「写回 → store 订阅 → sync」
     *  的边沿延迟，超窗的 false 边沿只可能是宿主自己的完成。 */
    const correctionMarks = createCorrectionMarks(5_000)

    // design 19 §3.2.1/§3.2.2 (P1): the per-source-generation
    // last-known goal facts (unknown rows are restored from here) and the
    // event-only activation cache. Both live INSIDE this effect, so a ctx
    // remount / source-fingerprint change starts them empty — that is the
    // "generation/fingerprint 变化清空" half of the retention contract; the
    // tracker additionally clears on `connection/reset`.
    let lastKnownGoalFacts = new Map<string, GoalFact | null>()
    const goalActivation = createGoalActivationTracker({
      // NOT an added `inject` member: the service may be provided later than
      // this plugin (or throw through the cordis service proxy) — the tracker
      // try/catches and retries a bounded number of times.
      getRemote: () => (ctx as unknown as { get(name: string): unknown }).get('remote'),
      sync: () => { sync() },
      warn: (message) => { console.warn(`[chamber] ${message} (${chamberInstanceId})`) },
      onConnectionReset: (listener) => (ctx as unknown as {
        on(event: string, handler: () => void): () => void
      }).on('connection/reset', listener),
    })

    const syncSnapshot = (): void => {
      snapshotQueued = false
      if (disposed) return
      const workspacesSnapshot = workspacesList.getSnapshot()
      const sessionsSnapshot = sessionsList.getSnapshot()
      const projected = projectInstanceSnapshot(workspacesSnapshot, sessionsSnapshot, readStatusRunning())
      if (projected === undefined) {
        snapshotSignature = ''
        snapshotProducer.report(undefined)
        return
      }
      // F1：权威归档集收缩是「purge 完成、这些 id 离开集合」的客户端可见信号；tracker 给被
      // 移除 id 立墓碑（并跑校验式收敛链），这些 id 随后被滤出**发出的**快照，直到原始
      // summaries 不再列出它们。
      const armed = purgedRows.observeArchive(
        (workspacesSnapshot as { archivedSessionIds?: unknown }).archivedSessionIds,
      )
      if (armed.length > 0) {
        // 同一轮重报运行时事实（workspace 订阅不会调 sync()），被 purge 会话的
        // pending/completed 事实不能比它的行活得更久。
        sync()
      }
      if (purgedRows.suppressed().size > 0) {
        // 对**原始** summary id 对账（不是投影行：投影丢弃子代理行；墓碑要在官方 summaries
        // 不再列出该 id 时清除，而不是 chamber 投影恰好不渲染它时）。
        purgedRows.reconcile(listedSummaryIds())
      }
      const filteredSessions = purgedRows.filter(projected.sessions)
      const emitted = filteredSessions === projected.sessions
        ? projected
        : { ...projected, sessions: [...filteredSessions] }
      const nextSignature = instanceSnapshotSignature(emitted)
      if (nextSignature === snapshotSignature) return
      snapshotSignature = nextSignature
      snapshotProducer.report(emitted)
    }
    const queueSnapshot = (): void => {
      if (snapshotQueued) return
      snapshotQueued = true
      queueMicrotask(syncSnapshot)
    }
    let lastProjection: {
      list: SessionListState
      status: ReturnType<SessionStatusFace['getSnapshot']>
      report: ReturnType<typeof projectRuntimeFacts>
    } | undefined
    const sync = (): void => {
      const snapshot = sessionsList.getSnapshot()
      const statusSnapshot = sessionStatus.getSnapshot()
      // per-parent RUNNING 子代理后代计数（稀疏：只出现至少一个运行中后代的父）。
      const statusRunning = readStatusRunning()
      recordRunningDivergence(statusRunning, snapshot.byId ?? {})
      const subagentRunning = new Map<string, number>()
      for (const [parentId, summary] of indexSubagentDescendants(snapshot.byId, statusRunning)) {
        if (summary.runningCount > 0) subagentRunning.set(parentId, summary.runningCount)
      }
      // I1 运行身份：生产者是运行通道的唯一身份权威——每个「非运行 → 运行」的
      // 观察前沿铸一个新 episode，同一 run 的重复上报保持同一 id；运行结束的
      // 行保留最后 id（它的完成仍属于那次运行）。App 只消费，不再自己铸。
      const liveIds = new Set<string>()
      const runningIds = new Set<string>()
      const activity = new Map<string, number>()
      for (const [id, facts] of Object.entries(snapshot.byId ?? {})) {
        if (facts?.origin === 'subagent') continue
        liveIds.add(id)
        if (typeof facts?.updatedAt === 'number') activity.set(id, facts.updatedAt)
        if (resolveSessionRunning(statusRunning, id, facts?.running)) runningIds.add(id)
      }
      const advancedIdentities = advanceRunIdentities({
        previous: runIdentities,
        running: runningIds,
        live: liveIds,
        sourceFingerprint: chamberSourceFingerprint,
        generation: producerGeneration,
        episodes: runEpisodes,
        activity,
      })
      runIdentities = advancedIdentities.identities
      runEpisodes = advancedIdentities.episodes
      const runIds = new Map<string, string>()
      for (const [id, observed] of runIdentities) runIds.set(id, observed.runId)
      const pendingBySession = new Map<string, { kind?: string }>()
      for (const [sessionId, status] of statusSnapshot) {
        if (status.pendingInteraction !== undefined) pendingBySession.set(sessionId, status.pendingInteraction)
      }
      const baseReport = projectRuntimeFacts(
        snapshot, subagentRunning, pendingBySession, runIds, statusRunning,
        readStatusCompleted(), readStatusFailed(),
      )
      // listComplete：官方列表的 arrival phase（'pending' → 首次成功 'ready'，此后出错不回退）
      // 就是「列表是否完整」的权威事实；只有 ready 才允许 App 把缺席当删除剪掉未读（pending
      // 恒 false ⇒ 不剪枝，否则一次未完成的列表会假清未读）。它是判定输入，不进侧边栏渲染。
      baseReport.listComplete = snapshot.phase === 'ready'
      // 运行位活性守卫的回执与事实同源上报：只有「对账拿不到结论」才允许升级 reconnect。
      const authority = sessionFacts?.snapshot()
      const report = authority === undefined
        ? baseReport
        : { ...baseReport, sessionAuthority: authority }
      // F1 同纪律：tombstoned 会话不得进入运行时事实通道（否则完成未读蓝点/通知边沿/徽标
      // 计数会为一个已不存在的会话武装）；current 一并收敛，避免继续当成来源当前会话。
      const suppressed = purgedRows.suppressed()
      if (suppressed.size > 0) {
        for (const id of suppressed) delete report.sessions[id]
        if (report.current !== undefined && suppressed.has(report.current)) delete report.current
      }
      // design 19 §3.2.1/§3.2.2 (P1): restore the last-known goal
      // fact for rows whose projection key was absent (unknown), then refresh the
      // activation cache against this pass (running bidirectional / goal
      // projection changes are the tracker's refresh triggers — it prunes the
      // cache in place, so the merge below carries the pruned result) and merge
      // the event-cached activation into the known goal facts. All three are
      // no-ops for a report whose rows carry no goal facts.
      lastKnownGoalFacts = retainGoalFacts(report, lastKnownGoalFacts)
      goalActivation.observe(report, lastKnownGoalFacts)
      applyGoalActivation(report, sessionId => goalActivation.activationOf(sessionId))
      // I3 correction provenance: 只在行真正以非 running 落到报告时打标并消费——官方
      // manager 走微任务投影，写回后的第一拍可能仍读 running=true，提早消费会把标记
      // 浪费在错误的拍上、下一拍的 false 边沿反而失去 provenance。
      const hadCorrections = correctionMarks.size() > 0
      if (hadCorrections) {
        for (const id of correctionMarks.consume(report.sessions, Date.now())) {
          const row = report.sessions[id]
          if (row !== undefined) report.sessions[id] = { ...row, corrected: true }
        }
      }
      // A corrected row is an edge marker and must not be reused on the next report.
      lastProjection = hadCorrections || suppressed.size > 0
        ? undefined
        : { list: snapshot, status: statusSnapshot, report }
      runtimeProducer.report(report)
      queueSnapshot()
    }
    const syncSessionList = (): void => {
      const projected = lastProjection
      if (projected !== undefined
        && projected.status === sessionStatus.getSnapshot()
        && correctionMarks.size() === 0 && purgedRows.suppressed().size === 0) {
        const next = sessionsList.getSnapshot()
        const current = currentAfterRetentionUpdate(projected.list, next)
        if (current !== false) {
          projected.list = next
          if (current !== projected.report.current) {
            const report = { ...projected.report }
            if (current === undefined) delete report.current
            else report.current = current
            projected.report = report
            runtimeProducer.report(report)
          }
          return
        }
      }
      sync()
    }
    // 宿主描述生产者有意缺席：连接句柄不暴露 `hostDescription`（上游已删 host.describe），
    // chamberBridge 也无该通道；本地实例的 dsh 版本走桌面桥，远程版本在控制面事实落地前保持隐藏。
    // 执行端装配 + tick 通道订阅（二者互为闭包）。App 每 30s 发 tick，probe ladder
    // 决定这一拍是否真的读权威。
    sessionFacts = new SessionAuthorityReconciler({
      now: () => Date.now(),
      // 代际指纹：变化即重置所有 episode（代际围栏由 reducer 持有）。
      generation: () => chamberSourceFingerprint ?? chamberInstanceId ?? '',
      readOfficial: readOfficialProjection,
      readAuthority: readAuthorityRunning,
      // tier-3 写回：契约内纠正不了时把权威结论写进官方 store 的公开写路径。
      correct: correctAuthorityRunning,
      // 每个动作一份机内持久证据（Local Storage 有界环，跨重载可回读）；写入失败 fail-soft，绝不影响权威链。
      record: (entry) => {
        const storage = authorityLogStorage()
        if (storage !== undefined) appendAuthorityLog(storage, chamberInstanceId, entry)
      },
      warn: (message) => { console.warn(`[chamber] ${message} (${chamberInstanceId})`) },
      onSettled: () => { sync() },
    })
    const unsubscribeSessionListRefresh = chamberBridge.onRequestSessionListRefresh((sourceId, reason, sessionId) => {
      if (sourceId !== chamberInstanceId) return
      // 创建事件有时比 ACK 先抵达。缺少目标时读官方列表，必要时再读一次，绕过 ACK 前开始的单飞。
      // checkout enter 需要读到新的 workingDirectory，已知 id 仍须刷新。
      const needsCreatedSession = (): boolean => sessionId === undefined
        || sessionsList.getSnapshot().byId[sessionId] === undefined
      const warnRefresh = (error: unknown): void => {
        console.warn(`[chamber] session list refresh for ${chamberInstanceId} failed:`,
          error instanceof Error ? error.message : String(error))
      }
      if (reason === 'enter' || (reason === 'create' && needsCreatedSession())) {
        const refreshed = officialSessionRefresh()
        if (refreshed !== undefined) {
          void refreshed.catch(warnRefresh).then(() => {
            if (disposed) return
            if (reason === 'enter' || (sessionId !== undefined && needsCreatedSession())) {
              return officialSessionRefresh()
            }
          }).catch(warnRefresh)
        }
      }
      // 本通道同时是 App 的 30s tick（真实 cadence 由执行端 ladder 决定）：reason 缺席的旧
      // 路径逐字不变——归档收敛只在确有被抑制行时启动，否则每拍白跑一次官方 refresh（宿主
      // disk walk）；收缩自身的 converge 在 `observeArchive` 内启动，不受本闸影响，无抑制集
      // 时也没有可收敛对象。
      if (purgedRows.suppressed().size > 0) purgedRows.converge()
      // L1 对账复用同一条广播通道（App 看不到官方 store，只能请求重跑官方 session.list）。
      sessionFacts?.request()
    })
    // A renderer restart loses the page-lifetime archive-shrink edge. Compare the
    // official summaries with a fresh disk-backed list once ready. Remembered host
    // rows are always reconciled; on the first upgrade, old non-running summaries
    // are also vetted so legacy stale rows do not survive merely because this
    // tracker had never persisted a baseline before.
    let verifiedSessionBaseline = false
    // Fact-driven re-arm floor (no latch): after an exhausted burst the verification is
    // deferred until this instant and then retried on the next genuine list change (or
    // by `connection/reset`). A page-lifetime latch here froze the baseline forever after
    // four throttled probes — the failure mode recorded in STATUS/design 14 §D4.
    const BASELINE_VERIFICATION_DEFER_MS = 30_000
    let verificationNotBefore = 0
    let verificationGeneration = 0
    let verifyingGeneration: number | undefined
    let verificationAttempts = 0
    let verificationRetry: ReturnType<typeof setTimeout> | undefined
    let legacyGraceRetry: ReturnType<typeof setTimeout> | undefined
    let protectedLegacySessionIds = new Set<string>()
    const readSessionSummaries = (): Record<string, {
      running?: boolean
      blank?: boolean
      updatedAt?: number
    }> => (sessionsList.getSnapshot() as {
      byId?: Record<string, { running?: boolean; blank?: boolean; updatedAt?: number }>
    }).byId ?? {}
    const scheduleLegacyGraceRecheck = (): void => {
      if (!verifiedSessionBaseline || disposed) return
      const summaries = readSessionSummaries()
      const suppressed = purgedRows.suppressed()
      for (const id of protectedLegacySessionIds) {
        if (summaries[id] === undefined || suppressed.has(id)) protectedLegacySessionIds.delete(id)
      }
      const delay = legacySessionRecheckDelay(summaries, protectedLegacySessionIds, Date.now())
      if (delay === undefined) {
        if (legacyGraceRetry !== undefined) clearTimeout(legacyGraceRetry)
        legacyGraceRetry = undefined
        return
      }
      if (legacyGraceRetry !== undefined) clearTimeout(legacyGraceRetry)
      legacyGraceRetry = setTimeout(() => {
        legacyGraceRetry = undefined
        if (disposed || !verifiedSessionBaseline) return
        // Re-run once the protected summary is no longer recent/active; this is
        // a state-driven grace expiry, never a recurring session/list poll.
        verifiedSessionBaseline = false
        verificationAttempts = 0
        verifySessionBaseline()
      }, delay)
    }
    const verifySessionBaseline = (): void => {
      if (verifiedSessionBaseline || disposed || sessionsList.getSnapshot().phase !== 'ready') return
      // Bounded re-arm floor: an exhausted burst waits, then the next genuine list change
      // (or connection/reset) retries. Deliberately NOT a page-lifetime latch.
      if (Date.now() < verificationNotBefore) return
      const generation = verificationGeneration
      if (verifyingGeneration === generation) return
      verifyingGeneration = generation
      verificationAttempts += 1
      void authoritativeListedIds().then((authoritativeIds) => {
        if (disposed || generation !== verificationGeneration) return
        verifyingGeneration = undefined
        if (authoritativeIds === undefined) {
          if (verificationAttempts < 4) {
            verificationRetry = setTimeout(() => {
              verificationRetry = undefined
              verifySessionBaseline()
            }, 750)
          } else {
            // Deferred, not latched: the evidence ledger keeps why, and the floor keeps
            // the retry rate bounded while still re-arming from new observations.
            verificationNotBefore = Date.now() + BASELINE_VERIFICATION_DEFER_MS
            recordEvidence('baseline-verification', 'deferred', {
              instance: chamberInstanceId,
              attempts: verificationAttempts,
              deferMs: BASELINE_VERIFICATION_DEFER_MS,
            }, false)
            verificationAttempts = 0
            console.warn(`[chamber] session baseline verification deferred after ${String(4)} attempts (${chamberInstanceId}); retrying on the next list change after ${String(BASELINE_VERIFICATION_DEFER_MS)}ms`)
          }
          return
        }
        verifiedSessionBaseline = true
        verificationAttempts = 0
        const summaries = readSessionSummaries()
        const summaryIds = new Set(Object.keys(summaries))
        const removed = purgedRows.observeAuthoritativeList(
          summaryIds, authoritativeIds, legacyStaleSessionCandidates(summaries, Date.now()),
        )
        const suppressed = purgedRows.suppressed()
        const missingFromAuthority = new Set(
          [...summaryIds].filter(id => !authoritativeIds.has(id) && !suppressed.has(id)),
        )
        protectedLegacySessionIds = new Set(legacyStaleSessionProtectedIds(
          summaries, missingFromAuthority, Date.now(),
        ))
        scheduleLegacyGraceRecheck()
        if (removed.length === 0) return
        console.warn(`[chamber] suppressed ${removed.length} stale session summary row(s) after authoritative reconciliation (${chamberInstanceId})`)
        sync()
        queueSnapshot()
      })
    }
    const unsubscribeBaselineVerification = ctx.on('connection/reset', () => {
      verificationGeneration += 1
      verifiedSessionBaseline = false
      verificationNotBefore = 0
      verifyingGeneration = undefined
      verificationAttempts = 0
      protectedLegacySessionIds.clear()
      if (verificationRetry !== undefined) clearTimeout(verificationRetry)
      verificationRetry = undefined
      if (legacyGraceRetry !== undefined) clearTimeout(legacyGraceRetry)
      legacyGraceRetry = undefined
      verifySessionBaseline()
    })
    // The subscription is started AFTER `sync` exists (a synchronous remote
    // service can deliver before the const initializes otherwise), and before
    // the first report so an already-armed event can land on the first pass.
    goalActivation.start()
    sync()
    queueSnapshot()
    const unsubscribeSessions = subscribeSessionProjection(sessionsList, sessionStatus, () => {
      syncSessionList()
      if (verifiedSessionBaseline) scheduleLegacyGraceRecheck()
      else verifySessionBaseline()
    }, sync)
    verifySessionBaseline()
    const unsubscribeWorkspaces = workspacesList.subscribe(queueSnapshot)
    // Page-level reading seat (alpha.1; design 06 §4.1): rows of EVERY source render in
    // every shell, but a mark is per-instance — so each mounted shell publishes whether ITS
    // source's Host reading baseline arrived (`readingReady`). The row menu consults the
    // seat of the row's own source and stays disabled (no seat) for an unmounted source.
    // Publication is idempotent per source id; retirement keeps a later remount from
    // inheriting a stale readiness.
    let readingSeatRetire = publishReadingSeat(chamberInstanceId, {
      ready: sessionStatus.readingReady.getSnapshot(),
    })
    const publishSeat = (): void => {
      // Replacing the seat object notifies the page-level subscribers; retire the previous
      // publication first so teardown always disposes the seat that is actually published.
      readingSeatRetire()
      readingSeatRetire = publishReadingSeat(chamberInstanceId, { ready: sessionStatus.readingReady.getSnapshot() })
    }
    const unsubscribeReadingReady = sessionStatus.readingReady.subscribe(publishSeat)
    return () => {
      disposed = true
      unsubscribeReadingReady()
      readingSeatRetire()
      goalActivation.dispose()
      sessionFacts?.dispose()
      purgedRows.dispose()
      unsubscribeSessions()
      unsubscribeWorkspaces()
      unsubscribeSessionListRefresh()
      unsubscribeRestored()
      unsubscribeBaselineVerification()
      verificationGeneration += 1
      if (verificationRetry !== undefined) clearTimeout(verificationRetry)
      if (legacyGraceRetry !== undefined) clearTimeout(legacyGraceRetry)
      protectedLegacySessionIds.clear()
      snapshotProducer.clear()
      runtimeProducer.clear()
    }
  }, 'dsh-chamber: sidebar runtime facts report')

  // chamber patch (design 05 §2.2): BOOT-TIME early-open arm——决策逻辑（deadline、give-up、
  // refused-open、live-intent 读取）在 ./early-open.ts；这里只提供 ctx 绑定的 seam 并把 arm 绑给 ctx。
  ctx.effect(() => {
    const chamberInstanceId = (ctx as any).chamberInstanceId as string | undefined
    if (typeof chamberInstanceId !== 'string' || chamberInstanceId === '') return () => {}
    // 本 arm 在页面级、按 sourceId 键控的 intent 上**改动宿主**（官方视图所有者
    // `uiWorkspace.openSession`），因此必须与上面的 runtime-facts producer 一样证明来源身份
    //（同一个不可变 Context 证明）：否则旧化身、或恰好同 id 的另一 boot 的 intent，会在当前
    // 挂载的壳里被打开。
    const chamberSourceFingerprint = (ctx as any).chamberSourceFingerprint as string | undefined
    if (!isValidProducerSourceFingerprint(chamberInstanceId, chamberSourceFingerprint)) return () => {}
    return startEarlyOpenArm({
      instanceId: chamberInstanceId,
      readIntent: () => getOpenIntent(chamberInstanceId),
      /** 面缺席/敌意时静默退役 arm（同 ctx 的 runtime-facts producer 已为该缺陷响亮告警，
       *  本 arm 契约上 best-effort）；`false`（面可读、id 缺席）则继续轮询。 */
      isAddressable: (sessionId) => {
        try {
          const snapshot = ctx.sessions.list.getSnapshot() as { byId?: Record<string, unknown> } | undefined
          // ABSENT 面（无 list observable，或快照无 `byId`）⇒ `undefined` = 静默退役，本 arm 的
          // 契约。刻意不走 `resolveInstanceListFace`（该助手响亮 WARN，而同 ctx 的 producer 已为
          // 服务面缺陷告警）；可读但空的面（`byId: {}`）是 `false`（继续轮询），由下一行处理。
          if (snapshot?.byId === undefined) return undefined
          return snapshot.byId[sessionId] !== undefined
        } catch {
          return undefined
        }
      },
      // 服务对象上的方法调用，绝不用分离引用（同官方 refresh() seam 的纪律）。
      // rc.2：走官方视图所有者而不是裸 retain——只有 ui-workspace.openSession 会把
      // mainReference 立起来，官方初始导航策略因此看到「已有当前会话」并放弃新建 blank。
      open: (sessionId) => { workspaceNavigation.openSession(sessionId) },
      warn: (message) => { console.warn(`[chamber] ${message}`) },
    })
  }, 'dsh-chamber: boot-time session open intent')
}
