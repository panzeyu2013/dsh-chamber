import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCssModuleNames, createProductionCssModuleNames } from './css-module-names.mjs'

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

test('production CSS tokens are path independent and stable across import order', () => {
  const a = createProductionCssModuleNames()
  const b = createProductionCssModuleNames()
  const css = '.card {} .title {}'
  const card = a('card', '/a/settings.css', css)
  const title = b('title', '/b/settings.css', css)
  assert.match(card, /^_[a-zA-Z0-9_-]{6}$/u)
  assert.notEqual(card, title)
  assert.equal(a('title', '/a/settings.css', css), title)
  assert.equal(b('card', '/b/settings.css', css), card)
  assert.notEqual(a('card', '/a/settings.css', '.card { color: red }'), card)
  assert.equal(a('card', '/a/settings.css', css), card)
})

test('a short token collision fails the build instead of merging two unrelated rules', () => {
  const allocate = createProductionCssModuleNames(() => '_collision')
  const css = '.card {} .title {}'
  assert.equal(allocate('card', 'a.css', css), allocate('card', 'b.css', css))
  assert.throws(() => allocate('title', 'a.css', css), /CSS Modules collision/u)
})
