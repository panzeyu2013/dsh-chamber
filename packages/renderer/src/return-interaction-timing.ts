import type { ViewStore } from './host/view-store.ts'
import { subscribePageForeground } from './page-attention.ts'

export function operableConversationControl(target: HTMLElement): HTMLElement | undefined {
  const controls = target.querySelectorAll<HTMLElement>(
    '[data-composer-input][contenteditable="true"], [data-composer-overlay] button:enabled',
  )
  for (const control of controls) {
    if (control.closest('[inert], [aria-disabled="true"]')) continue
    const box = control.getBoundingClientRect()
    if (
      box.width &&
      box.height &&
      control.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    )
      return control
  }
}

/** Resolve wheel chaining to the first actual scrollport that can move in the requested direction. */
function wheelPort(event: WheelEvent, owner: Element) {
  const vertical = Math.abs(event.deltaY) >= Math.abs(event.deltaX)
  const delta = vertical ? event.deltaY : event.deltaX
  if (!delta || event.ctrlKey) return
  for (const item of event.composedPath()) {
    if (!(item instanceof HTMLElement)) continue
    const style = getComputedStyle(item)
    if (/^(auto|scroll|overlay)$/.test(vertical ? style.overflowY : style.overflowX)) {
      const offset = vertical ? item.scrollTop : item.scrollLeft
      const limit = vertical ? item.scrollHeight - item.clientHeight : item.scrollWidth - item.clientWidth
      const rtl = !vertical && style.direction === 'rtl'
      const canMove = delta < 0 ? offset > (rtl ? -limit : 0) : offset < (rtl ? 0 : limit) - 0.5
      if (canMove) return { port: item, vertical, offset, direction: Math.sign(delta) }
      const chaining = vertical ? style.overscrollBehaviorY : style.overscrollBehaviorX
      if (chaining === 'contain' || chaining === 'none') break
    }
    if (item === owner) break
  }
}

/** Measure one attended return, with no draft text or geometry stored in telemetry. */
export function observeReturnInteraction(view: ViewStore): () => void {
  let cancelRound: (() => void) | undefined
  const stop = subscribePageForeground(foreground => {
    cancelRound?.()
    if (!foreground) return
    const start = performance.now()
    const { active, painted } = view.getSnapshot()
    const ownerSelector = `[data-instance="${CSS.escape(painted)}"]`
    const abort = new AbortController()
    const options = { capture: true, passive: true, signal: abort.signal }
    const observed = new Set<string>()
    const frames = new Set<number>()
    let session: string | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let draft: { editor: HTMLElement; at: number; composition: boolean; observer: MutationObserver } | undefined
    let draftFrame = false
    let wheel: (NonNullable<ReturnType<typeof wheelPort>> & { at: number }) | undefined
    const frame = (run: () => void): void => {
      const id = requestAnimationFrame(() => {
        frames.delete(id)
        run()
      })
      frames.add(id)
    }
    const end = (): void => {
      clearTimeout(expiry)
      clearTimeout(retry)
      abort.abort()
      draft?.observer.disconnect()
      frames.forEach(id => cancelAnimationFrame(id))
      unsubscribe()
      cancelRound = undefined
    }
    const current = (): HTMLElement | undefined => {
      const target = document.querySelector<HTMLElement>(ownerSelector + ' [data-conversation-session]')
      const id = target?.dataset.conversationSession
      if (!id) return
      if (session && session !== id) {
        end()
        return
      }
      session = id
      return target ?? undefined
    }
    const record = (kind: string, since: number, detail: Record<string, unknown> = {}): void => {
      if (observed.has(kind) || !current()) return
      observed.add(kind)
      const name = 'dsh:return:' + kind
      try {
        performance.clearMeasures(name)
        performance.measure(name, {
          start: since,
          end: performance.now(),
          detail: { sourceId: painted, sessionId: session, ...detail },
        })
      } catch {
        /* Diagnostics do not own interaction. */
      }
      if (observed.size === 3) end()
    }
    const checkView = (): void => {
      if (abort.signal.aborted || observed.has('view-interactive')) return
      const target = current()
      if (target && operableConversationControl(target)) record('view-interactive', start)
      else if (!abort.signal.aborted) retry = setTimeout(checkView, 250)
    }
    const eventTime = (event: Event): number =>
      event.timeStamp >= start && event.timeStamp <= performance.now() ? event.timeStamp : performance.now()
    const showEdit = (editor: HTMLElement, at: number, composition: boolean, startEvidence: string): void => {
      draft?.observer.disconnect()
      draft = undefined
      draftFrame = true
      frame(() => {
        draftFrame = false
        if (current()?.contains(editor)) record('draft-frame', at, { composition, startEvidence })
      })
    }
    const edited = (): void => {
      if (draft && !draftFrame) showEdit(draft.editor, draft.at, draft.composition, 'beforeinput')
    }
    const editorFor = (event: Event): HTMLElement | undefined => {
      if (!event.isTrusted || observed.has('draft-frame') || draftFrame || !(event.target instanceof Element)) return
      const editor = event.target.closest<HTMLElement>('[data-composer-input][contenteditable="true"]')
      if (editor && editor.closest('[data-conversation-session]') === current()) return editor
    }
    document.addEventListener(
      'beforeinput',
      event => {
        const editor = editorFor(event)
        if (!editor) return
        draft?.observer.disconnect()
        const observer = new MutationObserver(edited)
        draft = {
          editor,
          at: eventTime(event),
          composition: event.isComposing || /composition/i.test(event.inputType),
          observer,
        }
        observer.observe(editor, { subtree: true, childList: true, characterData: true })
      },
      options,
    )
    // Native input includes IME updates and structural edits (line breaks, token
    // insertion) that can leave textContent unchanged. Lexical can also handle
    // beforeinput itself, in which case its DOM mutation supplies the evidence.
    document.addEventListener(
      'input',
      event => {
        const editor = editorFor(event)
        if (!editor) return
        if (editor === draft?.editor) edited()
        else {
          const input = event as InputEvent
          showEdit(editor, eventTime(event), input.isComposing || /composition/i.test(input.inputType), 'input')
        }
      },
      options,
    )
    document.addEventListener(
      'wheel',
      event => {
        if (!event.isTrusted || observed.has('scroll-frame') || !(event.target instanceof Element)) return
        const owner = event.target.closest(ownerSelector)
        if (!owner || !current()) return
        const next = wheelPort(event, owner)
        const at = eventTime(event)
        if (!next) wheel = undefined
        else if (
          wheel?.port !== next.port ||
          wheel.vertical !== next.vertical ||
          wheel.direction !== next.direction ||
          at - wheel.at > 250
        )
          wheel = { ...next, at }
      },
      options,
    )
    document.addEventListener(
      'scroll',
      event => {
        if (!event.isTrusted || !wheel || event.target !== wheel.port) return
        const motion = wheel
        const offset = motion.vertical ? motion.port.scrollTop : motion.port.scrollLeft
        if ((offset - motion.offset) * motion.direction <= 0) return
        wheel = undefined
        frame(() => {
          if (motion.port.isConnected && motion.port.closest(ownerSelector)) record('scroll-frame', motion.at)
        })
      },
      options,
    )
    const unsubscribe = view.subscribe(() => {
      const next = view.getSnapshot()
      if (next.active !== active || next.painted !== painted) end()
    })
    const expiry = setTimeout(end, 60_000)
    cancelRound = end
    // The surface or session may mount after the native foreground event.
    frame(checkView)
  })
  return () => {
    stop()
    cancelRound?.()
  }
}
