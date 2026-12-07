/**
 * Source lock for the chamber carrier-retry patch (design 14 §D4).
 * An upstream re-sync replaces `src/client/remote-stream.ts` wholesale, so review
 * alone cannot hold the patch: this lock fails loudly when the replayed file drops
 * the live-generation retry branch (dropping it means a second rapid carrier
 * failure => gateway/internal => a failEventStream() latch with no retry).
 * `REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS` and reports its expiry through the
 * carrier seam. Upstream's timer-less wait parked every new logical stream on a
 * parked lane — the `openState='loading'` forever shape with no error edge and
 * no reopen attempt. The locks below pin the bound AND the upstream pieces the
 * patch must keep (snapshot probe, generation subscription, abort wording).
 *
 * alpha.4 adds the lost-generation gate: the mux records the ConnectionGeneration
 * published at physical teardown, the retry lane waits while the snapshot is still
 * that lost object, and a socket loss spends no retry attempt.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = (relative: string): string => readFileSync(new URL('../../' + relative, import.meta.url), 'utf8')
const carrier = source('src/client/remote-stream.ts')
const policy = source('src/client/remote-retry-policy.ts')
const mux = source('src/client/stream-client.ts')
const index = source('src/client/index.ts')

/**
 * The live-generation branch body: from the snapshot guard to the no-generation
 * wait. Asserted structurally (no `throw` at all) rather than by matching
 * upstream's exact wording — a re-sync may reformat, but it must not reintroduce
 * a terminal escape for a carrier that keeps failing while the lane is up.
 */
function liveGenerationBranch(sourceText: string): string {
  const start = sourceText.indexOf('if (current !== undefined && current !== stale) {')
  // The no-generation wait begins at its Promise (it is the operation the
  // shared bound races, so the exact generic does not name the upstream outcome).
  const end = sourceText.indexOf('new Promise', start)
  assert.ok(start >= 0 && end > start, 'the live-generation branch must be locatable in the carrier')
  return sourceText.slice(start, end)
}

