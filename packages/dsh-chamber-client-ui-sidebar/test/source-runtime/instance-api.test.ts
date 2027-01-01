import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MutationOutcomeUnknownError, ResponseLostError, createHostDirectory, fetchInstanceSnapshot, searchSessions } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { HttpBudgetUnscheduledError, acquireHttpBudget, configureHttpBudgetForTests, resetHttpBudgetForTests } from '@dsh-chamber/dsh-chamber-client-core/http-budget'

/** One wire summary row (SessionSummary shape the unary client decodes). */
function summary(overrides: Record<string, unknown>): Record<string, unknown> {
  return { sessionId: 's1', updatedAt: 100, running: false, blank: false, ...overrides }
}

/** Minimal unary client whose `session.list` answers `items`. */
function listClient(items: readonly unknown[]) {
  return { session: { list: async () => ({ ok: true as const, value: { items } }) } }
}

test('fetchInstanceSnapshot 带走投影块水印（kind/asOfSeq），坏形状不硬塞', async () => {
  const client = listClient([
    summary({ sessionId: 'live', projections: { kind: 'sequenced', asOfSeq: 42, values: {} } }),
    summary({ sessionId: 'cached', projections: { kind: 'cached', asOfSeq: 7, values: {} } }),
    // 老宿主/自定义形状：没有水印字段——必须保持 undefined（消费方据此拒绝对比）。
    summary({ sessionId: 'no-hints', projections: { values: {} } }),
    // 坏形状：未知 kind、非数字/非有限 asOfSeq 一律不落。
    summary({ sessionId: 'bad-kind', projections: { kind: 'weird', asOfSeq: 1, values: {} } }),
    summary({ sessionId: 'bad-seq', projections: { kind: 'sequenced', asOfSeq: 'x', values: {} } }),
    summary({ sessionId: 'nan-seq', projections: { kind: 'sequenced', asOfSeq: Number.NaN, values: {} } }),
  ])
  const snapshot = await fetchInstanceSnapshot(client as never)
  const byId = new Map(snapshot.sessions.map(row => [row.sessionId, row]))
  assert.deepEqual(
    { kind: byId.get('live')?.projectionKind, seq: byId.get('live')?.projectionAsOfSeq },
    { kind: 'sequenced', seq: 42 })
  assert.deepEqual(
    { kind: byId.get('cached')?.projectionKind, seq: byId.get('cached')?.projectionAsOfSeq },
    { kind: 'cached', seq: 7 })
  assert.equal(byId.get('no-hints')?.projectionKind, undefined)
  assert.equal(byId.get('no-hints')?.projectionAsOfSeq, undefined)
  assert.equal(byId.get('bad-kind')?.projectionKind, undefined)
  assert.equal(byId.get('bad-seq')?.projectionAsOfSeq, undefined)
  assert.equal(byId.get('nan-seq')?.projectionAsOfSeq, undefined)
})

