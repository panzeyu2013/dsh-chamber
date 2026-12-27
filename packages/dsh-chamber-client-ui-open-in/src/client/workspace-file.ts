import { isAbsoluteWorkspacePath, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path/src/index.ts'
import { selectSessionDirectory, type OpenInSessionsState } from './open-in-gates.ts'

/** Execution hosts belong to a single dsh instance. Only its own filesystem can use the listed cwd. */
export interface WorkspaceFile {
  readonly path: string
  readonly hostId?: string | undefined
}

export function workspaceFile(
  file: WorkspaceFile,
  sessionId: string,
  list: () => { byId?: Record<string, unknown> },
): WorkspaceFile | undefined {
  const { path, hostId } = file
  if (hostId !== undefined) return hostId && isAbsoluteWorkspacePath(path) ? { path, hostId } : undefined
  const absolute = isAbsoluteWorkspacePath(path)
    ? path
    : resolveWorkspacePath(selectSessionDirectory(list() as OpenInSessionsState, sessionId), path)
  return isAbsoluteWorkspacePath(absolute) ? { path: absolute } : undefined
}
