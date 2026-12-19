import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shouldPromote, recordProbePass, noteBoot, promoteDueCandidates, removeKnownGoodCandidate, resetCandidateHealthWindow, knownGoodCandidatesPath, DEFAULT_HEALTH_POLICY } from '../../src/known-good-monitor.ts';
import { makeVersionTree } from '../support/store-fixtures.ts';

/** A base dir holding one probed 0.2.0 tree (the promotion fixture). */
function kgFixture(t0 = 1_000_000_000_000): { base: string; t0: number } {
  const base = mkdtempSync(join(tmpdir(), 'dsh-kg-'));
  makeVersionTree(base, '0.2.0');
  recordProbePass(base, '0.2.0', t0);
  return { base, t0 };
}

function knownGoodVersions(base: string): string[] {
  const file = join(base, 'dsh-runtime', 'known-good.json');
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { versions?: Record<string, string> };
  return Object.keys(parsed.versions ?? {});
}

test('shouldPromote: requires BOTH min uptime AND min boots (§3.4 sustained-health gate)', () => {
  const t0 = 1_000_000_000_000;
  const policy = { minUptimeMs: 1000, minBoots: 2 };
  // Uptime not met, boots not met → false
  assert.equal(shouldPromote({ firstProbePassAt: t0, bootCount: 0, healthWindowStartedAt: t0, healthWindowResetAt: null }, t0 + 500, policy), false);
  // Uptime met, boots not met → false
  assert.equal(shouldPromote({ firstProbePassAt: t0, bootCount: 1, healthWindowStartedAt: t0, healthWindowResetAt: null }, t0 + 2000, policy), false);
  // Uptime not met, boots met → false
  assert.equal(shouldPromote({ firstProbePassAt: t0, bootCount: 2, healthWindowStartedAt: t0, healthWindowResetAt: null }, t0 + 500, policy), false);
  // Both met → true
  assert.equal(shouldPromote({ firstProbePassAt: t0, bootCount: 2, healthWindowStartedAt: t0, healthWindowResetAt: null }, t0 + 2000, policy), true);
  // A closed/legacy window can never be promoted from wall-clock age alone.
  assert.equal(shouldPromote({ firstProbePassAt: t0, bootCount: 2, healthWindowStartedAt: null, healthWindowResetAt: t0 }, t0 + 2000, policy), false);
});

test('recordProbePass → noteBoot → promoteDueCandidates: candidate becomes known-good only when due', () => {
  const { base, t0 } = kgFixture();
  // Not due (0 boots, < 24h) → no promotion
  assert.deepEqual(promoteDueCandidates(base, t0 + 1000), []);
  noteBoot(base, '0.2.0', t0 + 500);
  // Still not due (< 24h) → no promotion
  assert.deepEqual(promoteDueCandidates(base, t0 + 1000), []);
  // Exact window boundary: minUptime-1 not due, minUptime (after ≥1 boot) → promoted
  assert.deepEqual(promoteDueCandidates(base, t0 + DEFAULT_HEALTH_POLICY.minUptimeMs - 1), []);
  const promoted = promoteDueCandidates(base, t0 + DEFAULT_HEALTH_POLICY.minUptimeMs);
  assert.deepEqual(promoted, ['0.2.0']);
  assert.deepEqual(knownGoodVersions(base), ['0.2.0']);
});

test('offline wall clock: reopening after 24h resets the window and does not promote', () => {
  const { base, t0 } = kgFixture();
  noteBoot(base, '0.2.0', t0 + 1000);

  // The app/host was offline. Main invokes this at the next startup before
  // probing, so the 24h wall-clock gap is not trusted as healthy uptime.
  const reopenedAt = t0 + DEFAULT_HEALTH_POLICY.minUptimeMs + 10_000;
  resetCandidateHealthWindow(base, reopenedAt);
  noteBoot(base, '0.2.0', reopenedAt + 1000);
  assert.deepEqual(promoteDueCandidates(base, reopenedAt + 1001), []);
  assert.deepEqual(knownGoodVersions(base), []);
});

test('failed health window resets both elapsed health and boot qualification', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-kg-'));
  const t0 = 1_000_000_000_000;
  const policy = { minUptimeMs: 10_000, minBoots: 1 };
  makeVersionTree(base, '0.2.0');
  recordProbePass(base, '0.2.0', t0);
  noteBoot(base, '0.2.0', t0 + 1000);

  resetCandidateHealthWindow(base, t0 + 9000);
  assert.deepEqual(promoteDueCandidates(base, t0 + 20_000, policy), []);
  // A fresh successful boot opens a new window, but it must earn the full
  // duration after the failure rather than inheriting the old 9 seconds.
  noteBoot(base, '0.2.0', t0 + 20_000);
  assert.deepEqual(promoteDueCandidates(base, t0 + 29_999, policy), []);
  assert.deepEqual(promoteDueCandidates(base, t0 + 30_000, policy), ['0.2.0']);
});

test('legacy candidate is retained but cannot promote from offline age', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-kg-'));
  const t0 = 1_000_000_000_000;
  makeVersionTree(base, '0.2.0');
  const file = knownGoodCandidatesPath(base);
  mkdirSync(join(base, 'dsh-runtime'), { recursive: true });
  writeFileSync(file, JSON.stringify({ versions: { '0.2.0': { firstProbePassAt: t0, bootCount: 99 } } }));
  assert.deepEqual(promoteDueCandidates(base, t0 + DEFAULT_HEALTH_POLICY.minUptimeMs * 10), []);
  assert.deepEqual(knownGoodVersions(base), []);
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    versions: Record<string, { bootCount: number; healthWindowStartedAt: number | null }>;
  };
  assert.equal(parsed.versions['0.2.0']?.bootCount, 0);
  assert.equal(parsed.versions['0.2.0']?.healthWindowStartedAt, null);
});

