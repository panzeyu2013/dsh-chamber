import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  BUILD_MANIFEST_FILE,
  BUILD_MANIFEST_SCHEMA_VERSION,
  WEB_DIST_ARTIFACT_ID,
  WEB_DIST_INPUT_PACKAGE_DIRS,
  digestEntries,
  hostPackageArtifactId,
  hostPackageInputFiles,
  hostPackageToolVersion,
  sha256File,
  verifyBuildManifest,
  webDistInputFiles,
  webDistToolVersion,
  writeBuildManifest,
  writeHostPackageBuildManifest,
  writeWebDistBuildManifest,
} from './build-manifest.mjs'
import { HOST_PACKAGE_BUILD_ROWS } from './build-host-graph-package.mjs'
import { applyPnpmNativeFilters } from './before-pack.mjs'
import {
  SOURCE_RUNTIME_DESCRIPTOR_RELATIVE,
  buildTraceability,
  createRuntimeTreeDescriptor,
  createPreparedSourceDescriptor,
  electronBuilderMainPackageJson,
  matchesExtraResourcesFilter,
  verifyPackagedAsarMembers,
  runtimeTreeRoots,
  runtimeTreeRootsForResources,
  verifyPreparedSourceDescriptor,
  verifyRuntimeTreeDescriptor,
  writePackagedRuntimeDescriptor,
  writeSourceRuntimeDescriptor,
} from './runtime-tree-descriptor.mjs'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** Write a file (creating its parent dirs). */
function put(root, relativePath, text) {
  const file = join(root, relativePath)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

/**
 * A minimal workspace-shaped fixture root: every declared dist/web input root
 * exists, a vite version is resolvable through the renderer tree, and the
 * builder files the production rules name are present as stub content.
 */
function webFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-build-manifest-'))
  for (const packageDir of WEB_DIST_INPUT_PACKAGE_DIRS) {
    put(root, join(packageDir, 'src', 'index.ts'), 'export const value = 1\n')
    put(root, join(packageDir, 'package.json'), JSON.stringify({ name: packageDir.split('/').pop(), version: '0.0.0' }))
  }
  put(root, 'packages/renderer/src/app.tsx', 'export const app = 1\n')
  put(root, 'packages/renderer/scripts/pipeline.mjs', 'export const pipeline = 1\n')
  put(root, 'packages/renderer/index.html', '<!doctype html>\n')
  put(root, 'packages/renderer/vite.config.mjs', 'export default {}\n')
  put(root, 'packages/renderer/node_modules/vite/package.json', JSON.stringify({ version: '6.4.3' }))
  put(root, 'packages/desktop/scripts/build-manifest.mjs', '// fixture builder stub\n')
  put(root, 'packages/desktop/scripts/build-host-graph-package.mjs', '// fixture builder stub\n')
  put(root, 'harness.commit', 'fixture-pin\n')
  put(root, 'package.json', '{}\n')
  put(root, 'pnpm-workspace.yaml', 'packages: []\n')
  put(root, 'pnpm-lock.yaml', 'lockfileVersion: 9\n')
  const webDist = join(root, 'packages', 'desktop', 'dist', 'web')
  put(root, 'packages/desktop/dist/web/index.html', '<!doctype html><title>fixture</title>\n')
  put(root, 'packages/desktop/dist/web/assets/main-abc.js', 'export const main = 1\n')
  put(root, 'packages/desktop/dist/web/perf-sizes.json', '{}\n')
  return { root, webDist }
}

/** A host package fixture: source seed package (package.json + dist) + target dir name. */
function hostFixture(root) {
  const sourceDir = join(root, 'packages', 'dsh-chamber-seed-fixture')
  const outDir = join(root, 'packages', 'desktop', 'dist', 'host-fixture-package')
  put(root, 'packages/dsh-chamber-seed-fixture/package.json', JSON.stringify({ name: 'seed-fixture' }))
  put(root, 'packages/dsh-chamber-seed-fixture/dist/index.js', 'export const host = 1\n')
  mkdirSync(outDir, { recursive: true })
  const rows = [{ label: 'fixture', sourceDir, outDir }]
  return { sourceDir, outDir, rows }
}

/** Move mtime forward so "modified after build" diagnostics are deterministic. */
function touchFuture(file, seconds = 5) {
  const at = new Date(Date.now() + seconds * 1000)
  utimesSync(file, at, at)
}

