// Own the disposable filesystem and process groups for one test command.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs'
import { constants, totalmem } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import {
  TEST_GROUP_MESSAGE,
  TEST_SUPERVISOR_PID,
  signalTestGroup,
  stopTestGroups,
  testGroupsBelow,
} from './test-processes.mjs'

const RAM_ROOT = 'DSH_TEST_RAM_ROOT'
const RUN_TOKEN = 'DSH_TEST_RAM_TOKEN'
// 256 MiB default cap: the macOS packaging leg also runs inside this volume now
// (real .app copies, codesign scratch and a live hdiutil image). The cap is a
// ceiling — actual memory use depends on what the filesystem and hdiutil's
// ram:// device really allocate, which this repository does not assert.
// Measured peak for the five-file packaging suite is ≈20 MiB; 256 MiB keeps a
// wide margin without over-allocating the volume.
const DEFAULT_RAM_MIB = 256
const HDIUTIL = '/usr/bin/hdiutil'
const DISKUTIL = '/usr/sbin/diskutil'
const RAM_MARKER = '.chamber-test-run'
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

export function inheritsTestRam() {
  const root = process.env[RAM_ROOT]
  const token = process.env[RUN_TOKEN]
  const tmp = process.env.TMPDIR
  if (!root || !token || !tmp) return false
  const location = resolve(tmp)
  if (location !== root && !location.startsWith(root + sep)) return false
  try {
    return readFileSync(join(root, RAM_MARKER), 'utf8') === token
  } catch {
    return false
  }
}

function systemOutput(command, args, input) {
  // Keep the short mount/eject operations outside the terminal's signal group.
  // Ownership metadata must survive even if Ctrl-C is pressed during attach.
  const result = spawnSync(command, args, { detached: true, input, encoding: 'utf8' })
  if (result.status !== 0) {
    const reason = result.error?.message || result.stderr?.trim() || result.stdout?.trim() || String(result.signal)
    throw new Error(command + ' ' + args[0] + ' failed: ' + reason)
  }
  return result.stdout
}

function plistCommand(run, command, args) {
  const data = run(command, args)
  return JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], data))
}

/**
 * Create and mount the APFS volume for one attached RAM image without ever
 * exposing a Finder-browsable mount: a visible volume puts a disk icon on the
 * Desktop for the whole test run. The container and the volume are created
 * unmounted, then the volume is mounted with `nobrowse`, which keeps Finder
 * from presenting it (diskutil(8), mount(8)). `run` is injectable for the unit
 * test and must return the same plist/XML text as the real tools; `mountRoot`
 * is a test seam and defaults to /Volumes.
 */
export function provisionRamVolume(run, device, name, mountRoot = '/Volumes') {
  const mount = join(mountRoot, name)
  run(DISKUTIL, ['apfs', 'createContainer', device])
  const store = plistCommand(run, DISKUTIL, ['info', '-plist', device])
  const container = store?.APFSContainerReference
  if (typeof container !== 'string' || !/^disk\d+$/u.test(container)) {
    throw new Error('RAM image did not expose an APFS container: ' + device + ' (' + String(container) + ')')
  }
  run(DISKUTIL, ['apfs', 'addVolume', container, 'APFS', name, '-nomount'])
  const listing = plistCommand(run, DISKUTIL, ['apfs', 'list', '-plist', container])
  const volumes = listing?.Containers?.[0]?.Volumes
  const created = Array.isArray(volumes) ? volumes.find(entry => entry?.Name === name) : undefined
  const volumeDevice = created?.DeviceIdentifier
  if (typeof volumeDevice !== 'string' || !/^disk\d+(?:s\d+)?$/u.test(volumeDevice)) {
    throw new Error('RAM image did not create the APFS volume ' + name + ' (' + String(volumeDevice) + ')')
  }
  run(DISKUTIL, ['mount', 'nobrowse', volumeDevice])
  const mounted = plistCommand(run, DISKUTIL, ['info', '-plist', mount])
  if (mounted?.MountPoint !== mount || mounted?.FilesystemType !== 'apfs') {
    throw new Error(
      'RAM image did not mount as APFS at ' +
        mount +
        ' (' +
        String(mounted?.MountPoint) +
        ', ' +
        String(mounted?.FilesystemType) +
        ')',
    )
  }
  return { mount, volumeDevice, volume: mounted }
}

