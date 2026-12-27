import type { RecoveryHint } from './transport-recovery-demand.ts'
import type { RecoveryAdmission } from './transport-recovery-admission.ts'
import type { TransportConnectionAdmission } from './transport-connection-admission.ts'
import type { SaveInstancesProvenance } from './transport-registry.ts'
import type { AppSessionId, ConnectionIntentSnapshot, IntentWriteResult } from './connection-intent.ts'
import type { HostKeyGuard, HostKeyProbeOutcome } from './host-key.ts'
import type { SpawnOptions } from 'node:child_process'
import type { LinkPolicy } from './transport-health.ts'
import type {
  SpawnedProcess,
  TransportExecAction,
  TransportExecResult,
  TransportInstanceInput,
  TransportInstanceSpec,
  TransportLogEntry,
  TransportMethod,
  TransportProvider,
  TransportRunPayload,
  TransportStatusProjection,
} from './transport-provider.ts'

/** Tunable runtime behavior (tests pass small values). */
export interface TransportManagerOptions {
  /** TCP/port reachability window (default READY_TIMEOUT_MS). */
  readyTimeoutMs?: number
  /** Authentication/composite-verify window after TCP accepts (default
   *  AUTH_READY_TIMEOUT_MS); the connect verify budget is max(this, provider
   *  verifyUpBudgetMs + verifyBudgetCushionMs). */
  authReadyTimeoutMs?: number
  /** Slack over the provider-declared verify budget (default VERIFY_BUDGET_CUSHION_MS). */
  verifyBudgetCushionMs?: number
  probeIntervalMs?: number
  maxRetryAttempts?: number
  retryBaseMs?: number
  retryMaxMs?: number
  /** Slow re-probe cadence after the fast burst (default SLOW_RETRY_MS): one
   *  fresh attempt per interval, indefinite — only terminal failures stop. */
  slowRetryMs?: number
  /** Provider-declared retryable terminal verdicts: first re-probe delay and ceiling. */
  terminalRetryBaseMs?: number
  terminalRetryMaxMs?: number
  /** One-shot readiness-window extension for a still-starting ssh child (post-KEX auth /
   *  forward setup). Omitted = ONE readyTimeoutMs window (the extension always runs once
   *  for a live child; set 0 to disable it). */
  readyExtensionMs?: number
  disconnectGraceMs?: number
  ringBufferLimit?: number
  /** Provider exec timeout (ssh: systemctl; default 15s). */
  execTimeoutMs?: number
  /** Provider `run` exec timeout (ssh: dsh plugin/write-file; default 120s — pnpm hits the registry). */
  runExecTimeoutMs?: number
  /** Ready-state re-verification cadence. An EXPLICIT value pins one cadence (the
   *  determinism seam the transport tests drive); unset = the production two-tier
   *  default (LINK_POLICY.healthyProbeIntervalMs stable, watchProbeIntervalMs for
   *  LINK_POLICY.watchWindowMs after a ready edge or a health transition). */
  readyVerifyIntervalMs?: number
  /** Minimum gap for a USER-INITIATED reverify (default READY_VERIFY_MIN_INTERVAL_MS). */
  readyVerifyMinIntervalMs?: number
  /** Test seam only: override individual LINK_POLICY values (production reads the table). */
  linkPolicy?: Partial<LinkPolicy>
  /**
   * True while this instance is flushing our OWN bulk request body upstream.
   * The probe shares the tunnel's single TCP, so a timeout inside that window
   * proves congestion, not link loss; such a failure is re-probed and never
   * counted toward `down`. Omitted = never busy (tests/headless).
   */
  linkBusy?: (id: string) => boolean
}

/** createTransportManager dependencies (provider/spawn/probe/allocator injectable). */
export interface TransportManagerDeps {
  registrationEpoch?: (id: string) => number | undefined
  connectionAdmission?: TransportConnectionAdmission
  verificationAdmission?: RecoveryAdmission

