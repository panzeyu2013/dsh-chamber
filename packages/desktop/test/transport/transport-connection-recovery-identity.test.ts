/** Dsh identity verification, endpoint/registry probes, reconnect backoff, output redaction and ring/status. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { SpawnOptions } from 'node:child_process'
import { createTransportManager, jitteredBackoffMs, RING_BUFFER_LIMIT, RING_LOG_MESSAGE_MAX_CHARS } from '../../transport-manager.ts'
import { CHAMBER_HOST_PACKAGES } from '../../control-plane-module.ts'
import { CHILD_LINE_MAX_CHARS } from '../../bounded-lines.ts'
import { probeChamberHostLive, sshProvider, verifyDshEndpoint } from '../../ssh-provider.ts'
import type { TransportVerifyResult } from '../../transport-provider.ts'
import { identityAnswerBody, identityMethodFor, identityPathFor } from '../support/host-identity-generation.ts'
import { silentLogger, FakeChild, makeManager, tempDir, sleep, waitFor, readyThenDrop, type StatusWithNoUrlLeak } from '../support/transport-manager-harness.ts'
import { listen, readBody, jsonReply, noProbeManager, readyManager, readyWithMockTimers, managerOn, saveCompleted } from './transport-connection-recovery-support.ts'

test('an endpoint that accepts TCP but fails the identity verification is never ready', async t => {
  const { manager, spawnCalls, setProbe } = makeManager(t, { verifyProbe: async () => ({ ok: false, detail: 'the destination is not a dsh instance' }) })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error after verification failures')
  assert.equal(manager.readyUrl('s1'), null, 'a non-dsh endpoint never registers a transport')
  assert.equal(manager.status('s1')!.requiresUserAction, false)
  assert.equal(manager.status('s1')!.userActionKind, null, 'a transient verification failure carries no terminal class')
  assert.equal(manager.status('s1')!.retryAttempt, 3)
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('the destination is not a dsh instance')), 'the reason lands in the ring buffer')
  assert.ok(manager.status('s1')!.logSummary.includes('max retry attempts exceeded'), 'the projection carries the reason')
  await sleep(80)
  assert.equal(spawnCalls.length, 4, 'bounded: initial attempt + maxRetryAttempts reconnects')
})

test('a DETERMINISTIC verification failure (terminal) lands on error immediately, no reconnect', async t => {
  const { manager, spawnCalls, setProbe } = makeManager(t, {
    verifyProbe: async () => ({ ok: false, detail: 'the destination answered HTTP 404 to the dsh identity probe — it does not appear to be a dsh instance', terminal: true }),
  })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error on the FIRST terminal verification failure')
  assert.equal(manager.readyUrl('s1'), null, 'a deterministic non-dsh endpoint never registers a transport')
  assert.equal(manager.status('s1')!.requiresUserAction, true, 'the user must fix the destination (config/port/version)')
  assert.equal(manager.status('s1')!.userActionKind, 'endpoint', 'a deterministic verification failure is INSTANCE-level — the UI must not suggest fixing SSH credentials')
  assert.equal(manager.status('s1')!.retryAttempt, 0, 'no reconnect cycle started')
  await sleep(80)
  assert.equal(spawnCalls.length, 1, 'exactly one attempt: terminal verification failures are never retried')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('HTTP 404') && entry.message.includes('dsh identity probe')),
    'the concrete non-dsh reason lands in the ring buffer')
  assert.ok(manager.status('s1')!.logSummary.includes('HTTP 404'), 'the projection carries the deterministic reason')
})

test('the terminal verify class is refined by the provider failureKind: dsh 401 → instance-auth, protocol → endpoint, gateway 401 → endpoint', async t => {
  // A remote dsh behind its browser-auth gate answers HTTP 401 (failureKind 'auth', terminal):
  // the tunnel is fine, so the repair surface is a Gateway deployment. That is a DIFFERENT class
  // from the version/non-dsh endpoint answer (failureKind 'protocol'), whose repair is checking
  // the port / upgrading the remote dsh.
  const auth401: TransportVerifyResult = {
    ok: false, terminal: true, failureKind: 'auth',
    detail: 'the destination answered HTTP 401 — a 0.1.2 browser-auth-gated dsh (its launch token is unrecoverable over SSH) or a non-dsh server',
  }
  const dsh = makeManager(t, { verifyProbe: async () => auth401 })
  dsh.setProbe(true)
  dsh.manager.connect('s1')
  await waitFor(() => dsh.manager.status('s1')!.phase === 'error', 3000, 'terminal 401 error')
  assert.equal(dsh.manager.status('s1')!.requiresUserAction, true)
  assert.equal(dsh.manager.status('s1')!.userActionKind, 'instance-auth', 'the 401 is the browser-auth instance class, not the version hint')
  assert.equal(dsh.manager.status('s1')!.retryAttempt, 0, 'a deterministic 401 starts no reconnect cycle')
  await sleep(80)
  assert.equal(dsh.spawnCalls.length, 1, 'an unrecoverable 401 is never retried')

  // A deterministic PROTOCOL answer (old/incompatible or non-dsh) keeps the plain endpoint class.
  const protocol = makeManager(t, {
    verifyProbe: async () => ({
      ok: false, terminal: true, failureKind: 'protocol',
      detail: 'the destination answered HTTP 404 to the dsh identity probe — it does not appear to be a dsh instance',
    }),
  })
  protocol.setProbe(true)
  protocol.manager.connect('s1')
  await waitFor(() => protocol.manager.status('s1')!.phase === 'error', 3000, 'protocol error')
  assert.equal(protocol.manager.status('s1')!.userActionKind, 'endpoint', 'version/non-dsh stays endpoint (check the port / upgrade)')

  // A gateway target's 401 is a GATEWAY credential problem: the projected class stays 'endpoint'
  // so the card's spec.kind branch keeps selecting the gateway auth hint (never the attach copy).
  const gateway = makeManager(t, {
    includeDefault: false,
    instances: [{ id: 'g1', label: 'gw', kind: 'gateway', transport: 'ssh', host: 'gw.example.com', remotePort: 443 }],
    verifyProbe: async () => ({ ok: false, terminal: true, failureKind: 'auth', detail: 'the gateway requires authentication (401) — configure the shared token or password' }),
  })
  gateway.setProbe(true)
  gateway.manager.connect('g1')
  await waitFor(() => gateway.manager.status('g1')!.phase === 'error', 3000, 'gateway terminal 401')
  assert.equal(gateway.manager.status('g1')!.userActionKind, 'endpoint', 'a gateway 401 keeps the gateway credential path, not instance-auth')
  assert.equal(gateway.spawnCalls.length, 1)
})

test('a throwing identity verification is contained: warn, never ready, bounded retry', async t => {
  const { manager, setProbe } = makeManager(t, { verifyProbe: async () => { throw new Error('verify boom') } })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error after contained verification throws')
  assert.equal(manager.readyUrl('s1'), null)
})

test('a real dsh identity handshake through the tunnel destination is required for ready', async t => {
  const dir = tempDir(t)
  // A server that answers the current identity arm like a real dsh host: the
  // client-request envelope is echoed as a valid server-response with the
  // fixed-size BOOLEAN identity value.
  let sessionListCalls = 0
  const port = await listen(t, (req, res) => {
    if (req.method === 'POST' && req.url === '/api/session/list') {
      sessionListCalls += 1
    }
    if (req.method === 'POST' && req.url === identityPathFor('current')) {
      readBody(req, body => {
        let envelope: { type?: unknown; rpcId?: unknown; method?: unknown } | null = null
        try { envelope = JSON.parse(body) } catch { envelope = null }
        if (envelope?.type === 'client-request' && envelope.method === identityMethodFor('current') && typeof envelope.rpcId === 'string') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(identityAnswerBody('current', envelope.rpcId))
        } else {
          res.writeHead(400)
          res.end()
        }
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  // The tunnel's allocated local port IS the dsh server above, so the
  // runtime's identity probe (real sshProvider.verifyUp) reaches it.
  const manager = managerOn(dir, port)
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'ready after the dsh identity handshake')
  assert.equal(manager.readyUrl('s1'), `http://127.0.0.1:${port}`)
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('transport ready')), 'the handshake-gated ready is logged')
  assert.equal(sessionListCalls, 0, 'the attach probe never re-reads the session list')
  manager.dispose()
})

test('a pre-0.1.2 host answering only session/list is terminal check-or-upgrade and never ready', async t => {
  // The legacy probe is signature evidence only: the destination IS a dsh, but its identity
  // handshake is obsolete, so the transport must stay red with the upgrade hint — never
  // present a ready URL.
  const dir = tempDir(t)
  const port = await listen(t, (req, res) => {
    if (req.method === 'POST' && req.url === '/api/session/list') {
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { items: [] } } })
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const manager = managerOn(dir, port)
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'terminal pre-0.1.2 old-host verdict')
  assert.equal(manager.readyUrl('s1'), null, 'a session/list-only tree never becomes ready')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('check or upgrade')),
    'the terminal check-or-upgrade reason lands in the ring buffer')
  manager.dispose()
})

test('a previous-generation host is terminal with hostArm previous and the ready re-check clears it', async t => {
  // An alpha.3 host answers ONLY the previous fixed-size identity arm. It is a real dsh but a
  // cross-generation peer: the connection stays red with the endpoint class, the proven arm rides
  // the status projection (M07's seed defense reads sm.status(id).hostArm), and the terminal
  // re-check cadence auto-recovers once the remote is upgraded — the ready edge drops the arm.
  const dir = tempDir(t)
  let generation: 'previous' | 'current' = 'previous'
  const port = await listen(t, (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404)
      res.end()
      return
    }
    const arm = generation === 'previous' ? 'previous' : 'current'
    if (req.url === identityPathFor(arm)) {
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(identityAnswerBody(arm, String(envelope.rpcId)))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const manager = managerOn(dir, port, { terminalRetryBaseMs: 150, terminalRetryMaxMs: 300 })
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'previous-generation terminal error')
  const failed = manager.status('s1')!
  assert.equal(failed.requiresUserAction, true, 'the user must upgrade the remote first')
  assert.equal(failed.userActionKind, 'endpoint', 'the wire mismatch is the instance-level endpoint class')
  assert.equal(failed.hostArm, 'previous', 'the proven generation arm rides the status projection')
  assert.match(failed.logSummary, /previous-generation host identity/)
  assert.match(failed.logSummary, /auto re-check \d+ in \d+ms/, 'the rolling-upgrade re-check cadence is armed')
  assert.equal(manager.readyUrl('s1'), null, 'a previous-generation host never presents as connected')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('previous-generation host identity')),
    'the mismatch reason lands in the ring buffer')
  // The remote is upgraded while the terminal re-check window runs: the next re-check proves the
  // current generation and the ready edge must drop the stale mismatch fact.
  generation = 'current'
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'terminal re-check recovers after the remote upgrade')
  const ready = manager.status('s1')!
  assert.equal(ready.requiresUserAction, false)
  assert.equal(ready.userActionKind, null)
  assert.equal('hostArm' in ready, false, 'ready means the current generation — the mismatch fact is cleared')
  manager.dispose()
})

test('a stale previous-generation arm never survives another class, a plain endpoint verdict, or a disconnect', async t => {
  // hostArm is evidence for ONE terminal class: every non-generation failure (auth, plain
  // endpoint) and every idle edge must clear it, or the card keeps claiming an upgrade when the
  // real repair surface is different.
  let outcome: TransportVerifyResult = {
    ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol',
    detail: 'previous-generation host identity', hostArm: 'previous',
  }
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 60, terminalRetryMaxMs: 120, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => outcome,
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'previous terminal error')
  assert.equal(harness.manager.status('s1')!.hostArm, 'previous')

  // 1) The re-check proves the remote dsh browser-auth gate (401): instance-auth wins and must
  // clear the stale arm — browserAuthAttachHint owns that repair surface.
  outcome = { ok: false, terminal: true, failureKind: 'auth', detail: 'the destination answered HTTP 401 — a browser-auth-gated dsh' }
  await waitFor(() => harness.manager.status('s1')!.userActionKind === 'instance-auth', 3000, 'auth class wins the re-check')
  assert.equal(harness.manager.status('s1')!.hostArm, undefined, 'a non-generation terminal failure clears the arm')
  await sleep(150)
  assert.equal(harness.spawnCalls.length, 2, 'the non-retryable auth verdict ends the terminal cadence')

  // 2) A fresh previous verdict followed by a plain endpoint verdict clears it again.
  outcome = { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'previous-generation host identity', hostArm: 'previous' }
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error' && harness.manager.status('s1')!.hostArm === 'previous', 3000, 'second previous verdict')
  outcome = { ok: false, terminal: true, failureKind: 'protocol', detail: 'the destination answered HTTP 404 to the dsh identity probe — it does not appear to be a dsh instance' }
  await waitFor(
    () => harness.manager.status('s1')!.userActionKind === 'endpoint' && harness.manager.status('s1')!.hostArm === undefined,
    3000,
    'plain endpoint verdict replaces the generation arm',
  )

  // 3) A disconnect back to idle drops it too.
  outcome = { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'previous-generation host identity', hostArm: 'previous' }
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.hostArm === 'previous', 3000, 'third previous verdict')
  harness.manager.disconnect('s1')
  assert.equal(harness.manager.status('s1')!.phase, 'idle')
  assert.equal(harness.manager.status('s1')!.hostArm, undefined, 'idle carries no stale generation fact')
})

test('a session-list-heavy dsh destination attaches via the fixed-size identity probe', async t => {
  // The endpoint's session/list answer grows with session data (here a 1 MiB+
  // list that would overflow the legacy probe cap). The identity probe never
  // reads it, so attach stays healthy.
  const dir = tempDir(t)
  let sessionListCalls = 0
  const padding = 'x'.repeat(1024 * 1024 + 64)
  const port = await listen(t, (req, res) => {
    if (req.method === 'POST' && req.url === '/api/session/list') {
      sessionListCalls += 1
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { items: [{ sessionId: 's1', padding }] } } })
      })
      return
    }
    if (req.method === 'POST' && req.url === identityPathFor('current')) {
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: true } })
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const manager = managerOn(dir, port)
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'ready via the fixed-size identity probe')
  assert.equal(manager.readyUrl('s1'), `http://127.0.0.1:${port}`)
  assert.equal(sessionListCalls, 0, 'the session-data-bearing probe is never invoked')
  manager.dispose()
})

test('a tunnel destination that is not a dsh instance never becomes ready', async t => {
  const dir = tempDir(t)
  const port = await listen(t, (_req, res) => { res.writeHead(404); res.end() })
  const manager = managerOn(dir, port)
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error after verification failures')
  assert.equal(manager.readyUrl('s1'), null, 'a non-dsh service never presents as connected')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('HTTP 404') && entry.message.includes('dsh identity probe')),
    'the concrete non-dsh reason lands in the ring buffer')
  manager.dispose()
})

test('verifyDshEndpoint rejects a wrong-shaped 200 answer and times out on a silent endpoint', async t => {
  const wrongPort = await listen(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ hello: 'world' }))
  })
  const mismatched = await verifyDshEndpoint({ host: '127.0.0.1', port: wrongPort })
  assert.equal(mismatched.ok, false, 'a non-dsh 200 body is rejected')
  if (!mismatched.ok) {
    assert.match(mismatched.detail ?? '', /does not appear to be a dsh/)
    assert.equal(mismatched.terminal, true, 'a destination that ANSWERED is deterministic')
    assert.equal('terminalRetryable' in mismatched, false, 'a non-dsh answer never opts into the terminal re-probe')
  }
  const silentPort = await listen(t, () => { /* never answer */ })
  const timedOut = await verifyDshEndpoint({ host: '127.0.0.1', port: silentPort }, 50)
  assert.equal(timedOut.ok, false, 'a silent (non-HTTP-like) endpoint times out instead of hanging')
  if (!timedOut.ok) {
    assert.match(timedOut.detail ?? '', /did not answer/)
    assert.equal(timedOut.terminal, undefined, 'a silent endpoint is TRANSIENT: the bounded reconnect path applies')
  }
  const bloatPort = await listen(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ padding: 'x'.repeat(64 * 1024) }))
  })
  // No explicit cap argument: the DEFAULT identity-arm cap (64 KiB,
  // HOST_PROBE_MAX_RESPONSE_BYTES) is what this leg pins end-to-end. The
  // body is ~64 KiB + JSON framing — just over the default cap.
  const oversized = await verifyDshEndpoint({ host: '127.0.0.1', port: bloatPort }, 5000)
  assert.equal(oversized.ok, false, 'an oversized answer is rejected instead of buffered unbounded')
  if (!oversized.ok) {
    assert.match(oversized.detail ?? '', /oversized/)
    assert.equal(oversized.terminal, true, 'an oversized answer is deterministic non-dsh evidence')
  }
})

