/**
 * Roster commit (health + instances snapshot pair) behavior.
 *
 * The regression this file pins: a PARTIAL roster (row-level drops, `rosterIncomplete`) must not
 * behave like an authoritative one. The planner keeps confirmed rows/identities (including a
 * missing row and a same-id NEW fingerprint, which is only a candidate) and never retires/settles;
 * only a healthy COMPLETE snapshot retires a same-id replacement exactly once, after which the old
 * durable notification state and native outbox entry are gone. Behavior is driven through the REAL
 * ownership registry + complete ledger + notification outbox, so the durable loss the old code
 * caused (pump dropping the old outbox entry, observer teardown withdrawing pending) is reproduced
 * as a negative assertion.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { epochOf, reincarnate, type SourceRegistry } from '../../../dsh-stream-state/src/index.ts'
import { createCompleteLedger } from '../../src/complete-ledger.ts'
import { SourceOwnershipRegistry } from '../../src/deep-link-activation.ts'
import { planRosterCommit } from '../../src/host/roster-commit.ts'
import { createRosterGate } from '../../src/host/roster-gate.ts'
import { createRemotesStore } from '../../src/host/remotes-store.ts'
import { LOCAL_INSTANCE_ID } from '../../src/local-instance.ts'
import { createNotificationOutbox } from '../../src/notifications/outbox.ts'
import {
  NOTIFICATIONS_V1_KEY, loadNotifications, saveNotifications,
  type NotificationPayload, type NotificationStorageLike,
} from '../../src/notifications/store.ts'
import { sourceIdForInstance } from '../../src/transport-source.ts'
import { commitRosterPlan, type RosterCommitSinks } from '../../src/app-hooks/use-roster-commit.ts'
import type { SshInstanceSpec } from '../../src/global.d.ts'

const FP_OLD = 'a'.repeat(64)
const FP_NEW = 'b'.repeat(64)
const RUN_ID = 'host:turn%2F8'
const PENDING_AT = 1_000

function fixture(id: string, fingerprint: string, transport: 'ssh' | 'http' = 'http'): SshInstanceSpec {
  return {
    id, label: id, kind: 'gateway', transport, host: '127.0.0.1', user: null,
    sshPort: null, remotePort: 8787, serviceName: null, remoteDshHome: null,
    sourceFingerprint: fingerprint, insecureHttp: true,
  }
}

function createStorage(): NotificationStorageLike {
  const map = new Map<string, string>()
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
  }
}

const HEALTHY = { degraded: false, rosterIncomplete: false } as const
const PARTIAL = { degraded: false, rosterIncomplete: true } as const
const DEGRADED = { degraded: true, rosterIncomplete: false } as const

/** One renderer-side roster authority: real owner registry / ledger / outbox + the App sinks. */
function createHarness() {
  const storage = createStorage()
  const alpha = fixture('alpha', FP_OLD)
  const sourceId = sourceIdForInstance(alpha)
  const seeded: NotificationPayload = {
    v: 1,
    notifiedRuns: { [sourceId]: { session: RUN_ID } },
    pending: { [sourceId]: { session: { at: PENDING_AT, watermark: 9 } } },
    outcomes: { [sourceId]: { goalA: 12 } },
  }
  saveNotifications(storage, seeded)
  const loaded = loadNotifications(storage)
  const ledger = createCompleteLedger(loaded.notifiedRuns, {
    pending: loaded.pending, outcomes: loaded.outcomes, now: PENDING_AT + 1_000,
  })
  const outbox = createNotificationOutbox(storage)
  const queued = outbox.enqueue({
    sourceId, sourceFingerprint: FP_OLD, sessionId: 'session', kind: 'complete', completionSeq: 11,
  })
  assert.notEqual(queued, null, 'the old generation has one durable outbox entry')
  const owners = new SourceOwnershipRegistry([LOCAL_INSTANCE_ID])
  const remotesStore = createRemotesStore()
  const gate = createRosterGate()
  const liveRef = { current: new Set<string>([LOCAL_INSTANCE_ID]) }
  let registry: SourceRegistry = {}
  const order: string[] = []
  const retired: string[] = []
  // shell.ts bootTransports 的替身：sourceId → 该壳（或在飞 boot）启动时的传输字。窄重挂
  // sink 在真实 App 里只拆壳 + 换 token，新 boot 才写绑定；这里 sink 直接模拟那次新 boot
  // （模型与生产同形状：绑定 = 当前尝试的传输字）。
  const bootTransports = new Map<string, string>()
  const remounts: string[] = []
  const persist = (): void => {
    saveNotifications(storage, {
      v: 1,
      notifiedRuns: ledger.notifiedRunTable(),
      pending: ledger.pendingTable(),
      outcomes: ledger.outcomesTable(),
    })
  }
  const sinks: RosterCommitSinks = {
    // The App's synchronous retirement entity: owner + shell + facts observers + durable tables.
    retireSources: sourceIds => {
      const set = new Set(sourceIds)
      if (set.size === 0) return
      order.push('retire:' + [...set].sort().join(','))
      for (const id of set) {
        if (id === LOCAL_INSTANCE_ID) continue
        retired.push(id)
        owners.retire([id])
        const hadDurable = ledger.hasDurable(id)
        ledger.withdraw(id)
        ledger.forget(id)
        if (hadDurable) persist()
        outbox.forgetSource(id)
        persist()
      }
    },
    activateSource: (sourceId, fingerprint) => {
      order.push('activate:' + sourceId);
      owners.activate(sourceId, fingerprint);
    },
    reincarnateSource: (sourceId, fingerprint) => {
      registry = reincarnate(registry, { sourceId, fingerprint });
    },
    installInstances: rows => { order.push('install'); remotesStore.setInstances(rows) },
    settleRoster: () => { order.push('settle'); gate.settle() },
    setLive: sourceIds => { order.push('live'); liveRef.current = sourceIds },
    // The narrow remount sink: dispose the old shell + bump the retry token. The replacement
    // boot records its own word; model that successor boot here (same table shape as shell.ts).
    remountShell: sourceId => {
      order.push('remount:' + sourceId);
      remounts.push(sourceId);
      bootTransports.delete(sourceId);
      const row = remotesStore.getSnapshot().instances
        .find(instance => sourceIdForInstance(instance) === sourceId);
      if (row !== undefined) bootTransports.set(sourceId, row.transport);
    },
    refreshStatus: (_instance, sourceId) => { order.push('refresh:' + sourceId) },
  };
  /** Record a booted/in-flight shell (shell.ts bootTransports.set at the boot generation). */
  const boot = (sourceId: string, transport: 'ssh' | 'http'): void => {
    bootTransports.set(sourceId, transport);
  };
  const refresh = (
    health: { degraded: boolean; rosterIncomplete: boolean },
    instances: SshInstanceSpec[],
    bindings: ReadonlyMap<string, string> = bootTransports,
  ) => {
    const plan = planRosterCommit({
      health, instances,
      priorInstances: remotesStore.getSnapshot().instances,
      live: liveRef.current,
      fingerprints: owners.fingerprints(),
      bootTransports: bindings,
    });
    const committed = commitRosterPlan(plan, sinks);
    return { plan, committed };
  };
  return {
    alpha, sourceId, storage, ledger, outbox, owners, remotesStore, gate, liveRef,
    registry: () => registry, order, retired, remounts, bootTransports, boot, refresh, persist,
  };
}

