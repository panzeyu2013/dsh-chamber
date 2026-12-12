import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// 文档级 color-scheme 兜底值：这份文档的调色板权威是
// dsh 的 token 样式表——design-platform.css 的 `body` 块给出浅色默认，
// `body[data-ds-dark-theme]` 才切深色；活动实例的 ui-layout theme presenter
// 落地后由 `html` 内联值覆盖。因此兜底必须与「无属性即浅色」一致，否则任一
// 投影缺席的窗口就是"浅色界面 + 深色原生控件"（checkbox 深浅错位）。
// 源码级钉子（同 packages/gateway/test/boundary/boundary-login-page.test.ts 的样式断言先例）：文档级 dark 声明
// 不会让任何行为测试变红，只会让用户重新看到错位。

const css = readFileSync(new URL('../../src/styles.css', import.meta.url), 'utf8')

test('the first frame shares static theme modules with ui-theme before applying shell CSS', () => {
  const main = readFileSync(new URL('../../src/main.tsx', import.meta.url), 'utf8')
  const modules = [...main.matchAll(/^import\s+['"](@deepseek-ai\/dsh-client-ui-theme\/styles\/[^'"]+|\.\/styles\.css)['"]/gmu)]
  assert.deepEqual(modules.map(match => match[1]), [
    '@deepseek-ai/dsh-client-ui-theme/styles/base.css',
    '@deepseek-ai/dsh-client-ui-theme/styles/design-platform.css',
    '@deepseek-ai/dsh-client-ui-theme/styles/scrollbar.css',
    '@deepseek-ai/dsh-client-ui-theme/styles/gradient-shadow-text.css',
    '@deepseek-ai/dsh-client-ui-theme/styles/shiki.css',
    './styles.css',
  ])
  assert.doesNotMatch(css, /@import\s+[^;]*dsh-client-ui-theme/u, 'CSS @import inlines another copy')
  assert.match(css, /^body\s*\{[^}]*background:\s*var\(--dsw-alias-bg-base,\s*var\(--bg\)\)/mu,
    'later shell CSS must preserve the theme body background and fall back only before tokens exist')
})

test('the document-level color-scheme fallback stays light, matching the token palette default', () => {
  assert.match(css, /:root\s*\{[^}]*color-scheme:\s*light/, ':root must declare the light fallback')
  // Scoped dark rules (e.g. a future boot-skeleton rule) stay legal — only the
  // DOCUMENT-level declaration is forbidden.
  assert.doesNotMatch(css, /(?::root|html|body)\s*\{[^}]*color-scheme:\s*dark/,
    'no document-level rule may declare a dark scheme')
})
