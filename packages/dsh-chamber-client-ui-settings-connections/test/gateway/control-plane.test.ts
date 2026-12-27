/**
 * control-plane.ts REST client tests (plain node:test, no dsh, no React):
 * the gateway host-logs endpoint rides the per-instance proxy with the same
 * control-plane host-logs shape the local card parses (design 17 §9.3).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cp,
  gatewayChamberSeedCache,
  gatewayInstalled,
  gatewayPluginSync,
  type GatewayInstalledProjection,
} from '../../src/client/control-plane.ts'
import { gatewayReadFenceText, type GatewayReadFenceKey } from '../../src/client/managed-restart.ts'
import { en, zh } from '../../src/locales.ts'
import { FENCE_BODY, stubFetch, withPageOrigin, type FetchCall } from '../support/fixtures.ts'

/** A stub that consumes its answers in order and repeats the LAST one for any
 *  further call — the read fence's retry needs a 409 → 200 sequence, and the
 *  repeat makes the retry BUDGET observable (calls.length stays finite). */
function stubFetchSequence(answers: Array<{ status: number; body: unknown }>): { calls: FetchCall[]; restore(): void } {
  const calls: FetchCall[] = []
  const original = globalThis.fetch
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const answer = answers[Math.min(calls.length, answers.length - 1)]!
    calls.push({ url: String(input), init: init ?? {} })
    return Promise.resolve(new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    }))
  }) as typeof fetch
  return {
    calls,
    restore(): void { globalThis.fetch = original },
  }
}

const hostLogsBody = { port: 30801, lines: [
  { ts: 1753000000000, stream: 'stdout', line: 'gateway dsh boot line' },
  { ts: 1753000001000, stream: 'stderr', line: 'gateway dsh warn' },
], truncated: false }

