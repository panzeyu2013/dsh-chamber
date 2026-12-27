/**
 * Client projection of generated Typert Remote descriptors: contributions install
 * traced `remote:<namespace>` services; no JavaScript Proxy participates in method
 * lookup, invocation, or type exposure.
 *
 * chamber fork: per-entry base-path patch — `apply(ctx)` reads the entry
 * Context's source-bound or public base path and threads it into
 * `RemoteStreamMuxClient` so the stream socket lands under the proxy prefix —
 * plus the G43 carrier-code judgement: a retryable carrier loss is an error whose
 * `code` is `gateway/carrier-lost` (never a Host RemoteError), so a domain
 * `ended()` may request a reconnect without importing the carrier class.
 */

import { Service } from '@deepseek-ai/cordis'
import { RemoteError, isRemoteUplinkItem, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
export type { TypertGatewayFaultDetails } from '../remote-error-codes.ts'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { recoveryOverridesForTransport } from '@deepseek-ai/dsh-client-connection/client'
import type {
  ConnectionHandle,
} from '@deepseek-ai/dsh-client-connection/client'
import type {
  InvocationDescriptor,
  TypertClientEventListener,
  TypertClientRemote,
  RemoteFailure,
  RemoteResult,
  RemoteStreamHandle,
  TypertCodec,
  TypertDisposer,
  TypertRemoteContribution,
  TypertRemoteEvent,
  TypertRemoteNamespaceMap,
} from '@deepseek-ai/dsh-typert-protocol'
import {
  ClientUplinkQueue,
  isRemoteStreamCarrierFailure,
  RemoteStreamCarrierError,
  RemoteStreamMuxClient,
  type RemoteStreamCarrierFailure,
} from './stream-client.ts'
import { ClientRemoteEvents } from './remote-events.ts'
import { SESSION_EVENTS_RESPONSE_LOST } from './journal-stream.ts'
import {
  RemoteStream,
  type RemoteStreamOptions,
} from './remote-stream.ts'
import { readInjectionHarness, wrapOpenWithInjection } from '@dsh-chamber/dsh-stream-state'
import { createCarrierFailureReporter, reportStreamCarrierFailures } from './stream-carrier-fact.ts'
import { createStreamForensicsReporter, installStreamForensicsSnapshotBridge } from './stream-forensics.ts'

export { isRemoteStreamCarrierFailure, RemoteStreamCarrierError, RemoteStreamMuxClient } from './stream-client.ts'
export type { RemoteStreamCarrierFailure } from './stream-client.ts'
export { RemoteJournalStream } from './journal-stream.ts'
export type {
  RemoteJournalChange,
  RemoteJournalFrame,
  RemoteJournalStreamOptions,
  RemoteStreamFactory,
} from './journal-stream.ts'
export { RemoteStream } from './remote-stream.ts'
export type { RemoteStreamItem, RemoteStreamOptions } from './remote-stream.ts'
export { RemoteSnapshotStream } from './snapshot-stream.ts'
export type { RemoteSnapshotStreamOptions } from './snapshot-stream.ts'

interface MountToken {
  active: boolean
  readonly abort: AbortController
}

interface ScopedProjection {
  readonly context: string
  readonly wire: string
  readonly codec: TypertCodec
  readonly parameterIndex?: number
}

interface DirectMethod {
  readonly descriptor: InvocationDescriptor
  readonly token: MountToken
}

interface ScopedMethod extends DirectMethod {
  readonly projection: ScopedProjection
}

interface RemoteMethodRecord {
  direct?: DirectMethod
  scoped?: ScopedMethod
}

interface BoundContextIdentity {
  readonly value: unknown
}

interface PreparedClientInvocation {
  readonly endpoint: string
  readonly args: Readonly<Record<string, unknown>>
  readonly signal: AbortSignal
}

interface RemoteNamespaceHandle {
  readonly service: RemoteNamespaceService
  readonly fiber: Fiber
}

interface NamespaceTransition {
  readonly fiber: Fiber
  readonly phase: 'starting' | 'retiring'
  readonly settled: Promise<unknown>
}

interface LoaderReadiness {
  await(): Promise<unknown>
}

/** One descriptor's mounted variants, for the group disposer to unwind. */
interface InstalledMethod {
  readonly descriptor: InvocationDescriptor
  readonly token: MountToken
  direct: boolean
  scoped: boolean
}

/** Typed Remote service augmented by generated direct namespaces and Gateway stream supervision. */
export interface ClientRemote extends TypertClientRemote {
  /**
   * Create an independently cancellable, reconnecting logical stream.
   * Requires interactions=answer; passive Clients use generated stream methods.
   * @param options - domain-owned opener and generation-end classification.
   * @returns a single-consumer stream annotated with physical generation ids.
   */
  $stream<Item>(options: RemoteStreamOptions<Item>): RemoteStream<Item>
  /**
   * Fixed Host facts as plain reads: no store, subscription, or generation counter.
   * `home` is undefined until the first ready frame, then reflects the latest one.
   */
  readonly $host: RemoteHostFacts
}

/** The fixed Host facts exposed on `ctx.remote.$host`. */
export interface RemoteHostFacts {
  /** Host home directory from the ready frame, undefined before it. */
  readonly home: string | undefined
  /** Whether the carrier connects to the local Host. */
  readonly isLoopback: boolean
}

/** Flat Cordis service keys matching the runtime `remote:<namespace>` services. */
type RemoteNamespaceContext = {
  [K in keyof TypertRemoteNamespaceMap as `remote:${K & string}`]: TypertRemoteNamespaceMap[K]
}

declare module '@deepseek-ai/cordis' {
  interface Context extends RemoteNamespaceContext {
    /** Generated Remote namespaces selected by the Client assembly. */
    remote: ClientRemote
  }
}

/** Required Client services: the Typert registry and the existing Connection carrier. */
export const inject = ['typert', 'connection']

/** Install the typed Client Remote service. */
export function apply(ctx: Context): void {
  new ClientRemoteService(ctx, chamberBasePathOf(ctx))
}

/** chamber patch: read the per-entry base path bound by the shell before plugin materialization (05 §4) — the same seam the connection fork reads. */
function chamberBasePathOf(ctx: Context): string | undefined {
  return (ctx.get('chamberSourceBoundBasePath', false) ?? ctx.get('chamberBasePath', false)) as string | undefined
}

class ClientRemoteService extends Service implements ClientRemote {
  private readonly ownerCtx: Context
  private readonly connection: ConnectionHandle
  private readonly namespaces = new Map<string, RemoteNamespaceHandle>()
  private readonly namespaceTransitions = new Map<string, NamespaceTransition>()
  private hostFacts: RemoteHostFacts | undefined
  private readonly streams: RemoteStreamMuxClient
  private readonly events: ClientRemoteEvents | undefined
  private readonly sessionOpenGate: {
    waitForProbe?(signal: AbortSignal, address: unknown): Promise<void> | undefined
    wait(signal: AbortSignal, request: unknown): (() => void) | Promise<(() => void) | undefined> | undefined
  } | undefined
  /** chamber (design 14 §D4): page-level carrier-failure fact for the active source (diagnostics only). */
  private readonly reportCarrierFailure: (error: unknown) => void
  private mutations = Promise.resolve()

  constructor(ctx: Context, basePath = '') {
    super(ctx, 'remote')
    this.ownerCtx = ctx
    this.sessionOpenGate = ctx.get('chamberSessionOpenGate', false) as ClientRemoteService['sessionOpenGate']
    this.reportCarrierFailure = createCarrierFailureReporter({
      // Same seam the sidebar/layout forks read (published by the shell per boot).
      instanceId: (ctx as { readonly chamberInstanceId?: string }).chamberInstanceId,
    })
    // chamber patch: bounded lifecycle forensics — these page events name the
    // transition and caller, so investigation does not depend on renderer DevTools.
    const chamberInstanceId = (ctx as { readonly chamberInstanceId?: string }).chamberInstanceId
    const forensics = createStreamForensicsReporter({ instanceId: chamberInstanceId })
    // A page probe can flush the retained tail; the bridge is a no-op outside a DOM.
    installStreamForensicsSnapshotBridge(forensics, chamberInstanceId)
    const connection = ctx.get('connection') as ConnectionHandle
    this.connection = connection
    // The page injects the same source port into Connection and Gateway. A
    // loader may need its eager socket before the event generation starts.
    const admission = ctx.get('chamberRecovery', false) as {
      acquireCarrier(attempt: AbortController): Promise<import('./stream-auth.ts').CarrierPermit>
      onDispose(listener: () => void): () => void
    } | undefined
    this.streams = new RemoteStreamMuxClient({
      basePath,
      forensics,
      ...(admission ? { admitCarrier: (attempt: AbortController) => admission.acquireCarrier(attempt) } : {}),
      openSocket: path => connection.openWebSocket(path),
      waitForReconnect: connection.interactions === 'answer',
      generation: () => connection.generation.getSnapshot(),
    })
    const unsubscribeRetirement = admission?.onDispose(() => {
      // A healthy socket no longer has a handshake lease. Retirement must
      // sever it even if unloading a Remote event handler is still pending.
      void this.streams.close().catch(error => { console.error('[api-gateway] source socket disposal failed', error) })
    })
    const unsubscribeForensics = connection.generation.subscribe(() => {
      const active = connection.generation.getSnapshot()
      forensics(
        active === undefined ? 'generation-lost' : 'generation-ready',
        active === undefined ? 'connection generation replaced' : 'generation ' + String(active.id),
      )
    })
    if (connection.interactions === 'answer') {
      this.events = new ClientRemoteEvents(
        ctx,
        connection,
        (endpoint, payload, signal) => this.openRemoteStream(endpoint, payload, signal),
      )
    }
    // API callers retain a lifecycle socket even when they do not receive events.
    // HTTP dispatch never waits for this independent connection attempt.
    if (connection.rpc.open === undefined) this.streams.start()
    let disposed = false
    let loop: ReturnType<ConnectionHandle['start']> | undefined
    // Give cold remote transports a longer readiness window. Connection retains
    // the rest of this entry's synced recovery policy.
    const recoveryOverrides = recoveryOverridesForTransport(
      (ctx as { readonly chamberTransport?: unknown }).chamberTransport,
    )
    const start = (): void => {
      if (disposed || connection.interactions === 'none') return
      if (connection.rpc.open === undefined) {
        if (admission) this.streams.useGenerationRecovery()
        this.streams.start()
      }
      loop = connection.start({
        onConnected: () => { this.ownerCtx.emit('connection/reset') },
        onReconnectRequested: () => {
          if (connection.rpc.open === undefined) this.streams.reconnect()
        },
      }, recoveryOverrides)
    }
    const loader = ctx.get('loader') as LoaderReadiness | undefined
    if (loader === undefined) start()
    else void loader.await().then(start, () => {})
    ctx.effect(() => async () => {
      disposed = true
      unsubscribeRetirement?.()
      unsubscribeForensics()
      loop?.stop()
      await Promise.all([this.events?.dispose(), this.streams.close()])
    }, 'api-gateway.client.transport')
  }

  $waitForJournalProbe(address: unknown, signal: AbortSignal): Promise<void> | undefined {
    return this.sessionOpenGate?.waitForProbe?.(signal, address)
  }

  $stream<Item>(options: RemoteStreamOptions<Item>): RemoteStream<Item> {
    if (this.connection.interactions === 'none') {
      throw new Error('client api: $stream requires interactions=answer; use a generated stream method')
    }
    // chamber patch: upstream plumbs carrierFailed but nothing consumes it, so with
    // the retry patch a sustained carrier fault would be invisible; publish the fact here.
    const carrierFailed = options.carrierFailed
    return new RemoteStream(this.connection, {
      ...options,
      // Acceptance injection seam (P1): no-op unless a harness is installed in the
      // page. append-silent starves the consumer after bytes arrived; break-streams
      // throws the retryable carrier error the retry lane already owns.
      open: wrapOpenWithInjection(options.open, {
        name: options.name,
        harness: () => readInjectionHarness(globalThis),
        makeBreakError: reason => new RemoteStreamCarrierError(reason),
      }),
      carrierFailed: (error: RemoteStreamCarrierFailure): void => {
        carrierFailed?.(error)
        this.reportCarrierFailure(error)
      },
    })
  }

  get $host(): RemoteHostFacts {
    // Identity-stable: readers compare by reference, so a fresh object is minted only
    // when the fact changed. isLoopback is fixed for the page lifetime.
    const home = this.connection.generation.getSnapshot()?.host.home
    if (this.hostFacts === undefined || this.hostFacts.home !== home) {
      this.hostFacts = { home, isLoopback: this.connection.isLoopback }
    }
    return this.hostFacts
  }

  async $mount(contribution: TypertRemoteContribution): ReturnType<TypertClientRemote['$mount']> {
    const callerCtx = this.ctx
    const owned = callerCtx.effect(
      () => this.mountAfterTransitions(callerCtx, contribution),
      `api-gateway.client.$mount(${JSON.stringify(contribution.package)})`,
    )
    await owned
    return async () => { await owned() }
  }

  $on<Event extends TypertRemoteEvent>(
    event: Event,
    listener: TypertClientEventListener<Event>,
  ): () => void {
    if (this.events === undefined) throw new Error('client api: forwarded events require interactions=answer')
    return this.events.subscribe(this.ctx, event, listener)
  }

  /**
   * Open one Remote stream and normalize a worker-local carrier's structural failures.
   * chamber (design 14 §D4): the streams opened here never pass through
   * `$stream`'s RemoteStream, so their already-classified carrier failures are
   * reported at THIS boundary through the client's one reporter. The reporter is
   * idempotent per failure, so a generated stream nested inside a `$stream`
   * RemoteStream still publishes exactly one page fact.
   * The uplink reaches `connection.rpc.open` verbatim, so a worker-local carrier that ignores
   * the uplink argument (an older shell) would leave `send`/`end` queued without an error:
   * the shell-side opener owns that half. The in-repo production path is the mux below, whose
   * pump drains the same queue.
   * @param uplink - the Client's items: each is sent as an `item` frame, its end as `end`; its `return()`
   * runs when the stream finishes, and its failure cancels the stream and fails the downlink.
   */
  private openRemoteStream(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    uplink?: AsyncIterable<unknown>,
    noConnection = `client api: ${endpoint} has no active Connection`,
  ): AsyncIterable<unknown> {
    const connection = this.ownerCtx.get('connection')
    if (connection === undefined) throw new Error(noConnection)
    const open = (): AsyncIterable<unknown> => {
      const local = connection.rpc.open?.('/api', endpoint, payload, signal, uplink)
      return local === undefined
        ? this.streams.open(endpoint, payload, signal, uplink)
        : normalizeConnectionStream(local)
    }
    const gate = endpoint === 'session/follow' ? this.sessionOpenGate : undefined
    const paced = async function* (): AsyncGenerator<unknown> {
      let releaseOpening = await gate?.wait(signal, (payload as { args?: { request?: unknown } })?.args?.request)
      try {
        signal.throwIfAborted()
        for await (const item of open()) {
          releaseOpening?.()
          releaseOpening = undefined
          yield item
        }
      } finally {
        releaseOpening?.()
      }
    }
    const source = gate === undefined ? open() : paced()
    // chamber patch (G43 carrier code): the retry lane classifies a carrier loss by its
    // `gateway/carrier-lost` code, not by class identity — a domain `ended()` may return a
    // plain Error with that code. A Host RemoteError never counts, and the auth close code is
    // still judged FIRST in remote-stream.ts (a stale credential is terminal, not retryable).
    return reportStreamCarrierFailures(
      source,
      error => isRemoteStreamCarrierFailure(error),
      this.reportCarrierFailure,
    )
  }

  // Queue the mutation itself; a Cordis lifecycle promise must settle outside this queue.
  private enqueue<T>(operation: () => T): Promise<T> {
    const result = this.mutations.then(operation, operation)
    this.mutations = result.then(() => undefined, () => undefined)
    return result
  }

  private async mountAfterTransitions(
    callerCtx: Context,
    contribution: TypertRemoteContribution,
  ): Promise<TypertDisposer> {
    const groups = new Map<string, InvocationDescriptor[]>()
    for (const descriptor of contribution.descriptors) {
      const group = groups.get(descriptor.namespace)
      if (group === undefined) groups.set(descriptor.namespace, [descriptor])
      else group.push(descriptor)
    }
    while (true) {
      const attempt = await this.enqueue(() => {
        const waiting: Promise<unknown>[] = []
        for (const name of groups.keys()) {
          const transition = this.namespaceTransitions.get(name)
          if (transition === undefined) continue
          // ctx.plugin() returns an awaitable wrapper around the underlying fiber.
          const provider = transition.fiber.ctx.fiber
          // A just-started fiber may already be stable while publication is queued.
          if ((transition.phase === 'retiring' || provider.inertia !== undefined) && dependsOnProvider(callerCtx.fiber, provider)) {
            throw new Error(`client api: cannot mount ${JSON.stringify(name)} while the caller depends on the ${transition.phase} provider`)
          }
          waiting.push(transition.settled)
        }
        return waiting.length === 0
          ? { mounted: this.mountContribution(callerCtx, contribution, groups) }
          : { waiting: Promise.allSettled(waiting) }
      })
      if (attempt.mounted !== undefined) return attempt.mounted
      await attempt.waiting
    }
  }

  private async mountContribution(
    callerCtx: Context,
    contribution: TypertRemoteContribution,
    groups: ReadonlyMap<string, readonly InvocationDescriptor[]>,
  ): Promise<TypertDisposer> {
    this.validateContribution(contribution)
    const disposeRemote = callerCtx.typert.remotes.register(contribution)
    // Start every group in the same mutation so competing mounts see all pending providers.
    const results = await Promise.allSettled([...groups].map(([name, descriptors]) => this.installNamespace(name, descriptors)))
    const cleanups = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []).reverse()
    cleanups.push(disposeRemote)
    const dispose = async (): Promise<void> => {
      // Revoke tokens and start provider disposal here; Cordis may need this queue again to drain dependents.
      const { settled } = await this.enqueue(() => ({ settled: Promise.allSettled(cleanups.map(async cleanup => cleanup())) }))
      const failed = (await settled).find(result => result.status === 'rejected')
      if (failed !== undefined) throw failed.reason
    }
    const failed = results.find(result => result.status === 'rejected')
    if (failed === undefined) return dispose
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([failed.reason, cleanupError], 'client api: Remote mount and rollback failed', { cause: failed.reason })
    }
    throw failed.reason
  }

  private validateContribution(contribution: TypertRemoteContribution): void {
    const direct = new Map<string, Set<string>>()
    const scoped = new Map<string, Set<string>>()
    const add = (
      table: Map<string, Set<string>>,
      descriptor: InvocationDescriptor,
      kind: 'direct' | 'scoped',
    ): void => {
      const methods = table.get(descriptor.namespace) ?? new Set<string>()
      if (methods.has(descriptor.method)) {
        throw new Error(`client api: contribution repeats ${kind} method ${endpointOf(descriptor)}`)
      }
      methods.add(descriptor.method)
      table.set(descriptor.namespace, methods)
      const namespace = this.namespaces.get(descriptor.namespace)?.service
      if (namespace?.has(kind, descriptor.method) === true) {
        throw new Error(`client api: ${kind} method ${endpointOf(descriptor)} is already mounted`)
      }
    }
    for (const descriptor of contribution.descriptors) {
      requireStrictDescriptor(descriptor)
      if (descriptor.invocation.kind === 'direct') add(direct, descriptor, 'direct')
      if (scopedProjection(descriptor) !== undefined) add(scoped, descriptor, 'scoped')
    }
    const namespaces = new Set([...direct.keys(), ...scoped.keys()])
    for (const namespace of namespaces) {
      const service = this.namespaces.get(namespace)?.service
      if (service === undefined) {
        if (namespace in this) {
          throw new Error(`client api: namespace ${JSON.stringify(namespace)} conflicts with the Remote service`)
        }
        const serviceKey = remoteServiceKey(namespace)
        const property = this.ownerCtx.reflect.props[serviceKey]
        if (property?.type === 'accessor' || this.ownerCtx.get(serviceKey) !== undefined) {
          throw new Error(`client api: namespace ${JSON.stringify(namespace)} conflicts with an existing Remote namespace`)
        }
      }
      for (const method of new Set([...(direct.get(namespace) ?? []), ...(scoped.get(namespace) ?? [])])) {
        if (service === undefined) RemoteNamespaceService.assertMethodAvailable(namespace, method)
        else service.assertMethodAvailable(method)
      }
    }
  }

  /**
   * Mount one namespace's descriptor group with no visibility gap: a fresh namespace
   * installs its whole group synchronously inside its fiber's apply (so a plugin
   * parked on the service never observes it without those methods); an existing
   * namespace takes the group in one synchronous step.
   * @returns disposer unmounting the group and the namespace once empty.
   */
  private async installNamespace(
    name: string,
    descriptors: readonly InvocationDescriptor[],
  ): Promise<TypertDisposer> {
    let namespace = this.namespaces.get(name)
    let installed: InstalledMethod[]
    if (namespace === undefined) {
      ({ namespace, installed } = await this.createNamespace(name, descriptors))
    } else {
      installed = installMethods(namespace.service, descriptors)
    }
    const handle = namespace
    return async () => {
      for (const method of [...installed].reverse()) {
        /* v8 ignore next -- Cordis effect disposers are idempotent and invoke this cleanup at most once. */
        if (!method.token.active) continue
        method.token.active = false
        method.token.abort.abort()
        if (method.scoped) handle.service.remove('scoped', method.descriptor.method, method.token)
        if (method.direct) handle.service.remove('direct', method.descriptor.method, method.token)
      }
      await this.retireNamespace(name, handle)
    }
  }

  private createNamespace(
    name: string,
    descriptors: readonly InvocationDescriptor[],
  ): Promise<{ namespace: RemoteNamespaceHandle; installed: InstalledMethod[] }> {
    let service: RemoteNamespaceService | undefined
    let installed: InstalledMethod[] | undefined
    const fiber = this.ownerCtx.plugin({
      name: remoteServiceKey(name),
      apply: (ctx: Context) => {
        service = new RemoteNamespaceService(
          ctx,
          name,
          (direct, scoped, caller, args) => this.invokeMethod(direct, scoped, caller, args),
        )
        // Same synchronous window as the service registration: dependents unparked by
        // the service run only after the methods exist.
        installed = installMethods(service, descriptors)
      },
    })
    const ready = Promise.resolve(fiber).then(() => {
      /* v8 ignore next 3 -- a settled namespace fiber synchronously constructs its Service and installs the group. */
      if (service === undefined || installed === undefined) {
        throw new Error(`client api: namespace ${JSON.stringify(name)} did not start`)
      }
      const namespace = { service, fiber }
      this.namespaces.set(name, namespace)
      return { namespace, installed }
    }, async error => {
      await fiber.dispose()
      throw error
    })
    this.trackNamespaceTransition(name, { fiber, phase: 'starting', settled: ready })
    return ready
  }

  private retireNamespace(name: string, namespace: RemoteNamespaceHandle): Promise<void> | undefined {
    if (!namespace.service.empty || this.namespaces.get(name) !== namespace) return
    this.namespaces.delete(name)
    const retirement = Promise.resolve().then(namespace.fiber.dispose)
    this.trackNamespaceTransition(name, { fiber: namespace.fiber, phase: 'retiring', settled: retirement })
    return retirement
  }

  private trackNamespaceTransition(name: string, transition: NamespaceTransition): void {
    this.namespaceTransitions.set(name, transition)
    const forget = (): void => {
      if (this.namespaceTransitions.get(name) === transition) this.namespaceTransitions.delete(name)
    }
    void transition.settled.then(forget, forget)
  }

  private invokeMethod(
    direct: DirectMethod | undefined,
    scoped: ScopedMethod | undefined,
    callerCtx: Context,
    values: readonly unknown[],
  ): Promise<RemoteResult<unknown>> | RemoteStreamHandle<unknown, unknown> {
    if (scoped !== undefined) {
      const adapter = this.ownerCtx.typert.contexts.getClient(scoped.projection.context)
      const identity = adapter?.identity(callerCtx)
      if (identity !== undefined) {
        return this.invokeSelected(
          scoped.descriptor,
          scoped.projection,
          scoped.token,
          callerCtx,
          values,
          { value: identity },
        )
      }
    }
    if (direct !== undefined) {
      return this.invokeSelected(direct.descriptor, undefined, direct.token, callerCtx, values)
    }
    if (scoped !== undefined) {
      return this.invokeSelected(scoped.descriptor, scoped.projection, scoped.token, callerCtx, values)
    }
    throw new Error('client api: Remote method is no longer mounted')
  }

  private invokeSelected(
    descriptor: InvocationDescriptor,
    projection: ScopedProjection | undefined,
    token: MountToken,
    callerCtx: Context,
    values: readonly unknown[],
    boundIdentity?: BoundContextIdentity,
  ): Promise<RemoteResult<unknown>> | RemoteStreamHandle<unknown, unknown> {
    if (descriptor.mode === 'stream') {
      return this.invokeStream(descriptor, projection, token, callerCtx, values, boundIdentity)
    }
    return this.invoke(descriptor, projection, token, callerCtx, values, boundIdentity)
  }

  private async invoke(
    descriptor: InvocationDescriptor,
    projection: ScopedProjection | undefined,
    token: MountToken,
    callerCtx: Context,
    values: readonly unknown[],
    boundIdentity?: BoundContextIdentity,
  ): Promise<RemoteResult<unknown>> {
    const endpoint = endpointOf(descriptor)
    if (!token.active) return withdrawn(endpoint)
    const prepared = this.prepareInvocation(descriptor, projection, token, callerCtx, values, boundIdentity)
    const connection = this.ownerCtx.get('connection')
    if (connection === undefined) throw new Error(`client api: ${endpoint} has no active Connection`)
    try {
      const result = await connection.rpc.call('/api', endpoint, { args: prepared.args }, prepared.signal)
      if (!mountActive(token)) return withdrawn(endpoint)
      // A caller abort that raced the wire round-trip is still a cancellation, even
      // when the carrier answered success first. The check also precedes an error
      // reply (upstream order): once the caller cancelled, a host failure that
      // arrived after the intent never overwrites the cancellation code.
      prepared.signal.throwIfAborted()
      if (!result.ok) return { ok: false, error: rebuiltFailure(result.error) }
      // Unary results carrying type-specific values (binary fields and the like)
      // must pass their codec's decoder before the caller sees them, exactly as
      // the upstream client half does; stream items stay as the Host produced them.
      const value = descriptor.result.mode === 'strict' && descriptor.result.decode !== undefined
        ? descriptor.result.decode(result.value)
        : result.value
      return { ok: true, value }
    } catch (error) {
      // Carrier throws are call outcomes, not assembly faults, so they join the same
      // branch; a caller-aborted call is a cancellation even when the local throw wins
      // the race against the wire round-trip.
      if (prepared.signal.aborted) return cancelledFailure(endpoint, error)
      return carrierFailure(endpoint, error)
    }
  }

  /** Open the logical stream now and hand back its handle; `send()` before the first read queues behind the `open` frame. */
  private invokeStream(
    descriptor: InvocationDescriptor,
    projection: ScopedProjection | undefined,
    token: MountToken,
    callerCtx: Context,
    values: readonly unknown[],
    boundIdentity?: BoundContextIdentity,
  ): ClientStreamHandle {
    const endpoint = endpointOf(descriptor)
    if (!token.active) throw new Error(withdrawn(endpoint).error.message)
    const prepared = this.prepareInvocation(descriptor, projection, token, callerCtx, values, boundIdentity)
    // chamber (G43): the generated stream's uplink half is wired here. The queue
    // is handed to the selected carrier (in-process Host decoder or the mux pump)
    // so `send`/`end` reach the Host instead of being dropped; the handle owns the
    // logical stream's one generation and disposes it by aborting that generation.
    const generation = new AbortController()
    const uplink = new ClientUplinkQueue(endpoint)
    const downlink = this.openRemoteStream(
      endpoint,
      { args: prepared.args },
      AbortSignal.any([prepared.signal, generation.signal]),
      uplink,
    )
    return new ClientStreamHandle(endpoint, downlink, uplink, generation, token)
  }

  private prepareInvocation(
    descriptor: InvocationDescriptor,
    projection: ScopedProjection | undefined,
    token: MountToken,
    callerCtx: Context,
    values: readonly unknown[],
    boundIdentity?: BoundContextIdentity,
  ): PreparedClientInvocation {
    const endpoint = endpointOf(descriptor)
    const expected = descriptor.parameters.length - (projection?.parameterIndex === undefined ? 0 : 1)
    const hasCallerSignal = descriptor.cancellation !== undefined && values.length === expected + 1
    if (values.length !== expected && !hasCallerSignal) {
      const contract = descriptor.cancellation === undefined
        ? `${String(expected)} argument(s)`
        : `${String(expected)} business argument(s) plus an optional AbortSignal`
      throw new Error(
        `client api: ${endpoint} expected ${contract}, got ${String(values.length)}`,
      )
    }
    const args = Object.create(null) as Record<string, unknown>
    if (projection !== undefined) {
      const adapter = boundIdentity === undefined
        ? this.ownerCtx.typert.contexts.getClient(projection.context)
        : undefined
      if (boundIdentity === undefined && adapter === undefined) {
        throw new Error(`client api: ${endpoint} has no Client Context adapter for ${JSON.stringify(projection.context)}`)
      }
      const identity = boundIdentity === undefined
        ? adapter?.identity(callerCtx)
        : boundIdentity.value
      if (identity === undefined) {
        throw new Error(`client api: ${endpoint} requires a ${JSON.stringify(projection.context)} Context`)
      }
      args[projection.wire] = parseInput(projection.codec, identity, endpoint, projection.wire)
    }
    let valueIndex = 0
    descriptor.parameters.forEach((parameter, parameterIndex) => {
      if (parameterIndex === projection?.parameterIndex) return
      const value = parseInput(parameter.codec, values[valueIndex], endpoint, parameter.wire)
      if (value !== undefined) args[parameter.wire] = value
      valueIndex += 1
    })
    const callerSignal = hasCallerSignal ? values[expected] as AbortSignal | undefined : undefined
    const signal = callerSignal === undefined
      ? token.abort.signal
      : AbortSignal.any([token.abort.signal, callerSignal])
    return { endpoint, args, signal }
  }
}

