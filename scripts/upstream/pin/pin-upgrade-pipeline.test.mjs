/**
 * pin-upgrade-pipeline.mjs unit tests (plain node:test; read-only against the repo,
 * writes only inside mkdtemp fixtures).
 *
 * The pipeline no longer owns an anchor table: it renders apply-pin's PIN_TARGETS and the
 * C10 gate derives its REQUIRED/ALLOWED views from the same table. These tests lock that
 * single-table contract plus the pipeline behaviour (dry-run prints, --apply delegates to
 * apply-pin, --strict covers provenance, mechanical batch order).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HARNESS_COMMIT, PIN_TARGETS } from './apply-pin.mjs'
import { c10AnchorFacts } from './pin-anchor-facts.mjs'
import {
  ANCHOR_SITES,
  ROOT,
  RUNTIME_LOCK,
  TAG_RE,
  deriveAnchorPlan,
  locateLiteral,
  parseArgs,
  pipelineSteps,
  readRuntimeLock,
  renderAnchorPlan,
  renderPlanSummary,
  runPipeline,
  summarizePlan,
  versionFromTag,
} from './pin-upgrade-pipeline.mjs'

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const REAL_COMMIT = /^([0-9a-f]{40})$/mu.exec(read(HARNESS_COMMIT))[1]
const currentRuntimeVersion = () => readRuntimeLock(read(RUNTIME_LOCK)).specifier
const TARGET = '9.9.9-alpha.9'
const writtenTargets = () => PIN_TARGETS.map((target) => target.id)

/** C10's views derived by the gate module (the single source this pipeline must mirror). */
function c10Facts() {
  return c10AnchorFacts()
}

/**
 * Copy every PIN_TARGETS file into a temp root, replacing each derivative's current value
 * with the target unless its id is kept. The derived lockfile site is copied unchanged.
 */
function anchorFixture({ target, keepCurrent = new Set() }) {
  const root = mkdtempSync(join(tmpdir(), 'pin-pipeline-'))
  for (const site of ANCHOR_SITES) {
    const text = read(site.file)
    let next = text
    if (site.kind !== 'derived') {
      const expected = site.kind === 'version' ? target : REAL_COMMIT
      const located = locateLiteral(text, site.pattern, expected)
      assert.equal(located.ok, true, 'anchor site must locate in the real tree: ' + site.id)
      const wanted = keepCurrent.has(site.id) ? located.current : expected
      next = text.replace(located.oldLine, () => located.oldLine.replace(located.current, () => wanted))
    }
    const full = join(root, site.file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, next)
  }
  const harness = join(root, HARNESS_COMMIT)
  mkdirSync(dirname(harness), { recursive: true })
  writeFileSync(harness, '# pinned\n' + REAL_COMMIT + '\n')
  return { root, readFile: (rel) => readFileSync(join(root, rel), 'utf8') }
}

function capturingIo() {
  const lines = []
  return {
    lines,
    io: {
      log: (line) => lines.push(line ?? ''),
      error: (line) => lines.push(line ?? ''),
    },
  }
}

const parsedFor = (version, overrides = {}) => ({
  tag: 'dsh-v' + version,
  version,
  check: false,
  noArtifactRebuild: false,
  strict: false,
  apply: false,
  help: false,
  problems: [],
  ...overrides,
})

test('versionFromTag derives the runtime version and matches the update-vendor tag grammar', () => {
  assert.equal(versionFromTag('dsh-v1.2.3-alpha.4'), '1.2.3-alpha.4')
  assert.equal(versionFromTag('dsh-v1.2.3'), '1.2.3')
  assert.equal(versionFromTag('dsh-v1.2.3-rc.10'), '1.2.3-rc.10')
  for (const bad of ['dsh-v1.2', 'v1.2.3', 'dsh-1.2.3', 'dsh-v1.2.3-alpha', 'dsh-v1.2.3-beta.x', 'dsh-v1.2.3-alpha.4.5', null, 42]) {
    assert.equal(versionFromTag(bad), null, 'must reject ' + String(bad))
  }
  const source = read('scripts/upstream/pin/update-vendor.mjs')
  const line = source.split('\n').find((text) => text.includes('const TAG_RE = /'))
  assert.ok(line, 'update-vendor must still declare TAG_RE on one line')
  const literal = line.slice(line.indexOf('/'), line.lastIndexOf('/') + 1)
  const updaterTag = new RegExp(literal.slice(1, -1))
  for (const sample of ['dsh-v1.2.3-alpha.4', 'dsh-v1.2.3', 'dsh-v1.2.3-rc.10', 'dsh-v1.2.3-alpha', 'v1.2.3', 'dsh-v1.2']) {
    assert.equal(updaterTag.test(sample), TAG_RE.test(sample), sample)
  }
})

