import { getInstanceClient, isRecord, linkEpochOf, linkReady } from '@dsh-chamber/dsh-chamber-client-core'
import type { SshStatusProjection } from './global.d.ts'
import { transportRecovered, type RemotesStore } from './host/remotes-store.ts'
import type { FactsStore } from './host/facts-store.ts'
import type { ViewStore } from './host/view-store.ts'
import { rawInstanceIdFromSourceId, sourceIdForInstance } from './transport-source.ts'
import { readInstanceConnectionGeneration, readInstanceSessionStreamHealth } from './shell.ts'

import { operableConversationControl } from './return-interaction-timing.ts'
import { currentPageForeground, subscribePageForeground } from './page-attention.ts'

type StartEvidence = 'browser-online' | 'transport-ready' | 'generation-ready' | 'generation-observed'
interface Episode {
  source: string
  rawId: string
  fingerprint: string
  statusOwner: string | undefined
  generation?: object
  session: string
  status: SshStatusProjection | undefined
  lostAt: number
  /** Start of this uninterrupted attended wait, even before the first recovery evidence. */
  foregroundWaitAt?: number
  start?: { at: number; evidence: StartEvidence }
  generationAt?: number
  dispatchedAt?: number
  acknowledgedAt?: number
  acknowledgedAttendedMs?: number
  request?: AbortController
  attendedMs: number
  attendedSince?: number
  timedOut?: boolean
  readFailed?: boolean
}

/** Only an interrupted, presented remote conversation is measured. The read uses
 * the normal authenticated source API and never submits user input. User Timing
 * keeps the latest result per outcome; observers can collect a longer timeline. */
