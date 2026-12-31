/**
 * The shared SDK-copy typecheck engine (scripts/dev/typecheck/typecheck-sdk-copy.mjs).
 *
 * The two gate scripts it replaced had no tests: their diagnostic parsing and
 * the owned/vendor/unexpected split is exactly where a silently-wrong filter
 * would hide (filtering one path too many turns a real failure green).
 *
 * Run directly: node scripts/dev/typecheck/typecheck-sdk-copy.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defuseDiagnosticLine, evaluateProject, inside, parseTypecheckOutput, programs } from './typecheck-sdk-copy.mjs'

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const OWNED = join(ROOT, 'packages', 'dsh-client-connection')
const VENDOR = join(ROOT, 'vendor', 'harness-checkout', 'packages', 'dsh-session', 'src', 'index.ts')

test('filtered typechecks keep the root, web and separate SDK programs and their diagnostic policies', () => {
  assert.deepEqual(programs.root, [{
    config: join(ROOT, 'tsconfig.json'), ownedRoot: join(ROOT, 'packages'), label: 'typecheck', showFiltered: true,
  }])
  for (const [target, name, configs] of [
    ['client-web', 'dsh-client-web', ['tsconfig.json']],
    ['connection', 'dsh-client-connection', ['tsconfig.check-client.json', 'tsconfig.check-host.json']],
    ['api-gateway', 'dsh-api-gateway', ['tsconfig.check-client.json']],
  ]) {
    const root = join(ROOT, 'packages', name)
    assert.deepEqual(programs[target].map(item => item.config), configs.map(file => join(root, file)))
    for (const item of programs[target]) {
      assert.equal(item.ownedRoot, root)
      assert.equal(item.requireResolvedImports, true)
    }
  }
})

test('inside(): a path is inside its own root, never inside a sibling with the same prefix', () => {
  assert.equal(inside(join(OWNED, 'src', 'a.ts'), OWNED), true)
  assert.equal(inside(OWNED, OWNED), true)
  assert.equal(inside(join(ROOT, 'packages', 'dsh-client-connection-extra', 'a.ts'), OWNED), false)
  assert.equal(inside(join(ROOT, 'packages', 'dsh-api-gateway', 'a.ts'), OWNED), false)
  assert.equal(inside('/somewhere/else.ts', OWNED), false)
})

test('parseTypecheckOutput(): diagnostics keep their continuation lines, other output is infrastructure', () => {
  const output = [
    'packages/dsh-client-connection/src/a.ts(3,7): error TS2322: Type is wrong.',
    '  Type \'string\' is not assignable to type \'number\'.',
    'vendor/harness-checkout/packages/dsh-session/src/index.ts(9,1): error TS2304: Cannot find name.',
    '',
    'error TS5058: The specified path does not exist.',
    'Some unrelated compiler line',
  ].join('\n')
  const { diagnostics, infrastructure } = parseTypecheckOutput(output)
  assert.equal(diagnostics.length, 3)
  assert.equal(diagnostics[0].path, join(OWNED, 'src', 'a.ts'))
  assert.equal(diagnostics[0].lines.length, 2)
  assert.equal(diagnostics[1].path, VENDOR)
  assert.equal(diagnostics[2].path, undefined)
  assert.deepEqual(infrastructure, ['Some unrelated compiler line'])
})

test('evaluateProject(): vendor diagnostics are filtered, everything owned is fatal', () => {
  const vendorOnly = evaluateProject({ status: 1, stdout: 'vendor/harness-checkout/x.ts(1,1): error TS1: v\n', stderr: '' }, OWNED)
  assert.equal(vendorOnly.crashed, false)
  assert.equal(vendorOnly.ok, true)
  assert.equal(vendorOnly.vendor.length, 1)
  assert.equal(vendorOnly.owned.length, 0)

  const owned = evaluateProject({ status: 1, stdout: '', stderr: 'packages/dsh-client-connection/src/a.ts(1,1): error TS1: o\n' }, OWNED)
  assert.equal(owned.ok, false)
  assert.equal(owned.owned.length, 1)
})

test('evaluateProject(): a non-crashed verdict carries diagnostics (red-path readers never TypeError)', () => {
  // runTypecheckProgram prints outcome.diagnostics on the non-zero/no-diagnostic
  // path; the non-crashed shape once omitted it, so a red gate crashed instead
  // of printing the compiler output.
  const vendorOnly = evaluateProject({ status: 1, stdout: 'vendor/harness-checkout/x.ts(1,1): error TS1: v\n', stderr: '' }, OWNED)
  assert.equal(vendorOnly.diagnostics.length, 1)
  const owned = evaluateProject({ status: 1, stdout: 'packages/dsh-client-connection/src/a.ts(1,1): error TS1: o\n', stderr: '' }, OWNED)
  assert.equal(owned.diagnostics.length, 1)
})

test('evaluateProject(): an unrelated path, a global diagnostic and infrastructure lines all fail the gate', () => {
  const unrelated = evaluateProject({ status: 1, stdout: 'packages/dsh-api-gateway/src/a.ts(1,1): error TS1: x\n', stderr: '' }, OWNED)
  assert.equal(unrelated.ok, false)
  assert.equal(unrelated.unexpected.length, 1)

  const global = evaluateProject({ status: 1, stdout: 'error TS5058: The specified path does not exist.\n', stderr: '' }, OWNED)
  assert.equal(global.ok, false)
  assert.equal(global.unexpected.length, 1)

  const infrastructure = evaluateProject({ status: 0, stdout: 'not a diagnostic\n', stderr: '' }, OWNED)
  assert.equal(infrastructure.ok, false)
  assert.deepEqual(infrastructure.infrastructure, ['not a diagnostic'])
})

test('defuseDiagnosticLine(): filtered vendor diagnostics stop looking like CI errors', () => {
  // The runner annotates `<path>(l,c): error TS####: …` verbatim; a tolerated vendor
  // diagnostic must stay readable without turning the annotation panel red.
  const raw = "vendor/harness-packages/@deepseek-ai/dsh-client-modules/src/client/manifest.ts(33,40): error TS2307: Cannot find module '@deepseek-ai/dsh-package-manifest'."
  const defused = defuseDiagnosticLine(raw)
  assert.ok(!/\(\d+,\d+\): (error|warning) TS\d+:/u.test(defused), 'the annotatable prefix must be gone: ' + defused)
  assert.match(defused, /Cannot find module '@deepseek-ai\/dsh-package-manifest'/u, 'the content stays visible')
  assert.match(defused, /manifest\.ts · \(33,40\) error TS2307 —/u)
  // Continuation lines (no prefix) pass through untouched.
  assert.equal(defuseDiagnosticLine('  33   export type X = 1'), '  33   export type X = 1')
})

test('evaluateProject(): a non-zero exit with no parsed diagnostic and a spawn crash both fail', () => {
  const silent = evaluateProject({ status: 2, stdout: '', stderr: '' }, OWNED)
  assert.equal(silent.ok, false)

  const crashed = evaluateProject({ status: null, error: new Error('ENOENT tsc'), signal: null, stdout: '', stderr: '' }, OWNED)
  assert.equal(crashed.crashed, true)
  assert.equal(crashed.ok, false)
  assert.match(crashed.reason.message, /ENOENT tsc/u)  // reason is the Error itself
})

test('SDK checks reject missing imports and module augmentations inside the vendor graph', () => {
  const result = {
    status: 1,
    stdout: [
      VENDOR + '(1,1): error TS2307: Cannot find module.',
      VENDOR + '(2,1): error TS2664: Invalid module name in augmentation.',
      VENDOR + '(3,1): error TS1294: Syntax outside the local subset.',
    ].join('\n'),
  }
  const checked = evaluateProject(result, OWNED, { requireResolvedImports: true })
  assert.equal(checked.ok, false)
  assert.equal(checked.unexpected.length, 2)
  assert.equal(checked.vendor.length, 1)
  assert.equal(evaluateProject(result, OWNED).ok, true)
})
