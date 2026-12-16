/** Visible renderer frame-scheduling probe for the Electron shell.
 *
 * A responsive IPC/JS context can coexist with a stopped animation loop. The
 * main process therefore samples a page-owned rAF heartbeat while the window
 * is focused and visible. One frame per second is enough to prove scheduling
 * without adding another 60/120 Hz callback to the renderer's hot path.
 * This is evidence of rAF scheduling, not a claim that pixels were composited.
 */

export const RENDERER_FRAME_PROGRESS_SCRIPT = `
(function () {
  if (document.visibilityState !== 'visible') return null;
  var name = '__dshChamberFrameProgress';
  function arm(state) {
    if (state.armed) return;
    state.armed = true;
    requestAnimationFrame(function () { frame(state); });
  }
  function frame(state) {
    // Acceptance injection (cross-shell harness): an armed 'frame-stop' fault
    // stops the loop for real, which is what the probe must observe.
    var injected = window.__dshChamberInjection;
    if (injected && typeof injected.armed === 'function'
        && injected.armed().indexOf('frame-stop') !== -1) return;
    state.frames += 1;
    // Hidden is a gap, not a fault: check BEFORE re-arming, so a hidden document
    // holds no setTimeout→rAF chain. The next probe injection on a visible
    // document re-arms the dropped loop through arm().
    if (document.visibilityState !== 'visible') { state.armed = false; return; }
    setTimeout(function () {
      if (document.visibilityState !== 'visible') { state.armed = false; return; }
      requestAnimationFrame(function () { frame(state); });
    }, 1000);
  }
  var state = window[name];
  if (!state) {
    state = { frames: 0, armed: false };
    Object.defineProperty(window, name, { value: state });
  }
  arm(state);
  return state.frames;
})()
`

/**
 * Timed variant of the probe script: same frame counter, but returns
 * { frames, executedAtMs } so RendererProbeTiming can discount a slow return leg.
 * Main migration swaps to this script and parses the object reply.
 */
export const RENDERER_FRAME_PROGRESS_TIMED_SCRIPT = RENDERER_FRAME_PROGRESS_SCRIPT.replace(
  '  return state.frames;\n})()\n',
  '  var executedAtMs = null;\n  try { var now = Date.now(); if (Number.isFinite(now)) executedAtMs = now; } catch (_) {}\n  return { frames: state.frames, executedAtMs: executedAtMs };\n})()\n',
)

export const RENDERER_FRAME_PROBE_INTERVAL_MS = 5_000
export const RENDERER_FRAME_PROBE_TIMEOUT_MS = 3_000
export const RENDERER_FRAME_MAX_STRIKES = 3
/** Main-process round trip above which the renderer's JS thread is input-blocked
 *  (a long task can delay the probe while rAF still advances). Locked to
 *  tables.ladders.delivery.scheduleProbe.inputBlockRttMs by the ladder parity gate. */
export const RENDERER_INPUT_BLOCK_RTT_MS = 1_000

/** Strike counters exposed to the renderer: the page cannot see a stopped rAF
 *  loop or its own input-blocked JS thread, the main-process probe can. Evidence
 *  only - the shell's own bounded reload remains the acting path. */
export interface RendererFrameObservation {
  readonly scheduleStrikes: number
  readonly inputBlockStrikes: number
}

export type RendererFrameAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'probe'; readonly id: number }
  | { readonly kind: 'input-block'; readonly rttMs: number }
  | { readonly kind: 'reload' }

/** Monotonic + wall clock sample used to judge one probe round trip. */
export interface RendererProbeClock {
  readonly uptimeMs: number
  readonly wallMs: number
}

/** Probe timing result: total round trip and whether only the return leg exceeded budget. */
export interface RendererProbeTimingSample {
  readonly rttMs: number
  readonly slowReturn: boolean
}

/**
 * Align with Swift RendererProbeTiming: only discount a slow sample when both wall-clock
 * anchors put JS execution inside budget and the return leg alone exceeded it. A clock
 * correction, bad stamp or missing timestamp can never turn a fast reply into a slow one.
 */
export class RendererProbeTiming {
  private readonly started: number
  private readonly sent: number

  constructor(now: RendererProbeClock = { uptimeMs: performance.now(), wallMs: Date.now() }) {
    this.started = now.uptimeMs
    this.sent = Math.floor(now.wallMs)
  }

