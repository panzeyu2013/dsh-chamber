/**
 * Real-Cordis integration for Windows shared-texture host injection (task-98 G3 / task-114).
 *
 * The unit tests in shared-texture-host.test.ts use fake contexts. This file runs the real
 * vendored Cordis Context (source-mapped test loader; no Electron) so `ctx.provide`, the
 * service tracker's scope binding, claim/release, re-claim, `cuaPreviewPreference` gating
 * (availability and app-cast-style blocked capture), late/replaced preference providers and
 * root-fiber disposal are exercised against the real framework.
 *
 * Runs under --experimental-transform-types + test-cordis-src-register loader (see
 * packages/renderer/scripts/test.mjs for the same real-Cordis pattern).
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { prepareSharedTexture } from '../../shared-texture-host.ts'

interface FiberFace {
  await(): Promise<unknown>
  dispose(): Promise<void>
}
interface CordisContext {
  get(name: string): unknown
  provide(name: string, value: unknown): unknown
  on(name: string, listener: (...args: unknown[]) => void): () => void
  emit(name: string, ...args: unknown[]): void
  effect(start: () => void | (() => void)): unknown
  plugin(plugin: unknown): FiberFace
  fiber: FiberFace
}
interface ClaimLike {
  capabilities(timeoutMs: number): Promise<unknown>
  release(): void
}
interface PreferenceLike {
  readonly blocked: { get(): boolean }
  readonly available: () => boolean
  register(): () => void
  onChange(listener: () => void): () => void
}
interface AppCastLikeState {
  blocked: boolean
  captures: number
  captureUnavailable: number
  followCalls: number
}
interface HostMessage {
  type: string
  requestId: number
  request: { op: string; timeoutMs?: number }
}

const { Context } = (await import('@deepseek-ai/cordis')) as unknown as { Context: new () => CordisContext }

const fixtureDirectory = mkdtempSync(join(tmpdir(), 'dsh-chamber-host-real-'))
const hopPath = join(fixtureDirectory, 'hop.cjs')
const receiverPath = join(fixtureDirectory, 'frame-forwarding.node')
writeFileSync(hopPath, '')
writeFileSync(receiverPath, '')
test.after(() => rmSync(fixtureDirectory, { recursive: true, force: true }))

const capabilitiesValue = {
  supported: true,
  pid: 77,
  hop: { addon: hopPath },
  ingress: { endpoint: 'ai.deepseek.shared-texture.' + 'a'.repeat(32) },
}

class TestChannel {
  connected = true
  readonly sent: HostMessage[] = []
  autoReply: ((message: HostMessage) => { value?: unknown; error?: string } | undefined) | undefined
  private readonly emitter = new EventEmitter()
  readonly send = (message: object, callback: (error: Error | null) => void): void => {
    const typed = message as HostMessage
    this.sent.push(typed)
    callback(null)
    const reply = this.autoReply?.(typed)
    if (reply !== undefined) {
      queueMicrotask(() => {
        this.emitter.emit('message', { type: 'shared-texture', requestId: typed.requestId, ...reply })
      })
    }
  }
  onMessage(listener: (message: unknown) => void): void { this.emitter.on('message', listener) }
  offMessage(listener: (message: unknown) => void): void { this.emitter.off('message', listener) }
  onDisconnect(listener: () => void): void { this.emitter.on('disconnect', listener) }
  offDisconnect(listener: () => void): void { this.emitter.off('disconnect', listener) }
  messageListeners(): number { return this.emitter.listenerCount('message') }
  disconnectListeners(): number { return this.emitter.listenerCount('disconnect') }
}

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('timed out waiting for ' + description)
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
}

function installRealHost() {
  const ctx = new Context()
  const channel = new TestChannel()
  channel.autoReply = message => (message.request.op === 'capabilities' ? { value: capabilitiesValue } : undefined)
  let originalAvailability = true
  const preference = { available: () => originalAvailability }
  ctx.provide('cuaPreviewPreference', preference)
  const install = prepareSharedTexture({ platform: 'win32', channel, frameReceiverPath: receiverPath })
  assert.ok(install)
  install(ctx)
  return {
    ctx,
    channel,
    preference,
    setOriginalAvailability(value: boolean) { originalAvailability = value },
  }
}

/** Upstream cuaPreviewPreference shape without loading the vendor CUA plugin. */
function createPreference(ctx: CordisContext) {
  const write = Symbol.for('cosmokit.volatile.write')
  let blocked = false
  let registrations = 0
  const blockedVolatile = Object.freeze({
    get: () => blocked,
    [write]: (value: boolean) => { blocked = value },
  })
  const preference: PreferenceLike = {
    blocked: blockedVolatile,
    available: () => registrations > 0,
    register() {
      registrations++
      let released = false
      return () => {
        if (!released) {
          released = true
          registrations--
        }
      }
    },
    onChange(listener: () => void) {
      return ctx.on('loader/volatile-update', (paths: unknown) => {
        if (Array.isArray(paths) && paths.some(path => Array.isArray(path) && path[0] === 'blockPreview')) listener()
      })
    },
  }
  return { preference, setBlocked(value: boolean) { blocked = value } }
}

