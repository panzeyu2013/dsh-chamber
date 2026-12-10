/**
 * SVG resource scoper artifact markers — the single source for the renderer
 * page-bundle guards (the macOS app assembly gate and the CI/release
 * assert-scoper-artifact step).
 *
 * The three facts the markers are made of:
 *   1. the attribute the installer stamps on every processed <svg>;
 *   2. the document-unique token prefix family;
 *   3. the entry's **anchored install CALL** (a definition without the call proves nothing).
 *
 * 第三个标记为什么是「属性名 + 必须是调用」而不是裸调用文本：
 *   - 裸调用名 `installSvgResourceScope()` 在 esbuild **压缩**后会被改成短标识符（实测安装态为
 *     `Aw()`），于是页面产物守卫对任何真实构建**恒红**；
 *   - 入口使用语义等价的锚定赋值 `globalThis.__chamberSvgScopeInstalled = installSvgResourceScope()`：
 *     点号属性名不被压缩改写，因此**压缩与未压缩产物都能 grep 到**；
 *   - 但单一子串无法同时覆盖两种空格形态（压缩后 `=` 无空格、未压缩有空格），所以第三个事实用
 *     **模式**判定：属性名出现，且右侧确实是一次调用（把右侧换成 `null` 即失配 ⇒ 负控仍成立）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Marker ①/②: plain string literals that survive minification. */
const SCOPER_LITERAL_MARKERS = [
  'data-chamber-svg-scope',
  'chamber-csvg',
]

/** The anchored-assignment property name (marker ③'s anchor). */
const SCOPER_CALL_MARKER_NAME = '__chamberSvgScopeInstalled'

/** Marker ③'s human label (what callers print when it is missing). */
const CALL_MARKER_LABEL = SCOPER_CALL_MARKER_NAME + '=<call>'

/**
 * Marker ③: the anchored property is assigned a **call** (whitespace-agnostic, so
 * both the minified page chunk and the pretty-printed source match).
 */
const CALL_ASSIGNMENT_PATTERN = new RegExp(
  SCOPER_CALL_MARKER_NAME + '\\s*=\\s*[A-Za-z_$][\\w$]*(?:\\.[\\w$]+)*\\s*[(<]',
)

/** Vite emits quoted attributes for scripts and module preloads in index.html. */
function attribute(tag, name) {
  return new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])(.*?)\\1`, 'i').exec(tag)?.[2]
}

function assetName(url) {
  return /^(?:\.\/|\/)?assets\/((?:[\w-]+\/)*[\w.-]+\.js)$/.exec(url ?? '')?.[1]
}

/** Check the executable page entry and the resources Vite preloads with it. */
export function inspectScoperArtifact(assetsDir) {
  const html = readFileSync(join(dirname(assetsDir), 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '')
  const entries = new Set()
  const preloads = new Set()
  for (const [, tag, attributes] of html.matchAll(/<(script|link)\b([^>]*)>/gi)) {
    if (tag.toLowerCase() === 'script' && attribute(attributes, 'type') === 'module') {
      const name = assetName(attribute(attributes, 'src'))
      if (name !== undefined) entries.add(name)
    }
    if (tag.toLowerCase() === 'link' && attribute(attributes, 'rel') === 'modulepreload') {
      const name = assetName(attribute(attributes, 'href'))
      if (name !== undefined) preloads.add(name)
    }
  }
  const sources = new Map([...new Set([...entries, ...preloads])].map(name => [
    name,
    readFileSync(join(assetsDir, name), 'utf8'),
  ]))
  const installer = [...entries].find(name => CALL_ASSIGNMENT_PATTERN.test(sources.get(name)))
  const pageSources = [...sources.values()]
  const missing = SCOPER_LITERAL_MARKERS.filter(marker =>
    !pageSources.some(source => source.includes(marker)),
  )
  if (installer === undefined) missing.push(CALL_MARKER_LABEL)
  return { entries: entries.size, inspected: sources.size, installer, missing }
}
