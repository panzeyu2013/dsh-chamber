import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import type { getInstanceClient } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { sessionCreateStarted, sessionCreateEnded } from '@dsh-chamber/dsh-chamber-client-core/session-mutations'
import { createWorkspaceForSource } from '@dsh-chamber/dsh-chamber-client-core/workspace-mutations'

type Client = ReturnType<typeof getInstanceClient>
type OpenWorkspace = (sourceId: string, workspaceId: string, navigation: AbortSignal) => void
interface Creation {
  navigation: AbortSignal
  operation: symbol
  result: ReturnType<typeof createWorkspaceForSource>
}

// Reopening the picker is allowed. Only a repeat of this exact path on the same live
// client shares the workspace write. The newest navigation owns starting the session.
const creating = new WeakMap<Client, Map<string, Creation>>()

export async function addWorkspaceSession(
  client: Client,
  path: string,
  navigation: AbortSignal,
  open: OpenWorkspace,
): Promise<void> {
  if (navigation.aborted) return
  client.signal.throwIfAborted()
  const { sourceId, fingerprint } = client
  const paths = creating.get(client) ?? new Map<string, Creation>()
  const existing = paths.get(path)
  // Every picker observes the same write through its own continuation. The
  // previous sidebar may have unmounted, including when the request rejects.
  const request = {
    navigation,
    operation: existing?.operation ?? Symbol(),
    result: existing?.result ?? createWorkspaceForSource(sourceId, path, { expectedFingerprint: fingerprint }),
  }
  creating.set(client, paths)
  paths.set(path, request)
  sessionCreateStarted.emit(sourceId, navigation, path, fingerprint, request.operation)
  try {
    const { workspaceId } = await request.result
    if (paths.get(path) !== request) return
    client.signal.throwIfAborted()
    if (request.navigation.aborted) {
      chamberBridge.requestRefresh(sourceId)
      return
    }
    // The workspace echo is already published. Let the session receipt refresh both.
    open(sourceId, workspaceId, request.navigation)
  } catch (error) {
    if (paths.get(path) !== request) return
    sessionCreateEnded.emit(navigation)
    if (!navigation.aborted) throw error
  } finally {
    if (paths.get(path) === request) paths.delete(path)
  }
}
