/**
 * Gateway chamber apply-state matrix (design 21 §6.2/§6.6): the pure derivation that turns
 * GET /chamber/plugins {hostState, restartPending} into a per-row claim, the badge mapping,
 * the one apply-entry hint, and the row-level precedence (cache drift / absent cache /
 * localOnly exclusion / old gateway). Plain node:test — no dsh, no React.
 *
 * The honesty ceiling this file pins: an UPLOAD never proves a running dsh loaded a copy.
 * 'applied' exists only for hostState ready/degraded + restartPending === false; every
 * absent/null/unrecognized input is 'unknown', never "applied".
 */

import { test } from 'node:test'
const EXAMPLE_PACKAGE = "@dsh-chamber/example-seed"
import assert from 'node:assert/strict'
import {
  GIT_WORKTREE_PACKAGE,
  HOST_GRAPH_PACKAGE,
  OPEN_IN_PACKAGE,
  chamberApplyBadge,
  chamberApplyHintKey,
  chamberApplyState,
  deriveChamberRows,
  type ChamberApplyState,
  type ChamberPackageState,
  type ChamberRowDescriptor,
  type ChamberSeedCacheState,
} from '../../src/client/plugin-inventory-text.ts'
import { en, zh } from '../../src/locales.ts'

const APPLICABLE = [HOST_GRAPH_PACKAGE, GIT_WORKTREE_PACKAGE, EXAMPLE_PACKAGE] as const

function pkg(name: string, over: Partial<ChamberPackageState> = {}): ChamberPackageState {
  return { insertId: `insert:${name}`, name, installed: true, patched: true, version: '1.2.3', live: true, ...over }
}

/** The registry rows as the desktop projects them (all injected, version 1.2.3). */
const EXPECTED: readonly ChamberPackageState[] = APPLICABLE.map(name => pkg(name))

/** A cache that holds every applicable package at the SAME version (no drift). */
function cache(
  hostState: string | null | undefined,
  restartPending: boolean | null | undefined,
): ChamberSeedCacheState {
  return {
    ...(hostState === undefined ? {} : { hostState }),
    items: APPLICABLE.map(name => ({
      name,
      version: '1.2.3',
      ...(restartPending === undefined ? {} : { restartPending }),
    })),
  }
}

const BASE = {
  target: 'gateway' as const,
  cacheRead: true,
  hostState: 'ready',
  restartPending: false,
  driftState: 'match' as const,
  cacheNotSynced: false,
  cacheAbsent: false,
}

function state(over: Partial<Parameters<typeof chamberApplyState>[0]> = {}): ChamberApplyState | null {
  return chamberApplyState({ ...BASE, ...over })
}

function rowsFor(seedCache: ChamberSeedCacheState | null): ChamberRowDescriptor[] {
  return deriveChamberRows({
    target: 'gateway',
    expected: EXPECTED,
    localManifestChamber: EXPECTED,
    remoteChamber: null,
    inventory: null,
    seedCache,
    localSideFailed: false,
  })
}

/* ---- the phase matrix (design 21 §6.2/§6.6) ---- */

test('matrix: ready/degraded claim only from a PROVEN restartPending', () => {
  for (const hostState of ['ready', 'degraded']) {
    assert.equal(state({ hostState, restartPending: true }), 'restart-pending', hostState)
    assert.equal(state({ hostState, restartPending: false }), 'applied', hostState)
    assert.equal(state({ hostState, restartPending: null }), 'unknown', `${hostState} + null must never claim applied`)
    assert.equal(state({ hostState, restartPending: undefined }), 'unknown', `${hostState} + absent must never claim applied`)
  }
})

test('matrix: stopped/error/restart-exhausted mean synced-next-start or seeded, never applied', () => {
  for (const hostState of ['stopped', 'error', 'restart-exhausted']) {
    assert.equal(state({ hostState, restartPending: true }), 'synced-next-start', hostState)
    assert.equal(state({ hostState, restartPending: false }), 'seeded', hostState)
    assert.equal(state({ hostState, restartPending: null }), 'unknown', hostState)
    assert.equal(state({ hostState, restartPending: undefined }), 'unknown', hostState)
  }
})

test('matrix: starting/restarting are transitional whatever the disk comparison says', () => {
  for (const hostState of ['starting', 'restarting']) {
    for (const restartPending of [true, false, null, undefined]) {
      assert.equal(state({ hostState, restartPending }), 'transitional', `${hostState} + ${String(restartPending)}`)
    }
  }
})

