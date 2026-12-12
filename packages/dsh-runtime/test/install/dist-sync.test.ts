/**
 * dist ↔ src lockstep (design 18 §9.1 packaging discipline): the committed
 * dist/index.js artifact must expose exactly the same named exports as the
 * source entry AND carry the same constant VALUES — a stale bundle whose
 * export names survive but whose probe-contract constants (probe sets,
 * settings cap, …) or activation semantics drifted would otherwise pass the
 * name check while desktop/gateway (which import the package main → dist)
 * keep executing the old semantics. Catches a stale bundle after a
 * src/index.ts edit that was not followed by
 * `pnpm run build:dsh-runtime`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOST_IDENTITY_PROBE_ROLE, PROBE_NAMES_WITHOUT_HOST_DOMAINS, REQUIRED_ACTIVATION_PROBES } from '../../src/activation-gate.ts'
import { HOST_DOMAIN_PROBE_NAMES } from '../../src/activation-gate.ts'
import { PROBE_TEXT_KEEP_TOKENS, SETTINGS_FILE_MAX_BYTES } from '../../src/runtime-probes.ts'
import { PRUNE_RULES_REVISION } from '../../src/prune-runtime.mjs'

/** test/install → the package root (and its dist/) is two levels up. */
const here = dirname(fileURLToPath(import.meta.url))

test('dist/index.js exports exactly the src/index.ts export set', async () => {
  const src = await import('../../src/index.ts') as Record<string, unknown>
  // The committed bundle has no type surface (dist/index.d.ts would be wiped
  // by build.mjs on every rebuild); a string-typed specifier keeps tsc from
  // failing the typecheck:runtime gate on TS7016 (CI runs it).
  const dist = await import('../../dist/index.js' as string) as Record<string, unknown>
  const srcKeys = Object.keys(src).sort()
  const distKeys = Object.keys(dist).sort()
  assert.deepEqual(distKeys, srcKeys, 'export sets diverge — rebuild with `pnpm run build:dsh-runtime`')
  for (const key of srcKeys) {
    assert.equal(typeof dist[key], typeof src[key], `export kind diverges for ${key}`)
  }
})

test('dist/index.js carries the CURRENT probe-contract and prune-rule constant values (value-level lockstep)', async () => {
  const dist = await import('../../dist/index.js' as string) as Record<string, unknown>
  const constCases: Array<[string, unknown]> = [
    ['REQUIRED_ACTIVATION_PROBES', REQUIRED_ACTIVATION_PROBES],
    ['HOST_DOMAIN_PROBE_NAMES', HOST_DOMAIN_PROBE_NAMES],
    ['PROBE_NAMES_WITHOUT_HOST_DOMAINS', PROBE_NAMES_WITHOUT_HOST_DOMAINS],
    ['PROBE_TEXT_KEEP_TOKENS', PROBE_TEXT_KEEP_TOKENS],
    // 裁剪规则版本是发布面常量：只改它而不重跑 build:dsh-runtime 时，device
    // bundle/运行期安装树会把旧规则带进安装包 — 这里让陈旧 dist 直接红。
    ['PRUNE_RULES_REVISION', PRUNE_RULES_REVISION],
  ]
  for (const [name, expected] of constCases) {
    assert.deepEqual(dist[name], expected, `${name} drifted in the committed dist — rebuild with \`pnpm run build:dsh-runtime\``)
  }
  // SETTINGS_FILE_MAX_BYTES is deliberately NOT an entry face (the narrowed
  // index exports only consumed symbols). Pin both facts a stale bundle would
  // violate: the value the bundled source must carry, and the narrowed entry
  // that no longer re-exposes it (a pre-narrowing bundle still would). Its
  // runtime behaviour stays locked at the source level by
  // test/activation/runtime-probes.test.ts ("settings/describe rides a per-call
  // 16 MiB response cap").
  assert.equal(SETTINGS_FILE_MAX_BYTES, 16 * 1024 * 1024, 'the shared settings cap stays 16 MiB')
  assert.equal('SETTINGS_FILE_MAX_BYTES' in dist, false,
    'the committed dist still re-exports the internal probe cap - rebuild with pnpm run build:dsh-runtime')
  // Behavioural marker: the host-identity ROLE must be part of the closed activation set
  // (a stale pre-migration bundle carries session/list + data.sessions instead; a pre-leaf
  // bundle carries the identity method name instead of the role).
  const required = dist.REQUIRED_ACTIVATION_PROBES as readonly string[]
  assert.equal(required.includes(HOST_IDENTITY_PROBE_ROLE), true,
    'the committed dist predates the identity probe — rebuild with `pnpm run build:dsh-runtime`')
  assert.equal(required.includes('session/list'), false,
    'the committed dist still probes session/list — rebuild with `pnpm run build:dsh-runtime`')
  assert.equal(required.includes('data.sessions'), false,
    'the committed dist still carries data.sessions — rebuild with `pnpm run build:dsh-runtime`')
})

test('the committed dist artifact exists on disk (gitignore exception)', () => {
  const files = readdirSync(join(here, '..', '..', 'dist'))
  assert.ok(files.includes('index.js'), 'dist/index.js missing')
})

test('dist restore-marker read is the 2b delegated reader (no chmod side effects; present on both platforms)', async () => {
  // Behavioural marker: the
  // committed dist must read the restore authority through the shared
  // private-fs reader WITHOUT chmod side effects. A stale bundle that still
  // carries the inline reader unconditionally fchmods the marker to 0600
  // — on POSIX this test fails on it (the 0644 mode would come back 0600), so a
  // src↔dist split of the marker path cannot slip past CI.
  // win32：win32 无 O_NOFOLLOW，读写器
  // 走用户态身份回退（lstat 前后复验 + O_EXCL），marker 存在即读作
  // 'present'。诚实登记判别力：stale inline 读取器在 win32 上同样能读到
  // 内容 → 也返回 'present'，故 win32 腿不区分新旧读取器；那条判别力
  // 由第一个用例的 dist↔src export/value lockstep 承担。
  // mode 位不收紧的断言是 POSIX mode-bit 语义（win32 的 fstat 对可写文件合成
  // 0666，不携带创建模式），仅 POSIX 腿执行。
  const win32 = process.platform === 'win32'
  const dist = await import('../../dist/index.js' as string) as {
    restoreMarkerAuthorityStatus(baseDir: string): 'missing' | 'present' | 'unsafe'
  }
  const root = mkdtempSync(join(tmpdir(), 'dsh-dist-sync-marker-'))
  try {
    mkdirSync(join(root, 'dsh-runtime'), { recursive: true, mode: 0o700 })
    const marker = join(root, 'dsh-runtime', 'restore-in-progress')
    writeFileSync(marker, '{"schemaVersion":1}\n', { mode: 0o644 })
    assert.equal(dist.restoreMarkerAuthorityStatus(root), 'present')
    if (!win32) {
      assert.equal(statSync(marker).mode & 0o777, 0o644,
        'a loose marker must not be tightened by the read (2b reader) — stale dist bundles fchmod it to 0600')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
