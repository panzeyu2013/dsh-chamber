/**
 * notifications.ts pure-logic tests (design 19 §3.3) — node:test, no electron.
 * Covers decideNotification (test bypass / gates / requireHidden / mode), the
 * 5s-TTL dedupe claim, payload whitelist validation and the bounded registry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { BoundedAckDeliveryQueue } from '../../deep-link.ts';
import { notificationReceiptsFilePath } from '../../shell-core.ts';
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts';
import { hostileThrownValue } from './hostile.ts'
import {
  BoundedActiveNotifications,
  BoundedRateLimiter,
  MAX_ACTIVE_NATIVE_NOTIFICATIONS,
  MAX_NOTIFICATION_CLAIMS,
  MAX_NATIVE_NOTIFICATION_SHOWS_PER_WINDOW,
  NOTIFICATION_DEDUPE_TTL_MS,
  MAX_PENDING_NOTIFICATION_OPENS,
  NotificationClaimWindow,
  ShownNotificationReceipts,
  NotificationSourceIncarnations,
  NotificationSourceProofs,
  REMOTE_SOURCE_FINGERPRINT_PATTERN,
  claimNotificationDetailed,
  classifyNativeNotificationFailure,
  decideNotification,
  describeNativeNotificationFailure,
  interpretNativeNotificationReply,
  notificationDeliveryKey,
  notificationSuppressionError,
  notificationWindowAttended,
  showNativeNotificationHonestly,
  validateNotificationRequest,
} from '../../notifications.ts';
import type { NotificationOpenIntent, NotificationRequest, NotificationSettingsLike } from '../../notifications.ts';

function makeRequest(overrides: Partial<NotificationRequest> = {}): NotificationRequest {
  const sourceId = overrides.sourceId ?? 'local'
  return {
    sourceId,
    sourceFingerprint: overrides.sourceFingerprint ?? (sourceId === 'local' ? 'local' : 'a'.repeat(64)),
    sessionId: 's1',
    kind: 'complete',
    title: '会话已完成',
    body: 'local · 会话标题',
    requireHidden: false,
    // Real complete/ask/request requests always carry a stable event key (the IPC
    // boundary rejects them without one); the fixture models a real request.
    eventKey: kindDefaultEventKey(overrides),
    ...overrides,
  };
}

/** 'test' banners have no identity; every other kind gets a stable fixture key. */
function kindDefaultEventKey(overrides: Partial<NotificationRequest>): string | undefined {
  return overrides.kind === 'test' ? undefined : 'run-1';
}

test('a shown receipt uses the stable event key across retries and isolates a later run', () => {
  const receipts = new ShownNotificationReceipts(2)
  const first = makeRequest({ eventKey: 'run-1' })
  const retry = makeRequest({ eventKey: 'run-1', title: 'Retitled' })
  const nextRun = makeRequest({ eventKey: 'run-2' })
  receipts.record(first)
  assert.equal(receipts.has(retry), true)
  assert.equal(receipts.has(nextRun), false)
  assert.notEqual(notificationDeliveryKey(first), notificationDeliveryKey(nextRun))
  receipts.record(nextRun)
  receipts.record(makeRequest({ eventKey: 'run-3' }))
  assert.equal(receipts.has(first), false, 'bounded receipt table evicts the oldest delivery')
})

/** In-memory stand-in for the <userData> receipt file. */
function memoryReceiptSeam(initial: string | null = null) {
  let text = initial
  return {
    seam: { load: () => text, save: (next: string) => { text = next } },
    read: () => text,
  }
}

test('durable receipts: a host restart keeps the shown set, so a lost IPC reply cannot double-show', () => {
  const disk = memoryReceiptSeam()
  const first = new ShownNotificationReceipts(500, disk.seam)
  first.record(makeRequest({ eventKey: 'run-1' }))
  assert.ok((disk.read() ?? '').includes('run-1'))
  const restarted = new ShownNotificationReceipts(500, disk.seam)
  assert.equal(restarted.has(makeRequest({ eventKey: 'run-1' })), true)
  assert.equal(restarted.has(makeRequest({ eventKey: 'run-2' })), false)
})

test('durable receipts: the persisted list is bounded with the newest entry last', () => {
  const disk = memoryReceiptSeam()
  const receipts = new ShownNotificationReceipts(2, disk.seam)
  receipts.record(makeRequest({ eventKey: 'run-1' }))
  receipts.record(makeRequest({ eventKey: 'run-2' }))
  receipts.record(makeRequest({ eventKey: 'run-3' }))
  const parsed = JSON.parse(disk.read()!) as { v: number; receipts: string[] }
  assert.equal(parsed.v, 1)
  assert.equal(parsed.receipts.length, 2)
  assert.match(parsed.receipts[1]!, /run-3/)
  const restarted = new ShownNotificationReceipts(2, disk.seam)
  assert.equal(restarted.has(makeRequest({ eventKey: 'run-1' })), false, 'the evicted receipt never comes back')
  assert.equal(restarted.has(makeRequest({ eventKey: 'run-3' })), true)
})

test('durable receipts: a corrupt payload starts empty and a failing save never throws', () => {
  assert.equal(new ShownNotificationReceipts(500, memoryReceiptSeam('{not json').seam).has(makeRequest({ eventKey: 'run-1' })), false)
  assert.equal(new ShownNotificationReceipts(500, memoryReceiptSeam(JSON.stringify({ v: 9, receipts: 'x' })).seam).has(makeRequest({ eventKey: 'run-1' })), false)
  const failing = { load: () => null, save: () => { throw new Error('quota') } }
  const receipts = new ShownNotificationReceipts(500, failing)
  receipts.record(makeRequest({ eventKey: 'run-1' }))
  assert.equal(receipts.has(makeRequest({ eventKey: 'run-1' })), true)
})

test('the receipt file is userData-scoped', () => {
  assert.equal(notificationReceiptsFilePath('/tmp/ud'), '/tmp/ud/notification-receipts.json')
})

/** In-memory stand-in for the <userData> source-proof file. */
function memoryProofSeam(initial: string | null = null) {
  let text = initial
  return {
    seam: { load: () => text, save: (next: string) => { text = next } },
    read: () => text,
  }
}

test('durable source proofs survive a host restart and rotate only on transport identity edits', () => {
  const disk = memoryProofSeam()
  const first = new NotificationSourceProofs(undefined, disk.seam)
  const original = first.replaceRemoteInstances([proofInstance()])[0]
  assert.equal(disk.read(), null, 'a registry projection alone never writes the roster')
  first.persist()
  const persisted = disk.read()!
  const parsed = JSON.parse(persisted) as { v: number; proofs: Array<{ sourceId: string; identityDigest: string; proof: string }> }
  assert.equal(parsed.v, 1)
  assert.equal(parsed.proofs.length, 1)
  assert.equal(parsed.proofs[0]!.proof, original.sourceFingerprint)
  assert.match(parsed.proofs[0]!.identityDigest, REMOTE_SOURCE_FINGERPRINT_PATTERN)
  assert.equal(persisted.includes('a.example.com'), false, 'the file never carries plaintext transport fields')

  const restarted = new NotificationSourceProofs(undefined, disk.seam)
  assert.equal(restarted.replaceRemoteInstances([proofInstance()])[0].sourceFingerprint, original.sourceFingerprint, 'a host restart keeps the same proof')

  const edited = restarted.replaceRemoteInstances([proofInstance({ host: 'b.example.com' })])[0]
  assert.notEqual(edited.sourceFingerprint, original.sourceFingerprint, 'a transport identity edit rotates the proof')
  restarted.persist()
  const third = new NotificationSourceProofs(undefined, disk.seam)
  assert.equal(third.replaceRemoteInstances([proofInstance({ host: 'b.example.com' })])[0].sourceFingerprint, edited.sourceFingerprint)
})