test('matrix: absent/null/unrecognized hostState is unknown; an unread cache or non-gateway target claims nothing', () => {
  // The old-gateway face: the field is absent, so even a (contradictory) true pending cannot claim.
  assert.equal(state({ hostState: undefined, restartPending: true }), 'unknown')
  assert.equal(state({ hostState: null, restartPending: false }), 'unknown')
  // A future/unrecognized state string is never guessed into a group. 'none' has no
  // ConnectionState producer; it is NOT a down-group sentinel (defensive lock).
  assert.equal(state({ hostState: 'quarantined', restartPending: false }), 'unknown')
  assert.equal(state({ hostState: 'none', restartPending: true }), 'unknown', "'none' is never a down-group claim")
  assert.equal(state({ hostState: 'none', restartPending: false }), 'unknown')
  assert.equal(state({ cacheRead: false }), null)
  assert.equal(state({ target: 'local' }), null)
  assert.equal(state({ target: 'ssh' }), null)
  assert.equal(state({ target: 'http' }), null)
})

test('drift dominates: no apply claim for ANY host state and no restart prompt', () => {
  for (const hostState of ['ready', 'degraded', 'stopped', 'error', 'restart-exhausted']) {
    assert.equal(state({ hostState, restartPending: true, driftState: 'drift' }), 'drift', hostState)
  }
  assert.equal(state({ hostState: 'ready', restartPending: false, driftState: 'drift' }), 'drift')
  assert.equal(chamberApplyBadge('drift'), null, 'the version cell already renders 版本漂移 — no second claim')
  assert.equal(chamberApplyHintKey([{ applyState: 'drift' }], 'ready'), null, 'a drifted row must not prompt a restart')
})

test('an absent cache copy keeps the existing 未同步 state: not-synced, no apply claim', () => {
  assert.equal(state({ cacheAbsent: true, restartPending: true, driftState: null }), 'not-synced')
  assert.equal(state({ cacheNotSynced: true, restartPending: true, driftState: 'absent-cache' }), 'not-synced')
  assert.equal(chamberApplyBadge('not-synced'), null)
  assert.equal(chamberApplyHintKey([{ applyState: 'not-synced' }], 'ready'), null)
})

/* ---- presentation mapping ---- */

test('badge mapping: one DISTINCT label key per claim (applied never reuses 已生效)', () => {
  const expected: ReadonlyArray<readonly [ChamberApplyState, string, string]> = [
    ['restart-pending', 'chamberRestartPending', 'warn'],
    ['applied', 'chamberApplied', 'ok'],
    ['synced-next-start', 'chamberNextStart', 'muted'],
    ['seeded', 'chamberSeeded', 'muted'],
    ['transitional', 'chamberApplyTransitional', 'muted'],
    ['unknown', 'chamberApplyUnknown', 'muted'],
  ]
  for (const [applyState, labelKey, tone] of expected) {
    assert.deepEqual(chamberApplyBadge(applyState), { labelKey, tone }, applyState)
  }
  assert.equal(chamberApplyBadge(null), null, 'no apply dimension = no marker')
})

test('apply hint keys: pending work names its action; unknown names its CAUSE and never a restart', () => {
  const hint = chamberApplyHintKey
  // Nothing to point at.
  assert.equal(hint([], 'ready'), null)
  assert.equal(hint([
    { applyState: 'applied' }, { applyState: 'seeded' }, { applyState: 'transitional' },
    { applyState: 'drift' }, { applyState: 'not-synced' }, { applyState: null },
  ], 'ready'), null)
  // Proven pending + running host => the EXISTING restart entries (card + settings section).
  for (const hostState of ['ready', 'degraded']) {
    assert.equal(hint([{ applyState: 'restart-pending' }], hostState), 'chamberApplyHint', hostState)
  }
  // Proven pending + down host => the connection card's 启动实例 start action (never a restart).
  for (const hostState of ['stopped', 'error', 'restart-exhausted']) {
    assert.equal(hint([{ applyState: 'synced-next-start' }], hostState), 'chamberStartHint', hostState)
  }
  // Unknown + a PRESENT hostState = the gateway answered but could not read the seeded copy:
  // refresh. Every recognized state (and even an unrecognized present string) names the cause.
  for (const hostState of ['ready', 'degraded', 'stopped', 'error', 'restart-exhausted', 'starting', 'restarting', 'none']) {
    assert.equal(hint([{ applyState: 'unknown' }], hostState), 'chamberApplyUnknownHint', hostState)
  }
  assert.equal(hint([{ applyState: 'unknown' }], null), 'chamberApplyUnknownHint',
    'a present-but-null field is a new-gateway answer, not the old-gateway face')
  // Unknown + hostState ABSENT = an old gateway that cannot report at all: upgrade.
  assert.equal(hint([{ applyState: 'unknown' }], undefined), 'chamberOldGatewayHint')
  // Priority: pending work > unknown.
  assert.equal(hint([{ applyState: 'unknown' }, { applyState: 'restart-pending' }], 'ready'), 'chamberApplyHint')
  assert.equal(hint([{ applyState: 'unknown' }, { applyState: 'synced-next-start' }], 'stopped'), 'chamberStartHint')
})