function durable(storage: NotificationStorageLike): NotificationPayload {
  return JSON.parse(storage.getItem(NOTIFICATIONS_V1_KEY) ?? '{}') as NotificationPayload
}

test('partial commit keeps a dropped row displayed with its confirmed identity and pending state', () => {
  const h = createHarness()
  const first = h.refresh(HEALTHY, [h.alpha])
  assert.equal(first.plan.mode, 'complete')
  assert.equal(h.gate.isSettled(), true)
  const displayed = h.remotesStore.getSnapshot().instances
  assert.deepEqual(displayed.map(row => row.id), [h.alpha.id])
  const owner = h.owners.capture(h.sourceId)
  assert.equal(owner?.fingerprint, FP_OLD)
  const liveBefore = h.liveRef.current

  // A row-dropping load (V5-A) answers with a subset: the confirmed row is MISSING from it.
  h.gate.invalidate()
  const { plan } = h.refresh(PARTIAL, [])
  assert.equal(plan.mode, 'partial')
  assert.equal(plan.instances, displayed, 'no visual change: the prior array reference is preserved')
  assert.equal(plan.settle, false, 'a partial answer never settles the roster gate')
  assert.equal(plan.retire.size, 0, 'a partial answer is not a retirement authority')
  assert.equal(plan.activate.length, 0, 'a confirmed source is never re-activated by a partial answer')
  assert.equal(h.gate.isSettled(), false)
  assert.equal(h.liveRef.current, liveBefore, 'last-known live is untouched')
  assert.equal(h.owners.capture(h.sourceId), owner, 'identity object is the same incarnation')
  assert.deepEqual(h.retired, [], 'no retirement edge ran')
  // The durable surfaces the old code deleted through the observer teardown / pump are intact.
  assert.notEqual(h.ledger.pendingEntry(h.sourceId, 'session'), undefined)
  assert.equal(h.ledger.notifiedRun(h.sourceId, 'session'), RUN_ID)
  assert.equal(h.outbox.entries().length, 1)
  const persisted = durable(h.storage)
  assert.notEqual(persisted.pending?.[h.sourceId], undefined, 'disk pending survives the partial answer')
  assert.notEqual(persisted.notifiedRuns?.[h.sourceId], undefined)
  assert.notEqual(loadNotifications(h.storage).pending?.[h.sourceId], undefined, 'reload restores pending')

  // Recovery: the next healthy COMPLETE answer carries the SAME fingerprint on the same roster
  // generation. The confirmed incarnation and every durable notification surface survive it, and
  // the held delivery becomes pump-eligible again without any fingerprint re-proof.
  const queued = h.outbox.entries()[0]
  const recovered = h.refresh(HEALTHY, [fixture('alpha', FP_OLD)])
  assert.equal(recovered.plan.mode, 'complete')
  assert.equal(recovered.plan.retire.size, 0, 'the recovered row is the same incarnation: nothing retires')
  assert.deepEqual(h.retired, [], 'the recovery never crossed a retirement edge')
  assert.equal(h.owners.capture(h.sourceId), owner, 'the owner survives the recovery as the same incarnation object')
  assert.equal(h.owners.capture(h.sourceId)?.fingerprint, FP_OLD)
  assert.equal(h.gate.isSettled(), true, 'the authoritative complete answer settles the roster gate')
  assert.deepEqual([...h.liveRef.current].sort(), [LOCAL_INSTANCE_ID, h.sourceId].sort(),
    'the authoritative live set is installed')
  assert.notEqual(h.ledger.pendingEntry(h.sourceId, 'session'), undefined)
  assert.equal(h.ledger.notifiedRun(h.sourceId, 'session'), RUN_ID)
  assert.notEqual(h.ledger.notifiedRun(h.sourceId, 'session'), undefined)
  assert.equal(h.outbox.entries().length, 1, 'no outbox entry was dropped')
  assert.equal(h.outbox.entries()[0], queued, 'the same pending delivery object survives the recovery')
  // Delivery-pump availability: the held entry is due and its proof still matches the confirmed
  // owner, so the pump delivers it instead of forgetting it on a fingerprint mismatch.
  assert.deepEqual(h.outbox.due().map(entry => entry.key), [queued.key])
  assert.equal(queued.sourceFingerprint, h.owners.capture(h.sourceId)?.fingerprint)
  const recoveredDisk = durable(h.storage)
  assert.notEqual(recoveredDisk.pending?.[h.sourceId], undefined, 'disk pending survives the recovery')
  assert.notEqual(recoveredDisk.notifiedRuns?.[h.sourceId], undefined)
  assert.notEqual(loadNotifications(h.storage).pending?.[h.sourceId], undefined, 'reload after recovery keeps pending')
})

