import assert from 'node:assert/strict'
import test from 'node:test'
import { followNewLines } from '../src/follow-filter.ts'

/** Build a fixture timestamp `at(n)` for test date 2026-08-28T00:00:00.00nZ. */
const at = (millis: number): string => `2026-08-28T00:00:00.${String(millis).padStart(3, '0')}Z`
const line = (ts: string, text: string, stream = 'stdout') => ({ ts, stream, line: text })

test('first snapshot is emitted and an unchanged snapshot is quiet', () => {
  const lines = [line(at(0), 'a'), line(at(1), 'b')]
  const first = followNewLines(lines, [])
  assert.deepEqual(first.newLines, lines)
  assert.deepEqual(followNewLines(lines, first.nextKeys).newLines, [])
})

test('a later line with the same millisecond timestamp is emitted', () => {
  const first = followNewLines([line(at(0), 'a')], [])
  assert.deepEqual(followNewLines([line(at(0), 'a'), line(at(0), 'b')], first.nextKeys).newLines.map(row => row.line), ['b'])
})

test('identical repeated lines are counted by position', () => {
  const repeated = line(at(0), 'same')
  const first = followNewLines([repeated], [])
  assert.equal(followNewLines([repeated, repeated], first.nextKeys).newLines.length, 1)
})

test('a shifted tail window emits only the appended suffix', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((text, index) => line(at(index), text))
  const previous = followNewLines([a, b, c], []).nextKeys
  assert.deepEqual(followNewLines([b, c, d], previous).newLines, [d])
})

test('a replaced log with no overlap is emitted from its new start', () => {
  const previous = followNewLines([line(at(0), 'old')], []).nextKeys
  const replacement = [line('2026-08-28T00:01:00.000Z', 'replacement')]
  assert.deepEqual(followNewLines(replacement, previous).newLines, replacement)
})

test('empty snapshots are safe and become the next baseline', () => {
  const previous = followNewLines([line(at(0), 'old')], []).nextKeys
  assert.deepEqual(followNewLines(undefined, previous), { newLines: [], nextKeys: [] })
})

test('a rotated window of repeated raw lines preserves only a genuine suffix-prefix match', () => {
  const a = { ts: null, stream: null, line: 'x'.repeat(512) }
  const b = { ...a, line: 'boundary' }
  const repeated = Array.from({ length: 1000 }, () => a)
  const replaced = followNewLines([...repeated.slice(1), b], []).nextKeys
  assert.deepEqual(followNewLines(repeated, replaced).newLines, repeated)
  const shifted = followNewLines([b, a, b, a, b, a], []).nextKeys
  assert.deepEqual(followNewLines([a, b, a, b, a, a], shifted).newLines, [a])
})

test('overlap matches exhaustive suffix search for short windows with repeated lines', () => {
  const windows = Array.from({ length: 63 }, (_, i) => (i + 1).toString(2).slice(1).split('').map(bit => line(at(0), bit)))
  for (const before of windows) {
    const keys = followNewLines(before, []).nextKeys
    for (const after of windows) {
      let n = Math.min(before.length, after.length)
      while (n > 0 && !before.slice(-n).every((row, i) => row.line === after[i].line)) n--
      assert.deepEqual(followNewLines(after, keys).newLines, after.slice(n))
    }
  }
})
