/** Input interactions that keep an owning presentation mounted until they finish. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SOURCE = readFileSync(
  fileURLToPath(new URL('../../src/app-hooks/use-input-activity.ts', import.meta.url)),
  'utf8',
)

test('input activity: one document listener covers the begin and end of each hold', () => {
  assert.match(SOURCE, /const interactionEvents = \['compositionstart', 'compositionend', 'click', 'change', 'cancel'\] as const/)
  assert.match(SOURCE, /document\.addEventListener\(type, interaction, true\)/)
  assert.match(SOURCE, /document\.removeEventListener\(type, interaction, true\)/)
})

test('input activity: holds belong to the nearest live shell element', () => {
  assert.match(SOURCE, /const INSTANCE_SELECTOR = '\[data-instance\]'/)
  assert.match(SOURCE, /owner\?\.closest\(INSTANCE_SELECTOR\)/)
  assert.match(SOURCE, /const heldByView = new WeakMap<Element, Set<Element>>\(\)/)
  assert.match(SOURCE, /if \(!view\.contains\(target\)\) holds\.delete\(target\)/)
  assert.match(SOURCE, /heldByView\.get\(view\)\?\.delete\(owner\) && !presentationInteractionHeld\(view\)/)
  assert.doesNotMatch(SOURCE, /useState|useReducer|setState|useSyncExternalStore/,
    'input must not trigger a React render')
})
