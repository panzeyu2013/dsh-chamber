/**
 * Real-Cordis regression for the public client-plugin context contract v1
 * (design 09 §4): a per-entry chamberBasePath is visible to a child plugin's
 * apply(ctx) through Cordis get(), and a native (non-chamber) context exposes
 * no value. The value-shape/rejection cases live in
 * test/lifecycle/chamber-base-path-contract.test.ts; this file covers the
 * framework provide/get join the fake-context tests cannot.
 *
 * Runs under --experimental-transform-types (vendored Cordis source uses
 * parameter properties) plus the shell and Cordis source loaders. A missing
 * vendor tree fails with an explicit hint instead of a bare module-not-found.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createApi } from '../../control-plane/src/api.ts'
import { fakeHttpRequest, fakeRequest, fakeResponse, proxyFor, quietLogger } from '../../control-plane/test/support/proxy-fakes.ts'
import { executePatchedBundle, loadPatchedBundle } from '../src/patched-bundle-load.ts'
import { classifyProfilePluginBundle } from '../src/profile-plugin-adapters.ts'

const CORDIS_SRC = fileURLToPath(new URL('../../../vendor/harness-packages/@deepseek-ai/cordis/src/index.ts', import.meta.url))
const COSMOKIT_SRC = fileURLToPath(new URL('../../../vendor/harness-packages/@deepseek-ai/cosmokit/src/index.ts', import.meta.url))
assert.ok(
  existsSync(CORDIS_SRC) && existsSync(COSMOKIT_SRC),
  'real-Cordis contract test needs the pinned vendor sources; run node scripts/dev/bootstrap/ensure-harness-vendor.mjs',
)

const { Context } = await import('@deepseek-ai/cordis')
const { createChamberContextSetup } = await import('../src/shell.ts')

const tick = () => new Promise(resolve => setTimeout(resolve, 20))

test('real Cordis: a child plugin apply sees its own per-entry base path', async () => {
  const local = new Context()
  createChamberContextSetup('local', '/api/i/local', 'local', 'local')(local)
  const ssh = new Context()
  createChamberContextSetup('ssh-a', '/api/i/ssh-a', 'ab'.repeat(32), 'ssh')(ssh)

  let seenLocal
  let seenSsh
  const route = child => [child.get('chamberBasePath'), child.get('chamberSourceBoundBasePath')]
  local.plugin({ name: 'local-probe', apply(child) { seenLocal = route(child) } })
  ssh.plugin({ name: 'ssh-probe', apply(child) { seenSsh = route(child) } })
  await tick()

  assert.deepEqual(seenLocal, ['/api/i/local', undefined])
  assert.deepEqual(seenSsh, ['/api/i/ssh-a', undefined])
})

test('a legacy settings plugin sends its own GET and POST through the owning source', async t => {
  const id = 'fixture-legacy-settings'
  const sourceId = 'dsh-fixture'
  const publicBase = '/api/i/' + sourceId
  const originalProof = 'a'.repeat(64)
  const replacementProof = 'b'.repeat(64)
  const anchor = 'const API = "/api/fixture-settings";'
  const witness = 'name: "settings.section",'
  const source = `window.__ModuleLoader__.load({
  id: "${id}",
  factory: (require) => {
    ${anchor}
    const apply = ctx => ctx.slots.register({
      ${witness}
      inject: () => ({
        read: () => fetch(API + "/status?view=settings"),
        save: async (ready, value) => {
          await ready;
          return fetch(API + "/save", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value }) });
        },
      }),
    });
    return { inject: ["slots"], apply };
  },
});`
  const upstream = fakeHttpRequest((url) => ({ response: {
    status: 200, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port: url.port, path: url.pathname + url.search }),
  } }))
  const proxy = proxyFor(upstream.fn, { getLocalDshPort: () => 48110 })
  const register = (port, fingerprint) => proxy.registerTransport('dsh:fixture', `http://127.0.0.1:${port}`, undefined, {
    transport: 'ssh', sourceFingerprint: fingerprint,
  })
  register(48111, originalProof)
  const api = createApi({ logger: quietLogger, instanceProxy: proxy })
  const requestPaths = []
  const fetchFromPlugin = async (path, init = {}) => {
    requestPaths.push(path)
    const res = fakeResponse()
    await api.handle(fakeRequest(path, init.method, { host: 'localhost', ...init.headers }, init.body), res)
    return new Response(res.body, { status: res.status, headers: res.headers })
  }

  let plugin
  const window = { dshChamber: { desktopSsh: {} }, __ModuleLoader__: { load: entry => { plugin = entry.factory() } } }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window })
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Object.defineProperty(globalThis, 'window', previous)
  })
  const url = `${publicBase}/plugins/??${id}/client.js&rev=fixture`
  const match = classifyProfilePluginBundle(url, [{
    packageId: id, metadata: { inject: ['slots'] }, requireHostRoute: true, witnesses: [witness], reason: 'fixture owns raw settings routes',
    anchorRewrites: [{ anchor, replacement: 'const API = (__dshChamberBasePath ?? "") + "/api/fixture-settings";' }],
  }])
  assert.equal(match.kind, 'patch')
  const compile = text => new Function('window', 'fetch', text).bind(undefined, window, fetchFromPlugin)
  await loadPatchedBundle(url, match.patch, {
    readText: async () => source,
    execute: (text, target) => executePatchedBundle(text, target, compile),
    compile,
    loadUnpatched: () => assert.fail('the original bundle must not execute in Chamber'),
    createTimeoutError: message => new Error(message),
    timeoutMs: 1000, setTimeout, clearTimeout,
  })
  assert.ok(plugin)

  const mount = async (instanceId, base, proof) => {
    const ctx = new Context()
    createChamberContextSetup(instanceId, base, proof)(ctx)
    const section = Promise.withResolvers()
    ctx.provide('slots', { register: entry => { section.resolve(entry.inject()) } })
    ctx.plugin(plugin)
    return section.promise
  }
  const [local, original] = await Promise.all([
    mount('local', '/api/i/local', 'local'), mount(sourceId, publicBase, originalProof),
  ])
  const statusPath = '/api/fixture-settings/status?view=settings'
  assert.deepEqual(await (await original.read()).json(), { port: '48111', path: statusPath })
  const write = Promise.withResolvers()
  const save = original.save(write.promise, 'keep original source')
  assert.deepEqual(await (await local.read()).json(), { port: '48110', path: statusPath })
  write.resolve()
  assert.deepEqual(await (await save).json(), { port: '48111', path: '/api/fixture-settings/save' })
  assert.deepEqual(JSON.parse(Buffer.concat(upstream.calls.at(-1).body).toString()), { value: 'keep original source' })
  assert.equal(upstream.calls.at(-1).options.method, 'POST')

  register(48112, replacementProof)
  const before = upstream.calls.length
  const stale = await original.save(Promise.resolve(), 'stale')
  assert.equal(stale.status, 409)
  assert.equal((await stale.json()).code, 'instance_replaced')
  assert.equal(upstream.calls.length, before)
  const replacement = await mount(sourceId, publicBase, replacementProof)
  assert.deepEqual(await (await replacement.read()).json(), { port: '48112', path: statusPath })
  assert.equal(requestPaths.at(-1), `${publicBase}/_source/${replacementProof}${statusPath}`)
})

test('real Cordis: a native context has no base path and the property read is not a fallback', async () => {
  const native = new Context()
  let get
  let propertyRead
  native.plugin({
    name: 'native-probe',
    apply(child) {
      get = child.get('chamberBasePath')
      try {
        propertyRead = child.chamberBasePath
      } catch (error) {
        propertyRead = error
      }
    },
  })
  await tick()

  assert.equal(get, undefined, 'a native dsh host must leave the service absent')
  assert.ok(propertyRead instanceof Error, 'an uninjected property read must throw, not return undefined')
  assert.match(String(propertyRead), /inject|cannot get property/i)
})
