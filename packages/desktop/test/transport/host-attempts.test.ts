/** Host eligibility and dispatch into the shared transport owner. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  planHostAttempts, reconnectStaleTransports, runHostAttempts,
  type HostAttemptDeps, type HostAttemptPlanInput,
} from '../../transport-reconnect.ts'
import type { ConnectionIntentSnapshot } from '../../connection-intent.ts'
import { createTransportManager } from '../../transport-manager.ts'
import { sshProvider } from '../../ssh-provider.ts'
import { FakeChild, silentLogger, tempDir, waitFor } from '../support/transport-manager-harness.ts'

const phaseStatus = (phase: string, requiresUserAction = false) => ({ phase: phase as never, requiresUserAction })

/** Save input accepted by sshProvider.validateSpec (defaults filled by the provider). */
const saveInput = (id: string, host: string) => ({ id, label: id, kind: 'dsh' as const, transport: 'ssh' as const, host, remotePort: 2222 })

test('planHostAttempts: quitting short-circuits, plane gates startup/added only, suppression before phase', () => {
  const statuses: Record<string, { phase: string; requiresUserAction: boolean }> = {
    idle: phaseStatus('idle'), err: phaseStatus('error'), degraded: phaseStatus('degraded'),
    terminal: phaseStatus('error', true), ready: phaseStatus('ready'),
  }
  const input = (overrides: Partial<HostAttemptPlanInput> = {}): HostAttemptPlanInput => ({
    kind: 'startup',
    ids: Object.keys(statuses),
    isQuitting: false,
    planeBound: true,
    suppressed: new Set<string>(),
    status: (id: string) => statuses[id] === undefined ? null : phaseStatus(statuses[id]!.phase, statuses[id]!.requiresUserAction),
    ...overrides,
  })
  assert.deepEqual(planHostAttempts(input()).map(row => row.action),
    ['connect', 'skip-not-idle', 'skip-not-idle', 'skip-not-idle', 'skip-not-idle'])
  assert.deepEqual(planHostAttempts(input({ kind: 'added', ids: ['idle'] })).map(row => row.action), ['connect'])
  assert.deepEqual(planHostAttempts(input({ planeBound: false })).every(row => row.action === 'skip-plane'), true)
  // wake 不受 plane 门约束（既有 OS 唤醒时序），只 re-probe error/degraded 非终态。
  assert.deepEqual(planHostAttempts(input({ kind: 'wake', planeBound: false })).map(row => row.action),
    ['skip-not-idle', 'connect', 'connect', 'skip-terminal', 'skip-not-idle'])
  assert.deepEqual(planHostAttempts(input({ isQuitting: true })).every(row => row.action === 'skip-quitting'), true)
  assert.deepEqual(planHostAttempts(input({ suppressed: new Set(['idle']), ids: ['idle'] })).map(row => row.action), ['skip-suppressed'])
  assert.deepEqual(planHostAttempts(input({ ids: ['ghost'] })).map(row => row.action), ['skip-unknown'])
  assert.deepEqual(planHostAttempts(input({ ids: [] })), [])
})

interface FakeDeps {
  readonly deps: HostAttemptDeps
  readonly connected: string[]
  ids: string[]
  phases: Record<string, string>
  suppressed: Set<string>
  quitting: boolean
}

