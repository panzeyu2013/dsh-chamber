import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HOST_LAUNCHER_RELATIVE,
  PACKAGED_ASAR_REQUIRED,
  WINDOWS_NATIVE_TEXTURES,
  collectRuntimePeFiles,
  inspectRuntimePeFiles,
  parseAppUpdateYaml,
  verifyWindowsPack,
  verifyWindowsSigner,
} from './verify-windows-pack.mjs'
import { assertSmokeRunner, CHECK_PAGE, CLOSE_PAGE, discoverSmokeTarget, rendererReady, runtimeFailure, smokeDiagnostics, smokeLaunchEnvironment, smokePorts } from './windows-app-smoke.mjs'
import { planWindowsSigningPreflight } from './windows-signing-preflight.mjs'
import { NATIVE_TEXTURE_NAMES, inspectPeFile, isAllowedWindowsRuntimePe, nativeTextureRecord, peMachine, sha256Hex } from './native-texture-records.mjs'
import {
  RUNTIME_TREE_DESCRIPTOR_RELATIVE,
  SOURCE_RUNTIME_DESCRIPTOR_RELATIVE,
  createPreparedSourceDescriptor,
  isWindowsSigningConfigured,
  shouldComparePreparedPeBytes,
  verifyPreparedSourceDescriptor,
  writePackagedRuntimeDescriptor,
} from './runtime-tree-descriptor.mjs'
import { afterSignWindows } from './after-sign-windows.mjs'

const require = createRequire(import.meta.url)

function write(path, content = '') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function peImage(tag, machine = 0x8664) {
  const pe32Plus = machine === 0x8664 || machine === 0xaa64
  const optionalSize = pe32Plus ? 240 : 224
  const header = Buffer.alloc(0x40 + 24 + optionalSize + 40)
  header.write('MZ', 0, 'ascii')
  header.writeUInt32LE(0x40, 0x3c)
  header[0x40] = 0x50; header[0x41] = 0x45
  header.writeUInt16LE(machine, 0x44); header.writeUInt16LE(1, 0x46); header.writeUInt16LE(optionalSize, 0x54)
  header.writeUInt16LE(pe32Plus ? 0x20b : 0x10b, 0x58)
  header.writeUInt32LE(16, 0x58 + (pe32Plus ? 108 : 92))
  return Buffer.concat([header, Buffer.from(String(tag))])
}

/** Synthetic PE32 managed image with an IMAGE_COR20_HEADER; flags control AnyCPU. */
function managedPe32Bytes(flags = 0x1, { clr = true } = {}) {
  const bytes = Buffer.alloc(0x400)
  bytes.write('MZ', 0, 'ascii'); bytes.writeUInt32LE(0x40, 0x3c)
  bytes[0x40] = 0x50; bytes[0x41] = 0x45
  bytes.writeUInt16LE(0x14c, 0x44); bytes.writeUInt16LE(1, 0x46)
  bytes.writeUInt16LE(224, 0x54)
  const opt = 0x58
  bytes.writeUInt16LE(0x10b, opt)
  bytes.writeUInt32LE(16, opt + 92)
  if (clr) {
    bytes.writeUInt32LE(0x2000, opt + 96 + 14 * 8)
    bytes.writeUInt32LE(0x48, opt + 96 + 14 * 8 + 4)
  }
  const section = 0x138
  bytes.writeUInt32LE(0x200, section + 8); bytes.writeUInt32LE(0x2000, section + 12)
  bytes.writeUInt32LE(0x200, section + 16); bytes.writeUInt32LE(0x200, section + 20)
  bytes.writeUInt32LE(0x48, 0x200); bytes.writeUInt32LE(flags, 0x210)
  return bytes
}

const CUA_FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'dsh-cua-windows-win-x64')
const PNPM_VENDOR_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'pnpm', 'dist', 'vendor')