test('verifyDshEndpoint: a value:false identity answer is still a healthy dsh handshake', async t => {
  // The identity method reports the platform answer (can this deployment hand
  // a Session workspace path to a native desktop?). Headless remote dsh
  // deployments legitimately answer false — only method presence / protocol /
  // controller assembly are under test, so false is ready too.
  const port = await listen(t, (req, res) => {
    readBody(req, body => {
      const envelope = JSON.parse(body) as { rpcId?: unknown; method?: unknown }
      jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: false } })
    })
  })
  const result = await verifyDshEndpoint({ host: '127.0.0.1', port })
  assert.deepEqual(result, { ok: true }, 'value false is equally healthy')
})

test('verifyDshEndpoint: an ok:true envelope with a non-boolean value is terminal non-dsh', async t => {
  // A host answering the identity method with ok:true but a non-boolean value
  // contradicts the identity contract — deterministic non-dsh evidence, same
  // terminal surface as any wrong-shaped 200 answer.
  const port = await listen(t, (req, res) => {
    readBody(req, body => {
      const envelope = JSON.parse(body) as { rpcId?: unknown }
      // A matching envelope echo with ok:true and a NON-boolean value: the
      // method contract is violated → deterministic non-dsh evidence.
      jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { items: [] } } })
    })
  })
  const result = await verifyDshEndpoint({ host: '127.0.0.1', port })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.detail ?? '', /does not appear to be a dsh/)
    assert.equal(result.terminal, true)
  }
})

