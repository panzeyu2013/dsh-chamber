/** The resident memory valve only polls in a runnable foreground phase. A
 * visibility edge resumes the deadline, it is not a new memory observation. */
import { shouldRunBackgroundPhase, subscribeForegroundPhase } from './background-phase.ts'
import { afterNextPaint } from './frame-coalescer.ts'
import type { SourceOwnershipRegistry, SourceOwnershipToken } from './deep-link-activation.ts'
import type { ChamberSystemMemory } from './global.d.ts'
import {
  classifyPressure,
  pickHardCapRelease,
  pickPressureReleases,
  type PressureBand,
  type PressureDecision,
  type ReleaseContext,
} from './resident-policy.ts'

const PRESSURE_POLL_MS = 30_000
const RELEASE_STAGGER_MS = 250
const AUTO_RELEASE_SETTLE_MS = 1_500
const CAP_RETRY_MS = 10_000

interface PressureMonitor {
  owners: SourceOwnershipRegistry
  now(): number
  armed(): boolean
  viewStore: { subscribe(listener: () => void): () => void }
  read?(): Promise<ChamberSystemMemory | undefined>
  overCap(): boolean
  releaseCap(id: string): boolean
  context(): ReleaseContext
  release(id: string): void
  allowLayout(allowed: boolean): void
  resumePrewarm(): void
}

/** Pressure and the hard cap share one release slot. A selection and its
 * eventual reveal each own a short quiet period. A connection waiting for
 * manual intervention can keep the two views apart indefinitely, so only
 * those edges postpone work. The live policy protects both views throughout. */
function createReleaseQueue(deps: PressureMonitor, current: () => boolean) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let notBefore = 0
  let batch: { band: PressureBand; targets: (SourceOwnershipToken | null)[] } | undefined

  // A new sample can replace a batch and its timer. The quiet period belongs
  // to the last release or view change and survives that replacement.
  function holdReleasesFor(delay: number): void {
    notBefore = Math.max(notBefore, deps.now() + delay)
  }

  function cancel(): void {
    clearTimeout(timer)
    timer = undefined
    batch = undefined
  }

  function arm(delay: number): void {
    if (timer !== undefined || !current()) return
    timer = setTimeout(step, Math.max(delay, notBefore - deps.now()))
  }

  function refreshCap(): void {
    if (batch) return
    if (deps.overCap()) arm(AUTO_RELEASE_SETTLE_MS)
    else cancel()
  }

  function step(): void {
    timer = undefined
    if (!current()) return
    if (deps.now() < notBefore) { arm(0); return }
    if (batch) {
      const { band, targets } = batch
      const token = targets.shift()
      // Recheck input, settings, selection, source incarnation and the MRU
      // survivor at execution time, including after a delayed reveal.
      if (token && deps.owners.owns(token) && pickPressureReleases(deps.context(), band).includes(token.sourceId)) {
        deps.release(token.sourceId)
        holdReleasesFor(RELEASE_STAGGER_MS)
      }
      if (targets.length) { arm(RELEASE_STAGGER_MS); return }
      batch = undefined
      refreshCap()
      return
    }
    if (!deps.overCap()) return
    const id = pickHardCapRelease(deps.context())
    if (id === null || !deps.releaseCap(id)) { arm(CAP_RETRY_MS); return }
    holdReleasesFor(RELEASE_STAGGER_MS)
    refreshCap()
  }

  function pressure(band: PressureBand): void {
    const targets = band === 'normal' ? [] : pickPressureReleases(deps.context(), band)
    if (!batch && !targets.length) return
    cancel()
    if (!targets.length) { refreshCap(); return }
    batch = { band, targets: targets.map(id => deps.owners.capture(id)) }
    arm(0)
  }

  const unsubscribe = deps.viewStore.subscribe(() => holdReleasesFor(AUTO_RELEASE_SETTLE_MS))
  return { cancel, refreshCap, pressure, stop: () => { unsubscribe(); cancel() } }
}

export function startResidentPressureMonitor(deps: PressureMonitor) {
  let previous: PressureDecision | null = null
  let lastCapturedAt: number | undefined
  let normalSamples = 0
  let nextPollAt = 0
  let generation = 0
  let stopped = false
  let sampling = false
  let cancelPaint: (() => void) | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined

  const current = (owner: number): boolean =>
    !stopped && generation === owner && deps.armed() && shouldRunBackgroundPhase(document.visibilityState)

  const releases = createReleaseQueue(deps, () => current(generation))

  const observe = (memory: ChamberSystemMemory | undefined): void => {
    // settings.get can return the same sidecar snapshot for 30 s. Only its
    // capture identity can advance pressure strikes or prewarm recovery.
    if (memory?.capturedAt !== undefined && memory.capturedAt === lastCapturedAt) return
    const valid = memory && Number.isFinite(memory.capturedAt)
      && Number.isFinite(memory.availableBytes) && memory.availableBytes >= 0
      && Number.isFinite(memory.totalBytes) && memory.totalBytes > 0 && memory.availableBytes <= memory.totalBytes
    const freeRatio = valid ? memory.availableBytes / memory.totalBytes : null
    if (valid) lastCapturedAt = memory.capturedAt
    previous = classifyPressure({ freeRatio, previous, now: deps.now() })
    const normal = previous.band === 'normal' && previous.pendingBand === undefined
    deps.allowLayout(normal)
    normalSamples = normal && freeRatio !== null ? normalSamples + 1 : 0
    if (normalSamples >= 2) deps.resumePrewarm()
    releases.pressure(previous.band)
  }

  const poll = async (owner: number): Promise<void> => {
    if (!current(owner) || sampling) return
    sampling = true
    let memory: ChamberSystemMemory | undefined
    try {
      try {
        memory = await deps.read?.()
      } catch {
        // A sidecar restart can reject settings.get. Treat the gap just like
        // an unavailable sample so neither kind of streak spans the outage.
        memory = undefined
      }
      if (current(owner)) observe(memory)
    } finally {
      sampling = false
      // A read crossing a hidden phase cannot supply a strike in the next
      // phase. Only one IPC can be outstanding, even during rapid switches.
      if (current(owner)) nextPollAt = deps.now() + PRESSURE_POLL_MS
      schedule()
    }
  }

  function schedule(): void {
    const owner = generation
    if (!deps.read || !current(owner) || sampling) return
    const remaining = nextPollAt - deps.now()
    const sample = (): void => { void poll(owner) }
    if (remaining > 0) pollTimer = setTimeout(sample, remaining)
    else cancelPaint = afterNextPaint(sample)
  }

  const cancel = (): void => {
    generation += 1
    cancelPaint?.()
    cancelPaint = undefined
    clearTimeout(pollTimer)
    releases.cancel()
  }
  const unsubscribe = subscribeForegroundPhase(visible => {
    cancel()
    if (visible) {
      schedule()
      releases.refreshCap()
    }
  })
  schedule()
  releases.refreshCap()
  return {
    refreshCap: releases.refreshCap,
    stop() {
      stopped = true
      unsubscribe()
      cancel()
      releases.stop()
    },
  }
}
