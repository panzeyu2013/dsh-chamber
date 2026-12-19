/**
 * P-02 回归：构建期 module-id guard（主 build + worker 共用）。
 *
 * 双保险：直接驱动真实插件对象（moduleParsed/buildEnd + double fixture）覆盖
 * CSS/alias/虚拟/query/重复/大小写/设备路径，并用真实 Vite build 证明 guard
 * 会在 win32 反斜杠或比较 key 重复时让构建 fail loud。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build as viteBuild } from 'vite'
import { createModuleIdGuard } from './module-id-guard.mjs'

function runBuild(guard, ids) {
  guard.buildStart()
  for (const id of ids) guard.moduleParsed({ id })
  guard.buildEnd.call({ getModuleIds: () => ids }, undefined)
}

test('guard 接受虚拟、CSS、alias 与 query/hash 变体 id', () => {
  const guard = createModuleIdGuard({ isWindows: true })
  runBuild(guard, [
    '\0commonjsHelpers.js',
    '\0vite/preload-helper.js',
    'virtual:shared',
    'C:/repo/packages/renderer/src/main.tsx',
    'C:/repo/packages/dsh-chamber-client-ui-theme/src/client/styles/theme.css',
    'C:/repo/packages/dsh-chamber-client-ui-theme/src/client/styles/theme.css?direct',
    'C:/repo/packages/renderer/src/settled-markdown.tsx?worker',
    'C:/repo/packages/renderer/src/frame-coalescer.ts#fragment',
    'C:/repo/vendor/harness-packages/@deepseek-ai/dsh-client-ui-chat/src/client/index.ts',
  ])
})

test('win32：同一物理文件的大小写/设备前缀/重复分隔/UNC 变体判重复', () => {
  const duplicates = [
    ['C:/Repo/Pkg/A.ts', 'c:/repo/pkg/a.ts'],
    ['//?/C:/Repo/Pkg/A.ts', 'c:/repo/pkg/a.ts'],
    ['C://repo//pkg///a.ts', 'c:/repo/pkg/a.ts'],
    ['//Server/Share/File.ts', '//server/share/file.ts'],
    ['C:/Repo/A.ts?raw', 'c:/repo/a.ts?raw'],
  ]
  for (const ids of duplicates) {
    const guard = createModuleIdGuard({ isWindows: true })
    assert.throws(() => runBuild(guard, ids), error => {
      assert.match(String(error.message), /duplicate module id for/u)
      assert.ok(String(error.message).includes(ids[0]))
      assert.ok(String(error.message).includes(ids[1]))
      return true
    }, ids.join(' vs '))
  }
  runBuild(createModuleIdGuard({ isWindows: true }), [
    'C:/repo/a.ts',
    'C:/repo/a.ts?raw',
    'C:/repo/a.ts?url',
    'C:/repo/a.ts#fragment',
  ])
})

test('win32：路径（不含 query/hash）含反斜杠即 fail loud，POSIX 不误报', () => {
  const guard = createModuleIdGuard({ isWindows: true })
  assert.throws(() => guard.moduleParsed({ id: 'C:\\Repo\\Pkg\\A.ts' }), error => {
    assert.match(String(error.message), /backslash/u)
    assert.ok(String(error.message).includes('C:\\Repo\\Pkg\\A.ts'))
    return true
  })
  assert.throws(() => guard.moduleParsed({ id: '//?/C:\\Repo\\A.ts' }), /backslash/u, '设备前缀不能吞掉路径反斜杠')
  runBuild(createModuleIdGuard({ isWindows: true }), ['C:/repo/a.ts?token=a\\b', 'C:/repo/a.ts#a\\b'])
  runBuild(createModuleIdGuard({ isWindows: false }), ['/repo/a\\b.ts', '/repo/A.ts', '/repo/a.ts'])
  assert.doesNotThrow(() => guard.buildEnd.call({ getModuleIds: () => ['C:\\repo\\x.ts'] }, new Error('other')))
})

test('guard 在 buildStart 重置状态，buildEnd 覆盖未触发 moduleParsed 的 id 集', () => {
  const guard = createModuleIdGuard({ isWindows: true })
  runBuild(guard, ['C:/repo/a.ts'])
  runBuild(guard, ['c:/repo/a.ts'])
  assert.throws(
    () => guard.buildEnd.call({ getModuleIds: () => ['C:/repo/A.ts', 'c:/repo/a.ts'] }, undefined),
    /duplicate module id for c:\/repo\/a\.ts/u,
  )
})

async function viteBuildWithGuard(ids) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-module-id-guard-'))
  try {
    const imports = ids.map((_, index) => `import 'guard-fixture-${index}'`).join('\n')
    writeFileSync(join(root, 'entry.js'), imports + '\n')
    const known = new Set(ids)
    return await viteBuild({
      configFile: false,
      root,
      logLevel: 'silent',
      plugins: [
        {
          name: 'guard-fixture-resolver',
          enforce: 'pre',
          resolveId(specifier) {
            const match = /^guard-fixture-(\d+)$/u.exec(specifier)
            return match === null ? undefined : ids[Number(match[1])]
          },
          load(id) {
            return known.has(id) ? 'export const marker = 1\n' : undefined
          },
        },
        createModuleIdGuard({ isWindows: true }),
      ],
      build: {
        write: false,
        minify: false,
        rollupOptions: { input: join(root, 'entry.js') },
      },
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('真实 Vite build：win32 反斜杠与比较 key 重复由 guard 拒绝', async () => {
  await viteBuildWithGuard(['C:/repo/Singleton.js', 'C:/repo/Other.js'])
  await assert.rejects(
    viteBuildWithGuard(['C:/repo/Singleton.js', 'c:/repo/singleton.js']),
    error => {
      assert.match(String(error.message ?? error), /duplicate module id for/u)
      return true
    },
  )
  await assert.rejects(
    viteBuildWithGuard(['C:\\repo\\Singleton.js']),
    error => {
      assert.match(String(error.message ?? error), /backslash/u)
      return true
    },
  )
})
