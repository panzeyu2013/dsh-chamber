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
    assert.equal(isSessionNotAttached(err), false, '取消失败绝不能被读成幂等成功')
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

// ---------------------------------------------------------------------------
// archiveCleanup (design 24): wrapper decode, error classes and the 404
// discrimination rule. HTTP legs stub globalThis.fetch (node has fetch).
// ---------------------------------------------------------------------------

import {
  archiveSession,
  bindInstanceClient,
  callAndThrow,
  getInstanceClient,
  InstanceRpcError,
  pinSession,
  purgeArchivedSessions,
  releaseInstanceClient,
  sessionArchiveRefusal,
  stopSessionsForPurge,
  unpinSession,
  type SessionRunningLineage,
  type ArchiveCleanupPurgeResult,
} from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import {
  cancelSession,
  fetchSessionRunningLineage,
  InstanceUnavailableError,
  isSessionNotAttached,
  sessionPurgeClosure,
  upwardChainComplete,
} from '../../../dsh-chamber-client-core/src/instance-api.ts'
import { throwIfInstanceUnavailable } from '../../../dsh-chamber-client-core/src/wire-error.ts'
import {
  ARCHIVE_CLEANUP_PURGE_METHOD,
  archiveCleanupEndpoint,
} from '@dsh-chamber/dsh-chamber-wire'

/** The REQUIRED purge counts every host always emits; overrides replace one. */
const REQUIRED_COUNT_DEFAULTS = {
  deletedSessions: 2,
  deletedSubagents: 2,
  skippedRunning: 1,
  skippedLoaded: 0,
  forcedLoaded: 0,
  skippedProtected: 0,
} as const

function cleanupClient(overrides: Record<string, unknown> = {}) {
  const nested = (payload: unknown) => ({ ok: true as const, value: { ok: true as const, value: payload } })
  return {
    archiveCleanup: {
      purge: async () => nested({
        ...REQUIRED_COUNT_DEFAULTS,
        errors: [],
        ...overrides,
      }),
    },
  }
}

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

/** Stub answering every unary RPC with the generic carrier `{ok:true,value:result}`, recording bodies. */
function rpcStub(result: unknown, bodies: string[] = []): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(init?.body ?? '')
    bodies.push(raw)
    const envelope = JSON.parse(raw) as { rpcId?: string }
    return jsonResponse({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: result } })
  }) as typeof fetch
}

test('purgeArchivedSessions decodes counts and per-item errors (partial failure is visible)', async () => {
  const client = cleanupClient({
    deletedSessions: 1,
    errors: [
      { sessionId: 's2', code: 'storage', message: 'fake failure' },
      { sessionId: 'bad' }, // malformed record dropped
      'not-an-object',
    ],
  })
  const result: ArchiveCleanupPurgeResult = await purgeArchivedSessions(client as never, ['s1'])
  assert.equal(result.deletedSessions, 1)
  assert.equal(result.deletedSubagents, 2)
  assert.equal(result.skippedRunning, 1)
  assert.equal(result.skippedLoaded, 0)
  assert.deepEqual(result.errors, [{ sessionId: 's2', code: 'storage', message: 'fake failure' }])
  // The host's registry-global orphan sweep count (design 24 §12)
  // is absent when the host did not report it.
  assert.equal(result.clearedOrphanMembers, undefined)
})

test('purgeArchivedSessions carries the orphan-sweep count when the host reports it', async () => {
  const client = cleanupClient({ deletedSessions: 0, clearedOrphanMembers: 3 })
  const result: ArchiveCleanupPurgeResult = await purgeArchivedSessions(client as never, ['s1'])
  assert.equal(result.deletedSessions, 0)
  assert.equal(result.clearedOrphanMembers, 3)
})

test('purgeArchivedSessions fails loud on REQUIRED-count drift — absence is never a zero', async () => {
  // Every REQUIRED count is part of the pinned host contract: a renamed or
  // dropped field must surface, never decode into "the host deleted nothing".
  for (const key of Object.keys(REQUIRED_COUNT_DEFAULTS) as Array<keyof typeof REQUIRED_COUNT_DEFAULTS>) {
    // An explicit undefined overrides the fixture default (a deleted key would
    // just let the default spread back in): the decoder sees the key as absent.
    const drifted = { ...REQUIRED_COUNT_DEFAULTS, [key]: undefined }
    await assert.rejects(
      () => purgeArchivedSessions(cleanupClient(drifted) as never, ['s1']),
      (error: unknown) => error instanceof Error && error.message.includes(`缺少必需的 ${key}`),
      `a missing ${key} must throw`,
    )
  }
  // Present-but-malformed is drift too (JSON cannot carry NaN/Infinity, so the
  // fixture passes the values the decoder must still refuse).
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
    await assert.rejects(
      () => purgeArchivedSessions(cleanupClient({ deletedSessions: bad }) as never, ['s1']),
      /畸形结果.*deletedSessions/,
      String(bad),
    )
  }
})

