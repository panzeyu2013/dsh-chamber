import test from 'node:test'
import assert from 'node:assert/strict'
import { INTERACTIVE_WINDOW_MS, TransportRecoveryDemand } from '../../transport-recovery-demand.ts'
import type { InstanceState } from '../../transport-instance-state.ts'

const failed = () => ({ phase: 'degraded', requiresUserAction: false, reconnectTimer: null, tunnelEpoch: 3 }) as InstanceState

test('a withdrawn or expired foreground window returns a parked retry to its original deadline', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  for (const withdraw of [true, false]) {
    const state = failed()
    const demand = new TransportRecoveryDemand(() => 0)
    let starts = 0
    let focused = true
    demand.advance(state, 'foreground', true)
    if (!withdraw) t.mock.timers.tick(INTERACTIVE_WINDOW_MS - 500)
    assert.equal(demand.arm(state, 60_000, () => { starts++ }, () => focused), 1000)
    if (withdraw) { focused = false; demand.clear(state) }
    t.mock.timers.tick(1000)
    assert.equal(starts, 0)
    t.mock.timers.tick(58_999)
    assert.equal(starts, 0)
    t.mock.timers.tick(1)
    assert.equal(starts, 1)
  }
})

test('one peer proof per outage permits one generation-scoped follow-up, never an ongoing background cadence', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const state = failed()
  const demand = new TransportRecoveryDemand(() => 0)
  let starts = 0
  state.phase = 'connecting'
  assert.equal(demand.advance(state, 'peer', true), false)
  assert.equal(demand.advance(state, 'peer', true), false)
  let delay = demand.arm(state, 60_000, () => { starts++ }, () => true)
  assert.equal(delay, 0)
  t.mock.timers.tick(0)
  assert.equal(starts, 1)
  state.tunnelEpoch++
  state.phase = 'degraded'
  assert.equal(demand.advance(state, 'peer', true), false)
  delay = demand.arm(state, 60_000, () => { starts++ }, () => true)
  assert.equal(delay, 60_000)
  t.mock.timers.tick(1000)
  assert.equal(starts, 1)
  state.requiresUserAction = true
  assert.equal(demand.advance(state, 'foreground', true), false)
  assert.equal(demand.advance(state, 'wake', true), false)
})

test('a first foreground return after a failed prior wake immediately advances the existing backoff', () => {
  const state = failed()
  const demand = new TransportRecoveryDemand(() => 0)
  assert.equal(demand.advance(state, 'wake', true, 10_000), true)
  assert.equal(demand.advance(state, 'foreground', true, 10_100), true)
  assert.equal(demand.advance(state, 'foreground', true, 10_200), false)
  assert.equal(demand.advance(state, 'wake', true, 10_300), false)
})
