/** Native app assembly, bundled resources, sidecar payload and fail-closed inputs. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  appLayout,
  buildOutputDir,
  bundleVersionFor,
  dryRunPlanReport,
  parseBuildSwiftAppArgs,
  runBuildSwiftApp,
  assertSidecarVersionMatchesShell,
  LOCALIZATIONS,
  localizationDir,
  localizationFile,
  assertLocalizationsPresent,
  assertLocalizationsContent,
  plistLocalizations,
  shouldCopyWebDistEntry,
  verifyWebDistInput,
} from '../../../macos/scripts/build-swift-app.mjs'
import { PAYLOAD_NODE_RELATIVE, payloadNodePath } from '../../../scripts/lib/sidecar-assembly.mjs'
import { OFFICE_SKILL_FILES } from './prepare-office-assets.mjs'
import { writeWebDistBuildManifest } from './build-manifest.mjs'
import { desktopDir, macosDir, shellVersion, tempOut, runFixtureBuildSwiftApp, writeFakeSidecar, writeFakeSwiftBuild, removeSwiftAppTestOutput } from '../test/support/build-swift-app-fixtures.mjs'

test('--skip-build rejects a stale SwiftPM bridge before replacing an existing app', async () => {
  const config = `stale-bridge-${process.pid}`
  const out = tempOut()
  try {
    const { bundleDir } = writeFakeSwiftBuild(config, {})
    writeFileSync(path.join(bundleDir, 'bridge-shim.js'), '// previous bridge')
    const { appDir } = appLayout(out)
    mkdirSync(appDir)
    const marker = path.join(appDir, 'original-app')
    writeFileSync(marker, 'existing app')
    await assert.rejects(runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--config', config, '--skip-build', '--skip-web-dist',
      '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
    ]), { log: () => {}, error: () => {} }), /bridge-shim\.js 与当前源码不一致/)
    assert.equal(readFileSync(marker, 'utf8'), 'existing app')
  } finally {
    removeSwiftAppTestOutput(out)
    rmSync(buildOutputDir(config), { recursive: true, force: true })
  }
})

test('⑤ 真实组装：可执行位 / 资源包 / Info.plist 版本 / 图标', async () => {
  const out = tempOut()
  try {
    const result = await runBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--skip-build', '--skip-web-dist', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
    ]), { log: () => {}, error: () => {} })
    assert.equal(result.dryRun, false)
    const layout = appLayout(out)
    assert.ok(existsSync(layout.executable), '可执行应存在')
    assert.ok((statSync(layout.executable).mode & 0o111) !== 0, '可执行位应保留')
    assert.ok(existsSync(layout.resourceBundle), 'SwiftPM 资源包应在 Contents/Resources')
    assert.ok(existsSync(path.join(layout.resourceBundle, 'bridge-shim.js')),
      '资源包内应含 A 桥 shim（SwiftPM 资源包为扁平目录）')
    // chamber-bridge.stub.js 是 JS 锁步生成物，无运行期消费者——留在源码树
    // 供 JS 测试断言，但不得进 bundle。
    assert.ok(!existsSync(path.join(layout.resourceBundle, 'chamber-bridge.stub.js')),
      '无运行期消费者的 stub 不得打进 SwiftPM 资源包')
    // 本地化必须落在 Contents/Resources 根（Bundle.main 与系统框架的
    // 本地化解析层）——资源包内的 .lproj 只服务 Bundle.module，不构成原生面事实。
    for (const locale of LOCALIZATIONS) {
      const file = localizationFile(layout.resourcesDir, locale)
      assert.ok(existsSync(file), `装配后缺 ${locale}.lproj/Localizable.strings：${file}`)
      const microphoneStrings = localizationFile(layout.resourcesDir, locale, 'InfoPlist.strings')
      assert.ok(existsSync(microphoneStrings), `装配后缺麦克风用途说明：${microphoneStrings}`)
    }
    const plist = readFileSync(layout.infoPlist, 'utf8')
    // 声明面（CFBundleLocalizations）必须与资源集逐字一致——声明了却没资源
    // 会让 Bundle 静默回退 DevelopmentRegion（zh 系统见到英文）。
    assert.deepEqual(plistLocalizations(plist), LOCALIZATIONS,
      'Info.plist 的 CFBundleLocalizations 必须与 LOCALIZATIONS 同源')
    const desktopPkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'))
    assert.ok(plist.includes(`<string>${desktopPkg.version}</string>`), 'Info.plist 版本 = chamber 版本')
    // CFBundleVersion 走 bundleVersionFor 映射，beta 与 final 不同版本。
    assert.ok(plist.includes(`<string>${bundleVersionFor(desktopPkg.version)}</string>`),
      'CFBundleVersion 必须是 S-23 映射（Sparkle 比较键）')
    assert.notEqual(bundleVersionFor(desktopPkg.version), desktopPkg.version.split('-')[0],
      '不得再退化成去掉 beta 后缀的数字段')
    assert.ok(existsSync(layout.icon), 'icon.icns 应平移')
    // 图标引用与 ATS 本地回环放行都必须真的写进产物 plist。
    assert.match(plist, /<key>CFBundleIconFile<\/key>\s*<string>icon\.icns<\/string>/,
      'Info.plist 必须引用平移到 Resources/icon.icns 的图标')
    assert.ok(plist.includes('<key>NSAppTransportSecurity</key>'), 'ATS 字典必须存在')
    assert.match(plist, /<key>NSAllowsLocalNetworking<\/key>\s*<true\/>/,
      'http://localhost 控制面需要 ATS local networking 放行')
    // v2（design 28 §16.8）：右栏 iframe 的远端 loopback 页面需要 Web 内容级
    // ATS 放行；进程级 NSAllowsArbitraryLoads 必须仍为 false。
    assert.match(plist, /<key>NSAllowsArbitraryLoadsInWebContent<\/key>\s*<true\/>/,
      'v2：产物 plist 必须携带 Web 内容级 ATS 放行（右栏 iframe）')
    assert.match(plist, /<key>NSAllowsArbitraryLoads<\/key>\s*<false\/>/,
      'S-45：Web 内容放行不得升级为进程级 NSAllowsArbitraryLoads')
    // 放行的关键是**正确键名** NSExceptionAllowsInsecureHTTPLoads
    // （NSTemporary... 实测不生效）；localhost 是打包态导航 origin 的例外域，
    // 该键名不得出现在产物 plist 里。
    assert.match(plist,
      /<key>localhost<\/key>\s*<dict>\s*<key>NSIncludesSubdomains<\/key>\s*<false\/>\s*<key>NSExceptionAllowsInsecureHTTPLoads<\/key>\s*<true\/>/,
      'S-45：localhost 例外必须用 NSExceptionAllowsInsecureHTTPLoads 放行本机 HTTP')
    assert.ok(!plist.includes('<key>NSTemporaryExceptionAllowsInsecureHTTPLoads</key>'),
      'S-45：旧键名不得再出现在产物 plist')
    const lint = spawnSync('plutil', ['-lint', layout.infoPlist], { encoding: 'utf8' })
    assert.equal(lint.status, 0, lint.stdout + lint.stderr)
    const xmlLint = spawnSync('/usr/bin/xmllint', ['--nonet', '--noout', layout.infoPlist], { encoding: 'utf8' })
    assert.equal(xmlLint.status, 0, xmlLint.error ?? xmlLint.stderr)
  } finally {
    removeSwiftAppTestOutput(out)
  }
})

test('⑤b 缺本地化文案或麦克风用途说明文件时报告路径', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-lproj-'))
  try {
    // 两个都缺 → 报错必须逐个列出精确路径与来源（响亮，不猜）。
    assert.throws(() => assertLocalizationsPresent(dir, '/tmp/from'),
      (error) => {
        assert.match(error.message, /缺本地化资源/)
        assert.ok(error.message.includes(localizationFile(dir, 'en')), error.message)
        assert.ok(error.message.includes(localizationFile(dir, 'zh-Hans')), error.message)
        assert.ok(error.message.includes('/tmp/from'), '来源必须写进报错')
        return true
      })
    for (const locale of LOCALIZATIONS) {
      mkdirSync(localizationDir(dir, locale), { recursive: true })
      writeFileSync(localizationFile(dir, locale), '"common.ok" = "OK";')
      writeFileSync(localizationFile(dir, locale, 'InfoPlist.strings'), '"NSMicrophoneUsageDescription" = "Test";')
    }
    assert.doesNotThrow(() => assertLocalizationsPresent(dir, '/tmp/from'))
    const microphoneStrings = localizationFile(dir, 'zh-Hans', 'InfoPlist.strings')
    rmSync(microphoneStrings)
    assert.throws(() => assertLocalizationsPresent(dir, '/tmp/from'), /zh-Hans\.lproj\/InfoPlist\.strings/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 声明面解析：缺键 → null（调用方 loud）。CFBundleLocalizations 的逐字一致已由
  // macos/Tests/DSHChamberTests/ShellIdentityTests.swift（plist ↔ ShellPageLanguage）锁住。
  const template = readFileSync(path.join(macosDir, 'Info.plist.template'), 'utf8')
  assert.ok(template.includes('<key>CFBundleDevelopmentRegion</key>'),
    'DevelopmentRegion 必须保持既有声明（en），不得被本地化改造替换')
  assert.match(template, /<key>CFBundleDevelopmentRegion<\/key>\s*<string>en<\/string>/)
  assert.equal(plistLocalizations('<plist></plist>'), null, '缺键必须返回 null 而不是空数组')
})

test('⑤c 本地化内容 fail-closed：0 字节 / 缺 .lproj 的真实装配腿负例（S2）', async () => {
  const out = tempOut()
  // 真实装配腿从 .build/<config> 读输入；用独立 config 目录造最小 SwiftPM 产物，
  // 不碰真实 .build/release（⑤/⑥/⑦ 仍以它为输入）。
  const zeroConfig = 'test-i18n-zero'
  const missingConfig = 'test-i18n-missing'
  try {
    // 内容级断言本身：等字节且 plutil 可解析 → 通过；落点被截断（与源不相等）与
    // 0 字节（字节相等但 plutil 拒绝）→ 都必须 loud 且带落点精确路径。
    const src = mkdtempSync(path.join(tmpdir(), 'dsh-lproj-src-'))
    const dst = mkdtempSync(path.join(tmpdir(), 'dsh-lproj-dst-'))
    try {
      for (const locale of LOCALIZATIONS) {
        mkdirSync(localizationDir(src, locale), { recursive: true })
        mkdirSync(localizationDir(dst, locale), { recursive: true })
        writeFileSync(localizationFile(src, locale), '"common.ok" = "OK";\n')
        writeFileSync(localizationFile(dst, locale), '"common.ok" = "OK";\n')
        for (const dir of [src, dst]) {
          writeFileSync(localizationFile(dir, locale, 'InfoPlist.strings'), '"NSMicrophoneUsageDescription" = "Test";\n')
        }
      }
      assert.doesNotThrow(() => assertLocalizationsContent(src, dst))
      writeFileSync(localizationFile(dst, 'en'), '')
      assert.throws(() => assertLocalizationsContent(src, dst), (error) => {
        assert.match(error.message, /fail-closed/)
        assert.ok(error.message.includes(localizationFile(dst, 'en')), error.message)
        return true
      }, '落点被截断（与源不逐字节相等）必须 loud 带路径')
      // 源也是 0 字节：逐字节相等也过不了 plutil。
      writeFileSync(localizationFile(src, 'en'), '')
      assert.throws(() => assertLocalizationsContent(src, dst), (error) => {
        assert.match(error.message, /fail-closed/)
        assert.match(error.message, /plutil/)
        assert.ok(error.message.includes(localizationFile(dst, 'en')), error.message)
        return true
      }, '0 字节 .strings 必须被 plutil 拦下')
      for (const dir of [src, dst]) {
        writeFileSync(localizationFile(dir, 'en'), '"common.ok" = "OK";\n')
        writeFileSync(localizationFile(dir, 'zh-Hans', 'InfoPlist.strings'), '"NSMicrophoneUsageDescription" = " ";\n')
      }
      assert.throws(() => assertLocalizationsContent(src, dst), /麦克风用途说明.*zh-Hans\.lproj\/InfoPlist\.strings/)
    } finally {
      rmSync(src, { recursive: true, force: true })
      rmSync(dst, { recursive: true, force: true })
    }

    // 真实装配腿（0 字节）：源里 en.lproj/Localizable.strings 被清空 → 复制后的
    // 内容断言 fail（只做 existsSync 会让这种输入 EXIT=0 报「完成」）。
    const copies = Object.fromEntries(LOCALIZATIONS.map(locale => [locale, '"common.ok" = "OK";\n']))
    writeFakeSwiftBuild(zeroConfig, { ...copies, en: '' })
    const zeroLayout = appLayout(out)
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--config', zeroConfig, '--skip-build', '--skip-web-dist',
        '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
      ]), { log: () => {}, error: () => {} }),
      (error) => {
        assert.match(error.message, /fail-closed/)
        assert.match(error.message, /plutil/)
        assert.ok(error.message.includes(localizationFile(zeroLayout.resourcesDir, 'en')), error.message)
        return true
      },
      '0 字节 .strings 过去只过存在性断言，装配仍报完成（独立审查实测）',
    )
    assert.ok(!existsSync(zeroLayout.infoPlist),
      '内容断言在写 Info.plist 之前 fail——坏的 .app 不得成形')

    // 真实装配腿（缺一个 .lproj）：端到端复现「半本地化」输入，loud 带缺失路径
    // （纯函数单测之外，装配腿自己也要红）。
    delete copies['zh-Hans']
    const missing = writeFakeSwiftBuild(missingConfig, copies)
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--config', missingConfig, '--skip-build', '--skip-web-dist',
        '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
      ]), { log: () => {}, error: () => {} }),
      (error) => {
        assert.match(error.message, /缺本地化资源/)
        assert.ok(error.message.includes(localizationFile(missing.bundleDir, 'zh-Hans')), error.message)
        return true
      },
      '缺一个 .lproj 的真实装配腿必须 fail（此前只有纯函数负例）',
    )
  } finally {
    removeSwiftAppTestOutput(out)
    rmSync(buildOutputDir(zeroConfig), { recursive: true, force: true })
    rmSync(buildOutputDir(missingConfig), { recursive: true, force: true })
  }
})

test('⑥ sidecar 拷贝：payload Node / office 资产进 .app；旧布局 node* 反例 loud', async () => {
  const out = tempOut()
  const sidecar = mkdtempSync(path.join(tmpdir(), 'dsh-fake-sidecar-'))
  try {
    writeFakeSidecar(sidecar)
    const result = await runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--sidecar', sidecar, '--skip-build', '--skip-web-dist', '--no-sign', '--no-zip', '--no-dmg',
    ]), { log: () => {}, error: () => {} })
    const layout = appLayout(out)
    assert.ok(existsSync(path.join(layout.sidecarDir, 'sidecar.js')))
    assert.ok(existsSync(path.join(layout.sidecarDir, 'package.json')))
    // 单 Node 裁决：唯一 Node 在 primary-runtime payload 内（顶层没有 helper）。
    const payloadNode = payloadNodePath(layout.sidecarDir)
    assert.ok(existsSync(payloadNode), 'payload node 必须随装配进 .app（单 Node）')
    assert.ok((statSync(payloadNode).mode & 0o111) !== 0, 'payload node 必须可执行')
    assert.ok(existsSync(path.join(layout.sidecarDir, 'office-skills', 'office', 'SKILL.md')),
      'office 技能资产必须随装配进 .app')
    assert.equal(existsSync(path.join(layout.sidecarDir, 'office-skills', 'office-xlsx', 'SKILL.md')), false,
      'alpha.2 资产面：旧 office-xlsx 技能目录不得进 .app（上游收窄到单 office skill）')
    assert.ok(result.layout)

    // 反例：顶层 node*/dsh-chamber-helper（旧布局残留）→ loud。
    writeFileSync(path.join(sidecar, 'dsh-chamber-helper'), 'not a real node')
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--sidecar', sidecar, '--skip-build', '--skip-web-dist', '--no-sign', '--no-zip', '--no-dmg',
      ]), { log: () => {}, error: () => {} }),
      /不得出现 node\/node\.exe\/dsh-chamber-helper/,
    )
  } finally {
    removeSwiftAppTestOutput(out)
    rmSync(sidecar, { recursive: true, force: true })
  }
})

