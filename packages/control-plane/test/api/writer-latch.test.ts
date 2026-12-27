/**
 * Writer-quiescence latch recovery (design 02 §3.4 / 04 §3.2).
 *
 * The startup scan opens the latch only when nothing is kept and no probe
 * failed. A record that merely BECOMES stale afterwards — the orphaned
 * managed host exited, or the ps identity probe was unavailable at startup —
 * must not keep the latch closed for the whole plane lifecycle: that state
 * answers every POST /api/connections with 409 connection_busy, leaves the
 * in-app 启动/停止 buttons doing nothing, and the documented recovery is
 * "restart the app".
 *
 * Covered here: the re-proof a refused start performs (the recovery that needs
 * no user action), the structured 409 detail, the read-only diagnosis, and the
 * explicit 清理并接管 action (takeover scan + start, and its refusal when a
 * writer whose control plane is still alive remains).
 *
 * The writer scan itself is scripted through createControlPlane's `reaper`
 * seam, so these tests pin the LATCH behavior; reaper's own verdicts and the
 * takeover proofs are covered by reaper.test.ts.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createControlPlane, runReaper } from '../../src/index.ts'
import { readPidRecord, removePidRecord, writePidRecord } from '../../src/pid-record.ts'
import type { SpawnedDsh } from '../../src/local-connection.ts'
import { DSH_WRITER_QUIESCENCE_UNKNOWN_CODE } from '../../src/spawn-dsh.ts'
import { fakeWire, fetchJson, waitFor } from '../support/utils.ts'

const silentLogger = { log() {}, warn() {}, error() {} }

interface ScanScript {
  wait?: Promise<void>
  failure?: Error
  kept?: number
  reclaimed?: number
  errors?: string[]
  entries?: Array<{ name: string; status: string; pid: number | null; reason: string; takeOverAvailable: boolean }>
}

/** A plane whose writer scans consume `scans` in order (the first is startup). */
async function makePlane(scans: ScanScript[], options: { canStartLocal?: () => { ok: true } | { ok: false; reason: string; cause?: string; retryable?: boolean }; ensureLocalStartable?: () => Promise<void> } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-chamber-latch-'))
  const wire = fakeWire()
  const calls: Array<{ takeover: boolean }> = []
  const reaper = async (options: { takeover?: boolean; onEntry?: (o: unknown) => void }) => {
    const script = scans.shift() ?? { kept: 0, reclaimed: 0, errors: [] }
    calls.push({ takeover: options.takeover === true })
    if (script.wait) await script.wait
    if (script.failure) throw script.failure
    for (const entry of script.entries ?? []) options.onEntry?.(entry)
    return { reclaimed: script.reclaimed ?? 0, kept: script.kept ?? 0, errors: script.errors ?? [] }
  }
  const plane = createControlPlane({
    port: 0,
    stateDir,
    logger: silentLogger,
    reaper: reaper as never,
    canStartLocal: options.canStartLocal,
    ensureLocalStartable: options.ensureLocalStartable,
    localConnectionDeps: { spawnDsh: wire.spawnDsh, probeHostIdentity: wire.probeHostIdentity },
  })
  try {
    await plane.start()
  } catch (error) {
    rmSync(stateDir, { recursive: true, force: true })
    throw error
  }
  return {
    plane,
    wire,
    calls,
    stateDir,
    base: `http://127.0.0.1:${plane.port}`,
    dispose: () => { rmSync(stateDir, { recursive: true, force: true }) },
  }
}

const postJson = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const blockedEntry = {
  name: '4242.json', status: 'kept', pid: 4242, reason: 'identity-unverified', takeOverAvailable: true,
}

