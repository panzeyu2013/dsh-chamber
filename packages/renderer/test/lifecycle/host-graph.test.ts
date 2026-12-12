import { test, type TestContext } from 'node:test'
import { CLIENT_PLUGIN_PATCHES } from '../../src/client-plugin-patches.ts'
import { BundlePatchRefusal, loadPatchedBundle } from '../../src/patched-bundle-load.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BootLoadError, collectExtraRows, failedIdsFromThrown, fetchHostGraph, findUnsatisfiableExternalDependencies, normalizeBundleUrl, parseGraphRows, toExtraRows, versionConflictMessage, type ExtraModuleRow, type HostGraphRow } from '../../src/host-graph.ts'
import {
  BundleLoadTimeoutError, clientPluginRowOwner, dedupeCoveredRows, loadClientPluginRows,
} from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'
// The channel-classification single source (audit arch-03 P2-2): the boot
// fetch's expected state/message copy is asserted AGAINST it, never re-spelled.
import {
 classifyPluginGraphOutcome, graphEntryImmediatelyMessage,
} from '@dsh-chamber/dsh-chamber-client-core/plugin-graph-classify'
import { CHAMBER_COVERED_FACTORY_IDS, CHAMBER_COVERED_IDS, PROVIDED_PLATFORM_IDS, SEED_PLATFORM_IDS } from '../../src/chamber-covered.ts'
import { DEFERRED_EXTRA_ROW_IDS } from '../../src/required-extra-rows.ts'
// The kernel-adopted ids are imported BY VALUE from the boot source: KERNEL_ADOPTED_IDS
// keys on them, so a wrong literal in host-graph.ts must fail the behavior test below
// (a text regex over boot-rows.ts would pin spelling, not the coupling).
import { MODULES_ID, UI_RENDERER_ID } from '../../../dsh-client-web/src/boot-rows.ts'
// The platform oracle itself: the partition test compares the renderer's local mirrors
// (chamber-covered.ts) against the shipped dsh-client-web sets, not against source text.
import {
  COMPOSITE_PLATFORM_MODULES, PLATFORM_MODULES, PROVIDED_PLATFORM_MODULES, SEEDED_PLATFORM_MODULES,
} from '../../../dsh-client-web/src/platform.ts'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { HttpBudgetUnscheduledError, acquireHttpBudget, configureHttpBudgetForTests, resetHttpBudgetForTests } from '../../../dsh-chamber-client-core/src/http-budget.ts'
import { notePageTick, resetPageScheduleForTests } from '../../../dsh-chamber-client-core/src/page-schedule.ts'
import { readEvidenceLog, resetEvidenceLogForTests } from '../../../dsh-chamber-client-core/src/evidence-log.ts'

// Extra-bundle URLs are `/plugins/??<id>&rev=…` combos, so the fixture and the
// main-path assertions must pin the combo form.
const row = (id: string, over: Partial<HostGraphRow> = {}): HostGraphRow => ({
  id,
  url: `/plugins/??${id}&rev=abc123`,
  rev: 'abc123',
  ...over,
})

/** Stub globalThis.fetch for one case: records the wire call, body may be an Error, t.after restores it. */
function stubFetch(t: TestContext, status: number, body: unknown): { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = []
  const original = globalThis.fetch
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    if (body instanceof Error) return Promise.reject(body)
    return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }))
  }) as typeof fetch
  t.after(() => { globalThis.fetch = original })
  return { calls }
}

test('collectExtraRows: a page-budget refusal is not a source graph gap', async (t) => {
  resetHttpBudgetForTests()
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0 })
  const holder = await acquireHttpBudget({ sourceId: 'holder', kind: 'unary', lane: 'foreground' })
  assert.equal(holder.kind, 'granted')
  stubFetchImpl(t, (() => { throw new Error('must not fetch') }) as unknown as typeof fetch)
  const diagnostics: string[] = []
  const gaps: string[] = []
  try {
    const rows = await collectExtraRows('budget-blocked', '/api/i/budget-blocked', {
      loadModuleBundle: async () => { throw new Error('no rows to load') },
      reportDiagnostic: (_sourceId, diagnostic) => {
        diagnostics.push(String((diagnostic as { state?: unknown }).state))
      },
      onGraphUnavailable: (_message, kind) => { gaps.push(kind) },
      retry: { attempts: 2, delayMs: 0, sleep: async () => {} },
    })
    assert.deepEqual(rows, [])
    assert.deepEqual(diagnostics, ['not-injected'], 'a page-local refusal is recorded as probeable, never a gap')
    assert.deepEqual(gaps, [], 'no source gap for a never-attempted boot fetch')
  } finally {
    if (holder.kind === 'granted') holder.slot.release()
    resetHttpBudgetForTests()
    restore()
  }
})

test('collectExtraRows: a deferred recovery keeps the failure diagnostic and never writes ok', async (t) => {
  // The recovery attempt is CANCELLED (page teardown / throttled carrier): no fresh
  // verdict exists, so the boot defers instead of throwing — but a boot that DROPPED
  // rows must never end on a clean `ok` diagnostic (design 26 §D7).
  const diagnostics: { state?: string; pluginId?: string }[] = []
  let calls = 0
  stubFetchImpl(t, (async () => {
    calls += 1
    if (calls === 1) {
      return graphResponse(envelope([{ id: '@scope/broken', url: '/plugins/??@scope/broken&rev=abc123', rev: 'abc123', immediately: true }]))
    }
    const abort = new Error('Fetch is aborted')
    abort.name = 'TypeError'
    return Promise.reject(abort)
  }) as unknown as typeof fetch)
  const rows = await collectExtraRows('deferred-recovery', '/api/i/deferred-recovery', {
    loadModuleBundle: async () => { throw new Error('bundle exploded') },
    reportDiagnostic: (_sourceId, diagnostic) => {
      const d = diagnostic as { state?: unknown; pluginId?: unknown }
      diagnostics.push({ state: String(d.state), pluginId: typeof d.pluginId === 'string' ? d.pluginId : undefined })
    },
    onGraphUnavailable: () => {},
    retry: { attempts: 1, delayMs: 0, sleep: async () => {} },
  })
  assert.deepEqual(rows, [], 'the un-recovered row is dropped for this boot')
  assert.ok(!diagnostics.some(entry => entry.state === 'ok'),
    'a boot that DROPPED a row must never overwrite its named failure with ok (design 26 §D7)')
  assert.ok(diagnostics.some(entry => entry.state === 'bundle-load-failed' && entry.pluginId === '@scope/broken'),
    'the named failure stays on the single diagnostic slot')
})

test('loadClientPluginRows: a bundle queued past its WAIT CAP settles as an undispatched budget refusal', async () => {
  // design 26 §D7 ③：bundle 槽的排队等待用 AbortSignal 作上限（wait cap，不是 queueDeadline；
  // 不上报 queue-full、不改变每源排队计数语义）。到期时 acquire 结算 unscheduled(&#39;aborted&#39;)，
  // 加载器把它作为普通失败交回调用方（boot 走 defer/重试），绝不挂到最长在飞 lease 那么久。
  resetHttpBudgetForTests()
  const restore = configureHttpBudgetForTests({ bundleMax: 0 })
  const started = performance.now()
  try {
    const [outcome] = await loadClientPluginRows('queue-cap-source', [{
      id: '@scope/queue-cap', url: '/plugins/??@scope/queue-cap&rev=queuecap1', rev: 'queuecap1',
    }], { loadBundle: async () => { throw new Error('must not load') } },
    { ordinary: 'defer', timeout: 'throw', queueWaitMs: 25 })
    assert.equal(outcome?.state, 'failed')
    assert.ok(outcome?.state === 'failed' && outcome.error instanceof HttpBudgetUnscheduledError,
      'an expired queue wait is a never-dispatched budget refusal, not a load verdict')
    assert.ok(performance.now() - started < 1_000,
      'the wait cap bounds the queue wait instead of holding first paint behind a lease-length wait')
  } finally {
    restore()
    resetHttpBudgetForTests()
  }
})

test('collectExtraRows: a page-budget bundle wait expiry defers the row without a source diagnostic', async (t) => {
  // design 26 §D7 ③：bundle 槽的「排队等待上限」（wait cap，不是 queueDeadline）到期会把请求
  // 结算成 unscheduled（从未派发）——这不是来源裁决：本 boot 丢掉该行、由 graph-return 重试，
  // 绝不写 bundle-load-failed 来源诊断，也绝不能以干净的 ok 收尾。
  stubFetch(t, 200, envelope([row('@scope/queued-bundle')]))
  const consoleCapture = captureConsoleError(t)
  const diagnostics: { state?: string; pluginId?: string }[] = []
  const rows = await collectExtraRows('budget-wait', '/api/i/budget-wait', {
    loadModuleBundle: async () => {
      throw new HttpBudgetUnscheduledError('aborted', 15_000)
    },
    reportDiagnostic: (_sourceId, next) => { diagnostics.push(next) },
  })
  assert.deepEqual(rows, [], 'the deferred row is dropped for this boot')
  assert.ok(!diagnostics.some(entry => entry.state === 'bundle-load-failed'),
    'a page-budget wait expiry must never become a source diagnostic')
  assert.ok(!diagnostics.some(entry => entry.state === 'ok'),
    'a boot that dropped rows is never a clean ok')
  assert.match(consoleCapture.messages.join('\n'), /deferred by the page HTTP budget \(no source verdict\)/)
})

test('collectExtraRows: a recovery the host answered (503) is a source fact and still throws', async (t) => {
  resetHttpBudgetForTests()
  const restore = configureHttpBudgetForTests({ totalMax: 4, localReserve: 0 })
  let calls = 0
  stubFetchImpl(t, (async () => {
    calls += 1
    if (calls === 1) {
      return graphResponse(envelope([{ id: '@scope/broken', url: '/plugins/??@scope/broken&rev=abc123', rev: 'abc123', immediately: true }]))
    }
    return new Response(JSON.stringify({ code: 'instance_unavailable', error: 'not ready' }), { status: 503 })
  }) as unknown as typeof fetch)
  try {
    await assert.rejects(
      collectExtraRows('recovery-host-answered', '/api/i/recovery-host-answered', {
        loadModuleBundle: async () => { throw new Error('bundle exploded') },
        reportDiagnostic: () => {},
        onGraphUnavailable: () => {},
        retry: { attempts: 1, delayMs: 0, sleep: async () => {} },
      }),
      /bundle exploded/u,
      'a host answer that still fails the row keeps the original boot failure (never a page-budget deferral)',
    )
  } finally {
    resetHttpBudgetForTests()
    restore()
  }
})

test('collectExtraRows: a 503 window re-arms the graph budget after the serving gate', async (t) => {
  resetHttpBudgetForTests()
  const { calls } = stubFetch(t, 503, { code: 'instance_unavailable', error: 'not ready' })
  const originalNow = Date.now
  let fakeNow = originalNow()
  Date.now = () => fakeNow
  t.after(() => { Date.now = originalNow })
  let waits = 0
  await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => { throw new Error('no rows to load') },
    reportDiagnostic: () => {},
    onGraphUnavailable: () => {},
    waitForServing: async () => {
      waits += 1
      assert.equal(calls.length, 1, 'the first confirmed startup response hands off immediately')
      fakeNow += 10_000
      return true
    },
    retry: { attempts: 10, delayMs: 600, sleep: async (ms) => { fakeNow += ms } },
  })
  assert.equal(waits, 1)
  assert.ok(calls.length >= 9, 'the serving gate re-arms a fresh attempt budget after the wait')
})

test('collectExtraRows: a cancelled observation never settles a gap', async (t) => {
  // WebKit 把被打断的 fetch 报成 `TypeError: Fetch is aborted`（挂载被取代 / 我们自己的拆除 /
  // 页面被节流都走这一形）。取消不是来源事实（design 14 §D4 的 I5 推广到活性证据），
  // 所以 boot 绝不能上浮 onGraphUnavailable——旧形态正是这样把缺口钉在来源上，只有重载能清。
  const abort = new Error('Fetch is aborted')
  abort.name = 'TypeError'
  stubFetchImpl(t, (() => Promise.reject(abort)) as unknown as typeof fetch)
  const gaps: string[] = []
  const diagnostics: string[] = []
  const rows = await collectExtraRows('cancelled-a', '/api/i/cancelled-a', {
    loadModuleBundle: async () => { throw new Error('unreachable: no rows to load') },
    reportDiagnostic: (_sourceId, diagnostic) => { diagnostics.push(String((diagnostic as { state?: unknown }).state)) },
    onGraphUnavailable: (_message, kind) => { gaps.push(kind) },
    retry: { attempts: 2, delayMs: 0, sleep: async () => {} },
  })
  assert.deepEqual(rows, [])
  assert.deepEqual(gaps, [], 'cancellation is not a source fact')
  assert.deepEqual(diagnostics, ['graph-unreachable'], 'the cancellation stays diagnosable')
})

test('collectExtraRows: a real channel failure still reports the gap (cancellation never hides it)', async (t) => {
  stubFetchImpl(t, (() => Promise.reject(new Error('socket hang up'))) as unknown as typeof fetch)
  const gaps: string[] = []
  await collectExtraRows('channel-fail-a', '/api/i/channel-fail-a', {
    loadModuleBundle: async () => { throw new Error('unreachable: no rows to load') },
    onGraphUnavailable: (_message, kind) => { gaps.push(kind) },
    retry: { attempts: 2, delayMs: 0, sleep: async () => {} },
  })
  assert.deepEqual(gaps, ['graph-unavailable'])
})

