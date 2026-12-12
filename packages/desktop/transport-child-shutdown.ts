import { signalChild, type SpawnedProcess } from './transport-provider.ts'

// A provider timeout and a later manager disconnect can target the same child.
// Child identity survives row removal and cannot be recycled like a numeric PID.
const exits = new WeakMap<SpawnedProcess, Promise<void>>()

/** A failed spawn has no pid and may never emit exit. A spawned process can
 * also emit error when kill fails, while it is still running. */
export function onTransportChildEnd(child: SpawnedProcess, release: () => void): void {
  let done = false
  const finish = () => {
    if (done) return
    done = true
    release()
  }
  child.on('exit', finish)
  child.on('error', () => {
    if (child.pid == null) finish()
  })
}

/** Request termination once. Only actual exit or a spawn failure settles the wait. */
export function stopTransportChild(child: SpawnedProcess, graceMs: number): Promise<void> {
  const pending = exits.get(child)
  if (pending) return pending
  const exit = new Promise<void>(resolve => {
    const timer = setTimeout(() => signalChild(child, 'SIGKILL'), graceMs)
    timer.unref?.()
    onTransportChildEnd(child, () => {
      clearTimeout(timer)
      resolve()
    })
  })
  exits.set(child, exit)
  signalChild(child, 'SIGTERM')
  return exit
}