/** @param {string} [mountRoot] - test seam for the volume root; production uses /Volumes. */
export function macRam(run = systemOutput, mountRoot = '/Volumes') {
  const requestedMiB = process.env.DSH_TEST_RAM_MIB ?? String(DEFAULT_RAM_MIB)
  const capacity = Number(requestedMiB) * 1024 ** 2
  if (!/^[1-9]\d*$/u.test(requestedMiB) || !Number.isSafeInteger(capacity) || capacity >= totalmem()) {
    throw new Error('DSH_TEST_RAM_MIB must be a positive integer smaller than physical memory in MiB')
  }
  const name = 'CT' + randomBytes(3).toString('hex')
  const mount = join(mountRoot, name)
  if (existsSync(mount)) throw new Error('test RAM mount point is already in use: ' + mount)

  const attachment = run(HDIUTIL, ['attach', '-nomount', '-plist', 'ram://' + capacity / 512])
  // Record the whole disk from this attach's XML before invoking any more
  // commands. In particular, a plist conversion failure must still detach it.
  const disks = [...attachment.matchAll(/<key>dev-entry<\/key>\s*<string>(?:\/dev\/)?(disk\d+)<\/string>/gu)]
  if (disks.length !== 1) throw new Error('RAM image attachment did not return one whole disk')
  const device = '/dev/' + disks[0][1]
  /**
   * Release the whole RAM disk. A packaging test killed mid-flight can leave a
   * disk image mounted INSIDE this volume; a plain detach then fails with
   * "resource busy" and would turn an otherwise green suite red, so retry with
   * -force and, when even that fails, name the recovery command.
   */
  const close = () => {
    let last
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        run(HDIUTIL, ['detach', device])
        return
      } catch (error) {
        last = error
      }
      try {
        run(HDIUTIL, ['detach', '-force', device])
        return
      } catch (error) {
        last = error
      }
      spawnSync('/bin/sleep', [String(0.5 * (attempt + 1))])
    }
    throw new Error(
      'RAM image detach failed: ' +
        device +
        ' — ' +
        (last?.message ?? 'unknown') +
        '（若有图像仍挂在内存盘内：hdiutil info 找挂载点，再 hdiutil detach <dev> -force）',
    )
  }
  try {
    const info = plistCommand(run, DISKUTIL, ['info', '-plist', device])
    if (
      info.DeviceNode !== device ||
      info.WholeDisk !== true ||
      info.VirtualOrPhysical !== 'Virtual' ||
      info.BusProtocol !== 'Disk Image' ||
      info.TotalSize !== capacity
    ) {
      throw new Error('RAM image failed device verification: ' + device)
    }
    provisionRamVolume(run, device, name, mountRoot)
    writeFileSync(join(mount, '.metadata_never_index'), '', { mode: 0o600 })
    const root = join(mount, 't')
    mkdirSync(root, { mode: 0o700 })
    return { root, close, backing: 'APFS RAM disk', capacityMiB: Number(requestedMiB) }
  } catch (error) {
    try {
      close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], error.message + '; ' + cleanupError.message)
    }
    throw error
  }
}

export function removeOwnedScratch(root) {
  const owner = lstatSync(root)
  if (!owner.isDirectory() || owner.uid !== process.getuid()) throw new Error('unexpected test RAM root: ' + root)
  const unlock = dir => {
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.dev !== owner.dev || info.uid !== owner.uid) {
      throw new Error('unexpected directory in test RAM scratch: ' + dir)
    }
    if ((info.mode & 0o700) !== 0o700) chmodSync(dir, (info.mode & 0o7777) | 0o700)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) unlock(join(dir, entry.name))
    }
  }
  unlock(root)
  rmSync(root, { recursive: true, force: true })
}

function openTestRam() {
  if (process.platform === 'darwin') return macRam()
  if (process.platform !== 'linux') throw new Error('The RAM test supervisor requires macOS or Linux.')

  const parent = resolve(process.env.DSH_TEST_RAM_DIR ?? '/dev/shm')
  if (!existsSync(parent) || statfsSync(parent).type !== 0x01021994) {
    throw new Error('Linux tests require tmpfs at ' + parent + '. Set DSH_TEST_RAM_DIR to an executable tmpfs.')
  }
  const root = mkdtempSync(join(parent, 'ct-'))
  const close = () => removeOwnedScratch(root)
  try {
    // Several suites execute temporary helper scripts directly, including SSH
    // fixtures and Gateway installer stubs.
    const probe = join(root, '.exec-probe')
    writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    if (spawnSync(probe, [], { stdio: 'ignore' }).status !== 0) {
      throw new Error(parent + ' does not allow executing test fixtures. Set DSH_TEST_RAM_DIR to an executable tmpfs.')
    }
    rmSync(probe)
    return { root, close, backing: 'tmpfs' }
  } catch (error) {
    close()
    throw error
  }
}

