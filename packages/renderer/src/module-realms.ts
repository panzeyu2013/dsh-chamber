/** The upstream module system is shared by the page, while each source owns a Loader. */

type RealmScript = { readonly url: string }
type RealmOptions = { readonly id: string; readonly signal: AbortSignal }

export interface BrowserModuleRealm {
  readonly id: string
  readonly window?: { readonly Function: FunctionConstructor }
  expose(bindings: Readonly<Record<string, unknown>>): Promise<void>
  execute(script: RealmScript): Promise<void>
  dispose(): Promise<void>
}

interface RealmRegistry {
  create(name: string, options: RealmOptions): Promise<BrowserModuleRealm>
}

interface RealmRegistryHost {
  installRealmRegistry(registry: RealmRegistry): () => void
}

const wiredModules = new WeakSet<object>()

/** Keep the remaining providers usable when the most recently mounted source goes away. */
export function wirePageModuleRealms(
  modules: object,
  execute: (realm: BrowserModuleRealm, script: RealmScript) => Promise<void>,
): void {
  if (wiredModules.has(modules)) return
  const host = modules as Partial<RealmRegistryHost>
  if (typeof host.installRealmRegistry !== 'function') return

  const registrations = new Set<{ registry: RealmRegistry }>()
  host.installRealmRegistry({
    async create(name, options) {
      const registration = [...registrations].at(-1)
      if (registration === undefined) throw new Error('dsh-chamber: no active script Realm provider')
      const realm = await registration.registry.create(name, options)
      return {
        id: realm.id,
        expose: bindings => realm.expose(bindings),
        execute: script => execute(realm, script),
        dispose: () => realm.dispose(),
      }
    },
  })
  host.installRealmRegistry = registry => {
    const registration = { registry }
    registrations.add(registration)
    return () => {
      registrations.delete(registration)
    }
  }
  wiredModules.add(modules)
}
