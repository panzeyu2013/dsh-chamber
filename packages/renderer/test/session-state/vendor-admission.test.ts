/**
 * 发布门（design 09 §3.6）的机械半边：reason 带字面量 ADMISSION PENDING 的条目不得随
 * 发布构建，带记录式 waiver 的条目可以。2026-11-29 维护者裁决：本批 5 条候选（4 条独立
 * 条目 + assembly.ts 的打开期折叠编辑组）以 waiver 随发布出货，同机 A/B 仍欠。只按 reason
 * 文本判定——头注里也有该词，所以计数会被注释满足；逐条按 vendorFile 定位、在「下一条
 * Object.freeze」之前取 reason 窗口断言。
 * 门的 armed 行为不依赖当前登记表：用一份带合成 pending 条目的临时 registry 副本证明它
 * 仍会失败（登记表为空时门恒过也绿 = 弱锁）。
 * Run directly: node test/session-state/vendor-admission.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const PATCHES = read('../../scripts/vendor-patches.mjs')
const GATE = fileURLToPath(new URL('../../../../scripts/gates/checks/verify-vendor-admission.mjs', import.meta.url))
const run = (gate: string, env: Record<string, string>) => spawnSync(process.execPath, [gate], { env: { ...process.env, ...env }, encoding: 'utf8' })

const WAIVED = [
  // 打开期折叠编辑组（第二类第二形态）与 4 条独立候选按整条目随发布（组级排除无构建期机制）。
  'dsh-client-ui-conversation/src/client/conversation/assembly.ts',
  'dsh-client-shortcuts/src/client/dom.ts',
  'dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx',
  'dsh-client-ui-primitives/src/client/markdown/MarkdownText.tsx',
  'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx',
]

test('the release gate decides on the exact env value and the literal marker (behaviour)', () => {
  // 行为锁（不只锁源文本）：advisory 档列出候选清单，release 档按同一集合失败。
  const advisory = run(GATE, { DSH_CHAMBER_RELEASE: '' })
  assert.equal(advisory.status, 0, 'a branch build is advisory-only')
  const listed = /candidate\(s\): (.*)$/m.exec(advisory.stdout)?.[1] ?? ''
  const candidates = listed.split(', ').filter(part => part !== '')
  // 登记表为空是 2026-11-29 waiver 之后的预期状态；新候选进来必须同批更新本锁与 waiver 表。
  assert.deepEqual(candidates, [], 'no entry is ADMISSION PENDING: a new candidate must update this lock')
  const release = run(GATE, { DSH_CHAMBER_RELEASE: '1' })
  assert.equal(release.status, 0, 'with no pending entry the release gate passes')
  // 源侧：门按字面量匹配（别的措辞等于放行），且只有 '1' 切 release 档。
  const gateSource = stripComments(readFileSync(GATE, 'utf8'))
  assert.match(gateSource, /\/ADMISSION PENDING\//, 'the gate greps the literal marker')
  assert.match(gateSource, /DSH_CHAMBER_RELEASE === '1'/, 'release mode is the exact string')
})

test('a pending entry still fails the release gate (armed, synthetic registry)', () => {
  // 真实登记表里已无 pending 条目 ⇒ 必须用合成 registry 证明门仍 armed；否则空表时
  // 「门恒过」也会绿。布局按门的相对 import 保持：<tmp>/scripts/gates/checks/gate.mjs
  // + <tmp>/packages/renderer/scripts/vendor-patches.mjs。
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
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('every waived candidate carries the recorded waiver instead of the pending marker', () => {
  for (const vendorFile of WAIVED) {
    const at = PATCHES.indexOf("vendorFile: '" + vendorFile + "'")
    assert.ok(at >= 0, 'waived entry registered: ' + vendorFile)
    const entry = PATCHES.slice(at, at + 6000)
    const nextEntry = entry.indexOf('Object.freeze({')
    const reasonWindow = nextEntry > 0 ? entry.slice(0, nextEntry) : entry
    assert.match(reasonWindow, /reason: '[^']*ADMITTED BY WAIVER/,
      'candidate must carry the recorded waiver in its own reason: ' + vendorFile)
    assert.match(reasonWindow, /2026-11-29 maintainer ruling/,
      'the waiver names the ruling date: ' + vendorFile)
    assert.doesNotMatch(reasonWindow, /ADMISSION PENDING/,
      'a waived candidate must not keep the pending marker: ' + vendorFile)
  }
})
