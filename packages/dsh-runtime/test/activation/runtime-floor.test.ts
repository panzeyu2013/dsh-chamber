/**
 * M02 T6: the managed-runtime compatibility floor is a pure inclusive semver gate
 * (design 18 §3.4). The owner supplies the floor (desktop: the packaged builtin
 * version; gateway: package.json#dshAnchorVersion) — the module carries no literal.
 * Equal passes; higher passes; lower, unreadable and non-exact versions fail closed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  assertRuntimeMeetsCompatibilityFloor,
  runtimeMeetsCompatibilityFloor,
} from '../../src/runtime-floor.ts'

test('runtime floor: equal and higher versions pass (inclusive floor, prerelease ordering)', () => {
  assert.deepEqual(runtimeMeetsCompatibilityFloor('0.2.3-alpha.4', '0.2.3-alpha.4'), { ok: true })
  assert.deepEqual(runtimeMeetsCompatibilityFloor('0.2.3-alpha.5', '0.2.3-alpha.4'), { ok: true })
  assert.deepEqual(runtimeMeetsCompatibilityFloor('0.2.3', '0.2.3-alpha.4'), { ok: true })
  assert.deepEqual(runtimeMeetsCompatibilityFloor('0.3.0', '0.2.3-alpha.4'), { ok: true })
  assert.deepEqual(runtimeMeetsCompatibilityFloor('1.0.0', '0.9.9'), { ok: true })
})

test('runtime floor: a lower version is refused with the floor named', () => {
  const releaseBelowPrerelease = runtimeMeetsCompatibilityFloor('0.2.2', '0.2.3-alpha.4')
  assert.equal(releaseBelowPrerelease.ok, false)
  assert.match(releaseBelowPrerelease.ok ? '' : releaseBelowPrerelease.reason, /0\.2\.2 is below the compatibility floor 0\.2\.3-alpha\.4/)
  const prereleaseBelow = runtimeMeetsCompatibilityFloor('0.2.3-alpha.3', '0.2.3-alpha.4')
  assert.equal(prereleaseBelow.ok, false)
  // A prerelease is ordered before its release: the shipped anchor is a hard floor.
  assert.equal(runtimeMeetsCompatibilityFloor('0.2.3-alpha.4', '0.2.3').ok, false)
})

test('runtime floor: unreadable/unexact versions fail closed, a null floor is open', () => {
  assert.equal(runtimeMeetsCompatibilityFloor(null, '0.1.0').ok, false)
  assert.equal(runtimeMeetsCompatibilityFloor('dev-tree', '0.1.0').ok, false)
  // A null floor means the owner declared no floor (nothing to enforce).
  assert.deepEqual(runtimeMeetsCompatibilityFloor(null, null), { ok: true })
  // An unexact floor is a configuration bug, never an implicit pass.
  const badFloor = runtimeMeetsCompatibilityFloor('1.0.0', 'not-semver')
  assert.equal(badFloor.ok, false)
  assert.match(badFloor.ok ? '' : badFloor.reason, /is not exact semver/)
})

test('runtime floor: the throwing spawn form fails loudly and passes silently', () => {
  assert.doesNotThrow(() => { assertRuntimeMeetsCompatibilityFloor('0.2.3-alpha.4', '0.2.3-alpha.4') })
  assert.throws(
    () => { assertRuntimeMeetsCompatibilityFloor('0.2.2', '0.2.3-alpha.4') },
    /cannot run with this chamber build: 0\.2\.2 is below the compatibility floor 0\.2\.3-alpha\.4/,
  )
  assert.throws(
    () => { assertRuntimeMeetsCompatibilityFloor(null, '0.2.3-alpha.4') },
    /dsh runtime \(unknown\) cannot run with this chamber build: runtime version null is not exact semver/,
  )
})
