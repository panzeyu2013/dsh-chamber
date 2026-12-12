/**
 * Roster gate contract (host/roster-gate.ts): ONE authority for "the
 * authoritative roster landed / the listener is attached". These cases pin the
 * generation semantics that replaced the App's state+ref boolean mirrors and
 * the two-argument canReplayRosterIntents helper, plus a source lock that the
 * mirrors and the helper do not come back.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRosterGate, rosterSettled } from '../../src/host/roster-gate.ts'
import { startRosterAcquisition } from '../../src/app-hooks/use-roster-acquisition.ts'
import { REMOTE_ROSTER_RETRY_MS } from '../../src/host/budgets.ts'
import { appWiringFrame } from '../support/wiring-sources.ts'

test('a fresh gate is unsettled; settle() marks the CURRENT generation', () => {
  const gate = createRosterGate()
  assert.equal(gate.isSettled(), false, 'nothing landed yet')
  assert.equal(rosterSettled(gate.getSnapshot()), false)
  gate.settle()
  assert.equal(gate.isSettled(), true, 'the authoritative list landed')
})

test('invalidate() opens a new generation: the old settle no longer counts', () => {
  const gate = createRosterGate()
  gate.settle()
  gate.invalidate()
  assert.equal(gate.isSettled(), false, 'an instances-changed event must hold intents again')
  gate.settle()
  assert.equal(gate.isSettled(), true, 'the replacement generation landed')
})

test('listenerReady is a single source: set/clear round-trips', () => {
  const gate = createRosterGate()
  assert.equal(gate.isListenerReady(), false)
  gate.setListenerReady(true)
  assert.equal(gate.isListenerReady(), true)
  assert.equal(gate.getSnapshot().listenerReady, true)
  gate.setListenerReady(false)
  assert.equal(gate.isListenerReady(), false, 'teardown must be visible to the same read')
})

test('subscribers fire once per real change and no-op writes stay silent', () => {
  const gate = createRosterGate()
  let notifications = 0
  const unsubscribe = gate.subscribe(() => { notifications += 1 })
  gate.settle()
  gate.settle()
  assert.equal(notifications, 1, 'settling an already-settled generation is a no-op')
  gate.setListenerReady(true)
  gate.setListenerReady(true)
  assert.equal(notifications, 2, 'a repeated listener write is a no-op')
  gate.invalidate()
  assert.equal(notifications, 3)
  unsubscribe()
  gate.invalidate()
  assert.equal(notifications, 3, 'an unsubscribed listener is never called')
})

test('the App consumes the gate and keeps no state/ref mirror of it', () => {
  // The gate is created in app-hooks/use-app-registry.ts now; the lock reads the
  // enumerated frame so a further extraction cannot empty it.
  const app = appWiringFrame().text
  assert.match(app, /createRosterGate/, 'the App must own one gate instance')
  assert.match(app, /rosterGate\.isSettled\(\)/, 'replay decisions read the single source synchronously')
  assert.doesNotMatch(app, /remoteRosterSettledRef|rosterListenerReadyRef/, 'the mirrored refs must not come back')
  assert.doesNotMatch(app, /canReplayRosterIntents/, 'the two-authority helper must not come back')
})

test('one acquisition per committed roster cancels stale retries before effect cleanup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = createRosterGate()
  let reads = 0
  const read = async () => { reads++; return false }
  const start = () => startRosterAcquisition(gate, gate.getSnapshot(), read)
  assert.equal(start(), undefined)
  gate.invalidate()
  gate.setListenerReady(true)
  const initial = gate.getSnapshot()
  const stop = start()
  assert.equal(reads, 1)
  await Promise.resolve()
  t.mock.timers.tick(REMOTE_ROSTER_RETRY_MS)
  assert.equal(reads, 2, 'a failed read retries while still current')
  await Promise.resolve()
  gate.invalidate()
  t.mock.timers.tick(REMOTE_ROSTER_RETRY_MS)
  assert.equal(startRosterAcquisition(gate, initial, read), undefined)
  assert.equal(reads, 2, 'an old timer or effect cannot supersede a fresh read')
  stop?.()
  const replacement = start()
  gate.settle()
  await Promise.resolve()
  t.mock.timers.tick(REMOTE_ROSTER_RETRY_MS)
  assert.equal(start(), undefined)
  assert.equal(reads, 3)
  replacement?.()
  gate.invalidate()
  start()?.()
  await Promise.resolve()
  t.mock.timers.tick(REMOTE_ROSTER_RETRY_MS)
  assert.equal(reads, 4, 'unmount cancels a pending retry')
})

test('bridge subscribers only invalidate the roster, leaving reads to acquisition', () => {
  const app = appWiringFrame().text
  const listeners = app.slice(app.indexOf('const unsubscribeInstances = subscribeRosterBeforeRefresh('),
    app.indexOf('rosterGate.setListenerReady(false)'))
  assert.match(listeners, /retireSources\(\s*retiredSources === undefined\s+\? remoteRetiredSourceIds\(retiredIds\)\s+: matchingRetiredSources\(\s*retiredSources,\s+sourceId => sourceLifecyclesRef\.current!\.capture\(sourceId\)\?\.fingerprint,?\s*\),?\s*\)[\s\S]*?listener\(\)[\s\S]*?invalidateRemoteRoster,/)
  assert.match(listeners, /addEventListener\('dsh-chamber:sidecar-ready', invalidateRemoteRoster\)/)
  assert.doesNotMatch(listeners, /refreshRemotes/)
})
