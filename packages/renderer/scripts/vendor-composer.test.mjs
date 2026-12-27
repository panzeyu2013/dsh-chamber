import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ModelWrites, orderSerializedPrompt, capturePrompt } from '../src/composer/model-order.ts'
import { watchTargetEditor } from '../src/composer/target-editor.ts'
import { NewSessionDraft } from '../src/composer/new-session-draft.ts'
import { applyVendorPatches } from './vendor-patches.mjs'
import { CHAMBER_SOURCE_ALIASES, resolveVendorSource } from './vendor-source-resolution.mjs'

const requireFromRenderer = createRequire(new URL('../package.json', import.meta.url))
const esbuild = createRequire(requireFromRenderer.resolve('vite'))('esbuild')
const vendor = fileURLToPath(new URL('../../../vendor/harness-packages/@deepseek-ai/', import.meta.url))
const conversation = vendor + 'dsh-client-ui-conversation/src/client/'
const FILES = { inputFacade: conversation + 'input/facade.ts' }

// Run the real editor, projections, submission machine, and persistence hooks. Headless
// Lexical needs no rendered quote or reference decorators for these transactions.
async function loadInputShell() {
  const result = await esbuild.build({
    entryPoints: [FILES.inputFacade],
    platform: 'browser',
    format: 'cjs',
    bundle: true,
    write: false,
    logLevel: 'silent',
    loader: { '.module.css': 'empty' },
    jsx: 'automatic',
    plugins: [
      {
        name: 'headless-composer',
        setup(build) {
          build.onLoad({ filter: /input\/facade\.ts$/u }, ({ path }) => {
            const raw = readFileSync(path, 'utf8')
            return { contents: applyVendorPatches(path, raw).code, loader: 'ts' }
          })
          build.onResolve({ filter: /^@dsh-chamber\/renderer\//u }, ({ path }) => ({
            path: CHAMBER_SOURCE_ALIASES[path],
          }))
          build.onResolve({ filter: /^@deepseek-ai\//u }, ({ path }) => {
            if (path === '@deepseek-ai/dsh-client-ui-primitives/client') return { path, namespace: 'decorators' }
            const source = resolveVendorSource(path)
            if (source) return { path: source }
          })
          build.onLoad({ filter: /.*/, namespace: 'decorators' }, () => ({
            contents: 'export const QuotePreview = null, ReferenceIconRegular = null, formatQuoteText = x => x',
          }))
        },
      },
    ],
  })
  const mod = {}
  new Function('module', 'require', result.outputFiles[0].text)(mod, requireFromRenderer)
  return mod.exports.SessionInputShell
}

const SessionInputShell = await loadInputShell()
function editor(t, send, deps = {}) {
  const shell = new SessionInputShell({ actx: {}, defaultSink: send, commandAttachments: {}, ...deps })
  t.after(() => shell.dispose())
  return shell
}

function patched(path) {
  return applyVendorPatches(path, readFileSync(path, 'utf8')).code
}

// Exercise the private send path including beginSubmission, the paint yield, abandonment
// and the actual prompt boundary. Host observations and the frame clock are controlled.
function live() {
  const subscribers = new Set()
  let current = {}
  return {
    subscribers,
    replace(next) {
      current = next
      for (const listener of subscribers) listener()
    },
    generation: {
      getSnapshot: () => current,
      subscribe(fn) {
        subscribers.add(fn)
        return () => subscribers.delete(fn)
      },
    },
  }
}

const connected = live()
function sender(nextPaint, connection = connected) {
  const service = patched(conversation + 'service.ts')
  const from = service.indexOf('  async sendSession(')
  const until = service.indexOf('\n  }', from)
  assert.ok(from > 0 && until > from)
  const body = service.slice(from, until + 4)
  const code = esbuild.transformSync(`class Send { ${body} }`, { loader: 'ts' }).code
  const Send = new Function('capturePrompt', 'nextPaint', code + '\nreturn Send')(capturePrompt, nextPaint)
  const send = new Send()
  send.ctx = { get: () => connection }
  send.resolveDraftAttachments = () => []
  send.fileUploads = { getSnapshot: () => ({}) }
  return send
}

