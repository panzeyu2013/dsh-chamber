import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HOST_LAUNCHER_RELATIVE,
  PACKAGED_ASAR_REQUIRED,
  WINDOWS_NATIVE_TEXTURES,
  parseAppUpdateYaml,
  verifyWindowsPack,
} from './verify-windows-pack.mjs'

const require = createRequire(import.meta.url)

function write(path, content = '') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

async function fixture(t, { signed = false, beta = false, omitAsar = [], omit = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-verify-windows-pack-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const appDir = join(root, 'win-unpacked')
  const resources = join(appDir, 'resources')
  const omitted = new Set(omit)
  const add = (path, content) => {
    const relative = path.startsWith(appDir + '\\') || path.startsWith(appDir + '/') ? path.slice(appDir.length + 1) : path
    if (!omitted.has(relative)) write(path, content)
  }
  add(join(appDir, 'dsh-chamber-electron.exe'), 'MZ')
  const asarSrc = join(root, 'asar-src')
  for (const relative of PACKAGED_ASAR_REQUIRED) {
    if (omitAsar.includes(relative)) continue
    write(join(asarSrc, relative), relative === 'dist/web/index.html' ? '<!doctype html><title>dsh-chamber</title>' : 'export {};')
  }
  const asar = require('@electron/asar')
  await asar.createPackage(asarSrc, join(resources, 'app.asar'))
  const unpacked = join(resources, 'app.asar.unpacked')
  for (const file of WINDOWS_NATIVE_TEXTURES) {
    const content = file === 'frame-forwarding.json'
      ? JSON.stringify({ platform: 'win32-x64', protocolVersion: 1, capabilities: ['transferable-tx'] })
      : file.endsWith('.LICENSE') ? 'MIT' : ''
    add(join(unpacked, 'lib', 'native', 'win32-x64', file), content)
  }
  add(join(unpacked, ...HOST_LAUNCHER_RELATIVE.split('/')), 'export {};')
  add(join(unpacked, 'dist', 'package.json'), JSON.stringify({ type: 'module' }))
  for (const [file, content] of [
    ['package.json', JSON.stringify({ name: 'pnpm', version: '11.28.5' })],
    ['bin/pnpm.cjs', ''],
    ['bin/pnpm.mjs', ''],
    ['dist/pnpm.mjs', ''],
  ]) add(join(resources, 'pnpm', ...file.split('/')), content)
  add(join(resources, 'primary-runtime', 'runtime.json'), JSON.stringify({ platform: 'win32', arch: 'x64', payload: 'complete' }))
  if (!omitted.has('resources/primary-runtime/dependencies/python/python.exe')) {
    write(join(resources, 'primary-runtime', 'dependencies', 'python', 'python.exe'), 'MZ')
  }
  if (!omitted.has('resources/primary-runtime/dependencies/python/Lib/site-packages')) {
    mkdirSync(join(resources, 'primary-runtime', 'dependencies', 'python', 'Lib', 'site-packages'), { recursive: true })
  }
  add(join(resources, 'office-skills', 'office', 'SKILL.md'), '# office\n')
  add(join(resources, 'vendor', 'dsh', 'package.json'), JSON.stringify({
    dependencies: { '@deepseek-ai/dsh': '0.1.1-rc.2' },
    dsh: { platform: 'win32-x64' },
  }))
  add(join(resources, 'vendor', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ version: '0.1.1-rc.2' }))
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