test('purgeArchivedSessions fails loud on a PRESENT malformed optional count or truncated flag', async () => {
  // Only a missing key is the documented "zero / old host" answer; a present
  // malformed value is contract drift, never silently absent.
  await assert.rejects(
    () => purgeArchivedSessions(cleanupClient({ clearedOrphanMembers: -2 }) as never, ['s1']),
    /畸形结果.*clearedOrphanMembers/,
  )
  await assert.rejects(
    () => purgeArchivedSessions(cleanupClient({ clearedOrphanMembers: '3' }) as never, ['s1']),
    /畸形结果.*clearedOrphanMembers/,
  )
  await assert.rejects(
    () => purgeArchivedSessions(cleanupClient({ truncated: 'yes' }) as never, ['s1']),
    /畸形结果.*truncated/,
  )
})

test('purgeArchivedSessions carries the resident-retained id list (design 24 §4 step 9) and never fabricates ids', async () => {
  // The host kept these roots archived because the instance process still
  // serves them: the manager labels exactly those rows.
  const client = cleanupClient({
    deletedSessions: 2,
    forcedLoaded: 2,
    residentRetainedRoots: ['s1', 's2'],
  })
  const result = await purgeArchivedSessions(client as never, ['s1', 's2'])
  assert.deepEqual(result.residentRetainedRoots, ['s1', 's2'])
  // Older hosts / zero-retention runs omit the field entirely.
  const absent = await purgeArchivedSessions(cleanupClient({ deletedSessions: 1 }) as never, ['s1'])
  assert.equal(absent.residentRetainedRoots, undefined)
  // Malformed shapes degrade to absent or drop the bad entries — an id list is
  // only a row LABEL, and a fabricated one would label the wrong row.
  assert.equal((await purgeArchivedSessions(cleanupClient({ residentRetainedRoots: 's1' }) as never, ['s1'])).residentRetainedRoots, undefined)
  assert.equal((await purgeArchivedSessions(cleanupClient({ residentRetainedRoots: [] }) as never, ['s1'])).residentRetainedRoots, undefined)
  const mixed = await purgeArchivedSessions(
    cleanupClient({ residentRetainedRoots: ['s1', 7, '', null, 's2'] }) as never,
    ['s1', 's2'],
  )
  assert.deepEqual(mixed.residentRetainedRoots, ['s1', 's2'])
  // Duplicates collapse: the list feeds a count AND a label set, and a
  // duplicated id would make the note over-count the rows it labels.
  const dupes = await purgeArchivedSessions(
    cleanupClient({ residentRetainedRoots: ['s1', 's1', 's2', 's1'] }) as never,
    ['s1', 's2'],
  )
  assert.deepEqual(dupes.residentRetainedRoots, ['s1', 's2'])
})

test('archiveCleanup business failures decode the NESTED domain carrier (security review Major-1)', async () => {
  // Realistic two-level wire: the generic RPC layer answers ok:true and the
  // host domain carrier rides nested in `value` ({ok:false,error}). A busy
  // or registry-unreadable answer must surface as a thrown `${code}: …`
  // message — NEVER decode into empty counts (a second shell would otherwise
  // render `archive.purge.note.empty` while another purge is running).
  const client = {
    archiveCleanup: {
      purge: async () => ({ ok: true as const, value: { ok: false as const, error: { code: 'registry-unreadable', message: 'unreadable', details: {} } } }),
    },
  }
  await assert.rejects(() => purgeArchivedSessions(client as never, ['s1']), (error: unknown) => {
    return error instanceof Error && error.message.startsWith('registry-unreadable:')
  })
  // RPC-level ok:false (transport refusal) keeps the same shape.
  const refusedTransport = {
    archiveCleanup: {
      purge: async () => ({ ok: false as const, error: { code: 'unclaimed', message: 'x', details: {} } }),
    },
  }
  await assert.rejects(() => purgeArchivedSessions(refusedTransport as never, ['s1']), (error: unknown) => {
    return error instanceof Error && error.message.startsWith('unclaimed:')
  })
})

