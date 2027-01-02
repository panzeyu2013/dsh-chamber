/**
 * 手动释放与诊断接线：App 注入活态 viewStore 与两个活 ref，并发布诊断快照。
 * 面板打开时请求一次带 DOM 计数的快照。行为面由 resident-snapshot / resident-panel-model 直测；
 * 本套件只锁「接线不被静默摘掉」（与 input-activity-wiring 同规）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { reconcileSourceResidence } from '../../src/source-residence.ts'

function read(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
}

const APP = read('../../src/App.tsx')
const GUARD = read('../../src/app-hooks/use-resident-guard.ts')
const SCHEDULER = read('../../src/app-hooks/use-view-scheduler.ts')
const SUBSCRIPTIONS = read('../../src/app-hooks/use-bridge-subscriptions.ts')
const PANEL = read('../../../dsh-chamber-client-ui-settings-bridge/src/client/ResidentPanel.tsx')

test('App wiring: the resident guard receives the live view store and both live refs', () => {
  assert.match(APP, /useResidentGuard\(\{/)
  assert.match(APP, /pendingView: pendingViewRef,\s+settingsTarget: settingsTargetRef/,
    'pending/settings target must be passed as LIVE refs, not render-time values')
  assert.match(APP, /activeView,\s+paintedView,\s+viewStore,/,
    'the live view store is the release-time active/painted authority')
})

test('guard wiring: publish cached counts and schedule DOM reads only for diagnostics', () => {
  assert.match(GUARD, /buildResidentSnapshot\(/, 'the snapshot projection stays a pure unit')
  assert.match(GUARD, /domCountsRef\.current\.get\(shell\)/, 'state publication reads the mounted shell’s cached count')
  assert.match(GUARD, /if \(\s*!runnable \|\|\s+residentBridge\.subscriberCount\(\) === 0\s+\|\|\s+current\.active !== view\.active \|\|\s+current\.painted !== view\.painted/,
    'each DOM read must still have a subscriber and belong to the settled view')
  assert.match(GUARD, /afterNextPaint\(sample, \{ requireFrame: true \}\)/)
  assert.match(GUARD, /residentBridge\.onRefresh\(refresh\)/)
  assert.match(GUARD, /runnable = next\s+refresh\(\)/,
    'phase transitions must cancel hidden samples and restart sampling on reveal')
  assert.doesNotMatch(GUARD, /JSON\.stringify\(id\)/, 'the DOM selector must not interpolate JSON.stringify')
})

test('explicit release checks the current view and publishes the result only after unmount', () => {
  const recheck = GUARD.indexOf('presentationInteractionHeld(surface)')
  const reclaim = GUARD.indexOf("accepted = d.reclaimView(id, 'release')")
  const accepted = GUARD.indexOf('if (!accepted) return false', reclaim)
  const queued = /releasingRef\.current\.set\(id, \{\s*shell,\s+fact:/.exec(GUARD)?.index ?? -1
  assert.ok(0 <= recheck && recheck < reclaim && reclaim < accepted && accepted < queued)
  assert.match(PANEL, /residentBridge\.requestRelease\(id\)/)
  assert.match(GUARD, /residentBridge\.onReleaseRequest\(releaseSource\)/)
  assert.match(GUARD, /if \(!d\.mountedViews\.includes\(id\)\) \{\s+lastReleaseRef\.current = release\.fact/)
})

test('leaving the startup veil preserves an already registered context', () => {
  assert.match(SCHEDULER, /if \(reason === 'abandon' && hasRegisteredInstanceShell\(id\)\) return false/)
  assert.match(SCHEDULER, /active === target && painted !== target\) continue\s+abandonedViewsRef\.current\.delete\(id\)\s+if \(active === target && painted === target\) reclaimView\(id, 'abandon'\)/)
  assert.match(SUBSCRIPTIONS, /onSettingsTarget\(sourceId[\s\S]+?harvestIntentRef\.current\.delete\(sourceId\)[\s\S]+?harvestSatisfied/)
})

test('panel wiring: opening the panel requests one refreshed snapshot', () => {
  assert.match(PANEL, /residentBridge\.requestRefresh\(/)
  assert.match(PANEL, /generalResidentSettingsTarget/, 'the settings-panel target row shows a hint instead of a release action')
  assert.match(PANEL, /setInterval\(/, 'the panel keeps one display-only clock for live hidden durations')
})

test('sidebar residence borrows cold and harvesting shells but preserves established and adopted views', () => {
  const temporary = new Map<string, string>()
  const mounted = new Set(['existing', 'harvesting'])
  const adopted = new Set<string>()
  const held = new Map(['existing', 'cold', 'harvesting', 'selected', 'replacement'].map(id => [id, 'first'] as const))
  let replaced = false
  const reconcile = () => reconcileSourceResidence(temporary, held, {
    current: id => replaced && id === 'replacement' ? 'next' : 'first',
    mounted: id => mounted.has(id),
    adopted: id => adopted.has(id),
    harvesting: id => id === 'harvesting',
    mount: id => { assert.ok(!mounted.has(id)); mounted.add(id) },
    release: id => { assert.ok(mounted.delete(id)) },
  })
  reconcile()
  assert.deepEqual([...mounted], ['existing', 'harvesting', 'cold', 'selected', 'replacement'])
  adopted.add('selected')
  reconcile()
  adopted.clear()
  replaced = true
  held.clear()
  reconcile()
  assert.deepEqual([...mounted], ['existing', 'selected', 'replacement'])
  assert.equal(temporary.size, 0)
  assert.match(APP, /useSourceResidence\(\{/)
  assert.match(read('../../src/app-hooks/use-source-residence.ts'), /useSyncExternalStore\(chamberBridge.onSourceResidence, chamberBridge.sourceResidences\)/)
  assert.match(SCHEDULER, /chamberBridge.sourceResidences\(\).has\(id\)/)
})
