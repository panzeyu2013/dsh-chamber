// Mount the production inventory, actions and projections. Only desktop IPC,
// HTTP responses and the host's modal/button presentation are controlled here.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { createTestRoot } from '../support/react-root.mjs'

const require = createRequire(import.meta.url)
const { buildSync } = createRequire(require.resolve('vite'))('esbuild')
const { outputFiles } = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL('../../../dsh-chamber-client-ui-settings-connections/src/client/PluginDialog.tsx', import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  format: 'cjs',
  target: 'es2022',
  jsx: 'automatic',
  packages: 'external',
  external: ['*.css'],
})
const h = React.createElement
const primitives = {
  IconRefreshOutlineRegular: () => null,
  Button: ({ children, disabled, onClick }) => h('button', { disabled, onClick }, children),
  Modal: ({ children, footer, title, onClose }) =>
    h('section', null, title, children, footer, h('button', { onClick: onClose }, 'close')),
}
const compiled = { exports: {} }
Function(
  'module',
  'require',
  outputFiles[0].text,
)(compiled, name => {
  if (name.endsWith('.css')) return {}
  if (name === 'clsx') return () => ''
  if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return primitives
  return require(name)
})
const { PluginDialog } = compiled.exports
const { acquireHttpBudget, readHttpBudgetStats } = require('@dsh-chamber/dsh-chamber-client-core/http-budget')

function rpc(entries) {
  return Response.json({ type: 'server-response', rpcId: 'test', result: { ok: true, value: { entries } } })
}
const live = name => rpc([{ entryId: 'one', moduleName: name, enabled: true, fiberPhase: 'active' }])
const manifest = (name, packages = []) => ({
  ok: true,
  manifest: {
    profileExists: true,
    dependencies: { [name]: '1' },
    chamber: { ok: true, packages },
    rows: [{ name, protected: false, role: 'third-party', spec: '1', version: '1' }],
  },
})
async function mount(t) {
  const { root, window, query } = await createTestRoot(t)
  const calls = []
  const read = (op, id, signal) => {
    const job = Promise.withResolvers()
    signal?.throwIfAborted()
    signal?.addEventListener('abort', () => job.reject(signal.reason), { once: true })
    calls.push({ op, id, signal, ...job })
    return job.promise
  }
  window.dshChamber = {
    desktopSsh: {
      local_plugin_list: () => read('local'),
      plugin_list: id => read('ssh', id),
      restart_service: id => read('restart', id),
    },
  }
  t.mock.method(globalThis, 'fetch', async (url, { signal }) =>
    read(String(url).split('/').at(-1), String(url), signal),
  )
  const checks = []
  const render = (owner, kind = 'ssh', state) =>
    React.act(() => {
      const spec = {
        id: 'a',
        kind: kind === 'gateway' ? 'gateway' : 'dsh',
        label: owner,
        statusOwner: owner,
        sourceFingerprint: 'a'.repeat(64),
      }
      root.render(
        h(
          React.StrictMode,
          null,
          h(PluginDialog, {
            key: owner,
            t: key => key,
            target: kind === 'local' ? { kind } : { kind, spec },
            ownsTarget: () => true,
            onRecheckDiagnostic: () => checks.push(owner),
            onClose: () => root.render(null),
            diagnostic: state ? { state } : undefined,
          }),
        ),
      )
    })
  const requests = op => calls.filter(call => call.op === op)
  const last = op => requests(op).at(-1)
  const button = name => [...document.querySelectorAll('button')].find(el => el.textContent === name)
  const click = name => React.act(() => button(name).click())
  return { requests, last, checks, render, click, button, text: () => query('section')?.textContent }
}

test('SSH paints before the local profile, re-probes on phase change, and cancels superseded live reads', async t => {
  const { requests, last, render, text, click } = await mount(t)
  await render('first')
  assert.equal(requests('local').length, 1)
  assert.equal(requests('ssh').length, 1)
  assert.equal(last('ssh').id, 'a')
  const stale = last('list')
  assert.ok(stale, text())
  assert.match(stale.id, /dsh-a.*pluginInventory\/list/)
  const initial = last('graph')
  await React.act(async () => last('ssh').resolve(manifest('example')))
  assert.match(text(), /example/)
  assert.doesNotMatch(text(), /thirdPartyLiveActive/)
  await render('first', 'ssh', 'ok')
  assert.equal(requests('list').length, 1)
  assert.equal(initial.signal.aborted, true)
  await React.act(async () => {
    last('graph').resolve(rpc([{ id: '@deepseek-ai/dsh-client-ui-plugin-manager' }]))
    initial.resolve(rpc([]))
  })
  assert.match(text(), /pluginsOfficialPageHint/)
  assert.doesNotMatch(text(), /pluginsOfficialPageUnsupported/)
  await click('pluginsRefresh')
  assert.equal(stale.signal.aborted, true)
  await React.act(async () => {
    last('list').resolve(live('example'))
    last('ssh').resolve(manifest('example'))
    last('local').resolve({ ok: false, error: 'offline' })
    stale.resolve(rpc([]))
  })
  assert.match(text(), /thirdPartyLiveActive/)
  assert.match(text(), /pluginsStartLocalFirst/)
  await click('close')
  assert.equal(last('graph').signal.aborted, true)
})

