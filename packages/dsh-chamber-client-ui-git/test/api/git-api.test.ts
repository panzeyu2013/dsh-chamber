import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  decodeBranchesValue, decodeCreateValue, decodeEnterValue, decodeRemoveValue, GitWorktreeRpcError, gitWorktreeApi,
  isAgentNotReady, isAmbiguousGitRpcFailure, isDeterministicGitRejection, isGitHostNotLoaded, isOldHostFallback,
} from '../../src/shared/git-api.ts'
import type { PreviewCreateResult } from '../../src/shared/types.ts'
import { bindInstanceClient, getInstanceClient, releaseInstanceClient } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { NOT_DISPATCHED_CODE } from '../../src/shared/not-dispatched.ts'
import { removeFailureCopyKey } from '../../src/shared/remove-notes.ts'
import { en, zh } from '../../src/locales.ts'
import { HEAD, PREVIEW_BASE, REPO_ID, WORKTREE_ID } from '../support/fixtures.ts'

const PREVIEW: PreviewCreateResult = { ...PREVIEW_BASE, previewToken: 'preview-fixed' }

/**
 * One carrier envelope: the git client posts through the shared sidebar
 * carrier, whose `server-response` requires the rpcId to ECHO the request body —
 * a mismatch rejects before any git decode.
 */
function carrierEnvelope(requestBody: string, result: unknown): Response {
  const body = JSON.parse(requestBody) as { rpcId?: string }
  return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** Run against a stubbed global fetch, always restoring the real one. */
async function withFetch(impl: typeof fetch, run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    await run()
  } finally {
    globalThis.fetch = original
  }
}

test('the not-dispatched code is one literal: minting, rejection class and copy resolve together', () => {
  assert.equal(NOT_DISPATCHED_CODE, 'not-dispatched')
  assert.equal(isDeterministicGitRejection(new GitWorktreeRpcError(NOT_DISPATCHED_CODE, 'page busy')), true,
    'a page-local refusal is a deterministic rejection: replay could not have changed the page state')
  assert.equal(removeFailureCopyKey(NOT_DISPATCHED_CODE), 'notDispatched',
    'the minting literal must be a member of the code→copy table')
  assert.equal(typeof zh.notDispatched, 'string')
  assert.equal(typeof en.notDispatched, 'string')
})

test('snapshot sends exact no-argument Typert args while mutations use the one named input', async () => {
  const bodies: any[] = []
  await withFetch((async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    bodies.push(body)
    return carrierEnvelope(String(init?.body), {
      ok: true,
      // The transport result carries the host domain's own envelope.
      value: {
        ok: true,
        value: body.method === 'gitWorktree/snapshot' ? { repos: [], errors: [] } : PREVIEW,
      },
    })
  }) as typeof fetch, async () => {
    await gitWorktreeApi.snapshot('local')
    await gitWorktreeApi.previewCreate('local', {
      sourceWorkspaceId: 'ws-1', basename: 'feature', branch: { kind: 'new', name: 'feature' },
    })
  })
  assert.deepEqual(bodies[0].payload, { args: {} })
  assert.deepEqual(bodies[1].payload, {
    args: { input: { sourceWorkspaceId: 'ws-1', basename: 'feature', branch: { kind: 'new', name: 'feature' } } },
  })
  // The shared carrier owns the envelope, the endpoint spelling and the base path.
  assert.equal(bodies[0].type, 'client-request')
  assert.equal(bodies[0].method, 'gitWorktree/snapshot')
  assert.equal(typeof bodies[0].rpcId, 'string')
})

