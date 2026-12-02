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