test('promoteDueCandidates: unsafe version never promoted', () => {
  const { base, t0 } = kgFixture();
  // The writer refuses an unsafe candidate name up front…
  assert.throws(() => recordProbePass(base, '../evil', t0));
  // …and a candidate table that names one anyway (hand-written around the writer) is
  // refused WHOLESALE by the promotion path: it must not skip the bad row, promote the
  // rest, and call the result a successful sweep.
  const candidates = JSON.parse(readFileSync(knownGoodCandidatesPath(base), 'utf8')) as {
    versions: Record<string, unknown>;
  };
  candidates.versions['../evil'] = {
    firstProbePassAt: t0, bootCount: 5, healthWindowStartedAt: t0, healthWindowResetAt: null,
  };
  writeFileSync(knownGoodCandidatesPath(base), JSON.stringify(candidates));
  assert.throws(
    () => promoteDueCandidates(base, t0 + 10_000_000, { minUptimeMs: 0, minBoots: 0 }),
    /known-good 候选记录形状无效/,
  );
  assert.deepEqual(knownGoodVersions(base), [], 'a poisoned table must promote NOTHING, not even the healthy sibling');
});

test('candidate requires a complete version tree and invalid tree never promotes', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-kg-'));
  assert.throws(() => recordProbePass(base, '0.2.0', 1000), /无效运行时/);
  makeVersionTree(base, '0.2.0');
  recordProbePass(base, '0.2.0', 1000);
  // Break the tree after probe pass; it must remain diagnostic, not trusted.
  writeFileSync(join(base, 'dsh-runtime', '0.2.0', 'package.json'), '{}');
  noteBoot(base, '0.2.0');
  assert.deepEqual(promoteDueCandidates(base, 100_000_000, { minUptimeMs: 0, minBoots: 0 }), []);
  assert.deepEqual(knownGoodVersions(base), []);
});

test('candidate metadata is owner-only and a failed candidate can be removed', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-kg-'));
  makeVersionTree(base, '0.2.0');
  recordProbePass(base, '0.2.0', 1000);
  assert.equal(statSync(join(base, 'dsh-runtime')).mode & 0o777, 0o700);
  assert.equal(statSync(knownGoodCandidatesPath(base)).mode & 0o777, 0o600);
  removeKnownGoodCandidate(base, '0.2.0');
  const parsed = JSON.parse(readFileSync(knownGoodCandidatesPath(base), 'utf8')) as { versions: Record<string, unknown> };
  assert.deepEqual(parsed.versions, {});
});

test('read/no-op paths never create the runtime root or write an empty candidate ledger', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-kg-'));
  assert.deepEqual(promoteDueCandidates(base, 1000), []);
  resetCandidateHealthWindow(base, 1000);
  removeKnownGoodCandidate(base, '0.2.0');
  noteBoot(base, '0.2.0', 1000);
  assert.throws(() => recordProbePass(base, '0.2.0', 1000), /无效运行时/);
  assert.equal(
    existsSync(join(base, 'dsh-runtime')),
    false,
    'a missing runtime root stays absent on read and no-op promotion paths',
  );
});

test('a valid version tree without a candidate ledger stays unwritten for noteBoot/removal/promotion', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-kg-'));
  makeVersionTree(base, '0.2.0');
  assert.equal(existsSync(knownGoodCandidatesPath(base)), false);
  noteBoot(base, '0.2.0', 1000);
  resetCandidateHealthWindow(base, 2000);
  removeKnownGoodCandidate(base, '0.2.0');
  assert.deepEqual(promoteDueCandidates(base, 3000), []);
  assert.equal(existsSync(knownGoodCandidatesPath(base)), false, 'no-op paths never write an empty candidate ledger');
});

test('candidate mutations fail closed on a symlinked authority leaf without touching its target', {
  skip: process.platform === 'win32' ? 'symlink fixture requires Unix permissions' : false,
}, () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-kg-'));
  makeVersionTree(base, '0.2.0');
  const outside = mkdtempSync(join(tmpdir(), 'dsh-kg-outside-'));
  const target = join(outside, 'candidate-target.json');
  const bytes = JSON.stringify({
    versions: {
      '0.2.0': {
        firstProbePassAt: 1000,
        bootCount: 1,
        healthWindowStartedAt: 1000,
        healthWindowResetAt: null,
      },
    },
  });
  writeFileSync(target, bytes, { mode: 0o644 });
  chmodSync(target, 0o644);
  const targetBefore = statSync(target);
  const leaf = knownGoodCandidatesPath(base);
  symlinkSync(target, leaf);

  assert.throws(() => recordProbePass(base, '0.2.0', 2000), /不安全/);
  assert.throws(() => resetCandidateHealthWindow(base, 2000), /不安全/);
  assert.equal(lstatSync(leaf).isSymbolicLink(), true);
  assert.deepEqual(statSync(target), targetBefore);
  assert.equal(readFileSync(target, 'utf8'), bytes);
});
