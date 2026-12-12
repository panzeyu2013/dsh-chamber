/** Page visibility and the real coordinator, with an in-memory roster and snapshot RPC. */
import { test, type TestContext } from 'node:test'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core'
import { gitCoordinator, refreshSource } from '../../src/shared/coordinator.ts'
import { GitWorktreeRpcError, gitWorktreeApi } from '../../src/shared/git-api.ts'
import { NOT_DISPATCHED_CODE } from '../../src/shared/not-dispatched.ts'
import assert from 'node:assert/strict'
import {
  isPollEligible, visibilityEvents, browserVisibility, setGitVisibilityEvents,
  type VisibilityEvents,
} from '../../src/shared/visibility-gate.ts'

/** A fake visibility face recording the registered listener. */
function fakeVisibility(): {
  events: VisibilityEvents
  unsubscribed(): boolean
  registered(): boolean
  setVisibility(state: DocumentVisibilityState): void
  fire(): void
} {
  let listener: (() => void) | null = null
  let unsubscribed = false
  let state: DocumentVisibilityState = 'hidden'
  const events: VisibilityEvents = {
    read: () => state,
    onChange: (l) => {
      listener = l
      return () => {
        unsubscribed = true
        listener = null
      }
    },
  }
  return {
    events,
    unsubscribed: () => unsubscribed,
    registered: () => listener !== null,
    setVisibility: (next) => { state = next },
    fire: () => { listener?.() },
  }
}

test('isPollEligible: hidden gates the 30s refresh, visible runs it', () => {
  assert.equal(isPollEligible('hidden'), false)
  assert.equal(isPollEligible('visible'), true)
})

test('visibility seam: injection replaces the reader, undefined restores the browser default', () => {
  const fake = fakeVisibility()
  setGitVisibilityEvents(fake.events)
  try {
    // The coordinator reads the LIVE injectable, so the fake's state is what
    // the polling gate sees.
    assert.equal(visibilityEvents.read(), 'hidden')
    fake.setVisibility('visible')
    assert.equal(visibilityEvents.read(), 'visible', 'the seam serves the fake reader')
  } finally {
    setGitVisibilityEvents(undefined)
  }
  // Restored default is the browser face (document — not exercised here, the
  // assertion is only that the injectable slot points back at the default).
  assert.equal(visibilityEvents, browserVisibility)
})

test('visibility seam: onChange registers and the returned unsubscribe is symmetric', () => {
  const fake = fakeVisibility()
  setGitVisibilityEvents(fake.events)
  try {
    const unsubscribe = visibilityEvents.onChange(() => {})
    assert.equal(fake.registered(), true, 'onChange registers the listener')
    unsubscribe()
    assert.equal(fake.unsubscribed(), true, 'the returned unsubscribe is invoked')
    assert.equal(fake.registered(), false, 'listener is cleared')
  } finally {
    setGitVisibilityEvents(undefined)
  }
})

function server(id: string, workspace = 'one'): ChamberServerAggregate {
  return {
    id, label: id, kind: 'dsh', transport: 'ssh', phase: 'ready', connected: true,
    sourceFingerprint: id, updatedAt: 0, workspaces: [{ id: workspace, title: workspace, sessions: [] }],
  }
}

function setup(t: TestContext, initial: DocumentVisibilityState, read: () => Promise<void> = async () => {}) {
  const fake = fakeVisibility()
  fake.setVisibility(initial)
  setGitVisibilityEvents(fake.events)
  const reads: string[] = []
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const arms = t.mock.method(globalThis, 'setInterval')
  const stops = t.mock.method(globalThis, 'clearInterval')
  t.mock.method(gitWorktreeApi, 'snapshot', async (id: string) => {
    reads.push(id)
    await read()
    return { repos: [], errors: [] }
  })
  const detach = gitCoordinator.attach()
  t.after(() => {
    chamberBridge.publish([])
    chamberBridge.setActiveSource(undefined)
    detach()
    setGitVisibilityEvents(undefined)
  })
  return {
    reads, fake, detach,
    intervals: () => arms.mock.callCount() - stops.mock.callCount(),
    phase(state: DocumentVisibilityState) { fake.setVisibility(state); fake.fire() },
  }
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 12; turn++) await Promise.resolve()
}

test('hidden startup and roster changes stay idle, resume takes one active-first wave, last detach stops polling', async t => {
  const { reads, fake, detach, intervals, phase } = setup(t, 'hidden')
  chamberBridge.publish(['a', 'b', 'c', 'd', 'e'].map(id => server(id)))
  chamberBridge.setActiveSource('e')
  assert.equal(intervals(), 0)
  assert.deepEqual(reads, [])
  phase('visible')
  await settle()
  phase('visible')
  assert.deepEqual(reads, ['e', 'a', 'b', 'c'])
  assert.equal(intervals(), 1)
  t.mock.timers.tick(29_999)
  assert.equal(reads.length, 4)
  t.mock.timers.tick(1)
  assert.equal(reads.length, 6)
  await settle()
  phase('hidden')
  chamberBridge.publish([{ ...server('e'), connected: false }, server('a', 'new')])
  assert.equal(gitCoordinator.getSource('e').connected, false)
  assert.equal(intervals(), 0)
  t.mock.timers.tick(90_000)
  assert.equal(reads.length, 6)
  phase('visible')
  assert.equal(reads.length, 7)
  assert.equal(intervals(), 1)
  const release = gitCoordinator.attach()
  detach()
  assert.equal(intervals(), 1)
  release()
  assert.equal(intervals(), 0)
  assert.equal(fake.unsubscribed(), true)
  chamberBridge.publish([server('f')])
  assert.equal(reads.length, 7)
})

test('hiding cancels scheduled retries and a late page refusal cannot restart them', async t => {
  const { reads, phase } = setup(t, 'visible', async () => {
    throw new GitWorktreeRpcError(NOT_DISPATCHED_CODE, 'page busy')
  })
  chamberBridge.publish([server('retry')])
  await settle()
  phase('hidden')
  t.mock.timers.tick(3_000)
  assert.deepEqual(reads, ['retry'])
  phase('visible')
  phase('hidden')
  await settle()
  t.mock.timers.tick(30_000)
  assert.deepEqual(reads, ['retry', 'retry'])
  phase('visible')
  await settle()
  t.mock.timers.tick(3_000)
  assert.equal(reads.length, 4, 'a fresh visible retry chain starts at 3s')
})

for (const explicit of [false, true]) {
  test('a queued roster refresh survives hiding only when a user action also needs it: ' + String(explicit), async t => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const { reads, phase } = setup(t, 'visible', () => pending)
    chamberBridge.publish([server('queued')])
    chamberBridge.publish([server('queued', 'changed')])
    phase('hidden')
    const action = explicit ? refreshSource('queued', true) : undefined
    release()
    await action
    await settle()
    assert.equal(reads.length, explicit ? 2 : 1)
  })
}
