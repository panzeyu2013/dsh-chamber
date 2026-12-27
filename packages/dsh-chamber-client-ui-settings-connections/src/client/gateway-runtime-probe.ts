/** Gateway-card runtime-probe cadence: while the section is mounted, connected gateway
 *  cards re-read /chamber/runtime/status at this interval so the「启动实例」action tracks
 *  the managed dsh's own state (a host-side crash needs no user action here). */
const GATEWAY_RUNTIME_PROBE_INTERVAL_MS = 20_000

/** One probe per connected card. A new refresh supersedes an old response even
 * when the fetch implementation ignores cancellation. */
export function watchGatewayRuntime(
  read: (signal: AbortSignal) => Promise<string | null>,
  publish: (state: string | undefined) => void,
) {
  let active: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let previous: string | undefined
  async function refresh() {
    if (closed) return
    clearTimeout(timer)
    const controller = new AbortController()
    const prior = active
    active = controller
    prior?.abort()
    let value: string | undefined
    try {
      value = (await read(controller.signal)) ?? undefined
    } catch {
      value = undefined
    }
    if (closed || active !== controller) return
    active = undefined
    timer = setTimeout(refresh, GATEWAY_RUNTIME_PROBE_INTERVAL_MS)
    if (previous !== value) {
      previous = value
      publish(value)
    }
  }
  void refresh()
  return {
    refresh,
    close() {
      closed = true
      clearTimeout(timer)
      active?.abort()
    },
  }
}
