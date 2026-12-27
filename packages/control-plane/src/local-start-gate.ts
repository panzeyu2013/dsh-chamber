import type { LocalConnection, LocalWriterSuspect } from './local-connection.ts'
import { runReaper, type ReaperEntryOutcome } from './reaper.ts'
import type { Logger } from './types.ts'

export interface LocalStartPolicy {
  /** Optional dynamic lifecycle gate, checked at management entry and again before every start/restart seed and spawn. */
  canStartLocal?: () => { ok: true } | { ok: false; reason: string; cause?: string; retryable?: boolean }
  /** G-07: retryable startup-gate ensure invoked only for retryable writer/runtime-gate blocks. */
  ensureLocalStartable?: () => Promise<void>
  /** Exposure blocker reason for /health + page-channel SSE (gate first, then writer fallback). */
  localExposureBlockedReason?: () => string | null
  /** Dynamic public exposure gate. The desktop keeps this closed from spawn
   * through the full activation-probe verdict. */
  canExposeLocal?: () => boolean
  /** Injectable orphan reaper (test seam for lifecycle interleavings). */
  reaper?: typeof runReaper
}

const WRITER_REPROVE_COOLDOWN_MS = 2000

const STARTUP_BLOCK_CAUSES = ['writer-quiescence', 'runtime-gate', 'metadata', 'local-busy', 'other'] as const
type StartupBlockCause = (typeof STARTUP_BLOCK_CAUSES)[number]
const STARTUP_BLOCK_CAUSE_SET = new Set<string>(STARTUP_BLOCK_CAUSES)
function normalizeBlockCause(value: unknown): StartupBlockCause {
  if (value === undefined) return 'runtime-gate'
  return typeof value === 'string' && STARTUP_BLOCK_CAUSE_SET.has(value) ? (value as StartupBlockCause) : 'other'
}

/** Carry the structured suspect evidence into the writerScan entries (never empty detail). */
function appendSuspectBlocker(writers: ReaperEntryOutcome[], suspect: LocalWriterSuspect): void {
  const matching =
    suspect.pid === null ? undefined : writers.find(entry => entry.status === 'kept' && entry.pid === suspect.pid)
  if (matching !== undefined) {
    matching.cause = matching.cause ?? suspect.cause
    matching.detail = matching.detail ?? suspect.lastError
    return
  }
  writers.push({
    name: suspect.identity.recordName ?? (suspect.pid === null ? 'writer-unknown' : `${suspect.pid}.json`),
    status: 'kept',
    pid: suspect.pid,
    reason: 'writer-unknown',
    takeOverAvailable: false,
    cause: suspect.cause,
    detail: suspect.lastError,
  })
}

type ScanMode = 'startup' | 'proof' | 'takeover'
type WriterHost = Pick<
  LocalConnection,
  'hasLiveProcess' | 'getState' | 'writerRestartRequired' | 'getWriterSuspect' | 'reproveWriterSuspect'
>

/** Own the scan result, suspect evidence and the synchronous fence checked
 * before each seed/spawn. An explicit takeover never upgrades a normal scan. */