function fakeDeps(initial: {
  ids: string[]
  phases?: Record<string, string>
  requiresUserAction?: Record<string, boolean>
  suppressed?: string[]
  quitting?: boolean
  planeBound?: boolean
}): FakeDeps {
  const connected: string[] = []
  const fake: FakeDeps = {
    deps: undefined as unknown as HostAttemptDeps,
    connected,
    ids: [...initial.ids],
    phases: { ...initial.phases },
    suppressed: new Set(initial.suppressed ?? []),
    quitting: initial.quitting === true,
  }
  const snapshot = (): ConnectionIntentSnapshot => ({
    session: 'app-session-aaaa0000',
    suppressed: new Set(fake.suppressed),
    rostersWritable: true,
  })
  const deps: HostAttemptDeps = {
    listInstances: () => fake.ids.map(id => ({ id })),
    status: id => fake.phases[id] === undefined ? null : phaseStatus(fake.phases[id]!, initial.requiresUserAction?.[id] === true),
    connect: id => { connected.push(id) },
    connectionIntents: snapshot,
    isQuitting: () => fake.quitting,
    planeBound: () => initial.planeBound !== false,
    log: () => {},
  }
  ;(fake as { deps: HostAttemptDeps }).deps = deps
  return fake
}

test('runHostAttempts startup: connects idle rows, skips suppressed/unknown/quitting/plane-unbound', async () => {
  const fake = fakeDeps({ ids: ['a', 'b', 'ghost'], phases: { a: 'idle', b: 'idle' }, suppressed: ['b'] })
  await runHostAttempts(fake.deps, { kind: 'startup' })
  assert.deepEqual(fake.connected, ['a'])
  const quitting = fakeDeps({ ids: ['a'], phases: { a: 'idle' }, quitting: true })
  await runHostAttempts(quitting.deps, { kind: 'startup' })
  assert.deepEqual(quitting.connected, [])
  const unbound = fakeDeps({ ids: ['a'], phases: { a: 'idle' }, planeBound: false })
  await runHostAttempts(unbound.deps, { kind: 'startup' })
  assert.deepEqual(unbound.connected, [])
})

test('runHostAttempts added: only the given ids; a row deleted before the wave is skipped', async () => {
  const fake = fakeDeps({ ids: ['a', 'b', 'c'], phases: { a: 'idle', b: 'idle', c: 'idle' } })
  await runHostAttempts(fake.deps, { kind: 'added', ids: ['b'] })
  assert.deepEqual(fake.connected, ['b'])
  const deleted = fakeDeps({ ids: ['x'], phases: { x: 'idle' } })
  await runHostAttempts(deleted.deps, { kind: 'added', ids: ['y', 'deleted'] })
  assert.deepEqual(deleted.connected, [])
})

test('runHostAttempts wake: keeps the historical error/degraded + non-terminal filter', async () => {
  const fake = fakeDeps({
    ids: ['idle', 'err', 'degraded', 'terminal', 'ready'],
    phases: { idle: 'idle', err: 'error', degraded: 'degraded', terminal: 'error', ready: 'ready' },
    requiresUserAction: { terminal: true },
  })
  await runHostAttempts(fake.deps, { kind: 'wake' })
  assert.deepEqual(fake.connected, ['err', 'degraded'])
})

test('startup, additions and wake publish every eligible intent in one turn with selection first', async () => {
  for (const kind of ['startup', 'added', 'wake'] as const) {
    const phase = kind === 'wake' ? 'degraded' : 'idle'
    const fake = fakeDeps({ ids: ['a', 'b', 'c'], phases: { a: phase, b: phase, c: phase } })
    const submission = runHostAttempts({ ...fake.deps, recoveryFocus: () => 'b' }, { kind })
    assert.deepEqual(fake.connected, ['b', 'a', 'c'])
    await submission
  }
})

