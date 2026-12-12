import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import * as Gateway from '../../src/client/index.ts'

function contribution(first: string, ...rest: string[]): TypertRemoteContribution {
  const name = `@fixture/${first}`
  return {
    package: name,
    descriptors: [first, ...rest].map(namespace => ({
      id: `${name}#${namespace}/read`,
      service: namespace,
      namespace,
      method: 'read',
      invocation: { kind: 'direct' },
      parameters: [],
      result: { mode: 'strict', typeSymbol: 'fixture#Result', create: () => z.string() },
    })),
  }
}

async function createContext(): Promise<Context> {
  const ctx = new Context()
  ctx.provide('chamberInstanceId', 'local')
  ctx.provide('chamberTransport', 'local')
  const registered = new Set<string>()
  ctx.reflect.provide('typert', {
    remotes: {
      register(remote: TypertRemoteContribution) {
        assert.equal(registered.has(remote.package), false, 'a package may only have one registration')
        registered.add(remote.package)
        return () => { registered.delete(remote.package) }
      },
    },
  })
  ctx.reflect.provide('connection', {
    interactions: 'none',
    rpc: { open: () => { throw new Error('This test never opens a stream') } },
    generation: { subscribe: () => () => {}, getSnapshot: () => undefined },
  })
  await ctx.plugin({ inject: [...Gateway.inject, 'chamberInstanceId', 'chamberTransport'], apply: Gateway.apply })
  return ctx
}

test('a namespace can retire while its dependent withdraws another contribution', { timeout: 2000 }, async () => {
  const ctx = await createContext()
  const owner = ctx.plugin({
    name: 'settings owner',
    inject: ['remote'],
    async apply(scope) { await scope.remote.$mount(contribution('settings')) },
  })
  await owner
  await ctx.plugin({
    name: 'settings consumer',
    inject: ['remote', 'remote.settings'],
    async apply(scope) { await scope.remote.$mount(contribution('secondary')) },
  })
  assert.ok(ctx.get('remote.secondary', false))

  await owner.dispose()

  assert.equal(ctx.get('remote.settings', false), undefined)
  assert.equal(ctx.get('remote.secondary', false), undefined)
  await ctx.fiber.dispose()
})

test('a replacement waits for its own provider to retire while unrelated mounts can proceed', { timeout: 2000 }, async () => {
  const ctx = await createContext()
  const settings = contribution('settings')
  const unmountSettings = await ctx.remote.$mount(settings)
  const disposing = Promise.withResolvers<void>()
  const allowDisposal = Promise.withResolvers<void>()
  await ctx.plugin({
    name: 'settings consumer',
    inject: ['remote.settings'],
    apply(scope) {
      scope.effect(() => async () => {
        disposing.resolve()
        await allowDisposal.promise
      })
    },
  })
  const retired = unmountSettings()
  await disposing.promise
  let remounted = false
  const replacement = ctx.remote.$mount(settings).then(dispose => {
    remounted = true
    return dispose
  })
  const unmountIndependent = await ctx.remote.$mount(contribution('independent'))
  assert.ok(ctx.get('remote.independent', false))
  assert.equal(remounted, false)

  allowDisposal.resolve()
  await retired
  const unmountReplacement = await replacement
  assert.ok(ctx.get('remote.settings', false))
  await unmountIndependent()
  await unmountReplacement()
  await ctx.fiber.dispose()
})

test('a loading dependent cannot mount into the provider it is keeping alive', { timeout: 2000 }, async () => {
  const ctx = await createContext()
  const settings = contribution('settings')
  const unmountSettings = await ctx.remote.$mount(settings)
  await ctx.plugin({
    name: 'settings adapter',
    inject: ['remote.settings'],
    apply(scope) { scope.provide('settingsAdapter', true) },
  })
  const started = Promise.withResolvers<void>()
  const allowMount = Promise.withResolvers<void>()
  const mounted = Promise.withResolvers<() => Promise<void>>()
  const consumer = ctx.plugin({
    name: 'loading settings extension',
    inject: ['remote', 'settingsAdapter'],
    async apply(scope) {
      started.resolve()
      await allowMount.promise
      await scope.remote.$mount(settings).then(mounted.resolve, mounted.reject)
    },
  })
  await started.promise
  const retired = unmountSettings()
  // This mutation completes only after the settings provider has begun retiring.
  const unmountIndependent = await ctx.remote.$mount(contribution('independent'))
  const rejected = assert.rejects(mounted.promise, /depends on the retiring provider/)
  allowMount.resolve()

  await rejected
  await retired
  await consumer.dispose()
  const replacement = await ctx.remote.$mount(settings)
  assert.ok(ctx.get('remote.settings', false))
  await replacement()
  await unmountIndependent()
  await ctx.fiber.dispose()
})

test('failed provider activation can clean up other contributions before rollback completes', { timeout: 2000 }, async () => {
  const ctx = await createContext()
  const unmountAuxiliary = await ctx.remote.$mount(contribution('auxiliary'))
  const failure = new Error('fixture activation failure')
  let partialWasProvided = false
  const removeEffect = ctx.on('internal/plugin', fiber => {
    if (fiber.name === 'remote.failed') fiber.ctx.effect(() => unmountAuxiliary)
  })
  const removeFailure = ctx.on('internal/config', (fiber, next) => {
    if (fiber.name !== 'remote.failed') return next()
    partialWasProvided = ctx.get('remote.partial', false) !== undefined
    throw failure
  })
  const group = contribution('partial', 'failed')

  await assert.rejects(ctx.remote.$mount(group), error => error === failure)

  assert.equal(partialWasProvided, true)
  assert.equal(ctx.get('remote.partial', false), undefined)
  assert.equal(ctx.get('remote.failed', false), undefined)
  assert.equal(ctx.get('remote.auxiliary', false), undefined)
  removeEffect()
  removeFailure()
  const unmountRetry = await ctx.remote.$mount(group)
  assert.ok(ctx.get('remote.partial', false))
  assert.ok(ctx.get('remote.failed', false))
  await unmountRetry()
  await ctx.fiber.dispose()
})
