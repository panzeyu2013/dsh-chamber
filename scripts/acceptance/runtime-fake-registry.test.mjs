import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { PNPM_ENTRY, REPOSITORY_ROOT } from './runtime-fake-registry.mjs'

test('runtime acceptance harness resolves the repository root and runtime from scripts/acceptance', () => {
  assert.ok(existsSync(path.join(REPOSITORY_ROOT, 'pnpm-workspace.yaml')), 'repository root must contain pnpm-workspace.yaml')
  assert.ok(existsSync(path.join(REPOSITORY_ROOT, 'packages', 'desktop', 'package.json')))
  assert.ok(PNPM_ENTRY.startsWith(REPOSITORY_ROOT + path.sep), 'embedded pnpm entry must stay under the repository root')

  // A bare checkout has no node_modules; with deps installed the workspace link
  // must resolve to the repo's dsh-runtime dist (never the repository parent).
  try {
    const resolved = createRequire(path.join(REPOSITORY_ROOT, 'packages', 'desktop', 'package.json'))
      .resolve('@dsh-chamber/dsh-runtime')
    assert.ok(resolved.startsWith(REPOSITORY_ROOT + path.sep), 'runtime must resolve inside the repository')
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND') throw error
  }
})
