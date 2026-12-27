import { readServerSection } from '../support/server-section-source.ts'
/**
 * PR2 derived checkout rows (design 08 §3.2-§3.3): the sidebar's read surface.
 *
 * Behaviour locks (the pure helpers the shell renders and drags with) plus
 * source locks for the wiring a plain-node test cannot render: the row owns no
 * kebab/rename, its header folds like the old worktree row (the main fold still
 * hides the whole family), the Git occupant mounts with the SOURCE workspace id and the
 * checkout display identity, and the drag commit persists into `checkoutOrder`
 * (view-prefs) instead of the host order.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { deriveServerWorkspaces, nextServerOrder } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { checkoutOrderKey } from '@dsh-chamber/dsh-chamber-client-core/checkout-placement'
import { hiddenByMainWorkspaceFold, type RepoGitLayout } from '@dsh-chamber/dsh-chamber-client-core/workspace-git-flags'
import { workspaceTreeDepths, workspaceTreeParents } from '@dsh-chamber/dsh-chamber-client-core/workspace-tree'
import type { ChamberServerWorkspace, InstanceSnapshot } from '@dsh-chamber/dsh-chamber-client-core'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import {
  applyCheckoutOrder, checkoutBranchOf, checkoutPathOf,
  checkoutRowFacts, derivedCheckoutFlag, insertCheckoutRows, isCheckoutRow, isRealWorkspaceRow,
  sessionFullOrder, workspaceFlagOf,
} from '../../src/client/checkout-row.ts'
import { orderWithOverride, orderWorkspaceRows } from '../../src/client/sidebar-context.ts'

const read = (rel: string): string => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'))
const SECTION = readServerSection(read)
const ORDER = read('../../src/client/server-section-order.ts')
const DRAG = read('../../src/client/sidebar-root-drag.ts')
const ROOT = read('../../src/client/SidebarRoot.tsx')
const CONTEXT = read('../../src/client/sidebar-context.ts')
const CSS = read('../../src/client/sidebar-chamber.module.css')
const CHECKOUT = read('../../src/client/checkout-row.ts')

const MAIN_PATH = '/repo/app'
const CHECKOUT_A = `${MAIN_PATH}/.agents/worktrees/feat-a`
const CHECKOUT_B = `${MAIN_PATH}/.agents/worktrees/feat-b`

/** One unregistered worktree layout row (PR2 requires path/locked). */
function layoutEntry(path: string, overrides: Partial<RepoGitLayout['unregistered'][number]> = {}) {
  return {
    name: path.slice(path.lastIndexOf('/') + 1),
    worktreeId: `wt:${path}`,
    path,
    branch: path.slice(path.lastIndexOf('/') + 1),
    status: 'ready' as const,
    headState: 'branch' as const,
    attention: [],
    dirty: false,
    locked: false,
    head: 'abc123',
    ...overrides,
  }
}

function layouts(entries: ReturnType<typeof layoutEntry>[] = [layoutEntry(CHECKOUT_A)]): RepoGitLayout[] {
  return [{ repoKey: 'repo-a', mainWorkspaceId: 'w-main', unregistered: entries }]
}

/** Snapshot: one main checkout with two sessions, one of them entered a worktree. */
function snapshot(): InstanceSnapshot {
  return {
    workspaces: [{
      workspaceId: 'w-main', path: MAIN_PATH, title: 'app', sessionIds: ['s1', 's2'], createdAt: '', updatedAt: '',
    }],
    sessions: [
      { sessionId: 's1', title: 'One', displayTitle: 'One', running: false, blank: false, cwd: MAIN_PATH, updatedAt: 5 },
      { sessionId: 's2', title: 'Two', displayTitle: 'Two', running: false, blank: false, cwd: MAIN_PATH, workingDirectory: CHECKOUT_A, updatedAt: 6 },
    ],
    archivedSessionIds: [],
  }
}

function derived(): ChamberServerWorkspace[] {
  return deriveServerWorkspaces(snapshot(), 'local', '', undefined, 1_000, 'default', layouts(), 1)
}

const checkoutRow = (rows: readonly ChamberServerWorkspace[], path = CHECKOUT_A): ChamberServerWorkspace | undefined =>
  rows.find(row => isCheckoutRow(row) && checkoutPathOf(row) === path)