test('malformed nested domain carriers FAIL LOUD — never decode into empty counts (review follow-up F1)', async () => {
  // decodeDomainResult's fail-closed shape contract: the nested carrier must
  // be an object carrying a boolean ok, and ok:true must carry an OBJECT
  // value (purge domain values are always objects). Every other shape —
  // value 42 / null / missing, an array or absent carrier, non-boolean ok —
  // throws the loud zh malformed-domain error, never a silent empty purge
  // result.
  const resolveAs = (payload: unknown) => ({ ok: true as const, value: payload })
  const shapes: Array<{ name: string; shape: unknown }> = [
    { name: 'purge ok:true value is a number (7)', shape: resolveAs({ ok: true as const, value: 7 }) },
    { name: 'purge ok:true value is null', shape: resolveAs({ ok: true as const, value: null }) },
    { name: 'purge ok:true value is undefined', shape: resolveAs({ ok: true as const, value: undefined }) },
    { name: 'purge carrier is an array', shape: resolveAs([{ ok: true, value: {} }]) },
    { name: 'purge carrier absent (no value slot)', shape: { ok: true as const } },
    { name: 'purge ok is not boolean (string)', shape: resolveAs({ ok: 'yes', value: {} }) },
    { name: 'purge ok is not boolean (number)', shape: resolveAs({ ok: 1, value: {} }) },
  ]
  for (const c of shapes) {
    const client = {
      archiveCleanup: {
        purge: async () => c.shape,
      },
    }
    await assert.rejects(() => purgeArchivedSessions(client as never, ['s1']), (error: unknown) => {
      return error instanceof Error && error.message.startsWith('归档清理域返回了畸形结果')
    }, c.name)
  }
})

test('404 discrimination: instance_not_found stays a generic transport failure; other 404s map to domain missing', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  // First call: control-plane unknown-instance 404 (body code present). Second:
  // a host 404 with no instance_not_found code (a domain the runtime tree does
  // not mount).
  const responses = [
    jsonResponse({ code: 'instance_not_found', error: 'unknown instance path' }, 404),
    jsonResponse({ error: 'method not registered' }, 404),
  ]
  await withFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return responses.shift() as Response
  }) as typeof fetch, async () => {
    const client = getInstanceClient('local')
    await assert.rejects(
      () => client.archiveCleanup.purge(['s1'], true, []),
      (error: unknown) => error instanceof Error && error.message.includes('HTTP 404')
        && error.name !== 'InstanceDomainMissingError',
    )
    await assert.rejects(
      () => client.archiveCleanup.purge(['s1'], true, []),
      (error: unknown) => error instanceof Error && error.name === 'InstanceDomainMissingError',
    )
  })
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.url.includes('/api/i/local/api/archiveCleanup/purge')))
  const body = JSON.parse(String(calls[0]?.init?.body)) as { method?: string; payload?: unknown }
  assert.equal(body.method, archiveCleanupEndpoint(ARCHIVE_CLEANUP_PURGE_METHOD))
  assert.deepEqual(body.payload, { args: { sessionIds: ['s1'], force: true, protectSessionIds: [] } })
})

test('404 discrimination: oversized 404 bodies stay safe under the bounded read (review follow-up F10)', async () => {
  // A body far beyond the 4 KiB cap is never fully consumed: the bounded probe
  // resolves null and the conservative domain-missing throw follows — no crash.
  const oversized = 'x'.repeat(64 * 1024)
  const responses = [
    // Even an oversized body that WOULD carry instance_not_found past the cap
    // is not trusted — the discrimination only reads a tiny code JSON.
    jsonResponse({ code: 'instance_not_found', error: oversized }, 404),
    new Response(oversized, { status: 404 }),
  ]
  await withFetch((async () => responses.shift() as Response) as typeof fetch, async () => {
    const client = getInstanceClient('local')
    await assert.rejects(
      () => client.archiveCleanup.purge(['s1'], true, []),
      (error: unknown) => error instanceof Error && error.name === 'InstanceDomainMissingError',
    )
    await assert.rejects(
      () => client.archiveCleanup.purge(['s1'], true, []),
      (error: unknown) => error instanceof Error && error.name === 'InstanceDomainMissingError',
    )
  })
})

