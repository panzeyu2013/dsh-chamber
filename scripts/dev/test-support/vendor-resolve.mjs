import { registerHooks } from 'node:module'

/** Resolve test doubles and source-only packages relative to the registering module. */
export function createVendorResolve(entries, baseUrl) {
  const targets = new Map()
  for (const [specifier, relative] of entries) targets.set(specifier, new URL(relative, baseUrl).href)
  /** @type {import('node:module').ResolveHookSync} */
  return function resolve(specifier, context, nextResolve) {
    const url = targets.get(specifier)
    return url === undefined ? nextResolve(specifier, context) : { url, shortCircuit: true }
  }
}

/** Each test file has its own process. Synchronous hooks avoid a separate loader thread. */
export function registerVendor(baseUrl, entries) {
  return registerHooks({ resolve: createVendorResolve(entries, baseUrl) })
}