test('the derive emits a checkout row per unregistered worktree, right after its main, with placement', () => {
  const rows = derived()
  assert.equal(rows[0]?.id, 'w-main', 'the main row keeps its position')
  assert.equal(isCheckoutRow(rows[0]!), false, 'the main is a host workspace row')
  const row = checkoutRow(rows)
  assert.ok(row !== undefined, 'the unregistered worktree is a row')
  assert.equal(row.kind, 'checkout')
  assert.equal(row.path, CHECKOUT_A)
  assert.equal(row.familyMainId, 'w-main')
  assert.equal(row.repoKey, 'repo-a')
  assert.notEqual(row.synthetic, true, 'a checkout row is never the synthetic cwd fallback')
  assert.deepEqual(row.sessions.map(session => session.id), ['s2'], 'the entered session is placed here')
  assert.deepEqual(rows[0]?.sessions.map(session => session.id), ['s1'], 'the main row keeps only unplaced members')
  assert.deepEqual(rows[0]?.allSessionIds, ['s1', 's2'], 'the main row carries the PRE-placement membership order')
  assert.equal(rows.indexOf(row!), 1, 'the checkout row sits right after its main (host order untouched)')
})

test('an override never floats a checkout row above its family: it rides the main block', () => {
  const rows = derived()
  const other: ChamberServerWorkspace = { id: 'w-other', title: 'other', path: '/repo/other', sessions: [] }
  // Display order: main (+ checkout), other. A drag override that knows only the
  // real ids would PREPEND the unknown checkout id in orderWithOverride.
  const ordered = orderWorkspaceRows('local', [...rows, other], ['w-other', 'w-main'], undefined)
  assert.deepEqual(ordered.map(row => row.id), ['w-other', 'w-main', checkoutRow(rows)!.id],
    'the checkout row follows its main after the family move')
  assert.deepEqual(ordered.filter(row => isRealWorkspaceRow(row)).map(row => row.id), ['w-other', 'w-main'],
    'the host rows carry the override order')
})

test('override and checkout placement read each identity a bounded number of times', () => {
  let reads = 0
  const count = 200
  const real = Array.from({ length: count }, (_, i) => ({
    get id() { reads++; return 'w-' + i },
    title: 'workspace',
    sessions: [],
  }))
  const ids = real.map(row => row.id).reverse()
  const sample = checkoutRow(derived())!
  const worktrees = ids.map(id => ({ ...sample, familyMainId: id, id: 'child-' + id }))
  reads = 0
  const result = orderWorkspaceRows('local', [...real, ...worktrees], ids, undefined)
  assert.deepEqual(result.map(row => row.id), ids.flatMap(id => [id, 'child-' + id]))
  assert.ok(reads <= count * 5, 'the drag and family passes must scale with their input, got ' + reads)
})

test('transient ordering preserves new rows and the first known match, and orphans remain visible', () => {
  const first = { id: 'a' }
  const items = [first, { id: 'b' }, { id: 'a' }, { id: 'new' }]
  const ordered = orderWithOverride(items, ['gone', 'b', 'a', 'b'], item => item.id)
  assert.deepEqual(ordered.map(item => item.id), ['new', 'b', 'a'])
  assert.equal(ordered[2], first)
  const orphan = { ...checkoutRow(derived())!, familyMainId: 'gone' }
  const main = { id: 'b', title: 'B', sessions: [] }
  assert.deepEqual(insertCheckoutRows('local', [main], [orphan], undefined), [main, orphan])
})

test('the checkout sub-order applies inside the family slots only', () => {
  const rows = derived()
  const [main, row] = [rows[0]!, checkoutRow(rows)!]
  const second: ChamberServerWorkspace = { ...row, id: '__checkout__:' + CHECKOUT_B, path: CHECKOUT_B, title: 'feat-b' }
  const family = [row, second]
  const stored = { [checkoutOrderKey('local', MAIN_PATH)]: [CHECKOUT_B, CHECKOUT_A] }
  assert.deepEqual(applyCheckoutOrder('local', family, MAIN_PATH, stored).map(item => item.path), [CHECKOUT_B, CHECKOUT_A])
  assert.deepEqual(applyCheckoutOrder('local', family, MAIN_PATH, undefined).map(item => item.path), [CHECKOUT_A, CHECKOUT_B],
    'no stored order = derive order')
  // insert at the family's slot: the real rows keep their positions.
  const mixed = [main, row, second, { id: 'w-other', title: 'other', path: '/repo/other', sessions: [] }]
  const inserted = insertCheckoutRows('local', [main, mixed[3]!], [row, second], stored)
  assert.deepEqual(inserted.map(item => item.id), [main.id, second.id, row.id, 'w-other'])
})