test('boot graph deadlines retain scheduling provenance for both fetch and response-body expiry', async t => {
  for (const timing of ['before-dispatch', 'fetch', 'body']) {
    await t.test(timing, async test => {
      resetPageScheduleForTests()
      resetEvidenceLogForTests()
      test.after(() => {
        resetPageScheduleForTests()
        resetEvidenceLogForTests()
      })
      let now = Date.now()
      test.mock.method(Date, 'now', () => now)
      notePageTick(now)
      const pause = () => {
        now += 2_000
        notePageTick(now)
      }
      if (timing === 'before-dispatch') pause()
      const timeout = new DOMException('the request timed out', 'TimeoutError')
      stubFetchImpl(test, (async () => {
        if (timing === 'body') {
          const response = new Response('{}')
          response.json = async () => { pause(); throw timeout }
          return response
        }
        if (timing === 'fetch') pause()
        throw timeout
      }) as typeof fetch)
      const gaps: string[] = []
      await collectExtraRows('deadline-check', '/api/i/deadline-check', {
        loadModuleBundle: async () => { throw new Error('unreachable: no rows to load') },
        onGraphUnavailable: (_message, kind) => { gaps.push(kind) },
        retry: { attempts: 1, delayMs: 0, sleep: async () => {} },
      })
      const sourceDeadline = timing === 'before-dispatch'
      assert.deepEqual(gaps, sourceDeadline ? ['graph-unavailable'] : [])
      assert.deepEqual(readEvidenceLog().filter(entry => entry.owner === 'host-graph').map(entry => [entry.verdict, entry.booked]),
        [sourceDeadline ? ['deadline', true] : ['unscheduled', false]])
    })
  }
})

/** Install an arbitrary fetch implementation for one test; t.after restores the original. */
function stubFetchImpl(t: TestContext, impl: typeof fetch): void {
  const original = globalThis.fetch
  globalThis.fetch = impl
  t.after(() => { globalThis.fetch = original })
}

const envelope = (entries: unknown, release?: { version: string; commit?: string }) => ({
  rpcId: 'r1',
  result: { ok: true, value: { rev: 'graph-rev', ...(release === undefined ? {} : { release }), entries } },
})

/** One graph answer for the fixtures that need a DIFFERENT graph per fetch call. */
const graphResponse = (body: unknown): Response => new Response(JSON.stringify(body), {
  status: 200, headers: { 'content-type': 'application/json' },
})

/** A merged kernel row for `id` under basePath (combo-form url, rev abc123). */
const extra = (id: string, basePath = '/api/i/local', over: Partial<ExtraModuleRow> = {}): ExtraModuleRow => {
  const url = `${basePath}/plugins/??${id}&rev=abc123`
  return { id, url, initialUrl: url, rev: 'abc123', isolation: { script: false, style: false }, inject: [], external: [], ...over }
}

test('fetchHostGraph: success resolves the entries, carrying optional fields', async (t) => {
  stubFetch(t, 200, envelope([
    row('@scope/pkg-a', { inject: ['@deepseek-ai/dsh-client-store'], immediately: true }),
    row('@deepseek-ai/dsh-client-hmr'),
  ]))
  const answer = await fetchHostGraph('/api/i/local')
  assert.deepEqual(answer?.rows, [
    { id: '@scope/pkg-a', url: '/plugins/??@scope/pkg-a&rev=abc123', rev: 'abc123', inject: ['@deepseek-ai/dsh-client-store'], immediately: true },
    { id: '@deepseek-ai/dsh-client-hmr', url: '/plugins/??@deepseek-ai/dsh-client-hmr&rev=abc123', rev: 'abc123' },
  ])
  assert.equal(answer?.release, undefined, 'an older host publishes no release identity')
})

test('fetchHostGraph: publishes the host release identity when the wire carries one', async (t) => {
  stubFetch(t, 200, envelope([row('@scope/pkg')], { version: '0.2.1-rc.2', commit: '332895e' }))
  const answer = await fetchHostGraph('/api/i/local')
  assert.deepEqual(answer?.release, { version: '0.2.1-rc.2', commit: '332895e' })
})

test('fetchHostGraph: a malformed release never fails the graph (entries are boot-critical)', async (t) => {
  stubFetch(t, 200, {
    rpcId: 'r1',
    result: { ok: true, value: { rev: 'graph-rev', release: { version: 7 }, entries: [row('@scope/pkg')] } },
  })
  const answer = await fetchHostGraph('/api/i/local')
  assert.equal(answer?.release, undefined, 'an unusable release is absent, not a malformed graph')
  assert.equal(answer?.rows.length, 1)
})

test('fetchHostGraph: carries the row `external` requests (BootModuleRow parity)', async (t) => {
  // The wire `external` field must be preserved at parse: an extra row's exact
  // non-inject module requests must reach the merge, since the cases the chamber
  // merge cannot satisfy (a request onto a covered id no registration answers)
  // are otherwise invisible. The unsatisfiable-dependency diagnostic below
  // matches against it.
  stubFetch(t, 200, envelope([
    row('@scope/pkg-ext', { external: ['@deepseek-ai/dsh-client-ui-tool/client', '@deepseek-ai/dsh-client-ui-dockkit'] }),
    row('@scope/pkg-no-ext'),
  ]))
  const answer = await fetchHostGraph('/api/i/local')
  assert.ok(answer !== null, 'a 200 envelope with entries never resolves null')
  assert.deepEqual(answer.rows[0]!.external, [
    '@deepseek-ai/dsh-client-ui-tool/client', '@deepseek-ai/dsh-client-ui-dockkit',
  ])
  assert.equal(answer.rows[1]!.external, undefined, 'an omitted wire field stays omitted')
})

test('fetchHostGraph: a malformed optional field throws (A4: upstream optionalStringArray)', async (t) => {
  // The optional string-array fields are
  // validated by upstream's own helper (manifest.ts `optionalStringArray`), the
  // one its `parseBootManifest` uses for this same wire. A present-but-malformed
  // field therefore fails the fetch LOUD (the boot then degrades to no profile
  // plugins with a named diagnostic) instead of being dropped silently — a
  // silently dropped `external` would erase the unsatisfiable require edges the
  // diagnostic below exists to name.
  for (const bad of [
    { external: ['ok', 7] as unknown as string[] },
    { inject: 'slots' as unknown as string[] },
  ]) {
    stubFetch(t, 200, envelope([row('@scope/pkg-bad', bad)]))
    await assert.rejects(
      () => fetchHostGraph('/api/i/local'),
      /must be a string array/,
      `a malformed ${Object.keys(bad)[0]} must throw, never merge`,
    )
  }
  // A malformed `immediately` is the same class of wire error.
  stubFetch(t, 200, envelope([row('@scope/pkg-bad-flag', { immediately: 'yes' as unknown as boolean })]))
  await assert.rejects(() => fetchHostGraph('/api/i/local'), /immediately/)
})

test('fetchHostGraph: wire call targets the per-instance proxy with a client-request envelope', async (t) => {
  const stub = stubFetch(t, 200, envelope([]))
  await fetchHostGraph('/api/i/ssh-42')
  assert.equal(stub.calls.length, 1)
  assert.equal(stub.calls[0].url, '/api/i/ssh-42/api/clientGraph/graph')
  const init = stub.calls[0].init
  assert.equal(init.method, 'POST')
  assert.deepEqual((init.headers as Record<string, string>)['content-type'], 'application/json')
  assert.ok(init.signal instanceof AbortSignal)
  const body = JSON.parse(String(init.body))
  assert.equal(body.type, 'client-request')
  assert.equal(body.method, 'clientGraph/graph')
  assert.deepEqual(body.payload, { args: {} })
  assert.equal(typeof body.rpcId, 'string')
})

test('fetchHostGraph: 503 instance_unavailable resolves null (instance not ready)', async (t) => {
  stubFetch(t, 503, { code: 'instance_unavailable', error: 'instance not ready' })
  assert.equal(await fetchHostGraph('/api/i/local'), null)
})

test('fetchHostGraph: 503 without instance_unavailable throws', async (t) => {
  stubFetch(t, 503, { code: 'other' })
  await assert.rejects(fetchHostGraph('/api/i/local'), /HTTP 503/)
})

test('fetchHostGraph: other non-2xx throws', async (t) => {
  stubFetch(t, 500, {})
  await assert.rejects(fetchHostGraph('/api/i/local'), /HTTP 500/)
})

test('fetchHostGraph: transport failure throws', async (t) => {
  stubFetch(t, 200, new Error('network down'))
  await assert.rejects(fetchHostGraph('/api/i/local'), /宿主启动图不可达：network down/)
})

test('fetchHostGraph: business failure (result.ok false) throws with the host error', async (t) => {
  stubFetch(t, 200, { rpcId: 'r1', result: { ok: false, error: { code: 'boom', message: 'graph exploded' } } })
  await assert.rejects(fetchHostGraph('/api/i/local'), /graph 调用失败：graph exploded/)
})

test('collectExtraRows: an RPC missing-method message reports not-injected even with a generic code', async (t) => {
  stubFetch(t, 200, {
    rpcId: 'r1',
    result: { ok: false, error: { code: 'rpc_failed', message: 'unknown method clientGraph/graph' } },
  })
  captureConsoleError(t)
  let diagnostic: { state: string } | undefined
  assert.deepEqual(await collectExtraRows('legacy-rpc', '/api/i/legacy-rpc', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  }), [])
  assert.equal(diagnostic?.state, 'not-injected')
})

test('collectExtraRows: concurrent consumers await one shared bundle load', async (t) => {
  const id = '@scope/concurrent-shared-load'
  stubFetch(t, 200, envelope([row(id)]))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let loads = 0
  const loadModuleBundle = async (): Promise<void> => {
    loads += 1
    await gate
  }
  const first = collectExtraRows('concurrent-a', '/api/i/local', { loadModuleBundle })
  const second = collectExtraRows('concurrent-b', '/api/i/ssh-b', { loadModuleBundle })
  let secondSettled = false
  void second.finally(() => { secondSettled = true })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(loads, 1)
  assert.equal(secondSettled, false, 'a duplicate consumer must wait until the shared bundle is actually loaded')
  release()
  await Promise.all([first, second])
  assert.equal(loads, 1)
})

test('collectExtraRows: a shared concurrent rejection fails every waiter and remains retryable', async (t) => {
  const id = '@scope/concurrent-shared-failure'
  stubFetch(t, 200, envelope([row(id)]))
  let loads = 0
  let shouldFail = true
  const loadModuleBundle = async (): Promise<void> => {
    loads += 1
    if (shouldFail) throw new Error('shared load failed')
  }
  const results = await Promise.allSettled([
    collectExtraRows('failure-a', '/api/i/local', { loadModuleBundle }),
    collectExtraRows('failure-b', '/api/i/ssh-b', { loadModuleBundle }),
  ])
  // The owner's ordinary failure runs its bounded recovery retry (load 2)
  // before failing loud; the shared-load waiter fails loud immediately.
  assert.equal(loads, 2)
  assert.ok(results.every(result => result.status === 'rejected'))
  shouldFail = false
  await collectExtraRows('failure-retry', '/api/i/local', { loadModuleBundle })
  assert.equal(loads, 3)
})

test('collectExtraRows: a timed-out script is not duplicated and a late load converges to success', async (t) => {
  const id = '@scope/late-timeout-tombstone'
  stubFetch(t, 200, envelope([row(id)]))
  let loads = 0
  let settleOutcome!: (loaded: boolean) => void
  const bundleOutcome = new Promise<boolean>(resolve => { settleOutcome = resolve })
  const timeout = new BundleLoadTimeoutError('bundle timed out', bundleOutcome)
  const loadModuleBundle = async (): Promise<void> => {
    loads += 1
    throw timeout
  }
  await assert.rejects(collectExtraRows('timeout-a', '/api/i/local', { loadModuleBundle }), /timed out/)
  await assert.rejects(collectExtraRows('timeout-b', '/api/i/ssh-b', { loadModuleBundle }), /timed out/)
  assert.equal(loads, 1, 'a second source must reuse the tombstone, not execute another URL')
  settleOutcome(true)
  await bundleOutcome
  await new Promise(resolve => setTimeout(resolve, 0))
  await collectExtraRows('timeout-recovered', '/api/i/local', { loadModuleBundle })
  assert.equal(loads, 1, 'the late script registered the factory; recovery must reuse it')
})

test('collectExtraRows: a timed-out script that later errors becomes retryable', async (t) => {
  const id = '@scope/late-timeout-error'
  stubFetch(t, 200, envelope([row(id)]))
  let loads = 0
  let settleOutcome!: (loaded: boolean) => void
  const bundleOutcome = new Promise<boolean>(resolve => { settleOutcome = resolve })
  const timeout = new BundleLoadTimeoutError('bundle timed out', bundleOutcome)
  const loadModuleBundle = async (): Promise<void> => {
    loads += 1
    if (loads === 1) throw timeout
  }
  await assert.rejects(collectExtraRows('timeout-error-a', '/api/i/local', { loadModuleBundle }), /timed out/)
  settleOutcome(false)
  await bundleOutcome
  await new Promise(resolve => setTimeout(resolve, 0))
  await collectExtraRows('timeout-error-retry', '/api/i/local', { loadModuleBundle })
  assert.equal(loads, 2)
})

test('fetchHostGraph: malformed envelope/rows throw loud (never silently merged)', async (t) => {
  const cases: { status: number; body: unknown; match: RegExp }[] = [
    { status: 200, body: 'not-json', match: /envelope 不是合法 JSON/ },
    { status: 200, body: { rpcId: 'r1' }, match: /envelope 缺少 result/ },
    { status: 200, body: envelope('not-an-array'), match: /result.value.entries 必须是数组/ },
    { status: 200, body: envelope([row('a', { rev: 7 as unknown as string })]), match: /必须携带 string id\/url\/rev/ },
    { status: 200, body: envelope([42]), match: /entry 不是对象/ },
  ]
  for (const c of cases) {
    stubFetch(t, c.status, c.body)
    await assert.rejects(fetchHostGraph('/api/i/local'), c.match)
  }
})