test('⑥ 缺 sidecar.js 的装配目录 loud', async () => {
  const out = tempOut()
  const sidecar = mkdtempSync(path.join(tmpdir(), 'dsh-fake-sidecar-'))
  try {
    writeFileSync(path.join(sidecar, 'package.json'), '{}')
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--sidecar', sidecar, '--skip-build', '--skip-web-dist', '--no-sign', '--no-zip', '--no-dmg',
      ]), { log: () => {}, error: () => {} }),
      /缺少 sidecar\.js/,
    )
  } finally {
    removeSwiftAppTestOutput(out)
    rmSync(sidecar, { recursive: true, force: true })
  }
})

test('⑥ 缺 payload Node / 无执行位 / 缺 office 资产 → loud（runtime 不再静默回落 PATH）', async () => {
  const out = tempOut()
  const sidecar = mkdtempSync(path.join(tmpdir(), 'dsh-fake-sidecar-nonode-'))
  const argv = (dir) => parseBuildSwiftAppArgs([
    '--out', out, '--sidecar', dir, '--skip-build', '--skip-web-dist', '--no-sign', '--no-zip', '--no-dmg',
  ])
  try {
    writeFileSync(path.join(sidecar, 'sidecar.js'), '// fake')
    writeFileSync(path.join(sidecar, 'package.json'), '{}')
    await assert.rejects(
      runFixtureBuildSwiftApp(argv(sidecar), { log: () => {}, error: () => {} }),
      /缺少 local-host-launcher\.js/,
    )
    writeFileSync(path.join(sidecar, 'local-host-launcher.js'), '// fake')
    // ① payload 内没有 Node → loud（单 Node 下顶层 helper 不被接受）。
    await assert.rejects(
      runFixtureBuildSwiftApp(argv(sidecar), { log: () => {}, error: () => {} }),
      /缺 payload Node/,
      '没有 payload node 的 sidecar 曾经能签名并打包成功（P2）',
    )
    // ② Node 在但无可执行位 → loud。
    const node = path.join(sidecar, PAYLOAD_NODE_RELATIVE)
    mkdirSync(path.dirname(node), { recursive: true })
    writeFileSync(node, '#!/bin/sh\n')
    chmodSync(node, 0o644)
    await assert.rejects(
      runFixtureBuildSwiftApp(argv(sidecar), { log: () => {}, error: () => {} }),
      /没有可执行位/,
    )
    chmodSync(node, 0o755)
    // ③ Node 就绪后，office 技能资产缺失同样 fail-closed。
    await assert.rejects(
      runFixtureBuildSwiftApp(argv(sidecar), { log: () => {}, error: () => {} }),
      /缺 office 技能资产/,
    )
    // ④ 补上 office 锚点后到达版本相等断言（package.json 无 version → loud），
    //    证明装配断言的顺序与真实产物形状一致。
    for (const relative of OFFICE_SKILL_FILES) {
      const target = path.join(sidecar, 'office-skills', relative)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, '# ' + relative + '\n')
    }
    await assert.rejects(
      runFixtureBuildSwiftApp(argv(sidecar), { log: () => {}, error: () => {} }),
      /缺 version/,
    )
  } finally {
    removeSwiftAppTestOutput(out)
    rmSync(sidecar, { recursive: true, force: true })
  }
})