test('purge wrapper maps no-response outcomes to honest retry copy (design 24 §5)', async () => {
  const timeout = new Error('signal timed out')
  timeout.name = 'TimeoutError'
  const network = new TypeError('fetch failed')
  const timeoutClient = {
    archiveCleanup: {
      purge: async () => { throw timeout },
    },
  }
  const networkClient = {
    archiveCleanup: {
      purge: async () => { throw network },
    },
  }
  await assert.rejects(() => purgeArchivedSessions(timeoutClient as never, ['s1']), /可能仍在进行.*重复执行是安全的/)
  await assert.rejects(() => purgeArchivedSessions(networkClient as never, ['s1']), /可能仍在进行.*重复执行是安全的/)
  // A deterministic business failure still surfaces verbatim (never remapped).
  const refused = {
    archiveCleanup: {
      purge: async () => ({ ok: true as const, value: { ok: false as const, error: { code: 'registry-unreadable', message: 'unreadable', details: {} } } }),
    },
  }
  await assert.rejects(() => purgeArchivedSessions(refused as never, ['s1']), (error: unknown) => {
    return error instanceof Error && error.message.startsWith('registry-unreadable:')
  })
  // A proxy 504 upstream_timeout is an uncertain outcome (the host may still
  // be purging) — the honest "may still be running" copy, never "不可达".
  const proxiedTimeout = {
    archiveCleanup: {
      purge: async () => { throw new Error('实例不可达：transport failure for endpoint: HTTP 504 upstream_timeout') },
    },
  }
  await assert.rejects(() => purgeArchivedSessions(proxiedTimeout as never, ['s1']), /可能仍在进行.*重复执行是安全的/)
})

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
      () => client.archiveCleanup.purge(['s1'], true, []),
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

test('purgeArchivedSessions always sends {sessionIds, force:true, protectSessionIds} — one shape, no legacy legs (2026-09 protection amendment)', async () => {
  const bodies: string[] = []
  const client = getInstanceClient('local')
  const result = await withFetch(rpcStub({
    ok: true,
    value: {
      deletedSessions: 1, deletedSubagents: 0, skippedRunning: 0, skippedLoaded: 0,
      forcedLoaded: 1, skippedProtected: 2, errors: [],
    },
  }, bodies), () => purgeArchivedSessions(client, ['s1', 's2'], ['s9']))
  assert.equal(result.deletedSessions, 1)
  assert.equal(result.forcedLoaded, 1)
  assert.equal(result.skippedProtected, 2, 'the host-reported protected-tree count is decoded')
  assert.equal(bodies.length, 1, 'exactly one call — no skew retry leg exists')
  const argsOf = (raw: string): unknown => (JSON.parse(raw) as { payload?: unknown }).payload
  assert.deepEqual(argsOf(bodies[0] as string), {
    args: { sessionIds: ['s1', 's2'], force: true, protectSessionIds: ['s9'] },
  })
})

test('purgeArchivedSessions: no protectable session still sends the same shape with an empty protected set', async () => {
  const bodies: string[] = []
  const client = getInstanceClient('local')
  const result = await withFetch(
    rpcStub({
      ok: true,
      value: { ...REQUIRED_COUNT_DEFAULTS, deletedSessions: 0, deletedSubagents: 0, skippedRunning: 0, errors: [] },
    }, bodies),
    () => purgeArchivedSessions(client, []),
  )
  assert.equal(result.deletedSessions, 0)
  assert.equal(result.skippedProtected, 0, 'the host-reported protected-tree count rides through verbatim')
  const payload = (JSON.parse(bodies[0] as string) as { payload?: unknown }).payload
  // [] is the delimiter for "delete nothing" and MUST NOT be normalized to a
  // whole-set request; the protected set is explicit and empty.
  assert.deepEqual(payload, { args: { sessionIds: [], force: true, protectSessionIds: [] } })
})

test('purgeArchivedSessions surfaces a host args refusal verbatim (no compatibility fallback exists)', async () => {
  const refused = {
    archiveCleanup: {
      purge: async () => ({
        ok: true as const,
        value: { ok: false as const, error: { code: 'gateway/arguments-invalid', message: 'unexpected "protectSessionIds"', details: {} } },
      }),
    },
  }
  await assert.rejects(() => purgeArchivedSessions(refused as never, ['s1'], ['s9']), (error: unknown) => {
    return error instanceof Error && error.message.startsWith('gateway/arguments-invalid:')
  })
})

test('cancelSession posts the official session/cancel request shape', async () => {
  const bodies: string[] = []
  await withFetch(rpcStub({ ok: true, value: { accepted: true } }, bodies), async () => {
    await cancelSession(getInstanceClient('local'), 's1')
  })
  const envelope = JSON.parse(bodies[0] as string) as { method?: string; payload?: unknown }
  assert.equal(envelope.method, 'session/cancel')
  assert.deepEqual(envelope.payload, { args: { request: { sessionId: 's1' } } })
})

test('fetchSessionRunningLineage keeps subagent rows but only SUBAGENT-origin edges (fork rows carry none)', async () => {
  const client = listClient([
    { sessionId: 's1', running: true },
    { sessionId: 'a1', running: true, origin: 'subagent', parentSessionId: 's1' },
    { sessionId: 'fork1', running: true, parentSessionId: 's1' },
    { sessionId: 's2', running: false },
    { sessionId: 's3' },
  ])
  const lineage = await fetchSessionRunningLineage(client as never)
  assert.deepEqual([...lineage.running].sort(), ['a1', 'fork1', 's1'],
    'a running fork is a real running session (its own guards must see it)')
  assert.deepEqual([...lineage.parents.entries()], [['a1', 's1']],
    'only origin === "subagent" is lineage: the fork edge is never followed')
})