test('partial roster refreshes a restarted producer for a confirmed matching transport only', () => {
  const h = createHarness()
  const prior = { ...h.alpha, statusOwner: 'old' }
  h.refresh(HEALTHY, [prior])
  const owner = h.owners.capture(h.sourceId)
  const { plan } = h.refresh(PARTIAL, [{ ...prior, statusOwner: 'new', label: 'pending rename' }])
  assert.deepEqual(plan.instances, [{ ...prior, statusOwner: 'new' }], 'only the transport projection owner changes')
  assert.deepEqual(plan.refreshStatus, [{ instance: plan.instances[0], sourceId: h.sourceId }])
  assert.equal(h.owners.capture(h.sourceId), owner)
  assert.equal(plan.settle, false)
  const retarget = h.refresh(PARTIAL, [{ ...prior, sshPort: 51, statusOwner: 'different' }]).plan
  assert.deepEqual(retarget.refreshStatus, [], 'an unconfirmed change of transport cannot stamp the old displayed row')
  assert.equal(retarget.instances[0]?.statusOwner, 'new')
})

test('partial commit treats a same-id new fingerprint as a candidate (owner and row stay)', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  const displayed = h.remotesStore.getSnapshot().instances[0]
  const owner = h.owners.capture(h.sourceId)
  const epoch = epochOf(h.registry(), h.sourceId)
  const entry = h.outbox.entries()[0]

  h.gate.invalidate()
  const { plan } = h.refresh(PARTIAL, [fixture('alpha', FP_NEW)])
  assert.equal(plan.mode, 'partial')
  assert.equal(plan.instances[0], displayed, 'the current row object is kept (no candidate row)')
  assert.equal(plan.retire.size, 0)
  assert.equal(plan.settle, false)
  assert.equal(h.owners.capture(h.sourceId), owner, 'the owner is NOT overwritten by the candidate')
  assert.equal(h.owners.capture(h.sourceId)?.fingerprint, FP_OLD)
  assert.equal(epochOf(h.registry(), h.sourceId), epoch, 'the lifecycle ledger keeps the old generation')
  assert.equal(h.remotesStore.getSnapshot().instances[0], displayed)
  // The notification pump matches the outbox entry against the CONFIRMED fingerprint: while the
  // candidate is deferred the old entry still belongs to the live incarnation (not forgotten).
  assert.equal(h.outbox.entries()[0], entry)
  assert.equal(entry.sourceFingerprint, h.owners.capture(h.sourceId)?.fingerprint)
  assert.equal(h.ledger.notifiedRun(h.sourceId, 'session'), RUN_ID)
  assert.deepEqual(h.retired, []);
})