test('⑥d sidecar 版本相等 fail-closed：缺件/坏 JSON/漂移都必须红（装配侧）', async () => {
  // 纯函数面：四个失败分支逐条覆盖，报错带精确路径。
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-sidecar-version-'))
  const manifest = path.join(dir, 'package.json')
  try {
    writeFileSync(manifest, JSON.stringify({ name: '@dsh-chamber/sidecar', version: shellVersion }))
    assert.equal(assertSidecarVersionMatchesShell(dir, shellVersion), shellVersion)
    assert.throws(() => assertSidecarVersionMatchesShell(dir, '0.0.1'), (error) => {
      assert.match(error.message, /sidecar 版本与壳版本不一致/)
      assert.ok(error.message.includes(manifest), error.message)
      return true
    })
    writeFileSync(manifest, JSON.stringify({ name: '@dsh-chamber/sidecar' }))
    assert.throws(() => assertSidecarVersionMatchesShell(dir, shellVersion), /缺 version/)
    writeFileSync(manifest, '{ not json')
    assert.throws(() => assertSidecarVersionMatchesShell(dir, shellVersion), /不是合法 JSON/)
    rmSync(manifest, { force: true })
    assert.throws(() => assertSidecarVersionMatchesShell(dir, shellVersion), /缺 package\.json/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 真实装配腿：壳版本与 sidecar 版本漂移（复用旧装配目录）必须红。
  const out = tempOut()
  const sidecar = mkdtempSync(path.join(tmpdir(), 'dsh-fake-sidecar-version-'))
  const argv = parseBuildSwiftAppArgs([
    '--out', out, '--sidecar', sidecar, '--skip-build', '--skip-web-dist', '--no-sign', '--no-zip', '--no-dmg',
  ])
  try {
    writeFakeSidecar(sidecar)
    writeFileSync(path.join(sidecar, 'package.json'), JSON.stringify({
      name: '@dsh-chamber/sidecar', version: '0.0.0-stale',
    }))
    await assert.rejects(
      runFixtureBuildSwiftApp(argv, { log: () => {}, error: () => {} }),
      /sidecar 版本与壳版本不一致/,
      '复用旧 sidecar 装配目录（版本漂移）过去能一路签名打包进发布物',
    )
    // 修回同版本 → 装配通过，并打印已校验的版本（可观察）。
    writeFileSync(path.join(sidecar, 'package.json'), JSON.stringify({
      name: '@dsh-chamber/sidecar', version: shellVersion,
    }))
    const logs = []
    await runFixtureBuildSwiftApp(argv, { log: (line) => logs.push(line), error: () => {} })
    assert.ok(logs.some((line) => line.includes(`sidecar package.json version=${shellVersion}`)),
      '版本相等通过后必须打印已校验版本')
  } finally {
    removeSwiftAppTestOutput(out)
    rmSync(sidecar, { recursive: true, force: true })
  }
})

test('⑭ 缺 renderer dist/web 又要产出归档 → fail-closed；--skip-web-dist 显式跳过（S5·F19）', async () => {
  const out = mkdtempSync(path.join(tmpdir(), 'dsh-webdist-'))
  try {
    // 归档形态（默认要 zip/dmg）+ 不存在的 web dist → 必须抛，绝不静默产出白屏 .app。
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--web-dist', path.join(out, 'no-such-web-dist'),
        '--skip-build', '--skip-sidecar', '--no-sign', '--no-zip',
      ]), { log: () => {}, error: () => {} }),
      /renderer dist\/web 缺失/,
    )
    // 目录存在但没有 index.html（emptyOutDir 失败留下的空目录）→ 同样必须抛。
    const emptyDist = path.join(out, 'empty-web-dist')
    mkdirSync(emptyDist, { recursive: true })
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--web-dist', emptyDist,
        '--skip-build', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
      ]), { log: () => {}, error: () => {} }),
      /renderer dist\/web 缺失或不完整/,
    )
    // Vite 可把入口安装调用和实现拆到两个页面 chunk。
    const goodDist = path.join(out, 'good-web-dist')
    mkdirSync(path.join(goodDist, 'assets'), { recursive: true })
    const entry = '<script type="module" crossorigin src="./assets/main-x.js"></script>'
    const preload = '<link rel="modulepreload" crossorigin href="./assets/scope-x.js">'
    writeFileSync(path.join(goodDist, 'index.html'), `<!doctype html>${entry}${preload}`)
    writeFileSync(
      path.join(goodDist, 'assets', 'main-x.js'),
      'import { i } from "./scope-x.js";globalThis.__chamberSvgScopeInstalled=i()',
    )
    const scoperChunk = 'export function i(){document.documentElement.setAttribute("data-chamber-svg-scope","chamber-csvg")}'
    writeFileSync(path.join(goodDist, 'assets', 'scope-x.js'), scoperChunk)
    const webAlias = path.join(out, 'web-alias')
    symlinkSync(goodDist, webAlias)
    // P2-16: --web-dist must not bypass the build-manifest guard — an
    // unmanifested tree (even a valid scoper fixture) is refused…
    assert.throws(() => verifyWebDistInput(webAlias, { log: () => {} }), /打包前输入断言失败/)
    // …and any path (alias/another copy) with a manifest for the current source
    // inputs passes; the guard is no longer conditional on the checkout path.
    writeWebDistBuildManifest({
      webDistDir: goodDist,
      root: path.resolve(desktopDir, '..', '..'),
    })
    assert.doesNotThrow(() => verifyWebDistInput(webAlias, { log: () => {} }))
    await runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--web-dist', webAlias,
      '--skip-build', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
    ]), { log: () => {}, error: () => {} })
    assert.ok(existsSync(appLayout(out).webDist + '/index.html'), 'web dist 必须随装配进 .app')
    // 注释中的脚本无法启动页面。
    const noChunk = path.join(out, 'no-chunk-web-dist')
    mkdirSync(noChunk, { recursive: true })
    writeFileSync(path.join(noChunk, 'index.html'), `<!doctype html><!--${entry}-->`)
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--web-dist', noChunk,
        '--skip-build', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
      ]), { log: () => {}, error: () => {} }),
      /没有可检查的页面入口/,
    )
    // 孤立的旧 chunk 无法证明当前页面带了 scoper。
    const staleChunk = path.join(out, 'stale-web-dist')
    mkdirSync(path.join(staleChunk, 'assets'), { recursive: true })
    writeFileSync(path.join(staleChunk, 'index.html'), `<!doctype html>${entry}`)
    writeFileSync(path.join(staleChunk, 'assets', 'main-x.js'), 'function i(){}globalThis.__chamberSvgScopeInstalled=i()')
    writeFileSync(path.join(staleChunk, 'assets', 'scope-x.js'), scoperChunk)
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--web-dist', staleChunk,
        '--skip-build', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
      ]), { log: () => {}, error: () => {} }),
      /缺少 SVG scoper 标记（data-chamber-svg-scope、chamber-csvg）/,
    )
    writeFileSync(path.join(staleChunk, 'index.html'), `<!doctype html>${entry}${preload}`)
    writeFileSync(path.join(staleChunk, 'assets', 'main-x.js'), 'globalThis.__chamberSvgScopeInstalled=null')
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--web-dist', staleChunk,
        '--skip-build', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
      ]), { log: () => {}, error: () => {} }),
      /缺少 SVG scoper 标记（__chamberSvgScopeInstalled=<call>）/,
    )
    // 显式跳过 → 允许缺位（局部装配形状）。
    await runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--web-dist', path.join(out, 'no-such-web-dist'),
      '--skip-build', '--skip-sidecar', '--skip-web-dist', '--no-sign', '--no-zip', '--no-dmg',
    ]), { log: () => {}, error: () => {} })
  } finally {
    removeSwiftAppTestOutput(out)
  }
})

