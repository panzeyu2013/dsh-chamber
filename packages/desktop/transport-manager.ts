/**
 * Generic transport runtime: source-agnostic half of the connection manager.
 * Instances carry orthogonal kind/transport; this module owns the generic
 * lifecycle: atomic persisted registry, phase machine (idle/connecting/ready/
 * degraded/error), readiness (listener and endpoint checks), and injectable
 * provider/spawn/probe/allocator/RNG seams. The transport URL never leaves raw.
 * - terminal failures set requiresUserAction and are not auto-retried by default;
 *   the sole exception is a provider-declared terminalRetryable verdict, which gets
 *   the bounded terminal re-check cadence (see armTerminalRetry).
 */

import {
  jitteredBackoffMs,
  slowRetryDelayMs,
  terminalRetryDelayMs,
  TERMINAL_RETRY_BASE_MS,
  TERMINAL_RETRY_MAX_MS,
} from './transport-retry-timing.ts'
import { createStatusProjection } from './transport-status.ts'
import { TransportRecoveryDemand, type RecoveryHint } from './transport-recovery-demand.ts'
import { RecoveryAdmission } from './transport-recovery-admission.ts'
import { TransportConnectionAdmission } from './transport-connection-admission.ts'
import { prepareConnectEndpoint } from './transport-connect-endpoint.ts'
import { createTransportRegistry } from './transport-registry.ts'
import type { IntentWriteResult } from './connection-intent.ts'
import { createLinkHealth } from './transport-link-health.ts'
import { createLinkLoop } from './transport-link-loop.ts'
import type { InstanceState } from './transport-instance-state.ts'
import { TransportHostKeyProof } from './transport-host-key-proof.ts'
import type { HostKeyGuard } from './host-key.ts'
import { createTransportEvents } from './transport-events.ts'
import { spawn } from 'node:child_process'
import { stopTransportChild } from './transport-child-shutdown.ts'
import { type HostIdentityFixedArmRole } from './transport-provider.ts'
import { dirname } from 'node:path'
import { describeError } from './describe-error.ts'
import { atomicWritePrivateFileNoFollow, ensurePrivateDirectoryNoFollow } from './control-plane-module.ts'
import { findFreeEphemeralPort } from './free-port.ts'
import { INITIAL_LINK_HEALTH, LINK_POLICY, type LinkPolicy } from './transport-health.ts'
import type {
  SpawnedProcess,
  TransportInstanceSpec,
  TransportLogEntry,
  TransportPhase,
  TransportProvider,
  TransportStatusProjection,
  TransportVerifyResult,
} from './transport-provider.ts'

import type { TransportManager, TransportManagerDeps } from './transport-manager-contract.ts'
import { clearReconnect, createInstanceState, appendLogInternal } from './transport-state.ts'
import { createTransportExec } from './transport-exec.ts'
import { createTunnelLauncher } from './transport-tunnel.ts'
import {
  checkReadiness,
  READY_TIMEOUT_MS,
  AUTH_READY_TIMEOUT_MS,
  PROBE_INTERVAL_MS,
  VERIFY_BUDGET_CUSHION_MS,
  connectVerifyBudgetMs,
} from './transport-readiness.ts'

export type {
  TransportManagerOptions,
  TransportManager,
  TransportManagerDeps,
  StatusChangedListener,
} from './transport-manager-contract.ts'
export { RING_BUFFER_LIMIT, RING_LOG_MESSAGE_MAX_CHARS } from './transport-log.ts'
export {
  READY_TIMEOUT_MS,
  AUTH_READY_TIMEOUT_MS,
  PROBE_INTERVAL_MS,
  VERIFY_BUDGET_CUSHION_MS,
  connectVerifyBudgetMs,
  PROBE_ATTEMPT_TIMEOUT_MS,
} from './transport-readiness.ts'
export {
  jitteredBackoffMs,
  slowRetryDelayMs,
  terminalRetryDelayMs,
  TERMINAL_RETRY_BASE_MS,
  TERMINAL_RETRY_MAX_MS,
} from './transport-retry-timing.ts'
export type { SaveInstancesProvenance } from './transport-registry.ts'
export { INSTANCE_ID_PATTERN } from './transport-provider.ts'

/** Fast reconnect attempts before the machine lands on error. */
export const MAX_RETRY_ATTEMPTS = 5

/** Reconnect backoff floor. */
export const RETRY_BASE_MS = 1_000

/** Reconnect backoff ceiling. */
export const RETRY_MAX_MS = 30_000

/** After fast retries are exhausted, one slower attempt stays armed for transient
 * failures. Provider-declared terminal rechecks have their own cadence.
 * Explicit connect/disconnect cancels either pending retry. */
export const SLOW_RETRY_MS = 60_000
const RECENT_DROP_RETRY_MS = 12_000
const RECENT_DROP_WINDOW_MS = 90_000

/** Quiet window between a completed re-verification and a USER-INITIATED
 *  reverify(): the periodic cadence is the authority, rapid clicks must not pile
 *  probes onto one instance. */
export const READY_VERIFY_MIN_INTERVAL_MS = 10_000

/** SIGTERM → SIGKILL grace when stopping a child. Kept short so app quit is
 *  fast: tunnel teardown has no consistency cost before the deterministic KILL. */
export const DISCONNECT_GRACE_MS = 1_000

/** Registry persistence is committed before the push: a synchronous
 *  BrowserWindow/navigation race is a delivery miss, never a failed save;
 *  callers log and rely on the next pull. */
export function attemptCommittedRegistryPush(push: () => void): { sent: true } | { sent: false; error: string } {
  try {
    push()
    return { sent: true }
  } catch (error) {
    return { sent: false, error: describeError(error) }
  }
}

