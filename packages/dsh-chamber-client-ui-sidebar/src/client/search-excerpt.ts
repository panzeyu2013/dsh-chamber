import type { SearchRow } from '@dsh-chamber/dsh-chamber-client-core/instance-api'

type Range = { start: number; end: number }

/** Prefer a phrase over an isolated occurrence when the two-line excerpt needs trimming. */
function leadingMatch(text: string, ranges: readonly Range[]): number {
  let best = 0
  let length = 0
  let start = 0
  let weight = 0
  let last = -Infinity
  for (const range of ranges) {
    const gap = range.start - last
    if (gap > 3 || /[\p{L}\p{N}\p{M}_]/u.test(text.slice(last, range.start))) {
      start = range.start
      weight = 0
    }
    weight += range.end - range.start
    if (weight > length) {
      length = weight
      best = start
    }
    last = range.end
  }
  return best
}

/** Render plain text and tool JSON in one pass. Host offsets refer to the original
 * UTF-16 units. A match crossing an escape or whitespace run covers that whole unit. */
export function searchExcerpt(item: SearchRow, terms?: RegExp) {
  const { snippet, field, highlights = [] } = item
  const units = field === 'tool-call' ? /(?:\s|\\[nrt])+|\\(?:u[\da-fA-F]{4}|["\\/])/gu : /\s+/gu
  const mapped: Range[] = []
  let next = 0
  let offset = 0
  let text = ''
  let start: number | undefined
  function copyUntil(boundary: number, replacement?: string) {
    const chunk = replacement ?? snippet.slice(offset, boundary)
    while (next < highlights.length) {
      const range = highlights[next]!
      if (range.start >= boundary) break
      start ??= text.length + (replacement === undefined ? range.start - offset : 0)
      if (range.end > boundary) break
      const end = text.length + (replacement === undefined ? range.end - offset : chunk.length)
      const previous = mapped.at(-1)
      if (previous && previous.end > start) previous.end = end
      else mapped.push({ start, end })
      start = undefined
      next++
    }
    text += chunk
    offset = boundary
  }
  for (const unit of snippet.matchAll(units)) {
    copyUntil(unit.index)
    const raw = unit[0]
    const shown = raw.startsWith('\\u')
      ? String.fromCharCode(parseInt(raw.slice(2), 16))
      : /^\\["\\/]/u.test(raw)
        ? raw.charAt(1)
        : ' '
    copyUntil(unit.index + raw.length, shown)
  }
  copyUntil(snippet.length)
  const matches = mapped.length ? mapped : termMatches(text, terms)
  let cursor = Math.max(0, leadingMatch(text, matches) - 16)
  if (cursor && /[\uDC00-\uDFFF]/u.test(text.charAt(cursor))) cursor--
  return { text, matches, cursor }
}

export function termMatches(text: string, terms?: RegExp): Range[] {
  return terms ? Array.from(text.matchAll(terms), hit => ({ start: hit.index, end: hit.index + hit[0].length })) : []
}
