/**
 * Validate the legacy frame-source option. Neither shipped desktop shell passes
 * an override; it is retained for legacy public callers. Preview URLs are derived
 * separately from the page's origin.
 */
import { isForwardFrameSource } from '@dsh-chamber/dsh-chamber-wire/forward'

/** Default frame-src claim (v1 behavior): document previews' blob: iframes only. */
const DEFAULT_BROWSER_FRAME_SOURCES: readonly string[] = Object.freeze(['blob:'])

// Compatibility for explicit v2 callers only.
const ANY_HTTP_SCHEME_FRAME_SOURCES: ReadonlySet<string> = new Set(['http:', 'https:'])

const MAX_FRAME_SOURCES = 512

/** One allowed frame-source spelling: wire loopback/alias host, blob:, or the bare scheme widening. */
function isAllowedBrowserFrameSource(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (ANY_HTTP_SCHEME_FRAME_SOURCES.has(value)) return true
  return isForwardFrameSource(value)
}

/**
 * Validate one caller-supplied frame-source list and return the canonical
 * (de-duplicated, first-seen order) array.
 *
 * @param value - the untrusted `ControlPlaneOptions.frameSources` value.
 * @returns the frozen canonical list; the default list when absent/null.
 * @throws TypeError when the value is not an array of allowed sources, misses
 *   `blob:` (document-preview contract), is empty or exceeds the cap.
 */
export function resolveBrowserFrameSources(value: unknown): readonly string[] {
  if (value === undefined || value === null) return DEFAULT_BROWSER_FRAME_SOURCES
  if (!Array.isArray(value)) throw new TypeError('frameSources must be an array of frame-src sources')
  const seen = new Set<string>()
  for (const item of value) {
    if (!isAllowedBrowserFrameSource(item)) {
      throw new TypeError('frameSources entry is not an allowed browser frame source: ' + JSON.stringify(item))
    }
    seen.add(item)
  }
  if (seen.size === 0) throw new TypeError('frameSources must not be empty')
  if (seen.size > MAX_FRAME_SOURCES) throw new TypeError('frameSources has too many entries')
  if (!seen.has('blob:')) throw new TypeError("frameSources must include 'blob:' for document previews")
  return Object.freeze([...seen])
}

/** Render the `frame-src` directive for one resolved list. */
export function frameSrcDirective(sources: readonly string[]): string {
  return 'frame-src ' + sources.join(' ')
}
