import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { macRam, provisionRamVolume, removeOwnedScratch, runInTestRam } from './test-ram.mjs'

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'test-ram-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'scratch')
  mkdirSync(root, { mode: 0o700 })
  return { base, root, close: () => removeOwnedScratch(root), backing: 'test scratch' }
}

test('a release failure retains the original scratch initialization error and removes signal handlers', async t => {
  const { base } = fixture(t)
  const release = new Error('release failed')
  const listeners = process.listeners('SIGINT')
  const openRam = () => ({ root: join(base, 'missing'), close() { throw release } })
  await assert.rejects(runInTestRam(process.execPath, [], { openRam }), error => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.errors.length, 2)
    assert.equal(error.errors[0].code, 'ENOENT')
    assert.equal(error.errors[1], release)
    return true
  })
  assert.deepEqual(process.listeners('SIGINT'), listeners)
})

function processIsLive(pid) {
  try {
    return !execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().startsWith('Z')
  } catch {
    return false
  }
}

function macRamFakeRun(mountRoot, { createMount = true } = {}) {
  const capacity = 256 * 1024 ** 2
  const calls = []
  let name
  let containerCreated = false
  const run = (command, args, input) => {
    calls.push([command, ...args])
    if (command === '/usr/bin/plutil') return input
    if (args[0] === 'attach') return '<key>dev-entry</key><string>/dev/disk97</string>\n'
    if (args[0] === 'info' && args[2] === '/dev/disk97') {
      return containerCreated
        ? JSON.stringify({ APFSContainerReference: 'disk98' })
        : JSON.stringify({
          DeviceNode: '/dev/disk97',
          WholeDisk: true,
          VirtualOrPhysical: 'Virtual',
          BusProtocol: 'Disk Image',
          TotalSize: capacity,
        })
    }
    if (args.join(' ') === 'apfs createContainer /dev/disk97') {
      containerCreated = true
      return ''
    }
    if (args[0] === 'apfs' && args[1] === 'addVolume') {
      name = args[4]
      return ''
    }
    if (args.join(' ') === 'apfs list -plist disk98') {
      return JSON.stringify({ Containers: [{ Volumes: [{ Name: name, DeviceIdentifier: 'disk98s1' }] }] })
    }
    if (args.join(' ') === 'mount nobrowse disk98s1') {
      if (createMount) mkdirSync(join(mountRoot, name), { recursive: true })
      return ''
    }
    if (args[0] === 'info' && args[2] === join(mountRoot, name)) {
      return JSON.stringify({ MountPoint: join(mountRoot, name), FilesystemType: 'apfs' })
    }
    if (args[0] === 'detach') return ''
    throw new Error('unexpected call: ' + command + ' ' + args.join(' '))
  }
  return { calls, run, mountPath: () => join(mountRoot, name) }
}

test('macOS initialization detaches only the device from its attach result if verification fails', () => {
  const calls = []
  assert.throws(() => macRam((command, args) => {
    calls.push([command, ...args])
    if (args[0] === 'attach') {
      return '<key>dev-entry</key><string>/dev/disk97s1</string>\n'
        + '<key>dev-entry</key><string>/dev/disk97</string>\n'
    }
    if (args[0] === 'info') return 'invalid plist'
    if (args[0] === '-convert') throw new Error('conversion failed')
    return ''
  }), /conversion failed/u)
  assert.deepEqual(calls.map(([command, verb]) => [command, verb]), [
    ['/usr/bin/hdiutil', 'attach'],
    ['/usr/sbin/diskutil', 'info'],
    ['/usr/bin/plutil', '-convert'],
    ['/usr/bin/hdiutil', 'detach'],
  ])
  assert.equal(calls.at(-1).at(-1), '/dev/disk97')
})

test('the macOS RAM volume defaults to 256 MiB and honours DSH_TEST_RAM_MIB', () => {
  // The packaging leg now runs inside this volume, so the default cap is a
  // contract, not an implementation detail. Drive macRam with an injected run
  // that stops right after attach: the capacity is observable and nothing mounts.
  const attachFor = env => {
    const previous = process.env.DSH_TEST_RAM_MIB
    const calls = []
    try {
      if (env === undefined) delete process.env.DSH_TEST_RAM_MIB
      else process.env.DSH_TEST_RAM_MIB = env
      assert.throws(() => macRam((command, args) => {
        calls.push([command, ...args])
        if (args[0] === 'attach') throw new Error('stop after attach')
        return ''
      }), /stop after attach/u)
    } finally {
      if (previous === undefined) delete process.env.DSH_TEST_RAM_MIB
      else process.env.DSH_TEST_RAM_MIB = previous
    }
    return calls.find(call => call[1] === 'attach')
  }
  // hdiutil takes ram:// in 512-byte sectors.
  assert.ok(attachFor(undefined).includes('ram://524288'), 'default must be 256 MiB')
  assert.ok(attachFor('1024').includes('ram://2097152'), 'DSH_TEST_RAM_MIB must override the default')
})