test('a degraded roster retains missing proofs; corrupt rosters start empty; a failing save never throws', () => {
  let minted = 0
  const proofs = new NotificationSourceProofs(() => (++minted).toString(16).padStart(64, '0'))
  proofs.replaceRemoteInstances([proofInstance({ id: 'one' }), proofInstance({ id: 'two' })])
  assert.equal(proofs.activeCount, 2)
  proofs.replaceRemoteInstances([], { retainMissing: true })
  assert.equal(proofs.activeCount, 2, 'an incomplete/degraded roster cannot delete proofs')
  proofs.replaceRemoteInstances([])
  assert.equal(proofs.activeCount, 0, 'an authoritative empty roster retires them')

  const corrupt = new NotificationSourceProofs(undefined, memoryProofSeam('{not json').seam)
  assert.equal(corrupt.replaceRemoteInstances([proofInstance()])[0].sourceFingerprint.length, 64)

  const foreign = new NotificationSourceProofs(undefined, memoryProofSeam(JSON.stringify({ v: 9, proofs: 'x' })).seam)
  assert.equal(foreign.replaceRemoteInstances([proofInstance()])[0].sourceFingerprint.length, 64)

  const failing = new NotificationSourceProofs(undefined, { load: () => null, save: () => { throw new Error('quota') } })
  failing.replaceRemoteInstances([proofInstance()])
  assert.doesNotThrow(() => failing.persist())
  assert.equal(failing.activeCount, 1, 'a failed flush keeps the in-memory roster')
})

test('the persisted roster keeps every source beyond the old 64-entry truncation', () => {
  const disk = memoryProofSeam()
  let minted = 0
  const first = new NotificationSourceProofs(() => (++minted).toString(16).padStart(64, '0'), disk.seam)
  const instances = Array.from({ length: 70 }, (_, index) => proofInstance({ id: 'same-' + index }))
  const original = first.replaceRemoteInstances(instances)
  first.persist()
  const restarted = new NotificationSourceProofs(() => 'f'.repeat(64), disk.seam)
  const reloaded = restarted.replaceRemoteInstances(instances)
  assert.deepEqual(reloaded.map(projection => projection.sourceFingerprint), original.map(projection => projection.sourceFingerprint), 'a restart must not rotate proofs above the old cap')
})

test('a failed proof flush keeps the roster dirty and retries at the next commit point', () => {
  let fail = true
  let writes = 0
  let text: string | null = null
  const seam = { load: () => text, save: (next: string) => { writes += 1; if (fail) throw new Error('quota'); text = next } }
  const proofs = new NotificationSourceProofs(undefined, seam)
  const original = proofs.replaceRemoteInstances([proofInstance()])[0]!.sourceFingerprint
  assert.doesNotThrow(() => proofs.persist())
  assert.equal(writes, 1, 'the first flush attempted and failed')
  fail = false
  proofs.persist()
  assert.equal(writes, 2, 'the retained dirty bit retries the flush')
  const restarted = new NotificationSourceProofs(undefined, { load: () => text, save: () => {} })
  assert.equal(restarted.replaceRemoteInstances([proofInstance()])[0]!.sourceFingerprint, original)
})

/** The identity-scheme-1 digest the pre-logical roster persisted (five-field tuple). */
function legacyProofDigest(instance: ReturnType<typeof proofInstance>): string {
  return createHash('sha256')
    .update(JSON.stringify([
      instance.kind, instance.host, instance.user, instance.sshPort, instance.remotePort,
    ]))
    .digest('hex')
}

test('proofs follow the LOGICAL source identity: gateway SSH account edits never rotate', () => {
  let minted = 0
  const proofs = new NotificationSourceProofs(() => (++minted).toString(16).padStart(64, '0'))
  const gateway = proofInstance({
    kind: 'gateway', host: 'gw.example.com', user: 'alice', sshPort: 22, remotePort: 443,
    serviceName: 'dsh', remoteDshHome: '~/.dsh',
  })
  const original = proofs.replaceRemoteInstances([gateway])[0].sourceFingerprint
  assert.equal(
    proofs.replaceRemoteInstances([{ ...gateway, user: 'bob', sshPort: 2222 }])[0].sourceFingerprint,
    original,
    'the gateway SSH login is the mechanism, not the deployment identity',
  )
  assert.equal(
    proofs.replaceRemoteInstances([{ ...gateway, user: null, sshPort: null }])[0].sourceFingerprint,
    original,
    'the HTTP-normalized form of the same gateway keeps its proof',
  )
  assert.notEqual(
    proofs.replaceRemoteInstances([{ ...gateway, host: 'other.example.com' }])[0].sourceFingerprint,
    original,
    'a gateway host retarget rotates the proof',
  )
  const dsh = proofInstance({ kind: 'dsh', host: 'dev.example.com', user: 'alice', sshPort: 22, remotePort: 3080 })
  const dshProof = proofs.replaceRemoteInstances([dsh])[0].sourceFingerprint
  assert.notEqual(
    proofs.replaceRemoteInstances([{ ...dsh, user: 'bob' }])[0].sourceFingerprint,
    dshProof,
    'for a dsh source the SSH account IS the target identity',
  )
})

test('a v1 proof roster upgrades its identity scheme in place instead of rotating durable history', () => {
  const gateway = proofInstance({
    kind: 'gateway', host: 'gw.example.com', user: 'alice', sshPort: 22, remotePort: 443,
  })
  const proof = 'b'.repeat(64)
  const disk = memoryProofSeam(JSON.stringify({
    v: 1,
    proofs: [{ sourceId: 'gateway-same', identityDigest: legacyProofDigest(gateway), proof }],
  }))
  const proofs = new NotificationSourceProofs(undefined, disk.seam)
  assert.equal(proofs.replaceRemoteInstances([gateway])[0].sourceFingerprint, proof,
    'the logical-identity upgrade must keep the existing proof')
  proofs.persist()
  const parsed = JSON.parse(disk.read()!) as {
    v: number
    proofs: Array<{ identityDigest: string; proof: string; identityScheme: number }>
  }
  assert.equal(parsed.v, 1, 'the file format version stays 1 (the scheme field is optional)')
  assert.equal(parsed.proofs[0]!.identityScheme, 2)
  assert.equal(parsed.proofs[0]!.proof, proof)
  assert.notEqual(parsed.proofs[0]!.identityDigest, legacyProofDigest(gateway),
    'the upgraded digest hashes the logical identity (gateway SSH fields dropped)')
  const restarted = new NotificationSourceProofs(() => 'f'.repeat(64), disk.seam)
  assert.equal(restarted.replaceRemoteInstances([gateway])[0].sourceFingerprint, proof,
    'the upgraded entry is stable across a host restart')
  assert.equal(restarted.replaceRemoteInstances([{ ...gateway, user: 'bob' }])[0].sourceFingerprint, proof,
    'and an account edit no longer rotates it')
})

test('a v1 entry whose logical identity changed rotates instead of being adopted', () => {
  const original = proofInstance({
    kind: 'gateway', host: 'gw.example.com', user: 'alice', sshPort: 22, remotePort: 443,
  })
  const disk = memoryProofSeam(JSON.stringify({
    v: 1,
    proofs: [{ sourceId: 'gateway-same', identityDigest: legacyProofDigest(original), proof: 'c'.repeat(64) }],
  }))
  const proofs = new NotificationSourceProofs(() => 'd'.repeat(64), disk.seam)
  const retargeted = proofs.replaceRemoteInstances([{ ...original, host: 'other.example.com' }])[0]
  assert.equal(retargeted.sourceFingerprint, 'd'.repeat(64), 'a real retarget still rotates the proof')
})