async function fixture(t, { signed = false, beta = false, omitAsar = [], omit = [], omitSourceDescriptor = false, includeCuaWindows = false, pnpmVendorFiles = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-verify-windows-pack-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const appDir = join(root, 'win-unpacked')
  const resources = join(appDir, 'resources')
  const unpacked = join(resources, 'app.asar.unpacked')
  const omitted = new Set(omit)
  const add = (path, content) => {
    const relative = path.startsWith(appDir + '\\') || path.startsWith(appDir + '/') ? path.slice(appDir.length + 1) : path
    if (!omitted.has(relative)) write(path, content)
  }
  add(join(appDir, 'dsh-chamber-electron.exe'), 'MZ')
  for (const name of NATIVE_TEXTURE_NAMES) {
    const bytes = peImage(name)
    add(join(unpacked, 'lib', 'native', 'win32-x64', `${name}.node`), bytes)
    add(join(unpacked, 'lib', 'native', 'win32-x64', `${name}.json`), JSON.stringify(nativeTextureRecord({
      name, platform: 'win32-x64', sha256: sha256Hex(bytes), protocolVersion: 1,
      capabilities: ['transferable-tx', 'producer-local-handles'],
    })))
  }
  add(join(unpacked, 'lib', 'native', 'win32-x64', 'frame-forwarding.LICENSE'), 'MIT\n')
  add(join(unpacked, 'lib', 'native', 'win32-x64', 'win-delay-load.LICENSE'), 'MIT\n')
  add(join(unpacked, ...HOST_LAUNCHER_RELATIVE.split('/')), 'export {};')
  add(join(unpacked, 'dist', 'package.json'), JSON.stringify({ type: 'module' }))
  for (const [file, content] of [
    ['package.json', JSON.stringify({ name: 'pnpm', version: '11.28.5' })],
    ['bin/pnpm.cjs', ''],
    ['bin/pnpm.mjs', ''],
    ['dist/pnpm.mjs', ''],
  ]) add(join(resources, 'pnpm', ...file.split('/')), content)
  for (const name of pnpmVendorFiles) {
    add(join(resources, 'pnpm', 'dist', 'vendor', name), readFileSync(join(PNPM_VENDOR_DIR, name)))
  }
  add(join(resources, 'primary-runtime', 'runtime.json'), JSON.stringify({ platform: 'win32', arch: 'x64', payload: 'complete' }))
  if (!omitted.has('resources/primary-runtime/dependencies/python/python.exe')) {
    write(join(resources, 'primary-runtime', 'dependencies', 'python', 'python.exe'), peImage('python'))
  }
  if (!omitted.has('resources/primary-runtime/dependencies/python/Lib/site-packages')) {
    mkdirSync(join(resources, 'primary-runtime', 'dependencies', 'python', 'Lib', 'site-packages'), { recursive: true })
  }
  mkdirSync(join(resources, 'office-skills', 'office'), { recursive: true })
  add(join(resources, 'office-skills', 'office', 'SKILL.md'), '# office\n')
  add(join(resources, 'vendor', 'dsh', 'package.json'), JSON.stringify({
    dependencies: { '@deepseek-ai/dsh': '0.1.1-rc.2' },
    dsh: { platform: 'win32-x64' },
  }))
  add(join(resources, 'vendor', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ version: '0.1.1-rc.2' }))
  add(join(resources, 'vendor', 'dsh', 'node_modules', '.bin', 'foo.cmd'), '@echo off\n')
  add(join(resources, 'vendor', 'dsh', 'node_modules', '.pnpm', 'foo@1.0.0', 'node_modules', 'foo', 'package.json'), '{"name":"foo"}\n')
  add(join(resources, 'vendor', 'dsh', 'node_modules', 'node-domexception', '.history', 'x'), 'history\n')
  if (includeCuaWindows) {
    cpSync(CUA_FIXTURE_DIR, join(resources, 'vendor', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua-windows', 'native', 'bin', 'win-x64'), { recursive: true })
  }
  const asarSrc = join(root, 'asar-src')
  for (const relative of PACKAGED_ASAR_REQUIRED) {
    if (omitAsar.includes(relative)) continue
    const content = relative === 'package.json'
      ? JSON.stringify({ name: 'dsh-chamber' }, null, 2)
      : (relative === 'dist/web/index.html' ? '<!doctype html><title>dsh-chamber</title>' : 'export {};')
    write(join(asarSrc, relative), content)
  }
  if (existsSync(unpacked)) cpSync(unpacked, asarSrc, { recursive: true, force: true })
  if (!omitSourceDescriptor) {
    const sourceDescriptor = createPreparedSourceDescriptor({
      desktopDir: resources,
      asarRoot: asarSrc,
      config: {
        extraResources: [
          { from: 'vendor/dsh', to: 'vendor/dsh', filter: ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'] },
          { from: 'vendor/dsh/node_modules', to: 'vendor/dsh/node_modules', filter: ['**/*'] },
          { from: 'primary-runtime', to: 'primary-runtime' },
          { from: 'office-skills', to: 'office-skills' },
          { from: 'pnpm', to: 'pnpm', filter: ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/**/*'] },
        ],
      },
    })
    write(join(asarSrc, ...SOURCE_RUNTIME_DESCRIPTOR_RELATIVE.split('/')), JSON.stringify(sourceDescriptor, undefined, 2) + '\n')
  }
  const asar = require('@electron/asar')
  await asar.createPackageWithOptions(asarSrc, join(resources, 'app.asar'), { unpack: '*' })
  writePackagedRuntimeDescriptor({
    resourcesDir: resources,
    env: {
      DSH_CHAMBER_BUILD_COMMIT: process.env.DSH_CHAMBER_BUILD_COMMIT ?? process.env.GITHUB_SHA ?? null,
      DSH_CHAMBER_BUILD_DIRTY: 'false',
    },
  })
  const updateLines = [
    'provider: github',
    'owner: panzeyu2013',
    'repo: dsh-chamber',
    'updaterCacheDirName: dsh-chamber-updater',
    ...(signed ? ['publisherName:', '  - CN=Test Publisher'] : []),
    ...(beta ? ['channel: beta'] : []),
  ]
  add(join(resources, 'app-update.yml'), updateLines.join('\n') + '\n')
  return { root, appDir, resources }
}

test('verifyWindowsPack accepts a complete unsigned stable win-unpacked tree', async t => {
  const fixtureValue = await fixture(t)
  const result = verifyWindowsPack({ appDir: fixtureValue.appDir, signed: false, beta: false })
  assert.deepEqual(result.problems, [])
  assert.equal(result.publisherName, null)
  assert.equal(result.update.provider, 'github')
  assert.equal(result.update.channel, undefined)
})

test('verifyWindowsPack accepts a signed beta win-unpacked tree and enforces publisherName policy', async t => {
  const fixtureValue = await fixture(t, { signed: true, beta: true })
  const result = verifyWindowsPack({ appDir: fixtureValue.appDir, signed: true, beta: true })
  assert.deepEqual(result.problems, [])
  assert.equal(result.update.channel, 'beta')
  assert.equal(result.publisherName, 'CN=Test Publisher')

  const unsignedWithPublisher = verifyWindowsPack({ appDir: fixtureValue.appDir, signed: false, beta: true })
  assert.ok(unsignedWithPublisher.problems.some(problem => problem.includes('unsigned Windows build must not write')), unsignedWithPublisher.problems.join(' | '))

  const unsigned = await fixture(t)
  const signedWithoutPublisher = verifyWindowsPack({ appDir: unsigned.appDir, signed: true, beta: false })
  assert.ok(signedWithoutPublisher.problems.some(problem => problem.includes('signed Windows build must write app-update.yml publisherName')), signedWithoutPublisher.problems.join(' | '))
})

test('verifyWindowsPack reports missing packaged Electron payload entries inside app.asar', async t => {
  const fixtureValue = await fixture(t, { omitAsar: ['dist/control-plane/index.js', 'dist/preload.cjs'] })
  const result = verifyWindowsPack({ appDir: fixtureValue.appDir, signed: false, beta: false })
  assert.ok(result.problems.some(problem => problem.includes('dist/control-plane/index.js') && problem.includes('dist/preload.cjs')), result.problems.join(' | '))
})

test('verifyWindowsPack reports missing primary-runtime, office-skills and pnpm extraResources', async t => {
  const fixtureValue = await fixture(t, {
    omit: [
      'resources/primary-runtime/dependencies/python/python.exe',
      'resources/office-skills/office/SKILL.md',
      'resources/pnpm/bin/pnpm.cjs',
    ],
  })
  const result = verifyWindowsPack({ appDir: fixtureValue.appDir, signed: false, beta: false })
  const joined = result.problems.join(' | ')
  assert.match(joined, /primary-runtime Windows Python interpreter/)
  assert.match(joined, /office skill asset/)
  assert.match(joined, /pnpm resource file/)
})

test('verifyWindowsPack reports primary-runtime metadata drift and missing site-packages', async t => {
  const fixtureValue = await fixture(t)
  writeFileSync(join(fixtureValue.resources, 'primary-runtime', 'runtime.json'), JSON.stringify({ platform: 'darwin', arch: 'arm64' }))
  rmSync(join(fixtureValue.resources, 'primary-runtime', 'dependencies', 'python', 'Lib'), { recursive: true, force: true })
  const result = verifyWindowsPack({ appDir: fixtureValue.appDir, signed: false, beta: false })
  const joined = result.problems.join(' | ')
  assert.match(joined, /platform must be win32/)
  assert.match(joined, /arch must be x64/)
  assert.match(joined, /Windows site-packages/)
})

test('verifyWindowsPack reports missing unpacked shared-texture/launcher assets and unreadable app.asar', async t => {
  const fixtureValue = await fixture(t, {
    omit: [
      'resources/app.asar.unpacked/lib/native/win32-x64/frame-forwarding.node',
      'resources/app.asar.unpacked/dist/local-host-launcher.js',
    ],
  })
  const result = verifyWindowsPack({ appDir: fixtureValue.appDir, signed: false, beta: false })
  const joined = result.problems.join(' | ')
  assert.match(joined, /missing unpacked Windows shared-texture assets/)
  assert.match(joined, /local-host-launcher\.js/)

  const badAsar = await fixture(t)
  writeFileSync(join(badAsar.resources, 'app.asar'), 'not-an-asar')
  const unreadable = verifyWindowsPack({ appDir: badAsar.appDir, signed: false, beta: false })
  assert.ok(unreadable.problems.some(problem => problem.includes('unreadable resources/app.asar')), unreadable.problems.join(' | '))
})


test('verifyWindowsPack rejects runtime descriptor tamper, missing/extra files and unpacked byte drift', async t => {
  const tampered = await fixture(t)
  writeFileSync(join(tampered.resources, 'vendor', 'dsh', 'package.json'), JSON.stringify({ changed: true }))
  assert.match(verifyWindowsPack({ appDir: tampered.appDir, signed: false }).problems.join('\n'), /runtime tree vendor\/dsh package\.json sha256 changed/)
  const missing = await fixture(t)
  rmSync(join(missing.resources, 'office-skills', 'office', 'SKILL.md'))
  assert.match(verifyWindowsPack({ appDir: missing.appDir, signed: false }).problems.join('\n'), /runtime tree office-skills is missing office\/SKILL\.md/)
  const extra = await fixture(t)
  writeFileSync(join(extra.resources, 'vendor', 'dsh', 'unexpected.txt'), 'x')
  assert.match(verifyWindowsPack({ appDir: extra.appDir, signed: false }).problems.join('\n'), /runtime tree vendor\/dsh has unexpected file unexpected\.txt/)
  const unpacked = await fixture(t)
  writeFileSync(join(unpacked.resources, 'app.asar.unpacked', 'lib', 'native', 'win32-x64', 'frame-forwarding.node'), Buffer.from('changed bytes'))
  const unpackedProblems = verifyWindowsPack({ appDir: unpacked.appDir, signed: false }).problems.join('\n')
  assert.match(unpackedProblems, /unpacked ASAR entry bytes changed: lib\/native\/win32-x64\/frame-forwarding\.node/)
  const noDescriptor = await fixture(t)
  rmSync(join(noDescriptor.resources, RUNTIME_TREE_DESCRIPTOR_RELATIVE))
  assert.match(verifyWindowsPack({ appDir: noDescriptor.appDir, signed: false }).problems.join('\n'), /missing or unreadable runtime descriptor runtime-tree\.json/)
})

test('shared-texture integrity rejects hash, PE architecture and license drift in packaged trees', async t => {
  const hash = await fixture(t)
  writeFileSync(join(hash.resources, 'app.asar.unpacked', 'lib', 'native', 'win32-x64', 'shared-texture-hop.node'), Buffer.from('drift'))
  assert.match(verifyWindowsPack({ appDir: hash.appDir, signed: false }).problems.join('\n'), /shared-texture-hop\.node sha256 differs/)
  const license = await fixture(t)
  rmSync(join(license.resources, 'app.asar.unpacked', 'lib', 'native', 'win32-x64', 'win-delay-load.LICENSE'))
  assert.match(verifyWindowsPack({ appDir: license.appDir, signed: false }).problems.join('\n'), /win-delay-load\.LICENSE/)
  const record = await fixture(t)
  const recordPath = join(record.resources, 'app.asar.unpacked', 'lib', 'native', 'win32-x64', 'shared-texture-hop.json')
  const parsed = JSON.parse(readFileSync(recordPath, 'utf8'))
  writeFileSync(recordPath, JSON.stringify({ ...parsed, sha256: '0'.repeat(64) }))
  assert.match(verifyWindowsPack({ appDir: record.appDir, signed: false }).problems.join('\n'), /shared-texture-hop\.node sha256 differs/)
})

test('runtime PE collection covers vendor/dsh, unpacked addons, primary-runtime and pnpm by PE magic', async t => {
  const value = await fixture(t)
  writeFileSync(join(value.resources, 'vendor', 'dsh', 'runtime.dll'), peImage('runtime'))
  const pyd = join(value.resources, 'primary-runtime', 'dependencies', 'python', 'Lib', 'site-packages', 'native.pyd')
  mkdirSync(dirname(pyd), { recursive: true }); writeFileSync(pyd, peImage('pyd'))
  const pnpmNode = join(value.resources, 'pnpm', 'dist', 'node_modules', 'reflink-win32-x64-msvc', 'reflink.node')
  mkdirSync(dirname(pnpmNode), { recursive: true }); writeFileSync(pnpmNode, peImage('reflink'))
  const files = collectRuntimePeFiles(value.resources)
  assert.ok(files.some(file => file.endsWith('vendor/dsh/runtime.dll')))
  assert.ok(files.some(file => file.endsWith('app.asar.unpacked/lib/native/win32-x64/frame-forwarding.node')))
  assert.ok(files.some(file => file.endsWith('primary-runtime/dependencies/python/python.exe')))
  assert.ok(files.some(file => file.endsWith('primary-runtime/dependencies/python/Lib/site-packages/native.pyd')))
  assert.ok(files.some(file => file.endsWith('pnpm/dist/node_modules/reflink-win32-x64-msvc/reflink.node')))
})


test('verifyWindowsPack accepts real dsh-cua-windows AnyCPU PE32 DLLs and x64 PE', async t => {
  const value = await fixture(t, { includeCuaWindows: true })
  const result = verifyWindowsPack({ appDir: value.appDir, signed: false })
  assert.deepEqual(result.problems, [])
  const binDir = join(value.resources, 'vendor', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua-windows', 'native', 'bin', 'win-x64')
  const managedAnyCpu = join(binDir, 'Microsoft.WindowsAPICodePack.dll')
  const x64Dll = join(binDir, 'CuaProtocol.dll')
  const x64Exe = join(binDir, 'dsh-cua-windows.exe')
  const managedInspection = inspectPeFile(managedAnyCpu)
  assert.equal(managedInspection.kind, 'pe')
  assert.equal(managedInspection.machine, 0x14c)
  assert.equal(managedInspection.managed?.anyCpu, true)
  assert.equal(inspectPeFile(x64Dll).machine, 0x8664)
  assert.equal(inspectPeFile(x64Exe).machine, 0x8664)
  const scan = inspectRuntimePeFiles(value.resources)
  for (const allowed of [managedAnyCpu, x64Dll, x64Exe]) assert.ok(scan.peFiles.includes(allowed), allowed + ' must be a runtime PE file')
})

test('verifyWindowsPack accepts real pnpm x64 fastlist and rejects bundled x86 fastlist', {
  skip: !existsSync(join(PNPM_VENDOR_DIR, 'fastlist-0.3.0-x64.exe')) || !existsSync(join(PNPM_VENDOR_DIR, 'fastlist-0.3.0-x86.exe')),
}, async t => {
  const good = await fixture(t, { pnpmVendorFiles: ['fastlist-0.3.0-x64.exe'] })
  const x64 = join(good.resources, 'pnpm', 'dist', 'vendor', 'fastlist-0.3.0-x64.exe')
  let result = verifyWindowsPack({ appDir: good.appDir, signed: false })
  assert.deepEqual(result.problems, [])
  assert.ok(result.runtimePeFiles.includes(x64), 'pnpm x64 fastlist must be kept and signed/verified')
  const bad = await fixture(t, { pnpmVendorFiles: ['fastlist-0.3.0-x64.exe', 'fastlist-0.3.0-x86.exe'] })
  const x86 = join(bad.resources, 'pnpm', 'dist', 'vendor', 'fastlist-0.3.0-x86.exe')
  result = verifyWindowsPack({ appDir: bad.appDir, signed: false })
  assert.match(result.problems.join('\n'), /runtime PE is not x64 \(machine 0x14c\): pnpm\/dist\/vendor\/fastlist-0\.3\.0-x86\.exe/)
  assert.equal(result.runtimePeFiles.includes(x86), false, 'x86 native exe must not enter Authenticode batch')
})

test('PE parser rejects truncated/out-of-bounds headers and keeps PE32/PE32+ + managed policy', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pe-parser-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (name, bytes) => { const file = join(root, name); writeFileSync(file, bytes); return file }
  const x64 = peImage('x64')
  const x86 = peImage('x86', 0x14c)
  assert.equal(peMachine(x64), 0x8664)
  assert.equal(peMachine(x86), 0x14c)
  assert.equal(peMachine(x86.subarray(0, 0x58)), null, 'missing optional header must fail closed')
  const x64File = write('x64.exe', x64)
  const x86File = write('x86.exe', x86)
  assert.deepEqual(inspectPeFile(x64File), { kind: 'pe', machine: 0x8664, managed: null })
  assert.deepEqual(inspectPeFile(x86File), { kind: 'pe', machine: 0x14c, managed: null })
  const cases = {
    'truncated-optional.exe': x64.subarray(0, 0x58),
    'zero-optional-size.exe': Object.assign(Buffer.from(x64), {}),
    'wrong-optional-magic.exe': Buffer.from(x64),
    'lfanew-out-of-bounds.exe': Buffer.from(x64),
    'section-table-out-of-bounds.exe': Buffer.from(x64),
    'raw-section-out-of-bounds.exe': Buffer.from(x64),
  }
  cases['zero-optional-size.exe'].writeUInt16LE(0, 0x54)
  cases['wrong-optional-magic.exe'].writeUInt16LE(0x10b, 0x58)
  cases['lfanew-out-of-bounds.exe'].writeUInt32LE(0x10000, 0x3c)
  cases['section-table-out-of-bounds.exe'].writeUInt16LE(2, 0x46)
  const sectionTable = 0x58 + 240
  cases['raw-section-out-of-bounds.exe'].writeUInt32LE(0x100, sectionTable + 16)
  cases['raw-section-out-of-bounds.exe'].writeUInt32LE(0x1000, sectionTable + 20)
  for (const [name, bytes] of Object.entries(cases)) {
    assert.equal(peMachine(bytes), null, name + ' must fail peMachine')
    assert.equal(inspectPeFile(write(name, bytes)).kind, 'mz-invalid', name + ' must fail inspectPeFile')
  }
  const badOptionalMagicFile = write('bad-optional-magic.exe', cases['wrong-optional-magic.exe'])
  assert.equal(inspectPeFile(badOptionalMagicFile).kind, 'mz-invalid')
})

test('isWindowsSigningConfigured distinguishes unsigned CI from signing env/config', () => {
  assert.equal(isWindowsSigningConfigured({ env: { PATH: '/usr/bin' }, packager: {} }), false)
  assert.equal(isWindowsSigningConfigured({ env: { CSC_LINK: 'secret' } }), true)
  assert.equal(isWindowsSigningConfigured({ env: { WIN_CSC_KEY_PASSWORD: 'secret' } }), true)
  assert.equal(isWindowsSigningConfigured({ env: {}, packager: { platformSpecificBuildOptions: { signtoolOptions: { certificateFile: 'cert.pfx' } } } }), true)
  assert.equal(isWindowsSigningConfigured({ env: {}, packager: { config: { cscLink: 'secret' } } }), true)
  // Electron-builder WinPackager reads signExecutable/signAndEditExecutable from
  // platformSpecificBuildOptions (config.win); explicit false disables signing
  // even when certificate env/config exists, so afterPack must compare PE bytes.
  const signedEnv = { CSC_LINK: 'secret', WIN_CSC_LINK: 'secret', WIN_CSC_KEY_PASSWORD: 'secret' }
  assert.equal(isWindowsSigningConfigured({ env: signedEnv, packager: { platformSpecificBuildOptions: { signExecutable: false } } }), false)
  assert.equal(isWindowsSigningConfigured({ env: signedEnv, packager: { platformSpecificBuildOptions: { signAndEditExecutable: false } } }), false)
  assert.equal(isWindowsSigningConfigured({ env: signedEnv, packager: { platformSpecificBuildOptions: { cscLink: 'secret', signExecutable: false } } }), false)
  assert.equal(isWindowsSigningConfigured({ env: signedEnv, packager: { config: { win: { signExecutable: false }, cscLink: 'secret' } } }), false)
  assert.equal(isWindowsSigningConfigured({ env: signedEnv, packager: { config: { win: { signAndEditExecutable: false }, cscLink: 'secret' } } }), false)
  assert.equal(isWindowsSigningConfigured({ env: signedEnv, packager: { config: { signExecutable: false, cscLink: 'secret' } } }), false)
  assert.equal(isWindowsSigningConfigured({ env: signedEnv, packager: { platformSpecificBuildOptions: { signAndEditExecutable: false }, config: { cscLink: 'secret' } } }), false)
  assert.equal(isWindowsSigningConfigured({ env: signedEnv, packager: { platformSpecificBuildOptions: { signExecutable: true, signAndEditExecutable: true }, config: { cscLink: 'secret' } } }), true)
  assert.equal(shouldComparePreparedPeBytes({ env: signedEnv, packager: { platformSpecificBuildOptions: { signExecutable: false } } }), true)
  assert.equal(shouldComparePreparedPeBytes({ env: signedEnv, packager: { platformSpecificBuildOptions: { signAndEditExecutable: false } } }), true)
  assert.equal(shouldComparePreparedPeBytes({ env: signedEnv, packager: { platformSpecificBuildOptions: { signExecutable: true } } }), false)
})
test('PE policy distinguishes managed AnyCPU DLLs from native x86 and 32-bit-required assemblies', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-managed-pe-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (name, bytes) => { const file = join(root, name); writeFileSync(file, bytes); return file }
  const anyCpu = write('any.dll', managedPe32Bytes(0x9))
  const required32 = write('required32.dll', managedPe32Bytes(0x3))
  const native = write('native.dll', managedPe32Bytes(0, { clr: false }))
  const anyCpuInspection = inspectPeFile(anyCpu)
  assert.equal(anyCpuInspection.managed?.anyCpu, true)
  assert.equal(inspectPeFile(required32).managed?.anyCpu, false)
  assert.equal(inspectPeFile(native).managed, null)
  assert.equal(isAllowedWindowsRuntimePe('any.dll', anyCpuInspection), true)
  assert.equal(isAllowedWindowsRuntimePe('any.exe', anyCpuInspection), true)
  assert.equal(isAllowedWindowsRuntimePe('any.node', anyCpuInspection), false, 'managed .node still requires x64 native')
  assert.equal(isAllowedWindowsRuntimePe('any.pyd', anyCpuInspection), false)
  assert.equal(isAllowedWindowsRuntimePe('required32.dll', inspectPeFile(required32)), false)
  assert.equal(isAllowedWindowsRuntimePe('native.dll', inspectPeFile(native)), false)
  const value = await fixture(t)
  const x86Node = join(value.resources, 'vendor', 'dsh', 'native-x86.node')
  writeFileSync(x86Node, peImage('x86', 0x14c))
  const unknownX86Exe = join(value.resources, 'primary-runtime', 'mystery-x86.exe')
  writeFileSync(unknownX86Exe, peImage('unknown-x86', 0x14c))
  const problems = verifyWindowsPack({ appDir: value.appDir, signed: false }).problems.join('\n')
  assert.match(problems, /runtime PE is not x64 \(machine 0x14c\): vendor\/dsh\/native-x86\.node/)
  assert.match(problems, /runtime PE is not x64 \(machine 0x14c\): primary-runtime\/mystery-x86\.exe/, 'unknown non-x64 PE elsewhere is still rejected')
})

test('verifyWindowsSigner enforces timestamp, thumbprint and runtime PE batch', () => {
  const calls = []
  const result = verifyWindowsSigner({
    files: ['/x/app.exe', '/x/setup.exe'],
    runtimeFiles: ['/x/vendor/dsh/runtime.dll'],
    publisherName: 'CN=Chamber',
    expectedThumbprint: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd',
    spawn: (command, args, options) => { calls.push({ command, args, options }); return { status: 0, stdout: '', stderr: '' } },
  })
  assert.equal(result.ok, true)
  const script = calls[0].args.join(' ')
  assert.match(script, /TimeStamperCertificate/)
  assert.match(script, /Thumbprint/)
  assert.match(script, /DSH_CHAMBER_SIGN_RUNTIME_FILES/)
  assert.equal(calls[0].options.env.DSH_CHAMBER_EXPECTED_THUMBPRINT, 'AABBCCDDEEFF00112233445566778899AABBCCDD')
  assert.equal(calls[0].options.env.DSH_CHAMBER_SIGN_RUNTIME_FILES, '/x/vendor/dsh/runtime.dll')
  assert.equal(verifyWindowsSigner({ files: ['/x/app.exe'], publisherName: 'CN=X', expectedThumbprint: 'not-hex', spawn: () => ({ status: 0, stdout: '', stderr: '' }) }).ok, false)
})


test('runtime PE scan never treats Mach-O/random .node as Authenticode PE and reports leftovers', async t => {
  const value = await fixture(t)
  const macho = join(value.resources, 'vendor', 'dsh', 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'frame-forwarding', 'prebuilds', 'darwin-arm64', 'frame-forwarding.node')
  mkdirSync(dirname(macho), { recursive: true })
  writeFileSync(macho, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]))
  const random = join(value.resources, 'vendor', 'dsh', 'node_modules', '@example', 'unknown.node')
  mkdirSync(dirname(random), { recursive: true })
  writeFileSync(random, Buffer.from('not a PE or Mach-O'))
  const scan = inspectRuntimePeFiles(value.resources)
  assert.equal(scan.peFiles.some(file => file.endsWith('frame-forwarding.node') && file.includes('darwin-arm64')), false)
  assert.equal(scan.peFiles.some(file => file.endsWith('unknown.node')), false)
  assert.match(scan.problems.join('\n'), /runtime \.node is not a PE x64 image/)
  assert.match(verifyWindowsPack({ appDir: value.appDir, signed: false }).problems.join('\n'), /runtime \.node is not a PE x64 image/)
})


test('verifyWindowsSigner scrubs CSC*/GH/GITHUB tokens from PowerShell spawn env', () => {
  let spawnedEnv = null
  const result = verifyWindowsSigner({
    files: ['C:\\app.exe'],
    runtimeFiles: ['C:\\app.exe'],
    publisherName: 'Test Publisher',
    expectedThumbprint: 'a'.repeat(40),
    environment: {
      PATH: 'C:\\Windows\\System32',
      CSC_LINK: 'secret-link',
      CSC_KEY_PASSWORD: 'secret-password',
      WIN_CSC_LINK: 'secret-win-link',
      WIN_CSC_KEY_PASSWORD: 'secret-win-password',
      WIN_CSC_PUBLISHER_NAME: 'secret-publisher',
      GH_TOKEN: 'gh-secret',
      GITHUB_TOKEN: 'github-secret',
      APPLE_ID: 'apple-secret',
      KEEP_ME: 'yes',
    },
    spawn: (_command, _args, options) => { spawnedEnv = options.env; return { status: 0, stdout: '', stderr: '' } },
  })
  assert.equal(result.ok, true)
  assert.equal(spawnedEnv.PATH, 'C:\\Windows\\System32')
  assert.equal(spawnedEnv.KEEP_ME, 'yes')
  for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'WIN_CSC_PUBLISHER_NAME', 'GH_TOKEN', 'GITHUB_TOKEN', 'APPLE_ID']) {
    assert.equal(Object.hasOwn(spawnedEnv, key), false, key + ' must be scrubbed from signer spawn env')
  }
  assert.equal(spawnedEnv.DSH_CHAMBER_PUBLISHER, 'Test Publisher')
})

