/** Preserve Vite's default CSS Modules names with one hash per stylesheet. */
export function createCssModuleNames() {
  const stylesheets = new Map()

  return (name, filename, css) => {
    let stylesheet = stylesheets.get(filename)
    if (stylesheet?.css !== css) {
      // postcss-modules names use the string-hash result and count CR and LF
      // separately. Keep those details so existing assets retain their names.
      let hash = 5381
      const lineBreaks = []
      for (let i = css.length - 1; i >= 0; i -= 1) {
        const code = css.charCodeAt(i)
        hash = (hash * 33) ^ code
        if (code === 10 || code === 13) lineBreaks.push(i)
      }
      lineBreaks.reverse()
      stylesheet = { css, hash: (hash >>> 0).toString(36).slice(0, 5), lineBreaks }
      stylesheets.set(filename, stylesheet)
    }

    const firstMatch = css.indexOf('.' + name)
    const { hash, lineBreaks } = stylesheet
    let lo = 0
    let hi = lineBreaks.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (lineBreaks[mid] < firstMatch) lo = mid + 1
      else hi = mid
    }
    return `_${name}_${hash}_${lo + 1}`
  }
}
