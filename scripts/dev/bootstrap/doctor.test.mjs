import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { diagnose, findExecutable, swiftExecutable } from './doctor.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'chamber-doctor-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const deps = { typescript: '^7.0.2', oxlint: '1.2.3', oxfmt: '0.1.0' }
  const manifest = { packageManager: 'pnpm@11.2.3', engines: { node: '^24.1.0 || >=26.3.1' }, devDependencies: deps }
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(root, '.nvmrc'), '24.1.0\n')
  const checkout = join(root, 'vendor/harness-checkout/apps/cli')
  const scope = join(root, 'vendor/harness-packages/@deepseek-ai')
  mkdirSync(scope, { recursive: true })
  mkdirSync(checkout, { recursive: true })
  writeFileSync(join(checkout, 'package.json'), '{}')
  symlinkSync(checkout, join(scope, 'dsh'))
  const versions = {
    pnpm: '11.2.3',
    [join(root, 'node_modules/.bin/tsc')]: 'Version 7.0.3',
    [join(root, 'node_modules/.bin/oxlint')]: 'Version: ' + deps.oxlint,
    [join(root, 'node_modules/.bin/oxfmt')]: 'Version: ' + deps.oxfmt,
  }
  return {
    root,
    node: '24.1.0',
    platform: 'linux',
    arch: 'x64',
    locate: name => ({ path: name }),
    inspect: file => versions[file],
  }
}

test('a blocked pnpm shim is diagnosed but a later executable on PATH wins', t => {
  const { root } = fixture(t)
  const blocked = join(root, 'pnpm')
  writeFileSync(blocked, '', { mode: 0o644 })
  assert.deepEqual(findExecutable('pnpm', root), { blocked })
  const dir = join(root, 'bin')
  mkdirSync(dir)
  symlinkSync(process.execPath, join(dir, 'pnpm'))
  assert.deepEqual(findExecutable('pnpm', root + delimiter + dir), { path: join(dir, 'pnpm') })
})

test('reads the repo pins offline, probes local binaries, and treats Swift as optional on Linux', t => {
  const options = fixture(t)
  const notes = diagnose(options).filter(row => row.status !== 'ok')
  assert.deepEqual(
    notes.map(row => [row.label, row.status]),
    [
      ['Swift', 'warn'],
      ['swift format', 'warn'],
    ],
  )
  const errors = diagnose({
    ...options,
    platform: 'darwin',
    node: '26.3.0',
    inspect: file => (file === 'pnpm' ? '10.1.2' : file.endsWith('/oxfmt') ? undefined : options.inspect(file)),
  }).filter(row => row.status === 'error')
  assert.deepEqual(
    errors.map(row => row.label),
    ['Node', 'pnpm', 'oxfmt', 'Swift', 'Xcode'],
  )
  assert.equal(diagnose({ ...options, node: '26.3.1' })[0].status, 'ok')
})

test('missing vendor links, tools, and a pnpm permission error can all be reported before install', t => {
  const options = fixture(t)
  rmSync(join(options.root, 'vendor/harness-packages/@deepseek-ai/dsh'))
  const rows = diagnose({ ...options, locate: () => ({ blocked: '/blocked/pnpm' }), inspect: () => undefined })
  assert.match(rows.find(row => row.label === 'pnpm').detail, /不可执行.*blocked/u)
  assert.deepEqual(
    rows.filter(row => row.status === 'error').map(row => row.label),
    ['pnpm', 'Git', 'vendor', 'typescript', 'oxlint', 'oxfmt'],
  )
})

test('pnpm store drift is advisory and a missing or unreadable modules file does not prevent diagnosis', t => {
  const options = fixture(t)
  const dir = join(options.root, 'node_modules')
  mkdirSync(dir)
  const modules = join(dir, '.modules.yaml')
  const inspect = (file, args) => (args?.[0] === 'store' ? '/a/v11' : options.inspect(file))
  const store = () => diagnose({ ...options, inspect }).find(row => row.label === 'pnpm store')
  assert.equal(store(), undefined)
  writeFileSync(modules, '{')
  assert.equal(store().status, 'warn')
  writeFileSync(modules, JSON.stringify({ storeDir: '/b/v11' }))
  assert.equal(store().status, 'warn')
  assert.match(store().detail, /\/b\/v11/u)
  writeFileSync(modules, JSON.stringify({ storeDir: '/a/v11' }))
  assert.equal(store().status, 'ok')
})

test('Swift resolution prefers PATH and leaves Xcode selection alone on macOS', () => {
  const locate = (name, dirs) => (dirs ? { path: dirs + '/' + name } : {})
  assert.equal(swiftExecutable(locate, 'linux'), '/opt/swift/usr/bin/swift')
  assert.equal(swiftExecutable(locate, 'darwin'), undefined)
  assert.equal(
    swiftExecutable(() => ({ path: '/custom/swift' }), 'linux'),
    '/custom/swift',
  )
})

test('store advice uses the parent of the installed v11 store and keeps mismatches visible', t => {
  const options = fixture(t)
  const dir = join(options.root, 'node_modules')
  const parent = join(options.root, 'developer cache')
  const storeDir = join(parent, 'v11')
  mkdirSync(dir)
  mkdirSync(storeDir, { recursive: true })
  writeFileSync(join(dir, '.modules.yaml'), JSON.stringify({ storeDir }))
  const inspect = (file, args) => (args?.[0] === 'store' ? '/other/v11' : options.inspect(file))
  const row = diagnose({ ...options, inspect }).find(row => row.label === 'pnpm store')
  assert.equal(row.status, 'warn')
  assert.ok(row.detail.includes('PNPM_CONFIG_STORE_DIR 设为 ' + parent + ' 后复查'))
})
