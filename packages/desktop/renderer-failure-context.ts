/**
 * Bounded renderer-recovery failure context (Electron-free pure helpers).
 *
 * The Windows Electron main records the last main-frame `did-fail-load` and
 * `preload-error` details while its bounded reload budget runs; when the budget is
 * exhausted, the recovery dialog and crash report include a bounded summary. Strings
 * are stripped of control characters and capped so a hostile URL/error cannot grow
 * the fatal report without limit.
 */

/** Upper bound for the formatted failure context appended to the fatal detail. */
export const MAX_RENDERER_FAILURE_CONTEXT_CHARS = 1_200
const MAX_FIELD_CHARS = 400

export interface MainFrameLoadFailure {
  readonly errorCode: number
  readonly description: string
  readonly validatedURL: string
  readonly isMainFrame: boolean
}

export interface PreloadFailure {
  readonly preloadPath: string
  readonly error: string
}

export interface RendererFailureContext {
  readonly loadFailure?: MainFrameLoadFailure
  readonly preloadFailure?: PreloadFailure
}

function boundText(value: string, maxChars: number): string {
  const cleaned = [...value]
    .map(character => {
      const code = character.charCodeAt(0)
      return code < 0x20 || code === 0x7f ? ' ' : character
    })
    .join('')
    .trim()
  const chars = [...cleaned]
  return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars - 1).join('') + '…'
}

/** Capture one bounded main-frame load failure (field-level caps). */
export function createMainFrameLoadFailure(
  errorCode: number,
  description: string,
  validatedURL: string,
  isMainFrame: boolean,
): MainFrameLoadFailure {
  return {
    errorCode: Number.isFinite(errorCode) ? errorCode : -1,
    description: boundText(description, MAX_FIELD_CHARS),
    validatedURL: boundText(validatedURL, MAX_FIELD_CHARS),
    isMainFrame,
  }
}

/** Capture one bounded preload failure. */
export function createPreloadFailure(preloadPath: string, error: string): PreloadFailure {
  return {
    preloadPath: boundText(preloadPath, MAX_FIELD_CHARS),
    error: boundText(error, MAX_FIELD_CHARS),
  }
}

/** Format the last failures for the fatal detail/crash report; empty when none were recorded. */
export function formatRendererFailureContext(failure: RendererFailureContext): string {
  const lines: string[] = []
  if (failure.loadFailure !== undefined) {
    const { errorCode, description, validatedURL, isMainFrame } = failure.loadFailure
    lines.push(
      `主 frame 加载失败：errorCode=${String(errorCode)} description=${description} url=${validatedURL} isMainFrame=${String(isMainFrame)}`,
    )
  }
  if (failure.preloadFailure !== undefined) {
    const { preloadPath, error } = failure.preloadFailure
    lines.push(`preload 失败：path=${preloadPath} error=${error}`)
  }
  if (lines.length === 0) return ''
  const text = '最近失败上下文：\n' + lines.join('\n')
  const chars = [...text]
  return chars.length <= MAX_RENDERER_FAILURE_CONTEXT_CHARS
    ? text
    : chars.slice(0, MAX_RENDERER_FAILURE_CONTEXT_CHARS - 1).join('') + '…'
}