test('verifyWindowsSigner enforces publisher/thumbprint identity on runtime PE files too', () => {
  const calls = []
  const result = verifyWindowsSigner({
    files: ['/x/app.exe'], runtimeFiles: ['/x/pnpm/reflink.node', '/x/primary-runtime/python.exe'],
    publisherName: 'CN=Chamber', expectedThumbprint: 'a'.repeat(40),
    spawn: (command, args, options) => { calls.push({ command, args, options }); return { status: 0, stdout: '', stderr: '' } },
  })
  assert.equal(result.ok, true)
  const script = calls[0].args.join(' ')
  assert.match(script, /runtime PE publisherName does not match signer subject/)
  assert.match(script, /runtime PE signer thumbprint does not match configured certificate/)
  assert.match(result.detail, /2 runtime PE/)
})

test('windows signing preflight validates secret shape without requiring external tools', () => {
  assert.equal(planWindowsSigningPreflight({ env: {}, platform: 'win32', dryRun: true }).action, 'skip')
  assert.equal(planWindowsSigningPreflight({ env: {}, platform: 'linux', requireSigned: true }).action, 'skip')
  assert.equal(planWindowsSigningPreflight({ env: {}, platform: 'win32', requireSigned: true }).action, 'fail')
  const ok = planWindowsSigningPreflight({
    env: { WIN_CSC_LINK: Buffer.from('fake-p12').toString('base64'), WIN_CSC_KEY_PASSWORD: 'secret', WIN_CSC_THUMBPRINT: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd' },
    platform: 'win32', requireSigned: true,
  })
  assert.equal(ok.action, 'run')
  assert.equal(ok.plan.linkKind, 'base64')
  assert.equal(ok.plan.hasPassword, true)
  assert.equal(JSON.stringify(ok).includes('secret'), false, 'preflight must not expose the password')
  assert.equal(planWindowsSigningPreflight({
    env: { WIN_CSC_LINK: 'missing.p12', WIN_CSC_KEY_PASSWORD: 'x' }, platform: 'win32', requireSigned: true,
  }).action, 'fail')
})


test('afterSignWindows refreshes descriptor after unpacked PE signing changes bytes', async t => {
  const value = await fixture(t)
  const nodePath = join(value.resources, 'app.asar.unpacked', 'lib', 'native', 'win32-x64', 'frame-forwarding.node')
  const signedBytes = Buffer.concat([peImage('frame'), Buffer.from('authenticode-signature')])
  writeFileSync(nodePath, signedBytes)
  // The appended signature leaves both the addon record and descriptor stale until afterSign refreshes them.
  const stale = verifyWindowsPack({ appDir: value.appDir, signed: false }).problems.join('\n')
  assert.match(stale, /unpacked ASAR entry bytes changed/)
  assert.match(stale, /frame-forwarding\.node sha256 differs/)
  await afterSignWindows({ electronPlatformName: 'win32', appOutDir: value.appDir })
  const recordPath = join(value.resources, 'app.asar.unpacked', 'lib', 'native', 'win32-x64', 'frame-forwarding.json')
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).sha256, sha256Hex(signedBytes))
  assert.deepEqual(verifyWindowsPack({ appDir: value.appDir, signed: false }).problems, [])
})


