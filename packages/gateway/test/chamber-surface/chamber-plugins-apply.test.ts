/**
 * Gateway apply projection (design 21 section 2.4/6.2, design 17 section 10.2):
 * GET /chamber/plugins reports the managed dsh connectionState plus one disk fact per
 * syncable host package — does the cache copy differ from the copy the running dsh loads? —
 * WITHOUT ever restarting anything (provision is not apply).
 *
 * The tests drive the REAL seeder (ensureSeedPackage) so the fallback path the
 * projection reads is the one the seeder actually writes, and cover the three-state
 * honesty (true/false/null), the legacy-first resolution order (first existing candidate
 * decides; a read failure there is null, never a fall-through), manifest metadata vs
 * resolution-field comparison, safe mode, and the additive/backward-compatible GET body.
 *
 * Run directly:
 *   node --test test/chamber-surface/chamber-plugins-apply.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHAMBER_HOST_PACKAGES, HOST_PACKAGE_SEED_FILES, seededHostPackageDirs, type Logger } from '@dsh-chamber/control-plane'
import { ensureSeedPackage, removeLegacySeedCopy } from '../../../control-plane/src/host-graph-seed.ts'
import { parseGatewayConfig } from '../../src/config.ts'
import { createGateway } from '../../src/index.ts'
import { SYNCABLE_HOST_PACKAGES, createChamberPlugins, syncedHostDomainProbeNames, syncedSourceDir } from '../../src/plugins.ts'
import { SEED_PUBLISH_ORDER, publishOrder } from '../../src/seed-publish.ts'
import { createChamberPluginsApply } from '../../src/plugins-apply.ts'
import { createChamberInstalled } from '../../src/plugins-installed.ts'
import { createChamberSurface, type ChamberSurfaceDeps } from '../../src/routes.ts'
import { SEED_CACHE_PACKAGES, seedCacheProjection } from '../support/chamber-surface-fixtures.ts'
import { handleChamberSurface, surfaceSilentLogger } from '../support/chamber-surface-harness.ts'

const logger = surfaceSilentLogger
/** The first registry row (the fixture and the seeder both derive from the same registry). */
const PACKAGE_NAME = SYNCABLE_HOST_PACKAGES[0].name
const MANIFEST = JSON.stringify({ name: PACKAGE_NAME, version: '1.0.0', main: 'dist/index.js' })
const ARTIFACT = 'export const graph = 1\n'

interface SeedFiles {
  'package.json': string
  'dist/index.js': string
}

function files(manifest = MANIFEST, artifact = ARTIFACT): SeedFiles {
  return { 'package.json': manifest, 'dist/index.js': artifact }
}

function scratch(t: { after(fn: () => void): void }): string {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-apply-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  return stateDir
}

function dshHomeFor(stateDir: string): string {
  return join(stateDir, 'dsh-home')
}

/** Fill the gateway seed cache through the REAL upload/cache path. */
async function uploadCache(stateDir: string, next: SeedFiles = files()): Promise<void> {
  await createChamberPlugins(stateDir, logger).put(PACKAGE_NAME, next)
}

/** Seed the managed home through the REAL seeder (never a hand-written target). */
async function seedCopy(stateDir: string): Promise<void> {
  const wrote = await ensureSeedPackage(dshHomeFor(stateDir), PACKAGE_NAME, syncedSourceDir(stateDir, PACKAGE_NAME))
  assert.equal(wrote, true, 'the real seeder must write the first copy')
}

/** Write a legacy shadow copy (the pre-fix location Node searches first). */
function writeLegacyCopy(stateDir: string, next: SeedFiles = files()): string {
  const legacy = seededHostPackageDirs(dshHomeFor(stateDir), PACKAGE_NAME).legacy
  mkdirSync(join(legacy, 'dist'), { recursive: true })
  writeFileSync(join(legacy, 'package.json'), next['package.json'])
  writeFileSync(join(legacy, 'dist', 'index.js'), next['dist/index.js'])
  // The projection REQUIRES 0600 (read-only, no tightening): a hand-written copy must
  // carry the same mode the seeder/cache produce or it is undeterminable by contract.
  chmodSync(join(legacy, 'package.json'), 0o600)
  chmodSync(join(legacy, 'dist', 'index.js'), 0o600)
  return legacy
}