test('runtime tree descriptor seals paths/bytes/sha256/executable and detects tree drift', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-runtime-descriptor-'))
  try {
    const desktop = join(root, 'packages', 'desktop')
    put(desktop, 'package.json', JSON.stringify({
      build: {
        extraResources: [
          { from: 'vendor/dsh', to: 'vendor/dsh', filter: ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'] },
          { from: 'vendor/dsh/node_modules', to: 'vendor/dsh/node_modules', filter: ['**/*'] },
          { from: 'resources/primary-runtime', to: 'primary-runtime' },
          { from: 'resources/office-skills', to: 'office-skills' },
          { from: 'node_modules/pnpm', to: 'pnpm', filter: ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/**/*'] },
        ],
      },
    }))
    put(desktop, 'vendor/dsh/package.json', '{"name":"fixture"}\n')
    put(desktop, 'vendor/dsh/node_modules/x/index.js', 'export const x = 1\n')
    put(desktop, 'resources/primary-runtime/runtime.json', '{"payload":"complete"}\n')
    put(desktop, 'resources/primary-runtime/dependencies/python/python.exe', 'MZ')
    put(desktop, 'resources/office-skills/office/SKILL.md', '# office\n')
    put(desktop, 'node_modules/pnpm/package.json', '{"name":"pnpm"}\n')
    put(desktop, 'node_modules/pnpm/bin/pnpm.cjs', '')
    put(desktop, 'node_modules/pnpm/bin/pnpm.mjs', '')
    put(desktop, 'node_modules/pnpm/dist/pnpm.mjs', '')
    chmodSync(join(desktop, 'resources', 'primary-runtime', 'dependencies', 'python', 'python.exe'), 0o755)
    const descriptor = createRuntimeTreeDescriptor({ desktopDir: desktop })
    writeSourceRuntimeDescriptor({ desktopDir: desktop, config: JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')).build })
    assert.ok(existsSync(join(desktop, ...SOURCE_RUNTIME_DESCRIPTOR_RELATIVE.split('/'))))
    assert.equal(descriptor.trees['vendor/dsh'].length, 2)
    const entry = descriptor.trees['primary-runtime'].find(item => item.path.endsWith('python.exe'))
    assert.equal(entry.bytes, 2)
    assert.match(entry.sha256, /^[0-9a-f]{64}$/u)
    assert.equal(entry.executable, true)
    const roots = runtimeTreeRoots(desktop)
    assert.deepEqual(verifyRuntimeTreeDescriptor(descriptor, { roots }), [])
    writeFileSync(join(desktop, 'vendor', 'dsh', 'package.json'), 'changed\n')
    assert.match(verifyRuntimeTreeDescriptor(descriptor, { roots }).join('\n'), /vendor\/dsh package\.json sha256 changed/)
    writeFileSync(join(desktop, 'vendor', 'dsh', 'extra.txt'), 'extra')
    assert.match(verifyRuntimeTreeDescriptor(descriptor, { roots }).join('\n'), /unexpected file extra\.txt/)
    rmSync(join(desktop, 'resources', 'office-skills', 'office', 'SKILL.md'))
    assert.match(verifyRuntimeTreeDescriptor(descriptor, { roots }).join('\n'), /missing office\/SKILL\.md/)
    const resources = join(root, 'resources')
    mkdirSync(join(resources, 'vendor', 'dsh'), { recursive: true })
    mkdirSync(join(resources, 'primary-runtime', 'dependencies', 'python'), { recursive: true })
    mkdirSync(join(resources, 'office-skills', 'office'), { recursive: true })
    writeFileSync(join(resources, 'vendor', 'dsh', 'package.json'), '{"name":"fixture"}\n')
    writeFileSync(join(resources, 'primary-runtime', 'dependencies', 'python', 'python.exe'), 'MZ')
    writeFileSync(join(resources, 'office-skills', 'office', 'SKILL.md'), '# office\n')
    mkdirSync(join(resources, 'pnpm', 'bin'), { recursive: true })
    mkdirSync(join(resources, 'pnpm', 'dist'), { recursive: true })
    writeFileSync(join(resources, 'pnpm', 'package.json'), '{"name":"pnpm"}\n')
    writeFileSync(join(resources, 'pnpm', 'bin', 'pnpm.cjs'), '')
    writeFileSync(join(resources, 'pnpm', 'bin', 'pnpm.mjs'), '')
    writeFileSync(join(resources, 'pnpm', 'dist', 'pnpm.mjs'), '')
    const created = createRuntimeTreeDescriptor({ desktopDir: root, roots: runtimeTreeRootsForResources(resources) })
    assert.ok(created.trees['primary-runtime'].some(item => item.path.endsWith('python.exe')))
    assert.deepEqual(verifyRuntimeTreeDescriptor(created, { roots: runtimeTreeRootsForResources(resources) }), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})



test('prepared source descriptor mirrors extraResources filter and excludes vendor/dsh patches', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-prepared-source-filter-'))
  try {
    const desktop = join(root, 'desktop')
    put(desktop, 'package.json', JSON.stringify({
      build: {
        extraResources: [
          { from: 'vendor/dsh', to: 'vendor/dsh', filter: ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'] },
          { from: 'vendor/dsh/node_modules', to: 'vendor/dsh/node_modules', filter: ['**/*'] },
          { from: 'resources/primary-runtime', to: 'primary-runtime' },
          { from: 'resources/office-skills', to: 'office-skills' },
          { from: 'node_modules/pnpm', to: 'pnpm', filter: ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/**/*'] },
        ],
      },
    }))
    put(desktop, 'vendor/dsh/package.json', '{"name":"fixture"}\n')
    put(desktop, 'vendor/dsh/pnpm-lock.yaml', 'lockfileVersion: 9\n')
    put(desktop, 'vendor/dsh/pnpm-workspace.yaml', 'packages: []\n')
    put(desktop, 'vendor/dsh/patches/node-pty@1.2.0-beta.15.patch', 'patch\n')
    put(desktop, 'vendor/dsh/node_modules/pkg/index.js', 'export const pkg = 1\n')
    put(desktop, 'vendor/dsh/node_modules/.bin/foo.cmd', '@echo off\n')
    put(desktop, 'vendor/dsh/node_modules/.pnpm/foo@1.0.0/node_modules/foo/package.json', '{"name":"foo"}\n')
    put(desktop, 'vendor/dsh/node_modules/node-domexception/.history/x', 'history\n')
    put(desktop, 'resources/primary-runtime/runtime.json', '{"payload":"complete"}\n')
    put(desktop, 'resources/office-skills/office/SKILL.md', '# office\n')
    put(desktop, 'node_modules/pnpm/package.json', '{"name":"pnpm"}\n')
    put(desktop, 'node_modules/pnpm/bin/pnpm.cjs', '')
    put(desktop, 'node_modules/pnpm/bin/pnpm.mjs', '')
    put(desktop, 'node_modules/pnpm/dist/pnpm.mjs', '')
    put(desktop, 'node_modules/pnpm/dist/.bin/ignored.cmd', '@echo off\n')
    const source = writeSourceRuntimeDescriptor({ desktopDir: desktop, config: JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')).build })
    assert.deepEqual(source.trees['pnpm'].map(entry => entry.path), [
      'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/.bin/ignored.cmd', 'dist/pnpm.mjs', 'package.json',
    ])
    assert.deepEqual(source.trees['vendor/dsh'].map(entry => entry.path), [
      'node_modules/.bin/foo.cmd',
      'node_modules/.pnpm/foo@1.0.0/node_modules/foo/package.json',
      'node_modules/node-domexception/.history/x',
      'node_modules/pkg/index.js',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ])
    assert.equal(source.trees['vendor/dsh'].some(entry => entry.path.startsWith('patches/')), false,
      'patches are present in vendor/dsh root but excluded by extraResources filter')
    const resources = join(root, 'packaged-resources')
    for (const rel of [
      'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
      'node_modules/pkg/index.js', 'node_modules/.bin/foo.cmd',
      'node_modules/.pnpm/foo@1.0.0/node_modules/foo/package.json',
      'node_modules/node-domexception/.history/x',
    ]) {
      put(resources, 'vendor/dsh/' + rel, readFileSync(join(desktop, 'vendor', 'dsh', ...rel.split('/')), 'utf8'))
    }
    put(resources, 'primary-runtime/runtime.json', '{"payload":"complete"}\n')
    put(resources, 'office-skills/office/SKILL.md', '# office\n')
    for (const rel of ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/pnpm.mjs', 'dist/.bin/ignored.cmd']) {
      put(resources, 'pnpm/' + rel, readFileSync(join(desktop, 'node_modules', 'pnpm', ...rel.split('/')), 'utf8'))
    }
    const packaged = createRuntimeTreeDescriptor({ desktopDir: resources, roots: runtimeTreeRootsForResources(resources) })
    assert.deepEqual(verifyPreparedSourceDescriptor(source, packaged), [])
    put(resources, 'vendor/dsh/patches/leak.patch', 'leak\n')
    const leaked = createRuntimeTreeDescriptor({ desktopDir: resources, roots: runtimeTreeRootsForResources(resources) })
    assert.match(verifyPreparedSourceDescriptor(source, leaked).join('\n'), /packaged file was not in prepared source: vendor\/dsh\/patches\/leak\.patch/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})




test('source descriptor API rejects missing/unresolved config', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-source-config-boundary-'))
  try {
    const desktop = join(root, 'desktop')
    put(desktop, 'package.json', '{"name":"fixture","build":{"extraResources":[]}}\n')
    assert.throws(() => createPreparedSourceDescriptor({ desktopDir: desktop }),
      /requires the resolved electron-builder config/)
    assert.throws(() => createPreparedSourceDescriptor({ desktopDir: desktop, extraResources: [] }),
      /requires the resolved electron-builder config/)
    assert.throws(() => createPreparedSourceDescriptor({ desktopDir: desktop, config: {} }),
      /requires resolved config\.extraResources/)
    assert.throws(() => writeSourceRuntimeDescriptor({ desktopDir: desktop }),
      /requires the resolved electron-builder config/)
    assert.throws(() => writeSourceRuntimeDescriptor({ desktopDir: desktop, extraResources: [] }),
      /requires the resolved electron-builder config/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('source descriptor uses dynamically filtered resolved config for real pnpm fastlist', {
  skip: !existsSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'pnpm', 'dist', 'vendor', 'fastlist-0.3.0-x64.exe'))
    || !existsSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'pnpm', 'dist', 'vendor', 'fastlist-0.3.0-x86.exe')),
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pnpm-dynamic-filter-'))
  try {
    const realVendor = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'pnpm', 'dist', 'vendor')
    const desktop = join(root, 'desktop')
    const manifest = {
      name: 'fixture',
      build: {
        extraResources: [
          { from: 'vendor/dsh', to: 'vendor/dsh', filter: ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'] },
          { from: 'vendor/dsh/node_modules', to: 'vendor/dsh/node_modules', filter: ['**/*'] },
          { from: 'node_modules/pnpm', to: 'pnpm', filter: ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/**/*'] },
          { from: 'resources/primary-runtime', to: 'primary-runtime' },
          { from: 'resources/office-skills', to: 'office-skills' },
        ],
      },
    }
    put(desktop, 'package.json', JSON.stringify(manifest, undefined, 2))
    put(desktop, 'vendor/dsh/package.json', '{"name":"fixture"}\n')
    put(desktop, 'vendor/dsh/node_modules/pkg/index.js', 'export const pkg = 1\n')
    put(desktop, 'resources/primary-runtime/runtime.json', '{"payload":"complete"}\n')
    put(desktop, 'resources/office-skills/office/SKILL.md', '# office\n')
    put(desktop, 'node_modules/pnpm/package.json', '{"name":"pnpm","version":"11.28.5"}\n')
    put(desktop, 'node_modules/pnpm/bin/pnpm.cjs', '')
    put(desktop, 'node_modules/pnpm/bin/pnpm.mjs', '')
    put(desktop, 'node_modules/pnpm/dist/pnpm.mjs', '')
    const vendor = join(desktop, 'node_modules', 'pnpm', 'dist', 'vendor')
    mkdirSync(vendor, { recursive: true })
    for (const name of ['fastlist-0.3.0-x64.exe', 'fastlist-0.3.0-x86.exe']) {
      cpSync(join(realVendor, name), join(vendor, name))
    }
    // Unfiltered manifest config reproduces the P1: x86 binary would be selected.
    const raw = createPreparedSourceDescriptor({ desktopDir: desktop, config: JSON.parse(JSON.stringify(manifest.build)) })
    assert.ok(raw.trees.pnpm.some(entry => entry.path === 'dist/vendor/fastlist-0.3.0-x86.exe'))
    // beforePack resolves config dynamically, appending `!dist/vendor/fastlist-x86.exe`.
    const resolvedConfig = JSON.parse(JSON.stringify(manifest.build))
    const added = applyPnpmNativeFilters(resolvedConfig, join(desktop, 'node_modules', 'pnpm'))
    assert.ok(added.some(pattern => pattern.endsWith('fastlist-0.3.0-x86.exe')), added.join(','))
    const source = writeSourceRuntimeDescriptor({ desktopDir: desktop, config: resolvedConfig, outFile: join(root, 'source-descriptor.json') })
    assert.ok(source.trees.pnpm.some(entry => entry.path === 'dist/vendor/fastlist-0.3.0-x64.exe'))
    assert.equal(source.trees.pnpm.some(entry => entry.path === 'dist/vendor/fastlist-0.3.0-x86.exe'), false)
    // Derive the packaged resources from the same mutated filters using the
    // electron-builder FileMatcher semantics; no fastlist-x86 is copied.
    const resources = join(root, 'resources')
    for (const entry of resolvedConfig.extraResources) {
      const sourceRoot = join(desktop, ...entry.from.split('/'))
      if (!existsSync(sourceRoot)) continue
      const destination = join(resources, ...entry.to.split('/'))
      const copy = relative => {
        const directory = relative === '' ? sourceRoot : join(sourceRoot, ...relative.split('/'))
        for (const child of readdirSync(directory, { withFileTypes: true })) {
          const rel = relative === '' ? child.name : `${relative}/${child.name}`
          if (child.isDirectory()) { copy(rel); continue }
          if (!matchesExtraResourcesFilter(rel, entry.filter)) continue
          const target = join(destination, ...rel.split('/'))
          mkdirSync(dirname(target), { recursive: true })
          cpSync(join(sourceRoot, ...rel.split('/')), target)
        }
      }
      copy('')
    }
    const packaged = createRuntimeTreeDescriptor({ desktopDir: resources, roots: runtimeTreeRootsForResources(resources) })
    assert.ok(packaged.trees.pnpm.some(entry => entry.path === 'dist/vendor/fastlist-0.3.0-x64.exe'))
    assert.equal(packaged.trees.pnpm.some(entry => entry.path === 'dist/vendor/fastlist-0.3.0-x86.exe'), false)
    assert.deepEqual(verifyPreparedSourceDescriptor(source, packaged), [])
    assert.match(verifyPreparedSourceDescriptor(raw, packaged).join('\n'),
      /prepared source file is missing from package: pnpm\/dist\/vendor\/fastlist-0\.3\.0-x86\.exe/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})


test('beta extraMetadata merges into app.asar package.json digest like real electron-builder transformer', {
  skip: !existsSync(join(REPO_ROOT, 'packages', 'desktop', 'electron-builder.beta.yml')),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-beta-metadata-'))
  try {
    const desktopDir = join(REPO_ROOT, 'packages', 'desktop')
    const betaYml = join(desktopDir, 'electron-builder.beta.yml')
    const req = createRequire(import.meta.url)
    const builderRequire = createRequire(req.resolve('electron-builder'))
    const { getConfig } = builderRequire('app-builder-lib/out/util/config/config.js')
    const { createTransformer } = builderRequire('app-builder-lib/out/fileTransformer.js')
    const stableConfig = await getConfig(desktopDir)
    const betaConfig = await getConfig(desktopDir, betaYml)
    assert.deepEqual(betaConfig.extraMetadata, { dshChamberUpdateChannel: 'beta' })
    const sourceText = readFileSync(join(desktopDir, 'package.json'), 'utf8')
    const sha256 = text => createHash('sha256').update(text).digest('hex')
    const tempSrc = join(root, 'actual-src')
    put(tempSrc, 'package.json', sourceText)
    const actualTransformer = async (config) => {
      const transformer = createTransformer(tempSrc, config, config.extraMetadata)
      const transformed = await transformer(join(tempSrc, 'package.json'))
      return transformed ?? sourceText
    }
    const actualStable = await actualTransformer(stableConfig)
    const actualBeta = await actualTransformer(betaConfig)
    assert.equal(electronBuilderMainPackageJson(sourceText, stableConfig), actualStable)
    assert.equal(electronBuilderMainPackageJson(sourceText, betaConfig), actualBeta)
    assert.equal(JSON.parse(actualBeta).dshChamberUpdateChannel, 'beta')
    assert.equal(Object.hasOwn(JSON.parse(actualStable), 'dshChamberUpdateChannel'), false)
    // Source descriptor must use resolved config.extraMetadata and produce the
    // same digest the real beta transformer writes into app.asar.
    const minimalExtraResources = [
      { from: 'vendor/dsh', to: 'vendor/dsh', filter: ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'] },
      { from: 'vendor/dsh/node_modules', to: 'vendor/dsh/node_modules', filter: ['**/*'] },
      { from: 'node_modules/pnpm', to: 'pnpm', filter: ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/**/*'] },
      { from: 'resources/primary-runtime', to: 'primary-runtime' },
      { from: 'resources/office-skills', to: 'office-skills' },
    ]
    const desktop = join(root, 'desktop')
    put(desktop, 'package.json', sourceText)
    put(desktop, 'vendor/dsh/package.json', '{"name":"fixture"}\n')
    put(desktop, 'vendor/dsh/node_modules/pkg/index.js', 'export const pkg = 1\n')
    put(desktop, 'node_modules/pnpm/package.json', '{"name":"pnpm"}\n')
    put(desktop, 'node_modules/pnpm/bin/pnpm.cjs', '')
    put(desktop, 'node_modules/pnpm/bin/pnpm.mjs', '')
    put(desktop, 'node_modules/pnpm/dist/pnpm.mjs', '')
    put(desktop, 'resources/primary-runtime/runtime.json', '{"payload":"complete"}\n')
    put(desktop, 'resources/office-skills/office/SKILL.md', '# office\n')
    const sourceAsarRoot = join(root, 'source-asar')
    put(sourceAsarRoot, 'package.json', sourceText)
    for (const relative of ['electron/main.ts', 'dist/preload.cjs', 'dist/control-plane/index.js', 'dist/web/index.html']) {
      put(sourceAsarRoot, relative, 'export {};\n')
    }
    const stableSource = createPreparedSourceDescriptor({
      desktopDir: desktop, config: { ...stableConfig, extraResources: minimalExtraResources }, asarRoot: sourceAsarRoot,
    })
    const betaSource = createPreparedSourceDescriptor({
      desktopDir: desktop, config: { ...betaConfig, extraResources: minimalExtraResources }, asarRoot: sourceAsarRoot,
    })
    assert.equal(stableSource.asar['package.json'].sha256, sha256(actualStable))
    assert.equal(betaSource.asar['package.json'].sha256, sha256(actualBeta))
    assert.notEqual(betaSource.asar['package.json'].sha256, stableSource.asar['package.json'].sha256)
    const packAsar = async (name, packageJsonText) => {
      const src = join(root, name + '-src')
      put(src, 'package.json', packageJsonText)
      for (const relative of ['electron/main.ts', 'dist/preload.cjs', 'dist/control-plane/index.js', 'dist/web/index.html']) {
        put(src, relative, 'export {};\n')
      }
      const asarPath = join(root, name + '.asar')
      await req('@electron/asar').createPackageWithOptions(src, asarPath, {})
      return asarPath
    }
    const stableAsar = await packAsar('stable', actualStable)
    const betaAsar = await packAsar('beta', actualBeta)
    assert.deepEqual(verifyPackagedAsarMembers({ asarPath: stableAsar, sourceDescriptor: stableSource }), [])
    assert.deepEqual(verifyPackagedAsarMembers({ asarPath: betaAsar, sourceDescriptor: betaSource }), [])
    assert.match(verifyPackagedAsarMembers({ asarPath: stableAsar, sourceDescriptor: betaSource }).join('\n'),
      /packaged app\.asar member bytes changed: package\.json/)
    // Nested extraMetadata merge semantics match electron-builder deepAssign.
    const nestedRaw = JSON.stringify({ name: 'nested', version: '1.0.0', dependencies: { dep: '1' }, nested: { a: 1, b: 2 }, list: [1], build: {} }, undefined, 2)
    put(tempSrc, 'package.json', nestedRaw)
    const nestedConfig = { extraMetadata: { nested: { b: 3 }, list: [2, 1], added: true } }
    const nestedTransformer = createTransformer(tempSrc, {}, nestedConfig.extraMetadata)
    const actualNested = await nestedTransformer(join(tempSrc, 'package.json'))
    assert.equal(electronBuilderMainPackageJson(nestedRaw, nestedConfig), actualNested)
    assert.deepEqual(JSON.parse(actualNested).nested, { a: 1, b: 3 })
    assert.deepEqual(JSON.parse(actualNested).list, [1, 2])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the pnpm descriptor excludes builder-omitted placeholders while keeping runtime files', () => {
  const { build } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const { filter } = build.extraResources.find(entry => entry.to === 'pnpm')
  const directory = 'dist/node_modules/undici/lib/llhttp/'
  assert.equal(matchesExtraResourcesFilter(directory + '.gitkeep', filter), false)
  assert.equal(matchesExtraResourcesFilter(directory + '.DS_Store', filter), false)
  assert.equal(matchesExtraResourcesFilter(directory + '.gitkeep.js', filter), true)
  assert.equal(matchesExtraResourcesFilter(directory + 'llhttp.wasm.js', filter), true)
  assert.equal(matchesExtraResourcesFilter('dist/.bin/entry.cmd', filter), true)
})

test('extraResources filter matches electron-builder minimatch dot:true semantics', () => {
  for (const dotPath of ['.bin/foo.cmd', '.pnpm/foo@1.0.0/node_modules/foo/package.json', 'node-domexception/.history/x']) {
    assert.equal(matchesExtraResourcesFilter(dotPath, ['**/*']), true, dotPath + ' must match **/*')
  }
  assert.equal(matchesExtraResourcesFilter('patches/foo.patch', ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']), false)
  assert.equal(matchesExtraResourcesFilter('.bin/foo.cmd', ['**/*', '!**/*.patch']), true)
  assert.equal(matchesExtraResourcesFilter('patches/foo.patch', ['**/*', '!**/*.patch']), false)
  assert.equal(matchesExtraResourcesFilter('node_modules/foo.js', ['!**/*.patch']), true, 'negative-only filter gets **/* default')
  assert.equal(matchesExtraResourcesFilter('patches/foo.patch', ['!**/*.patch']), false)
  assert.equal(matchesExtraResourcesFilter('dist/vendor/fastlist-0.3.0-x64.exe', ['dist/**/*', '!dist/vendor/fastlist-0.3.0-x86.exe']), true)
  assert.equal(matchesExtraResourcesFilter('dist/vendor/fastlist-0.3.0-x86.exe', ['dist/**/*', '!dist/vendor/fastlist-0.3.0-x86.exe']), false)
})

test('packaged descriptor records signed-tree bytes and ASAR-unpacked files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-packaged-descriptor-'))
  try {
    const resources = join(root, 'resources')
    put(resources, 'vendor/dsh/package.json', '{"name":"fixture"}\n')
    put(resources, 'primary-runtime/runtime.json', '{"payload":"complete"}\n')
    put(resources, 'pnpm/package.json', '{"name":"pnpm","version":"11.28.5"}\n')
    put(resources, 'pnpm/bin/pnpm.cjs', '')
    put(resources, 'pnpm/bin/pnpm.mjs', '')
    put(resources, 'pnpm/dist/pnpm.mjs', '')
    const pe = Buffer.alloc(128)
    pe.write('MZ', 0, 'ascii'); pe.writeUInt32LE(0x40, 0x3c)
    pe[0x40] = 0x50; pe[0x41] = 0x45; pe.writeUInt16LE(0x8664, 0x44)
    mkdirSync(join(resources, 'primary-runtime', 'dependencies', 'python'), { recursive: true })
    writeFileSync(join(resources, 'primary-runtime', 'dependencies', 'python', 'python.exe'), pe)
    put(resources, 'office-skills/office/SKILL.md', '# office\n')
    const unpacked = join(resources, 'app.asar.unpacked')
    put(unpacked, 'lib/native/win32-x64/addon.node', 'MZaddon')
    put(unpacked, 'dist/local-host-launcher.js', 'export {}\n')
    const asarSrc = join(root, 'asar-src')
    put(asarSrc, 'package.json', '{}')
    put(asarSrc, 'electron/main.ts', 'export {}\n')
    put(asarSrc, 'dist/preload.cjs', '// preload\n')
    put(asarSrc, 'dist/control-plane/index.js', '// control-plane\n')
    put(asarSrc, 'dist/web/index.html', '<!doctype html>\n')
    put(asarSrc, 'lib/native/win32-x64/addon.node', 'MZaddon')
    put(asarSrc, 'dist/local-host-launcher.js', 'export {}\n')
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
    const asar = createRequire(import.meta.url)('@electron/asar')
    await asar.createPackageWithOptions(asarSrc, join(resources, 'app.asar'), { unpack: '*' })
    const commit = 'a'.repeat(40)
    const descriptor = writePackagedRuntimeDescriptor({ resourcesDir: resources, env: { DSH_CHAMBER_BUILD_COMMIT: commit, DSH_CHAMBER_BUILD_DIRTY: 'false' } })
    assert.ok(descriptor.trees['vendor/dsh'].some(item => item.path === 'package.json'))
    assert.ok(descriptor.unpacked.some(item => item.path === 'lib/native/win32-x64/addon.node'))
    assert.deepEqual(descriptor.build, { commit, dirty: false })
    assert.deepEqual(buildTraceability({ DSH_CHAMBER_BUILD_COMMIT: 'B'.repeat(40), DSH_CHAMBER_BUILD_DIRTY: '0' }), { commit: 'b'.repeat(40), dirty: false })
    assert.throws(() => buildTraceability({ DSH_CHAMBER_BUILD_COMMIT: 'not-a-sha' }), /40-hex/)
    const { verifyPackagedRuntimeIntegrity } = await import('./runtime-tree-descriptor.mjs')
    assert.deepEqual(verifyPackagedRuntimeIntegrity({ resourcesDir: resources, expectedCommit: commit }).problems, [])
    assert.match(verifyPackagedRuntimeIntegrity({ resourcesDir: resources, expectedCommit: 'b'.repeat(40) }).problems.join('\n'), /does not match expected/)
    assert.deepEqual(verifyPreparedSourceDescriptor(sourceDescriptor, descriptor), [])
    assert.deepEqual(verifyPreparedSourceDescriptor(sourceDescriptor, descriptor, { comparePeBytes: true }), [])
    const synthetic = JSON.parse(JSON.stringify(descriptor))
    synthetic.trees['vendor/dsh'][0].sha256 = '0'.repeat(64)
    assert.match(verifyPreparedSourceDescriptor(sourceDescriptor, synthetic).join('\n'), /prepared source file bytes changed while packaging/)
    synthetic.trees['vendor/dsh'].push({ path: 'extra.txt', bytes: 1, sha256: '0'.repeat(64), executable: false })
    assert.match(verifyPreparedSourceDescriptor(sourceDescriptor, synthetic).join('\n'), /packaged file was not in prepared source/)
    const peSynthetic = JSON.parse(JSON.stringify(descriptor))
    const pythonEntry = peSynthetic.trees['primary-runtime'].find(entry => entry.path.endsWith('python.exe'))
    pythonEntry.sha256 = 'f'.repeat(64)
    assert.match(verifyPreparedSourceDescriptor(sourceDescriptor, peSynthetic, { comparePeBytes: true }).join('\n'), /prepared source PE bytes changed while packaging/)
    assert.doesNotMatch(verifyPreparedSourceDescriptor(sourceDescriptor, peSynthetic).join('\n'), /prepared source PE bytes changed/)
    assert.deepEqual(verifyPackagedAsarMembers({ asarPath: join(resources, 'app.asar'), sourceDescriptor }), [])
    const asarTamper = JSON.parse(JSON.stringify(sourceDescriptor))
    asarTamper.asar['dist/preload.cjs'].sha256 = '0'.repeat(64)
    assert.match(verifyPackagedAsarMembers({ asarPath: join(resources, 'app.asar'), sourceDescriptor: asarTamper }).join('\n'), /packaged app\.asar member bytes changed: dist\/preload\.cjs/)
    const asarMissing = JSON.parse(JSON.stringify(sourceDescriptor))
    delete asarMissing.asar['dist/web/index.html']
    assert.match(verifyPackagedAsarMembers({ asarPath: join(resources, 'app.asar'), sourceDescriptor: asarMissing }).join('\n'), /missing app\.asar member digest: dist\/web\/index\.html/)
    assert.deepEqual(verifyPackagedAsarMembers({ asarPath: join(root, 'missing.asar'), sourceDescriptor }), ['missing packaged app.asar member: package.json', 'missing packaged app.asar member: electron/main.ts', 'missing packaged app.asar member: dist/preload.cjs', 'missing packaged app.asar member: dist/control-plane/index.js', 'missing packaged app.asar member: dist/web/index.html'])
    const merged = JSON.parse(JSON.stringify({ name: 'app', version: '1.0.0', main: 'index.js', build: { x: 1 }, scripts: { x: 1 }, keywords: ['x'], devDependencies: { x: '1' }, dependencies: { dep: '1' }, dist: {} }))
    const normalized = JSON.parse(electronBuilderMainPackageJson(JSON.stringify(merged)))
    assert.deepEqual(Object.keys(normalized).sort(), ['dependencies', 'main', 'name', 'version'])
    assert.equal(electronBuilderMainPackageJson(JSON.stringify(merged), { removePackageScripts: false, removePackageKeywords: false }).includes('scripts'), true)
    writeFileSync(join(unpacked, 'lib/native/win32-x64/addon.node'), 'MZsigned')
    assert.match(verifyPackagedRuntimeIntegrity({ resourcesDir: resources }).problems.join('\n'), /unpacked ASAR entry bytes changed/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('webDistInputFiles: walks the declared closure and excludes tests/docs/node_modules', () => {
  const { root, webDist } = webFixture()
  try {
    put(root, 'packages/renderer/src/ignored.test.ts', 'test only\n')
    put(root, 'packages/renderer/src/README.md', 'docs\n')
    put(root, 'packages/renderer/node_modules/vite/package.json', JSON.stringify({ version: '6.4.3' }))
    put(root, 'packages/renderer/.env.production', 'VITE_FLAG=fixture\n')
    put(root, 'packages/renderer/public/.well-known/test-file', 'public asset\n')
    put(root, 'patches/render-dependency.patch', 'fixture patch\n')
    const entries = webDistInputFiles({ root })
    const paths = entries.map((entry) => entry.path)
    assert.ok(paths.includes('packages/renderer/src/app.tsx'), 'renderer source is a build input')
    assert.ok(paths.includes('packages/renderer/scripts/pipeline.mjs'), 'the renderer build pipeline is a build input')
    assert.ok(paths.includes('packages/renderer/index.html'))
    assert.ok(paths.includes('packages/renderer/vite.config.mjs'))
    assert.ok(paths.includes('packages/desktop/scripts/build-manifest.mjs'), 'the manifest rules themselves are an input')
    assert.ok(paths.includes('harness.commit'), 'the declared vendor pin is an input')
    assert.ok(paths.includes('pnpm-lock.yaml'))
    assert.ok(paths.includes('packages/renderer/.env.production'))
    assert.ok(paths.includes('packages/renderer/public/.well-known/test-file'))
    assert.ok(paths.includes('patches/render-dependency.patch'))
    assert.ok(paths.includes('packages/dsh-chamber-client-core/src/index.ts'), 'workspace client kernel sources are inputs')
    assert.ok(!paths.some((path) => path.includes('node_modules')), 'installed dependencies never hash into the input digest')
    assert.ok(!paths.some((path) => path.endsWith('.test.ts')), 'test sources never hash into the input digest')
    assert.ok(!paths.some((path) => path.endsWith('.md')), 'docs never hash into the input digest')
    assert.deepEqual(paths, [...paths].sort(), 'entries are deterministically sorted')
    // every entry carries the content hash + mtime used by the digest/diagnostics
    for (const entry of entries) {
      assert.match(entry.sha256, /^[0-9a-f]{64}$/)
      assert.equal(typeof entry.mtimeMs, 'number')
    }
    assert.ok(existsSync(webDist))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('renderer environment identity changes with Vite variables and excludes unrelated process state', () => {
  const env = { VITE_FLAG: 'fixture-a' }
  const version = webDistToolVersion({ env })
  assert.notEqual(version, webDistToolVersion({ env: { VITE_FLAG: 'fixture-b' } }))
  assert.equal(version, webDistToolVersion({ env: { ...env, DSH_TEST_JOBS: '2' } }))
  assert.ok(!version.includes(env.VITE_FLAG))
})

test('webDistInputFiles: a declared input root disappearing is a hard error (not "no inputs")', () => {
  const { root } = webFixture()
  try {
    rmSync(join(root, 'packages', 'dsh-chamber-client-ui-git'), { recursive: true, force: true })
    assert.throws(() => webDistInputFiles({ root }), /输入包不存在/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('digestEntries: content-addressed, order independent, set sensitive', () => {
  const a = { path: 'a.ts', sha256: sha256File(put(mkdtempSync(join(tmpdir(), 'dsh-digest-')), 'a.ts', 'a\n')) }
  const b = { path: 'b.ts', sha256: 'b'.repeat(64) }
  assert.equal(digestEntries([a, b]), digestEntries([b, a]), 'input order never changes the digest')
  assert.notEqual(digestEntries([a, b]), digestEntries([a]), 'removing an input changes the digest')
  assert.notEqual(digestEntries([a, b]), digestEntries([{ ...a, sha256: 'c'.repeat(64) }, b]), 'changing one input changes the digest')
})

test('write → verify round trip: ok, outputs exclude the manifest itself, schema is the contract', () => {
  const { root, webDist } = webFixture()
  try {
    const manifest = writeWebDistBuildManifest({ webDistDir: webDist, root })
    assert.equal(manifest.schemaVersion, BUILD_MANIFEST_SCHEMA_VERSION)
    assert.equal(manifest.artifactId, WEB_DIST_ARTIFACT_ID)
    assert.match(String(manifest.inputsHash), /^sha256:[0-9a-f]{64}$/)
    assert.equal(manifest.inputsCount, webDistInputFiles({ root }).length)
    assert.match(String(manifest.toolVersion), /^web-build\/2 /)
    const outputPaths = manifest.outputs.map((entry) => entry.path)
    assert.ok(outputPaths.includes('index.html'))
    assert.ok(outputPaths.includes('assets/main-abc.js'))
    assert.ok(outputPaths.includes('perf-sizes.json'))
    assert.ok(!outputPaths.includes(BUILD_MANIFEST_FILE), 'the manifest never fingerprints itself')
    const stored = JSON.parse(readFileSync(join(webDist, BUILD_MANIFEST_FILE), 'utf8'))
    assert.deepEqual(stored.outputs, manifest.outputs)
    const verdict = verifyBuildManifest(webDist, {
      artifactId: WEB_DIST_ARTIFACT_ID,
      inputs: webDistInputFiles({ root }),
      toolVersion: webDistToolVersion({ root }),
      rebuildCommand: 'pnpm run build:renderer',
    })
    assert.equal(verdict.status, 'ok', verdict.problems.join('; '))
    assert.equal(verdict.problems.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('input content drift after the build is stale and names the drifted input', () => {
  const { root, webDist } = webFixture()
  try {
    writeWebDistBuildManifest({ webDistDir: webDist, root })
    const changed = join(root, 'packages', 'renderer', 'src', 'app.tsx')
    writeFileSync(changed, 'export const app = 2\n')
    touchFuture(changed)
    const verdict = verifyBuildManifest(webDist, {
      artifactId: WEB_DIST_ARTIFACT_ID,
      inputs: webDistInputFiles({ root }),
      toolVersion: webDistToolVersion({ root }),
      rebuildCommand: 'pnpm run build:renderer',
    })
    assert.equal(verdict.status, 'stale')
    assert.ok(verdict.problems.some((problem) => /输入摘要不一致/.test(problem)), verdict.problems.join('; '))
    assert.ok(verdict.problems.some((problem) => problem.includes('packages/renderer/src/app.tsx')), 'the drifted input is named')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('adding a NEW build input after the build is stale (set drift, not just content drift)', () => {
  const { root, webDist } = webFixture()
  try {
    writeWebDistBuildManifest({ webDistDir: webDist, root })
    put(root, 'packages/renderer/src/new-module.ts', 'export const added = 1\n')
    const verdict = verifyBuildManifest(webDist, {
      artifactId: WEB_DIST_ARTIFACT_ID,
      inputs: webDistInputFiles({ root }),
      toolVersion: webDistToolVersion({ root }),
      rebuildCommand: 'pnpm run build:renderer',
    })
    assert.equal(verdict.status, 'stale')
    assert.ok(verdict.problems.some((problem) => /输入摘要不一致/.test(problem)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('output drift is stale: mutated file, extra file and missing file all fail', () => {
  const { root, webDist } = webFixture()
  try {
    writeWebDistBuildManifest({ webDistDir: webDist, root })
    const expected = () => verifyBuildManifest(webDist, {
      artifactId: WEB_DIST_ARTIFACT_ID,
      inputs: webDistInputFiles({ root }),
      toolVersion: webDistToolVersion({ root }),
      rebuildCommand: 'pnpm run build:renderer',
    })
    writeFileSync(join(webDist, 'assets', 'main-abc.js'), 'export const main = 2\n')
    assert.ok(expected().problems.some((problem) => /产物内容与构建时不一致/.test(problem)))
    writeFileSync(join(webDist, 'assets', 'stale-leftover.js'), 'old chunk\n')
    assert.ok(expected().problems.some((problem) => /产物多出文件/.test(problem)))
    rmSync(join(webDist, 'index.html'))
    assert.ok(expected().problems.some((problem) => /产物缺文件/.test(problem)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('missing / corrupt / wrong-schema / wrong-toolchain manifests are all stale', () => {
  const { root, webDist } = webFixture()
  const expected = () => ({
    artifactId: WEB_DIST_ARTIFACT_ID,
    inputs: webDistInputFiles({ root }),
    toolVersion: webDistToolVersion({ root }),
    rebuildCommand: 'pnpm run build:renderer',
  })
  try {
    writeWebDistBuildManifest({ webDistDir: webDist, root })
    rmSync(join(webDist, BUILD_MANIFEST_FILE))
    assert.ok(verifyBuildManifest(webDist, expected()).problems.some((problem) => /缺少 .build-manifest.json/.test(problem)))
    writeFileSync(join(webDist, BUILD_MANIFEST_FILE), '{ not json')
    assert.equal(verifyBuildManifest(webDist, expected()).status, 'stale')
    const manifest = JSON.parse(JSON.stringify(writeWebDistBuildManifest({ webDistDir: webDist, root })))
    writeFileSync(join(webDist, BUILD_MANIFEST_FILE), JSON.stringify({ ...manifest, schemaVersion: 0 }))
    assert.ok(verifyBuildManifest(webDist, expected()).problems.some((problem) => /schemaVersion/.test(problem)))
    writeFileSync(join(webDist, BUILD_MANIFEST_FILE), JSON.stringify({ ...manifest, toolVersion: 'old-toolchain/0' }))
    assert.ok(verifyBuildManifest(webDist, expected()).problems.some((problem) => /构建工具链不一致/.test(problem)))
    writeFileSync(join(webDist, BUILD_MANIFEST_FILE), JSON.stringify({ ...manifest, artifactId: 'other/artifact' }))
    assert.ok(verifyBuildManifest(webDist, expected()).problems.some((problem) => /artifactId/.test(problem)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a missing artifact directory reads as "missing", never as stale (fresh-checkout distinction)', () => {
  const { root, webDist } = webFixture()
  try {
    rmSync(webDist, { recursive: true, force: true })
    const verdict = verifyBuildManifest(webDist, {
      artifactId: WEB_DIST_ARTIFACT_ID,
      inputs: webDistInputFiles({ root }),
      toolVersion: webDistToolVersion({ root }),
      rebuildCommand: 'pnpm run build:renderer',
    })
    assert.equal(verdict.status, 'missing')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('host package manifest: inputs are the copied seed tree; a rebuilt seed dist goes stale', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-build-manifest-host-'))
  try {
    const { sourceDir, outDir } = hostFixture(root)
    put(root, 'packages/desktop/scripts/build-host-graph-package.mjs', '// fixture\n')
    put(root, 'packages/desktop/scripts/build-manifest.mjs', '// fixture\n')
    const inputs = hostPackageInputFiles(sourceDir, { root })
    assert.deepEqual(inputs.map((entry) => entry.path).sort(), [
      'packages/desktop/scripts/build-host-graph-package.mjs',
      'packages/desktop/scripts/build-manifest.mjs',
      'packages/dsh-chamber-seed-fixture/dist/index.js',
      'packages/dsh-chamber-seed-fixture/package.json',
    ])
    const manifest = writeHostPackageBuildManifest({ outDir, sourceDir, root })
    assert.equal(manifest.artifactId, hostPackageArtifactId(outDir))
    assert.equal(manifest.toolVersion, hostPackageToolVersion())
    writeFileSync(join(sourceDir, 'dist', 'index.js'), 'export const host = 2\n')
    const verdict = verifyBuildManifest(outDir, {
      artifactId: hostPackageArtifactId(outDir),
      inputs: hostPackageInputFiles(sourceDir, { root }),
      toolVersion: hostPackageToolVersion(),
      rebuildCommand: 'pnpm --filter @dsh-chamber/desktop run build:host-graph-package',
    })
    assert.equal(verdict.status, 'stale')
    assert.ok(verdict.problems.some((problem) => /输入摘要不一致/.test(problem)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('lockstep: every Vite chamber alias target belongs to a declared dist/web input package', async () => {
  const { default: config } = await import('../../renderer/vite.config.mjs')
  const aliased = new Set(config.resolve.alias.flatMap(({ replacement }) => {
    const [directory, packageName] = relative(REPO_ROOT, replacement).split(sep)
    return directory === 'packages' && packageName !== undefined ? ['packages/' + packageName] : []
  }))
  assert.ok(aliased.size >= 7, 'the Vite config must provide the chamber package aliases')
  for (const packageDir of aliased) {
    assert.ok(WEB_DIST_INPUT_PACKAGE_DIRS.includes(packageDir), packageDir + ' is aliased into dist/web but not declared as a manifest input package')
  }
  for (const packageDir of WEB_DIST_INPUT_PACKAGE_DIRS) {
    assert.ok(existsSync(join(REPO_ROOT, packageDir)), 'declared input package is missing on disk: ' + packageDir)
  }
})

test('the declared host package rows are exactly the directories the build publishes', () => {
  assert.equal(HOST_PACKAGE_BUILD_ROWS.length, 4)
  for (const row of HOST_PACKAGE_BUILD_ROWS) {
    assert.equal(hostPackageArtifactId(row.outDir), 'desktop/dist/' + row.outDir.split(/[\\/]/u).pop())
    assert.ok(existsSync(row.sourceDir), 'host package source dir missing: ' + row.sourceDir)
  }
  // the built artifacts are gitignored; when present they must carry the manifest
  const built = HOST_PACKAGE_BUILD_ROWS.filter((row) => existsSync(row.outDir))
  for (const row of built) {
    const files = readdirSync(row.outDir)
    assert.ok(files.includes(BUILD_MANIFEST_FILE), 'built host package without ' + BUILD_MANIFEST_FILE + ': ' + row.outDir + '（重建：pnpm --filter @dsh-chamber/desktop run build:host-graph-package）')
  }
  if (built.length > 0) {
    const stat = statSync(join(built[0].outDir, BUILD_MANIFEST_FILE))
    assert.ok(stat.isFile())
  }
})