/**
 * The handle a generated stream method returns: one generation of one logical
 * stream. The downlink is iterated once; `send`/`end` feed the uplink queue the
 * carrier pump drains; `dispose` aborts the generation and returns the carrier
 * iterator, which sends `cancel` unless a terminal frame arrived, drops what was
 * buffered, and ends the iteration quietly.
 */
class ClientStreamHandle implements RemoteStreamHandle<unknown, unknown> {
  private readonly endpoint: string
  private readonly uplink: ClientUplinkQueue
  private readonly generation: AbortController
  private readonly token: MountToken
  private readonly downlink: AsyncIterator<unknown>
  private primed: Promise<IteratorResult<unknown>> | undefined
  private consumed = false
  private disposed = false

  constructor(
    endpoint: string,
    downlink: AsyncIterable<unknown>,
    uplink: ClientUplinkQueue,
    generation: AbortController,
    token: MountToken,
  ) {
    this.endpoint = endpoint
    this.uplink = uplink
    this.generation = generation
    this.token = token
    this.downlink = downlink[Symbol.asyncIterator]()
    // The carrier opens the logical stream on the first pull; pulling now puts
    // the `open` frame on the wire before any `send()`. The first read is kept
    // for the consumer, and a failure waits for it instead of surfacing here;
    // it also terminates the stream, so the queue closes and `send()` throws.
    this.primed = this.downlink.next()
    void this.primed.catch(() => { this.uplink.close() })
  }

