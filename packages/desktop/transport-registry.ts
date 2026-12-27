/** Persisted transport registry: load/save/list, corrupt-aside recovery and load-health. */
import type { TransportInstanceInput, TransportInstanceSpec, TransportProvider } from './transport-provider.ts'
import { computeRosterChangeSet } from './roster-change.ts'
import {
  createIntentStore,
  type AppSessionId,
  type ConnectionIntentSnapshot,
  type IntentWriteResult,
} from './connection-intent.ts'
import { describeError } from './describe-error.ts'
import type { InstanceState } from './transport-instance-state.ts'

import { parseRoster, readRoster } from './transport-registry-codec.ts'

export type SaveInstancesProvenance = 'authoritative' | 'compensation'

export interface TransportRegistryDeps {
  instances: Map<string, TransportInstanceSpec>
  states: Map<string, InstanceState>
  instancesFile: string
  state: { loadFailure: string | null; incomplete: boolean; droppedCount: number }
  log: (message: string) => void
  warn: (message: string) => void
  writeFileAtomic: (file: string, text: string) => void
  resolveProvider: (entry: { kind?: unknown; transport?: unknown }) => TransportProvider
  connect: (id: string) => void
  disconnect: (id: string) => void
  onSourceRetired?: (sourceId: string) => void
  /** 连接意图接线（本应用会话手动断开 + 权威保存的新增行对账）；缺省 = 功能关闭、行为与今天逐字相同。 */
  intent?: { appSessionId: AppSessionId | null; onInstancesAdded?: (ids: readonly string[]) => void }
}