test('verifyWindowsPack validates recorded build commit/dirty against the expected release SHA', async t => {
  const value = await fixture(t)
  const descriptorPath = join(value.resources, RUNTIME_TREE_DESCRIPTOR_RELATIVE)
  const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'))
  const commit = 'a'.repeat(40)
  descriptor.build = { commit, dirty: false }
  writeFileSync(descriptorPath, JSON.stringify(descriptor, undefined, 2) + '\n')
  assert.deepEqual(verifyWindowsPack({ appDir: value.appDir, signed: false, expectedCommit: commit }).problems, [])
  assert.match(verifyWindowsPack({ appDir: value.appDir, signed: false, expectedCommit: 'b'.repeat(40) }).problems.join('\n'), /does not match expected/)
  descriptor.build.dirty = true
  writeFileSync(descriptorPath, JSON.stringify(descriptor, undefined, 2) + '\n')
  assert.match(verifyWindowsPack({ appDir: value.appDir, signed: false, expectedCommit: commit }).problems.join('\n'), /dirty must be false/)
})


test('verifyWindowsPack requires the pre-pack source runtime descriptor in app.asar', async t => {
  const value = await fixture(t, { omitSourceDescriptor: true })
  assert.match(verifyWindowsPack({ appDir: value.appDir, signed: false }).problems.join('\n'), /missing or unreadable prepared source runtime descriptor/)
})