test('verifyDshEndpoint flags a dsh destination that answered inconsistently (positive signature)', async t => {
  // The primary pass answers 403 on the current identity arm (not a 401/auth or 5xx/busy
  // class), so verifyUp re-asks through probeDshSignature. That signature pass walks the
  // whole chain and the legacy session/list arm answers the canonical payload shape (a
  // plain record carrying an items array): positive dsh evidence, so the detail tells the
  // user the destination IS dsh ("check or upgrade") instead of claiming "not dsh".
  const paths: Array<string | undefined> = []
  const inconsistentDshPort = await listen(t, (req, res) => {
    paths.push(req.url)
    if (paths.length === 1) {
      // Primary pass: an answer that is neither the auth gate nor a busy/server class.
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    if (req.method === 'POST' && req.url === identityPathFor('legacy')) {
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(identityAnswerBody('legacy', String(envelope.rpcId)))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const stale = await verifyDshEndpoint({ host: '127.0.0.1', port: inconsistentDshPort })
  assert.deepEqual(paths, [
    identityPathFor('current'), identityPathFor('current'), identityPathFor('previous'), identityPathFor('legacy'),
  ], 'a 403 requires a separate full diagnostic pass')
  assert.equal(stale.ok, false)
  if (!stale.ok) {
    assert.match(stale.detail ?? '', /is a dsh instance/, 'a positive dsh signature wins over the generic not-dsh message')
    assert.equal(stale.terminal, true, 'a destination that ANSWERED the signature probe is deterministic')
    assert.equal(stale.terminalRetryable, true, 'the identity/version-mismatch arm is the one provider-declared retryable terminal')
  }
})

test('verifyDshEndpoint keeps the generic message when no dsh signature exists', async t => {
  // 404 on every arm (both fixed-size identity methods AND the legacy session/list
  // probe): indistinguishable from a plain web server — honesty over guessing, the
  // dsh claim must not be made without positive evidence.
  const plainPort = await listen(t, (_req, res) => { res.writeHead(404); res.end() })
  const result = await verifyDshEndpoint({ host: '127.0.0.1', port: plainPort })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.detail ?? '', /does not appear to be a dsh/)
    assert.ok(!(result.detail ?? '').includes('is a dsh instance'), 'no positive dsh evidence → no dsh claim')
    assert.equal(result.terminal, true, 'an HTTP answer that is not a dsh handshake is deterministic')
    assert.equal('terminalRetryable' in result, false, 'no dsh evidence never opts into the terminal re-probe')
  }
})

test('probeChamberHostLive classifies every registry host package the same way: live / not-live / unknown', async t => {
  // Parameterized over the control-plane registry (CHAMBER_HOST_PACKAGES), so a
  // package added to the registry is covered automatically — the probe is
  // generic (method + args from the descriptor) and must not grow a per-package
  // branch. Classification:
  // 200 + ok:true = the running instance resolved the method; 404 = the gateway
  // does not claim the namespace (injected, restart pending); no answer /
  // unclassifiable body = unknown, never a guessed claim.
  const livePort = await listen(t, (req, res) => {
    readBody(req, body => {
      const envelope = JSON.parse(body) as { rpcId?: unknown }
      jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { ok: true, value: {} } } })
    })
  })
  const missingPort = await listen(t, (_req, res) => { res.writeHead(404); res.end() })
  const silentPort = await listen(t, () => { /* never answer */ })
  // A well-formed envelope with result.ok:false = the gateway answered but the
  // method is not resolvable: deterministic not-live (the running instance
  // booted before the injection). The classification lives in the ONE generic
  // path.
  const unresolvedPort = await listen(t, (req, res) => {
    readBody(req, body => {
      const envelope = JSON.parse(body) as { rpcId?: unknown }
      jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: { code: 'method_not_found' } } })
    })
  })
  // Non-404 non-200 is unclassifiable — never a guessed claim.
  const failingPort = await listen(t, (_req, res) => { res.writeHead(500); res.end() })

  assert.ok(CHAMBER_HOST_PACKAGES.length > 0, 'the registry must carry at least one host package')
  for (const descriptor of CHAMBER_HOST_PACKAGES) {
    const { method, args } = descriptor.probe
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: livePort }, method, args), 'live',
      `${descriptor.insert.id}: a resolved method is live`)
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: unresolvedPort }, method, args), 'not-live',
      `${descriptor.insert.id}: an unresolved-method envelope = injected, restart pending`)
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: missingPort }, method, args), 'not-live',
      `${descriptor.insert.id}: 404 = the boot row is not loaded yet`)
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: failingPort }, method, args), 'unknown',
      `${descriptor.insert.id}: a non-404 non-200 answer is unclassifiable`)
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: silentPort }, method, args, 50), 'unknown',
      `${descriptor.insert.id}: silence times out instead of claiming a state`)
  }
})

