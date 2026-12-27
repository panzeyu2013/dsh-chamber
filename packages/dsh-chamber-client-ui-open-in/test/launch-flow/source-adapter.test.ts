/**
 * Per-source open-in adapter unit tests (design 20 §5): the rendered-set merge
 * (the page's machine catalog + the page-wide main pool), the per-entry channel
 * routing and the persisted choice. Pure node:test — the pools and the preload
 * bridge are injected; the machine catalog is the page service the shell builds
 * (`machine-catalog.test.ts` covers its caching).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { Context } from '@deepseek-ai/cordis'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { observeSessionOpenIn, sessionOpenInMenu } from '@dsh-chamber/dsh-chamber-client-core/session-open-in'
import { registerSessionOpenInMenus } from '../../src/client/session-open-in.ts'
import { createOpenInSourceAdapter, type OpenInChoiceStore, type OpenInMainPool } from '../../src/client/source-adapter.ts'
import type { MachineCatalog } from '../../src/client/machine-catalog.ts'
import { parseOpenInSource, type OpenInApp } from '../../src/shared/capabilities.ts'
import type { OpenInBridgeSurface } from '../../src/shared/coordinator.ts'
import { FINDER, VSCODE, settle, t } from '../support/harness.ts'

const GHOST_VSCODE = { ...VSCODE, available: false }

function mainPool(initial: readonly OpenInApp[] | null): { pool: OpenInMainPool; set(next: readonly OpenInApp[] | null): void; refreshes(): number } {
  let apps = initial
  let refreshes = 0
  const listeners = new Set<() => void>()
  return {
    pool: {
      get: () => apps,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      refresh: async () => { refreshes += 1 },
    },
    set(next) {
      apps = next
      for (const listener of [...listeners]) listener()
    },
    refreshes: () => refreshes,
  }
}

function choiceStore(initial = ''): { store: OpenInChoiceStore; set(next: string): void } {
  let value = initial
  const listeners = new Set<() => void>()
  const emit = (): void => { for (const listener of [...listeners]) listener() }
  return {
    store: {
      get: () => value,
      set: (next) => {
        value = next
        emit()
      },
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    set(next) {
      value = next
      emit()
    },
  }
}

interface MachineCalls {
  refreshes: number
  launches: Array<{ id: string; path: string }>
  unsubscribed: number
}

/** The injected page service double (the shell's real one is in machine-catalog.ts). */
function fakeMachine(
  entries: readonly OpenInApp[] | null,
  icons: Readonly<Record<string, string | null>> = {},
): { machine: MachineCatalog; calls: MachineCalls; setEntries(next: readonly OpenInApp[] | null): void } {
  const calls: MachineCalls = { refreshes: 0, launches: [], unsubscribed: 0 }
  let current = entries
  const listeners = new Set<() => void>()
  return {
    calls,
    machine: {
      entries: () => current,
      iconUrl: appId => (appId in icons ? icons[appId]! : null),
      refresh: async () => { calls.refreshes += 1 },
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          calls.unsubscribed += 1
          listeners.delete(listener)
        }
      },
      launch: async (appId, path) => { calls.launches.push({ id: appId, path }) },
    },
    setEntries(next) {
      current = next
      for (const listener of [...listeners]) listener()
    },
  }
}

type OpenInBridge = NonNullable<NonNullable<OpenInBridgeSurface['dshChamber']>['openIn']>
type OpenInBridgeRoot = NonNullable<OpenInBridgeSurface['dshChamber']>

function bridge(openImpl: OpenInBridge['open']): OpenInBridgeRoot {
  return { openIn: { apps: async () => [], open: openImpl } }
}

type AdapterDeps = Parameters<typeof createOpenInSourceAdapter>[0]

/** The adapter under test with the local-source defaults, overridable per case. */
function localAdapter(over: Partial<AdapterDeps> = {}): ReturnType<typeof createOpenInSourceAdapter> {
  return createOpenInSourceAdapter({
    source: parseOpenInSource('local', 'local')!,
    sourceFingerprint: 'local',
    translate: t,
    choice: choiceStore().store,
    ...over,
  } as AdapterDeps)
}

test('adapter: the machine catalog is merged with the main pool for a local source', async () => {
  const main = mainPool([VSCODE])
  const { machine, calls } = fakeMachine([FINDER, VSCODE], { finder: 'data:image/png;base64,FINDER' })
  const adapter = localAdapter({ machineCatalog: machine, mainPool: main.pool })
  await settle()
  assert.equal(calls.refreshes, 1, 'the adapter probes the page catalog on boot')
  const model = adapter.getViewModel()
  // The available main override owns vscode (IPC); finder stays local.
  assert.deepEqual(model.entries.map(entry => `${entry.id}:${entry.channel}`), ['finder:local', 'vscode:main'])
  assert.equal(adapter.iconUrl('finder'), 'data:image/png;base64,FINDER')
  adapter.dispose()
})

