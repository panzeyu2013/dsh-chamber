import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { publishBundleIfChanged } from '../../../scripts/lib/build-artifacts.mjs'
import { readRuntimeLock, RUNTIME_LOCK } from '../../../scripts/upstream/pin/apply-pin.mjs'
import { NATIVE_TEXTURE_NAMES, nativeTextureRecord, sha256Hex } from './native-texture-records.mjs'
import {
  SOURCE_RUNTIME_DESCRIPTOR_RELATIVE,
  createPreparedSourceDescriptor,
  createRuntimeTreeDescriptor,
  runtimeTreeRootsForResources,
  writePackagedRuntimeDescriptor,
} from './runtime-tree-descriptor.mjs'
import { EXPECTED_GENERATED_REMOTES, REMOTE_CLIENT_ARTIFACTS } from '../../../packages/renderer/scripts/typert-remote-contract.mjs'
import {
  PACK_INPUT_REBUILD_COMMANDS,
  assertPackArtifactsFresh,
  inspectPackArtifacts,
  inspectRendererFreshness,
  inspectTypert,
} from './pack-input-guards.mjs'
import {
  CONTROL_PLANE_ARTIFACT_ID,
  WEB_DIST_INPUT_PACKAGE_DIRS,
  controlPlaneInputFiles,
  controlPlaneToolVersion,
  hostPackageArtifactId,
  hostPackageInputFiles,
  hostPackageToolVersion,
  writeBuildManifest,
  writeWebDistBuildManifest,
} from './build-manifest.mjs'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const require = createRequire(import.meta.url)
const SIDECAR_SCRIPT = join(REPO_ROOT, 'packages', 'desktop', 'scripts', 'build-sidecar.mjs')
const BEFORE_PACK_SCRIPT = join(REPO_ROOT, 'packages', 'desktop', 'scripts', 'before-pack.mjs')

const put = (root, relativePath, text) => {
  const file = join(root, relativePath)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}
const setMtime = (file, ms) => utimesSync(file, new Date(ms), new Date(ms))

/** Minimal x64 PE image for shared-texture addon fixtures. */
function peImage(tag) {
  const optionalSize = 240
  const header = Buffer.alloc(0x40 + 24 + optionalSize + 40)
  header.write('MZ', 0, 'ascii')
  header.writeUInt32LE(0x40, 0x3c)
  header[0x40] = 0x50; header[0x41] = 0x45
  header.writeUInt16LE(0x8664, 0x44); header.writeUInt16LE(1, 0x46); header.writeUInt16LE(optionalSize, 0x54)
  header.writeUInt16LE(0x20b, 0x58); header.writeUInt32LE(16, 0x58 + 108)
  return Buffer.concat([header, Buffer.from(String(tag))])
}

/** Write the complete addon set with valid records and licences under root/baseDir. */
function writeTextureSet(root, baseDir) {
  for (const name of NATIVE_TEXTURE_NAMES) {
    const bytes = peImage(name)
    put(root, `${baseDir}/${name}.node`, bytes)
    put(root, `${baseDir}/${name}.json`, JSON.stringify(nativeTextureRecord({
      name, platform: 'win32-x64', sha256: sha256Hex(bytes), protocolVersion: 1,
      capabilities: ['transferable-tx', 'producer-local-handles'],
    })))
  }
  put(root, `${baseDir}/frame-forwarding.LICENSE`, 'MIT\n')
  put(root, `${baseDir}/win-delay-load.LICENSE`, 'MIT\n')
}

