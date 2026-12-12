/**
 * The motion owner calls the gate after it creates row animations, during the
 * layout commit. A section with only ordinary fact or selection updates has no
 * gate work to perform.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { createHoverMotionGate, type HoverMotionGate } from './hover-motion-gate.ts'

export function useHoverMotionGate(ref: RefObject<Element | null>): () => void {
  const gateRef = useRef<HoverMotionGate | null>(null)
  // StrictMode（dev）会 setup→cleanup→setup：dispose 摘掉了 document 监听，所以必须同时把
  // ref 置空，让下一次 setup 换一台新机器——复用这台已 inert 的机器时，scan 加上的
  // `data-hover-gate` 再无人解除（揭示/悬停卡/跑马灯就此永久失效到刷新）。与 ServerSection
  // 的 prewarm-intent 同款纪律（锁句见 test/session-rows/prewarm-intent.test.ts）。
  useEffect(
    () => () => {
      gateRef.current?.dispose()
      gateRef.current = null
    },
    [],
  )
  return useCallback(() => {
    if (ref.current === null) return
    if (gateRef.current === null) gateRef.current = createHoverMotionGate()
    gateRef.current.scan(ref.current)
  }, [ref])
}