test('adapter / remote ssh: the machine catalog still supplies the mark for the main entry', async () => {
  // The machine fact is what a remote source needs: its own instance cannot
  // serve a catalog, and the only app it may launch is the machine's VS Code.
  const main = mainPool([FINDER, VSCODE])
  const { machine } = fakeMachine([FINDER, VSCODE], { vscode: 'data:image/png;base64,VSCODE' })
  const adapter = createOpenInSourceAdapter({
    source: parseOpenInSource('dsh-edge-west', 'ssh')!,
    sourceFingerprint: 'a'.repeat(64),
    translate: t,
    machineCatalog: machine,
    mainPool: main.pool,
    choice: choiceStore().store,
  })
  await settle()
  assert.deepEqual(adapter.getViewModel().entries.map(entry => `${entry.id}:${entry.channel}`), ['vscode:main'],
    'the machine pool is filtered by the source, never merged into it')
  assert.equal(adapter.iconUrl('vscode'), 'data:image/png;base64,VSCODE',
    'the remote entry draws the machine-resolved icon, not a bundled snapshot')
  adapter.dispose()
})

test('adapter: local launches call the host domain, main launches ride the IPC proof', async () => {
  const main = mainPool([VSCODE])
  const { machine, calls } = fakeMachine([FINDER])
  const opened: Array<{ args: Array<string | undefined> }> = []
  const adapter = localAdapter({
    machineCatalog: machine,
    mainPool: main.pool,
    bridge: () => bridge(async (...args: Array<string | undefined>) => { opened.push({ args }); return { ok: true } }),
  })
  await settle()
  const [finder, vscode] = adapter.getViewModel().entries
  assert.deepEqual(await adapter.launch(finder!, '/home/user/ws'), { ok: true })
  assert.deepEqual(calls.launches, [{ id: 'finder', path: '/home/user/ws' }])
  assert.deepEqual(await adapter.launch(vscode!, '/home/user/ws'), { ok: true })
  assert.deepEqual(opened, [{ args: ['vscode', 'local', '/home/user/ws', 'local'] }])
  adapter.dispose()
})

test('adapter: a page without a machine reader keeps the local pool empty', async () => {
  const main = mainPool([])
  const adapter = localAdapter({ mainPool: main.pool })
  await settle()
  assert.equal(adapter.getViewModel().visible, false)
  assert.equal(adapter.iconUrl('finder'), null)
  const entry = { id: 'finder', channel: 'local' as const, displayKind: 'file-manager', remoteCapable: false, order: 0 }
  assert.deepEqual(await adapter.launch(entry, '/ws'), { ok: false, error: 'catalogUnavailable' })
  adapter.dispose()
})

test('adapter: a missing or malformed bridge is a loud structured failure', async () => {
  const main = mainPool([VSCODE])
  const { machine } = fakeMachine([])
  const base = { machineCatalog: machine, mainPool: main.pool }
  const missing = localAdapter({ ...base, bridge: () => undefined })
  await settle()
  assert.deepEqual(await missing.launch(missing.getViewModel().entries[0]!, '/ws'), { ok: false, error: 'bridgeUnavailable' })
  missing.dispose()

  const malformed = localAdapter({ ...base, bridge: () => bridge(async () => ({ nope: true })) })
  await settle()
  assert.deepEqual(await malformed.launch(malformed.getViewModel().entries[0]!, '/ws'), { ok: false, error: 'invalidResponse' })
  malformed.dispose()
})

test('adapter / http transport: nothing renders', async () => {
  const main = mainPool([VSCODE])
  const { machine } = fakeMachine([FINDER])
  const adapter = createOpenInSourceAdapter({
    source: parseOpenInSource('dsh-direct', 'http')!,
    sourceFingerprint: 'b'.repeat(64),
    translate: t,
    machineCatalog: machine,
    mainPool: main.pool,
    choice: choiceStore().store,
  })
  await settle()
  assert.equal(adapter.getViewModel().visible, false)
  adapter.dispose()
})

test('adapter: an unavailable main override falls back to the machine entry', async () => {
  const main = mainPool([GHOST_VSCODE])
  const { machine } = fakeMachine([VSCODE])
  const adapter = localAdapter({ machineCatalog: machine, mainPool: main.pool })
  await settle()
  assert.deepEqual(adapter.getViewModel().entries.map(entry => `${entry.id}:${entry.channel}`), ['vscode:local'])
  adapter.dispose()
})

