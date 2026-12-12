import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { isRecord } from '@dsh-chamber/dsh-chamber-wire/json-guards'
import { shouldRunBackgroundPhase, subscribeBackgroundPhase } from './background-phase.ts'
import { frameText, readDocumentLocale } from './locales.ts'

interface TranscriptNode {
  readonly kind: string
  readonly data: unknown
}

function* textContent(parts: unknown): Iterable<string> {
  if (!Array.isArray(parts)) return
  for (const part of parts) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') yield part.text
  }
}

function* toolText(root: unknown): Iterable<string> {
  const pending = [root]
  while (pending.length > 0) {
    const tool = pending.pop()
    if (!isRecord(tool)) continue
    if (typeof tool.name === 'string') yield tool.name
    yield* textContent(tool.content)
    if (Array.isArray(tool.subCalls)) {
      for (let at = tool.subCalls.length - 1; at >= 0; at--) pending.push(tool.subCalls[at]!)
    }
  }
}

function* transcriptText(node: TranscriptNode): Iterable<string> {
  if (!isRecord(node.data)) return
  switch (node.kind) {
    case 'assistant-step':
      if (!Array.isArray(node.data.blocks)) break
      for (const block of node.data.blocks) {
        if (isRecord(block) && (block.kind === 'text' || block.kind === 'reasoning') && typeof block.text === 'string')
          yield block.text
      }
      break
    case 'user':
    case 'steering':
    case 'context':
    case 'turn-trigger':
      yield* textContent(node.data.content)
      break
    case 'tool-call':
      yield* toolText(node.data.root)
      break
  }
}

/** Search the text payload itself, without rendering an off-screen row. */
function transcriptExcerpt(node: TranscriptNode | undefined, foldedQuery: string): string | undefined {
  if (node === undefined || foldedQuery === '') return undefined
  for (const text of transcriptText(node)) {
    const at = text.toLowerCase().indexOf(foldedQuery)
    if (at < 0) continue
    const start = Math.max(0, at - 40)
    const end = Math.min(text.length, at + foldedQuery.length + 64)
    return (start === 0 ? '' : '…') + text.slice(start, end) + (end === text.length ? '' : '…')
  }
  return undefined
}

interface SearchRequest {
  readonly query: string
  readonly direction: 1 | -1
  readonly from: string | undefined
}

interface Match {
  readonly key: string
  readonly excerpt: string
}

interface TranscriptFindProps {
  readonly columnRef: RefObject<HTMLElement | null>
  readonly order: readonly string[]
  readonly nodes: { get(key: string): TranscriptNode | undefined }
  readonly locate: (key: string) => () => void
}

