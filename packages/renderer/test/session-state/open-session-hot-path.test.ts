/**
 * 同源热开的 openIntent 合并（C3）：目标就是屏上壳**且该壳已 settle**时跳过 arm/release，
 * 避免 App 两次 render + 两次全 fleet derive；跨源/冷 boot 仍走完整 intent（投影门 + 揭示门）。
 * 冷 boot 门是必需的：view store 初值 painted 就是 initial，只判 painted 会在 boot 期丢 intent。
 * 源码文本锁（plain node，无 DOM）。Run directly: node test/session-state/open-session-hot-path.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const APP = read('../../src/App.tsx')
const INTENT = read('../../../dsh-chamber-client-core/src/open-intent.ts')

test('a ready presentation skips the intent round-trip, a cold or different session keeps it', () => {
  assert.match(APP, /const targetShell = shellStates\[instanceId\]/,
    'the hot path must look at the target shell state')
  assert.match(APP, /const hotOpen = viewStore\.getSnapshot\(\)\.painted === instanceId[\s\S]{0,120}?isSettledShellState\(targetShell\)/,
    'the hot path must require a SETTLED shell (boot keeps the full intent)')
  assert.match(APP, /const revealSession = nativeSidebar && !hotOpen \? sessionId : undefined/,
    'a Swift cross-source open keeps its session identity even while the shell is cold')
  assert.match(APP, /const readySurface = revealSession !== undefined && targetShell\?\.booted === true\s+&& getOpenIntentsSnapshot\(\)\[instanceId\] === undefined\s+&& factsStore\.getSnapshot\(\)\.runtime\[instanceId\]\?\.current === sessionId \? findInstanceView\(instanceId\) : null/,
    'the fast path requires a booted shell, the matching runtime selection, and no outstanding open')
  assert.match(APP, /const paintReady = readySurface !== null && isSessionPresentationReady\(readySurface, sessionId\)/,
    'the fast path also requires the requested body in the target shell')
  assert.match(APP, /const intentOwner = hotOpen \|\| paintReady \? undefined : armOpenIntent\(instanceId, sessionId\)/,
    'a hot open must not arm the page-wide intent')
  assert.match(APP, /if \(intentOwner !== undefined\) releaseOpenIntent\(instanceId, intentOwner\)/,
    'a hot open must not release an intent it never armed')
  assert.match(APP, /if \(intentOwner === undefined\) stepCompletionArmFor\(instanceId\)/,
    'a hot open emits no openIntents edge, so it must step the read arm explicitly')
  assert.match(APP, /shellStates, stepCompletionArmFor\]\)/,
    'openSession must depend on the settled shell state and the completion step')
  // intent 仍是跨源/冷 boot 的唯一门：热开分支只跳过它的读写，不删除契约本身。
  assert.match(INTENT, /export function armOpenIntent\(sourceId: string, sessionId: string\): symbol/)
  assert.match(INTENT, /export function shouldHoldViewVeil\(opts: \{/)
})

test('the hot-open shortcut never skips the real open or bypasses the settled gate', () => {
  const start = APP.indexOf('const targetShell = shellStates[instanceId]')
  assert.ok(start >= 0, 'the hot-path predicate must exist')
  const tryAt = APP.indexOf('try {', start)
  const finallyAt = APP.indexOf('} finally {', tryAt)
  assert.ok(tryAt > start && finallyAt > tryAt, 'the hot path keeps a try/finally around the open')
  const body = APP.slice(tryAt, finallyAt)
  assert.match(body, /selectView\(instanceId, undefined, paintReady, revealSession\)/, 'the hot path still selects the view')
  assert.match(body, /await openInstanceSession\(instanceId, sessionId\)/, 'the hot path still opens the session')
  assert.equal(body.includes('return'), false, 'no early return may bypass the open')
})

test('an open rejection can end only its own withheld reveal', () => {
  assert.match(APP, /openingView = viewStore\.getSnapshot\(\)\s+await openInstanceSession\(instanceId, sessionId\)/)
  assert.match(APP, /if \(openingView\?\.active === instanceId && openingView\.revealSession === sessionId\s+&& attempt === openAttemptRef\.current && viewStore\.getSnapshot\(\) === openingView\) \{\s+viewStore\.select\(openingView\.painted\)/)
})
