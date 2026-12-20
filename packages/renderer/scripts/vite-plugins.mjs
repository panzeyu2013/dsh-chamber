/**
 * Testable Vite plugin factories for the renderer build (design 05 §2/§3.6,
 * P-02). `vite.config.mjs` only composes these with the vendored patch list.
 */
import {
  isAbsoluteSpecifier as defaultIsAbsoluteSpecifier,
  normalizeModuleId as defaultNormalizeModuleId,
} from './module-id-path.mjs'

/**
 * Vendor-chunk membership, by exact npm package name — copied from apps/web
 * (math/highlight/markdown families; only packages workspace code imports
 * DIRECTLY need listing — rollup's chunk coloring pulls the private
 * transitive deps in automatically). Every member must be React-free.
 */
const VENDOR_PACKAGES = new Set([
  'katex',
  'shiki',
  'mdast-util-from-markdown',
  'mdast-util-gfm',
  'micromark-core-commonmark',
  'micromark-extension-gfm',
  'micromark-factory-space',
  'micromark-util-character',
  'micromark-util-classify-character',
  'micromark-util-sanitize-uri',
  'micromark-util-symbol',
  'micromark-util-types',
])

/** Boot grammars statically imported by ui-primitives' highlight.ts (vendor chunk; lazy ones stay on-demand). */
const BOOT_GRAMMAR_FILES = ['dist/typescript.mjs', 'dist/shellscript.mjs', 'dist/json.mjs']

/**
 * Bare (non-workspace) npm specifiers imported from vendor source: node
 * resolution walks up from the vendor directory (the external dsh checkout,
 * which carries no node_modules), so every such import is resolved from the
 * renderer's own install tree instead (declared in packages/renderer
 * devDependencies — the bundler-consumer pattern apps/web uses). Workspace
 * (@deepseek-ai) and relative specifiers are left to the other plugins.
 *
 * Absolute filesystem paths (POSIX, Windows drive, UNC, device) are always
 * left to Vite's resolver: alias replacements and entries arrive here in native
 * Windows spelling (`C:\...`), and resolving them through `require.resolve`
 * bypassed Vite's realpath+normalizePath and produced a second module id for
 * the same file (audit-build S4). UNC/device paths Vite cannot resolve fail the
 * build loudly instead of silently riding `require.resolve`.
 *
 * `simple-icons` is the one specifier that must NOT ride `require` resolution:
 * its package exports pick the CJS `index.js` under the `require` condition,
 * and Rollup cannot tree-shake that 5.2 MB icon table — the chamber entry then
 * ships every artwork although vendor ui-primitives' SiteGlyph imports 34. It
 * resolves to the package's ESM entry instead (scripts/simple-icons-entry.mjs),
 * so Rollup keeps only the imported icons. The returned path is normalized at
 * this boundary so Windows receives a forward-slash module id.
 */
export function createNpmFallback({
  requireFromRenderer,
  resolveSimpleIconsEsmEntry,
  normalizeModuleId = defaultNormalizeModuleId,
  isAbsoluteSpecifier = defaultIsAbsoluteSpecifier,
}) {
  return {
    name: 'dsh-chamber-npm-fallback',
    enforce: 'pre',
    resolveId(specifier) {
      if (typeof specifier !== 'string') return undefined
      // Virtual modules are owned by their producers; never re-resolve them.
      if (specifier.startsWith('\0') || specifier.startsWith('virtual:')) return undefined
      if (
        specifier.startsWith('.') ||
        specifier.startsWith('node:') ||
        specifier.startsWith('@deepseek-ai/') ||
        isAbsoluteSpecifier(specifier)
      )
        return undefined
      if (specifier === 'simple-icons') return normalizeModuleId(resolveSimpleIconsEsmEntry(requireFromRenderer))
      try {
        return normalizeModuleId(requireFromRenderer.resolve(specifier))
      } catch {
        return undefined
      }
    },
  }
}

/**
 * Wrap a shared vendor-source resolver for Vite's `resolveId`: normalize only
 * the returned id and preserve `undefined` untouched (it means "not mine", not
 * an id to normalize). `resolveVendorSource` itself keeps returning native
 * paths for its esbuild/TypeScript consumers (`vendorTypePaths`).
 * @param {(specifier: string, importer?: string, options?: unknown) => string | undefined} resolveVendorSource
 * @param {(value: unknown) => unknown} [normalizeModuleId]
 * @returns {(specifier: string, importer?: string, options?: unknown) => unknown}
 */
export function wrapVendorResolver(resolveVendorSource, normalizeModuleId = defaultNormalizeModuleId) {
  return (specifier, importer, options) => {
    const resolved = resolveVendorSource(specifier, importer, options)
    return resolved === undefined ? undefined : normalizeModuleId(resolved)
  }
}

/** Parse the npm package name out of an already-normalized module id. */
function packageFromNormalizedId(normalized) {
  const parts = normalized.split('/node_modules/')
  if (parts.length === 1) return undefined
  const [first, second] = parts[parts.length - 1].split('/')
  if (first.startsWith('.')) return undefined
  if (first.startsWith('@')) return second === undefined ? undefined : `${first}/${second}`
  return first
}

/** Parse the npm package name out of a (defensively normalized) module id. */
export function npmPackageOf(id, normalizeModuleId = defaultNormalizeModuleId) {
  if (typeof id !== 'string') return undefined
  return packageFromNormalizedId(normalizeModuleId(id))
}

/** Build the defensive manualChunks function with the shared path normalizer. */
export function createManualChunks({
  normalizeModuleId = defaultNormalizeModuleId,
  vendorPackages = VENDOR_PACKAGES,
  bootGrammarFiles = BOOT_GRAMMAR_FILES,
} = {}) {
  return function manualChunks(id) {
    // Vite's CommonJS transform adds this helper to otherwise unrelated imports.
    // Its own chunk keeps the page entry from pulling in the syntax vendor bundle.
    if (id === '\0commonjsHelpers.js') return 'commonjs-runtime'
    if (typeof id !== 'string') return undefined
    const normalized = normalizeModuleId(id)
    const pkg = packageFromNormalizedId(normalized)
    if (pkg === undefined) return undefined
    if (pkg === '@shikijs/langs') {
      return bootGrammarFiles.some(file => normalized.endsWith(`/${file}`)) ? 'vendor' : undefined
    }
    return vendorPackages.has(pkg) ? 'vendor' : undefined
  }
}

/** Build chunkFileNames with the shared path normalizer (language chunks stay under assets/langs/). */
export function createChunkFileNames({ normalizeModuleId = defaultNormalizeModuleId } = {}) {
  return function chunkFileNames(chunk) {
    const isLangChunk = chunk.moduleIds.some(id => normalizeModuleId(id).includes('/node_modules/@shikijs/langs/'))
    return isLangChunk ? 'assets/langs/[name]-[hash].js' : 'assets/[name]-[hash].js'
  }
}
