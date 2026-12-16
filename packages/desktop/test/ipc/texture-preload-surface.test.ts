/**
 * Windows Electron shared-texture preload surface + runtime client export tests.
 *
 * The sandboxed preload build is a self-contained CJS file: createSharedTextureClientExport
 * is inlined in preload.cts (no runtime relative imports) and dshDesktop.textures is the
 * Electron-only carrier member. This test locks the channel literals against the main-side
 * single source and upstream DESKTOP_IPC, checks that dshChamber.sharedTexture stays absent
 * (Swift-only overlay contract), and executes the extracted preload client block with a
 * stripped-type wrapper plus fake electron sharedTexture/ipcRenderer.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { SHARED_TEXTURE_CHANNELS } from '../../electron/shared-texture/channels.ts'

const ROOT = join(import.meta.dirname, '..', '..', '..', '..')
const preload = readFileSync(join(ROOT, 'packages', 'desktop', 'electron', 'preload.cts'), 'utf8')
const main = readFileSync(join(ROOT, 'packages', 'desktop', 'electron', 'main.ts'), 'utf8')
const wiring = readFileSync(join(ROOT, 'packages', 'desktop', 'electron', 'shared-texture', 'wiring.ts'), 'utf8')
const shim = readFileSync(
  join(ROOT, 'macos', 'Sources', 'DSHChamber', 'Resources', 'bridge-shim.js'),
  'utf8',
)
const upstreamIpc = readFileSync(
  join(ROOT, 'vendor', 'harness-checkout', 'apps', 'desktop', 'src', 'ipc.ts'),
  'utf8',
)

function preloadLiteralTable(name: string): Record<string, string> {
  const block = preload.match(new RegExp('const ' + name + ' = \\{([\\s\\S]*?)\\n\\} as const;'))
  assert.ok(block !== null, 'preload.cts must declare ' + name)
  const table: Record<string, string> = {}
  for (const line of block[1].split('\n')) {
    const row = /^ {2}([a-zA-Z_]+): '([^']+)',$/.exec(line)
    if (row !== null) table[row[1]] = row[2]
  }
  return table
}

interface FakeIpc {
  listeners: Map<string, (event: unknown, value: unknown) => void>
  sent: Array<{ channel: string; args: unknown[] }>
  on(channel: string, listener: (event: unknown, value: unknown) => void): unknown
  send(channel: string, ...args: unknown[]): void
}

function makeIpc(): FakeIpc {
  const listeners = new Map<string, (event: unknown, value: unknown) => void>()
  const sent: Array<{ channel: string; args: unknown[] }> = []
  return {
    listeners,
    sent,
    on(channel, listener) { listeners.set(channel, listener); return undefined },
    send(channel, ...args) { sent.push({ channel, args }) },
  }
}

interface FakeImportedState {
  releaseCalls: number
  frameCloseCalls: number
  tokenThrows: boolean
}

function makeImported(options?: { tokenThrows?: boolean }): {
  imported: unknown
  state: FakeImportedState
} {
  const state: FakeImportedState = { releaseCalls: 0, frameCloseCalls: 0, tokenThrows: options?.tokenThrows === true }
  const imported = {
    getFrameCreationSyncToken: () => {
      if (state.tokenThrows) throw new Error('token failed')
      return { syncToken: 'renderer-sync' }
    },
    getVideoFrame: () => ({ close: () => { state.frameCloseCalls++ } }),
    release: (callback?: () => void) => { state.releaseCalls++; callback?.() },
  }
  return { imported, state }
}

function makeSharedTexture() {
  const state = {
    finishCalls: [] as unknown[],
    error: undefined as Error | undefined,
    next: (): unknown => makeImported().imported,
  }
  return {
    state,
    api: {
      subtle: {
        finishTransferSharedTexture: (transfer: unknown) => {
          state.finishCalls.push(transfer)
          if (state.error !== undefined) throw state.error
          return state.next()
        },
      },
    },
  }
}

interface ClientLease {
  frame: { close(): void }
  metadata: unknown
  release(): void
}

interface ClientExport {
  onFrame(listener: (lease: ClientLease) => void): () => void
}

type ClientFactory = (ipc: FakeIpc) => ClientExport

function loadPreloadClient(sharedTexture: unknown): ClientFactory {
  const table = preload.match(/const DESKTOP_SHARED_TEXTURE_CHANNELS = \{[\s\S]*?\n\} as const;/)
  assert.ok(table !== null, 'preload.cts must declare DESKTOP_SHARED_TEXTURE_CHANNELS')
  const start = preload.indexOf('function isSharedTextureRecord')
  const end = preload.indexOf('/** Expose the upstream desktop carrier', start)
  assert.ok(start !== -1 && end > start, 'preload.cts must keep the inlined shared-texture client block')
  const source = table[0] + '\n' + preload.slice(start, end)
  const stripped = stripTypeScriptTypes(source, { mode: 'strip' }).replace(/\bexport\s+/g, '')
  const factory = new Function(
    'sharedTexture',
    stripped + '\nreturn createSharedTextureClientExport;',
  ) as (sharedTexture: unknown) => ClientFactory
  return factory(sharedTexture)
}

const VALID_TRANSFER = {
  transfer: 'opaque-transfer',
  syncToken: 'main-sync',
  pixelFormat: 'bgra',
  timestamp: 1,
  codedSize: { width: 16, height: 16 },
  visibleRect: { x: 0, y: 0, width: 16, height: 16 },
}

test('shared-texture channels lock preload literals to the main source and upstream DESKTOP_IPC', () => {
  assert.deepEqual(preloadLiteralTable('DESKTOP_SHARED_TEXTURE_CHANNELS'), { ...SHARED_TEXTURE_CHANNELS })
  for (const [key, value] of Object.entries(SHARED_TEXTURE_CHANNELS)) {
    assert.ok(upstreamIpc.includes(`${key}: '${value}'`), `upstream DESKTOP_IPC.${key} must stay ${value}`)
  }
  // The sandboxed preload keeps the client self-contained: no runtime relative import.
  assert.match(preload, /import type \{ SharedTextureClientExport, SharedTextureLease \} from '\.\/shared-texture\/types\.ts';/)
  assert.equal(/^import\s+(?!type\b)[^\n]*shared-texture/m.test(preload), false)
  assert.equal(/require\(['"]\.\/shared-texture/m.test(preload), false)
  // Inlined client export + dshDesktop.textures carrier member.
  assert.equal((preload.match(/textures: createSharedTextureClientExport\(ipcRenderer\),/g) ?? []).length, 1)
  assert.match(preload, /finishTransferSharedTexture\(message\.transfer\)/)
  assert.match(preload, /DESKTOP_SHARED_TEXTURE_CHANNELS\.sharedTextureImported/)
  assert.match(preload, /DESKTOP_SHARED_TEXTURE_CHANNELS\.sharedTextureReleased/)
  // Main reports channels use the main-side constants and trusted sender gate.
  assert.match(wiring, /ipcMain\.on\(SHARED_TEXTURE_CHANNELS\.sharedTextureImported/)
  assert.match(wiring, /ipcMain\.on\(SHARED_TEXTURE_CHANNELS\.sharedTextureReleased/)
  assert.match(main, /sharedTextureRuntime\?\.registerRendererIpc\(isTrustedSender\);/)
})

test('Windows Electron does not expose dshChamber.sharedTexture; Swift shim has no dshDesktop.textures', () => {
  const chamberBlocks = [...preload.matchAll(/contextBridge\.exposeInMainWorld\('dshChamber', \{([\s\S]*?)\n    \}\);/g)]
  assert.equal(chamberBlocks.length, 2, 'both dshChamber expose branches stay present')
  for (const block of chamberBlocks) {
    assert.equal(/\bsharedTexture\b/.test(block[1]), false, 'dshChamber must not expose the Swift-only sharedTexture bridge')
  }
  const shimCarrier = shim.match(/var dshDesktopApi = \{([\s\S]*?)\n  \}/)
  assert.ok(shimCarrier !== null, 'bridge-shim.js must keep dshDesktopApi')
  assert.equal(/\btextures\s*:/.test(shimCarrier[1]), false, 'dshDesktop.textures is Electron-only')
  // Shared contract mirror: the renderer carrier declares dshDesktop.textures optional so the
  // Swift shim (which omits it) still satisfies the type while Electron preload provides it.
  const rendererTypes = readFileSync(join(ROOT, 'packages', 'renderer', 'src', 'global.d.ts'), 'utf8')
  const carrier = rendererTypes.match(/export interface DshDesktopCarrier \{([\s\S]*?)\n\}/)
  assert.ok(carrier !== null, 'global.d.ts must keep DshDesktopCarrier')
  assert.match(carrier[1], /readonly textures\?: \{[\s\S]*?onFrame\(listener: \(lease: \{ readonly metadata: unknown; readonly frame: VideoFrame; release\(\): void \}\) => void\): \(\) => void/)
  // Swift probes its native peer. Electron mounts the scoped session with upstream frame forwarding.
  const shell = readFileSync(join(ROOT, 'packages', 'renderer', 'src', 'shell.ts'), 'utf8')
  const adapter = readFileSync(join(ROOT, 'packages', 'renderer', 'src', 'shared-texture.ts'), 'utf8')
  assert.match(shell, /window\.dshChamber\?\.sharedTexture/)
  assert.match(adapter, /return bridge \? followPeer\(ctx, bridge, cast, mount\) : mount\(ctx\)/)
})

test('preload shared-texture client consumes transfers, reports import/release and refuses invalid input', () => {
  const shared = makeSharedTexture()
  const create = loadPreloadClient(shared.api)
  const ipc = makeIpc()
  const client = create(ipc)
  const emit = (value: unknown): void => { ipc.listeners.get(SHARED_TEXTURE_CHANNELS.sharedTexture)?.(null, value) }

  // No consumer: refused before import.
  emit({ id: 1, transfer: VALID_TRANSFER, metadata: '' })
  assert.deepEqual(ipc.sent, [{ channel: SHARED_TEXTURE_CHANNELS.sharedTextureImported, args: [1, { error: 'Shared textures have no consumer' }] }])
  assert.equal(shared.state.finishCalls.length, 0)
  ipc.sent.length = 0

  // Consumer registration, delivery, release report (idempotent release).
  const leases: ClientLease[] = []
  const dispose = client.onFrame(lease => { leases.push(lease) })
  assert.throws(() => client.onFrame(() => {}), /already have a consumer/)
  const made = makeImported()
  shared.state.next = () => made.imported
  emit({ id: 2, transfer: VALID_TRANSFER, metadata: '{"k":"v"}' })
  assert.deepEqual(shared.state.finishCalls, [VALID_TRANSFER])
  assert.deepEqual(ipc.sent, [{ channel: SHARED_TEXTURE_CHANNELS.sharedTextureImported, args: [2, { syncToken: 'renderer-sync' }] }])
  assert.equal(leases.length, 1)
  assert.deepEqual(leases[0]!.metadata, { k: 'v' })
  ipc.sent.length = 0
  leases[0]!.release()
  leases[0]!.release()
  assert.equal(made.state.frameCloseCalls, 1, 'the VideoFrame is closed once')
  assert.equal(made.state.releaseCalls, 1, 'the Electron import releases once')
  assert.deepEqual(ipc.sent, [{ channel: SHARED_TEXTURE_CHANNELS.sharedTextureReleased, args: [2] }])
  ipc.sent.length = 0

  // Empty metadata parses as null; malformed metadata is refused before import.
  shared.state.next = () => makeImported().imported
  emit({ id: 3, transfer: VALID_TRANSFER, metadata: '' })
  assert.deepEqual(leases[1]!.metadata, null)
  leases[1]!.release()
  ipc.sent.length = 0
  const finishBefore = shared.state.finishCalls.length
  emit({ id: 4, transfer: VALID_TRANSFER, metadata: '{not json' })
  assert.deepEqual(ipc.sent, [{ channel: SHARED_TEXTURE_CHANNELS.sharedTextureImported, args: [4, { error: 'Shared-texture metadata is not valid JSON' }] }])
  assert.equal(shared.state.finishCalls.length, finishBefore)
  ipc.sent.length = 0

  // Invalid transfer payload and missing identifier.
  emit({ id: 5, transfer: { transfer: 'x' }, metadata: '' })
  assert.deepEqual(ipc.sent, [{ channel: SHARED_TEXTURE_CHANNELS.sharedTextureImported, args: [5, { error: 'Invalid shared-texture transfer' }] }])
  ipc.sent.length = 0
  const originalError = console.error
  const logged: unknown[][] = []
  console.error = (...args: unknown[]) => { logged.push(args) }
  try { emit({ transfer: VALID_TRANSFER, metadata: '' }) } finally { console.error = originalError }
  assert.equal(ipc.sent.length, 0, 'a transfer without an identifier cannot be answered')
  assert.equal(logged.length, 1)

  // Import failure: report error. Token failure after import: invalidated + release.
  shared.state.error = new Error('import failed')
  emit({ id: 6, transfer: VALID_TRANSFER, metadata: '' })
  assert.deepEqual(ipc.sent, [{ channel: SHARED_TEXTURE_CHANNELS.sharedTextureImported, args: [6, { error: 'import failed' }] }])
  ipc.sent.length = 0
  shared.state.error = undefined
  const tokenFail = makeImported({ tokenThrows: true })
  shared.state.next = () => tokenFail.imported
  emit({ id: 7, transfer: VALID_TRANSFER, metadata: '' })
  assert.deepEqual(ipc.sent, [{ channel: SHARED_TEXTURE_CHANNELS.sharedTextureImported, args: [7, { error: 'token failed', invalidated: true }] }])
  assert.equal(tokenFail.state.releaseCalls, 1)
  ipc.sent.length = 0

  // Disposing the registered consumer makes later transfers consumerless again.
  dispose()
  emit({ id: 9, transfer: VALID_TRANSFER, metadata: '' })
  assert.deepEqual(ipc.sent, [{ channel: SHARED_TEXTURE_CHANNELS.sharedTextureImported, args: [9, { error: 'Shared textures have no consumer' }] }])
  ipc.sent.length = 0

  // A throwing consumer releases the import and propagates.
  const throwing = makeImported()
  shared.state.next = () => throwing.imported
  const disposeThrow = client.onFrame(() => { throw new Error('consumer failed') })
  assert.throws(() => emit({ id: 8, transfer: VALID_TRANSFER, metadata: '' }), /consumer failed/)
  assert.equal(throwing.state.releaseCalls, 1)
  assert.deepEqual(ipc.sent, [{ channel: SHARED_TEXTURE_CHANNELS.sharedTextureImported, args: [8, { syncToken: 'renderer-sync' }] }, { channel: SHARED_TEXTURE_CHANNELS.sharedTextureReleased, args: [8] }])
  disposeThrow()
})

test('preload shared-texture disposer keeps a replacement consumer and forwards JSON metadata values', () => {
  const shared = makeSharedTexture()
  const create = loadPreloadClient(shared.api)
  const ipc = makeIpc()
  const client = create(ipc)
  const emit = (value: unknown): void => { ipc.listeners.get(SHARED_TEXTURE_CHANNELS.sharedTexture)?.(null, value) }
  const first: unknown[] = []
  const disposeFirst = client.onFrame(lease => { first.push(lease.metadata); lease.release() })
  disposeFirst()
  const second: unknown[] = []
  shared.state.next = () => makeImported().imported
  client.onFrame(lease => { second.push(lease.metadata); lease.release() })
  // Disposing the old consumer after registering the replacement must leave the replacement in place.
  disposeFirst()
  for (const metadata of ['null', '{"k":1}', '[1,"two"]', '"text"', '0']) {
    emit({ id: 20, transfer: VALID_TRANSFER, metadata })
  }
  assert.deepEqual(first, [])
  assert.deepEqual(second, [null, { k: 1 }, [1, 'two'], 'text', 0])
})
