/**
 * painted-source 单测：页面级「屏上来源」事实（N-ctx 隐藏壳侧栏冻结的输入）。
 * 只验证叶子契约：初值、去重通知、订阅/退订隔离、teardown reset。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  bindPaintedSource,
  getPaintedSource, resetPaintedSourceForTests, setPaintedSource, subscribePaintedSource,
} from '../src/painted-source.ts'

test('the page starts without a painted source (consumers treat it as visible)', () => {
  resetPaintedSourceForTests()
  assert.equal(getPaintedSource(), undefined)
})

test('publishing notifies once and equal writes do not notify', () => {
  resetPaintedSourceForTests()
  let calls = 0
  const off = subscribePaintedSource(() => { calls += 1 })
  setPaintedSource('local')
  assert.equal(calls, 1)
  assert.equal(getPaintedSource(), 'local')
  setPaintedSource('local')
  assert.equal(calls, 1, 'an equal write is not a change')
  setPaintedSource('remote-1')
  assert.equal(calls, 2)
  off()
  setPaintedSource('local')
  assert.equal(calls, 2, 'the unsubscribed listener must not fire')
})

test('reset clears the fact and every listener (node suites share one module)', () => {
  let calls = 0
  subscribePaintedSource(() => { calls += 1 })
  setPaintedSource('local')
  resetPaintedSourceForTests()
  assert.equal(getPaintedSource(), undefined)
  setPaintedSource('local')
  assert.equal(calls, 0, 'reset drops the previous listeners')
})

test('one throwing subscriber cannot starve the others (per-listener isolation)', () => {
  // 页面级 store 的消费者可能包含第三方插件（同一 vite 共享 chunk），一个第三方
  // 订阅者抛错不得中断后续订阅者——否则后面的壳永远收不到 painted 边沿（侧栏永久冻结）。
  resetPaintedSourceForTests()
  const seen: string[] = []
  const errors: unknown[] = []
  const originalError = console.error
  console.error = (...args: unknown[]) => { errors.push(args) }
  try {
    subscribePaintedSource(() => { throw new Error('subscriber boom') })
    subscribePaintedSource(() => { seen.push(getPaintedSource() ?? 'none') })
    assert.doesNotThrow(() => setPaintedSource('remote-a'))
    assert.deepEqual(seen, ['remote-a'], 'the later subscriber still receives the edge')
    assert.equal(errors.length, 1, 'the throw is reported once, not swallowed silently')
  } finally {
    console.error = originalError
    resetPaintedSourceForTests()
  }
})

test('input owner hands off adapters and tears down once on disposal', () => {
  resetPaintedSourceForTests()
  const events: string[] = []
  const bind = (id: string) => bindPaintedSource(id, () => {
    events.push('attach:' + id)
    return () => { events.push('detach:' + id) }
  })
  const first = bind('first')
  const second = bind('second')
  assert.deepEqual(events, [])
  setPaintedSource('first')
  setPaintedSource('second')
  second()
  first()
  assert.deepEqual(events, ['attach:first', 'detach:first', 'attach:second', 'detach:second'])
})
