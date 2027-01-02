import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { ARTIFACT_GROUPS } from '../../../scripts/lib/build-artifacts.mjs'
import { devRuntimeWarning, prepareDevArtifacts } from './electron-dev.mjs'
import { RENDERER_DIST_RELATIVE } from './electron-shared.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'chamber-electron-dev-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (file, data = '') => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data)
  }
  return { root, appDir: join(root, 'packages', 'desktop'), put }
}

test('dev bootstraps runtime and seed artifacts before building the missing renderer and preload', t => {
  const { root, appDir, put } = fixture(t)
  const outputs = ARTIFACT_GROUPS.flatMap(group => group.outputs.map(output => join(root, group.packageDir, output)))
  for (const { packageDir, script, outputs: files } of ARTIFACT_GROUPS) {
    put(
      join(root, script),
      [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "import { dirname, join } from 'node:path';",
        ...files.map(
          file => `{
        const output = join(process.cwd(), ${JSON.stringify(packageDir)}, ${JSON.stringify(file)});
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(output, '');
      }`,
        ),
      ].join('\n'),
    )
  }

  // Freshness is injected: the production inspector re-runs the typert generator
  // (needs the full workspace tree). The markers model "fresh"; keeping the files
  // without the marker models the stale-present case P1-2 is about.
  const rendererMarker = join(appDir, '.dev-renderer-fresh')
  const preloadMarker = join(appDir, '.dev-preload-fresh')
  const freshness = (marker, presence) => () =>
    existsSync(marker)
      ? { status: 'fresh', detail: 'fixture fresh' }
      : { status: existsSync(presence) ? 'stale' : 'missing', detail: 'fixture not verified' }
  const options = {
    root,
    inspectRenderer: freshness(rendererMarker, join(appDir, ...RENDERER_DIST_RELATIVE)),
    inspectPreloadArtifact: freshness(preloadMarker, join(appDir, 'dist', 'preload.cjs')),
    runBuild: t.mock.fn((_command, args, { cwd }) => {
      assert.ok(outputs.every(existsSync), 'all runtime and seed outputs exist before renderer/preload builds')
      if (args.includes('build:renderer')) {
        assert.equal(cwd, root)
        put(join(appDir, ...RENDERER_DIST_RELATIVE))
        put(rendererMarker)
      } else {
        assert.deepEqual(args, ['scripts/build-preload.mjs'])
        assert.equal(cwd, appDir)
        put(join(appDir, 'dist', 'preload.cjs'))
        put(preloadMarker)
      }
      return { status: 0 }
    }),
  }
  assert.ok(outputs.every(output => !existsSync(output)))
  prepareDevArtifacts(options)
  assert.deepEqual(
    options.runBuild.mock.calls.map(({ arguments: [, args] }) => args.at(-1)),
    ['build:renderer', 'scripts/build-preload.mjs'],
  )
  prepareDevArtifacts(options)
  assert.equal(options.runBuild.mock.callCount(), 2, 'a warm launch reuses verified outputs')
  // Stale-present (P1-2): both artifacts still exist, but the freshness check
  // fails -> the dev launcher must rebuild instead of reusing on existence.
  rmSync(rendererMarker)
  rmSync(preloadMarker)
  prepareDevArtifacts(options)
  assert.deepEqual(
    options.runBuild.mock.calls.slice(2).map(({ arguments: [, args] }) => args.at(-1)),
    ['build:renderer', 'scripts/build-preload.mjs'],
    'a stale-present renderer/preload must rebuild (existence alone is not freshness)',
  )
  prepareDevArtifacts({ ...options, forceBuild: true })
  assert.deepEqual(
    options.runBuild.mock.calls.slice(4).map(({ arguments: [, args] }) => args.at(-1)),
    ['build:renderer', 'scripts/build-preload.mjs'],
    '--build keeps forcing both builds',
  )
})

test('dev runtime diagnostic follows explicit, source and bundled workspace selection', async t => {
  const { root, appDir, put } = fixture(t)
  const dataDir = join(appDir, '.dev-user-data')
  const saved = process.env.DSH_CHAMBER_DSH_PATH
  t.after(() => {
    if (saved === undefined) delete process.env.DSH_CHAMBER_DSH_PATH
    else process.env.DSH_CHAMBER_DSH_PATH = saved
  })
  delete process.env.DSH_CHAMBER_DSH_PATH

  const bundled = join(appDir, 'vendor', 'dsh')
  put(join(bundled, 'package.json'), '{}')
  assert.match(await devRuntimeWarning(appDir, dataDir), /pnpm run build:desktop/)
  const installedEntry = join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  put(join(bundled, installedEntry))
  assert.equal(await devRuntimeWarning(appDir, dataDir), null)

  const ref = join(root, 'ref-dsh')
  put(join(ref, 'apps', 'cli', 'src', 'bin.ts'))
  assert.match(await devRuntimeWarning(appDir, dataDir), /ref-dsh.*pnpm run build:desktop/)
  put(join(ref, 'node_modules', 'tsx', 'package.json'), '{"exports":{"./esm":"./index.js"}}')
  put(join(ref, 'node_modules', 'tsx', 'index.js'))
  assert.equal(await devRuntimeWarning(appDir, dataDir), null)

  process.env.DSH_CHAMBER_DSH_PATH = join(appDir, 'custom')
  assert.match(await devRuntimeWarning(appDir, dataDir), /DSH_CHAMBER_DSH_PATH.*pnpm run build:desktop/)
  put(join(appDir, 'custom', installedEntry))
  assert.equal(await devRuntimeWarning(appDir, dataDir), null)
})