test('jitteredBackoffMs keeps the half-open jitter bounds [0.5x, 1x)', () => {
  assert.equal(jitteredBackoffMs(100, () => 0), 50)
  assert.equal(jitteredBackoffMs(100, () => 1), 100)
  assert.equal(jitteredBackoffMs(100, () => 0.5), 75)
  for (let index = 0; index < 50; index += 1) {
    const value = jitteredBackoffMs(10_000, () => Math.random())
    assert.ok(value >= 5_000 && value <= 10_000, `jittered backoff ${value} inside [5000, 10000]`)
  }
})

test('reconnect backoff is the jittered delay (deterministic RNG), logged and applied', async t => {
  const maxRetryAttempts = 3
  const { manager, children, spawnCalls } = await noProbeManager(t, { options: { maxRetryAttempts }, random: () => 0.5 })
  for (let attempt = 0; attempt < maxRetryAttempts; attempt += 1) {
    children[attempt].simulateExit(1)
    await waitFor(() => spawnCalls.length === attempt + 2, 3000, `retry spawn ${attempt + 2}`)
  }
  const expectedDelays = [7, 15, 30] // floor(10*2^n * 0.75), capped at 40
  for (let attempt = 1; attempt <= maxRetryAttempts; attempt += 1) {
    const line = `reconnect in ${expectedDelays[attempt - 1]}ms (attempt ${attempt}/${maxRetryAttempts})`
    assert.ok(manager.logs('s1').some(entry => entry.message.includes(line)), `log carries ${line}`)
  }
  children[maxRetryAttempts].simulateExit(1)
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error after the last retry')
})

