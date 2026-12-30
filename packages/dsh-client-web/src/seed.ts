/**
 * Initial module manifests: the ONLY entities the shell seeds into the frozen table at
 * module-system creation. `staticModules` is an array of `DshClientModuleManifest`s
 * ({ id, factory, meta? }), not a specifier→namespace record.
 *
 * The seed supplies Cordis under both module names, Zod and the
 * staticLinked client-store. React, React DOM, jsx-runtime and TanStack Virtual moved
 * OUT of the seed into the composite's `immediately` boot-row `provides` map
 * (`packages/renderer/src/react-provides.ts`, mirrored by
 * `platform.ts PROVIDED_PLATFORM_MODULES`), so there is exactly one page-level
 * framework identity: the same bundled modules the composite and the shell import.
 * The `immediately` client packages ui-slots/ui-primitives/ui-dockkit stay platform
 * words answered by the composite's covered factories — never seeded: the seed resolves
 * first and a word the host graph can also emit as a row is boot-fatal.
 */
import * as Cordis from '@deepseek-ai/cordis'
import * as Zod from 'zod'
import * as ClientStore from '@deepseek-ai/dsh-client-store'
import type { DshClientModuleManifest } from '@deepseek-ai/dsh-package-manifest'
import { STATIC_MODULE_MANIFEST_EXPORT, type PlatformModule } from './platform.ts'

function platform(id: string, exports: Record<string, unknown>): DshClientModuleManifest {
  return { id, factory: () => exports }
}

/**
 * Read the manifest a `staticLinked` library exports beside its ordinary exports.
 *
 * chamber deviation (C3 source-state build): upstream's `compiledModule()` REQUIRES the
 * build-time `__$dsh_client_module_manifest` export, which the chamber Vite build never
 * emits because it consumes the pinned vendor SOURCES instead of staticLinked npm libs.
 * An absent manifest therefore wraps the shell-static namespace locally (the exact
 * contract the old record table provided); a manifest that IS present is validated with
 * upstream's strictness, so a corrupted build fails loud instead of silently degrading.
 */
function compiledModule(id: string, namespace: object): DshClientModuleManifest {
  const manifest: unknown = Reflect.get(namespace, STATIC_MODULE_MANIFEST_EXPORT)
  if (manifest === undefined) return platform(id, namespace as Record<string, unknown>)
  if (typeof manifest !== 'object' || manifest === null
    || !('id' in manifest) || manifest.id !== id
    || !('factory' in manifest) || typeof manifest.factory !== 'function'
    || ('meta' in manifest && manifest.meta !== undefined && typeof manifest.meta !== 'function')) {
    throw new Error(`web boot: ${id} must be built with staticLinked before shell assembly`)
  }
  return manifest as DshClientModuleManifest
}

/**
 * Supply the shell seed's three shared identities through one protocol.
 * @returns Initial module registrations; JavaScript and metadata factories are not evaluated here.
 */
export function getStaticModules(): readonly DshClientModuleManifest[] {
  // The satisfies pin is the projection contract: a word without a static import here
  // (or vice versa) fails to compile instead of drifting into a runtime require miss.
  return Object.values({
    '@deepseek-ai/cordis': platform('@deepseek-ai/cordis', Cordis),
    'cordis': platform('cordis', Cordis),
    'zod': platform('zod', Zod),
    '@deepseek-ai/dsh-client-store': compiledModule('@deepseek-ai/dsh-client-store', ClientStore),
  } satisfies Partial<Record<PlatformModule, DshClientModuleManifest>>)
}