test('missing sidecar and inputs under the old app fail before replacement', async t => {
  const out = tempOut()
  t.after(() => removeSwiftAppTestOutput(out))
  const { appDir } = appLayout(out)
  const nestedInput = path.join(appDir, 'Contents', 'Resources', 'previous-input')
  mkdirSync(nestedInput, { recursive: true })
  const previous = path.join(appDir, 'previous-marker')
  writeFileSync(previous, 'previous build')
  const alias = path.join(out, 'sidecar-alias')
  symlinkSync(nestedInput, alias)
  for (const [args, error] of [
    [['--skip-sidecar', '--web-dist', nestedInput], /输入位于将被替换的 \.app 内/],
    [['--skip-web-dist', '--sidecar', alias], /输入位于将被替换的 \.app 内/],
    [['--skip-web-dist', '--sidecar', path.join(out, 'missing-sidecar')], /缺少 W-23 sidecar 装配目录/],
  ]) {
    await assert.rejects(runBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--skip-build', '--no-sign', '--no-zip', '--no-dmg', ...args,
    ]), { log: () => {}, error: () => {} }), error)
    assert.equal(readFileSync(previous, 'utf8'), 'previous build')
  }
})

test('⑳ G38 缺图标 fail closed：装配与 dry-run 计划都不接受无图标 .app', async () => {
  const out = tempOut()
  try {
    // Swift 装配必须拒绝无图标 .app（macOS Electron 已移除，electron-builder 的
    // 历史行为仅作对照），否则能签名打包出无图标 .app。
    const missing = path.join(out, 'no-such-icon.icns')
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--icon', missing,
        '--skip-build', '--skip-web-dist', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
      ]), { log: () => {}, error: () => {} }),
      /缺少图标/,
    )
    assert.throws(
      () => dryRunPlanReport(parseBuildSwiftAppArgs(['--icon', missing])),
      /缺少图标/,
      'dry-run 声称校验计划：缺图标也必须在计划期红',
    )
    // 图标就绪时计划文本显式报告路径（可观察的装配输入）。
    const plan = dryRunPlanReport(parseBuildSwiftAppArgs([])).lines.join('\n')
    assert.match(plan, /icon=.*icon\.icns（就绪）/)
  } finally {
    removeSwiftAppTestOutput(out)
  }
})

