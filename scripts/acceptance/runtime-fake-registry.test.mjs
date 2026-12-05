import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PNPM_ENTRY, REPOSITORY_ROOT, runtimeModuleUrl } from './runtime-fake-registry.mjs'

test('runtime acceptance harness resolves the repository root and runtime from scripts/acceptance', () => {
  assert.ok(existsSync(path.join(REPOSITORY_ROOT, 'pnpm-workspace.yaml')), 'repository root must contain pnpm-workspace.yaml')
  assert.ok(existsSync(path.join(REPOSITORY_ROOT, 'packages', 'desktop', 'package.json')))
  assert.ok(PNPM_ENTRY.startsWith(REPOSITORY_ROOT + path.sep), 'embedded pnpm entry must stay under the repository root')
})

test('runtime module resolution goes through the desktop workspace link and stays in the repository', () => {
  const fake = runtimeModuleUrl('/repo', {
    resolve: () => '/repo/packages/dsh-runtime/dist/index.js',
  })
  assert.equal(fake, pathToFileURL('/repo/packages/dsh-runtime/dist/index.js').href)
  assert.throws(
    () => runtimeModuleUrl('/repo', { resolve: () => '/outside/dsh-runtime/index.js' }),
    /resolved outside the repository/u,
  )

  // A bare checkout has no node_modules; with deps installed the workspace link
  // must resolve to the repo's dsh-runtime dist (never the repository parent).
  try {
    const resolved = runtimeModuleUrl(REPOSITORY_ROOT)
    assert.ok(resolved.startsWith(pathToFileURL(REPOSITORY_ROOT).href + '/'),
      'runtime must resolve inside the repository')
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND') throw error
  }
})

test('the CLI entry guard and --check cannot silently no-op through a symlink', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-runtime-entry-'))
  try {
    const link = path.join(dir, 'harness.mjs')
    try {
      symlinkSync(fileURLToPath(new URL('./runtime-fake-registry.mjs', import.meta.url)), link)
    } catch {
      t.skip('symlinks unavailable on this platform')
      return
    }

    let installed = true
    try {
      runtimeModuleUrl(REPOSITORY_ROOT)
    } catch (error) {
      if (error?.code !== 'MODULE_NOT_FOUND') throw error
      installed = false
    }

    const result = spawnSync(process.execPath, [link, '--check'], {
      cwd: REPOSITORY_ROOT,
      encoding: 'utf8',
    })
    const output = (result.stdout ?? '') + (result.stderr ?? '')
    assert.ok(output.trim().length > 0, 'entry guard must not silently no-op with 0-byte output')
    if (installed) {
      assert.equal(result.status, 0, output)
      assert.match(result.stdout, /\[runtime-fake-registry\] check OK/u)
    } else {
      assert.equal(result.status, 1, output)
      assert.match(result.stderr, /\[runtime-fake-registry\] FAIL/u)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
