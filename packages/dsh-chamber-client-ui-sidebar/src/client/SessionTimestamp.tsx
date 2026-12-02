import { relativeTimeBucket } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { usePaintedExternalStore } from './sidebar-painted.ts'
import { useSidebarSection } from './sidebar-context.ts'
import cc from './sidebar-chamber.module.css'

const listeners = new Set<() => void>()
let tick: ReturnType<typeof setInterval> | undefined

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  tick ??= setInterval(() => {
    if (!document.hidden) for (const update of listeners) update()
  }, 60_000)
  return () => {
    listeners.delete(listener)
    if (listeners.size !== 0) return
    clearInterval(tick)
    tick = undefined
  }
}

/** Coarse page clock for the painted list's resting timestamp. */
export function SessionTimestamp({ updatedAt }: { updatedAt: number }) {
  const { t } = useSidebarSection()
  const label = usePaintedExternalStore(subscribe, () => {
    const { unit, n } = relativeTimeBucket(updatedAt, Date.now())
    return unit === 'now' ? t('time.now') : t(`time.${unit}`, { n })
  })
  return <time className={cc.sessionTime} dateTime={new Date(updatedAt).toISOString()}>{label}</time>
}
