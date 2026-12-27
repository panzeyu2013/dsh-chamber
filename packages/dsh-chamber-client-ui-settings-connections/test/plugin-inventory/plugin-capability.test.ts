/**
 * Official Plugins page capability gate tests (design 05 §5 + design 21 §6.2
 * 注): the pure graph verdict, the target → proxy-source-id
 * mapping, and the probe's classification discipline (every unreadable path is
 * `unknown`, never a claim). Plain node:test — no dsh, no React.
 */

import { bindInstanceClient, releaseInstanceClient } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { indexLiveEntries, installedRowLiveState } from '../../src/client/plugin-inventory-text.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PLUGIN_MANAGER_ROW_ID,
  capabilityFromGraph,
  capabilityProbeKey,
  officialPluginsPageSourceId,
  probeOfficialPluginsPage,
} from '../../src/client/plugin-capability.ts'

function serverEnvelope(result: unknown): unknown {
  return { type: 'server-response', rpcId: 'rpc-1', result }
}

interface FetchCall {
  url: string
  init: RequestInit
}

function stubFetch(status: number, body: string): { calls: FetchCall[]; impl: typeof fetch } {
  const calls: FetchCall[] = []
  const impl = ((input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return Promise.resolve(
      new Response(body, {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    )
  }) as unknown as typeof fetch
  return { calls, impl }
}

test('capabilityFromGraph: row present → available, readable-but-absent → unavailable', () => {
  assert.equal(
    capabilityFromGraph({
      entries: [
        { id: '@deepseek-ai/dsh-client-ui-chat', url: '/a.js', rev: 'r1' },
        { id: PLUGIN_MANAGER_ROW_ID, url: '/b.js', rev: 'r1' },
      ],
    }),
    'available',
  )
  assert.equal(
    capabilityFromGraph({
      entries: [{ id: '@deepseek-ai/dsh-client-ui-chat', url: '/a.js', rev: 'r1' }],
    }),
    'unavailable',
  )
  // A READABLE graph with no rows at all is still a readable graph.
  assert.equal(capabilityFromGraph({ entries: [] }), 'unavailable')
})

test('capabilityFromGraph: every malformed shape is unknown, never a claim', () => {
  assert.equal(capabilityFromGraph(undefined), 'unknown')
  assert.equal(capabilityFromGraph(null), 'unknown')
  assert.equal(capabilityFromGraph('entries'), 'unknown')
  assert.equal(capabilityFromGraph({}), 'unknown')
  assert.equal(capabilityFromGraph({ entries: {} }), 'unknown')
  assert.equal(capabilityFromGraph({ entries: [null] }), 'unknown')
  assert.equal(capabilityFromGraph({ entries: ['x'] }), 'unknown')
})

test('officialPluginsPageSourceId: the shell/proxy id per target kind', () => {
  assert.equal(officialPluginsPageSourceId({ kind: 'local' }), 'local')
  // An ssh-transported dsh instance is proxied as dsh-<id> (ssh-<id> is the
  // proxy's legacy spelling; the section builds the same <kind>-<id> id for its
  // gateway/http targets).
  assert.equal(officialPluginsPageSourceId({ kind: 'ssh', spec: { kind: 'dsh', id: 'a1' } }), 'dsh-a1')
  assert.equal(officialPluginsPageSourceId({ kind: 'ssh', spec: { kind: 'gateway', id: 'g1' } }), 'gateway-g1')
  assert.equal(officialPluginsPageSourceId({ kind: 'gateway', spec: { kind: 'gateway', id: 'x' } }), 'gateway-x')
  assert.equal(officialPluginsPageSourceId({ kind: 'http', spec: { kind: 'dsh', id: 'y' } }), 'dsh-y')
})

test('probeOfficialPluginsPage: a readable graph decides the verdict over the proxy', async () => {
  const withRow = stubFetch(
    200,
    JSON.stringify(
      serverEnvelope({
        ok: true,
        value: { entries: [{ id: PLUGIN_MANAGER_ROW_ID, url: '/pm.js', rev: 'r1' }] },
      }),
    ),
  )
  assert.equal(
    await probeOfficialPluginsPage('dsh-a1', { fetchImpl: withRow.impl, origin: 'https://cp.example' }),
    'available',
  )
  assert.equal(withRow.calls[0]!.url, 'https://cp.example/api/i/dsh-a1/api/clientGraph/graph')
  assert.equal(withRow.calls[0]!.init.method, 'POST')

  const withoutRow = stubFetch(
    200,
    JSON.stringify(
      serverEnvelope({
        ok: true,
        value: { entries: [{ id: '@deepseek-ai/dsh-client-ui-chat', url: '/c.js', rev: 'r1' }] },
      }),
    ),
  )
  assert.equal(
    await probeOfficialPluginsPage('local', { fetchImpl: withoutRow.impl, origin: 'https://cp.example' }),
    'unavailable',
  )
})

test('probeOfficialPluginsPage: unreadable paths are unknown (never a cannot-manage claim)', async () => {
  const notReady = stubFetch(503, JSON.stringify({ code: 'instance_unavailable' }))
  assert.equal(
    await probeOfficialPluginsPage('dsh-a1', { fetchImpl: notReady.impl, origin: 'https://cp.example' }),
    'unknown',
  )

  const notInjected = stubFetch(404, 'not found')
  assert.equal(
    await probeOfficialPluginsPage('dsh-a1', { fetchImpl: notInjected.impl, origin: 'https://cp.example' }),
    'unknown',
  )

  const refusingHost = stubFetch(
    200,
    JSON.stringify(
      serverEnvelope({
        ok: false,
        error: { code: 'unknown_method', message: 'method clientGraph/graph not found' },
      }),
    ),
  )
  assert.equal(
    await probeOfficialPluginsPage('dsh-a1', { fetchImpl: refusingHost.impl, origin: 'https://cp.example' }),
    'unknown',
  )

  const notJson = stubFetch(200, '<html>nope</html>')
  assert.equal(
    await probeOfficialPluginsPage('dsh-a1', { fetchImpl: notJson.impl, origin: 'https://cp.example' }),
    'unknown',
  )

  const transportFailure = (() => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch
  assert.equal(
    await probeOfficialPluginsPage('dsh-a1', { fetchImpl: transportFailure, origin: 'https://cp.example' }),
    'unknown',
  )
})

// The React integration tests in renderer/test/view-runtime/plugin-dialog.test.mjs
// cover phase changes, verdict display and the live source used by each target.
test('能力门重探键：相态转移即换键，其余不变', () => {
  // 启动窗口：探针首跑在实例 serving 之前，判词落在 unknown。
  const before = capabilityProbeKey('dsh-7', undefined)
  // 同相态重复渲染不得重探（否则每次渲染都会打一次 graph 请求）。
  assert.equal(capabilityProbeKey('dsh-7', undefined), before)
  // 相态从「无」走到 ok = 实例已 serving：键必须变，effect 重探一次。
  assert.notEqual(capabilityProbeKey('dsh-7', 'ok'), before)
  // 其它相态也各自成键（not-injected → ok 的转移同样重探）。
  assert.notEqual(capabilityProbeKey('dsh-7', 'not-injected'), capabilityProbeKey('dsh-7', 'ok'))
  // 空串与 undefined 同义（都表示「还没有相态」）。
  assert.equal(capabilityProbeKey('dsh-7', ''), before)
  // source 不同即不同键（同一对话框切换目标必须重探）。
  assert.notEqual(capabilityProbeKey('local', 'ok'), capabilityProbeKey('dsh-7', 'ok'))
})

test('loader lookup keeps the first match, and missing snapshots remain neutral', () => {
  const row = { name: 'example', protected: false, role: 'user' }
  const entry = { moduleName: row.name, entryId: 'a', enabled: true, fiberPhase: 'active' as const }
  const snapshot = { entries: [entry, { ...entry, entryId: 'b', enabled: false }] }
  assert.deepEqual(installedRowLiveState(indexLiveEntries(snapshot), row), installedRowLiveState(snapshot, row))
  assert.equal(installedRowLiveState(indexLiveEntries(null), row), null)
})

test('a replaced connection cancels the in-flight probe and forbids reuse of a stale selection', async () => {
  const id = 'dsh-plugin-probe'
  const expectedFingerprint = 'a'.repeat(64)
  bindInstanceClient(id, expectedFingerprint)
  try {
    const origin = 'https://cp.example'
    let cancelled = false
    const pending = probeOfficialPluginsPage(id, {
      expectedFingerprint,
      origin,
      fetchImpl: async (_url, init) => {
        bindInstanceClient(id, 'b'.repeat(64))
        cancelled = init?.signal?.aborted === true
        return new Response(JSON.stringify(serverEnvelope({ ok: true, value: { entries: [] } })))
      },
    })
    assert.equal(await pending, 'unknown')
    assert.equal(cancelled, true)
    const later = stubFetch(200, JSON.stringify(serverEnvelope({ ok: true, value: { entries: [] } })))
    assert.equal(await probeOfficialPluginsPage(id, { expectedFingerprint, origin, fetchImpl: later.impl }), 'unknown')
    assert.equal(later.calls.length, 0)
  } finally {
    releaseInstanceClient(id)
  }
})
