/**
 * A normal prompt already has a pending transcript or queue echo. The editor can own
 * the next draft independently while the upstream machine still owns that one send.
 */
interface Attempt {
  readonly draftSnapshot: string
  readonly occurrences: readonly unknown[]
  readonly quotes: readonly unknown[]
  readonly attachmentIds: readonly unknown[]
}

export interface Recovery {
  readonly text: string
  readonly dismiss: () => void
}

interface DraftState {
  readonly chamberTyping?: true
  readonly chamberUnconfirmed?: Recovery
}

export function draftState(input: unknown): DraftState {
  return (input ?? {}) as DraftState
}

export class OutgoingDraft<Draft extends { text: string }> {
  private pending?: { attempt: Attempt; draft: Draft }
  private recovery?: Recovery

  private readonly publish: () => void

  constructor(publish: () => void) {
    this.publish = publish
  }

  begin(attempt: Attempt, current: Draft, composing: boolean): boolean {
    const text = attempt.draftSnapshot
    if (
      this.pending ||
      this.recovery ||
      composing ||
      current.text !== text ||
      !text.trim() ||
      text.trimStart().startsWith('/') ||
      attempt.occurrences.length ||
      attempt.quotes.length ||
      attempt.attachmentIds.length
    )
      return false
    this.pending = { attempt, draft: current }
    return true
  }

  savedDraft(current: Draft): Draft {
    return this.pending && current.text === '' ? this.pending.draft : current
  }

  state(): DraftState {
    if (this.pending) return { chamberTyping: true }
    if (this.recovery) return { chamberUnconfirmed: this.recovery }
    return {}
  }

  /** Only this exact attempt owns the detached text, including an early Inbox acceptance. */
  settle(attempt: Attempt, ok: boolean, canRestore: boolean, restore: (text: string) => void): boolean {
    if (this.pending?.attempt !== attempt) return false
    delete this.pending
    if (!ok) {
      const text = attempt.draftSnapshot
      if (canRestore) restore(text)
      else {
        // Never splice a failed message into the next one or interrupt an IME composition.
        const recovery = {
          text,
          dismiss: () => {
            if (this.recovery === recovery) {
              delete this.recovery
              this.publish()
            }
          },
        }
        this.recovery = recovery
      }
    }
    return true
  }
}
