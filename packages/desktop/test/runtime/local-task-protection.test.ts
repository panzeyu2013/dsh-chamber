import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { PlaneHandle } from '@dsh-chamber/control-plane'
import {
  isLocalTaskFacts,
  LOCAL_HOST_SHUTDOWN_TIMEOUT_MS,
  LOCAL_TASK_DRAIN_TIMEOUT_MS,
  type LocalTaskAction,
  type LocalTaskRequest,
} from '@dsh-chamber/dsh-chamber-wire/local-task-protection'
import {
  isLocalFileDragResourceCancel,
  isLocalFileDragResourceRequest,
  LOCAL_FILE_DRAG_RESOURCE as WIRE_LOCAL_FILE_DRAG_RESOURCE,
  LOCAL_FILE_DRAG_RESOURCE_ERROR,
  LOCAL_FILE_DRAG_RESOURCE_HOST_TIMEOUT_MS,
  parseLocalFileDragAddress,
  type LocalFileDragResourceReply,
} from '@dsh-chamber/dsh-chamber-wire/local-file-drag-resource'

// Wire keeps only production-consumed runtime exports; this literal mirrors the cancel
// frame name so the cancel guard remains lockstep-tested without a dead wire export.
const WIRE_LOCAL_FILE_DRAG_RESOURCE_CANCEL = 'dsh-chamber:local-file-drag-resource-cancel'
import { LOCAL_TASK_INSPECTION_TIMEOUT_MS, createLocalTaskProtection } from '../../local-task-protection.ts'
import {
  LOCAL_FILE_DRAG_RESOURCE,
  LOCAL_FILE_DRAG_RESOURCE_CANCEL,
  LOCAL_FILE_DRAG_RESOURCE_CONTROL_TIMEOUT_MS,
  LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID,
  parseDragResourceAddress,
  parseFileDragRequest,
  requestLocalHostFileDragResource,
  resolveBorrowableDragResource,
  type LocalFileDragHost,
} from '../../file-drag.ts'
import {
  installLocalFileDragResource,
  localDragResource,
  type LocalFileDragResourceChannel,
} from '../../../dsh-chamber-seed-client-graph/src/local-file-drag-resource.ts'

// The wire accepts only already-folded booleans; the seed folds the upstream
// 'session' | 'background' | null result in
// packages/dsh-chamber-seed-client-graph/src/local-task-protection.ts and the
// fork integration in test/runtime/local-profile-recovery.test.ts exercises that mapping.
test('wire task facts reject the upstream update-task tri-state', () => {
  assert.equal(isLocalTaskFacts({ activeTasks: true, scheduledTasks: false }), true)
  assert.equal(isLocalTaskFacts({ activeTasks: 'session', scheduledTasks: false }), false)
  assert.equal(isLocalTaskFacts({ activeTasks: 'background', scheduledTasks: false }), false)
  assert.equal(isLocalTaskFacts({ activeTasks: null, scheduledTasks: false }), false)
})

