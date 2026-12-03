/** Swift app packaging argument, plist, bundle and DMG layout contracts. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  APP_NAME,
  RESOURCE_BUNDLE_NAME,
  STABLE_BUNDLE_SUFFIX,
  appLayout,
  assemblePlan,
  buildOutputDir,
  bundleVersionFor,
  codesignArgs,
  signMachOFiles,
  dmgConvertArgs,
  dmgCreateArgs,
  dryRunPlanReport,
  findNestedMachOFiles,
  isMachO,
  parseBuildSwiftAppArgs,
  parseLipoArchs,
  renderInfoPlist,
  finderLayoutScript,
  stageDmgVolume,
  resourceBundleResourcesDir,
  assertBridgeShimMatches,
  dsStoreBlobs,
  dsStoreIlocEntries,
  parseBinaryPlist,
  dmgLayoutFacts,
  assertDmgLayoutFacts,
  dsStoreHasIlocEntry,
  DMG_ICON_SIZE,
  sparkleFeedChannel,
  isBundledPayloadNode,
  isBundledLibreOfficeHelper,
  libreOfficeHelperCandidates,
  assertBundledLibreOfficeHelperEntitlements,
} from '../../../macos/scripts/build-swift-app.mjs'
import { NATIVE_BETA_ROLLING_TAG } from '../../../scripts/release/preflight/release-artifacts.mjs'
import { PAYLOAD_NODE_RELATIVE } from '../../../scripts/lib/sidecar-assembly.mjs'
import { macosDir, script, tempOut } from '../test/support/build-swift-app-fixtures.mjs'

test('① 参数解析：缺省与覆盖', () => {
  const defaults = parseBuildSwiftAppArgs([])
  assert.equal(defaults.config, 'release')
  assert.equal(defaults.identity, '-')
  assert.equal(defaults.outDir, path.join(macosDir, 'release'))
  assert.equal(defaults.skipBuild, false)
  assert.equal(defaults.noSign, false)
  assert.deepEqual(defaults.swiftArgs, [])

  assert.equal(defaults.arch, null, '缺省不猜宿主：只比对 .app 与 node 的架构交集')

  const parsed = parseBuildSwiftAppArgs([
    '--out', '/tmp/app', '--config', 'debug', '--identity', 'Developer ID Application: X',
    '--skip-build', '--skip-web-dist', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg', '--dry-run',
    '--arch', 'x64', '--swift-args', '--disable-sandbox -Xswiftc -O',
  ])
  assert.equal(parsed.outDir, '/tmp/app')
  assert.equal(parsed.config, 'debug')
  assert.equal(parsed.arch, 'x64')
  assert.throws(() => parseBuildSwiftAppArgs(['--arch', 'mips']), /--arch 只接受 arm64\|x64/)
  assert.equal(parsed.identity, 'Developer ID Application: X')
  assert.equal(parsed.skipBuild, true)
  assert.equal(parsed.skipSidecar, true)
  assert.equal(parsed.noSign, true)
  assert.equal(parsed.dryRun, true)
  assert.deepEqual(parsed.swiftArgs, ['--disable-sandbox', '-Xswiftc', '-O'])
  assert.throws(() => parseBuildSwiftAppArgs(['--bogus']), /未知参数/)

  // 发布腿命名：.app 目录名与产物基名可分离（-native 防碰撞）。
  const named = parseBuildSwiftAppArgs([
    '--app-name', 'dsh-chamber',
    '--artifact-basename', 'dsh-chamber-0.2.2-macos-arm64',
  ])
  assert.equal(named.appName, 'dsh-chamber')
  assert.equal(named.artifactBasename, 'dsh-chamber-0.2.2-macos-arm64')
})

test('① 布局：资源包在 Contents/Resources（放 .app 根会被 codesign 判未密封）', () => {
  const layout = appLayout('/tmp/out')
  assert.equal(layout.appDir, `/tmp/out/${APP_NAME}.app`)
  assert.equal(layout.executable, `/tmp/out/${APP_NAME}.app/Contents/MacOS/${APP_NAME}`)
  assert.equal(layout.infoPlist, `/tmp/out/${APP_NAME}.app/Contents/Info.plist`)
  // 资源包必须放 Contents/Resources（放 .app 根会被 codesign 判未密封内容；
  // 运行时由 ChamberResources 经 Bundle.main.resourceURL 定位）。
  assert.equal(layout.resourceBundle, `/tmp/out/${APP_NAME}.app/Contents/Resources/${RESOURCE_BUNDLE_NAME}`)
  assert.equal(layout.sidecarDir, `/tmp/out/${APP_NAME}.app/Contents/Resources/sidecar`)
  assert.equal(buildOutputDir('release'), path.join(macosDir, '.build', 'release'))

  // 发布腿命名：.app 目录与 zip/dmg 基名各自可定制。
  const named = appLayout('/tmp/out', 'dsh-chamber', 'dsh-chamber-0.2.2-macos-arm64')
  assert.equal(named.appDir, '/tmp/out/dsh-chamber.app')
  assert.equal(named.executable, '/tmp/out/dsh-chamber.app/Contents/MacOS/' + APP_NAME)
  assert.equal(named.zipPath, '/tmp/out/dsh-chamber-0.2.2-macos-arm64.zip')
  assert.equal(named.dmgPath, '/tmp/out/dsh-chamber-0.2.2-macos-arm64.dmg')
})

test('② Info.plist 渲染：只替换占位符', () => {
  const template = '<key>CFBundleShortVersionString</key><string>__VERSION__</string>'
  assert.equal(
    renderInfoPlist(template, { VERSION: '0.2.2' }),
    '<key>CFBundleShortVersionString</key><string>0.2.2</string>')
  const real = readFileSync(path.join(macosDir, 'Info.plist.template'), 'utf8')
  const rendered = renderInfoPlist(real, { VERSION: '9.9.9' })
  assert.ok(rendered.includes('<string>9.9.9</string>'))
  assert.ok(!rendered.includes('__VERSION__'))
  // E13 深链注册仍在（模板契约）。
  assert.ok(rendered.includes('<string>dsh-chamber</string>'))
  // v2（design 28 §16.8）：右栏 iframe 承载远端 loopback 页面（local 任意端口 +
  // ssh per-source alias 127.0.0.2–254），ATS 只能按 host 例外，故用 Web 内容级
  // 放行；进程级 NSAllowsArbitraryLoads 必须仍为 false（主文档 ATS 底线）。
  assert.match(rendered, /<key>NSAllowsArbitraryLoadsInWebContent<\/key>\s*<true\/>/,
    'Info.plist 模板必须携带 Web 内容级 ATS 放行（右栏 iframe 的 loopback 来源）')
  assert.match(rendered, /<key>NSAllowsArbitraryLoads<\/key>\s*<false\/>/,
    'Web 内容放行不得升级为进程级 NSAllowsArbitraryLoads')
})

test('②b CFBundleVersion：beta.N 与 final 同 base 不同且有序（S-23）', () => {
  // beta.N → X.Y.Z.N；final → X.Y.Z.<final 标记>（见 bundleVersionFor 注释）。
  assert.equal(bundleVersionFor('0.3.2-beta.0'), '0.3.2.0')
  assert.equal(bundleVersionFor('0.3.2-beta.1'), '0.3.2.1')
  assert.equal(bundleVersionFor('0.3.2-beta.10'), '0.3.2.10')
  assert.equal(bundleVersionFor('0.3.2'), `0.3.2.${STABLE_BUNDLE_SUFFIX}`)

  // Sparkle 把缺失的数字段补 0 后逐段比较；测试用同样的语义比较映射结果。
  const parts = (version) => bundleVersionFor(version).split('.').map(Number)
  const cmp = (left, right) => {
    const a = parts(left)
    const b = parts(right)
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      const diff = (a[index] ?? 0) - (b[index] ?? 0)
      if (diff !== 0) return Math.sign(diff)
    }
    return 0
  }
  // 排序语义用中性版本号做输入：写死具体发布版本会让 §3 的版本号扫描在
  // 每次 bump 后误报（checklist §3 的扫描面就是这一处）。
  assert.ok(cmp('1.2.3-beta.1', '1.2.3-beta.2') < 0, 'beta.N 必须能看到 beta.N+1')
  assert.ok(cmp('0.3.2-beta.9', '0.3.2-beta.10') < 0, 'beta 序号按数值比较而不是字典序')
  assert.ok(cmp('0.3.2-beta.10', '0.3.2') < 0, 'final 必须大于同 base 的 beta（S-23 的 beta.N→final 路径）')
  assert.ok(cmp('0.3.2', '0.3.3-beta.1') < 0, '下一个 patch 的 beta 大于上一个 final')
  assert.ok(cmp('0.3.2-beta.1', '0.3.2') !== 0, 'beta 与 final 不得映成同一 CFBundleVersion')

  // Apple 规则：只含点分十进制整数；非法版本 loud，绝不产出非数字段。
  for (const value of ['0.3.2-beta.0', '0.3.2-beta.1', '1.2.3']) {
    assert.match(bundleVersionFor(value), /^[0-9]+(\.[0-9]+)*$/)
  }
  assert.throws(() => bundleVersionFor('0.3.2-rc.1'), /无法映射 CFBundleVersion/)
  assert.throws(() => bundleVersionFor(`0.3.2-beta.${STABLE_BUNDLE_SUFFIX}`), /beta 序号越界/)
  // 模板保留唯一的 __BUNDLE_VERSION__ 注入点。
  const template = readFileSync(path.join(macosDir, 'Info.plist.template'), 'utf8')
  assert.match(template, /<key>CFBundleVersion<\/key>\s*<string>__BUNDLE_VERSION__<\/string>/)
})

test('③ 计划文本随开关变化', () => {
  const full = assemblePlan(parseBuildSwiftAppArgs([])).join('\n')
  assert.match(full, /swift build -c release/)
  assert.match(full, /签名（identity=-）/)
  assert.match(full, /zip →/)
  assert.match(full, /dmg →/)

  const minimal = assemblePlan(parseBuildSwiftAppArgs([
    '--skip-build', '--skip-web-dist', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg', '--swift-args', '--disable-sandbox',
  ])).join('\n')
  assert.match(minimal, /复用已有 swift build/)
  assert.match(minimal, /跳过 sidecar 拷贝/)
  assert.match(minimal, /跳过签名/)
  assert.doesNotMatch(minimal, /dmg →/)
})

test('④ --dry-run 子进程：就绪校验、计划打印、不写盘、半配置 loud（G30）', () => {
  const out = tempOut()
  try {
    const stdout = execFileSync(process.execPath, [script, '--dry-run', '--out', out,
      '--sparkle-feed', 'https://github.com/o/r/releases/latest/download/appcast-swift.xml',
      '--sparkle-public-key', 'abc=', '--skip-build'], {
      cwd: macosDir,
      encoding: 'utf8',
    })
    assert.match(stdout, /dry-run：模板\/entitlements 就绪/)
    assert.match(stdout, /dry-run：计划校验通过/)
    assert.match(stdout, /sparkle-feed=https:\/\/github\.com\/o\/r\/releases\/latest\/download\/appcast-swift\.xml/)
    assert.match(stdout, /sparkle-channel=stable（releases\/latest）/, 'S-22：dry-run 计划必须标注通道')
    // 默认产物名与 APP_NAME 同源（= dsh-chamber）。
    assert.match(stdout, new RegExp(`zip=.*${APP_NAME}\\.zip`), 'dry-run 必须打印解析后的精确产物名')
    // dry-run 必须打印本地化的将写入路径（Bundle.main 解析层的确切落点）。
    assert.match(stdout,
      /i18n=en\.lproj → .*Contents\/Resources\/en\.lproj\/Localizable\.strings/,
      'dry-run 必须打印 en.lproj 的装配目标路径')
    assert.match(stdout,
      /i18n=zh-Hans\.lproj → .*Contents\/Resources\/zh-Hans\.lproj\/Localizable\.strings/,
      'dry-run 必须打印 zh-Hans.lproj 的装配目标路径')
    assert.match(stdout, new RegExp(`dmg=.*${APP_NAME}\\.dmg`))
    assert.ok(!stdout.includes('abc='), '公钥值不得回显')
    assert.ok(!existsSync(path.join(out, `${APP_NAME}.app`)), 'dry-run 不写盘')
    // 半配置 feed 必须在写入装配前失败。
    const bad = spawnSync(process.execPath, [script, '--dry-run', '--out', out,
      '--sparkle-feed', 'https://example.com/appcast-swift.xml', '--skip-build'], {
      cwd: macosDir,
      encoding: 'utf8',
    })
    assert.notEqual(bad.status, 0, bad.stdout + bad.stderr)
    assert.match(`${bad.stdout}${bad.stderr}`, /必须成对配置/)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('④b dryRunPlanReport：feed/公钥成对、https、.xml、精确产物名（G30）', () => {
  const good = parseBuildSwiftAppArgs([
    '--out', '/tmp/dsh-plan', '--app-name', 'dsh-chamber',
    '--artifact-basename', 'dsh-chamber-9.9.9-macos-arm64',
    '--sparkle-feed', 'https://github.com/o/r/releases/latest/download/appcast-swift.xml',
    '--sparkle-public-key', 'abc=',
  ])
  const report = dryRunPlanReport(good)
  assert.equal(report.layout.zipPath, '/tmp/dsh-plan/dsh-chamber-9.9.9-macos-arm64.zip')
  const text = report.lines.join('\n')
  assert.match(text, /zip=\/tmp\/dsh-plan\/dsh-chamber-9\.9\.9-macos-arm64\.zip/)
  assert.match(text, /dmg=\/tmp\/dsh-plan\/dsh-chamber-9\.9\.9-macos-arm64\.dmg/)
  assert.match(text, /app-name=dsh-chamber；artifact-basename=dsh-chamber-9\.9\.9-macos-arm64/)
  assert.match(text, /sparkle-feed=https:\/\/github\.com\/o\/r\/releases\/latest\/download\/appcast-swift\.xml/)
  assert.match(text, /sparkle-channel=stable（releases\/latest）/, '稳定通道必须按 releases/latest 标注')
  assert.doesNotMatch(text, /abc=/, '公钥值不得回显')
  // 计划文本显式给出两个 .lproj 的装配落点（app-name 派生，不是硬编码）。
  assert.match(text,
    /i18n=en\.lproj → \/tmp\/dsh-plan\/dsh-chamber\.app\/Contents\/Resources\/en\.lproj\/Localizable\.strings/)
  assert.match(text,
    /i18n=zh-Hans\.lproj → \/tmp\/dsh-plan\/dsh-chamber\.app\/Contents\/Resources\/zh-Hans\.lproj\/Localizable\.strings/)
  assert.match(text,
    /i18n=en\.lproj\/InfoPlist\.strings → \/tmp\/dsh-plan\/dsh-chamber\.app\/Contents\/Resources\/en\.lproj\/InfoPlist\.strings/)
  assert.match(text,
    /i18n=zh-Hans\.lproj\/InfoPlist\.strings → \/tmp\/dsh-plan\/dsh-chamber\.app\/Contents\/Resources\/zh-Hans\.lproj\/InfoPlist\.strings/)

  // beta feed 必须落在滚动 tag 上（beta.N 才能发现 beta.N+1）——dry-run
  // 计划把通道与滚动 tag 一并标注；版本固定 tag 直接 loud。
  const rollingFeed = `https://github.com/o/r/releases/download/${NATIVE_BETA_ROLLING_TAG}/appcast-swift-beta.xml`
  const beta = dryRunPlanReport(parseBuildSwiftAppArgs([
    '--out', '/tmp/dsh-plan',
    '--artifact-basename', 'dsh-chamber-0.3.2-beta.1-macos-arm64',
    '--sparkle-feed', rollingFeed, '--sparkle-public-key', 'abc=',
  ]))
  assert.match(
    beta.lines.join('\n'),
    new RegExp(`sparkle-channel=beta（滚动 tag ${NATIVE_BETA_ROLLING_TAG}`),
    'beta feed 必须标注为滚动通道')
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs([
      '--sparkle-feed', 'https://github.com/o/r/releases/download/v0.3.2-beta.1/appcast-swift-beta.xml',
      '--sparkle-public-key', 'abc=',
    ])),
    /滚动 tag/,
    '版本固定 tag 的 beta feed 必须被拒（beta.N 永远看不到 beta.N+1）',
  )
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs([
      '--sparkle-feed', 'https://github.com/o/r/releases/download/v0.3.2/appcast-swift.xml',
      '--sparkle-public-key', 'abc=',
    ])),
    /releases\/latest/,
    '稳定 appcast 必须落在 releases/latest（版本固定 tag 解析不到）',
  )
  // 未识别的本地 appcast 名仍允许（只做 https/.xml 形状校验），通道标注为未识别。
  const custom = dryRunPlanReport(parseBuildSwiftAppArgs([
    '--sparkle-feed', 'https://example.com/feed.xml', '--sparkle-public-key', 'abc=',
  ]))
  assert.match(custom.lines.join('\n'), /sparkle-channel=（未识别 appcast 名/)
  assert.equal(sparkleFeedChannel(''), null)
  assert.equal(sparkleFeedChannel('https://x/appcast-swift.xml'), 'stable')
  assert.equal(sparkleFeedChannel('https://x/appcast-swift-beta.xml'), 'beta')
  // 未配置 Sparkle → 明确报告更新不可用，而不是半配置。
  assert.match(dryRunPlanReport(parseBuildSwiftAppArgs([])).lines.join('\n'), /sparkle=未配置（更新不可用）/)
  // 半配置 / 明文 feed / 非 appcast → loud。
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs(['--sparkle-feed', 'https://x/appcast-swift.xml'])),
    /必须成对配置/,
  )
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs(['--sparkle-public-key', 'abc='])),
    /必须成对配置/,
  )
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs([
      '--sparkle-feed', 'http://x/appcast-swift.xml', '--sparkle-public-key', 'abc=',
    ])),
    /必须是 https URL/,
  )
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs([
      '--sparkle-feed', 'https://x/feed.json', '--sparkle-public-key', 'abc=',
    ])),
    /必须指向 \.xml appcast/,
  )
})

test('④ payload node 签名判定：只有装配内唯一 Node 拿 node entitlements', () => {
  const sidecarDir = '/tmp/fake.app/Contents/Resources/sidecar'
  const payloadNode = path.join(sidecarDir, PAYLOAD_NODE_RELATIVE)
  assert.equal(isBundledPayloadNode(payloadNode, sidecarDir), true)
  // 顶层 helper/其他同名文件 / 其他 sidecar 目录都不算（精确路径，不靠基名猜）。
  assert.equal(isBundledPayloadNode(path.join(sidecarDir, 'node'), sidecarDir), false)
  assert.equal(isBundledPayloadNode(path.join(sidecarDir, 'dsh-chamber-helper'), sidecarDir), false)
  assert.equal(isBundledPayloadNode('/tmp/other/primary-runtime/dependencies/node/bin/node', sidecarDir), false)
})

test('④ LibreOffice kit native helper 签名判定：引擎包 bin/ 下的 Mach-O（含 rc.2 dsoffice 改名）', () => {
  const sidecarDir = '/tmp/fake.app/Contents/Resources/sidecar'
  const helper = (arch, name = 'dsoffice') => path.join(sidecarDir, 'vendor', 'dsh', 'node_modules', '@deepseek-ai',
    'libreoffice-kit-darwin-' + arch, 'bin', name)
  assert.equal(isBundledLibreOfficeHelper(helper('arm64'), sidecarDir), true)
  assert.equal(isBundledLibreOfficeHelper(helper('x64'), sidecarDir), true)
  // rc.1 的 helper 名（kit 0.1.5）在过渡窗口里仍必须拿到 JIT。
  assert.equal(isBundledLibreOfficeHelper(helper('arm64', 'libreoffice-kit'), sidecarDir), true)
  // eslint-disable-next-line no-script-url
  assert.equal(isBundledLibreOfficeHelper(path.join(sidecarDir, 'libreoffice-kit'), sidecarDir), false)
  assert.equal(isBundledLibreOfficeHelper(path.join(sidecarDir, 'vendor', 'dsh', 'node_modules', '@deepseek-ai',
    'libreoffice-kit-darwin-arm64', 'program', 'LibreOfficeDev.app', 'Contents', 'MacOS', 'soffice'), sidecarDir), false)
  assert.equal(isBundledLibreOfficeHelper('/tmp/other/vendor/dsh/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/bin/dsoffice', sidecarDir), false)
})

test('④ LibreOffice helper 签后断言：缺 allow-jit 即 fail-closed，注入 runner 覆盖负例', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-libreoffice-helper-'))
  try {
    const sidecarDir = path.join(dir, 'sidecar')
    const engineDir = path.join(sidecarDir, 'vendor', 'dsh', 'node_modules', '@deepseek-ai',
      'libreoffice-kit-darwin-arm64')
    const helper = path.join(engineDir, 'bin', 'dsoffice')
    // 未装引擎：不调用 runner、不抛（引擎存在性由 build-sidecar 断言）。
    let calls = 0
    assertBundledLibreOfficeHelperEntitlements(sidecarDir, () => { calls++; return { status: 0 } })
    assert.equal(calls, 0)
    assert.deepEqual(libreOfficeHelperCandidates(engineDir), ['bin/dsoffice', 'bin/libreoffice-kit'],
      'prebuilds.json 缺失时按已知名字回退（rc.2 dsoffice / rc.1 libreoffice-kit）')
    mkdirSync(path.dirname(helper), { recursive: true })
    writeFileSync(helper, 'fake')
    writeFileSync(path.join(engineDir, 'prebuilds.json'), JSON.stringify({ engine: { kind: 'native', executable: 'bin/dsoffice' } }))
    assert.deepEqual(libreOfficeHelperCandidates(engineDir), ['bin/dsoffice'])
    assertBundledLibreOfficeHelperEntitlements(sidecarDir, () => {
      calls++
      return { status: 0, stdout: '<plist><key>com.apple.security.cs.allow-jit</key><true/></plist>' }
    })
    assert.equal(calls, 1, '装有 helper 时必须核验它的 entitlements')
    assert.throws(() => assertBundledLibreOfficeHelperEntitlements(sidecarDir, () => ({ status: 0, stdout: '' })),
      /LibreOffice helper 缺 allow-jit entitlement/)
    assert.throws(() => assertBundledLibreOfficeHelperEntitlements(sidecarDir, () => ({ status: 1, stderr: 'bad' })),
      /LibreOffice helper 缺 allow-jit entitlement/)
    // 引擎包在场但上游又改名（prebuilds 声明的可执行不在场且旧名也不在）：fail-closed。
    writeFileSync(path.join(engineDir, 'prebuilds.json'), JSON.stringify({ engine: { kind: 'native', executable: 'bin/renamed-helper' } }))
    rmSync(helper)
    assert.throws(
      () => assertBundledLibreOfficeHelperEntitlements(sidecarDir, () => { calls++; return { status: 0 } }),
      /找不到 helper 可执行文件/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('④ codesignArgs argv：选项先于 --sign，ad-hoc/hardened 分支互斥', () => {
  const adhoc = codesignArgs({ identity: '-' }, '/tmp/x.app', '/tmp/e.plist')
  assert.deepEqual(adhoc, [
    '--force', '--timestamp=none', '--sign', '-', '--entitlements', '/tmp/e.plist', '/tmp/x.app',
  ])
  const hardened = codesignArgs({ identity: 'Developer ID Application: X (TEAM)' }, '/tmp/x.app', '/tmp/e.plist')
  assert.deepEqual(hardened, [
    '--force', '--options', 'runtime', '--timestamp', '--sign', 'Developer ID Application: X (TEAM)',
    '--entitlements', '/tmp/e.plist', '/tmp/x.app',
  ])
  // identity 必须紧跟 --sign（否则 codesign 把 --options 当 identity）。
  const signIndex = hardened.indexOf('--sign')
  assert.equal(hardened[signIndex + 1], 'Developer ID Application: X (TEAM)')
  assert.ok(hardened.indexOf('--options') < signIndex, '--options 必须在 --sign 之前')
  assert.ok(hardened.indexOf('--entitlements') > signIndex)
  // hardened 不带 --timestamp=none（公证需安全时间戳）；ad-hoc 不带 --options。
  assert.ok(!hardened.includes('--timestamp=none'))
  assert.ok(!adhoc.includes('--options'))
  // 缺 entitlements 时不得输出字面 "null"。
  assert.ok(!codesignArgs({ identity: '-' }, '/tmp/x.app').includes('null'))
})

test('parallel leaf signing drains active signers and propagates failure before bundle signing', async () => {
  const started = []
  let finishActive
  let failActive
  const active = new Promise(resolve => { finishActive = resolve })
  const failed = new Promise((_resolve, reject) => { failActive = reject })
  const leafRun = signMachOFiles(['first', 'second', 'pending'], 2, async file => {
    started.push(file)
    await (file === 'first' ? active : failed)
  })
  let settled = false
  const verdict = assert.rejects(leafRun, /timestamp service failed/).then(() => { settled = true })
  assert.deepEqual(started, ['first', 'second'])
  failActive(new Error('timestamp service failed'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  finishActive()
  await verdict
  assert.deepEqual(started, ['first', 'second'])
})

test('④b Mach-O 识别 + 嵌套原生文件枚举（公证前置）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-swift-macho-'))
  try {
    const thin = path.join(dir, 'lib.node')
    writeFileSync(thin, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]))
    const fat = path.join(dir, 'nested', 'deep.node')
    mkdirSync(path.dirname(fat), { recursive: true })
    writeFileSync(fat, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 0]))
    // FAT_MAGIC_64 两个字节序都必须是 Mach-O（漏判会让 64 位胖二进制
    // 逃避嵌套签名，公证才失败）。
    const fat64 = path.join(dir, 'fat64.node')
    writeFileSync(fat64, Buffer.from([0xca, 0xfe, 0xba, 0xbf, 0, 0, 0, 0]))
    const fat64Swapped = path.join(dir, 'fat64-swapped.node')
    writeFileSync(fat64Swapped, Buffer.from([0xbf, 0xba, 0xfe, 0xca, 0, 0, 0, 0]))
    const notMachO = path.join(dir, 'readme.js')
    writeFileSync(notMachO, 'module.exports = 1')
    assert.equal(isMachO(thin), true)
    assert.equal(isMachO(fat), true)
    assert.equal(isMachO(fat64), true, 'FAT_MAGIC_64 (0xcafebabf) 必须是 Mach-O')
    assert.equal(isMachO(fat64Swapped), true, 'FAT_CIGAM_64 (0xbfbafeca) 必须是 Mach-O')
    assert.equal(isMachO(notMachO), false)
    assert.equal(isMachO(path.join(dir, 'missing')), false)
    assert.deepEqual(findNestedMachOFiles(dir), [fat, fat64, fat64Swapped, thin].sort())
    // fail closed：枚举失败会让未签名的嵌套 Mach-O 逃过 deep 校验，绝不静默返回空表。
    assert.throws(() => findNestedMachOFiles(path.join(dir, 'missing')), /无法读取待枚举目录/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⑦ entitlements 文件是合法 plist 且含最小集', () => {
  const audioInput = 'com.apple.security.device.audio-input'
  for (const file of ['entitlements.plist', 'entitlements.node.plist', 'entitlements.jit.plist']) {
    const full = path.join(macosDir, file)
    assert.ok(existsSync(full), `${file} 应存在`)
    const lint = spawnSync('plutil', ['-lint', full], { encoding: 'utf8' })
    assert.equal(lint.status, 0, `${file}: ${lint.stdout}${lint.stderr}`)
    const text = readFileSync(full, 'utf8')
    if (file === 'entitlements.plist') {
      assert.ok(text.includes('com.apple.security.cs.disable-library-validation'))
      assert.match(text, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/)
    } else {
      assert.ok(!text.includes(audioInput), `${file} 不带麦克风权限`)
    }
  }
  // 壳不继承 Electron 的 JIT 权限（那是 V8 需求）；payload Node 与 LibreOffice helper 各自最小集。
  assert.ok(!readFileSync(path.join(macosDir, 'entitlements.plist'), 'utf8').includes('allow-jit'))
  const node = readFileSync(path.join(macosDir, 'entitlements.node.plist'), 'utf8')
  assert.ok(node.includes('com.apple.security.cs.allow-jit'))
  assert.ok(node.includes('com.apple.security.cs.allow-unsigned-executable-memory'))
  assert.ok(node.includes('com.apple.security.cs.disable-library-validation'))
  const jit = readFileSync(path.join(macosDir, 'entitlements.jit.plist'), 'utf8')
  assert.ok(jit.includes('com.apple.security.cs.allow-jit'))
  // helper 只要 UNO bridge 的 JIT，不给可写可执行内存 / 关库校验（与上游 jit-entitlements 对齐）。
  assert.ok(!jit.includes('allow-unsigned-executable-memory'))
  assert.ok(!jit.includes('disable-library-validation'))
})

test('⑫ lipo 输出解析：x86_64/arm64e 归一化 + 旧版 Non-fat 文案', () => {
  assert.deepEqual(parseLipoArchs('arm64\n'), ['arm64'])
  assert.deepEqual(parseLipoArchs('x86_64 arm64\n'), ['x64', 'arm64'])
  assert.deepEqual(parseLipoArchs('Non-fat file: /bin/ls is architecture: arm64\n'), ['arm64'])
  assert.deepEqual(parseLipoArchs('arm64e\n'), ['arm64'])
})

test('⑬ DMG 卷内容：.app + /Applications 快捷方式 + Finder 拖拽布局（背景/坐标）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-dmg-stage-'))
  try {
    const app = path.join(dir, 'Fake.app')
    mkdirSync(path.join(app, 'Contents'), { recursive: true })
    writeFileSync(path.join(app, 'Contents', 'Info.plist'), 'plist')
    const stage = path.join(dir, 'stage')
    stageDmgVolume(app, stage, 'dsh-chamber')
    assert.ok(existsSync(path.join(stage, 'dsh-chamber.app', 'Contents', 'Info.plist')),
      'DMG 卷内 app 名必须来自 --app-name')
    const link = path.join(stage, 'Applications')
    assert.ok(lstatSync(link).isSymbolicLink(), 'DMG 卷必须带 /Applications 快捷方式（P7）')
    assert.equal(readlinkSync(link), '/Applications')
    // 背景图随卷走（卷内名固定 background.tiff = electron-builder 同款
    // 双 rep TIFF），否则 Finder 布局落空。
    assert.ok(existsSync(path.join(stage, '.background', 'background.tiff')),
      'DMG 卷必须带 .background/background.tiff 背景图')
    // 可写 UDRW 中间镜像（Finder 要写 .DS_Store；最终 ULFO 由 convert 产出）。
    assert.deepEqual(
      dmgCreateArgs('dsh-chamber', '/tmp/stage', '/tmp/x.rw.dmg'),
      ['create', '-volname', 'dsh-chamber', '-srcfolder', '/tmp/stage', '-fs', 'HFS+', '-format', 'UDRW', '-ov', '/tmp/x.rw.dmg'],
      'hdiutil 卷名必须来自 --app-name（不再固定 APP_NAME），且中间镜像必须是可写 UDRW',
    )
    assert.deepEqual(
      dmgConvertArgs('/tmp/x.rw.dmg', '/tmp/x.dmg'),
      ['convert', '/tmp/x.rw.dmg', '-format', 'ULFO', '-ov', '-o', '/tmp/x.dmg'],
      '最终分发镜像 = ULFO（保留 .DS_Store/.background）',
    )
    // Finder 脚本钉住窗口尺寸/图标大小/背景图/两个坐标（纯函数，无需 GUI）。
    const script = finderLayoutScript('dsh-chamber', 'dsh-chamber')
    for (const anchor of [
      'set the bounds of container window to {200, 120, 740, 500}',
      'set icon size of viewOptions to 128',
      'set background picture of viewOptions to file ".background:background.tiff"',
      'set position of item "dsh-chamber.app" of container window to {130, 220}',
      'set position of item "Applications" of container window to {410, 220}',
    ]) {
      assert.ok(script.includes(anchor), `Finder 布局脚本缺锚点：${anchor}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⑬a SwiftPM 资源包两种形态都归一到扁平（swiftbuild = Swift 6.4+ 默认后端）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-bundle-shape-'))
  try {
    // native（旧默认）：扁平资源包。
    const flat = path.join(dir, RESOURCE_BUNDLE_NAME)
    mkdirSync(flat, { recursive: true })
    writeFileSync(path.join(flat, 'bridge-shim.js'), 'shim')
    assert.equal(resourceBundleResourcesDir(flat), flat, '扁平形态必须原样取用')
    // swiftbuild（Swift 6.4+ 默认）：多一层 Contents/Resources，必须收敛到资源目录。
    const nested = path.join(dir, 'nested.bundle')
    mkdirSync(path.join(nested, 'Contents', 'Resources'), { recursive: true })
    writeFileSync(path.join(nested, 'Contents', 'Resources', 'bridge-shim.js'), 'shim')
    assert.equal(resourceBundleResourcesDir(nested), path.join(nested, 'Contents', 'Resources'),
      'swiftbuild 形态必须取 Contents/Resources，否则装配出的资源包没有 bridge-shim.js')
    // 判定走注入的 exists（纯函数可测；目录不存在时保持原样，交给后续 fail-closed 报错）。
    assert.equal(resourceBundleResourcesDir('/nonexistent', () => false), '/nonexistent')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⑬b .DS_Store blob 提取：只认「blob + 前置 u32 长度」的 bplist 记录', () => {
  const payload = Buffer.from('bplist00-fake-payload')
  const record = Buffer.concat([
    Buffer.from([0x05]), Buffer.from('.icvp').subarray(0, 5), Buffer.from('blob'),
    (() => { const l = Buffer.alloc(4); l.writeUInt32BE(payload.length); return l })(),
    payload,
  ])
  const other = Buffer.from('bplist00-not-a-blob-record')
  const buffer = Buffer.concat([record, Buffer.from([0x00, 0x00]), other])
  const blobs = dsStoreBlobs(buffer)
  assert.equal(blobs.length, 1, '只有带 blob 标记的记录才算 blob（否则会把别的 bplist 误当布局）')
  assert.equal(blobs[0].toString('latin1'), payload.toString('latin1'), '载荷切片必须精确等于记录长度')
  assert.deepEqual(dsStoreBlobs(Buffer.from('no plist here')), [])
})

test('⑬c parseBinaryPlist 读真实 bplist：字符串/整数/实数/布尔/data/嵌套字典', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-bplist-'))
  try {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '<key>name</key><string>dsh-chamber</string>',
      '<key>count</key><integer>2</integer>',
      '<key>size</key><real>128.5</real>',
      '<key>flag</key><true/>',
      '<key>blob</key><data>AAECAw==</data>',
      '<key>nested</key><dict><key>inner</key><string>x</string></dict>',
      '</dict></plist>',
    ].join('\n')
    const xmlPath = path.join(dir, 'fixture.plist')
    const binPath = path.join(dir, 'fixture.bin.plist')
    writeFileSync(xmlPath, xml)
    execFileSync('plutil', ['-convert', 'binary1', '-o', binPath, xmlPath])
    const parsed = parseBinaryPlist(readFileSync(binPath))
    assert.equal(parsed.name, 'dsh-chamber')
    assert.equal(parsed.count, 2)
    assert.equal(parsed.size, 128.5)
    assert.equal(parsed.flag, true)
    assert.deepEqual([...Buffer.from(parsed.blob)], [0, 1, 2, 3], 'data 必须原样给到字节')
    assert.equal(parsed.nested.inner, 'x')
    assert.throws(() => parseBinaryPlist(Buffer.from('not a plist')), /bplist00/)
    // 有符号整数：bplist 整数是二补码（plutil 同语义）。按无符号读会让 -5
    // 变成 18446744073709552000；当前 .icvp 无负数，属潜在缺陷。
    const signedXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict><key>neg</key><integer>-5</integer><key>pos</key><integer>5</integer></dict></plist>',
    ].join('\n')
    const signedXmlPath = path.join(dir, 'signed.plist')
    const signedBinPath = path.join(dir, 'signed.bin.plist')
    writeFileSync(signedXmlPath, signedXml)
    execFileSync('plutil', ['-convert', 'binary1', '-o', signedBinPath, signedXmlPath])
    const signed = parseBinaryPlist(readFileSync(signedBinPath))
    assert.equal(signed.neg, -5, 'plutil 写出的负整数必须按有符号读回')
    assert.equal(signed.pos, 5)
    // 手搓最小 bplist 钉住 1/2 字节宽度的符号扩展（plutil 总用 8 字节）。
    const minimalInt = (marker, bytes) => {
      const offsetTableOffset = 8 + 1 + bytes.length
      return Buffer.concat([
        Buffer.from('bplist00', 'latin1'),
        Buffer.from([marker, ...bytes]),
        Buffer.from([8]),
        Buffer.alloc(6), Buffer.from([1, 1]),
        (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(1n); return b })(),
        (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(0n); return b })(),
        (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(offsetTableOffset)); return b })(),
      ])
    }
    // 语义与 plutil 对齐（`plutil -convert binary1` → `-extract raw`）：
    // 1/2/4/16 字节无符号、只有 8 字节有符号；Apple 对非负值用最小宽度（128 → 1 字节 0x80）。
    assert.equal(parseBinaryPlist(minimalInt(0x10, [0xfb])), 251, '1 字节按无符号（0xfb = 251，不是 -5）')
    assert.equal(parseBinaryPlist(minimalInt(0x10, [0x80])), 128, 'iconSize 形态：1 字节 0x80 = 128')
    assert.equal(parseBinaryPlist(minimalInt(0x11, [0xfe, 0x7f])), 65151, '2 字节按无符号')
    assert.equal(parseBinaryPlist(minimalInt(0x10, [0x7f])), 127, '1 字节正数')
    assert.equal(parseBinaryPlist(minimalInt(0x14, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])), 1,
      '真实 Finder .icvp 的 16 字节整数（viewOptionsVersion）必须读出且不得抛')
    assert.deepEqual(parseBinaryPlist(minimalInt(0x80, [0x05])), { uid: 5 }, 'UID（1 字节）')
    assert.deepEqual(parseBinaryPlist(minimalInt(0x81, [0x01, 0x00])), { uid: 256 }, 'UID（2 字节）')
    // date / UTF-16（含非 BMP）覆盖。
    const richXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict><key>when</key><date>2026-09-20T00:00:00Z</date>',
      '<key>emoji</key><string>😀</string></dict></plist>',
    ].join('\n')
    const richXmlPath = path.join(dir, 'rich.plist')
    const richBinPath = path.join(dir, 'rich.bin.plist')
    writeFileSync(richXmlPath, richXml)
    execFileSync('plutil', ['-convert', 'binary1', '-o', richBinPath, richXmlPath])
    const rich = parseBinaryPlist(readFileSync(richBinPath))
    assert.equal(rich.emoji, '😀', 'UTF-16BE 字符串（代理对）必须正确解码')
    assert.ok(rich.when instanceof Date && rich.when.toISOString().startsWith('2026-09-20'), 'date 必须解析成 Date')
    // 畸形 trailer 护栏（42 字节伪造文件曾让解析吃到 ~3GB RSS）。
    const malformed = Buffer.concat([
      Buffer.from('bplist00', 'latin1'), Buffer.alloc(24),
      Buffer.alloc(6), Buffer.from([0, 1]),
      (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(1000000000n); return b })(),
      Buffer.alloc(8), Buffer.alloc(8),
    ])
    assert.throws(() => parseBinaryPlist(malformed), /非法 bplist 偏移宽度/,
      '非法宽度必须当场抛，不得按伪造计数分配内存')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⑬d 内容级判据的失败分支：每条断言都有负例（2026-09 审查补强）', () => {
  const alias = Buffer.from('/Volumes/dsh-chamber/.background/background.tiff', 'utf8')
  const base = {
    iconView: { backgroundType: 2, backgroundImageAlias: alias, iconSize: DMG_ICON_SIZE },
    window: { WindowBounds: '{{200, 482}, {540, 380}}' },
    ilocEntries: ['dsh-chamber.app', 'Applications'],
  }
  assert.deepEqual(assertDmgLayoutFacts(base, 'dsh-chamber'), { bounds: '{{200, 482}, {540, 380}}' },
    '合法 facts 必须通过（负例之外的正例）')
  const cases = [
    ['没有 .icvp 记录', { ...base, iconView: null }, /没有 Finder 视图记录/],
    ['纯色背景（backgroundType=1）', { ...base, iconView: { ...base.iconView, backgroundType: 1 } }, /backgroundType=2/],
    ['背景别名为空', { ...base, iconView: { ...base.iconView, backgroundImageAlias: Buffer.alloc(0) } }, /缺 backgroundImageAlias/],
    ['别名指向别处', { ...base, iconView: { ...base.iconView, backgroundImageAlias: Buffer.from('/tmp/other.tiff') } }, /没有指向卷内/],
    ['别名指向另一卷的同名路径', { ...base, iconView: { ...base.iconView, backgroundImageAlias: Buffer.from('/Volumes/dsh-OTHER/.background/background.tiff') } }, /不属于本卷/],
    ['图标尺寸不是 128', { ...base, iconView: { ...base.iconView, iconSize: 64 } }, /图标尺寸未落盘/],
    ['窗口尺寸与背景不符', { ...base, window: { WindowBounds: '{{0, 0}, {800, 600}}' } }, /窗口尺寸未落盘/],
    ['缺 Iloc 记录', { ...base, ilocEntries: [] }, /Iloc）缺失/],
    ['Iloc 只登记了一个条目', { ...base, ilocEntries: ['Applications'] }, /缺条目：dsh-chamber\.app/],
  ]
  for (const [label, facts, pattern] of cases) {
    assert.throws(() => assertDmgLayoutFacts(facts, 'dsh-chamber'), pattern, `负例必须红：${label}`)
  }
})

test('⑬e Iloc 断言只认「名字紧邻 Iloc 记录头」的登记（名字出现在别处不算数）', () => {
  const utf16be = (text) => Buffer.from(text, 'utf16le').swap16()
  // 真实形态：[u16 名长][UTF-16BE 名]["Ilocblob"][u32 坐标长][16 字节坐标]，名字紧邻记录头。
  const entry = (name) => Buffer.concat([
    Buffer.from([0, name.length]), utf16be(name), Buffer.from('Ilocblob', 'latin1'), Buffer.alloc(20),
  ])
  const withIloc = Buffer.concat([entry('dsh-chamber.app'), entry('Applications')])
  assert.equal(dsStoreHasIlocEntry(withIloc, 'dsh-chamber.app'), true)
  assert.equal(dsStoreHasIlocEntry(withIloc, 'Applications'), true)
  assert.deepEqual(dsStoreIlocEntries(withIloc), ['dsh-chamber.app', 'Applications'], '按记录头解出条目名')
  // 名字出现在别处（没有 Ilocblob 相邻）不算登记——全文件子串搜索会假阳性。
  const namesOnly = Buffer.concat([
    Buffer.from('Iloc', 'latin1'), utf16be('dsh-chamber.app'), utf16be('Applications'),
  ])
  assert.equal(dsStoreHasIlocEntry(namesOnly, 'dsh-chamber.app'), false)
  assert.deepEqual(dsStoreIlocEntries(namesOnly), [])
  assert.equal(dsStoreHasIlocEntry(withIloc, ''), false, '空名字恒 false')
  assert.equal(dsStoreHasIlocEntry(withIloc, 'chamber'), false, '子串不算登记')
})

test('⑬f dmgLayoutFacts：注入解析器即可单测记录分类（.icvp / .bwsp / Iloc）', () => {
  const record = (name, payload) => Buffer.concat([
    Buffer.from([name.length]), Buffer.from(name, 'latin1'), Buffer.from('blob', 'latin1'),
    (() => { const b = Buffer.alloc(4); b.writeUInt32BE(payload.length); return b })(),
    payload,
  ])
  const iconViewPayload = Buffer.from('bplist00-icvp', 'latin1')
  const windowPayload = Buffer.from('bplist00-bwsp', 'latin1')
  const ilocEntry = Buffer.concat([
    Buffer.from([0, 'Applications'.length]), Buffer.from('Applications', 'utf16le').swap16(),
    Buffer.from('Ilocblob', 'latin1'), Buffer.alloc(20),
  ])
  const buffer = Buffer.concat([
    record('.icvp', iconViewPayload), record('.bwsp', windowPayload), ilocEntry,
  ])
  const iconView = { backgroundType: 2, backgroundImageAlias: Buffer.from('x'), iconSize: 128 }
  const window = { WindowBounds: '{{1, 2}, {540, 380}}' }
  const facts = dmgLayoutFacts(buffer, {
    parsePlist: (blob) => (blob.equals(iconViewPayload) ? iconView : blob.equals(windowPayload) ? window : null),
  })
  assert.equal(facts.iconView?.backgroundType, 2, '.icvp 记录必须归到 iconView')
  assert.equal(facts.window?.WindowBounds, '{{1, 2}, {540, 380}}', '.bwsp 记录必须归到 window')
  assert.deepEqual(facts.ilocEntries, ['Applications'], 'Iloc 记录头里的条目名必须被解出')
  assert.equal(dsStoreHasIlocEntry(buffer, 'Applications'), true)
  assert.equal(dsStoreHasIlocEntry(buffer, 'dsh-chamber.app'), false)
})

test('⑬g 装配拒绝缺失或陈旧的 bridge-shim.js', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-shim-guard-'))
  try {
    const expected = Buffer.from('current shim')
    const resource = path.join(dir, 'bridge-shim.js')
    assert.throws(() => assertBridgeShimMatches(dir, expected), /缺 bridge-shim\.js/)
    writeFileSync(resource, 'old shim')
    assert.throws(() => assertBridgeShimMatches(dir, expected), /与当前源码不一致/)
    writeFileSync(resource, expected)
    assert.doesNotThrow(() => assertBridgeShimMatches(dir, expected))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