test('an ambiguous attach result fails before any disk can be formatted or detached', () => {
  const calls = []
  assert.throws(() => macRam((_command, args) => {
    calls.push(args[0])
    return '<key>dev-entry</key><string>/dev/disk97</string>\n'
      + '<key>dev-entry</key><string>/dev/disk98</string>\n'
  }), /did not return one whole disk/u)
  assert.deepEqual(calls, ['attach'])
})

test('the macOS RAM volume is created unmounted and mounted with nobrowse', () => {
  const calls = []
  const run = (command, args, input) => {
    calls.push([command, ...args])
    if (command === '/usr/bin/plutil') return input
    switch (args.join(' ')) {
      case 'apfs createContainer /dev/disk97':
        return ''
      case 'info -plist /dev/disk97':
        return JSON.stringify({ APFSContainerReference: 'disk98' })
      case 'apfs addVolume disk98 APFS CTabc123 -nomount':
        return ''
      case 'apfs list -plist disk98':
        return JSON.stringify({ Containers: [{ Volumes: [{ Name: 'CTabc123', DeviceIdentifier: 'disk98s1' }] }] })
      case 'mount nobrowse disk98s1':
        return ''
      case 'info -plist /Volumes/CTabc123':
        return JSON.stringify({ MountPoint: '/Volumes/CTabc123', FilesystemType: 'apfs' })
      default:
        throw new Error('unexpected diskutil call: ' + command + ' ' + args.join(' '))
    }
  }
  const provisioned = provisionRamVolume(run, '/dev/disk97', 'CTabc123')
  assert.deepEqual(provisioned, {
    mount: '/Volumes/CTabc123',
    volumeDevice: 'disk98s1',
    volume: { MountPoint: '/Volumes/CTabc123', FilesystemType: 'apfs' },
  })
  assert.deepEqual(calls, [
    ['/usr/sbin/diskutil', 'apfs', 'createContainer', '/dev/disk97'],
    ['/usr/sbin/diskutil', 'info', '-plist', '/dev/disk97'],
    ['/usr/bin/plutil', '-convert', 'json', '-o', '-', '-'],
    ['/usr/sbin/diskutil', 'apfs', 'addVolume', 'disk98', 'APFS', 'CTabc123', '-nomount'],
    ['/usr/sbin/diskutil', 'apfs', 'list', '-plist', 'disk98'],
    ['/usr/bin/plutil', '-convert', 'json', '-o', '-', '-'],
    ['/usr/sbin/diskutil', 'mount', 'nobrowse', 'disk98s1'],
    ['/usr/sbin/diskutil', 'info', '-plist', '/Volumes/CTabc123'],
    ['/usr/bin/plutil', '-convert', 'json', '-o', '-', '-'],
  ])
  assert.ok(calls.every(call => !call.includes('eraseDisk')), 'eraseDisk auto-mounts and would show a Desktop icon')
})

test('provisionRamVolume rejects missing container/volume facts and a wrong mount point', () => {
  const cases = [
    {
      label: 'container reference',
      reachesMount: false,
      container: {},
      pattern: /did not expose an APFS container/u,
    },
    {
      label: 'volume device',
      reachesMount: false,
      volumes: { Containers: [{ Volumes: [] }] },
      pattern: /did not create the APFS volume/u,
    },
    {
      label: 'mount point',
      reachesMount: true,
      mounted: { MountPoint: '/Volumes/elsewhere', FilesystemType: 'apfs' },
      pattern: /did not mount as APFS/u,
    },
  ]
  for (const testCase of cases) {
    const calls = []
    const run = (command, args, input) => {
      calls.push([command, ...args])
      if (command === '/usr/bin/plutil') return input
      switch (args.join(' ')) {
        case 'apfs createContainer /dev/disk97':
          return ''
        case 'info -plist /dev/disk97':
          return JSON.stringify(testCase.container ?? { APFSContainerReference: 'disk98' })
        case 'apfs addVolume disk98 APFS CTabc123 -nomount':
          return ''
        case 'apfs list -plist disk98':
          return JSON.stringify(testCase.volumes
            ?? { Containers: [{ Volumes: [{ Name: 'CTabc123', DeviceIdentifier: 'disk98s1' }] }] })
        case 'mount nobrowse disk98s1':
          return ''
        case 'info -plist /Volumes/CTabc123':
          return JSON.stringify(testCase.mounted
            ?? { MountPoint: '/Volumes/CTabc123', FilesystemType: 'apfs' })
        default:
          throw new Error('unexpected call: ' + command + ' ' + args.join(' '))
      }
    }
    assert.throws(() => provisionRamVolume(run, '/dev/disk97', 'CTabc123'), testCase.pattern, testCase.label)
    if (testCase.reachesMount) assert.ok(calls.some(call => call[1] === 'mount'))
    else assert.ok(calls.every(call => call[1] !== 'mount'), testCase.label + ' must fail before mount')
  }
})