test('fetchHostGraph: every channel verdict equals the shared classifier single source', async (t) => {
  // The boot fetch and client-core's recheck must answer the same wire question
  // identically (audit arch-03 P2-2). For every branch, the thrown error's
  // message/state is compared with the shared classifier's verdict verbatim; a
  // local re-spelling or a re-grown status branch fails this test.
  const cases: { status: number; body: unknown }[] = [
    { status: 404, body: {} },
    { status: 500, body: {} },
    { status: 200, body: { rpcId: 'r1', result: { ok: false, error: { code: 'boom', message: 'graph exploded' } } } },
    { status: 200, body: { rpcId: 'r1', result: { ok: false, error: { code: 'rpc_failed', message: 'unknown method clientGraph/graph' } } } },
    { status: 200, body: { rpcId: 'r1' } },
    { status: 200, body: envelope('not-an-array') },
    { status: 200, body: envelope([42]) },
    { status: 200, body: envelope([{ id: 'x', url: '/plugins/x' }]) },
  ]
  let current = cases[0]!
  stubFetchImpl(t, (async () => new Response(JSON.stringify(current.body), {
    status: current.status,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch)
  for (const c of cases) {
    current = c
    const verdict = classifyPluginGraphOutcome({
      status: c.status,
      ok: c.status >= 200 && c.status < 300,
      body: c.status === 200 ? c.body : undefined,
      jsonError: undefined,
    })
    assert.ok(verdict.kind === 'channel' || verdict.kind === 'malformed', JSON.stringify(c))
    const expectedMessage = verdict.message
    const expectedState = verdict.kind === 'channel' ? verdict.state : undefined
    await assert.rejects(fetchHostGraph('/api/i/local'), (error: unknown) => {
      const thrown = error as Error & { diagnosticState?: string }
      assert.equal(thrown.message, expectedMessage, JSON.stringify(c))
      if (expectedState !== undefined) {
        assert.equal(thrown.diagnosticState, expectedState, JSON.stringify(c))
      }
      return true
    })
  }
  // The renderer-only optional-field gate takes its copy from the same source.
  current = { status: 200, body: envelope([row('@scope/bad-flag', { immediately: 'yes' as unknown as boolean })]) }
  await assert.rejects(fetchHostGraph('/api/i/local'), (error: unknown) => {
    assert.equal((error as Error).message, graphEntryImmediatelyMessage({ id: '@scope/bad-flag' }))
    return true
  })
  // The pre-ready 503 probe stays null — no channel classification is thrown.
  current = { status: 503, body: { code: 'instance_unavailable' } }
  assert.equal(await fetchHostGraph('/api/i/local'), null)
})
test('dedupeCoveredRows: drops covered ids, keeps extras, preserves optional fields', () => {
  const covered = ['@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-session']
  const entries = [
    row('@deepseek-ai/dsh-client-ui-sidebar'),
    row('@deepseek-ai/dsh-client-ui-session'),
    row('@scope/user-plugin', { immediately: true }),
  ]
  assert.deepEqual(dedupeCoveredRows(entries, covered), [
    { id: '@scope/user-plugin', url: '/plugins/??@scope/user-plugin&rev=abc123', rev: 'abc123', immediately: true },
  ])
})

test('dedupeCoveredRows: covered set is O(1) per row and tolerates duplicate covered ids', () => {
  const covered = ['a', 'a', 'b']
  assert.deepEqual(dedupeCoveredRows([row('a'), row('b'), row('c')], covered).map(r => r.id), ['c'])
})

test('toExtraRows: normalizes root-relative and document-relative bundle urls, drops unsafe ones', () => {
  const rows = [
    row('@scope/pkg', { inject: ['x'], immediately: true }),
    row('pkg-absolute', { url: 'https://cdn.example/plugins/p/client.js?rev=r', rev: 'r' }),
    row('pkg-protocol-relative', { url: '//cdn.example/plugins/p/client.js?rev=r', rev: 'r' }),
    row('pkg-relative', { url: 'plugins/p/client.js?rev=r', rev: 'r' }),
    row('pkg-traversal', { url: '../../outside/p.js', rev: 'r' }),
    row('pkg-doc-combo', { url: 'plugins/??a.js,b.js&rev=r', rev: 'r' }),
  ]
  const out: ExtraModuleRow[] = toExtraRows(rows, '/api/i/ssh-42')
  assert.deepEqual(out.map((r) => r.id), ['@scope/pkg', 'pkg-relative', 'pkg-doc-combo'])
  assert.equal(out[0].url, '/api/i/ssh-42/plugins/??@scope/pkg&rev=abc123')
  // document-relative 行必须归一进实例前缀（整行丢弃会让实例丢光 profile 插件）
  assert.equal(out[1].url, '/api/i/ssh-42/plugins/p/client.js?rev=r')
  assert.equal(out[2].url, '/api/i/ssh-42/plugins/??a.js,b.js&rev=r', 'combo 语法原样随行')
})

test('normalizeBundleUrl: 两种相对形态都接，scheme/协议相对/穿越/反斜杠一律拒', () => {
  assert.equal(normalizeBundleUrl('/plugins/p/x.js?rev=r', '/api/i/one'), '/api/i/one/plugins/p/x.js?rev=r')
  assert.equal(normalizeBundleUrl('plugins/p/x.js?rev=r', '/api/i/one'), '/api/i/one/plugins/p/x.js?rev=r')
  assert.equal(normalizeBundleUrl('https://evil/x.js', '/api/i/one'), null)
  assert.equal(normalizeBundleUrl('//evil/x.js', '/api/i/one'), null)
  assert.equal(normalizeBundleUrl('data:text/javascript,1', '/api/i/one'), null)
  assert.equal(normalizeBundleUrl('../../x.js', '/api/i/one'), null)
  assert.equal(normalizeBundleUrl('a/../../x.js', '/api/i/one'), null)
  assert.equal(normalizeBundleUrl('plugins\\p\\x.js', '/api/i/one'), null)
  assert.equal(normalizeBundleUrl('', '/api/i/one'), null)
})

test('toExtraRows: passes `external` through to the kernel row (never dropped, never invented)', () => {
  // The kernel row type (BootModuleRow) carries `external` as a
  // required array; the merge mirrors it exactly — the parsed requests when the
  // wire had them, [] when it did not.
  const out = toExtraRows([
    row('@scope/ext', { external: ['@deepseek-ai/dsh-client-ui-tool/client'] }),
    row('@scope/no-ext'),
    // A poisoned host graph must not steer the loader off-origin: the row is
    // still dropped whole, external or not.
    row('@scope/bad-url', { url: 'https://cdn.example/plugins/p.js', external: ['x'] }),
  ], '/api/i/local')
  assert.deepEqual(out, [
    extra('@scope/ext', '/api/i/local', { external: ['@deepseek-ai/dsh-client-ui-tool/client'] }),
    extra('@scope/no-ext'),
  ])
})

test('findUnsatisfiableExternalDependencies: names covered requires no registration answers', () => {
  // Covered rows are filtered out of the host graph, so the module table is the
  // only possible source — and it answers the composite's first-screen factories,
  // the seed platform words plus the two kernel-adopted ids, NOTHING else covered —
  // the deliberate skips are never loaded, the deferred families are mounted via `ctx.plugin` but
  // never registered, and page-own / replaced official rows register nothing.
  // Not a timing distinction: those requires miss at create AND later.
  const deferredId = DEFERRED_EXTRA_ROW_IDS[0]!
  const otherDeferredId = DEFERRED_EXTRA_ROW_IDS[1]!
  const coveredFactoryId = CHAMBER_COVERED_FACTORY_IDS[0]!
  const skipId = '@deepseek-ai/dsh-client-hmr'
  const kernelAdoptedId = UI_RENDERER_ID
  assert.ok(CHAMBER_COVERED_IDS.includes(skipId), 'the fixture skip is a covered id')
  assert.ok(!CHAMBER_COVERED_FACTORY_IDS.includes(skipId), 'the fixture skip has no factory')
  assert.ok(CHAMBER_COVERED_IDS.includes(kernelAdoptedId), 'the kernel-adopted id is a covered id')
  assert.ok(!CHAMBER_COVERED_FACTORY_IDS.includes(kernelAdoptedId), 'and has no composite factory')
  // A platform seed word is covered yet has NO composite factory: the seed answers it,
  // so the predicate's satisfied set must include it (dropping SEED_PLATFORM_IDS from
  // host-graph.ts turns this fixture red).
  const seedWord = '@deepseek-ai/dsh-client-store'
  assert.ok(CHAMBER_COVERED_IDS.includes(seedWord), 'the fixture seed word is covered')
  assert.ok(!CHAMBER_COVERED_FACTORY_IDS.includes(seedWord), 'the fixture seed word has no composite factory')
  assert.ok(SEED_PLATFORM_IDS.includes(seedWord), 'the fixture seed word is a seed platform word')
  const rows: ExtraModuleRow[] = [
    {
      id: 'a', url: '/plugins/a', initialUrl: '/plugins/a', rev: 'r', isolation: { script: false, style: false }, inject: [],
      // The `/client` subpath form (upstream stripClientSuffix) and the bare id are
      // the SAME dependency: reported once, stripped. A first-screen factory, a covered
      // seed word (answered by the page seed) and a kernel-adopted id are satisfied; the
      // kept peer is outside the judged domain.
      external: [
        `${deferredId}/client`, deferredId, `${coveredFactoryId}/client`, `${skipId}/client`,
        `${kernelAdoptedId}/client`, `${seedWord}/client`, seedWord, '@scope/kept-peer',
      ],
    },
    {
      id: 'b', url: '/plugins/b', initialUrl: '/plugins/b', rev: 'r', isolation: { script: false, style: false }, inject: [],
      external: [otherDeferredId, MODULES_ID],
    },
    { id: 'c', url: '/plugins/c', initialUrl: '/plugins/c', rev: 'r', isolation: { script: false, style: false }, inject: [], external: [] },
  ]
  assert.deepEqual(findUnsatisfiableExternalDependencies(rows), [
    { rowId: 'a', dependencies: [deferredId, skipId] },
    { rowId: 'b', dependencies: [otherDeferredId] },
  ])
  assert.ok(!CHAMBER_COVERED_FACTORY_IDS.includes(deferredId), 'a deferred id must NOT be a registered factory')
})

test('the kernel-adopted id set stays lockstep with boot-rows.ts / boot.ts (the predicate keys on it)', () => {
  // findUnsatisfiableExternalDependencies treats `dsh-client-modules` and
  // `dsh-client-ui-renderer` as resolvable because the boot kernel registers both
  // BEFORE any extra row runs. If that registration or the id constants move, the
  // predicate would report a satisfiable require as `bundle-load-failed`.
  assert.equal(MODULES_ID, '@deepseek-ai/dsh-client-modules', 'the imported constant is the id the predicate names')
  assert.equal(UI_RENDERER_ID, '@deepseek-ai/dsh-client-ui-renderer')
  const root = join(import.meta.dirname, '..', '..', '..', '..')
  const boot = stripComments(readFileSync(join(root, 'packages/dsh-client-web/src/boot.ts'), 'utf8'))
  // The registration SET, not just presence: a third `target.load` would adopt
  // another row and invalidate the predicate until KERNEL_ADOPTED_IDS grows too.
  // Tolerant of whitespace/extra keys after `id`: a third registration must not slip
  // past merely because its options line reformatted.
  const registered = [...boot.matchAll(/target\.load\(\{\s*id:\s*(\w+)/g)].map(match => match[1]!)
  assert.deepEqual(
    [...new Set(registered)].sort(),
    ['MODULES_ID', 'UI_RENDERER_ID'],
    'the kernel adopts exactly these two rows',
  )
  for (const constant of ['MODULES_ID', 'UI_RENDERER_ID']) {
    assert.match(boot, new RegExp(`registration\\.id === ${constant}`), `${constant} presence check`)
  }
})

test('the platform 11 words are a disjoint seed / provided / composite-factory partition', () => {
  // The module table answers PLATFORM_MODULES from THREE owners, and a word answered
  // twice is boot-fatal: the seed registers at creation, the composite boot row PROVIDES
  // its five ids first (assertMayProvide), and covered factories register at bundle
  // execution. This arm pins the partition against the actual source of each owner.
  const words = [...PLATFORM_MODULES]
  const seeded = [...SEED_PLATFORM_IDS]
  const provided = [...PROVIDED_PLATFORM_IDS]
  const composite = [...COMPOSITE_PLATFORM_MODULES]
  assert.deepEqual(seeded, [...SEEDED_PLATFORM_MODULES],
    'chamber-covered SEED_PLATFORM_IDS must mirror the shipped dsh-client-web seed')
  assert.deepEqual(provided, [...PROVIDED_PLATFORM_MODULES],
    'chamber-covered PROVIDED_PLATFORM_IDS must mirror the shipped dsh-client-web provided set')
  assert.deepEqual([...seeded, ...provided, ...composite].sort(), [...words].sort(),
    'PLATFORM_MODULES = seed words + provided ids + composite-answered words')
  assert.equal(new Set([...seeded, ...provided, ...composite]).size, words.length, 'the three owners are disjoint')
  assert.equal(words.length, 11, 'the upstream platform oracle keeps all 11 identities')
  // M05-B′: upstream alpha.4's seed is 3 words; React/ReactDOM/TanStack Virtual are
  // PROVIDED by the composite immediately row, not seeded.
  assert.deepEqual(seeded, ['@deepseek-ai/cordis', 'zod', '@deepseek-ai/dsh-client-store'])
  assert.deepEqual(provided, ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@tanstack/react-virtual'])
  for (const word of composite) {
    assert.ok(CHAMBER_COVERED_FACTORY_IDS.includes(word), word + ' must be answered by a covered factory')
  }
  // The composite's own bundle must not re-register a seed word; the provides map is the
  // only framework supply (read as source text: importing chamber-entry pulls React).
  const root = join(import.meta.dirname, '..', '..', '..', '..')
  const entry = readFileSync(join(root, 'packages/renderer/src/chamber-entry.ts'), 'utf8')
  assert.doesNotMatch(entry, /import \* as Store from '@deepseek-ai\/dsh-client-store'/, 'the store word must not be imported as a composite factory')
  assert.doesNotMatch(entry, /\['@deepseek-ai\/dsh-client-store',/, 'the store word must never be a COVERED_FACTORIES row')
  assert.match(entry, /provides: PLATFORM_PROVIDES/, 'the composite boot row must carry the provided ids')
  const factories = new Set(CHAMBER_COVERED_FACTORY_IDS)
  assert.deepEqual(
    [...seeded, ...provided].filter(word => factories.has(word)),
    [],
    'a seed/provided word must never also be a composite factory: a second registration is boot-fatal',
  )
})

test('the ui-react host row stays covered because the composite PROVIDES those ids', () => {
  // Upstream alpha.4 moved React/React DOM/TanStack Virtual out of its web seed into the
  // `immediately` row `@deepseek-ai/dsh-client-ui-react` (bundle `provides`), so an alpha.4
  // host graph always emits that row. The chamber composite provides the SAME ids from its
  // own immediately boot row (react-provides.ts); loading the host row too would make a
  // second provider register them and the module system rejects that whole boot.
  const id = '@deepseek-ai/dsh-client-ui-react'
  assert.ok(CHAMBER_COVERED_IDS.includes(id), 'the alpha.4 ui-react row must be deduped by the covered set')
  assert.ok(!CHAMBER_COVERED_FACTORY_IDS.includes(id), 'the ids are provided, not factory-registered: the row must never be a factory')
  assert.deepEqual([...PROVIDED_PLATFORM_IDS].sort(),
    ['@tanstack/react-virtual', 'react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
    'the composite boot row provides exactly the vendored ui-react provides map')
  for (const word of PROVIDED_PLATFORM_IDS) {
    assert.equal(SEED_PLATFORM_IDS.includes(word), false, word + ' must NOT be seeded: the composite provides it')
  }
})

test('collectExtraRows: a require onto a skipped covered id is named with the real reason', async (t) => {
  const id = '@scope/f1-needs-account-skip'
  const skipId = '@deepseek-ai/dsh-client-hmr'
  stubFetch(t, 200, envelope([row(id, { external: [`${skipId}/client`] })]))
  const consoleCapture = captureConsoleError(t)
  const diagnostics: { state: string; pluginId?: string; message?: string }[] = []
  await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostics.push(next) },
  })
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.state, 'bundle-load-failed')
  assert.equal(diagnostics[0]!.pluginId, id)
  assert.match(diagnostics[0]!.message ?? '', new RegExp(`${id} → ${skipId}`), 'the row→id edge is named')
  assert.match(diagnostics[0]!.message ?? '', /任何时刻都拿不到/)
  assert.doesNotMatch(diagnostics[0]!.message ?? '', /延迟注册者|永不加载\)/, 'no non-existent timing claim')
  assert.match(consoleCapture.messages.join('\n'), /dsh-client-hmr/)
})

test('collectExtraRows: an `external` request onto a deferred family id reports the NAMED diagnostic', async (t) => {
  const id = '@scope/f1-needs-deferred-tool'
  stubFetch(t, 200, envelope([
    row(id, { external: ['@deepseek-ai/dsh-client-ui-tool/client'] }),
  ]))
  const consoleCapture = captureConsoleError(t)
  const diagnostics: { state: string; pluginId?: string; message?: string }[] = []
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostics.push(next) },
  })
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0]!.external, ['@deepseek-ai/dsh-client-ui-tool/client'], 'the field survives the merge')
  // Not the silent 'ok': the page-level diagnostic names the row and the
  // dependency this boot can never satisfy (bundle-load-failed is the only
  // "this row cannot materialize" state in the shared diagnostic union, and
  // it is a boot fact — a channel recheck must never heal it away).
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.state, 'bundle-load-failed')
  assert.equal(diagnostics[0]!.pluginId, id)
  assert.match(diagnostics[0]!.message ?? '', /@deepseek-ai\/dsh-client-ui-tool/)
  // The deferred cluster is NOT "late": its chunk is mounted with `ctx.plugin` and
  // never registers a module-table factory, so the require misses at every moment —
  // the copy must not claim a delayed registration that never happens.
  assert.match(diagnostics[0]!.message ?? '', /任何时刻都拿不到/)
  assert.match(diagnostics[0]!.message ?? '', /ctx\.plugin/)
  assert.doesNotMatch(diagnostics[0]!.message ?? '', /延迟注册者|boot 之后|永不加载\)/)
  // The copy must NAME the ids it means: dropping the interpolation would leave a
  // message that still reads plausibly while pointing at nothing.
  assert.match(
    diagnostics[0]!.message ?? '',
    new RegExp(MODULES_ID + ' / ' + UI_RENDERER_ID),
    'the copy interpolates both kernel-adopted ids',
  )
  // The console line is the operator's copy of the same fact — never the
  // ONLY channel (the diagnostic above is the durable one).
  assert.match(consoleCapture.messages.join('\n'), /@scope\/f1-needs-deferred-tool/)
  assert.match(consoleCapture.messages.join('\n'), /@deepseek-ai\/dsh-client-ui-tool/)
})