test('reconnect backoff lower bound (random → 0) is applied and logged', async t => {
  const maxRetryAttempts = 3
  const { manager, children, spawnCalls } = await noProbeManager(t, { options: { maxRetryAttempts }, random: () => 0 })
  for (let attempt = 0; attempt < maxRetryAttempts; attempt += 1) {
    children[attempt].simulateExit(1)
    await waitFor(() => spawnCalls.length === attempt + 2, 3000, `retry spawn ${attempt + 2}`)
  }
  // floor(min(10*2^n, 40) * 0.5) = 5 / 10 / 20 — the half-open lower edge.
  for (const expected of [5, 10, 20]) {
    assert.ok(manager.logs('s1').some(entry => entry.message.includes(`reconnect in ${expected}ms`)), `log carries reconnect in ${expected}ms`)
  }
})

test('the jittered delay is applied to the reconnect timer, not only logged', async t => {
  const { children, spawnCalls, spawnTimes, setProbe, advance } = await readyWithMockTimers(t, {
    options: { retryBaseMs: 1000, retryMaxMs: 4000 }, random: () => 0.5,
  })
  setProbe(false)
  const exitAt = Date.now()
  children[0].simulateExit(0)
  await advance(749)
  assert.equal(spawnCalls.length, 1, 'the reconnect waits the full jittered window')
  await advance(1)
  assert.equal(spawnCalls.length, 2, 'the reconnect fires at the jittered deadline')
  assert.equal(spawnTimes[1] - exitAt, 750)
})

