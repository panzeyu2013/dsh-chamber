import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createViewStore } from '../../src/host/view-store.ts'
import {
  afterBackgroundPaint, MAX_WARM_CONVERSATION_ELEMENTS, retainWarmConversation, WARM_CONVERSATION_MS,
} from '../../src/host/warm-conversation.ts'

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const attributes = new Map([['data-conversation-session', 'session'], ['data-content-phase', 'active']])
  const conversation = { getAttribute: (name: string) => attributes.get(name) ?? null }
  const elements = { length: 300 }
  const main = {
    querySelector: () => conversation,
    contains: (node: unknown): boolean => node === main || node === conversation,
    getElementsByTagName: () => elements,
  }
  const container = {
    ownerDocument: page,
    querySelector: () => main,
    contains: (node: unknown) => node === main,
  } as unknown as HTMLElement

  let observe: MutationCallback | undefined
  const originalObserver = globalThis.MutationObserver
  globalThis.MutationObserver = class {
    constructor(callback: MutationCallback) { observe = callback }
    observe(): void {}
    disconnect(): void { observe = undefined }
  } as unknown as typeof MutationObserver
  t.after(() => { globalThis.MutationObserver = originalObserver })

  const store = createViewStore('local')
  store.select('remote', true)
  let parked = 0
  const retain = () => retainWarmConversation(container, store, store.getLastHidden()!, () => { parked += 1 })
  const mutate = () => observe?.([{ target: conversation } as unknown as MutationRecord], {} as MutationObserver)
  return { store, page, attributes, elements, retain, mutate, parked: () => parked }
}

test('the most recently hidden conversation expires when another source is displayed', t => {
  const app = setup(t)
  assert.ok(app.retain())
  app.store.select('next')
  assert.equal(app.parked(), 0, 'preparing a target keeps the return available')
  app.store.paint('next')
  assert.equal(app.parked(), 1)
  t.mock.timers.tick(WARM_CONVERSATION_MS + 1)
  assert.equal(app.parked(), 1, 'the previous deadline was cancelled')
})

test('an overtaken return still expires even if React never commits the selection', t => {
  const app = setup(t)
  assert.ok(app.retain())
  app.store.select('local')
  t.mock.timers.tick(WARM_CONVERSATION_MS + 1)
  assert.equal(app.parked(), 0, 'the current target can finish preparing')
  app.store.select('remote')
  assert.equal(app.parked(), 1, 'the abandoned target no longer owns a warm conversation')
})

test('a pending return that spans the parking frame gives up the body when superseded', t => {
  const { store } = setup(t)
  let parks = 0
  const cancel = afterBackgroundPaint(store, 'local', () => { parks += 1 })
  store.select('local')
  t.mock.timers.tick(100)
  assert.equal(parks, 0)

  store.select('remote')
  assert.equal(parks, 0, 'parking still affords a paint after the handoff')
  t.mock.timers.tick(100)
  assert.equal(parks, 1)
  store.select('local')
  store.select('remote')
  t.mock.timers.tick(100)
  assert.equal(parks, 1)
  cancel()
})

test('changing mounts cancels a parking attempt waiting for selection to move', t => {
  const { store } = setup(t)
  const park = t.mock.fn()
  const cancel = afterBackgroundPaint(store, 'local', park)
  store.select('local')
  t.mock.timers.tick(100)
  cancel()

  store.select('remote')
  t.mock.timers.tick(100)
  assert.equal(park.mock.callCount(), 0)
})

test('a committed return cancels the previous deadline and observer', t => {
  const app = setup(t)
  const cancel = app.retain()
  assert.ok(cancel)
  app.store.select('local', true)
  cancel()
  app.elements.length = MAX_WARM_CONVERSATION_ELEMENTS + 1
  app.mutate()
  t.mock.timers.tick(WARM_CONVERSATION_MS + 1)
  assert.equal(app.parked(), 0)
})

test('the DOM budget applies at admission and throughout a warm return', t => {
  const app = setup(t)
  app.elements.length = MAX_WARM_CONVERSATION_ELEMENTS + 1
  assert.equal(app.retain(), undefined)
  app.elements.length = MAX_WARM_CONVERSATION_ELEMENTS
  assert.ok(app.retain())
  app.elements.length += 1
  app.mutate()
  assert.equal(app.parked(), 1)
})

test('a different conversation cannot inherit a warm return', t => {
  const app = setup(t)
  assert.ok(app.retain())
  app.attributes.set('data-conversation-session', 'replacement')
  app.mutate()
  assert.equal(app.parked(), 1)
})

test('hiding the application ends a warm return', t => {
  const app = setup(t)
  assert.ok(app.retain())
  app.page.visibilityState = 'hidden'
  app.page.dispatchEvent(new Event('visibilitychange'))
  assert.equal(app.parked(), 1)
  assert.equal(app.retain(), undefined)
})