test('the complete snapshot retires a deferred same-id replacement exactly once and clears its run', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  const owner = h.owners.capture(h.sourceId)
  const epoch = epochOf(h.registry(), h.sourceId)
  h.gate.invalidate()
  h.refresh(PARTIAL, [fixture('alpha', FP_NEW)])
  assert.equal(h.gate.isSettled(), false, 'the candidate is not committed by a partial answer')

  // The authoritative complete snapshot observes the new fingerprint: the retirement edge lands
  // here (exactly once), BEFORE the replacement incarnation is activated.
  const replacement = fixture('alpha', FP_NEW)
  const { plan } = h.refresh(HEALTHY, [replacement])
  assert.equal(plan.mode, 'complete')
  assert.deepEqual([...plan.retire], [h.sourceId])
  assert.equal(plan.settle, true)
  assert.equal(h.retired.filter(id => id === h.sourceId).length, 1)
  const retireAt = h.order.lastIndexOf('retire:' + h.sourceId)
  assert.ok(retireAt !== -1 && h.order.indexOf('activate:' + h.sourceId, retireAt) > retireAt,
    'retirement precedes replacement activation')
  const replacementOwner = h.owners.capture(h.sourceId)
  assert.notEqual(replacementOwner, owner);
  assert.equal(replacementOwner?.fingerprint, FP_NEW)
  assert.ok((epochOf(h.registry(), h.sourceId) ?? 0) > (epoch ?? 0), 'the replacement has a new epoch')
  assert.equal(h.remotesStore.getSnapshot().instances[0], replacement, 'the authoritative row replaces the deferred candidate')
  assert.equal(h.gate.isSettled(), true)
  assert.deepEqual([...h.liveRef.current].sort(), [LOCAL_INSTANCE_ID, h.sourceId].sort())
  // The old generation's durable run identity and native outbox entry are gone (AND persisted).
  assert.equal(h.ledger.notifiedRun(h.sourceId, 'session'), undefined)
  assert.equal(h.outbox.entries().length, 0)
  const persisted = durable(h.storage)
  assert.equal(persisted.notifiedRuns?.[h.sourceId], undefined);
  assert.equal(persisted.pending?.[h.sourceId], undefined);
  assert.deepEqual(JSON.parse(h.storage.getItem('dsh-chamber.notification-outbox.v2') ?? '[]'), []);

  // Idempotence: the next complete snapshot with the same fingerprint retires nothing again.
  h.gate.invalidate()
  const again = h.refresh(HEALTHY, [fixture('alpha', FP_NEW)])
  assert.equal(again.plan.retire.size, 0)
  assert.equal(h.retired.filter(id => id === h.sourceId).length, 1)
  assert.equal(h.owners.capture(h.sourceId), replacementOwner, 'same fingerprint = same incarnation')
})