function projection(stateDir: string, hostState: string | null = 'ready') {
  return createChamberPluginsApply({ stateDir, hostState: () => hostState, safeMode: false })()
}

function itemFor(result: ReturnType<typeof projection>, name = PACKAGE_NAME) {
  return result.items.find(item => item.name === name)
}

function pending(stateDir: string, hostState: string | null = 'ready'): boolean | null {
  return itemFor(projection(stateDir, hostState))?.restartPending ?? null
}

/** Overwrite the seeded fallback manifest (0600): the cache and the seeded copy diverge. */
function writeSeedManifest(stateDir: string, manifest: string): void {
  const path = join(seededHostPackageDirs(dshHomeFor(stateDir), PACKAGE_NAME).fallback, 'package.json')
  writeFileSync(path, manifest)
  chmodSync(path, 0o600)
}

// ---------------------------------------------------------------------------
// Disk facts: cache copy vs the copy the running dsh loads
// ---------------------------------------------------------------------------

test('the projection reads exactly the fallback copy the real seeder wrote; equal copies are not pending', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  const dirs = seededHostPackageDirs(dshHomeFor(stateDir), PACKAGE_NAME)
  assert.equal(existsSync(dirs.legacy), false, 'the seeder must never write the legacy shadow')
  assert.equal(existsSync(join(dirs.fallback, 'package.json')), true)
  assert.equal(existsSync(join(dirs.fallback, 'dist', 'index.js')), true)
  // Path single source: the helper names the very directory the seeder wrote.
  const cacheDir = syncedSourceDir(stateDir, PACKAGE_NAME)
  assert.equal(readFileSync(join(dirs.fallback, 'dist', 'index.js'), 'utf8'), readFileSync(join(cacheDir, 'dist', 'index.js'), 'utf8'))
  assert.equal(readFileSync(join(dirs.fallback, 'package.json'), 'utf8'), MANIFEST)
  assert.equal(pending(stateDir), false)
  assert.equal(itemFor(projection(stateDir))?.version, '1.0.0', 'the cache version comes from the same read')
  assert.equal(projection(stateDir).hostState, 'ready')
})

test('a changed dist artifact is a pending restart (true)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  await uploadCache(stateDir, files(MANIFEST, 'export const graph = 2\n'))
  assert.equal(pending(stateDir), true)
})

const RESOLUTION_VARIANTS = [
  ['type', { type: 'module' }],
  ['main', { main: 'dist/other.js' }],
  ['exports', { exports: { '.': './dist/other.js' } }],
  ['imports', { imports: { '#internal': './dist/index.js' } }],
] as const

for (const [field, extra] of RESOLUTION_VARIANTS) {
  test('a changed manifest resolution field (' + field + ') is a pending restart (true)', async t => {
    const stateDir = scratch(t)
    await uploadCache(stateDir)
    await seedCopy(stateDir)
    const changed = JSON.stringify({ name: PACKAGE_NAME, version: '1.0.0', main: 'dist/index.js', ...extra })
    await uploadCache(stateDir, files(changed))
    assert.equal(pending(stateDir), true)
  })
}

test('metadata-only changes (version/description) are NOT a pending restart (false)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  const metadataOnly = JSON.stringify({ name: PACKAGE_NAME, version: '2.0.0', description: 'new build notes', main: 'dist/index.js' })
  await uploadCache(stateDir, files(metadataOnly))
  assert.equal(pending(stateDir), false)
})