/** Mirrors upstream app-cast's cuaPreviewPreference consumer and cua/operation-submit blocked gate. */
function createAppCastLike(ctx: CordisContext) {
  const state: AppCastLikeState = { blocked: false, captures: 0, captureUnavailable: 0, followCalls: 0 }
  const fiber = ctx.plugin({
    name: 'test-app-cast',
    inject: ['cuaPreviewPreference'],
    apply(scope: CordisContext & { cuaPreviewPreference: PreferenceLike }) {
      const preference = scope.cuaPreviewPreference
      let blocked = false
      const follow = () => {
        state.followCalls++
        blocked = preference.blocked.get()
        state.blocked = blocked
      }
      scope.effect(() => preference.register())
      scope.effect(() => preference.onChange(follow))
      scope.effect(() => () => { state.blocked = false })
      follow()
      scope.on('cua/operation-submit', () => {
        // Upstream app-cast checks this cached blocked value before admitting a capture.
        if (blocked) return
        // Without the blocked gate, DesktopCapture.check() would surface capture-unavailable here.
        if (!preference.available()) {
          state.captureUnavailable++
          return
        }
        state.captures++
      })
    },
  })
  return { state, fiber }
}

const tick = () => new Promise<void>(resolve => { setTimeout(resolve, 0) })

test('real Cordis: installed host service binds a claim to the accessing scope and releases it on dispose', async () => {
  const { ctx, channel, preference } = installRealHost()
  try {
    assert.deepEqual(ctx.get('desktopFrameReceiver'), { path: receiverPath })
    assert.ok(ctx.get('sharedTexture'))
    await waitFor(() => preference.available(), 'Main capability probe to enable previews')

    let firstClaim: ClaimLike | undefined
    let firstScope: unknown
    const firstFiber = ctx.plugin({
      name: 'texture-claim-first',
      inject: ['sharedTexture'],
      apply(scope: CordisContext & { sharedTexture: { claim(): ClaimLike } }) {
        firstScope = scope
        firstClaim = scope.sharedTexture.claim()
      },
    })
    await firstFiber.await()
    assert.ok(firstClaim)
    assert.notEqual(firstScope, ctx, 'inject gives the plugin its own child scope')

    let secondError: unknown
    const secondFiber = ctx.plugin({
      name: 'texture-claim-conflict',
      inject: ['sharedTexture'],
      apply(scope: CordisContext & { sharedTexture: { claim(): ClaimLike } }) {
        try { scope.sharedTexture.claim() } catch (error) { secondError = error }
      },
    })
    await secondFiber.await()
    assert.match(String(secondError), /already claimed/u)
    await secondFiber.dispose()

    // Disposing the claiming fiber runs the Cordis effect cleanup registered by claim().
    await firstFiber.dispose()
    await assert.rejects(firstClaim.capabilities(1000), /claim was released/u)

    // The same service accepts a fresh claim after the prior scope released it.
    let nextClaim: ClaimLike | undefined
    const nextFiber = ctx.plugin({
      name: 'texture-claim-next',
      inject: ['sharedTexture'],
      apply(scope: CordisContext & { sharedTexture: { claim(): ClaimLike } }) {
        nextClaim = scope.sharedTexture.claim()
      },
    })
    await nextFiber.await()
    assert.ok(nextClaim)
    nextClaim.release()
    secondError = undefined
    const thirdFiber = ctx.plugin({
      name: 'texture-claim-after-release',
      inject: ['sharedTexture'],
      apply(scope: CordisContext & { sharedTexture: { claim(): ClaimLike } }) {
        try { scope.sharedTexture.claim().release() } catch (error) { secondError = error }
      },
    })
    await thirdFiber.await()
    assert.equal(secondError, undefined)
    await Promise.all([nextFiber.dispose(), thirdFiber.dispose()])
  } finally {
    // Root-fiber disposal runs the installer's service.stop() effect.
    await ctx.fiber.dispose()
  }
  assert.equal(channel.messageListeners(), 0)
  assert.equal(channel.disconnectListeners(), 0)
})

