import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createVendorResolve, registerVendor } from './vendor-resolve.mjs'

const BASE = 'file:///repo/scripts/dev/test-support/loader.mjs'

test('a mapped specifier short-circuits to the base-relative target URL', () => {
  const resolve = createVendorResolve(new Map([['@x/mapped', './target.mjs']]), BASE)
  const result = resolve('@x/mapped', {}, () => { throw new Error('nextResolve must not be called') })
  assert.equal(result.url, 'file:///repo/scripts/dev/test-support/target.mjs')
  assert.equal(result.shortCircuit, true)
})

test('an unmapped specifier falls through to nextResolve with its arguments', () => {
  const resolve = createVendorResolve(new Map([['@x/mapped', './target.mjs']]), BASE)
  const context = { parentURL: 'file:///repo/a.ts' }
  const seen = []
  const result = resolve('node:fs', context, (specifier, ctx) => {
    seen.push([specifier, ctx])
    return { url: 'node:fs', shortCircuit: true }
  })
  assert.deepEqual(seen, [['node:fs', context]])
  assert.equal(result.url, 'node:fs')
})

test('targets resolve against the loader file, not the process cwd', () => {
  const resolve = createVendorResolve(
    new Map([['@x/m', '../../../../vendor/x/src/index.ts']]),
    'file:///repo/packages/a/test/support/loader.mjs',
  )
  const result = resolve('@x/m', {}, () => { throw new Error('unmapped') })
  assert.equal(result.url, 'file:///repo/vendor/x/src/index.ts')
})

test('the table is read once: later mutations do not affect the built hook', () => {
  const entries = new Map([['@x/m', './one.mjs']])
  const resolve = createVendorResolve(entries, BASE)
  entries.set('@x/m', './two.mjs')
  const result = resolve('@x/m', {}, () => { throw new Error('unmapped') })
  assert.equal(result.url, 'file:///repo/scripts/dev/test-support/one.mjs')
})

test('later preloads override only the requested specifiers and can be removed', async () => {
  const first = registerVendor(import.meta.url, [
    ['@fixture/shared', 'data:text/javascript,export default 1'],
    ['@fixture/other', 'data:text/javascript,export default 2'],
  ])
  try {
    const second = registerVendor(import.meta.url, [['@fixture/shared', 'data:text/javascript,export default 3']])
    try {
      assert.equal((await import('@fixture/shared')).default, 3)
      assert.equal((await import('@fixture/other')).default, 2)
    } finally {
      second.deregister()
    }
    assert.equal((await import('@fixture/shared')).default, 1)
  } finally {
    first.deregister()
  }
})