test('the pipeline table is apply-pin PIN_TARGETS itself, plus only the derived lockfile', () => {
  assert.equal(ANCHOR_SITES.length, PIN_TARGETS.length + 1)
  assert.deepEqual(ANCHOR_SITES.slice(0, PIN_TARGETS.length), PIN_TARGETS)
  const derived = ANCHOR_SITES.filter((site) => site.kind === 'derived')
  assert.equal(derived.length, 1)
  assert.equal(derived[0].file, RUNTIME_LOCK)
  assert.equal(new Set(ANCHOR_SITES.map((site) => site.file)).size, ANCHOR_SITES.length, 'files stay unique')
  for (const id of ['release-workflow-env', 'install-gateway-default', 'gateway-anchor-version', 'fork-dsh-client-connection', 'fork-dsh-client-web', 'fork-dsh-api-gateway', 'primary-runtime-provenance']) {
    assert.ok(PIN_TARGETS.some((target) => target.id === id), id + ' must stay in PIN_TARGETS')
  }
  for (const retired of ['bundle-dsh-fallback', 'release-preflight-fork-version']) {
    assert.ok(!PIN_TARGETS.some((target) => target.id === retired), retired + ' must stay retired (derived, not copied)')
  }
  const source = read('scripts/upstream/pin/pin-upgrade-pipeline.mjs')
  assert.match(source, /from '\.\/apply-pin\.mjs'/u)
  assert.ok(source.includes('...PIN_TARGETS'), 'the pipeline table must be PIN_TARGETS itself')
  assert.ok(!source.includes('runtime-1-bundle-fallback'), 'no local anchor table may come back')
})

test('C10 derives its version anchors from the same PIN_TARGETS table (gate lockstep)', () => {
  const verifier = read('scripts/upstream/verify/verify-upstream-touchpoints.mjs')
  assert.match(verifier, /import \{ c10AnchorFacts \} from '\.\.\/pin\/pin-anchor-facts\.mjs'/u)
  assert.ok(!verifier.includes("'packages/desktop/scripts/bundle-dsh.mjs'"), 'the retired bundle-fallback anchor must not be re-registered in C10')
  assert.ok(!verifier.includes("'scripts/release/preflight/release-preflight.mjs'"), 'the retired FORK_VERSION anchor must not be re-registered in C10')
  const facts = c10Facts()
  const versionFiles = PIN_TARGETS.filter((target) => target.kind === 'version').map((target) => target.file)
  assert.deepEqual(facts.required, [...versionFiles, RUNTIME_LOCK])
  assert.equal(facts.allowed.size, versionFiles.length + 1)
  for (const file of versionFiles) assert.equal(facts.allowed.get(file)?.anchor, true, file + ' must be an ALLOWED anchor')
  assert.equal(facts.allowed.get(RUNTIME_LOCK)?.anchor, true)
})

test('every table site locates in the real tree (pattern-rot lock)', () => {
  const plan = deriveAnchorPlan({ targetVersion: currentRuntimeVersion(), commit: REAL_COMMIT })
  assert.deepEqual(plan.problems, [])
  assert.equal(plan.entries.length, ANCHOR_SITES.length)
  for (const entry of plan.entries) assert.equal(typeof entry.aligned, 'boolean')
})

test('readRuntimeLock reads the committed runtime lock in the C10 shape', () => {
  const lock = readRuntimeLock(read(RUNTIME_LOCK))
  assert.ok(lock, 'the committed runtime lock must carry the @deepseek-ai/dsh entry')
  assert.match(lock.specifier, /^\d+\.\d+\.\d+-(?:alpha|beta|rc)\.\d+$/u)
  assert.ok(lock.version.startsWith(lock.specifier + '('), 'version line carries the pnpm hash suffix')
})

