import { readServerSection } from '../support/server-section-source.ts'
/**
 * 置顶渲染分区（Phase 4，选项1）：上游 `sectionMembers` 语义的纯函数 + 工作区/树/flat
 * 三处接线锁 + 集合出处门（pinSetKnown）的聚合与发布签名锁。
 * Run directly: node test/session-rows/pin-partition.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { serversProjectionSignature } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { server } from '../support/derive-fixtures.ts'
import { flatAccountKey } from '@dsh-chamber/dsh-chamber-client-core/flat-account'
import { partitionPinnedSessions, resolvePinnedOrder, savedPinOrder } from '@dsh-chamber/dsh-chamber-client-core/pin-partition'
import type { ChamberSidebarViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import { movePinnedSessionInPlacement } from '../../src/client/sidebar-root-drag.ts'

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const SECTION = readServerSection(read)
const ORDER = read('../../src/client/server-section-order.ts')
const SEARCH = read('../../src/client/ServerSectionSearch.tsx')
const SERVERS = read('../../../../packages/renderer/src/host/servers.ts')

const row = (id: string, extra: Record<string, unknown> = {}): { id: string } & Record<string, unknown> => ({ id, ...extra })

test('the pinned block leads its account: blank first, then pinned, then the rest (each order preserved)', () => {
  const rows = [row('a'), row('b'), row('c'), row('blank', { blank: true }), row('d')]
  const pinnedIds = new Set(['c', 'a'])
  // 无 pinOrder：块内保持传入顺序（updated 模式的语义）。
  assert.deepEqual(partitionPinnedSessions(rows, { pinnedIds }).map(r => r.id), ['blank', 'a', 'c', 'b', 'd'])
  // manual：块内按宿主「最近置顶在前」。
  assert.deepEqual(partitionPinnedSessions(rows, { pinnedIds, pinOrder: ['c', 'a'] }).map(r => r.id), ['blank', 'c', 'a', 'b', 'd'])
  // 归档行不算置顶（即便 id 在集合里，derive 也从不给归档行 pinned 标记）。
  assert.deepEqual(
    partitionPinnedSessions([row('a'), row('x', { archived: true })], { pinnedIds: new Set(['a', 'x']) }).map(r => r.id),
    ['a', 'x'],
  )
  // 集合未知：不宣称任何置顶（无置顶块），但 blank 占位行照上游无条件提前；返回副本而非同一引用。
  const unknown = partitionPinnedSessions(rows)
  assert.deepEqual(unknown.map(r => r.id), ['blank', 'a', 'b', 'c', 'd'])
  assert.notEqual(unknown, rows)
  // 已知但为空的集合：不宣称任何置顶，但 blank 占位行仍提前（上游 sectionMembers 无条件）。
  assert.deepEqual(partitionPinnedSessions(rows, { pinnedIds: new Set() }).map(r => r.id),
    ['blank', 'a', 'b', 'c', 'd'])
})

test('an id missing from pinOrder keeps its relative position after the ranked ones (stable sort)', () => {
  const rows = [row('a'), row('b'), row('c')]
  assert.deepEqual(
    partitionPinnedSessions(rows, { pinnedIds: new Set(['a', 'b', 'c']), pinOrder: ['c'] }).map(r => r.id),
    ['c', 'a', 'b'],
  )
})

test('local pinned ordering tolerates new and removed host pins', () => {
  assert.deepEqual(resolvePinnedOrder(['new', 'a', 'b'], ['b', 'removed', 'a', 'b']), ['new', 'b', 'a'])
  assert.deepEqual(resolvePinnedOrder(['b', 'a'], undefined), ['b', 'a'])
})

test('a pin drag updates only its placement, including checkout and flat placements', () => {
  const server = { id: 'local', pinnedSessionIds: ['a1', 'a2', 'b1', 'b2', 'c1', 'c2'] }
  const flat = flatAccountKey(server.id)
  const prefs: ChamberSidebarViewPrefs = {
    v: 1, folded: {}, ungroupedOrder: {}, seenSources: [], orderBy: { local: 'updated' },
    updatedOrder: { 'local/A': ['a1', 'c2', 'a2', 'c1'], 'local/B': ['b2', 'b1'], [flat]: ['b2', 'a1', 'b1', 'a2', 'c2', 'c1'] },
  }
  const move = (current: ChamberSidebarViewPrefs, placementId: string, accountKey: string,
    members: string[], sessionId: string, after: string, inFlat = false): ChamberSidebarViewPrefs =>
    movePinnedSessionInPlacement(current, server, { placementId, accountKey, sessionId, flat: inFlat },
      { id: after, half: 'after' }, members)

  const grouped = move(prefs, 'A', 'A', ['a1', 'a2'], 'a1', 'a2')
  assert.deepEqual(grouped.pinnedOrder, { 'local/A': ['a2', 'a1'] })
  assert.equal(savedPinOrder(grouped.pinnedOrder, 'local', 'local/B'), undefined, 'B keeps its activity order')
  assert.equal(savedPinOrder(grouped.pinnedOrder, 'local', flat), undefined, 'flat keeps its activity order')

  const checkout = move(grouped, 'checkout', 'A', ['c1', 'c2'], 'c2', 'c1')
  assert.deepEqual(checkout.pinnedOrder, { 'local/A': ['a2', 'a1'], 'local/checkout': ['c1', 'c2'] })
  const flattened = move(checkout, '', '', server.pinnedSessionIds, 'b2', 'a1', true)
  assert.deepEqual(flattened.pinnedOrder, { ...checkout.pinnedOrder, [flat]: ['a1', 'b2', 'b1', 'a2', 'c2', 'c1'] })

  const legacy = { ...prefs, pinnedOrder: { local: ['b2', 'b1', 'a1', 'a2', 'c1', 'c2'] } }
  const migrated = move(legacy, 'A', 'A', ['a1', 'a2'], 'a1', 'a2')
  assert.deepEqual(savedPinOrder(migrated.pinnedOrder, 'local', 'local/A'), ['a2', 'a1'])
  assert.deepEqual(savedPinOrder(migrated.pinnedOrder, 'local', 'local/B'), legacy.pinnedOrder.local)
})

test('the section applies the partition to every mode: workspace, tree and flat (source lock)', () => {
  assert.ok(ORDER.includes('const hostPins = pinSetKnown === true ? pinnedSessionIds : undefined'),
    'the host pin array is the block-order source, gated on the provenance flag')
  assert.ok(ORDER.includes('const pinnedIds = hostPins === undefined ? undefined : new Set(hostPins)'))
  assert.ok(ORDER.includes('const sessionsOf = (workspace: ChamberServerWorkspace)'),
    'the raw mode order stays its own function; the partition is layered on top')
  assert.ok(/const ordered = partition\(\s*stored === undefined \? wire : orderUngroupedSessions\(wire, stored\),\s+id \+ '\/' \+ workspace\.id,?\s*\)/u.test(ORDER),
    'workspace and tree modes consume the partitioned order through sessionsOf')
  assert.ok(ORDER.includes('partition(flatOrder === undefined ? flatMembers : orderUngroupedSessions(flatMembers, flatOrder), flatKey)'),
    'the flat account is partitioned under its own key')
  assert.equal(ORDER.includes('reconciledSessionOrder'), false,
    'the stored-order replay is single-sourced in orderUngroupedSessions')
  assert.match(ORDER, /return partitionPinnedSessions\(sessions, \{ pinnedIds, pinOrder \}\)/)
  assert.match(SECTION, /const sessions = flatAccount \? flatSessions : sessionsOf\(workspace\)/)
  assert.equal(SEARCH.includes('partitionPinnedSessions'), false, 'search results are never pin-partitioned (upstream rule)')
})

test('a pin set or provenance change moves the publish gate independently of the displayed rows', () => {
  assert.ok(SERVERS.includes('aggregate.pinnedSessionIds.map(String)')
    && SERVERS.includes('pinSetKnown: aggregate.pinSetKnown === true'),
    'the renderer projects the host pin set with its provenance gate')
  const signature = (pinSetKnown: boolean, pinnedSessionIds: string[]) =>
    serversProjectionSignature([server('source', { pinSetKnown, pinnedSessionIds })])
  assert.notEqual(signature(true, []), signature(true, ['s1']))
  assert.notEqual(signature(false, []), signature(true, []))
})
