/** Limit window and instance visibility rules to elements that use CSS motion. */
import { shouldRunBackgroundPhase } from './background-phase.ts'
import { subscribeShellVisibility } from './shell-visibility.ts'

const PHASE_ATTRIBUTE = 'data-chamber-phase'
const PAUSED_ANIMATION_ATTRIBUTE = 'data-chamber-animation-paused'
const INSTANCE_MOTION_ATTRIBUTE = 'data-chamber-instance-motion'
const capture = { capture: true }

/**
 * Use an attribute on each animation owner so restoring an occluded window does not
 * invalidate the styles of all its mounted conversations and sidebars.
 */
export function installPhaseAttribute(target: Document): () => void {
  const root = target.documentElement
  const scoped = typeof target.getAnimations === 'function'
  const paused = new Set<Element>()
  let sweep: IterableIterator<Element> | undefined
  let previousBackground: boolean | undefined
  const pause = (owner: Element): void => {
    if (!owner.isConnected || owner.ownerDocument !== target || paused.has(owner)) return
    paused.add(owner)
    owner.setAttribute(PAUSED_ANIMATION_ATTRIBUTE, '')
  }
  const rememberInstanceMotion = (event: Event): Element | null => {
    const owner = event.target as Element | null
    if (owner?.nodeType !== 1) return null
    if (!owner.hasAttribute(INSTANCE_MOTION_ATTRIBUTE) && owner.closest('.instance-shell') !== null) {
      owner.setAttribute(INSTANCE_MOTION_ATTRIBUTE, '')
    }
    return owner
  }
  const onAnimationStart = (event: AnimationEvent): void => {
    const owner = rememberInstanceMotion(event)
    if (!scoped || !previousBackground || owner === null) return
    // At most one owner joins per start. Inspect two so detached nodes are
    // revisited even during a sustained burst, without rescanning the set.
    sweep ??= paused.values()
    for (let i = 0; i < 2; i++) {
      const previous = sweep.next()
      if (previous.done) {
        sweep = undefined
        break
      }
      if (previous.value.isConnected) continue
      previous.value.removeAttribute(PAUSED_ANIMATION_ATTRIBUTE)
      paused.delete(previous.value)
    }
    pause(owner)
  }
  const resume = (): void => {
    sweep = undefined
    for (const owner of paused) owner.removeAttribute(PAUSED_ANIMATION_ATTRIBUTE)
    paused.clear()
  }
  const apply = (): void => {
    const background = !shouldRunBackgroundPhase(target.visibilityState)
    if (background === previousBackground) return
    previousBackground = background
    if (!scoped) {
      if (background) root.setAttribute(PHASE_ATTRIBUTE, 'background')
      else root.removeAttribute(PHASE_ATTRIBUTE)
      return
    }
    if (!background) {
      resume()
      return
    }
    // Reading getAnimations can flush style. Do it only on the way out.
    // Snapshot first so our writes cannot force repeated style resolution.
    const owners = target.getAnimations().flatMap(animation => {
      const effect = animation.effect
      if (!('animationName' in animation) || effect === null || !('target' in effect)) return []
      const owner = (effect as KeyframeEffect).target
      return owner === null ? [] : [owner]
    })
    for (const owner of owners) pause(owner)
  }
  // Instance reveals also toggle visibility. Learn the small set that needs a
  // motion rule from browser events, with no style query during view switches.
  target.addEventListener('animationstart', onAnimationStart, capture)
  target.addEventListener('transitionrun', rememberInstanceMotion, capture)
  apply()
  const unsubscribeShell = subscribeShellVisibility(apply)
  target.addEventListener('visibilitychange', apply)
  return () => {
    unsubscribeShell()
    target.removeEventListener('animationstart', onAnimationStart, capture)
    target.removeEventListener('transitionrun', rememberInstanceMotion, capture)
    target.removeEventListener('visibilitychange', apply)
    if (scoped) resume()
    else root.removeAttribute(PHASE_ATTRIBUTE)
  }
}
