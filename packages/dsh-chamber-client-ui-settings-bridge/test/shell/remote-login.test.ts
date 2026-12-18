import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRemoteLogin, officialAuthorizeUrl, remoteLoginAvailable, remoteLoginTarget } from '../../src/client/remote-login.ts'
import type { BridgeServerRow } from '../../src/client/bridge-servers.ts'
import type { RequestOptions } from '@dsh-chamber/dsh-chamber-client-core'

const proof = 'a'.repeat(64)
const url = 'https://platform.deepseek.com/dsh/authorize?id=one'
const waiting = { phase: 'waiting-browser', id: 'own', authorizeUrl: url }
const initial = { phase: 'initializing', id: 'own' }
const origin = 'http://127.0.0.1:52101'
const nonce = 'temporary'

const tick = () => new Promise<void>(resolve => { setImmediate(resolve) })

function fixture(status = 200, options: { verifyOwned?: boolean; verifyStatus?: number } = {}) {
  let active = true
  const calls: string[] = []
  const account = {
    latest: (): typeof waiting | undefined => undefined,
    request: async (root: string) => { calls.push(root); return initial },
    cancel: async (id: string) => { calls.push('cancel ' + id) },
    open: (href: string) => { calls.push('open ' + href) },
    show: (visible: boolean) => { if (visible) calls.push('dialog') },
  }
  const login = createRemoteLogin('dsh-test', proof, () => active, async <T>(path: string, opts?: RequestOptions) => {
    assert.equal(path, '/api/remote-login')
    assert.equal(opts?.method, 'POST')
    assert.equal(opts.credentials, 'omit')
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.headers?.['x-chamber-instance'], 'dsh-test')
    assert.equal(opts.headers?.['x-chamber-source'], proof)
    const action = opts.headers?.['x-chamber-login'] ?? ''
    calls.push(action)
    if (action.startsWith('verify:')) {
      if (options.verifyStatus !== undefined && options.verifyStatus !== 200)
        throw Object.assign(new Error(), { status: options.verifyStatus })
      return { owned: options.verifyOwned ?? true } as T
    }
    if (status !== 200) throw Object.assign(new Error(), { status })
    return { origin, nonce } as T
  })
  const subscribe = () => login.subscribe(() => {})
  return { calls, account, login, subscribe, leave: () => { active = false } }
}

test('remote account entry requires a matching live source and SSH or explicitly secure HTTP transport', () => {
  const row = { id: 'dsh-test', sourceFingerprint: proof, connected: true, transport: 'ssh', kind: 'dsh' } as BridgeServerRow
  assert.ok(remoteLoginAvailable(row, proof))
  assert.ok(remoteLoginAvailable({ ...row, kind: 'gateway', transport: 'http', insecureHttp: false }, proof))
  assert.equal(remoteLoginAvailable(undefined, proof), false)
  assert.equal(remoteLoginAvailable(row, undefined), false)
  assert.equal(remoteLoginAvailable(row, 'b'.repeat(64)), false)
  for (const bad of [{ transport: 'http' }, { transport: 'http', insecureHttp: true }, { kind: 'local' },
    { connected: false }, { linkUp: false }, { linkState: 'suspect' }, { linkState: 'down' }] as const) {
    assert.equal(remoteLoginAvailable({ ...row, ...bad }, proof), false)
  }
})

test('the trust confirmation names the configured host, instance and transport', () => {
  const row = { id: 'dsh-test', sourceFingerprint: proof, connected: true, transport: 'ssh', kind: 'dsh', host: 'box.example', label: 'Box' } as BridgeServerRow
  assert.equal(remoteLoginTarget(row), 'box.example · dsh-test · SSH')
  assert.equal(remoteLoginTarget({ ...row, transport: 'http' }), 'box.example · dsh-test · HTTPS')
  assert.equal(remoteLoginTarget({ ...row, host: undefined }), 'Box · dsh-test · SSH')
})

test('only an active mounted prompt and explicit consent can start the host RPC; verified attempts open only once', async () => {
  const { calls, login, account, subscribe } = fixture()
  login.start(account)
  await login.confirm()
  assert.deepEqual(calls, [])
  subscribe()
  login.observe(waiting)
  login.start(account)
  assert.equal(login.getSnapshot(), 'confirm')
  login.reset()
  await login.confirm()
  assert.deepEqual(calls, [])
  login.start(account)
  const start = account.request
  account.request = async root => {
    account.latest = () => waiting
    login.observe(waiting)
    return start(root)
  }
  await Promise.all([login.confirm(), login.confirm()])
  await tick()
  login.observe(waiting)
  assert.deepEqual(calls, ['begin', origin, 'verify:' + nonce, 'dialog', 'open ' + url])
  assert.ok(login.owns('own'))
  login.observe({ id: 'own', phase: 'succeeded' })
  login.observe(waiting)
  await tick()
  assert.equal(login.owns('own'), false)
  assert.deepEqual(calls, ['begin', origin, 'verify:' + nonce, 'dialog', 'open ' + url])
})

