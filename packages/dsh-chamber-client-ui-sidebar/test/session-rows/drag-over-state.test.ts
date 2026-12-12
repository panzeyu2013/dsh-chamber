/**
 * dragOverState：侧栏拖拽生命周期共用的「over 目标」
 * 推进。不变量：目标未变时返回**原对象**（避免无变化的 state churn）。
 *
 * Run directly: node packages/dsh-chamber-client-ui-sidebar/test/session-rows/drag-over-state.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dragOverState } from '../../src/client/sidebar-drag.ts'

type Carrier = { over: { id: string; half: 'before' | 'after' } | null; extra?: string }

test('目标未变时返回原对象（不制造 state churn）', () => {
  const current: Carrier = { over: { id: 'a', half: 'before' } }
  assert.equal(dragOverState(current, { id: 'a', half: 'before' }), current)
  assert.equal(dragOverState(current, { id: 'a', half: 'before' }), current)
})

test('id 或 half 变化时换新对象，其余字段保留', () => {
  const current: Carrier = { over: { id: 'a', half: 'before' }, extra: 'keep' }
  const flipped = dragOverState(current, { id: 'a', half: 'after' })
  assert.notEqual(flipped, current)
  assert.deepEqual(flipped, { over: { id: 'a', half: 'after' }, extra: 'keep' })
  assert.deepEqual(dragOverState(current, { id: 'b', half: 'before' }), { over: { id: 'b', half: 'before' }, extra: 'keep' })
})

test('拒绝的落点清除 marker，已清除的 marker 保持原对象', () => {
  const current: Carrier = { over: { id: 'a', half: 'before' } }
  const cleared = dragOverState(current, null)
  assert.deepEqual(cleared, { over: null })
  assert.equal(dragOverState(cleared, null), cleared)
})

test('over 为 null 的当前态被填充', () => {
  const current: Carrier = { over: null }
  assert.deepEqual(dragOverState(current, { id: 'a', half: 'after' }), { over: { id: 'a', half: 'after' } })
})