test('stopSessionsForPurge asks EVERY closure member to cancel; only observed-running ones count as stopped (2026-09 maintenance-phase scope)', async () => {
  const cancelled: string[] = []
  let running = new Set(['s1', 's2', 'child-1'])
  const client = {} as never
  const result = await stopSessionsForPurge(client, ['s1', 's2', 's3'], {
    fetchRunning: async () => lineageOf(running, new Map()),
    cancel: async (_client, sessionId) => { cancelled.push(sessionId) },
    delay: async () => { running = new Set(['child-1']) },
    attempts: 3,
    intervalMs: 1,
  })
  // s3 is NOT running, yet it is asked to cancel: a maintenance phase
  // (compaction/schedule) reports `idle` while it still appends to the log, and
  // a cancel is the only client-side way to abort it before a content purge.
  assert.deepEqual(cancelled, ['s1', 's2', 's3'])
  assert.deepEqual(result.cancelled, ['s1', 's2'], 'the user-visible count stays honest')
  assert.deepEqual(result.stillRunning, [])
  assert.deepEqual(result.failures, [])
  assert.equal(result.unavailable, false)
  assert.deepEqual(result.refusedRoots, [])
})

test('stopSessionsForPurge: session/not-found is an already-settled success; other failures are reported', async () => {
  const client = {} as never
  const result = await stopSessionsForPurge(client, ['gone', 'broken'], {
    fetchRunning: async () => lineageOf(new Set(['gone', 'broken']), new Map()),
    cancel: async (_client, sessionId) => {
      if (sessionId === 'gone') {
        const { InstanceRpcError: RpcError } = await import('../../../dsh-chamber-client-core/src/instance-rpc-error.ts')
        throw new RpcError('session/not-found', `session "${sessionId}" not found (not attached)`)
      }
      throw new Error('boom')
    },
    delay: async () => {},
    attempts: 1,
  })
  assert.deepEqual(result.cancelled, [])
  assert.deepEqual(result.failures, [{ sessionId: 'broken', message: 'boom' }])
  assert.deepEqual(result.stillRunning, ['gone', 'broken'])
  assert.equal(isSessionNotAttached(new Error('boom')), false)
})

test('stopSessionsForPurge catches a failed session/list read (never throws) and reports unavailable (F4)', async () => {
  const client = {} as never
  const result = await stopSessionsForPurge(client, ['root'], {
    fetchRunning: async () => { throw new Error('session/list exploded: raw wire text') },
    cancel: async () => { assert.fail('nothing may be cancelled when the read failed') },
    attempts: 1,
  })
  assert.deepEqual(result.cancelled, [])
  assert.deepEqual(result.stillRunning, [])
  assert.deepEqual(result.failures, [])
  assert.equal(result.unavailable, true,
    'caught, never thrown — the caller proceeds with the purge and the host running guard is the safety net')
  assert.equal(result.lineage, null, 'no lineage facts were read')
  assert.deepEqual(result.refusedRoots, [])
})

// ---------------------------------------------------------------------------
// The pre-purge stop pass covers the CLOSURE of the
// selected roots. The host skips an archived tree whose ANY member runs, and
// a running subagent descendant has no row in the manager — roots-only
// cancels can never settle such a tree.
// The closure follows SUBAGENT-origin edges only (a
// running FORK of a selected root is never cancelled — the purge tree never
// contains it), and the currently-viewed session is excluded from the CLOSURE.
// ---------------------------------------------------------------------------

/** A hand-built lineage for the stop-pass seams: `listed`/`subagentIds` default
 *  to what the rows imply (edge keys are subagent rows; every referenced id is
 *  listed), so the E-#1 completeness rule sees a resolvable chain unless a test
 *  deliberately omits a row. */
function lineageOf(
  running: ReadonlySet<string>,
  parents: ReadonlyMap<string, string>,
  overrides: Partial<SessionRunningLineage> = {},
): SessionRunningLineage {
  const listed = new Set<string>([...running, ...parents.keys(), ...parents.values()])
  return { running, parents, listed, subagentIds: new Set(parents.keys()), ...overrides }
}

const LINEAGE_ROWS = [
  { sessionId: 'root', running: false, parentSessionId: null },
  { sessionId: 'child', running: true, origin: 'subagent', parentSessionId: 'root' },
  { sessionId: 'grand', running: true, origin: 'subagent', parentSessionId: 'child' },
  { sessionId: 'fork', running: true, parentSessionId: 'root' },
  { sessionId: 'fork-grand', running: true, origin: 'subagent', parentSessionId: 'fork' },
  { sessionId: 'unrelated', running: true, parentSessionId: null },
  { sessionId: 'self', running: false, parentSessionId: 'self' },
]