test('the resolution subset compares semantically: a manifest key reorder is NOT pending (false)', async t => {
  const stateDir = scratch(t)
  const cacheManifest = JSON.stringify({
    name: PACKAGE_NAME,
    version: '1.0.0',
    main: 'dist/index.js',
    exports: { '.': './dist/index.js', './extra': './dist/extra.js' },
  })
  await uploadCache(stateDir, files(cacheManifest))
  await seedCopy(stateDir)
  // Same resolution semantics, different object key order in the seeded manifest.
  writeSeedManifest(stateDir, JSON.stringify({
    exports: { './extra': './dist/extra.js', '.': './dist/index.js' },
    main: 'dist/index.js',
    version: '1.0.0',
    name: PACKAGE_NAME,
  }))
  assert.equal(pending(stateDir), false, 'deep equality ignores object key order')
})

test('an empty-string cache version renders as unknown (never "v")', async t => {
  const stateDir = scratch(t)
  // Hand-write a 0600 cache copy: the wire validators only run on PUT, so a cache leaf can
  // carry an empty version; the projection mirrors the listing's non-empty rule.
  const dir = syncedSourceDir(stateDir, PACKAGE_NAME)
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: PACKAGE_NAME, version: '', main: 'dist/index.js' }))
  writeFileSync(join(dir, 'dist', 'index.js'), ARTIFACT)
  chmodSync(join(dir, 'package.json'), 0o600)
  chmodSync(join(dir, 'dist', 'index.js'), 0o600)
  assert.equal(itemFor(projection(stateDir))?.version, null)
})

test('a cache leaf with a drifted mode is tightened and read (listing hygiene), never 500', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  const cacheManifest = join(syncedSourceDir(stateDir, PACKAGE_NAME), 'package.json')
  chmodSync(cacheManifest, 0o644)
  const result = projection(stateDir)
  assert.equal(itemFor(result)?.version, '1.0.0')
  assert.equal(itemFor(result)?.restartPending, false)
  assert.equal(statSync(cacheManifest).mode & 0o777, 0o600,
    'the cache-listing discipline tightens a drifted leaf (a restored backup heals)')
})

test('cache present with no seeded copy yet means the next spawn would change (true)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  assert.equal(pending(stateDir), true)
})

test('cache absent is undeterminable (null)', t => {
  const stateDir = scratch(t)
  assert.equal(pending(stateDir), null)
  assert.equal(itemFor(projection(stateDir))?.version, null, 'no cache copy = no version')
})

test('a torn cache (dist file absent) is undeterminable (null)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  unlinkSync(join(syncedSourceDir(stateDir, PACKAGE_NAME), 'dist', 'index.js'))
  assert.equal(pending(stateDir), null)
})

test('a torn cache (unparseable manifest) is undeterminable (null)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  writeFileSync(join(syncedSourceDir(stateDir, PACKAGE_NAME), 'package.json'), '{ not json')
  assert.equal(pending(stateDir), null)
  assert.equal(itemFor(projection(stateDir))?.version, null, 'an unparseable cache manifest yields no version')
})

test('an unreadable seeded copy (symlinked leaf) is undeterminable (null)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  const dirs = seededHostPackageDirs(dshHomeFor(stateDir), PACKAGE_NAME)
  const artifact = join(dirs.fallback, 'dist', 'index.js')
  unlinkSync(artifact)
  symlinkSync(join(stateDir, 'decoy.js'), artifact)
  assert.equal(pending(stateDir), null)
})

test('a legacy copy that differs wins over an identical fallback copy (true)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  writeLegacyCopy(stateDir, files(MANIFEST, 'export const graph = 0\n'))
  assert.equal(pending(stateDir), true)
})

test('an identical legacy copy shadows the fallback copy (first existing candidate decides -> false)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  writeLegacyCopy(stateDir)
  // Drift the fallback copy: the legacy shadow is what a running dsh would resolve.
  writeFileSync(join(seededHostPackageDirs(dshHomeFor(stateDir), PACKAGE_NAME).fallback, 'dist', 'index.js'), 'export const graph = 9\n')
  assert.equal(pending(stateDir), false)
})

test('a legacy read failure is null and does NOT fall through to the fallback copy', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  const legacy = writeLegacyCopy(stateDir)
  unlinkSync(join(legacy, 'dist', 'index.js'))
  symlinkSync(join(stateDir, 'decoy.js'), join(legacy, 'dist', 'index.js'))
  assert.equal(pending(stateDir), null)
})

