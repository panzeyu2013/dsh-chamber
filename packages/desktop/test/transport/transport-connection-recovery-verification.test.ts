/** Design 27 verify budgets, confirmation windows, probe deadlines and terminal re-check/retry helpers. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { AUTH_READY_TIMEOUT_MS, connectVerifyBudgetMs, createTransportManager, jitteredBackoffMs, READY_TIMEOUT_MS, slowRetryDelayMs, terminalRetryDelayMs, VERIFY_BUDGET_CUSHION_MS } from '../../transport-manager.ts'
import { VERIFY_UP_TIMEOUT_MS } from '../../ssh-provider.ts'
import type { TransportInstanceSpec, TransportProvider, TransportVerifyResult } from '../../transport-provider.ts'
import { GATEWAY_RUNTIME_IDENTITY, GATEWAY_VERIFY_BUDGET_MS, gatewayProvider } from '../../gateway-provider.ts'
import { silentLogger, makeManager, tempDir, sleep, waitFor } from '../support/transport-manager-harness.ts'
import { jsonReply, noProbeManager, readyManager, readyWithMockTimers, exhaustBurst, endpointProvider, readyOn } from './transport-connection-recovery-support.ts'

test('a composite verify budget keeps a slow-but-reachable probe out of the network streak', async (t) => {
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      // The single-exchange fallback is deliberately far below the probe duration:
      // only the provider's declared composite budget can save this probe.
      linkPolicy: { probeTimeoutMs: 10, suspectProbeIntervalMs: 10, failuresBeforeDown: 2 },
    },
    probeBudgetMs: 400,
    verifyProbe: async () => {
      await sleep(60)
      return { ok: true }
    },
  })
  manager.reverify('s1')
  await sleep(200)
  assert.equal(manager.status('s1')!.link?.state, 'healthy', 'a reachable probe inside its declared budget is not a failure')
  assert.equal(manager.status('s1')!.phase, 'ready')
})

test('a second down restarts the whole confirmation window instead of inheriting the first', async (t) => {
  let mode: 'network' | 'server' | 'ok' = 'ok'
  const { manager, spawnCalls, advance } = await readyWithMockTimers(t, {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkPolicy: {
        suspectProbeIntervalMs: 10,
        reachableProbeIntervalMs: 10,
        failuresBeforeDown: 2,
        downGraceMs: 600,
      },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => (mode === 'ok'
      ? { ok: true }
      : mode === 'network'
        ? { ok: false, failureKind: 'network', detail: 'blackhole' }
        : { ok: false, failureKind: 'server', detail: 'gateway answered HTTP 503' }),
  })
  const spawnedAtReady = spawnCalls.length
  mode = 'network'
  manager.reverify('s1')
  await advance(0)
  await advance(10)
  assert.equal(manager.status('s1')!.link?.state, 'down')
  await advance(400)
  // A reachable answer moves the link back to suspect; the first window must die.
  mode = 'server'
  manager.reverify('s1')
  await advance(0)
  assert.equal(manager.status('s1')!.link?.state, 'suspect')
  mode = 'network'
  manager.reverify('s1')
  await advance(0)
  await advance(10)
  assert.equal(manager.status('s1')!.link?.state, 'down')
  await advance(599)
  assert.equal(manager.status('s1')!.phase, 'ready', 'the replacement window lasts a full 600ms')
  assert.equal(spawnCalls.length, spawnedAtReady)
  await advance(1)
  assert.equal(manager.status('s1')!.phase, 'degraded', 'the grace expiry hands the tunnel to the reconnect')
  await advance(40)
  assert.equal(spawnCalls.length, spawnedAtReady + 1)
})

test('probe failures during our own bulk upload never count toward down', async (t) => {
  let busy = false
  let failing = false
  const { manager, spawnCalls } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkBusy: () => busy,
      linkPolicy: { suspectProbeIntervalMs: 10, failuresBeforeDown: 2, downGraceMs: 100 },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => (failing
      ? { ok: false, failureKind: 'network', detail: 'blackhole' }
      : { ok: true }),
  })
  const spawnedAtReady = spawnCalls.length
  busy = true
  failing = true
  manager.reverify('s1')
  await sleep(300)
  assert.equal(manager.status('s1')!.link?.state, 'healthy', 'congestion behind our own upload is not link death')
  assert.equal(manager.status('s1')!.phase, 'ready')
  assert.equal(spawnCalls.length, spawnedAtReady, 'no reconnect while the upload owns the tunnel')
  busy = false
  await waitFor(() => manager.status('s1')!.link?.state !== 'healthy', 3_000, 'once idle, failures count again')
})

test('linkEpoch: a ready edge and a down recovery bump it, a suspect flap never does', async (t) => {
  let mode: 'ok' | 'suspect' | 'network' = 'ok'
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkPolicy: {
        suspectProbeIntervalMs: 10,
        reachableProbeIntervalMs: 10,
        failuresBeforeDown: 2,
        downGraceMs: 5_000,
      },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => (mode === 'ok'
      ? { ok: true }
      : mode === 'suspect'
        ? { ok: false, failureKind: 'server', detail: 'gateway answered HTTP 503' }
        : { ok: false, failureKind: 'network', detail: 'blackhole' }),
  })
  const atReady = manager.status('s1')!.link!.linkEpoch
  assert.ok(atReady >= 1, 'entering ready is a generation')

  mode = 'suspect'
  manager.reverify('s1')
  await waitFor(() => manager.status('s1')!.link?.state === 'suspect', 3_000, 'suspect')
  assert.equal(manager.status('s1')!.phase, 'ready')
  mode = 'ok'
  await waitFor(() => manager.status('s1')!.link?.state === 'healthy', 3_000, 'healthy again')
  assert.equal(manager.status('s1')!.link!.linkEpoch, atReady, 'a suspect flap must not reset the page channel')

  mode = 'network'
  manager.reverify('s1')
  await waitFor(() => manager.status('s1')!.link?.state === 'down', 3_000, 'down')
  mode = 'ok'
  await waitFor(() => manager.status('s1')!.link?.state === 'healthy', 3_000, 'recovered inside the grace')
  assert.equal(manager.status('s1')!.link!.linkEpoch, atReady + 1, 'a down recovery is a new usable generation')
})

test('a lost local -L bind is re-allocated without burning a retry attempt', async (t) => {
  const ports = [41_001, 41_002, 41_003, 41_004]
  let allocated = 0
  const { manager, spawnCalls } = await noProbeManager(t, {
    allocatePort: async () => ports[Math.min(allocated++, ports.length - 1)]!,
  })
  // ExitOnForwardFailure makes ssh report the local bind race on stderr and exit.
  spawnCalls[0]!.child.stderrWrite('bind [127.0.0.1]:41001: Address already in use')
  spawnCalls[0]!.child.simulateExit(1)
  await waitFor(() => spawnCalls.length === 2, 3_000, 'the manager re-allocates instead of retrying')
  assert.match(String(spawnCalls[1]!.args.join(' ')), /-L 41002:/, 'the second attempt uses the fresh port')
  assert.equal(manager.status('s1')!.retryAttempt, 0, 'a bind race is not a connection failure')
  // The re-allocation loop is bounded: a fourth bind loss falls back to the normal
  // retry ladder (Phase: connecting -> degraded) rather than re-allocating forever.
  spawnCalls[1]!.child.stderrWrite('bind: Cannot listen on the specified port')
  spawnCalls[1]!.child.simulateExit(1)
  await waitFor(() => spawnCalls.length === 3, 3_000, 'second re-allocation')
  spawnCalls[2]!.child.stderrWrite('bind: address already in use')
  spawnCalls[2]!.child.simulateExit(1)
  await waitFor(() => spawnCalls.length === 4, 3_000, 'third re-allocation')
  spawnCalls[3]!.child.stderrWrite('bind: address already in use')
  spawnCalls[3]!.child.simulateExit(1)
  await waitFor(() => manager.status('s1')!.retryAttempt >= 1, 3_000, 'the fourth loss falls back to the retry ladder')
})

test('the online wake wave is coalesced by the manager and staggered 120ms', async t => {
  let probes = 0
  const { manager, setProbe } = makeManager(t, {
    includeDefault: false,
    instances: [
      { id: 'a', label: 'a', host: 'a.example.com', remotePort: 3080 },
      { id: 'b', label: 'b', host: 'b.example.com', remotePort: 3080 },
    ],
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0 },
    verifyProbe: async () => { probes += 1; return { ok: true } },
  })
  setProbe(true)
  manager.connect('a')
  manager.connect('b')
  await waitFor(() => manager.status('a')?.phase === 'ready' && manager.status('b')?.phase === 'ready', 3_000, 'both ready')
  const atReady = probes
  // The page fires one event per instance in the same tick; the manager owns the
  // wave, so only one probe starts immediately and the second follows its slot.
  manager.reverify('a', 'online')
  manager.reverify('b', 'online')
  await sleep(20)
  assert.equal(probes, atReady + 1, 'the wave starts once, not per instance')
  await sleep(160)
  assert.equal(probes, atReady + 2, 'the second instance follows on the 120ms slot')
})

test('a real request failure forces one throttled identity probe', async t => {
  let probes = 0
  let busy = false
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkBusy: () => busy,
      linkPolicy: { failureProbeMinIntervalMs: 40, suspectProbeIntervalMs: 10, failuresBeforeDown: 2 },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => { probes += 1; return { ok: true } },
  })
  const atReady = probes
  manager.notifyLinkFailure('s1')
  await waitFor(() => probes === atReady + 1, 1_000, 'a failed request forces one probe')
  // A burst of failed requests is ONE event, not N.
  manager.notifyLinkFailure('s1')
  manager.notifyLinkFailure('s1')
  await sleep(15)
  assert.equal(probes, atReady + 1, 'the throttle collapses a burst')
  // Our own bulk upload owns the tunnel: its timeout is congestion, not death.
  busy = true
  await sleep(60)
  manager.notifyLinkFailure('s1')
  await sleep(20)
  assert.equal(probes, atReady + 1, 'a busy link stays unprobed')
  // Once the upload ends, the next failure is evidence again.
  busy = false
  manager.notifyLinkFailure('s1')
  await waitFor(() => probes === atReady + 2, 1_000, 'the seam re-opens after the upload')
  // A non-ready instance has no link to probe (no throw, no probe).
  manager.disconnect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'idle', 3_000, 'idle')
  const afterDisconnect = probes
  manager.notifyLinkFailure('s1')
  await sleep(30)
  assert.equal(probes, afterDisconnect, 'an idle instance is not probed')
})

test('a slow composite verify is bounded by the verify budget, never by the TCP ready window', async t => {
  // Scaled stand-in for the production shape (TCP window 10s; a gateway composite
  // verify that takes ~25s inside the 35s+5s budget). The verifier takes LONGER than
  // BOTH the TCP window and the provider's declared inner budget; the connect verify
  // budget (max(auth window, provider + cushion)) is what must govern it.
  const { manager, setProbe } = await noProbeManager(t, {
    options: {
      readyTimeoutMs: 40,
      authReadyTimeoutMs: 400,
      verifyBudgetCushionMs: 20,
      probeIntervalMs: 5,
      retryBaseMs: 10,
      retryMaxMs: 40,
      maxRetryAttempts: 2,
    },
    probeBudgetMs: 50,
    verifyProbe: async () => { await sleep(120); return { ok: true } },
  })
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3_000, 'the slow verify still lands ready')
  assert.equal(manager.status('s1')!.requiresUserAction, false)
})

test('a fast verify lands ready inside the TCP window', async t => {
  const { manager, setProbe } = await noProbeManager(t, {
    options: { readyTimeoutMs: 5_000, authReadyTimeoutMs: 5_000, probeIntervalMs: 5 },
    verifyProbe: async () => ({ ok: true }),
  })
  const started = Date.now()
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3_000, 'fast verify ready')
  assert.ok(Date.now() - started < 1_000, 'the auth window is a ceiling, not a delay')
})

test('the TCP/port window stays independent of a huge verify budget', async t => {
  const started = Date.now()
  const { manager } = await noProbeManager(t, {
    options: {
      readyTimeoutMs: 40,
      authReadyTimeoutMs: 60_000,
      verifyBudgetCushionMs: 5_000,
      probeIntervalMs: 5,
      retryBaseMs: 200,
      retryMaxMs: 200,
      maxRetryAttempts: 2,
    },
    probeBudgetMs: 60_000,
  })
  await waitFor(() => manager.status('s1')!.phase === 'degraded', 3_000, 'the port window still expires')
  assert.ok(Date.now() - started < 1_000, 'the verify budget never stretches TCP/port readiness')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('did not come up within')), 'the reachability window is what expired')
})

test('the shipped ready/verify budgets keep the gateway composite verify independent', () => {
  // Single source: the TCP window and the auth window are independent, and the connect
  // verify budget is max(auth window, real provider budget + cushion), so the total
  // attempt deadline is never earlier than the verify budget.
  assert.equal(READY_TIMEOUT_MS, 10_000, 'TCP/port reachability window')
  assert.equal(AUTH_READY_TIMEOUT_MS, 20_000, 'authentication/composite-verify window')
  assert.equal(VERIFY_BUDGET_CUSHION_MS, 5_000, 'cushion keeps the provider inner timeout first')
  assert.equal(connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, GATEWAY_VERIFY_BUDGET_MS), 40_000, 'gateway 35s composite flow + cushion')
  assert.equal(connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, VERIFY_UP_TIMEOUT_MS), 20_000, 'single-exchange dsh probe keeps the auth floor')
  assert.equal(connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, GATEWAY_VERIFY_BUDGET_MS) - GATEWAY_VERIFY_BUDGET_MS, VERIFY_BUDGET_CUSHION_MS, 'the outer deadline sits exactly one cushion behind the declared flow')
  assert.equal(READY_TIMEOUT_MS + connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, VERIFY_UP_TIMEOUT_MS), 30_000, 'documented TCP+AUTH total for the ssh leg')
  // The OLD total deadline was the bare 10s TCP window, i.e. EARLIER than the 35s gateway
  // verify budget. The total is now TCP window + verify budget and must clear that budget.
  const gatewayTotal = READY_TIMEOUT_MS + connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, GATEWAY_VERIFY_BUDGET_MS)
  assert.equal(gatewayTotal, 50_000, 'TCP window + composite verify budget')
  assert.ok(gatewayTotal > GATEWAY_VERIFY_BUDGET_MS, 'the total deadline is never earlier than the verify budget')
  // The one-shot post-KEX extension adds ONE more readiness window to a worst-case
  // attempt that is still starting: dsh 40s, gateway 60s (the sums above are the
  // base attempt without an extension).
  assert.equal(READY_TIMEOUT_MS * 2 + connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, VERIFY_UP_TIMEOUT_MS), 40_000, 'dsh worst case with the readiness extension')
  assert.equal(READY_TIMEOUT_MS * 2 + connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, GATEWAY_VERIFY_BUDGET_MS), 60_000, 'gateway worst case with the readiness extension')
})

test('a hanging connect-time verifier is bounded by the connect verify budget', async t => {
  const { manager, setProbe } = await noProbeManager(t, {
    options: {
      readyTimeoutMs: 5_000,
      probeIntervalMs: 5,
      retryBaseMs: 10,
      retryMaxMs: 20,
      maxRetryAttempts: 2,
      // P2-3: the connect verify budget is max(auth window, provider + cushion);
      // inject small values so the dead-man deadline is observable in ms.
      authReadyTimeoutMs: 60,
      verifyBudgetCushionMs: 5,
      linkPolicy: { probeTimeoutMs: 20 },
    },
    probeBudgetMs: 30,
    // Never settles: only an outer deadline can release the connect loop.
    verifyProbe: async () => await new Promise<never>(() => {}),
  })
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase !== 'connecting', 2_000, 'the budget releases the connect loop')
  assert.ok(['degraded', 'error'].includes(manager.status('s1')!.phase), 'a hung verifier enters the retry path')
})

test('a hung connect-time probe is canceled by its deadline', async t => {
  const signals: AbortSignal[] = []
  const { manager, setProbe } = await noProbeManager(t, {
    options: {
      readyTimeoutMs: 5_000,
      probeIntervalMs: 5,
      retryBaseMs: 10,
      retryMaxMs: 20,
      maxRetryAttempts: 2,
      authReadyTimeoutMs: 60,
      verifyBudgetCushionMs: 5,
      linkPolicy: { probeTimeoutMs: 20 },
    },
    probeBudgetMs: 30,
    verifyProbe: async (_spec, _endpoint, signal) => {
      if (signal !== undefined) signals.push(signal)
      return await new Promise<never>(() => {})
    },
  })
  setProbe(true)
  await waitFor(() => signals.length === 1, 2_000, 'the connect probe started')
  await waitFor(() => signals[0].aborted, 1_000, 'the deadline cancels the request instead of orphaning it')
  manager.disconnect('s1')
})

test('disconnect cancels an in-flight ready-state probe', async t => {
  const signals: AbortSignal[] = []
  let hang = false
  const { manager } = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0 },
    probeBudgetMs: 5_000,
    verifyProbe: async (_spec, _endpoint, signal) => {
      if (!hang) return { ok: true }
      if (signal !== undefined) signals.push(signal)
      return await new Promise<never>(() => {})
    },
  })
  hang = true
  manager.reverify('s1', 'resume')
  await waitFor(() => signals.length === 1, 1_000, 'the ready-state probe started')
  manager.disconnect('s1')
  await waitFor(() => signals[0].aborted, 1_000, 'disconnect cancels the probe instead of waiting out its budget')
})

test('the heartbeat uses the tight watch cadence after a ready edge, then relaxes', async t => {
  let probes = 0
  const { advance } = await readyWithMockTimers(t, {
    // No explicit readyVerifyIntervalMs: the production two-tier default applies
    // (300ms stable here, 40ms inside a 200ms watch window — both small enough to
    // observe, far enough apart to tell apart).
    options: {
      linkPolicy: {
        healthyProbeIntervalMs: 300,
        watchProbeIntervalMs: 40,
        watchWindowMs: 200,
        suspectProbeIntervalMs: 10,
        reachableProbeIntervalMs: 10,
        failuresBeforeDown: 2,
        downGraceMs: 5_000,
      },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => { probes += 1; return { ok: true } },
  })
  const atReady = probes
  for (let beat = 1; beat <= 5; beat += 1) {
    await advance(39)
    assert.equal(probes, atReady + beat - 1)
    await advance(1)
    assert.equal(probes, atReady + beat)
  }
  await advance(299)
  assert.equal(probes, atReady + 5, 'the watch window ended at 200ms')
  await advance(1)
  assert.equal(probes, atReady + 6, 'the next probe follows the 300ms stable cadence')
})

test('the heartbeat chain survives a tick that lands while a probe is in flight', async t => {
  let probes = 0
  let releaseHung: (value: { ok: boolean }) => void = () => {}
  let hang = false
  const { manager } = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 25, readyVerifyMinIntervalMs: 0 },
    probeBudgetMs: 5_000,
    verifyProbe: async () => {
      probes += 1
      if (!hang) return { ok: true }
      return await new Promise<{ ok: boolean }>(resolvePromise => { releaseHung = resolvePromise })
    },
  })
  // The connect-time verify and the first ticks succeed; then ONE probe hangs.
  hang = true
  manager.reverify('s1', 'user')
  await waitFor(() => probes >= 1, 1_000, 'the user probe started')
  const duringHang = probes
  await sleep(120)
  assert.equal(probes, duringHang, 'ticks during the in-flight probe do not start a second probe')
  // Release the probe; the chain must resume on its own (each swallowed tick re-armed).
  hang = false
  releaseHung({ ok: true })
  const afterRelease = probes
  await waitFor(() => probes >= afterRelease + 2, 1_000, 'the periodic chain continues after the in-flight probe settles')
})

test('the ready-state deadline aborts the probe while the transport is still ready', async t => {
  // The abort must come from the DEADLINE, not from the reconnect teardown that follows
  // the failed probe: the phase observed inside the abort listener is the discriminator.
  let abortedWhileReady: boolean | null = null
  const signals: AbortSignal[] = []
  let hang = false
  let managerRef: { status(id: string): { phase: string } | null } | null = null
  const { manager } = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0, linkPolicy: { probeTimeoutMs: 30 } },
    probeBudgetMs: 30,
    verifyProbe: async (_spec, _endpoint, signal) => {
      if (!hang || signal === undefined) return { ok: true }
      signals.push(signal)
      signal.addEventListener('abort', () => {
        abortedWhileReady = managerRef?.status('s1')?.phase === 'ready'
      }, { once: true })
      return await new Promise<never>(() => {})
    },
  })
  managerRef = manager
  hang = true
  manager.reverify('s1', 'resume')
  await waitFor(() => signals.length === 1, 1_000, 'the ready-state probe started')
  await waitFor(() => signals[0].aborted, 1_000, 'the deadline cancels the request')
  assert.equal(abortedWhileReady, true, 'the deadline is what aborted it (the transport had not left ready yet)')
})

test('the shipped provider probe budgets cover the documented composite worst case', async () => {
  const { gatewayProvider } = await import('../../gateway-provider.ts')
  const { sshProvider } = await import('../../ssh-provider.ts')
  const gatewaySpec: TransportInstanceSpec = { id: 'gw', label: 'gw', kind: 'gateway', transport: 'http', host: 'gw.example.com', user: null, sshPort: null, remotePort: 443, serviceName: null, remoteDshHome: null, insecureHttp: false }
  const dshSpec: TransportInstanceSpec = { ...gatewaySpec, id: 'd', kind: 'dsh', transport: 'ssh' }
  const budgetOf = (provider: TransportProvider, spec: TransportInstanceSpec): number => {
    const budget = provider.verifyUpBudgetMs
    return typeof budget === 'function' ? budget(spec) : (budget ?? 0)
  }
  // Documented worst case (design 27 §3.2): login 10s + probe 5s + relogin 10s + reprobe 5s.
  assert.equal(budgetOf(gatewayProvider, gatewaySpec), 35_000)
  assert.ok(35_000 >= 30_000, 'the gateway budget covers login+probe+relogin+reprobe')
  assert.equal(budgetOf(sshProvider, gatewaySpec), 35_000, 'the ssh tunnel gateway leg shares the composite budget')
  assert.equal(budgetOf(sshProvider, dshSpec), 5_000, 'the single-exchange dsh identity probe keeps the tight budget')
})

test('the failure-driven probe only fires on a HEALTHY link (suspect already has a cadence)', async t => {
  let probes = 0
  let fail = false
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 5_000,
      readyVerifyMinIntervalMs: 0,
      linkPolicy: { suspectProbeIntervalMs: 5_000, failuresBeforeDown: 2, probeTimeoutMs: 50 },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => {
      probes += 1
      return fail ? { ok: false, failureKind: 'network', detail: 'blackhole' } : { ok: true }
    },
  })
  // One failed forced probe: the link is suspect, not healthy.
  fail = true
  manager.reverify('s1', 'resume')
  await waitFor(() => manager.status('s1')?.link?.state === 'suspect', 1_000, 'the link is suspect')
  const atSuspect = probes
  manager.notifyLinkFailure('s1')
  await sleep(150)
  assert.equal(probes, atSuspect, 'suspect/down already have their own cadence: no extra forced probe')
  // A healthy link DOES honour it (the same seam, the other side of the guard).
  fail = false
  manager.reverify('s1', 'user')
  await waitFor(() => manager.status('s1')?.link?.state === 'healthy', 1_000, 'recovered')
  const atHealthy = probes
  manager.notifyLinkFailure('s1')
  await waitFor(() => probes === atHealthy + 1, 1_000, 'a healthy link probes on the failure evidence')
})

test('slowRetryDelayMs is symmetric ±20% (mean == base, never below 0.8x)', () => {
  assert.equal(slowRetryDelayMs(100, () => 0), 80)
  assert.equal(slowRetryDelayMs(100, () => 1), 120)
  assert.equal(slowRetryDelayMs(100, () => 0.5), 100)
  assert.equal(slowRetryDelayMs(40, () => 0), 32)
  assert.equal(slowRetryDelayMs(40, () => { throw new Error('rng') }), 40)
})

test('terminalRetryDelayMs backs off 5m -> 15m -> 45m -> 60m with ±10% jitter', () => {
  assert.equal(terminalRetryDelayMs(1, 300_000, 3_600_000, () => 0.5), 300_000)
  assert.equal(terminalRetryDelayMs(2, 300_000, 3_600_000, () => 0.5), 900_000)
  assert.equal(terminalRetryDelayMs(3, 300_000, 3_600_000, () => 0.5), 2_700_000)
  assert.equal(terminalRetryDelayMs(4, 300_000, 3_600_000, () => 0.5), 3_600_000)
  assert.equal(terminalRetryDelayMs(4, 300_000, 3_600_000, () => 1), 3_600_000, 'jitter never exceeds the ceiling')
})

test('a provider-declared terminalRetryable verdict gets ONE bounded re-check and keeps the repair hint while probing', async t => {
  let calls = 0
  let sawHint = false
  let managerRef: ReturnType<typeof makeManager> | undefined
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => {
      calls += 1
      if (calls === 1) {
        return { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'the destination is a dsh instance, but it did not answer the dsh identity probe — check or upgrade the remote dsh' }
      }
      const status = managerRef!.manager.status('s1')!
      sawHint = status.phase === 'connecting' && status.requiresUserAction === true && status.userActionKind === 'endpoint'
      return { ok: true }
    },
  })
  managerRef = harness
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true)
  assert.equal(harness.manager.status('s1')!.userActionKind, 'endpoint')
  assert.equal(harness.spawnCalls.length, 1)
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready', 3000, 'terminal re-check recovers')
  assert.equal(sawHint, true, 'the re-check probes in connecting with the repair hint still set')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, false)
  assert.equal(harness.manager.status('s1')!.userActionKind, null)
  assert.equal(harness.spawnCalls.length, 2)
  assert.ok(harness.manager.logs('s1').some(entry => entry.message.includes('terminal re-check')))
})

test('a terminal verdict without terminalRetryable never arms a re-check (401/403 safety)', async t => {
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 20, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => ({ ok: false, terminal: true, failureKind: 'protocol', detail: 'the gateway rejected the password authentication (401) — re-enter the password' }),
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  await sleep(80)
  assert.equal(harness.spawnCalls.length, 1, 'no background probe for a credential/config refusal')
  assert.equal(harness.manager.status('s1')!.phase, 'error')
})

test('a terminal re-check that fails transiently restores the red projection and retries on the terminal cadence', async t => {
  let mode: 'terminal' | 'network' | 'ok' = 'terminal'
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 5, maxRetryAttempts: 3 },
    verifyProbe: async () => {
      if (mode === 'terminal') return { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
      if (mode === 'network') return { ok: false, failureKind: 'network', detail: 'connection reset' }
      return { ok: true }
    },
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  mode = 'network'
  await waitFor(() => harness.manager.logs('s1').some(entry => entry.message.includes('terminal re-check failed transiently')), 3000, 'transient re-check failure')
  assert.equal(harness.manager.status('s1')!.phase, 'error', 'the red phase is restored, not degraded')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true, 'the repair hint survives the transient failure')
  assert.equal(harness.manager.status('s1')!.retryAttempt, 0, 'no fast-burst retry was charged')
  assert.match(harness.manager.status('s1')!.logSummary, /auto re-check \d+ in \d+ms/, 'the next terminal check stays visible')
  assert.match(harness.manager.status('s1')!.logSummary, /upgrade window/, 'the terminal reason is preserved during the re-check')
  mode = 'ok'
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready', 3000, 'the next terminal re-check recovers')
  assert.equal(harness.spawnCalls.length, 3, 'initial + first re-check + retried re-check')
})

test('a live still-starting child gets ONE readiness extension (post-KEX auth/forward)', async t => {
  const harness = await noProbeManager(t, { options: { readyTimeoutMs: 40, readyExtensionMs: 40, probeIntervalMs: 5, retryBaseMs: 500, maxRetryAttempts: 1 } })
  await waitFor(() => harness.manager.status('s1')!.phase === 'degraded', 3000, 'the extended window still expires')
  const extensions = harness.manager.logs('s1').filter(entry => entry.message.includes('extending the readiness window'))
  assert.equal(extensions.length, 1, 'the window is extended exactly once')
  assert.ok(harness.manager.logs('s1').some(entry => entry.message.includes('did not come up within 80ms')), 'the log reports the total window')
  assert.equal(harness.spawnCalls.length, 1)
})

test('an exiting child is never extended: only a live post-KEX handshake is', async t => {
  const harness = await noProbeManager(t, { options: { readyTimeoutMs: 5_000, readyExtensionMs: 40, probeIntervalMs: 5, retryBaseMs: 500 } })
  harness.children[0].simulateExit(1)
  await waitFor(() => harness.manager.status('s1')!.phase === 'degraded', 3000, 'exit reconnects normally')
  assert.equal(harness.manager.logs('s1').some(entry => entry.message.includes('extending the readiness window')), false)
})

test('the slow re-probe uses the jittered delay and logs the real value', async t => {
  const maxRetryAttempts = 1
  const harness = await noProbeManager(t, { options: { maxRetryAttempts, slowRetryMs: 40 }, random: () => 0 })
  await exhaustBurst({ manager: harness.manager, children: harness.children, spawnCalls: harness.spawnCalls }, maxRetryAttempts)
  assert.ok(harness.manager.logs('s1').some(entry => entry.message.includes('slow re-probe in 32ms')), 'the log carries the jittered delay')
  await waitFor(() => harness.spawnCalls.length === maxRetryAttempts + 2, 3000, 'the jittered slow re-probe spawns')
})

test('a ready-state terminalRetryable verdict gets the bounded re-check (link-loop pass-through)', async t => {
  let outcome: TransportVerifyResult = { ok: true }
  const harness = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 20, readyVerifyMinIntervalMs: 5, terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => outcome,
  })
  outcome = { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'heartbeat terminal')
  assert.equal(harness.spawnCalls.length, 1)
  outcome = { ok: true }
  await waitFor(() => harness.spawnCalls.length === 2, 3000, 'terminal re-check spawn')
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready', 3000, 're-check ready')
})

test('a terminal re-check that proves an auth failure switches to the auth class and stops the loop', async t => {
  let calls = 0
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 5 },
    verifyProbe: async () => {
      calls += 1
      return calls === 1
        ? { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
        : { ok: true }
    },
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  harness.setProbe(false)
  await waitFor(() => harness.spawnCalls.length === 2, 3000, 're-check spawn')
  harness.children[1].stderrWrite('Permission denied (publickey).\n')
  harness.children[1].stderrWrite('Permission denied (publickey).\n')
  harness.children[1].simulateExit(255)
  await waitFor(() => harness.manager.status('s1')!.userActionKind === 'auth', 3000, 'auth class wins')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true)
  await sleep(150)
  assert.equal(harness.spawnCalls.length, 2, 'the re-check loop stopped instead of replaying the password')
})

test('a terminal re-check that proves a host-key failure switches to the hostkey class and stops the loop', async t => {
  let calls = 0
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 5 },
    verifyProbe: async () => {
      calls += 1
      return calls === 1
        ? { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
        : { ok: true }
    },
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  harness.setProbe(false)
  await waitFor(() => harness.spawnCalls.length === 2, 3000, 're-check spawn')
  harness.children[1].stderrWrite('Host key verification failed.\n')
  harness.children[1].simulateExit(255)
  await waitFor(() => harness.manager.status('s1')!.userActionKind === 'hostkey', 3000, 'hostkey class wins')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true)
  await sleep(150)
  assert.equal(harness.spawnCalls.length, 2, 'the re-check loop stopped instead of hiding the fingerprint surface')
})

test('disconnect cancels the terminal re-check cadence (zero spawns)', async t => {
  let calls = 0
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => {
      calls += 1
      return calls === 1
        ? { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
        : { ok: true }
    },
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  harness.manager.disconnect('s1')
  assert.equal(harness.manager.status('s1')!.phase, 'idle')
  await sleep(150)
  assert.equal(harness.spawnCalls.length, 1, 'a manual disconnect ends the terminal cadence')
})

test('a direct gateway proves reachability with the identity request, without a second TCP dial', async t => {
  let sockets = 0
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    assert.equal(req.url, '/chamber/runtime/status')
    jsonReply(res, { kind: GATEWAY_RUNTIME_IDENTITY })
  })
  server.on('connection', () => { sockets++ })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const manager = createTransportManager({
    provider: gatewayProvider, instancesFile: join(tempDir(t), 'instances.json'), logger: silentLogger,
  })
  t.after(() => manager.dispose())
  manager.saveInstances([{ id: 'gateway', label: 'gw', kind: 'gateway', transport: 'http',
    host: '127.0.0.1', insecureHttp: true, remotePort: (server.address() as AddressInfo).port }])
  manager.connect('gateway')
  await waitFor(() => manager.status('gateway')?.phase === 'ready')
  assert.equal(requests, 1)
  assert.equal(sockets, 1)
})

test('a direct endpoint without identity verification polls the port without a post-KEX extension', async t => {
  const harness = makeManager(t, {
    includeDefault: false,
    instances: [{ id: 'g1', label: 'gw', kind: 'gateway', transport: 'http', host: '127.0.0.1', remotePort: 9 }],
    provider: endpointProvider('gateway'),
    options: { readyTimeoutMs: 40, readyExtensionMs: 40, probeIntervalMs: 5, maxRetryAttempts: 0, slowRetryMs: 1_000 },
  })
  harness.setProbe(false)
  harness.manager.connect('g1')
  await waitFor(() => harness.manager.status('g1')!.phase === 'error', 3000, 'direct endpoint times out')
  assert.equal(harness.spawnCalls.length, 0, 'a direct endpoint has no child to extend')
  assert.equal(harness.manager.logs('g1').some(entry => entry.message.includes('extending the readiness window')), false)
})

test('retry delay helpers never turn a hostile RNG into setTimeout(0)', () => {
  assert.equal(slowRetryDelayMs(100, () => Number.NaN), 100)
  assert.equal(terminalRetryDelayMs(1, 300_000, 3_600_000, () => Number.NaN), 300_000)
  assert.equal(slowRetryDelayMs(Number.NaN, () => 0.5), 1)
})

test('a live child that comes up during the extension reaches ready without a reconnect', async t => {
  const harness = await noProbeManager(t, { options: { readyTimeoutMs: 40, probeIntervalMs: 5, retryBaseMs: 500, maxRetryAttempts: 1 } })
  await waitFor(() => harness.manager.logs('s1').some(entry => entry.message.includes('extending the readiness window by 40ms')), 3000, 'default extension derives from readyTimeoutMs')
  harness.setProbe(true)
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready', 3000, 'ready inside the extension')
  assert.equal(harness.spawnCalls.length, 1, 'no reconnect was needed')
})

test('a terminal re-check that cannot allocate a port keeps the red projection and retries on the terminal cadence', async t => {
  let allocations = 0
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 5 },
    allocatePort: async () => {
      allocations += 1
      if (allocations === 1) return 43123
      throw new Error('no free port')
    },
    verifyProbe: async () => ({ ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }),
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  await waitFor(() => harness.manager.logs('s1').some(entry => entry.message.includes('terminal re-check could not allocate a local port')), 3000, 'alloc failure in the re-check')
  assert.equal(harness.manager.status('s1')!.phase, 'error', 'the red phase is preserved')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true, 'the repair hint is preserved')
  assert.equal(harness.manager.status('s1')!.userActionKind, 'endpoint')
  await sleep(150)
  assert.ok(allocations >= 3, 'the terminal cadence keeps retrying instead of the normal slow probe')
})

test('jitteredBackoffMs also guards a hostile RNG', () => {
  assert.equal(jitteredBackoffMs(100, () => Number.NaN), 100)
  assert.equal(jitteredBackoffMs(Number.NaN, () => 0.5), 1)
})

test('a hostkey-shaped stderr line after ready never latches a hostkey verdict onto a healthy incarnation', async t => {
  const harness = await readyManager(t)
  harness.setProbe(false)
  harness.children[0].stderrWrite('Host key verification failed.\n')
  harness.children[0].simulateExit(1)
  await waitFor(() => harness.manager.status('s1')!.phase === 'degraded', 3000, 'a normal drop reconnects')
  assert.notEqual(harness.manager.status('s1')!.userActionKind, 'hostkey', 'late chatter never becomes a hostkey verdict')
})
