/** Provider verifyUp promises are contractually bounded; this is the manager's
 *  last-resort deadline so a buggy/never-settling verifier cannot freeze the
 *  heartbeat with verifyInFlight=true forever. */
export async function withProbeDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Cancel the underlying operation first: a probed gateway must not finish a
      // session rotation after its deadline (and a disconnected transport must not
      // keep a request alive at all).
      onTimeout?.()
      reject(new Error('probe deadline exceeded'))
    }, timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([operation, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
