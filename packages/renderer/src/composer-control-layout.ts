const COMPACT = 'data-model-compact'
const TRIGGER = '[data-chamber-model-trigger]'
const LABELS = '[data-chamber-model-labels]'
const GLYPH = '[data-chamber-model-glyph]'

function needsCompactModel(
  row: HTMLElement,
  model: HTMLElement | null,
  labels: HTMLElement | null,
): boolean | undefined {
  const width = row.getBoundingClientRect().width
  if (width === 0) return undefined
  // A different model plugin can supply its own responsive layout.
  if (model === null || labels === null) return false
  const buttonWidth = model.getBoundingClientRect().width
  if (buttonWidth === 0) return false
  const style = getComputedStyle(row)
  const available = width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  const groups = Array.from(row.children, child => child.getBoundingClientRect().width).filter(group => group > 0)
  const columnGap = parseFloat(style.columnGap) || 0
  const occupied = groups.reduce((sum, group) => sum + group, 0) + Math.max(0, groups.length - 1) * columnGap
  if (!row.hasAttribute(COMPACT)) return occupied > available + 0.5

  // The same name/effort spans have intrinsic width outside the compact
  // button's flex layout. The glyph is the marked icon span (the vendor patch
  // keeps the icon independent of the trailing chevron / busy indicator).
  const glyph = model.querySelector(GLYPH)
  const glyphWidth = glyph?.getBoundingClientRect().width ?? 0
  const cap = parseFloat(getComputedStyle(model).maxWidth) || Infinity
  const expanded = Math.min(cap, buttonWidth - glyphWidth + labels.getBoundingClientRect().width)
  return occupied + expanded - buttonWidth > available + 0.5
}

/** Measure committed boxes and apply a changed compact state in a separate frame. */
export function observeControlRow(row: HTMLElement): () => void {
  let refreshFrame: number | undefined
  let writeFrame: number | undefined
  let observed = new Set<Element>()
  let compact: boolean | undefined

  function measureControlRow(): void {
    if (refreshFrame !== undefined) cancelAnimationFrame(refreshFrame)
    refreshFrame = undefined
    const model = row.querySelector<HTMLElement>(TRIGGER)
    const labels = model?.querySelector<HTMLElement>(LABELS) ?? null
    const targets = new Set<Element>([row, ...row.children])
    if (model !== null) targets.add(model)
    if (labels !== null) targets.add(labels)
    for (const target of observed) if (!targets.has(target)) resize.unobserve(target)
    for (const target of targets) if (!observed.has(target)) resize.observe(target, { box: 'border-box' })
    observed = targets
    compact = needsCompactModel(row, model, labels)
    if (writeFrame !== undefined || compact === undefined || compact === row.hasAttribute(COMPACT)) return
    writeFrame = requestAnimationFrame(() => {
      writeFrame = undefined
      if (compact !== undefined && compact !== row.hasAttribute(COMPACT)) row.toggleAttribute(COMPACT, compact)
    })
  }

  const invalidate = (): void => {
    if (writeFrame !== undefined) cancelAnimationFrame(writeFrame)
    writeFrame = undefined
    refreshFrame ??= requestAnimationFrame(() => {
      refreshFrame = undefined
      // A label or control can change without changing the current row box.
      // Request a fresh post-layout delivery so invalidation stays read-free.
      resize.unobserve(row)
      resize.observe(row, { box: 'border-box' })
    })
  }
  // Initial and resized measurements can use the layout already done for
  // ResizeObserver. Mutations and font delivery only invalidate the read.
  const resize = new ResizeObserver(measureControlRow)
  resize.observe(row, { box: 'border-box' })
  observed.add(row)
  const mutation = new MutationObserver(invalidate)
  mutation.observe(row, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['hidden'],
  })
  const fonts = row.ownerDocument.fonts
  fonts.addEventListener('loadingdone', invalidate)
  return () => {
    if (refreshFrame !== undefined) cancelAnimationFrame(refreshFrame)
    if (writeFrame !== undefined) cancelAnimationFrame(writeFrame)
    mutation.disconnect()
    resize.disconnect()
    fonts.removeEventListener('loadingdone', invalidate)
  }
}