test('all methods unwrap the explicit domain result and preserve stable domain error fields', async () => {
  await withFetch((async (_url: string | URL | Request, init?: RequestInit) => carrierEnvelope(String(init?.body), {
    ok: true,
    value: { ok: false, error: { code: 'preview-stale', message: 'preview moved', retryable: false, details: { field: 'head' } } },
  })) as typeof fetch, async () => {
    await assert.rejects(
      gitWorktreeApi.create('local', { previewToken: 'p', operationId: 'op' }, PREVIEW),
      (error: unknown) => {
        assert.ok(error instanceof GitWorktreeRpcError)
        assert.equal(error.code, 'preview-stale')
        assert.equal(error.retryable, false)
        assert.deepEqual(error.details, { field: 'head' })
        return true
      },
    )
  })
})

test('missing domain envelope fails ambiguous instead of masquerading as a successful value', async () => {
  await withFetch((async (_url: string | URL | Request, init?: RequestInit) => carrierEnvelope(
    String(init?.body),
    { ok: true, value: { repos: [], errors: [] } },
  )) as typeof fetch, async () => {
    await assert.rejects(
      gitWorktreeApi.snapshot('local'),
      (error: unknown) => error instanceof GitWorktreeRpcError && error.code === 'invalid-domain-result',
    )
  })
})

test('a 404 from the gitWorktree namespace maps to a definitive host-not-loaded error', async () => {
  await withFetch((async () => new Response('not found', { status: 404 })) as typeof fetch, async () => {
    await assert.rejects(
      gitWorktreeApi.snapshot('local'),
      (error: unknown) => {
        assert.ok(error instanceof GitWorktreeRpcError)
        assert.equal(error.code, 'git-host-not-loaded')
        // A missing host package is NOT ambiguous: retrying the same mutation
        // cannot help until the instance loads the Remote, so recovery entries
        // must not be minted from it.
        assert.equal(isAmbiguousGitRpcFailure(error), false)
        return true
      },
    )
  })
})

test('a carrier transport failure is ambiguous (the mutation may have committed)', async () => {
  await withFetch((async () => { throw new TypeError('fetch failed') }) as typeof fetch, async () => {
    await assert.rejects(gitWorktreeApi.snapshot('local'), (error: unknown) => {
      assert.ok(error instanceof GitWorktreeRpcError)
      assert.equal(error.code, 'http-error')
      assert.match(error.message, /fetch failed/)
      assert.equal(isAmbiguousGitRpcFailure(error), true)
      return true
    })
  })
})

test('the carrier rejects a drifted envelope before the git domain decode', async () => {
  await withFetch((async () => new Response(JSON.stringify({
    type: 'server-response',
    rpcId: 'not-the-request-rpcId',
    result: { ok: true, value: { ok: true, value: { repos: [], errors: [] } } },
  }), { status: 200 })) as typeof fetch, async () => {
    await assert.rejects(gitWorktreeApi.snapshot('local'), (error: unknown) => {
      assert.ok(error instanceof GitWorktreeRpcError)
      assert.equal(error.code, 'http-error')
      assert.match(error.message, /rpcId mismatch/)
      assert.equal(isAmbiguousGitRpcFailure(error), true)
      return true
    })
  })
})

test('a carrier RPC-layer refusal keeps the rpc-failed vocabulary and its details', async () => {
  await withFetch((async (_url: string | URL | Request, init?: RequestInit) => carrierEnvelope(
    String(init?.body),
    { ok: false, error: { code: 'internal', message: 'remote threw', details: { phase: 'open' } } },
  )) as typeof fetch, async () => {
    await assert.rejects(gitWorktreeApi.snapshot('local'), (error: unknown) => {
      assert.ok(error instanceof GitWorktreeRpcError)
      assert.equal(error.code, 'rpc-failed')
      // GitWorktreeRpcError.message carries the code prefix.
      assert.equal(error.message, 'rpc-failed: remote threw')
      assert.deepEqual(error.details, { phase: 'open' })
      assert.equal(isAmbiguousGitRpcFailure(error), true)
      return true
    })
  })
})

