// Run the production dropdown, selection callback and source readiness gate in
// React DOM. Only style/icon rendering and the outer panel layout are replaced.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { Window } from 'happy-dom'
import * as React from 'react'
import * as selector from '../../../dsh-chamber-client-ui-settings-bridge/src/client/server-selector.ts'
import * as faces from '../../../dsh-chamber-client-ui-settings-bridge/src/client/settings-source-face.ts'

const { transformSync } = createRequire(createRequire(import.meta.url).resolve('vite'))('esbuild')
const source = readFileSync(
  new URL('../../../dsh-chamber-client-ui-settings-bridge/src/client/SettingsShell.tsx', import.meta.url),
  'utf8',
)
function between(start, end) {
  const from = source.indexOf(start),
    to = source.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, start)
  return source.slice(from, to)
}

async function mount(t) {
  const window = new Window()
  const globals = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, globals)
  let cleanup = async () => {}
  t.after(async () => {
    await cleanup()
    window.close()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  const { createRoot } = await import('react-dom/client')
  const { createPortal } = await import('react-dom')
  const { useState, useEffect, useLayoutEffect, useCallback, useRef, useId, useSyncExternalStore } = React
  const deps = {
    useState,
    useEffect,
    useLayoutEffect,
    useCallback,
    useRef,
    useId,
    useSyncExternalStore,
    ...faces,
    ...selector,
    React,
    createPortal,
    css: {},
    clsx: () => '',
    IconChevronDownOutlineRegular: () => null,
  }
  const component = `
    ${between('function ServerDropdown(', 'function SettingsPanel(')}
    function Harness({servers}) {
      const [selectedId,setSelectedId]=useState('a')
      const selected=servers.find(row=>row.id===selectedId)
      ${between('useSyncExternalStore(subscribeSettingsSourceFaces, settingsSourceFaceRevision)', 'const close = useCallback(')}
      return <><ServerDropdown servers={servers} selectedId={selectedId} chamberInstanceId="a" t={key=>key} onSelect={selectServer}/>
        <output>{selectedId}/{usableFace?.slots.label ?? 'loading'}</output></>
    }`
  const { code } = transformSync(component, { loader: 'tsx', target: 'es2022' })
  const Harness = Function(...Object.keys(deps), code + '\nreturn Harness')(...Object.values(deps))
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const query = css => document.querySelector(css)
  const disposers = []
  const publish = (id, sourceFingerprint, label) => {
    disposers.push(faces.publishSettingsSourceRuntime(id, { sourceFingerprint, slots: { label } }))
    disposers.push(faces.publishSettingsSourceSeats(id, {}))
  }
  const rows = [
    { id: 'a', sourceFingerprint: 'a1', label: 'Alpha', connected: true },
    { id: 'b', sourceFingerprint: 'b2', label: 'Beta', connected: true },
  ]
  publish('a', 'a1', 'initial')
  publish('b', 'b1', 'stale')
  cleanup = async () => {
    await React.act(() => root.unmount())
    for (const dispose of disposers.reverse()) dispose()
  }
  await React.act(() => root.render(React.createElement(Harness, { servers: rows })))
  return { query, publish, trigger: query('[aria-haspopup="listbox"]'), window }
}

test('source switch keeps the new identity during late publications and restores focus after click or Escape', async t => {
  const { query, publish, trigger, window } = await mount(t)
  const text = () => query('output').textContent
  assert.equal(text(), 'a/initial')
  await React.act(() => trigger.click())
  assert.equal(document.activeElement, query('input'))
  const option = query('[role="option"][aria-label^="Beta"]')
  const down = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true })
  option.dispatchEvent(down)
  assert.equal(down.defaultPrevented, true)
  await React.act(() => option.click())
  assert.equal(query('[role="listbox"]'), null)
  assert.equal(document.activeElement, trigger)
  assert.equal(text(), 'b/loading', 'a stale b1 publication must not render for b2')
  await React.act(() => publish('b', 'b2', 'active'))
  assert.equal(text(), 'b/active')
  await React.act(async () => {
    await Promise.resolve()
    publish('a', 'a1', 'late')
  })
  assert.equal(text(), 'b/active')
  await React.act(() => trigger.click())
  const press = key =>
    document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key }))
  await React.act(() => {
    press('ArrowDown')
  })
  assert.equal(document.activeElement.getAttribute('role'), 'option')
  await React.act(() => {
    press('Escape')
  })
  assert.equal(query('[role="listbox"]'), null)
  assert.equal(document.activeElement, trigger)
  assert.equal(text(), 'b/active')
})
