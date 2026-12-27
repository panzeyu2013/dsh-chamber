import { readServerSection } from '../support/server-section-source.ts'
/** The row-motion budget and its delegation to the upstream animator. */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import {
  ROW_MOTION_MIN_INTERVAL_MS,
  shouldAnimateRowMotion,
} from '../../src/client/rows/motion-budget.ts'

/** Source locks must see code, not comments: a commented-out line must not satisfy them. */
const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))

const BUDGET = read('../../src/client/rows/motion-budget.ts')
const MOTION = read('../../src/client/rows/animated-rows-motion.tsx')
const SECTION = readServerSection(read)
const VENDOR_ANIMATOR = '../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-primitives/src/client/AnimatedRows.tsx'
const skipVendor = process.env.DSH_CHAMBER_VENDOR_ABSENT === 'skip'
  && !existsSync(new URL(VENDOR_ANIMATOR, import.meta.url))

test('the interval outlasts an upstream row animation', { skip: skipVendor }, () => {
  const glideMs = Number(read(VENDOR_ANIMATOR).match(/const ROW_GLIDE_MS = (\d+)/u)?.[1])
  assert.ok(Number.isFinite(glideMs), 'the upstream duration is readable')
  assert.ok(ROW_MOTION_MIN_INTERVAL_MS > glideMs, 'the budget interval exceeds the upstream glide')
})

test('a FLIP batch starts at most once per interval; normal cadence is untouched', () => {
  assert.equal(ROW_MOTION_MIN_INTERVAL_MS, 250, '阈值 = 设计下限 250ms（design 06 §3.3）')
  assert.equal(shouldAnimateRowMotion(Number.NEGATIVE_INFINITY, 1_000), true, '首次提交')
  assert.equal(shouldAnimateRowMotion(0, ROW_MOTION_MIN_INTERVAL_MS - 1), false, '间隔内跳过')
  assert.equal(shouldAnimateRowMotion(0, ROW_MOTION_MIN_INTERVAL_MS), true, '边界 = 允许')
  assert.equal(shouldAnimateRowMotion(1_000, 1_000 + ROW_MOTION_MIN_INTERVAL_MS * 3), true,
    '正常交互间隔不受影响')
  assert.equal(shouldAnimateRowMotion(1_000, 500), false, '时钟回拨按冷却处理（保守，不放大动画频率）')
  assert.equal(shouldAnimateRowMotion(1_000, Number.NaN), false, '坏钟不得放大动画')
  assert.equal(shouldAnimateRowMotion(Number.NaN, 1_000), true, '未记录过起始（防御性 NaN）')
})

test('the shell delegates to upstream after checking the motion budget', () => {
  assert.match(MOTION, /import \{ AnimatedRows, type AnimatedRowsProps \} from '@deepseek-ai\/dsh-client-ui-primitives\/client'/u)
  assert.match(MOTION, /import \{ shouldAnimateRowMotion \} from '\.\/motion-budget\.ts'/u)
  assert.match(MOTION, /extends AnimatedRows/u, '外壳直接扩展上游组件')
  assert.doesNotMatch(MOTION, /getBoundingClientRect|getComputedStyle|\.animate\(|element\.animate/u,
    '外壳只管理预算')
  const checkAt = MOTION.indexOf('shouldAnimateRowMotion(this.motionStartedAt, now)')
  const superAt = MOTION.indexOf('super.getSnapshotBeforeUpdate(previous)')
  assert.ok(checkAt !== -1 && superAt !== -1 && checkAt < superAt,
    '预算判定必须先于 super')
  assert.match(MOTION, /const blankRemoved = previous\.blankKeys\?\.some\(key => !rowKeys\.includes\(key\)\) === true/u)
  assert.match(MOTION, /if \(!blankRemoved && !shouldAnimateRowMotion\(this\.motionStartedAt, now\)\) return null/u,
    'a blank leaving immediately after creation still delegates to the upstream exit')
  assert.match(MOTION, /if \(snapshot !== null\) this\.motionStartedAt = now/u,
    '只有真正启动 FLIP 才记录起始时刻')
  assert.match(MOTION, /performance\.now\(\)/u)
  assert.match(BUDGET, /return now - lastStartedAt >= ROW_MOTION_MIN_INTERVAL_MS/u)
})

test('the browse tree renders the budgeted shell and keeps every caller gate', () => {
  assert.match(SECTION, /import \{ AnimatedRowsMotion \} from '\.\/rows\/animated-rows-motion\.tsx'/u)
  assert.match(SECTION, /<AnimatedRowsMotion[\s\S]{0,800}?rowKeys=\{rowKeys\}/u)
  assert.match(SECTION, /<AnimatedRowsMotion[\s\S]{0,800}?role="tree"\s+label=\{t\('section\.sessions'\)\}/u,
    'tree semantics / 可访问名仍由调用方 pin 住')
  assert.match(SECTION, /<AnimatedRowsMotion[\s\S]{0,900}?ready=\{motionReady\}/u,
    '拖拽在飞 / 数据未就绪时动效仍整体停用')
  assert.equal(SECTION.split('</AnimatedRowsMotion>').length - 1, 1, '恰好一处关闭标签')
})