function binding() {
  const calls = []
  const session = {
    sessionId: 'same',
    beginSubmission({ text }) {
      calls.push('echo ' + text)
      return {
        requestId: 'id',
        abandon() {
          calls.push('abandon')
        },
      }
    },
    async prompt(content, mode, signal, requestId) {
      assert.equal(requestId, 'id')
      calls.push('wire ' + content[0].text)
      return { ok: true }
    },
  }
  return { session, calls }
}

test('model picker closes at choice, projects pending effort, and cannot close a reopened menu on ACK', () => {
  const ui = patched(vendor + 'dsh-client-ui-model-selection/src/client/ModelSelect.tsx')
  assert.match(ui, /current: snapshot\.pending/)
  assert.match(ui, /closeAfterSelection\(\)\s+void select\(selection\)\.then\(settleSelection\)/)
  const settle = ui.slice(ui.indexOf('const settleSelection'), ui.indexOf('const submit ='))
  assert.match(settle, /setToast\(/)
  assert.doesNotMatch(settle, /closeAfterSelection|\.focus\(/)
  const input = patched(conversation + 'skeleton/InputBar.tsx')
  assert.match(input, /const editable = live && !locked && \(!machineBusy \|\| chamberTyping === true\)/)
})

test('prompt is echoed locally while only the selected binding waits for its model', async () => {
  const writes = new ModelWrites()
  const selection = Promise.withResolvers()
  const first = binding()
  const second = binding()
  const api = sender(async () => {})
  const change = writes.select(first.session, connected, () => selection.promise)
  const waiting = api.sendSession(first.session, 'one', [], 'queue')
  await api.sendSession(second.session, 'two', [], 'queue')
  assert.deepEqual(first.calls, ['echo one'])
  assert.deepEqual(second.calls, ['echo two', 'wire two'])
  selection.resolve({ ok: true })
  await Promise.all([waiting, change])
  assert.deepEqual(first.calls, ['echo one', 'wire one'])
  assert.equal(capturePrompt(first.session, connected).waiting, false)
})

test('model refusal before paint, reset before or after ACK, supersession and abort all abandon the local echo', async () => {
  for (const cause of ['refused', 'reset', 'reset-after-ack', 'superseded', 'abort', 'disconnect']) {
    const writes = new ModelWrites()
    const selection = Promise.withResolvers()
    const paint = Promise.withResolvers()
    const signal = new AbortController()
    const { session, calls } = binding()
    const change = writes.select(session, connected, () => selection.promise)
    const waiting = assert.rejects(
      sender(() => paint.promise).sendSession(session, 'draft', [], 'queue', signal.signal),
    )
    if (cause === 'refused' || cause === 'reset-after-ack') {
      selection.resolve({ ok: cause !== 'refused' })
      await change
    }
    if (cause === 'disconnect') {
      selection.reject(new Error('transport'))
      await assert.rejects(change)
    }
    paint.resolve()
    await Promise.resolve()
    if (cause.startsWith('reset')) writes.reset()
    if (cause === 'abort') signal.abort()
    if (cause === 'superseded') {
      const replacement = writes.select(session, connected, async () => ({ ok: true }))
      selection.resolve({ ok: true })
      await replacement
    }
    await waiting
    assert.deepEqual(calls, ['echo draft', 'abandon'], cause)
    selection.resolve({ ok: true })
    await change.catch(() => {})
  }
})

test('typing during a pending send uses the real Lexical draft without allowing a second send', async t => {
  const receipt = Promise.withResolvers()
  const calls = []
  const saved = []
  let accept
  const shell = editor(t, (text, ids, mode, signal, onAccept) => {
    calls.push(text)
    accept = onAccept
    return receipt.promise
  })
  shell.bindDraftPersistence(draft => saved.push(draft.text))
  shell.setDraft('first')
  shell.submit('queue')
  assert.equal(shell.snapshot.phase, 'sending')
  assert.equal(shell.snapshot.chamberTyping, true)
  assert.equal(shell.snapshot.draft, '')
  assert.equal(saved.at(-1), 'first')
  shell.setDraft('下一条')
  shell.submit('queue')
  assert.deepEqual(calls, ['first'])
  accept()
  assert.equal(shell.snapshot.phase, 'plain')
  assert.equal(shell.snapshot.draft, '下一条')
  assert.equal(saved.at(-1), '下一条')
  receipt.reject(new Error('lost receipt'))
  await Promise.resolve()
  assert.equal(shell.snapshot.chamberUnconfirmed, undefined)
  assert.equal(shell.snapshot.draft, '下一条')
})

test('refusal restores untouched draft, never splices failed text into another message or a composition', async t => {
  for (const next of ['', 'another draft', 'composing']) {
    const receipt = Promise.withResolvers()
    const shell = editor(t, () => receipt.promise)
    shell.setDraft('first')
    shell.submit('queue')
    if (next === 'composing') shell.editor.isComposing = () => true
    else if (next) shell.setDraft(next)
    receipt.resolve({ kind: 'error' })
    await Promise.resolve()
    assert.equal(shell.snapshot.phase, 'plain')
    assert.equal(shell.snapshot.draft, next === 'composing' ? '' : next || 'first')
    if (next) {
      assert.equal(shell.snapshot.chamberUnconfirmed.text, 'first')
      shell.snapshot.chamberUnconfirmed.dismiss()
    }
    assert.equal(shell.snapshot.chamberUnconfirmed, undefined)
  }
})

test('attachments and slash messages keep their original transaction and clear only after success', async t => {
  for (const text of ['/message', 'image']) {
    const receipt = Promise.withResolvers()
    const shell = editor(t, () => receipt.promise)
    shell.setDraft(text)
    if (text === 'image') assert.ok(shell.addAttachments(['attachment']))
    shell.submit('queue')
    assert.equal(shell.snapshot.chamberTyping, undefined)
    assert.equal(shell.snapshot.draft, text)
    receipt.resolve({ kind: 'success' })
    await Promise.resolve()
    assert.equal(shell.snapshot.draft, '')
    assert.deepEqual(shell.snapshot.attachmentIds, [])
  }
})

test('only the matching open can initialize a new session, including text composed across the handoff', async () => {
  const store = new NewSessionDraft()
  const creation = new AbortController()
  const open = new AbortController()
  const target = { sourceId: 'ssh', fingerprint: 'a', label: 'work', navigation: creation.signal }
  store.begin(target)
  store.edit('你', true, store.snapshot().editorId)
  creation.abort()
  store.opening(creation.signal, 'ssh', 'a', open.signal)
  await Promise.resolve()
  store.opened(open.signal, 'host-returned')
  assert.equal(
    store.transfer(() => assert.fail('composition pending')),
    false,
  )
  store.edit('你好', false, store.snapshot().editorId)
  const calls = []
  assert.equal(
    store.transfer((owner, id, text) => {
      calls.push([owner.sourceId, owner.fingerprint, id, text])
      return true
    }),
    true,
  )
  assert.deepEqual(calls, [['ssh', 'a', 'host-returned', '你好']])
  assert.equal(store.snapshot(), null)
  assert.equal(
    store.transfer(() => assert.fail('duplicate transfer')),
    false,
  )
})

test('switch, replacement, failed open and occupied editor keep a copy and cannot route it elsewhere', async () => {
  for (const cause of ['switch', 'replaced', 'failed', 'occupied']) {
    const store = new NewSessionDraft()
    const creation = new AbortController()
    const open = new AbortController()
    const initial = { sourceId: 'ssh', fingerprint: 'a', label: 'work', navigation: creation.signal }
    store.begin(initial)
    store.edit('keep', false, store.snapshot().editorId)
    creation.abort()
    if (cause !== 'switch') store.opening(creation.signal, 'ssh', cause === 'replaced' ? 'b' : 'a', open.signal)
    if (cause === 'failed') open.abort()
    await Promise.resolve()
    store.opened(open.signal, 'real')
    assert.equal(
      store.transfer(() => {
        assert.equal(cause, 'occupied')
        return false
      }),
      false,
    )
    assert.equal(store.snapshot().phase, 'preserved')
    store.begin({ ...initial, sourceId: 'other', navigation: new AbortController().signal })
    assert.equal(store.snapshot().sourceId, 'ssh')
    store.dismiss()
    assert.equal(store.snapshot(), null)
  }
})

test('slow reference serialization and empty resume cannot outlive a refused or invalidated selection', async t => {
  for (const cause of ['reference', 'empty', 'reset-after-ack']) {
    const empty = cause === 'empty'
    const write = new ModelWrites()
    const model = Promise.withResolvers()
    const codec = Promise.withResolvers()
    const session = {}
    const attempt = write.select(session, connected, () => model.promise)
    const calls = []
    const shell = editor(
      t,
      async text => {
        calls.push(text)
        return { kind: 'success' }
      },
      {
        chamberOrderPrompt: (prompt, signal) => orderSerializedPrompt(session, prompt, signal, connected),
        inputTriggers: () => ({
          track() {},
          lexicon: { getSnapshot: () => new Map(), subscribe: () => () => {} },
          serializeReference: () => codec.promise,
        }),
      },
    )
    if (!empty) {
      shell.setDraft('@res')
      assert.ok(
        shell.insertReference(
          { source: 'reference', ref: 'item', label: 'item', clipboardText: '@item' },
          { start: 0, end: 4, draftRev: shell.snapshot.draftRev },
        ),
      )
    }
    const original = shell.snapshot.draft
    shell.submit('queue', 'click', empty)
    assert.equal(shell.snapshot.phase, 'sending')
    model.resolve({ ok: cause === 'reset-after-ack' })
    await attempt
    if (cause === 'reset-after-ack') {
      await new Promise(resolve => setImmediate(resolve))
      write.reset()
    }
    codec.resolve('serialized')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [])
    assert.equal(shell.snapshot.phase, 'plain')
    assert.equal(shell.snapshot.draft, original)
  }
})

test('Lexical key-command commit happens before the next draft, without waiting on a slow RPC', async t => {
  const receipt = Promise.withResolvers()
  const shell = editor(t, () => receipt.promise)
  shell.setDraft('input')
  shell.editor.update(() => shell.submit('queue', 'enter'), { discrete: true })
  await Promise.resolve()
  assert.equal(shell.snapshot.chamberTyping, true)
  assert.equal(shell.snapshot.draft, '')
  shell.paste('second')
  receipt.resolve({ kind: 'success' })
  await Promise.resolve()
  assert.equal(shell.snapshot.draft, 'second')
})

test('a dispatch is not a usable editor: require a visible, interactive target with matching session', async t => {
  const { Window } = await import('happy-dom')
  const win = new Window()
  const previous = globalThis.MutationObserver
  globalThis.MutationObserver = win.MutationObserver
  t.after(() => {
    globalThis.MutationObserver = previous
    win.close()
  })
  const root = win.document.createElement('div')
  win.document.body.append(root)
  root.innerHTML =
    '<main data-conversation-content data-conversation-variant="main" data-conversation-session="old"><div data-composer-seat><div contenteditable="true" data-composer-input></div></div></main>'
  const ready = []
  const stop = watchTargetEditor(
    root,
    'new',
    editor => ready.push(editor),
    () => assert.fail('timeout'),
  )
  t.after(stop)
  const flush = () => win.happyDOM.waitUntilComplete()
  const body = root.firstElementChild
  root.setAttribute('data-chamber-shell-ready', '')
  await flush()
  assert.deepEqual(ready, [])
  body.setAttribute('inert', '')
  body.setAttribute('data-conversation-session', 'new')
  await flush()
  assert.deepEqual(ready, [])
  body.removeAttribute('inert')
  await flush()
  assert.equal(ready.length, 1)
  assert.equal(ready[0], body.querySelector('[data-composer-input]'))
  body.setAttribute('hidden', '')
  body.removeAttribute('hidden')
  await flush()
  assert.equal(ready.length, 1)
})

test('a reset after successful serialization still stops the actual wire send across the paint yield', async () => {
  const writes = new ModelWrites()
  const { session, calls } = binding()
  const signal = new AbortController().signal
  const change = writes.select(session, connected, async () => ({ ok: true }))
  const prepared = orderSerializedPrompt(session, Promise.resolve('item'), signal, connected)
  await change
  const paint = Promise.withResolvers()
  const sending = sender(() => paint.promise).sendSession(session, await prepared, [], 'queue', signal)
  writes.reset()
  paint.resolve()
  await assert.rejects(sending)
  assert.deepEqual(calls, ['echo item', 'abandon'])
})

test('plain and serialized prompts retain their original generation and model across every yield', async () => {
  for (const cause of ['replace', 'lost', 'down', 'selection', 'reference', 'resume']) {
    const connection = live()
    const { session, calls } = binding()
    const paint = Promise.withResolvers()
    const signal = new AbortController().signal
    if (cause === 'down') connection.replace(undefined)
    if (cause === 'reference' || cause === 'resume') {
      const prompt = orderSerializedPrompt(
        session,
        cause === 'reference' ? Promise.resolve('text') : '',
        signal,
        connection,
      )
      connection.replace({})
      if (cause === 'reference') await assert.rejects(prompt, { name: 'AbortError' })
      else assert.throws(() => capturePrompt(session, connection, signal).assertCurrent(), { name: 'AbortError' })
      continue
    }
    const pending = sender(() => paint.promise, connection).sendSession(session, 'text', [], 'queue', signal)
    if (cause === 'selection') await new ModelWrites().select(session, connection, async () => ({ ok: true }))
    else connection.replace(cause === 'lost' ? undefined : {})
    paint.resolve()
    await assert.rejects(pending)
    assert.deepEqual(calls, ['echo text', 'abandon'], cause)
    assert.equal(connection.subscribers.size, 0)
  }
})

test('loss releases a model waiter immediately, and a late ACK cannot authorize a replay', async () => {
  const connection = live()
  const { session, calls } = binding()
  const result = Promise.withResolvers()
  const change = new ModelWrites().select(session, connection, () => result.promise)
  const pending = sender(async () => {}, connection).sendSession(session, 'draft', [], 'queue')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(connection.subscribers.size, 1)
  connection.replace(undefined)
  connection.replace({})
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(connection.subscribers.size, 0)
  result.resolve({ ok: true })
  await change
  assert.deepEqual(calls, ['echo draft', 'abandon'])
})

test('only the same live creation adopts typing, stale composition and dismiss callbacks do nothing', () => {
  const store = new NewSessionDraft()
  const first = new AbortController()
  const target = { sourceId: 'ssh', fingerprint: 'same', operation: Symbol(), label: 'workspace' }
  store.begin({ ...target, navigation: first.signal })
  const { editorId } = store.snapshot()
  store.edit('work', true, editorId)
  first.abort()
  const next = new AbortController()
  store.begin({ ...target, navigation: next.signal })
  assert.equal(store.snapshot().editorId, editorId)
  store.edit('workspace', false, editorId)
  store.retire(new Set(['ssh']))
  assert.equal(store.snapshot().preservedText, 'workspace')
  store.dismiss()
  const replacement = new AbortController()
  store.begin({ ...target, navigation: replacement.signal, operation: Symbol() })
  store.edit('old', false, editorId)
  store.dismiss(editorId)
  assert.notEqual(store.snapshot().editorId, editorId)
  store.end(replacement.signal)
  assert.equal(store.snapshot(), null)
})

test('a workspace receipt and then a repeated session click retain the same editor', () => {
  const store = new NewSessionDraft()
  const first = new AbortController()
  const workspace = { sourceId: 'a', fingerprint: 'f', label: 'a', navigation: first.signal, operation: Symbol() }
  store.begin(workspace)
  const { editorId } = store.snapshot()
  store.edit('new workspace', false, editorId)
  const session = { ...workspace, operation: Symbol() }
  store.begin(session)
  first.abort()
  const navigation = new AbortController().signal
  store.begin({ ...session, navigation })
  store.opened(navigation, 'server-id')
  assert.equal(store.snapshot().editorId, editorId)
  assert.ok(store.transfer((_, id, text) => id === 'server-id' && text === 'new workspace'))
})

test('model writes serialize per binding, skip superseded queued choices and order a dependent prompt', async () => {
  const writes = new ModelWrites()
  const connection = live()
  const { session, calls } = binding()
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const record = (name, result) => () => {
    calls.push(name)
    return result
  }
  const a = writes.select(session, connection, record('a', first.promise))
  const b = writes.select(session, connection, async () => assert.fail('obsolete model'))
  const c = writes.select(session, connection, record('c', second.promise))
  const sent = sender(async () => {}, connection).sendSession(session, 'msg', [], 'queue')
  await writes.select({}, connection, record('independent', Promise.resolve({ ok: true })))
  assert.equal(await b, undefined)
  assert.deepEqual(calls, ['a', 'echo msg', 'independent'])
  first.resolve({ ok: true })
  await a
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['a', 'echo msg', 'independent', 'c'])
  second.resolve({ ok: true })
  await Promise.all([c, sent])
  assert.equal(calls.at(-1), 'wire msg')
  assert.equal(connection.subscribers.size, 0)
})