test('instance-api budget carrier: queue expiry, dispatch proof and queued abort', async () => {
  resetHttpBudgetForTests()
  const restore = configureHttpBudgetForTests({ totalMax: 1, localReserve: 0, queueMax: 8 })
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    fetches += 1
    const request = JSON.parse(String(init?.body)) as { rpcId?: string }
    return new Response(JSON.stringify({
      type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { items: [] } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const client = getInstanceClient('local')
  try {
    const holder = await acquireHttpBudget({ sourceId: 'holder', kind: 'unary', lane: 'foreground' })
    assert.equal(holder.kind, 'granted')
    // Queue deadline: never dispatched -> budget class, no fetch.
    await assert.rejects(
      client.session.list({}, undefined, { timeoutMs: 50 }),
      (error: unknown) => error instanceof HttpBudgetUnscheduledError
        && (error as InstanceType<typeof HttpBudgetUnscheduledError>).reason === 'queue-deadline',
    )
    assert.equal(fetches, 0, 'a queued request must not fetch')
    if (holder.kind === 'granted') holder.slot.release()
    // Granted: dispatch proof fires exactly once, fetch once.
    let dispatched = 0
    await client.session.list({}, undefined, { timeoutMs: 500, onDispatched: () => { dispatched += 1 } })
    assert.equal(dispatched, 1)
    assert.equal(fetches, 1)
    // Queued abort is a cancellation (AbortError), not a source fact.
    const holder2 = await acquireHttpBudget({ sourceId: 'holder2', kind: 'unary', lane: 'foreground' })
    const controller = new AbortController()
    const pending = client.session.list({}, controller.signal, { timeoutMs: 500 })
    controller.abort()
    await assert.rejects(pending, (error: unknown) => error instanceof DOMException && error.name === 'AbortError')
    if (holder2.kind === 'granted') holder2.slot.release()
  } finally {
    globalThis.fetch = originalFetch
    resetHttpBudgetForTests()
    restore()
  }
})

test('fetchInstanceSnapshot keeps a budget refusal provenance (never-dispatched)', async () => {
  const refusal = new HttpBudgetUnscheduledError('queue-deadline', 25)
  const client = { session: { list: async () => { throw refusal } } }
  await assert.rejects(fetchInstanceSnapshot(client as never), (error: unknown) => {
    assert.equal(error, refusal, 'wrapWireError must not relabel a never-dispatched request')
    return true
  })
})

test('fetchInstanceSnapshot 绝不伪造 sessionId：非字符串行直接丢弃', async () => {
  const client = listClient([
    summary({ sessionId: 'ok' }),
    summary({ sessionId: ['x'] }),
    summary({ sessionId: 42 }),
    summary({ sessionId: null }),
    summary({ sessionId: undefined }),
    summary({ sessionId: { id: 'x' } }),
    summary({ sessionId: '' }),
  ])
  const snapshot = await fetchInstanceSnapshot(client as never)
  assert.deepEqual(snapshot.sessions.map(row => row.sessionId), ['ok'],
    "String() 会把 ['x']/42/null/{id} 造成 'x'/'42'/'null'/'[object Object]' 这类假 id")
})

test('a 502/504 after-body failure is MutationOutcomeUnknown, never retryable failure', async () => {
  const originalFetch = globalThis.fetch
  try {
    const client = getInstanceClient('local')
    for (const [status, code] of [[504, 'upstream_timeout'], [502, 'upstream_failed']] as const) {
      globalThis.fetch = (async () => new Response(JSON.stringify({
        error: 'upstream failed after the request body was sent; the host may have applied it',
        code,
        details: { phase: 'after-body' },
      }), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch
      await assert.rejects(
        client.session.create({}, undefined),
        (error: unknown) => error instanceof MutationOutcomeUnknownError,
      )
    }
    // A read is not a mutation: the same wire fact is a LOST RESPONSE (retryable),
    // never "the host may have applied it". Classification is opt-in, so an
    // out-of-table read face (gitWorktree/snapshot through callUnary) is covered too.
    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: 'upstream failed after the body', code: 'upstream_failed', details: { phase: 'after-body' },
    }), { status: 502, headers: { 'content-type': 'application/json' } })) as typeof fetch
    await assert.rejects(
      client.session.list({}, undefined, { timeoutMs: 500 }),
      (error: unknown) => error instanceof ResponseLostError && !(error instanceof MutationOutcomeUnknownError),
    )
    await assert.rejects(
      client.callUnary('gitWorktree/snapshot', {}),
      (error: unknown) => error instanceof ResponseLostError,
      'the git read face is read-only: a lost answer must not claim a mutation',
    )
    // ... while the same read face can OPT IN as a mutation at the call site.
    await assert.rejects(
      client.callUnary('gitWorktree/remove', {}, undefined, { mutation: true }),
      (error: unknown) => error instanceof MutationOutcomeUnknownError,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a mutation that loses its transport after dispatch is outcome-unknown', async () => {
  const originalFetch = globalThis.fetch
  try {
    const client = getInstanceClient('local')
    // The answer never completes (the proxy died mid-response): a mutation may have
    // applied, so the caller must not treat this as a retryable transport failure.
    // The classification must NOT depend on the runtime's fetch wording: undici,
    // Chromium and WebKit each say something different.
    for (const message of ['fetch failed', 'Failed to fetch', 'Load failed', 'terminated']) {
      globalThis.fetch = (async () => {
        throw new TypeError(message)
      }) as typeof fetch
      await assert.rejects(
        client.session.rename({ sessionId: 's', title: 't' }),
        (error: unknown) => error instanceof MutationOutcomeUnknownError,
        message,
      )
    }
    // An unclassified HTTP answer on a mutation is ambiguous too (the host answered
    // with an error, but not in the RPC envelope) — never silently retryable.
    globalThis.fetch = (async () => new Response('{"error":"boom"}', {
      status: 500, headers: { 'content-type': 'application/json' },
    })) as typeof fetch
    await assert.rejects(
      client.session.rename({ sessionId: 's', title: 't' }),
      (error: unknown) => error instanceof MutationOutcomeUnknownError,
    )
    // ...but a PROVEN pre-forward rejection stays deterministic: the host never saw it.
    globalThis.fetch = (async () => new Response('{"error":"busy","code":"resource_exhausted"}', {
      status: 503, headers: { 'content-type': 'application/json' },
    })) as typeof fetch
    await assert.rejects(
      client.session.rename({ sessionId: 's', title: 't' }),
      (error: unknown) => error instanceof Error && !(error instanceof MutationOutcomeUnknownError),
    )
    // A READ keeps the plain transport failure: retrying it is safe.
    await assert.rejects(
      client.session.list({}, undefined, { timeoutMs: 500 }),
      (error: unknown) => !(error instanceof MutationOutcomeUnknownError),
    )
    // A deliberate caller abort is not an unknown outcome: the caller knows.
    const controller = new AbortController()
    globalThis.fetch = (async (_url: URL, init: RequestInit) => {
      controller.abort()
      assert.equal((init.signal as AbortSignal).aborted, true)
      throw new DOMException('aborted', 'AbortError')
    }) as typeof fetch
    await assert.rejects(
      client.session.rename({ sessionId: 's', title: 't' }, controller.signal),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('unary 错误码只承认字符串：数组 code 不得伪造 domain 词汇', async () => {
  const client = { session: { list: async () => ({ ok: false as const, error: { code: ['session/not-found'], message: 'gone', details: {} } }) } }
  await assert.rejects(fetchInstanceSnapshot(client as never), (err: any) => {
    assert.equal(err.code, 'unknown', '数组 code 不得成为会话语汇')
    return true
  })
  const okClient = { session: { list: async () => ({ ok: false as const, error: { code: 'session/not-found', message: 'gone', details: {} } }) } }
  await assert.rejects(fetchInstanceSnapshot(okClient as never), (err: any) => {
    assert.equal(err.code, 'session/not-found', '真字符串码照常透传')
    return true
  })
})

test('createHostDirectory 与 searchSessions 的坏形状不字符串化', async () => {
  const badCreate = { directoryPicker: { createDirectory: async () => ({ ok: true as const, value: { path: '/tmp/x' } }) } }
  await assert.rejects(createHostDirectory(badCreate as never, '/tmp', 'x'), (err: any) => {
    assert.equal(err.rpcError?.code, 'directory-create-failed', '非字符串 value 不得变成 [object Object] 路径')
    return true
  })
  const goodCreate = { directoryPicker: { createDirectory: async () => ({ ok: true as const, value: '/tmp/created' }) } }
  assert.equal(await createHostDirectory(goodCreate as never, '/tmp', 'x'), '/tmp/created')

  const search = { session: { search: async () => ({ ok: true as const, value: { items: [
    { sessionId: 's1', snippet: { html: 'x' } },
    { sessionId: ['s2'], snippet: 'hit' },
    { sessionId: 's3', snippet: 'hit' },
  ], hasMore: false } }) } }
  const rows = await searchSessions(search as never, 'q', new AbortController().signal,
    { archived: 'exclude', seen: [], refresh: false, onMatches: () => assert.fail() },
    async function* () { throw { code: 'gateway/invocation-unavailable', details: { endpoint: 'session/searchStream' } } })
  assert.deepEqual(rows.items, [{ sessionId: 's3', snippet: 'hit' }, { sessionId: 's1', snippet: '' }].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
    '非字符串 sessionId 行丢弃、非字符串 snippet 落空串')
})

test('fetchInstanceSnapshot derives workspace groups from session cwd facts', async () => {
  const client = listClient([
    summary({ sessionId: 's1', cwd: '/work/a', updatedAt: 300, running: true }),
    summary({ sessionId: 's2', cwd: '/work/a', updatedAt: 200 }),
    summary({ sessionId: 's3', cwd: '/work/b', updatedAt: 400 }),
    summary({ sessionId: 's4' }), // no cwd → ungrouped
    summary({ sessionId: 'sub', origin: 'subagent', cwd: '/work/a' }),
  ])
  const snapshot = await fetchInstanceSnapshot(client as never)
  // Groups ordered by newest session (/work/b has s3@400 first).
  assert.equal(snapshot.workspaces.length, 2)
  assert.deepEqual(snapshot.workspaces.map(w => w.title), ['b', 'a'])
  assert.equal(snapshot.workspaces[0].sessionIds.join(','), 's3')
  assert.equal(snapshot.workspaces[1].sessionIds.join(','), 's1,s2')
  // cwd-derived groups are DISPLAY-ONLY: every row carries the synthetic
  // marker so the sidebar disables its host-scoped mutations.
  assert.ok(snapshot.workspaces.every(workspace => workspace.synthetic === true))
  // Subagent rows never surface.
  assert.deepEqual(snapshot.sessions.map(row => row.sessionId), ['s1', 's2', 's3', 's4'])
  // Archive set has no unary wire source — documented degradation. The
  // snapshot must mark its archive set NOT known so consumers never read the
  // empty set as "no archived sessions".
  assert.deepEqual(snapshot.archivedSessionIds, [])
  assert.equal(snapshot.archiveSetKnown, false)
  // 置顶集同一条三态规矩：unary 兜底没有置顶线源，必须报未知（false）而不是"确实没有"，
  // 否则侧栏会在兜底来源上把空集当权威、pin 方向与标记一起说谎。
  assert.equal(snapshot.pinSetKnown, false)
  assert.deepEqual(snapshot.pinnedSessionIds, [])
})

test('fetchInstanceSnapshot resolves the official display label on the unary path', async () => {
  // I3: the unary wire carries no displayTitle, so the builder applies the
  // ladder itself — durable title, then the cwd basename, then the id. A row
  // whose title the host could not read (title projection empty) must NOT
  // arrive labelless: the sidebar would render 「未命名会话」 for it.
  // The REAL shape of a label-less predecessor record: the official title unit
  // serves `null` (schema `string().min(1).nullable()`), and an empty string is
  // impossible on the wire — both must resolve by the same ladder.
  const client = listClient([
    summary({ sessionId: 'titled', cwd: '/work/a', projections: { values: { title: 'Real title' } } }),
    summary({ sessionId: 'untitled', cwd: '/work/dsh-chamber', projections: { values: { title: null } } }),
    summary({ sessionId: 'empty-title', cwd: '/work/dsh-chamber', projections: { values: { title: '' } } }),
    summary({ sessionId: 'nowhere' }),
  ])
  const snapshot = await fetchInstanceSnapshot(client as never)
  const byId = new Map(snapshot.sessions.map(row => [row.sessionId, row]))
  assert.equal(byId.get('titled')?.displayTitle, 'Real title')
  assert.equal(byId.get('titled')?.title, 'Real title', 'the durable title still rides alongside')
  assert.equal(byId.get('untitled')?.title, undefined, 'an empty wire title is dropped from the durable field')
  assert.equal(byId.get('untitled')?.displayTitle, 'dsh-chamber', 'the official label is the directory name')
  assert.equal(byId.get('empty-title')?.displayTitle, 'dsh-chamber', 'an empty wire title resolves the same way')
  assert.equal(byId.get('nowhere')?.displayTitle, 'nowhere', 'last resort: the raw session id')
})

test('fetchInstanceSnapshot surfaces no-cwd sessions ungrouped and keeps wire rows', async () => {
  const client = listClient([summary({ sessionId: 's1' }), summary({ sessionId: 's2', cwd: '/x' })])
  const snapshot = await fetchInstanceSnapshot(client as never)
  assert.equal(snapshot.workspaces.length, 1)
  assert.equal(snapshot.workspaces[0].title, 'x')
  assert.deepEqual(snapshot.workspaces[0].sessionIds, ['s2'])
  assert.equal(snapshot.workspaces[0].synthetic, true)
  assert.deepEqual(snapshot.sessions.map(row => row.sessionId), ['s1', 's2'])
})

test('fetchInstanceSnapshot cwd grouping titles handle Windows separators, trailing slashes and the root', async () => {
  // Grouping keys are the EXACT cwd strings: a Windows drive path and a
  // POSIX path are distinct directories even when their basenames agree, so
  // they must never merge into one group. What the derivation DOES handle is
  // the TITLE presentation: backslash separators ('C:\work\proj' → 'proj'),
  // trailing separators ('/work/proj/' → 'proj'), and the root ('' after the
  // trim falls back to the raw cwd '/' — never an empty title). All three
  // sessions share the default updatedAt, so the stable recency sort keeps
  // insertion order.
  const client = listClient([
    summary({ sessionId: 's1', cwd: 'C:\\work\\proj' }),
    summary({ sessionId: 's2', cwd: '/work/proj/' }),
    summary({ sessionId: 's3', cwd: '/' }),
  ])
  const snapshot = await fetchInstanceSnapshot(client as never)
  assert.equal(snapshot.workspaces.length, 3)
  assert.deepEqual(snapshot.workspaces.map(w => w.title), ['proj', 'proj', '/'])
  assert.deepEqual(snapshot.workspaces.map(w => w.workspaceId), [
    '__cwd__:C:\\work\\proj',
    '__cwd__:/work/proj/',
    '__cwd__:/',
  ])
  assert.deepEqual(snapshot.workspaces.map(w => w.sessionIds), [['s1'], ['s2'], ['s3']])
})

import {
  archiveSession,
  bindInstanceClient,
  callAndThrow,
  getInstanceClient,
  InstanceRpcError,
  pinSession,
  releaseInstanceClient,
  sessionArchiveRefusal,
  unpinSession,
} from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import {
  InstanceUnavailableError,
} from '../../../dsh-chamber-client-core/src/instance-api.ts'
import { throwIfInstanceUnavailable } from '../../../dsh-chamber-client-core/src/wire-error.ts'

/** JSON response carrying the wire content type. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Run `body` with globalThis.fetch stubbed, restoring it on every path. */
async function withFetch<T>(stub: typeof fetch, body: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = stub
  try { return await body() } finally { globalThis.fetch = original }
}

test('503 classification: not-ready answers surface as InstanceUnavailableError (not-ready prefix + state)', async () => {
  const notReady = (async () => jsonResponse({
    code: 'instance_unavailable',
    error: 'instance is still starting',
    details: { state: 'starting' },
  }, 503)) as typeof fetch
  await withFetch(notReady, async () => {
    const client = getInstanceClient('local')
    // The prefix comes from the wrapper-level wrapWireError; the additive
    // details.state must survive the bounded failure-body read.
    await assert.rejects(
      () => client.session.list({}),
      (error: unknown) => {
        assert.ok(error instanceof InstanceUnavailableError)
        assert.equal((error as InstanceUnavailableError).state, 'starting')
        return true
      },
    )
  })
})

test('503 re-wrap through fetchInstanceSnapshot preserves details.state', async () => {
  const notReady = (async () => jsonResponse({
    code: 'instance_unavailable',
    error: 'the local dsh instance is not ready',
    details: { state: 'degraded' },
  }, 503)) as typeof fetch
  await withFetch(notReady, async () => {
    await assert.rejects(
      () => fetchInstanceSnapshot(getInstanceClient('local')),
      (error: unknown) => {
        assert.ok(error instanceof InstanceUnavailableError)
        assert.equal((error as InstanceUnavailableError).state, 'degraded')
        assert.equal(error.message, '实例未就绪：the local dsh instance is not ready')
        return true
      },
    )
  })
})

test('throwIfInstanceUnavailable shares InstanceUnavailableError identity and carries details.state', () => {
  assert.throws(
    () => throwIfInstanceUnavailable({
      status: 503,
      ok: false,
      body: {
        code: 'instance_unavailable',
        error: 'the local dsh instance is not ready',
        details: { state: 'degraded' },
      },
    } as never),
    (error: unknown) => {
      assert.ok(error instanceof InstanceUnavailableError, 'the plugin-inventory carrier must throw the same class')
      assert.equal((error as InstanceUnavailableError).state, 'degraded')
      assert.equal(error.message, '实例未就绪：the local dsh instance is not ready')
      return true
    },
  )
})
test('the Chamber session client leaves deletion and stop coordination to the official workspace service', () => {
  const client = getInstanceClient('local')
  assert.equal('cancel' in client.session, false)
  assert.equal('deleteSession' in client.workspace, false)
  assert.equal('archiveCleanup' in client, false)
})

// ---------------------------------------------------------------------------
// Archive admission (dsh 0.1.7): the two-phase official wire — plain first,
// stop-and-archive only after a `workspace/session-active` refusal named what
// still runs. A non-refusal failure and a malformed refusal both keep the raw
// surface: the confirmation's list is a promise about what will stop.
// ---------------------------------------------------------------------------

/** A client whose workspace.archiveSession records every payload. */
function archiveClient(): { client: unknown; requests: unknown[] } {
  const requests: unknown[] = []
  return {
    requests,
    client: {
      workspace: {
        archiveSession: async (payload: unknown) => {
          requests.push(payload)
          return { ok: true as const, value: { archivedSessionIds: [] } }
        },
      },
    },
  }
}

test('archiveSession sends the additive stopActivity field only when true', async () => {
  const { client, requests } = archiveClient()
  await archiveSession(client as never, 's1')
  await archiveSession(client as never, 's2', {})
  await archiveSession(client as never, 's3', { stopActivity: true })
  assert.deepEqual(requests, [{ sessionId: 's1' }, { sessionId: 's2' }, { sessionId: 's3', stopActivity: true }],
    'the plain first call stays byte-identical to the pre-admission wire')
})

test('sessionArchiveRefusal decodes exactly the official session-active refusal', () => {
  const refusal = new InstanceRpcError('workspace/session-active', 'busy', {
    sessionId: 's1',
    activity: [{ kind: 'turn' }, { kind: 'job', items: [{ id: 'j1', label: 'build' }] }],
  })
  assert.deepEqual(sessionArchiveRefusal(refusal), [
    { kind: 'turn', items: [] },
    { kind: 'job', items: [{ id: 'j1', label: 'build' }] },
  ])
  // Every other outcome stays on the caller's raw surface.
  assert.equal(sessionArchiveRefusal(new InstanceRpcError('workspace/unknown-session', 'gone')), undefined)
  assert.equal(sessionArchiveRefusal(new Error('transport exploded')), undefined)
  assert.equal(sessionArchiveRefusal(
    new InstanceRpcError('workspace/session-active', 'busy', { activity: 'turn' }),
  ), undefined)
})

test('archiveSession posts the official request shape and keeps a WIRE-level refusal decodable', async () => {
  // Shape and carrier in one: the first call must be the plain official request
  // (no stopActivity), the confirmed phase adds the additive field, and a
  // refusal crossing the unary carrier must keep details — the confirmation's
  // whole input — instead of silently degrading every refusal to a row error.
  const bodies: string[] = []
  const instanceId = 'wire-archive-shape'
  const client = getInstanceClient(instanceId)
  let refuse = true
  const stub: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(init?.body ?? '{}')
    bodies.push(raw)
    const envelope = JSON.parse(raw) as { rpcId?: string }
    const result = refuse
      ? {
          ok: false,
          error: {
            code: 'workspace/session-active',
            message: 'cannot archive session s1: the session is active (turn, job)',
            details: {
              sessionId: 's1',
              activity: [{ kind: 'turn' }, { kind: 'job', items: [{ id: 'j1', label: 'build' }] }],
            },
          },
        }
      : { ok: true, value: {} }
    refuse = false
    return jsonResponse({ type: 'server-response', rpcId: envelope.rpcId, result })
  }) as typeof fetch
  try {
    await withFetch(stub, async () => {
      const error = await archiveSession(client, 's1').then(() => undefined, (reason: unknown) => reason)
      assert.ok(error instanceof InstanceRpcError, 'a business refusal is an InstanceRpcError, not a transport error')
      assert.deepEqual(sessionArchiveRefusal(error), [
        { kind: 'turn', items: [] },
        { kind: 'job', items: [{ id: 'j1', label: 'build' }] },
      ])
      await archiveSession(client, 's1', { stopActivity: true })
    })
  } finally { releaseInstanceClient(instanceId) }
  const first = JSON.parse(bodies[0] as string) as { method?: string; payload?: unknown }
  assert.equal(first.method, 'workspace/archiveSession')
  assert.deepEqual(first.payload, { args: { request: { sessionId: 's1' } } })
  const second = JSON.parse(bodies[1] as string) as { method?: string; payload?: unknown }
  assert.equal(second.method, 'workspace/archiveSession')
  assert.deepEqual(second.payload, { args: { request: { sessionId: 's1', stopActivity: true } } })
})

test('the unarchive accessor posts the official workspace/unarchiveSession envelope (I-1)', async () => {
  // Restore is the additive reverse of archive: one official argument, no
  // stopActivity-style admission, no local field. The arg key must be the
  // @Remote parameter name (request), like every other workspace mutation
  // (session-mutations.ts calls this accessor through the exported callAndThrow).
  const bodies: string[] = []
  const instanceId = 'wire-unarchive-shape'
  const client = getInstanceClient(instanceId)
  const stub: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(init?.body ?? '{}')
    bodies.push(raw)
    const envelope = JSON.parse(raw) as { rpcId?: string }
    return jsonResponse({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: {} } })
  }) as typeof fetch
  try {
    await withFetch(stub, async () => {
      await callAndThrow(() => client.workspace.unarchiveSession({ sessionId: 's1' }))
    })
  } finally { releaseInstanceClient(instanceId) }
  const body = JSON.parse(bodies[0] as string) as { method?: string; payload?: unknown }
  assert.equal(body.method, 'workspace/unarchiveSession')
  assert.deepEqual(body.payload, { args: { request: { sessionId: 's1' } } })
})

test('the pin/unpin accessors post the official workspace envelopes', async () => {
  // Pin landing: two official idempotent Remotes with the same single { sessionId }
  // request key as every other workspace mutation. No local field, no second phase —
  // the marker set arrives on the follow push only.
  const bodies: string[] = []
  const instanceId = 'wire-pin-shape'
  const client = getInstanceClient(instanceId)
  const stub: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(init?.body ?? '{}')
    bodies.push(raw)
    const envelope = JSON.parse(raw) as { rpcId?: string }
    return jsonResponse({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { pinnedSessionIds: ['s1'] } } })
  }) as typeof fetch
  try {
    await withFetch(stub, async () => {
      await pinSession(client, 's1')
      await unpinSession(client, 's1')
    })
  } finally { releaseInstanceClient(instanceId) }
  const first = JSON.parse(bodies[0] as string) as { method?: string; payload?: unknown }
  assert.equal(first.method, 'workspace/pinSession')
  assert.deepEqual(first.payload, { args: { request: { sessionId: 's1' } } })
  const second = JSON.parse(bodies[1] as string) as { method?: string; payload?: unknown }
  assert.equal(second.method, 'workspace/unpinSession')
  assert.deepEqual(second.payload, { args: { request: { sessionId: 's1' } } })
})

