import { harvestParked, harvestPending, prewarmCandidates, type HarvestRecord } from './baseline-harvest.ts'
import type { ShellState } from './shell.ts'
import { instanceConnected, sourceIdForInstance } from './transport-source.ts'
import { linkReady, managedRuntimeUnusable } from '@dsh-chamber/dsh-chamber-client-core'
import type { SetLedgerView } from '@dsh-chamber/dsh-stream-state'
import type { SshInstanceSpec, SshStatusProjection } from './global.d.ts'

interface PrewarmInputs {
  remoteInstances: readonly Pick<SshInstanceSpec, 'kind' | 'id'>[]
  remoteStatus: Record<string, Pick<SshStatusProjection, 'kind' | 'phase' | 'link'>>
  managedRuntime: Record<string, string | null>
  mounted: ReadonlySet<string>
  activeView: string
  shellStates: Record<string, ShellState>
  autoPrewarmed: Pick<SetLedgerView, 'has'>
  suppressed: Pick<SetLedgerView, 'has'>
  harvest: Readonly<Record<string, HarvestRecord>>
  limit: number
}

/** One pass over the roster. A harvest reserves the background slot, even
 * during its retry window. A warm shell never consumes that reservation. */
export function planViewPrewarm({
  remoteInstances,
  remoteStatus,
  managedRuntime,
  mounted,
  activeView,
  shellStates,
  autoPrewarmed,
  suppressed,
  harvest,
  limit,
}: PrewarmInputs) {
  const live = new Set<string>()
  const harvestIds: string[] = []
  const warmIds: string[] = []
  let remaining = limit
  for (const instance of remoteInstances) {
    const id = sourceIdForInstance(instance)
    live.add(id)
    if (mounted.has(id)) {
      if (id !== activeView && autoPrewarmed.has(id) && shellStates[id]?.error == null) remaining--
      continue
    }
    if (!linkReady(remoteStatus[instance.id]) || !instanceConnected(instance.kind, null, remoteStatus, instance.id))
      continue
    if (instance.kind === 'gateway' && managedRuntimeUnusable(managedRuntime[id])) continue
    const record = harvest[id]
    if (harvestPending(record)) harvestIds.push(id)
    else if (!harvestIds.length && warmIds.length < remaining && !suppressed.has(id) && !harvestParked(record))
      warmIds.push(id)
  }
  const harvesting = new Set(harvestIds)
  const eligible = new Set(prewarmCandidates(harvestIds, warmIds, harvesting.size ? limit : remaining))
  return { live, harvesting, eligible }
}
