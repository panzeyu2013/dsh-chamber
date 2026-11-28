/**
 * Foreground-phase DOM projection (design 14 §D1).
 *
 * WHY. The unified phase predicate already stops rAF-driven work, but pure-CSS animations
 * (spinners / shimmer / decorative loops) run on the compositor and keep painting while the
 * window is hidden or fully occluded — WebKit throttles page rendering, not the animation
 * timeline. One page attribute lets a single CSS rule pause them all without touching any
 * component stylesheet.
 *
 * CONTRACT. `html[data-chamber-phase="background"]` is present iff the unified phase gate is
 * closed (`background-phase.ts#shouldRunBackgroundPhase`, i.e. document hidden OR the shell
 * window hidden/occluded). The attribute is removed on the foreground edge, so animations
 * resume from their current position. No timers, no polling: the two phase sources (the
 * shell's visibility event and `visibilitychange`) are read through the ONE gate.
 */
import { shouldRunBackgroundPhase } from './background-phase.ts'
import { subscribeShellVisibility } from './shell-visibility.ts'

export const PHASE_ATTRIBUTE = 'data-chamber-phase'
export const BACKGROUND_PHASE_VALUE = 'background'

/**
 * Install the attribute projection on one document; returns the disposer (tests / teardown).
 * Applies the CURRENT phase immediately — a page booted while hidden starts paused.
 */
export function installPhaseAttribute(target: Document): () => void {
  const root = target.documentElement
  const apply = (): void => {
    const background = !shouldRunBackgroundPhase(target.visibilityState)
    const current = root.getAttribute(PHASE_ATTRIBUTE)
    if (background && current !== BACKGROUND_PHASE_VALUE) root.setAttribute(PHASE_ATTRIBUTE, BACKGROUND_PHASE_VALUE)
    else if (!background && current !== null) root.removeAttribute(PHASE_ATTRIBUTE)
  }
  apply()
  const unsubscribeShell = subscribeShellVisibility(apply)
  target.addEventListener('visibilitychange', apply)
  return () => {
    unsubscribeShell()
    target.removeEventListener('visibilitychange', apply)
    root.removeAttribute(PHASE_ATTRIBUTE)
  }
}
