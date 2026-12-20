/**
 * P-01 platform capability policy tests (A1/A2/A3/A10). Platform injection lets the POSIX
 * suite prove the win32 policy (no read/dir/write-handle fchmod, no directory fsync, bounded
 * rename retry) without a Windows host; the file stays platform-safe for the WIN32 leg.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertRuntimeRootNoFollow,
  atomicWriteRuntimeFileNoFollow,
  createRuntimeFileExclusiveNoFollow,
  ensurePrivateDirectoryNoFollow,
  quarantineRuntimeFileNoFollow,
  readPrivateFileNoFollow,
  readPrivateFileStateNoFollow,
  removeRuntimeFileNoFollow,
  syncPrivateDirectoryNoFollow,
  tightenPrivateDirectoryNoFollow,
} from '../../src/private-fs.ts'

function freshBase(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-private-fs-platform-'))
}

function errWithCode(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`injected ${code}`), { code })
}

test('A1: win32 reads skip parent/file fchmod; POSIX reads tighten; explicit false skips', () => {
  const base = freshBase()
  const runtimeDir = join(base, 'dsh-runtime')
  mkdirSync(runtimeDir, { mode: 0o755 })
  const file = join(runtimeDir, 'authority.json')
  writeFileSync(file, '{"ok":true}', { mode: 0o644 })
  if (process.platform !== 'win32') {
    chmodSync(runtimeDir, 0o755)
    chmodSync(file, 0o644)
  }
  const win32Chmods: number[] = []
  const win32State = readPrivateFileStateNoFollow(file, 1024, {
    platform: 'win32',
    fchmod(_fd, mode) {
      win32Chmods.push(mode)
    },
  })
  assert.equal(win32State.kind, 'present')
  assert.equal(win32Chmods.length, 0, 'win32 read path never calls fchmod on the parent or leaf')
  assert.equal(
    readPrivateFileNoFollow(file, 1024, {
      platform: 'win32',
      fchmod(_fd, mode) {
        win32Chmods.push(mode)
      },
    }).kind,
    'valid',
  )
  assert.equal(win32Chmods.length, 0, 'legacy read projection keeps the same win32 no-write policy')

  const posixChmods: number[] = []
  const posixState = readPrivateFileStateNoFollow(file, 1024, {
    platform: 'linux',
    fchmod(_fd, mode) {
      posixChmods.push(mode)
    },
  })
  assert.equal(posixState.kind, 'present')
  assert.ok(posixChmods.includes(0o700), 'POSIX read tightens the parent directory')
  assert.ok(posixChmods.includes(0o600), 'POSIX read tightens the leaf file')

  const noTightenChmods: number[] = []
  assert.equal(
    readPrivateFileStateNoFollow(file, 1024, {
      platform: 'linux',
      tightenMode: false,
      fchmod(_fd, mode) {
        noTightenChmods.push(mode)
      },
    }).kind,
    'present',
  )
  assert.deepEqual(noTightenChmods, [], 'tightenMode false remains side-effect free')
})

test('A1: assertRuntimeRootNoFollow proves existence without tightening the root', () => {
  const base = freshBase()
  const root = join(base, 'dsh-runtime')
  mkdirSync(root, { mode: 0o755 })
  assert.equal(assertRuntimeRootNoFollow(base), root)
  if (process.platform !== 'win32') {
    assert.equal(statSync(root).mode & 0o777, 0o755, 'a read assertion never rewrites mode evidence')
  }
})

test('A3 helper: tightenPrivateDirectoryNoFollow tightens on POSIX and verifies only on win32', () => {
  const base = freshBase()
  const dir = join(base, 'owned')
  mkdirSync(dir, { mode: 0o755 })
  if (process.platform !== 'win32') chmodSync(dir, 0o755)
  const win32Chmods: number[] = []
  assert.equal(
    tightenPrivateDirectoryNoFollow(dir, {
      platform: 'win32',
      fchmod(_fd, mode) {
        win32Chmods.push(mode)
      },
    }),
    true,
  )
  assert.deepEqual(win32Chmods, [], 'win32 directory verification never chmods')
  const posixChmods: number[] = []
  assert.equal(
    tightenPrivateDirectoryNoFollow(dir, {
      platform: 'linux',
      fchmod(_fd, mode) {
        posixChmods.push(mode)
      },
    }),
    true,
  )
  assert.deepEqual(posixChmods, [0o700], 'POSIX directory verification tightens to 0700')
  const notADirectory = join(base, 'plain-file')
  writeFileSync(notADirectory, 'x')
  assert.equal(tightenPrivateDirectoryNoFollow(notADirectory, { platform: 'win32' }), false)
  assert.equal(tightenPrivateDirectoryNoFollow(join(base, 'missing'), { platform: 'win32' }), false)
})

test('A2: win32 skips directory fsync while keeping identity verification; POSIX propagates it', () => {
  const base = freshBase()
  const child = join(base, 'child')
  let win32DirSyncs = 0
  ensurePrivateDirectoryNoFollow(child, {
    platform: 'win32',
    fchmod() {
      throw new Error('win32 directory fchmod must not run')
    },
    fsync(fd) {
      if (fstatSync(fd).isDirectory()) {
        win32DirSyncs += 1
        throw errWithCode('EPERM')
      }
    },
  })
  assert.equal(win32DirSyncs, 0, 'win32 never flushes a directory handle')
  assert.equal(existsSync(child), true)

  let posixDirSyncs = 0
  assert.throws(
    () =>
      ensurePrivateDirectoryNoFollow(join(base, 'posix-child'), {
        platform: 'linux',
        fchmod() {},
        fsync(fd) {
          if (fstatSync(fd).isDirectory()) {
            posixDirSyncs += 1
            throw errWithCode('EPERM')
          }
        },
      }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'EPERM',
  )
  assert.ok(posixDirSyncs > 0, 'POSIX directory durability still fsyncs')

  syncPrivateDirectoryNoFollow(base, 'base', {
    platform: 'win32',
    fsync() {
      throw errWithCode('EPERM')
    },
  })
  assert.throws(
    () =>
      syncPrivateDirectoryNoFollow(base, 'base', {
        platform: 'linux',
        fsync() {
          throw errWithCode('EPERM')
        },
      }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'EPERM',
  )
})

test('A2/A10: win32 write paths skip directory fsync and write-handle fchmod; POSIX keeps both', () => {
  const win32Base = freshBase()
  const file = join(win32Base, 'dsh-runtime', 'atomic.json')
  const win32Chmods: number[] = []
  let win32DirSyncs = 0
  const win32Deps = {
    platform: 'win32' as const,
    fchmod(_fd: number, mode: number) {
      win32Chmods.push(mode)
    },
    fsync(fd: number) {
      if (fstatSync(fd).isDirectory()) {
        win32DirSyncs += 1
        throw errWithCode('EPERM')
      }
    },
  }
  atomicWriteRuntimeFileNoFollow(win32Base, file, 'first', win32Deps)
  assert.equal(readFileSync(file, 'utf8'), 'first')
  createRuntimeFileExclusiveNoFollow(win32Base, join(win32Base, 'dsh-runtime', 'exclusive.json'), 'second', win32Deps)
  removeRuntimeFileNoFollow(win32Base, file, win32Deps)
  assert.equal(existsSync(file), false)
  assert.deepEqual(win32Chmods, [], 'win32 never fchmods a write handle')
  assert.equal(win32DirSyncs, 0, 'win32 write paths never fsync a directory')

  const posixBase = freshBase()
  const posixFile = join(posixBase, 'dsh-runtime', 'atomic.json')
  const posixChmods: number[] = []
  let posixDirSyncs = 0
  assert.throws(
    () =>
      atomicWriteRuntimeFileNoFollow(posixBase, posixFile, 'published', {
        platform: 'linux',
        fchmod(_fd, mode) {
          posixChmods.push(mode)
        },
        fsync(fd) {
          if (fstatSync(fd).isDirectory() && existsSync(posixFile)) {
            posixDirSyncs += 1
            throw errWithCode('EPERM')
          }
        },
      }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'EPERM',
  )
  assert.ok(posixChmods.includes(0o600), 'POSIX write handle is tightened to 0600')
  assert.ok(posixDirSyncs > 0, 'POSIX write commit fsyncs the parent directory')
  assert.equal(readFileSync(posixFile, 'utf8'), 'published', 'published rename stays visible on fsync failure')
})

test('A10: atomic write and quarantine retry transient win32 renames with bounded delays', () => {
  const base = freshBase()
  const runtimeDir = join(base, 'dsh-runtime')
  mkdirSync(runtimeDir, { mode: 0o700 })
  const file = join(runtimeDir, 'retry.json')
  const delays: number[] = []
  let renameAttempts = 0
  atomicWriteRuntimeFileNoFollow(base, file, 'retried', {
    platform: 'win32',
    rename(source, destination) {
      renameAttempts += 1
      if (renameAttempts <= 2) throw errWithCode('EPERM')
      renameSync(source, destination)
    },
    renameSleepSync(ms) {
      delays.push(ms)
    },
  })
  assert.equal(renameAttempts, 3)
  assert.deepEqual(delays, [100, 250])
  assert.equal(readFileSync(file, 'utf8'), 'retried')

  const outsideAttempts = { count: 0 }
  const outsideDelays: number[] = []
  const renameError = errWithCode('EPERM')
  const posixBase = freshBase()
  const posixRuntime = join(posixBase, 'dsh-runtime')
  mkdirSync(posixRuntime, { mode: 0o700 })
  assert.throws(
    () =>
      atomicWriteRuntimeFileNoFollow(posixBase, join(posixRuntime, 'no-retry.json'), 'x', {
        platform: 'linux',
        // On Windows a real fchmod can fail with EPERM before the injected rename.
        fchmod() {},
        fsync() {},
        rename() {
          outsideAttempts.count += 1
          throw renameError
        },
        renameSleepSync(ms) {
          outsideDelays.push(ms)
        },
      }),
    (error: unknown) => error === renameError,
  )
  assert.equal(outsideAttempts.count, 1, 'POSIX performs exactly one rename attempt')
  assert.deepEqual(outsideDelays, [], 'POSIX never touches the retry schedule')

  const source = join(runtimeDir, 'corrupt.json')
  const destination = join(runtimeDir, 'corrupt.json.corrupt')
  writeFileSync(source, '{broken', { mode: 0o600 })
  const quarantineDelays: number[] = []
  let quarantineAttempts = 0
  quarantineRuntimeFileNoFollow(base, source, destination, {
    platform: 'win32',
    rename(from, to) {
      quarantineAttempts += 1
      if (quarantineAttempts === 1) throw errWithCode('EBUSY')
      renameSync(from, to)
    },
    renameSleepSync(ms) {
      quarantineDelays.push(ms)
    },
    fsync() {},
  })
  assert.equal(quarantineAttempts, 2)
  assert.deepEqual(quarantineDelays, [100])
  assert.equal(existsSync(source), false)
  assert.equal(readFileSync(destination, 'utf8'), '{broken')
})
