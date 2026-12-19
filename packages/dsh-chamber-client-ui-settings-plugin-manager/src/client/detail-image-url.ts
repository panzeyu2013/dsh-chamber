/**
 * Per-entry rewriting of the plugin manager bundle-detail image URL (design 09 §4 N-1).
 *
 * The reused upstream plugin manager builds bundle-detail image URLs against
 * `document.baseURI` (`api/plugin-manager/detail-file?...`). The chamber N-ctx page is
 * ONE document served from the control-plane origin, so that absolute URL targets the
 * control-plane root (404) instead of this instance's `/api/i/<id>/` base. The host
 * page cannot change the vendor store; this pure helper rewrites only the same-origin
 * detail-file URL onto the normalized per-entry root and leaves every other destination
 * (cross-origin, protocol-relative, fragment, already-prefixed, absent) untouched.
 */

/** Route of the plugin manager bundle-detail file endpoint (from the page origin). */
const DETAIL_FILE_PATH = '/api/plugin-manager/detail-file'

/**
 * Normalize a per-entry chamber root so a trailing slash never doubles the prefix.
 * @param chamberRoot - per-entry base path (`/api/i/<id>`, optionally source-bound).
 * @returns the root without trailing slashes ('' when the root was only slashes).
 */
function normalizeChamberRoot(chamberRoot: string): string {
  return chamberRoot.replace(/\/+$/u, '')
}

/**
 * Redirect a same-origin plugin-manager detail-file image URL under the per-entry root.
 * @param input - the `detailImage` result, or a caller-supplied relative/absolute URL.
 * @param chamberRoot - the effective per-entry base path (empty on an official-layout deployment).
 * @param documentBase - the page base URL (`document.baseURI`).
 * @returns the rewritten root-relative URL, or `input` unchanged when no rewrite applies.
 */
export function rewriteDetailImage(input: undefined, chamberRoot: string, documentBase: string): undefined
export function rewriteDetailImage(input: null, chamberRoot: string, documentBase: string): null
export function rewriteDetailImage(input: string, chamberRoot: string, documentBase: string): string
export function rewriteDetailImage(
  input: string | undefined,
  chamberRoot: string,
  documentBase: string,
): string | undefined
export function rewriteDetailImage(
  input: string | null | undefined,
  chamberRoot: string,
  documentBase: string,
): string | null | undefined
export function rewriteDetailImage(
  input: string | null | undefined,
  chamberRoot: string,
  documentBase: string,
): string | null | undefined {
  if (input === null || input === undefined) return input
  if (chamberRoot === '' || input.startsWith('#') || input.startsWith('//')) return input
  const root = normalizeChamberRoot(chamberRoot)
  if (root === '') return input
  let base: URL
  let url: URL
  try {
    base = new URL(documentBase)
    url = new URL(input, base)
  } catch {
    // An unparseable destination is returned as the caller wrote it.
    return input
  }
  if (url.origin !== base.origin || url.pathname !== DETAIL_FILE_PATH) return input
  if (url.pathname.startsWith(root + '/')) return input
  return root + url.pathname + url.search + url.hash
}
