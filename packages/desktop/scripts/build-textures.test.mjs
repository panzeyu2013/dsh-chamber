import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildWindowsTextures,
  parseDeveloperEnvironment,
  resolveNodeApiHeaders,
  resolveNodeApiInclude,
  textureBuildPlan,
  vcvarsallTarget,
  windowsTextureBuildPlan,
} from './build-textures.mjs'

test('native inputs and receiver record agree with the pinned macOS protocol on both architectures', () => {
  const packages = join(import.meta.dirname, '../../../vendor/harness-checkout/packages')
  const contract = readFileSync(join(packages, 'shared-texture/frame-forwarding/src/host/native.ts'), 'utf8')
  for (const arch of ['x64', 'arm64']) {
    const { commands, record } = textureBuildPlan('/assembly', arch, '/headers')
    assert.equal(record.platform, 'darwin-' + arch)
    assert.ok(contract.includes('FRAME_FORWARDING_PROTOCOL_VERSION = ' + record.protocolVersion))
    assert.ok(contract.includes("['" + record.capabilities.join("', '") + "']"))
    assert.deepEqual(
      commands.map(command => command.addon),
      ['/assembly/shared-texture-hop.node', '/assembly/frame-forwarding.node'],
    )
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

test('Windows plan builds hop, ingress and frame-forwarding with MSVC and Node-API headers', () => {
  const packages = join(import.meta.dirname, '../../../vendor/harness-checkout/packages')
  const contract = readFileSync(join(packages, 'shared-texture/frame-forwarding/src/host/native.ts'), 'utf8')
  const libraries = {
    'shared-texture-hop': [],
    'shared-texture-ingress': ['bcrypt.lib', 'dxgi.lib'],
    'frame-forwarding': ['d3d11.lib', 'dxgi.lib', 'advapi32.lib', 'bcrypt.lib'],
  }
  for (const arch of ['x64', 'arm64']) {
    const include = '/headers/include'
    const headers = '/headers'
    const scratch = '/scratch'
    const plan = windowsTextureBuildPlan('/assembly', arch, { include, headers, scratch })
    assert.equal(plan.platform, 'win32-' + arch)
    assert.equal(plan.record.platform, 'win32-' + arch)
    assert.deepEqual(plan.record.capabilities, ['transferable-tx', 'producer-local-handles'])
    assert.ok(contract.includes('FRAME_FORWARDING_PROTOCOL_VERSION = ' + plan.record.protocolVersion))
    assert.ok(contract.includes("['" + plan.record.capabilities.join("', '") + "']"))
    assert.deepEqual(
      plan.commands.map(command => command.name),
      ['shared-texture-hop', 'shared-texture-ingress', 'frame-forwarding'],
    )
    assert.deepEqual(
      plan.commands.map(command => command.addon),
      [
        join('/assembly', 'shared-texture-hop.node'),
        join('/assembly', 'shared-texture-ingress.node'),
        join('/assembly', 'frame-forwarding.node'),
      ],
    )
    assert.deepEqual(plan.nodeLibrary.args, [
      '/nologo',
      `/def:${join(headers, 'def', 'node_api.def')}`,
      '/name:node.exe',
      `/machine:${arch}`,
      `/out:${join(scratch, 'node.lib')}`,
    ])
    for (const command of plan.commands) {
      assert.ok(command.args.includes('/LD'))
      assert.ok(command.args.includes('/MD'))
      assert.ok(command.args.includes('/std:c++17'))
      assert.ok(command.args.includes(`/I${include}`))
      assert.ok(command.args.includes('/DNAPI_VERSION=8'))
      assert.ok(command.args.includes(`/DNODE_GYP_MODULE_NAME=${command.moduleName}`))
      assert.ok(command.args.includes('/DELAYLOAD:node.exe'))
      assert.ok(command.args.includes('delayimp.lib'))
      assert.ok(command.args.includes(plan.nodeLibrary.output))
      assert.ok(command.args.includes(`/OUT:${command.addon}`))
      assert.ok(command.args.includes(`/IMPLIB:${join(scratch, `${command.name}.lib`)}`))
      assert.ok(command.args.some(arg => arg.startsWith('/Fo')))
      for (const library of libraries[command.name]) assert.ok(command.args.includes(library), library)
      if (command.name === 'frame-forwarding') assert.ok(command.args.includes('/D_WIN32_WINNT=0x0602'))
      else assert.ok(!command.args.includes('/D_WIN32_WINNT=0x0602'))
      const sources = command.args.filter(arg => arg.endsWith('.cc'))
      assert.equal(sources.length, command.sources.length)
      for (const source of sources) assert.ok(existsSync(source), source)
      assert.ok(sources.some(source => source.endsWith('win-delay-load.cc')))
    }
    const sourceNames = plan.commands.flatMap(command => command.sources.map(source => source.split(/[\\/]/u).at(-1)))
    assert.ok(sourceNames.includes('hop-win32.cc'))
    assert.ok(sourceNames.includes('ingress-win32.cc'))
    assert.ok(sourceNames.includes('receiver.cc'))
    assert.equal(plan.commands.filter(command => command.name !== 'frame-forwarding').length, 2)
    assert.ok(plan.commands[0].sources.every(source => !source.endsWith('ingress-win32.cc')))
    assert.ok(existsSync(plan.license), plan.license)
    assert.ok(existsSync(plan.delayLoadLicense), plan.delayLoadLicense)
  }
  assert.throws(() => windowsTextureBuildPlan('/assembly', 'ia32', { include: '/h', headers: '/h', scratch: '/s' }))
  assert.throws(() => windowsTextureBuildPlan('/assembly', 'x64', { include: '', headers: '/h', scratch: '/s' }))
})

test('Windows header resolution honours explicit paths and the pinned vendor headers', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-textures-headers-'))
  try {
    mkdirSync(join(directory, 'include'))
    writeFileSync(join(directory, 'include', 'node_api.h'), '')
    mkdirSync(join(directory, 'def'))
    writeFileSync(join(directory, 'def', 'node_api.def'), '')
    const environment = { DSH_NODE_API_HEADERS: directory }
    assert.equal(resolveNodeApiHeaders(environment), directory)
    assert.equal(resolveNodeApiInclude(environment, directory), join(directory, 'include'))
    const custom = join(directory, 'custom-include')
    mkdirSync(custom)
    writeFileSync(join(custom, 'node_api.h'), '')
    assert.equal(resolveNodeApiInclude({ ...environment, DSH_NODE_INCLUDE: custom }, directory), custom)
    const vendor = join(
      import.meta.dirname,
      '../../../vendor/harness-checkout/packages/shared-texture/frame-forwarding/node_modules/node-api-headers',
    )
    if (existsSync(join(vendor, 'include', 'node_api.h')) && existsSync(join(vendor, 'def', 'node_api.def'))) {
      assert.equal(resolveNodeApiHeaders({}), vendor)
      assert.equal(resolveNodeApiInclude({}, vendor), join(vendor, 'include'))
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('Windows developer environment parsing and target selection match MSVC', () => {
  assert.equal(vcvarsallTarget('x64', 'x64'), 'x64')
  assert.equal(vcvarsallTarget('arm64', 'arm64'), 'arm64')
  assert.equal(vcvarsallTarget('x64', 'arm64'), 'x64_arm64')
  const output = [
    'vcvarsall header',
    '--- dsh-chamber native build environment ---',
    'PATH=C:\\tools;x=y',
    'NO SEQUENCE',
    '',
  ].join('\r\n')
  assert.deepEqual(parseDeveloperEnvironment(output), { PATH: 'C:\\tools;x=y' })
  assert.throws(() => parseDeveloperEnvironment('no marker'))
  if (process.platform !== 'win32') assert.throws(() => buildWindowsTextures('/assembly', 'x64'), /require Windows/u)
})
