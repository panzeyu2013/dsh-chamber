/** Scope each pending preview to its frame, readiness acknowledgment and deadline. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  HTML_PREVIEW_PATH, HTML_PREVIEW_READY, HTML_PREVIEW_RENDERED,
} from '@dsh-chamber/dsh-chamber-wire/html-preview'
import { mountHtmlPreviewFrame } from '../../src/html-document-preview.ts'

const HTML = '<!doctype html><p>Workspace preview</p>'

function channel() {
  const sent: string[] = []
  const port = {
    sent, closes: 0,
    onmessage: null as ((message: { data: unknown }) => void) | null,
    onmessageerror: null as (() => void) | null,
    postMessage(html: string) { sent.push(html) },
    close() { port.closes++ },
  }
  return port
}

function fixture() {
  let now = 0
  let timer: (() => void) | undefined
  const page = Object.assign(new EventTarget(), {
    performance: { now: () => now },
    setTimeout(callback: () => void, delay: number) {
      assert.equal(delay, 10_000)
      timer = callback
      return 1
    },
    clearTimeout() { timer = undefined },
  })
  const owner = Object.assign(new EventTarget(), { defaultView: page, visibilityState: 'visible' })
  const frame = {
    contentWindow: {},
    ownerDocument: owner,
    src: '',
    removeAttribute(attribute: string) {
      assert.equal(attribute, 'src')
      frame.src = ''
    },
  }
  const results: string[] = []
  const dispose = mountHtmlPreviewFrame(frame as unknown as HTMLIFrameElement, HTML, result => results.push(result))
  assert.ok(dispose)
  return {
    dispose, frame, page, results,
    offer(ports: unknown[], overrides: { source?: object, origin?: string, data?: string } = {}) {
      page.dispatchEvent(Object.assign(new Event('message'), {
        source: frame.contentWindow, origin: 'null', data: HTML_PREVIEW_READY, ports, ...overrides,
      }))
    },
    visibility(visible: boolean, elapsed: number) {
      now = elapsed
      owner.visibilityState = visible ? 'visible' : 'hidden'
      owner.dispatchEvent(new Event('visibilitychange'))
    },
    get timer() { return timer },
  }
}

test('the exact opaque frame gets one document and only its acknowledgment completes the load', () => {
  const preview = fixture()
  assert.equal(preview.frame.src, HTML_PREVIEW_PATH)
  assert.doesNotThrow(() => preview.page.dispatchEvent(new Event('message')))
  const other = channel()
  preview.offer([other], { source: {} })
  preview.offer([other], { origin: 'http://127.0.0.1:17500' })
  preview.offer([other], { data: 'other-message' })
  preview.offer([other, channel()])
  assert.deepEqual(other.sent, [])

  const port = channel()
  preview.offer([port])
  preview.offer([other])
  assert.deepEqual(port.sent, [HTML])
  assert.deepEqual(other.sent, [])
  port.onmessage?.({ data: 'other-message' })
  assert.deepEqual(preview.results, [])
  port.onmessage?.({ data: HTML_PREVIEW_RENDERED })
  assert.deepEqual(preview.results, ['ready'])
  assert.equal(port.closes, 1)
  assert.equal(preview.timer, undefined)
  preview.visibility(true, 20_000)
  preview.dispose()
  assert.equal(port.closes, 1)
  assert.deepEqual(preview.results, ['ready'])
})

test('a late background timer is caught on return to a visible page', () => {
  const preview = fixture()
  const port = channel()
  preview.offer([port])
  const timer = preview.timer
  preview.visibility(true, 9_999)
  preview.visibility(false, 10_001)
  assert.deepEqual(preview.results, [])

  preview.visibility(true, 10_001)
  timer?.()
  assert.deepEqual(preview.results, ['failed'])
  assert.equal(port.closes, 1)
  assert.equal(preview.timer, undefined)
  preview.dispose()
})

test('disposing a document clears its navigation and ignores queued callbacks', () => {
  const preview = fixture()
  const port = channel()
  preview.offer([port])
  const acknowledge = port.onmessage
  const timer = preview.timer

  preview.dispose()
  assert.equal(preview.frame.src, '')
  assert.equal(preview.timer, undefined)
  assert.equal(port.closes, 1)
  acknowledge?.({ data: HTML_PREVIEW_RENDERED })
  timer?.()
  preview.visibility(true, 20_000)
  assert.deepEqual(preview.results, [])
})
