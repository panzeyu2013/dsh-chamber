import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { BrowserWindow, MessageBoxOptions, NativeImage } from 'electron'
import { shellStrings } from '../../shell-locale.ts'
import { createQuitCleanup, type QuitCleanupResult } from '../../electron/quit-cleanup.ts'
import { createQuitCoordinator, type QuitTasks } from '../../electron/quit-coordinator.ts'
import { createTaskDialogs } from '../../electron/task-dialogs.ts'
import { createTaskbarBadge } from '../../electron/taskbar-badge.ts'
import { installWindowVisibility } from '../../electron/window-visibility.ts'

const copy = shellStrings('en')
function setup() {
  const calls: string[] = []
  const prompts: MessageBoxOptions[] = []
  const facts = { activeTasks: false, scheduledTasks: false }
  const state = { plane: true, pending: false, confirmation: true, claimed: false, response: 0 }
  const tasks: QuitTasks = {
    get handoffClaimed() {
      return state.claimed
    },
    inspect: async (mode, prepare) => {
      calls.push(`inspect-${mode}-${prepare}`)
      return prepare ? { ...facts, installToken: 'permit' } : facts
    },
    prepare: async token => {
      calls.push('prepare-' + token)
    },
    claimHandoff: token => {
      state.claimed = true
      calls.push('claim-' + token)
    },
    cancel: token => {
      state.claimed = false
      calls.push('cancel-' + token)
    },
  }
  const dialogs = createTaskDialogs(async options => {
    prompts.push(options)
    return { response: state.response }
  })
  const quit = createQuitCoordinator({
    tasks,
    dialogs,
    currentShellCopy: () => copy,
    hasPlane: () => state.plane,
    updatePending: () => state.pending,
    needsConfirmation: () => state.confirmation,
    windowAlive: () => true,
    showMainWindow: () => {
      calls.push('show')
    },
    requestQuit: () => {
      calls.push('quit')
    },
  })
  const before = () =>
    quit.beforeQuit({
      preventDefault() {
        calls.push('prevent')
      },
    })
  return { quit, calls, prompts, state, tasks, dialogs, facts, before }
}

test('ordinary quit prevents close synchronously and preserves the live window when cancelled', async () => {
  const { before, calls, facts, state, quit, prompts } = setup()
  facts.scheduledTasks = true
  state.response = 1
  const pending = before()
  assert.deepEqual(calls, ['prevent', 'inspect-quit-false'])
  await pending
  assert.equal(prompts[0]?.defaultId, 1)
  assert.equal(prompts[0]?.cancelId, 1)
  assert.ok(prompts[0]?.detail?.includes(copy.quitScheduledTasks))
  assert.equal(quit.requested, false)
  assert.equal(calls.at(-1), 'show')
  state.response = 0
  await before()
  assert.equal(quit.confirmed, true)
  assert.equal(quit.requested, true)
  assert.equal(calls.at(-1), 'quit')
  const length = calls.length
  await before()
  assert.equal(calls.length, length)
})

test('a downloaded update protects reminders even when the quit confirmation preference is off', async () => {
  const { before, calls, facts, state, prompts, quit } = setup()
  state.pending = true
  state.confirmation = false
  facts.scheduledTasks = true
  state.response = 1
  await before()
  assert.deepEqual(calls, ['prevent', 'inspect-quit-true', 'cancel-permit', 'show'])
  assert.equal(prompts[0]?.detail, copy.updateTasksConfirm)
  assert.equal(prompts[0]?.cancelId, 1)
  assert.equal(quit.requested, false)
  state.response = 0
  await before()
  assert.deepEqual(calls.slice(-3), ['prepare-permit', 'claim-permit', 'quit'])
  assert.equal(quit.confirmed, true)
})

test('explicit install skips reminders, claims once and an armed quit reuses the claimed handoff', async () => {
  const { before, calls, facts, state, prompts, quit } = setup()
  state.pending = true
  facts.scheduledTasks = true
  assert.equal((await quit.authorizeUpdateInstall()).ok, true)
  assert.equal(quit.installReady, true)
  await before()
  assert.equal(quit.confirmed, true)
  assert.deepEqual(prompts, [])
  assert.deepEqual(calls, ['inspect-inspect-true', 'prepare-permit', 'claim-permit'])
})

test('update refusal on active work or changed facts never consumes the handoff', async () => {
  const { calls, facts, state, prompts, quit, tasks } = setup()
  facts.activeTasks = true
  state.response = 1
  assert.deepEqual(await quit.authorizeUpdateInstall(), { ok: false, error: 'update-tasks-cancelled' })
  assert.deepEqual(calls, ['inspect-inspect-true', 'cancel-permit'])
  state.response = 0
  tasks.prepare = async () => {
    throw new Error('update-tasks-changed')
  }
  assert.deepEqual(await quit.authorizeUpdateInstall(), { ok: false, error: copy.updateTasksChanged })
  assert.equal(prompts.at(-1)?.detail, copy.updateTasksChanged)
  assert.equal(quit.installReady, false)
  assert.deepEqual(calls.slice(2), ['inspect-inspect-true', 'cancel-permit'])
})

