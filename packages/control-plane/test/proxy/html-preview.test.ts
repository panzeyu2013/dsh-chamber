/**
 * The HTML preview frame source is the requesting document's own origin. This
 * suite pins the shared loopback Host fence and the preview-path composition;
 * the integration test in static-serving.test.ts proves the response header.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HTML_PREVIEW_PATH } from '@dsh-chamber/dsh-chamber-wire/html-preview'
import { documentPreviewFrameSource } from '../../src/html-preview.ts'
import { loopbackRequestOrigin } from '../../src/loopback.ts'

test('loopbackRequestOrigin canonicalises only a written loopback Host authority', () => {
  assert.equal(loopbackRequestOrigin('localhost:17500'), 'http://localhost:17500')
  assert.equal(loopbackRequestOrigin('LOCALHOST:17500'), 'http://localhost:17500')
  assert.equal(loopbackRequestOrigin('127.0.0.1:17500'), 'http://127.0.0.1:17500')
  assert.equal(loopbackRequestOrigin('[::1]:17500'), 'http://[::1]:17500')
  assert.equal(loopbackRequestOrigin('localhost'), 'http://localhost')
})

test('loopbackRequestOrigin fails closed on a non-loopback or non-canonical authority', () => {
  const rejected = [
    '127.0.0.2:17500',
    'evil.com:17500',
    'localhost.evil:17500',
    'user:pass@localhost:17500',
    'localhost:17500/path',
    'localhost:17500?x=1',
    'localhost:17500#fragment',
    'localhost:17500 ', // trailing whitespace: Host is not canonical
    'localhost:abc',
    '::1:17500', // bare IPv6 is not a valid Host authority
    '[::ffff:127.0.0.1]:17500',
    'localhost.:17500', // trailing dot is not in the exact loopback set
    'localhost:80', // URL strips the default port, so the authority is not canonical
    '',
    undefined,
    null,
    42,
    ['localhost:17500'],
  ]
  for (const value of rejected) {
    assert.equal(loopbackRequestOrigin(value), undefined, 'rejected: ' + JSON.stringify(value))
  }
})

test('documentPreviewFrameSource follows the page request origin, never a listener address', () => {
  assert.equal(
    documentPreviewFrameSource('localhost:17500'),
    'http://localhost:17500' + HTML_PREVIEW_PATH,
  )
  assert.equal(
    documentPreviewFrameSource('127.0.0.1:17500'),
    'http://127.0.0.1:17500' + HTML_PREVIEW_PATH,
  )
  assert.equal(documentPreviewFrameSource('evil.com:17500'), undefined)
  assert.equal(documentPreviewFrameSource('localhost:17500/path'), undefined)
  assert.equal(documentPreviewFrameSource(undefined), undefined)
})

test('documentPreviewFrameSource composes the IPv6 authority for completeness only', () => {
  // Header-only fact: WebKit does not match an IPv6 literal host-source in
  // frame-src (tested on macOS WKWebView), so a [::1] PAGE is not supported.
  // The shipped shell uses localhost; a ::1 listener with a localhost page is
  // supported because the request Host (and therefore the source) is localhost.
  assert.equal(
    documentPreviewFrameSource('[::1]:17500'),
    'http://[::1]:17500' + HTML_PREVIEW_PATH,
  )
})