test('the not-ready 503 class stays an ambiguous transport failure', async () => {
  await withFetch((async () => new Response(JSON.stringify({
    code: 'instance_unavailable',
    error: 'the instance is not ready',
  }), { status: 503 })) as typeof fetch, async () => {
    await assert.rejects(gitWorktreeApi.snapshot('local'), (error: unknown) => {
      assert.ok(error instanceof GitWorktreeRpcError)
      assert.equal(error.code, 'http-error')
      assert.match(error.message, /not ready/)
      assert.equal(isAmbiguousGitRpcFailure(error), true)
      return true
    })
  })
})

test('worktree-submodules is a deterministic pre-mutation rejection; git refusals stay ambiguous unless the host proves otherwise', () => {
  // The typed submodule refusal can NEVER have committed a mutation: like
  // worktree-dirty it must surface as a plain dismissible error.
  assert.equal(
    isDeterministicGitRejection(new GitWorktreeRpcError('worktree-submodules', 'refused')),
    true,
  )
  // A reclassified pre-mutation refusal keeps the git-command-failed code;
  // only the host's EXPLICIT retryable: false marks the proof ("target still
  // exists, nothing removed"). Without that proof the code must stay
  // ambiguous-capable — a post-mutation failure of the same command has to
  // remain recoverable through the same-operation replay.
  const unproven = new GitWorktreeRpcError('git-command-failed', 'failed')
  assert.equal(isDeterministicGitRejection(unproven), false)
  assert.equal(isAmbiguousGitRpcFailure(unproven), false)
  assert.equal(
    isAmbiguousGitRpcFailure(new GitWorktreeRpcError('git-command-failed', 'failed', undefined, true)),
    true,
  )
})

test('enter is an opted-in mutation and its result correlates sessionId + path', async () => {
  // Budget/timeout/unknown-outcome semantics ride the mutation opt-in (design 08 §5).
  const source = readFileSync(new URL('../../src/shared/git-api.ts', import.meta.url), 'utf8')
  assert.match(source, /new Set\(\['create', 'remove', 'enter'\]\)/u,
    'enter must be a mutation: a lost answer may have moved the session\'s working directory')
  const input = { sessionId: 's-1', path: '/repo/.agents/worktrees/feature' }
  assert.deepEqual(decodeEnterValue({ sessionId: input.sessionId, path: input.path }, input), input)
  for (const drifted of [
    { sessionId: 'another-session', path: input.path },
    { sessionId: input.sessionId, path: '/repo/elsewhere' },
  ]) {
    assert.throws(
      () => decodeEnterValue(drifted, input),
      (error: unknown) => error instanceof GitWorktreeRpcError && error.code === 'invalid-domain-value',
    )
  }
})

test('PR1 create/enter refusals are deterministic; agent-not-ready stays retryable and ambiguous', () => {
  // Enter's pre-mutation refusals (design 08 §5.4) and the create source guard
  // (§5.5) can never have committed anything: they surface as dismissible errors,
  // never as a replayable recovery.
  for (const code of ['not-a-repo', 'worktree-not-listed', 'outside-writable-root', 'source-not-main-checkout', 'ignore-unavailable']) {
    const error = new GitWorktreeRpcError(code, 'refused')
    assert.equal(isDeterministicGitRejection(error), true, code + ' must be deterministic')
    assert.equal(isAmbiguousGitRpcFailure(error), false, code + ' must not mint an unknown-outcome recovery')
  }
  // agent-not-ready is the ONE explicitly-retryable enter refusal: the session
  // exists, the agent is still loading; a retry may succeed, so it must stay out
  // of the deterministic set.
  const notReady = new GitWorktreeRpcError('agent-not-ready', 'starting', undefined, true)
  assert.equal(isAgentNotReady(notReady), true)
  assert.equal(isAgentNotReady(new GitWorktreeRpcError('not-a-repo', 'refused')), false)
  assert.equal(isDeterministicGitRejection(notReady), false)
  assert.equal(isAmbiguousGitRpcFailure(notReady), true)
})

