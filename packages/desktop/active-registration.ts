/**
 * ActiveRegistration —— sidecar 侧活动代理注册的唯一提交入口（C 切片）。
 *
 * 顺序是校验当前传输 → 代理接受 → 发布拨号和认证记录。常规重注册撤销旧流量，
 * 健康更新与同目标 Cookie 续签沿用现有连接生命周期。撤销以传输代和化身留墓碑。
 * 凭据只经 commit 写入，由 snapshotForSync 供同步读取。
 */
import type { PlaneHandle } from '@dsh-chamber/control-plane'
import { describeError } from './describe-error.ts'
import {
  gatewayRegistrationAuthHeaders,
  gatewaySessionScopeForConnection,
  type GatewayRegistrationAuthProof,
  type GatewaySessionManager,
} from './gateway-session.ts'
import {
  gatewaySessionOriginForUrl,
  gatewayTunnelAuthority,
  type GatewaySessionRefreshTarget,
} from './gateway-session-refresh.ts'
import { sanitizeErrorText } from './sanitize-error.ts'
import { connectionIdForRawInstance } from './transport-identity.ts'
import { applyTransportRegistration, registrationKey, sanitizedRegistrationHeaders } from './transport-registration.ts'
import type { TransportInstanceSpec } from './transport-provider.ts'

/** Matches PlaneHandle.setInstanceTransportHealth. */
export type RegistrationHealth = 'healthy' | 'suspect' | 'down'

/** Dial coordinates, source proof and authorization for a single transport incarnation. */
export interface RegistrationFacts {
  readonly sourceFingerprint?: string
  readonly url: string
  readonly transport: 'ssh' | 'http'
  readonly socketPath?: string
  readonly authority?: string
  readonly spkiPin?: string
  /** Sanitized auth headers (authorization / cookie) — main-process memory only,
   *  reachable through snapshotForSync only (never through snapshot/logs). */
  readonly headers?: Record<string, string>
}

export type RegistrationState = 'committed'

/** One committed registration (the credential-bearing record type). */
export interface ActiveRegistration {
  readonly id: string
  readonly connectionId: string
  readonly state: RegistrationState
  /** Registry-monotonic publication number: advances on a new target key, including Cookie renewal;
   *  a health-only update keeps it, so an in-flight manual sync may continue. */
  readonly recordGen: number
  readonly targetKey: string
  /** Gateway session scope (exact connection/target generation); undefined for dsh. */
  readonly scope: string | undefined
  readonly facts: RegistrationFacts
  readonly health: RegistrationHealth
  /** The manager tunnel generation this record was committed for (tombstone axis). */
  readonly transportGen: number
}

/** The non-secret view: the record with the auth headers dropped. */
export interface ActiveRegistrationView {
  readonly id: string
  readonly connectionId: string
  readonly state: RegistrationState
  readonly recordGen: number
  readonly targetKey: string
  readonly scope: string | undefined
  readonly facts: Omit<RegistrationFacts, 'headers'>
  readonly health: RegistrationHealth
  readonly transportGen: number
}

/** Manager-side live facts for one raw instance id (read-only). */
export interface LiveRegistrationState {
  readonly spec: TransportInstanceSpec
  /** Manager state identity distinguishes delete/re-add even if numeric generations repeat. */
  readonly incarnation: object
  /** Tunnel incarnation number (transport-manager tunnelEpoch). */
  readonly transportGen: number
  /** The shell-core proxy transport mapping of spec.transport. */
  readonly transport: 'ssh' | 'http'
  /** Ready dial/health facts; null while the transport is not ready. */
  readonly ready: {
    readonly url: string
    readonly socketPath: string | null
    readonly health: RegistrationHealth
  } | null
}

/** The manager read surface the production live-facts adapter needs (structural:
 *  the transport manager satisfies it; tests inject a plain object). */
