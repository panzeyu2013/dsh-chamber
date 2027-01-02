/**
 * ensure-artifacts.test.mjs — build-time artifact bootstrap + content freshness
 * (P2-18). The pre-existing coverage only checked presence; these controls pin
 * the content verdict: a present-but-stale group is reported, rebuilt, and never
 * silently reused; verification restores the original bytes verbatim.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  ensureArtifacts,
  formatStaleArtifacts,
  missingArtifacts,
  staleArtifacts,
} from './ensure-artifacts.mjs'

const GROUP = {
  name: 'fixture',
  idPrefix: 'fixture',
  packageDir: 'packages/fixture',
  script: 'packages/fixture/scripts/build.mjs',
  build: 'pnpm run build:fixture',
  outputs: ['dist/index.js'],
  reason: 'fixture group for ensure-artifacts tests',
}

const outputPath = root => join(root, GROUP.packageDir, 'dist', 'index.js')
const scriptPath = root => join(root, GROUP.script)

/** A fixture root whose build script writes FRESH_BYTES (outside the fixture tree). */
function fixture(t, scriptBody = "mkdirSync('packages/fixture/dist', { recursive: true }); writeFileSync('packages/fixture/dist/index.js', 'fresh\\n')") {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ensure-content-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const script = scriptPath(root)
  mkdirSync(dirname(script), { recursive: true })
  writeFileSync(script, "import { mkdirSync, writeFileSync } from 'node:fs'\n" + scriptBody + '\n')
  return root
}

function writeArtifact(root, bytes) {
  const file = outputPath(root)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  return file
}

test('a fresh artifact passes the content check; a stale one is reported with the rebuild command', t => {
  const root = fixture(t)
  const logs = []
  const group = GROUP
  const missing = missingArtifacts(root, [group])
  assert.equal(missing.length, 1, 'no artifact yet')
  assert.equal(ensureArtifacts({ repoRoot: root, build: false, groups: [group], verifyContent: true, log: l => logs.push(l) }).ok, false)

  writeArtifact(root, 'fresh\n')
  const fresh = ensureArtifacts({ repoRoot: root, build: false, groups: [group], verifyContent: true, log: () => {} })
  assert.deepEqual(fresh, { ok: true, missing: [], stale: [], built: false })

  writeArtifact(root, 'stale\n')
  const stale = ensureArtifacts({ repoRoot: root, build: false, groups: [group], verifyContent: true, log: l => logs.push(l) })
  assert.equal(stale.ok, false)
  assert.equal(stale.stale.length, 1)
  assert.equal(stale.stale[0].group, 'fixture')
  assert.match(stale.stale[0].detail, /重建后字节不同/)
  assert.equal(readFileSync(outputPath(root), 'utf8'), 'stale\n', 'verification restores the original bytes verbatim')
  const report = formatStaleArtifacts(stale.stale).join('\n')
  assert.match(report, /陈旧或无法复验/)
  assert.match(report, /pnpm run build:artifacts/)
  assert.ok(logs.some(line => /陈旧或无法复验/.test(line)), 'the loud report must be logged')
})

test('ensure rebuilds a stale present group (not only missing ones) and re-verifies', t => {
  const root = fixture(t)
  const group = GROUP
  writeArtifact(root, 'stale\n')
  const verdict = ensureArtifacts({ repoRoot: root, build: true, groups: [group], verifyContent: true, log: () => {} })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.built, true)
  assert.equal(readFileSync(outputPath(root), 'utf8'), 'fresh\n', 'the stale group was rebuilt')
  assert.equal(staleArtifacts({ repoRoot: root, groups: [group] }).length, 0)
})

test('missing groups still build; a builder that cannot run is unverifiable and fails closed', t => {
  const root = fixture(t)
  const group = GROUP
  const built = ensureArtifacts({ repoRoot: root, build: true, groups: [group], verifyContent: true, log: () => {} })
  assert.equal(built.ok, true)
  assert.equal(readFileSync(outputPath(root), 'utf8'), 'fresh\n')

  // A builder that fails while the artifact is present: content cannot be proven.
  const brokenRoot = fixture(t, 'process.exit(2)')
  writeArtifact(brokenRoot, 'fresh\n')
  const broken = staleArtifacts({ repoRoot: brokenRoot, groups: [group] })
  assert.equal(broken.length, 1)
  assert.equal(broken[0].status, 'unverifiable')
  assert.match(broken[0].detail, /构建脚本失败/)
  const check = ensureArtifacts({ repoRoot: brokenRoot, build: false, groups: [group], verifyContent: true, log: () => {} })
  assert.equal(check.ok, false)
  assert.equal(existsSync(outputPath(brokenRoot)), true, 'check never deletes the artifact')
  assert.equal(readFileSync(outputPath(brokenRoot), 'utf8'), 'fresh\n')
})

test('verifyContent=false keeps the legacy presence-only contract', t => {
  const root = fixture(t)
  const group = GROUP
  writeArtifact(root, 'stale\n')
  const verdict = ensureArtifacts({ repoRoot: root, build: false, groups: [group], log: () => {} })
  assert.equal(verdict.ok, true, 'presence-only callers are unaffected (run-checks static relies on the C8 gate)')
  assert.deepEqual(verdict.stale, [])
})

test('a group whose outputs are entirely absent is missing, not stale', t => {
  const root = fixture(t)
  assert.deepEqual(staleArtifacts({ repoRoot: root, groups: [GROUP] }), [])
})