test('parseAppUpdateYaml reads scalar and publisherName list keys', () => {
  assert.deepEqual(parseAppUpdateYaml('provider: github\npublisherName:\n  - CN=A\n  - CN=B\nchannel: beta\n'), {
    provider: 'github',
    publisherName: ['CN=A', 'CN=B'],
    channel: 'beta',
  })
})

test('verify-windows-pack CLI exits 0 for a valid tree and 1 for a missing payload', async t => {
  const script = fileURLToPath(new URL('./verify-windows-pack.mjs', import.meta.url))
  const valid = await fixture(t)
  const ok = spawnSync(process.execPath, [script, valid.appDir, '--unsigned'], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /verify-windows-pack: OK \(unsigned, stable\)/)

  const broken = await fixture(t, { omit: ['resources/office-skills/office/SKILL.md'] })
  const bad = spawnSync(process.execPath, [script, broken.appDir, '--unsigned'], { encoding: 'utf8' })
  assert.equal(bad.status, 1, bad.stdout + bad.stderr)
  assert.match(bad.stderr, /missing packaged office skill asset/)
})


test('packaged app smoke requires hosted Windows and isolates the application environment', () => {
  const vm = { GITHUB_ACTIONS: 'true', CHAMBER_SMOKE_RUNNER: 'github-hosted', RUNNER_TEMP: 'C:/runner/temp' }
  assert.throws(() => assertSmokeRunner('linux', vm), /disposable GitHub-hosted Windows runner/)
  assert.throws(() => assertSmokeRunner('win32', { ...vm, CHAMBER_SMOKE_RUNNER: 'self-hosted' }), /disposable/)
  assert.throws(() => assertSmokeRunner('win32', { ...vm, RUNNER_TEMP: '.' }), /disposable/)
  assert.doesNotThrow(() => assertSmokeRunner('win32', vm))
  const root = join('runner', 'chamber-profile')
  const env = smokeLaunchEnvironment(root, 17601, {
    Path: 'node-on-path',
    SystemRoot: 'C:/Windows',
    COMPUTERNAME: 'smoke-vm',
    PSMODULEPATH: 'C:\\Modules;C:\\Program Files\\WindowsPowerShell\\Modules;relative;\\\\remote\\share',
    HOMEPATH: 'developer-home',
    USERPROFILE: 'developer',
    LOCALAPPDATA: 'developer',
    DSH_CHAMBER_DSH_PATH: 'developer-custom-runtime',
    GITHUB_TOKEN: 'release-secret',
    WIN_CSC_KEY_PASSWORD: 'release-secret',
    NODE_OPTIONS: '--inspect',
    ELECTRON_RUN_AS_NODE: '1',
    HTTPS_PROXY: 'https://user:password@remote.test',
  })
  assert.equal(env.Path, 'node-on-path')
  assert.equal(env.PATH, undefined)
  assert.equal(env.SystemRoot, 'C:/Windows')
  assert.equal(env.COMPUTERNAME, 'smoke-vm')
  assert.equal(env.PSModulePath, 'C:\\Modules;C:\\Program Files\\WindowsPowerShell\\Modules')
  assert.equal(env.PSMODULEPATH, undefined)
  assert.equal(env.HOMEDRIVE + env.HOMEPATH, env.USERPROFILE)
  assert.equal(env.USERPROFILE, join(root, 'home'))
  assert.equal(env.LOCALAPPDATA, join(root, 'local'))
  assert.equal(env.DSH_CHAMBER_CP_PORT, '17601')
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:9')
  for (const key of ['DSH_CHAMBER_DSH_PATH', 'GITHUB_TOKEN', 'WIN_CSC_KEY_PASSWORD', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']) {
    assert.equal(env[key], undefined, key)
  }
})

test('quarantined runtime diagnostics distinguish terminal failure and never print raw IPC text', () => {
  const blocked = { runtimeBlocked: true, runtimeBlockedReason: 'credentials /private/home' }
  assert.equal(runtimeFailure(null), null)
  assert.equal(runtimeFailure({ ...blocked, phase: 'idle' }), null)
  assert.equal(runtimeFailure({ ...blocked, phase: 'failed' }), 'unclassified')
  assert.equal(runtimeFailure({ ...blocked, phase: 'failed', runtimeBlockedReason: 'EPERM at private/path' }), 'EPERM')
  assert.equal(runtimeFailure({ ...blocked, phase: 'failed', runtimeBlockedReason: 'settings/describe: private' }), 'settings/describe')
})

test('packaged smoke reports only known startup marks and fixed failure categories', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chamber-smoke-log-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(smokeDiagnostics(dir, 'secret', 'secret', 'secret'),
    'stages=none host=unreachable page=not-checked error=none quit=none')
  write(join(dir, 'logs', 'shell.log'),
    '[perf] boot when-ready +15ms\n[perf] boot sensitive-value +30ms\nERR_MODULE_NOT_FOUND private-file\n[shell] 退出清理链开始\n')
  assert.equal(smokeDiagnostics(dir, 'error', 'no-target'),
    'stages=when-ready host=error page=no-target error=ERR_MODULE_NOT_FOUND quit=started')
})

