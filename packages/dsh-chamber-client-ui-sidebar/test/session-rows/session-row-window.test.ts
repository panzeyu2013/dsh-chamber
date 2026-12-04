import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  sessionRowDisclosure, sessionRowWindow, SESSION_ROWS_VISIBLE_FIRST,
} from '@dsh-chamber/dsh-chamber-client-core/session-row-window'

// 会话行渲染窗口（见 src/shared/session-row-window.ts）：
// 渲染层截断 + "还有 N 个会话"展开条；数据面保持全量（组件接线不在此测）。

const LIMIT = SESSION_ROWS_VISIBLE_FIRST

type Over = Partial<{
  total: number; currentIndex: number; expanded: boolean; visibleFirst: number; attentionIndex: number
}>

const paramsOf = (over: Over) => ({
  total: over.total ?? 10, currentIndex: over.currentIndex ?? -1,
  expanded: over.expanded ?? false, visibleFirst: over.visibleFirst ?? LIMIT,
  ...(over.attentionIndex === undefined ? {} : { attentionIndex: over.attentionIndex }),
})
const window = (over: Over = {}) => sessionRowWindow(paramsOf(over))
const disclosure = (over: Over = {}) =>
  sessionRowDisclosure({
    total: over.total ?? 10, currentIndex: over.currentIndex ?? -1, visibleFirst: over.visibleFirst ?? LIMIT,
    ...(over.attentionIndex === undefined ? {} : { attentionIndex: over.attentionIndex }),
  })

test('小于等于上限全量渲染、无隐藏', () => {
  assert.deepEqual(window({ total: LIMIT }), { renderCount: LIMIT, hiddenCount: 0 })
  assert.deepEqual(window({ total: 0 }), { renderCount: 0, hiddenCount: 0 })
  assert.deepEqual(window({ total: 5 }), { renderCount: 5, hiddenCount: 0 })
})

test('超过上限截断到首屏上限', () => {
  const result = window({ total: LIMIT + 300 })
  assert.deepEqual(result, { renderCount: LIMIT, hiddenCount: 300 })
})

test('展开后全量渲染', () => {
  const result = window({ total: LIMIT + 300, expanded: true })
  assert.deepEqual(result, { renderCount: LIMIT + 300, hiddenCount: 0 })
})

test('当前会话行不得被窗口藏匿（在截断区内不影响窗口）', () => {
  assert.deepEqual(window({ total: LIMIT + 300, currentIndex: 150 }), { renderCount: LIMIT, hiddenCount: 300 })
})

test('当前会话行在截断区外时窗口放大到覆盖它', () => {
  const result = window({ total: LIMIT + 300, currentIndex: LIMIT + 100 })
  assert.deepEqual(result, { renderCount: LIMIT + 101, hiddenCount: 199 })
})

test('当前会话行是最后一行时全量渲染', () => {
  const result = window({ total: LIMIT + 300, currentIndex: LIMIT + 299 })
  assert.deepEqual(result, { renderCount: LIMIT + 300, hiddenCount: 0 })
})

test('无当前会话（-1）与越界下标安全', () => {
  assert.deepEqual(window({ total: LIMIT + 10, currentIndex: -1 }).hiddenCount, 10)
  // 防御：currentIndex >= total 时按全量处理（findIndex 不会越界，纯防御）。
  assert.deepEqual(window({ total: 50, currentIndex: 99 }), { renderCount: 50, hiddenCount: 0 })
})

test('幂等与纯函数（同输入同输出、每次返回新对象、不改写入参/不共享状态）', () => {
  const params = paramsOf({ total: LIMIT + 7 })
  const a = sessionRowWindow(params)
  const b = sessionRowWindow(params)
  assert.deepEqual(a, b, '同输入同输出（幂等）')
  assert.notEqual(a, b, '返回新对象：不得把结果对象记忆化后共享给调用方')
  b.renderCount = -1
  assert.equal(sessionRowWindow(params).renderCount, LIMIT, '就地改返回值不得影响下一次调用（无共享状态）')
  assert.deepEqual(params, paramsOf({ total: LIMIT + 7 }), '入参不被改写')
})

// 展开条自己的窗口与「是否已展开」无关——
// 展开后 sessionRowWindow 返回 hiddenCount 0，而 sessionRowDisclosure 仍给出
// 未展开窗口的隐藏数，展开条因此能留在原地并提供「收起」。
test('展开条窗口与展开态无关：展开态下仍报出隐藏数（可收起）', () => {
  const total = LIMIT + 300
  assert.deepEqual(disclosure({ total }), { renderCount: LIMIT, hiddenCount: 300 })
  // 展开后渲染窗口变成全量（hiddenCount 0）——而展开条读的是自己的窗口（不看 expanded），
  // 因此同一个控件在展开态仍报出 300 并可收起（上面第一条断言即该事实；纯函数，无需重复调用）。
  assert.deepEqual(window({ total, expanded: true }), { renderCount: total, hiddenCount: 0 })
})

test('展开条窗口同样被 attention 行抬高，隐藏数与渲染数一致', () => {
  const total = LIMIT + 300
  assert.deepEqual(disclosure({ total, attentionIndex: LIMIT + 100 }), { renderCount: LIMIT + 101, hiddenCount: 199 })
})

test('展开条窗口继承当前会话的保持可见规则（与渲染窗口同源）', () => {
  assert.deepEqual(disclosure({ total: LIMIT + 300, currentIndex: LIMIT + 100 }),
    { renderCount: LIMIT + 101, hiddenCount: 199 })
  assert.deepEqual(disclosure({ total: 5 }), { renderCount: 5, hiddenCount: 0 })
})

test('注意力行在默认窗口之外时窗口放大到覆盖它（alpha.3 #6062）', () => {
  assert.deepEqual(window({ total: LIMIT + 300, attentionIndex: LIMIT + 5 }),
    { renderCount: LIMIT + 6, hiddenCount: 294 })
  assert.deepEqual(window({ total: LIMIT + 300, attentionIndex: 3 }),
    { renderCount: LIMIT, hiddenCount: 300 }, '窗口内注意力行不改变默认窗口')
  assert.deepEqual(window({ total: LIMIT + 300, currentIndex: LIMIT + 10, attentionIndex: LIMIT + 5 }),
    { renderCount: LIMIT + 11, hiddenCount: 289 }, '当前行与注意力行取更远者')
  assert.deepEqual(window({ total: LIMIT + 300, attentionIndex: LIMIT + 400 }),
    { renderCount: LIMIT + 300, hiddenCount: 0 }, '注意力下标被 total 截断')
})