test('fetchSessionRunningLineage reads running ids AND the SUBAGENT parent edges of one session/list call', async () => {
  const lineage = await fetchSessionRunningLineage(listClient(LINEAGE_ROWS) as never)
  assert.deepEqual([...lineage.running].sort(), ['child', 'fork', 'fork-grand', 'grand', 'unrelated'])
  assert.deepEqual([...lineage.parents.entries()], [['child', 'root'], ['grand', 'child'], ['fork-grand', 'fork']],
    'subagent edges only; the fork row and the self-referencing row contribute no edge')
  assert.deepEqual([...lineage.subagentIds].sort(), ['child', 'fork-grand', 'grand'],
    'subagent ROW presence is tracked separately from edge usability (E-#1)')
  assert.deepEqual([...lineage.listed].sort(),
    ['child', 'fork', 'fork-grand', 'grand', 'root', 'self', 'unrelated'],
    'every listed row is recorded so a MISSING row is detectable')
  assert.equal(upwardChainComplete('grand', lineage), true, 'the full chain resolves')
  assert.equal(upwardChainComplete('fork-grand', lineage), true, 'the chain ends at the fork edge')
})

test('sessionPurgeClosure follows subagent-origin edges only (a fork subtree is NOT the root tree)', async () => {
  const lineage = await fetchSessionRunningLineage(listClient(LINEAGE_ROWS) as never)
  assert.deepEqual(sessionPurgeClosure(['root'], lineage), ['root', 'child', 'grand'],
    'the fork child (and everything under it) is outside the purge tree')
  assert.deepEqual(sessionPurgeClosure(['root'], null), ['root'], 'no lineage facts => roots only, never a guess')
})

test('stop pass protects overlapping roots and checks shared ancestor chains once', async () => {
  let reads = 0
  class CountingParents extends Map<string, string> {
    override get(key: string) { reads += 1; return super.get(key) }
  }
  const parents = new CountingParents()
  const chain = Array.from({ length: 500 }, (_, i) => 'ancestor-' + i)
  for (let i = 1; i < chain.length; ++i) parents.set(chain[i]!, chain[i - 1]!)
  parents.set('safe-child', 'safe')
  const requested = [...chain, 'safe', chain[0]!, 'safe', 'safe-child']
  const cancels: string[] = []
  const result = await stopSessionsForPurge(listClient([]) as never, requested, {
    fetchRunning: async () => lineageOf(new Set(), parents),
    exclude: [...chain].reverse(), requireCompleteExcludeChain: true,
    cancel: async (_client, id) => { cancels.push(id) },
  })
  assert.ok(reads <= chain.length, 'checking many protected leaves must not retrace their shared ancestors')
  assert.deepEqual(result.refusedRoots, chain)
  assert.deepEqual(cancels, ['safe', 'safe-child'])
})

test('an inconsistent protected parent edge cannot re-enter a strict cancellation pass', async () => {
  const snapshot = lineageOf(new Set(), new Map([['viewed', 'root']]), { subagentIds: new Set() })
  const cancels: string[] = []
  await stopSessionsForPurge(listClient([]) as never, ['root'], {
    fetchRunning: async () => snapshot, exclude: ['viewed'], requireCompleteExcludeChain: true,
    cancel: async (_client, id) => { cancels.push(id) },
  })
  assert.deepEqual(cancels, [])
})

test('a cycle fails closed for strict cancellation and is bounded for advisory protection', async () => {
  const parents = new Map([['a', 'b'], ['b', 'a'], ['leaf', 'a'], ['x', 'safe']])
  const snapshot = lineageOf(new Set(), parents)
  assert.deepEqual(sessionPurgeClosure(['b', 'safe', 'b'], snapshot), ['b', 'safe', 'a', 'x', 'leaf'])
  const cancels: string[] = []
  for (const strict of [true, false]) {
    const result = await stopSessionsForPurge(listClient([]) as never, ['b', 'safe', 'a'], {
      fetchRunning: async () => snapshot, exclude: ['leaf'], requireCompleteExcludeChain: strict,
      cancel: async (_client, id) => { cancels.push(id) },
    })
    assert.deepEqual(result.refusedRoots, strict ? [] : ['b', 'a'])
    assert.deepEqual(cancels, strict ? [] : ['safe', 'x'])
  }
})