test('writer latch: a start re-proves quiescence and recovers once the orphan is gone', async () => {
  // startup: blocked by a record whose owner died since; the refused start
  // re-proves and finds the record gone → the instance starts with no user
  // action and without an app restart.
  const holder = await makePlane([{ kept: 1, entries: [blockedEntry] }, { reclaimed: 1 }])
  try {
    const { status, body } = await fetchJson(holder.base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(holder.calls.length, 2, 'the refused start performs exactly one re-proof scan')
    assert.deepEqual(holder.calls.map(call => call.takeover), [false, false],
      'the automatic re-proof never takes over')
    assert.equal(holder.wire.spawns, 1, 'the recovered start spawned the instance')
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }
})

test('G-07: ensureLocalStartable runs only for retryable writer/runtime-gate blocks, never metadata', async () => {
  let ensureCalls = 0
  let gate: { ok: true } | { ok: false; reason: string; cause?: string; retryable?: boolean } = {
    ok: false, reason: 'metadata blocked', cause: 'metadata', retryable: true,
  }
  const holder = await makePlane([], {
    canStartLocal: () => gate,
    ensureLocalStartable: async () => { ensureCalls += 1; gate = { ok: true } },
  })
  try {
    const metadata = await fetchJson(holder.base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(metadata.status, 409)
    assert.equal(metadata.body.cause, 'metadata')
    assert.equal(ensureCalls, 0, 'metadata/local-busy never invokes ensure')

    gate = { ok: false, reason: 'runtime gate', cause: 'runtime-gate', retryable: true }
    const retried = await fetchJson(holder.base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(retried.status, 200, JSON.stringify(retried.body))
    assert.equal(ensureCalls, 1, 'a retryable runtime-gate block invokes ensure exactly once')
    assert.equal(holder.wire.spawns, 1, 'the retried start spawns once after the gate opens')
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }
})

test('G-07: writer-quiescence retryable invokes ensure; retryable=false never does', async () => {
  let ensureCalls = 0
  let gate: { ok: true } | { ok: false; reason: string; cause?: string; retryable?: boolean } = {
    ok: false, reason: 'writer blocked', cause: 'writer-quiescence', retryable: true,
  }
  const holder = await makePlane([], {
    canStartLocal: () => gate,
    ensureLocalStartable: async () => { ensureCalls += 1; gate = { ok: true } },
  })
  try {
    const retried = await fetchJson(holder.base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(retried.status, 200, JSON.stringify(retried.body))
    assert.equal(ensureCalls, 1)
    assert.equal(holder.wire.spawns, 1)
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }

  let nonRetryableEnsures = 0
  const blocked = await makePlane([], {
    canStartLocal: () => ({ ok: false, reason: 'writer blocked', cause: 'writer-quiescence', retryable: false }),
    ensureLocalStartable: async () => { nonRetryableEnsures += 1 },
  })
  try {
    const refused = await fetchJson(blocked.base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(refused.status, 409)
    assert.equal(nonRetryableEnsures, 0, 'retryable=false never invokes ensure')
    assert.equal(blocked.wire.spawns, 0)
  } finally {
    await blocked.plane.stop()
    blocked.dispose()
  }
})

test('G-07: fromRuntime internal starts skip the public ensure path', async () => {
  let ensureCalls = 0
  const holder = await makePlane([], {
    canStartLocal: () => ({ ok: false, reason: 'runtime gate blocked', cause: 'runtime-gate', retryable: true }),
    ensureLocalStartable: async () => { ensureCalls += 1 },
  })
  try {
    await assert.rejects(
      () => holder.plane.startLocal({ fromRuntime: true }),
      (error: unknown) => {
        const failure = error as { code?: string; cause?: string }
        return failure.code === 'connection_busy' && failure.cause === 'runtime-gate'
      },
    )
    assert.equal(ensureCalls, 0, 'internal runtime starts never invoke the public ensure callback')
    assert.equal(holder.wire.spawns, 0, 'the closed gate still blocks the spawn')
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }
})

test('writer latch: a still-blocked start answers 409 with the structured blockers', async () => {
  const holder = await makePlane([{ kept: 1, entries: [blockedEntry] }, { kept: 1, entries: [blockedEntry] }])
  try {
    const { status, body } = await fetchJson(holder.base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(status, 409)
    assert.equal(body.code, 'connection_busy')
    assert.match(body.error, /pid 4242 \(identity-unverified\)/)
    assert.deepEqual(body.detail, {
      writers: [blockedEntry],
      errors: [],
      restartRequired: false,
      writerCause: 'writer-quiescence',
    })
    assert.equal(body.cause, 'writer-quiescence')
    assert.equal(holder.wire.spawns, 0, 'a blocked plane must never spawn')
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }
})

test('writer latch: the diagnosis route reports the last scan read-only', async () => {
  const holder = await makePlane([
    { kept: 1, entries: [blockedEntry] },   // startup
    { kept: 1, entries: [blockedEntry] },   // the refused start's re-proof
  ])
  try {
    const rejected = await fetchJson(holder.base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(rejected.status, 409)
    const scans = holder.calls.length
    const { status, body } = await fetchJson(holder.base, '/api/connections/local/writers')
    assert.equal(status, 200)
    assert.equal(body.quiescent, false)
    assert.deepEqual(body.writers, [blockedEntry])
    assert.deepEqual(body.errors, [])
    assert.equal(holder.calls.length, scans, 'the diagnosis read must not re-scan')
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }
})

test('writer latch: 清理并接管 takes over and starts, and reports what it cleared', async () => {
  const holder = await makePlane([
    { kept: 1, entries: [blockedEntry] },                                     // startup
    { reclaimed: 1, entries: [{ ...blockedEntry, status: 'reclaimed', reason: 'takeover-reclaimed' }] }, // takeover
  ])
  try {
    const { status, body } = await fetchJson(holder.base, '/api/connections/local/reclaim', { method: 'POST' })
    assert.equal(status, 200, JSON.stringify(body))
    assert.deepEqual(body.reclaimed, [4242])
    assert.equal(body.spawned, true)
    assert.equal(body.connection.id, 'local')
    assert.deepEqual(holder.calls.map(call => call.takeover), [false, true],
      'only the explicit action runs the takeover scan')
    assert.equal(holder.wire.spawns, 1)
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }
})

test('writer latch: 清理并接管 refuses while a writer whose owner is alive remains', async () => {
  const liveForeign = { ...blockedEntry, reason: 'live-foreign-writer', takeOverAvailable: false }
  const holder = await makePlane([
    { kept: 1, entries: [liveForeign] },   // startup
    { kept: 1, entries: [liveForeign] },   // takeover: nothing it may touch
    { kept: 1, entries: [liveForeign] },   // the start's own re-proof
  ])
  try {
    const { status, body } = await fetchJson(holder.base, '/api/connections/local/reclaim', { method: 'POST' })
    assert.equal(status, 409)
    assert.equal(body.code, 'connection_busy')
    assert.deepEqual(body.detail.writers, [liveForeign])
    assert.equal(holder.wire.spawns, 0)
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }
})

// ---------------------------------------------------------------------------
// v2 A slice — the exit-proof contract on the assembled plane. A writer-unknown retire
// is a fail-closed terminal state: it latches the plane, keeps the suspect named in the
// diagnosis, never publishes restart-exhausted, and surfaces as typed REST failures.
// ---------------------------------------------------------------------------

/** A coded writer-quiescence-unknown error shaped like the spawn layer's (pid attached). */
function codedWriterUnknown(pid: number): Error & { code: string; pid: number } {
  return Object.assign(new Error('process group termination could not be proven'), {
    code: DSH_WRITER_QUIESCENCE_UNKNOWN_CODE,
    pid,
  })
}

/** A fake managed host whose exit listener can be fired and whose stop is scripted. */
function planeChild(port: number, pid: number, stop: () => Promise<void>): {
  spawned: SpawnedDsh
  fireExit: (code: number | null, sig: string | null) => void
} {
  const emitter = new EventEmitter()
  const child = Object.assign(emitter, { exitCode: null as number | null, signalCode: null as string | null })
  const spawned: SpawnedDsh = { child, port, pid, stop }
  return {
    spawned,
    fireExit: (code, sig) => {
      child.exitCode = code
      emitter.emit('exit', code, sig)
    },
  }
}

test('writer latch: an unproven stop() rejects with its typed error, latches, and answers 409/409+detail', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-chamber-stop-proof-'))
  const coded = codedWriterUnknown(4242)
  let spawns = 0
  const plane = createControlPlane({
    port: 0,
    stateDir,
    logger: silentLogger,
    hostGraphPackageSourceDir: join(stateDir, 'missing-graph-package'),
    hostGitWorktreePackageSourceDir: join(stateDir, 'missing-git-package'),
    localConnectionDeps: {
      spawnDsh: async () => {
        spawns += 1
        return planeChild(17510, 4242, async () => { throw coded }).spawned
      },
      probeHostIdentity: async () => true,
    },
  })
  try {
    await plane.start()
    await plane.startLocal()
    assert.equal(plane.connectionState, 'ready')

    const failure = await plane.stopLocal().then(() => null, (error: unknown) => error)
    assert.equal(failure, coded, 'stopLocal surfaces the SAME typed writer-unknown error')
    assert.equal(plane.connectionState, 'error', 'an unproven writer never reports stopped')
    assert.equal(plane.localWritersQuiescent, false, 'the writer latch is sticky after an unproven stop')
    assert.equal(plane.localProcessAlive, true, 'the retained suspect counts as possibly alive')

    const base = `http://127.0.0.1:${plane.port}`
    const rejected = await fetchJson(base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(rejected.status, 409)
    assert.equal(rejected.body.code, 'connection_busy')
    assert.equal(spawns, 1, 'a refused start never spawns behind the latch')

    const deleted = await fetchJson(base, '/api/connections/local', { method: 'DELETE' })
    assert.equal(deleted.status, 409, 'DELETE maps the writer-unknown to a coded 409, never a masked 500')
    assert.equal(deleted.body.code, DSH_WRITER_QUIESCENCE_UNKNOWN_CODE)
    assert.equal(deleted.body.detail?.pid, 4242, 'the 409 carries the suspect identity')
  } finally {
    // The contract says stop() fails while the writer is unproven; the cleanup swallows it.
    await plane.stop().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('writer latch: an exhausted restart with an unproven retire stays error and freezes the spawn count', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-chamber-exhaust-proof-'))
  const children: Array<ReturnType<typeof planeChild>> = []
  let spawns = 0
  const coded = codedWriterUnknown(77002)
  const plane = createControlPlane({
    port: 0,
    stateDir,
    logger: silentLogger,
    hostGraphPackageSourceDir: join(stateDir, 'missing-graph-package'),
    hostGitWorktreePackageSourceDir: join(stateDir, 'missing-git-package'),
    localConnectionOptions: { healthIntervalMs: 0, maxRestartsInWindow: 1 },
    localConnectionDeps: {
      spawnDsh: async () => {
        spawns += 1
        const child = planeChild(17510 + spawns, 77000 + spawns, spawns === 2 ? async () => { throw coded } : async () => {})
        children.push(child)
        return child.spawned
      },
      probeHostIdentity: async () => true,
    },
  })
  try {
    await plane.start()
    await plane.startLocal()
    children[0]!.fireExit(1, null)
    await waitFor(() => spawns === 2 && plane.connectionState === 'ready', 3000, 'ready after the first restart')
    children[1]!.fireExit(1, null)
    await waitFor(() => plane.connectionState === 'error', 3000, 'error after the unproven exhaustion retire')

    assert.notEqual(plane.connectionState, 'restart-exhausted', 'restart-exhausted follows a PROVEN retire only')
    assert.equal(spawns, 2, 'the unproven retire never respawns')
    assert.equal(plane.localWritersQuiescent, false)

    const base = `http://127.0.0.1:${plane.port}`
    const health = await fetchJson(base, '/health')
    assert.equal(health.body.dsh.status, 'error', '/health never shows "starting" for a terminal writer failure')

    const rejected = await fetchJson(base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(rejected.status, 409)
    assert.equal(rejected.body.code, 'connection_busy')
    assert.equal(spawns, 2, 'the refused start never spawns')

    const diagnosis = await fetchJson(base, '/api/connections/local/writers')
    assert.equal(diagnosis.status, 200)
    assert.equal(diagnosis.body.quiescent, false)
    assert.equal(diagnosis.body.writers[0]?.pid, 77002, 'the suspect pid is named in the diagnosis')
    assert.equal(diagnosis.body.writers[0]?.reason, 'writer-unknown')
  } finally {
    await plane.stop().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('writer latch: a failed termination is re-provable and a later stop re-opens start', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-chamber-reproof-'))
  const coded = codedWriterUnknown(4242)
  let stopCalls = 0
  let failStop = true
  let spawns = 0
  const plane = createControlPlane({
    port: 0,
    stateDir,
    logger: silentLogger,
    localConnectionDeps: {
      spawnDsh: async () => {
        spawns += 1
        return planeChild(17510, 4242, async () => {
          stopCalls += 1
          if (failStop) throw coded
        }).spawned
      },
      probeHostIdentity: async () => true,
    },
  })
  try {
    await plane.start()
    await plane.startLocal()
    const first = await plane.stopLocal().then(() => null, (error: unknown) => error)
    assert.equal(first, coded)
    assert.equal(plane.localWritersQuiescent, false)
    const base = `http://127.0.0.1:${plane.port}`
    const diagnosis = await fetchJson(base, '/api/connections/local/writers')
    assert.equal(diagnosis.status, 200)
    assert.equal(diagnosis.body.quiescent, false)
    assert.equal(diagnosis.body.writers[0]?.pid, 4242)
    assert.equal(diagnosis.body.writers[0]?.reason, 'writer-unknown')
    assert.equal(diagnosis.body.writers[0]?.cause, 'termination-unknown')
    assert.equal(diagnosis.body.writers[0]?.detail, 'process group termination could not be proven')
    assert.equal(diagnosis.body.restartRequired, false, 'a captured child handle is re-provable')
    assert.equal(diagnosis.body.writerCause, 'termination-unknown')

    failStop = false
    await plane.stopLocal()
    await waitFor(() => plane.localWritersQuiescent, 2_000, 'second stop re-proves the same handle')
    assert.equal(stopCalls, 2)
    assert.equal(plane.connectionState, 'stopped', 'a proven retire reports stopped')

    const started = await fetchJson(base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(started.status, 200, JSON.stringify(started.body))
    assert.equal(spawns, 2, 'the re-proved plane starts again without an app restart')
  } finally {
    await plane.stop().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('writer latch: an identity-less spawn writer-unknown is a coded 409 and keeps a pid:null blocker', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-chamber-identityless-'))
  const coded = Object.assign(new Error('spawn state could not be proven'), {
    code: DSH_WRITER_QUIESCENCE_UNKNOWN_CODE,
  })
  let spawns = 0
  const plane = createControlPlane({
    port: 0,
    stateDir,
    logger: silentLogger,
    localConnectionDeps: {
      spawnDsh: async () => {
        spawns += 1
        throw coded
      },
      probeHostIdentity: async () => true,
    },
  })
  try {
    await plane.start()
    const base = `http://127.0.0.1:${plane.port}`
    const first = await fetchJson(base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(first.status, 409, JSON.stringify(first.body))
    assert.equal(first.body.code, DSH_WRITER_QUIESCENCE_UNKNOWN_CODE)
    assert.equal(first.body.detail?.pid, null)
    assert.equal(first.body.detail?.cause, 'spawn-unknown')
    assert.equal(plane.localWritersQuiescent, false)

    const second = await fetchJson(base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(second.status, 409)
    assert.equal(second.body.code, 'connection_busy')
    assert.equal(second.body.cause, 'writer-quiescence')
    const detail = second.body.detail as { writers: Array<{ pid: number | null; reason: string; cause?: string }>; restartRequired: boolean; writerDetail?: string }
    assert.equal(detail.writers[0]?.pid, null, 'identity-less suspect is never hidden')
    assert.equal(detail.writers[0]?.reason, 'writer-unknown')
    assert.equal(detail.writers[0]?.cause, 'spawn-unknown')
    assert.equal(detail.restartRequired, true, 'no handle and no durable record needs a restart')
    assert.match(detail.writerDetail ?? '', /spawn state could not be proven/)
    assert.equal(spawns, 1, 'no start spawns behind the unproven writer')

    const diagnosis = await fetchJson(base, '/api/connections/local/writers')
    assert.equal(diagnosis.body.quiescent, false)
    assert.equal(diagnosis.body.writers[0]?.pid, null)
    assert.equal(diagnosis.body.writers[0]?.detail, 'spawn state could not be proven')
  } finally {
    await plane.stop().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true })
  }
})
test('G-07: concurrent POST /api/connections and POST /local/reclaim share one spawn', async () => {
  let ensureCalls = 0
  let gate: { ok: true } | { ok: false; reason: string; cause?: string; retryable?: boolean } = {
    ok: false, reason: 'runtime gate', cause: 'runtime-gate', retryable: true,
  }
  let ensurePromise: Promise<void> | null = null
  const holder = await makePlane([], {
    canStartLocal: () => gate,
    ensureLocalStartable: () => {
      ensureCalls += 1
      ensurePromise ??= Promise.resolve().then(() => { gate = { ok: true } })
      return ensurePromise
    },
  })
  try {
    const [post, reclaim] = await Promise.all([
      fetchJson(holder.base, '/api/connections', postJson({ kind: 'local' })),
      fetchJson(holder.base, '/api/connections/local/reclaim', { method: 'POST' }),
    ])
    assert.equal(post.status, 200, JSON.stringify(post.body))
    assert.equal(reclaim.status, 200, JSON.stringify(reclaim.body))
    assert.equal(holder.wire.spawns, 1, 'concurrent POST + reclaim must share one spawn')
    assert.ok(ensureCalls >= 1, 'the retryable runtime-gate block invoked ensure')
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }
})

test('writer latch: a slow runtime retry and a later reclaim never scan the live local generation', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-chamber-slow-'))
  const wire = fakeWire()
  const entry = join(stateDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const pid = 56789
  let blocked = true
  let internal = false
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  const plane = createControlPlane({
    stateDir, port: 0, logger: silentLogger,
    reaper: options => runReaper({ ...options, deps: {
      alive: () => true,
      psIdentity: () => ({ ppid: String(process.pid), command: 'node "' + entry + '" --profile web --port 17510' }),
      lsofPort: () => true,
      signal: () => assert.fail('cannot signal our own host'),
    } }),
    canStartLocal: () => !blocked || internal
      ? { ok: true } : { ok: false, reason: 'retry', cause: 'runtime-gate', retryable: true },
    ensureLocalStartable: async () => {
      await plane.reproveLocalWriters!()
      internal = true
      try { await plane.startLocal({ fromRuntime: true }) } finally { internal = false }
      clock += 3000 // probe spans the writer scan cooldown
      blocked = false
    },
    localConnectionDeps: {
      spawnDsh: async ({ ownerInstanceId }) => {
        const child = await wire.spawnDsh()
        writePidRecord(stateDir, pid, 17510, process.pid, { ownerInstanceId }, entry)
        return { ...child, pid, stop: async () => removePidRecord(stateDir, pid) }
      },
      probeHostIdentity: wire.probeHostIdentity,
    },
  })
  try {
    await plane.start()
    const base = 'http://127.0.0.1:' + plane.port
    const result = await fetchJson(base, '/api/connections', postJson({ kind: 'local' }))
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.equal(result.body.connection.status, 'ready')
    await plane.reproveLocalWriters!()
    assert.equal(plane.localWritersQuiescent, true)
    const takeover = await fetchJson(base, '/api/connections/local/reclaim', { method: 'POST' })
    assert.equal(takeover.status, 200, JSON.stringify(takeover.body))
    assert.equal(takeover.body.spawned, false)
    assert.equal(wire.spawns, 1)
    assert.ok(readPidRecord(stateDir, pid))
  } finally {
    await plane.stop()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('writer latch: pre-ready failure needs a whole-tree proof before DELETE succeeds', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-chamber-tree-'))
  const pid = 87654
  let tree: 'residual' | 'unavailable' | 'gone' = 'residual'
  const plane = createControlPlane({
    stateDir, port: 0, logger: silentLogger,
    reaper: options => runReaper({ ...options, deps: {
      alive: () => false, managedTreeAlive: () => tree !== 'gone',
    } }),
    localConnectionDeps: {
      spawnDsh: async ({ ownerInstanceId }) => {
        writePidRecord(stateDir, pid, 17510, process.pid, { ownerInstanceId })
        throw codedWriterUnknown(pid)
      },
      managedTreeAlive: observed => {
        assert.equal(observed, pid)
        if (tree === 'unavailable') throw new Error('process table unavailable')
        return tree === 'residual'
      },
    },
  })
  try {
    await plane.start()
    const base = 'http://127.0.0.1:' + plane.port
    await assert.rejects(plane.startLocal(), { code: DSH_WRITER_QUIESCENCE_UNKNOWN_CODE })
    const stop = () => fetchJson(base, '/api/connections/local', { method: 'DELETE' })
    for (const verdict of ['residual', 'unavailable'] as const) {
      tree = verdict
      const result = await stop()
      assert.equal(result.status, 409, JSON.stringify(result.body))
      assert.equal(result.body.code, DSH_WRITER_QUIESCENCE_UNKNOWN_CODE)
      assert.equal(plane.localProcessAlive, true)
      assert.equal(plane.localWritersQuiescent, false)
      assert.ok(readPidRecord(stateDir, pid))
    }
    tree = 'gone'
    const record = readPidRecord(stateDir, pid)!
    const ledger = join(stateDir, 'managed-dsh', String(pid) + '.json')
    writeFileSync(ledger, JSON.stringify({ ...record, startedAt: 'a different generation' }))
    assert.equal((await stop()).status, 409, 'a reused PID cannot prove the original generation exited')
    assert.equal(plane.localWriterDiagnosis?.().restartRequired, true)
    writeFileSync(ledger, JSON.stringify(record))
    assert.equal((await stop()).status, 200)
    assert.equal(plane.localProcessAlive, false)
    assert.equal(plane.localWritersQuiescent, true, 'DELETE waits for the final writer scan')
    assert.equal(readPidRecord(stateDir, pid), null)
  } finally {
    await plane.stop().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('ordinary re-proof and double reclaim serialize ledger scans before any spawn', async () => {
  let finish!: () => void
  const wait = new Promise<void>(resolve => { finish = resolve })
  const holder = await makePlane([{ kept: 1 }, { wait, kept: 1 }, {}])
  try {
    const start = holder.plane.startLocal()
    const a = holder.plane.reclaimLocal!()
    const b = holder.plane.reclaimLocal!()
    await new Promise(resolve => setImmediate(resolve))
    const during = { calls: holder.calls.map(call => call.takeover), spawns: holder.wire.spawns }
    finish()
    const results = await Promise.allSettled([start, a, b])
    assert.deepEqual(during, { calls: [false, false], spawns: 0 })
    assert.deepEqual(holder.calls.map(call => call.takeover), [false, false, true])
    assert.deepEqual(results.map(result => result.status), ['fulfilled','fulfilled','fulfilled'])
    assert.equal(holder.wire.spawns, 1)
  } finally {
    finish()
    await holder.plane.stop()
    holder.dispose()
  }
})

test('a delayed runtime ensure cannot start a writer after stop and a new plane epoch', async () => {
  let finish!: () => void
  const wait = new Promise<void>(resolve => { finish = resolve })
  let blocked = true
  const holder = await makePlane([], {
    canStartLocal: () => blocked ? { ok: false, reason: 'waiting', retryable: true } : { ok: true },
    ensureLocalStartable: async () => { await wait; blocked = false },
  })
  try {
    const start = holder.plane.startLocal()
    await new Promise(resolve => setImmediate(resolve))
    await holder.plane.stop()
    await holder.plane.start()
    finish()
    await assert.rejects(start, { code: 'connection_busy' })
    assert.equal(holder.wire.spawns, 0)
    await holder.plane.startLocal()
    assert.equal(holder.wire.spawns, 1)
  } finally {
    finish()
    await holder.plane.stop()
    holder.dispose()
  }
})

test('DELETE supersedes a pending runtime retry in the same listener epoch', async () => {
  let finish!: () => void
  const wait = new Promise<void>(resolve => { finish = resolve })
  let blocked = false
  const holder = await makePlane([], {
    canStartLocal: () => blocked ? { ok: false, reason: 'waiting', retryable: true } : { ok: true },
    ensureLocalStartable: async () => { await wait; blocked = false },
  })
  try {
    await holder.plane.startLocal()
    await holder.plane.stopLocal()
    blocked = true
    const start = holder.plane.startLocal()
    await new Promise(resolve => setImmediate(resolve))
    const stopped = await fetchJson(holder.base, '/api/connections/local', { method: 'DELETE' })
    finish()
    await assert.rejects(start, { code: 'connection_busy' })
    assert.equal(stopped.status, 200)
    assert.equal(holder.wire.spawns, 1)
  } finally {
    finish()
    await holder.plane.stop()
    holder.dispose()
  }
})

test('a thrown ledger scan revokes an old proof and allows a fresh proof on retry', async () => {
  const holder = await makePlane([{}, { failure: new Error('ledger read failed') }, {}])
  try {
    await assert.rejects(holder.plane.reproveLocalWriters!(), /ledger read failed/)
    assert.equal(holder.plane.localWritersQuiescent, false)
    assert.deepEqual(holder.plane.localWriterDiagnosis!().errors, ['Error: ledger read failed'])
    await holder.plane.startLocal()
    assert.equal(holder.calls.length, 3)
    assert.equal(holder.plane.localWritersQuiescent, true)
    assert.equal(holder.wire.spawns, 1)
  } finally {
    await holder.plane.stop()
    holder.dispose()
  }
})
