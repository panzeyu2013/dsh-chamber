import { Window } from 'happy-dom'
import * as React from 'react'

/** Mount one React tree in its own window and restore the process even on test failure. */
export async function createTestRoot(t) {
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
  const disposers = []
  let root
  t.after(async () => {
    if (root) await React.act(() => root.unmount())
    for (const dispose of disposers.reverse()) dispose()
    window.close()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.body.appendChild(document.createElement('div')))
  return { root, window, disposers, query: css => document.querySelector(css) }
}
