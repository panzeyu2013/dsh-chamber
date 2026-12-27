/**
 * session-surface.ts（会话面绘制信号）单元测试：纯函数 + 桩 DOM，无浏览器。
 * 释放判定属于共享 arbiter（@dsh-chamber/dsh-stream-state 的 decidePresentation），
 * 其真值表——电平释放、本次持有起点计窗、未 settle / 时钟未建立 / 回拨一律
 * fail-closed——由该包的 presentation 套件覆盖。
 * 本文件保留**仍由本模块拥有**的两件事：DOM 相位读取与相位→上界映射。
 * 钉死的语义：
 * - 相位读取走 `[data-conversation-scroll]` → `closest([data-phase])`，**不**取"容器里第一个
 *   `[data-phase]`"（官方 composer 的 contenteditable 也发该属性、值域不同）；
 *   取不到锚点/祖先 ⇒ `absent`，取值未知 ⇒ `unknown`
 *   （与 absent 同走 2s 兜底，而非 hero 的 70s 外层保险）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAIN_SESSION_BODY, readSessionPresentation, sessionRevealMode,
  readSessionSurfacePhase,
  SESSION_PHASE_ATTRIBUTE, SESSION_SCROLL_ANCHOR, SURFACE_SAMPLE_MIN_INTERVAL_MS,
} from '../../src/session-surface.ts'
import { PRESENTATION_THRESHOLDS } from '@dsh-chamber/dsh-stream-state'

/** 桩：只实现 leaf 用到的两面——querySelector(滚动锚) → { closest(相位属性) }。 */
const root = (phase: string | null, options: { anchor?: boolean } = {}) => ({
  querySelector(selector: string) {
    assert.equal(selector, SESSION_SCROLL_ANCHOR, '必须从滚动锚反查，而不是取第一个 [data-phase]')
    if (options.anchor === false) return null
    return {
      closest(selector2: string) {
        assert.equal(selector2, `[${SESSION_PHASE_ATTRIBUTE}]`)
        if (phase === null) return null
        return { getAttribute: (name: string) => (name === SESSION_PHASE_ATTRIBUTE ? phase : null) }
      },
    }
  },
})

const EDITOR_QUERY = '[data-composer-seat] [data-composer-input][contenteditable="true"]:not([hidden]):not([hidden] *)'
function panel(options: {
  id?: string, phase?: string, veiled?: boolean, editor?: boolean, history?: boolean, row?: boolean,
  trajectory?: boolean, preparing?: boolean, embeddedOnly?: boolean, echo?: boolean,
}) {
  const body = {
    getAttribute(name: string) {
      return name === 'data-content-phase' ? options.phase ?? 'active' : options.id ?? 'target'
    },
    closest(selector: string) {
      assert.equal(selector, '[data-chamber-history-loading]')
      return options.history ? {} : null
    },
    querySelector(selector: string) {
      switch (selector) {
        case EDITOR_QUERY: return options.editor ? {} : null
        case ':is([data-chat-flow-key], [data-submission-echo]):not([hidden], [hidden] *, [data-chamber-reading-pending] *):not(:has([data-chamber-markdown-pending]))':
          return options.row || options.echo ? {} : null
        case '[data-chat-flow-key]:not([data-submission-echo], :has([data-submission-echo])):not([hidden], [hidden] *, [data-chamber-reading-pending] *):not(:has([data-chamber-markdown-pending]))':
          return options.row ? {} : null
        case '[data-slot="conversation.view"] > [data-slot-item] > * > [role="toolbar"] input[type="search"]:not([hidden], [hidden] *)':
          return options.trajectory ? {} : null
        case '[data-chamber-markdown-pending], [data-chamber-reading-pending]':
          return options.preparing ? {} : null
        default: throw Error('unexpected selector ' + selector)
      }
    },
  }
  return {
    querySelector(selector: string) {
      if (selector === '.instance-loading') return options.veiled ? body : null
      assert.equal(selector, '[data-conversation-content][data-conversation-variant="main"]:not([hidden], [hidden] *)')
      return options.embeddedOnly ? null : body
    },
  }
}

test('only a live shell on a temporarily down link can hand off cached history', () => {
  const shell = { booted: true, error: null }
  assert.equal(sessionRevealMode(shell, undefined), 'live')
  assert.equal(sessionRevealMode(shell, 'link-down'), 'cached')
  assert.equal(sessionRevealMode(shell, 'manual-disconnect'), 'wait')
  for (const target of [undefined, { ...shell, booted: false }, { ...shell, error: 'failed' }]) {
    assert.equal(sessionRevealMode(target, undefined), 'wait')
    assert.equal(sessionRevealMode(target, 'link-down'), 'wait')
  }
  assert.equal(readSessionPresentation(panel({ row: true }), 'target', 'wait'), 'pending')
})

test('cached handoff requires the matching main transcript or a restored view, never only a composer or echo', () => {
  for (const ready of [{ row: true }, { trajectory: true }]) {
    assert.equal(readSessionPresentation(panel(ready), 'target', 'cached'), 'ready')
    for (const change of [{ history: true }, { veiled: true }, { phase: 'settling' }]) {
      assert.equal(readSessionPresentation(panel({ ...ready, ...change }), 'target', 'cached'), 'pending')
    }
    assert.equal(readSessionPresentation(panel({ ...ready, id: 'old' }), 'target', 'cached'), 'unbound')
    assert.equal(readSessionPresentation(panel({ ...ready, embeddedOnly: true }), 'target', 'cached'), 'unbound')
  }
  for (const incomplete of [
    { editor: true, history: true }, { editor: true, preparing: true }, { editor: true, phase: 'hero' }, { echo: true },
  ]) {
    assert.equal(readSessionPresentation(panel(incomplete), 'target', 'cached'), 'pending')
  }
})

