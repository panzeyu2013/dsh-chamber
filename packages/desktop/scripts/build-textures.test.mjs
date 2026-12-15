import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { textureBuildPlan } from './build-textures.mjs'

test('native inputs and receiver record agree with the pinned macOS protocol on both architectures', () => {
  const packages = join(import.meta.dirname, '../../../vendor/harness-checkout/packages')
  const contract = readFileSync(join(packages, 'shared-texture/frame-forwarding/src/host/native.ts'), 'utf8')
  for (const arch of ['x64', 'arm64']) {
    const { commands, record } = textureBuildPlan('/assembly', arch, '/headers')
    assert.equal(record.platform, 'darwin-' + arch)
    assert.ok(contract.includes('FRAME_FORWARDING_PROTOCOL_VERSION = ' + record.protocolVersion))
    assert.ok(contract.includes("['" + record.capabilities.join("', '") + "']"))
    assert.deepEqual(commands.map(command => command.addon), ['/assembly/shared-texture-hop.node', '/assembly/frame-forwarding.node'])
    const sources = commands.flatMap(command => command.args.filter(arg => arg.endsWith('.cc')))
    assert.equal(sources.length, 5)
    for (const path of sources) assert.ok(existsSync(path), path)
    for (const command of commands) {
      assert.ok(command.args.includes(arch === 'x64' ? 'x86_64' : 'arm64'))
      assert.ok(command.args.includes('-DNAPI_VERSION=8'))
    }
  }
  assert.throws(() => textureBuildPlan('/assembly', 'ia32', '/headers'))
  const capture = readFileSync(join(packages, 'computer-use/app-cast/native/macos/CaptureSession.swift'), 'utf8')
  assert.ok(capture.includes(String.raw`\"requestId\":\"stream`))
})
