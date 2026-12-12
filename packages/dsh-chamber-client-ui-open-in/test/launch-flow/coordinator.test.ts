import assert from 'node:assert/strict'
import test from 'node:test'
import { createOpenInSourceAdapter } from '../../src/client/source-adapter.ts'
import { parseOpenInSource } from '../../src/shared/capabilities.ts'
import { FINDER, VSCODE, VALID_APPS as validApps, t } from '../support/harness.ts'

let importNonce = 0

async function freshCoordinator(): Promise<typeof import('../../src/shared/coordinator.ts')> {
  importNonce += 1
  // The `?test=` query busts the ESM module cache between tests; TS cannot
  // resolve the queried specifier, so the shape is pinned by the cast.
  return import(`../../src/shared/coordinator.ts?test=${importNonce}`) as Promise<typeof import('../../src/shared/coordinator.ts')>
}

function setBridge(apps: () => Promise<unknown>): () => void {
  const events = new EventTarget()
  Object.assign(globalThis, {
    window: Object.assign(events, {
      dshChamber: {
        platform: 'darwin',
        openIn: {
          apps,
          open: async () => ({ ok: true as const }),
        },
      },
    }),
  })
  return () => { events.dispatchEvent(new Event('focus')) }
}

test('getApps does not memoize a bridge-missing preload race', async () => {
  const coordinator = await freshCoordinator()
  Object.assign(globalThis, { window: {} })
  assert.equal(await coordinator.getApps(), null)

  let calls = 0
  setBridge(async () => {
    calls += 1
    return validApps
  })
  assert.deepEqual(await coordinator.getApps(), validApps)
  assert.equal(calls, 1)
})

test('source mounts and focus share one desktop probe while each adapter owns its snapshot', async () => {
  const coordinator = await freshCoordinator()
  const probes: Array<(value: unknown) => void> = []
  const focus = setBridge(() => new Promise(resolve => probes.push(resolve)))
  const mount = (sourceId: string, transport: 'local' | 'ssh' | 'http') => createOpenInSourceAdapter({
    source: parseOpenInSource(sourceId, transport)!,
    sourceFingerprint: transport === 'local' ? 'local' : 'b'.repeat(64),
    translate: t,
    mainPool: {
      get: coordinator.getOpenInApps, subscribe: coordinator.subscribeOpenIn, refresh: coordinator.refreshApps,
    },
    choice: { get: () => '', set: () => {}, subscribe: () => () => {} },
  })
  const local = mount('local', 'local')
  const remotes = Array.from({ length: 11 }, (_, index) => mount('dsh-' + index, 'ssh'))
  const beforeRead = local.getViewModel()
  assert.equal(beforeRead.visible, false)
  assert.equal(probes.length, 1, 'subscription starts the initial probe even without an explicit read')
  focus()
  assert.equal(probes.length, 1, 'focus joins the boot read')
  probes[0]!(validApps)
  await coordinator.getApps()
  const afterRead = local.getViewModel()
  assert.notEqual(afterRead, beforeRead, 'the snapshot changes even before a button subscribes')
  assert.deepEqual(afterRead.entries.map(entry => entry.id), ['finder', 'vscode'])
  for (const remote of remotes) {
    assert.deepEqual(remote.getViewModel().entries.map(entry => entry.id), ['vscode'])
  }
  const late = mount('dsh-late', 'http')
  assert.equal(late.getViewModel().visible, false)
  assert.equal(probes.length, 1, 'a later source reuses the settled list')
  let notices = 0
  const adapters = [local, ...remotes, late]
  for (const adapter of adapters) adapter.subscribe(() => { notices += 1 })
  for (let i = 0; i < 10; i += 1) focus()
  assert.equal(probes.length, 2)
  probes[1]!(validApps.map(app => ({ ...app })))
  await coordinator.getApps()
  assert.equal(notices, 0)
  assert.equal(local.getViewModel(), afterRead)

  focus()
  const superseded = coordinator.getApps()
  const menu = local.refresh()
  assert.equal(probes.length, 4, 'the menu still supersedes the pending focus read')
  probes[2]!([])
  await superseded
  focus()
  assert.equal(probes.length, 4, 'late completion cannot release the newer flight')
  probes[3]!([FINDER, { ...VSCODE, remoteOnly: true }])
  await menu
  assert.equal(notices, adapters.length)
  assert.deepEqual(local.getViewModel().entries.map(entry => entry.id), ['finder'])
  assert.equal(remotes[0]!.getViewModel().visible, true)
  for (const adapter of adapters) adapter.dispose()
  focus()
  assert.equal(probes.length, 4, 'last disposal removes the page listener')
})