test('partial commit installs and activates a genuinely new source id without touching live', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  const alphaRow = h.remotesStore.getSnapshot().instances[0]
  const liveBefore = h.liveRef.current
  const beta = fixture('beta', 'c'.repeat(64))
  const betaSourceId = sourceIdForInstance(beta)

  h.gate.invalidate()
  const { plan } = h.refresh(PARTIAL, [h.alpha, beta])
  assert.equal(plan.mode, 'partial')
  assert.deepEqual(plan.activate.map(entry => entry.sourceId), [betaSourceId])
  assert.equal(plan.instances[0], alphaRow, 'confirmed row keeps its object identity')
  assert.equal(plan.instances[1], beta, 'the new row is installed so the connection is visible')
  assert.equal(h.liveRef.current, liveBefore, 'partial never updates the authoritative live set')
  const betaOwner = h.owners.capture(betaSourceId)
  assert.equal(betaOwner?.fingerprint, 'c'.repeat(64));
  assert.equal(epochOf(h.registry(), betaSourceId), 1);

  // The next complete snapshot confirms the same incarnation: no second activation/epoch bump.
  h.gate.invalidate()
  const confirmed = h.refresh(HEALTHY, [h.alpha, beta])
  assert.equal(confirmed.plan.retire.size, 0)
  assert.equal(h.owners.capture(betaSourceId), betaOwner)
  assert.equal(epochOf(h.registry(), betaSourceId), 1)
  assert.ok(h.liveRef.current.has(betaSourceId), 'the complete snapshot makes it authoritative')
  assert.equal(h.gate.isSettled(), true)
})

test('a degraded registry answer commits nothing', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  const displayed = h.remotesStore.getSnapshot().instances
  const owner = h.owners.capture(h.sourceId)
  const calls: string[] = []
  const probe: RosterCommitSinks = {
    retireSources: () => { calls.push('retire') },
    activateSource: (sourceId, fingerprint) => { calls.push('activate:' + sourceId + '@' + fingerprint) },
    reincarnateSource: sourceId => { calls.push('reincarnate:' + sourceId) },
    installInstances: () => { calls.push('install') },
    settleRoster: () => { calls.push('settle') },
    setLive: () => { calls.push('live') },
    remountShell: () => { calls.push('remount') },
    refreshStatus: () => { calls.push('refresh') },
  };
  const plan = planRosterCommit({
    health: DEGRADED, instances: [], priorInstances: displayed,
    live: h.liveRef.current, fingerprints: h.owners.fingerprints(), bootTransports: new Map(),
  });
  assert.equal(plan.mode, 'degraded')
  assert.equal(plan.instances, displayed, 'a degraded answer installs nothing')
  assert.equal(plan.activate.length, 0)
  assert.equal(plan.retire.size, 0)
  assert.equal(plan.settle, false)
  assert.equal(commitRosterPlan(plan, probe), false, 'the executor refuses to commit a degraded plan')
  assert.deepEqual(calls, [], 'no sink ran for a degraded plan')
  assert.equal(h.remotesStore.getSnapshot().instances, displayed)
  assert.equal(h.owners.capture(h.sourceId), owner)
})