export interface RegistrationManagerReader {
  status(id: string): { phase: string; link?: { state: RegistrationHealth } } | null
  listInstances(): readonly TransportInstanceSpec[]
  readyUrl(id: string): string | null
  readySocketPath(id: string): string | null
  getAttemptFacts(id: string): { state: object; tunnelEpoch: number } | null
}

/** Production live-facts reader over the manager's documented reads (pure adapter,
 *  no state). `proxyTransport` is the ONE shell-core mapping, injected so this leaf
 *  stays independent of the shell assembly (no import edge into shell-core). */
export function createRegistrationLiveFacts(
  sm: RegistrationManagerReader,
  proxyTransport: (transport: TransportInstanceSpec['transport']) => 'ssh' | 'http',
): (id: string) => LiveRegistrationState | null {
  return id => {
    const spec = sm.listInstances().find(instance => instance.id === id)
    const attempt = sm.getAttemptFacts(id)
    if (spec === undefined || attempt === null) return null
    const status = sm.status(id)
    const url = status?.phase === 'ready' ? sm.readyUrl(id) : null
    return {
      spec,
      incarnation: attempt.state,
      transportGen: attempt.tunnelEpoch,
      transport: proxyTransport(spec.transport),
      ready:
        url === null ? null : { url, socketPath: sm.readySocketPath(id), health: status?.link?.state ?? 'healthy' },
    }
  }
}

export type RevokeReason = 'leave-ready' | 'auth-failed' | 'removed'

/** All writes to the current proxy registration. */
export type CommitRequest =
  | { readonly kind: 'register'; readonly id: string; readonly transportGen: number }
  | {
      readonly kind: 'renew'
      readonly id: string
      readonly transportGen: number
      readonly recordGen: number
      readonly cookie: string
    }
  | { readonly kind: 'health'; readonly id: string; readonly transportGen: number }
  | { readonly kind: 'revoke'; readonly id: string; readonly reason: RevokeReason }

export type CommitRefusal = 'not-ready' | 'stale-generation' | 'proxy-rejected' | 'internal-error'

export type CommitOutcome =
  | { readonly ok: true; readonly action: 'registered' | 'health-only'; readonly registration: ActiveRegistrationView }
  | {
      readonly ok: true
      readonly action: 'revoked'
      readonly reason: RevokeReason
      /** Fail-closed facts for the caller's bounded auth recovery (null = nothing to recover). */
      readonly recovery: { readonly url: string; readonly scope: string | undefined } | null
    }
  | { readonly ok: false; readonly reason: CommitRefusal; readonly error?: string }

export interface ActiveRegistrationRegistry {
  /** THE write entry: synchronous two-phase commit (accept → publish), single tick. */
  commit(request: CommitRequest): CommitOutcome
  /** Non-secret snapshot of the committed record (headers dropped). */
  snapshot(id: string): ActiveRegistrationView | undefined
  /** Dial facts from the committed password-session registration. */
  renewalTarget(id: string): GatewaySessionRefreshTarget | null
  /** Credential-bearing read for the manual sync at the caller's recorded
   *  generation: undefined when the registration was replaced/revoked. */
  snapshotForSync(id: string, recordGen: number): ActiveRegistration | undefined
  /** The generation the sync entry reads first (it then hands it to snapshotForSync). */
  currentRecordGen(id: string): number | undefined
  /** Exit leg: clear records and tombstones (plane teardown stays the disconnect leg's job). */
  dispose(): void
}

export interface ActiveRegistrationDeps {
  sourceFingerprint?(spec: TransportInstanceSpec): string | null
  plane(): PlaneHandle | null
  live(id: string): LiveRegistrationState | null
  tokenFor(id: string): string | null
  passwordFor(id: string): string | null
  sessions: Pick<GatewaySessionManager, 'cachedCookie' | 'registrationAuthProof'>
  onRegistered?(id: string): void
  /** Non-secret warn sink (never a header/cookie value). */
  warn?(message: string): void
}