function fixture(beforeReply: (action: LocalTaskAction) => void = () => {}) {
  const events: Array<LocalTaskAction | 'stop' | 'start'> = []
  const host = {
    activeTasks: false,
    scheduledTasks: false,
    canShutdown: true,
    forced: false,
    stopUnproven: false,
    concurrentStop: false,
    mute: false,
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
        if (host.mute) return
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
  const startLocalArgs: unknown[][] = []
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
      assert.deepEqual(protection.canStartLocal(() => assert.fail('runtime gate called while stopping')), {
        ok: false, reason: 'update-installing', cause: 'local-busy', retryable: false,
      })
      events.push('stop')
      if (host.stopUnproven) throw new Error('writer quiescence unknown')
      if (currentHost && mode && mode !== 'normal' && !host.concurrentStop) {
        assert.equal(mode.graceMs, LOCAL_HOST_SHUTDOWN_TIMEOUT_MS)
        mode.requestShutdown(currentHost.child)
      }
      currentHost = null
      state = 'stopped'
    },
    async startLocal(...args: unknown[]) {
      startLocalArgs.push(args)
      assert.equal(protection.preparing, false, 'restoration must pass the normal start gate')
      events.push('start')
      await host.start()
      state = 'ready'
    },
  } as PlaneHandle
  let owner: PlaneHandle | null = plane
  const protection = createLocalTaskProtection(() => owner)
  return {
    protection, host, child, events, transitions, startLocalArgs,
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

test('quit task inspection uses the shared 2 second timeout (Swift/upstream alignment)', async t => {
  assert.equal(LOCAL_TASK_INSPECTION_TIMEOUT_MS, 2_000)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { protection, host } = fixture()
  host.mute = true
  let settled = false
  const inspected = protection.inspect('quit', false).then(
    () => { settled = true; return 'resolved' as const },
    (error: unknown) => { settled = true; throw error },
  )
  await tick()
  assert.equal(settled, false)
  t.mock.timers.tick(LOCAL_TASK_INSPECTION_TIMEOUT_MS - 1)
  await tick()
  assert.equal(settled, false, 'the 1.5s edge no longer times out the inspection')
  t.mock.timers.tick(1)
  await assert.rejects(inspected, /update-tasks-unavailable/u)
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
  test(`exit 0 with ${ack} receipt refuses handoff and restores the stopped generation once`, async t => {
    const warn = t.mock.method(console, 'warn', () => {})
    const { protection, host, child, events } = fixture()
    host.ack = ack
    const { installToken } = await protection.inspect('quit', true)
    await assert.rejects(protection.prepare(installToken!), /update-tasks-stop-failed/)
    assert.equal(child.exitCode, 0)
    assert.equal(warn.mock.callCount(), 1)
    assert.match(warn.mock.calls[0]!.arguments[0],
      /^\[sidecar\] update-tasks-stop-failed elapsedMs=\d+ receipt=false exitCode=0 signal=null exitedWithoutForce=true$/)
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

test('a claimed Electron install keeps the spawn gate closed through a slow quit until abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { protection, events } = fixture()
  const gate = () => protection.canStartLocal(() => ({ ok: true }))
  assert.deepEqual(gate(), { ok: true })
  const { installToken } = await protection.inspect('inspect', true)
  await protection.prepare(installToken!)
  assert.deepEqual(gate(), { ok: false, reason: 'update-installing', cause: 'local-busy', retryable: false })
  assert.throws(() => protection.claimHandoff('wrong-token'), /update-tasks-unavailable/)
  protection.claimHandoff(installToken!)
  t.mock.timers.tick(5_001)
  assert.equal(protection.handoffClaimed, true)
  assert.deepEqual(gate(), { ok: false, reason: 'update-installing', cause: 'local-busy', retryable: false })
  protection.cancel(installToken!)
  assert.equal(protection.handoffClaimed, false)
  assert.deepEqual(gate(), { ok: true })
  assert.equal(events.at(-1), 'start')
})

test('an expired or superseded install cannot authorize the next local generation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  for (const expire of [false, true]) {
    const { protection, transitions, alreadyStopped } = fixture()
    alreadyStopped()
    const { installToken } = await protection.inspect('quit', true)
    const { expiresAt } = await protection.prepare(installToken!)
    if (expire) t.mock.timers.setTime(expiresAt)
    else {
      protection.claimHandoff(installToken!)
      transitions.emit('state', { status: 'starting' })
    }
    assert.equal(protection.handoffClaimed, false)
    assert.throws(() => protection.claimHandoff(installToken!), /update-tasks-unavailable/)
    protection.cancel(installToken!)
    assert.deepEqual(protection.canStartLocal(() => ({ ok: false, reason: 'runtime' })), { ok: false, reason: 'runtime' })
  }
})

test('only the matching installation cancellation can restore the host during handoff', async () => {
  const { protection, events, startLocalArgs } = fixture()
  const { installToken } = await protection.inspect('inspect', true)
  await protection.prepare(installToken!)
  protection.cancel('previous-attempt')
  assert.equal(protection.preparing, true)
  protection.cancel(installToken!)
  protection.cancel(installToken!)
  assert.equal(protection.preparing, false)
  assert.deepEqual(events, ['inspect', 'lock', 'stop', 'shutdown', 'start'])
  assert.deepEqual(startLocalArgs, [[]], 'restore uses the public start without internal fromRuntime bypass')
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

type FileDragMessage = { type?: unknown; id?: unknown; address?: unknown; sourceId?: unknown; resource?: unknown; error?: unknown }

function fileDragChild() {
  const endpoint = new EventEmitter()
  const sent: unknown[] = []
  let onSend: ((message: FileDragMessage) => void) | undefined
  const child = Object.assign(endpoint, {
    connected: true,
    send(message: unknown, callback: (error: Error | null) => void) {
      sent.push(message)
      callback(null)
      onSend?.(message as FileDragMessage)
      return true
    },
  })
  return {
    child,
    endpoint,
    sent,
    onSend(handler: (message: FileDragMessage) => void) { onSend = handler },
  }
}

test('wire local file-drag-resource guards and parser stay locked to desktop main-safe literals', () => {
  assert.equal(WIRE_LOCAL_FILE_DRAG_RESOURCE, LOCAL_FILE_DRAG_RESOURCE)
  assert.equal(WIRE_LOCAL_FILE_DRAG_RESOURCE_CANCEL, LOCAL_FILE_DRAG_RESOURCE_CANCEL)
  assert.equal(LOCAL_FILE_DRAG_RESOURCE_ERROR, 'File drag resource unavailable')
  assert.equal(LOCAL_FILE_DRAG_RESOURCE_HOST_TIMEOUT_MS, 10_000)
  assert.equal(LOCAL_FILE_DRAG_RESOURCE_CONTROL_TIMEOUT_MS, 12_000)
  assert.equal(LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID, 'local')

  const request = {
    type: WIRE_LOCAL_FILE_DRAG_RESOURCE, id: 'request-1',
    address: 'dsh-resource://file/session/s1/report.pdf', sourceId: 'local',
  }
  assert.equal(isLocalFileDragResourceRequest(request), true)
  for (const bad of [
    null,
    { ...request, type: 'other' },
    { ...request, id: '' },
    { ...request, id: 'x'.repeat(129) },
    { ...request, address: '' },
    { ...request, address: 'x'.repeat(16_385) },
    { ...request, sourceId: 'remote' },
    { ...request, sourceId: undefined },
  ]) {
    assert.equal(isLocalFileDragResourceRequest(bad), false)
  }
  assert.equal(isLocalFileDragResourceCancel({ type: WIRE_LOCAL_FILE_DRAG_RESOURCE_CANCEL, id: 'request-1' }), true)
  assert.equal(isLocalFileDragResourceCancel({ type: WIRE_LOCAL_FILE_DRAG_RESOURCE_CANCEL, id: '' }), false)
  assert.equal(isLocalFileDragResourceCancel({ type: WIRE_LOCAL_FILE_DRAG_RESOURCE, id: 'request-1' }), false)

  for (const address of [
    'dsh-resource://file/session/session-1/report.pdf',
    'dsh-resource://file/session/s%2F1/%E6%96%87%E4%BB%B6%20%231%3F.txt',
    'dsh-resource://file/session/s1//home/user/a%20b.txt',
    'dsh-resource://file/session/s1/C:/work/report.pdf',
    'dsh-resource://file/session/s1/report.pdf?download=1#frag',
    'dsh-resource://file/absolute/home/user/report.pdf',
    'dsh-resource://file/session/s1/',
    'dsh-resource://file/session/s1/%E0%A4%A',
    '',
  ]) {
    assert.deepEqual(parseLocalFileDragAddress(address), parseDragResourceAddress(address), address)
  }
})

test('parseFileDragRequest keeps the optional source binding bounded on resource requests', () => {
  const base = {
    kind: 'resource', address: 'dsh-resource://file/session/s1/report.pdf',
    name: 'report.pdf', mediaType: 'application/pdf',
  }
  const parsed = parseFileDragRequest({ ...base, sourceId: 'local' })
  assert.equal(parsed.kind, 'resource')
  if (parsed.kind === 'resource') assert.equal(parsed.sourceId, 'local')
  assert.equal('sourceId' in parseFileDragRequest(base), false)
  for (const badSourceId of ['', 'x'.repeat(129), 1, null]) {
    assert.throws(() => parseFileDragRequest({ ...base, sourceId: badSourceId }), /Invalid file drag request/u)
  }
})

test('requestLocalHostFileDragResource rejects remote/missing sources and non-session addresses before IPC', async () => {
  const child = fileDragChild()
  const host = { child: child.child as unknown as LocalFileDragHost['child'] }
  const signal = new AbortController().signal
  const address = 'dsh-resource://file/session/s1/report.pdf'
  assert.equal(await requestLocalHostFileDragResource(host, { address, sourceId: 'remote' }, {}, signal), null)
  assert.equal(await requestLocalHostFileDragResource(host, { address }, {}, signal), null)
  assert.equal(await requestLocalHostFileDragResource(host,
    { address: 'dsh-resource://file/absolute/etc/passwd', sourceId: 'local' }, {}, signal), null)
  assert.equal(await requestLocalHostFileDragResource(host, { address, sourceId: 'local' },
    { timeoutMs: 0 }, signal), null)
  assert.equal(await requestLocalHostFileDragResource(null, { address, sourceId: 'local' }, {}, signal), null)
  child.child.connected = false
  assert.equal(await requestLocalHostFileDragResource(host, { address, sourceId: 'local' }, {}, signal), null)
  assert.deepEqual(child.sent, [], 'non-local/missing source and invalid requests never reach the Host')
})

test('requestLocalHostFileDragResource resolves a verified local Host borrow and cleans listeners', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-f17-adapter-'))
  const file = join(dir, 'report.pdf')
  const bytes = Buffer.from('adapter borrow bytes')
  writeFileSync(file, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  try {
    const source = parseFileDragRequest({
      kind: 'resource', address: 'dsh-resource://file/session/s1/report.pdf', name: 'report.pdf',
      mediaType: 'application/pdf', sha256, size: bytes.length, sourceId: 'local',
    })
    assert.equal(source.kind, 'resource')
    if (source.kind !== 'resource') return
    const child = fileDragChild()
    let request: FileDragMessage | undefined
    child.onSend(message => {
      request = message
      queueMicrotask(() => {
        child.endpoint.emit('message', {
          type: WIRE_LOCAL_FILE_DRAG_RESOURCE, id: message.id,
          resource: { path: file, sha256, size: bytes.length },
        })
      })
    })
    const host = { child: child.child as unknown as LocalFileDragHost['child'] }
    const borrowed = await resolveBorrowableDragResource(source, (address, signal) =>
      requestLocalHostFileDragResource(host, { address, sourceId: source.sourceId }, {}, signal),
    new AbortController().signal)
    assert.equal(borrowed?.resource.path, file)
    assert.equal(borrowed?.resource.sha256, sha256)
    assert.equal(borrowed?.resource.size, bytes.length)
    assert.equal(borrowed?.version.size, bytes.length)
    assert.equal(request?.type, WIRE_LOCAL_FILE_DRAG_RESOURCE)
    assert.equal(request?.address, source.address)
    assert.equal(request?.sourceId, 'local')
    assert.equal(typeof request?.id, 'string')
    assert.equal(child.endpoint.listenerCount('message'), 0)
    assert.equal(child.endpoint.listenerCount('disconnect'), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('requestLocalHostFileDragResource falls back on timeout/cancel/disconnect/malformed replies', async () => {
  const address = 'dsh-resource://file/session/s1/report.pdf'
  const source = { address, sourceId: 'local' }
  const timeoutChild = fileDragChild()
  const timedOut = await requestLocalHostFileDragResource(
    { child: timeoutChild.child as unknown as LocalFileDragHost['child'] }, source, { timeoutMs: 15 },
  )
  assert.equal(timedOut, null)
  assert.equal(timeoutChild.sent.length, 2)
  const timeoutRequest = timeoutChild.sent[0] as FileDragMessage
  const timeoutCancel = timeoutChild.sent[1] as FileDragMessage
  assert.equal(timeoutCancel.type, WIRE_LOCAL_FILE_DRAG_RESOURCE_CANCEL)
  assert.equal(timeoutCancel.id, timeoutRequest.id)
  assert.equal(timeoutChild.endpoint.listenerCount('message'), 0)

  const abortChild = fileDragChild()
  const controller = new AbortController()
  const pending = requestLocalHostFileDragResource(
    { child: abortChild.child as unknown as LocalFileDragHost['child'] }, source, {}, controller.signal,
  )
  controller.abort()
  assert.equal(await pending, null)
  assert.equal(abortChild.sent.length, 2)
  const abortCancel = abortChild.sent[1] as FileDragMessage
  assert.equal(abortCancel.type, WIRE_LOCAL_FILE_DRAG_RESOURCE_CANCEL)
  assert.equal(abortCancel.id, (abortChild.sent[0] as FileDragMessage).id)
  abortChild.endpoint.emit('message', {
    type: WIRE_LOCAL_FILE_DRAG_RESOURCE, id: abortCancel.id,
    resource: { path: '/tmp/x', sha256: 'a'.repeat(64), size: 1 },
  })
  assert.equal(abortChild.endpoint.listenerCount('message'), 0)

  const disconnectChild = fileDragChild()
  const disconnecting = requestLocalHostFileDragResource(
    { child: disconnectChild.child as unknown as LocalFileDragHost['child'] }, source,
  )
  disconnectChild.child.connected = false
  disconnectChild.endpoint.emit('disconnect')
  assert.equal(await disconnecting, null)
  assert.equal(disconnectChild.sent.length, 1)

  const malformedChild = fileDragChild()
  malformedChild.onSend(message => queueMicrotask(() => {
    malformedChild.endpoint.emit('message', {
      type: WIRE_LOCAL_FILE_DRAG_RESOURCE, id: message.id,
      resource: { path: '', sha256: 'bad', size: -1 },
    })
  }))
  assert.equal(await requestLocalHostFileDragResource(
    { child: malformedChild.child as unknown as LocalFileDragHost['child'] }, source,
  ), null)
  assert.equal(malformedChild.endpoint.listenerCount('message'), 0)
})

interface SeedFixtureOptions {
  readonly content?: Buffer
  readonly servicesMissing?: boolean
  readonly sessionMissing?: boolean
  readonly remoteOnly?: boolean
  readonly lstat?: () => Promise<unknown>
  readonly processPathFromHostPath?: (hostPath: string) => string | undefined
  readonly resolve?: (call: number, path: string) => Promise<{ targetKey: string }>
  readonly stat?: (call: number) => Promise<{ type?: unknown; size?: unknown; version?: unknown } | undefined>
  readonly readByteRange?: (
    target: unknown,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ) => Promise<Uint8Array>
}

function seedFixture(options: SeedFixtureOptions = {}) {
  const content = options.content ?? Buffer.from('seed host file bytes')
  const lstatCalls: Array<{ path: string; cwd?: string }> = []
  const readCalls: Array<{ offset: number; length: number }> = []
  const resolveCalls: string[] = []
  let resolveCount = 0
  let statCount = 0
  const fs = {
    async lstat(path: string, opts?: { cwd?: string }) {
      lstatCalls.push({ path, ...(opts?.cwd === undefined ? {} : { cwd: opts.cwd }) })
      return options.lstat === undefined ? { type: 'file' } : await options.lstat()
    },
    async resolve(path: string) {
      resolveCalls.push(path)
      resolveCount += 1
      return options.resolve === undefined ? { targetKey: 'target' } : await options.resolve(resolveCount, path)
    },
    processPath() { return '/workspace/report.pdf' },
    processPathFromHostPath(hostPath: string) {
      return options.processPathFromHostPath === undefined ? hostPath : options.processPathFromHostPath(hostPath)
    },
    async stat() {
      statCount += 1
      return options.stat === undefined
        ? { type: 'file', size: content.length, version: 'v1' }
        : await options.stat(statCount)
    },
    async readByteRange(target: unknown, range: { offset: number; length: number }, signal?: AbortSignal) {
      readCalls.push({ offset: range.offset, length: range.length })
      signal?.throwIfAborted()
      if (options.readByteRange !== undefined) return await options.readByteRange(target, range, signal)
      return content.subarray(range.offset, range.offset + range.length)
    },
  }
  const workspaceFiles = {
    async scopeOf(_sessionId: string, signal?: AbortSignal) {
      signal?.throwIfAborted()
      return options.sessionMissing === true ? undefined : { roots: [{ host: { kind: options.remoteOnly ? 'exec-host' : 'local' }, rootDir: '/workspace' }] }
    },
  }
  const effects: Array<() => void> = []
  const ctx = {
    get(name: string) {
      if (options.servicesMissing === true) return undefined
      if (name === 'fs') return fs
      if (name === 'workspaceFiles') return workspaceFiles
      return undefined
    },
    effect(setup: () => () => void) {
      effects.push(setup())
    },
  }
  return { ctx, effects, lstatCalls, readCalls, resolveCalls, content }
}

function fileDragChannel() {
  const endpoint = new EventEmitter()
  const sent: LocalFileDragResourceReply[] = []
  const channel = Object.assign(endpoint, {
    connected: true,
    send(message: unknown, callback?: (error: Error | null) => void) {
      sent.push(message as LocalFileDragResourceReply)
      callback?.(null)
      return true
    },
  })
  return {
    channel: channel as unknown as LocalFileDragResourceChannel,
    endpoint,
    sent,
  }
}

const SEED_DRAG_ADDRESS = 'dsh-resource://file/session/s1//workspace/report.pdf'
const SEED_DRAG_REQUEST = {
  type: WIRE_LOCAL_FILE_DRAG_RESOURCE, id: 'seed-request-1', address: SEED_DRAG_ADDRESS, sourceId: 'local',
} as const

test('seed localDragResource authorizes a session file, hashes bounded reads and handles empty files', async () => {
  const bytes = Buffer.alloc(70_000, 7)
  const fixture = seedFixture({ content: bytes })
  const resource = await localDragResource(fixture.ctx, SEED_DRAG_ADDRESS)
  assert.deepEqual(resource, {
    path: '/workspace/report.pdf',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  })
  assert.deepEqual(fixture.lstatCalls, [{ path: '/workspace/report.pdf' }])
  assert.deepEqual(fixture.resolveCalls, ['/workspace/report.pdf', '/workspace/report.pdf'])
  assert.deepEqual(fixture.readCalls, [
    { offset: 0, length: 65_536 },
    { offset: 65_536, length: 4_464 },
  ])

  const empty = seedFixture({ content: Buffer.alloc(0) })
  const emptyResource = await localDragResource(empty.ctx, SEED_DRAG_ADDRESS)
  assert.deepEqual(emptyResource, {
    path: '/workspace/report.pdf',
    sha256: createHash('sha256').update('').digest('hex'),
    size: 0,
  })
  assert.deepEqual(empty.readCalls, [{ offset: 0, length: 1 }], 'empty files still receive one read authorization call')
})

test('seed localDragResource rejects non-session/missing services and refuses non-regular/round-trip/version failures', async () => {
  const fixture = seedFixture()
  await assert.rejects(localDragResource(fixture.ctx, 'dsh-resource://file/absolute/etc/passwd'), /Session resource/u)
  await assert.rejects(localDragResource(seedFixture({ servicesMissing: true }).ctx, SEED_DRAG_ADDRESS),
    /services unavailable/u)
  await assert.rejects(localDragResource(seedFixture({ sessionMissing: true }).ctx, SEED_DRAG_ADDRESS),
    /Session unavailable/u)
  assert.equal(await localDragResource(seedFixture({ lstat: async () => ({ type: 'symlink' }) }).ctx, SEED_DRAG_ADDRESS), null)
  assert.equal(await localDragResource(seedFixture({ lstat: async () => ({ type: 'directory' }) }).ctx, SEED_DRAG_ADDRESS), null)
  assert.equal(await localDragResource(seedFixture({ lstat: async () => undefined }).ctx, SEED_DRAG_ADDRESS), null)
  assert.equal(await localDragResource(
    seedFixture({ processPathFromHostPath: () => undefined }).ctx, SEED_DRAG_ADDRESS,
  ), null, 'an unmapped Host path is not borrowable')
  const roundTripMismatch = seedFixture({
    resolve: async (call) => ({ targetKey: call === 1 ? 'source' : 'other' }),
  })
  assert.equal(await localDragResource(roundTripMismatch.ctx, SEED_DRAG_ADDRESS), null,
    'processPathFromHostPath must resolve back to the same Host target')
  assert.equal(await localDragResource(seedFixture({ stat: async () => ({ type: 'directory', size: 1, version: 'v1' }) }).ctx,
    SEED_DRAG_ADDRESS), null)
  for (const size of [undefined, -1, 1.5]) {
    assert.equal(await localDragResource(seedFixture({ stat: async () => ({ type: 'file', size, version: 'v1' }) }).ctx,
      SEED_DRAG_ADDRESS), null)
  }
  assert.equal(await localDragResource(seedFixture({
    stat: async (call) => ({ type: 'file', size: 8, version: call === 1 ? 'v1' : 'v2' }),
  }).ctx, SEED_DRAG_ADDRESS), null, 'a changed Host version rejects the borrow')
  assert.equal(await localDragResource(seedFixture({
    stat: async (call) => ({ type: 'file', size: call === 1 ? 8 : 9, version: 'v1' }),
  }).ctx, SEED_DRAG_ADDRESS), null, 'a changed size rejects the borrow')
  assert.equal(await localDragResource(seedFixture({
    content: Buffer.from('12345678'), readByteRange: async () => new Uint8Array(0),
  }).ctx, SEED_DRAG_ADDRESS), null, 'an empty read from a non-empty file rejects the borrow')
  assert.equal(await localDragResource(seedFixture({
    content: Buffer.from('1234'), readByteRange: async () => Buffer.from('1234567890'),
  }).ctx, SEED_DRAG_ADDRESS), null, 'an over-read cannot exceed the declared size')
  await assert.rejects(localDragResource(seedFixture({
    readByteRange: async () => { throw new Error('EACCES /secret/local/path') },
  }).ctx, SEED_DRAG_ADDRESS), /secret/u)

  const aborted = new AbortController()
  aborted.abort(new Error('host cancelled'))
  await assert.rejects(localDragResource(fixture.ctx, SEED_DRAG_ADDRESS, aborted.signal), /host cancelled/u)

  const pending = seedFixture({
    content: Buffer.from('abc'),
    readByteRange: (_target, _range, signal) => new Promise<Uint8Array>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  })
  const controller = new AbortController()
  const reading = localDragResource(pending.ctx, SEED_DRAG_ADDRESS, controller.signal)
  await tick()
  controller.abort(new Error('cancel read'))
  await assert.rejects(reading, /cancel read/u)
})

test('seed installLocalFileDragResource answers local requests generically, cancels, disconnects and cleans up', async () => {
  const fixture = seedFixture({ content: Buffer.from('reply bytes') })
  const channel = fileDragChannel()
  installLocalFileDragResource(fixture.ctx, channel.channel)
  channel.endpoint.emit('message', SEED_DRAG_REQUEST)
  await tick()
  await tick()
  assert.equal(channel.sent.length, 1)
  const reply = channel.sent[0]!
  assert.equal(reply.type, WIRE_LOCAL_FILE_DRAG_RESOURCE)
  assert.equal(reply.id, SEED_DRAG_REQUEST.id)
  assert.deepEqual(reply.resource, {
    path: '/workspace/report.pdf',
    sha256: createHash('sha256').update('reply bytes').digest('hex'),
    size: 11,
  })
  assert.equal('error' in reply, false)

  channel.endpoint.emit('message', { ...SEED_DRAG_REQUEST, id: 'remote-request', sourceId: 'remote' })
  assert.equal(channel.sent.length, 1, 'non-local source ids never get a reply')
  channel.endpoint.emit('message', { ...SEED_DRAG_REQUEST, id: 'bad-address', address: 'dsh-resource://file/absolute/etc/passwd' })
  await tick()
  await tick()
  assert.deepEqual(channel.sent[1], {
    type: WIRE_LOCAL_FILE_DRAG_RESOURCE, id: 'bad-address', resource: null, error: LOCAL_FILE_DRAG_RESOURCE_ERROR,
  }, 'absolute addresses receive only the generic failure reply')

  const failing = seedFixture({
    readByteRange: async () => { throw new Error('EACCES /secret/local/path') },
  })
  const failureChannel = fileDragChannel()
  installLocalFileDragResource(failing.ctx, failureChannel.channel)
  failureChannel.endpoint.emit('message', SEED_DRAG_REQUEST)
  await tick()
  await tick()
  assert.equal(failureChannel.sent.length, 1)
  const failedReply = failureChannel.sent[0]!
  assert.deepEqual(failedReply, {
    type: WIRE_LOCAL_FILE_DRAG_RESOURCE, id: SEED_DRAG_REQUEST.id,
    resource: null, error: LOCAL_FILE_DRAG_RESOURCE_ERROR,
  })
  assert.equal(JSON.stringify(failedReply).includes('/secret'), false)

  const pending = seedFixture({
    readByteRange: (_target, _range, signal) => new Promise<Uint8Array>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  })
  const cancelChannel = fileDragChannel()
  installLocalFileDragResource(pending.ctx, cancelChannel.channel)
  cancelChannel.endpoint.emit('message', { ...SEED_DRAG_REQUEST, id: 'cancel-me' })
  await tick()
  cancelChannel.endpoint.emit('message', { type: WIRE_LOCAL_FILE_DRAG_RESOURCE_CANCEL, id: 'cancel-me' })
  await tick()
  assert.equal(cancelChannel.sent.length, 0, 'a cancelled read produces no stale reply')

  const disconnectFixture = seedFixture({
    readByteRange: (_target, _range, signal) => new Promise<Uint8Array>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  })
  const disconnectChannel = fileDragChannel()
  installLocalFileDragResource(disconnectFixture.ctx, disconnectChannel.channel)
  disconnectChannel.endpoint.emit('message', { ...SEED_DRAG_REQUEST, id: 'disconnect-me' })
  await tick()
  disconnectChannel.endpoint.emit('disconnect')
  await tick()
  assert.equal(disconnectChannel.sent.length, 0, 'a disconnected parent receives no reply')

  for (const effect of failing.effects) effect()
  assert.equal(failureChannel.endpoint.listenerCount('message'), 0)
  assert.equal(failureChannel.endpoint.listenerCount('disconnect'), 0)
})

test('a drag borrow never interprets a nonlocal or relative Session resource as a local file', async () => {
  const fixture = seedFixture({ remoteOnly: true })
  for (const suffix of ['?host=linux', '?download=1&host=box#frag', '?host=', '?%68ost=box']) {
    const address = SEED_DRAG_ADDRESS + suffix
    assert.equal(parseDragResourceAddress(address), undefined)
    assert.equal(parseLocalFileDragAddress(address), undefined)
  }
  assert.equal(await localDragResource(fixture.ctx, SEED_DRAG_ADDRESS), null)
  assert.deepEqual(fixture.lstatCalls, [])
  const local = seedFixture()
  for (const path of ['report.pdf', 'C:report.pdf', '%5Creport.pdf']) {
    assert.equal(await localDragResource(local.ctx, 'dsh-resource://file/session/s1/' + path), null)
  }
  assert.deepEqual(local.lstatCalls, [])
})
