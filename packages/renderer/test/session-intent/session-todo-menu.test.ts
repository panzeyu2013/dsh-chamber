import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChamberServerAggregate, InstanceRuntimeReport } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { SIDEBAR_TODO_PREFS_DEFAULTS } from '@dsh-chamber/dsh-chamber-client-core/todo-prefs'
import { hasSessionTodoMenuTarget, projectSessionTodoMenu } from '../../src/session-todo-menu.ts'

const defaults = SIDEBAR_TODO_PREFS_DEFAULTS

function source(id: string, sessions: InstanceRuntimeReport['sessions'], current?: string): ChamberServerAggregate {
  return {
    id,
    sourceFingerprint: id === 'local' ? 'local' : 'a'.repeat(64),
    kind: id === 'local' ? 'local' : 'dsh',
    transport: id === 'local' ? 'local' : 'ssh',
    label: id === 'local' ? 'Local' : 'Remote',
    connected: true,
    phase: 'ready',
    updatedAt: 0,
    runtime: { current, sessions, reportedAt: 0 },
    workspaces: [{
      id: 'workspace', title: 'Workspace',
      sessions: Object.keys(sessions).map(id => ({ id, title: 'Session ' + id, displayTitle: 'Session ' + id })),
    }],
  }
}

test('bounded menu text preserves whole Unicode characters', () => {
  const local = source('local', { current: { pending: 'question' } })
  local.label = 'a'.repeat(127) + '😀'
  local.workspaces[0]!.sessions[0]!.displayTitle = 'b'.repeat(255) + '😀'
  const item = projectSessionTodoMenu([local], { enabled: true, onAsk: true, onRequest: true, onComplete: true }, undefined).items[0]
  assert.equal(item?.sourceLabel, 'a'.repeat(127))
  assert.equal(item?.title, 'b'.repeat(255))
})

test('the background menu includes the active session, with waiting sessions before completed ones', () => {
  const local = source('local', { finished: { completed: true }, active: { pending: 'question' } }, 'active')
  const remote = source('dsh-remote', { waiting: { pending: 'plan-review' } })
  assert.deepEqual(projectSessionTodoMenu([local, remote], defaults, 'local').items.map(row => row.sessionId),
    ['waiting', 'finished'])
  const hidden = projectSessionTodoMenu([local, remote], defaults, undefined)
  assert.deepEqual(hidden.items.map(row => row.sessionId), ['active', 'waiting', 'finished'])
  assert.equal(hidden.items[1]?.sourceFingerprint, remote.sourceFingerprint)
})

test('the native snapshot carries only eight entries and obeys the shared to-do settings', () => {
  const sessions = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [
    'pending-' + index, { pending: 'approval' as const },
  ]))
  const local = source('local', sessions)
  const snapshot = projectSessionTodoMenu([local], defaults, undefined)
  assert.equal(snapshot.items.length, 8)
  assert.equal(snapshot.remaining, 2)
  assert.deepEqual(projectSessionTodoMenu([local], { ...defaults, onRequest: false }, undefined),
    { items: [], remaining: 0 })
  assert.deepEqual(projectSessionTodoMenu([local], { ...defaults, enabled: false }, undefined),
    { items: [], remaining: 0 })
})

test('a selected menu item cannot reopen a replaced source or an archived session', () => {
  const remote = source('dsh-remote', { same: { pending: 'approval' } })
  const target = { sourceId: remote.id, sourceFingerprint: remote.sourceFingerprint, sessionId: 'same' }
  assert.equal(hasSessionTodoMenuTarget([remote], target), true)
  assert.equal(hasSessionTodoMenuTarget([{ ...remote, sourceFingerprint: 'b'.repeat(64) }], target), false)
  remote.workspaces[0]!.sessions[0]!.archived = true
  assert.equal(hasSessionTodoMenuTarget([remote], target), false)
})

test('foreground and source order changes reuse published todo facts without scanning session rows', () => {
  const visits = [0, 0]
  function tracked(index: number, id: string, read: string) {
    const instance = source(id, {
      pending: { pending: 'question' }, finished: { completed: true }, approved: { pending: 'approval' },
    }, read)
    const sessions = instance.runtime!.sessions
    Object.defineProperty(instance.runtime!, 'sessions', {
      get() { visits[index]++; return sessions },
    })
    return instance
  }
  const local = tracked(0, 'local', 'pending')
  const remote = tracked(1, 'remote', 'approved')
  const display = (servers: ChamberServerAggregate[], reading?: string) =>
    projectSessionTodoMenu(servers, defaults, reading).items.map(row => row.sourceId + '/' + row.sessionId)
  assert.deepEqual(display([local, remote], 'local'), [
    'local/approved', 'remote/pending', 'remote/approved', 'local/finished', 'remote/finished',
  ])
  const first = [...visits]
  assert.ok(first.every(n => n > 0))
  assert.equal(display([local, remote]).length, 6)
  assert.deepEqual(display([remote, local], 'remote'), [
    'remote/pending', 'local/pending', 'local/approved', 'remote/finished', 'local/finished',
  ])
  assert.deepEqual(visits, first, 'only foreground or source order changed')
  const replacement = tracked(1, 'remote', 'pending')
  replacement.sourceFingerprint = 'b'.repeat(64)
  const item = projectSessionTodoMenu([replacement, local], defaults, 'remote').items[0]
  assert.equal(item?.sourceFingerprint, replacement.sourceFingerprint)
  assert.equal(item?.sessionId, 'approved')
  assert.equal(visits[0], first[0])
  assert.ok(visits[1] > first[1])
})

test('the visible cap is filled after excluding the attended row without losing overflow', () => {
  const sessions = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
    String(i), i < 4 ? { pending: 'question' as const } : { completed: true },
  ]))
  const local = source('local', sessions, '2')
  const remote = source('remote', { pending: { pending: 'approval' } })
  const servers = [local, remote]
  const result = projectSessionTodoMenu(servers, defaults, 'local')
  assert.deepEqual(result.items.map(row => row.sessionId), ['0', '1', '3', 'pending', '4', '5', '6', '7'])
  assert.equal(result.remaining, 4)
  assert.equal(projectSessionTodoMenu(servers, defaults, undefined).remaining, 5)
  const changed = projectSessionTodoMenu(servers, { ...defaults, onAsk: false }, 'local')
  assert.equal(changed.items[0]?.sessionId, 'pending')
  assert.equal(changed.remaining, 1)
  assert.deepEqual(projectSessionTodoMenu(servers, defaults, 'local'), result)
})