  send(item: unknown): void {
    if (!isRemoteUplinkItem(item)) {
      throw new Error(`client api: ${this.endpoint} uplink item is not a lossless JSON value`)
    }
    this.uplink.push(item)
  }

  end(): void {
    this.uplink.end()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.uplink.close()
    this.generation.abort(new Error(`client api: ${this.endpoint} stream disposed`))
    // Returning the carrier iterator reaches its `finally` even while nobody
    // reads the downlink, so `cancel` goes out now and the pump stops.
    void Promise.resolve(this.downlink.return?.()).catch(() => undefined)
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    if (this.consumed) throw new Error(`client api: ${this.endpoint} stream has one consumer`)
    this.consumed = true
    const iteration = this.iterate()
    return {
      next: () => iteration.next(),
      // A return before the first read ends a generator that never started, so its finally would not dispose.
      return: (value?: unknown) => {
        this.dispose()
        return iteration.return(value)
      },
    }
  }

  private async *iterate(): AsyncGenerator {
    try {
      while (true) {
        const next = await (this.primed ?? this.downlink.next())
        this.primed = undefined
        if (this.disposed || next.done === true) return
        if (!mountActive(this.token)) throw new Error(withdrawn(this.endpoint).error.message)
        yield next.value
      }
    } catch (error) {
      if (this.disposed) return
      throw error
    } finally {
      this.dispose()
      await this.downlink.return?.()
    }
  }
}

