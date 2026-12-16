import type { TexturePointer } from './global.d.ts'

// The Metal layer covers the upstream CSS overlay. Sample only the visible
// pointer primitives, keeping easing, reduced motion and late joins in CSS.
// The overlay is a sibling of the screen and may cover just a child window.
export function sampleTexturePointer(element: HTMLElement, frame: { x: number; y: number }) {
  const motion = element.parentElement?.querySelector?.<HTMLElement>(':scope > [aria-hidden="true"] > [style*="--at:"]')
  const tip = motion?.querySelector('span:last-child')
  if (!motion || !tip) return { value: null, moving: false }
  const rect = tip.getBoundingClientRect()
  if (!rect.width || rect.width > 64) return { value: null, moving: false }
  const value: TexturePointer = { x: rect.x - frame.x, y: rect.y - frame.y, size: rect.width, rings: [] }
  for (const ring of motion.querySelectorAll('span:not(:last-child)')) {
    const opacity = Number(getComputedStyle(ring).opacity)
    if (!opacity) continue
    const box = ring.getBoundingClientRect()
    value.rings.push({ x: box.x - frame.x, y: box.y - frame.y, size: box.width, opacity })
    if (value.rings.length === 2) break
  }
  const line = motion.querySelector('svg line') as SVGLineElement | null
  if (line?.ownerSVGElement && Number(getComputedStyle(line.ownerSVGElement).opacity)) {
    const matrix = line.getScreenCTM()
    if (matrix) {
      const start = new DOMPoint(line.x1.baseVal.value, line.y1.baseVal.value).matrixTransform(matrix)
      const end = new DOMPoint(line.x2.baseVal.value, line.y2.baseVal.value).matrixTransform(matrix)
      value.trace = { x: start.x - frame.x, y: start.y - frame.y, toX: end.x - frame.x, toY: end.y - frame.y }
    }
  }
  const moving = motion.getAnimations({ subtree: true }).some(a => a.playState === 'running' || a.pending)
  return { value, moving }
}