test('a stray legacy dir without a manifest is null and does not fall through to a valid fallback', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  // First existing candidate = the stray legacy dir; a read failure there is
  // undeterminable and must NOT fall through to the otherwise-valid fallback copy.
  mkdirSync(seededHostPackageDirs(dshHomeFor(stateDir), PACKAGE_NAME).legacy, { recursive: true })
  assert.equal(pending(stateDir), null)
})

test('spawn-order seam: the two real spawn steps (legacy removal, then fallback re-seed) make the fact determined', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  const dirs = seededHostPackageDirs(dshHomeFor(stateDir), PACKAGE_NAME)
  // A stray legacy package dir (no manifest) shadows the fallback: conservative null.
  mkdirSync(join(dirs.legacy, 'dist'), { recursive: true })
  writeFileSync(join(dirs.legacy, 'dist', 'index.js'), 'export const graph = 0\n')
  assert.equal(pending(stateDir), null)
  // Drive the REAL spawn-path seeding: migrate the legacy shadow out, then seed the
  // fallback level from the cache (the order resolveLocalHostGraphOverlay uses).
  assert.equal(removeLegacySeedCopy(dshHomeFor(stateDir), PACKAGE_NAME), true)
  assert.equal(await ensureSeedPackage(dshHomeFor(stateDir), PACKAGE_NAME, syncedSourceDir(stateDir, PACKAGE_NAME)), true)
  assert.equal(existsSync(dirs.legacy), false, 'the stray legacy shadow is removed at spawn')
  assert.equal(existsSync(join(dirs.fallback, 'package.json')), true, 'the fallback copy is re-seeded at spawn')
  assert.equal(pending(stateDir), false, 'after the spawn-path reseed the reader reports a determined fact')
})

test('the projection never tightens a mode: a looser seeded copy is undeterminable (null) and left untouched', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  const artifact = join(seededHostPackageDirs(dshHomeFor(stateDir), PACKAGE_NAME).fallback, 'dist', 'index.js')
  chmodSync(artifact, 0o644)
  assert.equal(pending(stateDir), null)
  assert.equal(statSync(artifact).mode & 0o777, 0o644, 'a read-only projection must not chmod what it reads')
})

test('the resolved safe mode reports every pending fact as null while the cache version is still read', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  assert.equal(pending(stateDir), false, 'control: the normal path is determined')
  const safe = createChamberPluginsApply({ stateDir, hostState: () => 'ready', safeMode: true })()
  assert.equal(safe.hostState, 'ready', 'safe mode does not hide the host state fact')
  for (const item of safe.items) {
    assert.equal(item.restartPending, null, 'safe mode makes every disk fact undeterminable')
  }
  assert.equal(itemFor(safe)?.version, '1.0.0', 'safe mode does not hide the cache version')
})

test('the resolved safe-mode boolean is authoritative (no second env resolution path)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  assert.equal(pending(stateDir), false, 'control: the normal path is determined')
  const forcedSafe = createChamberPluginsApply({ stateDir, hostState: () => 'ready', safeMode: true })()
  for (const item of forcedSafe.items) {
    assert.equal(item.restartPending, null, 'the host-resolved safe mode wins even with a determined cache/copy')
  }
  const forcedNormal = createChamberPluginsApply({ stateDir, hostState: () => 'ready', safeMode: false })()
  assert.equal(itemFor(forcedNormal)?.restartPending, false, 'a non-safe-mode resolved flag reads the disk fact')
})

test('a throwing hostState accessor is reported as unknown, never thrown', t => {
  const stateDir = scratch(t)
  const apply = createChamberPluginsApply({ stateDir, hostState: () => { throw new Error('boom') }, safeMode: false })
  const result = apply()
  assert.equal(result.hostState, null)
  assert.deepEqual(result.items.map(item => item.name).sort(), SYNCABLE_HOST_PACKAGES.map(descriptor => descriptor.name).sort())
})