test('switching before or after reservation, unexpected attempt and unsafe authorize destinations are closed', async () => {
  for (const stage of ['before', 'pending', 'after', 'different', 'bad-url']) {
    const { calls, login, account, subscribe, leave } = fixture()
    subscribe()
    login.start(account)
    if (stage === 'before') leave()
    const confirmed = login.confirm()
    if (stage === 'pending') login.reset()
    await confirmed
    if (stage === 'after') leave()
    login.observe({ ...waiting, id: stage === 'different' ? 'foreign' : 'own',
      authorizeUrl: stage === 'bad-url' ? 'https://untrusted.example/dsh/authorize' : url })
    await tick()
    assert.deepEqual(calls, stage === 'before' ? [] : stage === 'pending' ? ['begin', nonce] :
      stage === 'after' ? ['begin', origin, nonce] :
        stage === 'different' ? ['begin', origin] : ['begin', origin, nonce])
    assert.equal(login.getSnapshot(), stage === 'different' ? 'busy' : stage === 'bad-url' ? 'failed' : undefined)
  }
  for (const href of ['javascript:alert(1)', 'http://platform.deepseek.com/dsh/authorize', 'https://u@platform.deepseek.com/dsh/authorize',
    url + '#fake', url.replace('authorize', 'other'), url.replace('.com/', '.com.example/')]) {
    assert.equal(officialAuthorizeUrl(href), false)
  }
})

test('busy and unsupported gateway requests never reach the host or take over another login', async () => {
  for (const status of [403, 409, 501, 503]) {
    const { calls, login, account, subscribe } = fixture(status)
    subscribe()
    login.start(account)
    await login.confirm()
    assert.deepEqual(calls, ['begin'])
    assert.equal(login.getSnapshot(), status === 409 ? 'busy' : status === 503 ? 'failed' : 'unsupported')
  }
  const { calls, login, account, subscribe } = fixture()
  subscribe()
  account.latest = () => waiting
  login.start(account)
  assert.equal(login.getSnapshot(), 'busy')
  assert.deepEqual(calls, [])
  login.reset()
  account.latest = () => undefined
  login.start(account)
  account.request = async () => waiting
  await login.confirm()
  assert.equal(login.getSnapshot(), 'busy')
  assert.deepEqual(calls, ['begin', nonce])
})

test('a waiting response is rejected as a join and an unverified initializing attempt is neither opened nor canceled', async () => {
  {
    const { calls, login, account, subscribe } = fixture()
    subscribe()
    login.start(account)
    account.request = async () => {
      login.observe(initial)
      account.latest = () => waiting
      return waiting
    }
    await login.confirm()
    assert.equal(login.getSnapshot(), 'busy')
    assert.equal(login.owns('own'), false)
    assert.deepEqual(calls, ['begin', nonce])
  }
  for (const owned of [true, false]) {
    const { calls, login, account, subscribe } = fixture(200, { verifyOwned: owned })
    subscribe()
    login.start(account)
    await login.confirm()
    login.observe(waiting)
    await tick()
    if (owned) {
      assert.deepEqual(calls, ['begin', origin, 'verify:' + nonce, 'dialog', 'open ' + url])
      assert.equal(login.owns('own'), true)
      login.reset()
      assert.deepEqual(calls, ['begin', origin, 'verify:' + nonce, 'dialog', 'open ' + url, nonce, 'cancel own'])
    } else {
      assert.deepEqual(calls, ['begin', origin, 'verify:' + nonce])
      assert.equal(login.getSnapshot(), 'busy')
      assert.equal(login.owns('own'), false)
      login.reset()
      assert.deepEqual(calls, ['begin', origin, 'verify:' + nonce, nonce])
    }
  }
})

test('leaving during the start RPC or a failed ownership probe never cancels the unverified attempt', async () => {
  for (const leave of [false, true]) {
    const { calls, login, account, subscribe } = fixture()
    subscribe()
    login.start(account)
    account.request = async () => {
      login.observe(initial)
      if (leave) login.reset()
      return initial
    }
    await login.confirm()
    await tick()
    assert.deepEqual(calls, leave ? ['begin', nonce] : ['begin'])
    assert.equal(login.owns('own'), false)
  }
  const { calls, login, account, subscribe } = fixture(200, { verifyStatus: 502 })
  subscribe()
  login.start(account)
  await login.confirm()
  login.observe(waiting)
  await tick()
  assert.equal(login.getSnapshot(), 'failed')
  assert.deepEqual(calls, ['begin', origin, 'verify:' + nonce])
  assert.equal(login.owns('own'), false)
})