test('a roster edit during preparation preserves unrelated work and retires the old target', async t => {
  const pending: Array<(port: number) => void> = []
  const starts: string[] = []
  const manager = createTransportManager({
    provider: { ...sshProvider, transportSocketPath: () => null },
    spawnFn: (_command, args) => { starts.push(args.join(' ')); return new FakeChild() },
    instancesFile: join(tempDir(), 'ssh-instances.json'),
    logger: silentLogger,
    portProbe: async () => true,
    verifyProbe: async () => ({ ok: true }),
    allocatePort: () => new Promise(resolve => pending.push(resolve)),
  })
  t.after(() => manager.dispose())
  const rows = ['a', 'b'].map(id => saveInput(id, id + '.example.com'))
  manager.saveInstances(rows)
  const fake = fakeDeps({ ids: ['a', 'b'], phases: { a: 'idle', b: 'idle' } })
  await runHostAttempts({ ...fake.deps, connect: id => manager.connect(id) }, { kind: 'startup' })
  await waitFor(() => pending.length === 2)
  manager.saveInstances([{ ...rows[0]!, host: 'changed.example.com' }, { ...rows[1]!, label: 'new label' }])
  await waitFor(() => pending.length === 3)
  for (const resolve of pending.splice(0)) resolve(43120)
  await waitFor(() => ['a', 'b'].every(id => manager.status(id)?.phase === 'ready'))
  assert.equal(starts.length, 2)
  assert.ok(starts.some(args => args.includes('changed.example.com')))
  assert.ok(starts.some(args => args.includes('b.example.com')))
  assert.ok(starts.every(args => !args.includes('a.example.com')))
})

test('runHostAttempts never rejects: a throwing connect is a loud line, not an unhandled rejection', async () => {
  const fake = fakeDeps({ ids: ['a'], phases: { a: 'idle' } })
  const logs: string[] = []
  const throwing: HostAttemptDeps = {
    ...fake.deps,
    connect: () => { throw new Error('boom') },
    log: (level, message) => { logs.push(level + ' ' + message) },
  }
  await assert.doesNotReject(runHostAttempts(throwing, { kind: 'startup' }))
  assert.match(logs.join('\n'), /host-attempt a connect failed: boom/)
  // 旧唤醒替身保留 2 参告警面（sidecar-stdio / transport-connection-recovery 的文本口径）。
  const warnings: Array<{ id: string; error: unknown }> = []
  const legacyFake = fakeDeps({ ids: ['a'], phases: { a: 'error' } })
  const legacy: HostAttemptDeps = { ...legacyFake.deps, connect: () => { throw new Error('legacy boom') }, warnConnect: (id, error) => { warnings.push({ id, error }) } }
  await runHostAttempts(legacy, { kind: 'wake' })
  assert.deepEqual(warnings.map(warning => warning.id), ['a'])
  assert.match(String(warnings[0]!.error), /legacy boom/)
})

