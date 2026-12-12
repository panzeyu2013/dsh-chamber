import { createElement, Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  HTML_PREVIEW_META,
  HTML_PREVIEW_PATH,
  HTML_PREVIEW_READY,
  HTML_PREVIEW_RENDERED,
} from '@dsh-chamber/dsh-chamber-wire/html-preview'

export function hasHtmlDocumentPreview(): boolean {
  return document.querySelector(`meta[name="${HTML_PREVIEW_META}"]`)?.getAttribute('content') === HTML_PREVIEW_PATH
}

interface HtmlDocumentPreviewProps {
  html: string
  name: string
  title: string
  className: string
  loading: ReactNode
  failed: ReactNode
  fallback: ReactNode
}

type PreviewResult = 'ready' | 'failed'

const PREVIEW_LOAD_TIMEOUT_MS = 10_000

/** Transfer a single upstream document to this frame and dispose of the handshake. */
export function mountHtmlPreviewFrame(
  frame: HTMLIFrameElement,
  html: string,
  onResult: (result: PreviewResult) => void,
): (() => void) | undefined {
  const owner = frame.ownerDocument
  const view = owner.defaultView
  const frameWindow = frame.contentWindow
  if (view === null || frameWindow === null) {
    onResult('failed')
    return
  }
  const page = view
  let port: MessagePort | undefined
  let settled = false
  const deadline = page.performance.now() + PREVIEW_LOAD_TIMEOUT_MS
  const timeout = page.setTimeout(() => finish('failed'), PREVIEW_LOAD_TIMEOUT_MS)

  function disconnect() {
    if (settled) return
    settled = true
    page.clearTimeout(timeout)
    page.removeEventListener('message', offer)
    owner.removeEventListener('visibilitychange', checkDeadline)
    if (port !== undefined) {
      port.onmessage = null
      port.onmessageerror = null
      port.close()
      port = undefined
    }
  }

  function finish(result: PreviewResult) {
    if (settled) return
    disconnect()
    onResult(result)
  }

  function checkDeadline() {
    // A hidden WKWebView can defer the timer past its deadline.
    if (owner.visibilityState === 'visible' && page.performance.now() >= deadline) finish('failed')
  }

  function offer(event: MessageEvent) {
    if (settled || event.source !== frameWindow || event.origin !== 'null' || event.data !== HTML_PREVIEW_READY) return
    const [offeredPort] = event.ports
    if (event.ports.length !== 1 || offeredPort === undefined) return
    page.removeEventListener('message', offer)
    port = offeredPort
    port.onmessage = ({ data }) => {
      if (data === HTML_PREVIEW_RENDERED) finish('ready')
    }
    port.onmessageerror = () => finish('failed')
    try {
      port.postMessage(html)
    } catch {
      finish('failed')
    }
  }

  page.addEventListener('message', offer)
  owner.addEventListener('visibilitychange', checkDeadline)
  // Root-relative on purpose: the carrier derives its postMessage targetOrigin
  // from its own location and its response requires the embedding origin
  // (frame-ancestors 'self' / XFO); an absolute listener address loses READY.
  frame.src = HTML_PREVIEW_PATH
  return () => {
    disconnect()
    frame.removeAttribute('src')
  }
}

/** Receives the existing upstream HTML package from one mounted document tab. */
export function HtmlDocumentPreview({
  html,
  name,
  title,
  className,
  loading,
  failed,
  fallback,
}: HtmlDocumentPreviewProps) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [status, setStatus] = useState<'loading' | PreviewResult>('loading')

  useEffect(() => {
    const frame = frameRef.current
    if (frame !== null) return mountHtmlPreviewFrame(frame, html, setStatus)
  }, [html])

  if (status === 'failed') return createElement(Fragment, null, failed, fallback)
  const iframe = createElement('iframe', {
    ref: frameRef,
    name,
    title,
    className,
    sandbox: 'allow-scripts',
    style: status === 'loading' ? { display: 'none' } : undefined,
    'data-html-preview': true,
  })
  return createElement(Fragment, null, status === 'loading' && loading, iframe)
}