  provider: TransportProvider
  /** Optional per-spec overrides: resolved BY TRANSPORT (`{ ssh, http }` — one
   *  provider per mechanism, serving both target kinds; validateSpec enforces the
   *  shipped kind×transport matrix), else the default `provider`. The pre-v2
   *  kind-keyed override is gone: a `kind`-keyed entry resolves to nothing. */
  providers?: Partial<Record<TransportMethod, TransportProvider>>
  spawnFn?: (command: string, args: readonly string[], options: SpawnOptions) => SpawnedProcess
  /**
   * SSH host-key guard (P0-3): the app-owned known_hosts. When present, ssh tunnels are gated
   * BEFORE spawn (an unknown target never reaches ssh's own policy), a host-key stderr failure
   * runs the self-proof probe, and the argv pins StrictHostKeyChecking=yes/UserKnownHostsFile.
   * Absent = no gate (tests/direct-endpoint-only hosts).
   */
  hostKey?: HostKeyGuard
  /** `socketPath` present = dial the UDS listener (port/host are then display
   *  facts only); absent = TCP. */
  portProbe?: (port: number, opts?: { timeoutMs?: number; host?: string; socketPath?: string }) => Promise<boolean>
  /** Endpoint identity verification, defaulting to the provider's verifyUp.
   *  Direct providers with verifyUp dial the target as part of verification.
   *  A tunnel first needs its local listener. */
  verifyProbe?: TransportProvider['verifyUp']
  allocatePort?: () => Promise<number>
  /** Injectable RNG for the jittered reconnect backoff (tests pass a fixed value). */
  random?: () => number
  instancesFile: string
  /**
   * Crash-orphan ledger directory (ssh-orphan.ts). When set, every spawned ssh
   * child gets `<dir>/ssh-children/<pid>.json` and the record is removed on a
   * clean exit/error; a crashed app leaves it for the NEXT startup's sweep. Absent
   * = no ledger (tests and direct-endpoint-only hosts).
   */
  sshOrphanStateDir?: string
  logger?: { log?(message: string): void; warn?(message: string): void; error?(message: string): void }
  options?: TransportManagerOptions
  /** 连接意图接线（本应用会话手动断开 + 新增行对账）；缺省 = 功能关闭（行为与今天逐字相同）。 */
  connectionIntent?: { appSessionId: AppSessionId | null; onInstancesAdded?: (ids: readonly string[]) => void }
  /** 内部尝试门（connect/startTransport 入口各一次）：false = 本会话手动断开，拒而不 transition。 */
  canAttempt?: (id: string) => boolean
}

/** Status-change listener: listener(instanceId, statusProjection). */
export type StatusChangedListener = (instanceId: string, status: TransportStatusProjection) => void