/**
 * Replace provider-owned credentials without leaving a live transport bound to
 * the previous value. The writer is write-through: on a throw its old in-memory
 * value stays authoritative and the transport is restored under it.
 *
 * `belongsTo` answers "is the LIVE transport the consumer of this credential?":
 * ssh passwords match the SSH TRANSPORT, gateway tokens the GATEWAY TARGET (a
 * dsh target never consumes a token). A kind/transport switch leaves the
 * replacement provider's live transport alone.
 */
export function commitTransportCredentialUpdate(
  transport: Pick<TransportManager, 'status' | 'disconnect' | 'connect'>,
  id: string,
  belongsTo: (status: TransportStatusProjection) => boolean,
  commit: () => void,
): void {
  const previousStatus = transport.status(id)
  const applicable = previousStatus !== null && belongsTo(previousStatus)
  const shouldReconnect = applicable && previousStatus.phase !== 'idle'
  // An exec may run while the transport is idle: it still belongs to the old
  // credential generation and must be stopped before a clear/write.
  if (applicable) transport.disconnect(id)
  try {
    commit()
  } catch (error) {
    // A failed write-through commit leaves the previous value live; restore it.
    if (shouldReconnect) transport.connect(id)
    throw error
  }
  if (shouldReconnect) transport.connect(id)
}

/** Error that may carry a machine-readable code. */
interface CodedError extends Error {
  code?: string
}

/** Persist the registry through the control-plane private-file primitive:
 *  random O_EXCL temp + 0600 + fsync + rename + parent fsync, refusing a planted
 *  symlink / multi-link leaf fail-closed; all writes serialize through
 *  saveInstances, and the rollback path rewrites the previous roster. */
function writeFileAtomic(filePath: string, text: string): void {
  ensurePrivateDirectoryNoFollow(dirname(filePath), 0o700)
  atomicWritePrivateFileNoFollow(filePath, text, { mode: 0o600 })
}

/** Create the transport runtime for one provider: the provider owns source-
 *  specific validation/argv/classification/exec, everything else is generic. */
