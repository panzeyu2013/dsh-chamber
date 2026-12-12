import assert from 'node:assert/strict'
import test from 'node:test'
import { satisfiesEngines } from './node-engine.mjs'

test('doctor and pin checks require a complete stable version within the allowed branches', () => {
  const range = '^24.1.0 || >=26.3.1'
  for (const version of ['v24.1.0', '24.2.1+local.1', '26.3.1', '27.0.0']) {
    assert.equal(satisfiesEngines(version, range), true, version)
  }
  for (const version of [
    '24.0.9',
    '25.0.0',
    '26.3.0',
    '26.3.1-rc.1',
    '24.1.0foo',
    '024.1.0',
    '24.1.0.1',
    '24.1.0+',
    '24.1',
  ]) {
    assert.equal(satisfiesEngines(version, range), false, version)
  }
  assert.equal(satisfiesEngines('24.1.0', '>=24.1.0-beta.1'), false)
})

test('a caret keeps the first non-zero component fixed for pre-1.0 releases', () => {
  assert.equal(satisfiesEngines('0.2.4', '^0.2.3'), true)
  assert.equal(satisfiesEngines('0.3.0', '^0.2.3'), false)
  assert.equal(satisfiesEngines('0.0.4', '^0.0.3'), false)
  assert.equal(satisfiesEngines('0.0.0', '^0.0.0'), true)
})
