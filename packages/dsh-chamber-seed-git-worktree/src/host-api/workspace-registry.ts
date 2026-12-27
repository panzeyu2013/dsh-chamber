/** Structural host view of the workspace registry consumed by the seed gateway. */
import type { WorkspaceFact } from '../core-types.ts'

export interface WorkspaceRegistryHostView {
  list(): ReadonlyArray<{
    readonly id: unknown
    readonly defaultEnvironmentId: string
    readonly sessionIds: readonly unknown[]
  }>
  readonly environments: {
    mainDirectory(id: string): string
    require(id: string): { readonly resources: readonly { readonly kind: string; readonly path: string }[] }
  }
}

/**
 * Map the target workspace/environment registry into the immutable core facts.
 * @param registry - host workspace registry view with environment directory reads.
 * @returns the workspace facts consumed by the worktree core.
 */
export function workspaceFactsFromRegistry(registry: WorkspaceRegistryHostView): readonly WorkspaceFact[] {
  return registry.list().map(workspace => {
    const path = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
    const { resources } = registry.environments.require(workspace.defaultEnvironmentId)
    const directories = resources.map(resource => {
      if (resource.kind !== 'dir') throw new Error('unknown workspace environment resource')
      return resource.path
    })
    if (!directories.includes(path)) throw new Error('workspace environment has no matching main directory')
    return {
      workspaceId: String(workspace.id),
      path,
      additionalPaths: directories.filter(directory => directory !== path),
      sessionIds: workspace.sessionIds.map(String),
    }
  })
}