/* ---- row derivation (the projection flows through deriveChamberRows) ---- */

test('version-only: cache version = local, pending=false, hostState ready => applied; stopped => seeded', () => {
  // The required version-only case: the MANIFEST fields are equal by definition (the
  // gateway compares {type,main,exports,imports} and ignores version/description), so the
  // disk fact here is version-matched and the host state alone decides the claim.
  const applied = rowsFor(cache('ready', false))
  assert.equal(applied.length, APPLICABLE.length)
  for (const row of applied) {
    assert.equal(row.driftState, 'match', 'equal versions = no drift')
    assert.equal(row.applyState, 'applied')
    assert.deepEqual(chamberApplyBadge(row.applyState), { labelKey: 'chamberApplied', tone: 'ok' })
  }
  assert.equal(chamberApplyHintKey(applied, 'ready'), null)

  const seeded = rowsFor(cache('stopped', false))
  for (const row of seeded) assert.equal(row.applyState, 'seeded', 'host down + equal copy = already seeded, applies next start')
  assert.equal(chamberApplyHintKey(seeded, 'stopped'), null)

  const pendingRestart = rowsFor(cache('ready', true))
  for (const row of pendingRestart) assert.equal(row.applyState, 'restart-pending')
  assert.equal(chamberApplyHintKey(pendingRestart, 'ready'), 'chamberApplyHint')
})

test('old gateway (new fields absent): unknown + hint, never applied', () => {
  const rows = rowsFor({ items: APPLICABLE.map(name => ({ name, version: '1.2.3' })) })
  assert.equal(rows.length, APPLICABLE.length)
  for (const row of rows) {
    assert.equal(row.applyState, 'unknown')
    assert.deepEqual(chamberApplyBadge(row.applyState), { labelKey: 'chamberApplyUnknown', tone: 'muted' })
  }
  assert.equal(chamberApplyHintKey(rows, undefined), 'chamberOldGatewayHint',
    'absent hostState = the old-gateway face: upgrade the gateway, never a restart')
})

test('drift dominates at the row level while the other rows keep their own claims', () => {
  const local = [
    pkg(HOST_GRAPH_PACKAGE, { version: '1.0.0' }),
    pkg(GIT_WORKTREE_PACKAGE),
    pkg(EXAMPLE_PACKAGE),
  ]
  const rows = deriveChamberRows({
    target: 'gateway',
    expected: local,
    localManifestChamber: local,
    remoteChamber: null,
    inventory: null,
    seedCache: {
      hostState: 'ready',
      items: [
        { name: HOST_GRAPH_PACKAGE, version: '1.2.3', restartPending: true },
        { name: GIT_WORKTREE_PACKAGE, version: '1.2.3', restartPending: false },
        { name: EXAMPLE_PACKAGE, version: '1.2.3', restartPending: true },
      ],
    },
    localSideFailed: false,
  })
  const drifted = rows.find(row => row.name === HOST_GRAPH_PACKAGE)!
  assert.equal(drifted.driftState, 'drift')
  assert.equal(drifted.applyState, 'drift', 'drift dominates the pending restart claim')
  assert.equal(chamberApplyBadge(drifted.applyState), null)
  assert.equal(rows.find(row => row.name === GIT_WORKTREE_PACKAGE)!.applyState, 'applied')
  assert.equal(chamberApplyHintKey(rows, 'ready'), 'chamberApplyHint', 'the archive row still has a real pending restart')
  assert.equal(chamberApplyHintKey([drifted], 'ready'), null, 'the drifted row itself asks for a sync, not a restart')
})

