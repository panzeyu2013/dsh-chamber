import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { PlaneHandle } from '@dsh-chamber/control-plane'
import {
  LOCAL_HOST_SHUTDOWN_TIMEOUT_MS,
  LOCAL_TASK_DRAIN_TIMEOUT_MS,
  type LocalTaskAction,
  type LocalTaskRequest,
} from '@dsh-chamber/dsh-chamber-wire/local-task-protection'
import { createLocalTaskProtection } from '../../local-task-protection.ts'

function fixture(beforeReply: (action: LocalTaskAction) => void = () => {}) {
  const events: Array<LocalTaskAction | 'stop' | 'start'> = []
  const host = {
    activeTasks: false,
    scheduledTasks: false,
    canShutdown: true,
    forced: false,
    stopUnproven: false,
    concurrentStop: false,
    ack: 'normal' as 'normal' | 'missing' | 'wrong-id' | 'wrong-lease' | 'after-exit',
    exitEvent: 'immediate' as 'immediate' | 'delayed' | 'missing',
    exitCode: 0,
    start: async () => {},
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
        if (message.action === 'shutdown') {
          const reply = { ...message, action: 'shutdown-complete' }
          if (host.ack === 'wrong-id') reply.id = 'old'
          if (host.ack === 'wrong-lease') reply.lease = 'stale'
          const exit = () => {
            child.exitCode = host.exitCode
            child.emit('exit', child.exitCode, null)
          }
          if (host.ack === 'after-exit') exit()
          if (host.ack !== 'missing') child.emit('message', reply)
          child.connected = false
          child.emit('disconnect')
          if (host.exitEvent === 'delayed') setImmediate(exit)
          else if (host.exitEvent === 'immediate' && host.ack !== 'after-exit') exit()
          return
        }
        const includesReminders = message.action === 'quit' || message.action === 'lock-quit'
        endpoint.emit('message', { ...message, canShutdown: host.canShutdown, facts: {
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
  let state = 'ready'
  const transitions = new EventEmitter()
  const plane = {
    localWritersQuiescent: true,
    get connectionState() { return state },
    get localHostIpc() { return currentHost },
    get localProcessAlive() { return state === 'ready' },
    onLocalStateChange(listener) {
      transitions.on('state', listener)
      return () => { transitions.off('state', listener) }
    },
    async stopLocal(mode) {
      assert.equal(protection.preparing, true, 'local respawn must be fenced during stop')
      events.push('stop')
      if (host.stopUnproven) throw new Error('writer quiescence unknown')
      if (currentHost && mode && mode !== 'normal' && !host.concurrentStop) {
        assert.equal(mode.graceMs, LOCAL_HOST_SHUTDOWN_TIMEOUT_MS)
        mode.requestShutdown(currentHost.child)
      }
      currentHost = null
      state = 'stopped'
    },
    async startLocal() {
      assert.equal(protection.preparing, false, 'restoration must pass the normal start gate')
      events.push('start')
      await host.start()
      state = 'ready'
    },
  } as PlaneHandle
  let owner: PlaneHandle | null = plane
  const protection = createLocalTaskProtection(() => owner)
  return {
    protection, host, child, events, transitions,
    detach: () => { currentHost = null },
    alreadyStopped: () => { currentHost = null; state = 'stopped' },
    shutdown: () => { owner = null },
  }
}

test('quit reads live tasks and scheduled reminders without taking the install lock', async () => {
  const { protection, host, events } = fixture()
  host.scheduledTasks = true
  assert.deepEqual(await protection.inspect('quit', false), { activeTasks: false, scheduledTasks: true })
  assert.deepEqual(events, ['quit'])
})

test('cancel clears a matching pending inspection token; the cancelled token cannot prepare', async () => {
  const { protection } = fixture()
  const inspection = await protection.inspect('inspect', true)
  assert.ok(inspection.installToken)
  protection.cancel(inspection.installToken!)
  await assert.rejects(protection.prepare(inspection.installToken!), /update-tasks-unavailable/u)
  const next = await protection.inspect('inspect', true)
  assert.ok(next.installToken)
  assert.notEqual(next.installToken, inspection.installToken)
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
  assert.deepEqual(events, ['inspect', 'lock', 'unlock', 'inspect', 'lock', 'stop', 'shutdown'])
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
  assert.deepEqual(events, ['inspect', 'lock', 'stop', 'shutdown'])
})

test('a buffered completion receipt can follow exit before disconnect', async () => {
  const { protection, host, child } = fixture()
  host.ack = 'after-exit'
  const { installToken } = await protection.inspect('quit', true)
  await protection.prepare(installToken!)
  assert.equal(child.listenerCount('message'), 0)
  assert.equal(child.listenerCount('disconnect'), 0)
})

test('a legacy host without graceful shutdown support is unlocked before any stop', async () => {
  const { protection, host, events } = fixture()
  host.canShutdown = false
  const { installToken } = await protection.inspect('inspect', true)
  await assert.rejects(protection.prepare(installToken!), /update-tasks-unavailable/)
  assert.deepEqual(events, ['inspect', 'lock', 'unlock'])
})

for (const ack of ['missing', 'wrong-id', 'wrong-lease'] as const) {
  test(`exit 0 with ${ack} receipt refuses handoff and restores the stopped generation once`, async () => {
    const { protection, host, child, events } = fixture()
    host.ack = ack
    const { installToken } = await protection.inspect('quit', true)
    await assert.rejects(protection.prepare(installToken!), /update-tasks-stop-failed/)
    assert.equal(child.exitCode, 0)
    protection.cancel(installToken!)
    await assert.rejects(protection.prepare(installToken!), /update-tasks-unavailable/)
    assert.deepEqual(events, ['quit', 'lock-quit', 'stop', 'shutdown', 'start'])
    assert.equal(child.listenerCount('message'), 0)
    assert.equal(child.listenerCount('exit'), 0)
    assert.equal(protection.preparing, false)
  })
}

test('a delayed nonzero exit refuses installation and another inspection waits for restoration', async () => {
  const { protection, host, events } = fixture()
  host.exitEvent = 'delayed'
  host.exitCode = 1
  let finishStart!: () => void
  host.start = () => new Promise<void>(resolve => { finishStart = resolve })
  const { installToken } = await protection.inspect('inspect', true)
  await assert.rejects(protection.prepare(installToken!), /update-tasks-stop-failed/)
  await assert.rejects(protection.inspect('inspect', true), /update-tasks-unavailable/)
  assert.deepEqual(events, ['inspect', 'lock', 'stop', 'shutdown', 'start'])
  finishStart()
  await tick()
})

test('missing exit evidence refuses handoff at the deadline and detaches the exit listener', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { protection, host, child, events } = fixture()
  host.exitEvent = 'missing'
  const { installToken } = await protection.inspect('inspect', true)
  const result = assert.rejects(protection.prepare(installToken!), /update-tasks-stop-failed/)
  await tick()
  assert.equal(child.listenerCount('exit'), 1)
  t.mock.timers.tick(LOCAL_HOST_SHUTDOWN_TIMEOUT_MS)
  await result
  assert.equal(child.listenerCount('exit'), 0)
  assert.equal(protection.preparing, false)
  assert.equal(events.at(-1), 'start')
})

test('an overdue shutdown receipt cannot win a race with an overdue timer', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { protection } = fixture(action => {
    if (action === 'shutdown') now += LOCAL_HOST_SHUTDOWN_TIMEOUT_MS + 1
  })
  const { installToken } = await protection.inspect('inspect', true)
  await assert.rejects(protection.prepare(installToken!), /update-tasks-stop-failed/)
})

test('an unproven stop releases the host lock and never starts a second writer', async () => {
  const { protection, host, events } = fixture()
  host.stopUnproven = true
  const { installToken } = await protection.inspect('inspect', true)
  await assert.rejects(protection.prepare(installToken!), /update-tasks-stop-unproven/)
  protection.cancel(installToken!)
  assert.deepEqual(events, ['inspect', 'lock', 'stop', 'unlock'])
  assert.equal(protection.preparing, false)
})

test('a receipt cannot authorize handoff after escalation', async () => {
  const { protection, host, events } = fixture()
  host.forced = true
  const { installToken } = await protection.inspect('inspect', true)
  await assert.rejects(protection.prepare(installToken!), /update-tasks-stop-failed/)
  assert.equal(events.at(-1), 'start')
})

test('joining another caller’s stop neither authorizes installation nor reverses that stop', async () => {
  const { protection, host, events } = fixture()
  host.concurrentStop = true
  const { installToken } = await protection.inspect('inspect', true)
  await assert.rejects(protection.prepare(installToken!), /update-tasks-unavailable/)
  assert.deepEqual(events, ['inspect', 'lock', 'stop'])
})

test('only the matching installation cancellation can restore the host during handoff', async () => {
  const { protection, events } = fixture()
  const { installToken } = await protection.inspect('inspect', true)
  await protection.prepare(installToken!)
  protection.cancel('previous-attempt')
  assert.equal(protection.preparing, true)
  protection.cancel(installToken!)
  protection.cancel(installToken!)
  assert.equal(protection.preparing, false)
  assert.deepEqual(events, ['inspect', 'lock', 'stop', 'shutdown', 'start'])
})

test('cancellation during drain unlocks, during disposal waits for proof and restores', async () => {
  for (const step of ['lock', 'shutdown']) {
    const { protection, events } = fixture(action => {
      if (action === step) protection.cancel(installToken!)
    })
    const { installToken } = await protection.inspect('inspect', true)
    await assert.rejects(protection.prepare(installToken!), /update-tasks-unavailable/)
    assert.deepEqual(events, step === 'lock' ? ['inspect', 'lock', 'unlock'] : ['inspect', 'lock', 'stop', 'shutdown', 'start'])
  }
})

test('an abort delayed past the handoff window can still recover the same stopped instance', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { protection, events, transitions } = fixture()
  const { installToken } = await protection.inspect('inspect', true)
  await protection.prepare(installToken!)
  t.mock.timers.tick(5_001)
  assert.equal(protection.preparing, false)
  assert.equal(events.at(-1), 'shutdown')
  protection.cancel(installToken!)
  assert.equal(events.at(-1), 'start')
  assert.equal(transitions.listenerCount('state'), 0)
})

test('a stale abort cannot reverse a later start/stop or supersede a new inspection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const replacement of ['new-generation', 'inspected']) {
    const { protection, events, transitions } = fixture()
    const { installToken } = await protection.inspect('inspect', true)
    await protection.prepare(installToken!)
    t.mock.timers.tick(5_001)
    if (replacement === 'new-generation') {
      transitions.emit('state', { status: 'starting' })
      transitions.emit('state', { status: 'stopped' })
    } else {
      await protection.inspect('quit', true)
    }
    protection.cancel(installToken!)
    assert.equal(transitions.listenerCount('state'), 0)
    assert.ok(!events.includes('start'))
  }
})

test('no restoration for an idle instance or a quitting sidecar', async () => {
  for (const reason of ['idle', 'quitting']) {
    const { protection, events, alreadyStopped, shutdown } = fixture()
    if (reason === 'idle') alreadyStopped()
    const { installToken } = await protection.inspect('inspect', true)
    await protection.prepare(installToken!)
    if (reason === 'quitting') shutdown()
    protection.cancel(installToken!)
    assert.ok(!events.includes('start'))
    assert.equal(protection.preparing, false)
  }
})