/** One Find command per painted source. Search reads loaded messages in slices and mounts only the match's window. */
export function TranscriptFind({ columnRef, order, nodes, locate }: TranscriptFindProps) {
  const input = useRef<HTMLInputElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [request, setRequest] = useState<SearchRequest | null>(null)
  const [match, setMatch] = useState<Match | null>()
  const enabled = order.length > 0
  // Changes to the stream must not restart an in-flight scan of this query.
  const latest = useRef({ order, nodes })
  latest.current = { order, nodes }
  const close = useCallback((restoreFocus: boolean): void => {
    if (restoreFocus) previousFocus.current?.focus({ preventScroll: true })
    previousFocus.current = null
    setOpen(false)
    setQuery('')
    setRequest(null)
    setMatch(undefined)
  }, [])

  useLayoutEffect(() => {
    const column = columnRef.current
    const page = column?.ownerDocument
    if (!enabled || column === null || page === undefined) return
    const source = column.closest<HTMLElement>('[data-instance]')?.dataset.instance
    const ownsFind = (): boolean =>
      (source === undefined || source === getPaintedSource()) && shouldRunBackgroundPhase(page.visibilityState)
    const onPhase = (): void => {
      if (!ownsFind()) close(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        event.key.toLowerCase() !== 'f' ||
        event.metaKey === event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        !ownsFind()
      )
        return
      const target = event.target as Element | null
      if (target?.closest?.('[role="dialog"], [inert]') || column.closest('[inert], [aria-hidden="true"]')) return
      if (event.ctrlKey && /Mac/.test(page.defaultView?.navigator.platform ?? '')) return
      const owner = target?.closest?.('[data-conversation-scroll]')
      if (owner != null && owner !== column.closest('[data-conversation-scroll]')) return
      event.preventDefault()
      if (input.current === null && page.activeElement instanceof HTMLElement)
        previousFocus.current = page.activeElement
      setOpen(true)
      input.current?.select()
      input.current?.focus({ preventScroll: true })
    }
    const stopPainted = subscribePaintedSource(onPhase)
    const stopVisibility = subscribeBackgroundPhase(page, onPhase)
    page.addEventListener('keydown', onKey, true)
    return () => {
      stopPainted()
      stopVisibility()
      page.removeEventListener('keydown', onKey, true)
    }
  }, [close, columnRef, enabled])

  useLayoutEffect(() => {
    if (open) input.current?.focus({ preventScroll: true })
  }, [open])

  useEffect(() => {
    const folded = request?.query.trim().toLowerCase() ?? ''
    if (!open || request === null || folded === '') return
    const { order: keys, nodes: store } = latest.current
    if (keys.length === 0) return
    const from = request.from === undefined ? -1 : keys.indexOf(request.from)
    const start = from >= 0 ? from + request.direction : request.direction === 1 ? 0 : keys.length - 1
    let scanned = 0
    let timer: ReturnType<typeof setTimeout>
    const advance = (): void => {
      const deadline = performance.now() + 5
      do {
        const index = (start + scanned * request.direction + keys.length) % keys.length
        const key = keys[index]!
        const node = store.get(key)
        const excerpt = transcriptExcerpt(node, folded)
        if (excerpt !== undefined) {
          setMatch({ key, excerpt })
          return
        }
        scanned++
      } while (scanned < keys.length && performance.now() < deadline)
      if (scanned === keys.length) setMatch(null)
      else timer = setTimeout(advance, 0)
    }
    timer = setTimeout(advance, 0)
    return () => clearTimeout(timer)
  }, [open, request])

  useLayoutEffect(() => {
    if (open && match != null) return locate(match.key)
  }, [open, match, locate])

  if (!enabled || !open) return null
  const locale = readDocumentLocale()
  const text = (key: Parameters<typeof frameText>[1]): string => frameText(locale, key)
  const search = (value: string, direction: 1 | -1, from?: string): void => {
    setMatch(undefined)
    setRequest({ query: value, direction, from })
  }
  return (
    <form
      className="chamber-transcript-find"
      role="search"
      aria-label={text('transcriptFind.label')}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close(true)
        } else if (event.key === 'Enter' && event.shiftKey && event.target === input.current) {
          event.preventDefault()
          search(query, -1, match?.key)
        }
      }}
      onSubmit={event => {
        event.preventDefault()
        search(query, 1, match?.key)
      }}
    >
      <input
        ref={input}
        type="search"
        value={query}
        aria-label={text('transcriptFind.label')}
        placeholder={text('transcriptFind.label')}
        onChange={event => {
          setQuery(event.currentTarget.value)
          search(event.currentTarget.value, 1)
        }}
      />
      <button
        type="button"
        disabled={query.trim() === ''}
        aria-label={text('transcriptFind.previous')}
        onClick={() => search(query, -1, match?.key)}
      >
        ↑
      </button>
      <button type="submit" disabled={query.trim() === ''} aria-label={text('transcriptFind.next')}>
        ↓
      </button>
      <button type="button" aria-label={text('transcriptFind.close')} onClick={() => close(true)}>
        ×
      </button>
      <output>{match === null ? text('transcriptFind.none') : match?.excerpt}</output>
    </form>
  )
}