test('locateLiteral yields a one-line diff only when the pattern matches exactly once', () => {
  const pattern = PIN_TARGETS.find((target) => target.id === 'release-workflow-env').pattern
  const text = 'env:\n  DSH_CHAMBER_DSH_VERSION: 1.2.3-alpha.4\njobs:\n'
  const located = locateLiteral(text, pattern, '1.2.4-alpha.4')
  assert.equal(located.ok, true)
  assert.equal(located.current, '1.2.3-alpha.4')
  assert.equal(located.lineNumber, 2)
  assert.equal(located.oldLine, '  DSH_CHAMBER_DSH_VERSION: 1.2.3-alpha.4')
  assert.equal(located.newLine, '  DSH_CHAMBER_DSH_VERSION: 1.2.4-alpha.4')
  assert.equal(located.aligned, false)
  assert.equal(locateLiteral(text, pattern, '1.2.3-alpha.4').aligned, true)
  assert.equal(locateLiteral('env: {}\n', pattern, '1.2.4-alpha.4').ok, false)
  const ambiguous = locateLiteral('  DSH_CHAMBER_DSH_VERSION: 1.2.3-alpha.4\n  DSH_CHAMBER_DSH_VERSION: 1.2.3-alpha.4\n', pattern, '1.2.4-alpha.4')
  assert.equal(ambiguous.ok, false)
  assert.match(ambiguous.reason, /不唯一/u)
})

test('deriveAnchorPlan separates pending derivatives from the derived lockfile site', () => {
  const current = currentRuntimeVersion()
  const keep = new Set(['release-workflow-env', 'fork-dsh-client-web', 'primary-runtime-provenance'])
  const fixture = anchorFixture({ target: TARGET, keepCurrent: keep })
  const plan = deriveAnchorPlan({ targetVersion: TARGET, commit: REAL_COMMIT, readFile: fixture.readFile })
  assert.deepEqual(plan.problems, [])
  const summary = summarizePlan(plan)
  assert.equal(summary.total, 8)
  assert.equal(summary.literal, 7)
  assert.equal(summary.derived, 1)
  assert.equal(summary.aligned, 5)
  assert.equal(summary.pendingLiteral, 2)
  assert.equal(summary.pendingDerived, 1)
  const byId = new Map(plan.entries.map((entry) => [entry.id, entry]))
  assert.equal(byId.get('release-workflow-env').aligned, false, 'kept sites stay at the committed value')
  assert.equal(byId.get('fork-dsh-client-web').aligned, false)
  assert.equal(byId.get('primary-runtime-provenance').aligned, true, 'the kept commit target stays aligned')
  assert.equal(byId.get('runtime-lockfile').aligned, false)
  assert.equal(byId.get('runtime-lockfile').current, current)
  assert.equal(plan.commit, REAL_COMMIT)
})

test('deriveAnchorPlan reports unreadable/shape-missing sites and a missing source commit as problems', () => {
  const fixture = anchorFixture({ target: TARGET })
  const missing = deriveAnchorPlan({
    targetVersion: TARGET, commit: REAL_COMMIT,
    readFile: (rel) => {
      if (rel === '.github/workflows/release.yml') throw new Error('gone')
      return fixture.readFile(rel)
    },
  })
  assert.equal(missing.problems.length, 1)
  assert.match(missing.problems[0], /读取失败/u)
  const wrongShape = deriveAnchorPlan({
    targetVersion: TARGET, commit: REAL_COMMIT,
    readFile: (rel) => (rel === RUNTIME_LOCK ? 'no entry here\n' : fixture.readFile(rel)),
  })
  assert.equal(wrongShape.problems.length, 1)
  assert.match(wrongShape.problems[0], /读不出 '@deepseek-ai\/dsh'/u)
  const noCommit = deriveAnchorPlan({
    targetVersion: TARGET,
    readFile: (rel) => {
      if (rel === HARNESS_COMMIT) throw new Error('no harness.commit')
      return fixture.readFile(rel)
    },
  })
  assert.ok(noCommit.problems.some((problem) => problem.includes('commit')), 'a missing harness.commit must be a problem')
})

