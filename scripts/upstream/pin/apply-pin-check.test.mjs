/**
 * apply-pin-check.mjs unit tests - the derived pin input, the read-only run forwarding and
 * the --require-tag / CLI contract.
 *
 * Run: node --test scripts/upstream/pin/apply-pin-check.test.mjs (wired into test:upgrade-tools
 * via scripts/gates/runners/run-script-tests.mjs).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HARNESS_COMMIT, RUNTIME_LOCK } from './apply-pin.mjs'
import { USAGE, deriveCheckInput, parseArgs, runPinCheck } from './apply-pin-check.mjs'

const COMMIT = 'a'.repeat(40)
const VERSION = '0.0.2'
const LOCK = "'@deepseek-ai/dsh':\n        specifier: " + VERSION + "\n        version: " + VERSION + "(hash)\n"

/** A reader over the two read-only pin inputs (plus a throw for unknown paths). */
function fixtureReader({ lock = LOCK, harness = '# pinned\n' + COMMIT + '\n' } = {}) {
  return (rel) => {
    if (rel === RUNTIME_LOCK) return lock
    if (rel === HARNESS_COMMIT) return harness
    throw new Error('unexpected read ' + rel)
  }
}

test('deriveCheckInput derives tag and commit from the committed pin pair', () => {
  const derived = deriveCheckInput({ readFile: fixtureReader() })
  assert.equal(derived.tag, 'dsh-v' + VERSION)
  assert.equal(derived.commit, COMMIT)
  assert.equal(derived.problem, null)
  assert.match(derived.source, new RegExp(RUNTIME_LOCK + ' → ' + VERSION))
})

test('deriveCheckInput reports an unparsable runtime lock instead of guessing', () => {
  const derived = deriveCheckInput({ readFile: fixtureReader({ lock: 'no entry here\n' }) })
  assert.equal(derived.tag, null)
  assert.match(derived.problem, /读不出 @deepseek-ai\/dsh/u)
})

test('deriveCheckInput reports a missing source commit', () => {
  const derived = deriveCheckInput({ readFile: fixtureReader({ harness: '# pinned\nnot-a-commit\n' }) })
  assert.equal(derived.tag, 'dsh-v' + VERSION)
  assert.equal(derived.commit, null)
  assert.match(derived.problem, new RegExp(HARNESS_COMMIT + ' 未找到 40-hex'))
})

test('runPinCheck forwards the derived pin input to apply-pin as a read-only run', () => {
  const calls = []
  const readFile = fixtureReader()
  const result = runPinCheck({
    readFile,
    applyPinImpl: (input) => {
      calls.push(input)
      return { ok: true, problems: [], warnings: [], entries: [], pending: 0, written: 0, writtenLock: false }
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].tag, 'dsh-v' + VERSION)
  assert.equal(calls[0].commit, COMMIT)
  assert.equal(calls[0].write, false)
  assert.equal(calls[0].requireTag, false)
  assert.equal(calls[0].readFile, readFile)
  assert.equal(result.derivedTag, 'dsh-v' + VERSION)
  assert.equal(result.derivedCommit, COMMIT)
})

test('runPinCheck forwards --require-tag and explicit overrides', () => {
  const calls = []
  const tag = 'dsh-v9.9.9'
  const commit = 'b'.repeat(40)
  runPinCheck({
    tag,
    commit,
    requireTag: true,
    readFile: fixtureReader(),
    applyPinImpl: (input) => { calls.push(input); return { ok: true, problems: [] } },
  })
  assert.equal(calls[0].tag, tag)
  assert.equal(calls[0].commit, commit)
  assert.equal(calls[0].requireTag, true)
})

test('a derivation failure never reaches apply-pin', () => {
  let applied = 0
  const result = runPinCheck({
    readFile: fixtureReader({ lock: 'no entry here\n' }),
    applyPinImpl: () => { applied += 1; return { ok: true, problems: [] } },
  })
  assert.equal(applied, 0)
  assert.equal(result.ok, false)
  assert.match(result.problems[0], /无法派生 pin 输入/u)
})

test('parseArgs reads the tag, --commit value, --require-tag and aggregates usage problems', () => {
  const parsed = parseArgs(['dsh-v0.0.2', '--commit', COMMIT, '--require-tag'])
  assert.equal(parsed.tag, 'dsh-v0.0.2')
  assert.equal(parsed.commit, COMMIT)
  assert.equal(parsed.requireTag, true)
  assert.equal(parsed.help, false)
  assert.deepEqual(parsed.problems, [])
  assert.equal(parseArgs(['--help']).help, true)
  assert.match(parseArgs(['dsh-v0.0.2', '--commit']).problems[0], /需要一个 40-hex/u)
  assert.match(parseArgs(['dsh-v0.0.2', '--commit', '-x']).problems[0], /需要一个 40-hex/u)
  assert.match(parseArgs(['dsh-v0.0.2', '--wirte']).problems[0], /未知参数/u)
  assert.match(parseArgs(['dsh-v0.0.2', 'dsh-v0.0.3']).problems[0], /多余的位置参数/u)
  assert.equal(parseArgs([]).requireTag, false, 'the tag is optional (derived from the lock)')
})

test('USAGE documents the CI tag-verification limit of --require-tag', () => {
  assert.match(USAGE, /--require-tag/u)
  assert.match(USAGE, /fetch-depth/u)
  assert.match(USAGE, /submodule tags/u)
})
