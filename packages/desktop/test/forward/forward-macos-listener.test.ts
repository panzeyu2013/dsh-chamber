import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as connectTLS } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { reserveBrowserForwardListener } from '../../remote-forward-listener.ts'
import type { ForwardRecord, ForwardRequestResult } from '../../remote-forward-manager.ts'
import {
  fingerprint,
  makeBrowserFixture,
  readSshFixture,
  sourceIds,
  writeSshFixture,
} from '../support/browser-forward-fixture.ts'

const mac = { skip: process.platform === 'darwin' ? false : 'requires macOS listener support', timeout: 15_000 }

async function fixtureDirectory(t: TestContext): Promise<string> {
  const dir = await mkdtemp('/tmp/chamber-forward-test-')
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  await writeSshFixture(dir)
  return dir
}

async function bind(server: Server, host: string, port = 0): Promise<number> {
  server.listen({ host, port, ipv6Only: host === '::1' })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return address.port
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return
  await new Promise<void>(resolve => server.close(() => resolve()))
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000
  while (!(await check())) {
    assert.ok(Date.now() < deadline, 'Browser forward fixture condition timed out')
    await delay(15)
  }
}

function page(record: Pick<ForwardRecord, 'aliasHost' | 'localPort'>, address = record.aliasHost): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = get({
      host: address,
      port: record.localPort,
      path: '/demo',
      headers: { Host: record.aliasHost + ':' + record.localPort },
      agent: false,
      timeout: 2000,
    }, response => {
      response.setEncoding('utf8')
      let body = ''
      response.on('data', chunk => { body += chunk })
      response.on('end', () => resolve(body))
      response.on('error', reject)
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('local page did not reply')))
  })
}

test('macOS Browser keeps two sources at the same remote port in separate origins', mac, async t => {
  const dir = await fixtureDirectory(t)
  const service = makeBrowserFixture(dir)
  t.after(() => service.dispose())
  const temporary = createServer()
  const port = await bind(temporary, '127.0.0.1')
  await close(temporary)
  const [first, second] = await Promise.all(sourceIds.map(sourceId => service.request({
    sourceId, sourceFingerprint: fingerprint, port, consumer: 'fixture-tab', path: '/demo',
  })))
  assert.ok(first.ok && second.ok, JSON.stringify([first, second]))
  assert.equal(first.record.state, 'bound')
  assert.equal(second.record.state, 'bound')
  assert.equal(first.record.targetPort, second.record.targetPort)
  assert.notEqual(first.record.aliasHost, second.record.aliasHost)
  assert.notEqual(first.record.localPort, second.record.localPort)
  assert.equal(new URL(first.frameUrl ?? '').hostname, first.record.aliasHost)
  assert.equal(new URL(second.frameUrl ?? '').hostname, second.record.aliasHost)
  assert.equal(await page(first.record), 'first.fixture.invalid:' + port + '/demo')
  assert.equal(await page(second.record), 'second.fixture.invalid:' + port + '/demo')
  assert.equal(await page(first.record, '::1'), 'first.fixture.invalid:' + port + '/demo')
  await assert.rejects(page({ aliasHost: first.record.aliasHost, localPort: second.record.localPort }))
})

