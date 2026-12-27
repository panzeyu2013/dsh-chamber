import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { applyVendorPatches } from './vendor-patches.mjs'

test('General settings divides nonempty outputs in CSS without subtree invalidation or a card observer', () => {
  const root = new URL('../../../vendor/harness-checkout/packages/client/ui-settings-general/src/client/', import.meta.url)
  const css = readFileSync(new URL('GeneralSection.module.css', root), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '')
  assert.doesNotMatch(css, /\[data-slot='settings\.general\.group'\][^,{}]*:has\(/u)
  for (const row of ['[data-slot-item]:not(:empty)', '[data-slot-error]']) {
    assert.ok(css.includes(`:is([data-slot-item]:not(:empty), [data-slot-error]) ~ ${row}::before`))
  }
  const card = new URL('GeneralSection.tsx', root)
  assert.equal(applyVendorPatches(card.pathname, readFileSync(card, 'utf8')), undefined)
})
