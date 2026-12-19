/**
 * N-1: per-entry base-path rewrite of the plugin manager bundle-detail image URL
 * (design 09 §4). Pure helper semantics plus the source lock that the plugin face
 * actually wires the wrapper in front of the upstream `detailImage`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { rewriteDetailImage } from '../../src/client/detail-image-url.ts'
import { normalizeChamberBasePath } from '../../../renderer/src/chamber-base-path-snippet.ts'

const PAGE = 'http://127.0.0.1:30800/'
const ROUTE = '/api/plugin-manager/detail-file?bundle=dsh-better-sidebar&document=guide%2FDETAIL.md&path=img%2Fa.png'
const SOURCE_BOUND = '/api/i/dsh-remote/_source/' + 'a'.repeat(64)

test('the upstream same-origin absolute detailImage URL is redirected under the per-entry root', () => {
  const upstream = PAGE.slice(0, -1) + ROUTE
  assert.equal(rewriteDetailImage(upstream, '/api/i/local', PAGE), '/api/i/local' + ROUTE)
  assert.equal(rewriteDetailImage(upstream, SOURCE_BOUND, PAGE), SOURCE_BOUND + ROUTE)
  // A trailing slash on the chamber fact never doubles the prefix.
  assert.equal(rewriteDetailImage(upstream, '/api/i/local/', PAGE), '/api/i/local' + ROUTE)
  assert.equal(rewriteDetailImage(upstream, SOURCE_BOUND + '///', PAGE), SOURCE_BOUND + ROUTE)
  // Query and hash stay byte-for-byte with the route.
  const withHash = upstream + '#img'
  assert.equal(rewriteDetailImage(withHash, '/api/i/local', PAGE), '/api/i/local' + ROUTE + '#img')
})

test('absent base and non-route or non-string destinations stay as upstream returned them', () => {
  const upstream = PAGE.slice(0, -1) + ROUTE
  assert.equal(rewriteDetailImage(upstream, '', PAGE), upstream, 'an official-layout deployment keeps the upstream URL')
  assert.equal(rewriteDetailImage(undefined, '/api/i/local', PAGE), undefined)
  assert.equal(rewriteDetailImage(null, '/api/i/local', PAGE), null)
  assert.equal(rewriteDetailImage('#figure-1', '/api/i/local', PAGE), '#figure-1')
  assert.equal(rewriteDetailImage('//cdn.example/api/plugin-manager/detail-file?x=1', '/api/i/local', PAGE),
    '//cdn.example/api/plugin-manager/detail-file?x=1')
  assert.equal(rewriteDetailImage('https://other.example/api/plugin-manager/detail-file?x=1', '/api/i/local', PAGE),
    'https://other.example/api/plugin-manager/detail-file?x=1')
  assert.equal(rewriteDetailImage('/api/other?x=1', '/api/i/local', PAGE), '/api/other?x=1')
  assert.equal(rewriteDetailImage('http://[bad', '/api/i/local', PAGE), 'http://[bad')
})

test('relative detail-file URLs are rewritten and already-prefixed ones are left alone', () => {
  assert.equal(rewriteDetailImage('api/plugin-manager/detail-file?x=1', '/api/i/local', PAGE),
    '/api/i/local/api/plugin-manager/detail-file?x=1')
  assert.equal(rewriteDetailImage(PAGE + 'api/plugin-manager/detail-file?x=1', '/api/i/local', PAGE),
    '/api/i/local/api/plugin-manager/detail-file?x=1')
  // Already carrying this instance prefix: neither the absolute nor root-relative form doubles it.
  assert.equal(rewriteDetailImage(PAGE.slice(0, -1) + '/api/i/local/api/plugin-manager/detail-file?x=1', '/api/i/local', PAGE),
    PAGE.slice(0, -1) + '/api/i/local/api/plugin-manager/detail-file?x=1')
  assert.equal(rewriteDetailImage('/api/i/local/api/plugin-manager/detail-file?x=1', '/api/i/local', PAGE),
    '/api/i/local/api/plugin-manager/detail-file?x=1')
})

test('the helper uses the same trailing-slash normalization as the shared base-path snippet', () => {
  const normalize = new Function('ctx', 'return ' + normalizeChamberBasePath()) as (
    ctx: { get(name: string): unknown },
  ) => string
  const upstream = PAGE.slice(0, -1) + ROUTE
  for (const [base, sourceBound] of [
    ['/api/i/local', undefined],
    ['/api/i/local///', undefined],
    ['/api/i/remote', SOURCE_BOUND + '/'],
  ] as const) {
    const ctx = { get: (name: string) => name === 'chamberSourceBoundBasePath' ? sourceBound : base }
    const normalized = normalize(ctx)
    assert.equal(rewriteDetailImage(upstream, normalized, PAGE), normalized + ROUTE)
    assert.equal(rewriteDetailImage(upstream, normalized + '///', PAGE), normalized + ROUTE)
  }
})

test('the plugin face wraps the upstream detailImage and the settings section injects the wrapped face', () => {
  const source = readFileSync(new URL('../../src/client/index.ts', import.meta.url), 'utf8')
  assert.match(source,
    /const face: PluginManagerFace = \{\s*\.\.\.injectedFace,\s*detailImage: \(\.\.\.args\) =>\s*rewriteDetailImage\(injectedFace\.detailImage\(\.\.\.args\), chamberRoot, document\.baseURI\),\s*\}/u)
  assert.match(source, /ctx\.get\('chamberSourceBoundBasePath'\) \?\? ctx\.get\('chamberBasePath'\) \?\? ''/u)
  // The settings section injects the wrapped face (not the raw controller face).
  assert.match(source, /name: 'settings\.section',[\s\S]{0,1200}\.\.\.face,/u)
})