test('a complete empty roster retires every remote source authoritatively', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  const beta = fixture('beta', 'c'.repeat(64))
  const betaSourceId = sourceIdForInstance(beta)
  h.refresh(HEALTHY, [h.alpha, beta])
  h.gate.invalidate()
  const { plan } = h.refresh(HEALTHY, [])
  assert.equal(plan.mode, 'complete')
  assert.deepEqual([...plan.retire].sort(), [h.sourceId, betaSourceId].sort())
  assert.deepEqual([...h.liveRef.current], [LOCAL_INSTANCE_ID])
  assert.deepEqual(h.remotesStore.getSnapshot().instances, [])
  assert.equal(h.owners.size, 1, 'only the always-active local owner remains')
  assert.equal(h.outbox.entries().length, 0)
  assert.equal(durable(h.storage).notifiedRuns?.[h.sourceId], undefined)
  assert.equal(h.gate.isSettled(), true)
})

test('invalid lifecycle proofs are omitted in every mode with the single loud diagnostic', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  const prior = h.remotesStore.getSnapshot().instances
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args) };
  try {
    // complete: the malformed row is omitted from the installed authoritative set.
    const complete = planRosterCommit({
      health: HEALTHY, instances: [fixture('beta', 'not-a-proof')], priorInstances: prior,
      live: h.liveRef.current, fingerprints: h.owners.fingerprints(), bootTransports: new Map(),
    });
    assert.equal(complete.mode, 'complete')
    assert.deepEqual(complete.instances, [], 'no row without a valid proof is installed')
    assert.equal(complete.activate.length, 0)
    assert.ok(errors.some(args => String(args[0]).includes('invalid authoritative lifecycle proof')),
      'the omitted row is diagnosed loudly once');
    // partial: a malformed replacement row for a confirmed source keeps the current row.
    const partial = planRosterCommit({
      health: PARTIAL, instances: [fixture('alpha', 'still-not-a-proof')], priorInstances: prior,
      live: h.liveRef.current, fingerprints: h.owners.fingerprints(), bootTransports: new Map(),
    });
    assert.equal(partial.mode, 'partial')
    assert.equal(partial.instances, prior)
    assert.equal(partial.activate.length, 0)
    assert.equal(partial.retire.size, 0)
  } finally {
    console.error = original;
  }
})

test('a complete snapshot with a changed transport plans one narrow remount (no retirement)', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  assert.deepEqual(h.remounts, [], 'no booted shell = no remount')
  const owner = h.owners.capture(h.sourceId)
  const queued = h.outbox.entries()[0]

  // The shell was booted under the OLD word (ssh) while the authoritative row now says http.
  // This is a transport MECHANISM switch, not a source identity change.
  h.boot(h.sourceId, 'ssh')
  h.gate.invalidate()
  const { plan } = h.refresh(HEALTHY, [fixture('alpha', FP_OLD, 'http')])
  assert.equal(plan.mode, 'complete')
  assert.equal(plan.retire.size, 0, 'a mechanism switch retires nothing')
  assert.deepEqual(plan.remount, [{ sourceId: h.sourceId, instanceId: 'alpha', transport: 'http' }])
  assert.deepEqual(h.remounts, [h.sourceId], 'the narrow sink ran once for the live source')
  assert.deepEqual(h.retired, [], 'the narrow sink never crosses the retirement edge')
  // Hard order: the authoritative row is installed and live before the shell remount; the
  // per-row status refresh follows it.
  // Later occurrences matter: the first commit already recorded install/live/refresh.
  const at = (entry: string): number => h.order.lastIndexOf(entry)
  assert.ok(at('install') !== -1)
  assert.ok(at('remount:' + h.sourceId) > at('install'), 'install precedes remount')
  assert.ok(at('remount:' + h.sourceId) > at('live'), 'live precedes remount')
  assert.ok(at('refresh:' + h.sourceId) > at('remount:' + h.sourceId), 'remount precedes refreshStatus')
  // Durable notification surfaces and the incarnation are untouched by the narrow path.
  assert.equal(h.owners.capture(h.sourceId), owner, 'the same incarnation object survives')
  assert.equal(h.owners.capture(h.sourceId)?.fingerprint, FP_OLD)
  assert.equal(h.ledger.notifiedRun(h.sourceId, 'session'), RUN_ID)
  assert.notEqual(h.ledger.pendingEntry(h.sourceId, 'session'), undefined)
  assert.equal(h.outbox.entries()[0], queued, 'the pending delivery object survives the remount')
  assert.notEqual(durable(h.storage).notifiedRuns?.[h.sourceId], undefined, 'the disk ledger survives')
  // Idempotence: the replacement boot recorded the authoritative word, so the SAME snapshot
  // plans no second remount (the request is a function of the current binding vs the row).
  h.gate.invalidate()
  const again = h.refresh(HEALTHY, [fixture('alpha', FP_OLD, 'http')])
  assert.deepEqual(again.plan.remount, [])
  assert.deepEqual(h.remounts, [h.sourceId], 'one remount per mechanism change')
})

