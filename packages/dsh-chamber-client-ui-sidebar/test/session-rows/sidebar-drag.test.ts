import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSidebarDrag, type SidebarDrag, type SidebarDragSnapshot } from '../../src/client/sidebar-drag.ts'

class Transfer {
  readonly data = new Map<string, string>()
  dropEffect: DataTransfer['dropEffect'] = 'move'
  effectAllowed: DataTransfer['effectAllowed'] = 'uninitialized'
  get types(): string[] { return [...this.data.keys()] }
  setData(type: string, value: string): void { this.data.set(type, value) }
  getData(type: string): string { return this.data.get(type) ?? '' }
  asDataTransfer(): DataTransfer { return this as unknown as DataTransfer }
}

class DragSignal extends Event {
  static readonly row = new EventTarget()
  readonly dataTransfer: DataTransfer
  constructor(type: string, dataTransfer: DataTransfer) {
    super(type, { cancelable: true })
    this.dataTransfer = dataTransfer
  }

  override get target(): EventTarget { return super.target ?? DragSignal.row }
}

const workspace: SidebarDrag = {
  kind: 'workspace', sourceId: 'local', sourceFingerprint: 'first', workspaceId: 'a', over: null,
}
const landing = { id: 'b', half: 'after' } as const

function fixture(commitError?: Error) {
  let observeDetach: () => void = () => {}
  class Observer {
    constructor(callback: () => void) { observeDetach = callback }
    observe(): void {}
    disconnect(): void {}
  }
  class ElementStub extends EventTarget {}
  const tasks = new Map<number, () => void>()
  let nextTask = 0
  const window = Object.assign(new EventTarget(), {
    MutationObserver: Observer, Element: ElementStub,
    setTimeout(callback: () => void) { tasks.set(++nextTask, callback); return nextTask },
    clearTimeout(id?: number) { if (id !== undefined) tasks.delete(id) },
  })
  const document = Object.assign(new EventTarget(), { defaultView: window, visibilityState: 'visible' })
  const list = Object.assign(new EventTarget(), { ownerDocument: document, parentNode: null, isConnected: true, contains: () => true })
  const source = Object.assign(new EventTarget(), {
    isConnected: true, ownerDocument: document, parentNode: list, closest: () => list,
  })
  let last: SidebarDragSnapshot | null = null
  const commits: { id: string; half: 'before' | 'after' }[] = []
  let released = 0
  const drag = createSidebarDrag(snapshot => { last = snapshot }, (_snapshot, over) => {
    assert.equal(last, null, 'the drop has consumed the drag before applying any change')
    if (commitError !== undefined) throw commitError
    commits.push(over)
  })
  const begin = (data = new Transfer(), state = workspace) => {
    const id = drag.begin(source as unknown as HTMLElement, data.asDataTransfer(), state, () => { released++ })
    assert.ok(id)
    return { data, id }
  }
  return {
    drag, begin, source, window, commits,
    observeDetach: () => observeDetach(),
    runDeferredCleanup: () => { for (const callback of tasks.values()) callback() },
    last: () => last,
    released: () => released,
  }
}

test('only a source-verified session can be copied while both kinds can reorder', () => {
  const { begin, drag, commits } = fixture()
  for (const referenceAllowed of [false, true]) {
    const { id, data } = begin(new Transfer(), {
      kind: 'session', sourceId: 'local', sourceFingerprint: 'first', over: null,
      placementId: 'w', accountKey: 'w', ungrouped: false, flat: false,
      pinned: false, sessionId: 'session', referenceAllowed,
    })
    assert.equal(data.getData('application/x-dsh-session'), referenceAllowed ? 'session' : '')
    assert.equal(data.getData('text/plain'), referenceAllowed ? 'session' : '')
    assert.equal(data.effectAllowed, referenceAllowed ? 'copyMove' : 'move')
    drag.hover(new DragSignal('dragover', data.asDataTransfer()), id, landing)
    drag.drop(new DragSignal('drop', data.asDataTransfer()), id, landing)
  }
  assert.deepEqual(commits, [landing, landing])
})

test('an in-list drop retires the drag even when dragend never arrives', () => {
  const { begin, drag, commits, last, released } = fixture()
  const { id, data } = begin()
  drag.hover(new DragSignal('dragover', data.asDataTransfer()), id, landing)
  data.dropEffect = 'none' // real WebKit at drop, before the dragend's move result
  const drop = new DragSignal('drop', data.asDataTransfer())
  drag.drop(drop, id, landing)
  assert.equal(drop.defaultPrevented, true)
  assert.equal(last(), null)
  assert.equal(released(), 1)
  drag.drop(drop, id, landing)
  assert.deepEqual(commits, [landing])
})