export function observeConversationRecovery(
  view: ViewStore,
  remotes: RemotesStore,
  facts: FactsStore,
  runtime = {
    generation: readInstanceConnectionGeneration,
    health: readInstanceSessionStreamHealth,
    read: (source: string, sessionId: string, signal: AbortSignal, onDispatched: () => void) =>
      getInstanceClient(source).callUnary('session/projections', { request: { sessionId } }, signal, { onDispatched }),
  },
): () => void {
  let episode: Episode | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let checkTimer: ReturnType<typeof setTimeout> | undefined
  let frame: number | undefined
  let foreground = currentPageForeground()
  const attended = (e: Episode): number =>
    e.attendedMs + (e.attendedSince === undefined ? 0 : performance.now() - e.attendedSince)
  const content = (source: string): HTMLElement | null =>
    document.querySelector(`[data-instance="${CSS.escape(source)}"] [data-conversation-session]`)
  const clearChecks = (): void => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    clearTimeout(checkTimer)
    checkTimer = undefined
  }
  const invalidate = (e: Episode): void => {
    clearChecks()
    e.request?.abort()
    delete e.request
    delete e.generation
    delete e.generationAt
    delete e.dispatchedAt
    delete e.acknowledgedAt
    delete e.acknowledgedAttendedMs
    delete e.readFailed
  }
  const ownerRow = (rawId: string) => remotes.getSnapshot().instances.find(row => row.id === rawId)
  const finish = (
    outcome: 'operable' | 'timeout' | 'superseded' | 'read-failed' | 'disposed' | 'waiting-timeout',
  ): void => {
    const e = episode
    const expired = outcome === 'waiting-timeout' || outcome === 'timeout'
    if (!expired && outcome !== 'read-failed') episode = undefined
    if (outcome !== 'read-failed') clearTimeout(deadline)
    clearChecks()
    e?.request?.abort()
    if (!e || outcome === 'disposed') return
    delete e.request
    if (expired) e.timedOut = true
    if (outcome === 'read-failed') e.readFailed = true
    const startAt = e.start?.at ?? e.lostAt
    const end = performance.now()
    const name = 'dsh:recovery:conversation-' + outcome
    try {
      performance.clearMeasures(name)
      performance.measure(name, {
        start: startAt,
        end,
        detail: {
          sourceId: e.source,
          sessionId: e.session,
          startEvidence: e.start?.evidence ?? 'interruption',
          interruptionMs: end - e.lostAt,
          foregroundWaitMs: e.foregroundWaitAt === undefined ? null : end - e.foregroundWaitAt,
          attendedMs: attended(e),
          generationMs: e.generationAt === undefined ? null : e.generationAt - startAt,
          dispatchedMs: e.dispatchedAt === undefined ? null : e.dispatchedAt - startAt,
          sessionReadMs: e.acknowledgedAt === undefined ? null : e.acknowledgedAt - startAt,
        },
      })
    } catch {
      /* Timing is observational. */
    }
  }
  const arm = (e: Episode): void => {
    clearTimeout(deadline)
    if (foreground && !e.timedOut)
      deadline = setTimeout(
        () => {
          if (episode === e) finish(e.start ? 'timeout' : 'waiting-timeout')
        },
        Math.max(0, 60_000 - attended(e)),
      )
  }
  const start = (e: Episode, evidence: StartEvidence): void => {
    if (e.start !== undefined) return
    e.start = { at: performance.now(), evidence }
    e.attendedMs = 0
    e.attendedSince = foreground ? performance.now() : undefined
    e.timedOut = false
    arm(e)
  }
  const check = (inFrame = false): void => {
    clearTimeout(checkTimer)
    checkTimer = undefined
    const e = episode
    if (!e) return
    const selected = view.getSnapshot()
    const row = ownerRow(e.rawId)
    const status = remotes.getSnapshot().status[e.rawId]
    const sessionFacts = facts.getSnapshot().runtime[e.source]
    const target = content(e.source)
    if (
      selected.active !== e.source ||
      selected.painted !== e.source ||
      !row ||
      row.sourceFingerprint !== e.fingerprint ||
      row.statusOwner !== e.statusOwner ||
      sourceIdForInstance(row) !== e.source ||
      (sessionFacts && sessionFacts.current !== e.session) ||
      (target && target.dataset.conversationSession !== e.session)
    ) {
      return finish('superseded')
    }
    const generation = runtime.generation(e.source, e.fingerprint)
    const routable =
      status?.order?.owner === row.statusOwner &&
      status?.kind === row.kind &&
      status.transport === row.transport &&
      linkReady(status)
    if (!routable || !generation || (e.generation !== undefined && e.generation !== generation)) invalidate(e)
    if (!routable || !generation) return
    if (!e.generation) {
      start(e, 'generation-observed')
      e.generation = generation
      e.generationAt = performance.now()
    }
    if (!foreground || !currentPageForeground()) return
    if (e.acknowledgedAt === undefined) {
      if (e.request !== undefined || e.readFailed) return
      const request = new AbortController()
      e.request = request
      void runtime
        .read(e.source, e.session, request.signal, () => {
          if (!request.signal.aborted) e.dispatchedAt = performance.now()
        })
        .then(result => {
          if (episode !== e || request.signal.aborted) return
          if (runtime.generation(e.source, e.fingerprint) !== generation) return check()
          const value: unknown = result.ok ? result.value : undefined
          if (
            !isRecord(value) ||
            value.kind !== 'sequenced' ||
            !isRecord(value.values) ||
            !Number.isSafeInteger(value.asOfSeq) ||
            Number(value.asOfSeq) < -1
          )
            return finish('read-failed')
          e.acknowledgedAt = performance.now()
          e.acknowledgedAttendedMs = attended(e)
          check()
        })
        .catch(() => {
          if (episode !== e || request.signal.aborted) return
          if (runtime.generation(e.source, e.fingerprint) !== generation) return check()
          finish('read-failed')
        })
      return
    }
    if (!inFrame) {
      if (frame === undefined)
        frame = requestAnimationFrame(() => {
          frame = undefined
          if (episode === e) check(true)
        })
      return
    }
    const health = runtime.health(e.source, e.session)
    if (health?.openState === 'open' && !health.openInFlight && !health.resyncInFlight && target) {
      if (operableConversationControl(target)) return finish('operable')
    }
    // A real acknowledgement may arrive well after the original timeout.
    // Give its local surface one bounded attended window to finish mounting.
    if (!e.timedOut || attended(e) - (e.acknowledgedAttendedMs ?? 0) < 60_000)
      checkTimer = setTimeout(() => check(), 250)
  }
  const lost = (source: string): void => {
    const rawId = rawInstanceIdFromSourceId(source)
    const session = content(source)?.dataset.conversationSession ?? facts.getSnapshot().runtime[source]?.current
    if (!rawId || !session || view.getSnapshot().active !== source || view.getSnapshot().painted !== source) return
    const row = ownerRow(rawId)
    if (!row || sourceIdForInstance(row) !== source) return
    const status = remotes.getSnapshot().status[rawId]
    const lostAt = performance.now()
    episode = {
      source,
      rawId,
      fingerprint: row.sourceFingerprint,
      statusOwner: row.statusOwner,
      session,
      status,
      lostAt,
      attendedMs: 0,
      ...(foreground ? { attendedSince: lostAt, foregroundWaitAt: lostAt } : {}),
    }
    arm(episode)
  }
  const stream = (event: Event): void => {
    const { instanceId: source, kind } = (event as CustomEvent).detail ?? {}
    if (typeof source !== 'string' || source !== view.getSnapshot().painted) return
    if (kind === 'generation-lost') {
      if (episode !== undefined) {
        invalidate(episode)
        return
      }
      lost(source)
    } else if (
      kind === 'generation-ready' &&
      episode?.source === source &&
      runtime.generation(source, episode.fingerprint)
    ) {
      start(episode, 'generation-ready')
      episode.readFailed = false
      check()
    }
  }
  const watchReturn = subscribePageForeground(next => {
    foreground = next
    if (episode) {
      episode.attendedMs = attended(episode)
      episode.attendedSince = next ? performance.now() : undefined
      episode.foregroundWaitAt = episode.attendedSince
      if (next && runtime.generation(episode.source, episode.fingerprint)) episode.readFailed = false
      arm(episode)
    }
    check()
  })
  const online = (): void => {
    if (episode) {
      start(episode, 'browser-online')
      check()
    }
  }
  let previousSnapshot = remotes.getSnapshot()
  const unsubscribeStatus = remotes.subscribe(() => {
    const previous = previousSnapshot
    const next = remotes.getSnapshot()
    previousSnapshot = next
    if (!episode) {
      const source = view.getSnapshot().painted
      const id = rawInstanceIdFromSourceId(source)
      const status = id && next.status[id]
      if (
        id &&
        status &&
        linkReady(previous.status[id]) &&
        !linkReady(status) &&
        status.phase !== 'idle' &&
        !status.requiresUserAction
      )
        lost(source)
      return
    }
    const e = episode
    const status = next.status[e.rawId]
    if (next.instances === previous.instances && previous.status[e.rawId] === status) return
    if (linkEpochOf(e.status) !== linkEpochOf(status)) invalidate(e)
    if (transportRecovered(e.status, status)) {
      e.readFailed = false
      start(e, 'transport-ready')
    }
    e.status = status
    check()
  })
  const unsubscribeFacts = facts.subscribe(() => {
    const e = episode
    if (!e) return
    const report = facts.getSnapshot().runtime[e.source]
    if (report && report.current !== e.session) finish('superseded')
    else if (e.timedOut || e.generationAt === undefined) check()
  })
  const unsubscribeView = view.subscribe(() => {
    const e = episode
    const selected = view.getSnapshot()
    if (e && (e.source !== selected.active || e.source !== selected.painted)) finish('superseded')
  })
  window.addEventListener('dsh-chamber:stream-forensics', stream)
  window.addEventListener('online', online)
  return () => {
    finish('disposed')
    watchReturn()
    unsubscribeStatus()
    unsubscribeFacts()
    unsubscribeView()
    window.removeEventListener('dsh-chamber:stream-forensics', stream)
    window.removeEventListener('online', online)
  }
}