test('the packaged control plane and local DevTools use distinct ephemeral ports', async () => {
  const { port, debugPort } = await smokePorts()
  assert.notEqual(port, debugPort)
  for (const value of [port, debugPort]) assert.ok(Number.isInteger(value) && value > 0 && value <= 65535)
})

test('packaged app smoke only opens the expected local main-page DevTools socket', () => {
  const origin = 'http://127.0.0.1:17601'
  const port = 17602
  const page = {
    type: 'page',
    url: origin + '/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:17602/devtools/page/ABC-123',
  }
  const decoys = [
    { ...page, url: 'https://platform.example/' },
    { ...page, type: 'iframe' },
    { ...page, webSocketDebuggerUrl: 'ws://outside.test:17602/devtools/page/ABC-123' },
    { ...page, webSocketDebuggerUrl: 'ws://127.0.0.1:17603/devtools/page/ABC-123' },
    { ...page, webSocketDebuggerUrl: 'ws://127.0.0.1:17602/devtools/browser/ABC-123' },
  ]
  assert.equal(discoverSmokeTarget(decoys, origin, port), null)
  assert.equal(discoverSmokeTarget([...decoys, page], origin, port), page.webSocketDebuggerUrl)
})

test('desktop smoke requests normal close only on the configured main document', async () => {
  const close = new Function('window', 'location', 'setTimeout', 'return ' + CLOSE_PAGE)
  const origin = 'http://127.0.0.1:17601'
  const settings = { windowCloseBehavior: 'hide-to-tray', quitConfirmation: false }
  let closed = false
  const window = {
    dshChamber: { controlPlaneUrl: origin, settings: { get: async () => ({ settings }) } },
    close: () => { closed = true },
  }
  const pending = []
  const request = (href = origin + '/') => close(window, { origin, href }, fn => pending.push(fn))
  assert.equal(await request(origin + '/guest'), 'wrong-page')
  assert.equal(await request(), 'wrong-settings')
  settings.windowCloseBehavior = 'quit'
  settings.quitConfirmation = true
  assert.equal(await request(), 'wrong-settings')
  assert.equal(pending.length, 0)
  settings.quitConfirmation = false
  assert.equal(await request(), 'requested')
  assert.equal(closed, false)
  assert.equal(pending.length, 1)
  pending[0]()
  assert.equal(closed, true)
})

