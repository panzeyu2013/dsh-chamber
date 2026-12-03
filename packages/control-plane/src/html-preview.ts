import { HTML_PREVIEW_PATH, HTML_PREVIEW_READY, HTML_PREVIEW_RENDERED } from '@dsh-chamber/dsh-chamber-wire/html-preview'
import type { ApiRequest, ApiResponse } from './api.ts'

// The HTTP response contains only this program. The parent supplies one document
// through the port after verifying the sending iframe. The child is opaque even
// if the endpoint is opened outside an iframe, via the response CSP sandbox.
const DOCUMENT = `<!doctype html><meta charset="utf-8"><script>
if (window.parent !== window) {
  const channel = new MessageChannel();
  const port = channel.port1;
  const reply = port.postMessage.bind(port);
  const close = port.close.bind(port);
  port.onmessage = ({ data }) => {
    port.onmessage = null;
    try {
      if (typeof data !== 'string') return;
      document.open();
      document.write(data);
      document.close();
      reply(${JSON.stringify(HTML_PREVIEW_RENDERED)});
    } finally {
      close();
    }
  };
  window.parent.postMessage(${JSON.stringify(HTML_PREVIEW_READY)}, new URL(location.href).origin, [channel.port2]);
}
</script>`

// Packed assets become Blob URLs in this document. HTTPS resources are left to
// the browser while HTTP subresources (including the application API) are out
// of the preview's source lists.
const CSP = [
  "default-src 'none'",
  "frame-ancestors 'self'",
  'sandbox allow-scripts',
  "script-src 'unsafe-inline' blob: https:",
  "style-src 'unsafe-inline' blob: https:",
  'img-src data: blob: https:',
  'font-src data: blob: https:',
  'media-src data: blob: https:',
  'connect-src https:',
  'base-uri https:',
  "form-action 'none'",
].join('; ')

/** Serve the fixed carrier, never a user-controlled HTTP response. */
export function serveHtmlDocumentPreview(req: ApiRequest, res: ApiResponse): void {
  if (req.url !== HTML_PREVIEW_PATH) {
    res.writeHead(404)
    res.end()
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' })
    res.end()
    return
  }
  res.writeHead(200, {
    'cache-control': 'no-store',
    'content-security-policy': CSP,
    'content-type': 'text/html; charset=utf-8',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'SAMEORIGIN',
  })
  res.end(req.method === 'HEAD' ? undefined : DOCUMENT)
}