test('renderAnchorPlan prints unified-diff lines only for pending derivatives', () => {
  const plan = {
    targetVersion: TARGET,
    commit: REAL_COMMIT,
    entries: [
      {
        kind: 'version', file: 'a.yml', label: 'env', lineNumber: 2, expected: TARGET,
        current: '1.0.0-alpha.1', oldLine: '  V: 1.0.0-alpha.1', newLine: '  V: 9.9.9-alpha.9', aligned: false,
      },
      {
        kind: 'version', file: 'p.json', label: 'fork', lineNumber: 4, expected: TARGET,
        current: TARGET, oldLine: '  "version": "' + TARGET + '",', newLine: '  "version": "' + TARGET + '",', aligned: true,
      },
      {
        kind: 'commit', file: 'lock.json', label: 'provenance', lineNumber: 3, expected: REAL_COMMIT,
        current: 'a'.repeat(40), oldLine: '    "upstreamCommit": "' + 'a'.repeat(40) + '",', newLine: '    "upstreamCommit": "' + REAL_COMMIT + '",', aligned: false,
      },
      {
        kind: 'derived', file: RUNTIME_LOCK, label: 'lock',
        current: '1.0.0-alpha.1', rawVersion: '1.0.0-alpha.1 (hash)', aligned: false, regenerate: 'bundle:dsh --force',
      },
    ],
    problems: [],
  }
  const text = renderAnchorPlan(plan, { tag: 'dsh-v9.9.9-alpha.9' })
  const lines = text.split('\n')
  assert.ok(lines.includes('    --- a/a.yml'))
  assert.ok(lines.includes('    +++ b/a.yml'))
  assert.ok(lines.includes('    @@ 行 2 @@'))
  assert.ok(lines.includes('    -  V: 1.0.0-alpha.1'))
  assert.ok(lines.includes('    +  V: 9.9.9-alpha.9'))
  assert.ok(!lines.includes('    --- a/p.json'), 'an aligned literal must not reprint a diff')
  assert.match(text, /\[pin\] ✗ 待写/u)
  assert.match(text, /\[pin\] ✓ 已是 9\.9\.9-alpha\.9/u)
  assert.match(text, /\[derived\] ✗ 待重生成/u)
  assert.match(text, /重生成: bundle:dsh --force/u)
  assert.match(text, /（bundle:dsh 拥有；本管线不写）/u)
  assert.match(text, /\[pin\] ✗ 待写 · provenance/u)
  assert.ok(lines.some((line) => line.includes('+    "upstreamCommit": "' + REAL_COMMIT)), 'the provenance target renders as a normal derivative')
})

test('renderPlanSummary names the pending derivative count', () => {
  const plan = {
    targetVersion: TARGET, commit: REAL_COMMIT, problems: [],
    entries: [
      { kind: 'version', aligned: false }, { kind: 'version', aligned: true },
      { kind: 'derived', aligned: false },
    ],
  }
  const text = renderPlanSummary(plan)
  assert.match(text, /1\/3 已是目标值/u)
  assert.match(text, /待写派生物 1 处/u)
  assert.match(text, /--apply/u)
})

test('parseArgs accepts one tag plus flags and aggregates usage problems', () => {
  const parsed = parseArgs(['dsh-v9.9.9-alpha.9', '--check', '--no-artifact-rebuild', '--strict'])
  assert.equal(parsed.tag, 'dsh-v9.9.9-alpha.9')
  assert.equal(parsed.version, '9.9.9-alpha.9')
  assert.equal(parsed.check, true)
  assert.equal(parsed.noArtifactRebuild, true)
  assert.equal(parsed.strict, true)
  assert.equal(parsed.apply, false)
  assert.deepEqual(parsed.problems, [])
  assert.equal(parseArgs(['--help']).help, true)
  assert.match(parseArgs([]).problems[0], /缺少 <tag>/u)
  assert.match(parseArgs(['dsh-v9.9-alpha.9']).problems[0], /不合法/u)
  assert.match(parseArgs(['dsh-v9.9.9-alpha.9', '--wirte']).problems[0], /未知参数 --wirte/u)
  assert.match(parseArgs(['dsh-v9.9.9-alpha.9', 'extra']).problems[0], /多余的位置参数/u)
  const contradictory = parseArgs(['dsh-v9.9.9-alpha.9', '--check', '--apply'])
  assert.ok(contradictory.problems.some((problem) => problem.includes('互斥')))
  assert.ok(parseArgs(['dsh-v9.9.9-alpha.9', '--check']).problems.length === 0)
  assert.ok(parseArgs(['dsh-v9.9.9-alpha.9', '--apply']).problems.length === 0)
})

