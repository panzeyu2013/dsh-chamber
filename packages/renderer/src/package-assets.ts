/**
 * Package-asset URL resolution for the N-ctx page (design 09 §4).
 *
 * Upstream `require.asset(reference)` compiles to a DOCUMENT-relative package-asset
 * reference, `plugins/<package>/assets/<file>` (client-modules `packageAssetReference`),
 * because a native dsh page is served by the host that owns the package. The chamber
 * page is one document served by the CONTROL PLANE while every package lives behind an
 * instance proxy (`/api/i/<id>/plugins/...`), so the module system's identity default
 * sends every extra-row package asset to the control-plane origin and 404s (the official
 * connectors tab's brand icons are the first visible victim).
 *
 * This resolver prefixes such a reference with the proxy base of the instance that
 * CLAIMED the package's module on this page: that is the base the bundle itself was
 * fetched from, and the page-level first-load-wins claim fixes one owner per package,
 * so the URL cannot point at a different instance than the factory rendering it. Covered
 * rows are unaffected — the composite build rewrites their asset imports at build time,
 * so their code never calls this seam. Anything that is not an upstream package-asset
 * reference keeps the identity default.
 */
import { clientPluginRowClaim } from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'

/** The upstream package-asset reference: `plugins/<package>/assets/<encoded path>`. */
const PACKAGE_ASSET_REFERENCE = /^plugins\/((?:@[^/]+\/)?[^/]+)\/assets\//u

/** The combo segment between an instance proxy base and one entry's resource. */
const COMBO_MARKER = '/plugins/??'

/**
 * Resolve one upstream package-asset reference against the instance that claimed the
 * package on this page.
 * @param reference - the compiled `plugins/<package>/assets/<file>` reference.
 * @returns the reference prefixed with the claiming instance's `/api/i/<id>` base, or the
 *   reference unchanged when it is not a package asset or the package has no claim.
 */
export function resolveChamberPackageAsset(reference: string): string {
  const match = PACKAGE_ASSET_REFERENCE.exec(reference)
  const packageName = match?.[1]
  if (packageName === undefined) return reference
  const claim = clientPluginRowClaim(packageName)
  if (claim === undefined) return reference
  const marker = claim.url.indexOf(COMBO_MARKER)
  if (marker <= 0) return reference
  const suffix = reference.startsWith('/') ? reference.slice(1) : reference
  return `${claim.url.slice(0, marker)}/${suffix}`
}
