/** Shared single-flight runner for the durable store-prune request. */
import { clearStorePruneRequest, readStorePruneRequestState } from './dsh-runtime-store.ts'
import { pruneRuntimeStore, type InstallerDeps } from './runtime-installer.ts'

export interface StorePruneRunnerOptions {
  baseDir: string
  pnpmEntry: () => string
  node: InstallerDeps['node']
  /** Package-owned skip predicate (platform / read-only / quitting / disposed). */
  shouldSkip: () => boolean
  onSkip: (kind: 'corrupt' | 'unknown', detail: string) => void
  onFailure: (error: unknown) => void
  /** Test seam; production uses pruneRuntimeStore. */
  prune?: typeof pruneRuntimeStore
}

/** Keep a failed prune marker for the next safe attempt; only a present marker runs. */
export function createStorePruneRunner(options: StorePruneRunnerOptions): () => Promise<void> {
  let operation: Promise<void> | null = null
  return () => {
    if (operation !== null) return operation
    if (options.shouldSkip()) return Promise.resolve()
    const marker = readStorePruneRequestState(options.baseDir)
    if (marker.kind === 'missing') return Promise.resolve()
    if (marker.kind !== 'present') {
      options.onSkip(marker.kind, marker.detail ?? 'store prune marker 状态不可确认')
      return Promise.resolve()
    }
    const prune = options.prune ?? pruneRuntimeStore
    const current = prune({
      baseDir: options.baseDir,
      pnpmEntry: options.pnpmEntry(),
      deps: { node: options.node },
    })
      .then(() => {
        clearStorePruneRequest(options.baseDir)
      })
      .catch(error => {
        options.onFailure(error)
      })
      .finally(() => {
        if (operation === current) operation = null
      })
    operation = current
    return current
  }
}