test('㉑ G40 dist/web 过滤：*.map 与 .vite/ 不进 .app（与 Electron build.files 对齐）', async () => {
  // 纯函数面：Electron build.files 的两条排除（!dist/**/*.map、!dist/.vite/**）。
  assert.equal(shouldCopyWebDistEntry('index.html'), true)
  assert.equal(shouldCopyWebDistEntry('assets/app.js'), true)
  assert.equal(shouldCopyWebDistEntry('perf-sizes.json'), true,
    'Electron build.files 也随包 perf-sizes.json（只排除 map 与 .vite）')
  assert.equal(shouldCopyWebDistEntry('assets/app.js.map'), false)
  assert.equal(shouldCopyWebDistEntry('deep/nested/chunk.js.map'), false)
  assert.equal(shouldCopyWebDistEntry('.vite'), false)
  assert.equal(shouldCopyWebDistEntry('.vite/manifest.json'), false)
  assert.equal(shouldCopyWebDistEntry('assets/.vite/manifest.json'), false)
  assert.equal(shouldCopyWebDistEntry('assets/vite.config.js'), true,
    '只有 .vite 目录/ .map 后缀被排除，不做子串误伤')

  const out = tempOut()
  try {
    const dist = path.join(out, 'web-dist')
    mkdirSync(path.join(dist, 'assets', '.vite'), { recursive: true })
    mkdirSync(path.join(dist, '.vite'), { recursive: true })
    writeFileSync(path.join(dist, 'index.html'), '<!doctype html><script type="module" src="./assets/app.js"></script>')
    writeFileSync(path.join(dist, 'perf-sizes.json'), '{}')
    // 装配门要求真实页面 chunk 携带 scoper 标记（本用例测的是过滤规则，
    // 因此夹具必须是「合法页面产物」形状，否则会被那道门先拦下）。
    writeFileSync(
      path.join(dist, 'assets', 'app.js'),
      'function i(){document.documentElement.setAttribute("data-chamber-svg-scope","chamber-csvg")}globalThis.__chamberSvgScopeInstalled=i()',
    )
    writeFileSync(path.join(dist, 'assets', 'app.js.map'), '{"version":3}')
    writeFileSync(path.join(dist, '.vite', 'manifest.json'), '{"a":1}')
    writeFileSync(path.join(dist, 'assets', '.vite', 'manifest.json'), '{"b":2}')
    // P2-16: every --web-dist goes through the build-manifest + typert guard;
    // the fixture's manifest is written for the real source inputs so the test
    // still exercises the copy filter (the guard runs before the copy).
    writeWebDistBuildManifest({ webDistDir: dist, root: path.resolve(desktopDir, '..', '..') })
    await runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--web-dist', dist,
      '--skip-build', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
    ]), { log: () => {}, error: () => {} })
    const bundled = appLayout(out).webDist
    assert.ok(existsSync(path.join(bundled, 'index.html')), 'index.html 必须在')
    assert.ok(existsSync(path.join(bundled, 'assets', 'app.js')), '正常资源必须在')
    assert.ok(existsSync(path.join(bundled, 'perf-sizes.json')),
      'Electron 同款过滤不含 perf-sizes.json——不得多删（跨侧过滤是同一集合）')
    assert.ok(!existsSync(path.join(bundled, 'assets', 'app.js.map')), '源码映射不得进 .app')
    assert.ok(!existsSync(path.join(bundled, '.vite', 'manifest.json')), '.vite 清单不得进 .app')
    assert.ok(!existsSync(path.join(bundled, 'assets', '.vite', 'manifest.json')),
      '任意层级的 .vite 目录都不得进 .app')
  } finally {
    removeSwiftAppTestOutput(out)
  }
})