test('the in-family drag math round-trips: nextServerOrder over canonical paths → checkoutOrder', () => {
  const rows = derived()
  const base = checkoutRow(rows)!
  const paths = [CHECKOUT_A, CHECKOUT_B, '/repo/app/.agents/worktrees/feat-c']
  const family = paths.map((path, index) => ({ ...base, id: `__checkout__:${path}`, path, title: `wt-${String(index)}` }))
  // The commit's pure half (sidebar-root-drag commitCheckoutDrag): the anchor is
  // computed on the RENDERED sub-order of canonical paths, then persisted verbatim.
  const moved = nextServerOrder(paths, paths[2]!, { id: paths[0]!, half: 'before' })
  assert.deepEqual(moved, [paths[2], paths[0], paths[1]], 'moving the last row before the first')
  const stored = { [checkoutOrderKey('local', MAIN_PATH)]: moved! }
  assert.deepEqual(applyCheckoutOrder('local', family, MAIN_PATH, stored).map(row => row.path), moved)
  assert.equal(nextServerOrder(paths, paths[1]!, { id: paths[0]!, half: 'after' }), null,
    'a drop that changes nothing is a no-op (no view-prefs write)')
})

test('a checkout row folds with its main row and inherits the tree level', () => {
  const rows = derived()
  const row = checkoutRow(rows)!
  const flag = workspaceFlagOf('local', row)
  assert.deepEqual(derivedCheckoutFlag(row), { isWorktree: true, isMain: false, mainWorkspaceId: 'w-main', repoKey: 'repo-a' },
    'the derived row synthesizes its own flag (the flags store publishes real rows only)')
  assert.equal(hiddenByMainWorkspaceFold(flag, true, true), true, 'folding the main hides the checkout row')
  assert.equal(hiddenByMainWorkspaceFold(flag, true, false), false, 'a vanished main must not lock the row hidden')
  assert.equal(isCheckoutRow(rows[0]!), false)
  assert.equal(derivedCheckoutFlag(rows[0]), undefined, 'a host workspace never gets a synthesized flag')
  const parents = workspaceTreeParents(
    [rows[0]!, row],
    id => (id === row.id ? 'w-main' : undefined),
  )
  assert.equal(parents.get(row.id), parents.get('w-main'), 'the checkout nests at its main level, never under it')
  assert.equal(workspaceTreeDepths(parents).get(row.id), workspaceTreeDepths(parents).get('w-main'))
})

test('row facts use the published layout branch and fall back to the derived title', () => {
  const row = checkoutRow(derived())!
  assert.equal(checkoutBranchOf('local', row, layouts()), 'feat-a', 'a published layout branch is displayed')
  const missing = layouts([layoutEntry(CHECKOUT_A, { status: 'missing', branch: null })])
  assert.equal(checkoutBranchOf('local', row, missing), undefined, 'a detached/unknown branch falls back to the row title')
  const facts = checkoutRowFacts('local', row, 'feat-a', missing)
  assert.equal(facts.branch, 'feat-a')
  assert.equal(facts.path, CHECKOUT_A, 'the row keeps its canonical path for order/actions')
  // The store fallback path (no layouts argument) reads the published layouts.
  assert.equal(checkoutBranchOf('local', row), undefined, 'the store is empty in this process')
})

