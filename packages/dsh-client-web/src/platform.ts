/**
 * Shared browser platform modules: seeding, bundling externals and Vite aliases consume
 * this list so identities cannot drift.
 *
 * Mirrors upstream `packages/client/web/src/platform.ts` word for word: the 11 module
 * identities every dynamic bundle may require from the module table. The list is the
 * ORACLE of those identities, not one supply surface — since 0.2.3-alpha.4 its members
 * are answered by THREE owners, declared below:
 *   - `SEEDED_PLATFORM_MODULES` — registered by the shell's seed at module-system
 *     creation (cordis / zod / the staticLinked client-store);
 *   - `PROVIDED_PLATFORM_MODULES` — provided by the chamber composite's `immediately`
 *     boot row through the upstream `provides` protocol (the React family + TanStack
 *     Virtual; upstream answers them from its own `ui-react` row, the chamber page from
 *     its composite row so one page-wide identity serves every N-ctx shell);
 *   - `COMPOSITE_PLATFORM_MODULES` — `immediately` client packages answered by the
 *     composite's covered module-table factories (ui-slots / ui-primitives / ui-dockkit).
 * Seeding a word another owner answers is boot-fatal (the seed registers first), which
 * is why these sets are disjoint and the tests lock all three sides.
 */

/**
 * Named export carrying the module manifest of a `staticLinked` library. The library keeps its ordinary
 * exports; the manifest's factory returns those exports, without this one, and its `meta` describes the
 * library's compiled stylesheets.
 */
export const STATIC_MODULE_MANIFEST_EXPORT = '__$dsh_client_module_manifest'

/**
 * Seed words: the module system registers these manifests at CREATION, before any
 * bundle executes. This is upstream alpha.4's web seed table (3 words).
 */
export const SEEDED_PLATFORM_MODULES = [
  '@deepseek-ai/cordis',
  'zod',
  '@deepseek-ai/dsh-client-store',
] as const

/**
 * Words the chamber composite's `immediately` boot row PROVIDES (upstream `ui-react`'s
 * `provides` map: React, React DOM and TanStack Virtual). The factories return the same
 * bundled module instances the shell and composite statically import, so a host-graph
 * bundle requiring one shares the page's single React identity.
 */
export const PROVIDED_PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@tanstack/react-virtual',
] as const

/**
 * `immediately` client packages whose client faces are answered by the composite's
 * covered module-table factories. They stay platform words (every dynamic bundle may
 * require them without declaring them) but are never seeded.
 */
export const COMPOSITE_PLATFORM_MODULES = [
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
] as const

/** The module specifiers the shell shares into the frozen module table (upstream order). */
export const PLATFORM_MODULES = [
  ...PROVIDED_PLATFORM_MODULES.slice(0, 4),
  SEEDED_PLATFORM_MODULES[0], SEEDED_PLATFORM_MODULES[1],
  PROVIDED_PLATFORM_MODULES[4],
  SEEDED_PLATFORM_MODULES[2],
  ...COMPOSITE_PLATFORM_MODULES,
] as const

/** One platform module specifier. */
export type PlatformModule = (typeof PLATFORM_MODULES)[number]

/**
 * Client externals the preload injects ahead of the module table (upstream shape,
 * `packages/client/web/src/platform.ts`). Empty today — the Swift sidecar preloads
 * nothing — but the symbol exists so a future upstream fill is adopted deliberately
 * instead of silently skipped.
 */
export const PRELOADED_CLIENT_EXTERNALS = [
] as const