test('a double restart sends once and its late receipt cannot refresh a replacement with the same id', async t => {
  const { last, requests, render, button, checks, text, click } = await mount(t)
  await render('old')
  await React.act(async () =>
    last('ssh').resolve(
      manifest('before', [
        { insertId: 'host', name: 'host', installed: true, patched: true, live: false, version: '1' },
      ]),
    ),
  )
  const restart = button('restartApplyInPanel')
  await React.act(() => {
    restart.click()
    restart.click()
  })
  assert.equal(requests('restart').length, 1)
  await click('close')
  assert.match(text(), /before/)
  await render('new')
  await React.act(async () => last('ssh').resolve(manifest('after')))
  await React.act(async () => last('restart').resolve({ ok: true }))
  assert.equal(requests('ssh').length, 2)
  assert.deepEqual(checks, [])
  assert.match(text(), /after/)
  assert.doesNotMatch(text(), /before/)
})

test('HTTP refresh failure keeps only the current connection snapshot and renders the failure once', async t => {
  const { last, render, text, click, checks } = await mount(t)
  await render('first', 'http', 'graph-unreachable')
  assert.deepEqual(checks, ['first'])
  assert.ok(last('list'), text())
  await React.act(async () => {
    last('list').resolve(live('example'))
    last('graph').resolve(rpc([]))
  })
  assert.match(text(), /pluginsOfficialPageUnsupported/)
  assert.doesNotMatch(text(), /pluginsOfficialPageHint/)
  await click('pluginsRefresh')
  await React.act(async () => {
    last('list').reject(new Error('offline'))
    last('graph').reject(new Error('offline'))
  })
  assert.doesNotMatch(text(), /pluginsOfficialPageUnsupported|pluginsOfficialPageHint/)
  assert.match(text(), /example/)
  assert.equal(document.querySelectorAll('[role=alert]').length, 1)
  await render('second', 'http')
  assert.doesNotMatch(text(), /example/)
  assert.equal(document.querySelectorAll('[role=alert]').length, 0)
})

test('gateway reads retire together when switching to local and a late manifest stays with its source', async t => {
  const { last, requests, render, text } = await mount(t)
  await render('remote', 'gateway')
  const oldLocal = last('local')
  // Proxy REST and loader RPCs for this gateway share its per-source cap.
  const stats = readHttpBudgetStats()
  assert.equal(stats.inflight, 2)
  assert.equal(stats.queued, 2)
  const old = [last('installed'), last('list')]
  for (const call of old) {
    assert.match(call.id, /gateway-a\//)
    assert.equal(call.signal.aborted, false)
  }
  const peer = await acquireHttpBudget({
    sourceId: 'dsh-peer',
    lane: 'foreground',
    kind: 'unary',
    queueDeadlineAt: Date.now() + 500,
  })
  assert.equal(peer.kind, 'granted')
  peer.slot.release()
  await render('desktop', 'local')
  assert.ok(old.every(call => call.signal.aborted))
  assert.equal(readHttpBudgetStats().queued, 0)
  assert.equal(requests('installed').length, 1)
  assert.equal(requests('plugins').length, 0)
  assert.equal(requests('ssh').length, 0)
  assert.match(last('list').id, /local\/api\/pluginInventory\/list/)
  await React.act(async () => {
    const ready = manifest('selected')
    last('local').resolve({
      ...ready,
      manifest: { ...ready.manifest, clientLines: ['selected'], bundles: [], unsyncable: [] },
    })
    last('list').resolve(live('selected'))
    oldLocal.resolve({ ok: false, error: 'previous instance' })
  })
  assert.match(text(), /selected.*pluginsCatClient.*thirdPartyLiveActive/)
  assert.doesNotMatch(text(), /previous instance/)
})