test('a download finishing during Force Quit re-enters update protection with a fresh inspection', async () => {
  const { before, calls, quit, tasks, state, prompts } = setup()
  const inspect = tasks.inspect
  tasks.inspect = async (mode, prepare) => {
    if (!prepare) throw new Error('no facts')
    return inspect(mode, prepare)
  }
  state.response = 1
  const pending = before()
  state.pending = true
  await pending
  assert.equal(quit.confirmed, false)
  assert.deepEqual(prompts[0]?.buttons, [copy.quitWaitButton, copy.quitForceButton])
  assert.equal(prompts[0]?.defaultId, 0)
  assert.equal(prompts[0]?.cancelId, 0)
  assert.equal(calls.at(-1), 'quit')
  await before()
  assert.equal(quit.confirmed, true)
  assert.deepEqual(calls.slice(-4), ['inspect-quit-true', 'prepare-permit', 'claim-permit', 'quit'])
})

test('two late downloads block the second race, restore the window and reset the retry allowance', async () => {
  const { before, calls, quit, state, prompts } = setup()
  for (let i = 0; i < 2; i++) {
    state.pending = false
    const pending = before()
    state.pending = true
    await pending
  }
  assert.equal(quit.confirmed, false)
  assert.equal(calls.filter(x => x === 'quit').length, 1)
  assert.equal(calls.at(-1), 'show')
  assert.equal(prompts.at(-1)?.detail, copy.updateTasksChanged)
  state.pending = false
  await before()
  assert.equal(quit.confirmed, true)
})

test('an interrupted authorization replays one pending quit after an arming failure, with token rollback', async () => {
  const { before, calls, quit } = setup()
  const pending = quit.authorizeUpdateInstall()
  await before()
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(calls.includes('quit'), false)
  if (!result.ok) return
  await result.abort?.()
  await result.abort?.()
  assert.deepEqual(calls, [
    'inspect-inspect-true',
    'prevent',
    'prepare-permit',
    'claim-permit',
    'cancel-permit',
    'quit',
  ])
  assert.equal(quit.confirmed, false)
  assert.equal(quit.installReady, false)
})

for (const stage of ['inspect', 'confirm', 'prepare'] as const) {
  test('OS session end supersedes the ' + stage + ' await and releases unclaimed work', async () => {
    const { calls, quit, before, tasks, state, facts, dialogs } = setup()
    const inspect = tasks.inspect
    state.pending = true
    if (stage === 'inspect')
      tasks.inspect = async (...args) => {
        quit.endSession()
        return inspect(...args)
      }
    if (stage === 'confirm') {
      facts.activeTasks = true
      dialogs.confirmUpdateTasks = async () => {
        quit.endSession()
        return true
      }
    }
    if (stage === 'prepare')
      tasks.prepare = async () => {
        quit.endSession()
      }
    await before()
    assert.deepEqual(calls, ['prevent', 'inspect-quit-true', 'cancel-permit', 'quit'])
    assert.equal(quit.confirmed, true)
    assert.equal(quit.installReady, false)
  })
}

test('shutdown or a missing plane releases quit immediately without opening a dialog', async () => {
  for (const ending of [true, false]) {
    const { before, calls, quit, state } = setup()
    if (ending) quit.endSession()
    else state.plane = false
    await before()
    assert.deepEqual(calls, [])
    assert.equal(quit.confirmed, true)
  }
})

test('during recovery, requests coalesce and authorization cannot compete for the handoff', async () => {
  const { before, calls, quit } = setup()
  assert.equal(quit.beginRecovery(), true)
  assert.equal(quit.beginRecovery(), false)
  await before()
  await before()
  assert.equal((await quit.authorizeUpdateInstall()).ok, false)
  assert.deepEqual(calls, ['prevent', 'prevent'])
  quit.endRecovery(false)
  await Promise.resolve()
  assert.deepEqual(calls, ['prevent', 'prevent', 'quit'])
  assert.equal(quit.confirmed, false)
  assert.equal(quit.beginRecovery(), true)
  await before()
  quit.endRecovery(true)
  await Promise.resolve()
  assert.equal(calls.filter(c => c === 'quit').length, 1)
})

test('cancelling a concurrent quit coalesces paused requests without bypassing confirmation', async () => {
  const { before, calls, state, quit, facts } = setup()
  state.response = 1
  facts.activeTasks = true
  const first = before()
  const next = before()
  assert.equal(quit.beginRecovery(), false)
  assert.equal((await quit.authorizeUpdateInstall()).ok, false)
  await Promise.all([first, next])
  assert.deepEqual(calls, ['prevent', 'inspect-quit-false', 'prevent', 'show', 'quit'])
  assert.equal(quit.confirmed, false)
})

