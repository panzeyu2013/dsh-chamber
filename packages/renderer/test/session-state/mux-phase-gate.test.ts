/**
 * Mux 30s 基线的前台相位门（design 14 §D1）：隐藏/遮挡期不推进每源对账，只留 5 分钟
 * 自愈兜底；恢复边沿的唯一 owner 是 use-visibility-compensation（它调注册进来的
 * reconcileFactsRef），use-session-facts-lifecycle 只注册同一条 reconcile 面。
 *
 * 源码文本锁（本包测试在 plain node 下跑，无 DOM/React 环境）：读取经 stripComments，
 * 注释掉实现不会被当成通过（与仓库 20+ 个 source-lock 同款纪律）。
 * Run directly: node test/session-state/mux-phase-gate.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const MUX = read('../../src/source-mux-facts.ts')
const LIFECYCLE = read('../../src/app-hooks/use-session-facts-lifecycle.ts')
const COMPENSATION = read('../../src/app-hooks/use-visibility-compensation.ts')
const APP = read('../../src/App.tsx')

test('the mux module arms a phase-gated reconcile with a hidden fallback cadence', () => {
  assert.match(MUX, /const DEFAULT_HIDDEN_RECONCILE_MS = 300_000/)
  assert.match(MUX, /import \{ shouldRunBackgroundPhase \} from '\.\/background-phase\.ts'/)
  assert.match(MUX, /const deferred = typeof document !== 'undefined' && !shouldRunBackgroundPhase\(document\.visibilityState\)/)
  assert.match(MUX, /\}, deferred \? DEFAULT_HIDDEN_RECONCILE_MS : reconcileIntervalMs\)/,
    'the armed delay must switch to the hidden fallback while the phase is closed')
  const arm = /function armReconcile\(\): void \{([\s\S]*?)\n  \}/.exec(MUX)
  assert.ok(arm !== null, 'armReconcile must exist')
  assert.match(arm[1], /if \(typeof document !== 'undefined' && !shouldRunBackgroundPhase\(document\.visibilityState\)\) \{\s*armReconcile\(\)\s*return\s*\}/,
    'a phase-closed firing must re-arm without running the baseline')
  assert.ok(arm[1].indexOf('armReconcile()') < arm[1].indexOf('runBaseline()'),
    'the phase-closed branch must precede the baseline call')
  assert.match(MUX, /reconcile\(\): void \{\n      if \(stopped\) return\n[\s\S]{0,260}armReconcile\(\)\n      runBaseline\(\)/,
    'the compensation round must re-arm the cadence from the current phase, not only run one baseline')
})

test('the foreground edge has ONE owner (visibility compensation) and the facts hook only registers', () => {
  // 恢复边沿的唯一实现：既有 use-visibility-compensation（它已经拥有 250ms 同轮去重）。
  assert.match(COMPENSATION, /subscribeShellVisibility\(notePhaseEdge\)/,
    'the compensation owner keeps the shell visibility subscription')
  assert.match(COMPENSATION, /document\.addEventListener\('visibilitychange', notePhaseEdge\)/,
    'the compensation owner keeps the page visibility subscription')
  assert.match(COMPENSATION, /reconcileFactsRef\.current\(\)/,
    'the compensation round must drain the registered facts/mux reconcile')
  // 事实 hook 不得自建第二套相位边沿（接线锁 shell-visibility.test.ts 同判据）。
  assert.match(LIFECYCLE, /reconcileFactsRef\.current = reconcile/,
    'the facts hook registers its reconcile surface instead of subscribing phase edges')
  assert.doesNotMatch(LIFECYCLE, /subscribeShellVisibility|subscribeForegroundPhase/,
    'no second phase edge may live in the facts hook')
  assert.match(APP, /reconcileFactsRef/)
  assert.match(APP, /reconcileFactsRef, refreshConnectionsRef, refreshRemotesRef/,
    'App hands the reconcile ref to the compensation owner')
})

test('every declared input ref is destructured (a declared-but-unwired ref is a runtime ReferenceError)', () => {
  // 回归：reconcileFactsRef 曾声明在接口里、被 compensate() 调用，却漏在解构表外——
  // tsc 报 TS2304、运行时每次前台恢复直接 ReferenceError（补偿轮整条腿静默消失），
  // 而只锁调用点的接线锁看不见它。这里把「接口成员 ⊆ 解构表」变成机械不变式。
  const declared = /export interface VisibilityCompensationInputs \{([\s\S]*?)\n\}/u.exec(COMPENSATION)?.[1]
  assert.ok(declared !== undefined, 'the compensation inputs interface must exist')
  const names = [...declared.matchAll(/^\s*(\w+Ref):/gmu)].map(match => match[1])
  assert.ok(names.length >= 6, 'the interface still declares the ref inputs')
  const destructured = /const \{([\s\S]*?)\} = inputs/u.exec(COMPENSATION)?.[1]
  assert.ok(destructured !== undefined, 'the hook destructures its inputs')
  for (const name of names) {
    assert.match(destructured, new RegExp('\\b' + name + '\\b'),
      'the destructuring must include ' + name + ' (calling an un-destructured ref throws ReferenceError at runtime)')
  }
})