test('the restored trajectory is a complete conversation view even without Chat rows', () => {
  const trajectory = { trajectory: true }
  assert.equal(readSessionPresentation(panel(trajectory), 'target'), 'ready')
  assert.equal(readSessionPresentation(panel({ ...trajectory, veiled: true }), 'target'), 'pending')
  assert.equal(readSessionPresentation(panel({ ...trajectory, id: 'old' }), 'target'), 'unbound')
  assert.equal(readSessionPresentation(panel({ ...trajectory, phase: 'settling' }), 'target'), 'pending')
  assert.equal(readSessionPresentation(panel({ ...trajectory, embeddedOnly: true }), 'target'), 'unbound')
})

test('a known session can accept input before its first network frame, without exposing an old or hidden editor', () => {
  const opening = { editor: true, history: true }
  assert.equal(readSessionPresentation(panel(opening), 'target'), 'ready')
  assert.equal(readSessionPresentation(panel({ ...opening, id: 'old' }), 'target'), 'unbound')
  assert.equal(readSessionPresentation(panel({ ...opening, embeddedOnly: true }), 'target'), 'unbound')
  for (const change of [{ editor: false }, { history: false }, { veiled: true }, { phase: 'settling' }]) {
    assert.equal(readSessionPresentation(panel({ ...opening, ...change }), 'target'), 'pending')
  }
})

test('local reading restoration keeps its grace window and requires an editable main surface', () => {
  assert.equal(readSessionPresentation(panel({ preparing: true, editor: true }), 'target'), 'preparing')
  assert.equal(readSessionPresentation(panel({ preparing: true }), 'target'), 'pending')
  assert.equal(readSessionPresentation(panel({ preparing: true, row: true }), 'target'), 'ready')
})

test('cross-source reveal accepts an uncovered matching transcript or editable blank session', () => {
  for (const ready of [{ row: true }, { echo: true }, { phase: 'hero', editor: true }]) {
    assert.equal(readSessionPresentation(panel(ready), 'target'), 'ready')
    assert.equal(readSessionPresentation(panel({ ...ready, veiled: true }), 'target'), 'pending')
    assert.equal(readSessionPresentation(panel({ ...ready, id: 'old' }), 'target'), 'unbound')
    assert.equal(readSessionPresentation(panel({ ...ready, phase: 'settling' }), 'target'), 'pending')
  }
  assert.equal(readSessionPresentation(panel({ phase: 'hero' }), 'target'), 'pending')
  assert.equal(readSessionPresentation(panel({ editor: true }), 'target'), 'pending')
})

test('readSessionSurfacePhase：从滚动锚反查相位祖先，缺失/未知一律保守', () => {
  assert.equal(readSessionSurfacePhase(root('active')), 'active')
  assert.equal(readSessionSurfacePhase(root('settling')), 'settling')
  assert.equal(readSessionSurfacePhase(root('hero')), 'hero')
  assert.equal(readSessionSurfacePhase(root(null)), 'absent', '有锚点但没有相位祖先 = 会话根未挂')
  assert.equal(readSessionSurfacePhase(root('active', { anchor: false })), 'absent', '没有滚动锚 = 会话根未挂')
  assert.equal(readSessionSurfacePhase(root('inert')), 'unknown', '未知取值（composer 值域）fail-closed 到 unknown，走 2s 兜底而不是 hero 的 70s')
})

test('常量、属性字面量与相位→上界映射都是导出契约', () => {
  // 两个阈值由共享表的 presentation 段持有：单一所有者 + tables.json 锁步
  // （test/tables/tables-parity.test.ts）。
  assert.equal(PRESENTATION_THRESHOLDS.surfaceAbsentFallbackMs, 2_000)
  assert.equal(PRESENTATION_THRESHOLDS.surfaceMaxHoldMs, 70_000)
  // 字面量锁：若测试只用符号拼期望选择器，把 'data-phase' 写成
  // 'dataPhase' 这类漂移会静默全绿——而线上后果是相位恒读 absent、每次 open 都在 2s
  // 兜底揭幕（"不闪空白新会话"整体退化）。
  assert.equal(SESSION_PHASE_ATTRIBUTE, 'data-phase')
  assert.equal(SESSION_SCROLL_ANCHOR, MAIN_SESSION_BODY + ' [data-conversation-scroll]')
  // 采样合并间隔：帧合并器的注入值不会发现这里被改成任意数，故钉字面量。
  assert.equal(SURFACE_SAMPLE_MIN_INTERVAL_MS, 100)
  // 相位 → 上界的**唯一**映射属于共享 arbiter（surfaceBoundMs），其完整值域由
  // 该包的 presentation 套件覆盖（absent/unknown 走 2s、hero/settling 走 70s、active 为 0）。
  // 本文件仍钉这两个常量本身：它们是 arbiter 阈值表的输入，改动必须在此显式。
})