type AuthorizedGrant = {
  readonly ok: true
  readonly headers?: Record<string, string>
  readonly tunnelAuthority?: string
  readonly scope?: string
}

type AuthorizedFacts = AuthorizedGrant | { readonly ok: false; readonly scope: string | undefined }

interface ReadyFacts {
  readonly url: string
  readonly socketPath: string | null
  readonly health: RegistrationHealth
}

function viewOf(record: ActiveRegistration): ActiveRegistrationView {
  return {
    id: record.id,
    connectionId: record.connectionId,
    state: record.state,
    recordGen: record.recordGen,
    targetKey: record.targetKey,
    scope: record.scope,
    facts: {
      url: record.facts.url,
      transport: record.facts.transport,
      ...(record.facts.socketPath === undefined ? {} : { socketPath: record.facts.socketPath }),
      ...(record.facts.authority === undefined ? {} : { authority: record.facts.authority }),
      ...(record.facts.spkiPin === undefined ? {} : { spkiPin: record.facts.spkiPin }),
    },
    health: record.health,
    transportGen: record.transportGen,
  }
}

export function createActiveRegistrationRegistry(deps: ActiveRegistrationDeps): ActiveRegistrationRegistry {
  const records = new Map<string, ActiveRegistration>()
  const tombstones = new Map<string, { incarnation: object; transportGen: number }>()
  /** The incarnation each PUBLISHED record was committed for. The tombstone must fence
   *  the revoked RECORD's incarnation, not the manager's live one: an auto-recovery may
   *  already have replaced the state object (new incarnation, numeric generation back at
   *  1) before the old shell's leave-ready revoke lands, and fencing the live incarnation
   *  would then refuse the new incarnation's legitimate low-generation register. */
  const recordIncarnations = new Map<string, object>()
  let nextRecordGen = 0

  const warn = (message: string): void => deps.warn?.(message)

  function authorizationFor(live: LiveRegistrationState, ready: ReadyFacts, renewalCookie?: string): AuthorizedFacts {
    if (live.spec.kind !== 'gateway') return { ok: true }
    const token = deps.tokenFor(live.spec.id)
    const password = deps.passwordFor(live.spec.id)
    const tunnelAuthority = live.spec.transport === 'ssh' ? gatewayTunnelAuthority(live.spec.remotePort) : undefined
    const scope = gatewaySessionScopeForConnection(live.spec)
    let cookie: string | null = null
    let proof: GatewayRegistrationAuthProof | null = null
    if (password !== null) {
      const origin = gatewaySessionOriginForUrl(ready.url, undefined, tunnelAuthority, scope)
      cookie = renewalCookie ?? (origin === null ? null : deps.sessions.cachedCookie(origin))
      proof =
        renewalCookie !== undefined ? 'cookie' : origin === null ? null : deps.sessions.registrationAuthProof(origin)
    }
    const decision = gatewayRegistrationAuthHeaders(token, password !== null, cookie, proof)
    if (!decision.ok) return { ok: false, scope }
    return { ok: true, headers: sanitizedRegistrationHeaders(decision.headers), tunnelAuthority, scope }
  }

  function factsFor(live: LiveRegistrationState, ready: ReadyFacts, authorized: AuthorizedGrant): RegistrationFacts {
    return {
      url: ready.url,
      transport: live.transport,
      ...(ready.socketPath === null ? {} : { socketPath: ready.socketPath }),
      ...(authorized.tunnelAuthority === undefined ? {} : { authority: authorized.tunnelAuthority }),
      ...(live.spec.spkiPin === undefined ? {} : { spkiPin: live.spec.spkiPin }),
      ...(authorized.headers === undefined ? {} : { headers: authorized.headers }),
    }
  }

  function revokedOutcome(
    id: string,
    reason: RevokeReason,
    recovery: { readonly url: string; readonly scope: string | undefined } | null,
  ): CommitOutcome {
    const previous = records.get(id)
    // A revoke with no published record has nothing to withdraw and nothing to fence;
    // writing a tombstone from the LIVE generation here would fence the ready edge that
    // follows an auto-recovery restart (the manager bumps the tunnel generation BEFORE
    // its non-ready push), leaving the proxy unregistered while the instance reads ready.
    if (previous === undefined) return { ok: true, action: 'revoked', reason, recovery }
    records.delete(id)
    const planeHandle = deps.plane()
    if (planeHandle !== null) {
      try {
        planeHandle.unregisterInstanceTransport(previous.connectionId)
      } catch (error) {
        // Never throw out of the commit entry (a refresh leg awaits nothing).
        warn(`registration revoke failed for ${id}: ${sanitizeErrorText(describeError(error))}`)
      }
    }
    // Fence the generation of the record that was ACTUALLY revoked, not the live one:
    // a late refresh/register for that old tunnel incarnation must not resurrect it, while
    // the same-id auto-recovery that already advanced the tunnel may register its new
    // generation (and legitimately restarts the numeric generation at 1).
    const live = deps.live(id)
    const recordIncarnation = recordIncarnations.get(id)
    recordIncarnations.delete(id)
    if (live !== null) {
      const fenceIncarnation = recordIncarnation ?? live.incarnation
      const existing = tombstones.get(id)
      // One tombstone per id: keep the FIRST fence of an incarnation, widen it only
      // for a later generation of the SAME incarnation; a re-created incarnation
      // starts a new resource and must not inherit the old numeric fence.
      if (existing === undefined || existing.incarnation !== fenceIncarnation) {
        tombstones.set(id, { incarnation: fenceIncarnation, transportGen: previous.transportGen })
      } else if (previous.transportGen > existing.transportGen) {
        tombstones.set(id, { incarnation: fenceIncarnation, transportGen: previous.transportGen })
      }
    }
    return { ok: true, action: 'revoked', reason, recovery }
  }

  function registerOrHealth(
    request: Exclude<CommitRequest, { kind: 'revoke' }>,
    live: LiveRegistrationState,
    ready: ReadyFacts,
  ): CommitOutcome {
    const planeHandle = deps.plane()
    if (planeHandle === null) return { ok: false, reason: 'not-ready' }
    const previous = records.get(request.id)
    const sourceFingerprint = deps.sourceFingerprint?.(live.spec)
    if (sourceFingerprint === null) return { ok: false, reason: 'stale-generation' }
    const sameTransport =
      previous !== undefined &&
      previous.transportGen === live.transportGen &&
      recordIncarnations.get(request.id) === live.incarnation &&
      previous.facts.sourceFingerprint === sourceFingerprint
    if (request.kind === 'health') {
      if (!sameTransport) return { ok: false, reason: 'stale-generation' }
      planeHandle.setInstanceTransportHealth(previous.connectionId, ready.health)
      const next: ActiveRegistration = { ...previous, health: ready.health }
      records.set(request.id, next)
      return { ok: true, action: 'health-only', registration: viewOf(next) }
    }
    const renewing = request.kind === 'renew'
    const authorized = authorizationFor(live, ready, renewing ? request.cookie : undefined)
    if (
      renewing &&
      (!sameTransport ||
        previous.recordGen !== request.recordGen ||
        !authorized.ok ||
        authorized.scope !== previous.scope ||
        authorized.headers?.cookie !== request.cookie)
    )
      return { ok: false, reason: 'stale-generation' }
    if (!authorized.ok) {
      return revokedOutcome(request.id, 'auth-failed', { url: ready.url, scope: authorized.scope })
    }
    const facts = {
      ...factsFor(live, ready, authorized),
      ...(sourceFingerprint === undefined ? {} : { sourceFingerprint }),
    }
    const targetKey = registrationKey(facts)
    const connectionId = connectionIdForRawInstance(live.spec.id, live.spec.kind)
    let proxyError: unknown = null
    const action = applyTransportRegistration(sameTransport ? previous.targetKey : undefined, targetKey, {
      setHealth: () => planeHandle.setInstanceTransportHealth(connectionId, ready.health),
      register: () => {
        try {
          planeHandle.registerInstanceTransport(connectionId, facts.url, facts.headers, {
            ...(sourceFingerprint === undefined ? {} : { sourceFingerprint }),
            transport: facts.transport,
            health: ready.health,
            ...(renewing ? { renewGatewaySession: true } : {}),
            ...(facts.spkiPin === undefined ? {} : { tls: { spkiPin: facts.spkiPin } }),
            ...(facts.authority === undefined ? {} : { authority: facts.authority }),
            ...(facts.socketPath === undefined ? {} : { socketPath: facts.socketPath }),
          })
        } catch (error) {
          proxyError = error
        }
      },
    })
    if (proxyError !== null) {
      return { ok: false, reason: 'proxy-rejected', error: sanitizeErrorText(describeError(proxyError)) }
    }
    if (action === 'health-only' && previous !== undefined) {
      const next: ActiveRegistration = { ...previous, health: ready.health }
      records.set(request.id, next)
      return { ok: true, action: 'health-only', registration: viewOf(next) }
    }
    const record: ActiveRegistration = {
      id: live.spec.id,
      connectionId,
      state: 'committed',
      recordGen: ++nextRecordGen,
      targetKey,
      scope: authorized.scope,
      facts,
      health: ready.health,
      transportGen: live.transportGen,
    }
    records.set(record.id, record)
    recordIncarnations.set(record.id, live.incarnation)
    tombstones.delete(record.id)
    deps.onRegistered?.(record.id)
    return { ok: true, action: 'registered', registration: viewOf(record) }
  }

  return {
    commit(request) {
      try {
        if (request.kind === 'revoke') return revokedOutcome(request.id, request.reason, null)
        const live = deps.live(request.id)
        if (live === null || live.ready === null) return { ok: false, reason: 'not-ready' }
        if (live.transportGen !== request.transportGen) return { ok: false, reason: 'stale-generation' }
        const tombstone = tombstones.get(request.id)
        if (
          tombstone !== undefined &&
          tombstone.incarnation === live.incarnation &&
          request.transportGen <= tombstone.transportGen
        ) {
          return { ok: false, reason: 'stale-generation' }
        }
        return registerOrHealth(request, live, live.ready)
      } catch (error) {
        // The commit entry is a non-throwing boundary: the refresh leg runs from a
        // bare timer callback, so a throw here would become a sidecar-fatal
        // unhandledRejection instead of a refused registration.
        const detail = sanitizeErrorText(describeError(error))
        warn(`registration commit failed for ${request.id}: ${detail}`)
        return { ok: false, reason: 'internal-error', error: detail }
      }
    },
    snapshot(id) {
      const record = records.get(id)
      return record === undefined ? undefined : viewOf(record)
    },
    renewalTarget(id) {
      const record = records.get(id)
      if (record?.facts.headers?.cookie === undefined) return null
      const { url, spkiPin, authority, socketPath } = record.facts
      const origin = gatewaySessionOriginForUrl(url, spkiPin, authority, record.scope, socketPath)
      return origin === null ? null : { origin, recordGen: record.recordGen, transportGen: record.transportGen }
    },
    snapshotForSync(id, recordGen) {
      const record = records.get(id)
      if (record === undefined || record.recordGen !== recordGen) return undefined
      return {
        ...record,
        facts: {
          ...record.facts,
          ...(record.facts.headers === undefined ? {} : { headers: { ...record.facts.headers } }),
        },
      }
    },
    currentRecordGen(id) {
      return records.get(id)?.recordGen
    },
    dispose() {
      records.clear()
      tombstones.clear()
      recordIncarnations.clear()
    },
  }
}
