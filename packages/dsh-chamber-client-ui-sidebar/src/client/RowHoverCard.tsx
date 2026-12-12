/**
 * Row hover card (chamber-owned): the official ui-primitives HoverCard's chrome,
 * placement and copy affordance, driven by `createHoverIntent` instead of the
 * vendored atom's timer/state pair. The vendored atom arms its grace close
 * against the last COMMITTED `open`, so a pointerleave handled while React's
 * commit is pending strands a card with no pointer left to dismiss it; vendor
 * sources are read-only, so the corrected machine lives in this package.
 * Deliberate differences: the close path bumps the copy epoch (an in-flight
 * clipboard write cannot paint `copiedLabel` on the next card). The anchor
 * must still intersect the sidebar scrollport and the viewport.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  createHoverIntent,
  HOVER_OPEN_DELAY_MS,
  type HoverIntent,
} from '@dsh-chamber/dsh-chamber-client-core/hover-intent'
import { HOVER_GATE_SELECTOR } from './hover-motion-gate.ts'
import { useNativeHoverLeave } from './use-native-hover-leave.ts'
import cc from './sidebar-chamber.module.css'

/** Feedback dwell: how long the copy success label stays in the card. */
const COPY_FEEDBACK_MS = 1000
/** Viewport edge margin for the card's own placement. */
const EDGE_MARGIN = 8
/** Card offset from the anchor's right edge (official HoverCard value). */
const ANCHOR_GAP = 8

/**
 * Upstream overlayTopMargin (ui-primitives/overlay-top-margin.ts; module-private,
 * so mirrored here): keep an overlay clear of the frame's top strip unless the
 * window is fullscreen. `--dsh-frame-top-clearance` is the strip's height; a
 * missing custom property falls back to the plain viewport margin.
 */
function overlayTopMargin(min: number): number {
  const root = document.documentElement
  const clearance = Number.parseFloat(getComputedStyle(root).getPropertyValue('--dsh-frame-top-clearance'))
  if (Number.isNaN(clearance)) return min
  return Math.max(min, (root.hasAttribute('data-fullscreen') ? 0 : clearance) + 20)
}

/** Props: the vendored atom's used subset, so the call sites stay unchanged. */
export interface RowHoverCardProps {
  anchor: ReactNode
  /** Card body; the pointer may rest on it, so it is readable and selectable. A
   *  function receives the card's OPEN-TIME clock: a relative timestamp is sampled
   *  when the card actually opens instead of during every parent render (and the
   *  caller needs no `now` prop, which would defeat a memoized row). */
  content: RowHoverCardContent
  /** Suppress opening and close an open card (menu open, drag, inline rename). */
  disabled?: boolean
  /** Dwell before open (default {@link HOVER_OPEN_DELAY_MS}); read once at machine creation. */
  openDelayMs?: number
  /** Primary value copied by activation; omitted makes the card read-only. */
  copyText?: string | undefined
  /** Localized accessible activation-label prefix; required with `copyText`. */
  copyLabel?: string
  copiedLabel?: string
}

/** Card body: a node, or a function called with Date.now() while the card renders open. */
export type RowHoverCardContent = ReactNode | ((now: number) => ReactNode)

