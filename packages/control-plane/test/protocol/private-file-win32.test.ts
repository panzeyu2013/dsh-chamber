/**
 * P-01 A5 control-plane platform policy: ownerPrivateReadOptions.
 * The Windows rename-retry policy is asserted once for all three package copies in
 * packages/desktop/test/runtime/windows-rename-parity.test.ts.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ownerPrivateReadOptions } from '../../src/private-file.ts'

test('ownerPrivateReadOptions: POSIX requires the mode and tightens only on request', () => {
  assert.deepEqual(ownerPrivateReadOptions(0o600, { platform: 'linux' }), { requiredMode: 0o600 })
  assert.deepEqual(ownerPrivateReadOptions(0o600, { platform: 'darwin', tighten: true }), {
    requiredMode: 0o600,
    tightenMode: 0o600,
  })
})

test('ownerPrivateReadOptions: win32 omits requiredMode (no POSIX mode rejection)', () => {
  assert.deepEqual(ownerPrivateReadOptions(0o600, { platform: 'win32' }), {})
  assert.deepEqual(ownerPrivateReadOptions(0o600, { platform: 'win32', tighten: true }), { tightenMode: 0o600 })
  assert.equal('requiredMode' in ownerPrivateReadOptions(0o600, { platform: 'win32', tighten: true }), false)
})