test('a preview is released even if applying the drop throws', () => {
  const error = new Error('failed commit')
  const { begin, drag, last, released } = fixture(error)
  const { id, data } = begin()
  drag.hover(new DragSignal('dragover', data.asDataTransfer()), id, landing)
  assert.throws(() => drag.drop(new DragSignal('drop', data.asDataTransfer()), id, landing), error)
  assert.equal(last(), null)
  assert.equal(released(), 1)
})

test('late cleanup and the first drag payload cannot consume a newer drag', () => {
  const { drag, begin, commits, last, released } = fixture()
  const first = begin()
  const second = begin()
  drag.cancel(first.id)
  drag.drop(new DragSignal('drop', first.data.asDataTransfer()), second.id, landing)
  assert.equal(last()?.dragId, second.id)
  assert.equal(released(), 1)
  assert.deepEqual(commits, [])
})

test('target handlers leave external drags and copied sessions alone', () => {
  const { drag, begin, last, commits } = fixture()
  const native = begin()
  const files = new Transfer()
  files.setData('Files', '')
  const external = new DragSignal('dragover', files.asDataTransfer())
  drag.hover(external, native.id, landing)
  assert.equal(external.defaultPrevented, false)
  const externalDrop = new DragSignal('drop', files.asDataTransfer())
  drag.drop(externalDrop, native.id, landing)
  assert.equal(externalDrop.defaultPrevented, false)
  drag.hover(new DragSignal('dragover', native.data.asDataTransfer()), native.id, landing)
  native.data.dropEffect = 'copy'
  drag.drop(new DragSignal('drop', native.data.asDataTransfer()), native.id, landing)
  assert.equal(last(), null)
  assert.deepEqual(commits, [])
})

test('the page fallback commits its own move to the last marker without waiting for dragend', () => {
  const { drag, begin, window, commits, last } = fixture()
  const { id, data } = begin()
  drag.hover(new DragSignal('dragover', data.asDataTransfer()), id, landing)
  window.dispatchEvent(new DragSignal('dragover', data.asDataTransfer()))
  data.dropEffect = 'none'
  window.dispatchEvent(new DragSignal('drop', data.asDataTransfer()))
  assert.equal(last(), null)
  assert.deepEqual(commits, [landing])
})

test('a drop without a move accepted on that target cannot commit the previous marker', () => {
  const { drag, begin, window, commits, last, runDeferredCleanup } = fixture()
  const { id, data } = begin()
  drag.hover(new DragSignal('dragover', data.asDataTransfer()), id, landing)
  window.dispatchEvent(new DragSignal('drop', data.asDataTransfer()))
  assert.deepEqual(commits, [])
  assert.equal(last()?.dragId, id)
  runDeferredCleanup()
  assert.equal(last(), null)
})

test('a claimed copy drop retires after dispatch even if dragend never arrives', () => {
  const { drag, begin, window, commits, last, runDeferredCleanup } = fixture()
  const { id, data } = begin()
  drag.hover(new DragSignal('dragover', data.asDataTransfer()), id, landing)
  const copy = new DragSignal('drop', data.asDataTransfer())
  copy.preventDefault()
  window.dispatchEvent(copy)
  assert.equal(last()?.dragId, id)
  runDeferredCleanup()
  assert.equal(last(), null)
  assert.deepEqual(commits, [])
})

test('the drop must carry the original ID even when its private type matches', () => {
  const { drag, begin, commits, last } = fixture()
  const { id, data } = begin()
  drag.hover(new DragSignal('dragover', data.asDataTransfer()), id, landing)
  const privateType = data.types.find(type => type.startsWith('application/x-dsh-chamber-sidebar-reorder-'))
  assert.ok(privateType)
  data.setData(privateType, 'mismatched-id')
  const drop = new DragSignal('drop', data.asDataTransfer())
  drag.drop(drop, id, landing)
  assert.equal(drop.defaultPrevented, false)
  assert.equal(last()?.dragId, id)
  assert.deepEqual(commits, [])
  drag.cancel(id)
})

test('source drops outside their section and unclaimed dragend never commit a marker', () => {
  const { drag, begin, source, window, commits, last } = fixture()
  const { id, data } = begin(new Transfer(), { kind: 'server', sourceId: 'local', sourceFingerprint: 'first', over: null })
  drag.hover(new DragSignal('dragover', data.asDataTransfer()), id, landing)
  window.dispatchEvent(new DragSignal('dragover', data.asDataTransfer()))
  assert.equal(last()?.over, null)
  source.dispatchEvent(new DragSignal('dragend', data.asDataTransfer()))
  assert.equal(last(), null)
  assert.deepEqual(commits, [])
})

test('detaching the original DOM node cancels the drag while its entity still exists', () => {
  const { source, begin, observeDetach, last, commits } = fixture()
  begin()
  source.isConnected = false
  observeDetach()
  assert.equal(last(), null)
  assert.deepEqual(commits, [])
})