test('macRam provisions the RAM volume through the unmounted nobrowse path', () => {
  const previousMiB = process.env.DSH_TEST_RAM_MIB
  const mountRoot = mkdtempSync(join(tmpdir(), 'test-ram-mount-'))
  const { calls, run, mountPath } = macRamFakeRun(mountRoot)
  try {
    process.env.DSH_TEST_RAM_MIB = '256'
    const ram = macRam(run, mountRoot)
    try {
      assert.equal(ram.backing, 'APFS RAM disk')
      assert.equal(ram.root, join(mountPath(), 't'))
      assert.equal(readFileSync(join(mountPath(), '.metadata_never_index'), 'utf8'), '')
      assert.equal(statSync(join(mountPath(), '.metadata_never_index')).mode & 0o777, 0o600)
      assert.ok(existsSync(ram.root))
      assert.equal(statSync(ram.root).mode & 0o777, 0o700)
      const addVolume = calls.find(call => call[2] === 'addVolume')
      assert.ok(addVolume, 'macRam must provision through provisionRamVolume')
      assert.match(addVolume[5], /^CT[0-9a-f]{6}$/u)
      assert.equal(addVolume[6], '-nomount')
      assert.deepEqual(calls.find(call => call[1] === 'mount')?.slice(1), ['mount', 'nobrowse', 'disk98s1'])
      assert.ok(calls.every(call => !call.includes('eraseDisk')), 'eraseDisk would auto-mount a browsable volume')
    } finally {
      ram.close()
    }
    assert.ok(calls.some(call => call[1] === 'detach' && call[2] === '/dev/disk97'))
  } finally {
    if (previousMiB === undefined) delete process.env.DSH_TEST_RAM_MIB
    else process.env.DSH_TEST_RAM_MIB = previousMiB
    rmSync(mountRoot, { recursive: true, force: true })
  }
})

test('macRam detaches the RAM device when the mounted volume cannot be written', () => {
  const previousMiB = process.env.DSH_TEST_RAM_MIB
  const mountRoot = mkdtempSync(join(tmpdir(), 'test-ram-mount-'))
  const { calls, run } = macRamFakeRun(mountRoot, { createMount: false })
  try {
    process.env.DSH_TEST_RAM_MIB = '256'
    assert.throws(() => macRam(run, mountRoot), /ENOENT/u)
    assert.ok(calls.some(call => call[1] === 'detach' && call[2] === '/dev/disk97'))
    assert.ok(calls.every(call => !call.includes('eraseDisk')))
  } finally {
    if (previousMiB === undefined) delete process.env.DSH_TEST_RAM_MIB
    else process.env.DSH_TEST_RAM_MIB = previousMiB
    rmSync(mountRoot, { recursive: true, force: true })
  }
})

test('the RAM scope removes failed-test scratch, preserves the exit status and never follows symlinks', async t => {
  const ram = fixture(t)
  const outside = join(ram.base, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'sentinel'), 'keep')
  symlinkSync(outside, join(ram.root, 'symlink'), 'dir')
  const locked = join(ram.root, 'read-only')
  mkdirSync(locked)
  writeFileSync(join(locked, 'fixture'), 'data')
  chmodSync(locked, 0o500)
  const status = await runInTestRam(process.execPath, ['-e', "if (process.env.TMPDIR === process.argv[1] + '/') process.exit(7); process.exit(2)", ram.root],
    { openRam: () => ram })
  assert.equal(status, 7)
  assert.equal(existsSync(ram.root), false)
  assert.equal(readFileSync(join(outside, 'sentinel'), 'utf8'), 'keep')
})

test('SIGTERM stops even a detached descendant before removing RAM scratch', { timeout: 10_000 }, async t => {
  const ram = fixture(t)
  const pidFile = join(ram.base, 'descendant.pid')
  const leaf = [
    "process.on('SIGTERM', () => {})",
    "require('node:fs').writeFileSync(process.argv[1], String(process.pid))",
    'setTimeout(() => {}, 4_000)',
  ].join('\n')
  const worker = [
    "const { spawn } = require('node:child_process')",
    'spawn(process.execPath, ["-e", ' + JSON.stringify(leaf) + ', process.argv[1]], { detached: true, stdio: "ignore" })',
  ].join('\n')
  const supervisor = [
    'import { runInTestRam, removeOwnedScratch } from ' + JSON.stringify(new URL('./test-ram.mjs', import.meta.url).href),
    'const [root, worker, pidFile] = process.argv.slice(1)',
    'process.exitCode = await runInTestRam(process.execPath, ["-e", worker, pidFile], {',
    '  openRam: () => ({ root, close: () => removeOwnedScratch(root), backing: "test scratch" }),',
    '})',
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', supervisor, ram.root, worker, pidFile], { stdio: 'ignore' })
  const complete = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  t.after(() => child.kill('SIGTERM'))
  for (let attempt = 0; attempt < 200 && !existsSync(pidFile); ++attempt) await sleep(20)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  assert.ok(pid > 1 && processIsLive(pid))
  child.kill('SIGTERM')
  assert.deepEqual(await complete, { code: 143, signal: null })
  assert.equal(processIsLive(pid), false)
  assert.equal(existsSync(ram.root), false)
})
