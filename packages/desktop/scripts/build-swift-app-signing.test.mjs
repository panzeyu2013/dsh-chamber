/** Real native architecture, Sparkle embedding and ad-hoc signature verification. */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  MODULE_NAME,
  appLayout,
  assemblePlan,
  buildOutputDir,
  dryRunPlanReport,
  machOArchs,
  parseBuildSwiftAppArgs,
  renderInfoPlist,
  findEscapingSymlinks,
  runBuildSwiftApp,
  findSparkleFramework,
  sparkleChannelFeedsProblem,
} from '../../../macos/scripts/build-swift-app.mjs'
import { reuseSignedLeaf } from '../../../macos/scripts/signed-leaf-reuse.mjs'
import { NATIVE_BETA_ROLLING_TAG } from '../../../scripts/release/preflight/release-artifacts.mjs'
import { macosDir, script, tempOut, runFixtureBuildSwiftApp, writeFakeSidecar, removeSwiftAppTestOutput, fakeMachO } from '../test/support/build-swift-app-fixtures.mjs'

let signedOut
let signedApp

/** Both signing assertions inspect the same immutable release assembly. */
function signedSwiftApp() {
  signedOut ??= tempOut()
  signedApp ??= runBuildSwiftApp(parseBuildSwiftAppArgs([
    '--out', signedOut, '--skip-build', '--skip-web-dist', '--skip-sidecar', '--no-zip', '--no-dmg', '--sign-jobs', '4',
  ]), { log: () => {}, error: () => {} }).then(() => appLayout(signedOut))
  return signedApp
}

test('Sparkle signing reuse requires one timestamped arm64 signature with the same certificate and full CodeDirectory', () => {
  const dir = tempOut()
  const appDir = path.join(dir, 'dsh-chamber.app')
  mkdirSync(appDir)
  const file = path.join(appDir, 'node')
  const archive = path.join(dir, 'baseline.zip')
  const cert = Buffer.from('installed Developer ID certificate')
  const identity = createHash('sha1').update(cert).digest('hex')
  const signArgs = ['--force', '--options', 'runtime', '--timestamp', '--sign', identity, '--entitlements', 'node.plist', file]
  try {
    for (const [condition, result] of [
      ['missing member', 'archive-member'],
      ['duplicate member', 'archive-member'],
      ['different architecture', 'architecture'],
      ['missing timestamp', 'historical-signature'],
      ['alternate hash', 'historical-signature'],
      ['different certificate', 'certificate'],
      ['different digest', 'code-directory'],
      ['damaged signature', 'verification'],
      ['verified', 'reused'],
    ]) {
      writeFileSync(file, 'current code', { mode: 0o751 })
      let verified = false
      const code = reuseSignedLeaf({ archive, appDir, signArgs, identity }, (command, args, options) => {
        if (command.endsWith('/unzip') && args[0] === '-Z1') {
          assert.deepEqual(args, ['-Z1', archive, 'dsh-chamber.app/node'])
          if (condition === 'missing member') return { status: 11 }
          return { status: 0, stdout: 'dsh-chamber.app/node\n'.repeat(condition === 'duplicate member' ? 2 : 1) }
        }
        if (command.endsWith('/unzip')) writeSync(options.stdio[1], 'timestamped code')
        if (command.endsWith('/lipo')) {
          return { status: 0, stdout: condition === 'different architecture' ? 'arm64 x86_64' : 'arm64' }
        }
        if (args[0] === '--display') {
          const historical = args.at(-1).endsWith('/previous')
          const prefix = args[2].split('=')[1]
          writeFileSync(`${prefix}0`, historical && condition === 'different certificate' ? 'other leaf' : cert)
          const digest = 'a'.repeat(40) + (historical && condition === 'different digest' ? 'b' : 'a').repeat(24)
          const hashes = historical && condition === 'alternate hash' ? 'sha1,sha256' : 'sha256'
          const timestamp = historical && condition !== 'missing timestamp' ? '\nTimestamp=secure time' : ''
          return { status: 0, stderr: `CandidateCDHashFull sha256=${digest}\nHash choices=${hashes}${timestamp}` }
        }
        if (args[0] === '--force') {
          assert.equal(path.basename(args.at(-1)), 'node')
          assert.deepEqual(args.slice(0, -1), signArgs.slice(0, -1).map(arg => arg === '--timestamp' ? '--timestamp=none' : arg))
          assert.equal(readFileSync(args.at(-1), 'utf8'), 'current code')
        }
        if (args[0] === '--verify') {
          verified = true
          assert.deepEqual(args.slice(0, 3), ['--verify', '--strict', '--test-requirement'])
          assert.match(args[3], new RegExp(`certificate leaf = H"${identity}"`, 'u'))
          if (condition === 'damaged signature') return { status: 1 }
        }
        return { status: 0 }
      })
      assert.equal(code, result, condition)
      assert.equal(verified, ['damaged signature', 'verified'].includes(condition), condition)
      assert.equal(readFileSync(file, 'utf8'), result === 'reused' ? 'timestamped code' : 'current code', condition)
      assert.equal(lstatSync(file).mode & 0o777, 0o751)
    }
  } finally {
    removeSwiftAppTestOutput(dir)
  }
})