test('runPipeline refuses --check with --apply even without parseArgs', () => {
  const current = currentRuntimeVersion()
  const fixture = anchorFixture({ target: current })
  let applied = 0
  let ran = 0
  const code = runPipeline({
    parsed: parsedFor(current, { check: true, apply: true }),
    io: capturingIo().io,
    readFile: fixture.readFile,
    applyPinImpl: () => { applied += 1; return { ok: true, problems: [] } },
    runCommand: () => { ran += 1; return 0 },
  })
  assert.equal(code, 2)
  assert.equal(applied, 0, 'the contradictory combination must never reach apply-pin')
  assert.equal(ran, 0, 'the contradictory combination must not run the mechanical batch')
})

test('pipelineSteps keeps the mechanical batch order and the write/check modes', () => {
  const write = pipelineSteps({})
  assert.deepEqual(write.map((step) => step.id), ['registry-views', 'verify-i18n', 'verify-upstream-touchpoints', 'verify-runtime-plugin-patches'])
  assert.deepEqual(write[0].args, ['--write'])
  assert.deepEqual(write[1].args, ['--write'])
  assert.deepEqual(write[2].args, [])
  assert.deepEqual(write[3].args, ['--check'])
  const check = pipelineSteps({ check: true })
  assert.deepEqual(check[0].args, ['--check'])
  assert.deepEqual(check[1].args, [])
  assert.deepEqual(check[2].args, ['--no-artifact-rebuild'])
  assert.deepEqual(check[3].args, ['--check'], 'the runtime patch anchor gate is read-only in both modes and always checks manifest freshness')
  assert.deepEqual(pipelineSteps({ payloadPresent: true })[3].args, ['--check', '--require'], 'a materialized payload is verified strictly')
  assert.deepEqual(pipelineSteps({ payloadPresent: true, check: true })[3].args, ['--check', '--require'])
  assert.deepEqual(pipelineSteps({ noArtifactRebuild: true })[2].args, ['--no-artifact-rebuild'])
})

test('runPipeline passes payload presence through to the runtime-patch gate', () => {
  const current = currentRuntimeVersion()
  const fixture = anchorFixture({ target: current })
  const calls = []
  const code = runPipeline({
    parsed: parsedFor(current),
    io: capturingIo().io,
    readFile: fixture.readFile,
    payloadPresent: true,
    runCommand: (step) => { calls.push(step.id + '|' + step.args.join(' ')); return 0 },
  })
  assert.equal(code, 0)
  assert.equal(calls.at(-1), 'verify-runtime-plugin-patches|--check --require')
})

test('runPipeline prints the aligned plan then runs the mechanical batch in order', () => {
  const current = currentRuntimeVersion()
  const fixture = anchorFixture({ target: current })
  const { lines, io } = capturingIo()
  const calls = []
  let applied = 0
  const code = runPipeline({
    parsed: parsedFor(current),
    io,
    readFile: fixture.readFile,
    applyPinImpl: () => { applied += 1; return { ok: true, problems: [] } },
    payloadPresent: false,
    runCommand: (step) => {
      calls.push(step.id + '|' + step.args.join(' '))
      return 0
    },
  })
  assert.equal(code, 0)
  assert.equal(applied, 0, 'dry-run must never call apply-pin')
  assert.deepEqual(calls, ['registry-views|--write', 'verify-i18n|--write', 'verify-upstream-touchpoints|', 'verify-runtime-plugin-patches|--check'])
  const text = lines.join('\n')
  assert.match(text, /派生物汇总：8\/8 已是目标值/u)
  assert.match(text, /全部派生物已对齐目标 pin/u)
})

test('runPipeline treats pending derivatives as normal output; --strict turns that red', () => {
  const fixture = anchorFixture({ target: TARGET, keepCurrent: new Set(writtenTargets()) })
  const run = (strict) => {
    const { lines, io } = capturingIo()
    const calls = []
    const code = runPipeline({
      parsed: parsedFor(TARGET, { strict }),
      io,
      readFile: fixture.readFile,
      runCommand: (step) => { calls.push(step.id); return 0 },
    })
    return { code, text: lines.join('\n'), calls }
  }
  const advisory = run(false)
  assert.equal(advisory.code, 0, 'pending derivatives are normal output, not a failure')
  assert.deepEqual(advisory.calls, ['registry-views', 'verify-i18n', 'verify-upstream-touchpoints', 'verify-runtime-plugin-patches'])
  assert.match(advisory.text, /仍有 6 处派生物待写/u, 'the six version targets are pending; the commit target is already aligned to harness.commit')
  assert.match(advisory.text, /--apply/u)
  const strict = run(true)
  assert.equal(strict.code, 1)
  assert.match(strict.text, /--strict: pin 派生物未全部对齐目标版本/u)
})

