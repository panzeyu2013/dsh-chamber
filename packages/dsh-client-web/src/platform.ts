/**
 * Shared browser platform modules: seeding, bundling externals and Vite aliases consume this list so identities cannot drift.
 *
 * Mirrors upstream `packages/client/web/src/platform.ts` word for word (alpha.3 list:
 * the third-party identities + cordis + the `staticLinked` client-store + the three
 * `immediately` client packages ui-slots/ui-primitives/ui-dockkit). The list is the
 * ORACLE of "module identities every dynamic bundle requires", not the seed table:
 * `seed.ts` seeds only the other eight words of this list (`Partial<Record<...>>`), and the
 * three immediately packages are answered by the composite's covered factories. Seeding
 * a package the host graph can emit as a client-plugin row is boot-fatal (the seed table
 * resolves first and materializes a namespace with no `apply`), so the seed list is a
 * strict subset of this one — the test locks both sides.
 */

/**
 * Named export carrying the module manifest of a `staticLinked` library. The library keeps its ordinary
 * exports; the manifest's factory returns those exports, without this one, and its `meta` describes the
 * library's compiled stylesheets.
 */
export const STATIC_MODULE_MANIFEST_EXPORT = '__$dsh_client_module_manifest'

/** The module specifiers the shell shares into the frozen module table. */
export const PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  // 平台词（上游 client/web platform.ts）：ui-sidebar-right 等 host 行
  // 以外部 require 消费它们，缺词即该行失败并连带 ui-chat（对话白屏）。
  'zod', '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
] as const

/** One platform module specifier (a seed-table key). */
export type PlatformModule = (typeof PLATFORM_MODULES)[number]

/**
 * Client externals the preload injects ahead of the module table (upstream shape,
 * `packages/client/web/src/platform.ts`). Empty today — the Swift sidecar preloads
 * nothing — but the symbol exists so a future upstream fill is adopted deliberately
 * instead of silently skipped.
 */
export const PRELOADED_CLIENT_EXTERNALS = [
] as const
