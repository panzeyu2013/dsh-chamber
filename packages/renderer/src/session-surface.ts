/**
 * 会话面绘制信号——以"壳自己画出了什么"为准，而非 App 侧事实猜就绪。相位取自官方会话根
 * `div[data-phase]`：
 *  - `hero`：未选中会话，或选中的是"空白新会话"——**无正当内容**，遮罩保持；
 *  - `settling`：会话已选中但内容仍在载入（或等父目录可用）——同样保持遮罩；
 *  - `active`：上游"非 hero 非 settling"的兜底值——它**释放遮罩**，所以这个方向是 fail-open：
 *    只保证"不是 hero/settling"，不保证"有正当内容"，也不保证"是请求的那个会话"；
 *  - `absent`：取不到会话根（boot 早期，或 ui-chat 未注册的降级形态）。
 * `data-phase` 在同一容器里有多个发射点（composer 也发），读取**不靠"第一个** `[data-phase]`，
 * 而是从恒在的 {@link SESSION_SCROLL_ANCHOR} 反查最近的 `[data-phase]` 祖先；取不到按 `absent`。
 *
 * 正文就绪是另一条 **body 级**契约（{@link readSessionPresentation}）：`[data-conversation-content]`
 * 自带 `data-conversation-session` 与 `data-content-phase`，正文行是 `[data-chat-flow-key]`。它与
 * `data-phase` 是两个上游发射点，升级 pin 时两处都要核。
 *
 * 释放规则：兜底窗必须从"已 settle 且揭示门首次持有"起算，**绝不能**锚在 shell settle 时刻——
 * 温壳上 settle 早已是几分钟前，会让持有窗第一帧就过期。`active` ⇒ 立即释放；`absent`/`unknown`
 * ⇒ 共享表 2s 兜底；`hero`/`settling` ⇒ 保持，只留 70s 外层保险；未 settle 或时钟未建立 ⇒
 * 永不释放（新持有时第一帧相位可能是上一代残留）。释放是**电平**而非闩锁：相位回到
 * `hero`/`settling` 遮罩仍会回来，否则一次瞬时 `active` 会让空白"新会话"在整个 open 窗内裸露。
 * 叶子（零运行时 import）；DOM 访问只在两个入参接口上（{@link readSessionSurfacePhase} / {@link readSessionPresentation}）。
 */

import type { BootDeferralReason } from './source-readiness.ts'

/** 会话根相位取值域。`unknown` 独立于 `hero`：读不懂的取值与 `absent` 同走 2s 兜底，
 *  版本歪斜的锚点不能把用户按在 70s 保险上。 */
export type SessionSurfacePhase = 'absent' | 'hero' | 'settling' | 'active' | 'unknown'

/** 会话根相位属性的名字（观察器 attributeFilter 与查询共用一处定义）。 */
export const SESSION_PHASE_ATTRIBUTE = 'data-phase'

/**
 * 会话根反查锚：`[data-conversation-scroll]` 在 hero/settling/active 三态都由官方
 * ConversationRoot 恒渲染（composer 在其内部），从它 `closest` 向上拿相位比"容器内第一个
 * `[data-phase]`"更结构化（上游再加/前插相位节点也不会读错）。
 */
export const MAIN_SESSION_BODY =
  '[data-conversation-content][data-conversation-variant="main"]:not([hidden], [hidden] *)'
export const SESSION_SCROLL_ANCHOR = MAIN_SESSION_BODY + ' [data-conversation-scroll]'

export const SESSION_PRESENTATION_ATTRIBUTES = [
  'data-conversation-session',
  'data-content-phase',
  'data-chamber-history-loading',
  'data-chamber-markdown-pending',
  'data-chamber-reading-pending',
  'hidden',
  'contenteditable',
  'data-conversation-variant',
  'data-chat-flow-key',
  'data-submission-echo',
] as const

/**
 * 相位采样（MutationObserver → 相位落 state）的最小间隔：每次 DOM 变更排一帧的采样在各源壳
 * 同时装载时等于每帧一次 React 状态更新；合并到 100ms 并保证尾部采样后语义不变
 * （最终相位一定会被观察到，判定不依赖中间帧）。
 */
export const SURFACE_SAMPLE_MIN_INTERVAL_MS = 100

// 相位→上界映射与两个阈值（2s 兜底 / 70s 外层保险）的唯一判定在共享包的
// `surfaceBoundMs`/`decidePresentation`（阈值 `PRESENTATION_THRESHOLDS`，tables.ts/tables.json 同源）；
// 组件只消费帧里的 `veil`/`releaseAtMonoMs`，本模块只保留相位读取与采样间隔常量。

