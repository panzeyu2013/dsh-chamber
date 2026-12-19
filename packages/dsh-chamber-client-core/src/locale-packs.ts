/** Load plugin translations per source, leaving the baseline dictionaries
 * available synchronously throughout activation and language changes. */
type Language = 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt'
type Dictionary = Record<string, string>

interface Locale {
  getSnapshot(): { active: string }
  subscribe(listener: () => void): () => void
  register(namespace: string, language: string, dictionary: Dictionary): () => void
}

export function registerLocalePacks(
  locale: Locale,
  namespace: string,
  loaders: Record<Language, () => Promise<Dictionary>>,
): () => void {
  const registered = new Map<string, () => void>()
  let selected: string | undefined
  let disposed = false
  let generation = 0
  const sync = () => {
    const { active } = locale.getSnapshot()
    // Registration publishes a new revision synchronously on this same face.
    if (selected === active || disposed) return
    selected = active
    const request = ++generation
    if (registered.has(active) || !Object.hasOwn(loaders, active)) return
    void loaders[active as Language]().then(
      dictionary => {
        if (disposed || request !== generation) return
        const release = locale.register(namespace, active, dictionary)
        if (disposed) release()
        else registered.set(active, release)
      },
      // A missing asset leaves upstream English fallback in effect. Selecting
      // this language again retries without a loop on unrelated revisions.
      () => {},
    )
  }
  const unsubscribe = locale.subscribe(sync)
  sync()
  return () => {
    disposed = true
    unsubscribe()
    for (const release of registered.values()) release()
    registered.clear()
  }
}
