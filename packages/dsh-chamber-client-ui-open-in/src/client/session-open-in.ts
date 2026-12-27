import type { Context } from '@deepseek-ai/cordis'
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  observeSessionOpenIn,
  registerSessionOpenIn,
  sessionOpenInMenu,
} from '@dsh-chamber/dsh-chamber-client-core/session-open-in'
import type { Translate } from '../shared/coordinator.ts'
import { appLabel } from './app-label.ts'
import { selectSessionDirectory, type OpenInSessionsState } from './open-in-gates.ts'
import type { OpenInSourceAdapter } from './source-adapter.ts'

interface SessionList {
  getSnapshot(): OpenInSessionsState
  subscribe(listener: () => void): () => void
}

/** Session headers and sidebar rows use the same source-bound provider. */
export function registerSessionOpenInMenus(ctx: Context, adapter: OpenInSourceAdapter, t: Translate): void {
  const {
    source: { sourceId },
    sourceFingerprint,
  } = adapter
  ctx.inject(['sessions', 'contextMenus'], (scope: Context) => {
    const sessions = scope.sessions.list as SessionList
    let busy = false
    const listeners = new Set<() => void>()
    const setBusy = (value: boolean) => {
      busy = value
      for (const listener of [...listeners]) listener()
    }
    scope.effect(
      () =>
        registerSessionOpenIn(sourceId, {
          fingerprint: sourceFingerprint,
          subscribe(listener) {
            const stops = [sessions.subscribe(listener), adapter.subscribe(listener), scope.locale.subscribe(listener)]
            listeners.add(listener)
            return () => {
              listeners.delete(listener)
              for (const stop of stops) stop()
            }
          },
          resolve(sessionId, current) {
            // workingDirectoryHost lives only on the open binding, never in the
            // list summary. Re-read on activation as the host can change under a menu.
            const directory = () => {
              const session = scope.sessions.binding(sessionId)?.session
              if (session?.projections.faceOf('workingDirectoryHost').getSnapshot() != null) return
              return selectSessionDirectory(sessions.getSnapshot(), sessionId)
            }
            const entries = adapter.getViewModel().entries
            if (!directory() || entries.length === 0) return undefined
            return {
              id: 'openWith',
              label: t('menuToggle'),
              disabled: busy,
              separatorBefore: true,
              children: entries.map(entry => ({
                id: 'app:' + entry.id,
                label: appLabel(entry, t, adapter.platform),
                disabled: busy,
                failureLabel: t('openError'),
                async run() {
                  if (!current() || busy) return
                  const path = directory()
                  const app = adapter
                    .getViewModel()
                    .entries.find(item => item.id === entry.id && item.channel === entry.channel)
                  if (!path || !app) return
                  try {
                    setBusy(true)
                    const result = await adapter.launch(app, path)
                    if (!current()) return
                    if (result.ok) adapter.choose(app.id)
                    else throw new Error(t('openError'))
                  } finally {
                    setBusy(false)
                  }
                },
              })),
            }
          },
        }),
      'open-in: session directory provider',
    )
    for (const target of ['session', 'sessionHeader']) {
      scope.effect(
        () =>
          scope.contextMenus.register({
            id: 'chamber.open-in.session',
            target,
            order: 500,
            observe: () => [
              observeSessionOpenIn(sourceId),
              {
                getSnapshot: chamberBridge.getServers,
                subscribe: chamberBridge.subscribe,
              },
            ],
            resolve: ({ sessionId }: { sessionId: string }) =>
              sessionOpenInMenu(sourceId, sourceFingerprint, sessionId),
          }),
        'open-in: ' + target,
      )
    }
  })
}
