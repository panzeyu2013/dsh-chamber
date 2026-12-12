import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCssModuleNames } from './css-module-names.mjs'

test('cached CSS Modules names match the existing defaults and follow content changes', () => {
  const name = createCssModuleNames()
  const css = '.card-long {}\r\n.标题 {}\n.card {}\r.control {}'
  assert.equal(name('card', 'file.css', css), '_card_w1bb8_1')
  assert.equal(name('标题', 'file.css', css), '_标题_w1bb8_3')
  assert.equal(name('control', 'file.css', css), '_control_w1bb8_5')
  assert.equal(name('absent', 'file.css', css), '_absent_w1bb8_1')
  assert.equal(name('card', 'file.css', 'x\n.card {}\n.标题 {}'), '_card_3r5ns_2')
  assert.equal(name('card', 'file.css', css), '_card_w1bb8_1')
})
