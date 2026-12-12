/**
 * 发布门（design 09 §3.6）的机械半边：reason 带字面量 ADMISSION PENDING 的条目不得随
 * 发布构建，带记录式准入/裁决文本的条目可以。2026-11-16/2026-11-29 裁决：viewport scroll
 * 合帧与 5 条候选（assembly.ts 分级上屏编辑组等）以准入记录随发布出货；2026-11-30 维护者裁决：
 * 其余 6 组编辑组（staged 回填预算 40k→20k、trajectory 订阅寿命、searchable 折叠属性写、
 * 首屏 follow 240 上限、scroll-bottom 度量复用、长流延迟解析）以组级准入随发布出货，并
 * 不设实机测试前置要求。2026-12-01 的六组裁决分别记录，240 条上限与同文件的
 * 18 条首屏独立裁决。测试覆盖各组准入记录，以及未来候选触发发布门的行为。
 * Run directly: node packages/renderer/test/session-state/vendor-admission.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const registry = new URL('../../scripts/vendor-patches.mjs', import.meta.url).href
const { VENDOR_PATCHES }: { VENDOR_PATCHES: readonly { vendorFile: string; reason: string }[] } = await import(registry)
const GATE = fileURLToPath(new URL('../../../../scripts/gates/checks/verify-vendor-admission.mjs', import.meta.url))
const run = (gate: string, env: Record<string, string>) => spawnSync(process.execPath, [gate], { env: { ...process.env, ...env }, encoding: 'utf8' })

const ADMITTED_2026_11_30 = [
  'dsh-client-ui-conversation/src/client/conversation/assembler.ts',
  'dsh-client-ui-chat/src/client/chat/searchable-hidden.ts',
  'dsh-client-ui-conversation/src/client/conversation/assembly.ts',
  'dsh-client-ui-primitives/src/client/markdown/MarkdownText.tsx',
]
const CONVERSATION_CONTENT = 'dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx'
const ADMITTED_2026_12_01 = [
  ['dsh-api-session-controller/src/client/sessions/session.ts', 'smaller first SSH or HTTP page'],
  ['dsh-api-session-controller/src/client/transport.ts', 'passive one-message probe'],
  ['dsh-client-ui-chat/src/client/chat/use-chat-reading.ts', 'automatic tail scheduling and geometry reuse'],
  ['dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts', 'automatic tail scheduling'],
  [CONVERSATION_CONTENT, 'composer-first publication'],
  ['dsh-client-ui-renderer/src/client/document-viewport.ts', 'document viewport snapshots'],
] as const

const ADMITTED_2026_12_07 = [
  ['dsh-api-session-controller/src/client/sessions/manager.ts', 'buildListSnapshot'],
  ['dsh-api-session-controller/src/client/sessions/service.ts', 'projectList'],
  ['dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts', 'streaming tail growth'],
] as const

const ADMITTED_EARLIER = [
  'dsh-client-shortcuts/src/client/dom.ts',
  'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx',
]

test('the maintainer ruling admits each of the six named interaction groups', () => {
  const reasons = new Map(VENDOR_PATCHES.map(patch => [patch.vendorFile, patch.reason]))
  for (const [vendorFile, group] of ADMITTED_2026_12_01) {
    assert.ok(reasons.get(vendorFile)?.includes(`ADMITTED (2026-12-01 maintainer ruling: ${group})`), vendorFile)
  }
})

test('the 2026-12-07 owner ruling admits the three remaining pending groups', () => {
  const reasons = new Map(VENDOR_PATCHES.map(patch => [patch.vendorFile, patch.reason]))
  for (const [vendorFile, group] of ADMITTED_2026_12_07) {
    assert.ok(reasons.get(vendorFile)?.includes('ADMITTED (2026-12-07 owner ruling:'), vendorFile)
    assert.ok(reasons.get(vendorFile)?.includes(group), vendorFile + ' must name its group')
  }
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
    const stub = "export const VENDOR_PATCHES = [{ vendorFile: 'synthetic/pending.ts', reason: 'first edit ADMITTED. Second edit ADMISSION PENDING.' }]\n"
    writeFileSync(join(stubsDir, 'vendor-patches.mjs'), stub)
    const advisory = run(gate, { DSH_CHAMBER_RELEASE: '' })
    assert.equal(advisory.status, 0, 'the advisory run stays green')
    assert.match(advisory.stdout, /synthetic\/pending\.ts/, 'the advisory run names the candidate')
    const release = run(gate, { DSH_CHAMBER_RELEASE: '1' })
    assert.equal(release.status, 1, 'a pending group blocks the entry even when an earlier group was admitted')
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

test('previously admitted interaction groups retain their recorded release decisions', () => {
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
  const conversation = reasons.get(CONVERSATION_CONTENT) ?? ''
  assert.match(conversation, /ADMITTED \(2026-11-29 maintainer ruling: the candidate rides the release\).*This edit memoizes the Views slot element/)
  const viewport = reasons.get('dsh-client-ui-chat/src/client/chat/use-chat-viewport.ts') ?? ''
  assert.match(viewport, /ADMITTED 2026-11-16 by maintainer ruling \(no same-machine A\/B prerequisite\)/)
  assert.match(viewport, /bottom-landing metrics reuse group is ADMITTED \(2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite\)/)
  const staged = reasons.get('dsh-client-ui-conversation/src/client/conversation/assembly.ts') ?? ''
  assert.match(staged, /staged-window edits of this entry .* are ADMITTED \(this edit group only; 2026-11-29 maintainer ruling/)
  // assembly.ts 一个条目承载两条组级准入：20k 回填预算与 trajectory 订阅寿命。
  const assembly = reasons.get('dsh-client-ui-conversation/src/client/conversation/assembly.ts') ?? ''
  assert.match(assembly, /staged backfill-budget adjustment is ADMITTED \(2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite\)/)
  assert.match(assembly, /trajectory subscription edit group is ADMITTED \(2026-11-30 maintainer ruling: it rides the release with no real-machine-test prerequisite\)/)
})

test('paired Swift evidence covers warm tail landing and theme writes', () => {
  const reasons = new Map(VENDOR_PATCHES.map(patch => [patch.vendorFile, patch.reason]))
  for (const file of ['use-chat-reading.ts', 'use-chat-scroll.ts', 'use-chat-viewport.ts']) {
    assert.match(reasons.get('dsh-client-ui-chat/src/client/chat/' + file) ?? '',
      /ADMITTED \(warm opening tail landing, paired Swift WKWebView evidence 2026-12-01\)/)
  }
  assert.match(reasons.get('dsh-client-ui-layout/src/client/theme-presenter.ts') ?? '',
    /ADMITTED \(cross-source theme writes, paired Swift WKWebView evidence 2026-12-01\)/)
})

test('no vendor entry keeps a real-machine/A-B debt after the cleanup', () => {
  const debts = VENDOR_PATCHES.filter(patch =>
    /stays owed|A\/B protocol \(before release\)|must be recorded here|has not been recorded|ADMITTED BY WAIVER|waiv|仍欠|实机|A\/B 前置/.test(patch.reason))
  assert.deepEqual(debts.map(patch => patch.vendorFile), [])
})