test('not-ready carrier: an old body, an unknown phase and a malformed phase stay honest', () => {
  const throwFor = (body: unknown): unknown => {
    try {
      throwIfInstanceUnavailable({ status: 503, ok: false, body } as never)
    } catch (error) {
      return error
    }
    return null
  }
  // An older control plane carries no details: the class and message must survive,
  // and state stays undefined so the UI falls back to the generic not-ready copy.
  const old = throwFor({ code: 'instance_unavailable', error: 'not ready' })
  assert.ok(old instanceof InstanceUnavailableError)
  assert.equal((old as InstanceUnavailableError).state, undefined)
  assert.equal((old as Error).message, '实例未就绪：not ready')
  // An unknown phase rides through untouched (the mapping table decides the copy).
  const unknown = throwFor({ code: 'instance_unavailable', error: 'x', details: { state: 'some-future-state' } })
  assert.equal((unknown as InstanceUnavailableError).state, 'some-future-state')
  // A malformed phase is dropped, never crashes the carrier.
  for (const bad of [7, null, {}, ['degraded']]) {
    const malformed = throwFor({ code: 'instance_unavailable', error: 'x', details: { state: bad } })
    assert.ok(malformed instanceof InstanceUnavailableError)
    assert.equal((malformed as InstanceUnavailableError).state, undefined)
  }
  // No details at all (null) is the same as absent.
  const nullDetails = throwFor({ code: 'instance_unavailable', error: 'x', details: null })
  assert.equal((nullDetails as InstanceUnavailableError).state, undefined)
})