test('fresh proof entries are always written under the current identity scheme', () => {
  const disk = memoryProofSeam()
  const proofs = new NotificationSourceProofs(undefined, disk.seam)
  proofs.replaceRemoteInstances([proofInstance({ kind: 'gateway', host: 'gw.example.com', user: 'alice', sshPort: 22, remotePort: 443 })])
  proofs.persist()
  const parsed = JSON.parse(disk.read()!) as { proofs: Array<{ identityScheme?: number }> }
  assert.equal(parsed.proofs[0]!.identityScheme, 2)
})
test('the proof store attaches before the first sync and flushes before the renderer push', () => {
  const store = stripComments(readFileSync(new URL('../../notification-sources.ts', import.meta.url), 'utf8')).split('export function initializeNotificationSourceRegistry')[1]!
  const attached = store.indexOf('notificationSourceProofs.attach(')
  assert.ok(attached >= 0 && attached < store.indexOf('synchronizeNotificationSources('), 'attach must precede the first sync')
  assert.match(store, /const options = \{ retainMissing: unhealthy \}/u)
  assert.match(store, /synchronizeNotificationSources\(\s*resolveNotificationSources\(sm\.listInstances\(\), options\),\s*options,?\s*\)/u,
    'BOTH the projection and the sync must retain missing rows (dropping either deletes proofs on a degraded roster)')
  assert.match(store, /if \(!unhealthy\) notificationSourceProofs\.persist\(\)/)
  const transition = stripComments(readFileSync(new URL('../../host-registry-transition.ts', import.meta.url), 'utf8'))
  const synced = transition.indexOf('synchronizeNotificationSources(projected)')
  const flushed = transition.indexOf('persistNotificationSourceProofs()', synced)
  const published = transition.search(/publish\(\{\s*removedIds/u)
  assert.ok(synced >= 0 && synced < flushed && flushed < published, 'the updated roster is flushed after sync and before the renderer push')
})

test('a renderer navigation drops claims the previous document can never settle', () => {
  const claims = new NotificationClaimWindow()
  const first = claims.claim(makeRequest({ eventKey: 'run-1' }), 1_000)
  assert.equal(first.accepted, true)
  assert.equal(claims.claim(makeRequest({ eventKey: 'run-1' }), 1_000).accepted, false, 'an in-flight claim dedupes')
  claims.advanceGeneration()
  assert.equal(claims.size, 0, 'the old document claim is dropped, not left to block the new one')
  const second = claims.claim(makeRequest({ eventKey: 'run-1' }), 1_000)
  assert.equal(second.accepted, true, 'the new document can claim the same event immediately')
  if (first.accepted && second.accepted) {
    claims.release(first.token)
    assert.equal(claims.size, 1, 'a stale token cannot release the new claim')
    claims.release(second.token)
    assert.equal(claims.size, 0)
  }
})

test('event keys are validated before entering the native notification path', () => {
  assert.equal(validateNotificationRequest(makeRequest({ eventKey: '' })).ok, false)
  assert.equal(validateNotificationRequest(makeRequest({ eventKey: 'x'.repeat(1_025) })).ok, false)
  assert.equal(validateNotificationRequest(makeRequest({ eventKey: 'run-1' })).ok, true)
  // Receipt-tracked events cannot fall back to watermark/null identity.
  for (const kind of ['complete', 'ask', 'request'] as const) {
    assert.equal(validateNotificationRequest(makeRequest({ kind, eventKey: undefined })).ok, false, kind + ' must carry an event key')
  }
  // The local probe banner is the only kind allowed to omit it.
  assert.equal(validateNotificationRequest(makeRequest({ kind: 'test', eventKey: undefined, sessionId: '' })).ok, true)
})

function proofInstance(overrides: Partial<{
  id: string
  label: string
  kind: string
  host: string
  user: string | null
  sshPort: number | null
  remotePort: number
  serviceName: string | null
  remoteDshHome: string | null
}> = {}) {
  return {
    id: 'same',
    label: 'host',
    kind: 'ssh',
    host: 'a.example.com',
    user: null,
    sshPort: null,
    remotePort: 2222,
    serviceName: null,
    remoteDshHome: null,
    ...overrides,
  }
}

function makeSettings(overrides: Partial<NotificationSettingsLike> = {}): NotificationSettingsLike {
  return {
    enabled: true,
    mode: 'hidden-only',
    onComplete: true,
    onAsk: true,
    onRequest: true,
    ...overrides,
  };
}

const show = (request: NotificationRequest, settings: NotificationSettingsLike, anyWindowFocused: boolean) =>
  decideNotification({ request, settings, anyWindowFocused });
test('decideNotification: kind=test bypasses every settings gate', () => {
  const testReq = makeRequest({ kind: 'test' });
  // 主开关关 + 事件开关关 + 窗口聚焦 + hidden-only → 仍 show（测试按钮语义）。
  const gated = makeSettings({ enabled: false, onComplete: false, onAsk: false, onRequest: false });
  assert.deepEqual(show(testReq, gated, true), { action: 'show' });
  assert.deepEqual(show(testReq, gated, false), { action: 'show' });
});
test('decideNotification: kind=test not affected by requireHidden', () => {
  const testReq = makeRequest({ kind: 'test', requireHidden: true });
  const settings = makeSettings();
  assert.deepEqual(show(testReq, settings, true), { action: 'show' });
  assert.deepEqual(show(testReq, settings, false), { action: 'show' });
});
test('decideNotification: enabled=false skips every kind', () => {
  const settings = makeSettings({ enabled: false });
  for (const kind of ['complete', 'ask', 'request'] as const) {
    assert.deepEqual(show(makeRequest({ kind }), settings, false), { action: 'skip', reason: 'disabled' });
    assert.deepEqual(show(makeRequest({ kind }), settings, true), { action: 'skip', reason: 'disabled' });
  }
});
test('decideNotification: kind switches gate their own kind only', () => {
  // complete 关 → 仅 complete skip；ask/request 不受影响。
  const noComplete = makeSettings({ onComplete: false });
  assert.deepEqual(show(makeRequest({ kind: 'complete' }), noComplete, false), { action: 'skip', reason: 'kind-off' });
  assert.deepEqual(show(makeRequest({ kind: 'ask' }), noComplete, false), { action: 'show' });
  assert.deepEqual(show(makeRequest({ kind: 'request' }), noComplete, false), { action: 'show' });

  const noAsk = makeSettings({ onAsk: false });
  assert.deepEqual(show(makeRequest({ kind: 'ask' }), noAsk, false), { action: 'skip', reason: 'kind-off' });
  assert.deepEqual(show(makeRequest({ kind: 'complete' }), noAsk, false), { action: 'show' });
  assert.deepEqual(show(makeRequest({ kind: 'request' }), noAsk, false), { action: 'show' });

  const noRequest = makeSettings({ onRequest: false });
  assert.deepEqual(show(makeRequest({ kind: 'request' }), noRequest, false), { action: 'skip', reason: 'kind-off' });
  assert.deepEqual(show(makeRequest({ kind: 'complete' }), noRequest, false), { action: 'show' });
  assert.deepEqual(show(makeRequest({ kind: 'ask' }), noRequest, false), { action: 'show' });
});
test('decideNotification: requireHidden && focused → skip on-screen', () => {
  const settings = makeSettings();
  const req = makeRequest({ requireHidden: true });
  assert.deepEqual(show(req, settings, true), { action: 'skip', reason: 'on-screen' });
  // 未聚焦 → 放行（requireHidden 不构成独立门槛）。
  assert.deepEqual(show(req, settings, false), { action: 'show' });
  // requireHidden=false 聚焦 → 不被 on-screen 拦（由 mode 规则决定）。
  assert.deepEqual(show(makeRequest({ requireHidden: false }), settings, true), { action: 'skip', reason: 'focused-hidden-only' });
});
test('decideNotification: hidden-only + focused → skip focused-hidden-only; unfocused → show', () => {
  const settings = makeSettings({ mode: 'hidden-only' });
  const req = makeRequest({ requireHidden: false });
  assert.deepEqual(show(req, settings, true), { action: 'skip', reason: 'focused-hidden-only' });
  assert.deepEqual(show(req, settings, false), { action: 'show' });
});
test('decideNotification: mode=always lets focused-through (except on-screen exemption)', () => {
  const settings = makeSettings({ mode: 'always' });
  // 普通请求：聚焦也放行。
  assert.deepEqual(show(makeRequest({ requireHidden: false }), settings, true), { action: 'show' });
  assert.deepEqual(show(makeRequest({ requireHidden: false }), settings, false), { action: 'show' });
  // 正在查看的会话（requireHidden）仍豁免——always 不覆盖 on-screen。
  assert.deepEqual(show(makeRequest({ requireHidden: true }), settings, true), { action: 'skip', reason: 'on-screen' });
});
test('decideNotification: happy path shows', () => {
  const settings = makeSettings();
  for (const kind of ['complete', 'ask', 'request'] as const) {
    assert.deepEqual(show(makeRequest({ kind }), settings, false), { action: 'show' });
  }
});
test('notificationWindowAttended: the focused edge is the one notification attention fact (single probe, no swallow)', () => {
  let calls = 0
  assert.equal(notificationWindowAttended({ isFocused: () => { calls += 1; return true } }), true,
    'an attended (focused, foreground-visible) window passes through')
  assert.equal(calls, 1, 'the helper reads the host edge exactly once')
  assert.equal(notificationWindowAttended({ isFocused: () => false }), false,
    'an unattended (hidden/minimized/occluded/inactive) window passes through')
  // 宿主 edge 负责异常安全（探测异常 ≡ 未聚焦）；本 helper 是纯委托：不吞错、不伪造 false。
  assert.throws(() => notificationWindowAttended({ isFocused: () => { throw new Error('probe boom') } }), /probe boom/)
})
test('shell-ipc-delivery: the skip receipt keeps the locked shape and names the decision reason', () => {
  const source = stripComments(readFileSync(new URL('../../shell-ipc-delivery.ts', import.meta.url), 'utf8'))
  // 唯一注意力取数点：focused 事实经 helper 进入（Swift key&&foregroundAllowed / Electron visible&&focused），
  // 不得在裁决侧裸读 edge。
  assert.ok(source.includes('notificationWindowAttended(deps.edges)'),
    'the focused fact enters through the one attention helper')
  assert.ok(!source.includes('edges.isFocused()'), 'no bare focus probe outside the helper')
  // 回执形状 {shown,outcome,error?} 不变；decision.reason 只并入既有 error 文本（design 19 §4.1），
  // 不新增字段（锁定 preload.cts / global.d.ts 镜像与 ipc-surface-mirror golden 零变化）。
  assert.ok(source.includes('error: notificationSuppressionError(decision.reason)'),
    'the skip reply formats decision.reason through the one suppression helper')
  assert.ok(!source.includes('notification suppressed by settings or window focus'),
    'the old generic suppression string must be gone')
})
test('notificationSuppressionError: one formatter for every decision reason (behaviour, not source lock)', () => {
  assert.equal(notificationSuppressionError('disabled'), 'notification suppressed: disabled')
  assert.equal(notificationSuppressionError('kind-off'), 'notification suppressed: kind-off')
  assert.equal(notificationSuppressionError('on-screen'), 'notification suppressed: on-screen')
  assert.equal(notificationSuppressionError('focused-hidden-only'), 'notification suppressed: focused-hidden-only')
})

test('notification-open delivery retains send-return work, replays FIFO after reload, and frees capacity only on ACK', () => {
  const queue = new BoundedAckDeliveryQueue<NotificationOpenIntent>(2)
  const a = { sourceId: 'local', sourceFingerprint: 'local', sessionId: 's1', sourceGeneration: 1 }
  const b = { sourceId: 'ssh-2', sourceFingerprint: 'a'.repeat(64), sessionId: 's2', sourceGeneration: 1 }
  queue.enqueue(a)
  queue.enqueue(b)
  const oldA = queue.shift()!
  const oldB = queue.shift()!
  assert.equal(queue.trackedCount, 2, 'webContents.send return is not a commit')
  assert.deepEqual(
    queue.enqueue({ sourceId: 'local', sourceFingerprint: 'local', sessionId: 's3', sourceGeneration: 1 }),
    { accepted: false, dropped: null, reason: 'saturated' },
  )
  queue.requeueInFlight()
  const replayA = queue.shift()!
  const replayB = queue.shift()!
  assert.deepEqual([replayA.payload, replayB.payload], [a, b])
  assert.equal(queue.acknowledge(oldA.deliveryId, oldA.attempt), false, 'old renderer attempt cannot consume replay')
  assert.equal(queue.acknowledge(replayA.deliveryId, replayA.attempt), true)
  assert.equal(queue.enqueue({ sourceId: 'local', sourceFingerprint: 'local', sessionId: 's3', sourceGeneration: 1 }).accepted, true, 'ACK releases hard-cap ownership')
  assert.equal(queue.acknowledge(replayB.deliveryId, replayB.attempt), true)
  assert.equal(oldB.attempt + 1, replayB.attempt)
  assert.equal(MAX_PENDING_NOTIFICATION_OPENS, 64)
});
test('source incarnation retires old native clicks and pending/in-flight opens on remove or identity edit', () => {
  const sources = new NotificationSourceIncarnations()
  sources.replaceRemoteSources([{ sourceId: 'ssh-same', fingerprint: 'host-a' }])
  const old = sources.capture('ssh-same')!
  assert.equal(sources.owns(old), true)
  assert.equal(sources.matches('ssh-same', 'host-a'), true)

  const queue = new BoundedAckDeliveryQueue<NotificationOpenIntent>(4)
  queue.enqueue({ sourceId: 'ssh-same', sourceFingerprint: old.fingerprint, sessionId: 'pending', sourceGeneration: old.generation })
  queue.enqueue({ sourceId: 'ssh-same', sourceFingerprint: old.fingerprint, sessionId: 'sent', sourceGeneration: old.generation })
  const sent = queue.shift()!
  assert.deepEqual(sources.replaceRemoteSources([{ sourceId: 'ssh-same', fingerprint: 'host-b' }]), ['ssh-same'])
  assert.equal(sources.owns(old), false, 'old Notification click closure no longer owns the source')
  assert.equal(sources.matches('ssh-same', 'host-a'), false, 'old producer fingerprint is rejected after edit commit')
  assert.equal(sources.matches('ssh-same', 'host-b'), true)
  assert.equal(
    queue.discardWhere(intent => intent.sourceId === old.sourceId && intent.sourceGeneration === old.generation),
    2,
    'both pending and send-return/in-flight opens are retired',
  )
  assert.equal(queue.trackedCount, 0)
  assert.equal(sent.payload.sourceFingerprint, 'host-a', 'an already-sent IPC payload remains bound to the retired proof')
  assert.equal(queue.acknowledge(sent.deliveryId, sent.attempt), false, 'retirement consumed main ownership before a late renderer ACK')

  const replacement = sources.capture('ssh-same')!
  assert.notEqual(replacement.generation, old.generation)
  sources.replaceRemoteSources([])
  assert.equal(sources.owns(replacement), false)
  assert.equal(sources.capture('ssh-same'), null)
  sources.replaceRemoteSources([{ sourceId: 'ssh-same', fingerprint: 'host-b' }])
  assert.notEqual(sources.capture('ssh-same')!.generation, replacement.generation, 'same-fingerprint re-add is still fresh')
  assert.equal(sources.owns(sources.capture('local')!), true, 'local source is never retired by remote roster changes')
});
test('a degraded/incomplete roster retains incarnations and their eligible opens', () => {
  const sources = new NotificationSourceIncarnations()
  sources.replaceRemoteSources([{ sourceId: 'ssh-same', fingerprint: 'a'.repeat(64) }])
  const token = sources.capture('ssh-same')!
  assert.deepEqual(sources.replaceRemoteSources([], { retainMissing: true }), [], 'an incomplete roster retires nothing')
  assert.equal(sources.owns(token), true, 'the old token still owns its click/open work')
  assert.deepEqual(sources.replaceRemoteSources([]), ['ssh-same'], 'a healthy empty roster retires it')
  assert.equal(sources.capture('ssh-same'), null)
});

test('source-incarnation unique-id churn leaves no generation tombstones', () => {
  const sources = new NotificationSourceIncarnations()
  for (let index = 0; index < 10_000; index += 1) {
    sources.replaceRemoteSources([{ sourceId: `ssh-churn-${index}`, fingerprint: `host-${index}` }])
    assert.equal(sources.activeCount, 2, 'only local plus the current remote source are retained')
  }
  sources.replaceRemoteSources([])
  assert.equal(sources.activeCount, 1, 'retiring the final remote leaves only local ownership')
});

test('main-memory source proofs rotate on retirement and same-tuple re-add, but not on non-retiring edits', () => {
  let minted = 0
  const proofs = new NotificationSourceProofs(() => (++minted).toString(16).padStart(64, '0'))
  const first = proofs.replaceRemoteInstances([proofInstance()])[0]
  assert.match(first.sourceFingerprint, REMOTE_SOURCE_FINGERPRINT_PATTERN)

  const presentation = proofs.replaceRemoteInstances([proofInstance({
    label: 'renamed',
    serviceName: 'dsh-alt.service',
    remoteDshHome: '~/alt-dsh',
  })])[0]
  assert.equal(presentation.sourceFingerprint, first.sourceFingerprint, 'non-retiring edits preserve shell ownership')

  const transportEdit = proofs.replaceRemoteInstances([proofInstance({ host: 'b.example.com' })])[0]
  assert.notEqual(transportEdit.sourceFingerprint, first.sourceFingerprint, 'transport retirement rotates proof')
  proofs.replaceRemoteInstances([])
  assert.equal(proofs.activeCount, 0, 'removal deletes sidecar ownership without tombstones')
  const sameTupleReadd = proofs.replaceRemoteInstances([proofInstance({ host: 'b.example.com' })])[0]
  assert.notEqual(sameTupleReadd.sourceFingerprint, transportEdit.sourceFingerprint, 'same-tuple re-add is a fresh incarnation')
});

test('default source proofs are strict 64-character lowercase hex and unique', () => {
  const proofs = new NotificationSourceProofs()
  const first = proofs.replaceRemoteInstances([proofInstance({ id: 'one' })])[0].sourceFingerprint
  const second = proofs.replaceRemoteInstances([
    proofInstance({ id: 'one' }),
    proofInstance({ id: 'two' }),
  ])[1].sourceFingerprint
  assert.match(first, REMOTE_SOURCE_FINGERPRINT_PATTERN)
  assert.match(second, REMOTE_SOURCE_FINGERPRINT_PATTERN)
  assert.notEqual(first, second)
});

test('claimNotificationDetailed: same key within TTL is deduped, different keys independent', () => {
  const now = 1_000_000;
  const a1 = makeRequest({ sourceId: 'local', sessionId: 's1', kind: 'complete' });
  const a2 = makeRequest({ sourceId: 'local', sessionId: 's1', kind: 'complete' });
  const b = makeRequest({ sourceId: 'ssh-2', sessionId: 's9', kind: 'complete' });
  const c = makeRequest({ sourceId: 'local', sessionId: 's1', kind: 'ask' });
  assert.equal(claimNotificationDetailed(a1, now).accepted, true);
  assert.equal(claimNotificationDetailed(a2, now + 100).accepted, false, 'same key within TTL → false');
  assert.equal(claimNotificationDetailed(b, now + 100).accepted, true, 'different source → independent');
  assert.equal(claimNotificationDetailed(c, now + 100).accepted, true, 'different kind → independent');
});

test('claimNotificationDetailed treats a fresh authoritative source proof as a new incarnation', () => {
  const now = 1_500_000
  const oldIncarnation = makeRequest({
    sourceId: 'ssh-same',
    sourceFingerprint: 'a'.repeat(64),
    sessionId: 'same-session',
    kind: 'complete',
  })
  const replacement = makeRequest({
    ...oldIncarnation,
    sourceFingerprint: 'b'.repeat(64),
  })
  assert.equal(claimNotificationDetailed(oldIncarnation, now).accepted, true)
  assert.equal(claimNotificationDetailed(oldIncarnation, now + 1).accepted, false)
  assert.equal(claimNotificationDetailed(replacement, now + 1).accepted, true, 'old proof cannot suppress a fresh same-id host')
});

test('claimNotificationDetailed: claim recovers after TTL elapses', () => {
  const now = 2_000_000;
  // 边界：TTL-1 仍拦，恰好 TTL 放行（claim 重置窗口）。
  const boundary = makeRequest({ sourceId: 'local', sessionId: 'b', kind: 'request' });
  assert.equal(claimNotificationDetailed(boundary, now).accepted, true);
  assert.equal(claimNotificationDetailed(boundary, now + NOTIFICATION_DEDUPE_TTL_MS - 1).accepted, false, 'still inside TTL');
  assert.equal(claimNotificationDetailed(boundary, now + NOTIFICATION_DEDUPE_TTL_MS).accepted, true, 'exactly at TTL → allowed again');
  // 恢复：TTL+1 放行（独立 key，避免恰好 TTL 的 claim 重置窗口）。
  const recovered = makeRequest({ sourceId: 'local', sessionId: 'r', kind: 'request' });
  assert.equal(claimNotificationDetailed(recovered, now).accepted, true);
  assert.equal(claimNotificationDetailed(recovered, now + NOTIFICATION_DEDUPE_TTL_MS + 1).accepted, true, 'beyond TTL → allowed again');
});

test('claimNotificationDetailed: test kind never claims (always true)', () => {
  const req = makeRequest({ kind: 'test' });
  assert.equal(claimNotificationDetailed(req, 3_000_000).accepted, true);
  assert.equal(claimNotificationDetailed(req, 3_000_000 + 1).accepted, true, 'test 连点每次都放行');
  assert.equal(claimNotificationDetailed(req, 3_000_000 + 5_000).accepted, true);
});

test('claimNotificationDetailed: key space covers sourceId|sourceFingerprint|sessionId|kind (title/body excluded)', () => {
  const now = 4_000_000;
  const base = makeRequest({ sourceId: 'local', sessionId: 's1', kind: 'complete' });
  const retitled = makeRequest({ sourceId: 'local', sessionId: 's1', kind: 'complete', title: '另一标题' });
  assert.equal(claimNotificationDetailed(base, now).accepted, true);
  assert.equal(claimNotificationDetailed(retitled, now + 100).accepted, false, 'title 变化不构成新 key');
});

// ---------------------------------------------------------------------------
// 内容水位：claim 键的第五个分量
// ---------------------------------------------------------------------------

test('claimNotificationDetailed: the stable event key is event identity — same event once, later run not swallowed', () => {
  const now = 5_000_000;
  const firstCompletion = makeRequest({
    sourceId: 'gateway-a',
    sourceFingerprint: 'a'.repeat(64),
    sessionId: 's1',
    kind: 'complete',
    watermark: 1_700_000_000_000,
    eventKey: 'run-1',
  });
  // Both notification entries derive eventKey from the SAME outbox identity for one
  // completion, so a replay inside the TTL window merges into one banner.
  const sameCompletion = { ...firstCompletion };
  // The next completion of that session mints a NEW identity (new eventKey) and must
  // never be swallowed by the previous claim.
  const nextCompletion = { ...firstCompletion, eventKey: 'run-2', watermark: firstCompletion.watermark! + 60_000 };
  assert.equal(claimNotificationDetailed(firstCompletion, now).accepted, true);
  assert.equal(claimNotificationDetailed(sameCompletion, now + 100).accepted, false, '同一事件（同 eventKey）不得被二次通知');
  assert.equal(claimNotificationDetailed(nextCompletion, now + 200).accepted, true, '下一轮（新 eventKey）不得被吞');
});

test('claimNotificationDetailed: kind and fingerprint stay in the identity key', () => {
  const now = 6_000_000;
  const complete = makeRequest({
    sourceId: 'gateway-a',
    sourceFingerprint: 'a'.repeat(64),
    sessionId: 's1',
    kind: 'complete',
    watermark: 42,
    eventKey: 'run-1',
  });
  const askAtSameWatermark = makeRequest({ ...complete, kind: 'ask', eventKey: 'run-1-ask' });
  const freshHost = makeRequest({ ...complete, sourceFingerprint: 'b'.repeat(64) });
  assert.equal(claimNotificationDetailed(complete, now).accepted, true);
  assert.equal(claimNotificationDetailed(askAtSameWatermark, now + 1).accepted, true, '同水位的 ask 不得被 complete 吞并');
  assert.equal(claimNotificationDetailed(freshHost, now + 1).accepted, true, 'same-id 换宿主（新 fingerprint）不继承旧 claim');
});

test('NotificationClaimWindow: the claim key is the five-tuple with the stable event key (L13)', () => {
  const claims = new NotificationClaimWindow();
  const stamped = claims.claim(makeRequest({ watermark: 123, eventKey: 'run-1' }), 1_000);
  assert.equal(stamped.accepted, true);
  if (!stamped.accepted || stamped.token === null) throw new Error('expected a claim token');
  assert.equal(stamped.token.key, JSON.stringify(['local', 'local', 's1', 'complete', 'run-1']));
  // A different run of the same session is a different key even at the same watermark.
  const second = claims.claim(makeRequest({ sessionId: 'legacy', watermark: 123, eventKey: 'run-2' }), 1_000);
  assert.equal(second.accepted, true);
  if (!second.accepted || second.token === null) throw new Error('expected a claim token');
  assert.equal(second.token.key, JSON.stringify(['local', 'local', 'legacy', 'complete', 'run-2']));
  // The local 'test' banner has no identity: its fifth component is null, and it is
  // not receipt-tracked anyway (decideNotification bypasses the claim for it).
  const testBanner = claims.claim(makeRequest({ sessionId: 'probe', kind: 'test' }), 1_000);
  assert.equal(testBanner.accepted, true);
  assert.equal(testBanner.token, null, 'the local probe bypasses the claim window entirely');
  assert.equal(notificationDeliveryKey(makeRequest({ sessionId: 'probe', kind: 'test' })),
    JSON.stringify(['local', 'local', 'probe', 'test', null]));
});

test('NotificationClaimWindow has a hard cap, O(1) expiry queue, and conditional release', () => {
  const claims = new NotificationClaimWindow(2, 100)
  const a = makeRequest({ sessionId: 'cap-a' })
  const b = makeRequest({ sessionId: 'cap-b' })
  const c = makeRequest({ sessionId: 'cap-c' })
  const first = claims.claim(a, 1_000)
  assert.equal(first.accepted, true)
  assert.equal(claims.claim(b, 1_000).accepted, true)
  assert.deepEqual(claims.claim(c, 1_000), { accepted: false, reason: 'saturated' })
  assert.deepEqual(claims.claim(a, 1_001), { accepted: false, reason: 'duplicate' })
  if (first.accepted) claims.release(first.token)
  assert.equal(claims.claim(c, 1_002).accepted, true, 'failed native show releases capacity')
  assert.equal(claims.size, 2)
  assert.equal(claims.claim(makeRequest({ sessionId: 'after-expiry' }), 1_200).accepted, true)
  assert.equal(claims.size, 1, 'expired claims are pruned before admission')
  assert.equal(MAX_NOTIFICATION_CLAIMS, 64)

  // One live head claim with thousands of immediately released same-window
  // claims: tombstones must compact below 2*limit, not accumulate.
  const churn = new NotificationClaimWindow(4, 10_000)
  assert.equal(churn.claim(makeRequest({ sessionId: 'live-head' }), 5_000).accepted, true)
  for (let index = 0; index < 10_000; index += 1) {
    const transient = churn.claim(makeRequest({ sessionId: `transient-${index}` }), 5_000)
    assert.equal(transient.accepted, true)
    if (transient.accepted) churn.release(transient.token)
    assert.ok(churn.backingCount < 8, `backing queue escaped hard threshold at ${index}`)
  }
  assert.equal(churn.size, 1)

  // Timestamp equality is not token identity: a delayed release from an old
  // same-ms attempt must not erase its replacement's dedupe claim.
  const sameTick = new NotificationClaimWindow(2, 100)
  const old = sameTick.claim(makeRequest({ sessionId: 'same-tick' }), 7_000)
  assert.equal(old.accepted, true)
  if (!old.accepted) return
  sameTick.release(old.token)
  const replacement = sameTick.claim(makeRequest({ sessionId: 'same-tick' }), 7_000)
  assert.equal(replacement.accepted, true)
  sameTick.release(old.token)
  assert.deepEqual(
    sameTick.claim(makeRequest({ sessionId: 'same-tick' }), 7_001),
    { accepted: false, reason: 'duplicate' },
  )
})

test('BoundedRateLimiter applies the same hard window to test and real show attempts', () => {
  const limiter = new BoundedRateLimiter(2, 100)
  assert.equal(limiter.tryAcquire(1_000), true)
  assert.equal(limiter.tryAcquire(1_001), true)
  assert.equal(limiter.tryAcquire(1_099), false)
  assert.equal(limiter.tryAcquire(1_100), true)
  assert.equal(limiter.size, 2)
  assert.equal(MAX_NATIVE_NOTIFICATION_SHOWS_PER_WINDOW, 8)
  assert.equal(MAX_ACTIVE_NATIVE_NOTIFICATIONS, 16)
})

class FakeNativeNotification extends EventEmitter {
  readonly #showImpl: (self: FakeNativeNotification) => void
  closed = false

  constructor(showImpl: (self: FakeNativeNotification) => void) {
    super()
    this.#showImpl = showImpl
  }

  show(): void {
    this.#showImpl(this)
  }

  close(): void {
    this.closed = true
    this.emit('close')
  }
}

test('interpretNativeNotificationReply: explicit outcomes are authoritative; unknown shapes are failures (P-06)', () => {
  // Swift 腿的 honest-show 应答：显式失败必须成为 {shown:false}（core 据此释放
  // 去重 claim），未知形状绝不乐观当成功。
  assert.deepEqual(interpretNativeNotificationReply({ shown: false, error: 'not authorized' }), {
    shown: false,
    error: 'not authorized',
  });
  assert.deepEqual(interpretNativeNotificationReply({ shown: false }), {
    shown: false,
    error: 'native notification was not shown',
  });
  assert.deepEqual(interpretNativeNotificationReply({ shown: false, error: '' }), {
    shown: false,
    error: 'native notification was not shown',
  });
  assert.deepEqual(interpretNativeNotificationReply({ shown: true, error: 'ignored' }), { shown: true });
  // 无显示回执（null/undefined）不得推断为已显示（P-06 修订）：回执按 retryable 结算，
  // 投递账本以同一 eventKey 重试，宿主回执去重保证至多一次横幅。
  const noReceipt = {
    shown: false,
    error: 'native notification leg returned no display receipt',
    failureClass: 'retryable' as const,
  };
  assert.deepEqual(interpretNativeNotificationReply(null), noReceipt);
  assert.deepEqual(interpretNativeNotificationReply(undefined), noReceipt);
  // 不认识的形状（数组/数字/无 shown 的对象）一律失败。
  for (const weird of [[], 0, 'ok', {}, { ok: true }]) {
    assert.equal(interpretNativeNotificationReply(weird).shown, false, `${JSON.stringify(weird)} 不得被采信为成功`);
  }
});
test('showNativeNotificationHonestly settles true only on the native show event', async () => {
  const shown = new FakeNativeNotification(self => setImmediate(() => self.emit('show')))
  assert.deepEqual(await showNativeNotificationHonestly(shown, 100), { shown: true })

  const failed = new FakeNativeNotification(self => setImmediate(() => self.emit('failed', {}, 'unsigned binary')))
  assert.deepEqual(
    await showNativeNotificationHonestly(failed, 100),
    { shown: false, error: 'unsigned binary', reason: 'failed' },
  )

  const thrown = new FakeNativeNotification(() => { throw new Error('constructor bridge failed') })
  assert.deepEqual(
    await showNativeNotificationHonestly(thrown, 100),
    { shown: false, error: 'constructor bridge failed', reason: 'threw' },
  )
})
test('showNativeNotificationHonestly never hangs or rethrows a hostile failed value', async () => {
  const failed = new FakeNativeNotification(self => queueMicrotask(() => self.emit('failed', {}, hostileThrownValue())))
  assert.deepEqual(
    await showNativeNotificationHonestly(failed, 100),
    { shown: false, error: 'unknown error', reason: 'failed' },
  )

  const silent = new FakeNativeNotification(() => {})
  assert.deepEqual(
    await showNativeNotificationHonestly(silent, 5),
    { shown: false, error: 'notification show timed out', reason: 'timed-out' },
  )
  assert.equal(silent.closed, true)
})
test('showNativeNotificationHonestly rolls back partial listener setup and contains hostile cleanup', async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  let showCalls = 0
  const setupFailure = {
    on(event: 'show' | 'failed' | 'close', listener: (...args: unknown[]) => void) {
      if (event === 'failed') throw new Error('listener boom')
      listeners.set(event, listener)
    },
    removeListener(event: 'show' | 'failed' | 'close') { listeners.delete(event) },
    show() { showCalls += 1 },
    close() {},
  }
  assert.deepEqual(await showNativeNotificationHonestly(setupFailure, 20), {
    shown: false,
    error: 'notification listener setup failed: listener boom',
    reason: 'threw',
  })
  assert.equal(showCalls, 0, 'show never runs after partial listener installation fails')
  assert.equal(listeners.size, 0, 'already-installed listeners are rolled back')

  const hostileCleanup = new FakeNativeNotification(self => queueMicrotask(() => self.emit('show')))
  hostileCleanup.removeListener = () => { throw new Error('removeListener boom') }
  assert.deepEqual(await showNativeNotificationHonestly(hostileCleanup, 20), { shown: true })
})
test('validateNotificationRequest: accepts a valid payload', () => {
  const valid = validateNotificationRequest(makeRequest());
  assert.ok(valid.ok);
  if (valid.ok) assert.deepEqual(valid.request, makeRequest());
  assert.ok(validateNotificationRequest(makeRequest({ sourceId: 'dsh-dev_01' })).ok);
  assert.ok(validateNotificationRequest(makeRequest({ sourceId: `gateway-${'a'.repeat(64)}` })).ok);
  const legacy = validateNotificationRequest(makeRequest({ sourceId: 'ssh-dev_01' }));
  assert.equal(legacy.ok, true);
  if (legacy.ok) assert.equal(legacy.request.sourceId, 'dsh-dev_01', 'legacy ssh alias is canonicalized before ownership lookup');
  // test kind 同样合法。
  assert.ok(validateNotificationRequest(makeRequest({ kind: 'test' })).ok);
});

test('validateNotificationRequest: sourceId is local, canonical dsh/gateway, or the exact legacy ssh alias', () => {
  for (const sourceId of [
    'remote-1',
    'http-valid',
    'future-valid',
    'dsh-',
    'dsh-local',
    'dsh-bad/id',
    'gateway-',
    'gateway-local',
    'gateway-with space',
    'ssh-',
    'ssh-local',
    'ssh-bad/id',
    'ssh-a.b',
    'ssh-with space',
    'ssh-服务器',
    `ssh-${'a'.repeat(65)}`,
  ]) {
    assert.equal(validateNotificationRequest(makeRequest({ sourceId })).ok, false, sourceId);
  }
});
test('validateNotificationRequest accepts only the authoritative proof wire format', () => {
  assert.equal(validateNotificationRequest(makeRequest({ sourceId: 'local', sourceFingerprint: 'local' })).ok, true)
  assert.equal(validateNotificationRequest(makeRequest({ sourceId: 'local', sourceFingerprint: 'a'.repeat(64) })).ok, false)
  assert.equal(validateNotificationRequest(makeRequest({ sourceId: 'dsh-valid', sourceFingerprint: 'a'.repeat(64) })).ok, true)
  assert.equal(validateNotificationRequest(makeRequest({ sourceId: 'gateway-valid', sourceFingerprint: 'a'.repeat(64) })).ok, true)
  assert.equal(validateNotificationRequest(makeRequest({ sourceId: 'ssh-valid', sourceFingerprint: 'a'.repeat(64) })).ok, true)
  for (const sourceFingerprint of ['', 'local', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
    assert.equal(validateNotificationRequest(makeRequest({ sourceId: 'gateway-valid', sourceFingerprint })).ok, false, sourceFingerprint)
  }
});
test('validateNotificationRequest: rejects non-object payloads', () => {
  assert.equal(validateNotificationRequest(null).ok, false);
  assert.equal(validateNotificationRequest(undefined).ok, false);
  assert.equal(validateNotificationRequest('x').ok, false);
  assert.equal(validateNotificationRequest(42).ok, false);
  assert.equal(validateNotificationRequest(['a']).ok, false);
});
test('validateNotificationRequest: rejects empty/missing string fields', () => {
  assert.equal(validateNotificationRequest(makeRequest({ sourceId: '' })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ sourceId: undefined as unknown as string })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ sessionId: '' })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ sessionId: 7 as unknown as string })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ title: '' })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ title: 42 as unknown as string })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ body: '' })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ body: null as unknown as string })).ok, false);
});
test('validateNotificationRequest: test kind exempts the empty sessionId (settings-page test button)', () => {
  // 设置页「发送测试通知」没有会话上下文（sessionId: ''）——'test' 是唯一豁免。
  const testEmpty = validateNotificationRequest(makeRequest({ kind: 'test', sessionId: '' }));
  assert.ok(testEmpty.ok, 'test + 空 sessionId 必须合法');
  if (testEmpty.ok) assert.equal(testEmpty.request.sessionId, '');
  // 非 test 空 sessionId 仍拒绝。
  assert.equal(validateNotificationRequest(makeRequest({ sessionId: '' })).ok, false);
  // test 的 sourceId/title/body 仍受非空与长度约束（豁免只限 sessionId）。
  assert.equal(validateNotificationRequest(makeRequest({ kind: 'test', title: '' })).ok, false);
});
test('validateNotificationRequest: enforces field length caps after source semantics', () => {
  const longSource = makeRequest({ sourceId: 'x'.repeat(257) });
  assert.equal(validateNotificationRequest(longSource).ok, false);

  const longSession = makeRequest({ sessionId: 'y'.repeat(257) });
  assert.equal(validateNotificationRequest(longSession).ok, false);
  assert.ok(validateNotificationRequest(makeRequest({ sessionId: 'y'.repeat(256) })).ok, '256 边界合法');

  const longTitle = makeRequest({ title: 'z'.repeat(257) });
  assert.equal(validateNotificationRequest(longTitle).ok, false);
  assert.ok(validateNotificationRequest(makeRequest({ title: 'z'.repeat(256) })).ok, '256 边界合法');

  const longBody = makeRequest({ body: 'w'.repeat(513) });
  assert.equal(validateNotificationRequest(longBody).ok, false);
  assert.ok(validateNotificationRequest(makeRequest({ body: 'w'.repeat(512) })).ok, '512 边界合法');
});
test('validateNotificationRequest: rejects bad kind and non-boolean requireHidden', () => {
  assert.equal(validateNotificationRequest(makeRequest({ kind: 'error' as NotificationRequest['kind'] })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ kind: 'completed' as NotificationRequest['kind'] })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ kind: '' as NotificationRequest['kind'] })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ requireHidden: 'yes' as unknown as boolean })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ requireHidden: 1 as unknown as boolean })).ok, false);
  assert.equal(validateNotificationRequest(makeRequest({ requireHidden: undefined as unknown as boolean })).ok, false);
});
test('validateNotificationRequest: unknown extra fields ignored (whitelist semantics)', () => {
  const extra = { ...makeRequest(), futureField: 'x', secret: 42 };
  const result = validateNotificationRequest(extra);
  assert.ok(result.ok, '白名单校验只检查必要字段');
});
test('validateNotificationRequest: the optional watermark must be a non-negative safe integer', () => {
  // 缺省（旧调用方）：字段保持缺席，校验后的 request 与升级前逐字一致。
  const absent = validateNotificationRequest(makeRequest());
  assert.ok(absent.ok);
  if (absent.ok) assert.equal('watermark' in absent.request, false, '缺省不得凭空补出 watermark 键');
  // 0 是合法水位（不得被 `?? null` 折叠成缺省）。
  const zero = validateNotificationRequest(makeRequest({ watermark: 0 }));
  assert.ok(zero.ok);
  if (zero.ok) assert.equal(zero.request.watermark, 0);
  const boundary = validateNotificationRequest(makeRequest({ watermark: Number.MAX_SAFE_INTEGER }));
  assert.ok(boundary.ok, 'MAX_SAFE_INTEGER 边界合法');
  const stamped = validateNotificationRequest(makeRequest({ watermark: 1_700_000_000_000 }));
  assert.ok(stamped.ok);
  if (stamped.ok) assert.equal(stamped.request.watermark, 1_700_000_000_000);
  for (const watermark of [1.5, -1, 'x', null, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      validateNotificationRequest(makeRequest({ watermark: watermark as unknown as number })).ok,
      false,
      `watermark ${String(watermark)} 必须被校验拒（不归一、不静默）`,
    );
  }
});
test('BoundedActiveNotifications: constructor rejects non-positive or fractional limits', () => {
  assert.throws(() => new BoundedActiveNotifications(0), RangeError);
  assert.throws(() => new BoundedActiveNotifications(-1), RangeError);
  assert.throws(() => new BoundedActiveNotifications(1.5), RangeError);
  assert.equal(new BoundedActiveNotifications(1).size, 0);
});
test('BoundedActiveNotifications: grows below the limit without evicting', () => {
  const registry = new BoundedActiveNotifications<string>(3);
  assert.equal(registry.add('a', null), null);
  assert.equal(registry.add('b', null), null);
  assert.equal(registry.add('c', null), null);
  assert.equal(registry.size, 3);
  assert.ok(registry.has('a') && registry.has('b') && registry.has('c'));
});
test('BoundedActiveNotifications: full add evicts the oldest (FIFO) and returns it — never rejects', () => {
  const registry = new BoundedActiveNotifications<string>(3);
  registry.add('a', null);
  registry.add('b', null);
  registry.add('c', null);
  const evicted = registry.add('d', null);
  assert.equal(evicted, 'a', '最旧插入项先被淘汰');
  assert.equal(registry.size, 3, '硬上界不变');
  assert.equal(registry.has('a'), false, '被淘汰项已离开登记');
  assert.ok(registry.has('b') && registry.has('c') && registry.has('d'));
  // 连续满员添加继续按插入序淘汰：b → c → d。
  assert.equal(registry.add('e', null), 'b');
  assert.equal(registry.add('f', null), 'c');
  assert.equal(registry.add('g', null), 'd');
  assert.equal(registry.size, 3);
});
test('BoundedActiveNotifications: delete frees capacity so the next add evicts nothing', () => {
  const registry = new BoundedActiveNotifications<string>(3);
  registry.add('a', null);
  registry.add('b', null);
  registry.add('c', null);
  registry.delete('a');
  assert.equal(registry.size, 2);
  assert.equal(registry.add('d', null), null, '有空位不淘汰');
  assert.equal(registry.size, 3);
  assert.ok(registry.has('b') && registry.has('c') && registry.has('d'));
});
test('BoundedActiveNotifications: eviction order follows surviving insertion order', () => {
  const registry = new BoundedActiveNotifications<string>(3);
  registry.add('a', null);
  registry.add('b', null);
  registry.add('c', null);
  registry.delete('b'); // 存活顺序 a → c
  assert.equal(registry.add('d', null), null, '有空位（size 2 < 3）不淘汰');
  assert.equal(registry.add('e', null), 'a', '再满员时淘汰最早插入的存活项 a');
  // 存活顺序 c → d → e
  registry.delete('c');
  assert.equal(registry.add('f', null), null, '删除腾位后不淘汰');
  assert.equal(registry.add('g', null), 'd', '淘汰按剩余插入序（d 早于 e、f）');
  assert.equal(registry.size, 3);
  assert.ok(registry.has('e') && registry.has('f') && registry.has('g'));
});
test('BoundedActiveNotifications: duplicate add is a no-op that keeps the original token', () => {
  const registry = new BoundedActiveNotifications<string>(2);
  const token = { sourceId: 'dsh-x1', fingerprint: 'a'.repeat(64), generation: 7 };
  registry.add('n', token);
  assert.equal(registry.add('n', null), null, '重复登记不淘汰、不替换');
  const pairs = [...registry.entries()];
  assert.equal(pairs.length, 1);
  assert.deepEqual(pairs[0][1], token, '原 token 保留（click 路由不受影响）');
});
test('BoundedActiveNotifications: entries() yields live insertion-ordered pairs and tolerates delete-during-iteration', () => {
  const registry = new BoundedActiveNotifications<string>(5);
  registry.add('a', null);
  registry.add('b', null);
  registry.add('c', null);
  const seen: string[] = [];
  for (const [item, token] of registry.entries()) {
    seen.push(item);
    if (item === 'a') registry.delete(item); // 边迭代边删（Map 语义安全）
    assert.ok(token === null);
  }
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.equal(registry.size, 2);
  assert.ok(!registry.has('a'));
});

