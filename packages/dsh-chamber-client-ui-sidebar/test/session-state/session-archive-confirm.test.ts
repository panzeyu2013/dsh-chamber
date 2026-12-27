/**
 * 归档确认相位的纯逻辑测试：失败分类（只有可解码的 session-active 拒绝进入确认）与
 * 活动家族 → 字典行映射（逐分支对照官方 activityLine；未知家族走 generic 行）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { InstanceRpcError } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { archiveActivityLines, classifyArchiveFailure, createArchiveConfirmation, type ArchiveConfirmation } from '../../src/client/session-archive-confirm.ts'

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8')

test('archiveActivityLines mirrors the official family mapping (turn bare; unknown goes generic)', () => {
  const join = (names: readonly string[]): string => names.join('|')
  assert.deepEqual(archiveActivityLines([
    { kind: 'turn', items: [] },
    { kind: 'subagent', items: [{ id: 's1', label: 'worker' }, { id: 's2' }] },
    { kind: 'job', items: [{ id: 'j1' }] },
    { kind: 'schedule', items: [{ id: 'sch1', label: 'ping' }, { id: 'sch2' }] },
    { kind: 'future-family', items: [{ id: 'f1' }] },
  ], join), [
    { key: 'archive.confirm.turn', params: {} },
    { key: 'archive.confirm.subagents.other', params: { n: 2, names: 'worker|s2' } },
    { key: 'archive.confirm.jobs.one', params: { n: 1, names: 'j1' } },
    { key: 'archive.confirm.schedules.other', params: { n: 2, names: 'ping|sch2' } },
    // The generic line carries the kind and the count, never a name list.
    { key: 'archive.confirm.other.one', params: { kind: 'future-family', n: 1 } },
  ])
})

test('classifyArchiveFailure confirms only a decodable session-active refusal', () => {
  const refusal = new InstanceRpcError('workspace/session-active', 'busy', {
    sessionId: 's1',
    activity: [{ kind: 'turn' }, { kind: 'job', items: [{ id: 'j1' }] }],
  })
  assert.deepEqual(classifyArchiveFailure(refusal), {
    kind: 'confirm',
    activity: [{ kind: 'turn', items: [] }, { kind: 'job', items: [{ id: 'j1' }] }],
  })
  // A refusal whose details cannot be decoded keeps the raw error: the dialog
  // must never show an empty or partial "what will stop" list.
  assert.deepEqual(classifyArchiveFailure(new InstanceRpcError('workspace/session-active', 'busy')), { kind: 'reject' })
  assert.deepEqual(classifyArchiveFailure(new InstanceRpcError('workspace/unknown-session', 'gone')), { kind: 'reject' })
  assert.deepEqual(classifyArchiveFailure(new Error('transport exploded')), { kind: 'reject' })
})

test('wiring lock: the confirm phase resends with stopActivity; only a decodable refusal arms', () => {
  // The pure functions above cannot pin the two hook call sites — and deleting
  // { stopActivity: true } from the confirm phase would otherwise leave every
  // test green while the user's "stop and archive" gets refused again. Same
  // SHAPE-only lock discipline as leading-seat-wiring.test.ts (comment-stripped
  // source, so a comment cannot satisfy the lock).
  const dialogs = stripComments(read('../../src/client/sidebar-root-dialogs.tsx'))
  const confirm = stripComments(read('../../src/client/use-session-archive-confirmation.ts'))
  const sessions = stripComments(read('../../src/client/sidebar-root-sessions.ts'))
  // The second call (after the user confirms) carries the additive field.
  assert.ok(/archiveSessionForSource\(\s*target\.sourceId,\s+target\.sessionId,\s+\{ stopActivity: true \},\s+target\.sourceFingerprint,?\s*\)/u.test(confirm))
  // The first call stays plain: no field, no explicit false anywhere in the hook.
  assert.ok(sessions.includes('await archiveSessionForSource(server.id, sessionId, {}, server.sourceFingerprint)'))
  assert.ok(!sessions.includes('stopActivity'), 'the first phase must not pre-send the field')
  // Only a DECODABLE refusal arms; every other failure rethrows to rowErrors.
  assert.ok(sessions.includes("if (attempt.kind === 'reject') throw error"))
  assert.ok(/if \(\s*!openArchiveConfirm\(/u.test(sessions))
  // The title comes from the clicked row (the aggregate has no server.sessions).
  assert.ok(!sessions.includes('server.sessions'))
  assert.ok(stripComments(read('../../src/client/ServerSectionRows.tsx'))
    .includes('onArchiveSession(source, session.id, session.displayTitle)'))
  // The single-layer gate must decide on the synchronous ref, not the render
  // closure: the first archive call can settle ~30s after the click, so a stale
  // closure would stack a second layer or silently replace a pending confirm.
  // 每层都必须以 false 起手：新增一层不该让这条锁红，但 true 起手会让首个确认被静默吞掉。
  const layers = /const openLayersRef = useRef\(\{([^}]*)\}\)/.exec(dialogs)
  assert.ok(layers !== null, 'the layer gate must be one synchronous ref')
  assert.doesNotMatch(layers[1], /:\s*true/u)
  assert.ok(dialogs.includes('const open = openLayersRef.current'))
  assert.ok(dialogs.includes("!otherChamberDialogOpen('sessionArchive') && sessionArchive.open(request)"))
  assert.ok(dialogs.includes("self !== 'sessionArchive' && sessionArchive.isOpen()"))
  assert.doesNotMatch(dialogs, /openLayersRef\.current\s*=\s*\{/u)
  assert.ok(sessions.includes('const lifetime = getInstanceClient(server.id, server.sourceFingerprint).signal'))
  assert.ok(confirm.includes('target.lifetime.aborted'))
  assert.ok(confirm.includes('(source.linkEpoch ?? 0) === target.linkEpoch'))
  assert.ok(confirm.includes('gate.begin(view)'))
})

test('a second host with the same session id cannot retarget a confirmation or inherit its result', () => {
  const snapshots: (ArchiveConfirmation | null)[] = []
  const gate = createArchiveConfirmation(view => snapshots.push(view))
  const owner = new AbortController()
  const first = {
    sourceId: 'one', sourceFingerprint: 'a', sessionId: 'same', lifetime: owner.signal,
    displayTitle: 'one', activity: [], linkEpoch: 1,
  }
  const second = { ...first, sourceId: 'two', sourceFingerprint: 'b', lifetime: new AbortController().signal }
  assert.ok(gate.open(first))
  const displayed = snapshots.at(-1)!
  assert.equal(gate.open(second), false)
  const finish = gate.begin(displayed)!
  assert.ok(finish)
  assert.equal(gate.begin(displayed), undefined, 'second click in the same tick')
  assert.equal(gate.cancel(displayed), false, 'Escape while the first commit has not painted')
  assert.equal(gate.open(second), false)
  owner.abort()
  assert.ok(gate.dismiss(first))
  assert.ok(gate.open(second))
  assert.equal(finish('late failure'), false)
  assert.equal(gate.dismiss(first), false)
  assert.equal(snapshots.at(-1)?.request, second)
  assert.equal(snapshots.at(-1)?.error, null)
  assert.ok(gate.cancel(snapshots.at(-1)!))
  assert.equal(gate.open(first), false, 'old refusal after same-address replacement')
})

test('an archive retry belongs to its exact error and cannot be completed by an earlier attempt', () => {
  const snapshots: (ArchiveConfirmation | null)[] = []
  const gate = createArchiveConfirmation(view => snapshots.push(view))
  const owner = new AbortController()
  const request = {
    sourceId: 'one', sourceFingerprint: 'a', sessionId: 's', lifetime: owner.signal,
    displayTitle: 'one', activity: [], linkEpoch: 1,
  }
  assert.ok(gate.open(request))
  const first = snapshots.at(-1)!
  const settle = gate.begin(first)!
  assert.ok(settle('timeout'))
  assert.equal(snapshots.at(-1)?.error, 'timeout')
  assert.equal(gate.begin(first), undefined)
  const retry = gate.begin(snapshots.at(-1)!)!
  assert.equal(settle(null), false)
  assert.ok(snapshots.at(-1)?.pending)
  assert.ok(retry(null))
  assert.equal(gate.isOpen(), false)
  assert.ok(gate.open(request))
  owner.abort()
  assert.equal(gate.begin(snapshots.at(-1)!), undefined)
})
