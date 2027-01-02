/** Track only shells borrowed by a sidebar action. A normal view selection
 * or Settings takes ownership permanently, even if the action outlives it. */
export function reconcileSourceResidence(
  temporary: Map<string, string>,
  held: ReadonlyMap<string, string>,
  env: {
    current(id: string): string | undefined
    mounted(id: string): boolean
    adopted(id: string): boolean
    harvesting(id: string): boolean
    mount(id: string): void
    release(id: string): void
  },
): void {
  for (const [id, fingerprint] of temporary) {
    if (env.current(id) !== fingerprint || env.adopted(id)) temporary.delete(id)
    else if (held.get(id) !== fingerprint) {
      temporary.delete(id)
      if (env.mounted(id)) env.release(id)
    }
  }
  for (const [id, fingerprint] of held) {
    if (env.current(id) !== fingerprint || env.adopted(id)) continue
    if (!env.mounted(id) || env.harvesting(id)) temporary.set(id, fingerprint)
    if (!env.mounted(id)) env.mount(id)
  }
}
