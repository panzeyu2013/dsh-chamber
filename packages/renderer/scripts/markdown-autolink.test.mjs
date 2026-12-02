import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const requireFromRenderer = createRequire(new URL('../package.json', import.meta.url))
const { build } = await import(pathToFileURL(createRequire(requireFromRenderer.resolve('vite')).resolve('esbuild')).href)
const parser = fileURLToPath(new URL(
  '../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-primitives/src/client/markdown/parse.ts',
  import.meta.url,
))

// Bundle from the same package directory as Vite, so pnpm resolves both
// autolink patches through the production Markdown parser's dependency graph.
const { outputFiles } = await build({
  stdin: {
    resolveDir: dirname(parser),
    contents: [
      'export { parseGfm, parseGfmWithMath } from "./parse.ts"',
      'import { fromMarkdown } from "mdast-util-from-markdown"',
      'import { gfmFromMarkdown } from "mdast-util-gfm"',
      // Exercise mdast's text fallback without the micromark autolink
      // tokenizer, which would otherwise consume these literals first.
      'export const parseFallback = text => fromMarkdown(text, { mdastExtensions: [gfmFromMarkdown()] })',
    ].join('\n'),
  },
  jsx: 'automatic',
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  outfile: 'markdown-test.cjs',
})
const compiled = outputFiles.find(file => file.path.endsWith('.cjs'))
assert.ok(compiled)
const module = { exports: {} }
new Function('module', 'exports', 'require', compiled.text)(module, module.exports, requireFromRenderer)
const { parseGfm, parseGfmWithMath, parseFallback } = module.exports

function paragraph(parser, text) {
  const result = parser(text).children[0]
  assert.equal(result.type, 'paragraph')
  return result.children
}

const cases = [
  ['见 https://example.test/目录。后续', 'https://example.test/目录', '。后续'],
  ['详见（https://example.test/目录）；', 'https://example.test/目录', '）；'],
  ['https://example.test/𠮷?q=a%20b&n=2，后续', 'https://example.test/𠮷?q=a%20b&n=2', '，后续'],
  ['www.example.test/wiki😀后续', 'http://www.example.test/wiki', '😀后续'],
  ['www.example.test/文档　下一段', 'http://www.example.test/文档', '　下一段'],
  ['https://example.test/a?x=1&y=2,', 'https://example.test/a?x=1&y=2', ','],
]

for (const [name, parser] of [['streaming', parseGfm], ['settled', parseGfmWithMath], ['mdast fallback', parseFallback]]) {
  test(name + ' keeps CJK delimiters outside automatic links and preserves the URL', () => {
    for (const [source, href, tail] of cases) {
      const nodes = paragraph(parser, source)
      assert.deepEqual(nodes.filter(node => node.type === 'link').map(node => node.url), [href], source)
      assert.equal(nodes.at(-1).value, tail, source)
    }
  })

  test(name + ' leaves explicit destinations and inline code alone', () => {
    const [link] = paragraph(parser, '[手动链接](https://example.test/文件。)')
    assert.equal(link.url, 'https://example.test/文件。')
    const nodes = paragraph(parser, '`https://example.test/文件。`')
    assert.deepEqual(nodes.map(node => node.type), ['inlineCode'])
  })
}
