// Exercise the production hooks and JSX with real React scheduling and controlled transports.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import * as React from 'react'
import { scheduleRead } from '../../../dsh-chamber-client-ui-settings-connections/src/client/connection-read.ts'
import { createTestRoot } from '../support/react-root.mjs'

const { transformSync } = createRequire(createRequire(import.meta.url).resolve('vite'))('esbuild')
const source = readFileSync(
  new URL('../../../dsh-chamber-client-ui-settings-connections/src/client/ConnectionLogs.tsx', import.meta.url), 'utf8',
)
const { code } = transformSync(source, { loader: 'tsx', format: 'cjs', target: 'es2022' })
const h = React.createElement
const view = { id: 'a', label: 'Alpha', sourceFingerprint:'a'.repeat(64) }

async function mount(t) {
  const { root, window, query } = await createTestRoot(t)
  const calls = []
  const read = (...args) => {
    const deferred = Promise.withResolvers()
    calls.push({ args, ...deferred })
    return deferred.promise
  }
  window.dshChamber = { desktopSsh: { logs: read, logs_clear: id => read('clear', id) } }
  const deps = {
    react: React,
    clsx: () => '',
    '@deepseek-ai/dsh-client-ui-primitives/client': {
      IconChevronDownOutlineRegular: () => null,
      IconRefreshOutlineRegular: () => null,
      Button: ({ children, disabled, onClick }) => h('button', { disabled, onClick }, children),
      Modal: ({ children, footer, title }) => h('section', null, title, children, footer),
    },
    './connection-read.ts': { scheduleRead },
    './control-plane.ts': { cp: { gatewayHostLogs: read, hostLogs: read } },
    './error-text.ts': { errorMessage: error => error.message },
    './connection-helpers.ts': { formatTime: String },
    './ConnectionsSection.module.css': {},
  }
  const module = { exports: {} }
  Function('module', 'require', 'React', code)(module, name => deps[name], React)
  const { LocalHostLogs, ConnectionLogsDialog } = module.exports
  const render = kind => React.act(() => {
    const props = { t: key => key, onClose: () => root.render(null) }
    const child = kind === 'local' ? h(LocalHostLogs, props)
      : h(ConnectionLogsDialog, { ...props, target: { spec:view, kind }, key: kind })
    root.render(h(React.StrictMode, null, child))
  })
  const button = name => [...document.querySelectorAll('button')].find(el => el.textContent === name)
  return { calls, render, query, button, click: name => React.act(() => button(name).click()) }
}

test('log dialogs isolate late reads, loading and clear confirmation on reopening the same id', async t => {
  const { calls, render, query, button, click } = await mount(t)
  await render('connection')
  await click('close')
  await render('connection')
  assert.deepEqual(calls.map(c => c.args), [['a'], ['a']])
  await React.act(async () => { calls[0].resolve([{ ts: 0, level: 'warn', message: 'retired' }]) })
  assert.equal(button('logsRefresh').disabled, true)
  assert.doesNotMatch(query('section').textContent, /retired/)
  await React.act(async () => { calls[1].resolve([{ ts: 1, level: 'info', message: 'fresh' }]) })
  assert.match(query('section').textContent, /fresh/)
  await click('logsClear')
  assert.equal(calls.length, 2)
  await click('logsClearConfirm')
  assert.deepEqual(calls[2].args, ['clear', 'a'])
  await React.act(async () => { calls[2].resolve(true) })
  assert.match(query('section').textContent, /logsEmpty/)
  await render('gateway')
  assert.equal(button('logsClear'), undefined)
  assert.deepEqual(calls[3].args.slice(0,3), ['a', 200, 0])
  assert.equal(calls[3].args[3].expectedFingerprint, view.sourceFingerprint)
  await React.act(async () => { calls[3].reject(new Error('gateway unavailable')) })
  assert.equal(query('[role="alert"]').textContent, 'gateway unavailable')
  await click('logsRefresh')
  await React.act(async () => { calls[4].resolve({ lines: [{ ts: 3, stream: 'stderr', line: 'gateway output' }] }) })
  assert.match(query('section').textContent, /gateway output/)
})

test('local logs load on demand, coalesce reads and keep the page across collapse', async t => {
  const { calls, render, query } = await mount(t)
  await render('local')
  assert.equal(calls.length, 0)
  const toggle = () => React.act(() => query('[aria-expanded]').click())
  await toggle()
  await toggle()
  await toggle()
  assert.deepEqual(calls.map(c => c.args.slice(0,2)), [[200, 0]])
  await React.act(async () => { calls[0].resolve({ lines: [{ ts: 1, stream: 'stdout', line: 'local output' }], truncated: true }) })
  await toggle()
  await toggle()
  assert.equal(calls.length, 1)
  assert.match(document.body.textContent, /logsTruncated.*local output/)
})

test('switching away from gateway logs releases its HTTP request even if the host never answers', async t => {
  const { calls, render } = await mount(t)
  await render('gateway')
  assert.equal(calls.length,1)
  const {signal} = calls[0].args[3]
  assert.equal(signal.aborted,false)
  await render('connection')
  assert.equal(signal.aborted,true)
  assert.equal(calls.length,2)
})