/** 读取相位所需的最小 DOM 面（node 测试用桩即可，不依赖真实 DOM）。 */
export interface SessionSurfaceRoot {
  querySelector(selector: string): {
    closest(selector: string): { getAttribute(name: string): string | null } | null
  } | null
}

/**
 * 读取容器内的会话根相位：`[data-conversation-scroll]` → 最近的 `[data-phase]` 祖先。
 * 取不到锚点/祖先返回 `absent`（共享表 2s 兜底）；取值未知返回 `unknown`（同界），
 * 绝不把"没看懂"读成"已就绪"，也不用 hero 的 70s 保险按住版本歪斜的锚点。
 */
export function readSessionSurfacePhase(root: SessionSurfaceRoot): SessionSurfacePhase {
  const anchor = root.querySelector(SESSION_SCROLL_ANCHOR)
  const node = anchor === null ? null : anchor.closest(`[${SESSION_PHASE_ATTRIBUTE}]`)
  if (node === null) return 'absent'
  const raw = node.getAttribute(SESSION_PHASE_ATTRIBUTE)
  if (raw === 'active' || raw === 'settling' || raw === 'hero') return raw
  return 'unknown'
}

interface SessionPresentationRoot {
  querySelector(selector: string): {
    getAttribute(name: string): string | null
    querySelector(selector: string): object | null
    closest(selector: string): object | null
  } | null
}

export const EDITABLE_COMPOSER =
  '[data-composer-seat] [data-composer-input][contenteditable="true"]:not([hidden]):not([hidden] *)'

const VISIBLE_ROW =
  ':not([hidden], [hidden] *, [data-chamber-reading-pending] *)' + ':not(:has([data-chamber-markdown-pending]))'
// A submitted prompt can be visible before the first durable turn arrives.
const READABLE_ROW = ':is([data-chat-flow-key], [data-submission-echo])' + VISIBLE_ROW
const CACHED_ROW = '[data-chat-flow-key]:not([data-submission-echo], :has([data-submission-echo]))' + VISIBLE_ROW
// The composite shares one plugin name across views. Require the rendered Trajectory
// toolbar inside the selected view, so an empty slot or a Chat message cannot reveal it.
const TRAJECTORY_SEARCH =
  '[data-slot="conversation.view"] > [data-slot-item] > * > [role="toolbar"] input[type="search"]:not([hidden], [hidden] *)'

export type SessionPresentation = 'unbound' | 'pending' | 'preparing' | 'ready'
export type SessionRevealMode = 'live' | 'cached' | 'wait'

/** A down link defers new boots. An existing shell can still present retained history. */
export function sessionRevealMode(
  shell: { booted: boolean; error: string | null } | undefined,
  reason: BootDeferralReason | undefined,
): SessionRevealMode {
  if (!shell?.booted || shell.error !== null || reason === 'manual-disconnect') return 'wait'
  return reason === 'link-down' ? 'cached' : 'live'
}

/**
 * One observation for the sidebar, the reveal gate and the final handoff.
 * A restored trajectory owns its own conversation view and never emits Chat
 * rows. Network history can wait behind a usable, identity-bound editor.
 * Only local Markdown and reading-position work benefit from a short hold.
 */
export function readSessionPresentation(
  root: SessionPresentationRoot,
  sessionId: string,
  mode: SessionRevealMode = 'live',
): SessionPresentation {
  if (mode === 'wait') return 'pending'
  const body = root.querySelector(MAIN_SESSION_BODY)
  if (body === null || body.getAttribute('data-conversation-session') !== sessionId) return 'unbound'
  if (root.querySelector('.instance-loading') !== null) return 'pending'
  const phase = body.getAttribute('data-content-phase')
  if (mode === 'cached') {
    if (phase !== 'active' || body.closest('[data-chamber-history-loading]') !== null) return 'pending'
    return body.querySelector(CACHED_ROW) !== null || body.querySelector(TRAJECTORY_SEARCH) !== null
      ? 'ready'
      : 'pending'
  }
  if (phase === 'hero') return body.querySelector(EDITABLE_COMPOSER) !== null ? 'ready' : 'pending'
  if (phase !== 'active') return 'pending'
  if (body.querySelector(READABLE_ROW) !== null || body.querySelector(TRAJECTORY_SEARCH) !== null) return 'ready'
  if (body.querySelector(EDITABLE_COMPOSER) === null) return 'pending'
  if (body.closest('[data-chamber-history-loading]') !== null) return 'ready'
  return body.querySelector('[data-chamber-markdown-pending], [data-chamber-reading-pending]') !== null
    ? 'preparing'
    : 'pending'
}
