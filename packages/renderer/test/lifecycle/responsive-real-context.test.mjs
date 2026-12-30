import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { dedupeCoveredRows } from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'
import { SlotRegistry } from '../../../../vendor/harness-checkout/packages/client/ui-renderer/src/client/registry.ts'
import UiResponsive from '../../../../vendor/harness-checkout/packages/client/ui-responsive/src/client/index.ts'
import { CHAMBER_COVERED_IDS } from '../../src/chamber-covered.ts'
import { missingInjectedServices, requiredServiceProbeMessage } from '../../src/required-extra-rows.ts'

const provider = '@deepseek-ai/dsh-client-ui-responsive'
const consumer = { id: '@deepseek-ai/dsh-client-ui-conversation', inject: ['slots', 'uiResponsive'] }

for (const hostProvidesRow of [true, false]) {
  test(`the composite owns uiResponsive with the Host row ${hostProvidesRow ? 'present' : 'absent'}`, async t => {
    const host = hostProvidesRow ? [{ id: provider }, consumer] : [consumer]
    assert.deepEqual(dedupeCoveredRows(host, CHAMBER_COVERED_IDS), [])
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    const slots = new SlotRegistry(ctx)
    slots.install({ renderRoot: host => host.root.getSnapshot() })
    slots.register({ name: 'root' }, () => null)
    const read = () => slots.renderSlot('root', {})
    const missing = () => missingInjectedServices([consumer], key => ctx.get(key) !== undefined)
    let started = 0
    const mountConsumer = () => ctx.use({
      name: consumer.id,
      inject: consumer.inject,
      apply() {
        assert.equal(typeof read().props.useMobile(), 'boolean')
        assert.equal(typeof read().keyedHooks.mediaQuery, 'function')
        started++
      },
    })

    // Exercise both boot orders. A consumer arriving first must wait for the root props.
    const early = hostProvidesRow ? undefined : mountConsumer()
    if (early) {
      await early.await()
      assert.equal(started, 0)
      assert.deepEqual(missing(), [{ service: 'uiResponsive', injectedBy: [consumer.id] }])
    }
    const service = ctx.use(UiResponsive)
    await service.await()
    const dependent = early ?? mountConsumer()
    await dependent.await()
    assert.equal(started, 1)
    assert.deepEqual(missing(), [])
    await service.dispose()
    assert.equal(ctx.get('uiResponsive'), undefined)
    assert.equal(read().props.useMobile, undefined)
    assert.equal(read().keyedHooks.mediaQuery, undefined)
    assert.ok(requiredServiceProbeMessage(missing()).includes(provider))
  })
}