/** The runtime surface returned by createTransportManager. */
export interface TransportManager {
  loadInstances(): TransportInstanceSpec[]
  /**
   * Read-only health of the persisted registry's LAST load. True when the last
   * loadInstances() failed (corrupt/oversized file, or a missing live file
   * whose preserved .corrupt sibling exists): the in-memory set is then NOT
   * the file's contents, so a degraded empty roster must never be read as an
   * authoritative empty registry. Cleared by a successful load or by an
   * authoritative saveInstances() rebuild; a compensation rollback
   * deliberately keeps it and, while it is set, skips the disk write entirely
   * (see SaveInstancesProvenance).
   *
   * 诊断/测试面 (diagnostic/test-only): the production read face is
   * loadFailure() — the {degraded, reason} projection behind
   * desktop_ssh_instances_health. This predicate is equivalent to
   * loadFailure() !== null and is kept for tests and diagnostics.
   */
  registryDegraded(): boolean
  /** The failure text behind registryDegraded(); null while healthy. */
  loadFailure(): string | null
  /**
   * True when the LAST loadInstances() succeeded but dropped one or more
   * persisted rows (an entry its provider rejected, or a duplicate id): the
   * file HAS content the in-memory roster does not represent, so
   * listInstances() is a PARTIAL view. It must never be read as a complete
   * authoritative roster for retirement — the renderer's durable pruning gate
   * stays closed while this is true (same veto rank as registryDegraded()).
   * Cleared by a successful load with no drops or by an AUTHORITATIVE
   * saveInstances() rebuild; a compensation rollback deliberately keeps it
   * and, while it is set, skips the disk write (see SaveInstancesProvenance).
   *
   * 诊断/测试面 (diagnostic/test-only): the production read face is the
   * desktop_ssh_instances_health projection (rosterIncomplete/droppedCount).
   */
  registryIncomplete(): boolean
  /** Rows the LAST load dropped (invalid entries + duplicate ids); 0 while
   *  the last load was complete or failed. */
  loadDroppedCount(): number
  /** Persist a new instance set. `provenance` defaults to `'authoritative'`
   *  (real user saves/imports); pass `'compensation'` for a transaction
   *  rollback, which must NOT clear the registry-load degraded gate and, while
   *  that gate is closed, must not write the live file at all (F19). */
  saveInstances(next: TransportInstanceInput[], provenance?: SaveInstancesProvenance): TransportInstanceSpec[]
  listInstances(): TransportInstanceSpec[]
  /** One isolated metadata snapshot, without cloning the roster on every check. */
  getInstance(id: string): TransportInstanceSpec | undefined
  connect(id: string, trigger?: RecoveryHint | 'user'): TransportStatusProjection | null
  disconnect(id: string): void
  status(id: string): TransportStatusProjection | null
  publishRegistration(id: string): void
  probeHostKey(id: string): Promise<HostKeyProbeOutcome>
  /** On-demand ready-state re-verification (user activation/resume/online): one
   *  immediate identity probe for a READY transport; no-op unless ready. */
  reverify(id: string, reason?: 'user' | 'resume' | 'online'): TransportStatusProjection | null
  /** Re-probe every READY remote (OS resume / renderer online). */
  reconcileForeground(id: string, expectedOwner?: string): Promise<TransportStatusProjection | null>
  setRecoveryFocus(id: string | null): void
  recoveryFocus(): string | null
  reverifyAll(): void
  /** Failure-driven probe: a forwarded request got no HTTP answer while the link
   *  was healthy. Throttled; a no-op for non-ready/suspect/down/busy instances. */
  notifyLinkFailure(id: string): void
  /** Register the forward-plane retirement hook (design 28 source delete/retarget). */
  setSourceRetiredListener?(listener: ((sourceId: string) => void) | null): void
  /** The ready transport URL — INTERNAL ONLY. */
  readyUrl(id: string): string | null
  /** The ready POSIX UDS tunnel socket — INTERNAL ONLY (ssh on non-win32).
   *  null on TCP/direct transports and whenever the instance is not ready. The
   *  control-plane registration consumes it together with readyUrl(). */
  readySocketPath(id: string): string | null
  logs(id: string): TransportLogEntry[]
  clearLogs(id: string): boolean
  /** Append one line to an instance's ring buffer from OUTSIDE the runtime
   *  (plugin-sync outcomes, …); false for an unknown id. */
  appendLog(id: string, level: TransportLogEntry['level'], message: string): boolean
  /** Provider exec channel (ssh: remote systemd start/stop/restart/is-active;
   *  run = whitelisted remote command). */
  exec(id: string, action: TransportExecAction, payload?: TransportRunPayload): Promise<TransportExecResult>
  onStatusChanged(listener: StatusChangedListener): () => void
  /** Subscribe to successful ready-state re-verifications: listener(id) after
   *  every successful probe (periodic or user-initiated) while still ready. */
  onVerified(listener: (id: string) => void): () => void
  dispose(): void
  /** dispose() + wait for every SIGKILL escalation to resolve (app quit). */
  disposeAsync(): Promise<void>
  /** 本会话意图只读投影（宿主对账/显式动作读面；绝不进 renderer 载荷）。 */
  connectionIntents(): ConnectionIntentSnapshot
  /** 显式断开的唯一写入口：内存先生效、再整文件落盘；失败 loud + volatile（三通道在 IPC/管理器）。 */
  setManualDisconnectIntent(id: string, suppressed: boolean): IntentWriteResult
  /** 排队票据的只读事实：InstanceState 对象身份 + tunnelEpoch（缺失 = null）。 */
  getAttemptFacts(id: string): { state: object; tunnelEpoch: number } | null
}
