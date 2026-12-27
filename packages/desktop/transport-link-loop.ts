/** Per-source heartbeat and failure checks share identity verification. Wake
 * waves stagger admission, and the manager bounds actual provider work. */
import { type TransportVerifyResult } from './transport-provider.ts'
import { classifyProbeFailure, type ProbeFailureClass } from './transport-health.ts'
import type { createLinkHealth } from './transport-link-health.ts'
import type { InstanceState } from './transport-instance-state.ts'
import { verifyWithDeadline } from './transport-probe-deadline.ts'
import { ReadyProbeRequests, type VerifyReason } from './transport-ready-probes.ts'
import { createLinkSchedule, type LinkScheduleDeps } from './transport-link-schedule.ts'

export interface LinkLoopDeps extends LinkScheduleDeps {
  emitStatus: (id: string, state: InstanceState) => void
  linkHealth: Pick<
    ReturnType<typeof createLinkHealth>,
    'applyLinkHealth' | 'clearDownGrace' | 'probeBudgetFor' | 'readyProbeEndpoint'
  >
  emitVerified: (id: string, stillReady: () => boolean) => void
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
  appendLogInternal: (state: InstanceState, level: 'info' | 'warn' | 'error', message: string) => void
  warn: (message: string) => void
  readyVerifyMinIntervalMs: number
  linkBusy?: (id: string) => boolean
}

export function createLinkLoop(deps: LinkLoopDeps) {
  const {
    states,
    instances,
    linkPolicy,
    linkHealth,
    emitVerified,
    isDisposed,
    isCurrentState,
    failTerminal,
    appendLogInternal,
    resolveProvider,
    verifyProbe,
    warn,
    readyVerifyMinIntervalMs,
    linkBusy,
  } = deps
  const { applyLinkHealth, clearDownGrace, probeBudgetFor, readyProbeEndpoint } = linkHealth

  const { armDownGrace, armReadyVerify, rescheduleVerify, ...schedule } = createLinkSchedule(deps, requestVerify)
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
    const verify = verifyProbe ?? providerForSpec.verifyUp
    if (!verify) return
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
    // The probe is cancellable: the deadline aborts it (instead of leaving an orphan
    // request that could still rotate a gateway session), and so does a disconnect.
    const probeAbort = new AbortController()
    state.probeAbort = probeAbort
    let verification: TransportVerifyResult | null
    try {
      verification = await verifyWithDeadline(
        signal => verify(spec, endpoint, signal),
        probeBudgetMs,
        probeAbort.signal,
        warn,
      )
    } finally {
      if (state.probeAbort === probeAbort) state.probeAbort = null
    }
    // Awaiting the provider and notifying subscribers can both retire this attempt.
    const stillReady = () =>
      !isDisposed() && isCurrentState(id, state) && state.phase === 'ready' && epoch === state.tunnelEpoch
    if (!verification || !stillReady()) return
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
      if (!stillReady()) return
      // A parked WebView also needs a fresh proof when the sidecar never went down.
      // The health reducer already published a changed health/reason.
      if (forced && before.health === state.link.health && before.reason === state.link.reason)
        deps.emitStatus(id, state)
      if (!stillReady()) return
      clearDownGrace(state)
      rescheduleVerify(id, state)
      // A successful probe is the only moment a session may have rotated inside
      // verifyUp (401 → re-login): surface it so the proxy can re-register.
      emitVerified(id, stillReady)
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
    if (!stillReady()) return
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
    if (state.probeAbort !== null) {
      // The in-flight probe is about to produce a fresher verdict than this
      // request-level observation (it succeeds ⇒ the link is up now and the failed
      // request was a host-level problem; it fails ⇒ the cadence already owns the
      // verdict). Queueing another forced probe here would double every probe under
      // a burst and defeat the throttle.
      return
    }

    if (requests.admitFailure(state, linkPolicy.failureProbeMinIntervalMs)) void requestVerify(id, state, 'failure')
  }

  return {
    ...schedule,
    armReadyVerify,
    verifyForeground: (id: string, state: InstanceState) => requestVerify(id, state, 'foreground'),
    notifyLinkFailure,
  }
}