test("a replaced tunnel's late stderr can never poison the fresh attempt", async t => {
  const harness = makeManager(t)
  const { manager, children, setProbe } = harness
  await readyThenDrop(harness)
  children[0].stderrWrite('Permission denied (publickey).\n')
  await sleep(80)
  assert.notEqual(manager.status('s1')!.phase, 'error', 'stale stderr never failTerminals the fresh attempt')
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'fresh tunnel ready')
})

test('an auth failure landing while the final probe is in flight stays terminal', async t => {
  const dir = tempDir(t)
  const spawnCalls: Array<{ command: string; args: readonly string[]; options: SpawnOptions; child: FakeChild }> = []
  // Stub initializer: the probe's resolve is always installed by portProbe
  // before connect() runs; a non-union declared type keeps the later
  // resolveProbe(false) call always callable.
  let resolveProbe: ((ok: boolean) => void) = () => { throw new Error('probe not installed') }
  const manager = createTransportManager({
    provider: sshProvider,
    spawnFn: (command, args, options) => {
      const child = new FakeChild()
      spawnCalls.push({ command, args, options, child })
      return child
    },
    instancesFile: join(dir, 'ssh-instances.json'),
    logger: silentLogger,
    allocatePort: async () => 43123,
    // A probe that stays in flight past the ready deadline: the confirming auth
    // lines land while the loop awaits, and the deadline branch must re-check
    // authFailed instead of falling through to a reconnect.
    portProbe: () => new Promise<boolean>(resolve => { resolveProbe = resolve }),
    options: { readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 10, retryMaxMs: 40, maxRetryAttempts: 3 },
  })
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => spawnCalls.length === 1)
  spawnCalls[0].child.stderrWrite('Permission denied (publickey).\n')
  spawnCalls[0].child.stderrWrite('Permission denied (publickey).\n')
  await sleep(150)
  resolveProbe(false)
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  assert.equal(manager.status('s1')!.requiresUserAction, true)
  assert.equal(spawnCalls.length, 1, 'no reconnect after a terminal auth failure')
})