test('collectExtraRows: external edges this page CAN satisfy stay unflagged (diagnostic ok)', async (t) => {
  // A first-screen covered id (the composite registers its factory before any
  // row materializes) and a kept peer extra (preloaded by this very call) are
  // both resolvable — no diagnostic, no console noise.
  const peerId = '@scope/f1-kept-peer'
  const consumerId = '@scope/f1-kept-consumer'
  stubFetch(t, 200, envelope([
    row(consumerId, { external: [`${CHAMBER_COVERED_FACTORY_IDS[0]!}/client`, peerId] }),
    row(peerId),
  ]))
  const consoleCapture = captureConsoleError(t)
  const diagnostics: { state: string }[] = []
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostics.push(next) },
  })
  assert.equal(rows.length, 2)
  assert.deepEqual(diagnostics.map(diagnostic => diagnostic.state), ['ok'])
  assert.deepEqual(consoleCapture.messages, [])
})

test('dedupe + toExtraRows compose into the shell merge (covered rows never leak to preload)', () => {
  const entries = [
    row('@deepseek-ai/dsh-client-ui-sidebar'), // page-own: replaced by the chamber sidebar
    row('@deepseek-ai/dsh-client-modules'), // page-own: kernel adopts it
    row('@deepseek-ai/dsh-client-ui-conversation'), // composite-covered
    row('@deepseek-ai/dsh-client-ui-cordis'), // not covered → extra
  ]
  const covered = ['@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-modules', '@deepseek-ai/dsh-client-ui-conversation']
  const extras = toExtraRows(dedupeCoveredRows(entries, covered), '/api/i/local')
  assert.deepEqual(extras, [extra('@deepseek-ai/dsh-client-ui-cordis')])
})

/** Capture console.error into strings for one test; t.after restores it. */
function captureConsoleError(t: TestContext): { messages: string[] } {
  const messages: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => { messages.push(args.map(String).join(' ')) }
  t.after(() => { console.error = original })
  return { messages }
}

test('collectExtraRows: graph channel failure degrades to [] with a console.error', async (t) => {
  stubFetch(t, 200, new Error('network down'))
  const consoleCapture = captureConsoleError(t)
  let diagnostic: { state: string } | undefined
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.deepEqual(rows, [])
  assert.equal(consoleCapture.messages.length, 1)
  assert.match(consoleCapture.messages[0], /instance local host boot-graph fetch failed/)
  assert.match(consoleCapture.messages[0], /network down/)
  assert.equal(diagnostic?.state, 'graph-unreachable')
})

test('collectExtraRows: a missing graph endpoint reports not-injected', async (t) => {
  stubFetch(t, 404, {})
  captureConsoleError(t)
  let diagnostic: { state: string } | undefined
  assert.deepEqual(await collectExtraRows('legacy', '/api/i/legacy', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  }), [])
  assert.equal(diagnostic?.state, 'not-injected')
})

test('collectExtraRows: a local 404 is a chamber-side gap; a remote 404 keeps the no-graph exemption (FIX 6)', async (t) => {
  // The chamber-managed local host always injects its client graph (seed row):
  // a 404 / method-missing answer on `local` is an installation/seed fact, so it
  // must reach the App with its OWN kind and the self-heal. A remote/gateway
  // source may legitimately serve no graph at all — its 404 stays fact-free.
  const localGaps: { message: string; kind: string }[] = []
  stubFetch(t, 404, {})
  captureConsoleError(t)
  assert.deepEqual(await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    onGraphUnavailable: (message, kind) => localGaps.push({ message, kind }),
  }), [])
  assert.equal(localGaps.length, 1, 'the local 404 must not stay silent any more')
  assert.equal(localGaps[0]!.kind, 'local-graph-not-injected')
  assert.match(localGaps[0]!.message, /no profile client plugins/)
  // Same for the envelope's "unknown method" classification (not only HTTP 404).
  const methodGaps: string[] = []
  stubFetch(t, 200, {
    rpcId: 'r1',
    result: { ok: false, error: { code: 'rpc_failed', message: 'unknown method clientGraph/graph' } },
  })
  captureConsoleError(t)
  assert.deepEqual(await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    onGraphUnavailable: (_message, kind) => methodGaps.push(kind),
  }), [])
  assert.deepEqual(methodGaps, ['local-graph-not-injected'])
  const remoteGaps: string[] = []
  stubFetch(t, 404, {})
  captureConsoleError(t)
  assert.deepEqual(await collectExtraRows('ssh-remote', '/api/i/ssh-remote', {
    loadModuleBundle: async () => {},
    onGraphUnavailable: (message) => remoteGaps.push(message),
  }), [])
  assert.deepEqual(remoteGaps, [], 'a remote 404 is the legitimate no-endpoint shape — never a degrade')
})

test('collectExtraRows: an exhausted 503 budget names itself, publishes the diagnostic and returns []', async (t) => {
  // Degrading in TOTAL silence leaves the operator seeing nothing, the
  // connections page still saying 正常, and the App with no fact to self-heal
  // from. A source that only needs longer is recoverable; a source that never
  // serves is at least visible.
  const stub = stubFetch(t, 503, { code: 'instance_unavailable', error: 'instance not ready' })
  const consoleCapture = captureConsoleError(t)
  const noSleep = async () => {}
  const diagnostics: { sourceId: string; state: string }[] = []
  const unavailable: string[] = []
  const gapKinds: string[] = []
  assert.deepEqual(await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    retry: { attempts: 3, delayMs: 1, sleep: noSleep },
    reportDiagnostic: (sourceId, diagnostic) => diagnostics.push({ sourceId, state: diagnostic.state }),
    onGraphUnavailable: (message, kind) => { unavailable.push(message); gapKinds.push(kind) },
  }), [])
  // The transient pre-ready 503 is retried up to the budget, not one-shot.
  assert.equal(stub.calls.length, 3)
  assert.equal(consoleCapture.messages.length, 1)
  assert.match(consoleCapture.messages[0], /boot-graph unavailable/)
  assert.deepEqual(diagnostics, [{ sourceId: 'local', state: 'graph-unreachable' }])
  assert.equal(unavailable.length, 1)
  assert.match(unavailable[0], /no profile client plugins/)
  // The 503 exhaustion is a channel failure, never the local-404 kind.
  assert.deepEqual(gapKinds, ['graph-unavailable'])
})

test('collectExtraRows: a slow source is waited for, then served on a fresh budget (2026-09-10)', async (t) => {
  // Cold local start / restart-straddled attach: the 503 budget alone is far
  // shorter than the spawn, so the boot would lose its whole profile
  // client-plugin set (ui-chat pends on sidebarRight → no conversation view).
  let calls = 0
  stubFetchImpl(t, (() => {
    calls += 1
    // 1..2: still starting (exhausts the 2-attempt budget); 3: after the wait.
    const starting = calls <= 2
    const body = starting
      ? { code: 'instance_unavailable', error: 'instance not ready' }
      : envelope([row('@scope/slow-p1')])
    return Promise.resolve(new Response(JSON.stringify(body), {
      status: starting ? 503 : 200,
      headers: { 'content-type': 'application/json' },
    }))
  }) as typeof fetch)
  const waits: string[] = []
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    retry: { attempts: 2, delayMs: 1, sleep: async () => {} },
    waitForServing: async (instanceId) => { waits.push(instanceId); return true },
  })
  assert.deepEqual(rows.map(entry => entry.id), ['@scope/slow-p1'])
  assert.deepEqual(waits, ['local'], 'the gate is asked exactly once before the fresh budget')
  assert.ok(calls >= 3, 'the fetch runs again after the source started serving')
})

test('collectExtraRows: a gate that never sees the source serve ends degraded (no infinite wait)', async (t) => {
  stubFetch(t, 503, { code: 'instance_unavailable', error: 'instance not ready' })
  const unavailable: string[] = []
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    retry: { attempts: 2, delayMs: 1, sleep: async () => {} },
    waitForServing: async () => false,
    onGraphUnavailable: (message) => unavailable.push(message),
  })
  assert.deepEqual(rows, [])
  assert.equal(unavailable.length, 1)
})

test('collectExtraRows: a REMOTE 404 endpoint (no graph injected) stays a documented non-degrade', async (t) => {
  // The gateway/mobile shape legitimately runs without the graph — that is not
  // a degrade, and the App must NOT be asked to re-boot for it. This boundary is
  // the 404 shape ONLY: every other channel failure reports the degrade fact,
  // because that mount ships a plugin-less shell whose only explanation would be
  // a diagnostic rendered by the packages this very boot failed to load (see the
  // sibling test below).
  // The exemption is REMOTE-only — the chamber-managed local
  // instance's 404 is its own local-graph-not-injected fact, owned by the
  // sibling test below through the same onGraphUnavailable seam.
  stubFetch(t, 404, { code: 'not_found', error: 'unknown method' })
  const unavailable: string[] = []
  captureConsoleError(t)
  assert.deepEqual(await collectExtraRows('gateway-test-404', '/api/i/gateway-test-404', {
    loadModuleBundle: async () => {},
    retry: { attempts: 2, delayMs: 1, sleep: async () => {} },
    onGraphUnavailable: (message) => unavailable.push(message),
  }), [])
  assert.deepEqual(unavailable, [], 'a remote missing graph endpoint is not a serving degrade')
})