/**
 * A complete fixture: every declared fresh-check input exists, and all four
 * artifacts are written AFTER their inputs (with G3 manifests where the writer
 * owns them). Returns the paths the assertions reuse to make one artifact stale.
 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pack-inputs-'))
  const desktopDir = join(root, 'packages', 'desktop')
  // ---- dist/web inputs (same closure rules the production builder uses) ----
  for (const packageDir of WEB_DIST_INPUT_PACKAGE_DIRS) {
    put(root, join(packageDir, 'src', 'index.ts'), 'export const value = 1\n')
    put(root, join(packageDir, 'package.json'), JSON.stringify({ name: packageDir.split('/').pop() }))
  }
  put(root, 'packages/renderer/src/app.tsx', 'export const app = 1\n')
  put(root, 'packages/renderer/scripts/pipeline.mjs', 'export const pipeline = 1\n')
  put(root, 'packages/renderer/index.html', '<!doctype html>\n')
  put(root, 'packages/renderer/vite.config.mjs', 'export default {}\n')
  put(root, 'packages/renderer/node_modules/vite/package.json', JSON.stringify({ version: '6.4.3', main: 'index.js' }))
  put(root, 'packages/renderer/node_modules/vite/index.js', '')
  put(root, 'packages/renderer/node_modules/esbuild/package.json', JSON.stringify({ version: '0.25.0', main: 'lib/main.js' }))
  put(root, 'packages/renderer/node_modules/esbuild/lib/main.js', '')
  const platform = `${process.platform}-${process.arch}`
  const win = process.platform === 'win32'
  put(root, `packages/renderer/node_modules/@esbuild/${platform}/${win ? 'esbuild.exe' : 'bin/esbuild'}`, 'esbuild binary')
  for (const file of ['package.json', 'bin/tsc', 'lib/tsc.js', 'lib/getExePath.js']) {
    put(root, `node_modules/typescript/${file}`, '{}')
  }
  put(root, `node_modules/@typescript/typescript-${platform}/package.json`, '{}')
  put(root, `node_modules/@typescript/typescript-${platform}/lib/${win ? 'tsc.exe' : 'tsc'}`, 'TypeScript binary')
  put(root, 'packages/control-plane/package.json', '{}')
  put(root, 'packages/control-plane/node_modules/ws/package.json', '{}')
  put(root, 'packages/control-plane/node_modules/ws/index.js', 'exports.ws = 1')
  put(root, 'packages/desktop/scripts/build-manifest.mjs', '// fixture\n')
  put(root, 'packages/desktop/scripts/build-host-graph-package.mjs', '// fixture\n')
  put(root, 'harness.commit', 'fixture-pin\n')
  put(root, 'package.json', '{}\n')
  put(root, 'pnpm-workspace.yaml', 'packages: []\n')
  put(root, 'pnpm-lock.yaml', 'lockfileVersion: 9\n')
  // ---- preload and control-plane inputs ----
  for (const file of [
    'packages/desktop/electron/preload.cts',
    'packages/desktop/transport-provider.ts',
    'packages/desktop/ssh-config.ts',
    'packages/desktop/updater.ts',
    'packages/desktop/dsh-runtime-controller.ts',
    'packages/desktop/ipc-events.ts',
    'packages/desktop/scripts/build-preload.mjs',
    'packages/desktop/tsconfig.preload.build.json',
    'packages/control-plane/src/index.ts',
    'packages/dsh-chamber-wire/src/index.ts',
    'packages/dsh-chamber-wire/src/local-host-diagnostic.ts',
    'packages/desktop/scripts/build-control-plane.mjs',
    'packages/desktop/scripts/bundle-swap.mjs',
    'packages/desktop/tsconfig.control-plane.build.json',
    'scripts/lib/esbuild.mjs',
    'tsconfig.json',
  ]) put(root, file, '// fixture\n')
  // ---- generated typert tree + generator ----
  // The fixture generator copies a GOLDEN tree (independent of the live tree),
  // so mutating the live tree is a real staleness signal instead of a no-op.
  for (const name of EXPECTED_GENERATED_REMOTES) {
    for (const file of Object.values(REMOTE_CLIENT_ARTIFACTS)) {
      const content = '// ' + name + ' ' + file + '\n'
      put(root, join('packages/renderer/src/generated/typert', name.slice('@deepseek-ai/'.length), file), content)
      put(root, join('packages/renderer/scripts/fixture-typert', name.slice('@deepseek-ai/'.length), file), content)
    }
  }
  put(root, 'packages/renderer/scripts/gen-typert-remotes.mjs', [
    "import { cpSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "import { fileURLToPath } from 'node:url'",
    "const index = process.argv.indexOf('--scratch')",
    "const work = process.argv[index + 1]",
    "cpSync(fileURLToPath(new URL('./fixture-typert', import.meta.url)), join(work, 'typert'), { recursive: true })",
  ].join('\n'))
  // ---- artifacts, written after their inputs ----
  put(root, 'packages/desktop/dist/web/index.html', '<!doctype html><title>fixture</title>\n')
  put(root, 'packages/desktop/dist/web/assets/main.js', 'export const main = 1\n')
  writeWebDistBuildManifest({ webDistDir: join(desktopDir, 'dist', 'web'), root })
  put(root, 'packages/desktop/dist/control-plane/index.js', 'export const controlPlane = 1\n')
  writeBuildManifest(join(desktopDir, 'dist', 'control-plane'), {
    artifactId: CONTROL_PLANE_ARTIFACT_ID,
    inputs: controlPlaneInputFiles({ root }),
    toolVersion: controlPlaneToolVersion({ root }),
  })
  put(root, 'packages/desktop/dist/preload.cjs', 'exports.preload = 1\n')
  // ---- host package rows (fixture rows: the production rows name real dirs) ----
  const sourceDir = join(root, 'packages', 'dsh-chamber-seed-fixture')
  const outDir = join(desktopDir, 'dist', 'host-fixture-package')
  put(root, 'packages/dsh-chamber-seed-fixture/package.json', JSON.stringify({ name: 'seed-fixture' }))
  put(root, 'packages/dsh-chamber-seed-fixture/dist/index.js', 'export const host = 1\n')
  mkdirSync(outDir, { recursive: true })
  put(root, 'packages/desktop/dist/host-fixture-package/package.json', JSON.stringify({ name: 'seed-fixture' }))
  put(root, 'packages/desktop/dist/host-fixture-package/dist/index.js', 'export const host = 1\n')
  writeBuildManifest(outDir, {
    artifactId: hostPackageArtifactId(outDir),
    inputs: hostPackageInputFiles(sourceDir, { root }),
    toolVersion: hostPackageToolVersion(),
  })
  // ---- Windows sharedTexture addons (lib/native/win32-x64) + local-host launcher ----
  for (const file of [
    'packages/desktop/local-host-launcher.ts',
    'packages/desktop/shared-texture-host.ts',
    'packages/desktop/scripts/build-host-launcher.mjs',
  ]) put(root, file, '// fixture\n')
  put(root, 'packages/desktop/dist/local-host-launcher.js', 'export const launcher = 1\n')
  put(root, 'packages/desktop/dist/package.json', JSON.stringify({ type: 'module' }))
  writeTextureSet(root, 'packages/desktop/lib/native/win32-x64')
  const rows = [{ label: 'fixture', sourceDir, outDir }]
  return { root, desktopDir, rows, sourceDir, outDir }
}

const guardOptions = (fixtureValue, extra = {}) => ({ root: fixtureValue.root, desktopDir: fixtureValue.desktopDir, rows: fixtureValue.rows, ...extra })

test('electron-pack mode: all seven artifact groups fresh', () => {
  const f = fixture()
  try {
    const verdicts = inspectPackArtifacts(guardOptions(f, { mode: 'electron-pack' }))
    assert.deepEqual(verdicts.map((verdict) => verdict.id), [
      'dist/web',
      'renderer/src/generated/typert',
      'dist/preload.cjs',
      'dist/control-plane',
      'desktop/dist/host-*-package',
      'lib/native/win32-x64',
      'dist/local-host-launcher.js',
    ])
    for (const verdict of verdicts) assert.equal(verdict.status, 'fresh', verdict.id + ': ' + verdict.detail)
    assert.doesNotThrow(() => assertPackArtifactsFresh(guardOptions(f, { mode: 'electron-pack', log: () => {} })))
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('electron-pack mode rejects non-Windows platforms', () => {
  const f = fixture()
  try {
    for (const platform of ['linux', 'darwin']) {
      assert.throws(
        () => inspectPackArtifacts(guardOptions(f, { mode: 'electron-pack', platform })),
        /supports Windows \(win32\) only/,
      )
      assert.throws(
        () => assertPackArtifactsFresh(guardOptions(f, { mode: 'electron-pack', platform, log: () => {} })),
        /supports Windows \(win32\) only/,
      )
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('each native assembly judges the artifacts it consumes', () => {
  const f = fixture()
  try {
    const verdicts = inspectPackArtifacts(guardOptions(f, { mode: 'sidecar' }))
    assert.deepEqual(verdicts.map((verdict) => verdict.id), ['dist/control-plane'])
    const web = inspectPackArtifacts(guardOptions(f, { mode: 'swift-app' }))
    assert.deepEqual(web.map(verdict => verdict.id), ['dist/web', 'renderer/src/generated/typert'])
    // an Electron-only artifact being stale must not block the Swift leg
    setMtime(join(f.desktopDir, 'dist', 'preload.cjs'), Date.now() - 7 * 24 * 3600 * 1000)
    put(f.root, 'packages/dsh-chamber-seed-fixture/dist/index.js', 'export const host = 2\n')
    assert.doesNotThrow(() => assertPackArtifactsFresh(guardOptions(f, { mode: 'sidecar', log: () => {} })))
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('stale dist/web input fails the guard and the message names the rebuild command', () => {
  const f = fixture()
  try {
    const changed = join(f.root, 'packages', 'renderer', 'src', 'app.tsx')
    writeFileSync(changed, 'export const app = 2\n')
    const future = new Date(Date.now() + 5000)
    utimesSync(changed, future, future)
    assert.throws(
      () => assertPackArtifactsFresh(guardOptions(f, { mode: 'swift-app', log: () => {} })),
      (error) => error instanceof Error
        && /dist\/web/.test(error.message)
        && error.message.includes(PACK_INPUT_REBUILD_COMMANDS.web)
        && /输入摘要不一致/.test(error.message),
    )
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('control-plane rejects changed input and output bytes even when mtimes do not advance', () => {
  const f = fixture()
  try {
    const options = guardOptions(f, { mode: 'sidecar', log: () => {} })
    const lock = join(f.root, 'pnpm-lock.yaml')
    const ws = join(f.root, 'packages/control-plane/node_modules/ws/index.js')
    const compiled = join(f.desktopDir, 'dist', 'control-plane', 'index.js')
    const originalLock = readFileSync(lock)
    const originalCompiled = readFileSync(compiled)
    setMtime(compiled, 1)
    assert.doesNotThrow(() => assertPackArtifactsFresh(options))
    for (const [file, original, expected] of [
      [lock, originalLock, /输入摘要不一致/u],
      [ws, readFileSync(ws), /输入摘要不一致/u],
      [compiled, originalCompiled, /产物内容与构建时不一致/u],
    ]) {
      writeFileSync(file, 'changed bytes')
      setMtime(file, 1)
      assert.throws(() => assertPackArtifactsFresh(options), error =>
        expected.test(error.message) && error.message.includes(PACK_INPUT_REBUILD_COMMANDS.controlPlane))
      writeFileSync(file, original)
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('the preflight fingerprints compiler bytes at the same override path', () => {
  const f = fixture()
  try {
    const binary = put(f.root, 'override-esbuild', 'before')
    const options = { root: f.root, env: { ESBUILD_BINARY_PATH: binary } }
    const before = controlPlaneToolVersion(options)
    writeFileSync(binary, 'after!')
    assert.notEqual(controlPlaneToolVersion(options), before)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('stale preload and stale host package fail the strict electron-pack mode', () => {
  const f = fixture()
  try {
    setMtime(join(f.desktopDir, 'dist', 'preload.cjs'), Date.now() - 3600 * 1000)
    writeFileSync(join(f.sourceDir, 'dist', 'index.js'), 'export const host = 3\n')
    assert.throws(
      () => assertPackArtifactsFresh(guardOptions(f, { mode: 'electron-pack', log: () => {} })),
      (error) => error instanceof Error
        && error.message.includes(PACK_INPUT_REBUILD_COMMANDS.preload)
        && error.message.includes(PACK_INPUT_REBUILD_COMMANDS.hostPackages)
        && /dist\/preload\.cjs/.test(error.message)
        && /host-\*-package/.test(error.message),
    )
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('the host package row set cannot shrink silently (one missing directory = stale)', () => {
  const f = fixture()
  try {
    // A second row stays present, so the aggregate verdict cannot degrade to
    // "all missing" — the vanished row must be reported as stale.
    const source2 = join(f.root, 'packages', 'dsh-chamber-seed-fixture2')
    const out2 = join(f.desktopDir, 'dist', 'host-other-package')
    put(f.root, 'packages/dsh-chamber-seed-fixture2/package.json', JSON.stringify({ name: 'seed-fixture2' }))
    put(f.root, 'packages/dsh-chamber-seed-fixture2/dist/index.js', 'export const host2 = 1\n')
    put(f.root, 'packages/desktop/dist/host-other-package/package.json', JSON.stringify({ name: 'seed-fixture2' }))
    put(f.root, 'packages/desktop/dist/host-other-package/dist/index.js', 'export const host2 = 1\n')
    writeBuildManifest(out2, {
      artifactId: hostPackageArtifactId(out2),
      inputs: hostPackageInputFiles(source2, { root: f.root }),
      toolVersion: hostPackageToolVersion(),
    })
    const rows = [...f.rows, { label: 'other', sourceDir: source2, outDir: out2 }]
    rmSync(f.outDir, { recursive: true, force: true })
    const verdict = inspectPackArtifacts({ ...guardOptions(f), rows, mode: 'electron-pack' }).find((entry) => entry.id === 'desktop/dist/host-*-package')
    assert.equal(verdict.status, 'stale')
    assert.match(verdict.detail, /缺/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('fresh-checkout absence: default is a loud SKIP, requirePresence turns it into a red', () => {
  const f = fixture()
  const logs = []
  try {
    rmSync(join(f.desktopDir, 'dist'), { recursive: true, force: true })
    rmSync(join(f.desktopDir, 'lib'), { recursive: true, force: true })
    rmSync(join(f.root, 'packages/renderer/src/generated/typert'), { recursive: true, force: true })
    const verdicts = inspectPackArtifacts(guardOptions(f, { mode: 'electron-pack' }))
    assert.deepEqual(verdicts.map((verdict) => verdict.status), ['missing', 'missing', 'missing', 'missing', 'missing', 'missing', 'missing'])
    assert.doesNotThrow(() => assertPackArtifactsFresh(guardOptions(f, { mode: 'electron-pack', log: (line) => logs.push(line) })))
    assert.ok(logs.filter((line) => /SKIP/.test(line)).length === 7, logs.join('\n'))
    assert.ok(logs.every((line) => /重建：/.test(line)), 'every SKIP names the rebuild command')
    assert.throws(
      () => assertPackArtifactsFresh(guardOptions(f, { mode: 'electron-pack', requirePresence: true, log: () => {} })),
      /打包前输入断言失败（7 项）/,
    )
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('electron-pack mode enforces sharedTexture addons, frame-forwarding record and the host launcher', () => {
  const f = fixture()
  try {
    const frameDir = join(f.desktopDir, 'lib', 'native', 'win32-x64')
    rmSync(join(frameDir, 'frame-forwarding.node'))
    assert.throws(
      () => assertPackArtifactsFresh(guardOptions(f, { mode: 'electron-pack', requirePresence: true, log: () => {} })),
      error => error instanceof Error
        && error.message.includes('lib/native/win32-x64')
        && error.message.includes(PACK_INPUT_REBUILD_COMMANDS.nativeTextures),
    )
    const restoredFrame = peImage('frame-restored')
    put(f.root, 'packages/desktop/lib/native/win32-x64/frame-forwarding.node', restoredFrame)
    writeFileSync(join(frameDir, 'frame-forwarding.json'), JSON.stringify(nativeTextureRecord({
      name: 'frame-forwarding', platform: 'darwin-arm64', sha256: sha256Hex(restoredFrame),
      protocolVersion: 1, capabilities: ['transferable-tx'],
    })))
    let verdicts = inspectPackArtifacts(guardOptions(f, { mode: 'electron-pack' }))
    assert.equal(verdicts.find((verdict) => verdict.id === 'lib/native/win32-x64').status, 'stale')
    writeFileSync(join(frameDir, 'frame-forwarding.json'), JSON.stringify(nativeTextureRecord({
      name: 'frame-forwarding', platform: 'win32-x64', sha256: sha256Hex(restoredFrame),
      protocolVersion: 1, capabilities: ['transferable-tx'],
    })))
    setMtime(join(f.desktopDir, 'dist', 'local-host-launcher.js'), Date.now() - 3600 * 1000)
    verdicts = inspectPackArtifacts(guardOptions(f, { mode: 'electron-pack' }))
    assert.equal(verdicts.find((verdict) => verdict.id === 'dist/local-host-launcher.js').status, 'stale')
    rmSync(join(f.desktopDir, 'dist', 'local-host-launcher.js'))
    assert.throws(
      () => assertPackArtifactsFresh(guardOptions(f, { mode: 'electron-pack', requirePresence: true, log: () => {} })),
      error => error instanceof Error
        && error.message.includes('dist/local-host-launcher.js')
        && error.message.includes(PACK_INPUT_REBUILD_COMMANDS.hostLauncher),
    )
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('P2-16: the Swift leg verifies the generated typert tree, not only the dist/web manifest', () => {
  const f = fixture()
  try {
    const typertFile = join(f.root, 'packages/renderer/src/generated/typert', 'dsh-agent-preset-registry', 'typert.remote-client.js')
    const original = readFileSync(typertFile)
    writeFileSync(typertFile, '// stale generated remote\n')
    // The dist/web manifest is rewritten on top of the stale tree: the
    // manifest-only check can no longer prove the generated tree (the audit
    // failure mode), so the independent typert verification must catch it.
    writeWebDistBuildManifest({ webDistDir: join(f.desktopDir, 'dist', 'web'), root: f.root })
    const web = inspectPackArtifacts(guardOptions(f, { mode: 'swift-app' })).find((entry) => entry.id === 'dist/web')
    assert.equal(web.status, 'fresh', 'the manifest matches its inputs again')
    const renderer = inspectRendererFreshness(guardOptions(f))
    assert.equal(renderer.status, 'stale', 'the reuse decision must not trust a self-consistent old manifest')
    assert.match(renderer.detail, /typert/)
    assert.throws(
      () => assertPackArtifactsFresh(guardOptions(f, { mode: 'swift-app', log: () => {} })),
      (error) => error instanceof Error
        && /renderer\/src\/generated\/typert/.test(error.message)
        && error.message.includes(PACK_INPUT_REBUILD_COMMANDS.typert)
        && /内容不一致/.test(error.message)
        && !/dist\/web/.test(error.message),
      'a changed generated remote must fail the Swift input guard with the rebuild command',
    )
    writeFileSync(typertFile, original)
    writeWebDistBuildManifest({ webDistDir: join(f.desktopDir, 'dist', 'web'), root: f.root })
    assert.equal(inspectRendererFreshness(guardOptions(f)).status, 'fresh')

    // A missing generated artifact (old remote tree, roster shrink) is stale too.
    rmSync(typertFile)
    const verdict = inspectTypert({ root: f.root })
    assert.equal(verdict.status, 'stale')
    assert.match(verdict.detail, /重跑多出/)
    writeFileSync(typertFile, original)

    // A generator that cannot run is fail-closed, never "no evidence = fresh".
    writeFileSync(join(f.root, 'packages/renderer/scripts/gen-typert-remotes.mjs'), 'process.exit(3)\n')
    const broken = inspectTypert({ root: f.root })
    assert.equal(broken.status, 'stale')
    assert.match(broken.detail, /无法复验 typert 生成物/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('unknown mode is rejected instead of silently judging nothing', () => {
  const f = fixture()
  try {
    assert.throws(() => inspectPackArtifacts(guardOptions(f, { mode: 'wishful' })), /未知 mode/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('rebuilding equal bytes leaves the existing bundle in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-artifact-publication-'))
  try {
    const target = join(dir, 'dist', 'index.js')
    assert.equal(publishBundleIfChanged(target, Buffer.from('original')), true)
    setMtime(target, 1)
    assert.equal(publishBundleIfChanged(target, Buffer.from('original')), false)
    assert.equal(statSync(target).mtimeMs, 1)
    assert.equal(publishBundleIfChanged(target, Buffer.from('changed')), true)
    assert.equal(readFileSync(target, 'utf8'), 'changed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the native commands enter the argument parser before build, then verify their inputs before replacing output', () => {
  const sidecar = readFileSync(SIDECAR_SCRIPT, 'utf8')
  const guard = sidecar.indexOf("assertPackArtifactsFresh({ mode: 'sidecar'")
  const dryRun = sidecar.indexOf('return { dryRun: true, layout }')
  const firstWrite = sidecar.indexOf('mkdirSync(layout.outDir,', dryRun)
  assert.ok(dryRun !== -1 && dryRun < guard && guard < firstWrite)
  const native = readFileSync(join(REPO_ROOT, 'macos/scripts/build-swift-app.mjs'), 'utf8')
  const webGuard = native.indexOf('webDistInput = verifyWebDistInput(')
  assert.ok(webGuard > native.indexOf('return { dryRun: true, layout: plan.layout')
    && webGuard < native.indexOf('rmSync(layout.appDir,'))
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(scripts['build:sidecar'], 'node packages/desktop/scripts/build-sidecar.mjs')
  assert.equal(scripts['build:swift-app'], 'node macos/scripts/build-swift-app.mjs')
  // Windows Electron packaging closure (design 23): before-pack verifies the
  // electron-pack inputs (web / preload / control-plane / host package copies)
  // at the consumer before electron-builder materializes the runtime core.
  const beforePack = readFileSync(BEFORE_PACK_SCRIPT, 'utf8')
  assert.match(beforePack, /from '\.\/pack-input-guards\.mjs'/)
  assert.match(beforePack, /mode: 'electron-pack', requirePresence: true/)
  const defaultStart = beforePack.indexOf('export default async function beforePack')
  const guardAt = beforePack.indexOf("mode: 'electron-pack'", defaultStart)
  const materializeAt = beforePack.indexOf('materializeRuntimeCore({', defaultStart)
  assert.ok(
    defaultStart !== -1 && guardAt > defaultStart && materializeAt > guardAt,
    'the pack-input guard must run before the workspace link is replaced',
  )
  assert.ok(existsSync(join(REPO_ROOT, 'docs', 'progress', 'electron-frozen.md')))
})

test('Windows Electron packaging config stays aligned with upstream electron-builder and chamber-owned identity', () => {
  const desktopDir = join(REPO_ROOT, 'packages', 'desktop')
  const pkg = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'))
  assert.equal(pkg.build.appId, 'com.dshchamber.desktop')
  assert.ok(pkg.build.protocols.some((entry) => entry.schemes.includes('dsh-chamber')))
  assert.ok(pkg.build.files.includes('lib/native/**/*'), 'sharedTexture addons must be collected into app.asar')
  assert.ok(pkg.build.asarUnpack.includes('lib/native/**/*'), 'sharedTexture addons must be unpacked for native loading')
  assert.ok(pkg.build.asarUnpack.includes('dist/local-host-launcher.js'), 'the managed-host launcher must be unpacked for the runtime Node')
  assert.ok(pkg.build.asarUnpack.includes('dist/package.json'), 'the unpacked dist ESM marker package.json must be unpacked with the launcher')
  assert.equal(pkg.scripts['build:host-launcher'], 'node scripts/build-host-launcher.mjs')
  assert.deepEqual(pkg.build.win.target, ['nsis'])
  assert.equal(pkg.build.win.forceCodeSigning, false)
  assert.deepEqual(pkg.build.win.signtoolOptions.signingHashAlgorithms, ['sha256'])
  assert.equal(pkg.build.win.signtoolOptions.rfc3161TimeStampServer, 'http://timestamp.digicert.com')
  assert.equal(pkg.build.nsis.oneClick, false)
  assert.equal(pkg.build.nsis.perMachine, false)
  assert.equal(pkg.build.nsis.allowElevation, false)
  assert.equal(pkg.build.nsis.allowToChangeInstallationDirectory, true)
  assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false)
  assert.equal(pkg.build.nsis.differentialPackage, false)
  assert.equal(pkg.build.nsis.include, 'scripts/nsis-uninstall-cleanup.nsh')
  assert.equal(pkg.build.beforePack, './scripts/before-pack.mjs')
  assert.equal(pkg.build.afterPack, './scripts/after-pack-adhoc-sign.mjs')
  assert.ok(
    pkg.build.extraResources.some((entry) => entry.from === 'resources/icon.ico' && entry.to === 'icon.ico'),
    'Windows tray icon resource must ship as resources/icon.ico (main tray candidate list)',
  )
  const nsh = readFileSync(join(desktopDir, 'scripts', 'nsis-uninstall-cleanup.nsh'), 'utf8')
  assert.match(nsh, /!include "LogicLib\.nsh"/)
  assert.match(nsh, /\$\{If\} \$\{isUpdated\}/)
  for (const value of ['dsh-chamber', '@dsh-chamber/desktop', 'com.dshchamber.desktop'])
    assert.ok(nsh.includes('"' + value + '"'), 'the uninstaller must clean the Run value ' + value)
  assert.ok(nsh.includes('DeleteRegKey HKCU "Software\\Classes\\dsh-chamber"'))
  assert.ok(nsh.includes('WriteRegStr HKCU "Software\\Classes\\dsh-chamber\\shell\\open\\command"'), 'the installer must register the dsh-chamber protocol')
  assert.ok(nsh.includes('WriteRegStr HKCU "Software\\Classes\\CLSID\\${DSH_CHAMBER_TOAST_ACTIVATOR_CLSID}\\LocalServer32"'), 'the installer must pre-register the fixed ToastActivator LocalServer32')
  assert.match(nsh, /Goto dshChamberUninstallCleanupDone/)
  // Fixed ToastActivator CLSID single source: electron-edges.ts constant and
  // the NSIS installer/uninstaller literal must stay in step.
  const edges = readFileSync(join(desktopDir, 'electron', 'electron-edges.ts'), 'utf8')
  const clsid = /WINDOWS_TOAST_ACTIVATOR_CLSID = '([0-9a-fA-F-]+)'/.exec(edges)?.[1]
  assert.ok(clsid, 'electron-edges.ts must export WINDOWS_TOAST_ACTIVATOR_CLSID')
  assert.ok(nsh.toLowerCase().includes(clsid.toLowerCase()), 'NSIS must use the same ToastActivator CLSID literal as electron-edges.ts')
  assert.match(nsh, /WriteRegStr HKCU "Software\\Classes\\CLSID\\\$\{DSH_CHAMBER_TOAST_ACTIVATOR_CLSID\}\\LocalServer32"/)
  assert.match(nsh, /DeleteRegKey HKCU "Software\\Classes\\CLSID\\\$\{DSH_CHAMBER_TOAST_ACTIVATOR_CLSID\}"/)
  assert.match(nsh, /WinShell::SetLnkAUMI "\$newStartMenuLink" "\$\{APP_ID\}"/)
  assert.match(nsh, /CreateShortCut "\$newStartMenuLink" "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"/)
  const beta = readFileSync(join(desktopDir, 'electron-builder.beta.yml'), 'utf8')
  assert.match(beta, /extends: \.\/electron-builder\.base\.cjs/)
  assert.match(beta, /dshChamberUpdateChannel: beta/)
  assert.match(beta, /channel: beta/)
  const base = readFileSync(join(desktopDir, 'electron-builder.base.cjs'), 'utf8')
  assert.match(base, /require\('\.\/package\.json'\)\.build/)
  // Root script surface the Windows packaging/release legs depend on.
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(rootPkg.scripts.postinstall, 'node scripts/dev/bootstrap/ensure-electron.mjs')
  assert.equal(rootPkg.scripts['dev:desktop'], 'pnpm --filter @dsh-chamber/desktop run dev')
  assert.match(rootPkg.scripts['build:desktop'], /build:preload/)
  assert.match(rootPkg.scripts['build:desktop'], /build:host-graph-package/)
  assert.match(rootPkg.scripts['test:win32'], /--filter @dsh-chamber\/desktop run test:win32/)
  assert.equal(pkg.scripts.dev, 'node scripts/electron-dev.mjs')
  assert.match(pkg.scripts['test:win32'], /scripts\/test\.mjs --win32/)
})