type InvokeRemote = (
  direct: DirectMethod | undefined,
  scoped: ScopedMethod | undefined,
  callerCtx: Context,
  args: readonly unknown[],
) => Promise<RemoteResult<unknown>> | RemoteStreamHandle<unknown, unknown>

class RemoteNamespaceService extends Service {
  private readonly methods = new Map<string, RemoteMethodRecord>()
  private readonly namespace: string

  static assertMethodAvailable(namespace: string, method: string): void {
    if (REMOTE_NAMESPACE_FIELDS.has(method) || method in RemoteNamespaceService.prototype) {
      throw new Error(`client api: method ${JSON.stringify(`${namespace}/${method}`)} conflicts with its namespace service`)
    }
  }

  constructor(
    ctx: Context,
    name: string,
    private readonly invokeRemote: InvokeRemote,
  ) {
    super(ctx, remoteServiceKey(name))
    this.namespace = name
  }

  assertMethodAvailable(method: string): void {
    RemoteNamespaceService.assertMethodAvailable(this.namespace, method)
    if (method in this && !this.methods.has(method)) {
      throw new Error(`client api: method ${JSON.stringify(`${this.namespace}/${method}`)} conflicts with its namespace service`)
    }
  }

  get empty(): boolean {
    return this.methods.size === 0
  }

