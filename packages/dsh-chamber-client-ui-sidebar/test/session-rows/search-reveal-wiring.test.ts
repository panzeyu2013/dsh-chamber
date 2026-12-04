/**
 * P1-3 wiring locks: click order, painted+owning gate, row scroll/focus/ack,
 * failure clear. Plain node source locks (the package has no DOM runtime).
 * Run: node test/session-rows/search-reveal-wiring.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { shouldSkipSidebarScrollRestore } from '../../../renderer/src/sidebar-scroll-sync.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const SEARCH = read('../../src/client/ServerSectionSearch.tsx')
const ROWS = read('../../src/client/ServerSectionRows.tsx')
const REVEAL = read('../../src/client/use-server-section-reveal.ts')
const CORE = read('../../../dsh-chamber-client-core/src/search-reveal.ts')
const VIEW_SELECTION = read('../../../renderer/src/app-hooks/use-view-selection.ts')
const OPEN = read('../../src/client/sidebar-root-open-outcomes.ts')
const SECTION = read('../../src/client/ServerSection.tsx')

test('click order is request -> clear -> open; keyboard activates focus', () => {
  const request = SEARCH.indexOf('requestSearchReveal(server.id, item.sessionId, event.detail === 0)')
  const clear = SEARCH.indexOf('clearSearch(server.id)', request)
  const open = SEARCH.indexOf('openSession(server.id, item.sessionId)', clear)
  assert.ok(request !== -1 && clear > request && open > clear,
    'search result click must request reveal, clear the shared state, then open')
  assert.match(SEARCH, /event\.detail === 0/)
  assert.match(SEARCH, /if \(target === undefined\) \{[\s\S]*?openSession\(server.id, item.sessionId\)\n\s*return/)
})

test('reveal is painted+owning gated and expands folds without immediate ack', () => {
  assert.match(REVEAL, /const ownReveal = painted && server\.id === chamberInstanceId \? reveal : undefined/)
  assert.match(REVEAL, /const revealSessionId = ownReveal\?\.sessionId/)
  assert.match(REVEAL, /useSidebarPainted\(\)/)
  assert.match(REVEAL, /server\.id === chamberInstanceId/)
  assert.match(REVEAL, /revealFoldTargets\(server, revealSessionId, treeParents\)/)
  assert.match(REVEAL, /if \(targets === undefined\) return/)
  assert.match(CORE, /SEARCH_REVEAL_MAX_AGE_MS = 120_000/)
  assert.match(CORE, /setTimeout\(\(\) => \{/)
})

test('row scrolls nearest, focuses only on keyboard, then acknowledges', () => {
  assert.match(ROWS, /if \(!reveal\) return/)
  assert.match(ROWS, /row\.scrollIntoView\(\{ block: 'nearest' \}\)/)
  assert.match(ROWS, /if \(revealFocus\) row\.focus\(\{ preventScroll: true \}\)/)
  assert.match(ROWS, /acknowledgeSearchReveal\(sourceId, session\.id\)/)
  assert.match(ROWS, /tabIndex: 0/)
})

test('open failure clears the pending reveal', () => {
  assert.match(OPEN, /clearSearchReveal\(sourceId, sessionId\)/)
})

test('the section exposes the reveal to the row window and rows', () => {
  assert.match(SECTION, /const revealIndex = revealSessionId === undefined\s+\? -1\s+: sessions\.findIndex\(session => session\.id === revealSessionId\) - leadingBlank/)
  assert.match(SECTION, /const requiredAttentionIndex = Math\.max\(revealIndex, windowAttention\.get\(workspace\.id\) \?\? -1\)/)
  assert.match(SECTION, /revealSessionId=\{revealSessionId\}/)
  assert.match(SECTION, /revealFocus=\{revealFocus\}/)
  assert.match(SECTION, /attentionIndex: attentionFloor/)
})

test('collapse ignores the historical reveal floor and resets it', () => {
  assert.match(SECTION, /sessionRowDisclosure\(\{[^}]*attentionIndex: requiredAttentionIndex/)
  assert.match(SECTION, /if \(allRowsVisible\) delete sessionAttentionFloorRef\.current\[accountStateKey\]/)
  assert.match(SECTION, /aria-expanded=\{allRowsVisible\}/)
})

test('a pending reveal owns the incoming scroll instead of the outgoing anchor', () => {
  assert.match(VIEW_SELECTION, /shouldSkipSidebarScrollRestore\(viewId, view\.painted, getSearchReveal\(viewId\) !== undefined\)/)
  assert.equal(shouldSkipSidebarScrollRestore('a', 'a', false), true)
  assert.equal(shouldSkipSidebarScrollRestore('b', 'a', true), true)
  assert.equal(shouldSkipSidebarScrollRestore('b', 'a', false), false)
})
