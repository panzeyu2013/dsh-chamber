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
const OPEN = read('../../src/app-hooks/use-session-navigation.ts')
const INTENT = read('../../../dsh-chamber-client-core/src/open-intent.ts')

test('a ready presentation skips the intent round-trip, a cold or different session keeps it', () => {
  assert.match(OPEN, /const targetShell = shellStates\[sourceId\]/,
    'the hot path must look at the target shell state')
  assert.match(OPEN, /const hotOpen = viewStore\.getSnapshot\(\)\.painted === sourceId && isSettledShellState\(targetShell\)/,
    'the hot path must require a SETTLED shell (boot keeps the full intent)')
  assert.match(OPEN, /const revealSession = swiftSidebar && !hotOpen \? sessionId : undefined/,
    'a Swift cross-source open keeps its session identity even while the shell is cold')
  assert.match(OPEN, /const readySurface =\s+revealSession !== undefined &&\s+targetShell\?\.booted === true &&\s+isCurrent\(\)\s+&&\s+getOpenIntentsSnapshot\(\)\[sourceId\] === undefined\s+\? findInstanceView\(sourceId\)\s+: null/,
    'the fast path requires a booted shell, the matching runtime selection, and no outstanding open')
  assert.match(OPEN, /const mode = sessionRevealMode\(targetShell, deferrals\.current\.get\(sourceId\)\)/,
    'a fast return to the current session still observes disconnection and link state')
  assert.match(OPEN, /const paintReady =\s+readySurface !== null && readTargetPresentation\(readySurface, sourceId, sessionId, mode\) === 'ready'/,
    'the fast path and delayed reveal require the same proof of retained history')
  assert.match(OPEN, /const intentOwner = hotOpen \|\| paintReady \? undefined : armOpenIntent\(sourceId, sessionId, signal\)/,
    'a hot open must not arm the page-wide intent')
  assert.match(OPEN, /if \(intentOwner !== undefined\) releaseOpenIntent\(sourceId, intentOwner\)/,
    'a hot open must not release an intent it never armed')
  assert.match(OPEN, /if \(owns\(\) && intentOwner === undefined\) stepCompletionArmFor\(sourceId\)/,
    'a hot open emits no openIntents edge, so it must step the read arm explicitly')
  // intent 仍是跨源/冷 boot 的唯一门：热开分支只跳过它的读写，不删除契约本身。
  assert.match(INTENT, /export function armOpenIntent\(sourceId: string, sessionId: string, signal\?: AbortSignal\): symbol/)
  assert.match(INTENT, /export function shouldHoldViewVeil\(opts: \{/)
})

test('sidebar feedback and dispatch start from the same click, and presentation completes separately', () => {
  assert.match(OPEN, /const signal = beginSessionNavigation\(\s*showPendingSelection \? \{ sourceId, sourceFingerprint: owner\.fingerprint, sessionId \}/)
  const begin = OPEN.indexOf('const signal = beginSessionNavigation')
  const select = OPEN.indexOf('selectView(sourceId, { signal, paintReady, sessionReveal })', begin)
  const dispatch = OPEN.indexOf('await openInstanceSession(sourceId, sessionId, signal)', select)
  const presented = OPEN.indexOf('await waitForPresentation(signal, deadline)', dispatch)
  assert.ok(0 <= begin && begin < select && select < dispatch && dispatch < presented)
  assert.doesNotMatch(OPEN.slice(begin, dispatch), /\bawait\b/)
})

test('an open rejection can end only its own withheld reveal', () => {
  assert.match(OPEN, /const owns = \(\) => !signal\.aborted && lifecycles\.owns\(owner\)/)
  assert.match(OPEN, /const revealSignal = view\.sessionReveal\?\.signal\s+if \(revealSignal === signal \|\| \(revealSignal\?\.aborted && getSessionSelection\(\) === undefined\)\) \{\s+viewStore\.select\(view\.painted\)/)
  assert.match(OPEN, /catch \(error\) \{\s+if \(!owns\(\)\) return\s+restorePainted\(\)\s+cancelSessionNavigation\(signal\)/)
})