test('real Cordis: preview preference gating follows Main capability and keeps its original availability', async () => {
  // Supported host: once the probe answers, preview availability keeps both Main and the original preference true.
  const supported = installRealHost()
  await waitFor(() => supported.preference.available(), 'supported preview availability')
  assert.equal(supported.preference.available(), true)
  supported.setOriginalAvailability(false)
  assert.equal(supported.preference.available(), false, 'the original preference still gates availability')
  await supported.ctx.fiber.dispose()

  // Unsupported host: Main reports no GPU compositor; the gate must hide the preview entry even though app-cast registered.
  const ctx = new Context()
  const channel = new TestChannel()
  channel.autoReply = message => (message.request.op === 'capabilities'
    ? { value: { supported: false, reason: 'gpu-compositing-disabled', pid: 77 } }
    : undefined)
  const unsupportedPreference = { available: () => true }
  ctx.provide('cuaPreviewPreference', unsupportedPreference)
  const install = prepareSharedTexture({ platform: 'win32', channel, frameReceiverPath: receiverPath })
  assert.ok(install)
  install(ctx)
  await waitFor(() => channel.sent.length > 0, 'capability request' )
  await new Promise(resolve => { setTimeout(resolve, 20) })
  assert.equal(unsupportedPreference.available(), false)
  await ctx.fiber.dispose()
})
test('real Cordis: unavailable capability blocks app-cast capture and a query retries the probe', async () => {
  const ctx = new Context()
  const channel = new TestChannel()
  let supported = false
  channel.autoReply = message => message.request.op === 'capabilities'
    ? { value: supported ? capabilitiesValue : { supported: false, reason: 'gpu-compositing-disabled', pid: 77 } }
    : undefined
  const { preference } = createPreference(ctx)
  ctx.provide('cuaPreviewPreference', preference)
  const install = prepareSharedTexture({ platform: 'win32', channel, frameReceiverPath: receiverPath })
  assert.ok(install)
  install(ctx)
  const appCast = createAppCastLike(ctx)
  await appCast.fiber.await()
  await waitFor(() => appCast.state.blocked, 'capability gate to block app-cast')
  assert.equal(preference.available(), false)
  ctx.emit('cua/operation-submit')
  await tick()
  assert.equal(appCast.state.captures, 0, 'blocked app-cast must not start a capture')
  assert.equal(appCast.state.captureUnavailable, 0, 'the blocked path must not reach capture-unavailable')

  supported = true
  await waitFor(() => preference.available() && !appCast.state.blocked, 'availability query to retry and unblock')
  ctx.emit('cua/operation-submit')
  await tick()
  assert.equal(appCast.state.captures, 1)
  assert.equal(appCast.state.captureUnavailable, 0)
  await ctx.fiber.dispose()
})