test('⑦ ad-hoc 签名 + codesign 校验通过', async (t) => {
  // codesign 无 --version；用存在性 + 帮助退出码探测（macOS 恒有 /usr/bin/codesign）。
  if (!existsSync('/usr/bin/codesign')) {
    t.skip('codesign 不可用')
    return
  }
  const layout = await signedSwiftApp()
  const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', layout.appDir], { encoding: 'utf8' })
  assert.equal(verify.status, 0, verify.stderr + verify.stdout)
  const info = spawnSync('codesign', ['-dv', layout.appDir], { encoding: 'utf8' })
  assert.match(`${info.stdout}${info.stderr}`, /Signature=adhoc/)
})

test('⑩ sidecar 含逃出 bundle 的绝对符号链接 → 归一化后真实 codesign 校验通过', async (t) => {
  // cpSync 会把相对链接绝对化，bundle 内出现
  // 指向构建机源树的链接时 `codesign --verify --strict` 报
  // `invalid destination for symbolic link in bundle`。本用例用**真实 codesign**
  // 覆盖 sidecar 载荷（⑥/⑦ 的 --skip-sidecar 路径看不到这一层）。
  if (!existsSync('/usr/bin/codesign')) {
    t.skip('codesign 不可用')
    return
  }
  const out = tempOut()
  const sidecar = path.join(out, '.sidecar-assembly')
  const external = mkdtempSync(path.join(tmpdir(), 'dsh-external-target-'))
  try {
    mkdirSync(sidecar)
    writeFakeSidecar(sidecar)
    // 树外目标 + 树内目标各一枚绝对链接（cpSync 的产物形状）。
    writeFileSync(path.join(external, 'outside.js'), 'outside\n')
    mkdirSync(path.join(sidecar, 'vendor', 'dsh', 'node_modules', '.bin'), { recursive: true })
    mkdirSync(path.join(sidecar, 'vendor', 'dsh', 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(path.join(sidecar, 'vendor', 'dsh', 'node_modules', 'pkg', 'cli.js'), 'cli\n')
    const bin = path.join(sidecar, 'vendor', 'dsh', 'node_modules', '.bin')
    symlinkSync(path.join(external, 'outside.js'), path.join(bin, 'outside'))
    // 树内**相对**链接（pnpm .bin 的真实形状）：必须原样保留。
    symlinkSync('../pkg/cli.js', path.join(bin, 'inside'))

    const logs = []
    await runBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--staged-sidecar', sidecar, '--skip-build', '--skip-web-dist', '--no-zip', '--no-dmg',
    ]), { log: (line) => logs.push(line), error: () => {} })
    const layout = appLayout(out)
    assert.equal(existsSync(sidecar), false, 'the release handoff consumes its staging directory')

    // ⑲ copyTree 无返回值，归一化日志必须由 normalizeSymlinks 的计数驱动，
    // 不得打印「实体化 undefined 处」。
    assert.ok(!logs.some((line) => line.includes('undefined')), `归一化日志不得含 undefined：${logs.join('\n')}`)
    assert.ok(logs.some((line) => /符号链接归一化 \d+ 处/.test(line)), '真实链接被处理时必须打印实际计数')
    // 单 Node 裁决：嵌套签名遍历必须真的覆盖 payload node（它带 node entitlements）。
    assert.ok(logs.some((line) => /嵌套 Mach-O 已签名 \d+ 个（含 payload node/.test(line)),
      '签名遍历必须覆盖 payload node（单 Node 后唯一需要 JIT 权限的嵌套二进制）')

    // ① 不得有逃出 bundle 的链接
    const bundBin = path.join(layout.sidecarDir, 'vendor', 'dsh', 'node_modules', '.bin')
    assert.ok(!lstatSync(path.join(bundBin, 'outside')).isSymbolicLink(), '树外链接必须实体化')
    assert.equal(readFileSync(path.join(bundBin, 'outside'), 'utf8'), 'outside\n')
    assert.ok(lstatSync(path.join(bundBin, 'inside')).isSymbolicLink(), '树内链接必须保留为链接')
    assert.equal(readlinkSync(path.join(bundBin, 'inside')), '../pkg/cli.js', '树内链接保持相对拼写')

    // ② 真实 codesign 校验（ad-hoc 默认身份）
    const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', layout.appDir], { encoding: 'utf8' })
    assert.equal(verify.status, 0, verify.stderr + verify.stdout)
  } finally {
    removeSwiftAppTestOutput(out)
    rmSync(sidecar, { recursive: true, force: true })
    rmSync(external, { recursive: true, force: true })
  }
})

