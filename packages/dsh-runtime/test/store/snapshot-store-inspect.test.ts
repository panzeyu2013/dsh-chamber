/**
 * G-11.1 read-only inspection of an interrupted restore: five states, per-phase resumability,
 * legacy validation, and read-only guarantees (no marker rewrite, no resume side effects).
 * Whole file is platform-safe: fixtures are plain lstat/content checks and the read seam is
 * injected for unknown/corrupt authority states.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { inspectInterruptedRestoreState, snapshotPaths } from '../../src/snapshot-store.ts'

type Phase = 'copying' | 'staged' | 'backing-up' | 'publishing' | 'published'

interface Fixture {
  base: string
  dshHome: string
  staging: string
  backup: string
  snapshotsDir: string
  restoreMarker: string
}

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'dsh-snap-inspect-'))
  mkdirSync(join(base, 'dsh-runtime'), { recursive: true })
  const dshHome = join(base, 'state', 'dsh-home')
  const paths = snapshotPaths(base)
  return {
    base,
    dshHome,
    staging: join(base, 'state', '.dsh-home.restore-abc'),
    backup: join(base, 'state', 'dsh-home.old'),
    snapshotsDir: paths.snapshotsDir,
    restoreMarker: paths.restoreMarker,
  }
}

function publishSnapshot(f: Fixture, name = '1.0.0-123'): string {
  const snapshot = join(f.snapshotsDir, name)
  mkdirSync(snapshot, { recursive: true })
  return snapshot
}

function markerFor(f: Fixture, phase: Phase, snapshotPath: string, hadDshHome = true): Record<string, unknown> {
  return {
    schemaVersion: 1,
    phase,
    snapshotPath,
    dshHome: resolve(f.dshHome),
    stagingPath: resolve(f.staging),
    backupPath: resolve(f.backup),
    hadDshHome,
    startedAt: 1,
    updatedAt: 1,
  }
}

function writeMarker(f: Fixture, marker: Record<string, unknown>): string {
  writeFileSync(f.restoreMarker, JSON.stringify(marker), 'utf8')
  return f.restoreMarker
}

function writeLegacyMarker(f: Fixture, snapshotPath: string): string {
  writeFileSync(f.restoreMarker, JSON.stringify({ snapshotPath, startedAt: 0 }), 'utf8')
  return f.restoreMarker
}

test('inspect: no marker is none', async () => {
  const f = fixture()
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'none' })
})

test('inspect: unsafe or invalid marker is corrupt with stable detail', async () => {
  const f = fixture()
  assert.deepEqual(
    await inspectInterruptedRestoreState(f.base, f.dshHome, { readMarkerAuthority: () => ({ kind: 'unsafe' }) }),
    { kind: 'corrupt', detail: 'restore marker unsafe or invalid' },
  )
  assert.deepEqual(
    await inspectInterruptedRestoreState(f.base, f.dshHome, {
      readMarkerAuthority: () => ({ kind: 'valid', raw: '{ not json' }),
    }),
    { kind: 'corrupt', detail: 'restore marker parse invalid' },
  )
  assert.deepEqual(
    await inspectInterruptedRestoreState(f.base, f.dshHome, {
      readMarkerAuthority: () => ({ kind: 'valid', raw: JSON.stringify({ schemaVersion: 1 }) }),
    }),
    { kind: 'corrupt', detail: 'restore marker parse invalid' },
  )
  mkdirSync(f.restoreMarker)
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'corrupt',
    detail: 'restore marker unsafe or invalid',
  })
  assert.equal(lstatSync(f.restoreMarker).isDirectory(), true)
})

test('inspect: unknown read failures keep their detail without touching disk', async () => {
  const f = fixture()
  for (const detail of ['EACCES: permission denied', 'EIO: i/o error']) {
    assert.deepEqual(
      await inspectInterruptedRestoreState(f.base, f.dshHome, {
        readMarkerAuthority: () => ({ kind: 'unknown', detail }),
      }),
      { kind: 'unknown', detail },
    )
  }
  assert.equal(existsSync(f.restoreMarker), false)
})

test('inspect: legacy marker is half only when its snapshot is published', async () => {
  const f = fixture()
  const snapshot = publishSnapshot(f)
  const marker = writeLegacyMarker(f, snapshot)
  const before = readFileSync(marker, 'utf8')
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half', legacy: true })
  assert.equal(readFileSync(marker, 'utf8'), before, 'inspection never rewrites the marker')
  writeLegacyMarker(f, join(f.snapshotsDir, '1.0.0-999'))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'legacy restore marker snapshot is not published',
  })
  writeLegacyMarker(f, join(f.base, 'outside-snapshot'))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'legacy restore marker snapshot is not published',
  })
})

test('inspect: copying is half with a published source, incomplete otherwise', async () => {
  const f = fixture()
  const snapshot = publishSnapshot(f)
  writeMarker(f, markerFor(f, 'copying', snapshot))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
  assert.equal(existsSync(f.staging), false, 'copying inspection never creates the staging directory')
  writeMarker(f, markerFor(f, 'copying', join(f.snapshotsDir, '1.0.0-999')))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'restore snapshot is not published',
  })
})

test('inspect: staged directory is half; unsafe or missing follows the source check', async () => {
  const f = fixture()
  const snapshot = publishSnapshot(f)
  mkdirSync(f.staging, { recursive: true })
  writeMarker(f, markerFor(f, 'staged', snapshot))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
  rmSync(f.staging, { recursive: true, force: true })
  writeFileSync(f.staging, 'not a directory', 'utf8')
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'restore staging directory is unsafe',
  })
  rmSync(f.staging, { force: true })
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
  writeMarker(f, markerFor(f, 'staged', join(f.snapshotsDir, '1.0.0-999')))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'restore snapshot is not published',
  })
})

test('inspect: backing-up incomplete only for unsafe or both-missing, staging matters without home', async () => {
  const f = fixture()
  const snapshot = publishSnapshot(f)
  writeMarker(f, markerFor(f, 'backing-up', snapshot, true))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'restore home and backup are both missing',
  })
  mkdirSync(f.dshHome, { recursive: true })
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
  rmSync(f.dshHome, { recursive: true, force: true })
  writeFileSync(f.dshHome, 'not a directory', 'utf8')
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'restore home or backup directory is unsafe',
  })
  rmSync(f.dshHome, { force: true })
  mkdirSync(f.staging, { recursive: true })
  writeMarker(f, markerFor(f, 'backing-up', snapshot, false))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
  rmSync(f.staging, { recursive: true, force: true })
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'restore staging directory is missing or unsafe',
  })
  writeFileSync(f.staging, 'not a directory', 'utf8')
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'restore staging directory is missing or unsafe',
  })
  rmSync(f.staging, { force: true })
  mkdirSync(f.dshHome, { recursive: true })
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
})

test('inspect: publishing incomplete only for unsafe or both-missing', async () => {
  const f = fixture()
  const snapshot = publishSnapshot(f)
  writeMarker(f, markerFor(f, 'publishing', snapshot))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'restore staging directory and home are both missing',
  })
  mkdirSync(f.dshHome, { recursive: true })
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
  rmSync(f.dshHome, { recursive: true, force: true })
  mkdirSync(f.staging, { recursive: true })
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
  rmSync(f.staging, { recursive: true, force: true })
  writeFileSync(f.staging, 'not a directory', 'utf8')
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'restore staging or home directory is unsafe',
  })
})

test('inspect: published is half only with a trusted home directory', async () => {
  const f = fixture()
  const snapshot = publishSnapshot(f)
  writeMarker(f, markerFor(f, 'published', snapshot))
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'published restore home is not a trusted directory',
  })
  mkdirSync(f.dshHome, { recursive: true })
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
  rmSync(f.dshHome, { recursive: true, force: true })
  writeFileSync(f.dshHome, 'not a directory', 'utf8')
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), {
    kind: 'incomplete',
    detail: 'published restore home is not a trusted directory',
  })
})

test('inspect: read-only leaves marker bytes and directory entries untouched', async () => {
  const f = fixture()
  const snapshot = publishSnapshot(f)
  const marker = writeMarker(f, markerFor(f, 'copying', snapshot))
  const beforeMarker = readFileSync(marker, 'utf8')
  const beforeBase = readdirSync(f.base).sort()
  const beforeRuntime = readdirSync(join(f.base, 'dsh-runtime')).sort()
  assert.deepEqual(await inspectInterruptedRestoreState(f.base, f.dshHome), { kind: 'half' })
  assert.equal(readFileSync(marker, 'utf8'), beforeMarker)
  assert.deepEqual(readdirSync(f.base).sort(), beforeBase)
  assert.deepEqual(readdirSync(join(f.base, 'dsh-runtime')).sort(), beforeRuntime)
  assert.equal(existsSync(f.staging), false)
  assert.equal(existsSync(f.dshHome), false)
})
