/**
 * Gateway plugin cache reads on Windows: POSIX mode checks are POSIX-only, so
 * the cached leaves and the seeded-copy comparison must read through the ACL
 * boundary there while POSIX keeps the 0600 required/tighten discipline.
 * Platform-neutral file: runs on every leg and is part of the gateway win32 leg.
 *
 * Run directly:
 *   node test/plugins/plugin-cache-win32.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seededHostPackageDirs } from '@dsh-chamber/control-plane'
import { createChamberPlugins, syncedHostDomainProbeNames, SYNCABLE_HOST_PACKAGES } from '../../src/plugins.ts'
import { createChamberPluginsApply } from '../../src/plugins-apply.ts'

const isWindows = process.platform === 'win32'
const logger = { log() {}, warn() {}, error() {} }
const PACKAGE_NAME = SYNCABLE_HOST_PACKAGES[0]!.name
const SLUG = PACKAGE_NAME.slice('@dsh-chamber/'.length)
const MANIFEST = JSON.stringify({ name: PACKAGE_NAME, version: '1.0.0', main: 'dist/index.js' })
const ARTIFACT = 'export const graph = 1\n'
const files = () => ({ 'package.json': MANIFEST, 'dist/index.js': ARTIFACT })
const mode = (path: string): number => statSync(path).mode & 0o777

function scratch(t: { after(fn: () => void): void }): string {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-plugin-cache-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  return stateDir
}

function cacheManifestPath(stateDir: string): string {
  return join(stateDir, 'chamber-plugins', SLUG, 'package.json')
}

function itemFor(stateDir: string) {
  const projection = createChamberPluginsApply({ stateDir, hostState: () => 'ready', safeMode: false })()
  return projection.items.find(item => item.name === PACKAGE_NAME)
}

function writeSeededCopy(stateDir: string, fileMode: number): void {
  const fallback = seededHostPackageDirs(join(stateDir, 'dsh-home'), PACKAGE_NAME).fallback
  mkdirSync(join(fallback, 'dist'), { recursive: true })
  writeFileSync(join(fallback, 'package.json'), MANIFEST)
  writeFileSync(join(fallback, 'dist', 'index.js'), ARTIFACT)
  chmodSync(join(fallback, 'package.json'), fileMode)
  chmodSync(join(fallback, 'dist', 'index.js'), fileMode)
}

test('the plugin cache survives upload, re-read and an unchanged re-upload', async t => {
  const stateDir = scratch(t)
  const plugins = createChamberPlugins(stateDir, logger)
  assert.deepEqual(await plugins.put(PACKAGE_NAME, files()), { changed: true })
  assert.equal(plugins.list().find(entry => entry.name === PACKAGE_NAME)?.version, '1.0.0')
  // The unchanged re-upload compares through the same cache reader: on Windows a
  // POSIX required-mode check here would throw and reject an identical upload.
  assert.deepEqual(await createChamberPlugins(stateDir, logger).put(PACKAGE_NAME, files()), { changed: false })
  assert.deepEqual(syncedHostDomainProbeNames(stateDir).length > 0, true, 'the cache presence derives the probe domain')
  if (!isWindows) assert.equal(mode(cacheManifestPath(stateDir)), 0o600)
})

test('a loose cache leaf stays readable: POSIX tightens it, Windows leaves its ACL-owned mode', async t => {
  const stateDir = scratch(t)
  await createChamberPlugins(stateDir, logger).put(PACKAGE_NAME, files())
  const manifest = cacheManifestPath(stateDir)
  chmodSync(manifest, 0o644)
  const looseMode = mode(manifest)

  // list() reads the cache leaf: POSIX tightens the loose mode before reading,
  // Windows reads without a mode check and never chmods on the read path.
  const listed = createChamberPlugins(stateDir, logger).list()
  assert.equal(listed.find(entry => entry.name === PACKAGE_NAME)?.version, '1.0.0')
  if (isWindows) assert.equal(mode(manifest), looseMode, 'the Windows read never chmods the cache leaf')
  else assert.equal(mode(manifest), 0o600, 'POSIX tightens the loose cache leaf before reading it')

  // A second loose upload must not be rejected or rewritten just because the leaf
  // lost its mode; the unchanged comparison still sees the same bytes.
  chmodSync(manifest, 0o644)
  assert.deepEqual(await createChamberPlugins(stateDir, logger).put(PACKAGE_NAME, files()), { changed: false })
})

test('the seeded-copy comparison requires 0600 only on POSIX', async t => {
  const stateDir = scratch(t)
  await createChamberPlugins(stateDir, logger).put(PACKAGE_NAME, files())

  // A properly owner-only copy is comparable on every platform (Windows reads it
  // through the ACL boundary; a POSIX required-mode rejection would return null).
  writeSeededCopy(stateDir, 0o600)
  assert.equal(itemFor(stateDir)?.restartPending, false)

  // A loose seeded copy is POSIX-unreadable evidence (null: undeterminable) but
  // remains readable on Windows where no POSIX mode check applies.
  writeSeededCopy(stateDir, 0o644)
  assert.equal(itemFor(stateDir)?.restartPending, isWindows ? false : null)
})