async function windowsPackFixture(root, { updateText } = {}) {
  const appDir = join(root, 'win-unpacked')
  const resources = join(appDir, 'resources')
  const runtimeDir = join(resources, 'vendor', 'dsh')
  const { version } = readRuntimeLock(readFileSync(join(REPO_ROOT, RUNTIME_LOCK), 'utf8'))
  mkdirSync(join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  writeFileSync(join(appDir, 'dsh-chamber-electron.exe'), '')
  writeFileSync(join(runtimeDir, 'package.json'), JSON.stringify({
    dependencies: { '@deepseek-ai/dsh': version },
    dsh: { platform: 'win32-x64' },
  }))
  writeFileSync(join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }))
  const unpacked = join(resources, 'app.asar.unpacked')
  writeTextureSet(resources, 'app.asar.unpacked/lib/native/win32-x64')
  mkdirSync(join(unpacked, 'dist'), { recursive: true })
  writeFileSync(join(unpacked, 'dist', 'local-host-launcher.js'), 'export const launcher = 1\n')
  writeFileSync(join(unpacked, 'dist', 'package.json'), JSON.stringify({ type: 'module' }))
  for (const relativePath of ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/pnpm.mjs']) {
    put(resources, join('pnpm', relativePath), relativePath === 'package.json' ? JSON.stringify({ name: 'pnpm', version: '11.28.5' }, null, 2) : '')
  }
  put(resources, 'primary-runtime/runtime.json', JSON.stringify({ platform: 'win32', arch: 'x64', payload: 'complete' }))
  put(resources, 'primary-runtime/dependencies/python/python.exe', peImage('python'))
  mkdirSync(join(resources, 'primary-runtime', 'dependencies', 'python', 'Lib', 'site-packages'), { recursive: true })
  put(resources, 'office-skills/office/SKILL.md', '# office\n')
  const asarSrc = join(root, 'asar-src')
  for (const relativePath of [
    'package.json',
    'electron/main.ts',
    'dist/preload.cjs',
    'dist/control-plane/index.js',
    'dist/web/index.html',
  ]) {
    const content = relativePath === 'package.json'
      ? JSON.stringify({ name: 'dsh-chamber' }, null, 2)
      : (relativePath.endsWith('.html') ? '<!doctype html>' : 'export {};')
    put(asarSrc, relativePath, content)
  }
  if (existsSync(unpacked)) cpSync(unpacked, asarSrc, { recursive: true, force: true })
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
  put(asarSrc, SOURCE_RUNTIME_DESCRIPTOR_RELATIVE, JSON.stringify(sourceDescriptor, undefined, 2) + '\n')
  await require('@electron/asar').createPackageWithOptions(asarSrc, join(resources, 'app.asar'), { unpack: '*' })
  writePackagedRuntimeDescriptor({
    resourcesDir: resources,
    env: {
      DSH_CHAMBER_BUILD_COMMIT: process.env.DSH_CHAMBER_BUILD_COMMIT ?? process.env.GITHUB_SHA ?? null,
      DSH_CHAMBER_BUILD_DIRTY: 'false',
    },
  })
  if (updateText !== undefined) writeFileSync(join(resources, 'app-update.yml'), updateText)
  return appDir
}
const STABLE_APP_UPDATE = [
  'provider: github',
  'owner: panzeyu2013',
  'repo: dsh-chamber',
  'updaterCacheDirName: dsh-chamber-electron-updater',
  '',
].join('\n')