test('stderr redaction reassembles lines split across chunks (no bypass)', async t => {
  const { manager, children } = await noProbeManager(t)
  children[0].stderrWrite('debug1: identity file /Users/x/.s')
  children[0].stderrWrite('sh/id_ed25519 type 3\n')
  await sleep(30)
  const lines = manager.logs('s1')
  assert.ok(lines.some(entry => entry.message === '[ssh material redacted]'), 'straddling key path is redacted as one complete line')
  assert.ok(lines.every(entry => !entry.message.includes('/.ssh') || entry.message === '[ssh material redacted]'), 'no raw key-path fragment in logs')
})

test('stdout redaction also reassembles lines split across chunks', async t => {
  const { manager, children } = await noProbeManager(t)
  children[0].stdout.emit('data', Buffer.from('debug1: identity file /Users/x/.s'))
  children[0].stdout.emit('data', Buffer.from('sh/id_ed25519 type 3\n'))
  await sleep(30)
  const lines = manager.logs('s1')
  assert.ok(lines.some(entry => entry.message === '[ssh material redacted]'))
  assert.ok(lines.every(entry => !entry.message.includes('/.ssh') || entry.message === '[ssh material redacted]'))
})

test('unterminated transport output is bounded, dropped, and resumes at the next line', async t => {
  const { manager, children } = await noProbeManager(t)
  children[0].stderrWrite('x'.repeat(CHILD_LINE_MAX_CHARS + 1))
  children[0].stderrWrite('\nordinary line\n')
  await sleep(30)
  const lines = manager.logs('s1')
  assert.ok(lines.some(entry => entry.message.includes('output line dropped')))
  assert.ok(lines.some(entry => entry.message === 'ordinary line'))
  assert.ok(lines.every(entry => !entry.message.includes('xxxxx')))
})

