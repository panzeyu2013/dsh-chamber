import { test } from 'node:test'
import assert from 'node:assert/strict'
import { missingPackagingPrerequisites } from './packaging-prereqs.mjs'

const base = { repoRoot: '/r', macosDir: '/r/macos', desktopDir: '/r/packages/desktop' }

test('packaging-prereqs: a bare tree reports every mandatory input with its fix', () => {
  const missing = missingPackagingPrerequisites({
    ...base,
    exists: () => false,
    sparkle: () => null,
    controlPlane: () => ({ id: 'dist/control-plane', status: 'missing', detail: '未构建', rebuild: 'pnpm x' }),
    esbuild: () => undefined,
  })
  assert.deepEqual(missing.map((item) => item.label), [
    'SwiftPM release 产物 macos/.build/release/DSHChamber',
    'SwiftPM 资源包 bridge-shim.js（macos/.build/release/DSHChamber_DSHChamber.bundle/bridge-shim.js）',
    'Sparkle.framework（.build/artifacts/sparkle，需与宿主架构兼容）',
    'control-plane 产物 dist/control-plane：未构建',
    'node_modules/typescript（sidecar tsc 闭包校验）',
    '通过 packages/renderer 解析的 esbuild',
    '随包 dsh 运行时（启动适配回归）',
    'vendor/harness-checkout（A 桥 shortcut 协议生成器需要）',
    'vendor/harness-packages（A 桥 shortcut 协议生成器需要）',
    '/usr/bin/codesign',
    '/usr/bin/hdiutil',
  ])
  assert.ok(missing.every((item) => typeof item.fix === 'string' && item.fix.length > 0))
})

test('packaging-prereqs: a complete tree reports nothing', () => {
  assert.deepEqual(missingPackagingPrerequisites({
    ...base,
    exists: () => true,
    sparkle: () => '/sparkle',
    controlPlane: () => ({ id: 'dist/control-plane', status: 'fresh' }),
    esbuild: () => '/esbuild',
    harnessCheck: () => true,
  }), [])
})

test('packaging-prereqs: a stale control plane is reported with its rebuild command', () => {
  assert.deepEqual(missingPackagingPrerequisites({
    ...base,
    exists: () => true,
    sparkle: () => '/sparkle',
    controlPlane: () => ({ id: 'dist/control-plane', status: 'stale', detail: '输入已变', rebuild: 'pnpm --filter x run build:control-plane' }),
    esbuild: () => '/esbuild',
    harnessCheck: () => true,
  }), [{ label: 'control-plane 产物 dist/control-plane：输入已变', fix: 'pnpm --filter x run build:control-plane' }])
})

test('packaging-prereqs: an invalid harness tree is reported even when its paths exist', () => {
  assert.deepEqual(missingPackagingPrerequisites({
    ...base,
    exists: () => true,
    sparkle: () => '/sparkle',
    controlPlane: () => ({ id: 'dist/control-plane', status: 'fresh' }),
    esbuild: () => '/esbuild',
    harnessCheck: () => false,
  }), [{
    label: 'vendor/harness-checkout 与 harness-packages 与 pin 不一致（A 桥 shortcut 协议生成器会拒绝）',
    fix: 'node scripts/dev/bootstrap/ensure-harness-vendor.mjs',
  }])
})

test('packaging-prereqs: the swiftbuild nested resource bundle is accepted', () => {
  const flat = '/r/macos/.build/release/DSHChamber_DSHChamber.bundle/bridge-shim.js'
  assert.deepEqual(missingPackagingPrerequisites({
    ...base,
    exists: (target) => target !== flat,
    sparkle: () => '/sparkle',
    controlPlane: () => ({ id: 'dist/control-plane', status: 'fresh' }),
    esbuild: () => '/esbuild',
    harnessCheck: () => true,
  }), [])
})

test('packaging-prereqs: a dependency failure points at install, not a rebuild', () => {
  const detail = "无法判定新鲜度：Cannot find module 'ws/package.json'"
  assert.deepEqual(missingPackagingPrerequisites({
    ...base,
    exists: () => true,
    sparkle: () => '/sparkle',
    controlPlane: () => ({ id: 'dist/control-plane', status: 'stale', detail, rebuild: 'pnpm --filter x run build:control-plane' }),
    esbuild: () => '/esbuild',
    harnessCheck: () => true,
  }), [{
    label: 'control-plane 产物 dist/control-plane：' + detail,
    fix: 'pnpm install --frozen-lockfile（缺依赖，无法判定 control-plane 新鲜度）',
  }])
})
