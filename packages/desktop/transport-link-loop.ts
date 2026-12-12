/** Per-source heartbeat and failure checks share identity verification. Wake
 * waves stagger admission, and the manager bounds actual provider work. */
import {
  type TransportInstanceSpec,
  type TransportProbeEndpoint,
  type TransportProvider,
  type TransportStatusProjection,
  type TransportVerifyResult,
} from './transport-provider.ts'
import {
  classifyProbeFailure,
  reduceLinkHealth,
  type LinkHealthReduction,
  type LinkPolicy,
  type ProbeFailureClass,
} from './transport-health.ts'
import { describeError as describeTransportError } from './describe-error.ts'
import type { InstanceState } from './transport-instance-state.ts'
import { withProbeDeadline } from './transport-probe-deadline.ts'
import { ReadyProbeRequests, type VerifyReason } from './transport-ready-probes.ts'
import type { RecoveryAdmission } from './transport-recovery-admission.ts'

export interface LinkLoopDeps {
  emitStatus: (id: string, state: InstanceState) => void
  admission: RecoveryAdmission
  states: Map<string, InstanceState>
  instances: Map<string, TransportInstanceSpec>
  linkPolicy: LinkPolicy
  linkHealth: {
    applyLinkHealth: (
      id: string,
      state: InstanceState,
      event: Parameters<typeof reduceLinkHealth>[1],
    ) => LinkHealthReduction
    clearDownGrace: (state: InstanceState) => void
    probeBudgetFor: (spec: TransportInstanceSpec, provider: TransportProvider) => number
    readyProbeEndpoint: (
      spec: TransportInstanceSpec,
      provider: TransportProvider,
      state: InstanceState,
    ) => TransportProbeEndpoint | null
  }
  bus: { listeners: (event: string) => Function[] }
  isDisposed: () => boolean
  isCurrentState: (id: string, state: InstanceState) => boolean
  failTerminal: (
    id: string,
    state: InstanceState,
    failure: {
      message: string
      requiresUserAction?: boolean
      userActionKind?: InstanceState['userActionKind']
      retryableTerminal?: boolean
      hostArm?: InstanceState['hostArm']
    },
  ) => void
  scheduleReconnect: (id: string, state: InstanceState, reason: string) => void
  appendLogInternal: (state: InstanceState, level: 'info' | 'warn' | 'error', message: string) => void
  resolveProvider: (entry: { kind?: unknown; transport?: unknown }) => any
  doRandom: () => number
  doVerify: (
    spec: TransportInstanceSpec,
    endpoint: TransportProbeEndpoint,
    signal?: AbortSignal,
  ) => Promise<TransportVerifyResult>
  /** The INJECTED verifier only (undefined = none): the skip gate below must stay live. */
  verifyProbe?: (
    spec: TransportInstanceSpec,
    endpoint: TransportProbeEndpoint,
    signal?: AbortSignal,
  ) => Promise<TransportVerifyResult>
  warn: (message: string) => void
  readyVerifyIntervalMs: number
  readyVerifyMinIntervalMs: number
  /** True when the caller pinned the cadence explicitly (determinism seam). */
  explicitReadyVerifyInterval: boolean
  /** Manager's status projection (a function declaration, hoisted). */
  status: (id: string) => TransportStatusProjection | null
  linkBusy?: (id: string) => boolean
}

const WAKE_STAGGER_MS = 120

