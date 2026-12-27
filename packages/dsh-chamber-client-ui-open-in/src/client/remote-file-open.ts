/** Remote files enter the same Open In adapter after the owning Session
 * resolves its execution path. The editor opens that remote path via SSH. */
import { fileActionsForSource } from './file-action.ts'
import { workspaceFile, type WorkspaceFile } from './workspace-file.ts'
import type { Context } from '@deepseek-ai/cordis'
import { hasDesktopOpenInCarrier, type ArtifactCarrierWindow } from './artifact-bridge.ts'
import { OpenInButton, type OpenInInjected } from './OpenInButton.tsx'
import type { OpenInSourceAdapter } from './source-adapter.ts'
import { OPEN_IN_APP_LABEL_KEY } from '../locales.ts'
import type { Translate } from '../shared/coordinator.ts'

const PREVIEW_ACTIONS = 'sidebar.right.tab.document.actions'
const UNPREVIEWABLE_ACTIONS = 'sidebar.right.tab.document.unpreviewable'

interface FileMenuTarget extends WorkspaceFile {
  sessionId?: string
}

export function registerRemoteFileOpen(
  ctx: Context,
  adapter: OpenInSourceAdapter,
  injected: () => OpenInInjected,
  t: Translate,
): void {
  if (adapter.source.transport !== 'ssh' || !hasDesktopOpenInCarrier(window as Window & ArtifactCarrierWindow)) return

  ctx.inject(['contextMenus', 'remote', 'remote:workspaceFiles'], (child: Context) => {
    const lifetime = new AbortController()
    child.effect(() => () => lifetime.abort(), 'remote file open: lifetime')
    const begin = fileActionsForSource(adapter.source.sourceId, adapter.sourceFingerprint, lifetime.signal)
    const launch: OpenInInjected['launch'] = async (entry, path, _target, sessionId) => {
      const owner = sessionId && begin()
      if (!sessionId || !owner) return { ok: false, error: t('fileUnavailable') }
      try {
        const location = workspaceFile({ path }, sessionId, () => child.sessions.list.getSnapshot())
        if (!location) return { ok: false, error: t('fileUnavailable') }
        const result = await child.remote.workspaceFiles.stat(sessionId, location, owner.signal)
        owner.signal.throwIfAborted()
        if (!result.ok || typeof result.value.absolutePath !== 'string')
          return { ok: false, error: t('fileUnavailable') }
        const launched = await adapter.launch(entry, result.value.absolutePath, 'file')
        if (!owner.signal.aborted) return launched
      } catch {
        if (!owner.signal.aborted) return { ok: false, error: t('fileUnavailable') }
      } finally {
        owner.abort()
      }
    }

    for (const seat of [PREVIEW_ACTIONS, UNPREVIEWABLE_ACTIONS]) {
      child.slots.inject(seat, () =>
        child.slots.register(
          {
            name: seat,
            id: 'chamber-remote-file-open',
            label: () => t('openRemoteTooltip'),
            inject: () => ({ ...injected(), target: 'file', launch }),
          },
          OpenInButton,
        ),
      )
    }

    child.effect(
      () =>
        child.contextMenus.register({
          id: 'chamber.open-remote-file',
          target: 'file',
          order: 180,
          resolve: ({ sessionId, path, hostId }: FileMenuTarget) => {
            if (sessionId === undefined || hostId !== undefined) return []
            return adapter.getViewModel().entries.map(entry => ({
              id: 'chamber.open-remote-file.' + entry.id,
              label: t('openFileTitle', { app: t(OPEN_IN_APP_LABEL_KEY[entry.id] ?? 'app.vscode') }),
              failureLabel: t('openError'),
              run: async () => {
                const result = await launch(entry, path, 'file', sessionId)
                if (result && !result.ok && !lifetime.signal.aborted)
                  child.contextMenus.notify(`${t('openFailed')}${result.error}`, false)
              },
            }))
          },
        }),
      'remote file open: file actions menu',
    )
  })
}