  has(kind: 'direct' | 'scoped', method: string): boolean {
    return this.methods.get(method)?.[kind] !== undefined
  }

  installDirect(descriptor: InvocationDescriptor, token: MountToken): void {
    this.install(descriptor.method, 'direct', { descriptor, token })
  }

  installScoped(descriptor: InvocationDescriptor, projection: ScopedProjection, token: MountToken): void {
    this.install(descriptor.method, 'scoped', { descriptor, projection, token })
  }

  private install(method: string, kind: 'direct', value: DirectMethod): void
  private install(method: string, kind: 'scoped', value: ScopedMethod): void
  private install(method: string, kind: 'direct' | 'scoped', value: DirectMethod | ScopedMethod): void {
    this.assertMethodAvailable(method)
    let record = this.methods.get(method)
    const fresh = record === undefined
    record ??= {}
    if (fresh) {
      Object.defineProperty(this, method, {
        configurable: true,
        enumerable: true,
        get: function (this: RemoteNamespaceService): (...args: unknown[]) => unknown {
          const callerCtx = this.ctx
          const current = this.methods.get(method)
          const direct = current?.direct
          const scoped = current?.scoped
          return (...args: unknown[]) => {
            return this.invokeRemote(direct, scoped, callerCtx, args)
          }
        },
      })
      this.methods.set(method, record)
    }
    if (kind === 'direct') record.direct = value
    else record.scoped = value as ScopedMethod
  }