test('reconnectStaleTransports keeps its legacy contract: phase filter, terminal skip, 2-arg warning, null/quit no-op', () => {
  const statuses: Record<string, { phase: string; requiresUserAction: boolean }> = {
    idle: { phase: 'idle', requiresUserAction: false },
    err: { phase: 'error', requiresUserAction: false },
    degraded: { phase: 'degraded', requiresUserAction: false },
    terminal: { phase: 'error', requiresUserAction: true },
    ready: { phase: 'ready', requiresUserAction: false },
  }
  const connected: string[] = []
  const warnings: Array<{ message: string; error: unknown }> = []
  const sm = {
    listInstances: () => Object.keys(statuses).map(id => ({ id })),
    status: (id: string) => statuses[id] ?? null,
    connect: (id: string) => {
      if (id === 'degraded') throw new Error('boom')
      connected.push(id)
      return null
    },
  } as unknown as Parameters<typeof reconnectStaleTransports>[0]
  reconnectStaleTransports(sm, () => false, (message, error) => { warnings.push({ message, error }) }, '[flavor]')
  assert.deepEqual(connected, ['err'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!.message, /\[flavor\] 唤醒重探 degraded 失败：/)
  assert.doesNotThrow(() => reconnectStaleTransports(null, () => false, () => { throw new Error('no-op') }, '[flavor]'))
  assert.doesNotThrow(() => reconnectStaleTransports(sm, () => true, () => { throw new Error('quit must not probe') }, '[flavor]'))
})

test('wiring lock: sidecar reconciles after ready, host owns added rows, Swift injects the app session id', () => {
  // T13/T12 的源文本锁（macOS XCTest 之外的便宜替代）：序列/接线漂移即红。
  const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8')
  const entry = read('../../sidecar-entry.ts')
  const order = [
    entry.indexOf('await controlPlane.start()'),
    entry.indexOf("writeProtocolLine({ notify: 'ready'"),
    entry.indexOf("void headless.runHostAttempts({ kind: 'startup' })"),
    entry.indexOf('headless.runStartupTail()'),
  ]
  assert.ok(order.every(index => index >= 0), 'sidecar-entry must keep start/ready/reconcile/startup-tail anchors')
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'reconcile runs after the ready frame and before the startup tail (legacy branch covered)')
  const assembly = read('../../host-assembly.ts')
  assert.ok(assembly.includes('onInstancesAdded: ids => {')
    && /queueMicrotask\(\(\) => \{\s*void runHostAttempts\(hostAttemptDeps\(\), \{ kind: 'added', ids \}\)\s+\}\)/u.test(assembly),
    'authoritative additions route through the host attempt scheduler, deferred past the save/publish transaction (registry stays timer-free)')
  assert.ok(assembly.includes('!transportManager.connectionIntents().suppressed.has(id)'),
    'the internal attempt gate reads the single intent authority')
  // 会话身份单源：Swift 生成/注入 ↔ TS 常量/形状（跨语言锁步的源文本半）。
  const intent = read('../../connection-intent.ts')
  assert.ok(intent.includes("APP_SESSION_ID_ENV = 'DSH_CHAMBER_APP_SESSION_ID'"), 'TS mirrors the env name')
  const appDelegate = read('../../../../macos/Sources/DSHChamber/AppDelegate.swift')
  assert.ok(appDelegate.includes('childEnv["DSH_CHAMBER_APP_SESSION_ID"] = UUID().uuidString.lowercased()'),
    'AppDelegate must generate/inject the per-app-session id (one line, non-secret)')
})

test('manager getAttemptFacts exposes state-object identity and tunnelEpoch (ticket facts)', () => {
  const dir = tempDir()
  const manager = createTransportManager({
    provider: { ...sshProvider, transportSocketPath: () => null },
    spawnFn: () => { throw new Error('no spawn expected') },
    instancesFile: join(dir, 'ssh-instances.json'),
    logger: silentLogger,
  })
  try {
    assert.equal(manager.getAttemptFacts('missing'), null)
    manager.saveInstances([{ id: 's1', label: 'a', kind: 'dsh', transport: 'ssh', host: 'h.example.com', remotePort: 2222 }])
    assert.equal(manager.getAttemptFacts('s1'), null, 'no runtime state yet')
    manager.status('s1')
    const first = manager.getAttemptFacts('s1')
    assert.notEqual(first, null)
    assert.equal(manager.getAttemptFacts('s1')!.state, first!.state, 'state identity is stable')
    const epoch = first!.tunnelEpoch
    manager.disconnect('s1')
    assert.ok(manager.getAttemptFacts('s1')!.tunnelEpoch > epoch, 'disconnect bumps the transport generation')
    // 同 id 重加换状态对象（旧票据 stale-row 的既有判据）：新 InstanceState 由 status() 等读面
    // 惰性建立，故重加后必须先建 state 再比较身份（否则断言会因 readded===null 静默跳过）。
    const stateBefore = manager.getAttemptFacts('s1')!.state
    manager.saveInstances([])
    manager.saveInstances([{ id: 's1', label: 'a', kind: 'dsh', transport: 'ssh', host: 'h2.example.com', remotePort: 2222 }])
    manager.status('s1')
    const readded = manager.getAttemptFacts('s1')
    assert.notEqual(readded, null, 'the re-added row gets a fresh runtime state')
    assert.notEqual(readded!.state, stateBefore, 'delete+re-add gets a fresh state object')
  } finally {
    manager.dispose()
  }
})
