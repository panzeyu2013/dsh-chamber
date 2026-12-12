/**
 * 行为/接线锁：置顶拖放门与 blank 落半归一、拖拽看门狗、待办区归档排除、
 * sessionFacts 发布签名、提升簿记保留、焦点归还、归档悬停卡、普通警示 role/断连门、flat 哨兵键
 * 与视图键、git flags 订阅、ctx 覆盖与稳定包装、工作区账号裁剪。每条都对应一条既有行为/接线锁。
 * Run directly: node test/session-rows/session-row-regressions.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { flatAccountKey } from '@dsh-chamber/dsh-chamber-client-core/flat-account'
import { serversProjectionSignature } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { partitionPinnedSessions } from '@dsh-chamber/dsh-chamber-client-core/pin-partition'
import { sessionHoverStatuses } from '../../src/client/session-hover-status.ts'
import { server as aggregate } from '../support/derive-fixtures.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const ROOT = read('../../src/client/SidebarRoot.tsx')
const CTX = read('../../src/client/sidebar-context.ts')
const SECTION = read('../../src/client/ServerSection.tsx')
const ORDER = read('../../src/client/server-section-order.ts')
const REVEAL = read('../../src/client/use-server-section-reveal.ts')
const ROWS = read('../../src/client/ServerSectionRows.tsx')
const SEARCH = read('../../src/client/ServerSectionSearch.tsx')
const DRAG = read('../../src/client/sidebar-root-drag.ts')
const PROJ = read('../../src/client/sidebar-root-projection.ts')
const NOTICES = read('../../src/client/sidebar-root-notices.ts')
const VP = read('../../../../packages/dsh-chamber-client-core/src/view-prefs.ts')

test('flat updated account uses the NUL sentinel (never the colliding __flat__ key)', () => {
  assert.equal(flatAccountKey('srv'), 'srv/\u0000flat')
  assert.notEqual(flatAccountKey('srv'), 'srv/__flat__')
  assert.ok(ORDER.includes('const flatKey = flatAccountKey(id)'))
  assert.equal(SECTION.includes('`${server.id}/${FLAT_ACCOUNT_KEY}`'), false, 'no collision-prone account key in the render')
  assert.ok(PROJ.includes('flatAccountKey(server.id)') && DRAG.includes('flatAccountKey(server.id)'))
})

test('flat pseudo-account view state is namespaced apart from a real __flat__ workspace', () => {
  assert.ok(SECTION.includes('const accountStateKey = flatAccount ? flatAccountKey(server.id) : workspaceKey'))
  assert.ok(SECTION.includes('viewPrefs.folded[accountStateKey] === true'))
  assert.ok(SECTION.includes('sessionDisclosure.expanded[accountStateKey] === true'))
  assert.ok(SECTION.includes('[accountStateKey]: !allRowsVisible'))
})

test('git flags reach the tree memo reactively (subscription + exact dep, painted-gated)', () => {
  // 订阅位：flags 通道不产生新 server 身份，不订阅就冻结到下一次无关渲染。订阅与快照现在
  // 都在 sidebar-painted.ts 的同一个 hook 里（单闸单源）。
  const PAINTED = read('../../src/client/sidebar-painted.ts')
  assert.ok(PAINTED.includes('painted ? subscribeWorkspaceGitFlags : skipSubscription,'),
    'the shared gate subscribes to the git-flags channel while painted')
  // 快照：可见壳读实时版本，隐藏壳读冻结版本 -1；闸的单源是 sidebar-painted.ts 的
  // usePaintedGitFlagsVersion（design 06 §2.5；闸的行为与扩面锁在 row-render-cost.test.ts）。
  assert.ok(REVEAL.includes('const gitFlagsVersion = usePaintedGitFlagsVersion()'),
    'the section reads the version through the shared painted gate')
  // 树 memo 的依赖仍必须含 git flags 版本，否则 flags 变化不重算家族锚点。
  assert.ok(REVEAL.includes('[server.workspaces, server.id, groupByMode, gitFlagsVersion]'),
    'the tree memo must still depend on the git-flags version')
})

test('drag commits stay in their pinned section and blank targets normalize to after', () => {
  assert.ok(ROWS.includes('pinned: session.pinned === true'))
  assert.ok(ROWS.includes('sessionDrag.pinned !== (session.pinned === true)'), 'dragover gate')
  assert.equal((ROWS.match(/session\.blank === true \? 'after' : rowHalf\(event\)/g) ?? []).length, 2,
    'both half sites normalize a blank target to after')
  assert.ok(DRAG.includes('(sourceSession.pinned === true) !== activeDrag.pinned'),
    'the source row is re-read too (a mid-drag pin flip no-ops)')
  assert.ok(DRAG.includes("const half: 'before' | 'after' = targetSession.blank === true ? 'after' : over.half"))
})

test('a rejected session drop also clears drag state before checking the final target', () => {
  const commit = DRAG.slice(DRAG.indexOf('const commitSessionDrag ='), DRAG.indexOf('const commitWorkspaceDrag ='))
  assert.match(commit, /if \(sessionDropCommitted\.current\) return\s+sessionDropCommitted\.current = true\s+setSessionDrag\(null\)/)
  assert.ok(commit.indexOf('setSessionDrag(null)') < commit.indexOf('if (activeDrag.pinned'))
  assert.ok(commit.indexOf('setSessionDrag(null)') < commit.indexOf('if (!activeDrag.flat && (rowOfSession(over.id)'))
})

test('a lost dragend cannot leave the click-suppress flag stuck', () => {
  assert.ok(DRAG.includes('suppressClickRef.current = false'))
  assert.ok(DRAG.includes('const sessionAlive = (drag: SessionDragState): boolean =>')
    && DRAG.includes('!sessionAlive(sessionDrag))'), 'the dragged session itself must be alive, not only its source')
  assert.ok(DRAG.includes('const workspaceAlive = (drag: WorkspaceDragState): boolean =>')
    && DRAG.includes('!workspaceAlive(workspaceDrag))'), 'the dragged workspace itself must be alive')
  // PR2 adds the derived checkout-row drag to the same watchdog (a vanished
  // derived row must drop the suppression flag exactly like a vanished workspace).
  assert.ok(DRAG.includes('}, [servers, sessionDrag, workspaceDrag, checkoutDrag, serverDrag])'))
})

test('archived rows are unopenable, not merely styled', () => {
  assert.match(ROWS, /const activate = \(\): void => \{\s*if \(session\.archived === true\) \{\s*showNotice\(sourceId\)\s*return/u,
    'the shared pointer and keyboard activation guard returns before the open path')
  assert.ok(SEARCH.includes("if (archived) {\n                                      showNotice(server.id)\n                                      return\n                                    }"),
    'the search hit guard must return before openSession')
})

test('the plain warning is an alert and is never created for a disconnected source', () => {
  assert.ok(SECTION.includes('className={cc.archiveNotice} role="alert"'))
  assert.ok(NOTICES.includes('if (!connectedRef.current.has(sourceId)) return'))
  const show = NOTICES.slice(NOTICES.indexOf('const showNotice'))
  assert.ok(show.indexOf('clearTimer(sourceId)') < show.indexOf('setNotices'), 'a re-show clears its previous timer first')
})

test('the focus hand-back records the pre-unmount state before updating it', () => {
  assert.ok(SECTION.includes('const wasMounted = prevSearchCapsuleMounted.current'))
  assert.ok(SECTION.includes('if (wasMounted && !searchCapsuleMounted) capsuleHeldFocus.current = false'))
  assert.equal(SECTION.includes('if (searchCapsuleMounted) capsuleHeldFocus.current = false'), false,
    'the old same-commit wipe must be gone')
})

test('the hover card renders concurrent activity and unread status in upstream order', () => {
  const t = (key: string): string => key
  const session = { running: false }
  const runtime = { sessions: { s1: { running: true, pending: 'question', runningSubagents: 2, completed: true } } } as const
  assert.deepEqual(sessionHoverStatuses(runtime.sessions.s1, session, undefined, t), [
    { state: 'warning', label: 'status.waitingAnswer' },
    { state: 'ongoing', label: 'status.subagentsRunning.other' },
    { state: 'done', label: 'status.unread' },
  ])
  assert.deepEqual(sessionHoverStatuses(undefined, session, undefined, t), [{ state: 'idle', label: 'status.idle' }])
  const failed = aggregate('local', { runtime: { sessions: { s1: { completed: true, failed: true } } } })
  assert.deepEqual(sessionHoverStatuses(failed.runtime?.sessions.s1, session, failed.runtime?.stale, t), [{ state: 'error', label: 'status.failed' }])
})

test('archived hover cards keep live statuses, suppress unread and idle, and append the archive label', () => {
  const t = (key: string): string => key
  const session = { id: 's1', archived: true, running: true }
  const runtime = { sessions: { s1: { running: true, runningSubagents: 1, completed: true } } }
  assert.deepEqual(sessionHoverStatuses(runtime.sessions.s1, session, undefined, t), [
    { state: 'ongoing', label: 'status.running' },
    { state: 'ongoing', label: 'status.subagentsRunning.one' },
  ])
  assert.deepEqual(sessionHoverStatuses(runtime.sessions.s1, session, true, t), [
    { state: 'ongoing', label: 'status.running' },
  ])
  assert.deepEqual(sessionHoverStatuses(undefined, { archived: true }, undefined, t), [])
  assert.match(ROWS, /session\.archived === true && \(\s*<div className=\{clsx\(cc\.hoverStatus, cc\.hoverArchived\)\}>\s*<IconArchiveOutlineRegular size=\{14\} \/>\s*<span>\{workspaceT\('row\.archived'\)\}<\/span>/u)
})

test('updated-mode bookkeeping survives a filter-hidden window (no re-promotion on re-exposure)', () => {
  assert.equal((PROJ.match(/carried\[id\] = ts/g) ?? []).length, 1, 'the carry rule exists once and serves both accounts')
  assert.ok(PROJ.includes('if (!(id in next.updatedAt) && archivedIds.has(id)) carried[id] = ts'),
    'the carry is bounded to ids still in the archive set (no unbounded growth)')
})

test('updated ordering reads the pending window once and checks it when a roster reverts', () => {
  assert.match(PROJ, /if \(!painted \|\| isHidden\(\)\) return\s+const current = getViewPrefs\(\)/u)
  assert.match(PROJ, /const pendingIntent = peekScheduledActivityWrites\(\)\s+for \(const server of changed\)/u)
  assert.equal(PROJ.match(/peekScheduledActivityWrites\(\)/gu)?.length, 1)
  assert.match(PROJ, /if \(!next\.changed && pendingIntent\.updatedOrder\[accountKey\] === undefined\) return undefined/u,
    'a stored A → transient B → stored A transition must replace B while it is still pending')
  assert.match(PROJ, /archivedIds \?\?= new Set/u, 'archive membership is built at most once per affected source')
})

test('the workspace prune only runs on an authoritative, unfolded, unfiltered projection (F1)', () => {
  for (const gate of [
    "if ((prefs.archivedFilter?.[server.id] ?? 'default') !== 'default') continue",
    'if (server.archiveSetKnown !== true) continue',
    'if (server.aggregateReady !== true) continue',
    'if (server.workspaces.some(workspace => workspace.synthetic === true)) continue',
  ]) {
    assert.ok(VP.includes(gate), 'prune gate missing: ' + gate)
  }
})

test('the flat drag baseline is the rendered (override-aware) order, not raw wire order (F3)', () => {
  // PR2: the flat baseline reads the SAME ordering helper as the section render
  // (orderWorkspaceRows: override-aware real rows + family-anchored checkout rows),
  // so the flat account and the flat list cannot drift apart.
  assert.ok(DRAG.includes('orderWorkspaceRows(') && DRAG.includes('workspaceOrderOverride[server.id]'))
  assert.ok(DRAG.includes('const flatWorkspaces = orderWorkspaceRows('))
})

test('a mid-drag pin flip of the SOURCE row is re-read at commit time', () => {
  assert.ok(DRAG.includes('const sourceSession = allSessions.find(candidate => candidate.id === activeDrag.sessionId)'))
  assert.ok(DRAG.includes('(sourceSession.pinned === true) !== activeDrag.pinned'))
})

test('deleted workspaces drop their accounts from persisted prefs', () => {
  assert.ok(VP.includes('const workspaceAccountGone = (key: string): boolean =>'))
  assert.ok(VP.includes('if (key === flatAccountKey(sourceId)) return false'))
  assert.ok(VP.includes('if (workspaceId === UNGROUPED_WORKSPACE_ID) return false'))
  assert.ok(VP.includes('if (server.workspaces.length === 0) continue'), 'a source with no loaded workspaces is never pruned')
})

test('sessionFacts rides the publish signature (the header capability note cannot freeze)', () => {
  const full = aggregate('srv-a', { sessionFacts: 'full' as never })
  const degraded = aggregate('srv-a', { sessionFacts: 'degraded' as never })
  assert.notEqual(serversProjectionSignature([full]), serversProjectionSignature([degraded]))
})

test('partition: an archived row is never hoisted even when listed first', () => {
  const out = partitionPinnedSessions(
    [{ id: 'x', blank: true }, { id: 'arch', archived: true }, { id: 'a' }],
    { pinnedIds: new Set(['arch', 'a']) },
  )
  assert.deepEqual(out.map(row => row.id), ['x', 'a', 'arch'],
    'dropping the archived guard would hoist arch into the pinned block')
})

test('the motion rowKeys seed and the empty gate agree in flat mode', () => {
  const gate = '(flatGroupBy ? flatSessions.length === 0 : server.workspaces.length === 0)'
  assert.ok(SECTION.includes(`const rowKeys: string[] = ${gate}`))
  assert.ok(SECTION.includes(`${gate} && (`))
  assert.ok(SECTION.includes('if (!flatAccount) rowKeys.push(`workspace:${workspace.id}`)'))
})

test('ctxValue covers every interface field and the stable wrapper is created once', () => {
  const iface = /export interface SidebarSectionContextValue \{([\s\S]*?)\n\}/.exec(CTX)
  assert.ok(iface !== null, 'SidebarSectionContextValue must exist')
  const fields = [...iface[1].matchAll(/^\s{2}([A-Za-z_$][\w$]*)\??:/gm)].map(match => match[1])
  assert.ok(fields.length >= 50, `interface fields parsed (${fields.length})`)
  const literal = /const ctxValue: SidebarSectionContextValue = useMemo\(\(\) => \(\{([\s\S]*?)\}\), \[([\s\S]*?)\]\)/.exec(ROOT)
  const actions = /const actions = useStableHandlers\(\{([\s\S]*?)\n  \}\)/.exec(ROOT)
  assert.ok(literal !== null && actions !== null)
  for (const field of fields) {
    assert.ok(literal[1].includes(`    ${field},`) || actions[1].includes(`    ${field},`),
      `ctxValue must provide ${field}`)
  }
  const helperAt = ROOT.indexOf('function useStableHandlers')
  assert.ok(ROOT.indexOf('handlersRef.current = handlers') < ROOT.indexOf('return useMemo(() => {', helperAt),
    'the ref refresh must precede the one-time memo factory')
  assert.ok(ROOT.includes('  }, [])'), 'the stable wrapper is memoized once')
})

test('perf gates stay: memoized workspace session order, dropEnv only while dragging', () => {
  assert.ok(ORDER.includes('const orderedSessions = new Map<string, Sessions>()'))
  assert.ok(ORDER.includes('if (cached !== undefined) return cached'))
  assert.ok(SECTION.includes('const workspaceDragLive = workspaceDrag !== null && workspaceDrag.sourceId === server.id'))
  assert.ok(SECTION.includes('? workspaceDropEnv('))
  assert.ok(ORDER.includes('const flatMembers = flat ?'))
})

test('the row-card hover dwell has one named effective value, not bare literals', () => {
  const TIMING = read('../../src/client/server-section-model.ts')
  // The atomic default (500) is C15-locked against upstream; the ROW cards deliberately
  // dwell longer, and that effective value must be a single reviewable constant so the
  // two call sites cannot drift apart unnoticed (design 06 §7).
  assert.match(TIMING, /export const ROW_CARD_OPEN_DELAY_MS = 800/)
  for (const [name, source] of [['ServerSection', SECTION], ['ServerSectionRows', ROWS]] as const) {
    assert.ok(source.includes('openDelayMs={ROW_CARD_OPEN_DELAY_MS}'), name + ' must consume the named constant')
    assert.equal(source.includes('openDelayMs={800}'), false, name + ' must not keep a bare effective value')
  }
})

test('the todo area excludes archived rows (their open dead-ends, so the entry could never clear)', async () => {
  const { deriveTodoAttention } = await import('@dsh-chamber/dsh-chamber-client-core/todo-attention')
  const filters = { completed: true, ask: true, request: true }
  const srv = (row: Record<string, unknown>) => ({
    id: 'local', sourceFingerprint: 'local', kind: 'local', transport: 'local', connected: true,
    phase: 'ready', label: 'local', updatedAt: 0,
    workspaces: [{ id: 'w', title: 'W', sessions: [row] }],
    runtime: { current: 'x', sessions: { arch: { completed: true } } },
  })
  const archived = { id: 'arch', title: '归档', displayTitle: '归档', running: false, updatedAt: 1, archived: true }
  const live = { id: 'arch', title: '归档', displayTitle: '归档', running: false, updatedAt: 1 }
  assert.deepEqual(deriveTodoAttention([srv(archived)] as never, { viewingSourceId: 'local', filters }), [])
  assert.deepEqual(deriveTodoAttention([srv(live)] as never, { viewingSourceId: 'local', filters }).map(e => e.sessionId), ['arch'])
})
