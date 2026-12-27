import {
  fetchGithubReleases,
  isBoundedReleasesList,
  releaseDownloadBase,
  selectReleaseCandidate,
  GITHUB_OWNER,
  GITHUB_REPO,
} from './update-discovery.ts'
/**
 * Open-external allowlist for the settings「前往下载页」link: only this repo's GitHub
 * pages may be opened. Parsed with URL (not startsWith) so scheme/host/path-root are
 * pinned; encoded traversal is decoded/normalized, nested encoding (`%25…`) is refused
 * outright, and credentialed URLs are rejected even though URL.origin ignores userinfo.
 */
export function isAllowedReleaseUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  try {
    const url = new URL(raw)
    if (url.origin !== 'https://github.com') return false
    if (url.username !== '' || url.password !== '') return false
    // One decode suffices only when the original path has no encoded percent; reject
    // nested encoding outright (`%252f` can become `%2f` at one layer and `/` at another,
    // defeating a single-pass traversal check downstream).
    if (/%25/i.test(url.pathname)) return false
    const normalized = new URL(`https://github.com${decodeURIComponent(url.pathname)}`).pathname
    return normalized.startsWith(`/${GITHUB_OWNER}/${GITHUB_REPO}/`)
  } catch {
    return false
  }
}

/** Await the OS handoff and report its real outcome to the renderer. */
export async function openReleasePage(
  raw: unknown,
  openExternal: (url: string) => Promise<unknown>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isAllowedReleaseUrl(raw)) return { ok: false, error: 'url not allowed' }
  try {
    await openExternal(raw)
    return { ok: true }
  } catch {
    return { ok: false, error: 'open release page failed' }
  }
}

export function isBetaVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+-beta\.(0|[1-9]\d*)$/.test(version)
}

/**
 * Normalize the build-sealed channel from the packaged manifest. Only the two canonical
 * channel names are accepted; anything else (absent key, wrong type, typo, empty string)
 * is null = "no seal", so the caller falls back to the version-suffix/env derivation.
 * Pure + injectable: the precedence table is unit-testable without a packaged app.
 */
export function normalizeSealedChannel(value: unknown): 'stable' | 'beta' | null {
  return value === 'stable' || value === 'beta' ? value : null
}

/**
 * Resolve the effective feed channel. Priority: the explicit DSH_CHAMBER_UPDATE_CHANNEL=beta
 * opt-in (the documented dev/operator escape hatch — it can only ADD beta, never remove it,
 * exactly as before the seal existed) → the build-sealed manifest value (design 11 §4: the
 * packaged artifact states the channel it was built for, decoupled from the version-suffix
 * convention) → canonical `-beta.N` version suffix (a packaged beta prerelease is
 * intrinsically a beta install; requiring an env override would make a real beta silently
 * query stable). `sealed` must already be normalized by the caller; `env` is the explicit env seam.
 */
export function resolveChannel(
  version: string,
  sealed: 'stable' | 'beta' | null,
  env: Record<string, string | undefined> = process.env,
): 'stable' | 'beta' {
  if (env.DSH_CHAMBER_UPDATE_CHANNEL === 'beta') return 'beta'
  if (sealed !== null) return sealed
  return isBetaVersion(version) ? 'beta' : 'stable'
}

/** Select an exact prerelease asset base: never contains a `latest` path and a
 *  malformed/draft/stable release can never become a feed; shared selection comes from
 *  update-discovery.ts, only the no-candidate failure is updater-specific. */
export function betaReleaseDownloadBase(releases: unknown): string {
  if (!isBoundedReleasesList(releases)) throw new Error('invalid GitHub releases response')
  const selected = selectReleaseCandidate(releases, 'beta')
  if (selected === null) throw new Error('no published beta release is available')
  return releaseDownloadBase(selected.tag)
}

/** Public GitHub discovery used only for beta: query the bounded releases collection,
 *  then switch electron-updater to an exact-tag GenericProvider so GitHubProvider can
 *  never fall back from beta.yml to latest.yml. */
export async function resolveGithubBetaFeed(
  request: typeof fetch = globalThis.fetch,
  timeoutMs = 10_000,
): Promise<string> {
  const releases = await fetchGithubReleases(request, {
    timeoutMs,
    unavailableMessage: 'beta update discovery is unavailable',
    failureLabel: 'beta update discovery failed',
  })
  return betaReleaseDownloadBase(releases)
}

/** Build the release-page projection from the FEED's version — untrusted, so a
 *  non-semver-shaped version yields null (no fabricated URL); opening is gated by isAllowedReleaseUrl. */
export function releaseUrlFor(version: string): string | null {
  if (
    typeof version !== 'string' ||
    version === '' ||
    version.length > 128 ||
    !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)
  ) {
    return null
  }
  return `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${version}`
}