  remove(kind: 'direct' | 'scoped', method: string, token: MountToken): void {
    const record = this.methods.get(method)
    const current = record?.[kind]
    /* v8 ignore next -- duplicate live variants are rejected before installation, so no newer token can replace this one. */
    if (record === undefined || current?.token !== token) return
    if (kind === 'direct') delete record.direct
    else delete record.scoped
    if (record.direct !== undefined || record.scoped !== undefined) return
    this.methods.delete(method)
    Reflect.deleteProperty(this, method)
  }
}

/**
 * Install one descriptor group on a namespace service, unwinding the partial group
 * when a descriptor is refused.
 * @returns per-descriptor records for the group disposer.
 */
function installMethods(
  service: RemoteNamespaceService,
  descriptors: readonly InvocationDescriptor[],
): InstalledMethod[] {
  const installed: InstalledMethod[] = []
  try {
    for (const descriptor of descriptors) {
      const method: InstalledMethod = {
        descriptor,
        token: { active: true, abort: new AbortController() },
        direct: false,
        scoped: false,
      }
      installed.push(method)
      if (descriptor.invocation.kind === 'direct') {
        service.installDirect(descriptor, method.token)
        method.direct = true
      }
      const projection = scopedProjection(descriptor)
      if (projection !== undefined) {
        service.installScoped(descriptor, projection, method.token)
        method.scoped = true
      }
    }
  } catch (error) {
    for (const method of [...installed].reverse()) {
      method.token.active = false
      method.token.abort.abort()
      if (method.scoped) service.remove('scoped', method.descriptor.method, method.token)
      if (method.direct) service.remove('direct', method.descriptor.method, method.token)
    }
    throw error
  }
  return installed
}

