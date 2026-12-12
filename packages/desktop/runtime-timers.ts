/** Owns the desktop runtime's periodic check and known-good promotion timers. */
export function createRuntimeTimers(deps: {
  runRuntimeCheck(): Promise<unknown>
  canPromote(): boolean
  promote(): unknown
  onPromotionError(error: unknown): void
}): () => void {
  const startupCheck = setTimeout(() => {
    void deps.runRuntimeCheck()
  }, 15_000)
  const periodicCheck = setInterval(
    () => {
      void deps.runRuntimeCheck()
    },
    6 * 60 * 60 * 1_000,
  )
  const promotion = setInterval(
    () => {
      if (!deps.canPromote()) return
      try {
        deps.promote()
      } catch (error) {
        deps.onPromotionError(error)
      }
    },
    60 * 60 * 1_000,
  )
  startupCheck.unref()
  periodicCheck.unref()
  promotion.unref()
  return () => {
    clearTimeout(startupCheck)
    clearInterval(periodicCheck)
    clearInterval(promotion)
  }
}
