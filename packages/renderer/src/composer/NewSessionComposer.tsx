import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { frameText, type FrameLocale } from '../locales.ts'
import { offerInstanceDraft } from '../shell.ts'
import { findInstanceView } from '../app-hooks/use-view-reveal.ts'
import { UnconfirmedDraft } from './UnconfirmedDraft.tsx'
import { watchTargetEditor } from './target-editor.ts'
import { newSessionDraft as draft } from './new-session-draft.ts'

export function NewSessionComposer({ locale }: { locale: FrameLocale }) {
  const view = useSyncExternalStore(draft.subscribe, draft.snapshot)
  const input = useRef<HTMLTextAreaElement>(null)
  const composing = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (view?.phase !== 'opened' || !view.sessionId) return
    const root = findInstanceView(view.sourceId)
    const expire = () => draft.end(view.navigation)
    if (!root) return expire()
    return watchTargetEditor(
      root,
      view.sessionId,
      editor => {
        if (draft.snapshot() !== view) return
        const focused = input.current === document.activeElement
        if (draft.transfer(offerInstanceDraft) && focused) editor.focus({ preventScroll: true })
      },
      expire,
    )
  }, [view])
  if (!view) return null
  if (view.phase === 'preserved') {
    return (
      <section className="chamber-new-session chamber-preserved">
        <strong>{view.label}</strong>
        <UnconfirmedDraft
          message={frameText(locale, 'composer.preserved')}
          draft={{ text: view.preservedText ?? '', dismiss: () => draft.dismiss(view.editorId) }}
        />
      </section>
    )
  }
  const label = frameText(locale, 'composer.preparing')
  return (
    <section className="chamber-new-session" aria-label={label}>
      <div>
        <strong title={view.label}>{view.label}</strong>
        <button
          type="button"
          aria-label={frameText(locale, 'composer.discard')}
          onClick={() => draft.dismiss(view.editorId)}
        >
          ×
        </button>
      </div>
      <span role="status">{label}</span>
      <textarea
        key={view.editorId}
        ref={input}
        autoFocus
        aria-label={label}
        rows={3}
        onChange={event => draft.edit(event.currentTarget.value, composing.current === view.editorId, view.editorId)}
        onCompositionStart={event => {
          composing.current = view.editorId
          draft.edit(event.currentTarget.value, true, view.editorId)
        }}
        onCompositionEnd={event => {
          if (composing.current === view.editorId) composing.current = null
          draft.edit(event.currentTarget.value, false, view.editorId)
        }}
      />
    </section>
  )
}
