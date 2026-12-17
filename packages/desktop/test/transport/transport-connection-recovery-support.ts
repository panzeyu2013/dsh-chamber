/** Shared fixtures for connection recovery, identity checks and provider leases. */

import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createTransportManager, type TransportManagerOptions } from '../../transport-manager.ts'
import { configureSshPasswordStore, purgeSshAuth, setSshPassword, sshProvider } from '../../ssh-provider.ts'
import type { TransportInstanceInput, TransportInstanceSpec, TransportKind, TransportProvider } from '../../transport-provider.ts'
import { TransportConnectionAdmission } from '../../transport-connection-admission.ts'
import { silentLogger, FakeChild, fakeEnvProvider, makeManager, waitFor, type ManagerHarness } from '../support/transport-manager-harness.ts'

/** Bind an ephemeral 127.0.0.1 server for one test and return its port. */
async function listen(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  return (server.address() as AddressInfo).port
}

function readBody(req: IncomingMessage, reply: (body: string) => void) {
  let body = ''
  req.on('data', chunk => { body += String(chunk) })
  req.on('end', () => reply(body))
}

function jsonReply(res: ServerResponse, envelope: unknown) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(envelope))
}

/** makeManager + pre-ready connect + first spawn wait. */
async function noProbeManager(t: TestContext, overrides: Parameters<typeof makeManager>[1] = {}) {
  const harness = makeManager(t, overrides)
  harness.setProbe(false)
  harness.manager.connect('s1')
  await waitFor(() => harness.spawnCalls.length === 1)
  return harness
}

/** makeManager + s1 connected to ready. */
async function readyManager(t: TestContext, overrides: Parameters<typeof makeManager>[1] = {}) {
  const harness = makeManager(t, overrides)
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready')
  return harness
}

async function readyWithMockTimers(t: TestContext, overrides: Parameters<typeof makeManager>[1] = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  const advance = async (milliseconds: number): Promise<void> => {
    t.mock.timers.tick(milliseconds)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const connectionAdmission = new TransportConnectionAdmission({
    clock: {
      now: () => Date.now(),
      schedule(delay, fire) {
        const timer = setTimeout(fire, delay)
        return () => clearTimeout(timer)
      },
    },
  })
  const harness = makeManager(t, { ...overrides, connectionAdmission })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await advance(0)
  assert.equal(harness.manager.status('s1')?.phase, 'ready')
  return { ...harness, advance }
}

/** Exhaust the fast burst: every pre-ready exit until the terminal error. */
async function exhaustBurst(harness: Pick<ManagerHarness, 'manager' | 'children' | 'spawnCalls'>, maxRetryAttempts: number) {
  for (let attempt = 0; attempt <= maxRetryAttempts; attempt += 1) {
    await waitFor(() => harness.spawnCalls.length === attempt + 1, 3000, `spawn ${attempt + 1}`)
    harness.children[attempt].simulateExit(1)
    const phase = attempt === maxRetryAttempts ? 'error' : 'degraded'
    const what = attempt === maxRetryAttempts ? 'error after the last retry' : `degraded after attempt ${attempt + 1}`
    await waitFor(() => harness.manager.status('s1')!.phase === phase, 3000, what)
  }
}

/** A manager whose allocated local port IS the given identity server (TCP
 *  tunnel shape — the UDS listener cannot be pointed at a test server). */
function managerOn(dir: string, port: number, options: TransportManagerOptions = {}) {
  return createTransportManager({
    provider: { ...sshProvider, transportSocketPath: () => null },
    spawnFn: () => new FakeChild(), instancesFile: join(dir, 'ssh-instances.json'),
    logger: silentLogger, portProbe: async () => true, allocatePort: async () => port,
    options: { readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 10, retryMaxMs: 40, maxRetryAttempts: 3, ...options },
  })
}
/** kind+transport are required inputs since the pre-v2 normalization was
 *  removed; the fixtures in this file are local-dsh-over-ssh. */
function saveCompleted(
  manager: ReturnType<typeof createTransportManager>,
  inputs: TransportInstanceInput[],
): TransportInstanceSpec[] {
  return manager.saveInstances(inputs.map(input => ({
    ...input,
    ...(input.kind === undefined ? { kind: 'dsh' as TransportKind } : {}),
    ...(input.transport === undefined ? { transport: 'ssh' as const } : {}),
  })))
}

/** A minimal transport-provider spec projection for the process-less providers. */
function directSpec(record: Record<string, unknown>, kind: string): TransportInstanceSpec {
  return {
    id: record.id as string, label: record.label as string, kind, transport: kind, host: record.host as string,
    user: null, sshPort: null, remotePort: record.remotePort as number, serviceName: null, remoteDshHome: null, insecureHttp: false,
  }
}

/** A process-less provider: probe-driven ready, no child, optional dispose/exec hooks. */
function endpointProvider(kind: string, events: string[] = []): TransportProvider {
  return {
    validateSpec(input: unknown): TransportInstanceSpec | null {
      if (input === null || typeof input !== 'object') return null
      const record = input as Record<string, unknown>
      if (typeof record.id !== 'string' || typeof record.label !== 'string'
        || typeof record.host !== 'string' || typeof record.remotePort !== 'number') return null
      if (record.kind !== kind) return null
      return directSpec(record, kind)
    },
    probeTarget: spec => ({ host: 'fake.local', port: spec.remotePort }),
    endpointUrl: spec => `http://fake.local:${spec.remotePort}`,
    classifyStderr: line => ({ log: line, terminalAuth: false, enoent: false }),
    disposeAuth: spec => { events.push(`dispose:${spec.kind}`) },
    exec: (spec, _action, deps) => {
      deps.setProjection(spec.id, 'serviceActive', true)
      const status = deps.projection(spec.id)
      return Promise.resolve(status === null ? { ok: false, error: 'missing projection' } : { ok: true, status })
    },
  }
}

/** A fakeEnvProvider that counts buildStartEnv lease releases. */
function leaseProvider(helper: string) {
  const state = { releases: 0 }
  const provider: TransportProvider = {
    ...fakeEnvProvider,
    buildStartEnv: () => ({ env: { SSH_ASKPASS: helper }, release: () => { state.releases += 1 } }),
  }
  return { provider, releases: () => state.releases }
}

/** Set the s2 askpass password before the first spawn and tear it down after. */
function sshPasswordLease(t: TestContext, manager: { dispose(): void }) {
  configureSshPasswordStore(null)
  setSshPassword('s2', 'lease-password')
  t.after(() => {
    manager.dispose()
    setSshPassword('s2', null)
    purgeSshAuth('s2')
    configureSshPasswordStore(null)
  })
}

/** makeManager + connect the given instance to ready. */
async function readyOn(t: TestContext, id: string, overrides: Parameters<typeof makeManager>[1] = {}) {
  const harness = makeManager(t, overrides)
  harness.setProbe(true)
  harness.manager.connect(id)
  await waitFor(() => harness.manager.status(id)!.phase === 'ready')
  return harness
}

export {
  listen,
  readBody,
  jsonReply,
  noProbeManager,
  readyManager,
  readyWithMockTimers,
  exhaustBurst,
  managerOn,
  saveCompleted,
  endpointProvider,
  leaseProvider,
  sshPasswordLease,
  readyOn,
}
