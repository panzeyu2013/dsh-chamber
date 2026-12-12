/**
 * activation-gate.ts 纯逻辑测试（design 18 §3.4 激活门控裁决）——node:test，
 * 无 electron、无副作用。覆盖：decideVerdict 全 ok → pass / 空与不完整探针
 * 空真拒绝 / 窗口内外首次 fail → observe / observe 后仍 fail → fail（延迟裁决
 * 后再失败才回退）/ windowMs 硬上限 / duplicate 名 fail closed；rollbackTarget
 * 全信任组合（previous known-good / 非 known-good 但有 known-good / 都无 →
 * null / previous === known-good）；shouldAutoRollback 四态。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PROBE_WINDOW_MS,
  HOST_IDENTITY_PROBE_ROLE,
  REQUIRED_ACTIVATION_PROBES,
  decideVerdict,
  rollbackTarget,
  shouldAutoRollback,
} from '../../src/activation-gate.ts';
import { HOST_IDENTITY_METHOD } from '@dsh-chamber/dsh-chamber-wire/host-identity';

const ok = (key: string): { name: string; role?: string; ok: boolean } => key === HOST_IDENTITY_PROBE_ROLE
  ? { name: HOST_IDENTITY_METHOD, role: HOST_IDENTITY_PROBE_ROLE, ok: true }
  : { name: key, ok: true };
const allOk = () => REQUIRED_ACTIVATION_PROBES.map(ok);
const withFailure = (key: string) => allOk().map(probe => (
  (probe.role ?? probe.name) === key ? { ...probe, ok: false, error: 'failed' } : probe
));

test('decideVerdict: 全部探针 ok → pass（含多探针；error 字段不影响裁决）', () => {
  const probes = allOk();
  assert.equal(decideVerdict(probes, { elapsedMs: 5_000 }), 'pass');
  // observedOnce 只在「仍失败」时生效；探针已恢复 → pass
  assert.equal(decideVerdict(probes, { elapsedMs: 5_000, observedOnce: true }), 'pass');
});

test('decideVerdict: 空或不完整探针列表绝不空真', () => {
  assert.equal(decideVerdict([], { elapsedMs: 0 }), 'observe');
  assert.equal(decideVerdict([], { elapsedMs: 0, observedOnce: true }), 'fail');
  assert.equal(decideVerdict([ok('commands/execute')], { elapsedMs: 0 }), 'observe');
});

test('decideVerdict: 窗口内/外首次失败一律 observe（§3.4 超时不立即判失败，含窗口边界）', () => {
  const cases: Array<[string, number]> = [
    ['commands/execute', 5_000],
    // 窗口边界内（elapsed === windowMs）仍 observe
    ['commands/execute', DEFAULT_PROBE_WINDOW_MS],
    [HOST_IDENTITY_PROBE_ROLE, DEFAULT_PROBE_WINDOW_MS + 1],
    [HOST_IDENTITY_PROBE_ROLE, 120_000],
  ];
  for (const [name, elapsedMs] of cases) {
    assert.equal(decideVerdict(withFailure(name), { elapsedMs }), 'observe', name + ' @ ' + elapsedMs + 'ms');
  }
});

test('decideVerdict: 已 observe 过一次仍 fail → fail（窗口内外、混合探针同判）', () => {
  const cases: Array<[string, number]> = [
    // 窗口内/外第二次仍失败：observe 只给一次二次确认窗口
    ['clientGraph/graph', 5_000],
    ['clientGraph/graph', 120_000],
    ['settings/describe', 3_000],
  ];
  for (const [name, elapsedMs] of cases) {
    assert.equal(decideVerdict(withFailure(name), { elapsedMs, observedOnce: true }), 'fail', name + ' @ ' + elapsedMs + 'ms');
  }
  // 混合探针（部分 ok 部分 fail）首轮仍按任一 fail 观察，不提前回退
  assert.equal(decideVerdict(withFailure('settings/describe'), { elapsedMs: 3_000 }), 'observe');
  assert.equal(decideVerdict(withFailure('settings/describe'), { elapsedMs: 90_000 }), 'observe');
});

test('decideVerdict: windowMs 是硬上限，超窗成功也需二次观察', () => {
  const probes = withFailure('gitWorktree/previewCreate');
  assert.equal(decideVerdict(probes, { elapsedMs: 500, windowMs: 1_000 }), 'observe');
  assert.equal(decideVerdict(probes, { elapsedMs: 1_001, windowMs: 1_000 }), 'observe');
  assert.equal(decideVerdict(probes, { elapsedMs: 10_000, windowMs: 5_000 }), 'observe');
  assert.equal(decideVerdict(allOk(), { elapsedMs: 1_001, windowMs: 1_000 }), 'observe');
  assert.equal(decideVerdict(allOk(), { elapsedMs: 1_001, windowMs: 1_000, observedOnce: true }), 'fail');
});

test('decideVerdict: duplicate or unexpected names fail closed', () => {
  const duplicate = allOk();
  duplicate[duplicate.length - 1] = ok('commands/execute');
  assert.equal(decideVerdict(duplicate, { elapsedMs: 1 }), 'observe');
  assert.equal(decideVerdict(duplicate, { elapsedMs: 1, observedOnce: true }), 'fail');
  // 标题的另一半：名字不在期望集合内（长度相同、但少了一个必需名）也必须 fail closed。
  const unexpected = [...allOk().slice(0, -1), ok('unknown/probe')];
  assert.equal(decideVerdict(unexpected, { elapsedMs: 1 }), 'observe');
  assert.equal(decideVerdict(unexpected, { elapsedMs: 1, observedOnce: true }), 'fail');
});

test('decideVerdict: a bare diagnostic name cannot impersonate the identity role', () => {
  const spoof = allOk();
  const index = spoof.findIndex(probe => probe.role === HOST_IDENTITY_PROBE_ROLE);
  spoof[index] = { name: HOST_IDENTITY_PROBE_ROLE, ok: true };
  assert.equal(decideVerdict(spoof, { elapsedMs: 1 }), 'observe');
  assert.equal(decideVerdict(spoof, { elapsedMs: 1, observedOnce: true }), 'fail');
});

type RollbackInput = Parameters<typeof rollbackTarget>[0];

test('rollbackTarget: previous/known-good 信任组合全表（含 previous === known-good 与都无 → null）', () => {
  const cases: Array<[RollbackInput, string | null]> = [
    // previous known-good（曾探针通过或 known-good）→ 切换前版本；同值 knownGood 也算可信任
    [{ previousVersion: '0.1.1-rc.2', previousWasKnownGood: true, knownGoodVersion: '0.1.1' }, '0.1.1-rc.2'],
    [{ previousVersion: '0.1.1', previousWasKnownGood: true, knownGoodVersion: '0.1.1' }, '0.1.1'],
    // previous 非 known-good 但有 known-good → 最近 known-good
    [{ previousVersion: '0.2.0', previousWasKnownGood: false, knownGoodVersion: '0.1.1' }, '0.1.1'],
    [{ previousVersion: '0.2.0', previousWasKnownGood: false, knownGoodVersion: '0.1.1-rc.2' }, '0.1.1-rc.2'],
    // previous === known-good → 切换前版本（即使 previousWasKnownGood 为 false）
    [{ previousVersion: '0.1.1', previousWasKnownGood: false, knownGoodVersion: '0.1.1' }, '0.1.1'],
    // 无切换前版本但有 known-good → known-good（首次安装/恢复内建场景）
    [{ previousVersion: null, previousWasKnownGood: false, knownGoodVersion: '0.1.1' }, '0.1.1'],
    // 都无 → null（落内建树）；previous 非空但不可信任 + 无 known-good → null（绝不回退到坏树）
    [{ previousVersion: null, previousWasKnownGood: false, knownGoodVersion: null }, null],
    [{ previousVersion: '0.2.0', previousWasKnownGood: false, knownGoodVersion: null }, null],
  ];
  for (const [input, expected] of cases) {
    assert.equal(rollbackTarget(input), expected, JSON.stringify(input));
  }
});

test('shouldAutoRollback: 四态 = restart-exhausted 与 active-is-override 的合取', () => {
  assert.equal(shouldAutoRollback(false, false), false, '未 exhausted 且非 override → 不回退');
  assert.equal(shouldAutoRollback(true, false), false, 'exhausted 但激活树是内建 → 不回退');
  assert.equal(shouldAutoRollback(false, true), false, 'override 但未 exhausted → 不回退');
  assert.equal(shouldAutoRollback(true, true), true, 'exhausted 且激活树是 override → 触发一次自动回退');
});
