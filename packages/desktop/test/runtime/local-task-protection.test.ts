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
    forced: false,
    stopUnproven: false,
    exitEvent: 'immediate' as 'immediate' | 'delayed' | 'missing',
    exitCode: 0,
  }
  const endpoint = new EventEmitter()
  const child = Object.assign(endpoint, {
    connected: true,
    exitCode: null as number | null,
    signalCode: null,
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
    get exitedWithoutForce() { return child.exitCode === 0 && !host.forced },
  }
  let localProcessAlive = true
  const protection = createLocalTaskProtection(() => ({
    localWritersQuiescent: true,
    connectionState: 'ready',
    get localHostIpc() { return currentHost },
    get localProcessAlive() { return localProcessAlive },
    async stopLocal(mode) {
      assert.equal(protection.preparing, true, 'local respawn must be fenced during stop')
      assert.equal(mode, currentHost === null ? 'normal' : 'protected')
      events.push('stop')
      if (host.stopUnproven) throw new Error('writer quiescence unknown')
      if (currentHost === null) return
      child.connected = false
      currentHost = null
      localProcessAlive = false
      const exit = () => {
        child.exitCode = host.exitCode
        child.emit('exit', child.exitCode, null)
      }
      if (host.exitEvent === 'delayed') setImmediate(exit)
      else if (host.exitEvent === 'immediate') exit()
    },
  }) as PlaneHandle)
  return { protection, host, child, events, detach: () => { currentHost = null } }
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

test('the inspected generation can report its clean exit after process-group disappearance', async () => {
  const { protection, host, child, events } = fixture()
  host.exitEvent = 'delayed'
  const before = await protection.inspect('inspect', true)
  assert.ok(before.installToken)
  const { expiresAt } = await protection.prepare(before.installToken)
  assert.equal(child.exitCode, 0)
  assert.equal(child.listenerCount('exit'), 0)
  assert.ok(expiresAt > Date.now())
  assert.equal(protection.preparing, true)
  assert.deepEqual(events, ['inspect', 'lock', 'stop'])
})

test('a delayed nonzero exit still refuses handoff and a fresh check can retry with the host stopped', async () => {
  const { protection, host, child, events } = fixture()
  host.exitEvent = 'delayed'
  host.exitCode = 1
  const before = await protection.inspect('quit', true)
  assert.ok(before.installToken)
  await assert.rejects(protection.prepare(before.installToken), /update-tasks-stop-failed/)
  assert.equal(child.exitCode, 1)
  assert.equal(protection.preparing, false)
  await assert.rejects(protection.prepare(before.installToken), /update-tasks-unavailable/)
  const retry = await protection.inspect('quit', true)
  assert.ok(retry.installToken)
  await protection.prepare(retry.installToken)
  assert.deepEqual(events, ['quit', 'lock-quit', 'stop', 'stop'])
})

test('missing exit evidence refuses handoff at the deadline and detaches the exit listener', async t => {
  const { protection, host, child } = fixture()
  host.exitEvent = 'missing'
  const before = await protection.inspect('inspect', true)
  assert.ok(before.installToken)
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => {
    queueMicrotask(() => deadline.abort())
    return deadline.signal
  })
  await assert.rejects(protection.prepare(before.installToken), /update-tasks-stop-failed/)
  assert.ok(deadline.signal.aborted)
  assert.equal(child.listenerCount('exit'), 0)
  assert.equal(protection.preparing, false)
})

test('an unproven stop reports the writer risk and releases the live host admission lock', async () => {
  const { protection, host, events } = fixture()
  host.stopUnproven = true
  const before = await protection.inspect('inspect', true)
  assert.ok(before.installToken)
  await assert.rejects(protection.prepare(before.installToken), /update-tasks-stop-unproven/)
  assert.deepEqual(events, ['inspect', 'lock', 'stop', 'unlock'])
  assert.equal(protection.preparing, false)
})

test('a completed process-group stop still refuses installation after a forced exit', async () => {
  const { protection, host, events } = fixture()
  const before = await protection.inspect('inspect', true)
  assert.ok(before.installToken)
  host.forced = true
  await assert.rejects(protection.prepare(before.installToken), /update-tasks-stop-failed/)
  assert.deepEqual(events, ['inspect', 'lock', 'stop'])
  assert.equal(protection.preparing, false)
})