test('create decoder requires full preview correlation and treats malformed success as ambiguous', () => {
  const input = { previewToken: PREVIEW.previewToken, operationId: 'op-create' }
  const raw = {
    operationId: input.operationId, created: true, replayed: false,
    repoId: REPO_ID, worktreeId: WORKTREE_ID, commonDir: PREVIEW.commonDir,
    path: '/wrong-target', branch: PREVIEW.branch, head: PREVIEW.baseHead,
    branchCreated: true,
  }
  assert.throws(
    () => decodeCreateValue(raw, input, PREVIEW),
    (error: unknown) => {
      assert.ok(error instanceof GitWorktreeRpcError)
      assert.equal(error.code, 'invalid-domain-value')
      assert.equal(isAmbiguousGitRpcFailure(error), true)
      return true
    },
  )
})

test('remove decoder requires exact opaque expectation and a concrete membership array', () => {
  const input = {
    operationId: 'op-remove', workspaceId: 'ws-2',
    expected: { repoId: REPO_ID, worktreeId: WORKTREE_ID, branch: null, head: HEAD },
  }
  const base = {
    operationId: input.operationId, removed: true, replayed: false,
    workspaceId: input.workspaceId, repoId: REPO_ID, worktreeId: WORKTREE_ID,
    commonDir: '/repo/.git', path: '/feature', branch: null, head: HEAD,
    next: 'delete-workspace', branchPreserved: true,
  }
  assert.throws(
    () => decodeRemoveValue(base, input, '/feature'),
    (error: unknown) => error instanceof GitWorktreeRpcError && error.code === 'invalid-domain-value',
  )
  assert.throws(
    () => decodeRemoveValue({ ...base, path: '/different', sessionIds: [] }, input, '/feature'),
    (error: unknown) => error instanceof GitWorktreeRpcError && error.code === 'invalid-domain-value',
  )
})

test('the git transport is the shared carrier: no self-made fetch envelope remains', () => {
  const source = readFileSync(new URL('../../src/shared/git-api.ts', import.meta.url), 'utf8')
  // Comment-stripped: the lock must be satisfied by CODE, never by prose.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.doesNotMatch(code, /fetch\(/, 'git-api must not call fetch directly')
  assert.doesNotMatch(code, /client-request/, 'the client-request envelope belongs to the carrier')
  assert.doesNotMatch(code, /AbortSignal\.timeout/, 'the timeout budget belongs to the carrier')
  assert.doesNotMatch(code, /rpcId/, 'rpcId correlation belongs to the carrier')
  assert.match(code, /client\.callUnary\(/, 'the shared carrier is the only transport')
  assert.match(code, /timeoutMs: RPC_TIMEOUT_MS/, 'the 60s budget must be handed to the carrier')
  assert.match(code, /notFoundAsDomainMissing: true/, 'the 404 domain discrimination must be requested')
})

test('branch candidates ride the one named capability anchor and decode with correlation', async () => {
  const bodies: any[] = []
  await withFetch((async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    bodies.push(body)
    return carrierEnvelope(String(init?.body), {
      ok: true,
      value: {
        ok: true,
        value: {
          sourceWorkspaceId: 'ws-1', repoId: REPO_ID,
          branches: ['main', 'feature'], checkedOutBranches: ['main'], truncated: false,
        },
      },
    })
  }) as typeof fetch, async () => {
    const result = await gitWorktreeApi.listBranches('local', { sourceWorkspaceId: 'ws-1', expectedRepoId: REPO_ID })
    assert.deepEqual(result.branches, ['main', 'feature'])
    assert.deepEqual(result.checkedOutBranches, ['main'])
    assert.equal(result.truncated, false)
  })
  assert.equal(bodies[0].method, 'gitWorktree/branches')
  assert.deepEqual(bodies[0].payload, { args: { input: { sourceWorkspaceId: 'ws-1' } } })
})