test('syncedHostDomainProbeNames requires the manifest commit mark (an incomplete residue contributes no domain)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  const complete = syncedHostDomainProbeNames(stateDir)
  assert.ok(complete.includes(CHAMBER_HOST_PACKAGES[0].probe.method), 'a complete cache contributes its domain')
  // The cache publishes dist first, so a crash leaves dist-only: the seeder calls it an
  // incomplete sync; the activation probe expected set must agree and NOT count it.
  const residueDir = join(syncedSourceDir(stateDir, SYNCABLE_HOST_PACKAGES[1].name), 'dist')
  mkdirSync(residueDir, { recursive: true })
  writeFileSync(join(residueDir, 'index.js'), 'export const residue = 1\n')
  const after = syncedHostDomainProbeNames(stateDir)
  assert.equal(after.includes(CHAMBER_HOST_PACKAGES[1].probe.method), false,
    'a dist-only residue must not contribute an expected probe domain')
  assert.ok(after.includes(CHAMBER_HOST_PACKAGES[0].probe.method), 'the healthy package keeps its domain')
})

test('syncedHostDomainProbeNames requires EVERY declared seed file (tuple-driven completeness)', async t => {
  // Iterating the shared tuple keeps this lock future-proof: a third declared seed file is
  // covered automatically, and the probe derivation can never count a dir "synced" while the
  // spawn seeder treats the same dir as an incomplete residue.
  for (const relative of HOST_PACKAGE_SEED_FILES) {
    const stateDir = scratch(t)
    await uploadCache(stateDir)
    const dir = syncedSourceDir(stateDir, SYNCABLE_HOST_PACKAGES[0].name)
    rmSync(join(dir, relative))
    assert.equal(syncedHostDomainProbeNames(stateDir).includes(CHAMBER_HOST_PACKAGES[0].probe.method), false,
      `a cache missing ${relative} must not contribute its probe domain`)
  }
})

test('hostState is sampled exactly once per projection call (one request = one sample)', t => {
  const stateDir = scratch(t)
  let samples = 0
  const apply = createChamberPluginsApply({ stateDir, hostState: () => { samples += 1; return 'ready' }, safeMode: false })
  assert.equal(apply().hostState, 'ready')
  assert.equal(samples, 1)
  assert.equal(apply().hostState, 'ready')
  assert.equal(samples, 2)
})

test('the disk facts are computed BEFORE hostState is sampled (read-order lock)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  assert.equal(pending(stateDir), false, 'control: the equal copies are not pending')
  // The getter runs AFTER the per-package disk loop. It rewrites the cache artifact in
  // place: if the sample ran FIRST, the disk loop would read the mutated cache and report
  // pending=true; the contract requires the disk facts to be read first (non-atomic pairing
  // is documented, but the ORDER is part of the contract).
  const apply = createChamberPluginsApply({
    stateDir,
    safeMode: false,
    hostState: () => {
      writeFileSync(join(syncedSourceDir(stateDir, PACKAGE_NAME), 'dist', 'index.js'), 'export const graph = 2\n')
      return 'ready'
    },
  })
  const result = apply()
  assert.equal(result.hostState, 'ready')
  assert.equal(itemFor(result)?.restartPending, false,
    'the disk facts must be computed before the hostState getter runs')
})

// ---------------------------------------------------------------------------
// GET /chamber/plugins: additive body when wired, exact legacy body when absent
// ---------------------------------------------------------------------------

function surfaceWith(stateDir: string, seedApply?: ChamberSurfaceDeps['seedApply'], warn?: (message: string) => void) {
  const scopedLogger: Logger = warn === undefined
    ? logger
    : { log() {}, warn: message => warn(String(message)), error() {} }
  return createChamberSurface({
    logger: scopedLogger,
    plugins: createChamberPlugins(stateDir, scopedLogger),
    installed: createChamberInstalled(stateDir),
    ...(seedApply === undefined ? {} : { seedApply }),
  })
}