test('focus recovers an exhausted probe and only changed capability snapshots notify', async () => {
  const coordinator = await freshCoordinator()
  let current: unknown = validApps
  let failing = true
  let calls = 0
  const focus = setBridge(async () => {
    calls += 1
    if (failing) throw new Error('probe unavailable')
    return current
  })
  const first = coordinator.getApps({ wait: async () => { focus() } })
  let notices = 0
  const unsubscribe = coordinator.subscribeOpenIn(() => { notices += 1 })
  assert.equal(await first, null)
  assert.equal(calls, coordinator.OPEN_IN_APP_PROBE_RETRY_LIMIT, 'focus cannot restart a retry budget')
  assert.equal(notices, 0)
  failing = false
  const snapshots = [
    validApps, [VSCODE, FINDER], [{ ...VSCODE, available: false }, FINDER],
    [{ ...VSCODE, available: false, remoteCapable: false }, FINDER],
    [{ ...VSCODE, available: false, remoteCapable: false, displayKind: 'editor' }, FINDER],
    null, [], validApps,
  ]
  for (const [index, snapshot] of snapshots.entries()) {
    current = snapshot
    focus()
    assert.deepEqual(await coordinator.getApps(), snapshot)
    assert.equal(notices, index + 1)
  }
  unsubscribe()
})

test('getApps is single-flight and validates every capability entry', async () => {
  const coordinator = await freshCoordinator()
  let resolveProbe!: (value: unknown) => void
  const probe = new Promise<unknown>((resolve) => { resolveProbe = resolve })
  let calls = 0
  setBridge(() => {
    calls += 1
    return probe
  })

  const first = coordinator.getApps()
  const second = coordinator.getApps()
  assert.equal(first, second)
  assert.equal(calls, 1)
  resolveProbe([
    validApps[0],
    { ...validApps[1], remoteCapable: 'true' },
    validApps[1],
  ])
  assert.deepEqual(await first, validApps)
  assert.deepEqual(coordinator.getOpenInApps(), validApps)
})

test('refreshApps prevents a superseded probe from overwriting the fresh result', async () => {
  const coordinator = await freshCoordinator()
  let resolveOld!: (value: unknown) => void
  let resolveFresh!: (value: unknown) => void
  const oldProbe = new Promise<unknown>((resolve) => { resolveOld = resolve })
  const freshProbe = new Promise<unknown>((resolve) => { resolveFresh = resolve })
  let calls = 0
  setBridge(() => {
    calls += 1
    return calls === 1 ? oldProbe : freshProbe
  })

  const oldFlight = coordinator.getApps()
  const freshFlight = coordinator.refreshApps()
  resolveOld(validApps)
  assert.equal(await oldFlight, null)

  const freshApps = [{ ...validApps[1], id: 'future', displayKind: 'future' }]
  resolveFresh(freshApps)
  assert.deepEqual(await freshFlight, freshApps)
  assert.deepEqual(coordinator.getOpenInApps(), freshApps)
})

test('a transient first IPC rejection recovers inside the bounded shared flight', async () => {
  const coordinator = await freshCoordinator()
  let calls = 0
  const delays: number[] = []
  setBridge(async () => {
    calls += 1
    if (calls === 1) throw new Error('ipc failed')
    return validApps
  })

  assert.deepEqual(await coordinator.getApps({ wait: async ms => { delays.push(ms) } }), validApps)
  assert.equal(calls, 2)
  assert.deepEqual(delays, [coordinator.OPEN_IN_APP_PROBE_RETRY_MS])
  assert.deepEqual(await coordinator.getApps(), validApps, 'the recovered result is memoized')
  assert.equal(calls, 2)
})

test('a persistently failing probe stays bounded until an explicit refresh recovers', async () => {
  const coordinator = await freshCoordinator()
  let calls = 0
  let recovered = false
  const delays: number[] = []
  setBridge(async () => {
    calls += 1
    if (recovered) return validApps
    throw new Error('ipc remains unavailable')
  })

  assert.equal(await coordinator.getApps({ wait: async ms => { delays.push(ms) } }), null)
  assert.equal(calls, coordinator.OPEN_IN_APP_PROBE_RETRY_LIMIT)
  assert.deepEqual(
    delays,
    Array.from(
      { length: coordinator.OPEN_IN_APP_PROBE_RETRY_LIMIT - 1 },
      () => coordinator.OPEN_IN_APP_PROBE_RETRY_MS,
    ),
  )
  recovered = true
  assert.equal(await coordinator.getApps(), null, 'ordinary N-ctx callers do not create retry waves')
  assert.equal(calls, coordinator.OPEN_IN_APP_PROBE_RETRY_LIMIT)
  assert.deepEqual(await coordinator.refreshApps(), validApps)
  assert.equal(calls, coordinator.OPEN_IN_APP_PROBE_RETRY_LIMIT + 1)
})

test('window focus refreshes an empty capability list without per-button polling', async () => {
  const coordinator = await freshCoordinator()
  let current: unknown = []
  let calls = 0
  const focus = setBridge(async () => {
    calls += 1
    return current
  })

  const unsubscribe = coordinator.subscribeOpenIn(() => {})
  assert.deepEqual(await coordinator.getApps(), [])
  current = validApps
  focus()
  assert.deepEqual(await coordinator.getApps(), validApps)
  assert.equal(calls, 2)
  unsubscribe()
  focus()
  assert.equal(calls, 2)
})