export function createTransportManager({
  provider,
  providers,
  spawnFn,
  portProbe,
  verifyProbe,
  allocatePort,
  random,
  instancesFile,
  logger,
  options = {},
  hostKey,
  connectionAdmission,
  verificationAdmission,
  registrationEpoch,
  sshOrphanStateDir,
  connectionIntent,
  canAttempt,
}: TransportManagerDeps): TransportManager {
  const linkPolicy: LinkPolicy = { ...LINK_POLICY, ...(options.linkPolicy ?? {}) }
  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS
  const authReadyTimeoutMs = options.authReadyTimeoutMs ?? AUTH_READY_TIMEOUT_MS
  const verifyBudgetCushionMs = options.verifyBudgetCushionMs ?? VERIFY_BUDGET_CUSHION_MS
  const probeIntervalMs = options.probeIntervalMs ?? PROBE_INTERVAL_MS
  const maxRetryAttempts = options.maxRetryAttempts ?? MAX_RETRY_ATTEMPTS
  const retryBaseMs = options.retryBaseMs ?? RETRY_BASE_MS
  const retryMaxMs = options.retryMaxMs ?? RETRY_MAX_MS
  const slowRetryMs = options.slowRetryMs ?? SLOW_RETRY_MS
  const terminalRetryBaseMs = options.terminalRetryBaseMs ?? TERMINAL_RETRY_BASE_MS
  const terminalRetryMaxMs = options.terminalRetryMaxMs ?? TERMINAL_RETRY_MAX_MS
  const readyExtensionMs = options.readyExtensionMs ?? readyTimeoutMs
  const disconnectGraceMs = options.disconnectGraceMs ?? DISCONNECT_GRACE_MS
  const execTimeoutMs = options.execTimeoutMs ?? 15_000
  const runExecTimeoutMs = options.runExecTimeoutMs ?? 120_000
  const readyVerifyIntervalMs = options.readyVerifyIntervalMs ?? linkPolicy.healthyProbeIntervalMs
  const readyVerifyMinIntervalMs = options.readyVerifyMinIntervalMs ?? READY_VERIFY_MIN_INTERVAL_MS
  // Explicit annotation: `spawnFn ?? default` would infer a union of call
  // signatures (SpawnedProcess | ChildProcess), making `child.on` uncallable.
  const doSpawn: NonNullable<TransportManagerDeps['spawnFn']> = spawnFn ?? spawn
  /** Resolve the provider for a spec (design 17 §2.2): the TRANSPORT-keyed
   * override wins (`providers: { ssh, http }` — one provider per mechanism,
   * serving both target kinds), else the default provider. The pre-v2
   * kind-keyed override is gone. */
  const resolveProvider = (entry: { kind?: unknown; transport?: unknown }): TransportProvider => {
    const method = entry.transport
    if (typeof method !== 'string' || !providers || !Object.hasOwn(providers, method)) return provider
    return providers[method] ?? provider
  }
  // Default allocator: one OS-assigned loopback port (bind(0) semantics).
  const doAllocate = allocatePort ?? findFreeEphemeralPort
  const doRandom = random ?? Math.random
  const loggerLog = logger?.log
  const log = typeof loggerLog === 'function' ? (message: string) => loggerLog(message) : () => {}
  const loggerWarn = logger?.warn
  const warn = typeof loggerWarn === 'function' ? (message: string) => loggerWarn(message) : () => {}

  /** instanceId → spec ({id, label, kind, host, user, remotePort}). */
  const instances = new Map<string, TransportInstanceSpec>()
  /** instanceId → runtime state (phase machine + logs; never persisted). */
  const states = new Map<string, InstanceState>()
  const projectStatus = createStatusProjection(registrationEpoch)
  const publishedRegistrations = new WeakSet<InstanceState>()
  const hostKeyProof = new TransportHostKeyProof()
  const recoveryDemand = new TransportRecoveryDemand(doRandom)
  const connections = connectionAdmission ?? new TransportConnectionAdmission()
  const manualAttempts = new WeakMap<InstanceState, number>()
  const verifications = verificationAdmission ?? new RecoveryAdmission(4)
  /** Per-incarnation terminal re-probe attempt count (kept out of InstanceState). */
  const terminalRetryAttempts = new WeakMap<InstanceState, number>()
  const recentDropUntil = new WeakMap<InstanceState, number>()
  /** States currently running a terminal re-check: a transient failure restores the red projection. */
  const terminalRechecks = new WeakSet<InstanceState>()
  /** Teardown gate: after dispose starts, no path may create a new child. */
  let disposed = false
  // A removed row can still own a live process. Track the child's exit
  // independently of the registry, including attempts retired during spawn.
  const pendingExits = new Set<Promise<void>>()
  const events = createTransportEvents(status, isCurrentState, warn)
  const { emitStatus } = events
  /** The ONLY writer of `state.hostArm`: only a PROVEN 'previous' mismatch is kept. */
  const setGenerationArm = (state: InstanceState, arm: HostIdentityFixedArmRole | null = null): void => {
    state.hostArm = arm === 'previous' ? 'previous' : null
  }

  function ensureState(id: string): InstanceState {
    let state = states.get(id)
    if (state === undefined) {
      state = createInstanceState(options.ringBufferLimit)
      states.set(id, state)
    }
    return state
  }

  /** State object identity is the registry-incarnation token: removal deletes it
   *  from `states` and a same-id re-add gets a different object, so old async
   *  closures can cheaply prove they own no projection/log writes. */
  function isCurrentState(id: string, state: InstanceState): boolean {
    return states.get(id) === state && instances.has(id)
  }

  /** Set phase/logSummary and broadcast (only on actual change). */
  function transition(id: string, next: TransportPhase, summary: string | undefined, expectedState: InstanceState) {
    if (!isCurrentState(id, expectedState)) return
    const state = expectedState
    const changed = state.phase !== next || (summary !== undefined && state.logSummary !== summary)
    if (!changed) return
    if (state.phase !== next) {
      log(`transport-manager: ${id} ${state.phase} → ${next}${summary ? ` (${summary})` : ''}`)
      state.phase = next
      // EVERY phase change flows through here, so arming on ready and canceling on
      // leaving ready cannot drift from the machine.
      if (next === 'ready') {
        recentDropUntil.delete(state)
        recoveryDemand.clear(state)
        delete state.recoveryVerifiedAt
        // A fresh ready edge is the page-channel's reset key. Health starts healthy
        // for this incarnation; the probe reducer owns any later suspect/down.
        state.link = { ...INITIAL_LINK_HEALTH }
        state.portBindRetries = 0
        state.linkEpoch += 1
        armReadyVerify(id, state)
        // A recovered peer can wake only the selected route; it must pass its own verification.
        const selected = connections.preferred
        if (state.linkEpoch > 1 && selected && selected !== id && instances.has(selected)) connect(selected, 'peer')
      } else {
        linkLoop.forget(id)
        cancelReadyVerify(state)
        // Leaving ready revokes this incarnation's in-flight probe: a reconnect/terminal
        // edge must not leave it running for the rest of its provider budget (it could
        // still rotate a gateway session after the transport it probed for is gone).
        // Health is meaningful only in ready (I2): EVERY leave-ready edge drops the
        // projection, so a degraded/reconnecting status never shows a stale
        // down/suspect link next to a phase that no longer owns it. The reason the
        // link went down is already in logSummary.
        state.link = { ...INITIAL_LINK_HEALTH }
      }
    }
    if (summary !== undefined) state.logSummary = summary
    emitStatus(id, state)
  }

  function stopChild(child: SpawnedProcess): void {
    const exit = stopTransportChild(child, disconnectGraceMs)
    if (pendingExits.has(exit)) return
    pendingExits.add(exit)
    void exit.then(() => {
      pendingExits.delete(exit)
    })
  }

  /** Retire a physical attempt. Revoke the state references before any
   * synchronous abort or child callbacks can observe them. */
  function retireAttempt(state: InstanceState): void {
    clearReconnect(state)
    clearDownGrace(state)
    const probe = state.probeAbort
    const child = state.child
    state.probeAbort = null
    state.child = null
    state.localPort = null
    state.socketPath = null
    probe?.abort()
    if (child !== null) stopChild(child)
  }

  /**
   * Terminal failure (auth, spawn, deterministic endpoint verification, or a provider contract
   * exception): stop recovery and land on error. Config/auth failures set requiresUserAction;
   * provider exceptions stay an internal failure, never a false repair instruction. The failure
   * object's `userActionKind` (default 'auth') picks the repair class: 'auth' = transport-level
   * (SSH auth, spawn), 'hostkey' = fingerprint review/trust, 'endpoint' = instance-level probe
   * failure (the tunnel is fine), 'instance-auth' = browser-auth 401 (deploy a Gateway).
   */
  function failTerminal(
    id: string,
    state: InstanceState,
    {
      message,
      requiresUserAction = true,
      userActionKind = 'auth',
      retryableTerminal = false,
      hostArm = null,
    }: {
      message: string
      requiresUserAction?: boolean
      userActionKind?: InstanceState['userActionKind']
      retryableTerminal?: boolean
      hostArm?: InstanceState['hostArm']
    },
  ) {
    if (!isCurrentState(id, state)) return
    if (state.phase === 'error') return
    recoveryDemand.clear(state)
    retireAttempt(state)
    state.retryAttempt = 0
    state.requiresUserAction = requiresUserAction
    state.userActionKind = requiresUserAction ? userActionKind : null
    setGenerationArm(state, hostArm)
    terminalRechecks.delete(state)
    appendLogInternal(state, 'error', message)
    transition(id, 'error', message, state)
    if (requiresUserAction && retryableTerminal) armTerminalRetry(id, state)
    else terminalRetryAttempts.delete(state)
  }

  /** Arm the bounded terminal re-check CADENCE for a provider-declared retryable terminal
   *  verdict (identity/version mismatch): ONE attempt per delay, re-armed after each retryable
   *  failure. The red projection stays honest while the re-check runs (terminalRecheck keeps the
   *  repair hint); only a ready edge or a non-retryable answer ends the loop. */
  function armTerminalRetry(id: string, state: InstanceState): void {
    if (disposed || !isCurrentState(id, state) || state.phase !== 'error' || !state.requiresUserAction) return
    clearReconnect(state)
    const attempt = (terminalRetryAttempts.get(state) ?? 0) + 1
    terminalRetryAttempts.set(state, attempt)
    const delay = terminalRetryDelayMs(attempt, terminalRetryBaseMs, terminalRetryMaxMs, doRandom)
    const summary = state.logSummary.replace(/\s*\[auto re-check \d+ in \d+ms\]$/, '')
    state.logSummary = `${summary}${summary === '' ? '' : ' '}[auto re-check ${attempt} in ${delay}ms]`
    appendLogInternal(state, 'warn', `terminal re-check scheduled in ${delay}ms (attempt ${attempt})`)
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null
      if (disposed || !isCurrentState(id, state)) return
      // A manual connect/disconnect or a different phase/action class moved on.
      if (state.phase !== 'error' || !state.requiresUserAction) return
      terminalRechecks.add(state)
      void startTransport(id, { terminalRecheck: true }).catch(error =>
        warn(`transport-manager: terminal re-check rejected: ${describeError(error)}`),
      )
    }, delay)
    state.reconnectTimer.unref?.()
    emitStatus(id, state)
  }

  function requestHostKey(
    spec: TransportInstanceSpec,
    state: InstanceState,
    guard: HostKeyGuard,
    urgent: boolean,
    explicit = false,
  ) {
    const epoch = state.tunnelEpoch
    // An explicit fingerprint inspection is available for an idle/disconnected row; it never starts a tunnel.
    return hostKeyProof.request(
      spec,
      state,
      guard,
      connections,
      () =>
        !disposed &&
        isCurrentState(spec.id, state) &&
        state.tunnelEpoch === epoch &&
        (explicit || (canAttempt?.(spec.id) ?? true)),
      () => emitStatus(spec.id, state),
      urgent,
    )
  }

  function probeHostKeyForAttempt(
    spec: TransportInstanceSpec,
    state: InstanceState,
    guard: HostKeyGuard,
    urgent: boolean,
  ) {
    return requestHostKey(spec, state, guard, urgent).catch(error => {
      if (isCurrentState(spec.id, state)) warn(`transport-manager: host-key probe ended: ${describeError(error)}`)
    })
  }

  function failHostKey(id: string, state: InstanceState) {
    const spec = instances.get(id)
    if (!spec || !isCurrentState(id, state) || state.phase !== 'connecting') return
    const epoch = state.tunnelEpoch
    failTerminal(id, state, {
      message: 'host key verification failed — review the fingerprint and trust it',
      userActionKind: 'hostkey',
    })
    // The SSH handshake has ended. Queue its separate proof without retaining the old physical slot.
    if (hostKey && isCurrentState(id, state) && state.tunnelEpoch === epoch && state.requiresUserAction) {
      void probeHostKeyForAttempt(spec, state, hostKey, false)
    }
  }

  /** Back off through the fast burst, then keep one background retry. Explicit
   * connect/disconnect cancels the pending attempt. */
  function scheduleReconnect(id: string, state: InstanceState, reason: string) {
    if (!isCurrentState(id, state)) return
    if (terminalRechecks.has(state)) {
      // A terminal re-check that failed TRANSIENTLY restores the red projection
      // (the repair hint and its class) and keeps the terminal cadence. Falling
      // into the fast burst would clear requiresUserAction and lose the user's
      // repair surface for a condition that is still the same terminal class.
      terminalRechecks.delete(state)
      retireAttempt(state)
      state.retryAttempt = 0
      transition(id, 'error', undefined, state)
      appendLogInternal(
        state,
        'warn',
        `terminal re-check failed transiently (${reason}); keeping the repair hint and retrying later`,
      )
      armTerminalRetry(id, state)
      return
    }
    if (state.reconnectTimer !== null) return
    const now = Date.now()
    if (state.phase === 'ready') recentDropUntil.set(state, now + RECENT_DROP_WINDOW_MS)
    retireAttempt(state)
    if (state.retryAttempt >= maxRetryAttempts) {
      const retryInterval =
        (recentDropUntil.get(state) ?? 0) > now ? Math.min(slowRetryMs, RECENT_DROP_RETRY_MS) : slowRetryMs
      const delay = armReconnect(id, state, slowRetryDelayMs(retryInterval, doRandom))
      transition(id, 'error', `transport failed: max retry attempts exceeded (${reason}); retrying periodically`, state)
      appendLogInternal(state, 'error', `max retry attempts exceeded (${reason}); slow re-probe in ${delay}ms`)
      return
    }
    state.retryAttempt += 1
    const backoff = jitteredBackoffMs(Math.min(retryBaseMs * 2 ** (state.retryAttempt - 1), retryMaxMs), doRandom)
    const delay = armReconnect(id, state, backoff)
    appendLogInternal(
      state,
      'warn',
      `reconnect in ${delay}ms (attempt ${state.retryAttempt}/${maxRetryAttempts}): ${reason}`,
    )
    transition(id, 'degraded', reason, state)
  }

  function armReconnect(id: string, state: InstanceState, delay: number): number {
    return recoveryDemand.arm(
      state,
      delay,
      () => {
        if (isCurrentState(id, state)) {
          void startTransport(id).catch(error =>
            warn(`transport-manager: recovery attempt rejected: ${describeError(error)}`),
          )
        }
      },
      () => id === connections.preferred,
    )
  }

  const linkHealth = createLinkHealth({ linkPolicy, emitStatus, appendLogInternal, warn })
  const { cancelReadyVerify, clearDownGrace, probeBudgetFor } = linkHealth

  /** Budget of one connect-time verify for this provider/spec: provider-declared
   *  composite flow + cushion, floored by the authentication window. Deliberately
   *  independent from readyTimeoutMs (the TCP/reachability window). */
  const connectVerifyBudgetMsFor = (spec: TransportInstanceSpec, providerForSpec: TransportProvider): number =>
    connectVerifyBudgetMs(authReadyTimeoutMs, probeBudgetFor(spec, providerForSpec), verifyBudgetCushionMs)

  const linkLoop = createLinkLoop({
    emitStatus,
    admission: verifications,
    states,
    instances,
    linkPolicy,
    linkHealth,
    emitVerified: events.emitVerified,
    isDisposed: () => disposed,
    isCurrentState,
    failTerminal,
    scheduleReconnect,
    appendLogInternal,
    resolveProvider,
    doRandom,
    verifyProbe,
    warn,
    readyVerifyIntervalMs,
    readyVerifyMinIntervalMs,
    status,
    linkBusy: options.linkBusy,
    explicitReadyVerifyInterval: options.readyVerifyIntervalMs !== undefined,
  })
  const { armReadyVerify, notifyLinkFailure, reverify, reverifyAll } = linkLoop

  function onChildExit(
    id: string,
    state: InstanceState,
    child: SpawnedProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ) {
    if (!isCurrentState(id, state)) return
    if (state.child !== child) return
    state.child = null
    log(`transport-manager: ${id} transport process exited (${code ?? signal})`)
    appendLogInternal(state, 'warn', `transport process exited (${code ?? signal})`)
    if (state.phase === 'idle' || state.phase === 'error') return
    // A proven key or credential failure takes precedence over the old
    // endpoint verdict, including when the child exits during verification.
    if (state.hostKeyFailed) return failHostKey(id, state)
    if (state.authFailed) return failTerminal(id, state, { message: 'authentication failed — requires user action' })
    if (terminalRechecks.has(state)) {
      return scheduleReconnect(id, state, `terminal re-check transport exited (${code ?? signal})`)
    }
    if (state.portBindFailed && state.phase === 'connecting' && state.portBindRetries < 3) {
      // The OS gave our probe port away between bind-and-release and ssh -L. This
      // is not a transport attempt failure: re-allocate and retry without charging
      // the bounded burst, but never loop forever on a persistently forbidden bind.
      state.portBindFailed = false
      state.portBindRetries += 1
      appendLogInternal(state, 'info', 'local forward bind lost; re-allocating port without a retry attempt')
      void startTransport(id).catch(error =>
        warn(`transport-manager: bind re-allocation rejected: ${describeError(error)}`),
      )
      return
    }
    if (state.phase === 'ready') {
      scheduleReconnect(id, state, `transport dropped (exit ${code ?? signal})`)
      return
    }
    scheduleReconnect(id, state, `transport failed before ready (exit ${code ?? signal})`)
  }

  const launchTunnel = createTunnelLauncher({ doSpawn, stopChild, sshOrphanStateDir, warn })
  const { exec, revoke: revokeExec } = createTransportExec({
    instances,
    resolveProvider,
    ensureState,
    emitStatus,
    status,
    isDisposed: () => disposed,
    doSpawn,
    stopChild,
    hostKey,
    execTimeoutMs,
    runExecTimeoutMs,
    disconnectGraceMs,
  })
  async function startTransport(id: string, mode: { terminalRecheck?: boolean; urgent?: boolean } = {}) {
    if (disposed) return
    const spec = instances.get(id)
    if (spec === undefined) return
    // I7 第二道门：定时器/退避/终态复探绕过 connect() 的路径同样服从意图（拒时零副作用）。
    if (canAttempt !== undefined && !canAttempt(id)) {
      warn(`transport-manager: startTransport refused for ${id}: manually disconnected in this app session`)
      return
    }
    const providerForSpec = resolveProvider(spec)
    const state = ensureState(id)
    const terminalRecheck = mode.terminalRecheck === true
    // A ready transport is not re-started; an already-connecting invocation is
    // idempotent (connect() refuses while connecting/ready).
    if (state.phase === 'ready') return
    retireAttempt(state)
    state.portBindFailed = false
    state.authFailed = false
    state.hostKeyFailed = false
    state.hostKey = null
    if (!terminalRecheck) {
      state.requiresUserAction = false
      state.userActionKind = null
      setGenerationArm(state)
    }
    // This invocation IS the transport attempt: bump the epoch so an in-flight
    // invocation of a previous attempt aborts at its guard instead of stealing it.
    state.tunnelEpoch += 1
    const epoch = state.tunnelEpoch
    if (mode.urgent) manualAttempts.set(state, epoch)
    const valid = () =>
      !disposed &&
      isCurrentState(id, state) &&
      epoch === state.tunnelEpoch &&
      state.phase === 'connecting' &&
      (canAttempt?.(id) ?? true)
    // Every fresh attempt starts with a clean link-health streak. The ready edge
    // bumps linkEpoch; a failed attempt never inherits the previous streak.
    state.link = { ...INITIAL_LINK_HEALTH }
    // Entered here so the post-await guards and readiness loop have a stable anchor.
    // A terminal re-check keeps the previous logSummary (the repair reason) and only
    // changes the phase; the projection carries connecting + requiresUserAction. The
    // old [auto re-check ...] countdown is retired while the probe runs.
    if (terminalRecheck) {
      state.logSummary = state.logSummary.replace(/\s*\[auto re-check \d+ in \d+ms\]$/, '')
    }
    transition(id, 'connecting', terminalRecheck ? undefined : 'starting transport', state)
    if (terminalRecheck) {
      appendLogInternal(
        state,
        'info',
        `terminal re-check attempt ${terminalRetryAttempts.get(state) ?? 1}: probing whether the terminal verdict changed`,
      )
    }

    if (!valid()) return
    // P0-3 pre-spawn host-key gate: an ssh target with no key in the APP-OWNED known_hosts is
    // never handed to ssh (the argv pins StrictHostKeyChecking=yes; auto-accept is unreachable).
    // The self-proof probe projects the fingerprint and the user must trust it before the next
    // attempt — this is the only door from 'unknown' to 'known'.
    if (
      hostKey !== undefined &&
      spec.transport === 'ssh' &&
      providerForSpec.buildStartArgs !== undefined &&
      !hostKey.isKnown(spec)
    ) {
      await probeHostKeyForAttempt(spec, state, hostKey, manualAttempts.get(state) === epoch)
      if (!valid()) return
      appendLogInternal(state, 'error', 'host key is not trusted yet — review the fingerprint and trust it')
      failTerminal(id, state, {
        message: 'host key verification failed — review the fingerprint and trust it',
        userActionKind: 'hostkey',
      })
      return
    }

    const endpoint = await prepareConnectEndpoint(spec, providerForSpec, hostKey, doAllocate, valid, (stage, error) => {
      const detail = describeError(error)
      if (stage === 'port') {
        if (terminalRecheck) {
          terminalRechecks.delete(state)
          transition(id, 'error', undefined, state)
          appendLogInternal(
            state,
            'warn',
            `terminal re-check could not allocate a local port: ${detail}; keeping the repair hint`,
          )
          armTerminalRetry(id, state)
        } else {
          const slowDelay = armReconnect(id, state, slowRetryDelayMs(slowRetryMs, doRandom))
          transition(id, 'error', `failed to allocate a local port: ${detail}`, state)
          appendLogInternal(state, 'error', `port allocation failed: ${detail}; slow re-probe in ${slowDelay}ms`)
        }
      } else if (stage === 'socket') {
        appendLogInternal(state, 'error', `transport socket unavailable: ${detail}`)
        failTerminal(id, state, { message: `transport socket unavailable: ${detail}`, requiresUserAction: false })
      } else if (stage === 'argv') {
        warn(`transport-manager: providerForSpec.buildStartArgs threw: ${detail}`)
        failTerminal(id, state, { message: `provider build failed: ${detail}`, requiresUserAction: false })
      } else {
        warn(`transport-manager: provider.probeTarget threw: ${detail}`)
        failTerminal(id, state, { message: `provider probeTarget threw: ${detail}`, requiresUserAction: false })
      }
    })
    if (!endpoint || !valid()) return
    const { args, probeTarget } = endpoint
    const directEndpoint = args === null
    state.localPort = endpoint.localPort
    state.socketPath = endpoint.socketPath
    if (directEndpoint) transition(id, 'connecting', `reaching ${spec.host}:${probeTarget.port} directly`, state)

    const launch = async (markStarted: () => void): Promise<void> => {
      if (!valid()) return
      if (args !== null) {
        const started = launchTunnel({
          spec,
          providerForSpec,
          state,
          args,
          valid,
          markStarted,
          failed: failure => failTerminal(id, state, failure),
          dropped: reason => scheduleReconnect(id, state, reason),
          exited: (child, code, signal) => onChildExit(id, state, child, code, signal),
        })
        if (!started || !valid()) return
        if (!terminalRecheck) transition(id, 'connecting', `spawning ${args[0]} ${args.slice(1).join(' ')}`, state)
        if (!valid()) return
      } else markStarted()

      const controller = new AbortController()
      const verify = verifyProbe ?? providerForSpec.verifyUp
      state.probeAbort = controller
      let verification: TransportVerifyResult | null
      try {
        verification = await checkReadiness({
          endpoint: probeTarget,
          directHandshake: directEndpoint && providerForSpec.verifyUp !== undefined,
          tunnel: !directEndpoint,
          signal: controller.signal,
          stillConnecting: () => !controller.signal.aborted && valid() && !state.hostKeyFailed && !state.authFailed,
          verify: verify && (signal => verify(spec, probeTarget, signal)),
          verifyBudgetMs: () => connectVerifyBudgetMsFor(spec, providerForSpec),
          portProbe,
          readyTimeoutMs,
          readyExtensionMs,
          probeIntervalMs,
          log: message => appendLogInternal(state, 'warn', message),
          warn,
        })
      } finally {
        if (state.probeAbort === controller) state.probeAbort = null
      }
      if (!valid() || controller.signal.aborted) return
      if (state.hostKeyFailed) return failHostKey(id, state)
      if (state.authFailed) return failTerminal(id, state, { message: 'authentication failed — requires user action' })
      if (!verification || (!directEndpoint && !state.child)) return
      if (!verification.ok) {
        const reason = verification.detail ?? 'the endpoint is not a dsh instance'
        if (!verification.terminal) return scheduleReconnect(id, state, reason)
        return failTerminal(id, state, {
          message: reason,
          userActionKind: spec.kind === 'dsh' && verification.failureKind === 'auth' ? 'instance-auth' : 'endpoint',
          retryableTerminal: verification.terminalRetryable === true,
          hostArm: verification.hostArm ?? null,
        })
      }
      state.hostKey = null
      state.retryAttempt = 0
      state.requiresUserAction = false
      state.userActionKind = null
      setGenerationArm(state)
      terminalRetryAttempts.delete(state)
      terminalRechecks.delete(state)
      // A fresh ready edge starts the watch window: the first heartbeats run
      // at the tight cadence while the new relay path is still unproven.
      state.lastLinkEventAt = Date.now()
      appendLogInternal(
        state,
        'info',
        `transport ready on ${probeTarget.host}:${probeTarget.port}${probeTarget.socketPath === undefined ? '' : ' via unix socket'}`,
      )
      transition(id, 'ready', 'transport is up', state)
    }
    await connections.run(
      id,
      directEndpoint ? 'gateway-connect' : 'ssh-tunnel',
      valid,
      launch,
      manualAttempts.get(state) === epoch,
    )
  }

  /**
   * Persisted-registry load health (F13/V5-A). One object so the registry module can
   * mutate it through a stable reference; the accessors below read the same fields.
   * Never credential material.
   */
  const registryState: { loadFailure: string | null; incomplete: boolean; droppedCount: number } = {
    loadFailure: null,
    incomplete: false,
    droppedCount: 0,
  }
  let sourceRetiredListener: ((sourceId: string) => void) | null = null
  const registry = createTransportRegistry({
    instances,
    states,
    instancesFile,
    state: registryState,
    log,
    warn,
    writeFileAtomic,
    resolveProvider,
    connect,
    disconnect,
    onSourceRetired: sourceId => {
      sourceRetiredListener?.(sourceId)
    },
    ...(connectionIntent === undefined ? {} : { intent: connectionIntent }),
  })
  const {
    loadInstances,
    saveInstances,
    listInstances,
    connectionIntents,
    setManualDisconnectIntent: persistManualDisconnectIntent,
  } = registry

  /** Start (or restart) the transport for one instance: idempotent while
   *  connecting/ready; a wake keeps any remaining recovery window. */
  function connect(id: string, trigger?: RecoveryHint | 'user'): TransportStatusProjection | null {
    if (disposed) return status(id)
    if (!instances.has(id)) {
      const error: CodedError = new Error('ssh instance not found')
      error.code = 'ssh_instance_not_found'
      throw error
    }
    // 内部连接（保存/凭据/恢复/对账）统一过意图门：本会话手动断开的行只 warn，不 transition。
    if (canAttempt !== undefined && !canAttempt(id)) {
      warn(`transport-manager: connect refused for ${id}: manually disconnected in this app session`)
      return status(id)
    }
    const state = ensureState(id)
    if (trigger && trigger !== 'user') {
      if (!recoveryDemand.advance(state, trigger, id === connections.preferred)) return status(id)
    } else {
      if (state.phase === 'connecting' || state.phase === 'ready') {
        if (trigger === 'user' && state.phase === 'connecting') {
          manualAttempts.set(state, state.tunnelEpoch)
          connections.promote(id)
        }
        return status(id)
      }
      state.retryAttempt = 0
      state.portBindRetries = 0
      state.requiresUserAction = false
      terminalRetryAttempts.delete(state)
      recentDropUntil.delete(state)
      terminalRechecks.delete(state)
    }
    void startTransport(id, { urgent: trigger === 'user' }).catch(error =>
      warn(`transport-manager: startTransport rejected: ${describeError(error)}`),
    )
    return status(id)
  }

  /** Stop the transport: cancel pending reconnects, SIGTERM (then SIGKILL after the
   *  grace period), land on idle. Phase machine and logs stay; the local port is
   *  released on the next connect. */
  function disconnect(id: string) {
    hostKeyProof.cancel(states.get(id))
    recoveryDemand.clear(states.get(id))
    connections.cancel(id)
    verifications.cancel(id)
    const state = states.get(id)
    if (state === undefined) return
    terminalRetryAttempts.delete(state)
    terminalRechecks.delete(state)
    // Revoke both generations FIRST: fences allocation/verification awaits and
    // every in-flight or between-child exec before a same-id replacement connects.
    state.tunnelEpoch += 1
    revokeExec(state)
    retireAttempt(state)
    // Provider-owned per-instance resources retire with the transport, but SSH
    // askpass generations stay available to SIGTERM-pending children until their
    // leases release. The password survives disconnect/quit; only an explicit clear
    // or the main-owned save/delete transaction removes it.
    const spec = instances.get(id)
    try {
      if (spec !== undefined) resolveProvider(spec).disposeAuth?.(spec)
    } catch {
      // Never relay a provider's authentication details or abandon sibling transports.
      warn(`transport-manager: authentication cleanup failed for ${id}`)
    }
    state.retryAttempt = 0
    state.requiresUserAction = false
    state.userActionKind = null
    setGenerationArm(state)
    state.hostKeyFailed = false
    state.hostKey = null
    recentDropUntil.delete(state)
    appendLogInternal(state, 'info', 'disconnected')
    transition(id, 'idle', 'disconnected', state)
  }

  /** The non-secret status projection: phase/ports/retry/userAction/service fields
   *  only — never a transport URL or credential material. null for an unknown
   *  instance. */
  function status(id: string): TransportStatusProjection | null {
    const spec = instances.get(id)
    if (spec === undefined) return null
    const state = ensureState(id)
    return projectStatus(spec, state)
  }

  /** The ready transport URL — INTERNAL ONLY, never exposed through status() or the
   *  IPC surface (the renderer builds webview URLs from localPort alone). null unless
   *  the local tunnel is ready. A UDS tunnel's URL carries the REMOTE loopback
   *  authority (Host/authority semantics identical to its TCP form) while the actual
   *  dial target is readySocketPath(). */
  function readyUrl(id: string): string | null {
    const state = states.get(id)
    if (state?.phase !== 'ready') return null
    if (state.socketPath !== null) {
      const spec = instances.get(id)
      return spec === undefined ? null : `http://127.0.0.1:${String(spec.remotePort)}`
    }
    if (state.localPort !== null) return `http://127.0.0.1:${state.localPort}`
    const spec = instances.get(id)
    if (spec === undefined) return null
    return resolveProvider(spec).endpointUrl?.(spec) ?? null
  }

  /** The ready UDS socket for one instance (null on TCP/direct/not-ready). */
  function readySocketPath(id: string): string | null {
    const state = states.get(id)
    if (state?.phase !== 'ready' || state.socketPath === null) return null
    return state.socketPath
  }

  /** Ring-buffer log lines for one instance (copies; newest last). */
  function logs(id: string): TransportLogEntry[] {
    const state = states.get(id)
    if (state === undefined) return []
    return state.logs.snapshot()
  }

  /** Clear one instance's ring buffer. */
  function clearLogs(id: string): boolean {
    const state = states.get(id)
    if (state === undefined) return false
    state.logs.clear()
    return true
  }

  /** Append one line from outside the runtime (plugin-sync seed outcomes, …):
   *  same ring-buffer semantics as the internal appendLog; unknown id → false. */
  function appendLog(id: string, level: TransportLogEntry['level'], message: string): boolean {
    const state = states.get(id)
    if (state === undefined) return false
    appendLogInternal(state, level, message)
    return true
  }

  /** 显式断开意图写：registry 的写结果 + 失败反馈（ring + logSummary；audit 在 IPC 层）。 */
  function setManualDisconnectIntent(id: string, suppressed: boolean): IntentWriteResult {
    const result = persistManualDisconnectIntent(id, suppressed)
    const state = states.get(id)
    if (!result.ok && state !== undefined) {
      // 三通道中的两通道：ring log 供排障，logSummary 进 status 投影（下一次 connect/disconnect 的
      // transition 自然清掉该行）。内存意图已保持（volatile），绝不回滚成「会连」。
      const reason = `${suppressed ? 'manual disconnect' : 'manual connect'} NOT persisted: ${result.error}`
      appendLogInternal(state, 'error', reason)
      transition(id, state.phase, state.logSummary === '' ? reason : `${state.logSummary} ${reason}`, state)
    }
    return result
  }

  /** 排队票据的只读事实：状态对象身份（同 id 重加换对象）+ 传输代。 */
  const getAttemptFacts = (id: string): { state: object; tunnelEpoch: number } | null => {
    const state = states.get(id)
    return state === undefined ? null : { state, tunnelEpoch: state.tunnelEpoch }
  }

  /** Stop every transport, cancel in-flight execs, drop all listeners (app quit). */
  function dispose() {
    if (disposed) return
    disposed = true
    connections.dispose()
    linkLoop.dispose()
    for (const id of [...states.keys()]) disconnect(id)
    // Hygiene sweep: a state that never left ready must not keep a probe timer.
    for (const state of states.values()) cancelReadyVerify(state)
    events.dispose()
  }

  /** Quit waits for real exits, including askpass lease release. A child
   * that never reports its exit cannot keep the sidecar alive indefinitely. */
  async function disposeAsync(): Promise<void> {
    dispose()
    if (pendingExits.size === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(resolve, disconnectGraceMs + 1_000)
    })
    try {
      await Promise.race([Promise.all(pendingExits), deadline])
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    loadInstances,
    registryDegraded: () => registryState.loadFailure !== null,
    loadFailure: () => registryState.loadFailure,
    registryIncomplete: () => registryState.incomplete,
    loadDroppedCount: () => registryState.droppedCount,
    saveInstances,
    listInstances,
    getInstance(id) {
      const spec = instances.get(id)
      return spec === undefined ? undefined : { ...spec }
    },
    connect,
    disconnect,
    status,
    publishRegistration(id) {
      const state = states.get(id)
      if (!state || publishedRegistrations.has(state)) return
      publishedRegistrations.add(state)
      queueMicrotask(() => {
        publishedRegistrations.delete(state)
        if (!disposed) emitStatus(id, state)
      })
    },
    async probeHostKey(id) {
      const spec = instances.get(id)
      if (disposed || !hostKey || spec?.transport !== 'ssh') throw new Error('unknown ssh instance')
      const state = ensureState(id)
      return requestHostKey(spec, state, hostKey, true, true)
    },
    reverify,
    async reconcileForeground(id, expectedOwner) {
      const current = status(id)
      if (!current || disposed || (expectedOwner !== undefined && current.order?.owner !== expectedOwner))
        return current
      const state = states.get(id)!
      if (connectionIntents().suppressed.has(id) || state.requiresUserAction) return current
      if (state.phase === 'ready') {
        recoveryDemand.advance(state, 'foreground', id === connections.preferred)
        await linkLoop.verifyForeground(id, state)
      } else connect(id, 'foreground')
      return status(id)
    },
    setRecoveryFocus(id) {
      const focus = id !== null && instances.has(id) ? id : null
      const previous = connections.preferred
      if (previous && previous !== focus) recoveryDemand.clear(states.get(previous))
      connections.prefer(focus)
      verifications.prefer(focus)
    },
    recoveryFocus: () => connections.preferred,
    reverifyAll,
    notifyLinkFailure,
    setSourceRetiredListener: listener => {
      sourceRetiredListener = listener
    },
    readyUrl,
    readySocketPath,
    logs,
    clearLogs,
    appendLog,
    exec,
    onStatusChanged: events.onStatusChanged,
    onVerified: events.onVerified,
    dispose,
    disposeAsync,
    connectionIntents,
    setManualDisconnectIntent,
    getAttemptFacts,
  }
}