test('a disconnected model queue cannot dispatch on a new generation or hold up a new selection', async () => {
  const writes = new ModelWrites()
  const connection = live()
  const session = {}
  const first = Promise.withResolvers()
  const old = writes.select(session, connection, () => first.promise)
  const queued = writes.select(session, connection, async () => assert.fail('must not replay'))
  connection.replace(undefined)
  assert.equal(await queued, undefined)
  writes.reset()
  connection.replace({})
  assert.deepEqual(await writes.select(session, connection, async () => ({ ok: true })), { ok: true })
  first.resolve({ ok: true })
  assert.equal(await old, undefined)
  assert.equal(connection.subscribers.size, 0)
})

test('a reopened model picker accepts a new model and effort while the first choice is pending', async t => {
  const { Window } = await import('happy-dom')
  const window = new Window()
  const { document } = window
  const globals = { window, document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const React = requireFromRenderer('react')
  const { createRoot } = requireFromRenderer('react-dom/client')
  // Render the pinned TSX with plain decoration slots. Keep its own hooks, option
  // handlers, focus, keyboard and real model/effort button disabled states.
  const ui = patched(vendor + 'dsh-client-ui-model-selection/src/client/ModelSelect.tsx')
  const component = esbuild.transformSync(ui, { loader: 'tsx', format: 'cjs', jsx: 'automatic' })
  const module = {}
  const slots = {
    MenuSurface: 'div', MenuGroup: 'div', observeStickyMenuGroups: () => undefined,
    StateDot: () => null, IconChevronDownOutlineRegular: () => null, IconDataOutlineRegular: () => null,
    IconChevronRightOutlineRegular: () => null, IconCheckOutlineRegular: () => null,
  }
  new Function('module', 'require', component.code)(module, path => {
    if (path.endsWith('ui-primitives/client')) return slots
    if (path.endsWith('.module.css')) return {}
    if (path.endsWith('provider-order.ts')) return { pickerGroups: groups => groups }
    if (path.endsWith('text-search')) return { TextSearchIndex: class {
      constructor(rows) { this.search = () => rows }
    } }
    return requireFromRenderer(path)
  })
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const selected = []
  const reasoning = { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] }
  const snapshot = {
    groups: [{ id: 'p', name: 'Provider', models: ['A', 'B'].map(id => ({ id, name: id, reasoning })) }],
    current: { provider: 'p', model: 'A' }, pending: { provider: 'p', model: 'B' },
    failures: [], status: 'selecting', error: null,
  }
  const props = {
    available: true, locked: false, directory: { subscribe: () => () => {}, getSnapshot: () => snapshot },
    load() {}, async select(value) { selected.push(value); return { ok: true } },
    t: key => key, renderSlot: (_name, _params, options) => options?.fallback ?? null,
    useMobile: () => false, useProjection: () => false, useDocumentPortal: () => React.Fragment,
  }
  const click = element => React.act(async () => { element.click() })
  try {
    await React.act(async () => root.render(React.createElement(module.exports.ModelSelect, props)))
    const trigger = document.querySelector('[data-chamber-model-trigger]')
    assert.equal(trigger.getAttribute('aria-busy'), 'true')
    for (const [pane, index] of [[1, 1], [0, 0]]) {
      await click(trigger)
      await click(document.querySelectorAll('[role="menuitem"]')[pane])
      const option = document.querySelectorAll('[role="menuitemradio"]')[index]
      assert.equal(option.disabled, false)
      await click(option)
      assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    }
    assert.deepEqual(selected, [{ provider: 'p', model: 'B', reasoningEffort: 'high' }, { provider: 'p', model: 'A' }])
  } finally {
    await React.act(async () => root.unmount())
    window.close()
  }
})