test('disconnect stops the process (SIGTERM) and lands on idle', async t => {
  const { manager, children } = await readyManager(t)
  manager.disconnect('s1')
  assert.equal(manager.status('s1')!.phase, 'idle')
  assert.ok(children[0].killCalls.includes('SIGTERM'))
  children[0].simulateExit(143)
  assert.equal(manager.status('s1')!.phase, 'idle')
  assert.equal(manager.readyUrl('s1'), null)
})

test('ring buffer truncates to the configured limit', async t => {
  const { manager, children } = await noProbeManager(t, { options: { ringBufferLimit: 5 } })
  for (let index = 0; index < 10; index += 1) {
    children[0].stderrWrite(`line ${index}\n`)
  }
  const lines = manager.logs('s1')
  assert.equal(lines.length, 5)
  assert.equal(lines[0].message, 'line 5')
  assert.equal(lines[lines.length - 1].message, 'line 9')
  manager.clearLogs('s1')
  assert.equal(manager.logs('s1').length, 0)
})

test('status/logs for unknown instances are null/empty; default ring limit is 200', t => {
  const { manager } = makeManager(t)
  assert.equal(manager.status('nope'), null)
  assert.deepEqual(manager.logs('nope'), [])
  assert.equal(RING_BUFFER_LIMIT, 200)
})

test('appendLog: external callers (plugin-sync seed outcomes) land in the ring buffer', async t => {
  const { manager } = await readyManager(t)
  assert.equal(manager.appendLog('s1', 'info', 'chamber host-graph 注入完成'), true)
  assert.equal(manager.appendLog('s1', 'error', 'chamber host-graph 注入失败：boom'), true)
  assert.equal(manager.appendLog('nope', 'info', 'unknown id'), false)
  const lines = manager.logs('s1')
  assert.ok(lines.some(entry => entry.level === 'info' && entry.message.includes('注入完成')))
  assert.ok(lines.some(entry => entry.level === 'error' && entry.message.includes('注入失败：boom')))
})

test('ring entries retain a useful prefix but cap classified messages independently of parser lines', async t => {
  const { manager } = await readyManager(t)
  const oversized = `diagnostic:${'x'.repeat(RING_LOG_MESSAGE_MAX_CHARS * 2)}`
  assert.equal(manager.appendLog('s1', 'info', oversized), true)
  const retained = manager.logs('s1').at(-1)?.message ?? ''
  assert.equal(retained.length, RING_LOG_MESSAGE_MAX_CHARS)
  assert.ok(retained.startsWith('diagnostic:'))
  assert.ok(retained.endsWith('[truncated]'))
})

test('onStatusChanged pushes non-secret projections and unsubscribe works', async t => {
  const { manager, setProbe } = makeManager(t)
  const seen: Array<{ id: string } & StatusWithNoUrlLeak> = []
  const unsubscribe = manager.onStatusChanged((id, status) => seen.push({ id, ...status }))
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'ready')
  assert.ok(seen.some(entry => entry.id === 's1' && entry.phase === 'ready'))
  for (const entry of seen) {
    assert.equal(entry.localUrl, undefined)
    assert.equal(typeof entry.logSummary, 'string')
  }
  unsubscribe()
  const before = seen.length
  manager.disconnect('s1')
  assert.equal(seen.length, before)
})