test('collectExtraRows: a local 404 surfaces the local-graph-not-injected gap through the seam (FIX 6)', async (t) => {
  // Same 404 wire answer as the REMOTE case above — only the SOURCE differs.
  // The chamber-managed local host always injects its client graph (seed row),
  // so a 404 / method-missing answer on 'local' is a chamber-side
  // installation/seed fact: it must reach the App as local-graph-not-injected
  // through the SAME onGraphUnavailable(message, kind) seam every degrade kind
  // uses (the App mirrors that fact into the boot-gap banner and the
  // self-heal), while the connections-page diagnostic stays the raw channel
  // classification.
  stubFetch(t, 404, { code: 'not_found', error: 'unknown method' })
  captureConsoleError(t)
  const gaps: { message: string; kind: string }[] = []
  const diagnostics: { state: string }[] = []
  assert.deepEqual(await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    retry: { attempts: 2, delayMs: 1, sleep: async () => {} },
    reportDiagnostic: (_sourceId, diagnostic) => { diagnostics.push({ state: diagnostic.state }) },
    onGraphUnavailable: (message, kind) => gaps.push({ message, kind }),
  }), [])
  assert.deepEqual(gaps.map(gap => gap.kind), ['local-graph-not-injected'])
  assert.match(gaps[0]!.message, /did not answer its client plugin graph request/)
  assert.match(gaps[0]!.message, /404/)
  assert.deepEqual(diagnostics, [{ state: 'not-injected' }])
})

test('collectExtraRows: a 502/504 channel failure reports the App-facing degrade fact (W3)', async (t) => {
  // 隧道活着而远端 dsh 端口死了：本轮挂载缺掉整套 profile 客户端插件，只发一条
  // "由没被加载的包渲染"的诊断会让用户侧零解释。通道失败（非 404）必须上浮
  // onGraphUnavailable，让 App 的 boot-gap 横幅说得出话。
  stubFetch(t, 502, { code: 'upstream_failed', error: 'upstream request failed' })
  captureConsoleError(t)
  const unavailable: string[] = []
  const diagnostics: { state: string }[] = []
  assert.deepEqual(await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => {},
    retry: { attempts: 2, delayMs: 1, sleep: async () => {} },
    reportDiagnostic: (_sourceId, diagnostic) => { diagnostics.push({ state: diagnostic.state }) },
    onGraphUnavailable: (message) => unavailable.push(message),
  }), [])
  assert.equal(unavailable.length, 1, 'a 502 must reach the App as a degrade fact')
  assert.match(unavailable[0], /did not answer its client plugin graph request/)
  assert.match(unavailable[0], /502/)
  assert.deepEqual(diagnostics, [{ state: 'graph-unreachable' }])
})

test('collectExtraRows: a 503 that resolves on retry loads the rows (spawn-window race)', async (t) => {
  // First call answers the pre-ready 503, the retry answers a real graph.
  let calls = 0
  stubFetchImpl(t, (() => {
    calls += 1
    const status = calls === 1 ? 503 : 200
    const body = calls === 1
      ? { code: 'instance_unavailable', error: 'instance not ready' }
      : envelope([row('@scope/race-p1')])
    return Promise.resolve(new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }))
  }) as typeof fetch)
  const loaded: string[] = []
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async (url: string) => { loaded.push(url) },
    retry: { attempts: 4, delayMs: 1, sleep: async () => {} },
  })
  assert.equal(calls, 2)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.id, '@scope/race-p1')
  assert.equal(loaded.length, 1)
  assert.ok(loaded[0]!.includes('@scope/race-p1'))
})

test('collectExtraRows: keeps non-covered rows and preloads each once (real covered list)', async (t) => {
  stubFetch(t, 200, envelope([
    row('@deepseek-ai/dsh-client-ui-conversation'), // composite-covered → dropped by the merge
    row('@deepseek-ai/dsh-client-hmr'), // page-own covered → dropped: its document-relative EventSource would hit the control-plane origin (SPA fallback text/html); the host route is consumed by the chamber's own instance-prefixed subscriber instead
    row('@scope/p1'),
    row('@scope/p2'),
  ]))
  const loaded: string[] = []
  const rows = await collectExtraRows('local', '/api/i/local', { loadModuleBundle: async url => { loaded.push(url) } })
  assert.deepEqual(rows, [extra('@scope/p1'), extra('@scope/p2')])
  assert.deepEqual(loaded.sort(), [
    '/api/i/local/plugins/??@scope/p1&rev=abc123',
    '/api/i/local/plugins/??@scope/p2&rev=abc123',
  ])
})

test('collectExtraRows: preserves isolated descriptors for the module system without executing them on the page', async (t) => {
  stubFetch(t, 200, envelope([
    row('@scope/cold-script', { isolation: 'script' }),
    row('@scope/cold-style', { isolation: 'style' }),
    row('@scope/cold-both', { isolation: 'scriptandstyle' }),
    row('@scope/cold-plain'),
  ]))
  const loaded: string[] = []
  const rows = await collectExtraRows('isolation-source', '/api/i/isolation-source', {
    loadModuleBundle: async url => { loaded.push(url) },
  })
  assert.deepEqual(loaded, ['/api/i/isolation-source/plugins/??@scope/cold-plain&rev=abc123'])
  assert.deepEqual(rows.map(({ id, isolation }) => [id, isolation]), [
    ['@scope/cold-script', { script: true, style: false }],
    ['@scope/cold-style', { script: false, style: true }],
    ['@scope/cold-both', { script: true, style: true }],
    ['@scope/cold-plain', { script: false, style: false }],
  ])
})

test('collectExtraRows: a bundle load failing BOTH attempts rejects loud (never degrades)', async (t) => {
  stubFetch(t, 200, envelope([row('@scope/bad-plugin')]))
  const loaded: string[] = []
  let diagnostic: { state: string } | undefined
  await assert.rejects(
    collectExtraRows('local', '/api/i/local', { loadModuleBundle: async url => {
      loaded.push(url)
      throw new Error(`bundle ${url} exploded`)
    }, reportDiagnostic: (_sourceId, next) => { diagnostic = next } }),
    /bundle .* exploded/)
  // One bounded recovery cycle: the refetched graph carries the same rev
  // (no restart), the retried load fails identically, and the boot fails
  // loud — a broken plugin never silently disappears.
  assert.deepEqual(loaded, [
    '/api/i/local/plugins/??@scope/bad-plugin&rev=abc123',
    '/api/i/local/plugins/??@scope/bad-plugin&rev=abc123',
  ])
  assert.equal(diagnostic?.state, 'bundle-load-failed')
})

for (const patch of CLIENT_PLUGIN_PATCHES.filter(candidate => candidate.anchorMiss === 'refuse')) {
  test(`an incompatible ${patch.packageId} keeps the sibling row and reports the refusal`, async t => {
    const id = patch.packageId
    const sibling = '@scope/healthy-plugin'
    stubFetch(t, 200, envelope([row(id), row(sibling)]))
    const diagnostics: { state: string; pluginId?: string; message?: string }[] = []
    let attempts = 0
    const rows = await collectExtraRows('local', '/api/i/local', {
      loadModuleBundle: async (url, item) => {
        if (item.id !== id) return
        attempts += 1
        await loadPatchedBundle(url, patch, {
          readText: async () => 'an older build without the required anchors',
          execute() { assert.fail('an incompatible bundle must not execute') },
          async loadUnpatched() { assert.fail('an incompatible bundle must not execute unpatched') },
          createTimeoutError: message => new Error(message),
          setTimeout() {},
          clearTimeout() {},
          timeoutMs: 30_000,
        })
      },
      reportDiagnostic: (_sourceId, diagnostic) => diagnostics.push(diagnostic),
    })
    assert.deepEqual(rows, [extra(sibling)])
    assert.equal(attempts, 2)
    assert.equal(diagnostics.at(-1)?.state, 'bundle-load-failed')
    assert.equal(diagnostics.at(-1)?.pluginId, id)
    assert.match(diagnostics.at(-1)?.message ?? '', /matched no unique anchor/)
  })
}

test('a required legacy route refusal omits only its optional client row', async t => {
  const plugin = '@scope/route-required'
  const sibling = '@scope/route-healthy'
  stubFetch(t, 200, envelope([row(plugin), row(sibling)]))
  const diagnostics: { state: string; pluginId?: string; message?: string }[] = []
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async (_url, item) => {
      if (item.id === plugin) throw new BundlePatchRefusal(plugin, 'host route anchor changed', true)
    },
    reportDiagnostic: (_sourceId, diagnostic) => diagnostics.push(diagnostic),
  })
  assert.deepEqual(rows, [extra(sibling)])
  assert.equal(diagnostics.at(-1)?.state, 'bundle-load-failed')
  assert.equal(diagnostics.at(-1)?.pluginId, plugin)
  assert.match(diagnostics.at(-1)?.message ?? '', /host route anchor changed/)
})

test('an optional patch refusal in a shared combo still fails boot for a different row', async t => {
  const optional = '@scope/shared-optional'
  const sibling = '@scope/shared-sibling'
  const url = `/plugins/??${optional},${sibling}&rev=abc123`
  stubFetch(t, 200, envelope([row(optional, { url }), row(sibling, { url })]))
  const refusal = new BundlePatchRefusal(optional, 'shared combo needs a separate optional bundle', true)
  await assert.rejects(collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async () => { throw refusal },
  }), error => error instanceof BootLoadError && error.failedIds.includes(sibling) && error.cause === refusal)
})

test('collectExtraRows: a bundle rewritten between fetch and load recovers — stale-rev failures reload at the fresh graph rev', async (t) => {
  // A bundle rev derives from the file's filesystem metadata
  // (dsh-client-modules `artifactRevision` = sha1(mtimeMs, ctimeMs, size)): an
  // untouched bundle keeps its rev across host restarts, while a rebuild or
  // replacement between the graph fetch and the bundle loads 404s every
  // not-yet-loaded row on its stale rev. The bounded recovery pass re-fetches
  // the graph and reloads the failed row at the fresh rev, so the boot proceeds
  // instead of failing loud.
  const id = '@scope/restart-straddle'
  let calls = 0
  stubFetchImpl(t, (() => {
    calls += 1
    const rev = calls === 1 ? 'stale-rev' : 'fresh-rev'
    const body = envelope([row(id, { rev, url: `/plugins/??${id}&rev=${rev}` })])
    return Promise.resolve(new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
  }) as typeof fetch)
  const loaded: string[] = []
  let diagnostic: { state: string } | undefined
  let answered = 0
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async url => {
      if (url.includes('stale-rev')) throw new Error(`stale rev bundle 404: ${url}`)
      loaded.push(url)
    },
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
    onGraphAnswered: () => { answered += 1 },
  })
  assert.equal(calls, 2, 'one bounded recovery refetch, no more')
  assert.deepEqual(loaded, [`/api/i/local/plugins/??${id}&rev=fresh-rev`])
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.rev, 'fresh-rev')
  assert.equal(diagnostic?.state, 'ok')
  assert.equal(answered, 1, 'the arm condition fires once per boot; the recovery refetch never re-fires it')
})

test('collectExtraRows: an answered graph fires onGraphAnswered once (empty rows included); a missing channel never does', async (t) => {
  // This is the live-sync arm condition (shell.ts): the subscriber exists only for a boot
  // whose host graph ANSWERED — an all-covered/empty row set counts, a failed channel does not.
  let answered = 0
  stubFetch(t, 200, envelope([]))
  assert.deepEqual(await collectExtraRows('answered-empty', '/api/i/local', {
    loadModuleBundle: async () => {},
    onGraphAnswered: () => { answered += 1 },
  }), [])
  assert.equal(answered, 1, 'a valid graph with no extra rows is still an answer')

  stubFetch(t, 200, {
    rpcId: 'r1',
    result: { ok: false, error: { code: 'rpc_failed', message: 'unknown method clientGraph/graph' } },
  })
  captureConsoleError(t)
  let failedAnswered = 0
  assert.deepEqual(await collectExtraRows('answered-missing', '/api/i/missing', {
    loadModuleBundle: async () => {},
    onGraphAnswered: () => { failedAnswered += 1 },
  }), [])
  assert.equal(failedAnswered, 0, 'a channel that never answered must not arm live sync')
})