test('cp.gatewayHostLogs: targets the instance proxy with limit/offset and parses the local-compatible shape', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(200, hostLogsBody)
  try {
    const result = await cp.gatewayHostLogs('gw-prod', 200, 0)
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0]!.url, 'http://127.0.0.1:17500/api/i/gateway-gw-prod/api/host/logs?limit=200&offset=0')
    assert.deepEqual(result, hostLogsBody)
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('cp.gatewayHostLogs: no params → bare endpoint (defaults live server-side)', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(200, hostLogsBody)
  try {
    await cp.gatewayHostLogs('gw-prod')
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0]!.url, 'http://127.0.0.1:17500/api/i/gateway-gw-prod/api/host/logs')
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('cp.gatewayHostLogs: limit-only and offset-only query forms', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(200, hostLogsBody)
  try {
    await cp.gatewayHostLogs('gw-prod', 100)
    assert.equal(stub.calls[0]!.url, 'http://127.0.0.1:17500/api/i/gateway-gw-prod/api/host/logs?limit=100')
    await cp.gatewayHostLogs('gw-prod', undefined, 40)
    assert.equal(stub.calls[1]!.url, 'http://127.0.0.1:17500/api/i/gateway-gw-prod/api/host/logs?offset=40')
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('cp.gatewayHostLogs: a gateway refusal surfaces loud as an ApiError with status', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(503, { error: 'quarantined', code: 'quarantined' })
  try {
    await assert.rejects(cp.gatewayHostLogs('gw-prod', 200, 0), (err: unknown) => {
      const apiError = err as { status?: number; body?: { code?: string } | null }
      return apiError.status === 503 && apiError.body?.code === 'quarantined'
    })
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

/* ---- Gateway A0 read side (design 21 §6.2): the seed-cache
 * projection and the readManifest (installed) wrapper over the per-instance
 * proxy, plus the gateway_plugin_sync IPC wrapper (design 21 §6.5). ---- */

const installedOkBody: GatewayInstalledProjection = {
  ok: true,
  dependencies: { '@deepseek-ai/dsh-demo': '^1.0.0', '@dsh-chamber/picked': 'file:<hidden>' },
  rows: [
    { name: '@deepseek-ai/dsh-demo', spec: '^1.0.0', version: null, role: 'third-party', protected: false },
    { name: '@dsh-chamber/picked', spec: 'file:<hidden>', version: null, role: 'layer', protected: false },
  ],
  profileExists: true,
}

test('gatewayChamberSeedCache: GETs the seed cache through the instance proxy', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(200, {
    hostState: 'ready',
    items: [
      { name: '@dsh-chamber/dsh-chamber-seed-client-graph', version: '1.0.0', restartPending: true },
      { name: '@dsh-chamber/dsh-chamber-seed-git-worktree', version: null, restartPending: null },
    ],
  })
  try {
    const result = await gatewayChamberSeedCache('gw-prod')
    assert.equal(stub.calls.length, 1)
    // The shared request() follows this package's GET convention (no explicit
    // method option — init.method stays undefined, the browser defaults to
    // GET), so only the URL is asserted, matching the gatewayHostLogs tests.
    assert.equal(stub.calls[0]!.url, 'http://127.0.0.1:17500/api/i/gateway-gw-prod/chamber/plugins')
    assert.deepEqual(result.items.map(item => item.version), ['1.0.0', null])
    // The additive apply-projection fields pass through verbatim (design 21 §6.2):
    // the row derivation, not the reader, interprets them — absent stays absent.
    assert.equal(result.hostState, 'ready')
    assert.deepEqual(result.items.map(item => item.restartPending), [true, null])
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('gatewayChamberSeedCache: a malformed 200 item is a loud read error (never a crash or a bogus version)', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const cases: unknown[][] = [
    [null],
    [{ name: 1, version: '1.0.0' }],
    [{ name: 'x', version: 42 }],
    [{ name: 'x', version: '1.0.0', restartPending: 'yes' }],
    [{ name: '', version: null }],
  ]
  try {
    for (const items of cases) {
      const stub = stubFetch(200, { items })
      try {
        await assert.rejects(() => gatewayChamberSeedCache('gw-prod'), /malformed response \(invalid item\)/)
      } finally {
        stub.restore()
      }
    }
  } finally {
    restoreOrigin()
  }
})

test('gatewayChamberSeedCache: an old-gateway body without the additive fields keeps them absent', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(200, {
    items: [{ name: '@dsh-chamber/dsh-chamber-seed-client-graph', version: '1.0.0' }],
  })
  try {
    const result = await gatewayChamberSeedCache('gw-prod')
    assert.equal(result.hostState, undefined, 'absent field = unknown, never a synthesized state')
    assert.equal(result.items[0]!.restartPending, undefined)
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('gatewayChamberSeedCache: a 200 body without an items array is a LOUD malformed read, never an empty cache', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  // A torn/downgraded gateway answer: 200, but the projection is not there. The dialog must
  // surface the read error (its seed-cache zone degrades) instead of painting "nothing synced".
  for (const body of [null, {}, { hostState: 'ready' }, { items: 'nope' }, []]) {
    const stub = stubFetch(200, body as unknown)
    try {
      await assert.rejects(gatewayChamberSeedCache('gw-prod'), (err: unknown) => {
        assert.ok(err instanceof TypeError, `loud TypeError for ${JSON.stringify(body)}`)
        assert.match(err.message, /malformed response/u)
        return true
      })
    } finally {
      stub.restore()
    }
  }
  restoreOrigin()
})

test('gatewayChamberSeedCache: a non-2xx answer throws the shared ApiError, never a silent list', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(503, { error: 'quarantined', code: 'quarantined' })
  try {
    await assert.rejects(gatewayChamberSeedCache('gw-prod'), (err: unknown) => (err as { status?: number }).status === 503)
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('gatewayInstalled: the 200 readManifest projection passes through', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(200, installedOkBody)
  try {
    const result = await gatewayInstalled('gw-prod')
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0]!.url, 'http://127.0.0.1:17500/api/i/gateway-gw-prod/chamber/plugins/installed')
    assert.deepEqual(result, installedOkBody)
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('gatewayInstalled: 404 profile_absent and 500 profile_corrupt map to codes', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const absent = stubFetch(404, { error: 'managed profile is not initialized', code: 'profile_absent' })
  try {
    assert.deepEqual(await gatewayInstalled('gw-prod'), { ok: false, code: 'profile_absent' })
    assert.equal(absent.calls.length, 1, 'a mapped profile code is final — never retried')
  } finally {
    absent.restore()
  }
  const corrupt = stubFetch(500, { error: 'managed profile is corrupted', code: 'profile_corrupt' })
  try {
    assert.deepEqual(await gatewayInstalled('gw-prod'), { ok: false, code: 'profile_corrupt' })
    assert.equal(corrupt.calls.length, 1, 'a corrupt profile is final — never retried')
  } finally {
    corrupt.restore()
    restoreOrigin()
  }
})

test('gatewayInstalled: any other refusal (503 …) rethrows the ApiError, never an ok shape', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(503, { error: 'quarantined', code: 'quarantined' })
  try {
    await assert.rejects(gatewayInstalled('gw-prod'), (err: unknown) => (err as { status?: number }).status === 503)
    assert.equal(stub.calls.length, 1, 'only the fence 409 retries — a 503 stays a loud read failure')
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

/* ---- design 21 §6.2 读/写面共享栅栏 ----------------------------------------
 * The gateway withholds `GET /chamber/plugins/installed` with 409 `runtime_busy`
 * while a plugin mutation holds the managed-profile write lease. The tests below pin
 * both halves: a transient fence still yields the real projection with NO error path,
 * and a persistent fence yields the typed busy arm whose copy comes from the
 * DEDICATED dictionary key — never a profile/read-error key. ---- */

/** The fence locale key + its projection (the dialog's call shape). */
const FENCE_KEY: GatewayReadFenceKey = 'gatewayReadFencedBusy'

/** The read fence's arm, narrowed for the field access below (node:assert's
 *  equal carries no asserts-signature, so the narrowing needs its own step). */
type FenceArm = Extract<GatewayInstalledProjection, { ok: false; code: 'runtime_busy' }>

function assertFenceArm(result: GatewayInstalledProjection): asserts result is FenceArm {
  assert.equal(result.ok, false, 'a fenced read is never an ok shape')
  assert.equal(result.code, 'runtime_busy')
}

test('gatewayInstalled: a fenced 409 then 200 lands the real projection, with no error path', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetchSequence([{ status: 409, body: FENCE_BODY }, { status: 200, body: installedOkBody }])
  try {
    const result = await gatewayInstalled('gw-prod')
    // Resolving (not rejecting) is exactly "no error prompt": the dialog's
    // .catch — the only writer of installedError — never runs, and the ok arm
    // renders the list.
    assert.deepEqual(result, installedOkBody)
    assert.equal('code' in result, false)
    assert.equal(stub.calls.length, 2, 'exactly one bounded re-read — never an open-ended poll')
    assert.deepEqual(stub.calls.map(call => call.url), [
      'http://127.0.0.1:17500/api/i/gateway-gw-prod/chamber/plugins/installed',
      'http://127.0.0.1:17500/api/i/gateway-gw-prod/chamber/plugins/installed',
    ])
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('gatewayInstalled: a persistent fence yields the busy arm + the DEDICATED key (never a read-error key)', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetchSequence([{ status: 409, body: FENCE_BODY }])
  try {
    const result = await gatewayInstalled('gw-prod')
    assert.deepEqual(result, { ok: false, code: 'runtime_busy', refusalCode: 'runtime_busy' })
    assert.equal(stub.calls.length, 2, 'the retry budget is bounded: no request storm behind the dialog')
    // The busy arm is neither a profile code nor an ok shape.
    assertFenceArm(result)

    // The copy is the fence KEY (asserted through the dictionary, not through a
    // hardcoded English string) with the server code interpolated…
    const text = gatewayReadFenceText(result.refusalCode, 409, FENCE_KEY, key => zh[key])
    assert.equal(text, zh.gatewayReadFencedBusy.replace('{code}', 'runtime_busy'))
    assert.match(text, /实例正在变更插件/u)
    // …and NOTHING else: not the profile banners, not the raw ApiError text a
    // read failure renders ("请求失败 409 /api/i/… （runtime_busy）：…").
    assert.notEqual(text, zh.profileAbsentBanner)
    assert.notEqual(text, zh.profileCorruptBanner)
    assert.equal(/profile_absent|profile_corrupt/u.test(text), false)
    assert.equal(/请求失败|HTTP/u.test(text), false)
    // zh + en stay in sync (en is Record<SettingsConnectionsKey,string>, so a
    // missing key already fails typecheck; this pins the {code} placeholder).
    assert.match(en.gatewayReadFencedBusy, /\{code\}/u)
    assert.notEqual(en.gatewayReadFencedBusy, zh.gatewayReadFencedBusy)
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('gatewayInstalled: a body-less fenced 409 still yields the busy arm (status stands in for the code)', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetchSequence([{ status: 409, body: {} }])
  try {
    const result = await gatewayInstalled('gw-prod')
    assert.deepEqual(result, { ok: false, code: 'runtime_busy', refusalCode: null })
    assertFenceArm(result)
    assert.equal(
      gatewayReadFenceText(result.refusalCode, 409, FENCE_KEY, key => zh[key]),
      zh.gatewayReadFencedBusy.replace('{code}', '409'),
      'a codeless refusal renders the status — never a blank {code}',
    )
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('gatewayInstalled: an already closed dialog never dispatches', async () => {
  const stub = stubFetchSequence([{ status: 409, body: FENCE_BODY }])
  try {
    await assert.rejects(gatewayInstalled('gw-prod', { signal: AbortSignal.abort() }), {name: 'AbortError'})
    assert.equal(stub.calls.length, 0)
  } finally {
    stub.restore()
  }
})

test('gatewayInstalled: cancelling a fence backoff preserves the refusal and drops the retry', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const controller = new AbortController()
  const stub = stubFetchSequence([{ status: 409, body: FENCE_BODY }])
  try {
    const pending = gatewayInstalled('gw-prod', { signal: controller.signal })
    await new Promise(resolve => setImmediate(resolve))
    controller.abort()
    assert.deepEqual(await pending, { ok: false, code: 'runtime_busy', refusalCode: 'runtime_busy' })
    assert.equal(stub.calls.length, 1)
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

/** Install a `window.dshChamber.desktopSsh` stub for the duration of `run`. */
async function withDesktopSsh<T>(desktopSsh: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { origin: 'http://127.0.0.1:17500' }, dshChamber: { desktopSsh } },
  })
  try { return await run() } finally {
    if (previous === undefined) delete (globalThis as { window?: unknown }).window
    else Object.defineProperty(globalThis, 'window', previous)
  }
}

test('gatewayPluginSync (chamber provisioning): forwards the RAW registry id and passes the ok/error unions through', async () => {
  const seen: string[] = []
  const desktopSshStub = {
    gateway_plugin_sync: async (id: string): Promise<unknown> => {
      seen.push(id)
      return id === 'gw-prod'
        ? { ok: true, uploaded: true, skipped: false }
        : { ok: false, error: 'no active gateway registration' }
    },
  }
  await withDesktopSsh(desktopSshStub, async () => {
    const uploaded = await gatewayPluginSync('gw-prod')
    assert.deepEqual(uploaded, { ok: true, uploaded: true, skipped: false })
    const refused = await gatewayPluginSync('gw-missing')
    assert.deepEqual(refused, { ok: false, error: 'no active gateway registration' })
    assert.deepEqual(seen, ['gw-prod', 'gw-missing'])
  })
})

// ── writer-quiescence surface (design 02 §3.4 / 04 §3.2) ───────

const writerBody = {
  quiescent: false, errors: ['a probe failed', 42],
  writers: [
    { name: '4242.json', status: 'kept', pid: 4242, reason: 'identity-unverified', takeOverAvailable: true },
    { name: 'garbage', status: 'nonsense', pid: 'x', reason: 7 },
  ],
}

test('cp.localWriters: normalizes the diagnosis and drops malformed rows', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(200, writerBody)
  try {
    const diagnosis = await cp.localWriters()
    assert.equal(stub.calls[0].url, 'http://127.0.0.1:17500/api/connections/local/writers')
    assert.equal(diagnosis?.quiescent, false)
    assert.deepEqual(diagnosis?.writers, [{
      name: '4242.json', status: 'kept', pid: 4242, reason: 'identity-unverified', takeOverAvailable: true,
    }])
    assert.deepEqual(diagnosis?.errors, ['a probe failed'])
  } finally {
    stub.restore()
    restoreOrigin()
  }
})

test('cp.localWriters: a surface without the route answers null instead of throwing', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  for (const status of [501, 404]) {
    const stub = stubFetch(status, { error: 'not_implemented', code: 'not_implemented' })
    try {
      assert.equal(await cp.localWriters(), null)
    } finally {
      stub.restore()
    }
  }
  restoreOrigin()
})

test('cp.reclaimLocal: posts the takeover and returns the reclaimed pids', async () => {
  const restoreOrigin = withPageOrigin('http://127.0.0.1:17500')
  const stub = stubFetch(200, {
    reclaimed: [4242, 'x'],
    connection: { id: 'local', status: 'starting' },
  })
  try {
    const outcome = await cp.reclaimLocal()
    assert.equal(stub.calls[0].url, 'http://127.0.0.1:17500/api/connections/local/reclaim')
    assert.equal(stub.calls[0].init.method, 'POST')
    assert.deepEqual(outcome.reclaimed, [4242])
    assert.equal(outcome.connection.connectionId, 'local')
    assert.equal(outcome.connection.status, 'starting')
  } finally {
    stub.restore()
    restoreOrigin()
  }
})
