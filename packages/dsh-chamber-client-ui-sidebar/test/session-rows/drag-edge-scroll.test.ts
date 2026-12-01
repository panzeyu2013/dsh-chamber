/**
 * P1-2 drag-edge auto-scroll: pure velocity/frame math plus the source locks
 * that keep the document-capture wiring and padding-drop cancellation in place.
 * Run directly: node test/session-rows/drag-edge-scroll.test.ts
 */
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import {
  DRAG_EDGE_PX, DRAG_MAX_SPEED_PX_PER_MS, DRAG_MAX_STEP_MS, DRAG_STALE_MS,
  clampDragFrameDelta, dragEdgeVelocity,
} from '../../src/client/drag-edge-scroll.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const MODULE = read('../../src/client/drag-edge-scroll.ts')
const DRAG = read('../../src/client/sidebar-root-drag.ts')

const BOUNDS = { top: 100, bottom: 300 }

test('drag edges follow the upstream 48px/1px-per-ms constants', () => {
  assert.equal(DRAG_EDGE_PX, 48)
  assert.equal(DRAG_MAX_SPEED_PX_PER_MS, 1)
  assert.equal(DRAG_STALE_MS, 600)
  assert.equal(DRAG_MAX_STEP_MS, 50)
})

test('the center of the visible list does not scroll', () => {
  assert.equal(dragEdgeVelocity(BOUNDS, 200), 0)
})

test('the top and bottom edges scroll in opposite directions at full speed', () => {
  assert.equal(dragEdgeVelocity(BOUNDS, 100), -1)
  assert.equal(dragEdgeVelocity(BOUNDS, 300), 1)
})

test('speed is linear inside the edge band', () => {
  assert.equal(dragEdgeVelocity(BOUNDS, 124), -0.5)
  assert.equal(dragEdgeVelocity(BOUNDS, 276), 0.5)
})

test('a pointer beyond an edge stays saturated at full speed', () => {
  assert.equal(dragEdgeVelocity(BOUNDS, 0), -1)
  assert.equal(dragEdgeVelocity(BOUNDS, 400), 1)
})

test('a short list clamps the band to half its height', () => {
  const short = { top: 100, bottom: 140 }
  assert.equal(dragEdgeVelocity(short, 120), 0)
  assert.equal(dragEdgeVelocity(short, 100), -1)
  assert.equal(dragEdgeVelocity(short, 140), 1)
})

test('degenerate bounds and non-finite pointers do not scroll', () => {
  assert.equal(dragEdgeVelocity({ top: 100, bottom: 100 }, 100), 0)
  assert.equal(dragEdgeVelocity({ top: 0, bottom: 0 }, 0), 0)
  assert.equal(dragEdgeVelocity(BOUNDS, Number.NaN), 0)
  assert.equal(dragEdgeVelocity(BOUNDS, Number.POSITIVE_INFINITY), 0)
})

test('frame deltas are clamped to [0, 50]ms', () => {
  assert.equal(clampDragFrameDelta(0, 16), 16)
  assert.equal(clampDragFrameDelta(0, 100), 50)
  assert.equal(clampDragFrameDelta(10, 5), 0)
  assert.equal(clampDragFrameDelta(0, Number.NaN), 0)
})

test('the hook listens on the document with capture and resolves the list from the target', () => {
  assert.match(MODULE, /document\.addEventListener\('dragover', onDragOver, true\)/u)
  assert.match(MODULE, /document\.addEventListener\('dragleave', onDragLeave, true\)/u)
  assert.match(MODULE, /document\.addEventListener\('drop', onDrop, true\)/u)
  assert.match(MODULE, /document\.addEventListener\('dragend', onDragEnd, true\)/u)
  assert.match(MODULE, /data-chamber-sidebar-scroll/u)
  assert.match(MODULE, /\[data-row-key\^="workspace:"\], \[data-row-key\^="session:"\], \[data-chamber-section\]/u)
  assert.match(MODULE, /cancelAnimationFrame\(frame\)/u)
  assert.match(MODULE, /scrollHeight <= next\.clientHeight/u)
  assert.doesNotMatch(MODULE, /prefers-reduced-motion/u)
})

test('padding/empty targets clear over and suppress commit, then a valid target re-allows it', () => {
  assert.match(MODULE, /onInvalidTarget\(\)/u)
  assert.match(MODULE, /onValidTarget\(\)/u)
  assert.match(MODULE, /if \(target\.closest\(TARGET_SELECTOR\) === null\) onInvalidTarget\(\)/u)
  assert.match(MODULE, /const onDragEnd = \(\): void => \{\s*stop\(\)/u)
  assert.match(MODULE, /const onDrop = \(event: DragEvent\): void => \{[\s\S]*?stop\(\)/u)
  assert.match(MODULE, /!current\.isConnected/u)
  assert.match(MODULE, /now - lastDragOverAt > DRAG_STALE_MS/u)
  assert.match(MODULE, /if \(delta === 0\) frame = requestAnimationFrame\(step\)/u)
  assert.match(DRAG, /if \(dragActive\) dragOverSuppressedRef\.current = false/u)
  assert.match(DRAG, /dragOverSuppressedRef\.current = true/u)
  assert.match(DRAG, /dragOverSuppressedRef\.current = false/u)
  assert.equal((DRAG.match(/if \(dragOverSuppressedRef\.current\) \{/gu) ?? []).length, 4)
  assert.match(DRAG, /setSessionDrag\(null\)/u)
  assert.match(DRAG, /setWorkspaceDrag\(null\)/u)
  assert.match(DRAG, /setCheckoutDrag\(null\)/u)
  assert.match(DRAG, /setServerDrag\(null\)/u)
})

test('the four drag kinds share one active predicate and the native acceptance path', () => {
  assert.match(DRAG, /const dragActive = sessionDrag !== null \|\| workspaceDrag !== null/u)
  assert.match(DRAG, /\|\| checkoutDrag !== null \|\| serverDrag !== null/u)
  assert.match(DRAG, /useNativeDragAcceptance\(dragActive\)/u)
  assert.match(DRAG, /useDragEdgeScroll\(dragActive, clearDragOver, restoreDragOver\)/u)
  assert.match(DRAG, /dragPressOnButtonRef,/u)
})

test('one clear callback resets all four over states', () => {
  assert.match(DRAG, /setSessionDrag\(current => \(current === null \|\| current\.over === null/u)
  assert.match(DRAG, /setWorkspaceDrag\(current => \(current === null \|\| current\.over === null/u)
  assert.match(DRAG, /setCheckoutDrag\(current => \(current === null \|\| current\.over === null/u)
  assert.match(DRAG, /setServerDrag\(current => \(current === null \|\| current\.over === null/u)
})