test('⑪ 架构：同宿主通过；--arch 反向 loud；.app 与 payload node 无交集 loud（P4）', async (t) => {
  const binary = path.join(buildOutputDir('release'), MODULE_NAME)
  if (!existsSync(binary)) {
    t.skip('缺少 swift build 产物（先 swift build -c release）')
    return
  }
  const hostArchs = machOArchs(binary)
  const out = tempOut()
  const same = mkdtempSync(path.join(tmpdir(), 'dsh-arch-same-'))
  const other = mkdtempSync(path.join(tmpdir(), 'dsh-arch-other-'))
  const argv = (dir, extra = []) => parseBuildSwiftAppArgs([
    '--out', out, '--sidecar', dir, '--skip-build', '--skip-web-dist', '--no-sign', '--no-zip', '--no-dmg', ...extra,
  ])
  try {
    writeFakeSidecar(same)
    await assert.doesNotReject(
      runFixtureBuildSwiftApp(argv(same), { log: () => {}, error: () => {} }),
      '宿主架构一致的 .app + payload node 必须通过',
    )
    // 显式 --arch 反向：两个产物都不含它 → loud（App 检查先触发）。
    const opposite = hostArchs.includes('arm64') ? 'x64' : 'arm64'
    await assert.rejects(
      runFixtureBuildSwiftApp(argv(same, ['--arch', opposite]), { log: () => {}, error: () => {} }),
      /架构不含/,
    )
    // 交叉编译一枚异架构 node：无交集路径（非显式 --arch 分支）必须 loud——
    // build-sidecar 缺省 darwin-arm64 + 宿主 swift build 正是这个形状。
    const crossArch = hostArchs.includes('arm64') ? 'x86_64' : 'arm64'
    writeFakeSidecar(other, crossArch)
    await assert.rejects(
      runFixtureBuildSwiftApp(argv(other), { log: () => {}, error: () => {} }),
      /架构无交集/,
    )
  } finally {
    removeSwiftAppTestOutput(out)
    rmSync(same, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})

test('⑮ Sparkle 装配面：plist 注入 + 计划文本 + 框架定位（S-01 / 裁决 D-1 选 B）', async () => {
  // 未配置 → 两个键是空串（壳据此判为不可用，不点亮「检查更新…」）。
  const bare = renderInfoPlist('A=__SPARKLE_FEED_URL__/__SPARKLE_PUBLIC_ED_KEY__/__VERSION__', {
    SPARKLE_FEED_URL: '', SPARKLE_PUBLIC_ED_KEY: '', VERSION: '1.2.3',
  })
  assert.equal(bare, 'A=//1.2.3')
  const configured = renderInfoPlist('F=__SPARKLE_FEED_URL__ K=__SPARKLE_PUBLIC_ED_KEY__', {
    SPARKLE_FEED_URL: 'https://example.com/appcast-swift.xml', SPARKLE_PUBLIC_ED_KEY: 'abc=',
  })
  assert.equal(configured, 'F=https://example.com/appcast-swift.xml K=abc=')

  const withKeys = parseBuildSwiftAppArgs(['--sparkle-feed', 'https://example.com/a.xml', '--sparkle-public-key', 'abc='])
  assert.equal(withKeys.sparkleFeed, 'https://example.com/a.xml')
  assert.equal(withKeys.sparklePublicKey, 'abc=')
  const plan = assemblePlan(withKeys).join('\n')
  assert.match(plan, /\[2b\] 嵌入 Sparkle\.framework/)
  assert.doesNotMatch(assemblePlan(parseBuildSwiftAppArgs([])).join('\n'), /\[2b\]/, '未配置时计划里没有 Sparkle 步')

  // The candidates are real Mach-O files. Directory labels can disagree with their slices.
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-sparkle-'))
  try {
    assert.equal(findSparkleFramework(root), null, '没有 artifacts 目录 → null')
    const product = path.join(root, '.build', 'release', 'Sparkle.framework')
    const wrongArch = fakeMachO(product, 'Sparkle', 'x86_64')
    const xcframework = path.join(root, '.build', 'artifacts', 'sparkle', 'Sparkle', 'Sparkle.xcframework')
    const mislabeled = path.join(xcframework, 'macos-arm64', 'Sparkle.framework')
    fakeMachO(mislabeled, 'Sparkle', 'x86_64')
    assert.equal(findSparkleFramework(root, ['arm64']), null, '没有兼容的候选')
    const slice = path.join(xcframework, 'macos-arm64_x86_64', 'Sparkle.framework')
    mkdirSync(slice, { recursive: true })
    const arm = fakeMachO(root, 'arm', 'arm64')
    execFileSync('lipo', ['-create', arm, wrongArch, '-output', path.join(slice, 'Sparkle')])
    assert.equal(findSparkleFramework(root, ['arm64']), slice, '旧产品应回落到兼容制品')
    assert.equal(findSparkleFramework(root, ['arm64', 'x86_64']), slice, '通用壳需要两个 slices')
    assert.equal(findSparkleFramework(root, ['x86_64']), product, '兼容的同配置产品优先')
    assert.equal(findSparkleFramework(root, ['arm64'], 'debug'), slice, 'debug 不复用 release 同批产品')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('⑮b 更新通道 feed URL（纯用户偏好）：--sparkle-stable-feed/--sparkle-beta-feed 解析 / Info.plist 双键注入 / dry-run 成对与形状 fail-closed', async () => {
  const rollingBetaFeed = 'https://github.com/o/r/releases/download/' + NATIVE_BETA_ROLLING_TAG + '/appcast-swift-beta.xml'
  const stableFeed = 'https://github.com/o/r/releases/latest/download/appcast-swift.xml'

  // 模板：两个注入点（键 + 占位符）必须存在；未注入时两条都必须是空串（壳据此判
  // 通道切换不可用），绝不残留占位符——占位符会被壳当成形状非法的 URL。
  const template = readFileSync(path.join(macosDir, 'Info.plist.template'), 'utf8')
  assert.match(template,
    /<key>DSHChamberStableFeedURL<\/key>\s*<string>__SPARKLE_STABLE_FEED_URL__<\/string>/,
    'Info.plist.template 必须携带 DSHChamberStableFeedURL 的装配期注入点')
  assert.match(template,
    /<key>DSHChamberBetaFeedURL<\/key>\s*<string>__SPARKLE_BETA_FEED_URL__<\/string>/,
    'Info.plist.template 必须携带 DSHChamberBetaFeedURL 的装配期注入点')
  const rendered = renderInfoPlist(template, {
    VERSION: '9.9.9', BUNDLE_VERSION: '9.9.9.999999999',
    SPARKLE_FEED_URL: stableFeed, SPARKLE_PUBLIC_ED_KEY: 'abc=',
    SPARKLE_STABLE_FEED_URL: '', SPARKLE_BETA_FEED_URL: '',
  })
  assert.ok(!rendered.includes('__SPARKLE_STABLE_FEED_URL__') && !rendered.includes('__SPARKLE_BETA_FEED_URL__'),
    '占位符不得残留进产物')
  assert.match(rendered, /<key>DSHChamberStableFeedURL<\/key>\s*<string><\/string>/,
    '未注入通道 URL 时 stable 键必须是空串')
  assert.match(rendered, /<key>DSHChamberBetaFeedURL<\/key>\s*<string><\/string>/,
    '未注入通道 URL 时 beta 键必须是空串')
  const injected = renderInfoPlist(template, {
    VERSION: '9.9.9', BUNDLE_VERSION: '9.9.9.999999999',
    SPARKLE_FEED_URL: stableFeed, SPARKLE_PUBLIC_ED_KEY: 'abc=',
    SPARKLE_STABLE_FEED_URL: stableFeed, SPARKLE_BETA_FEED_URL: rollingBetaFeed,
  })
  assert.ok(injected.includes('<string>' + stableFeed + '</string>'),
    '--sparkle-stable-feed 的值必须写进 DSHChamberStableFeedURL')
  assert.ok(injected.includes('<string>' + rollingBetaFeed + '</string>'),
    '--sparkle-beta-feed 的值必须写进 DSHChamberBetaFeedURL')

  // 参数解析：缺省两条都空；显式值原样保留（stable 与 beta 是独立参数）。
  const defaults = parseBuildSwiftAppArgs([])
  assert.equal(defaults.sparkleStableFeed, '')
  assert.equal(defaults.sparkleBetaFeed, '')
  const parsed = parseBuildSwiftAppArgs([
    '--sparkle-feed', stableFeed, '--sparkle-public-key', 'abc=',
    '--sparkle-stable-feed', stableFeed, '--sparkle-beta-feed', rollingBetaFeed,
  ])
  assert.equal(parsed.sparkleStableFeed, stableFeed)
  assert.equal(parsed.sparkleBetaFeed, rollingBetaFeed)

  // 纯校验：null = 可接受；只给一条 / 无更新面 / 明文 / 非 .xml / 版本固定 tag → 文案。
  assert.equal(sparkleChannelFeedsProblem(stableFeed, 'abc=', '', ''), null,
    '两条都缺 = 合法旧构建（通道切换不可用）')
  assert.equal(sparkleChannelFeedsProblem(stableFeed, 'abc=', stableFeed, rollingBetaFeed), null)
  assert.match(sparkleChannelFeedsProblem(stableFeed, 'abc=', stableFeed, '') ?? '', /成对配置/)
  assert.match(sparkleChannelFeedsProblem(stableFeed, 'abc=', '', rollingBetaFeed) ?? '', /成对配置/)
  assert.match(sparkleChannelFeedsProblem('', '', stableFeed, rollingBetaFeed) ?? '', /--sparkle-feed/)
  assert.match(sparkleChannelFeedsProblem(stableFeed, '', stableFeed, rollingBetaFeed) ?? '', /--sparkle-feed/)
  // stable 形状：https / .xml / releases/latest（版本固定 tag 不行）。
  assert.match(sparkleChannelFeedsProblem(stableFeed, 'abc=',
    'http://github.com/o/r/releases/latest/download/appcast-swift.xml', rollingBetaFeed) ?? '', /https/)
  assert.match(sparkleChannelFeedsProblem(stableFeed, 'abc=',
    'https://x/feed.json', rollingBetaFeed) ?? '', /\.xml/)
  assert.match(sparkleChannelFeedsProblem(stableFeed, 'abc=',
    'https://github.com/o/r/releases/download/v9.9.9/appcast-swift.xml', rollingBetaFeed) ?? '',
  /releases\/latest/)
  // beta 形状：滚动 tag（版本固定 tag 不行）。
  assert.match(sparkleChannelFeedsProblem(stableFeed, 'abc=', stableFeed,
    'https://github.com/o/r/releases/download/v0.3.2-beta.1/appcast-swift-beta.xml') ?? '',
  /滚动 tag/)

  // dry-run 计划：两条都注入 → 行内标注两 URL；都缺 → 合法且行内说明切换不可用。
  const planArgs = ['--out', '/tmp/dsh-plan',
    '--artifact-basename', 'dsh-chamber-9.9.9-macos-arm64',
    '--sparkle-feed', stableFeed, '--sparkle-public-key', 'abc=']
  const withChannels = dryRunPlanReport(parseBuildSwiftAppArgs([...planArgs,
    '--sparkle-stable-feed', stableFeed, '--sparkle-beta-feed', rollingBetaFeed]))
  const channelLines = withChannels.lines.join('\n')
  assert.ok(channelLines.includes('sparkle-channels：stable=' + stableFeed), 'dry-run 必须打印 stable 通道 URL')
  assert.ok(channelLines.includes('beta=' + rollingBetaFeed), 'dry-run 必须打印 beta 通道 URL')
  const legacy = dryRunPlanReport(parseBuildSwiftAppArgs(planArgs))
  assert.match(legacy.lines.join('\n'), /sparkle-channels=（未注入 stable\/beta 通道 URL：.*切换不可用/,
    '两条都缺时必须说明通道切换不可用（允许装配，旧构建行为）')
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs([...planArgs, '--sparkle-stable-feed', stableFeed])),
    /成对配置/, '只给 stable 通道 URL 必须 loud')
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs([...planArgs, '--sparkle-beta-feed', rollingBetaFeed])),
    /成对配置/, '只给 beta 通道 URL 必须 loud')
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs([
      '--sparkle-stable-feed', stableFeed, '--sparkle-beta-feed', rollingBetaFeed])),
    /--sparkle-feed/, '通道 URL 不得脱离 Sparkle feed/公钥单独注入')
  assert.throws(
    () => dryRunPlanReport(parseBuildSwiftAppArgs([...planArgs,
      '--sparkle-stable-feed', 'https://github.com/o/r/releases/download/v9.9.9/appcast-swift.xml',
      '--sparkle-beta-feed', rollingBetaFeed])),
    /releases\/latest/, '版本固定 tag 的 stable URL 必须被拒')

  // CLI --dry-run：发布腿形状（两条都传）退出 0 且打印双通道行；只传一条非零退出。
  const out = tempOut()
  try {
    const stdout = execFileSync(process.execPath, [script, '--dry-run', '--out', out,
      '--sparkle-feed', stableFeed, '--sparkle-public-key', 'abc=',
      '--sparkle-stable-feed', stableFeed, '--sparkle-beta-feed', rollingBetaFeed, '--skip-build'], {
      cwd: macosDir, encoding: 'utf8',
    })
    assert.match(stdout, /sparkle-channels：stable=.*appcast-swift\.xml/)
    const half = spawnSync(process.execPath, [script, '--dry-run', '--out', out,
      '--sparkle-feed', stableFeed, '--sparkle-public-key', 'abc=',
      '--sparkle-beta-feed', rollingBetaFeed, '--skip-build'], {
      cwd: macosDir, encoding: 'utf8',
    })
    assert.notEqual(half.status, 0, half.stdout + half.stderr)
    assert.match(half.stdout + half.stderr, /成对配置/)
    // 只给稳定更新面（无通道 URL）= 合法旧构建：退出 0 + 说明切换不可用。
    const legacyOut = execFileSync(process.execPath, [script, '--dry-run', '--out', out,
      '--sparkle-feed', stableFeed, '--sparkle-public-key', 'abc=', '--skip-build'], {
      cwd: macosDir, encoding: 'utf8',
    })
    assert.match(legacyOut, /sparkle-channels=（未注入 stable\/beta 通道 URL/)
  } finally {
    removeSwiftAppTestOutput(out)
  }
})