test('GET without seedApply keeps the legacy items body exactly (backward compat)', async t => {
  const stateDir = scratch(t)
  const body = (await handleChamberSurface(surfaceWith(stateDir), 'GET', '/chamber/plugins')).json()
  assert.deepEqual(body, seedCacheProjection())
  assert.deepEqual(Object.keys(body), ['items'], 'no hostState/restartPending keys are injected without the dep')
})

test('GET with seedApply appends hostState and a per-item restartPending field', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  const surface = surfaceWith(stateDir, () => ({
    hostState: 'degraded',
    items: SEED_CACHE_PACKAGES.map(name => ({
      name,
      version: name === PACKAGE_NAME ? '1.0.0' : null,
      restartPending: name === PACKAGE_NAME ? true : null,
    })),
  }))
  const body = (await handleChamberSurface(surface, 'GET', '/chamber/plugins')).json()
  assert.deepEqual(body, {
    hostState: 'degraded',
    items: SEED_CACHE_PACKAGES.map(name => ({
      name,
      version: name === PACKAGE_NAME ? '1.0.0' : null,
      restartPending: name === PACKAGE_NAME ? true : null,
    })),
  })
})

test('GET with the REAL projection reports hostState and the disk facts', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  const surface = surfaceWith(stateDir, createChamberPluginsApply({ stateDir, hostState: () => 'ready', safeMode: false }))
  const body = (await handleChamberSurface(surface, 'GET', '/chamber/plugins')).json()
  assert.deepEqual(body, {
    hostState: 'ready',
    items: SEED_CACHE_PACKAGES.map(name => ({
      name,
      version: name === PACKAGE_NAME ? '1.0.0' : null,
      restartPending: name === PACKAGE_NAME ? false : null,
    })),
  })
})

test('a throwing projection is a read failure (the route rejects; no synthesized 200 body)', async t => {
  const stateDir = scratch(t)
  const surface = surfaceWith(stateDir, () => { throw new Error('projection boom') })
  // The single-snapshot projection either answers or the read fails: a partial/degraded
  // body would claim versions the failing read never proved.
  await assert.rejects(() => handleChamberSurface(surface, 'GET', '/chamber/plugins'), /projection boom/)
})

test('tampered cache: the cache-listing fail-loud answers 500 with the real projection wired (no synthesized 200)', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  const cacheManifest = join(syncedSourceDir(stateDir, PACKAGE_NAME), 'package.json')
  unlinkSync(cacheManifest)
  symlinkSync(join(stateDir, 'decoy.json'), cacheManifest)
  // The listing read is fail-loud: the route/UI surfaces the read error, never a
  // silently synthesized null version.
  assert.throws(() => createChamberPlugins(stateDir, logger).list(), /private state leaf is unsafe/)
  // The projection reports the cache-integrity failure (thrown, not projected null).
  assert.throws(() => projection(stateDir), /private state leaf is unsafe/)
  // Route level with the REAL projection wired (the production shape): the read error
  // propagates (dispatch answers 500); there is no fake 200 all-null body.
  const wired = surfaceWith(stateDir, createChamberPluginsApply({ stateDir, hostState: () => 'ready', safeMode: false }))
  await assert.rejects(() => handleChamberSurface(wired, 'GET', '/chamber/plugins'), /private state leaf is unsafe/)
  // The absent-dep legacy surface still fails loud for the same reason.
  await assert.rejects(
    () => handleChamberSurface(surfaceWith(stateDir), 'GET', '/chamber/plugins'),
    /private state leaf is unsafe/,
  )
})

test('a tampered cache DIST (the listing stays readable) is a real 500 via the explicit integrity rethrow', async t => {
  const stateDir = scratch(t)
  await uploadCache(stateDir)
  await seedCopy(stateDir)
  const cacheDist = join(syncedSourceDir(stateDir, PACKAGE_NAME), 'dist', 'index.js')
  unlinkSync(cacheDist)
  symlinkSync(join(stateDir, 'decoy.js'), cacheDist)
  // The listing reads only the manifest, so it still answers: the 500 can only come from the
  // projection's cache-integrity rethrow (removing it would fall back to 200 nulls).
  assert.equal(
    createChamberPlugins(stateDir, logger).list().find(item => item.name === PACKAGE_NAME)?.version,
    '1.0.0',
    'control: the listing read (manifest only) stays readable',
  )
  assert.throws(() => projection(stateDir), /private state leaf is unsafe/)
  const wired = surfaceWith(stateDir, createChamberPluginsApply({ stateDir, hostState: () => 'ready', safeMode: false }))
  await assert.rejects(() => handleChamberSurface(wired, 'GET', '/chamber/plugins'), /private state leaf is unsafe/)
})