test('a lost push cannot lose the remount: the next complete commit reads the boot binding', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [fixture('alpha', FP_OLD, 'http')])
  h.boot(h.sourceId, 'http')
  // The instances-changed push was LOST (no listener ran, no invalidate). The 30s poll / any
  // other refresh reaches the same COMPLETE snapshot; the truth is the binding vs the row, so
  // the reverse direction (http → ssh) remounts exactly like the push path would.
  h.gate.invalidate()
  const { plan } = h.refresh(HEALTHY, [fixture('alpha', FP_OLD, 'ssh')])
  assert.deepEqual(plan.remount, [{ sourceId: h.sourceId, instanceId: 'alpha', transport: 'ssh' }])
  assert.deepEqual(h.remounts, [h.sourceId])
  assert.deepEqual(h.retired, [])
})

test('the retirement edge outranks a remount in the same commit', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  h.boot(h.sourceId, 'http')
  h.gate.invalidate()
  // Same id, NEW fingerprint (sourceRetire) AND a new transport word: only the retirement runs —
  // the retirement path tears the shell down itself (I1: retire wins).
  const { plan } = h.refresh(HEALTHY, [fixture('alpha', FP_NEW, 'ssh')])
  assert.deepEqual([...plan.retire], [h.sourceId])
  assert.deepEqual(plan.remount, [], 'a retired source is never remounted')
  assert.deepEqual(h.remounts, [])
  assert.deepEqual(h.retired, [h.sourceId], 'the retirement edge ran exactly once')
})

test('partial and degraded answers never plan a remount', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  const confirmed = h.remotesStore.getSnapshot().instances
  h.boot(h.sourceId, 'ssh') // the shell is bound to a different word than the displayed row
  h.gate.invalidate()
  const partial = h.refresh(PARTIAL, [fixture('alpha', FP_OLD, 'http')])
  assert.equal(partial.plan.mode, 'partial')
  assert.deepEqual(partial.plan.remount, [], 'a partial snapshot is not a boot-capability authority')
  assert.deepEqual(h.remounts, [])
  assert.equal(h.remotesStore.getSnapshot().instances[0], confirmed[0], 'the prior row is kept')
  h.gate.invalidate()
  const degraded = h.refresh(DEGRADED, [])
  assert.equal(degraded.plan.mode, 'degraded')
  assert.deepEqual(degraded.plan.remount, [])
  assert.equal(degraded.committed, false, 'a degraded plan commits nothing')
  assert.deepEqual(h.remounts, [])
})

test('a complete snapshot whose rows still match the boot binding plans nothing', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  h.boot(h.sourceId, 'http')
  h.gate.invalidate()
  const { plan } = h.refresh(HEALTHY, [fixture('alpha', FP_OLD, 'http')])
  assert.equal(plan.mode, 'complete')
  assert.deepEqual(plan.remount, [])
  assert.deepEqual(h.remounts, [])
})