// ---------------------------------------------------------------------------
// Electron 通知投递失败的诚实面（Windows）：只保留 OS/本地原文（空 detail
// 归一为 'no detail'），不回填已移除的 macOS Electron 授权/抑制归因。
// ---------------------------------------------------------------------------
test('S-44 describeNativeNotificationFailure: keeps raw OS/local detail without macOS authorization rewording', () => {
  assert.equal(describeNativeNotificationFailure('win32', 'failed', 'toast failed'), 'toast failed');
  assert.equal(describeNativeNotificationFailure('win32', 'timed-out', 'timeout'), 'timeout');
  assert.equal(describeNativeNotificationFailure('win32', 'threw', 'listener boom'), 'listener boom');
  assert.equal(describeNativeNotificationFailure('win32', 'closed', 'notification closed before show'), 'notification closed before show');
  assert.equal(describeNativeNotificationFailure('win32', undefined, 'plain'), 'plain');
  assert.match(describeNativeNotificationFailure('win32', 'failed', '   '), /no detail/);
});
test('S-44 classifyNativeNotificationFailure: Windows OS policy refusals are permanent like Swift denied, others stay retryable default', () => {
  assert.equal(
    classifyNativeNotificationFailure('win32', 'failed', 'Notification failed - Settings prevent the notification from being delivered. (HRESULT: -2143420143)'),
    'permanent',
  );
  assert.equal(
    classifyNativeNotificationFailure('win32', 'failed', 'Notification failed - Settings prevent the notification type from being delivered. (HRESULT: -2143420140)'),
    'permanent',
  );
  assert.equal(
    classifyNativeNotificationFailure('win32', 'failed', 'Notification failed - Application capabilities prevent the notification from being delivered. (HRESULT: -2143420142)'),
    'permanent',
  );
  assert.equal(
    classifyNativeNotificationFailure('win32', 'failed', 'Notification failed - The notification platform does not have the proper privileges to complete the request. (HRESULT: -2143419896)'),
    'permanent',
  );
  assert.equal(classifyNativeNotificationFailure('win32', 'timed-out', 'Settings prevent the notification from being delivered.'), undefined);
  assert.equal(classifyNativeNotificationFailure('win32', 'failed', 'Notification failed - The notification platform is unavailable. (HRESULT: -2143420155)'), undefined);
  assert.equal(classifyNativeNotificationFailure('win32', 'failed', 'toast failed'), undefined);
  assert.equal(classifyNativeNotificationFailure('freebsd', 'failed', 'Settings prevent the notification from being delivered.'), undefined);
});
test('S-44 electron-edges routes every Electron delivery failure through the honest describer', () => {
  // electron-edges imports electron, so the wiring is pinned on comment-stripped
  // source: the raw outcome must be translated before core's claim release.
  const source = stripComments(readFileSync(new URL('../../electron/electron-edges.ts', import.meta.url), 'utf8'));
  assert.match(source, /describeNativeNotificationFailure\(process\.platform, outcome\.reason, outcome\.error\)/,
    'the NOTIFY host leg must surface the OS failure verbatim');
  assert.match(source, /showNativeNotificationHonestly\(created\)/,
    'the honest-show settlement must remain the single source of the outcome');
  assert.doesNotMatch(source, /darwin/i, 'Electron macOS support was removed from the HostEdges edge');
  assert.doesNotMatch(source, /sound\s*:/, 'Electron notifications carry no macOS sound option');
});
