import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNavigationRegistry, placeNavigation } from '../../src/client/navigation-placement.ts'

const element = (value: object): HTMLElement => value as HTMLElement

test('presentations stay with their source, and old mounts cannot replace a new registration', () => {
  const navigation = createNavigationRegistry<string>()
  const local = element({})
  const retired = element({})
  const remote = element({})
  const releaseLocal = navigation.register('local', local)
  const releaseRetired = navigation.register('ssh', retired)
  navigation.present('local', local, true, 'local scope')
  navigation.present('ssh', retired, false, 'old SSH scope')
  const releaseRemote = navigation.register('ssh', remote)
  navigation.present('ssh', remote, true, 'new SSH scope')

  releaseRetired()
  navigation.present('ssh', retired, false, 'late old scope')
  assert.deepEqual(navigation.get('ssh'), { sourceId: 'ssh', anchor: remote, wide: true, content: 'new SSH scope' })
  assert.equal(navigation.get('local')?.content, 'local scope')
  releaseRemote()
  assert.equal(navigation.get('ssh'), undefined)
  assert.equal(navigation.get('local')?.anchor, local)
  releaseLocal()
})

test('a missing destination parks with a live scope until the destination publishes', () => {
  const navigation = createNavigationRegistry<string>()
  const local = element({})
  const remote = element({})
  const releaseLocal = navigation.register('local', local)
  navigation.present('local', local, true, 'local scope')
  const releaseRemote = navigation.register('ssh', remote)
  assert.equal(navigation.get('ssh'), undefined, 'initial boot waits for its own seat')
  assert.equal(navigation.get('ssh', 'local')?.sourceId, 'local')

  releaseLocal()
  assert.equal(navigation.get('ssh', 'local'), undefined, 'the retired scope cannot render')
  navigation.present('ssh', remote, true, 'new SSH scope')
  assert.equal(navigation.get('ssh', 'local')?.anchor, remote)
  // A different live registration can carry the parked tree after retiring the last one.
  assert.equal(navigation.get('pending', 'local')?.sourceId, 'ssh')
  releaseRemote()
  assert.equal(navigation.get('pending', 'local'), undefined)
})

test('a warm move keeps the same scrollport and uses a state-preserving DOM move', () => {
  const target = element({
    isConnected: true,
    querySelector: () => assert.fail('a state-preserving move needs no scrollport lookup or write'),
  })
  let moves = 0
  const destination = element({
    isConnected: true,
    moveBefore: (node: HTMLElement) => {
      assert.equal(node, target)
      moves += 1
    },
    appendChild: () => assert.fail('the browser has a state-preserving move'),
  })
  placeNavigation(target, destination, 200)
  assert.equal(moves, 1)
})

test('a legacy move restores the saved scroll offset and a parked target detaches', () => {
  const list = element({ scrollTop: 0 })
  const target = Object.assign(element({ querySelector: () => list, remove: () => {
    Object.assign(target, { parentElement: null })
    list.scrollTop = 0
  } }), { parentElement: null })
  const destination = element({
    appendChild: (node: HTMLElement) => {
      assert.equal(node, target)
      Object.assign(target, { parentElement: destination })
    },
  })
  placeNavigation(target, destination, 260)
  assert.equal(list.scrollTop, 260)
  placeNavigation(target, undefined, 260)
  assert.equal(target.parentElement, null)
  placeNavigation(target, destination, 260)
  assert.equal(list.scrollTop, 260)
})

test('a legacy move recovers navigation focus without scrolling or overriding a focus handoff', () => {
  const body = element({})
  const composer = element({})
  const document = { activeElement: body, body }
  const row = element({ focus: (options: FocusOptions) => {
    assert.deepEqual(options, { preventScroll: true })
    document.activeElement = row
  } })
  const target = element({
    isConnected: true,
    ownerDocument: document,
    contains: (node: HTMLElement) => node === row,
  })
  const moveTo = (nextFocus: HTMLElement) => element({ appendChild: () => {
    document.activeElement = nextFocus
  } })

  document.activeElement = row
  placeNavigation(target, moveTo(body), 0)
  assert.equal(document.activeElement, row)

  placeNavigation(target, moveTo(composer), 0)
  assert.equal(document.activeElement, composer)

  placeNavigation(target, moveTo(body), 0)
  assert.equal(document.activeElement, body)
})
