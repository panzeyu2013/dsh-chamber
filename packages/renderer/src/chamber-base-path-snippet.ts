/**
 * Shared per-entry chamber base-path source snippets (design 09 §4).
 *
 * Every client plugin runs with the effective per-entry base path on its context:
 * `chamberSourceBoundBasePath` (a managed remote source fingerprint scope) wins over
 * `chamberBasePath` (the instance `/api/i/<id>` prefix); an absent fact is the empty
 * string. The functions here return the SOURCE TEXT spliced into build-time vendor
 * patches and runtime client-plugin bundles, so both patch layers spell one rule.
 *
 * Two forms:
 *  - `normalizeChamberBasePath`: the effective base with trailing slashes removed,
 *    for sites that append their own route or path segments (and for layout/base
 *    props that must carry no trailing slash).
 *  - `chamberFileApiBase`: the file-API directory prefix: empty stays empty,
 *    otherwise the normalized base plus exactly one `/`.
 */

/** Options for one generated base-path source expression. */
export interface ChamberBasePathSnippetOptions {
  /** Context identifier in the generated expression (default `ctx`). */
  readonly ctx?: string
  /**
   * Pass `false` as the strict argument of `ctx.get` (the layout reads its
   * facts through disposal rather than only while the provider fiber is active).
   */
  readonly strict?: boolean
}

/** One `ctx.get(<service>)` call expression. */
function chamberBasePathGet(service: string, options: ChamberBasePathSnippetOptions): string {
  const ctx = options.ctx ?? 'ctx'
  return `${ctx}.get('${service}'${options.strict === false ? ', false' : ''})`
}

/**
 * Source expression for the raw per-entry base-path lookup (`undefined` when absent).
 * @param options - context identifier and `ctx.get` strict argument variant.
 * @returns a source expression evaluating to the effective base path or `undefined`.
 */
export function chamberBasePathLookup(options: ChamberBasePathSnippetOptions = {}): string {
  const sourceBound = chamberBasePathGet('chamberSourceBoundBasePath', options)
  const base = chamberBasePathGet('chamberBasePath', options)
  return `(${sourceBound} ?? ${base})`
}

/**
 * Source expression for the normalized per-entry base path (no trailing slash).
 * @param options - context/strict options, or `value` naming an existing string expression.
 * @returns a source expression evaluating to the effective base path ('' when absent).
 */
export function normalizeChamberBasePath(
  options: ChamberBasePathSnippetOptions & { readonly value?: string } = {},
): string {
  if (options.value !== undefined) return `(${options.value}.replace(/\\/+$/, ''))`
  const sourceBound = chamberBasePathGet('chamberSourceBoundBasePath', options)
  const base = chamberBasePathGet('chamberBasePath', options)
  return `(${sourceBound} ?? ${base} ?? '').replace(/\\/+$/, '')`
}

/**
 * Source expression for the file-API directory prefix derived from a normalized base.
 * @param base - source expression holding the normalized base path.
 * @returns a source expression evaluating to '' or `<base>/`.
 */
export function chamberFileApiBase(base = 'chamberBasePath'): string {
  return `${base} === '' ? '' : \`\${${base}}/\``
}

/**
 * Source expression for the absolute per-entry base URL, falling back to the page base.
 * @param base - source expression holding the normalized base path.
 * @param documentBase - source expression for the page base URL.
 * @returns a source expression evaluating to an absolute URL.
 */
export function chamberAbsoluteBase(base = 'chamberBasePath', documentBase = 'document.baseURI'): string {
  return `${base} === '' ? ${documentBase} : new URL(\`\${${base}}/\`, ${documentBase}).href`
}