export function createTransportRegistry(deps: TransportRegistryDeps) {
  const {
    instances,
    states,
    instancesFile,
    state,
    log,
    warn,
    writeFileAtomic,
    resolveProvider,
    connect,
    disconnect,
    onSourceRetired,
  } = deps
  /** 行内意图元数据的单实现（connection-intent.ts）：load/save/intent-write 共用同一序列化面。 */
  const intentStore = createIntentStore({
    session: deps.intent?.appSessionId ?? null,
    write: text => writeFileAtomic(instancesFile, text),
    rows: () => listInstances(),
    onInstancesAdded: deps.intent?.onInstancesAdded,
    warn,
  })

  function loadInstances(): TransportInstanceSpec[] {
    let parsed
    try {
      parsed = readRoster(instancesFile, resolveProvider)
    } catch (error) {
      state.loadFailure = error instanceof Error ? error.message : describeError(error)
      throw error
    }
    if (!parsed) {
      state.loadFailure =
        'ssh-instances file is missing while its preserved .corrupt copy exists; registry contents unknown'
      return listInstances()
    }
    const { rows, originals, dropped, duplicates } = parsed
    if (dropped) warn(`transport-manager: dropped ${dropped} invalid instance(s) from ${instancesFile}`)
    if (duplicates) warn(`transport-manager: dropped ${duplicates} duplicate id(s) from ${instancesFile} (first wins)`)
    state.droppedCount = dropped + duplicates
    state.incomplete = state.droppedCount > 0
    state.loadFailure = null
    return publishRoster(rows, computeRosterChangeSet([...instances.values()], rows), () => {
      intentStore.beginLoad()
      for (const [id, raw] of originals) intentStore.observeRow(raw, id)
    })
  }

  /** Save validates the entire proposal before touching disk or a live transport.
   * A compensating rollback preserves both health gates and disconnect intent. */
  function saveInstances(
    next: TransportInstanceInput[],
    provenance: SaveInstancesProvenance = 'authoritative',
  ): TransportInstanceSpec[] {
    const { rows: kept } = parseRoster(next, resolveProvider, 'save')
    const before = [...instances.values()]
    const changeSet = computeRosterChangeSet(before, kept)
    // C3：入口快照在任何写盘/内存变更之前——补偿回滚恢复它，绝不把用户断开回滚成「无意图」。
    const intentSave = intentStore.beginSave(before)
    // A degraded snapshot can restore memory but must not overwrite an
    // unknown or partially understood file and authorize durable pruning.
    if (provenance === 'compensation' && state.loadFailure !== null) {
      warn(
        `transport-manager: registry load is degraded; skipping the compensation write of ${kept.length} instance(s) (live file left untouched, degraded gate stays closed)`,
      )
    } else if (provenance === 'compensation' && state.incomplete) {
      warn(
        `transport-manager: registry roster is incomplete; skipping the compensation write of ${kept.length} instance(s) (live file left untouched, incomplete gate stays closed)`,
      )
    } else {
      // 唯一的行文件序列化面：spec + 编辑行回填 previous 意图（与 intent 写共用写作纪律）。
      intentStore.writeSave(kept, intentSave)
    }
    // An AUTHORITATIVE write is new registry truth: the file was rebuilt, so both
    // load-health bits clear here (a compensation keeps them closed).
    if (provenance === 'authoritative') {
      state.loadFailure = null
      state.incomplete = false
      state.droppedCount = 0
    }
    return publishRoster(kept, changeSet, () => intentStore.commitSave(intentSave, provenance, kept))
  }
  // Stop old generations while their provider is still authoritative.
  // Both reload and save must publish rows and intent before redialing.
  function publishRoster(
    kept: TransportInstanceSpec[],
    changeSet: ReturnType<typeof computeRosterChangeSet>,
    commitIntents: () => void,
  ) {
    for (const id of changeSet.removedIds) {
      const removedSpec = instances.get(id)
      log(`transport-manager: instance ${id} removed from the set; disconnecting its transport`)
      disconnect(id)
      // The instance is GONE: drop its runtime state so a later same-id reuse
      // starts clean. An in-flight exec of the removed instance can never write
      // into the NEW state after disconnect revoked the old exec generation.
      states.delete(id)
      // Request final cleanup of every provider-owned generation on REMOVAL:
      // purge never invalidates a still-running child's askpass environment.
      if (removedSpec !== undefined) resolveProvider(removedSpec).purgeAuth?.(removedSpec)
    }
    // Stop changed transports BEFORE replacing `instances`: disconnect() resolves
    // the provider from the current entry and would otherwise unregister the wrong target.
    const restartIds: string[] = []
    for (const id of changeSet.transportRebuildIds) {
      const instanceState = states.get(id)
      if (instanceState === undefined) continue
      // Snapshot the phase BEFORE disconnect() lands it on idle: only an actually live
      // transport is restarted (an idle one just drops its stale generation state).
      const shouldRestart = instanceState.phase !== 'idle'
      log(`transport-manager: instance ${id} transport kind/parameters changed; stopping old transport`)
      disconnect(id)
      // A same-id operational replacement is a fresh runtime generation: drop the
      // retired state's ring/projections so they never present as replacement facts.
      states.delete(id)
      if (shouldRestart) restartIds.push(id)
    }
    instances.clear()
    for (const entry of kept) instances.set(entry.id, entry)
    commitIntents()
    // Provider-specific fields cannot cross a kind boundary (an SSH systemd result never appears on a gateway status).
    for (const id of changeSet.execRevokeIds) {
      const instanceState = states.get(id)
      if (instanceState !== undefined) instanceState.serviceActive = null
    }
    // Parameters changed while live: start a fresh transport under the new spec
    // (disconnect is idempotent; connect reads the now-updated registry).
    for (const id of restartIds) {
      log(`transport-manager: instance ${id} transport kind/parameters changed; starting replacement transport`)
      connect(id)
    }
    // Only a dead ssh forward leg revokes a forward lease: the legacy exec/live union also
    // tore forward children down for service/home edits (v2 review C8).
    for (const sourceId of changeSet.forwardRevokeSourceIds) onSourceRetired?.(sourceId)
    return listInstances()
  }

  /** The current instance set (non-secret metadata). */
  function listInstances(): TransportInstanceSpec[] {
    return Array.from(instances.values(), spec => ({ ...spec }))
  }

  /** 本会话意图只读投影（宿主对账/显式动作读面；绝不进 renderer 载荷）。 */
  const connectionIntents = (): ConnectionIntentSnapshot => intentStore.snapshot(state)
  /** 显式断开的唯一写入口：与行同一次原子写；失败 loud 且内存保持意图（I5/I6）。 */
  const setManualDisconnectIntent = (id: string, suppressed: boolean): IntentWriteResult =>
    intentStore.setManual(id, suppressed, state, instances.has(id))

  return { loadInstances, saveInstances, listInstances, connectionIntents, setManualDisconnectIntent }
}
