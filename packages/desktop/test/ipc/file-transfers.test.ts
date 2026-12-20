import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { BrowserWindow, IpcMainInvokeEvent, NativeImage, Session } from 'electron'
import { createFileTransfers } from '../../electron/file-transfers.ts'
import { IDLE_DRAG_FILE_RETENTION_MS } from '../../file-drag-files.ts'
import { DESKTOP_FILE_CHANNELS } from '../../file-transfer-channels.ts'
import { createTrustedIpc } from '../../renderer-trust.ts'

const source = 'https://example.invalid/sample.txt'
const request = { url: source, name: 'sample.txt', mode: 'download' }

function setup(t: TestContext, getFileIcon: Electron.App['getFileIcon'] = async () => ({}) as NativeImage) {
  const root = mkdtempSync(join(tmpdir(), 'chamber-transfers-'))
  const handlers = new Map<string, Parameters<Electron.IpcMain['handle']>[1]>()
  const session = new EventEmitter()
  const revealed: string[] = []
  const dragged: string[] = []
  const urls: string[] = []
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    downloadURL: (url: string) => urls.push(url),
    startDrag: ({ file }: { file: string }) => dragged.push(file),
  })
  const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false })
  const transfers = createFileTransfers({
    app: { getPath: () => root, getFileIcon },
    ipcMain: {
      handle: (channel, listener) => {
        assert.ok(!handlers.has(channel))
        handlers.set(channel, listener)
      },
      removeHandler: channel => {
        handlers.delete(channel)
      },
    },
    shell: {
      showItemInFolder: path => {
        revealed.push(path)
      },
    },
    getMainWindow: () => win as unknown as BrowserWindow,
    getLocalHost: () => null,
  })
  t.after(async () => {
    await transfers.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const trusted = createTrustedIpc({ isTrustedSender: event => event.sender === contents, isQuitting: () => false })
  // Recreating the window must not duplicate IPC or session listeners.
  for (let i = 0; i < 2; i++) {
    transfers.install(trusted, 'http://127.0.0.1:17500')
    transfers.installDownloadGate(session as unknown as Session)
  }
  assert.equal(session.listenerCount('will-download'), 1)
  function invoke(channel: keyof typeof DESKTOP_FILE_CHANNELS, ...args: unknown[]) {
    const handler = handlers.get(DESKTOP_FILE_CHANNELS[channel])
    assert.ok(handler, channel)
    return handler({ sender: contents } as unknown as IpcMainInvokeEvent, ...args)
  }
  function download(url: string, sender: unknown = contents) {
    const state = { path: '', prevented: false, cancelled: false, dialog: '' }
    const item = Object.assign(new EventEmitter(), {
      getURLChain: () => [url],
      getURL: () => url,
      getFilename: () => 'sample.txt',
      getMimeType: () => 'text/plain',
      cancel: () => {
        state.cancelled = true
      },
      getSavePath: () => state.path,
      setSavePath: (path: string) => {
        state.path = path
      },
      setSaveDialogOptions: ({ defaultPath }: { defaultPath: string }) => {
        state.dialog = defaultPath
      },
    })
    session.emit(
      'will-download',
      {
        preventDefault: () => {
          state.prevented = true
        },
      },
      item,
      sender,
    )
    return { state, done: (status: string) => item.emit('done', {}, status) }
  }
  return { root, handlers, contents, revealed, dragged, urls, transfers, invoke, download }
}

test('native file IPC rejects foreign senders and binds each download to one item and one document', async t => {
  const { root, handlers, revealed, urls, transfers, invoke, download } = setup(t)
  assert.deepEqual([...handlers.keys()].sort(), Object.values(DESKTOP_FILE_CHANNELS).sort())
  for (const handler of handlers.values()) {
    assert.throws(() => handler({ sender: {} } as IpcMainInvokeEvent, request), { code: 'ipc_sender_forbidden' })
  }
  const result = invoke('fileSave', request)
  assert.equal(urls.length, 1)
  const url = urls[0]!
  assert.match(url, /#dsh-download=/)
  assert.ok(download(url, {}).state.prevented)
  const original = download(url)
  const duplicate = download(url)
  assert.ok(duplicate.state.prevented && duplicate.state.cancelled)
  const path = join(root, request.name)
  assert.equal(original.state.path, path)
  assert.ok(existsSync(path))
  assert.throws(() => invoke('fileReveal', path), /not available/)
  writeFileSync(path, 'saved')
  original.done('completed')
  assert.deepEqual(await result, { status: 'saved', path })
  invoke('fileReveal', path)
  assert.deepEqual(revealed, [path])
  assert.ok(download(url).state.prevented)
  transfers.retireDocument()
  assert.throws(() => invoke('fileReveal', path), /not available/)
  assert.equal(readFileSync(path, 'utf8'), 'saved')
})

test('navigation cancels a pending save and releases its reserved file only after the download closes', async t => {
  const { urls, contents, invoke, download } = setup(t)
  const result = invoke('fileSave', request)
  const item = download(urls[0]!)
  contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  assert.equal(item.state.cancelled, false)
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  assert.deepEqual(await result, { status: 'cancelled' })
  assert.ok(item.state.cancelled && existsSync(item.state.path))
  assert.equal(contents.listenerCount('did-start-navigation'), 0)
  item.done('cancelled')
  assert.equal(existsSync(item.state.path), false)
})

test('late completion after renderer loss cannot grant file access to a replacement document', async t => {
  const { root, urls, transfers, invoke, download } = setup(t)
  const result = invoke('fileSave', { ...request, mode: 'saveAs' })
  const item = download(urls[0]!)
  assert.equal(item.state.dialog, join(root, request.name))
  item.state.path = join(root, 'chosen.txt')
  writeFileSync(item.state.path, 'keep')
  transfers.retireDocument()
  item.done('completed')
  assert.deepEqual(await result, { status: 'cancelled' })
  assert.throws(() => invoke('fileReveal', item.state.path), /not available/)
  assert.equal(readFileSync(item.state.path, 'utf8'), 'keep')
})

test('ordinary page downloads reject guests and unsafe schemes and reserve unique paths without reveal rights', t => {
  const { root, invoke, download } = setup(t)
  assert.ok(download(source, {}).state.prevented)
  assert.ok(download('file:///private').state.prevented)
  assert.ok(download('data:text/plain,content').state.prevented)
  const existing = join(root, request.name)
  writeFileSync(existing, 'keep')
  const item = download(source)
  assert.equal(item.state.prevented, false)
  assert.equal(item.state.path, join(root, 'sample (1).txt'))
  assert.ok(existsSync(item.state.path))
  item.done('interrupted')
  assert.equal(existsSync(item.state.path), false)
  assert.equal(readFileSync(existing, 'utf8'), 'keep')
  const blob = download('blob:https://example.invalid/blob')
  blob.done('completed')
  assert.ok(existsSync(blob.state.path))
  assert.throws(() => invoke('fileReveal', blob.state.path), /not available/)
})

test('retiring a document revokes unused drags without deleting a file already handed to the OS', async t => {
  const { transfers, invoke, dragged } = setup(t)
  const bytes = { kind: 'bytes', mediaType: 'text/plain', name: request.name, bytes: Uint8Array.of(65) }
  const delivered = await invoke('fileDragPrepare', bytes, 'delivered')
  const unused = await invoke('fileDragPrepare', bytes, 'unused')
  assert.equal(invoke('fileDragStart', delivered), true)
  transfers.retireDocument()
  assert.equal(invoke('fileDragStart', unused), false)
  assert.equal(dragged.length, 1)
  assert.equal(readFileSync(dragged[0]!, 'utf8'), 'A')
})

test('the next document can reuse the request ID while the retired preparation settles', async t => {
  const { transfers, invoke } = setup(t)
  const bytes = { kind: 'bytes', mediaType: 'text/plain', name: request.name, bytes: Uint8Array.of(65) }
  const previous = invoke('fileDragPrepare', bytes, 'shared')
  transfers.retireDocument()
  const current = invoke('fileDragPrepare', bytes, 'shared')
  await Promise.all([
    assert.rejects(previous, /cancelled|closed/),
    current.then((handle: string) => assert.equal(invoke('fileDragStart', handle), true)),
  ])
})

test('a slow icon lookup cannot revive a drag that expired while it was waiting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { invoke } = setup(t, async () => {
    t.mock.timers.tick(IDLE_DRAG_FILE_RETENTION_MS)
    return {} as NativeImage
  })
  const pending = invoke(
    'fileDragPrepare',
    { kind: 'bytes', mediaType: 'text/plain', bytes: Uint8Array.of(65) },
    'slow',
  )
  await assert.rejects(pending, /expired|closed/)
})

