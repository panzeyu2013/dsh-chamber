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
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const PATCHES = read('../../scripts/vendor-patches.mjs')

const CANDIDATES = [
  // 打开期折叠编辑组（第二类第二形态）同样按整条目 pending 处理（组级排除无构建期机制）。
  'dsh-client-ui-conversation/src/client/conversation/assembly.ts',
  'dsh-client-shortcuts/src/client/dom.ts',
  'dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx',
  'dsh-client-ui-primitives/src/markdown/MarkdownText.tsx',
  'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx',
]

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