const REMOTE_NAMESPACE_FIELDS = new Set(['ctx', 'empty', 'invokeRemote', 'methods', 'name', 'namespace'])

function dependsOnProvider(caller: Fiber, provider: Fiber): boolean {
  // Cordis keeps required implementations alive through dependent teardown. Parent
  // fibers also join their children, so a descendant can keep a provider alive indirectly.
  const dependencies = new Set([caller])
  for (const fiber of dependencies) {
    if (fiber === provider) return true
    dependencies.add(fiber.parent.fiber)
    for (const impl of Object.values(fiber.committed ?? {})) dependencies.add(impl.ctx.fiber)
  }
  return false
}

function remoteServiceKey(namespace: string): `remote:${string}` {
  return `remote:${namespace}`
}

function endpointOf(descriptor: Pick<InvocationDescriptor, 'namespace' | 'method'>): string {
  return `${descriptor.namespace}/${descriptor.method}`
}

function mountActive(token: MountToken): boolean {
  return token.active
}

function scopedProjection(descriptor: InvocationDescriptor): ScopedProjection | undefined {
  if (descriptor.invocation.kind === 'context') {
    return {
      context: descriptor.invocation.context,
      wire: descriptor.invocation.wire,
      codec: descriptor.invocation.codec,
    }
  }
  if (descriptor.scope === undefined) return undefined
  const lookupParameters = descriptor.parameters
    .map((parameter, index) => ({ parameter, index }))
    .filter(candidate => candidate.parameter.source === 'lookup')
  const selected = lookupParameters.length === 1 ? lookupParameters[0] : undefined
  if (selected === undefined
    || selected.parameter.wire !== descriptor.scope.wire
    || selected.parameter.lookup !== descriptor.scope.context) {
    throw new Error(
      `client api: generated Remote ${endpointOf(descriptor)} scope must select its only lookup parameter`,
    )
  }
  return {
    context: descriptor.scope.context,
    wire: descriptor.scope.wire,
    codec: selected.parameter.codec,
    parameterIndex: selected.index,
  }
}

