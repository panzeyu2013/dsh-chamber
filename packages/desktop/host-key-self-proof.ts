import type { SpawnOptions } from 'node:child_process'
import type { SpawnedProcess } from './transport-provider.ts'

export type HostKeySpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => SpawnedProcess

/** One bounded ssh invocation for the self-proof; resolves on exit/error/timeout, never rejects. */
export function runSelfProof(
  args: string[],
  spawnFn: HostKeySpawnFn,
  timeoutMs: number,
  signal?: AbortSignal,
  markStarted?: () => void,
): Promise<{ stderr: string; timedOut: boolean }> {
  return new Promise(resolve => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let stderr = ''
    const done = (timedOut: boolean) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', stop)
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      resolve({ stderr, timedOut })
    }
    let child: SpawnedProcess
    const stop = () => {
      try {
        child?.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      done(true)
    }
    if (signal?.aborted) {
      done(false)
      return
    }
    try {
      markStarted?.()
      child = spawnFn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    } catch (error) {
      stderr = String(error)
      done(false)
      return
    }
    child.stderr?.on('data', chunk => {
      if (stderr.length < 2048) stderr += String(chunk)
    })
    child.on('error', error => {
      stderr += String(error)
      done(false)
    })
    child.on('exit', () => done(false))
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) {
      stop()
      return
    }
    timer = setTimeout(stop, timeoutMs)
    timer.unref?.()
  })
}