test('verify-windows-pack: app-update.yml parser handles scalars and publisherName lists', async () => {
  const { parseAppUpdateYaml } = await import('./verify-windows-pack.mjs')
  const parsed = parseAppUpdateYaml([
    'provider: github',
    'publisherName:',
    '  - CN=Chamber, O=Chamber, C=CN',
    'updaterCacheDirName: x',
  ].join('\n'))
  assert.equal(parsed.provider, 'github')
  assert.deepEqual(parsed.publisherName, ['CN=Chamber, O=Chamber, C=CN'])
  assert.equal(parsed.updaterCacheDirName, 'x')
})

test('verify-windows-pack: unsigned stable pack passes and enforces publisherName absence', async () => {
  const { verifyWindowsPack } = await import('./verify-windows-pack.mjs')
  const root = mkdtempSync(join(tmpdir(), 'dsh-win-pack-'))
  try {
    const appDir = await windowsPackFixture(root, { updateText: STABLE_APP_UPDATE })
    assert.deepEqual(verifyWindowsPack({ appDir, signed: false }).problems, [])
    const leaks = await windowsPackFixture(join(root, 'leak'), { updateText: STABLE_APP_UPDATE + 'publisherName:\n  - CN=Leak\n' })
    assert.match(verifyWindowsPack({ appDir: leaks, signed: false }).problems.join('\n'), /unsigned Windows build must not write/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verify-windows-pack: signed pack requires publisherName, beta requires channel: beta', async () => {
  const { verifyWindowsPack } = await import('./verify-windows-pack.mjs')
  const root = mkdtempSync(join(tmpdir(), 'dsh-win-pack-'))
  try {
    const unsignedApp = await windowsPackFixture(join(root, 'unsigned'), { updateText: STABLE_APP_UPDATE })
    assert.match(verifyWindowsPack({ appDir: unsignedApp, signed: true }).problems.join('\n'), /must write app-update.yml publisherName/)
    const signedApp = await windowsPackFixture(join(root, 'signed'), {
      updateText: STABLE_APP_UPDATE + 'publisherName:\n  - CN=Chamber\n',
    })
    assert.deepEqual(verifyWindowsPack({ appDir: signedApp, signed: true }).problems, [])
    assert.match(verifyWindowsPack({ appDir: signedApp, signed: true, beta: true }).problems.join('\n'), /must carry channel: beta/)
    const betaApp = await windowsPackFixture(join(root, 'beta'), {
      updateText: STABLE_APP_UPDATE + 'publisherName: CN=Chamber\nchannel: beta\n',
    })
    assert.deepEqual(verifyWindowsPack({ appDir: betaApp, signed: true, beta: true }).problems, [])
    assert.match(verifyWindowsPack({ appDir: betaApp, signed: true }).problems.join('\n'), /must not carry a channel/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verify-windows-pack: missing app-update.yml fails (dir-only rehearsal would not write it)', async () => {
  const { verifyWindowsPack } = await import('./verify-windows-pack.mjs')
  const root = mkdtempSync(join(tmpdir(), 'dsh-win-pack-'))
  try {
    const appDir = await windowsPackFixture(root)
    assert.match(verifyWindowsPack({ appDir, signed: false }).problems.join('\n'), /missing .*app-update\.yml/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verify-windows-pack: unpacked sharedTexture addons and host launcher are required', async () => {
  const { verifyWindowsPack } = await import('./verify-windows-pack.mjs')
  const root = mkdtempSync(join(tmpdir(), 'dsh-win-pack-'))
  try {
    const appDir = await windowsPackFixture(join(root, 'base'), { updateText: STABLE_APP_UPDATE })
    assert.deepEqual(verifyWindowsPack({ appDir, signed: false }).problems, [])
    const missingAddon = await windowsPackFixture(join(root, 'addon'), { updateText: STABLE_APP_UPDATE })
    rmSync(join(missingAddon, 'resources', 'app.asar.unpacked', 'lib', 'native', 'win32-x64', 'frame-forwarding.node'))
    assert.match(verifyWindowsPack({ appDir: missingAddon, signed: false }).problems.join('\n'), /frame-forwarding\.node/)
    const badRecord = await windowsPackFixture(join(root, 'record'), { updateText: STABLE_APP_UPDATE })
    writeFileSync(join(badRecord, 'resources', 'app.asar.unpacked', 'lib', 'native', 'win32-x64', 'frame-forwarding.json'), JSON.stringify({ platform: 'darwin-arm64', protocolVersion: 1, capabilities: ['x'] }))
    assert.match(verifyWindowsPack({ appDir: badRecord, signed: false }).problems.join('\n'), /platform must be win32-x64/)
    const missingLauncher = await windowsPackFixture(join(root, 'launcher'), { updateText: STABLE_APP_UPDATE })
    rmSync(join(missingLauncher, 'resources', 'app.asar.unpacked', 'dist', 'local-host-launcher.js'))
    assert.match(verifyWindowsPack({ appDir: missingLauncher, signed: false }).problems.join('\n'), /local-host-launcher\.js/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verify-windows-pack: signer verification checks the app exe and NSIS installer with LiteralPath', async () => {
  const { verifyWindowsSigner } = await import('./verify-windows-pack.mjs')
  const calls = []
  const result = verifyWindowsSigner({
    files: ['/x/win-unpacked/dsh-chamber-electron.exe', '/x/dsh-chamber-electron Setup 0.4.7.exe'],
    publisherName: 'CN=Chamber',
    spawn: (command, args, options) => { calls.push({ command, args, options }); return { status: 0, stdout: '', stderr: '' } },
  })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.match(calls[0].args.join(' '), /Get-AuthenticodeSignature -LiteralPath/)
  assert.equal(calls[0].options.env.DSH_CHAMBER_SIGN_FILES,
    '/x/win-unpacked/dsh-chamber-electron.exe\n/x/dsh-chamber-electron Setup 0.4.7.exe')
  assert.equal(calls[0].options.env.DSH_CHAMBER_PUBLISHER, 'CN=Chamber')
})

test('verify-windows-pack: bare launcher imports are rejected', async () => {
  const { bareLauncherSpecifiers } = await import('./build-host-launcher.mjs')
  assert.deepEqual(bareLauncherSpecifiers("import { readFileSync } from 'node:fs'\nimport x from './x.js'\n"), [])
  assert.deepEqual(bareLauncherSpecifiers("import { app } from 'electron'\n"), ['electron'])
})