export function createLinkLoop(deps: LinkLoopDeps) {
  const {
    states,
    instances,
    linkPolicy,
    linkHealth,
    bus,
    isDisposed,
    isCurrentState,
    failTerminal,
    scheduleReconnect,
    appendLogInternal,
    resolveProvider,
    doRandom,
    doVerify,
    verifyProbe,
    warn,
    readyVerifyIntervalMs,
    readyVerifyMinIntervalMs,
    status,
    linkBusy,
    explicitReadyVerifyInterval,
  } = deps
  const { applyLinkHealth, clearDownGrace, probeBudgetFor, readyProbeEndpoint } = linkHealth
  const reverifyTimers = new Map<
    string,
    { state: InstanceState; epoch: number; timer: ReturnType<typeof setTimeout> }
  >()
  /** Keep phase ready (and in-flight work alive) for a bounded grace after down.
   *  EVERY down edge restarts the window (a link that recovered to `suspect` and
   *  fell back to down got its first window cut short otherwise). New requests and
   *  new subscriptions fail fast via the projection; the transport reconnect only
   *  takes ownership when the window expires. An in-flight probe may extend the
   *  timer, but never past `downGraceDeadlineAt`. */
  function armDownGrace(id: string, state: InstanceState, reason: string): void {
    clearDownGrace(state)
    const spec = instances.get(id)
    const budgetMs = spec === undefined ? linkPolicy.probeTimeoutMs : probeBudgetFor(spec, resolveProvider(spec))
    state.downGraceDeadlineAt = Date.now() + linkPolicy.downGraceMs + budgetMs
    const expire = (): void => {
      state.downGraceTimer = null
      if (!isCurrentState(id, state) || state.phase !== 'ready' || state.link.health !== 'down') return
      // Read the deadline from the state (the single record of this window), so a
      // cleared/re-armed grace can never be extended by a stale closure.
      if (state.verifyInFlight && Date.now() < state.downGraceDeadlineAt) {
        state.downGraceTimer = setTimeout(expire, 1_000)
        state.downGraceTimer.unref?.()
        return
      }
      scheduleReconnect(id, state, `link remained down after grace: ${reason}`)
    }
    state.downGraceTimer = setTimeout(expire, linkPolicy.downGraceMs)
    state.downGraceTimer.unref?.()
  }

  /**
   * Stable vs watch-window heartbeat. Right after a ready edge or a health
   * transition, a relay/NAT is most likely to have dropped state, so the link is
   * sampled every 10s for two minutes; once it has been quiet-and-healthy for
   * longer, the 30s heartbeat is enough. 30s (not 60s) is deliberate: with zero
   * traffic the heartbeat is the ONLY half-open detector (design 27 §6.19).
   */
  function heartbeatCadence(state: InstanceState): number {
    const sinceEvent = Date.now() - state.lastLinkEventAt
    const inWatch = sinceEvent >= 0 && sinceEvent < linkPolicy.watchWindowMs
    // An EXPLICIT readyVerifyIntervalMs pins one cadence (the determinism seam the
    // transport tests drive): the two-tier window is a production default only, so a
    // test that says "probe every 40ms" is never overridden by the watch tier.
    if (!inWatch || explicitReadyVerifyInterval) return readyVerifyIntervalMs
    return linkPolicy.watchProbeIntervalMs
  }

  function armReadyVerify(id: string, state: InstanceState, delayMs?: number): void {
    if (isDisposed() || !isCurrentState(id, state) || state.phase !== 'ready') return
    if (state.readyProbeTimer !== null) return
    const spec = instances.get(id)
    if (spec === undefined) return
    const providerForSpec = resolveProvider(spec)
    // Only targets with a REAL identity verifier get a heartbeat.
    if (verifyProbe === undefined && providerForSpec.verifyUp === undefined) return
    // The healthy cadence arrives either implicit (undefined) or as the reducer's
    // stable value; both keep the jitter. Failure-driven cadences never get it.
    const healthyCadence = delayMs === undefined || delayMs === linkPolicy.healthyProbeIntervalMs
    const effectiveDelay =
      delayMs ?? (state.link.health === 'healthy' ? heartbeatCadence(state) : linkPolicy.suspectProbeIntervalMs)
    // Jitter belongs to the HEALTHY heartbeat only (spread N instances across the
    // minute). The failure-driven cadences are already the anti-storm mechanism;
    // jittering a 2s/10s re-probe would only blur the table's values.
    const jitter =
      healthyCadence && effectiveDelay >= 10_000 ? Math.floor((doRandom() - 0.5) * effectiveDelay * 0.2) : 0
    const timer = setTimeout(
      () => {
        if (state.readyProbeTimer !== timer) return
        state.readyProbeTimer = null
        void requestVerify(id, state, 'periodic')
      },
      Math.max(1, effectiveDelay + jitter),
    )
    timer.unref?.()
    state.readyProbeTimer = timer
  }

  /** A completed physical probe owns the next sampling interval. Reusing a
   * recent proof never comes through this path and cannot defer a heartbeat. */
  function rescheduleVerify(id: string, state: InstanceState, delayMs?: number): void {
    if (state.readyProbeTimer !== null) clearTimeout(state.readyProbeTimer)
    state.readyProbeTimer = null
    armReadyVerify(id, state, delayMs)
  }

  /**
   * One ready-state identity re-verification — shared by the periodic heartbeat
   * and reverify(). Runs the SAME verifyUp seam as the connect-time check, so a
   * gateway 401 re-logs in once with the stored password and a revoked session
   * self-heals; failures classify exactly like connect-time (terminal → failTerminal
   * with the provider-refined class: 'instance-auth' for a remote dsh browser-auth
   * 401, 'endpoint' for version/non-dsh and for gateway targets; transient →
   * scheduleReconnect). A transition or registry change while in flight drops the
   * result.
   */
  const requests = new ReadyProbeRequests()
  function requestVerify(id: string, state: InstanceState, reason: VerifyReason): Promise<void> {
    if (isDisposed() || !isCurrentState(id, state) || state.phase !== 'ready') return Promise.resolve()
    return requests.request(
      id,
      state,
      reason,
      readyVerifyMinIntervalMs,
      deps.admission,
      (source, publish) => verifyReadyTransport(id, state, source, publish),
      at => {
        if (at <= (state.recoveryVerifiedAt ?? 0)) return
        state.recoveryVerifiedAt = at
        deps.emitStatus(id, state)
      },
    )
  }

  async function verifyReadyTransport(
    id: string,
    state: InstanceState,
    source: VerifyReason,
    publish: () => boolean,
  ): Promise<void> {
    if (isDisposed() || !isCurrentState(id, state) || state.phase !== 'ready') return
    // ONLY user reverifies are quiet-windowed. Resume/online must be able to force
    // the first probe after a network change; otherwise a ready-but-half-open
    // tunnel waits for the next heartbeat tick.
    if (source === 'user' && state.lastVerifyAt !== 0 && Date.now() - state.lastVerifyAt < readyVerifyMinIntervalMs) {
      armReadyVerify(id, state)
      return
    }
    const spec = instances.get(id)
    if (spec === undefined) return
    const providerForSpec = resolveProvider(spec)
    // Same real-verifier gate: a target with nothing to re-check must not run the
    // trivial passthrough probe and emit a spurious 'verified'.
    if (verifyProbe === undefined && providerForSpec.verifyUp === undefined) return
    const endpoint = readyProbeEndpoint(spec, providerForSpec, state)
    if (endpoint === null) {
      // Defensive: a READY transport always has a probeable endpoint. Warn loud and
      // re-arm so this silent return never kills the periodic chain.
      warn(`transport-manager: ready-state probe skipped for ${id}: no probeable endpoint while ready`)
      if (state.readyProbeTimer === null) armReadyVerify(id, state)
      return
    }
    const epoch = state.tunnelEpoch
    // The deadline covers the full provider flow, including a Gateway login and re-probe.
    const probeBudgetMs = probeBudgetFor(spec, providerForSpec)
    state.verifyInFlight = true
    // The probe is cancellable: the deadline aborts it (instead of leaving an orphan
    // request that could still rotate a gateway session), and so does a disconnect.
    const probeAbort = new AbortController()
    state.probeAbort = probeAbort
    let verification: TransportVerifyResult
    try {
      verification = await withProbeDeadline(doVerify(spec, endpoint, probeAbort.signal), probeBudgetMs, () => {
        probeAbort.abort()
      })
    } catch (verifyError) {
      // A throwing verifier is a transient NETWORK failure, never a crash.
      warn(`transport-manager: ready-state endpoint verification threw: ${describeTransportError(verifyError)}`)
      verification = { ok: false, detail: 'ready-state endpoint verification failed', failureKind: 'network' }
    } finally {
      state.verifyInFlight = false
      if (state.probeAbort === probeAbort) state.probeAbort = null
    }
    // The machine may have moved while in flight — drop the stale result.
    if (isDisposed() || !isCurrentState(id, state) || state.phase !== 'ready' || epoch !== state.tunnelEpoch) return
    if (verification.superseded === true) {
      if (state.readyProbeTimer === null) armReadyVerify(id, state)
      return
    }
    const completedAt = Date.now()
    state.lastVerifyAt = completedAt
    if (verification.ok) {
      const before = state.link
      requests.proved(state, completedAt)
      const forced = publish()
      if (forced) state.recoveryVerifiedAt = Math.max(completedAt, (state.recoveryVerifiedAt ?? 0) + 1)
      applyLinkHealth(id, state, { kind: 'probe-ok', at: completedAt })
      // A parked WebView also needs a fresh proof when the sidecar never went down.
      // The health reducer already published a changed health/reason.
      if (forced && before.health === state.link.health && before.reason === state.link.reason)
        deps.emitStatus(id, state)
      clearDownGrace(state)
      rescheduleVerify(id, state)
      // A successful probe is the only moment a session may have rotated inside
      // verifyUp (401 → re-login): surface it so the proxy can re-register.
      for (const listener of bus.listeners('verified')) {
        try {
          listener(id)
        } catch (listenerError) {
          warn(`transport-manager verified listener threw: ${describeTransportError(listenerError)}`)
        }
      }
      return
    }
    requests.invalidateProof(state)
    const reason = verification.detail ?? 'the endpoint is not a dsh instance'
    // Providers should set failureKind explicitly. For older/custom providers the
    // fallback reads the verdict AND the status inside `detail` ("HTTP 404"), so it
    // can yield protocol just as well as network — a terminal-looking answer ends
    // the transport instead of counting toward link loss.
    const statusMatch = /\bHTTP (\d{3})\b/i.exec(verification.detail ?? '')
    const fallbackClass = classifyProbeFailure({
      ...(statusMatch === null ? {} : { statusCode: Number(statusMatch[1]) }),
      terminal: verification.terminal === true,
    })
    const failureClass: ProbeFailureClass = verification.failureKind ?? fallbackClass
    if (verification.terminal === true || failureClass === 'protocol') {
      // Same refinement as the connect-time path (transport-manager): a remote dsh behind
      // its browser-auth gate answers HTTP 401 (failureKind 'auth') — 'instance-auth', whose
      // repair surface is a Gateway deployment. Version/non-dsh stays 'endpoint', and a
      // gateway target's 401/403 stays 'endpoint' (its UI hint is selected by spec.kind).
      const userActionKind = spec.kind === 'dsh' && failureClass === 'auth' ? 'instance-auth' : 'endpoint'
      failTerminal(id, state, {
        message: reason,
        userActionKind,
        retryableTerminal: verification.terminalRetryable === true,
        hostArm: verification.hostArm ?? null,
      })
      return
    }
    // Our own bulk upload owns the tunnel's single TCP: a probe timeout inside
    // that window proves congestion, not link death. Re-probe without counting,
    // so a 20MB@2Mbps upload cannot fast-fail and tear down its own transport.
    if (failureClass === 'network' && linkBusy?.(id) === true) {
      appendLogInternal(
        state,
        'info',
        `probe failed while a bulk upload owns the link; not counted as link loss (${reason})`,
      )
      rescheduleVerify(id, state, linkPolicy.suspectProbeIntervalMs)
      return
    }
    const reduction = applyLinkHealth(id, state, {
      kind: 'probe-failure',
      at: completedAt,
      failureClass,
      reason,
    })
    if (reduction.becameDown) {
      // Keep ready for the bounded grace: the proxy fast-fails NEW requests and
      // subscriptions through the health projection while in-flight uploads and
      // streams finish. Keep probing, or a link that recovers inside the grace
      // would still be torn down blindly at expiry. The pending healthy timer (an
      // on-demand probe may have run with it armed) must be replaced, never left
      // to swallow the grace cadence.
      armDownGrace(id, state, `ready-state verification down: ${reason}`)
      rescheduleVerify(id, state, linkPolicy.suspectProbeIntervalMs)
      return
    }
    // Suspect/reachable failures keep the tunnel and re-probe on the reducer's
    // cadence. They must never revoke in-flight traffic. An on-demand probe may
    // have run while the healthy periodic timer was still armed: replace that timer
    // with the short suspect cadence instead of waiting out the old window.
    rescheduleVerify(id, state, reduction.nextProbeDelayMs ?? undefined)
  }

  const pendingOnlineReverify = new Set<string>()
  let onlineWaveTimer: ReturnType<typeof setTimeout> | null = null

  function scheduleWave(ids: Iterable<string>, source: 'resume' | 'online'): void {
    let slot = 0
    for (const id of deps.admission.ordered(ids)) {
      const state = states.get(id)
      if (state?.phase !== 'ready') continue
      const delay = slot++ * WAKE_STAGGER_MS
      const pending = reverifyTimers.get(id)
      const epoch = state.tunnelEpoch
      if (delay === 0) {
        clearTimeout(pending?.timer)
        reverifyTimers.delete(id)
        void requestVerify(id, state, source)
      } else if (pending?.state !== state || pending.epoch !== epoch) {
        clearTimeout(pending?.timer)
        const timer = setTimeout(() => {
          reverifyTimers.delete(id)
          if (!isDisposed() && isCurrentState(id, state) && state.tunnelEpoch === epoch)
            void requestVerify(id, state, source)
        }, delay)
        timer.unref?.()
        reverifyTimers.set(id, { state, epoch, timer })
      }
    }
  }

  function flushOnlineWave(): void {
    onlineWaveTimer = null
    scheduleWave(pendingOnlineReverify, 'online')
    pendingOnlineReverify.clear()
  }

  function cancelOnlineWave(): void {
    pendingOnlineReverify.clear()
    if (onlineWaveTimer !== null) clearTimeout(onlineWaveTimer)
    onlineWaveTimer = null
  }

  const lastFailureProbeAt = new Map<string, number>()

  /**
   * Fresh evidence from a REAL forwarded request that never got an HTTP answer
   * (socket error / proxy timeout): force ONE identity probe now instead of
   * waiting for the next heartbeat. Deliberately conservative:
   * - only while the link is still `healthy` (suspect/down already has a cadence);
   * - not while our own bulk upload owns the tunnel (congestion, not death);
   * - no overlap with an in-flight probe, and at most one per
   *   `failureProbeMinIntervalMs` (a burst of failed requests is one event).
   */
  function notifyLinkFailure(id: string): void {
    const state = states.get(id)
    if (state === undefined || state.phase !== 'ready') return
    if (state.link.health !== 'healthy') return
    if (linkBusy?.(id) === true) return
    if (state.verifyInFlight) {
      // The in-flight probe is about to produce a fresher verdict than this
      // request-level observation (it succeeds ⇒ the link is up now and the failed
      // request was a host-level problem; it fails ⇒ the cadence already owns the
      // verdict). Queueing another forced probe here would double every probe under
      // a burst and defeat the throttle.
      return
    }
    const now = Date.now()
    if (!Number.isFinite(now)) return
    if (now - (lastFailureProbeAt.get(id) ?? 0) < linkPolicy.failureProbeMinIntervalMs) return
    lastFailureProbeAt.set(id, now)
    void requestVerify(id, state, 'failure')
  }

  /** Public on-demand ready-state re-verification (desktop_ssh_reverify): one
   *  immediate identity probe for the instance the user is about to act on, so a
   *  dead session/endpoint flips within one round-trip. No-op unless ready. */
  function reverify(id: string, reason: 'user' | 'resume' | 'online' = 'user'): TransportStatusProjection | null {
    const state = states.get(id)
    if (state === undefined) return status(id)
    if (reason === 'online') {
      pendingOnlineReverify.add(id)
      if (onlineWaveTimer === null) {
        onlineWaveTimer = setTimeout(flushOnlineWave, 0)
        onlineWaveTimer.unref?.()
      }
      return status(id)
    }
    void requestVerify(id, state, reason)
    return status(id)
  }

  /** Re-probe every READY remote after an OS/network wake. Suspect/down included;
   *  a healthy link is also probed so a ready-but-half-open tunnel cannot wait
   *  for the next heartbeat tick. Error/degraded instances are handled by connect(). */
  function reverifyAll(): void {
    scheduleWave(instances.keys(), 'resume')
  }

  function cancelReverify(): void {
    for (const { timer } of reverifyTimers.values()) clearTimeout(timer)
    reverifyTimers.clear()
  }

  return {
    armDownGrace,
    heartbeatCadence,
    armReadyVerify,
    flushOnlineWave,
    cancelOnlineWave,
    verifyForeground: (id: string, state: InstanceState) => requestVerify(id, state, 'foreground'),
    notifyLinkFailure,
    reverify,
    reverifyAll,
    cancelReverify,
    lastFailureProbeAt,
  }
}