test('cache publish-order contract: artifacts first, the manifest commit mark LAST (behavioral helper)', () => {
  // The order is the crash-safety rule: a torn publish may leave artifacts without a
  // manifest (unreadable => null) but never a matching manifest for missing bytes.
  assert.deepEqual([...SEED_PUBLISH_ORDER], ['dist/index.js', 'package.json'])
  const forward = publishOrder([{ relative: 'package.json' as const }, { relative: 'dist/index.js' as const }])
  assert.deepEqual(forward.map(entry => entry.relative), ['dist/index.js', 'package.json'])
  const alreadyOrdered = publishOrder([{ relative: 'dist/index.js' as const }, { relative: 'package.json' as const }])
  assert.deepEqual(alreadyOrdered.map(entry => entry.relative), ['dist/index.js', 'package.json'],
    'the helper is idempotent on the declared order')
  // The writer iterates publishOrder. No crash-injection seam exists for the 2-line
  // atomic-write loop, so this usage is an explicit SOURCE lock (the comparator itself is
  // behaviorally locked by the two publishOrder assertions above).
  const source = readFileSync(new URL('../../src/plugins.ts', import.meta.url), 'utf8')
  assert.match(source, /for \(const entry of publishOrder\(targets\)\)/)
})

// ---------------------------------------------------------------------------
// createGateway composition: wired, sampled per request, unknown until the plane is assigned
// ---------------------------------------------------------------------------

test('createGateway wires the projection: unknown before the plane, then per-request sampling of the live state', async t => {
  const stateDir = scratch(t)
  // Mutable holders: the deps are captured from inside the composition callback; the
  // plane stub's connectionState is the live source the projection samples.
  const planeState: { connectionState: string } = { connectionState: 'ready' }
  const atConstruction: { projection: ReturnType<NonNullable<ChamberSurfaceDeps['seedApply']>> | null } = { projection: null }
  const captured: { deps: ChamberSurfaceDeps | null } = { deps: null }
  const gateway = createGateway({
    config: parseGatewayConfig({}, stateDir, join(stateDir, 'workspace')),
    logger,
    deps: {
      createChamberSurface: ((deps: ChamberSurfaceDeps) => {
        captured.deps = deps
        atConstruction.projection = deps.seedApply?.() ?? null
        return createChamberSurface(deps)
      }) as never,
      // The stub only needs the getter the projection dereferences; the gateway is
      // constructed but never started here, so no lifecycle member is called.
      createPlane: (() => ({ get connectionState() { return planeState.connectionState } })) as never,
      createProxy: (() => ({
        async handleHttp() {},
        async handleUpgrade() {},
        closeAllStreams() {},
        getDiagnostics: () => ({ activeStreams: 0 }),
      })) as never,
    },
  })
  assert.notEqual(gateway, null)
  assert.deepEqual(atConstruction.projection, {
    hostState: null,
    items: SYNCABLE_HOST_PACKAGES.map(descriptor => ({ name: descriptor.name, version: null, restartPending: null })),
  }, 'before the plane is assigned the projection reports an unknown host and no restart facts')
  const wired = captured.deps?.seedApply
  assert.notEqual(wired, undefined, 'the production gateway always wires the apply projection')
  assert.equal(wired!().hostState, 'ready', 'the projection samples the assigned plane state')
  // Per-request sampling: a later restart edge is visible without re-composition.
  planeState.connectionState = 'degraded'
  assert.equal(wired!().hostState, 'degraded')
  planeState.connectionState = 'stopped'
  assert.equal(wired!().hostState, 'stopped')
})
