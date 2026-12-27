/** Dispatch synchronously over a stable listener set. Event streams always fan out.
 * State streams stop if a listener synchronously published a newer value. */
export function createChannel<Args extends unknown[]>(
  label: (args: Args) => string,
  current?: (args: Args) => boolean,
) {
  const listeners = new Set<(...args: Args) => void>()
  function subscribe(listener: (...args: Args) => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  function emit(...args: Args): void {
    if (!listeners.size) return
    for (const listener of [...listeners]) {
      if (current && !current(args)) break
      try {
        listener(...args)
      } catch (error) {
        console.error(`${label(args)}:`, error)
      }
    }
  }
  return { subscribe, emit }
}
