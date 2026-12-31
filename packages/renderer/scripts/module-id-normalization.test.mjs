/**
 * P-02 回归：Windows module-id 路径规范化（S1–S5）。
 *
 * 回归形态：自定义 resolveId 在 Windows 返回反斜杠路径，同一物理文件被
 * Rollup 当作两个 module id（两份模块级单例状态）。规范化只发生在 Vite
 * 插件边界；resolveVendorSource 的原生返回、sync-shortcut-protocol 与
 * vendorTypePaths 保持不变。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAbsoluteSpecifier, moduleIdComparisonKey, moduleIdPathPart, normalizeModuleId } from './module-id-path.mjs'
import {
  createChunkFileNames,
  createManualChunks,
  createNpmFallback,
  npmPackageOf,
  wrapVendorResolver,
} from './vite-plugins.mjs'

const normalizeWindowsId = value => normalizeModuleId(value, true)

test('normalizeModuleId：仅 win32 转换路径分隔符，保留 query/hash 与大小写', () => {
  assert.equal(normalizeModuleId('C:\\repo\\pkg\\index.ts', true), 'C:/repo/pkg/index.ts')
  assert.equal(normalizeModuleId('C:\\Repo\\Pkg\\Index.ts', true), 'C:/Repo/Pkg/Index.ts', '不做小写化')
  assert.equal(normalizeModuleId('C:\\repo\\theme.css?direct#hash', true), 'C:/repo/theme.css?direct#hash')
  assert.equal(normalizeModuleId('\\\\?\\C:\\Repo\\A.ts?raw', true), '//?/C:/Repo/A.ts?raw', '设备前缀的 ? 不是 query')
  assert.equal(moduleIdPathPart('\\\\?\\C:\\Repo\\A.ts?raw'), '\\\\?\\C:\\Repo\\A.ts')
  assert.equal(normalizeModuleId('C:\\repo\\a.ts?token=a\\b', true), 'C:/repo/a.ts?token=a\\b', 'query/hash 原样保留')
  assert.equal(normalizeModuleId('/repo/a\\b.ts', false), '/repo/a\\b.ts', 'POSIX 路径（含合法反斜杠文件名）不变')
  assert.equal(normalizeModuleId('C:\\repo\\a.ts', false), 'C:\\repo\\a.ts', '未启用 win32 模式不变')
  assert.equal(normalizeModuleId(undefined, true), undefined)
})

test('isAbsoluteSpecifier：盘符/UNC/设备/POSIX 为绝对，scoped 包与虚拟 id 不是', () => {
  for (const specifier of [
    '/root/projects/dsh-chamber/packages/renderer/src/main.tsx',
    'C:\\repo\\pkg\\index.ts',
    'C:/repo/pkg/index.ts',
    '\\\\server\\share\\pkg\\index.ts',
    '\\\\?\\C:\\repo\\pkg\\index.ts',
    '\\\\?\\UNC\\server\\share\\pkg\\index.ts',
    '\\\\.\\pipe\\dsh',
    '//server/share/pkg/index.ts',
  ]) assert.equal(isAbsoluteSpecifier(specifier), true, specifier)
  for (const specifier of [
    'react',
    '@dsh-chamber/dsh-chamber-client-core',
    '@dsh-chamber/dsh-chamber-client-core/aggregate-store',
    '@deepseek-ai/dsh-client-ui-sidebar',
    'node:fs',
    'virtual:shared',
    '\0commonjsHelpers.js',
    './relative.ts',
    '../parent.ts',
    'C:relative.ts',
    '\\\\server',
    '',
  ]) assert.equal(isAbsoluteSpecifier(specifier), false, specifier)
})

test('moduleIdComparisonKey：win32 归一大小写/分隔符/设备前缀/UNC，保留 query/hash 且 POSIX 区分大小写', () => {
  const key = (value, isWindows = true) => moduleIdComparisonKey(value, isWindows)
  assert.equal(key('C:\\Repo\\Pkg\\A.ts'), 'c:/repo/pkg/a.ts')
  assert.equal(key('c:/repo/pkg/a.ts'), 'c:/repo/pkg/a.ts')
  assert.equal(key('C:/Repo/Pkg/A.ts'), key('c:\\repo\\pkg\\a.ts'))
  assert.equal(key('\\\\?\\C:\\Repo\\Pkg\\A.ts'), 'c:/repo/pkg/a.ts')
  assert.equal(key('//?/C:/Repo/Pkg/A.ts'), 'c:/repo/pkg/a.ts')
  assert.equal(key('\\\\?\\C:\\Repo\\Pkg\\A.ts?Raw=One#Hash'), 'c:/repo/pkg/a.ts?Raw=One#Hash')
  assert.equal(key('\\\\?\\UNC\\Server\\Share\\A.ts'), key('\\\\server\\share\\A.ts'))
  assert.equal(key('\\\\server\\share\\A.ts'), key('//SERVER/share/a.ts'))
  assert.equal(key('C:\\\\repo///pkg\\\\a.ts'), 'c:/repo/pkg/a.ts')
  assert.equal(key('C:\\Repo\\A.ts?Raw=One#Hash'), 'c:/repo/a.ts?Raw=One#Hash')
  assert.notEqual(key('C:\\repo\\a.ts?one'), key('C:\\repo\\a.ts?two'))
  assert.equal(key('C:\\repo\\a.ts#one', true), key('C:\\repo\\a.ts#one', true))
  assert.equal(key('/Repo/A.ts', false), '/Repo/A.ts')
  assert.notEqual(key('/Repo/A.ts', false), key('/repo/a.ts', false))
  assert.equal(key('C:\\Repo\\A.ts', false), 'C:\\Repo\\A.ts', 'POSIX 模式不做 win32 归一')
})

test('createNpmFallback：绝对路径/虚拟/工作区交给 Vite，bare 与 ESM 入口返回规范化路径', () => {
  const requireCalls = []
  const requireFromRenderer = {
    resolve(specifier) {
      requireCalls.push(specifier)
      if (specifier === 'missing-package') throw new Error('not found')
      return 'C:\\repo\\node_modules\\' + specifier.replaceAll('/', '\\') + '\\index.js'
    },
  }
  const simpleIconsCalls = []
  const plugin = createNpmFallback({
    requireFromRenderer,
    zodEsmEntry: 'C:\\repo\\node_modules\\zod\\index.js',
    resolveSimpleIconsEsmEntry(requireArg) {
      simpleIconsCalls.push(requireArg)
      return 'C:\\repo\\node_modules\\simple-icons\\index.mjs'
    },
    normalizeModuleId: normalizeWindowsId,
    isAbsoluteSpecifier,
  })
  assert.equal(plugin.name, 'dsh-chamber-npm-fallback')
  assert.equal(plugin.enforce, 'pre')

  for (const specifier of [
    'C:\\repo\\src\\settled-markdown.tsx',
    'C:/repo/src/frame-coalescer.ts',
    '\\\\server\\share\\pkg\\index.ts',
    '\\\\?\\C:\\repo\\pkg\\index.ts',
    '/root/projects/dsh-chamber/packages/renderer/index.html',
    './relative.ts',
    '../parent.ts',
    'node:fs',
    '@deepseek-ai/dsh-client-ui-sidebar',
    '\0commonjsHelpers.js',
    'virtual:shared',
  ]) {
    assert.equal(plugin.resolveId(specifier), undefined, specifier)
  }
  assert.deepEqual(requireCalls, [], '绝对路径与虚拟/工作区 id 绝不进入 require.resolve')
  assert.deepEqual(simpleIconsCalls, [], 'simple-icons 之外的 id 不触发图标入口解析')

  assert.equal(plugin.resolveId('simple-icons'), 'C:/repo/node_modules/simple-icons/index.mjs')
  assert.equal(simpleIconsCalls.length, 1)
  assert.equal(plugin.resolveId('zod'), 'C:/repo/node_modules/zod/index.js')
  assert.deepEqual(requireCalls, [], '两个 ESM 入口都不经过通用 require 解析')

  assert.equal(plugin.resolveId('react'), 'C:/repo/node_modules/react/index.js')
  assert.equal(
    plugin.resolveId('@dsh-chamber/dsh-chamber-client-core'),
    'C:/repo/node_modules/@dsh-chamber/dsh-chamber-client-core/index.js',
  )
  assert.equal(plugin.resolveId('missing-package'), undefined)
  assert.deepEqual(requireCalls, ['react', '@dsh-chamber/dsh-chamber-client-core', 'missing-package'])
  assert.equal(plugin.resolveId(undefined), undefined)
})

test('wrapVendorResolver：规范化返回路径，undefined 原样保留且不传入 normalizer', () => {
  const normalized = []
  const resolverCalls = []
  const wrapped = wrapVendorResolver((specifier, importer, options) => {
    resolverCalls.push({ specifier, importer, options })
    if (specifier === '@deepseek-ai/missing') return undefined
    return 'C:\\repo\\vendor\\harness-packages\\@deepseek-ai\\dsh-client-ui-chat\\src\\client\\index.ts'
  }, value => {
    normalized.push(value)
    return normalizeModuleId(value, true)
  })
  assert.equal(
    wrapped('@deepseek-ai/dsh-client-ui-chat', 'C:/repo/importer.ts'),
    'C:/repo/vendor/harness-packages/@deepseek-ai/dsh-client-ui-chat/src/client/index.ts',
  )
  assert.equal(normalized.length, 1)
  assert.equal(wrapped('@deepseek-ai/missing'), undefined)
  assert.equal(normalized.length, 1, 'undefined 不得传给 normalizer')
  assert.deepEqual(resolverCalls[0], {
    specifier: '@deepseek-ai/dsh-client-ui-chat',
    importer: 'C:/repo/importer.ts',
    options: undefined,
  })
})

test('manualChunks / chunkFileNames / npmPackageOf 对反斜杠 id 做防御性规范化', () => {
  const normalizeId = normalizeWindowsId
  assert.equal(npmPackageOf('C:\\repo\\node_modules\\katex\\dist\\katex.mjs', normalizeId), 'katex')
  assert.equal(
    npmPackageOf('C:\\repo\\node_modules\\@shikijs\\langs\\dist\\typescript.mjs', normalizeId),
    '@shikijs/langs',
  )
  assert.equal(npmPackageOf('C:\\repo\\packages\\renderer\\src\\main.tsx', normalizeId), undefined)
  assert.equal(npmPackageOf('C:\\repo\\node_modules\\.bin\\vite', normalizeId), undefined)

  const manualChunks = createManualChunks({ normalizeModuleId: normalizeId })
  assert.equal(manualChunks('C:\\repo\\node_modules\\katex\\dist\\katex.mjs'), 'vendor')
  assert.equal(manualChunks('C:\\repo\\node_modules\\@shikijs\\langs\\dist\\typescript.mjs'), 'vendor')
  assert.equal(manualChunks('C:\\repo\\node_modules\\@shikijs\\langs\\dist\\python.mjs'), undefined)
  assert.equal(manualChunks('C:\\repo\\node_modules\\lodash\\index.js'), undefined)
  assert.equal(manualChunks('C:\\repo\\packages\\renderer\\src\\main.tsx'), undefined)
  assert.equal(manualChunks('\0commonjsHelpers.js'), 'commonjs-runtime')

  const chunkFileNames = createChunkFileNames({ normalizeModuleId: normalizeId })
  assert.equal(
    chunkFileNames({ moduleIds: ['C:\\repo\\node_modules\\@shikijs\\langs\\dist\\typescript.mjs'] }),
    'assets/langs/[name]-[hash].js',
  )
  assert.equal(
    chunkFileNames({ moduleIds: ['C:\\repo\\node_modules\\katex\\dist\\katex.mjs'] }),
    'assets/[name]-[hash].js',
  )

  if (process.platform !== 'win32') {
    assert.equal(createManualChunks()('C:/repo/node_modules/katex/dist/katex.mjs'), 'vendor')
    assert.equal(
      createChunkFileNames()({ moduleIds: ['C:/repo/node_modules/@shikijs/langs/dist/typescript.mjs'] }),
      'assets/langs/[name]-[hash].js',
    )
  }
})

test('vite 配置在主 build 与 worker 都挂载 npmFallback 与 module-id guard', async () => {
  const config = (await import('../vite.config.mjs')).default
  for (const [label, plugins] of [
    ['main', config.plugins],
    ['worker', config.worker.plugins()],
  ]) {
    const byName = new Map(plugins.filter(Boolean).map(plugin => [plugin.name, plugin]))
    assert.ok(byName.has('dsh-chamber-npm-fallback'), `${label} 缺 npmFallback`)
    assert.ok(byName.has('dsh-chamber-module-id-guard'), `${label} 缺 module-id guard`)
    const fallback = byName.get('dsh-chamber-npm-fallback')
    assert.match(fallback.resolveId('zod'), /zod[\\/]index\.js$/u)
    assert.match(fallback.resolveId('simple-icons'), /simple-icons[\\/]index\.mjs$/u)
    assert.equal(fallback.resolveId('/abs/x.ts'), undefined, 'absolute ids stay with the vendor resolver')
    assert.match(fallback.resolveId('react'), /react[\\/]index\.js$/u)
  }
  assert.equal(typeof config.build.rollupOptions.output.manualChunks, 'function')
  assert.equal(typeof config.build.rollupOptions.output.chunkFileNames, 'function')
})