test('packaged app smoke requires the mounted visible local instance after host readiness', async () => {
  const runProbe = new Function('window', 'document', 'performance', 'location', 'return ' + CHECK_PAGE)
  const location = { origin: 'http://127.0.0.1:17601' }
  let invoked = 0
  let duringIpc = () => {}
  const window = {
    dshDesktop: {},
    __DSH_HOST_PATHS__: { pathFor: () => '' },
    dshChamber: {
      controlPlaneUrl: location.origin,
      desktopSsh: { instances_health: async () => {
        invoked++
        duringIpc()
        return { degraded: false, rosterIncomplete: false, privateValue: 'fixture-data' }
      } },
    },
  }
  const shell = {
    childElementCount: 1, inert: false, checkVisibility: () => true,
    getBoundingClientRect: () => ({ width: 640, height: 480 }),
  }
  const inView = new Map([[':scope > .instance-shell', shell]])
  const view = { querySelector: selector => inView.get(selector) ?? null }
  const active = '.instance-view[data-instance="local"][data-chamber-shell-ready]'
  const inRoot = new Map()
  const root = { querySelector: selector => inRoot.get(selector) ?? null }
  const document = { visibilityState: 'visible', getElementById: () => root }
  const performance = { getEntriesByName: () => [{}] }
  const probe = () => runProbe(window, document, performance, location)
  assert.equal(rendererReady(null), false)
  inRoot.set(':scope > .dsh-boot', {})
  assert.equal(rendererReady(await probe()), false)
  inRoot.clear()
  assert.equal(rendererReady(await probe()), false)
  inRoot.set(active, view)
  for (const [selector, reason] of [['.fatal', /fatal/u], ['.boot-gap-layer', /boot-gap/u]]) {
    inRoot.set(selector, {})
    const blocked = await probe()
    assert.equal(blocked.painted, false)
    assert.throws(() => rendererReady(blocked), reason)
    inRoot.delete(selector)
  }
  inView.set(':scope > .instance-loading', {})
  assert.equal(rendererReady(await probe()), false)
  inView.delete(':scope > .instance-loading')
  for (const patch of [
    { childElementCount: 0 }, { inert: true }, { checkVisibility: () => false },
    { getBoundingClientRect: () => ({ width: 640, height: 0 }) },
  ]) {
    inView.set(':scope > .instance-shell', { ...shell, ...patch })
    assert.equal(rendererReady(await probe()), false)
  }
  assert.equal(invoked, 0)
  inView.set(':scope > .instance-shell', shell)
  const ready = await probe()
  assert.deepEqual(ready, { page: 'ready', painted: true, desktop: true, hostPaths: true, chamber: true, ipc: true })
  assert.equal(rendererReady(ready), true)
  duringIpc = () => inRoot.set('.fatal', {})
  const failed = await probe()
  assert.throws(() => rendererReady(failed), /fatal/u)
  inRoot.clear()
  inRoot.set(active, view)
  delete window.__DSH_HOST_PATHS__
  assert.equal(rendererReady(await probe()), false)
  assert.equal(invoked, 2)
})