test('an unchanged overlay reuses its encoded icon while applying each current count to the live window', () => {
  const descriptions: string[] = []
  let renders = 0
  const win = { isDestroyed: () => false, setOverlayIcon: (_icon: unknown, label: string) => descriptions.push(label) }
  const setBadge = createTaskbarBadge(() => win as unknown as BrowserWindow, {
    createFromBuffer(buffer) {
      renders++
      assert.equal(buffer.toString('hex', 0, 8), '89504e470d0a1a0a')
      return { isEmpty: () => false } as NativeImage
    },
  })
  for (const n of [100, 101, 7, 7, 0]) assert.deepEqual(setBadge(n), { applied: true })
  assert.equal(renders, 2)
  assert.deepEqual(descriptions, ['100', '101', '7', '7', ''])
})

test('window visibility deduplicates repeated events, replays on document load and cancels stale retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const scripts: string[] = []
  let visible = true
  const webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    executeJavaScript: async (script: string) => {
      scripts.push(script)
      throw new Error('loading')
    },
  })
  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => visible,
    isFocused: () => true,
  })
  installWindowVisibility(win as unknown as BrowserWindow, () => {})
  win.emit('show')
  win.emit('focus')
  await Promise.resolve()
  assert.equal(scripts.length, 1)
  t.mock.timers.tick(100)
  assert.equal(scripts.length, 2)
  await Promise.resolve()
  visible = false
  win.emit('hide')
  t.mock.timers.tick(1000)
  assert.equal(scripts.length, 3)
  assert.match(scripts.at(-1)!, /visible: false, occluded: false, active: false/)
  visible = true
  webContents.emit('did-finish-load')
  await Promise.resolve()
  win.emit('closed')
  t.mock.timers.tick(10_000)
  assert.equal(scripts.length, 4)
})

test('quit and recovery reserve one cleanup even on synchronous reentry and run siblings despite failures', async () => {
  const calls: string[] = []
  const failures: string[] = []
  let nested: Promise<QuitCleanupResult> | undefined
  let release!: () => void
  const pending = new Promise<void>(resolve => {
    release = resolve
  })
  const run = createQuitCleanup({
    timeoutMs: 1000,
    onTimeout: () => assert.fail('completed cleanup must cancel the timer'),
    onFailure: label => {
      failures.push(label)
    },
    onComplete: () => {
      calls.push('done')
    },
    heldLease: () => false,
    detach() {
      calls.push('detach')
      return {
        plane: {
          writerScanRan: true,
          localWritersQuiescent: true,
          stop() {
            calls.push('stop')
            nested = run()
            throw new Error('stop failed before returning a promise')
          },
        },
        controlPlaneEverCreated: true,
        legs: [
          {
            label: 'sync',
            run() {
              calls.push('sync')
              throw new Error()
            },
          },
          {
            label: 'async',
            async run() {
              calls.push('async')
              throw new Error()
            },
          },
          {
            label: 'pending',
            run() {
              calls.push('pending')
              return pending
            },
          },
        ],
      }
    },
  })
  const first = run()
  assert.equal(nested, first)
  assert.equal(run(), first)
  assert.deepEqual(calls, ['detach', 'stop', 'sync', 'async', 'pending'])
  release()
  assert.deepEqual(await first, { writerProven: false })
  assert.equal(run(), first)
  assert.deepEqual(failures.sort(), ['async', 'control-plane', 'sync'])
  assert.equal(calls.at(-1), 'done')
  assert.equal(calls.length, 6)
})

test('writer recovery rechecks live facts on the original plane and fails closed on reproof errors', async () => {
  let fail = false
  const plane = {
    localWritersQuiescent: false,
    writerScanRan: true,
    async stop() {},
    async reproveLocalWriters() {
      if (fail) throw new Error('unavailable')
      this.localWritersQuiescent = true
    },
  }
  const run = createQuitCleanup({
    detach: () => ({ plane, controlPlaneEverCreated: true, legs: [] }),
    heldLease: () => true,
    timeoutMs: 1000,
    onTimeout: () => assert.fail(),
    onFailure: () => assert.fail(),
    onComplete() {},
  })
  const proof = await run()
  assert.equal(proof.writerProven, false)
  assert.equal(await proof.reproveWriterQuiescence?.(), true)
  fail = true
  assert.equal(await proof.reproveWriterQuiescence?.(), false)
})

test('a stalled quit has one watchdog and cannot claim writer proof before the last disposer finishes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let release!: () => void
  const hung = new Promise<void>(resolve => {
    release = resolve
  })
  const events: string[] = []
  const run = createQuitCleanup({
    detach: () => ({
      plane: { stop: async () => {}, localWritersQuiescent: true, writerScanRan: true },
      controlPlaneEverCreated: true,
      legs: [{ label: 'wait', run: () => hung }],
    }),
    heldLease: () => false,
    timeoutMs: 500,
    onTimeout() {
      events.push('timeout')
    },
    onFailure: () => assert.fail(),
    onComplete() {
      events.push('done')
    },
  })
  const done = run()
  assert.equal(run(), done)
  t.mock.timers.tick(499)
  assert.deepEqual(events, [])
  t.mock.timers.tick(1)
  assert.deepEqual(events, ['timeout'])
  release()
  assert.deepEqual(await done, { writerProven: true })
  t.mock.timers.tick(500)
  assert.deepEqual(events, ['timeout', 'done'])
})
