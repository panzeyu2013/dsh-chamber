import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRemoteLogin, officialAuthorizeUrl, remoteLoginAvailable } from '../../src/client/remote-login.ts'
import type { BridgeServerRow } from '../../src/client/bridge-servers.ts'
import type { RequestOptions } from '@dsh-chamber/dsh-chamber-client-core'

const proof = 'a'.repeat(64)
const url = 'https://platform.deepseek.com/dsh/authorize?id=one'
const waiting = { phase: 'waiting-browser', id: 'own', authorizeUrl: url }
const initial = { phase: 'initializing', id: 'own' }
const origin = 'http://127.0.0.1:52101'
const nonce = 'temporary'

function fixture(status = 200) {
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
    calls.push(opts.headers?.['x-chamber-login'] ?? '')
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

test('only an active mounted prompt and explicit consent can start the host RPC; early frames open only once', async () => {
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
  login.observe(waiting)
  assert.deepEqual(calls, ['begin', origin, 'dialog', 'open ' + url])
  assert.ok(login.owns('own'))
  login.observe({ id: 'own', phase: 'succeeded' })
  login.observe(waiting)
  assert.equal(login.owns('own'), false)
  assert.deepEqual(calls, ['begin', origin, 'dialog', 'open ' + url])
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
    assert.deepEqual(calls, stage === 'before' ? [] : stage === 'pending' ? ['begin', nonce] :
      ['begin', origin, 'dialog', nonce, 'cancel own'])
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

test('a waiting response is ownable only after its initialization frame, and cancellation during the RPC releases both sides', async () => {
  for (const leave of [false, true]) {
    const { calls, login, account, subscribe } = fixture()
    subscribe()
    login.start(account)
    account.request = async () => {
      login.observe(initial)
      if (leave) login.reset()
      account.latest = () => waiting
      return waiting
    }
    await login.confirm()
    assert.deepEqual(calls, leave ? ['begin', nonce, 'cancel own'] : ['begin', 'dialog', 'open ' + url])
  }
})