test('runPipeline requires the derived lockfile site to be aligned too under --strict', () => {
  const fixture = anchorFixture({ target: TARGET })
  const run = (strict) => {
    const { lines, io } = capturingIo()
    const code = runPipeline({
      parsed: parsedFor(TARGET, { strict }),
      io,
      readFile: fixture.readFile,
      runCommand: () => 0,
    })
    return { code, text: lines.join('\n') }
  }
  assert.equal(run(false).code, 0, 'an unregenerated derived site is reported, not fatal')
  assert.match(run(false).text, /运行时锁待 bundle:dsh 重生成/u)
  assert.equal(run(true).code, 1)
})

test('runPipeline --apply delegates to apply-pin once, then still runs the batch', () => {
  const current = currentRuntimeVersion()
  const fixture = anchorFixture({ target: current })
  const { lines, io } = capturingIo()
  const applied = []
  const calls = []
  const code = runPipeline({
    parsed: parsedFor(current, { apply: true }),
    io,
    readFile: fixture.readFile,
    applyPinImpl: (input) => { applied.push(input); return { ok: true, problems: [], mode: 'check', runtimeLock: null, written: 0, writtenFiles: [], entries: [], pending: 0, warnings: [] } },
    runCommand: (step) => { calls.push(step.id); return 0 },
  })
  assert.equal(code, 0)
  assert.equal(applied.length, 1)
  assert.equal(applied[0].write, true)
  assert.equal(applied[0].tag, 'dsh-v' + current)
  assert.deepEqual(calls, ['registry-views', 'verify-i18n', 'verify-upstream-touchpoints', 'verify-runtime-plugin-patches'])
  assert.match(lines.join('\n'), /--apply：apply-pin 全量预检/u)
})

test('runPipeline stops when --apply fails before the mechanical batch', () => {
  const current = currentRuntimeVersion()
  const fixture = anchorFixture({ target: current })
  const calls = []
  const code = runPipeline({
    parsed: parsedFor(current, { apply: true }),
    io: capturingIo().io,
    readFile: fixture.readFile,
    applyPinImpl: () => ({ ok: false, problems: ['runtime lock stale'], mode: 'write', runtimeLock: null, written: 0, writtenFiles: [], entries: [], pending: 0, warnings: [] }),
    runCommand: (step) => { calls.push(step.id); return 0 },
  })
  assert.equal(code, 1)
  assert.deepEqual(calls, [])
})

test('runPipeline stops at the first failing mechanical step', () => {
  const current = currentRuntimeVersion()
  const fixture = anchorFixture({ target: current })
  const calls = []
  const code = runPipeline({
    parsed: parsedFor(current),
    io: capturingIo().io,
    readFile: fixture.readFile,
    runCommand: (step) => { calls.push(step.id); return step.id === 'verify-i18n' ? 1 : 0 },
  })
  assert.equal(code, 1)
  assert.deepEqual(calls, ['registry-views', 'verify-i18n'])
})

test('runPipeline refuses to run the batch when a site cannot be derived', () => {
  const current = currentRuntimeVersion()
  const fixture = anchorFixture({ target: current })
  const calls = []
  const code = runPipeline({
    parsed: parsedFor(current),
    io: capturingIo().io,
    readFile: (rel) => (rel === RUNTIME_LOCK ? 'not a lock\n' : fixture.readFile(rel)),
    runCommand: () => { calls.push('ran'); return 0 },
  })
  assert.equal(code, 1)
  assert.deepEqual(calls, [])
})

test('the pipeline script carries no live dsh version literal (C10 scans scripts/)', () => {
  const source = read('scripts/upstream/pin/pin-upgrade-pipeline.mjs')
  assert.doesNotMatch(source, /0\.\d+\.\d+-(?:alpha|beta|rc)\.\d+/u)
})
