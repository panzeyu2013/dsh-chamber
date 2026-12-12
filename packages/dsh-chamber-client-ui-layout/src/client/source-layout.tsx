import { createContext, useContext, useMemo, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRenderSlots, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SourcePresentation } from '@dsh-chamber/dsh-chamber-client-core'

interface MainSlotLedger {
  entriesOfSlot(name: 'main' | 'root'): readonly StoredEntry[]
  subscribe(name: 'main', listener: () => void): () => void
}

const neverPark = (): boolean => false
const noMainSubscription = () => () => {}
const ChatBodyParked = createContext(false)

/** Park only the official Chat body inside this source's ordinary main seat. */
export function presentSourceChat<Props extends object>(ChatView: (props: Props) => ReactNode) {
  return function SourceChatView(props: Props) {
    return useContext(ChatBodyParked) ? null : <ChatView {...props} />
  }
}

/** Choose the source's presentation inside the root registration that owns its slots. */
export function chamberLayoutFrame<Props extends object>(
  ctx: Context,
  AppFrame: (props: Props) => ReactElement,
): (props: Props) => ReactElement {
  const presentation = ctx.get('chamberSourcePresentation', false) as SourcePresentation | undefined
  if (presentation === undefined) return AppFrame
  const slots = ctx.get('slots', false) as MainSlotLedger | undefined
  const subscribeMain = (listener: () => void) => slots?.subscribe('main', listener) ?? noMainSubscription()
  const ordinaryConversation = (): boolean => {
    const entry = slots?.entriesOfSlot('main').find(candidate => candidate.options.key === 'conversation')
    if (entry?.module === undefined || entry.children?.['main.conversation'] === undefined) return false
    // The composite registers both upstream entries under its own loader module.
    return (
      entry.module === '@deepseek-ai/dsh-client-ui-conversation' ||
      entry.module === slots?.entriesOfSlot('root')[0]?.module
    )
  }

  return function SourceFrame(props: Props) {
    const showConversation = useSyncExternalStore(presentation.subscribe, presentation.getSnapshot)
    const { renderSlot } = props as Props & PropsRenderSlots<'main'>
    const parkChatBody = useSyncExternalStore(
      showConversation ? noMainSubscription : subscribeMain,
      showConversation ? neverPark : ordinaryConversation,
    )
    const renderFrameSlot = useMemo(() => {
      const render = (...args: Parameters<typeof renderSlot>) => {
        const [slot, , options] = args
        const content = renderSlot(...args)
        if (slot !== 'main' || options === undefined || !('entryKey' in options) || options.entryKey !== 'conversation')
          return content
        return <ChatBodyParked.Provider value={parkChatBody}>{content}</ChatBodyParked.Provider>
      }
      return render as typeof renderSlot
    }, [parkChatBody, renderSlot])
    return <AppFrame {...props} renderSlot={renderFrameSlot} />
  }
}
