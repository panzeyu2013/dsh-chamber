import { frameText, readDocumentLocale } from '../locales.ts'

// This face is read from the sending context. The page channel, selected source
// and session id cannot identify a particular official connection generation.
export interface PromptConnection {
  generation: {
    getSnapshot(): object | undefined
    subscribe(listener: () => void): () => void
  }
}

function decision() {
  let resolve!: (ok: boolean) => void
  const promise = new Promise<boolean>(finish => {
    resolve = finish
  })
  return { promise, resolve }
}

interface ModelChange {
  owner: object | undefined
  ready: Promise<boolean>
  finish(ok: boolean): void
  waiting: boolean
}

const latest = new WeakMap<object, ModelChange>()

/** A directory owns only its own writes, even during overlapping service disposal. */
export class ModelWrites {
  private readonly owned = new Map<object, ModelChange>()

  private readonly dispatched = new WeakMap<object, Promise<boolean>>()

  // The picker and /model share a binding. Never put two mutations for that
  // binding on the wire together. While one is outstanding only the newest
  // unsent choice survives. Unrelated sessions have no common queue.
  async select<T extends { ok: boolean }>(
    session: object,
    connection: PromptConnection,
    send: () => Promise<T>,
  ): Promise<T | undefined> {
    const generation = connection?.generation
    const owner = generation?.getSnapshot()
    const previous = this.dispatched.get(session)
    latest.get(session)?.finish(false)
    const { promise, resolve } = decision()
    const change = { owner, ready: promise, finish: resolve, waiting: true }
    this.owned.set(session, change)
    latest.set(session, change)
    const current = () => owner !== undefined && generation.getSnapshot() === owner && latest.get(session) === change
    let accepted = false
    let flight: ReturnType<typeof decision> | undefined
    try {
      if (previous && current()) {
        const stop = generation.subscribe(() => change.finish(false))
        try {
          await Promise.race([previous, change.ready])
        } finally {
          stop()
        }
      }
      if (!current()) return undefined
      flight = decision()
      this.dispatched.set(session, flight.promise)
      const result = await send()
      if (!current()) return undefined
      accepted = result.ok
      return result
    } finally {
      if (flight) {
        if (this.dispatched.get(session) === flight.promise) this.dispatched.delete(session)
        flight.resolve(accepted)
      }
      change.waiting = false
      change.finish(accepted)
    }
  }

  release(session: object): void {
    const change = this.owned.get(session)
    if (!change) return
    change.finish(false)
    this.owned.delete(session)
    this.dispatched.delete(session)
    if (latest.get(session) === change) latest.delete(session)
  }

  reset(): void {
    for (const session of this.owned.keys()) this.release(session)
  }
}

function unconfirmed(): never {
  throw new Error(frameText(readDocumentLocale(), 'composer.modelUnconfirmed'))
}

function admission(session: object, connection: PromptConnection, signal?: AbortSignal) {
  const generation = connection?.generation
  const owner = generation?.getSnapshot()
  const change = latest.get(session)
  const waiting = change?.waiting === true
  function assertCurrent() {
    signal?.throwIfAborted()
    if (!owner || owner !== generation.getSnapshot()) throw new DOMException('Connection changed', 'AbortError')
    if (latest.get(session) !== change || (change && change.owner !== owner)) unconfirmed()
  }
  async function confirmForPrompt() {
    assertCurrent()
    if (!waiting || !change) return
    const lost = decision()
    const cancel = () => lost.resolve(false)
    const stop = generation.subscribe(cancel)
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      if (!(await Promise.race([change.ready, lost.promise]))) {
        assertCurrent()
        unconfirmed()
      }
    } finally {
      stop()
      signal?.removeEventListener('abort', cancel)
    }
  }
  return { session, generation, waiting, confirmForPrompt, assertCurrent }
}

// Reference expansion starts before the prompt service. Carry the original
// generation and write (including absence) through exactly one sink invocation.
const prepared = new WeakMap<AbortSignal, ReturnType<typeof admission>>()

export function orderSerializedPrompt(
  session: object,
  prompt: string | Promise<string>,
  signal: AbortSignal,
  connection: PromptConnection,
): string | Promise<string> {
  const ticket = admission(session, connection, signal)
  prepared.set(signal, ticket)
  if (typeof prompt === 'string' && (prompt !== '' || !ticket.waiting)) return prompt
  return Promise.resolve(prompt).then(async text => {
    if (ticket.waiting) await ticket.confirmForPrompt()
    ticket.assertCurrent()
    return text
  })
}

export function capturePrompt(session: object, connection: PromptConnection, signal?: AbortSignal) {
  const ticket = signal && prepared.get(signal)
  if (!ticket) return admission(session, connection, signal)
  prepared.delete(signal)
  if (ticket.session !== session || ticket.generation !== connection?.generation)
    throw new DOMException('Session changed', 'AbortError')
  return ticket
}