test('the App delegates the roster refresh to the one hook (no second commit path)', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const app = readFileSync(
    fileURLToPath(new URL('../../src/App.tsx', import.meta.url)), 'utf8');
  const hook = readFileSync(
    fileURLToPath(new URL('../../src/app-hooks/use-roster-commit.ts', import.meta.url)), 'utf8');
  const planner = readFileSync(
    fileURLToPath(new URL('../../src/host/roster-commit.ts', import.meta.url)), 'utf8');
  assert.ok(app.includes('const refreshRemotes = useRosterCommit('), 'App only wires the hook');
  assert.equal(app.includes('await ssh.instances_get()'), false, 'the snapshot pair is not read in App');
  assert.equal(app.includes('await ssh.instances_health()'), false, 'the health probe is not read in App');
  assert.equal(app.includes('planRosterCommit('), false, 'App does not call the planner directly');
  assert.equal(app.includes('rosterGate.settle()'), false, 'only the hook settles');
  assert.equal(hook.split('await ssh.instances_health()').length - 1, 1, 'one health probe');
  assert.equal(hook.split('await ssh.instances_get()').length - 1, 1, 'one roster pull');
  assert.equal(hook.split('remoteRosterRefreshSeqRef.current !== seq').length - 1, 2,
    'both awaits are guarded by the refresh generation');
  assert.equal(hook.split('rosterGate.settle()').length - 1, 1, 'one settle call site');
  assert.equal(hook.split('bootTransportOf(').length - 1, 1,
    'the roster commit hook is the boot-binding consumer (production consumer of shell.ts)');
  assert.equal(planner.split('authoritativeSourceRetirements(').length - 1, 1, 'one retirement differential');
  assert.equal(planner.split('planRemounts(').length - 1, 2, 'one remount planner + its call site');
  assert.equal(planner.split("mode: 'partial'").length - 1, 2, 'plan type arm + the partial plan builder');
  assert.equal(planner.split("mode: 'complete'").length - 1, 2, 'plan type arm + the complete plan builder');
  // The narrow remount sink is App-owned and must never fan out a retirement (that path deletes
  // the durable notification ledger/outbox/facts/owner). Lock the sink body's shape.
  const remountStart = app.indexOf('const remountSourceShell = useCallback')
  assert.ok(remountStart !== -1, 'App owns the narrow remount sink');
  const remountEnd = app.indexOf('[forgetDegradedRetry]', remountStart)
  assert.ok(remountEnd > remountStart, 'the remount sink must have a bounded body')
  const remountBody = app.slice(remountStart, remountEnd)
  assert.equal(remountBody.includes('retireSources'), false,
    'the remount sink must not call retireSources (durable state survives a mechanism switch)');
  assert.ok(remountBody.includes('disposeInstanceShell(sourceId)'), 'the old shell is disposed first')
  assert.ok(remountBody.includes('setRetryTokens'), 'the retry token swaps the container and re-boots')
  assert.ok(remountBody.includes('liveServerIdsRef.current.has(sourceId)'),
    'a retired/unknown source is never remounted (retirement wins)')
  assert.ok(app.includes('remountShell: remountSourceShell'), 'the hook receives the narrow sink')
})

test('overflow reconciliation waits for a healthy roster then retires the mounted old incarnation', () => {
  const h = createHarness()
  h.refresh(HEALTHY, [h.alpha])
  h.boot(h.sourceId, 'ssh')
  const oldOwner = h.owners.capture(h.sourceId)
  h.refresh(DEGRADED, [])
  h.refresh(PARTIAL, [])
  assert.equal(h.owners.capture(h.sourceId), oldOwner)
  assert.deepEqual(h.retired, [])
  h.order.length = 0
  const replacement = fixture('alpha', 'b'.repeat(64))
  const { plan } = h.refresh(HEALTHY, [replacement])
  assert.ok(plan.retire.has(h.sourceId))
  assert.equal(h.owners.capture(h.sourceId)?.fingerprint, 'b'.repeat(64))
  assert.ok(h.order.indexOf('retire:' + h.sourceId) < h.order.indexOf('install'))
})