test('the live-generation branch never throws — a keep-failing carrier cannot escape terminally', () => {
  const branch = liveGenerationBranch(carrier)
  assert.doesNotMatch(branch, /\bthrow\b/u, 'no terminal escape may stay in the live-generation branch')
  // A socket loss reopens immediately on an already-live replacement generation,
  // spending no retry and waiting only the mux's per-stream fan-out spread.
  assert.match(branch, /if \(socketLoss\) \{/u, 'the socket-loss branch is explicit')
  assert.match(branch, /await delayRemoteStreamRetry\(firstReopenJitterMs, signal\)/u)
  assert.match(branch, /return 'generation'/u)
  assert.match(branch, /remoteStreamRetryDelayMs\(attempt\)/u, 'the branch paces through the pure policy')
  assert.match(branch, /await delayRemoteStreamRetry\(delayMs, signal\)/u, 'the branch waits the bounded backoff')
  assert.match(branch, /\breturn\b/u, 'the branch returns to the reopen loop')
  assert.doesNotMatch(carrier, /error: RemoteStreamCarrierError,\s*\n\s*attempt: number/u, 'the retry waiter no longer takes the carrier error')
})

test('the reopen loop keeps the revision/abort guards around the retry', () => {
  // attempt 1 also carries the mux's per-stream reopen spread (0 on failures the
  // mux did not fan out), so a failure fan-out does not reopen every stream in one tick.
  assert.match(
    carrier,
    /await waitForRemoteStreamRetry\(\s*this\.connection,\s*error,\s*attempt,\s*retrySignal,\s*socketLoss \|\| attempt === 1 \? reopenJitterOf\(error\) : 0,\s*\)/u,
  )
  assert.match(
    carrier,
    /import \{[\s\S]*?remoteStreamRetryDelayMs[\s\S]*?\} from '\.\/remote-retry-policy\.ts'/u,
    'the pacing math must stay imported from the pure policy module',
  )
  assert.match(
    carrier,
    /if \(revision !== this\.revision\) continue\s*\n\s*const socketLoss = error instanceof RemoteStreamSocketLostError/u,
    'a superseded generation must not start an episode',
  )
  assert.match(
    carrier,
    /if \(!socketLoss\) attempt\+\+/u,
    'a socket loss spends no retry: every stream on the socket fails with it',
  )
  // The failed generation's items stop being valid BEFORE the retry wait; the retry lane
  // waits on its own new controller so restart()/dispose() still interrupt it.
  assert.match(
    carrier,
    /generationAbort\.abort\(new Error\(`\$\{this\.options\.name\} generation ended`\)\)\s*\n\s*const retryAbort = new AbortController\(\)/u,
    'the failed generation is aborted before the wait, not in finally',
  )
  assert.match(carrier, /const retrySignal = AbortSignal\.any\(\[this\.lifetime\.signal, retryAbort\.signal\]\)/u)
  assert.match(
    carrier,
    /const retryOutcome = await waitForRemoteStreamRetry\(/u,
    'the wait outcome is captured so an expired bound can be published',
  )
  assert.match(
    carrier,
    /if \(retryOutcome === 'expired'\) \{[\s\S]*?this\.options\.carrierFailed\?\.\(/u,
    'an expired bound is a retryable carrier condition: it must ride the carrier seam, not stay invisible',
  )
})

test('the abortable wait lives in the import-free policy module with the shared wording', () => {
  assert.match(
    carrier,
    /import \{[\s\S]*?delayRemoteStreamRetry,[\s\S]*?remoteStreamRetryDelayMs,[\s\S]*?REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS,[\s\S]*?\} from '\.\/remote-retry-policy\.ts'/u,
    'the abortable backoff and the no-generation bound are both imported from the policy module',
  )
  assert.match(policy, /export function delayRemoteStreamRetry\(delayMs: number, signal: AbortSignal\): Promise<void>/u)
  assert.match(policy, /clearTimeout\(timer\)/u)
  assert.match(policy, /new Error\('Remote stream retry aborted', \{ cause: signal\.reason \}\)/u)
  // One wording per module: the carrier keeps upstream's no-generation wait, the
  // policy owns the live-generation one — the abort text users read is identical.
  assert.equal([...carrier.matchAll(/'Remote stream retry aborted'/gu)].length, 1, 'carrier keeps exactly the upstream wording')
  assert.equal([...policy.matchAll(/'Remote stream retry aborted'/gu)].length, 1, 'policy owns exactly one wording')
})

test('the no-generation wait keeps the upstream probe AND is bounded, filtering by stale identity', () => {
  //  the wait's SHAPE lives in the shared primitive, so the locks below pin the
  // pieces that carry the behaviour:
  //   - the push subscription and the snapshot probe are the condition;
  //   - the bound is the exported policy constant, passed to withDeadline;
  //   - expiry resolves 'expired' (never rejects).
  // "Exactly one timer, always cleared" is not this lock's job: the primitive
  // owns it, and test/async-op/async-op.test.ts pins it there. What must NOT happen
  // is the bound silently disappearing - hence the withDeadline assertion.
  assert.match(carrier, /dispose = connection\.generation\.subscribe\(inspect\)/u)
  assert.match(
    carrier,
    /const generation = connection\.generation\.getSnapshot\(\)\s*\n\s*if \(generation !== undefined && generation !== stale\) resolve\(\)/u,
    'the wait only releases on a generation that is NOT the lost one',
  )
  assert.match(
    carrier,
    /await withDeadline\(generationArrived, \{/u,
    'the bound must be the shared primitive (it arms one timer and always clears it)',
  )
  assert.match(
    carrier,
    /ms: REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS/u,
    'the wait must be bounded by the exported policy constant',
  )
  assert.match(carrier, /onExpire: \(\) => 'expired' as const/u, 'expiry resolves (reopen), it never rejects terminally')
  assert.match(
    policy,
    /export const REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS = 30_000/u,
    'the bound lives in the import-free policy module',
  )
})

test('non-carrier escapes are still marked terminal for consumers', () => {
  assert.match(carrier, /remoteErrorOf\(error\) \?\? new RemoteError\(\s*'gateway\/internal'/u)
  // alpha.1 classifies a retryable carrier loss by its `gateway/carrier-lost` code
  // (a domain `ended()` may return a plain Error with it), never by class identity.
  assert.match(carrier, /const carrierFailed = isRemoteStreamCarrierFailure\(error\)/u)
  assert.match(carrier, /else if \(error instanceof RemoteStreamOpeningTimeoutError\) \{\s*this\.options\.openingTimedOut\?\.\(error\)\s*\} else \{\s*throw terminalStreamFailure\(error\)/u)
  assert.match(
    carrier,
    /import \{[\s\S]*?isRemoteStreamCarrierFailure[\s\S]*?\} from '\.\/stream-client\.ts'/u,
    'the code judgement is imported from the stream client that produces the code',
  )
})

test('G43 order: the auth close is judged BEFORE the retryable carrier code', () => {
  // RemoteStreamAuthError extends the carrier class and therefore carries the
  // `gateway/carrier-lost` code; if the code test ran first, a stale credential would
  // enter the retry ladder forever. The terminal gateway/auth branch must stay first.
  const auth = carrier.indexOf('if (error instanceof RemoteStreamAuthError) {')
  const carrierCode = carrier.indexOf('const carrierFailed = isRemoteStreamCarrierFailure(error)')
  assert.ok(auth >= 0, 'the terminal auth branch must exist')
  assert.ok(carrierCode > auth, 'the carrier-code branch must run after the auth close branch')
  assert.match(carrier, /throw new RemoteError\('gateway\/auth', error\.message, \{ closeCode: error\.closeCode \}/u)
})

test('the pacing policy stays import-free so it is unit-testable without the vendor graph', () => {
  assert.doesNotMatch(policy, /^import /mu, 'the policy module must not import anything')
  assert.doesNotMatch(policy, /@deepseek-ai\//u, 'the policy module must not reach a vendor specifier')
  // the delay carries a half-jitter with an injectable RNG (default
  // Math.random), so tests can pin the distribution; the carrier keeps calling it with
  // the attempt alone.
  assert.match(policy, /export function remoteStreamRetryDelayMs\(attempt: number, random: \(\) => number = Math\.random\): number/u)
})

test('the mux records the lost generation and keeps the class through the per-stream spread', () => {
  // The lost identity is the ConnectionGeneration object published at physical teardown,
  // held by identity (not the id number), exactly like upstream's RemoteStreamSocketLostError.
  assert.match(
    mux,
    /export class RemoteStreamSocketLostError extends RemoteStreamCarrierError \{[\s\S]*?constructor\(message: string, readonly lostGeneration: ConnectionGeneration \| undefined, options\?: ErrorOptions\)/u,
  )
  assert.match(mux, /import type \{ ConnectionGeneration, ConnectionWebSocket \} from '@deepseek-ai\/dsh-client-connection\/client'/u)
  assert.match(mux, /private readonly generation: \(\) => ConnectionGeneration \| undefined/u)
  // The OPTIONAL default is a test seam, not the safety net: locking the fallback buys
  // nothing and invites a fork where production omits the accessor (every teardown then
  // records `undefined`, so the stale gate silently disappears while this suite stays
  // green). Lock that the option is consumed here, and lock the production injection in
  // the test below.
  assert.match(mux, /this\.generation = options\.generation\b/u)
  // Only semantic anchors stay locked: the class/wrapper shapes and the pre-send pair.
  // Statement order (the replace/cancel/failAll trio) is behaviour-covered by
  // mux-self-heal.test.ts, where a rename is allowed but a regression is not.
  assert.match(
    mux,
    /private socketLost\(error: RemoteStreamCarrierError\): RemoteStreamSocketLostError \{[\s\S]*?new RemoteStreamSocketLostError\(error\.message, this\.generation\(\), \{ cause: error \}\)/u,
  )
  // The fan-out wrapper must stay the socket-loss subtype: a plain carrier wrapper would
  // silently put every retry lane back on the stale-generation path.
  assert.match(
    mux,
    /error instanceof RemoteStreamSocketLostError\s*\n\s*\? new RemoteStreamSocketLostError\(error\.message, error\.lostGeneration, \{ cause: error \}\)/u,
  )
  // The lane's reconnect request is itself a socket-loss marker: its connect-attempt
  // rejection still skips self-heal widening by class, while its fan-out gates on the
  // generation recorded at request time.
  assert.match(mux, /class RemoteStreamReconnectRequest extends RemoteStreamSocketLostError \{\}/u)
  // The pre-send guard: a socket replaced or closed between `waitForSocket` resolving and
  // the synchronous send must fail the stream with a socket loss, or the refused stream
  // re-issues on the replacement ahead of its readiness item.
  assert.match(
    mux,
    /inbox\.fail\(lost, true\)\s*\n\s*throw lost/u,
    'the pre-send refusal must fail its consumer with the SAME loss it throws',
  )
})

test('the production mux receives the Connection generation accessor (P1-2 source lock)', () => {
  // P1-2: the mux option is optional only for tests. Production must inject the
  // accessor, or every physical teardown records `undefined`, the retry predicate
  // `current !== stale` becomes true for any published generation, and the stale gate
  // silently disappears while the behaviour suite stays green.
  const start = index.indexOf('new RemoteStreamMuxClient({')
  assert.ok(start >= 0, 'index.ts must construct the remote stream mux')
  const end = index.indexOf('\n    })', start)
  assert.ok(end > start, 'the mux construction must be a single object literal')
  assert.match(
    index.slice(start, end),
    /generation: \(\) => connection\.generation\.getSnapshot\(\),/u,
    'the production mux must receive the Connection generation accessor',
  )
})
