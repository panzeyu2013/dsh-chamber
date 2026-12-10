import { Component, createContext, startTransition, useContext, useLayoutEffect, useState, type ContextType, type ReactNode, type RefObject } from 'react'
import type { parseGfmWithMath } from '@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/parse.ts'
import { shouldRunBackgroundPhase } from './background-phase.ts'
import { afterNextPaint } from './frame-coalescer.ts'
import type { ViewSnapshot, ViewStore } from './host/view-store.ts'
import { subscribeShellVisibility } from './shell-visibility.ts'
import { SettledMarkdownQueue, type MarkdownDelivery } from './settled-markdown-queue.ts'

type Tree = ReturnType<typeof parseGfmWithMath>
export { MARKDOWN_PLAIN_TEXT } from './settled-markdown-queue.ts'

const CACHE_ENTRIES = 128
const CACHE_CHARS = 1_000_000
const WORKER_MIN_CHARS = 8_192
const trees = new Map<string, Tree>()
let cachedChars = 0

function readTree(text: string): Tree | undefined {
  const tree = trees.get(text)
  if (tree !== undefined) {
    trees.delete(text)
    trees.set(text, tree)
  }
  return tree
}

function rememberTree(text: string, tree: Tree): Tree {
  if (text.length > CACHE_CHARS || trees.has(text)) return tree
  trees.set(text, tree)
  cachedChars += text.length
  while (trees.size > CACHE_ENTRIES || cachedChars > CACHE_CHARS) {
    const oldest = trees.keys().next().value
    if (oldest === undefined) break
    trees.delete(oldest)
    cachedChars -= oldest.length
  }
  return tree
}

/** Share only the pure parse result, including with the synchronous fallback. */
export function readOrParseSettled(text: string, parse: (text: string) => Tree): Tree {
  return readTree(text) ?? rememberTree(text, parse(text))
}

const queue = new SettledMarkdownQueue<Tree>({
  startWorker: () => new Worker(new URL('./settled-markdown.worker.ts', import.meta.url), { type: 'module' }),
  read: readTree,
  remember: rememberTree,
  now: () => performance.now(),
  visible: () => shouldRunBackgroundPhase(document.visibilityState),
  afterPaint: run => afterNextPaint(run, { requireFrame: true }),
})

export type MarkdownOpening =
  | { direction: 'tail' }
  | { direction: 'row'; anchorKey: string }
  | { direction: 'before' | 'after'; anchor: HTMLElement }
  | { direction: 'turn'; turn: number }

const openingTargets = new WeakMap<HTMLElement, MarkdownOpening>()

/** The reading owner supplies semantic dependencies before a viewport can be observed. */
export function setMarkdownOpening(column: HTMLElement, opening: MarkdownOpening | null): void {
  if (opening === null) {
    if (!openingTargets.delete(column)) return
  } else openingTargets.set(column, opening)
  queue.changed()
}

export function setMarkdownTurn(column: HTMLElement, turn: number | null): void {
  if (turn === null && openingTargets.get(column)?.direction !== 'turn') return
  setMarkdownOpening(column, turn === null ? null : { direction: 'turn', turn })
}

const bindingsBySource = new Map<string, Set<() => void>>()
let selection: ViewSnapshot | undefined

/** The App owns selection across the independent vendor React roots. */
export function bindMarkdownViewStore(store: ViewStore): () => void {
  const update = (): void => {
    const previous = selection
    selection = store.getSnapshot()
    const changed = new Set([previous?.active, previous?.painted, selection.active, selection.painted])
    for (const source of changed) {
      if (source === undefined) continue
      for (const refresh of bindingsBySource.get(source) ?? []) refresh()
    }
    queue.changed()
  }
  const visibility = (): void => { queue.visibilityChanged() }
  const stopSelection = store.subscribe(update)
  const stopVisibility = subscribeShellVisibility(visibility)
  document.addEventListener('visibilitychange', visibility)
  update()
  return () => {
    stopSelection()
    stopVisibility()
    document.removeEventListener('visibilitychange', visibility)
    selection = undefined
  }
}

interface ViewportObserver {
  observer: IntersectionObserver
  blocks: Map<Element, (visible: boolean) => void>
}

const viewports = new WeakMap<HTMLElement, ViewportObserver>()

function watchViewport(column: HTMLElement, block: HTMLElement, update: (visible: boolean) => void): () => void {
  if (typeof IntersectionObserver !== 'function') return () => {}
  let viewport = viewports.get(column)
  if (viewport === undefined) {
    const blocks = new Map<Element, (visible: boolean) => void>()
    const root = column.closest('[data-conversation-scroll]') ?? column.parentElement
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) blocks.get(entry.target)?.(entry.isIntersecting)
      queue.changed()
    }, { root })
    viewport = { observer, blocks }
    viewports.set(column, viewport)
  }
  const { observer, blocks } = viewport
  blocks.set(block, update)
  observer.observe(block)
  return () => {
    blocks.delete(block)
    observer.unobserve(block)
    if (blocks.size === 0) {
      observer.disconnect()
      viewports.delete(column)
    }
  }
}