/** Render an anchor with a hover-triggered preview card. */
export function RowHoverCard({
  anchor,
  content,
  disabled = false,
  openDelayMs = HOVER_OPEN_DELAY_MS,
  copyText,
  copyLabel,
  copiedLabel,
}: RowHoverCardProps) {
  const rootRef = useRef<HTMLSpanElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyHeightRef = useRef<number | null>(null)
  const copyEpochRef = useRef(0)
  const copyingRef = useRef(false)
  const mountedRef = useRef(true)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [copied, setCopied] = useState(false)

  const clearCopied = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
    copyHeightRef.current = null
    setCopied(false)
  }, [])

  const intentRef = useRef<HoverIntent | null>(null)
  if (intentRef.current === null) {
    intentRef.current = createHoverIntent({
      disabled,
      openDelayMs,
      canOpen: () => {
        const anchor = rootRef.current
        return anchor !== null && anchor.matches(':hover') && anchor.querySelector(HOVER_GATE_SELECTOR) === null
      },
    })
  }
  const intent = intentRef.current
  // 可见性从机器读取，绝不镜像进组件 state：React 在 commit 后会重新核对快照，
  // 渲染中途做出的决定（leave/press/所有者门）不会被过期的 open commit 覆盖。
  const open = useSyncExternalStore(intent.subscribe, intent.isOpen)
  const { watch: watchAnchor, leave: leaveAnchor } = useNativeHoverLeave(intent.leave)
  const enterAnchor = useCallback(
    (anchor: HTMLSpanElement, pointerType: string): void => {
      // The FLIP gate is on the row inside the wrapper. The wrapper itself
      // can be the hit target before the moved row settles.
      if (pointerType === 'touch' || anchor.querySelector(HOVER_GATE_SELECTOR) !== null) return
      watchAnchor(anchor)
      intent.enter()
    },
    [intent, watchAnchor],
  )

  useLayoutEffect(() => {
    intent.setDisabled(disabled)
  }, [intent, disabled])

  // The copy feedback belongs to one showing of the card. `open === false` is
  // 复制反馈属于一次展示。`open === false` 是唯一关闭漏斗（宽限关闭/按下即收/禁用），
  // 在此自增 epoch 才能取消关闭时仍在飞行中的剪贴板写入——否则它会在关闭→重开后
  // 落定，为新卡刷出 copiedLabel 并带上没人要求的计时器。两句顺序无意义。
  useEffect(() => {
    if (open) return
    copyEpochRef.current += 1
    clearCopied()
  }, [open, clearCopied])

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      copyEpochRef.current += 1
      intent.dispose()
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [intent])

  // Track only the open card. The sidebar clips rows even while their layout
  // boxes still fall inside the window.
  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    const wrapper = rootRef.current
    const card = cardRef.current
    if (wrapper === null || card === null) return
    const scrollport = wrapper.closest('[data-chamber-sidebar-scroll]')
    const place = (): void => {
      if (
        !wrapper.isConnected ||
        wrapper.closest('[inert], [hidden]') !== null ||
        wrapper.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false
      ) {
        intent.press()
        return
      }
      const r = wrapper.getBoundingClientRect()
      const clip = scrollport?.getBoundingClientRect()
      const visibleTop = Math.max(0, r.top, clip?.top ?? 0)
      const visibleBottom = Math.min(window.innerHeight, r.bottom, clip?.bottom ?? window.innerHeight)
      const visibleLeft = Math.max(0, r.left, clip?.left ?? 0)
      const visibleRight = Math.min(window.innerWidth, r.right, clip?.right ?? window.innerWidth)
      if (!(visibleBottom > visibleTop && visibleRight > visibleLeft)) {
        intent.press()
        return
      }
      const left = Math.max(
        EDGE_MARGIN,
        Math.min(visibleRight + ANCHOR_GAP, window.innerWidth - card.offsetWidth - EDGE_MARGIN),
      )
      const top = Math.max(
        overlayTopMargin(EDGE_MARGIN),
        Math.min(visibleTop, window.innerHeight - card.offsetHeight - EDGE_MARGIN),
      )
      setPos(prev => (prev !== null && prev.left === left && prev.top === top ? prev : { left, top }))
    }
    place()
    if (!intent.isOpen()) return

    // The card is a React child but a separate DOM portal. Native entry on
    // both sides keeps the grace working on direct anchor/card crossings.
    const wrapperEnter = (event: PointerEvent): void => {
      enterAnchor(wrapper, event.pointerType)
    }
    const cardEnter = (event: PointerEvent): void => {
      if (event.pointerType !== 'touch') intent.enter()
    }
    const cardLeave = (event: PointerEvent): void => {
      if (event.pointerType !== 'touch') intent.leave()
    }
    wrapper.addEventListener('pointerenter', wrapperEnter)
    card.addEventListener('pointerenter', cardEnter)
    card.addEventListener('pointerleave', cardLeave)
    const observer = new ResizeObserver(place)
    observer.observe(wrapper)
    observer.observe(card)
    if (wrapper.parentElement !== null) observer.observe(wrapper.parentElement)
    if (scrollport !== null) observer.observe(scrollport)
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      wrapper.removeEventListener('pointerenter', wrapperEnter)
      card.removeEventListener('pointerenter', cardEnter)
      card.removeEventListener('pointerleave', cardLeave)
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [open, intent, enterAnchor])

  const copy = async (text: string): Promise<void> => {
    if (copied || copyingRef.current) return
    copyingRef.current = true
    const copyEpoch = copyEpochRef.current
    const accepted = await writeClipboard(text)
    copyingRef.current = false
    const card = cardRef.current
    if (!accepted || !mountedRef.current || !intent.isOpen() || copyEpoch !== copyEpochRef.current || card === null)
      return
    const height = card.offsetHeight
    copyHeightRef.current = height > 0 ? height : null
    setCopied(true)
    copyTimerRef.current = setTimeout(clearCopied, COPY_FEEDBACK_MS)
  }

  const copyable = copyText !== undefined
  const card = open ? (
    <div
      ref={cardRef}
      // 外部探针标记（精确名；按它定位传送出去的卡片）。
      data-chamber-hovercard=""
      className={`${cc.hoverCard}${copyable ? ` ${cc.hoverCardCopyable}` : ''}${copied ? ` ${cc.hoverCardFeedback}` : ''}`}
      style={{
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        visibility: pos === null ? 'hidden' : undefined,
        minHeight: copied && copyHeightRef.current !== null ? copyHeightRef.current : undefined,
      }}
      role={copyable ? 'button' : undefined}
      tabIndex={copyable ? 0 : undefined}
      aria-label={copyable ? `${copyLabel ?? ''}: ${copyText}` : undefined}
      onClick={
        copyable
          ? e => {
              const selection = window.getSelection()
              if (selection !== null && !selection.isCollapsed) {
                for (let i = 0; i < selection.rangeCount; i += 1) {
                  if (selection.getRangeAt(i).intersectsNode(e.currentTarget)) return
                }
              }
              void copy(copyText)
            }
          : undefined
      }
      onKeyDown={
        copyable
          ? e => {
              if (e.key !== 'Enter' && e.key !== ' ') return
              e.preventDefault()
              void copy(copyText)
            }
          : undefined
      }
    >
      {/* content() runs only while the card is open: the open-time clock is
            sampled here, never during a parent render the card may not show. */}
      {copied ? (
        <span className={cc.hoverCardCopied} aria-hidden="true">
          {copiedLabel}
        </span>
      ) : typeof content === 'function' ? (
        content(Date.now())
      ) : (
        content
      )}
    </div>
  ) : null

  return (
    <span
      ref={rootRef}
      // 外部探针标记（精确名），见卡片上的孪生标记。
      data-chamber-hovercard-anchor=""
      className={cc.hoverAnchor}
      onPointerEnter={event => {
        if (event.currentTarget.contains(event.target as Node)) enterAnchor(event.currentTarget, event.pointerType)
      }}
      onPointerLeave={event => {
        if (event.pointerType !== 'touch' && event.currentTarget.contains(event.target as Node)) leaveAnchor()
      }}
      // 锚点内的按下（行点击、菜单触发器）立即收卡；卡上的按下也会到达此处理器
      // （卡是 wrapper 的 React 子节点），但那是在选文本，卡片必须保持挂载。
      onPointerDownCapture={e => {
        if (cardRef.current?.contains(e.target as Node)) return
        intent.press()
      }}
      // 与 pointerdown 同形的第二条收卡路径（vendor `dismissFromAnchor` 同时挂
      // `onPointerDownCapture` 与 `onClickCapture`）：不经过 pointerdown 的
      // click（键盘激活、程序化 click）过去只靠 leave/宽限收卡。
      onClickCapture={e => {
        if (cardRef.current?.contains(e.target as Node)) return
        intent.press()
      }}
    >
      {anchor}
      {open && copyable && (
        <span className={cc.hoverCardStatus} role="status">
          {copied ? copiedLabel : ''}
        </span>
      )}
      {card !== null && createPortal(card, document.body)}
    </span>
  )
}
