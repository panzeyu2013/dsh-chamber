import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'chamber-boot-assets-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, 'renderer/scripts')
  const web = join(root, 'desktop/dist/web')
  const generator = join(scripts, 'gen-boot-manifest.mjs')
  for (const dir of [scripts, join(web, '.vite'), join(web, 'assets')]) mkdirSync(dir, { recursive: true })
  copyFileSync(new URL('./gen-boot-manifest.mjs', import.meta.url), generator)
  writeFileSync(join(web, 'assets/chamber-a.js'), 'export {}')
  writeFileSync(
    join(web, 'index.html'),
    [
      '<html><head>',
      '<link rel="modulepreload" crossorigin href="./assets/shared.js">',
      '<link rel="modulepreload" crossorigin href="./assets/chamber-a.js?rev=old">',
      '<link rel="stylesheet" href="./assets/shared.css">',
      '</head><body></body></html>',
    ].join('\n'),
  )
  const graph = {
    entry: { isEntry: true, file: 'assets/chamber-a.js', imports: ['shared', 'ui'], css: ['assets/entry.css'] },
    shared: { file: 'assets/shared.js', css: ['assets/shared.css'] },
    ui: { file: 'assets/ui.js', imports: ['shared', 'nested'], dynamicImports: ['optional'] },
    nested: { file: 'assets/nested.js', imports: ['ui'], css: ['assets/nested.css'] },
    optional: { file: 'assets/optional.js', css: ['assets/optional.css'] },
  }
  const run = () => {
    writeFileSync(join(web, '.vite/manifest.json'), JSON.stringify(graph))
    const result = spawnSync(process.execPath, [generator], { encoding: 'utf8' })
    if (result.error) throw result.error
    return result
  }
  return { graph, run, read: name => readFileSync(join(web, name), 'utf8') }
}

test('preload the static entry graph once and keep optional modules outside the initial document', t => {
  const { run, read } = fixture(t)
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  const html = read('index.html')
  const graph = JSON.parse(read('manifest.json'))
  const links = [...html.matchAll(/<link rel="modulepreload" crossorigin href="([^"]+)"/gu)].map(m => m[1])
  assert.deepEqual(links, ['./assets/shared.js', '/assets/chamber-a.js', '/assets/ui.js', '/assets/nested.js'])
  assert.equal(graph.entries[0].url, links[1])
  assert.equal(graph.batches[0].url, links[1])
  assert.doesNotMatch(html, /optional|\?rev=/u)
  const css = [...html.matchAll(/rel="stylesheet" href="([^"]+)"/gu)].map(m => m[1])
  assert.deepEqual(css, ['./assets/shared.css', './assets/nested.css', './assets/entry.css'])
  assert.ok(html.indexOf('./assets/entry.css') < html.indexOf('/assets/chamber-a.js'))
  assert.equal(html.match(/fetchpriority="low"/gu)?.length, 2)
  assert.ok(html.includes('href="/assets/chamber-a.js" />'))
  assert.equal(run().status, 0)
  assert.equal(read('index.html'), html)
})

test('a missing transitive static dependency fails the renderer build', t => {
  const { graph, run } = fixture(t)
  delete graph.nested
  const result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /missing static import nested of assets\/ui.js/u)
})
