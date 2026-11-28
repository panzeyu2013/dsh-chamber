/**
 * 前台相位门的 DOM 投影（design 14 §D1）：窗口隐藏/完全遮挡时 <html> 挂
 * data-chamber-phase="background"，一条 CSS 规则暂停全部纯 CSS 动画（WebKit 遮挡态
 * 只节流 rAF，动画时间线照跑）。本测试是源码文本锁（plain node，无 DOM）。
 * Run directly: node test/frame-chrome/phase-attribute.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { installPhaseAttribute } from '../../src/phase-attribute.ts'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const readRaw = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const read = (rel: string): string => stripComments(readRaw(rel))
const MOD = read('../../src/phase-attribute.ts')
const MAIN = read('../../src/main.tsx')
const CSS = readRaw('../../src/styles.css')

test('the attribute mirrors the unified phase gate and is removed on the foreground edge', () => {
  assert.match(MOD, /export const PHASE_ATTRIBUTE = 'data-chamber-phase'/)
  assert.match(MOD, /export const BACKGROUND_PHASE_VALUE = 'background'/)
  assert.match(MOD, /export function installPhaseAttribute\(target: Document\): \(\) => void/)
  assert.match(MOD, /const background = !shouldRunBackgroundPhase\(target\.visibilityState\)/,
    'the attribute must read the ONE foreground gate, not a second predicate')
  assert.match(MOD, /root\.setAttribute\(PHASE_ATTRIBUTE, BACKGROUND_PHASE_VALUE\)/)
  assert.match(MOD, /root\.removeAttribute\(PHASE_ATTRIBUTE\)/,
    'the foreground edge removes the attribute so animations resume')
  assert.match(MOD, /subscribeShellVisibility\(apply\)/,
    'the shell visibility channel is reused (no second shell listener)')
  assert.match(MOD, /target\.addEventListener\('visibilitychange', apply\)/,
    'page visibility is the second source of the same phase edge')
})

test('the renderer entry installs it once and the stylesheet pauses animations under it', () => {
  assert.match(MAIN, /import \{ installPhaseAttribute \} from '\.\/phase-attribute\.ts'/)
  assert.match(MAIN, /__chamberPhaseAttributeInstalled/)
  assert.match(MAIN, /installPhaseAttribute\(document\)/)
  assert.match(CSS, /html\[data-chamber-phase='background'\] \*,[\s\S]*?animation-play-state: paused !important;/,
    'one page-level rule must pause every pure-CSS animation while backgrounded')
})

test('installPhaseAttribute applies the current phase and reacts to both phase sources (behaviour)', () => {
  // 行为测（fake Document，无 DOM 依赖）：初值、可见边沿移除、隐藏边沿挂上、dispose 清属性。
  const listeners: (() => void)[] = []
  const attributes = new Map<string, string>()
  const root = {
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attributes.set(name, value) },
    removeAttribute: (name: string) => { attributes.delete(name) },
  }
  const doc = {
    visibilityState: 'hidden' as DocumentVisibilityState,
    documentElement: root,
    addEventListener: (type: string, listener: () => void) => { if (type === 'visibilitychange') listeners.push(listener) },
    removeEventListener: (type: string, listener: () => void) => {
      if (type !== 'visibilitychange') return
      const at = listeners.indexOf(listener)
      if (at >= 0) listeners.splice(at, 1)
    },
  }
  const dispose = installPhaseAttribute(doc as unknown as Document)
  assert.equal(attributes.get('data-chamber-phase'), 'background', 'a page booted hidden starts paused')
  doc.visibilityState = 'visible'
  for (const listener of [...listeners]) listener()
  assert.equal(attributes.has('data-chamber-phase'), false, 'the foreground edge removes the attribute')
  doc.visibilityState = 'hidden'
  for (const listener of [...listeners]) listener()
  assert.equal(attributes.get('data-chamber-phase'), 'background', 'a hidden edge pauses again')
  dispose()
  assert.equal(attributes.has('data-chamber-phase'), false, 'dispose clears the projection')
  assert.equal(listeners.length, 0, 'dispose removes the visibilitychange listener')
})
