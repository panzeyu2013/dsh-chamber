import { execIdentityChanged } from './roster-change.ts'
import type { InstanceState } from './transport-instance-state.ts'
import type { HostKeyGuard } from './host-key.ts'
import type { SpawnOptions } from 'node:child_process'
import { onTransportChildEnd } from './transport-child-shutdown.ts'
import { describeError } from './describe-error.ts'
import type {
  SpawnedProcess,
  TransportExecAction,
  TransportExecResult,
  TransportInstanceSpec,
  TransportProvider,
  TransportRunPayload,
} from './transport-provider.ts'

import { appendLogInternal } from './transport-state.ts'
import type { TransportManager, TransportManagerDeps } from './transport-manager-contract.ts'

interface ExecDeps {
  instances: ReadonlyMap<string, TransportInstanceSpec>
  resolveProvider(spec: TransportInstanceSpec): TransportProvider
  ensureState(id: string): InstanceState
  emitStatus(id: string, state: InstanceState): void
  status: TransportManager['status']
  isDisposed(): boolean
  doSpawn: NonNullable<TransportManagerDeps['spawnFn']>
  stopChild(child: SpawnedProcess): void
  hostKey: HostKeyGuard | undefined
  execTimeoutMs: number
  runExecTimeoutMs: number
  disconnectGraceMs: number
}

/** One set per live generation, including the gaps between multi-step execs.
 * Revocation invalidates callbacks before a child can signal its exit. */
export function createTransportExec({
  instances,
  resolveProvider,
  ensureState,
  emitStatus,
  status,
  isDisposed,
  doSpawn,
  stopChild,
  hostKey,
  execTimeoutMs,
  runExecTimeoutMs,
  disconnectGraceMs,
}: ExecDeps) {
  const active = new WeakMap<InstanceState, Set<SpawnedProcess>>()
  function revoke(state: InstanceState): void {
    const children = active.get(state)
    if (!children) return
    active.delete(state)
    for (const child of children) stopChild(child)
  }
  /** Provider exec channel (ssh: one remote systemd exec). */
  async function exec(
    id: string,
    action: TransportExecAction,
    payload?: TransportRunPayload,
  ): Promise<TransportExecResult> {
    if (isDisposed()) return { ok: false, error: 'transport manager is disposed' }
    const spec = instances.get(id)
    if (spec === undefined) {
      return { ok: false, error: 'ssh instance not found' }
    }
    const providerForSpec = resolveProvider(spec)
    if (providerForSpec.exec === undefined) {
      return { ok: false, error: `exec not supported by transport kind ${spec.kind}` }
    }
    const state = ensureState(id)

    let children = active.get(state)
    if (!children) {
      children = new Set()
      active.set(state, children)
    }
    const execIsCurrent = (): boolean => {
      const current = instances.get(id)
      return (
        !isDisposed() && active.get(state) === children && current !== undefined && !execIdentityChanged(spec, current)
      )
    }
    const trackedSpawn = (command: string, args: readonly string[], spawnOptions: SpawnOptions) => {
      // Multi-stage execs (write-file then read-back) may request another child
      // after an await: never let an old-spec saga spawn after retarget/delete/
      // dispose — throwing releases the just-acquired askpass lease.
      if (!execIsCurrent()) throw new Error('exec superseded by connection change')
      const child = doSpawn(command, args, spawnOptions)

      children.add(child)
      onTransportChildEnd(child, () => children.delete(child))
      if (!execIsCurrent()) stopChild(child)
      return child
    }
    try {
      const result = await providerForSpec.exec(
        spec,
        action,
        {
          spawnFn: trackedSpawn,
          execTimeoutMs,
          runTimeoutMs: runExecTimeoutMs,
          disconnectGraceMs,
          ...(hostKey === undefined ? {} : { knownHosts: hostKey.knownHostsArgs() }),
          log: (level, message) => {
            // Stale-exec guard: never write into a reused/kind-switched instance.
            if (!execIsCurrent()) return
            appendLogInternal(state, level, message)
          },
          setProjection: (execId, key, value) => {
            if (execId === id && key === 'serviceActive') {
              // Stale-exec guard: an ssh-specific projection must never leak onto a reused id.
              if (!execIsCurrent()) return
              state.serviceActive = value
              emitStatus(id, state)
            }
          },
          projection: execId => (execId === id && execIsCurrent() ? status(execId) : null),
        },
        payload,
      )
      // Removal or an ownership-changing same-id edit retires the captured state:
      // a SIGTERM-ignoring provider's old result must never borrow the new incarnation.
      if (!execIsCurrent()) {
        return { ok: false, error: 'exec superseded by connection change' }
      }
      return result
    } catch (execError) {
      // A rejecting provider must never escape IPC as an unhandled rejection.
      const detail = describeError(execError)
      return { ok: false, error: `exec failed: ${detail}` }
    }
  }

  return { exec, revoke }
}
