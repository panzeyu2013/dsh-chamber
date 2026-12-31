// Run the pure reducers in strip-only mode so non-erasable syntax fails here.
import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // wiring: the declared lifecycle faces (event/effect literals) must each have a
  // producer or executor - a union member nothing performs is a dead promise. G-A.
  wiring: [
    'test/wiring/emission-coverage.test.ts',
  ],
  // forensics: the bounded resident tail buffer every export path drains.
  forensics: [
    'test/forensics/forensics.test.ts',
  ],
  // carrier: the single-owner carrier lifecycle reducer + its throttle tables.
  carrier: [
    'test/carrier/carrier-lifecycle.test.ts',
  ],
  // invariants: implementation-independent properties every reducer must hold
  // for ANY event sequence (full-function totality, action idempotence, rebuild
  // window bound, no-exitless-spinner bound).
  invariants: [
    'test/invariants/reducer-invariants.test.ts',
    // G-B: NaN / Inf / rollback fuzz over every waiting decision - an unusable
    // clock may only hold, never release and never produce a 0 ms deadline.
    'test/invariants/time-discipline.test.ts',
    // G-C: the rolling ledgers are pruned to the window their readers use.
    'test/invariants/ledger-bounds.test.ts',
  ],
  // equivalence: the action normalizer used by scripts/refactor/equivalence.mjs
  // to compare an old wiring against a new one without false-red on wording.
  equivalence: [
    'test/equivalence/action-normalizer.test.ts',
  ],
  // refactor: the differential harness (vector replay + DIVERGENCE ledger
  // cross-check) and its legacy reference adapter.
  refactor: [
    'test/refactor/differential-harness.test.ts',
  ],
  // tables: the TS literals <-> tables.json lockstep (the JSON is what the Swift
  // mirror reads; the literals are what the browser module uses).
  tables: [
    'test/tables/tables-parity.test.ts',
  ],
  // evidence: the observation-validity classifier every chamber liveness deadline
  // consumes (design 14 §D4) — pure, clockless, and the single source of the verdict
  // words the consumers' logs and the persisted page ledger carry.
  evidence: [
    'test/evidence/observation-validity.test.ts',
  ],
  // source: the per-source lifecycle reducer that consolidates the App's six
  // ledgers + three loose fields into one incarnation-keyed object.
  source: [
    'test/source/source-lifecycle.test.ts',
    // the per-source container (incarnation keying + the ref projections the
    // App reads, one ledger at a time).
    'test/source/source-container.test.ts',
    // session-authority: the single running-bit truth reducer + its scenario corpus.
    'test/authority/session-authority.test.ts',
    // the prewarm ledgers' events (Set-shaped ledgers need methods, not views).
    'test/source/source-prewarm-ledger.test.ts',
    // G-D: one source id has one live incarnation - stale events are dropped and
    // the projections never merge two generations of the same id.
    'test/source/incarnation-fence.test.ts',
  ],
  // presentation: the single veil/reveal decision that replaces four
  // independent timers and computes the total bound in one place.
  presentation: [
    // G-E（释放期限半边已并入本文件的 held/actionable 用例）：held 帧携带有限的
    // 绝对 releaseAtMonoMs，planVeilTimer 拒绝为 held 帧装 0 ms 定时器。
    'test/presentation/presentation-arbiter.test.ts',
  ],
  // ladder: the unified recovery-ladder engine that all three ladders
  // (liveness / reconcile / stream-health) become instances of.
  ladder: [
    'test/ladder/ladder-engine.test.ts',
  ],
  // delivery: the identity spine (SessionRunId) and the ONE delivery ladder that
  // every stall family feeds; the efficacy table records what each tier resets.
  delivery: [
    'test/delivery/delivery-evidence.test.ts',
  ],
  // injection: the cross-shell fault harness (frame-stop / append-silent /
  // break-streams) and the carrier open-leg decorator it drives.
  injection: [
    'test/injection/injection.test.ts',
  ],
  // incident: the one resident incident ring every shell writes into and reads
  // back through a single global view.
  incident: [
    'test/incident/incident.test.ts',
  ],
  // async-op: deadline / bounded wait with an injected scheduler.
  asyncOp: [
    'test/async-op/async-op.test.ts',
  ],
  // metrics: the measurement tool's own guard - a baseline that can measure
  // nothing would make every "the numbers went down" claim meaningless.
  metrics: [
    'test/metrics/metrics-tool.test.ts',
  ],
}
/** Every listed file is erasable-syntax TypeScript: strip types explicitly. */
const withStripTypes = entry => (typeof entry === 'string'
  ? { file: entry, nodeArgs: ['--experimental-strip-types'] }
  : { ...entry, nodeArgs: ['--experimental-strip-types', ...(entry.nodeArgs ?? [])] })

if (import.meta.main) {
  await runTestManifest({
    label: 'dsh-stream-state',
    packageRoot: dirname(import.meta.dirname),
    groups: Object.fromEntries(Object.entries(GROUPS).map(([group, files]) => [group, files.map(withStripTypes)])),
  })
}
