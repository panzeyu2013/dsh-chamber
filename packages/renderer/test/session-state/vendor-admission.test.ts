/**
 * 发布门（design 09 §3.6）的机械半边：reason 带字面量 ADMISSION PENDING 的条目不得随
 * 发布构建，带记录式准入/裁决文本的条目可以。2026-11-16/2026-11-29 裁决：viewport scroll
 * 合帧与 5 条候选（assembly.ts 分级上屏编辑组等）以准入记录随发布出货；2026-11-30 维护者裁决：
 * 其余 6 组编辑组（staged 回填预算 40k→20k、trajectory 订阅寿命、searchable 折叠属性写、
 * 首屏 follow 240 上限、scroll-bottom 度量复用、长流延迟解析）以组级准入随发布出货，并
 * 不设实机测试前置要求。240 条上限与同文件的 18 条首屏独立裁决。测试核对两项待裁决
 * 的实际发布门结果，并验证既有裁决文本和发布门的字面量匹配。
 * Run directly: node packages/renderer/test/session-state/vendor-admission.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const registry = new URL('../../scripts/vendor-patches.mjs', import.meta.url).href
const { VENDOR_PATCHES }: { VENDOR_PATCHES: readonly { vendorFile: string; reason: string }[] } = await import(registry)
const GATE = fileURLToPath(new URL('../../../../scripts/gates/checks/verify-vendor-admission.mjs', import.meta.url))
const run = (gate: string, env: Record<string, string>) => spawnSync(process.execPath, [gate], { env: { ...process.env, ...env }, encoding: 'utf8' })

const ADMITTED_2026_11_30 = [
  'dsh-client-ui-conversation/src/client/conversation/assembler.ts',
  'dsh-client-ui-chat/src/client/chat/searchable-hidden.ts',
  'dsh-client-ui-conversation/src/client/conversation/assembly.ts',
  'dsh-client-ui-chat/src/client/chat/use-chat-viewport.ts',
  'dsh-client-ui-primitives/src/client/markdown/MarkdownText.tsx',
]
const PENDING = [
  'dsh-api-session-controller/src/client/transport.ts',
  'dsh-api-session-controller/src/client/sessions/session.ts',
]

const ADMITTED_EARLIER = [
  'dsh-client-shortcuts/src/client/dom.ts',
  'dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx',
  'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx',
]

test('the branch builds with the two pending interaction edits while release names and blocks them', () => {
  const advisory = run(GATE, { DSH_CHAMBER_RELEASE: '' })
  assert.equal(advisory.status, 0, 'a branch build is advisory-only')
  assert.match(advisory.stdout, /2 ADMISSION PENDING candidate/)
  const release = run(GATE, { DSH_CHAMBER_RELEASE: '1' })
  assert.equal(release.status, 1, 'a pending group blocks its whole entry in a release')
  assert.match(release.stderr, /2 ADMISSION PENDING patch/)
  for (const file of PENDING) {
    assert.ok(advisory.stdout.includes(file))
    assert.ok(release.stderr.includes(file))
  }
  const gateSource = stripComments(readFileSync(GATE, 'utf8'))
  assert.match(gateSource, /\/ADMISSION PENDING\//, 'the gate greps the literal marker')
  assert.match(gateSource, /DSH_CHAMBER_RELEASE === '1'/, 'release mode is the exact string')
  const pending = VENDOR_PATCHES.filter(patch => /ADMISSION PENDING/.test(patch.reason))
  assert.deepEqual(pending.map(patch => patch.vendorFile), PENDING)
})

test('a pending entry still fails the release gate (armed, synthetic registry)', () => {
  // 布局按门的相对 import 保持，可独立验证新候选和空登记表。
  const root = mkdtempSync(join(tmpdir(), 'vendor-admission-'))
  try {
    const gateDir = join(root, 'scripts', 'gates', 'checks')
    const stubsDir = join(root, 'packages', 'renderer', 'scripts')
    mkdirSync(gateDir, { recursive: true })
    mkdirSync(stubsDir, { recursive: true })
    const gate = join(gateDir, 'verify-vendor-admission.mjs')
    cpSync(GATE, gate)
    const stub = "export const VENDOR_PATCHES = [{ vendorFile: 'synthetic/pending.ts', reason: 'synthetic ADMISSION PENDING candidate' }]\n"
    writeFileSync(join(stubsDir, 'vendor-patches.mjs'), stub)
    const advisory = run(gate, { DSH_CHAMBER_RELEASE: '' })
    assert.equal(advisory.status, 0, 'the advisory run stays green')
    assert.match(advisory.stdout, /synthetic\/pending\.ts/, 'the advisory run names the candidate')
    const release = run(gate, { DSH_CHAMBER_RELEASE: '1' })
    assert.notEqual(release.status, 0, 'a pending entry must fail the release gate')
    assert.match(release.stderr, /ADMISSION PENDING patch\(es\) must not ride a release build/)
    assert.ok(release.stderr.includes('synthetic/pending.ts'), 'the failing entry is named in the gate output')
    const truthy = run(gate, { DSH_CHAMBER_RELEASE: 'true' })
    assert.equal(truthy.status, 0, 'only the literal "1" selects release mode')
    writeFileSync(join(stubsDir, 'vendor-patches.mjs'), 'export const VENDOR_PATCHES = []\n')
    assert.equal(run(gate, { DSH_CHAMBER_RELEASE: '1' }).status, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('every edited entry carries the 2026-11-30 admission and no real-machine-test requirement', () => {
  const reasons = new Map(VENDOR_PATCHES.map(patch => [patch.vendorFile, patch.reason]))
  for (const vendorFile of ADMITTED_2026_11_30) {
    const reason = reasons.get(vendorFile)
    assert.ok(reason, 'admitted entry registered: ' + vendorFile)
    assert.match(reason, /ADMITTED \(2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite\)/)
    assert.doesNotMatch(reason, /ADMISSION PENDING/)
  }
  for (const vendorFile of ADMITTED_EARLIER) {
    const reason = reasons.get(vendorFile)
    assert.ok(reason, 'earlier admitted entry registered: ' + vendorFile)
    assert.match(reason, /ADMITTED \(2026-11-29 maintainer ruling: the candidate rides the release\)/)
    assert.doesNotMatch(reason, /ADMISSION PENDING/)
  }
  const session = reasons.get('dsh-api-session-controller/src/client/sessions/session.ts') ?? ''
  assert.match(session, /ADMITTED \(2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite\) applies to the 240-message cap/)
  assert.match(session, /ADMISSION PENDING applies to the smaller first SSH or HTTP page/)
  const viewport = reasons.get('dsh-client-ui-chat/src/client/chat/use-chat-viewport.ts') ?? ''
  assert.match(viewport, /ADMITTED 2026-11-16 by maintainer ruling \(no same-machine A\/B prerequisite\)/)
  const staged = reasons.get('dsh-client-ui-conversation/src/client/conversation/assembly.ts') ?? ''
  assert.match(staged, /staged-window edits of this entry .* are ADMITTED \(this edit group only; 2026-11-29 maintainer ruling/)
  // assembly.ts 一个条目承载两条组级准入：20k 回填预算与 trajectory 订阅寿命。
  const assembly = reasons.get('dsh-client-ui-conversation/src/client/conversation/assembly.ts') ?? ''
  assert.match(assembly, /staged backfill-budget adjustment is ADMITTED \(2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite\)/)
  assert.match(assembly, /trajectory subscription edit group is ADMITTED \(2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite\)/)
})

test('no vendor entry keeps a real-machine/A-B debt after the cleanup', () => {
  const debts = VENDOR_PATCHES.filter(patch =>
    /stays owed|A\/B protocol \(before release\)|must be recorded here|has not been recorded|ADMITTED BY WAIVER|waiv|仍欠|实机|A\/B 前置/.test(patch.reason))
  assert.deepEqual(debts.map(patch => patch.vendorFile), [])
})