test('mutation leases are same-sourced with the size-derived budget (design 26 §D7)', () => {
  // The mutation timeout is body-derived (up to ~60 min): a 5-min lease would let the
  // page-budget watchdog reap a live slot. Wiring lock: the mutation branch must pass
  // the long ceiling; the ordinary-read branch must keep the default cap.
  const source = readFileSync(new URL('../../../dsh-chamber-client-core/src/instance-api.ts', import.meta.url), 'utf8')
  assert.match(source, /httpBudgetLeaseFor\(timeoutMs, MAX_LONG_UNARY_LEASE_MS\)/, 'mutation branch must use the long ceiling')
  assert.match(source, /MAX_LONG_UNARY_LEASE_MS,\n\} from '\.\/http-budget\.ts'/, 'the long ceiling must come from the budget module')
})

test('gateway-runtime actions are same-sourced with their 12-minute budget', () => {
  const source = readFileSync(new URL('../../../dsh-chamber-client-core/src/gateway-runtime.ts', import.meta.url), 'utf8')
  assert.match(source, /httpBudgetLeaseFor\(init\.timeoutMs \?\? 12 \* 60_000, MAX_LONG_UNARY_LEASE_MS\)/, 'runtime actions must take the long ceiling')
})

test('an abort listener sees the new client and may replace it again without losing its binding', t => {
  const id = 'ssh-client-abort-reentry'
  t.after(() => releaseInstanceClient(id))
  bindInstanceClient(id, 'a'.repeat(64))
  let seen: string | undefined
  getInstanceClient(id).signal.addEventListener('abort', () => {
    const replacement = getInstanceClient(id)
    seen = replacement.fingerprint
    bindInstanceClient(id, 'c'.repeat(64))
  })
  bindInstanceClient(id, 'b'.repeat(64))
  assert.equal(seen, 'b'.repeat(64))
  assert.equal(getInstanceClient(id).fingerprint, 'c'.repeat(64))
})

