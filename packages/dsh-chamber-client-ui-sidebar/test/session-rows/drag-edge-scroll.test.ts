/**
 * P1-2 drag-edge auto-scroll: pure velocity/frame math plus the source locks
 * that keep scroll cleanup separate from the upstream drop commit.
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
const SECTION = read('../../src/client/ServerSection.tsx')
const ROWS = read('../../src/client/ServerSectionRows.tsx')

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
  assert.match(MODULE, /document\.addEventListener\('drop', finishDrag, true\)/u)
  assert.match(MODULE, /document\.addEventListener\('dragend', finishDrag, true\)/u)
  assert.match(MODULE, /data-chamber-sidebar-scroll/u)
  assert.match(MODULE, /cancelAnimationFrame\(frame\)/u)
  assert.match(MODULE, /scrollHeight <= next\.clientHeight/u)
  assert.doesNotMatch(MODULE, /prefers-reduced-motion/u)
})

test('ending a drag stops scrolling while the rows keep the last committed target', () => {
  assert.match(MODULE, /const finishDrag = \(\): void => \{\s*stop\(\)/u)
  assert.match(MODULE, /!current\.isConnected/u)
  assert.match(MODULE, /now - lastDragOverAt > DRAG_STALE_MS/u)
  assert.match(MODULE, /if \(delta === 0\) frame = requestAnimationFrame\(step\)/u)
  assert.doesNotMatch(MODULE + DRAG, /onInvalidTarget|dragOverSuppressedRef/u)
  assert.match(ROWS, /useRowDragPreview\(cc\.rowDragPreview\)/u)
  assert.match(ROWS, /setData\('application\/x-dsh-session', session\.id\)[\s\S]*?dragPreview\.start\(event\)/u)
  assert.match(ROWS, /onDragEnd=\{event => \{\s*dragPreview\.clear\(\)\s*const source = event\.dataTransfer\.dropEffect === 'move' \? liveSource\(\) : undefined[\s\S]*?commitSessionDrag\(source, sessionDrag, sessionDrag\.over\)/u)
  assert.match(SECTION, /commitWorkspaceDrag\(server, workspaceDrag, workspaceDrag\.over\)/u)
  assert.match(SECTION, /commitCheckoutDrag\(server, checkoutDrag, checkoutDrag\.over\)/u)
})

test('the four drag kinds share one active predicate and the native acceptance path', () => {
  assert.match(DRAG, /const dragActive = sessionDrag !== null \|\| workspaceDrag !== null/u)
  assert.match(DRAG, /\|\| checkoutDrag !== null \|\| serverDrag !== null/u)
  assert.match(DRAG, /useNativeDragAcceptance\(dragActive\)/u)
  assert.match(DRAG, /useDragEdgeScroll\(dragActive\)/u)
  assert.match(DRAG, /dragPressOnButtonRef,/u)
})
