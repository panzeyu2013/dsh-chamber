import { randomBytes } from 'node:crypto'
import type { ApiResponse } from './api.ts'
import { frameSrcDirective } from './browser-frame-sources.ts'

// same-origin referrers keep same-origin form POSTs from serializing Origin as
// null. The request boundary rejects a null Origin.
const SECURITY_HEADERS = {
  'cross-origin-opener-policy': 'same-origin',
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
}

/**
 * The baseline HTTP response policy shared by static, API and proxy surfaces.
 * `htmlPreviewUrl` must already be derived from the same request's Host (the
 * page's own origin); this layer never rebuilds it from listener configuration.
 */
export function applyBrowserResponseHeaders(
  res: ApiResponse,
  frameSources: readonly string[],
  htmlPreviewUrl?: string,
): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
  const nonce = randomBytes(18).toString('base64')
  res._cspNonce = nonce
  const frames = htmlPreviewUrl === undefined ? frameSources : [...frameSources, htmlPreviewUrl]
  // The Swift shell's injected overscroll <style> relies on style-src
  // 'unsafe-inline'. The script nonce scopes inline scripts to this response.
  res.setHeader(
    'content-security-policy',
    `default-src 'self'; base-uri 'none'; object-src 'none'; ${frameSrcDirective(frames)}; frame-ancestors 'none'; form-action 'none'; script-src 'self' 'unsafe-eval' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:`,
  )
}
