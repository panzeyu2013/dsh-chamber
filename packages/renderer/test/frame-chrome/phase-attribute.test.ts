/** CSS animation pause follows the shell phase without invalidating the whole document. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { observeDockkitTabOverflow } from '../../src/dockkit-tab-overflow.ts'
import { installPhaseAttribute } from '../../src/phase-attribute.ts'
import {
  installShellVisibilityListener,
  SHELL_VISIBILITY_EVENT,
  type ShellVisibilityEventTarget,
} from '../../src/shell-visibility.ts'

const paused = 'data-chamber-animation-paused'
const tracked = 'data-chamber-instance-motion'
const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8')

function element(ownerDocument: object, inInstance = false) {
  const attributes = new Map<string, string>()
  return {
    nodeType: 1,
    isConnected: true,
    ownerDocument,
    attributes,
    closest(selector: string) { return inInstance && selector === '.instance-shell' ? this : null },
    hasAttribute(name: string) { return attributes.has(name) },
    setAttribute(name: string, value: string) { attributes.set(name, value) },
    removeAttribute(name: string) { attributes.delete(name) },
  }
}

function fireMotion(doc: EventTarget, name: 'animationstart' | 'transitionrun', owner: Element | ReturnType<typeof element>): void {
  const event = new Event(name)
  Object.defineProperty(event, 'target', { value: owner })
  doc.dispatchEvent(event)
}

function documentFixture(visibilityState: DocumentVisibilityState) {
  const target = Object.assign(new EventTarget(), { visibilityState })
  return Object.assign(target, { documentElement: element(target) })
}

test('the page installs the phase listener and CSS covers animation owners and their pseudo-elements', () => {
  const main = read('../../src/main.tsx')
  assert.match(main, /__chamberPhaseAttributeInstalled\s*=\s*installPhaseAttribute\(document\)/)
  assert.match(read('../../src/styles.css'), /\[data-chamber-animation-paused\],\s*\[data-chamber-animation-paused\]::before,\s*\[data-chamber-animation-paused\]::after,[\s\S]*?animation-play-state:\s*paused !important/)
})

test('hide finds CSS owners once, pauses later starts and resumes without a fresh layout query', () => {
  const doc = documentFixture('visible')
  const spin = element(doc)
  const scriptAnimation = element(doc)
  const later = element(doc)
  const spare = element(doc)
  let scans = 0
  Object.assign(doc, {
    getAnimations() {
      scans += 1
      return [
        { animationName: 'spin', effect: { target: spin } },
        { animationName: 'pseudo-spin', effect: { target: spin } },
        { effect: { target: scriptAnimation } },
      ]
    },
  })
  const shell = new EventTarget()
  const detach = installShellVisibilityListener(shell as unknown as ShellVisibilityEventTarget)
  const edge = (active: boolean, occluded: boolean): void => {
    shell.dispatchEvent(new CustomEvent(SHELL_VISIBILITY_EVENT, { detail: { visible: true, occluded, active } }))
  }
  const starts = (owner: typeof later): void => fireMotion(doc, 'animationstart', owner)
  const dispose = installPhaseAttribute(doc as unknown as Document)
  try {
    edge(false, false)
    assert.equal(scans, 0, 'focus alone does not change the render phase')
    edge(false, true)
    assert.equal(scans, 1)
    assert.equal(doc.documentElement.attributes.size, 0, 'background does not alter any root selector')
    assert.equal(spin.attributes.has(paused), true)
    assert.equal(scriptAnimation.attributes.has(paused), false, 'JS-controlled motion has its own owner')
    edge(true, true)
    assert.equal(scans, 1, 'another notification in the same phase does not scan')
    spin.isConnected = false
    starts(later)
    assert.equal(spin.attributes.has(paused), false, 'a later animation does not retain disconnected owners')
    assert.equal(later.attributes.has(paused), true)
    later.isConnected = false
    edge(true, false)
    assert.equal(scans, 1, 'the input-facing edge does not call getAnimations')
    assert.equal(later.attributes.has(paused), false, 'a detached owner is safe to reinsert later')
    starts(spare)
    assert.equal(spare.attributes.has(paused), false, 'foreground starts keep normal playback')
    doc.visibilityState = 'hidden'
    doc.dispatchEvent(new Event('visibilitychange'))
    starts(spare)
    assert.equal(spare.attributes.has(paused), true)
  } finally {
    dispose()
    edge(true, false)
    detach()
  }
  assert.equal(spare.attributes.has(paused), false)
  starts(spare)
  assert.equal(spare.attributes.has(paused), false, 'dispose removes the background listener')
})

test('a burst of background animations cleans up detached owners with linear work', () => {
  const doc = Object.assign(documentFixture('hidden'), { getAnimations: () => [] })
  const stop = installPhaseAttribute(doc as unknown as Document)
  let reads = 0
  const nodes = Array.from({ length: 512 }, () => {
    const node = element(doc)
    Object.defineProperty(node, 'isConnected', { configurable: true, get() { reads++; return true } })
    return node
  })
  const start = (owner: typeof nodes[number]) => fireMotion(doc, 'animationstart', owner)
  try {
    for (const node of nodes) start(node)
    assert.ok(nodes.every(node => node.attributes.has(paused)))
    assert.ok(reads <= nodes.length * 4, `unexpected full scans: ${reads} connection reads`)
    for (const node of nodes) Object.defineProperty(node, 'isConnected', { value: false })
    for (let i = 0; i < nodes.length * 2; i++) start(element(doc))
    assert.ok(nodes.every(node => !node.attributes.has(paused)), 'retired owners are released while still hidden')
  } finally { stop() }
})

test('only CSS motion owners in instance shells are marked for the hidden instance rule', () => {
  const doc = documentFixture('visible')
  const overlay = element(doc)
  const animation = element(doc, true)
  const transition = element(doc, true)
  const untouched = element(doc, true)
  const dispose = installPhaseAttribute(doc as unknown as Document)
  fireMotion(doc, 'animationstart', overlay)
  fireMotion(doc, 'animationstart', animation)
  fireMotion(doc, 'transitionrun', transition)
  assert.equal(overlay.attributes.has(tracked), false)
  assert.deepEqual([...animation.attributes.keys()], [tracked])
  assert.deepEqual([...transition.attributes.keys()], [tracked])
  assert.equal(untouched.attributes.size, 0)
  dispose()
  fireMotion(doc, 'transitionrun', untouched)
  assert.equal(untouched.attributes.size, 0)
})

test('the stylesheet fallback still starts hidden and resumes on old engines', () => {
  const doc = documentFixture('hidden')
  const root = doc.documentElement
  const dispose = installPhaseAttribute(doc as unknown as Document)
  assert.equal(root.attributes.get('data-chamber-phase'), 'background')
  doc.visibilityState = 'visible'
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(root.attributes.has('data-chamber-phase'), false)
  dispose()
})

test('Dockkit discovery stops observing the shell once the right column mounts', t => {
  const observed = new Map<object, MutationObserverFixture>()
  class MutationObserverFixture {
    readonly notify: () => void
    constructor(notify: () => void) { this.notify = notify }
    observe(target: object): void { observed.set(target, this) }
    disconnect(): void {
      for (const [target, observer] of observed) if (observer === this) observed.delete(target)
    }
  }
  class ResizeObserverFixture {
    observe(): void {}
    disconnect(): void {}
  }
  for (const [name, value] of Object.entries({
    MutationObserver: MutationObserverFixture,
    ResizeObserver: ResizeObserverFixture,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    t.after(() => {
      if (previous !== undefined) Object.defineProperty(globalThis, name, previous)
      else Reflect.deleteProperty(globalThis, name)
    })
    Object.defineProperty(globalThis, name, { value, configurable: true })
  }
  const doc = documentFixture('visible')
  const rightbar = { querySelectorAll: () => [] }
  let mounted = false
  const root = {
    ownerDocument: doc,
    querySelector(selector: string) { return mounted && selector === '[data-rightbar-col]' ? rightbar : null },
  }
  const dispose = observeDockkitTabOverflow(root as unknown as HTMLElement)
  t.after(dispose)
  assert.deepEqual([...observed.keys()], [root])
  mounted = true
  observed.get(root)?.notify()
  assert.deepEqual([...observed.keys()], [rightbar])
  doc.visibilityState = 'hidden'
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(observed.size, 0)
  doc.visibilityState = 'visible'
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.deepEqual([...observed.keys()], [rightbar])
})