test('stopSessionsForPurge cancels the running CLOSURE and waits for the whole closure to settle', async () => {
  const cancelled: string[] = []
  const parents = new Map([['child', 'root'], ['grand', 'child']])
  let running = new Set(['child', 'grand', 'unrelated'])
  const result = await stopSessionsForPurge(listClient(LINEAGE_ROWS) as never, ['root'], {
    fetchRunning: async () => lineageOf(running, parents),
    cancel: async (_client, sessionId) => { cancelled.push(sessionId) },
    delay: async () => { running = new Set(['unrelated']) },
    attempts: 3,
    intervalMs: 1,
  })
  assert.deepEqual(cancelled, ['root', 'child', 'grand'],
    'every closure member is asked (the root included); unrelated running ids are never touched')
  assert.deepEqual(result.cancelled, ['child', 'grand'])
  assert.deepEqual(result.stillRunning, [], 'the wait covers every closure member')
  assert.deepEqual(result.failures, [])
})

test('stopSessionsForPurge never cancels a running FORK of the selected root (F3)', async () => {
  const cancelled: string[] = []
  const lineage = await fetchSessionRunningLineage(listClient(LINEAGE_ROWS) as never)
  const result = await stopSessionsForPurge(listClient(LINEAGE_ROWS) as never, ['root'], {
    fetchRunning: async () => lineage,
    cancel: async (_client, sessionId) => { cancelled.push(sessionId) },
    delay: async () => {},
    attempts: 1,
  })
  assert.deepEqual(cancelled, ['root', 'child', 'grand'],
    'only the subagent closure is asked: the fork (and its own subagent child) live in another tree')
  assert.deepEqual(result.cancelled, ['child', 'grand'])
})

test('stopSessionsForPurge refuses roots whose CLOSURE contains the excluded viewed session (F2)', async () => {
  const cancelled: string[] = []
  const parents = new Map([['child', 'root'], ['grand', 'child']])
  const running = new Set(['child', 'grand', 'sibling'])
  const lineage = lineageOf(running, parents)
  const result = await stopSessionsForPurge(listClient(LINEAGE_ROWS) as never, ['root', 'sibling'], {
    fetchRunning: async () => lineage,
    cancel: async (_client, sessionId) => { cancelled.push(sessionId) },
    delay: async () => { running.clear() },
    attempts: 2,
    intervalMs: 1,
    exclude: ['grand'],
  })
  assert.deepEqual(result.refusedRoots, ['root'],
    'the viewed session sits in root\'s closure => root is refused whole')
  assert.deepEqual(cancelled, ['sibling'],
    'the refused root is never cancelled and the viewed id itself is excluded from the pass')
  assert.deepEqual(result.stillRunning, [], 'the refused root is not part of the wait set')
})

test('stopSessionsForPurge reports a lingering closure descendant in stillRunning (fail-closed)', async () => {
  const parents = new Map([['child', 'root'], ['grand', 'child']])
  let running = new Set(['child', 'grand'])
  const result = await stopSessionsForPurge(listClient(LINEAGE_ROWS) as never, ['root'], {
    fetchRunning: async () => lineageOf(running, parents),
    cancel: async () => {},
    delay: async () => { running = new Set(['grand']) },
    attempts: 2,
    intervalMs: 1,
  })
  assert.deepEqual(result.cancelled, ['child', 'grand'])
  assert.deepEqual(result.stillRunning, ['grand'],
    'a descendant that did not settle is reported so the caller stays fail-closed')
})

test('stopSessionsForPurge without lineage facts stays roots-only (a parent is never guessed)', async () => {
  const cancelled: string[] = []
  let running = new Set(['root', 'child'])
  const result = await stopSessionsForPurge({} as never, ['root'], {
    fetchRunning: async () => lineageOf(running, new Map()),
    cancel: async (_client, sessionId) => { cancelled.push(sessionId) },
    delay: async () => { running = new Set(['child']) },
    attempts: 2,
    intervalMs: 1,
  })
  assert.deepEqual(cancelled, ['root'], 'no edges => only the requested roots are cancelled')
  assert.deepEqual(result.stillRunning, [])
})

test('stopSessionsForPurge surfaces a LISTED member\'s failed cancel (a maintenance phase reports idle, so its failure must not be swallowed)', async () => {
  // `idle-listed` is not in the running set, but it HAS a list row — i.e. it can
  // be mid-maintenance (vendor agent loop reports `idle` during compaction) and
  // still appending to the log. Its cancel failure is the dangerous case.
  const parents = new Map<string, string>()
  const lineage: SessionRunningLineage = {
    running: new Set(['root']),
    parents,
    listed: new Set(['root', 'idle-listed']),
    subagentIds: new Set(),
  }
  const result = await stopSessionsForPurge({} as never, ['root', 'idle-listed', 'cold-gone'], {
    fetchRunning: async () => lineage,
    cancel: async (_client, sessionId) => {
      if (sessionId === 'root') return
      throw new Error(`refused: ${sessionId}`)
    },
    delay: async () => {},
    attempts: 1,
    intervalMs: 1,
  })
  assert.deepEqual(result.cancelled, ['root'])
  assert.deepEqual(result.failures.map(failure => failure.sessionId), ['idle-listed'],
    'a listed member\'s failure is surfaced; the unlisted (cold) member\'s is a documented no-op')
})