function requireStrictDescriptor(descriptor: InvocationDescriptor): void {
  const endpoint = endpointOf(descriptor)
  for (const parameter of descriptor.parameters) {
    requireStrictCodec(parameter.codec, endpoint, parameter.wire)
  }
  if (descriptor.uplink !== undefined) {
    requireStrictCodec(descriptor.uplink.codec, endpoint, 'uplink')
  }
  if (descriptor.invocation.kind === 'context') {
    requireStrictCodec(descriptor.invocation.codec, endpoint, descriptor.invocation.wire)
  }
}

function requireStrictCodec(codec: TypertCodec, endpoint: string, field: string): void {
  if (codec.mode !== 'strict') {
    throw new Error(`client api: generated Remote ${endpoint} field ${JSON.stringify(field)} has no strict codec`)
  }
}

function parseInput(codec: TypertCodec, value: unknown, endpoint: string, field: string): unknown {
  if (codec.mode !== 'strict') {
    throw new Error(`client api: generated Remote ${endpoint} field ${JSON.stringify(field)} has no strict codec`)
  }
  try {
    // rc.2 removed the eagerly materialized `schema` property; create() returns the
    // same strict schema, memoized on first boundary use. The client-side input
    // gate is the chamber fork's; unary result decode above follows upstream.
    return codec.create().parse(value)
  } catch (cause) {
    throw new Error(`client api: ${endpoint} rejected ${JSON.stringify(field)}`, { cause })
  }
}

/** The namespace retired before or during the call, so no request outcome exists. */
function withdrawn(endpoint: string): Extract<RemoteResult<never>, { readonly ok: false }> {
  return internalFailure(`client api: Remote method ${endpoint} is no longer mounted`)
}

function carrierFailure(endpoint: string, error: unknown): Extract<RemoteResult<never>, { readonly ok: false }> {
  const message = `client api: ${endpoint} failed: ${error instanceof Error ? error.message : String(error)}`
  // Only a thrown local carrier error can carry this in-process cause. Never
  // derive it from a Host's wire message, code, or details in rebuiltFailure().
  if (endpoint === 'session/events' && error instanceof Error
    && 'dshSessionEventsResponseLost' in error && error.dshSessionEventsResponseLost === true) {
    return { ok: false, error: new RemoteError('gateway/internal', message, {}, { cause: SESSION_EVENTS_RESPONSE_LOST }) }
  }
  return internalFailure(message)
}

function cancelledFailure(endpoint: string, cause: unknown): Extract<RemoteResult<never>, { readonly ok: false }> {
  return {
    ok: false,
    error: new RemoteError('gateway/cancelled', `client api: Remote invocation "${endpoint}" was aborted`, {}, { cause }),
  }
}

function internalFailure(message: string): Extract<RemoteResult<never>, { readonly ok: false }> {
  return { ok: false, error: new RemoteError('gateway/internal', message, {}) }
}

/**
 * Whether a caught value is a Remote failure this face delivered or threw: marked
 * instances carry their Host code; anything else is a local fault. The one
 * consumer-facing discrimination point.
 */
export function isRemoteFailure(error: unknown): error is RemoteFailure {
  return remoteErrorOf(error) !== undefined
}

/**
 * Rebuild the wire failure as a local RemoteError so the error branch carries a real
 * Error. The code passes through verbatim: one outside this Client's merged map still
 * surfaces as-is, so a newer Host stays readable.
 */
function rebuiltFailure(error: { code: string; message: string; details: object }): RemoteFailure {
  return new RemoteError(error.code as never, error.message, error.details as never)
}

type MarkedConnectionStreamFailure = Error & {
  readonly dshRemoteStreamFailure?:
    | { readonly kind: 'remote'; readonly code: string; readonly details: object }
    | { readonly kind: 'carrier' }
}

/** Preserve Gateway error classes across a worker transport's separately bundled page half. */
async function *normalizeConnectionStream(source: AsyncIterable<unknown>): AsyncGenerator {
  try {
    yield * source
  } catch (error) {
    if (!(error instanceof Error)) throw error
    const marker = (error as MarkedConnectionStreamFailure).dshRemoteStreamFailure
    if (marker?.kind === 'remote') {
      throw new RemoteError(marker.code as never, error.message, marker.details as never)
    }
    if (marker?.kind === 'carrier') {
      throw new RemoteStreamCarrierError(error.message, { cause: error })
    }
    throw error
  }
}
