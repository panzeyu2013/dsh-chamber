import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, test } from 'node:test'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { setPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { allowSessionDrop } from '../../src/client/session-drop.ts'

const source = { id: 'ssh-dev', connected: true, sourceFingerprint: 'a'.repeat(64) } as ChamberServerAggregate
const doc = () => new EventTarget() as Document
const drop = () => Object.assign(new Event('drop', { cancelable: true }), { dataTransfer: { dropEffect: 'copy' } })
afterEach(() => {
  chamberBridge.publish([])
  setPaintedSource(undefined)
})

test('only a connected row from the exact painted shell may advertise its unqualified Session id', () => {
  const document = doc()
  const { id, sourceFingerprint: proof } = source
  const allow = () => allowSessionDrop(document, id, proof, id, proof)
  setPaintedSource(id)
  assert.equal(allow(), false)
  chamberBridge.publish([source])
  assert.equal(allowSessionDrop(document, id, proof, 'local', 'local'), false)
  assert.equal(allowSessionDrop(document, id, proof, id, 'b'.repeat(64)), false)
  setPaintedSource('local')
  assert.equal(allow(), false)
  setPaintedSource(id)
  assert.equal(allow(), true)
  assert.equal(document.dispatchEvent(drop()), true)
})

test('switching or replacing a source during a drag blocks the pending drop and releases the guard', () => {
  for (const change of [() => setPaintedSource('local'), () => chamberBridge.publish([{ ...source, sourceFingerprint: 'b'.repeat(64) }])]) {
    const document = doc()
    setPaintedSource(source.id)
    chamberBridge.publish([source])
    assert.equal(allowSessionDrop(document, source.id, source.sourceFingerprint, source.id, source.sourceFingerprint), true)
    change()
    const event = drop()
    assert.equal(document.dispatchEvent(event), false)
    assert.equal(event.dataTransfer.dropEffect, 'none')
    assert.equal(document.dispatchEvent(drop()), true)
  }
})

test('the shared MIME and plain text stay inside the same-source guard, other rows only reorder', () => {
  const rows = readFileSync(new URL('../../src/client/ServerSectionRows.tsx', import.meta.url), 'utf8')
  assert.match(rows, /if \(allowSessionDrop\([^{}]+\) \{[^{}]+setData\('text\/plain', session.id\)[^{}]+setData\('application\/x-dsh-session', session.id\)\s*\} else \{[^{}]+effectAllowed = 'move'/u)
})
