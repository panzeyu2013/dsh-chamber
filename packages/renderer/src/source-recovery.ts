import { linkReady } from '@dsh-chamber/dsh-chamber-client-core'
import { pageRecovery } from '@dsh-chamber/dsh-chamber-client-core/page-recovery'
import { currentPageForeground, subscribePageForeground } from './page-attention.ts'
import { sourceIdForInstance } from './transport-source.ts'
import type { RemotesStore } from './host/remotes-store.ts'
import type { ViewStore } from './host/view-store.ts'
import type { DesktopSshSurface, SshInstanceSpec, SshStatusProjection } from './global.d.ts'

export type RefreshStatus = (
  id: string,
  source: string,
  read?: () => Promise<SshStatusProjection | null | void>,
) => Promise<'current' | 'roster-changed' | void>

/** Source snapshots authorize handshakes. Focus and lifecycle hints only accelerate an
 * existing demand. The sidecar and page controller retain their independent retry clocks. */
export function observeSourceRecovery(
  view: ViewStore,
  remotes: RemotesStore,
  ssh: DesktopSshSurface,
  refreshStatus: RefreshStatus,
  refreshRoster: () => Promise<boolean>,
): () => void {
  let indexedRows: SshInstanceSpec[] | undefined
  let bySource = new Map<string, SshInstanceSpec>()
  let selected: string | undefined
  let selectedOwner: string | undefined
  let displayed: string | undefined
  let flight: { expedite: boolean; repeat: boolean } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let backoff = 1000
  let disposed = false
  const rowFor = (source: string) => {
    const { instances } = remotes.getSnapshot()
    // A view change can fire from an earlier roster subscriber, before project.
    return instances === indexedRows ? bySource.get(source) : instances.find(row => sourceIdForInstance(row) === source)
  }
  const retryable = (status?: SshStatusProjection): boolean => !status?.requiresUserAction && status?.phase !== 'idle'
  const wantsRead = (): boolean => {
    if (disposed || !currentPageForeground() || !selected) return false
    const row = rowFor(selected)
    if (!row) return false
    const status = remotes.getSnapshot().status[row.id]
    if (pageRecovery.authenticationRejection(selected)) return status?.phase !== 'idle'
    return retryable(status) && (!linkReady(status) || pageRecovery.phase(selected) === 'waiting')
  }
  const scheduleRead = (): void => {
    if (timer || flight || !wantsRead()) return
    timer = setTimeout(
      () => {
        timer = undefined
        if (wantsRead()) void readCurrent(false)
      },
      (selected && pageRecovery.authenticationRejection(selected) ? 30_000 : backoff) * (0.85 + Math.random() * 0.3),
    )
    backoff = Math.min(backoff * 2, 30_000)
  }
  const resetRead = (): void => {
    clearTimeout(timer)
    timer = undefined
    backoff = 1000
  }
  async function readCurrent(expedite: boolean): Promise<void> {
    const source = selected
    if (!source || disposed || !currentPageForeground()) return
    if (flight) {
      if (expedite && !flight.expedite) flight.repeat = true
      return
    }
    const row = rowFor(source)
    if (!row) return
    const token = { expedite, repeat: false }
    flight = token
    try {
      // A local snapshot can withdraw an obsolete READY before the page accelerates a
      // handshake. It costs no remote RTT. A slow identity probe can then run in parallel.
      const fresh = await refreshStatus(row.id, source)
      if (disposed || flight !== token) return
      if (fresh === 'roster-changed') {
        await refreshRoster()
        return
      }
      if (!expedite || fresh !== 'current' || !currentPageForeground()) return
      const status = remotes.getSnapshot().status[row.id]
      if (!retryable(status) || pageRecovery.authenticationRejection(source)) return
      const ready = linkReady(status)
      const waiting = pageRecovery.phase(source) === 'waiting'
      if (ready) pageRecovery.reconcile(source)
      const hint = ssh.recoveryHint
      if ((waiting || !ready) && row.statusOwner && hint) {
        const recovered = await refreshStatus(row.id, source, () => hint(row.id, 'foreground', row.statusOwner))
        if (!disposed && flight === token && recovered === 'roster-changed') await refreshRoster()
      }
    } finally {
      if (flight === token) {
        flight = undefined
        if (token.repeat && !disposed) void readCurrent(true)
        else scheduleRead()
      }
    }
  }
  const projectRoute = (source: string, row: SshInstanceSpec): void => {
    const status = remotes.getSnapshot().status[row.id]
    const proof = [row.statusOwner, status?.link?.registrationEpoch ?? status?.link?.linkEpoch].join(':')
    pageRecovery.setRoute(
      source,
      row.sourceFingerprint,
      !status ? 'unknown' : !status.requiresUserAction && linkReady(status) ? 'ready' : 'blocked',
      proof,
    )
  }
  const project = (changed?: string): void => {
    const { instances } = remotes.getSnapshot()
    // Every push stays synchronous. A roster replacement or bulk edit must
    // still reconcile removals, ownership changes and cleared statuses.
    const row = changed && instances === indexedRows ? bySource.get(changed) : undefined
    if (changed && row) {
      projectRoute(changed, row)
    } else {
      const previous = bySource
      if (instances !== indexedRows) {
        bySource = new Map(instances.map(row => [sourceIdForInstance(row), row]))
        indexedRows = instances
      }
      for (const [source, current] of bySource) projectRoute(source, current)
      if (previous !== bySource) {
        for (const [source, prior] of previous)
          if (!bySource.has(source)) pageRecovery.forget(source, prior.sourceFingerprint)
      }
    }
    focus()
    scheduleRead()
  }
  function focus(): void {
    const { active, painted } = view.getSnapshot()
    if (active !== selected || painted !== displayed) {
      pageRecovery.setFocus(active, painted)
      displayed = painted
    }
    const row = rowFor(active)
    const owner = row?.statusOwner ?? row?.sourceFingerprint
    if (selected === active && selectedOwner === owner) return
    selected = active
    selectedOwner = owner
    flight = undefined
    resetRead()
    void ssh.recoveryHint?.(row?.id ?? null, 'selection', row?.statusOwner).catch(() => {})
    void readCurrent(true)
  }
  const resume = (): void => {
    resetRead()
    void readCurrent(true)
  }
  const online = (): void => {
    const row = selected ? rowFor(selected) : undefined
    void ssh.recoveryHint?.(row?.id ?? null, 'online', row?.statusOwner).catch(() => {})
    resetRead()
    void readCurrent(false)
  }
  const stream = (event: Event): void => {
    const detail = (event as CustomEvent).detail
    if (detail?.instanceId !== selected) return
    if (detail.kind === 'generation-lost') queueMicrotask(scheduleRead)
    else if (detail.kind === 'generation-ready') resetRead()
  }
  // Verify this source once. A successful generic probe does not overturn an
  // endpoint-specific refusal. A new registration or an explicit retry can.
  const stopAuth = pageRecovery.subscribeAuthentication((source, fingerprint, rejected) => {
    if (!rejected) return
    const row = rowFor(source)
    if (row?.sourceFingerprint !== fingerprint) return
    // The reply is also an ordered local observation. A lost push must not
    // hide a replacing registration or an authoritative terminal status.
    void refreshStatus(row.id, source, () => ssh.reverify(row.id, 'online'))
      .then(result => {
        if (!disposed && result === 'roster-changed') return refreshRoster()
      })
      .catch(() => {})
    if (source === selected) {
      resetRead()
      scheduleRead()
    }
  })
  const stopView = view.subscribe(focus)
  const stopStatus = remotes.subscribe(project)
  const stopFocus = subscribePageForeground(foreground => {
    if (foreground) resume()
    else resetRead()
  })
  window.addEventListener('online', online)
  window.addEventListener('dsh-chamber:system-resume', resume)
  window.addEventListener('dsh-chamber:stream-forensics', stream)
  project()
  return () => {
    disposed = true
    resetRead()
    stopView()
    stopStatus()
    stopFocus()
    stopAuth()
    window.removeEventListener('online', online)
    window.removeEventListener('dsh-chamber:system-resume', resume)
    window.removeEventListener('dsh-chamber:stream-forensics', stream)
  }
}
