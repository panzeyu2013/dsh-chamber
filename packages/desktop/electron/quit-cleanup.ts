import type { PlaneHandle } from '@dsh-chamber/control-plane'
import { resolveCleanupWriterProven } from '../cleanup-writer-proven.ts'
import { settleShutdownLegs, type ShutdownLeg } from '../shutdown.ts'

export interface QuitCleanupResult {
  writerProven: boolean
  reproveWriterQuiescence?: () => Promise<boolean>
}

type WriterPlane = Pick<PlaneHandle, 'stop' | 'writerScanRan' | 'localWritersQuiescent' | 'reproveLocalWriters'>

interface CleanupDeps {
  detach(): { plane: WriterPlane | null; controlPlaneEverCreated: boolean; legs: ShutdownLeg[] }
  heldLease(): boolean
  timeoutMs: number
  onTimeout(): void
  onFailure(label: string): void
  onComplete(): void
}

/** Quit, relaunch and offline recovery must observe the same stop and writer
 * verdict. Reserve the promise before even the first synchronous disposer runs. */
export function createQuitCleanup(deps: CleanupDeps): () => Promise<QuitCleanupResult> {
  let started = false
  let settle!: (result: Promise<QuitCleanupResult>) => void
  const result = new Promise<QuitCleanupResult>(resolve => {
    settle = resolve
  })

  async function cleanup(): Promise<QuitCleanupResult> {
    const timer = setTimeout(deps.onTimeout, deps.timeoutMs)
    try {
      const { plane, controlPlaneEverCreated, legs } = deps.detach()
      let stopResolved = false
      const stop = async () => {
        if (plane === null) return
        await plane.stop()
        stopResolved = true
      }
      await settleShutdownLegs([{ label: 'control-plane', run: stop }, ...legs], deps.onFailure)
      const writerProven = resolveCleanupWriterProven({
        cpExistedBeforeStop: plane !== null,
        controlPlaneEverCreated,
        stopResolved,
        writerScanRan: plane?.writerScanRan,
        localWritersQuiescent: plane?.localWritersQuiescent === true,
        heldLease: deps.heldLease(),
      })
      if (writerProven || !plane?.reproveLocalWriters) return { writerProven }
      // Offline recovery releases a held state-root lease only after its own
      // reaper verdict. Require a fresh writer reading, not early lease release.
      const reprove = plane.reproveLocalWriters.bind(plane)
      return {
        writerProven,
        async reproveWriterQuiescence() {
          try {
            await reprove()
            return plane.localWritersQuiescent === true
          } catch {
            return false
          }
        },
      }
    } catch {
      deps.onFailure('writer-proof')
      return { writerProven: false }
    } finally {
      clearTimeout(timer)
      deps.onComplete()
    }
  }

  return () => {
    if (!started) {
      started = true
      settle(cleanup())
    }
    return result
  }
}
