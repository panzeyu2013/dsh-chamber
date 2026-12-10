import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createViewStore } from '../../src/host/view-store.ts'
import { createTranscriptHistorySchedule } from '../../src/transcript-history-schedule.ts'

function fixture() {
  const store = createViewStore('painted')
  let visible = true
  let now = 0
  let phase: (() => void) | undefined
  let input: (() => void) | undefined
  const frames = new Set<() => void>()
  const delivered: string[] = []
  const enqueue = createTranscriptHistorySchedule(store, {
    visible: () => visible,
    now: () => now,
    observe(onPhase, onInput) {
      phase = onPhase
      input = onInput
      return () => { phase = undefined; input = undefined }
    },
    afterPaint(run) {
      frames.add(run)
      return () => { frames.delete(run) }
    },
  })
  return {
    store, delivered,
    add: (source: string, label: string) => enqueue(source, () => { delivered.push(label) }),
    phase(next: boolean) { visible = next; phase?.() },
    input(at: number) { now = at; input?.() },
    paint(at: number) {
      now = at
      for (const run of [...frames]) { frames.delete(run); run() }
    },
    frames: () => frames.size,
    observing: () => phase !== undefined,
  }
}

test('minutes of occlusion park old history while the painted and requested views share a frame budget on return', () => {
  const f = fixture()
  f.add('other', 'background')
  f.add('pending', 'selected')
  f.add('painted', 'outgoing')
  f.add('painted', 'more')
  f.store.select('pending', false, { sessionId: 'target', signal: new AbortController().signal, stageHistory: true })
  assert.equal(f.frames(), 1)
  f.phase(false)
  assert.equal(f.frames(), 0)
  f.paint(180_000)
  assert.deepEqual(f.delivered, [])
  f.phase(true)
  f.paint(180_016)
  assert.deepEqual(f.delivered, ['selected'])
  f.paint(180_032)
  assert.deepEqual(f.delivered, ['selected', 'outgoing'])
  f.store.paint('pending')
  assert.equal(f.frames(), 0, 'the outgoing source is no longer eligible')
  f.store.select('other', true)
  f.paint(180_048)
  assert.deepEqual(f.delivered, ['selected', 'outgoing', 'background'])
  f.store.select('painted', true)
  f.paint(180_064)
  assert.deepEqual(f.delivered.at(-1), 'more')
  assert.equal(f.observing(), false)
})

test('ongoing scroll or typing defers old rows but cannot starve a reader reaching the current head', () => {
  const f = fixture()
  f.add('painted', 'first')
  f.add('painted', 'second')
  f.input(10)
  f.paint(16)
  f.input(77)
  f.paint(96)
  assert.deepEqual(f.delivered, [])
  f.paint(158)
  assert.deepEqual(f.delivered, ['first'])
  for (let t = 170; t <= 470; t += 30) {
    f.input(t)
    f.paint(t + 5)
  }
  assert.deepEqual(f.delivered, ['first', 'second'])
  assert.equal(f.frames(), 0)
})

test('replacing a parked session disposes its history work and subscriptions without mounting its source', () => {
  const f = fixture()
  const cancel = f.add('other', 'stale')
  assert.equal(f.observing(), true)
  assert.equal(f.frames(), 0)
  cancel()
  cancel()
  assert.equal(f.observing(), false)
  f.store.select('other', true)
  f.paint(60)
  assert.deepEqual(f.delivered, [])
})
