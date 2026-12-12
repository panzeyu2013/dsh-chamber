/**
 * Chamber's Vite renderer already imports React and React DOM before any host
 * graph loads. Seed those exact identities, the JSX runtime and TanStack Virtual
 * alongside the upstream static modules so every instance uses the same hooks.
 *
 * Upstream builds those five providers into ui-react's bundle. Its source entry
 * has an empty apply(). The composite covers that row to prevent the host bundle
 * from registering the same providers again. ui-slots, ui-primitives and
 * ui-dockkit still resolve through their respective covered factories.
 */
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as Cordis from '@deepseek-ai/cordis'
import * as Zod from 'zod'
import * as ReactVirtual from '@tanstack/react-virtual'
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
 * Supply shared third-party identities and package-generated manifests through one protocol.
 * @returns Initial module registrations; JavaScript and metadata factories are not evaluated here.
 */
export function getStaticModules(): readonly DshClientModuleManifest[] {
  // The satisfies pin is the projection contract: a word without a static import here
  // (or vice versa) fails to compile instead of drifting into a runtime require miss.
  return Object.values({
    'react': platform('react', React),
    'react/jsx-runtime': platform('react/jsx-runtime', ReactJsxRuntime),
    'react-dom': platform('react-dom', ReactDom),
    'react-dom/client': platform('react-dom/client', ReactDomClient),
    '@deepseek-ai/cordis': platform('@deepseek-ai/cordis', Cordis),
    'zod': platform('zod', Zod),
    '@tanstack/react-virtual': platform('@tanstack/react-virtual', ReactVirtual),
    '@deepseek-ai/dsh-client-store': compiledModule('@deepseek-ai/dsh-client-store', ClientStore),
  } satisfies Partial<Record<PlatformModule, DshClientModuleManifest>>)
}