test('renderer loss aborts pending clipboard downloads even without a navigation event', async t => {
  const { transfers, invoke } = setup(t)
  let signal: AbortSignal | undefined
  t.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
    signal = options.signal ?? undefined
    return new Response('late image')
  })
  const pending = invoke('clipboardImageRead', source)
  transfers.retireDocument()
  await assert.rejects(pending, /cancelled|closed/)
  assert.ok(signal?.aborted)
})

test('drag handles are single-use and quit removes handlers, cancels pending work and cleans temporary files', async t => {
  const { handlers, dragged, transfers, invoke } = setup(t)
  const bytes = { kind: 'bytes', mediaType: 'text/plain', name: request.name, bytes: Uint8Array.of(65) }
  const handle = await invoke('fileDragPrepare', bytes, 'first')
  assert.equal(invoke('fileDragStart', handle), true)
  assert.equal(readFileSync(dragged[0]!, 'utf8'), 'A')
  assert.equal(invoke('fileDragStart', handle), false)
  const pending = invoke('fileDragPrepare', bytes, 'second')
  invoke('fileDragCancel', 'second')
  await assert.rejects(pending, /cancelled/)
  const saving = invoke('fileSave', request)
  await transfers.dispose()
  assert.deepEqual(await saving, { status: 'cancelled' })
  assert.equal(handlers.size, 0)
  assert.equal(existsSync(dragged[0]!), false)
})