test('macOS Browser reserves both families and waits for its own SSH socket', mac, async t => {
  const dir = await fixtureDirectory(t)
  const gate = join(dir, 'hold-ssh')
  await writeFile(gate, '')
  const occupiedV6 = createServer(socket => socket.end('unrelated service'))
  t.after(() => close(occupiedV6))
  const targetPort = await bind(occupiedV6, '::1')
  const service = makeBrowserFixture(dir)
  t.after(() => service.dispose())
  const source = { sourceId: sourceIds[0], sourceFingerprint: fingerprint }
  const request = service.request({ ...source, port: targetPort, consumer: 'fixture-tab' })
  const records = async () => {
    const result = await service.list(source)
    assert.ok(result.ok)
    return result.records
  }
  await waitFor(async () => existsSync(join(dir, 'first.fixture.invalid.json')))
  const [pending] = await records()
  assert.equal(pending.state, 'starting')
  assert.equal(pending.boundAt, null)
  assert.notEqual(pending.localPort, targetPort)
  for (const host of ['127.0.0.1', '::1']) {
    const competitor = createServer()
    try {
      await assert.rejects(bind(competitor, host, pending.localPort), { code: 'EADDRINUSE' })
    } finally {
      await close(competitor)
    }
  }
  const releasedV4 = createServer()
  try {
    assert.equal(await bind(releasedV4, '127.0.0.1', targetPort), targetPort)
  } finally {
    await close(releasedV4)
  }
  await assert.rejects(page(pending))
  assert.equal((await records())[0].state, 'starting')
  await rm(gate)
  const result = await request
  assert.ok(result.ok && result.record.state === 'bound', JSON.stringify(result))
  assert.equal(result.record.localPort, pending.localPort)
  assert.equal(await page(result.record), 'first.fixture.invalid:' + targetPort + '/demo')
})

test('macOS Browser relays TLS ClientHello only for the reserved alias', mac, async t => {
  const dir = await fixtureDirectory(t)
  const path = join(dir, 'tls.sock')
  const host = 'dsh-chamber-2.localhost'
  const listener = await reserveBrowserForwardListener(host, 0)
  assert.ok(listener)
  t.after(() => listener.close())
  const hellos: Buffer[] = []
  const upstream = createServer(socket => {
    socket.once('data', chunk => {
      assert.ok(Buffer.isBuffer(chunk))
      hellos.push(chunk)
      socket.end()
    })
  })
  upstream.listen(path)
  await once(upstream, 'listening')
  t.after(() => close(upstream))
  listener.activate(path)
  const sendClientHello = async (servername: string) => {
    const socket = connectTLS({ host: '127.0.0.1', port: listener.port, servername })
    socket.on('error', () => {})
    await new Promise<void>(resolve => socket.once('close', () => resolve()))
  }
  await sendClientHello('dsh-chamber-3.localhost')
  assert.equal(hellos.length, 0)
  await sendClientHello(host)
  assert.equal(hellos.length, 1)
  assert.equal(hellos[0][0], 22)
  assert.ok(hellos[0].includes(host))
})

test('SIGKILL of the macOS sidecar releases the front listeners and the private SSH child', mac, async t => {
  const dir = await fixtureDirectory(t)
  await writeFile(join(dir, 'ignore-term'), '')
  const fixture = fileURLToPath(new URL('../support/browser-forward-fixture.ts', import.meta.url))
  const sidecar = fork(fixture, ['--run-browser-fixture', dir, '5173'], { execArgv: [], silent: true })
  const exited = once(sidecar, 'exit')
  t.after(async () => {
    sidecar.kill('SIGKILL')
    await exited
  })
  const [message] = await once(sidecar, 'message') as [ForwardRequestResult]
  assert.ok(message.ok && message.record.state === 'bound', JSON.stringify(message))
  const { record } = message
  const ssh = await readSshFixture(dir, 'first.fixture.invalid')
  assert.ok(existsSync(ssh.socketPath))
  assert.equal(await page(record), 'first.fixture.invalid:5173/demo')
  assert.equal(sidecar.kill('SIGKILL'), true)
  assert.deepEqual(await exited, [null, 'SIGKILL'])
  for (const host of ['127.0.0.1', '::1']) {
    const replacement = createServer()
    try {
      assert.equal(await bind(replacement, host, record.localPort), record.localPort)
    } finally {
      await close(replacement)
    }
  }
  await waitFor(() => {
    try {
      process.kill(ssh.pid, 0)
      return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      return !existsSync(dirname(ssh.socketPath))
    }
  })
})