test('collectExtraRows: a recovery-refetch channel failure keeps the original bundle failure loud', async (t) => {
  const id = '@scope/recovery-channel-down'
  let calls = 0
  stubFetchImpl(t, (() => {
    calls += 1
    if (calls === 1) {
      return Promise.resolve(new Response(JSON.stringify(envelope([row(id)])), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    }
    return Promise.reject(new Error('network down on refetch'))
  }) as typeof fetch)
  let diagnostic: { state: string; pluginId?: string } | undefined
  await assert.rejects(
    collectExtraRows('local', '/api/i/local', {
      loadModuleBundle: async () => { throw new Error('bundle exploded') },
      reportDiagnostic: (_sourceId, next) => { diagnostic = next },
    }),
    /bundle exploded/)
  assert.equal(calls, 2)
  assert.equal(diagnostic?.state, 'bundle-load-failed')
  assert.equal(diagnostic?.pluginId, id)
})

test('collectExtraRows: the recovery pass never materializes a row another source claimed at another rev', async (t) => {
  // Pass 1 fails transiently (its id record is rolled back); the recovery graph is
  // fetched and IN BETWEEN another source claims the same id at a third rev. The
  // kernel shares that foreign factory (reuse policy) — a VERDICT, not an error — so
  // the boot keeps the fresh row and reports the drift without executing its URL.
  const id = '@scope/recovery-pass-conflict'
  let fetchCalls = 0
  stubFetchImpl(t, (async () => {
    fetchCalls += 1
    if (fetchCalls === 1) {
      return graphResponse(envelope([row(id, { rev: 'rev-old', url: `/plugins/??${id}&rev=rev-old` })]))
    }
    await loadClientPluginRows('recovery-other', [{
      id, rev: 'rev-other', url: `/plugins/??${id}&rev=rev-other`,
    }], { loadBundle: async () => {} }, { ordinary: 'throw', timeout: 'throw' })
    return graphResponse(envelope([row(id, { rev: 'rev-new', url: `/plugins/??${id}&rev=rev-new` })]))
  }) as unknown as typeof fetch)
  const attempted: string[] = []
  let diagnostic: { state: string; pluginId?: string; message?: string } | undefined
  const rows = await collectExtraRows('recovery-owner', '/api/i/local', {
    loadModuleBundle: async url => { attempted.push(url); throw new Error('transient 404') },
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(rows.length, 1, 'the reused row survives the boot')
  assert.equal(rows[0]!.rev, 'rev-new', "the recovery's fresh revision is what surfaces")
  assert.equal(diagnostic?.state, 'instance-version-conflict')
  assert.equal(diagnostic?.pluginId, id)
  assert.match(diagnostic?.message ?? '', /factory 属于实例 recovery-other/)
  // A profile/third-party row has no published-release identity: the recovery verdict must
  // say "could not verify", never claim the two dsh releases differ (this row's id is not
  // @deepseek-ai/*), and never point at unknown release values as the cause.
  assert.match(diagnostic?.message ?? '', /无法证明两侧是同一构建/)
  assert.doesNotMatch(diagnostic?.message ?? '', /两侧 dsh 发布版本不同/)
  assert.match(diagnostic?.message ?? '', /不阻断启动/)
  assert.ok(!attempted.some(url => url.includes('rev-new')), 'the fresh rev url must not load under the other rev factory')
})

test('collectExtraRows: a cross-instance plugin revision conflict is reported and the owner factory is reused', async (t) => {
  const id = '@scope/revision-conflict-test'
  stubFetch(t, 200, envelope([row(id, { rev: 'rev-one' })]))
  await collectExtraRows('revision-source-one', '/api/i/local', { loadModuleBundle: async () => {} })
  stubFetch(t, 200, envelope([row(id, { rev: 'rev-two' })]))
  let diagnostic: { state: string; pluginId?: string; message?: string } | undefined
  const rows = await collectExtraRows('revision-source-two', '/api/i/ssh-two', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(rows.length, 1, 'the conflicting row still materializes under the owner factory')
  assert.match(diagnostic?.message ?? '', /不阻断启动/, 'the copy says the boot continued')
  // A DIFFERENT instance owns the id at another rev: no app restart can
  // switch the loaded factory — the honest diagnostic names the owner
  // instance and the OBSERVABLE rev/build-artifact difference (never a version
  // claim: a same-version plugin still differs across hosts by build metadata —
  // measured 11 bytes in the bundle's own sourceMappingURL).
  assert.equal(diagnostic?.state, 'instance-version-conflict')
  assert.equal(diagnostic?.pluginId, id)
  assert.match(diagnostic?.message ?? '', /bundle rev 不同/)
  assert.match(diagnostic?.message ?? '', /mtime\/ctime\/size/, 'the copy names the real rev derivation')
  assert.match(diagnostic?.message ?? '', /factory 属于实例 revision-source-one/)
  assert.doesNotMatch(diagnostic?.message ?? '', /插件版本不同/)
})

test('collectExtraRows: a conflicted boot still executes and claims its other rows', async (t) => {
  // The page accepts the owner's factory for the conflicted id, so the boot runs: its
  // other rows must still execute and publish their claims (no ghost, no half boot).
  const conflictId = '@scope/pre-scan-conflict'
  const otherId = '@scope/pre-scan-other'
  await loadClientPluginRows('pre-scan-owner', [{
    id: conflictId, rev: 'owned-rev', url: `/plugins/??${conflictId}&rev=owned-rev`,
  }], { loadBundle: async () => {} }, { ordinary: 'throw', timeout: 'throw' })
  stubFetch(t, 200, envelope([
    row(conflictId, { rev: 'other-rev', url: `/plugins/??${conflictId}&rev=other-rev` }),
    row(otherId, { rev: 'fresh-rev', url: `/plugins/??${otherId}&rev=fresh-rev` }),
  ]))
  const loaded: string[] = []
  const rows = await collectExtraRows('pre-scan-reused', '/api/i/local', {
    loadModuleBundle: async url => { loaded.push(url) },
  })
  assert.equal(rows.length, 2, 'the conflicted row and its sibling both reach the boot')
  assert.equal(clientPluginRowOwner(otherId), 'pre-scan-reused', 'the sibling is claimed by this boot')
  assert.deepEqual(loaded, ['/api/i/local/plugins/??@scope/pre-scan-other&rev=fresh-rev'],
    'only the row this boot actually loads executes')
})

test('collectExtraRows: same id across instances at the SAME rev reuses without any conflict', async (t) => {
  const id = '@scope/cross-instance-same-rev'
  stubFetch(t, 200, envelope([row(id, { rev: 'rev-one' })]))
  await collectExtraRows('same-rev-source-one', '/api/i/one', { loadModuleBundle: async () => {} })
  stubFetch(t, 200, envelope([row(id, { rev: 'rev-one' })]))
  let diagnostic: { state: string } | undefined
  const rows = await collectExtraRows('same-rev-source-two', '/api/i/two', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  // Same id + same rev = the same factory, whatever instance proxy it was
  // fetched through (module table is page-level): reuse, no conflict.
  assert.equal(rows.length, 1)
  assert.equal(diagnostic?.state, 'ok')
})

test('collectExtraRows: same-release @deepseek-ai ids share the owner factory across instances', async (t) => {
  const id = '@deepseek-ai/dsh-client-ui-open-in-app'
  const release = { version: '0.2.1-rc.2', commit: '332895e' }
  stubFetch(t, 200, envelope([row(id, { rev: 'owner-rev', url: `/plugins/??${id}&rev=owner-rev` })], release))
  await collectExtraRows('share-owner', '/api/i/one', { loadModuleBundle: async () => {} })
  // Same host release, different install metadata rev: the artifacts ship with the
  // release, so the row materializes under the owner factory instead of blocking.
  stubFetch(t, 200, envelope([row(id, { rev: 'candidate-rev', url: `/plugins/??${id}&rev=candidate-rev` })], release))
  let diagnostic: { state: string } | undefined
  const loaded: string[] = []
  const rows = await collectExtraRows('share-candidate', '/api/i/two', {
    loadModuleBundle: async url => { loaded.push(url) },
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(rows.length, 1, 'the shared row still materializes (under the owner factory)')
  assert.deepEqual(loaded, [], 'nothing is loaded for an interchangeable same-release row')
  assert.equal(diagnostic?.state, 'ok')
})

test('versionConflictMessage: boot names reuse, live names the uncreated hot row', () => {
  const boot = versionConflictMessage('@scope/x', 'local', '0.2.1-rc.3', '0.2.1-rc.2', 'release', 'boot')
  assert.match(boot, /该行沿用该 factory 且不阻断启动/)
  const live = versionConflictMessage('@scope/x', 'local', '0.2.1-rc.3', '0.2.1-rc.2', 'release', 'live')
  assert.match(live, /热装行本次未创建/)
  assert.doesNotMatch(live, /不阻断启动/)
  assert.match(live, /factory 属于实例 local/)
})

test('collectExtraRows: a conflicting row waits for the owner execution and never loads its own build', async (t) => {
  // The reuse policy is load-bearing at the ROW level, not just in the kernel unit test:
  // the boot must not settle before the owner factory exists, and it must never execute
  // the candidate build as a second registration.
  const id = '@scope/await-owner'
  let releaseOwner!: () => void
  const ownerGate = new Promise<void>(resolve => { releaseOwner = resolve })
  const owner = loadClientPluginRows('await-owner-src', toExtraRows([
    row(id, { rev: 'owner-rev', url: `/plugins/??${id}&rev=owner-rev` }),
  ], '/api/i/one'), { loadBundle: () => ownerGate }, { ordinary: 'throw', timeout: 'throw' })
  stubFetch(t, 200, envelope([row(id, { rev: 'candidate-rev', url: `/plugins/??${id}&rev=candidate-rev` })]))
  const loaded: string[] = []
  let settled = false
  const boot = collectExtraRows('await-candidate', '/api/i/two', {
    loadModuleBundle: async url => { loaded.push(url) },
  }).finally(() => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(settled, false, 'the boot awaits the owner execution (reuseForeignBuilds)')
  releaseOwner()
  await owner
  const rows = await boot
  assert.equal(rows.length, 1)
  assert.deepEqual(loaded, [], 'the candidate never executes its own build')
})

test('collectExtraRows: different host releases reuse the owner factory and name both versions', async (t) => {
  const id = '@deepseek-ai/dsh-client-ui-open-in-app'
  stubFetch(t, 200, envelope([row(id, { rev: 'owner-rev' })], { version: '0.2.1-rc.2' }))
  await collectExtraRows('version-owner', '/api/i/one', { loadModuleBundle: async () => {} })
  stubFetch(t, 200, envelope([row(id, { rev: 'candidate-rev' })], { version: '0.2.0-rc.2' }))
  let diagnostic: { state: string; message?: string } | undefined
  const rows = await collectExtraRows('version-candidate', '/api/i/two', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(rows.length, 1, 'the row materializes under the owner factory')
  assert.equal(diagnostic?.state, 'instance-version-conflict')
  assert.match(diagnostic?.message ?? '', /0\.2\.1-rc\.2/, 'the owner release is named')
  assert.match(diagnostic?.message ?? '', /0\.2\.0-rc\.2/, 'the candidate release is named')
  assert.match(diagnostic?.message ?? '', /升到与桌面相同的发布版本/, 'the closure is the runtime upgrade')
  assert.match(diagnostic?.message ?? '', /不阻断启动/, 'the copy says the boot continued')
})

test('collectExtraRows: an official row from a pre-0.2.1 host names the missing release', async (t) => {
  const id = '@deepseek-ai/dsh-client-ui-open-in-app'
  stubFetch(t, 200, envelope([row(id, { rev: 'owner-rev' })], { version: '0.2.1-rc.2' }))
  await collectExtraRows('release-owner', '/api/i/one', { loadModuleBundle: async () => {} })
  // A 0.2.0 host publishes no release identity: interchangeability cannot be proven.
  stubFetch(t, 200, envelope([row(id, { rev: 'candidate-rev' })]))
  let diagnostic: { state: string; message?: string } | undefined
  const rows = await collectExtraRows('release-candidate', '/api/i/two', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(rows.length, 1, 'the unknown-release row still reuses the owner factory')
  assert.equal(diagnostic?.state, 'instance-version-conflict')
  assert.match(diagnostic?.message ?? '', /未报告 dsh 发布版本/)
  assert.match(diagnostic?.message ?? '', /0\.2\.1-rc\.2/, 'the known side is still named')
})

test('collectExtraRows: a profile id with byte-identical content shares across instances', async (t) => {
  const id = '@scope/profile-identical'
  const bundle = 'export const apply = () => {}\n//# sourceMappingURL=??x&rev=OWNER\n'
  stubFetch(t, 200, envelope([row(id, { rev: 'owner-rev', url: `/plugins/??${id}&rev=owner-rev` })]))
  await collectExtraRows('content-owner', '/api/i/one', { loadModuleBundle: async () => {} })
  stubFetch(t, 200, envelope([row(id, { rev: 'candidate-rev', url: `/plugins/??${id}&rev=candidate-rev` })]))
  const reads: string[] = []
  const rows = await collectExtraRows('content-candidate', '/api/i/two', {
    loadModuleBundle: async () => {},
    readPluginBundle: async url => {
      reads.push(url)
      return url.includes('candidate-rev') ? bundle.replace('OWNER', 'CANDIDATE') : bundle
    },
  })
  assert.equal(reads.length, 2, 'both served bundles are read once')
  assert.equal(rows.length, 1, 'identical content beyond the rev self-reference shares the factory')
})

test('collectExtraRows: a profile id with different content is reused and names the difference', async (t) => {
  const id = '@scope/profile-different'
  stubFetch(t, 200, envelope([row(id, { rev: 'owner-rev', url: `/plugins/??${id}&rev=owner-rev` })]))
  await collectExtraRows('different-owner', '/api/i/one', { loadModuleBundle: async () => {} })
  stubFetch(t, 200, envelope([row(id, { rev: 'candidate-rev', url: `/plugins/??${id}&rev=candidate-rev` })]))
  let diagnostic: { state: string; message?: string } | undefined
  const rows = await collectExtraRows('different-candidate', '/api/i/two', {
    loadModuleBundle: async () => {},
    readPluginBundle: async url => (url.includes('candidate-rev') ? 'candidate implementation\n' : 'owner implementation\n'),
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(rows.length, 1, 'the differing row still reuses the page factory')
  assert.equal(diagnostic?.state, 'instance-version-conflict')
  assert.match(diagnostic?.message ?? '', /内容不同/, 'the copy names the verified content difference')
})

test('collectExtraRows: versionConflict outranks restartConflict within one boot', async (t) => {
  const driftId = '@scope/dual-drift'
  const rebuiltId = '@scope/dual-rebuilt'
  // Boot 1: a DIFFERENT instance ('dual-other') claims driftId.
  stubFetch(t, 200, envelope([row(driftId, { rev: 'drift-one' })]))
  await collectExtraRows('dual-other', '/api/i/other', { loadModuleBundle: async () => {} })
  // Boot 2: 'dual-owner' claims rebuiltId.
  stubFetch(t, 200, envelope([row(rebuiltId, { rev: 'rebuild-one' })]))
  await collectExtraRows('dual-owner', '/api/i/one', { loadModuleBundle: async () => {} })
  // Boot 3 (dual-owner): driftId at a new rev (owner dual-other → version
  // conflict) AND rebuiltId at a new rev (owner dual-owner itself → restart
  // conflict) in the same boot.
  stubFetch(t, 200, envelope([
    row(driftId, { rev: 'drift-two' }),
    row(rebuiltId, { rev: 'rebuild-two' }),
  ]))
  let diagnostic: { state: string; pluginId?: string; message?: string } | undefined
  const rows = await collectExtraRows('dual-owner', '/api/i/one', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(rows.length, 1, 'the drift row is reused; the rebuilt row is dropped')
  // One boot reports one diagnostic; the cross-instance drift (unfixable by
  // any restart) outranks the same-instance rebuild (fixable by restart).
  assert.equal(diagnostic?.state, 'instance-version-conflict')
  assert.equal(diagnostic?.pluginId, driftId)
  // The message states the OBSERVABLE fact (a rev/build-artifact difference) and
  // the first-load-wins owner — never a version claim (same-version plugins differ
  // across hosts by build metadata, measured: 11 bytes in sourceMappingURL).
  assert.match(diagnostic?.message ?? '', /bundle rev 不同/)
  assert.match(diagnostic?.message ?? '', /dual-other/)
  assert.doesNotMatch(diagnostic?.message ?? '', /插件版本不同/)
})

test('collectExtraRows: a rev conflict still logs an unsatisfiable-require fact instead of hiding it', async (t) => {
  // One diagnostic slot per boot, and a conflict wins it. The BOOT fact (a kept row
  // whose create-time require can never be answered) must still reach the console:
  // it never heals and would otherwise be invisible until the conflict disappears.
  const missing = '@deepseek-ai/dsh-client-ui-jobs'
  const conflicted = '@scope/precedence-conflicted'
  const needy = '@scope/precedence-needy'
  assert.ok(CHAMBER_COVERED_IDS.includes(missing), 'fixture: the missing id is a covered id')
  assert.ok(!CHAMBER_COVERED_FACTORY_IDS.includes(missing), 'fixture: no factory answers it')
  stubFetch(t, 200, envelope([row(conflicted, { rev: 'rev-one' })]))
  await collectExtraRows('precedence-other', '/api/i/other', { loadModuleBundle: async () => {} })
  stubFetch(t, 200, envelope([
    row(conflicted, { rev: 'rev-two' }),
    row(needy, { external: [`${missing}/client`] }),
  ]))
  const consoleCapture = captureConsoleError(t)
  let diagnostic: { state: string; pluginId?: string; message?: string } | undefined
  await collectExtraRows('precedence-owner', '/api/i/one', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(diagnostic?.state, 'instance-version-conflict')
  assert.equal(diagnostic?.pluginId, conflicted, 'the conflict owns the single diagnostic slot')
  assert.doesNotMatch(diagnostic?.message ?? '', /无法满足/, 'the conflict message stays about the conflict')
  const logged = consoleCapture.messages.join('\n')
  assert.match(logged, /无法满足/, 'the boot fact is still logged')
  assert.match(logged, new RegExp(`${needy} → ${missing}`), 'the console names the row→id edge')
})

test('collectExtraRows: a failed owner preload rolls the id back so ANOTHER instance re-claims and owns it', async (t) => {
  const id = '@scope/owner-transfer'
  stubFetch(t, 200, envelope([row(id, { rev: 'rev-one' })]))
  // Owner A claims the id but its bundle load fails → clearCombo removes
  // the id record (owner included) and the boot fails loud.
  await assert.rejects(
    collectExtraRows('owner-a', '/api/i/a', { loadModuleBundle: async () => { throw new Error('bundle exploded') } }),
    /bundle exploded/)
  // Instance B (a different source) re-preloads the same id at a new rev:
  // the rollback cleared A's ownership, so B claims it as the owner — no
  // conflict diagnostic, the merged row surfaces.
  stubFetch(t, 200, envelope([row(id, { rev: 'rev-two' })]))
  let diagnostic: { state: string } | undefined
  const rows = await collectExtraRows('owner-b', '/api/i/b', {
    loadModuleBundle: async () => {},
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(rows.length, 1)
  assert.equal(diagnostic?.state, 'ok', 'after A failed, B owns the id: no version-conflict')
})

test('collectExtraRows: a transient load failure is healed inside the same boot; success marks once', async (t) => {
  stubFetch(t, 200, envelope([row('@scope/retry-plugin')]))
  let calls = 0
  const loadModuleBundle = async (): Promise<void> => {
    calls += 1
    if (calls === 1) throw new Error('first attempt failed (transient)')
  }
  // First boot: the fresh load fails once (a network blip, or a bundle URL
  // invalidated by an instance restart — the recovery refetch returns the
  // same rev here, so the retried load runs against the same URL and
  // succeeds). The boot proceeds; the failure is never silently dropped —
  // it was retried once before it healed.
  let diagnostic: { state: string } | undefined
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle,
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.equal(calls, 2)
  assert.equal(diagnostic?.state, 'ok')
  assert.deepEqual(rows, [extra('@scope/retry-plugin')])
  // Second boot: marked after the success → the loader is not re-triggered.
  await collectExtraRows('local', '/api/i/local', { loadModuleBundle })
  assert.equal(calls, 2)
})

test('collectExtraRows: SAME instance id at a different rev drops that row and boots the rest', async (t) => {
  // Boot 1 preloads revA (this instance owns the id).
  stubFetch(t, 200, envelope([row('@scope/rev-plugin', { rev: 'revA', url: '/plugins/@scope/rev-plugin/client.js?rev=revA' })]))
  const loaded: string[] = []
  await collectExtraRows('local', '/api/i/local', { loadModuleBundle: async url => { loaded.push(url) } })
  assert.deepEqual(loaded, ['/api/i/local/plugins/@scope/rev-plugin/client.js?rev=revA'])
  // Boot 2 carries revB plus an unrelated fresh row: the rebuilt id must not be materialized
  // under the revA factory, so it is dropped from THIS boot (no second load); the sibling
  // still boots — the instance stays usable and the diagnostic names the reload that switches.
  stubFetch(t, 200, envelope([
    row('@scope/rev-plugin', { rev: 'revB', url: '/plugins/@scope/rev-plugin/client.js?rev=revB' }),
    row('@scope/rev-sibling', {
      rev: 'sib', url: '/plugins/@scope/rev-sibling/client.js?rev=sib',
      external: ['@scope/rev-plugin/client'],
    }),
  ]))
  let diagnostic: { state: string; pluginId?: string } | undefined
  const rows = await collectExtraRows('local', '/api/i/local', {
    loadModuleBundle: async url => { loaded.push(url) },
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.deepEqual(loaded.slice(1), ['/api/i/local/plugins/@scope/rev-sibling/client.js?rev=sib'],
    'the rebuilt id is never loaded at its new rev; the sibling still is')
  assert.deepEqual(rows.map(row => row.id), ['@scope/rev-sibling'], 'the rebuilt row is absent from this boot')
  assert.equal(diagnostic?.state, 'restart-required')
  assert.equal(diagnostic?.pluginId, '@scope/rev-plugin')
  // The dependent edge is NOT reported as an unsatisfiable-require fact: the page's module
  // table still carries the previous factory, so the sibling resolves there (a registered
  // residual of the drop policy, design 09 §3.5).
})

test('collectExtraRows: a duplicated id at another rev never gets a ghost claim from recovery', async (t) => {
  // The same graph carries one id twice at different revs. The later occurrence is judged
  // against the record the earlier one published (a same-instance restart), so BOTH rows are
  // dropped; the earlier one also failed. Recovery must not then load the fresh rev and
  // publish an owner record for a row this boot does not carry.
  const id = '@scope/duplicate-rev-ghost'
  let fetchCalls = 0
  stubFetchImpl(t, (async () => {
    fetchCalls += 1
    if (fetchCalls === 1) {
      return graphResponse(envelope([
        row(id, { rev: 'rev-one', url: `/plugins/??${id}&rev=rev-one` }),
        row(id, { rev: 'rev-two', url: `/plugins/??${id}&rev=rev-two` }),
      ]))
    }
    return graphResponse(envelope([row(id, { rev: 'rev-three', url: `/plugins/??${id}&rev=rev-three` })]))
  }) as unknown as typeof fetch)
  const attempted: string[] = []
  let diagnostic: { state: string; pluginId?: string } | undefined
  const rows = await collectExtraRows('ghost-owner', '/api/i/local', {
    loadModuleBundle: async url => {
      attempted.push(url)
      throw new Error('transient 404')
    },
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.deepEqual(attempted, [`/api/i/local/plugins/??${id}&rev=rev-one`],
    'the refused rev and the recovery graph are never loaded')
  assert.deepEqual(rows, [], 'the duplicated id is absent from this boot')
  assert.equal(diagnostic?.state, 'restart-required')
  assert.equal(clientPluginRowOwner(id), undefined, 'no ghost owner record survives the drop')
})

test('collectExtraRows: a recovery-window same-instance claim drops the row instead of booting it', async (t) => {
  // The id was claimed by THIS instance at another rev while the boot was recovering (its
  // own earlier session). The recovery verdict is a same-instance restart: the fresh row must
  // be dropped, not returned (that would materialize it under the other rev's factory).
  const id = '@scope/recovery-restart-drop'
  let fetchCalls = 0
  stubFetchImpl(t, (async () => {
    fetchCalls += 1
    if (fetchCalls === 1) {
      return graphResponse(envelope([row(id, { rev: 'rev-old', url: `/plugins/??${id}&rev=rev-old` })]))
    }
    await loadClientPluginRows('recovery-restart-owner', [{
      id, rev: 'rev-other', url: `/plugins/??${id}&rev=rev-other`,
    }], { loadBundle: async () => {} }, { ordinary: 'throw', timeout: 'throw' })
    return graphResponse(envelope([row(id, { rev: 'rev-new', url: `/plugins/??${id}&rev=rev-new` })]))
  }) as unknown as typeof fetch)
  const attempted: string[] = []
  let diagnostic: { state: string; pluginId?: string } | undefined
  const rows = await collectExtraRows('recovery-restart-owner', '/api/i/local', {
    loadModuleBundle: async url => { attempted.push(url); throw new Error('transient 404') },
    reportDiagnostic: (_sourceId, next) => { diagnostic = next },
  })
  assert.deepEqual(attempted, [`/api/i/local/plugins/??${id}&rev=rev-old`], 'the refused rev is never loaded')
  assert.deepEqual(rows, [], 'the row is dropped; the boot still succeeds')
  assert.equal(diagnostic?.state, 'restart-required')
  assert.equal(diagnostic?.pluginId, id)
})

test('collectExtraRows: a duplicate id within one graph preloads once', async (t) => {
  stubFetch(t, 200, envelope([row('@scope/dup'), row('@scope/dup')]))
  const loaded: string[] = []
  const rows = await collectExtraRows('local', '/api/i/local', { loadModuleBundle: async url => { loaded.push(url) } })
  assert.equal(loaded.length, 1)
  assert.equal(rows.length, 2) // both rows still surface as extras (union)
})

test('collectExtraRows: rows sharing one combo url preload that combo exactly once (dsh-v0.1.2-alpha.1)', async (t) => {
  // Combo endpoints: one script URL registers EVERY id its query names, so
  // multiple graph rows can share a url. Each unique combo url must execute
  // once — a second execution would re-register the same factories into the
  // shared module table (duplicate-registration sink).
  const comboUrl = '/plugins/??@scope/combo-a/client.js,@scope/combo-b/client.js&rev=combo1'
  stubFetch(t, 200, envelope([
    row('@scope/combo-a', { url: comboUrl, rev: 'combo1' }),
    row('@scope/combo-b', { url: comboUrl, rev: 'combo1' }),
  ]))
  const loaded: string[] = []
  const rows = await collectExtraRows('local', '/api/i/local', { loadModuleBundle: async url => { loaded.push(url) } })
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0], '/api/i/local/plugins/??@scope/combo-a/client.js,@scope/combo-b/client.js&rev=combo1')
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(r => r.id), ['@scope/combo-a', '@scope/combo-b'])
})

test('collectExtraRows: a shared combo url failure is healed by the in-boot recovery; success marks once', async (t) => {
  const comboUrl = '/plugins/??@scope/combo-fail-a/client.js,@scope/combo-fail-b/client.js&rev=combo-fail'
  stubFetch(t, 200, envelope([
    row('@scope/combo-fail-a', { url: comboUrl, rev: 'combo-fail' }),
    row('@scope/combo-fail-b', { url: comboUrl, rev: 'combo-fail' }),
  ]))
  let calls = 0
  const loadModuleBundle = async (): Promise<void> => {
    calls += 1
    if (calls === 1) throw new Error('combo exploded')
  }
  // One failed attempt, then the recovery pass re-preloads the single combo
  // script (the whole combo was cleared, so the retry is safe) — the boot
  // proceeds with both rows.
  const rows = await collectExtraRows('local', '/api/i/local', { loadModuleBundle })
  assert.equal(calls, 2)
  assert.equal(rows.length, 2)
  // Both rows are marked: a later boot does not re-trigger the loader.
  await collectExtraRows('local', '/api/i/local', { loadModuleBundle })
  assert.equal(calls, 2)
})

test('CHAMBER_COVERED_IDS: no duplicates and every id is a legal package name', () => {
  assert.equal(new Set(CHAMBER_COVERED_IDS).size, CHAMBER_COVERED_IDS.length)
  // The module-table key IS the package name: lowercase letters/digits plus
  // -, ., _, ~ per segment, with an optional @scope/ prefix.
  const pkgName = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
  for (const id of CHAMBER_COVERED_IDS) {
    assert.match(id, pkgName, `covered id ${JSON.stringify(id)} is not a legal package name`)
  }
})

test('CHAMBER_COVERED_FACTORY_IDS: no duplicates, legal names, and every factory id is covered (union-table lockstep)', () => {
  // The composite registers a module-table factory per first-screen family
  // (chamber-entry.ts COVERED_FACTORIES, design 09 §3.2). Every such id MUST be
  // in the covered dedupe set: an uncovered id would execute its official
  // bundle as an extra row and double-register against the composite's own
  // factory (chamber-entry asserts the map matches this list exactly at boot —
  // this CI check covers the list against the dedupe set).
  assert.equal(new Set(CHAMBER_COVERED_FACTORY_IDS).size, CHAMBER_COVERED_FACTORY_IDS.length)
  assert.ok(CHAMBER_COVERED_FACTORY_IDS.length > 0, 'factory id contract must not be empty')
  const covered = new Set(CHAMBER_COVERED_IDS)
  const pkgName = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
  for (const id of CHAMBER_COVERED_FACTORY_IDS) {
    assert.match(id, pkgName, `factory id ${JSON.stringify(id)} is not a legal package name`)
    assert.ok(covered.has(id), `factory id ${JSON.stringify(id)} is missing from CHAMBER_COVERED_IDS — add it there (a non-covered factory id would double-register)`)
  }
})

test('Git worktree client is a first-screen covered factory (static composite lockstep)', () => {
  const id = '@dsh-chamber/dsh-chamber-client-ui-git'
  assert.ok(CHAMBER_COVERED_IDS.includes(id))
  assert.ok(CHAMBER_COVERED_FACTORY_IDS.includes(id))
})

test('D2: the official open-in client row stays uncovered; chamber open-in stays a covered factory', () => {
  // D2: the official @deepseek-ai/dsh-client-ui-open-in-app row loads from the
  // host graph so its file-level seats register (the right-sidebar document
  // actions and the deliverables file actions, both over the per-instance
  // session Remote). Its own header entry stays inert on this page — its
  // document-relative `open-in-app/*` routes resolve to the control-plane origin
  // and the official host half is disabled by the per-spawn overlay — so the
  // effective directory-open entry remains chamber's own `open-in` family.
  assert.ok(!CHAMBER_COVERED_IDS.includes('@deepseek-ai/dsh-client-ui-open-in-app'),
    'the official open-in client row must stay uncovered so its file-level seats load')
  assert.ok(CHAMBER_COVERED_IDS.includes('@dsh-chamber/dsh-chamber-client-ui-open-in'))
  assert.ok(CHAMBER_COVERED_FACTORY_IDS.includes('@dsh-chamber/dsh-chamber-client-ui-open-in'))
})

test('desktop-only account family loads as a patched deferred row (overlay gated off)', async (t) => {
  // alpha.3 contract: the row is a covered DEFERRED composite row; the build-time vendor
  // patch gates its desktop onboarding overlay (design 09 §3.5). The takeover is
  // prevented by the patch, not by a skip.
  const id = '@deepseek-ai/dsh-client-ui-settings-account'
  assert.ok(CHAMBER_COVERED_IDS.includes(id),
    id + ' must stay covered: a host-graph row would double-register the deferred family')
  assert.ok(!CHAMBER_COVERED_FACTORY_IDS.includes(id),
    id + ' stays factory-less: the DEFERRED cluster is its only loader')
  assert.ok(DEFERRED_EXTRA_ROW_IDS.includes(id),
    id + ' must be a deferred covered row — loading it is what brings the account settings section back')
  // The raw vendor source must NOT carry the gate: the patch is a build-time transform
  // (vendor-patches.test owns the anchor, the marker and the bundle proof).
  const raw = readFileSync(new URL(
    '../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-settings-account/src/client/index.ts',
    import.meta.url,
  ), 'utf8')
  assert.equal(raw.includes('__dshChamberAccountOverlay'), false,
    'the raw vendor source stays unpatched; the overlay gate exists only in the build transform')
  // End to end through the real merge (`collectExtraRows`): covered rows never reach
  // the extra preload pass, so the deferred loader stays their only entrant.
  stubFetch(t, 200, envelope([row(id)]))
  let loaded = false
  const rows = await collectExtraRows('account-skip', '/api/i/local', {
    loadModuleBundle: async () => { loaded = true },
  })
  assert.deepEqual(rows, [])
  assert.equal(loaded, false, 'the covered account row must never be preloaded as an extra')
})

// ── `awaitBeforeLoad` must settle before the
// first extra-bundle load pass when rows exist, and be skipped entirely when
// dedupe leaves nothing to load (an absent gate starts the load pass immediately).
test('collectExtraRows: awaitBeforeLoad settles before the first bundle load pass (rows>0)', async (t) => {
  stubFetch(t, 200, envelope([row('@scope/c3-gate-a')]))
  const order: string[] = []
  let release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const loading = collectExtraRows('c3-gate-a', '/api/i/local', {
    loadModuleBundle: async () => { order.push('load'); release() },
    awaitBeforeLoad: async () => { order.push('gate-before'); await gate },
  })
  // Give the collector a few turns to reach the gate without releasing it:
  // the load must NOT start while the gate is pending.
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(order, ['gate-before'], 'the gate is awaited before any bundle load')
  release()
  const rows = await loading
  assert.equal(rows.length, 1)
  assert.deepEqual(order, ['gate-before', 'load'], 'the load pass runs only after the gate settles')
})

test('collectExtraRows: awaitBeforeLoad is skipped when the graph has no kept rows', async (t) => {
  stubFetch(t, 200, envelope([]))
  let gated = false
  const rows = await collectExtraRows('c3-gate-empty', '/api/i/local', {
    loadModuleBundle: async () => { throw new Error('must not load with zero rows') },
    awaitBeforeLoad: async () => { gated = true },
  })
  assert.deepEqual(rows, [])
  assert.equal(gated, false)
})

test('collectExtraRows: awaitBeforeLoad is skipped when dedupe drops every row (covered-only graph)', async (t) => {
  stubFetch(t, 200, envelope([
    row('@deepseek-ai/dsh-client-ui-sidebar'),
    row('@deepseek-ai/dsh-client-ui-conversation'),
  ]))
  let gated = false
  const rows = await collectExtraRows('c3-gate-covered', '/api/i/local', {
    loadModuleBundle: async () => { throw new Error('must not load covered rows') },
    awaitBeforeLoad: async () => { gated = true },
  })
  assert.deepEqual(rows, [])
  assert.equal(gated, false)
})

test('collectExtraRows: an awaitBeforeLoad rejection fails the boot loud without loading bundles', async (t) => {
  stubFetch(t, 200, envelope([row('@scope/c3-gate-c')]))
  let loaded = false
  await assert.rejects(
    collectExtraRows('c3-gate-c', '/api/i/local', {
      loadModuleBundle: async () => { loaded = true },
      awaitBeforeLoad: async () => { throw new Error('chamber eval gate failed') },
    }),
    /chamber eval gate failed/)
  assert.equal(loaded, false)
})

test('alpha.3 isolation: the wire mode decodes at the row→module boundary and unknown modes are refused', () => {
  // Present-but-unknown mode: a wrong graph is a boot hazard (same policy as inject/external).
  assert.throws(() => parseGraphRows([{ id: 'a', url: '/plugins/a', rev: 'r', isolation: 'realm' }]), /isolation must name a Client isolation mode/)
  // null mirrors upstream's decoder (absent), not a violation.
  const nullRow = parseGraphRows([{ id: 'b', url: '/plugins/b', rev: 'r', isolation: null }])
  assert.equal('isolation' in nullRow[0], false)
  // The mode travels unchanged on the wire row, and decodes to flags only when handed to the kernel.
  const rows = parseGraphRows([{ id: 'c', url: '/plugins/c', rev: 'r', isolation: 'script' }])
  assert.equal(rows[0].isolation, 'script')
  const [extra] = toExtraRows(rows, '/api/i/local')
  assert.deepEqual(extra.isolation, { script: true, style: false })
  const [plain] = toExtraRows(parseGraphRows([{ id: 'd', url: '/plugins/d', rev: 'r' }]), '/api/i/local')
  assert.deepEqual(plain.isolation, { script: false, style: false })
})

test('A4: the wire helpers are upstream\'s own and the parse stays entries-only', async (t) => {
  const source = normalize(stripComments(
    readFileSync(new URL('../../src/host-graph.ts', import.meta.url), 'utf8')))
  // The deep vendor specifier is deliberate: manifest.ts is the browser-safe
  // contract face of the pinned dsh-client-modules (zero runtime imports), and
  // the renderer has no install-tree copy of it — the plain-node run of this
  // very file must resolve the real module without a bundler or ambient table.
  assert.match(
    source,
    /import \{ isClientIsolation, optionalStringArray, parseClientIsolation, stripClientSuffix,? \} from '\.\.\/\.\.\/\.\.\/vendor\/harness-packages\/@deepseek-ai\/dsh-client-modules\/src\/client\/manifest\.ts'/,
    'the row validators must come from upstream, not from a local copy')
  assert.match(source, /optionalStringArray\(subject, 'inject', row\.inject\)/)
  assert.match(source, /optionalStringArray\(subject, 'external', row\.external\)/)
  assert.match(source, /const id = stripClientSuffix\(request\)/, 'the kernel-key normalization is upstream\'s helper')
  assert.doesNotMatch(source, /endsWith\('\/client'\)/, 'the previously inlined suffix strip is retired')

  // The LOCAL parse stays deliberately looser than upstream's
  // `parseBootManifest` (manifest.ts:167-256): it reads the wire's `entries`
  // only, so neither a missing graph-level `rev` nor the absent `batches` /
  // per-entry batch membership (:238-253) may fail a chamber boot's plugin set.
  stubFetch(t, 200, {
    rpcId: 'r1',
    result: { ok: true, value: { entries: [{ id: '@scope/only', url: '/plugins/only', rev: 'r1' }] } },
  })
  assert.deepEqual((await fetchHostGraph('/api/i/local'))?.rows, [
    { id: '@scope/only', url: '/plugins/only', rev: 'r1' },
  ], 'an entries-only graph is a usable chamber graph')
})

test('collectExtraRows: one boot\'s rev conflict and load failure share ONE diagnostic and the throw carries failedIds', async (t) => {
  const conflictId = '@scope/conflict-and-fail'
  const failedId = '@scope/also-fails'
  // Another instance owns conflictId at a DIFFERENT rev: the secondary boot gets a
  // cross-instance version verdict for it (reused factory, never a boot failure).
  stubFetch(t, 200, envelope([row(conflictId, { rev: 'rev-owner', url: `/plugins/??${conflictId}&rev=rev-owner` })]))
  await collectExtraRows('owner-boot', '/api/i/local', { loadModuleBundle: async () => {} })

  // The failing boot sees the conflict AND a row whose bundle never loads. Both the
  // first pass and the bounded recovery refetch answer with the same graph.
  stubFetchImpl(t, (() => graphResponse(envelope([
    row(conflictId, { rev: 'rev-other', url: `/plugins/??${conflictId}&rev=rev-other` }),
    row(failedId, { rev: 'rev-fail', url: `/plugins/??${failedId}&rev=rev-fail` }),
  ]))) as unknown as typeof fetch)
  const diagnostics: { state?: string; pluginId?: string; message?: string }[] = []
  await assert.rejects(
    collectExtraRows('secondary-boot', '/api/i/ssh-secondary', {
      loadModuleBundle: async url => {
        if (String(url).includes(failedId)) throw new Error('bundle exploded')
      },
      reportDiagnostic: (_sourceId, diagnostic) => {
        diagnostics.push(diagnostic as { state?: string; pluginId?: string; message?: string })
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof BootLoadError, 'the boot throws the id-carrying error')
      assert.deepEqual([...error.failedIds], [failedId], 'only the real load failures travel')
      assert.match(error.message, /also-fails/, 'the merged message names the failed row')
      assert.match(error.message, /conflict-and-fail/, 'the merged message names the conflict row')
      assert.match(error.message, /unverified|release|content/, 'the merged message names the conflict reason')
      return true
    },
  )
  const failures = diagnostics.filter(diagnostic => diagnostic.state === 'bundle-load-failed')
  assert.equal(failures.length, 1, 'ONE merged diagnostic: no per-row overwrite')
  assert.equal(failures[0]!.pluginId, failedId, 'the slot keys on the first failed row')
  assert.match(failures[0]!.message ?? '', /also-fails/)
  assert.match(failures[0]!.message ?? '', /conflict-and-fail/)
})

test('shell failure overlay: BootLoadError failed ids are merged into caughtFailedEntries (tolerated rows excluded)', () => {
  const error = new BootLoadError(['@scope/a', '@scope/b'], new Error('boom'), 'bundle 装载失败：@scope/a')
  assert.deepEqual(failedIdsFromThrown(error, new Set()), ['@scope/a', '@scope/b'])
  assert.deepEqual(failedIdsFromThrown(error, new Set(['@scope/b'])), ['@scope/a'],
    'tolerated extra rows stay out of the overlay list')
  assert.deepEqual(failedIdsFromThrown(new Error('plain failure'), new Set()), [],
    'a non-boot error contributes no ids')
  // The catch arm runs before AppWebEntry exists, so the live-loader sweep cannot name
  // these rows: the wiring lock pins that the thrown ids are merged into the SAME list.
  const shell = normalize(stripComments(
    readFileSync(new URL('../../src/shell.ts', import.meta.url), 'utf8')))
  assert.match(shell, /failedIdsFromThrown\(reason, toleratedExtraRows\)/, 'the catch arm reads the thrown ids')
  assert.match(shell, /caughtFailedEntries\.push\(id\)/, 'the ids land on the overlay list')
})