test('⑯ Sparkle 嵌入装配：framework 就位 + 链接/ rpath + 无逃逸符号链接 + 深度校验', async (t) => {
  // 依赖解析成功（SwiftPM 制品在 .build/artifacts）才跑；没解析的环境跳过而不是假绿。
  const framework = findSparkleFramework(macosDir)
  if (framework === null) {
    t.skip('本机未解析 Sparkle 制品（swift package resolve）')
    return
  }
  const layout = await signedSwiftApp()
  const embedded = path.join(layout.frameworksDir, 'Sparkle.framework')
  assert.ok(existsSync(path.join(embedded, 'Versions', 'B', 'Sparkle')),
    'Sparkle 可执行文件必须在 Contents/Frameworks/Sparkle.framework 里')
  assert.ok(existsSync(path.join(embedded, 'Versions', 'B', 'Updater.app')),
    'Sparkle 的 Updater.app 必须随框架一起嵌入（安装腿）')
  // 符号链接必须保持相对目标（绝对目标 = 逃出 bundle；物化 = framework 格式歧义）。
  assert.deepEqual(findEscapingSymlinks(embedded), [])
  assert.equal(readlinkSync(path.join(embedded, 'Sparkle')), 'Versions/Current/Sparkle')
  // 可执行既链接 @rpath 的框架，又带 @executable_path/../Frameworks 的 rpath。
  const linked = spawnSync('otool', ['-L', layout.executable], { encoding: 'utf8' }).stdout
  assert.match(linked, /@rpath\/Sparkle\.framework\/Versions\/B\/Sparkle/)
  const load = spawnSync('otool', ['-l', layout.executable], { encoding: 'utf8' }).stdout
  assert.match(load, /@executable_path\/\.\.\/Frameworks/)
  // 嵌套 bundle（framework 及 Updater.app / XPCServices）逐个封装后主签名才成立。
  const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', layout.appDir], { encoding: 'utf8' })
  assert.equal(verify.status, 0, verify.stderr + verify.stdout)
  const nested = spawnSync('codesign', ['-dv', path.join(embedded, 'Versions', 'B', 'Updater.app')], { encoding: 'utf8' })
  assert.match(`${nested.stdout}${nested.stderr}`, /Signature=adhoc/)
})

after(() => {
  if (signedOut !== undefined) removeSwiftAppTestOutput(signedOut)
})
