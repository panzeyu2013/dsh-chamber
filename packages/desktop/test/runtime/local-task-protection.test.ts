import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { PlaneHandle } from '@dsh-chamber/control-plane'
import { LOCAL_TASK_DRAIN_TIMEOUT_MS, type LocalTaskAction, type LocalTaskRequest } from '@dsh-chamber/dsh-chamber-wire/local-task-protection'
import { createLocalTaskProtection } from '../../local-task-protection.ts'

function fixture(beforeReply: (action: LocalTaskAction) => void = () => {}) {
  const events: Array<LocalTaskAction | 'stop'> = []
  const host = {
    activeTasks: false,
    scheduledTasks: false,
    exitedWithoutForce: true,
  }
  const endpoint = new EventEmitter()
  const child = Object.assign(endpoint, {
    connected: true,
    send(message: LocalTaskRequest, callback: (error: Error | null) => void) {
      events.push(message.action)
      queueMicrotask(() => {
        beforeReply(message.action)
        callback(null)
        const includesReminders = message.action === 'quit' || message.action === 'lock-quit'
        endpoint.emit('message', { ...message, facts: {
          activeTasks: host.activeTasks,
          scheduledTasks: includesReminders && host.scheduledTasks,
        } })
      })
    },
  })
  let currentHost: PlaneHandle['localHostIpc'] = {
    child: child as unknown as ChildProcess,
    get exitedWithoutForce() { return host.exitedWithoutForce },
  }
  let localProcessAlive = true
  const protection = createLocalTaskProtection(() => ({
    localWritersQuiescent: true,
    connectionState: 'ready',
    get localHostIpc() { return currentHost },
    get localProcessAlive() { return localProcessAlive },
    async stopLocal() {
      assert.equal(protection.preparing, true, 'local respawn must be fenced during stop')
      events.push('stop')
      child.connected = false
      currentHost = null
      localProcessAlive = false
    },
  }) as PlaneHandle)
  return { protection, host, events, detach: () => { currentHost = null } }
}

test('quit reads live tasks and scheduled reminders without taking the install lock', async () => {
  const { protection, host, events } = fixture()
  host.scheduledTasks = true
  assert.deepEqual(await protection.inspect('quit', false), { activeTasks: false, scheduledTasks: true })
  assert.deepEqual(events, ['quit'])
})

test('new work after confirmation refuses the install, releases admission and permits a retry', async () => {
  const { protection, host, events } = fixture()
  const idle = await protection.inspect('inspect', true)
  assert.ok(idle.installToken)
  host.activeTasks = true
  await assert.rejects(protection.prepare(idle.installToken), /update-tasks-changed/)
  assert.deepEqual(events, ['inspect', 'lock', 'unlock'])
  assert.equal(protection.preparing, false)

  const busy = await protection.inspect('inspect', true)
  assert.ok(busy.activeTasks && busy.installToken)
  await protection.prepare(busy.installToken)
  assert.deepEqual(events, ['inspect', 'lock', 'unlock', 'inspect', 'lock', 'stop'])
})

test('a live host with an unavailable or replaced channel cannot be treated as idle', async () => {
  const { protection, events, detach } = fixture()
  const before = await protection.inspect('inspect', true)
  assert.ok(before.installToken)
  detach()
  await assert.rejects(protection.prepare(before.installToken), /update-tasks-unavailable/)
  await assert.rejects(protection.inspect('quit', false), /update-tasks-unavailable/)
  assert.deepEqual(events, ['inspect'])
})

test('quit with a staged update refuses a reminder armed after the quit inspection', async () => {
  const { protection, host, events } = fixture()
  const before = await protection.inspect('quit', true)
  assert.ok(before.installToken && !before.scheduledTasks)
  host.scheduledTasks = true
  await assert.rejects(protection.prepare(before.installToken), /update-tasks-changed/)
  assert.deepEqual(events, ['quit', 'lock-quit', 'unlock'])
  assert.equal(protection.preparing, false)
})

test('a late lock reply cannot authorize stopping the host even if the IPC callback runs first', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { protection, events } = fixture(action => {
    if (action === 'lock') now += LOCAL_TASK_DRAIN_TIMEOUT_MS + 1
  })
  const before = await protection.inspect('inspect', true)
  assert.ok(before.installToken)
  await assert.rejects(protection.prepare(before.installToken), /update-tasks-unavailable/)
  assert.deepEqual(events, ['inspect', 'lock', 'unlock'])
  assert.equal(protection.preparing, false)
})

test('a completed process-group stop still refuses installation after a forced exit', async () => {
  const { protection, host, events } = fixture()
  const before = await protection.inspect('inspect', true)
  assert.ok(before.installToken)
  host.exitedWithoutForce = false
  await assert.rejects(protection.prepare(before.installToken), /update-tasks-stop-failed/)
  assert.deepEqual(events, ['inspect', 'lock', 'stop'])
  assert.equal(protection.preparing, false)
})