export function createLocalStartGate(local: WriterHost, stateDir: string, logger: Logger, options: LocalStartPolicy) {
  const reapManagedHosts = options.reaper ?? runReaper
  /**
   * Why the writer-quiescence latch is closed, as of the last scan. Published so a
   * blocked local instance names its blocker instead of a bare 409.
   */
  const writerScan: { quiescent: boolean; writers: ReaperEntryOutcome[]; errors: string[] } = {
    quiescent: false,
    writers: [],
    errors: [],
  }
  /** Whether any writer-quiescence scan has run: a never-started plane never took authority
   *  over a managed host, so its stop() may release the state root without a scan verdict. */
  let writerScanRan = false
  /** Edge listeners for writer-quiescence transitions (scan verdict/re-proof/suspect clear). */
  const writerQuiescenceListeners = new Set<(quiescent: boolean) => void>()
  function setLocalWritersQuiescent(next: boolean): void {
    const changed = writerScan.quiescent !== next

    writerScan.quiescent = next
    if (!changed) return
    for (const listener of [...writerQuiescenceListeners]) {
      try {
        listener(next)
      } catch (error) {
        logger.warn(`local writer-quiescence listener failed: ${String(error)}`)
      }
    }
  }

  let writerReprovedAt = 0
  let pending: Promise<number[]> | null = null
  let takeover: { task: Promise<number[]>; current: () => boolean } | null = null
  function writerBlockedReason(blockers: ReaperEntryOutcome[] = writerBlockers()): string {
    const detail = blockers.map(b => `pid ${String(b.pid)} (${b.reason})`).join(', ')
    return 'local DSH_HOME writer quiescence is not proven' + (detail === '' ? '' : `: ${detail}`)
  }

  /**
   * Combine the external runtime-apply gate with the internal process-writer safety
   * latch. The writer latch is re-provable (suspect evidence + scan verdict); its
   * structured cause/retryable drives the desktop gate's bounded ensure/retry.
   */
  function localStartGate():
    | { ok: true }
    | { ok: false; reason: string; cause: StartupBlockCause; retryable: boolean } {
    if (!writerScan.quiescent) {
      return {
        ok: false,
        reason: writerBlockedReason(),
        cause: 'writer-quiescence',
        retryable: !local.writerRestartRequired(),
      }
    }
    const gate = options.canStartLocal?.()
    if (gate === undefined) return { ok: true }
    if (gate.ok === false) {
      return {
        ok: false,
        reason: gate.reason,
        cause: normalizeBlockCause(gate.cause),
        retryable: gate.retryable === true,
      }
    }
    return { ok: true }
  }

  // A running local generation owns its ledger. Scanning it would classify our
  // own child as a foreign writer. Suspects must first use their original proof.
  async function scanLocalWriters(mode: ScanMode): Promise<number[]> {
    if (mode === 'proof' && local.getWriterSuspect() !== null) {
      try {
        await local.reproveWriterSuspect()
      } catch (error) {
        logger.warn(`writer suspect re-proof failed: ${String(error)}`)
      }
    }
    if (local.hasLiveProcess() || local.getState() === 'starting' || local.getState() === 'restarting') return []
    const writers: ReaperEntryOutcome[] = []
    const reaped = await reapManagedHosts({
      stateDir,
      logger,
      ...(mode === 'takeover' ? { takeover: true } : {}),
      onEntry: outcome => writers.push(outcome),
    })
    writerScanRan = true
    const suspect = local.getWriterSuspect()
    if (suspect !== null) appendSuspectBlocker(writers, suspect)
    const quiescent = suspect === null && reaped.kept === 0 && reaped.errors.length === 0

    writerScan.writers = writers
    writerScan.errors = [...reaped.errors]
    if (mode === 'proof') writerReprovedAt = Date.now()
    setLocalWritersQuiescent(quiescent)
    if (reaped.reclaimed > 0) logger.log(`reaper: reclaimed ${reaped.reclaimed} orphaned dsh host(s)`)
    for (const reaperError of reaped.errors) logger.error(`reaper: ${String(reaperError)}`)

    return writers.flatMap(entry => (entry.status === 'reclaimed' && entry.pid !== null ? [entry.pid] : []))
  }

  // Install the promise before calling the reaper or any synchronous observer.
  // A takeover waits for the current proof. Repeated clicks share that one queued job.
  function schedule(mode: ScanMode, current: () => boolean = () => true) {
    if (mode === 'takeover' && takeover?.current()) return takeover.task
    const task = (pending ?? Promise.resolve())
      .then(async () => {
        if (!current()) return []
        try {
          return await scanLocalWriters(mode)
        } catch (error) {
          // The previous success no longer proves safety if the ledger could not be read.
          writerScanRan = true
          writerScan.errors = [String(error)]
          setLocalWritersQuiescent(false)
          throw error
        }
      })
      .finally(() => {
        if (pending === task) pending = null
        if (takeover?.task === task) takeover = null
      })
    pending = task
    if (mode === 'takeover') takeover = { task, current }
    return task
  }
  async function drain() {
    while (pending) await pending
  }
  async function reproveLocalWriters() {
    if (!pending && writerScan.quiescent && Date.now() - writerReprovedAt < WRITER_REPROVE_COOLDOWN_MS) return
    if (!pending) await schedule('proof')
    await drain()
  }
  function writerBlockers(): ReaperEntryOutcome[] {
    return writerScan.writers.filter(entry => entry.status === 'kept')
  }

  /** Structured diagnosis (shared by /api/connections/local/writers and 409 details). */
  function currentWriterDiagnosis(): {
    quiescent: boolean
    writers: ReaperEntryOutcome[]
    errors: string[]
    restartRequired: boolean
    writerCause?: string
    writerDetail?: string
  } {
    const suspect = local.getWriterSuspect()
    const writers = writerBlockers()
    const quiescent = writerScan.quiescent && suspect === null
    const restartRequired = local.writerRestartRequired()
    const writerCause = quiescent ? undefined : (suspect?.cause ?? 'writer-quiescence')
    const writerDetail = quiescent ? undefined : (suspect?.lastError ?? writerScan.errors[0])
    return {
      quiescent,
      writers,
      errors: [...writerScan.errors],
      restartRequired,
      ...(writerCause === undefined ? {} : { writerCause }),
      ...(writerDetail === undefined ? {} : { writerDetail }),
    }
  }

  /** Structured writer diagnosis for a refused start. */
  function writerBusyError() {
    const { quiescent: _quiescent, ...details } = currentWriterDiagnosis()
    return Object.assign(new Error(writerBlockedReason(details.writers)), {
      code: 'connection_busy',
      cause: 'writer-quiescence',
      retryable: !details.restartRequired,
      details,
    })
  }

  /** Why public exposure is closed: explicit gate reason first, writer diagnosis fallback. */
  function exposureBlockedReason(): string | null {
    const explicit = options.localExposureBlockedReason?.() ?? null
    if (typeof explicit === 'string' && explicit !== '') return explicit
    if (!writerScan.quiescent) return writerBlockedReason()
    return null
  }

  function localExposureAllowed(): boolean {
    return writerScan.quiescent && (options.canExposeLocal?.() ?? true)
  }

  function onWriterQuiescenceUnknown(suspect: LocalWriterSuspect, writerError: Error) {
    const writers = writerBlockers()
    appendSuspectBlocker(writers, suspect)
    writerScan.writers = writers
    setLocalWritersQuiescent(false)
    logger.error(
      `local writer quiescence is unknown (${suspect.cause}/${suspect.source}${suspect.pid === null ? '' : ` pid ${suspect.pid}`}); starts stay blocked until re-proof: ${writerError.message}`,
    )
  }
  function onWriterSuspectCleared() {
    // Recompute the scan verdict/edge once the suspect is proven gone.
    if (pending !== null) return
    writerReprovedAt = 0
    void reproveLocalWriters().catch(error => {
      logger.warn(`local writer re-proof after suspect clear failed: ${String(error)}`)
    })
  }

  /** Only a retryable writer/runtime refusal can delegate to the desktop.
   * Its ensure may itself start the local connection via the internal path. */
  async function run<T>(
    { fromRuntime, reclaim, current }: { fromRuntime?: boolean; reclaim?: boolean; current: () => boolean },
    commit: () => Promise<T>,
  ) {
    function assertCurrent() {
      if (!current()) throw Object.assign(new Error('local start cancelled by stop'), { code: 'connection_busy' })
    }
    assertCurrent()
    let reclaimed: number[] = []
    if (reclaim) {
      reclaimed = await schedule('takeover', current)
      assertCurrent()
    }
    if (!writerScan.quiescent) await reproveLocalWriters()
    while (pending) await pending
    assertCurrent()
    let gate = localStartGate()
    if (
      !fromRuntime &&
      gate.ok === false &&
      options.ensureLocalStartable !== undefined &&
      gate.retryable &&
      (gate.cause === 'writer-quiescence' || gate.cause === 'runtime-gate')
    ) {
      try {
        await options.ensureLocalStartable()
      } catch (error) {
        logger.warn(`local start ensure failed (falling back to the gate error): ${String(error)}`)
      }
      // A new takeover can join while the runtime retries. Do the final
      // check in the same turn as local.start(), before it owns the ledger.
      while (pending) await pending
      assertCurrent()
      gate = localStartGate()
    }
    if (!gate.ok) {
      if (!writerScan.quiescent) throw writerBusyError()
      const { reason, cause, retryable } = gate
      throw Object.assign(new Error(reason), {
        code: 'connection_busy',
        cause,
        retryable,
        details: { reason, cause, retryable },
      })
    }
    return { reclaimed, result: await commit() }
  }

  return {
    get quiescent() {
      return writerScan.quiescent
    },
    get scanned() {
      return writerScanRan
    },
    subscribe(listener: (quiescent: boolean) => void) {
      writerQuiescenceListeners.add(listener)
      return () => {
        writerQuiescenceListeners.delete(listener)
      }
    },
    startup: () => schedule('startup'),
    drain,
    reprove: reproveLocalWriters,
    diagnosis: currentWriterDiagnosis,
    run,
    canSpawn: localStartGate,
    canExpose: localExposureAllowed,
    exposureBlockedReason,
    onWriterQuiescenceUnknown,
    onWriterSuspectCleared,
  }
}