function waitForCommand(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
}

function exitStatus({ code, signal }) {
  return signal ? 128 + constants.signals[signal] : (code ?? 1)
}

export async function runInTestRam(command, args, { openRam = openTestRam } = {}) {
  let ram
  let interruption
  let interruptSweep
  let active
  const groups = new Set()
  const { promise: interruptFailure, reject: failInterrupt } = Promise.withResolvers()
  const listeners = SIGNALS.map(signal => [
    signal,
    () => {
      if (interruption) return
      interruption = signal
      if (active?.pid === undefined) return
      try {
        for (const group of testGroupsBelow(groups)) groups.add(group)
        for (const group of groups) signalTestGroup(group, signal)
      } catch (error) {
        console.error('[test-ram] interrupt: ' + error.message)
      }
      interruptSweep = stopTestGroups(groups).catch(failInterrupt)
    },
  ])
  async function run() {
    ram = openRam()
    const token = randomBytes(16).toString('hex')
    writeFileSync(join(ram.root, RAM_MARKER), token, { mode: 0o600 })
    console.error(
      '[test-ram] ' +
        ram.backing +
        ' ' +
        ram.root +
        (ram.capacityMiB === undefined ? '' : ' (' + ram.capacityMiB + ' MiB)'),
    )
    await nextTurn()
    if (interruption) return exitStatus({ signal: interruption })

    active = spawn(command, args, {
      detached: true,
      env: {
        ...process.env,
        TMPDIR: ram.root + '/',
        TMP: ram.root,
        TEMP: ram.root,
        NODE_COMPILE_CACHE: join(ram.root, 'node-compile-cache'),
        [RAM_ROOT]: ram.root,
        [RUN_TOKEN]: token,
        [TEST_SUPERVISOR_PID]: String(process.pid),
      },
      stdio:
        command === process.execPath || basename(command) === 'node'
          ? ['inherit', 'inherit', 'inherit', 'ipc']
          : 'inherit',
    })
    if (active.pid !== undefined) groups.add(active.pid)
    active.on('message', message => {
      if (message?.type !== TEST_GROUP_MESSAGE || !Number.isInteger(message.group) || message.group < 2) return
      if (message.done) groups.delete(message.group)
      else {
        groups.add(message.group)
        if (interruption) signalTestGroup(message.group, interruption)
      }
    })
    const result = await Promise.race([waitForCommand(active), interruptFailure])
    return exitStatus({ ...result, signal: interruption ?? result.signal })
  }

  // Run every cleanup even when an earlier step failed. Keep the first error
  // (including setup or spawn errors) instead of masking it during release.
  const failures = []
  async function attempt(step) {
    try {
      return await step()
    } catch (error) {
      failures.push(error)
    }
  }
  let status
  for (const [signal, listener] of listeners) process.on(signal, listener)
  try {
    status = await attempt(run)
    await attempt(() => interruptSweep)
    await attempt(() => stopTestGroups(groups))
    if (ram) {
      await attempt(() => {
        ram.close()
        console.error('[test-ram] released ' + ram.root)
      })
    }
  } finally {
    for (const [signal, listener] of listeners) process.off(signal, listener)
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) {
    throw new AggregateError(failures, failures.map(error => error?.message ?? String(error)).join('; '))
  }
  return status
}

/** Re-enter an existing test entry point so its whole lifetime is owned by the RAM supervisor. */
export function superviseTestEntry() {
  return runInTestRam(process.execPath, [...process.execArgv, ...process.argv.slice(1)])
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  try {
    if (!command) throw new Error('usage: node scripts/lib/test-ram.mjs <command> [args...]')
    process.exitCode = inheritsTestRam()
      ? exitStatus(await waitForCommand(spawn(command, args, { stdio: 'inherit' })))
      : await runInTestRam(command, args)
  } catch (error) {
    console.error('[test-ram] ' + error.message)
    process.exitCode = 1
  }
}