test('lookup visits a published worktree layout once and observes the next snapshot', () => {
  const row = checkoutRow(derived())!
  let reads = 0
  const entries = Array.from({ length: 90 }, (_, i) => layoutEntry(CHECKOUT_A + '-' + i))
  const first = layouts()
  Object.defineProperty(first[0]!, 'unregistered', { get() { reads++; return entries } })
  for (const entry of entries) {
    assert.equal(checkoutBranchOf('local', { ...row, path: entry.path }, first), entry.branch)
  }
  assert.equal(reads, 1)
  const changed = layouts([layoutEntry(entries[0]!.path, { branch: 'changed' })])
  assert.equal(checkoutBranchOf('local', { ...row, path: entries[0]!.path }, changed), 'changed')
})

test('the session drag anchor space is the source full order when the family has checkouts', () => {
  const rows = derived()
  assert.deepEqual(sessionFullOrder(rows[0]!), ['s1', 's2'], 'the main row exposes the pre-placement order')
  assert.deepEqual(sessionFullOrder({ id: 'w', title: '', sessions: [{ id: 'x', title: '', displayTitle: 'x' }] }), ['x'],
    'a family without checkouts keeps its own members as the full order')
})

test('the checkout row renders as an action seat row, never as a workspace row', () => {
  // No kebab/rename: the row-action cluster is gated on !checkout, and the
  // double-click rename gate early-returns for a checkout row.
  assert.ok(SECTION.includes('{checkout && (') && SECTION.includes('{!checkout && !workspace.ungrouped && !workspace.synthetic && ('),
    'the host workspace kebab cluster is gated off the checkout row')
  assert.match(SECTION, /const workspaceMenu =\s+checkout[^?]+ \? undefined\s+: sidebarRowMenu/u)
  assert.match(SECTION, /onDoubleClick=\{event => \{[\s\S]*?if \(menuOpen \|\| workspaceMenu === undefined/u,
    'a checkout row never offers the host workspace menu or arms inline rename')
  // The header folds like the old worktree row; the state key is the row's own.
  assert.ok(SECTION.includes('aria-expanded={!folded}'))
  assert.ok(SECTION.includes('const folded = viewPrefs.folded[accountStateKey] === true'))
  assert.ok(SECTION.includes('setWorkspaceFold(server.id, workspace.id, !folded)'), 'the fold toggle is shared')
  assert.ok(SECTION.includes('data-checkout-row={checkout ? \'\' : undefined}'))
  // The Git occupant is the only action surface: it mounts with the SOURCE
  // workspace id plus the display identity, and the host-workspace mount is off.
  assert.ok(SECTION.includes('workspaceId: workspace.familyMainId ?? workspace.id,'))
  assert.ok(SECTION.includes('checkout: {') && SECTION.includes('path: checkoutFacts.path,')
    && SECTION.includes('branch: checkoutFacts.branch,') && SECTION.includes('title: checkoutFacts.title,'),
  'the checkout display identity rides the occurrence context')
  assert.ok(/\{checkout &&\s+checkoutFacts\?\.path !== undefined &&\s+renderWorkspaceGit\(/u.test(SECTION),
    'no path = no seat: a derived row never degrades into a duplicate workspace seat')
  assert.ok(/\{!checkout &&\s+workspace\.ungrouped !== true &&\s+workspace\.synthetic !== true &&\s+renderWorkspaceGit\(/u.test(SECTION),
    'a checkout row never mounts the host-workspace occupant')
  assert.ok(/renderWorkspaceGit\(\s*'sidebar\.workspace\.git',\s+\{ wide \},\s+\{/u.test(SECTION),
    'the occupant receives the column state (the plugin hides itself on the rail)')
  // The row is the tab stop and focus reuses the shared reveal.
  assert.ok(SECTION.includes('(menuOpen || keyboardFocusKey === workspaceKey)'),
    'the shared keyboard reveal state drives the checkout occupant too')
  assert.equal(/data-checkout-row[^{]*\{[^}]*data-git-occupant[^}]*display/u.test(CSS), false,
    'no resident occupant rule: checkout rows reveal on hover like every workspace row')
})

test('the row renders its branch title and uses the shared session window', () => {
  assert.ok(SECTION.includes('checkoutRowFacts(server.id, workspace, workspace.title)'))
  assert.ok(SECTION.includes("checkoutFacts.branch, checkoutFacts.path ?? ''"),
    'the title carries a branch/path tooltip (a checkout row has no hover card)')
  assert.equal(SECTION.includes('data-chamber-checkout-health'), false, 'the in-row health badge is retired')
  assert.doesNotMatch(SECTION, /\bcc\.workspaceCount\b/u, 'workspace headers omit the session total')
  assert.ok(SECTION.includes("t('sessions.expand', { n: hiddenVisibleCount })"),
    'the overflow control still labels how many sessions it can reveal')
  assert.ok(/gitRow\s+\? cc\.foldToggleGit/u.test(SECTION),
    'the header gutter keeps the worktree/checkout branch glyph + chevron swap')
  // The placed sessions use the same account order and
  // the SAME pin partition pipeline as a host row (only the account id is the source's).
  assert.ok(ORDER.includes("const account = id + '/' + (checkoutFamilyMainOf(workspace) ?? workspace.id)"),
    'a checkout row reads the SOURCE session account for its order')
  assert.ok(SECTION.includes('const sessions = flatAccount ? flatSessions : sessionsOf(workspace)'),
    'placed sessions ride one window/pin pipeline (no second row renderer)')
  assert.ok(/const ordered = partition\(\s*stored === undefined \? wire : orderUngroupedSessions\(wire, stored\),\s+id \+ '\/' \+ workspace\.id,?\s*\)/u.test(ORDER),
    'the pin partition is the shared one for every row kind')
})

test('the drag commits the checkout sub-order into view-prefs, blocked across families', () => {
  assert.ok(DRAG.includes('checkoutOrderKey(server.id, main.path)'), 'the key is the core helper (no local spelling)')
  assert.equal(CHECKOUT.includes('__checkout__:'), false, 'the sidebar owns no second key spelling')
  assert.ok(DRAG.includes('if (checkoutFamilyMainOf(target) !== activeDrag.mainId) return'),
    'a drop outside the row family is a no-op (blocked by construction, no marker)')
  assert.ok(DRAG.includes('checkoutOrder: { ...prev.checkoutOrder, [key]: nextOrder }'), 'the order lands in view-prefs')
  assert.ok(DRAG.includes('const nextOrder = nextServerOrder(renderedOrder, activeDrag.path, { id: targetPath, half: over.half })'),
    'the anchor is computed on the rendered sub-order of canonical paths')
  assert.ok(DRAG.includes('sessionFullOrder(workspace)'), 'session drags inside a checkout row anchor on the source full order')
  assert.ok(/if \(\s*!activeDrag\.flat &&\s+\(rowOfSession\(over\.id\) !== activeDrag\.placementId/u.test(DRAG),
    'cross-row session drops are a no-op (the rows share an account)')
  assert.ok(/const activeSessionDrag =\s+sessionDrag !== null/u.test(SECTION) && /&&\s+sessionDrag\.placementId === workspace\.id/u.test(SECTION),
    'the drag marker is keyed on the placement row, not on the account')
  assert.ok(/dragAccountKey=\{\s*checkout \? \(workspace\.familyMainId \?\? workspace\.id\) : workspace\.id\s*\}/u.test(SECTION))
  // The family drag stays wire-only: checkout rows are never in the resolver order.
  assert.ok(SECTION.includes('.filter(workspace => isRealWorkspaceRow(workspace))'))
  assert.ok(DRAG.includes('.filter(isRealWorkspaceRow)'))
})

test('flat renders no checkout row (its sessions ride the flat account)', () => {
  assert.ok(ORDER.includes('const flatMembers = flat ? orderedWorkspaces.flatMap(workspace => workspace.sessions) : []'), 'placed sessions still enter the flat account')
})

test('the checkout row uses the same sidebar drag owner for start, hover and drop', () => {
  assert.ok(ROOT.includes('beginSidebarDrag, hoverSidebarDrag, dropSidebarDrag'))
  assert.ok(CONTEXT.includes('SidebarSectionContextValue extends SidebarDrags'))
  assert.match(SECTION, /beginSidebarDrag\(\s*event,\s+\{ \.\.\.source, kind: 'checkout'/u)
  assert.match(SECTION, /hoverSidebarDrag\(event, checkoutDrag\.dragId, over\)/u)
  assert.match(SECTION, /dropSidebarDrag\(event, checkoutDrag\.dragId, over\)/u)
})
