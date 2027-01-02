/**
 * verify-artifact-freshness.test.mjs — 陈旧门**规范化函数**的负例测试。
 *
 * 验证生成器隔离、gateway staged rebuild 仍使用的 canonRungs、门的 --self-test 与 G3
 * Windows Electron 打包输入档位的纯判据（hostPackageFreshnessArm，默认逐行比对）：
 * mobile 适配包退役后，逐文件 canonComment 的调用方已删除，测试随实现一起退役。
 *
 * 跑法：node --test scripts/gates/checks/verify-artifact-freshness.test.mjs。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { inspectPreloadArtifact, canonRungs, compareGeneratedTree, hostPackageFreshnessArm, summarizeResults } from './verify-artifact-freshness.mjs'
import {
  ARTIFACT_FRESHNESS_REGISTRY,
  freshnessGuardIds,
  validateArtifactFreshnessRegistry,
} from './artifact-freshness-registry.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

test('typert 校验只读正式目录，能发现同名漂移，失败也回收独立工作目录', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-compare-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tree = join(root, 'typert')
  const file = join(tree, 'dsh-a', 'typert.remote-client.js')
  const script = join(root, 'generate.mjs')
  const probe = join(root, 'probe')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, 'live')
  writeFileSync(join(dirname(file), 'typert.remote-client.d.ts'), 'declaration')
  const before = statSync(file, { bigint: true })
  const generate = `
    import { cpSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const [, , option, work] = process.argv
    if (option !== '--scratch') throw new Error('missing scratch')
    writeFileSync(${JSON.stringify(probe)}, work)
    cpSync(${JSON.stringify(tree)}, join(work, 'typert'), { recursive: true })
  `
  const run = () => compareGeneratedTree(tree, script, ['@deepseek-ai/dsh-a'])
  writeFileSync(script, generate)
  assert.deepEqual(run(), { count: 2, details: [] })
  const first = readFileSync(probe, 'utf8')
  assert.equal(existsSync(first), false)
  writeFileSync(script, generate + "writeFileSync(join(work, 'typert/dsh-a/typert.remote-client.js'), 'staged')")
  assert.match(run().details.join(' '), /内容不一致/)
  writeFileSync(script, generate + 'process.exit(1)')
  assert.throws(run)
  const last = readFileSync(probe, 'utf8')
  assert.notEqual(last, first)
  assert.equal(existsSync(last), false)
  assert.equal(readFileSync(file, 'utf8'), 'live')
  assert.equal(statSync(file, { bigint: true }).ctimeNs, before.ctimeNs)
})

test('--self-test 走门：门的负控必须真的能失败（挂进 test:scripts）', () => {
  const result = spawnSync(process.execPath, [join(HERE, './verify-artifact-freshness.mjs'), '--self-test'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /artifact-freshness self-test: ok/)
})

test('canonRungs：只收敛模块注释行的上跳层级，代码里的 ../ 串必须原样保留', () => {
  assert.equal(canonRungs('// ../../node_modules/.pnpm/ws@8.21.3/node_modules/ws/lib/constants.js'),
    '// @up@/node_modules/.pnpm/ws@8.21.3/node_modules/ws/lib/constants.js')
  assert.equal(canonRungs("const rel = '../../node_modules/x'"), "const rel = '../../node_modules/x'")
  assert.equal(canonRungs('//# sourceMappingURL=index.js.map'), '//# sourceMappingURL=index.js.map')
  // 旧实现是全文 replace(/(?:\.\.\/)+/gu)：代码字符串里的层级差异会被一起抹平。
  assert.notEqual(
    canonRungs("const a = '../../x'"),
    canonRungs("const a = '../../../x'"),
    '代码行里的 ../ 差异不得被抹平（旧全文替换的假绿）',
  )
})

test('summarizeResults：默认档 SKIP 不判红，--require-compare 下全 SKIP 与任何混合 SKIP 都必须红', () => {
  const allSkip = [{ status: 'skip' }, { status: 'skip' }]
  assert.deepEqual(summarizeResults(allSkip), { compared: 0, skipped: 2, stale: 0, strictFailure: false })
  assert.equal(summarizeResults(allSkip, { requireCompare: true }).strictFailure, true)
  // P2-17: a single SKIP class means that class was never compared; the strict
  // switch must not be satisfiable by the other classes passing.
  const mixed = [{ status: 'ok' }, { status: 'skip' }, { status: 'stale' }]
  assert.deepEqual(summarizeResults(mixed, { requireCompare: true }),
    { compared: 2, skipped: 1, stale: 1, strictFailure: true })
  assert.equal(summarizeResults([{ status: 'ok' }, { status: 'skip' }], { requireCompare: true }).strictFailure, true)
  assert.equal(summarizeResults([{ status: 'ok' }, { status: 'ok' }], { requireCompare: true }).strictFailure, false,
    'every class compared (ok or stale) is the only passing strict outcome')
  assert.equal(summarizeResults([], { requireCompare: true }).strictFailure, true,
    'an empty observation set proves nothing')
})

test('main：--help 打印用法（exit 0），未知参数 exit 2 且不跑任何检查', () => {
  const help = spawnSync(process.execPath, [join(HERE, './verify-artifact-freshness.mjs'), '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0, help.stdout + help.stderr)
  assert.match(help.stdout, /用法: node scripts\/gates\/checks\/verify-artifact-freshness\.mjs/)
  assert.match(help.stdout, /--require-compare/, '严格档必须写进用法（否则没人知道它存在）')
  assert.match(help.stdout, /--include-electron/, '兼容旧命令的 --include-electron 别名仍写进用法')
  const typo = spawnSync(process.execPath, [join(HERE, './verify-artifact-freshness.mjs'), '--mobil-rebuild'], { encoding: 'utf8' })
  assert.equal(typo.status, 2, typo.stdout + typo.stderr)
  assert.match(typo.stderr, /未知参数 --mobil-rebuild/)
  assert.match(typo.stderr, /用法: node/)
  assert.equal(typo.stdout.trim(), '', '未知参数不得静默退化成普通检查（一个产物状态字符都不许打）')
})

test('P1-1: the freshness gate is a registered automatic gate that runs after builds on CI and release', () => {
  const registry = JSON.parse(readFileSync(new URL('../registry/gate-surfaces.json', import.meta.url), 'utf8'))
  const gate = registry.gates.find(entry => entry.id === 'packaging.artifact-freshness')
  assert.ok(gate, 'verify-artifact-freshness must be a registered gate, not a manual checklist item')
  assert.equal(gate.command, 'node scripts/gates/checks/verify-artifact-freshness.mjs')
  assert.equal(gate.workflowCommand, 'node scripts/gates/checks/verify-artifact-freshness.mjs --require-compare')
  assert.deepEqual(gate.modes, ['tests'])
  assert.equal(gate.surfaces.local, true)
  assert.equal(gate.surfaces.ci, true)
  assert.equal(gate.surfaces.release, true)
  assert.equal(gate.proof, true, 'the release CI proof must require the gate on the released SHA')
  assert.deepEqual(gate.workflow, { ciJob: 'test-linux-build', releaseJob: 'validation', order: 'build' })
  const ci = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const release = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8')
  for (const [name, text] of [['ci.yml', ci], ['release.yml', release]]) {
    assert.ok(text.includes('- name: ' + gate.title), name + ' must render the freshness gate step')
    assert.ok(text.includes('run: node scripts/gates/checks/verify-artifact-freshness.mjs --require-compare'),
      name + ' must run the strict (--require-compare) mode after the builds')
    assert.ok(text.includes('GENERATED:gates:' + (name === 'ci.yml' ? 'ci.test-linux-build.build' : 'release.validation.build') + ':begin'),
      name + ' must carry the generated build-order block markers')
  }
  const ciFreshness = ci.indexOf('run: node scripts/gates/checks/verify-artifact-freshness.mjs --require-compare')
  assert.ok(ciFreshness > ci.indexOf('run: pnpm --filter @dsh-chamber/desktop run build:host-graph-package'),
    'the CI gate runs after the host package copies it compares')
  const releaseFreshness = release.indexOf('run: node scripts/gates/checks/verify-artifact-freshness.mjs --require-compare')
  assert.ok(releaseFreshness > release.indexOf('run: pnpm run build:gateway'),
    'release validation builds the gateway bundle before the strict gate')
})

test('G3 Windows Electron host packages compare by default; --include-electron stays a compatible alias', () => {
  // The four dist/host-*-package trees are the active Windows Electron packaging
  // leg's copies (design 25 §3.2: the Swift sidecar reads packages/dsh-chamber-seed-*
  // instead). Missing dirs in a clean checkout stay SKIP; present trees compare.
  const byDefault = hostPackageFreshnessArm()
  assert.equal(byDefault.compare, true, 'the default arm must compare the Windows Electron packaging inputs')
  assert.equal(byDefault.detail, '')
  const legacyFlag = hostPackageFreshnessArm({ includeElectron: true })
  assert.equal(legacyFlag.compare, true, '--include-electron keeps the line-by-line compare')
  const explicitSkip = hostPackageFreshnessArm({ includeElectron: false })
  assert.equal(explicitSkip.compare, false, 'the defensive opt-out branch still emits a loud skip')
  assert.match(explicitSkip.detail, /默认逐行比对/, 'the opt-out must name the default compare behavior')
  // G2 two-way lockstep: the arm still emits the same id and stays a
  // freshness guard (not an exemption — exempting it would hollow the table).
  const hostEntry = ARTIFACT_FRESHNESS_REGISTRY.find(entry => entry.id === 'desktop/dist/host-*-package')
  assert.ok(hostEntry, 'the host-package artifact must stay registered')
  assert.equal(hostEntry.guard.kind, 'freshness', 'the default compare is not an exemption; G2 lockstep keeps the id observed')
  assert.match(hostEntry.guard.detail, /默认逐行比对/, 'the registry must describe the default compare behavior')
  assert.doesNotMatch(hostEntry.guard.detail, /冻结归档/, 'Windows Electron host packages are active packaging inputs, not a frozen archive')
  const source = readFileSync(new URL('./verify-artifact-freshness.mjs', import.meta.url), 'utf8')
  const bodyStart = source.indexOf('function checkHostPackageBuildManifests(')
  assert.ok(bodyStart > 0, 'the host-package arm must stay a named function')
  const armBody = source.slice(bodyStart, source.indexOf('\nfunction ', bodyStart + 1))
  assert.match(armBody, /if \(!arm\.compare\) \{\s*note\('desktop\/dist\/host-\*-package', 'skip', arm\.detail\)/,
    'the opt-out arm must emit the registered id itself (removing it must not stay green on another arm)')
  assert.match(armBody, /note\('desktop\/dist\/host-\*-package', 'stale'/, 'the strict arm keeps the stale verdict')
  assert.match(source, /checkHostPackageBuildManifests\(\)/, 'main must run the default compare arm')
  assert.doesNotMatch(source, /checkHostPackageBuildManifests\(\{ includeElectron \}\)/, 'main must not opt out of the host-package compare')
})

test('G2/G8: the shipped artifact registry is valid — every artifact has a guard or a signed exemption', () => {
  assert.deepEqual(validateArtifactFreshnessRegistry(), [])
  assert.ok(ARTIFACT_FRESHNESS_REGISTRY.length > 0)
  for (const entry of ARTIFACT_FRESHNESS_REGISTRY) {
    if (entry.guard.kind === 'exemption') assert.ok(entry.guard.reason.trim().length > 0, entry.id + ' exemption must carry a reason')
    else assert.ok(entry.guard.detail.trim().length > 0, entry.id + ' guard must name where it lives')
  }
})

test('G8: an exemption without a reason is rejected (the table cannot be hollowed out silently)', () => {
  const problems = validateArtifactFreshnessRegistry([
    { id: 'x', artifact: 'a', generator: 'g', guard: { kind: 'exemption' } },
  ])
  assert.ok(problems.some(problem => /G8/.test(problem)), problems.join('; '))
})

test('G2: unknown guard kinds, duplicate ids and missing fields are rejected', () => {
  const unknown = validateArtifactFreshnessRegistry([
    { id: 'x', artifact: 'a', generator: 'g', guard: { kind: 'wishful', detail: 'd' } },
  ])
  assert.ok(unknown.some(problem => /unknown guard kind/.test(problem)))
  const duplicate = validateArtifactFreshnessRegistry([
    { id: 'x', artifact: 'a', generator: 'g', guard: { kind: 'freshness', detail: 'd' } },
    { id: 'x', artifact: 'b', generator: 'g', guard: { kind: 'freshness', detail: 'd' } },
  ])
  assert.ok(duplicate.some(problem => /duplicate id/.test(problem)))
  const missing = validateArtifactFreshnessRegistry([
    { id: 'y', artifact: '', generator: 'g', guard: { kind: 'freshness', detail: 'd' } },
  ])
  assert.ok(missing.some(problem => /missing artifact/.test(problem)))
})

test('G2 two-way lockstep: the freshness ids are exactly the ids the verifier emits', () => {
  // G3 加入后，dist/web 与 host-*-package 从 exemption 升为 freshness 类：
  // 清单比对由 verify-artifact-freshness 观测（缺一组即失步即红）。
  assert.deepEqual(freshnessGuardIds(), [
    'desktop/preload.cjs',
    'renderer/src/generated/typert',
    'gateway/dist/index.js',
    'desktop/dist/web',
    'desktop/dist/host-*-package',
  ])
  const source = readFileSync(new URL('./verify-artifact-freshness.mjs', import.meta.url), 'utf8')
  for (const id of freshnessGuardIds()) {
    assert.ok(source.includes("note('" + id + "'"), 'the verifier must emit the registered id ' + id)
  }
  assert.match(source, /artifactFreshnessSummary\(\)/, 'the gate must print the registry summary')
  assert.match(source, /freshnessGuardIds\(\)/, 'the gate must enforce the two-way lockstep itself')
})

test('preload distinguishes absent, stale, unverified and byte-identical artifacts without modifying dist', t => {
  const root = mkdtempSync(join(tmpdir(), 'chamber-compare-preload-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dist = join(root, 'preload.cjs')
  const compiler = bytes => (_, args) => {
    const dir = join(args.at(-1), 'electron')
    mkdirSync(dir)
    writeFileSync(join(dir, 'preload.cjs'), bytes)
  }
  assert.equal(inspectPreloadArtifact(dist).status, 'missing')
  writeFileSync(dist, 'old')
  assert.equal(inspectPreloadArtifact(dist, compiler('new')).status, 'stale')
  assert.equal(inspectPreloadArtifact(dist, () => { throw new Error('failed') }).status, 'unverified')
  assert.equal(inspectPreloadArtifact(dist, () => {}).status, 'unverified')
  assert.equal(inspectPreloadArtifact(dist, compiler('old')).status, 'fresh')
  assert.equal(readFileSync(dist, 'utf8'), 'old')
})
