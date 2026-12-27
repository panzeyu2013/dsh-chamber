/**
 * Page-local scratch space for the latest workspace intent. Never put draft text on
 * the bridge, in a session projection or into a guessed/cached session id.
 */
export interface DraftTarget {
  sourceId: string
  fingerprint: string
  label: string
  navigation: AbortSignal
  operation?: symbol
  owns?: () => boolean
}
interface DraftView extends DraftTarget {
  editorId: number
  phase: 'preparing' | 'preserved' | 'opened'
  sessionId?: string
  preservedText?: string
}

export class NewSessionDraft {
  private view: DraftView | null = null
  private readonly listeners = new Set<() => void>()
  private editorId = 0
  private text = ''
  private composing = false

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.view

  private publish(view: DraftView | null): void {
    this.view?.navigation.removeEventListener('abort', this.abandon)
    this.view = view
    if (view && view.phase !== 'preserved') view.navigation.addEventListener('abort', this.abandon, { once: true })
    for (const listener of this.listeners) listener()
  }

  private readonly abandon = () => {
    const owner = this.view?.navigation
    // Starting the official open synchronously supersedes the creation signal.
    // Give its owner this turn to transfer the exact intent to the new signal.
    if (owner) queueMicrotask(() => this.end(owner))
  }

  begin(target: DraftTarget): void {
    if (target.navigation.aborted) return
    const previous = this.view
    // A workspace receipt starts the session operation on the same navigation.
    // A repeat click instead adopts the same operation with a new navigation.
    if (
      previous?.phase === 'preparing' &&
      previous.sourceId === target.sourceId &&
      previous.fingerprint === target.fingerprint &&
      previous.owns?.() !== false &&
      (previous.navigation === target.navigation ||
        (target.operation !== undefined && previous.operation === target.operation))
    ) {
      this.publish({ ...previous, ...target })
      return
    }
    if (previous) this.end(previous.navigation)
    // Never replace an unsaved draft with a different source's empty editor.
    if (!this.view) this.publish({ ...target, editorId: ++this.editorId, phase: 'preparing' })
  }

  opening(creation: AbortSignal | undefined, sourceId: string, fingerprint: string, navigation: AbortSignal): void {
    const view = this.view
    if (
      !view ||
      view.phase !== 'preparing' ||
      view.navigation !== creation ||
      navigation.aborted ||
      view.sourceId !== sourceId ||
      view.fingerprint !== fingerprint
    )
      return
    this.publish({ ...view, navigation })
  }

  opened(navigation: AbortSignal, sessionId: string): void {
    const view = this.view
    if (view?.navigation === navigation && !navigation.aborted && view.phase === 'preparing') {
      this.publish({ ...view, phase: 'opened', sessionId })
    }
  }

  end = (navigation: AbortSignal): void => {
    const view = this.view
    if (view?.navigation !== navigation || view.phase === 'preserved') return
    if (!this.text && !this.composing) this.dismiss()
    else this.publish({ ...view, phase: 'preserved', preservedText: this.text })
  }

  edit(text: string, composing: boolean, editorId: number): void {
    const view = this.view
    if (view?.editorId !== editorId || view.phase === 'preserved') return
    const resume = this.composing && !composing && view.phase === 'opened'
    this.text = text
    this.composing = composing
    if (resume) this.publish({ ...view })
  }

  /** A refused/occupied editor leaves the original available for manual copy. */
  transfer(offer: (target: DraftTarget, sessionId: string, text: string) => boolean): boolean {
    const view = this.view
    if (!view || view.phase !== 'opened' || !view.sessionId || this.composing || view.navigation.aborted) return false
    if (view.owns?.() === false || (this.text !== '' && !offer(view, view.sessionId, this.text))) {
      this.end(view.navigation)
      return false
    }
    if (this.view !== view) return false
    this.dismiss()
    return true
  }

  retire(sources: ReadonlySet<string>): void {
    if (this.view && sources.has(this.view.sourceId)) this.end(this.view.navigation)
  }

  dismiss = (editorId = this.view?.editorId): void => {
    if (editorId !== this.view?.editorId) return
    this.text = ''
    this.composing = false
    this.publish(null)
  }
}

export const newSessionDraft = new NewSessionDraft()
