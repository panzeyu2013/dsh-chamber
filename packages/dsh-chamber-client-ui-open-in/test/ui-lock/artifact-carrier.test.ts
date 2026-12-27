/**
 * Artifact export uses desktop save and the Windows byte carrier when available.
 * Swift keeps the original Blob URL for drag and provides the Office preview.
 */
import { test } from 'node:test'
import { createArtifactTransfer } from '../../src/client/artifact-transfer.ts'
import { fileActionsForSource } from '../../src/client/file-action.ts'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { setPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { bindInstanceClient, releaseInstanceClient } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import {
  hasDesktopOpenInCarrier,
  resolveArtifactBridge,
  resolveOfficePreviewBridge,
  type ArtifactCarrierWindow,
  type ArtifactTransferSurface,
  type DesktopFileActions,
  type DesktopFileDrag,
  type FileSaveResult,
} from '../../src/client/artifact-bridge.ts'

function source(relative: string): string {
  return stripComments(readFileSync(new URL(relative, import.meta.url), 'utf8'))
}

const BLOB = new Blob([Uint8Array.from([1, 2, 3])], { type: 'application/pdf' })

async function captureObjectUrls<T>(
  run: () => Promise<T>,
): Promise<{ result: T; created: string[]; revoked: string[] }> {
  const created: string[] = []
  const revoked: string[] = []
  const create = URL.createObjectURL
  const revoke = URL.revokeObjectURL
  URL.createObjectURL = (blob: Blob | MediaSource): string => {
    const url = create(blob)
    created.push(url)
    return url
  }
  URL.revokeObjectURL = (url: string): void => {
    revoked.push(url)
    revoke(url)
  }
  try {
    return { result: await run(), created, revoked }
  } finally {
    URL.createObjectURL = create
    URL.revokeObjectURL = revoke
  }
}

function makeDesktop(
  overrides: {
    save?: DesktopFileActions['save']
    prepare?: DesktopFileDrag['prepare']
    cancel?: DesktopFileDrag['cancel']
    start?: DesktopFileDrag['start']
    release?: DesktopFileDrag['release']
  } = {},
): DesktopFileActions & DesktopFileDrag {
  return {
    save: overrides.save ?? (async () => ({ status: 'cancelled' })),
    readClipboardImage: async () => ({ bytes: new Uint8Array(), mediaType: '' }),
    prepare: overrides.prepare ?? (async () => 'desktop-handle'),
    cancel: overrides.cancel ?? (() => {}),
    start: overrides.start ?? (async () => true),
    release: overrides.release ?? (() => {}),
  }
}

test('Windows carrier: save uses dshDesktop.fileActions.save with a Blob URL and upstream request fields', async () => {
  const requests: Array<{ url: string; name?: string; mediaType?: string; mode: 'download' | 'saveAs' }> = []
  const desktop = makeDesktop({
    save: async request => {
      requests.push(request)
      return { status: 'saved', path: 'C:\\Users\\chamber\\report.pdf' }
    },
  })
  const bridge = resolveArtifactBridge({ dshDesktop: { fileActions: desktop, fileDrag: desktop } })
  assert.ok(bridge, 'a dshDesktop carrier without artifactTransfer still resolves')
  const result = await captureObjectUrls(() => bridge.save({ blob: BLOB, name: 'report.pdf', mode: 'saveAs' }))
  assert.deepEqual(result.result, { status: 'saved', path: 'C:\\Users\\chamber\\report.pdf' })
  assert.equal(requests.length, 1)
  assert.match(requests[0]!.url, /^blob:/u, 'save hands the carrier an object URL, never raw bytes')
  assert.equal(requests[0]!.name, 'report.pdf')
  assert.equal(requests[0]!.mode, 'saveAs')
  assert.equal(requests[0]!.mediaType, 'application/pdf')
  assert.deepEqual(result.created, [requests[0]!.url])
  assert.deepEqual(result.revoked, [requests[0]!.url], 'the Blob URL is revoked after the call settles')

  // An untyped Blob omits mediaType instead of inventing one (upstream adapter rule).
  const untyped = new Blob([Uint8Array.from([4])])
  requests.length = 0
  await bridge.save({ blob: untyped, name: 'notes.bin', mode: 'saveAs' })
  assert.equal('mediaType' in requests[0]!, false)
})

test('Windows carrier: drag prefers bytes DesktopFileSource and keeps the prepare/cancel/start/release lifecycle', async () => {
  const prepared: Array<{ source: unknown; requestId: string }> = []
  const cancelled: string[] = []
  const started: string[] = []
  const released: string[] = []
  const desktop = makeDesktop({
    prepare: async (source, requestId) => {
      prepared.push({ source, requestId })
      return 'win-handle'
    },
    cancel: requestId => {
      cancelled.push(requestId)
    },
    start: async handle => {
      started.push(handle)
      return true
    },
    release: handle => {
      released.push(handle)
    },
  })
  const bridge = resolveArtifactBridge({ dshDesktop: { fileActions: desktop, fileDrag: desktop } })
  assert.ok(bridge)
  const handle = await bridge.dragPrepare({ request: 'request-1', blob: BLOB, name: 'report.pdf' })
  assert.equal(handle, 'win-handle')
  assert.deepEqual(prepared, [
    {
      source: { kind: 'bytes', bytes: Uint8Array.from([1, 2, 3]), name: 'report.pdf', mediaType: 'application/pdf' },
      requestId: 'request-1',
    },
  ])
  await bridge.dragCancel('request-1')
  assert.deepEqual(cancelled, ['request-1'])
  assert.equal(await bridge.dragStart('win-handle'), true)
  assert.deepEqual(started, ['win-handle'])
  await bridge.dragRelease('win-handle')
  assert.deepEqual(released, ['win-handle'])

  const copy = deferred<ArrayBuffer>()
  const data = new Blob(['old'])
  data.arrayBuffer = () => copy.promise
  let active = true
  const obsolete = bridge.dragPrepare({ request: 'stale', blob: data, name: 'old' }, () => active)
  active = false
  copy.resolve(new ArrayBuffer(3))
  await assert.rejects(obsolete, { name: 'AbortError' })
  assert.equal(prepared.length, 1, 'no late IPC after a save supersedes the drag while copying')

  const unavailable = resolveArtifactBridge({
    dshDesktop: {
      fileActions: desktop,
      fileDrag: { ...desktop, prepare: async () => undefined },
    },
  })
  assert.ok(unavailable)
  await assert.rejects(
    unavailable.dragPrepare({ request: 'request-2', blob: BLOB, name: 'report.pdf' }),
    /File preparation unavailable/u,
  )
})

test('Swift carrier: artifactTransfer remains the object-URL fallback for save and drag', async () => {
  const saveRequests: Array<{ url: string; name: string; mode: 'saveAs' }> = []
  const dragRequests: Array<{ request: string; url: string; name: string }> = []
  const cancelled: string[] = []
  const released: string[] = []
  const transfer: ArtifactTransferSurface = {
    save: async request => {
      saveRequests.push(request)
      return { status: 'saved', path: '/Users/chamber/report.pdf' } satisfies FileSaveResult
    },
    dragPrepare: async request => {
      dragRequests.push(request)
      return 'swift-handle'
    },
    dragCancel: async request => {
      cancelled.push(request)
    },
    dragStart: async () => true,
    dragRelease: async handle => {
      released.push(handle)
    },
    previewOffice: async () => {},
    closeOfficePreview: async () => {},
  }
  const win: ArtifactCarrierWindow = { dshChamber: { artifactTransfer: transfer } }
  const bridge = resolveArtifactBridge(win)
  assert.ok(bridge)
  const saved = await captureObjectUrls(() => bridge.save({ blob: BLOB, name: 'report.pdf', mode: 'saveAs' }))
  assert.equal(saveRequests.length, 1)
  assert.deepEqual(
    Object.keys(saveRequests[0]!).sort(),
    ['mode', 'name', 'url'],
    'the A-bridge request keeps {url,name,mode} only',
  )
  assert.match(saveRequests[0]!.url, /^blob:/u)
  assert.deepEqual(saved.created, [saveRequests[0]!.url])
  assert.deepEqual(saved.revoked, [saveRequests[0]!.url])

  const dragged = await captureObjectUrls(() =>
    bridge.dragPrepare({ request: 'request-3', blob: BLOB, name: 'report.pdf' }),
  )
  assert.equal(dragged.result, 'swift-handle')
  assert.deepEqual(dragRequests, [
    {
      request: 'request-3',
      url: dragged.created[0],
      name: 'report.pdf',
    },
  ])
  assert.deepEqual(Object.keys(dragRequests[0]!).sort(), ['name', 'request', 'url'])
  assert.deepEqual(dragged.revoked, dragged.created, 'the drag object URL is revoked after preparation returns')
  await bridge.dragCancel('request-3')
  await bridge.dragRelease('swift-handle')
  assert.deepEqual(cancelled, ['request-3'])
  assert.deepEqual(released, ['swift-handle'])
})

test('Swift uses the original Blob for drag when both carriers are installed', async () => {
  const desktopCalls: string[] = []
  const transferCalls: string[] = []
  const desktop = makeDesktop({
    save: async () => {
      desktopCalls.push('save')
      return { status: 'saved', path: 'C:\\report.pdf' }
    },
    prepare: async () => {
      desktopCalls.push('prepare')
      return 'desktop-handle'
    },
    cancel: () => {
      desktopCalls.push('cancel')
    },
    start: async () => {
      desktopCalls.push('start')
      return true
    },
    release: () => {
      desktopCalls.push('release')
    },
  })
  const transfer: ArtifactTransferSurface = {
    save: async () => {
      transferCalls.push('save')
      return { status: 'saved', path: '/report.pdf' }
    },
    dragPrepare: async () => {
      transferCalls.push('dragPrepare')
      return 'swift-handle'
    },
    dragCancel: async () => {
      transferCalls.push('dragCancel')
    },
    dragStart: async () => {
      transferCalls.push('dragStart')
      return true
    },
    dragRelease: async () => {
      transferCalls.push('dragRelease')
    },
    previewOffice: async () => {
      transferCalls.push('previewOffice')
    },
    closeOfficePreview: async () => {
      transferCalls.push('closeOfficePreview')
    },
  }
  const bridge = resolveArtifactBridge({
    dshDesktop: { fileActions: desktop, fileDrag: desktop },
    dshChamber: { artifactTransfer: transfer },
  })
  assert.ok(bridge)
  await bridge.save({ blob: BLOB, name: 'report.pdf', mode: 'saveAs' })
  const blob = new Blob([BLOB])
  blob.arrayBuffer = async () => { throw new Error('Swift drag must keep the original Blob') }
  const { result: handle, created, revoked } = await captureObjectUrls(() =>
    bridge.dragPrepare({ request: 'request-4', blob, name: 'report.pdf' }),
  )
  assert.equal(handle, 'swift-handle')
  assert.equal(created.length, 1)
  assert.deepEqual(revoked, created)
  await bridge.dragStart(handle)
  await bridge.dragCancel('request-4')
  await bridge.dragRelease(handle)
  assert.deepEqual(desktopCalls, ['save'])
  assert.deepEqual(transferCalls, ['dragPrepare', 'dragStart', 'dragCancel', 'dragRelease'])
})

test('Swift drag cancels the pending request and revokes the original URL on a quick pointer exit', async () => {
  const desktop = makeDesktop()
  let cancelPending: (error: Error) => void
  const pending = new Promise<string>((_, reject) => { cancelPending = reject })
  let started: string | undefined
  const transfer: ArtifactTransferSurface = {
    save: async () => ({ status: 'cancelled' }),
    dragPrepare: ({ request }) => {
      started = request
      return pending
    },
    dragCancel: async request => {
      assert.equal(request, started)
      cancelPending(new Error('cancelled'))
    },
    dragStart: async () => false,
    dragRelease: async () => {},
    previewOffice: async () => {},
    closeOfficePreview: async () => {},
  }
  const bridge = resolveArtifactBridge({
    dshDesktop: { fileActions: desktop, fileDrag: desktop },
    dshChamber: { artifactTransfer: transfer },
  })
  assert.ok(bridge)
  const { created, revoked } = await captureObjectUrls(async () => {
    const request = 'pointer-exit'
    const prepared = bridge.dragPrepare({ request, blob: BLOB, name: 'report.pdf' })
    const stopped = assert.rejects(prepared, /cancelled/u)
    await bridge.dragCancel(request)
    await stopped
  })
  assert.equal(created.length, 1)
  assert.deepEqual(revoked, created)
})

test('office preview: only the Swift artifactTransfer exposes Quick Look; Electron resolves none', async () => {
  assert.equal(
    resolveOfficePreviewBridge({ dshDesktop: { fileActions: makeDesktop() } }),
    undefined,
    'Windows Electron has no preview surface and must not register a dead button',
  )
  assert.equal(resolveOfficePreviewBridge({}), undefined)
  assert.equal(
    resolveOfficePreviewBridge({ dshChamber: { artifactTransfer: { previewOffice: async () => {} } } }),
    undefined,
    'a partial transfer without closeOfficePreview cannot own a preview lifetime',
  )

  const calls: string[] = []
  const preview = resolveOfficePreviewBridge({
    dshChamber: {
      artifactTransfer: {
        previewOffice: async request => {
          calls.push('preview:' + request.name)
        },
        closeOfficePreview: async request => {
          calls.push('close:' + request)
        },
      },
    },
  })
  assert.ok(preview)
  await preview.previewOffice({ request: 'office-1', url: 'blob:office', name: 'report.docx' })
  await preview.closeOfficePreview('office-1')
  assert.deepEqual(calls, ['preview:report.docx', 'close:office-1'])
})

test('incomplete save or drag carriers resolve no artifact bridge', () => {
  assert.equal(resolveArtifactBridge(undefined), undefined)
  assert.equal(resolveArtifactBridge({}), undefined)
  const desktop = makeDesktop()
  assert.equal(
    resolveArtifactBridge({ dshDesktop: { fileActions: desktop } }),
    undefined,
    'save without drag would render a drag-enabled control that cannot prepare',
  )
  assert.equal(
    resolveArtifactBridge({ dshDesktop: { fileDrag: desktop } }),
    undefined,
    'drag without save would render a button whose primary click cannot save',
  )
})

test('desktop open-in seat registers for native shells only', () => {
  assert.equal(hasDesktopOpenInCarrier(undefined), false)
  assert.equal(hasDesktopOpenInCarrier({}), false)
  assert.equal(hasDesktopOpenInCarrier({ dshDesktop: {} }), true)
  assert.equal(hasDesktopOpenInCarrier({ dshChamber: { openIn: { open: async () => ({ ok: true }) } } }), true)
  assert.equal(hasDesktopOpenInCarrier({ dshChamber: { artifactTransfer: {} } }), true)
})

test('source lock: artifact export/remote-file-open use the adapter and never read artifactTransfer directly', () => {
  const exportSource = source('../../src/client/ArtifactExport.tsx') + source('../../src/client/artifact-transfer.ts')
  assert.match(
    exportSource,
    /resolveArtifactBridge\(/,
    'the component resolves the preferred carrier through the adapter',
  )
  assert.match(exportSource, /resolveOfficePreviewBridge\(/, 'Office preview is resolved separately from save/drag')
  assert.match(
    exportSource,
    /bridge\.dragPrepare\(\{ request: job\.request, blob, name \}, isCurrent\)/u,
    'drag preparation hands the Blob to the adapter (no page-level object URL)',
  )
  assert.match(
    exportSource,
    /bridge\.save\(\{ blob, name, mode: 'saveAs' \}\)/u,
    'save hands the Blob to the adapter (no page-level object URL)',
  )
  assert.equal(
    /artifactTransfer/u.test(exportSource),
    false,
    'ArtifactExport no longer inspects artifactTransfer directly',
  )
  assert.equal(
    /URL\.createObjectURL|URL\.revokeObjectURL/u.test(exportSource),
    false,
    'object URL ownership lives in the carrier adapter',
  )
  assert.match(
    exportSource,
    /if \(office !== undefined\) registerOfficePreview\(child, office, read, notify, t, begin\)/u,
    'preview registration is skipped when no Quick Look carrier exists',
  )
  assert.match(
    exportSource,
    /if \(bridge !== undefined\) \{[\s\S]{0,160}child\.slots\.inject\(DELIVERY_FILE_SLOT/u,
    'the export seat registers through the resolved bridge',
  )

  const remoteSource = source('../../src/client/remote-file-open.ts')
  assert.match(remoteSource, /hasDesktopOpenInCarrier\(/u, 'remote-file-open uses the shared desktop carrier check')
  assert.equal(
    /artifactTransfer/u.test(remoteSource),
    false,
    'remote-file-open no longer requires the Swift-only A-bridge',
  )
  assert.match(remoteSource, /adapter\.source\.transport !== 'ssh'/u, 'the SSH-only seat gate stays')

  const officeSource = source('../../src/client/office-preview.tsx')
  assert.match(
    officeSource,
    /typeof previewOffice !== 'function' \|\| typeof closeOfficePreview !== 'function'/u,
    'office-preview still refuses to register without both Swift preview calls',
  )
  assert.equal(/dshDesktop/u.test(officeSource), false, 'no invented upstream preview API is referenced')
})

test('renderer global.d.ts mirrors the upstream dshDesktop fileActions/fileDrag carrier types', () => {
  const types = source('../../../renderer/src/global.d.ts')
  const carrier = types.match(/export interface DshDesktopCarrier \{([\s\S]*?)\n\}/u)
  assert.ok(carrier !== null, 'DshDesktopCarrier must stay declared')
  assert.match(carrier[1], /readonly fileActions\?: DesktopFileActions/u)
  assert.match(carrier[1], /readonly fileDrag\?: DesktopFileDrag/u)
  assert.match(
    types,
    /export interface DesktopFileActions \{[\s\S]*?save\(this: void, request: \{ url: string; name\?: string; mediaType\?: string; mode: 'download' \| 'saveAs' \}\): Promise<FileSaveResult>/u,
  )
  assert.match(
    types,
    /readClipboardImage\(this: void, url: string\): Promise<\{ bytes: Uint8Array; mediaType: string \}>/u,
  )
  assert.match(
    types,
    /export interface DesktopFileDrag \{[\s\S]*?prepare\(this: void, source: DesktopFileSource, requestId: string\): Promise<string \| undefined>/u,
  )
  assert.match(
    types,
    /export type FileSaveResult =[\s\S]*?'cancelled'[\s\S]*?'requested'[\s\S]*?'saved'; readonly path: string/u,
  )
  assert.match(
    types,
    /export type DesktopFileSource = \{[\s\S]*?kind: 'bytes'; readonly bytes: Uint8Array[\s\S]*?kind: 'resource'; readonly address: string/u,
  )
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function transferHarness(begin = () => new AbortController() as AbortController | undefined) {
  const log: string[] = []
  const bytes = deferred<Blob>()
  const preparing = deferred<string>()
  const starting = deferred<boolean>()
  const state = createArtifactTransfer(begin, async signal => {
    log.push('read')
    signal.addEventListener('abort', () => log.push('abort'))
    return bytes.promise
  }, {
    async save({blob}) {
      assert.equal(blob, BLOB)
      log.push('save')
      return { status: 'saved', path: 'test' }
    },
    async dragPrepare() { log.push('prepare'); return preparing.promise },
    async dragCancel() { log.push('cancel') },
    async dragStart(handle) { log.push('start:' + handle); return starting.promise },
    async dragRelease(handle) { log.push('release:' + handle) },
  }, 'file.pdf', phase => log.push('phase:' + phase), result => log.push(result))
  return { state, log, bytes, preparing, starting }
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

test('pointer-down and successive save clicks take over one pending source read', async () => {
  const {state, log, bytes} = transferHarness()
  const ready = state.prepare()
  await flush()
  const saving = state.save()
  void state.save()
  state.leave()
  bytes.resolve(BLOB)
  await Promise.all([ready, saving])
  assert.deepEqual(log, ['phase:pending', 'read', 'phase:saving', 'save', 'saved', 'phase:idle', 'abort'])
})

test('the late handle of a superseded drag is released once without becoming ready', async () => {
  const {state, log, bytes, preparing} = transferHarness()
  bytes.resolve(BLOB)
  const pending = state.prepare()
  await flush()
  await state.save()
  preparing.resolve('late')
  await pending
  assert.deepEqual(log.filter(row => !row.startsWith('phase:')), ['read','prepare','cancel','save','saved','abort','release:late'])
  assert.equal(log.includes('phase:ready'), false)
})

test('a started drag owns its native handle until the response even after a source switch', async () => {
  const {state, log, bytes, preparing, starting} = transferHarness()
  bytes.resolve(BLOB)
  preparing.resolve('one')
  await state.prepare()
  const pending = state.start()
  void state.start()
  state.dispose()
  assert.ok(!log.includes('release:one'))
  starting.resolve(false)
  await pending
  assert.deepEqual(log.filter(row => /^(start:|release:|dragError)/u.test(row)), ['start:one', 'release:one'])
})

test('a stale read cannot save after losing paint, the link, the boot, or the exact instance client', async t => {
  const id = 'dsh-transfer'
  const proof = 'a'.repeat(64)
  const source = {id, sourceFingerprint: proof, connected: true} as ChamberServerAggregate
  t.after(() => { releaseInstanceClient(id); setPaintedSource(undefined); chamberBridge.publish([]) })
  for (const edge of ['paint','link','epoch','boot','retire']) {
    bindInstanceClient(id, proof)
    setPaintedSource(id)
    chamberBridge.publish([source])
    const lifetime = new AbortController()
    const begin = fileActionsForSource(id, proof, lifetime.signal)
    const { state, log, bytes } = transferHarness(begin)
    const pending = state.save()
    await flush()
    switch (edge) {
      case 'paint': setPaintedSource('elsewhere'); setPaintedSource(id); break
      case 'link': chamberBridge.publish([{...source,linkUp:false}]); chamberBridge.publish([source]); break
      case 'epoch': chamberBridge.publish([{...source,linkEpoch: 1}]); break
      case 'boot': lifetime.abort(); break
      case 'retire': releaseInstanceClient(id); bindInstanceClient(id, proof); break
    }
    bytes.resolve(BLOB)
    await pending
    assert.deepEqual(log, ['phase:saving','read','phase:idle','abort'], edge)
  }
})
