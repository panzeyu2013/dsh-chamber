/**
 * Unit tests for the Swift parity gate's compiler resolution and assertion
 * corpus. The gate's failure mode is a silently skipped parity check: a
 * missing swiftc must stay a loud failure, and the generated assertions must
 * not shrink. Linux images install Swift under /opt/swift outside PATH, so the
 * resolver mirrors doctor.mjs's fallback (shared findExecutable).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  SWIFT_PARITY_SKIP_ENV,
  swiftAssertions,
  swiftcExecutable,
} from './verify-stream-state-swift-parity.mjs'

const TABLES = fileURLToPath(new URL('../../../packages/dsh-stream-state/tables.json', import.meta.url))
const SCRIPT = fileURLToPath(new URL('./verify-stream-state-swift-parity.mjs', import.meta.url))

test('swiftcExecutable prefers swiftc on PATH', () => {
  const calls = []
  const locate = (name, path = '') => {
    calls.push([name, path])
    return name === 'swiftc' && path === '' ? { path: '/usr/bin/swiftc' } : {}
  }
  assert.equal(swiftcExecutable(locate, 'linux'), '/usr/bin/swiftc')
  assert.deepEqual(calls, [['swiftc', '']])
})
test('swiftcExecutable falls back to /opt/swift on Linux, matching doctor', () => {
  const calls = []
  const locate = (name, path = '') => {
    calls.push([name, path])
    return name === 'swiftc' && path === '/opt/swift/usr/bin' ? { path: '/opt/swift/usr/bin/swiftc' } : {}
  }
  assert.equal(swiftcExecutable(locate, 'linux'), '/opt/swift/usr/bin/swiftc')
  assert.deepEqual(calls, [['swiftc', ''], ['swiftc', '/opt/swift/usr/bin']])
})
test('swiftcExecutable never applies the Linux fallback on other platforms', () => {
  const calls = []
  const locate = (name, path = '') => {
    calls.push([name, path])
    return {}
  }
  assert.equal(swiftcExecutable(locate, 'darwin'), undefined)
  assert.deepEqual(calls, [['swiftc', '']])
})
test('swiftcExecutable reports missing when neither PATH nor the Linux fallback has it', () => {
  assert.equal(swiftcExecutable(() => ({}), 'linux'), undefined)
})
test('the generated assertion corpus is non-empty and keeps the carrier contract', () => {
  const source = swiftAssertions(TABLES)
  assert.equal(typeof source, 'string')
  assert.ok(source.split('\n').length >= 20, 'the parity corpus must not silently shrink')
  assert.match(source, /CarrierDecision\.shouldRebuild/)
  assert.match(source, /CarrierDecision\.stallEscalationAllowed/)
  assert.match(source, /CarrierDecision\.teardownMayJudgeSilent/)
  assert.match(source, /CarrierTables\.load/)
})
test('the explicit skip switch stays loud and exit 0', () => {
  assert.equal(SWIFT_PARITY_SKIP_ENV, 'DSH_CHAMBER_SWIFT_PARITY_SKIP')
  const result = spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, [SWIFT_PARITY_SKIP_ENV]: '1' },
    encoding: 'utf8',
  })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /SKIPPED via DSH_CHAMBER_SWIFT_PARITY_SKIP=1/)
})