test('real Cordis: late preference provider and failed initial probe are gated, then recover via a query', async () => {
  const ctx = new Context()
  const channel = new TestChannel()
  let failProbe = true
  let supported = false
  channel.autoReply = message => {
    if (message.request.op !== 'capabilities') return undefined
    if (failProbe) return { error: 'Main not ready' }
    return { value: supported ? capabilitiesValue : { supported: false, reason: 'gpu-compositing-disabled', pid: 77 } }
  }
  const install = prepareSharedTexture({ platform: 'win32', channel, frameReceiverPath: receiverPath })
  assert.ok(install)
  install(ctx)
  await waitFor(() => channel.sent.length >= 1, 'initial failed probe')

  // The preference provider appears after the installer ran; ctx.inject must still gate it.
  const { preference } = createPreference(ctx)
  const provider = ctx.plugin({
    name: 'test-preference-late',
    apply(scope: CordisContext) { scope.provide('cuaPreviewPreference', preference) },
  })
  await provider.await()
  const appCast = createAppCastLike(ctx)
  await appCast.fiber.await()
  await waitFor(() => appCast.state.blocked, 'late provider to be gated')
  assert.equal(preference.available(), false)
  ctx.emit('cua/operation-submit')
  await tick()
  assert.equal(appCast.state.captures, 0)
  assert.equal(appCast.state.captureUnavailable, 0)

  failProbe = false
  supported = true
  await waitFor(() => preference.available() && !appCast.state.blocked, 'query-triggered retry to recover')
  ctx.emit('cua/operation-submit')
  await tick()
  assert.equal(appCast.state.captures, 1)
  assert.equal(appCast.state.captureUnavailable, 0)
  await ctx.fiber.dispose()
})

test('real Cordis: replacing the cuaPreviewPreference provider re-gates the new preference', async () => {
  const ctx = new Context()
  const channel = new TestChannel()
  channel.autoReply = message => (message.request.op === 'capabilities'
    ? { value: { supported: false, reason: 'gpu-compositing-disabled', pid: 77 } }
    : undefined)
  const install = prepareSharedTexture({ platform: 'win32', channel, frameReceiverPath: receiverPath })
  assert.ok(install)
  install(ctx)
  await waitFor(() => channel.sent.length >= 1, 'initial probe')

  const first = createPreference(ctx)
  const providerOne = ctx.plugin({
    name: 'test-preference-one',
    apply(scope: CordisContext) { scope.provide('cuaPreviewPreference', first.preference) },
  })
  await providerOne.await()
  const firstCast = createAppCastLike(ctx)
  await firstCast.fiber.await()
  await waitFor(() => firstCast.state.blocked && !first.preference.available(), 'first provider gated')
  await providerOne.dispose()

  const second = createPreference(ctx)
  const providerTwo = ctx.plugin({
    name: 'test-preference-two',
    apply(scope: CordisContext) { scope.provide('cuaPreviewPreference', second.preference) },
  })
  await providerTwo.await()
  const secondCast = createAppCastLike(ctx)
  await secondCast.fiber.await()
  await waitFor(() => secondCast.state.blocked && !second.preference.available(), 'replaced provider gated')
  ctx.emit('cua/operation-submit')
  await tick()
  assert.equal(secondCast.state.captures, 0)
  assert.equal(secondCast.state.captureUnavailable, 0)
  await ctx.fiber.dispose()
})

test('real Cordis: an availability query re-probes and blocks a previously available preference', async () => {
  const ctx = new Context()
  const channel = new TestChannel()
  let supported = true
  channel.autoReply = message => message.request.op === 'capabilities'
    ? { value: supported ? capabilitiesValue : { supported: false, reason: 'gpu-compositing-disabled', pid: 77 } }
    : undefined
  const { preference } = createPreference(ctx)
  ctx.provide('cuaPreviewPreference', preference)
  const install = prepareSharedTexture({ platform: 'win32', channel, frameReceiverPath: receiverPath })
  assert.ok(install)
  install(ctx)
  const appCast = createAppCastLike(ctx)
  await appCast.fiber.await()
  await waitFor(() => preference.available() && !appCast.state.blocked, 'initial capability to allow previews')
  ctx.emit('cua/operation-submit')
  await tick()
  assert.equal(appCast.state.captures, 1)

  supported = false
  await waitFor(() => !preference.available() && appCast.state.blocked, 'query-triggered capability loss')
  ctx.emit('cua/operation-submit')
  await tick()
  assert.equal(appCast.state.captures, 1, 'a lost capability must stop further captures')
  assert.equal(appCast.state.captureUnavailable, 0)
  await ctx.fiber.dispose()
})


