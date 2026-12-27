import { frameText, readDocumentLocale } from '../locales.ts'
import type { Recovery } from './outgoing-draft.ts'

/** Copyable, never automatically resent: a timeout can also mean a lost receipt. */
export function UnconfirmedDraft({ draft, message }: { draft: Recovery; message?: string }) {
  const locale = readDocumentLocale()
  const label = message ?? frameText(locale, 'composer.unconfirmed')
  return (
    <div className="chamber-unconfirmed" role="status">
      <details>
        <summary>{label}</summary>
        <textarea aria-label={label} readOnly value={draft.text} onFocus={event => event.currentTarget.select()} />
      </details>
      <button type="button" aria-label={frameText(locale, 'composer.discard')} onClick={draft.dismiss}>
        ×
      </button>
    </div>
  )
}