test('branch-candidate decoding fails closed on a wrong echo, repository or shape', () => {
  const raw = {
    sourceWorkspaceId: 'ws-1', repoId: REPO_ID,
    branches: ['main'], checkedOutBranches: [], truncated: false,
  }
  assert.deepEqual(decodeBranchesValue(raw, { sourceWorkspaceId: 'ws-1' }).branches, ['main'])
  const invalid = (error: unknown): boolean => error instanceof GitWorktreeRpcError
    && error.code === 'invalid-domain-value'
  assert.throws(() => decodeBranchesValue({ ...raw, sourceWorkspaceId: 'ws-2' }, { sourceWorkspaceId: 'ws-1' }), invalid)
  assert.throws(() => decodeBranchesValue(raw, { sourceWorkspaceId: 'ws-1' }, 'repo_' + 'b'.repeat(64)), invalid)
  assert.throws(() => decodeBranchesValue({ ...raw, truncated: 'no' }, { sourceWorkspaceId: 'ws-1' }), invalid)
  assert.throws(() => decodeBranchesValue({ ...raw, branches: ['main', 'main'] }, { sourceWorkspaceId: 'ws-1' }), invalid)
})

test('git-host-not-loaded is the old-host signal the dialog degrades on', () => {
  assert.equal(isGitHostNotLoaded(new GitWorktreeRpcError('git-host-not-loaded', 'not served')), true)
  assert.equal(isGitHostNotLoaded(new GitWorktreeRpcError('rpc-failed', 'x')), false)
  assert.equal(isGitHostNotLoaded(new Error('plain')), false)
})

test('the old-host inference requires a mounted domain (four quadrants)', () => {
  const missing = new GitWorktreeRpcError('git-host-not-loaded', 'not served')
  assert.equal(isOldHostFallback(missing, true), true, 'method-missing on a snapshot-proven domain = old host')
  assert.equal(isOldHostFallback(missing, false), false, 'a 404 without a snapshot stays a real domain-missing failure')
  assert.equal(isOldHostFallback(new GitWorktreeRpcError('git-command-failed', 'x'), true), false)
  assert.equal(isOldHostFallback(new Error('plain'), true), false)
})

test('an old host answers the on-demand read with the 404 the dialog degrades on', async () => {
  // Upstream rpc-host answers an unknown method on a mounted domain with a PLAIN 404; the
  // carrier's domain-missing class is exactly what the dialog's old-host inference consumes.
  await withFetch((async () => new Response('not found', { status: 404 })) as typeof fetch, async () => {
    await assert.rejects(
      gitWorktreeApi.listBranches('local', { sourceWorkspaceId: 'ws-1' }),
      (error: unknown) => isGitHostNotLoaded(error),
    )
  })
})

test('branch-candidate decoding rejects control characters in a ref name', () => {
  const raw = {
    sourceWorkspaceId: 'ws-1', repoId: REPO_ID,
    branches: ['bad\nname'], checkedOutBranches: [], truncated: false,
  }
  assert.throws(
    () => decodeBranchesValue(raw, { sourceWorkspaceId: 'ws-1' }),
    (error: unknown) => error instanceof GitWorktreeRpcError && error.code === 'invalid-domain-value',
  )
})

test('a captured checkout client cannot enter a replacement source after an asynchronous preflight', async () => {
  const id = 'dsh-checkout-proof'
  bindInstanceClient(id, 'a'.repeat(64))
  const selected = getInstanceClient(id)
  let calls = 0
  try {
    await withFetch(async (_url, init) => {
      calls++
      return carrierEnvelope(String(init?.body), { ok: true, value: { ok: true, value: { repos: [], errors: [] } } })
    }, async () => {
      await gitWorktreeApi.snapshot(selected)
      bindInstanceClient(id, 'b'.repeat(64))
      await assert.rejects(gitWorktreeApi.enter(selected, { sessionId: 'published', path: '/repo/worktree' }))
      assert.equal(calls, 1)
    })
  } finally {
    releaseInstanceClient(id)
  }
})