test('streaming search preserves host order, validated spans and continuation scope', async () => {
  const published: string[][] = []
  const client = { session: { search: () => assert.fail('no downgrade') } }
  const page = {
    archived: 'include' as const,
    seen: ['seen'],
    refresh: false,
    onMatches: (rows: { sessionId: string }[]) => published.push(rows.map(r => r.sessionId)),
  }
  const result = await searchSessions(client, 'abc', new AbortController().signal, page, async function* (request) {
    assert.deepEqual(request, { query: 'abc', archived: 'include', seen: ['seen'], expanded: true, continuation: true })
    yield { type: 'matches', items: [{ sessionId: 'seen' }, { sessionId: 'x', snippet: 'na' }] }
    yield {
      type: 'matches',
      items: [
        { sessionId: 'y', snippet: 'b' },
        {
          sessionId: 'x',
          snippet: 'abc',
          title: 'new',
          field: 'response',
          highlights: [
            { start: -1, end: 1 },
            { start: 0, end: 2 },
            { start: 1, end: 3 },
            { start: 2, end: 9 },
          ],
        },
      ],
    }
    yield { type: 'done', complete: false, hasMore: true, available: true, progress: { state: 'indexing' } }
  })
  assert.deepEqual(published, [['x'], ['x', 'y']])
  assert.deepEqual(result.items[0], {
    sessionId: 'x',
    snippet: 'abc',
    title: 'new',
    field: 'response',
    highlights: [{ start: 0, end: 2 }],
  })
  assert.equal(result.indexing, true)
  assert.equal(result.hasMore, true)
})

test('an authorization error, transport loss or incomplete stream never replays a query as unary', async () => {
  let calls = 0
  const client = {
    session: {
      search: async () => {
        calls++
        return { ok: true as const, value: { items: [] } }
      },
    },
  }
  const page = { archived: 'exclude' as const, seen: [], refresh: false, onMatches: () => {} }
  for (const error of [
    new Error('offline'),
    { code: 'gateway/unauthorized' },
    { code: 'gateway/invocation-unavailable', details: { endpoint: 'other' } },
  ]) {
    await assert.rejects(
      searchSessions(client, 'q', new AbortController().signal, page, async function* () {
        throw error
      }),
      e => e === error,
    )
  }
  await assert.rejects(
    searchSessions(client, 'q', new AbortController().signal, page, async function* () {
      yield { type: 'matches', items: [] }
    }),
    /terminal/,
  )
  assert.equal(calls, 0)
})