test('adapter / refresh re-probes both pools; subscribe fans out pool, machine and choice changes; dispose stops it', async () => {
  const main = mainPool([VSCODE])
  const { machine, calls, setEntries } = fakeMachine([FINDER])
  const choice = choiceStore()
  const adapter = localAdapter({ machineCatalog: machine, mainPool: main.pool, choice: choice.store })
  await settle()
  let notified = 0
  const unsubscribe = adapter.subscribe(() => { notified += 1 })
  await adapter.refresh()
  assert.equal(calls.refreshes, 2, 'refresh re-probes the machine catalog (boot + explicit)')
  assert.equal(main.refreshes(), 1, 'only the explicit action forces a new desktop probe')
  main.set([VSCODE, FINDER])
  assert.ok(notified >= 1)
  const afterMain = notified
  setEntries([FINDER, VSCODE])
  assert.ok(notified > afterMain, 'the machine catalog notifies subscribers')
  const before = notified
  const beforeChoice = adapter.getViewModel()
  assert.equal(adapter.getViewModel(), beforeChoice, 'all buttons read one stable source snapshot')
  adapter.choose('finder')
  assert.equal(adapter.getChoice(), 'finder')
  assert.notEqual(adapter.getViewModel(), beforeChoice, 'a choice change invalidates the button snapshot')
  assert.ok(notified > before, 'the persisted choice notifies subscribers')
  unsubscribe()
  adapter.dispose()
  assert.equal(calls.unsubscribed, 1, 'dispose releases the machine subscription')
  const after = notified
  main.set(null)
  setEntries(null)
  choice.set('vscode')
  assert.equal(notified, after, 'dispose releases every subscription')
})

test('session row and header open the target checkout and reject stale menu callbacks', async () => {
  const { machine, calls } = fakeMachine([FINDER])
  const adapter = localAdapter({ machineCatalog: machine, mainPool: mainPool([]).pool })
  const stops: (() => void)[] = []
  const menus = new Map<string, (target: { sessionId: string }) => ReturnType<typeof sessionOpenInMenu>>()
  const source = { id: 'local', sourceFingerprint: 'local', connected: true } as ChamberServerAggregate
  chamberBridge.publish([source])
  let path = '/checkout'
  let host: {id:string} | null = null
  const subscribe = () => () => {}
  const scope = {
    effect: (start: () => () => void) => stops.push(start()),
    locale: { subscribe },
    sessions: { binding: () => ({ session: { projections: { faceOf: () => ({ getSnapshot: () => host }) } } }), list: { subscribe, getSnapshot: () => ({ byId: { target: { cwd: '/root', projectionValues: { workingDirectory: path } } } }) } },
    contextMenus: {
      register: ({ target, resolve }: { target: string; resolve: NonNullable<ReturnType<typeof menus.get>> }) => {
        menus.set(target, resolve)
        return () => menus.delete(target)
      },
    },
  }
  const ctx = { inject: (_: unknown, install: (scope: unknown) => void) => install(scope) } as unknown as Context
  try {
    registerSessionOpenInMenus(ctx, adapter, t)
    assert.deepEqual(menus.get('session')!({ sessionId: 'missing' }), [])
    assert.deepEqual(sessionOpenInMenu('local', 'other', 'target'), [])
    const [header] = menus.get('sessionHeader')!({ sessionId: 'target' })
    const [row] = sessionOpenInMenu('local', 'local', 'target')
    assert.equal(header.children.length, 1)
    host = { id: 'build' }
    assert.deepEqual(sessionOpenInMenu('local', 'local', 'target'), [])
    await header.children[0].run()
    assert.deepEqual(calls.launches, [], 'a menu opened before the host switch cannot launch a matching machine path')
    host = null
    const states: boolean[] = []
    const resolveRow = () => sessionOpenInMenu('local', 'local', 'target')[0]
    stops.push(observeSessionOpenIn('local').subscribe(() => { states.push(resolveRow().disabled) }))
    const launching = header.children[0].run()
    assert.deepEqual(states, [true])
    for (const menu of [resolveRow(), menus.get('sessionHeader')!({ sessionId: 'target' })[0]]) {
      assert.equal(menu.disabled, true)
      assert.equal(menu.children[0].disabled, true)
    }
    await row.children[0].run() // A callback captured before busy must not launch twice.
    await launching
    assert.equal(states.at(-1), false)
    assert.equal(resolveRow().children[0].disabled, false)
    path = '/updated'
    await row.children[0].run()
    assert.equal(adapter.getChoice(), 'finder')
    adapter.launch = async () => ({ ok: false, error: 'failed' })
    await assert.rejects(row.children[0].run())
    assert.equal(resolveRow().disabled, false)
    assert.equal(states.at(-1), false)
    chamberBridge.publish([{ ...source, connected: false }])
    await row.children[0].run()
    assert.deepEqual(calls.launches, [{ id: 'finder', path: '/checkout' }, { id: 'finder', path: '/updated' }])
  } finally {
    for (const stop of stops.reverse()) stop()
    adapter.dispose()
    chamberBridge.publish([])
  }
})
