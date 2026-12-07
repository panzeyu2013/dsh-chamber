/**
 * M04 contract, executed against the REAL module system: the composite boot row
 * provides the five platform ids through the upstream `provides` protocol.
 *
 * `react-provides.test.ts` pins the three source declarations (vendored ui-react
 * tsdown map, dsh-client-web platform oracle, composite PLATFORM_PROVIDES); this
 * file executes the constraint that makes those declarations boot-fatal when they
 * drift: `ClientModuleSystem` may only accept `provides` from a row whose manifest
 * entry is `immediately: true`, rejects a second provider of an already-provided id
 * (`already provides`), and answers every import with the ONE factory identity.
 *
 * The vendored `system.ts` uses non-erasable TypeScript syntax, so the manifest
 * entry runs it with `--experimental-transform-types`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ClientModuleSystem } from '../../../../vendor/harness-checkout/packages/client/modules/src/client/system.ts'
import { PLATFORM_PROVIDES } from '../../src/react-provides.ts'

/** One module system over a queue-only registration target (the composite boot shape). */
function system(plugins) {
  const target = { mode: 'queue', pendingQueue: [], load() {} }
  const modules = new ClientModuleSystem({
    manifest: { modules: [], plugins },
    registrationTarget: target,
    bootstrapModule: { id: '@deepseek-ai/dsh-client-modules', exports: {} },
    staticModules: [],
    loadBundle: async () => { assert.fail('the contract test must not load a bundle') },
  })
  return { modules, target }
}

test('the immediate composite row provides the five ids once; a second provider or a non-immediate row is rejected', async () => {
  const { modules, target } = system([
    { id: '@dsh-chamber/app', immediately: true },
    { id: '@deepseek-ai/dsh-client-ui-react', immediately: true },
    { id: '@deepseek-ai/dsh-client-ui-plugin-manager', immediately: false },
  ])
  try {
    target.load({ id: '@dsh-chamber/app', factory: () => ({ inject: ['slots'], apply() {} }), provides: PLATFORM_PROVIDES })
    for (const [id, factory] of Object.entries(PLATFORM_PROVIDES)) {
      const first = await modules.import(id)
      const second = await modules.import(id)
      assert.equal(first, factory(), id + ' must be answered by the composite factory')
      assert.equal(second, first, id + ' must keep ONE page-level identity across imports')
    }
    // The host graph's ui-react row is the upstream provider; when it arrives after
    // the composite row, the module system rejects the duplicate provider. This is
    // exactly the N-ctx boot-fatal shape the composite supply exists to prevent.
    assert.throws(() => target.load({
      id: '@deepseek-ai/dsh-client-ui-react', factory: () => ({}), provides: PLATFORM_PROVIDES,
    }), /already provides/u)
    // A row without `immediately` cannot provide at all: assertMayProvide rejects
    // the registration even before duplicate checking.
    assert.throws(() => target.load({
      id: '@deepseek-ai/dsh-client-ui-plugin-manager', factory: () => ({}), provides: { 'made-up': () => ({}) },
    }), /immediately/u)
  } finally {
    await modules.dispose()
  }
})

test('the provided React namespace is the page identity the composite factories return', async () => {
  const { modules, target } = system([{ id: '@dsh-chamber/app', immediately: true }])
  try {
    target.load({ id: '@dsh-chamber/app', factory: () => ({ inject: ['slots'], apply() {} }), provides: PLATFORM_PROVIDES })
    const react = await modules.import('react')
    assert.match(String(react.version), /^19\./u, 'the page framework identity is React 19')
    assert.equal(typeof react.createElement, 'function')
    assert.equal(react, PLATFORM_PROVIDES.react(), 'the module system answers with the composite factory instance')
  } finally {
    await modules.dispose()
  }
})