export const MarkdownSessionContext = createContext<string | undefined>(undefined)

/** Prepare one mounted assistant block. A hidden resident shell releases its queue share. */
export function usePreparedMarkdown(
  text: string, eligible: boolean, ref: RefObject<HTMLDivElement | null>,
): MarkdownDelivery<Tree> | null {
  const sessionId = useContext(MarkdownSessionContext)
  const [delivery, setDelivery] = useState<{ text: string; sessionId: string | undefined; value: MarkdownDelivery<Tree> }>()
  const offload = eligible && text.length >= WORKER_MIN_CHARS && typeof Worker === 'function'
  const cached = offload ? readTree(text) : undefined
  const delivered = delivery?.text === text && delivery.sessionId === sessionId
  useLayoutEffect(() => {
    const element = ref.current
    if (!offload || cached !== undefined || delivered || element === null) return
    const view = element.closest<HTMLElement>('.instance-view[data-instance]')
    const source = view?.dataset.instance
    const session = element.closest<HTMLElement>('[data-conversation-session]')
    const boundSession = session?.dataset.conversationSession
    const column = element.closest<HTMLElement>('[data-chat-flow]')
    let inView = false
    let unsubscribe: (() => void) | undefined
    const presenting = (): boolean => source === undefined || (selection === undefined
      ? !view?.matches('.instance-hidden, .instance-pending') : selection.painted === source)
    const requested = (): boolean => source !== undefined && selection?.active === source
      && (selection.sessionReveal === undefined || (!selection.sessionReveal.signal.aborted
        && selection.sessionReveal.sessionId === boundSession))
    const ownsBlock = (): boolean => element.isConnected && ref.current === element
      && (session === null || (session.contains(element) && session.dataset.conversationSession === boundSession))
      && (view === null || (view.contains(element) && view.dataset.instance === source))
    const priority = (): number => {
      if (!ownsBlock()) return -1
      const painted = presenting()
      const selected = requested()
      if (!painted && !selected) return -1
      const opening = column === null ? undefined : openingTargets.get(column)
      if (opening !== undefined && (selected || source === undefined)) {
        if (opening.direction === 'tail') return 2
        if (opening.direction === 'row') {
          if (element.closest(`[data-chat-anchor-key="${CSS.escape(opening.anchorKey)}"]`) !== null) return 4
        } else if (opening.direction === 'turn') {
          if (element.closest(`[data-chat-turn="${opening.turn}"]`) !== null) return 4
        } else if (opening.anchor.isConnected) {
          const relation = opening.direction === 'after' ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING
          if ((opening.anchor.compareDocumentPosition(element) & relation) !== 0) return 3
        }
      }
      return inView ? (selected && !painted ? 2 : 1) : 0
    }
    const refresh = (): void => {
      if (!ownsBlock() || (!presenting() && !requested())) {
        unsubscribe?.()
        unsubscribe = undefined
        return
      }
      unsubscribe ??= queue.subscribe(text, {
        priority,
        deliver: value => {
          if (ownsBlock() && (presenting() || requested())) startTransition(() => setDelivery({ text, sessionId, value }))
        },
      })
    }
    const bindings = source === undefined ? undefined : bindingsBySource.get(source) ?? new Set<() => void>()
    if (source !== undefined && bindings !== undefined) {
      bindings.add(refresh)
      bindingsBySource.set(source, bindings)
    }
    const stopViewport = column === null ? undefined : watchViewport(column, element, visible => { inView = visible })
    refresh()
    return () => {
      bindings?.delete(refresh)
      if (source !== undefined && bindings?.size === 0) bindingsBySource.delete(source)
      stopViewport?.()
      unsubscribe?.()
    }
  }, [cached, delivered, offload, ref, sessionId, text])
  if (!offload) return undefined
  if (cached !== undefined) return cached
  return delivered ? delivery.value : null
}

/** A geometry change brackets the same reading owner that compensates history prepends. */
export const MarkdownCommitContext = createContext<((element: HTMLElement) => () => void) | null>(null)

interface MarkdownCommitProps {
  readingPending: boolean
  elementRef: RefObject<HTMLDivElement | null>
  children: ReactNode
}

export class MarkdownCommit extends Component<MarkdownCommitProps> {
  static override contextType = MarkdownCommitContext
  declare context: ContextType<typeof MarkdownCommitContext>

  override getSnapshotBeforeUpdate(previous: MarkdownCommitProps): (() => void) | null {
    const element = this.props.elementRef.current
    return element !== null && previous.readingPending && !this.props.readingPending
      ? this.context?.(element) ?? null
      : null
  }

  override componentDidUpdate(_previous: MarkdownCommitProps, _state: unknown, settle: (() => void) | null): void {
    settle?.()
  }

  override render(): ReactNode { return this.props.children }
}
