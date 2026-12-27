import { useLayoutEffect, useEffect, useEffectEvent, useRef, useState } from 'react'
import { scheduleRead } from './connection-read.ts'
import type { SshInstanceSpec } from '../global.d.ts'
import type { SettingsConnectionsKey } from '../locales.ts'
import {
  gatewayChamberSeedCache,
  gatewayInstalled,
  gatewayPluginSync,
  localPluginList,
  pluginList,
  restartService,
  seedHostGraph,
} from './control-plane.ts'
import { errorMessage } from './error-text.ts'
import { loadPluginInventory } from './plugin-inventory-api.ts'
import { capabilityProbeKey, officialPluginsPageSourceId, probeOfficialPluginsPage } from './plugin-capability.ts'
import type { PluginDiagnostic } from './plugin-diagnostic.ts'

export type PluginDialogTarget = { kind: 'local' } | { kind: 'ssh' | 'gateway' | 'http'; spec: SshInstanceSpec }

interface ReadState<T> {
  value: T | null
  error: unknown
  pending: boolean
}

/** One mounted dialog owns exactly one connection. Independent reads can paint
 * separately, and a failed refresh can retain the last loader snapshot. */
function usePluginRead<T>(
  key: number | string,
  load: ((signal: AbortSignal) => Promise<T>) | null,
  keepOnFailure = false,
) {
  const enabled = load !== null
  const [state, setState] = useState<ReadState<T>>({ value: null, error: null, pending: enabled })
  const run = useEffectEvent(async (signal: AbortSignal) => {
    if (!load) return
    try {
      const value = await load(signal)
      if (!signal.aborted) setState({ value, error: null, pending: false })
    } catch (error) {
      if (!signal.aborted)
        setState(previous => ({
          value: keepOnFailure ? previous.value : null,
          error,
          pending: false,
        }))
    }
  })
  useEffect(() => {
    if (!enabled) return
    setState(previous => (previous.pending ? previous : { ...previous, pending: true }))
    return scheduleRead(run)
  }, [key, enabled])
  return state
}

async function readManifest<T>(request: Promise<{ manifest: T } | { error: string }>) {
  const result = await request
  if ('error' in result) throw new Error(result.error)
  return result.manifest
}

export function usePluginInventory(
  target: PluginDialogTarget,
  diagnostic?: PluginDiagnostic,
  onRecheckDiagnostic?: () => void,
) {
  const [revision, reload] = useState(0)
  const refresh = () => reload(n => n + 1)
  const officialPageSourceId = officialPluginsPageSourceId(target)
  const expectedFingerprint = target.kind === 'local' ? undefined : target.spec.sourceFingerprint
  const officialPageProbeKey = capabilityProbeKey(officialPageSourceId, diagnostic?.state)
  // Diagnostic self-heal: whenever the banner shows a problem, ask the host to
  // re-check — the host re-verifies CHANNEL-class states only and skips boot-fact
  // classes without fetching, so this cannot loop.
  const diagnosticState = diagnostic?.state
  const recheck = useEffectEvent(() => onRecheckDiagnostic?.())
  useEffect(() => {
    if (diagnosticState !== undefined && diagnosticState !== 'ok') return scheduleRead(recheck)
  }, [officialPageSourceId, diagnosticState])

  const local = usePluginRead(revision, () => readManifest(localPluginList()))
  const remote = usePluginRead(revision, target.kind === 'ssh' ? () => readManifest(pluginList(target.spec.id)) : null)
  // Admit the installation rows and their live state before secondary
  // cache and capability reads compete for this gateway's two slots.
  const installed = usePluginRead(
    revision,
    target.kind === 'gateway' ? signal => gatewayInstalled(target.spec.id, { signal, expectedFingerprint }) : null,
  )
  const live = usePluginRead(
    revision,
    signal => loadPluginInventory(officialPageSourceId, { signal, expectedFingerprint }),
    target.kind === 'gateway' || target.kind === 'http',
  )
  const seed = usePluginRead(
    revision,
    target.kind === 'gateway'
      ? signal => gatewayChamberSeedCache(target.spec.id, { signal, expectedFingerprint })
      : null,
  )
  const page = usePluginRead(`${revision}:${officialPageProbeKey}`, signal =>
    probeOfficialPluginsPage(officialPageSourceId, { signal, expectedFingerprint }),
  )
  const primary =
    target.kind === 'local' ? local : target.kind === 'ssh' ? remote : target.kind === 'gateway' ? installed : live
  return {
    target,
    local,
    remote,
    seed,
    installed,
    live,
    officialPage: page.pending ? null : page.value,
    pending: primary.pending,
    failed: primary.error !== null || !!remote.value?.error,
    refresh,
  }
}

export type PluginInventory = ReturnType<typeof usePluginInventory>
export type PluginTranslate = (key: SettingsConnectionsKey) => string

type Action = 'sync' | 'seed' | 'restart'

/** The desktop owns an accepted write. Exclude double clicks before React
 * commits busy state and drop late results after the target leaves the roster. */
export function useChamberActions(
  target: PluginDialogTarget,
  refresh: () => void,
  ownsTarget: () => boolean,
  onRecheckDiagnostic?: () => void,
) {
  const [busy, setBusy] = useState<Action | null>(null)
  const [failure, setFailure] = useState<{ action: Action; message: string } | null>(null)
  const [note, setNote] = useState<SettingsConnectionsKey | null>(null)
  const [pendingRestart, setPendingRestart] = useState(false)
  const locked = useRef(false)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const current = () => mounted.current && ownsTarget()
  async function run(action: Action) {
    if (locked.current || !current() || target.kind === 'local' || target.kind === 'http') return
    if ((action === 'sync') !== (target.kind === 'gateway')) return
    const id = target.spec.id
    locked.current = true
    setBusy(action)
    setFailure(null)
    setNote(null)
    try {
      if (action === 'sync') {
        const result = await gatewayPluginSync(id)
        if (!result.ok) throw new Error(result.error)
        if (current())
          setNote(
            result.uploaded ? 'chamberSyncUploaded' : result.skipped ? 'chamberSyncSkipped' : 'chamberSyncUpToDate',
          )
      } else if (action === 'seed') {
        const result = await seedHostGraph(id)
        if (!result.ok) throw new Error(result.error)
        if (current() && (result.wrote || result.patched)) setPendingRestart(true)
      } else {
        const result = await restartService(id)
        if ('error' in result) throw new Error(result.error)
        if (current()) {
          setPendingRestart(false)
          onRecheckDiagnostic?.()
        }
      }
    } catch (error) {
      if (current()) setFailure({ action, message: errorMessage(error) })
    } finally {
      locked.current = false
      if (current()) {
        setBusy(null)
        refresh()
      }
    }
  }
  return { run, busy, note, failure, pendingRestart, canClose: () => !locked.current }
}
