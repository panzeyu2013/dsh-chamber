/**
 * apply-pin.mjs unit tests — the single pin writer's preflight/transaction contract.
 *
 * Covers: aligned check, pending→write→idempotent, stale runtime lock refusal (no half pin),
 * tag verification (unresolvable tag is a problem unless --commit takes over), duplicate
 * target lines, and the multi-file rollback when a later writeAtomic throws (P2-2).
 * Run: node --test scripts/upstream/pin/apply-pin.test.mjs (wired into test:upgrade-tools).
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { PIN_TARGETS, applyPin, parseArgs, versionFromTag, writeFileAtomic } from './apply-pin.mjs'

const COMMIT = 'a'.repeat(40)
const NEW = '0.0.2'
const OLD = '0.0.1'
const TAG = 'dsh-v' + NEW

function fixtureFiles() {
  return {
    'harness.commit': '# source line\n' + COMMIT + '\n',
    'packages/desktop/vendor/dsh/pnpm-lock.yaml': "'@deepseek-ai/dsh':\n        specifier: " + NEW + "\n        version: " + NEW + "(hash)\n",
    '.github/workflows/release.yml': 'env:\n  DSH_CHAMBER_DSH_VERSION: ' + NEW + '\n',
    'scripts/install-gateway.sh': 'DSH_CHAMBER_DSH_VERSION="${DSH_CHAMBER_DSH_VERSION:-' + NEW + '}"\n',
    'packages/gateway/package.json': '{\n  "name": "gw",\n  "dshAnchorVersion": "' + NEW + '",\n}\n',
    'packages/dsh-client-connection/package.json': '{\n  "name": "connection",\n  "version": "' + NEW + '",\n}\n',
    'packages/dsh-client-web/package.json': '{\n  "name": "web",\n  "version": "' + NEW + '",\n}\n',
    'packages/dsh-api-gateway/package.json': '{\n  "name": "api-gateway",\n  "version": "' + NEW + '",\n}\n',
    'packages/desktop/primary-runtime-lock.json': '{\n  "provenance": {\n    "upstreamCommit": "' + COMMIT + '",\n  }\n}\n',
  }
}

function makeRoot(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'apply-pin-test-'))
  for (const [rel, content] of Object.entries({ ...fixtureFiles(), ...overrides })) {
    if (content === null) continue
    const file = join(root, rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  return root
}

function run(root, { write = false, commit, resolveCommit = () => COMMIT, writeAtomic = writeFileAtomic, readFile } = {}) {
  return applyPin({
    tag: TAG,
    root,
    write,
    resolveCommit,
    writeAtomic,
    ...(readFile === undefined ? {} : { readFile }),
    ...(commit === undefined ? {} : { commit }),
  })
}

const read = (root, rel) => readFileSync(join(root, rel), 'utf8')

test('version parser and CLI contract', () => {
  assert.equal(versionFromTag(TAG), NEW)
  assert.equal(versionFromTag('not-a-tag'), null)
  assert.deepEqual(parseArgs(['--check', TAG]).problems, [])
  assert.equal(parseArgs([TAG]).problems.length, 1, 'a mode is required')
  assert.equal(parseArgs(['--check', '--write', TAG]).problems.length, 1, '--check/--write are exclusive')
})

test('an aligned tree passes --check with no pending derivatives', () => {
  const root = makeRoot()
  try {
    const result = run(root)
    assert.deepEqual(result.problems, [])
    assert.equal(result.ok, true)
    assert.equal(result.pending, 0)
    assert.equal(result.written, 0)
    assert.deepEqual(result.writtenFiles, [])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('--check never writes; --write applies pending targets and is idempotent', () => {
  const root = makeRoot({
    '.github/workflows/release.yml': 'env:\n  DSH_CHAMBER_DSH_VERSION: ' + OLD + '\n',
    'packages/gateway/package.json': '{\n  "name": "gw",\n  "dshAnchorVersion": "' + OLD + '",\n}\n',
  })
  try {
    const before = read(root, '.github/workflows/release.yml')
    const check = run(root)
    assert.equal(check.ok, false)
    assert.equal(check.pending, 2)
    assert.equal(read(root, '.github/workflows/release.yml'), before, '--check is read-only')
    const written = run(root, { write: true })
    assert.equal(written.ok, true)
    assert.equal(written.written, 2)
    assert.deepEqual(written.writtenFiles.sort(), ['.github/workflows/release.yml', 'packages/gateway/package.json'])
    assert.match(read(root, '.github/workflows/release.yml'), new RegExp(NEW))
    assert.equal(readdirSync(join(root, '.github/workflows')).some(name => name.includes('.tmp-')), false)
    const again = run(root, { write: true })
    assert.equal(again.written, 0, 'idempotent')
    assert.equal(again.ok, true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a stale runtime lock refuses BOTH check and write (no half pin)', () => {
  const root = makeRoot({
    'packages/desktop/vendor/dsh/pnpm-lock.yaml': "'@deepseek-ai/dsh':\n        specifier: " + OLD + "\n        version: " + OLD + "(hash)\n",
    '.github/workflows/release.yml': 'env:\n  DSH_CHAMBER_DSH_VERSION: ' + OLD + '\n',
  })
  try {
    const target = join(root, '.github/workflows/release.yml')
    const before = readFileSync(target, 'utf8')
    const check = run(root)
    assert.equal(check.ok, false)
    assert.ok(check.problems.some(problem => problem.includes('bundle:dsh -- --refresh-lockfile')))
    const written = run(root, { write: true })
    assert.equal(written.ok, false)
    assert.equal(written.written, 0)
    assert.equal(readFileSync(target, 'utf8'), before, 'a refused preflight writes nothing')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a specifier-aligned but stale runtime-lock version line refuses both modes', () => {
  const root = makeRoot({
    'packages/desktop/vendor/dsh/pnpm-lock.yaml': "'@deepseek-ai/dsh':\n        specifier: " + NEW + "\n        version: " + OLD + "(hash)\n",
    '.github/workflows/release.yml': 'env:\n  DSH_CHAMBER_DSH_VERSION: ' + OLD + '\n',
  })
  try {
    const target = join(root, '.github/workflows/release.yml')
    const before = readFileSync(target, 'utf8')
    const check = run(root)
    assert.equal(check.ok, false)
    assert.ok(check.problems.some((problem) => problem.includes('version') && problem.includes('version 行仍旧')))
    const written = run(root, { write: true })
    assert.equal(written.ok, false)
    assert.equal(written.written, 0)
    assert.equal(readFileSync(target, 'utf8'), before, 'a refused preflight writes nothing')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('--write takes the shared vendor lock before reading any pin input', () => {
  const root = makeRoot({
    '.github/workflows/release.yml': 'env:\n  DSH_CHAMBER_DSH_VERSION: ' + OLD + '\n',
  })
  try {
    mkdirSync(join(root, 'vendor', '.vendor-update.lock'), { recursive: true })
    let reads = 0
    const result = run(root, {
      write: true,
      readFile: (rel) => { reads += 1; return readFileSync(join(root, rel), 'utf8') },
    })
    assert.equal(result.ok, false)
    assert.ok(result.problems.some((problem) => problem.includes('pin 事务进行中')))
    assert.equal(reads, 0, 'a held lock is refused before the preflight reads any pin input')
    assert.ok(existsSync(join(root, 'vendor', '.vendor-update.lock')), 'a lock this run did not take is never removed')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a failing later writeAtomic rolls back every file already written and reports the touched list (P2-2)', () => {
  const root = makeRoot({
    '.github/workflows/release.yml': 'env:\n  DSH_CHAMBER_DSH_VERSION: ' + OLD + '\n',
    'scripts/install-gateway.sh': 'DSH_CHAMBER_DSH_VERSION="${DSH_CHAMBER_DSH_VERSION:-' + OLD + '}"\n',
  })
  try {
    // PIN_TARGETS order: release.yml is written first, install-gateway.sh is the failing second write.
    const first = join(root, '.github/workflows/release.yml')
    const second = join(root, 'scripts/install-gateway.sh')
    const firstBefore = readFileSync(first, 'utf8')
    const secondBefore = readFileSync(second, 'utf8')
    let calls = 0
    const failingAtomic = (file, content) => {
      calls += 1
      if (calls === 2) throw new Error('disk full')
      writeFileAtomic(file, content)
    }
    const result = run(root, { write: true, writeAtomic: failingAtomic })
    assert.equal(result.ok, false)
    assert.equal(result.rolledBack, true)
    assert.equal(result.written, 0, 'a complete rollback leaves no net write')
    assert.deepEqual(result.writtenFiles, ['.github/workflows/release.yml'],
      'the report lists the file written before the failure')
    assert.ok(result.problems.some(problem => problem.includes('写入失败') && problem.includes('回滚')))
    assert.equal(readFileSync(first, 'utf8'), firstBefore, 'the first file was restored from its snapshot')
    assert.equal(readFileSync(second, 'utf8'), secondBefore, 'the failing file was never committed')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('an unresolvable tag is a problem unless --commit explicitly takes over (P2-3)', () => {
  const root = makeRoot()
  try {
    const noCommit = run(root, { resolveCommit: () => null })
    assert.equal(noCommit.ok, false)
    assert.ok(noCommit.problems.some(problem => problem.includes('无法解析到提交')),
      'a tag-less checkout must never print a silent green --check')
    const explicit = run(root, { commit: COMMIT, resolveCommit: () => null })
    assert.equal(explicit.ok, true)
    assert.equal(explicit.warnings.length, 1)
    assert.match(explicit.warnings[0], /tag .* 未验证/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('requireTag upgrades an unresolvable-tag warning into a problem', () => {
  const root = makeRoot()
  try {
    const relaxed = run(root, { commit: COMMIT, resolveCommit: () => null })
    assert.equal(relaxed.ok, true)
    assert.equal(relaxed.warnings.length, 1)
    const required = applyPin({
      tag: TAG, root, commit: COMMIT, resolveCommit: () => null, requireTag: true, write: false,
    })
    assert.equal(required.ok, false)
    assert.ok(required.problems.some((problem) => problem.includes('--require-tag') && problem.includes('无法在本地解析')))
    assert.equal(required.warnings.length, 0, 'the warning is upgraded, not duplicated')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a held vendor lock refuses --write and touches no file', () => {
  const root = makeRoot({
    '.github/workflows/release.yml': 'env:\n  DSH_CHAMBER_DSH_VERSION: ' + OLD + '\n',
  })
  try {
    const target = join(root, '.github/workflows/release.yml')
    const before = readFileSync(target, 'utf8')
    mkdirSync(join(root, 'vendor', '.vendor-update.lock'), { recursive: true })
    const result = run(root, { write: true })
    assert.equal(result.ok, false)
    assert.ok(result.problems.some((problem) => problem.includes('pin 事务进行中')))
    assert.equal(result.written, 0)
    assert.equal(readFileSync(target, 'utf8'), before, 'a refused write collapses before touching any target')
    assert.ok(existsSync(join(root, 'vendor', '.vendor-update.lock')), 'a lock this run did not take is never removed')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('--write takes and releases the shared vendor lock', () => {
  const root = makeRoot({
    '.github/workflows/release.yml': 'env:\n  DSH_CHAMBER_DSH_VERSION: ' + OLD + '\n',
  })
  try {
    const result = run(root, { write: true })
    assert.equal(result.ok, true)
    assert.equal(result.written, 1)
    assert.equal(existsSync(join(root, 'vendor', '.vendor-update.lock')), false, 'the transaction always releases the lock')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a duplicate target line is refused without writing', () => {
  const root = makeRoot({
    '.github/workflows/release.yml': 'env:\n  DSH_CHAMBER_DSH_VERSION: ' + NEW + '\n  DSH_CHAMBER_DSH_VERSION: ' + NEW + '\n',
  })
  try {
    const result = run(root, { write: true })
    assert.equal(result.ok, false)
    assert.ok(result.problems.some(problem => problem.includes('不唯一')))
    assert.equal(result.written, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('PIN_TARGETS keeps only the written derivatives (fallback/FORK_VERSION copies retired)', () => {
  assert.equal(PIN_TARGETS.length, 7)
  assert.deepEqual(PIN_TARGETS.map((target) => target.id), [
    'release-workflow-env',
    'install-gateway-default',
    'gateway-anchor-version',
    'fork-dsh-client-connection',
    'fork-dsh-client-web',
    'fork-dsh-api-gateway',
    'primary-runtime-provenance',
  ])
  assert.deepEqual(PIN_TARGETS.map((target) => target.kind).sort(), ['commit', 'version', 'version', 'version', 'version', 'version', 'version'])
  assert.equal(new Set(PIN_TARGETS.map((target) => target.file)).size, PIN_TARGETS.length, 'one derivative line per file')
  for (const retired of ['packages/desktop/scripts/bundle-dsh.mjs', 'scripts/release/preflight/release-preflight.mjs']) {
    assert.ok(!PIN_TARGETS.some((target) => target.file === retired), retired + ' must stay a derived value, not a copied literal')
  }
})

test('--write travels the provenance commit target (the source line is part of the transaction)', () => {
  const staleCommit = 'b'.repeat(40)
  const root = makeRoot({
    'packages/desktop/primary-runtime-lock.json': '{\n  "provenance": {\n    "upstreamCommit": "' + staleCommit + '",\n  }\n}\n',
  })
  try {
    const check = run(root)
    assert.equal(check.ok, false)
    assert.equal(check.pending, 1)
    const written = run(root, { write: true })
    assert.equal(written.ok, true)
    assert.deepEqual(written.writtenFiles, ['packages/desktop/primary-runtime-lock.json'])
    assert.match(read(root, 'packages/desktop/primary-runtime-lock.json'), new RegExp(COMMIT))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