  /**
   * @param executedAtMs - Page Date.now() timestamp at JS evaluation (ms), or null when hidden.
   * @param now - Monotonic and wall clock at reply handling.
   * @returns Total rtt and slow-return classification.
   */
  sample(
    executedAtMs: number | null | undefined,
    now: RendererProbeClock = { uptimeMs: performance.now(), wallMs: Date.now() },
  ): RendererProbeTimingSample {
    const rttMs = now.uptimeMs - this.started
    const budget = RENDERER_INPUT_BLOCK_RTT_MS
    if (
      !(rttMs > budget) ||
      executedAtMs === null ||
      executedAtMs === undefined ||
      !Number.isFinite(executedAtMs) ||
      executedAtMs < this.sent ||
      executedAtMs > now.wallMs
    ) {
      return { rttMs, slowReturn: false }
    }
    const returnTimeMs = Math.min(now.wallMs - executedAtMs, rttMs - (executedAtMs - this.sent))
    return { rttMs, slowReturn: returnTimeMs > budget && rttMs - returnTimeMs <= budget }
  }
}

/**
 * The rtt passed to RendererFrameWatchdog.succeeded: Swift passes nil for a slow-return-only
 * sample so the slow return leg does not count as an input-block strike.
 * @param sample - Result from RendererProbeTiming.sample.
 * @returns Measured rtt, or undefined when only the return leg was slow.
 */
export function watchdogRttForSample(sample: RendererProbeTimingSample): number | undefined {
  return sample.slowReturn ? undefined : sample.rttMs
}

/** One probe belongs to one navigation; late answers can never clear a strike. */
export class RendererFrameWatchdog {
  private nextId = 0
  private active: { id: number; startedAt: number } | null = null
  private lastProbeAt: number | null = null
  private lastFrameCount: number | null = null
  private strikes = 0
  private inputBlockStrikes = 0
  private lastEmitted = '0:0'

  /** Fired on every strike-counter change (including clears). */
  onChange: ((observation: RendererFrameObservation) => void) | null = null

  private emitChange(): void {
    const key = this.strikes + ':' + this.inputBlockStrikes
    if (key === this.lastEmitted) return
    this.lastEmitted = key
    this.onChange?.({ scheduleStrikes: this.strikes, inputBlockStrikes: this.inputBlockStrikes })
  }

  reset(): void {
    this.active = null
    this.lastProbeAt = null
    this.lastFrameCount = null
    this.strikes = 0
    this.inputBlockStrikes = 0
    this.emitChange()
  }

  tick(now: number): RendererFrameAction {
    if (this.active !== null) {
      if (now - this.active.startedAt < RENDERER_FRAME_PROBE_TIMEOUT_MS) return { kind: 'none' }
      return this.failed(this.active.id)
    }
    if (this.lastProbeAt !== null && now - this.lastProbeAt < RENDERER_FRAME_PROBE_INTERVAL_MS) {
      return { kind: 'none' }
    }
    const id = ++this.nextId
    this.active = { id, startedAt: now }
    this.lastProbeAt = now
    return { kind: 'probe', id }
  }

  succeeded(id: number, frameCount: number, rttMs?: number): RendererFrameAction {
    if (this.active?.id !== id) return { kind: 'none' }
    this.active = null
    // Frame progress is valid evidence even when the round trip was slow: record it
    // before finishProbe so a later healthy probe cannot turn it into a frame strike.
    const progressed = this.lastFrameCount === null || frameCount > this.lastFrameCount
    this.lastFrameCount = frameCount
    return this.finishProbe(progressed, rttMs)
  }

  failed(id: number): RendererFrameAction {
    if (this.active?.id !== id) return { kind: 'none' }
    this.active = null
    return this.finishProbe(false, undefined)
  }

  /**
   * Each probe advances both streaks exactly once (Swift RendererHangWatchdog.finishProbe):
   * progress breaks a frame stall even on a slow reply; a slow reply advances the
   * input-block streak; a timeout (no rtt) breaks the slow-reply streak but counts as a
   * frame-progress strike.
   */
  private finishProbe(progressed: boolean, rttMs: number | undefined): RendererFrameAction {
    const slow = rttMs !== undefined && rttMs > RENDERER_INPUT_BLOCK_RTT_MS ? rttMs : undefined
    this.strikes = progressed ? 0 : this.strikes + 1
    this.inputBlockStrikes = slow === undefined ? 0 : this.inputBlockStrikes + 1
    if (this.strikes >= RENDERER_FRAME_MAX_STRIKES || this.inputBlockStrikes >= RENDERER_FRAME_MAX_STRIKES) {
      this.reset()
      return { kind: 'reload' }
    }
    this.emitChange()
    return slow === undefined ? { kind: 'none' } : { kind: 'input-block', rttMs: slow }
  }

  /** A document declared hidden; only the current probe may suspend judgment. */
  suspended(id: number): void {
    if (this.active?.id === id) this.reset()
  }
}
