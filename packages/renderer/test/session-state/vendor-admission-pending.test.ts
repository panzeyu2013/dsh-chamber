/**
 * 发布门（design 09 §3.6）的机械半边：本批 vendor 候选必须全部保持 ADMISSION PENDING。
 * 只按 reason 文本判定（才是发布门实际 grep 的文本）；不用「文件里出现几次」计数——头注里
 * 也有一次该词，计数会被注释满足。逐条目断言：`VENDOR_PATCHES` 里带 pending 的 5 个
 * vendorFile 各命中一次（4 个本批候选 + assembly.ts 的打开期折叠编辑组）。
 * Run directly: node test/session-state/vendor-admission-pending.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const PATCHES = read('../../scripts/vendor-patches.mjs')

const CANDIDATES = [
  // 打开期折叠编辑组（第二类第二形态）同样按整条目 pending 处理（组级排除无构建期机制）。
  'dsh-client-ui-conversation/src/client/conversation/assembly.ts',
  'dsh-client-shortcuts/src/client/dom.ts',
  'dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx',
  'dsh-client-ui-primitives/src/client/markdown/MarkdownText.tsx',
  'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx',
]

test('the release gate decides on the exact env value and the literal marker (behaviour)', () => {
  // 行为锁（不只锁源文本）：release 档必须真的非零退出，分支构建必须 advisory-only，
  // 且只有字面量 '1' 才切档（'true'/'yes' 保持 advisory——否则发布门会静默放行）。
  const gate = fileURLToPath(new URL('../../../../scripts/gates/checks/verify-vendor-admission.mjs', import.meta.url))
  const run = (env: Record<string, string>) => spawnSync(process.execPath, [gate], { env: { ...process.env, ...env }, encoding: 'utf8' })
  // advisory 档打印候选清单（单一事实来源）：release 档必须按同一集合失败。
  const advisory = run({ DSH_CHAMBER_RELEASE: '' })
  assert.equal(advisory.status, 0, 'a branch build is advisory-only')
  const listed = /candidate\(s\): (.*)$/m.exec(advisory.stdout)?.[1] ?? ''
  const candidates = listed.split(', ').filter(part => part !== '')
  const release = run({ DSH_CHAMBER_RELEASE: '1' })
  if (candidates.length > 0) {
    assert.notEqual(release.status, 0, 'a pending entry must fail the release gate')
    assert.match(release.stderr, /ADMISSION PENDING patch\(es\) must not ride a release build/)
    for (const vendorFile of candidates) {
      assert.ok(release.stderr.includes(vendorFile), 'the failing entry is named in the gate output: ' + vendorFile)
    }
  } else {
    // 当前候选表非空（见下方 CANDIDATES 锁）：空分支一旦被走到，说明候选全被准入——此时必须
    // 同步更新本锁，否则行为锁会退化成只验 advisory（门恒过也绿）。
    assert.ok(candidates.length > 0, 'the gate lists no pending candidate: update this lock when the last one is admitted')
    assert.equal(release.status, 0, 'with no pending entry the release gate passes')
  }
  const truthy = run({ DSH_CHAMBER_RELEASE: 'true' })
  assert.equal(truthy.status, 0, 'only the literal "1" selects release mode')
  // 源侧：门按字面量匹配（别的措辞等于放行）。
  const gateSource = stripComments(readFileSync(gate, 'utf8'))
  assert.match(gateSource, /\/ADMISSION PENDING\//, 'the gate greps the literal marker')
  assert.match(gateSource, /DSH_CHAMBER_RELEASE === '1'/, 'release mode is the exact string')
})

test('every candidate entry carries ADMISSION PENDING in its own reason (release gate stays armed)', () => {
  for (const vendorFile of CANDIDATES) {
    const at = PATCHES.indexOf("vendorFile: '" + vendorFile + "'")
    assert.ok(at >= 0, 'candidate entry registered: ' + vendorFile)
    const entry = PATCHES.slice(at, at + 6000)
    const nextEntry = entry.indexOf('Object.freeze({')
    const reasonWindow = nextEntry > 0 ? entry.slice(0, nextEntry) : entry
    assert.match(reasonWindow, /reason: '[^']*ADMISSION PENDING/,
      'candidate must stay ADMISSION PENDING until its same-machine A/B is recorded: ' + vendorFile)
  }
})
