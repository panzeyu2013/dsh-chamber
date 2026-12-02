/**
 * The launch arguments and environment shared by native assembly probes.
 *
 * Run directly: node scripts/lib/sidecar-launch.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SIDECAR_COMPILED_ENV, sidecarLaunchArgs, sidecarLaunchEnv } from './sidecar-launch.mjs'

test('the launch argv is the contract both legs pass to the sidecar', () => {
  assert.deepEqual(sidecarLaunchArgs({ userDataDir: '/tmp/u' }), ['--user-data-dir', '/tmp/u', '--port', '0'])
  assert.deepEqual(
    sidecarLaunchArgs({ userDataDir: '/tmp/u', port: 12345 }),
    ['--user-data-dir', '/tmp/u', '--port', '12345'],
  )
})

test('the launch env carries the compiled marker, the node-as-electron flag and the update opt-out', () => {
  assert.deepEqual(sidecarLaunchEnv({ KEEP: '1' }), {
    KEEP: '1',
    [SIDECAR_COMPILED_ENV]: '1',
    ELECTRON_RUN_AS_NODE: '1',
    DSH_SIDECAR_TEST_NO_UPDATE_CHECK: '1',
  })
  assert.equal(SIDECAR_COMPILED_ENV, 'DSH_CHAMBER_SIDECAR_COMPILED')
})