test('a whole-absent cache and an unread cache never claim an apply state', () => {
  const wholeAbsent = rowsFor({ hostState: 'ready', items: [] })
  for (const row of wholeAbsent) {
    assert.equal(row.cacheAbsent, true)
    assert.equal(row.applyState, 'not-synced')
    assert.equal(chamberApplyBadge(row.applyState), null)
  }
  assert.equal(chamberApplyHintKey(wholeAbsent, 'ready'), null)
  const unread = rowsFor(null)
  for (const row of unread) {
    assert.equal(row.applyState, null, 'no projection = no claim')
    assert.equal(chamberApplyBadge(row.applyState), null)
  }
  assert.equal(chamberApplyHintKey(unread, undefined), null)
})

test('localOnly registry rows are outside the apply matrix', () => {
  const expected = [...EXPECTED, pkg(OPEN_IN_PACKAGE, { localOnly: true })]
  const rows = deriveChamberRows({
    target: 'gateway',
    expected,
    localManifestChamber: expected,
    remoteChamber: null,
    inventory: null,
    seedCache: {
      hostState: 'ready',
      items: [
        ...APPLICABLE.map(name => ({ name, version: '1.2.3', restartPending: true })),
        // A stray cache entry for the local-only row: it must not become a table row or a claim.
        { name: OPEN_IN_PACKAGE, version: '1.2.3', restartPending: true },
      ],
    },
    localSideFailed: false,
  })
  assert.deepEqual(rows.map(row => row.name), [...APPLICABLE])
  for (const row of rows) assert.equal(row.applyState, 'restart-pending')
})

/* ---- locale locks ---- */

test('locale: the apply-state key family is zh/en paired and the sync note stays neutral', () => {
  const keys = [
    'chamberRestartPending', 'chamberNextStart', 'chamberSeeded', 'chamberApplied',
    'chamberApplyTransitional', 'chamberApplyUnknown',
    'chamberApplyHint', 'chamberStartHint', 'chamberApplyUnknownHint', 'chamberOldGatewayHint',
    'chamberSyncCacheOnlyHint',
  ] as const
  for (const key of keys) {
    assert.ok(zh[key].trim() !== '', `zh ${key}`)
    assert.ok(en[key].trim() !== '', `en ${key}`)
  }
  // R2 wording: the neutral downstream facts say what they are, not "seeded".
  assert.equal(zh.chamberSeeded, '副本已就绪')
  assert.equal(en.chamberSeeded, 'Seed copy ready')
  assert.equal(zh.chamberNextStart, '下次启动生效')
  assert.equal(en.chamberNextStart, 'Applies on next start')
  // The applied label is DISTINCT from the Loader live label at the TEXT level too: the badge
  // key alone cannot prove the rendered wording (design 21 §6.6).
  assert.equal(zh.chamberApplied, '已装载')
  assert.equal(en.chamberApplied, 'Loaded')
  assert.notEqual(zh.chamberApplied, zh.chamberBadgeLive)
  // The manual sync uploads only: its note may not infer a restart from the upload result
  // (the row-level apply state owns that claim).
  assert.doesNotMatch(zh.chamberSyncUploaded, /重启/u)
  assert.doesNotMatch(en.chamberSyncUploaded, /restart/i)
  // The sync button title says the cache-only truth explicitly.
  assert.match(zh.chamberSyncCacheOnlyHint, /不会重启/u)
  assert.doesNotMatch(zh.chamberSyncCacheOnlyHint, /^重启/u)
  // pending+running names BOTH existing confirmed restart entries, never a new dialog action.
  assert.match(zh.chamberApplyHint, /重启 dsh/u)
  assert.match(zh.chamberApplyHint, /dsh 运行时/u)
  assert.match(en.chamberApplyHint, /Restart dsh/u)
  assert.match(en.chamberApplyHint, /dsh runtime/u)
  // pending+down points at the connection card's 启动实例.
  assert.match(zh.chamberStartHint, /启动实例/u)
  assert.match(en.chamberStartHint, /Start instance/u)
  // The unknown arms name the CAUSE and never a restart (R2 honesty ceiling).
  for (const value of [zh.chamberApplyUnknownHint, zh.chamberOldGatewayHint]) {
    assert.doesNotMatch(value, /重启|重启用/u)
  }
  for (const value of [en.chamberApplyUnknownHint, en.chamberOldGatewayHint]) {
    assert.doesNotMatch(value, /restart/i)
  }
  assert.match(zh.chamberApplyUnknownHint, /dist\/manifest/u)
  assert.match(zh.chamberOldGatewayHint, /升级 Gateway/u)
})