test('stopSessionsForPurge keeps INPUT order under the bounded cancel fan-out', async () => {
  const ids = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']
  const lineage: SessionRunningLineage = {
    running: new Set(ids),
    parents: new Map(),
    listed: new Set(ids),
    subagentIds: new Set(),
  }
  const result = await stopSessionsForPurge({} as never, ids, {
    fetchRunning: async () => lineage,
    // Reverse completion order: the last id resolves first. Accounting must
    // still follow the requested order (the note/counts stay deterministic).
    cancel: async (_client, sessionId) => {
      const reverseDelay = (ids.length - ids.indexOf(sessionId)) * 2
      await new Promise<void>(resolve => { setTimeout(resolve, reverseDelay) })
    },
    delay: async () => {},
    attempts: 1,
    intervalMs: 1,
  })
  assert.deepEqual(result.cancelled, ids, 'input order, not completion order')
})

test('stopSessionsForPurge: requireCompleteExcludeChain cancels NOTHING when the viewed session\'s upward chain is unresolvable (2026-09)', async () => {
  const cancelled: string[] = []
  // `grand` is a subagent whose parent ROW IS MISSING from this read (the
  // vendor session list skips cwd-less cold records): the client cannot prove
  // which selected roots contain it, so no tree may be cancelled (the host
  // protects it anyway; cancelling would abort a live turn of a tree that will
  // not be deleted).
  const lineage: SessionRunningLineage = {
    running: new Set(['root', 'child']),
    parents: new Map([['grand', 'child']]),
    listed: new Set(['root', 'grand']),
    subagentIds: new Set(['grand', 'child']),
  }
  const result = await stopSessionsForPurge(listClient(LINEAGE_ROWS) as never, ['root'], {
    fetchRunning: async () => lineage,
    cancel: async (_client, sessionId) => { cancelled.push(sessionId) },
    delay: async () => {},
    attempts: 1,
    exclude: ['grand'],
    requireCompleteExcludeChain: true,
  })
  assert.deepEqual(cancelled, [], 'an unresolvable viewed-session chain cancels nothing')
  assert.deepEqual(result.cancelled, [])
  assert.deepEqual(result.refusedRoots, [])
  assert.equal(result.unavailable, false, 'the read itself succeeded — this is a scope decision, not a failure')
})

test('stopSessionsForPurge: a COMPLETE viewed-session chain keeps the cancel pass running (2026-09)', async () => {
  const cancelled: string[] = []
  // Real rows: grand → child → root, so the chain resolves and root's closure
  // is known not to contain `sibling`.
  const lineage = await fetchSessionRunningLineage(listClient(LINEAGE_ROWS) as never)
  const result = await stopSessionsForPurge(listClient(LINEAGE_ROWS) as never, ['sibling'], {
    fetchRunning: async () => lineage,
    cancel: async (_client, sessionId) => { cancelled.push(sessionId) },
    delay: async () => {},
    attempts: 1,
    exclude: ['grand'],
    requireCompleteExcludeChain: true,
  })
  assert.deepEqual(cancelled, ['sibling'], 'the unrelated root is still stopped')
  assert.deepEqual(result.refusedRoots, [])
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

test('purge: every runtime fetch wording (wrapped by 实例不可达) keeps the may-still-run copy', async () => {
  // The browser/undici failure text is wrapped before classification, so the raw
  // TypeError arm is unreachable here: the wrapped path must carry the vocabulary.
  for (const wording of ['Failed to fetch', 'Load failed', 'terminated', 'fetch failed']) {
    const client = {
      archiveCleanup: {
        purge: async () => { throw new Error(`实例不可达：${wording}`) },
      },
    }
    await assert.rejects(() => purgeArchivedSessions(client as never, ['s1']),
      /可能仍在进行.*重复执行是安全的/, wording)
  }
  // A deterministic refusal is still NOT remapped by the wrapped-message arm.
  const refused = {
    archiveCleanup: { purge: async () => { throw new Error('实例不可达：HTTP 400 bad request') } },
  }
  await assert.rejects(() => purgeArchivedSessions(refused as never, ['s1']), (error: unknown) => {
    return error instanceof Error && !/可能仍在进行/.test(error.message)
  })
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
